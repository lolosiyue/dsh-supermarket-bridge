// A decision is a short-lived preference, never a game tool call.
const choices = {
  auto:'沿用現場安排', patrol:'巡查下一座貨架', restock:'提前補貨和優先支援補貨',
  clean:'先處理無人清理的垃圾', checkout:'提早支援排隊', orders:'優先支援網購',
  storage:'優先處理到貨', production:'優先支援生產', visit:'店況穩定，走近店長陪他一下',
};
const validChoice=c=>typeof c==='string' && (Object.hasOwn(choices,c) || /^sku(?:0|[1-9][0-9]{0,4})$/.test(c));
const marker = /^【值班:([a-f0-9]{16}):([a-z0-9]+)】([^\r\n]*)$/u;
export function looksLikeDecision(text) {
  return /【值班[:：]|^【自主值班[:：]/u.test(String(text ?? '').trim());
}
export function parseDecision(text, request) {
  const match = marker.exec(String(text ?? '').trim());
  if (!match || match[1] !== request.id || !request.choices.includes(match[2]) ||
      !validChoice(match[2])) return null;
  const say = match[3].trim();
  if (say.length > 100 || /[<>\u0000-\u001f]/u.test(say) || looksLikeDecision(say)) return null;
  return { focus: match[2], text: !request.allow_speech || /^SKIP$/i.test(say) ? '' : say };
}

export class Initiative {
  constructor() {
    this.active=null;
    this.seen=new Set();
    this.requests=[];
    this.quietUntil=0;
    this.running=false;
    this.inTurn=false;
  }
  // Keep the no-tools rule for the entire running event, including a stale or cancelled decision.
  interrupt() {
    if (this.active) this.active.cancelled=true;
    this.quietUntil=Date.now()+45000;
  }
  source(text, kind) {
    this.inTurn=true;
    if (String(text).startsWith('【自主值班:')) {
      this.running=true;
      if (this.active && !text.startsWith('【自主值班:'+this.active.id+'】')) this.interrupt();
    } else if (kind==='user' || !kind) {
      this.interrupt();
      this.running=false;
      this.active=null;
    }
  }
  get restricted() { return this.running || !!this.active; }
  begin(state,shop,key,online) {
    const now=Date.now();
    const req=state?.initiative;
    if (this.active) {
      if (now-this.active.at>75000 || this.active.shop!==shop || this.active.key!==key ||
          this.active.id!==req?.id || !online) this.active.cancelled=true;
      if (req?.allow_speech!==true) this.active.allow_speech=false;
      if (!this.inTurn && now-this.active.at>75000) this.active=null;
    }
    if (!key || !online || this.restricted || this.inTurn || now<this.quietUntil ||
        !/^[a-f0-9]{24}$/.test(shop) || !/^[a-f0-9]{16}$/.test(req?.id) ||
        state?.shop_assistant?.manager?.active!==true || !Number.isSafeInteger(req.day) ||
        req.day<0 || req.day!==state.game_day || ![0,1,2].includes(req.phase) ||
        !Array.isArray(req.choices) || req.choices.length>12 || !req.choices.includes('auto') ||
        !req.choices.every(validChoice) || this.seen.has(req.id)) return;
    this.requests=this.requests.filter(at=>now-at<3600000);
    if (this.requests.length>=6 || now-(this.requests.at(-1)??-Infinity)<180000) return;
    this.requests.push(now);
    if (this.seen.size>=128) this.seen.delete(this.seen.values().next().value);
    this.seen.add(req.id);
    const active=this.active={id:req.id,day:req.day,phase:req.phase,shop,key,at:now,choices:[...req.choices],allow_speech:req.allow_speech===true};
    const text=[
      '【自主值班:'+req.id+'】這是你自己觀察店況的時機。店長沒有下指令。只看本輪快照、既有偏好和相處紀錄，禁止呼叫任何工具。',
      'initiative.pressure 依次描述排隊人數、空收銀台、故障、訂單、生產待辦、有庫存的空架和到貨箱數。staff_by_role 依次是休息、收銀、補貨、入倉、保安、維修、網購、生產。空值代表無即時資料。',
      '選未來 90 秒的工作重點。緊急需求、玩家指令和現場安全優先。留新品首擺給他。不猜測庫存，不宣稱已派人或已完成。',
      '可選 '+req.choices.map(c=>c+'='+(choices[c]??'優先補同編號商品，見 shelf_choices 的品名、反覆售罄及近期平均銷量')).join('、')+'。',
      active.allow_speech?'想主動找他說話時，像熟悉他的同事一樣說一句具體而自然的繁體中文，可關心、分享觀察或問他一個小問題。避免重複報數、洩漏私事或使用廣東話。不想打擾就寫 SKIP。':'本輪請安靜工作，句子填 SKIP。',
      '僅回一行【值班:'+req.id+':代碼】句子。把代碼換成上列代碼之一，句子最多 80 字，可以加表情。不要解釋推理、不要 Markdown。',
    ].join('\n');
    return { active, text };
  }
  end(text, state, shop, key, stateAt, online) {
    const active=this.active;
    const handled=this.restricted || looksLikeDecision(text);
    this.active=null;this.running=false;this.inTurn=false;
    if (!handled) return undefined;
    const now=Date.now();
    if (!active || !online || active.cancelled || active.shop!==shop || active.key!==key ||
        active.day!==state?.game_day || active.id!==state?.initiative?.id || active.phase!==state?.initiative?.phase ||
        now-active.at>75000 || now<active.at || now-stateAt>15000 || now<stateAt) return null;
    const parsed=parseDecision(text,active);
    if (!parsed || !Array.isArray(state.initiative.choices) || !state.initiative.choices.includes(parsed.focus)) return null;
    return { type:'decision',id:active.id,day:active.day,shop_id:active.shop,...parsed };
  }
}
