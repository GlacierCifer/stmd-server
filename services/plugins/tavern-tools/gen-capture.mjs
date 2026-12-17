/**
 * 生成捕获：流式/非流式生成时，在服务端同时存一份文本。
 *
 * 前端被切到后台时，iOS/Android 会冻结页面并拆掉连接，酒馆本身不保存生成中的内容；
 * 这里在代理层把增量解析出来，前端回来时按 id 取回，避免「后台跑完了、回来是空的」。
 *
 * 只认 OpenAI 风格的 SSE（`data: {"choices":[{"delta":{"content":"..."}}]}`）
 * 和纯文本流；解析不出来的就只记原始字节数，不影响正常转发。
 *
 * **这里只存，不写聊天文件**：聊天文件的唯一写入者是浏览器（酒馆保存时整份原子重写）。
 * 以前这里还会 append 一条到聊天 JSONL，结果是两个写者抢同一个文件，酒馆下一次保存就把它盖掉。
 * 现在由前端取回时合并进内存、统一保存一次。
 *
 * 因为不再有「已经替你写进聊天记录」的兜底，捕获要活得够久：
 * 文件保留 24 小时（`TT_GEN_TTL_MS` 可改），并且 `chat -> 最新捕获 id` 的索引要落盘，
 * 否则服务重启后前端按聊天查不到。
 */
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import * as safeFs from './safeFs.mjs';

let DIR = process.env.TT_GEN_DIR || '/opt/tavern-tools/generations';
let TTL_MS = Number(process.env.TT_GEN_TTL_MS || 24 * 60 * 60 * 1000);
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

/** id → 捕获文件路径；不合法或越界一律返回 ''（调用方按「没有文件」处理）。 */
function fileOf(id) {
    if (!isValidId(id)) return '';
    const full = path.join(DIR, `${id}.json`);
    return full.startsWith(DIR + path.sep) ? full : '';
}

/** @type {Map<string, {id:string,type:string,text:string,bytes:number,status:string,startedAt:number,finishedAt:number}>} */
const captures = new Map();

/** chatId -> { id, at }：每聊天只留最新一条 */
const latestByChat = new Map();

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
        for (const [chat, item] of latestByChat) data[chat] = item;
        safeFs.writeFileSync(indexPath(), JSON.stringify(data), { backup: false, label: 'capture-index' });
    } catch { /* 索引写失败不影响主流程：最坏是重启后查不到 */ }
}

function loadIndex() {
    if (indexLoaded) return;
    indexLoaded = true;
    try {
        const raw = JSON.parse(fs.readFileSync(indexPath(), 'utf8'));
        const cutoff = Date.now() - TTL_MS;
        for (const [chat, item] of Object.entries(raw) || {}) {
            const id = typeof item === 'string' ? item : item?.id;
            const at = Number(typeof item === 'object' ? item?.at : 0) || 0;
            if (id && at > cutoff) latestByChat.set(chat, { id, at });
        }
    } catch { /* 没有索引就从空开始 */ }
}

function prune() {
    const cutoff = Date.now() - TTL_MS;
    for (const [id, item] of captures) {
        if (item.finishedAt && item.finishedAt < cutoff) captures.delete(id);
    }
    for (const [chat, item] of latestByChat) {
        if (item.at && item.at < cutoff) latestByChat.delete(chat);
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
    const entry = {
        id,
        type,
        text: '',
        bytes: 0,
        status: 'running',
        startedAt: Date.now(),
        finishedAt: 0,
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
        if (text) entry.text += text;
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
                    const content = json?.choices?.[0]?.message?.content ?? json?.choices?.[0]?.text;
                    if (content) entry.text = content;
                } catch { /* 不是 JSON 就放弃 */ }
            }
            entry.status = status;
            entry.finishedAt = Date.now();
            prune();
            try {
                const file = fileOf(id);
                if (!file) return;
                ensureDir();
                // 每条约 1–20 KB、写完就不再改：原子写 + 回读校验，不备份
                safeFs.writeFileSync(file, JSON.stringify({
                    id: entry.id,
                    type: entry.type,
                    status: entry.status,
                    text: entry.text,
                    bytes: entry.bytes,
                    startedAt: entry.startedAt,
                    finishedAt: entry.finishedAt,
                }), { backup: false, label: 'capture' });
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

/** 登记某个聊天的本次生成；旧的那条（含落盘文件）直接丢弃，只保留最新。 */
export function setChat(id, chat) {
    if (!id || !chat || !isValidId(id)) return;
    loadIndex();
    const previous = latestByChat.get(chat);
    latestByChat.set(chat, { id, at: Date.now() });
    if (previous?.id && previous.id !== id) {
        captures.delete(previous.id);
        const previousFile = fileOf(previous.id);
        if (previousFile) {
            try { safeFs.removeFileSync(previousFile, { permanent: true, label: 'capture-replaced' }); } catch { /* ignore */ }
        }
    }
    saveIndex();
}

/** 取某个聊天的最新一条捕获（服务重启后靠落盘索引也能查到）。 */
export function latest(chat) {
    loadIndex();
    const item = latestByChat.get(chat);
    return item?.id ? get(item.id) : null;
}
