/**
 * 设置指纹自测：node tools/test-settings-fingerprint.mjs
 *
 * 验收口径只有一条：**宁可误报变化，不可漏报**。
 * 所以每个用例都在验「这个输入变了，指纹必须跟着变」：
 *   - settings.json 内容变 / 文件消失
 *   - 预设/主题/世界书目录里：改内容（mtime）、加文件、删文件
 *   - 酒馆处理响应的源码变了（升级酒馆）
 * 同时验「什么都没变时两次结果相同」，否则每次启动都会白下载。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fingerprint, FORMAT, DIR_KEYS } from '../services/plugins/tavern-tools/settings-fingerprint.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stmd-fp-'));
const dataRoot = path.join(root, 'data');
const stRoot = path.join(root, 'SillyTavern');

/** 造一份「酒馆用户目录」：settings.json + 若干预设目录。 */
function makeUser(handle = 'default-user') {
    const dir = path.join(dataRoot, handle);
    const dirs = { root: dir };
    fs.mkdirSync(dir, { recursive: true });
    for (const key of DIR_KEYS) {
        // 目录名用 key 本身当简化：指纹只关心「目录里有什么」，不关心叫什么
        dirs[key] = path.join(dir, key);
        fs.mkdirSync(dirs[key], { recursive: true });
    }
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ username: '竺笋', v: 1 }, null, 4));
    fs.writeFileSync(path.join(dirs.openAI_Settings, 'a.json'), JSON.stringify({ name: 'a' }));
    fs.writeFileSync(path.join(dirs.themes, 't.json'), JSON.stringify({ name: 't' }));
    fs.writeFileSync(path.join(dirs.worlds, 'w.json'), JSON.stringify({ entries: {} }));
    return dirs;
}

function makeSt(version = '1.19.1') {
    fs.mkdirSync(path.join(stRoot, 'src', 'endpoints'), { recursive: true });
    fs.writeFileSync(path.join(stRoot, 'package.json'), JSON.stringify({ version }));
    fs.writeFileSync(path.join(stRoot, 'src', 'endpoints', 'settings.js'), 'export const router = 1;\n');
    fs.writeFileSync(path.join(stRoot, 'config.yaml'), 'enableUserAccounts: false\n');
    return stRoot;
}

const dirs = makeUser();
makeSt();

let passed = 0;
const queue = [];
const test = (name, fn) => queue.push({ name, fn });
const hash = (d = dirs, s = stRoot) => fingerprint(d, { stRoot: s }).hash;

console.log('settings-fingerprint');

test('什么都没变：两次结果相同（否则每次启动都白下载）', () => {
    assert.equal(hash(), hash());
    assert.equal(fingerprint(dirs, { stRoot }).format, FORMAT);
});

test('settings.json 内容变了：指纹必须变', () => {
    const before = hash();
    fs.writeFileSync(path.join(dirs.root, 'settings.json'), JSON.stringify({ username: '竺笋', v: 2 }, null, 4));
    assert.notEqual(hash(), before);
});

test('settings.json 消失：指纹必须变（不能沿用缓存）', () => {
    const file = path.join(dirs.root, 'settings.json');
    const backup = fs.readFileSync(file);
    fs.unlinkSync(file);
    const missing = hash();
    fs.writeFileSync(file, backup);
    assert.notEqual(missing, hash());
});

test('预设文件改内容（mtime 变）：指纹必须变', () => {
    const file = path.join(dirs.openAI_Settings, 'a.json');
    const before = hash();
    // 内容长度保持一致，确保变的只能是 mtime/size 之外的东西
    fs.writeFileSync(file, JSON.stringify({ name: 'b' }));
    assert.notEqual(hash(), before);
});

test('同内容原样重写（mtime 变、内容没变）：指纹必须不变（否则每次启动都白下载）', () => {
    const file = path.join(dirs.openAI_Settings, 'a.json');
    const before = hash();
    // 复刻实测：酒馆启动时 quick-reply 扩展会把预设文件原样重写一遍
    fs.writeFileSync(file, fs.readFileSync(file));
    fs.utimesSync(file, new Date(), new Date());
    assert.equal(hash(), before);
});

test('世界书只看名字：内容改了不影响设置响应，指纹不该变', () => {
    const file = path.join(dirs.worlds, 'w.json');
    const before = hash();
    fs.writeFileSync(file, JSON.stringify({ entries: { a: 1 } }));
    assert.equal(hash(), before, '响应里只有 world_names，不该为内容变化付一次下载');
    fs.writeFileSync(file, JSON.stringify({ entries: {} }));
});

test('预设目录新增文件：指纹必须变（新预设要进响应）', () => {
    const before = hash();
    fs.writeFileSync(path.join(dirs.openAI_Settings, 'new.json'), JSON.stringify({ name: 'new' }));
    assert.notEqual(hash(), before);
    fs.unlinkSync(path.join(dirs.openAI_Settings, 'new.json'));
    assert.equal(hash(), before, '删掉后应回到原值（指纹是内容的函数，不是计数器）');
});

test('主题 / 世界书目录的变化也要算进去', () => {
    let before = hash();
    fs.writeFileSync(path.join(dirs.themes, 't2.json'), '{}');
    assert.notEqual(hash(), before, '主题新增要变');

    before = hash();
    fs.unlinkSync(path.join(dirs.worlds, 'w.json'));
    assert.notEqual(hash(), before, '世界书删除要变');
    fs.writeFileSync(path.join(dirs.worlds, 'w.json'), JSON.stringify({ entries: {} }));
});

test('酒馆源码变了（升级）：指纹必须变', () => {
    const before = hash();
    fs.writeFileSync(path.join(stRoot, 'src', 'endpoints', 'settings.js'), 'export const router = 2;\n');
    assert.notEqual(hash(), before, '处理响应的源码变了，旧缓存必须作废');
});

test('酒馆版本号变了：指纹必须变', () => {
    fs.writeFileSync(path.join(stRoot, 'package.json'), JSON.stringify({ version: '1.20.0' }));
    const before = hash();
    fs.writeFileSync(path.join(stRoot, 'package.json'), JSON.stringify({ version: '1.20.1' }));
    assert.notEqual(hash(), before);
    fs.writeFileSync(path.join(stRoot, 'package.json'), JSON.stringify({ version: '1.19.1' }));
});

test('config.yaml 变了（开关也进响应）：指纹必须变', () => {
    const file = path.join(stRoot, 'config.yaml');
    const before = hash();
    fs.writeFileSync(file, 'enableUserAccounts: true\n');
    assert.notEqual(hash(), before, '改配置后旧缓存不能继续用');
    fs.writeFileSync(file, 'enableUserAccounts: false\n');
    assert.equal(hash(), before, '改回去应该回到原指纹');
});

test('目录缺失不算错：照常给指纹，且同一份状态稳定', () => {
    const sparse = { root: dirs.root };
    const first = fingerprint(sparse, { stRoot });
    const second = fingerprint(sparse, { stRoot });
    assert.equal(first.hash, second.hash);
    assert.ok(first.dirs.every((item) => item.missing === true));
});

test('不同用户内容不同 → 指纹不同（多用户不会互相串缓存）', () => {
    const other = makeUser('second-user');
    fs.writeFileSync(path.join(other.root, 'settings.json'), JSON.stringify({ username: '另一个人' }, null, 4));
    assert.notEqual(hash(other), hash(dirs));
});

test('指纹里不含绝对路径（换机器/换目录不该让所有客户端失效）', () => {
    const result = fingerprint(dirs, { stRoot });
    // JSON 会把反斜杠转义，所以要拿转义后的形式比
    const escaped = JSON.stringify(root).slice(1, -1);
    assert.ok(!JSON.stringify(result).includes(escaped), '返回体里不该带本机绝对路径');
});

console.log(`临时目录：${root}`);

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

console.log(`\n${passed}/${queue.length} 项通过`);
