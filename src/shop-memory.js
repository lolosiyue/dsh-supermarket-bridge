import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const thresholds = [0, 100, 300, 600, 850];
const stages = ['新同事', '熟悉的同事', '朋友', '好朋友', '很親近'];
const integer = (n, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(n) ? Math.max(0, Math.min(n, max)) : 0;
export const validShop = id => typeof id === 'string' && /^[0-9a-f]{24}$/.test(id);
const validDay = day => Number.isSafeInteger(day) && day >= 0;
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id);
const localDate = now => {
  const d = new Date(now);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
};

function create(legacy = {}) {
  const r = legacy.Relationship || {};
  return {
    version: 1,
    relationship: {
      affinity: integer(r.Affinity, 1000), days: integer(r.DaysTogether), chats: integer(r.Chats),
      lastPlayed: r.LastPlayed || null, lastDay: validDay(r.LastGameDay) ? r.LastGameDay : -1,
      gainDay: validDay(r.GainDay) ? r.GainDay : -1, gained: integer(r.GainedToday, 60),
      chatted: r.ChattedToday === true, greeting: 0,
    },
    facts: [...(legacy.Facts || [])], recent: [], seen: [],
    // Preserve source records without replaying them into the live conversation.
    history: legacy.History || [], diary: legacy.Diary || null,
  };
}

const visitActions = ['wave', 'thanks', 'promise', 'highfive'];
const roles = ['rest', 'checkout', 'restock', 'storage', 'security', 'repair', 'orders', 'production'];
function visitsFor(record, day) {
  const actions = d => (record.recent.find(row => row.day === d)?.visits ?? []).map(x => x.action);
  const previous = actions(day - 1);
  return { day, actions: actions(day), yesterday: previous.includes('promise') && previous.includes('highfive') };
}

const habitKeys = ['morning_tidy', 'shift_alerts', 'closing_report'];
function profiles(record) {
  const counts = new Map();
  for (const row of record.recent.slice(-7)) {
    for (const [id, n] of Object.entries(row.pickups ?? {}))
      counts.set(id, (counts.get(id) ?? 0) + integer(n, 10000));
  }
  return [...counts].filter(([, n]) => n >= 2).sort((a,b) => b[1]-a[1])
    .slice(0,3).map(([id,n]) => ({ product: Number(id), boxes:n }));
}

export function salesAverage(history, day) {
  const days = (history ?? []).filter(d => d.day < day && d.day >= day-7).slice(-3);
  const totals = {};
  for (const row of days) for (const [id, n] of Object.entries(row.units))
    totals[id] = (totals[id] ?? 0) + integer(n,1000000);
  for (const id of Object.keys(totals)) totals[id] = Math.ceil(totals[id] / days.length);
  return totals;
}

function summary(record) {
  const r = record.relationship;
  const stage = thresholds.filter(t => t <= r.affinity).length - 1;
  return { affinity: r.affinity, stage: stages[stage], days_together: r.days, conversations: r.chats,
    habits: record.habits ?? {}, frequent: profiles(record),
    routine: record.routine ?? null, gained_today: r.gained, last_played: r.lastPlayed, visits: visitsFor(record, r.lastDay), recent_days: record.recent.slice(-3) };
}

function gain(r, points) {
  const added = Math.min(points, 60 - r.gained, 1000 - r.affinity);
  r.gained += added;
  r.affinity += added;
}

function observe(record, day, now) {
  const r = record.relationship;
  // Reopening an older save must not reset the cap or award duplicate day bonuses.
  if (day < r.lastDay || day < r.gainDay) return null;
  if (day > r.gainDay) {
    r.gainDay = day; r.gained = 0; r.chatted = false; r.greeting = 0;
  }
  if (day > r.lastDay) { r.lastDay = day; r.days++; gain(r, 5); }
  r.lastPlayed = localDate(now);
  if (record.recent.at(-1)?.day !== day) {
    record.recent.push({ day, chats: 0, tasks: 0, walks: 0, greetings_answered: 0 });
    record.recent = record.recent.slice(-14);
  }
  return record.recent.at(-1);
}

function applyEvent(record, event, now) {
  if (!validId(event?.id) || !validDay(event.day) || record.seen.includes(event.id)) return;
  const visit = visitActions.includes(event.kind);
  if (!visit && !['greeting', 'task', 'company', 'chat', 'pickup'].includes(event.kind)) return;
  if (event.kind === 'pickup' && (!Number.isInteger(event.product) || event.product<0 || event.product>99999)) return;
  if (visit && (!roles.includes(event.role) || !Number.isInteger(event.minute) || event.minute < 0 || event.minute >= 1440 ||
      typeof event.closed !== 'boolean' || event.closed !== (event.minute >= 1350) ||
      (event.kind === 'promise' && event.closed) || (event.kind === 'highfive' && !event.closed))) return;
  const row = observe(record, event.day, now);
  if (!row) return;
  record.seen.push(event.id);
  record.seen = record.seen.slice(-256);
  const r = record.relationship;
  if (visit) {
    // One entry of each kind per game day, regardless of retries or repeated clicks.
    const moments = row.visits ??= [];
    if (moments.some(m => m.action === event.kind)) return;
    const kept = event.kind === 'highfive' && moments.some(m => m.action === 'promise');
    moments.push({ action: event.kind, minute: event.minute, role: event.role, kept_promise: kept });
    gain(r, kept ? 5 : event.kind === 'promise' ? 0 : event.kind === 'wave' ? 1 : 2);
    return;
  }
  switch (event.kind) {
    case 'greeting':
      if (Number.isSafeInteger(event.at) && event.at <= now && now - event.at <= 120000) r.greeting = event.at;
      break;
    case 'task': row.tasks++; gain(r, 4); break;
    case 'company': row.walks++; gain(r, 1); break;
    case 'pickup': {
      const tally = row.pickups ??= {};
      if (tally[event.product] || Object.keys(tally).length < 128)
        tally[event.product] = integer(tally[event.product], 9999)+1;
      break;
    }
    case 'chat':
      row.chats++; r.chats++;
      gain(r, r.chatted ? 2 : 10); r.chatted = true;
      if (r.greeting > 0 && now >= r.greeting && now - r.greeting <= 120000) {
        row.greetings_answered++; gain(r, 5);
      }
      r.greeting = 0;
      break;
  }
}

export function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

// One synchronous transaction per observation. A failed write never advances the in-memory state.
export class ShopMemory {
  constructor(dir) { this.dir = path.join(dir, 'shops'); }
  file(id) {
    if (!validShop(id)) throw new Error('Invalid shop identifier');
    return path.join(this.dir, id + '.json');
  }
  read(id) {
    const file = this.file(id);
    if (!fs.existsSync(file)) return create();
    const row = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (row.version !== 1 || !row.relationship || ![row.seen, row.recent, row.facts, row.history].every(Array.isArray))
      throw new Error('Invalid shop memory');
    return row;
  }
  import(id, legacy, fingerprint) {
    const file = this.file(id);
    if (fs.existsSync(file)) {
      if (this.read(id).imported === fingerprint) return;
      throw new Error('Shop already has different data. Preserving both copies.');
    }
    const data = create(legacy);
    data.imported = fingerprint;
    atomicJson(file, data);
    if (JSON.stringify(this.read(id)) !== JSON.stringify(data)) throw new Error('Migration verification failed');
  }
  update({ shop_id: id, game_day: day, observations = [], state }, chatId, now = Date.now()) {
    if (!validShop(id) || !validDay(day)) return null;
    const data = this.read(id);
    const before = JSON.stringify(data);
    if (Array.isArray(observations)) {
      for (const event of observations.slice(0, 32)) {
        if (event?.kind !== 'chat' && event?.day <= day) applyEvent(data, event, now);
      }
    }
    const ack = state?.shop_assistant;
    if (data.routine && ack?.routine_id === data.routine.id && ack.last_patrol_day === day &&
        day > data.routine.last_day) data.routine.last_day = day;
    if (ack && day >= data.relationship.lastDay) {
      for (const key of habitKeys) {
        const h=data.habits?.[key], receipt=ack.habit_receipts?.[key];
        if (h && receipt?.id===h.id && receipt.day===day && day>h.last_day) h.last_day=day;
      }
      // End-of-day totals are snapshots, never increments. Keep them outside chat context.
      if (state.game_day===day && state.hour>=22.5 && !state.store_open && Array.isArray(ack.sales) &&
          ack.sales.length>0 && ack.sales.length<=4096 && ack.sales.every(n=>Number.isSafeInteger(n) && n>=0 && n<=1000000)) {
        const units=Object.fromEntries(ack.sales.map((n,id)=>[id,n]).filter(([,n])=>n>0));
        const history=data.sales ??= [];
        if (!history.some(x=>x.day===day)) { history.push({day,units});data.sales=history.slice(-4); }
      }
    }
    observe(data, day, now);
    if (validId(chatId)) applyEvent(data, { id: chatId, day, kind: 'chat' }, now);
    if (before !== JSON.stringify(data)) atomicJson(this.file(id), data);
    return { ...summary(data), sales_average: salesAverage(data.sales,day) };
  }
  query(id, args) {
    const data = this.read(id);
    const text = typeof args?.text === 'string' ? args.text.trim() : '';
    switch (args?.action) {
      case 'read': break;
      case 'morning_patrol':
        if (text.length > 80 || /[\u0000-\u001F]/.test(text)) throw new Error('請提供最多 80 字的商品名稱或編號。');
        if (data.routine?.query !== text) {
          data.routine = { id: randomUUID(), query: text, last_day: -1 };
          atomicJson(this.file(id), data);
        }
        break;
      case 'enable_habit':
      case 'disable_habit': {
        if (!habitKeys.includes(text)) throw new Error('未知的每日安排。');
        const habits=data.habits ??= {};
        if (args.action==='enable_habit') habits[text] ??= {id:randomUUID(),last_day:-1};
        else delete habits[text];
        atomicJson(this.file(id), data);
        break;
      }
      case 'cancel_patrol':
        delete data.routine;
        atomicJson(this.file(id), data);
        break;
      case 'history': {
        const offset = integer(args.offset, data.history.length);
        const end = data.history.length - offset;
        return { total: data.history.length, offset, records: data.history.slice(Math.max(0, end - 5), end)
          .map(line => ({ role: line.Role, text: String(line.Text ?? '').slice(0, 2000) })) };
      }
      case 'diary': return { legacy_diary: data.diary, game_days: data.recent };
      case 'remember':
        if (!text || text.length > 200) throw new Error('請提供 1 至 200 字的商店記事。');
        if (!data.facts.includes(text)) {
          if (data.facts.length >= 24) throw new Error('商店記事已滿。');
          data.facts.push(text);
          atomicJson(this.file(id), data);
        }
        break;
      case 'forget':
        if (!text || !data.facts.includes(text)) throw new Error('找不到完全相符的商店記事。');
        data.facts = data.facts.filter(x => x !== text);
        atomicJson(this.file(id), data);
        break;
      default: throw new Error('未知的商店記事操作。');
    }
    return { ...summary(data), facts: data.facts, history_count: data.history.length };
  }
}
