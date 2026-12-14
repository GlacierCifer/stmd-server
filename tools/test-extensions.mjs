/**
 * extensions 自测：node tools/test-extensions.mjs
 *
 * 盯的是「预估别骗人」这件事：
 *   - 松散对象体积 = gc 的保守预估；
 *   - 已经是浅克隆的仓库，裁历史必须报 0（以前会报几十 MB）；
 *   - safeMB = 松散对象 + 垃圾文件；
 *   - 名字白名单、路径不出根、dry-run 不落盘。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { listExtensions, resolveExtension, scan, clean } from '../services/plugins/tavern-tools/extensions.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stmd-ext-'));
const stRoot = path.join(root, 'st');
const userDir = 'tester';
const userExt = path.join(stRoot, 'data', userDir, 'extensions');
const globalExt = path.join(stRoot, 'public', 'scripts', 'extensions');
fs.mkdirSync(userExt, { recursive: true });
fs.mkdirSync(globalExt, { recursive: true });

const git = (dir, ...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: dir, stdio: 'pipe' });
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

let passed = 0;
const queue = [];
const test = (name, fn) => queue.push({ name, fn });

console.log('extensions.mjs');

// ── 1. 普通目录：没有 git，只有垃圾文件
const plain = path.join(userExt, 'PlainExt');
write(path.join(plain, 'index.js'), 'x'.repeat(2048));
// 200 KB：MB 保留两位小数，太小的文件会被抹成 0.00，测不出分类是否生效
write(path.join(plain, 'old.js.bak'), 'y'.repeat(200_000));

// ── 2. 完整克隆：有松散对象（未 gc），历史里还塞了个 64 KB 的大文件
const sourceRepo = path.join(root, 'source');
fs.mkdirSync(sourceRepo, { recursive: true });
git(sourceRepo, 'init', '-q', '-b', 'main');
write(path.join(sourceRepo, 'index.js'), 'v1');
git(sourceRepo, 'add', '-A');
git(sourceRepo, 'commit', '-qm', 'v1');
write(path.join(sourceRepo, 'bundle.js'), 'b'.repeat(65536));
git(sourceRepo, 'add', '-A');
git(sourceRepo, 'commit', '-qm', 'v2');
const fullRepo = path.join(userExt, 'FullExt');
execFileSync('git', ['clone', '-q', '--no-local', sourceRepo, fullRepo], { stdio: 'pipe' });

// ── 3. 浅克隆：depth=1，没有历史可裁
const shallowRepo = path.join(userExt, 'ShallowExt');
execFileSync('git', ['clone', '-q', '--depth=1', '--no-local', `file://${sourceRepo}`, shallowRepo], { stdio: 'pipe' });

// ── 4. 全局目录下的内置扩展（非 git）不应该出现在列表里
write(path.join(globalExt, 'assets', 'manifest.json'), '{}');

// ── 5. 只在本地 commit 过、还没 gc 的仓库：全是松散对象（clone 出来的仓库则是打包好的）
//      内容用随机字节：可压缩的东西压完只剩几 KB，count-objects 的 size 会取整成 0，测不出东西
const looseRepo = path.join(userExt, 'LooseExt');
fs.mkdirSync(looseRepo, { recursive: true });
git(looseRepo, 'init', '-q', '-b', 'main');
fs.writeFileSync(path.join(looseRepo, 'blob.bin'), randomBytes(3 * 1024 * 1024));
git(looseRepo, 'add', '-A');
git(looseRepo, 'commit', '-qm', 'only');

test('列表：用户目录全列出，全局只列 git 仓库', () => {
    const list = listExtensions(stRoot, userDir);
    const names = list.map((item) => item.name);
    assert.ok(names.includes('PlainExt'));
    assert.ok(names.includes('FullExt'));
    assert.ok(names.includes('LooseExt'));
    assert.ok(!names.includes('assets'), '全局非 git 目录不该列出');
});

test('名字白名单：.. 和斜杠一律拒绝', () => {
    assert.equal(resolveExtension(stRoot, userDir, '..'), null);
    assert.equal(resolveExtension(stRoot, userDir, '../source'), null);
    assert.equal(resolveExtension(stRoot, userDir, 'FullExt/../FullExt'), null);
    assert.ok(resolveExtension(stRoot, userDir, 'FullExt'));
});

test('非 git 目录：垃圾文件算进 safeMB', async () => {
    const report = await scan(stRoot, userDir, 'PlainExt');
    assert.equal(report.ok, true);
    assert.equal(report.isRepo, false);
    assert.equal(report.estimate.gcMB, 0);
    assert.equal(report.estimate.shallowMB, 0);
    assert.ok(report.estimate.junkMB > 0, '不应该把 .bak 算成源码');
    assert.equal(report.estimate.safeMB, Number((report.estimate.gcMB + report.estimate.junkMB).toFixed(2)));
    assert.ok(report.junkExamples.some((name) => name.endsWith('old.js.bak')));
});

test('clone 出来的仓库：没有松散对象就不报可省', async () => {
    const report = await scan(stRoot, userDir, 'FullExt');
    assert.equal(report.ok, true);
    assert.equal(report.isRepo, true);
    assert.equal(report.git.shallow, false);
    assert.ok(Number(report.git.sizeKB) < Number(report.git.inPackKB), 'clone 之后对象应该在 pack 里');
    assert.ok(report.estimate.gcMB <= report.parts.gitMB, '预估不能超过 git 目录本身');
    assert.equal(report.estimate.safeMB, Number((report.estimate.gcMB + report.estimate.junkMB).toFixed(2)));
});

test('全是松散对象的仓库：给出非零预估，且不超过 git 目录', async () => {
    const report = await scan(stRoot, userDir, 'LooseExt');
    assert.equal(report.ok, true);
    assert.ok(Number(report.git.sizeKB) > 0, '应该有松散对象');
    assert.ok(report.estimate.gcMB > 0, '有松散对象就要给出非零预估');
    // 松散对象按磁盘块算，可能比 .git 的 apparent size 还大 → 必须夹到 git 目录以内，
    // 否则面板上会出现「安全可省」大于「总体积」的鬼话
    assert.ok(report.estimate.gcMB <= report.parts.gitMB, `gcMB=${report.estimate.gcMB} gitMB=${report.parts.gitMB}`);
    assert.equal(report.estimate.safeMB, Number((report.estimate.gcMB + report.estimate.junkMB).toFixed(2)));
});

test('浅克隆：裁历史预估必须是 0', async () => {
    const report = await scan(stRoot, userDir, 'ShallowExt');
    assert.equal(report.ok, true);
    assert.equal(report.git.shallow, true);
    assert.equal(report.estimate.shallowMB, 0, 'depth=1 的仓库没有历史可裁');
});

test('dry-run 清理什么都不删', async () => {
    const before = fs.existsSync(path.join(plain, 'old.js.bak'));
    const report = await clean(stRoot, userDir, 'PlainExt', ['junk'], { dryRun: true });
    assert.equal(report.ok, true);
    assert.equal(fs.existsSync(path.join(plain, 'old.js.bak')), before, 'dry-run 不能真删');
    assert.equal(report.savedMB, 0, 'dry-run 省下的应该是 0');
});

test('不存在的扩展：not-found，不抛', async () => {
    const report = await scan(stRoot, userDir, 'NoSuchExt');
    assert.equal(report.ok, false);
    assert.equal(report.reason, 'not-found');
});

for (const { name, fn } of queue) {
    try {
        await fn();
        passed += 1;
        console.log(`  ok  ${name}`);
    } catch (error) {
        console.log(`  FAIL  ${name}\n        ${error.message}`);
    }
}

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n${passed}/${queue.length} 通过`);
process.exit(passed === queue.length ? 0 : 1);
