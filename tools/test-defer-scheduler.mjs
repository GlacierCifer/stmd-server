/**
 * 分档调度器回归测试（不需要酒馆/浏览器）。
 *
 * 直接从 patches/perf/defer-system-extensions/hunk-0.after.txt 取出调度代码，
 * 用假的 APP_READY / requestIdleCallback / 点击事件驱动它，验证：
 *   1. 首屏未就绪前不请求空闲、不加载聊天档；
 *   2. 聊天档只等空闲槽位；跑完才请求下一个空闲槽位，按需档不会抢跑；
 *   3. 打开顶部设置/扩展菜单时跳过空闲等待，直接推进剩余档；
 *   4. 启动完成后移除 UI 唤醒监听，不把监听器留在页面上。
 *
 * 固定时间不再是调度依据；请求空闲回调时传入的 timeout 仅作为浏览器长期不空闲时的兜底。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HUNK0 = fs.readFileSync(path.join(REPO, 'patches', 'perf', 'defer-system-extensions', 'hunk-0.after.txt'), 'utf8').replace(/\r\n/g, '\n');

// 测试用 activateExtensions 会按当前 stmdDeferredPass 记录进入/完成，模拟两档加载。
const DRIVER = `
const __stmdCalls = [];
async function activateExtensions() {
    const pass = stmdDeferredPass;
    __stmdCalls.push({ pass, phase: 'start' });
    await new Promise((resolve) => setTimeout(resolve, pass === 1 ? 35 : 5));
    __stmdCalls.push({ pass, phase: 'end' });
}
globalThis.__stmdTest = {
    start() {
        stmdDeferredQueue.push({});
        return stmdStartDeferredWaves();
    },
    calls: __stmdCalls,
    state() {
        return {
            pass: stmdDeferredPass,
            running: Boolean(stmdDeferredRunning),
            intent: stmdDeferredIntent,
        };
    },
};
`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (predicate, label, timeoutMs = 1000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await sleep(5);
    }
    throw new Error('等待超时：' + label);
};

function makeHarness({ idle = true } = {}) {
    class FakeElement {}
    const appReady = new Set();
    const idleQueue = [];
    const clickHandlers = new Set();
    const eventSource = {
        once(event, fn) {
            assert.equal(event, 'app_ready');
            appReady.add(fn);
        },
        emitAppReady() {
            const list = [...appReady];
            appReady.clear();
            for (const fn of list) fn();
        },
    };
    const window = {
        requestIdleCallback(cb, options) {
            const entry = { cb, options, canceled: false };
            idleQueue.push(entry);
            return entry;
        },
        cancelIdleCallback(entry) {
            entry.canceled = true;
        },
        requestAnimationFrame(cb) {
            return setTimeout(cb, 0);
        },
    };
    if (!idle) window.requestIdleCallback = undefined;
    const document = {
        readyState: 'complete',
        getElementById: () => null,
        addEventListener(type, fn) {
            if (type === 'click') clickHandlers.add(fn);
        },
        removeEventListener(type, fn) {
            if (type === 'click') clickHandlers.delete(fn);
        },
    };
    const context = vm.createContext({
        console,
        setTimeout,
        clearTimeout,
        document,
        window,
        Element: FakeElement,
        getComputedStyle: () => ({ display: 'none', opacity: '0', visibility: 'hidden' }),
        eventSource,
        event_types: { APP_READY: 'app_ready' },
    });
    vm.runInContext(HUNK0 + '\n' + DRIVER, context, { filename: 'defer-system-extensions-hunk0.js' });
    const entry = context.__stmdTest;
    return {
        eventSource,
        idleQueue,
        clickHandlers,
        calls: entry.calls,
        state: entry.state,
        start: entry.start,
        activeIdle() {
            return idleQueue.filter((item) => !item.canceled);
        },
        fireIdle() {
            const item = idleQueue.find((entry) => !entry.canceled);
            assert.ok(item, '应该有一个等待中的空闲回调');
            idleQueue.splice(idleQueue.indexOf(item), 1);
            item.cb({ didTimeout: false, timeRemaining: () => 50 });
        },
        clickMenu() {
            const target = new FakeElement();
            target.closest = () => target;
            for (const fn of [...clickHandlers]) fn({ target, isTrusted: true });
        },
        clickOther() {
            const target = new FakeElement();
            target.closest = () => null;
            for (const fn of [...clickHandlers]) fn({ target, isTrusted: true });
        },
        clickProgrammaticMenu() {
            const target = new FakeElement();
            target.closest = () => target;
            for (const fn of [...clickHandlers]) fn({ target, isTrusted: false });
        },
    };
}

let passed = 0;
const queue = [];
const test = (name, fn) => queue.push({ name, fn });

test('首屏就绪前不请求空闲，也不加载聊天档', async () => {
    const h = makeHarness();
    const done = h.start();
    await sleep(25);
    assert.equal(h.calls.length, 0, 'APP_READY 前不能开始加载');
    assert.equal(h.activeIdle().length, 0, '首屏未就绪不能请求空闲槽位');
    h.eventSource.emitAppReady();
    await sleep(25);
    assert.equal(h.calls.length, 0, 'APP_READY 后还要等浏览器空闲');
    assert.equal(h.activeIdle().length, 1, '应请求第一个空闲槽位');
    assert.equal(h.clickHandlers.size, 1, '调度期间监听顶部菜单唤醒');
    h.fireIdle();
    await waitFor(() => h.calls.some((call) => call.pass === 1 && call.phase === 'end'), '聊天档完成');
    await waitFor(() => h.activeIdle().length === 1, '请求第二个空闲槽位');
    h.fireIdle();
    await waitFor(() => h.calls.some((call) => call.pass === 2 && call.phase === 'end'), '按需档完成');
    await done;
    assert.equal(h.state().running, false);
    assert.equal(h.clickHandlers.size, 0, '完成后移除 UI 唤醒监听');
});

test('聊天档完成前不请求下一个空闲；按需档由第二个空闲请求触发', async () => {
    const h = makeHarness();
    const done = h.start();
    await sleep(10);
    h.eventSource.emitAppReady();
    await sleep(15);
    assert.equal(h.activeIdle().length, 1);
    h.fireIdle();
    await waitFor(() => h.calls.some((call) => call.pass === 1 && call.phase === 'start'), '聊天档开始');
    assert.equal(h.calls.some((call) => call.pass === 2), false, '聊天档结束前按需档不能开始');
    await sleep(10);
    assert.equal(h.activeIdle().length, 0, '聊天档运行中不应提前请求下一个空闲槽位');
    await waitFor(() => h.calls.some((call) => call.pass === 1 && call.phase === 'end'), '聊天档完成');
    await waitFor(() => h.activeIdle().length === 1, '聊天档完成后请求第二个空闲槽位');
    assert.equal(h.calls.some((call) => call.pass === 2), false, '第二个空闲到来前按需档不能开始');
    h.fireIdle();
    await waitFor(() => h.calls.some((call) => call.pass === 2 && call.phase === 'start'), '按需档开始');
    await waitFor(() => h.calls.some((call) => call.pass === 2 && call.phase === 'end'), '按需档完成');
    await done;
    assert.deepEqual(Array.from(h.calls, (call) => `${call.pass}:${call.phase}`), ['1:start', '1:end', '2:start', '2:end']);
});

test('打开顶部设置/扩展菜单会跳过空闲等待，连续推进剩余两档', async () => {
    const h = makeHarness();
    const done = h.start();
    await sleep(10);
    h.eventSource.emitAppReady();
    await sleep(15);
    assert.equal(h.activeIdle().length, 1);
    h.clickOther();
    await sleep(15);
    assert.equal(h.calls.length, 0, '点在菜单外的位置不应触发唤醒');
    h.clickMenu();
    await waitFor(() => h.calls.some((call) => call.pass === 1 && call.phase === 'start'), '聊天档被菜单唤醒');
    await waitFor(() => h.calls.some((call) => call.pass === 2 && call.phase === 'end'), '按需档被菜单唤醒');
    await done;
    assert.deepEqual(Array.from(h.calls, (call) => `${call.pass}:${call.phase}`), ['1:start', '1:end', '2:start', '2:end']);
    assert.equal(h.idleQueue.filter((item) => !item.canceled).length, 0, '两档都由用户意图直接推进，不再等待空闲');
    assert.equal(h.clickHandlers.size, 0);
});

test('程序化 click 不会唤醒延迟档，只有真实用户操作才算', async () => {
    const h = makeHarness();
    const done = h.start();
    await sleep(10);
    h.eventSource.emitAppReady();
    await sleep(15);
    h.clickProgrammaticMenu();
    await sleep(25);
    assert.equal(h.calls.length, 0, '酒馆自己触发的程序化 click 不能提前加载');
    assert.equal(h.state().intent, false, '程序化 click 不能设置用户意图');
    assert.equal(h.activeIdle().length, 1, '仍应等待空闲槽位');
    h.fireIdle();
    await waitFor(() => h.calls.some((call) => call.pass === 1 && call.phase === 'end'), '聊天档完成');
    await waitFor(() => h.activeIdle().length === 1, '请求第二个空闲槽位');
    h.fireIdle();
    await waitFor(() => h.calls.some((call) => call.pass === 2 && call.phase === 'end'), '按需档完成');
    await done;
});

test('没有 requestIdleCallback 的浏览器也按帧就绪推进，不依赖固定秒数', async () => {
    const h = makeHarness({ idle: false });
    const done = h.start();
    await sleep(10);
    h.eventSource.emitAppReady();
    await waitFor(() => h.calls.some((call) => call.pass === 2 && call.phase === 'end'), '无空闲 API 时两档完成');
    await done;
    assert.deepEqual(Array.from(h.calls, (call) => `${call.pass}:${call.phase}`), ['1:start', '1:end', '2:start', '2:end']);
});

for (const { name, fn } of queue) {
    await fn();
    console.log(`  ok   ${name}`);
    passed += 1;
}
console.log(`\n${passed} 项通过`);
