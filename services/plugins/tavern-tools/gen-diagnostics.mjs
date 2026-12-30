/**
 * 后台生成恢复诊断账本。
 *
 * 为什么要单独一份账本：酒馆原始控制台日志里可能有聊天正文 / 提示词 / 请求头，
 * 不能拿来导出排障。这里只接受「字段白名单」里的结构化元数据，未知字段（text/mes/
 * prompt/chat/name/headers/token/API Key…）一律丢弃；任何写入失败都不影响生成主流程。
 *
 * 落盘位置：<ROOT>/generations/gen-events.jsonl（和捕获文件同目录，由 index.mjs configure）。
 * 保留策略：最近 7 天、最多约 500 条；追加为主，超出 / 乱序 / 有坏行时紧凑重写。
 */
import fs from 'node:fs';
import path from 'node:path';

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_EVENTS = 500;
const MAX_INGEST = 50;
const DEFAULT_LIMIT = 300;
const MAX_LIMIT = 1000;
const MAX_CLIENT_FUTURE_MS = 24 * 60 * 60 * 1000;
// 控制字符（含换行、垂直制表、C1 控制区）以及 Unicode 行分隔符：日志字段里一律去掉。
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g;

/** 允许写入账本的字符串字段与最大长度（多出来的截断）。 */
const STRING_FIELDS = Object.freeze({
    id: 64,
    kind: 40,
    type: 24,
    decision: 40,
    reason: 80,
    mode: 24,
    phase: 24,
    errorName: 48,
    browser: 40,
    browserVersion: 24,
    os: 40,
    osVersion: 24,
    deviceModel: 80,
    deviceModelSource: 16,
    platform: 40,
    platformVersion: 24,
    architecture: 24,
    bitness: 16,
    language: 24,
    timezone: 40,
    userAgent: 320,
    extensionVersion: 24,
});

const NUMBER_FIELDS = new Set([
    'index', 'attempt', 'httpStatus', 'elapsedMs', 'textLen', 'reasoningLen', 'delivered',
    'waitMs', 'screenW', 'screenH', 'viewportW', 'viewportH', 'dpr',
]);

const BOOLEAN_FIELDS = new Set([
    'ok', 'backendCommitted', 'hasLocal', 'complete', 'generating', 'safeRetry', 'stale',
    'mobile', 'touch', 'standalone', 'saved',
]);

let DIR = process.env.TT_GEN_DIAG_DIR || process.env.TT_GEN_DIR || '/opt/tavern-tools/generations';
let FILE = path.join(DIR, 'gen-events.jsonl');
/** 内存里按 at 升序保存，最多 MAX_EVENTS 条。 */
let events = [];
/** 账本文件里当前有多少条记录（用于决定追加还是紧凑重写）。 */
let persistedCount = 0;
/** 文件里有坏行 / 过期 / 乱序 / 超出上限：下次写入前必须整份重写。 */
let needsCompact = false;

function atMs(event) {
    return Date.parse(event?.at) || 0;
}

function cleanString(value, limit) {
    if (typeof value !== 'string') return undefined;
    return value.replace(CONTROL_RE, '').slice(0, limit);
}

function hasField(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
}

/** 只复制白名单里的字段；任何未知键（包括 text/mes/prompt/chat/headers/token）都忽略。 */
function sanitizeFields(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const key of Object.keys(raw)) {
        if (key === 'at' || key === 'source' || key === 'kind' || key === 'receivedAt') continue;
        if (hasField(STRING_FIELDS, key)) {
            const value = cleanString(raw[key], STRING_FIELDS[key]);
            if (value !== undefined) out[key] = value;
        } else if (NUMBER_FIELDS.has(key)) {
            if (typeof raw[key] === 'number' && Number.isFinite(raw[key])) out[key] = raw[key];
        } else if (BOOLEAN_FIELDS.has(key)) {
            if (typeof raw[key] === 'boolean') out[key] = raw[key];
        }
    }
    return out;
}

function clientAt(value, now) {
    if (typeof value !== 'string' || !value.trim()) return '';
    const ms = Date.parse(value);
    if (!Number.isFinite(ms) || ms <= 0 || ms > now + MAX_CLIENT_FUTURE_MS) return '';
    return new Date(ms).toISOString();
}

/**
 * @param {unknown} raw
 * @param {'server'|'client'|'stored'} mode
 * @param {number} now
 */
function sanitizeEvent(raw, mode, now) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    let source;
    if (mode === 'server') source = 'server';
    else if (mode === 'client') source = 'client';
    else source = raw.source === 'client' ? 'client' : raw.source === 'server' ? 'server' : '';
    if (!source) return null;
    const kind = cleanString(raw.kind, STRING_FIELDS.kind);
    if (!kind) return null;

    let at;
    if (mode === 'client') {
        at = clientAt(raw.at, now) || new Date(now).toISOString();
    } else if (mode === 'stored') {
        const ms = typeof raw.at === 'string' ? Date.parse(raw.at) : NaN;
        if (!Number.isFinite(ms) || ms <= 0) return null;
        at = new Date(ms).toISOString();
    } else {
        // 服务端事件的时间只认服务器时钟，忽略调用方塞进来的 at。
        at = new Date(now).toISOString();
    }

    const event = { at, source, kind, ...sanitizeFields(raw) };
    if (source === 'client') {
        let receivedAt;
        if (mode === 'stored') {
            const rms = typeof raw.receivedAt === 'string' ? Date.parse(raw.receivedAt) : NaN;
            receivedAt = Number.isFinite(rms) && rms > 0 ? new Date(rms).toISOString() : new Date(now).toISOString();
        } else {
            receivedAt = new Date(now).toISOString();
        }
        event.receivedAt = receivedAt;
    }
    return event;
}

function rewriteFile() {
    let tmp = '';
    try {
        fs.mkdirSync(DIR, { recursive: true });
        tmp = path.join(DIR, `.gen-events-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
        const text = events.length ? `${events.map((event) => JSON.stringify(event)).join('\n')}\n` : '';
        fs.writeFileSync(tmp, text, 'utf8');
        try {
            fs.renameSync(tmp, FILE);
        } catch (error) {
            try { fs.unlinkSync(tmp); } catch { /* ignore */ }
            throw error;
        }
        persistedCount = events.length;
        needsCompact = false;
    } catch {
        if (tmp) { try { fs.unlinkSync(tmp); } catch { /* 可能已被 rename */ } }
        // 写失败不能影响生成：内存里的账本照常可查，下次写入再试
        needsCompact = true;
    }
}

function pruneOld(now) {
    const cutoff = now - RETENTION_MS;
    if (events.length && atMs(events[0]) < cutoff) {
        events = events.filter((event) => atMs(event) >= cutoff);
        rewriteFile();
        return true;
    }
    return false;
}

function loadFromDisk() {
    let text;
    try {
        text = fs.readFileSync(FILE, 'utf8');
    } catch {
        return; // 还没有账本（或读不了）：从空开始
    }
    const now = Date.now();
    const lines = text.split(/\r?\n/u).filter((line) => line.trim() !== '');
    const parsed = [];
    let corrupt = 0;
    for (const line of lines) {
        let raw;
        try { raw = JSON.parse(line); } catch { corrupt += 1; continue; }
        const event = sanitizeEvent(raw, 'stored', now);
        if (!event) { corrupt += 1; continue; }
        parsed.push(event);
    }
    let outOfOrder = false;
    for (let i = 1; i < parsed.length; i += 1) {
        if (atMs(parsed[i]) < atMs(parsed[i - 1])) { outOfOrder = true; break; }
    }
    const sorted = parsed.slice().sort((a, b) => atMs(a) - atMs(b));
    const cutoff = now - RETENTION_MS;
    const fresh = sorted.filter((event) => atMs(event) >= cutoff);
    const overCap = fresh.length > MAX_EVENTS;
    events = overCap ? fresh.slice(-MAX_EVENTS) : fresh;
    persistedCount = lines.length;
    needsCompact = corrupt > 0 || outOfOrder || fresh.length !== parsed.length || overCap;
    if (needsCompact) rewriteFile();
}

/**
 * 由 index.mjs init 调用：账本目录和捕获目录相同（<ROOT>/generations）。
 * 重复调用会重新读取磁盘；读取/解析失败一律吞掉，不影响启动。
 */
export function configure(dir) {
    try {
        if (typeof dir === 'string' && dir) {
            DIR = dir;
            FILE = path.join(DIR, 'gen-events.jsonl');
        }
        events = [];
        persistedCount = 0;
        needsCompact = false;
        loadFromDisk();
    } catch {
        events = [];
        persistedCount = 0;
    }
}

function addEvents(incoming, now) {
    if (!incoming.length) return 0;
    const previousLastAt = events.length ? atMs(events[events.length - 1]) : -Infinity;
    let appendedInOrder = true;
    let prevAt = previousLastAt;
    for (const event of incoming) {
        const ms = atMs(event);
        if (ms < prevAt) { appendedInOrder = false; break; }
        prevAt = ms;
    }

    const cutoff = now - RETENTION_MS;
    const hadOld = events.some((event) => atMs(event) < cutoff)
        || incoming.some((event) => atMs(event) < cutoff);
    for (const event of incoming) events.push(event);
    events.sort((a, b) => atMs(a) - atMs(b));
    if (events.some((event) => atMs(event) < cutoff)) {
        events = events.filter((event) => atMs(event) >= cutoff);
    }
    let capped = false;
    if (events.length > MAX_EVENTS) {
        events = events.slice(-MAX_EVENTS);
        capped = true;
    }

    const kept = new Set(events);
    const accepted = incoming.filter((event) => kept.has(event)).length;
    const pruneChanged = hadOld || capped;
    const canAppend = !needsCompact && !pruneChanged && appendedInOrder
        && persistedCount > 0
        && persistedCount + incoming.length <= MAX_EVENTS
        && fs.existsSync(FILE);
    if (canAppend) {
        try {
            fs.appendFileSync(FILE, `${incoming.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
            persistedCount += incoming.length;
            return accepted;
        } catch {
            // 追加失败就整份重写（下一次也能恢复）
        }
    }
    rewriteFile();
    return accepted;
}

/** 记录一条服务端事件（source 固定 server，at 固定服务器当前时间）。返回是否成功收下。 */
export function record(event) {
    try {
        const now = Date.now();
        const clean = sanitizeEvent(event, 'server', now);
        if (!clean) return false;
        return addEvents([clean], now) > 0;
    } catch {
        return false;
    }
}

/** 记录客户端上报事件（数组最多 50 条，也容忍单个事件对象）。返回 accepted 条数。 */
export function ingest(input) {
    try {
        let list;
        if (Array.isArray(input)) list = input.slice(0, MAX_INGEST);
        else if (input && typeof input === 'object') list = [input];
        else return 0;
        if (!list.length) return 0;
        const now = Date.now();
        const incoming = [];
        for (const raw of list) {
            const clean = sanitizeEvent(raw, 'client', now);
            if (clean) incoming.push(clean);
        }
        if (!incoming.length) return 0;
        return addEvents(incoming, now);
    } catch {
        return 0;
    }
}

/**
 * 读取最近事件（按时间正序）。limit 默认 300、最大 1000。
 * @param {{limit?:number}|number} [options]
 */
export function list(options = {}) {
    try {
        const rawLimit = typeof options === 'number' ? options : options?.limit;
        const num = Number(rawLimit);
        const limit = Number.isFinite(num) && num > 0
            ? Math.min(MAX_LIMIT, Math.floor(num))
            : DEFAULT_LIMIT;
        pruneOld(Date.now());
        return events.slice(-limit).map((event) => ({ ...event }));
    } catch {
        return [];
    }
}

/**
 * 诊断接口里的捕获摘要：只保留恢复排障需要的元数据，绝不带 text / reasoning /
 * meta / chat / name / 头像。返回键固定，方便调用方审计。
 */
export function captureSummary(item) {
    if (!item || typeof item !== 'object') return null;
    const meta = item.meta && typeof item.meta === 'object' && !Array.isArray(item.meta) ? item.meta : {};
    const numberOr = (value, fallback) => {
        const num = Number(value);
        return Number.isFinite(num) ? num : fallback;
    };
    return {
        id: cleanString(String(item.id ?? ''), STRING_FIELDS.id) || '',
        status: cleanString(String(item.status ?? ''), 24) || '',
        type: cleanString(String(item.type ?? ''), STRING_FIELDS.type) || '',
        startedAt: numberOr(item.startedAt, 0),
        finishedAt: numberOr(item.finishedAt, 0),
        backendCommitted: item.backendCommitted === true,
        committedAt: numberOr(item.committedAt, 0),
        committedIndex: Number.isInteger(Number(item.committedIndex)) ? Number(item.committedIndex) : -1,
        persisted: item.persisted === true,
        textLength: String(item.text ?? '').length,
        reasoningLength: String(item.reasoning ?? '').length,
        metaType: cleanString(String(meta.type ?? ''), STRING_FIELDS.type) || '',
        index: Number.isInteger(Number(meta.index)) ? Number(meta.index) : -1,
    };
}
