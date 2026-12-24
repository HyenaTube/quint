# SPDX-License-Identifier: GPL-3.0-or-later
# Things on a home network, pretended: a Subsonic server (/rest/...), a phone that takes events (NOTIFY),
# and /seen, which lists every request so far. Prints its port.
import hashlib, json, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit, parse_qs
seen = []
song = lambda i, **m: dict(id=str(i), title='Söng %s' % i, artist='Artist', album='Album', duration=100 + int(i), coverArt='c%s' % i, **m)
calls = {
    'ping': {},
    'getStarred2': {'starred2': {'song': [song(1), song(2), song(1)]}},
    'getPlaylists': {'playlists': {'playlist': [{'id': 'a b', 'name': 'Road trip'}, {'id': 'a b', 'name': 'Road trip again'}, {'id': 'e', 'name': 'Empty'}]}},
    'getPlaylist': {'playlist': {'entry': [song(3)]}},
    'getRandomSongs': {'randomSongs': {}},
    'getAlbumList2': {'albumList2': {'album': [{'id': 'al', 'name': 'New one'}]}},
    'getAlbum': {'album': {'song': [song(4), song(5)]}},
}
class H(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def log_message(self, *a): pass
    def give(self, body, status=200):
        self.send_response(status); self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_NOTIFY(self):
        body = self.rfile.read(int(self.headers.get('Content-Length', 0))).decode()
        seen.append({'method': 'NOTIFY', 'sid': self.headers['SID'], 'seq': self.headers['SEQ'], 'body': body}); self.give(b'')
    def do_GET(self):
        u = urlsplit(self.path); q = {k: v[0] for k, v in parse_qs(u.query).items()}
        if u.path == '/seen': return self.give(json.dumps(seen).encode())
        seen.append({'method': 'GET', 'path': u.path, 'query': q})
        name = u.path.rsplit('/', 1)[1]
        if not u.path.startswith('/rest/') or name not in calls: return self.give(b'no', 404)
        ok = q.get('u') == 'me' and q.get('t') == hashlib.md5(('sesame' + q.get('s', '')).encode()).hexdigest() and q.get('f') == 'json'
        r = dict(calls[name], status='ok') if ok else {'status': 'failed', 'error': {'code': 40, 'message': 'Wrong username or password'}}
        if name == 'getPlaylist' and q.get('id') == 'e': r['playlist'] = {}
        self.give(json.dumps({'subsonic-response': r}).encode())
s = ThreadingHTTPServer(('127.0.0.1', 0), H)
print(s.server_port, flush=True)
import threading
threading.Thread(target=s.serve_forever, daemon=True).start()
sys.stdin.read()
