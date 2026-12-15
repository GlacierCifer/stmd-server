#!/usr/bin/env node
/**
 * tavern-avatar 安装/卸载/状态。所有动作都可逆。
 *
 *   node cli.mjs install     建目录 + 符号链接 + 生成一次（然后重启酒馆加载插件）
 *   node cli.mjs uninstall   删符号链接 + 删派生图 + 删插件自己（重启酒馆即回原版）
 *   node cli.mjs status      看现在什么状态
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PATHS, ST_ROOT, run, removeFrontendScript } from './index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = new Set(process.argv.slice(2));
const cmd = process.argv[2] || 'status';

function pyOk() {
    const r = spawnSync(process.env.TT_AVATAR_PY || process.env.TT_PYTHON || 'python3', ['-c', 'import PIL, sys; print(PIL.__version__)'], { encoding: 'utf8' });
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
    console.log('SillyTavern :', ST_ROOT);
    console.log('characters  :', cards, count(cards), 'cards');
    console.log('avatar data :', out, `${count(out)} files, ${(s.display / 1048576).toFixed(1)}MB display + ${(s.big / 1048576).toFixed(1)}MB big`);
    console.log('public link :', link, linked);
    const py = pyOk();
    console.log('python/PIL  :', py.ok ? py.out : 'MISSING');

    const result = spawnSync(process.env.TT_AVATAR_PY || process.env.TT_PYTHON || 'python3', [PATHS().py, '--check'], {
        encoding: 'utf8',
        env: { ...process.env, TT_ST: ST_ROOT, TT_AVATAR_OUT: PATHS().out },
    });
    console.log('sync        :', (result.stdout || '').trim() || (result.stderr || '').trim());
    return 0;
}

async function install() {
    const py = pyOk();
    if (!py.ok) {
        console.error('缺 pillow：apt-get install -y python3-pil');
        return 1;
    }
    const { out, link } = PATHS();
    try { if (fs.lstatSync(out).isSymbolicLink()) fs.unlinkSync(out); } catch { /* 不存在 */ }
    fs.mkdirSync(path.join(out, 'big'), { recursive: true });
    let needLink = true;
    try { needLink = !(fs.lstatSync(link).isSymbolicLink() && fs.readlinkSync(link) === out); } catch { needLink = true; }
    if (needLink) {
        try { fs.rmSync(link, { recursive: true, force: true }); } catch { /* noop */ }
        try { fs.symlinkSync(out, link, 'dir'); } catch (err) { console.error('symlink 失败：', err.message); return 1; }
    }

    console.log('生成派生图（首次 1–2 分钟，之后增量 <1s）…');
    const result = await run(['--all', '--prune']);
    console.log(result.output.split('\n').slice(-2).join('\n'));
    console.log('\n完成。重启酒馆让插件生效：supervisorctl restart <酒馆程序名>');
    return result.code === 0 ? 0 : 1;
}

function uninstall() {
    const { out, link } = PATHS();
    // 先摘掉 index.html 里注入的那行前端脚本，否则插件删了页面会一直 404
    try {
        removeFrontendScript();
    } catch (err) {
        console.warn('摘除 index.html 注入失败：', err.message);
    }
    try { fs.rmSync(link, { recursive: true, force: true }); } catch { /* noop */ }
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
    console.log('现在重启酒馆，然后删除插件目录：rm -rf', HERE);
    if (args.has('--self')) {
        try {
            process.chdir('/');
            fs.rmSync(HERE, { recursive: true, force: true });
            console.log('插件目录已删除');
        } catch (err) {
            console.error('插件目录删不掉，手动 rm -rf：', err.message);
        }
    }
    return 0;
}

if (cmd === 'install') process.exit(await install());
if (cmd === 'uninstall') process.exit(uninstall());
if (cmd === 'status') process.exit(status());
console.log('用法: node cli.mjs [install|uninstall|status]');
process.exit(2);
