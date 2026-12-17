// bridge-core.js — loopback HTTP transport between the Supermarket Together mod and DeepSeek Harness.
// No harness APIs here, so it can be tested with plain Node.
//
//   mod → bridge   POST /hello /chat /event /state /tool-result   (JSON, x-bridge-token)
//   bridge → mod   GET  /poll?live=1 then /poll?after=<seq>        (long poll, ≤25 s)
//
// Only 127.0.0.1 is bound, every request needs the shared token, and any request carrying an
// Origin header is refused so a web page in a browser cannot drive the game or the companion.

import http from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';

export const MAX_BODY = 64 * 1024;
export const POLL_MS = 25_000;
export const TOOL_TIMEOUT_MS = 30_000;
export const ONLINE_MS = 40_000;
export const QUEUE_LIMIT = 200;

export class BridgeServer {
  constructor({ token, host = '127.0.0.1', port = 18791, handlers = {}, now = () => Date.now(), log = () => {}, pollMs = POLL_MS }) {
    if (typeof token !== 'string' || token.length < 16) throw new Error('bridge token must be at least 16 characters');
    this.token = Buffer.from(token);
    this.host = host;
    this.port = port;
    this.handlers = handlers;
    this.now = now;
    this.log = log;
    this.pollMs = pollMs;
    this.seq = 0;
    this.stream = randomUUID();
    this.queue = [];
    this.waiters = new Set();
    this.pending = new Map();
    this.lastPoll = 0;
    this.server = null;
  }

  get online() { return this.lastPoll > 0 && this.now() - this.lastPoll < ONLINE_MS; }

  start() {
    this.server = http.createServer((req, res) => { void this.route(req, res); });
    this.server.keepAliveTimeout = 5_000;
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.off('error', reject);
        this.port = this.server.address().port;
        resolve(this.port);
      });
    });
  }

  async stop() {
    for (const wake of this.waiters) wake();
    this.waiters.clear();
    for (const [, entry] of this.pending) { clearTimeout(entry.timer); entry.resolve({ ok: false, result: '橋接已關閉' }); }
    this.pending.clear();
    if (!this.server) return;
    const server = this.server; this.server = null;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  // Queue an event for the mod and wake any long poll.
  push(event) {
    this.seq += 1;
    this.queue.push({ ...event, seq: this.seq });
    while (this.queue.length > QUEUE_LIMIT) this.queue.shift();
    for (const wake of this.waiters) wake();
    this.waiters.clear();
    return this.seq;
  }

  // Ask the mod to run a game tool and wait for its result.
  callTool(name, args, timeoutMs = TOOL_TIMEOUT_MS) {
    if (!this.online) return Promise.resolve({ ok: false, result: '遊戲目前沒有連線' });
    const id = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.pending.delete(id); resolve({ ok: false, result: '遊戲沒有在時限內回應，未確認是否執行' }); }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, timer });
      this.push({ type: 'tool', id, name, args: args ?? {} });
    });
  }

  authorized(req) {
    if (req.headers.origin) return false;
    const given = Buffer.from(String(req.headers['x-bridge-token'] ?? ''));
    return given.length === this.token.length && timingSafeEqual(given, this.token);
  }

  async route(req, res) {
    try {
      if (!this.authorized(req)) return send(res, 403, { ok: false, reason: 'forbidden' });
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/poll') return await this.poll(url, req, res);
      if (req.method !== 'POST') return send(res, 404, { ok: false, reason: 'not-found' });
      const body = await readJson(req);
      if (body === undefined) return send(res, 400, { ok: false, reason: 'bad-json' });
      if (url.pathname === '/tool-result') return send(res, 200, this.toolResult(body));
      const handler = { '/hello': 'hello', '/chat': 'chat', '/event': 'event', '/state': 'state' }[url.pathname];
      if (!handler) return send(res, 404, { ok: false, reason: 'not-found' });
      if (handler === 'hello' || handler === 'state') this.lastPoll = Math.max(this.lastPoll, this.now());
      const result = await (this.handlers[handler]?.(body) ?? { ok: false, reason: 'unsupported' });
      return send(res, 200, result ?? { ok: true });
    } catch (error) {
      this.log(`[dsh-supermarket-bridge] request failed: ${error?.message ?? error}`);
      return send(res, 500, { ok: false, reason: 'error' });
    }
  }

  async poll(url, req, res) {
    this.lastPoll = this.now();
    // A new game starts at the tail. Do not consume the queue: an existing
    // connection may still be retrying an interrupted request from its own cursor.
    if (url.searchParams.get('live') === '1') {
      return send(res, 200, { ok: true, stream: this.stream, next: this.seq, events: [] });
    }
    let after = Number(url.searchParams.get('after') ?? 0);
    const stream = url.searchParams.get('stream');
    if (stream && stream !== this.stream) after = 0;
    if (!Number.isFinite(after) || after < 0 || after > this.seq) after = 0; // a restarted bridge starts a new sequence
    const ready = () => this.queue.filter((event) => event.seq > after);
    if (ready().length === 0) {
      await new Promise((resolve) => {
        const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve(); };
        const timer = setTimeout(done, this.pollMs);
        this.waiters.add(done);
        res.once('close', done);
      });
    }
    this.lastPoll = this.now();
    if (res.writableEnded || res.destroyed) return;
    // Do not dispatch a completed or expired job again after a network interruption.
    const events = ready().filter((event) => event.type !== 'tool' || this.pending.has(event.id));
    send(res, 200, { ok: true, stream: this.stream, next: this.seq, events });
  }

  toolResult(body) {
    const entry = this.pending.get(String(body?.id ?? ''));
    if (!entry) return { ok: false, reason: 'unknown-call' };
    this.pending.delete(String(body.id));
    clearTimeout(entry.timer);
    entry.resolve({ ok: body.ok === true, result: String(body.result ?? '').slice(0, 20_000) });
    return { ok: true };
  }
}

function send(res, status, value) {
  if (res.writableEnded || res.destroyed) return;
  const text = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

function readJson(req) {
  return new Promise((resolve) => {
    const chunks = []; let size = 0; let failed = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { failed = true; req.destroy(); resolve(undefined); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      try { resolve(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { resolve(undefined); }
    });
    req.on('error', () => resolve(undefined));
  });
}

// SKIP means "nothing worth saying" for event notices; never forward it to the game.
export function isSkip(text) {
  const value = String(text ?? '').trim().replace(/^[\s"'「」.。!！]+|[\s"'「」.。!！]+$/g, '');
  return value === '' || value.toUpperCase() === 'SKIP';
}

export function sessionKey(value) {
  const text = String(value ?? '').trim();
  return text.startsWith('session-') ? text.slice('session-'.length) : text;
}

export function textOf(message) {
  for (const node of [message, message?.content]) {
    if (!node) continue;
    if (typeof node === 'string') return node;
    if (Array.isArray(node)) {
      const parts = node.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text);
      if (parts.length) return parts.join('\n');
    }
  }
  return '';
}
