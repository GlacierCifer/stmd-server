/**
 * 聊天备份清理器。
 *
 * 酒馆自己的策略（`src/util.js:removeOldBackups`）是「每个聊天按 mtime 留最新 N 份」，
 * 不看内容。于是同一长度的备份会互相挤占名额：实测 5 份里只有 3 种长度、2 份是重复。
 *
 * 这里按「每个聊天最多保留 K 份、且尽量是不同长度的」：
 *   1. 永远保留最新一份（哪怕长度与上一份相同）；
 *   2. 从新到旧看，长度没见过的保留（最多 K 个长度），见过的删；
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

/** 文件里有多少条消息：jsonl 第一行是元数据，所以是行数 - 1。 */
export function countMessages(filePath) {
    try {
        const text = fs.readFileSync(filePath, 'utf8');
        if (!text) return 0;
        const lines = text.split('\n').filter((line) => line.trim().length > 0);
        return Math.max(0, lines.length - 1);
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
        for (let i = 0; i < files.length; i += 1) {
            const file = files[i];
            const newest = i === 0;
            const fresh = now - file.mtime < minAgeMs;
            if (newest || fresh) {
                kept.push(file);
                if (file.messages >= 0) seen.add(file.messages);
                continue;
            }
            if (seen.has(file.messages)) {
                toDelete.push(file);
                continue;
            }
            if (kept.length < keep) {
                kept.push(file);
                seen.add(file.messages);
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

