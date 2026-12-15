/**
 * 源码物化：把「运行时内存补丁」改成「直接改磁盘上的酒馆源码」，随时能一键还原。
 *
 * 和运行时补丁的区别只在「补丁打在哪」：这里是真写文件，所以多了四条硬约束（缺一条就会出大事）：
 *   1. **不存改后快照**：每次物化都拿「原版 + 当前开关」现场重算。否则酒馆升级后重开，
 *      会把新版源码整体回退成旧版，而且看不出来。
 *   2. **先有备份再动手**：备份区里没有该文件的原版 → 拒绝替换（不猜、不"先替换再说"）。
 *   3. **三态判断**：当前 sha == 原版 → 未应用；== 我们的版本 → 正常；
 *      都不是 → 被外部改过 → 告警，不自动覆盖。
 *   4. **版本闸门**：任何一个「开着的」补丁不在 `meta.supports` 区间内 → 整次物化拒绝。
 *
 * 还原用**复制**（不是把备份 move 回去），还原后校验 sha1 == 记录的原版；备份永远留着。
 * 同一文件被多个补丁改时不能逐文件单独回滚：关任何一个补丁都是「还原原版 → 按当前开关全量重放」。
 *
 * 两个细节，踩过才知道：
 *   - **两阶段**：先把所有文件都算好（有没有冲突、锚点在不在），全都没问题才开始写盘。
 *     不能算一个写一个——写到第五个发现被外部改过，前四个已经动过了。
 *   - **行尾**：引擎匹配前会把 CRLF 归一成 LF，返回的也是 LF 文本。Windows 上的检出是 CRLF，
 *     直接写回会把整个文件的行尾换掉（git diff 变成全文重写）。所以按原文件的行尾写回。
 *   - **哈希**：末尾那行 `// [stmd-patched: ...]` 标记只是给人看的注释，判断状态时先剥掉再算 sha1，
 *     但"是不是我们的版本"那一条用带标记的原文哈希（patchedSha1 就是带标记算的）。
 *
 * 命令行（给 install.sh / 手工排障用）：
 *   node materialize.mjs --patches status [--json]
 *   node materialize.mjs --patches materialized [--dry-run] [--only public/script.js]
 *   node materialize.mjs --patches off [--dry-run]
 *
 * 默认目录：ROOT = 插件安装根（<root>/patches、<root>/state、<root>/backup），ST = 环境变量 TT_ST 或 cwd。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as safeFs from './safeFs.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * 引擎文件在两个位置之一：仓库里是 services/plugins/tavern-tools/boot/（本地工具用），
 * 服务器上只有 <安装根>/boot/。这里按存在性挑一个，别写死相对层级。
 */
const enginePath = [path.join(HERE, 'boot', 'engine.mjs'), path.resolve(HERE, '..', '..', '..', 'boot', 'engine.mjs')]
    .find((candidate) => fs.existsSync(candidate));
if (!enginePath) throw new Error('找不到补丁引擎 boot/engine.mjs');
const { applyPatch, inRange } = await import(pathToFileURL(enginePath).href);
const GROUPS = ['perf', 'ios'];
const MARKER_PREFIX = '// [stmd-patched: ';
const MARKER_RE = /\r?\n?\/\/ \[stmd-patched: [^\]]*\]\r?\n?$/;
// tavern-avatar 往 public/index.html 里注入的前端脚本块。它和物化补丁都会改同一个文件：
// 状态比对 / 重放 / 还原时把它当可叠加层，不把它算成「被外部改过」。
const AVATAR_BLOCK_START = '<!-- tavern-avatar frontend start -->';
const AVATAR_BLOCK_END = '<!-- tavern-avatar frontend end -->';
const AVATAR_BLOCK_RE = /\n?[ \t]*<!-- tavern-avatar frontend start -->[\s\S]*?<!-- tavern-avatar frontend end -->\n?/g;

function hasAvatarBlock(text) {
    return text.includes(AVATAR_BLOCK_START) && text.includes(AVATAR_BLOCK_END);
}

function stripAvatarBlock(text) {
    return text.replace(AVATAR_BLOCK_RE, '\n');
}

/** 重新插回 avatar 的前端脚本块（位置与 tavern-avatar 的 installFrontendScript 完全一致）。 */
function withAvatarBlock(text) {
    if (hasAvatarBlock(text)) return text;
    const block = `${AVATAR_BLOCK_START}\n<script src="/api/plugins/tavern-avatar/frontend/avatar-opt.js" defer></script>\n${AVATAR_BLOCK_END}`;
    return text.includes('</head>') ? text.replace('</head>', `    ${block}\n</head>`) : `${text}\n${block}\n`;
}

function sha1(text) {
    return createHash('sha1').update(text).digest('hex');
}

function readJson(file, fallback = null) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return fallback;
    }
}

function stVersionOf(ST_ROOT) {
    if (process.env.TT_ST_VERSION) return String(process.env.TT_ST_VERSION).trim();
    try {
        return String(JSON.parse(fs.readFileSync(path.join(ST_ROOT, 'package.json'), 'utf8')).version || '').trim();
    } catch {
        return '';
    }
}

/** 读补丁定义（meta + hunk），和运行时引擎读同一份格式。 */
function loadPatches(ROOT) {
    const out = [];
    for (const group of GROUPS) {
        const groupDir = path.join(ROOT, 'patches', group);
        if (!fs.existsSync(groupDir)) continue;
        for (const id of fs.readdirSync(groupDir)) {
            const dir = path.join(groupDir, id);
            const meta = readJson(path.join(dir, 'meta.json'));
            if (!meta || !meta.target) continue;
            const hunks = [];
            for (let i = 0; ; i += 1) {
                const before = path.join(dir, `hunk-${i}.before.txt`);
                const after = path.join(dir, `hunk-${i}.after.txt`);
                if (!fs.existsSync(before) || !fs.existsSync(after)) break;
                hunks.push({ before: fs.readFileSync(before, 'utf8'), after: fs.readFileSync(after, 'utf8') });
            }
            if (!hunks.length) continue;
            out.push({
                id: meta.id || id,
                group,
                target: String(meta.target),
                supports: Array.isArray(meta.supports) ? meta.supports : [],
                requires: Array.isArray(meta.requires) ? meta.requires : [],
                requiresProxy: meta.requiresProxy === true,
                hunks,
            });
        }
    }
    return out.sort((a, b) => a.group.localeCompare(b.group) || a.id.localeCompare(b.id));
}

function enabledIds(ROOT) {
    const state = readJson(path.join(ROOT, 'state', 'patches.json'), {}) || {};
    return (id) => state[id] !== false;
}

function supportedBy(patch, stVersion) {
    return Boolean(stVersion) && patch.supports.some((range) => inRange(stVersion, range));
}

/**
 * 严格应用：引擎的 applyAll「锚点不匹配就跳过」，物化不能这样——跳过等于「以为打了其实没打」。
 * 这里跑同样的多轮，但把没打上的补丁报出来。
 */
function applyStrict(text, list) {
    let out = text;
    const done = new Set();
    for (let pass = 0; pass < 4; pass += 1) {
        let changed = false;
        for (const patch of list) {
            if (done.has(patch.id)) continue;
            const result = applyPatch(out, patch);
            if (!result.ok) continue;
            if (result.text !== out) changed = true;
            out = result.text;
            done.add(patch.id);
        }
        if (!changed) break;
    }
    return { ok: done.size === list.length, text: out, failed: list.filter((p) => !done.has(p.id)).map((p) => p.id) };
}

/**
 * 末尾那行标记。**不带时间戳**：带上就会让每次重算的 sha1 都变，
 * 每次开补丁都要重写全部文件（mtime 抖动、git diff 噪声），时间记在 journal 里。
 */
function withMarker(text, ids) {
    const clean = text.replace(MARKER_RE, '');
    return `${clean}\n${MARKER_PREFIX}${ids.join(',')}]\n`;
}

function stripMarker(text) {
    return text.replace(MARKER_RE, '');
}

/**
 * 文件里是不是已经有某个补丁的「改后文本」了？
 *
 * 专治历史遗留：0.8.3 之前的「文件补丁模式」（面板逐个 apply）直接改源码，
 * **不打标记、也不写 journal**。这种文件如果被当成原版：
 *   - status 会报 original（因为补丁能干净套上），--check 说「源码是原版」 → 带着改动去升级；
 *   - 开总开关时把它当原版备份下来 —— 备份里存的是改过的内容，之后「还原」还原不回真原版。
 * 所以只要发现任何一个 hunk 的 after 已经出现在文件里，就当成「已被改过、没有 journal」拒绝。
 */
function looksAlreadyPatched(text, list) {
    const normalized = text.includes('\r\n') ? text.replace(/\r\n/g, '\n') : text;
    return (list || []).some((patch) => (patch.hunks || []).some((hunk) => {
        if (!hunk.after || hunk.after === hunk.before) return false;
        const after = hunk.after.includes('\r\n') ? hunk.after.replace(/\r\n/g, '\n') : hunk.after;
        return normalized.includes(after);
    }));
}

/** 按原文件的行尾写回：CRLF 检出不能因为打了补丁就整篇变 LF。 */
function withEol(text, eol) {
    if (eol !== '\r\n') return text;
    return text.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
}

function eolOf(text) {
    return text.includes('\r\n') ? '\r\n' : '\n';
}

function journalPath(ROOT) {
    return path.join(ROOT, 'backup', 'materialized', 'journal.json');
}

function readJournal(ROOT) {
    const journal = readJson(journalPath(ROOT));
    if (!journal || typeof journal !== 'object' || !journal.files) {
        return { version: 1, createdAt: 0, backupDir: '', files: {} };
    }
    return journal;
}

function backupFileOf(journal, entry) {
    if (!journal.backupDir || !entry?.backup) return '';
    return path.join(journal.backupDir, entry.backup);
}

/**
 * 文件当前的状态。
 *
 * `unmanaged` 是个必须单独报出来的状态：磁盘上带着我们的标记，但 journal 没了
 * （journal 被删、备份目录被清、或上次落盘中途挂了）。这时既不能说它是原版
 * （它明明被改过），也不能自动拿备份覆盖（我们不知道原版是什么），只能报警让人处理。
 */
function stateOf(full, entry) {
    if (!fs.existsSync(full)) return { state: 'missing' };
    const raw = fs.readFileSync(full, 'utf8');
    const stripped = stripMarker(raw);
    const marked = sha1(raw) !== sha1(stripped);
    if (!entry) {
        return { state: marked ? 'unmanaged' : 'original', raw, stripped, marked };
    }
    if (sha1(stripped) === entry.originalSha1) return { state: 'original', raw, stripped };
    if (sha1(raw) === entry.patchedSha1) return { state: 'patched', raw, stripped };
    // 0.8.46 内置 tavern-avatar 后 index.html 可能多出一段它注入的前端脚本。
    // 补丁本身的哈希仍然对得上（去掉这段后再比）；不算外部改动，否则总开关会报坏。
    if (hasAvatarBlock(raw)) {
        const plain = stripAvatarBlock(raw);
        if (sha1(plain) === entry.patchedSha1) return { state: 'patched', raw, stripped, avatarBlock: true };
        if (sha1(stripAvatarBlock(stripped)) === entry.originalSha1) return { state: 'original', raw, stripped, avatarBlock: true };
    }
    return { state: 'modified', raw, stripped };
}

/**
 * 当前状态。
 */
export function status(ROOT, ST_ROOT, { viaProxy = false } = {}) {
    const stVersion = stVersionOf(ST_ROOT);
    const patches = loadPatches(ROOT);
    const isEnabled = enabledIds(ROOT);
    const journal = readJournal(ROOT);
    // 和 materialize() 用同一套过滤：没审计的、只在反代下生效的补丁不参与，
    // 否则「状态」和「实际会打什么」两套口径，升到新版后会把干净文件报成被外部改过。
    const enabled = patches.filter((p) => isEnabled(p.id));
    const unsupported = enabled.filter((p) => !supportedBy(p, stVersion)).map((p) => p.id);
    const active = enabled.filter((p) => !unsupported.includes(p.id) && (p.requiresProxy !== true || viaProxy));

    const byTarget = new Map();
    for (const patch of active) {
        if (!byTarget.has(patch.target)) byTarget.set(patch.target, []);
        byTarget.get(patch.target).push(patch);
    }
    const targets = new Set([...Object.keys(journal.files), ...patches.map((p) => p.target)]);

    const files = [];
    for (const target of [...targets].sort()) {
        const entry = journal.files[target];
        const info = stateOf(path.join(ST_ROOT, target), entry);
        const item = {
            target,
            patches: (byTarget.get(target) || []).map((p) => p.id),
            state: info.state,
        };
        if (entry) {
            item.originalSha1 = entry.originalSha1;
            item.patchedSha1 = entry.patchedSha1;
        }
        if (info.state === 'original' && !entry) {
            // 没有备份可对照：能干净套上、且文件里还没有任何补丁的改后文本，才算还是原版
            const tries = applyStrict(info.raw, byTarget.get(target) || []);
            if (!tries.ok || looksAlreadyPatched(info.raw, byTarget.get(target) || [])) item.state = 'modified';
        }
        files.push(item);
    }

    return {
        stVersion,
        gate: {
            ok: unsupported.length === 0,
            unsupported,
            // 依赖没开（前置补丁被关）——物化会整次拒绝
            blocked: active.filter((p) => p.requires.some((id) => !active.some((other) => other.id === id))).map((p) => p.id),
        },
        journalBackup: journal.backupDir || '',
        files,
    };
}

function stamp() {
    return new Date().toISOString().replace(/[:.]/g, '-');
}

/**
 * 全量物化：还原不该存在的 → 按当前开关重放 → 写盘。
 * 两阶段：先算完整计划（任何冲突都不写），再统一落盘。
 */
export function materialize(ROOT, ST_ROOT, { dryRun = false, only = null, strict = false, viaProxy = false } = {}) {
    const report = { ok: true, dryRun, changed: [], restored: [], skipped: [], errors: [], skippedUnsupported: [], skippedProxy: [] };
    const stVersion = stVersionOf(ST_ROOT);
    if (!stVersion) return { ...report, ok: false, reason: 'st-version-unknown' };

    const patches = loadPatches(ROOT);
    const isEnabled = enabledIds(ROOT);
    const enabled = patches.filter((p) => isEnabled(p.id));
    const unsupported = enabled.filter((p) => !supportedBy(p, stVersion));
    const proxyOnly = enabled.filter((p) => p.requiresProxy === true);
    // 版本闸门：没审计过的补丁一个都不打。strict 时整次拒绝；默认只跳过它们并把「跳过了哪些」报出来，
    // 这样刚装好的机器在新版酒馆上不会盲目全打，也不会因为一个没审计的补丁就整块失效。
    if (unsupported.length && strict) {
        return { ...report, ok: false, reason: 'version-gate', unsupported: unsupported.map((p) => p.id) };
    }
    report.skippedUnsupported = unsupported.map((p) => p.id);
    report.skippedProxy = proxyOnly.filter((p) => viaProxy !== true).map((p) => p.id);
    const active = enabled.filter((p) => !unsupported.includes(p) && (p.requiresProxy !== true || viaProxy === true));
    // 补丁之间有依赖（比如 defer-heavy-init 的锚点是 parallel-startup-init 改出来的）：
    // 前置被关掉时套不上，报「依赖没开」比笼统的 anchor-missing 有用
    const activeIds = new Set(active.map((p) => p.id));
    const blocked = active.filter((p) => p.requires.some((id) => !activeIds.has(id)));
    if (blocked.length) {
        return {
            ...report,
            ok: false,
            reason: 'requires-disabled',
            blocked: blocked.map((p) => ({ id: p.id, requires: p.requires })),
        };
    }

    const byTarget = new Map();
    for (const patch of active) {
        if (only && !only.includes(patch.target)) continue;
        if (!byTarget.has(patch.target)) byTarget.set(patch.target, []);
        byTarget.get(patch.target).push(patch);
    }

    const journal = readJournal(ROOT);
    /** @type {Array<{target:string, kind:'revert'|'write'|'skip', entry?:any, text?:string, list?:any[]}>} */
    const plan = [];

    // ── 阶段 1：算计划 ────────────────────────────────────
    // 1a) 以前物化过、现在不需要了 → 还原
    for (const target of Object.keys(journal.files)) {
        if (byTarget.has(target)) continue;
        if (only && !only.includes(target)) continue; // 只处理指定文件时，别动其它
        const entry = journal.files[target];
        const full = path.join(ST_ROOT, target);
        const backupFile = backupFileOf(journal, entry);
        if (!fs.existsSync(full)) {
            plan.push({ target, kind: 'skip', entry, why: 'target-missing' });
            continue;
        }
        if (!backupFile || !fs.existsSync(backupFile)) {
            report.ok = false;
            report.errors.push({ target, reason: 'missing-backup' });
            continue;
        }
        const backupText = fs.readFileSync(backupFile, 'utf8');
        if (sha1(backupText) !== entry.originalSha1) {
            report.ok = false;
            report.errors.push({ target, reason: 'backup-sha-mismatch' });
            continue;
        }
        const info = stateOf(full, entry);
        if (info.state === 'original') {
            plan.push({ target, kind: 'skip', entry, why: 'already-original' });
            continue;
        }
        if (info.state === 'modified') {
            report.ok = false;
            report.errors.push({ target, reason: 'modified-externally' });
            continue;
        }
        plan.push({ target, kind: 'revert', entry, text: info.avatarBlock ? withAvatarBlock(backupText) : backupText });
    }

    // 1b) 需要物化的目标
    for (const [target, list] of byTarget) {
        const full = path.join(ST_ROOT, target);
        const entry = journal.files[target];
        if (!fs.existsSync(full)) {
            report.ok = false;
            report.errors.push({ target, reason: 'target-missing' });
            continue;
        }
        let baseText;
        if (entry) {
            const backupFile = backupFileOf(journal, entry);
            if (!backupFile || !fs.existsSync(backupFile)) {
                report.ok = false;
                report.errors.push({ target, reason: 'missing-backup' });
                continue;
            }
            baseText = fs.readFileSync(backupFile, 'utf8');
            if (sha1(baseText) !== entry.originalSha1) {
                report.ok = false;
                report.errors.push({ target, reason: 'backup-sha-mismatch' });
                continue;
            }
            const info = stateOf(full, entry);
            if (info.state === 'modified') {
                report.ok = false;
                report.errors.push({ target, reason: 'modified-externally' });
                continue;
            }
        } else {
            baseText = fs.readFileSync(full, 'utf8');
            // 磁盘上已经有我们的标记，或者已经有某个补丁的改后文本（旧的文件补丁模式留下的），
            // 但 journal 里没有记录：不知道原版是什么，拒绝猜
            if (MARKER_RE.test(baseText) || looksAlreadyPatched(baseText, list)) {
                report.ok = false;
                report.errors.push({ target, reason: 'already-materialized-without-journal' });
                continue;
            }
        }

        const applied = applyStrict(baseText, list);
        if (!applied.ok) {
            report.ok = false;
            report.errors.push({ target, reason: 'anchor-missing', patches: applied.failed });
            continue;
        }
        const currentRaw = fs.readFileSync(full, 'utf8');
        // 当前文件若有 avatar 注入块而补丁基线里没有（本文件是后装的），重放时把它带回来。
        // 若备份基线本身就包含这段（在装 avatar 之后才开始物化），withAvatarBlock 是幂等的。
        let patchedText = applyText(baseText, applied.text, list);
        if (hasAvatarBlock(currentRaw)) patchedText = withAvatarBlock(patchedText);
        if (sha1(currentRaw) === sha1(patchedText)) {
            plan.push({ target, kind: 'skip', entry, why: 'already-materialized' });
            continue;
        }
        plan.push({ target, kind: 'write', entry, text: patchedText, baseText, list });
    }

    if (!report.ok) return { ...report, plan: plan.map((p) => `${p.kind}:${p.target}`) };
    if (!plan.length) {
        // 没有补丁也没有 journal：多半是 --root 指错了
        if (!patches.length && !Object.keys(journal.files).length) {
            return { ...report, ok: false, reason: 'no-patches-found' };
        }
    }

    // ── 阶段 2：落盘 ──────────────────────────────────────
    // 这里的每一处失败都必须留下「已经改了什么」的痕迹：journal 逐文件落盘（写前先记），
    // 异常包成 ok:false 返回，绝不往上抛裸异常——抛了调用方就不知道现在是半物化状态。
    // dryRun 是 safeFs 的进程级开关：预览请求用完必须复位，否则后续真实写入会静默空跑
    const prevDryRun = safeFs.isDryRun();
    safeFs.configure({ root: ROOT, dryRun });
    let backupDir = journal.backupDir;
    if (!dryRun && plan.some((p) => p.kind === 'write') && !backupDir) {
        backupDir = path.join(ROOT, 'backup', 'materialized', stamp());
        journal.backupDir = backupDir;
        journal.createdAt = Date.now();
    }

    const persistJournal = () => {
        if (dryRun) return true;
        try {
            fs.mkdirSync(path.dirname(journalPath(ROOT)), { recursive: true });
            // journal 自己也走原子写：写坏了就等于 8 个文件失去对照，直接掉进 unmanaged
            safeFs.writeFileSync(journalPath(ROOT), JSON.stringify({ ...journal, stVersion, version: 1 }, null, 2), {
                backup: true,
                label: 'materialize-journal',
            });
            return true;
        } catch (error) {
            report.ok = false;
            report.errors.push({ reason: 'journal-write-failed', message: String(error?.message || error) });
            return false;
        }
    };

    try {
        for (const step of plan) {
            if (step.kind === 'skip') {
                report.skipped.push(step.target);
                if (step.entry && step.why === 'already-original') delete journal.files[step.target];
                continue;
            }
            const full = path.join(ST_ROOT, step.target);
            if (step.kind === 'revert') {
                if (!dryRun) safeFs.writeFileSync(full, step.text, { backup: false, label: `materialize-revert:${step.target}` });
                delete journal.files[step.target];
                if (!dryRun) persistJournal();
                report.restored.push(step.target);
                continue;
            }
            if (!dryRun) {
                const backupRel = `${sha1(step.baseText).slice(0, 8)}/${step.target}`;
                const backupFile = path.join(backupDir, backupRel);
                if (!fs.existsSync(backupFile)) {
                    fs.mkdirSync(path.dirname(backupFile), { recursive: true });
                    fs.writeFileSync(backupFile, step.baseText, 'utf8');
                    if (sha1(fs.readFileSync(backupFile, 'utf8')) !== sha1(step.baseText)) {
                        report.ok = false;
                        report.errors.push({ target: step.target, reason: 'backup-verify-failed' });
                        continue;
                    }
                }
                // 写前先记：万一写目标文件时挂了，journal 里已经有这条，重跑能自愈
                journal.files[step.target] = {
                    originalSha1: sha1(step.baseText),
                    patchedSha1: sha1(step.text),
                    patches: step.list.map((p) => p.id),
                    backup: backupRel,
                    bytes: Buffer.byteLength(step.text),
                    at: Date.now(),
                };
                // 写前先记：journal 记不下来就宁可不写这个文件——
                // 否则盘上会出现「带标记、journal 里没有」的 unmanaged 文件，工具自己都还原不了
                if (!persistJournal()) {
                    report.errors.push({ target: step.target, reason: 'journal-not-persisted' });
                    break;
                }
                safeFs.writeFileSync(full, step.text, { backup: false, label: `materialize:${step.target}` });
            }
            report.changed.push(step.target);
        }
    } catch (error) {
        report.ok = false;
        report.errors.push({ reason: 'write-failed', message: String(error?.message || error) });
    } finally {
        persistJournal();
        safeFs.configure({ root: ROOT, dryRun: prevDryRun });
    }

    return report;
}

/**
 * 把补丁结果变成最终要落盘的文本：剥掉旧标记 → 追新标记 → 按原文件行尾写。
 * 抽出来是为了让「已经是我们版本」的判断和实际写盘用同一份文本。
 */
function applyText(baseText, patchedText, list) {
    const eol = eolOf(baseText);
    return withEol(withMarker(patchedText, list.map((p) => p.id)), eol);
}

/**
 * 是否有「磁盘上带着我们的标记、但 journal 里没有」的文件。
 *
 * journal 被删/被清之后，这些文件没法自动还原（我们不知道原版是什么）。
 * 这种情况**必须报错**，不能让 `off` 返回 ok:true —— 那会让人以为已经干净了、接着去 git pull。
 */
function findUnmanaged(ROOT, ST_ROOT, journal) {
    const patches = loadPatches(ROOT);
    const byTarget = new Map();
    for (const patch of patches) {
        if (!byTarget.has(patch.target)) byTarget.set(patch.target, []);
        byTarget.get(patch.target).push(patch);
    }
    const targets = new Set(patches.map((p) => p.target));
    for (const target of Object.keys(journal.files)) targets.add(target);
    const unmanaged = [];
    for (const target of targets) {
        if (journal.files[target]) continue;
        const full = path.join(ST_ROOT, target);
        if (!fs.existsSync(full)) continue;
        const raw = fs.readFileSync(full, 'utf8');
        // 带标记 = 我们改的；或者文件里已经出现某个补丁的 after（旧「文件补丁模式」留下的改动）
        // —— 两种都还原不了，必须报出来，不能让 off 假装成功
        if (MARKER_RE.test(raw) || looksAlreadyPatched(raw, byTarget.get(target) || [])) unmanaged.push(target);
    }
    return unmanaged;
}

/** 读补丁开关状态（缺省视为开，与运行时引擎一致）。 */
export function readState(ROOT) {
    return readJson(path.join(ROOT, 'state', 'patches.json'), {}) || {};
}

export function isEnabled(ROOT, id) {
    return readState(ROOT)[id] !== false;
}

/** 开/关某个补丁（只改 <ROOT>/state/patches.json，不动磁盘上的酒馆源码）。 */
export function setEnabled(ROOT, id, on) {
    if (!id) return { ok: false, reason: 'no-id' };
    const file = path.join(ROOT, 'state', 'patches.json');
    const state = readJson(file, {}) || {};
    state[id] = Boolean(on);
    safeFs.configure({ root: ROOT });
    safeFs.writeFileSync(file, JSON.stringify(state, null, 2), { backup: true, label: 'patches-state' });
    return { ok: true, id, enabled: Boolean(on) };
}

/** 全量还原：备份复制回原位 + 校验 sha1。 */
export function revertAll(ROOT, ST_ROOT, { dryRun = false } = {}) {
    const report = { ok: true, dryRun, restored: [], skipped: [], errors: [] };
    if (!stVersionOf(ST_ROOT)) {
        // 路径指错了就别往里写
        return { ...report, ok: false, reason: 'st-version-unknown' };
    }
    const journal = readJournal(ROOT);
    const prevDryRun = safeFs.isDryRun();
    safeFs.configure({ root: ROOT, dryRun });
    for (const [target, entry] of Object.entries(journal.files)) {
        const full = path.join(ST_ROOT, target);
        const backupFile = backupFileOf(journal, entry);
        if (!backupFile || !fs.existsSync(backupFile)) {
            report.ok = false;
            report.errors.push({ target, reason: 'missing-backup' });
            continue;
        }
        const backupText = fs.readFileSync(backupFile, 'utf8');
        if (sha1(backupText) !== entry.originalSha1) {
            report.ok = false;
            report.errors.push({ target, reason: 'backup-sha-mismatch' });
            continue;
        }
        if (!fs.existsSync(full)) {
            report.ok = false;
            report.errors.push({ target, reason: 'target-missing' });
            continue;
        }
        const info = stateOf(full, entry);
        if (info.state === 'original') {
            report.skipped.push(target);
            delete journal.files[target];
            continue;
        }
        if (info.state !== 'patched') {
            report.ok = false;
            report.errors.push({ target, reason: 'modified-externally' });
            continue;
        }
        if (!dryRun) {
            const nextText = info.avatarBlock ? withAvatarBlock(backupText) : backupText;
            safeFs.writeFileSync(full, nextText, { backup: false, label: `materialize-revert:${target}` });
        }
        report.restored.push(target);
    }
    // journal 之外还带着标记的文件：还原不了，必须说出来
    const unmanaged = findUnmanaged(ROOT, ST_ROOT, journal);
    if (unmanaged.length) {
        report.ok = false;
        report.unmanaged = unmanaged;
        report.errors.push({ reason: 'unmanaged-files', targets: unmanaged });
        report.hint = '这些文件被改过但找不到备份：手工 `git checkout -- <文件>`，或从 backup/materialized/<时间戳>/ 复制回去';
    }
    if (!dryRun && report.ok) {
        try {
            fs.mkdirSync(path.dirname(journalPath(ROOT)), { recursive: true });
            safeFs.writeFileSync(journalPath(ROOT), JSON.stringify({ ...journal, files: {}, restoredAt: Date.now(), version: 1 }, null, 2), {
                backup: true,
                label: 'materialize-journal',
            });
        } catch (error) {
            // 和 materialize() 的约定一致：不往上抛裸异常，把失败写进 errors
            report.ok = false;
            report.errors.push({ reason: 'journal-write-failed', message: String(error?.message || error) });
        }
    }
    safeFs.configure({ root: ROOT, dryRun: prevDryRun });
    return report;
}

// ── 命令行入口 ─────────────────────────────────────────────
function cli() {
    const argv = process.argv.slice(2);
    const flag = (name, fallback = '') => {
        const at = argv.indexOf(`--${name}`);
        return at === -1 ? fallback : (argv[at + 1] || '');
    };
    const has = (name) => argv.includes(`--${name}`);
    const mode = flag('patches', 'status');
    const ROOT = path.resolve(flag('root', path.resolve(HERE, '..', '..', '..')));
    const ST_ROOT = path.resolve(flag('st', process.env.TT_ST || process.cwd()));
    const dryRun = has('dry-run');
    const only = flag('only') ? flag('only').split(',').map((s) => s.trim()) : null;

    if (mode === 'status') {
        const result = status(ROOT, ST_ROOT, { viaProxy: has('via-proxy') });
        if (has('json')) {
            console.log(JSON.stringify(result, null, 2));
            return;
        }
        console.log(`酒馆 ${result.stVersion || '(未知)'}：${result.gate.ok ? '版本闸门通过' : '闸门拦截 ' + result.gate.unsupported.join(',')}`);
        const label = { original: '原版', patched: '已物化', modified: '被外部改过', missing: '文件缺失' };
        for (const file of result.files) {
            console.log(`  ${(label[file.state] || file.state).padEnd(6)} ${file.target}  (${file.patches.join(',') || '无补丁'})`);
        }
        return;
    }
    if (mode === 'materialized') {
        console.log(JSON.stringify(materialize(ROOT, ST_ROOT, {
            dryRun,
            only,
            // --strict：任何一个启用中的补丁不在审计区间就整次拒绝。
            // install.sh 的升级流程靠它判断「新版本还在不在已审计区间」（非 strict 时闸门跳过也是 ok:true）
            strict: has('strict'),
            viaProxy: has('via-proxy'),
        }), null, 2));
        return;
    }
    if (mode === 'off') {
        console.log(JSON.stringify(revertAll(ROOT, ST_ROOT, { dryRun }), null, 2));
        return;
    }
    console.log(JSON.stringify({ ok: false, reason: 'unknown-mode', mode }, null, 2));
}

// 入口判断要比 realpath：从软链路径调用时（比如排练用的 ROOT 是指向安装目录的软链），
// import.meta.url 是真实路径，而 argv[1] 是软链路径，直接比会「静默什么都不做」。
const isMain = (() => {
    try {
        if (!process.argv[1]) return false;
        const real = fs.realpathSync(fileURLToPath(import.meta.url));
        const invoked = fs.realpathSync(path.resolve(process.argv[1]));
        return real === invoked;
    } catch {
        return process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
    }
})();
if (isMain) {
    cli();
}








