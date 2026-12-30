/**
 * 生成捕获：流式/非流式生成时，在服务端同时存一份文本。
 *
 * 前端被切到后台时，iOS/Android 会冻结页面并拆掉连接，酒馆本身不保存生成中的内容；
 * 这里在代理层把增量解析出来，前端回来时按 id 取回，避免「后台跑完了、回来是空的」。
 *
 * 只认 OpenAI 风格的 SSE（`data: {"choices":[{"delta":{"content":"..."}}]}`）
 * 和纯文本流；解析不出来的就只记原始字节数，不影响正常转发。
 *
 * 捕获只是「服务端缓存」：**不写聊天文件**。聊天文件仍由酒馆（浏览器）唯一写入；
 * 任何设备回到这个聊天时，前端按捕获里的生成类型和锚点（锚定的是哪一轮/哪条消息），
 * 用酒馆自己的收尾流程（cleanUpMessage → saveReply → 事件 → 保存）写回。
 *
 * 这对应聊天软件里成熟的「服务端权威 + 客户端游标补齐」：生成任务在服务端跑完、
 * 结果留在服务端（7 天，`TT_GEN_TTL_MS` 可改），客户端回来按 id 取回并从断点继续读。
 * `chat -> 最近几条捕获 id` 的索引要落盘，否则服务重启后前端按聊天查不到。
 */
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import * as safeFs from './safeFs.mjs';

let DIR = process.env.TT_GEN_DIR || '/opt/tavern-tools/generations';
let TTL_MS = Number(process.env.TT_GEN_TTL_MS || 7 * 24 * 60 * 60 * 1000);
const MAX_ENTRIES = 50;

/**
 * 捕获 id 的白名单：它直接拼进文件名（`${id}.json`），而 id 来自请求头 / query。
 * 不校验的话 `../../../../root/.../secrets` 能读、能写、还能被永久删——这是真实可利用的路径穿越。
 * 前端用的是 crypto.randomUUID()（含 `-`），所以只放行字母数字、下划线和短横线。
 */
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidId(id) {
    return ID_RE.test(String(id || ''));
}

/**
 * 代理转发失败后的重发判定（纯函数；代理路由与单测共用）。
 *
 * 为什么不能「失败就重试」：生成请求一旦到达酒馆、模型开始跑，重发就是再生成一次、再扣一次费。
 * 所以只有确认 HTTP 请求还没发出去时才允许回退/重试：
 * - requestMayHaveReached：TCP 已连上（HTTPS 为 TLS 握手完成），请求随时可能已写出；
 * - responseStarted：已经收到上游响应；
 * - timedOut：超时；即使还没连上也不重试（上游可能只是慢，重发会和原请求叠加）。
 *
 * @param {{secure?:boolean, requestMayHaveReached?:boolean, responseStarted?:boolean, timedOut?:boolean}} [state]
 * @returns {{fallbackToHttp:boolean, safeRetry:boolean}}
 */
export function decideProxyFailure(state = {}) {
    const timedOut = state.timedOut === true;
    const untouched = state.requestMayHaveReached !== true && state.responseStarted !== true;
    return {
        // 只有 https 首跳失败且请求未发出时，才退回本机 http（酒馆可能没开 ssl）
        fallbackToHttp: state.secure === true && !timedOut && untouched,
        // 只有确认请求没到达酒馆才允许前端直连一次；其他代理错误一律不给这个许可
        safeRetry: !timedOut && untouched,
    };
}

/** id → 捕获文件路径；不合法或越界一律返回 ''（调用方按「没有文件」处理）。 */
function fileOf(id) {
    if (!isValidId(id)) return '';
    const full = path.join(DIR, `${id}.json`);
    return full.startsWith(DIR + path.sep) ? full : '';
}

/** @type {Map<string, {id:string,type:string,text:string,bytes:number,status:string,startedAt:number,finishedAt:number}>} */
const captures = new Map();

/** chatId -> [{ id, at }]：每聊天保留最近几条，最新在最后。只留最新会让「还没恢复的上一轮」在下一轮开始时被删掉。 */
const latestByChat = new Map();
const MAX_PER_CHAT = 8;
/** id -> { client, expiresAt }：同一捕获同一时刻只允许一个客户端写回（租约到期可被别的设备接手）。 */
const claims = new Map();

// 原始 SSE 字节（仅内存，供「页面还活着但断流」时把酒馆自己的流式解析续上）。
// 不落盘：酒馆重启后进行中的生成本来就断了；已结束的结果用解析后的 text/reasoning 写回即可。
const RAW_CAP_BYTES = Math.max(64 * 1024, Number(process.env.TT_GEN_RAW_CAP || 2 * 1024 * 1024));
const RAW_TOTAL_CAP = Math.max(RAW_CAP_BYTES, Number(process.env.TT_GEN_RAW_TOTAL_CAP || 32 * 1024 * 1024));
const RAW_KEEP_AFTER_FINISH_MS = Math.max(10000, Number(process.env.TT_GEN_RAW_KEEP_MS || 10 * 60 * 1000));
/** id -> { enabled, chunks: Buffer[], bytes, timer } */
const raws = new Map();
let rawTotal = 0;
const RAW_MODES = new Set(['normal', 'regenerate', 'swipe', 'continue']);

function rawRecord(id) {
    let raw = raws.get(id);
    if (!raw) {
        raw = { enabled: false, chunks: [], bytes: 0, timer: 0 };
        raws.set(id, raw);
    }
    return raw;
}

function dropRaw(id) {
    const raw = raws.get(id);
    if (!raw) return;
    rawTotal -= raw.bytes;
    if (raw.timer) clearTimeout(raw.timer);
    raws.delete(id);
}

function evictFinishedRaw(needBytes) {
    if (rawTotal + needBytes <= RAW_TOTAL_CAP) return true;
    const finished = [...raws.entries()]
        .filter(([id]) => Boolean(captures.get(id)?.finishedAt))
        .sort((a, b) => (captures.get(a[0])?.finishedAt || 0) - (captures.get(b[0])?.finishedAt || 0));
    for (const [id] of finished) {
        dropRaw(id);
        if (rawTotal + needBytes <= RAW_TOTAL_CAP) return true;
    }
    return rawTotal + needBytes <= RAW_TOTAL_CAP;
}

function appendRaw(id, chunk) {
    if (!chunk || !chunk.length) return;
    const raw = raws.get(id);
    if (!raw || !raw.enabled) return;
    if (raw.bytes + chunk.length > RAW_CAP_BYTES) {
        dropRaw(id); // 超大流不缓存原始字节：退回「等结束用解析文本写回」，不拖垮内存
        return;
    }
    if (!evictFinishedRaw(chunk.length)) {
        dropRaw(id);
        return;
    }
    raw.chunks.push(chunk);
    raw.bytes += chunk.length;
    rawTotal += chunk.length;
}

/** 原始字节缓存状态（重连续流前检查）。 */
export function rawInfo(id) {
    const raw = raws.get(id);
    if (!raw) return { available: false, bytes: 0 };
    return { available: true, bytes: raw.bytes };
}

/** 取 offset 起的原始字节（追加式游标；offset 越界/没缓存返回 null）。 */
export function readRawFrom(id, offset = 0) {
    const raw = raws.get(id);
    if (!raw) return null;
    const start = Math.max(0, Math.floor(Number(offset) || 0));
    if (start > raw.bytes) return null;
    if (start === raw.bytes) return Buffer.alloc(0);
    const parts = [];
    let remain = start;
    for (const chunk of raw.chunks) {
        if (remain >= chunk.length) {
            remain -= chunk.length;
            continue;
        }
        parts.push(remain > 0 ? chunk.subarray(remain) : chunk);
        remain = 0;
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts);
}

let indexLoaded = false;

function ensureDir() {
    fs.mkdirSync(DIR, { recursive: true });
}

function indexPath() {
    return path.join(DIR, 'index.json');
}

/** 索引落盘：原子写 + 回读校验。它是派生数据，不备份（重建一下就有）。 */
function saveIndex() {
    try {
        ensureDir();
        const data = {};
        for (const [chat, items] of latestByChat) data[chat] = items;
        safeFs.writeFileSync(indexPath(), JSON.stringify(data), { backup: false, label: 'capture-index' });
    } catch { /* 索引写失败不影响主流程：最坏是重启后查不到 */ }
}

function loadIndex() {
    if (indexLoaded) return;
    indexLoaded = true;
    try {
        const raw = JSON.parse(fs.readFileSync(indexPath(), 'utf8'));
        const cutoff = Date.now() - TTL_MS;
        for (const [chat, value] of Object.entries(raw) || {}) {
            const list = Array.isArray(value) ? value : [value];
            const kept = [];
            for (const item of list) {
                const id = typeof item === 'string' ? item : item?.id;
                const at = Number(typeof item === 'object' ? item?.at : 0) || 0;
                if (id && at > cutoff) kept.push({ id, at });
            }
            if (kept.length) latestByChat.set(chat, kept);
        }
    } catch { /* 没有索引就从空开始 */ }
}

function prune() {
    const cutoff = Date.now() - TTL_MS;
    for (const [id, item] of captures) {
        if (item.finishedAt && item.finishedAt < cutoff) {
            captures.delete(id);
            dropRaw(id);
        }
    }
    for (const id of [...raws.keys()]) {
        if (!captures.has(id)) dropRaw(id);
    }
    for (const [id, claim] of claims) {
        if (!captures.has(id) || claim.expiresAt <= Date.now()) claims.delete(id);
    }
    for (const [chat, items] of latestByChat) {
        const kept = items.filter((item) => item.at && item.at >= cutoff);
        if (kept.length) latestByChat.set(chat, kept);
        else latestByChat.delete(chat);
    }
    // 超过保留期的捕获文件一起清掉：目录里会越攒越多
    try {
        for (const file of fs.readdirSync(DIR)) {
            if (!file.endsWith('.json') || file === 'index.json') continue;
            const full = path.join(DIR, file);
            try {
                if (fs.statSync(full).mtimeMs < cutoff) {
                    // 捕获是派生数据、过期就没用：直接删（进回收站只会白占空间）
                    safeFs.removeFileSync(full, { permanent: true, label: 'capture-prune' });
                }
            } catch { /* 单个文件删失败不影响其它 */ }
        }
    } catch { /* 目录不存在就算了 */ }
}

/** 由插件在 init 时按真实安装目录覆盖（--root 装到别处时不再写死 /opt）。 */
export function configure(dir) {
    if (dir) DIR = dir;
    indexLoaded = false;
    loadIndex();
    prune();
}

/**
 * 创建一个捕获器。
 * @param {string} id 客户端生成的 id（x-tt-gen-id）
 * @param {'chat'|'text'} type SSE 解析类型
 */
export function createCapture(id, type = 'text') {
    if (!isValidId(id)) return null;
    rawRecord(id);
    const entry = {
        id,
        type,
        text: '',
        bytes: 0,
        status: 'running',
        startedAt: Date.now(),
        finishedAt: 0,
        reasoning: '',
        reasoningDuration: null,
        reasoningStartedAt: 0,
        reasoningEndedAt: 0,
        contentStartedAt: 0,
        chat: '',
        name: '',
        api: '',
        model: '',
        mode: '',
        meta: null,
        persisted: false,
        // 后端直接把这条回复写进聊天文件后的标记（不是 ack；捕获仍保留到前端确认或 TTL）
        backendCommitted: false,
        committedAt: 0,
        committedIndex: -1,
        committedIntegrity: '',
    };
    captures.set(id, entry);
    if (captures.size > MAX_ENTRIES) {
        const oldest = [...captures.entries()].filter(([, v]) => v.finishedAt).sort((a, b) => a[1].finishedAt - b[1].finishedAt)[0];
        if (oldest) captures.delete(oldest[0]);
    }

    let lineBuffer = '';
    let raw = Buffer.alloc(0);
    // chunk 边界不保证落在 UTF-8 字符边界上：直接 chunk.toString('utf8') 会把半个汉字变成 �。
    const decoder = new StringDecoder('utf8');

    const appendText = (text) => {
        if (text) {
            if (!entry.contentStartedAt) {
                entry.contentStartedAt = Date.now();
                if (entry.reasoningStartedAt && !entry.reasoningEndedAt) entry.reasoningEndedAt = entry.contentStartedAt;
            }
            entry.text += text;
        }
    };

    const appendReasoning = (reasoning) => {
        const text = typeof reasoning === 'string'
            ? reasoning
            : (reasoning && typeof reasoning.text === 'string' ? reasoning.text : '');
        if (!text) return;
        if (!entry.reasoningStartedAt) entry.reasoningStartedAt = Date.now();
        entry.reasoning += text;
    };

    const consumeSse = (chunkText) => {
        lineBuffer += chunkText;
        const lines = lineBuffer.split('\n');
        lineBuffer = lines.pop() || '';
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const payload = trimmed.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            try {
                const json = JSON.parse(payload);
                const choice = json?.choices?.[0];
                // 思维链常以单独字段流式返回（DeepSeek / OpenRouter / Gemini 兼容层等）。
                // 它不属于正文，但前端保存时会被酒馆放进 message.extra.reasoning；捕获也要一样存。
                appendReasoning(choice?.delta?.reasoning_content ?? choice?.delta?.reasoning
                    ?? choice?.message?.reasoning_content ?? choice?.message?.reasoning
                    ?? json?.reasoning_content ?? json?.reasoning);
                appendText(choice?.delta?.content ?? choice?.message?.content ?? choice?.text ?? '');
            } catch {
                // 不是 JSON 的 data 行（部分后端直接发文本），当正文处理
                appendText(payload);
            }
        }
    };

    return {
        entry,
        push(buffer) {
            try {
                const chunk = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
                entry.bytes += chunk.length;
                appendRaw(id, chunk);
                raw = Buffer.concat([raw, chunk]);
                if (raw.length > 4 * 1024 * 1024) raw = raw.subarray(raw.length - 4 * 1024 * 1024);
                const text = decoder.write(chunk);
                if (type === 'chat') consumeSse(text);
                else appendText(text);
            } catch {
                // 解析失败不影响转发
            }
        },
        finish(status = 'ok') {
            const tail = decoder.end();
            if (tail) {
                if (type === 'chat') consumeSse(tail);
                else appendText(tail);
            }
            // 非流式响应（整包 JSON）没有 data: 行，兜底从 choices[0].message.content 取
            if (entry.type === 'chat' && !entry.text && raw.length) {
                try {
                    const json = JSON.parse(raw.toString('utf8'));
                    const message = json?.choices?.[0]?.message;
                    const content = message?.content ?? json?.choices?.[0]?.text;
                    if (content) entry.text = content;
                    if (!entry.reasoning) {
                        const reasoning = message?.reasoning_content ?? message?.reasoning
                            ?? json?.reasoning_content ?? json?.reasoning;
                        appendReasoning(reasoning);
                    }
                } catch { /* 不是 JSON 就放弃 */ }
            }
            entry.status = status;
            entry.finishedAt = Date.now();
            const rawState = raws.get(id);
            if (rawState) {
                if (rawState.timer) clearTimeout(rawState.timer);
                rawState.timer = setTimeout(() => dropRaw(id), RAW_KEEP_AFTER_FINISH_MS);
                rawState.timer.unref?.();
            }
            if (entry.reasoningStartedAt && !entry.reasoningEndedAt) entry.reasoningEndedAt = entry.finishedAt;
            if (entry.reasoningStartedAt && entry.reasoningEndedAt) {
                entry.reasoningDuration = Math.max(0, entry.reasoningEndedAt - entry.reasoningStartedAt);
            }
            prune();
            try {
                const file = fileOf(id);
                if (!file) return;
                ensureDir();
                // 每条约 1–20 KB、写完就不再改：原子写 + 回读校验，不备份
                safeFs.writeFileSync(file, JSON.stringify(serialize(entry)), { backup: false, label: 'capture' });
            } catch {
                // 落盘失败也不影响内存里的结果
            }
        },
    };
}

export function get(id) {
    const entry = captures.get(id);
    if (!entry) {
        try {
            const file = fileOf(id);
            if (file && fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch { /* ignore */ }
        return null;
    }
    return { ...entry };
}

export function list(limit = 20) {
    return [...captures.values()]
        .sort((a, b) => b.startedAt - a.startedAt)
        .slice(0, limit)
        .map(({ id, type, status, bytes, startedAt, finishedAt }) => ({ id, type, status, bytes, startedAt, finishedAt }));
}

/**
 * 读取 generations 目录下已完成的捕获（进程重启后内存为空，续排未提交捕获用）。
 * 只读；跳过 index.json、非 .json 文件和损坏文件。返回顺序不做保证，由调用方筛选/排序。
 */
export function listStored() {
    const out = [];
    const seen = new Set();
    let names;
    try { names = fs.readdirSync(DIR); } catch { return out; }
    for (const name of names) {
        if (!name.endsWith('.json') || name === 'index.json') continue;
        const full = path.join(DIR, name);
        let stat;
        try { stat = fs.statSync(full); } catch { continue; }
        if (!stat.isFile()) continue;
        let entry;
        try { entry = JSON.parse(fs.readFileSync(full, 'utf8')); } catch { continue; }
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        if (typeof entry.id !== 'string' || !isValidId(entry.id)) continue;
        if (typeof entry.status !== 'string' || !entry.status || entry.status === 'running') continue;
        if (seen.has(entry.id)) continue;
        seen.add(entry.id);
        out.push(entry);
    }
    return out;
}

/** 登记某个聊天的本次生成。旧捕获（含落盘文件）不立刻删：前端可能还没恢复。TTL 会清。 */
export function setChat(id, chat) {
    if (!id || !chat || !isValidId(id)) return;
    loadIndex();
    const items = (latestByChat.get(chat) || []).filter((item) => item.id !== id);
    items.push({ id, at: Date.now() });
    latestByChat.set(chat, items.slice(-MAX_PER_CHAT));
    const entry = captures.get(id);
    if (entry) entry.chat = chat;
    saveIndex();
}

/** 取某个聊天的最新一条捕获（服务重启后靠落盘索引也能查到）。 */
export function latest(chat) {
    loadIndex();
    const items = latestByChat.get(chat) || [];
    const item = items[items.length - 1];
    return item?.id ? get(item.id) : null;
}

/** 某个聊天保留的最近几条捕获（旧→新），给前端对账用。 */
export function listByChat(chat) {
    loadIndex();
    const items = latestByChat.get(chat) || [];
    const list = [];
    for (const item of items) {
        const entry = get(item.id);
        if (entry) list.push(entry);
    }
    return list;
}

/** 序列化一条捕获（落盘用；保持旧字段兼容，新前端只看 mode/meta）。 */
function serialize(entry) {
    return {
        id: entry.id,
        type: entry.type,
        status: entry.status,
        text: entry.text,
        bytes: entry.bytes,
        startedAt: entry.startedAt,
        finishedAt: entry.finishedAt,
        reasoning: entry.reasoning,
        reasoningDuration: entry.reasoningDuration,
        chat: entry.chat,
        name: entry.name,
        api: entry.api,
        model: entry.model,
        mode: entry.mode || '',
        meta: entry.meta || null,
        userSendDate: entry.userSendDate || '',
        persisted: entry.persisted === true,
        backendCommitted: entry.backendCommitted === true,
        committedAt: entry.committedAt || 0,
        committedIndex: Number.isInteger(entry.committedIndex) ? entry.committedIndex : -1,
        committedIntegrity: entry.committedIntegrity || '',
    };
}

/** 记一条捕获的附加信息（聊天、角色名、模型、生成锚点等，落盘时一起写）。 */
export function setMeta(id, meta = {}) {
    const entry = captures.get(id);
    if (!entry || !meta) return;
    for (const key of ['chat', 'name', 'api', 'model', 'mode', 'meta', 'userSendDate', 'persisted']) {
        if (meta[key] !== undefined) entry[key] = meta[key];
    }
    if (meta.mode !== undefined) {
        const raw = raws.get(id) || rawRecord(id);
        raw.enabled = RAW_MODES.has(String(meta.mode));
    }
}

/** 把某条捕获标成已写进聊天文件（落盘）。 */
export function markPersisted(id) {
    const entry = entryForWrite(id);
    if (!entry) return;
    entry.persisted = true;
    save(id);
}

/**
 * 取内存条目；重启后内存里没有的话从捕获文件恢复进来。
 * 前端 claim、后端续排提交都要改捕获落盘状态（backendCommitted 等），没有条目会静默失败。
 */
function entryForWrite(id) {
    const existing = captures.get(id);
    if (existing) return existing;
    if (!isValidId(id)) return null;
    const file = fileOf(id);
    if (!file) return null;
    try {
        if (!fs.existsSync(file)) return null;
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
        if (String(raw.id || '') !== String(id)) return null;
        const entry = { ...raw, id };
        captures.set(id, entry);
        return entry;
    } catch {
        return null;
    }
}

/** 后端已把这条捕获写进聊天文件（记录位置；不删除捕获，等前端确认或 TTL）。 */
export function markCommitted(id, info = {}) {
    const entry = entryForWrite(id);
    if (!entry) return false;
    entry.backendCommitted = true;
    entry.committedAt = Date.now();
    entry.committedIndex = Number.isInteger(info.index) ? info.index : entry.committedIndex;
    if (info.integrity) entry.committedIntegrity = String(info.integrity);
    save(id);
    return true;
}

/** 把内存里的捕获（含后补的 meta）重新落盘。 */
export function save(id) {
    const entry = captures.get(id);
    if (!entry) return;
    try {
        const file = fileOf(id);
        if (!file) return;
        ensureDir();
        safeFs.writeFileSync(file, JSON.stringify(serialize(entry)), { backup: false, label: 'capture-save' });
    } catch { /* 捕获文件可能已过期，内存标记已够用 */ }
}

/**
 * 前端确认「这条捕获已经写进聊天 / 用户主动丢弃」后删除捕获。
 * 没写入成功前不能删：否则刷新或换设备就再也取不回这条回复。
 */
export function removeCapture(id) {
    if (!isValidId(id)) return false;
    loadIndex();
    claims.delete(id);
    dropRaw(id);
    const existed = captures.delete(id);
    let changed = false;
    for (const [chat, items] of latestByChat) {
        const kept = items.filter((item) => item.id !== id);
        if (kept.length !== items.length) {
            changed = true;
            if (kept.length) latestByChat.set(chat, kept);
            else latestByChat.delete(chat);
        }
    }
    if (changed) saveIndex();
    try {
        const file = fileOf(id);
        if (file && fs.existsSync(file)) safeFs.removeFileSync(file, { permanent: true, label: 'capture-ack' });
    } catch { /* 文件可能已过期 */ }
    return existed || changed;
}

/**
 * 写回认领（租约）：同一捕获同一时刻只让一个客户端写聊天，避免多设备/多标签页同时 saveReply。
 * 不是「已经写过」的回执——回执仍靠 ack + 消息里的 stmdGenId 标记。
 * 只在捕获已经完成（status=ok）时可认领；租约过期后别的客户端可以接手。
 */
export function claimCapture(id, client, ttlMs = 60000) {
    if (!isValidId(id) || !isValidId(client)) return { ok: false, reason: 'bad-id' };
    // 重启后捕获只在磁盘上；不先从文件恢复的话 claim 会误报 not-found，续排/前端恢复都会断。
    const entry = entryForWrite(id);
    if (!entry) return { ok: false, reason: 'not-found' };
    // 出错 / 用户停止但已有内容的捕获也要允许写回（前端会按已有内容恢复）；只有还在生成时不能认领。
    if (entry.status === 'running' || !['ok', 'error', 'stopped'].includes(entry.status)) {
        return { ok: false, reason: 'not-ready', status: entry.status };
    }
    const now = Date.now();
    const current = claims.get(id);
    if (current && current.client !== client && current.expiresAt > now) {
        return { ok: false, reason: 'claimed', expiresAt: current.expiresAt };
    }
    const ttl = Math.max(5000, Math.min(120000, Number(ttlMs) || 60000));
    const claim = { client, expiresAt: now + ttl };
    claims.set(id, claim);
    return { ok: true, id, expiresAt: claim.expiresAt };
}

/** 释放认领（调用方放弃写回时）；只释放自己持有的那条。 */
export function releaseClaim(id, client) {
    if (!isValidId(id) || !isValidId(client)) return false;
    const current = claims.get(id);
    if (current && current.client === client) {
        claims.delete(id);
        return true;
    }
    return false;
}

/** 当前认领状态（调试/测试用）。 */
export function claimState(id) {
    const claim = claims.get(id);
    if (!claim) return null;
    if (claim.expiresAt <= Date.now()) {
        claims.delete(id);
        return null;
    }
    return { ...claim };
}
