// dsh-supermarket-bridge — makes the Supermarket Together game one more chat channel of the
// companion who already lives in this DeepSeek Harness (persona, memory, mood and diary stay in
// dsh-agent-soul). The mod is only her body in the game: it shows replies in the game chat, moves
// her face, and runs game tools behind its own safety checks.
//
// Flow (pattern taken from dsh-fish-buddy / watch-together):
//   game chat  → POST /chat  → agent.followup({source:{kind:'user'}})   (remembered like IM chat)
//   game event → POST /event → agent.followup({source:{kind:'supermarket-event'}}) (not memorized)
//   turn/end in the bound session → reply pushed to the game (also her proactive lines)
//   supermarket_* tools → forwarded to the game, allowed without prompts only in the bound session

import fs from 'node:fs';
import { Initiative } from './initiative.js';
import { traditional } from './traditional.js';
import { brief, guideFor, frequentNames } from './handbook.js';
import { ShopMemory, validShop, atomicJson } from './shop-memory.js';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { BridgeServer, isSkip, sessionKey, textOf } from './bridge-core.js';

export const name = 'dsh-supermarket-bridge';
// Only `tools` is a hard dependency; anything else is read with ctx.get so a missing service
// degrades the plugin instead of keeping the host stuck in "loading".
export const inject = ['tools'];

// Overrides exist for tests; the defaults are what the mod expects.
const DIR = process.env.DSH_SUPERMARKET_BRIDGE_DIR || path.join(os.homedir(), '.dsh', 'plugin-data', 'dsh-supermarket-bridge');
const CONFIG = path.join(DIR, 'config.json');
const TOKEN = path.join(DIR, 'token');
const MOOD = process.env.DSH_SUPERMARKET_MOOD_FILE || path.join(os.homedir(), '.dsh', 'agents', 'mood', 'global.json');
const PREFIX = 'supermarket_';
const BIND_TOOL = PREFIX + 'bind_session';
const MEMORY_TOOL = PREFIX + 'memory';
const STATE_FRESH_MS = 120_000;
const LIVE_WINDOW_MS = 15_000; // three missed five-second snapshots
const READS = new Set(['inspect_shop','inspect_staff','inspect_zones','inspect_planner']);

// DSH keeps plugin logs in memory only, so load results also go to status.json for troubleshooting.
const STATUS = path.join(DIR, 'status.json');
function status(value) {
  try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(STATUS, JSON.stringify({ ...value, pid: process.pid, at: new Date().toISOString() }, null, 2), 'utf8'); } catch { /* best effort */ }
}
// Written at import time, before the host decides whether to call apply().
status({ phase: 'imported' });

export async function apply(ctx) {
  status({ phase: 'applying' });
  try {
    const dispose = await withTimeout(start(ctx), 15_000);
    return async () => { await dispose(); status({ phase: 'stopped' }); };
  } catch (error) {
    const hint = error?.code === 'EACCES' || error?.code === 'EADDRINUSE'
      ? 'Port unavailable (Windows may reserve it for Hyper-V/WSL: netsh interface ipv4 show excludedportrange protocol=tcp). Set "port" in config.json and the mod HarnessUrl to a free port.'
      : undefined;
    status({ phase: 'failed', error: String(error?.stack ?? error).slice(0, 2000), hint });
    try { ctx?.logger?.error?.(`[${name}] failed to load: ${error?.stack ?? error}`); } catch { /* ignore */ }
    return () => {};
  }
}

async function start(ctx) {
  const log = (message) => { try { ctx?.logger?.info?.(`[${name}] ${message}`); } catch { /* ignore */ } };
  fs.mkdirSync(DIR, { recursive: true });
  const settings = { port: 18791, sessionId: '', ...readJson(CONFIG) };
  const token = readToken();
  const disposers = [];
  let state = null, stateAt = 0, messageAt = 0, toolSignature = '';
  let gameTools = [];
  const reading = new Map();
  const initiative = new Initiative();
  let reference = '', referenceAt = 0, playerName = '';
  function beginQuestion(text) {
    reading.clear();
    reference = guideFor(text);
    referenceAt = Date.now();
  }
  function clearTurn() {
    reference = '';
    referenceAt = 0;
    reading.clear();
  }
  // Never give the first chat from another shop the previous shop's state.
  function enterShop(id) {
    if (!validShop(id) || id === shop) return;
    clearTurn();
    if (shop) initiative.interrupt();
    shop = id;
    playerName = '';
    state = relationship = null;
    stateAt = shopAt = 0;
  }
  const attached = new Map();
  const turns = new Map();
  const delivered = new Set();

  const memory = new ShopMemory(DIR);
  let shop = null, relationship = null, shopAt = 0;
  function observe(body, chatId) {
    if (!bound() || !validShop(body?.shop_id)) return false;
    const next = memory.update(body, chatId);
    if (!next) return false;
    enterShop(body.shop_id);
    shop = body.shop_id; relationship = next; shopAt = Date.now();
    return true;
  }

  const server = new BridgeServer({
    token, port: portOf(settings.port), log,
    handlers: {
      hello: async (body) => { registerGameTools(Array.isArray(body?.tools) ? body.tools : []); return { ok: true, bound: !!settings.sessionId }; },
      chat: async (body) => {
        initiative.interrupt();
        const session = bound();
        const at = Date.now();
        if (session && body?.text) {
          enterShop(body?.shop_id);
          playerName=String(body.player??'').trim().slice(0,40);
        }
        const result = await deliver(chatText(body), { kind: 'user' }, body?.text);
        if (!result.ok || !validShop(body?.shop_id) || session !== bound()) return result;
        // Persistence failure must not cause a second delivery to the agent.
        try {
          if (shop && shop !== body.shop_id && shopAt >= at) memory.update(body, body.chat_id);
          else observe(body, body.chat_id);
        } catch { log('Could not save shop conversation progress.'); return { ...result, memory_saved: false }; }
        return result;
      },
      event: async (body) => {
        if (initiative.restricted && !body?.visit) return { ok: false, reason: 'considering' };
        initiative.interrupt();
        if (bound()) enterShop(body?.shop_id);
        if (body?.visit) {
          // Visits and the periodic state can arrive in either order. Record before the reply.
          if (!bound()) return { ok: false, reason: 'unbound' };
          if (!observe(body) || relationship.visits.day !== body.game_day || !relationship.visits.actions.includes(body.visit)) return { ok: false, reason: 'invalid-visit' };
        }
        return deliver(eventText(body), { kind: 'supermarket-event' });
      },
      state: async (body) => {
        reading.clear();
        const saved = observe(body);
        state = body?.state ?? null; stateAt = Date.now();
        if (state?.shop_assistant) {
          delete state.shop_assistant.sales;
          delete state.shop_assistant.habit_receipts;
        }
        if (!saved || body?.shop_id!==shop || body?.game_day!==state?.game_day) {
          if (initiative.active) initiative.interrupt();
        } else {
          const pending=initiative.begin(state,shop,bound(),server.online);
          if (pending) {
            // Keep /state responsive. A slow model must never stall the shop or replay this turn.
            const fail=()=>{
              if (initiative.active===pending.active) initiative.active=null;
              log('Independent decision unavailable. Local shift continues.');
            };
            void deliver(pending.text,{kind:'supermarket-event'},undefined,pending.active)
              .then(result=>{ if (!result.ok) fail(); },fail);
          }
        }
        // Attach the live board once, so turns she starts herself also see the game.
        const key = bound();
        if (key && !attached.has(key)) void resolveBound().then(agent => agent && key === bound() && attach(agent)).catch(() => {});
        return { ok: true, bound: !!settings.sessionId, initiative_version: 1, memory_saved: saved, visits: saved ? relationship.visits : undefined, routine: saved ? relationship.routine : null,
          habits: saved ? relationship.habits : {}, frequent: saved ? relationship.frequent : [],
          sales_average: saved ? relationship.sales_average : {} };
      },
    },
  });
  await server.start();
  log(`listening on 127.0.0.1:${server.port}`);
  status({ phase: 'listening', handbook: 1, version: '0.7.0', port: server.port, bound: !!settings.sessionId });
  disposers.push(() => server.stop());

  function bound() { return sessionKey(settings.sessionId); }

  async function deliver(text, source, question, decision) {
    if (!bound()) return { ok: false, reason: 'unbound' };
    if (!text) return { ok: false, reason: 'empty' };
    const session = bound();
    const agent = await resolveBound();
    if (!agent || session !== bound()) return { ok: false, reason: 'session-not-found' };
    if (decision && (decision!==initiative.active || decision.cancelled || decision.shop!==shop ||
        state?.initiative?.id!==decision.id || Date.now()-stateAt>LIVE_WINDOW_MS || !server.online))
      return { ok: false, reason: 'obsolete' };
    // Chat and event turns can arrive before the first state snapshot.
    messageAt = Date.now();
    beginQuestion(question);
    attach(agent);
    // Must be awaited: an unhandled followup rejection takes the whole host down.
    await agent.followup({ id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source });
    try { await optional(ctx, 'sessions')?.flush?.(agent.session); } catch { /* best effort */ }
    return { ok: true };
  }

  // resolveAgent also resumes a session that is not open right now.
  async function resolveBound() {
    const controller = optional(ctx, 'sessionController');
    if (!bound() || !controller?.resolveAgent) return null;
    const found = await controller.resolveAgent(settings.sessionId);
    return found && !found.error && found.agent ? found.agent : null;
  }

  // Live game state as a per-turn context message (context(), not section(), keeps the prompt cache).
  function attach(agent) {
    const key = bound();
    const previous = attached.get(key);
    if (previous?.agent === agent) return;
    try { previous?.off?.(); } catch { /* ignore */ }
    const context = agent?.ctx?.systemPrompt?.context;
    if (typeof context !== 'function') return;
    const off = context.call(agent.ctx.systemPrompt, { name: 'supermarket-game', order: 905, interpolate: false, text: () => key === bound() ? board() : '' });
    attached.set(key, { agent, off: typeof off === 'function' ? off : () => {} });
  }

  function board() {
    const now = Date.now();
    const age = now - stateAt;
    const live = state && age >= 0 && age <= LIVE_WINDOW_MS;
    const bond = relationship && now - shopAt <= STATE_FRESH_MS;
    if (!live && !bond && now - Math.max(stateAt, messageAt) > STATE_FRESH_MS) return '';
    const names = bond ? frequentNames(relationship.frequent) : '';
    return [
      brief,
      ...(reference && now - referenceAt <= STATE_FRESH_MS ? [reference] : []),
      ...(bond ? [
        '【這間超市的相處紀錄】' + JSON.stringify({...relationship,sales_average:undefined}),
        'frequent 是近七個營業日常取的商品與箱數，非庫存。'+(names ? names+'。' : '')+
        'habits 和 routine 由遊戲執行。相處摘要只屬於這家店，沿用原有關係，自然提及小事，平常不念分數。'
      ] : []),
      ...(live ? [
        '【目前遊戲狀態】約每5秒同步。hour 是十進制小時。you 是你，body 是體力。work_plan 和 box_errand 看進度，latest_work_event 是上次回報。planner_change 只標上次變化，非即時需求。',
        JSON.stringify(state)
      ] : ['暫無新鮮的員工快照，不沿用舊庫存、工作、時間或位置。'])
    ].join('\n');
  }

  // Every completed turn in the bound session goes to the game, including her proactive ones.
  disposers.push(ctx.on('session/event', (session, event) => {
    const key = sessionKey(session?.header?.id ?? session?.id);
    if (!key || key !== bound()) return;
    const data = event?.data ?? {};
    if (event?.type === 'user/message') {
      // Direct Harness turns also benefit. Exclude schedules and injected events.
      const source = data.source?.kind ?? data.source ?? data.message?.source?.kind;
      if (source === 'runtime-context') return;
      initiative.source(textOf(data.message ?? data),source);
      if (source && source !== 'user') { clearTurn(); return; }
      const body = textOf(data.message ?? data);
      if (!body) clearTurn();
      else beginQuestion(body.replace(/^（在超市遊戲聊天框[^）]*）/, ''));
      return;
    }
    if (event?.type === 'assistant/message') {
      if (data.interrupted) { turns.delete(key); return; }
      const text = textOf(data.message).trim();
      if (text) turns.set(key, { turn: data.turn, text });
      return;
    }
    if (event?.type !== 'turn/end') return;
    clearTurn();
    const last = turns.get(key); turns.delete(key);
    const mark = key + ':' + String(data.turn);
    if (delivered.has(mark)) return;
    const completed=data.reason?.kind==='completed' && last && last.turn===data.turn;
    const decision=initiative.end(completed ? last.text : '',state,shop,key,stateAt,server.online);
    if (!completed) return;
    delivered.add(mark); if (delivered.size > 500) delivered.clear();
    if (decision!==undefined) {
      if (decision) server.push({...decision,text:traditional(decision.text,playerName)});
      return;
    }
    if (!isSkip(last.text)) server.push({ type: 'reply', text: traditional(last.text.slice(0, 4000),playerName) });
  }));

  // Game tools run without approval prompts, but only inside the bound game session.
  disposers.push(ctx.on('tools/pre-execute', async (exec, next) => {
    const target=sessionKey(sessionIdOf(exec));
    if (initiative.restricted && target && target===bound())
      return { kind: 'deny', reason: '自主值班只可回傳工作偏好與一句話。' };
    if (!String(exec?.name ?? '').startsWith(PREFIX)) return next();
    if (exec.name === BIND_TOOL) return { kind: 'allow' };
    const key = sessionKey(exec.agent?.session?.header?.id ?? exec.agent?.session?.id);
    if (key && key === bound()) return { kind: 'allow' };
    return { kind: 'deny', reason: '超市遊戲的工具只能在綁定的超市對話裡用。' };
  }, { prepend: true }));

  disposers.push(ctx.tools.register(tool(BIND_TOOL,
    '把目前這個對話設為《Supermarket Together》超市遊戲連線用的對話（遊戲聊天、事件和遊戲工具都走這裡）。只有在他明確要求時才用。',
    { type: 'object', additionalProperties: false, properties: {} },
    async (_args, context) => {
      const id = sessionIdOf(context);
      if (!id) return { ok: false, text: '拿不到目前對話的編號，沒有綁定。' };
      if (initiative.restricted && sessionKey(id)===bound()) return { ok:false, text:'自主值班不可重新綁定。' };
      if (sessionKey(id) !== bound()) {
        initiative.interrupt();
        initiative.active=null; initiative.running=initiative.inTurn=false;
        playerName = '';
        shop = relationship = state = null;
        stateAt = shopAt = messageAt = 0;
        clearTurn();
        turns.clear();
        for (const item of attached.values()) { try { item.off?.(); } catch {} }
        attached.clear();
      }
      settings.sessionId = id;
      atomicJson(CONFIG, settings);
      status({ phase: 'listening', handbook: 1, version: '0.7.0', port: server.port, bound: true });
      return { ok: true, text: '這個對話已設為超市遊戲的對話。' };
    })));

  disposers.push(ctx.tools.register(tool(MEMORY_TOOL,
    '查看當前商店好感、階段、共同天數和記事 (read)，舊聊天 (history，offset 從最近往回數)，日記和每日活動 (diary)。只有玩家明確要求時才用 remember 或 forget 加入或刪除完整文字相符的商店記事。只有玩家明確要求每日開店前巡店時才用 morning_patrol。text 可填商品名稱、編號，留空巡視附近貨架。每店一個設定，取代前先確認意圖。cancel_patrol 取消往後巡店。玩家明確要求每天執行或取消時，用 enable_habit 或 disable_habit，text 只填 morning_tidy（開店前整理倉庫）、shift_alerts（營業時提醒）、closing_report（收工報告）之一。可並存。一般對話由 Soul 記憶。不可更改分數。多人房請勿公開私人記錄。',
    { type: 'object', additionalProperties: false, required: ['action'], properties: {
      action: { type: 'string', enum: ['read', 'history', 'diary', 'remember', 'forget', 'morning_patrol', 'cancel_patrol', 'enable_habit', 'disable_habit'] },
      text: { type: 'string', maxLength: 200 }, offset: { type: 'integer', minimum: 0 },
    } },
    async (args, context) => {
      if (!bound() || sessionKey(sessionIdOf(context)) !== bound()) return { ok: false, text: '僅限已綁定的超市對話。' };
      if (initiative.restricted) return { ok:false, text:'自主值班不使用記憶工具。' };
      if (!shop || Date.now() - shopAt > STATE_FRESH_MS) return { ok: false, text: '請先載入商店並連接遊戲。' };
      try { return { ok: true, text: JSON.stringify(memory.query(shop, args)) }; }
      catch (error) { return { ok: false, text: error.message }; }
    })));

  function registerGameTools(list) {
    const valid = list.filter((item) => item && ![BIND_TOOL, MEMORY_TOOL].includes(PREFIX + item.name) && typeof item.name === 'string' && /^[a-z_]{1,48}$/.test(item.name)).slice(0, 32);
    const signature = JSON.stringify(valid);
    if (signature === toolSignature) return;
    toolSignature = signature;
    for (const dispose of gameTools) { try { dispose?.(); } catch { /* ignore */ } }
    gameTools = valid.map((item) => ctx.tools.register(tool(PREFIX + item.name,
      '【超市遊戲】' + String(item.description ?? '').slice(0, 2000),
      item.parameters && typeof item.parameters === 'object' ? item.parameters : { type: 'object', properties: {} },
      async (args, context) => {
        if (!bound() || sessionKey(sessionIdOf(context)) !== bound()) return { ok: false, text: '只能在超市遊戲的對話裡用。' };
        if (initiative.restricted) return { ok:false, text:'自主值班不呼叫遊戲工具。' };
        // Share concurrent identical lookups only. A completed lookup is never a stock cache.
        const read = READS.has(item.name);
        if (!read) reading.clear();
        const key = read ? JSON.stringify([item.name, args]) : null;
        let pending = read && reading.get(key);
        if (!pending) {
          pending = server.callTool(item.name, args);
          if (read) reading.set(key, pending);
        }
        try {
          const result = await pending;
          return { ok: result.ok, text: result.result };
        } finally {
          if (read && reading.get(key) === pending) reading.delete(key);
        }
      })));
    log(`registered ${gameTools.length} game tools`);
  }
  disposers.push(() => { for (const dispose of gameTools) { try { dispose?.(); } catch { /* ignore */ } } });

  // Her mood (judged by dsh-agent-soul after each turn) drives the resting face in the game.
  let lastMood = null, lastMoodAt = 0;
  const moodTimer = setInterval(() => {
    const mood = Number(readJson(MOOD)?.mood);
    if (!Number.isFinite(mood) || !server.online) return;
    if (lastMood !== null && Math.abs(mood - lastMood) < 1 && Date.now() - lastMoodAt < 60_000) return;
    lastMood = mood; lastMoodAt = Date.now();
    server.push({ type: 'mood', mood });
  }, 5_000);
  moodTimer.unref?.();
  disposers.push(() => clearInterval(moodTimer));

  return async () => {
    initiative.interrupt();
    for (const dispose of disposers.reverse()) { try { await dispose?.(); } catch { /* ignore */ } }
    for (const [, entry] of attached) { try { entry.off?.(); } catch { /* ignore */ } }
    attached.clear();
  };
}

function chatText(body) {
  const text = String(body?.text ?? '').trim().slice(0, 1000);
  if (!text) return '';
  const player = String(body?.player ?? '').trim().slice(0, 40);
  return `（在超市遊戲聊天框${player ? '，' + player : ''}）${text}`;
}

function eventText(body) {
  if (body?.visit) {
    const gesture = { wave: '他走到你面前揮了揮手。', thanks: '他特地走過來對你說辛苦了。',
      promise: '你們剛約好，今天打烊後他會回來跟你擊掌。', highfive: '打烊後，他來跟你擊掌了。' }[body.visit];
    return gesture ? '【超市當面互動】' + gesture + ' 依今天的工作和你們的相處紀錄，像在他面前一樣回一句短話。別派工，不用工具，別透露私人資料。' : '';
  }
  const text = String(body?.text ?? '').trim().slice(0, 600);
  return text ? `【超市遊戲事件，不是他說的話】${text}\n值得就用一句話自然回應；不值得就只回 SKIP。` : '';
}

function tool(toolName, description, parameters, execute) {
  return {
    name: toolName, description, parameters,
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, text: { type: 'string' } } },
      render: (_args, value) => [{ type: 'text', text: String(value?.text ?? (value?.ok ? '好了。' : '沒成功。')) }],
    },
    execute,
  };
}

function sessionIdOf(context) {
  const id = context?.agent?.session?.header?.id ?? context?.session?.header?.id ?? context?.agent?.session?.id;
  return typeof id === 'string' ? id.trim() : '';
}

// 0 means "any free port" (tests); anything invalid falls back to the documented default.
function portOf(value) {
  const port = Number(value);
  return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : 18791;
}

function optional(ctx, key) { try { return typeof ctx.get === 'function' ? ctx.get(key) : undefined; } catch { return undefined; } }

function readToken() {
  try {
    const existing = fs.readFileSync(TOKEN, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch { /* create below */ }
  const token = randomBytes(24).toString('hex');
  fs.writeFileSync(TOKEN, token, { encoding: 'utf8', mode: 0o600 });
  return token;
}

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; } }

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`start timed out after ${ms}ms`)), ms); timer.unref?.(); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
