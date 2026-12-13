/**
 * 卡顿日志（长线）：
 * - 前端只上报「慢事件」：longtask（>120ms）、慢请求（>1.5s）、启动耗时；
 * - 按天存 JSONL，不写数据库，重启不丢；
 * - 查询时按「功能」聚合排名：总耗时越久越靠前，附次数 / 中位 / 最慢 / 最近。
 */
import fs from 'node:fs';
import path from 'node:path';
import * as safeFs from './safeFs.mjs';

let DIR = process.env.TT_TELEMETRY_DIR || '/opt/tavern-tools/telemetry';
const MAX_BATCH = 300;

/** 由插件在 init 时按真实安装目录覆盖（手动安装 / Windows 不在 /opt）。 */
export function configure(dir) {
    if (dir) DIR = dir;
}

function ensureDir() {
    fs.mkdirSync(DIR, { recursive: true });
}

function fileFor(day) {
    return path.join(DIR, `${day}.jsonl`);
}

function dayKey(ms) {
    return new Date(ms).toISOString().slice(0, 10);
}

function listFiles(days) {
    try {
        ensureDir();
        const cutoff = Date.now() - days * 86400_000;
        return fs.readdirSync(DIR)
            .filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
            .map((f) => ({ f, t: Date.parse(f.slice(0, 10) + 'T00:00:00Z') }))
            .filter((x) => x.t >= cutoff)
            .map((x) => path.join(DIR, x.f));
    } catch {
        return [];
    }
}

/** 写入一批事件；只保留需要的字段，防脏数据把文件撑大。 */
export function ingest(events) {
    if (!Array.isArray(events) || !events.length) return { accepted: 0 };
    ensureDir();
    const buckets = new Map();
    let accepted = 0;
    for (const raw of events.slice(0, MAX_BATCH)) {
        const t = Number(raw?.t) || Date.now();
        const dur = Math.round(Number(raw?.dur) || 0);
        const type = String(raw?.type || 'unknown').slice(0, 24);
        const feature = String(raw?.feature || '未知').slice(0, 64);
        const detail = String(raw?.detail || '').slice(0, 160);
        if (dur <= 0 && type !== 'startup') continue;
        const day = dayKey(t);
        if (!buckets.has(day)) buckets.set(day, []);
        buckets.get(day).push({ t, type, dur, feature, detail });
        accepted += 1;
    }
    for (const [day, rows] of buckets) {
        safeFs.appendFileSync(fileFor(day), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', { label: 'telemetry' });
    }
    return { accepted };
}

function percentile(sorted, p) {
    if (!sorted.length) return 0;
    const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * (sorted.length - 1)));
    return sorted[idx];
}

/** 按功能聚合，按总耗时降序。 */
export function rank({ days = 30, limit = 50 } = {}) {
    const groups = new Map();
    for (const file of listFiles(days)) {
        let text = '';
        try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
        for (const line of text.split('\n')) {
            if (!line.trim()) continue;
            let row;
            try { row = JSON.parse(line); } catch { continue; }
            const key = `${row.type}|${row.feature}`;
            if (!groups.has(key)) groups.set(key, { type: row.type, feature: row.feature, durs: [], total: 0, last: 0, details: new Map() });
            const g = groups.get(key);
            g.durs.push(row.dur);
            g.total += row.dur;
            g.last = Math.max(g.last, row.t);
            if (row.detail) g.details.set(row.detail, (g.details.get(row.detail) || 0) + 1);
        }
    }
    const list = [...groups.values()].map((g) => {
        const sorted = g.durs.slice().sort((a, b) => a - b);
        return {
            type: g.type,
            feature: g.feature,
            count: g.durs.length,
            totalMs: g.total,
            medianMs: percentile(sorted, 50),
            p95Ms: percentile(sorted, 95),
            maxMs: sorted[sorted.length - 1] || 0,
            lastAt: g.last,
            topDetail: [...g.details.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '',
        };
    }).sort((a, b) => b.totalMs - a.totalMs).slice(0, Math.max(1, Math.min(200, limit)));
    return { days, total: list.length, list };
}

/** 最近的原始事件，给人看证据用。 */
export function raw({ days = 7, limit = 200 } = {}) {
    const rows = [];
    for (const file of listFiles(days)) {
        let text = '';
        try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
        for (const line of text.split('\n')) {
            if (!line.trim()) continue;
            try { rows.push(JSON.parse(line)); } catch { /* skip */ }
        }
    }
    rows.sort((a, b) => b.t - a.t);
    return { days, list: rows.slice(0, Math.max(1, Math.min(1000, limit))) };
}

export function stats() {
    const files = listFiles(3650);
    let bytes = 0;
    for (const f of files) {
        try { bytes += fs.statSync(f).size; } catch { /* skip */ }
    }
    return { dir: DIR, files: files.length, bytes };
}

