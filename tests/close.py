# SPDX-License-Identifier: GPL-3.0-or-later
"""Closing while the client still sends must not lose the close message.

Runs inside Linux next to the core: WSL's port relay to Windows can itself lose the end of a
connection that closes during a large upload. Input: {"url", "token"} as JSON on stdin.
"""
import collections
import json
import socket
import sys

arg = json.load(sys.stdin)
port = int(arg['url'].rsplit(':', 1)[1])
head = f"Host: 127.0.0.1\r\nAuthorization: Bearer {arg['token']}\r\n"
upgrade = ('GET /v1/audio/pcm HTTP/1.1\r\n' + head + 'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n'
           'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n').encode()
size = 300 * 1024
frame = bytes([0x82, 0xff]) + size.to_bytes(8, 'big') + bytes(4 + size)
post = ('POST /v1/commands HTTP/1.1\r\n' + head + 'Content-Length: 3000000\r\n\r\n').encode() + bytes(3000000)


def talk(first, then, want):
    try:
        with socket.create_connection(('127.0.0.1', port), timeout=2) as s:
            got = b''
            if first:
                s.sendall(first)
                while b'\r\n\r\n' not in got:
                    got += s.recv(4096)
                got = got.split(b'\r\n\r\n', 1)[1]
            s.sendall(then)
            while part := s.recv(4096):
                got += part
            return 'ok' if want in got else 'answer lost'
    except OSError as e:
        return type(e).__name__


tally = collections.Counter()
for _ in range(100):
    tally['websocket ' + talk(upgrade, frame, b'\x88')] += 1
    tally['http ' + talk(b'', post, b' 413 ')] += 1
print(json.dumps(tally, sort_keys=True))
