/**
 * tavern-avatar · 角色卡头像优化（前端显示，由服务端插件注入）
 *
 * 后端（本插件）已经把派生图生成到 /avatar-display/：
 *   /avatar-display/<名字>.jpg        展示图（长边 ≤768）
 *   /avatar-display/big/<名字>.webp   大图（长边 ≤1024，WebP 无损）
 *
 * 这段脚本只做两件「显示」的事：
 *   1. 页面里直接指向角色卡原图（/characters/<名字>.png，0.4–2.4MB）的 <img>
 *      换成展示图；缺失时回退原图，不影响页面其它部分。
 *   2. 酒馆点消息头像弹出的 .zoomed_avatar 大图改指 big/*.webp，
 *      逐级回退（大图 → 展示图 → 原卡）。酒馆自己会把大图 URL 拼错
 *      （/characters//avatar-display/…），所以这里不看它拼出来的地址，
 *      直接从 src 里认出卡名再改写。
 *
 * 只在本机（装了 tavern-avatar 后端）注入，所以没有「探测后端是否存在」那套兜底逻辑；
 * 某一张派生图缺失就只回退这一张，不会因为连续失败把整个功能停掉。
 *
 * 1.9.28 起这段逻辑从「小美化集」搬到后端：普通用户没有这套后端，
 * 留在扩展里只会让他们偶发失败请求。
 */
(function () {
    'use strict';

    if (window.__tavernAvatarOpt) return;

    var DISPLAY = '/avatar-display/';
    var SHOWN_RE = /\/avatar-display\/(?:big\/)?([^/?#]+?)\.(?:jpg|jpeg|webp|png)(?:[?#].*)?$/i;
    var CARD_RE = /\/characters\/([^/?#]+\.png)(?:[?#].*)?$/i;

    /**
     * 从图片地址里取出角色卡文件名。
     * ST 1.19.1 起，角色列表等位置用 /thumbnail?type=avatar&file=<name>.png（内置缩略图）；
     * 旧版本/部分位置仍是 /characters/<name>.png。两种形态都认，其它（表情图、人设、附件）不碰。
     */
    function cardName(src) {
        if (!src) return '';
        var url = String(src);

        var q = url.indexOf('?');
        if (q >= 0) {
            var pathname = url.slice(0, q).split('#')[0];
            if (/(?:^|\/)thumbnail$/.test(pathname)) {
                try {
                    var params = new URLSearchParams(url.slice(q + 1).split('#')[0]);
                    if (params.get('type') !== 'avatar') return '';
                    var file = params.get('file') || '';
                    return /^[^/\\]+\.png$/i.test(file) ? file : '';
                } catch (e) { /* URLSearchParams 不可用就走旧的路径匹配 */ }
            }
        }

        var i = url.indexOf('characters/');
        if (i < 0) return '';
        if (i > 0 && url[i - 1] !== '/') return '';              // 只认 characters/ 或 /characters/
        var rest = url.slice(i + 'characters/'.length).split('?')[0].split('#')[0];
        if (!/\.png$/i.test(rest) || rest.indexOf('/') >= 0) return '';
        return rest;
    }

    function shownName(src) {
        var m = SHOWN_RE.exec(src || '');
        return m ? m[1] : '';
    }

    /** 1) 角色卡原图 → 展示图（换失败就退回原图，只影响这一张） */
    function convert(img) {
        if (!img || img.tagName !== 'IMG') return;
        if (img.dataset.taAvatar) return;
        if (img.closest('.mes_text') || img.closest('.zoomed_avatar')) return;   // 正文图 / 大图层不动
        if (img.closest('a[download]')) return;                                  // 下载卡片的链接不动
        var src = img.getAttribute('src') || '';
        var name = cardName(src);
        var direct = false;
        if (!name) {
            // 0.8.115：getThumbnailUrl('avatar', …) 的补丁已经把它直接指向 /avatar-display/<名字>.jpg。
            // 这种「源头直链」的图也要挂一次缺图回退（以前只有我们转换过的图才有 error 监听）。
            name = shownName(src);
            if (!name) return;
            direct = true;
        }

        img.dataset.taAvatar = 'done';
        img.addEventListener('error', function () {
            img.dataset.taAvatar = 'failed';
            if (direct) {
                var fallback = '/thumbnail?type=avatar&file=' + encodeURIComponent(name + '.png');
                if (img.getAttribute('src') !== fallback) img.setAttribute('src', fallback);
            } else if (img.getAttribute('src') !== src) {
                img.setAttribute('src', src);
            }
        }, { once: true });
        if (!direct) img.setAttribute('src', DISPLAY + name.replace(/\.png$/i, '.jpg'));
    }

    /** 2) 大图层 → 1024 无损档（缺失逐级回退） */
    function fixZoom(img) {
        if (!img || img.tagName !== 'IMG' || img.dataset.taZoom) return;
        if (!img.closest('.zoomed_avatar')) return;
        var src = img.getAttribute('src') || '';
        var name = shownName(src) || cardName(src);
        if (!name) return;

        img.dataset.taZoom = 'done';
        var base = name.replace(/\.(?:png|jpe?g|webp)$/i, '');
        var chain = [DISPLAY + 'big/' + base + '.webp',
                     DISPLAY + base + '.jpg',
                     '/characters/' + base + '.png'];
        var i = 0;
        var set = function (next) { img.setAttribute('src', next); img.setAttribute('data-izoomify-url', next); };
        img.addEventListener('error', function () {
            i += 1;
            if (i < chain.length) set(chain[i]);
        });
        set(chain[0]);
    }

    function scan(root) {
        if (!root || root.nodeType !== 1) return;
        if (root.closest && root.closest('.mes_text')) return;   // 流式正文每段都重写，整棵子树跳过
        if (root.tagName === 'IMG') { convert(root); fixZoom(root); return; }
        if (!root.querySelectorAll) return;
        var imgs = root.querySelectorAll('img');
        for (var i = 0; i < imgs.length; i++) { convert(imgs[i]); fixZoom(imgs[i]); }
        if (root.classList && root.classList.contains('zoomed_avatar')) {
            var inner = root.querySelector('img');
            if (inner) fixZoom(inner);
        }
    }

    var fullTimer = null;
    function scheduleFullScan() {
        if (fullTimer) return;
        fullTimer = setTimeout(function () { fullTimer = null; scan(document.body); }, 400);
    }

    // 一个观察器管两件事：
    //   childList —— 新插进来的节点里带出来的头像（聊天列表、角色列表、大图层）
    //   attributes(src) —— 有些头像是先插进 DOM、之后才补 src 的（消息头像就是），
    //                     只靠 childList 会漏。这里只盯 src，且 scan/convert 会跳过 .mes_text，
    //                     流式正文不会牵动这里。
    new MutationObserver(function (mutations) {
        for (var i = 0; i < mutations.length; i++) {
            var m = mutations[i];
            if (m.type === 'attributes') {
                var t = m.target;
                if (t && t.tagName === 'IMG') { convert(t); fixZoom(t); }
                continue;
            }
            var added = m.addedNodes;
            for (var j = 0; j < added.length; j++) scan(added[j]);
        }
    }).observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src'],
    });

    window.addEventListener('resize', scheduleFullScan, { passive: true });

    scan(document.body);
    setTimeout(scheduleFullScan, 1200);
    setTimeout(scheduleFullScan, 3000);

    window.__tavernAvatarOpt = {
        cardName: cardName,
        version: 2,
        rescan: function () { scan(document.body); },
    };
})();
