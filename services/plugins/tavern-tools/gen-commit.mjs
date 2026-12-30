/**
 * 生成完成后把回复直接写进聊天 JSONL（只在生成进行期间由后端接管）。
 *
 * 为什么不是「缓存等前端取」：
 * - 浏览器如果被系统杀掉 / 直接退出，缓存虽然还在，但聊天文件不会更新；
 * - 这里让后端在生成结束后按生成时记录的锚点（位置 + 前后消息指纹）核对当前 JSONL，
 *   然后用 ST 一样的消息格式追加 / 替换 / 滑动 / 续写，并打上 stmdGenId 标记。
 * - 前端回来后看到 backendCommitted 就重新载入聊天文件，不再二次写入；没有生成时不触发。
 *
 * 安全边界：
 * - 只处理带 meta（normal / regenerate / swipe / continue）且有正文的捕获；
 * - 写之前必须核对 JSONL 里的锚点，核对不上宁可不写；
 * - 写入是临时文件 + rename 的原子替换，写后回读校验，失败恢复原内容；
 * - 同一捕获同一时刻只允许一个写者（复用 gen-capture 的 claim 租约）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as genCapture from './gen-capture.mjs';
import * as genDiagnostics from './gen-diagnostics.mjs';

const SERVER_CLIENT = 'server-commit';
const MAIN_TYPES = new Set(['normal', 'regenerate', 'swipe', 'continue']);
const DEFAULT_DELAY_MS = Math.max(5000, Number(process.env.TT_GEN_COMMIT_DELAY_MS || 30000));
const RESUME_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const RESUME_MAX_ITEMS = 100;

let chatsDir = '';
let groupChatsDir = '';
let fileIndex = new Map();
let indexBuiltAt = 0;
const timers = new Map();
const running = new Set();

export function configure({ stRoot, userDir }) {
    chatsDir = path.join(stRoot, 'data', userDir, 'chats');
    groupChatsDir = path.join(stRoot, 'data', userDir, 'group chats');
    fileIndex = new Map();
    indexBuiltAt = 0;
}

export function hashString(text) {
    let h = 2166136261 >>> 0;
    const s = String(text || '');
    for (let i = 0; i < s.length; i += 1) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619) >>> 0;
    }
    return h.toString(36);
}

export function messageFingerprint(message) {
    if (!message || typeof message !== 'object') return '';
    const swipes = Array.isArray(message.swipes) ? message.swipes.map((x) => String(x ?? '')) : null;
    return hashString(JSON.stringify({
        u: message.is_user === true ? 1 : 0,
        d: String(message.send_date || ''),
        n: String(message.name || ''),
        m: String(message.mes || ''),
        s: swipes,
    }));
}

function isPartialReply(message, item) {
    const shown = String(message?.mes || '');
    if (shown === '' || shown === '...') return true;
    return Boolean(shown) && String(item?.text || '').startsWith(shown);
}

function isPartialCaptureText(shownText, fullText) {
    const shown = String(shownText || '');
    const full = String(fullText || '');
    if (!full) return false;
    if (!shown || shown === '...') return true;
    if (shown.length >= full.length) return false;
    if (!full.startsWith(shown)) return false;
    return full.slice(shown.length).trim().length > 0;
}

/**
 * 本次捕获是否已有「完成标记」：
 * - stmdGenFinal：前端正常流结束 / finalizeCapture 写完时打上；
 * - stmdBackendFormatted：前端把后端原文格式化（cleanUpMessage/正则）后打上。
 * 带完成标记的正文可能因为格式化变短、甚至正好是捕获原文的严格前缀，不能再按半截判。
 */
function isCompletedExtra(extra, id) {
    if (!extra || extra.stmdGenId !== id) return false;
    return extra.stmdGenFinal === true || extra.stmdBackendFormatted === true;
}

/** 与前端 reconcileCapture 保持同一套锚点判断（改了这边要同步改 ResumeGen.js / 单测）。 */
function reconcileCapture(item, chat) {
    const meta = item?.meta;
    const conflict = (reason) => ({ action: 'conflict', mode: 'normal', reason });
    if (!meta || typeof meta !== 'object' || !meta.type) return { action: 'manual', reason: 'legacy' };
    const type = String(meta.type);
    if (!MAIN_TYPES.has(type)) return { action: 'manual', reason: 'type' };
    const index = Number(meta.index);
    if (!Number.isInteger(index) || index < 0) return { action: 'manual', reason: 'index' };
    if (type === 'normal' || type === 'regenerate') {
        let removeOld = false;
        const last = chat[chat.length - 1];
        if (type === 'regenerate') {
            if (!last || last.is_user === true) return conflict('no-old-reply');
            if (meta.replacedFp && messageFingerprint(last) === meta.replacedFp) removeOld = true;
            else if (isPartialReply(last, item)) removeOld = true;
            else return conflict('old-reply-changed');
        } else if (chat.length === index + 1) {
            if (!last || last.is_user === true || !isPartialReply(last, item)) return conflict('chat-length-changed');
            removeOld = true;
        }
        const len = chat.length - (removeOld ? 1 : 0);
        if (len !== index) return conflict('chat-length-changed');
        const prev = chat[index - 1];
        if (!prev || prev.is_user !== true) return conflict('prev-not-user');
        if (meta.prevFp && messageFingerprint(prev) !== meta.prevFp) return conflict('prev-changed');
        return { action: 'apply', mode: 'normal', removeOld };
    }
    const target = chat[index];
    if (chat.length !== index + 1 || !target || target.is_user === true) return conflict('target-not-tail');
    if (type === 'swipe') {
        if (!Array.isArray(target.swipes)) return conflict('no-swipes');
        const count = meta.swipeCount != null ? Number(meta.swipeCount) : null;
        if (meta.targetFp && messageFingerprint(target) === meta.targetFp && (count == null || target.swipes.length === count)) {
            return { action: 'apply', mode: 'swipe' };
        }
        if (count != null && target.swipes.length === count + 1 && target.swipe_id === count && meta.swipesHash) {
            const prefix = target.swipes.slice(0, count).map((x) => String(x ?? ''));
            if (hashString(JSON.stringify(prefix)) === meta.swipesHash) {
                const partial = String(target.swipes[count] ?? target.mes ?? '');
                if (partial === '' || partial === '...' || String(item?.text || '').startsWith(partial)) {
                    return { action: 'apply', mode: 'swipe', replacePartial: true, swipeCount: count };
                }
            }
        }
        return conflict('target-changed');
    }
    if (!Array.isArray(target.swipes)) return conflict('no-swipes');
    if (meta.targetFp && messageFingerprint(target) === meta.targetFp) {
        return { action: 'apply', mode: 'continue', baseLen: String(target.mes || '').length };
    }
    const baseLen = Number(meta.continueBaseLen);
    if (Number.isInteger(baseLen) && baseLen >= 0 && meta.continueBaseFp
        && String(target.mes || '').length >= baseLen
        && hashString(String(target.mes || '').slice(0, baseLen)) === meta.continueBaseFp) {
        const partial = String(target.mes || '').slice(baseLen);
        if (String(item?.text || '').startsWith(partial)) {
            return { action: 'apply', mode: 'continue', baseLen };
        }
    }
    return conflict('target-changed');
}

function readChat(file) {
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    if (!lines.length) return null;
    const header = lines.shift();
    const rawMessages = lines.filter((line) => line.trim() !== '');
    const messages = [];
    for (const line of rawMessages) {
        try { messages.push(JSON.parse(line)); } catch { return null; }
    }
    return { header, rawMessages, messages };
}

function writeAtomic(file, text) {
    const dir = path.dirname(file);
    const tmp = path.join(dir, `.stmd-commit-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
    const fd = fs.openSync(tmp, 'w');
    try {
        fs.writeFileSync(fd, text, 'utf8');
        try { fs.fsyncSync(fd); } catch { /* 某些文件系统不支持 */ }
    } finally {
        fs.closeSync(fd);
    }
    try {
        fs.renameSync(tmp, file);
    } catch (error) {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        throw error;
    }
}

function findCaptureIndex(messages, id, fullText = '') {
    for (let i = 0; i < messages.length; i += 1) {
        const message = messages[i];
        if (!message || message.is_user === true) continue;
        const topExtra = message.extra;
        if (topExtra && topExtra.stmdGenId === id) {
            // 流式中途保存的半截也会带 id；半截不能算「已经写完」。
            // 带完成标记的是终态：格式化后正文可能变短（严格前缀），仍算完整。
            if (isCompletedExtra(topExtra, id)) return i;
            if (Array.isArray(message.swipe_info) && message.swipe_info.some((si) => isCompletedExtra(si?.extra, id))) return i;
            if (!isPartialCaptureText(message.mes, fullText)) return i;
            continue;
        }
        if (Array.isArray(message.swipe_info)) {
            const index = message.swipe_info.findIndex((si) => si?.extra?.stmdGenId === id);
            if (index >= 0) {
                if (isCompletedExtra(message.swipe_info[index]?.extra, id)) return i;
                const swipeText = Array.isArray(message.swipes) ? message.swipes[index] : '';
                if (!isPartialCaptureText(swipeText, fullText)) return i;
            }
        }
    }
    return -1;
}

function cloneExtra(extra) {
    try { return JSON.parse(JSON.stringify(extra ?? {})); } catch { return { ...(extra || {}) }; }
}

function baseExtra(item) {
    const extra = {};
    if (item.api) extra.api = String(item.api);
    if (item.model) extra.model = String(item.model);
    if (item.reasoning) extra.reasoning = String(item.reasoning);
    if (item.reasoningDuration != null) extra.reasoning_duration = item.reasoningDuration;
    extra.reasoning_signature = null;
    const first = Number(item.reasoningStartedAt || item.contentStartedAt || 0);
    if (first && item.startedAt) extra.time_to_first_token = Math.max(0, first - Number(item.startedAt));
    if (item.reasoning) extra.reasoning_type = 'model';
    extra.stmdGenId = String(item.id);
    extra.stmdBackend = true;
    return extra;
}

function buildMessage(item, text) {
    const started = Number(item.startedAt) || Date.now();
    const finished = Number(item.finishedAt) || Date.now();
    const extra = baseExtra(item);
    extra.stmdBackendRawHash = hashString(text);
    const sendDate = new Date(finished).toISOString();
    const genStart = new Date(started).toISOString();
    const genFinish = new Date(finished).toISOString();
    const message = {
        name: String(item.meta?.speaker?.name || item.name || ''),
        is_user: false,
        send_date: sendDate,
        mes: text,
        title: '',
        gen_started: genStart,
        gen_finished: genFinish,
        swipes: [text],
        swipe_id: 0,
        swipe_info: [{ send_date: sendDate, gen_started: genStart, gen_finished: genFinish, extra: cloneExtra(extra) }],
        extra,
    };
    if (item.meta?.group && item.meta?.speaker?.avatar) {
        message.original_avatar = String(item.meta.speaker.avatar);
    }
    return message;
}

/**
 * 把一条已完成捕获写进给定的聊天文件。纯文件操作，不碰捕获状态（测试可直接调用）。
 * @returns {{ok:boolean,already?:boolean,index?:number,reason?:string}}
 */
export function applyCaptureToChat(file, item) {
    const meta = item?.meta;
    if (!meta || !MAIN_TYPES.has(String(meta.type))) return { ok: false, reason: 'bad-meta' };
    let chat;
    try { chat = readChat(file); } catch { return { ok: false, reason: 'read-failed' }; }
    if (!chat) return { ok: false, reason: 'bad-chat' };

    const existing = findCaptureIndex(chat.messages, item.id, String(item.text || ''));
    if (existing >= 0) return { ok: true, already: true, index: existing };

    const plan = reconcileCapture(item, chat.messages);
    if (plan.action !== 'apply') return { ok: false, reason: 'anchor:' + (plan.reason || plan.action) };

    const index = Number(meta.index);
    const text = String(item.text || '');
    if (!text) return { ok: false, reason: 'empty' };
    const raw = chat.rawMessages.slice();
    const oldText = [chat.header, ...raw].join('\n') + '\n';
    // 换掉 integrity：任何在提交前就载入了旧聊天的浏览器，之后整份保存时会被酒馆
    // 的完整性检查拒绝，而不是用旧内存静默覆盖后端刚写进去的回复。
    let headerLine = chat.header;
    let newIntegrity = '';
    try {
        const parsedHeader = JSON.parse(chat.header);
        if (parsedHeader?.chat_metadata?.integrity) {
            parsedHeader.chat_metadata.integrity = randomUUID();
            newIntegrity = parsedHeader.chat_metadata.integrity;
            headerLine = JSON.stringify(parsedHeader);
        }
    } catch { /* 头坏了就不换，至少不破坏内容 */ }
    let newText = '';
    let committedIndex = index;

    if (plan.mode === 'normal') {
        if (plan.removeOld) raw.pop();
        if (raw.length !== index) return { ok: false, reason: 'index-mismatch' };
        const message = buildMessage(item, text);
        raw.push(JSON.stringify(message));
        newText = [headerLine, ...raw].join('\n') + '\n';
    } else {
        const target = chat.messages[index];
        if (!target) return { ok: false, reason: 'no-target' };
        const updated = JSON.parse(JSON.stringify(target));
        const extra = baseExtra(item);
        const started = Number(item.startedAt) || Date.now();
        const finished = Number(item.finishedAt) || Date.now();
        const sendDate = new Date(finished).toISOString();
        const genStart = new Date(started).toISOString();
        const genFinish = new Date(finished).toISOString();
        if (plan.mode === 'swipe') {
            const swipes = Array.isArray(updated.swipes) ? updated.swipes : [String(updated.mes || '')];
            const infos = Array.isArray(updated.swipe_info) ? updated.swipe_info : [];
            if (plan.replacePartial && Number.isInteger(plan.swipeCount)) {
                swipes.length = Math.min(plan.swipeCount, swipes.length);
                infos.length = Math.min(plan.swipeCount, infos.length);
            }
            extra.stmdBackendRawHash = hashString(text);
            swipes.push(text);
            infos.push({ send_date: sendDate, gen_started: genStart, gen_finished: genFinish, extra: cloneExtra(extra) });
            updated.swipes = swipes;
            updated.swipe_info = infos;
            updated.swipe_id = swipes.length - 1;
            updated.mes = text;
            updated.extra = { ...(updated.extra || {}), ...extra };
            updated.send_date = sendDate;
            updated.gen_started = genStart;
            updated.gen_finished = genFinish;
        } else {
            const current = String(updated.mes || '');
            const baseLen = Number.isInteger(Number(plan.baseLen))
                ? Math.max(0, Math.min(current.length, Number(plan.baseLen)))
                : current.length;
            const next = current.slice(0, baseLen) + text;
            const swipeId = Number.isInteger(updated.swipe_id) ? updated.swipe_id : 0;
            if (Array.isArray(updated.swipes)) updated.swipes[swipeId] = next;
            else updated.swipes = [next];
            const prevReasoningLen = String(updated.extra?.reasoning || '').length;
            const mergedExtra = {
                ...(updated.extra || {}),
                ...extra,
                reasoning: String(updated.extra?.reasoning || '') + String(item.reasoning || ''),
            };
            // 前端补跑清理/正则时要能只处理新追加的思维链，不能把原思维链再跑一遍。
            mergedExtra.stmdPrevReasoningLen = prevReasoningLen;
            mergedExtra.stmdBackendRawHash = hashString(next);
            updated.extra = mergedExtra;
            if (Array.isArray(updated.swipe_info)) {
                updated.swipe_info[swipeId] = { send_date: sendDate, gen_started: genStart, gen_finished: genFinish, extra: cloneExtra(mergedExtra) };
            } else {
                updated.swipe_info = [{ send_date: sendDate, gen_started: genStart, gen_finished: genFinish, extra: cloneExtra(mergedExtra) }];
            }
            updated.mes = next;
            updated.send_date = sendDate;
            updated.gen_started = genStart;
            updated.gen_finished = genFinish;
        }
        raw[index] = JSON.stringify(updated);
        committedIndex = index;
        newText = [headerLine, ...raw].join('\n') + '\n';
    }

    try {
        writeAtomic(file, newText);
    } catch {
        return { ok: false, reason: 'write-failed' };
    }
    try {
        const check = readChat(file);
        if (!check || findCaptureIndex(check.messages, item.id, String(item.text || '')) < 0) throw new Error('verify-failed');
    } catch {
        try { writeAtomic(file, oldText); } catch { /* ignore */ }
        return { ok: false, reason: 'verify-failed' };
    }
    return { ok: true, index: committedIndex, integrity: newIntegrity };
}

function buildFileIndex() {
    const map = new Map();
    // basename（小写）→ 所有同名文件：不能一个覆盖一个，否则同名聊天会写错角色。
    const add = (full) => {
        const key = path.basename(full).toLowerCase();
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(full);
    };
    const walk = (dir, depth) => {
        if (!dir || depth > 4) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full, depth + 1);
            else if (entry.isFile() && entry.name.endsWith('.jsonl')) add(full);
        }
    };
    walk(chatsDir, 0);
    walk(groupChatsDir, 0);
    fileIndex = map;
    indexBuiltAt = Date.now();
}

function isFile(file) {
    try { return fs.statSync(file).isFile(); } catch { return false; }
}

function isDirectory(dir) {
    try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

/** 角色头像 → 可能的聊天目录名。酒馆用 `avatar.replace('.png','')` 当目录名。 */
function avatarDirCandidates(avatar) {
    const raw = String(avatar || '').trim();
    if (!raw || /[\\/\0]/.test(raw)) return [];
    const names = new Set();
    for (const value of [raw, raw.replace(/\.png$/i, ''), raw.replace('.png', ''), path.parse(raw).name]) {
        if (!value || value === '.' || value === '..' || /[\\/\0]/.test(value)) continue;
        names.add(value);
    }
    return [...names];
}

function existingFiles(list) {
    const out = [];
    for (const file of new Set(list || [])) {
        if (isFile(file)) out.push(file);
    }
    return out;
}

/**
 * 解析一条捕获对应的聊天文件。
 *
 * 优先级：
 * 1. 群聊（meta.group 非空）→ `group chats/<chat>.jsonl`；
 * 2. 角色聊天（meta.speaker.avatar 非空）→ `chats/<头像目录>/<chat>.jsonl`；
 * 3. 都没有（旧捕获）→ 全库 basename 唯一命中；同名多处即视为歧义，不猜。
 *
 * 已知头像/群聊时绝不退回「同名文件里挑一个」：那可能写进别的角色或别的群。
 *
 * @returns {{file:string, reason:string}}
 */
export function resolveChatFile(chat, meta) {
    const name = String(chat || '');
    if (!name.trim()) return { file: '', reason: 'no-chat' };
    if (/[\\/\0]/.test(name) || name === '.' || name === '..') return { file: '', reason: 'bad-chat' };
    const base = name.endsWith('.jsonl') ? name : `${name}.jsonl`;
    const group = String(meta?.group || '').trim();
    if (group) {
        if (!groupChatsDir) return { file: '', reason: 'not-configured' };
        const file = path.join(groupChatsDir, base);
        return isFile(file) ? { file, reason: 'group-chat' } : { file: '', reason: 'group-chat-missing' };
    }
    const avatar = String(meta?.speaker?.avatar || '').trim();
    if (avatar) {
        if (!chatsDir) return { file: '', reason: 'not-configured' };
        const dirs = avatarDirCandidates(avatar);
        if (!dirs.length) return { file: '', reason: 'bad-avatar' };
        const hits = [];
        let dirExists = false;
        for (const dir of dirs) {
            const dirPath = path.join(chatsDir, dir);
            if (!isDirectory(dirPath)) continue;
            dirExists = true;
            const file = path.join(dirPath, base);
            if (isFile(file)) hits.push(file);
        }
        if (hits.length === 1) return { file: hits[0], reason: 'avatar-dir' };
        if (hits.length > 1) return { file: '', reason: 'avatar-ambiguous' };
        return { file: '', reason: dirExists ? 'avatar-file-missing' : 'avatar-dir-missing' };
    }
    // 旧捕获没有头像/群聊信息：只接受唯一命中，同名多份不写。
    if (!chatsDir && !groupChatsDir) return { file: '', reason: 'not-configured' };
    const stale = !indexBuiltAt || Date.now() - indexBuiltAt > 60000;
    if (stale) buildFileIndex();
    let hits = existingFiles(fileIndex.get(base.toLowerCase()));
    if (!hits.length && !stale) {
        // 索引可能刚好过期（刚新建的聊天）：重建一次再找
        buildFileIndex();
        hits = existingFiles(fileIndex.get(base.toLowerCase()));
    }
    if (hits.length === 1) return { file: hits[0], reason: 'unique-basename' };
    if (hits.length > 1) return { file: '', reason: 'ambiguous-basename' };
    return { file: '', reason: 'not-found' };
}

export function findChatFile(chat, meta) {
    return resolveChatFile(chat, meta).file;
}

/** 这条捕获的完整消息是否真的已经在聊天文件里（ack 前的磁盘验证）。 */
export function captureOnDisk(item) {
    if (!item?.chat) return { ok: false, reason: 'no-chat' };
    const located = resolveChatFile(item.chat, item.meta);
    if (!located.file) return { ok: false, reason: 'no-chat-file', detail: located.reason };
    const file = located.file;
    let chat;
    try { chat = readChat(file); } catch { return { ok: false, reason: 'read-failed' }; }
    if (!chat) return { ok: false, reason: 'bad-chat-file' };
    const index = findCaptureIndex(chat.messages, item.id, String(item.text || ''));
    return index >= 0 ? { ok: true, index } : { ok: false, reason: 'not-in-file' };
}

export function cancel(id) {
    const timer = timers.get(id);
    if (timer) {
        clearTimeout(timer);
        timers.delete(id);
    }
}

export function schedule(id, delayMs = DEFAULT_DELAY_MS, attempt = 0) {
    if (!id || timers.has(id)) return;
    const wait = Math.max(1000, Number(delayMs) || DEFAULT_DELAY_MS);
    const timer = setTimeout(() => {
        timers.delete(id);
        void run(id, attempt).catch((error) => {
            console.warn('[tt-gen] commit crash id=' + id + ' ' + String(error?.message || error));
        });
    }, wait);
    try { timer.unref?.(); } catch { /* ignore */ }
    timers.set(id, timer);
}

function metaIndexOf(item) {
    const num = Number(item?.meta?.index);
    return Number.isInteger(num) ? num : undefined;
}

/** 只记结构化字段：不写聊天标题、正文或异常 message（可能带路径/内容片段）。 */
function recordCommitEvent(item, { ok, index, reason, attempt, errorName } = {}) {
    try {
        const meta = item?.meta || {};
        genDiagnostics.record({
            kind: 'commit',
            id: String(item?.id || ''),
            ok: ok === true,
            attempt: Number.isInteger(attempt) ? attempt : 0,
            reason: String(reason || ''),
            type: typeof meta.type === 'string' ? meta.type : undefined,
            index: index !== undefined ? index : metaIndexOf(item),
            errorName: errorName ? String(errorName) : undefined,
        });
    } catch { /* 诊断失败不影响提交 */ }
}

/**
 * 一条已落盘捕获能否在重启后续排提交（纯判断，方便单测）。
 * 与 run()/捕获 TTL 保持一致：非 running、未提交、有正文、有 chat、meta 类型可写、7 天内完成。
 */
export function isResumableCapture(item, now = Date.now()) {
    if (!item || typeof item !== 'object') return false;
    if (typeof item.status !== 'string' || !item.status || item.status === 'running') return false;
    if (item.backendCommitted === true) return false;
    if (!String(item.text || '').trim()) return false;
    if (!item.chat) return false;
    if (!item.meta || !MAIN_TYPES.has(String(item.meta.type || ''))) return false;
    const finishedAt = Number(item.finishedAt);
    if (!Number.isFinite(finishedAt) || finishedAt <= 0) return false;
    const age = now - finishedAt;
    if (age < 0 || age > RESUME_MAX_AGE_MS) return false;
    return true;
}

/** 续排延迟：从完成时刻起算还差多少到默认提交窗口，至少 1 秒（重启后已经等够则尽快提交）。 */
export function resumeWaitMs(finishedAt, now = Date.now(), delayMs = DEFAULT_DELAY_MS) {
    const age = Math.max(0, now - Number(finishedAt || 0));
    return Math.max(1000, delayMs - age);
}

/**
 * 启动续排：把磁盘上「已完成但后端没提交、也没被前端 ack」的捕获重新排进提交流程。
 *
 * 之前只在 finishCapture 时排一次；如果服务在延迟窗口内重启，定时器就丢了，
 * 前端即使回来也只会走自己的写回，后端直接写聊天那条路永远不再发生。
 * 只做排程 + 诊断事件，不改 finishCapture 的正常实时排程。
 */
export function resumePending({ now = Date.now(), maxItems = RESUME_MAX_ITEMS } = {}) {
    const result = { scanned: 0, scheduled: [] };
    try {
        const stored = typeof genCapture.listStored === 'function' ? genCapture.listStored() : [];
        const items = Array.isArray(stored) ? stored : [];
        result.scanned = items.length;
        const candidates = [];
        for (const item of items) {
            if (!isResumableCapture(item, now)) continue;
            if (!genCapture.isValidId(item.id)) continue;
            if (timers.has(item.id) || running.has(item.id)) continue;
            candidates.push(item);
        }
        // 优先恢复最近完成的（最可能还是用户正在等的那条）；超过上限时旧捕获让位。
        candidates.sort((a, b) => Number(b.finishedAt) - Number(a.finishedAt));
        const limit = Math.max(1, Math.min(RESUME_MAX_ITEMS, Number(maxItems) || RESUME_MAX_ITEMS));
        for (const item of candidates.slice(0, limit)) {
            const finishedAt = Number(item.finishedAt);
            const waitMs = resumeWaitMs(finishedAt, now);
            schedule(item.id, waitMs, 0);
            if (!timers.has(item.id)) continue;
            const meta = item.meta || {};
            genDiagnostics.record({
                kind: 'commit-resume',
                id: item.id,
                waitMs,
                type: String(meta.type || ''),
                index: metaIndexOf(item),
            });
            result.scheduled.push({ id: item.id, waitMs });
        }
    } catch {
        // 扫描/解析失败不能影响启动
    }
    return result;
}

async function run(id, attempt) {
    if (running.has(id)) return;
    const item = genCapture.get(id);
    if (!item || item.backendCommitted || item.status === 'running') return;
    if (!String(item.text || '').trim()) return;
    if (!item.meta || !MAIN_TYPES.has(String(item.meta.type || ''))) return;
    if (!item.chat) return;
    const located = resolveChatFile(item.chat, item.meta);
    if (!located.file) {
        console.log('[tt-gen] commit id=' + id + ' ok=0 reason=no-chat-file detail=' + located.reason + ' chat=' + item.chat);
        recordCommitEvent(item, { ok: false, reason: 'no-chat-file:' + located.reason, attempt });
        return;
    }
    const file = located.file;
    const claim = genCapture.claimCapture(id, SERVER_CLIENT, 30000);
    if (!claim.ok) {
        if (claim.reason === 'claimed') {
            recordCommitEvent(item, { ok: false, reason: 'claim-claimed', attempt });
            if (attempt < 4) schedule(id, 20000, attempt + 1);
            return;
        }
        console.log('[tt-gen] commit id=' + id + ' ok=0 reason=claim-' + claim.reason);
        recordCommitEvent(item, { ok: false, reason: 'claim-' + claim.reason, attempt });
        return;
    }
    running.add(id);
    try {
        const result = applyCaptureToChat(file, item);
        if (result.ok) {
            if (result.already) {
                console.log('[tt-gen] commit id=' + id + ' already=1 index=' + result.index);
                recordCommitEvent(item, { ok: true, reason: 'already', index: result.index, attempt });
            } else {
                genCapture.markCommitted(id, { index: result.index, integrity: result.integrity });
                console.log('[tt-gen] commit id=' + id + ' ok=1 index=' + result.index);
                recordCommitEvent(item, { ok: true, reason: 'committed', index: result.index, attempt });
            }
        } else {
            console.log('[tt-gen] commit id=' + id + ' ok=0 reason=' + result.reason);
            recordCommitEvent(item, { ok: false, reason: result.reason, attempt });
            if (result.reason === 'write-failed' || result.reason === 'verify-failed' || result.reason === 'read-failed') {
                if (attempt < 3) schedule(id, 20000, attempt + 1);
            }
        }
    } catch (error) {
        console.log('[tt-gen] commit id=' + id + ' ok=0 reason=error ' + String(error?.message || error));
        recordCommitEvent(item, { ok: false, reason: 'exception', attempt, errorName: String(error?.name || 'Error') });
        if (attempt < 3) schedule(id, 20000, attempt + 1);
    } finally {
        running.delete(id);
        genCapture.releaseClaim(id, SERVER_CLIENT);
    }
}
