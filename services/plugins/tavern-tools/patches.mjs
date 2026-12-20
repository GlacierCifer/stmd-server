/**
 * 酒馆前端补丁（iOS 专属 bug 修复 + 启动加速）。
 *
 * 为什么做成补丁而不是改扩展：
 * 这些 bug 在酒馆自己的前端代码里（`public/script.js`、`public/scripts/backgrounds.js`），
 * 扩展改不了。上游合并前，只能用"服务端把文件里的这段换成修好的那段"来兜。
 *
 * 设计约束：
 *   1. **精确字符串替换**，不做 diff/patch：找不到原文就报 conflict，绝不猜；
 *   2. 幂等：已经换过就报 applied，不会重复替换；
 *   3. 写之前备份到 `<root>/backup/patches/`，可回滚；
 *   4. 只允许操作补丁 meta 里写死的 `target`，不接受请求传路径。
 *   5. 分组：`patches/ios/`（修 bug，默认值得装）与 `patches/perf/`（性能优化，按需开）；
 *      两边同一套格式，`id` 全局唯一，`meta.restart` 为真表示改的是服务端文件、要重启酒馆。
 */
import fs from 'node:fs';
import path from 'node:path';
import * as safeFs from './safeFs.mjs';

const PATCH_ROOTS = ['patches/ios', 'patches/perf', 'patches/logo'];

function readMeta(dir) {
    try {
        return JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    } catch {
        return null;
    }
}

function readHunks(dir) {
    const out = [];
    for (let i = 0; ; i += 1) {
        const before = path.join(dir, `hunk-${i}.before.txt`);
        const after = path.join(dir, `hunk-${i}.after.txt`);
        if (!fs.existsSync(before) || !fs.existsSync(after)) break;
        out.push({
            before: fs.readFileSync(before, 'utf8'),
            after: fs.readFileSync(after, 'utf8'),
        });
    }
    return out;
}

/** 在 patches/ios、patches/perf 里按 id 找目录；找不到返回 null。 */
function findPatchDir(ROOT, id) {
    for (const root of PATCH_ROOTS) {
        const dir = path.join(ROOT, root, id);
        if (fs.existsSync(path.join(dir, 'meta.json'))) return dir;
    }
    return null;
}

/** 一个文件里的多个 hunk 合成整体状态。 */
function summarize(hunkStates) {
    if (hunkStates.includes('conflict')) return 'conflict';
    if (hunkStates.every((state) => state === 'applied')) return 'applied';
    if (hunkStates.every((state) => state === 'pending')) return 'pending';
    if (hunkStates.includes('applied') && hunkStates.includes('pending')) return 'partial';
    return 'unknown';
}

const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 行尾无关的匹配。
 *
 * Windows 上 clone 的酒馆文件是 CRLF、Linux 上是 LF；补丁块是按 LF 存的。
 * 精确 includes 会在 CRLF 上全部误报 conflict，所以用「把换行替换成 \r?\n」的正则来匹配。
 */
function looseRegex(block) {
    const normalized = block.replace(/\r\n/g, '\n').replace(/\n$/, '');
    const pattern = normalized.split('\n').map((line) => escapeRe(line)).join('\\r?\\n');
    return new RegExp(pattern);
}

function eolOf(text) {
    return text.includes('\r\n') ? '\r\n' : '\n';
}

function withEol(block, eol) {
    return block.replace(/\r\n/g, '\n').replace(/\n/g, eol);
}

function readStVersion(ST_ROOT) {
    try {
        return String(JSON.parse(fs.readFileSync(path.join(ST_ROOT, 'package.json'), 'utf8')).version || '').trim();
    } catch {
        return '';
    }
}

/** 数字点分版本比较：a >= b。与 boot/engine.mjs 的 versionAtLeast 同义。 */
function versionAtLeast(a, b) {
    const pa = String(a).split('.').map((x) => parseInt(x, 10) || 0);
    const pb = String(b).split('.').map((x) => parseInt(x, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
        const d = (pa[i] || 0) - (pb[i] || 0);
        if (d !== 0) return d > 0;
    }
    return true;
}

function inRange(version, range) {
    const text = String(range || '').trim();
    if (!text) return false;
    const [from, to] = text.split('-').map((s) => s.trim());
    if (!versionAtLeast(version, from)) return false;
    return !to || versionAtLeast(to, version);
}

function findBlock(text, block) {
    if (text.includes(block)) {
        return { found: true, index: text.indexOf(block), length: block.length };
    }
    const match = looseRegex(block).exec(text);
    if (match) return { found: true, index: match.index, length: match[0].length };
    return { found: false };
}

function hunkState(text, hunk) {
    if (findBlock(text, hunk.after).found) return 'applied';
    if (findBlock(text, hunk.before).found) return 'pending';
    return 'conflict';
}

export function listPatches(ROOT, ST_ROOT, { group } = {}) {
    const out = [];
    const stVersion = readStVersion(ST_ROOT);
    for (const root of PATCH_ROOTS) {
        const base = path.join(ROOT, root);
        const rootGroup = path.basename(root);
        if (group && group !== rootGroup) continue;
        let names = [];
        try {
            names = fs.readdirSync(base).filter((name) => fs.statSync(path.join(base, name)).isDirectory());
        } catch {
            continue;
        }
        for (const name of names) {
            const dir = path.join(base, name);
            const meta = readMeta(dir);
            if (!meta) continue;
            const target = path.join(ST_ROOT, meta.target);
            const exists = fs.existsSync(target);
            const text = exists ? fs.readFileSync(target, 'utf8') : '';
            const hunks = readHunks(dir);
            const states = exists ? hunks.map((hunk) => hunkState(text, hunk)) : hunks.map(() => 'missing');
            const supports = Array.isArray(meta.supports) ? meta.supports : [];
            const supported = Boolean(stVersion) && supports.some((range) => inRange(stVersion, range));
            // 上游已经官方修掉的补丁：到它标注的版本起不再显示“冲突”，直接显示“官方修复”。
            const fixedByUpstream = Boolean(meta.upstreamFixedIn && stVersion && versionAtLeast(stVersion, meta.upstreamFixedIn));
            const defaultEnabled = meta.defaultEnabled !== false;
            out.push({
                id: meta.id || name,
                title: meta.title || name,
                group: rootGroup,
                target: meta.target,
                upstream: meta.upstream || '',
                why: meta.why || '',
                fix: meta.fix || '',
                risk: meta.risk || '',
                needsRestart: meta.restart === true,
                hunks: hunks.length,
                supports,
                supported,
                defaultEnabled,
                upstreamFixedIn: typeof meta.upstreamFixedIn === 'string' ? meta.upstreamFixedIn : '',
                status: fixedByUpstream ? 'official-fixed' : (exists ? summarize(states) : 'missing'),
            });
        }
    }
    return out.sort((a, b) => a.group.localeCompare(b.group) || a.id.localeCompare(b.id));
}

function run(ROOT, ST_ROOT, id, direction, { dryRun = true } = {}) {
    const dir = findPatchDir(ROOT, id);
    if (!dir) return { ok: false, reason: 'patch-not-found', id };
    const meta = readMeta(dir);
    if (!meta) return { ok: false, reason: 'patch-not-found', id };
    const target = path.join(ST_ROOT, meta.target);
    if (!fs.existsSync(target)) return { ok: false, reason: 'target-missing', target: meta.target };
    const hunks = readHunks(dir);
    let text = fs.readFileSync(target, 'utf8');

    const results = [];
    let applied = 0;
    for (const [index, hunk] of hunks.entries()) {
        const state = hunkState(text, hunk);
        if (direction === 'apply') {
            if (state === 'applied') { results.push({ hunk: index, state: 'already-applied' }); continue; }
            if (state !== 'pending') { return { ok: false, reason: 'conflict', hunk: index, id }; }
            if (!dryRun) {
                const hit = findBlock(text, hunk.before);
                text = text.slice(0, hit.index) + withEol(hunk.after, eolOf(text)) + text.slice(hit.index + hit.length);
                applied += 1;
            } else applied += 1;
            results.push({ hunk: index, state: 'patched' });
        } else {
            if (state === 'pending') { results.push({ hunk: index, state: 'already-reverted' }); continue; }
            if (state !== 'applied') { return { ok: false, reason: 'conflict', hunk: index, id }; }
            if (!dryRun) {
                const hit = findBlock(text, hunk.after);
                text = text.slice(0, hit.index) + withEol(hunk.before, eolOf(text)) + text.slice(hit.index + hit.length);
                applied += 1;
            } else applied += 1;
            results.push({ hunk: index, state: 'reverted' });
        }
    }

    if (!dryRun && applied > 0) {
        // 写酒馆源码：先备份（safeFs 负责）→ 原子写 → 回读校验，校验不过宁可不落盘
        const written = safeFs.writeFileSync(target, text, { backup: true, label: `patch:${meta.id || id}` });
        if (written.backup) results.push({ backup: path.relative(ROOT, written.backup) });
    }
    return {
        ok: true,
        id: meta.id || id,
        direction,
        dryRun,
        changedHunks: applied,
        results,
        needsReload: true,
        // 改服务端文件（src/）的补丁刷新页面不够，必须重启酒馆
        needsRestart: meta.restart === true && applied > 0,
        hint: meta.restart === true
            ? '已改酒馆服务端文件：需要重启酒馆（面板「后端更新」或重启进程）后生效。'
            : '已改酒馆前端文件：刷新页面生效。酒馆升级会覆盖这些改动，回来重新应用即可。',
    };
}

export function applyPatch(ROOT, ST_ROOT, id, options) {
    return run(ROOT, ST_ROOT, id, 'apply', options);
}

export function revertPatch(ROOT, ST_ROOT, id, options) {
    return run(ROOT, ST_ROOT, id, 'revert', options);
}
