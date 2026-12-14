/**
 * 背景压缩：/bg-shrink/status、/bg-shrink/estimate、/bg-shrink/run。
 *
 * 真正干活的是 services/bg-shrink.py（通过 ctx.runScript 调），这里只有路由语义：
 * dryRun 默认 true、同一时间只允许一个非 dryRun 任务。
 * 「正在跑」的标记（running / lastRun）跟着这段代码一起搬过来；exit() 通过 reset()
 * 复位它，和原来 exit() 里把 running 置 false 是同一件事。
 *
 * ctx: { version, runScript }
 */
let running = false;
let lastRun = { at: 0, code: null, output: '' };

export function register(router, ctx) {
    const { version: VERSION, runScript } = ctx;

    // ── 背景压缩 ────────────────────────────────────────────
    // 只读：扫目录算统计，不写盘、不加锁，面板刷新随时点。
    router.get('/bg-shrink/status', async (_req, res) => {
        const result = await runScript(['--json']);
        if (result.code !== 0) {
            return res.status(503).json({ ok: false, version: VERSION, reason: 'script-failed', output: result.output.slice(-2000) });
        }
        try {
            const last = result.output.trim().split('\n').filter(Boolean).pop();
            const parsed = JSON.parse(last);
            res.json({ ok: true, version: VERSION, ...parsed, running, lastRun });
        } catch {
            res.status(500).json({ ok: false, version: VERSION, reason: 'bad-output', output: result.output.slice(-2000) });
        }
    });

    // 估算：真的在内存里压一遍（不落盘），告诉你「点了能省多少」
    router.get('/bg-shrink/estimate', async (_req, res) => {
        const result = await runScript(['--estimate']);
        if (result.code !== 0) {
            return res.status(503).json({ ok: false, version: VERSION, reason: 'script-failed', output: result.output.slice(-2000) });
        }
        try {
            const last = result.output.trim().split('\n').filter(Boolean).pop();
            const parsed = JSON.parse(last);
            res.json({ ok: true, version: VERSION, ...parsed });
        } catch {
            res.status(500).json({ ok: false, version: VERSION, reason: 'bad-output', output: result.output.slice(-2000) });
        }
    });

    // 写操作：dryRun 默认 true；同一时间只允许一个任务。
    router.post('/bg-shrink/run', async (req, res) => {
        const dryRun = !req.body || req.body.dryRun !== false;
        if (!dryRun && running) {
            return res.status(409).json({ ok: false, version: VERSION, reason: 'busy' });
        }
        if (dryRun) {
            const result = await runScript(['--dry-run']);
            return res.json({ ok: result.code === 0, version: VERSION, dryRun: true, output: result.output.slice(-4000) });
        }
        running = true;
        try {
            const result = await runScript([]);
            lastRun = { at: Date.now(), code: result.code, output: result.output.slice(-2000) };
            return res.json({ ok: result.code === 0, version: VERSION, dryRun: false, output: result.output.slice(-4000) });
        } finally {
            running = false;
        }
    });
}

/** 插件退出时复位「正在跑」标记（对应原 index.mjs 的 exit() 里 running = false）。 */
export function reset() {
    running = false;
}
