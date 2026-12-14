/**
 * 反代解耦：/blur/*（预模糊）与 /maintenance/*（维护 API）。
 *
 * 这两条原本只存在于 nginx，直连 8000 的人用不了；现在由插件自己转发到本机端口，
 * 功能不再依赖反代。从 index.mjs 的 init() 里原样搬出来，方法与响应都没改。
 * rawQuery 只被这两条路由使用，跟着一起搬过来（原样带 query 串）。
 *
 * ctx: { blurBase, maintBase }
 */
export function register(router, ctx) {
    const { blurBase: BLUR_BASE, maintBase: MAINT_BASE } = ctx;

    /** 把原始 query 串原样带过去（插件的 req.params 里只有路径）。 */
    function rawQuery(req) {
        const url = req.originalUrl || '';
        const at = url.indexOf('?');
        return at === -1 ? '' : url.slice(at);
    }

    // ── 反代解耦：这两条原本只存在于 nginx，直连 8000 的人用不了 ──
    // 现在由插件自己转发到本机端口：功能不再依赖反代，反代只剩「域名 + 证书」的用途。
    router.get('/blur/*', async (req, res) => {
        const rest = req.params[0] || '';
        try {
            const upstream = await fetch(`${BLUR_BASE}/${rest}${rawQuery(req)}`, { cache: 'no-store' });
            if (!upstream.ok) {
                return res.status(upstream.status).json({ ok: false, reason: `blur ${upstream.status}` });
            }
            res.set('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream');
            // 与 nginx 那边保持一致：同一套参数下文件内容不变，缓存 7 天
            res.set('Cache-Control', 'public, max-age=604800');
            res.send(Buffer.from(await upstream.arrayBuffer()));
        } catch (error) {
            res.status(502).json({ ok: false, reason: String(error?.message || error) });
        }
    });

    // 维护 API（去重）：方法/请求体原样转发，响应原样回传
    router.all('/maintenance/*', async (req, res) => {
        const rest = req.params[0] || '';
        try {
            const init = {
                method: req.method,
                headers: { 'content-type': req.get('content-type') || 'application/json' },
            };
            if (req.method !== 'GET' && req.method !== 'HEAD') {
                init.body = JSON.stringify(req.body ?? {});
            }
            const upstream = await fetch(`${MAINT_BASE}/${rest}${rawQuery(req)}`, init);
            const text = await upstream.text();
            res.status(upstream.status)
                .type(upstream.headers.get('content-type') || 'application/json')
                .send(text);
        } catch (error) {
            res.status(502).json({ ok: false, reason: String(error?.message || error) });
        }
    });
}
