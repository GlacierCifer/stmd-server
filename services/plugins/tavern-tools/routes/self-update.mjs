/**
 * 后端自更新：/update/check（只读探测）与 /update（写，默认 dryRun）。
 *
 * git fetch / install.sh 这些真实动作都在 ../selfupdate.mjs；这里只有 30 秒缓存、
 * 「同时只飞一个」、手动模式闸门和「先回响应再重启」的时机。
 * 从 index.mjs 的 init() 里原样搬出来，状态码、响应体、setTimeout 都没改。
 *
 * ctx: { version, root, stRoot, userDir, canManageServices, checkUpdate, applyUpdate, maybeRestart }
 */
export function register(router, ctx) {
    const {
        version: VERSION,
        root: ROOT,
        stRoot: ST_ROOT,
        userDir: USER_DIR,
        canManageServices: CAN_MANAGE_SERVICES,
        canSelfUpdate: CAN_SELF_UPDATE = CAN_MANAGE_SERVICES,
        docker: IS_DOCKER = false,
        checkUpdate,
        applyUpdate,
        maybeRestart,
        withdrawForUpdate,
    } = ctx;
    const unavailableReason = IS_DOCKER
        ? 'Docker 部署：后端更新请在宿主机重跑一键安装脚本（容器内不要 git pull）'
        : '手动安装模式：请 git pull 后重新运行安装器';
    const unavailableHint = IS_DOCKER
        ? 'Docker 部署：请在宿主机重跑一键安装脚本；更新镜像后容器重启即可'
        : '手动安装模式：请在仓库目录 git pull，再重新运行安装器';

    // ── 后端自更新 ──────────────────────────────────────────
    // 只读：找仓库 + git fetch + 算落后几个提交。
    // git fetch 是网络操作，面板每次探测都会打这里：30 秒内复用结果 + 同时只飞一个。
    let updateCheckCache = { at: 0, report: null };
    let updateCheckInflight = null;
    const checkUpdateCached = async () => {
        if (updateCheckCache.report && Date.now() - updateCheckCache.at < 30_000) return updateCheckCache.report;
        if (updateCheckInflight) return updateCheckInflight;
        const pending = (async () => {
            const report = await checkUpdate(ROOT, ST_ROOT);
            updateCheckCache = { at: Date.now(), report };
            return report;
        })();
        updateCheckInflight = pending;
        try {
            return await pending;
        } finally {
            if (updateCheckInflight === pending) updateCheckInflight = null;
        }
    };
    router.get('/update/check', async (_req, res) => {
        if (!CAN_SELF_UPDATE) {
            return res.status(409).json({
                ok: false, reason: unavailableReason, version: VERSION,
                hint: unavailableHint,
            });
        }
        const report = await checkUpdateCached();
        res.status(report.ok ? 200 : 503).json({ ...report, version: VERSION });
    });

    // 写操作：默认 dryRun。真更新会跑 install.sh --update --no-nginx --no-config；
    // restart:true 时更新完会**先把响应发出去**再重启酒馆（否则请求会被自己杀掉）。
    router.post('/update', async (req, res) => {
        if (!CAN_SELF_UPDATE) {
            return res.status(409).json({
                ok: false, reason: unavailableReason, version: VERSION,
                hint: unavailableHint,
            });
        }
        const dryRun = req.body?.dryRun !== false;
        const wantRestart = req.body?.restart === true;
        // 更新前撤离：自动还原物化进酒馆源码的补丁并停辅助服务。失败就中止，别带着半截源码更新。
        let withdraw = null;
        if (!dryRun && typeof withdrawForUpdate === 'function') {
            withdraw = await withdrawForUpdate();
            if (!withdraw?.ok) {
                return res.status(409).json({
                    ok: false, reason: 'withdraw-failed',
                    hint: withdraw?.hint || '更新前自动还原源码失败，已中止更新',
                    withdraw, version: VERSION,
                });
            }
        }
        const report = await applyUpdate(ROOT, ST_ROOT, USER_DIR, { dryRun, manual: !CAN_MANAGE_SERVICES });
        // 真的动了文件：让下一次「检查更新」重新 fetch，而不是拿 30 秒内的旧结论
        if (!dryRun) updateCheckCache = { at: 0, report: null };
        if (!report.ok || dryRun || !wantRestart) {
            return res.status(report.ok ? 200 : 500).json({ ...report, withdraw, version: VERSION });
        }
        res.json({ ...report, withdraw, version: VERSION, restarting: true });
        setTimeout(async () => {
            const result = await maybeRestart(true);
            console.log('[tavern-tools] restart:', JSON.stringify(result));
        }, 900);
    });
}
