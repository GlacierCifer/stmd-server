/**
 * 受信的官方原版存档。
 *
 * 这里只回答一件事：“某个确切酒馆版本里，这个目标文件的官方原版是什么？”
 * 它不判断当前磁盘上的文件能不能改——那是 materialize.mjs 的归属对账职责。
 *
 * 存档结构（仓库里由 tools/build-originals.mjs 生成）：
 *   upstream/index.json
 *   upstream/files/<version>.json.gz
 *
 * 每个版本包存目标文件的完整文本和 SHA1；index.json 固定它的 SHA-256 和来源提交。
 * 恢复时先校验整包，再校验单文件，绝不把“文件名带版本号”当作可信。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');

export const ORIGINALS_DIR_NAME = 'upstream';

function sha256(data) {
    return createHash('sha256').update(data).digest('hex');
}

function sha1(text) {
    return createHash('sha1').update(text, 'utf8').digest('hex');
}

/** 只读 JSON；读不到/坏掉都当“没有可用索引”，由调用方降级。 */
function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return null;
    }
}

function validVersionRecord(record) {
    if (!record || typeof record !== 'object') return false;
    if (typeof record.archive !== 'string' || !record.archive || path.isAbsolute(record.archive)) return false;
    if (path.normalize(record.archive).split(path.sep).includes('..')) return false;
    if (!/^[0-9a-f]{64}$/i.test(String(record.archiveSha256 || ''))) return false;
    if (!record.files || typeof record.files !== 'object') return false;
    for (const item of Object.values(record.files)) {
        if (!item || !/^[0-9a-f]{40}$/i.test(String(item.sha1 || '')) || !Number.isInteger(item.size) || item.size < 0) return false;
    }
    return true;
}

/**
 * 找原版存档目录。优先级：显式参数 / 环境变量 / 安装根 / 源码仓库。
 * 安装器会把 upstream/ 一起复制到 ROOT；直接运行仓库测试时从源码仓库读。
 */
export function resolveOriginalsDir(ROOT = '', explicit = '') {
    const candidates = [
        explicit,
        process.env.TT_UPSTREAM_DIR || '',
        ROOT ? path.join(ROOT, ORIGINALS_DIR_NAME) : '',
        path.join(REPO, ORIGINALS_DIR_NAME),
    ].filter(Boolean);
    for (const dir of candidates) {
        if (fs.existsSync(path.join(dir, 'index.json'))) return path.resolve(dir);
    }
    return '';
}

/** 读索引并做结构校验；坏文件不会抛到调用方。 */
export function loadIndex(ROOT = '', explicit = '') {
    const dir = resolveOriginalsDir(ROOT, explicit);
    if (!dir) return { ok: false, reason: 'originals-not-installed', dir: '' };
    const index = readJson(path.join(dir, 'index.json'));
    if (!index || index.schema !== 1 || !index.versions || typeof index.versions !== 'object'
        || !Object.values(index.versions).every(validVersionRecord)) {
        return { ok: false, reason: 'originals-index-invalid', dir };
    }
    return { ok: true, dir, index };
}

/** 取某个版本的索引项。版本是精确字符串，不做区间匹配。 */
export function versionRecord(ROOT, version, explicit = '') {
    const loaded = loadIndex(ROOT, explicit);
    if (!loaded.ok) return loaded;
    const record = loaded.index.versions?.[version];
    if (!record || typeof record !== 'object') {
        return { ok: false, reason: 'originals-version-not-archived', dir: loaded.dir, index: loaded.index };
    }
    return { ok: true, dir: loaded.dir, index: loaded.index, record };
}

/**
 * 解一个版本的存档并逐项校验。
 *
 * 返回 { ok, version, commit, tag, files: { target: { text, sha1, size } }, absent }。
 * `absent` 是这个版本官方本来就没有的目标文件，不等于“存档坏了”。
 */
export function loadVersion(ROOT, version, explicit = '') {
    const found = versionRecord(ROOT, version, explicit);
    if (!found.ok) return found;
    const { dir, record } = found;
    // 上面已经校验 archive 是相对路径且不含 ..；这里再用 resolve + 前缀确认没有逃出归档目录。
    const archiveFile = path.resolve(dir, record.archive);
    if (!archiveFile.startsWith(path.resolve(dir) + path.sep)) {
        return { ok: false, reason: 'originals-archive-path-invalid', version, dir };
    }
    let compressed;
    try {
        compressed = fs.readFileSync(archiveFile);
    } catch {
        return { ok: false, reason: 'originals-archive-missing', version, dir };
    }
    if (sha256(compressed) !== record.archiveSha256) {
        return { ok: false, reason: 'originals-archive-sha256-mismatch', version, dir };
    }
    let archive;
    try {
        archive = JSON.parse(zlib.gunzipSync(compressed).toString('utf8'));
    } catch {
        return { ok: false, reason: 'originals-archive-corrupt', version, dir };
    }
    if (!archive || archive.format !== 1 || archive.version !== version || !archive.files || typeof archive.files !== 'object') {
        return { ok: false, reason: 'originals-archive-invalid', version, dir };
    }
    if (record.commit && archive.commit && record.commit !== archive.commit) {
        return { ok: false, reason: 'originals-commit-mismatch', version, dir };
    }
    const files = {};
    const expectedTargets = Object.keys(record.files);
    if (Object.keys(archive.files).length !== expectedTargets.length) {
        return { ok: false, reason: 'originals-file-set-mismatch', version, dir };
    }
    for (const target of expectedTargets) {
        const item = archive.files[target];
        if (!item || typeof item.text !== 'string') {
            return { ok: false, reason: 'originals-file-invalid', version, target, dir };
        }
        const actual = sha1(item.text);
        // 只信任索引（由发布仓库控制）里的期望值；不能拿归档内容自带的 sha1 自证。
        const expected = record.files[target];
        if (actual !== expected.sha1 || Buffer.byteLength(item.text, 'utf8') !== expected.size) {
            return { ok: false, reason: 'originals-file-sha1-mismatch', version, target, dir };
        }
        files[target] = { text: item.text, sha1: actual, size: Buffer.byteLength(item.text, 'utf8') };
    }
    return {
        ok: true,
        version,
        tag: record.tag || archive.tag || '',
        commit: record.commit || archive.commit || '',
        files,
        absent: Array.isArray(record.absent) ? record.absent : [],
        dir,
    };
}

/** 只取一个官方原版文件；不存在、版本未归档、存档损坏都各有原因。 */
export function officialFile(ROOT, version, target, explicit = '') {
    const loaded = loadVersion(ROOT, version, explicit);
    if (!loaded.ok) return loaded;
    const file = loaded.files[target];
    if (!file) return { ok: false, reason: 'originals-file-not-in-version', version, target, dir: loaded.dir };
    return { ok: true, version, target, text: file.text, sha1: file.sha1, commit: loaded.commit, dir: loaded.dir };
}

export function sha1Text(text) {
    return sha1(text);
}
