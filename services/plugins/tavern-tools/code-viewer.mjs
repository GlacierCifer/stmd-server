/**
 * 实时后端：只读查看 SillyTavern 安装目录（ST_ROOT）里的服务端源码。
 *
 * 读的是当前运行中的这份酒馆源码（server.js / src/** 等），每次请求重新从磁盘读。
 * 只暴露白名单目录下的文本源码，拒绝路径穿越和符号链接逃逸；不含 data、config、secrets。
 */
import fs from 'node:fs';
import path from 'node:path';

const CODE_DIRS = ['src'];
const ROOT_FILES = [
    'server.js', 'plugins.js', 'recover.js', 'package.json', 'webpack.config.js',
    'index.d.ts', 'README.md', 'start.sh', 'start.bat', 'Update-Instructions.txt',
];
const TEXT_FILE_RE = /\.(mjs|cjs|js|ts|tsx|jsx|py|json|md|txt|sh|ps1|cmd|yaml|yml|toml|conf|service|in|html|css)$/i;
const MAX_FILES = 500;
const MAX_BYTES = 1024 * 1024;
const MAX_CONTENT = 300000;

function allowedRelative(rel) {
    const normalized = String(rel || '').replace(/\\/g, '/');
    if (!normalized || normalized.length > 500 || normalized.includes('\0')) return '';
    if (normalized.startsWith('/') || /^[a-z]:/i.test(normalized)) return '';
    const parts = normalized.split('/').filter(Boolean);
    if (parts.some((part) => part === '..' || part === '.')) return '';
    if (ROOT_FILES.includes(normalized)) return normalized;
    if (parts.length < 2 || !CODE_DIRS.includes(parts[0])) return '';
    if (!TEXT_FILE_RE.test(parts[parts.length - 1]) || /\.bak/i.test(parts[parts.length - 1])) return '';
    return parts.join('/');
}

export function listCodeFiles(root) {
    const files = [];
    const walk = (absDir, relDir) => {
        if (files.length >= MAX_FILES) return;
        let entries = [];
        try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
            if (files.length >= MAX_FILES) break;
            if (entry.name === 'node_modules' || entry.name === '__pycache__' || entry.name === '.git') continue;
            const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
            const abs = path.join(absDir, entry.name);
            if (entry.isDirectory()) {
                walk(abs, rel);
                continue;
            }
            if (!entry.isFile() || !TEXT_FILE_RE.test(entry.name) || /\.bak/i.test(entry.name)) continue;
            try {
                const stat = fs.statSync(abs);
                files.push({ path: rel, size: stat.size, mtimeMs: stat.mtimeMs });
            } catch { /* 文件刚被挪走也不影响其它文件 */ }
        }
    };
    for (const dir of CODE_DIRS) walk(path.join(root, dir), dir);
    for (const name of ROOT_FILES) {
        try {
            const stat = fs.statSync(path.join(root, name));
            if (stat.isFile()) files.push({ path: name, size: stat.size, mtimeMs: stat.mtimeMs });
        } catch { /* optional */ }
    }
    files.sort((a, b) => a.path.localeCompare(b.path, 'en', { numeric: true }));
    return files.slice(0, MAX_FILES);
}

export function readCodeFile(root, rel) {
    const normalized = allowedRelative(rel);
    if (!normalized) return { ok: false, reason: 'not-exposed' };
    const rootAbs = path.resolve(root);
    const abs = path.resolve(rootAbs, normalized);
    if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) return { ok: false, reason: 'not-exposed' };
    try {
        const realRoot = fs.realpathSync(rootAbs);
        const realAbs = fs.realpathSync(abs);
        if (!realAbs.startsWith(realRoot + path.sep)) return { ok: false, reason: 'not-exposed' };
        const stat = fs.statSync(realAbs);
        if (!stat.isFile()) return { ok: false, reason: 'not-file' };
        if (stat.size > MAX_BYTES) return { ok: false, reason: 'file-too-large', size: stat.size };
        const content = fs.readFileSync(realAbs, 'utf8');
        return {
            ok: true,
            path: normalized,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            content: content.slice(0, MAX_CONTENT),
            truncated: content.length > MAX_CONTENT,
        };
    } catch {
        return { ok: false, reason: 'not-found' };
    }
}
