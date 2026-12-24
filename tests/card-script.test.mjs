// SPDX-License-Identifier: GPL-3.0-or-later
// The injected script, with stand-ins for the card's runtime, against the core and the demo addon.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { Client } from '../mock/client.mjs';
import { inLinux, startCore } from './harness.mjs';

const TYPE = 'onMediaEventVshNMMediaModule';
const songs = ['One', 'Two', 'Three', 'Four'].map((title, i) => ({ id: `s${i + 1}`, title, artists: ['A', 'B'], album: 'C', artUrl: `http://127.0.0.1:9/${i}.png`, durationMs: 60000 }));

/** One card copy: its own runtime, the same core. */
function copy(keys, sound) {
  const c = { sound, toasts: [], lines: [], events: [], calls: [], sent: [], online: true, playing: 0 };
  const real = (name) => async (a) => { c.calls.push(name); if (name === 'SetMediaVolume') c.volume?.(a); return { result: 0, real: name, a, srcId: 7, isPlaying: c.playing, ...c.sound }; };
  c.media = Object.fromEntries(['GetCurrentPlayInfo', 'PlayerCommand', 'PlayMediaUri', 'SetMediaVolume', 'SetMediaTime', 'GetUsbTrackList', 'GetUsbDeviceList', 'TerminateMusicService'].map((n) => [n, real(n)]));
  c.db = { GetItemById: async (ctxId) => ({ ctxId, item: { installstatus: 1, installSubStatus: 0, notInstallSubStatus: 4 } }) };
  c.emitter = { emit: (type, e) => c.events.push([type, e]) };
  const g = vm.createContext({ clearTimeout, setTimeout: (f, ms, ...a) => setTimeout(f, ms, ...a).unref(), setInterval: (f, ms) => setInterval(f, ms).unref(), Promise, Date, console });
  g.globalThis = g;
  g.fetch = async (url, init) => {
    if (!url.startsWith('http://127.0.0.1:')) c.sent.push(url);
    if (url.startsWith('http://127.0.0.1:38600/')) { if (!c.online) throw new Error('offline'); if (c.hold && url.includes('/events/poll')) await c.hold; return fetch(keys.url + url.slice(22), init); }
    if (url.endsWith('/core')) return { ok: true, text: async () => keys.cardKey };
    if (url.endsWith('/out')) c.lines.push(init.body);
    if (url.endsWith('/toast')) c.toasts.push(init.body);
    return { ok: false };
  };
  g.base_dll = { c: { 1: { exports: { NativeModules: { VshNMPsnAccountModule: {}, VshNMDatabaseModule: c.db, VshNMMediaModule: c.media }, DeviceEventEmitter: c.emitter } } } };
  // A menu of three modules: React, the class behind the lists of sources and the music page.
  const React = { createElement: (type, props, ...kids) => ({ type, props, kids }), useMemo() {} };
  g.base_dll.c[2] = { exports: React };
  g.base_dll.c[1].exports.StyleSheet = { create: (o) => o };
  const service = (serviceName) => ({ type: 'service', serviceName, installed: serviceName === 'spotify', name: {}, iconId: '3rd_party_' + serviceName });
  // As on 13.60: the entries keep their data inside and read it through getters.
  class Service {
    constructor(name) { this._serviceData = service(name); }
    get serviceData() { return this._serviceData; }
    get name() { return this._serviceData.name; }
    get serviceName() { return this._serviceData.serviceName; }
    get iconId() { return this._serviceData.iconId; }
    get installed() { return this._serviceData.installed; }
  }
  c.menu = {};
  vm.runInContext('globalThis.startMenu = function (mods) { function req(k) { if (!req.c[k]) { req.c[k] = { exports: {} }; req.m[k](req.c[k]); } return req.c[k].exports; } req.c = {}; req.m = mods; c.req = req; return req; }; var c = {};', g);
  vm.runInContext(readFileSync(new URL('../console/inject/card.js', import.meta.url), 'utf8'), g);
  c.menu.req = g.startMenu({
    5: (m) => { m.exports.MusicServices = class { getServiceItems() { return [new Service('apple'), new Service('spotify')]; } }; },
    6: (m) => { g.base_dll.c[1].exports.StyleSheet.create({ fcMusic: {}, connectionStatus: {} }); m.exports.default = function Page() {}; },
    // What the player screen and the lists of songs are made of.
    7: (m) => { m.exports.withGlobalContext = (Page) => Page; },
    8: (m) => { m.exports.getStrandCardsModel = (d) => ({ tracks: d.strands[0].cards.map((x) => ({ name: x.name, uri: x.metadata.partnerOffers[0].trackUri, context: x.metadata.partnerOffers[0].contextUri, serviceName: 'spotify', isPlayable: true })) }); },
    9: (m) => {
      class Page {
        constructor(props) { this.props = props; this.drawn = 0; this.focused = 0; this.state = { getTracklistModel: () => ({ tracklistModel: ['from the top'] }), getTargetContext: () => ({ contextName: 'Mix', contextTotal: 9 }) }; }
        hasTrackContentByServiceType() { return false; }
        loadNextPage() { return 'more'; }
        onHandleBack() { return true; }
        buildTracklistForPlayer() { return Promise.resolve('built'); }
        showFullPlayerViaContext() { return 'open'; }
        focusPlayer() { this.focused++; }
        componentDidMount() {}
        componentWillUnmount() {}
        render() { this.drawn++; return { rows: this.state.getTracklistModel().tracklistModel, title: this.state.getTargetContext(), list: this.hasTrackContentByServiceType(), n: this.state.refreshTracklist }; }
        forceUpdate() { this.shown = this.render(); }
      }
      m.exports.Page = c.menu.req(7).withGlobalContext(Page);
    },
    10: (m) => {
      m.exports.default = class List {
        constructor(props, rows) { this.props = props; this.rows = rows; this.focusedIndex = 0; }
        updateTracklistModel() {}
        getTrackListDataFromRowIndex(i) { return this.rows[i]; }
        createContextMenuItems() { return Promise.resolve([{ type: 'Item', props: { label: 'View info' } }]); }
        render() { return 'list'; }
      };
    },
  });
  c.dress = (p) => g.__bridge.dress(p);
  c.rename = (p) => g.__bridge.rename(p);
  c.element = (...a) => React.createElement(...a);
  c.fetch = (...a) => g.fetch(...a);
  c.info = () => c.media.GetCurrentPlayInfo({});
  c.press = (command) => c.media.PlayerCommand({ command, srcId: 900 });
  c.names = () => c.events.filter(([t]) => t === TYPE).map(([, e]) => e.eventName);
  return c;
}
test('the volume goes from an addon to the console and back', async () => {
  const core = await startCore();
  try {
    const { token } = await core.admin.post('/v1/addons', { id: 'v', name: 'V', version: '1', capabilities: ['transport', 'audio.url'] });
    const addon = new Client(core.keys.url, token);
    await addon.post('/v1/addons/v/activate', {});
    const c = copy(core.keys, { serviceType: 10, srcId: 35, volumeLevel: 15, isPlaying: 1 });
    const set = [];
    c.volume = (a) => set.push(a.volumeLevel);
    const heard = async () => (await core.card.get('/v1/state')).audio.volume;
    const own = (eventId, volumeLevel, srcId) => c.emitter.emit(TYPE, { eventId, eventName: 'OWN SOUND', data: { srcId, serviceType: 10, volumeLevel, muted: 0 } });
    await until('what it starts with', async () => await heard() === 50);
    await addon.put('/v1/audio/volume', { value: 100 });
    await until('set on the console', () => set.at(-1) === 25);
    own(22, 25, 35);
    // Refused or asked for between two songs: the next source gets it.
    await addon.put('/v1/audio/volume', { value: 0 });
    await until('the lowest', () => set.at(-1) === 5);
    set.length = 0;
    own(22, 15, 36);
    await until('again for the next song', () => set.at(-1) === 5);
    own(22, 5, 36);
    // The slider on the console.
    await new Promise((ok) => setTimeout(ok, 1700));
    own(22, 21, 36);
    await until('reported', async () => await heard() === 80);
    assert.ok(!set.includes(21), 'a report is not a request');
    c.online = false;
  } finally { await core.stop(); }
});

// Cast has no playlists, so it is not in the list of sources; its picture has to come from somewhere else.
test('an addon without playlists has its own logo too', async () => {
  const core = await startCore();
  try {
    inLinux('mkdir -p "$1/store/v" && cp addons/icons/cast.png "$1/store/v/icon.png"', core.dir);
    const { token } = await core.admin.post('/v1/addons', { id: 'v', name: 'V', version: '1', capabilities: ['transport', 'audio.url'] });
    await new Client(core.keys.url, token).post('/v1/addons/v/activate', {});
    await new Client(core.keys.url, token).put('/v1/now-playing', { state: 'playing', title: 'T' });
    const c = copy(core.keys);
    const logo = { type: 'identifier', iconId: '3rd_party_spotify', iconUri: undefined };
    await until('its own picture', async () => { await c.info(); return c.rename(logo).iconUri === 'http://127.0.0.1:38600/icons/v.png' && c.rename(logo).iconId === undefined; });
    c.online = false;
  } finally { inLinux('rm -rf "$1/store"', core.dir); await core.stop(); }
});

async function until(what, check) {
  for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise((ok) => setTimeout(ok, 50)); }
  assert.fail(`never happened: ${what}`);
}

test('two card copies show and control the same player', async () => {
  const core = await startCore();
  inLinux('printf %s "$2" > "$1/demo.json"', core.dir, JSON.stringify({ items: songs }));
  const demo = spawn(...(process.platform === 'win32' ? ['wsl.exe', ['-d', 'Ubuntu', '--exec', 'bash', '-c', 'exec "$HOME/ps5-build/music-bridge/ps5mb-demo" "$1"', 'bash', core.dir]] : ['bash', ['-c', 'exec "$HOME/ps5-build/music-bridge/ps5mb-demo" "$1"', 'bash', core.dir]]), { stdio: 'ignore' });
  const ended = new Promise((ok) => demo.once('exit', ok));
  try {
    const a = copy(core.keys), b = copy(core.keys);
    const both = (what, check) => until(what, async () => check(await a.info()) && check(await b.info()));
    await both('the first song in both', (i) => i.mediaName === 'One');
    const first = await a.info();
    assert.deepEqual([first.artistName, first.albumName, first.coverArtUri, first.durationMs, first.isPlaying, first.total], ['A, B', 'C', songs[0].artUrl, 60000, 0, 4]);
    assert.notEqual(first.srcUri, '');

    await a.press('toggle');
    await both('playing', (i) => i.isPlaying === 1);
    assert.ok(b.names().includes('SCE_MEDIAFW_EVENT_PLAY'));
    b.events.length = 0;
    await a.press('next');
    await both('the second song', (i) => i.mediaName === 'Two' && i.offset === 1);
    assert.ok(b.names().includes('SCE_MEDIAFW_EVENT_MEDIA_ID_CHANGE'), 'the other copy is told');
    await b.press('previous');
    await both('the first song again', (i) => i.mediaName === 'One');
    await b.media.SetMediaTime({ time: 30000.4 });
    await both('the new position', (i) => i.progressMs >= 30000 && i.progressMs < 40000);
    const [pa, pb] = [(await a.info()).progressMs, (await b.info()).progressMs];
    assert.ok(Math.abs(pa - pb) < 500, `${pa} and ${pb}`);
    await b.press('repeat_one');
    await a.press('shuffle_on');
    await both('shuffle and repeat', (i) => i.shuffleMode === 1 && i.repeatMode === 1 && i.mediaName === 'One');
    const order = ['One'];
    for (let n = 0; n < 3; n++) { const was = order.at(-1); await a.press('next'); await both('another song', (i) => i.mediaName !== was); order.push((await a.info()).mediaName); }
    assert.equal(new Set(order).size, 4, 'shuffle plays every song once');

    // The end of a song: with repeat one it starts again.
    const last = order.at(-1);
    await a.media.SetMediaTime({ time: 59500 });
    await both('the end', (i) => i.progressMs >= 59000);
    await both('the same song from the start', (i) => i.mediaName === last && i.progressMs < 10000);

    // The real player's messages are hidden, except when a real song starts: then both copies step aside.
    a.events.length = 0;
    a.emitter.emit(TYPE, { eventId: 15, eventName: 'REAL', data: { srcId: 7 } });
    a.emitter.emit('other', { eventName: 'OTHER' });
    assert.ok(!a.names().includes('REAL') && a.events.some(([, e]) => e.eventName === 'OTHER'));
    // Our own sound is known by its service type: no copy steps aside for it, and its volume is shown.
    // The first one starts at the lowest volume on the console: it gets the usual one. After that the slider counts.
    a.calls.length = 0;
    const first35 = (eventId, volumeLevel) => { for (const c of [a, b]) c.emitter.emit(TYPE, { eventId, eventName: 'OWN SOUND', data: { srcId: 35, serviceType: 10, volumeLevel, muted: 0 } }); };
    for (const eventId of [22, 4, 16]) first35(eventId, 5);
    await until('it is made audible', () => a.calls.includes('SetMediaVolume'));
    first35(22, 15); first35(15); first35(22, 11);
    await both('ours, with the volume', (i) => i.srcId === 900 && i.isPlaying === 1 && i.volumeLevel === 11);
    assert.ok(!a.names().includes('OWN SOUND') && !b.names().includes('OWN SOUND'));
    // The next source starts at the console's default again and gets the volume of the one before.
    const late = copy(core.keys, { serviceType: 10, srcId: 35, volumeLevel: 11, isPlaying: 1 });
    await until('a card opened later has the volume too', async () => { const i = await late.info(); return i.srcId === 900 && i.volumeLevel === 11; });
    a.calls.length = 0;
    const own = (eventId, volumeLevel) => { for (const c of [a, b]) c.emitter.emit(TYPE, { eventId, eventName: 'OWN SOUND', data: { srcId: 36, serviceType: 10, volumeLevel, muted: 0 } }); };
    own(22, 15); own(22, 15);
    await until('the volume is set again', () => a.calls.includes('SetMediaVolume'));
    await both('still the chosen volume', (i) => i.volumeLevel === 11);
    own(22, 11); own(22, 14);
    await both('a later change counts', (i) => i.volumeLevel === 14);
    await a.media.PlayMediaUri({ uri: '/x' });
    b.emitter.emit(TYPE, { eventId: 22, eventName: 'REAL FIRST', data: { srcId: 8 } });
    await both('the real player', (i) => i.real === 'GetCurrentPlayInfo');
    assert.ok(b.names().includes('REAL FIRST'));
    await until('the addon paused', async () => (await core.card.get('/v1/state')).nowPlaying.state === 'paused');
    await core.card.post('/v1/commands', { type: 'play' });
    await both('ours again', (i) => i.mediaName === last && i.isPlaying === 1);

    // Paused and started again between two looks at the state: the pause itself is never seen.
    let release;
    b.hold = new Promise((ok) => { release = ok; });
    await core.card.post('/v1/commands', { type: 'next' });
    await until('b is held', async () => (await a.info()).mediaName !== last);
    b.emitter.emit(TYPE, { eventId: 22, eventName: 'REAL', data: { srcId: 9 } });
    await until('the addon paused', async () => (await core.card.get('/v1/state')).nowPlaying.state === 'paused');
    await core.card.post('/v1/commands', { type: 'play' });
    await until('the addon plays', async () => (await core.card.get('/v1/state')).nowPlaying.state === 'playing');
    b.hold = null;
    release();
    await until('b shows ours again', async () => (await b.info()).srcId === 900);

    // A real song while ours is paused must not hide ours for good.
    await a.press('toggle');
    await both('paused', (i) => i.isPlaying === 0);
    await a.media.PlayMediaUri({ uri: '/x' });
    await core.card.post('/v1/commands', { type: 'play' });
    await until('ours once more', async () => (await a.info()).isPlaying === 1);

    // A closed copy hears nothing about a real song: it has to look when it opens.
    await a.press('toggle');
    await both('paused again', (i) => i.isPlaying === 0 && i.srcId === 900);
    b.playing = 1;
    assert.equal((await b.info()).real, 'GetCurrentPlayInfo');
    b.playing = 0;
    await core.card.post('/v1/commands', { type: 'play' });
    await both('ours after that', (i) => i.srcId === 900 && i.isPlaying === 1);

    // A copy that lost the core shows the real player, and comes back.
    a.online = false;
    await a.press('next');
    await until('command failure is logged', () => a.lines.some((l) => l.includes('command next failed')));
    a.online = true;
    assert.deepEqual([...a.lines, ...b.lines].filter((l) => /TypeError|ReferenceError/.test(l)), []);

    // Without the addon the card is the console's own again.
    inLinux('touch "$1/demo-stop"', core.dir);
    assert.equal(await ended, 0);
    await both('nothing of ours', (i) => i.real === 'GetCurrentPlayInfo');
  } finally {
    inLinux('touch "$1/demo-stop"', core.dir);
    await ended;
    inLinux('rm -f "$1/demo.json" "$1/demo-stop"', core.dir);
    await core.stop();
  }
});

test('every addon is a source of its own in the service screens', async () => {
  const core = await startCore();
  const addon = (id, name, lists) => ({ id, name, playlists: lists.map(([list, ...titles]) => ({ id: list, name: list, items: titles.map((t) => ({ id: t, title: t, artists: ['A'], durationMs: 60000 })) })) });
  inLinux('printf %s "$2" > "$1/demo.json"', core.dir, JSON.stringify({ addons: [addon('one', 'Demo Addon', [['Chill/out', 'a', 'b c/ü'], ['liked', 'c', 'a']]), addon('two', 'Demo Addon 2', [['Mix', 'x', 'y']])] }));
  const demo = spawn(...(process.platform === 'win32' ? ['wsl.exe', ['-d', 'Ubuntu', '--exec', 'bash', '-c', 'exec "$HOME/ps5-build/music-bridge/ps5mb-demo" "$1"', 'bash', core.dir]] : ['bash', ['-c', 'exec "$HOME/ps5-build/music-bridge/ps5mb-demo" "$1"', 'bash', core.dir]]), { stdio: 'ignore' });
  const ended = new Promise((ok) => demo.once('exit', ok));
  try {
    const a = copy(core.keys), b = copy(core.keys);
    const both = (what, check) => until(what, async () => check(await a.info()) && check(await b.info()));
    const ask = async (path, method = 'GET') => { const r = await a.fetch('https://x.api.playstation.net/api' + path, { method }); return { status: r.status, body: JSON.parse(await r.text()) }; };
    let profile;
    const plain = (v) => JSON.parse(JSON.stringify(v));  // out of the card's own runtime
    await until('a linked service', async () => { profile = (await ask('/music/v2/mc/me/partner/profile?partners=apple,spotify')).body; return profile.spotify.linked && !profile.apple.linked; });
    assert.equal((await ask('/connectAccount/v1/users/123/partners/spotify/link')).body.partnerAccountId, 'one');
    assert.equal((await ask('/connectAccount/v1/users/123/partners/spotify/link', 'DELETE')).status, 403);
    const home = async (partner) => (await ask('/music/v2/mc/homeCard?partner=' + partner)).body.strands[0];
    // The menu's list of sources: ours instead of a service whose app is missing. Installed ones stay.
    const chosen = [], service = (serviceName, installed) => ({ serviceName, installed, name: {}, iconId: serviceName });
    const menu = { testID: 'services', listModelData: [service('apple', false), service('spotify', false)] };
    const shown = a.dress(menu);
    assert.deepEqual(plain(shown.listModelData).map((x) => [x.name, x.serviceName, x.installed]), [['Demo Addon', 'spotify', true], ['Demo Addon 2', 'spotify', true]]);
    assert.equal(a.dress(menu).listModelData, shown.listModelData, 'the same list as long as nothing changes');
    assert.equal(a.dress({ testID: 'services', listModelData: [service('apple', true), service('spotify', false)] }).listModelData.length, 3);
    assert.equal(a.dress({ testID: 'services', listModelData: [service('spotify', false), { type: 'usb', name: 'Drive' }] }).listModelData[2].name, 'Drive');
    assert.equal((await a.media.TerminateMusicService({ serviceType: 1 })).result, 0);
    assert.equal((await a.media.TerminateMusicService({ serviceType: 2 })).real, 'TerminateMusicService');
    const app = async (title) => (await a.db.GetItemById(3, title, null, { func: 'getAppInstallStatus' })).item.installstatus;
    assert.deepEqual([await app('CUSA01780'), await app('PPSA03622')], [0, 1]);
    // The class behind the list on the page itself, and its tiles.
    const entries = new (a.menu.req(5).MusicServices)().getServiceItems();
    assert.deepEqual(entries.map((x) => [x.name, x.serviceName, x.iconId, x.installed]), [['Demo Addon', 'spotify', '3rd_party_spotify', true], ['Demo Addon 2', 'spotify', '3rd_party_spotify', true]]);
    const row = entries.map((x) => x.serviceData);
    assert.deepEqual(row.map((x) => [x.name, x.bridgeAddon]), [['Demo Addon', 'one'], ['Demo Addon 2', 'two']]);
    assert.equal(a.dress({ testID: 'services', listModelData: row }).listModelData.length, 2, 'not added twice');
    const tile = (n, selected) => a.dress({ ...row[n], selected, testID: 'playlist-service-service-tile-' + n, onPress: () => 'pressed' });
    assert.deepEqual([tile(0, true).selected, tile(1, true).selected, tile(0, false).selected], [true, false, false]);
    const page = a.menu.req(6).default({ connectionStatus: { signedIn: 'no' } });
    assert.deepEqual([page.props.connectionStatus.signedIn], ['yes']);
    assert.equal(tile(1, true).onPress(), 'pressed');
    assert.equal(tile(1, true).selected, true);
    const other = { testID: 'other' };
    assert.equal(a.dress(other), other);
    const choose = (n) => a.dress({ ...shown.listModelData[n], testID: 'services-list-tile-' + n, onPress: (x) => chosen.push(x) }).onPress(n);
    choose(0);
    const one = await home('spotify');
    choose(1);
    const two = await home('spotify');
    assert.deepEqual(chosen, [0, 1]);
    assert.deepEqual([one.name, one.cards.map((c) => [c.name, c.cardType])], ['Demo Addon', [['Chill/out', 'playlist'], ['liked', 'liked_songs_collection']]]);
    assert.deepEqual([two.name, two.cards.map((c) => c.name)], ['Demo Addon 2', ['Mix']]);
    choose(0);
    assert.equal((await ask('/music/v2/mc/strands/playlists?partner=spotify&offset=1&limit=5')).body.cards.length, 1);
    const open = async (card, more = '') => { const o = card.metadata.partnerOffers[0]; return (await ask('/music/v2/mc/cards/' + card.id + '?partner=' + o.partnerName + '&uri=' + encodeURIComponent(o.contextUri) + more)).body; };
    const chill = await open(one.cards[0]), songsOf = (l) => l.strands[0].cards;
    assert.deepEqual([chill.total, songsOf(chill).map((t) => [t.name, t.metadata.runLength])], [2, [['a', 60000], ['b c/ü', 60000]]]);
    assert.equal(songsOf(await open(one.cards[0], '&offset=1&limit=1'))[0].name, 'b c/ü');
    const play = (list, offset, byUri) => { const o = songsOf(list)[offset].metadata.partnerOffers[0]; return a.media.PlayMediaUri({ serviceType: 1, uri: o.contextUri, offset, offsetUri: byUri ? o.trackUri : '', playbackSource: 1 }); };

    // A song of the first addon, with a real one still playing: that one is silenced.
    a.playing = 1;
    const started = await play(chill, 1, true);
    assert.deepEqual([started.result, started.srcId], [0, 900]);
    assert.ok(a.calls.includes('PlayerCommand') && !a.calls.includes('PlayMediaUri'));
    a.playing = 0;
    await both('the chosen song', (i) => i.mediaName === 'b c/ü' && i.isPlaying === 1 && i.serviceType === 1 && i.total === 2);
    assert.equal((await a.info()).contextUri, one.cards[0].metadata.partnerOffers[0].contextUri);
    // Where the menu says Spotify about this song, it says the addon's name. Other elements stay as they are.
    assert.equal(a.rename({ secondaryMessage: 'msgid_now_playing_spotify', primaryMessage: 'b' }).secondaryMessage, 'Demo Addon');
    assert.equal(a.rename({ title: { props: { id: 'msgid_spotify' } }, titleLeftIcon: '3rd_party_spotify' }).title, 'Demo Addon');
    // The opened card has it as a line of text around a message that the console translates.
    const message = { type: 'RCTVirtualTextObject', props: { id: 'msgid_now_playing_spotify' } }, line = { numberOfLines: 1, testID: 'ac-secondary-message' };
    assert.equal(a.rename({ ...line, children: message }).children, 'Demo Addon');
    assert.equal(a.element('Text', { ...line, children: message }).props.children, 'Demo Addon');
    assert.equal(a.element('Text', line, message).kids[0], 'Demo Addon');
    assert.equal(a.element('View', {}, message).kids[0], message, 'only in a line of text');
    const words = { type: 'RCTVirtualTextObject', props: { id: 'msgid_pause' } };
    assert.equal(a.element('Text', line, words).kids[0], words);
    assert.equal(a.rename(other), other);
    assert.equal((await ask('/music/v2/mc/cards/x?uri=' + encodeURIComponent((await a.info()).srcUri))).body.name, 'b c/ü');

    // The second one can be browsed meanwhile, and takes over when a song is chosen.
    const mix = await open(two.cards[0]);
    assert.equal((await a.info()).mediaName, 'b c/ü');
    await play(mix, 0, false);
    await both('the second addon', (i) => i.mediaName === 'x' && i.serviceType === 1 && i.isPlaying === 1);
    await b.press('next');
    await both('its next song', (i) => i.mediaName === 'y');

    // To the USB drive and back.
    await a.media.PlayMediaUri({ serviceType: 2, uri: '/Music/z.mp3', offset: 0, deviceId: 5, playbackSource: 1 });
    a.playing = b.playing = 1;
    await until('the addon paused', async () => (await core.card.get('/v1/state')).nowPlaying.state === 'paused');
    await both('the drive', (i) => i.real === 'GetCurrentPlayInfo');
    await play(await open(one.cards[1]), 0, true);
    a.playing = b.playing = 0;
    await both('the first addon again, other playlist', (i) => i.mediaName === 'c' && i.serviceType === 1 && i.isPlaying === 1);

    // Nothing about services goes out, nor does the stand-in for a PSN login. Other requests do.
    assert.deepEqual(a.sent, []);
    await assert.rejects(a.fetch('https://x.api.playstation.net/api/other', { headers: { Authorization: 'Bearer music-bridge-no-psn' } }));
    await a.fetch('https://x.api.playstation.net/api/other', { headers: { Authorization: 'Bearer real' } });
    assert.deepEqual(a.sent, ['https://x.api.playstation.net/api/other']);
    assert.deepEqual([...a.lines, ...b.lines].filter((l) => /TypeError|ReferenceError/.test(l)), []);
  } finally {
    inLinux('touch "$1/demo-stop"', core.dir);
    await ended;
    inLinux('rm -f "$1/demo.json" "$1/demo-stop"', core.dir);
    await core.stop();
  }
});

test('add to queue, and the next songs below the player', async () => {
  const core = await startCore();
  const list = (id, ...t) => ({ id, name: id, items: t.map((x) => ({ id: x, title: x, artists: ['A'], durationMs: 60000 })) });
  inLinux('printf %s "$2" > "$1/demo.json"', core.dir, JSON.stringify({ addons: [{ id: 'one', name: 'One', playlists: [list('L', 'a', 'b', 'c', 'd'), list('M', 'x', 'y')] }, { id: 'two', name: 'Two', playlists: [list('N', 'z')] }] }));
  const demo = spawn(...(process.platform === 'win32' ? ['wsl.exe', ['-d', 'Ubuntu', '--exec', 'bash', '-c', 'exec "$HOME/ps5-build/music-bridge/ps5mb-demo" "$1"', 'bash', core.dir]] : ['bash', ['-c', 'exec "$HOME/ps5-build/music-bridge/ps5mb-demo" "$1"', 'bash', core.dir]]), { stdio: 'inherit' });
  const ended = new Promise((ok) => demo.once('exit', ok));
  try {
    const a = copy(core.keys);
    const hex = (kind, addon, id) => 'spotify:' + kind + ':' + Buffer.from(addon + ' ' + id).toString('hex');
    await until('both addons', async () => { const p = await a.fetch('https://x.api.playstation.net/api/music/v2/mc/me/partner/profile?partners=spotify'); return (await p.json?.() ?? JSON.parse(await p.text())).spotify.linked && (await core.admin.get('/v1/addons')).addons.length === 2; });
    const List = a.menu.req(10).default, Page = a.menu.req(9).Page;
    a.menu.req(8);
    const menu = async (addon, id, more) => { const l = new List({}, [{ serviceName: 'spotify', uri: hex('track', addon, id), isPlayable: true, ...more }]); return l.createContextMenuItems(); };
    const add = async (addon, id) => { const m = await menu(addon, id); assert.deepEqual([m.length, m[0].type, m[0].props.label, m[1].props.label], [2, 'Item', 'Add to queue', 'View info']); return m[0].props.onPress(); };
    // Only for our songs.
    assert.equal((await menu('one', 'a', { serviceName: 'apple' })).length, 1);
    assert.equal((await menu('one', 'a', { uri: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC' })).length, 1);
    assert.equal((await menu('one', 'a', { isPlayable: false }))[0].props.disabled, true);

    const play = (uri, offsetUri = '') => a.media.PlayMediaUri({ serviceType: 1, uri, offset: 0, offsetUri, playbackSource: 1 });
    await play(hex('playlist', 'one', 'L'), hex('track', 'one', 'a'));
    const info = async (title) => until(title + ' plays', async () => { const i = await a.info(); return i.mediaName === title && i.isPlaying === 1; });
    await info('a');
    await a.press('repeat_off');
    await until('no repeat', async () => (await a.info()).repeatMode === 0);

    const v = new Page({ global: { serviceType: 1 } });
    v.componentDidMount();
    v.forceUpdate();
    const names = () => v.shown.rows.map((x) => x.name ?? x);
    const next = (...t) => until('next up: ' + t, () => JSON.stringify(names()) === JSON.stringify(t)).catch((e) => { throw new Error(e.message + ', but ' + names() + '\n' + a.lines.slice(-12).join('\n')); });
    await next('b', 'c', 'd');
    assert.deepEqual([v.shown.title.contextName, v.shown.title.contextTotal, v.shown.list, v.hasTrackContentByServiceType()], ['Next up', 3, true, false]);
    assert.equal(await v.loadNextPage(), undefined);

    // Queued songs come first, in their order; also from another list, and the same one twice.
    await add('one', 'x');
    await next('x', 'b', 'c', 'd');
    await add('one', 'd');
    await next('x', 'd', 'b', 'c', 'd');
    await add('one', 'x');
    await next('x', 'd', 'x', 'b', 'c', 'd');
    const numbers = v.shown.rows.map((x) => x.context);
    assert.equal(new Set(numbers).size, 6, 'every row has a name of its own');
    // Another addon's song is refused with a word about it.
    await add('two', 'z');
    await until('told', () => a.toasts.some((t) => t.startsWith('One is playing')));

    // It follows a skip, and what the card shows is the song itself.
    await a.press('next');
    await info('x');
    await next('d', 'x', 'b', 'c', 'd');
    assert.equal((await a.info()).srcUri, hex('track', 'one', 'x'));
    // A press jumps: the second x, not the first one, and the list goes on after it.
    const row = v.shown.rows[1];
    const was = v.focused, r = await play(row.context, row.uri);
    assert.deepEqual([r.result, r.uri.includes('#')], [0, false]);
    assert.equal(v.focused, was + 1);
    await next('b', 'c', 'd');
    await info('x');
    const c = v.shown.rows[1];
    await play(c.context, c.uri);
    await info('c');
    await next('d');
    await a.press('previous');
    await info('b');
    await next('c', 'd');

    // At the end nothing comes: Sony's own list again. With repeat it starts over.
    await play(v.shown.rows[1].context, v.shown.rows[1].uri);
    await info('d');
    await next('from the top');
    assert.equal(v.loadNextPage(), 'more');
    await core.card.post('/v1/commands', { type: 'setRepeat', mode: 'all' });
    await a.press('previous');
    await next('d', 'a', 'b');

    // Closed and opened again from the small player: it waits for the list.
    v.onHandleBack();
    v.componentWillUnmount();
    assert.equal(await v.buildTracklistForPlayer({ serviceType: 1, image_url: 'x' }), 'built');
    const w = new Page({ global: { serviceType: 1 } });
    w.componentDidMount();
    w.forceUpdate();
    assert.equal(w.shown.rows.map((x) => x.name).join(), 'd,a,b');
    // Not for the real services.
    const other = new Page({ global: { serviceType: 2 } });
    other.forceUpdate();
    assert.equal(other.shown.rows.join(), 'from the top');
    assert.deepEqual(a.lines.filter((l) => /TypeError|ReferenceError/.test(l)), []);
  } finally {
    inLinux('touch "$1/demo-stop"', core.dir);
    await ended;
    inLinux('rm -f "$1/demo.json" "$1/demo-stop"', core.dir);
    await core.stop();
  }
});

test('steps that waited before the start run only when marked, new ones always', async () => {
  const start = (steps) => {
    const lines = [], state = { steps };
    const g = vm.createContext({ setTimeout: (f, ms, ...a) => setTimeout(f, ms, ...a).unref(), setInterval: () => {}, Promise, Date, console });
    g.globalThis = g;
    g.fetch = async (url, init) => { if (url.endsWith('/out')) lines.push(init.body); return { ok: true, text: async () => JSON.stringify(state.steps) }; };
    vm.runInContext(readFileSync(new URL('../console/inject/card.js', import.meta.url), 'utf8'), g);
    return { lines, state, ran: (s) => lines.some((l) => l.endsWith('] ' + s)) };
  };
  const plain = start([{ out: 'old' }]), marked = start([{ keep: true }, { out: 'old' }, { only: 'nobody', out: 'other copy' }]);
  await new Promise((ok) => setTimeout(ok, 2000));
  assert.ok(!plain.ran('old'));
  assert.ok(marked.ran('old') && !marked.ran('other copy'));
  plain.state.steps = [{ out: 'new' }];
  await new Promise((ok) => setTimeout(ok, 1500));
  assert.ok(plain.ran('new'));
});
