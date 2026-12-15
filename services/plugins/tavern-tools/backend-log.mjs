/**
 * 实时后端：转播酒馆控制台（开始.bat 那个黑框）的最近输出。
 *
 * - Linux 云服务器：酒馆由 supervisor 托管，stdout / stderr 分别写在日志文件里，直接读文件末尾。
 * - Termux：st-ctl.sh 用 TT_ST_LOG 指向合并的 st.log（也常能从 /proc/self/fd/1 找到）。
 * - Windows：开始.bat 直接 `node server.js`，没有日志文件。这里 hook process.stdout/stderr.write，
 *   从 tavern-tools 插件加载起保留一份内存环形缓冲；只能看到加载之后的输出，启动最前面的几行看不到。
 *
 * 不启动进程、不跑轮询；每次 GET /log 时现读现返回。整个路由在管理员闸门后面。
 */
import fs from 'node:fs';
import path from 'node:path';

const CAPTURE_MAX_CHARS = 400_000;
const MAX_READ_BYTES = 500_000;
const SUPERVISOR_DIRS = [
    '/opt/1panel/tools/supervisord/supervisor.d',
    '/etc/supervisor/conf.d',
    '/etc/supervisor.d',
    '/etc/supervisord.d',
];
const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

let captured = '';
let captureStarted = false;

function captureChunk(chunk, encoding) {
    if (typeof chunk === 'string') captured += chunk;
    else if (Buffer.isBuffer(chunk)) captured += chunk.toString(typeof encoding === 'string' ? encoding : 'utf8');
    else if (chunk instanceof Uint8Array) captured += Buffer.from(chunk).toString('utf8');
    else return;
    if (captured.length > CAPTURE_MAX_CHARS) captured = captured.slice(-CAPTURE_MAX_CHARS);
}

/** 在 tavern-tools 加载时调用一次；不改变原来的输出，只是顺手复制一份。 */
export function startConsoleCapture() {
    if (captureStarted) return;
    captureStarted = true;
    for (const stream of [process.stdout, process.stderr]) {
        if (!stream || typeof stream.write !== 'function') continue;
        const original = stream.write;
        stream.write = function patchedWrite(chunk, encoding, callback) {
            try { captureChunk(chunk, encoding); } catch { /* 捕获失败不能影响酒馆自己的输出 */ }
            return original.apply(this, arguments);
        };
    }
}

/** 只有日志文件来源都找不到时才接管 stdout/stderr（Windows、未配置文件日志的环境）。 */
export function startConsoleCaptureIfNeeded() {
    if (captureStarted) return;
    if (findLogSources().length > 0) return;
    startConsoleCapture();
}

function cleanText(text) {
    return String(text || '').replace(ANSI_RE, '').replace(/\r\n?/g, '\n');
}

function tailText(text, limit) {
    let lines = text.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    const total = lines.length;
    if (lines.length > limit) lines = lines.slice(-limit);
    return { text: lines.join('\n'), lineCount: lines.length, truncated: total > limit };
}

function readTailFile(file, limit) {
    const stat = fs.statSync(file);
    if (stat.size === 0) return { text: '', lineCount: 0, truncated: false, size: 0, mtimeMs: stat.mtimeMs };
    const want = Math.min(stat.size, MAX_READ_BYTES);
    const buffer = Buffer.alloc(want);
    const fd = fs.openSync(file, 'r');
    try {
        fs.readSync(fd, buffer, 0, want, stat.size - want);
    } finally {
        fs.closeSync(fd);
    }
    let text = cleanText(buffer.toString('utf8'));
    let cutBySize = false;
    if (stat.size > want) {
        cutBySize = true;
        const nl = text.indexOf('\n');
        text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    const tail = tailText(text, limit);
    return { ...tail, truncated: cutBySize || tail.truncated, size: stat.size, mtimeMs: stat.mtimeMs };
}

function addSource(out, seen, label, file) {
    try {
        if (!file || !path.isAbsolute(file)) return;
        const stat = fs.statSync(file);
        if (!stat.isFile()) return;
        const real = fs.realpathSync(file);
        if (seen.has(real)) return;
        seen.add(real);
        out.push({ label, file: real, name: path.basename(real), size: stat.size, mtimeMs: stat.mtimeMs });
    } catch { /* 文件不存在 / 没权限：换下一个候选 */ }
}

/** 解析 supervisor 的 [program:xxx] 段；用每组自己的 SUPERVISOR_GROUP_NAME 找对应段。 */
function addSupervisorSources(out, seen) {
    const group = process.env.SUPERVISOR_GROUP_NAME;
    const processName = process.env.SUPERVISOR_PROCESS_NAME;
    if (!group && !processName) return;
    for (const dir of SUPERVISOR_DIRS) {
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const entry of entries) {
            if (!entry.isFile() || !/\.(ini|conf)$/i.test(entry.name)) continue;
            let text = '';
            try { text = fs.readFileSync(path.join(dir, entry.name), 'utf8'); } catch { continue; }
            let section = '';
            for (const line of text.split(/\r?\n/)) {
                const header = line.match(/^\s*\[program:([^\]]+)\]\s*$/);
                if (header) { section = header[1].trim(); continue; }
                if (/^\s*\[/.test(line)) { section = ''; continue; }
                if (!section || (section !== group && section !== processName)) continue;
                const kv = line.match(/^\s*(stdout_logfile|stderr_logfile)\s*=\s*(.+?)\s*$/);
                if (!kv) continue;
                const file = kv[2].trim().replace(/^["']|["']$/g, '');
                addSource(out, seen, kv[1] === 'stdout_logfile' ? 'stdout' : 'stderr', file);
            }
        }
    }
}

export function findLogSources() {
    const out = [];
    const seen = new Set();
    if (process.env.TT_ST_LOG) addSource(out, seen, 'console', process.env.TT_ST_LOG);
    if (process.env.TT_ST_ERR_LOG) addSource(out, seen, 'stderr', process.env.TT_ST_ERR_LOG);
    if (process.platform !== 'win32') {
        for (const fd of ['1', '2']) {
            try {
                const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
                if (path.isAbsolute(target) && !target.startsWith('/dev/')) addSource(out, seen, 'console', target);
            } catch { /* 没有 /proc 或 fd 已被重定向到管道：忽略 */ }
        }
        addSupervisorSources(out, seen);
    }
    return out;
}

/**
 * 读取酒馆控制台最近日志。
 * @param {{ lines?: number }} [options]
 */
export function readBackendLog({ lines = 300 } = {}) {
    const limit = Math.max(1, Math.min(1000, Math.trunc(Number(lines)) || 300));
    const fetchedAt = Date.now();
    const sources = findLogSources();
    if (sources.length) {
        const chunks = [];
        let lineCount = 0;
        let truncated = false;
        const perSourceLimit = Math.max(1, Math.floor(limit / sources.length));
        for (const source of sources) {
            const tail = readTailFile(source.file, perSourceLimit);
            chunks.push(`===== ${source.label} · ${source.name} =====\n${tail.text || '(暂无输出)'}`);
            lineCount += tail.lineCount;
            truncated ||= tail.truncated;
        }
        return {
            ok: true, mode: 'file', text: chunks.join('\n\n'), lineCount, lineLimit: limit, truncated, fetchedAt,
            sources: sources.map((source) => ({ label: source.label, name: source.name, size: source.size, mtimeMs: source.mtimeMs })),
        };
    }
    const tail = tailText(cleanText(captured), limit);
    const windows = process.platform === 'win32';
    return {
        ok: true, mode: 'capture', text: tail.text, lineCount: tail.lineCount, lineLimit: limit,
        truncated: tail.truncated, fetchedAt,
        sources: [{ label: windows ? 'console（加载后捕获）' : 'console（内存捕获）' }],
        note: windows
            ? 'Windows 的 开始.bat 不写日志文件，这里只能从 tavern-tools 插件加载后开始捕获，启动最开始几行看不到。'
            : '没有找到酒馆的日志文件，只显示 tavern-tools 加载后捕获的控制台输出。',
    };
}
