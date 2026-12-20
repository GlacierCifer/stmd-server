/**
 * 后端自更新。
 *
 * 目标：让「更新后端」也变成面板上一下点击，而不是 SSH 进去 git pull。
 *
 * 做法：
 *   1. 找一个 stmd-server 的 git 仓库（安装时写入的 .update.json、或几个常见位置）；
 *   2. 没有就 clone 一份到 /opt/stmd-server（首次自举）；
 *   3. git pull → 跑 install.sh --update --no-nginx --no-config（只更新程序与服务）；
 *   4. 告诉前端「要不要重启酒馆」——插件代码是 ST 进程里加载的，必须重启才生效。
 *
 * 安全：不接收路径参数（仓库位置自己找），有并发锁，整体 5 分钟超时。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const REPO_URL = process.env.TT_REPO_URL || 'https://github.com/GlacierCifer/stmd-server.git';
const TIMEOUT_MS = 5 * 60 * 1000;
const NETWORK_TIMEOUT_MS = 30 * 1000;
const CANDIDATES = ['/opt/stmd-server', '/root/stmd-server', '/srv/stmd-server'];

let busy = false;
let lastRun = null;

function run(cmd, args, cwd, timeoutMs = TIMEOUT_MS) {
    return new Promise((resolve) => {
        let out = '';
        const child = spawn(cmd, args, { cwd });
        const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }, timeoutMs);
        child.stdout.on('data', (chunk) => { out += chunk; });
        child.stderr.on('data', (chunk) => { out += chunk; });
        child.on('error', (error) => { clearTimeout(timer); resolve({ code: -1, out: String(error.message) }); });
        child.on('close', (code) => { clearTimeout(timer); resolve({ code, out }); });
    });
}

function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** 找仓库：环境变量 → 安装时写入的 .update.json → 常见位置。 */
export function findRepo(ROOT) {
    const env = process.env.TT_REPO_DIR;
    if (env && fs.existsSync(path.join(env, 'install.sh'))) return { dir: env, from: 'env' };
    const marker = readJson(path.join(ROOT, '.update.json'));
    if (marker?.repoDir && fs.existsSync(path.join(marker.repoDir, 'install.sh'))) {
        return { dir: marker.repoDir, from: 'marker' };
    }
    // Termux / 手动安装（node install.mjs）默认把仓库 clone 在酒馆目录下的 stmd-server。
    // stmd 插件桩会在进程里设置 TT_ST，所以这里不依赖当前 cwd。
    const stRoot = process.env.TT_ST;
    if (stRoot && fs.existsSync(path.join(stRoot, 'stmd-server', 'install.sh'))) {
        return { dir: path.join(stRoot, 'stmd-server'), from: 'st-root' };
    }
    for (const dir of CANDIDATES) {
        if (fs.existsSync(path.join(dir, 'install.sh'))) return { dir, from: 'candidate' };
    }
    return null;
}

/** 找到现有小美化集前端扩展（仅更新已用 git 克隆的副本；其它安装方式交给扩展管理器）。 */
export function findFrontRepos(stRoot) {
    const out = [];
    const global = path.join(stRoot, 'public', 'scripts', 'extensions', 'third-party', 'ST-Model-Display');
    if (fs.existsSync(path.join(global, '.git'))) out.push(global);
    let entries = [];
    try { entries = fs.readdirSync(path.join(stRoot, 'data'), { withFileTypes: true }); } catch { /* 没 data 也正常 */ }
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(stRoot, 'data', entry.name, 'extensions', 'ST-Model-Display');
        if (fs.existsSync(path.join(dir, '.git'))) out.push(dir);
    }
    return out;
}

const CONTROL_SYNC_TTL = 15_000;
const CONTROL_SYNC_TIMEOUT = 30_000;
const controlSyncCache = new Map();

/**
 * 更新/卸载前先确保控制脚本来自最新提交：
 *   - 本地干净且落后 → 快进到 origin 的最新提交，再用新脚本；
 *   - 已经最新 → 直接用；
 *   - 离线/超时 → 返回 ok:true+offline:true，调用方继续用现有本地脚本；
 *   - 有未提交改动/分叉 → ok:false，不覆盖、不执行被改过的“控制脚本”。
 * 比较的是 Git 提交，VERSION 只用于展示——文档/小修复也可能没升版本号。
 */
export async function refreshControlRepo(ROOT, { force = false, timeoutMs = CONTROL_SYNC_TIMEOUT } = {}) {
    const repo = findRepo(ROOT);
    if (!repo?.dir) return { ok: false, reason: 'no-repo', hint: '找不到 stmd-server 源码目录，无法使用最新安装器' };
    const key = path.resolve(repo.dir);
    const hit = controlSyncCache.get(key);
    if (!force && hit && Date.now() - hit.at < CONTROL_SYNC_TTL) return hit.result;

    const result = {
        ok: true, repo: repo.dir, from: repo.from, updated: false, offline: false,
        localVersion: repoVersion(repo.dir), remoteVersion: '', localHead: '', remoteHead: '',
    };
    const remember = () => { controlSyncCache.set(key, { at: Date.now(), result: { ...result } }); return result; };
    try {
        const porcelain = await run('git', ['status', '--porcelain', '--untracked-files=no'], repo.dir, 5000);
        if (porcelain.code !== 0) {
            Object.assign(result, { ok: false, reason: 'repo-check-failed', detail: porcelain.out.slice(-300) });
            return remember();
        }
        if (porcelain.out.trim()) {
            Object.assign(result, { ok: false, reason: 'repo-dirty', hint: 'stmd-server 有未提交改动；不会覆盖，也不会执行被改过的更新/卸载脚本' });
            return remember();
        }

        const upstream = await run('git', ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], repo.dir, 5000);
        if (upstream.code !== 0 || !upstream.out.trim()) {
            Object.assign(result, { ok: false, reason: 'no-upstream', hint: '当前分支没有关联远端，无法确认最新脚本' });
            return remember();
        }
        const up = upstream.out.trim();
        const localHead = await run('git', ['rev-parse', 'HEAD'], repo.dir, 5000);
        result.localHead = localHead.out.trim();
        const fetched = await run('git', ['fetch', '--quiet'], repo.dir, timeoutMs);
        if (fetched.code !== 0) {
            Object.assign(result, { ok: true, offline: true, updated: false, reason: 'fetch-failed', detail: fetched.out.slice(-300) });
            return remember();
        }
        const remote = await run('git', ['rev-parse', up], repo.dir, 5000);
        result.remoteHead = remote.out.trim();
        const remoteVer = await run('git', ['show', `${up}:VERSION`], repo.dir, 5000);
        if (remoteVer.code === 0) result.remoteVersion = remoteVer.out.trim();
        const counts = await run('git', ['rev-list', '--left-right', '--count', `HEAD...${up}`], repo.dir, 5000);
        const [aheadRaw, behindRaw] = counts.out.trim().split(/\s+/);
        const ahead = Number(aheadRaw || 0);
        const behind = Number(behindRaw || 0);
        if (counts.code !== 0 || !Number.isFinite(ahead) || !Number.isFinite(behind)) {
            Object.assign(result, { ok: false, reason: 'compare-failed', detail: counts.out.slice(-300) });
            return remember();
        }
        if (ahead > 0) {
            Object.assign(result, { ok: false, reason: ahead && behind ? 'repo-diverged' : 'repo-ahead', hint: '本地仓库有分叉或未推送的提交，不会自动覆盖；请先人工处理' });
            return remember();
        }
        if (behind > 0) {
            const pulled = await run('git', ['pull', '--ff-only', '--quiet'], repo.dir, timeoutMs);
            if (pulled.code !== 0) {
                Object.assign(result, { ok: true, offline: true, updated: false, reason: 'pull-failed', detail: pulled.out.slice(-300) });
                return remember();
            }
            result.updated = true;
            result.localVersion = repoVersion(repo.dir);
            result.localHead = result.remoteHead;
        }
        return remember();
    } catch (error) {
        Object.assign(result, { ok: true, offline: true, updated: false, reason: 'sync-failed', detail: String(error?.message || error) });
        return remember();
    }
}

/** 仓库里的 VERSION（不动工作区，直接读 HEAD）。 */
function repoVersion(dir) {
    try {
        const file = path.join(dir, 'VERSION');
        return fs.readFileSync(file, 'utf8').trim();
    } catch {
        return null;
    }
}

/** 找出「怎么重启酒馆」：先 supervisord，再 systemd，都没有就返回 null。 */
async function detectRestart() {
    const sup = await run('supervisorctl', ['status'], '/', 15_000);
    if (sup.code === 0 && sup.out.trim()) {
        const lines = sup.out.split('\n').filter((line) => line.trim());
        const hits = lines
            .map((line) => line.split(/\s+/)[0])
            .filter((name) => /st|tavern|silly/i.test(name));
        if (hits.length === 1) return { manager: 'supervisor', target: hits[0] };
    }
    const units = await run('systemctl', ['list-units', '--type=service', '--no-legend'], '/', 15_000);
    if (units.code === 0) {
        const hits = units.out.split('\n')
            .map((line) => line.trim().split(/\s+/)[0])
            .filter((name) => /sillytavern|tavern/i.test(name));
        if (hits.length === 1) return { manager: 'systemd', target: hits[0] };
    }
    return null;
}

/** 重启酒馆：调用方要先把 HTTP 响应发出去，再调它（否则请求会被自己杀死）。 */
export async function restartTavern(options = {}) {
    const target = await detectRestart();
    if (!target) return respawnManually(options);
    const args = target.manager === 'supervisor'
        ? ['restart', target.target]
        : ['restart', target.target];
    const cmd = target.manager === 'supervisor' ? 'supervisorctl' : 'systemctl';
    const result = await run(cmd, args, '/', 60_000);
    return { ok: result.code === 0, manager: target.manager, target: target.target, output: result.out.slice(-500) };
}

/**
 * Termux 没有 systemd / supervisor。先起一个 detached 的小助手，等当前进程退出后，
 * 用同一个 Node 在酒馆目录重新 `node server.js`，并把 pid 写回调用方的 PID 文件。
 * 请求已经先发出去了（路由里 setTimeout 900ms 才调这里），助手再等 1.5s，留足 flush 时间。
 */
const RESPAWN_HELPER = [
    "const { spawn } = require('node:child_process');",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const parent = Number(process.argv[1]);",
    "const cwd = process.argv[2];",
    "const log = process.argv[3];",
    "const pidFile = process.argv[4] || '';",
    "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));",
    "(async () => {",
    "  await sleep(1500);",
    "  try { process.kill(parent, 'SIGTERM'); } catch {}",
    "  for (let i = 0; i < 200; i++) {",
    "    try { process.kill(parent, 0); } catch { break; }",
    "    await sleep(100);",
    "  }",
    "  try { process.kill(parent, 'SIGKILL'); } catch {}",
    "  await sleep(150);",
    "  try { fs.mkdirSync(path.dirname(log), { recursive: true }); } catch {}",
    "  const out = fs.openSync(log, 'a');",
    "  const child = spawn(process.execPath, ['server.js'], { cwd, env: process.env, detached: true, stdio: ['ignore', out, out] });",
    "  child.unref();",
    "  if (child.pid && pidFile) { try { fs.writeFileSync(pidFile, String(child.pid)); } catch {} }",
    "  try { fs.closeSync(out); } catch {}",
    "  process.exit(0);",
    "})().catch(() => process.exit(1));",
].join('\n');

function respawnManually(options) {
    if (!options.manual) return { ok: false, reason: 'no-manager', hint: '没识别出酒馆由谁管理，请手动重启' };
    const stRoot = options.stRoot || process.env.TT_ST;
    if (!stRoot || !fs.existsSync(path.join(stRoot, 'server.js'))) {
        return { ok: false, reason: 'no-manager', hint: '没识别出酒馆由谁管理，请手动重启' };
    }
    const logFile = process.env.TT_ST_LOG || path.join(options.root || path.dirname(stRoot), 'logs', 'st-restart.log');
    const pidFile = process.env.TT_ST_PIDFILE || '';
    try {
        const helper = spawn(process.execPath, ['-e', RESPAWN_HELPER, String(process.pid), stRoot, logFile, pidFile], {
            cwd: stRoot, env: process.env, detached: true, stdio: 'ignore',
        });
        helper.unref();
        return { ok: true, manager: 'self-respawn', target: String(process.pid), pid: helper.pid };
    } catch (error) {
        return { ok: false, reason: 'respawn-failed', hint: String(error?.message || error) };
    }
}

/** 只比较数字版本号；远端比本地新才算有更新（目录里有未提交改动不影响版本比较）。 */
function versionIsNewer(remote, local) {
    if (!remote || !local) return false;
    const a = String(remote).split('.').map((n) => parseInt(n, 10) || 0);
    const b = String(local).split('.').map((n) => parseInt(n, 10) || 0);
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i += 1) {
        const x = a[i] || 0;
        const y = b[i] || 0;
        if (x !== y) return x > y;
    }
    return false;
}

function manifestVersion(dir) {
    try {
        const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
        return manifest && typeof manifest.version === 'string' ? manifest.version : '';
    } catch {
        return '';
    }
}

/** 从远端 CHANGELOG 里取出版本比本地新的条目（标题 + 正文），只用于更新说明。 */
function changesSince(changelog, localVersion) {
    const out = [];
    for (const part of String(changelog || '').split(/^##\s+/m).slice(1)) {
        const lineEnd = part.indexOf('\n');
        const heading = (lineEnd < 0 ? part : part.slice(0, lineEnd)).trim();
        const version = (heading.match(/^v?(\d+(?:\.\d+)+)/) || [])[1] || '';
        if (!version || !versionIsNewer(version, localVersion)) continue;
        const body = (lineEnd < 0 ? '' : part.slice(lineEnd + 1)).trim();
        if (body) out.push({ version, title: heading, body });
    }
    return out;
}

/**
 * 小美化集前端也是 git 安装时，比较它工作区 manifest 的版本与远端默认分支。
 * 不用 `HEAD..origin/main` 的提交差：本地文件可能直接更新过但没 commit，
 * 这时“版本号还有没有新”才符合面板上显示的当前版本。读不到远端就返回 ok:false，不据此弹更新。
 */
async function checkFrontends(stRoot) {
    if (!stRoot) return [];
    const out = [];
    for (const dir of findFrontRepos(stRoot)) {
        const info = { dir, localVersion: manifestVersion(dir), remoteVersion: '', needsUpdate: false, changes: [] };
        const fetched = await run('git', ['fetch', '--quiet', 'origin'], dir, 60_000);
        if (fetched.code !== 0) {
            Object.assign(info, { ok: false, reason: 'fetch-failed', detail: fetched.out.slice(-300) });
            out.push(info);
            continue;
        }
        let remoteRef = 'origin/main';
        const sym = await run('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], dir, 5000);
        if (sym.code === 0 && sym.out.trim()) remoteRef = sym.out.trim();
        const shown = await run('git', ['show', `${remoteRef}:manifest.json`], dir, 15_000);
        let remoteVersion = '';
        try { remoteVersion = String(JSON.parse(shown.out).version || ''); } catch { /* not JSON */ }
        if (shown.code !== 0 || !remoteVersion) {
            Object.assign(info, { ok: false, reason: 'remote-manifest-unreadable', detail: shown.out.slice(-300) });
            out.push(info);
            continue;
        }
        info.ok = true;
        info.remoteVersion = remoteVersion;
        info.needsUpdate = versionIsNewer(remoteVersion, info.localVersion);
        if (info.needsUpdate) {
            const log = await run('git', ['show', `${remoteRef}:CHANGELOG.md`], dir, 15_000);
            if (log.code === 0) info.changes = changesSince(log.out, info.localVersion);
        }
        out.push(info);
    }
    return out;
}

export async function checkUpdate(ROOT, ST_ROOT = process.env.TT_ST || '') {
    const local = (() => { try { return fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim(); } catch { return null; } })();
    const frontends = await checkFrontends(ST_ROOT);
    const frontNeedsUpdate = frontends.some((item) => item.needsUpdate);
    const repo = findRepo(ROOT);
    if (!repo) {
        return {
            ok: true, local, repo: null, needsBootstrap: true,
            hint: '还没有 stmd-server 的 git 仓库；点「立即更新」会自动克隆到 /opt/stmd-server',
            frontends, frontNeedsUpdate,
        };
    }
    const fetch = await run('git', ['fetch', '--quiet', 'origin'], repo.dir, 60_000);
    if (fetch.code !== 0) {
        return { ok: false, reason: 'fetch-failed', local, repo: repo.dir, output: fetch.out.slice(-800), frontends, frontNeedsUpdate };
    }
    const remoteHead = await run('git', ['rev-parse', '--short', 'HEAD'], repo.dir, 15_000);
    const remoteBranchHead = await run('git', ['rev-parse', '--short', 'origin/main'], repo.dir, 15_000);
    const behind = await run('git', ['rev-list', '--count', 'HEAD..origin/main'], repo.dir, 15_000);
    const remoteVersion = await run('git', ['show', 'origin/main:VERSION'], repo.dir, 15_000);
    const needsUpdate = Number(behind.out.trim() || 0) > 0;
    let changes = [];
    if (needsUpdate) {
        const remoteLog = await run('git', ['show', 'origin/main:CHANGELOG.md'], repo.dir, 15_000);
        if (remoteLog.code === 0) changes = changesSince(remoteLog.out, local || '');
    }
    return {
        ok: true,
        local,
        repo: repo.dir,
        repoFrom: repo.from,
        repoVersion: repoVersion(repo.dir),
        remoteVersion: remoteVersion.code === 0 ? remoteVersion.out.trim() : '',
        head: remoteHead.out.trim(),
        originHead: remoteBranchHead.out.trim(),
        behindCommits: Number(behind.out.trim() || 0),
        needsUpdate,
        changes,
        frontends,
        frontNeedsUpdate,
    };
}

export async function applyUpdate(ROOT, ST_ROOT, USER_DIR = 'default-user', { dryRun = true, manual = false } = {}) {
    if (busy) return { ok: false, reason: 'busy' };
    // 参数守卫：早期版本漏传 ST_ROOT 时，dryRun 会静默变 true（点了等于没更新），这里直接报错
    if (typeof ST_ROOT !== 'string' || !ST_ROOT) {
        return { ok: false, reason: 'st-root-missing', hint: '调用方没传酒馆目录' };
    }
    busy = true;
    try {
        let repo = findRepo(ROOT);
        let bootstrapped = false;
        const steps = [];

        // 首次自举：克隆到 /opt/stmd-server
        if (!repo) {
            if (dryRun) return { ok: true, dryRun, steps: [{ action: 'clone', detail: `会 git clone ${REPO_URL} → /opt/stmd-server` }] };
            if (!fs.existsSync('/opt')) return { ok: false, reason: 'no-opt', hint: '这台机器没有 /opt；请手动 clone 仓库后重试' };
            const clone = await run('git', ['clone', '--depth', '1', REPO_URL, '/opt/stmd-server'], '/opt', TIMEOUT_MS);
            if (clone.code !== 0) return { ok: false, reason: 'clone-failed', output: clone.out.slice(-1200) };
            steps.push({ action: 'clone', ok: true, detail: '已克隆到 /opt/stmd-server' });
            repo = { dir: '/opt/stmd-server', from: 'bootstrap' };
            bootstrapped = true;
        }

        const before = readJson(path.join(ROOT, '.update.json'))?.version || repoVersion(ROOT) || null;
        // 预览必须在 git pull **之前**返回：pull 会真的改工作区（「点预览把安装目录改了」）。
        // 想知道落后几个提交，面板会先调 /update/check（只 fetch，不动工作区）。
        if (dryRun) {
            return {
                ok: true,
                dryRun,
                steps: [
                    { action: 'pull', detail: `会 git pull --ff-only（${repo.dir}）` },
                    manual
                        ? { action: 'install', detail: '会跑 node install.mjs（手动模式；只更新程序与插件）' }
                        : { action: 'install', detail: '会跑 install.sh --update --no-nginx --no-config' },
                    { action: 'frontend', detail: findFrontRepos(ST_ROOT).length
                        ? `会更新 ${findFrontRepos(ST_ROOT).length} 份小美化集前端扩展（git pull --ff-only）`
                        : '没找到 git 安装的小美化集前端；前端请在酒馆扩展管理器里更新' },
                ],
            };
        }
        const pull = await run('git', ['pull', '--ff-only', '--quiet'], repo.dir, NETWORK_TIMEOUT_MS);
        steps.push({ action: 'pull', ok: pull.code === 0, detail: pull.code === 0 ? 'git pull 完成' : pull.out.slice(-800) });
        if (pull.code !== 0) {
            return { ok: false, reason: 'pull-failed', steps, hint: '仓库有本地改动或分叉，需要手动处理' };
        }

        // 只更新程序与服务：不动 nginx、不动酒馆配置
        // --st / --user 必须显式传：否则 install.sh 的 --update 分支里这两个变量是空的，
        // 会报 "--st 需要路径" 并让整个更新失败（0.7.3 之前的真实 bug）。
        let install;
        if (manual) {
            const installMjs = path.join(repo.dir, 'install.mjs');
            if (!fs.existsSync(installMjs)) {
                return { ok: false, reason: 'no-install-script', steps, hint: '仓库里没有 install.mjs（手动安装器）' };
            }
            install = await run(process.execPath, [
                installMjs, '--st', ST_ROOT, '--user', USER_DIR, '--root', ROOT,
            ], repo.dir, TIMEOUT_MS);
        } else {
            install = await run('bash', [
                path.join(repo.dir, 'install.sh'),
                '--update', '--no-nginx', '--no-config',
                '--st', ST_ROOT, '--user', USER_DIR,
            ], repo.dir, TIMEOUT_MS);
        }
        steps.push({ action: 'install', ok: install.code === 0, detail: install.out.slice(-1500) });

        // 前端扩展若也是 git 克隆，一起快进更新；不是 git 的副本不碰，交给酒馆扩展管理器。
        const fronts = findFrontRepos(ST_ROOT);
        let frontFailures = 0;
        for (const dir of fronts) {
            const fp = await run('git', ['pull', '--ff-only', '--quiet'], dir, NETWORK_TIMEOUT_MS);
            if (fp.code !== 0) frontFailures += 1;
            steps.push({
                action: 'frontend', ok: fp.code === 0, target: dir,
                detail: fp.code === 0 ? '小美化集前端已快进更新' : fp.out.slice(-800),
            });
        }
        const after = repoVersion(ROOT);
        lastRun = { at: Date.now(), ok: install.code === 0, before, after, bootstrapped };
        return {
            ok: install.code === 0,
            dryRun: false,
            before,
            after,
            bootstrapped,
            needsRestart: true,
            frontends: { found: fronts.length, failed: frontFailures },
            steps,
            hint: '程序与服务已更新；插件代码在酒馆进程里，需要重启酒馆才生效',
        };
    } finally {
        busy = false;
    }
}

/** 更新后是否顺手重启酒馆（面板传 restart:true 才会做）。
 *  注意：重启会杀掉当前进程，所以调用方必须先把响应发出去。
 */
export async function maybeRestart(requested, options = {}) {
    if (!requested) return { ok: false, skipped: true };
    return restartTavern(options);
}
