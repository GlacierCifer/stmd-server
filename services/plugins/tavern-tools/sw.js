/* tavern-tools：设置响应的跨会话缓存（Service Worker）。
 *
 * 解决什么：每次冷启动酒馆都会 POST /api/settings/get，整包几百 KB 到 ~1 MB（gzip）。
 * 内容没变时这份下载是白花的。这里把上一次的**完整响应文本**缓存下来，
 * 下次启动先花一个小请求向后端要「内容指纹」：
 *   - 指纹一致 → 直接用缓存，不再下载整包；
 *   - 指纹不同 / 后端不可用 / 任何异常 → 照常走网络，并把新响应连同新指纹存起来。
 *
 * 为什么必须是 Service Worker：酒馆在扩展加载**之前**就发了第一个 settings/get
 * （实测 1.19.1：第一次 ~992 ms，扩展模块到 ~1742 ms 才求值），
 * 所以扩展里包 window.fetch 永远拦不到这一次；只有 SW 能在这个请求发出前接手。
 *
 * 失败一律放行：任何异常都退回 fetch(request)，最坏结果只是「没省到流量」，
 * 绝不能因为缓存坏了让页面拿不到设置。
 *
 * 一致性：指纹由后端 /settings/hash 按「当前用户的 settings.json + 各预设目录 + 酒馆源码」算，
 * 多设备/多用户/升级酒馆都会让指纹变化 → 自动重新下载。缓存超过 TTL 也强制重下（兜底）。
 */
const FORMAT = 'v1';
const CACHE = `stmd-settings-${FORMAT}`;
const KEY = '/__stmd/settings-payload__';
const HASH_PATH = '/api/plugins/tavern-tools/settings/hash';
const GET_PATH = '/api/settings/get';
const HASH_TIMEOUT_MS = 3000;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

self.addEventListener('install', (event) => {
    event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
    event.waitUntil((async () => {
        // 旧格式的缓存块清掉，别在用户磁盘上留垃圾
        try {
            const names = await caches.keys();
            await Promise.all(names
                .filter((name) => name.startsWith('stmd-settings-') && name !== CACHE)
                .map((name) => caches.delete(name)));
        } catch { /* 清不掉就算了，不影响功能 */ }
        await self.clients.claim();
    })());
});

self.addEventListener('fetch', (event) => {
    const request = event.request;
    if (request.method !== 'POST') return;
    let url;
    try {
        url = new URL(request.url);
    } catch {
        return;
    }
    if (url.origin !== self.location.origin) return;
    if (url.pathname === GET_PATH) {
        event.respondWith(serveSettings(request, event));
    }
});

/** 带超时的 GET：指纹请求必须很快，慢或不回就等于没有。 */
async function fetchWithTimeout(url, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { cache: 'no-store', credentials: 'same-origin', signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

/** 后端内容指纹；拿不到就返回 ''（调用方按「不一致」处理）。 */
async function remoteHash() {
    try {
        const response = await fetchWithTimeout(HASH_PATH, HASH_TIMEOUT_MS);
        if (!response.ok) return '';
        const body = await response.json();
        return body && body.ok === true && typeof body.hash === 'string' ? body.hash : '';
    } catch {
        return '';
    }
}

function isFresh(storedAt) {
    const at = Number(storedAt) || 0;
    return at > 0 && Date.now() - at < MAX_AGE_MS;
}

/** 存一份；必须是完整的 JSON，存坏了下次会喂给酒馆半截数据。 */
async function store(cache, text, hash) {
    try {
        JSON.parse(text);
    } catch {
        return null;
    }
    const response = new Response(text, {
        status: 200,
        statusText: 'OK',
        headers: {
            'content-type': 'application/json; charset=utf-8',
            'x-stmd-hash': hash,
            'x-stmd-at': String(Date.now()),
            'x-stmd-bytes': String(text.length),
            'x-stmd-format': FORMAT,
        },
    });
    await cache.put(KEY, response);
    return response;
}

async function serveSettings(request, event) {
    let cache = null;
    try {
        cache = await caches.open(CACHE);
    } catch {
        return fetch(request);
    }

    let cached = null;
    try {
        cached = await cache.match(KEY);
    } catch {
        cached = null;
    }

    // 没有缓存（新设备 / 清过缓存）：别先等指纹再下载——那是一整次往返，
    // 弱网下最多 3 秒，而设置决定首屏。直接下载，指纹并行算，存缓存放后台。
    if (!cached) {
        const hashPromise = remoteHash();
        const response = await fetch(request);
        if (response.ok) {
            const copy = response.clone();
            const keep = (async () => {
                try {
                    const hash = await hashPromise;
                    if (!hash) return;
                    await store(cache, await copy.text(), hash);
                } catch { /* 存不了就算了，页面已经拿到正常响应 */ }
            })();
            try { event?.waitUntil(keep); } catch { /* 测试环境没有 event */ }
        }
        return response;
    }

    const hash = await remoteHash();
    if (hash && cached.headers.get('x-stmd-hash') === hash && isFresh(cached.headers.get('x-stmd-at'))) {
        return cached;
    }

    const response = await fetch(request);
    if (response.ok && hash) {
        try {
            // clone 之后再读文本，原来那份留给页面
            const text = await response.clone().text();
            await store(cache, text, hash);
        } catch { /* 存不了就算了，页面已经拿到正常响应 */ }
    }
    return response;
}
