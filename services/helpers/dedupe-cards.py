#!/usr/bin/env python3
"""Remove the duplicated character-card chunk (chara vs ccv3).

SillyTavern writes the same JSON twice on every save: a 'chara' chunk (spec
chara_card_v2) and a 'ccv3' chunk (spec chara_card_v3), the second differing
only in those two marker fields. For cards without V3 assets this doubles the
metadata for no benefit.

Usage:
  dedupe-cards.py --all --keep chara            # clean every card
  dedupe-cards.py --name "foo.png" --keep chara # one card
  dedupe-cards.py --all --dry-run               # report only
"""
import argparse
import base64
import json
import os
import struct
import sys
import tempfile

# 默认目录与酒馆一致；手动安装 / 多用户时用 TT_USER 覆盖
CHARS_DIR = os.path.join('data', os.environ.get('TT_USER', 'default-user'), 'characters')
TEXT_CHUNKS = ('tEXt',)


def iter_chunks(data):
    off = 8
    while off + 8 <= len(data):
        length = struct.unpack('>I', data[off:off + 4])[0]
        ctype = data[off + 4:off + 8].decode('ascii', 'ignore')
        start = off
        end = off + 12 + length
        yield ctype, data[off + 8:off + 8 + length], start, end
        off = end


def read_text_chunks(data):
    out = {}
    spans = {}
    for ctype, payload, start, end in iter_chunks(data):
        if ctype in TEXT_CHUNKS:
            key, _, value = payload.partition(b'\x00')
            k = key.decode('latin1')
            out[k] = value
            spans[k] = (start, end)
    return out, spans


def normalized(payload):
    try:
        obj = json.loads(base64.b64decode(payload).decode('utf-8'))
    except Exception:
        return None
    if not isinstance(obj, dict):
        return None
    obj.pop('spec', None)
    obj.pop('spec_version', None)
    return obj


def process(path, keep, dry_run):
    with open(path, 'rb') as fh:
        data = fh.read()
    if data[:8].hex() != '89504e470d0a1a0a':
        return None
    chunks, spans = read_text_chunks(data)
    if 'chara' not in chunks or 'ccv3' not in chunks:
        return None
    a = normalized(chunks['chara'])
    b = normalized(chunks['ccv3'])
    if a is None or b is None or a != b:
        return None
    drop = 'ccv3' if keep == 'chara' else 'chara'
    start, end = spans[drop]
    new = data[:start] + data[end:]
    result = {'path': path, 'old': len(data), 'new': len(new), 'dropped': drop}
    if dry_run:
        return result
    tmp = tempfile.NamedTemporaryFile(dir=os.path.dirname(path), suffix='.tmp', delete=False)
    try:
        tmp.write(new)
        tmp.close()
        os.replace(tmp.name, path)
    except Exception:
        os.unlink(tmp.name)
        raise
    return result


def classify(path):
    """判断一张卡能不能安全去重。

    - identical: chara 与 ccv3 去掉 spec 标记后内容完全一样 → 可以安全删一份
    - different: 两边内容真的不同（可能有 V3 专属字段/assets）→ 跳过，等用户决定
    - single:    只有其中一份 → 不是去重对象
    - invalid:   解析失败
    """
    with open(path, 'rb') as fh:
        data = fh.read()
    if data[:8].hex() != '89504e470d0a1a0a':
        return None
    chunks, _ = read_text_chunks(data)
    has_a, has_b = 'chara' in chunks, 'ccv3' in chunks
    if not has_a and not has_b:
        return None
    if has_a != has_b:
        return {'state': 'single', 'name': os.path.basename(path)}
    a = normalized(chunks['chara'])
    b = normalized(chunks['ccv3'])
    if a is None or b is None:
        return {'state': 'invalid', 'name': os.path.basename(path)}
    if a == b:
        return {'state': 'identical', 'name': os.path.basename(path)}
    # 找出顶层差异字段，给用户一句人话（不打印内容，避免把角色设定倒进日志）
    keys = sorted(set(a) | set(b))
    diff = [k for k in keys if a.get(k) != b.get(k)]
    return {
        'state': 'different',
        'name': os.path.basename(path),
        'diffKeys': diff[:8],
        'charaKeys': len(a),
        'ccv3Keys': len(b),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--keep', choices=['chara', 'ccv3'], default='chara')
    ap.add_argument('--all', action='store_true')
    ap.add_argument('--name', default=None)
    ap.add_argument('--dry-run', action='store_true')
    ap.add_argument('--classify', action='store_true',
                    help='只分类：完全相同 / 内容不同 / 单份，输出 JSON')
    args = ap.parse_args()

    if args.classify:
        names = [n for n in sorted(os.listdir(CHARS_DIR)) if n.lower().endswith('.png')]
        identical, different, single, invalid = [], [], [], []
        for name in names:
            try:
                res = classify(os.path.join(CHARS_DIR, name))
            except Exception as e:                     # 坏图不该拖垮整轮
                invalid.append({'name': name, 'error': str(e)})
                continue
            if not res:
                continue
            {'identical': identical, 'different': different,
             'single': single, 'invalid': invalid}[res['state']].append(res)
        print(json.dumps({
            'mode': 'classify',
            'cards': len(names),
            'identical': len(identical),
            'different': len(different),
            'single': len(single),
            'invalid': len(invalid),
            'differentCards': different[:50],
        }, ensure_ascii=False))
        return 0

    if not args.all and not args.name:
        print('specify --all or --name')
        return 2

    names = ([args.name] if args.name else
             [n for n in sorted(os.listdir(CHARS_DIR)) if n.lower().endswith('.png')])

    done, saved, skipped = 0, 0, 0
    different = []
    for name in names:
        path = os.path.join(CHARS_DIR, name)
        if not os.path.exists(path):
            skipped += 1
            continue
        try:
            cls = classify(path)
            if cls and cls['state'] == 'different':
                different.append(name)                 # 内容不同：跳过，留给用户决定
                continue
            res = process(path, args.keep, args.dry_run)
        except Exception as e:
            print(f'FAIL {name}: {e}', file=sys.stderr)
            continue
        if res:
            done += 1
            saved += res['old'] - res['new']
    print(json.dumps({
        'mode': 'dry-run' if args.dry_run else 'applied',
        'keep': args.keep,
        'cards': len(names),
        'deduped': done,
        'skipped': skipped,
        'skippedDifferent': different[:50],
        'skippedDifferentCount': len(different),
        'savedMB': round(saved / 1024 / 1024, 1),
    }, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())
