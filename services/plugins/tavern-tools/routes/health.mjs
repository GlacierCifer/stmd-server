/**
 * 极轻健康检查 / 运行环境检测。
 *
 * 这两条是面板「能力发现」用的：不跑子进程、不读大文件，毫秒级返回。
 * 从 index.mjs 的 init() 里原样搬出来，路径 / 响应体 / Cache-Control 都没改。
 *
 * ctx: { version, pluginId }
 */
export function register(router, ctx) {
    const { version: VERSION, pluginId, docker = false } = ctx;

    // ── 极轻健康检查：给前端「能力发现」用 ─────────────────────
    // 不跑任何子进程、不读大文件，毫秒级返回；/status 会跑 python 探测，慢机器上不该用来做发现。
    router.get('/health', (_req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json({ ok: true, name: pluginId, version: VERSION, uptime: Math.round(process.uptime()) });
    });

    // ── 运行环境检测：当前请求是不是经过本项目的 nginx 反代 ───────────
    // 用途：面板里那些「只有反代才生效」的优化要能置灰，不能在直连环境假装能用。
    // nginx 在 location / 里加了 proxy_set_header X-Stmd-Proxy 1；直连（127.0.0.1:8000）没有这个头。
    router.get('/env', (req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json({
            ok: true,
            viaProxy: String(req.headers['x-stmd-proxy'] || '') === '1',
            server: String(req.headers['server'] || ''),
            host: String(req.headers.host || ''),
            version: VERSION,
            docker: Boolean(docker),
        });
    });
}
