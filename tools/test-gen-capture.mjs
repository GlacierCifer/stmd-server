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
import { createCapture, get, configure } from '../services/plugins/tavern-tools/gen-capture.mjs';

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

console.log(`\n${passed} 项通过`);
try { fs.rmSync(DIR, { recursive: true, force: true }); } catch { /* ignore */ }
