/**
 * 生成受信的官方原版存档：upstream/index.json + upstream/files/<version>.json.gz。
 *
 * 数据只来自官方仓库的**确切提交**（version -> tag -> commit -> git blob），不手工保存。
 * 只收各补丁 meta.target 的并集，不镜像整个酒馆。
 *
 * 用法：
 *   node tools/build-originals.mjs --repo D:/path/to/SillyTavern-official \
 *       --from 1.12.14 --to 1.19.1
 *
 * `--repo` 应是官方 SillyTavern 的 git 仓库（可无检出/部分克隆，只要 `git show <commit>:<path>`
 * 能读到对象）。生成前会校验 package.json.version == 标签版本。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const SOURCE = 'https://github.com/SillyTavern/SillyTavern';
const args = process.argv.slice(2);
const argOf = (name, fallback = '') => {
    const i = args.indexOf(`--${name}`);
    return i === -1 ? fallback : (args[i + 1] ?? fallback);
};
const ST_REPO = path.resolve(argOf('repo', ''));
const OUT = path.resolve(argOf('out', path.join(REPO, 'upstream')));
const FROM = argOf('from', '');
const TO = argOf('to', '');

if (!ST_REPO || !fs.existsSync(ST_REPO)) {
    console.error('用法：node tools/build-originals.mjs --repo <官方 SillyTavern git 仓库> [--from 1.12.14 --to 1.19.1] [--out upstream]');
    process.exit(2);
}

const sha1 = (text) => createHash('sha1').update(text, 'utf8').digest('hex');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const runGit = (gitArgs, encoding = 'utf8') => spawnSync('git', ['-C', ST_REPO, ...gitArgs], {
    encoding,
    maxBuffer: 32 * 1024 * 1024,
});
const semver = (v) => {
    if (!/^\d+\.\d+\.\d+$/.test(v)) return null;
    return v.split('.').map(Number);
};
const cmp = (a, b) => {
    for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] - b[i];
    return 0;
};

// 目标并集直接来自补丁元数据，避免“清单说会改、归档漏存”。
const patchMetas = [];
const patchesRoot = path.join(REPO, 'patches');
for (const group of fs.existsSync(patchesRoot) ? fs.readdirSync(patchesRoot, { withFileTypes: true }) : []) {
    if (!group.isDirectory()) continue;
    for (const id of fs.readdirSync(path.join(patchesRoot, group.name), { withFileTypes: true })) {
        if (!id.isDirectory()) continue;
        const metaFile = path.join(patchesRoot, group.name, id.name, 'meta.json');
        if (!fs.existsSync(metaFile)) continue;
        const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
        if (meta.target) patchMetas.push({ group: group.name, id: id.name, target: String(meta.target) });
    }
}
const targets = [...new Set(patchMetas.map((p) => p.target))].sort();
if (!targets.length) {
    console.error('没有找到任何补丁目标');
    process.exit(2);
}

const listed = runGit(['tag', '--list']);
if (listed.status !== 0) {
    console.error('无法读取官方仓库标签：' + (listed.stderr || listed.error?.message || ''));
    process.exit(2);
}
const lower = FROM ? semver(FROM) : null;
const upper = TO ? semver(TO) : null;
if ((FROM && !lower) || (TO && !upper)) {
    console.error('--from / --to 需要 x.y.z 形式');
    process.exit(2);
}
const tags = listed.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).filter((v) => semver(v))
    .filter((v) => (!lower || cmp(semver(v), lower) >= 0) && (!upper || cmp(semver(v), upper) <= 0))
    .sort((a, b) => cmp(semver(a), semver(b)));
if (!tags.length) {
    console.error('指定范围内没有标签');
    process.exit(2);
}

const versions = {};
const filesDir = path.join(OUT, 'files');
fs.mkdirSync(filesDir, { recursive: true });

for (const tag of tags) {
    const commit = runGit(['rev-list', '-n', '1', `refs/tags/${tag}`]).stdout.trim();
    if (!/^[0-9a-f]{40}$/i.test(commit)) {
        console.error(`取不到 ${tag} 的提交`);
        process.exitCode = 1;
        break;
    }
    const pkg = runGit(['show', `${commit}:package.json`]);
    if (pkg.status !== 0) {
        console.error(`${tag}: 读不到 package.json，跳过`);
        process.exitCode = 1;
        break;
    }
    let pkgVersion = '';
    try { pkgVersion = String(JSON.parse(pkg.stdout).version || ''); } catch { /* 下面报错 */ }
    if (pkgVersion !== tag) {
        console.error(`${tag}: package.json 版本是 ${pkgVersion || '(读不出)'}，不是同一版本；不生成该版存档`);
        process.exitCode = 1;
        break;
    }

    const files = {};
    const absent = [];
    for (const target of targets) {
        const shown = runGit(['show', `${commit}:${target}`]);
        if (shown.status !== 0) {
            // 路径不存在是正常的“这个版本还没有该文件”；git 读对象失败则整体中止，不能把故障写成 absent。
            const exists = runGit(['cat-file', '-e', `${commit}:${target}`]);
            if (exists.status !== 0) {
                absent.push(target);
                continue;
            }
            console.error(`${tag}: 读取 ${target} 失败：${shown.stderr || shown.error?.message || ''}`);
            process.exitCode = 1;
            break;
        }
        const text = shown.stdout;
        files[target] = { sha1: sha1(text), size: Buffer.byteLength(text, 'utf8'), text };
    }
    if (process.exitCode) break;

    const archive = {
        format: 1,
        version: tag,
        tag,
        commit,
        source: SOURCE,
        files,
        absent,
    };
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(archive), 'utf8'), { level: 9 });
    const filename = `files/${tag}.json.gz`;
    fs.writeFileSync(path.join(OUT, filename), gz);
    versions[tag] = {
        tag,
        commit,
        archive: filename,
        archiveSha256: sha256(gz),
        archiveBytes: gz.length,
        files: Object.fromEntries(Object.entries(files).map(([target, item]) => [target, { sha1: item.sha1, size: item.size }])),
        absent,
    };
    console.log(`${tag}: ${commit.slice(0, 10)} · ${Object.keys(files).length} 个文件 · ${(gz.length / 1024).toFixed(0)} KB`);
}

if (!process.exitCode) {
    const index = {
        schema: 1,
        source: SOURCE,
        note: '官方源文件的不可变快照，仅用于恢复原版；不代表补丁已适配。',
        versions,
    };
    fs.writeFileSync(path.join(OUT, 'index.json'), JSON.stringify(index, null, 2) + '\n');
    console.log(`\n写入 ${path.relative(REPO, path.join(OUT, 'index.json'))}，共 ${Object.keys(versions).length} 个版本`);
    console.log('下一步：node tools/audit-originals.mjs --write  # 逐版本核对并更新 upstream/compatibility.json');
}
