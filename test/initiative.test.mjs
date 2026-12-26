import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Initiative,parseDecision } from '../src/initiative.js';

const shop='a'.repeat(24), key='s1';
const snap=(id='0123456789abcdef')=>({
  game_day:7,shop_assistant:{manager:{active:true}},
  initiative:{id,day:7,phase:1,allow_speech:true,choices:['auto','production','visit'],pressure:{production:3}}
});
const answer='【值班:0123456789abcdef:production】[happy] 我去看看生产部。';
test('only a matching short choice may cross into the game',()=>{
  const request=snap().initiative;
  assert.equal(parseDecision(answer.replace('production','sku48'),{...request,choices:['sku48']}).focus,'sku48');
  assert.equal(parseDecision(answer.replace('production','sku47'),{...request,choices:['sku48']}),null);
  assert.equal(parseDecision(answer,request).focus,'production');
  for (const bad of ['delete','SKIP',answer.replace('production','purchase'),answer.replace('production','constructor'),
    answer.replace('0123','0999'),answer+'\nsecond',answer+'<color>',answer+'x'.repeat(100)])
    assert.equal(parseDecision(bad,request),null);
  assert.equal(parseDecision(answer,{...request,allow_speech:false}).text,'');
  assert.equal(parseDecision('【值班:0123456789abcdef:visit】SKIP',request).text,'');
});
test('no autonomous turns for offline, unbound, paused or unsupported games',()=>{
  const i=new Initiative();
  assert.ok(!i.begin(snap(),shop,key,false));
  assert.ok(!i.begin(snap(),shop,'',true));
  assert.ok(!i.begin({game_day:7},shop,key,true));
  const paused=snap(); paused.shop_assistant.manager.active=false;
  assert.ok(!i.begin(paused,shop,key,true));
  assert.ok(!i.begin(snap(),null,key,true));
});
test('stale, interrupted, cross-shop, cross-day, crossed-session and duplicate turns are dropped',()=>{
  for (const how of ['time','cancel','shop','day','key','offline','duplicate','id','new demand']) {
    const i=new Initiative(), state=snap();
    assert.ok(i.begin(state,shop,key,true));
    if (how==='cancel') i.interrupt();
    if (how==='day') state.game_day++;
    if (how==='id') state.initiative.id='deadbeef';
    if (how==='new demand') state.initiative.choices=['auto'];
    if (how==='duplicate') assert.equal(i.end(answer,state,shop,key,Date.now(),true).focus,'production');
    assert.equal(i.end(answer,state,how==='shop'?'b'.repeat(24):shop,how==='key'?'s2':key,
      Date.now()-(how==='time'?16000:0),how!=='offline'),null,how);
  }
});
test('new state packets never multiply model calls, max six turns per rolling hour',t=>{
  let now=100000000; t.mock.method(Date,'now',()=>now); const i=new Initiative();
  for(let k=0;k<6;k++) {
    const s=snap(String(k).padStart(16,'0'));
    assert.ok(i.begin(s,shop,key,true));
    for(let j=0;j<100;j++)assert.ok(!i.begin(s,shop,key,true));
    i.end('SKIP',s,shop,key,now,true);
    assert.ok(!i.begin(snap(),shop,key,true));
    now+=180000;
  }
  assert.ok(!i.begin(snap(),shop,key,true));now+=3600000;
  assert.ok(i.begin(snap(),shop,key,true));
});
test('loopback: a live snapshot wakes the bound session, tools stay off and one private decision returns',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'smt-mind-'));
  process.env.DSH_SUPERMARKET_BRIDGE_DIR=dir;
  process.env.DSH_SUPERMARKET_MOOD_FILE=path.join(dir,'mood.json');
  fs.writeFileSync(path.join(dir,'config.json'),JSON.stringify({port:0,sessionId:key}));
  const listeners={},tools=new Map(),turns=[];
  const agent={session:{id:key},ctx:{systemPrompt:{context:()=>()=>{}}},followup:async msg=>turns.push(msg)};
  const ctx={on:(name,fn)=>{listeners[name]=fn;return ()=>{};},
    tools:{register:t=>{tools.set(t.name,t);return ()=>{};}},
    get:k=>k==='sessionController'?{resolveAgent:async id=>id===key?{agent}:null}:undefined};
  const {apply}=await import('../src/index.js?test=initiative');
  const stop=await apply(ctx);
  try {
    const {port}=JSON.parse(fs.readFileSync(path.join(dir,'status.json')));
    const token=fs.readFileSync(path.join(dir,'token'),'utf8').trim();
    const send=async(route,body)=>(await fetch('http://127.0.0.1:'+port+route,{
      method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(3000),
      headers:{'x-bridge-token':token,'content-type':'application/json'}})).json();
    await send('/poll?live=1');
    await send('/hello',{tools:[{name:'assign_staff'}]});
    const data={shop_id:shop,game_day:7,state:snap()};
    assert.equal((await send('/state',data)).initiative_version,1);
    await send('/state',data);
    assert.equal(turns.length,1);assert.equal(turns[0].source.kind,'supermarket-event');
    const on=listeners['session/event'];
    on(agent.session,{type:'user/message',data:{source:turns[0].source,message:turns[0]}});
    const pre=listeners['tools/pre-execute'];
    assert.equal((await pre({agent,name:'supermarket_assign_staff'},()=>false)).kind,'deny');
    assert.equal((await pre({agent,name:'filesystem_write'},()=>false)).kind,'deny');
    assert.equal(await pre({agent:{session:{id:'elsewhere'}},name:'unrelated'},()=>true),true);
    assert.equal((await tools.get('supermarket_assign_staff').execute({}, {agent})).ok,false);
    assert.equal((await tools.get('supermarket_memory').execute({action:'forget'}, {agent})).ok,false);
    on(agent.session,{type:'assistant/message',data:{turn:1,message:answer}});
    on(agent.session,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
    on(agent.session,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
    const events=(await send('/poll?after=0')).events;
    assert.deepEqual(events.map(x=>x.type),['decision']);
    assert.equal(events[0].focus,'production');assert.equal(events[0].shop_id,shop);
    assert.equal(events[0].text,'[happy] 我去看看生產部。');
    assert.equal((await pre({agent,name:'supermarket_assign_staff'},()=>false)).kind,'allow');
    const prior=events[0].seq;
    on(agent.session,{type:'user/message',data:{source:{kind:'user'},message:'你好'}});
    on(agent.session,{type:'assistant/message',data:{turn:2,message:'店長好。'}});
    on(agent.session,{type:'turn/end',data:{turn:2,reason:{kind:'completed'}}});
    assert.deepEqual((await send('/poll?after='+prior)).events.map(x=>x.type),['reply']);
  } finally {await stop();fs.rmSync(dir,{recursive:true,force:true});}
});
