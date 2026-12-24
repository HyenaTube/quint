// SPDX-License-Identifier: GPL-3.0-or-later
// The online store against a pretended server (store.py): catalogues, downloads, checks, other people's stores.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { pack, store } from '../tools/qnt.mjs';
import { checked, inLinux, startCore } from './harness.mjs';

const linux = (script, args, stdio) => (process.platform === 'win32' ? spawn('wsl.exe', ['-d', 'Ubuntu', '--exec', 'bash', '-c', script, 'bash', ...args], { stdio }) : spawn('bash', ['-c', script, 'bash', ...args], { stdio }));
const VERSION = readFileSync(new URL('../core/version.h', import.meta.url), 'utf8').match(/"(.+)"/)[1];
let core, server, url;
before(async () => {
  server = linux('exec python3 -I -c "$1" "$HOME/ps5-build/music-bridge/ps5mb-lounge"', [readFileSync(new URL('store.py', import.meta.url), 'utf8')], ['pipe', 'pipe', 'inherit']);
  url = `http://127.0.0.1:${await new Promise((ok) => server.stdout.once('data', (d) => ok(Number(String(d)))))}`;
  // The program gets its test address from a file beside it, as the core starts it.
  core = await startCore('--check-after-ms', '-1');
  checked(core.admin);
  inLinux('mkdir -p "$1/online" && cp "$HOME/ps5-build/music-bridge/addon-online" "$1/online/real" && printf "#!/bin/sh\\nQUINT_TEST_STORE=%s exec \\"$1/online/real\\" \\"\\$@\\"\\n" "$2" > "$1/online/helper.elf" && chmod +x "$1/online/helper.elf"', core.dir, `${url}/good/catalog.json`);
});
after(async () => {
  inLinux('rm -rf "$1/online" "$1/store" "$1/addons" "$1/qnt" "$1/update"', core.dir);
  server.stdin.end();
  await new Promise((ok) => setTimeout(ok, 1200));
  await core.stop();
});
const online = () => core.admin.get('/v1/online');
const local = async (id) => (await core.admin.get('/v1/packages')).packages.find((p) => p.id === id);
async function idle() {
  for (const end = Date.now() + 15000; Date.now() < end; await new Promise((ok) => setTimeout(ok, 80))) { const o = await online(); if (o.state === 'idle') return o; }
  assert.fail('it does not end');
}
async function refresh() { await core.admin.post('/v1/online/refresh', {}); return idle(); }
async function install(id) { await core.admin.post(`/v1/online/${id}/install`, {}); return (await idle()).message; }
const serve = (what) => inLinux('exec python3 -I -c "import sys,urllib.request as u;u.urlopen(sys.argv[1]).read()" "$1"', `${url}/set/${what}`);

test('look, install, update', async () => {
  assert.deepEqual(await online(), { state: 'idle', message: '', read: false, sources: [], addons: [], files: [], quint: { version: VERSION, offered: null, ready: null } });
  const o = await refresh();
  assert.equal(o.message, '');
  assert.deepEqual(o.addons.map((a) => [a.id, a.version, a.own, a.hasIcon]), [['lounge', '1.0', true, true], ['broken', '1.0', true, false], ['text', '1.0', true, false], ['swapped', '1.0', true, false], ['nozip', '1.0', true, false], ['gone', '1.0', true, false]], 'entries with nonsense are left out');
  assert.equal((await fetch(core.keys.url + '/icons/lounge.png')).status, 200);
  assert.equal(await install('lounge'), '');
  assert.deepEqual([(await local('lounge')).installedVersion, (await local('lounge')).author], ['1.0', 'Quint']);
  assert.equal(inLinux('ls -A "$1/store" "$1/store/lounge"', core.dir).includes('.new'), false);
  serve('version/1.10');
  assert.equal((await refresh()).addons[0].version, '1.10');
  assert.equal(await install('lounge'), '');
  assert.equal((await local('lounge')).installedVersion, '1.10');
});

test('a file that is not the promised one is not installed', async () => {
  assert.match(await install('broken'), /not the file the catalogue promises/);
  assert.match(await install('text'), /no program for the PS5/);
  assert.match(await install('swapped'), /another addon than the catalogue promises/);
  assert.match(await install('nozip'), /no \.qnt file/);
  assert.match(await install('gone'), /nothing at this address/);
  for (const id of ['broken', 'text', 'swapped', 'nozip', 'gone']) assert.equal(await local(id), undefined);
  await assert.rejects(core.admin.post('/v1/online/nobody/install', {}), { status: 404 });
  serve('slow/1');
  await core.admin.post('/v1/online/refresh', {});
  await assert.rejects(core.admin.post('/v1/online/refresh', {}), { status: 409 });
  await idle();
  serve('slow/0');
});

test("other people's stores cannot replace what is there", async () => {
  for (const bad of ['http://x.y/c.json', 'file:///x', 'x']) await assert.rejects(core.admin.put('/v1/online/sources', { sources: [bad] }), { status: 422 });
  await core.admin.put('/v1/online/sources', { sources: ['https://example.invalid/catalog.json'] });
  let o = await refresh();
  assert.match(o.message, /^https:\/\/example\.invalid\/catalog\.json: /);
  assert.equal(o.addons[0].id, 'lounge', 'the others still work');
  // The API takes only https; the test server has none.
  inLinux('printf "[\\"%s\\"]" "$2" > "$1/online/sources.json"', core.dir, `${url}/other/catalog.json`);
  o = await refresh();
  assert.deepEqual(o.addons.filter((a) => !a.own).map((a) => [a.id, a.source]), [['theirs', `${url}/other/catalog.json`]]);
  assert.equal(await install('theirs'), '');
  assert.equal(JSON.parse(inLinux('cat "$1/addons/theirs/addon.json"', core.dir)).origin, `${url}/other/catalog.json`);
  // Now the first store claims it as well, and the second one lounge without the first store naming it.
  serve('steal/1');
  o = await refresh();
  assert.deepEqual(o.addons.map((a) => a.id).filter((id) => ['lounge', 'theirs'].includes(id)), ['theirs']);
  assert.equal(o.addons.find((a) => a.id === 'theirs').own, false);
  serve('down/1');
  assert.match((await refresh()).message, /^Quint's store: the server answered 500/);
});

test('a .qnt file somebody brought, made with the tool', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qnt-'));
  try {
    const elf = Buffer.alloc(3000, 'music');
    elf.write('\x7fELF\x02', 0, 'latin1');
    elf.writeUInt16LE(62, 18);
    const make = (version, more = {}) => {
      writeFileSync(join(dir, 'addon.json'), JSON.stringify({ id: 'brought', name: 'Brought', version, author: 'A friend', ...more }));
      writeFileSync(join(dir, 'addon.elf'), elf);
      writeFileSync(join(dir, 'settings.json'), '{"password":"secret"}');
      return pack(dir).data;
    };
    const one = make('1.0');
    assert.deepEqual(one, make('1.0'), 'the same every time');
    assert.throws(() => make('1.0', { id: '../x' }), /needs an id/);
    const put = (name, data) => inLinux('mkdir -p "$1/qnt" && printf %s "$3" | base64 -d > "$1/qnt/$2"', core.dir, name, data.toString('base64'));
    put('My Addon.QNT', one);
    put('bad.qnt', Buffer.from('PK nothing'));
    put('readme.txt', one);
    const o = await refresh();
    assert.match(o.message, /bad\.qnt: this is no \.qnt file/);
    assert.deepEqual(o.files.map((f) => [f.id, f.name, f.version, f.author, f.path]), [['brought', 'Brought', '1.0', 'A friend', core.dir + '/qnt/My Addon.QNT']]);
    for (const path of ['/etc/passwd', core.dir + '/qnt/bad.qnt', core.dir + '/qnt/../qnt/My Addon.QNT']) await assert.rejects(core.admin.post('/v1/online/file', { path }), { status: 404 });
    await core.admin.post('/v1/online/file', { path: o.files[0].path });
    assert.equal((await idle()).message, '');
    assert.equal((await local('brought')).installedVersion, '1.0');
    assert.equal(JSON.parse(inLinux('cat "$1/addons/brought/addon.json"', core.dir)).origin, 'file');
    assert.equal(inLinux('ls "$1/addons/brought"', core.dir).includes('settings.json'), false, 'a login is never packed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a newer Quint is fetched and waits for the next start', async () => {
  const quint = async () => (await online()).quint;
  await assert.rejects(core.admin.post('/v1/online/quint', {}), { status: 404 });
  await assert.rejects(core.admin.post('/v1/online/restart', {}), { status: 404 });
  serve('quint/' + VERSION);
  await refresh();
  assert.deepEqual(await quint(), { version: VERSION, offered: VERSION, ready: null });
  await assert.rejects(core.admin.post('/v1/online/quint', {}), { status: 404 });
  serve('quint/99.10');
  serve('cut/1');
  await refresh();
  await core.admin.post('/v1/online/quint', {});
  assert.match((await idle()).message, /^Quint was not updated: .*not the file/);
  assert.equal((await quint()).ready, null);
  serve('cut/0');
  await core.admin.post('/v1/online/quint', {});
  assert.equal((await idle()).message, '');
  assert.deepEqual(await quint(), { version: VERSION, offered: '99.10', ready: '99.10' });
  assert.equal(inLinux('ls -A "$1/update" && cmp "$1/update/quint.elf" "$HOME/ps5-build/music-bridge/ps5mb-lounge"', core.dir), 'quint.elf\nquint.json\n');
});

test('the tool makes a store', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qnt-')), from = join(dir, 'in'), out = join(dir, 'out');
  try {
    mkdirSync(join(from, 'a'), { recursive: true });
    for (const [f, d] of [['addon.json', '{"id":"a","name":"A","version":"1.0"}'], ['addon.elf', 'x'], ['icon.png', 'x']]) writeFileSync(join(from, 'a', f), d);
    const [a] = store(from, out, 'https://x.y/{id}-{version}/{id}.qnt');
    assert.equal(a.url, 'https://x.y/a-1.0/a.qnt');
    assert.equal(a.icon.url, 'icons/a.png');
    assert.equal(a.size, readFileSync(join(out, 'a.qnt')).length);
    assert.deepEqual(JSON.parse(readFileSync(join(out, 'catalog.json'), 'utf8')), { format: 1, addons: [a] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
