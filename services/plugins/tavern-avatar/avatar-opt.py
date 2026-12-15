#!/usr/bin/env python3
"""角色卡头像优化：把「展示图 / 大图」从角色卡里剥离出来，压缩一次后缓存。

角色卡 App 里每张 PNG 既是数据源（内嵌 chara 元数据）又是头像，单张 0.4–2.4MB。
本脚本只读角色卡、不修改它，另存两档派生图：

  /var/www/tavern-avatars/<名字>.jpg        展示图：长边 ≤768，JPEG q86（列表/消息头像）
  /var/www/tavern-avatars/big/<名字>.webp   大图：长边 ≤1024，WebP 无损（点开看大图）

两档都剥掉了 EXIF/ICC/chara 元数据。原卡原样保留，导出/导入仍走原卡。

幂等：索引记着源文件的 size+mtime，没变就跳过；源删掉就顺手清派生图。
输出先写 .tmp 再 rename，nginx 不会读到半张图。

用法：
  python3 avatar-opt.py --all [--force] [--prune]   全量（增量）
  python3 avatar-opt.py --name "Aiden.png"          单张（inotify 用）
  python3 avatar-opt.py --report                    报表
  python3 avatar-opt.py --check                     不同步时退出码 1
"""
import argparse
import json
import os
import sys
import time
import traceback

from PIL import Image

ST = os.environ.get('TT_ST', '/root/SillyTavern-1.19.1')
SRC = os.path.join(ST, 'data/default-user/characters')
OUT = os.environ.get('TT_AVATAR_OUT', '/var/www/tavern-avatars')

DISPLAY_MAX = int(os.environ.get('TT_AVATAR_DISPLAY_MAX', '768'))
DISPLAY_Q = int(os.environ.get('TT_AVATAR_DISPLAY_Q', '86'))
BIG_MAX = int(os.environ.get('TT_AVATAR_BIG_MAX', '1024'))

INDEX = os.path.join(OUT, '.index.json')
BIG_DIR = os.path.join(OUT, 'big')
FORMAT = 3  # 派生图规格变了就 +1，全量重生成
CARD_EXT = ('.png', '.jpg', '.jpeg', '.webp')


def _paths(name):
    base = os.path.splitext(name)[0]
    return os.path.join(OUT, base + '.jpg'), os.path.join(BIG_DIR, base + '.webp')


def _stat(path):
    st = os.stat(path)
    return [st.st_size, st.st_mtime_ns]


def _load_index():
    try:
        with open(INDEX, encoding='utf-8') as fh:
            data = json.load(fh)
    except Exception:
        return {'format': FORMAT, 'cards': {}}
    if data.get('format') != FORMAT:
        return {'format': FORMAT, 'cards': {}}
    return data


def _save_index(index):
    tmp = INDEX + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as fh:
        json.dump(index, fh, ensure_ascii=False, sort_keys=True, separators=(',', ':'))
    os.replace(tmp, INDEX)


def _atomic_save(im, dst, **kw):
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    tmp = dst + '.tmp'
    im.save(tmp, **kw)
    os.replace(tmp, dst)


def _fit(im, longest):
    w, h = im.size
    scale = min(1.0, float(longest) / max(w, h))
    if scale >= 1.0:
        return im.copy()
    size = (max(1, int(round(w * scale))), max(1, int(round(h * scale))))
    return im.resize(size, Image.LANCZOS)


def _strip(im):
    """丢掉 EXIF / ICC / 文本块，只留像素（不用 putdata，512×768 会慢十倍）。"""
    clean = Image.new(im.mode, im.size)
    clean.paste(im)
    return clean


def _flatten(im):
    """JPEG 不支持透明：有 alpha 就垫白底，别让透明变黑。"""
    if im.mode != 'RGBA':
        return im
    if im.getextrema()[3][0] == 255:
        return im.convert('RGB')
    canvas = Image.new('RGB', im.size, (255, 255, 255))
    canvas.paste(im, mask=im.split()[3])
    return canvas


def optimize(name, index, force=False):
    """生成（或跳过）一张卡的两档派生图。返回 'skip' | 'done' | 'fail'。"""
    src = os.path.join(SRC, name)
    if not os.path.isfile(src):
        return drop(name, index)

    try:
        stamp = _stat(src)
    except OSError:
        return 'fail'

    display, big = _paths(name)
    rec = index['cards'].get(name)
    if (not force) and rec and rec.get('src') == stamp \
            and os.path.exists(display) and os.path.exists(big):
        return 'skip'

    try:
        with Image.open(src) as raw:
            raw.load()
            base = _strip(raw)
            if base.mode in ('RGBA', 'LA', 'P'):
                base = base.convert('RGBA')

            _atomic_save(_flatten(_fit(base, DISPLAY_MAX)), display,
                         format='JPEG', quality=DISPLAY_Q, optimize=True, progressive=True)
            _atomic_save(_fit(base, BIG_MAX), big, format='WEBP', lossless=True,
                         quality=100, method=4)

        index['cards'][name] = {
            'src': stamp,
            'display': os.path.getsize(display),
            'big': os.path.getsize(big),
        }
        return 'done'
    except Exception as exc:  # 坏图不能拖垮整批
        print('FAIL %s: %s' % (name, exc), file=sys.stderr)
        if os.environ.get('TT_AVATAR_DEBUG'):
            traceback.print_exc()
        return 'fail'


def drop(name, index):
    """源卡没了：删派生图和索引条目。"""
    display, big = _paths(name)
    removed = False
    for path in (display, big):
        if os.path.exists(path):
            try:
                os.remove(path)
                removed = True
            except OSError:
                pass
    index['cards'].pop(name, None)
    return 'drop' if removed else 'skip'


def cards():
    try:
        names = os.listdir(SRC)
    except OSError as exc:
        print('cannot read %s: %s' % (SRC, exc), file=sys.stderr)
        return []
    return sorted(n for n in names if n.lower().endswith(CARD_EXT) and os.path.isfile(os.path.join(SRC, n)))


def run_all(force=False, prune=False):
    index = _load_index()
    os.makedirs(OUT, exist_ok=True)
    os.makedirs(BIG_DIR, exist_ok=True)
    stats = {'done': 0, 'skip': 0, 'fail': 0, 'drop': 0}
    started = time.time()
    names = cards()
    for i, name in enumerate(names, 1):
        result = optimize(name, index, force=force)
        stats[result] = stats.get(result, 0) + 1
        if result == 'done':
            print('[%d/%d] %s' % (i, len(names), name), flush=True)
        if i % 25 == 0:
            _save_index(index)

    if prune:
        live = set(names)
        for stale in [n for n in index['cards'] if n not in live]:
            stats['drop'] += 1
            drop(stale, index)

    _save_index(index)
    total_display = sum(v.get('display', 0) for v in index['cards'].values())
    total_big = sum(v.get('big', 0) for v in index['cards'].values())
    print('cards=%d done=%d skip=%d fail=%d drop=%d %.1fs'
          % (len(names), stats['done'], stats['skip'], stats['fail'], stats['drop'], time.time() - started))
    print('display=%.1fMB big=%.1fMB total=%.1fMB'
          % (total_display / 1048576.0, total_big / 1048576.0, (total_display + total_big) / 1048576.0))
    return 0 if stats['fail'] == 0 else 1


def report():
    index = _load_index()
    names = cards()
    rows = []
    stale = missing = 0
    for name in names:
        display, big = _paths(name)
        rec = index['cards'].get(name)
        ok = bool(rec) and os.path.exists(display) and os.path.exists(big)
        if not ok:
            if rec is None:
                missing += 1
            else:
                stale += 1
        rows.append((rec.get('big', 0) if rec else 0, name, rec, os.path.exists(display), os.path.exists(big)))
    rows.sort(reverse=True)
    print('%-44s %9s %9s %4s' % ('card', 'display', 'big', 'ok'))
    for _, name, rec, has_d, has_b in rows[:15]:
        print('%-44s %9s %9s %4s' % (name[:44],
                                    '%dK' % (rec['display'] // 1024) if rec else '-',
                                    '%dK' % (rec['big'] // 1024) if rec else '-',
                                    'yes' if has_d and has_b else 'NO'))
    total_d = sum((r[2] or {}).get('display', 0) for r in rows)
    total_b = sum((r[2] or {}).get('big', 0) for r in rows)
    print('cards=%d missing=%d stale=%d display=%.1fMB big=%.1fMB'
          % (len(names), missing, stale, total_d / 1048576.0, total_b / 1048576.0))
    return 0


def check():
    index = _load_index()
    bad = []
    names = cards()
    for name in names:
        src = os.path.join(SRC, name)
        display, big = _paths(name)
        rec = index['cards'].get(name)
        try:
            stamp = _stat(src)
        except OSError:
            continue
        if not rec or rec.get('src') != stamp or not os.path.exists(display) or not os.path.exists(big):
            bad.append(name)
    if bad:
        print('OUT OF SYNC: %d card(s), e.g. %s' % (len(bad), ', '.join(bad[:5])))
        return 1
    print('optimized avatars in sync (%d cards)' % len(names))
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(description='角色卡头像优化（展示图 + 大图）')
    ap.add_argument('--all', action='store_true', help='全量（增量：没变就跳过）')
    ap.add_argument('--name', action='append', default=[], help='只处理指定角色卡，可重复')
    ap.add_argument('--force', action='store_true', help='忽略索引，强制重生成')
    ap.add_argument('--prune', action='store_true', help='删除源卡已不存在的派生图')
    ap.add_argument('--report', action='store_true')
    ap.add_argument('--check', action='store_true')
    args = ap.parse_args(argv)

    if args.report:
        return report()
    if args.check:
        return check()
    if not args.all and not args.name:
        ap.print_help()
        return 2

    index = _load_index()
    os.makedirs(BIG_DIR, exist_ok=True)
    rc = 0
    if args.all:
        rc = run_all(force=args.force, prune=args.prune)
    if args.name:
        # run_all 有自己的一份索引，这里重新读，别拿旧索引把它覆盖掉
        index = _load_index()
        for name in args.name:
            result = optimize(name, index, force=args.force)
            print('%s: %s' % (name, result), flush=True)
            if result == 'fail':
                rc = 1
        _save_index(index)
    return rc


if __name__ == '__main__':
    sys.exit(main())

