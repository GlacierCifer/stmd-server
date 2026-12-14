/**
 * 扩展体积清理：列表 / manifest 打包 / 扫描 / 清理四条路由。
 *
 * 真正碰盘的逻辑都在 ../extensions.mjs，这里只有路由与响应结构；
 * 从 index.mjs 的 init() 里原样搬出来，路径、状态码、日志文案都没改。
 *
 * ctx: { version, stRoot, userDir, listExtensions, scanExtension, cleanExtension }
 */
import fs from 'node:fs';
import path from 'node:path';

export function register(router, ctx) {
    const {
        version: VERSION,
        stRoot: ST_ROOT,
        userDir: USER_DIR,
        listExtensions,
        scanExtension,
        cleanExtension,
    } = ctx;

    // ── 扩展体积清理 ────────────────────────────────────────
    // 列表只给名字与元信息，体积要按需探测（有些扩展的 .git 上百 MB，扫一遍要几秒）。
    router.get('/extensions', (_req, res) => {
        const list = listExtensions(ST_ROOT, USER_DIR)
            .map((item) => ({ name: item.name, scope: item.scope, isRepo: item.isRepo }))
            .sort((a, b) => a.name.localeCompare(b.name));
        res.json({ ok: true, version: VERSION, extensions: list });
    });

    /**
     * 所有扩展 manifest 的单包接口。
     * 酒馆启动时会对 discover 出来的每个扩展发一次 manifest.json（线上 38 个），
     * 这些请求又小又串在启动路径上；这里一次读盘打包，Early Bridge 再按需分发。
     */
    router.get('/extensions/manifest-bundle', (_req, res) => {
        try {
            const systemRoot = path.join(ST_ROOT, 'public', 'scripts', 'extensions');
            const globalThird = path.join(systemRoot, 'third-party');
            const userRoot = path.join(ST_ROOT, 'data', USER_DIR, 'extensions');
            const extensions = [];
            const manifests = {};
            const missing = {};
            const invalid = {};
            const seen = new Set();

            const addRoot = (dir, type, prefix, skipThirdParty = false) => {
                let entries = [];
                try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
                for (const entry of entries) {
                    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
                    if (skipThirdParty && entry.name === 'third-party') continue;
                    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
                    if (seen.has(name)) continue;
                    seen.add(name);
                    const manifestPath = path.join(dir, entry.name, 'manifest.json');
                    if (!fs.existsSync(manifestPath)) {
                        missing[name] = true;
                        continue;
                    }
                    try {
                        manifests[name] = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
                        extensions.push({ type, name });
                    } catch (error) {
                        invalid[name] = String(error?.message || error);
                    }
                }
            };

            addRoot(systemRoot, 'system', '', true);
            addRoot(globalThird, 'global', 'third-party');
            addRoot(userRoot, 'local', 'third-party');

            res.json({
                ok: true,
                version: VERSION,
                extensions,
                manifests,
                missing,
                invalid,
            });
        } catch (error) {
            res.status(500).json({ ok: false, version: VERSION, reason: 'manifest-bundle-failed', detail: String(error?.message || error) });
        }
    });

    // 只读探测：分类体积 + git 统计 + 每个清理动作预计能省多少
    router.post('/extensions/scan', async (req, res) => {
        const name = req.body?.name;
        const report = await scanExtension(ST_ROOT, USER_DIR, name);
        if (!report.ok) return res.status(404).json({ ok: false, version: VERSION, reason: report.reason, name });
        res.json({ ...report, version: VERSION });
    });

    // 清理：dryRun 默认 true；动作必须显式列出来，没列的一律不动
    router.post('/extensions/clean', async (req, res) => {
        const name = req.body?.name;
        const actions = Array.isArray(req.body?.actions) ? req.body.actions : [];
        const dryRun = req.body?.dryRun !== false;
        if (!actions.length) {
            return res.status(400).json({ ok: false, version: VERSION, reason: 'no-actions' });
        }
        const report = await cleanExtension(ST_ROOT, USER_DIR, name, actions, { dryRun });
        if (!report.ok && report.reason === 'not-found') {
            return res.status(404).json({ ok: false, version: VERSION, reason: 'not-found', name });
        }
        console.log(`[tavern-tools] extensions clean name=${name} actions=${actions.join(',')} dryRun=${dryRun} savedMB=${report.savedMB}`);
        res.json({ ...report, version: VERSION });
    });
}
