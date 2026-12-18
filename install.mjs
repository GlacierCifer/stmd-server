#!/usr/bin/env node
/**
 * 跨平台安装器：Windows / 安卓 Termux / 没有 systemd 的 Linux。
 *
 * 只做三件事：
 *   1. 把程序复制到 ROOT（默认 ~/.tavern-tools）；
 *   2. 在酒馆目录下写插件桩（自动带上 TT_ST / TT_PYTHON，换目录启动也能找到后端）；
 *   3. 写辅助服务的起停脚本（维护 API / 预模糊 / 背景压缩）。
 *
 * 不碰 nginx、不装 systemd、不需要 root。
 * 有 systemd 的 Linux 服务器仍推荐 `sudo bash install.sh`（带开机自启与定时压缩）。
 *
 * 用法（在酒馆文件夹里打开终端）：
 *   node install.mjs
 *   node install.mjs --st /path/to/SillyTavern --root ~/.tavern-tools --python python3
 *   node install.mjs --dry-run
 *   node install.mjs --uninstall [--purge]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { configureAvatar, installFrontendScript } from './services/plugins/tavern-tools/avatar/index.mjs';
import { preserveLegacyAvatar } from './services/plugins/tavern-tools/avatar/legacy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const valueOf = (name, fallback = '') => {
    const at = argv.indexOf(`--${name}`);
    return at === -1 ? fallback : (argv[at + 1] || '');
};
const has = (name) => argv.includes(`--${name}`);

if (has('help') || has('h')) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 17).map((line) => line.replace(/^ \* ?/, '')).join('\n'));
    process.exit(0);
}

const DRY = has('dry-run');
const UNINSTALL = has('uninstall');
const PURGE = has('purge');
const ST = path.resolve(valueOf('st', process.env.TT_ST || process.cwd()));
const USER = valueOf('user', process.env.TT_USER || 'default-user');
const ROOT = path.resolve(valueOf('root', process.env.TT_ROOT || path.join(os.homedir(), '.tavern-tools')));
const PY_ARG = valueOf('python', process.env.TT_PYTHON || '');
// 在容器里运行安装器（Docker 一键安装就是这样调的）时，给插件桩记一笔：插件据此把「重启 / 更新 /
// 酒馆本体升级」标成宿主机操作，并给出 Docker 文案，而不是按无 systemd 的普通手动模式提示。
const DOCKER_RUNTIME = process.env.TT_DOCKER === '1' || (() => {
    try { if (fs.existsSync('/.dockerenv')) return true; } catch { /* ignore */ }
    try { return /(?:docker|containerd|kubepods|libpod)/i.test(fs.readFileSync('/proc/1/cgroup', 'utf8')); } catch { return false; }
})();

const VERSION = (() => {
    try { return fs.readFileSync(path.join(HERE, 'VERSION'), 'utf8').trim(); } catch { return '0.0.0'; }
})();

function fail(message) {
    console.error(`\n[安装失败] ${message}`);
    process.exit(1);
}

function log(message) { console.log(`==> ${message}`); }
function ok(message) { console.log(` OK  ${message}`); }
function warn(message) { console.log(`  !  ${message}`); }
function dry(message) { if (DRY) console.log(` [dry] ${message}`); }

/** 目录像不像酒馆根：有 server.js、有 data/。不认名字、不认版本。 */
function looksLikeSt(dir) {
    try {
        return fs.existsSync(path.join(dir, 'server.js')) && fs.existsSync(path.join(dir, 'data'));
    } catch {
        return false;
    }
}

function detectPython() {
    const candidates = [PY_ARG, process.env.TT_PYTHON, 'python3', 'python', 'py'].filter(Boolean);
    for (const cmd of candidates) {
        const probe = spawnSync(cmd, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' });
        if (probe.status !== 0) continue;
        const pillow = spawnSync(cmd, ['-c', 'import PIL'], { encoding: 'utf8' }).status === 0;
        return { cmd, pillow };
    }
    return null;
}

function copyTree(from, to) {
    if (!fs.existsSync(from)) return;
    if (DRY) return dry(`复制 ${from} → ${to}`);
    fs.cpSync(from, to, { recursive: true, force: true });
}

function writeFile(file, text) {
    if (DRY) return dry(`写入 ${file}`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, 'utf8');
}

// ST 1.19.1 的默认 config.yaml 是 enableServerPlugins: false；不打开它，插件目录根本不会被扫。
// 安装器负责把这一项打开（改前备份原 config.yaml），避免“装完却什么都看不见”。
function ensureServerPluginsEnabled() {
    const configPath = path.join(ST, 'config.yaml');
    if (!fs.existsSync(configPath)) {
        warn('没找到 config.yaml：请先启动一次酒馆生成它，再把 enableServerPlugins 设为 true 后重启。');
        return;
    }
    let text;
    try {
        text = fs.readFileSync(configPath, 'utf8');
        if (/^\s*enableServerPlugins\s*:\s*true\s*(?:#.*)?$/mi.test(text)) {
            ok('enableServerPlugins 已开启');
            return;
        }
        if (DRY) {
            dry('把 config.yaml 的 enableServerPlugins 设为 true（会先备份 config.yaml）');
            return;
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backup = `${configPath}.bak-${stamp}`;
        fs.copyFileSync(configPath, backup);
        const next = /^\s*enableServerPlugins\s*:/m.test(text)
            ? text.replace(/^(\s*)enableServerPlugins\s*:[^\r\n]*/m, (_line, indent) => `${indent}enableServerPlugins: true`)
            : `${text}${text.endsWith('\n') ? '' : '\n'}enableServerPlugins: true\n`;
        fs.writeFileSync(configPath, next, 'utf8');
        ok(`已开启 enableServerPlugins（原 config.yaml 备份为 ${path.basename(backup)}）`);
    } catch (error) {
        warn(`无法自动开启 enableServerPlugins（${String(error?.message || error)}）。请手动把 config.yaml 里该项改成 true 后重启酒馆。`);
    }
}

const shQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
const psQuote = (value) => `'${String(value).replace(/'/g, "''")}'`;

function stubSource(python) {
    const target = pathToFileURL(path.join(ROOT, 'services', 'plugins', 'tavern-tools', 'index.mjs')).href;
    return `/**
 * 桩插件（install.mjs 生成）：真正的实现装在 ROOT 下，后端不在时只告警。
 * 不用软链：软链断掉会让酒馆的插件加载整体失败，连累其它插件。
 */


process.env.TT_ST = process.env.TT_ST || ${JSON.stringify(ST)};
process.env.TT_USER = process.env.TT_USER || ${JSON.stringify(USER)};
${python ? `process.env.TT_PYTHON = process.env.TT_PYTHON || ${JSON.stringify(python)};\n` : ''}
${DOCKER_RUNTIME ? 'process.env.TT_DOCKER = process.env.TT_DOCKER || "1";\n' : ''}
const TARGET = ${JSON.stringify(target)};

export const info = {
    id: 'tavern-tools',
    name: 'Tavern Tools',
    description: '自建后端控制面（后端不在时自动跳过，不影响酒馆与其他插件）。',
};

export async function init(router) {
    try {
        const mod = await import(TARGET);
        return await mod.init(router);
    } catch (error) {
        console.warn('[tavern-tools] 后端不在（' + (error && error.message ? error.message : error) + '），控制面跳过；酒馆其余功能不受影响。');
        return () => {};
    }
}
`;
}

function posixServicesScript(python) {
    const py = python || 'python3';
    return `#!/usr/bin/env bash
# 由 install.mjs 生成：没有 systemd 时手动起停辅助服务。
# 用法：bash services.sh start|stop|status|restart|shrink
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
PY="\${TT_PYTHON:-${py}}"
export TT_ST=${shQuote(ST)}
export TT_USER=${shQuote(USER)}
export TT_PYTHON="$PY"
export TT_AUTO_FLAG="$HERE/state/dedupe-auto.flag"
export TT_BG_DIR="$TT_ST/data/$TT_USER/backgrounds"
export TT_BG_BACKUP="$HERE/backup/backgrounds-original"
export TT_BG_LOCK="$HERE/state/bg-shrink.lock"
export TT_BG_SKIP="$HERE/state/bg-shrink-skip.json"
export TT_BLUR_CACHE="$HERE/cache"
mkdir -p "$HERE/logs" "$HERE/state" "$HERE/cache"

running() {
    [ -f "$HERE/state/$1.pid" ] && kill -0 "$(cat "$HERE/state/$1.pid")" 2>/dev/null
}

start_one() {
    name="$1"; script="$2"
    if running "$name"; then echo "$name 已在运行（pid $(cat "$HERE/state/$name.pid")）"; return 0; fi
    nohup "$PY" "$script" >> "$HERE/logs/$name.log" 2>&1 &
    echo $! > "$HERE/state/$name.pid"
    echo "$name 已启动（pid $(cat "$HERE/state/$name.pid")）"
}

stop_one() {
    name="$1"; pidfile="$HERE/state/$name.pid"
    [ -f "$pidfile" ] || { echo "$name 未运行"; return 0; }
    pid="$(cat "$pidfile")"
    kill "$pid" 2>/dev/null || true
    rm -f "$pidfile"
    echo "$name 已停止"
}

status_one() {
    if running "$1"; then echo "$1：运行中（pid $(cat "$HERE/state/$1.pid")）"; else echo "$1：未运行"; fi
}

case "\${1:-start}" in
    start)
        command -v "$PY" >/dev/null 2>&1 || { echo "找不到 Python：$PY"; exit 1; }
        start_one maintenance "$HERE/services/maintenance-api.py"
        start_one blur "$HERE/services/tt-blur.py"
        ;;
    stop) stop_one maintenance; stop_one blur ;;
    restart) "$0" stop; "$0" start ;;
    status) status_one maintenance; status_one blur ;;
    shrink) "$PY" "$HERE/services/bg-shrink.py" "\${@:2}" ;;
    *) echo "用法：$0 start|stop|restart|status|shrink"; exit 2 ;;
esac
`;
}

function windowsServicesScript(python) {
    const py = python || 'python';
    // Windows PowerShell 5.1 会按 ANSI 读 .ps1：没有 BOM 时中文全部变乱码、引号都可能被拆坏
    return `\uFEFFparam(
    [ValidateSet('start','stop','restart','status','shrink')]
    [string]$Action = 'start'
)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$py = ${psQuote(py)}
if (-not (Get-Command $py -ErrorAction SilentlyContinue) -and -not (Test-Path $py)) { $py = 'python' }

$env:TT_ST = ${psQuote(ST)}
$env:TT_USER = ${psQuote(USER)}
$env:TT_PYTHON = $py
$env:TT_AUTO_FLAG = Join-Path $here 'state\\dedupe-auto.flag'
$env:TT_BG_DIR = Join-Path $env:TT_ST "data\\$($env:TT_USER)\\backgrounds"
$env:TT_BG_BACKUP = Join-Path $here 'backup\\backgrounds-original'
$env:TT_BG_LOCK = Join-Path $here 'state\\bg-shrink.lock'
$env:TT_BG_SKIP = Join-Path $here 'state\\bg-shrink-skip.json'
$env:TT_BLUR_CACHE = Join-Path $here 'cache'
foreach ($dir in @('logs','state','cache')) { New-Item -ItemType Directory -Force -Path (Join-Path $here $dir) | Out-Null }

function Get-Running([string]$name) {
    $pidFile = Join-Path $here "state\\$name.pid"
    if (-not (Test-Path $pidFile)) { return $null }
    $procId = [int](Get-Content $pidFile)
    $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if ($proc) { return $proc }
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
    return $null
}

function Start-One([string]$name, [string]$script) {
    if (Get-Running $name) { Write-Host "$name 已在运行（pid $((Get-Running $name).Id)）"; return }
    $out = Join-Path $here "logs\\$name.log"
    $err = Join-Path $here "logs\\$name.err.log"
    $arg = '"{0}"' -f $script
    $proc = Start-Process -FilePath $py -ArgumentList $arg -WindowStyle Hidden -PassThru -RedirectStandardOutput $out -RedirectStandardError $err
    Set-Content -Path (Join-Path $here "state\\$name.pid") -Value $proc.Id -Encoding ascii
    Write-Host "$name 已启动（pid $($proc.Id)）"
}

function Stop-One([string]$name) {
    $proc = Get-Running $name
    if (-not $proc) { Write-Host "$name 未运行"; return }
    Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
    Remove-Item (Join-Path $here "state\\$name.pid") -Force -ErrorAction SilentlyContinue
    Write-Host "$name 已停止"
}

function Show-One([string]$name) {
    $proc = Get-Running $name
    if ($proc) { Write-Host "$name：运行中（pid $($proc.Id)）" } else { Write-Host "$name：未运行" }
}

switch ($Action) {
    'start' {
        Start-One 'maintenance' (Join-Path $here 'services\\maintenance-api.py')
        Start-One 'blur' (Join-Path $here 'services\\tt-blur.py')
    }
    'stop' { Stop-One 'maintenance'; Stop-One 'blur' }
    'restart' { Stop-One 'maintenance'; Stop-One 'blur'; Start-One 'maintenance' (Join-Path $here 'services\\maintenance-api.py'); Start-One 'blur' (Join-Path $here 'services\\tt-blur.py') }
    'status' { Show-One 'maintenance'; Show-One 'blur' }
    'shrink' { & $py (Join-Path $here 'services\\bg-shrink.py') }
}
`;
}

function windowsServicesCmd() {
    return `@echo off\r\npowershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0services.ps1" %*\r\n`;
}

function printNextSteps(python) {
    const isWin = process.platform === 'win32';
    console.log('');
    console.log(`安装完成（手动模式，stmd-server ${VERSION}）`);
    console.log(`  酒馆目录  ${ST}`);
    console.log(`  程序目录  ${ROOT}`);
    console.log(`  Python    ${python ? python : '未找到（头像缩图 / 背景压缩 / 预模糊 / 去重不可用）'}`);
    console.log('');
    console.log('下一步：');
    console.log('  1) 重启酒馆，让它加载服务端插件');
    if (python) {
        console.log('  2) 需要「角色卡去重 / 预模糊」时启动辅助服务：');
        if (isWin) {
            console.log(`     powershell -NoProfile -ExecutionPolicy Bypass -File "${path.join(ROOT, 'services.ps1')}" start`);
            console.log(`     以后停止：... -File "${path.join(ROOT, 'services.ps1')}" stop`);
        } else {
            console.log(`     bash "${path.join(ROOT, 'services.sh')}" start`);
            console.log(`     以后停止：bash "${path.join(ROOT, 'services.sh')}" stop`);
        }
    }
    console.log('  3) 背景压缩没有定时器：面板点「立即压缩一轮」，或运行 services 脚本的 shrink');
    console.log('  4) 打开酒馆「设置 → 小美化集 → 测试中」，勾选「这台机器装了后端扩展」');
    console.log('');
}

// ── 主流程 ──────────────────────────────────────────────
if (!looksLikeSt(ST)) {
    fail(`当前目录不是酒馆目录：${ST}\n    请在酒馆文件夹（能看到 server.js 的那层）里运行；或用 --st 指定。`);
}
if (!fs.existsSync(path.join(ST, 'data', USER))) {
    fail(`酒馆目录里没有 data/${USER}，检查 --user。`);
}

if (UNINSTALL) {
    // 先把物化进酒馆源码的补丁还原，再删插件。顺序不能反：还原要用 ROOT 里的 journal 和备份。
    // 卸载是清场：能证明不是我们的文件（新版原版/外部改动）原样跳过；真错误（缺原件/缺目标等）
    // 由 revertAll 先整体预检、零写入中止，不能留下半改过的酒馆源码。
    // 卸载器从最新源码库运行时，补丁引擎和原版归档也优先取源码库中的版本，
    // 不能只换外壳却仍执行 ROOT 里可能较旧的规则。
    const repoMaterializePath = path.join(HERE, 'services', 'plugins', 'tavern-tools', 'materialize.mjs');
    const materializePath = fs.existsSync(repoMaterializePath)
        ? repoMaterializePath
        : path.join(ROOT, 'services', 'plugins', 'tavern-tools', 'materialize.mjs');
    if (fs.existsSync(materializePath)) {
        log('还原物化补丁');
        let report;
        try {
            const mod = await import(`${pathToFileURL(materializePath).href}?uninstall=${Date.now()}`);
            const repoOriginals = path.join(HERE, 'upstream');
            report = mod.revertAll(ROOT, ST, {
                dryRun: DRY, allowExternal: true,
                ...(fs.existsSync(repoOriginals) ? { originalsDir: repoOriginals } : {}),
            });
        } catch (error) {
            fail(`还原酒馆源码时中断（插件与目录尚未删除；可能有文件已还原，重试会按 journal 继续）：${error?.message || error}`);
        }
        if (!report?.ok) {
            const done = report?.restored?.length || 0;
            fail(`还原酒馆源码未完成（插件与目录尚未删除；本次已还原 ${done} 个文件，重试会继续）：${JSON.stringify(report?.errors || [])}`);
        }
        if (report.skippedExternal?.length) {
            const detail = report.skippedExternal
                .map((item) => `${item.target}（${item.source === 'upstream-original' ? '已经是新版官方原版' : '外部修改/无法证明属于我们'}）`)
                .join('；');
            warn(`跳过 ${report.skippedExternal.length} 个不是我们当前补丁的文件，原样保留：${detail}`);
        }
        if (report.restored?.length) ok(`已还原 ${report.restored.length} 个物化文件`);
        else ok('没有需要还原的物化文件');
    } else {
        warn('找不到物化工具，跳过源码还原（这可能是一份很旧的后端）');
    }
    log('摘掉插件桩');
    const stubDir = path.join(ST, 'plugins', 'tavern-tools');
    const avatarDir = path.join(ST, 'plugins', 'tavern-avatar');
    const dockerHook = path.join(ROOT, 'docker-entrypoint.sh');
    const hadDockerHook = DOCKER_RUNTIME && fs.existsSync(dockerHook);
    if (!DRY) {
        const services = process.platform === 'win32'
            ? path.join(ROOT, 'services.ps1')
            : path.join(ROOT, 'services.sh');
        if (fs.existsSync(services)) {
            spawnSync(process.platform === 'win32' ? 'powershell' : 'bash',
                process.platform === 'win32'
                    ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', services, 'stop']
                    : [services, 'stop'],
                { stdio: 'ignore' });
        }
        const mergedAvatarCli = path.join(ROOT, 'services', 'plugins', 'tavern-tools', 'avatar', 'cli.mjs');
        const legacyAvatarCli = path.join(avatarDir, 'cli.mjs');
        if (fs.existsSync(mergedAvatarCli)) {
            // 合并版 CLI 会摘掉 index.html 的注入脚本、派生图和 public/avatar-display 符号链接。
            spawnSync(process.execPath, [mergedAvatarCli, 'uninstall', '--st', ST, '--user', USER, '--root', ROOT], { cwd: ST, stdio: 'ignore' });
        } else if (fs.existsSync(legacyAvatarCli)) {
            // 从 ≤0.8.69 直接运行最新卸载器：ROOT 里还没有合并版，用旧独立插件自带的清理逻辑。
            spawnSync(process.execPath, [legacyAvatarCli, 'uninstall'], { cwd: ST, stdio: 'ignore' });
        }
        fs.rmSync(avatarDir, { recursive: true, force: true });
        fs.rmSync(stubDir, { recursive: true, force: true });
        if (PURGE) fs.rmSync(ROOT, { recursive: true, force: true });
        if (hadDockerHook) {
            // 容器 entrypoint 可能仍指向旧钩子（compose override / docker run 自定义入口）。
            // 卸载后留一个直通官方的壳，避免下次启动报找不到 entrypoint；正式清掉 override 请用改好的 --uninstall 脚本。
            try {
                fs.mkdirSync(ROOT, { recursive: true });
                fs.writeFileSync(dockerHook, [
                    '#!/bin/sh',
                    '# tavern-tools 已卸载：直通官方入口，保证容器还能启动。',
                    'if command -v tini >/dev/null 2>&1; then',
                    '    exec tini -- /home/node/app/docker-entrypoint.sh "$@"',
                    'fi',
                    'exec /home/node/app/docker-entrypoint.sh "$@"',
                    '',
                ].join('\n'), { mode: 0o755 });
                fs.chmodSync(dockerHook, 0o755);
                console.log('  · Docker entrypoint 曾指向插件启动钩子：已写回「直通官方入口」的壳，容器仍可启动');
            } catch (error) {
                console.warn('  ! 写回 Docker entrypoint 直通壳失败：', error?.message || error);
            }
        }
    }
    ok(PURGE ? '插件已摘掉，程序目录已删除' : '插件已摘掉（程序与数据保留在 ROOT，要删加 --purge）');
    process.exit(0);
}

const python = detectPython();
if (!python) warn('没找到 Python：插件核心功能可用，但头像缩图 / 背景压缩 / 预模糊 / 去重会不可用');
else if (!python.pillow) warn(`Python 可用（${python.cmd}），但没有 Pillow：头像缩图 / 背景压缩 / 预模糊会失败`);

log(`安装到 ${ROOT}`);
if (!DRY) {
    fs.mkdirSync(ROOT, { recursive: true });
    for (const dir of ['backup', 'state', 'cache', 'logs', 'telemetry', 'generations']) {
        fs.mkdirSync(path.join(ROOT, dir), { recursive: true });
    }
}
copyTree(path.join(HERE, 'services'), path.join(ROOT, 'services'));
copyTree(path.join(HERE, 'patches'), path.join(ROOT, 'patches'));
// 受信的官方原版快照：恢复/对账时即使本机备份坏了也能按精确版本校验回原版。
copyTree(path.join(HERE, 'upstream'), path.join(ROOT, 'upstream'));
// 运行时补丁引擎必须在 <ROOT>/boot（插件按 ../../../boot/engine.mjs 找它）
copyTree(path.join(HERE, 'services', 'plugins', 'tavern-tools', 'boot'), path.join(ROOT, 'boot'));
// 0.8.52 起实时后端从源码查看器改成控制台日志；copyTree 不会删旧文件，升级时清掉已废弃的 code-viewer。
const obsoleteFiles = [
    path.join(ROOT, 'services', 'plugins', 'tavern-tools', 'code-viewer.mjs'),
];
for (const obsolete of obsoleteFiles) {
    if (!fs.existsSync(obsolete)) continue;
    if (DRY) dry(`删除已废弃文件 ${obsolete}`);
    else fs.rmSync(obsolete, { force: true });
}
writeFile(path.join(ROOT, 'VERSION'), VERSION);
// 记录安装来源：面板上的「后端更新」/ 酒馆升级靠它找到 git 仓库（手动模式没有 install.sh 写这枚 marker）
writeFile(path.join(ROOT, '.update.json'), JSON.stringify({
    repoDir: HERE,
    version: VERSION,
    installedAt: new Date().toISOString(),
}) + '\n');

log('写酒馆插件桩');
writeFile(path.join(ST, 'plugins', 'tavern-tools', 'index.mjs'), stubSource(python ? python.cmd : ''));

if (python?.cmd) writeFile(path.join(ROOT, 'state', 'avatar-python.txt'), `${python.cmd}\n`);

// 0.8.70 起头像优化已并入主插件，不再向 <ST>/plugins 写第二个插件。
// 旧版独立插件整目录移到 ROOT/backup（含它自己的备份），新模块继续使用已有派生图和链接。
log('迁移旧版独立头像插件并更新页面注入（如果存在）');
let legacyAvatar = { found: false };
try {
    legacyAvatar = preserveLegacyAvatar(ST, ROOT, { dryRun: DRY });
} catch (error) {
    fail(`旧独立 tavern-avatar 插件备份失败，未删除它：${error?.message || error}`);
}
if (legacyAvatar.found) {
    if (DRY) dry(`旧独立头像插件会迁移到 ${legacyAvatar.movedTo}`);
    else ok(`旧独立头像插件已备份并迁移：${legacyAvatar.movedTo}`);
} else {
    log('没有旧独立头像插件，无需迁移');
}
if (DRY) {
    dry('把 public/index.html 的头像脚本更新为主插件新路径');
} else {
    configureAvatar({ stRoot: ST, userDir: USER, root: ROOT, python: python?.cmd || '' });
    installFrontendScript();
}

log('写辅助服务脚本');
writeFile(path.join(ROOT, 'services.sh'), posixServicesScript(python ? python.cmd : ''));
writeFile(path.join(ROOT, 'services.ps1'), windowsServicesScript(python ? python.cmd : ''));
writeFile(path.join(ROOT, 'services.cmd'), windowsServicesCmd());
if (!DRY) {
    try { fs.chmodSync(path.join(ROOT, 'services.sh'), 0o755); } catch { /* Windows 没有执行位 */ }
}

ensureServerPluginsEnabled();
ok('文件就位');
printNextSteps(python ? python.cmd : '');
