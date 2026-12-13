/**
 * 背景压缩自测：重点盯「原图备份不能被压缩产物覆盖」和「压不小就别替换」。
 *
 * 用法：
 *   node tools/test-bg-shrink.mjs                 # 找 python3 / python / TT_PYTHON
 *   TT_PYTHON=/path/to/python node tools/test-bg-shrink.mjs
 *
 * 没有 Python + Pillow 时自动 skip（退出码 0），不阻塞只装了 Node 的开发机。
 * 用 TT_BG_MAX_BYTES=1000 让测试图「永远超限」，这样第二轮一定会再被考虑处理——
 * 正是老代码会把压缩版当原图备份覆盖的那个场景。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(repo, 'services', 'bg-shrink.py');
const sha1 = (file) => createHash('sha1').update(fs.readFileSync(file)).digest('hex');

function findPython() {
    const candidates = [process.env.TT_PYTHON, 'python3', 'python', 'py'].filter(Boolean);
    for (const cmd of candidates) {
        const probe = spawnSync(cmd, ['-c', 'import PIL'], { encoding: 'utf8' });
        if (probe.status === 0) return cmd;
    }
    return '';
}

const python = findPython();
if (!python) {
    console.log('bg-shrink\n  skip（没有 python3 + Pillow，设 TT_PYTHON 指向带 Pillow 的解释器可跑）');
    process.exit(0);
}
if (!fs.existsSync(script)) {
    console.error(`找不到 ${script}`);
    process.exit(2);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stmd-bg-'));
const bg = path.join(tmp, 'backgrounds');
const backup = path.join(tmp, 'backup');
const state = path.join(tmp, 'state');
for (const dir of [bg, backup, state]) fs.mkdirSync(dir, { recursive: true });

const noise = path.join(bg, 'noise.png');
const soft = path.join(bg, 'soft.jpg');
fs.writeFileSync(path.join(tmp, 'make.py'), `
import random
from PIL import Image

random.seed(7)
noise = Image.new('RGB', (420, 420))
noise.putdata([(random.randrange(256), random.randrange(256), random.randrange(256)) for _ in range(420 * 420)])
noise.save(r'''${noise}''')

# 已经是 q30 的噪声 JPEG：按 q85 重编码会明显变大 → 必须保留原图
small = Image.new('RGB', (420, 420))
random.seed(11)
small.putdata([(random.randrange(256), random.randrange(256), random.randrange(256)) for _ in range(420 * 420)])
small.save(r'''${soft}''', 'JPEG', quality=30)
`, 'utf8');
execFileSync(python, [path.join(tmp, 'make.py')]);

const env = {
    ...process.env,
    TT_BG_DIR: bg,
    TT_BG_BACKUP: backup,
    TT_BG_LOCK: path.join(state, 'lock'),
    TT_BG_SKIP: path.join(state, 'skip.json'),
    TT_BG_MAX_BYTES: '1000',
    TT_BG_MAX_EDGE: '10000',
    TT_BG_MIN_GAIN: '0.98',
};
const run = () => execFileSync(python, [script], { env, encoding: 'utf8' });
const pathOf = (name) => path.join(backup, name);
const leftovers = () => fs.readdirSync(bg).filter((name) => name.startsWith('.bgs-'));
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

console.log('bg-shrink');
const noiseBefore = sha1(noise);
const softBefore = sha1(soft);

test('第一轮：能压小的图被替换，原图进备份', () => {
    const output = run();
    assert.ok(fs.statSync(noise).size < fs.statSync(pathOf('noise.png')).size, 'noise.png 应该变小了');
    assert.equal(sha1(pathOf('noise.png')), noiseBefore, '备份必须是原图');
    assert.ok(output.includes('[ok] noise.png'), output);
});

test('第二轮的同一份字节：直接跳过，不再重编码', () => {
    const afterFirst = sha1(noise);
    const output = run();
    assert.equal(sha1(noise), afterFirst, '没变过的文件不该被再压一次');
    assert.ok(!output.includes('[ok] noise.png'), output);
});

test('压不小（反而更大）：保留原图，不替换', () => {
    assert.equal(sha1(soft), softBefore, 'soft.jpg 不该被 q85 重编码覆盖');
    assert.equal(sha1(pathOf('soft.jpg')), softBefore, '备份是原图');
    assert.ok(fs.statSync(soft).size > 1000);
});

test('备忘丢失后再跑：备份仍必须是原图，不能被压缩版覆盖', () => {
    fs.rmSync(env.TT_BG_SKIP, { force: true });
    run();
    assert.equal(sha1(pathOf('noise.png')), noiseBefore, '老 bug：这里会把压缩版当原图写进备份');
    assert.equal(sha1(pathOf('soft.jpg')), softBefore);
});

test('不留临时文件', () => {
    assert.deepEqual(leftovers(), []);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed}/5 项通过`);
