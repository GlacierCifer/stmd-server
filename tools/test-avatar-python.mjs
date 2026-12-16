/**
 * 头像插件不能依赖 tavern-tools 先加载来设置 TT_PYTHON。
 * 这里在隔离副本里验证：安装器写入的 python-path.txt 能直接决定解释器，env 显式指定仍优先。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stmd-avatar-python-'));
const pluginDir = path.join(tmp, 'tavern-avatar');
fs.cpSync(path.join(repo, 'services', 'plugins', 'tavern-avatar'), pluginDir, { recursive: true });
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
    fs.writeFileSync(path.join(pluginDir, 'python-path.txt'), `${hinted}\n`);
    assert.equal(readPython(noEnv), hinted, '有安装器提示时必须直接用它，不等 tavern-tools 加载');
    assert.equal(readPython({ ...noEnv, TT_AVATAR_PY: '/override/python' }), '/override/python', '显式 env 仍应优先');
    fs.rmSync(path.join(pluginDir, 'python-path.txt'));
    assert.ok(typeof readPython(noEnv) === 'string' && readPython(noEnv).length > 0, '旧版没写提示文件时仍能回退到候选解释器');
    console.log('avatar python\n  ok   优先安装器记录的解释器，不依赖 tavern-tools 加载顺序');
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}
