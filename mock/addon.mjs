// SPDX-License-Identifier: GPL-3.0-or-later
// A pretend music service. Shows how an addon uses the API; plays silence.
//   node mock/addon.mjs path/to/keys.json
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Client } from './client.mjs';

const song = (n, artist) => ({ id: `mock:song:${n}`, title: `Song ${n}`, artists: [artist], album: `${artist} Album`, artUrl: `http://127.0.0.1:9/art/${n}.jpg`, durationMs: 180000 + n * 1000 });

export class MockAddon {
  constructor({ url, adminKey, id = 'mock', name = 'Mock Music' }) {
    this.url = url;
    this.admin = new Client(url, adminKey);
    this.manifest = { id, name, version: '1.0', cardProviderName: name,
      capabilities: ['transport', 'shuffle', 'repeat', 'volume', 'like', 'queue.read', 'queue.write', 'playlists.read', 'playlists.write', 'audio.url', 'audio.pcm'] };
    this.playlists = new Map([
      ['mock:list:1', { name: 'Morning', items: [1, 2, 3].map((n) => song(n, 'First Artist')) }],
      ['mock:list:2', { name: 'Évening 🎵', items: [4, 5].map((n) => song(n, 'Second Artist')) }],
    ]);
    this.queue = [];
    this.index = -1;
    this.state = 'stopped';
    this.base = 0;     // position when `since` was taken
    this.since = 0;
    this.volume = 50;
    this.modes = { shuffle: false, repeat: 'off' };
    this.liked = new Set();
    this.entry = 0;
    this.work = Promise.resolve();
  }

  async start() {
    const { token } = await this.admin.post('/v1/addons', this.manifest);
    this.api = new Client(this.url, token);
    const { seq } = await this.api.get('/v1/state');
    this.events = await this.api.socket(`/v1/events?since=${seq}`);
    this.events.addEventListener('message', (m) => {
      const e = JSON.parse(m.data);
      // One at a time, in order: a fast "next, next, pause" must not overtake itself.
      if (e.type === 'command') this.work = this.work.then(() => this.handle(e));
    });
    await this.api.post(`/v1/addons/${this.manifest.id}/activate`);
    await this.sendPlaylists();
    await this.api.put('/v1/volume', { value: this.volume });
    await this.load([...this.playlists.values()][0].items, 0, 'paused');
  }

  async stop() {
    this.events?.close();
    await this.api?.delete(`/v1/addons/${this.manifest.id}`).catch(() => {});
  }

  async handle({ id, command }) {
    let answer = { ok: true };
    try { await this.run(command); } catch (e) { answer = { ok: false, message: String(e.message).slice(0, 500) }; }
    await this.api.post(`/v1/commands/${id}/result`, answer).catch(() => {});
  }

  position() { return Math.min(this.queue[this.index]?.durationMs ?? 0, this.base + (this.state === 'playing' ? Date.now() - this.since : 0)); }
  setPosition(ms) { this.base = ms; this.since = Date.now(); }

  async run(c) {
    switch (c.type) {
      case 'play': if (this.index < 0) throw new Error('queue is empty'); this.setPosition(this.position()); this.state = 'playing'; return this.sendNowPlaying();
      case 'pause': this.setPosition(this.position()); this.state = 'paused'; return this.sendNowPlaying();
      case 'stop': this.state = 'stopped'; this.setPosition(0); return this.sendNowPlaying();
      case 'next': return this.jump(this.index + 1);
      case 'previous': return this.position() > 3000 ? this.jump(this.index) : this.jump(Math.max(0, this.index - 1));
      case 'seek': this.setPosition(Math.min(c.positionMs, this.queue[this.index]?.durationMs ?? 0)); return this.sendNowPlaying();
      case 'setShuffle': this.modes.shuffle = c.on; return this.sendNowPlaying(); // only reported, the mock keeps its order
      case 'setRepeat': this.modes.repeat = c.mode; return this.sendNowPlaying();
      case 'setVolume': this.volume = c.value; return this.api.put('/v1/volume', { value: c.value });
      case 'like': this.find(c.itemId); this.liked[c.on ? 'add' : 'delete'](c.itemId); return;
      case 'playItem': {
        const items = c.playlistId ? this.list(c.playlistId).items : this.queue;
        const at = items.findIndex((i) => i.id === c.itemId);
        if (at < 0) throw new Error('no such item');
        if (!c.playlistId) return this.jump(at, 'playing');
        return this.load(items, at, 'playing');
      }
      case 'queueAdd': this.insert(this.entryFor(this.find(c.itemId)), c.index ?? this.queue.length); return this.sendQueue();
      case 'queueRemove': this.take(c.itemId); return this.sendQueue();
      case 'queueMove': {
        const wasCurrent = this.queue[this.index]?.id === c.itemId;
        this.insert(this.take(c.itemId, true), c.index);
        if (wasCurrent) this.index = this.queue.findIndex((i) => i.id === c.itemId);
        return this.sendQueue();
      }
      case 'loadPlaylist': return this.api.put(`/v1/playlists/${encodeURIComponent(c.playlistId)}/items`, { items: this.list(c.playlistId).items });
      case 'playlistCreate': this.playlists.set(`mock:list:new${++this.entry}`, { name: c.name, items: [] }); return this.sendPlaylists();
      case 'playlistDelete': this.list(c.playlistId); this.playlists.delete(c.playlistId); return this.sendPlaylists();
      case 'playlistAdd': this.list(c.playlistId).items.push(this.find(c.itemId)); return this.sendPlaylist(c.playlistId);
      case 'playlistRemove': { const l = this.list(c.playlistId); l.items = l.items.filter((i) => i.id !== c.itemId); return this.sendPlaylist(c.playlistId); }
      default: throw new Error(`cannot do ${c.type}`);
    }
  }

  list(id) { const l = this.playlists.get(id); if (!l) throw new Error('no such playlist'); return l; }
  find(id) {
    const all = [...this.queue, ...[...this.playlists.values()].flatMap((l) => l.items)];
    const hit = all.find((i) => i.id === id);
    if (!hit) throw new Error('no such item');
    return hit;
  }
  /** Queue ids must be unique, so a song that is already queued gets its own. */
  entryFor(item) { return this.queue.some((q) => q.id === item.id) ? { ...item, id: `${item.id}#${++this.entry}` } : item; }
  insert(item, at) { at = Math.min(at, this.queue.length); this.queue.splice(at, 0, item); if (this.index >= 0 && at <= this.index) this.index++; else if (this.index < 0) this.index = 0; }
  take(id, moving = false) {
    const at = this.queue.findIndex((i) => i.id === id);
    if (at < 0) throw new Error('no such item');
    if (at === this.index && !moving) throw new Error('cannot remove the current song');
    const [item] = this.queue.splice(at, 1);
    if (at < this.index || this.index >= this.queue.length) this.index--;
    return item;
  }
  async load(items, at, state) { this.queue = [...items]; await this.jump(at, state); }
  async jump(at, state = this.state) {
    if (at >= this.queue.length) throw new Error('end of queue');
    this.index = at;
    this.state = state;
    this.setPosition(0);
    await this.sendNowPlaying();
    await this.sendQueue();
  }

  sendNowPlaying() {
    const { id, ...rest } = this.queue[this.index] ?? {};
    return this.api.put('/v1/now-playing', { state: this.state, itemId: id ?? null, ...rest, positionMs: this.position(), ...this.modes });
  }
  sendQueue() { return this.api.put('/v1/queue', { items: this.queue, currentIndex: this.index }); }
  sendPlaylists() { return this.api.put('/v1/playlists', { playlists: [...this.playlists].map(([id, l]) => ({ id, name: l.name, itemCount: l.items.length })) }); }
  async sendPlaylist(id) {
    await this.sendPlaylists();
    await this.api.put(`/v1/playlists/${encodeURIComponent(id)}/items`, { items: this.list(id).items });
  }

  /** Sends silence and resolves when the core has taken all of it. */
  async sendSilence(frames) {
    await this.api.put('/v1/audio/source', { kind: 'pcm' });
    const ws = await this.api.socket('/v1/audio/pcm');
    for (let left = frames; left > 0; left -= 4800) ws.send(new Uint8Array(Math.min(left, 4800) * 4));
    return ws;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const addon = new MockAddon(JSON.parse(readFileSync(process.argv[2], 'utf8')));
  await addon.start();
  console.log('mock addon active; Ctrl+C to stop');
  process.on('SIGINT', async () => { await addon.stop(); process.exit(0); });
}
