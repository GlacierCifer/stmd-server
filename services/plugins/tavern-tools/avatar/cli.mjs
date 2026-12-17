#!/usr/bin/env node
/**
 * 角色卡头像优化（tavern-tools 主插件内置模块）的命令行维护入口。
 *
 *   node cli.mjs status [--st 酒馆目录]
 *   node cli.mjs install [--st 酒馆目录] [--user default-user]
 *   node cli.mjs inject [--st 酒馆目录]       只确保链接/目录并更新 index.html 注入
 *   node cli.mjs uninstall [--st 酒馆目录]    摘注入 + 删链接 + 删派生图（保留备份）
 *   node cli.mjs migrate-legacy --st 酒馆目录 [--root 后端程序目录] [--dry-run]
 *
 * 以前的旧命令 `ST/plugins/tavern-avatar/cli.mjs status` 在 0.8.70 合并后不再适用；
 * 用本文件路径，或直接让酒馆重新加载主插件即可。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
    PATHS, stRoot, configureAvatar, run, ensure, installFrontendScript, removeFrontendScript, python,
} from './index.mjs';
import { preserveLegacyAvatar } from './legacy.mjs';

function readOptions(argv) {
    const opts = { cmd: 'status', st: '', user: '', root: '', dryRun: false };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--st' && argv[i + 1]) { opts.st = argv[++i]; continue; }
        if (arg === '--user' && argv[i + 1]) { opts.user = argv[++i]; continue; }
        if (arg === '--root' && argv[i + 1]) { opts.root = argv[++i]; continue; }
        if (arg === '--dry-run') { opts.dryRun = true; continue; }
        if (arg === '--self') continue; // 旧参数：已并入主插件，不再删自己
        if (!opts.cmd || opts.cmd === 'status') opts.cmd = arg;
    }
    return opts;
}

function pyOk() {
    const r = spawnSync(python(), ['-c', 'import PIL, sys; print(PIL.__version__)'], { encoding: 'utf8' });
    return { ok: r.status === 0, out: (r.stdout || r.stderr || '').trim() };
}

function sizes() {
    const { out } = PATHS();
    const sum = (dir) => {
        try {
            return fs.readdirSync(dir).reduce((acc, n) => {
                try { const p = path.join(dir, n); return acc + (fs.statSync(p).isFile() ? fs.statSync(p).size : 0); } catch { return acc; }
            }, 0);
        } catch { return -1; }
    };
    return { display: sum(out), big: sum(path.join(out, 'big')) };
}

function status() {
    const { cards, out, link } = PATHS();
    let linked = 'missing';
    try {
        const st = fs.lstatSync(link);
        linked = st.isSymbolicLink() ? `symlink -> ${fs.readlinkSync(link)}` : 'NOT a symlink (danger)';
    } catch { /* noop */ }
    const s = sizes();
    const count = (d) => { try { return fs.readdirSync(d).filter((n) => !n.startsWith('.')).length; } catch { return -1; } };
    console.log('SillyTavern :', stRoot());
    console.log('characters  :', cards, count(cards), 'cards');
    console.log('avatar data :', out, `${count(out)} files, ${(s.display / 1048576).toFixed(1)}MB display + ${(s.big / 1048576).toFixed(1)}MB big`);
    console.log('public link :', link, linked);
    const py = pyOk();
    console.log('python/PIL  :', py.ok ? py.out : 'MISSING');

    const result = spawnSync(python(), [PATHS().py, '--check'], {
        encoding: 'utf8',
        env: { ...process.env, TT_ST: stRoot(), TT_AVATAR_OUT: PATHS().out },
    });
    console.log('sync        :', (result.stdout || '').trim() || (result.stderr || '').trim());
    return 0;
}

async function install() {
    const py = pyOk();
    if (!py.ok) {
        console.error('缺 pillow：请安装 Pillow（Termux: pkg install python-pillow；Windows: python -m pip install pillow）');
        return 1;
    }
    if (!installFrontendScript()) return 1;
    ensure();
    console.log('生成派生图（首次 1–2 分钟，之后增量 <1s）…');
    const result = await run(['--all', '--prune']);
    console.log(result.output.split('\n').slice(-2).join('\n'));
    return result.code === 0 ? 0 : 1;
}

function uninstall() {
    const { out, link } = PATHS();
    try {
        removeFrontendScript();
    } catch (err) {
        console.warn('摘除 index.html 注入失败：', err.message);
    }
    try {
        if (fs.lstatSync(link).isSymbolicLink()) {
            fs.unlinkSync(link);
            console.log('已删除符号链接', link);
        }
    } catch { /* 本来就没有 */ }
    if (fs.existsSync(out)) {
        fs.rmSync(out, { recursive: true, force: true });
        console.log('已删除派生图', out);
    }
    console.log('已还原：/avatar-display/ 不再存在，页面拿不到派生图时会回退原卡。');
    return 0;
}

function inject() {
    ensure();
    if (!installFrontendScript()) return 1;
    console.log('头像前端注入已更新');
    return 0;
}

const opts = readOptions(process.argv.slice(2));
const rt = configureAvatar({ stRoot: opts.st || undefined, userDir: opts.user || undefined, root: opts.root || undefined });
if (opts.cmd === 'migrate-legacy') {
    const result = preserveLegacyAvatar(stRoot(), rt.root, { dryRun: opts.dryRun });
    if (!result.found) console.log('没有旧独立 tavern-avatar 插件，无需迁移');
    else if (result.dryRun) console.log(`会发现旧独立插件并备份到 ${result.movedTo}`);
    else console.log(`旧独立 tavern-avatar 已迁移到 ${result.movedTo}（派生图和页面注入保留，重启酒馆后由主插件接续）`);
    process.exit(0);
}
if (opts.cmd === 'install') process.exit(await install());
if (opts.cmd === 'uninstall') process.exit(uninstall());
if (opts.cmd === 'status') process.exit(status());
if (opts.cmd === 'inject') process.exit(inject());
console.log('用法: node cli.mjs [status|install|inject|uninstall|migrate-legacy] [--st 酒馆目录] [--user 默认 default-user] [--root 后端程序目录] [--dry-run]');
process.exit(2);
