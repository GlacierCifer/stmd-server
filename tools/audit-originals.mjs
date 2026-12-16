/**
 * 用 upstream/ 里的官方原版逐版本核对 meta.supports：
 * “声明支持”必须在该精确版本的官方原版上真的能套上，不能只靠数字区间推断。
 *
 *   node tools/audit-originals.mjs            # 只检查并打印
 *   node tools/audit-originals.mjs --write    # 写 upstream/compatibility.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadIndex, loadVersion } from '../services/plugins/tavern-tools/originals.mjs';
import { applyPatch, inRange } from '../services/plugins/tavern-tools/boot/engine.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRITE = process.argv.includes('--write');
const metas = [];
for (const group of fs.readdirSync(path.join(REPO, 'patches'), { withFileTypes: true })) {
    if (!group.isDirectory()) continue;
    for (const item of fs.readdirSync(path.join(REPO, 'patches', group.name), { withFileTypes: true })) {
        if (!item.isDirectory()) continue;
        const dir = path.join(REPO, 'patches', group.name, item.name);
        if (!fs.existsSync(path.join(dir, 'meta.json'))) continue;
        const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
        const hunks = [];
        for (let i = 0; ; i += 1) {
            const before = path.join(dir, `hunk-${i}.before.txt`);
            const after = path.join(dir, `hunk-${i}.after.txt`);
            if (!fs.existsSync(before) || !fs.existsSync(after)) break;
            hunks.push({ before: fs.readFileSync(before, 'utf8'), after: fs.readFileSync(after, 'utf8') });
        }
        if (meta.target && hunks.length) metas.push({
            id: meta.id || item.name, target: String(meta.target), hunks,
            supports: Array.isArray(meta.supports) ? meta.supports : [],
        });
    }
}
metas.sort((a, b) => a.target.localeCompare(b.target) || a.id.localeCompare(b.id));

const index = loadIndex('');
if (!index.ok) {
    console.error(index.reason);
    process.exit(2);
}
const versions = {};
let missingTotal = 0;
for (const [version, record] of Object.entries(index.index.versions).sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))) {
    const archived = loadVersion('', version);
    if (!archived.ok) {
        console.error(`${version}: 原版归档不可用：${archived.reason}`);
        process.exit(2);
    }
    const hit = new Set();
    for (const target of [...new Set(metas.map((m) => m.target))]) {
        if (!archived.files[target]) continue;
        let text = archived.files[target].text;
        const done = new Set();
        for (let pass = 0; pass < 4; pass += 1) {
            let changed = false;
            for (const patch of metas.filter((m) => m.target === target)) {
                if (done.has(patch.id)) continue;
                const result = applyPatch(text, patch);
                if (!result.ok) continue;
                if (result.text !== text) changed = true;
                text = result.text;
                done.add(patch.id);
            }
            if (!changed) break;
        }
        for (const id of done) hit.add(id);
    }
    const promised = metas.filter((m) => m.supports.some((range) => inRange(version, range)));
    const missing = promised.filter((m) => !hit.has(m.id)).map((m) => m.id);
    missingTotal += missing.length;
    versions[version] = {
        commit: record.commit,
        promisedPatches: promised.map((m) => m.id).sort(),
        verifiedPatches: promised.filter((m) => hit.has(m.id)).map((m) => m.id).sort(),
        missing,
    };
    console.log(`${version}: 声明 ${promised.length} 个 · 实测命中 ${promised.length - missing.length} 个${missing.length ? ' · 缺失 ' + missing.join(',') : ''}`);
}
if (missingTotal) {
    console.error(`\n有 ${missingTotal} 个“声明支持但实际不命中”，必须修正 meta.supports 或适配补丁。`);
    process.exitCode = 1;
} else if (WRITE) {
    const out = {
        schema: 1,
        note: '按精确官方版本的归档原版验证；compatibility 只说明锚点可命中，不替代功能测试。',
        source: index.index.source,
        versions,
    };
    fs.writeFileSync(path.join(REPO, 'upstream', 'compatibility.json'), JSON.stringify(out, null, 2) + '\n');
    console.log('\n已写 upstream/compatibility.json');
}
