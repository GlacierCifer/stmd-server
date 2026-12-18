#!/usr/bin/env node
/**
 * 小美化集助手：一个给真实用户用的交互式终端入口。
 *
 * 用法（安卓 Termux / Windows PowerShell / Linux）：
 *   node stmd-server/scripts/stmd-wizard.mjs
 *   node /opt/stmd-server/scripts/stmd-wizard.mjs --st /path/to/SillyTavern
 *
 * 这里只做“问清楚、调对入口、把结果说清楚”，不重新实现安装/卸载规则：
 *   - 安装/更新 → 现有 oneclick-install.sh / .ps1（依赖、后端、前端都归它管）
 *   - 卸载 → 现有 install.mjs / install.sh（先走物化引擎的安全预检）
 *   - 冲突 → 现有 materialize.mjs 的 replaceTargets / skipTargets
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import readline from 'node:readline/promises';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const DEFAULT_USER = 'default-user';

export function parseWizardArgs(argv = process.argv.slice(2)) {
    let st = '';
    for (let i = 0; i < argv.length; i += 1) {
        if (argv[i] === '--st') { st = argv[++i] || ''; continue; }
        if (argv[i] === '--help' || argv[i] === '-h') return { help: true };
    }
    return { help: false, st };
}

function looksLikeSt(dir) {
    try { return fs.existsSync(path.join(dir, 'server.js')) && fs.existsSync(path.join(dir, 'data')); } catch { return false; }
}

function looksLikeDockerSt(dir) {
    try {
        return fs.existsSync(path.join(dir, 'config', 'config.yaml'))
            && fs.existsSync(path.join(dir, 'data'))
            && fs.existsSync(path.join(dir, 'plugins'))
            && !fs.existsSync(path.join(dir, 'server.js'));
    } catch { return false; }
}

function readTrim(file) {
    try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; }
}

export function detectContext({
    stArg = '',
    env = process.env,
    platform = process.platform,
    homedir = os.homedir(),
    cwd = process.cwd(),
} = {}) {
    const isWin = platform === 'win32';
    const isTermux = platform === 'android' || /com\.termux/i.test(env.PREFIX || '') || /com\.termux/i.test(homedir);
    const candidates = [stArg, env.TT_ST, cwd, path.resolve(REPO, '..'), path.join(homedir, 'SillyTavern')].filter(Boolean);
    let st = '';
    for (const candidate of candidates) {
        const resolved = path.resolve(candidate);
        if (looksLikeSt(resolved)) { st = resolved; break; }
    }
    // 宿主机只有四卷目录：本向导是给普通/云/安卓安装用的（要在宿主机有 Node 并读写酒馆源码），
    // 不在这里硬适配；识别到就告诉用户用一键安装脚本的 Docker 模式。
    let dockerRoot = '';
    for (const candidate of candidates) {
        const resolved = path.resolve(candidate);
        if (looksLikeDockerSt(resolved)) { dockerRoot = resolved; break; }
    }
    let root = env.STMD_ROOT || env.TT_ROOT || '';
    if (!root) {
        if (isWin || isTermux) root = path.join(homedir, '.tavern-tools');
        else root = fs.existsSync('/opt/tavern-tools') ? '/opt/tavern-tools' : path.join(homedir, '.tavern-tools');
    }
    root = path.resolve(root);
    return {
        st, stKnown: Boolean(st), dockerRoot, root, repo: REPO, platform, isWin, isTermux,
        user: env.TT_USER || DEFAULT_USER,
        installed: Boolean(st) && fs.existsSync(path.join(root, 'VERSION')) && fs.existsSync(path.join(st, 'plugins', 'tavern-tools', 'index.mjs')),
    };
}

export function createPrompter(input = process.stdin, output = process.stdout) {
    const rl = readline.createInterface({ input, output });
    return {
        ask: async (question) => {
            try { return String(await rl.question(question)).trim(); } catch { return ''; }
        },
        close: () => rl.close(),
    };
}

function statusLine(ctx) {
    const stVersion = ctx.st ? (() => {
        try { return String(JSON.parse(fs.readFileSync(path.join(ctx.st, 'package.json'), 'utf8')).version || '?'); } catch { return '?'; }
    })() : '';
    const backend = ctx.installed ? `后端 ${readTrim(path.join(ctx.root, 'VERSION')) || '已安装'}` : '后端 未安装';
    const st = ctx.stKnown ? `酒馆 ${stVersion}` : '酒馆目录未定位';
    return `${st} · ${backend}`;
}

export function patchSummary(st) {
    if (!st || !Array.isArray(st.files)) return '';
    const count = (name) => st.files.filter((file) => file.state === name).length;
    const patched = count('patched');
    const modified = count('modified');
    const unmanaged = count('unmanaged');
    const missing = count('missing');
    const parts = [];
    if (patched) parts.push(`已物化 ${patched} 个文件`);
    if (modified + unmanaged) parts.push(`${modified + unmanaged} 个文件需要确认（被外部改过或来源不明）`);
    if (missing) parts.push(`${missing} 个文件缺失`);
    return parts.join(' · ') || '未启用';
}

export function skipReasonText(item) {
    const code = item?.reason || item?.source || '';
    if (code === 'upstream-original') return '已经是新版官方原版';
    if (code === 'external-or-modified') return '被外部改过或来源不明，原样保留';
    return code || '不是我们的当前补丁，原样保留';
}

/** `ask` 返回字符串；只接受 options 中的数字，空回车用 fallback（默认是最保守的选项）。 */
export async function askChoice(ask, print, prompt, options, fallback) {
    while (true) {
        const answer = await ask(`${prompt} `);
        const value = answer === '' ? fallback : answer;
        if (options.includes(value)) return value;
        print(`请输入 ${options.join(' 或 ')}。`);
    }
}

export function formatErrors(report) {
    return (report?.errors || []).map((item) => {
        const where = item.target ? `${item.target}：` : '';
        if (item.reason === 'unmanaged-files') return `${where}找不到 journal 对照：${(item.targets || []).join('、')}`;
        if (item.reason === 'version-gate') return `版本闸门未通过：${(item.unsupported || []).join('、')}`;
        if (item.reason === 'requires-disabled') return `前置补丁没启用：${(item.blocked || []).map((x) => x.id).join('、')}`;
        return `${where}${item.reason || '未知错误'}${item.message ? `（${item.message}）` : ''}`;
    }).join('\n');
}

function printMaterializeResult(report, print) {
    if (report.ok) {
        print(`完成：更新 ${report.changed?.length || 0} 个文件，跳过 ${report.skippedExternal?.length || 0} 个冲突文件。`);
        if (report.conflictBackups?.length) print(`外部版本已保存为冲突快照：${report.conflictBackups.map((x) => x.backup || x.path).join('、')}`);
        print('前端相关文件：刷新酒馆页面；改到 src/** 的后端文件：重启酒馆。');
        return;
    }
    print('没有写入任何文件：');
    if (formatErrors(report)) print(formatErrors(report));
}

/**
 * 交互式应用补丁。遇到外部冲突逐文件询问：
 *   1 = 是（先备份再替换这个文件）
 *   2 = 否（停止本次补丁应用；本轮不写补丁源码，已完成的安装/更新保留）
 *   3 = 跳过并继续（保留这个文件，其它文件照常处理）
 *
 * `engine` 是 ROOT/services/plugins/tavern-tools/materialize.mjs（已加载的模块对象）。
 */
export async function applyPatchesInteractive({ engine, root, st, ask, print }) {
    let report = engine.materialize(root, st, {});
    if (report.ok) { printMaterializeResult(report, print); return report; }

    const conflicts = Array.isArray(report.conflicts) ? report.conflicts : [];
    const conflictTargets = new Set(conflicts.map((item) => item.target).filter(Boolean));
    const blocking = (report.errors || []).filter((item) => !item.target || !conflictTargets.has(item.target));
    if (blocking.length || !conflicts.length) {
        print('暂时不能继续：');
        if (formatErrors({ ...report, errors: blocking.length ? blocking : report.errors })) print(formatErrors({ ...report, errors: blocking.length ? blocking : report.errors }));
        print('这不是可以跳过的小冲突；请先处理上面的问题，或把上面的原因发给发布者。');
        return report;
    }

    const replaceTargets = [];
    const skipTargets = [];
    for (const conflict of conflicts) {
        print('');
        print(`发现需要确认的文件：${conflict.target}`);
        print('它不是当前酒馆版本的官方原版，可能被其他插件或手工修改过。');
        print('  1  是：先把这份原文件另存到 ROOT/backup/conflicts/，再用官方基线和我们的补丁替换它。');
        print('  2  否：不替换，停止本次补丁应用。本轮不写补丁源码；已完成的安装/更新保留。');
        print('  3  跳过并继续：这个文件原样保留，继续处理其它文件。');
        const choice = await askChoice(ask, print, '请选择 [1=是 / 2=否 / 3=跳过并继续]：', ['1', '2', '3'], '2');
        if (choice === '2') {
            print('已停止本次补丁应用：本轮没有写入任何补丁源码（之前冲突上的选择也不会应用）；已完成的安装/更新保留。');
            return { ...report, cancelledByUser: true };
        }
        if (choice === '1') replaceTargets.push(conflict.target);
        else skipTargets.push(conflict.target);
    }

    report = engine.materialize(root, st, { replaceTargets, skipTargets });
    printMaterializeResult(report, print);
    return report;
}

function runInherit(file, args, options = {}) {
    const result = spawnSync(file, args, { stdio: 'inherit', ...options });
    if (result.error) {
        console.log(`\n未能启动 ${file}：${result.error.message}`);
        return -1;
    }
    return typeof result.status === 'number' ? result.status : 1;
}

async function loadEngine(ctx) {
    const file = path.join(ctx.root, 'services', 'plugins', 'tavern-tools', 'materialize.mjs');
    if (!fs.existsSync(file)) return null;
    try { return await import(`${pathToFileURL(file).href}?wizard=${Date.now()}`); } catch { return null; }
}

async function getPatchStatus(ctx) {
    if (!ctx.installed || !ctx.stKnown) return null;
    const engine = await loadEngine(ctx);
    if (!engine) return null;
    try { return engine.status(ctx.root, ctx.st); } catch { return null; }
}

function runOneclick(ctx) {
    if (ctx.isWin) {
        const ps1 = path.join(ctx.repo, 'scripts', 'oneclick-install.ps1');
        const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1];
        if (ctx.stKnown) args.push('-St', ctx.st);
        return runInherit('powershell.exe', args);
    }
    const sh = path.join(ctx.repo, 'scripts', 'oneclick-install.sh');
    const args = [sh];
    if (ctx.stKnown) args.push('--st', ctx.st);
    return runInherit('bash', args);
}

function runUninstall(ctx) {
    if (!ctx.installed) return null;
    if (!ctx.stKnown) { console.log('未找到酒馆目录；请先 cd 到酒馆根目录，或加 --st 指定。'); return 1; }
    const useCloudScript = !ctx.isWin && !ctx.isTermux && ctx.platform === 'linux' && process.getuid?.() === 0
        && fs.existsSync(path.join(ctx.repo, 'install.sh'));
    if (useCloudScript) {
        return runInherit('bash', [path.join(ctx.repo, 'install.sh'), '--uninstall', '--st', ctx.st, '--root', ctx.root, '--user', ctx.user]);
    }
    const installer = path.join(ctx.repo, 'install.mjs');
    return runInherit(process.execPath, [installer, '--uninstall', '--st', ctx.st, '--root', ctx.root, '--user', ctx.user]);
}

export async function refreshContext(ctx) {
    const next = detectContext({ stArg: ctx.st, env: process.env });
    next.root = ctx.root;
    next.repo = ctx.repo;
    next.user = ctx.user;
    return next;
}

/**
 * 菜单循环。`actions` 可注入，方便测试和离线验证。
 * 默认动作完全复用真实安装器/补丁引擎。
 */
export async function runWizard(ctx, { ask, print = console.log, actions = {} } = {}) {
    let current = ctx;
    const real = {
        oneclick: () => runOneclick(current),
        uninstall: () => runUninstall(current),
        preflightUninstall: async () => {
            const engine = await loadEngine(current);
            if (!engine) return null;
            return engine.revertAll(current.root, current.st, { dryRun: true, allowExternal: true });
        },
        status: () => getPatchStatus(current),
        applyPatches: async () => {
            const engine = await loadEngine(current);
            if (!engine) { print('找不到已安装的物化引擎；请先选择 1 安装。'); return null; }
            return applyPatchesInteractive({ engine, root: current.root, st: current.st, ask, print });
        },
        refresh: async () => { current = await refreshContext(current); return current; },
    };
    const act = { ...real, ...actions };

    while (true) {
        const st = await act.status();
        print('');
        print('──────── 小美化集助手 ────────');
        print(statusLine(current) + (st ? ` · 补丁：${patchSummary(st)}` : ''));
        print('  1  安装');
        print('  2  更新');
        print('  3  卸载');
        print('  0  退出');
        const choice = await askChoice(ask, print, '请选择 [1/2/3/0]：', ['1', '2', '3', '0'], '0');
        if (choice === '0') { print('已退出。'); return; }

        if (choice === '1' || choice === '2') {
            if (choice === '2' && !current.installed) {
                print('还没有检测到已安装的后端。请先选择 1 安装。');
                continue;
            }
            if (choice === '1' && current.installed) {
                print('检测到已经安装。覆盖安装会更新自己的程序，并保留补丁状态、journal、备份和冲突快照。');
                print('  1  是：继续覆盖安装');
                print('  2  否：取消');
                const ok = await askChoice(ask, print, '请选择 [1/2]：', ['1', '2'], '2');
                if (ok !== '1') { print('已取消。'); continue; }
            }
            print('');
            print(choice === '1' ? '正在执行安装…' : '正在执行更新…');
            const code = await act.oneclick();
            if (code !== 0) { print(`安装器结束码 ${code}，本次操作未完成；请查看上面的输出。`); continue; }
            await act.refresh();
            print('安装器已完成。');
            const before = st ? Number((st.files || []).filter((item) => item.state === 'patched').length) : 0;
            const after = await act.status();
            const afterPatched = after ? Number((after.files || []).filter((item) => item.state === 'patched').length) : 0;
            if (before > 0) {
                print('检测到之前已有启用中的补丁，正在按原来的补丁状态重新对账/应用…');
                await act.applyPatches();
            } else if (afterPatched === 0) {
                print('是否现在启用源码补丁优化？');
                print('  1  是');
                print('  2  否');
                const yes = await askChoice(ask, print, '请选择 [1/2]：', ['1', '2'], '2');
                if (yes === '1') await act.applyPatches();
                else print('暂不启用补丁。需要时再进入本助手选择 1 或 2。');
            }
            continue;
        }

        if (choice === '3') {
            if (!current.installed) { print('还没有检测到已安装的后端，无需卸载。'); continue; }
            let preview = null;
            try { preview = await act.preflightUninstall(); } catch (error) {
                print(`卸载前检查失败：${error?.message || error}`); continue;
            }
            if (!preview) { print('找不到已安装的物化引擎，无法安全预检；未卸载任何东西。'); continue; }
            if (!preview.ok) {
                print('现在还不能安全卸载：');
                if (formatErrors(preview)) print(formatErrors(preview));
                print('为保护酒馆源码，本次没有写入任何文件，也没有卸载插件。');
                continue;
            }
            const restored = preview.restored?.length || 0;
            const skipped = preview.skippedExternal?.length || 0;
            print('');
            print(`预检结果：可以还原 ${restored} 个属于我们的文件。`);
            if (skipped) {
                print(`有 ${skipped} 个文件不是我们的当前补丁，卸载时会原样保留：`);
                for (const item of preview.skippedExternal) print(`  · ${item.target}（${skipReasonText(item)}）`);
            }
            print('卸载会停掉辅助服务、移除两个酒馆插件和后端程序；默认保留 ROOT 中的备份与配置，方便恢复/重装。');
            print('  1  是：继续卸载');
            print('  2  否：取消');
            const go = await askChoice(ask, print, '请选择 [1/2]：', ['1', '2'], '2');
            if (go !== '1') { print('已取消，没有卸载。'); continue; }
            const code = await act.uninstall();
            if (code !== 0) { print(`卸载器结束码 ${code}。请查看上面的提示，按说明处理后可重试。`); continue; }
            await act.refresh();
            print('卸载完成。备份/归档默认保留；要一并删除请单独运行安装器的 --uninstall --purge。请重启酒馆使源码改动完全生效。');
        }
    }
}

async function main() {
    const args = parseWizardArgs();
    if (args.help) {
        console.log([
            '小美化集助手 · 交互式安装/更新/卸载',
            '用法：node scripts/stmd-wizard.mjs [--st <酒馆目录>]',
            '菜单中 1=安装 2=更新 3=卸载 0=退出；冲突时 1=是 2=否 3=跳过并继续。',
        ].join('\n'));
        return;
    }
    const ctx = detectContext({ stArg: args.st });
    if (ctx.dockerRoot) {
        console.log('检测到 Docker 四卷布局：' + ctx.dockerRoot);
        console.log('本向导只适用于普通 / 云 / 安卓安装（需要宿主机有酒馆源码）。Docker 请在宿主机运行：');
        console.log('  curl -fsSL https://raw.githubusercontent.com/GlacierCifer/stmd-server/main/scripts/oneclick-install.sh | sudo bash');
        console.log('要卸载请加 --uninstall（保留备份）或 --uninstall --purge（连程序目录一起删）；详见 README Docker 章节。');
        return;
    }
    const prompter = createPrompter();
    const stop = () => { prompter.close(); process.exitCode = 130; };
    process.once('SIGINT', stop);
    try {
        await runWizard(ctx, { ask: prompter.ask, print: (line = '') => console.log(line) });
    } finally {
        prompter.close();
        process.removeListener('SIGINT', stop);
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch((error) => {
        console.error(`小美化集助手出错：${error?.message || error}`);
        process.exitCode = 1;
    });
}
