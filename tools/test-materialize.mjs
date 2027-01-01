/**
 * 物化自测：拿一份干净的酒馆源码检出跑完整流程。
 *
 * 用法：
 *   node tools/test-materialize.mjs --st D:/AI/Work/st-sandbox/SillyTavern
 *
 * 覆盖：状态三态 / dry-run 不落盘 / 物化 / 幂等 / 标记 / 行尾 / 全量还原 → git 干净 /
 *       被外部改过不覆盖 / 版本闸门拦截 / 备份损坏时从官方归档补回 / 关一个补丁只重放该文件。
 * 结束时会把源码目录还原到 git 干净状态。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { materialize, revertAll, status } from '../services/plugins/tavern-tools/materialize.mjs';
import { applyPatch, inRange } from '../services/plugins/tavern-tools/boot/engine.mjs';
import { loadVersion } from '../services/plugins/tavern-tools/originals.mjs';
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
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sh(cmd, args, cwd) {
    return execFileSync(cmd, args, { cwd, encoding: 'utf8' });
}

// 临时 ROOT：只放 patches/ 和 state/，备份写在这里，不污染仓库
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'stmd-mat-'));
fs.cpSync(path.join(repo, 'patches'), path.join(ROOT, 'patches'), { recursive: true });
// 这个自测的沙盒固定是 1.19.1；只支持更高版本（比如 1.20.1 才新增的调用点）的补丁，
// 以及默认关闭、要用户自己开的补丁（Logo 替换 / 启动画面自定义）不拿它们来算这个自测的
// 默认启用目标文件数 / 闸门。它们由 audit-originals 的逐版本审计单独校验。
const sandboxVersion = (() => {
    try { return JSON.parse(fs.readFileSync(path.join(ST, 'package.json'), 'utf8')).version; } catch { return ''; }
})();
for (const group of fs.readdirSync(path.join(ROOT, 'patches'), { withFileTypes: true })) {
    if (!group.isDirectory()) continue;
    for (const item of fs.readdirSync(path.join(ROOT, 'patches', group.name), { withFileTypes: true })) {
        if (!item.isDirectory()) continue;
        const dir = path.join(ROOT, 'patches', group.name, item.name);
        let meta = null;
        try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); } catch { /* 无 meta 的目录本来也不会被读取 */ }
        const supports = Array.isArray(meta?.supports) ? meta.supports : [];
        if (sandboxVersion && supports.length && !supports.some((range) => inRange(sandboxVersion, range))) {
            fs.rmSync(dir, { recursive: true, force: true });
            continue;
        }
        if (meta?.defaultEnabled === false) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
}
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

test('初始状态：全部目标文件是原版，版本闸门通过', () => {
    cleanMine();
    const result = status(ROOT, ST);
    assert.equal(result.gate.ok, true);
    assert.equal(result.files.length, 14);
    assert.ok(result.files.every((f) => f.state === 'original'), JSON.stringify(result.files.map((f) => [f.target, f.state])));
});

test('dry-run：只出计划，一个字节都不写', () => {
    cleanMine();
    const sample = path.join(ST, 'public', 'script.js');
    const before = fs.readFileSync(sample, 'utf8');
    const result = materialize(ROOT, ST, { dryRun: true });
    assert.equal(result.ok, true);
    assert.equal(result.changed.length, 14);
    assert.equal(fs.readFileSync(sample, 'utf8'), before);
    assert.equal(gitClean(), true);
});

test('物化：全部目标文件全改，diff 只有这些文件', () => {
    cleanMine();
    const result = materialize(ROOT, ST);
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.changed.length, 14);
    const diff = sh('git', ['-C', ST, 'diff', '--name-only'], ST).trim().split('\n').filter(Boolean);
    assert.equal(diff.length, 14, diff.join(','));
    const st = status(ROOT, ST);
    assert.ok(st.files.every((f) => f.state === 'patched'), JSON.stringify(st.files.map((f) => [f.target, f.state])));
});

test('标记：HTML 用 <!-- -->、CSS 用块注释、JS 用 //，均单行在文件尾', () => {
    const targets = status(ROOT, ST).files.map((f) => f.target);
    const htmlTargets = targets.filter((target) => /\.html?$/i.test(target));
    const cssTargets = targets.filter((target) => /\.css$/i.test(target));
    assert.ok(htmlTargets.length > 0, '测试夹具里应至少有一个 HTML 目标');
    assert.ok(cssTargets.length > 0, '测试夹具里应至少有一个 CSS 目标');
    for (const target of targets) {
        const text = fs.readFileSync(path.join(ST, target), 'utf8');
        const last = text.trimEnd().split(/\r?\n/).pop();
        if (/\.html?$/i.test(target)) {
            assert.match(last, /^<!-- \[stmd-patched: .+\] -->$/, target);
            assert.equal(text.includes('// [stmd-patched:'), false, `${target} 不得含 JS 风格的 // 尾标记`);
            assert.equal(/<!-- \[stmd-patched:/.test(text), true, `${target} 应有 HTML 注释尾标记`);
        } else if (/\.css$/i.test(target)) {
            assert.match(last, /^\/\* \[stmd-patched: .+\] \*\/$/, target);
            assert.equal(text.includes('// [stmd-patched:'), false, `${target} 不得含 JS 风格的 // 尾标记`);
        } else {
            assert.match(last, /^\/\/ \[stmd-patched: .+\]$/, target);
        }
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
    assert.equal(result.skipped.length, 14);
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

test('备份损坏：原版同名归档能补位，不阻塞卸载', () => {
    const journalFile = path.join(ROOT, 'backup', 'materialized', 'journal.json');
    const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
    const entry = journal.files['public/script.js'];
    const backupPath = path.join(journal.backupDir, entry.backup);
    fs.rmSync(backupPath);
    const result = materialize(ROOT, ST);
    const reverted = revertAll(ROOT, ST);
    assert.equal(reverted.ok, true, JSON.stringify(reverted.errors));
    assert.equal(gitClean(), true, '官方归档与同代原版一致时应恢复干净');
    assert.ok(reverted.restoreSources.some((x) => x.target === 'public/script.js' && x.source === 'archive'), JSON.stringify(reverted.restoreSources));
});

test('全量还原：git 必须干净、状态回到原版', () => {
    cleanMine();
    materialize(ROOT, ST);
    const result = revertAll(ROOT, ST);
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.restored.length, 14);
    assert.equal(gitClean(), true, sh('git', ['-C', ST, 'status', '--porcelain'], ST));
    const st = status(ROOT, ST);
    assert.ok(st.files.every((f) => f.state === 'original'));
});

test('版本闸门：没审计的补丁一个都不打（默认只跳过，strict 才整次拒绝）', () => {
    cleanMine();
    const prev = process.env.TT_ST_VERSION;
    process.env.TT_ST_VERSION = '1.21.0';
    try {
        const result = materialize(ROOT, ST);
        assert.equal(result.ok, true);
        assert.equal(result.changed.length, 0, '一个新版本不能盲目打补丁');
        assert.ok(result.skippedUnsupported.length >= 15, JSON.stringify(result.skippedUnsupported));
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

test('官方已修掉的补丁不参与版本闸门（1.20.2）', () => {
    cleanMine();
    const prev = process.env.TT_ST_VERSION;
    process.env.TT_ST_VERSION = '1.20.2';
    try {
        const result = status(ROOT, ST);
        assert.equal(result.gate.ok, true, JSON.stringify(result.gate));
        assert.ok(!result.gate.unsupported.includes('st-6250-card-replace'), JSON.stringify(result.gate));
        assert.ok(result.files.every((f) => !f.patches.includes('st-6250-card-replace')));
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
    // 这个文件上现在叠了两个补丁：只断言被关掉的 world-info-reuse 的正文没有了，
    // 同文件上另一个仍启用的补丁必须保留（旧的 `includes('[tavern-tools]')` 判据会把两者混在一起）。
    assert.ok(!worldInfo.includes('复用 getSettings() 已经取回的整份负载'), '关掉的补丁不该还留着改动');
    assert.ok(worldInfo.includes('[tavern-tools] 世界书预算'), '同文件上仍启用的补丁不该被一起抹掉');
    assert.equal(fs.statSync(path.join(ST, other)).mtimeMs, otherMtime, '没受影响的文件不该被重写');
    writeState({});
});

test('关掉 wi-token-budget：预算代码回到原样，同文件的 world-info-reuse 仍保留', () => {
    cleanMine();
    const first = materialize(ROOT, ST);
    assert.equal(first.ok, true, JSON.stringify(first.errors));
    const before = fs.readFileSync(path.join(ST, 'public/scripts/world-info.js'), 'utf8');
    assert.ok(before.includes('newContentTokens'), '启用时应有 wi-token-budget 的代码');

    writeState({ 'wi-token-budget': false });
    try {
        const result = materialize(ROOT, ST);
        assert.equal(result.ok, true, JSON.stringify(result.errors));
        const after = fs.readFileSync(path.join(ST, 'public/scripts/world-info.js'), 'utf8');
        assert.ok(!after.includes('newContentTokens'), '关掉后不该还留着 wi-token-budget 的代码/注释');
        assert.ok(!after.includes('[tavern-tools] 世界书预算'), '关掉后不该还留着预算补丁的注释');
        assert.ok(after.includes('getTokenCountAsync(newContent)'), '原始预算计数代码应回来');
        assert.ok(after.includes('复用 getSettings() 已经取回的整份负载'), '同文件其它补丁必须保留');
        assert.equal((after.match(/\[stmd-patched:/g) || []).length, 1, '文件尾标记应只剩一个');

        writeState({});
        const again = materialize(ROOT, ST);
        assert.equal(again.ok, true, JSON.stringify(again.errors));
        assert.equal(fs.readFileSync(path.join(ST, 'public/scripts/world-info.js'), 'utf8'), before, '重新启用应完全回到之前那份文件');
    } finally {
        writeState({});
        cleanMine();
    }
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
    assert.ok(res.errors.some((e) => e.reason === 'modified-externally' && e.target === target), JSON.stringify(res.errors));
    assert.ok(res.conflicts.some((c) => c.target === target && c.action === 'required'), JSON.stringify(res.conflicts));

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

test('安装遇到其他插件改过的文件：先报冲突；明确同意后才备份替换', () => {
    cleanMine();
    const target = 'public/scripts/openai.js';
    const full = path.join(ST, target);
    const foreign = fs.readFileSync(full, 'utf8') + '\n// 另一个插件的改动\n';
    fs.writeFileSync(full, foreign, 'utf8');

    const blocked = materialize(ROOT, ST);
    assert.equal(blocked.ok, false);
    assert.ok(blocked.errors.some((e) => e.target === target && e.reason === 'modified-externally'), JSON.stringify(blocked.errors));
    assert.ok(blocked.conflicts.some((c) => c.target === target && c.action === 'required'), JSON.stringify(blocked.conflicts));
    assert.equal(fs.readFileSync(full, 'utf8'), foreign, '没同意前不允许动冲突文件');
    assert.equal(sh('git', ['-C', ST, 'diff', '--name-only'], ST).trim(), target, '预检发现冲突时其它文件也不能先写');

    const accepted = materialize(ROOT, ST, { replaceTargets: [target] });
    assert.equal(accepted.ok, true, JSON.stringify(accepted.errors));
    assert.ok(accepted.conflictBackups.some((b) => b.target === target), JSON.stringify(accepted.conflictBackups));
    const snapshot = accepted.conflictBackups.find((b) => b.target === target);
    assert.equal(fs.readFileSync(snapshot.path, 'utf8'), foreign, '必须保留被替换的外部版本');
    assert.match(fs.readFileSync(full, 'utf8'), /\[stmd-patched:/);

    const restored = revertAll(ROOT, ST);
    assert.equal(restored.ok, true, JSON.stringify(restored.errors));
    assert.equal(gitClean(), true, '卸载回官方原版；外部版本留在冲突快照中');
    assert.equal(fs.readFileSync(snapshot.path, 'utf8'), foreign);
});

test('外部把目标截成空文件后同意替换：空冲突也必须有快照', () => {
    cleanMine();
    const target = 'public/scripts/openai.js';
    fs.writeFileSync(path.join(ST, target), '', 'utf8');
    const blocked = materialize(ROOT, ST);
    assert.equal(blocked.ok, false);
    assert.ok(blocked.conflicts.some((c) => c.target === target));
    const accepted = materialize(ROOT, ST, { replaceTargets: [target] });
    assert.equal(accepted.ok, true, JSON.stringify(accepted.errors));
    const snapshot = accepted.conflictBackups.find((b) => b.target === target);
    assert.ok(snapshot, '0 字节外部版本也必须留冲突快照');
    assert.equal(fs.readFileSync(snapshot.path, 'utf8'), '');
    assert.equal(revertAll(ROOT, ST).ok, true);
    assert.equal(gitClean(), true);
});

test('冲突选择跳过并继续：保留冲突文件，其余补丁照常应用', () => {
    cleanMine();
    writeState({});
    const targets = ['public/scripts/openai.js', 'public/scripts/world-info.js'];
    const foreign = new Map();
    for (const target of targets) {
        const text = fs.readFileSync(path.join(ST, target), 'utf8') + '\n// other plugin\n';
        foreign.set(target, text);
        fs.writeFileSync(path.join(ST, target), text, 'utf8');
    }
    const skipped = materialize(ROOT, ST, { skipTargets: targets });
    assert.equal(skipped.ok, true, JSON.stringify(skipped.errors));
    assert.equal(skipped.changed.length, 12, JSON.stringify(skipped.changed));
    assert.equal(skipped.conflicts.length, 2);
    assert.ok(skipped.conflicts.every((c) => c.action === 'skip'));
    assert.equal(skipped.skippedExternal.length, 2);
    for (const target of targets) assert.equal(fs.readFileSync(path.join(ST, target), 'utf8'), foreign.get(target));
    assert.equal(status(ROOT, ST).files.filter((f) => f.state === 'patched').length, 12);

    const rest = materialize(ROOT, ST, { replaceTargets: targets });
    assert.equal(rest.ok, true, JSON.stringify(rest.errors));
    assert.equal(rest.conflictBackups.length, 2);
    assert.equal(status(ROOT, ST).files.filter((f) => f.state === 'patched').length, 14);
    assert.equal(revertAll(ROOT, ST).ok, true);
    assert.equal(gitClean(), true);
});

test('历史补丁指纹：补丁集变化后，旧产物仍能被认成我们的并还原', () => {
    cleanMine();
    writeState({});
    try {
        assert.equal(materialize(ROOT, ST).ok, true);
        const target = 'public/script.js';
        const full = path.join(ST, target);
        const journalFile = path.join(ROOT, 'backup', 'materialized', 'journal.json');
        const oldPatched = fs.readFileSync(full, 'utf8');
        const oldHash = JSON.parse(fs.readFileSync(journalFile, 'utf8')).files[target].patchedSha1;

        writeState({ 'st-6250-card-replace': false });
        const changed = materialize(ROOT, ST);
        assert.equal(changed.ok, true, JSON.stringify(changed.errors));
        const entry = JSON.parse(fs.readFileSync(journalFile, 'utf8')).files[target];
        assert.notEqual(entry.patchedSha1, oldHash);
        assert.ok(entry.patchedHistory.includes(oldHash), '换补丁集时必须记住旧补丁产物哈希');

        // 模拟某处仍留着一份上一版我们的补丁产物（磁盘内容等于历史哈希）。
        fs.writeFileSync(full, oldPatched, 'utf8');
        const st = status(ROOT, ST).files.find((f) => f.target === target);
        assert.equal(st.state, 'patched');
        const restored = revertAll(ROOT, ST);
        assert.equal(restored.ok, true, JSON.stringify(restored.errors));
        assert.ok(restored.restored.includes(target));
        assert.equal(gitClean(), true);
    } finally {
        writeState({});
    }
});

test('安装后文件又被外部改写：允许卸载清场，但原样跳过且可重复执行', () => {
    cleanMine();
    assert.equal(materialize(ROOT, ST).ok, true);
    const target = 'public/scripts/openai.js';
    const full = path.join(ST, target);
    const changed = fs.readFileSync(full, 'utf8') + '\n// 被其他来源继续改过\n';
    fs.writeFileSync(full, changed, 'utf8');

    const first = revertAll(ROOT, ST, { allowExternal: true });
    assert.equal(first.ok, true, JSON.stringify(first.errors));
    assert.equal(fs.readFileSync(full, 'utf8'), changed, '外部文件必须一个字节都不动');
    assert.ok(first.skippedExternal.some((x) => x.target === target), JSON.stringify(first.skippedExternal));
    assert.equal(first.restored.length, 13, JSON.stringify(first.restored));
    assert.equal(sh('git', ['-C', ST, 'diff', '--name-only'], ST).trim(), target);

    const second = revertAll(ROOT, ST, { allowExternal: true });
    assert.equal(second.ok, true, JSON.stringify(second.errors));
    assert.equal(second.restored.length, 0);
    assert.equal(fs.readFileSync(full, 'utf8'), changed);
});

test('正常升级把补丁覆盖成新版官方原版：卸载跳过且不拿旧备份回盖', () => {
    cleanMine();
    const prev = process.env.TT_ST_VERSION;
    // 1.18.0 -> 1.19.1 有 6 个目标文件内容真的变了，才能模拟“旧补丁被新版原版覆盖”。
    const oldSet = loadVersion(ROOT, '1.18.0');
    assert.equal(oldSet.ok, true, oldSet.reason);
    for (const [target, item] of Object.entries(oldSet.files)) {
        fs.writeFileSync(path.join(ST, target), item.text, 'utf8');
    }
    process.env.TT_ST_VERSION = '1.18.0';
    try {
        const old = materialize(ROOT, ST);
        assert.equal(old.ok, true, JSON.stringify(old.errors));
    } finally {
        if (prev === undefined) delete process.env.TT_ST_VERSION; else process.env.TT_ST_VERSION = prev;
    }
    // 用户绕过 stmd 的升级流程直接让 git 覆盖了酒馆源码；文件回到 1.19.1 官方原版。
    sh('git', ['-C', ST, 'checkout', '--', '.'], ST);
    assert.equal(gitClean(), true, '模拟 git 升级到 1.19.1 的干净工作区');

    // 严格 off 路径（面板总开关关闭）同样应该把“已被新版官方原版覆盖”的旧记录销掉，而不是报冲突。
    const result = revertAll(ROOT, ST);
    assert.equal(result.ok, true, JSON.stringify({ errors: result.errors, originals: result.originals, skipped: result.skipped }));
    assert.equal(result.restored.length, 0);
    assert.ok(result.skippedExternal.length > 0);
    assert.ok(result.skippedExternal.every((x) => x.source === 'upstream-original'), JSON.stringify(result.skippedExternal));
    assert.equal(gitClean(), true, '旧备份绝不能把文件降回 1.18.0');
});

test('用户直接 git 升级后：旧记录不吓人，可直接在新版原版上重建补丁', () => {
    cleanMine();
    const prev = process.env.TT_ST_VERSION;
    const oldSet = loadVersion(ROOT, '1.18.0');
    assert.equal(oldSet.ok, true, oldSet.reason);
    for (const [target, item] of Object.entries(oldSet.files)) {
        fs.writeFileSync(path.join(ST, target), item.text, 'utf8');
    }
    process.env.TT_ST_VERSION = '1.18.0';
    try {
        assert.equal(materialize(ROOT, ST).ok, true);
    } finally {
        if (prev === undefined) delete process.env.TT_ST_VERSION; else process.env.TT_ST_VERSION = prev;
    }
    sh('git', ['-C', ST, 'checkout', '--', '.'], ST);
    const st = status(ROOT, ST);
    assert.ok(st.files.every((f) => f.state === 'original'), JSON.stringify(st.files.map((f) => [f.target, f.state])));

    const again = materialize(ROOT, ST);
    assert.equal(again.ok, true, JSON.stringify(again.errors));
    assert.equal(again.conflicts.length, 0);
    assert.equal(gitClean(), false);
    const rev = revertAll(ROOT, ST);
    assert.equal(rev.ok, true, JSON.stringify(rev.errors));
    assert.equal(gitClean(), true);
});

test('备份区整个丢失/损坏：由官方归档重算认领自己的产物并恢复', () => {
    cleanMine();
    assert.equal(materialize(ROOT, ST).ok, true);
    fs.rmSync(path.join(ROOT, 'backup'), { recursive: true, force: true });
    const result = revertAll(ROOT, ST, { allowExternal: true });
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.restored.length, 14, JSON.stringify(result.restored));
    assert.ok(result.restoreSources.every((x) => x.source === 'archive'), JSON.stringify(result.restoreSources));
    assert.equal(gitClean(), true);
});

test('journal 本身损坏：仍能由官方原版精确重算并找回我们的产物', () => {
    cleanMine();
    assert.equal(materialize(ROOT, ST).ok, true);
    fs.writeFileSync(path.join(ROOT, 'backup', 'materialized', 'journal.json'), '{ 这不是 JSON', 'utf8');
    const result = revertAll(ROOT, ST, { allowExternal: true });
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.restored.length, 14);
    assert.equal(gitClean(), true);
});

test('旧 journal 无代际字段的 entry 不会被顶层新版本伪造为同代', () => {
    cleanMine();
    assert.equal(materialize(ROOT, ST).ok, true);
    const journalFile = path.join(ROOT, 'backup', 'materialized', 'journal.json');
    const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
    for (const entry of Object.values(journal.files)) delete entry.baselineVersion;
    journal.stVersion = '1.18.0'; // 模拟老版本 0.8.59 写出的、entry 没有代际字段的 v1 journal
    fs.writeFileSync(journalFile, JSON.stringify(journal, null, 2), 'utf8');

    const skipped = materialize(ROOT, ST, { only: ['public/index.html'] });
    assert.equal(skipped.ok, true, JSON.stringify(skipped.errors));
    const after = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
    assert.equal(after.stVersion, '1.19.1');
    assert.ok(Object.values(after.files).every((entry) => entry.baselineVersion === undefined), '不能把缺代际的旧 entry 固化成新版本');
    const restored = revertAll(ROOT, ST);
    assert.equal(restored.ok, true, JSON.stringify(restored.errors));
    assert.equal(gitClean(), true);
});

test('旧代码已污染的 journal：旧备份哈希对不上当前官方原版时拒绝降级回盖', () => {
    cleanMine();
    const oldSet = loadVersion(ROOT, '1.18.0');
    for (const [target, item] of Object.entries(oldSet.files)) {
        fs.writeFileSync(path.join(ST, target), item.text, 'utf8');
    }
    const prev = process.env.TT_ST_VERSION;
    process.env.TT_ST_VERSION = '1.18.0';
    try {
        assert.equal(materialize(ROOT, ST).ok, true);
    } finally {
        if (prev === undefined) delete process.env.TT_ST_VERSION; else process.env.TT_ST_VERSION = prev;
    }
    const journalFile = path.join(ROOT, 'backup', 'materialized', 'journal.json');
    const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
    for (const entry of Object.values(journal.files)) delete entry.baselineVersion;
    journal.stVersion = '1.19.1'; // 旧代码把顶层写成了新版本，但每项原备份还是 1.18.0 的
    fs.writeFileSync(journalFile, JSON.stringify(journal, null, 2), 'utf8');
    const before = new Map(Object.keys(journal.files).map((t) => [t, fs.readFileSync(path.join(ST, t), 'utf8')]));
    const result = revertAll(ROOT, ST);
    assert.equal(result.ok, false, '不能把 1.18.0 备份当成 1.19.1 原版');
    assert.ok(result.errors.some((e) => e.reason === 'baseline-unverified'), JSON.stringify(result.errors));
    for (const [t, text] of before) assert.equal(fs.readFileSync(path.join(ST, t), 'utf8'), text, `${t} 不应被旧备份回盖`);
});

test('旧备份把 avatar 注入块算进原版哈希时仍能从官方归档补回', () => {
    cleanMine();
    writeState({});
    const target = 'public/index.html';
    const full = path.join(ST, target);
    const plain = fs.readFileSync(full, 'utf8');
    const legacyBlock = '<!-- tavern-avatar frontend start -->\n'
        + '<script src="/api/plugins/tavern-avatar/frontend/avatar-opt.js" defer></script>\n'
        + '<!-- tavern-avatar frontend end -->';
    const withAvatarOld = plain.replace('</head>', `    ${legacyBlock}\n</head>`);
    const withAvatarNew = withAvatarOld.replace('/api/plugins/tavern-avatar/frontend/avatar-opt.js', '/api/plugins/tavern-tools/avatar/frontend/avatar-opt.js');
    const sha1 = (text) => createHash('sha1').update(text).digest('hex');
    fs.writeFileSync(full, withAvatarOld, 'utf8');
    assert.equal(materialize(ROOT, ST).ok, true);
    const journalFile = path.join(ROOT, 'backup', 'materialized', 'journal.json');
    const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
    const entry = journal.files[target];
    // 模拟旧版：备份是“官方原版 + avatar 注入块”，entry 没有代际字段。
    fs.writeFileSync(path.join(journal.backupDir, entry.backup), withAvatarOld, 'utf8');
    entry.originalSha1 = sha1(withAvatarOld);
    delete entry.baselineVersion;
    journal.stVersion = '1.19.1';
    fs.writeFileSync(journalFile, JSON.stringify(journal, null, 2), 'utf8');
    const result = revertAll(ROOT, ST);
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(fs.readFileSync(full, 'utf8'), withAvatarNew, '从旧备份还原后仍须写回主插件的新注入地址');
    writeState({});
});

test('0.8.70 换成主插件头像地址后：旧 journal 的哈希里带着旧地址块，仍认作已物化（不是外部改过）', () => {
    cleanMine();
    writeState({});
    const target = 'public/index.html';
    const full = path.join(ST, target);
    const plain = fs.readFileSync(full, 'utf8');
    const legacyBlock = '<!-- tavern-avatar frontend start -->\n'
        + '<script src="/api/plugins/tavern-avatar/frontend/avatar-opt.js" defer></script>\n'
        + '<!-- tavern-avatar frontend end -->';
    const withAvatarOld = plain.replace('</head>', `    ${legacyBlock}\n</head>`);
    const sha1 = (text) => createHash('sha1').update(text).digest('hex');
    fs.writeFileSync(full, withAvatarOld, 'utf8');
    assert.equal(materialize(ROOT, ST).ok, true);
    const journalFile = path.join(ROOT, 'backup', 'materialized', 'journal.json');
    const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
    const entry = journal.files[target];
    const patchedNew = fs.readFileSync(full, 'utf8');
    const patchedOld = patchedNew.replace(
        '/api/plugins/tavern-tools/avatar/frontend/avatar-opt.js',
        '/api/plugins/tavern-avatar/frontend/avatar-opt.js',
    );
    // 模拟 0.8.70 升级前的 journal：original / patched 哈希都带着旧地址的 avatar 块。
    entry.originalSha1 = sha1(withAvatarOld);
    entry.patchedSha1 = sha1(patchedOld);
    delete entry.baselineVersion;
    delete entry.patchedHistory;
    journal.stVersion = '1.19.1';
    fs.writeFileSync(journalFile, JSON.stringify(journal, null, 2), 'utf8');

    // 磁盘上已经是 0.8.70 规范化后的新地址块，状态不能报 modified（总开关会显示「后端响应不认识」）。
    const item = status(ROOT, ST).files.find((f) => f.target === target);
    assert.equal(item.state, 'patched', JSON.stringify(item));
    const again = materialize(ROOT, ST);
    assert.equal(again.ok, true, JSON.stringify(again.errors));
    assert.equal(again.changed.length, 0, JSON.stringify(again.changed));
    writeState({});
});

test('酒馆升级预检：只跳过“当前新版官方原版”，真正外部改动仍拦住且零写入', () => {
    cleanMine();
    assert.equal(materialize(ROOT, ST).ok, true);
    const target = 'public/scripts/openai.js';
    const full = path.join(ST, target);
    const changed = fs.readFileSync(full, 'utf8') + '\n// external before upgrade\n';
    fs.writeFileSync(full, changed, 'utf8');
    const result = revertAll(ROOT, ST, { allowExternal: true, onlyUpstreamOriginal: true });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.target === target && e.reason === 'modified-externally'), JSON.stringify(result.errors));
    assert.equal(fs.readFileSync(full, 'utf8'), changed);
    const after = status(ROOT, ST).files;
    assert.equal(after.filter((f) => f.state === 'patched').length, 13, '有真冲突时不能先把其它文件还原');
    assert.equal(after.find((f) => f.target === target).state, 'modified');
});

test('归档不可用但 HEAD 是当前版本官方标签：只读 git HEAD 仍能识别原版，升级预检不误挡', () => {
    cleanMine();
    assert.equal(materialize(ROOT, ST).ok, true);
    const journalFile = path.join(ROOT, 'backup', 'materialized', 'journal.json');
    const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
    // 模拟旧 journal 记录的是旧版另一组哈希，当前文件已经是新提交里的干净内容。
    for (const entry of Object.values(journal.files)) {
        entry.originalSha1 = '0'.repeat(40);
        entry.patchedSha1 = '1'.repeat(40);
        entry.patchedHistory = [];
    }
    fs.writeFileSync(journalFile, JSON.stringify(journal, null, 2), 'utf8');
    // 新版本的工作区内容来自另一个提交，不等于旧 journal 的补丁输出。
    sh('git', ['-C', ST, 'checkout', '--', '.'], ST);
    fs.mkdirSync(path.join(ROOT, 'upstream'), { recursive: true });
    fs.writeFileSync(path.join(ROOT, 'upstream', 'index.json'), '{}', 'utf8');
    try {
        const st = status(ROOT, ST);
        assert.ok(st.files.every((f) => f.state === 'original' && f.upstreamOriginal), JSON.stringify(st.files.map((f) => [f.target, f.state])));
        const result = revertAll(ROOT, ST, { allowExternal: true, onlyUpstreamOriginal: true });
        assert.equal(result.ok, true, JSON.stringify(result.errors));
        assert.equal(result.restored.length, 0);
        assert.equal(result.skippedExternal.length, 14, JSON.stringify(result.skippedExternal));
        assert.ok(result.skippedExternal.every((x) => x.source === 'upstream-original'));
    } finally {
        fs.rmSync(path.join(ROOT, 'upstream'), { recursive: true, force: true });
    }
});

test('归档缺失时，干净工作区可用只读 git HEAD 作为安装基线', () => {
    cleanMine();
    fs.mkdirSync(path.join(ROOT, 'upstream'), { recursive: true });
    fs.writeFileSync(path.join(ROOT, 'upstream', 'index.json'), '{}', 'utf8');
    try {
        const result = materialize(ROOT, ST);
        assert.equal(result.ok, true, JSON.stringify(result.errors));
        assert.ok(result.originals.error, '应报告归档不可用而改用 Git 基线');
        assert.equal(gitClean(), false);
    } finally {
        fs.rmSync(path.join(ROOT, 'upstream'), { recursive: true, force: true });
    }
});

test('预检有真错误时一个文件也不还原（不再半还原后报失败）', () => {
    cleanMine();
    assert.equal(materialize(ROOT, ST).ok, true);
    const journalFile = path.join(ROOT, 'backup', 'materialized', 'journal.json');
    const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
    const target = 'public/script.js';
    fs.rmSync(path.join(journal.backupDir, journal.files[target].backup));
    fs.mkdirSync(path.join(ROOT, 'upstream'), { recursive: true });
    fs.writeFileSync(path.join(ROOT, 'upstream', 'index.json'), '{}', { encoding: 'utf8' });
    const before = new Map(Object.keys(journal.files).map((t) => [t, fs.readFileSync(path.join(ST, t), 'utf8')]));
    const gitDir = path.join(ST, '.git');
    const hiddenGit = path.join(ST, '.git-hidden-for-test');
    fs.renameSync(gitDir, hiddenGit);
    let result;
    try {
        result = revertAll(ROOT, ST, { allowExternal: true });
    } finally {
        fs.renameSync(hiddenGit, gitDir);
    }
    try {
        assert.equal(result.ok, false);
        assert.ok(result.errors.some((e) => e.target === target && e.reason === 'missing-backup'), JSON.stringify(result.errors));
        for (const [t, text] of before) assert.equal(fs.readFileSync(path.join(ST, t), 'utf8'), text, `${t} 不应被预先还原`);
        assert.equal(status(ROOT, ST).files.find((f) => f.target === target).state, 'patched');
    } finally {
        fs.rmSync(path.join(ROOT, 'upstream'), { recursive: true, force: true });
    }
});

test('向后兼容：旧版 // 尾标记在 HTML/CSS 上仍认作 patched，下一次 materialize 自动迁移为正确注释', () => {
    cleanMine();
    writeState({});
    try {
        const first = materialize(ROOT, ST);
        assert.equal(first.ok, true, JSON.stringify(first.errors));
        const journalFile = path.join(ROOT, 'backup', 'materialized', 'journal.json');
        const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
        const sha1 = (text) => createHash('sha1').update(text).digest('hex');
        const targets = ['public/index.html', 'public/css/mobile-styles.css'];
        const legacyHashes = new Map();
        for (const target of targets) {
            const full = path.join(ST, target);
            const current = fs.readFileSync(full, 'utf8');
            const legacy = target.endsWith('.html')
                ? current.replace(/(\r?\n?)<!-- \[stmd-patched: ([^\]]*)\] -->([ \t]*\r?\n?)$/, '$1// [stmd-patched: $2]$3')
                : current.replace(/(\r?\n?)\/\* \[stmd-patched: ([^\]]*)\] \*\/([ \t]*\r?\n?)$/, '$1// [stmd-patched: $2]$3');
            assert.notEqual(legacy, current, `${target} 应成功改写为旧 // 标记夹具`);
            assert.match(legacy.trimEnd().split(/\r?\n/).pop(), /^\/\/ \[stmd-patched: .+\]$/, target);
            fs.writeFileSync(full, legacy, 'utf8');
            legacyHashes.set(target, sha1(legacy));
            // 模拟旧版落盘后的 journal：记录的 patchedSha1 是带旧 // 标记的哈希，没有历史列表。
            journal.files[target].patchedSha1 = sha1(legacy);
            delete journal.files[target].patchedHistory;
        }
        fs.writeFileSync(journalFile, JSON.stringify(journal, null, 2), 'utf8');

        const before = status(ROOT, ST);
        for (const target of targets) {
            assert.equal(before.files.find((f) => f.target === target).state, 'patched', `${target} 旧 // 标记不能误判成 modified/unmanaged`);
        }
        assert.ok(before.files.every((f) => f.state === 'patched'));

        const migrated = materialize(ROOT, ST);
        assert.equal(migrated.ok, true, JSON.stringify(migrated.errors));
        assert.deepEqual(migrated.changed.slice().sort(), targets.slice().sort(), '只重写带旧标记的 HTML/CSS');
        for (const target of targets) {
            const text = fs.readFileSync(path.join(ST, target), 'utf8');
            const last = text.trimEnd().split(/\r?\n/).pop();
            assert.equal(text.includes('// [stmd-patched:'), false, `${target} 迁移后不得残留 // 标记`);
            if (target.endsWith('.html')) assert.match(last, /^<!-- \[stmd-patched: .+\] -->$/);
            else assert.match(last, /^\/\* \[stmd-patched: .+\] \*\/$/);
        }
        const journalAfter = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
        for (const target of targets) {
            const history = journalAfter.files[target].patchedHistory;
            assert.ok(Array.isArray(history) && history.includes(legacyHashes.get(target)), `${target} 旧产物哈希应进入 patchedHistory`);
        }
        assert.ok(status(ROOT, ST).files.every((f) => f.state === 'patched'));
        const reverted = revertAll(ROOT, ST);
        assert.equal(reverted.ok, true, JSON.stringify(reverted.errors));
        assert.equal(gitClean(), true);
    } finally {
        writeState({});
    }
});

test('journal/备份丢失：旧版 // 标记的 HTML 仍能从官方归档认领为我们的产物并还原', () => {
    cleanMine();
    writeState({});
    try {
        assert.equal(materialize(ROOT, ST).ok, true);
        const target = 'public/index.html';
        const full = path.join(ST, target);
        const current = fs.readFileSync(full, 'utf8');
        const legacy = current.replace(/(\r?\n?)<!-- \[stmd-patched: ([^\]]*)\] -->([ \t]*\r?\n?)$/, '$1// [stmd-patched: $2]$3');
        assert.notEqual(legacy, current, '应能把 HTML 标记改成旧 // 格式');
        fs.writeFileSync(full, legacy, 'utf8');
        fs.rmSync(path.join(ROOT, 'backup'), { recursive: true, force: true });
        const result = revertAll(ROOT, ST, { allowExternal: true });
        assert.equal(result.ok, true, JSON.stringify(result.errors));
        assert.equal(result.restored.length, 14, JSON.stringify(result.restored));
        assert.equal(gitClean(), true);
    } finally {
        writeState({});
    }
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
