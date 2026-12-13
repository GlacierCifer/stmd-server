/**
 * 备份清理自测：数消息数 + 「读不出的备份不能当重复份永久删」。
 *
 * 用法：node tools/test-backups.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { countMessages, planPrune, scanBackups } from '../services/plugins/tavern-tools/backups.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stmd-bak-'));
let passed = 0;
const test = (name, fn) => {
    try {
        fn();
        passed += 1;
        console.log(`  ok   ${name}`);
    } catch (error) {
        console.error(`  FAIL ${name}\n       ${error.message}`);
        process.exitCode = 1;
    }
};

console.log('backups');

test('消息数 = 行数 - 1（第一行是元数据）', () => {
    const file = path.join(tmp, 'chat_a_20260101-000000.jsonl');
    fs.writeFileSync(file, '{}\n{"m":1}\n{"m":2}\n', 'utf8');
    assert.equal(countMessages(file), 2);
});

test('最后一行没有换行也要算一条', () => {
    const file = path.join(tmp, 'chat_b_20260101-000000.jsonl');
    fs.writeFileSync(file, '{}\n{"m":1}', 'utf8');
    assert.equal(countMessages(file), 1);
});

test('扫目录只认 chat_<key>_<时间戳>.jsonl', () => {
    fs.writeFileSync(path.join(tmp, 'notes.jsonl'), '{}\n', 'utf8');
    const groups = scanBackups(tmp);
    assert.deepEqual([...groups.keys()].sort(), ['a', 'b']);
});

test('读不出消息数的备份不能因为「长度相同」被永久删', () => {
    // countMessages 读失败返回 -1；旧逻辑会把第二份起当成「重复长度」删掉
    const entries = [0, 1, 2].map((i) => ({
        name: `chat_k_2026010${i + 1}-000000.jsonl`,
        key: 'k',
        path: path.join(tmp, `k${i}.jsonl`),
        mtime: 1000 - i * 100,
        size: 10,
        messages: -1,
    }));
    const plan = planPrune(new Map([['k', entries]]), { keep: 1, minAgeMs: 0, now: 100000 });
    assert.deepEqual(plan.toDelete, [], '一份都不能删');
    assert.equal(plan.chats[0].kept, 3);
});

test('正常去重：同消息数的旧份删掉，新的保留', () => {
    const entries = [
        { name: 'a', key: 'k', path: '/a', mtime: 3000, size: 10, messages: 5 },
        { name: 'b', key: 'k', path: '/b', mtime: 2000, size: 10, messages: 5 },
        { name: 'c', key: 'k', path: '/c', mtime: 1000, size: 10, messages: 4 },
    ];
    const plan = planPrune(new Map([['k', entries]]), { keep: 5, minAgeMs: 0, now: 100000 });
    assert.deepEqual(plan.toDelete.map((file) => file.name), ['b']);
    assert.equal(plan.savedBytes, 10);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed}/5 项通过`);
