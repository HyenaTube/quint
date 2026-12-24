// SPDX-License-Identifier: GPL-3.0-or-later
// Updates without asking: Quint and its own addons, but never while they play and never those of others.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { inLinux, startCore } from './harness.mjs';

const linux = (script, args, stdio) => (process.platform === 'win32' ? spawn('wsl.exe', ['-d', 'Ubuntu', '--exec', 'bash', '-c', script, 'bash', ...args], { stdio }) : spawn('bash', ['-c', script, 'bash', ...args], { stdio }));
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
let core, server, url;
const serve = (what) => inLinux('exec python3 -I -c "import sys,urllib.request as u;u.urlopen(sys.argv[1]).read()" "$1"', `${url}/set/${what}`);
const version = async (id) => (await core.admin.get('/v1/packages')).packages.find((p) => p.id === id)?.installedVersion;
async function until(what, check) { for (const end = Date.now() + 15000; Date.now() < end; await wait(100)) if (await check()) return; assert.fail(what); }

before(async () => {
  server = linux('exec python3 -I -c "$1" "$HOME/ps5-build/music-bridge/ps5mb-lounge"', [readFileSync(new URL('store.py', import.meta.url), 'utf8')], ['pipe', 'pipe', 'inherit']);
  url = `http://127.0.0.1:${await new Promise((ok) => server.stdout.once('data', (d) => ok(Number(String(d)))))}`;
  serve('version/1.2');
  serve('quint/99.1');
  core = await startCore('--check-after-ms', '3000');
  inLinux(`mkdir -p "$1/online" "$1/addons/lounge" "$1/addons/theirs" "$1/store/bundled" "$1/addons/bundled"
cp "$HOME/ps5-build/music-bridge/addon-online" "$1/online/real"
printf "#!/bin/sh\\nQUINT_TEST_STORE=%s exec \\"$1/online/real\\" \\"\\$@\\"\\n" "$2" > "$1/online/helper.elf"; chmod +x "$1/online/helper.elf"
for i in addons/lounge addons/theirs addons/bundled store/bundled; do cp "$HOME/ps5-build/music-bridge/ps5mb-lounge" "$1/$i/addon.elf"; done
printf '{"id":"lounge","name":"Lounge","version":"1.1"}' > "$1/addons/lounge/addon.json"
printf '{"id":"theirs","name":"Theirs","version":"0.1","origin":"https://x.y/catalog.json"}' > "$1/addons/theirs/addon.json"
printf '{"id":"bundled","name":"Bundled","version":"1.0"}' > "$1/addons/bundled/addon.json"
printf '{"id":"bundled","name":"Bundled","version":"1.1"}' > "$1/store/bundled/addon.json"`, core.dir, `${url}/good/catalog.json`);
});
after(async () => {
  inLinux('rm -rf "$1/online" "$1/store" "$1/addons" "$1/update"', core.dir);
  server.stdin.end();
  await wait(1500);
  await core.stop();
});

test('everything that is due, and nothing else', async () => {
  await until('the one that came with Quint', async () => await version('bundled') === '1.1');
  await until('the one in the online store', async () => await version('lounge') === '1.2');
  await until('Quint', async () => (await core.admin.get('/v1/online')).quint.ready === '99.1');
  assert.equal(await version('theirs'), '0.1', 'from another store');
  assert.equal((await core.admin.get('/v1/online')).message, '');
});
