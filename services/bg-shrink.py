#!/usr/bin/env python3
"""把酒馆背景目录里「单张 > 1MB」的图自动压成肉眼看不出差异的小图。

为什么要做：手机端换背景慢，一半是图太大（11MB 的 3024×4032 PNG，
既要等下载又要等解码）。压到长边 2400 / JPEG q85 后，肉眼在手机和
普通显示器上都看不出差别，体积却只剩 1/10。

规则：
- 只处理 TT_BG_MAX_BYTES（默认 1MB）以上的文件，小于它的一个字节都不动；
- 长边缩到 TT_BG_MAX_EDGE（默认 2400，不裁切、不变形）；
- JPEG / WebP 按原格式重编码（名字不变、MIME 也对）；
- PNG 无透明通道 → 存成 JPEG 字节但**保持原文件名**（酒馆的引用一律是文件名，
  改名会打断已选的背景和聊天锁定的背景）；有透明通道 → 仍存 PNG，只缩尺寸。
  浏览器/WebKit 解码图片看的是内容而不是 Content-Type，文件名只是 URL 标识。
- 处理前把原图整份备份到 TT_BG_BACKUP（默认 /opt/tavern-tools/backup/backgrounds-original/）。
  **备份永不覆盖比它小的文件**：压过一轮的图如果再被当成"原图"备份，真原件就永久丢了。
- 压完不比原来小（<2%）就丢弃结果、保留原图，并把「试过了」记进 TT_BG_SKIP，
  下一轮不再反复压同一张（否则每 30 分钟重编码一次，画质一代代掉）。
- 幂等：压完通常 <1MB，下一轮自动跳过；任何一步失败都保留原文件不动。

用法：
  python3 bg-shrink.py            正常跑（systemd 每 30 分钟 + 目录变更各一次）
  python3 bg-shrink.py --dry-run  只报告会动哪些文件
  python3 bg-shrink.py --report   列出所有背景的尺寸/体积
"""
import io
import json
import os
import shutil
import sys
import tempfile
import time

try:
    import fcntl  # Linux / macOS：真正的文件锁
except ImportError:  # Windows 没有 fcntl，退化成「用锁文件存在性判断」
    fcntl = None

from PIL import Image, ImageOps

BG_DIR = os.environ.get("TT_BG_DIR", "/root/SillyTavern-1.19.1/data/default-user/backgrounds")
BACKUP_DIR = os.environ.get("TT_BG_BACKUP", "/opt/tavern-tools/backup/backgrounds-original")
MAX_BYTES = int(os.environ.get("TT_BG_MAX_BYTES", str(1 * 1024 * 1024)))
MAX_EDGE = int(os.environ.get("TT_BG_MAX_EDGE", "2400"))
QUALITY = int(os.environ.get("TT_BG_QUALITY", "85"))
LOCK_PATH = os.environ.get("TT_BG_LOCK", "/opt/tavern-tools/cache/bg-shrink.lock")
# 「试过但没压小」的备忘：name + size + mtime 不变就不再重试，避免反复重编码掉画质
SKIP_PATH = os.environ.get("TT_BG_SKIP", "/opt/tavern-tools/state/bg-shrink-skip.json")
# 压完必须至少小 2% 才替换：1% 的收益不值得一次重编码
MIN_GAIN = float(os.environ.get("TT_BG_MIN_GAIN", "0.98"))

JPEG_EXT = {".jpg", ".jpeg", ".jpe", ".jfif"}
WEBP_EXT = {".webp"}
PNG_EXT = {".png"}
OTHER_EXT = {".gif", ".bmp", ".tif", ".tiff"}
IMAGE_EXT = JPEG_EXT | WEBP_EXT | PNG_EXT | OTHER_EXT


def human(n):
    return f"{n / 1048576:.2f}MB" if n >= 1048576 else f"{n / 1024:.0f}KB"


def lock():
    os.makedirs(os.path.dirname(LOCK_PATH), exist_ok=True)
    if fcntl is None:
        # Windows：没有 flock，用「锁文件是否存在」近似；进程崩溃会留下残留锁，可手动删
        if os.path.exists(LOCK_PATH):
            return None
        open(LOCK_PATH, "w").close()
        return open(LOCK_PATH, "w")
    fh = open(LOCK_PATH, "w")
    try:
        fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return None
    return fh


def backup(path):
    """把当前文件备份一份，返回备份路径。

    **已有备份比源文件大（或一样大）时一律不覆盖**：唯一能走到这里的情况是
    「这张图上一轮被我们压过、但仍然超限」，此时源文件是压缩产物，覆盖备份就等于
    把真原图毁掉。只有备份比源文件小（用户换了更大的新图）才更新。
    """
    os.makedirs(BACKUP_DIR, exist_ok=True)
    dest = os.path.join(BACKUP_DIR, os.path.basename(path))
    src_size = os.path.getsize(path)
    if os.path.exists(dest):
        try:
            if os.path.getsize(dest) >= src_size:
                return dest
        except OSError:
            pass
    shutil.copy2(path, dest)
    return dest


def load_skip():
    try:
        with open(SKIP_PATH, encoding='utf-8') as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_skip(data):
    try:
        os.makedirs(os.path.dirname(SKIP_PATH), exist_ok=True)
        tmp = SKIP_PATH + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as fh:
            json.dump(data, fh, ensure_ascii=False)
        os.replace(tmp, SKIP_PATH)
    except Exception as exc:
        print(f"[warn] 跳过备忘写不进去：{exc}")


def skip_key(path, size):
    """备忘键：文件身份 + 当前压缩参数。

    带上参数是故意的：调低 MAX_EDGE / QUALITY 之后，之前「压不小」的图应该允许再试一次，
    否则用户改了参数会发现怎么点都没反应。
    """
    try:
        mtime = int(os.path.getmtime(path))
    except OSError:
        mtime = 0
    return f"{size}:{mtime}:{MAX_EDGE}:{QUALITY}:{MIN_GAIN}"


def _reencode(path, sink):
    """把 path 按规则重编码后写进 sink（文件对象）。返回尺寸信息。"""
    ext = os.path.splitext(path)[1].lower()
    with Image.open(path) as raw:
        if getattr(raw, "is_animated", False):
            raise RuntimeError("动图，跳过")
        im = ImageOps.exif_transpose(raw)
        im.load()
        has_alpha = im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info)
        if max(im.width, im.height) > MAX_EDGE:
            scale = MAX_EDGE / float(max(im.width, im.height))
            im = im.resize((max(1, round(im.width * scale)), max(1, round(im.height * scale))),
                           Image.LANCZOS)
        note = ""
        if has_alpha:
            if ext in WEBP_EXT:
                fmt, kwargs = "WEBP", {"quality": QUALITY, "method": 4}
            else:
                fmt, kwargs = "PNG", {"optimize": True}
                note = "alpha→PNG"
        elif ext in WEBP_EXT:
            fmt, kwargs = "WEBP", {"quality": QUALITY, "method": 4}
        else:
            if im.mode not in ("RGB", "L"):
                im = im.convert("RGB")
            fmt, kwargs = "JPEG", {"quality": QUALITY, "optimize": True, "progressive": True}
            if ext not in JPEG_EXT:
                note = "JPEG字节"
        im.save(sink, fmt, **kwargs)
        return f"{im.width}x{im.height}{' ' + note if note else ''}"


def shrink(path):
    """返回 (旧体积, 新体积, 说明, 是否替换)；失败抛异常。

    先压到临时文件，只有「确实变小」才替换：压不小甚至还变大时保留原图，
    否则下一轮会把这份更差的产物再压一次（JPEG 每轮都掉画质）。
    """
    before = os.path.getsize(path)
    ext = os.path.splitext(path)[1].lower()
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".bgs-", suffix=ext)
    os.close(fd)
    replaced = False
    try:
        with open(tmp, "wb") as fh:
            note = _reencode(path, fh)
        after = os.path.getsize(tmp)
        if after < before * MIN_GAIN:
            os.replace(tmp, path)
            replaced = True
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)
    return before, after, note, replaced


def estimate():
    """只算不写：把超限的背景在内存里压一遍，报告能省多少（给面板做决定用）。"""
    rows = []
    for name in sorted(os.listdir(BG_DIR)) if os.path.isdir(BG_DIR) else []:
        path = os.path.join(BG_DIR, name)
        if not os.path.isfile(path) or os.path.splitext(name)[1].lower() not in IMAGE_EXT:
            continue
        size = os.path.getsize(path)
        if size <= MAX_BYTES:
            continue
        try:
            buf = io.BytesIO()
            note = _reencode(path, buf)
            after = buf.tell()
        except Exception as exc:
            rows.append({"name": name, "beforeMB": round(size / 1048576, 2), "error": str(exc)})
            continue
        rows.append({
            "name": name,
            "beforeMB": round(size / 1048576, 2),
            "afterMB": round(after / 1048576, 2),
            "note": note,
        })
    before = sum(row["beforeMB"] for row in rows)
    after = sum(row.get("afterMB", row["beforeMB"]) for row in rows)
    print(json.dumps({
        "count": len(rows),
        "beforeMB": round(before, 1),
        "afterMB": round(after, 1),
        "saveMB": round(before - after, 1),
        "rows": rows[:20],
    }, ensure_ascii=False))


def report():
    if not os.path.isdir(BG_DIR):
        print(f"没有背景目录：{BG_DIR}")
        return
    rows = []
    for name in sorted(os.listdir(BG_DIR)):
        path = os.path.join(BG_DIR, name)
        if not os.path.isfile(path) or os.path.splitext(name)[1].lower() not in IMAGE_EXT:
            continue
        size = os.path.getsize(path)
        try:
            with Image.open(path) as im:
                dims = f"{im.width}x{im.height}"
        except Exception:
            dims = "?"
        rows.append((size, dims, name))
    rows.sort(reverse=True)
    print(f"{'体积':>9}  {'尺寸':>12}  文件")
    for size, dims, name in rows:
        flag = " *" if size > MAX_BYTES else ""
        print(f"{human(size):>9}  {dims:>12}  {name}{flag}")
    print(f"共 {len(rows)} 张，上限 {human(MAX_BYTES)}（* = 超过上限，待压）")


def emit_json():
    """给服务端插件用的机器可读状态（只读目录、不加锁、秒回）。"""
    rows = []
    total = 0
    if os.path.isdir(BG_DIR):
        for name in sorted(os.listdir(BG_DIR)):
            path = os.path.join(BG_DIR, name)
            if not os.path.isfile(path) or os.path.splitext(name)[1].lower() not in IMAGE_EXT:
                continue
            size = os.path.getsize(path)
            total += size
            rows.append({"name": name, "bytes": size, "over": size > MAX_BYTES})
    payload = {
        "total": len(rows),
        "overLimit": sum(1 for row in rows if row["over"]),
        "totalMB": round(total / 1024 / 1024, 1),
        "maxMB": round(MAX_BYTES / 1024 / 1024, 2),
        "maxEdge": MAX_EDGE,
        "dir": BG_DIR,
    }
    print(json.dumps(payload, ensure_ascii=False))


def main():
    if "--estimate" in sys.argv:
        return estimate()
    if "--json" in sys.argv:
        return emit_json()
    dry = "--dry-run" in sys.argv
    if "--report" in sys.argv:
        return report()

    fh = lock()
    if fh is None:
        print("上一次还没跑完，跳过")
        return

    if not os.path.isdir(BG_DIR):
        print(f"没有背景目录：{BG_DIR}")
        return

    done = kept = failed = skipped = 0
    skip = load_skip()
    # 只留当前目录里还存在的条目，别让备忘无限长
    alive = set(os.listdir(BG_DIR))
    skip = {name: mark for name, mark in skip.items() if name in alive}
    for name in sorted(alive):
        path = os.path.join(BG_DIR, name)
        if not os.path.isfile(path) or os.path.splitext(name)[1].lower() not in IMAGE_EXT:
            continue
        size = os.path.getsize(path)
        if size <= MAX_BYTES:
            kept += 1
            continue
        if dry:
            print(f"[dry] {name}  {human(size)}  会压到长边 ≤{MAX_EDGE}")
            done += 1
            continue
        # 同一份字节（大小+时间戳都没变）上一轮已经试过、压不小：别再重编码
        if skip.get(name) == skip_key(path, size):
            skipped += 1
            continue
        saved_to = backup(path)
        try:
            before, after, note, replaced = shrink(path)
        except Exception as exc:                      # 坏图/权限 → 原样留着
            print(f"[fail] {name}: {exc}")
            failed += 1
            continue
        if not replaced:
            skip[name] = skip_key(path, size)
            print(f"[keep] {name}  {human(before)} → {human(after)} 没变小，保留原图（下次不再重试）")
            continue
        # 记「压过之后的这一版」：还超限的话下一轮别再压它（再压只会继续掉画质）
        skip[name] = skip_key(path, os.path.getsize(path))
        print(f"[ok] {name}  {human(before)} → {human(after)}  {note}  原件在 {saved_to}")
        done += 1

    save_skip(skip)
    print(f"本轮：压下 {done} 张，未超限 {kept} 张，跳过已试过 {skipped} 张，失败 {failed} 张")


if __name__ == "__main__":
    main()
