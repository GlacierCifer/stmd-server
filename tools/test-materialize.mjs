/**
 * 物化自测：拿一份干净的酒馆源码检出跑完整流程。
 *
 * 用法：
 *   node tools/test-materialize.mjs --st D:/AI/Work/st-sandbox/SillyTavern
 *
 * 覆盖：状态三态 / dry-run 不落盘 / 物化 / 幂等 / 标记 / 行尾 / 全量还原 → git 干净 /
 *       被外部改过不覆盖 / 版本闸门拦截 / 备份缺失拒绝还原 / 关一个补丁只重放该文件。
 * 结束时会把源码目录还原到 git 干净状态。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { materialize, revertAll, status } from '../services/plugins/tavern-tools/materialize.mjs';
import { applyPatch } from '../services/plugins/tavern-tools/boot/engine.mjs';
import * as safeFs from '../services/plugins/tavern-tools/safeFs.mjs';

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
    const at = argv.indexOf(`--${name}`);
    return at === -1 ? fallback : argv[at + 1];
};
const ST = path.resolve(flag('st', ''));
if (!flag('st')) {
    console.error('需要 --st <酒馆源码目录>');
    process.exit(2);
}
const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

function sh(cmd, args, cwd) {
    return execFileSync(cmd, args, { cwd, encoding: 'utf8' });
}

// 临时 ROOT：只放 patches/ 和 state/，备份写在这里，不污染仓库
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'stmd-mat-'));
fs.cpSync(path.join(repo, 'patches'), path.join(ROOT, 'patches'), { recursive: true });
fs.mkdirSync(path.join(ROOT, 'state'), { recursive: true });
const STATE = path.join(ROOT, 'state', 'patches.json');
const writeState = (value) => fs.writeFileSync(STATE, JSON.stringify(value), 'utf8');
writeState({});

const gitClean = () => sh('git', ['-C', ST, 'status', '--porcelain'], ST).trim() === '';
const resetSandbox = () => {
    sh('git', ['-C', ST, 'checkout', '--', '.'], ST);
    sh('git', ['-C', ST, 'clean', '-fd'], ST);
};
const cleanMine = () => {
    fs.rmSync(path.join(ROOT, 'backup'), { recursive: true, force: true });
    resetSandbox();
};

let passed = 0;
const queue = [];
const test = (name, fn) => queue.push({ name, fn });

console.log('materialize');

test('初始状态：8 个文件全是原版，版本闸门通过', () => {
    cleanMine();
    const result = status(ROOT, ST);
    assert.equal(result.gate.ok, true);
    assert.equal(result.files.length, 9);
    assert.ok(result.files.every((f) => f.state === 'original'), JSON.stringify(result.files.map((f) => [f.target, f.state])));
});

test('dry-run：只出计划，一个字节都不写', () => {
    cleanMine();
    const sample = path.join(ST, 'public', 'script.js');
    const before = fs.readFileSync(sample, 'utf8');
    const result = materialize(ROOT, ST, { dryRun: true });
    assert.equal(result.ok, true);
    assert.equal(result.changed.length, 9);
    assert.equal(fs.readFileSync(sample, 'utf8'), before);
    assert.equal(gitClean(), true);
});

test('物化：8 个文件全改，diff 只有这 8 个文件', () => {
    cleanMine();
    const result = materialize(ROOT, ST);
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.changed.length, 9);
    const diff = sh('git', ['-C', ST, 'diff', '--name-only'], ST).trim().split('\n').filter(Boolean);
    assert.equal(diff.length, 9, diff.join(','));
    const st = status(ROOT, ST);
    assert.ok(st.files.every((f) => f.state === 'patched'), JSON.stringify(st.files.map((f) => [f.target, f.state])));
});

test('标记：每个文件的末尾都有一行 // [stmd-patched: ...]', () => {
    const targets = status(ROOT, ST).files.map((f) => f.target);
    for (const target of targets) {
        const text = fs.readFileSync(path.join(ST, target), 'utf8');
        assert.match(text.trimEnd().split(/\r?\n/).pop(), /^\/\/ \[stmd-patched: .+\]$/, target);
    }
});

test('行尾不变：CRLF 检出打完补丁仍是 CRLF', () => {
    const sample = path.join(ST, 'public', 'script.js');
    const text = fs.readFileSync(sample, 'utf8');
    const crlf = (text.match(/\r\n/g) || []).length;
    const lf = (text.match(/\n/g) || []).length;
    // 同一份检出里行尾应当统一：要么全 CRLF，要么全 LF（不能让补丁把行尾改掉一截）
    assert.ok(crlf === 0 || crlf === lf, `CRLF ${crlf} / LF ${lf}`);
});

test('幂等：再物化一次什么都不改', () => {
    const before = new Map(status(ROOT, ST).files.map((f) => [f.target, fs.statSync(path.join(ST, f.target)).mtimeMs]));
    const result = materialize(ROOT, ST);
    assert.equal(result.ok, true);
    assert.equal(result.changed.length, 0, JSON.stringify(result.changed));
    assert.equal(result.skipped.length, 9);
    for (const [target, mtime] of before) {
        assert.equal(fs.statSync(path.join(ST, target)).mtimeMs, mtime, target);
    }
});

test('被外部改过：拒绝覆盖，文件原样不动', () => {
    const target = 'public/script.js';
    const full = path.join(ST, target);
    const backup = fs.readFileSync(full, 'utf8');
    const tampered = backup + '\n// 外部改的\n';
    fs.writeFileSync(full, tampered, 'utf8');
    const result = materialize(ROOT, ST);
    assert.equal(result.ok, false);
    assert.equal(result.reason, undefined);
    assert.ok(result.errors.some((e) => e.reason === 'modified-externally' && e.target === target));
    assert.equal(fs.readFileSync(full, 'utf8'), tampered);
    fs.writeFileSync(full, backup, 'utf8');
});

test('备份缺失：拒绝还原/替换，不许"先替换再说"', () => {
    const journalFile = path.join(ROOT, 'backup', 'materialized', 'journal.json');
    const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
    const entry = journal.files['public/script.js'];
    const backupPath = path.join(journal.backupDir, entry.backup);
    fs.rmSync(backupPath);
    const result = materialize(ROOT, ST);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.reason === 'missing-backup'));
    const reverted = revertAll(ROOT, ST);
    assert.equal(reverted.ok, false);
    assert.ok(reverted.errors.some((e) => e.reason === 'missing-backup'));
});

test('全量还原：git 必须干净、状态回到原版', () => {
    cleanMine();
    materialize(ROOT, ST);
    const result = revertAll(ROOT, ST);
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.restored.length, 9);
    assert.equal(gitClean(), true, sh('git', ['-C', ST, 'status', '--porcelain'], ST));
    const st = status(ROOT, ST);
    assert.ok(st.files.every((f) => f.state === 'original'));
});

test('版本闸门：没审计的补丁一个都不打（默认只跳过，strict 才整次拒绝）', () => {
    cleanMine();
    const prev = process.env.TT_ST_VERSION;
    process.env.TT_ST_VERSION = '1.20.0';
    try {
        const result = materialize(ROOT, ST);
        assert.equal(result.ok, true);
        assert.equal(result.changed.length, 0, '一个新版本不能盲目打补丁');
        assert.ok(result.skippedUnsupported.length >= 14, JSON.stringify(result.skippedUnsupported));
        assert.equal(gitClean(), true);
        const strict = materialize(ROOT, ST, { strict: true });
        assert.equal(strict.ok, false);
        assert.equal(strict.reason, 'version-gate');
        assert.equal(gitClean(), true);
    } finally {
        if (prev === undefined) delete process.env.TT_ST_VERSION;
        else process.env.TT_ST_VERSION = prev;
    }
});

test('关掉一个补丁：只重放受影响文件，其它文件不动', () => {
    cleanMine();
    materialize(ROOT, ST);
    const other = 'public/scripts/backgrounds.js';
    const otherMtime = fs.statSync(path.join(ST, other)).mtimeMs;
    writeState({ 'world-info-reuse': false });
    const result = materialize(ROOT, ST);
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    const worldInfo = fs.readFileSync(path.join(ST, 'public/scripts/world-info.js'), 'utf8');
    assert.ok(!worldInfo.includes('[tavern-tools]'), '关掉的补丁不该还留着改动');
    assert.equal(fs.statSync(path.join(ST, other)).mtimeMs, otherMtime, '没受影响的文件不该被重写');
    writeState({});
});

test('journal 丢失：status 报 unmanaged，off 必须失败（不能假成功）', () => {
    cleanMine();
    materialize(ROOT, ST);
    fs.rmSync(path.join(ROOT, 'backup', 'materialized', 'journal.json'));
    const st = status(ROOT, ST);
    assert.ok(st.files.every((f) => f.state === 'unmanaged'), JSON.stringify(st.files.map((f) => [f.target, f.state])));
    const off = revertAll(ROOT, ST);
    assert.equal(off.ok, false, '没有 journal 还报成功 = 骗人');
    assert.ok(off.errors.some((e) => e.reason === 'unmanaged-files'));
    assert.equal(gitClean(), false, '文件确实还改着，不该被假装成还原了');
});

test('落盘中途失败：不留临时文件、journal 留下已完成条目、重跑能自愈', () => {
    cleanMine();
    const full = path.join(ST, 'public/scripts/openai.js');
    fs.chmodSync(full, 0o444); // 只读：模拟磁盘满/被占用
    const failed = materialize(ROOT, ST);
    fs.chmodSync(full, 0o666);
    assert.equal(failed.ok, false, '写不进去必须报失败');
    assert.ok(failed.changed.length > 0, '失败前写成功的文件要如实报出来');
    assert.ok(fs.existsSync(path.join(ROOT, 'backup', 'materialized', 'journal.json')), '失败也要留下 journal');
    const leftovers = fs.readdirSync(path.join(ST, 'public/scripts')).filter((n) => n.includes('.safe-'));
    assert.deepEqual(leftovers, [], '不许把临时文件留在源码树里');
    const again = materialize(ROOT, ST);
    assert.equal(again.ok, true, JSON.stringify(again.errors));
    assert.equal(status(ROOT, ST).files.every((f) => f.state === 'patched'), true);
    const rev = revertAll(ROOT, ST);
    assert.equal(rev.ok, true, JSON.stringify(rev.errors));
    assert.equal(gitClean(), true);
});

test('--root 指错（里面没有 patches）：拒绝，而不是 ok:true 假成功', () => {
    const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stmd-empty-'));
    fs.mkdirSync(path.join(emptyRoot, 'state'), { recursive: true });
    const res = materialize(emptyRoot, ST);
    fs.rmSync(emptyRoot, { recursive: true, force: true });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'no-patches-found');
});

test('前置补丁被关：报 requires-disabled，而不是笼统 anchor-missing', () => {
    cleanMine();
    writeState({ 'parallel-startup-init': false });
    const res = materialize(ROOT, ST);
    writeState({});
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'requires-disabled');
    assert.ok(res.blocked.some((b) => b.id === 'defer-heavy-init'), JSON.stringify(res.blocked));
    assert.equal(gitClean(), true);
});

test('dry-run 之后 safeFs 的全局 dryRun 必须复位（否则后续真实写入会静默空跑）', () => {
    cleanMine();
    assert.equal(safeFs.isDryRun(), false);
    const preview = materialize(ROOT, ST, { dryRun: true });
    assert.equal(preview.ok, true);
    assert.equal(safeFs.isDryRun(), false, '预览用完必须复位，否则备份/清理/遥测全部变成空跑还报成功');
    const real = materialize(ROOT, ST);
    assert.equal(real.ok, true, JSON.stringify(real.errors));
    assert.equal(gitClean(), false, '复位后真实物化必须真的写盘');
});

test('旧文件补丁模式留下的改动（无标记、无 journal）：不能当原版', () => {
    cleanMine();
    // 模拟 0.8.3 之前的「文件补丁模式」：直接改源码，不打标记、不写 journal
    const target = 'public/scripts/world-info.js';
    const dir = path.join(ROOT, 'patches', 'perf', 'world-info-reuse');
    const before = fs.readFileSync(path.join(dir, 'hunk-0.before.txt'), 'utf8');
    const after = fs.readFileSync(path.join(dir, 'hunk-0.after.txt'), 'utf8');
    const full = path.join(ST, target);
    const raw = fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
    assert.ok(raw.includes(before), '沙盒源码应该包含这个补丁的锚点');
    fs.writeFileSync(full, raw.replace(before, after), 'utf8');

    const st = status(ROOT, ST);
    const entry = st.files.find((f) => f.target === target);
    assert.equal(entry.state, 'modified', '已经被改过的文件不能报「原版」');

    const res = materialize(ROOT, ST);
    assert.equal(res.ok, false, '不能把已改过的文件当原版备份下来');
    assert.ok(res.errors.some((e) => e.reason === 'already-materialized-without-journal' && e.target === target), JSON.stringify(res.errors));

    // off 也不能假装成功：这种文件同样还原不了，必须列进 unmanaged 并给出处理提示
    const off = revertAll(ROOT, ST);
    assert.equal(off.ok, false);
    assert.ok((off.unmanaged || []).includes(target), JSON.stringify(off.unmanaged));
});

test('补丁替换文本含 $：不能被当成替换模式展开', () => {
    // 字符串版 String.replace 会把 $& / $1 / $` 展开成锚点或捕获组；
    // 酒馆源码里 `'$1'` 这类写法很常见，必须走函数替换。
    const patch = {
        id: 'dollar',
        hunks: [{ before: 'const anchor = 1;', after: 'const dollar = "$& $1 $$ $`";' }],
    };
    const result = applyPatch('head\nconst anchor = 1;\ntail', patch);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.text, 'head\nconst dollar = "$& $1 $$ $`";\ntail');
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

cleanMine();
fs.rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${passed}/${queue.length} 项通过`);


