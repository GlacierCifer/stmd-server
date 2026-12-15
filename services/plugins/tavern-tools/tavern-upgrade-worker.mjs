/**
 * Termux 手动模式的酒馆本体升级 worker（由 POST /update/tavern 以 detached 方式启动）。
 *
 * 与 install.sh --upgrade-tavern 的差别：
 *   - 不要求 root / systemd / supervisorctl（Termux 没有）；
 *   - 酒馆目录必须是 git checkout（由后台更新路线先准备好；zip 解压的装法不满足）；
 *   - 先还原已物化补丁 → git fetch/checkout 目标 → npm install → 重跑 install.mjs 装回后端插件
 *     → 新版本仍在审计区间就重新物化 → 退出；重启由父进程在子进程 exit 0 后调用手动重启。
 *
 * 用法（由 index.mjs spawn，不面向用户）：
 *   node tavern-upgrade-worker.mjs --root <ROOT> --st <ST_ROOT> --user default-user --kind tag --ref 1.19.1
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import * as safeFs from './safeFs.mjs';
import { revertAll, materialize } from './materialize.mjs';
import { findRepo } from './selfupdate.mjs';

const argv = process.argv.slice(2);
const opt = (name, fallback = '') => {
    const at = argv.indexOf(`--${name}`);
    return at === -1 ? fallback : (argv[at + 1] || '');
};
const ROOT = path.resolve(opt('root', ''));
const ST_ROOT = path.resolve(opt('st', ''));
const USER_DIR = opt('user', 'default-user');
const KIND = opt('kind', 'tag');
const REF = opt('ref', '');
const TIMEOUT_MS = 5 * 60 * 1000;

function log(...args) {
    console.log('[tavern-upgrade-termux]', ...args);
}

function run(cmd, args, cwd = ST_ROOT, timeoutMs = TIMEOUT_MS) {
    return new Promise((resolve) => {
        let out = '';
        let child;
        try {
            child = spawn(cmd, args, { cwd });
        } catch (error) {
            resolve({ code: -1, out: String(error?.message || error) });
            return;
        }
        const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }, timeoutMs);
        child.stdout.on('data', (chunk) => { out += chunk; });
        child.stderr.on('data', (chunk) => { out += chunk; });
        child.on('error', (error) => { clearTimeout(timer); resolve({ code: -1, out: String(error?.message || error) }); });
        child.on('close', (code) => { clearTimeout(timer); resolve({ code, out }); });
    });
}

function logResult(label, result) {
    const tail = String(result.out || '').trim().split('\n').slice(-8).join('\n');
    log(`${label}: code=${result.code}${tail ? `\n${tail}` : ''}`);
}

async function main() {
    if (!ROOT || !ST_ROOT || !REF) throw new Error('缺少 --root / --st / --ref');
    if (!['tag', 'branch'].includes(KIND)) throw new Error(`bad kind: ${KIND}`);
    if (/^-/.test(REF)) throw new Error('ref 不能以 - 开头');

    safeFs.configure({ root: ROOT });
    log(`start ${new Date().toISOString()} kind=${KIND} ref=${REF} st=${ST_ROOT}`);
    if (!fs.existsSync(path.join(ST_ROOT, '.git'))) throw new Error('not-git-repo：酒馆目录不是 git checkout');

    // 1) 先把物化补丁还原成原版：否则 checkout 会被本地修改挡住，也避免把补丁叠到新版本上。
    const reverted = revertAll(ROOT, ST_ROOT);
    log(`revert materialized: ok=${reverted.ok} restored=${(reverted.restored || []).length} errors=${JSON.stringify(reverted.errors || [])}`);
    if (!reverted.ok) throw new Error(`补丁还原失败：${JSON.stringify(reverted.errors || [])}`);

    // 2) 抓取并检出目标（只抓需要的那个 ref；不需要完整历史）。
    let fetch;
    let checkout;
    if (KIND === 'tag') {
        fetch = await run('git', ['-C', ST_ROOT, 'fetch', '--force', '--depth', '1', 'origin', `+refs/tags/${REF}:refs/tags/${REF}`]);
        logResult('git fetch tag', fetch);
        if (fetch.code !== 0) throw new Error('git-fetch-failed');
        checkout = await run('git', ['-C', ST_ROOT, '-c', 'advice.detachedHead=false', 'checkout', '--force', '--detach', `refs/tags/${REF}`]);
    } else {
        fetch = await run('git', ['-C', ST_ROOT, 'fetch', '--force', '--depth', '1', 'origin', `+refs/heads/${REF}:refs/remotes/origin/${REF}`]);
        logResult('git fetch branch', fetch);
        if (fetch.code !== 0) throw new Error('git-fetch-failed');
        checkout = await run('git', ['-C', ST_ROOT, 'checkout', '--force', '-B', REF, `origin/${REF}`]);
    }
    logResult('git checkout', checkout);
    if (checkout.code !== 0) throw new Error('git-checkout-failed');

    // 3) 安装新版本依赖（与官方 start.sh / install.sh 相同的 npm install）。
    const npm = await run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error', '--no-progress'], ST_ROOT, TIMEOUT_MS);
    logResult('npm install', npm);
    if (npm.code !== 0) throw new Error('npm-install-failed');

    // 4) 酒馆源码换新后会覆盖/清掉部分 public 文件；重跑手动安装器把两个服务端插件和前端注入重新装回。
    const repo = findRepo(ROOT);
    if (!repo?.dir) throw new Error('stmd-server repo not found');
    const installArgs = ['--st', ST_ROOT, '--user', USER_DIR, '--root', ROOT];
    if (process.env.TT_PYTHON) installArgs.push('--python', process.env.TT_PYTHON);
    const install = await run(process.execPath, [path.join(repo.dir, 'install.mjs'), ...installArgs], repo.dir, TIMEOUT_MS);
    logResult('install.mjs', install);
    if (install.code !== 0) throw new Error('install-failed');

    // 5) 新版仍在审计区间就重新物化；不在就保持原版，把原因写进日志。
    const dry = materialize(ROOT, ST_ROOT, { dryRun: true, strict: true });
    log(`materialize dry: ok=${dry.ok} reason=${dry.reason || ''} unsupported=${JSON.stringify(dry.unsupported || [])}`);
    if (dry.ok) {
        const applied = materialize(ROOT, ST_ROOT, { strict: true });
        log(`materialize: ok=${applied.ok} changed=${(applied.changed || []).length} errors=${JSON.stringify(applied.errors || [])}`);
        if (!applied.ok) throw new Error('materialize-failed');
    } else {
        log('新版不在已审计区间，补丁保持原版（等待适配）');
    }

    log(`done ${new Date().toISOString()}`);
}

try {
    await main();
} catch (error) {
    console.error('[tavern-upgrade-termux] FAILED:', error?.stack || error);
    process.exitCode = 1;
    // 升级失败但当前酒馆已经还原成原版：尽量把当前版本的补丁再物化回去，别留下半拉子状态。
    try {
        const dry = materialize(ROOT, ST_ROOT, { dryRun: true, strict: true });
        if (dry.ok) {
            const recovered = materialize(ROOT, ST_ROOT, { strict: true });
            console.error(`[tavern-upgrade-termux] recovery materialize: ok=${recovered.ok}`);
        }
    } catch (recoverError) {
        console.error('[tavern-upgrade-termux] recovery materialize failed:', recoverError?.message || recoverError);
    }
}
