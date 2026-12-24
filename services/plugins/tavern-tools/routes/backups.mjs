/**
 * 聊天备份清理：/backups/status、/backups/prune。
 *
 * 扫目录 / 判重 / 真删都在 ../backups.mjs，这里只有路由与 dryRun 语义；
 * 从 index.mjs 的 init() 里原样搬出来，状态码、响应体、日志文案都没改。
 *
 * ctx: { version, backupDir, keep, minAgeMs, scanBackups, planPrune, applyPrune }
 */
import fs from 'node:fs';

export function register(router, ctx) {
    const {
        version: VERSION,
        backupDir: BACKUP_DIR,
        keep: KEEP_BACKUPS,
        minAgeMs: MIN_AGE_MS,
        scanBackups,
        planPrune,
        applyPrune,
    } = ctx;

    // Preview 要能回答「会删哪些」，不能只给数量 / 省多少 MB。
    // 只回前端展示需要的字段，绝不回绝对路径（path 留着给 applyPrune 自己用就行）。
    const fileSummary = (file) => ({
        name: file.name,
        key: file.key,
        messages: file.messages,
        size: file.size,
    });

    // ── 聊天备份清理 ────────────────────────────────────────
    // 只读：扫目录 + 数每个文件的消息数，不删任何东西。
    router.get('/backups/status', (_req, res) => {
        if (!fs.existsSync(BACKUP_DIR)) {
            return res.status(404).json({ ok: false, version: VERSION, reason: 'no-backup-dir', dir: BACKUP_DIR });
        }
        const groups = scanBackups(BACKUP_DIR);
        const plan = planPrune(groups, { keep: KEEP_BACKUPS, minAgeMs: MIN_AGE_MS });
        res.json({
            ok: true,
            version: VERSION,
            dir: BACKUP_DIR,
            keep: KEEP_BACKUPS,
            chats: plan.chats.sort((a, b) => b.delete - a.delete),
            totalBackups: [...groups.values()].reduce((sum, list) => sum + list.length, 0),
            wouldDelete: plan.toDelete.length,
            wouldDeleteFiles: plan.toDelete.map(fileSummary),
            savedMB: Number((plan.savedBytes / 1024 / 1024).toFixed(2)),
        });
    });

    // 写操作：默认 dryRun:true，只有显式 { dryRun:false } 才真删。
    router.post('/backups/prune', (req, res) => {
        const dryRun = !req.body || req.body.dryRun !== false;
        if (!fs.existsSync(BACKUP_DIR)) {
            return res.status(404).json({ ok: false, version: VERSION, reason: 'no-backup-dir', dir: BACKUP_DIR });
        }
        const groups = scanBackups(BACKUP_DIR);
        const plan = planPrune(groups, { keep: KEEP_BACKUPS, minAgeMs: MIN_AGE_MS });
        const outcome = applyPrune(plan.toDelete, { dryRun });
        console.log(`[tavern-tools] backups prune dryRun=${dryRun} would=${plan.toDelete.length} deleted=${outcome.deleted.length}`);
        res.json({
            ok: outcome.failed.length === 0,
            version: VERSION,
            dryRun,
            keep: KEEP_BACKUPS,
            wouldDelete: plan.toDelete.length,
            wouldDeleteFiles: plan.toDelete.map(fileSummary),
            savedMB: Number((plan.savedBytes / 1024 / 1024).toFixed(2)),
            deleted: outcome.deleted,
            failed: outcome.failed,
        });
    });
}
