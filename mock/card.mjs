// SPDX-License-Identifier: GPL-3.0-or-later
// A pretend music card. Uses long polling, because WebSocket support in the real card is unknown (E11).
//   node mock/card.mjs path/to/keys.json
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { homeCard, playlistDetail } from './translate.mjs';
import { ApiError, Client } from './client.mjs';

export class MockCard {
  /** partnerName: the slot in the card. The real card is only known to accept existing names (E5). */
  constructor({ url, cardKey, partnerName = 'spotify' }) {
    this.api = new Client(url, cardKey);
    this.partnerName = partnerName;
    this.waiting = new Map();
    this.watchers = new Set();
    this.results = new Map();
    this.aborter = new AbortController();
  }

  async open() {
    await this.refresh(true);
    this.loop = this.poll();
  }
  async close() { this.aborter.abort(); await this.loop; }

  /** `restart` moves the event position. Doing that at any other time would skip events not read yet. */
  async refresh(restart = false) {
    this.state = await this.api.get('/v1/state');
    if (restart) this.since = this.state.seq;
    for (const w of this.watchers) w();
  }

  async poll() {
    while (!this.aborter.signal.aborted) {
      try {
        const r = await this.api.get(`/v1/events/poll?since=${this.since}`, this.aborter.signal);
        this.since = r.lastSeq;
        for (const e of r.events) if (e.type === 'commandResult') {
          const w = this.waiting.get(e.id);
          this.waiting.delete(e.id);
          if (w) w(e); else this.results.set(e.id, e);
        }
        if (r.reset || r.events.some((e) => e.type !== 'commandResult')) await this.refresh(r.reset);
      } catch (e) {
        if (this.aborter.signal.aborted) return;
        this.error = e;
        await new Promise((ok) => setTimeout(ok, 1000));
      }
    }
  }

  /** Resolves when the shown state satisfies `test`. */
  until(test, ms = 5000) {
    return new Promise((ok, fail) => {
      const check = () => { if (!test(this.state)) return; clearTimeout(t); this.watchers.delete(check); ok(this.state); };
      const t = setTimeout(() => { this.watchers.delete(check); fail(new Error(`state never matched: ${JSON.stringify(this.state)}`)); }, ms);
      this.watchers.add(check);
      check();
    });
  }

  /** Presses a button and resolves with the addon's answer. */
  async press(type, args = {}) {
    const { id } = await this.api.post('/v1/commands', { type, ...args });
    const early = this.results.get(id);
    if (early) { this.results.delete(id); return early; }
    return new Promise((ok, fail) => {
      // The core answers for a silent addon after 10 seconds, so this only fires when events are lost.
      const t = setTimeout(() => { this.waiting.delete(id); fail(new Error(`no result for ${type}`)); }, 15000);
      this.waiting.set(id, (e) => { clearTimeout(t); ok(e); });
    });
  }

  async home() {
    const { items } = await this.api.get('/v1/playlists');
    return homeCard(items, { partnerName: this.partnerName, title: this.state.activeAddon?.cardProviderName ?? '' });
  }
  async openPlaylist(id) {
    const path = `/v1/playlists/${encodeURIComponent(id)}/items`;
    const { items } = await this.api.get('/v1/playlists');
    const playlist = items.find((p) => p.id === id);
    let page;
    try { page = await this.api.get(path); } catch (e) {
      if (!(e instanceof ApiError) || e.code !== 'not_loaded') throw e;
      const r = await this.press('loadPlaylist', { playlistId: id });
      if (!r.ok) throw new Error(r.message);
      page = await this.api.get(path);
    }
    return playlistDetail(playlist, page, { partnerName: this.partnerName });
  }

  line() {
    const n = this.state.nowPlaying;
    if (!n?.title) return '(nothing playing)';
    const t = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
    return `[${n.state}] ${n.title} - ${n.artists.join(', ')}  ${t(n.positionMs)}${n.durationMs ? ` / ${t(n.durationMs)}` : ''}  vol ${this.state.volume ?? '-'}`;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const card = new MockCard(JSON.parse(readFileSync(process.argv[2], 'utf8')));
  await card.open();
  card.watchers.add(() => console.log(card.line()));
  console.log(card.line(), '\nplay, pause, next, previous, stop, seek <seconds>, volume <0-100>, quit');
  process.stdin.setEncoding('utf8').on('data', async (text) => {
    const [word, value] = text.trim().split(/\s+/);
    if (word === 'quit') process.exit(0);
    try {
      const r = word === 'seek' ? await card.press('seek', { positionMs: Number(value) * 1000 })
        : word === 'volume' ? await card.press('setVolume', { value: Number(value) }) : await card.press(word);
      if (!r.ok) console.log('failed:', r.message);
    } catch (e) { console.log(e.message); }
  });
}
