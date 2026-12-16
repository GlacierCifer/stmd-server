/** 官方原版归档自测：只读真实归档，不联网，不修改仓库。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadIndex, loadVersion, officialFile } from '../services/plugins/tavern-tools/originals.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const loaded = loadIndex('');
assert.equal(loaded.ok, true, 'upstream/index.json 应该存在且格式正确');
const versions = Object.keys(loaded.index.versions);
assert.ok(versions.length >= 14, `至少覆盖声明范围 14 个官方版本，当前 ${versions.length}`);

for (const version of versions) {
    const one = loadIndex('').index.versions[version];
    assert.match(version, /^1\.\d+\.\d+$/);
    assert.match(one.commit, /^[0-9a-f]{40}$/i, `${version} commit`);
    const archive = loadVersion('', version);
    assert.equal(archive.ok, true, `${version}: ${archive.reason || ''} ${archive.target || ''}`);
    assert.equal(archive.commit, one.commit);
    for (const target of Object.keys(archive.files)) {
        const file = officialFile('', version, target);
        assert.equal(file.ok, true, `${version} ${target}`);
        assert.equal(file.sha1, one.files[target].sha1);
        assert.equal(Buffer.byteLength(file.text, 'utf8'), one.files[target].size);
    }
}

const hashes = new Set(versions.map((v) => loaded.index.versions[v].archiveSha256));
assert.equal(hashes.size, versions.length, '每个版本的原版包必须唯一');

const compatibility = JSON.parse(fs.readFileSync(path.join(REPO, 'upstream', 'compatibility.json'), 'utf8'));
for (const version of versions) {
    const row = compatibility.versions[version];
    assert.ok(row, `${version} 缺少逐版本兼容表`);
    assert.deepEqual(row.missing, [], `${version} 有声明支持但不命中的补丁`);
    assert.deepEqual(row.verifiedPatches, row.promisedPatches, `${version} 官方归档上应全部命中已声明补丁`);
}

// 篡改一个字节必须被发现，不能静默使用。
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'stmd-originals-'));
try {
    fs.cpSync(path.join(REPO, 'upstream'), temp, { recursive: true });
    const sample = '1.19.1';
    const archivePath = path.join(temp, 'files', `${sample}.json.gz`);
    const bytes = fs.readFileSync(archivePath);
    bytes[Math.floor(bytes.length / 2)] ^= 0xff;
    fs.writeFileSync(archivePath, bytes);
    const bad = loadVersion('', sample, temp);
    assert.equal(bad.ok, false);
    assert.ok(['originals-archive-sha256-mismatch', 'originals-archive-corrupt'].includes(bad.reason), bad.reason);
    fs.cpSync(path.join(REPO, 'upstream', 'files'), path.join(temp, 'files'), { recursive: true, force: true });

    // 索引不能漏校验值，也不能用归档自带的 sha 自证。
    const indexFile = path.join(temp, 'index.json');
    const originalIndex = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    const missingDigest = structuredClone(originalIndex);
    delete missingDigest.versions[sample].archiveSha256;
    fs.writeFileSync(indexFile, JSON.stringify(missingDigest), 'utf8');
    assert.equal(loadIndex('', temp).ok, false, '缺少整包 SHA-256 的索引必须拒绝');

    const missingFileRecord = structuredClone(originalIndex);
    delete missingFileRecord.versions[sample].files['public/index.html'];
    fs.writeFileSync(indexFile, JSON.stringify(missingFileRecord), 'utf8');
    const incomplete = loadVersion('', sample, temp);
    assert.equal(incomplete.ok, false, '索引少列文件时不能放行');
    assert.equal(incomplete.reason, 'originals-file-set-mismatch');
} finally {
    fs.rmSync(temp, { recursive: true, force: true });
}

console.log(`originals: ${versions.length} 个版本全部通过；篡改检测通过`);
