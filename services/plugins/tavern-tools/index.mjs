/**
 * tavern-tools —— 自建后端的「控制面」。
 *
 * 设计目标（写死在这里，后面加功能照这个来）：
 *  1. **只暴露一个探测入口** `/status`，用 capabilities 告诉前端「这台服务器上有什么」。
 *     前端不需要知道每个功能各自住在哪个路径，也不用为每个功能各发一次探测。
 *  2. 每个能力自带 `available` / `version` / `endpoint`；不可用时说明原因，前端据此置灰。
 *  3. 所有路径都是同源 `/api/plugins/...`，页面直接 fetch 就带上了酒馆的登录态与 CSRF，
 *     不需要第二套证书或密码。
 *
 * 新增一个后端能力：
 *   - 在这里加一个 probe 函数 + capabilities 条目；
 *   - 加对应 router.get/post；
 *   - 前端 BETA_FEATURES 里加一条，探测 `/api/plugins/tavern-tools/status` 并读 capabilities。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const info = {
    id: 'tavern-tools',
    name: 'Tavern Tools',
    description: '自建后端工具的控制面：状态探测与触发（背景压缩、去重、头像等）。',
};

/** 与仓库 VERSION 保持一致；前端用它判断「后端版本过旧」。 */
const VERSION = readVersion();

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Node 解析 ESM 时会跟随软链，所以 HERE 是安装目录里的真实路径：
// <install>/services/plugins/tavern-tools → 上三级就是 <install>
const ROOT = path.resolve(HERE, '..', '..', '..');
// 酒馆根目录不靠推算（软链会让相对层级失真）：优先环境变量，其次用酒馆进程的 cwd。
const ST_ROOT = process.env.TT_ST || process.cwd();
const PY = process.env.TT_PYTHON || '/usr/bin/python3';
const SHRINK = process.env.TT_SHRINK || path.join(ROOT, 'services', 'bg-shrink.py');
const TIMEOUT_MS = 5 * 60 * 1000;

/** 版本从安装目录里的 VERSION 读，避免代码里再写一份。 */
function readVersion() {
    try {
        return fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim() || '0.0.0';
    } catch {
        return '0.0.0';
    }
}

let running = false;
let lastRun = { at: 0, code: null, output: '' };

function runScript(args) {
    return new Promise((resolve) => {
        let out = '';
        const child = spawn(PY, [SHRINK, ...args], { cwd: ROOT });
        const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }, TIMEOUT_MS);
        child.stdout.on('data', (chunk) => { out += chunk; });
        child.stderr.on('data', (chunk) => { out += chunk; });
        child.on('error', (error) => {
            clearTimeout(timer);
            resolve({ code: -1, output: String(error.message) });
        });
        child.on('close', (code) => {
            clearTimeout(timer);
            resolve({ code, output: out });
        });
    });
}

/** 同源探一下本机某个端口上的服务（供 capabilities 用，超时很短）。 */
async function probeLocal(url, timeoutMs = 1500) {
    try {
        const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
        if (!response.ok) return { available: false, reason: `HTTP ${response.status}` };
        return { available: true, body: await response.json().catch(() => null) };
    } catch (error) {
        return { available: false, reason: String(error?.message || error) };
    }
}

export async function init(router) {
    // ── 控制面：一次探测拿到所有能力 ─────────────────────────
    router.get('/status', async (_req, res) => {
        const capabilities = {};

        // 背景压缩：脚本在不在（本机文件，不需要起服务）
        capabilities.bgShrink = {
            available: fs.existsSync(SHRINK),
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/bg-shrink',
            label: '背景图自动压缩',
        };

        // 角色卡去重：旁边的维护 API（python，默认 8931）
        const maintenance = await probeLocal(process.env.TT_MAINTENANCE_URL || 'http://127.0.0.1:8931/status');
        capabilities.dedupe = {
            available: maintenance.available,
            reason: maintenance.available ? undefined : maintenance.reason,
            version: VERSION,
            endpoint: '/tt-maintenance',
            label: '角色卡去重',
            stats: maintenance.body || undefined,
        };

        // 头像优化：由 tavern-avatar 插件自己提供，这里只报「在不在」
        const avatarDir = path.join(ST_ROOT, 'plugins', 'tavern-avatar');
        capabilities.avatar = {
            available: fs.existsSync(avatarDir),
            version: VERSION,
            endpoint: '/api/plugins/tavern-avatar',
            label: '角色卡头像优化',
        };

        res.json({ ok: true, name: info.id, version: VERSION, capabilities });
    });

    // ── 背景压缩 ────────────────────────────────────────────
    // 只读：扫目录算统计，不写盘、不加锁，面板刷新随时点。
    router.get('/bg-shrink/status', async (_req, res) => {
        const result = await runScript(['--json']);
        if (result.code !== 0) {
            return res.status(503).json({ ok: false, version: VERSION, reason: 'script-failed', output: result.output.slice(-2000) });
        }
        try {
            const last = result.output.trim().split('\n').filter(Boolean).pop();
            const parsed = JSON.parse(last);
            res.json({ ok: true, version: VERSION, ...parsed, running, lastRun });
        } catch {
            res.status(500).json({ ok: false, version: VERSION, reason: 'bad-output', output: result.output.slice(-2000) });
        }
    });

    // 写操作：dryRun 默认 true；同一时间只允许一个任务。
    router.post('/bg-shrink/run', async (req, res) => {
        const dryRun = !req.body || req.body.dryRun !== false;
        if (!dryRun && running) {
            return res.status(409).json({ ok: false, version: VERSION, reason: 'busy' });
        }
        if (dryRun) {
            const result = await runScript(['--dry-run']);
            return res.json({ ok: result.code === 0, version: VERSION, dryRun: true, output: result.output.slice(-4000) });
        }
        running = true;
        try {
            const result = await runScript([]);
            lastRun = { at: Date.now(), code: result.code, output: result.output.slice(-2000) };
            return res.json({ ok: result.code === 0, version: VERSION, dryRun: false, output: result.output.slice(-4000) });
        } finally {
            running = false;
        }
    });

    console.log(`[tavern-tools] ready v${VERSION}`);
}

export function exit() {
    running = false;
}
