/**
 * 合并后的头像模块集成测试（临时酒馆，不启动网络服务）：
 *   主插件 register 注入新路径 → 生成派生图 → check 同步 → 删派生图后 check 返回 synced:false
 *   → rebuild 恢复 → check 再次同步。
 * 需要本机有可用的 Python + Pillow；找不到就跳过（不把环境缺依赖误报成代码失败）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { preserveLegacyAvatar } from '../services/plugins/tavern-tools/avatar/legacy.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const modPath = path.join(repo, 'services', 'plugins', 'tavern-tools', 'avatar', 'index.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stmd-avatar-merged-'));
const st = path.join(tmp, 'ST');
const root = path.join(tmp, 'root');
const user = 'default-user';
const chars = path.join(st, 'data', user, 'characters');
fs.mkdirSync(chars, { recursive: true });
fs.mkdirSync(path.join(st, 'public'), { recursive: true });
fs.writeFileSync(path.join(st, 'public', 'index.html'), '<html><head>\n</head><body></body></html>', 'utf8');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function makeRes() {
    const out = { status: 200, body: null };
    const res = {
        set() { return res; }, type() { return res; }, sendFile() { return res; },
        status(code) { out.status = code; return res; },
        json(body) { out.body = body; return res; },
        out,
    };
    return res;
}

let avatar = null;
try {
    const probe = spawnSync(process.platform === 'win32' ? 'py' : 'python3', ['-c', 'import PIL'], { encoding: 'utf8' });
    if (probe.status !== 0) {
        console.log('avatar merged: SKIP（本机没有带 Pillow 的 Python）');
        process.exit(0);
    }
    spawnSync(process.platform === 'win32' ? 'py' : 'python3', ['-c',
        "import sys; from PIL import Image; Image.new('RGB', (16, 16), (40, 100, 200)).save(sys.argv[1])",
        path.join(chars, 'tiny.png'),
    ]);
    assert.ok(fs.existsSync(path.join(chars, 'tiny.png')), '测试 PNG 没生成');
    avatar = await import(pathToFileURL(modPath).href);
    const routes = new Map();
    const router = {
        get(p, fn) { routes.set(`GET ${p}`, fn); },
        post(p, fn) { routes.set(`POST ${p}`, fn); },
    };
    avatar.register(router, { stRoot: st, root, userDir: user, python: process.platform === 'win32' ? 'py' : 'python3' });
    const invoke = async (key) => {
        const r = makeRes();
        await routes.get(key)({}, r);
        return r.out;
    };
    assert.ok(routes.has('GET /avatar/frontend/avatar-opt.js'));
    assert.ok(routes.has('GET /avatar/check'));
    assert.ok(routes.has('POST /avatar/rebuild'));
    const html = fs.readFileSync(path.join(st, 'public', 'index.html'), 'utf8');
    assert.ok(html.includes('/api/plugins/tavern-tools/avatar/frontend/avatar-opt.js'), '注入应使用主插件新路径');
    assert.ok(!html.includes('/api/plugins/tavern-avatar/'), '不应写旧独立插件路径');

    let ready = false;
    for (let i = 0; i < 100; i += 1) {
        const stStatus = await invoke('GET /avatar/status');
        if (stStatus.status === 200 && stStatus.body.lastRun?.code === 0 && stStatus.body.display > 0) { ready = true; break; }
        await wait(100);
    }
    assert.equal(ready, true, '初始生成没有完成');

    let check = await invoke('GET /avatar/check');
    assert.equal(check.status, 200);
    assert.equal(check.body.synced, true, JSON.stringify(check.body));
    // 模拟派生图丢失：旧前端会把 check 的 409 误显示为“后端报错”；新接口应为 200+synced:false。
    fs.rmSync(path.join(st, 'data', user, 'avatar-display', 'tiny.jpg'));
    check = await invoke('GET /avatar/check');
    assert.equal(check.status, 200, '需要重建不是后端故障，不能返回 409/500');
    assert.equal(check.body.synced, false, JSON.stringify(check.body));
    assert.match(check.body.output, /OUT OF SYNC/);

    let rebuilt = await invoke('POST /avatar/rebuild');
    assert.equal(rebuilt.status, 200);
    assert.equal(rebuilt.body.ok, true, JSON.stringify(rebuilt.body));
    check = await invoke('GET /avatar/check');
    assert.equal(check.status, 200);
    assert.equal(check.body.synced, true, JSON.stringify(check.body));

    // 旧独立插件迁移：整目录备份到 ROOT，不丢它自己的 backups。
    const legacy = path.join(st, 'plugins', 'tavern-avatar');
    fs.mkdirSync(path.join(legacy, 'backups'), { recursive: true });
    fs.writeFileSync(path.join(legacy, 'backups', 'old.bak'), 'old');
    const dry = preserveLegacyAvatar(st, root, { dryRun: true });
    assert.equal(dry.found, true);
    assert.ok(fs.existsSync(legacy), 'dry-run 不移动旧插件');
    const moved = preserveLegacyAvatar(st, root);
    assert.equal(moved.found, true);
    assert.equal(fs.existsSync(legacy), false);
    assert.equal(fs.readFileSync(path.join(moved.movedTo, 'backups', 'old.bak'), 'utf8'), 'old');
    assert.equal(preserveLegacyAvatar(st, root).found, false, '再次运行应幂等');
    console.log('avatar merged\n  ok   单插件路由 / 初始化注入 / check 200+synced:false / rebuild / 旧独立插件迁移');
} finally {
    try { await avatar?.exit(); } catch { /* noop */ }
    fs.rmSync(tmp, { recursive: true, force: true });
}
