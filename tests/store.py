# SPDX-License-Identifier: GPL-3.0-or-later
# A pretended online store (online-store.test.mjs): /good is Quint's, /other somebody else's. /set/KEY/VALUE changes it.
import hashlib, http.server, io, json, sys, threading, time, zipfile

program = open(sys.argv[1], "rb").read()
icon = b"\x89PNG\r\n\x1a\n" + bytes(500)
script = b"#!/bin/sh\necho this is not a program\n"
now = {"version": "1.0"}


def about(id, **more):
    return {"id": id, "name": id.title(), "version": "1.0", "description": "Test", "author": "Quint", **more}


def pack(id, data=program, **more):
    """As an ordinary zip program makes it."""
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("addon.json", json.dumps(about(id, **more)))
        z.writestr("addon.elf", data)
        z.writestr("icon.png", icon)
    return out.getvalue()


def promise(url, data):
    return {"url": url, "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)}


files = {}


def offer(id, data=None, url=None, **more):
    data = data or pack(id, **more)
    url = url or "files/%s-%s.qnt" % (id, hashlib.sha256(data).hexdigest()[:8])
    files[url.split("/")[-1]] = data
    return {**about(id, **more), **promise(url, data)}


def catalog(which):
    lounge = {**offer("lounge", version=now["version"]), "icon": promise("icon.png", icon)}
    theirs = offer("theirs", author="Somebody")
    if which == "other":
        return [offer("lounge", version="9"), theirs]
    if "steal" in now:
        return [theirs]
    half = about("half")
    return [lounge, {**offer("broken"), "sha256": "0" * 64}, offer("text", pack("text", script)), offer("swapped", pack("lounge")), offer("nozip", program),
            {**offer("gone"), "url": "files/gone"}, offer("../evil"), {**offer("evil"), "url": "../x"}, half, 5]


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        p = self.path.strip("/").split("/")
        code, data = 200, b""
        if p[0] == "set":
            now[p[1]] = p[2]
        elif now.get("slow") == "1" and p[1] == "catalog.json":
            time.sleep(1)
            code = 503
        elif "down" in now and p[0] == "good" and p[1] == "catalog.json":
            code = 500
        elif p[1] == "catalog.json":
            data = json.dumps({"format": 1, "addons": catalog(p[0])}).encode()
        elif p[1] == "quint.json" and "quint" in now:
            data = json.dumps({"format": 1, "version": now["quint"], **promise("quint.elf", program)}).encode()
        elif p[1] == "quint.elf":
            data = program if now.get("cut") != "1" else program[:-5]
        elif p[1] == "icon.png":
            data = icon
        elif len(p) > 2 and p[2] in files:
            data = files[p[2]]
        else:
            code = 404
        self.send_response(code)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
print(server.server_port, flush=True)
threading.Thread(target=server.serve_forever, daemon=True).start()
sys.stdin.read()
