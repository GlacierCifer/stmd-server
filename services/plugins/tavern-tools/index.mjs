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
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanBackups, planPrune, applyPrune } from './backups.mjs';
import { listExtensions, scan as scanExtension, clean as cleanExtension } from './extensions.mjs';
import { checkUpdate, applyUpdate, maybeRestart, findRepo } from './selfupdate.mjs';
import { listPatches, applyPatch, revertPatch } from './patches.mjs';
// boot/engine.mjs 是「可选件」：没装运行时补丁引擎（或路径不对）时，插件其余功能照常工作，
// 只有补丁相关的接口降级。绝不能因为这一个文件缺失就让整个后端插件加载失败。
let runtimePatches = null;
try {
    runtimePatches = await import('../../../boot/engine.mjs');
} catch (error) {
    console.warn('[tavern-tools] 运行时补丁引擎不可用（boot/engine.mjs），补丁功能关闭：' + String(error?.message || error));
}
import * as telemetry from './telemetry.mjs';
import * as genCapture from './gen-capture.mjs';
import * as safeFs from './safeFs.mjs';
import * as materialize from './materialize.mjs';
// 设置指纹是「跨会话复用」用的可选件：装到一半 / 手工只换了一部分文件时，
// 不能让这一个 import 把整个插件拖挂（否则所有功能都变成「连不上后端」）。
let settingsFingerprint = null;
try {
    settingsFingerprint = await import('./settings-fingerprint.mjs');
} catch (error) {
    console.warn('[tavern-tools] 设置指纹模块不可用（settings-fingerprint.mjs），跨会话复用关闭：' + String(error?.message || error));
}

export const info = {
    id: 'tavern-tools',
    name: 'Tavern Tools',
    description: '自建后端工具的控制面：状态探测与触发（背景压缩、去重、头像等）。',
};

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * 找安装根目录：不能按固定层级推算——插件的实际位置可能是
 * `<root>/services/plugins/tavern-tools`（仓库布局）也可能是 `<root>/services/tavern-tools-plugin`（服务器上的布局）。
 * 判据是「这一层有 VERSION 文件」，最多往上找 5 层。
 */
function findRoot(start) {
    let dir = start;
    for (let i = 0; i < 5; i += 1) {
        if (fs.existsSync(path.join(dir, 'VERSION'))) return dir;
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return path.resolve(start, '..', '..', '..');
}

const ROOT = findRoot(HERE);

/** 目录体积（MB，一位小数）；不存在返回 0。用于「这个目录占了多少」。 */
function dirMB(dir) {
    try {
        let total = 0;
        const walk = (current) => {
            for (const item of fs.readdirSync(current, { withFileTypes: true })) {
                const full = path.join(current, item.name);
                if (item.isSymbolicLink()) continue;
                if (item.isDirectory()) { walk(full); continue; }
                try { total += fs.statSync(full).size; } catch { /* 单个文件算不出来不影响整体 */ }
            }
        };
        walk(dir);
        return Math.round((total / 1048576) * 10) / 10;
    } catch {
        return 0;
    }
}

/** 与仓库 VERSION 保持一致；前端用它判断「后端版本过旧」。 */
const VERSION = readVersion();
const genRequests = new Map();
const activeCaptures = new Map();
// 酒馆根目录不靠推算（软链会让相对层级失真）：优先环境变量，其次用酒馆进程的 cwd。
const ST_ROOT = process.env.TT_ST || process.cwd();
/**
 * 手动安装模式（Windows / macOS / Termux / 无 systemd）：插件功能都在，但「自动重启 / 自更新 / 酒馆升级」
 * 这三件需要 install.sh + 服务管理器，做不到。统一在这里判定，接口和面板据此置灰。
 */
const CAN_MANAGE_SERVICES = process.platform === 'linux' && fs.existsSync('/etc/systemd/system');
// 跨平台：Windows 上通常叫 python，Linux/Termux 上是 python3。
// install.mjs 会把自己的探测结果写进插件桩的 TT_PYTHON，这里的兜底只负责常见情况。
const PY = process.env.TT_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const SHRINK = process.env.TT_SHRINK || path.join(ROOT, 'services', 'bg-shrink.py');
/** 预模糊服务（Python），原路径 /blur/*；这里把它变成插件路由，直连 8000 的人也能用。 */
const BLUR_BASE = process.env.TT_BLUR_BASE || 'http://127.0.0.1:8932/blur';
/** 维护 API（Python），原路径 /status /auto /dedupe。 */
const MAINT_BASE = (process.env.TT_MAINTENANCE_BASE
    || (process.env.TT_MAINTENANCE_URL || 'http://127.0.0.1:8931/status').replace(/\/status\/?$/, ''));

/** 把原始 query 串原样带过去（插件的 req.params 里只有路径）。 */
function rawQuery(req) {
    const url = req.originalUrl || '';
    const at = url.indexOf('?');
    return at === -1 ? '' : url.slice(at);
}
const TIMEOUT_MS = 5 * 60 * 1000;

// 聊天备份清理
const USER_DIR = process.env.TT_USER || 'default-user';
const BACKUP_DIR = process.env.TT_BACKUP_DIR || path.join(ST_ROOT, 'data', USER_DIR, 'backups');

/**
 * 聊天文件是**酒馆的**，我们只读不写。
 *
 * 以前这里有个 ttAppendChatMessage：客户端断开后把完整回复 append 到聊天 JSONL 里，
 * 想着「服务端成为唯一真相」。但聊天文件的写入者是浏览器（酒馆保存时整份
 * writeFileAtomicSync 重写），我们是第二个写者：任何一次酒馆保存都会把我们的追加整份覆盖掉，
 * 而且两个写者抢同一个文件时还会互相踩。所以这条路整个删掉——
 * 服务端只负责把捕获存好（gen-capture），回来由前端合并进内存再统一保存一次。
 */
const KEEP_BACKUPS = Number(process.env.TT_BACKUP_KEEP || 5);
const MIN_AGE_MS = Number(process.env.TT_BACKUP_MIN_AGE_MS || 30_000);

/** 版本从安装目录里的 VERSION 读；找不到再看插件自己目录（非标准布局时也能报版本）。 */
function readVersion() {
    const candidates = [path.join(ROOT, 'VERSION'), path.join(HERE, 'VERSION')];
    for (const file of candidates) {
        try {
            const value = fs.readFileSync(file, 'utf8').trim();
            if (value) return value;
        } catch { /* 继续试下一个 */ }
    }
    return '0.0.0';
}

let running = false;
let lastRun = { at: 0, code: null, output: '' };

/**
 * /status 的结果缓存。
 *
 * 这个接口会被面板在打开「测试中」时一次调用，里面要跑背景压缩脚本、探维护 API、扫目录算体积，
 * 服务端本身 ~0.1 s，但外网往返 + 手机弱网很容易超过面板的 3 s 超时（表现就是「连不上后端」）。
 * 这些能力状态不会秒级变化，缓存 60 s；超时后重新算。
 */
let statusCache = { at: 0, body: null };
const STATUS_TTL_MS = 60_000;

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

/**
 * 异步跑一个命令（不阻塞事件循环）。凡是可能在请求路径里跑几百毫秒以上的子进程都走这里：
 * spawnSync 会把酒馆主线程卡住，同一进程里的生成 SSE 会跟着停。
 */
function runCommand(cmd, args, timeoutMs) {
    return new Promise((resolve) => {
        let out = '';
        let err = '';
        const child = spawn(cmd, args);
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, timeoutMs);
        child.stdout.on('data', (chunk) => { out += chunk; });
        child.stderr.on('data', (chunk) => { err += chunk; });
        child.on('error', (error) => { clearTimeout(timer); resolve({ code: -1, out, err: String(error.message) }); });
        child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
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

/**
 * 只读用户目录里的单个 JSON 文件（供「预设 / 主题按需加载」使用）。
 * 只接受纯文件名：不含路径分隔符、不以点开头，避免目录穿越。
 */
function sendUserJson(res, subdir, rawName) {
    const name = typeof rawName === 'string' ? rawName : '';
    if (!name || name !== path.basename(name) || name.startsWith('.')) {
        return res.status(400).json({ ok: false, version: VERSION, reason: 'bad-name' });
    }
    const file = path.join(ST_ROOT, 'data', USER_DIR, subdir, `${name}.json`);
    try {
        if (!fs.existsSync(file)) {
            return res.status(404).json({ ok: false, version: VERSION, reason: 'not-found', name });
        }
        return res.type('application/json').send(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        return res.status(500).json({ ok: false, version: VERSION, reason: String(error?.message || error) });
    }
}

/** 封存标记：存在 = 后端装死（不响应、不写文件）。 */
function parkedFile() {
    return path.join(ROOT, 'state', 'parked.json');
}

function isParked() {
    try { return fs.existsSync(parkedFile()); } catch { return false; }
}

/** 停/起我们自己的辅助服务（blur / 维护 / 背景压缩定时器）。失败一律忽略：不影响主站。 */
function controlAuxServices(action) {
    if (process.platform !== 'linux') return [];
    const units = ['tavern-blur.service', 'tavern-maintenance.service', 'tt-bg-shrink.timer'];
    const done = [];
    for (const unit of units) {
        try {
            const outcome = spawnSync('systemctl', [action, unit], { timeout: 5000, encoding: 'utf8' });
            done.push({ unit, ok: outcome.status === 0 });
        } catch { /* 没有 systemd 就算了 */ }
    }
    return done;
}

export async function init(router) {
    // ── 封存态：用户点了「关闭」之后，除了显式的「开机」请求，一律不响应。
    // 前端在关闭时已经把「已安装」关掉了，所以正常情况下这里根本收不到请求；
    // 这个闸门是防止别的客户端/浏览器再来吵醒它。
    router.use((req, res, next) => {
        if (!isParked()) return next();
        if (req.method === 'POST' && req.path === '/patches/unpark') return next();
        return res.status(404).json({ ok: false, parked: true, version: VERSION });
    });

    // ── 控制面：一次探测拿到所有能力 ─────────────────────────
    router.get('/status', async (_req, res) => {
        // 60 秒内重复调用直接回缓存：面板一次要打好几个探测，弱网下重算容易撞上 3 s 超时。
        if (statusCache.body && Date.now() - statusCache.at < STATUS_TTL_MS) {
            return res.json({ ...statusCache.body, cachedAgeMs: Date.now() - statusCache.at });
        }
        const capabilities = {};

        // 背景压缩：脚本在不在、**并且真能跑**（只看文件会把「Windows 上缺 fcntl」
        // 这种事报成「可用」，用户在面板上点了才发现跑不起来）。
        const shrinkProbe = fs.existsSync(SHRINK) ? await runScript(['--json']) : { code: -1, output: 'no script' };
        capabilities.bgShrink = {
            available: shrinkProbe.code === 0,
            reason: shrinkProbe.code === 0 ? undefined : shrinkProbe.output.trim().split('\n').slice(-1)[0],
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/bg-shrink',
            label: '背景图自动压缩',
        };

        // 角色卡去重：旁边的维护 API（python，默认 8931）
        const maintenance = await probeLocal(process.env.TT_MAINTENANCE_URL || 'http://127.0.0.1:8931/status', 800);
        capabilities.dedupe = {
            available: maintenance.available,
            reason: maintenance.available ? undefined : maintenance.reason,
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/maintenance',
            directEndpoint: '/tt-maintenance',
            label: '角色卡去重',
            stats: maintenance.body || undefined,
        };

        // 头像优化：由 tavern-avatar 插件自己提供，这里报「在不在」+ 体积效果（原图 vs 派生图）
        const avatarDir = path.join(ST_ROOT, 'plugins', 'tavern-avatar');
        const avatarOut = path.join(ST_ROOT, 'data', USER_DIR, 'avatar-display');
        const charsDir = path.join(ST_ROOT, 'data', USER_DIR, 'characters');
        const countFiles = (dir, ext) => {
            try {
                return fs.readdirSync(dir).filter((name) => !ext || name.toLowerCase().endsWith(ext)).length;
            } catch {
                return 0;
            }
        };
        // 只算目录里的直属文件（不算子目录）：列表用的是 avatar-display/ 下的小图，big/ 是详情页大图
        const flatFiles = (dir) => {
            try {
                return fs.readdirSync(dir, { withFileTypes: true }).filter((item) => item.isFile());
            } catch {
                return [];
            }
        };
        const flatMB = (dir) => Math.round((flatFiles(dir).reduce((sum, item) => {
            try { return sum + fs.statSync(path.join(dir, item.name)).size; } catch { return sum; }
        }, 0) / 1048576) * 10) / 10;
        capabilities.avatar = {
            available: fs.existsSync(avatarDir),
            version: VERSION,
            endpoint: '/api/plugins/tavern-avatar',
            label: '角色卡头像优化',
            linked: fs.existsSync(path.join(ST_ROOT, 'public', 'avatar-display')),
            displayMB: flatMB(avatarOut),
            bigMB: dirMB(path.join(avatarOut, 'big')),
            cardsMB: dirMB(charsDir),
            cardCount: countFiles(charsDir, '.png'),
            displayCount: flatFiles(avatarOut).length,
            bigCount: countFiles(path.join(avatarOut, 'big')),
        };

        // 人设（用户）头像：前端做懒加载 + 缩图，这里只统计张数与体积（只 stat 目录，不读图片内容）
        // 目录名必须与酒馆一致：ST 1.19.1 的 directories.avatars = 'User Avatars'
        // （见 src/constants.js）。写成 'avatars' 会恒报 0 张，前端「真实统计」永远不出现。
        const personaDir = path.join(ST_ROOT, 'data', USER_DIR, 'User Avatars');
        const personaFiles = flatFiles(personaDir).filter((item) => /\.(png|jpe?g|webp|gif)$/i.test(item.name));
        const personaBytes = personaFiles.reduce((sum, item) => {
            try { return sum + fs.statSync(path.join(personaDir, item.name)).size; } catch { return sum; }
        }, 0);
        capabilities.personaAvatar = {
            available: fs.existsSync(personaDir),
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/status',
            label: '人设头像优化',
            count: personaFiles.length,
            bytes: personaBytes,
            mb: Math.round((personaBytes / 1048576) * 10) / 10,
        };

        // 聊天备份清理：有备份目录就能用
        capabilities.backupPrune = {
            available: fs.existsSync(BACKUP_DIR),
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/backups',
            label: '聊天备份清理',
            keep: KEEP_BACKUPS,
        };

        // 扩展体积清理：有扩展目录就能用
        capabilities.extClean = {
            available: fs.existsSync(path.join(ST_ROOT, 'data', USER_DIR, 'extensions')),
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/extensions',
            label: '扩展体积清理',
        };

        // 后端自更新 / 酒馆本体升级 / 封存重启：都依赖 install.sh + 服务管理器。
        // 手动模式（Windows / Termux / 无 systemd）里这三件事要用户自己做，明确标为不可用。
        const manualReason = '手动安装模式：请 git pull 后重新运行安装器；重启酒馆请手动操作';
        capabilities.selfUpdate = {
            available: CAN_MANAGE_SERVICES,
            reason: CAN_MANAGE_SERVICES ? undefined : manualReason,
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/update/check',
            label: '后端更新',
        };
        capabilities.tavernUpdate = {
            available: CAN_MANAGE_SERVICES,
            reason: CAN_MANAGE_SERVICES ? undefined : manualReason,
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/update/tavern',
            label: '酒馆本体升级',
        };
        capabilities.control = {
            available: CAN_MANAGE_SERVICES,
            reason: CAN_MANAGE_SERVICES ? undefined : manualReason,
            restart: CAN_MANAGE_SERVICES,
            selfUpdate: CAN_MANAGE_SERVICES,
            tavernUpgrade: CAN_MANAGE_SERVICES,
            version: VERSION,
            label: '服务控制',
        };

        // iOS 专属修复：补丁目录存在就能用
        capabilities.iosPatches = {
            available: fs.existsSync(path.join(ROOT, 'patches', 'ios')),
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/patches',
            label: 'iOS 专属修复',
        };

        // 启动加速（可选补丁）：目录存在就能用；默认一个都不应用
        capabilities.perfPatches = {
            available: fs.existsSync(path.join(ROOT, 'patches', 'perf')),
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/patches?group=perf',
            label: '启动加速',
        };

        // 预设按需取：配合「启动瘦身」补丁，单读一个 OpenAI 预设文件
        capabilities.presetOnDemand = {
            available: fs.existsSync(path.join(ST_ROOT, 'data', USER_DIR, 'OpenAI Settings')),
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/preset',
            label: '预设按需加载',
        };

        // 主题按需取：配合「启动瘦身」补丁，单读一个主题文件
        capabilities.themeOnDemand = {
            available: fs.existsSync(path.join(ST_ROOT, 'data', USER_DIR, 'themes')),
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/theme',
            label: '主题按需加载',
        };

        // 设置跨会话复用：后端只负责「内容指纹」和下发 Service Worker 脚本，
        // 缓存与命中判定都在浏览器里（见 sw.js）。
        capabilities.settingsCache = {
            available: Boolean(settingsFingerprint) && fs.existsSync(path.join(HERE, 'sw.js')),
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/settings/hash',
            sw: '/api/plugins/tavern-tools/sw.js',
            label: '设置跨会话复用',
        };

        // 生成代理（后台生成恢复）：插件路由在就能用。前端扩展靠这条能力决定「要不要挂 fetch 包装」。
        capabilities.generation = {
            available: true,
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/gen-proxy',
            label: '后台生成恢复',
        };

        // 卡顿上报：插件路由在就能用。
        capabilities.telemetry = {
            available: true,
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/telemetry',
            label: '卡顿上报',
        };

        const body = { ok: true, name: info.id, version: VERSION, capabilities };
        statusCache = { at: Date.now(), body };
        res.json(body);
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

    // 估算：真的在内存里压一遍（不落盘），告诉你「点了能省多少」
    router.get('/bg-shrink/estimate', async (_req, res) => {
        const result = await runScript(['--estimate']);
        if (result.code !== 0) {
            return res.status(503).json({ ok: false, version: VERSION, reason: 'script-failed', output: result.output.slice(-2000) });
        }
        try {
            const last = result.output.trim().split('\n').filter(Boolean).pop();
            const parsed = JSON.parse(last);
            res.json({ ok: true, version: VERSION, ...parsed });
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

    // ── 聊天备份清理 ────────────────────────────────────────
    // 只读：扫目录 + 数每个文件的消息数，不删任何东西。
    router.get('/backups/status', (_req, res) => {
        if (!fs.existsSync(BACKUP_DIR)) {
            return res.status(404).json({ ok: false, version: VERSION, reason: 'no-backup-dir', dir: BACKUP_DIR });
        }
        const groups = scanBackups(BACKUP_DIR);
        const plan = planPrune(groups, { keep: KEEP_BACKUPS, minAgeMs: MIN_AGE_MS });
        res.json({
            ok: true,
            version: VERSION,
            dir: BACKUP_DIR,
            keep: KEEP_BACKUPS,
            chats: plan.chats.sort((a, b) => b.delete - a.delete),
            totalBackups: [...groups.values()].reduce((sum, list) => sum + list.length, 0),
            wouldDelete: plan.toDelete.length,
            savedMB: Number((plan.savedBytes / 1024 / 1024).toFixed(2)),
        });
    });

    // 写操作：默认 dryRun:true，只有显式 { dryRun:false } 才真删。
    router.post('/backups/prune', (req, res) => {
        const dryRun = !req.body || req.body.dryRun !== false;
        if (!fs.existsSync(BACKUP_DIR)) {
            return res.status(404).json({ ok: false, version: VERSION, reason: 'no-backup-dir', dir: BACKUP_DIR });
        }
        const groups = scanBackups(BACKUP_DIR);
        const plan = planPrune(groups, { keep: KEEP_BACKUPS, minAgeMs: MIN_AGE_MS });
        const outcome = applyPrune(plan.toDelete, { dryRun });
        console.log(`[tavern-tools] backups prune dryRun=${dryRun} would=${plan.toDelete.length} deleted=${outcome.deleted.length}`);
        res.json({
            ok: outcome.failed.length === 0,
            version: VERSION,
            dryRun,
            keep: KEEP_BACKUPS,
            wouldDelete: plan.toDelete.length,
            savedMB: Number((plan.savedBytes / 1024 / 1024).toFixed(2)),
            deleted: outcome.deleted,
            failed: outcome.failed,
        });
    });

    // ── 扩展体积清理 ────────────────────────────────────────
    // 列表只给名字与元信息，体积要按需探测（有些扩展的 .git 上百 MB，扫一遍要几秒）。
    router.get('/extensions', (_req, res) => {
        const list = listExtensions(ST_ROOT, USER_DIR)
            .map((item) => ({ name: item.name, scope: item.scope, isRepo: item.isRepo }))
            .sort((a, b) => a.name.localeCompare(b.name));
        res.json({ ok: true, version: VERSION, extensions: list });
    });

    /**
     * 所有扩展 manifest 的单包接口。
     * 酒馆启动时会对 discover 出来的每个扩展发一次 manifest.json（线上 38 个），
     * 这些请求又小又串在启动路径上；这里一次读盘打包，Early Bridge 再按需分发。
     */
    router.get('/extensions/manifest-bundle', (_req, res) => {
        try {
            const systemRoot = path.join(ST_ROOT, 'public', 'scripts', 'extensions');
            const globalThird = path.join(systemRoot, 'third-party');
            const userRoot = path.join(ST_ROOT, 'data', USER_DIR, 'extensions');
            const extensions = [];
            const manifests = {};
            const missing = {};
            const invalid = {};
            const seen = new Set();

            const addRoot = (dir, type, prefix, skipThirdParty = false) => {
                let entries = [];
                try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
                for (const entry of entries) {
                    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
                    if (skipThirdParty && entry.name === 'third-party') continue;
                    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
                    if (seen.has(name)) continue;
                    seen.add(name);
                    const manifestPath = path.join(dir, entry.name, 'manifest.json');
                    if (!fs.existsSync(manifestPath)) {
                        missing[name] = true;
                        continue;
                    }
                    try {
                        manifests[name] = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
                        extensions.push({ type, name });
                    } catch (error) {
                        invalid[name] = String(error?.message || error);
                    }
                }
            };

            addRoot(systemRoot, 'system', '', true);
            addRoot(globalThird, 'global', 'third-party');
            addRoot(userRoot, 'local', 'third-party');

            res.json({
                ok: true,
                version: VERSION,
                extensions,
                manifests,
                missing,
                invalid,
            });
        } catch (error) {
            res.status(500).json({ ok: false, version: VERSION, reason: 'manifest-bundle-failed', detail: String(error?.message || error) });
        }
    });

    // 只读探测：分类体积 + git 统计 + 每个清理动作预计能省多少
    router.post('/extensions/scan', async (req, res) => {
        const name = req.body?.name;
        const report = await scanExtension(ST_ROOT, USER_DIR, name);
        if (!report.ok) return res.status(404).json({ ok: false, version: VERSION, reason: report.reason, name });
        res.json({ ...report, version: VERSION });
    });

    // 清理：dryRun 默认 true；动作必须显式列出来，没列的一律不动
    router.post('/extensions/clean', async (req, res) => {
        const name = req.body?.name;
        const actions = Array.isArray(req.body?.actions) ? req.body.actions : [];
        const dryRun = req.body?.dryRun !== false;
        if (!actions.length) {
            return res.status(400).json({ ok: false, version: VERSION, reason: 'no-actions' });
        }
        const report = await cleanExtension(ST_ROOT, USER_DIR, name, actions, { dryRun });
        if (!report.ok && report.reason === 'not-found') {
            return res.status(404).json({ ok: false, version: VERSION, reason: 'not-found', name });
        }
        console.log(`[tavern-tools] extensions clean name=${name} actions=${actions.join(',')} dryRun=${dryRun} savedMB=${report.savedMB}`);
        res.json({ ...report, version: VERSION });
    });

    // ── 极轻健康检查：给前端「能力发现」用 ─────────────────────
    // 不跑任何子进程、不读大文件，毫秒级返回；/status 会跑 python 探测，慢机器上不该用来做发现。
    router.get('/health', (_req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json({ ok: true, name: info.id, version: VERSION, uptime: Math.round(process.uptime()) });
    });

    // ── 运行环境检测：当前请求是不是经过本项目的 nginx 反代 ───────────
    // 用途：面板里那些「只有反代才生效」的优化要能置灰，不能在直连环境假装能用。
    // nginx 在 location / 里加了 proxy_set_header X-Stmd-Proxy 1；直连（127.0.0.1:8000）没有这个头。
    router.get('/env', (req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json({
            ok: true,
            viaProxy: String(req.headers['x-stmd-proxy'] || '') === '1',
            server: String(req.headers['server'] || ''),
            host: String(req.headers.host || ''),
            version: VERSION,
        });
    });
    // ── 设置跨会话复用 ──────────────────────────────────────
    /**
     * 内容指纹：浏览器问「你现在的设置响应还是我上次缓存的那份吗」。
     * 只读、不写盘；按当前请求用户算（多用户各算各的）。
     * 宁可误报变化（多下一次）也不漏报（漏报 = 客户端拿旧设置覆盖磁盘）。
     */
    router.get('/settings/hash', (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const directories = req.user?.directories;
            if (!directories || !directories.root) {
                return res.status(409).json({ ok: false, version: VERSION, reason: 'no-user' });
            }
            if (!settingsFingerprint) {
                return res.status(503).json({ ok: false, version: VERSION, reason: 'fingerprint-unavailable' });
            }
            const report = settingsFingerprint.fingerprint(directories, { stRoot: ST_ROOT });
            return res.json({ ok: true, version: VERSION, ...report });
        } catch (error) {
            return res.status(500).json({ ok: false, version: VERSION, reason: 'fingerprint-failed', message: String(error?.message || error) });
        }
    });

    /**
     * 下发 Service Worker。必须带 `Service-Worker-Allowed: /`：
     * 脚本在 /api/plugins/... 下面，默认只能控制同一层目录；带上这个头才能控制整站，
     * 从而在酒馆发 settings/get 之前接手。
     */
    router.get('/sw.js', (_req, res) => {
        try {
            const text = fs.readFileSync(path.join(HERE, 'sw.js'), 'utf8');
            res.set({
                'Content-Type': 'text/javascript; charset=utf-8',
                'Cache-Control': 'no-cache, no-store, must-revalidate',
                'Service-Worker-Allowed': '/',
                'X-Content-Type-Options': 'nosniff',
            });
            return res.send(text);
        } catch (error) {
            return res.status(404).json({ ok: false, version: VERSION, reason: 'sw-missing', message: String(error?.message || error) });
        }
    });

    // ── 后端自更新 ──────────────────────────────────────────
    // 只读：找仓库 + git fetch + 算落后几个提交。
    // git fetch 是网络操作，面板每次探测都会打这里：30 秒内复用结果 + 同时只飞一个。
    let updateCheckCache = { at: 0, report: null };
    let updateCheckInflight = null;
    const checkUpdateCached = async () => {
        if (updateCheckCache.report && Date.now() - updateCheckCache.at < 30_000) return updateCheckCache.report;
        if (updateCheckInflight) return updateCheckInflight;
        const pending = (async () => {
            const report = await checkUpdate(ROOT);
            updateCheckCache = { at: Date.now(), report };
            return report;
        })();
        updateCheckInflight = pending;
        try {
            return await pending;
        } finally {
            if (updateCheckInflight === pending) updateCheckInflight = null;
        }
    };
    router.get('/update/check', async (_req, res) => {
        if (!CAN_MANAGE_SERVICES) {
            return res.status(409).json({
                ok: false, reason: '手动安装模式：请 git pull 后重新运行安装器', version: VERSION,
                hint: '手动安装模式：请在仓库目录 git pull，再重新运行安装器',
            });
        }
        const report = await checkUpdateCached();
        res.status(report.ok ? 200 : 503).json({ ...report, version: VERSION });
    });

    // 写操作：默认 dryRun。真更新会跑 install.sh --update --no-nginx --no-config；
    // restart:true 时更新完会**先把响应发出去**再重启酒馆（否则请求会被自己杀掉）。
    router.post('/update', async (req, res) => {
        if (!CAN_MANAGE_SERVICES) {
            return res.status(409).json({
                ok: false, reason: '手动安装模式：请 git pull 后重新运行安装器', version: VERSION,
                hint: '手动安装模式：请在仓库目录 git pull，再重新运行安装器',
            });
        }
        const dryRun = req.body?.dryRun !== false;
        const wantRestart = req.body?.restart === true;
        const report = await applyUpdate(ROOT, ST_ROOT, USER_DIR, { dryRun });
        // 真的动了文件：让下一次「检查更新」重新 fetch，而不是拿 30 秒内的旧结论
        if (!dryRun) updateCheckCache = { at: 0, report: null };
        if (!report.ok || dryRun || !wantRestart) {
            return res.status(report.ok ? 200 : 500).json({ ...report, version: VERSION });
        }
        res.json({ ...report, version: VERSION, restarting: true });
        setTimeout(async () => {
            const result = await maybeRestart(true);
            console.log('[tavern-tools] restart:', JSON.stringify(result));
        }, 900);
    });

    // ── 酒馆本体：检查版本 / 升级 ─────────────────────────────
    // 为什么不直接 git pull：不少机器是按 tag 下载的（detached HEAD，而且 fetch refspec 被锁成那一个 tag），
    // 根本没有上游可拉。升级必须显式抓取目标 ref —— 统一交给 install.sh --upgrade-tavern 做。
    const SEMVER_RE = /^\d+\.\d+\.\d+$/;
    let tavernTagsCache = { at: 0, tags: [] };
    let tavernUpgradeBusy = false;
    const upgradeStateFile = () => path.join(ROOT, 'state', 'tavern-upgrade.json');
    /** 只读本地 git 信息；异步跑，别再让 spawnSync 卡住整个酒馆进程。 */
    const tavernCurrent = async () => {
        const [head, tag, commit] = await Promise.all([
            gitOut(['rev-parse', '--abbrev-ref', 'HEAD'], 5000),
            gitOut(['describe', '--tags', '--exact-match'], 5000),
            gitOut(['rev-parse', '--short', 'HEAD'], 5000),
        ]);
        const version = String(safeFs.readJson(path.join(ST_ROOT, 'package.json'), {})?.version || '');
        return {
            version,
            branch: head.ok ? head.out : '',
            detached: head.ok && head.out === 'HEAD',
            tag: tag.ok ? tag.out : '',
            commit: commit.ok ? commit.out : '',
        };
    };
    /**
     * 异步跑一条 git 命令。网络类命令（ls-remote / fetch）必须走这里：
     * spawnSync 会把酒馆主线程整个卡住（这个进程还要转发生成 SSE），
     * 弱网时 `git ls-remote` 能挂到超时，界面表现就是"整站卡死"。
     */
    const gitOut = (args, timeout = 15000) => new Promise((resolve) => {
        let out = '';
        let err = '';
        const child = spawn('git', ['-C', ST_ROOT, ...args]);
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, timeout);
        child.stdout.on('data', (chunk) => { out += chunk; });
        child.stderr.on('data', (chunk) => { err += chunk; });
        child.on('error', (error) => { clearTimeout(timer); resolve({ ok: false, out, err: String(error.message) }); });
        child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, out, err }); });
    });
    let tavernTagsInflight = null;
    /**
     * 官方 tag 列表：成功缓存 10 分钟；失败缓存 2 分钟（否则每次开面板都重撞网络）。
     * 同一时刻只允许一个 ls-remote 在飞，避免面板连点/多标签各开一个 git 进程。
     */
    const officialTags = async () => {
        const ttl = tavernTagsCache.error ? 2 * 60 * 1000 : 10 * 60 * 1000;
        if (tavernTagsCache.at && Date.now() - tavernTagsCache.at < ttl) return tavernTagsCache;
        if (tavernTagsInflight) return tavernTagsInflight;
        const pending = (async () => {
            const result = await gitOut(['ls-remote', '--tags', 'origin'], 15000);
            const tags = String(result.out || '').split('\n')
                .map((line) => (line.split('refs/tags/')[1] || '').trim())
                .filter((tag) => SEMVER_RE.test(tag));
            const sorted = [...new Set(tags)].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
            tavernTagsCache = sorted.length
                ? { at: Date.now(), tags: sorted }
                : {
                    at: Date.now(),
                    tags: [],
                    error: result.ok
                        ? '远端没有可用的版本 tag'
                        : (result.err || 'git ls-remote 失败').trim().slice(-300),
                };
            return tavernTagsCache;
        })();
        tavernTagsInflight = pending;
        try {
            return await pending;
        } finally {
            if (tavernTagsInflight === pending) tavernTagsInflight = null;
        }
    };

    router.get('/update/tavern', async (_req, res) => {
        if (!CAN_MANAGE_SERVICES) {
            return res.status(409).json({
                ok: false, reason: '手动安装模式：酒馆本体请按官方方式升级（升级后手动重启）', version: VERSION,
            });
        }
        const current = await tavernCurrent();
        // 官方 tag 只用于「最新版/下拉列表」，不能为了它让面板等一次 ls-remote。
        // 有缓存就先返回缓存；没缓存就立刻返回当前版本，让后台去查，下一次重新检查就有了。
        const cached = tavernTagsCache.at ? tavernTagsCache : null;
        let latest = '';
        let tags = [];
        let tagsError = '';
        if (cached) {
            latest = cached.tags[cached.tags.length - 1] || '';
            tags = cached.tags.slice(-6).reverse();
            tagsError = cached.error || '';
        } else {
            tagsError = '正在后台查询官方 tag，稍后重新检查';
            void officialTags().catch(() => {});
        }
        const ttl = cached?.error ? 2 * 60 * 1000 : 10 * 60 * 1000;
        if (cached && Date.now() - cached.at >= ttl) {
            void officialTags().catch(() => {});
        }
        res.json({
            ok: true,
            version: VERSION,
            current,
            latest,
            tags,
            tagsError,
            tagsPending: !cached,
            busy: tavernUpgradeBusy,
            lastUpgrade: safeFs.readJson(upgradeStateFile(), null),
            log: path.join('state', 'tavern-upgrade.log'),
        });
    });

    router.post('/update/tavern', async (req, res) => {
        if (!CAN_MANAGE_SERVICES) {
            return res.status(409).json({
                ok: false, reason: '手动安装模式：酒馆本体请按官方方式升级（升级后手动重启）', version: VERSION,
            });
        }
        const kind = String(req.body?.kind || 'tag');
        let ref = String(req.body?.ref || '');
        const dryRun = req.body?.dryRun === true;
        if (!['tag', 'branch'].includes(kind)) return res.status(400).json({ ok: false, reason: 'bad-kind' });
        const repo = findRepo(ROOT);
        const installSh = repo?.dir ? path.join(repo.dir, 'install.sh') : '';
        if (!installSh || !fs.existsSync(installSh)) return res.status(409).json({ ok: false, reason: 'no-install-script' });
        if (kind === 'tag' && (!ref || ref === 'latest')) {
            try {
                const cache = await officialTags();
                ref = cache.tags[cache.tags.length - 1] || '';
            } catch { ref = ''; }
        }
        if (!ref) return res.status(409).json({ ok: false, reason: 'latest-unknown' });
        // tag 必须先确认存在：校验在「还原物化」之前做，拼错版本号不能把她的补丁先还原掉
        if (kind === 'tag') {
            try {
                const cache = await officialTags();
                if (cache.tags.length && !cache.tags.includes(ref)) {
                    return res.status(409).json({ ok: false, reason: 'unknown-tag', ref, tags: cache.tags.slice(-8) });
                }
            } catch { /* 查不到列表就交给脚本去试 */ }
        }
        if (tavernUpgradeBusy) return res.status(409).json({ ok: false, reason: 'already-running' });
        const current = await tavernCurrent();
        if (dryRun) return res.json({ ok: true, dryRun: true, kind, ref, current, version: VERSION });

        // 先记一笔：重启之后还能知道刚才在做什么（面板可以显示）
        try {
            safeFs.writeFileSync(upgradeStateFile(), JSON.stringify({ startedAt: Date.now(), kind, ref, from: current }), {
                backup: false,
                label: 'tavern-upgrade',
            });
        } catch { /* 记不下来也不影响升级 */ }

        tavernUpgradeBusy = true;
        const logFile = path.join(ROOT, 'state', 'tavern-upgrade.log');
        const upgradeBase = { startedAt: Date.now(), kind, ref, from: current };
        let out = 'ignore';
        try { out = fs.openSync(logFile, 'a'); } catch { /* 打不开日志就丢掉输出 */ }
        try {
            // detached：升级脚本最后会重启酒馆（它自己不能被重启杀掉）
            const child = spawn('bash', [installSh, '--upgrade-tavern', '--yes', kind === 'tag' ? '--tag' : '--branch', ref], {
                cwd: repo.dir,
                detached: true,
                stdio: ['ignore', out, out],
            });
            // 子进程已经继承了这份 fd，父进程不关就是每次升级泄漏一个句柄
            if (typeof out === 'number') {
                try { fs.closeSync(out); } catch { /* ignore */ }
            }
            child.on('error', (error) => {
                console.warn('[tt-upgrade] spawn 失败', error?.message);
                tavernUpgradeBusy = false;
            });
            // 脚本失败时酒馆不会重启，这个进程还活着：必须复位，否则面板永远显示「上一次升级还在跑」
            child.on('exit', (code, signal) => {
                tavernUpgradeBusy = false;
                try {
                    safeFs.writeFileSync(upgradeStateFile(), JSON.stringify({
                        ...upgradeBase, finishedAt: Date.now(), code, signal, ok: code === 0,
                    }), { backup: false, label: 'tavern-upgrade-done' });
                } catch { /* 记不下来也不影响升级 */ }
            });
            child.unref();
        } catch (error) {
            tavernUpgradeBusy = false;
            if (typeof out === 'number') {
                try { fs.closeSync(out); } catch { /* ignore */ }
            }
            return res.status(500).json({ ok: false, reason: 'spawn-failed', detail: String(error?.message || error) });
        }
        res.json({ ok: true, restarting: true, kind, ref, from: current, version: VERSION, log: path.join('state', 'tavern-upgrade.log') });
    });
    // ── iOS 专属修复 / 启动加速（酒馆前端与接口补丁）────────────
    // ── 运行时补丁开关（--import 挂钩子时生效；不落盘，关掉即原版）──────────
    const runtimeMode = () => globalThis.__ttPatchesActive === true && runtimePatches !== null;
    /**
     * 是否处于「源码物化」模式：磁盘上的酒馆源码就是我们的版本（有一份 journal 记着备份）。
     * 这时逐个补丁的开关不能直接改文件——会绕开 journal；只能改开关后「全量重放」。
     */
    const materializedState = (req) => {
        try {
            const viaProxy = String(req?.headers?.['x-stmd-proxy'] || '') === '1';
            const state = materialize.status(ROOT, ST_ROOT, { viaProxy });
            return { status: state, active: state.files.some((file) => file.state !== 'original') };
        } catch {
            return { status: null, active: false };
        }
    };
    const isServerTarget = (id) => {
        if (!runtimePatches) return false;
        const patch = runtimePatches.patches().find((p) => p.id === id);
        return !!patch && (patch.restart || String(patch.target).startsWith('src/'));
    };
    const checkAnchors = (patch) => {
        if (!runtimePatches) return false;
        try {
            // 已开启的补丁不再查锚点：同文件补丁会互相改写（例如 defer-heavy 会把
            // parallel-startup 合并出来的那行再拆开），此时前一个补丁的 after 文本
            // 已经不存在，但它的效果仍在。只对「关闭中的补丁」检查能不能打开。
            if (runtimePatches.isEnabled(patch.id)) return true;
            const file = path.join(ST_ROOT, patch.target);
            const source = fs.readFileSync(file, 'utf8');
            const group = runtimePatches.patches()
                .filter((p) => p.target === patch.target && runtimePatches.isEnabled(p.id));
            const staged = runtimePatches.applyAll(source, group);
            return runtimePatches.applyPatch(staged, patch).ok;
        } catch {
            return false;
        }
    };

    router.get('/runtime-patches', (req, res) => {
        const active = runtimeMode();
        res.json({
            ok: true,
            active,
            version: VERSION,
            state: active ? runtimePatches.patches().map((patch) => ({
                id: patch.id,
                group: patch.group,
                target: patch.target,
                restart: patch.restart || String(patch.target).startsWith('src/'),
                enabled: runtimePatches.isEnabled(patch.id),
                // 版本闸门：只有落在 meta.supports（已审计区间）里的补丁才会真正生效
                supports: patch.supports || [],
                supported: runtimePatches.isSupported(patch),
                anchorsOk: checkAnchors(patch),
            })) : [],
            stVersion: runtimePatches?.stVersion?.() || '',
            hint: active
                ? '开关只改内存：前端补丁刷新页面生效；服务端补丁要重启酒馆。全部关掉 = 酒馆原版。'
                : '运行时补丁未挂载（启动命令缺少 --import），当前是文件补丁模式。',
        });
    });

    router.post('/runtime-patches/toggle', (req, res) => {
        if (!runtimeMode()) return res.status(409).json({ ok: false, reason: 'runtime-inactive' });
        const id = req.body?.id;
        if (!id) return res.status(400).json({ ok: false, reason: 'no-id' });
        const enabled = req.body?.enabled !== false;
        runtimePatches.setEnabled(id, enabled);
        res.json({ ok: true, id, enabled, needsRestart: isServerTarget(id), version: VERSION });
    });

    router.get('/patches', (req, res) => {
        const group = typeof req.query?.group === 'string' ? req.query.group : undefined;
        const runtime = runtimeMode();
        const mat = materializedState(req);
        const patches = listPatches(ROOT, ST_ROOT, { group }).map((patch) => {
            if (runtime) return { ...patch, status: runtimePatches.isEnabled(patch.id) ? 'applied' : 'pending', runtime: true };
            // 物化模式下「当前状态」只有一个真相：开关文件。逐 hunk 猜状态会误报
            // （比如说 defer-heavy-init 改写过的块，会让 parallel-startup-init 被算成「冲突」）。
            if (mat.active) return { ...patch, status: materialize.isEnabled(ROOT, patch.id) ? 'applied' : 'pending' };
            return patch;
        });
        res.json({
            ok: true,
            version: VERSION,
            runtime,
            materialized: mat.active,
            patches,
            hint: runtime
                ? '运行时补丁：开关只改内存，不落盘。前端补丁刷新页面生效，服务端补丁要重启酒馆；关掉再刷新/重启即回到原版。'
                : '改的是酒馆前端 / 服务端文件：前端补丁刷新页面生效，服务端补丁（needsRestart）要重启酒馆。酒馆升级会覆盖，回来重新应用即可。',
        });
    });

    // ── 补丁总开关（源码物化模式）──────────────────────────
    // 面板上的总开关：开 = 把启用中的补丁写进酒馆源码；关 = 用备份把源码还原成原版。
    // 升级酒馆前必须先关：留着物化文件直接 git pull 会冲突。
    router.get('/patches/mode', (req, res) => {
        try {
            const viaProxy = String(req.headers['x-stmd-proxy'] || '') === '1';
            const result = materialize.status(ROOT, ST_ROOT, { viaProxy });
            const summary = { patched: 0, original: 0, modified: 0, unmanaged: 0, missing: 0 };
            for (const file of result.files) summary[file.state] = (summary[file.state] || 0) + 1;
            res.json({
                ok: true,
                mode: summary.patched > 0 ? 'materialized' : 'off',
                summary,
                ...result,
                version: VERSION,
            });
        } catch (error) {
            res.status(500).json({ ok: false, reason: String(error?.message || error) });
        }
    });

    // ── 分组总开关（启动加速补丁 / iOS 修复各一个）──────────
    // 面板上那一组只需要一个「总开/总关」，逐个补丁的细项收进折叠里。
    router.post('/patches/group', (req, res) => {
        const group = String(req.body?.group || '');
        const enabled = req.body?.enabled !== false;
        const dryRun = req.body?.dryRun === true;
        if (!['perf', 'ios'].includes(group)) return res.status(400).json({ ok: false, reason: 'bad-group' });
        const list = listPatches(ROOT, ST_ROOT, { group });
        if (!list.length) return res.status(409).json({ ok: false, reason: 'no-patches' });
        if (!dryRun) {
            for (const patch of list) materialize.setEnabled(ROOT, patch.id, enabled);
        }
        const viaProxy = String(req.headers['x-stmd-proxy'] || '') === '1';
        const report = enabled
            ? materialize.materialize(ROOT, ST_ROOT, { dryRun, viaProxy })
            : materialize.revertAll(ROOT, ST_ROOT, { dryRun });
        res.status(report.ok ? 200 : 409).json({
            ...report, group, enabled, materialized: true, dryRun,
            needsReload: true, needsRestart: true, version: VERSION,
        });
    });
    // ── 封存 / 开机 ────────────────────────────────────────
    // 关闭 = 还原源码 + 写封存标记 + 停辅助服务 + 重启酒馆（src/** 的还原要重启才生效）。
    // 之后后端不再做任何事：不写文件、不扫描、不响应（除了下面这一个显式的开机入口）。
    router.post('/patches/park', (req, res) => {
        const dryRun = req.body?.dryRun === true;
        try {
            const revert = materialize.revertAll(ROOT, ST_ROOT, { dryRun });
            if (!revert.ok) {
                return res.status(409).json({ ...revert, parked: false, version: VERSION });
            }
            if (!dryRun) {
                safeFs.writeFileSync(parkedFile(), JSON.stringify({ at: Date.now(), by: 'panel' }), { backup: false, label: 'park' });
                if (CAN_MANAGE_SERVICES) controlAuxServices('stop');
            }
            res.json({
                ok: true, parked: !dryRun, dryRun, restored: revert.restored,
                needsReload: true, needsRestart: true,
                restartSupported: CAN_MANAGE_SERVICES,
                hint: CAN_MANAGE_SERVICES ? undefined : '源码已还原；手动模式不会自动重启，请手动重启酒馆',
                version: VERSION,
            });
            if (!dryRun && CAN_MANAGE_SERVICES) {
                // src/** 的还原要重启才生效；给响应留出时间再重启
                setTimeout(() => { maybeRestart(true).catch(() => {}); }, 900);
            }
        } catch (error) {
            res.status(500).json({ ok: false, reason: String(error?.message || error), version: VERSION });
        }
    });

    // 显式开机：清掉封存标记、把辅助服务起回来；body.rematerialize=true 时顺手重新物化。
    router.post('/patches/unpark', (req, res) => {
        try {
            try { fs.rmSync(parkedFile(), { force: true }); } catch { /* ignore */ }
            if (CAN_MANAGE_SERVICES) controlAuxServices('start');
            const rematerialize = req.body?.rematerialize === true;
            let report = null;
            if (rematerialize) {
                const viaProxy = String(req.headers['x-stmd-proxy'] || '') === '1';
                report = materialize.materialize(ROOT, ST_ROOT, { viaProxy });
            }
            res.json({ ok: true, parked: false, rematerialized: report, version: VERSION });
        } catch (error) {
            res.status(500).json({ ok: false, reason: String(error?.message || error), version: VERSION });
        }
    });

    router.post('/patches/mode', (req, res) => {
        const mode = String(req.body?.mode || '');
        const dryRun = req.body?.dryRun === true;
        if (!['materialized', 'off'].includes(mode)) {
            return res.status(400).json({ ok: false, reason: 'bad-mode' });
        }
        try {
            const viaProxy = String(req.headers['x-stmd-proxy'] || '') === '1';
            const report = mode === 'materialized'
                ? materialize.materialize(ROOT, ST_ROOT, { dryRun, viaProxy })
                : materialize.revertAll(ROOT, ST_ROOT, { dryRun });
            res.status(report.ok ? 200 : 409).json({
                ...report,
                mode,
                // 改的是酒馆源码：前端部分刷新页面生效，服务端部分要重启酒馆
                needsReload: true,
                needsRestart: true,
                version: VERSION,
            });
        } catch (error) {
            res.status(500).json({ ok: false, reason: String(error?.message || error) });
        }
    });
    router.post('/patches/apply', (req, res) => {
        const id = req.body?.id;
        const dryRun = req.body?.dryRun === true;
        if (!id) return res.status(400).json({ ok: false, reason: 'no-id' });
        if (runtimeMode()) {
            if (!dryRun) runtimePatches.setEnabled(id, true);
            return res.json({ ok: true, id, direction: 'apply', runtime: true, dryRun, needsReload: true, needsRestart: isServerTarget(id), version: VERSION });
        }
        const mat = materializedState(req);
        if (mat.active) {
            if (!dryRun) materialize.setEnabled(ROOT, id, true);
            const viaProxy = String(req.headers['x-stmd-proxy'] || '') === '1';
            const report = materialize.materialize(ROOT, ST_ROOT, { dryRun, viaProxy });
            return res.status(report.ok ? 200 : 409).json({
                ...report, id, direction: 'apply', materialized: true, dryRun,
                needsReload: true, needsRestart: true, version: VERSION,
            });
        }
        const report = applyPatch(ROOT, ST_ROOT, id, { dryRun });
        res.status(report.ok ? 200 : 409).json({ ...report, version: VERSION });
    });

    router.post('/patches/revert', (req, res) => {
        const id = req.body?.id;
        const dryRun = req.body?.dryRun === true;
        if (!id) return res.status(400).json({ ok: false, reason: 'no-id' });
        if (runtimeMode()) {
            if (!dryRun) runtimePatches.setEnabled(id, false);
            return res.json({ ok: true, id, direction: 'revert', runtime: true, dryRun, needsReload: true, needsRestart: isServerTarget(id), version: VERSION });
        }
        const mat = materializedState(req);
        if (mat.active) {
            // 关掉一个补丁 = 还原原版 → 按当前开关全量重放（同一文件上的其它补丁不能丢）
            if (!dryRun) materialize.setEnabled(ROOT, id, false);
            const viaProxy = String(req.headers['x-stmd-proxy'] || '') === '1';
            const report = materialize.materialize(ROOT, ST_ROOT, { dryRun, viaProxy });
            return res.status(report.ok ? 200 : 409).json({
                ...report, id, direction: 'revert', materialized: true, dryRun,
                needsReload: true, needsRestart: true, version: VERSION,
            });
        }
        const report = revertPatch(ROOT, ST_ROOT, id, { dryRun });
        res.status(report.ok ? 200 : 409).json({ ...report, version: VERSION });
    });

    // ── 生成捕获代理：前端把生成请求转到这里，转发给本机酒馆，同时存一份文本 ──
    // 页面被切后台时连接会被系统拆掉，但服务端这边还会继续收到上游数据；
    // 前端回来按 id 取回这段时间生成的内容。
    // [tt-test] 假 SSE 流：验证捕获/落库链路，不消耗 API
    // [tt-test] 客户端上线探针：记录版本与开关状态，用来判断前端到底加载了哪份代码
    // [tt-test] 验证「gzip 上传」链路：只回传解析结果的摘要，不落盘、不回显内容。
    // 前端把同一份 payload 分别用明文 / gzip 发一次，sha1 相同就说明 body-parser 正确解压了。
    router.post('/echo-body', (req, res) => {
        const raw = JSON.stringify(req.body ?? null);
        res.json({
            ok: true,
            encoding: String(req.headers['content-encoding'] || ''),
            valueLen: raw.length,
            sha1: createHash('sha1').update(raw).digest('hex'),
        });
    });

    router.get('/gen-ping', (req, res) => {
        console.log('[tt-gen] ping ' + new Date().toISOString() + ' ' + (req.originalUrl || '').replace('/api/plugins/tavern-tools/gen-ping', ''));
        res.json({ ok: true });
    });

    router.get('/gen-test', (req, res) => {
        res.setHeader('content-type', 'text/event-stream; charset=utf-8');
        res.setHeader('cache-control', 'no-cache, no-transform');
        res.setHeader('x-accel-buffering', 'no');
        try { res.flushHeaders(); } catch { /* ignore */ }
        let i = 0;
        const timer = setInterval(() => {
            i += 1;
            res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '测' } }] }) + String.fromCharCode(10, 10));
            if (i >= 12) { clearInterval(timer); res.end(); }
        }, 300);
        req.on('close', () => clearInterval(timer));
    });

    router.all('/gen-proxy', async (req, res) => {
        const target = String(req.query?.target || '');
        const isBackendTarget = target.startsWith('/api/backends/');
        const isTestTarget = target === '/api/plugins/tavern-tools/gen-test';
        if (!(isBackendTarget || isTestTarget)) {
            return res.status(400).json({ ok: false, reason: 'bad-target' });
        }
        const id = String(req.headers['x-tt-gen-id'] || '').trim();
        // id 会变成捕获文件名：不合法就拒绝，别让 `../..` 这种值走进 fs
        if (id && !genCapture.isValidId(id)) {
            return res.status(400).json({ ok: false, reason: 'bad-gen-id', version: VERSION });
        }
        const type = String(req.headers['x-tt-capture-type'] || 'text');
        console.log('[tt-gen] proxy id=' + (id || '(none)') + ' target=' + target);
        const capture = id ? genCapture.createCapture(id, type === 'chat' ? 'chat' : 'text') : null;
        if (capture && id) activeCaptures.set(id, capture);
        // 前端把 chatId 做了 encodeURIComponent（HTTP 头放不了中文），这里还原
        const decodeSafe = (value) => {
            try { return decodeURIComponent(String(value)); } catch { return String(value); }
        };
        const chat = decodeSafe(req.body?.chat_id || req.headers['x-tt-chat'] || '');
        // 只登记「哪条捕获属于哪个聊天」，方便前端回来按聊天查（索引落盘，重启不丢）
        if (id && chat) genCapture.setChat(id, chat);
        const port = req.socket?.localPort || 8000;
        let clientGone = false;
        res.on('close', () => { clientGone = true; });
        const headers = { ...req.headers };
        delete headers.host;
        delete headers['content-length'];
        // body-parser 已经把请求体解压成对象了，这些头再转发过去，酒馆会照着它们去解明文 JSON → 400
        delete headers['content-encoding'];
        delete headers['transfer-encoding'];
        delete headers.connection;
        delete headers.expect;
        headers['accept-encoding'] = 'identity';
        const body = req.method === 'GET' || req.method === 'HEAD' ? null : Buffer.from(JSON.stringify(req.body ?? {}));
        if (body) headers['content-length'] = String(Buffer.byteLength(body));

        const forward = (secure) => {
            const url = new URL(`${secure ? 'https' : 'http'}://127.0.0.1:${port}${target}`);
            const init = {
                method: req.method,
                headers: { ...headers, host: `127.0.0.1:${port}` },
                rejectUnauthorized: false,
                timeout: 300000,
            };
            const client = secure ? https : http;
            const upstreamReq = client.request(url, init, (upstream) => {
                res.status(upstream.statusCode || 502);
                const contentType = upstream.headers['content-type'] || 'text/plain; charset=utf-8';
                const streaming = /text\/event-stream/i.test(contentType);
                res.setHeader('content-type', contentType);
                // 酒馆全局开了 compression()。只要响应有 content-type，压缩中间件就会把 SSE
                // 缓冲到结束才吐（表现就是“流式失效、最后一次性大放送”）。no-transform 让它跳过。
                res.setHeader('cache-control', streaming ? 'no-cache, no-transform' : 'no-cache');
                if (streaming) {
                    res.setHeader('x-accel-buffering', 'no');
                    try { res.flushHeaders(); } catch { /* ignore */ }
                }
                upstream.on('data', (chunk) => {
                    if (capture) capture.push(chunk);
                    if (!clientGone) {
                        try {
                            res.write(chunk);
                            // 双保险：万一还有别的压缩层，flush 立刻把这段推出去
                            res.flush?.();
                        } catch { /* 客户端已断开 */ }
                    }
                });
                upstream.on('end', () => {
                    if (!clientGone) { try { res.end(); } catch { /* ignore */ } }
                    // 客户端断开（切后台/被杀）时也照常收完：只落捕获，不碰聊天文件。
                    // 聊天文件由浏览器在回来时合并后统一保存（单一写入者，见文件头说明）。
                    if (capture) capture.finish('ok');
                    activeCaptures.delete(id);
                });
                upstream.on('error', () => {
                    if (capture) capture.finish('error');
                    activeCaptures.delete(id);
                    res.end();
                });
            });
            if (id) genRequests.set(id, upstreamReq);
            upstreamReq.on('close', () => { if (id && genRequests.get(id) === upstreamReq) genRequests.delete(id); });
            // timeout 只 emit 'timeout'，不监听的话 socket 会一直挂着：上游半开（无 FIN/RST）时
            // 请求、SSE 响应、捕获对象全部永远不结束，前端看门狗还会以为「一直在生成」。
            upstreamReq.setTimeout(300000, () => {
                upstreamReq.timedOut = true;
                if (capture) { try { capture.finish('error'); } catch { /* ignore */ } }
                activeCaptures.delete(id);
                upstreamReq.destroy(new Error('upstream-timeout'));
            });
            upstreamReq.on('error', (error) => {
                // https 连不上时退回 http（酒馆可能没开 ssl）；但超时不能重试——重放会重复生成
                if (secure && !upstreamReq.timedOut) {
                    forward(false);
                    return;
                }
                if (capture) capture.finish('error');
                activeCaptures.delete(id);
                if (!res.headersSent) res.status(504).json({ ok: false, reason: String(error?.message || error) });
                else res.end();
            });
            if (body) upstreamReq.write(body);
            upstreamReq.end();
        };
        forward(true);
    });

    router.post('/generation/stop', (req, res) => {
        console.log('[tt-gen] stop id=' + String(req.query?.id || req.body?.id || '(none)'));
        const id = String(req.query?.id || req.body?.id || '');
        const upstreamReq = id ? genRequests.get(id) : null;
        let stopped = false;
        if (upstreamReq) {
            try { upstreamReq.destroy(); stopped = true; } catch { /* ignore */ }
            genRequests.delete(id);
        }
        const capture = id ? activeCaptures.get(id) : null;
        if (capture) {
            try { capture.finish('stopped'); } catch { /* ignore */ }
            activeCaptures.delete(id);
        }
        res.json({ ok: true, stopped, id });
    });

    router.get('/generation/get', (req, res) => {
        const id = String(req.query?.id || '');
        const item = id ? genCapture.get(id) : null;
        if (!item) return res.status(404).json({ ok: false, reason: 'not-found' });
        res.json({ ok: true, ...item });
    });

    router.get('/generation/latest', (req, res) => {
        const chat = String(req.query?.chat || '');
        const item = chat ? genCapture.latest(chat) : null;
        if (!item) return res.status(404).json({ ok: false, reason: 'not-found' });
        res.json({ ok: true, ...item });
    });

    router.get('/generation/list', (req, res) => {
        res.json({ ok: true, list: genCapture.list(Number(req.query?.limit) || 20) });
    });

    // ── 卡顿日志（长线）：前端只上报慢事件，服务端按天 JSONL 存储，按功能排名 ──
    // ── 用户头像缩图（省流量；前端把列表里的原图换成它，原图路径不动）────
    // 为什么要服务端转：User Avatars 里是 512px 的 PNG 原图（单张 240–910 KB，一共 9 MB），
    // 而列表里显示尺寸只有几十像素。转 256 宽 WebP 后单张约 25 KB。
    const AVATAR_DIR = path.join(ST_ROOT, 'data', USER_DIR, 'User Avatars');
    const THUMB_DIR = path.join(ROOT, 'cache', 'avatar-thumbs');
    // 缩图缓存按文件时间 30 天清一次：头像换了之后旧 mtime 的缩图不会再被访问，
    // 不清会一直占盘（每张 7–25 KB × 人数 × 宽度档）。删掉也只是下次按需重转。
    try {
        const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
        for (const entry of fs.readdirSync(THUMB_DIR, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const dir = path.join(THUMB_DIR, entry.name);
            for (const name of fs.readdirSync(dir)) {
                const full = path.join(dir, name);
                try {
                    if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
                } catch { /* 单个删不掉不影响启动 */ }
            }
        }
    } catch { /* 还没有缓存目录 */ }
    const thumbInflight = new Map();
    let thumbSeq = 0;
    router.get('/avatar-thumb', async (req, res) => {
        const file = String(req.query?.file || '');
        const width = Math.max(64, Math.min(512, Number(req.query?.w) || 256));
        if (!file || /[\\/]/.test(file) || !/\.png$/i.test(file)) return res.status(400).json({ ok: false, reason: 'bad-file' });
        const src = path.join(AVATAR_DIR, file);
        const base = path.basename(file, path.extname(file));
        const outDir = path.join(THUMB_DIR, String(width));
        // 时间戳命名的原图是内容寻址，可以永久缓存；固定名（user-default）短缓存
        const longLived = /^\d+-$/.test(base) || /^\d{10,}$/.test(base);
        const send = (outFile) => {
            res.setHeader('content-type', 'image/webp');
            res.setHeader('cache-control', longLived ? 'public, max-age=31536000, immutable' : 'public, max-age=300');
            res.sendFile(outFile);
        };
        const cached = () => {
            try {
                const stat = fs.statSync(src);
                // 缓存名带 mtime：同名覆盖（比如 user-default.png）会自动失效
                const outFile = path.join(outDir, `${base}.${Math.round(stat.mtimeMs)}.webp`);
                // 0 字节 = 上次转换被中断留下的坏文件，重转
                if (fs.existsSync(outFile) && fs.statSync(outFile).size > 0) return outFile;
                return { outFile, missing: true };
            } catch {
                return null;
            }
        };
        const hit = cached();
        if (typeof hit === 'string') return send(hit);
        if (!hit) return res.status(404).json({ ok: false, reason: 'not-found' });

        const convert = async () => {
            fs.mkdirSync(outDir, { recursive: true });
            const tmp = path.join(outDir, `.${base}.${process.pid}.${(thumbSeq += 1)}.tmp`);
            try {
                // 异步转图：一张 512px PNG 用 Pillow 要几百毫秒，spawnSync 会卡住整个酒馆
                const result = await runCommand(PY, [path.join(ROOT, 'services', 'avatar-thumb.py'), src, tmp, String(width)], 20000);
                if (result.code !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size === 0) {
                    throw new Error(result.err || 'convert-failed');
                }
                // 先写临时文件再改名：超时/并发不会在缓存路径上留下截断的 WebP
                fs.renameSync(tmp, hit.outFile);
            } finally {
                try { fs.unlinkSync(tmp); } catch { /* 已被 rename 或没生成 */ }
            }
        };

        // 同一个缩图并发请求只跑一次 Python
        let job = thumbInflight.get(hit.outFile);
        if (!job) {
            job = convert();
            thumbInflight.set(hit.outFile, job);
        }
        try {
            await job;
        } catch (error) {
            return res.status(500).json({ ok: false, reason: 'convert-failed', detail: String(error?.message || error).slice(0, 200) });
        } finally {
            if (thumbInflight.get(hit.outFile) === job) thumbInflight.delete(hit.outFile);
        }
        return send(hit.outFile);
    });
    router.post('/telemetry/event', (req, res) => {
        const events = Array.isArray(req.body?.events) ? req.body.events : [];
        const result = telemetry.ingest(events);
        res.json({ ok: true, ...result });
    });

    router.get('/telemetry/rank', (req, res) => {
        const days = Math.max(1, Math.min(365, Number(req.query?.days) || 30));
        const limit = Math.max(1, Math.min(200, Number(req.query?.limit) || 50));
        res.json({ ok: true, ...telemetry.rank({ days, limit }) });
    });

    router.get('/telemetry/raw', (req, res) => {
        const days = Math.max(1, Math.min(365, Number(req.query?.days) || 7));
        const limit = Math.max(1, Math.min(1000, Number(req.query?.limit) || 200));
        res.json({ ok: true, ...telemetry.raw({ days, limit }) });
    });

    router.get('/telemetry/stats', (req, res) => {
        res.json({ ok: true, ...telemetry.stats() });
    });

    // ── 按需加载（配合「启动瘦身」补丁）──────────────────────
    // 只读用户目录里的单个 JSON 文件：启动时不再把 45 个预设 / 140 个主题全发给浏览器，
    // 切换时按名字取一个。只接受纯文件名（不含路径分隔符、不以点开头），防目录穿越。
    router.get('/preset', (req, res) => {
        sendUserJson(res, 'OpenAI Settings', req.query?.name);
    });
    router.get('/theme', (req, res) => {
        sendUserJson(res, 'themes', req.query?.name);
    });

    // ── 反代解耦：这两条原本只存在于 nginx，直连 8000 的人用不了 ──
    // 现在由插件自己转发到本机端口：功能不再依赖反代，反代只剩「域名 + 证书」的用途。
    router.get('/blur/*', async (req, res) => {
        const rest = req.params[0] || '';
        try {
            const upstream = await fetch(`${BLUR_BASE}/${rest}${rawQuery(req)}`, { cache: 'no-store' });
            if (!upstream.ok) {
                return res.status(upstream.status).json({ ok: false, reason: `blur ${upstream.status}` });
            }
            res.set('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream');
            // 与 nginx 那边保持一致：同一套参数下文件内容不变，缓存 7 天
            res.set('Cache-Control', 'public, max-age=604800');
            res.send(Buffer.from(await upstream.arrayBuffer()));
        } catch (error) {
            res.status(502).json({ ok: false, reason: String(error?.message || error) });
        }
    });

    // 维护 API（去重）：方法/请求体原样转发，响应原样回传
    router.all('/maintenance/*', async (req, res) => {
        const rest = req.params[0] || '';
        try {
            const init = {
                method: req.method,
                headers: { 'content-type': req.get('content-type') || 'application/json' },
            };
            if (req.method !== 'GET' && req.method !== 'HEAD') {
                init.body = JSON.stringify(req.body ?? {});
            }
            const upstream = await fetch(`${MAINT_BASE}/${rest}${rawQuery(req)}`, init);
            const text = await upstream.text();
            res.status(upstream.status)
                .type(upstream.headers.get('content-type') || 'application/json')
                .send(text);
        } catch (error) {
            res.status(502).json({ ok: false, reason: String(error?.message || error) });
        }
    });

    // [tavern-tools] 生成捕获：只在插件代理里做（不再 tee 酒馆源码，也不写聊天文件）
    // 统一写入层：所有落盘走 safeFs（原子写 / 备份 / 回读校验 / 回收站）
    safeFs.configure({ root: ROOT, dryRun: process.env.TT_DRY_RUN === '1' });
    // 回收站只留 7 天：清旧备份、清垃圾时进这里的文件，过期自动消失
    try {
        const pruned = safeFs.pruneTrash();
        if (pruned.removed) console.log('[tt-fs] 清理回收站目录 ' + pruned.removed + ' 个');
    } catch { /* 清不动不影响启动 */ }
    genCapture.configure(path.join(ROOT, 'generations'));
    // 遥测/捕获都默认写 /opt，手动模式（Windows/Termux）下 ROOT 在别处：
    // 显式指到 ROOT 下，避免往一个不存在或没权限的目录写
    telemetry.configure(path.join(ROOT, 'telemetry'));
    // 版本闸门摘要：一眼看出这台机器的酒馆版本有多少补丁在已审计范围内
    if (runtimeMode()) {
        const total = runtimePatches.patches().length;
        const supported = runtimePatches.patches().filter((p) => runtimePatches.isSupported(p)).length;
        console.log('[tt-patches] 酒馆 ' + (runtimePatches.stVersion() || '(未知)')
            + '：' + supported + '/' + total + ' 个补丁在已审计版本范围内'
            + (supported < total ? '（其余未审计，已跳过；审计后写入 meta.supports 即生效）' : ''));
    }
    // 预热「官方 tag」缓存：面板的「酒馆本体升级」一打开就要显示官方最新版本，
    // 而首次 ls-remote 是网络操作（弱网要几秒）。放启动后后台做，别让面板等。
    setTimeout(() => { officialTags().catch(() => {}); }, 3000);
    console.log(`[tavern-tools] ready v${VERSION}`);
}

export function exit() {
    running = false;
}







