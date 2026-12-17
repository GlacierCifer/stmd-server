/**
 * 合并后的头像模块（主插件内置）优先使用显式 env / 主插件 ctx 的 Python；
 * 独立 CLI 没有 ctx 时读取安装器写入 ROOT/state/avatar-python.txt 的记录。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stmd-avatar-python-'));
const pluginDir = path.join(tmp, 'services', 'plugins', 'tavern-tools', 'avatar');
fs.cpSync(path.join(repo, 'services', 'plugins', 'tavern-tools', 'avatar'), pluginDir, { recursive: true });
const entry = pathToFileURL(path.join(pluginDir, 'index.mjs')).href;

function readPython(env) {
    return execFileSync(process.execPath, ['--input-type=module', '-e',
        `import { python } from ${JSON.stringify(entry)}; console.log(python());`,
    ], { encoding: 'utf8', env: { ...process.env, ...env } }).trim();
}

try {
    const cleanEnv = { ...process.env };
    delete cleanEnv.TT_AVATAR_PY;
    delete cleanEnv.TT_PYTHON;
    // execFileSync env 不能删除父进程已继承项，用空字符串覆盖即可让 || 回退到文件。
    const noEnv = { TT_AVATAR_PY: '', TT_PYTHON: '' };
    const hinted = process.platform === 'win32' ? 'C:\\fake-pillow\\python.exe' : '/fake-pillow/python';
    fs.mkdirSync(path.join(tmp, 'state'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'state', 'avatar-python.txt'), `${hinted}\n`);
    assert.equal(readPython(noEnv), hinted, '有安装器提示时必须直接用它');
    assert.equal(readPython({ ...noEnv, TT_AVATAR_PY: '/override/python' }), '/override/python', '显式 env 仍应优先');
    fs.rmSync(path.join(tmp, 'state', 'avatar-python.txt'));
    assert.ok(typeof readPython(noEnv) === 'string' && readPython(noEnv).length > 0, '旧版没写提示文件时仍能回退到候选解释器');
    console.log('avatar python\n  ok   优先安装器记录的 Python，显式环境变量仍优先');
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}
