/**
 * 生成捕获代理（/gen-proxy）重发安全自测：node tools/test-gen-proxy.mjs
 *
 * 不启动真酒馆、不碰生产目录、不访问云端：把插件复制到临时沙箱，单独起一个子进程
 * 初始化插件并直接调用 /gen-proxy 的 handler；上游是本机临时 HTTP/HTTPS 假服务。
 *
 * 盯住四件事（都对应「重复调用模型 = 重复扣费」）：
 *   1. https 首跳连不上（酒馆没开 ssl）时可以退回 http；请求只发一次；
 *   2. 请求已到达上游（TLS 握手完成 / 已发出 / 已收到响应）后出错：不重试、不给安全重试头；
 *   3. 超时：绝不重发，也不给安全重试头（前端不会直连重发）；
 *   4. 只有确认请求没到达酒馆（连接失败）的 504 才带 x-tt-proxy-safe-retry: 1。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 仅测试用的自签证书（CN=127.0.0.1，rejectUnauthorized:false 接受）——不是任何线上凭据。
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIDGjCCAgKgAwIBAgIUIiTjLJfO6BbH0t91Ov7UDVSitzgwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJMTI3LjAuMC4xMB4XDTI2MTIzMDA5MzE0MVoXDTM2MTIy
NzA5MzE0MVowFDESMBAGA1UEAwwJMTI3LjAuMC4xMIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAzKAdCZQU8TDShMje9XvoY+AI33OvmwBW01jiHtArXtbi
R7Y1vItF1hHtlfXCSnj1PCdfg74S5r96jlIEYvz4GjFlrv+lGpDC+MXT7EUVH8te
CVc3gBJgdEp27+SYK4xDWjl50WomuVgOdQDkhYYJSHHie59di3ws6/y5R6E4x8k7
NEIbovUb6PlGcMh/wcabaVB9sllxGtrhqS/ur58sL9I/t1UG949Fmv7Ol8zPaHlo
3v+eTRmlMvIMXxMCQJUw4JqAzO49CGqKkhPReRgbfbjBBYXw6S/rj+ipLnfs04nO
XPXbqgQYIEb7ImIzc9HRFCegYBB3h0wloX0itNwiYwIDAQABo2QwYjAdBgNVHQ4E
FgQU6H+pgpI+MfJDikLTOdL9Ad5q28EwHwYDVR0jBBgwFoAU6H+pgpI+MfJDikLT
OdL9Ad5q28EwDwYDVR0TAQH/BAUwAwEB/zAPBgNVHREECDAGhwR/AAABMA0GCSqG
SIb3DQEBCwUAA4IBAQAZpOu22Kowy3rvkSS1K55YDAPKxSQ86daHzO3ToDvKzrHh
34B6bE4bnHyOfXn/yKE+JfkvqAmwW7ncYcBnxqN7knXgiHPi0WnobmCzguhC48aP
a+0E1nKwK9RGzi3SksmCEiDV/Frg9Vfbd6GOf4sNEPz40toIEzjXkxHZZuDim0hW
XwwB2dhhsUqV3kD23ozHpwAQ9OccCh0DuxFcLU/vpp62kWBjnH6HXOzy6pdeG1Ut
dqpoSD9pdzzYkBP60ORtj0zttoMwqxMz233ujVoqXzKqNm+shYsiyw3Hap66YZAt
ICcGyH0+8oCgHqfuch7z6g+Y5FOeaMyUcx/fIm3w
-----END CERTIFICATE-----`;
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDMoB0JlBTxMNKE
yN71e+hj4Ajfc6+bAFbTWOIe0Cte1uJHtjW8i0XWEe2V9cJKePU8J1+DvhLmv3qO
UgRi/PgaMWWu/6UakML4xdPsRRUfy14JVzeAEmB0Snbv5JgrjENaOXnRaia5WA51
AOSFhglIceJ7n12LfCzr/LlHoTjHyTs0Qhui9Rvo+UZwyH/BxptpUH2yWXEa2uGp
L+6vnywv0j+3VQb3j0Wa/s6XzM9oeWje/55NGaUy8gxfEwJAlTDgmoDM7j0IaoqS
E9F5GBt9uMEFhfDpL+uP6Kkud+zTic5c9duqBBggRvsiYjNz0dEUJ6BgEHeHTCWh
fSK03CJjAgMBAAECggEAU1CuAgRlMn8qeB5BibpVuLSzaCf2TCorMAp0pw8jWY4s
u/4Yixg56xuJnRFfdmshjsiJP17Y21MDV4dVeeh+LEwIluRIGTTv7dK+oujN3RA0
zaDRXDgfRbo8CxkMTE7j7YyRaQ7LjZOo70LZyPP2O6UDDkqpD+4TbFKOLfga4lz2
eGeF5/4EDkLzGljKp4DWAr2vluFgudcIddv9p37f4i/uLoyUXSf11ahJO3efXzts
F8qS+dd/yfcbvVpJFKhLbN2G5MgvlTU0RDEAgl9bp3CT9H0Py2iVf4SnpG4tKQcX
S2KEMQ9RLvL98/uODkP5stBE4DdAEIIAeCVJ/ms2oQKBgQDlrqatV/9ZEUWGqLFf
poSsei4kqkYdNQiXy7k83aAif63pFjoYc8nFvsSGZKEeMMCamalaEk3gI0kA9DSo
wnfQZJKwfRJoDAv3i8BqmejbnmEaYbLlV8ZGR3ZlS8Ifo8T7fau2ArbR+g1O7nV6
MtdgM/2zC+QY0zp03byS80C05QKBgQDkEnZ96oY0UKGpUduYmfBBtpJ+5vym30L5
WH1gZLLyMTzHnrzihmqPbM31u/g0PbhQN2GZV3A6yCPKQI9P3uIp08j+/gN4S/Ol
szF4uOM1hc+n0b/ksIf92gVJvx55MPTARmLTiPOvY+5BzHN6L6bSb8hhcnM1JUF1
Q0FxXbSNpwKBgGpqDNdrWedOVUQajHOglv/Ca/aY3XtSwvRxcxV8KWFSfqTro2cI
3oc755nMrclrFRGL+Ca/LE2Yi45hlrRJxXFL55rVl92VF0ZN/YxmWrjGHH84nMYd
cMPHAFfWTc6S9gT/KLtfbozCqb/UQ6GmRJtR+00lST0nQII86c273lLxAoGAGEX6
xHX0aJb4Tav/oiMoFeZXexgcZao3V5Bab6rn/KzO2jQDyFwj9TXQScoCpZS4DBmI
0qgisq7gWEM8vXRsP6Vhq/ne5qu2t7j1l/Kdg/HE4wiI0s8S+ip9C5dCqAVU1y3m
kLrvrIgHMIuQ8r0llRn+ipiCuHJJoDBTQ7yEXdsCgYEAqppoNIVjUXf+ak0b5MHU
cfU6mZOezuxCz2M0v8cmZY2qiRYt+rkXCklEMHSjZDaWztBdqO+2pOpt8dDc0dVh
sV4IMLaO87lLAoK2fsSDKUJf5URXktfUtGEgathq1KYqDSHzUV+oIAayq2Eg5uEr
rnNQnRrZudrilTL5shPcO5s=
-----END PRIVATE KEY-----`;

if (process.argv[2] === '--child') {
    await childMain(process.argv[3]);
} else {
    await parentMain();
}

// ───────────────────────── 父进程：造沙箱并跑子进程 ─────────────────────────
async function parentMain() {
    const testFile = fileURLToPath(import.meta.url);
    const repoRoot = path.resolve(path.dirname(testFile), '..');
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-gen-proxy-'));
    let exitCode = 0;
    try {
        const pluginDir = path.join(sandbox, 'root', 'services', 'plugins', 'tavern-tools');
        fs.cpSync(path.join(repoRoot, 'services', 'plugins', 'tavern-tools'), pluginDir, { recursive: true });
        // findRoot 的判据是「这一层有 VERSION」：ROOT 落在沙箱里，不会碰真仓库
        fs.writeFileSync(path.join(sandbox, 'root', 'VERSION'), '9.9.9-test\n');
        const stRoot = path.join(sandbox, 'st');
        fs.mkdirSync(path.join(stRoot, 'data', 'default-user', 'chats'), { recursive: true });
        const entry = pathToFileURL(path.join(pluginDir, 'index.mjs')).href;
        const stdout = execFileSync(process.execPath, [testFile, '--child', entry], {
            cwd: sandbox,
            encoding: 'utf8',
            timeout: 90000,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
                ...process.env,
                TT_ST: stRoot,
                TT_DRY_RUN: '1',
                TT_GEN_DIR: path.join(sandbox, 'generations'),
                TT_GEN_PROXY_TIMEOUT_MS: '700',
                // 防止 git 向上找到本机某个仓库后真的跑 ls-remote
                GIT_CEILING_DIRECTORIES: sandbox,
            },
        });
        const last = String(stdout).trim().split('\n').filter(Boolean).pop() || '';
        const result = JSON.parse(last);
        assert.equal(result.ok, true);
        console.log(`  ok   ${result.cases.length} 个代理重发安全场景`);
        for (const name of result.cases) console.log(`       - ${name}`);
    } catch (error) {
        exitCode = 1;
        console.error('  FAIL 代理重发安全测试');
        console.error(String(error?.stdout || '').trim());
        console.error(String(error?.stderr || error?.message || error).trim());
    } finally {
        try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    if (exitCode) process.exitCode = 1;
    else console.log('\n全部场景通过');
}

// ───────────────────────── 子进程：初始化插件并调用 handler ─────────────────────────
async function childMain(entry) {
    const mod = await import(entry);
    const router = makeRouter();
    await mod.init(router);
    const routes = router.routes.filter((item) => item.method === 'ALL' && item.pattern === '/gen-proxy');
    assert.equal(routes.length, 1, '应注册唯一的 ALL /gen-proxy');
    const handler = routes[0].handler;
    const cases = [];

    try {
        // 1) 普通 http 酒馆：https 首跳 TLS 失败后安全退回 http，请求只到一次
        {
            let hits = 0;
            const server = await startHttpServer((req, res) => {
                hits += 1;
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end('{"ok":true,"via":"http"}');
            });
            try {
                const out = await callProxy(handler, server.port);
                assert.equal(out.statusCode, 200);
                assert.equal(out.text, '{"ok":true,"via":"http"}');
                assert.equal(out.headers['x-tt-proxy-error'], undefined);
                assert.equal(hits, 1, 'TLS 握手失败后应退回 http 且只发一次请求');
                cases.push('https 首跳失败可安全退回 http（上游只收到 1 次）');
            } finally {
                await server.close();
            }
        }

        // 2) https 上游真的连上了（TLS 握手完成、请求已到达）后断连：不能退回 http 重发
        {
            let hits = 0;
            const server = await startHttpsServer((req, res) => {
                hits += 1;
                req.socket.destroy();
            });
            try {
                const out = await callProxy(handler, server.port);
                assert.equal(out.statusCode, 504);
                assert.equal(out.headers['x-tt-proxy-error'], '1');
                assert.equal(out.headers['x-tt-proxy-safe-retry'], undefined, '请求已到达酒馆，不能给安全重试头');
                assert.equal(hits, 1, '请求已到过酒馆，不能再重发');
                cases.push('https 请求到达后出错：不重发、不给 safe-retry');
            } finally {
                await server.close();
            }
        }

        // 3) 连接被拒（请求肯定没到酒馆）：504 + x-tt-proxy-error + x-tt-proxy-safe-retry
        {
            const port = await reserveClosedPort();
            const out = await callProxy(handler, port);
            assert.equal(out.statusCode, 504);
            assert.equal(out.headers['x-tt-proxy-error'], '1');
            assert.equal(out.headers['x-tt-proxy-safe-retry'], '1', '确认请求没到达时才允许前端直连重试一次');
            cases.push('连接失败（请求未发出）：504 带 safe-retry');
        }

        // 4) 请求已发出但上游不回：超时绝不重发，也不给安全重试头
        {
            let hits = 0;
            const server = await startHttpServer(() => {
                hits += 1;
                // 故意不响应：让代理超时
            });
            try {
                const started = Date.now();
                const out = await callProxy(handler, server.port);
                assert.equal(out.statusCode, 504);
                assert.equal(out.headers['x-tt-proxy-error'], '1');
                assert.equal(out.headers['x-tt-proxy-safe-retry'], undefined, '超时绝不能给安全重试头');
                assert.equal(hits, 1, '超时后不能重发（否则重复调用模型）');
                assert.ok(Date.now() - started < 10000, '超时测试应走 TT_GEN_PROXY_TIMEOUT_MS 缩短，而不是等 5 分钟');
                cases.push('超时：不重发、不给 safe-retry');
            } finally {
                await server.close();
            }
        }

        // 5) http 跳已到达上游后断开：同样不能重发
        {
            let hits = 0;
            const server = await startHttpServer((req) => {
                hits += 1;
                req.socket.destroy();
            });
            try {
                const out = await callProxy(handler, server.port);
                assert.equal(out.statusCode, 504);
                assert.equal(out.headers['x-tt-proxy-error'], '1');
                assert.equal(out.headers['x-tt-proxy-safe-retry'], undefined);
                assert.equal(hits, 1);
                cases.push('http 请求到达后断开：不重发、不给 safe-retry');
            } finally {
                await server.close();
            }
        }

        // 6) 上游模型/酒馆自己返回 504：原样透传，不能当成代理错误去重发
        {
            let hits = 0;
            const server = await startHttpServer((req, res) => {
                hits += 1;
                res.writeHead(504, { 'content-type': 'application/json' });
                res.end('{"error":"upstream model timeout"}');
            });
            try {
                const out = await callProxy(handler, server.port);
                assert.equal(out.statusCode, 504);
                assert.equal(out.headers['x-tt-proxy-error'], undefined, '上游状态码不能标成代理错误');
                assert.equal(out.headers['x-tt-proxy-safe-retry'], undefined);
                assert.equal(out.text, '{"error":"upstream model timeout"}');
                assert.equal(hits, 1);
                cases.push('上游自己的 504 原样透传，不重发');
            } finally {
                await server.close();
            }
        }

        // 7) 同一端口连续两次 HTTPS 生成：不能因为复用连接而误判「请求还没发出」
        {
            let hits = 0;
            const server = await startHttpsServer((req, res) => {
                hits += 1;
                if (hits === 1) {
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end('{"ok":true}');
                    return;
                }
                req.socket.destroy();
            });
            try {
                const first = await callProxy(handler, server.port);
                assert.equal(first.statusCode, 200);
                assert.equal(first.text, '{"ok":true}');
                const second = await callProxy(handler, server.port);
                assert.equal(second.statusCode, 504);
                assert.equal(second.headers['x-tt-proxy-error'], '1');
                assert.equal(second.headers['x-tt-proxy-safe-retry'], undefined, '复用连接后请求已到达，不能给安全重试头');
                assert.equal(hits, 2, '第二次请求只应发出一次');
                cases.push('连续 HTTPS 请求不复用连接：第二次已到达后出错仍不重发');
            } finally {
                await server.close();
            }
        }

        // 8) 酒馆会把 globalAgent 换成 SSRF 过滤代理（PrivateRequestAgent）。
        //    `agent: false` 会用它的构造器新建空白名单实例，连 127.0.0.1 都被拦；
        //    插件必须显式使用 Node 自带 Agent（keepAlive:false），把代理请求正常送进酒馆。
        {
            const savedHttpsGlobal = https.globalAgent;
            class BlockingGlobalAgent extends https.Agent {
                createConnection(_options, callback) {
                    const error = new Error('Blocked request to private IP address: 127.0.0.1');
                    if (typeof callback === 'function') {
                        process.nextTick(() => callback(error));
                        return undefined;
                    }
                    throw error;
                }
            }
            https.globalAgent = new BlockingGlobalAgent({ keepAlive: false });
            let hits = 0;
            const server = await startHttpsServer((req, res) => {
                hits += 1;
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end('{"ok":true,"via":"https"}');
            });
            try {
                const out = await callProxy(handler, server.port);
                assert.equal(out.statusCode, 200, 'globalAgent 被 SSRF 过滤代理替换后，本机回环仍需正常转发');
                assert.equal(out.text, '{"ok":true,"via":"https"}');
                assert.equal(out.headers['x-tt-proxy-error'], undefined);
                assert.equal(hits, 1);
                cases.push('酒馆替换 globalAgent 为 SSRF 过滤代理：显式核心 Agent 仍能转发到本机酒馆');
            } finally {
                https.globalAgent = savedHttpsGlobal;
                await server.close();
            }
        }
    } catch (error) {
        console.error('[child] ' + (error?.stack || error));
        process.exit(1);
    }
    process.stdout.write(JSON.stringify({ ok: true, cases }) + '\n', () => process.exit(0));
}

// ───────────────────────── 测试用假 router / req / res ─────────────────────────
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

function makeProxyReq(localPort) {
    return {
        method: 'POST',
        originalUrl: '/gen-proxy',
        path: '/gen-proxy',
        query: { target: '/api/backends/test' },
        headers: { 'content-type': 'application/json', host: 'example.test' },
        body: { stream: false },
        socket: { localPort },
        get(name) { return this.headers[String(name).toLowerCase()] || ''; },
        on() { return this; },
    };
}

function makeProxyRes() {
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    const res = {
        statusCode: 200,
        headers: {},
        headersSent: false,
        flushed: false,
        ended: false,
        body: undefined,
        chunks: [],
        wait: () => done,
        status(code) { res.statusCode = code; return res; },
        setHeader(name, value) { res.headers[String(name).toLowerCase()] = String(value); return res; },
        set(name, value) { return res.setHeader(name, value); },
        json(payload) {
            res.body = payload;
            res.headers['content-type'] = 'application/json; charset=utf-8';
            res.headersSent = true;
            if (!res.ended) { res.ended = true; resolveDone(); }
            return res;
        },
        write(chunk) {
            res.headersSent = true;
            res.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
            return true;
        },
        flushHeaders() { res.headersSent = true; res.flushed = true; },
        flush() { res.flushed = true; },
        end(chunk) {
            if (chunk) res.write(chunk);
            res.headersSent = true;
            res.ended = true;
            resolveDone();
            return res;
        },
        on() { return res; },
        once() { return res; },
    };
    return res;
}

async function callProxy(handler, localPort) {
    const req = makeProxyReq(localPort);
    const res = makeProxyRes();
    await handler(req, res, () => {});
    await Promise.race([
        res.wait(),
        new Promise((_, reject) => {
            const timer = setTimeout(() => reject(new Error('等待代理响应超时')), 15000);
            timer.unref?.();
        }),
    ]);
    return {
        statusCode: res.statusCode,
        headers: res.headers,
        body: res.body,
        text: Buffer.concat(res.chunks).toString('utf8'),
    };
}

// ───────────────────────── 测试用本机假上游 ─────────────────────────
async function startHttpServer(onRequest) {
    const sockets = new Set();
    const server = http.createServer(onRequest);
    server.on('connection', (socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
    });
    // https 首跳打到明文 http 服务时，TLS ClientHello 不是合法 HTTP：直接断开即可
    server.on('clientError', (_error, socket) => { try { socket.destroy(); } catch { /* ignore */ } });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    return {
        port: server.address().port,
        close: async () => {
            for (const socket of sockets) { try { socket.destroy(); } catch { /* ignore */ } }
            await new Promise((resolve) => server.close(resolve));
        },
    };
}

async function startHttpsServer(onRequest) {
    const sockets = new Set();
    const server = https.createServer({ key: TEST_KEY, cert: TEST_CERT }, onRequest);
    server.on('connection', (socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    return {
        port: server.address().port,
        close: async () => {
            for (const socket of sockets) { try { socket.destroy(); } catch { /* ignore */ } }
            await new Promise((resolve) => server.close(resolve));
        },
    };
}

async function reserveClosedPort() {
    const server = net.createServer();
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    await new Promise((resolve) => server.close(resolve));
    return port;
}
