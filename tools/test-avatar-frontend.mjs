/**
 * 头像显示脚本 URL 自测：node tools/test-avatar-frontend.mjs
 *
 * 不启动浏览器：用最小的 window/document/MutationObserver 桩在 vm 里跑真正的 IIFE，
 * 只测 cardName()——ST 1.19.1 的 /thumbnail?type=avatar&file=... 与旧 /characters/... 两种来源。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(repo, 'services', 'plugins', 'tavern-tools', 'avatar', 'frontend', 'avatar-opt.js');
const code = fs.readFileSync(script, 'utf8');

const body = { nodeType: 1, querySelectorAll: () => [], closest: () => null };
const sandbox = {
    URLSearchParams,
    document: { body },
    MutationObserver: class { observe() {} },
    setTimeout: () => 0,
    clearTimeout: () => {},
};
sandbox.window = sandbox;
sandbox.addEventListener = () => {};
vm.createContext(sandbox);
vm.runInContext(code, sandbox, { filename: script });

const cardName = sandbox.__tavernAvatarOpt?.cardName;
assert.equal(typeof cardName, 'function', '脚本应暴露 __tavernAvatarOpt.cardName');

const cases = [
    ['ST 1.19.1 角色列表缩略图', '/thumbnail?type=avatar&file=default_Seraphina.png', 'default_Seraphina.png'],
    ['缩略图 URL 编码文件名', '/thumbnail?type=avatar&file=My%20Card.png', 'My Card.png'],
    ['缩略图参数顺序不同', '/thumbnail?file=Hero.png&type=avatar', 'Hero.png'],
    ['旧式 /characters 直链', '/characters/default_Seraphina.png', 'default_Seraphina.png'],
    ['带域名的旧式直链', 'https://example.test/characters/Hero.png?x=1', 'Hero.png'],
    ['不碰人设缩略图', '/thumbnail?type=persona&file=user-default.png', ''],
    ['不碰表情子目录', '/characters/Seraphina/joy.png', ''],
    ['不碰缩略图目录穿越', '/thumbnail?type=avatar&file=sub%2Fevil.png', ''],
    ['不碰非 png 缩略图', '/thumbnail?type=avatar&file=card.jpg', ''],
];

let ok = 0;
for (const [name, input, expected] of cases) {
    const actual = cardName(input);
    assert.equal(actual, expected, `${name}: ${input}`);
    ok += 1;
}
console.log(`avatar frontend url\n  ok    ${ok} 组 URL 匹配通过`);
