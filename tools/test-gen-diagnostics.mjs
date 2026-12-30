/**
 * 恢复诊断账本自测：node tools/test-gen-diagnostics.mjs
 *
 * 盯住：字段白名单 / 脱敏（正文、聊天标题、token、headers 等不落盘）、截断、批次上限、
 * 滚动上限与 7 天保留、重启加载与坏文件跳过、list 上限、写入失败不影响主流程。
 * 只用临时目录，不碰真实 /opt 或仓库路径。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    configure, record, ingest, list, captureSummary,
} from '../services/plugins/tavern-tools/gen-diagnostics.mjs';

const roots = [];
let passed = 0;
function freshDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-diag-'));
    roots.push(dir);
    return dir;
}
function test(name, fn) {
    try {
        fn();
        passed += 1;
        console.log(`  ok   ${name}`);
    } catch (error) {
        console.error(`  FAIL ${name}\n       ${error.message}`);
        process.exitCode = 1;
    }
}
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

test('服务端事件：白名单过滤、忽略伪造 source/at、不保存正文/聊天标题/token/headers', () => {
    const dir = freshDir();
    configure(dir);
    const before = Date.now();
    const accepted = record({
        kind: 'proxy-start',
        id: 'id-1',
        type: 'normal',
        index: 2,
        ok: true,
        text: '秘密聊天正文',
        mes: '秘密',
        content: 'x',
        prompt: 'p',
        chat: '秘密聊天标题',
        chatId: 'chat-id',
        name: '角色名',
        headers: { authorization: 'Bearer secret' },
        token: 'tok',
        apiKey: 'sk-secret',
        source: 'client',
        at: '2000-01-01T00:00:00.000Z',
        nested: { text: 'x' },
    });
    assert.equal(accepted, true);
    const events = list();
    assert.equal(events.length, 1);
    const event = events[0];
    assert.equal(event.source, 'server');
    assert.equal(event.kind, 'proxy-start');
    assert.equal(event.id, 'id-1');
    assert.equal(event.type, 'normal');
    assert.equal(event.index, 2);
    assert.equal(event.ok, true);
    assert.ok(Date.parse(event.at) >= before - 1000 && Date.parse(event.at) <= Date.now() + 1000, 'at 应使用服务器时间');
    for (const key of ['text', 'mes', 'content', 'prompt', 'chat', 'chatId', 'name', 'headers', 'token', 'apiKey', 'nested', 'receivedAt']) {
        assert.equal(has(event, key), false, `不能保存字段 ${key}`);
    }
    // 落盘文件里同样没有敏感字段
    const rawFile = fs.readFileSync(path.join(dir, 'gen-events.jsonl'), 'utf8');
    for (const secret of ['秘密聊天正文', '秘密聊天标题', 'Bearer secret', 'tok', 'sk-secret', '角色名']) {
        assert.equal(rawFile.includes(secret), false, `文件里不能出现 ${secret}`);
    }
});

test('截断、控制字符与类型校验：超长截断，数字/布尔不接受字符串', () => {
    const dir = freshDir();
    configure(dir);
    record({
        kind: 'k'.repeat(80),
        id: 'i'.repeat(100),
        reason: 'a\nb\u0000c\u2028d',
        errorName: 'e'.repeat(100),
        userAgent: 'u'.repeat(1000),
        index: '5',
        attempt: 3,
        httpStatus: 200,
        elapsedMs: 12.5,
        ok: 'true',
        saved: false,
        unknownField: 'drop-me',
    });
    record({ kind: 'nan-fields', index: Number.NaN, elapsedMs: Number.POSITIVE_INFINITY, ok: 1 });
    assert.equal(record({ text: '没有 kind' }), false);
    assert.equal(record(null), false);
    const events = list();
    assert.equal(events.length, 2);
    const event = events[0];
    assert.equal(event.kind.length, 40);
    assert.equal(event.id.length, 64);
    assert.equal(event.reason, 'abcd');
    assert.equal(event.errorName.length, 48);
    assert.equal(event.userAgent.length, 320);
    assert.equal(has(event, 'index'), false, '数字字段不接受字符串');
    assert.equal(has(event, 'ok'), false, '布尔字段不接受字符串');
    assert.equal(event.attempt, 3);
    assert.equal(event.httpStatus, 200);
    assert.equal(event.elapsedMs, 12.5);
    assert.equal(event.saved, false);
    assert.equal(has(event, 'unknownField'), false);
    const second = events[1];
    assert.equal(has(second, 'index'), false);
    assert.equal(has(second, 'elapsedMs'), false);
    assert.equal(has(second, 'ok'), false);
});

test('客户端 ingest：source 固定 client、合法 at 用客户端时间、非法 at 回退服务器时间并补 receivedAt', () => {
    const dir = freshDir();
    configure(dir);
    const now = Date.now();
    const clientAt = new Date(now - 5000).toISOString();
    const accepted = ingest([
        {
            kind: 'session', at: clientAt, browser: 'Chrome', browserVersion: '131', screenW: 390, dpr: 3,
            text: '秘密正文', chat: '秘密标题', token: 'tok', headers: { cookie: 'x' }, source: 'server',
        },
        { kind: 'no-at', at: 'not-a-date', reason: 'bad-time' },
        { kind: '', reason: 'no-kind' },
        'not-an-object',
    ]);
    assert.equal(accepted, 2);
    const events = list();
    assert.equal(events.length, 2);
    const session = events.find((event) => event.kind === 'session');
    assert.equal(session.source, 'client');
    assert.equal(session.at, clientAt);
    assert.equal(session.browser, 'Chrome');
    assert.equal(session.screenW, 390);
    assert.equal(session.dpr, 3);
    assert.ok(Number.isFinite(Date.parse(session.receivedAt)));
    for (const key of ['text', 'chat', 'token', 'headers']) assert.equal(has(session, key), false, `不能保存 ${key}`);
    const fallback = events.find((event) => event.kind === 'no-at');
    assert.ok(Math.abs(Date.parse(fallback.at) - now) < 2000, '非法客户端时间应回退服务器时间');
    assert.ok(Number.isFinite(Date.parse(fallback.receivedAt)));
    // 未来超过 24h 的时间同样视为不合法
    ingest([{ kind: 'future', at: new Date(now + 48 * 3600 * 1000).toISOString() }]);
    const future = list().find((event) => event.kind === 'future');
    assert.ok(Math.abs(Date.parse(future.at) - Date.now()) < 2000);
});

test('批次上限：一次最多 50 条客户端事件', () => {
    const dir = freshDir();
    configure(dir);
    const at = new Date().toISOString();
    const many = Array.from({ length: 60 }, (_, i) => ({ kind: 'batch', reason: `r${i}`, at }));
    assert.equal(ingest(many), 50);
    const events = list({ limit: 1000 });
    assert.equal(events.length, 50);
    assert.deepEqual(events.map((event) => event.reason), Array.from({ length: 50 }, (_, i) => `r${i}`));
});

test('滚动上限：最多约 500 条/文件；list 默认 300、最大 1000、按时间正序', () => {
    const dir = freshDir();
    configure(dir);
    for (let i = 0; i < 505; i += 1) record({ kind: 'spam', index: i });
    const file = path.join(dir, 'gen-events.jsonl');
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    assert.equal(lines.length, 500, '文件最多约 500 条，超出紧凑重写');
    const defaultList = list();
    assert.equal(defaultList.length, 300);
    assert.equal(defaultList[0].index, 205);
    assert.equal(defaultList[defaultList.length - 1].index, 504);
    const all = list({ limit: 2000 });
    assert.equal(all.length, 500, 'list 上限不是无限');
    for (let i = 1; i < all.length; i += 1) {
        assert.ok(Date.parse(all[i - 1].at) <= Date.parse(all[i].at), '必须按时间正序');
    }
    assert.deepEqual(list({ limit: 2 }).map((event) => event.index), [503, 504]);
    assert.equal(list({ limit: -1 }).length, 300, '非法 limit 回退默认 300');
    assert.equal(list({ limit: 'abc' }).length, 300);
});

test('重启加载：保留最近事件、跳过坏行与过期事件、重新脱敏并紧凑重写', () => {
    const dir = freshDir();
    const now = Date.now();
    const oldAt = new Date(now - 8 * 24 * 60 * 60 * 1000).toISOString();
    const recentAt = new Date(now - 60_000).toISOString();
    const clientAt = new Date(now - 1000).toISOString();
    const receivedAt = new Date(now - 900).toISOString();
    const lines = [
        JSON.stringify({ at: oldAt, source: 'server', kind: 'old', id: 'old', text: '秘密' }),
        JSON.stringify({ at: recentAt, source: 'server', kind: 'new', id: 'new', text: '秘密正文', chat: '秘密标题', reason: 'ok', index: 3 }),
        JSON.stringify({ at: clientAt, source: 'client', kind: 'client-ev', id: 'c1', receivedAt, browser: 'Safari', token: 'tok' }),
        '{broken',
        JSON.stringify({ at: 'bad-date', source: 'server', kind: 'bad-at' }),
        JSON.stringify({ at: recentAt, source: 'weird', kind: 'bad-source' }),
    ];
    fs.writeFileSync(path.join(dir, 'gen-events.jsonl'), `${lines.join('\n')}\n`, 'utf8');
    configure(dir);
    const events = list();
    assert.deepEqual(events.map((event) => event.kind), ['new', 'client-ev']);
    assert.equal(events[0].source, 'server');
    assert.equal(has(events[0], 'text'), false);
    assert.equal(has(events[0], 'chat'), false);
    assert.equal(events[1].source, 'client');
    assert.equal(events[1].browser, 'Safari');
    assert.equal(events[1].receivedAt, receivedAt);
    assert.equal(has(events[1], 'token'), false);
    const compacted = fs.readFileSync(path.join(dir, 'gen-events.jsonl'), 'utf8').trim().split('\n');
    assert.equal(compacted.length, 2, '坏行/过期事件应在加载时被紧凑重写掉');

    // 再次 configure 模拟重启：仍能读到
    configure(dir);
    assert.deepEqual(list().map((event) => event.kind), ['new', 'client-ev']);
    // 重启后追加新事件
    record({ kind: 'after-restart', id: 'a1' });
    assert.deepEqual(list().map((event) => event.kind), ['new', 'client-ev', 'after-restart']);
});

test('写入失败不影响主流程：内存账本仍可查', () => {
    const dir = freshDir();
    const blocker = path.join(dir, 'not-a-dir');
    fs.writeFileSync(blocker, 'x', 'utf8');
    configure(blocker);
    assert.doesNotThrow(() => record({ kind: 'still-works', id: 'mem-1' }));
    const events = list();
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'still-works');
});

test('captureSummary：只输出脱敏摘要字段，不含正文/思维链/聊天/角色/meta/头像', () => {
    const summary = captureSummary({
        id: 'cap-1',
        status: 'ok',
        type: 'chat',
        startedAt: 100,
        finishedAt: 200,
        backendCommitted: true,
        committedAt: 300,
        committedIndex: 4,
        persisted: true,
        text: '秘密正文',
        reasoning: '秘密思维',
        chat: '秘密聊天标题',
        name: '角色名',
        meta: { type: 'normal', index: 2, prevFp: 'fp', speaker: { avatar: 'Alice.png' } },
    });
    assert.deepEqual(Object.keys(summary).sort(), [
        'backendCommitted', 'committedAt', 'committedIndex', 'finishedAt', 'id', 'index',
        'metaType', 'persisted', 'reasoningLength', 'startedAt', 'status', 'textLength', 'type',
    ]);
    assert.equal(summary.textLength, 4);
    assert.equal(summary.reasoningLength, 4);
    assert.equal(summary.metaType, 'normal');
    assert.equal(summary.index, 2);
    for (const key of ['text', 'reasoning', 'chat', 'name', 'meta', 'avatar']) {
        assert.equal(has(summary, key), false, `摘要不能带 ${key}`);
    }
    assert.equal(captureSummary(null), null);
});

console.log(`\n${passed} 项通过`);
for (const dir of roots) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}
