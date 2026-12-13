#!/usr/bin/env python3
"""按需生成背景「预烘焙模糊图」（TavernBrowser 用）。

GET /blur/<文件名>?r=<半径, 图片像素>&w=<宽>&h=<高>   单张（h 可选）
GET /blur/_prewarm?r=&w=&h=                          把整个背景目录按这套参数烘一遍
GET /blur/_health                                    体检：缓存条目 / 体积

设计：
- r/w/h 一律是「图片像素」。页面按 devicePixelRatio 换算后传进来，
  所以页面贴上去是 1:1，不再二次缩放。
- 带 h 时按 cover 居中裁切成 w×h（和 CSS background-size:cover 同口径），
  先裁后模糊 —— 和浏览器「先铺满元素、再对整个元素做 blur」一致。
- 缓存键 = 源文件 + mtime + r + w + h；参数一变就是新键，旧键不会污染新参数；
  LRU 淘汰，总量与条目数都有上限。
- 响应 immutable 长缓存：同一组合只在浏览器和这里各存一份。
"""
import hashlib
import json
import os
import re
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from PIL import Image, ImageFilter, ImageOps

BG_DIR = os.environ.get("TT_BG_DIR", "/root/SillyTavern-1.19.1/data/default-user/backgrounds")
CACHE_DIR = os.environ.get("TT_BLUR_CACHE", "/opt/tavern-tools/cache")
PORT = int(os.environ.get("TT_BLUR_PORT", "8932"))
MAX_MB = int(os.environ.get("TT_BLUR_MAX_MB", "160"))
MAX_FILES = int(os.environ.get("TT_BLUR_MAX_FILES", "120"))
MAX_RADIUS, MAX_WIDTH, MAX_HEIGHT = 200.0, 3000, 6000
IMAGE_EXT = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".jfif"}
# 缓存目录不是 blur 独占：bg-shrink 的锁文件（cache/bg-shrink.lock）也在这。
# 淘汰只认自己生成的 16 位 hex 文件名，否则会把别人的文件按 atime 删掉。
CACHE_RE = re.compile(r"^[0-9a-f]{16}\.jpg$")

os.makedirs(CACHE_DIR, exist_ok=True)
BG_REAL = os.path.realpath(BG_DIR)


def prune():
    entries = []
    for name in os.listdir(CACHE_DIR):
        if not CACHE_RE.match(name):
            continue
        p = os.path.join(CACHE_DIR, name)
        try:
            st = os.stat(p)
        except OSError:
            continue
        entries.append((st.st_atime, st.st_size, p))
    total = sum(e[1] for e in entries)
    entries.sort()
    while entries and (total > MAX_MB * 1048576 or len(entries) > MAX_FILES):
        _, size, p = entries.pop(0)
        try:
            os.remove(p)
            total -= size
        except OSError:
            pass


def cover_crop(im, width, height):
    """和 CSS background-size:cover + 居中 同口径。"""
    if not height:
        if im.width > width:
            return im.resize((width, max(1, round(im.height * width / im.width))), Image.LANCZOS)
        return im
    scale = max(width / im.width, height / im.height)
    if abs(scale - 1) > 0.002:
        im = im.resize((max(1, round(im.width * scale)), max(1, round(im.height * scale))), Image.LANCZOS)
    left = max(0, (im.width - width) // 2)
    top = max(0, (im.height - height) // 2)
    return im.crop((left, top, left + width, top + height))


def render(name, radius, width, height):
    """返回缓存文件路径；失败抛异常。"""
    src = os.path.realpath(os.path.join(BG_DIR, name))
    if not src.startswith(BG_REAL + os.sep) or not os.path.isfile(src):
        raise FileNotFoundError(name)
    key = hashlib.sha1(
        f"{src}|{int(os.path.getmtime(src))}|{radius}|{width}|{height}".encode()
    ).hexdigest()[:16]
    cached = os.path.join(CACHE_DIR, key + ".jpg")
    if os.path.exists(cached):
        os.utime(cached, None)          # 命中刷新 atime，LRU 才准
        return cached

    im = ImageOps.exif_transpose(Image.open(src)).convert("RGB")
    im = cover_crop(im, width, height)
    if radius > 0.3:
        im = im.filter(ImageFilter.GaussianBlur(radius))
    tmp = cached + ".tmp"
    im.save(tmp, "JPEG", quality=84, optimize=True, progressive=True)
    os.replace(tmp, cached)
    prune()
    return cached


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def fail(self, code, msg=""):
        body = (msg or str(code)).encode()
        self.send_response(code)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def json(self, payload, code=200):
        body = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def params(self):
        url = urllib.parse.urlparse(self.path)
        q = urllib.parse.parse_qs(url.query)
        try:
            radius = float(q.get("r", ["10"])[0])
            width = int(float(q.get("w", ["1080"])[0]))
            height = int(float(q.get("h", ["0"])[0]))
        except ValueError:
            raise ValueError("bad params")
        radius = max(0.0, min(MAX_RADIUS, radius))
        width = max(160, min(MAX_WIDTH, width))
        height = 0 if height <= 0 else max(160, min(MAX_HEIGHT, height))
        return url, radius, width, height

    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        if not url.path.startswith("/blur/"):
            return self.fail(404, "not found")
        name = urllib.parse.unquote(url.path[len("/blur/"):])

        # ---- 体检 ----
        if name == "_health":
            files = [f for f in os.listdir(CACHE_DIR) if CACHE_RE.match(f)]
            total = sum(os.path.getsize(os.path.join(CACHE_DIR, f)) for f in files)
            return self.json({"ok": True, "entries": len(files), "bytes": total,
                              "bg_dir": BG_DIR, "cache_dir": CACHE_DIR})

        # ---- 预烘焙整个目录（App 启动/换参数时打一次）----
        if name == "_prewarm":
            url2, radius, width, height = self.params()
            t0 = time.time()
            made = kept = failed = 0
            try:
                names = sorted(os.listdir(BG_DIR))
            except OSError:
                return self.json({"ok": False, "error": "no bg dir"}, 500)
            for item in names:
                if item.startswith(".") or os.path.splitext(item)[1].lower() not in IMAGE_EXT:
                    continue
                before = len(os.listdir(CACHE_DIR))
                try:
                    render(item, radius, width, height)
                except Exception:
                    failed += 1
                    continue
                if len(os.listdir(CACHE_DIR)) > before:
                    made += 1
                else:
                    kept += 1
            return self.json({"ok": True, "made": made, "kept": kept, "failed": failed,
                              "r": radius, "w": width, "h": height,
                              "ms": round((time.time() - t0) * 1000)})

        # ---- 单张 ----
        if "/" in name or name.startswith("."):
            return self.fail(400, "bad name")
        try:
            _, radius, width, height = self.params()
        except ValueError:
            return self.fail(400, "bad params")
        try:
            cached = render(name, radius, width, height)
        except FileNotFoundError:
            return self.fail(404, "no source")
        except Exception:
            return self.fail(500, "render failed")

        try:
            with open(cached, "rb") as fh:
                data = fh.read()
        except OSError:
            return self.fail(500, "read failed")

        self.send_response(200)
        self.send_header("Content-Type", "image/jpeg")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "public, max-age=31536000, immutable")
        self.end_headers()
        self.wfile.write(data)


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
