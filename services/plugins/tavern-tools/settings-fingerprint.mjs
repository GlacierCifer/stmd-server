/**
 * 设置响应指纹：回答「这次的 /api/settings/get 会不会和上次返回同一份东西」。
 *
 * 为什么需要它：设置响应是整包（几百 KB 到 ~1 MB gzip），冷启动每台设备都要拉一次。
 * 想在浏览器里跨会话复用，就必须能**廉价地**判断「服务端内容有没有变」——指纹没变就用缓存，
 * 变了就重新拉。这就是 /settings/hash 的后端实现。
 *
 * 设计约束（改之前先读）：
 *   1. **宁可误报变化，不可漏报**。误报 = 多下一次（只是没省到）；漏报 = 浏览器拿到旧设置，
 *      接着用旧设置去覆盖磁盘 —— 那是真丢数据。所以指纹覆盖所有会进响应的输入：
 *      用户 settings.json 的内容、各预设/主题/世界书目录里的**文件内容**（世界书只看名字）、
 *      酒馆处理响应的源码本身、以及 config.yaml（开关也会进响应）。
 *   2. 不写盘、不加锁、不缓存结果：每次算一次约 10–30 ms（大头是读 4.5 MB 的 settings.json）。
 *   3. 按请求用户算（`request.user.directories`），多用户各算各的；内容不同 → 指纹不同。
 *   4. 目录不存在 / 文件读不到一律跳过，不抛错：少一个目录最多是「指纹变松」，
 *      由第 1 条里「源码哈希 + 版本号」兜底。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

/**
 * 指纹格式版本：改了下面的算法或覆盖范围就 +1。
 * 它进哈希，所以升级后所有客户端缓存会自动失效一次（一次多下载，换正确性）。
 */
export const FORMAT = 'stmd-settings-fp-1';

/** 会进入 /api/settings/get 响应的目录（与 src/endpoints/settings.js 的读取列表一一对应）。 */
export const DIR_KEYS = [
    'openAI_Settings',
    'novelAI_Settings',
    'textGen_Settings',
    'koboldAI_Settings',
    'worlds',
    'themes',
    'movingUI',
    'quickreplies',
    'instruct',
    'context',
    'sysprompt',
    'reasoning',
];

function sha1(data) {
    return createHash('sha1').update(data).digest('hex');
}

/** 文件内容 sha1；不存在/读不到返回 'missing'（这是合法状态，不算错）。 */
function fileDigest(file) {
    try {
        return sha1(fs.readFileSync(file));
    } catch {
        return 'missing';
    }
}

/**
 * 目录清单。
 *
 * 为什么用**内容 sha1**、不用 mtime：实测酒馆启动时 quick-reply 扩展会把
 * `QuickReplies/*.json` 原样重写一遍（内容一字不差、mtime 变了）。
 * 要是按 mtime 算，每次冷启动指纹都会变 → 缓存永远命中不了，这个功能就白做了。
 * 内容哈希的代价是每次启动多读几十个预设/主题 JSON（这里约 150 个小文件，几毫秒），
 * 换来的是「只有内容真变了才失效」——这正好是缓存该有的语义。
 *
 * `worlds` 例外：设置响应里只有世界书的**文件名**（world_names），不读内容，
 * 所以按名字算就够；世界书文件可能有几十 MB，不能为了哈希全读一遍。
 */
function dirListing(key, dir) {
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true }).filter((item) => item.isFile() && !item.name.startsWith('.'));
    } catch {
        return null;
    }
    const rows = entries.map((item) => {
        if (key === 'worlds') return item.name;
        return `${item.name}:${fileDigest(path.join(dir, item.name))}`;
    });
    return rows.sort((a, b) => a.localeCompare(b));
}

function stVersionOf(stRoot) {
    try {
        return String(JSON.parse(fs.readFileSync(path.join(stRoot, 'package.json'), 'utf8')).version || '').trim();
    } catch {
        return '';
    }
}

/**
 * 算一次指纹。
 *
 * @param {Record<string,string>} directories 酒馆的 request.user.directories
 * @param {{stRoot?: string, settingsFile?: string, now?: () => number}} options
 * @returns {{format:string, hash:string, stVersion:string, handler:string,
 *            files:number, dirs:Array<{key:string,count:number,missing?:boolean}>, at:number}}
 */
export function fingerprint(directories, { stRoot = '', now = () => Date.now() } = {}) {
    const dirs = directories || {};
    const stVersion = stRoot ? stVersionOf(stRoot) : '';
    // 酒馆处理这个响应的源码：升级酒馆后它变了，旧缓存必须作废。
    const handler = stRoot ? fileDigest(path.join(stRoot, 'src', 'endpoints', 'settings.js')) : '';
    // config.yaml 里的开关（enable_accounts / extensions.enabled / performance.requestCompression…）
    // 也会进响应，改配置后必须让旧缓存失效。
    const config = stRoot ? fileDigest(path.join(stRoot, 'config.yaml')) : 'missing';
    const settingsFile = path.join(String(dirs.root || ''), 'settings.json');
    const settingsDigest = dirs.root ? fileDigest(settingsFile) : 'missing';

    const hash = createHash('sha1');
    hash.update(`${FORMAT}\n`);
    hash.update(`st=${stVersion}\n`);
    hash.update(`handler=${handler}\n`);
    hash.update(`config=${config}\n`);
    hash.update(`settings=${settingsDigest}\n`);

    const report = [];
    let files = 0;
    for (const key of DIR_KEYS) {
        const dir = dirs[key];
        const listing = dir ? dirListing(key, dir) : null;
        if (!listing) {
            report.push({ key, count: 0, missing: true });
            hash.update(`dir:${key}=missing\n`);
            continue;
        }
        files += listing.length;
        report.push({ key, count: listing.length });
        hash.update(`dir:${key}=${listing.join(',')}\n`);
    }

    return {
        format: FORMAT,
        hash: hash.digest('hex'),
        stVersion,
        handler,
        config,
        files,
        dirs: report,
        at: now(),
    };
}
