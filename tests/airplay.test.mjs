// SPDX-License-Identifier: GPL-3.0-or-later
// AirPlay in Cast, with a pretended iPhone (iphone.py): encrypted Apple Lossless, titles, buttons, pauses.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { constants, createCipheriv, createPublicKey, publicDecrypt, publicEncrypt, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { after, before, test } from 'node:test';
import { inLinux, startCore } from './harness.mjs';

const linux = (script, args, stdio) => (process.platform === 'win32' ? spawn('wsl.exe', ['-d', 'Ubuntu', '--exec', 'bash', '-c', script, 'bash', ...args], { stdio }) : spawn('bash', ['-c', script, 'bash', ...args], { stdio }));
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const port = 30000 + Math.floor(Math.random() * 9000);
let core, phone, cast, lines;

before(async () => {
  core = await startCore();
  inLinux('mkdir -p "$1/addons/cast"; printf "{\\"id\\":\\"cast\\"}" > "$1/addons/cast/addon.json"; : > "$1/addons/cast/addon.elf"', core.dir);
  cast = linux(`PIP_PORT=1 CAST_PORT=${port} exec "$HOME/ps5-build/music-bridge/addon-cast" "$1"`, [core.dir], ['ignore', 'pipe', 'inherit']);
  cast.text = '';
  cast.stdout.on('data', (d) => { cast.text += d; });
  cast.ended = new Promise((ok) => cast.once('exit', ok));
  phone = linux('exec python3 -I -c "$1"', [readFileSync(new URL('iphone.py', import.meta.url), 'utf8')], ['pipe', 'pipe', 'inherit']);
  lines = createInterface({ input: phone.stdout })[Symbol.asyncIterator]();
  await until('it runs', async () => cast.text.includes('ready'));
});
after(async () => {
  inLinux('rm -rf "$1/addons"', core.dir);
  await Promise.race([cast.ended, sleep(5000).then(() => { cast.kill(); throw new Error('the addon did not end'); })]);
  phone.stdin.end();
  await core.stop();
});

async function until(what, check) {
  let v;
  for (const end = Date.now() + 8000; Date.now() < end; await sleep(80)) if ((v = await check())) return v;
  assert.fail(`${what}\n${cast?.text}\n${JSON.stringify(await state())}`);
}
const state = () => core.admin.get('/v1/state');
async function ask(what) {
  phone.stdin.write(JSON.stringify(what) + '\n');
  const r = JSON.parse((await lines.next()).value);
  assert.equal(r.error, undefined);
  return r;
}
const rtsp = (method, headers = {}, body = '', more = {}) => ask({ do: 'rtsp', method, headers, body: Buffer.from(body).toString('base64'), ...more });

// ---- sound: Apple Lossless without compression, locked with AES
const key = randomBytes(16), iv = randomBytes(16), apple = createPublicKey(readFileSync(new URL('../addons/cast/src/airport.pem', import.meta.url)));
const sample = (n, i) => ((n * 352 + i) * 7919) % 60000 - 30000;
function packet(n) {
  let bits = '0010000' + '0'.repeat(12) + '1' + '00' + '1' + (352).toString(2).padStart(32, '0');
  for (let i = 0; i < 352; i++) for (const v of [sample(n, i), -sample(n, i)]) bits += (v & 0xffff).toString(2).padStart(16, '0');
  bits += '111';
  const d = Buffer.from(bits.match(/.{1,8}/g).map((b) => parseInt(b.padEnd(8, '0'), 2))), whole = d.length - d.length % 16;
  const c = createCipheriv('aes-128-cbc', key, iv).setAutoPadding(false);
  return Buffer.concat([c.update(d.subarray(0, whole)), c.final(), d.subarray(whole)]).toString('base64');
}
const packets = (from, to) => Array.from({ length: to - from }, (_, i) => [(65500 + from + i) & 0xffff, packet(from + i)]);
function expected(from, to) {
  const b = Buffer.alloc((to - from) * 352 * 4);
  for (let n = from, at = 0; n < to; n++) for (let i = 0; i < 352; i++, at += 4) { b.writeInt16LE(sample(n, i), at); b.writeInt16LE(-sample(n, i), at + 2); }
  return b;
}
const without = (s) => s.toString('base64').replace(/=+$/, '');
const announce = `v=0\r\no=iTunes 1 0 IN IP4 1.2.3.4\r\ns=iTunes\r\nm=audio 0 RTP/AVP 96\r\na=rtpmap:96 AppleLossless\r\na=fmtp:96 352 0 16 40 10 14 2 255 0 0 44100\r\na=rsaaeskey:${without(publicEncrypt({ key: apple, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' }, key))}\r\na=aesiv:${without(iv)}\r\n`;
const tag = (name, data) => { const d = Buffer.from(data), h = Buffer.alloc(8); h.write(name); h.writeUInt32BE(d.length, 4); return Buffer.concat([h, d]); };
async function connect() {
  assert.equal((await rtsp('ANNOUNCE', { 'Content-Type': 'application/sdp', 'X-Apple-Client-Name': 'My iPhone', 'User-Agent': 'AirPlay/800' }, announce, { connect: port + 2 })).code, 200);
  const s = await rtsp('SETUP', { 'DACP-ID': 'ABCDEF0123456789', 'Active-Remote': '4711' });
  assert.match(s.headers.Transport, /server_port=\d+/);
  assert.equal((await rtsp('RECORD')).code, 200);
}

test('an iPhone finds the speaker and trusts it', async () => {
  const { text } = await ask({ do: 'find' });
  assert.match(text, /[0-9A-F]{12}@PS5/);
  for (const t of ['et=0,1', 'cn=0,1', 'md=0,1,2', 'tp=TCP,UDP']) assert.ok(text.includes(t), t);
  const challenge = randomBytes(16);
  const r = await rtsp('OPTIONS', { 'Apple-Challenge': without(challenge) }, '', { connect: port + 2 });
  assert.equal(r.code, 200);
  const said = publicDecrypt({ key: apple, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(r.headers['Apple-Response'], 'base64'));
  assert.equal(said.length, 32);
  assert.deepEqual(said.subarray(0, 16), challenge);
  assert.equal(said.subarray(20, 26).toString('hex').toUpperCase(), /([0-9A-F]{12})@PS5/.exec(text)[1]);
  assert.equal((await rtsp('SETUP')).code, 455, 'nothing was announced');
});

test('it plays with title, cover, volume, pause and buttons', async () => {
  await connect();
  assert.equal((await rtsp('SET_PARAMETER', { 'Content-Type': 'text/parameters' }, 'volume: -12.000000\r\n')).code, 200);
  assert.match((await rtsp('GET_PARAMETER', { 'Content-Type': 'text/parameters' }, 'volume\r\n')).body, /^volume: -12\.0/);
  assert.equal((await rtsp('SET_PARAMETER', { 'Content-Type': 'application/x-dmap-tagged' }, tag('mlit', Buffer.concat([tag('mikd', [2]), tag('minm', 'Söng'), tag('asar', 'Me & You'), tag('asal', 'LP')])))).code, 200);
  const jpeg = Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), randomBytes(50000)]);
  assert.equal((await rtsp('SET_PARAMETER', { 'Content-Type': 'image/jpeg' }, jpeg)).code, 200);
  const start = 4294960000, u = (n) => (start + n * 44100) % 2 ** 32;
  assert.equal((await rtsp('SET_PARAMETER', { 'Content-Type': 'text/parameters' }, `progress: ${u(0)}/${u(30)}/${u(200)}\r\n`)).code, 200);

  // One packet is lost and asked for again.
  await ask({ do: 'send', packets: packets(0, 100).filter((p) => p[0] !== 4) });
  const lost = await until('the lost packet is asked for', async () => (await ask({ do: 'seen' })).asked[0]);
  assert.deepEqual(lost, [4, 1]);
  await ask({ do: 'send', packets: packets(40, 41), again: true });
  const s = await until('it plays', async () => { const x = await state(); return x.nowPlaying?.state === 'playing' && x.audio.volume === 60 && x; });
  assert.equal(s.activeAddon.id, 'cast');
  assert.deepEqual([s.nowPlaying.title, s.nowPlaying.artists, s.nowPlaying.album, s.nowPlaying.durationMs], ['Söng', ['Me & You'], 'LP', 200000]);
  assert.ok(s.nowPlaying.positionMs > 29000 && s.nowPlaying.positionMs < 36000, String(s.nowPlaying.positionMs));
  const web = /^http:\/\/127\.0\.0\.1:\d+\//.exec(s.nowPlaying.artUrl)[0];
  const art = await ask({ do: 'get', url: s.nowPlaying.artUrl, bytes: 1e6 });
  assert.deepEqual([art.type, Buffer.from(art.data, 'base64').equals(jpeg)], ['image/jpeg', true]);
  const sound = expected(0, 100), got = Buffer.from((await ask({ do: 'get', url: `${web}1-0.wav`, bytes: 44 + sound.length })).data, 'base64');
  assert.equal(got.subarray(0, 4).toString(), 'RIFF');
  assert.ok(got.subarray(44).equals(sound), 'every sample is right');
  assert.equal((await ask({ do: 'time' })).same, true);

  await core.card.post('/v1/commands', { type: 'next' });
  assert.deepEqual((await until('the button reaches the phone', async () => { const p = (await ask({ do: 'seen' })).pressed; return p.length && p; }))[0], ['/ctrl-int/1/nextitem', '4711']);

  // A pause closes the sound; it goes on with a new stream, without anything old in it.
  assert.equal((await rtsp('FLUSH', { 'RTP-Info': `seq=${(65500 + 200) & 0xffff};rtptime=0` })).code, 200);
  const p = await until('paused', async () => { const x = await state(); return x.nowPlaying.state === 'paused' && x.audio.kind === 'none' && x; });
  assert.ok(Math.abs(p.nowPlaying.positionMs - s.nowPlaying.positionMs) < 15000);
  await ask({ do: 'send', packets: packets(195, 230) });
  await until('on again', async () => { const x = await state(); return x.nowPlaying.state === 'playing' && x.audio.state === 'playing'; });
  const later = expected(200, 230);
  assert.ok(Buffer.from((await ask({ do: 'get', url: `${web}1-1.wav`, bytes: 44 + later.length })).data, 'base64').subarray(44).equals(later));

  assert.equal((await rtsp('TEARDOWN')).code, 200);
  await until('over', async () => { const x = await state(); return x.audio.kind === 'none' && x.nowPlaying?.state !== 'playing'; });
});

test('who comes last plays', async () => {
  await connect();
  await ask({ do: 'send', packets: packets(0, 40) });
  await until('the iPhone plays', async () => (await state()).nowPlaying?.title === 'My iPhone');
  const soap = (action, args) => fetch(`http://127.0.0.1:${port}/AVTransport/control`, { method: 'POST', headers: { SOAPACTION: `"urn:schemas-upnp-org:service:AVTransport:1#${action}"` }, body: `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:${action} xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID>${args}</u:${action}></s:Body></s:Envelope>` });
  assert.equal((await soap('SetAVTransportURI', '<CurrentURI>http://192.168.1.9/one.mp3#mock-ms=200000</CurrentURI><CurrentURIMetaData></CurrentURIMetaData>')).status, 200);
  assert.equal((await soap('Play', '<Speed>1</Speed>')).status, 200);
  await until('the other phone plays', async () => (await state()).nowPlaying?.title === 'Music from your phone');
  assert.ok((await rtsp('GET_PARAMETER')).closed, 'the iPhone was let go');
  await connect();
  await ask({ do: 'send', packets: packets(0, 40) });
  await until('the iPhone again', async () => (await state()).nowPlaying?.title === 'My iPhone');
  // Something else on the PS5 takes over.
  await core.admin.post('/v1/addons', { id: 'other', name: 'Other', version: '1', capabilities: ['transport'] });
  await core.admin.post('/v1/addons/other/activate', {});
  await until('let go again', async () => (await rtsp('GET_PARAMETER')).closed);
});
