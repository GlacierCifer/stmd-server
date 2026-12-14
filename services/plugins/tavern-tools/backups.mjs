/**
 * 聊天备份清理器。
 *
 * 酒馆自己的策略（`src/util.js:removeOldBackups`）是「每个聊天按 mtime 留最新 N 份」，
 * 不看内容。于是同一长度的备份会互相挤占名额：实测 5 份里只有 3 种长度、2 份是重复。
 *
 * 这里按「每个聊天最多保留 K 份、且尽量不重复」：
 *   1. 永远保留最新一份（哪怕与上一份完全一样）；
 *   2. 从新到旧看，`条数 + 文件大小` 没见过的保留（最多 K 份），完全一致的删；
 *   3. 只处理 chat_<key>_<时间戳>.jsonl，其它文件不碰；
 *   4. 只删 30 秒前写入的，避开酒馆正在写盘的瞬间。
 *
 * 之所以要先把酒馆的 numberOfBackups 调大（安装脚本会调成 20）：
 * 如果酒馆自己也只留 5 份，清理器就没有"原料"可挑，凑不出 5 个不同长度。
 */
import fs from 'node:fs';
import path from 'node:path';
import * as safeFs from './safeFs.mjs';

const NAME_RE = /^chat_(.+)_(\d{8}-\d{6})\.jsonl$/;

/**
 * 文件里有多少条消息：jsonl 第一行是元数据，所以是行数 - 1。
 *
 * 分块数换行符，不把整份文件读成字符串再 split：长 RP 聊天一份几十 MB，
 * 乘上 numberOfBackups（默认 20）就是几百 MB，而且这里是同步读，会把整个事件循环卡住
 * （同一进程里正在转发的生成 SSE 也会跟着停）。
 */
export function countMessages(filePath) {
    try {
        const fd = fs.openSync(filePath, 'r');
        try {
            const buf = Buffer.alloc(256 * 1024);
            let newlines = 0;
            let bytes = 0;
            let lastByte = 0;
            for (;;) {
                const read = fs.readSync(fd, buf, 0, buf.length, null);
                if (!read) break;
                bytes += read;
                for (let i = 0; i < read; i += 1) if (buf[i] === 10) newlines += 1;
                lastByte = buf[read - 1];
            }
            if (!bytes) return 0;
            // 最后一行没有换行符时也要算一行
            const lines = lastByte === 10 ? newlines : newlines + 1;
            return Math.max(0, lines - 1);
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        return -1;
    }
}

/** 扫出某个用户备份目录里所有聊天备份，按聊天 key 分组。 */
export function scanBackups(backupDir) {
    const groups = new Map();
    let names = [];
    try {
        names = fs.readdirSync(backupDir);
    } catch {
        return groups;
    }
    for (const name of names) {
        const match = NAME_RE.exec(name);
        if (!match) continue;
        const full = path.join(backupDir, name);
        let stat;
        try {
            stat = fs.statSync(full);
        } catch {
            continue;
        }
        if (!stat.isFile()) continue;
        const entry = {
            name,
            key: match[1],
            path: full,
            mtime: stat.mtimeMs,
            size: stat.size,
            messages: countMessages(full),
        };
        if (!groups.has(entry.key)) groups.set(entry.key, []);
        groups.get(entry.key).push(entry);
    }
    for (const list of groups.values()) list.sort((a, b) => b.mtime - a.mtime);
    return groups;
}

/**
 * 算出「该删哪些」。
 * @param {Map<string, Array>} groups scanBackups 的结果
 * @param {{ keep?: number, minAgeMs?: number, now?: number }} options
 */
export function planPrune(groups, { keep = 5, minAgeMs = 30_000, now = Date.now() } = {}) {
    const chats = [];
    const toDelete = [];
    for (const [key, files] of groups) {
        const kept = [];
        const seen = new Set();
        // 判重键 = 消息条数 + 文件大小。
        // 只看条数会误删：改一个字 / 重生成一条 / 换个 swipe 都不改变条数，
        // 但那两份备份的内容完全不同 —— 被删掉的恰好是「改之前」唯一的那份。
        const identity = (file) => `${file.messages}:${file.size}`;
        for (let i = 0; i < files.length; i += 1) {
            const file = files[i];
            const newest = i === 0;
            const fresh = now - file.mtime < minAgeMs;
            if (newest || fresh) {
                kept.push(file);
                if (file.messages >= 0) seen.add(identity(file));
                continue;
            }
            // 数不出消息数（读失败/权限/刚好被酒馆删掉）：不能当成「同长度的重复份」永久删，
            // 这是用户仅剩的一份，宁可超保留数也留着
            if (file.messages < 0) {
                kept.push(file);
                continue;
            }
            if (seen.has(identity(file))) {
                toDelete.push(file);
                continue;
            }
            if (kept.length < keep) {
                kept.push(file);
                seen.add(identity(file));
                continue;
            }
            toDelete.push(file);
        }
        chats.push({
            key,
            total: files.length,
            kept: kept.length,
            keptMessages: kept.map((f) => f.messages).sort((a, b) => a - b),
            delete: files.length - kept.length,
        });
    }
    const savedBytes = toDelete.reduce((sum, file) => sum + file.size, 0);
    return { chats, toDelete, savedBytes };
}

/** 真删（调用方负责先给用户看 plan）。 */
export function applyPrune(toDelete, { dryRun = true } = {}) {
    const deleted = [];
    const failed = [];
    if (dryRun) return { deleted, failed, dryRun };
    for (const file of toDelete) {
        try {
            // 这一步的目的就是腾空间：永久删（回收站只会把占用留在原地）
            safeFs.removeFileSync(file.path, { permanent: true, label: 'prune-backups' });
            deleted.push(file.name);
        } catch (error) {
            failed.push({ name: file.name, reason: String(error?.message || error) });
        }
    }
    return { deleted, failed, dryRun };
}
