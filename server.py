#!/usr/bin/env python3
"""Local dev server for OmniFlow, with a small market-data proxy.

    python3 server.py            # http://127.0.0.1:5501/scene.html
    python3 server.py 8000       # other port

It serves the project folder like `python3 -m http.server`, plus one extra route:

    /api/yahoo?symbol=NQ=F&interval=1m&range=5d
    /api/yahoo?symbol=SPY&interval=1m&period1=<unix s>&period2=<unix s>

Yahoo Finance does not allow browser requests from other sites (no CORS header), so the
page cannot fetch it directly. This route fetches it server-side and passes the JSON back.
Only Yahoo's chart endpoint is reachable, with checked parameters, and answers are cached
for 2 seconds so several open tabs don't multiply the requests.

Yahoo's chart API is unofficial and for personal/educational use. CME futures (NQ=F, ES=F)
come through about 10 minutes delayed; US stocks and ETFs (QQQ, SPY) are real-time.
Standard library only, no installs needed.
"""

import json
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
YAHOO = 'https://query1.finance.yahoo.com/v8/finance/chart/'
SYMBOL_RE = re.compile(r'^[A-Za-z0-9.^=\-]{1,20}$')
INTERVALS = {'1m', '2m', '5m', '15m', '30m', '60m', '1h', '1d'}
RANGES = {'1d', '5d', '1mo', '3mo', '6mo', '1y'}
CACHE_SECONDS = 2.0

_cache = {}
_cache_lock = threading.Lock()


def fetch_yahoo(query):
    """Validate the query, fetch from Yahoo (or the cache), return (status, body bytes)."""
    q = urllib.parse.parse_qs(query)
    one = lambda k: (q.get(k) or [None])[0]
    symbol, interval = one('symbol'), one('interval') or '1m'
    if not symbol or not SYMBOL_RE.match(symbol):
        return 400, b'{"error":"bad symbol"}'
    if interval not in INTERVALS:
        return 400, b'{"error":"bad interval"}'
    params = {'interval': interval}
    if one('period1') and one('period2'):
        if not (one('period1').isdigit() and one('period2').isdigit()):
            return 400, b'{"error":"bad period"}'
        params['period1'], params['period2'] = one('period1'), one('period2')
    else:
        rng = one('range') or '1d'
        if rng not in RANGES:
            return 400, b'{"error":"bad range"}'
        params['range'] = rng

    url = YAHOO + urllib.parse.quote(symbol, safe='=^') + '?' + urllib.parse.urlencode(params)
    now = time.time()
    with _cache_lock:
        hit = _cache.get(url)
        if hit and now - hit[0] < CACHE_SECONDS:
            return hit[1], hit[2]

    req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0 (OmniFlow class project)'})
    try:
        with urllib.request.urlopen(req, timeout=8) as res:
            status, body = res.status, res.read()
    except urllib.error.HTTPError as e:
        status, body = e.code, e.read() or json.dumps({'error': f'Yahoo HTTP {e.code}'}).encode()
    except Exception as e:  # network down, timeout, DNS...
        status, body = 502, json.dumps({'error': f'Yahoo unreachable: {e}'}).encode()

    with _cache_lock:
        _cache[url] = (now, status, body)
        if len(_cache) > 200:
            for k, _ in sorted(_cache.items(), key=lambda kv: kv[1][0])[:100]:
                _cache.pop(k, None)
    return status, body


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def do_GET(self):
        path, _, query = self.path.partition('?')
        if path == '/api/yahoo':
            status, body = fetch_yahoo(query)
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if path == '/api/ping':
            body = b'{"ok":true}'
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    def end_headers(self):
        # Always serve fresh JS/CSS while developing
        self.send_header('Cache-Control', 'no-cache')
        super().end_headers()

    def log_message(self, fmt, *args):
        if not self.path.startswith('/api/yahoo'):  # keep the polling quiet
            super().log_message(fmt, *args)


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 5501
    server = ThreadingHTTPServer(('127.0.0.1', port), Handler)
    print(f'OmniFlow: http://127.0.0.1:{port}/scene.html  (Ctrl+C to stop)')
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
