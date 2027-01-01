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
 *   - **哈希**：末尾那行按文件类型生成的 `[stmd-patched: ...]` 标记（HTML 用尖括号注释、CSS 用块注释、
 *     JS 等用 `//`）只是给人看的注释，判断状态时先剥掉再算 sha1；
 *     但"是不是我们的版本"那一条用带标记的原文哈希（patchedSha1 就是带标记算的）。
 *     HTML/CSS 不能用 `//`：HTML 里的会被浏览器当可见文字渲染出来，CSS 里则是非法语法。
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
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as safeFs from './safeFs.mjs';
import * as originals from './originals.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * 引擎文件在两个位置之一：仓库里是 services/plugins/tavern-tools/boot/（本地工具用），
 * 服务器上只有 <安装根>/boot/。这里按存在性挑一个，别写死相对层级。
 */
const enginePath = [path.join(HERE, 'boot', 'engine.mjs'), path.resolve(HERE, '..', '..', '..', 'boot', 'engine.mjs')]
    .find((candidate) => fs.existsSync(candidate));
if (!enginePath) throw new Error('找不到补丁引擎 boot/engine.mjs');
const { applyPatch, inRange, versionAtLeast } = await import(pathToFileURL(enginePath).href);
const GROUPS = ['perf', 'ios', 'logo'];
const MARKER_TAG = '[stmd-patched: ';
// 尾标记的三种注释写法都要认；旧版所有文件都用 `//`（HTML/CSS 也写过），必须继续能剥，
// 否则已物化的老文件会被误判成外部改动，或者还原时把旧标记留在正文里。
const MARKER_RE = /\r?\n?(?:\/\/[ \t]*\[stmd-patched: [^\]]*\]|<!--[ \t]*\[stmd-patched: [^\]]*\][ \t]*-->|\/\*[ \t]*\[stmd-patched: [^\]]*\][ \t]*\*\/)[ \t]*\r?\n?$/;
// 主插件的头像模块往 public/index.html 里注入的前端脚本块。它和物化补丁都会改同一个文件：
// 状态比对 / 重放 / 还原时把它当可叠加层，不把它算成「被外部改过」。
const AVATAR_BLOCK_START = '<!-- tavern-avatar frontend start -->';
const AVATAR_BLOCK_END = '<!-- tavern-avatar frontend end -->';
const AVATAR_BLOCK_RE = /\n?[ \t]*<!-- tavern-avatar frontend start -->[\s\S]*?<!-- tavern-avatar frontend end -->\n?/g;
const AVATAR_BLOCK_BODY_RE = /<!-- tavern-avatar frontend start -->[\s\S]*?<!-- tavern-avatar frontend end -->/;
const AVATAR_TAG = '<script src="/api/plugins/tavern-tools/avatar/frontend/avatar-opt.js" defer></script>';
// 0.8.70 合并前的独立插件注入地址。只在识别旧备份/旧原版哈希时兼容，新写回一律用 AVATAR_TAG。
const LEGACY_AVATAR_TAG = '<script src="/api/plugins/tavern-avatar/frontend/avatar-opt.js" defer></script>';

function hasAvatarBlock(text) {
    return text.includes(AVATAR_BLOCK_START) && text.includes(AVATAR_BLOCK_END);
}

function stripAvatarBlock(text) {
    return text.replace(AVATAR_BLOCK_RE, '\n');
}

/** 重新插回/规范化为内置头像模块的前端脚本块（旧独立插件的 URL 一并升级成主插件新路径）。 */
function withAvatarBlock(text, tag = AVATAR_TAG) {
    const block = `${AVATAR_BLOCK_START}\n${tag}\n${AVATAR_BLOCK_END}`;
    if (hasAvatarBlock(text)) return text.replace(AVATAR_BLOCK_BODY_RE, block);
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
                upstreamFixedIn: typeof meta.upstreamFixedIn === 'string' ? meta.upstreamFixedIn : '',
                requires: Array.isArray(meta.requires) ? meta.requires : [],
                requiresProxy: meta.requiresProxy === true,
                defaultEnabled: meta.defaultEnabled !== false,
                hunks,
            });
        }
    }
    return out.sort((a, b) => a.group.localeCompare(b.group) || a.id.localeCompare(b.id));
}

function enabledIds(ROOT, patches = []) {
    const state = readJson(path.join(ROOT, 'state', 'patches.json'), {}) || {};
    const defaults = new Map(patches.map((patch) => [patch.id, patch.defaultEnabled !== false]));
    return (id) => (typeof state[id] === 'boolean' ? state[id] : (defaults.get(id) ?? true));
}

function supportedBy(patch, stVersion) {
    return Boolean(stVersion) && patch.supports.some((range) => inRange(stVersion, range));
}

/** 上游已官方修掉的补丁不再参与版本闸门/物化；否则 fresh install 会被它一直挡住。 */
function fixedByUpstream(patch, stVersion) {
    return Boolean(patch.upstreamFixedIn && stVersion && versionAtLeast(stVersion, patch.upstreamFixedIn));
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
 * 注释格式按目标文件类型选：HTML 必须用 `<!-- -->`，否则标记会变成页面上的可见文字。
 */
function markerFor(target, ids) {
    const body = `${MARKER_TAG}${ids.join(',')}]`;
    const ext = path.extname(String(target || '')).toLowerCase();
    if (ext === '.html' || ext === '.htm') return `<!-- ${body} -->`;
    if (ext === '.css') return `/* ${body} */`;
    return `// ${body}`;
}

function withMarker(text, ids, target = '') {
    const clean = text.replace(MARKER_RE, '');
    return `${clean}\n${markerFor(target, ids)}\n`;
}

function stripMarker(text) {
    return text.replace(MARKER_RE, '');
}

/**
 * 两个「带标记的补丁产物」是否同一份文本：容许尾标记注释格式不同（旧 `//` 与新的 HTML/CSS 注释）。
 * 只用于认领我们自己的产物（journal 丢失时重算，或已卸载清场的 salvage），不用于原版比对。
 */
function sameMarkedProduct(raw, expected) {
    if (!raw || !expected) return false;
    if (sha1(raw) === sha1(expected)) return true;
    const rawStripped = stripMarker(raw);
    if (rawStripped === raw) return false; // 磁盘内容不带标记，不做宽松匹配
    return sha1(rawStripped) === sha1(stripMarker(expected));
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
    const history = new Set([entry.patchedSha1, ...(Array.isArray(entry.patchedHistory) ? entry.patchedHistory : [])].filter(Boolean));
    if (history.has(sha1(raw))) {
        return { state: 'patched', raw, stripped, historical: sha1(raw) !== entry.patchedSha1, avatarBlock: hasAvatarBlock(raw) };
    }
    // 0.8.46 内置 tavern-avatar 后 index.html 可能多出一段它注入的前端脚本。
    // 补丁本身的哈希仍然对得上（去掉这段后再比）；不算外部改动，否则总开关会报坏。
    if (hasAvatarBlock(raw)) {
        const plain = stripAvatarBlock(raw);
        if (history.has(sha1(plain))) {
            return { state: 'patched', raw, stripped, avatarBlock: true, historical: sha1(plain) !== entry.patchedSha1 };
        }
        // 0.8.70 把旧独立插件的注入地址换成了主插件的新地址。旧 journal 的 patchedSha1/
        // originalSha1 可能本身就带着旧地址的 avatar 块：按旧地址还原一份来比对，别把文件误报成外部改动。
        if (history.has(sha1(withAvatarBlock(raw, LEGACY_AVATAR_TAG)))) {
            return { state: 'patched', raw, stripped, avatarBlock: true, historical: true };
        }
        if (sha1(withAvatarBlock(stripped, LEGACY_AVATAR_TAG)) === entry.originalSha1) {
            return { state: 'original', raw, stripped, avatarBlock: true };
        }
        if (sha1(stripAvatarBlock(stripped)) === entry.originalSha1) return { state: 'original', raw, stripped, avatarBlock: true };
    }
    return { state: 'modified', raw, stripped };
}

/**
 * 当前状态。
 */
export function status(ROOT, ST_ROOT, { viaProxy = false, originalsDir = '' } = {}) {
    const stVersion = stVersionOf(ST_ROOT);
    const patches = loadPatches(ROOT);
    const isEnabled = enabledIds(ROOT, patches);
    const journal = readJournal(ROOT);
    const officialSet = readOfficialSet(ROOT, stVersion, originalsDir);
    const gitCache = new Map();
    // 和 materialize() 用同一套过滤：没审计的、只在反代下生效的补丁不参与，
    // 否则「状态」和「实际会打什么」两套口径，升到新版后会把干净文件报成被外部改过。
    const enabled = patches.filter((p) => isEnabled(p.id) && !fixedByUpstream(p, stVersion));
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
            const official = baselineForTarget(officialSet, ST_ROOT, target, stVersion, gitCache);
            if (official && isOfficialContent(info.raw, official)) {
                // 官方归档或干净 git HEAD 已证明是当前版本原版；即使新版本锚点尚未适配，也不该报“被改过”。
                item.state = 'original';
            } else {
                // 没有官方对照：能干净套上、且文件里还没有任何补丁的改后文本，才算还是原版
                const tries = applyStrict(info.raw, byTarget.get(target) || []);
                if (!tries.ok || looksAlreadyPatched(info.raw, byTarget.get(target) || [])) item.state = 'modified';
            }
        }
        if (item.state === 'modified' && entry) {
            const official = baselineForTarget(officialSet, ST_ROOT, target, stVersion, gitCache);
            if (official && isOfficialContent(info.raw, official)) {
                // 用户绕过我们直接升级了酒馆：旧 journal 只是过期记录，当前文件是新的官方原版。
                item.state = 'original';
                item.upstreamOriginal = true;
            }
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

/** 归档用 LF 文本记指纹；Windows 工作区可能是 CRLF，比较时归一化，写回时再跟随工作区。 */
function lfSha1(text) {
    return sha1(String(text).replace(/\r\n/g, '\n'));
}

/** 读官方原版集合；失败只返回原因，不抛裸异常。 */
function readOfficialSet(ROOT, stVersion, originalsDir) {
    try {
        return originals.loadVersion(ROOT || '', stVersion, originalsDir);
    } catch (error) {
        return { ok: false, reason: 'originals-load-failed', message: String(error?.message || error) };
    }
}

/**
 * 归档还没跟上新 ST 版本时的只读本地证据：`git show HEAD:<target>` 的官方基线内容。
 * 它只能说明“工作区等于当前提交”，不证明提交来自官方；所以只用于“没有归档时的保守识别与降级”，
 * 仍校验内容，不写仓库、不 checkout，也不把本地提交冒充官方哈希清单。
 */
function gitHeadFile(ST_ROOT, target, stVersion, cache = null) {
    if (cache?.has(target)) return cache.get(target);
    let result = null;
    try {
        const shown = spawnSync('git', ['-C', ST_ROOT, 'show', `HEAD:${target}`], {
            encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 5000,
        });
        if (shown.status === 0 && !shown.error && typeof shown.stdout === 'string') {
            const rev = spawnSync('git', ['-C', ST_ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5000 });
            const tag = spawnSync('git', ['-C', ST_ROOT, 'describe', '--tags', '--exact-match', 'HEAD'], { encoding: 'utf8', timeout: 5000 });
            const tags = tag.status === 0 ? String(tag.stdout || '').split(/\r?\n/).map((s) => s.trim()) : [];
            // 本地 HEAD 只有在“正好是当前版本号对应的官方标签”时才能当受信基线；
            // 分支/本地提交不是官方原版证明，不能凭它免确认覆盖。
            const trusted = Boolean(stVersion) && tags.includes(stVersion);
            const text = shown.stdout;
            result = {
                text,
                sha1: lfSha1(text),
                size: Buffer.byteLength(text, 'utf8'),
                commit: rev.status === 0 ? rev.stdout.trim() : '',
                source: 'git-head',
                tag: trusted ? stVersion : '',
                trusted,
            };
        }
    } catch { /* 不是 git 检出：没有这个回退来源 */ }
    if (cache) cache.set(target, result);
    return result;
}

/** 官方归档优先；没有该版本归档时，退回只读的本地 Git HEAD。 */
function baselineForTarget(officialSet, ST_ROOT, target, stVersion, cache = null) {
    if (officialSet.ok && officialSet.files?.[target]) {
        return { ...officialSet.files[target], commit: officialSet.commit || '', source: 'archive' };
    }
    const fallback = gitHeadFile(ST_ROOT, target, stVersion, cache);
    return fallback?.trusted ? fallback : null;
}

/** 目标被截成空文件时没有行尾线索，就参考同仓 package.json/工作区，别在 Windows 检出里写 LF。 */
function workspaceEol(ST_ROOT, currentRaw) {
    if (currentRaw.includes('\r\n')) return '\r\n';
    if (currentRaw.includes('\n')) return '\n';
    for (const sample of ['package.json', 'server.js']) {
        try {
            const text = fs.readFileSync(path.join(ST_ROOT, sample), 'utf8');
            if (text.includes('\r\n')) return '\r\n';
            if (text.includes('\n')) return '\n';
        } catch { /* 试下一个 */ }
    }
    return '\n';
}

/** 原版文本按当前工作区的行尾写，避免把 Windows 的 CRLF 换掉。 */
function officialForWorkspace(official, currentRaw, ST_ROOT = '') {
    return withEol(official.text, workspaceEol(ST_ROOT, currentRaw));
}

/**
 * 旧版物化可能把已经注入的 avatar 前端块一起当成了“原版基线”备份。
 * 官方归档本身没有这段；两种形式都应能对上 journal 记录的原始哈希。
 */
function matchesOriginalHash(text, originalSha1) {
    return Boolean(originalSha1) && (sha1(text) === originalSha1
        || sha1(withAvatarBlock(text)) === originalSha1
        || sha1(withAvatarBlock(text, LEGACY_AVATAR_TAG)) === originalSha1);
}

/** 当前磁盘内容是不是这份官方原版（忽略 CRLF/LF 与我们一起装的 avatar 注入块）。 */
function isOfficialContent(raw, official) {
    const text = hasAvatarBlock(raw) ? stripAvatarBlock(raw) : raw;
    return lfSha1(text) === official.sha1;
}

function verifiedBackup(journal, entry) {
    const backupFile = backupFileOf(journal, entry);
    if (!backupFile || !fs.existsSync(backupFile)) return { ok: false, reason: 'missing-backup' };
    let text;
    try {
        text = fs.readFileSync(backupFile, 'utf8');
    } catch {
        return { ok: false, reason: 'missing-backup' };
    }
    if (sha1(text) !== entry.originalSha1) return { ok: false, reason: 'backup-sha-mismatch' };
    return { ok: true, text, path: backupFile };
}

function sameRecordedVersion(journal, entry, stVersion) {
    const recorded = entry?.baselineVersion;
    // 老版 journal 没有 entry 自己的代际；不能拿可能已被旧代码污染的顶层 stVersion 冒充证明。
    return Boolean(recorded) && recorded === stVersion;
}

/** 一份备份属于哪一代：同代才允许拿旧备份当恢复源，跨代必须走当前版本归档。 */
function sameGeneration(journal, entry, stVersion, officialSet) {
    if (!sameRecordedVersion(journal, entry, stVersion)) return false;
    return true;
}

/**
 * 为一个“当前仍是我们的”文件选恢复源。返回 {ok,text,source} 或 {ok:false, reason}。
 * 这是只取字节的函数；是否允许还原由调用方先按 stateOf / 当前版本归档判断。
 */
function pickRestoreOriginal({ journal, entry, target, stVersion, officialSet, fallbackOfficial = null, currentRaw, ST_ROOT = '' }) {
    const backup = verifiedBackup(journal, entry);
    const official = officialSet?.ok ? (officialSet.files?.[target] || fallbackOfficial) : fallbackOfficial;
    const archiveText = official ? officialForWorkspace(official, currentRaw, ST_ROOT) : '';
    const sourceName = official?.source === 'git-head' ? 'git-head' : 'archive';
    const same = sameGeneration(journal, entry, stVersion, officialSet);

    if (same && backup.ok) return { ok: true, text: backup.text, source: 'backup' };
    // 同代备份丢了/坏了，但官方归档与 journal 记的原版是同一份（按工作区行尾）→ 归档可替换备份。
    if (official && same) {
        if (matchesOriginalHash(archiveText, entry.originalSha1)) return { ok: true, text: archiveText, source: sourceName };
    }
    if (official && !same && !entry.baselineVersion && journal.stVersion === stVersion && !matchesOriginalHash(archiveText, entry.originalSha1)) {
        // 老 journal 的顶层版本可能已被旧代码污染；同版本但无代际、官方哈希又对不上，
        // 分不清是“自定义基线”还是“旧版备份错标成新版”，不能猜着还原。
        return { ok: false, reason: 'baseline-unverified' };
    }
    if (official && !same) {
        // ST 已换代：恢复目标应是“当前新版官方原版”，不是把旧备份盖回新版。
        return { ok: true, text: archiveText, source: `${sourceName}-current-version` };
    }
    if (backup.ok && !sameRecordedVersion(journal, entry, stVersion)) {
        return { ok: false, reason: 'no-current-original' };
    }
    return { ok: false, reason: backup.ok ? 'baseline-unverified' : backup.reason };
}

/**
 * 全量物化：还原不该存在的 → 按当前开关重放 → 写盘。
 * 两阶段：先算完整计划（任何冲突都不写），再统一落盘。
 */
export function materialize(ROOT, ST_ROOT, {
    dryRun = false,
    only = null,
    strict = false,
    viaProxy = false,
    originalsDir = '',
    replaceTargets = [],
    skipTargets = [],
} = {}) {
    const report = {
        ok: true, dryRun, changed: [], restored: [], skipped: [], errors: [],
        skippedUnsupported: [], skippedProxy: [], skippedExternal: [], conflicts: [], conflictBackups: [],
    };
    const stVersion = stVersionOf(ST_ROOT);
    if (!stVersion) return { ...report, ok: false, reason: 'st-version-unknown' };
    const replaced = new Set(Array.isArray(replaceTargets) ? replaceTargets : (replaceTargets ? [replaceTargets] : []));
    const skipConflicts = new Set(Array.isArray(skipTargets) ? skipTargets : (skipTargets ? [skipTargets] : []));
    const skippedConflict = (target, kind) => {
        report.conflicts.push({ target, kind, action: 'skip' });
        report.skipped.push(target);
        report.skippedExternal.push({ target, reason: 'modified-externally' });
        return true;
    };
    const officialSet = readOfficialSet(ROOT, stVersion, originalsDir);
    const gitCache = new Map();
    report.originals = officialSet.ok
        ? { version: stVersion, commit: officialSet.commit || '', files: Object.keys(officialSet.files || {}).length }
        : { version: stVersion, error: officialSet.reason || 'originals-unavailable' };

    const patches = loadPatches(ROOT);
    const isEnabled = enabledIds(ROOT, patches);
    const enabled = patches.filter((p) => isEnabled(p.id) && !fixedByUpstream(p, stVersion));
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
        if (!fs.existsSync(full)) {
            plan.push({ target, kind: 'skip', entry, why: 'target-missing' });
            continue;
        }
        const info = stateOf(full, entry);
        if (info.state === 'original') {
            plan.push({ target, kind: 'skip', entry, why: 'already-original' });
            continue;
        }
        if (info.state === 'modified') {
            const official = baselineForTarget(officialSet, ST_ROOT, target, stVersion, gitCache);
            if (official && isOfficialContent(info.raw, official)) {
                // 用户直接升级了酒馆；旧补丁已被新版原版覆盖，没有“我们的改动”可还了。
                plan.push({ target, kind: 'skip', entry, why: 'already-original' });
                continue;
            }
            report.ok = false;
            report.errors.push({ target, reason: 'modified-externally' });
            continue;
        }
        const official = baselineForTarget(officialSet, ST_ROOT, target, stVersion, gitCache);
        const restore = pickRestoreOriginal({
            journal, entry, target, stVersion, officialSet, fallbackOfficial: official, currentRaw: info.raw, ST_ROOT,
        });
        if (!restore.ok) {
            report.ok = false;
            report.errors.push({ target, reason: restore.reason });
            continue;
        }
        plan.push({
            target, kind: 'revert', entry,
            text: info.avatarBlock ? withAvatarBlock(restore.text) : restore.text,
            source: restore.source,
        });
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
        const raw = fs.readFileSync(full, 'utf8');
        const official = baselineForTarget(officialSet, ST_ROOT, target, stVersion, gitCache);
        const archiveBase = official ? officialForWorkspace(official, raw, ST_ROOT) : '';
        let baseText;
        let conflictText = null;
        let baselineFromArchive = false;
        if (entry) {
            const info = stateOf(full, entry);
            if (info.state === 'modified') {
                if (official && isOfficialContent(raw, official)) {
                    // 新版酒馆官方原版覆盖了旧补丁：这是干净的新基线，不是外部乱改。
                    baseText = archiveBase;
                    baselineFromArchive = true;
                } else if (replaced.has(target)) {
                    if (!official) {
                        report.ok = false;
                        report.errors.push({ target, reason: 'no-trusted-original' });
                        continue;
                    }
                    baseText = archiveBase;
                    conflictText = raw;
                    baselineFromArchive = true;
                    report.conflicts.push({ target, kind: 'external-or-mixed', action: 'replace' });
                } else if (skipConflicts.has(target)) {
                    skippedConflict(target, 'external-or-mixed');
                    continue;
                } else {
                    report.ok = false;
                    report.conflicts.push({ target, kind: 'external-or-mixed', action: 'required' });
                    report.errors.push({ target, reason: 'modified-externally' });
                    continue;
                }
            } else if (info.state === 'original') {
                if (sameRecordedVersion(journal, entry, stVersion) || (official && isOfficialContent(raw, official))) {
                    baseText = official && isOfficialContent(raw, official) ? archiveBase : raw;
                    if (official && isOfficialContent(raw, official)) baselineFromArchive = true;
                } else if (official && replaced.has(target)) {
                    // 旧版本原版还没来得及被 git 覆盖：用户确认后可换到当前版本官方基线。
                    baseText = archiveBase;
                    conflictText = raw;
                    baselineFromArchive = true;
                    report.conflicts.push({ target, kind: 'stale-previous-original', action: 'replace' });
                } else if (skipConflicts.has(target)) {
                    skippedConflict(target, 'stale-previous-original');
                    continue;
                } else {
                    report.ok = false;
                    report.conflicts.push({ target, kind: 'stale-previous-original', action: 'required' });
                    report.errors.push({ target, reason: 'modified-externally' });
                    continue;
                }
            } else {
                // 当前仍是我们的补丁版：同代优先用原备份，备份缺失/损坏再由匹配的官方归档补位。
                if (!sameRecordedVersion(journal, entry, stVersion)) {
                    if (!official) {
                        report.ok = false;
                        report.errors.push({ target, reason: 'no-current-original' });
                        continue;
                    }
                    // 老版 journal 没有每项 baselineVersion，而顶层 stVersion 可能已被旧代码污染成当前版本。
                    // 这种“同版本但无代际”的备份只有在官方原版哈希对得上时才可信，否则不拿它当基座。
                    if (!entry.baselineVersion && journal.stVersion === stVersion && !matchesOriginalHash(archiveBase, entry.originalSha1)) {
                        report.ok = false;
                        report.errors.push({ target, reason: 'baseline-unverified' });
                        continue;
                    }
                    baseText = archiveBase;
                    baselineFromArchive = true;
                } else {
                    const backup = verifiedBackup(journal, entry);
                    if (backup.ok) {
                        baseText = backup.text;
                    } else if (official && matchesOriginalHash(archiveBase, entry.originalSha1)) {
                        baseText = archiveBase;
                        baselineFromArchive = true;
                    } else {
                        report.ok = false;
                        report.errors.push({ target, reason: backup.reason || 'baseline-unverified' });
                        continue;
                    }
                }
            }
        } else {
            if (!official) {
                report.ok = false;
                report.errors.push({ target, reason: 'no-trusted-original' });
                continue;
            }
            if (isOfficialContent(raw, official)) {
                baseText = archiveBase;
                baselineFromArchive = true;
            } else {
                // journal 丢了也能认：从官方原版重算一次，哈希一模一样才是我们的产物。
                const probe = applyStrict(archiveBase, list);
                let expected = probe.ok ? applyText(archiveBase, probe.text, list, target) : '';
                if (expected && hasAvatarBlock(raw)) expected = withAvatarBlock(expected);
                if (expected && sameMarkedProduct(raw, expected)) {
                    baseText = archiveBase;
                    baselineFromArchive = true;
                } else if (replaced.has(target)) {
                    baseText = archiveBase;
                    conflictText = raw;
                    baselineFromArchive = true;
                    report.conflicts.push({ target, kind: 'external-or-mixed', action: 'replace' });
                } else if (skipConflicts.has(target)) {
                    skippedConflict(target, 'external-or-mixed');
                    continue;
                } else {
                    report.ok = false;
                    report.conflicts.push({ target, kind: 'external-or-mixed', action: 'required' });
                    report.errors.push({ target, reason: 'modified-externally' });
                    continue;
                }
            }
        }

        const applied = applyStrict(baseText, list);
        if (!applied.ok) {
            report.ok = false;
            report.errors.push({ target, reason: 'anchor-missing', patches: applied.failed });
            continue;
        }
        // 当前文件若有 avatar 注入块而补丁基线里没有（本文件是后装的），重放时把它带回来。
        // 若备份基线本身就包含这段（在装 avatar 之后才开始物化），withAvatarBlock 是幂等的。
        let patchedText = applyText(baseText, applied.text, list, target);
        if (hasAvatarBlock(raw)) patchedText = withAvatarBlock(patchedText);
        if (sha1(raw) === sha1(patchedText) && entry && conflictText === null) {
            plan.push({ target, kind: 'skip', entry, why: 'already-materialized' });
            continue;
        }
        plan.push({
            target, kind: 'write', entry, text: patchedText, baseText, list,
            conflictText, baselineFromArchive,
            baselineVersion: baselineFromArchive ? stVersion : '',
            baselineCommit: baselineFromArchive ? (official?.commit || officialSet.commit || '') : '',
            baselineSource: baselineFromArchive ? (official?.source === 'git-head' ? 'git-head' : 'archive') : '',
        });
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
            safeFs.writeFileSync(journalPath(ROOT), JSON.stringify({ ...journal, stVersion, version: 2 }, null, 2), {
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

    let conflictDir = '';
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
                // 外部文件只有在用户明确同意后才替换；先留一份永不自动删除的冲突快照。
                let conflictBackup = '';
                if (step.conflictText !== null) {
                    if (!conflictDir) conflictDir = path.join(ROOT, 'backup', 'conflicts', stamp());
                    const conflictFull = path.join(conflictDir, step.target);
                    fs.mkdirSync(path.dirname(conflictFull), { recursive: true });
                    fs.writeFileSync(conflictFull, step.conflictText, 'utf8');
                    if (sha1(fs.readFileSync(conflictFull, 'utf8')) !== sha1(step.conflictText)) {
                        report.ok = false;
                        report.errors.push({ target: step.target, reason: 'conflict-backup-verify-failed' });
                        break;
                    }
                    conflictBackup = path.relative(ROOT, conflictFull);
                    report.conflictBackups.push({
                        target: step.target, path: conflictFull, backup: conflictBackup, sha1: sha1(step.conflictText),
                    });
                }
                const backupRel = `${sha1(step.baseText).slice(0, 8)}/${step.target}`;
                const backupFile = path.join(backupDir, backupRel);
                fs.mkdirSync(path.dirname(backupFile), { recursive: true });
                let existingBackupOk = false;
                try { existingBackupOk = fs.existsSync(backupFile) && sha1(fs.readFileSync(backupFile, 'utf8')) === sha1(step.baseText); } catch { /* 当坏档重修 */ }
                if (!existingBackupOk) {
                    fs.writeFileSync(backupFile, step.baseText, 'utf8');
                    if (sha1(fs.readFileSync(backupFile, 'utf8')) !== sha1(step.baseText)) {
                        report.ok = false;
                        report.errors.push({ target: step.target, reason: 'backup-verify-failed' });
                        continue;
                    }
                }
                // 写前先记：万一写目标文件时挂了，journal 里已经有这条，重跑能自愈
                const old = journal.files[step.target] || step.entry || null;
                const history = [...(Array.isArray(old?.patchedHistory) ? old.patchedHistory : [])];
                if (old?.patchedSha1 && old.patchedSha1 !== sha1(step.text)) history.push(old.patchedSha1);
                journal.files[step.target] = {
                    originalSha1: sha1(step.baseText),
                    patchedSha1: sha1(step.text),
                    patchedHistory: [...new Set(history)].filter((h) => h && h !== sha1(step.text)),
                    patches: step.list.map((p) => p.id),
                    backup: backupRel,
                    // 这次写盘依据的是当前版本的官方基线或同代原备份，代际标记跟着当前 ST 走。
                    baselineVersion: stVersion,
                    baselineCommit: step.baselineCommit || old?.baselineCommit || '',
                    originalSource: step.baselineFromArchive ? (step.baselineSource || 'archive') : (old?.originalSource || 'local'),
                    conflictBackup,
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
function applyText(baseText, patchedText, list, target) {
    const eol = eolOf(baseText);
    return withEol(withMarker(patchedText, list.map((p) => p.id), target), eol);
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
    // 卸载时已经判定“不是我们的、原样保留”并销账的文件，可能仍留着旧标记。
    // 只豁免“磁盘内容仍等于销账时那份”的情况：之后若被重装/其它方式改成了新的无记录文件，仍需报警。
    const retiredHashes = new Map();
    for (const item of Array.isArray(journal.retired) ? journal.retired : []) {
        if (!item?.target || !item.retiredFileSha1) continue;
        if (!retiredHashes.has(item.target)) retiredHashes.set(item.target, new Set());
        retiredHashes.get(item.target).add(item.retiredFileSha1);
    }
    const unmanaged = [];
    for (const target of targets) {
        if (journal.files[target]) continue;
        const full = path.join(ST_ROOT, target);
        if (!fs.existsSync(full)) continue;
        const raw = fs.readFileSync(full, 'utf8');
        if (retiredHashes.get(target)?.has(sha1(raw))) continue;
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
    const value = readState(ROOT)[id];
    if (typeof value === 'boolean') return value;
    const patch = loadPatches(ROOT).find((item) => item.id === id);
    return patch ? patch.defaultEnabled !== false : true;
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

/**
 * 全量还原 / 清理退出。
 *
 * 默认严格：当前文件不是“原版/我们的补丁版”就整次拒绝，且先检查全部文件再写第一个字节。
 * allowExternal=true 只给卸载/清场用：能证明不是我们的（新版原版、外部修改）原样跳过并销账，
 * 不覆盖、不再让这些文件阻塞基础卸载。缺备份且无法从同版归档补回、目标缺失、来源不明的旧标记
 * 仍然按真错误中止；预检有错时一个文件都不写。
 */
export function revertAll(ROOT, ST_ROOT, {
    dryRun = false,
    allowExternal = false,
    onlyUpstreamOriginal = false,
    originalsDir = '',
    salvage = true,
} = {}) {
    const report = {
        ok: true, dryRun, restored: [], skipped: [], skippedExternal: [], retired: [],
        errors: [], restoreSources: [],
    };
    const stVersion = stVersionOf(ST_ROOT);
    if (!stVersion) {
        // 路径指错了就别往里写
        return { ...report, ok: false, reason: 'st-version-unknown' };
    }
    const journal = readJournal(ROOT);
    const officialSet = readOfficialSet(ROOT, stVersion, originalsDir);
    report.originals = officialSet.ok
        ? { version: stVersion, commit: officialSet.commit || '', files: Object.keys(officialSet.files || {}).length }
        : { version: stVersion, error: officialSet.reason || 'originals-unavailable' };
    const gitCache = new Map();
    const plans = [];

    // ── 阶段 1：只读预检，决定每个文件的命运 ─────────────────
    for (const [target, entry] of Object.entries(journal.files)) {
        const full = path.join(ST_ROOT, target);
        if (!fs.existsSync(full)) {
            report.errors.push({ target, reason: 'target-missing' });
            continue;
        }
        const raw = fs.readFileSync(full, 'utf8');
        const info = stateOf(full, entry);
        if (info.state === 'original') {
            plans.push({ kind: 'retire', target, entry, reason: 'already-original' });
            continue;
        }
        if (info.state === 'patched') {
            const official = baselineForTarget(officialSet, ST_ROOT, target, stVersion, gitCache);
            const restore = pickRestoreOriginal({
                journal, entry, target, stVersion, officialSet, fallbackOfficial: official, currentRaw: raw, ST_ROOT,
            });
            if (!restore.ok) {
                report.errors.push({ target, reason: restore.reason });
                continue;
            }
            plans.push({
                kind: 'restore', target, entry, source: restore.source, expectedRawSha1: sha1(raw),
                text: info.avatarBlock ? withAvatarBlock(restore.text) : restore.text,
            });
            continue;
        }
        if (info.state === 'modified') {
            const official = baselineForTarget(officialSet, ST_ROOT, target, stVersion, gitCache);
            const upstream = Boolean(official && isOfficialContent(info.raw, official));
            // 官方原版（含未归档版本的只读 git HEAD）已经被新版覆盖，所有关闭/卸载入口都直接销账。
            if (upstream) {
                plans.push({ kind: 'retire', target, entry, reason: 'upstream-original' });
                continue;
            }
            if (!allowExternal || onlyUpstreamOriginal) {
                report.errors.push({ target, reason: 'modified-externally' });
                continue;
            }
            plans.push({ kind: 'retire', target, entry, reason: 'external-or-modified' });
            continue;
        }
        report.errors.push({ target, reason: info.state === 'missing' ? 'target-missing' : 'unknown-state' });
    }

    // 没有 journal、但能由当前官方原版 + 当前补丁重算出我们产物的情况（journal 丢了）：
    // 只有卸载清场的 allowExternal 才尝试 salvage；普通 off 仍严格报警。
    if (salvage && allowExternal) {
        const unmanaged = findUnmanaged(ROOT, ST_ROOT, journal);
        const survivors = [];
        for (const target of unmanaged) {
            const full = path.join(ST_ROOT, target);
            const raw = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
            const official = baselineForTarget(officialSet, ST_ROOT, target, stVersion, gitCache);
            let expected = '';
            let base = '';
            if (raw && official) {
                base = officialForWorkspace(official, raw, ST_ROOT);
                const list = loadPatches(ROOT).filter((p) => p.target === target && isEnabled(ROOT, p.id) && supportedBy(p, stVersion));
                const applied = list.length ? applyStrict(base, list) : { ok: false };
                if (applied.ok) {
                    expected = applyText(base, applied.text, list, target);
                    if (hasAvatarBlock(raw)) expected = withAvatarBlock(expected);
                }
            }
            if (raw && official && expected && sameMarkedProduct(raw, expected)) {
                plans.push({
                    kind: 'salvage', target, reason: 'own-patch-without-journal',
                    source: 'archive', expectedRawSha1: sha1(raw),
                    text: hasAvatarBlock(raw) ? withAvatarBlock(base) : base,
                    originalSha1: sha1(base), patchedSha1: sha1(raw),
                });
            } else {
                survivors.push(target);
            }
        }
        if (survivors.length) {
            report.unmanaged = survivors;
            report.errors.push({ reason: 'unmanaged-files', targets: survivors });
            report.hint = '这些文件被改过，但既没有 journal，也无法证明是当前补丁的完整产物；未自动还原。';
        }
    } else if (salvage) {
        const unmanaged = findUnmanaged(ROOT, ST_ROOT, journal);
        if (unmanaged.length) {
            report.unmanaged = unmanaged;
            report.errors.push({ reason: 'unmanaged-files', targets: unmanaged });
            report.hint = '这些文件被改过但找不到 journal 对照；请手工还原或使用卸载清场尝试从官方归档恢复。';
        }
    }

    // 有任何一个真错误：零写入、journal 不动。避免“前面已还原、后面报错却说啥也没干”。
    if (report.errors.length) {
        report.ok = false;
        report.plan = plans.map((p) => `${p.kind}:${p.target}`);
        return report;
    }

    // ── 阶段 2：落盘（只有上面全通过才会到这里）────────────────
    const prevDryRun = safeFs.isDryRun();
    safeFs.configure({ root: ROOT, dryRun });
    const now = Date.now();
    const rememberRetired = (entry, target, reason, retiredFileSha1 = '') => {
        const list = Array.isArray(journal.retired) ? journal.retired : [];
        list.push({
            ...entry, target, retiredAt: now, retireReason: reason, retiredFileSha1,
        });
        // 审计线索留最多 500 条；再老的手工看 journal 备份/归档。
        journal.retired = list.slice(-500);
    };
    let dirty = false;
    try {
        for (const step of plans) {
            const full = path.join(ST_ROOT, step.target);
            if (step.kind === 'restore' || step.kind === 'salvage') {
                if (!dryRun) {
                    const still = fs.readFileSync(full, 'utf8');
                    if (sha1(still) !== step.expectedRawSha1) {
                        report.ok = false;
                        report.errors.push({ target: step.target, reason: 'changed-during-restore' });
                        break;
                    }
                    safeFs.writeFileSync(full, step.text, { backup: false, label: `materialize-revert:${step.target}` });
                    dirty = true;
                }
                if (step.entry) rememberRetired(step.entry, step.target, step.kind === 'salvage' ? step.reason : 'restored', sha1(step.text));
                else rememberRetired({
                    originalSha1: step.originalSha1, patchedSha1: step.patchedSha1,
                }, step.target, step.reason, sha1(step.text));
                delete journal.files[step.target];
                report.restored.push(step.target);
                report.restoreSources.push({ target: step.target, source: step.source });
                report.retired.push(step.target);
                continue;
            }
            if (step.kind === 'retire') {
                const observed = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
                rememberRetired(step.entry, step.target, step.reason, sha1(observed));
                delete journal.files[step.target];
                dirty = true;
                report.retired.push(step.target);
                if (step.reason === 'already-original') report.skipped.push(step.target);
                else {
                    report.skippedExternal.push({ target: step.target, source: step.reason });
                    report.skipped.push(step.target);
                }
            }
        }
    } catch (error) {
        report.ok = false;
        report.errors.push({ reason: 'write-failed', message: String(error?.message || error) });
    }

    if (!dryRun && dirty) {
        try {
            fs.mkdirSync(path.dirname(journalPath(ROOT)), { recursive: true });
            safeFs.writeFileSync(journalPath(ROOT), JSON.stringify({
                ...journal, restoredAt: now, version: 2,
            }, null, 2), {
                backup: true,
                label: 'materialize-journal',
            });
        } catch (error) {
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
    const originalsDir = flag('originals-dir', '');

    if (mode === 'status') {
        const result = status(ROOT, ST_ROOT, { viaProxy: has('via-proxy') });
        if (has('json')) {
            console.log(JSON.stringify(result, null, 2));
            return;
        }
        console.log(`酒馆 ${result.stVersion || '(未知)'}：${result.gate.ok ? '版本闸门通过' : '闸门拦截 ' + result.gate.unsupported.join(',')}`);
        const label = { original: '原版', patched: '已物化', modified: '被外部改过', missing: '文件缺失', unmanaged: '无记录' };
        for (const file of result.files) {
            console.log(`  ${(label[file.state] || file.state).padEnd(6)} ${file.target}  (${file.patches.join(',') || '无补丁'})`);
        }
        return;
    }
    if (mode === 'materialized') {
        const result = materialize(ROOT, ST_ROOT, {
            dryRun,
            only,
            // --strict：任何一个启用中的补丁不在审计区间就整次拒绝。
            // install.sh 的升级流程靠它判断「新版本还在不在已审计区间」（非 strict 时闸门跳过也是 ok:true）
            strict: has('strict'),
            viaProxy: has('via-proxy'),
            originalsDir,
            replaceTargets: flag('replace-external', '') ? flag('replace-external', '').split(',').map((s) => s.trim()).filter(Boolean) : [],
            skipTargets: flag('skip-external', '') ? flag('skip-external', '').split(',').map((s) => s.trim()).filter(Boolean) : [],
        });
        console.log(JSON.stringify(result, null, 2));
        if (!result.ok) process.exitCode = 1;
        return;
    }
    if (mode === 'off') {
        const result = revertAll(ROOT, ST_ROOT, {
            dryRun, originalsDir, allowExternal: has('allow-external'), onlyUpstreamOriginal: has('only-upstream-original'),
        });
        console.log(JSON.stringify(result, null, 2));
        if (!result.ok) process.exitCode = 1;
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
