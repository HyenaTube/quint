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
function run() {
  program = linux('exec "$HOME/ps5-build/music-bridge/addon-pip" "$1"', [core.dir], ['ignore', 'pipe', 'inherit']);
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
  films = linux('cd "$1"; exec python3 -I -u -m http.server 0 --bind 127.0.0.1 2>&1', [core.dir], ['ignore', 'pipe', 'inherit']);
  film = await new Promise((ok) => films.stdout.on('data', (d) => { const m = /port (\d+)/.exec(d); if (m) ok(`http://127.0.0.1:${m[1]}/film.mkv`); }));
  run();
  await until('registered', async () => (await fields()).status);
  web = `http://127.0.0.1:${/:(\d+)$/.exec((await fields()).remote.value)[1]}`;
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
  assert.ok((await set('pause')).ok);
  await until('paused', async () => (await fields()).play && (await status()).state === 'paused');
  assert.ok((await set('play')).ok);
  await until('goes on', async () => (await status()).state === 'playing');
  assert.ok((await set('stop')).ok);
  await until('stopped', async () => (await fields()).status.value === 'Ready');
  assert.equal((await core.admin.get('/v1/state')).activeAddon, null);
});

test('every setting reaches the player, and is kept', { skip }, async () => {
  for (const [key, value, name, want] of [['size', '50 %', 'size', 50], ['opacity', '70 %', 'opacity', 70], ['volume', '40 %', 'volume', 40], ['subsSize', '150 %', 'subs_size', 150],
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

test('add-ons for Nuvio, without their keys', { skip }, async () => {
  assert.equal((await set('source', 'nonsense')).ok, false);
  assert.ok((await set('source', 'https://streams.example/SECRET/manifest.json')).ok);
  const f = await until('listed', async () => { const x = await fields(); return x.drop0 && x; });
  assert.equal(f.drop0.label, 'Remove streams.example');
  assert.ok(!JSON.stringify(f).includes('SECRET'));
  assert.ok((await set('drop0')).ok);
  await until('gone', async () => !(await fields()).drop0);
});

test('the name set in Quint', { skip }, async () => {
  const seen = async () => /<friendlyName>(.*?)</.exec(await (await fetch(`${web}/dlna/device.xml`)).text())[1];
  assert.equal(await seen(), 'PS5 Picture-in-Picture');
  await core.admin.put('/v1/preferences', { deviceName: 'Living <room>' });
  await until('renamed', async () => (await seen()) === 'Living &lt;room&gt; Video');
});

test('off: phones no longer find it', { skip }, async () => {
  await core.admin.put('/v1/addons/pip/enabled', { enabled: false });
  assert.equal(await Promise.race([program.ended, sleep(12000).then(() => 'still runs')]), 0);
  await assert.rejects(fetch(`${web}/api/status`, { signal: AbortSignal.timeout(2000) }));
  await core.admin.put('/v1/addons/pip/enabled', { enabled: true });
  run();
  await until('back, with its settings', async () => (await fields()).size.value === '37 %');
});
