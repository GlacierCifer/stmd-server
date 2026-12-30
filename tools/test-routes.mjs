/**
 * 路由拆分自测：node tools/test-routes.mjs
 *
 * 不启动真酒馆、不碰生产目录：给每个 register() 传假 router（记录 method/path/handler）
 * 和假 ctx（临时目录 + stub 掉外部依赖），再用假 req/res 直接调 handler。
 *
 * 盯住三件事：
 *   1. 拆出来的路径 / 方法与顺序没变（拼错一个路径 = 前端 404，只有这种测试抓得住）；
 *   2. 关键响应的状态码与 body 结构没变（/health、/backups/status、/extensions/scan…）；
 *   3. 参数校验 / 404 / 405 分支没丢（bad-name、no-actions、no-backup-dir、手动模式 409…）。
 *
 * 假 res 自己实现 status / json / set / send / type，够这些 handler 用；
 * 网络类 handler（/blur/*、/maintenance/*）通过临时替换 globalThis.fetch 验证转发逻辑，不出网。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { register as registerHealth } from '../services/plugins/tavern-tools/routes/health.mjs';
import { register as registerBackups } from '../services/plugins/tavern-tools/routes/backups.mjs';
import { register as registerExtensions } from '../services/plugins/tavern-tools/routes/extensions.mjs';
import { register as registerSettingsCache } from '../services/plugins/tavern-tools/routes/settings-cache.mjs';
import { register as registerPresets } from '../services/plugins/tavern-tools/routes/presets.mjs';
import { register as registerProxy } from '../services/plugins/tavern-tools/routes/proxy.mjs';
import { register as registerBgShrink } from '../services/plugins/tavern-tools/routes/bg-shrink.mjs';
import { register as registerSelfUpdate } from '../services/plugins/tavern-tools/routes/self-update.mjs';
import { register as registerStatus } from '../services/plugins/tavern-tools/routes/status.mjs';
import { scanBackups, planPrune, applyPrune } from '../services/plugins/tavern-tools/backups.mjs';
import { listExtensions, scan as scanExtension, clean as cleanExtension, isSafeGitBranch } from '../services/plugins/tavern-tools/extensions.mjs';
import { isValidPatchId, applyPatch, revertPatch } from '../services/plugins/tavern-tools/patches.mjs';

const VERSION = '9.9.9-test';

/** 递归体积（status 里算头像目录用）：测试里给个够用的小实现。 */
function dirMB(dir) {
    let total = 0;
    const walk = (current) => {
        let items = [];
        try { items = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
        for (const item of items) {
            if (item.isSymbolicLink()) continue;
            const full = path.join(current, item.name);
            if (item.isDirectory()) { walk(full); continue; }
            try { total += fs.statSync(full).size; } catch { /* ignore */ }
        }
    };
    walk(dir);
    return Math.round((total / 1048576) * 10) / 10;
}

// ── 临时目录：只在这里造数据，跑完删掉
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stmd-routes-'));
const stRoot = path.join(root, 'st');
const userDir = 'tester';
const userData = path.join(stRoot, 'data', userDir);
const backupDir = path.join(userData, 'backups');
fs.mkdirSync(backupDir, { recursive: true });
fs.mkdirSync(path.join(stRoot, 'public', 'scripts', 'extensions'), { recursive: true });

// ── 假 router：记录 (method, path, handler) 的分发表
function makeRouter() {
    const routes = [];
    const record = (method) => (pattern, handler) => {
        routes.push({ method, pattern, handler });
        return router;
    };
    const router = {
        routes,
        get: record('GET'),
        post: record('POST'),
        all: record('ALL'),
        use: (handler) => { routes.push({ method: 'USE', pattern: '*', handler }); },
    };
    return router;
}

function handlerFor(router, method, requestPath) {
    const hit = router.routes.find((item) => {
        if (item.method !== method && item.method !== 'ALL') return false;
        if (item.pattern === requestPath) return true;
        // Express 的 '/blur/*' 这类通配：这里只做够用的前缀匹配
        return item.pattern.endsWith('/*') && requestPath.startsWith(item.pattern.slice(0, -1));
    });
    assert.ok(hit, `没有注册 ${method} ${requestPath}`);
    return hit.handler;
}

// ── 假 req
function makeReq(method, requestPath, options = {}) {
    return {
        method,
        originalUrl: requestPath,
        path: requestPath,
        headers: { host: 'example.test', ...(options.headers || {}) },
        query: options.query || {},
        body: options.body,
        params: options.params || [],
        user: options.user,
        get(name) { return this.headers[String(name).toLowerCase()] || ''; },
        on() {},
    };
}

// ── 假 res：status / json / set / send / type 自己实现，够 handler 用
function makeRes() {
    const res = {
        statusCode: 200,
        headers: {},
        body: undefined,
        typeValue: undefined,
        file: undefined,
        finished: false,
        status(code) { res.statusCode = code; return res; },
        json(payload) { res.body = payload; res.finished = true; return res; },
        set(name, value) {
            if (name && typeof name === 'object') Object.assign(res.headers, name);
            else res.headers[name] = value;
            return res;
        },
        setHeader(name, value) { res.headers[name] = value; return res; },
        type(value) { res.typeValue = value; return res; },
        send(payload) { res.body = payload; res.finished = true; return res; },
        sendFile(file) { res.file = file; res.finished = true; return res; },
        write() {},
        end() { res.finished = true; },
        flushHeaders() {},
        flush() {},
        on() {},
    };
    return res;
}

async function invoke(router, method, requestPath, options = {}) {
    const handler = handlerFor(router, method, requestPath);
    const req = makeReq(method, requestPath, options);
    const res = makeRes();
    await handler(req, res, () => {});
    return res;
}

/**
 * 按 index.mjs 里的注册顺序拼一个 router。
 * overrides 用来换掉某个依赖（比如不存在的备份目录、失效的 runScript），
 * 顺便证明 ctx 是可注入的、handler 不偷偷读模块级变量。
 */
function buildRouter(overrides = {}) {
    const base = {
        version: VERSION,
        pluginId: 'tavern-tools',
        stRoot,
        userDir,
        here: path.join(root, 'plugin'),
        root,
        backupDir,
        keep: 3,
        minAgeMs: 0,
        scanBackups,
        planPrune,
        applyPrune,
        listExtensions,
        scanExtension,
        cleanExtension,
        runScript: async () => ({ code: 0, output: '' }),
        canManageServices: false,
        dirMB,
        probeLocal: async () => ({ available: false, reason: '维护 API 没起（测试）' }),
        shrink: path.join(root, 'no-such-shrink.py'),
        checkUpdate: async () => ({ ok: true }),
        applyUpdate: async () => ({ ok: true }),
        maybeRestart: async () => ({ ok: true }),
        settingsFingerprint: null,
        docker: false,
        pythonReady: true,
        blurBase: 'http://127.0.0.1:1/blur',
        maintBase: 'http://127.0.0.1:1',
        ...overrides,
    };
    const router = makeRouter();
    registerStatus(router, {
        version: base.version, pluginId: base.pluginId, stRoot: base.stRoot, userDir: base.userDir,
        root: base.root, here: base.here, backupDir: base.backupDir, keep: base.keep,
        canManageServices: base.canManageServices, canSelfUpdate: base.canSelfUpdate, shrink: base.shrink,
        runScript: base.runScript, probeLocal: base.probeLocal, dirMB: base.dirMB,
        settingsFingerprint: base.settingsFingerprint, docker: base.docker, pythonReady: base.pythonReady,
    });
    registerBgShrink(router, { version: base.version, runScript: base.runScript });
    registerBackups(router, {
        version: base.version, backupDir: base.backupDir, keep: base.keep, minAgeMs: base.minAgeMs,
        scanBackups: base.scanBackups, planPrune: base.planPrune, applyPrune: base.applyPrune,
    });
    registerExtensions(router, {
        version: base.version, stRoot: base.stRoot, userDir: base.userDir,
        listExtensions: base.listExtensions, scanExtension: base.scanExtension, cleanExtension: base.cleanExtension,
    });
    registerHealth(router, { version: base.version, pluginId: base.pluginId, docker: base.docker });
    registerSettingsCache(router, {
        version: base.version, stRoot: base.stRoot, here: base.here, settingsFingerprint: base.settingsFingerprint,
    });
    registerSelfUpdate(router, {
        version: base.version, root: base.root, stRoot: base.stRoot, userDir: base.userDir,
        canManageServices: base.canManageServices, canSelfUpdate: base.canSelfUpdate, checkUpdate: base.checkUpdate,
        applyUpdate: base.applyUpdate, maybeRestart: base.maybeRestart,
        docker: base.docker,
    });
    registerPresets(router, { version: base.version, stRoot: base.stRoot, userDir: base.userDir });
    registerProxy(router, { blurBase: base.blurBase, maintBase: base.maintBase });
    return router;
}

let passed = 0;
const queue = [];
const test = (name, fn) => queue.push({ name, fn });

console.log('routes/');

// ── 1. 路径 / 方法 / 注册顺序
test('注册的路径、方法、顺序与拆分前一致', () => {
    const router = buildRouter();
    assert.deepEqual(router.routes.map((item) => `${item.method} ${item.pattern}`), [
        'GET /status',
        'GET /bg-shrink/status',
        'GET /bg-shrink/estimate',
        'POST /bg-shrink/run',
        'GET /backups/status',
        'POST /backups/prune',
        'GET /extensions',
        'GET /extensions/manifest-bundle',
        'POST /extensions/scan',
        'POST /extensions/clean',
        'GET /health',
        'GET /env',
        'GET /settings/hash',
        'GET /sw.js',
        'GET /update/check',
        'POST /update',
        'GET /preset',
        'GET /theme',
        'GET /blur/*',
        'ALL /maintenance/*',
    ]);
});

// ── 1b. /status：一次拿到完整能力表；不可用的必须带原因；60 秒内走缓存
test('/status 返回完整能力表（不可用带原因），第二次走缓存', async () => {
    fs.mkdirSync(path.join(userData, 'extensions'), { recursive: true });
    const router = buildRouter();
    const first = await invoke(router, 'GET', '/status');
    assert.equal(first.statusCode, 200);
    assert.equal(first.body.ok, true);
    assert.equal(first.body.name, 'tavern-tools');
    assert.equal(first.body.version, VERSION);
    const caps = first.body.capabilities;
    const keys = Object.keys(caps);
    assert.ok(keys.length >= 16, `能力表项目太少：${keys.length}`);
    for (const key of [
        'bgShrink', 'dedupe', 'avatar', 'personaAvatar', 'backupPrune', 'extClean',
        'selfUpdate', 'tavernUpdate', 'control', 'iosPatches', 'perfPatches',
        'presetOnDemand', 'themeOnDemand', 'settingsCache', 'generation', 'telemetry',
    ]) {
        assert.ok(caps[key], `缺少能力 ${key}`);
        assert.equal(typeof caps[key].available, 'boolean', `${key}.available 必须是布尔`);
    }
    // 没有背景压缩脚本、维护 API 不可用：不可用必须带原因，不能沉默
    assert.equal(caps.bgShrink.available, false);
    assert.ok(String(caps.bgShrink.reason || '').length > 0, 'bgShrink 不可用要给原因');
    assert.equal(caps.dedupe.available, false);
    assert.equal(caps.dedupe.reason, '维护 API 没起（测试）');
    // 有扩展目录 → 清理能力可用
    assert.equal(caps.extClean.available, true);
    // 手动模式（canManageServices:false）：自更新 / 升级 / 服务控制都要明确标不可用
    assert.equal(caps.selfUpdate.available, false);
    assert.ok(/手动安装模式/.test(String(caps.selfUpdate.reason || '')));
    assert.equal(caps.control.available, false);

    const second = await invoke(router, 'GET', '/status');
    assert.equal(second.body.ok, true);
    assert.equal(typeof second.body.cachedAgeMs, 'number', '60 秒内应回缓存并带 cachedAgeMs');
});

// ── 1c. Docker 部署：不能走宿主机上的自动重启/自更新，原因要写 Docker 专属的
test('Docker 模式：/status 标明 docker，更新/重启能力不可用且给 Docker 文案', async () => {
    fs.mkdirSync(path.join(root, 'plugin', 'avatar'), { recursive: true });
    fs.writeFileSync(path.join(root, 'plugin', 'avatar', 'index.mjs'), '// test fixture\n', 'utf8');
    try {
        const router = buildRouter({ docker: true, pythonReady: false });
        const status = await invoke(router, 'GET', '/status');
        assert.equal(status.statusCode, 200);
        assert.equal(status.body.docker, true);
        assert.equal(status.body.capabilities.selfUpdate.available, false);
        assert.match(String(status.body.capabilities.selfUpdate.reason), /Docker/);
        assert.equal(status.body.capabilities.control.available, false);
        assert.match(String(status.body.capabilities.control.reason), /Docker/);
        assert.equal(status.body.capabilities.tavernUpdate.available, false);
        assert.match(String(status.body.capabilities.tavernUpdate.reason), /Docker/);
        assert.equal(status.body.capabilities.avatar.available, false);
        assert.match(String(status.body.capabilities.avatar.reason), /Python\/Pillow/);

        const env = await invoke(router, 'GET', '/env');
        assert.equal(env.body.docker, true);

        const update = await invoke(router, 'GET', '/update/check');
        assert.equal(update.statusCode, 409);
        assert.match(String(update.body.reason), /Docker/);
    } finally {
        fs.rmSync(path.join(root, 'plugin'), { recursive: true, force: true });
    }
});

// ── 2. /health：200 + ok:true + version
test('/health 返回 200，body 里有 ok:true 和 version', async () => {
    const res = await invoke(buildRouter(), 'GET', '/health');
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.version, VERSION);
    assert.equal(res.body.name, 'tavern-tools');
    assert.equal(typeof res.body.uptime, 'number');
    assert.equal(res.headers['Cache-Control'], 'no-store');
});

// ── 3. /env：反代头判定
test('/env 只认 x-stmd-proxy: 1，其它头原样回显', async () => {
    const proxied = await invoke(buildRouter(), 'GET', '/env', {
        headers: { 'x-stmd-proxy': '1', server: 'nginx', host: 'tt.example' },
    });
    assert.equal(proxied.statusCode, 200);
    assert.equal(proxied.body.viaProxy, true);
    assert.equal(proxied.body.server, 'nginx');
    assert.equal(proxied.body.host, 'tt.example');

    const direct = await invoke(buildRouter(), 'GET', '/env');
    assert.equal(direct.body.viaProxy, false);
    assert.equal(direct.body.server, '');
});

// ── 4. /extensions/scan：不存在的扩展 → 404 ok:false
test('POST /extensions/scan 不存在的扩展返回 404（ok:false / not-found）', async () => {
    const router = buildRouter();
    const res = await invoke(router, 'POST', '/extensions/scan', { body: { name: 'NoSuchExt' } });
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.body, { ok: false, version: VERSION, reason: 'not-found', name: 'NoSuchExt' });

    // 名字里带路径分隔符：resolveExtension 的白名单直接拦掉，也是 not-found，不会越出扩展根
    const bad = await invoke(router, 'POST', '/extensions/scan', { body: { name: '../etc' } });
    assert.equal(bad.statusCode, 404);
    assert.equal(bad.body.reason, 'not-found');
});

// ── 5. /extensions/clean：参数校验分支
test('POST /extensions/clean 没有 actions 返回 400 no-actions', async () => {
    const res = await invoke(buildRouter(), 'POST', '/extensions/clean', { body: { name: 'X' } });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { ok: false, version: VERSION, reason: 'no-actions' });
});

// ── 6. /extensions/manifest-bundle：清单 / 缺失 / 正常打包
test('GET /extensions/manifest-bundle 一次打包清单，缺 manifest 的单独标记', async () => {
    const systemDir = path.join(stRoot, 'public', 'scripts', 'extensions');
    const writeFile = (file, text) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
    };
    writeFile(path.join(systemDir, 'systemExt', 'manifest.json'), '{"name":"systemExt"}');
    writeFile(path.join(systemDir, 'third-party', 'extA', 'manifest.json'), '{"name":"extA"}');
    writeFile(path.join(userData, 'extensions', 'localExt', 'manifest.json'), '{"name":"localExt"}');
    fs.mkdirSync(path.join(userData, 'extensions', 'noManifest'), { recursive: true });

    const res = await invoke(buildRouter(), 'GET', '/extensions/manifest-bundle');
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.deepEqual(res.body.extensions, [
        { type: 'system', name: 'systemExt' },
        { type: 'global', name: 'third-party/extA' },
        { type: 'local', name: 'third-party/localExt' },
    ]);
    assert.deepEqual(res.body.manifests['systemExt'], { name: 'systemExt' });
    assert.deepEqual(res.body.manifests['third-party/extA'], { name: 'extA' });
    assert.equal(res.body.missing['third-party/noManifest'], true);
    assert.deepEqual(res.body.invalid, {});
});

// ── 7. /preset：路径穿越 400 / 不存在 404 / 正常 200
test('GET /preset 只接受纯文件名：bad-name 400、not-found 404、命中时原样回 JSON', async () => {
    const presetDir = path.join(userData, 'OpenAI Settings');
    fs.mkdirSync(presetDir, { recursive: true });
    fs.writeFileSync(path.join(presetDir, 'Default.json'), '{"temp":0.8}');

    const router = buildRouter();
    const bad = await invoke(router, 'GET', '/preset', { query: { name: '../secret' } });
    assert.equal(bad.statusCode, 400);
    assert.deepEqual(bad.body, { ok: false, version: VERSION, reason: 'bad-name' });

    const hidden = await invoke(router, 'GET', '/preset', { query: { name: '.hidden' } });
    assert.equal(hidden.statusCode, 400);

    const missing = await invoke(router, 'GET', '/preset', { query: { name: 'Nope' } });
    assert.equal(missing.statusCode, 404);
    assert.deepEqual(missing.body, { ok: false, version: VERSION, reason: 'not-found', name: 'Nope' });

    const hit = await invoke(router, 'GET', '/preset', { query: { name: 'Default' } });
    assert.equal(hit.statusCode, 200);
    assert.equal(hit.body, '{"temp":0.8}');
    assert.equal(hit.typeValue, 'application/json');
});

// ── 8. /backups：目录不存在 404；存在时 200；prune 默认 dryRun
test('GET /backups/status：目录不存在 404、存在时结构不变', async () => {
    const missingRouter = buildRouter({ backupDir: path.join(root, 'no-backup-dir') });
    const missing = await invoke(missingRouter, 'GET', '/backups/status');
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.body.reason, 'no-backup-dir');
    assert.equal(missing.body.dir, path.join(root, 'no-backup-dir'));

    const res = await invoke(buildRouter(), 'GET', '/backups/status');
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.version, VERSION);
    assert.equal(res.body.dir, backupDir);
    assert.equal(res.body.keep, 3);
    assert.deepEqual(res.body.chats, []);
    assert.equal(res.body.totalBackups, 0);
    assert.equal(res.body.wouldDelete, 0);
    assert.equal(res.body.savedMB, 0);
    assert.deepEqual(res.body.wouldDeleteFiles, []);
});

test('POST /backups/prune 默认 dryRun:true，不删文件', async () => {
    fs.writeFileSync(path.join(backupDir, 'chat_a_20260101-000000.jsonl'), '{"meta":1}\n');
    const router = buildRouter();
    const res = await invoke(router, 'POST', '/backups/prune', { body: undefined });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.dryRun, true);
    assert.deepEqual(res.body.deleted, []);
    assert.deepEqual(res.body.wouldDeleteFiles, []);
    assert.equal(fs.readdirSync(backupDir).length, 1, 'dry-run 不能删文件');
});

test('备份预览：wouldDeleteFiles 列出要删文件的展示字段（不带绝对路径）', async () => {
    const box = path.join(root, 'backup-preview-character');
    const dir = path.join(box, 'backups');
    const chars = path.join(box, 'characters');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(chars, { recursive: true });
    fs.writeFileSync(path.join(chars, 'Tester.png'), '');
    const names = [];
    for (let i = 0; i < 4; i += 1) {
        const name = `chat_tester_20260101-00000${i}.jsonl`;
        names.push(name);
        const lines = ['{"meta":1}', ...Array.from({ length: i + 1 }, () => '{"mes":"x"}')].join('\n') + '\n';
        const file = path.join(dir, name);
        fs.writeFileSync(file, lines);
        const time = new Date(Date.now() - (4 - i) * 1000);
        fs.utimesSync(file, time, time);
    }
    const router = buildRouter({ backupDir: dir });
    const status = await invoke(router, 'GET', '/backups/status');
    assert.equal(status.body.wouldDelete, 1);
    assert.equal(status.body.wouldDeleteFiles.length, 1);
    const doomed = status.body.wouldDeleteFiles[0];
    assert.deepEqual(Object.keys(doomed).sort(), ['avatar', 'key', 'messages', 'name', 'size']);
    assert.equal(doomed.name, names[0], '最旧那份应该被删');
    assert.equal(doomed.key, 'tester');
    assert.equal(doomed.avatar, 'Tester', '从角色卡头像名还原角色');
    assert.equal(doomed.messages, 1);
    assert.equal(doomed.size, fs.statSync(path.join(dir, names[0])).size);
    assert.equal('path' in doomed, false);

    const preview = await invoke(router, 'POST', '/backups/prune', { body: { dryRun: true } });
    assert.deepEqual(preview.body.wouldDeleteFiles, status.body.wouldDeleteFiles);
    assert.equal(fs.readdirSync(dir).length, 4, '预览不能删文件');
});

// ── 9. /settings/hash：没登录 409、指纹模块缺失 503、正常 200
test('GET /settings/hash 的三个分支：no-user / fingerprint-unavailable / 正常指纹', async () => {
    const noUser = await invoke(buildRouter(), 'GET', '/settings/hash');
    assert.equal(noUser.statusCode, 409);
    assert.equal(noUser.body.reason, 'no-user');

    const unavailable = await invoke(buildRouter(), 'GET', '/settings/hash', {
        user: { directories: { root: userData } },
    });
    assert.equal(unavailable.statusCode, 503);
    assert.equal(unavailable.body.reason, 'fingerprint-unavailable');

    const router = buildRouter({
        settingsFingerprint: { fingerprint: () => ({ hash: 'abc123', files: 3 }) },
    });
    const ok = await invoke(router, 'GET', '/settings/hash', { user: { directories: { root: userData } } });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body.ok, true);
    assert.equal(ok.body.hash, 'abc123');
    assert.equal(ok.body.files, 3);
});

// ── 10. /sw.js：插件目录里没有 sw.js → 404（这里不碰真插件目录）
test('GET /sw.js 找不到脚本时 404 sw-missing', async () => {
    const res = await invoke(buildRouter(), 'GET', '/sw.js');
    assert.equal(res.statusCode, 404);
    assert.equal(res.body.reason, 'sw-missing');
});

// ── 11. /bg-shrink/status：脚本失败 503；成功回解析结果 + running/lastRun
test('GET /bg-shrink/status 脚本失败 503 script-failed，成功时回解析结果', async () => {
    const failed = await invoke(buildRouter({ runScript: async () => ({ code: 1, output: 'boom' }) }), 'GET', '/bg-shrink/status');
    assert.equal(failed.statusCode, 503);
    assert.deepEqual(failed.body, { ok: false, version: VERSION, reason: 'script-failed', output: 'boom' });

    const ok = await invoke(
        buildRouter({ runScript: async () => ({ code: 0, output: 'noise\n{"images":3,"bytes":1024}\n' }) }),
        'GET',
        '/bg-shrink/status',
    );
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body.ok, true);
    assert.equal(ok.body.images, 3);
    assert.equal(ok.body.running, false);
    assert.deepEqual(ok.body.lastRun, { at: 0, code: null, output: '' });
});

// ── 12. /update/check：手动安装模式闸门
test('GET /update/check 手动模式返回 409，带 reason 与 hint', async () => {
    const res = await invoke(buildRouter(), 'GET', '/update/check');
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.ok, false);
    assert.match(res.body.reason, /手动安装模式/);
    assert.match(res.body.hint, /git pull/);
});

test('canSelfUpdate=true 时 /update/check 不再 409；/update 把 manual 传给手动安装分支', async () => {
    let seen = null;
    const router = buildRouter({
        canSelfUpdate: true,
        checkUpdate: async () => ({ ok: true, local: '0.8.45', needsUpdate: false }),
        applyUpdate: async (_root, _stRoot, _userDir, options) => {
            seen = options;
            return { ok: true, dryRun: true, steps: [] };
        },
    });
    const check = await invoke(router, 'GET', '/update/check');
    assert.equal(check.statusCode, 200);
    assert.equal(check.body.ok, true);
    const update = await invoke(router, 'POST', '/update', { headers: { 'content-type': 'application/json' }, body: { dryRun: true } });
    assert.equal(update.statusCode, 200);
    assert.equal(seen.dryRun, true);
    assert.equal(seen.manual, true);
});

test('Termux + 酒馆是 git checkout 时 tavernUpdate 可用；不是 git 时仍不可用', async () => {
    const gitDir = path.join(stRoot, '.git');
    fs.mkdirSync(gitDir, { recursive: true });
    try {
        const enabled = await invoke(buildRouter({ canSelfUpdate: true }), 'GET', '/status');
        assert.equal(enabled.statusCode, 200);
        assert.equal(enabled.body.capabilities.tavernUpdate.available, true);
        fs.rmSync(gitDir, { recursive: true, force: true });
        const disabled = await invoke(buildRouter({ canSelfUpdate: true }), 'GET', '/status');
        assert.equal(disabled.body.capabilities.tavernUpdate.available, false);
        assert.match(String(disabled.body.capabilities.tavernUpdate.reason || ''), /git checkout/);
    } finally {
        fs.rmSync(gitDir, { recursive: true, force: true });
    }
});

test('有服务管理器但酒馆不是 git checkout：tavernUpdate 也不可用（不误报可用，不先还原补丁再失败）', async () => {
    const gitDir = path.join(stRoot, '.git');
    fs.rmSync(gitDir, { recursive: true, force: true });
    try {
        const noGit = await invoke(buildRouter({ canManageServices: true }), 'GET', '/status');
        assert.equal(noGit.body.capabilities.tavernUpdate.available, false);
        assert.match(String(noGit.body.capabilities.tavernUpdate.reason || ''), /git checkout/);
        fs.mkdirSync(gitDir, { recursive: true });
        const withGit = await invoke(buildRouter({ canManageServices: true }), 'GET', '/status');
        assert.equal(withGit.body.capabilities.tavernUpdate.available, true, 'git checkout 时才可用');
    } finally {
        fs.rmSync(gitDir, { recursive: true, force: true });
    }
});

// ── 13. /blur/*：上游 404 透传状态码（替换 fetch，不出网）
test('GET /blur/* 上游失败时透传状态码与 blur reason', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: false, status: 404, headers: { get: () => null } });
    try {
        // /blur/* 的 handler 从 req.params[0] 取通配段（Express 的行为），假 req 里显式给
        const res = await invoke(buildRouter(), 'GET', '/blur/a.png', { params: ['a.png'] });
        assert.equal(res.statusCode, 404);
        assert.deepEqual(res.body, { ok: false, reason: 'blur 404' });
    } finally {
        globalThis.fetch = realFetch;
    }
});

test('补丁 id 只接受单段目录名，apply/revert 拒绝路径穿越', () => {
    assert.equal(isValidPatchId('st-6250-card-replace'), true);
    assert.equal(isValidPatchId('template-preload'), true);
    for (const bad of ['../state', '../../opt/tavern-tools', '..', '.', 'a/b', 'a\\b', '', null, '__proto__', 'x/../y']) {
        assert.equal(isValidPatchId(bad), false, `应拒绝 ${String(bad)}`);
    }
    assert.equal(applyPatch(root, stRoot, '../../etc', { dryRun: true }).ok, false);
    assert.equal(revertPatch(root, stRoot, 'a/b', { dryRun: true }).ok, false);
});

test('扩展变浅清理拒绝以 - 开头的恶意 git 分支（--upload-pack 选项注入）', async () => {
    assert.equal(isSafeGitBranch('main'), true);
    assert.equal(isSafeGitBranch('feature/abc-1.2'), true);
    for (const bad of ['--upload-pack=echo', '-x', 'a b', 'a..b', 'HEAD', '', 'a:b', 'a@{b', 'a//b', null]) {
        assert.equal(isSafeGitBranch(bad), false, `应拒绝分支 ${String(bad)}`);
    }
    const evil = path.join(stRoot, 'public', 'scripts', 'extensions', 'EvilBranch');
    fs.mkdirSync(evil, { recursive: true });
    execFileSync('git', ['init', '-q', evil], { stdio: 'ignore' });
    execFileSync('git', ['-C', evil, '-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'init'], { stdio: 'ignore' });
    execFileSync('git', ['-C', evil, 'update-ref', 'refs/heads/--upload-pack=echo', 'HEAD'], { stdio: 'ignore' });
    fs.writeFileSync(path.join(evil, '.git', 'HEAD'), 'ref: refs/heads/--upload-pack=echo\n');
    const report = await cleanExtension(stRoot, userDir, 'EvilBranch', ['shallow'], { dryRun: false });
    assert.equal(report.ok, false);
    assert.equal(report.results[0].action, 'shallow');
    assert.equal(report.results[0].ok, false);
    assert.match(report.results[0].detail, /不安全/);
});

// ── 14. /maintenance/*：方法 / query / body / 响应原样转发（替换 fetch，不出网）
test('ALL /maintenance/* 把方法、query、body 原样转发，响应原样回传', async () => {
    const realFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => {
        calls.push({ url, init });
        return {
            status: 200,
            headers: { get: (name) => (name === 'content-type' ? 'application/json' : null) },
            text: async () => '{"ok":true,"deduped":2}',
        };
    };
    try {
        const res = await invoke(buildRouter(), 'POST', '/maintenance/dedupe?dry=1', {
            params: ['dedupe'],
            headers: { 'content-type': 'application/json' },
            body: { dryRun: true },
        });
        assert.equal(calls.length, 1);
        assert.match(calls[0].url, /\/dedupe\?dry=1$/);
        assert.equal(calls[0].init.method, 'POST');
        assert.equal(calls[0].init.body, '{"dryRun":true}');
        assert.equal(res.statusCode, 200);
        assert.equal(res.typeValue, 'application/json');
        assert.equal(res.body, '{"ok":true,"deduped":2}');
    } finally {
        globalThis.fetch = realFetch;
    }
});

// ── 15. 真跑一次 init()：把整个插件目录复制到隔离根目录，用独立进程跑
// 这一条专门抓「ctx 里引用了名字、但 index.mjs 没 import」这类 node --check 抓不到的错，
// 同时把「旧路由 + 新路由」的完整注册顺序钉死（Express 里 /blur/* 这类通配的顺序有语义）。
test('init() 在隔离目录里能跑完，全部路由的注册顺序不变，导出没丢', () => {
    const sandbox = path.join(root, 'sandbox');
    const pluginDir = path.join(sandbox, 'root', 'services', 'plugins', 'tavern-tools');
    fs.cpSync(fileURLToPath(new URL('../services/plugins/tavern-tools', import.meta.url)), pluginDir, { recursive: true });
    // findRoot 的判据是「这一层有 VERSION」：放进沙箱根，ROOT 就落在沙箱里，不会碰真仓库
    fs.writeFileSync(path.join(sandbox, 'root', 'VERSION'), '9.9.9-test\n');
    // 给诊断接口造一条捕获夹具（含敏感字段，用来验证摘要脱敏）
    const generations = path.join(sandbox, 'root', 'generations');
    fs.mkdirSync(generations, { recursive: true });
    const seedNow = Date.now();
    // finishedAt 设为 8 天前：启动续排会按 7 天窗口跳过它，避免 init 的短延时扫描在慢机器上
    // 给这条例外排程、把 commit-resume 事件混进接口断言。
    const seedFinished = seedNow - 8 * 24 * 60 * 60 * 1000;
    fs.writeFileSync(path.join(generations, 'seed-cap.json'), JSON.stringify({
        id: 'seed-cap', type: 'chat', status: 'ok', text: '秘密正文', reasoning: '秘密思维',
        chat: '私密标题', name: '角色名', startedAt: seedFinished - 1000, finishedAt: seedFinished,
        meta: { type: 'normal', index: 3, speaker: { avatar: 'Alice.png' } }, persisted: false,
        backendCommitted: false, committedAt: 0, committedIndex: -1,
    }), 'utf8');
    fs.writeFileSync(path.join(generations, 'index.json'), JSON.stringify({
        '私密聊天': [{ id: 'seed-cap', at: seedNow }],
    }), 'utf8');

    const entry = new URL(`file://${path.join(pluginDir, 'index.mjs').replace(/\\/g, '/')}`).href;
    const scriptFile = path.join(sandbox, 'smoke.mjs');
    fs.writeFileSync(scriptFile, [
        'const routes = [];',
        'const handlers = {};',
        "const record = (method) => (pattern, handler) => { routes.push(method + ' ' + pattern); handlers[method + ' ' + pattern] = handler; };",
        'const uses = [];',
        'const router = {',
        "    get: record('GET'), post: record('POST'), all: record('ALL'),",
        "    use: (fn) => { routes.push('USE'); uses.push(fn); },",
        '};',
        `const mod = await import(${JSON.stringify(entry)});`,
        'await mod.init(router);',
        'function callGate(index, user) {',
        '    let nextCalled = false;',
        '    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };',
        "    uses[index]({ method: 'POST', path: '/terminal/input', user }, res, () => { nextCalled = true; });",
        '    return { statusCode: res.statusCode, nextCalled, reason: res.body?.reason };',
        '}',
        'const gate = { noUser: callGate(1, undefined), nonAdmin: callGate(1, { profile: { admin: false } }), admin: callGate(1, { profile: { admin: true } }) };',
        'function makeRes() {',
        '    return { statusCode: 200, headers: {}, body: undefined, status(code) { this.statusCode = code; return this; }, setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; return this; }, json(body) { this.body = body; return this; } };',
        '}',
        "const eventRes = makeRes();",
        "await handlers['POST /generation/event']({ body: { events: [{ kind: 'session', browser: 'Chrome', at: new Date().toISOString(), text: 'SECRET_TEXT', chat: 'SECRET_CHAT', token: 'SECRET_TOKEN', headers: { authorization: 'SECRET_HEADER' } }] } }, eventRes, () => {});",
        'const singleRes = makeRes();',
        "await handlers['POST /generation/event']({ body: { kind: 'single', browser: 'Firefox', at: new Date().toISOString() } }, singleRes, () => {});",
        'const diagRes = makeRes();',
        "await handlers['GET /generation/diagnostics']({ query: { limit: '100', chat: '私密聊天' } }, diagRes, () => {});",
        'console.log(JSON.stringify({ keys: Object.keys(mod), routes, gate, eventRes: { statusCode: eventRes.statusCode, body: eventRes.body }, singleRes: { statusCode: singleRes.statusCode, body: singleRes.body }, diagRes: { statusCode: diagRes.statusCode, headers: diagRes.headers, body: diagRes.body } }));',
        'process.exit(0);',
    ].join('\n'));

    const stdout = execFileSync(process.execPath, [scriptFile], {
        cwd: sandbox,
        encoding: 'utf8',
        timeout: 20_000,
        // 隔离：探测地址指向 1 端口（连接立刻被拒），绝不碰本机真服务；写盘走 dry-run
        env: {
            ...process.env,
            TT_ST: path.join(sandbox, 'root'),
            TT_MAINTENANCE_URL: 'http://127.0.0.1:1/status',
            TT_MAINTENANCE_BASE: 'http://127.0.0.1:1',
            TT_BLUR_BASE: 'http://127.0.0.1:1/blur',
            TT_DRY_RUN: '1',
        },
    });
    // init() 会打 [tavern-tools] ready，真正的结果在最后一行
    const result = JSON.parse(stdout.trim().split('\n').pop());
    assert.deepEqual(result.keys.sort(), ['exit', 'info', 'init']);
    assert.deepEqual(result.gate, {
        noUser: { statusCode: 403, nextCalled: false, reason: 'admin-only' },
        nonAdmin: { statusCode: 403, nextCalled: false, reason: 'admin-only' },
        admin: { statusCode: 200, nextCalled: true },
    });
    // 新诊断路由：只回 accepted，不回显原始 body；事件按白名单入库；捕获摘要脱敏
    assert.deepEqual(result.eventRes, { statusCode: 200, body: { ok: true, accepted: 1 } });
    assert.deepEqual(result.singleRes, { statusCode: 200, body: { ok: true, accepted: 1 } });
    assert.equal(result.diagRes.statusCode, 200);
    assert.equal(result.diagRes.headers['cache-control'], 'no-store');
    assert.equal(result.diagRes.body.ok, true);
    assert.equal(Number.isFinite(Date.parse(result.diagRes.body.generatedAt)), true);
    assert.equal(result.diagRes.body.backend.version, '9.9.9-test');
    assert.equal(typeof result.diagRes.body.backend.node, 'string');
    assert.equal(typeof result.diagRes.body.backend.platform, 'string');
    assert.equal(result.diagRes.body.events.length, 2);
    assert.deepEqual(result.diagRes.body.events.map((event) => event.kind).sort(), ['session', 'single']);
    assert.equal(result.diagRes.body.events.every((event) => event.source === 'client'
        && Number.isFinite(Date.parse(event.receivedAt))), true);
    const eventsJson = JSON.stringify(result.diagRes.body.events);
    for (const secret of ['SECRET_TEXT', 'SECRET_CHAT', 'SECRET_TOKEN', 'SECRET_HEADER']) {
        assert.equal(eventsJson.includes(secret), false, `诊断事件不能带 ${secret}`);
    }
    assert.equal(result.diagRes.body.captures.length, 1);
    const cap = result.diagRes.body.captures[0];
    assert.equal(cap.id, 'seed-cap');
    assert.equal(cap.textLength, 4);
    assert.equal(cap.reasoningLength, 4);
    assert.equal(cap.metaType, 'normal');
    assert.equal(cap.index, 3);
    const wholeDiag = JSON.stringify(result.diagRes.body);
    for (const secret of ['秘密正文', '秘密思维', '私密标题', '角色名', 'Alice.png', '私密聊天']) {
        assert.equal(wholeDiag.includes(secret), false, `诊断响应不能泄露 ${secret}`);
    }
    assert.deepEqual(result.routes, [
        'USE',
        'USE',
        'GET /status',
        'GET /avatar/frontend/avatar-opt.js',
        'GET /avatar/status',
        'GET /avatar/check',
        'POST /avatar/rebuild',
        'GET /bg-shrink/status',
        'GET /bg-shrink/estimate',
        'POST /bg-shrink/run',
        'GET /backups/status',
        'POST /backups/prune',
        'GET /extensions',
        'GET /extensions/manifest-bundle',
        'POST /extensions/scan',
        'POST /extensions/clean',
        'GET /health',
        'GET /env',
        'GET /settings/hash',
        'GET /sw.js',
        'GET /update/check',
        'POST /update',
        'GET /update/tavern/progress',
        'GET /update/tavern',
        'POST /update/tavern',
        'POST /uninstall/preflight',
        'POST /uninstall',
        'GET /terminal/info',
        'POST /terminal/session/start',
        'POST /terminal/input',
        'GET /terminal/session',
        'POST /terminal/session/stop',
        'GET /log',
        'GET /runtime-patches',
        'POST /runtime-patches/toggle',
        'POST /custom-logo',
        'POST /custom-gear',
        'POST /splash-settings',
        'GET /patches',
        'GET /patches/mode',
        'POST /patches/reconcile',
        'POST /patches/group',
        'POST /patches/park',
        'POST /patches/unpark',
        'POST /patches/mode',
        'POST /patches/apply',
        'POST /patches/revert',
        'POST /echo-body',
        'GET /gen-ping',
        'GET /gen-test',
        'ALL /gen-proxy',
        'POST /generation/stop',
        'GET /generation/get',
        'GET /generation/latest',
        'GET /generation/raw',
        'GET /generation/list',
        'GET /generation/sync',
        'POST /generation/ack',
        'POST /generation/event',
        'GET /generation/diagnostics',
        'POST /generation/claim',
        'POST /generation/release',
        'GET /avatar-thumb',
        'POST /telemetry/event',
        'GET /telemetry/rank',
        'GET /telemetry/raw',
        'GET /telemetry/stats',
        'GET /preset',
        'GET /theme',
        'GET /blur/*',
        'ALL /maintenance/*',
    ]);
});

for (const { name, fn } of queue) {
    try {
        await fn();
        passed += 1;
        console.log(`  ok  ${name}`);
    } catch (error) {
        console.log(`  FAIL  ${name}\n        ${error.message}`);
    }
}

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n${passed}/${queue.length} 通过`);
process.exit(passed === queue.length ? 0 : 1);
