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
 *   - capabilities 条目加在 routes/status.mjs（`/status` 的探测在那里）；
 *   - 加对应 router.get/post；
 *   - 前端 BETA_FEATURES 里加一条，探测 `/api/plugins/tavern-tools/status` 并读 capabilities。
 *
 * 路由按能力拆在 routes/ 下：每个文件导出 register(router, ctx)。ctx 里的常量 / 工具函数
 * 仍在本文件计算，只是按段落传进去（算法没变）；注册顺序 = init() 里调用 register 的顺序。
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanBackups, planPrune, applyPrune } from './backups.mjs';
import { listExtensions, scan as scanExtension, clean as cleanExtension } from './extensions.mjs';
import { checkUpdate, applyUpdate, maybeRestart, findRepo, refreshControlRepo } from './selfupdate.mjs';
import { register as registerBackups } from './routes/backups.mjs';
import { register as registerBgShrink, reset as resetBgShrink } from './routes/bg-shrink.mjs';
import { register as registerExtensions } from './routes/extensions.mjs';
import { register as registerHealth } from './routes/health.mjs';
import { register as registerPresets } from './routes/presets.mjs';
import { register as registerProxy } from './routes/proxy.mjs';
import { register as registerSelfUpdate } from './routes/self-update.mjs';
import { register as registerSettingsCache } from './routes/settings-cache.mjs';
import { register as registerStatus } from './routes/status.mjs';
import { listPatches, applyPatch, revertPatch, isValidPatchId } from './patches.mjs';
import { readBackendLog, startConsoleCaptureIfNeeded } from './backend-log.mjs';
import { register as registerAvatar, exit as exitAvatar, removeFrontendScript } from './avatar/index.mjs';
startConsoleCaptureIfNeeded();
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
import * as genCommit from './gen-commit.mjs';
import * as genDiagnostics from './gen-diagnostics.mjs';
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
/**
 * 结束一条捕获并留一行诊断日志：只记长度，不记正文。
 * 用来区分「上游生成完了」「上游报错」「用户停止」——恢复链路出问题时先看这一行。
 */
const finishCapture = (capture, status) => {
    if (!capture) return;
    // 同一条捕获只结束一次：用户 stop 之后 destroy() 还会触发 request error，
    // 不拦住的话状态会从 stopped 被改写成 error，诊断账本也会多出一条 finish。
    if (capture.__ttFinished) return;
    capture.__ttFinished = true;
    try { capture.finish(status); } catch { /* ignore */ }
    try {
        const entry = capture.entry || {};
        const id = String(entry.id || '');
        const meta = entry.meta || {};
        console.log('[tt-gen] finish id=' + (id || '?') + ' status=' + status
            + ' text=' + String(entry.text || '').length
            + ' reasoning=' + String(entry.reasoning || '').length
            + ' raw=' + (id && genCapture.rawInfo(id).available ? '1' : '0')
            + ' type=' + String(meta.type || '')
            + ' index=' + (Number.isInteger(Number(meta.index)) ? Number(meta.index) : '-'));
        genDiagnostics.record({
            kind: 'finish',
            id,
            ok: status === 'ok',
            // 白名单没有 status 字段：用 reason 承载 'ok' / 'error' / 'stopped'
            reason: status,
            textLen: String(entry.text || '').length,
            reasoningLen: String(entry.reasoning || '').length,
            type: typeof meta.type === 'string' ? meta.type : undefined,
            index: Number.isInteger(Number(meta.index)) ? Number(meta.index) : undefined,
        });
    } catch { /* 日志不能影响生成 */ }
    // 后台生成结束（哪怕没人再来取）后，按锚点把回复直接写进聊天文件。
    // 浏览器若还在，正常保存会在延迟窗口内 ack 掉这条捕获，定时器就不会再写。
    try {
        const id = String(capture.entry?.id || '');
        if (id) genCommit.schedule(id);
    } catch { /* 调度失败不影响生成 */ }
};
// 酒馆根目录不靠推算（软链会让相对层级失真）：优先环境变量，其次用酒馆进程的 cwd。
const ST_ROOT = process.env.TT_ST || process.cwd();
/**
 * 是不是跑在 Docker 容器里（官方 SillyTavern 镜像的 /home/node/app）。
 * 优先认 install.mjs 写进插件桩的 TT_DOCKER=1；老安装或手动安装时退回运行时标志。
 * Docker 里没有可用的 systemd / supervisorctl：即使某个镜像里碰巧有 /etc/systemd/system，
 * 也绝不能把这台机器当成「能自己重启酒馆、能 git pull 自更新」的宿主机。
 */
function detectDockerRuntime() {
    if (String(process.env.TT_DOCKER || '') === '1') return true;
    try { if (fs.existsSync('/.dockerenv')) return true; } catch { /* ignore */ }
    try {
        const cgroup = fs.readFileSync('/proc/1/cgroup', 'utf8');
        if (/(?:docker|containerd|kubepods|libpod)/i.test(cgroup)) return true;
    } catch { /* 非 Linux / 读不到 cgroup 都按非 Docker 处理 */ }
    return false;
}
const IS_DOCKER = detectDockerRuntime();
const DOCKER_RESTART_HINT = 'Docker 部署：请到宿主机执行 docker restart <容器名>（或在 1Panel 里重启容器）';
const DOCKER_UPDATE_HINT = 'Docker 部署：请在宿主机重跑一键安装脚本更新后端；酒馆本体请更新镜像（docker compose pull && docker compose up -d）';
const MANUAL_REASON = IS_DOCKER
    ? `${DOCKER_UPDATE_HINT}；重启：${DOCKER_RESTART_HINT}`
    : '手动安装模式：请 git pull 后重新运行安装器；重启酒馆请手动操作';
/**
 * 手动安装模式（Windows / macOS / Termux / 无 systemd）：插件功能都在，但「自动重启 / 自更新 / 酒馆升级」
 * 这三件需要 install.sh + 服务管理器，做不到。统一在这里判定，接口和面板据此置灰。
 */
const CAN_MANAGE_SERVICES = !IS_DOCKER && process.platform === 'linux' && fs.existsSync('/etc/systemd/system');
// Termux 没有 systemd，但后端更新本身只要 git + install.mjs + 能在本机重启酒馆就能做。
// 酒馆本体升级 / 整体服务控制仍只给有 systemd / supervisord 的部署。
const IS_TERMUX = process.platform === 'android' || /com\.termux\/files\/usr/.test(String(process.env.PREFIX || ''));
const CAN_SELF_UPDATE = !IS_DOCKER && (CAN_MANAGE_SERVICES || IS_TERMUX);
// 跨平台：Windows 上通常叫 python，Linux/Termux 上是 python3。
// install.mjs 会把自己的探测结果写进插件桩的 TT_PYTHON，这里的兜底只负责常见情况。
const PY = process.env.TT_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
let pythonReadyCache = null;
/**
 * 图像类功能（头像缩图 / 背景压缩 / 预模糊）都依赖 Python + Pillow。
 * 官方 Docker 镜像默认没有 Python，如果不探测，/status 会先报「头像优化可用」，
 * 点进去才在 /avatar/check 里失败——前端体验像后端坏了。这里只缓存一次探测结果。
 */
function pythonAndPillowReady() {
    if (pythonReadyCache !== null) return pythonReadyCache;
    try {
        pythonReadyCache = spawnSync(PY, ['-c', 'import PIL'], {
            timeout: 5000, windowsHide: true, stdio: 'ignore',
        }).status === 0;
    } catch {
        pythonReadyCache = false;
    }
    return pythonReadyCache;
}
const SHRINK = process.env.TT_SHRINK || path.join(ROOT, 'services', 'bg-shrink.py');
/** 预模糊服务（Python），原路径 /blur/*；这里把它变成插件路由，直连 8000 的人也能用。 */
const BLUR_BASE = process.env.TT_BLUR_BASE || 'http://127.0.0.1:8932/blur';
/** 维护 API（Python），原路径 /status /auto /dedupe。 */
const MAINT_BASE = (process.env.TT_MAINTENANCE_BASE
    || (process.env.TT_MAINTENANCE_URL || 'http://127.0.0.1:8931/status').replace(/\/status\/?$/, ''));

const TIMEOUT_MS = 5 * 60 * 1000;

// 聊天备份清理
const USER_DIR = process.env.TT_USER || 'default-user';
const BACKUP_DIR = process.env.TT_BACKUP_DIR || path.join(ST_ROOT, 'data', USER_DIR, 'backups');

/**
 * 背景压缩脚本的目录：与 install.mjs 生成的 services.sh 同口径。
 * systemd / supervisord 会把这些变量注入主进程；手动模式（Windows / macOS / Termux）只有
 * services.sh 里给辅助服务设了它们，主进程得在这里按实际安装位置兜底，不能落到线上默认路径。
 */
function bgShrinkEnv() {
    const env = { ...process.env };
    env.TT_BG_DIR ||= path.join(ST_ROOT, 'data', USER_DIR, 'backgrounds');
    env.TT_BG_BACKUP ||= path.join(ROOT, 'backup', 'backgrounds-original');
    env.TT_BG_LOCK ||= path.join(ROOT, 'cache', 'bg-shrink.lock');
    env.TT_BG_SKIP ||= path.join(ROOT, 'state', 'bg-shrink-skip.json');
    return env;
}

/**
 * 聊天文件是**酒馆的**，服务端只读不写（单一写入者）。
 * 后台生成期间，代理把结果缓存在 gen-capture（落盘、7 天）；
 * 任意设备回到这个聊天时，由前端用酒馆自己的收尾流程（cleanUpMessage → saveReply → 事件 → 保存）写回。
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

function runScript(args) {
    return new Promise((resolve) => {
        let out = '';
        const child = spawn(PY, [SHRINK, ...args], { cwd: ROOT, env: bgShrinkEnv() });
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

/**
 * 所有更新（后端自更新 / 酒馆本体升级）开始前的撤离：
 *   把已经物化进酒馆源码的补丁全部还原成原版，并停掉我们自己的辅助服务。
 * 和补丁总开关的「封存（park）」不同：这里不写 parked.json——更新还要靠当前进程推进接口；
 * 更新成功重启后，前端会调用 /patches/unpark 把辅助服务起回来，再按当前开关重新对账。
 * 撤不干净（有外部改动 / 找不到备份）就 ok:false 中止更新，不能带着半截源码去升级。
 */
function withdrawPatchesForUpdate() {
    try {
        const originalsDir = fs.existsSync(path.join(ROOT, 'upstream')) ? path.join(ROOT, 'upstream') : '';
        const before = materialize.status(ROOT, ST_ROOT, { originalsDir });
        const summary = { patched: 0, original: 0, modified: 0, unmanaged: 0, missing: 0 };
        for (const file of before.files || []) summary[file.state] = (summary[file.state] || 0) + 1;
        const dirty = summary.patched + summary.modified + summary.unmanaged;
        let report = null;
        let restored = [];
        if (dirty) {
            report = materialize.revertAll(ROOT, ST_ROOT, {
                dryRun: false,
                allowExternal: true,
                onlyUpstreamOriginal: true,
                originalsDir,
            });
            if (!report.ok) {
                const first = (report.errors || [])[0];
                return {
                    ok: false, withdrawn: false, reason: 'withdraw-failed',
                    hint: `更新前自动还原源码失败，已中止更新${first?.target ? `（${first.target}：${first.reason || '未知'}）` : ''}`,
                    report, summary,
                };
            }
            restored = report.restored || [];
        }
        // 头像前端脚本块是插件启动时注入的（不在 materialize journal 里）。不摘掉的话
        // public/index.html 仍是「有本地改动」，git checkout 升级会被拒绝。升级重启后
        // avatar 模块的 installFrontendScript() 会自动重新注入。
        let avatarRemoved = false;
        try { avatarRemoved = removeFrontendScript(); } catch { /* 没有注入块也算干净 */ }
        const stopServices = summary.patched > 0 && CAN_MANAGE_SERVICES;
        const services = stopServices ? controlAuxServices('stop') : [];
        return {
            ok: true, withdrawn: summary.patched > 0 || avatarRemoved, restored,
            summary, services, report, avatarRemoved,
        };
    } catch (error) {
        return {
            ok: false, withdrawn: false, reason: 'withdraw-failed',
            hint: `更新前自动还原源码失败：${String(error?.message || error)}`,
        };
    }
}

export async function init(router) {
    // ── 封存态：用户点了「关闭」之后，除了显式的「开机」请求，一律不响应。
    // 前端在关闭时已经把「已安装」关掉了，所以正常情况下这里根本收不到请求；
    // 这个闸门是防止别的客户端/浏览器再来吵醒它。
    router.use((req, res, next) => {
        if (!isParked()) return next();
        if (req.method === 'POST' && req.path === '/patches/unpark') return next();
        // 封存（补丁总开关关闭）后也要能一键卸载后端，否则会被闸门挡成 404。
        if (req.method === 'POST' && req.path === '/uninstall') return next();
        if (req.method === 'POST' && req.path === '/uninstall/preflight') return next();
        return res.status(404).json({ ok: false, parked: true, version: VERSION });
    });

    // 多人安全：多用户模式下只有管理员账户能用 tavern-tools。单用户 / 无账户模式里
    // request.user.profile 是 DEFAULT_USER（admin: true），照常可用；普通多人账户直接 403。
    // 这个后端固定操作默认用户目录、还能改酒馆源码 / 起终端，不适合给普通酒馆用户。
    router.use((req, res, next) => {
        if (req.user?.profile?.admin === true) return next();
        return res.status(403).json({
            ok: false,
            reason: 'admin-only',
            hint: '小优化集后端只对管理员账户开放',
        });
    });

    // ── 控制面：一次探测拿到所有能力 → routes/status.mjs ─────
    registerStatus(router, {
        version: VERSION, pluginId: info.id, stRoot: ST_ROOT, userDir: USER_DIR, root: ROOT, here: HERE,
        backupDir: BACKUP_DIR, keep: KEEP_BACKUPS, canManageServices: CAN_MANAGE_SERVICES, canSelfUpdate: CAN_SELF_UPDATE,
        shrink: SHRINK, runScript, probeLocal, dirMB, settingsFingerprint, docker: IS_DOCKER,
        pythonReady: pythonAndPillowReady,
    });
    // ── 角色卡头像优化：原独立 tavern-avatar 插件，现已并入主插件 ──────────
    registerAvatar(router, {
        version: VERSION, stRoot: ST_ROOT, userDir: USER_DIR, root: ROOT,
        python: process.env.TT_PYTHON || '',
    });
    // ── 背景压缩 → routes/bg-shrink.mjs ─────────────────────
    registerBgShrink(router, { version: VERSION, runScript });

    // ── 聊天备份清理 → routes/backups.mjs ───────────────────
    registerBackups(router, { version: VERSION, backupDir: BACKUP_DIR, keep: KEEP_BACKUPS, minAgeMs: MIN_AGE_MS, scanBackups, planPrune, applyPrune });

    // ── 扩展体积清理 → routes/extensions.mjs ─────────────────
    registerExtensions(router, { version: VERSION, stRoot: ST_ROOT, userDir: USER_DIR, listExtensions, scanExtension, cleanExtension });

    // ── 健康检查 / 环境检测 → routes/health.mjs ──────────────
    registerHealth(router, { version: VERSION, pluginId: info.id, docker: IS_DOCKER });
    // ── 设置跨会话复用 → routes/settings-cache.mjs ──────────
    registerSettingsCache(router, { version: VERSION, stRoot: ST_ROOT, here: HERE, settingsFingerprint });

    // ── 后端自更新 → routes/self-update.mjs ─────────────────
    registerSelfUpdate(router, {
        version: VERSION, root: ROOT, stRoot: ST_ROOT, userDir: USER_DIR,
        canManageServices: CAN_MANAGE_SERVICES, canSelfUpdate: CAN_SELF_UPDATE, checkUpdate, applyUpdate,
        maybeRestart: (requested) => maybeRestart(requested, { stRoot: ST_ROOT, root: ROOT, manual: IS_TERMUX }),
        withdrawForUpdate: withdrawPatchesForUpdate,
        docker: IS_DOCKER,
    });

    // ── 酒馆本体：检查版本 / 升级 ─────────────────────────────
    // 为什么不直接 git pull：不少机器是按 tag 下载的（detached HEAD，而且 fetch refspec 被锁成那一个 tag），
    // 根本没有上游可拉。升级必须显式抓取目标 ref —— 统一交给 install.sh --upgrade-tavern 做。
    const SEMVER_RE = /^\d+\.\d+\.\d+$/;
    let tavernTagsCache = { at: 0, tags: [] };
    let tavernUpgradeBusy = false;
    let uninstallBusy = false;
    const upgradeStateFile = () => path.join(ROOT, 'state', 'tavern-upgrade.json');
    const upgradeProgressFile = () => path.join(ROOT, 'state', 'tavern-upgrade-progress.json');
    /** install.sh --upgrade-tavern 和自己撤离写同一个进度文件；前端轮询这里显示「到哪一步了」。 */
    const TAVERN_UPGRADE_STEPS = [
        ['withdraw', '自动撤离（还原源码、停辅助服务）'],
        ['resolve', '确认要升级的版本'],
        ['fetch', '抓取官方版本'],
        ['checkout', '检出目标版本'],
        ['deps', '安装依赖'],
        ['rematerialize', '按新版兼容性重新物化补丁'],
        ['restart', '重启酒馆'],
        ['done', '升级流程完成'],
    ];
    const setTavernUpgradeProgress = (step) => {
        try {
            fs.writeFileSync(upgradeProgressFile(), JSON.stringify({ step, at: Date.now() }), 'utf8');
        } catch { /* 进度写不出来不影响升级 */ }
    };
    /** 只读本地 git 信息；异步跑，别再让 spawnSync 卡住整个酒馆进程。 */
    const tavernCurrent = async () => {
        const [head, tag, commit] = await Promise.all([
            gitOut(['rev-parse', '--abbrev-ref', 'HEAD'], 5000),
            gitOut(['describe', '--tags', '--exact-match'], 5000),
            gitOut(['rev-parse', '--short', 'HEAD'], 5000),
        ]);
        const version = String(safeFs.readJson(path.join(ST_ROOT, 'package.json'), {})?.version || '');
        const headOut = head.ok ? String(head.out).trim() : '';
        const tagOut = tag.ok ? String(tag.out).trim() : '';
        const commitOut = commit.ok ? String(commit.out).trim() : '';
        return {
            version,
            branch: headOut,
            detached: headOut === 'HEAD',
            tag: tagOut,
            commit: commitOut,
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

    // 酒馆本体升级需要 ST_ROOT 是 git checkout（有 .git，origin 能拉到官方 tag / 分支）；
    // 有服务管理器的 Linux 也一样要查：zip 解压 / 手动拷贝的目录以前会显示「可用」，
    // 点下去先把物化补丁还原了、再在 git fetch 处失败。Termux 手动模式由 worker 执行。
    const tavernIsGitCheckout = () => fs.existsSync(path.join(ST_ROOT, '.git'));
    const tavernUpdateAllowed = () => !IS_DOCKER
        && (CAN_MANAGE_SERVICES || IS_TERMUX)
        && tavernIsGitCheckout();
    const tavernUpdateUnavailableReason = () => {
        if (IS_DOCKER) return DOCKER_UPDATE_HINT;
        if (!tavernIsGitCheckout()) {
            return '酒馆目录不是 git checkout（没有 .git）：酒馆本体升级只支持从官方 git 仓库拉取或按 tag 拉取的酒馆；zip 解压 / 手动拷贝的请按官方方式升级';
        }
        return IS_TERMUX
            ? 'Termux 手动模式：酒馆需要是 git checkout 才能升级'
            : '手动安装模式：酒馆本体请按官方方式升级（升级后手动重启）';
    };

    // 升级脚本的细粒度进度（还原 / 抓取 / 检出 / 依赖 / 重新物化 / 重启）。
    // 只读状态文件：升级中旧进程也能回；重启空档请求失败时前端会忽略并继续等。
    router.get('/update/tavern/progress', (_req, res) => {
        const raw = safeFs.readJson(upgradeProgressFile(), null) || {};
        const step = typeof raw.step === 'string' ? raw.step : '';
        const index = TAVERN_UPGRADE_STEPS.findIndex(([id]) => id === step);
        res.json({
            ok: true,
            busy: tavernUpgradeBusy,
            step,
            label: index >= 0 ? TAVERN_UPGRADE_STEPS[index][1] : '',
            index: index >= 0 ? index + 1 : 0,
            total: TAVERN_UPGRADE_STEPS.length,
            at: Number(raw.at) || 0,
            version: VERSION,
        });
    });

    router.get('/update/tavern', async (_req, res) => {
        if (!tavernUpdateAllowed()) {
            return res.status(409).json({
                ok: false,
                reason: tavernUpdateUnavailableReason(),
                version: VERSION,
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
        const cacheStale = Boolean(cached) && Date.now() - cached.at >= ttl;
        if (cached && cacheStale) {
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
            // 缓存过期时本次只能先回旧值（ls-remote 最长 15 秒），但后台已经在刷新：
            // 告诉前端「还在刷新」，让它稍后自动再查，不必用户反复点「重新检查」。
            tagsRefreshing: Boolean(tavernTagsInflight) || cacheStale,
            busy: tavernUpgradeBusy,
            lastUpgrade: safeFs.readJson(upgradeStateFile(), null),
            log: path.join('state', 'tavern-upgrade.log'),
        });
    });

    router.post('/update/tavern', async (req, res) => {
        if (!tavernUpdateAllowed()) {
            return res.status(409).json({
                ok: false,
                reason: tavernUpdateUnavailableReason(),
                version: VERSION,
            });
        }
        const kind = String(req.body?.kind || 'tag');
        let ref = String(req.body?.ref || '');
        const dryRun = req.body?.dryRun === true;
        if (!['tag', 'branch'].includes(kind)) return res.status(400).json({ ok: false, reason: 'bad-kind' });
        const repo = findRepo(ROOT);
        const manualUpdate = !CAN_MANAGE_SERVICES;
        const worker = path.join(HERE, 'tavern-upgrade-worker.mjs');
        let installSh = '';
        if (manualUpdate) {
            if (!repo?.dir || !fs.existsSync(worker)) return res.status(409).json({ ok: false, reason: 'no-upgrade-worker' });
        } else {
            installSh = repo?.dir ? path.join(repo.dir, 'install.sh') : '';
            if (!installSh || !fs.existsSync(installSh)) return res.status(409).json({ ok: false, reason: 'no-install-script' });
        }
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

        // 更新前撤离：自动把已经物化进酒馆源码的补丁还原成原版，并停掉辅助服务。
        // 失败就不碰更新；成功才继续 spawn 升级脚本（install.sh 里还会再走一次幂等的 --patches off）。
        setTavernUpgradeProgress('withdraw');
        const withdraw = withdrawPatchesForUpdate();
        if (!withdraw.ok) {
            return res.status(409).json({
                ok: false, reason: 'withdraw-failed', hint: withdraw.hint, withdraw, version: VERSION,
            });
        }
        setTavernUpgradeProgress('resolve');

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
            const child = spawn(...(manualUpdate
                ? [process.execPath, [worker, '--root', ROOT, '--st', ST_ROOT, '--user', USER_DIR, '--kind', kind, '--ref', ref]]
                : ['bash', [installSh, '--upgrade-tavern', '--yes', kind === 'tag' ? '--tag' : '--branch', ref]]), {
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
                const existing = safeFs.readJson(upgradeStateFile(), {}) || {};
                try {
                    safeFs.writeFileSync(upgradeStateFile(), JSON.stringify({
                        ...upgradeBase, ...existing, finishedAt: Date.now(), code, signal, ok: code === 0,
                    }), { backup: false, label: 'tavern-upgrade-done' });
                } catch { /* 记不下来也不影响升级 */ }
                if (manualUpdate && code === 0) {
                    setTimeout(() => {
                        maybeRestart(true, { stRoot: ST_ROOT, root: ROOT, manual: IS_TERMUX })
                            .then((result) => console.log('[tt-upgrade] restart:', JSON.stringify(result)))
                            .catch(() => {});
                    }, 900);
                }
            });
            child.unref();
        } catch (error) {
            tavernUpgradeBusy = false;
            if (typeof out === 'number') {
                try { fs.closeSync(out); } catch { /* ignore */ }
            }
            return res.status(500).json({ ok: false, reason: 'spawn-failed', detail: String(error?.message || error) });
        }
        res.json({
            ok: true, restarting: true, kind, ref, from: current, withdraw,
            version: VERSION, log: path.join('state', 'tavern-upgrade.log'),
        });
    });

    /**
     * 一键卸载后端（面板顶部的小优化集用）。
     * 真正的清理交给已经维护的安装器：先还原物化补丁 → 停辅助服务 → 还原头像插件改动 → 删插件桩/目录；
     * `purge:true` 时再清空安装目录。前端小美化集（data/default-user/extensions）不在这里，不会被碰。
     * 成功响应发出去之后才重启酒馆（Termux 手动重启 / systemd 由 restartTavern 处理；Windows 让用户重启）。
     */
    // 只读预检：让面板先列出“将还原哪些、将保留哪些文件”，用户确认后才真卸载。
    // 新接口独立于旧 /uninstall；旧后端不认识它只会 404，不会因为带 dryRun 就误卸载。
    router.post('/uninstall/preflight', async (req, res) => {
        try {
            const sync = await refreshControlRepo(ROOT);
            if (!sync.ok) {
                return res.status(409).json({
                    ok: false, preflight: true, reason: sync.reason, hint: sync.hint, controlSync: sync, version: VERSION,
                });
            }
            const tool = path.join(sync.repo, 'services', 'plugins', 'tavern-tools', 'materialize.mjs');
            if (!fs.existsSync(tool)) return res.status(409).json({ ok: false, preflight: true, reason: 'no-control-engine', controlSync: sync, version: VERSION });
            const args = ['--patches', 'off', '--dry-run', '--allow-external', '--root', ROOT, '--st', ST_ROOT];
            const originalsDir = path.join(sync.repo, 'upstream');
            if (fs.existsSync(originalsDir)) args.push('--originals-dir', originalsDir);
            const result = await new Promise((resolve) => {
                let stdout = ''; let stderr = '';
                const child = spawn(process.execPath, [tool, ...args], { cwd: sync.repo, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
                child.stdout.on('data', (chunk) => { stdout += String(chunk); });
                child.stderr.on('data', (chunk) => { stderr += String(chunk); });
                child.on('error', (error) => resolve({ code: -1, stdout, stderr: `${stderr}\n${error.message}` }));
                child.on('close', (code) => resolve({ code, stdout, stderr }));
            });
            let report;
            try { report = JSON.parse(result.stdout); } catch { report = null; }
            if (!report) return res.status(500).json({ ok: false, preflight: true, reason: 'preflight-failed', output: (result.stdout + result.stderr).slice(-1200), controlSync: sync, version: VERSION });
            const installer = sync.repo ? path.join(sync.repo, CAN_MANAGE_SERVICES ? 'install.sh' : 'install.mjs') : '';
            const installerReady = Boolean(installer) && fs.existsSync(installer);
            const ok = report.ok === true && installerReady;
            res.status(ok ? 200 : 409).json({
                ...report, ok, preflight: true, installerReady, controlSync: sync, version: VERSION,
            });
        } catch (error) {
            res.status(500).json({ ok: false, preflight: true, reason: String(error?.message || error), version: VERSION });
        }
    });

    router.post('/uninstall', async (req, res) => {
        if (uninstallBusy) return res.status(409).json({ ok: false, reason: 'already-running' });
        // 先尝试取最新控制脚本；离线则沿用本地最新那份，不阻塞卸载。
        const sync = await refreshControlRepo(ROOT);
        if (!sync.ok) return res.status(409).json({ ok: false, reason: sync.reason, hint: sync.hint, controlSync: sync });
        const repoDir = sync.repo;
        if (!repoDir) return res.status(409).json({ ok: false, reason: 'no-installer-repo', hint: '找不到 stmd-server 源码目录；可以在终端手动卸载' });
        const installer = path.join(repoDir, CAN_MANAGE_SERVICES ? 'install.sh' : 'install.mjs');
        if (!fs.existsSync(installer)) return res.status(409).json({ ok: false, reason: 'no-uninstaller' });
        const purge = req.body?.purge !== false;
        const args = CAN_MANAGE_SERVICES
            ? [installer, '--uninstall', ...(purge ? ['--purge'] : []), '--st', ST_ROOT, '--user', USER_DIR]
            : [installer, '--uninstall', ...(purge ? ['--purge'] : []), '--st', ST_ROOT, '--user', USER_DIR, '--root', ROOT];

        uninstallBusy = true;
        const result = await new Promise((resolve) => {
            let out = '';
            let child;
            try {
                child = spawn(CAN_MANAGE_SERVICES ? 'bash' : process.execPath, args, {
                    cwd: repoDir, env: process.env, stdio: ['ignore', 'pipe', 'pipe'],
                });
            } catch (error) {
                resolve({ code: -1, out: String(error?.message || error) });
                return;
            }
            const collect = (chunk) => { out = `${out}${String(chunk)}`.slice(-4000); };
            child.stdout?.on('data', collect);
            child.stderr?.on('data', collect);
            child.on('error', (error) => resolve({ code: -1, out: `${out}\n${error?.message || error}`.slice(-4000) }));
            child.on('close', (code) => resolve({ code, out }));
        });
        uninstallBusy = false;
        if (result.code !== 0) {
            console.error('[tt-uninstall] failed:', result.out.slice(-2000));
            return res.status(500).json({ ok: false, reason: 'uninstall-failed', output: result.out.slice(-2000) });
        }
        // Termux 手动重启 / 系统级 systemd 可以由插件自己拉起来；Windows 没有自动重启通道。
        const restarting = CAN_SELF_UPDATE;
        res.json({
            ok: true, uninstalled: true, restarting, purged: purge,
            controlSync: { updated: sync.updated, offline: sync.offline, localVersion: sync.localVersion, remoteVersion: sync.remoteVersion },
            version: VERSION,
        });
        if (restarting) {
            setTimeout(() => {
                maybeRestart(true, { stRoot: ST_ROOT, root: ROOT, manual: IS_TERMUX })
                    .then((outcome) => console.log('[tt-uninstall] restart:', JSON.stringify(outcome)))
                    .catch(() => {});
            }, 900);
        }
    });

    // ── 后端终端（面板里的小黑框）：持久管道会话，交互命令可逐行应答 ─────────
    // 这不是酒馆自己的 console stdin（那个无法从外部安全注入）；是同一机器、同一账号、cwd=ST_ROOT 的独立 shell。
    // 普通管道会话（不是 PTY）：Y/n、行式输入 / REPL 可用；vim/nano 等全屏 TUI 不行。
    // 接口仍在酒馆登录态 + CSRF + 管理员闸门后面。
    const TERMINAL_MAX_OUTPUT = 200_000;
    const TERMINAL_INPUT_MAX = 20_000;
    const TERMINAL_IDLE_MS = 30 * 60 * 1000;
    const terminalProfile = () => {
        const windows = process.platform === 'win32';
        let shell;
        if (windows) {
            shell = 'powershell.exe';
        } else if (IS_TERMUX) {
            // 通过 run-as / adb 起的 Termux 进程，$SHELL 可能是 /system/bin/sh（mksh）。
            // 会话要用 bash 的 --noprofile --norc，所以 Termux 固定优先用 $PREFIX/bin/bash。
            const termuxBash = path.join(process.env.PREFIX || '/data/data/com.termux/files/usr', 'bin', 'bash');
            shell = fs.existsSync(termuxBash) ? termuxBash : (process.env.SHELL || 'bash');
        } else {
            shell = process.env.SHELL || '/bin/bash';
        }
        const platform = windows ? 'windows' : (IS_TERMUX ? 'termux' : 'linux');
        const label = windows ? 'Windows · PowerShell' : `${IS_TERMUX ? 'Termux' : 'Linux'} · ${path.basename(shell)}`;
        return { platform, label, prompt: windows ? 'PS>' : '$', shell, cwd: ST_ROOT };
    };
    /** 只保留一个后端终端会话（管理员闸门内）；输入行、输出缓冲、退出状态都在这里。 */
    let terminalSession = null;

    const terminalAppend = (session, chunk) => {
        const text = typeof chunk === 'string' ? chunk : String(chunk ?? '');
        if (!text) return;
        session.buffer += text;
        session.lastActivityAt = Date.now();
        if (session.buffer.length > TERMINAL_MAX_OUTPUT) {
            const drop = session.buffer.length - TERMINAL_MAX_OUTPUT;
            session.buffer = session.buffer.slice(drop);
            session.baseOffset += drop;
            session.truncated = true;
        }
    };
    const terminalTotal = (session) => session.baseOffset + session.buffer.length;
    const terminalPayload = (session) => ({
        ok: true, exists: Boolean(session), sessionId: session?.id || null, running: Boolean(session?.running),
        shell: session?.label, platform: session?.platform, cwd: ST_ROOT,
        exitCode: session?.exitCode ?? null, signal: session?.signal || null,
        startedAt: session?.startedAt || null, endedAt: session?.endedAt || null,
    });
    const stopTerminalSession = (session) => {
        if (!session?.child?.pid) return;
        try {
            if (process.platform === 'win32') {
                spawn('taskkill', ['/pid', String(session.child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
            } else {
                try { process.kill(-session.child.pid, 'SIGTERM'); }
                catch { try { session.child.kill('SIGTERM'); } catch { /* 已退出 */ } }
            }
        } catch { /* 已退出 */ }
    };
    /** 30 分钟没有输入/输出就回收 shell（闲置定时回收，不依赖前端轮询）。 */
    const reapIdleTerminalSession = () => {
        const session = terminalSession;
        if (!session || !session.running) return false;
        if (Date.now() - (session.lastActivityAt || 0) <= TERMINAL_IDLE_MS) return false;
        terminalSession = null;
        stopTerminalSession(session);
        return true;
    };
    const startTerminalSession = () => {
        reapIdleTerminalSession();
        if (terminalSession?.running) return terminalSession;
        const profile = terminalProfile();
        const windows = profile.platform === 'windows';
        // bash 从 pipe 顺序读命令；PowerShell 的 "-Command -" 也是一行一行读、变量和 cd 会保留。
        // WIN 的 stdin echo 要自己补；Linux bash 非交互读 stdin 不会 echo。
        // 只有真的是 bash 才加 --noprofile --norc（Termux 的 /system/bin/sh 是 mksh，不认这个参数）。
        const isBash = /^bash(\.exe)?$/i.test(path.basename(profile.shell));
        const args = windows ? ['-NoLogo', '-NoProfile', '-Command', '-'] : (isBash ? ['--noprofile', '--norc'] : []);
        const child = spawn(profile.shell, args, {
            cwd: ST_ROOT,
            env: { ...process.env, SHELL: profile.shell, TT_ST: ST_ROOT, TT_ROOT: ROOT },
            detached: !windows,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        const session = {
            id: randomUUID(), child, ...profile,
            buffer: '', baseOffset: 0, running: true, exitCode: null, signal: null,
            startedAt: Date.now(), lastActivityAt: Date.now(), endedAt: null, truncated: false,
        };
        terminalSession = session;
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk) => terminalAppend(session, chunk));
        child.stderr.on('data', (chunk) => terminalAppend(session, chunk));
        child.stdin.on('error', () => { /* 子进程刚退出时写入会 EPIPE；由 exit 事件收尾 */ });
        child.on('error', (error) => {
            terminalAppend(session, `\n[会话启动失败：${String(error?.message || error)}]\n`);
            session.running = false;
            session.endedAt = Date.now();
        });
        child.on('exit', (code, signal) => {
            if (terminalSession !== session) return;
            session.running = false;
            session.exitCode = code;
            session.signal = signal;
            session.endedAt = Date.now();
            terminalAppend(session, `\n[会话结束${code !== null && code !== undefined ? ` · 退出码 ${code}` : ''}${signal ? ` · ${signal}` : ''}]\n`);
        });
        if (windows) {
            // 只设置编码，不出现在用户回显里；随后用户的每条命令都按 UTF-8 往同一会话走。
            try { child.stdin.write("[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding\n"); } catch { /* exit 事件会收尾 */ }
        }
        return session;
    };
    // 故意不在酒馆退出时 kill 会话进程组：`supervisorctl restart` 可能正在这个会话里执行，
    // 清理进程组会把它一起杀掉，导致 supervisor 把 ST 停了却来不及启动新进程（实测会 STOPPED）。
    // 酒馆退出后 stdin 管道关闭，空闲 shell 会自己 EOF 退出；挂起的前台命令可由用户点「重开会话」结束。

    router.get('/terminal/info', (req, res) => {
        res.json({
            ok: true, available: true, admin: req.user?.profile?.admin === true,
            ...terminalProfile(), interactive: true, mode: 'pipe-session',
        });
    });
    /** 开始会话；已有运行中的会话时直接复用（页面刷新后能接着用同一会话和已有输出）。 */
    router.post('/terminal/session/start', (_req, res) => {
        try {
            const session = startTerminalSession();
            res.json({ ...terminalPayload(session), offset: terminalTotal(session), baseOffset: session.baseOffset, truncated: session.truncated, text: session.buffer });
        } catch (error) {
            res.status(500).json({ ok: false, reason: 'session-start-failed', detail: String(error?.message || error) });
        }
    });
    /** 原样把一行（或多行）文本写给会话的 stdin；空发送 = 一个回车。 */
    router.post('/terminal/input', (req, res) => {
        reapIdleTerminalSession();
        const session = terminalSession;
        if (!session || !session.running) return res.status(409).json({ ok: false, reason: 'no-session', hint: '会话已结束，重新发送命令即可开启新会话' });
        if (req.body?.sessionId !== session.id) return res.status(409).json({ ok: false, reason: 'stale-session', hint: '会话已切换，请刷新会话' });
        let raw = String(req.body?.data ?? '');
        if (raw.length > TERMINAL_INPUT_MAX) return res.status(413).json({ ok: false, reason: 'input-too-long' });
        if (raw.includes('\0')) return res.status(400).json({ ok: false, reason: 'nul-input' });
        raw = raw.replace(/\r\n?/g, '\n');
        if (raw === '') terminalAppend(session, '\n');
        else terminalAppend(session, `\n${session.prompt || '$'} ${raw.replace(/\n$/, '')}\n`);
        const data = raw.endsWith('\n') ? raw : `${raw}\n`;
        try {
            session.child.stdin.write(data);
        } catch (error) {
            return res.status(500).json({ ok: false, reason: 'write-failed', detail: String(error?.message || error) });
        }
        res.json({ ...terminalPayload(session), offset: terminalTotal(session), baseOffset: session.baseOffset });
    });
    /** 轮询增量输出：since 是上次拿到的 offset；缓冲被截断或 since 不合法时 reset=true 并给全量。 */
    router.get('/terminal/session', (req, res) => {
        res.set('Cache-Control', 'no-store');
        reapIdleTerminalSession();
        const session = terminalSession;
        if (!session) return res.json({ ok: true, exists: false, running: false });
        const rawSince = Number(req.query?.since);
        const since = Number.isFinite(rawSince) && rawSince >= 0 ? Math.floor(rawSince) : 0;
        const total = terminalTotal(session);
        let reset = false;
        let text = '';
        if (since < session.baseOffset || since > total) {
            reset = true;
            text = session.buffer;
        } else {
            text = session.buffer.slice(since - session.baseOffset);
        }
        res.json({ ...terminalPayload(session), text, offset: total, baseOffset: session.baseOffset, reset, truncated: session.truncated });
    });
    /** 结束当前会话并清掉（下次发送会重新 start）。 */
    router.post('/terminal/session/stop', (_req, res) => {
        const session = terminalSession;
        terminalSession = null;
        if (session) stopTerminalSession(session);
        res.json({ ok: true, stopped: Boolean(session) });
    });

    // ── 实时后端：转播酒馆控制台（开始.bat 那个黑框）的最近输出 ────────
    // 云上读 supervisor 的 stdout/stderr 日志文件 tail；Termux 读 TT_ST_LOG；
    // Windows 的 开始.bat 不写日志文件，退回 tavern-tools 加载后的内存捕获。
    // 只读、不启动子进程、不轮询；点「刷新最新」才重新读。整个路由在管理员闸门后面。
    router.get('/log', (req, res) => {
        try {
            res.set('Cache-Control', 'no-store');
            res.json(readBackendLog({ lines: Number(req.query?.lines) || 300 }));
        } catch (error) {
            res.status(500).json({ ok: false, reason: 'log-read-failed', detail: String(error?.message || error) });
        }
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
    // 写开关之前先留原文。物化预检失败（典型是外部修改待确认）时没有写源码，
    // 必须把“已启用/已停用”的开关也回滚，否则面板会把没写成功的补丁误报为已应用。
    const patchStatePath = () => path.join(ROOT, 'state', 'patches.json');
    const snapshotPatchState = () => {
        try { return fs.existsSync(patchStatePath()) ? fs.readFileSync(patchStatePath(), 'utf8') : null; } catch { return null; }
    };
    const rollbackSwitchIfNoWrite = (before, report, dryRun) => {
        if (dryRun || !report || report.ok || report.changed?.length || report.restored?.length) return;
        try {
            if (before === null) fs.rmSync(patchStatePath(), { force: true });
            else fs.writeFileSync(patchStatePath(), before, 'utf8');
        } catch { /* 开关回滚失败时保留物化报告；下一次操作会按实际状态重试 */ }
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
        if (!isValidPatchId(id)) return res.status(400).json({ ok: false, reason: 'bad-id' });
        const enabled = req.body?.enabled !== false;
        runtimePatches.setEnabled(id, enabled);
        res.json({ ok: true, id, enabled, needsRestart: isServerTarget(id), version: VERSION });
    });

    // ── 酒馆 Logo + 启动画面自定义（配合 patches/logo 的文本补丁）────
    // 图片写到 ST 的 public/img/（静态公开，登录页未登录也能取到）。
    // 现用的 logo.png / loader.css 一律不碰：关闭 logo 补丁后 HTML/JS 指回原版，官方 Logo 就回来了。
    const stImageDir = () => path.join(ST_ROOT, 'public', 'img');
    const customLogoFile = () => path.join(stImageDir(), 'stmd-logo.png');
    const customGearFile = () => path.join(stImageDir(), 'stmd-gear.png');
    const splashManifestFile = () => path.join(stImageDir(), 'stmd-splash.json');
    const splashConfigScriptFile = () => path.join(stImageDir(), 'stmd-splash-config.js');
    const officialLogoFile = () => path.join(stImageDir(), 'logo.png');
    const splashSettingsFile = () => path.join(ROOT, 'state', 'splash-custom.json');

    /** 看文件头就知道图片格式与像素尺寸（不依赖 sharp / file-type）。 */
    const inspectImage = (buffer) => {
        if (!buffer || buffer.length < 16) return null;
        if (buffer.length >= 24 && buffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
            return { mime: 'image/png', width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
        }
        const gifHead = buffer.subarray(0, 6).toString('ascii');
        if (gifHead === 'GIF87a' || gifHead === 'GIF89a') {
            return { mime: 'image/gif', width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
        }
        if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
            && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
            return { mime: 'image/webp', width: 0, height: 0 };
        }
        if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
            return { mime: 'image/jpeg', width: 0, height: 0 };
        }
        return null;
    };
    /** dataURL → Buffer / 图片信息。GIF、WebP 可以带多帧；PNG / GIF 额外检查像素尺寸。 */
    const parseImageDataUrl = (dataUrl) => {
        const raw = String(dataUrl || '');
        if (raw.length > 24 * 1024 * 1024) return { error: 'image-too-large', status: 413 };
        const match = /^data:image\/(?:png|jpe?g|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/.exec(raw);
        if (!match) return { error: 'need-image-data-url', status: 400 };
        const buffer = Buffer.from(match[1].replace(/\s+/g, ''), 'base64');
        if (buffer.length < 16 || buffer.length > 16 * 1024 * 1024) return { error: 'image-too-large', status: 413 };
        const info = inspectImage(buffer);
        if (!info) return { error: 'not-an-image', status: 400 };
        if ((info.mime === 'image/png' || info.mime === 'image/gif')
            && (info.width < 16 || info.height < 16 || info.width > 4096 || info.height > 4096)) {
            return { error: 'bad-dimensions', status: 400, width: info.width, height: info.height };
        }
        return { buffer, info };
    };
    // 启动画面三项（logo / gear / text）的偏移（px）与缩放（%）。数字夹到合理范围，坏了也只当默认 0/100。
    const SPLASH_LAYOUT_KEYS = ['logo', 'gear', 'text'];
    const clampSplashNumber = (value, min, max, fallback) => {
        const number = Number(value);
        return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
    };
    const normalizeSplashLayout = (raw) => {
        const out = {};
        for (const key of SPLASH_LAYOUT_KEYS) {
            const src = raw && typeof raw[key] === 'object' ? raw[key] : {};
            out[key] = {
                x: Math.round(clampSplashNumber(src.x, -500, 500, 0)),
                y: Math.round(clampSplashNumber(src.y, -500, 500, 0)),
                scale: Math.round(clampSplashNumber(src.scale, 10, 400, 100)),
            };
        }
        return out;
    };
    const normalizeSplashSymbol = (value) => Array.from(String(value ?? '').replace(/[\r\n]+/g, ' ').trim()).slice(0, 12).join('');
    const readSplashState = () => {
        try {
            const raw = JSON.parse(fs.readFileSync(splashSettingsFile(), 'utf8') || '{}') || {};
            return {
                text: String(raw.text || '').slice(0, 120),
                gearSpin: raw.gearSpin !== false,
                gearSymbol: normalizeSplashSymbol(raw.gearSymbol),
                logoSymbol: normalizeSplashSymbol(raw.logoSymbol),
                layout: normalizeSplashLayout(raw.layout),
            };
        } catch {
            return { text: '', gearSpin: true, gearSymbol: '', logoSymbol: '', layout: normalizeSplashLayout(null) };
        }
    };
    const writeFileAtomic = (file, content) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
        try {
            fs.writeFileSync(tmp, content);
            fs.renameSync(tmp, file);
        } finally {
            try { fs.rmSync(tmp, { force: true }); } catch { /* 已 rename */ }
        }
    };
    const writeSplashState = (state) => writeFileAtomic(splashSettingsFile(), JSON.stringify(state, null, 2));
    const ensureCustomLogoFile = () => {
        try {
            const custom = customLogoFile();
            if (fs.existsSync(custom)) return true;
            if (!fs.existsSync(officialLogoFile())) return false;
            fs.mkdirSync(path.dirname(custom), { recursive: true });
            fs.copyFileSync(officialLogoFile(), custom);
            return true;
        } catch {
            return false;
        }
    };
    const customLogoInfo = () => {
        try {
            const custom = customLogoFile();
            if (!fs.existsSync(custom)) return { available: false, custom: false, url: '/img/stmd-logo.png' };
            const stat = fs.statSync(custom);
            let customFile = false;
            if (fs.existsSync(officialLogoFile())) {
                const sha = (file) => createHash('sha1').update(fs.readFileSync(file)).digest('hex');
                customFile = sha(custom) !== sha(officialLogoFile());
            }
            const mime = (() => { try { return inspectImage(fs.readFileSync(custom))?.mime || ''; } catch { return ''; } })();
            return { available: true, custom: customFile, size: stat.size, updatedAt: Math.round(stat.mtimeMs), url: '/img/stmd-logo.png', mime };
        } catch (error) {
            return { available: false, custom: false, url: '/img/stmd-logo.png', reason: String(error?.message || error) };
        }
    };
    const customGearInfo = () => {
        try {
            const file = customGearFile();
            if (!fs.existsSync(file)) return { available: true, custom: false, url: '' };
            const stat = fs.statSync(file);
            const mime = (() => { try { return inspectImage(fs.readFileSync(file))?.mime || ''; } catch { return ''; } })();
            return {
                available: true, custom: true, size: stat.size, updatedAt: Math.round(stat.mtimeMs),
                url: `/img/stmd-gear.png?t=${Math.round(stat.mtimeMs)}`, mime,
            };
        } catch (error) {
            return { available: false, custom: false, url: '', reason: String(error?.message || error) };
        }
    };
    const splashInfo = () => {
        const state = readSplashState();
        return {
            text: state.text,
            gearSpin: state.gearSpin,
            gear: customGearInfo(),
            gearSymbol: state.gearSymbol,
            logoSymbol: state.logoSymbol,
            layout: state.layout,
        };
    };
    // 给被补丁接进酒馆启动画面的静态 JSON：只含公开的显示配置（文本 / 齿轮图 URL / 是否自转）。
    const writeSplashManifest = () => {
        const state = readSplashState();
        const gear = customGearInfo();
        const manifest = {
            text: state.text || null,
            gear: gear.custom ? gear.url : null,
            gearSpin: state.gearSpin !== false,
            gearSymbol: state.gearSymbol || null,
            logoSymbol: state.logoSymbol || null,
            layout: state.layout,
        };
        writeFileAtomic(splashManifestFile(), JSON.stringify(manifest));
        // 0.8.112：启动画面配置「改了就写死」——生成一份静态 JS，由 index.html 补丁在 script.js 前同步加载。
        // 启动画面补丁直接读 window.__stmdSplashConfig 套用，不再在启动时 fetch；弱网/断网也能显示自定义外观。
        writeFileAtomic(splashConfigScriptFile(),
            `window.__stmdSplashConfig = ${JSON.stringify(manifest).replace(/</g, '\\u003c')};\n`);
    };
    ensureCustomLogoFile();
    try { writeSplashManifest(); } catch { /* 首次启动时目录还没建好，不影响其它功能 */ }
    router.post('/custom-logo', (req, res) => {
        try {
            if (!ensureCustomLogoFile()) return res.status(500).json({ ok: false, reason: 'logo-files-missing' });
            if (req.body?.action === 'reset') {
                fs.copyFileSync(officialLogoFile(), customLogoFile());
                const state = readSplashState();
                if (state.logoSymbol) {
                    state.logoSymbol = '';
                    writeSplashState(state);
                }
                writeSplashManifest();
                return res.json({ ok: true, ...customLogoInfo() });
            }
            const parsed = parseImageDataUrl(req.body?.dataUrl);
            if (parsed.error) return res.status(parsed.status).json({ ok: false, reason: parsed.error, ...(parsed.width ? { width: parsed.width, height: parsed.height } : {}) });
            writeFileAtomic(customLogoFile(), parsed.buffer);
            // 最后选择的模式生效：传了 Logo 图片就清掉符号，别让符号盖住刚上传的图。
            const state = readSplashState();
            if (state.logoSymbol) {
                state.logoSymbol = '';
                writeSplashState(state);
            }
            writeSplashManifest();
            return res.json({ ok: true, ...customLogoInfo() });
        } catch (error) {
            return res.status(500).json({ ok: false, reason: String(error?.message || error) });
        }
    });
    router.post('/custom-gear', (req, res) => {
        try {
            if (req.body?.action === 'reset') {
                fs.rmSync(customGearFile(), { force: true });
                const state = readSplashState();
                if (state.gearSymbol) {
                    state.gearSymbol = '';
                    writeSplashState(state);
                }
                writeSplashManifest();
                return res.json({ ok: true, ...customGearInfo(), splash: splashInfo() });
            }
            const parsed = parseImageDataUrl(req.body?.dataUrl);
            if (parsed.error) return res.status(parsed.status).json({ ok: false, reason: parsed.error, ...(parsed.width ? { width: parsed.width, height: parsed.height } : {}) });
            writeFileAtomic(customGearFile(), parsed.buffer);
            // 传了齿轮图片就清掉符号：最后选择的模式生效。
            const state = readSplashState();
            if (state.gearSymbol) {
                state.gearSymbol = '';
                writeSplashState(state);
            }
            writeSplashManifest();
            return res.json({ ok: true, ...customGearInfo(), splash: splashInfo() });
        } catch (error) {
            return res.status(500).json({ ok: false, reason: String(error?.message || error) });
        }
    });
    router.post('/splash-settings', (req, res) => {
        try {
            const body = req.body || {};
            const state = readSplashState();
            if (Object.hasOwn(body, 'text')) {
                const text = String(body.text ?? '').replace(/\r/g, '').trim();
                if (text.length > 120) return res.status(400).json({ ok: false, reason: 'text-too-long' });
                state.text = text;
            }
            if (Object.hasOwn(body, 'gearSpin')) state.gearSpin = body.gearSpin !== false;
            if (Object.hasOwn(body, 'gearSymbol')) state.gearSymbol = normalizeSplashSymbol(body.gearSymbol);
            if (Object.hasOwn(body, 'logoSymbol')) state.logoSymbol = normalizeSplashSymbol(body.logoSymbol);
            if (Object.hasOwn(body, 'layout')) state.layout = normalizeSplashLayout(body.layout);
            writeSplashState(state);
            writeSplashManifest();
            return res.json({ ok: true, ...splashInfo(), version: VERSION });
        } catch (error) {
            return res.status(500).json({ ok: false, reason: String(error?.message || error) });
        }
    });

    router.get('/patches', (req, res) => {
        const group = typeof req.query?.group === 'string' ? req.query.group : undefined;
        const runtime = runtimeMode();
        const mat = materializedState(req);
        const stVersion = mat.status?.stVersion || '';
        const patches = listPatches(ROOT, ST_ROOT, { group }).map((patch) => {
            // 官方已修复的（如 1.20.0 起角色卡替换 bug）不被开关状态 / 运行模式覆盖。
            if (patch.status === 'official-fixed') return patch;
            // 不在已审计区间内：优先显示「未兼容」，不要让它随着总开关的启用/停用
            // 被改写成 applied / pending（1.20.1 上 25 个性能补丁全是这种情况）。
            if (patch.supported === false) return { ...patch, status: 'unsupported' };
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
            stVersion,
            patches,
            ...(group === 'logo' ? { customLogo: customLogoInfo(), splash: splashInfo() } : {}),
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

    // 更新后端/前端之后，让新进程按当前补丁开关重新对账源码。
    // 与终端向导使用同一个 materialize.mjs：1 是→replaceTargets，3 跳过→skipTargets。
    router.post('/patches/reconcile', (req, res) => {
        try {
            const dryRun = req.body?.dryRun === true;
            const viaProxy = String(req.headers['x-stmd-proxy'] || '') === '1';
            const replaceTargets = Array.isArray(req.body?.replaceExternal) ? req.body.replaceExternal.map(String) : [];
            const skipTargets = Array.isArray(req.body?.skipExternal) ? req.body.skipExternal.map(String) : [];
            const report = materialize.materialize(ROOT, ST_ROOT, { dryRun, viaProxy, replaceTargets, skipTargets });
            res.status(report.ok ? 200 : 409).json({
                ...report, reconcile: true, dryRun,
                needsReload: true, needsRestart: true, version: VERSION,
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
        if (!['perf', 'ios', 'logo'].includes(group)) return res.status(400).json({ ok: false, reason: 'bad-group' });
        // exclude：视觉上已归属其它功能（如后台生成恢复的聊天保存增量补丁）的条目，
        // 不跟随这个组的总开关一起改，避免「启动加速」总开关偷偷把别的功能也关掉。
        const exclude = new Set(Array.isArray(req.body?.exclude) ? req.body.exclude.map(String) : []);
        const list = listPatches(ROOT, ST_ROOT, { group }).filter((patch) => !exclude.has(patch.id));
        if (!list.length) return res.status(409).json({ ok: false, reason: 'no-patches' });
        const switchBefore = snapshotPatchState();
        if (!dryRun) {
            for (const patch of list) materialize.setEnabled(ROOT, patch.id, enabled);
        }
        const viaProxy = String(req.headers['x-stmd-proxy'] || '') === '1';
        const replaceTargets = Array.isArray(req.body?.replaceExternal) ? req.body.replaceExternal.map(String) : [];
        const skipTargets = Array.isArray(req.body?.skipExternal) ? req.body.skipExternal.map(String) : [];
        // 开/关某一组都走「按当前开关对账」：关掉 perf/logo 只会还原该组影响的文件，
        // 不能 revertAll（那会把其它仍启用的物化补丁也一起还原掉）。
        const report = materialize.materialize(ROOT, ST_ROOT, { dryRun, viaProxy, replaceTargets, skipTargets });
        rollbackSwitchIfNoWrite(switchBefore, report, dryRun);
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
                hint: CAN_MANAGE_SERVICES ? undefined
                    : (IS_DOCKER ? `源码已还原；${DOCKER_RESTART_HINT}` : '源码已还原；手动模式不会自动重启，请手动重启酒馆'),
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
            const rematerialize = req.body?.rematerialize === true;
            let report = null;
            if (rematerialize) {
                const viaProxy = String(req.headers['x-stmd-proxy'] || '') === '1';
                const replaceTargets = Array.isArray(req.body?.replaceExternal) ? req.body.replaceExternal.map(String) : [];
                const skipTargets = Array.isArray(req.body?.skipExternal) ? req.body.skipExternal.map(String) : [];
                report = materialize.materialize(ROOT, ST_ROOT, { viaProxy, replaceTargets, skipTargets });
                if (!report.ok) {
                    return res.status(409).json({
                        ...report, ok: false, parked: isParked(), rematerialized: report, version: VERSION,
                    });
                }
            }
            try { fs.rmSync(parkedFile(), { force: true }); } catch { /* ignore */ }
            if (CAN_MANAGE_SERVICES) controlAuxServices('start');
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
            const replaceTargets = Array.isArray(req.body?.replaceExternal) ? req.body.replaceExternal.map(String) : [];
            const skipTargets = Array.isArray(req.body?.skipExternal) ? req.body.skipExternal.map(String) : [];
            const report = mode === 'materialized'
                ? materialize.materialize(ROOT, ST_ROOT, { dryRun, viaProxy, replaceTargets, skipTargets })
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
        if (!isValidPatchId(id)) return res.status(400).json({ ok: false, reason: 'bad-id' });
        if (runtimeMode()) {
            if (!dryRun) runtimePatches.setEnabled(id, true);
            return res.json({ ok: true, id, direction: 'apply', runtime: true, dryRun, needsReload: true, needsRestart: isServerTarget(id), version: VERSION });
        }
        const mat = materializedState(req);
        if (mat.active) {
            const switchBefore = snapshotPatchState();
            if (!dryRun) materialize.setEnabled(ROOT, id, true);
            const viaProxy = String(req.headers['x-stmd-proxy'] || '') === '1';
            const replaceTargets = Array.isArray(req.body?.replaceExternal) ? req.body.replaceExternal.map(String) : [];
            const skipTargets = Array.isArray(req.body?.skipExternal) ? req.body.skipExternal.map(String) : [];
            const report = materialize.materialize(ROOT, ST_ROOT, { dryRun, viaProxy, replaceTargets, skipTargets });
            rollbackSwitchIfNoWrite(switchBefore, report, dryRun);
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
        if (!isValidPatchId(id)) return res.status(400).json({ ok: false, reason: 'bad-id' });
        if (runtimeMode()) {
            if (!dryRun) runtimePatches.setEnabled(id, false);
            return res.json({ ok: true, id, direction: 'revert', runtime: true, dryRun, needsReload: true, needsRestart: isServerTarget(id), version: VERSION });
        }
        const mat = materializedState(req);
        if (mat.active) {
            // 关掉一个补丁 = 还原原版 → 按当前开关全量重放（同一文件上的其它补丁不能丢）
            const switchBefore = snapshotPatchState();
            if (!dryRun) materialize.setEnabled(ROOT, id, false);
            const viaProxy = String(req.headers['x-stmd-proxy'] || '') === '1';
            const replaceTargets = Array.isArray(req.body?.replaceExternal) ? req.body.replaceExternal.map(String) : [];
            const skipTargets = Array.isArray(req.body?.skipExternal) ? req.body.skipExternal.map(String) : [];
            const report = materialize.materialize(ROOT, ST_ROOT, { dryRun, viaProxy, replaceTargets, skipTargets });
            rollbackSwitchIfNoWrite(switchBefore, report, dryRun);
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
        const isTestTarget = target === '/api/plugins/tavern-tools/gen-test';
        let isBackendTarget = false;
        if (target.startsWith('/api/backends/')) {
            try {
                const parsed = new URL(target, 'http://127.0.0.1');
                // WHATWG URL 会先把 %2e%2e 等 dot segment 规范化；检查解码后的路径，挡住 /api/backends/../settings/get。
                const decoded = decodeURIComponent(parsed.pathname);
                const segments = decoded.split('/');
                isBackendTarget = parsed.origin === 'http://127.0.0.1'
                    && decoded.startsWith('/api/backends/')
                    && !decoded.includes('\\')
                    && !segments.includes('..') && !segments.includes('.');
            } catch { /* bad target */ }
        }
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
        const charName = decodeSafe(req.headers['x-tt-char'] || '');
        const apiName = String(req.body?.chat_completion_source || req.body?.api || 'custom');
        const modelName = String(req.body?.model || '');
        // 只登记「哪条捕获属于哪个聊天」，方便前端回来按聊天查（索引落盘，重启不丢）
        if (id && chat) genCapture.setChat(id, chat);
        let meta = null;
        try {
            const rawMeta = req.headers['x-tt-meta'];
            if (rawMeta) meta = JSON.parse(decodeSafe(rawMeta));
        } catch { /* 元数据坏了就当没有：只是不能自动放回原位，内容仍在捕获里 */ }
        const mode = meta && typeof meta.type === 'string' ? meta.type : '';
        console.log('[tt-gen] meta id=' + (id || '(none)') + ' type=' + (mode || '')
            + ' index=' + (Number.isInteger(Number(meta?.index)) ? Number(meta.index) : '-'));
        if (id) genCapture.setMeta(id, { chat, name: charName, api: apiName, model: modelName, mode, meta });
        try {
            genDiagnostics.record({
                kind: 'proxy-start',
                id,
                type: mode || undefined,
                index: Number.isInteger(Number(meta?.index)) ? Number(meta.index) : undefined,
            });
        } catch { /* ignore */ }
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

        const genProxyTimeoutMs = Math.max(100, Number(process.env.TT_GEN_PROXY_TIMEOUT_MS) || 300000);
        let captureFinished = false;
        let httpFallbackUsed = false;
        const finishOnce = (status) => {
            if (captureFinished) return;
            captureFinished = true;
            if (capture) {
                try { finishCapture(capture, status); } catch { /* ignore */ }
            }
            activeCaptures.delete(id);
        };
        const forward = (secure) => {
            const url = new URL(`${secure ? 'https' : 'http'}://127.0.0.1:${port}${target}`);
            // 记录这一跳有没有可能已经把请求送到了酒馆：
            // 纯 http 以 TCP connect 为准；https 要等 TLS 握手完成（secureConnect）——
            // 握手失败时 HTTP 请求还没写出，才能安全退回 http。
            // 超时/已连上/已收到响应后一律不能重发，否则就是重复生成、重复扣费。
            const attempt = { secure, timedOut: false, requestMayHaveReached: false, responseStarted: false };
            const init = {
                method: req.method,
                headers: { ...headers, host: `127.0.0.1:${port}` },
                rejectUnauthorized: false,
                timeout: genProxyTimeoutMs,
                // 不复用连接：Node 19+ 默认 keepAlive 会复用已连上的 socket，
                // 那样 'connect'/'secureConnect' 不会再次触发，无法判断请求是否已发出。
                //
                // 注意：这里 **不能** 用 `agent: false`。酒馆会为了 SSRF 防护把
                // https.globalAgent / http.globalAgent 换成 PrivateRequestAgent；Node 在
                // `agent: false` 时会用 globalAgent 的构造器新建一个**空白名单**实例，
                // 结果连 127.0.0.1:8000 都被拦成「Blocked request to private IP address」
                // （0.8.131 的回归，导致所有生成都退化成无捕获的直连）。显式用 Node 自带
                // Agent（keepAlive:false）既不复用连接，也不经过酒馆的私网过滤代理；
                // 目标固定为本机 127.0.0.1，且 target 已经过 /api/backends/ 白名单校验。
                agent: secure
                    ? new https.Agent({ keepAlive: false, rejectUnauthorized: false })
                    : new http.Agent({ keepAlive: false }),
            };
            const client = secure ? https : http;
            const upstreamReq = client.request(url, init, (upstream) => {
                attempt.responseStarted = true;
                attempt.requestMayHaveReached = true;
                // proxy 自己造出来的错误才打这个头；前端只对它回退原地址。
                // 上游模型/酒馆回的状态码（包括 502）原样交回去，不能重发（重发=重复生成）。
                if (!upstream.statusCode) res.setHeader('x-tt-proxy-error', '1');
                res.status(upstream.statusCode || 502);
                const upstreamType = String(upstream.headers['content-type'] || '');
                // 酒馆的 forwardFetchResponse 不设置 Content-Type：流式响应到这里时头可能是空的，
                // 以前就退回 text/plain，前端因此认不出 SSE、续流包装整个没挂上。请求体 stream:true
                // 且上游 2xx，就按 SSE 对待；非流式（JSON）响应保持原样。
                const upstreamOk = (upstream.statusCode || 500) < 400;
                const streaming = /text\/event-stream/i.test(upstreamType)
                    || (upstreamOk && req.body?.stream === true && !/application\/json|\+json/i.test(upstreamType));
                let contentType = upstreamType || (streaming ? 'text/event-stream; charset=utf-8' : 'text/plain; charset=utf-8');
                if (streaming && /^text\/plain/i.test(contentType)) contentType = 'text/event-stream; charset=utf-8';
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
                    // 客户端断开（切后台/被杀）也照常收完，结果只固化成捕获；
                    // 绝不碰聊天文件——酒馆（浏览器）是聊天文件的唯一写入者。
                    finishOnce('ok');
                });
                upstream.on('error', () => {
                    finishOnce('error');
                    res.end();
                });
            });
            upstreamReq.on('socket', (socket) => {
                // 防御：万一将来改回复用连接，'socket' 事件里已经连上的也视为可能已发出
                const alreadyConnected = socket.connecting === false
                    && (secure ? socket.secureConnecting !== true : true);
                if (alreadyConnected) {
                    attempt.requestMayHaveReached = true;
                    return;
                }
                socket.once(secure ? 'secureConnect' : 'connect', () => { attempt.requestMayHaveReached = true; });
            });
            if (id) genRequests.set(id, upstreamReq);
            upstreamReq.on('close', () => { if (id && genRequests.get(id) === upstreamReq) genRequests.delete(id); });
            // timeout 只 emit 'timeout'，不监听的话 socket 会一直挂着：上游半开（无 FIN/RST）时
            // 请求、SSE 响应、捕获对象全部永远不结束，前端看门狗还会以为「一直在生成」。
            upstreamReq.setTimeout(genProxyTimeoutMs, () => {
                attempt.timedOut = true;
                upstreamReq.timedOut = true;
                finishOnce('error');
                upstreamReq.destroy(new Error('upstream-timeout'));
            });
            upstreamReq.on('error', (error) => {
                const decision = genCapture.decideProxyFailure(attempt);
                try {
                    console.warn('[tt-gen] proxy-error id=' + (id || '?') + ' port=' + port
                        + ' secure=' + (secure ? '1' : '0')
                        + ' code=' + String(error?.code || error?.name || '')
                        + ' msg=' + String(error?.message || error).replace(/\s+/g, ' ').slice(0, 180));
                } catch { /* 日志不能影响代理 */ }
                try {
                    genDiagnostics.record({
                        kind: 'proxy-error',
                        id,
                        httpStatus: 504,
                        errorName: String(error?.code || error?.name || '').slice(0, 48),
                        reason: decision.safeRetry ? 'not-sent' : 'maybe-sent',
                    });
                } catch { /* ignore */ }
                // https 连不上时退回 http（酒馆可能没开 ssl）；只有确认请求还没发出才允许，
                // 超时/已发出过/已收到响应都绝不重试——重放会重复生成。
                if (secure && decision.fallbackToHttp && !httpFallbackUsed && !upstreamReq.__ttStopped) {
                    httpFallbackUsed = true;
                    forward(false);
                    return;
                }
                finishOnce('error');
                if (!res.headersSent) {
                    res.setHeader('x-tt-proxy-error', '1');
                    // 只有确认请求没到达酒馆时才允许前端直连重试一次；其他代理错误不给这个头
                    if (decision.safeRetry) res.setHeader('x-tt-proxy-safe-retry', '1');
                    res.status(504).json({ ok: false, reason: String(error?.message || error) });
                } else res.end();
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
            // 用户主动停掉：错误事件里绝不能再当成「https 首跳失败」去回退重发
            upstreamReq.__ttStopped = true;
            try { upstreamReq.destroy(); stopped = true; } catch { /* ignore */ }
            genRequests.delete(id);
        }
        const capture = id ? activeCaptures.get(id) : null;
        const stopMeta = capture?.entry?.meta || {};
        if (capture) {
            try { finishCapture(capture, 'stopped'); } catch { /* ignore */ }
            activeCaptures.delete(id);
        }
        try {
            genDiagnostics.record({
                kind: 'stop',
                id,
                ok: stopped,
                type: typeof stopMeta.type === 'string' ? stopMeta.type : undefined,
                index: Number.isInteger(Number(stopMeta.index)) ? Number(stopMeta.index) : undefined,
            });
        } catch { /* ignore */ }
        res.json({ ok: true, stopped, id });
    });

    router.get('/generation/get', (req, res) => {
        const id = String(req.query?.id || '');
        const item = id ? genCapture.get(id) : null;
        if (!item) return res.status(404).json({ ok: false, reason: 'not-found' });
        // 只需要「还在不在跑」的调用方（看门狗）走轻量模式：不传正文/思维链。
        if (req.query?.light === '1') {
            return res.json({
                ok: true,
                id: item.id,
                status: item.status,
                startedAt: item.startedAt,
                finishedAt: item.finishedAt,
                bytes: item.bytes,
            });
        }
        // 支持按已接收字符数续读（append-only）：返回全量兼容旧前端 + 本次增量。
        const text = String(item.text || '');
        const reasoning = String(item.reasoning || '');
        const offset = Math.max(0, Math.min(text.length, Number(req.query?.offset) || 0));
        const reasoningOffset = Math.max(0, Math.min(reasoning.length, Number(req.query?.reasoningOffset) || 0));
        res.json({
            ok: true, ...item,
            offset,
            deltaText: text.slice(offset),
            reasoningOffset,
            deltaReasoning: reasoning.slice(reasoningOffset),
        });
    });

    router.get('/generation/latest', (req, res) => {
        const chat = String(req.query?.chat || '');
        const item = chat ? genCapture.latest(chat) : null;
        if (!item) return res.status(404).json({ ok: false, reason: 'not-found' });
        res.json({ ok: true, ...item });
    });

    // 原始 SSE 字节续流（仅内存缓存）：页面还活着但网络断了一下时，前端按已交付字节数
    // 从这里取回剩余原始字节喂回酒馆自己的流式解析器。二进制帧 = 4 字节大端长度 + 原始字节；
    // 长度 0 是保活心跳（不进入酒馆、不推进 offset）。缓存不可用/越界 → 410，前端退回「等结束再写回」。
    router.get('/generation/raw', (req, res) => {
        const id = String(req.query?.id || '');
        const item = id ? genCapture.get(id) : null;
        if (!item) return res.status(404).json({ ok: false, reason: 'not-found' });
        const info = genCapture.rawInfo(id);
        if (!info.available) return res.status(410).json({ ok: false, reason: 'raw-unavailable' });
        const offset = Math.max(0, Math.floor(Number(req.query?.offset) || 0));
        if (offset > info.bytes) return res.status(410).json({ ok: false, reason: 'offset-out-of-range' });
        res.status(200);
        res.setHeader('content-type', 'application/octet-stream');
        res.setHeader('cache-control', 'no-cache, no-transform');
        res.setHeader('x-accel-buffering', 'no');
        try { res.flushHeaders?.(); } catch { /* ignore */ }
        let sent = offset;
        let closed = false;
        let idleSince = Date.now();
        const writeFrame = (payload) => {
            const header = Buffer.alloc(4);
            header.writeUInt32BE(payload.length, 0);
            res.write(Buffer.concat([header, payload]));
        };
        const stop = () => {
            if (closed) return;
            closed = true;
            clearInterval(timer);
        };
        const finish = () => {
            if (closed) return;
            stop();
            try {
                res.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));
                res.end();
            } catch { /* ignore */ }
        };
        const pump = () => {
            if (closed) return;
            const cur = genCapture.get(id);
            const now = genCapture.rawInfo(id);
            if (!cur || !now.available) return stop();
            if (now.bytes > sent) {
                const chunk = genCapture.readRawFrom(id, sent);
                if (chunk && chunk.length) {
                    sent += chunk.length;
                    try { writeFrame(chunk); } catch { return stop(); }
                    idleSince = Date.now();
                }
            }
            if (cur.status !== 'running') {
                const rest = genCapture.readRawFrom(id, sent);
                if (rest && rest.length) {
                    sent += rest.length;
                    try { writeFrame(rest); } catch { /* ignore */ }
                }
                return finish();
            }
            if (Date.now() - idleSince >= 10000) {
                try { writeFrame(Buffer.alloc(0)); } catch { return stop(); }
                idleSince = Date.now();
            }
        };
        const timer = setInterval(pump, 100);
        req.on('close', stop);
        res.on('close', stop);
        pump();
    });

    router.get('/generation/list', (req, res) => {
        res.json({ ok: true, list: genCapture.list(Number(req.query?.limit) || 20) });
    });

    // 前端回到这个聊天时按聊天拉取最近的捕获（含 running / ok / error / stopped 与锚点 meta）。
    // 不做任何磁盘对账：聊天文件由酒馆自己写，前端拿到后用酒馆的收尾流程决定怎么写回。
    router.get('/generation/sync', (req, res) => {
        const chat = String(req.query?.chat || '');
        if (!chat) return res.json({ ok: true, items: [] });
        const entries = genCapture.listByChat(chat);
        // light=1：还在生成的捕获不返回正文/思维链（轮询只管「有没有跑完」，
        // 避免每 2–10 秒把越写越长的全文重复拉一遍）；已结束的照常带全文供写回。
        const light = req.query?.light === '1';
        const items = light
            ? entries.map((entry) => (entry.status === 'running'
                ? { ...entry, text: '', reasoning: '' }
                : entry))
            : entries;
        res.json({ ok: true, items });
    });

    // 前端确认「已写进聊天 / 用户丢弃」后删除捕获；未确认前服务端一直保留（TTL 7 天）。
    router.post('/generation/ack', (req, res) => {
        const id = String(req.body?.id || req.query?.id || '');
        if (!id || !genCapture.isValidId(id)) {
            try { genDiagnostics.record({ kind: 'ack', ok: false, reason: 'bad-id' }); } catch { /* ignore */ }
            return res.status(400).json({ ok: false, reason: 'bad-id' });
        }
        const reason = String(req.body?.reason || '').slice(0, 60);
        const item = genCapture.get(id);
        // 只有明确丢弃 / 无内容 / 过期才允许不看磁盘就删。其余（saved / already-in-chat /
        // backend-committed / backend-formatted …）必须能在聊天文件里找到这条完整回复：
        // 否则前端可能只是内存里有、磁盘没写成功；删掉捕获就真的丢了。
        const skipDiskCheck = ['discarded', 'no-chat', 'expired'].includes(reason)
            || reason.startsWith('empty-') || reason.startsWith('fallback-');
        if (item && !skipDiskCheck) {
            const check = genCommit.captureOnDisk(item);
            if (!check.ok) {
                const detail = check.reason + (check.detail ? ':' + check.detail : '');
                console.log('[tt-gen] ack rejected id=' + id + ' reason=' + (reason || '-') + ' disk=' + detail);
                try {
                    // 白名单没有 detail 字段：errorName 承载磁盘校验失败码，reason 保留 ack 原因
                    genDiagnostics.record({ kind: 'ack', id, ok: false, reason: reason || 'unknown', errorName: detail });
                } catch { /* ignore */ }
                return res.status(409).json({ ok: false, reason: 'not-persisted', detail, id });
            }
        }
        genCommit.cancel(id);
        const removed = genCapture.removeCapture(id);
        console.log('[tt-gen] ack id=' + id + ' reason=' + (reason || '-') + ' removed=' + removed);
        try {
            genDiagnostics.record({ kind: 'ack', id, ok: true, reason: reason || 'unknown' });
        } catch { /* ignore */ }
        res.json({ ok: true, removed, id });
    });

    // 前端恢复诊断事件上报：只收白名单字段（模块内强制），最多 50 条/批；不回显原始 body。
    router.post('/generation/event', (req, res) => {
        let accepted = 0;
        try {
            const body = req.body;
            let incoming = [];
            if (Array.isArray(body?.events)) incoming = body.events;
            else if (Array.isArray(body)) incoming = body;
            else if (body && typeof body === 'object' && Object.keys(body).length) incoming = [body];
            accepted = genDiagnostics.ingest(incoming);
        } catch { accepted = 0; }
        res.json({ ok: true, accepted });
    });

    // 恢复诊断导出：结构化事件 + （指定 chat 时）脱敏捕获摘要；不含正文/聊天标题/请求头。
    router.get('/generation/diagnostics', (req, res) => {
        res.setHeader('cache-control', 'no-store');
        const rawLimit = Number(req.query?.limit);
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(1000, Math.floor(rawLimit)) : 300;
        const chat = String(req.query?.chat || '');
        let captures = [];
        if (chat) {
            try {
                captures = genCapture.listByChat(chat)
                    .map(genDiagnostics.captureSummary)
                    .filter(Boolean);
            } catch { captures = []; }
        }
        res.json({
            ok: true,
            generatedAt: new Date().toISOString(),
            backend: {
                version: VERSION,
                stVersion: runtimePatches?.stVersion?.() || '',
                node: process.version,
                platform: process.platform,
            },
            events: genDiagnostics.list({ limit }),
            captures,
        });
    });

    // 写回认领（租约）：同一捕获同一时刻只让一个客户端 saveReply；写成功用 ack 删除，
    // 放弃写回用 release 释放，客户端崩了等租约到期别的设备可接手。
    router.post('/generation/claim', (req, res) => {
        const id = String(req.body?.id || '');
        const client = String(req.body?.client || '');
        if (!genCapture.isValidId(id) || !genCapture.isValidId(client)) {
            return res.status(400).json({ ok: false, reason: 'bad-id' });
        }
        const result = genCapture.claimCapture(id, client, Number(req.body?.ttlMs) || 60000);
        res.status(result.ok ? 200 : 409).json(result);
    });

    router.post('/generation/release', (req, res) => {
        const id = String(req.body?.id || '');
        const client = String(req.body?.client || '');
        if (!genCapture.isValidId(id) || !genCapture.isValidId(client)) {
            return res.status(400).json({ ok: false, reason: 'bad-id' });
        }
        res.json({ ok: true, id, released: genCapture.releaseClaim(id, client) });
    });

    // ── 卡顿日志（长线）：前端只上报慢事件，服务端按天 JSONL 存储，按功能排名 ──
    // ── 用户头像缩图（省流量；前端把列表里的原图换成它，原图路径不动）────
    // 为什么要服务端转：User Avatars 里是 512×768 的 PNG 原图（单张 240–910 KB，一共 9 MB），
    // 酒馆自己的 persona 缩略图只有 96×144，高分屏上很糊。默认转长边 768 的 WebP q86（保留透明），
    // 与角色卡头像展示图同档（长边 768 / q86）；单张约 10–80 KB。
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
        const width = Math.max(64, Math.min(768, Number(req.query?.w) || 768));
        if (!file || /[\\/]/.test(file) || !/\.png$/i.test(file)) return res.status(400).json({ ok: false, reason: 'bad-file' });
        const src = path.join(AVATAR_DIR, file);
        const base = path.basename(file, path.extname(file));
        const outDir = path.join(THUMB_DIR, String(width));
        const send = (outFile) => {
            res.setHeader('content-type', 'image/webp');
            // 头像文件名不是内容寻址：酒馆改人设头像时用 overwrite_name 覆盖同一个文件，URL 不变。
            // 写 immutable 的话浏览器一年不回源，换了头像后只能清缓存；no-cache 允许缓存，但每次用前
            // 用 ETag / Last-Modified（sendFile 会自动带）向服务器校验，文件一换就拿到新图。
            res.setHeader('cache-control', 'no-cache');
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

    // ── 按需加载（配合「启动瘦身」补丁）→ routes/presets.mjs ──
    registerPresets(router, { version: VERSION, stRoot: ST_ROOT, userDir: USER_DIR });

    // ── 反代解耦 → routes/proxy.mjs ─────────────────────────
    registerProxy(router, { blurBase: BLUR_BASE, maintBase: MAINT_BASE });

    // [tavern-tools] 生成捕获：只在插件代理里做（不再 tee 酒馆源码，也不写聊天文件）
    // 统一写入层：所有落盘走 safeFs（原子写 / 备份 / 回读校验 / 回收站）
    safeFs.configure({ root: ROOT, dryRun: process.env.TT_DRY_RUN === '1' });
    // 0.8.101：旧的 Logo 组只有 3 个补丁；新增的启动画面补丁要继承这一组的开关。
    // 只在 state 里还没有这个新 id 时迁移一次；旧组本来开着就顺手把新补丁物化出来。
    try {
        const stateFile = path.join(ROOT, 'state', 'patches.json');
        if (fs.existsSync(stateFile)) {
            const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) || {};
            const newId = 'st-logo-splash-custom';
            if (typeof state[newId] !== 'boolean') {
                const oldIds = ['st-logo-login', 'st-logo-splash', 'st-logo-welcome'];
                const wasEnabled = oldIds.some((id) => state[id] === true);
                state[newId] = wasEnabled;
                fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
                if (wasEnabled) {
                    const report = materialize.materialize(ROOT, ST_ROOT, {});
                    if (!report.ok) console.warn('[tavern-tools] logo 新补丁自动物化失败:', report.reason || (report.conflicts || []).length);
                }
            }
        }
    } catch (error) {
        console.warn('[tavern-tools] logo 新补丁状态迁移失败:', String(error?.message || error));
    }
    // 0.8.112：启动画面改为「写死的静态配置」（window.__stmdSplashConfig + index.html 同步 <script>）。
    // 新增的 st-logo-splash-config 要继承 Logo 组开关：老用户原来 logo 组开着（任意一个旧 logo 补丁 enabled）
    // 就把新补丁也打开并重新物化；从没开过的保持 defaultEnabled:false，不动源码。
    try {
        const stateFile = path.join(ROOT, 'state', 'patches.json');
        if (fs.existsSync(stateFile)) {
            const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) || {};
            const newId = 'st-logo-splash-config';
            if (typeof state[newId] !== 'boolean') {
                const oldIds = ['st-logo-login', 'st-logo-splash', 'st-logo-splash-custom', 'st-logo-welcome'];
                const wasEnabled = oldIds.some((id) => state[id] === true);
                state[newId] = wasEnabled;
                fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
                if (wasEnabled) {
                    const report = materialize.materialize(ROOT, ST_ROOT, {});
                    if (!report.ok) console.warn('[tavern-tools] logo 配置补丁自动物化失败:', report.reason || (report.conflicts || []).length);
                }
            }
        }
    } catch (error) {
        console.warn('[tavern-tools] logo 配置补丁状态迁移失败:', String(error?.message || error));
    }
    // 0.8.114：新 perf 补丁 persona-avatar-direct-url（getThumbnailUrl 的 persona 分支默认给优化图 URL）。
    // 继承同类的 persona-avatar-lazy 开关：老用户如果那条是关的，新补丁也关；没记录就按默认开。
    // 开启时立刻物化一次，老用户升级后不用等手动 reconcile。
    try {
        const stateFile = path.join(ROOT, 'state', 'patches.json');
        if (fs.existsSync(stateFile)) {
            const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) || {};
            const newId = 'persona-avatar-direct-url';
            if (typeof state[newId] !== 'boolean') {
                const enabled = state['persona-avatar-lazy'] !== false;
                state[newId] = enabled;
                fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
                if (enabled) {
                    const report = materialize.materialize(ROOT, ST_ROOT, {});
                    if (!report.ok) console.warn('[tavern-tools] 人设缩略图直链补丁自动物化失败:', report.reason || (report.conflicts || []).length);
                }
            }
        }
    } catch (error) {
        console.warn('[tavern-tools] 人设缩略图直链补丁状态迁移失败:', String(error?.message || error));
    }
    // 0.8.118：回退 0.8.116/117 的 Safari bust 方案。曾装过 0.8.117 的机器上可能还留着
    // patches/perf/persona-avatar-bust-after-upload 目录或 state 里同 id 的键（降级式同步不删旧文件、
    // 旧 state 也不清；不删的话 0.8.118 的文案表没有这个补丁的 key → 前端 missing message key）。
    try {
        const staleDir = path.join(ROOT, 'patches', 'perf', 'persona-avatar-bust-after-upload');
        if (fs.existsSync(staleDir)) fs.rmSync(staleDir, { recursive: true, force: true });
        const staleStateFile = path.join(ROOT, 'state', 'patches.json');
        if (fs.existsSync(staleStateFile)) {
            const staleState = JSON.parse(fs.readFileSync(staleStateFile, 'utf8')) || {};
            if (Object.prototype.hasOwnProperty.call(staleState, 'persona-avatar-bust-after-upload')) {
                delete staleState['persona-avatar-bust-after-upload'];
                fs.writeFileSync(staleStateFile, JSON.stringify(staleState, null, 2));
            }
        }
    } catch (error) {
        console.warn('[tavern-tools] 清理旧 bust 补丁残留失败:', String(error?.message || error));
    }
    // 0.8.121：撤销未发布的 chat-save-merge 补丁（方案 A 不再让服务端写聊天文件）。
    // 先在云端调用 /patches/revert 还原源码；这里清理降级式同步不会删掉的旧补丁目录/state 键。
    try {
        const staleDir = path.join(ROOT, 'patches', 'perf', 'chat-save-merge');
        if (fs.existsSync(staleDir)) fs.rmSync(staleDir, { recursive: true, force: true });
        const staleStateFile = path.join(ROOT, 'state', 'patches.json');
        if (fs.existsSync(staleStateFile)) {
            const staleState = JSON.parse(fs.readFileSync(staleStateFile, 'utf8')) || {};
            if (Object.prototype.hasOwnProperty.call(staleState, 'chat-save-merge')) {
                delete staleState['chat-save-merge'];
                fs.writeFileSync(staleStateFile, JSON.stringify(staleState, null, 2));
            }
        }
    } catch (error) {
        console.warn('[tavern-tools] 清理旧 chat-save-merge 补丁残留失败:', String(error?.message || error));
    }
    // 回收站只留 7 天：清旧备份、清垃圾时进这里的文件，过期自动消失
    try {
        const pruned = safeFs.pruneTrash();
        if (pruned.removed) console.log('[tt-fs] 清理回收站目录 ' + pruned.removed + ' 个');
    } catch { /* 清不动不影响启动 */ }
    genCapture.configure(path.join(ROOT, 'generations'));
    genCommit.configure({ stRoot: ST_ROOT, userDir: USER_DIR });
    genDiagnostics.configure(path.join(ROOT, 'generations'));
    // 服务重启后，延迟把「已完成但还没提交、也没被前端 ack」的捕获重新排进提交队列；
    // 放在 ready 之后跑，扫描/解析失败不能影响启动，也不改 finishCapture 的实时排程。
    try {
        const resumeTimer = setTimeout(() => {
            try {
                const resumed = genCommit.resumePending();
                if (resumed?.scheduled?.length) {
                    console.log('[tt-gen] commit resume scheduled=' + resumed.scheduled.length);
                }
            } catch (error) {
                console.warn('[tt-gen] commit resume failed: ' + String(error?.message || error));
            }
        }, 500);
        resumeTimer.unref?.();
    } catch { /* ignore */ }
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
    try { exitAvatar(); } catch { /* 头像监听关闭失败不影响退出 */ }
    // 「背景压缩正在跑」的标记现在住在 routes/bg-shrink.mjs 里
    resetBgShrink();
}
