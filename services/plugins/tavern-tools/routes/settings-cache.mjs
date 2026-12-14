/**
 * 设置跨会话复用：/settings/hash（内容指纹）与 /sw.js（下发 Service Worker）。
 *
 * 指纹计算在 ../settings-fingerprint.mjs（可选件，加载失败时为 null，接口按 503 降级）；
 * 从 index.mjs 的 init() 里原样搬出来，状态码与响应体都没改。
 *
 * ctx: { version, stRoot, here, settingsFingerprint }
 */
import fs from 'node:fs';
import path from 'node:path';

export function register(router, ctx) {
    const { version: VERSION, stRoot: ST_ROOT, here: HERE, settingsFingerprint } = ctx;

    // ── 设置跨会话复用 ──────────────────────────────────────
    /**
     * 内容指纹：浏览器问「你现在的设置响应还是我上次缓存的那份吗」。
     * 只读、不写盘；按当前请求用户算（多用户各算各的）。
     * 宁可误报变化（多下一次）也不漏报（漏报 = 客户端拿旧设置覆盖磁盘）。
     */
    router.get('/settings/hash', (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const directories = req.user?.directories;
            if (!directories || !directories.root) {
                return res.status(409).json({ ok: false, version: VERSION, reason: 'no-user' });
            }
            if (!settingsFingerprint) {
                return res.status(503).json({ ok: false, version: VERSION, reason: 'fingerprint-unavailable' });
            }
            const report = settingsFingerprint.fingerprint(directories, { stRoot: ST_ROOT });
            return res.json({ ok: true, version: VERSION, ...report });
        } catch (error) {
            return res.status(500).json({ ok: false, version: VERSION, reason: 'fingerprint-failed', message: String(error?.message || error) });
        }
    });

    /**
     * 下发 Service Worker。必须带 `Service-Worker-Allowed: /`：
     * 脚本在 /api/plugins/... 下面，默认只能控制同一层目录；带上这个头才能控制整站，
     * 从而在酒馆发 settings/get 之前接手。
     */
    router.get('/sw.js', (_req, res) => {
        try {
            const text = fs.readFileSync(path.join(HERE, 'sw.js'), 'utf8');
            res.set({
                'Content-Type': 'text/javascript; charset=utf-8',
                'Cache-Control': 'no-cache, no-store, must-revalidate',
                'Service-Worker-Allowed': '/',
                'X-Content-Type-Options': 'nosniff',
            });
            return res.send(text);
        } catch (error) {
            return res.status(404).json({ ok: false, version: VERSION, reason: 'sw-missing', message: String(error?.message || error) });
        }
    });
}
