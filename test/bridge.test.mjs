import test from 'node:test';
import { traditional } from '../src/traditional.js';
import { brief, guideFor, frequentNames } from '../src/handbook.js';
import { areas, storage, products } from '../src/market-guide.js';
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

test('new subscribers skip old events, existing polls resume, identical fresh replies still arrive', async () => {
  const server = new BridgeServer({ token: TOKEN, port: 0, pollMs: 5000 });
  const port = await server.start();
  try {
    const attach = async () => (await call(port, 'GET', '/poll?live=1&after=0')).json;
    const empty = await attach();
    assert.equal(empty.next, 0);
    assert.deepEqual(empty.events, []);
    server.push({ type: 'reply', text: '早安' });
    server.push({ type: 'mood', mood: 75 });
    const fresh = await attach();
    assert.equal(fresh.next, 2);
    assert.deepEqual(fresh.events, []);
    assert.equal(fresh.stream, empty.stream);
    server.push({ type: 'reply', text: '早安' });
    const poll = async (cursor) => (await call(port, 'GET', '/poll?stream=' + cursor.stream + '&after=' + cursor.next)).json;
    assert.deepEqual((await poll(fresh)).events.map(e => e.seq), [3]);
    assert.deepEqual((await poll(empty)).events.map(e => e.seq), [1,2,3]);
    assert.deepEqual((await poll({stream:'old-server',next:2})).events.map(e => e.seq), [1,2,3]);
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
    const retry = await call(port, 'GET', '/poll?after=0');
    assert.deepEqual(retry.json.events, [], 'completed and timed-out jobs are never dispatched again');
    assert.equal(retry.json.next, 2);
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
    assert.match(contexts[0].text(), /#48 鋁箔包牛奶/);
    assert.doesNotMatch(followups[0].content[0].text, /C06|規劃師/);
    assert.doesNotMatch(contexts[0].text(), /#M29 /);
    listeners['session/event']({id:'other'}, {type:'user/message',data:{content:'可樂'}});
    assert.doesNotMatch(contexts[0].text(), /#54 可樂6入組/);
    listeners['session/event']({id:'s1'}, {type:'user/message',data:{content:[{type:'text',text:'如何解鎖配方？'}]}});
    assert.match(contexts[0].text(), /research.*送一件/);
    assert.doesNotMatch(contexts[0].text(), /#48 鋁箔包牛奶/);
    listeners['session/event']({id:'s1'}, {type:'user/message',data:{source:{kind:'schedule'},content:'幫我拿一箱牛奶'}});
    assert.doesNotMatch(contexts[0].text(), /#48 鋁箔包牛奶/);

    assert.equal((await req('/event', { text: '店打烊了' })).json.ok, true);
    assert.equal(followups[1].source.kind, 'supermarket-event', 'game events are not human messages');
    assert.match(followups[1].content[0].text, /SKIP/);

    assert.doesNotMatch(contexts[0].text(), /目前遊戲狀態|相處紀錄/, 'no fabricated state before first snapshot');
    assert.doesNotMatch(followups[0].content[0].text, /超市對話用語/, 'no instructions in player history');
    await req('/state', { state: { day: 4, open: false } });
    assert.match(contexts[0].text(), /"day":4/);
    assert.match(contexts[0].text(), /自然的繁體中文.*不要用廣東話/, 'live context covers proactive turns');
    const old = Date.now() + 16000;
    const pause = t.mock.method(Date, 'now', () => old);
    try { assert.doesNotMatch(contexts[0].text(), /"day":4/, 'old state not presented as live'); }
    finally { pause.mock.restore(); }
    const later = Date.now() + 121000;
    const clock = t.mock.method(Date, 'now', () => later);
    try { assert.equal(contexts[0].text(), '', 'language scope expires with the game'); }
    finally { clock.mock.restore(); }

    // Replies: last assistant text of a completed turn in the bound session only; SKIP is swallowed.
    const on = listeners['session/event'];
    on({ id: 'session-s1' }, { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '[happy] 绿茶饮料已经补好了。' }] } } });
    on({ id: 'session-s1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    on({ id: 'session-s1' }, { type: 'assistant/message', data: { turn: 2, message: 'SKIP' } });
    on({ id: 'session-s1' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
    on({ id: 'session-other' }, { type: 'assistant/message', data: { turn: 1, message: 'elsewhere' } });
    on({ id: 'session-other' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    on({ id: 'session-s1' }, { type: 'assistant/message', data: { turn: 3, message: 'cut' } });
    on({ id: 'session-s1' }, { type: 'turn/end', data: { turn: 3, reason: { kind: 'interrupted' } } });
    const polled = await req('/poll?after=0', undefined, 'GET');
    assert.deepEqual(polled.json.events.filter((e) => e.type === 'reply').map((e) => e.text), ['[happy] 綠茶飲料已經補好了。']);

    // Tool forwarding: bound session only, result comes back from the game.
    const outside = await tools.get('supermarket_inspect_shop').execute({}, { agent: { session: { id: 'other' } } });
    assert.equal(outside.ok, false);
    const running = tools.get('supermarket_inspect_shop').execute({ query: 'milk' }, { agent });
    const duplicate = tools.get('supermarket_inspect_shop').execute({ query: 'milk' }, { agent });
    let toolEvent;
    for (let i = 0; i < 20 && !toolEvent; i++) {
      const r = await req('/poll?after=' + polled.json.next, undefined, 'GET');
      assert.ok(r.json.events.filter(e=>e.type==='tool').length<=1,'identical in-flight reads share one request');
      toolEvent = r.json.events.find((e) => e.type === 'tool');
    }
    assert.equal(toolEvent.name, 'inspect_shop');
    await req('/tool-result', { id: toolEvent.id, ok: true, result: '牛奶剩 2 瓶' });
    assert.deepEqual(await running, { ok: true, text: '牛奶剩 2 瓶' });
    assert.deepEqual(await duplicate, { ok: true, text: '牛奶剩 2 瓶' });
    const fresh = tools.get('supermarket_inspect_shop').execute({ query: 'milk' }, { agent });
    const next = await req('/poll?after=' + polled.json.next, undefined, 'GET');
    const changed = next.json.events.find(e=>e.type==='tool' && e.id!==toolEvent.id);
    assert.ok(changed,'no reuse of completed inventory lookup');
    await req('/tool-result', {id:changed.id,ok:true,result:'剩 1 瓶'});
    assert.equal((await fresh).text,'剩 1 瓶');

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

test('handbook gives compact, topic-specific help without calling a game or repeating user input', () => {
  assert.ok(brief.length<500);
  for(const text of ['早安','辛苦啦','在嗎','現在幾點','這是我隨便寫的文字'])assert.equal(guideFor(text),'');
  assert.match(guideFor('把手上的這箱放到我指的貨架'), /following.*place_box.*selected/);
  assert.match(guideFor('有標籤架要怎麼擺'), /清空留標/);
  assert.match(guideFor('研究機台如何用'), /解鎖通知/);
  assert.match(guideFor('每天巡店'), /morning_patrol/);
  assert.match(guideFor('我們一起幾天了'), /days_together/);
  assert.match(guideFor('F 區有什麼'), /F區 水與飲品（27款）/);
  assert.match(guideFor('這是私人文字，我要拿一箱牛奶'), /#48 鋁箔包牛奶/);
  assert.doesNotMatch(guideFor('這是私人文字，我要拿一箱牛奶'), /私人文字/);
  assert.equal(frequentNames([{product:1},{product:48}]),'#1 瓶裝水、#48 鋁箔包牛奶');
  assert.match(guideFor('我想要可樂'), /#54 可樂6入組[\s\S]*#58 可樂瓶/);
  assert.doesNotMatch(guideFor('幫我拿一箱可樂瓶'), /#54 /);
  assert.match(guideFor('衛生紙'), /#75 [\s\S]*#80 /);
  assert.match(guideFor('綠茶飲料'), /#230 /);
  assert.doesNotMatch(guideFor('綠茶飲料'), /#140 /);
  assert.match(guideFor('瓶裝水放在哪裡'), /F-01.1 倉C01.1 備料I01.3/);
  assert.match(guideFor('water bottle'), /#1 瓶裝水/);
  assert.match(guideFor('C01.1'), /#1 瓶裝水/);
  assert.match(guideFor('F製-01.1'), /#M29 綜合果汁/);
  assert.match(guideFor('M01'), /D04 自製有標籤/);
  assert.match(guideFor('生產袋 A'), /#333 .*不上架 倉I05.1/);
  assert.ok(guideFor('C01 E03 F區 倉庫 網購 排班 研究 值班 取貨 報告').length<=1180);
});

test('all planned products, departments, proposed warehouse locations and slots resolve locally', () => {
  assert.equal(Object.keys(areas).length,21);
  assert.equal(Object.keys(storage).length,66);
  assert.equal(products.length,384);
  assert.equal(new Set(products.map(row=>row[7])).size,384);
  assert.equal(products.filter(row=>row[8]).length,40);
  assert.equal(products.filter(row=>row[6]).length,378);
  for(const [key,zh,en,zone,section,kind,sale,home,backup] of products){
    assert.ok(areas[zone] && zh && en && section && kind);
    assert.equal(!sale,zone==='X');
    assert.ok(guideFor('#'+key).includes('#'+key+' '+zh+' '),key);
    assert.ok(guideFor(zh).includes('#'+key+' '+zh+' '),zh);
    assert.ok(guideFor(en).includes('#'+key+' '+zh+' '),en);
    for(const addr of [home,backup].filter(Boolean)){
      const [code,slot]=addr.split('.');
      assert.ok(storage[code] && +slot>0 && +slot<=10);
      assert.ok(guideFor(addr).includes('#'+key+' '+zh+' '),addr);
    }
  }
});

test('Traditional output and lookup preserve a player name, IDs and tool syntax', () => {
  assert.equal(traditional('[happy] 小苏，货架整理好了，仓库里还有瓶装水。F7 #1','小苏'),
    '[happy] 小苏，貨架整理好了，倉庫裡還有瓶裝水。F7 #1');
  assert.equal(traditional('准备补货，面粉、面包、饼干和自制饮料。'),'準備補貨，麵粉、麵包、餅乾和自製飲料。');
  assert.equal(traditional('同事已經在整理貨架，請等她回來。'),'同事已經在整理貨架，請等她回來。');
  assert.match(guideFor('瓶装水'),/#1 瓶裝水/);
  assert.match(guideFor('怎么整理混架和货架'),/架體不動/);
});
