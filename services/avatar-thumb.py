#!/usr/bin/env python3
"""用户头像缩图：把 User Avatars 里的 PNG 转成指定最大边长的 WebP（保留透明）。

用法：python3 avatar-thumb.py <源 png> <目标 webp> <最大边长>

为什么用 Pillow 而不是造轮子：服务器已经装了（背景压缩在用），WebP 编码质量也够。
缩图只在「列表/小图」场景用，原图路径和导出流程一点不动。
质量与角色卡头像的展示图对齐：最大边长 768、质量 86。
"""
import sys

from PIL import Image

src, dst, size = sys.argv[1], sys.argv[2], int(sys.argv[3])

img = Image.open(src)
img.load()

# 透明通道要保留（人设头像大量是镂空 PNG）；没有透明的转 RGB 体积更小
if img.mode in ('RGBA', 'LA', 'P'):
    img = img.convert('RGBA')
else:
    img = img.convert('RGB')

img.thumbnail((size, size), Image.LANCZOS)
img.save(dst, 'WEBP', quality=86, method=4)
print(f'{img.size[0]}x{img.size[1]}')
