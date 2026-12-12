/**
 * ESM loader：在 load 阶段改写服务端文件（src/**）。
 * 补丁在内存里生效，磁盘不留痕；锚点不匹配就跳过（fail-safe）。
 */
import { fileURLToPath } from 'node:url';
import * as engine from './engine.mjs';

export async function load(url, context, nextLoad) {
    if (!url.startsWith('file:')) return nextLoad(url, context);
    let filePath;
    try {
        filePath = fileURLToPath(url);
    } catch {
        return nextLoad(url, context);
    }
    const list = engine.serverPatchesFor(filePath);
    if (!list.length) return nextLoad(url, context);

    const result = await nextLoad(url, context);
    const source = typeof result.source === 'string'
        ? result.source
        : Buffer.from(result.source).toString('utf8');
    const patched = engine.applyAll(source, list);
    console.log('[tt-patches] 服务端补丁生效:', list.map((p) => p.id).join(', '), '→', filePath);
    return { ...result, format: 'module', source: patched, shortCircuit: true };
}
