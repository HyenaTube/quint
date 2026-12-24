// SPDX-License-Identifier: GPL-3.0-or-later
// Tiny API client shared by the mocks and tests. Node built-ins only.
export class ApiError extends Error {
  constructor(status, body) {
    super(`${status} ${body?.error?.code}: ${body?.error?.message}`);
    this.status = status;
    this.code = body?.error?.code;
  }
}

export class Client {
  constructor(url, token) { this.url = url; this.token = token; }

  async raw(method, path, body, signal) {
    const headers = { Authorization: `Bearer ${this.token}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(this.url + path, { method, headers, signal, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  }
  async call(method, path, body, signal) {
    const r = await this.raw(method, path, body, signal);
    if (r.status >= 400) throw new ApiError(r.status, r.body);
    return r.body;
  }
  get(path, signal) { return this.call('GET', path, undefined, signal); }
  put(path, body) { return this.call('PUT', path, body); }
  post(path, body) { return this.call('POST', path, body); }
  delete(path) { return this.call('DELETE', path); }

  /** Opens a WebSocket and resolves once it is connected. */
  socket(path) {
    return new Promise((ok, fail) => {
      const ws = new WebSocket(this.url.replace('http', 'ws') + path, { headers: { Authorization: `Bearer ${this.token}` } });
      ws.binaryType = 'arraybuffer';
      ws.addEventListener('open', () => ok(ws), { once: true });
      ws.addEventListener('error', () => fail(new Error(`cannot open ${path}`)), { once: true });
    });
  }
}
