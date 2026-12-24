// SPDX-License-Identifier: GPL-3.0-or-later
// Picture-in-Picture against the real core, with a pretend screen and sound. Build it first: make addon-pip.
// The formats and the phone's side are tested in ps5-pip, where the player comes from.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { after, before, test } from 'node:test';
import { checked, inLinux, startCore } from './harness.mjs';

const linux = (script, args, stdio) => (process.platform === 'win32' ? spawn('wsl.exe', ['-d', 'Ubuntu', '--exec', 'bash', '-c', script, 'bash', ...args], { stdio }) : spawn('bash', ['-c', script, 'bash', ...args], { stdio }));
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const built = inLinux('test -x "$HOME/ps5-build/music-bridge/addon-pip" && echo yes || true').trim() === 'yes';
const skip = built ? false : 'addon-pip is not built';
let core, program, films, film, web;

const fields = async () => Object.fromEntries((await core.admin.get('/v1/addons/pip/settings')).fields.map((f) => [f.key, f]));
async function until(what, check) {
  for (const end = Date.now() + 12000; Date.now() < end; await sleep(100)) { const v = await check().catch(() => null); if (v) return v; }
  assert.fail(`${what}\n${program.text}\n${JSON.stringify(await fields().catch(String))}`);
}
async function set(key, value) {
  const { seq } = await core.admin.get('/v1/state'), sent = await core.admin.post('/v1/addons/pip/settings', value === undefined ? { key } : { key, value });
  for (let since = seq; ;) {
    const r = await core.admin.get(`/v1/events/poll?since=${since}&timeoutMs=5000`);
    const e = r.events.find((x) => x.type === 'commandResult' && x.id === sent.id);
    if (e) return e;
    assert.ok(r.events.length, 'no result');
    since = r.lastSeq;
  }
}
const status = async () => (await fetch(`${web}/api/status`)).json();
const soap = (action, more) => fetch(`${web}/dlna/avt`, { method: 'POST', headers: { SOAPAction: `"urn:schemas-upnp-org:service:AVTransport:1#${action}"` }, body: `<InstanceID>0</InstanceID>${more}` });
function run(how = 'PIP_FIELDS=1') {
  program = linux(how + ' exec "$HOME/ps5-build/music-bridge/addon-pip" "$1"', [core.dir], ['ignore', 'pipe', 'inherit']);
  program.text = '';
  program.stdout.on('data', (d) => { program.text += d; });
  program.ended = new Promise((ok) => program.once('exit', ok));
}

before(async () => {
  if (!built) return;
  core = await startCore();
  checked(core.admin);
  inLinux('mkdir -p "$1/addons/pip"; printf "{\\"id\\":\\"pip\\",\\"name\\":\\"PiP\\",\\"version\\":\\"1.0\\"}" > "$1/addons/pip/addon.json"; : > "$1/addons/pip/addon.elf"', core.dir);
  // A film with two sound tracks and subtitles, from a server on the "phone".
  inLinux(`cd "$1"; printf '1\\n00:00:00,000 --> 00:00:50,000\\nHello\\n' > film.srt
    ffmpeg -v error -f lavfi -i testsrc2=s=640x360:r=24 -f lavfi -i sine -f lavfi -i sine=880 -i film.srt -t 40 -map 0 -map 1 -map 2 -map 3 -c:v libx264 -preset ultrafast -c:a aac -c:s srt -metadata:s:s:0 language=eng film.mkv`, core.dir);
  films = linux(`cd "$1"; exec python3 -I -u -c '
import http.server
d = open("film.mkv", "rb").read()
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):  # can jump, like the server of a phone
        r = self.headers.get("Range"); a = int(r[6:].split("-")[0]) if r else 0
        self.send_response(206 if r else 200); self.send_header("Content-Length", str(len(d) - a)); self.send_header("Accept-Ranges", "bytes")
        if r: self.send_header("Content-Range", "bytes %d-%d/%d" % (a, len(d) - 1, len(d)))
        self.end_headers()
        try: self.wfile.write(d[a:])
        except OSError: pass
    def log_message(self, *a): pass
s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); print("port", s.server_port); s.serve_forever()'`, [core.dir], ['ignore', 'pipe', 'inherit']);
  film = await new Promise((ok) => films.stdout.on('data', (d) => { const m = /port (\d+)/.exec(d); if (m) ok(`http://127.0.0.1:${m[1]}/film.mkv`); }));
  run();
  await until('registered', async () => (await fields()).status);
  web = (await fields()).remote.value.slice(0, -1);
  // WSL needs a moment before it forwards a new port to Windows.
  await until('the remote answers', status);
});
after(async () => {
  if (!built) return;
  films?.kill();
  // Uninstalled: the program ends by itself.
  inLinux('rm -r "$1/addons/pip"; rm "$1/film.mkv" "$1/film.srt"; rmdir "$1/addons"', core.dir);
  assert.equal(await Promise.race([program.ended, sleep(12000).then(() => 'still runs')]), 0);
  inLinux('rm -f "$1/disabled.json" "$1/preferences.json"', core.dir);
  await core.stop();
});

test('a phone casts, and the page shows and controls it', { skip }, async () => {
  assert.equal((await fields()).status.value, 'Ready');
  await soap('SetAVTransportURI', `<CurrentURI>${film}</CurrentURI><CurrentURIMetaData>&lt;DIDL-Lite&gt;&lt;item&gt;&lt;dc:title&gt;My film é&lt;/dc:title&gt;&lt;/item&gt;&lt;/DIDL-Lite&gt;</CurrentURIMetaData>`);
  await soap('Play', '<Speed>1</Speed>');
  const f = await until('it plays', async () => { const x = await fields(); return x.status.value === 'Playing: My film é' && x.subtitles && x; });
  assert.equal(f.audio.options.length, 2);
  assert.notEqual(f.subtitles.value, 'Off');
  assert.ok((await set('audio', f.audio.options[1])).ok);
  assert.ok((await set('subtitles', 'Off')).ok);
  await until('both changed', async () => { const x = await fields(); return x.audio.value === f.audio.options[1] && x.subtitles.value === 'Off'; });
  await until('it can be paused', async () => (await fields()).pause);
  assert.ok((await set('pause')).ok);
  await until('paused', async () => (await fields()).play && (await status()).state === 'paused');
  assert.ok((await set('play')).ok);
  await until('goes on', async () => (await status()).state === 'playing');
  assert.ok((await set('stop')).ok);
  await until('stopped', async () => (await fields()).status.value === 'Ready');
  assert.equal((await core.admin.get('/v1/state')).activeAddon, null);
});

test('every setting reaches the player, and is kept', { skip }, async () => {
  for (const [key, value, name, want] of [['size', '50 %', 'size', 50], ['across', '30 %', 'x', 30], ['down', '80 %', 'y', 80], ['opacity', '70 %', 'opacity', 70], ['volume', '40 %', 'volume', 40], ['subsSize', '150 %', 'subs_size', 150],
    ['subsDelay', '-1.5 s', 'subs_delay', -1500], ['sync', '100 ms', 'sync', 100], ['corner', 'Bottom left', 'corner', 'bottom-left']]) {
    assert.ok((await set(key, value)).ok, key);
    assert.equal((await status())[name], want, key);
    await until(key, async () => (await fields())[key].value === value);
  }
  assert.equal((await status()).subs_delay, -1500);
  // The remote can choose what is not in the list.
  await fetch(`${web}/api/place`, { method: 'POST', body: '{"size":37,"x":40,"y":60}' });
  await until('shown', async () => { const x = await fields(); return x.size.value === '37 %' && x.size.options.includes('37 %') && x.corner.value === 'Where I put it'; });
  await assert.rejects(set('size', 'big'), /not one of the options/);
  // The subtitles were turned off above; that is kept too.
  await until('kept', async () => /size 37 .* subs 0 150 -1500/.test(inLinux('cat "$1/addons/pip/settings.txt"', core.dir)));
});

test('the name set in Quint', { skip }, async () => {
  const seen = async () => /<friendlyName>(.*?)</.exec(await (await fetch(`${web}/dlna/device.xml`)).text())[1];
  assert.equal(await seen(), 'PS5 Picture-in-Picture');
  await core.admin.put('/v1/preferences', { deviceName: 'Living <room>' });
  await until('renamed', async () => (await seen()) === 'Living &lt;room&gt; Video');
});

// What a phone's search finds. Other tests can run at the same time, so there may be more.
const search = () => inLinux(`exec python3 -I -c '
import socket, time
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.settimeout(0.3); end = time.time() + 1.5; seen = set()
s.sendto(b"M-SEARCH * HTTP/1.1\\r\\nHOST: 239.255.255.250:1900\\r\\nMAN: \\"ssdp:discover\\"\\r\\nMX: 1\\r\\nST: urn:schemas-upnp-org:device:MediaRenderer:1\\r\\n\\r\\n", ("239.255.255.250", 1900))
while time.time() < end:
    try: seen |= {l.split(b":")[-1].decode() for l in s.recv(2048).split(b"\\r\\n") if l.startswith(b"LOCATION")}
    except OSError: pass
print(*sorted(seen))'`).trim().split(' ');

test('with the addon Cast: one entry, videos here and music there', { skip, timeout: 60000 }, async () => {
  const port = 20000 + Math.floor(Math.random() * 9000), url = `http://127.0.0.1:${port}`, own = `${/:(\d+)$/.exec(web)[1]}/dlna/device.xml`;
  await until('alone', async () => search().includes(own));
  inLinux('mkdir -p "$1/addons/cast"; echo "{\\"id\\":\\"cast\\",\\"name\\":\\"Cast\\",\\"version\\":\\"1\\"}" > "$1/addons/cast/addon.json"; : > "$1/addons/cast/addon.elf"', core.dir);
  const cast = linux(`CAST_PORT=${port} exec "$HOME/ps5-build/music-bridge/addon-cast" "$1"`, [core.dir], ['ignore', 'pipe', 'inherit']);
  let log = '';
  cast.stdout.on('data', (d) => { log += d; });
  const ended = new Promise((ok) => cast.once('exit', ok));
  try {
    await until('only Cast is found', async () => { const s = search(); return s.includes(`${port}/device.xml`) && !s.includes(own); });
    const ask = async (action, more = '', service = 'AVTransport') => {
      const r = await fetch(`${url}/${service}/control`, { method: 'POST', headers: { SOAPAction: `"urn:schemas-upnp-org:service:${service}:1#${action}"` }, body: `<InstanceID>0</InstanceID>${more}` });
      return { status: r.status, text: await r.text() };
    };
    const about = (kind, mime) => `<CurrentURIMetaData>&lt;DIDL-Lite&gt;&lt;item&gt;&lt;dc:title&gt;One&lt;/dc:title&gt;&lt;upnp:class&gt;object.item.${kind}&lt;/upnp:class&gt;&lt;res protocolInfo="http-get:*:${mime}:*"&gt;x&lt;/res&gt;&lt;/item&gt;&lt;/DIDL-Lite&gt;</CurrentURIMetaData>`;
    assert.match((await ask('GetProtocolInfo', '', 'ConnectionManager')).text, /audio\/flac.*video\/x-matroska/);
    await until('the page names it', async () => /pick "Living <room>" in an app that casts to DLNA/.test((await fields()).how.value));

    assert.equal((await ask('SetAVTransportURI', `<CurrentURI>${film}</CurrentURI>${about('videoItem.movie', 'video/x-matroska')}`)).status, 200);
    assert.equal((await ask('Play', '<Speed>1</Speed>')).status, 200);
    await until('the video plays here', async () => (await status()).state === 'playing');
    await until('and the phone hears so', async () => (await ask('GetTransportInfo')).text.includes('>PLAYING<'));
    assert.equal((await core.admin.get('/v1/state')).activeAddon, null, 'not in the music card');
    assert.equal((await ask('SetVolume', '<Channel>Master</Channel><DesiredVolume>10</DesiredVolume>', 'RenderingControl')).status, 200);
    assert.equal((await status()).volume, 50);
    assert.match((await ask('GetVolume', '<Channel>Master</Channel>', 'RenderingControl')).text, />10</);
    assert.equal((await ask('Seek', '<Unit>REL_TIME</Unit><Target>0:00:20</Target>')).status, 200);
    await until('there', async () => (await ask('GetPositionInfo')).text.match(/<RelTime>0:00:2[0-9]</));
    // Events come from Cast, but tell about the video.
    const events = linux(`exec python3 -I -u -c '
import http.server, http.client, sys, threading
class H(http.server.BaseHTTPRequestHandler):
    def do_NOTIFY(self): print(self.rfile.read(int(self.headers["Content-Length"])).decode(), flush=True); self.send_response(200); self.send_header("Content-Length", "0"); self.end_headers()
    def log_message(self, *a): pass
s = http.server.HTTPServer(("127.0.0.1", 0), H); threading.Thread(target=s.serve_forever, daemon=True).start()
c = http.client.HTTPConnection("127.0.0.1", int(sys.argv[1])); c.request("SUBSCRIBE", "/AVTransport/event", headers={"CALLBACK": "<http://127.0.0.1:%d/>" % s.server_port, "NT": "upnp:event"}); print(c.getresponse().status, flush=True)
threading.Event().wait(20)' "$1"`, [String(port)], ['ignore', 'pipe', 'inherit']);
    let told = '';
    events.stdout.on('data', (d) => { told += d; });
    await until('told that it plays', async () => told.includes('PLAYING'));
    assert.equal((await ask('Pause')).status, 200);
    await until('told that it is paused', async () => told.includes('PAUSED_PLAYBACK'));
    events.kill();
    assert.equal((await status()).state, 'paused');

    // Music stays with Cast and ends the video.
    assert.equal((await ask('SetAVTransportURI', `<CurrentURI>http://192.168.1.9/one.mp3#mock-ms=20000</CurrentURI>${about('audioItem.musicTrack', 'audio/mpeg')}`)).status, 200);
    assert.equal((await ask('Play', '<Speed>1</Speed>')).status, 200);
    await until('the video is gone', async () => (await status()).state === 'idle');
    await until('the card has it', async () => (await core.admin.get('/v1/state')).activeAddon?.id === 'cast');
    // And a video ends the music.
    await ask('SetAVTransportURI', `<CurrentURI>${film}</CurrentURI><CurrentURIMetaData></CurrentURIMetaData>`);
    await ask('Play', '<Speed>1</Speed>');
    await until('the video again', async () => (await status()).state === 'playing');
    assert.notEqual((await core.admin.get('/v1/state')).nowPlaying?.state, 'playing');
    await ask('Stop');
    await until('stopped', async () => (await status()).state === 'idle');
    // Turned off: this one is found again.
    await core.admin.put('/v1/addons/cast/enabled', { enabled: false });
    assert.equal(await Promise.race([ended, sleep(8000).then(() => 'still runs')]), 0);
    await sleep(6000);
    await until('found again', async () => { const s = search(); return s.includes(own) && !s.includes(`${port}/device.xml`); });
  } catch (e) { e.message += '\nCast: ' + log + '\nPiP: ' + program.text; throw e; } finally { cast.kill(); inLinux('rm -r "$1/addons/cast"', core.dir); }
});

test('its page is in the settings of Quint, and opens only on the console', { skip, timeout: 60000 }, async () => {
  const lan = inLinux('hostname -I').trim().split(' ')[0], port = /:(\d+)$/.exec(web)[1];
  const from = (address, path, more = '') => inLinux(`curl -s -m 5 -o /dev/null -w '%{http_code}' ${more} http://${address}:${port}${path}`);
  assert.deepEqual(['/', '/api/status', '/api/place?size=20', '/api/quit', '/api/front?name=x', '/dlna/device.xml'].map((p) => from(lan, p)), ['403', '403', '403', '403', '403', '200']);
  assert.equal(from(lan, '/api/status', '-H "X-Quint-Peer: 127.0.0.1"'), '403');
  assert.equal(from('127.0.0.1', '/'), '200');
  assert.ok(!(await (await fetch(`${web}/dlna/device.xml`)).text()).includes('presentationURL'));
  program.kill();
  await program.ended;
  run('');
  await until('the page is a field', async () => (await fields()).page);
  assert.deepEqual(Object.keys(await fields()), ['how', 'page']);
  assert.equal((await fields()).page.value, web + '/');
  await until('it answers', status);
});

test('off: phones no longer find it', { skip }, async () => {
  await core.admin.put('/v1/addons/pip/enabled', { enabled: false });
  assert.equal(await Promise.race([program.ended, sleep(12000).then(() => 'still runs')]), 0);
  await assert.rejects(fetch(`${web}/api/status`, { signal: AbortSignal.timeout(2000) }));
  await core.admin.put('/v1/addons/pip/enabled', { enabled: true });
  run();
  await until('back, with its settings', async () => (await fields()).size.value === '37 %');
});
