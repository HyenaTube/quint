// SPDX-License-Identifier: GPL-3.0-or-later
// The GTA VI station against the real core. The game is pretended: files say what it does, and what it would
// play is written to heard.pcm.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { Client } from '../mock/client.mjs';
import { inLinux, startCore } from './harness.mjs';

const linux = (script, args, stdio) => (process.platform === 'win32' ? spawn('wsl.exe', ['-d', 'Ubuntu', '--exec', 'bash', '-c', script, 'bash', ...args], { stdio }) : spawn('bash', ['-c', script, 'bash', ...args], { stdio }));
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
let core, program, web, music, base;

// Two tones of 30 s, 44.1 kHz stereo and 48 kHz mono, from a server that cannot jump.
const server = `
import http.server, math, struct, sys, threading
def wav(rate, channels, hz):
    n = rate * 30
    one = [int(12000 * math.sin(2 * math.pi * hz * i / rate)) for i in range(rate)]
    data = b"".join(struct.pack("<h", v) * channels for v in one) * 30
    return b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, channels, rate, rate * channels * 2, channels * 2, 16) + b"data" + struct.pack("<I", len(data)) + data
import zlib
def png(r, g, b):  # 600x300, the colour in the middle and black at both sides
    row = b"\\0" + b"\\0\\0\\0" * 150 + bytes([r, g, b]) * 300 + b"\\0\\0\\0" * 150
    part = lambda k, d: struct.pack(">I", len(d)) + k + d + struct.pack(">I", zlib.crc32(k + d))
    return b"\\x89PNG\\r\\n\\x1a\\n" + part(b"IHDR", struct.pack(">IIBBBBB", 600, 300, 8, 2, 0, 0, 0)) + part(b"IDAT", zlib.compress(row * 300)) + part(b"IEND", b"")
files = {"/red.png": png(250, 10, 20), "/blue.png": png(10, 20, 250), "/bad.png": b"no picture", "/a.wav": wav(44100, 2, 440), "/b.wav": wav(48000, 1, 1000)}
try: files["/c.mp3"] = open("refs/radio305-ps5/tests/assets/music/a.mp3", "rb").read()
except OSError: pass
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        d = files.get(self.path)
        self.send_response(200 if d else 404); self.send_header("Content-Length", str(len(d or b""))); self.end_headers()
        try: self.wfile.write(d or b"")
        except OSError: pass
    def log_message(self, *a): pass
s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=s.serve_forever, daemon=True).start()
print(s.server_port, flush=True)
sys.stdin.read()
`;
const file = (name, on) => inLinux(on ? ': > "$1/$2"' : 'rm -f "$1/$2"', core.dir, name);
const state = () => core.admin.get('/v1/state');
const fields = async () => Object.fromEntries((await core.admin.get('/v1/addons/gta6/settings')).fields.map((f) => [f.key, f]));
async function until(what, check) {
  let v;
  for (const end = Date.now() + 9000; Date.now() < end; await sleep(80)) if ((v = await check())) return v;
  assert.fail(`${what}\n${program.text}`);
}
async function setting(key, value) {
  const { seq } = await state(), sent = await core.admin.post('/v1/addons/gta6/settings', { key, value });
  return until(`answer about ${key}`, async () => (await core.admin.get(`/v1/events/poll?since=${seq}&timeoutMs=0`)).events.find((e) => e.type === 'commandResult' && e.id === sent.id));
}
/** Loudness and pitch of the last half second that the game got. */
const heard = () => JSON.parse(inLinux(`exec python3 -I -c '
import array, json, sys
d = open(sys.argv[1], "rb").read()
a = array.array("h", d[len(d) // 4 * 4 - 96000:] if len(d) >= 96000 else b"")
l, r = a[0::2], a[1::2]
print(json.dumps({"bytes": len(d), "same": l == r, "peak": max(l, default=0), "hz": 2 * sum(1 for x, y in zip(l, l[1:]) if x < 0 <= y)}))
' "$1/heard.pcm"`, core.dir));

before(async () => {
  core = await startCore();
  web = linux('exec python3 -I -c "$1"', [server], ['pipe', 'pipe', 'inherit']);
  base = `http://127.0.0.1:${await new Promise((ok) => web.stdout.once('data', (d) => ok(Number(String(d)))))}`;
  const { token } = await core.admin.post('/v1/addons', { id: 'm', name: 'M', capabilities: ['transport', 'audio.url'] });
  music = new Client(core.keys.url, token);
  music.commands = [];
  (async () => {  // a small addon with one song
    let { seq } = await state();
    for (;;) {
      const r = await music.get(`/v1/events/poll?since=${seq}&timeoutMs=1000`).catch(() => null);
      if (!r) return;
      seq = r.lastSeq;
      for (const e of r.events) if (e.type === 'command') {
        music.commands.push(e.command.type);
        if (['play', 'pause'].includes(e.command.type)) { const playing = e.command.type === 'play'; await music.put('/v1/audio/playback', { playing }); await now(playing ? 'playing' : 'paused'); }
        await music.post(`/v1/commands/${e.id}/result`, { ok: true });
      }
    }
  })().catch(() => {});  // the core has stopped
  await core.admin.post('/v1/addons/m/activate', {});
  await music.put('/v1/audio/source', { kind: 'url', url: base + '/a.wav' });
  await now('paused');
  inLinux('mkdir -p "$1/addons/gta6"; echo "{\\"id\\":\\"gta6\\"}" > "$1/addons/gta6/addon.json"; : > "$1/addons/gta6/addon.elf"', core.dir);
  program = linux('exec "$HOME/ps5-build/music-bridge/addon-gta6" "$1"', [core.dir], ['ignore', 'pipe', 'inherit']);
  program.text = '';
  program.stdout.on('data', (d) => { program.text += d; });
  program.ended = new Promise((ok) => program.once('exit', ok));
  await until('registered', async () => (await core.admin.get('/v1/addons')).addons.some((a) => a.id === 'gta6' && a.hasSettings));
});
const now = (s) => music.put('/v1/now-playing', { state: s, title: 'Tone', artists: ['Us'], durationMs: 30000, positionMs: 0 });
after(async () => {
  inLinux('rm -rf "$1/addons" "$1/game" "$1/tuned" "$1/wheel" "$1/leonida" "$1/leonida.txt" "$1/disabled.json"', core.dir);
  await Promise.race([program.ended, sleep(6000).then(() => { program.kill(); throw new Error('the addon did not end'); })]);
  inLinux('rm -f "$1/heard.pcm"', core.dir);
  web.stdin.end();
  await core.stop();
});

test('without the game music plays over the PS5, with it only on the radio', async () => {
  const outside = [], play = async () => { await music.put('/v1/audio/playback', { playing: true }); await now('playing'); };
  const calm = async () => { const { audio } = await state(); return audio.output === null && audio.state === 'playing'; };
  await until('registered', async () => /Waiting for GTA VI/.test((await fields()).status.value));
  for (const round of [1, 2]) {
    music.commands.length = 0;
    await play();
    await until('plays over the PS5', calm);
    for (let i = 0; i < 25; ++i, await sleep(100)) assert.ok(await calm(), 'left alone, round ' + round);
    assert.deepEqual(music.commands, []);
    // The game starts while it plays, and a song is sent again before anybody tuned in.
    file('game', true);
    await until('taken and paused', async () => { const { audio } = await state(); return audio.output === 'gta6' && audio.state === 'paused' && music.commands.includes('pause'); });
    const before = music.commands.length;
    await play();
    await until('paused again', () => music.commands.length > before);
    for (let i = 0; i < 40; ++i, await sleep(100)) { const { audio } = await state(); if (audio.output !== 'gta6') outside.push(audio); }
    assert.deepEqual(outside, []);
    assert.ok(music.commands.every((c) => c === 'pause'), String(music.commands));
    file('game', false);
    await until('given back', async () => { const { audio } = await state(); return audio.output === null && audio.state === 'paused'; });
  }
  music.commands.length = 0;
});

test('tuning in plays the music in the game, leaving pauses it', async () => {
  assert.match((await fields()).status.value, /Waiting for GTA VI/);
  file('game', true);
  await until('waits for the radio', async () => /Waiting for the game/.test((await fields()).status.value));
  file('wheel', true);
  await until('on the wheel', async () => /pick Quint/.test((await fields()).status.value));
  await until('the song is on the wheel', () => program.text.includes('wheel: Quint / Tone / Us'));
  assert.equal((await state()).audio.output, 'gta6');
  file('tuned', true);
  await until('it plays there', async () => { const { audio } = await state(); return audio.output === 'gta6' && audio.state === 'playing' && audio.positionMs > 1200; });
  await until('a second of sound', () => heard().bytes > 192000);
  const h = heard();
  assert.ok(h.same && Math.abs(h.hz - 440) <= 4 && Math.abs(h.peak - 12000) < 200, JSON.stringify(h));
  assert.match((await fields()).status.value, /Playing in the game/);
  file('tuned', false);
  await until('paused', async () => { const { audio } = await state(); return audio.output === 'gta6' && audio.state === 'paused' && audio.positionMs > 1200; });
  assert.deepEqual(music.commands, ['play', 'pause']);
});

// Seen in the real game: the phone sent its next song just after the pause, and that one played over the PS5.
test('a song that starts just after leaving is not heard outside the game', async () => {
  const outside = [], watch = setInterval(async () => { const { audio } = await state().catch(() => ({ audio: {} })); if (audio.output === null && audio.state === 'playing') outside.push(audio.positionMs); }, 100);
  const pauses = () => music.commands.filter((c) => c === 'pause').length;
  try {
    for (const leave of ['tuned', 'game']) {
      file('game', true);
      file('tuned', true);
      await until('plays', async () => { const { audio } = await state(); return audio.output && audio.state === 'playing'; });
      const before = pauses();
      file(leave, false);
      await until('the pause', () => pauses() > before);
      file('tuned', false);
      await music.put('/v1/audio/source', { kind: 'url', url: base + '/a.wav' });
      await music.put('/v1/audio/playback', { playing: true });
      await now('playing');
      await until('another pause', () => pauses() > before + 1);
      await until('quiet', async () => (await state()).audio.state !== 'playing');
      // Back in the car at once: it plays, also when the pause is still on its way.
      file('game', true);
      file('tuned', true);
      await until('plays again', async () => { const { audio } = await state(); return audio.output && audio.state === 'playing' && audio.positionMs > 300; });
      file('tuned', false);
      await sleep(900);
      file('tuned', true);
      const { positionMs } = (await state()).audio;
      await until('and goes on', async () => { const { audio } = await state(); return audio.output && audio.state === 'playing' && audio.positionMs > positionMs + 1200; });
    }
    file('tuned', false);
    await until('quiet', async () => (await state()).audio.state === 'paused');
    assert.deepEqual(outside, []);
  } finally { clearInterval(watch); }
});

test('it goes on at the same place, and jumps', async () => {
  const at = (await state()).audio.positionMs;
  file('tuned', true);
  await until('plays on', async () => { const { audio } = await state(); return audio.output && audio.state === 'playing' && audio.positionMs > at + 300 && audio.positionMs < at + 4000; });
  await music.put('/v1/audio/playback', { playing: true, positionMs: 27000 });
  await until('jumped', async () => (await state()).audio.positionMs > 27200);
  await until('ended', async () => (await state()).audio.state === 'ended');
  await music.put('/v1/audio/source', { kind: 'url', url: base + '/b.wav', mimeType: 'audio/wav' });
  await music.put('/v1/audio/playback', { playing: true, positionMs: 0 });
  await until('the next one', async () => { const { audio } = await state(); return audio.state === 'playing' && audio.positionMs > 1000 && audio.positionMs < 5000; });
  const h = heard();
  assert.ok(h.same && Math.abs(h.hz - 1000) <= 4, JSON.stringify(h));
  file('r2', true);
  await until('R2 is the next song', () => music.commands.includes('next'));
  await music.put('/v1/audio/source', { kind: 'url', url: base + '/none.mp3' });
  await music.put('/v1/audio/playback', { playing: true });
  await until('a song that is not there', async () => (await state()).audio.state === 'failed');
  await music.put('/v1/audio/source', { kind: 'url', url: base + '/a.wav' });
  await music.put('/v1/audio/playback', { playing: true });
  await until('and again', async () => (await state()).audio.state === 'playing');
});

test('the cover of the song on the wheel', async () => {
  for (const f of ['game', 'wheel']) file(f, true);
  const pictures = () => [...program.text.matchAll(/picture: (.*)/g)].map((m) => m[1]);
  const cover = (path) => music.put('/v1/now-playing', { state: 'paused', title: 'Tone', artists: ['Us'], durationMs: 30000, positionMs: 0, ...(path && { artUrl: base + path }) });
  const next = async (what, act, check) => { const n = pictures().length; await act(); await until(what, () => pictures().length > n && check(pictures().at(-1))); };
  assert.equal((await fields()).cover.value, false, 'the logo, unless somebody wants covers');
  await setting('cover', true);
  await next('red', () => cover('/red.png'), (p) => p === '262144, 250 10 20');
  await next('blue', () => cover('/blue.png'), (p) => p === '262144, 10 20 250');
  let logo;
  await next('no picture: the logo', () => cover('/bad.png'), (p) => (logo = p) !== '262144, 10 20 250');
  await next('red again', () => cover('/red.png'), (p) => p === '262144, 250 10 20');
  await next('turned off', async () => assert.equal((await setting('cover', false)).ok, true), (p) => p === logo);
  await next('and on', async () => assert.equal((await setting('cover', true)).ok, true), (p) => p === '262144, 250 10 20');
  await next('none', () => cover(), (p) => p === logo);
});

test('an MP3', { skip: !existsSync(new URL('../refs/radio305-ps5/tests/assets/music/a.mp3', import.meta.url)) && 'needs refs/' }, async () => {
  await music.put('/v1/audio/source', { kind: 'url', url: base + '/c.mp3', mimeType: 'audio/mpeg' });
  await music.put('/v1/audio/playback', { playing: true });
  await until('it plays to its end', async () => (await state()).audio.state === 'ended');
  const { audio } = await state();
  assert.ok(audio.positionMs > 500 && heard().peak > 1000, JSON.stringify([audio, heard()]));
  await music.put('/v1/audio/source', { kind: 'url', url: base + '/a.wav' });
  await music.put('/v1/audio/playback', { playing: true });
  await until('and again', async () => (await state()).audio.state === 'playing');
});

test('the settings', async () => {
  file('tuned', false);
  assert.equal((await setting('on', false)).ok, true);
  await until('paused, and back at the console', async () => { const { audio } = await state(); return audio.output === null && audio.state === 'paused'; });
  await music.put('/v1/audio/playback', { playing: true });
  await now('playing');
  await sleep(1500);
  assert.deepEqual([(await state()).audio.output, (await state()).audio.state], [null, 'playing']);
  assert.equal((await fields()).status.value, 'Off');
  assert.equal((await setting('start', 'Only when I turn it on')).ok, true);
  file('game', false);
  await until('the game ended', async () => /not running/.test((await fields()).status.value));
  assert.equal((await setting('on', true)).message, 'Start GTA VI first');
  file('game', true);
  await until('stays off', async () => (await fields()).status.value === 'Off');
  assert.equal((await setting('on', true)).ok, true);
  await until('on', async () => /pick Quint/.test((await fields()).status.value));
  await core.admin.put('/v1/addons/gta6/enabled', { enabled: false });
  file('tuned', true);
  await sleep(1500);
  assert.equal((await state()).audio.output, null);
  file('tuned', false);
  const { length } = music.commands;
  await sleep(1500);
  assert.equal(music.commands.length, length, 'turned off, it leaves the music alone');
  await core.admin.put('/v1/addons/gta6/enabled', { enabled: true });
});

test('another payload with a radio of its own', async () => {
  await setting('start', 'When GTA VI starts');
  file('game', false);
  await until('the game ended', async () => /Waiting for GTA VI/.test((await fields()).status.value));
  inLinux('printf "First person=1\\nCustom radio=1\\nFOV=1\\n" > "$1/leonida.txt"; : > "$1/leonida"', core.dir);
  file('game', true);
  await until('told', async () => /Leonida.*own radio/.test((await fields()).status.value));
  assert.equal((await setting('silence')).ok, true);
  assert.equal(inLinux('cat "$1/leonida.txt"', core.dir), 'First person=1\nCustom radio=0\nFOV=1\n');
  assert.match(inLinux('cat "$1/addons/gta6/before-leonida.txt"', core.dir), /Custom radio=1/);
  await until('needs a restart', async () => /start it again/.test((await fields()).status.value));
  file('game', false);
  await until('the game ended', async () => /Waiting for GTA VI/.test((await fields()).status.value));
  file('game', true);
  await until('works now', async () => /pick Quint/.test((await fields()).status.value));
});
