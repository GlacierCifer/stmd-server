/**
 * safeFs 自测：node tools/test-safe-fs.mjs
 *
 * 只测「写完到底对不对」的那几件事：原子写 / 回读校验 / 覆盖前备份 / 同内容跳过 /
 * dry-run 不落盘 / 同文件并发不互相踩 / 删除进回收站 / 追加校验 / 回收站过期清理。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as safeFs from '../services/plugins/tavern-tools/safeFs.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stmd-safefs-'));
safeFs.configure({ root, dryRun: false });

let passed = 0;
// 用例先入队、最后串行 await：异步用例（并发写）不能和同步用例混在一起跑
const queue = [];
const test = (name, fn) => queue.push({ name, fn });
const tmpLeftovers = (dir) => fs.readdirSync(dir).filter((name) => name.includes('.safe-'));

console.log('safeFs');

test('原子写：内容一致，不留临时文件', () => {
    const file = path.join(root, 'a', 'x.txt');
    const out = safeFs.writeFileSync(file, 'hello');
    assert.equal(fs.readFileSync(file, 'utf8'), 'hello');
    assert.equal(out.bytes, 5);
    assert.deepEqual(tmpLeftovers(path.dirname(file)), []);
});

test('同内容再写一次：跳过（不制造假备份）', () => {
    const file = path.join(root, 'a', 'y.txt');
    safeFs.writeFileSync(file, 'same');
    const again = safeFs.writeFileSync(file, 'same');
    assert.equal(again.skipped, true);
});

test('覆盖前备份：旧的进 backup/safe-fs，新的落盘', () => {
    const file = path.join(root, 'a', 'z.txt');
    safeFs.writeFileSync(file, 'v1');
    const out = safeFs.writeFileSync(file, 'v2');
    assert.equal(fs.readFileSync(file, 'utf8'), 'v2');
    assert.ok(out.backup, '应该产生备份');
    assert.equal(fs.readFileSync(out.backup, 'utf8'), 'v1');
});

test('dry-run：一个字节都不写', () => {
    safeFs.configure({ root, dryRun: true });
    const file = path.join(root, 'a', 'dry.txt');
    const out = safeFs.writeFileSync(file, 'nope');
    safeFs.configure({ root, dryRun: false });
    assert.equal(out.dryRun, true);
    assert.equal(fs.existsSync(file), false);
});

test('异步写同一个文件：排队执行，最后内容完整、无残留', async () => {
    const file = path.join(root, 'b', 'race.txt');
    const results = await Promise.allSettled([
        safeFs.writeFile(file, 'A'.repeat(200000)),
        safeFs.writeFile(file, 'B'.repeat(200000)),
        safeFs.writeFile(file, 'C'.repeat(200000)),
    ]);
    assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'fulfilled', 'fulfilled']);
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(text.length, 200000);
    assert.ok(['A', 'B', 'C'].includes(text[0]));
    assert.deepEqual(tmpLeftovers(path.dirname(file)), []);
});

test('删除进回收站：原位置没了，回收站里有副本', () => {
    const file = path.join(root, 'c', 'junk.txt');
    safeFs.writeFileSync(file, 'x');
    const out = safeFs.removeFileSync(file, { label: 'junk' });
    assert.equal(fs.existsSync(file), false);
    assert.ok(out.trashed && fs.existsSync(out.trashed));
    assert.equal(fs.readFileSync(out.trashed, 'utf8'), 'x');
});

test('永久删除：不进回收站', () => {
    const file = path.join(root, 'c', 'gone.txt');
    safeFs.writeFileSync(file, 'x');
    const out = safeFs.removeFileSync(file, { permanent: true });
    assert.equal(out.deleted, true);
    assert.equal(fs.existsSync(file), false);
});

test('删不存在的文件：报 missing，不抛', () => {
    const out = safeFs.removeFileSync(path.join(root, 'nope.txt'));
    assert.equal(out.missing, true);
});

test('追加：写完核对尺寸', () => {
    const file = path.join(root, 'd', 'log.jsonl');
    safeFs.appendFileSync(file, 'one\n');
    safeFs.appendFileSync(file, 'two\n');
    assert.equal(fs.readFileSync(file, 'utf8'), 'one\ntwo\n');
});

test('回收站过期清理：老目录被删，新目录留着', () => {
    const oldDir = path.join(root, 'trash', '2020-01-01T00-00-00-000Z');
    const newDir = path.join(root, 'trash', '2999-01-01T00-00-00-000Z');
    fs.mkdirSync(oldDir, { recursive: true });
    fs.mkdirSync(newDir, { recursive: true });
    const past = Date.now() - 30 * 24 * 60 * 60 * 1000;
    fs.utimesSync(oldDir, past / 1000, past / 1000);
    const out = safeFs.pruneTrash();
    assert.ok(out.removed >= 1);
    assert.equal(fs.existsSync(oldDir), false);
    assert.equal(fs.existsSync(newDir), true);
});

for (const item of queue) {
    try {
        await item.fn();
        passed += 1;
        console.log(`  ok   ${item.name}`);
    } catch (error) {
        console.error(`  FAIL ${item.name}\n       ${error.message}`);
        process.exitCode = 1;
    }
}

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n${passed} 项通过`);

