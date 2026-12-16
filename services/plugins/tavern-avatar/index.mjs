/**
 * tavern-avatar —— 酒馆服务端插件：角色卡头像优化（后端 + 前端显示）
 *
 * 做四件事，全部可逆：
 *   1. 把角色卡里的「展示图 / 大图」生成到 data/<用户>/avatar-display/
 *   2. 用 public/avatar-display 符号链接把目录挂到 /avatar-display/（不碰 nginx、不碰官方文件）
 *   3. 监听 characters/ 的变化，增量重生成；暴露 /status /check /rebuild 三个接口
 *   4. 给 public/index.html 注入一行前端脚本（带标记，可重复执行），把页面里的头像
 *      指向派生图。以前这段逻辑在小美化集里，但普通用户没有本后端，
 *      留在扩展里只会让他们偶发失败请求，所以 1.9.28 起整体搬到这里。
 *
 * 卸载：node cli.mjs uninstall → 删符号链接、删派生图、摘掉 index.html 那行、删自己，
 *       重启酒馆即回到原版。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

export const info = {
    id: 'tavern-avatar',
    name: 'Tavern Avatar Opt',
    description: '角色卡头像优化：把展示图/大图从卡里剥离并压缩一次，前端只认派生图。',
};

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ST_ROOT = path.resolve(HERE, '..', '..');

// install.mjs 在酒馆插件桩里会设置 TT_USER / TT_PYTHON（可能由 --user / --python 指定）。
// 没显式设置 TT_AVATAR_* 时沿用安装器识别到的值，避免 Windows 上只装了 python（没有 python3 命令）时头像优化误报。
const userDir = () => process.env.TT_AVATAR_USER || process.env.TT_USER || 'default-user';
export const PATHS = () => {
    const data = path.join(ST_ROOT, 'data', userDir());
    return {
        cards: path.join(data, 'characters'),
        out: path.join(data, 'avatar-display'),
        link: path.join(ST_ROOT, 'public', 'avatar-display'),
        py: path.join(HERE, 'avatar-opt.py'),
    };
};

let inFlight = null;
let pending = false;
let lastRun = { at: 0, code: null, output: '' };
let watcher = null;

let discoveredPython = '';
/**
 * 选 Python 不能依赖 tavern-tools 先加载：酒馆在 Windows 上会先加载本插件，
 * 此时 process.env.TT_PYTHON 还没被设置，会退回 PATH 里的另一个没有 Pillow 的 python。
 * 安装器把实际选中的解释器写到 python-path.txt；没有该文件时再实测哪个能 import PIL。
 */
export function python() {
    const explicit = process.env.TT_AVATAR_PY || process.env.TT_PYTHON;
    if (explicit) return explicit;
    if (discoveredPython) return discoveredPython;
    try {
        const hinted = fs.readFileSync(path.join(HERE, 'python-path.txt'), 'utf8').trim();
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
            cwd: ST_ROOT,
            env: { ...process.env, TT_ST: ST_ROOT, TT_AVATAR_OUT: out },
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
            if (code !== 0) console.warn('[tavern-avatar] optimize failed:', lastRun.output);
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
        console.warn('[tavern-avatar] characters 目录不存在：', cards);
        return;
    }
    let timer = null;
    watcher = fs.watch(cards, { persistent: true }, () => {
        clearTimeout(timer);
        timer = setTimeout(() => { run(); }, 800);
    });
    watcher.on('error', (err) => console.warn('[tavern-avatar] watcher error:', err.message));
    console.log('[tavern-avatar] watching', cards);
}

/* ---------- 前端脚本注入（改 public/index.html，带标记、可重复执行） ---------- */

const FRONTEND_MARKER_START = '<!-- tavern-avatar frontend start -->';
const FRONTEND_MARKER_END = '<!-- tavern-avatar frontend end -->';
const FRONTEND_TAG = '<script src="/api/plugins/tavern-avatar/frontend/avatar-opt.js" defer></script>';
const INDEX_HTML = () => path.join(ST_ROOT, 'public', 'index.html');
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function backupIndexHtml(html) {
    try {
        const dir = path.join(HERE, 'backups');
        fs.mkdirSync(dir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        fs.writeFileSync(path.join(dir, `index.html.${stamp}.bak`), html, 'utf8');
    } catch (err) {
        console.warn('[tavern-avatar] index.html 备份失败（继续注入）:', err.message);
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
            console.log('[tavern-avatar] index.html 注入已更新');
            return true;
        }
        const next = html.includes('</head>')
            ? html.replace('</head>', `    ${block}\n</head>`)
            : `${html}\n${block}\n`;
        backupIndexHtml(html);
        fs.writeFileSync(file, next, 'utf8');
        console.log('[tavern-avatar] index.html 已注入前端脚本');
        return true;
    } catch (err) {
        console.warn('[tavern-avatar] index.html 注入失败（不影响生成与接口）:', err.message);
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
        console.log('[tavern-avatar] index.html 里的前端脚本已摘掉');
        return true;
    } catch (err) {
        console.warn('[tavern-avatar] 摘除注入失败:', err.message);
        return false;
    }
}

export async function init(router) {
    try {
        ensure();
        installFrontendScript();
        run();
        startWatcher();
    } catch (err) {
        console.error('[tavern-avatar] init failed:', err);
    }

    // 前端显示脚本：由 index.html 里注入的那行 <script> 加载
    // no-cache：酒馆升级后 index.html 会被重置、这个脚本也可能变，别让浏览器吃旧缓存
    router.get('/frontend/avatar-opt.js', (_req, res) => {
        res.set('Cache-Control', 'no-cache');
        res.type('application/javascript').sendFile(path.join(HERE, 'frontend', 'avatar-opt.js'));
    });

    router.get('/status', (_req, res) => {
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

    router.get('/check', async (_req, res) => {
        const result = await run(['--check']);
        res.status(result.code === 0 ? 200 : 409).json({ ok: result.code === 0, output: result.output });
    });

    router.post('/rebuild', async (_req, res) => {
        const result = await run(['--all', '--prune', '--force']);
        res.json({ ok: result.code === 0, output: result.output });
    });

    console.log('[tavern-avatar] ready');
}

export function exit() {
    try { watcher && watcher.close(); } catch { /* noop */ }
    watcher = null;
    return Promise.resolve();
}
