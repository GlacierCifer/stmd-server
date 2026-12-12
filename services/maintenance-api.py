#!/usr/bin/env python3
"""Tiny local control API for the companion browser app.

Listens on 127.0.0.1 only; nginx exposes it under /tt-maintenance/ behind the
same basic auth as SillyTavern.
"""
import json
import os
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE = os.environ.get('TT_ST', '/root/SillyTavern-1.19.1')
AUTO_FLAG = '/root/.tavern-dedupe-auto'
CHARS = os.path.join(BASE, 'data/default-user/characters')


def stats():
    cards = 0
    ccv3 = 0
    total = 0
    for name in os.listdir(CHARS):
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
        args = ['python3', 'tools/dedupe-cards.py', '--keep', keep]
        args += ['--all'] if scope == 'all' else ['--name', str(scope)]
        try:
            out = subprocess.run(args, cwd=BASE, capture_output=True, text=True, timeout=900)
            self._send(200, {
                'ok': out.returncode == 0,
                'output': out.stdout.strip()[-500:],
                'error': out.stderr.strip()[-300:],
                'stats': stats(),
            })
        except Exception as e:
            self._send(500, {'error': str(e)})


if __name__ == '__main__':
    ThreadingHTTPServer(('127.0.0.1', 8931), Handler).serve_forever()
