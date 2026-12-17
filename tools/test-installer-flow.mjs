/**
 * 真实入口集成测试（只在系统临时目录里造一个最小酒馆）：
 * install.mjs 安装 → 物化 → 冲突拒绝/同意替换 → 覆盖重装 → 安装后文件又被改 → 卸载。
 * 不触碰真实酒馆，不启动网络服务。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadVersion } from '../services/plugins/tavern-tools/originals.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'stmd-installer-'));
const ST = path.join(temp, 'SillyTavern');
const ROOT = path.join(temp, 'root');
const USER = 'default-user';
const original = loadVersion('', '1.19.1');
assert.equal(original.ok, true, original.reason);

const run = (cmd, args, extra = {}) => {
    const result = spawnSync(cmd, args, {
        cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...extra,
    });
    if (result.error) throw result.error;
    return result;
};
const runNode = (args) => run(process.execPath, args);
const install = () => runNode(['install.mjs', '--st', ST, '--root', ROOT, '--user', USER]);
const tool = path.join(ROOT, 'services', 'plugins', 'tavern-tools', 'materialize.mjs');
const patch = (extra = []) => runNode([tool, '--patches', 'materialized', '--root', ROOT, '--st', ST, '--originals-dir', path.join(ROOT, 'upstream'), ...extra]);
const jsonOf = (result) => JSON.parse(result.stdout);
const avatarBlock = '<!-- tavern-avatar frontend start -->\n'
    + '<script src="/api/plugins/tavern-tools/avatar/frontend/avatar-opt.js" defer></script>\n'
    + '<!-- tavern-avatar frontend end -->';
const withAvatar = (text) => text.replace('</head>', `    ${avatarBlock}\n</head>`);
const legacyAvatarBlock = avatarBlock.replace('/api/plugins/tavern-tools/avatar/frontend/avatar-opt.js', '/api/plugins/tavern-avatar/frontend/avatar-opt.js');

try {
    fs.mkdirSync(path.join(ST, 'data', USER), { recursive: true });
    fs.writeFileSync(path.join(ST, 'server.js'), '// minimal fixture\n', 'utf8');
    fs.writeFileSync(path.join(ST, 'package.json'), JSON.stringify({ name: 'sillytavern', version: '1.19.1' }) + '\n', 'utf8');
    for (const [target, item] of Object.entries(original.files)) {
        fs.mkdirSync(path.dirname(path.join(ST, target)), { recursive: true });
        fs.writeFileSync(path.join(ST, target), item.text, 'utf8');
    }

    // 模拟 0.8.69 的旧独立头像插件：升级时旧目录应被备份到 ROOT，旧注入 URL 应升级。
    const legacyDir = path.join(ST, 'plugins', 'tavern-avatar');
    fs.mkdirSync(path.join(legacyDir, 'backups'), { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'index.mjs'), '// legacy standalone avatar plugin\n', 'utf8');
    fs.writeFileSync(path.join(legacyDir, 'backups', 'old-index.bak'), 'old backup\n', 'utf8');
    fs.writeFileSync(path.join(ST, 'public', 'index.html'), withAvatar(original.files['public/index.html'].text).replace(avatarBlock, legacyAvatarBlock), 'utf8');

    const first = install();
    assert.equal(first.status, 0, first.stderr || first.stdout);
    assert.ok(fs.existsSync(path.join(ROOT, 'upstream', 'index.json')), '安装器必须把原版归档带进 ROOT');
    assert.equal(fs.existsSync(legacyDir), false, '旧独立 tavern-avatar 插件应由新安装器迁移走');
    const legacyBackupRoot = path.join(ROOT, 'backup', 'legacy-tavern-avatar');
    const legacyBackups = fs.readdirSync(legacyBackupRoot);
    assert.equal(legacyBackups.length, 1, '旧独立头像插件应整目录备份到 ROOT');
    assert.equal(fs.readFileSync(path.join(legacyBackupRoot, legacyBackups[0], 'backups', 'old-index.bak'), 'utf8'), 'old backup\n');
    const installedIndex = fs.readFileSync(path.join(ST, 'public', 'index.html'), 'utf8');
    assert.ok(installedIndex.includes('/api/plugins/tavern-tools/avatar/frontend/avatar-opt.js'), '升级后注入应指向主插件的新路径');
    assert.ok(!installedIndex.includes('/api/plugins/tavern-avatar/'), '旧独立插件路径不应残留');
    assert.ok(fs.existsSync(path.join(ROOT, 'services', 'plugins', 'tavern-tools', 'avatar', 'index.mjs')), '新头像模块应装进主插件');
    assert.ok(fs.existsSync(path.join(ROOT, 'state', 'avatar-python.txt')), '应把安装器选中的 Python 写到 ROOT/state');

    // 安装前就有别的插件改过：未同意时 CLI 非零退出且零写入。
    const target = 'public/scripts/openai.js';
    const foreign = original.files[target].text + '\n// [other-plugin] 同版本外部修改\n';
    fs.writeFileSync(path.join(ST, target), foreign, 'utf8');
    const blocked = patch();
    assert.notEqual(blocked.status, 0, '存在未确认冲突时 CLI 必须非零退出');
    const blockedJson = jsonOf(blocked);
    assert.equal(blockedJson.ok, false);
    assert.ok(blockedJson.conflicts.some((x) => x.target === target && x.action === 'required'));
    assert.equal(fs.readFileSync(path.join(ST, target), 'utf8'), foreign);
    for (const [name, item] of Object.entries(original.files)) {
        if (name !== target) {
            const expected = name === 'public/index.html' ? withAvatar(item.text) : item.text;
            assert.equal(fs.readFileSync(path.join(ST, name), 'utf8'), expected, `${name} 不应被预写`);
        }
    }

    const accepted = patch(['--replace-external', target]);
    assert.equal(accepted.status, 0, accepted.stderr || accepted.stdout);
    const acceptedJson = jsonOf(accepted);
    assert.equal(acceptedJson.ok, true);
    assert.match(fs.readFileSync(path.join(ST, target), 'utf8'), /\[stmd-patched:/);
    const snapshot = acceptedJson.conflictBackups.find((x) => x.target === target);
    assert.equal(fs.readFileSync(snapshot.path, 'utf8'), foreign);

    // 覆盖重装自己的旧版本：既有补丁、journal、冲突快照不能被冲掉。
    const again = install();
    assert.equal(again.status, 0, again.stderr || again.stdout);
    assert.match(fs.readFileSync(path.join(ST, target), 'utf8'), /\[stmd-patched:/);
    assert.ok(fs.existsSync(path.join(ROOT, 'backup', 'materialized', 'journal.json')));
    assert.ok(fs.existsSync(snapshot.path));
    const idempotent = patch();
    assert.equal(idempotent.status, 0, idempotent.stderr || idempotent.stdout);
    assert.equal(jsonOf(idempotent).changed.length, 0);

    // 安装完成后又被其他来源改过：卸载清场必须保留它，其余仍还原。
    const later = fs.readFileSync(path.join(ST, target), 'utf8') + '\n// [later-plugin] 安装后的改动\n';
    fs.writeFileSync(path.join(ST, target), later, 'utf8');
    const uninstall = runNode(['install.mjs', '--uninstall', '--purge', '--st', ST, '--root', ROOT, '--user', USER]);
    assert.equal(uninstall.status, 0, uninstall.stderr || uninstall.stdout);
    assert.match(uninstall.stdout, /跳过 1 个/);
    assert.equal(fs.readFileSync(path.join(ST, target), 'utf8'), later, '外部修改必须原样保留');
    for (const [name, item] of Object.entries(original.files)) {
        if (name === target) continue;
        assert.equal(fs.readFileSync(path.join(ST, name), 'utf8'), item.text, `${name} 应恢复官方原版`);
    }
    assert.equal(fs.existsSync(ROOT), false, '显式 --purge 才删除 ROOT');
    console.log('installer flow: 安装+旧独立头像插件迁移 / 冲突拒绝 / 明确同意替换 / 覆盖重装 / 卸载跳过 全部通过');
} finally {
    fs.rmSync(temp, { recursive: true, force: true });
}
