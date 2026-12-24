// SPDX-License-Identifier: GPL-3.0-or-later
// Mock addon <-> core <-> mock card.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { MockAddon } from '../mock/addon.mjs';
import { MockCard } from '../mock/card.mjs';
import { Client } from '../mock/client.mjs';
import { checked, inLinux, listRoutes, problems, spec, startCore } from './harness.mjs';

let core, addon, card;
const seen = new Set();

before(async () => {
  core = await startCore();
  addon = new MockAddon(core.keys);
  checked(addon.admin, seen);
  // The addon creates its own client while starting; check that one too.
  let api;
  Object.defineProperty(addon, 'api', { get: () => api, set: (c) => { api = checked(c, seen); }, configurable: true });
  await addon.start();
  card = new MockCard(core.keys);
  checked(card.api, seen);
  await card.open();
});
after(async () => {
  await card?.close();
  await addon?.stop();
  await core?.stop();
});

test('the spec and the core list the same routes', () => {
  const documented = Object.entries(spec.paths).flatMap(([p, ops]) => Object.keys(ops).filter((m) => m !== 'parameters' && !ops[m]['x-websocket']).map((m) => `${m.toUpperCase()} ${p}`));
  assert.deepEqual(documented.sort(), listRoutes().sort());
});

test('now playing reaches the card with title, artist, album, art, duration and position', async () => {
  const { nowPlaying, activeAddon, volume } = await card.until((s) => s.nowPlaying?.title === 'Song 1' && s.queue.total === 3);
  assert.equal(activeAddon.cardProviderName, 'Mock Music');
  assert.deepEqual(nowPlaying, { state: 'paused', itemId: 'mock:song:1', title: 'Song 1', artists: ['First Artist'], album: 'First Artist Album', artUrl: 'http://127.0.0.1:9/art/1.jpg', durationMs: 181000, positionMs: 0, shuffle: false, repeat: 'off' });
  assert.equal(volume, 50);
});

test('play, seek, pause, next, previous, stop', async () => {
  assert.equal((await card.press('play')).ok, true);
  await card.until((s) => s.nowPlaying.state === 'playing');
  await card.press('seek', { positionMs: 60000 });
  await card.until((s) => s.nowPlaying.positionMs >= 60000);
  const a = (await card.api.get('/v1/state')).nowPlaying.positionMs;
  await new Promise((ok) => setTimeout(ok, 300));
  const b = (await card.api.get('/v1/state')).nowPlaying.positionMs;
  assert.ok(b - a >= 250 && b - a < 2500, `position moved by ${b - a} ms`);
  await card.press('pause');
  const paused = await card.until((s) => s.nowPlaying.state === 'paused');
  assert.ok(paused.nowPlaying.positionMs >= 60000);
  await card.press('next');
  await card.until((s) => s.nowPlaying.title === 'Song 2' && s.queue.currentIndex === 1);
  await card.press('previous');
  await card.until((s) => s.nowPlaying.title === 'Song 1' && s.queue.currentIndex === 0);
  await card.press('stop');
  await card.until((s) => s.nowPlaying.state === 'stopped');
});

test('shuffle and repeat', async () => {
  await card.press('setShuffle', { on: true });
  await card.press('setRepeat', { mode: 'one' });
  await card.until((s) => s.nowPlaying.shuffle === true && s.nowPlaying.repeat === 'one');
  await assert.rejects(card.api.post('/v1/commands', { type: 'setRepeat', mode: 'twice' }), { status: 422 });
});

test('fast presses arrive in order', async () => {
  await card.press('playItem', { playlistId: 'mock:list:1', itemId: 'mock:song:1' });
  await Promise.all(['next', 'next', 'pause'].map((b) => card.press(b)));
  await card.until((s) => s.nowPlaying.title === 'Song 3' && s.nowPlaying.state === 'paused');
  const r = await card.press('next');
  assert.deepEqual([r.ok, r.message], [false, 'end of queue']);
});

test('volume', async () => {
  await card.press('setVolume', { value: 12 });
  await card.until((s) => s.volume === 12);
});

test('queue: add, move, remove', async () => {
  const titles = async () => (await card.api.get('/v1/queue')).items.map((i) => i.title);
  await card.press('playItem', { playlistId: 'mock:list:1', itemId: 'mock:song:2' });
  assert.deepEqual(await titles(), ['Song 1', 'Song 2', 'Song 3']);
  await card.press('queueAdd', { itemId: 'mock:song:4', index: 0 });
  assert.deepEqual(await titles(), ['Song 4', 'Song 1', 'Song 2', 'Song 3']);
  await card.press('queueMove', { itemId: 'mock:song:2', index: 0 });
  assert.deepEqual(await titles(), ['Song 2', 'Song 4', 'Song 1', 'Song 3']);
  const q = await card.api.get('/v1/queue?offset=1&limit=2');
  assert.deepEqual([q.currentIndex, q.total, q.items.map((i) => i.title)], [0, 4, ['Song 4', 'Song 1']]);
  await card.press('queueRemove', { itemId: 'mock:song:1' });
  assert.deepEqual(await titles(), ['Song 2', 'Song 4', 'Song 3']);
  await card.press('queueAdd', { itemId: 'mock:song:2' });
  assert.deepEqual(await titles(), ['Song 2', 'Song 4', 'Song 3', 'Song 2']);
});

test('playlists: the card view, loading on demand, and changes', async () => {
  const home = await card.home();
  assert.equal(home.partnerName, 'spotify');
  assert.deepEqual(home.strands[0].cards.map((c) => [c.name, c.total]), [['Morning', 3], ['Évening 🎵', 2]]);
  const list = await card.openPlaylist('mock:list:2');
  assert.deepEqual(list.strands[0].cards.map((c) => [c.name, c.cardType, c.metadata.runLength, c.metadata.partnerOffers[0].contextUri]), [['Song 4', 'track', 184, 'mock:list:2'], ['Song 5', 'track', 185, 'mock:list:2']]);
  await card.press('playlistAdd', { playlistId: 'mock:list:2', itemId: 'mock:song:1' });
  assert.equal((await card.openPlaylist('mock:list:2')).total, 3);
  await card.press('playlistRemove', { playlistId: 'mock:list:2', itemId: 'mock:song:1' });
  assert.equal((await card.openPlaylist('mock:list:2')).total, 2);
  await card.press('playlistCreate', { name: 'New one' });
  const made = (await card.api.get('/v1/playlists')).items.find((p) => p.name === 'New one');
  await card.press('playlistDelete', { playlistId: made.id });
  assert.equal((await card.api.get('/v1/playlists')).total, 2);
  await assert.rejects(card.api.get('/v1/playlists/none/items'), { code: 'unknown_playlist' });
});

test('like', async () => {
  await card.press('like', { itemId: 'mock:song:1', on: true });
  assert.ok(addon.liked.has('mock:song:1'));
});

test('audio by PCM and by URL', async () => {
  const ws = await addon.sendSilence(48000);
  for (let i = 0; i < 50 && (await card.api.get('/v1/state')).audio.framesReceived < 48000; i++) await new Promise((ok) => setTimeout(ok, 50));
  assert.deepEqual((await card.api.get('/v1/state')).audio, { kind: 'pcm', framesReceived: 48000, output: null, volume: null, volumeRequest: 0 });
  const closed = new Promise((ok) => ws.addEventListener('close', (e) => ok(e.code)));
  await addon.api.put('/v1/audio/source', { kind: 'url', url: 'http://127.0.0.1:9/song.flac', mimeType: 'audio/flac' });
  assert.equal(await closed, 4002);
  await addon.api.put('/v1/audio/playback', { playing: true, positionMs: 5000 });
  const { audio } = await card.api.get('/v1/state');
  assert.deepEqual([audio.kind, audio.state, audio.durationMs, audio.error], ['url', 'playing', null, null]);
  assert.ok(audio.positionMs >= 5000 && audio.positionMs < 15000);
  // Another addon can be where the sound goes.
  const { token } = await addon.admin.post('/v1/addons', { id: 'speaker', name: 'Speaker', capabilities: ['audio.output'] });
  const speaker = checked(new Client(core.keys.url, token), seen);
  const { seq } = await card.api.get('/v1/state');
  assert.deepEqual(await speaker.put('/v1/output', { active: true }), { enabled: true, active: true });
  const wish = (await speaker.get(`/v1/events/poll?since=${seq}&timeoutMs=1000`)).events.find((e) => e.type === 'output');
  assert.ok(wish.url === 'http://127.0.0.1:9/song.flac' && wish.playing && wish.positionMs >= 5000);
  await speaker.put('/v1/output/status', { source: wish.source, jump: wish.jump, state: 'playing', positionMs: wish.positionMs, durationMs: 90000 });
  const there = (await card.api.get('/v1/state')).audio;
  assert.deepEqual([there.output, there.state, there.durationMs], ['speaker', 'playing', 90000]);
  assert.deepEqual(await speaker.put('/v1/output', { active: false }), { enabled: true, active: false });
  await addon.admin.delete('/v1/addons/speaker');
  // The volume goes both ways; a report right after a request is still about the old one.
  const volume = async () => { const a = (await card.api.get('/v1/state')).audio; return [a.volume, a.volumeRequest]; };
  await card.api.put('/v1/audio/volume', { value: 60 });
  assert.deepEqual(await volume(), [60, 0]);
  await addon.api.put('/v1/audio/volume', { value: 25 });
  await card.api.put('/v1/audio/volume', { value: 60 });
  assert.deepEqual(await volume(), [25, 1]);
  await assert.rejects(addon.api.put('/v1/audio/volume', { value: 101 }), { status: 422 });
  await new Promise((ok) => setTimeout(ok, 1600));
  await card.api.put('/v1/audio/volume', { value: 70 });
  assert.deepEqual(await volume(), [70, 1]);
  await addon.api.delete('/v1/audio/source');
  assert.equal((await card.api.get('/v1/state')).audio.kind, 'none');
});

test('events match the spec, and WebSocket and long poll agree', async () => {
  const from = (await card.api.get('/v1/state')).seq;
  const ws = await card.api.socket(`/v1/events?since=${from}`);
  const got = [];
  ws.addEventListener('message', (m) => got.push(JSON.parse(m.data)));
  await card.press('setVolume', { value: 33 });
  const polled = await card.api.get(`/v1/events/poll?since=${from}`);
  for (let i = 0; i < 50 && got.length < polled.events.length; i++) await new Promise((ok) => setTimeout(ok, 20));
  assert.ok(polled.events.some((e) => e.type === 'commandResult') && polled.events.some((e) => e.type === 'stateChanged'));
  assert.ok(!polled.events.some((e) => e.type === 'command'), 'commands are for the addon only');
  assert.deepEqual(got.slice(0, polled.events.length), polled.events);
  for (const e of got) assert.deepEqual(problems(e, { $ref: '#/components/schemas/Event' }), []);
  ws.close();
});

test('a second addon takes over and the first is told to stop', async () => {
  const other = new MockAddon({ ...core.keys, id: 'other', name: 'Other' });
  await card.press('play');
  await other.start();
  await card.until((s) => s.activeAddon?.id === 'other' && s.nowPlaying);
  for (let i = 0; i < 50 && addon.state !== 'stopped'; i++) await new Promise((ok) => setTimeout(ok, 20));
  assert.equal(addon.state, 'stopped');
  await assert.rejects(addon.api.put('/v1/volume', { value: 1 }), { status: 409, code: 'not_active' });
  await card.api.post('/v1/addons/mock/activate');
  assert.equal((await card.until((s) => s.activeAddon?.id === 'mock')).nowPlaying, null);
  // An addon that is not active can still be browsed.
  assert.equal((await card.api.get('/v1/addons/other/playlists')).total, 2);
  const load = await card.api.post('/v1/commands', { type: 'loadPlaylist', playlistId: 'mock:list:2', addonId: 'other' });
  assert.ok(load.id);
  let items;
  for (let i = 0; i < 50 && !items; i++) { items = await card.api.get('/v1/addons/other/playlists/mock%3Alist%3A2/items').catch(() => null); await new Promise((ok) => setTimeout(ok, 20)); }
  assert.deepEqual(items.items.map((i) => i.title), ['Song 4', 'Song 5']);
  await assert.rejects(card.api.get('/v1/addons/nobody/playlists'), { status: 404, code: 'unknown_addon' });
  await other.stop();
  checked(core.admin, seen);
  assert.deepEqual((await core.admin.get('/v1/addons')).addons.map((a) => a.id), ['mock']);
  await core.admin.get('/v1/status');
  await core.admin.post('/v1/addons', { id: 'gone', name: 'Gone' });
  await core.admin.delete('/v1/addons/gone');
});

test('settings of Quint itself', async () => {
  await core.admin.put('/v1/preferences', await core.admin.get('/v1/preferences'));  // nothing changed, so nothing is written
  assert.match((await core.admin.get('/v1/status')).version, /^\d+\.\d+/);
});

test('settings: the addon describes them, the page changes them', async () => {
  const fields = [{ key: 'user', type: 'text', label: 'Name', value: 'x' }, { key: 'pass', type: 'password', label: 'Password', value: false }, { key: 'hq', type: 'toggle', label: 'High quality', value: true },
    { key: 'where', type: 'choice', label: 'Where', value: 'a', options: ['a', 'b'] }, { key: 'login', type: 'button', label: 'Log in' }, { key: 'code', type: 'info', label: 'Code', value: '1234' }];
  await addon.api.put('/v1/settings', { fields });
  assert.deepEqual((await core.admin.get('/v1/addons/mock/settings')).fields, fields);
  const post = (body) => core.admin.post('/v1/addons/mock/settings', body);
  for (const wrong of [{ key: 'none', value: 'x' }, { key: 'code', value: 'x' }, { key: 'hq', value: 'x' }, { key: 'where', value: 'c' }, { key: 'login', value: 'x' }, { key: 'user' }]) await assert.rejects(post(wrong), { status: 422 }, JSON.stringify(wrong));
  await assert.rejects(addon.api.put('/v1/settings', { fields: [{ key: 'p', type: 'password', label: 'P', value: 'secret' }] }), { status: 422 });
  await assert.rejects(addon.api.put('/v1/settings', { fields: [fields[0], fields[0]] }), { status: 422 });
  // A page of the addon: only from this console, and nothing to change.
  const page = (value) => addon.api.put('/v1/settings', { fields: [...fields, { key: 'page', type: 'page', label: 'Page', value }] });
  for (const wrong of ['http://192.168.1.9/', 'http://127.0.0.1:80@192.168.1.9/', 'http://127.0.0.1:/', 'http://127.0.0.1:8766', 'https://127.0.0.1:8766/', 'javascript:alert(1)']) await assert.rejects(page(wrong), { status: 422 }, wrong);
  await page('http://127.0.0.1:8766/');
  await assert.rejects(core.admin.post('/v1/addons/mock/settings', { key: 'page', value: 'http://127.0.0.1:8767/' }), { status: 422 });
  await addon.api.put('/v1/settings', { fields });
  await assert.rejects(core.card.post('/v1/commands', { type: 'setting', key: 'user', value: 'x' }), { status: 422 });
  const { seq } = await core.admin.get('/v1/state');
  await post({ key: 'user', value: 'me' });
  const events = (await addon.api.get(`/v1/events/poll?since=${seq}&timeoutMs=2000`)).events;
  assert.deepEqual(events.find((e) => e.type === 'command').command, { type: 'setting', key: 'user', value: 'me' });
});

test('an addon that is turned off cannot be used', async () => {
  const set = (enabled) => core.admin.put('/v1/addons/mock/enabled', { enabled });
  await core.admin.post('/v1/addons/mock/activate', {}).catch(() => {});
  await set(false);
  assert.equal((await core.admin.get('/v1/state')).activeAddon, null);
  await assert.rejects(core.admin.post('/v1/addons/mock/activate', {}), { status: 409, code: 'addon_disabled' });
  assert.deepEqual(JSON.parse(inLinux('cat "$1/disabled.json"', core.dir)), ['mock']);
  await set(true);
  assert.equal((await core.admin.get('/v1/addons')).addons.find((a) => a.id === 'mock').enabled, true);
  await assert.rejects(core.admin.put('/v1/addons/nobody/enabled', { enabled: false }), { status: 404 });
  inLinux('rm "$1/disabled.json"', core.dir);
});

test('install from the store, update, uninstall', async () => {
  const pack = (version) => inLinux(`mkdir -p "$1/store/lounge" && cp "$HOME/ps5-build/music-bridge/ps5mb-lounge" "$1/store/lounge/addon.elf" && printf %s "$2" > "$1/store/lounge/addon.json" && printf %s "$3" > "$1/store/lounge/demo.json"`, core.dir,
    JSON.stringify({ id: 'lounge', name: 'Lounge', version, description: 'Quiet', author: 'me' }), JSON.stringify({ addons: [{ id: 'lounge', name: 'Lounge', playlists: [{ id: 'l', name: 'L', items: [{ id: 'one', title: 'One', artists: ['A'], durationMs: 9000 }] }] }] }));
  const one = async () => (await core.admin.get('/v1/packages')).packages.find((p) => p.id === 'lounge');
  const running = async () => (await core.admin.get('/v1/addons')).addons.some((a) => a.id === 'lounge');
  const until = async (what, check) => { for (const end = Date.now() + 15000; Date.now() < end; await new Promise((ok) => setTimeout(ok, 100))) if (await check()) return; assert.fail(what); };
  const programs = () => inLinux('pgrep -fc "^$1/addons/lounge/addon.elf" || true', core.dir).trim();
  try {
    pack('1');
    assert.deepEqual(await one(), { id: 'lounge', name: 'Lounge', version: '1', description: 'Quiet', author: 'me', available: true, installedVersion: null, enabled: true, hasIcon: false });
    await core.admin.post('/v1/packages/lounge/install', {});
    await until('it runs', running);
    assert.equal((await one()).installedVersion, '1');
    pack('2');
    await core.admin.post('/v1/packages/lounge/install', {});
    assert.equal((await one()).installedVersion, '2');
    await until('only the new one runs', async () => programs() === '1' && await running());
    for (const bad of ['nobody', '..%2Fstore%2Flounge']) await assert.rejects(core.admin.post(`/v1/packages/${bad}/install`, {}), { status: 404 });
    await core.admin.delete('/v1/packages/lounge');
    assert.equal((await one()).installedVersion, null);
    await until('its program ended', async () => programs() === '0');
    assert.equal(await running(), false);
    await assert.rejects(core.admin.delete('/v1/packages/lounge'), { status: 409 });
  } finally {
    inLinux('rm -f "$1"/store/lounge/* && rmdir "$1/store/lounge" "$1/store" "$1/addons"', core.dir);
  }
});

test('the page is only for its own address', async () => {
  const page = await fetch(core.keys.url + '/');
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes(core.keys.adminKey));
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal(page.headers.get('access-control-allow-origin'), null);
  assert.equal((await fetch(core.keys.url + '/', { headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'no-cors' } })).status, 401);
});

test('every documented route was used successfully', () => {
  assert.deepEqual(listRoutes().filter((r) => !seen.has(r) && !r.includes(' /v1/online')), []);
});
