/**
 * 启动钩子：在酒馆加载之前装上「运行时补丁」。
 *
 * 用法（supervisor 启动命令改成这样）：
 *   node --import file:///path/to/boot/register.mjs server.js
 *
 * - 前端文件：包一层 express.static，按请求在内存里打补丁；
 * - 服务端文件：注册 ESM loader，在 load 阶段改源码。
 * 磁盘上永远是原版；去掉 --import 或设 TT_PATCHES=off 就完全回到原版。
 *
 * 注意：这个文件放在酒馆目录之外，依赖（express）从酒馆的 node_modules 解析；
 * 任何一步失败都只告警、不阻断酒馆启动。
 */
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { register } from 'node:module';
import * as engine from './engine.mjs';

const ROOT = engine.engineInfo.ROOT;
const requireFromST = createRequire(path.join(ROOT, 'package.json'));

let express = null;
try {
    express = requireFromST('express');
} catch (error) {
    console.warn('[tt-patches] 无法从酒馆目录解析 express，前端补丁跳过（服务端补丁仍尝试）', error?.message);
}

if (express?.static) {
    const originalStatic = express.static;
    express.static = function patchedStatic(root, options) {
        const original = originalStatic.call(express, root, options);
        const normalizedRoot = path.resolve(root);

        return function runtimePatchMiddleware(req, res, next) {
            try {
                if (req.method !== 'GET') return original(req, res, next);
                const urlPath = decodeURIComponent(String(req.path || ''));
                const filePath = path.resolve(path.join(normalizedRoot, urlPath));
                if (!filePath.startsWith(normalizedRoot + path.sep)) return original(req, res, next);

                const list = engine.frontendPatchesFor(filePath);
                if (!list.length) return original(req, res, next);

                const text = engine.readPatchedFile(filePath, list);
                if (text == null) return original(req, res, next);

                // 保持酒馆原本的缓存语义（static 配的是 1 小时），否则每次打开都重下 2 MB
                const etag = '"' + createHash('sha1').update(text).digest('hex').slice(0, 20) + '"';
                res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
                res.setHeader('Cache-Control', 'public, max-age=3600');
                res.setHeader('ETag', etag);
                if (req.headers['if-none-match'] === etag) {
                    res.statusCode = 304;
                    return res.end();
                }
                res.end(text);
            } catch (error) {
                console.warn('[tt-patches] 前端补丁失败，回退原文件', error);
                next();
            }
        };
    };
}

try {
    register('./loader.mjs', import.meta.url);
} catch (error) {
    console.warn('[tt-patches] 服务端 loader 注册失败', error?.message);
}

// 给后端插件（tavern-tools）用：/runtime-patches 路由读写开关、查询状态
try {
    globalThis.__ttPatchesActive = true;
    globalThis.__ttEngine = engine;
} catch { /* ignore */ }

console.log('[tt-patches] 运行时补丁已挂载，补丁目录:', engine.engineInfo.PATCH_DIR);
