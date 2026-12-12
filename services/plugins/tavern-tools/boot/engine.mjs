/**
 * 运行时补丁引擎（沙盒 PoC）。
 *
 * 目标：补丁只在内存里生效，磁盘上永远是酒馆原版 —— 这样 git pull 升级永远干净，
 * 卸载只要去掉启动参数（或设 TT_PATCHES=off），酒馆就像没装过。
 *
 * 补丁定义复用 stmd-server 的 patches/<group>/<id>/{meta.json,hunk-N.before/after.txt}。
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(process.env.TT_ST || process.cwd());
const PATCH_DIR = process.env.TT_PATCH_DIR || path.join(ROOT, 'plugins', 'tavern-tools', 'patches');
const STATE_FILE = process.env.TT_PATCH_STATE || path.join(ROOT, 'plugins', 'tavern-tools', 'state', 'patches.json');
const GROUPS = ['perf', 'ios'];
const OFF = process.env.TT_PATCHES === 'off';

let patchesCache = null;
let stateCache = null;

function readJson(file, fallback) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return fallback;
    }
}

/** 读补丁定义（进程内缓存一次）。 */
export function patches() {
    if (patchesCache) return patchesCache;
    const out = [];
    for (const group of GROUPS) {
        const groupDir = path.join(PATCH_DIR, group);
        if (!fs.existsSync(groupDir)) continue;
        for (const id of fs.readdirSync(groupDir)) {
            const dir = path.join(groupDir, id);
            const meta = readJson(path.join(dir, 'meta.json'), null);
            if (!meta || !meta.target) continue;
            const hunks = [];
            for (let i = 0; ; i += 1) {
                const before = path.join(dir, `hunk-${i}.before.txt`);
                const after = path.join(dir, `hunk-${i}.after.txt`);
                if (!fs.existsSync(before) || !fs.existsSync(after)) break;
                hunks.push({ before: fs.readFileSync(before, 'utf8'), after: fs.readFileSync(after, 'utf8') });
            }
            if (!hunks.length) continue;
            out.push({ id: meta.id || id, group, target: meta.target, restart: meta.restart === true, hunks });
        }
    }
    patchesCache = out;
    return out;
}

export function state() {
    if (stateCache) return stateCache;
    stateCache = readJson(STATE_FILE, {});
    return stateCache;
}

export function isEnabled(id) {
    if (OFF) return false;
    return state()[id] !== false;
}

export function setEnabled(id, on) {
    const next = { ...state(), [id]: !!on };
    stateCache = next;
    try {
        fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
        fs.writeFileSync(STATE_FILE, JSON.stringify(next, null, 2));
    } catch (error) {
        console.warn('[tt-patches] 保存开关状态失败', error);
    }
    return next;
}

/** 对一段源码应用一个补丁的全部 hunk；锚点缺失就整体放弃这个补丁。 */
export function applyPatch(text, patch) {
    // 磁盘文件可能是 CRLF（Windows checkout），补丁块按 LF 存：先归一化再匹配
    let out = text.includes('\r\n') ? text.replace(/\r\n/g, '\n') : text;
    for (const hunk of patch.hunks) {
        if (out.includes(hunk.after)) continue; // 已经打过了（幂等）
        if (!out.includes(hunk.before)) return { ok: false, reason: `anchor missing in ${patch.id}` };
        out = out.replace(hunk.before, hunk.after);
    }
    return { ok: true, text: out };
}

/** 对一段源码应用多个补丁。补丁之间有依赖（后一个改的正是前一个合并出来的行），
 *  所以多跑几轮直到稳定；锚点仍不匹配的跳过（fail-safe）。 */
export function applyAll(text, list) {
    let out = text;
    const done = new Set();
    for (let pass = 0; pass < 4; pass += 1) {
        let changed = false;
        for (const patch of list) {
            if (done.has(patch.id)) continue;
            const before = out;
            const result = applyPatch(out, patch);
            if (!result.ok) continue;
            out = result.text;
            done.add(patch.id);
            if (out !== before) changed = true;
        }
        if (!changed) break;
    }
    for (const patch of list) {
        if (!done.has(patch.id)) console.warn('[tt-patches] 跳过补丁', patch.id, '→ anchor missing');
    }
    return out;
}

function relTarget(filePath) {
    return path.relative(ROOT, filePath).split(path.sep).join('/');
}

/** 某个前端文件（public/**）应启用的补丁。 */
export function frontendPatchesFor(filePath) {
    if (OFF) return [];
    if (!filePath.startsWith(path.join(ROOT, 'public') + path.sep)) return [];
    const target = relTarget(filePath);
    return patches().filter((p) => p.target === target && isEnabled(p.id));
}

/** 某个服务端文件（src/**）应启用的补丁。 */
export function serverPatchesFor(filePath) {
    if (OFF) return [];
    const target = relTarget(filePath);
    return patches().filter((p) => p.target === target && isEnabled(p.id));
}

/** 读文件并按补丁改写；失败返回 null 交给原逻辑。 */
export function readPatchedFile(filePath, list) {
    try {
        const text = fs.readFileSync(filePath, 'utf8');
        return applyAll(text, list);
    } catch (error) {
        console.warn('[tt-patches] 读取失败', filePath, error?.message);
        return null;
    }
}

export const engineInfo = { ROOT, PATCH_DIR, STATE_FILE, OFF };
