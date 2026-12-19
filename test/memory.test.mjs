import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { ShopMemory } from '../src/shop-memory.js';

test('daily habits remain independent, accept day-scoped receipts, and never cross shops', t => {
  const {store,dir}=fixture(t);
  const enable=text=>store.query(shop,{action:'enable_habit',text}).habits[text];
  const first=enable('morning_tidy');
  enable('shift_alerts');
  const close=enable('closing_report');
  assert.deepEqual(enable('morning_tidy'),first);
  assert.throws(()=>enable('buy_everything'));
  const received={habit_receipts:{morning_tidy:{id:first.id,day:4},closing_report:{id:close.id,day:3}}};
  const result=store.update({...body(4),state:{shop_assistant:received}});
  assert.equal(result.habits.morning_tidy.last_day,4);
  assert.equal(result.habits.closing_report.last_day,-1);
  assert.deepEqual(store.update({shop_id:'c'.repeat(24),game_day:4}).habits,{});
  const restored=new ShopMemory(dir);
  assert.equal(restored.query(shop,{action:'read'}).habits.morning_tidy.last_day,4);
  const left=restored.query(shop,{action:'disable_habit',text:'morning_tidy'}).habits;
  assert.deepEqual(Object.keys(left).sort(),['closing_report','shift_alerts']);
  assert.notEqual(enable('morning_tidy').id,first.id);
  assert.equal(store.update({...body(4),state:{shop_assistant:received}}).habits.morning_tidy.last_day,-1);
});

test('frequent boxes require two distinct pickups and confer no extra affinity',t=>{
  const {store}=fixture(t);
  const pickup={id:'box1',kind:'pickup',day:1,product:0};
  assert.deepEqual(store.update(body(1,[pickup,pickup])).frequent,[]);
  const result=store.update(body(1,[pickup,{...pickup,id:'box2'},{...pickup,id:'bad',product:-1}]));
  assert.deepEqual(result.frequent,[{product:0,boxes:2}]);
  assert.equal(result.affinity,5);
  for(let day=2;day<9;day++)store.update(body(day));
  assert.deepEqual(store.query(shop,{action:'read'}).frequent,[]);
});

test('purchasing suggestions use closed days only and ignore repeated snapshots',t=>{
  const {store}=fixture(t);
  const sales=(day,values,open=false)=>store.update({...body(day),state:{game_day:day,hour:22.5,store_open:open,shop_assistant:{sales:values}}});
  assert.deepEqual(sales(1,[3,2]).sales_average,{});
  sales(1,[199,20]);
  assert.deepEqual(sales(2,[6,0],true).sales_average,{0:3,1:2});
  sales(2,[5,0]);
  assert.deepEqual(sales(3,[2,4]).sales_average,{0:4,1:1});
  assert.deepEqual(sales(4,[9,8]).sales_average,{0:4,1:2});
  assert.deepEqual(store.update(body(5)).sales_average,{0:6,1:4});
  assert.deepEqual(store.update(body(12)).sales_average,{});
});

const shop = 'a'.repeat(24);
test('morning patrol is per shop, idempotent, acknowledged only by its own day and cancellable', t => {
  const {store,dir}=fixture(t);
  const setup={action:'morning_patrol',text:'Milk'};
  const routine=store.query(shop,setup).routine;
  assert.equal(routine.query,'Milk');
  assert.equal(store.update({...body(4),state:{shop_assistant:{routine_id:'old',last_patrol_day:4}}}).routine.last_day,-1);
  const state={shop_assistant:{routine_id:routine.id,last_patrol_day:4}};
  assert.equal(store.update({...body(5),state}).routine.last_day,-1);
  assert.equal(store.update({...body(4),state}).routine.last_day,4);
  assert.equal(new ShopMemory(dir).query(shop,setup).routine.last_day,4);
  assert.equal(store.query('b'.repeat(24),{action:'read'}).routine,null);
  assert.throws(()=>store.query(shop,{action:'morning_patrol',text:'X'.repeat(81)}));
  assert.equal(store.query(shop,{action:'cancel_patrol'}).routine,null);
  assert.equal(store.update({...body(4),state}).routine,null);
});
const body = (day, observations = []) => ({ shop_id: shop, game_day: day, observations });
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-memory-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return { dir, store: new ShopMemory(dir) };
}

test('day, first and subsequent chats, two-minute greeting, tasks and walks are counted once', t => {
  const { store, dir } = fixture(t);
  const now = Date.now();
  const events = ['greeting', 'task', 'company'].map(kind => ({ kind, id: kind, day: 3, at: now }));
  const first = store.update(body(3, events), 'chat1', now + 120000);
  assert.equal(first.affinity, 5 + 4 + 1 + 10 + 5);
  assert.deepEqual(new ShopMemory(dir).update(body(3, events), 'chat1', now + 120000), first);
  assert.equal(store.update(body(3), 'chat2').affinity, 27);
  assert.equal(store.update(body(4, [{ id: 'expired', kind: 'greeting', day: 4, at: now }]), 'chat3', now + 120001).affinity, 42);
  const stale = store.update(body(3), 'old-save');
  assert.equal(stale.affinity, 42);
  assert.equal(stale.days_together, 2);
  assert.equal(stale.conversations, 3);
});

test('daily and total limits, stage thresholds, no forged points and no cross-shop reads', t => {
  const { store } = fixture(t);
  for (let i = 0; i < 35; i++) store.update(body(1), 'chat' + i);
  assert.equal(store.update(body(1)).affinity, 60);
  assert.equal(store.update({ ...body(1), shop_id: 'b'.repeat(24), affinity: 900,
    observations: [{ kind: 'chat', day: 1, id: 'fake' }] }).affinity, 5);
  assert.equal(store.update({ shop_id: '../evil', game_day: 1 }), null);
  for (const [index, score] of [0, 100, 300, 600, 850, 999].entries()) {
    const id = String(index).repeat(24);
    store.import(id, { Relationship: { Affinity: score, LastGameDay: 5 } }, 'test');
    const result = store.update({ ...body(5), shop_id: id });
    assert.equal(result.stage, ['新同事','熟悉的同事','朋友','好朋友','很親近','很親近'][index]);
    assert.equal(store.update({ ...body(6), shop_id: id }, 'chat').affinity, Math.min(1000, score + 15));
  }
});

test('offline importer preserves employee, behavior, prior cap, old records, diary and exact backup', t => {
  const { dir, store } = fixture(t);
  const folder = path.join(dir, 'BetterSupermarketTogether.Companion');
  fs.mkdirSync(folder);
  const file = path.join(folder, shop + '.json');
  const legacy = { Version: 1, EmployeeIndex: 4, RestCorner: [1,2,3],
    Facts: ['晚上整理貨架', '行為偏好｜偷吃白飯：關'], History: [{ Role: 'user', Text: '舊記錄' }],
    Diary: { Entries: [{ Day: 9, Text: '一起工作' }] },
    Relationship: { Affinity: 299, GainDay: 9, LastGameDay: 9, GainedToday: 59, Chats: 7, DaysTogether: 4 } };
  const raw = JSON.stringify(legacy);
  fs.writeFileSync(file, raw);
  const run = () => execFileSync(process.execPath, [fileURLToPath(new URL('../src/migrate-shop.js', import.meta.url)), folder],
    { env: { ...process.env, DSH_SUPERMARKET_BRIDGE_DIR: dir } });
  run(); run();
  const backups = path.join(dir,'backups');
  assert.equal(fs.readFileSync(path.join(backups, fs.readdirSync(backups)[0]), 'utf8'), raw);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { Version: 1, EmployeeIndex: 4, RestCorner: [1,2,3], Facts: ['行為偏好｜偷吃白飯：關'] });
  assert.deepEqual(store.query(shop,{action:'read'}).facts,['晚上整理貨架']);
  assert.equal(store.query(shop,{action:'history'}).records[0].text, '舊記錄');
  assert.deepEqual(store.query(shop,{action:'diary'}).legacy_diary,legacy.Diary);
  assert.equal(store.update(body(9), 'after').affinity, 300);
  assert.throws(() => store.import(shop, {}, 'another-file'));
});

test('face-to-face moments persist across reload, respect daily limits and never become chat turns', t => {
  const { store, dir } = fixture(t);
  const visit = (kind, minute, id = kind) => ({ kind, id, day: 7, minute, closed: minute >= 1350, role: 'checkout' });
  const events = [visit('wave', 522), visit('thanks', 570), visit('promise', 630)];
  const a = store.update(body(7, events));
  assert.equal(a.affinity, 8);
  assert.equal(a.conversations, 0);
  assert.deepEqual(a.visits.actions, ['wave', 'thanks', 'promise']);
  const reopened = new ShopMemory(dir);
  assert.deepEqual(reopened.update(body(7, [...events, visit('thanks', 602, 'again'), visit('highfive', 900)])), a);
  const b = reopened.update(body(7, [visit('highfive', 1350)]));
  assert.equal(b.affinity, 13);
  assert.equal(b.recent_days[0].visits.at(-1).kept_promise, true);
  assert.equal(reopened.update(body(7, [visit('highfive', 1350, 'again2')])).affinity, 13);
  assert.deepEqual(reopened.update(body(8)).visits, { day:8, actions:[], yesterday:true });
  assert.equal(reopened.update({ ...body(8), shop_id: 'b'.repeat(24) }).visits.yesterday, false);
  assert.equal(reopened.update(body(9)).visits.yesterday, false);
});

test('bound session sees the active store, accepted chats only, and scoped memory tools', async t => {
  const { dir, store } = fixture(t);
  process.env.DSH_SUPERMARKET_BRIDGE_DIR = dir;
  process.env.DSH_SUPERMARKET_MOOD_FILE = path.join(dir, 'test-mood.json');
  fs.writeFileSync(path.join(dir,'config.json'), JSON.stringify({ port: 0, sessionId: 'one' }));
  const tools = new Map(), contexts = [], turns = [];
  let available = false;
  const deliveredBoards = [];
  const agent = { session: { id: 'session-one' }, followup: async msg => {
    deliveredBoards.push(contexts.at(-1).text());
    turns.push(msg);
  },
    ctx: { systemPrompt: { context: c => { contexts.push(c); return () => {}; } } } };
  const { apply } = await import('../src/index.js?shop-memory');
  const dispose = await apply({
    on: () => () => {}, tools: { register: tool => { tools.set(tool.name,tool); return () => {}; } },
    get: key => key === 'sessionController' ? { resolveAgent: async () => available ? { agent } : null } : null,
  });
  t.after(dispose);
  const { port } = JSON.parse(fs.readFileSync(path.join(dir,'status.json')));
  const token = fs.readFileSync(path.join(dir,'token'),'utf8');
  const post = async (route, data) => (await fetch('http://127.0.0.1:' + port + '/' + route, {
    method: 'POST', headers: { 'x-bridge-token': token }, body: JSON.stringify(data),
  })).json();
  const chat = { ...body(1), text: '在嗎', chat_id: 'first' };
  assert.equal((await post('chat',chat)).reason,'session-not-found');
  assert.equal(fs.existsSync(store.file(shop)),false);
  available = true;
  assert.equal((await post('state',body(1))).memory_saved,true);
  assert.equal((await post('chat',chat)).ok,true);
  assert.equal(turns.length,1);
  assert.equal(turns[0].source.kind,'user');
  assert.match(contexts[0].text(), /"affinity":15/);
  const tool = tools.get('supermarket_memory');
  const invoke = (action,text) => tool.execute({ action, text }, { agent });
  assert.equal((await tool.execute({ action: 'read' }, { agent: { session: { id: 'other' } } })).ok,false);
  assert.equal((await invoke('enable_habit','morning_tidy')).ok,true);
  const prefs=await post('state',body(1));
  assert.ok(prefs.habits.morning_tidy.id);
  assert.equal((await invoke('disable_habit','morning_tidy')).ok,true);
  assert.equal((await post('state',body(1))).habits.morning_tidy,undefined);
  assert.equal((await invoke('morning_patrol','牛奶')).ok,true);
  const active = (await post('state',body(1))).routine;
  assert.equal(active.query,'牛奶');
  assert.equal((await post('state',{...body(1),state:{shop_assistant:{routine_id:active.id,last_patrol_day:1}}})).routine.last_day,1);
  assert.equal((await invoke('cancel_patrol')).ok,true);
  assert.equal((await post('state',body(1))).routine,null);
  assert.equal((await invoke('remember','貨架')).ok,true);
  assert.deepEqual(JSON.parse((await invoke('read')).text).facts,['貨架']);
  assert.equal((await invoke('forget','貨架')).ok,true);
  assert.equal((await invoke('set_score')).ok,false);
  assert.equal(JSON.parse((await invoke('read')).text).affinity,15);
  assert.equal((await post('event',{text:'打烊'})).ok,true);
  assert.equal(JSON.parse((await invoke('read')).text).conversations,1);
  const visit = { ...body(1, [{ id:'wave1', day:1, kind:'wave', role:'rest', minute:510, closed:false }]), visit:'wave' };
  assert.equal((await post('event',visit)).ok,true);
  assert.equal(turns.at(-1).source.kind,'supermarket-event');
  assert.match(turns.at(-1).content[0].text,/揮了揮手/);
  assert.match(contexts[0].text(), /"action":"wave"/);
  assert.match(contexts[0].text(), /自然的繁體中文.*不要用廣東話/, 'visits and shop memory use the game language');
  const saved = await post('state',visit);
  assert.deepEqual(saved.visits.actions,['wave']);
  const count = turns.length;
  assert.equal((await post('event',{ ...visit, game_day:0 })).reason,'invalid-visit');
  assert.equal(turns.length,count);
  assert.equal(JSON.parse((await invoke('read')).text).affinity,16);
  assert.equal(JSON.parse((await invoke('read')).text).conversations,1);
  await post('state',{...visit,state:{work_plan:'previous-shop-only'}});
  assert.match(contexts[0].text(),/previous-shop-only/);
  await post('chat',{...chat,shop_id:'b'.repeat(24),chat_id:'first-b',text:'冰沙該放哪？'});
  assert.doesNotMatch(deliveredBoards.at(-1), /previous-shop-only|"affinity":16/);
  assert.match(deliveredBoards.at(-1),/#M29 綜合果汁/);
  await tools.get('supermarket_bind_session').execute({}, { agent: { session:{ id:'two' } } });
  assert.equal(contexts[0].text(),'');
  assert.equal((await invoke('read')).ok,false);
});
