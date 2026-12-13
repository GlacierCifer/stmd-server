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
    for (const dir of CANDIDATES) {
        if (fs.existsSync(path.join(dir, 'install.sh'))) return { dir, from: 'candidate' };
    }
    return null;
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
export async function restartTavern() {
    const target = await detectRestart();
    if (!target) return { ok: false, reason: 'no-manager', hint: '没识别出酒馆由谁管理，请手动重启' };
    const args = target.manager === 'supervisor'
        ? ['restart', target.target]
        : ['restart', target.target];
    const cmd = target.manager === 'supervisor' ? 'supervisorctl' : 'systemctl';
    const result = await run(cmd, args, '/', 60_000);
    return { ok: result.code === 0, manager: target.manager, target: target.target, output: result.out.slice(-500) };
}

export async function checkUpdate(ROOT) {
    const local = (() => { try { return fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim(); } catch { return null; } })();
    const repo = findRepo(ROOT);
    if (!repo) {
        return {
            ok: true, local, repo: null, needsBootstrap: true,
            hint: '还没有 stmd-server 的 git 仓库；点「立即更新」会自动克隆到 /opt/stmd-server',
        };
    }
    const fetch = await run('git', ['fetch', '--quiet', 'origin'], repo.dir, 60_000);
    if (fetch.code !== 0) {
        return { ok: false, reason: 'fetch-failed', local, repo: repo.dir, output: fetch.out.slice(-800) };
    }
    const remoteHead = await run('git', ['rev-parse', '--short', 'HEAD'], repo.dir, 15_000);
    const remoteBranchHead = await run('git', ['rev-parse', '--short', 'origin/main'], repo.dir, 15_000);
    const behind = await run('git', ['rev-list', '--count', 'HEAD..origin/main'], repo.dir, 15_000);
    return {
        ok: true,
        local,
        repo: repo.dir,
        repoFrom: repo.from,
        repoVersion: repoVersion(repo.dir),
        head: remoteHead.out.trim(),
        originHead: remoteBranchHead.out.trim(),
        behindCommits: Number(behind.out.trim() || 0),
        needsUpdate: Number(behind.out.trim() || 0) > 0,
    };
}

export async function applyUpdate(ROOT, ST_ROOT, USER_DIR = 'default-user', { dryRun = true } = {}) {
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
                    { action: 'install', detail: '会跑 install.sh --update --no-nginx --no-config' },
                ],
            };
        }
        const pull = await run('git', ['pull', '--ff-only', '--quiet'], repo.dir, TIMEOUT_MS);
        steps.push({ action: 'pull', ok: pull.code === 0, detail: pull.code === 0 ? 'git pull 完成' : pull.out.slice(-800) });
        if (pull.code !== 0) {
            return { ok: false, reason: 'pull-failed', steps, hint: '仓库有本地改动或分叉，需要手动处理' };
        }

        // 只更新程序与服务：不动 nginx、不动酒馆配置
        // --st / --user 必须显式传：否则 install.sh 的 --update 分支里这两个变量是空的，
        // 会报 "--st 需要路径" 并让整个更新失败（0.7.3 之前的真实 bug）。
        const install = await run('bash', [
            path.join(repo.dir, 'install.sh'),
            '--update', '--no-nginx', '--no-config',
            '--st', ST_ROOT, '--user', USER_DIR,
        ], repo.dir, TIMEOUT_MS);
        steps.push({ action: 'install', ok: install.code === 0, detail: install.out.slice(-1500) });

        const after = repoVersion(ROOT);
        lastRun = { at: Date.now(), ok: install.code === 0, before, after, bootstrapped };
        return {
            ok: install.code === 0,
            dryRun: false,
            before,
            after,
            bootstrapped,
            needsRestart: true,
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
export async function maybeRestart(requested) {
    if (!requested) return { ok: false, skipped: true };
    return restartTavern();
}
