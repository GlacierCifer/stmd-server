/**
 * 更新/卸载按钮的控制脚本自更新测试：node tools/test-control-sync.mjs
 *
 * 用临时 git 裸仓库模拟“本地干净且最新 / 落后一提交 / 离线 / 本地脏 / 分叉”。
 * 不访问网络。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { refreshControlRepo } from '../services/plugins/tavern-tools/selfupdate.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stmd-control-sync-'));
const remote = path.join(tmp, 'remote.git');
const work = path.join(tmp, 'work');
const local = path.join(tmp, 'local');
const root = path.join(tmp, 'tools-root');
fs.mkdirSync(root, { recursive: true });

function git(cwd, ...args) {
    return execFileSync('git', args, {
        cwd, encoding: 'utf8',
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }).trim();
}
function commit(cwd, message) {
    git(cwd, 'add', '-A');
    git(cwd, '-c', 'user.name=stmd-test', '-c', 'user.email=stmd-test@example.invalid', 'commit', '-m', message);
}
function writeVersion(dir, version) {
    fs.writeFileSync(path.join(dir, 'VERSION'), `${version}\n`);
    fs.writeFileSync(path.join(dir, 'install.sh'), '#!/bin/sh\nexit 0\n');
    fs.writeFileSync(path.join(dir, 'install.mjs'), '// fixture\n');
}

try {
    git(tmp, 'init', '--bare', '--initial-branch=main', remote);
    git(tmp, 'clone', remote, work);
    writeVersion(work, '0.8.65');
    commit(work, 'initial');
    git(work, 'push', 'origin', 'HEAD:main');
    git(tmp, 'clone', remote, local);
    fs.writeFileSync(path.join(root, '.update.json'), JSON.stringify({ repoDir: local, version: '0.8.65' }));

    const same = await refreshControlRepo(root, { force: true });
    assert.equal(same.ok, true);
    assert.equal(same.updated, false);
    assert.equal(same.offline, false);
    assert.equal(same.localVersion, '0.8.65');
    assert.equal(same.localHead, same.remoteHead);

    writeVersion(work, '0.8.66');
    fs.writeFileSync(path.join(work, 'NEW-FEATURE.txt'), 'new');
    commit(work, 'new helper commit');
    git(work, 'push', 'origin', 'HEAD:main');
    const behind = await refreshControlRepo(root, { force: true });
    assert.equal(behind.ok, true);
    assert.equal(behind.updated, true);
    assert.equal(behind.localVersion, '0.8.66');
    assert.equal(behind.remoteVersion, '0.8.66');
    assert.equal(fs.readFileSync(path.join(local, 'NEW-FEATURE.txt'), 'utf8'), 'new');

    const clean = await refreshControlRepo(root, { force: true });
    assert.equal(clean.updated, false);
    assert.equal(clean.offline, false);

    fs.appendFileSync(path.join(local, 'NEW-FEATURE.txt'), 'local edit');
    const dirty = await refreshControlRepo(root, { force: true });
    assert.equal(dirty.ok, false);
    assert.equal(dirty.reason, 'repo-dirty');
    git(local, 'checkout', '--', 'NEW-FEATURE.txt');

    writeVersion(work, '0.8.67');
    commit(work, 'remote ahead');
    git(work, 'push', 'origin', 'HEAD:main');
    writeVersion(local, '0.8.66-local');
    commit(local, 'local ahead');
    const diverged = await refreshControlRepo(root, { force: true });
    assert.equal(diverged.ok, false);
    assert.equal(diverged.reason, 'repo-diverged');
    assert.equal(fs.readFileSync(path.join(local, 'VERSION'), 'utf8').trim(), '0.8.66-local');

    git(local, 'reset', '--hard', 'HEAD~1');
    fs.appendFileSync(path.join(local, 'NEW-FEATURE.txt'), 'local edit');
    git(local, 'checkout', '--', 'NEW-FEATURE.txt');
    git(local, 'remote', 'set-url', 'origin', path.join(tmp, 'does-not-exist.git'));
    const offline = await refreshControlRepo(root, { force: true });
    assert.equal(offline.ok, true, '离线应继续使用现有本地脚本，而不是卡住/失败');
    assert.equal(offline.offline, true);
    assert.equal(offline.updated, false);

    console.log('control sync\n  ok   一致直接用 / 落后快进 / 离线用本地 / 脏改动与分叉不覆盖');
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}
