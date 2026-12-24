// SPDX-License-Identifier: GPL-3.0-or-later
// Draws every icon.svg as a 512x512 PNG with headless Edge (Windows).   node tools/make-icons.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const files = ['console/quint/icon.svg', ...readdirSync('addons/icons').filter((f) => f.endsWith('.svg')).map((f) => 'addons/icons/' + f)];
const profile = mkdtempSync(join(tmpdir(), 'icons-')), wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
const edge = spawn('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', ['--headless=new', '--remote-debugging-port=9334', '--user-data-dir=' + profile, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
let page;
for (let i = 0; i < 80 && !page; i++) { await wait(400); page = await fetch('http://127.0.0.1:9334/json').then((r) => r.json()).then((l) => l.find((x) => x.type === 'page')).catch(() => null); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((ok) => { ws.onopen = ok; });
let n = 0;
const open = {};
ws.onmessage = (m) => { const d = JSON.parse(m.data); open[d.id]?.(d.result); };
const cdp = (method, params) => new Promise((ok) => { open[++n] = ok; ws.send(JSON.stringify({ id: n, method, params })); });
await cdp('Emulation.setDeviceMetricsOverride', { width: 512, height: 512, deviceScaleFactor: 1, mobile: false });
for (const f of files) {
  await cdp('Runtime.evaluate', { expression: 'document.body.style.margin = 0; document.body.innerHTML = ' + JSON.stringify(readFileSync(f, 'utf8')) });
  const out = f === files[0] ? 'console/quint/icon0.png' : f.replace('.svg', '.png');
  writeFileSync(out, Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  console.log(out);
}
edge.kill();
await wait(800);
try { rmSync(profile, { recursive: true, force: true }); } catch {}
process.exit(0);
