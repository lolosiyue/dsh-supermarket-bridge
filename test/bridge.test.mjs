import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BridgeServer, isSkip, sessionKey, textOf } from '../src/bridge-core.js';

const TOKEN = 'x'.repeat(48);
const call = (port, method, route, body, headers = {}, token = TOKEN) => fetch(`http://127.0.0.1:${port}${route}`, {
  method,
  headers: { 'content-type': 'application/json', 'x-bridge-token': token, ...headers },
  body: body === undefined ? undefined : JSON.stringify(body),
}).then(async (r) => ({ status: r.status, json: await r.json() }));

test('refuses missing tokens, wrong tokens and browser origins', async () => {
  const server = new BridgeServer({ token: TOKEN, port: 0 });
  const port = await server.start();
  try {
    assert.equal((await call(port, 'POST', '/chat', {}, {}, '')).status, 403);
    assert.equal((await call(port, 'POST', '/chat', {}, {}, 'y'.repeat(48))).status, 403);
    assert.equal((await call(port, 'POST', '/chat', {}, { origin: 'https://evil.example' })).status, 403);
    assert.throws(() => new BridgeServer({ token: 'short' }));
  } finally { await server.stop(); }
});

test('routes chat, event, state and hello to handlers', async () => {
  const seen = [];
  const server = new BridgeServer({ token: TOKEN, port: 0, handlers: {
    chat: async (b) => { seen.push(['chat', b.text]); return { ok: true }; },
    event: async (b) => { seen.push(['event', b.text]); return { ok: false, reason: 'unbound' }; },
    state: async (b) => { seen.push(['state', b.state.day]); return { ok: true }; },
    hello: async (b) => { seen.push(['hello', b.tools.length]); return { ok: true, bound: true }; },
  } });
  const port = await server.start();
  try {
    assert.deepEqual((await call(port, 'POST', '/hello', { tools: [{ name: 'a' }] })).json, { ok: true, bound: true });
    assert.equal(server.online, true, 'hello marks the game online');
    assert.equal((await call(port, 'POST', '/chat', { text: '你好' })).json.ok, true);
    assert.equal((await call(port, 'POST', '/event', { text: '打烊了' })).json.reason, 'unbound');
    await call(port, 'POST', '/state', { state: { day: 3 } });
    assert.deepEqual(seen, [['hello', 1], ['chat', '你好'], ['event', '打烊了'], ['state', 3]]);
    assert.equal((await call(port, 'POST', '/nope', {})).status, 404);
    const bad = await fetch(`http://127.0.0.1:${port}/chat`, { method: 'POST', headers: { 'x-bridge-token': TOKEN }, body: '{oops' });
    assert.equal(bad.status, 400);
  } finally { await server.stop(); }
});

test('long poll returns queued events immediately and waits for new ones', async () => {
  const server = new BridgeServer({ token: TOKEN, port: 0, pollMs: 2000 });
  const port = await server.start();
  try {
    server.push({ type: 'reply', text: 'one' });
    let r = await call(port, 'GET', '/poll?after=0');
    assert.equal(r.json.events.length, 1); assert.equal(r.json.next, 1);
    const started = Date.now();
    const waiting = call(port, 'GET', '/poll?after=1');
    setTimeout(() => server.push({ type: 'mood', mood: 70 }), 150);
    r = await waiting;
    assert.equal(r.json.events[0].type, 'mood');
    assert.ok(Date.now() - started < 1500, 'woken by push, not by timeout');
    r = await call(port, 'GET', '/poll?after=999');
    assert.equal(r.json.events.length, 2, 'a sequence from an older bridge restarts from zero');
    const quiet = Date.now(); r = await call(port, 'GET', '/poll?after=2');
    assert.equal(r.json.events.length, 0); assert.ok(Date.now() - quiet >= 1900, 'empty poll waits for the timeout');
  } finally { await server.stop(); }
});

test('tool calls round-trip through the game and time out safely', async () => {
  const server = new BridgeServer({ token: TOKEN, port: 0, pollMs: 500 });
  const port = await server.start();
  try {
    assert.equal((await server.callTool('inspect_shop', {})).ok, false, 'offline game refuses tools');
    await call(port, 'GET', '/poll?after=0');
    const pending = server.callTool('inspect_shop', { query: 'milk' });
    const r = await call(port, 'GET', '/poll?after=0');
    const event = r.json.events.find((e) => e.type === 'tool');
    assert.deepEqual(event.args, { query: 'milk' });
    assert.equal((await call(port, 'POST', '/tool-result', { id: event.id, ok: true, result: '牛奶 12 瓶' })).json.ok, true);
    assert.deepEqual(await pending, { ok: true, result: '牛奶 12 瓶' });
    assert.equal((await call(port, 'POST', '/tool-result', { id: event.id, ok: true })).json.reason, 'unknown-call');
    const slow = await server.callTool('inspect_shop', {}, 100);
    assert.equal(slow.ok, false);
  } finally { await server.stop(); }
});

test('helpers', () => {
  assert.ok(isSkip('SKIP') && isSkip(' skip。') && isSkip('') && !isSkip('不要 skip 我'));
  assert.equal(sessionKey('session-abc'), 'abc');
  assert.equal(textOf({ content: [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }] }), 'a\nb');
  assert.equal(textOf('plain'), 'plain');
});

test('plugin: binding, chat delivery, live board, replies, tools and permissions via a fake host', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smt-bridge-'));
  process.env.DSH_SUPERMARKET_BRIDGE_DIR = dir;
  process.env.DSH_SUPERMARKET_MOOD_FILE = path.join(dir, 'mood.json');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port: 0 }));
  fs.writeFileSync(path.join(dir, 'mood.json'), JSON.stringify({ mood: 71.4 }));
  const listeners = {}; const tools = new Map(); const followups = []; const contexts = []; const logs = [];
  const agent = {
    session: { id: 'session-s1', header: { id: 's1' } },
    followup: async (m) => {
      assert.match(contexts[0].text(), /自然的繁體中文.*不要用廣東話/, 'language is available at turn start');
      followups.push(m);
    },
    ctx: { systemPrompt: { context: (c) => { contexts.push(c); return () => {}; } } },
  };
  const ctx = {
    logger: { info: (m) => logs.push(m), error: (m) => logs.push(m), warn: (m) => logs.push(m) },
    on: (name, fn) => { listeners[name] = fn; return () => delete listeners[name]; },
    get: (key) => key === 'sessionController'
      ? { resolveAgent: async (id) => (id === 's1' ? { agent } : { error: new Error('nope') }) }
      : key === 'sessions' ? { flush: async () => true } : undefined,
    tools: { register: (t) => { tools.set(t.name, t); return () => tools.delete(t.name); } },
  };
  const { apply } = await import('../src/index.js?case=' + Date.now());
  const dispose = await apply(ctx);
  try {
    const token = fs.readFileSync(path.join(dir, 'token'), 'utf8');
    assert.ok(token.length >= 32, 'token file created');
    const port = Number(logs.map((m) => /127\.0\.0\.1:(\d+)/.exec(m)?.[1]).find(Boolean));
    assert.ok(port > 0, 'listening port logged');
    const req = (route, body, method = 'POST') => call(port, method, route, body, {}, token);

    assert.equal((await req('/chat', { text: '在嗎' })).json.reason, 'unbound', 'unbound chat is refused with a reason');
    assert.equal((await tools.get('supermarket_bind_session').execute({}, { agent })).ok, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).sessionId, 's1');

    const hello = await req('/hello', { tools: [
      { name: 'inspect_shop', description: 'look', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
      { name: 'Bad-Name!', description: 'rejected' },
    ] });
    assert.deepEqual(hello.json, { ok: true, bound: true });
    assert.ok(tools.has('supermarket_inspect_shop') && !tools.has('supermarket_Bad-Name!'), 'only well-formed game tools are registered');

    assert.equal((await req('/chat', { text: '幫我補牛奶', player: '誠' })).json.ok, true);
    assert.equal(followups.length, 1);
    assert.equal(followups[0].source.kind, 'user', 'player chat is a human message so it is remembered');
    assert.match(followups[0].content[0].text, /超市遊戲聊天框，誠）幫我補牛奶/);
    assert.equal(contexts.length, 1, 'live board attached once');
    assert.equal(contexts[0].interpolate, false);

    assert.equal((await req('/event', { text: '店打烊了' })).json.ok, true);
    assert.equal(followups[1].source.kind, 'supermarket-event', 'game events are not human messages');
    assert.match(followups[1].content[0].text, /SKIP/);

    assert.doesNotMatch(contexts[0].text(), /目前遊戲狀態|相處紀錄/, 'no fabricated state before first snapshot');
    assert.doesNotMatch(followups[0].content[0].text, /超市對話用語/, 'no instructions in player history');
    await req('/state', { state: { day: 4, open: false } });
    assert.match(contexts[0].text(), /"day":4/);
    assert.match(contexts[0].text(), /自然的繁體中文.*不要用廣東話/, 'live context covers proactive turns');
    const later = Date.now() + 121000;
    const clock = t.mock.method(Date, 'now', () => later);
    try { assert.equal(contexts[0].text(), '', 'language scope expires with the game'); }
    finally { clock.mock.restore(); }

    // Replies: last assistant text of a completed turn in the bound session only; SKIP is swallowed.
    const on = listeners['session/event'];
    on({ id: 'session-s1' }, { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '[happy] 好啊' }] } } });
    on({ id: 'session-s1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    on({ id: 'session-s1' }, { type: 'assistant/message', data: { turn: 2, message: 'SKIP' } });
    on({ id: 'session-s1' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
    on({ id: 'session-other' }, { type: 'assistant/message', data: { turn: 1, message: 'elsewhere' } });
    on({ id: 'session-other' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    on({ id: 'session-s1' }, { type: 'assistant/message', data: { turn: 3, message: 'cut' } });
    on({ id: 'session-s1' }, { type: 'turn/end', data: { turn: 3, reason: { kind: 'interrupted' } } });
    const polled = await req('/poll?after=0', undefined, 'GET');
    assert.deepEqual(polled.json.events.filter((e) => e.type === 'reply').map((e) => e.text), ['[happy] 好啊']);

    // Tool forwarding: bound session only, result comes back from the game.
    const outside = await tools.get('supermarket_inspect_shop').execute({}, { agent: { session: { id: 'other' } } });
    assert.equal(outside.ok, false);
    const running = tools.get('supermarket_inspect_shop').execute({ query: 'milk' }, { agent });
    let toolEvent;
    for (let i = 0; i < 20 && !toolEvent; i++) {
      const r = await req('/poll?after=' + polled.json.next, undefined, 'GET');
      toolEvent = r.json.events.find((e) => e.type === 'tool');
    }
    assert.equal(toolEvent.name, 'inspect_shop');
    await req('/tool-result', { id: toolEvent.id, ok: true, result: '牛奶剩 2 瓶' });
    assert.deepEqual(await running, { ok: true, text: '牛奶剩 2 瓶' });

    // Permissions: allowed in the bound session, denied elsewhere, other tools untouched.
    const pre = listeners['tools/pre-execute'];
    assert.equal((await pre({ name: 'supermarket_inspect_shop', agent }, () => 'next')).kind, 'allow');
    assert.equal((await pre({ name: 'supermarket_inspect_shop', agent: { session: { id: 'other' } } }, () => 'next')).kind, 'deny');
    assert.equal(await pre({ name: 'bash', agent }, () => 'next'), 'next');
    assert.equal((await pre({ name: 'supermarket_bind_session', agent: { session: { id: 'other' } } }, () => 'next')).kind, 'allow');
  } finally {
    await dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
