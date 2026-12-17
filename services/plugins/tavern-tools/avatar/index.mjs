/**
 * 角色卡头像优化模块（0.8.70 起并入 tavern-tools 主插件，不再作为独立服务器插件加载）
 *
 * 做四件事，全部可逆：
 *   1. 把角色卡里的「展示图 / 大图」生成到 data/<用户>/avatar-display/
 *   2. 用 public/avatar-display 符号链接把目录挂到 /avatar-display/（不碰 nginx、不碰官方文件）
 *   3. 监听 characters/ 的变化，增量重生成；暴露 /avatar/status /avatar/check /avatar/rebuild 三个接口
 *   4. 给 public/index.html 注入一行前端脚本（带标记，可重复执行），把页面里的头像
 *      指向派生图。以前这段逻辑在小美化集里，但普通用户没有本后端，
 *      留在扩展里只会让他们偶发失败请求，所以 1.9.28 起整体搬到这里。
 *
 * 旧独立安装（<酒馆>/plugins/tavern-avatar）由安装器迁移到 ROOT/backup 后移除。
 * 卸载：同一个 cli.mjs uninstall —— 删符号链接、删派生图、摘掉 index.html 那行。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 主插件在 ROOT/services/plugins/tavern-tools/avatar，向上四层就是 ROOT。 */
const DEFAULT_ROOT = path.resolve(HERE, '..', '..', '..', '..');
let runtime = null;

function runtimeState(overrides = {}) {
    const stRoot = overrides.stRoot || runtime?.stRoot || process.env.TT_ST || process.cwd();
    return {
        stRoot: path.resolve(stRoot),
        userDir: overrides.userDir || runtime?.userDir || process.env.TT_USER || 'default-user',
        root: path.resolve(overrides.root || runtime?.root || process.env.TT_ROOT || DEFAULT_ROOT),
        python: overrides.python || runtime?.python || process.env.TT_PYTHON || '',
    };
}

/** 主插件 init 用 ctx 设置；CLI 用 --st/--user/--root 设置。 */
export function configureAvatar(overrides = {}) {
    runtime = runtimeState(overrides);
    return runtime;
}

export function stRoot() {
    return runtimeState().stRoot;
}

// install.mjs 在酒馆插件桩里会设置 TT_USER / TT_PYTHON（可能由 --user / --python 指定）。
// 没显式设置 TT_AVATAR_* 时沿用安装器识别到的值，避免 Windows 上只装了 python（没有 python3 命令）时头像优化误报。
export const PATHS = () => {
    const current = runtimeState();
    const userDir = process.env.TT_AVATAR_USER || current.userDir;
    const data = path.join(current.stRoot, 'data', userDir);
    return {
        cards: path.join(data, 'characters'),
        out: path.join(data, 'avatar-display'),
        link: path.join(current.stRoot, 'public', 'avatar-display'),
        py: path.join(HERE, 'avatar-opt.py'),
    };
};

let inFlight = null;
let pending = false;
let lastRun = { at: 0, code: null, output: '' };
let watcher = null;

let discoveredPython = '';
/**
 * 合并后主插件桩会先设置 TT_PYTHON；CLI 则读安装器写进 ROOT/state 的记录，
 * 都没有时再实测哪个候选解释器能 import PIL。
 */
export function python() {
    const explicit = process.env.TT_AVATAR_PY || process.env.TT_PYTHON || runtimeState().python;
    if (explicit) return explicit;
    if (discoveredPython) return discoveredPython;
    try {
        const hinted = fs.readFileSync(path.join(runtimeState().root, 'state', 'avatar-python.txt'), 'utf8').trim();
        if (hinted) { discoveredPython = hinted; return hinted; }
    } catch { /* 旧版安装器没有写这个文件 */ }
    const candidates = process.platform === 'win32' ? ['py', 'python', 'python3'] : ['python3', 'python'];
    for (const cmd of candidates) {
        const probe = spawnSync(cmd, ['-c', 'import PIL'], { encoding: 'utf8', timeout: 8000 });
        if (probe.status === 0) { discoveredPython = cmd; return cmd; }
    }
    discoveredPython = process.platform === 'win32' ? 'python' : 'python3';
    return discoveredPython;
}

/** 生成一次（单飞：并发调用会合并成一次后补跑） */
export function run(args = ['--all', '--prune']) {
    if (inFlight) {
        pending = true;
        return inFlight;
    }
    const { py, out } = PATHS();
    inFlight = new Promise((resolve) => {
        const child = spawn(python(), [py, ...args], {
            cwd: runtimeState().stRoot,
            env: { ...process.env, TT_ST: runtimeState().stRoot, TT_AVATAR_OUT: out },
        });
        let buffer = '';
        child.stdout.on('data', (d) => { buffer += d.toString(); });
        child.stderr.on('data', (d) => { buffer += d.toString(); });
        child.on('error', (err) => {
            lastRun = { at: Date.now(), code: -1, output: String(err.message) };
            resolve(lastRun);
        });
        child.on('close', (code) => {
            lastRun = { at: Date.now(), code, output: buffer.trim().slice(-4000) };
            // --check 的退出码 1 只表示“有派生图需要重建”，不是 optimize 失败，别在日志里制造假报错。
            if (code !== 0 && !args.includes('--check')) console.warn('[tavern-tools/avatar] optimize failed:', lastRun.output);
            resolve(lastRun);
        });
    }).finally(() => {
        inFlight = null;
        if (pending) {
            pending = false;
            run(args);
        }
    });
    return inFlight;
}

/** 目录 + 符号链接就位（幂等） */
export function ensure() {
    const { out, link } = PATHS();
    // 老方案（tavern-tools）会把这个目录做成指向 /var/www 的软链，先清掉
    try { if (fs.lstatSync(out).isSymbolicLink()) fs.unlinkSync(out); } catch { /* 不存在 */ }
    fs.mkdirSync(path.join(out, 'big'), { recursive: true });
    try {
        const st = fs.lstatSync(link);
        if (st.isSymbolicLink() && fs.readlinkSync(link) === out) return true;
        fs.rmSync(link, { recursive: true, force: true });
    } catch { /* 不存在 */ }
    fs.symlinkSync(out, link, 'dir');
    return true;
}

function startWatcher() {
    if (watcher) return;
    const { cards } = PATHS();
    if (!fs.existsSync(cards)) {
        console.warn('[tavern-tools/avatar] characters 目录不存在：', cards);
        return;
    }
    let timer = null;
    watcher = fs.watch(cards, { persistent: true }, () => {
        clearTimeout(timer);
        timer = setTimeout(() => { run(); }, 800);
    });
    watcher.on('error', (err) => console.warn('[tavern-tools/avatar] watcher error:', err.message));
    console.log('[tavern-tools/avatar] watching', cards);
}

/* ---------- 前端脚本注入（改 public/index.html，带标记、可重复执行） ---------- */

const FRONTEND_MARKER_START = '<!-- tavern-avatar frontend start -->';
const FRONTEND_MARKER_END = '<!-- tavern-avatar frontend end -->';
const FRONTEND_TAG = '<script src="/api/plugins/tavern-tools/avatar/frontend/avatar-opt.js" defer></script>';
const INDEX_HTML = () => path.join(runtimeState().stRoot, 'public', 'index.html');
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function backupIndexHtml(html) {
    try {
        const dir = path.join(runtimeState().root, 'backup', 'avatar-index');
        fs.mkdirSync(dir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        fs.writeFileSync(path.join(dir, `index.html.${stamp}.bak`), html, 'utf8');
    } catch (err) {
        console.warn('[tavern-tools/avatar] index.html 备份失败（继续注入）:', err.message);
    }
}

/** 幂等：已经有标记就只更新标记里的内容；没有就插到 </head> 前面 */
export function installFrontendScript() {
    const file = INDEX_HTML();
    try {
        const html = fs.readFileSync(file, 'utf8');
        const block = `${FRONTEND_MARKER_START}\n${FRONTEND_TAG}\n${FRONTEND_MARKER_END}`;
        const pattern = new RegExp(`${escapeRe(FRONTEND_MARKER_START)}[\\s\\S]*?${escapeRe(FRONTEND_MARKER_END)}`);
        if (pattern.test(html)) {
            const next = html.replace(pattern, block);
            if (next === html) return true;   // 已经是目标状态
            backupIndexHtml(html);
            fs.writeFileSync(file, next, 'utf8');
            console.log('[tavern-tools/avatar] index.html 注入已更新');
            return true;
        }
        const next = html.includes('</head>')
            ? html.replace('</head>', `    ${block}\n</head>`)
            : `${html}\n${block}\n`;
        backupIndexHtml(html);
        fs.writeFileSync(file, next, 'utf8');
        console.log('[tavern-tools/avatar] index.html 已注入前端脚本');
        return true;
    } catch (err) {
        console.warn('[tavern-tools/avatar] index.html 注入失败（不影响生成与接口）:', err.message);
        return false;
    }
}

/** 卸载时把这行摘掉；返回是否真的改过文件 */
export function removeFrontendScript() {
    const file = INDEX_HTML();
    try {
        const html = fs.readFileSync(file, 'utf8');
        const pattern = new RegExp(`\\n?\\s*${escapeRe(FRONTEND_MARKER_START)}[\\s\\S]*?${escapeRe(FRONTEND_MARKER_END)}`);
        if (!pattern.test(html)) return false;
        backupIndexHtml(html);
        fs.writeFileSync(file, html.replace(pattern, ''), 'utf8');
        console.log('[tavern-tools/avatar] index.html 里的前端脚本已摘掉');
        return true;
    } catch (err) {
        console.warn('[tavern-tools/avatar] 摘除注入失败:', err.message);
        return false;
    }
}

export function register(router, ctx = {}) {
    configureAvatar(ctx);
    try {
        ensure();
        installFrontendScript();
        run();
        startWatcher();
    } catch (err) {
        console.error('[tavern-tools/avatar] init failed:', err);
    }

    // 前端显示脚本：由 index.html 里注入的那行 <script> 加载
    // no-cache：酒馆升级后 index.html 会被重置、这个脚本也可能变，别让浏览器吃旧缓存
    router.get('/avatar/frontend/avatar-opt.js', (_req, res) => {
        res.set('Cache-Control', 'no-cache');
        res.type('application/javascript').sendFile(path.join(HERE, 'frontend', 'avatar-opt.js'));
    });

    router.get('/avatar/status', (_req, res) => {
        const { cards, out, link } = PATHS();
        const stat = (dir) => {
            try { return fs.readdirSync(dir).filter((n) => !n.startsWith('.')).length; } catch { return -1; }
        };
        let linked = false;
        try { linked = fs.lstatSync(link).isSymbolicLink(); } catch { /* noop */ }
        res.json({
            ok: true,
            cards: stat(cards),
            display: stat(out),
            big: stat(path.join(out, 'big')),
            linked,
            lastRun,
        });
    });

    router.get('/avatar/check', async (_req, res) => {
        const result = await run(['--check']);
        if (result.code === 0) return res.json({ ok: true, synced: true, output: result.output });
        // 退出码 1 是“有卡需要重建”，不是后端故障；仍返回 200，前端会保留面板并提供「重建派生图」按钮。
        if (result.code === 1) return res.json({ ok: true, synced: false, reason: 'avatar-out-of-sync', output: result.output });
        return res.status(500).json({ ok: false, reason: 'avatar-check-failed', output: result.output });
    });

    router.post('/avatar/rebuild', async (_req, res) => {
        const result = await run(['--all', '--prune', '--force']);
        // 动作结果用 ok 告诉界面，不把一次可重试的重建失败升级成整块后端“报错/不可用”。
        return res.json({ ok: result.code === 0, reason: result.code === 0 ? undefined : 'avatar-rebuild-failed', output: result.output });
    });

    console.log('[tavern-tools/avatar] ready');
}

export function exit() {
    try { watcher && watcher.close(); } catch { /* noop */ }
    watcher = null;
    return Promise.resolve();
}
