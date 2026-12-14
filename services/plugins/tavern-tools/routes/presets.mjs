/**
 * 按需加载（配合「启动瘦身」补丁）：/preset、/theme。
 *
 * 启动时不再把 45 个预设 / 140 个主题全发给浏览器，切换时按名字取一个。
 * 只读用户目录里的单个 JSON 文件，供「预设 / 主题按需加载」使用。
 * sendUserJson 本来只被这两条路由使用，跟着一起搬过来（逻辑一字未改）。
 *
 * ctx: { version, stRoot, userDir }
 */
import fs from 'node:fs';
import path from 'node:path';

export function register(router, ctx) {
    const { version: VERSION, stRoot: ST_ROOT, userDir: USER_DIR } = ctx;

    /**
     * 只读用户目录里的单个 JSON 文件（供「预设 / 主题按需加载」使用）。
     * 只接受纯文件名：不含路径分隔符、不以点开头，避免目录穿越。
     */
    function sendUserJson(res, subdir, rawName) {
        const name = typeof rawName === 'string' ? rawName : '';
        if (!name || name !== path.basename(name) || name.startsWith('.')) {
            return res.status(400).json({ ok: false, version: VERSION, reason: 'bad-name' });
        }
        const file = path.join(ST_ROOT, 'data', USER_DIR, subdir, `${name}.json`);
        try {
            if (!fs.existsSync(file)) {
                return res.status(404).json({ ok: false, version: VERSION, reason: 'not-found', name });
            }
            return res.type('application/json').send(fs.readFileSync(file, 'utf8'));
        } catch (error) {
            return res.status(500).json({ ok: false, version: VERSION, reason: String(error?.message || error) });
        }
    }

    // ── 按需加载（配合「启动瘦身」补丁）──────────────────────
    // 只读用户目录里的单个 JSON 文件：启动时不再把 45 个预设 / 140 个主题全发给浏览器，
    // 切换时按名字取一个。只接受纯文件名（不含路径分隔符、不以点开头），防目录穿越。
    router.get('/preset', (req, res) => {
        sendUserJson(res, 'OpenAI Settings', req.query?.name);
    });
    router.get('/theme', (req, res) => {
        sendUserJson(res, 'themes', req.query?.name);
    });
}
