# SPDX-License-Identifier: GPL-3.0-or-later
# The network side of a pretended iPhone (airplay.test.mjs). One JSON command per line comes in, one answer goes out.
import base64, json, socket, struct, sys, threading, time, urllib.request

GROUP = ("224.0.0.251", 5353)
probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
probe.connect(GROUP)
me = probe.getsockname()[0]
udp = [socket.socket(socket.AF_INET, socket.SOCK_DGRAM) for _ in range(3)]  # sound, control, timing
for u in udp:
    u.bind((me, 0))
asked, pressed, line, ports = [], [], None, None


def name(*parts):
    return b"".join(bytes([len(p)]) + p.encode() for p in parts) + b"\0"


# The remote control of the phone, and who asks for it.
web = socket.create_server((me, 0))


def remote():
    while True:
        c, _ = web.accept()
        q = c.recv(4096).decode()
        pressed.append([q.split(" ")[1], [l.split(": ")[1] for l in q.split("\r\n") if l.startswith("Active-Remote")][0]])
        c.sendall(b"HTTP/1.1 204 No Content\r\n\r\n")
        c.close()


def bonjour():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
    s.bind(("", 5353))
    s.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, socket.inet_aton(GROUP[0]) + socket.inet_aton(me))
    who = name("iTunes_Ctrl_ABCDEF0123456789", "_dacp", "_tcp", "local")
    while True:
        q, _ = s.recvfrom(9000)
        if q[2] < 128 and who in q:
            data = struct.pack(">HHH", 0, 0, web.getsockname()[1]) + name("iPhone", "local")
            s.sendto(struct.pack(">HHHHHH", 0, 0x8400, 0, 1, 0, 0) + who + struct.pack(">HHIH", 33, 0x8001, 120, len(data)) + data, GROUP)


def control():
    while True:
        d, _ = udp[1].recvfrom(100)
        if d[1] == 0xD5:
            asked.append(list(struct.unpack(">HH", d[4:8])))


for t in (remote, bonjour, control):
    threading.Thread(target=t, daemon=True).start()


def rtsp(c):
    global line, ports
    body = base64.b64decode(c.get("body", ""))
    if c.get("connect"):
        line = socket.create_connection((me, c["connect"]), timeout=5)
    h = {"CSeq": "7", **c.get("headers", {})}
    if c["method"] == "SETUP":
        h["Transport"] = "RTP/AVP/UDP;unicast;interleaved=0-1;mode=record;control_port=%d;timing_port=%d" % (udp[1].getsockname()[1], udp[2].getsockname()[1])
    if body:
        h["Content-Length"] = str(len(body))
    try:
        line.sendall(("%s rtsp://x/1 RTSP/1.0\r\n" % c["method"] + "".join("%s: %s\r\n" % i for i in h.items()) + "\r\n").encode() + body)
        got = b""
        while b"\r\n\r\n" not in got:
            d = line.recv(4096)
            if not d:
                return {"closed": True}
            got += d
    except OSError:
        return {"closed": True}
    head, rest = got.decode().split("\r\n\r\n", 1)
    lines = head.split("\r\n")
    r = {"code": int(lines[0].split(" ")[1]), "headers": dict(l.split(": ", 1) for l in lines[1:]), "body": rest}
    if c["method"] == "SETUP" and r["code"] == 200:
        ports = {k: int(v) for k, v in (p.split("=") for p in r["headers"]["Transport"].split(";") if "_port=" in p)}
    return r


def do(c):
    what = c["do"]
    if what == "rtsp":
        return rtsp(c)
    if what == "send":
        for n, data in c["packets"]:
            p = struct.pack(">BBHII", 0x80, 0x60, n, 0, 0) + base64.b64decode(data)
            if c.get("again"):
                udp[1].sendto(struct.pack(">BBH", 0x80, 0xD6, 1) + p, (me, ports["control_port"]))
            else:
                udp[0].sendto(p, (me, ports["server_port"]))
            time.sleep(0.004)
        return {}
    if what == "find":
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.settimeout(3)
        s.sendto(struct.pack(">HHHHHH", 9, 0, 1, 0, 0, 0) + name("_raop", "_tcp", "local") + struct.pack(">HH", 12, 1), GROUP)
        return {"text": s.recv(9000).decode("latin1")}
    if what == "get":
        with urllib.request.urlopen(c["url"], timeout=5) as r:
            return {"data": base64.b64encode(r.read(c["bytes"])).decode(), "type": r.headers["Content-Type"]}
    if what == "seen":
        return {"asked": asked, "pressed": pressed}
    if what == "time":
        udp[2].settimeout(5)
        q = b"\x80\xd2\0\7" + bytes(20) + b"12345678"
        udp[2].sendto(q, (me, ports["timing_port"]))
        while True:
            d = udp[2].recv(100)
            if d[1] == 0xD3:
                return {"same": d[8:16] == b"12345678"}


for text in sys.stdin:
    try:
        out = do(json.loads(text))
    except Exception as e:
        out = {"error": repr(e)}
    print(json.dumps(out), flush=True)
