/**
 * 手动模式（Windows / macOS / Termux）bg-shrink 路径自测：
 *   node tools/test-bg-shrink-env.mjs
 *
 * 不依赖 Python：把 TT_PYTHON 指向 node、TT_SHRINK 指向只回显环境变量的脚本，
 * 真跑一次插件 init() 和 /bg-shrink/status，确认主进程 spawn 时带上了按安装位置
 * 推导的 TT_BG_*，而不是留给 bg-shrink.py 的线上默认值。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pluginSrc = path.join(repo, 'services', 'plugins', 'tavern-tools');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stmd-bg-env-'));
const sandbox = path.join(tmp, 'root');
const stRoot = path.join(sandbox, 'st');
const user = 'tester';
const pluginDir = path.join(sandbox, 'services', 'plugins', 'tavern-tools');
fs.cpSync(pluginSrc, pluginDir, { recursive: true });
// findRoot() 靠 VERSION 认安装根，放进沙箱后 ROOT 就落在沙箱里，不碰真实目录。
fs.writeFileSync(path.join(sandbox, 'VERSION'), '9.9.9-test\n');
fs.mkdirSync(path.join(stRoot, 'data', user, 'backgrounds'), { recursive: true });

const mockShrink = path.join(tmp, 'mock-shrink.mjs');
fs.writeFileSync(mockShrink, [
    'console.log(JSON.stringify({',
    "    dir: process.env.TT_BG_DIR,",
    "    backup: process.env.TT_BG_BACKUP,",
    "    lock: process.env.TT_BG_LOCK,",
    "    skip: process.env.TT_BG_SKIP,",
    '}));',
].join('\n'));

const runner = path.join(tmp, 'runner.mjs');
const entry = pathToFileURL(path.join(pluginDir, 'index.mjs')).href;
fs.writeFileSync(runner, [
    'const routes = new Map();',
    "const record = (method) => (pattern, handler) => { routes.set(method + ' ' + pattern, handler); };",
    "const router = { get: record('GET'), post: record('POST'), all: record('ALL'), use: () => {} };",
    `const mod = await import(${JSON.stringify(entry)});`,
    'await mod.init(router);',
    "const handler = routes.get('GET /bg-shrink/status');",
    'const res = {',
    '    statusCode: 200, body: undefined,',
    '    status(code) { this.statusCode = code; return this; },',
    '    json(body) { this.body = body; return this; },',
    '    set() { return this; },',
    '};',
    'await handler({ query: {} }, res);',
    "console.log('RESULT ' + JSON.stringify(res));",
    'process.exit(0);',
].join('\n'));

const BG_KEYS = ['TT_BG_DIR', 'TT_BG_BACKUP', 'TT_BG_LOCK', 'TT_BG_SKIP'];

function callStatus(extraEnv = {}) {
    const env = {
        ...process.env,
        TT_ST: stRoot,
        TT_USER: user,
        TT_PYTHON: process.execPath,
        TT_SHRINK: mockShrink,
        TT_MAINTENANCE_URL: 'http://127.0.0.1:1/status',
        TT_MAINTENANCE_BASE: 'http://127.0.0.1:1',
        TT_BLUR_BASE: 'http://127.0.0.1:1/blur',
        TT_DRY_RUN: '1',
        ...extraEnv,
    };
    for (const key of BG_KEYS) {
        if (!(key in extraEnv)) delete env[key];
    }
    const stdout = execFileSync(process.execPath, [runner], {
        cwd: tmp,
        encoding: 'utf8',
        timeout: 20_000,
        env,
    });
    const line = stdout.trim().split('\n').findLast((item) => item.startsWith('RESULT '));
    assert.ok(line, `子进程没有返回 RESULT：\n${stdout}`);
    return JSON.parse(line.slice('RESULT '.length));
}

let passed = 0;
function test(name, fn) {
    try {
        fn();
        passed += 1;
        console.log(`  ok   ${name}`);
    } catch (error) {
        console.error(`  FAIL ${name}\n       ${error.message}`);
        process.exitCode = 1;
    }
}

console.log('bg-shrink manual-mode env');
try {
    test('未设 TT_BG_* 时，从 ST_ROOT / ROOT / 用户目录推导四个路径', () => {
        const res = callStatus();
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.ok, true);
        assert.equal(res.body.dir, path.join(stRoot, 'data', user, 'backgrounds'));
        assert.equal(res.body.backup, path.join(sandbox, 'backup', 'backgrounds-original'));
        assert.equal(res.body.lock, path.join(sandbox, 'cache', 'bg-shrink.lock'));
        assert.equal(res.body.skip, path.join(sandbox, 'state', 'bg-shrink-skip.json'));
    });

    test('显式设置的 TT_BG_* 优先，其余仍按手动模式推导', () => {
        const customDir = path.join(tmp, 'custom-bg');
        const customLock = path.join(tmp, 'custom.lock');
        const res = callStatus({ TT_BG_DIR: customDir, TT_BG_LOCK: customLock });
        assert.equal(res.body.dir, customDir);
        assert.equal(res.body.lock, customLock);
        assert.equal(res.body.backup, path.join(sandbox, 'backup', 'backgrounds-original'));
        assert.equal(res.body.skip, path.join(sandbox, 'state', 'bg-shrink-skip.json'));
    });
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`\n${passed}/2 项通过`);
