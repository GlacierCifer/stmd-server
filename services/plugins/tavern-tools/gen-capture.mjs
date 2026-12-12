/**
 * 生成捕获：流式/非流式生成时，在服务端同时存一份文本。
 *
 * 前端被切到后台时，iOS/Android 会冻结页面并拆掉连接，酒馆本身不保存生成中的内容；
 * 这里在代理层把增量解析出来，前端回来时按 id 取回，避免「后台跑完了、回来是空的」。
 *
 * 只认 OpenAI 风格的 SSE（`data: {"choices":[{"delta":{"content":"..."}}]}`）
 * 和纯文本流；解析不出来的就只记原始字节数，不影响正常转发。
 */
import fs from 'node:fs';
import path from 'node:path';

let DIR = process.env.TT_GEN_DIR || '/opt/tavern-tools/generations';

/** 由插件在 init 时按真实安装目录覆盖（--root 装到别处时不再写死 /opt）。 */
export function configure(dir) {
    if (dir) DIR = dir;
}
const TTL_MS = 30 * 60 * 1000;
const MAX_ENTRIES = 50;

/** @type {Map<string, {id:string,type:string,text:string,bytes:number,status:string,startedAt:number,finishedAt:number}>} */
const captures = new Map();

/** chatId -> 最新一次生成的 id（每聊天只留最新一条） */
const latestByChat = new Map();

function ensureDir() {
    fs.mkdirSync(DIR, { recursive: true });
}

function prune() {
    const cutoff = Date.now() - TTL_MS;
    for (const [id, item] of captures) {
        if (item.finishedAt && item.finishedAt < cutoff && captures.size > 20) captures.delete(id);
    }
}

/**
 * 创建一个捕获器。
 * @param {string} id 客户端生成的 id（x-tt-gen-id）
 * @param {'chat'|'text'} type SSE 解析类型
 */
export function createCapture(id, type = 'text') {
    const entry = {
        id,
        type,
        text: '',
        bytes: 0,
        status: 'running',
        startedAt: Date.now(),
        finishedAt: 0,
        persisted: false,
    };
    captures.set(id, entry);
    if (captures.size > MAX_ENTRIES) {
        const oldest = [...captures.entries()].filter(([, v]) => v.finishedAt).sort((a, b) => a[1].finishedAt - b[1].finishedAt)[0];
        if (oldest) captures.delete(oldest[0]);
    }

    let lineBuffer = '';
    let raw = Buffer.alloc(0);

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
                const text = chunk.toString('utf8');
                if (type === 'chat') consumeSse(text);
                else appendText(text);
            } catch {
                // 解析失败不影响转发
            }
        },
        finish(status = 'ok') {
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
                ensureDir();
                fs.writeFileSync(path.join(DIR, `${id}.json`), JSON.stringify({
                    id: entry.id,
                    type: entry.type,
                    status: entry.status,
                    text: entry.text,
                    bytes: entry.bytes,
                    startedAt: entry.startedAt,
                    finishedAt: entry.finishedAt,
                    persisted: entry.persisted === true,
                }));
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
            const file = path.join(DIR, `${id}.json`);
            if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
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
    if (!id || !chat) return;
    const previous = latestByChat.get(chat);
    latestByChat.set(chat, id);
    if (previous && previous !== id) {
        captures.delete(previous);
        try { fs.unlinkSync(path.join(DIR, `${previous}.json`)); } catch { /* ignore */ }
    }
}

/** 取某个聊天的最新一条捕获。 */
export function latest(chat) {
    const id = latestByChat.get(chat);
    return id ? get(id) : null;
}
