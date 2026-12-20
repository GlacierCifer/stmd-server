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
import { applyUpdate, checkUpdate } from '../services/plugins/tavern-tools/selfupdate.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stmd-update-manual-'));
const remote = path.join(tmp, 'remote.git');
const work = path.join(tmp, 'work');
const local = path.join(tmp, 'local');
const root = path.join(tmp, 'tools-root');
const stRoot = path.join(tmp, 'SillyTavern');
const frontRemote = path.join(tmp, 'front-remote.git');
const frontWork = path.join(tmp, 'front-work');
const frontLocal = path.join(stRoot, 'data', 'default-user', 'extensions', 'ST-Model-Display');
fs.mkdirSync(root, { recursive: true });
fs.mkdirSync(frontLocal, { recursive: true });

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
    fs.writeFileSync(path.join(work, 'CHANGELOG.md'), '## 0.8.45 — old\n\n- old backend change\n');
    commit(work, 'initial');
    git(work, 'push', 'origin', 'HEAD:main');
    git(tmp, 'clone', remote, local);

    // 远端再走一个提交（VERSION 0.8.46）
    fs.writeFileSync(path.join(work, 'VERSION'), '0.8.46\n');
    fs.writeFileSync(path.join(work, 'CHANGELOG.md'),
        '## 0.8.46 — new\n\n### 新功能\n\n- new backend change\n\n## 0.8.45 — old\n\n- old backend change\n');
    commit(work, 'bump 0.8.46');
    git(work, 'push', 'origin', 'HEAD:main');
    // 前端扩展也是 git 安装：更新时一起快进。
    git(tmp, 'init', '--bare', '--initial-branch=main', frontRemote);
    git(tmp, 'clone', frontRemote, frontWork);
    fs.writeFileSync(path.join(frontWork, 'manifest.json'), JSON.stringify({ version: '1.17.201' }));
    fs.writeFileSync(path.join(frontWork, 'CHANGELOG.md'), '## 1.17.201 — old\n\n- old front change\n');
    commit(frontWork, 'front 1.17.201');
    git(frontWork, 'push', 'origin', 'HEAD:main');
    git(tmp, 'clone', frontRemote, frontLocal);
    fs.writeFileSync(path.join(frontWork, 'manifest.json'), JSON.stringify({ version: '1.17.202' }));
    fs.writeFileSync(path.join(frontWork, 'CHANGELOG.md'),
        '## 1.17.202 — new\n\n### 修复\n\n- new front change\n\n## 1.17.201 — old\n\n- old front change\n');
    commit(frontWork, 'front 1.17.202');
    git(frontWork, 'push', 'origin', 'HEAD:main');
    fs.writeFileSync(path.join(root, '.update.json'), JSON.stringify({ repoDir: local, version: '0.8.45' }));
    fs.writeFileSync(path.join(root, 'VERSION'), '0.8.45\n');

    // 更新检查要同时报「后端落后」和「前端 extensions 仓库的 manifest 版本落后」。
    const check = await checkUpdate(root, stRoot);
    assert.equal(check.ok, true, JSON.stringify(check));
    assert.equal(check.local, '0.8.45');
    assert.equal(check.remoteVersion, '0.8.46');
    assert.equal(check.needsUpdate, true);
    assert.equal(check.frontends.length, 1);
    assert.equal(check.frontends[0].localVersion, '1.17.201');
    assert.equal(check.frontends[0].remoteVersion, '1.17.202');
    assert.equal(check.frontends[0].needsUpdate, true);
    assert.equal(check.frontNeedsUpdate, true);
    assert.equal(check.changes.length, 1);
    assert.equal(check.changes[0].version, '0.8.46');
    assert.match(check.changes[0].body, /new backend change/);
    assert.doesNotMatch(check.changes[0].body, /old backend change/);
    assert.equal(check.frontends[0].changes.length, 1);
    assert.equal(check.frontends[0].changes[0].version, '1.17.202');
    assert.match(check.frontends[0].changes[0].body, /new front change/);

    const preview = await applyUpdate(root, stRoot, 'tester', { dryRun: true, manual: true });
    assert.ok(preview.steps.some((step) => step.action === 'frontend'), '预览应说明前端也会一起更新');
    const result = await applyUpdate(root, stRoot, 'tester', { dryRun: false, manual: true });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.after, '0.8.46');
    assert.equal(fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim(), '0.8.46');
    assert.equal(git(local, 'rev-parse', 'HEAD'), git(work, 'rev-parse', 'HEAD'));
    const installed = JSON.parse(fs.readFileSync(path.join(root, 'installed-args.json'), 'utf8'));
    assert.ok(installed.args.includes('--st') && installed.args.includes(stRoot));
    assert.ok(installed.args.includes('--user') && installed.args.includes('tester'));
    assert.ok(installed.args.includes('--root') && installed.args.includes(root));
    assert.equal(result.frontends.found, 1);
    assert.equal(result.frontends.failed, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(frontLocal, 'manifest.json'), 'utf8')).version, '1.17.202');
    console.log('update manual\n  ok   git pull --ff-only + install.mjs 手动更新链通过');
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}
