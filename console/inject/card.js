/* SPDX-License-Identifier: GPL-3.0-or-later AND MIT
 * Runs inside every copy of the music card, before Sony's code. While an addon has a song in the
 * core, the card sees that song and its buttons go to the core; otherwise nothing changes.
 * Starting a real song makes it step aside.
 * For experiments it runs steps from dev/cmd.json, and records the card's music calls and events after
 * {"out": {"call": "B.tracing", "args": [true]}}. Never by itself: they hold names of songs and files.
 * The step runner is adapted from ps5-spotify-card js/spcard.js (MIT, LICENSE.ps5-spotify-card).
 *   {"out": value, "as": label}  {"set": "name", "to": value}  {"wait": ms}
 * Steps already waiting when a card copy starts are skipped, unless the first one is {"keep": true}.
 * A step with "only": "id" runs in that card copy alone (the id is the first word of its log lines).
 * A value may contain {"$": "path"}, {"call": "path", "args": []} and {"keys": value}. */
(function (g) {
  'use strict';
  if (g.__bridge) return;
  var B = g.__bridge = { trace: false, tracing: function (on) { B.trace = !!on; }, out: function (v) { out(v); } }, realFetch = g.fetch, id = Math.random().toString(36).slice(2, 6), born = Date.now(), last = null, first = true;

  function within(p, ms) { return Promise.race([p, new Promise(function (ok, fail) { setTimeout(function () { fail(new Error('timeout')); }, ms); })]); }
  function local(path, body) {
    var init = { headers: { 'X-Bridge': '@BRIDGE_KEY@' } };
    if (body != null) { init.method = 'POST'; init.body = body; init.headers['Content-Type'] = 'text/plain'; }
    return within(realFetch.call(g, 'http://127.0.0.1:38601' + path, init), 3000);
  }
  function show(v) {
    var t;
    if (v instanceof Error) t = 'ERROR ' + v.message;
    else try { t = typeof v === 'string' ? v : JSON.stringify(v); } catch (e) { t = String(v); }
    /* Anything that looks like a token stays out of the log. */
    return String(t).replace(/[A-Za-z0-9_\-.]{60,}/g, function (x) { return '<' + x.length + ' characters hidden>'; });
  }
  var queue = Promise.resolve();
  function out(v) {
    var line = '[' + id + ' ' + ((Date.now() - born) / 1000).toFixed(1) + '] ' + show(v);
    queue = queue.then(function () { return local('/out', line); }).catch(function () {});
  }
  function names(o) {
    var k = [];
    for (var n in o) k.push(n);
    return k.concat(Object.getOwnPropertyNames(o || {})).filter(function (n, i, l) { return l.indexOf(n) === i; }).sort();
  }
  function nativeModules() {
    if (B.NM) return B.NM;
    var c = g.base_dll && g.base_dll.c;
    if (c) for (var k in c) { var x = c[k] && c[k].exports; try { if (x && x.NativeModules && x.NativeModules.VshNMPsnAccountModule) return (B.NM = x.NativeModules); } catch (e) {} }
    return g.nativeModuleProxy || null;
  }

  function run(steps, vars) {
    function look(p) { p = p.split('.'); var o = p[0] in vars ? vars : g; for (var i = 0; i < p.length; i++) { if (o == null) return undefined; o = o[p[i]]; } return o; }
    function value(x) {
      if (!x || typeof x !== 'object') return Promise.resolve(x);
      if (Array.isArray(x)) return Promise.all(x.map(value));
      if (typeof x.$ === 'string') return Promise.resolve(look(x.$));
      if (x.keys) return value(x.keys).then(function (o) { return names(o).join(' '); });
      if (x.call) return value(x.args || []).then(function (a) {
        var f = look(x.call), i = x.call.lastIndexOf('.');
        if (typeof f !== 'function') throw new Error('not a function: ' + x.call);
        return f.apply(i < 0 ? undefined : look(x.call.slice(0, i)), a);
      });
      var n = Object.keys(x);
      return Promise.all(n.map(function (k) { return value(x[k]); })).then(function (v) { var o = {}; n.forEach(function (k, i) { o[k] = v[i]; }); return o; });
    }
    return steps.reduce(function (before, s) {
      return before.then(function () {
        if (s.keep) return;
        if (s.only && s.only !== id) return;
        if (s.wait) return new Promise(function (ok) { setTimeout(ok, s.wait); });
        return value('set' in s ? s.to : s.out).then(function (v) { if ('set' in s) vars[s.set] = v; else out((s.as ? s.as + ': ' : '') + show(v)); });
      }).catch(function (e) { out((s.as || s.set || 'step') + ' failed: ' + show(e)); });
    }, Promise.resolve());
  }
  function poll() {
    local('/cmd').then(function (r) { return r.ok ? r.text() : null; }).then(function (src) {
      var waiting = first;
      first = false;
      if (src != null && src !== last) {
        last = src;
        var steps;
        try { steps = JSON.parse(src); } catch (e) { out(e); }
        if (waiting && steps && !(steps[0] && steps[0].keep)) { steps = null; out('steps from before this start skipped'); }
        if (steps) run(steps, { NM: nativeModules(), B: B }).then(function () { out('done'); });
      }
      setTimeout(poll, 1000);
    }, function () { setTimeout(poll, 5000); });
  }

  function report() { if (!nativeModules()) out('native modules not found'); }
  /* Records calls and passes them on unchanged. A line equal to the last one of that call is skipped. */
  var seen = {};
  function note(key, line) { if (B.trace && key.indexOf('GetCurrentPlayInfo') < 0 && seen[key] !== line) { seen[key] = line; out(line.slice(0, 1500)); } }
  function watch(name) {
    var m = nativeModules() && nativeModules()[name], done = [], failed = [];
    if (!m) return out('watch ' + name + ': missing');
    names(m).forEach(function (k) {
      var real = m[k];
      if (typeof real !== 'function' || k === 'getConstants') return;
      if (m === nativeModules().VshNMMediaModule && k === 'GetCurrentPlayInfo') realInfo = function () { return real.call(m, {}); };
      if (m === nativeModules().VshNMMediaModule && k === 'PlayerCommand') realCommand = function (a) { return real.call(m, a); };
      if (m === nativeModules().VshNMMediaModule && k === 'SetMediaVolume') realVolume = function (a) { return real.call(m, a); };
      function wrapped() {
        var key = name.replace('VshNM', '') + '.' + k, args = [].slice.call(arguments), r;
        try { note(key + '>', 'CALL ' + key + ' ' + args.map(function (a) { return typeof a === 'function' ? 'function' : show(a); }).join(', ')); } catch (e) {}
        /* An argument too many and the console never answers. */
        function original(a) { return a === undefined ? real.apply(m, args) : real.call(m, a); }
        var media = m === nativeModules().VshNMMediaModule, ours = media && browse[k] && browse[k](args[0] || {}, original);
        if (k === 'PlayMediaUri' && !ours) yieldTo('a real song was started');
        r = ours || (player && over[k] && media ? Promise.resolve(over[k](args[0] || {}, original)) : real.apply(this, arguments));
        if (r && typeof r.then === 'function') r.then(function (v) { note(key + '<', 'RESULT ' + key + ' ' + show(v)); }, function (e) { note(key + '<', 'REJECTED ' + key + ' ' + show(e)); });
        return r;
      }
      try { m[k] = wrapped; } catch (e) {}
      (m[k] === wrapped ? done : failed).push(k);
    });
    out('watch ' + name + ': ' + done.length + ' calls' + (failed.length ? ', not possible: ' + failed.join(' ') : ''));
  }
  /* ---- the player the card sees: a view of the core's state ---- */
  var context = {};  /* the playlist last chosen in the menu */
  var player = null, yielded = false, realInfo = null, realVolume = null, realCommand = null, lastReal = 0, emitReal = null, EVENT = 'onMediaEventVshNMMediaModule', SRC = 900, volume = 15;
  /* The service type under which the card hears about the core's own sound (console/native_sink.cpp). */
  var OURS = 10, sound = 0, keep = null;  /* our newest source, and the volume it still has to get */
  /* The slider's ends are 5 and 25. A volume an addon asks for is set here, and what the player has is reported. */
  var wished = null, wishedAt = 0, louder = false;
  function wish(a) {
    if (!a || typeof a.volumeRequest !== 'number') return;
    if (wished !== null && a.volumeRequest > wished && a.volume !== null) {
      volume = keep = Math.round(5 + a.volume / 5);
      wishedAt = Date.now();
      louder = false;
      if (player) { player.volume = volume; tell(22, 'VOLUME_CHANGE', { muted: 0, volumeLevel: volume }); }
      /* Refused without sound: `keep` gives it to the next one. */
      if (realVolume) try { Promise.resolve(realVolume({ volumeLevel: volume, mediaSrcType: 512 })).catch(function () {}); } catch (e) {}
    }
    /* A card that was just opened: the core knows the volume from the one before. */
    if (wished === null && !sound && a.volume !== null) volume = 5 + a.volume / 5;
    wished = a.volumeRequest;
  }
  setInterval(function () {
    if (!louder || key === null || keep !== null || Date.now() - wishedAt < 1600) return;
    louder = false;
    core('PUT', '/v1/audio/volume', { value: Math.max(0, Math.min(100, Math.round((volume - 5) * 5))) }).catch(function () {});
  }, 300);
  function now() { return player.moving ? Math.min(player.at + Date.now() - player.since, player.duration || Infinity) : player.at; }
  function info() {
    var s = player.song, can = player.can;
    function cap(on) { return on ? 2 : 0; }
    /* Without a source address the card shows no song at all. */
    return { result: 0, srcId: SRC, serviceType: player.service, contextUri: context.addon === player.addon ? context.uri : player.uri, srcUri: player.uri, mediaName: s.title, artistName: s.artists.join(', '), albumName: s.album || '',
      coverArtUri: s.artUrl || '', mediaId: player.uri, progressMs: Math.round(now()), durationMs: player.duration, volumeLevel: player.volume, muted: 0, isPlaying: player.playing ? 1 : 0,
      shuffleMode: player.shuffle, repeatMode: player.repeat, playbackSource: 2, offset: player.index, total: player.total, foregroundMusicAppServiceType: -3000,
      capabilities: { autoPlayCapability: 0, loopModeCapability: cap(can.repeat), durationCapability: 2, seekCapability: cap(can.transport), playbackRateCapability: 0, getStartDateCapability: 0, isLiveStreamingCapability: 0,
        shuffleCapability: cap(can.shuffle), nextCapability: cap(can.transport), previousCapability: cap(can.transport) },
      additionalAttribute1: 0, additionalAttribute2: 0 };
  }
  function tell(id, name, more) {
    var d = { result: 0, srcId: SRC, serviceType: player ? player.service : 1, playbackSource: 2 };
    for (var k in more) d[k] = more[k];
    if (emitReal) emitReal(EVENT, { eventId: id, eventName: 'SCE_MEDIAFW_EVENT_' + name, data: d });
  }
  function tellTime() { tell(15, 'TIME_UPDATE', { progressMs: info().progressMs }); }
  function display(state) {
    var n = state.nowPlaying, old = player, can = {};
    wish(state.audio);
    var on = n && (n.state === 'playing' || n.state === 'buffering');
    var active = n && n.title && n.state !== 'stopped' && state.activeAddon;
    /* A real song was started: stay away until the addon has stopped playing and starts again. */
    if (yielded === 'wait' && !(active && on)) yielded = 'ready';
    if (yielded === 'ready' && active && on) yielded = false;
    if (!active || yielded) {
      if (old && !yielded) { old.at = now(); old.playing = old.moving = false; tell(17, 'PAUSE'); }
      player = null;
      nextChanged();
      return;
    }
    state.activeAddon.capabilities.forEach(function (c) { can[c] = true; });
    var addon = state.activeAddon.id;
    player = { song: n, can: can, addon: addon, name: state.activeAddon.cardProviderName || state.activeAddon.name, icon: state.activeAddon.hasIcon ? 'http://127.0.0.1:38600/icons/' + addon + '.png' : undefined, service: SERVICES.spotify, uri: uriOf('track', addon, n.itemId || n.title), at: n.positionMs, since: Date.now(), playing: on, moving: n.state === 'playing', duration: n.durationMs || 0, index: Math.max(0, state.queue.currentIndex), total: state.queue.total,
      shuffle: n.shuffle ? 1 : 0, repeat: { one: 1, all: 2 }[n.repeat] || 0, volume: volume };
    songs[player.uri] = { title: n.title, artists: n.artists, artUrl: n.artUrl, durationMs: n.durationMs };
    function song(p) { return JSON.stringify([p.song.itemId, p.song.title, p.song.artists, p.song.album, p.song.artUrl, p.duration]); }
    if (!old || song(old) !== song(player)) {
      var i = info();
      i.errorState = 0;
      tell(14, 'DURATION_CHANGE', { durationMs: i.durationMs });
      tell(23, 'MEDIA_ID_CHANGE', i);
    }
    if (!old || old.playing !== player.playing) tell(player.playing ? 16 : 17, player.playing ? 'PLAY' : 'PAUSE');
    if (old && old.shuffle !== player.shuffle) tell(24, 'SHUFFLE_CHANGE', { shuffleMode: player.shuffle });
    if (old && old.repeat !== player.repeat) tell(25, 'LOOP_CHANGE', { repeatMode: player.repeat });
    tellTime();
    nextChanged(!old || song(old) !== song(player));
  }
  /* The addon did pause. When it already plays again, that pause was never seen in the state: do not wait for it. */
  var pauseId = null, answered = {};
  function paused() { setTimeout(function () { if (yielded === 'wait') { yielded = 'ready'; refresh().catch(function () {}); } }, 1000); }
  function yieldTo(why) {
    if (!player) return;
    out('stepping aside: ' + why);
    if (player.playing) press({ type: 'pause' }).then(function (r) { if (r) { pauseId = r.id; if (answered[pauseId]) paused(); } });
    yielded = player.playing ? 'wait' : 'ready';
    player = null;
    nextChanged();
  }
  setInterval(function () { if (player && player.playing) tellTime(); }, 500);

  /* ---- connection to the core ---- */
  var key = null, since = 0, presses = Promise.resolve();
  function core(method, path, body, ms) {
    var init = { method: method, headers: { Authorization: 'Bearer ' + key } };
    if (body) { init.body = JSON.stringify(body); init.headers['Content-Type'] = 'application/json'; }
    return within(realFetch.call(g, 'http://127.0.0.1:38600' + path, init), ms || 5000).then(function (r) {
      return r.text().then(function (t) {
        var v = t ? JSON.parse(t) : null;
        if (!r.ok) throw new Error(r.status + ' ' + (v && v.error ? v.error.code : ''));
        return v;
      });
    });
  }
  /* In order, so that fast presses do not overtake each other. */
  function press(c) { return presses = presses.then(function () { return core('POST', '/v1/commands', c); }).catch(function (e) { out('command ' + c.type + ' failed: ' + show(e)); }); }
  function refresh(restart) { return core('GET', '/v1/state').then(function (s) { if (restart) since = s.seq; display(s); }); }
  function follow() {
    return core('GET', '/v1/events/poll?since=' + since + '&timeoutMs=20000', null, 30000).then(function (r) {
      since = r.lastSeq;
      r.events.forEach(function (e) { if (e.type === 'commandResult' && !e.ok) { out('the addon could not do it: ' + e.message); refused[e.id] = e.message; if (asked[e.id]) toast(e.message); }
        if (e.type === 'commandResult' && e.ok) { answered[e.id] = 1; if (e.id === pauseId) paused(); } });
      return r.reset || r.events.some(function (e) { return e.type !== 'commandResult'; }) ? refresh(r.reset) : null;
    }).then(follow);
  }
  function connect() {
    if (!realInfo) return out('no player module, so nothing to show the core in');
    wished = null;
    /* What the real player had before us is not a new song. */
    realInfo().then(function (r) {
      if (!r) return;
      if (r.srcId > lastReal) lastReal = r.srcId;
      /* A card opened while our sound plays starts with its real volume. */
      /* One that does not play yet names the lowest level. */
      if (r.serviceType === OURS && r.isPlaying && typeof r.volumeLevel === 'number') { sound = r.srcId; volume = r.volumeLevel; louder = true; }
    }, function () {})
      .then(function () { return local('/core'); }).then(function (r) { return r.ok ? r.text() : Promise.reject(null); })
      .then(function (k) { key = k; return findSlots(); }).then(function () { return refresh(true); })
      .then(function () { out('core connected'); return follow(); })
      .catch(function (e) {
        /* null: the core is not running, which is nothing to report. */
        if (e) out('core: ' + show(e));
        if (player) display({ nowPlaying: null });
        setTimeout(connect, 2000);
      });
  }

  /* ---- addons in the menu's own music service screens ----
   * The menu asks Sony's servers which services are linked and what they offer. Those requests are answered here with
   * the playlists of an addon. Nothing of this reaches Sony or the service. The menu knows a fixed set of services, so
   * every addon gets its own entry in the list of sources (dress), and all of them use the screens of one service.
   * The request handling, the PSN stand-in and the page hook are adapted from ps5-spotify-card js/spcard.js (MIT). */
  var SERVICES = { spotify: 1 }, slots = {}, sources = [], picked = null, songs = {}, NO_PSN = 'music-bridge-no-psn', psnError = null;
  function uriOf(kind, addonId, itemId) {
    var t = encodeURIComponent(addonId) + ' ' + encodeURIComponent(itemId), h = '';
    for (var i = 0; i < t.length; i++) h += ('0' + t.charCodeAt(i).toString(16)).slice(-2);
    return 'spotify:' + kind + ':' + h;
  }
  /* {slot, kind, addon, id}, or null for an address that is not ours. */
  function parse(uri) {
    var m = /^(spotify):(playlist|track):((?:[0-9a-f]{2})+)$/.exec(String(uri || '').split('#')[0]), t = '';
    if (!m) return null;
    for (var i = 0; i < m[3].length; i += 2) t += String.fromCharCode(parseInt(m[3].substr(i, 2), 16));
    t = t.split(' ');
    try { return t.length === 2 ? { slot: m[1], kind: m[2], addon: decodeURIComponent(t[0]), id: decodeURIComponent(t[1]) } : null; } catch (e) { return null; }
  }
  function addonPath(id) { return '/v1/addons/' + encodeURIComponent(id); }
  function everything(path, from, got) {
    return core('GET', path + '?limit=200&offset=' + (from || 0)).then(function (p) {
      got = (got || []).concat(p.items);
      return p.items.length && got.length < Math.min(p.total, 1000) ? everything(path, got.length, got) : got;
    });
  }
  function items(addonId, listId, again) {
    return everything(addonPath(addonId) + '/playlists/' + encodeURIComponent(listId) + '/items').catch(function (e) {
      if (again > 20 || !/not_loaded/.test(e.message)) throw e;
      return (again ? Promise.resolve() : core('POST', '/v1/commands', { type: 'loadPlaylist', playlistId: listId, addonId: addonId }))
        .then(function () { return new Promise(function (ok) { setTimeout(ok, 200); }); }).then(function () { return items(addonId, listId, (again || 0) + 1); });
    });
  }
  /* The menu can ask before we have found the core. */
  function connected(n) { return key !== null || !n ? Promise.resolve() : new Promise(function (ok) { setTimeout(ok, 100); }).then(function () { return connected(n - 1); }); }
  function findSlots() {
    return connected(30).then(function () { return core('GET', '/v1/addons'); }).then(function (r) {
      var all = r.addons.filter(function (x) { return x.reachable && x.enabled !== false && x.capabilities.indexOf('playlists.read') >= 0; }).sort(function (a, b) { return a.id < b.id ? -1 : 1; });
      return Promise.all(all.map(function (x) {
        return core('GET', addonPath(x.id) + '/playlists?limit=1').then(function (p) { return { id: x.id, name: x.name, queue: x.capabilities.indexOf('queue.write') >= 0, artUrl: x.hasIcon ? 'http://127.0.0.1:38600/icons/' + x.id + '.png' : p.items[0] && p.items[0].artUrl }; });
      }));
    }).then(function (all) {
      if (JSON.stringify(all) !== JSON.stringify(sources)) sources = all;
      return pick(picked);
    }).catch(function (e) { out('services: ' + show(e)); sources = []; return slots = {}; });
  }
  /* The addon behind the service screens: the one whose entry was chosen last. */
  function pick(id) {
    picked = id;
    return slots = { spotify: sources.filter(function (x) { return x.id === id; })[0] || sources[0] };
  }
  function card(slot, uri, context, type, name, o) {
    var offer = { partnerName: slot, contextUri: context, explicit: false, inLibrary: false, isPlayable: true, partnerDeepLink: uri };
    var c = { id: uri.split(':').pop(), name: name, cardType: type, metadata: { artists: o.artists || [], partnerOffers: [offer] } };
    if (type === 'track') offer.trackUri = uri;
    if (o.artUrl) c.metadata.imagePrimary = { url: o.artUrl };
    if (o.durationMs) c.metadata.runLength = o.durationMs;
    if (o.description) c.metadata.descriptionShort = o.description;
    if (o.itemCount != null) c.total = c.songCount = o.itemCount;
    return c;
  }
  function songCard(slot, addonId, s, context) {
    var uri = uriOf('track', addonId, s.id);
    songs[uri] = s;
    return card(slot, uri, context || uri, 'track', s.title, s);
  }
  function listCard(slot, addonId, l) {
    var uri = uriOf('playlist', addonId, l.id);
    return card(slot, uri, uri, l.id === 'liked' ? 'liked_songs_collection' : 'playlist', l.name, l);
  }
  function shelf(slot, addon, offset, limit) {
    return everything(addonPath(addon.id) + '/playlists').then(function (all) {
      return { id: 'playlists', name: addon.name, partnerName: slot, total: all.length, cards: all.slice(offset, offset + limit).map(function (l) { return listCard(slot, addon.id, l); }) };
    });
  }
  function detail(uri, offset, limit) {
    var u = parse(uri);
    if (!u) return Promise.resolve({ status: 404, body: {} });
    if (u.kind === 'track') {
      var s = songs[uri], c = s ? card(u.slot, uri, uri, 'track', s.title, s) : { id: uri.split(':').pop(), cardType: 'track' };
      c.partnerName = u.slot;
      return Promise.resolve({ status: 200, body: c });
    }
    return Promise.all([everything(addonPath(u.addon) + '/playlists'), items(u.addon, u.id)]).then(function (r) {
      var l = r[0].filter(function (x) { return x.id === u.id; })[0] || { id: u.id, name: '' }, c = listCard(u.slot, u.addon, l);
      c.partnerName = u.slot;
      c.total = c.songCount = r[1].length;
      c.strands = [{ id: 'tracks', name: l.name, partnerName: u.slot, total: r[1].length, cards: r[1].slice(offset, offset + limit).map(function (s) { return songCard(u.slot, u.addon, s, uri); }) }];
      return { status: 200, body: c };
    });
  }
  function query(url) {
    var o = {};
    (url.split('?')[1] || '').split('#')[0].split('&').forEach(function (p) {
      var i = p.indexOf('=');
      if (p) o[decodeURIComponent(i < 0 ? p : p.slice(0, i))] = i < 0 ? '' : decodeURIComponent(p.slice(i + 1).replace(/\+/g, ' '));
    });
    return o;
  }
  /* null: not a question about music services. Otherwise a promise of {status, body}. */
  function answer(url, method) {
    var m = /^https:\/\/[^\/?#]+\.playstation\.net(\/api\/[^?#]*)/.exec(url), p = m && m[1], q = m && query(url), n;
    function reply(status, body) { return Promise.resolve({ status: status, body: body }); }
    if (!m) return null;
    if ((n = /\/connectAccount\/v\d+\/users\/[^\/]+\/partners\/(spotify|apple)\/(link|token)$/.exec(p))) return findSlots().then(function (s) {
      if (method !== 'GET' || !s[n[1]]) return { status: method === 'GET' ? 404 : 403, body: { error: { code: 1064968, message: 'Not linked' } } };
      return { status: 200, body: n[2] === 'token' ? { accessToken: 'music-bridge' } : { accountId: 'me', partnerAccountId: s[n[1]].id, partnerId: n[1] } };
    });
    if (/\/connectAccount\/v\d+\/countryConfig\/[A-Za-z]{2}$/.test(p) && method === 'GET') return reply(200, { partners: ['spotify', 'apple', 'twitch', 'youtube'] });
    if (p.indexOf('/api/music/v2/mc/') !== 0) return null;
    if (/\/mc\/me\/partner\/profile$/.test(p) && method === 'GET') return findSlots().then(function (s) {
      return { status: 200, body: { apple: { partner: 'apple', linked: !!s.apple, explicitSettings: false }, spotify: { partner: 'spotify', linked: !!s.spotify, explicitSettings: false } } };
    });
    var slot = q.partner || q.partnerName || q.partnerId, offset = +q.offset || 0, limit = +q.limit || 25;
    if (/\/mc\/cards\//.test(p) && parse(q.uri)) return detail(q.uri, offset, limit);
    if (!SERVICES[slot]) return reply(404, {});
    return findSlots().then(function (s) {
      var addon = s[slot];
      if (!addon) return { status: 404, body: {} };
      if (/\/mc\/homeCard$/.test(p)) return shelf(slot, addon, 0, 50).then(function (x) { return { status: 200, body: { partnerName: slot, strands: [x] } }; });
      if (/\/mc\/strands\//.test(p)) return shelf(slot, addon, offset, limit).then(function (x) { return { status: 200, body: x }; });
      if (/\/mc\/library$/.test(p) && method === 'GET') { var o = {}; (q.ids || '').split(',').forEach(function (i) { if (i) o[i] = false; }); return { status: 200, body: o }; }
      return { status: 404, body: {} };
    });
  }
  function response(status, body, url) {
    var text = JSON.stringify(body);
    function json(k) { return String(k).toLowerCase() === 'content-type'; }
    return { ok: status >= 200 && status < 300, status: status, statusText: '', url: url, type: 'default', redirected: false, bodyUsed: false,
      headers: { get: function (k) { return json(k) ? 'application/json' : null; }, has: json, forEach: function (f) { f('application/json', 'content-type'); }, map: { 'content-type': 'application/json' } },
      json: function () { return Promise.resolve(JSON.parse(text)); }, text: function () { return Promise.resolve(text); }, clone: function () { return response(status, body, url); } };
  }
  function standIn(h) { var v = h && (typeof h.get === 'function' ? h.get('Authorization') : h.Authorization || h.authorization); return typeof v === 'string' && v.indexOf(NO_PSN) >= 0; }
  g.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : input && (input.url || input.href) || String(input), method = String(init && init.method || input && input.method || 'GET').toUpperCase(), a;
    try { a = answer(url, method); } catch (e) { a = Promise.reject(e); }
    if (a) {
      var what = method + ' ' + url.replace(/^https:\/\/[^\/]+/, '').replace(/users\/[^\/]+/, 'users/*').slice(0, 300);
      return a.then(function (r) { if (B.trace) out('ANSWER ' + what + ' -> ' + r.status); return response(r.status, r.body, url); }, function (e) { out('ANSWER ' + what + ' failed: ' + show(e)); return response(502, {}, url); });
    }
    /* The stand-in for a PSN login never leaves the console. */
    if (standIn(init && init.headers) || standIn(input && input.headers)) return Promise.reject(psnError || new Error('not signed in'));
    return realFetch.apply(this === undefined ? g : this, arguments);
  };

  /* Without PSN the card gives up before it asks anything. */
  function wrapToken(owner, name) {
    var real = owner && owner[name];
    if (typeof real !== 'function') return false;
    function wrapped() {
      return Promise.resolve(real.apply(this, arguments)).then(function (r) { return r && r.accessToken ? r : { accessToken: NO_PSN }; }, function (e) { psnError = e; return { accessToken: NO_PSN }; });
    }
    try { owner[name] = wrapped; } catch (e) {}
    return owner[name] === wrapped;
  }
  /* The menu asks the console's list of apps whether the service's app is there, and offers a download if not.
   * The values are what the console answers for an installed game (13.60). */
  function haveApp() {
    var db = nativeModules() && nativeModules().VshNMDatabaseModule, real = db && db.GetItemById;
    if (typeof real !== 'function') return false;
    db.GetItemById = function (ctx, title, x, what) {
      var r = real.apply(this, arguments);
      if (title !== 'CUSA01780' || !what || what.func !== 'getAppInstallStatus') return r;
      return Promise.resolve(r).then(function (v) { return sources.length ? Object.assign({}, v, { item: Object.assign({}, v && v.item, { installstatus: 0, installSubStatus: 1, notInstallSubStatus: 0 }) }) : v; });
    };
    return true;
  }
  /* The menu's list of sources with an entry for every addon, first in the list. The other services stay only when
   * their app is there. The Spotify one is what ours stand on. */
  var lastList = {};
  /* An entry is plain data, or an object that reads everything from its _serviceData. */
  function entry(base, a) {
    var ours = { name: a.name, installed: true, linked: 'linked', ready: true, compatible: true, bridgeAddon: a.id };
    if (!base._serviceData) return Object.assign({}, base, ours);
    var e = Object.assign(Object.create(Object.getPrototypeOf(base)), base);
    e._serviceData = Object.assign({}, base._serviceData, ours);
    e.bridgeAddon = a.id;
    return e;
  }
  function withOurs(list) {
    if (!sources.length || !Array.isArray(list)) return list;
    if (lastList.from === list && lastList.sources === sources) return lastList.to;
    var base = list.filter(function (x) { return x && x.serviceName === 'spotify' && x.type !== 'playlist'; })[0];
    if (!base || base.bridgeAddon) return list;
    lastList = { from: list, sources: sources, to: sources.map(function (a) { return entry(base, a); }).concat(list.filter(function (x) { return x !== base && x.installed !== false; })) };
    return lastList.to;
  }
  /* The menu's own class behind every list of sources. */
  function ownServices(x) {
    var p = x && x.MusicServices && x.MusicServices.prototype, real = p && p.getServiceItems, told = false;
    if (typeof real !== 'function' || real.__bridge) return;
    p.getServiceItems = function () {
      var l = real.apply(this, arguments), to = withOurs(l);
      if (!told && to !== l) { told = true; out('list of sources: ' + to.length + ' entries'); }
      return to;
    };
    p.getServiceItems.__bridge = true;
    out('list of sources found');
  }
  function choose(id) { pick(id); out('source chosen: ' + id); }
  /* Where the menu names the service of the song that plays, it gets the addon's name and picture instead. */
  var ICON = '3rd_party_spotify';
  function rename(p) {
    if (!player) return p;
    var name = player.name, art = player.icon || (sources.filter(function (x) { return x.id === player.addon; })[0] || {}).artUrl, id = function (x) { return x && x.props && x.props.id; };
    if (p.secondaryMessage === 'msgid_now_playing_spotify') return Object.assign({}, p, { secondaryMessage: name });
    /* The opened card in the quick menu: a line of text around a translated message. The console translates it by
     * itself, so the sentence is not known here. */
    if ('numberOfLines' in p && id(p.children) === 'msgid_now_playing_spotify') return Object.assign({}, p, { children: name });
    if (p.titleLeftIcon === ICON && id(p.title) === 'msgid_spotify') return Object.assign({}, p, { title: name, titleLeftIcon: undefined });
    if (p.type === 'identifier' && p.iconId === ICON && 'iconUri' in p && art) return Object.assign({}, p, { iconId: undefined, iconUri: art });
    return p;
  }
  /* Changes what the menu is about to draw: the list of sources, and what choosing one of ours does. */
  function dress(p) {
    var id = p && p.testID, m;
    if (typeof id !== 'string' || !sources.length || !/^services|-service-tile-/.test(id)) return p;
    if (id === 'services') { m = withOurs(p.listModelData); return m === p.listModelData ? p : Object.assign({}, p, { listModelData: m }); }
    if (p.bridgeAddon && typeof p.onPress === 'function') {
      var press = p.onPress;
      m = { onPress: function () { choose(p.bridgeAddon); return press.apply(this, arguments); } };
      if ('selected' in p) m.selected = p.selected && !!slots.spotify && slots.spotify.id === p.bridgeAddon;
      return Object.assign({}, p, m);
    }
    if ((m = /^(?:services-list|.*-service-service)-tile-(\d+)-thumbnail$/.exec(id)) && p.useIcon && p.source === '3rd_party_spotify' && sources[m[1]] && sources[m[1]].artUrl) return Object.assign({}, p, { useIcon: false, image_url: sources[m[1]].artUrl, source: undefined });
    return p;
  }
  B.dress = dress;
  B.rename = rename;
  function dressAll() {
    var n = 0;
    function wrap(o, f) {
      var real = o[f];
      if (typeof real !== 'function' || real.__bridge) return;
      function made() {
        var a = arguments;
        if (a[1] && a.length === 3 && !a[1].children && 'numberOfLines' in a[1]) try { var line = rename(Object.assign({}, a[1], { children: a[2] })); if (line.children !== a[2]) { a = [].slice.call(a); a[2] = line.children; } } catch (e) { out(e); }
        if (a[1]) try { var p = rename(a[1].testID ? dress(a[1]) : a[1]); if (p !== a[1]) { a = [].slice.call(a); a[1] = p; } } catch (e) { out(e); }
        return real.apply(this, a);
      }
      made.__bridge = true;
      try { o[f] = made; } catch (e) {}
      if (o[f] === made) n++;
    }
    [g.base_dll && g.base_dll.c, B.req && B.req.c].forEach(function (cache) { for (var k in cache) {
      var x = cache[k] && cache[k].exports;
      try { if (!x || x === g || x.NativeModules) continue; if (x.createElement && x.useMemo) wrap(x, 'createElement'); if (x.jsx && x.jsxs) { wrap(x, 'jsx'); wrap(x, 'jsxs'); } } catch (e) {}
    } });
    return n;
  }
  /* Webpack sets `require.m` while it starts. Catching that is how we reach the card's own modules. */
  function catchRequire(done) {
    Object.defineProperty(Function.prototype, 'm', { configurable: true, set: function (mods) {
      Object.defineProperty(this, 'm', { value: mods, writable: true, enumerable: true, configurable: true });
      if (mods && typeof mods === 'object') B.req = this;
    } });
    Promise.resolve().then(function () { delete Function.prototype.m; done(); });
  }
  /* Sony's music page only says "You're not signed in" without PSN, unless a USB drive is connected. This page alone
   * is told that PSN is signed in. It is recognised by the styles it creates, because its number differs per firmware. */
  function watchPages() {
    var m = B.req && B.req.m, c = B.req && B.req.c, React = null, styles = null, loading = [];
    if (!m || !c) return false;
    [g.base_dll && g.base_dll.c, c].forEach(function (cache) { for (var k in cache) {
      var x = cache[k] && cache[k].exports;
      try {
        if (!React && x && typeof x.createElement === 'function' && typeof x.useMemo === 'function' && !x.NativeModules) React = x;
        if (!styles && x && x.NativeModules && x.StyleSheet && typeof x.StyleSheet.create === 'function') styles = x.StyleSheet;
      } catch (e) {}
    } });
    for (var i in c) try { ownServices(c[i] && c[i].exports); } catch (e) {}
    if (!React || !styles) return false;
    B.React = React;
    for (i in c) nextModule(c[i] && c[i].exports);
    var create = styles.create;
    styles.create = function (o) {
      if (o && o.fcMusic && o.connectionStatus && loading.length) loading[loading.length - 1].music = true;
      return create.apply(this, arguments);
    };
    Object.keys(m).forEach(function (k) {
      var make = m[k];
      if (c[k] || typeof make !== 'function') return;
      m[k] = function (module) {
        var me = { music: false }, r;
        loading.push(me);
        try { r = make.apply(this, arguments); } finally { loading.pop(); }
        if (me.music) try {
          var Page = module.exports.default;
          module.exports.default = function (props) {
            var s = props && props.connectionStatus;
            if (s && s.signedIn === 'no' && s.connected !== 'no') props = Object.assign({}, props, { connectionStatus: Object.assign({}, s, { signedIn: 'yes' }) });
            return React.createElement(Page, props);
          };
          out('music page found: module ' + k);
        } catch (e) { out('music page: ' + show(e)); }
        try { ownServices(module.exports); } catch (e) { out(e); }
        nextModule(module.exports);
        if (B.onModule) try { B.onModule(k, module, me.music); } catch (e) {}
        return r;
      };
    });
    return true;
  }
  catchRequire(function () {
    var token = false, c = B.req && B.req.c, nm = nativeModules(), k, x, page = false;
    for (k in c) { x = c[k] && c[k].exports; try { if (x && x.Account && typeof x.Account.getAccessToken === 'function' && typeof x.Account.isSignedIn === 'function') token = wrapToken(x.Account, 'getAccessToken') || token; } catch (e) {} }
    try { page = watchPages(); } catch (e) { out(e); }
    if (!token && nm && nm.VshNMPsnAccountModule) token = wrapToken(nm.VshNMPsnAccountModule, 'GetAccessToken');
    out('services: token ' + (token ? 'ok' : 'MISSING') + ', pages ' + (page ? 'ok' : 'MISSING') + ', element makers ' + dressAll() + ', apps ' + (haveApp() ? 'ok' : 'MISSING'));
    if (B.onReady) try { B.onReady(); } catch (e) { out(e); }
  });

  /* ---- the next songs below the player, and "Add to queue" ----
   * Adapted from ps5-spotify-card js/spcard.js (MIT). Sony's player screen lists the playlist from its start. Here it
   * gets what the core has as the queue after the current song. The menu shows the playlist beside its shelves from the
   * same list, so ours is kept apart and only handed to the player screen: swapping the shared one makes rows slide.
   * `view`: the open player screen. `leaving`: one that is fading out. `own`: its rows. */
  var MARK = '#quint=next:', SHOWN = 15, own = null, view = null, leaving = null, waiting = false, drawing = false, draws = 0, loads = 0, openTimer = null, nextTimer = null, asked = {}, refused = {};
  function toast(text) { local('/toast', String(text).slice(0, 250)).catch(function () {}); }
  function mine(v) { var x = v.props && v.props.global, t = x && x.serviceType; return !!own && (t === undefined || t === SERVICES.spotify); }
  function redraw() { try { if (view) view.forceUpdate(); } catch (e) { out('player screen: ' + show(e)); } }
  function toTop() { try { if (view) view.focusPlayer(); } catch (e) { out('player screen: ' + show(e)); } }
  function findExport(name) {
    var c = B.req && B.req.c;
    for (var k in c) { var x = c[k] && c[k].exports; try { if (x && Object.prototype.hasOwnProperty.call(x, name) && typeof x[name] === 'function') return x[name]; } catch (e) {} }
    return null;
  }
  /* With repeat the songs before the current one come again after the last. */
  function comingUp() {
    if (!player || !player.can['queue.read'] || !player.total) return Promise.resolve([]);
    var at = player.index, total = player.total, again = player.repeat !== 0 && total < 1000;
    return core('GET', '/v1/queue?offset=' + (at + 1) + '&limit=' + SHOWN).then(function (r) {
      var more = Math.min(SHOWN - r.items.length, at);
      return again && more > 0 ? core('GET', '/v1/queue?limit=' + more).then(function (f) { return r.items.concat(f.items); }) : r.items;
    });
  }
  /* The rows as Sony's own code makes them from a list, or null. */
  function loadNext() {
    return comingUp().then(function (l) {
      var toModel = l.length && player && findExport('getStrandCardsModel');
      if (!toModel) return null;
      var uri = info().contextUri, c = card('spotify', uri, uri, 'playlist', 'Next up', { itemCount: l.length }), addon = player.addon;
      c.partnerName = 'spotify';
      c.strands = [{ id: 'tracks', name: 'Next up', partnerName: 'spotify', total: l.length, cards: l.map(function (s, n) { return songCard('spotify', addon, s, uri + MARK + n + ':' + uriOf('track', addon, s.id)); }) }];
      var m = toModel(c, 'playlist', '');
      return m && Array.isArray(m.tracks) && m.tracks.length ? { uri: uri, tracks: m.tracks } : null;
    });
  }
  /* Rows that are the ones from below, unchanged, are taken for "first row deleted". Sony animates that, with the wrong
   * song at the top meanwhile. A new number in every row avoids it. */
  function showNext(a) {
    draws++;
    own = { rows: a.tracks.map(function (x, n) { return Object.assign({}, x, { context: a.uri + MARK + draws + '-' + n + ':' + x.uri }); }) };
    waiting = false;
    redraw();
  }
  /* The core's state has changed. An addon sends its song and its queue one after the other. */
  function nextChanged(song) {
    if (openTimer) { if (song) loadSoon(150); return; }
    if (!view) { if (song && !leaving && !waiting) own = null; return; }
    clearTimeout(nextTimer);
    nextTimer = setTimeout(function () {
      if (!view || waiting) return;
      var n = ++loads;
      loadNext().then(function (a) {
        if (!view || waiting || n !== loads) return;
        /* The list goes away, so the focus leaves it first. */
        if (!a) { if (own) { toTop(); own = null; redraw(); } return; }
        if (!own || own.rows.length !== a.tracks.length || own.rows.some(function (x, i) { return x.uri !== a.tracks[i].uri; })) showNext(a);
      }).catch(function (e) { out('next songs: ' + show(e)); });
    }, 120);
  }
  /* For a player that is opening. After a press in a playlist this waits for the song to change. Nothing is drawn below
   * the player until the list is there. */
  function loadSoon(wait) {
    waiting = true;
    clearTimeout(openTimer);
    openTimer = setTimeout(function () { openTimer = null; loadNow(); }, wait);
  }
  function loadNow() {
    var n = ++loads;
    waiting = true;
    return loadNext().catch(function (e) { out('next songs: ' + show(e)); return null; }).then(function (a) {
      if (n !== loads) return;
      if (a) return showNext(a);
      waiting = false; own = null; redraw();
    });
  }
  function stopNext() { loads++; waiting = false; clearTimeout(openTimer); openTimer = null; clearTimeout(nextTimer); }

  function watchView(v) {
    var st = v.state, list = st && st.getTracklistModel, target = st && st.getTargetContext, more = v.loadNextPage, has = v.hasTrackContentByServiceType, back = v.onHandleBack;
    if (v.__bridge || typeof list !== 'function' || typeof target !== 'function') return;
    v.__bridge = true;
    st.getTracklistModel = function () { var m = list.apply(this, arguments); return mine(v) ? Object.assign({}, m, { tracklistModel: own.rows }) : m; };
    st.getTargetContext = function () { var c = target.apply(this, arguments); return mine(v) ? Object.assign({}, c, { contextName: 'Next up', contextTotal: own.rows.length }) : c; };
    /* Sony draws no list for a single song. Only answered differently while drawing: going back asks the same. */
    if (typeof has === 'function') v.hasTrackContentByServiceType = function () { return has.apply(this, arguments) || (drawing && mine(v)); };
    /* At its end Sony would load more of the playlist, into the shared list. */
    if (typeof more === 'function') v.loadNextPage = function () { return mine(v) ? Promise.resolve() : more.apply(this, arguments); };
    /* It keeps its list while it fades out, but the next press already belongs to a new player. */
    if (typeof back === 'function') v.onHandleBack = function () {
      var r = back.apply(this, arguments);
      if (r !== false && view === v) { stopNext(); view = null; leaving = v; }
      return r;
    };
  }
  /* The player screen. */
  function hookPlayer(proto) {
    var shown = proto && proto.componentDidMount, gone = proto && proto.componentWillUnmount, draw = proto && proto.render;
    if (typeof shown !== 'function' || typeof proto.focusPlayer !== 'function' || typeof draw !== 'function' || shown.__bridge) return;
    proto.render = function () {
      var x = this.props && this.props.global;
      try {
        watchView(this);
        /* Its list only looks at its songs again when this number changes. */
        this.state.refreshTracklist = ((x && x.refreshTracklist) || 0) * 10000 + (mine(this) ? draws : 0);
      } catch (e) { out('player screen: ' + show(e)); }
      drawing = true;
      try { return draw.apply(this, arguments); } finally { drawing = false; }
    };
    proto.componentDidMount = function () {
      var x = this.props && this.props.global, t = x && x.serviceType !== undefined ? x.serviceType : this.state && this.state.serviceType;
      view = this;
      if (leaving && !waiting) own = null;
      leaving = null;
      if (t === SERVICES.spotify && player && !own && !waiting) { loadNow(); redraw(); }
      return shown.apply(this, arguments);
    };
    proto.componentDidMount.__bridge = true;
    proto.componentWillUnmount = function () {
      if (view === this) { stopNext(); view = own = null; }
      if (leaving === this) { leaving = null; if (!view && !openTimer && !waiting) own = null; }
      if (gone) return gone.apply(this, arguments);
    };
    out('player screen found');
  }
  /* The music page, which opens the player. */
  function hookPage(proto) {
    var build = proto && proto.buildTracklistForPlayer, open = proto && proto.showFullPlayerViaContext;
    if (typeof build !== 'function' || typeof open !== 'function' || build.__bridge) return;
    proto.buildTracklistForPlayer = function (what) {
      var r = build.apply(this, arguments);
      /* Opening the player from the mini player waits for this; only that call has a picture. */
      if (view || !player || !what || what.serviceType !== SERVICES.spotify || !('image_url' in what)) return r;
      return Promise.all([r, loadNow()]).then(function (v) { return v[0]; });
    };
    proto.buildTracklistForPlayer.__bridge = true;
    proto.showFullPlayerViaContext = function (where, service) {
      if (service === SERVICES.spotify && !view) { own = null; loadSoon(3000); }
      return open.apply(this, arguments);
    };
    out('next songs: page found');
  }
  /* The song list builds its Options menu here. "Add to queue" goes above Sony's own entry. */
  function hookList(List) {
    var proto = List && List.prototype, real = proto && proto.createContextMenuItems, draw = proto && proto.render;
    if (typeof real !== 'function' || typeof proto.updateTracklistModel !== 'function' || real.__bridge) return;
    proto.createContextMenuItems = function () {
      var list = this;
      return Promise.resolve(real.apply(list, arguments)).then(function (all) {
        try {
          var row = list.getTrackListDataFromRowIndex(list.focusedIndex), u = row && row.serviceName === 'spotify' && parse(row.uri);
          if (u && u.kind === 'track' && all && all[0] && sources.some(function (x) { return x.id === u.addon && x.queue; })) {
            all.unshift(B.React.createElement(all[0].type, { label: 'Add to queue', disabled: row.isPlayable === false, testID: 'tracklist-option-add-to-queue', onPress: function () { addToQueue(u); } }));
          }
        } catch (e) { out('options menu: ' + show(e)); }
        return all;
      });
    };
    proto.createContextMenuItems.__bridge = true;
    if (typeof draw === 'function') proto.render = function () { return waiting && this.props && this.props.testID === 'player-tracklist' ? null : draw.apply(this, arguments); };
    out('options menu found');
  }
  /* The music page is wrapped by this helper before it is exported, which is where it can be reached. */
  function nextModule(x) {
    try {
      var real = x && x.withGlobalContext;
      if (typeof real === 'function' && !real.__bridge) {
        var wrapped = function (Page) {
          try { hookPage(Page && Page.prototype); hookPlayer(Page && Page.prototype); } catch (e) { out('next songs: ' + show(e)); }
          return real.apply(this, arguments);
        };
        wrapped.__bridge = true;
        x.withGlobalContext = wrapped;
      }
      hookList(x && x.default);
    } catch (e) {}
  }
  function addToQueue(u) {
    if (!player) return toast('Could not add to queue. Play something first.');
    if (player.addon !== u.addon) return toast(player.name + ' is playing. Its queue only takes its own songs.');
    return core('POST', '/v1/commands', { type: 'queueAdd', itemId: u.id }).then(function (r) {
      if (refused[r.id]) toast(refused[r.id]); else asked[r.id] = true;
      out('added to the queue');
    }).catch(function (e) { out('queue: ' + show(e)); toast('Could not add to queue.'); });
  }
  /* A press on one of the next songs: everything after it stays. */
  function jump(a, uri, u) {
    if (!u || !player || player.addon !== u.addon) return Promise.reject(new Error('this list is old'));
    return core('POST', '/v1/commands', { type: 'playItem', itemId: u.id }).then(function () { return arrived(u.id, 0); }).then(function () {
      toTop();
      return { result: 0, srcId: SRC, serviceType: a.serviceType, playbackSource: a.playbackSource, uri: uri, offset: 0, offsetUri: '', titleId: a.titleId, coreName: a.coreName };
    });
  }

  var browse = {
    /* Choosing a source ends the service before it. The real call fails without the service's app, and then the menu stops. */
    TerminateMusicService: function (a) { return a.serviceType === SERVICES.spotify ? Promise.resolve({ result: 0, serviceType: a.serviceType }) : null; },
    PlayMediaUri: function (a) {
      var next = String(a.uri || '').indexOf(MARK);
      if (next >= 0) return jump(a, a.uri.slice(0, next), parse(a.uri.slice(a.uri.indexOf(':', next + MARK.length) + 1)));
      var u = parse(a.uri), t = parse(a.offsetUri);
      if (!u) return null;
      out('playing from ' + u.addon);
      var found = u.kind === 'track' ? Promise.resolve(u.id) : t ? Promise.resolve(t.id) : items(u.addon, u.id).then(function (l) { return l[Math.min(+a.offset || 0, l.length - 1)].id; });
      return found.then(function (item) {
        var cmd = { type: 'playItem', itemId: item };
        if (u.kind === 'playlist') { cmd.playlistId = u.id; context = { uri: a.uri, addon: u.addon }; }
        /* The console's own player is silenced first: two songs would be heard until ours has loaded. */
        return realInfo().then(function (r) {
          return r && r.isPlaying === 1 && r.serviceType !== OURS && realCommand ? realCommand({ command: 'toggle', srcId: r.srcId, playbackSource: 2 }) : null;
        }).catch(function () {})
          .then(function () { return core('POST', addonPath(u.addon) + '/activate'); })
          .then(function () { yielded = false; return core('POST', '/v1/commands', cmd); })
          .then(function () { return arrived(item, 0); });
      }).then(function () { return { result: 0, srcId: SRC, serviceType: a.serviceType, playbackSource: a.playbackSource, uri: a.uri, offset: a.offset, offsetUri: a.offsetUri, titleId: a.titleId, coreName: a.coreName }; });
    }
  };
  /* Until the core shows the song, so that the menu does not ask for it too early. */
  function arrived(item, n) {
    return refresh().then(function () {
      /* An entry of the queue has an ending of its own behind the id of its song. */
      if ((player && player.playing && (player.song.itemId === item || item.indexOf(player.song.itemId + '#') === 0)) || n > 30) return;
      return new Promise(function (ok) { setTimeout(ok, 100); }).then(function () { return arrived(item, n + 1); });
    });
  }
  var over = {
    /* A card copy that was closed gets no messages, so look whether a real song plays instead of ours. */
    GetCurrentPlayInfo: function () {
      if (player.playing) return info();
      return realInfo().then(function (r) {
        if (r && r.isPlaying === 1 && r.serviceType !== OURS) { yieldTo('the real player is playing'); return r; }
        return player ? info() : r;
      }, function (e) { if (player) return info(); throw e; });
    },
    PlayerCommand: function (a) {
      var c = a.command, m = { shuffle_on: ['setShuffle', 'on', true], shuffle_off: ['setShuffle', 'on', false], repeat_off: ['setRepeat', 'mode', 'off'], repeat_one: ['setRepeat', 'mode', 'one'], repeat_on: ['setRepeat', 'mode', 'all'] }[c], cmd = { type: c };
      if (c === 'toggle') cmd.type = player.playing ? 'pause' : 'play';
      if (m) { cmd.type = m[0]; cmd[m[1]] = m[2]; }
      press(cmd);
      return { result: 0, srcId: SRC, serviceType: player ? player.service : 1, command: c };
    },
    /* The console applies it to our sound as well; without sound it may refuse, and then only the card shows it. */
    SetMediaVolume: function (a, real) {
      volume = player.volume = a.volumeLevel;
      keep = null;
      louder = true;
      return real(a).catch(function () { return { result: 0, srcType: a.mediaSrcType, volumeLevel: a.volumeLevel }; });
    },
    /* The progress bar sends the new position in milliseconds. */
    SetMediaTime: function (a) { press({ type: 'seek', positionMs: Math.max(0, Math.round(a.time)) }); return { result: 0, srcId: SRC, serviceType: player ? player.service : 1 }; },
    /* Its arguments are not known yet: log them (the wrapper does) and change nothing. */
    SeekMedia: function () { return { result: 0, srcId: SRC, serviceType: player ? player.service : 1 }; }
  };

  function watchEvents() {
    var c = g.base_dll && g.base_dll.c, em = null;
    if (c) for (var k in c) { var x = c[k] && c[k].exports; try { if (x && x.NativeModules && x.DeviceEventEmitter) { em = x.DeviceEventEmitter; break; } } catch (e) {} }
    if (!em || typeof em.emit !== 'function') return out('watch events: no emitter');
    var emit = em.emit;
    emitReal = function () { return emit.apply(em, arguments); };
    em.emit = function (type) {
      var e = arguments[1] || {}, d = e.data || {}, src = d.srcId;
      /* Messages about our own sound: the core already tells the card everything but the volume. */
      if (type === EVENT && d.serviceType === OURS) {
        /* The console starts a source at a volume of its own, the first one even without sound: give it ours. */
        var fresh = src > sound;
        if (fresh) { keep = volume; sound = src; out('our sound ' + src + ' at volume ' + volume); }
        if (keep !== null && src === sound && e.eventId === 22 && Math.abs(d.volumeLevel - keep) < 0.5) keep = null;
        if (keep !== null && src === sound && (fresh || e.eventId === 16)) {
          g.setTimeout(function (level) { try { Promise.resolve(realVolume({ volumeLevel: level, mediaSrcType: 512 })).catch(function () {}); } catch (x) {} }, 0, keep);
          if (e.eventId === 16) keep = null;
        }
        if (e.eventId === 22) out('volume ' + d.volumeLevel + (keep === null ? '' : ', wanted ' + keep));
        if (e.eventId === 22 && typeof d.volumeLevel === 'number' && keep === null) {
          volume = d.volumeLevel;
          louder = true;
          if (player) { player.volume = volume; tell(22, 'VOLUME_CHANGE', { muted: d.muted, volumeLevel: volume }); }
        }
        return true;
      }
      try { if (/VshNM(Media|CustomMusic|WebMusic)/.test(type)) note(type, 'EVENT ' + [].slice.call(arguments).map(show).join(' ')); } catch (e) {}
      if (type === EVENT) {
        /* Every real song has a higher source number than the one before. Step aside at its first message, so
         * that the card misses none. Otherwise the real player must not talk over the core. */
        if (src > lastReal) { lastReal = src; if (e.eventId < 12290) yieldTo('real song ' + src + ' started'); }
        else if (e.eventId === 16) yieldTo('the real player started');
        if (player) return;
      }
      return emit.apply(this, arguments);
    };
    out('watch events: ' + (em.emit !== emit ? 'ok' : 'not possible'));
  }
  out('script running');
  setTimeout(function () {
    [watchEvents].concat(['VshNMMediaModule', 'VshNMCustomMusicModule', 'VshNMWebMusicCoreModule', 'VshNMWebMusicCoreMessageModule', 'VshNMMediaArbitration'].map(function (n) { return function () { watch(n); }; }), report)
      .forEach(function (f) { try { f(); } catch (e) { out(e); } });
    poll();
    connect();
  }, 1500);
  var beat = 0;
  setInterval(function () { if (++beat <= 5) out('alive'); }, 60000);
})(globalThis);
