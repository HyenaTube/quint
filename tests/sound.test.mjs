// SPDX-License-Identifier: GPL-3.0-or-later
// The settings of Quint itself, and the sound settings with real sound: what comes out is measured.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { after, before, test } from 'node:test';
import { Client } from '../mock/client.mjs';
import { checked, inLinux, startCore } from './harness.mjs';

const linux = (script, args, stdio) => (process.platform === 'win32' ? spawn('wsl.exe', ['-d', 'Ubuntu', '--exec', 'bash', '-c', script, 'bash', ...args], { stdio }) : spawn('bash', ['-c', script, 'bash', ...args], { stdio }));
// Eight seconds each: a low tone left and a high one right, a loud one, and silent MP3s with and without a note about their length.
const server = `
import http.server, math, struct, sys, threading
rate = 44100
def wav(left, right, loud=12000):
    n = rate * 8
    one = [struct.pack("<hh", int(loud * math.sin(2 * math.pi * left * i / rate)), int(loud * math.sin(2 * math.pi * right * i / rate))) for i in range(rate)]
    data = b"".join(one) * 8
    return b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 2, rate, rate * 4, 4, 16) + b"data" + struct.pack("<I", len(data)) + data
def frame(kbit): return bytes([255, 0xFB, {128: 9, 192: 11}[kbit] << 4, 0]) + bytes(144 * kbit * 1000 // 44100 - 4)
def xing(n):
    f = bytearray(frame(128)); f[36:44] = b"Xing\\0\\0\\0\\1"; f[44:48] = struct.pack(">I", n); return bytes(f)
id3 = b"ID3\\3\\0\\0\\0\\0\\1\\0" + bytes(128)
files = {"/tone.wav": wav(60, 1000), "/loud.wav": wav(300, 300, 30000), "/even.mp3": id3 + frame(128) * 400, "/noted.mp3": xing(300) + (frame(128) + frame(192)) * 150, "/uneven.mp3": (frame(128) + frame(192)) * 200, "/text.mp3": b"nothing to hear" * 99}
try: files["/song.mp3"] = open("refs/radio305-ps5/tests/assets/music/a.mp3", "rb").read()
except OSError: pass
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        d = files.get(self.path); r = self.headers.get("Range"); at = int(r[6:].split("-")[0]) if r and d else 0
        self.send_response(404 if not d else 206 if r else 200)
        if r and d: self.send_header("Content-Range", "bytes %d-%d/%d" % (at, len(d) - 1, len(d)))
        self.send_header("Content-Length", str(len(d or b"") - at)); self.end_headers()
        try: self.wfile.write((d or b"")[at:])
        except OSError: pass
    def log_message(self, *a): pass
s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=s.serve_forever, daemon=True).start()
print(s.server_port, flush=True)
sys.stdin.read()
`;
const measure = `
import array, json, math, sys, urllib.request, urllib.error
def get(at):
    q = urllib.request.Request(sys.argv[1], headers={"Range": "bytes=%d-" % at} if at else {})
    return urllib.request.urlopen(q).read()
try: d = get(0)
except urllib.error.HTTPError as e: print(json.dumps({"status": e.code})); sys.exit()
rate = int.from_bytes(d[24:28], "little"); a = array.array("h", d[44:])
def tone(c, hz):  # its strength in the third and fourth second
    x = a[c::2][2 * rate:4 * rate]; w = 2 * math.pi * hz / rate
    return round(2 * math.hypot(sum(v * math.cos(w * i) for i, v in enumerate(x)), sum(v * math.sin(w * i) for i, v in enumerate(x))) / max(1, len(x)))
at = 44 + 4 * 3 * rate + 2
print(json.dumps({"size": len(d), "told": int.from_bytes(d[40:44], "little"), "rate": rate, "ms": round(len(a) / 2 / rate * 1000), "peak": max(max(a), -min(a)), "same": a[0::2] == a[1::2],
    "tones": [tone(0, 60), tone(0, 1000), tone(1, 60), tone(1, 1000), tone(0, 300)] if len(sys.argv) > 2 else [], "jump": len(d) > at and get(at) == d[at:]}))
`;
let core, web, base, music, speaker;
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
const set = (p) => core.admin.put('/v1/preferences', p);
const plain = { bands: [0, 0, 0, 0, 0], mono: false, boost: 0 };
const hear = (url, tones) => JSON.parse(inLinux('exec python3 -I -c "$@"', measure, url, ...(tones ? ['tones'] : [])));
/** What the player would be told to play for this address. */
async function told(url, mimeType) {
  const { seq } = await core.admin.get('/v1/state');
  await music.put('/v1/audio/source', { kind: 'url', url, mimeType });
  return next(seq);
}
async function next(seq) {
  for (const end = Date.now() + 5000; Date.now() < end; await wait(50)) {
    await speaker.put('/v1/output', { active: true });
    const e = (await speaker.get(`/v1/events/poll?since=${seq}&timeoutMs=0`)).events.findLast((x) => x.type === 'output');
    if (e) return e;
  }
  assert.fail('nothing to play');
}

before(async () => {
  web = linux('exec python3 -I -c "$1"', [server], ['pipe', 'pipe', 'inherit']);
  core = await startCore();
  checked(core.admin);
  base = `http://127.0.0.1:${await new Promise((ok) => web.stdout.once('data', (d) => ok(Number(String(d)))))}`;
  const add = async (id, capabilities) => new Client(core.keys.url, (await core.admin.post('/v1/addons', { id, name: id, capabilities })).token);
  music = await add('music', ['transport', 'audio.url']);
  speaker = await add('speaker', ['audio.output']);
  await core.admin.post('/v1/addons/music/activate', {});
  await speaker.put('/v1/output', { active: true });
});
after(async () => {
  web.stdin.end();
  inLinux('rm "$1/preferences.json"', core.dir);
  await core.stop();
});

test('settings of Quint: checked, kept, told to addons', async () => {
  const first = { deviceName: null, ...plain, autoUpdate: true };
  assert.deepEqual(await core.admin.get('/v1/preferences'), first);
  for (const bad of [{ bands: [0, 0, 0, 0] }, { bands: [0, 0, 0, 0, 13] }, { bands: [0, 0, 0, 0, 'x'] }, { boost: 20 }, { mono: 'yes' }, { deviceName: 'x'.repeat(61) }, { other: 1 }]) await assert.rejects(set(bad), { status: 422 }, JSON.stringify(bad));
  await assert.rejects(music.put('/v1/preferences', { mono: true }), { status: 403 });
  const { seq } = await core.admin.get('/v1/state');
  await set({ deviceName: 'Living room', autoUpdate: false });
  assert.ok((await music.get(`/v1/events/poll?since=${seq}&timeoutMs=2000`)).events.some((e) => e.changed?.includes('preferences')));
  assert.equal((await music.get('/v1/status')).deviceName, 'Living room');
  assert.deepEqual(JSON.parse(inLinux('cat "$1/preferences.json"', core.dir)), { ...first, deviceName: 'Living room', autoUpdate: false });
  await set({ deviceName: '  ' });
  assert.equal((await core.admin.get('/v1/status')).deviceName, null);
});

test('with everything off the address stays as it is', async () => {
  assert.equal((await told(base + '/tone.wav', 'audio/wav')).url, base + '/tone.wav');
  await set({ mono: true });
  for (const [url, type] of [['https://x.y/a.mp3', 'audio/mpeg'], [base + '/a.aac', 'audio/aac']]) assert.equal((await told(url, type)).url, url, 'one it cannot read');
  await set(plain);
});

test('mono, and jumping gives the same sound', async () => {
  await set({ ...plain, mono: true });
  const e = await told(base + '/tone.wav', 'audio/x-wav');
  assert.equal(e.mimeType, 'audio/wav');
  const h = hear(e.url, true);
  assert.deepEqual([h.size, h.told, h.ms, h.same, h.jump], [8 * 44100 * 4 + 44, 8 * 44100 * 4, 8000, true, true]);
  for (const v of h.tones.slice(0, 4)) assert.ok(Math.abs(v - 6000) < 60, String(h.tones));
});

test('the equaliser changes its part and leaves the rest', async () => {
  const near = (v, dB) => assert.ok(Math.abs(20 * Math.log10(v / 12000) - dB) < 1.2, `${v} is not ${dB} dB`);
  await set({ ...plain, bands: [6, 0, 0, 0, 0] });
  let { tones } = hear((await told(base + '/tone.wav', 'audio/wav')).url, true);
  near(tones[0], 6); near(tones[3], 0);
  await set({ ...plain, bands: [0, 0, -12, 0, 0] });
  ({ tones } = hear((await told(base + '/tone.wav', 'audio/wav')).url, true));
  near(tones[0], 0); near(tones[3], -12);
});

test('louder without cracking', async () => {
  await set({ ...plain, boost: 6 });
  assert.ok(Math.abs(hear((await told(base + '/tone.wav', 'audio/wav')).url).peak - 23943) < 30);
  await set({ ...plain, boost: 9 });
  const h = hear((await told(base + '/loud.wav', 'audio/wav')).url, true);
  assert.ok(h.peak <= 32700 && h.tones[4] > 32000, JSON.stringify(h));
});

test('MP3s of every kind keep their length', async () => {
  await set({ ...plain, mono: true });
  for (const [name, frames] of [['even', 400], ['noted', 300], ['uneven', 400]]) {
    const h = hear((await told(`${base}/${name}.mp3`, 'audio/mpeg')).url);
    assert.ok(Math.abs(h.ms - frames * 1152 / 44.1) < 60, `${name}: ${h.ms}`);
    assert.equal(h.size, h.told + 44);
  }
  assert.equal(hear((await told(base + '/text.mp3', 'audio/mpeg')).url).status, 404);
  assert.equal(hear((await told(base + '/none.mp3', 'audio/mpeg')).url).status, 404);
  const song = hear((await told(base + '/song.mp3', 'audio/mpeg')).url);
  if (song.status !== 404) assert.ok(song.peak > 1000 && song.ms > 1000 && song.size === song.told + 44, JSON.stringify(song));
});

test('a change is heard in the song that plays, where it was', async () => {
  await set(plain);
  await music.put('/v1/now-playing', { state: 'playing', title: 'T', durationMs: 8000 });
  const e = await told(base + '/tone.wav', 'audio/wav');
  await music.put('/v1/audio/playback', { playing: true });
  await speaker.put('/v1/output/status', { source: e.source, jump: e.jump, state: 'playing', positionMs: 3000 });
  const { seq } = await core.admin.get('/v1/state');
  await set({ mono: true });
  await set({ boost: 3 });
  const n = await next(seq);
  assert.ok(n.url !== e.url && n.playing && n.source > e.source && n.positionMs >= 3000 && n.positionMs < 5500, JSON.stringify(n));
  await wait(900);
  assert.equal((await speaker.get(`/v1/events/poll?since=${n.seq}&timeoutMs=0`)).events.filter((x) => x.type === 'output').length, 0, 'once for all changes');
});
