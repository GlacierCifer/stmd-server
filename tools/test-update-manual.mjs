/**
 * 手动模式后端更新自测：node tools/test-update-manual.mjs
 *
 * 用临时 git 裸仓库 + clone 造一次真正的 fast-forward：
 *   applyUpdate(..., { manual: true }) 会 git pull，然后调用仓库里的 install.mjs（不是 systemd 的 install.sh）。
 * install.mjs 用假脚本，只写 VERSION 和收到的参数，不碰真酒馆。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyUpdate } from '../services/plugins/tavern-tools/selfupdate.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stmd-update-manual-'));
const remote = path.join(tmp, 'remote.git');
const work = path.join(tmp, 'work');
const local = path.join(tmp, 'local');
const root = path.join(tmp, 'tools-root');
const stRoot = path.join(tmp, 'SillyTavern');
fs.mkdirSync(root, { recursive: true });
fs.mkdirSync(stRoot, { recursive: true });

function git(cwd, ...args) {
    return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }).trim();
}
function commit(cwd, message) {
    git(cwd, 'add', '-A');
    git(cwd, '-c', 'user.name=stmd-test', '-c', 'user.email=stmd-test@example.invalid', 'commit', '-m', message);
}

try {
    git(tmp, 'init', '--bare', '--initial-branch=main', remote);
    git(tmp, 'clone', remote, work);
    fs.writeFileSync(path.join(work, 'install.sh'), '#!/bin/sh\nexit 0\n');
    fs.writeFileSync(path.join(work, 'VERSION'), '0.8.45\n');
    fs.writeFileSync(path.join(work, 'install.mjs'), [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        'const args = process.argv.slice(2);',
        "const val = (name) => args[args.indexOf(name) + 1] || '';",
        'const root = val(\'--root\');',
        'const st = val(\'--st\');',
        "fs.mkdirSync(root, { recursive: true });",
        "fs.writeFileSync(path.join(root, 'VERSION'), fs.readFileSync(new URL('./VERSION', import.meta.url), 'utf8'));",
        "fs.writeFileSync(path.join(root, 'installed-args.json'), JSON.stringify({ args, st }), 'utf8');",
    ].join('\n'));
    commit(work, 'initial');
    git(work, 'push', 'origin', 'HEAD:main');
    git(tmp, 'clone', remote, local);

    // 远端再走一个提交（VERSION 0.8.46）
    fs.writeFileSync(path.join(work, 'VERSION'), '0.8.46\n');
    commit(work, 'bump 0.8.46');
    git(work, 'push', 'origin', 'HEAD:main');
    fs.writeFileSync(path.join(root, '.update.json'), JSON.stringify({ repoDir: local, version: '0.8.45' }));
    fs.writeFileSync(path.join(root, 'VERSION'), '0.8.45\n');

    const result = await applyUpdate(root, stRoot, 'tester', { dryRun: false, manual: true });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.after, '0.8.46');
    assert.equal(fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim(), '0.8.46');
    assert.equal(git(local, 'rev-parse', 'HEAD'), git(work, 'rev-parse', 'HEAD'));
    const installed = JSON.parse(fs.readFileSync(path.join(root, 'installed-args.json'), 'utf8'));
    assert.ok(installed.args.includes('--st') && installed.args.includes(stRoot));
    assert.ok(installed.args.includes('--user') && installed.args.includes('tester'));
    assert.ok(installed.args.includes('--root') && installed.args.includes(root));
    console.log('update manual\n  ok   git pull --ff-only + install.mjs 手动更新链通过');
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}
