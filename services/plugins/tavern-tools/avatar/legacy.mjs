/**
 * 旧版 tavern-avatar 是独立的酒馆服务器插件（<ST>/plugins/tavern-avatar）。
 * 0.8.70 起代码并入 tavern-tools；升级时不能直接删，先把旧目录整份移到 ROOT/backup 保留。
 * 派生图、public/avatar-display 链接和 index.html 注入块都保留，由新模块接续使用/改写。
 */
import fs from 'node:fs';
import path from 'node:path';

export function legacyAvatarDir(stRoot) {
    return path.join(stRoot, 'plugins', 'tavern-avatar');
}

export function preserveLegacyAvatar(stRoot, root, { dryRun = false } = {}) {
    const oldDir = legacyAvatarDir(stRoot);
    if (!fs.existsSync(oldDir)) return { found: false, oldDir };
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const movedTo = path.join(root, 'backup', 'legacy-tavern-avatar', stamp);
    if (dryRun) return { found: true, oldDir, movedTo, dryRun: true };
    fs.mkdirSync(path.dirname(movedTo), { recursive: true });
    try {
        fs.renameSync(oldDir, movedTo);
    } catch (error) {
        if (error?.code !== 'EXDEV') throw error;
        // Windows 上旧插件在酒馆盘、ROOT 在用户目录，可能跨卷。先复制完整备份，再移除旧插件。
        fs.cpSync(oldDir, movedTo, { recursive: true, force: true });
        fs.rmSync(oldDir, { recursive: true, force: true });
    }
    return { found: true, oldDir, movedTo };
}
