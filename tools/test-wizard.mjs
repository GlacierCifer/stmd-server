/** 交互向导逻辑自测：不碰真实酒馆，只注入假的补丁引擎/动作。 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyPatchesInteractive, askChoice, patchSummary, runWizard, skipReasonText } from '../scripts/stmd-wizard.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const asker = (answers) => async () => {
    if (!answers.length) throw new Error('测试问题数量超出预期：脚本在等人输入');
    return answers.shift();
};

let passed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed += 1;
        console.log(`  ok   ${name}`);
    } catch (error) {
        console.error(`  FAIL ${name}\n       ${error.message}`);
        process.exitCode = 1;
    }
}

const conflictReport = (targets) => ({
    ok: false, changed: [], skipped: [], skippedExternal: [], conflicts: targets.map((target) => ({ target, kind: 'external-or-mixed', action: 'required' })),
    errors: targets.map((target) => ({ target, reason: 'modified-externally' })), conflictBackups: [],
});

console.log('wizard');

await test('状态摘要不能只报 patched 而掩盖需要确认的文件', async () => {
    const summary = patchSummary({ files: Array.from({ length: 9 }, () => ({ state: 'patched' })).concat([{ state: 'modified' }]) });
    assert.match(summary, /已物化 9 个文件/);
    assert.match(summary, /1 个文件需要确认/);
    assert.equal(skipReasonText({ source: 'external-or-modified' }), '被外部改过或来源不明，原样保留');
    assert.notEqual(skipReasonText({ source: 'external-or-modified' }), 'undefined');
});

await test('1=是：带着 replaceTargets 重试，不跳过', async () => {
    const answers = ['1']; const calls = []; const lines = [];
    const first = conflictReport(['public/script.js']);
    const engine = { materialize: (...args) => { calls.push(args[2]); return calls.length === 1 ? first : { ok: true, changed: ['public/script.js'], skippedExternal: [], conflictBackups: [{ target: 'public/script.js', backup: 'x' }] }; } };
    await applyPatchesInteractive({ engine, root: 'R', st: 'S', ask: asker(answers), print: (x) => lines.push(x) });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].replaceTargets, ['public/script.js']);
    assert.deepEqual(calls[1].skipTargets, []);
});

await test('2=否：停止，不再调用引擎、不写任何文件', async () => {
    const calls = []; const lines = [];
    const engine = { materialize: (...args) => { calls.push(args[2]); return conflictReport(['public/script.js']); } };
    const result = await applyPatchesInteractive({ engine, root: 'R', st: 'S', ask: asker(['2']), print: (x) => lines.push(x) });
    assert.equal(calls.length, 1, '选否后不能重试');
    assert.equal(result.cancelledByUser, true);
    assert.ok(lines.some((line) => line.includes('已停止本次补丁应用') && line.includes('已完成的安装/更新保留')));
});

await test('3=跳过并继续：只跳过冲突目标，其它目标继续物化', async () => {
    const answers = ['3']; const calls = [];
    const first = conflictReport(['public/scripts/openai.js']);
    const engine = { materialize: (...args) => {
        calls.push(args[2]);
        return calls.length === 1 ? first : { ok: true, changed: ['public/index.html'], skippedExternal: [{ target: 'public/scripts/openai.js', reason: 'modified-externally' }], conflictBackups: [] };
    } };
    const report = await applyPatchesInteractive({ engine, root: 'R', st: 'S', ask: asker(answers), print: () => {} });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].replaceTargets, []);
    assert.deepEqual(calls[1].skipTargets, ['public/scripts/openai.js']);
    assert.equal(report.ok, true);
    assert.equal(report.changed.length, 1);
});

await test('多个冲突逐文件选：1 替换、3 跳过；提示含三个数字选项', async () => {
    const answers = ['1', '3']; const calls = []; const lines = [];
    const first = conflictReport(['a.html', 'b.html']);
    const engine = { materialize: (...args) => { calls.push(args[2]); return calls.length === 1 ? first : { ok: true, changed: ['a.html'], skippedExternal: [{ target: 'b.html', reason: 'modified-externally' }] }; } };
    const baseAsk = asker(answers);
    const ask = async (question) => { lines.push(question); return baseAsk(question); };
    await applyPatchesInteractive({ engine, root: 'R', st: 'S', ask, print: (x) => lines.push(x) });
    assert.deepEqual(calls[1].replaceTargets, ['a.html']);
    assert.deepEqual(calls[1].skipTargets, ['b.html']);
    assert.ok(lines.some((line) => /1.*是.*2.*否.*3.*跳过并继续/.test(line)));
});

await test('非冲突阻塞错误：不向用户提供“跳过”硬闯，直接中止', async () => {
    const fatal = { ok: false, errors: [{ target: 'public/script.js', reason: 'missing-backup' }], conflicts: [] };
    let asked = 0; const calls = [];
    const engine = { materialize: (...args) => { calls.push(args[2]); return fatal; } };
    await applyPatchesInteractive({ engine, root: 'R', st: 'S', ask: async () => { asked += 1; return '1'; }, print: () => {} });
    assert.equal(asked, 0);
    assert.equal(calls.length, 1);
});

await test('无效输入会重问，最终接受 1/2/3', async () => {
    const answers = ['x', '9', '3'];
    assert.equal(await askChoice(asker(answers), () => {}, '选：', ['1', '2', '3'], '2'), '3');
});

await test('菜单 1 安装：调用一键安装，完成后询问是否启用补丁（否）', async () => {
    let state = { installed: false };
    const actions = {
        oneclick: async () => { state.installed = true; return 0; },
        uninstall: async () => 1,
        status: async () => (state.installed ? { files: [] } : null),
        refresh: async () => state,
        applyPatches: async () => { throw new Error('选否时不该应用补丁'); },
    };
    const answers = ['1', '2', '0'];
    const lines = [];
    await runWizard({ installed: false, stKnown: true, st: 'S', root: 'R', repo: REPO, isWin: false, isTermux: true }, {
        ask: asker(answers), print: (line) => lines.push(line), actions,
    });
    assert.ok(lines.some((line) => line.includes('是否现在启用源码补丁优化')));
    const real = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'stmd-wizard.mjs'), '--help'], { encoding: 'utf8' });
    assert.equal(real.status, 0, real.stderr);
    assert.match(real.stdout, /1=是 2=否 3=跳过并继续/);
});

await test('菜单 2 更新：已有启用中的补丁时自动重新对账/应用', async () => {
    const state = { installed: true };
    let oneclick = 0; let applied = 0;
    const actions = {
        oneclick: async () => { oneclick += 1; return 0; },
        uninstall: async () => 1,
        status: async () => ({ files: [{ state: 'patched' }] }),
        refresh: async () => state,
        applyPatches: async () => { applied += 1; return { ok: true }; },
    };
    await runWizard({ installed: true, stKnown: true, st: 'S', root: 'R', repo: REPO, isWin: false, isTermux: true }, {
        ask: asker(['2', '0']), print: () => {}, actions,
    });
    assert.equal(oneclick, 1);
    assert.equal(applied, 1, '更新后应重新应用已有补丁');
});

await test('菜单 3 卸载：先列出预检结果并确认；确认后调用卸载器', async () => {
    const state = { installed: true, stKnown: true, st: 'S', root: 'R' };
    let uninstall = 0; const lines = [];
    const actions = {
        oneclick: async () => 1,
        uninstall: async () => { uninstall += 1; state.installed = false; return 0; },
        preflightUninstall: async () => ({ ok: true, restored: ['a.html'], skippedExternal: [{ target: 'b.html', reason: 'external-or-modified' }] }),
        status: async () => (state.installed ? { files: [{ state: 'patched' }] } : null),
        refresh: async () => state,
        applyPatches: async () => ({ ok: true }),
    };
    await runWizard({ installed: true, stKnown: true, st: 'S', root: 'R', repo: REPO, isWin: false, isTermux: true }, {
        ask: asker(['3', '1', '0']), print: (line) => lines.push(line), actions,
    });
    assert.equal(uninstall, 1);
    assert.ok(lines.some((line) => line.includes('可以还原 1 个')));
    assert.ok(lines.some((line) => line.includes('原样保留')));
    assert.ok(lines.some((line) => line.includes('b.html')));
});

console.log(`\n${passed} 项通过`);
