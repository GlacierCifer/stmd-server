/**
 * 补丁 × 酒馆版本 审计工具。
 *
 * 用途：酒馆升级后，把各个版本的原版源码放在一个目录里，跑一遍就知道每个补丁还能不能命中，
 * 并生成 / 更新每个补丁 meta.json 里的 `supports`（已审计的版本范围）。
 *
 *   node tools/audit-patches.mjs --src /path/to/stsrc
 *   node tools/audit-patches.mjs --src /path/to/stsrc --write     # 把结果写回 meta.json
 *
 * `--src` 目录结构：<src>/<版本>/<target 原路径>，例如
 *   /data/stsrc/1.19.1/public/script.js
 *   /data/stsrc/1.19.1/src/util.js
 * 版本目录名就是版本号。
 *
 * 判定方式与线上引擎一致：按目标文件分组、多轮累积应用（补丁之间有顺序依赖）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

const args = process.argv.slice(2);
const argOf = (name, fallback = '') => {
    const i = args.indexOf(name);
    return i === -1 ? fallback : (args[i + 1] ?? fallback);
};
const SRC = path.resolve(argOf('--src', ''));
const WRITE = args.includes('--write');

if (!SRC || !fs.existsSync(SRC)) {
    console.error('用法：node tools/audit-patches.mjs --src <包含各版本源码的目录> [--write]');
    process.exit(2);
}

// 让引擎去读我们仓库里的补丁；TT_ST 只用于定位 public/ 前缀，审计时不需要真实酒馆
process.env.TT_PATCH_DIR = path.join(REPO, 'patches');
process.env.TT_PATCH_STATE = path.join(REPO, '.audit-state.json');
const { patches, applyPatch } = await import(pathToFileURL(path.join(REPO, 'services/plugins/tavern-tools/boot/engine.mjs')).href);

const versions = fs.readdirSync(SRC, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^\d+\.\d+/.test(d.name))
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

if (!versions.length) {
    console.error('目录里没有版本子目录（应形如 1.19.1/）');
    process.exit(2);
}

const list = patches();
const byTarget = new Map();
for (const p of list) {
    if (!byTarget.has(p.target)) byTarget.set(p.target, []);
    byTarget.get(p.target).push(p);
}

/** 一个版本下，每个补丁是否命中（与引擎相同的多轮累积算法）。 */
function auditVersion(version) {
    const ok = new Set();
    for (const [target, group] of byTarget) {
        const file = path.join(SRC, version, target);
        if (!fs.existsSync(file)) continue;
        let text = fs.readFileSync(file, 'utf8');
        const done = new Set();
        for (let pass = 0; pass < 4; pass += 1) {
            let changed = false;
            for (const p of group) {
                if (done.has(p.id)) continue;
                const before = text;
                try {
                    const out = applyPatch(text, p);
                    if (!out.ok) continue;
                    text = out.text;
                    done.add(p.id);
                    if (text !== before) changed = true;
                } catch { /* 锚点异常按不命中处理 */ }
            }
            if (!changed) break;
        }
        for (const id of done) ok.add(id);
    }
    return ok;
}

const results = new Map(versions.map((v) => [v, auditVersion(v)]));

/** 把命中的版本压成连续区间："1.16.0-1.19.1"，不相邻就分段。 */
function toRanges(versionList, hitSet) {
    const ranges = [];
    let start = null;
    let prev = null;
    for (const v of versionList) {
        if (hitSet.has(v)) {
            if (start === null) start = v;
            prev = v;
        } else if (start !== null) {
            ranges.push(start === prev ? start : `${start}-${prev}`);
            start = null;
            prev = null;
        }
    }
    if (start !== null) ranges.push(start === prev ? start : `${start}-${prev}`);
    return ranges;
}

const width = Math.max(...versions.map((v) => v.length));
console.log('审计版本：' + versions.join(', ') + '\n');
console.log('补丁'.padEnd(32) + '命中');
for (const v of versions) console.log(' '.repeat(32) + v.padEnd(width + 2) + (results.get(v).size + '/' + list.length));

console.log('\n每个补丁的已审计范围：');
const summary = [];
for (const p of list) {
    const hits = versions.filter((v) => results.get(v).has(p.id));
    const ranges = toRanges(versions, new Set(hits));
    summary.push({ id: p.id, target: p.target, ranges, hunks: p.hunks.length, missing: list.length });
    console.log(p.id.padEnd(32) + (ranges.length ? ranges.join(' , ') : '（所有版本都不命中，考虑删除）'));
}

if (WRITE) {
    for (const item of summary) {
        const dirs = fs.readdirSync(path.join(REPO, 'patches'));
        for (const group of dirs) {
            const dir = path.join(REPO, 'patches', group, item.id);
            const metaPath = path.join(dir, 'meta.json');
            if (!fs.existsSync(metaPath)) continue;
            const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
            meta.supports = item.ranges;
            fs.writeFileSync(metaPath, JSON.stringify(meta, null, 4) + '\n', 'utf8');
            console.log('已写入', path.relative(REPO, metaPath));
        }
    }
} else {
    console.log('\n（加 --write 可写回各补丁 meta.json 的 supports 字段）');
}

