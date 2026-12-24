// SPDX-License-Identifier: GPL-3.0-or-later
// Bad input, access rules, timeouts and lost events.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '../mock/client.mjs';
import { MockAddon } from '../mock/addon.mjs';
import { inLinux, startCore } from './harness.mjs';

let core;
before(async () => { core = await startCore('--addon-timeout-ms', '400', '--command-timeout-ms', '500', '--event-history', '30'); });
after(() => core?.stop());

/** Sends raw bytes and returns everything received until the core closes or `ms` pass. */
function raw(bytes, ms = 1500) {
  return new Promise((ok, fail) => {
    const s = net.connect(Number(new URL(core.keys.url).port), '127.0.0.1');
    const got = [];
    s.on('data', (d) => got.push(d));
    s.on('error', (e) => (e.code === 'ECONNRESET' ? ok(Buffer.concat(got)) : fail(e)));
    s.on('close', () => ok(Buffer.concat(got)));
    setTimeout(() => s.destroy(), ms).unref();
    for (const b of [bytes].flat()) s.write(b);
  });
}
const status = async (bytes) => Number((await raw(bytes, 700)).toString('latin1').split(' ')[1]);
const head = (line, ...more) => `${line} HTTP/1.1\r\nHost: 127.0.0.1\r\n${more.map((m) => `${m}\r\n`).join('')}\r\n`;

test('keys file is private', () => {
  assert.equal(inLinux('stat -c "%a" "$1/keys.json" "$1"', core.dir).trim().split(/\s+/).join(), '600,700');
});

test('listens on loopback only', () => {
  const port = Number(new URL(core.keys.url).port).toString(16).toUpperCase().padStart(4, '0');
  const lines = inLinux('cat /proc/net/tcp /proc/net/tcp6').split('\n').filter((l) => l.includes(`:${port} `) && l.trim().split(/\s+/)[3] === '0A');
  assert.deepEqual(lines.map((l) => l.trim().split(/\s+/)[1]), [`0100007F:${port}`]);
});

test('no token, wrong token, wrong role, wrong host', async () => {
  const auth = `Authorization: Bearer ${core.keys.cardKey}`;
  const none = new Client(core.keys.url, 'nope');
  await assert.rejects(none.get('/v1/state'), { status: 401 });
  await assert.rejects(none.socket('/v1/events'));
  await assert.rejects(core.card.post('/v1/addons', { id: 'x', name: 'x' }), { status: 403 });
  await assert.rejects(core.admin.put('/v1/volume', { value: 1 }), { status: 403 });
  const [good, badHost, noHost] = await Promise.all([
    status(head('GET /v1/state', auth, 'Connection: close')),
    status(`GET /v1/state HTTP/1.1\r\nHost: evil.example\r\n${auth}\r\n\r\n`),
    status(`GET /v1/state HTTP/1.1\r\n${auth}\r\n\r\n`)]);
  assert.deepEqual([good, badHost, noHost], [200, 403, 403]);
});

test('malformed HTTP is refused and the core survives', async () => {
  const cases = [
    ['nonsense\r\n\r\n', 400],
    [head('GET http://127.0.0.1/v1/state'), 400],
    ['GET /v1/state HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n', 400],
    [head('GET /v1/state', 'Bad Header: x'), 400],
    [head('GET /v1/state?a=%zz'), 400],
    [head('POST /v1/commands', 'Content-Length: -1'), 400],
    [head('POST /v1/commands', 'Content-Length: 1', 'Content-Length: 2'), 400],
    [head('POST /v1/commands', 'Content-Length: 99999999999999999999'), 413],
    [head('POST /v1/commands', 'Content-Length: 3000000'), 413],
    [head('POST /v1/commands', 'Transfer-Encoding: chunked'), 411],
    [`GET / HTTP/1.1\r\nX: ${'a'.repeat(40000)}`, 431],
    [head('GET /v1/audio/pcm', `Authorization: Bearer ${core.keys.cardKey}`), 426],
  ];
  const got = await Promise.all(cases.map(([bytes]) => status(bytes)));
  assert.deepEqual(got, cases.map((c) => c[1]));
  await Promise.all(Array.from({ length: 20 }, () => raw(randomBytes(5000), 300)));
  assert.equal((await core.card.get('/v1/status')).apiVersion, 1);
});

test('two requests in one packet, and one request in many', async () => {
  const auth = `Authorization: Bearer ${core.keys.cardKey}`;
  const two = (await raw(head('GET /v1/status', auth) + head('GET /v1/status', auth, 'Connection: close'))).toString();
  assert.equal(two.match(/HTTP\/1\.1 200 OK/g).length, 2);
  const slow = (await raw([...head('GET /v1/status', auth, 'Connection: close')])).toString();
  assert.match(slow, /^HTTP\/1\.1 200 OK/);
});

test('a refused client that never closes is dropped', async () => {
  const s = net.connect({ port: Number(new URL(core.keys.url).port), host: '127.0.0.1', allowHalfOpen: true });
  const began = Date.now();
  s.resume();
  s.write('nonsense\r\n\r\n');
  await new Promise((ok) => s.once('end', ok));
  assert.ok(Date.now() - began < 1500, 'the answer and the end arrive at once');
  // Keep the connection half open: the core must give up on it by itself.
  const mine = () => inLinux('ls -l /proc/$(pgrep -f -- "--data-dir $1 " | head -1)/fd | grep -c socket', core.dir).trim();
  const before = Number(mine());
  await new Promise((ok) => setTimeout(ok, 4000));
  assert.ok(Number(mine()) < before);  // others from before may have ended as well
  s.destroy();
});

test('bad bodies', async () => {
  const send = (body) => fetch(`${core.keys.url}/v1/addons`, { method: 'POST', body, headers: { Authorization: `Bearer ${core.keys.adminKey}` } }).then((r) => r.status);
  assert.equal(await send('{'), 400);
  assert.equal(await send(Buffer.from([0x22, 0xff, 0x22])), 400);
  assert.equal(await send('['.repeat(200000)), 400);
  assert.equal(await send('null'), 422);
  assert.equal(await send('{"id":"ok","name":"x","capabilities":["transport","transport"]}'), 422);
});

test('unanswered commands time out; a silent addon is unreachable', async () => {
  const { token } = await core.admin.post('/v1/addons', { id: 'lazy', name: 'Lazy', capabilities: ['transport'] });
  const api = new Client(core.keys.url, token);
  await api.post('/v1/addons/lazy/activate');
  const { seq } = await core.card.get('/v1/state');
  const { id } = await core.card.post('/v1/commands', { type: 'play' });
  let since = seq, result;
  while (!result) {
    const r = await core.card.get(`/v1/events/poll?since=${since}&timeoutMs=3000`);
    assert.ok(r.events.length, 'no result arrived');
    since = r.lastSeq;
    result = r.events.find((e) => e.type === 'commandResult' && e.id === id);
  }
  assert.deepEqual([result.ok, result.message], [false, 'timeout']);
  await assert.rejects(core.card.post('/v1/commands', { type: 'play' }), { status: 503, code: 'addon_unreachable' });
  // A parked long poll counts as listening, and gets the command.
  const waiting = api.get('/v1/events/poll?timeoutMs=5000');
  await new Promise((ok) => setTimeout(ok, 600));
  const sent = await core.card.post('/v1/commands', { type: 'next' });
  const { events } = await waiting;
  assert.deepEqual(events.map((e) => [e.id, e.command]), [[sent.id, { type: 'next' }]]);
});

test('an empty poll returns after its timeout', async () => {
  const began = Date.now();
  const r = await core.admin.get('/v1/events/poll?since=' + (await core.admin.get('/v1/state')).seq + '&timeoutMs=300');
  assert.deepEqual([r.reset, r.events], [false, []]);
  assert.ok(Date.now() - began >= 250);
});

test('a client that missed events is told to start over', async () => {
  const { token } = await core.admin.post('/v1/addons', { id: 'busy', name: 'Busy', capabilities: ['volume'] });
  const api = new Client(core.keys.url, token);
  await api.post('/v1/addons/busy/activate');
  for (let i = 0; i < 40; i++) await api.put('/v1/volume', { value: i });
  assert.equal((await core.card.get('/v1/events/poll?since=1')).reset, true);
  assert.equal((await core.card.get('/v1/events/poll?since=99999999')).reset, true);
  const ws = await core.card.socket('/v1/events?since=1');
  const first = await new Promise((ok) => ws.addEventListener('message', (m) => ok(JSON.parse(m.data)), { once: true }));
  assert.equal(first.type, 'reset');
  ws.close();
});

test('registering again ends the old token and its streams', async () => {
  const a = new MockAddon(core.keys);
  await a.start();
  const closed = new Promise((ok) => a.events.addEventListener('close', (e) => ok(e.code)));
  await core.admin.post('/v1/addons', a.manifest);
  assert.equal(await closed, 4001);
  await assert.rejects(a.api.get('/v1/state'), { status: 401 });
});

test('WebSocket rules', async () => {
  const a = new MockAddon(core.keys);
  await a.start();
  const code = (ws) => new Promise((ok) => ws.addEventListener('close', (e) => ok(e.code)));
  await assert.rejects(a.api.socket('/v1/audio/pcm'), 'no pcm source yet');
  const talk = await a.api.socket('/v1/events');
  talk.send('hello');
  assert.equal(await code(talk), 1003);
  await a.api.put('/v1/audio/source', { kind: 'pcm' });
  for (const [data, want] of [[new Uint8Array(6), 1003], ['text', 1003]]) {
    const ws = await a.api.socket('/v1/audio/pcm');
    ws.send(data);
    assert.equal(await code(ws), want);
  }
  // Too large, and refused although the client is still sending.
  const python = inLinux('printf "%s" "$1" | python3 -I "$(wslpath "$2" 2>/dev/null || echo "$2")"', JSON.stringify({ url: core.keys.url, token: a.api.token }), fileURLToPath(new URL('close.py', import.meta.url)));
  assert.deepEqual(JSON.parse(python), { 'http ok': 100, 'websocket ok': 100 });
  // An unmasked client frame, by hand.
  const upgrade = head('GET /v1/events', `Authorization: Bearer ${a.api.token}`, 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==');
  const answer = await raw([upgrade, Buffer.from([0x81, 0x01, 0x41])]);
  assert.match(answer.toString('latin1'), /Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/);
  assert.ok(answer.includes(Buffer.from([0x03, 0xea])), 'close code 1002');
  await a.stop();
});
