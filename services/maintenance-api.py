#!/usr/bin/env python3
"""Tiny local control API for the companion browser app.

Listens on 127.0.0.1 only; nginx exposes it under /tt-maintenance/ behind the
same basic auth as SillyTavern.
"""
import json
import os
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE = os.environ.get('TT_ST', os.getcwd())
USER = os.environ.get('TT_USER', 'default-user')
AUTO_FLAG = os.environ.get('TT_AUTO_FLAG', os.path.join(os.path.expanduser('~'), '.tavern-dedupe-auto'))
CHARS = os.path.join(BASE, 'data', USER, 'characters')
HERE = os.path.dirname(os.path.abspath(__file__))


def dedupe_script():
    """脚本优先级：显式指定 → 与本文件同级的副本 → 旧安装位置 → 酒馆 tools/ 下的旧副本。

    以前优先用 `<酒馆>/tools/dedupe-cards.py`，但那是历史遗留（早先手工拷过去的一份），
    升级后它不会跟着变，导致新功能（--classify）用不上。
    """
    candidates = [
        os.environ.get('TT_DEDUPE'),
        os.path.join(HERE, 'helpers', 'dedupe-cards.py'),
        '/opt/tavern-tools/services/helpers/dedupe-cards.py',
        os.path.join(BASE, 'tools', 'dedupe-cards.py'),
    ]
    for path in candidates:
        if path and os.path.exists(path):
            return path
    return None


def parse_last_json(text):
    """脚本最后一行是 JSON；找不到就返回 None（由调用方退回原文）。"""
    for line in reversed((text or '').strip().splitlines()):
        line = line.strip()
        if not line.startswith('{'):
            continue
        try:
            return json.loads(line)
        except Exception:
            continue
    return None


def stats():
    cards = 0
    ccv3 = 0
    total = 0
    try:
        names = os.listdir(CHARS)
    except OSError:
        # 还没建角色目录 / 手动安装路径不同：返回 0 而不是让 /status 500
        return {'cards': 0, 'withCcv3': 0, 'totalMB': 0.0, 'auto': os.path.exists(AUTO_FLAG)}
    for name in names:
        if not name.lower().endswith('.png'):
            continue
        path = os.path.join(CHARS, name)
        cards += 1
        total += os.path.getsize(path)
        with open(path, 'rb') as fh:
            head = fh.read(4096)
            if b'ccv3' in head:
                ccv3 += 1
    return {'cards': cards, 'withCcv3': ccv3, 'totalMB': round(total / 1048576, 1),
            'auto': os.path.exists(AUTO_FLAG)}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith('/status'):
            self._send(200, stats())
        else:
            self._send(404, {'error': 'not found'})

    def do_POST(self):
        if self.path.startswith('/auto'):
            try:
                length = int(self.headers.get('Content-Length') or 0)
                payload = json.loads(self.rfile.read(length) or b'{}')
            except Exception:
                payload = {}
            enabled = bool(payload.get('enabled'))
            if enabled:
                open(AUTO_FLAG, 'w').close()
            elif os.path.exists(AUTO_FLAG):
                os.remove(AUTO_FLAG)
            self._send(200, {'auto': enabled})
            return
        if not self.path.startswith('/dedupe'):
            self._send(404, {'error': 'not found'})
            return
        try:
            length = int(self.headers.get('Content-Length') or 0)
            payload = json.loads(self.rfile.read(length) or b'{}')
        except Exception:
            payload = {}
        keep = payload.get('keep', 'chara')
        if keep not in ('chara', 'ccv3'):
            self._send(400, {'error': 'keep must be chara or ccv3'})
            return
        scope = payload.get('scope', 'all')
        # scope 会被拼成 `--name <值>` 再 join 到角色卡目录：只允许纯文件名，
        # 否则 `../User Avatars/x.png` 这类值能越出 characters/ 去改别的 PNG
        if scope != 'all':
            scope = str(scope)
            if not scope or scope != os.path.basename(scope) or scope.startswith('.'):
                self._send(400, {'error': 'scope 只能是 all 或单个角色卡文件名'})
                return
        script = dedupe_script()
        if not script:
            self._send(500, {'error': '找不到 dedupe-cards.py（tools/ 或 /opt/tavern-tools 里都没有）'})
            return
        if payload.get('compare'):
            args = [sys.executable, script, '--classify']
        else:
            args = [sys.executable, script, '--keep', keep]
            args += ['--all'] if scope == 'all' else ['--name', str(scope)]
            if payload.get('dryRun') or payload.get('dry'):
                args.append('--dry-run')
        try:
            out = subprocess.run(args, cwd=BASE, capture_output=True, text=True, timeout=900)
            self._send(200, {
                'ok': out.returncode == 0,
                'report': parse_last_json(out.stdout),
                'output': out.stdout.strip()[-500:],
                'error': out.stderr.strip()[-300:],
                'stats': stats(),
            })
        except Exception as e:
            self._send(500, {'error': str(e)})


if __name__ == '__main__':
    ThreadingHTTPServer(('127.0.0.1', 8931), Handler).serve_forever()
