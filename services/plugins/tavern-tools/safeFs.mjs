/**
 * 统一的文件写入层：原子写 / 先备份 / 回读校验 / 同文件串行 / dry-run / 删除进回收站。
 *
 * 为什么需要它：
 * - **物化模式要直接改酒馆源码**，写坏一次就是整站起不来。tmp+rename 只防「写一半」，
 *   还得有备份 + 回读校验，才能保证「写完的字节就是我想写的字节」，写完立刻能回滚。
 * - 同一个文件可能有多个入口在写（物化、面板、命令），异步写必须按文件串行；
 *   同步写本身不会被别的同步写插队（Node 单线程），所以 `writeFileSync` 不需要队列。
 * - 删除（清垃圾、清备份）是不可逆操作：对人删的文件先丢回收站，手滑还能捞回来；
 *   给机器腾空间的操作（清旧备份）才用永久删。
 *
 * 目录约定（都在 ROOT 下）：
 *   ROOT/backup/safe-fs/<时间戳>/<相对路径>   覆盖前的原文件
 *   ROOT/trash/<时间戳>/<文件名>             回收站（`pruneTrash` 按天数清理）
 *
 * 用法：
 *   import * as safeFs from './safeFs.mjs';
 *   safeFs.configure({ root: ROOT });
 *   safeFs.writeFileSync(file, text, { label: 'materialize:src/util.js' });
 *   await safeFs.writeFile(file, buf, { backup: false });
 *   safeFs.removeFileSync(junk, { label: 'junk' });      // 进回收站
 *   safeFs.removeFileSync(oldBackup, { permanent: true }); // 腾空间
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

let ROOT = process.env.TT_ROOT || '/opt/tavern-tools';
let dryRun = false;
let trashTtlDays = Number(process.env.TT_TRASH_TTL_DAYS || 7);

/** 异步写的按文件排队（key = 绝对路径）。 */
const queues = new Map();
let tmpSeq = 0;

export function configure({ root, dryRun: dry = false, trashTtlDays: ttl } = {}) {
    if (root) ROOT = root;
    dryRun = Boolean(dry);
    if (ttl) trashTtlDays = Number(ttl);
}

export function isDryRun() {
    return dryRun;
}

export function sha1(data) {
    return createHash('sha1').update(data).digest('hex');
}

function stamp() {
    return new Date().toISOString().replace(/[:.]/g, '-');
}

function asBuffer(data, encoding) {
    return Buffer.isBuffer(data) ? data : Buffer.from(String(data), encoding);
}

function backupOf(file) {
    const dir = path.join(ROOT, 'backup', 'safe-fs', stamp());
    const rel = file.startsWith(ROOT + path.sep) ? path.relative(ROOT, file) : path.basename(file);
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    return dest;
}

function trashOf(file) {
    const dir = path.join(ROOT, 'trash', stamp());
    fs.mkdirSync(dir, { recursive: true });
    let dest = path.join(dir, path.basename(file));
    for (let i = 1; fs.existsSync(dest); i += 1) dest = path.join(dir, `${path.basename(file)}.${i}`);
    return dest;
}

/** 一次完整的「备份 → 临时文件 → 回读校验 → rename」。同步版。 */
function writeNow(file, buf, { backup = true, label = '' } = {}) {
    const digest = sha1(buf);
    const exists = fs.existsSync(file);
    if (exists) {
        try {
            // 内容一模一样就不写：省 IO，也不制造假备份
            if (sha1(fs.readFileSync(file)) === digest) return { file, skipped: true, sha1: digest, label };
        } catch { /* 读不出来就照常覆盖 */ }
    }
    if (dryRun) return { file, dryRun: true, bytes: buf.length, sha1: digest, label, wouldBackup: exists && backup };

    fs.mkdirSync(path.dirname(file), { recursive: true });
    let backupFile = null;
    if (backup && exists) {
        backupFile = backupOf(file);
        fs.copyFileSync(file, backupFile);
    }
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.safe-${process.pid}-${(tmpSeq += 1)}`);
    fs.writeFileSync(tmp, buf);
    try {
        // 回读校验：写完的字节必须等于想写的字节，否则宁可不落盘
        const got = sha1(fs.readFileSync(tmp));
        if (got !== digest) throw new Error(`回读校验失败（${got} != ${digest}）：${file}`);
        fs.renameSync(tmp, file);
    } catch (error) {
        // 失败（磁盘满 / 只读 / 被占用）绝不能把临时文件留在源码树里
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        throw error;
    }
    return { file, bytes: buf.length, sha1: digest, backup: backupFile, label };
}

/** 原子写（同步）。批量小文件首选它：不会被别的写插队，也不占事件循环的等待。 */
export function writeFileSync(file, data, { backup = true, encoding = 'utf8', label = '' } = {}) {
    return writeNow(file, asBuffer(data, encoding), { backup, label });
}

/** 原子写（异步，按文件排队）。大文件 / 需要和其它异步写互斥时用它。 */
export function writeFile(file, data, { backup = true, encoding = 'utf8', label = '' } = {}) {
    const key = path.resolve(file);
    const prev = queues.get(key) || Promise.resolve();
    const next = prev.then(() => writeNow(file, asBuffer(data, encoding), { backup, label }));
    const tail = next.then(() => {}, () => {});
    queues.set(key, tail);
    tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
    return next;
}

export function writeJsonSync(file, value, { indent = 0, ...opts } = {}) {
    return writeFileSync(file, JSON.stringify(value, null, indent), opts);
}

export function writeJson(file, value, { indent = 0, ...opts } = {}) {
    return writeFile(file, JSON.stringify(value, null, indent), opts);
}

export function readJson(file, fallback = null) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return fallback;
    }
}

/** 追加（同步）：日志类只增不改的文件用它；写完核对尺寸，防止"以为写了"。 */
export function appendFileSync(file, text, { encoding = 'utf8', label = '' } = {}) {
    const chunk = asBuffer(text, encoding);
    if (dryRun) return { file, dryRun: true, bytes: chunk.length, label };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const before = fs.existsSync(file) ? fs.statSync(file).size : 0;
    fs.appendFileSync(file, chunk);
    const after = fs.statSync(file).size;
    if (after !== before + chunk.length) throw new Error(`追加校验失败：${file}`);
    return { file, bytes: chunk.length, label };
}

function removeNow(file, { permanent = false, label = '' } = {}) {
    if (!fs.existsSync(file)) return { file, missing: true, label };
    if (dryRun) return { file, dryRun: true, label };
    if (permanent) {
        fs.unlinkSync(file);
        return { file, deleted: true, label };
    }
    const dest = trashOf(file);
    fs.renameSync(file, dest);
    return { file, trashed: dest, label };
}

/** 删文件（同步）：默认进回收站；`permanent: true` 才是真删（腾空间时用）。 */
export function removeFileSync(file, opts = {}) {
    return removeNow(file, opts);
}

/** 删文件（异步，按文件排队）。 */
export function removeFile(file, opts = {}) {
    const key = path.resolve(file);
    const prev = queues.get(key) || Promise.resolve();
    const next = prev.then(() => removeNow(file, opts));
    const tail = next.then(() => {}, () => {});
    queues.set(key, tail);
    tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
    return next;
}

/** 清理过期的回收站目录（默认 7 天），启动时调一次。 */
export function pruneTrash() {
    const dir = path.join(ROOT, 'trash');
    const cutoff = Date.now() - trashTtlDays * 24 * 60 * 60 * 1000;
    let removed = 0;
    try {
        for (const entry of fs.readdirSync(dir)) {
            const full = path.join(dir, entry);
            try {
                if (fs.statSync(full).mtimeMs < cutoff) {
                    fs.rmSync(full, { recursive: true, force: true });
                    removed += 1;
                }
            } catch { /* 单个删失败不影响其它 */ }
        }
    } catch { /* 没有回收站目录 */ }
    return { removed };
}
