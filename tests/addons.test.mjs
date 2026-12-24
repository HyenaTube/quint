// SPDX-License-Identifier: GPL-3.0-or-later
// The addons for a Subsonic server and for casting, against the real core and a pretended network (lan.py).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { Client } from '../mock/client.mjs';
import { inLinux, startCore } from './harness.mjs';

const linux = (script, args, stdio) => (process.platform === 'win32' ? spawn('wsl.exe', ['-d', 'Ubuntu', '--exec', 'bash', '-c', script, 'bash', ...args], { stdio }) : spawn('bash', ['-c', script, 'bash', ...args], { stdio }));
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const castPort = 20000 + Math.floor(Math.random() * 9000), cast = `http://127.0.0.1:${castPort}`;
let core, lan, lanUrl, programs;

before(async () => {
  core = await startCore();
  lan = linux('exec python3 -I -c "$1"', [readFileSync(new URL('lan.py', import.meta.url), 'utf8')], ['pipe', 'pipe', 'inherit']);
  lanUrl = `http://127.0.0.1:${await new Promise((ok) => lan.stdout.once('data', (d) => ok(Number(String(d)))))}`;
  inLinux('for i in subsonic cast; do mkdir -p "$1/addons/$i"; printf "{\\"id\\":\\"$i\\"}" > "$1/addons/$i/addon.json"; : > "$1/addons/$i/addon.elf"; done', core.dir);
  programs = ['subsonic', 'cast'].map((n) => {
    const p = linux(`PIP_PORT=1 CAST_PORT=${castPort} exec "$HOME/ps5-build/music-bridge/addon-${n}" "$1"`, [core.dir], ['ignore', 'pipe', 'inherit']);
    p.text = '';
    p.stdout.on('data', (d) => { p.text += d; });
    p.ended = new Promise((ok) => p.once('exit', ok));
    return p;
  });
  await until('both registered', async () => (await core.admin.get('/v1/addons')).addons.filter((a) => a.hasSettings).length === 2);
});
after(async () => {
  // Uninstalled addons end by themselves.
  inLinux('rm -rf "$1/addons" "$1/preferences.json"', core.dir);
  await Promise.all(programs.map((p) => Promise.race([p.ended, sleep(5000).then(() => { p.kill(); throw new Error('an addon did not end'); })])));
  lan.stdin.end();
  await core.stop();
});

async function until(what, check) {
  let v;
  for (const end = Date.now() + 12000; Date.now() < end; await sleep(80)) if ((v = await check())) return v;
  assert.fail(`${what}\n${programs?.map((p) => p.text).join('\n')}`);
}
async function setting(id, key, value) {
  const { seq } = await core.admin.get('/v1/state'), sent = await core.admin.post(`/v1/addons/${id}/settings`, { key, value });
  return until(`answer about ${key}`, async () => (await core.admin.get(`/v1/events/poll?since=${seq}&timeoutMs=0`)).events.find((e) => e.type === 'commandResult' && e.id === sent.id));
}
const field = async (id, key) => (await core.admin.get(`/v1/addons/${id}/settings`)).fields.find((f) => f.key === key);
const seen = async () => JSON.parse(inLinux('exec python3 -I -c "import sys,urllib.request;print(urllib.request.urlopen(sys.argv[1]).read().decode())" "$1"', `${lanUrl}/seen`));
const state = () => core.admin.get('/v1/state');

// The server names one playlist twice, which the core refuses: the addon has to cope.
test('Subsonic: log in, get the lists, play', async () => {
  assert.equal((await setting('subsonic', 'password', 'x')).ok, false);
  assert.match((await setting('subsonic', 'server', 'ftp://x')).message, /address/);
  assert.equal((await setting('subsonic', 'server', lanUrl.slice(7) + '/')).ok, true);
  assert.equal((await field('subsonic', 'server')).value, lanUrl);
  await setting('subsonic', 'user', 'me');
  assert.deepEqual(await setting('subsonic', 'password', 'wrong').then((r) => [r.ok, r.message]), [false, 'Wrong username or password']);
  assert.equal((await setting('subsonic', 'password', 'sesame')).ok, true);
  await until('loaded', async () => /4 playlists/.test((await field('subsonic', 'status')).value));
  assert.equal((await field('subsonic', 'password')).value, true);
  const lists = await until('the lists', async () => { const l = (await core.admin.get('/v1/addons/subsonic/playlists')).items; return l.length === 3 && l; });
  assert.deepEqual(lists.map((l) => [l.id, l.name, l.itemCount]), [['liked', 'Liked songs', 2], ['p:a b', 'Road trip', 1], ['a:al', 'New one', 2]]);
  const saved = inLinux('cat "$1/addons/subsonic/settings.json"; stat -c %a "$1/addons/subsonic/settings.json"', core.dir);
  assert.ok(!saved.includes('sesame') && saved.trim().endsWith('600'), saved);
  await core.admin.post('/v1/addons/subsonic/activate', {});
  await until('it is active', async () => (await state()).nowPlaying?.title === 'Söng 1');
  await core.card.post('/v1/commands', { type: 'playItem', playlistId: 'a:al', itemId: '5' });
  const s = await until('it plays', async () => { const x = await state(); return x.nowPlaying?.title === 'Söng 5' && x.audio.kind === 'url' && x.nowPlaying.state === 'playing' && x; });
  assert.match(s.nowPlaying.artUrl, /getCoverArt.*id=%63%35$/i);
  assert.equal(s.nowPlaying.durationMs, 105000);
  await setting('subsonic', 'server', 'http://127.0.0.1:9');
  assert.equal((await field('subsonic', 'password')).value, false, 'the login does not go to another server');
  await until('its songs are gone', async () => (await core.admin.get('/v1/addons/subsonic/playlists')).items.length === 0);
});

const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
async function soap(action, args = {}, service = 'AVTransport') {
  const type = `urn:schemas-upnp-org:service:${service}:1`;
  const r = await fetch(`${cast}/${service}/control`, { method: 'POST', headers: { SOAPAction: `"${type}#${action}"`, 'Content-Type': 'text/xml' }, body:
    `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:${action} xmlns:u="${type}">${service === 'ConnectionManager' ? '' : '<InstanceID>0</InstanceID>'}${Object.entries(args).map(([k, v]) => `<${k}>${xml(v)}</${k}>`).join('')}</u:${action}></s:Body></s:Envelope>` });
  const text = await r.text();
  return { status: r.status, text, get: (n) => new RegExp(`<${n}>([^]*?)</${n}>`).exec(text)?.[1] };
}
const didl = (title, extra = '') => `<DIDL-Lite xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/"><item><dc:title>${xml(title)}</dc:title><dc:creator>Someone</dc:creator><upnp:artist role="Performer">The Band</upnp:artist><upnp:album>LP</upnp:album><upnp:albumArtURI>http://192.168.1.9/a.jpg</upnp:albumArtURI><res protocolInfo="http-get:*:audio/mpeg:*" duration="0:03:20.000">x</res>${extra}</item></DIDL-Lite>`;
const transport = async () => (await soap('GetTransportInfo')).get('CurrentTransportState');

test('Cast: a phone finds the device, plays, seeks and is told about changes', async () => {
  const about = await (await fetch(`${cast}/device.xml`)).text();
  for (const s of about.matchAll(/<SCPDURL>(.*?)<\/SCPDURL>/g)) assert.equal((await fetch(cast + s[1])).status, 200);
  assert.match(about, /<friendlyName>PS5<\/friendlyName>/);
  // The name comes from the settings of Quint itself.
  await core.admin.put('/v1/preferences', { deviceName: 'Living <room>' });
  for (let i = 0; i < 30 && !/Living &lt;room&gt;/.test(await (await fetch(`${cast}/device.xml`)).text()); i++) await new Promise((ok) => setTimeout(ok, 100));
  assert.match(await (await fetch(`${cast}/device.xml`)).text(), /<friendlyName>Living &lt;room&gt;<\/friendlyName>/);
  assert.match((await soap('GetProtocolInfo', {}, 'ConnectionManager')).get('Sink'), /audio\/mpeg/);
  assert.equal(await transport(), 'NO_MEDIA_PRESENT');
  assert.equal((await soap('Play', { Speed: '1' })).get('errorCode'), '701');

  const sub = (back, more) => inLinux('exec python3 -I -c "import sys,http.client as h;c=h.HTTPConnection(\'127.0.0.1\',int(sys.argv[1]));c.request(\'SUBSCRIBE\',\'/AVTransport/event\',headers={\'CALLBACK\':\'<\'+sys.argv[2]+\'>\',\'NT\':\'upnp:event\'});r=c.getresponse();print(r.status,r.getheader(\'SID\'))" "$1" "$2"', String(castPort), back).trim();
  assert.match(sub('http://192.168.1.77/x'), /^412/, 'events go only to the one who asked');
  const [status, sid] = sub(`${lanUrl}/events`).split(' ');
  assert.equal(status, '200');

  for (const bad of ['http://127.0.0.1:38600/v1/state', 'http://localhost/x', 'http://8.8.8.8/x', 'https://192.168.1.9/x', 'file:///x', 'http://192.168.1.9@8.8.8.8/x']) assert.equal((await soap('SetAVTransportURI', { CurrentURI: bad, CurrentURIMetaData: '' })).get('errorCode'), '716', bad);

  assert.equal((await soap('SetAVTransportURI', { CurrentURI: 'http://192.168.1.9:80/one.mp3?a=1&b=2#mock-ms=200000', CurrentURIMetaData: didl('Rock & Roll') })).status, 200);
  assert.equal((await soap('Play', { Speed: '1' })).status, 200);
  await until('playing', async () => await transport() === 'PLAYING');
  let s = await state();
  assert.equal(s.activeAddon.id, 'cast');
  assert.deepEqual([s.nowPlaying.title, s.nowPlaying.artists, s.nowPlaying.album, s.nowPlaying.artUrl, s.nowPlaying.state], ['Rock & Roll', ['The Band'], 'LP', 'http://192.168.1.9/a.jpg', 'playing']);
  assert.equal((await soap('Seek', { Unit: 'REL_TIME', Target: '0:01:30' })).status, 200);
  const at = await soap('GetPositionInfo');
  assert.match(at.get('RelTime'), /^0:01:3[0-3]$/);
  assert.equal(at.get('TrackDuration'), '0:03:20');
  assert.equal((await soap('Seek', { Unit: 'REL_TIME', Target: 'x' })).get('errorCode'), '711');
  // A button on the PS5 reaches the phone.
  await core.card.post('/v1/commands', { type: 'pause' });
  await until('paused', async () => await transport() === 'PAUSED_PLAYBACK');
  await until('the phone was told', async () => (await seen()).some((x) => x.sid === sid && x.body.includes('PAUSED_PLAYBACK')));
  assert.equal((await seen()).find((x) => x.sid === sid).seq, '0');
  assert.equal((await soap('Play', { Speed: '1' })).status, 200);

  // Volume: from the phone to the card, and back.
  const volume = async () => (await soap('GetVolume', { Channel: 'Master' }, 'RenderingControl')).get('CurrentVolume');
  assert.equal((await soap('SetVolume', { Channel: 'Master', DesiredVolume: '6' }, 'RenderingControl')).status, 200);
  assert.deepEqual([(await state()).audio.volume, (await state()).audio.volumeRequest, await volume()], [30, 1, '6']);
  assert.equal((await soap('SetVolume', { Channel: 'Master', DesiredVolume: 'loud' }, 'RenderingControl')).get('errorCode'), '402');
  assert.equal((await soap('SetVolume', { Channel: 'Master', DesiredVolume: '21' }, 'RenderingControl')).get('errorCode'), '402');
  await new Promise((ok) => setTimeout(ok, 1600));
  await core.card.put('/v1/audio/volume', { value: 80 });
  await until('the phone sees it', async () => await volume() === '16');

  // The next song follows by itself; at the end it stops.
  await soap('SetAVTransportURI', { CurrentURI: 'http://192.168.1.9/two.mp3#mock-ms=1500', CurrentURIMetaData: didl('Two') });
  await soap('SetNextAVTransportURI', { NextURI: 'http://192.168.1.9/three.mp3#mock-ms=1500', NextURIMetaData: didl('Three') });
  assert.deepEqual((await core.card.get('/v1/queue')).items.map((i) => i.title), ['Two', 'Three'], 'the card sees what comes next');
  await until('the next song', async () => (await state()).nowPlaying.title === 'Three');
  await until('nothing after it', async () => (await state()).queue.total === 1);
  await until('the end', async () => await transport() === 'STOPPED');

  // Next on the PS5, with a phone that keeps its list to itself: it sees the song end, and sends the next one.
  await soap('SetAVTransportURI', { CurrentURI: 'http://192.168.1.9/five.mp3#mock-ms=90000', CurrentURIMetaData: didl('Five') });
  await soap('Play', { Speed: '1' });
  await until('five plays', async () => await transport() === 'PLAYING');
  await core.card.post('/v1/commands', { type: 'next' });
  await until('it is at its end', async () => { const p = await soap('GetPositionInfo'); return p.get('RelTime') === p.get('TrackDuration') && p.get('RelTime') === '0:01:30'; });
  assert.equal(await transport(), 'PLAYING');
  assert.equal((await state()).audio.state, 'paused');
  await until('it is over', async () => await transport() === 'STOPPED');
  assert.deepEqual([(await state()).nowPlaying.title, (await state()).nowPlaying.state], ['Five', 'buffering'], 'the card stays');
  await soap('SetAVTransportURI', { CurrentURI: 'http://192.168.1.9/six.mp3#mock-ms=90000', CurrentURIMetaData: didl('Six') });
  await soap('Play', { Speed: '1' });
  await until('six plays', async () => { const n = (await state()).nowPlaying; return n.title === 'Six' && n.state === 'playing' && n.positionMs < 5000; });
  // A phone without another song: the card goes after a while.
  await core.card.post('/v1/commands', { type: 'next' });
  await until('the card ends', async () => (await state()).nowPlaying.state === 'stopped');
  assert.equal((await soap('Play', { Speed: '1' })).status, 200);
  await until('six again', async () => await transport() === 'PLAYING');

  // Another addon takes over: the phone sees a stop, and a late Stop does not touch the other one.
  await soap('SetAVTransportURI', { CurrentURI: 'http://192.168.1.9/four.mp3#mock-ms=90000', CurrentURIMetaData: '' });
  await soap('Play', { Speed: '1' });
  await until('playing again', async () => await transport() === 'PLAYING');
  await core.admin.post('/v1/addons/subsonic/activate', {});
  await until('stopped', async () => await transport() === 'STOPPED');
  assert.equal((await soap('Stop')).status, 200);
  s = await state();
  assert.equal(s.activeAddon.id, 'subsonic');
});

// The place where the sound goes is told the address of the WAV that Cast makes of it.
test('Cast: M4A and Opus play as WAV', async () => {
  const phone = linux(`exec python3 -I -c '
import http.server, socket, sys, threading
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.connect(("10.255.255.255", 1)); ip = s.getsockname()[0]
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        data = open("addons/cast/tests-data/tone." + ("opus" if "opus" in self.path else "m4a"), "rb").read()
        self.send_response(200); self.send_header("Content-Length", str(len(data))); self.end_headers()
        try: self.wfile.write(data)
        except OSError: pass
    def log_message(self, *a): pass
h = http.server.ThreadingHTTPServer((ip, 0), H)
threading.Thread(target=h.serve_forever, daemon=True).start()
print("http://%s:%d/" % (ip, h.server_port), flush=True)
sys.stdin.read()'`, [], ['pipe', 'pipe', 'inherit']);
  try {
    const base = String(await new Promise((ok) => phone.stdout.once('data', ok))).trim();
    const { token } = await core.admin.post('/v1/addons', { id: 'speaker', name: 'S', capabilities: ['audio.output'] });
    const speaker = new Client(core.keys.url, token);
    assert.match((await soap('GetProtocolInfo', {}, 'ConnectionManager')).get('Sink'), /audio\/mp4/);
    for (const [file, mime] of [['a.m4a', 'audio/mpeg'], ['b', 'audio/mp4'], ['c.opus', 'audio/mpeg'], ['opus', 'audio/ogg']]) {
      await speaker.put('/v1/output', { active: true });
      const { seq } = await state();
      await soap('SetAVTransportURI', { CurrentURI: base + file, CurrentURIMetaData: didl('Tone').replace('audio/mpeg', mime) });
      await soap('Play', { Speed: '1' });
      const wish = await until('its address', async () => (await speaker.get(`/v1/events/poll?since=${seq}&timeoutMs=0`)).events.find((e) => e.type === 'output' && e.playing && e.url?.endsWith('.wav')));
      assert.equal(wish.mimeType, 'audio/wav');
      const r = JSON.parse(inLinux('exec python3 -I -c "import sys,json,urllib.request as u;d=u.urlopen(sys.argv[1]).read();print(json.dumps([d[:4].decode(),len(d),int.from_bytes(d[28:32],\'little\')]))" "$1"', wish.url));
      assert.ok(r[0] === 'RIFF' && Math.abs((r[1] - 44) / r[2] - 12) < 0.2, String(r));
      await soap('Stop');
    }
    await core.admin.delete('/v1/addons/speaker');
  } finally { phone.stdin.end(); }
});

test('Cast: found by a search on the network', () => {
  const out = inLinux('exec python3 -I -c "import socket,sys\ns=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);s.settimeout(3)\ns.sendto(b\'M-SEARCH * HTTP/1.1\\r\\nHOST: 239.255.255.250:1900\\r\\nMAN: \\"ssdp:discover\\"\\r\\nMX: 1\\r\\nST: urn:schemas-upnp-org:device:MediaRenderer:1\\r\\n\\r\\n\',(\'239.255.255.250\',1900))\nprint(s.recv(2000).decode())"');
  assert.match(out, new RegExp(`LOCATION: http://[\\d.]+:${castPort}/device.xml`));
  assert.match(out, /USN: uuid:.*::urn:schemas-upnp-org:device:MediaRenderer:1/);
});
