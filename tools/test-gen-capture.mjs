/**
 * 生成捕获自测：node tools/test-gen-capture.mjs
 *
 * 覆盖：SSE 的 delta.content / choices[0].text / 非流式 JSON；UTF-8 被 chunk 边界切开；
 * 捕获文件落盘与读回。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    createCapture, get, configure, setChat, listByChat, setMeta, removeCapture, save,
    claimCapture, releaseClaim, claimState, rawInfo, readRawFrom, markCommitted,
    decideProxyFailure, listStored,
} from '../services/plugins/tavern-tools/gen-capture.mjs';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-gen-'));
configure(DIR);

let passed = 0;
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

test('SSE 捕获：汉字被 chunk 从中间切开也不产生 U+FFFD', () => {
    const id = 'split-utf8';
    const cap = createCapture(id, 'chat');
    const buf = Buffer.from('data: {"choices":[{"delta":{"content":"你好，世界"}}]}\n\n', 'utf8');
    const at = buf.indexOf(Buffer.from('你'));
    assert.ok(at > 0);
    cap.push(buf.subarray(0, at + 1)); // 切在“你”的 3 个字节中间
    cap.push(buf.subarray(at + 1));
    cap.finish('ok');
    const got = get(id);
    assert.equal(got.text, '你好，世界');
    assert.equal(got.text.includes('\ufffd'), false);
});

test('Text Completion 的 SSE（choices[0].text）也按 SSE 捕获', () => {
    const id = 'text-sse';
    const cap = createCapture(id, 'chat');
    cap.push(Buffer.from('data: {"choices":[{"text":"半句"}]}\n\ndata: {"choices":[{"text":"完整"}]}\n\ndata: [DONE]\n\n', 'utf8'));
    cap.finish('ok');
    assert.equal(get(id).text, '半句完整');
});

test('非流式 JSON 的 choices[0].text 在 finish 时兜底取正文', () => {
    const id = 'text-json';
    const cap = createCapture(id, 'chat');
    cap.push(Buffer.from('{"choices":[{"text":"非流式正文"}]}', 'utf8'));
    cap.finish('ok');
    assert.equal(get(id).text, '非流式正文');
});

test('捕获落盘后按 id 读回', () => {
    const id = 'persisted';
    const cap = createCapture(id, 'chat');
    cap.push(Buffer.from('data: {"choices":[{"delta":{"content":"落盘正文"}}]}\n\n', 'utf8'));
    cap.finish('ok');
    const file = path.join(DIR, `${id}.json`);
    assert.equal(fs.existsSync(file), true);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).text, '落盘正文');
    assert.equal(get(id).text, '落盘正文');
});

test('SSE 的 reasoning_content 单独捕获并落盘（不混进正文）', () => {
    const id = 'reasoning-sse';
    const cap = createCapture(id, 'chat');
    cap.push(Buffer.from('data: {"choices":[{"delta":{"reasoning_content":"先想"}}]}\n\ndata: {"choices":[{"delta":{"reasoning_content":"再想"}}]}\n\ndata: {"choices":[{"delta":{"content":"最终正文"}}]}\n\n', 'utf8'));
    cap.finish('ok');
    const got = get(id);
    assert.equal(got.text, '最终正文');
    assert.equal(got.reasoning, '先想再想');
    assert.equal(typeof got.reasoningDuration, 'number');
    const disk = JSON.parse(fs.readFileSync(path.join(DIR, `${id}.json`), 'utf8'));
    assert.equal(disk.reasoning, '先想再想');
});

test('同一聊天开新一轮生成时，旧捕获仍保留（前端还没恢复也不丢）', () => {
    const first = createCapture('ring-1', 'chat');
    first.push(Buffer.from('data: {"choices":[{"delta":{"content":"第一轮回复"}}]}\n\n', 'utf8'));
    first.finish('ok');
    setChat('ring-1', '聊天A');
    const second = createCapture('ring-2', 'chat');
    second.push(Buffer.from('data: {"choices":[{"delta":{"content":"第二轮回复"}}]}\n\n', 'utf8'));
    second.finish('ok');
    setChat('ring-2', '聊天A');
    const items = listByChat('聊天A').map((item) => item.id);
    assert.deepEqual(items.slice(-2), ['ring-1', 'ring-2']);
    assert.equal(fs.existsSync(path.join(DIR, 'ring-1.json')), true);
});

test('生成类型与锚点元数据随捕获落盘/读回（服务端只缓存，不写聊天文件）', () => {
    const id = 'meta-1';
    const cap = createCapture(id, 'chat');
    const meta = { type: 'continue', index: 2, prevFp: 'abc', targetFp: 'def', group: 'g1' };
    setMeta(id, { chat: '聊天A', name: '角色', api: 'openai', model: 'm', mode: 'continue', meta });
    cap.push(Buffer.from('data: {"choices":[{"delta":{"content":"续写内容"}}]}\n\n', 'utf8'));
    cap.finish('ok');
    save(id);
    const got = get(id);
    assert.equal(got.mode, 'continue');
    assert.deepEqual(got.meta, meta);
    const disk = JSON.parse(fs.readFileSync(path.join(DIR, `${id}.json`), 'utf8'));
    assert.equal(disk.mode, 'continue');
    assert.deepEqual(disk.meta, meta);
    assert.equal(disk.chat, '聊天A');
});

test('ack 删除捕获文件与聊天索引；没确认前捕获一直可读', () => {
    const id = 'ack-1';
    const cap = createCapture(id, 'chat');
    cap.push(Buffer.from('data: {"choices":[{"delta":{"content":"待确认回复"}}]}\n\n', 'utf8'));
    cap.finish('ok');
    setChat(id, '聊天B');
    assert.equal(listByChat('聊天B').some((item) => item.id === id), true);
    assert.equal(get(id)?.text, '待确认回复');
    assert.equal(removeCapture(id), true);
    assert.equal(get(id), null);
    assert.equal(fs.existsSync(path.join(DIR, `${id}.json`)), false);
    assert.equal(listByChat('聊天B').some((item) => item.id === id), false);
});

test('写回认领：同一捕获同时只允许一个客户端写；租约释放/过期后可接手', () => {
    const id = 'claim-1';
    const cap = createCapture(id, 'chat');
    cap.push(Buffer.from('data: {"choices":[{"delta":{"content":"认领测试回复"}}]}\n\n', 'utf8'));
    // 还在生成中不能认领
    assert.equal(claimCapture(id, 'client-a').reason, 'not-ready');
    cap.finish('ok');
    const a = claimCapture(id, 'client-a', 30000);
    assert.equal(a.ok, true);
    assert.equal(claimState(id).client, 'client-a');
    const b = claimCapture(id, 'client-b', 30000);
    assert.equal(b.ok, false);
    assert.equal(b.reason, 'claimed', '别的客户端在写时不能再写');
    assert.equal(claimCapture(id, 'client-a', 30000).ok, true, '持有者可以续租');
    assert.equal(releaseClaim(id, 'client-b'), false, '不能释放别人的租约');
    assert.equal(releaseClaim(id, 'client-a'), true);
    assert.equal(claimCapture(id, 'client-b', 30000).ok, true, '释放后别的客户端可接手');
    assert.equal(removeCapture(id), true);
    assert.equal(claimState(id), null, 'ack 删除捕获时租约一起清掉');
});

test('原始 SSE 字节缓存：按 offset 续读、结束时仍在、ack/更新模式时释放', () => {
    const id = 'raw-1';
    const cap = createCapture(id, 'chat');
    setMeta(id, { chat: '聊天C', mode: 'normal', meta: { type: 'normal', index: 0 } });
    const a = Buffer.from('data: {"choices":[{"delta":{"content":"你');
    const b = Buffer.from('好"}}]}\n\ndata: [DONE]\n\n');
    cap.push(a);
    cap.push(b);
    assert.equal(rawInfo(id).available, true);
    assert.equal(rawInfo(id).bytes, a.length + b.length);
    const tail = readRawFrom(id, a.length);
    assert.equal(tail.toString('utf8'), b.toString('utf8'), '从已交付字节处继续读');
    assert.equal(readRawFrom(id, a.length + b.length).length, 0);
    cap.finish('ok');
    assert.equal(rawInfo(id).available, true, '结束后仍短暂保留，供页面重连续上最后一段');
    assert.equal(removeCapture(id), true);
    assert.equal(rawInfo(id).available, false, 'ack 删除捕获时原始缓存一起释放');
});

test('出错/停止但已有内容的捕获也允许认领写回（不再卡在 not-ready）', () => {
    const id = 'claim-stopped-1';
    const cap = createCapture(id, 'chat');
    cap.push(Buffer.from('data: {"choices":[{"delta":{"content":"半截回复"}}]}\n\n', 'utf8'));
    cap.finish('stopped');
    assert.equal(claimCapture(id, 'client-s', 30000).ok, true);
    assert.equal(releaseClaim(id, 'client-s'), true);
    assert.equal(removeCapture(id), true);
});

test('后端写入标记会落盘，读回能看到 backendCommitted/committedIndex', () => {
    const id = 'commit-mark-1';
    const cap = createCapture(id, 'chat');
    cap.push(Buffer.from('data: {"choices":[{"delta":{"content":"待落盘回复"}}]}\n\n', 'utf8'));
    cap.finish('ok');
    assert.equal(markCommitted(id, { index: 7, integrity: 'new-integrity' }), true);
    const got = get(id);
    assert.equal(got.backendCommitted, true);
    assert.equal(got.committedIndex, 7);
    assert.equal(got.committedIntegrity, 'new-integrity');
    assert.equal(removeCapture(id), true);
});

test('代理失败判定：只有请求未发出且未超时才允许回退/安全重试', () => {
    // https 首跳连接失败 / TLS 握手失败：请求还没发出 → 可退回 http，也可让前端直连
    assert.deepEqual(
        decideProxyFailure({ secure: true, requestMayHaveReached: false, responseStarted: false, timedOut: false }),
        { fallbackToHttp: true, safeRetry: true },
    );
    // https 已经连上（TLS 握手完成）后出错：请求可能已到达酒馆 → 不重发、不给安全重试头
    assert.deepEqual(
        decideProxyFailure({ secure: true, requestMayHaveReached: true, responseStarted: false, timedOut: false }),
        { fallbackToHttp: false, safeRetry: false },
    );
    // 已经收到上游响应后出错：绝不重发
    assert.deepEqual(
        decideProxyFailure({ secure: false, requestMayHaveReached: true, responseStarted: true, timedOut: false }),
        { fallbackToHttp: false, safeRetry: false },
    );
    // 超时：即使还没连上也不重发，也不给安全重试头
    assert.deepEqual(
        decideProxyFailure({ secure: true, requestMayHaveReached: false, responseStarted: false, timedOut: true }),
        { fallbackToHttp: false, safeRetry: false },
    );
    // 超时且请求已发出：同样不重发
    assert.deepEqual(
        decideProxyFailure({ secure: false, requestMayHaveReached: true, responseStarted: false, timedOut: true }),
        { fallbackToHttp: false, safeRetry: false },
    );
    // http 连接失败且请求未发出：不能再去 https，但可以让前端直连一次
    assert.deepEqual(
        decideProxyFailure({ secure: false, requestMayHaveReached: false, responseStarted: false, timedOut: false }),
        { fallbackToHttp: false, safeRetry: true },
    );
});

test('listStored：只返回已完成的捕获，跳过 index.json、损坏文件和正在生成的捕获', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-gen-stored-'));
    const write = (name, value) => fs.writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
    write('index.json', { chat: [{ id: 'idx', at: Date.now() }] });
    write('done-ok.json', { id: 'done-ok', status: 'ok', text: 'a', finishedAt: 1 });
    write('done-error.json', { id: 'done-error', status: 'error', text: 'b', finishedAt: 2 });
    write('done-stopped.json', { id: 'done-stopped', status: 'stopped', text: 'c', finishedAt: 3 });
    write('still-running.json', { id: 'still-running', status: 'running', text: '', finishedAt: 0 });
    write('broken.json', '{not json');
    write('weird.json', { id: 'weird-id', status: 'ok' });
    write('not-json.txt', 'ignored');
    try {
        configure(dir);
        const ids = listStored().map((item) => item.id).sort();
        assert.deepEqual(ids, ['done-error', 'done-ok', 'done-stopped', 'weird-id']);
        assert.equal(listStored().every((item) => item.status !== 'running'), true);
    } finally {
        // 复原主测试目录，避免影响其它引用模块状态的地方
        configure(DIR);
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('重启后只在磁盘上的捕获也能 claim / markCommitted：先恢复进内存再改状态', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-gen-hydrate-'));
    const id = 'disk-only-1';
    const saved = {
        id, type: 'chat', status: 'ok', text: '回复正文', bytes: 12, startedAt: 1, finishedAt: 2,
        reasoning: '', chat: '聊天', name: '角色', api: 'custom', model: 'm', mode: 'normal',
        meta: { type: 'normal', index: 1 }, persisted: false, backendCommitted: false,
        committedAt: 0, committedIndex: -1, committedIntegrity: '',
    };
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(saved), 'utf8');
    try {
        configure(dir);
        const claim = claimCapture(id, 'disk-client', 30000);
        assert.equal(claim.ok, true, '磁盘捕获 claim 不能返回 not-found');
        assert.equal(claimCapture(id, 'other-client', 30000).reason, 'claimed');
        assert.equal(markCommitted(id, { index: 3, integrity: 'ig-new' }), true);
        const disk = JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8'));
        assert.equal(disk.backendCommitted, true);
        assert.equal(disk.committedIndex, 3);
        assert.equal(disk.committedIntegrity, 'ig-new');
        releaseClaim(id, 'disk-client');
    } finally {
        configure(DIR);
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

console.log(`\n${passed} 项通过`);
try { fs.rmSync(DIR, { recursive: true, force: true }); } catch { /* ignore */ }
