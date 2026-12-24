// SPDX-License-Identifier: GPL-3.0-or-later
// Starts the core (through WSL on Windows) and checks answers against api/openapi.json.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Client } from '../mock/client.mjs';

const windows = process.platform === 'win32';
// PS5MB_CORE overrides the path of the binary (as seen from Linux).
const launcher = '"${PS5MB_CORE:-$HOME/ps5-build/music-bridge/ps5mb-core}" "$@"';
const linux = (script, args) => (windows ? ['wsl.exe', ['-d', 'Ubuntu', '--exec', 'bash', '-c', script, 'bash', ...args]] : ['bash', ['-c', script, 'bash', ...args]]);

/** Runs a script in Linux and returns its output. */
export function inLinux(script, ...args) {
  const [file, argv] = linux(script, args);
  return execFileSync(file, argv, { encoding: 'utf8', env: { ...process.env, WSL_UTF8: '1' } });
}
export const listRoutes = () => inLinux(launcher, '--list-routes').trim().split(/\r?\n/);

export async function startCore(...options) {
  const dir = `/tmp/ps5mb-test-${randomBytes(6).toString('hex')}`;
  const [file, argv] = linux(`exec ${launcher}`, ['--data-dir', dir, '--port', '0', '--exit-with-stdin', ...options]);
  const child = spawn(file, argv, { stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = new Promise((ok) => child.once('exit', (code, signal) => ok({ code, signal })));
  await new Promise((ok, fail) => {
    let text = '';
    child.stdout.on('data', (d) => { text += d; if (text.includes('\n')) ok(); });
    child.once('error', fail);
    exited.then((r) => fail(new Error(`core ended at start: ${JSON.stringify(r)}. Build it first: make`)));
  });
  const keys = JSON.parse(inLinux('cat "$1/keys.json"', dir));
  // WSL needs a moment before it forwards a new port to Windows.
  for (let i = 0; ; i++) {
    try { await fetch(keys.url, { signal: AbortSignal.timeout(2000) }); break; } catch (e) {
      if (i === 40) throw new Error(`cannot reach the core at ${keys.url}`, { cause: e });
      await new Promise((ok) => setTimeout(ok, 100));
    }
  }
  return {
    keys, dir,
    admin: new Client(keys.url, keys.adminKey),
    card: new Client(keys.url, keys.cardKey),
    async stop() {
      child.stdin.end();
      const r = await exited;
      // rmdir, not rm -r: it fails if the core left anything behind.
      inLinux('rmdir "$1"', dir);
      if (r.code !== 0) throw new Error(`core ended with ${JSON.stringify(r)}`);
    },
  };
}

export const spec = JSON.parse(readFileSync(new URL('../api/openapi.json', import.meta.url), 'utf8'));

const handled = new Set(['$ref', 'type', 'enum', 'const', 'oneOf', 'required', 'properties', 'additionalProperties', 'items', 'minimum', 'maximum',
  'minLength', 'maxLength', 'maxItems', 'pattern', 'description', 'default', 'x-capability']);
const kind = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

/** Checks a value against the subset of JSON Schema the spec uses. Returns a list of problems. */
export function problems(value, schema, at = '$') {
  // An unhandled keyword would silently check nothing.
  for (const k of Object.keys(schema)) if (!handled.has(k)) throw new Error(`schema keyword ${k} is not handled`);
  if (schema.$ref) return problems(value, schema.$ref.slice(2).split('/').reduce((o, k) => o[k], spec), at);
  const out = [];
  const bad = (why) => out.push(`${at}: ${why}`);
  if (schema.type) {
    const ok = [schema.type].flat().some((t) => (t === 'integer' ? Number.isInteger(value) : t === kind(value)));
    if (!ok) return [`${at}: ${JSON.stringify(value)} is not ${schema.type}`];
  }
  if (schema.enum && !schema.enum.includes(value)) bad(`${JSON.stringify(value)} is not allowed`);
  if ('const' in schema && schema.const !== value) bad(`must be ${JSON.stringify(schema.const)}`);
  if (schema.oneOf) {
    const each = schema.oneOf.map((s) => problems(value, s, at));
    const hits = each.filter((p) => !p.length).length;
    if (hits !== 1) bad(`matches ${hits} of oneOf: ${each.flat().join('; ')}`);
  }
  if (typeof value === 'number') {
    if (value < schema.minimum) bad('too small');
    if (value > schema.maximum) bad('too large');
  }
  if (typeof value === 'string') {
    const n = [...value].length;
    if (n < schema.minLength || n > schema.maxLength) bad('wrong length');
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) bad('wrong pattern');
  }
  if (Array.isArray(value)) {
    if (value.length > schema.maxItems) bad('too many items');
    if (schema.items) value.forEach((v, i) => out.push(...problems(v, schema.items, `${at}[${i}]`)));
  } else if (kind(value) === 'object') {
    for (const k of schema.required ?? []) if (!(k in value)) bad(`${k} is missing`);
    for (const [k, v] of Object.entries(value)) {
      if (schema.properties?.[k]) out.push(...problems(v, schema.properties[k], `${at}.${k}`));
      else if (schema.additionalProperties === false) bad(`${k} is not in the schema`);
    }
  }
  return out;
}

/** Makes a client that checks every request it sends and every answer against the spec. */
export function checked(client, seen = new Set()) {
  const raw = client.raw.bind(client);
  client.raw = async (method, path, body, signal) => {
    const parts = path.split('?')[0].split('/');
    const template = Object.keys(spec.paths).find((p) => { const t = p.split('/'); return t.length === parts.length && t.every((s, i) => s.startsWith('{') || s === parts[i]); });
    const op = spec.paths[template]?.[method.toLowerCase()];
    if (!op) throw new Error(`${method} ${path} is not in the spec`);
    const r = await raw(method, path, body, signal);
    const answer = op.responses[r.status] ?? spec.components.responses.Error;
    const schema = answer.content?.['application/json'].schema;
    const wrong = schema ? problems(r.body, schema) : r.body === null ? [] : ['a body where none is documented'];
    if (r.status >= 500 && r.status !== 503) wrong.push(`status ${r.status}`);
    if (r.status < 300) {
      seen.add(`${method} ${template}`);
      const input = op.requestBody?.content['application/json'].schema;
      if (input) wrong.push(...problems(body, input, 'request'));
    }
    if (wrong.length) throw new Error(`${method} ${path} -> ${r.status} does not match the spec:\n${wrong.join('\n')}`);
    return r;
  };
  return client;
}
