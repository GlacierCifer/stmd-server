/**
 * 后端直接写聊天文件自测：node tools/test-gen-commit.mjs
 * 覆盖 normal / regenerate / swipe / continue 与锚点不符时不写。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    applyCaptureToChat, messageFingerprint, hashString, configure, captureOnDisk,
    resolveChatFile, findChatFile, isResumableCapture, resumePending, resumeWaitMs, cancel,
} from '../services/plugins/tavern-tools/gen-commit.mjs';
import { configure as configureCapture } from '../services/plugins/tavern-tools/gen-capture.mjs';
import { configure as configureDiag, list as listDiag } from '../services/plugins/tavern-tools/gen-diagnostics.mjs';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-commit-'));
let passed = 0;
const queue = [];
function test(name, fn) {
    queue.push({ name, fn });
}

const header = { chat_metadata: { integrity: 'old-integrity' }, user_name: 'user', character_name: 'char' };
const user = { is_user: true, mes: '问题', name: '我', send_date: '2026-12-30T09:00:00.000Z', extra: {} };
const oldReply = { is_user: false, mes: '旧回复', name: '角色', send_date: '2026-12-30T09:00:05.000Z', swipes: ['旧回复'], swipe_id: 0, swipe_info: [{ extra: {} }], extra: { stmdGenId: 'old-id' } };

function writeChat(name, messages) {
    const file = path.join(DIR, name);
    fs.writeFileSync(file, [JSON.stringify(header), ...messages.map((m) => JSON.stringify(m))].join('\n') + '\n', 'utf8');
    return file;
}
function readMessages(file) {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(1).map((line) => JSON.parse(line));
}
function baseItem(extraMeta, text = '新的回复正文') {
    return {
        id: 'cap-commit-1', text, reasoning: '想一下', api: 'custom', model: 'test-model',
        startedAt: Date.parse('2026-12-30T09:00:05.000Z'), finishedAt: Date.parse('2026-12-30T09:00:08.000Z'),
        reasoningDuration: 1000, reasoningStartedAt: Date.parse('2026-12-30T09:00:05.200Z'),
        chat: 'chat', name: '角色', meta: { type: 'normal', index: 1, prevFp: messageFingerprint(user), ...extraMeta },
    };
}

test('normal：按锚点在 user 后追加一条后端格式的消息', () => {
    const file = writeChat('normal.jsonl', [user]);
    const result = applyCaptureToChat(file, baseItem({}));
    assert.equal(result.ok, true);
    const messages = readMessages(file);
    assert.equal(messages.length, 2);
    const m = messages[1];
    assert.equal(m.mes, '新的回复正文');
    assert.equal(m.extra.stmdGenId, 'cap-commit-1');
    assert.equal(m.extra.stmdBackend, true);
    assert.equal(m.extra.reasoning, '想一下');
    assert.deepEqual(m.swipes, ['新的回复正文']);
    assert.equal(m.swipe_id, 0);
    assert.equal(m.name, '角色');
    const newHeader = JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0]);
    assert.notEqual(newHeader.chat_metadata.integrity, 'old-integrity', '提交后要换 integrity，挡住旧页面的整份覆盖');
    assert.equal(result.integrity, newHeader.chat_metadata.integrity, '要把新的 integrity 返回给捕获，供前端增量保存时对齐');
});

test('regenerate：指纹匹配时替换旧回复，长度不变', () => {
    const file = writeChat('regen.jsonl', [user, oldReply]);
    const item = baseItem({ type: 'regenerate', index: 1, replacedFp: messageFingerprint(oldReply) });
    const result = applyCaptureToChat(file, item);
    assert.equal(result.ok, true);
    const messages = readMessages(file);
    assert.equal(messages.length, 2);
    assert.equal(messages[1].mes, '新的回复正文');
    assert.equal(messages[1].extra.stmdGenId, 'cap-commit-1');
});

test('regenerate：新回复和旧回复文字相同也不能误判为已写', () => {
    const sameOld = { ...oldReply, mes: '同样的文字', swipes: ['同样的文字'], send_date: '2026-12-30T09:00:05.000Z' };
    const file = writeChat('same.jsonl', [user, sameOld]);
    const item = baseItem({ type: 'regenerate', index: 1, replacedFp: messageFingerprint(sameOld) }, '同样的文字');
    const result = applyCaptureToChat(file, item);
    assert.equal(result.ok, true);
    assert.equal(result.already, undefined);
    const messages = readMessages(file);
    assert.equal(messages.length, 2);
    assert.equal(messages[1].extra.stmdGenId, 'cap-commit-1');
});

test('normal：文件里已有半截占位时替换它', () => {
    const partial = { is_user: false, mes: '新的', name: '角色', send_date: '2026-12-30T09:00:06.000Z', swipes: ['新的'], swipe_id: 0, swipe_info: [{ extra: {} }], extra: {} };
    const file = writeChat('partial.jsonl', [user, partial]);
    const result = applyCaptureToChat(file, baseItem({}));
    assert.equal(result.ok, true);
    const messages = readMessages(file);
    assert.equal(messages.length, 2);
    assert.equal(messages[1].mes, '新的回复正文');
});

test('swipe：追加一个新滑动并切到新滑动', () => {
    const target = { is_user: false, mes: '原文', name: '角色', send_date: '2026-12-30T09:00:05.000Z', swipes: ['原文'], swipe_id: 0, swipe_info: [{ extra: {} }], extra: {} };
    const file = writeChat('swipe.jsonl', [user, target]);
    const meta = {
        type: 'swipe', index: 1, targetFp: messageFingerprint(target), swipeCount: 1,
        swipesHash: hashString(JSON.stringify(['原文'])),
    };
    const result = applyCaptureToChat(file, baseItem(meta, '新滑动'));
    assert.equal(result.ok, true);
    const m = readMessages(file)[1];
    assert.deepEqual(m.swipes, ['原文', '新滑动']);
    assert.equal(m.swipe_id, 1);
    assert.equal(m.mes, '新滑动');
    assert.equal(m.extra.stmdGenId, 'cap-commit-1');
});

test('continue：在原文后续写，不重复前缀', () => {
    const target = { is_user: false, mes: '原文', name: '角色', send_date: '2026-12-30T09:00:05.000Z', swipes: ['原文'], swipe_id: 0, swipe_info: [{ extra: {} }], extra: {} };
    const file = writeChat('continue.jsonl', [user, target]);
    const meta = {
        type: 'continue', index: 1, targetFp: messageFingerprint(target),
        continueBaseLen: 2, continueBaseFp: hashString('原文'),
    };
    const result = applyCaptureToChat(file, baseItem(meta, '续写'));
    assert.equal(result.ok, true);
    const m = readMessages(file)[1];
    assert.equal(m.mes, '原文续写');
    assert.deepEqual(m.swipes, ['原文续写']);
});

test('锚点不一致时不写，文件保持原样', () => {
    const file = writeChat('conflict.jsonl', [user, { ...oldReply, mes: '被我改过' }]);
    const before = fs.readFileSync(file, 'utf8');
    const item = baseItem({ type: 'regenerate', index: 1, replacedFp: messageFingerprint(oldReply) });
    const result = applyCaptureToChat(file, item);
    assert.equal(result.ok, false);
    assert.match(result.reason, /^anchor:/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('已有本次捕获 id 时不重复追加', () => {
    const done = { ...oldReply, mes: '新的回复正文', swipes: ['新的回复正文'], extra: { stmdGenId: 'cap-commit-1' } };
    const file = writeChat('already.jsonl', [user, done]);
    const result = applyCaptureToChat(file, baseItem({ type: 'regenerate', index: 1, replacedFp: messageFingerprint(oldReply) }));
    assert.equal(result.ok, true);
    assert.equal(result.already, true);
    assert.equal(readMessages(file).length, 2);
});

test('带本次 id 的半截回复不能被当成已写完，要补成完整版', () => {
    const partial = {
        is_user: false, mes: '新的', name: '角色', send_date: '2026-12-30T09:00:06.000Z',
        swipes: ['新的'], swipe_id: 0, swipe_info: [{ extra: { stmdGenId: 'cap-commit-1' } }], extra: { stmdGenId: 'cap-commit-1' },
    };
    const file = writeChat('partial-id.jsonl', [user, partial]);
    const result = applyCaptureToChat(file, baseItem({ type: 'regenerate', index: 1, replacedFp: messageFingerprint(oldReply) }));
    assert.equal(result.ok, true);
    assert.equal(result.already, undefined);
    const messages = readMessages(file);
    assert.equal(messages.length, 2);
    assert.equal(messages[1].mes, '新的回复正文');
});

test('ack 前的磁盘验证：只有在聊天文件里找到完整消息才算落盘', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-commit-root-'));
    const dir = path.join(root, 'data', 'default-user', 'chats', 'card');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'chat-x.jsonl');
    fs.writeFileSync(file, [header, user, oldReply].map((m) => JSON.stringify(m)).join('\n') + '\n', 'utf8');
    configure({ stRoot: root, userDir: 'default-user' });
    const item = { ...baseItem({ type: 'regenerate', index: 1, replacedFp: messageFingerprint(oldReply) }), chat: 'chat-x' };
    assert.equal(captureOnDisk(item).ok, false, '还没写入时不能通过');
    assert.equal(applyCaptureToChat(file, item).ok, true);
    assert.equal(captureOnDisk(item).ok, true, '写入完整消息后才通过');
    fs.rmSync(root, { recursive: true, force: true });
});

/** 造一条带本次捕获 id 的已完成消息（正文可任意，用来模拟前端写回/格式化后的消息）。 */
function capturedMessage(id, shown, extraFlags = {}) {
    const extra = { stmdGenId: id, ...extraFlags };
    return {
        is_user: false,
        mes: shown,
        name: '角色',
        send_date: '2026-12-30T09:00:05.000Z',
        swipes: [shown],
        swipe_id: 0,
        swipe_info: [{ send_date: '2026-12-30T09:00:05.000Z', extra: { ...extra } }],
        extra,
    };
}

function rootChatFile(name, messages) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-commit-fmt-'));
    const dir = path.join(root, 'data', 'default-user', 'chats', 'Alice');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    fs.writeFileSync(file, [header, ...messages].map((m) => JSON.stringify(m)).join('\n') + '\n', 'utf8');
    configure({ stRoot: root, userDir: 'default-user' });
    return { root, file };
}

test('完成标记 stmdBackendFormatted：格式化后正文变短（原文严格前缀）仍算完整，ack/commit 不误判半截', () => {
    const id = 'cap-fmt-1';
    const raw = '完整正文会被正则删掉后半句';
    const shown = '完整正文';
    assert.equal(raw.startsWith(shown), true, '测试前提：格式化后的正文是捕获原文的严格前缀');
    const { root, file } = rootChatFile('chat-fmt.jsonl', [user, capturedMessage(id, shown, { stmdBackendFormatted: true })]);
    try {
        const item = {
            ...baseItem({ type: 'normal', index: 1, prevFp: messageFingerprint(user), speaker: { avatar: 'Alice.png' } }, raw),
            id,
            chat: 'chat-fmt',
        };
        assert.equal(captureOnDisk(item).ok, true, '带 stmdBackendFormatted 的完整消息必须能让 ack 通过磁盘校验');
        const result = applyCaptureToChat(file, item);
        assert.equal(result.ok, true);
        assert.equal(result.already, true, '完成消息不能再被当作半截重写回原文');
        assert.equal(readMessages(file)[1].mes, shown, '已格式化的短正文应保持原样');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('完成标记 stmdGenFinal：正常流结束写的短正文也算完整，ack/commit 不误判半截', () => {
    const id = 'cap-final-1';
    const raw = '完整正文外加后缀';
    const shown = '完整正文';
    const { root, file } = rootChatFile('chat-final.jsonl', [user, capturedMessage(id, shown, { stmdGenFinal: true })]);
    try {
        const item = {
            ...baseItem({ type: 'normal', index: 1, prevFp: messageFingerprint(user), speaker: { avatar: 'Alice.png' } }, raw),
            id,
            chat: 'chat-final',
        };
        assert.equal(captureOnDisk(item).ok, true);
        const result = applyCaptureToChat(file, item);
        assert.equal(result.ok, true);
        assert.equal(result.already, true);
        assert.equal(readMessages(file)[1].mes, shown);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('完成标记只在 swipe_info 上也能识别（当前滑动是格式化后的终态）', () => {
    const id = 'cap-swipe-fmt-1';
    const raw = '完整正文外加后缀';
    const shown = '完整正文';
    const message = {
        is_user: false,
        mes: shown,
        name: '角色',
        send_date: '2026-12-30T09:00:05.000Z',
        swipes: [shown],
        swipe_id: 0,
        swipe_info: [{ extra: { stmdGenId: id, stmdBackendFormatted: true } }],
        extra: { stmdGenId: id },
    };
    const { root, file } = rootChatFile('chat-swipe-fmt.jsonl', [user, message]);
    try {
        const item = {
            ...baseItem({ type: 'normal', index: 1, prevFp: messageFingerprint(user), speaker: { avatar: 'Alice.png' } }, raw),
            id,
            chat: 'chat-swipe-fmt',
        };
        assert.equal(captureOnDisk(item).ok, true);
        assert.equal(applyCaptureToChat(file, item).already, true);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('没有完成标记的半截仍按半截处理：不能 ack，commit 要补成完整版', () => {
    const id = 'cap-partial-1';
    const raw = '完整正文';
    const shown = '完整';
    const { root, file } = rootChatFile('chat-partial.jsonl', [user, capturedMessage(id, shown)]);
    try {
        const item = {
            ...baseItem({ type: 'normal', index: 1, prevFp: messageFingerprint(user), speaker: { avatar: 'Alice.png' } }, raw),
            id,
            chat: 'chat-partial',
        };
        assert.equal(captureOnDisk(item).ok, false, '半截不能通过 ack 磁盘校验');
        const result = applyCaptureToChat(file, item);
        assert.equal(result.ok, true);
        assert.equal(result.already, undefined, '半截不能被当成已写完');
        assert.equal(readMessages(file)[1].mes, raw, '要补成完整版');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('完成标记必须属于本次 stmdGenId：别的捕获的终态不能让本条误判为已写完', () => {
    const id = 'cap-other-flag-1';
    const raw = '完整正文';
    const shown = '完整';
    // 另一条捕获的完整消息，正文恰好也是本条原文的前缀
    const { root, file } = rootChatFile('chat-other-flag.jsonl', [user, capturedMessage('some-other-id', shown, { stmdGenFinal: true })]);
    try {
        const item = {
            ...baseItem({ type: 'normal', index: 1, prevFp: messageFingerprint(user), speaker: { avatar: 'Alice.png' } }, raw),
            id,
            chat: 'chat-other-flag',
        };
        assert.equal(captureOnDisk(item).ok, false);
        const result = applyCaptureToChat(file, item);
        assert.equal(result.ok, true);
        assert.equal(result.already, undefined);
        assert.equal(readMessages(file)[1].mes, raw);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('聊天文件解析：优先按头像目录 / 群聊目录，同名文件不互相覆盖，歧义或缺失时不写', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-commit-lookup-'));
    const chats = path.join(root, 'data', 'default-user', 'chats');
    const groups = path.join(root, 'data', 'default-user', 'group chats');
    fs.mkdirSync(path.join(chats, 'Alice'), { recursive: true });
    fs.mkdirSync(path.join(chats, 'Bob'), { recursive: true });
    fs.mkdirSync(groups, { recursive: true });
    const write = (file, id) => {
        fs.writeFileSync(file, [header, user, capturedMessage(id, '已保存回复')].map((m) => JSON.stringify(m)).join('\n') + '\n', 'utf8');
    };
    const aliceFile = path.join(chats, 'Alice', 'shared.jsonl');
    const bobFile = path.join(chats, 'Bob', 'shared.jsonl');
    const groupFile = path.join(groups, 'shared.jsonl');
    const onlyAliceFile = path.join(chats, 'Alice', 'only-alice.jsonl');
    write(aliceFile, 'alice-cap');
    write(bobFile, 'bob-cap');
    write(groupFile, 'group-cap');
    write(onlyAliceFile, 'only-cap');
    configure({ stRoot: root, userDir: 'default-user' });
    const item = (id, chat, meta) => ({ id, text: '已保存回复', chat, meta: { type: 'normal', index: 1, ...meta } });
    try {
        assert.equal(resolveChatFile('shared', { type: 'normal', index: 1, speaker: { avatar: 'Alice.png' } }).file, aliceFile);
        assert.equal(resolveChatFile('shared', { type: 'normal', index: 1, speaker: { avatar: 'Bob.png' } }).file, bobFile);
        assert.equal(resolveChatFile('shared', { type: 'normal', index: 1, group: 'g-1', speaker: { avatar: 'Alice.png' } }).file, groupFile);

        // 没有头像/群聊信息的旧捕获：同名多份 → 歧义，宁可不写
        const legacy = resolveChatFile('shared', { type: 'normal', index: 1 });
        assert.equal(legacy.file, '');
        assert.equal(legacy.reason, 'ambiguous-basename');
        assert.equal(findChatFile('shared'), '');

        // 已知头像目录不存在：也不能退回同名文件（可能写进别的角色）
        const unknown = resolveChatFile('shared', { type: 'normal', index: 1, speaker: { avatar: 'Nobody.png' } });
        assert.equal(unknown.file, '');
        assert.equal(unknown.reason, 'avatar-dir-missing');

        // 群聊文件缺失：不能退回角色目录里的同名聊天
        const missingGroup = resolveChatFile('only-alice', { type: 'normal', index: 1, group: 'g-1' });
        assert.equal(missingGroup.file, '');
        assert.equal(missingGroup.reason, 'group-chat-missing');
        assert.equal(captureOnDisk(item('only-cap', 'only-alice', { group: 'g-1' })).ok, false);

        // ack 磁盘校验按角色目录找：Alice 的回复不会在 Bob 的文件里被「找到」
        assert.equal(captureOnDisk(item('alice-cap', 'shared', { speaker: { avatar: 'Alice.png' } })).ok, true);
        const wrongDir = captureOnDisk(item('alice-cap', 'shared', { speaker: { avatar: 'Bob.png' } }));
        assert.equal(wrongDir.ok, false);
        assert.equal(wrongDir.reason, 'not-in-file');
        const legacyCheck = captureOnDisk(item('alice-cap', 'shared', {}));
        assert.equal(legacyCheck.ok, false);
        assert.equal(legacyCheck.reason, 'no-chat-file');
        assert.equal(legacyCheck.detail, 'ambiguous-basename');

        // 群聊按 group chats 目录解析（同一聊天名在角色目录也有文件，不能串）
        assert.equal(captureOnDisk(item('group-cap', 'shared', { group: 'g-1', speaker: { avatar: 'Alice.png' } })).ok, true);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('resumePending 候选判定：running / 已提交 / 超 7 天 / 无正文 / 无 chat / 无 meta 都跳过', () => {
    const now = Date.parse('2026-12-30T12:00:00.000Z');
    const base = {
        id: 'resume-candidate', status: 'ok', text: '正文', chat: '聊天',
        finishedAt: now - 60_000, backendCommitted: false, meta: { type: 'normal', index: 1 },
    };
    assert.equal(isResumableCapture(base, now), true);
    assert.equal(isResumableCapture({ ...base, status: 'error' }, now), true);
    assert.equal(isResumableCapture({ ...base, status: 'stopped' }, now), true);
    assert.equal(isResumableCapture({ ...base, status: 'running' }, now), false);
    assert.equal(isResumableCapture({ ...base, backendCommitted: true }, now), false);
    assert.equal(isResumableCapture({ ...base, finishedAt: now - 8 * 24 * 60 * 60 * 1000 }, now), false);
    assert.equal(isResumableCapture({ ...base, finishedAt: 0 }, now), false);
    assert.equal(isResumableCapture({ ...base, finishedAt: now + 60_000 }, now), false);
    assert.equal(isResumableCapture({ ...base, text: '   ' }, now), false);
    assert.equal(isResumableCapture({ ...base, chat: '' }, now), false);
    assert.equal(isResumableCapture({ ...base, meta: null }, now), false);
    assert.equal(isResumableCapture({ ...base, meta: { type: 'other', index: 1 } }, now), false);
});

test('resumeWaitMs：按完成时刻计算剩余延迟，已等够则至少 1 秒', () => {
    const now = Date.parse('2026-12-30T12:00:00.000Z');
    assert.equal(resumeWaitMs(now - 1000, now, 30000), 29000);
    assert.equal(resumeWaitMs(now - 29_500, now, 30000), 1000);
    assert.equal(resumeWaitMs(now - 60_000, now, 30000), 1000);
    assert.equal(resumeWaitMs(now + 5000, now, 30000), 30000);
});

test('resumePending：重启后重新排程未提交捕获，跳过不满足条件的，并写 commit-resume 诊断事件', () => {
    const capDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-commit-resume-cap-'));
    const diagDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-commit-resume-diag-'));
    const stRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-commit-resume-st-'));
    const now = Date.now();
    const capture = (id, patch = {}) => ({
        id,
        type: 'chat',
        status: 'ok',
        text: '私密回复正文',
        bytes: 8,
        startedAt: now - 70_000,
        finishedAt: now - 60_000,
        reasoning: '',
        chat: '私密聊天标题',
        name: '私密角色名',
        api: 'custom',
        model: 'm',
        mode: 'normal',
        meta: { type: 'normal', index: 1, speaker: { avatar: 'Alice.png' } },
        persisted: false,
        backendCommitted: false,
        committedAt: 0,
        committedIndex: -1,
        committedIntegrity: '',
        ...patch,
    });
    const scheduledIds = [];
    try {
        // 先指向临时目录、再写夹具：避免 configure 的 TTL 清理把测试文件当过期文件删掉
        configureCapture(capDir);
        configureDiag(diagDir);
        configure({ stRoot, userDir: 'default-user' });
        const write = (id, patch = {}) => fs.writeFileSync(path.join(capDir, `${id}.json`), JSON.stringify(capture(id, patch)), 'utf8');
        write('resume-ok');
        write('resume-stopped', { status: 'stopped', finishedAt: now - 50_000 });
        write('resume-running', { status: 'running', finishedAt: 0 });
        write('resume-committed', { backendCommitted: true });
        write('resume-old', { finishedAt: now - 8 * 24 * 60 * 60 * 1000 });
        write('resume-empty', { text: '   ' });
        write('resume-nochat', { chat: '' });
        write('resume-nometa', { meta: null });
        write('resume-badtype', { meta: { type: 'other', index: 1 } });
        fs.writeFileSync(path.join(capDir, 'broken.json'), '{not-json', 'utf8');
        fs.writeFileSync(path.join(capDir, 'index.json'), JSON.stringify({ '私密聊天标题': [{ id: 'resume-ok', at: now }] }), 'utf8');

        const first = resumePending();
        scheduledIds.push(...first.scheduled.map((entry) => entry.id));
        assert.deepEqual(first.scheduled.map((entry) => entry.id).sort(), ['resume-ok', 'resume-stopped']);
        for (const entry of first.scheduled) assert.ok(entry.waitMs >= 1000, '续排延迟至少 1 秒');

        // 已经排程过的（timers 里有）第二次不应重复排
        const second = resumePending();
        assert.deepEqual(second.scheduled, []);

        const events = listDiag({ limit: 100 });
        const resumes = events.filter((event) => event.kind === 'commit-resume');
        assert.deepEqual(resumes.map((event) => event.id).sort(), ['resume-ok', 'resume-stopped']);
        for (const event of resumes) {
            assert.equal(event.source, 'server');
            assert.equal(event.type, 'normal');
            assert.equal(event.index, 1);
            assert.equal(typeof event.waitMs, 'number');
            assert.equal('text' in event, false, '诊断事件不能带正文');
            assert.equal('chat' in event, false, '诊断事件不能带聊天标题');
            assert.equal('name' in event, false);
            assert.equal('model' in event, false);
        }
    } finally {
        for (const id of scheduledIds) cancel(id);
        fs.rmSync(capDir, { recursive: true, force: true });
        fs.rmSync(diagDir, { recursive: true, force: true });
        fs.rmSync(stRoot, { recursive: true, force: true });
    }
});

test('重启续排端到端：定时器到点后真正写入聊天文件，并记录 commit 诊断事件', async () => {
    const capDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-commit-e2e-cap-'));
    const diagDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-commit-e2e-diag-'));
    const stRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-commit-e2e-st-'));
    const id = 'resume-e2e-1';
    const chatName = 'chat-resume';
    const finishedAt = Date.now() - 10 * 60 * 1000;
    try {
        const chatDir = path.join(stRoot, 'data', 'default-user', 'chats', 'Alice');
        fs.mkdirSync(chatDir, { recursive: true });
        const chatFile = path.join(chatDir, `${chatName}.jsonl`);
        fs.writeFileSync(chatFile, [header, user].map((message) => JSON.stringify(message)).join('\n') + '\n', 'utf8');
        configureCapture(capDir);
        configureDiag(diagDir);
        configure({ stRoot, userDir: 'default-user' });
        fs.writeFileSync(path.join(capDir, `${id}.json`), JSON.stringify({
            id, type: 'chat', status: 'ok', text: '重启后补写的回复', bytes: 24,
            startedAt: finishedAt - 1000, finishedAt, reasoning: '',
            chat: chatName, name: '角色', api: 'custom', model: 'm', mode: 'normal',
            meta: { type: 'normal', index: 1, prevFp: messageFingerprint(user), speaker: { avatar: 'Alice.png' } },
            persisted: false, backendCommitted: false, committedAt: 0, committedIndex: -1, committedIntegrity: '',
        }), 'utf8');

        const scheduled = resumePending();
        assert.deepEqual(scheduled.scheduled.map((entry) => entry.id), [id]);
        // 续排延迟 1s（完成已 10 分钟，超过默认 30s 窗口）；最多等 5s
        const deadline = Date.now() + 5000;
        let commitEvent = null;
        while (Date.now() < deadline) {
            const events = listDiag({ limit: 100 });
            commitEvent = events.find((event) => event.kind === 'commit' && event.id === id) || null;
            if (commitEvent) break;
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        assert.ok(commitEvent, '到点后应写入 commit 诊断事件');
        assert.equal(commitEvent.ok, true);
        assert.equal(commitEvent.reason, 'committed');
        assert.equal(commitEvent.index, 1);
        assert.equal('text' in commitEvent, false);
        assert.equal('chat' in commitEvent, false);

        const messages = readMessages(chatFile);
        assert.equal(messages.length, 2);
        assert.equal(messages[1].mes, '重启后补写的回复');
        assert.equal(messages[1].extra.stmdGenId, id);
        assert.equal(messages[1].extra.stmdBackend, true);
        const stored = JSON.parse(fs.readFileSync(path.join(capDir, `${id}.json`), 'utf8'));
        assert.equal(stored.backendCommitted, true, '提交后捕获状态要落盘');
        assert.equal(listDiag({ limit: 100 }).filter((event) => event.kind === 'commit-resume').length, 1);
    } finally {
        cancel(id);
        fs.rmSync(capDir, { recursive: true, force: true });
        fs.rmSync(diagDir, { recursive: true, force: true });
        fs.rmSync(stRoot, { recursive: true, force: true });
    }
});

for (const { name, fn } of queue) {
    try {
        await fn();
        passed += 1;
        console.log(`  ok   ${name}`);
    } catch (error) {
        console.error(`  FAIL ${name}\n       ${error.message}`);
        process.exitCode = 1;
    }
}
console.log(`\n${passed} 项通过`);
