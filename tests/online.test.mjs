// SPDX-License-Identifier: GPL-3.0-or-later
// The Spotify and YT Music addons against the real core and the real services, without an account.
// Needs the internet.   node --test tests/online.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { after, before, test } from 'node:test';
import { inLinux, startCore } from './harness.mjs';

const linux = (script, args) => (process.platform === 'win32' ? spawn('wsl.exe', ['-d', 'Ubuntu', '--exec', 'bash', '-c', script, 'bash', ...args], { stdio: ['ignore', 'pipe', 'pipe'] }) : spawn('bash', ['-c', script, 'bash', ...args], { stdio: ['ignore', 'pipe', 'pipe'] }));
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const ids = ['spotify', 'ytmusic', 'radio'];
let core, programs;

before(async () => {
  core = await startCore();
  inLinux('for i in spotify ytmusic radio; do mkdir -p "$1/addons/$i"; printf "{\\"id\\":\\"$i\\"}" > "$1/addons/$i/addon.json"; : > "$1/addons/$i/addon.elf"; done', core.dir);
  programs = ids.map((n) => {
    const p = linux(`exec "$HOME/ps5-build/music-bridge/addon-${n}" "$1"`, [core.dir]);
    p.text = '';
    for (const o of [p.stdout, p.stderr]) o.on('data', (d) => { p.text += d; });
    p.ended = new Promise((ok) => p.once('exit', ok));
    return p;
  });
  await until('all registered', async () => (await core.admin.get('/v1/addons')).addons.filter((a) => a.hasSettings).length === 3);
});
after(async () => {
  inLinux('rm -rf "$1/addons"', core.dir);
  await Promise.all(programs.map((p, i) => Promise.race([p.ended, sleep(12000).then(() => { p.kill(); throw new Error(`${ids[i]} did not end\n${p.text}`); })])));
  await core.stop();
});
async function until(what, check, ms = 20000) {
  let v;
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) if ((v = await check())) return v;
  assert.fail(`${what}\n${programs?.map((p) => p.text.slice(-3000)).join('\n')}`);
}
async function setting(id, key, value) {
  const { seq } = await core.admin.get('/v1/state'), sent = await core.admin.post(`/v1/addons/${id}/settings`, value === undefined ? { key } : { key, value });
  return until(`answer about ${key}`, async () => (await core.admin.get(`/v1/events/poll?since=${seq}&timeoutMs=0`)).events.find((e) => e.type === 'commandResult' && e.id === sent.id));
}
const field = async (id, key) => (await core.admin.get(`/v1/addons/${id}/settings`)).fields.find((f) => f.key === key);

for (const id of ['spotify', 'ytmusic']) {
  test(`${id}: the login shows a code and can be cancelled`, async () => {
    assert.ok(await field(id, 'login'));
    assert.equal((await setting(id, 'login')).ok, true);
    const code = await until('a code', () => field(id, 'code'));
    assert.match(code.value, /^[A-Z0-9-]{4,}$/i);
    assert.match(code.help, id === 'spotify' ? /spotify\.com\/pair/ : /google\.com\/device/);
    assert.equal(await field(id, 'login'), undefined);
    assert.equal((await setting(id, 'cancel')).ok, true);
    await until('no code', async () => !(await field(id, 'code')) && field(id, 'login'));
  });
}

test('spotify: settings are kept', async () => {
  assert.equal((await setting('spotify', 'quality', '160')).ok, true);
  await until('the quality', async () => (await field('spotify', 'quality')).value === '160');
  assert.equal((await setting('spotify', 'name', 'Living room')).ok, true);
  await until('the name', async () => (await field('spotify', 'name')).value === 'Living room');
  await assert.rejects(setting('spotify', 'quality', '999'), /not one of the options/);
});

test('ytmusic: mixes without a login, and one plays', async () => {
  const lists = await until('mixes', async () => { const l = (await core.admin.get('/v1/addons/ytmusic/playlists')).items; return l.length > 2 && l; }, 60000);
  assert.ok(lists.every((l) => l.name && l.itemCount > 0));
  await core.admin.post('/v1/addons/ytmusic/activate', {});
  const s = await until('a song', async () => { const x = await core.admin.get('/v1/state'); return x.nowPlaying?.title && x; });
  assert.match(s.nowPlaying.artUrl, /^https:/);
  assert.ok(s.nowPlaying.durationMs > 20000 && s.nowPlaying.artists.length > 0);
  await core.card.post('/v1/commands', { type: 'play' });
  const p = await until('it plays', async () => { const x = await core.admin.get('/v1/state'); return x.nowPlaying.state === 'playing' && x.audio.kind === 'url' && x; });
  assert.ok(p);
  console.log(lists.map((l) => `${l.name} (${l.itemCount})`).join(', '), '|', p.nowPlaying.title, '-', p.nowPlaying.artists.join(', '));
});

test('radio: stations by country, a search, a favourite, and one plays', async () => {
  assert.equal((await setting('radio', 'country', 'Netherlands')).ok, true);
  const lists = await until('the lists', async () => { const l = (await core.admin.get('/v1/addons/radio/playlists')).items; return l.length > 5 && l[0].name === 'Netherlands' && l; }, 60000);
  assert.ok(lists.every((l) => l.itemCount > 0));
  const { items } = await core.admin.get('/v1/addons/radio/playlists/country/items?limit=5');
  assert.ok(items.every((i) => i.title && !('durationMs' in i)));
  await core.admin.post('/v1/addons/radio/activate', {});
  await core.card.post('/v1/commands', { type: 'playItem', playlistId: 'country', itemId: items[0].id });
  const s = await until('it plays', async () => { const x = await core.admin.get('/v1/state'); return x.nowPlaying?.itemId === items[0].id && x.nowPlaying.state === 'playing' && x; });
  assert.equal(s.nowPlaying.durationMs, undefined);
  // The mock output does not fetch, so fetch as the console would.
  const url = inLinux('exec python3 -I -c "import sys,urllib.request as u;r=u.urlopen(sys.argv[1],timeout=20);d=r.read(400000);print(len(d),d[:4].decode())" "$1"', s.audio.url ?? await address(items[0].id));
  assert.match(url, /^400000 RIFF/);
  await until('it can be kept', () => field('radio', 'keep'));
  assert.equal((await setting('radio', 'keep')).ok, true);
  await until('a favourite', async () => (await core.admin.get('/v1/addons/radio/playlists')).items[0].name === 'Favourites');
  await core.card.post('/v1/commands', { type: 'pause' });
  await until('closed while paused', async () => { const x = await core.admin.get('/v1/state'); return x.audio.kind === 'none' && x.nowPlaying.state === 'paused'; });
  await core.card.post('/v1/commands', { type: 'play' });
  await until('on again', async () => { const x = await core.admin.get('/v1/state'); return x.audio.state === 'playing' && x.nowPlaying.state === 'playing'; });
  assert.equal((await setting('radio', 'find', 'bbc radio 1')).ok, true);
  await until('found', async () => (await core.admin.get('/v1/addons/radio/playlists')).items.some((l) => l.name === 'Search results' && l.itemCount > 0));
});
/** The sound server's port is only known to the addon: look which one it listens on. */
async function address(id) {
  const pid = inLinux('pgrep -n -f "addon-radio $1"', core.dir).trim();
  const port = inLinux('ss -ltnp | grep "pid=$1," | sed -E "s/.*127.0.0.1:([0-9]+).*/\\1/" | head -1', pid).trim();
  return `http://127.0.0.1:${port}/${id}.wav`;
}
