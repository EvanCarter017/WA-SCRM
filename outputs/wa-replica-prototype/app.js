window.WA_START = () => {
  'use strict';
  const KEY='wa-desk-scrm-lifecycle-v06';
  const clone=x=>JSON.parse(JSON.stringify(x));
  const UI_KEY=KEY+':'+window.WA_SITE.user.username;
  let saved=null;try{saved=JSON.parse(localStorage.getItem(UI_KEY)||'null')}catch(e){}
  let data=window.WA_SITE.data;
  const views={dashboard:'首页',inbox:'WhatsApp 会话',emails:'邮件管理',numbers:'号码管理',customers:'客户列表',followups:'跟进闭环','chat-records':'聊天记录',tags:'标签管理','tag-stats':'标签统计',materials:'素材管理',team:'组织架构',members:'账号管理',ai:'AI 能力',prices:'价格表'};
  const defaultTab=new URLSearchParams(location.search).get('tab'),defaultView=defaultTab==='numbers'?'numbers':defaultTab==='chat'?'inbox':'dashboard';
  const initialRouteView=()=>{const r=window.WA_ROUTER?.current();if(r&&r.scope==='agent'&&r.view&&Object.hasOwn(views,r.view))return r.view;const h=location.hash.slice(1);return Object.hasOwn(views,h)?h:defaultView;};
  const subsiteMember=data.members.find(m=>m.id===window.WA_SITE.user.username);
  const ui={view:initialRouteView(),persona:subsiteMember.id,customer:data.customers[0]?.id||'',account:'all',conversationFilter:'all',query:'',customerQuery:'',customerTag:'all',customerStage:'all',customerOwner:'all',tagScope:'team',taskFilter:'pending',profileTab:'details',mobileChat:false,selected:new Set(),drafts:saved?.drafts||{},noteDrafts:saved?.noteDrafts||{},attachments:saved?.attachments||{},profileOpen:saved?.profileOpen!==false,receiveTranslation:saved?.receiveTranslation!==false,attachment:null};
  Object.assign(ui,{openTabs:saved?.openTabs||['inbox','accounts','customers','tags','followups'],navCollapsed:saved?.navCollapsed||false,customerNavOpen:true,accountQuery:'',accountStatus:'all',tagGroup:'all',tagQuery:'',pages:{},pageSizes:{}});
  Object.defineProperty(ui,'attachment',{get(){return ui.customer?ui.attachments[ui.customer]||null:null},set(value){if(ui.customer){if(value)ui.attachments[ui.customer]=value;else delete ui.attachments[ui.customer]}}});
  if(!data.members.some(m=>m.id===ui.persona)){
    data.members.push(clone(subsiteMember));
  }
  let toastTimer=null;
  const $=s=>document.querySelector(s);
  const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const icon=(name,cls='')=>'<span class="icon '+cls+'" data-icon="'+name+'" aria-hidden="true"></span>';
  function paintIcons(root=document) {
    for(const el of root.querySelectorAll('[data-icon]')) {
      const nodes=window.WA_ICONS[el.dataset.icon]; if(!nodes)continue;
      const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
      for(const [k,v] of Object.entries({viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':'1.7','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true'}))svg.setAttribute(k,v);
      for(const [tag,attrs] of nodes){const n=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const [k,v] of Object.entries(attrs))if(k!=='key')n.setAttribute(k,String(v));svg.append(n)}
      el.classList.add('icon');el.replaceChildren(svg);el.removeAttribute('data-icon');
    }
    root.querySelectorAll('button:not([type])').forEach(b=>b.type='button');
    root.querySelectorAll('button[aria-label]').forEach(b=>{if(!b.title)b.title=b.getAttribute('aria-label')});
    root.querySelectorAll('input:not([autocomplete]),textarea:not([autocomplete])').forEach(t=>t.autocomplete='off');
    root.querySelectorAll('input,textarea,select').forEach(t=>{if(!t.name)t.name=t.id||Object.entries(t.dataset).map(([k,v])=>k+'-'+v).join('-')||'field'});
    root.querySelectorAll('input[name="phone"],input[name="number"]:not([data-text-input])').forEach(t=>{t.type='tel';t.inputMode='tel'});
  }
  const me=()=>data.members.find(m=>m.id===ui.persona);
  const manager=()=>subsiteMember.role==='manager';
  const member=id=>data.members.find(m=>m.id===id);
  const account=id=>data.accounts.find(a=>a.id===id);
  const customer=id=>data.customers.find(c=>c.id===id);
  const fidSharedTagGroups=()=>Array.isArray(window.WA_SITE?.shared?.tagGroups)?window.WA_SITE.shared.tagGroups.filter(g=>g&&typeof g==='object'&&typeof g.id==='string').map(g=>({id:g.id,name:g.name,scope:'team',owner:null,shared:true,tags:Array.isArray(g.tags)?g.tags:[]})):[];
  const fidSharedTags=()=>fidSharedTagGroups().flatMap(g=>g.tags.filter(t=>t&&typeof t==='object'&&typeof t.id==='string').map(t=>({id:t.id,name:t.name,group:g.id,color:t.color||'blue',shared:true})));
  const group=id=>fidSharedTagGroups().find(g=>g.id===id)||data.tagGroups.find(g=>g.id===id);
  const tag=id=>fidSharedTags().find(t=>t.id===id)||data.tags.find(t=>t.id===id);
  const myAccounts=()=>data.accounts;
  const myCustomers=()=>data.customers;
  const myTasks=()=>data.tasks;
  const myTags=()=>[...fidSharedTags(),...data.tags.filter(t=>{const g=group(t.group);return g&&!g.shared})];
  const nextId=prefix=>prefix+Date.now().toString(36)+Math.random().toString(36).slice(2,6);
  const initial=s=>String(s||'新').split(/\s+/).map(p=>p[0]).slice(0,2).join('').toUpperCase();
  const avatar=(c,classes='')=>'<span class="avatar '+esc(c.color||'jade')+' '+classes+'">'+esc(c.initials||c.initial||initial(c.name))+openwaAvatar(c)+'</span>';
  const country=c=>c.country==='PR'?'波多黎各':c.country==='US'?'美国':c.country;
// Shared timezone & follow-up due date parsing / Snooze suppression helpers.
// Used identically by the sub-site app (inlined by build-fidelity.cjs), the master page,
// the server overview aggregator (site-api.cjs), and unit tests.
const LC_PURE_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LC_LOCAL_DT = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;
const LC_WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
const LC_WEEKDAY_IDX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const lcDtfCache = new Map();

function lcGetDtf(timeZone) {
  let fmt = lcDtfCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      weekday: 'short',
    });
    lcDtfCache.set(timeZone, fmt);
  }
  return fmt;
}

function lcTzParts(ms, timeZone) {
  const parts = lcGetDtf(timeZone).formatToParts(new Date(ms));
  let year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0, weekday = 0;
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
    else if (p.type === 'hour') hour = Number(p.value) % 24;
    else if (p.type === 'minute') minute = Number(p.value);
    else if (p.type === 'second') second = Number(p.value);
    else if (p.type === 'weekday') weekday = LC_WEEKDAY_IDX[p.value] ?? 0;
  }
  return { year, month, day, hour, minute, second, weekday };
}

// UTC minus local offset in minutes at epoch `ms` for an IANA timezone (same sign as Date#getTimezoneOffset: -480 for UTC+8, +480 for PST, +420 for PDT).
function lcTzOffsetAt(ms, timeZone) {
  const p = lcTzParts(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((ms - asUtc) / 60000);
}

// Converts a wall-clock time in an IANA timezone to exact UTC epoch milliseconds (two-pass DST safe).
function lcTzWallToUtcMs(year, month, day, hour, minute, second, msPart, timeZone) {
  const guess = Date.UTC(year, month - 1, day, hour, minute, second, msPart);
  const off1 = lcTzOffsetAt(guess, timeZone);
  let utc = guess + off1 * 60000;
  const off2 = lcTzOffsetAt(utc, timeZone);
  if (off2 !== off1) utc = guess + off2 * 60000;
  return utc;
}

function lcResolveTz(tz) {
  if (typeof tz === 'number' && Number.isFinite(tz)) return { kind: 'offset', offset: tz };
  if (typeof tz === 'string' && tz) return { kind: 'iana', zone: tz };
  if (tz === undefined && typeof globalThis !== 'undefined' && globalThis.WA_TZ && typeof globalThis.WA_TZ.zone === 'function') {
    const active = globalThis.WA_TZ.zone();
    if (active) return { kind: 'iana', zone: active };
  }
  return { kind: 'local' };
}

function lcPartsIn(ms, tz) {
  const r = lcResolveTz(tz);
  if (r.kind === 'iana') return lcTzParts(ms, r.zone);
  if (r.kind === 'offset') {
    const shifted = new Date(ms - r.offset * 60000);
    return {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      hour: shifted.getUTCHours(),
      minute: shifted.getUTCMinutes(),
      second: shifted.getUTCSeconds(),
      weekday: shifted.getUTCDay(),
    };
  }
  const d = new Date(ms);
  return {
    year: d.getFullYear(),
    month: d.getMonth() + 1,
    day: d.getDate(),
    hour: d.getHours(),
    minute: d.getMinutes(),
    second: d.getSeconds(),
    weekday: d.getDay(),
  };
}

function lcWallMs(year, month, day, hour, minute, second, msPart, tz) {
  const r = lcResolveTz(tz);
  if (r.kind === 'iana') return lcTzWallToUtcMs(year, month, day, hour, minute, second, msPart, r.zone);
  if (r.kind === 'offset') return Date.UTC(year, month - 1, day, hour, minute, second, msPart) + r.offset * 60000;
  return new Date(year, month - 1, day, hour, minute, second, msPart).getTime();
}

// Start of a task's active window: pure YYYY-MM-DD activates at 00:00:00.000 in the target timezone
// (active site timezone in browser, runtime local in Node when tz is omitted, or explicit IANA zone / UTC-minus-local offset);
// full timestamps activate at their exact millisecond.
function lcTaskStartMs(due, tz) {
  if (!due) return NaN;
  const m = LC_PURE_DATE.exec(String(due).trim());
  if (m) return lcWallMs(Number(m[1]), Number(m[2]), Number(m[3]), 0, 0, 0, 0, tz);
  return new Date(due).getTime();
}

// Overdue cutoff of a task: pure YYYY-MM-DD stays "due today" until 23:59:59.999 in the target timezone
// (never falsely overdue at UTC midnight); timestamps use their exact millisecond.
function lcTaskOverdueMs(due, tz) {
  if (!due) return NaN;
  const m = LC_PURE_DATE.exec(String(due).trim());
  if (m) return lcWallMs(Number(m[1]), Number(m[2]), Number(m[3]), 23, 59, 59, 999, tz);
  return new Date(due).getTime();
}

function lcTaskIsOverdue(due, now = Date.now(), tz) {
  const ms = lcTaskOverdueMs(due, tz);
  return Number.isFinite(ms) && now > ms;
}

function lcLocalDateStr(date = new Date(), tz) {
  const ms = date instanceof Date ? date.getTime() : Number(date);
  if (!Number.isFinite(ms)) return '';
  const p = lcPartsIn(ms, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

function lcPrevDateStr(date = Date.now(), tz) {
  const ms = date instanceof Date ? date.getTime() : Number(date);
  if (!Number.isFinite(ms)) return '';
  const p = lcPartsIn(ms, tz);
  const prev = new Date(Date.UTC(p.year, p.month - 1, p.day - 1));
  return `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}-${String(prev.getUTCDate()).padStart(2, '0')}`;
}

function lcFormatClock(date = Date.now(), tz) {
  const ms = date instanceof Date ? date.getTime() : Number(date);
  if (!Number.isFinite(ms)) return '';
  const p = lcPartsIn(ms, tz);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

function lcFormatDateTime(value, tz) {
  if (!value) return '—';
  const ms = value instanceof Date ? value.getTime() : (typeof value === 'number' ? value : Date.parse(value));
  if (!Number.isFinite(ms)) return String(value);
  const p = lcPartsIn(ms, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

function lcFormatDateTimeInput(value, tz) {
  const ms = value ? (value instanceof Date ? value.getTime() : (typeof value === 'number' ? value : Date.parse(value))) : (Date.now() + 3600000);
  const safe = Number.isFinite(ms) ? ms : (Date.now() + 3600000);
  const p = lcPartsIn(safe, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}T${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

// Parses a <input type="datetime-local"> value in the active timezone, or an ISO/timestamp string directly.
function lcParseDateTimeInput(value, tz) {
  const raw = String(value ?? '').trim();
  if (!raw) return NaN;
  const local = LC_LOCAL_DT.exec(raw);
  if (local) {
    return lcWallMs(Number(local[1]), Number(local[2]), Number(local[3]), Number(local[4]), Number(local[5]), Number(local[6] || 0), Number(String(local[7] || '0').padEnd(3, '0')), tz);
  }
  if (LC_PURE_DATE.test(raw)) return lcTaskStartMs(raw, tz);
  return Date.parse(raw);
}

function lcTaskIsToday(due, now = Date.now(), tz) {
  const start = lcTaskStartMs(due, tz);
  if (!Number.isFinite(start)) return false;
  return lcLocalDateStr(start, tz) === lcLocalDateStr(now, tz);
}

function lcTaskIsDue(due, now = Date.now(), tz) {
  return lcTaskIsOverdue(due, now, tz) || lcTaskIsToday(due, now, tz);
}

function lcSnoozeDate(kind, now = Date.now(), tz) {
  const p = lcPartsIn(now, tz);
  let delta = 0;
  if (kind === 'tomorrow') delta = 1;
  else if (kind === '3days') delta = 3;
  else if (kind === 'nextMonday') delta = p.weekday === 1 ? 7 : (8 - p.weekday) % 7;
  const target = new Date(Date.UTC(p.year, p.month - 1, p.day + delta));
  return `${target.getUTCFullYear()}-${String(target.getUTCMonth() + 1).padStart(2, '0')}-${String(target.getUTCDate()).padStart(2, '0')}`;
}

// A future follow-up task suppresses a customer from the immediate "待我回复" queue ONLY while
// the task has not reached its active day/time AND no newer inbound message arrived after scheduling.
function lcAwaitingTaskSuppressed(task, lastInboundAt, now = Date.now(), tz) {
  if (!task || task.done) return false;
  const startMs = lcTaskStartMs(task.due, tz);
  if (!Number.isFinite(startMs) || startMs <= now) return false;
  const scheduledAt = Number(task.scheduledAt) || 0;
  const inboundAt = Number(lastInboundAt) || 0;
  if (inboundAt > 0 && scheduledAt < inboundAt) return false;
  return scheduledAt > 0 || inboundAt === 0;
}

function lcShortDueLabel(due, now = Date.now(), tz) {
  const start = lcTaskStartMs(due, tz);
  if (!Number.isFinite(start)) return '未设置';
  const p = lcPartsIn(start, tz);
  const mm = String(p.month).padStart(2, '0');
  const dd = String(p.day).padStart(2, '0');
  const wk = LC_WEEKDAYS[p.weekday];
  if (lcTaskIsToday(due, now, tz)) return LC_PURE_DATE.test(String(due).trim()) ? '今天' : `今天 ${lcFormatClock(start, tz)}`;
  return `${mm}-${dd}（周${wk}）`;
}

// International dial-code catalog and per-region phone number formatter.
// Shared between the browser bundle (embedded by build-fidelity.cjs) and Node unit tests.
const LC_DIAL_CODES = [
  { id: 'US', code: '1', label: '美国 +1', short: '+1 美国', country: 'US', tz: 'America/New_York', min: 10, max: 10, placeholder: '(512) 555-0192', style: 'nanp' },
  { id: 'PR', code: '1', label: '波多黎各 +1', short: '+1 波多黎各', country: 'PR', tz: 'America/Puerto_Rico', min: 10, max: 10, placeholder: '(787) 555-0192', style: 'nanp' },
  { id: 'CA', code: '1', label: '加拿大 +1', short: '+1 加拿大', country: 'CA', tz: 'America/New_York', min: 10, max: 10, placeholder: '(416) 555-0192', style: 'nanp' },
  { id: 'GB', code: '44', label: '英国 +44', short: '+44 英国', country: 'GB', tz: 'Europe/London', min: 10, max: 10, placeholder: '7911 123456', groups: [4, 6] },
  { id: 'AU', code: '61', label: '澳大利亚 +61', short: '+61 澳洲', country: 'AU', tz: 'Australia/Sydney', min: 9, max: 9, placeholder: '412 345 678', groups: [3, 3, 3] },
  { id: 'DE', code: '49', label: '德国 +49', short: '+49 德国', country: 'DE', tz: 'Europe/Berlin', min: 10, max: 11, placeholder: '151 2345 6789', groups: [3, 4, 4] },
  { id: 'FR', code: '33', label: '法国 +33', short: '+33 法国', country: 'FR', tz: 'Europe/Paris', min: 9, max: 9, placeholder: '6 12 34 56 78', groups: [1, 2, 2, 2, 2] },
  { id: 'ES', code: '34', label: '西班牙 +34', short: '+34 西班牙', country: 'ES', tz: 'Europe/Madrid', min: 9, max: 9, placeholder: '612 345 678', groups: [3, 3, 3] },
  { id: 'IT', code: '39', label: '意大利 +39', short: '+39 意大利', country: 'IT', tz: 'Europe/Rome', min: 9, max: 10, placeholder: '312 345 6789', groups: [3, 3, 4] },
  { id: 'NL', code: '31', label: '荷兰 +31', short: '+31 荷兰', country: 'NL', tz: 'Europe/Amsterdam', min: 9, max: 9, placeholder: '6 1234 5678', groups: [1, 4, 4] },
  { id: 'MX', code: '52', label: '墨西哥 +52', short: '+52 墨西哥', country: 'MX', tz: 'America/Mexico_City', min: 10, max: 10, placeholder: '55 1234 5678', groups: [2, 4, 4] },
  { id: 'BR', code: '55', label: '巴西 +55', short: '+55 巴西', country: 'BR', tz: 'America/Sao_Paulo', min: 10, max: 11, placeholder: '(11) 91234-5678', style: 'br' },
  { id: 'AE', code: '971', label: '阿联酋 +971', short: '+971 阿联酋', country: 'AE', tz: 'Asia/Dubai', min: 9, max: 9, placeholder: '50 123 4567', groups: [2, 3, 4] },
  { id: 'SA', code: '966', label: '沙特 +966', short: '+966 沙特', country: 'SA', tz: 'Asia/Riyadh', min: 9, max: 9, placeholder: '50 123 4567', groups: [2, 3, 4] },
  { id: 'SG', code: '65', label: '新加坡 +65', short: '+65 新加坡', country: 'SG', tz: 'Asia/Singapore', min: 8, max: 8, placeholder: '8123 4567', groups: [4, 4] },
  { id: 'MY', code: '60', label: '马来西亚 +60', short: '+60 马来', country: 'MY', tz: 'Asia/Kuala_Lumpur', min: 9, max: 10, placeholder: '12 345 6789', groups: [2, 3, 5] },
  { id: 'JP', code: '81', label: '日本 +81', short: '+81 日本', country: 'JP', tz: 'Asia/Tokyo', min: 10, max: 10, placeholder: '90-1234-5678', groups: [2, 4, 4], sep: '-' },
  { id: 'KR', code: '82', label: '韩国 +82', short: '+82 韩国', country: 'KR', tz: 'Asia/Seoul', min: 9, max: 10, placeholder: '10-1234-5678', groups: [2, 4, 4], sep: '-' },
  { id: 'HK', code: '852', label: '中国香港 +852', short: '+852 香港', country: 'HK', tz: 'Asia/Hong_Kong', min: 8, max: 8, placeholder: '9123 4567', groups: [4, 4] },
  { id: 'TW', code: '886', label: '中国台湾 +886', short: '+886 台湾', country: 'TW', tz: 'Asia/Taipei', min: 9, max: 9, placeholder: '912 345 678', groups: [3, 3, 3] },
  { id: 'CN', code: '86', label: '中国大陆 +86', short: '+86 中国', country: 'CN', tz: 'Asia/Shanghai', min: 11, max: 11, placeholder: '138 0013 8000', groups: [3, 4, 4] },
  { id: 'OTHER', code: '', label: '其他区号', short: '其他 +', country: 'OTHER', tz: '', min: 8, max: 15, placeholder: '如 +41 79 123 45 67', style: 'other' },
];
const LC_DIAL_BY_PREFIX = LC_DIAL_CODES.filter(x => x.code).slice().sort((a, b) => b.code.length - a.code.length);

function lcDialSpec(dialId) {
  return LC_DIAL_CODES.find(x => x.id === dialId) || LC_DIAL_CODES[0];
}

function lcFormatDigitGroups(raw, groups, sep = ' ') {
  const parts = [];
  let pos = 0;
  for (const size of groups) {
    if (pos >= raw.length) break;
    parts.push(raw.slice(pos, pos + size));
    pos += size;
  }
  if (pos < raw.length) parts.push(raw.slice(pos));
  return parts.join(sep);
}

function lcFormatLocalPhone(rawDigits, dialId = 'US') {
  const spec = lcDialSpec(dialId);
  const d = String(rawDigits || '').replace(/\D/g, '').slice(0, spec.max || 15);
  if (!d) return '';
  if (spec.style === 'nanp') {
    if (d.length <= 2) return d;
    if (d.length === 3) return `(${d})`;
    if (d.length <= 6) return `(${d.slice(0, 3)}) ${d.slice(3)}`;
    return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
  }
  if (spec.style === 'br') {
    if (d.length <= 1) return d;
    if (d.length === 2) return `(${d})`;
    if (d.length <= 6) return `(${d.slice(0, 2)}) ${d.slice(2)}`;
    if (d.length <= 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
    return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
  }
  if (spec.style === 'other') {
    return '+' + lcFormatDigitGroups(d, [3, 4, 4, 4], ' ');
  }
  return lcFormatDigitGroups(d, spec.groups || [3, 4, 4], spec.sep || ' ');
}

// Detect a pasted international prefix (e.g. "+1 (303) 944-4124", "+44 7911 123456", or 11-digit "13039444124" under +1).
function lcDetectDialAndLocal(rawInput, currentDialId = 'US') {
  const text = String(rawInput || '').trim();
  const allDigits = text.replace(/\D/g, '');
  if (text.startsWith('+') || text.startsWith('00')) {
    const clean = text.startsWith('00') ? allDigits.slice(2) : allDigits;
    for (const item of LC_DIAL_BY_PREFIX) {
      if (clean.startsWith(item.code) && clean.length > item.code.length) {
        const rest = clean.slice(item.code.length);
        let picked = item.id;
        if (item.code === '1') {
          if (/^(787|939)/.test(rest)) picked = 'PR';
          else if (currentDialId === 'CA' || currentDialId === 'PR') picked = currentDialId;
          else picked = 'US';
        }
        // WhatsApp legacy mobile prefix in Mexico (+521 + 10 digits) -> normalize to 10-digit local MX so last digit is never truncated
        if (picked === 'MX' && rest.length === 11 && rest.startsWith('1')) {
          return { dialId: 'MX', localDigits: rest.slice(1) };
        }
        return { dialId: picked, localDigits: rest };
      }
    }
    if (clean.length >= 7) return { dialId: 'OTHER', localDigits: clean };
  }
  const cur = lcDialSpec(currentDialId);
  if (cur.code === '1' && allDigits.length === 11 && allDigits.startsWith('1')) {
    return { dialId: currentDialId, localDigits: allDigits.slice(1) };
  }
  if (cur.code && cur.code.length >= 2 && allDigits.startsWith(cur.code) && allDigits.length > cur.max && allDigits.length <= cur.max + cur.code.length) {
    return { dialId: currentDialId, localDigits: allDigits.slice(cur.code.length) };
  }
  return { dialId: currentDialId, localDigits: allDigits };
}

// Handles live input & Backspace across formatting delimiters (e.g. Backspace after "(303)" deletes the "3").
function lcApplyPhoneEdit({ rawValue, selectionStart = null, prevValue = '', prevDigits = '', inputType = '', dialId = 'US' }) {
  const raw = String(rawValue || '');
  const caret = selectionStart == null ? raw.length : Math.max(0, Math.min(raw.length, selectionStart));
  const looksInternationalPaste = (raw.trim().startsWith('+') || raw.trim().startsWith('00')) && dialId !== 'OTHER' && raw.replace(/\D/g, '').length >= 7;
  const spec = lcDialSpec(dialId);
  const looksPrefixedPaste = !looksInternationalPaste && spec.code && raw.replace(/\D/g, '').length > spec.max && lcDetectDialAndLocal(raw, dialId).localDigits.length <= spec.max;
  if (looksInternationalPaste || looksPrefixedPaste) {
    const det = lcDetectDialAndLocal(raw, dialId);
    const local = det.localDigits.slice(0, lcDialSpec(det.dialId).max || 15);
    const formatted = lcFormatLocalPhone(local, det.dialId);
    return { dialId: det.dialId, localDigits: local, formatted, caret: formatted.length };
  }
  let digitsBefore = raw.slice(0, caret).replace(/\D/g, '').length;
  let local = raw.replace(/\D/g, '');
  if (inputType === 'deleteContentBackward' && local === prevDigits && raw.length < prevValue.length && digitsBefore > 0) {
    local = local.slice(0, digitsBefore - 1) + local.slice(digitsBefore);
    digitsBefore -= 1;
  }
  local = local.slice(0, spec.max || 15);
  const formatted = lcFormatLocalPhone(local, dialId);
  let nextCaret = formatted.length;
  if (digitsBefore < local.length) {
    let seen = 0;
    nextCaret = 0;
    for (let i = 0; i < formatted.length; i++) {
      if (/\d/.test(formatted[i])) seen++;
      nextCaret = i + 1;
      if (seen >= digitsBefore) break;
    }
    if (digitsBefore === 0) nextCaret = formatted.startsWith('(') || formatted.startsWith('+') ? 1 : 0;
  }
  return { dialId, localDigits: local, formatted, caret: nextCaret };
}

function lcPhoneE164Digits(dialId, localRaw) {
  const spec = lcDialSpec(dialId);
  const local = String(localRaw || '').replace(/\D/g, '').slice(0, spec.max || 15);
  if (!local) return '';
  return spec.code ? spec.code + local : local;
}

function lcComposeFullPhone(dialId, localRaw) {
  const spec = lcDialSpec(dialId);
  const local = String(localRaw || '').replace(/\D/g, '').slice(0, spec.max || 15);
  if (!local) return '';
  const formatted = lcFormatLocalPhone(local, dialId);
  return spec.code ? `+${spec.code} ${formatted}` : formatted;
}

function lcPhoneReadyForCheck(dialId, localRaw) {
  const spec = lcDialSpec(dialId);
  const local = String(localRaw || '').replace(/\D/g, '').slice(0, spec.max || 15);
  const min = spec.min || 7, max = spec.max || 15;
  const e164 = local ? (spec.code ? spec.code + local : local) : '';
  const ready = local.length >= min && e164.length >= 7 && e164.length <= 15;
  const exact = ready && spec.id !== 'OTHER' && local.length === max;
  return { ready, exact, e164, localLen: local.length, min, max };
}

function lcPhoneMatchKeys(raw) {
  if (raw === null || raw === undefined) return [];
  let text = String(raw).trim();
  if (!text || /@(g\.us|lid)$/i.test(text)) return [];
  if (text.includes('@')) text = text.split('@')[0];
  let d = text.replace(/\D/g, '');
  if (text.startsWith('00') && d.length >= 9) d = d.slice(2);
  if (d.length < 7 || d.length > 15 || /^0+$/.test(d)) return [];
  const keys = [d];
  const add = k => { if (k && !keys.includes(k)) keys.push(k); };
  if (d.length === 10 && /^[2-9]/.test(d)) add('1' + d);
  else if (d.length === 11 && d.startsWith('1') && /^[2-9]/.test(d[1])) add(d.slice(1));
  if (d.length === 12 && d.startsWith('52') && d[2] !== '1') add('521' + d.slice(2));
  else if (d.length === 13 && d.startsWith('521')) add('52' + d.slice(3));
  if (d.length === 12 && d.startsWith('54') && d[2] !== '9') add('549' + d.slice(2));
  else if (d.length === 13 && d.startsWith('549')) add('54' + d.slice(3));
  return keys;
}

function lcPhonesEquivalent(a, b) {
  const ka = lcPhoneMatchKeys(a);
  if (!ka.length) return false;
  const kb = lcPhoneMatchKeys(b);
  if (!kb.length) return false;
  for (const k of ka) {
    if (kb.includes(k)) return true;
  }
  return false;
}

// Parse storefront deep-link phone numbers without misclassifying bare 10-digit US/PR/CA numbers
// (e.g. "3105551234" must become US +1 (310) 555-1234, never NL +31, and "+521..." must never truncate).
function lcParseDeepLinkPhone(rawPhone, { countryHint = '', hadRawPlus = false } = {}) {
  const fallbackDial = countryHint && LC_DIAL_CODES.some(z => z.id === countryHint) ? countryHint : 'US';
  const text = String(rawPhone || '').trim();
  if (!text) return { dialId: fallbackDial, localDigits: '', localPhone: '', e164Digits: '' };
  const is00 = text.startsWith('00');
  const hasPlus = Boolean(hadRawPlus) || text.startsWith('+') || is00;
  const rawDigits = text.replace(/\D/g, '');
  const cleanDigits = is00 ? rawDigits.slice(2) : rawDigits;
  if (!cleanDigits) return { dialId: fallbackDial, localDigits: '', localPhone: '', e164Digits: '' };

  const hintSpec = lcDialSpec(fallbackDial);
  const isNanpHint = hintSpec.code === '1';
  let det;
  if (hasPlus) {
    det = lcDetectDialAndLocal('+' + cleanDigits, fallbackDial);
    // Recover "+7876744579" (explicit '+' missing leading '1' under US/PR/CA hint) only when no country prefix matched
    if (det.dialId === 'OTHER' && isNanpHint && cleanDigits.length === 10 && /^[2-9]/.test(cleanDigits)) {
      det = { dialId: /^(787|939)/.test(cleanDigits) ? 'PR' : fallbackDial, localDigits: cleanDigits };
    }
  } else if (countryHint && hintSpec.code && !isNanpHint) {
    const mxExtra = fallbackDial === 'MX' ? 1 : 0;
    if (
      cleanDigits.startsWith(hintSpec.code) &&
      cleanDigits.length >= hintSpec.code.length + hintSpec.min &&
      cleanDigits.length <= hintSpec.code.length + hintSpec.max + mxExtra
    ) {
      det = lcDetectDialAndLocal('+' + cleanDigits, fallbackDial);
    } else if (cleanDigits.length >= hintSpec.min && cleanDigits.length <= hintSpec.max) {
      det = { dialId: fallbackDial, localDigits: cleanDigits };
    } else if (cleanDigits.length >= 11) {
      det = lcDetectDialAndLocal('+' + cleanDigits, fallbackDial);
    } else {
      det = { dialId: fallbackDial, localDigits: cleanDigits };
    }
  } else if (cleanDigits.length === 10 && /^[2-9]/.test(cleanDigits)) {
    det = { dialId: /^(787|939)/.test(cleanDigits) ? 'PR' : fallbackDial, localDigits: cleanDigits };
  } else if (cleanDigits.length === 11 && cleanDigits.startsWith('1') && /^[2-9]/.test(cleanDigits[1])) {
    const rest = cleanDigits.slice(1);
    det = { dialId: /^(787|939)/.test(rest) ? 'PR' : fallbackDial, localDigits: rest };
  } else if (cleanDigits.length >= 11) {
    det = lcDetectDialAndLocal('+' + cleanDigits, fallbackDial);
  } else {
    det = lcDetectDialAndLocal(cleanDigits, fallbackDial);
  }

  let dialId = det.dialId || fallbackDial;
  if (dialId === 'US' && countryHint === 'PR') dialId = 'PR';
  const maxLen = lcDialSpec(dialId).max || 15;
  const localDigits = String(det.localDigits || '').replace(/\D/g, '').slice(0, maxLen);
  const localPhone = lcFormatLocalPhone(localDigits, dialId);
  const e164Digits = lcPhoneE164Digits(dialId, localDigits);
  return { dialId, localDigits, localPhone, e164Digits };
}

  const sameDay=(a,b=new Date())=>{const ms=lcTaskStartMs(a),bm=b instanceof Date?b.getTime():Number(b);return Number.isFinite(ms)&&Number.isFinite(bm)&&lcLocalDateStr(ms)===lcLocalDateStr(bm)};
  const beforeToday=a=>lcTaskIsOverdue(a);
  function dateLabel(a,includeTime=true){if(!a)return '未设置';const pure=LC_PURE_DATE.test(String(a).trim());const ms=lcTaskStartMs(a);if(!Number.isFinite(ms))return '未设置';const p=lcPartsIn(ms);const day=sameDay(a)?'今天':(p.month+'月'+p.day+'日')+(pure?'（周'+LC_WEEKDAYS[p.weekday]+'）':'');return pure||!includeTime?day:day+' '+lcFormatClock(ms)}
  const inputDate=a=>lcFormatDateTimeInput(a);
  const option=(value,label,selected)=>'<option value="'+esc(value)+'"'+(value===selected?' selected':'')+'>'+esc(label)+'</option>';
  const stateText=a=>'<span class="state-text '+(a.state==='reconnect'?'warn':'')+'"><span class="state-dot '+(a.state==='reconnect'?'warning':a.state==='pending'?'offline':'')+'"></span>'+(a.state==='online'?'在线':a.state==='reconnect'?'需重新连接':'待连接')+'</span>';
  function tagsHTML(c,max=99,remove=false){return c.tags.filter(id=>tag(id)).slice(0,max).map(id=>{const t=tag(id);return '<span class="tag '+esc(t.color)+'">'+esc(t.name)+(remove?'<button class="icon-button" aria-label="移除标签'+esc(t.name)+'" data-action="removeTag" data-customer="'+esc(c.id)+'" data-id="'+esc(t.id)+'">'+icon('X')+'</button>':'')+'</span>'}).join('')}
  const unreadCount=()=>myCustomers().reduce((n,c)=>n+c.unread,0);
  const pendingTasks=()=>myTasks().filter(t=>!t.done);
  const draft=c=>ui.drafts[c.id]||{text:'',translated:'',source:''};
  function persist(){try{localStorage.setItem(UI_KEY,JSON.stringify({version:6,receiveTranslation:ui.receiveTranslation,drafts:ui.drafts,noteDrafts:ui.noteDrafts,attachments:ui.attachments,openTabs:ui.openTabs,navCollapsed:ui.navCollapsed}))}catch(e){}window.WA_SITE.save(data)}
  function toast(message,undo=null) {
    const box=$('#toast'),host=$('#dialog').open?$('#dialog'):document.body;if(box.parentElement!==host)host.append(box);box.dataset.dismissOnClose=undo&&$('#dialog').open?'1':'';box.replaceChildren(document.createTextNode(message));
    if(undo){const button=document.createElement('button');button.type='button';button.textContent='撤销';button.addEventListener('click',()=>{clearTimeout(toastTimer);undo();box.classList.remove('show')},{once:true});box.append(button);const dismiss=document.createElement('button');dismiss.type='button';dismiss.className='toast-close';dismiss.setAttribute('aria-label','关闭提示');dismiss.textContent='×';dismiss.addEventListener('click',()=>{clearTimeout(toastTimer);box.classList.remove('show')},{once:true});box.append(dismiss)}
    box.classList.add('show');clearTimeout(toastTimer);toastTimer=setTimeout(()=>box.classList.remove('show'),undo?6000:3800);
  }
  function addActivity(id,text){(data.activities[id]??=[]).unshift({text,by:me().name,time:'刚刚',createdAt:new Date().toISOString()});const c=customer(id);if(c)c.updatedAt=new Date().toISOString()}
  function navigate(view,historyMode='push',routeOpts={}) {
    ui.view=Object.hasOwn(views,view)?view:defaultView;if(['team','members'].includes(ui.view)&&!manager())ui.view='inbox';ui.selected.clear();
    if(ui.view==='inbox'){if(routeOpts.customerId){ui.customer=routeOpts.customerId;if(typeof fid!=='undefined'){fid.waTab='chat';fid.chatOpen=true;}ui.mobileChat=true;}else if(routeOpts.listOnly){if(typeof fid!=='undefined')fid.chatOpen=false;ui.mobileChat=false;}}
    if(window.WA_ROUTER){const target=window.WA_ROUTER.pathForAgentView(ui.view,{customerId:routeOpts.customerId||(ui.view==='inbox'&&typeof fid!=='undefined'&&fid.chatOpen&&ui.mobileChat?ui.customer:''),tab:ui.view==='followups'?(routeOpts.tab||(typeof lcState!=='undefined'?lcState.followTab:'todo')):undefined,query:routeOpts.query});window.WA_ROUTER[historyMode==='replace'?'replace':'push'](target,{silent:true});}
    render();
  }
  function selectedCustomer(){const scope=myCustomers().filter(c=>ui.view!=='inbox'||ui.account==='all'||c.account===ui.account);let c=customer(ui.customer);if(!c||!scope.some(x=>x.id===c.id)){c=scope[0];ui.customer=c?.id||null}return c}
  function renderNav() {
    const allowed=Object.keys(views).filter(id=>!['team','members'].includes(id)||manager());ui.openTabs=ui.openTabs.filter(id=>allowed.includes(id));if(!ui.openTabs.includes(ui.view))ui.openTabs.push(ui.view);
    $('#app-shell').classList.toggle('nav-collapsed',ui.navCollapsed);
    $('#nav').innerHTML=menuHTML();
    $('#header-tasks').textContent=pendingTasks().length;$('#header-tasks').hidden=!pendingTasks().length;
    $('#workspace-tabs').innerHTML=ui.openTabs.map(id=>'<div class="workspace-tab '+(id===ui.view?'active':'')+'"><a href="/'+id+'" data-nav="'+id+'"'+(id===ui.view?' aria-current="page"':'')+'>'+icon(viewIcon(id))+'<span>'+views[id]+'</span></a>'+(id==='inbox'||id==='dashboard'||id!==ui.view?'':'<button class="icon-button" aria-label="关闭'+views[id]+'页签" data-action="closeTab" data-id="'+id+'">'+icon('X')+'</button>')+'</div>').join('');
    const collapse=$('.collapse-button');collapse.setAttribute('aria-label',ui.navCollapsed?'展开菜单':'折叠菜单');collapse.innerHTML=icon(ui.navCollapsed?'PanelLeftOpen':'PanelLeftClose')+'<span class="nav-label">'+(ui.navCollapsed?'展开':'收起')+'</span>';
    persist();
  }
  function render() {
    if(!renderSignInState())return;
    const active=document.activeElement,action=active?.dataset?.action,actionId=active?.dataset?.id,activeId=active?.id,stage=active?.dataset?.stage,nav=active?.dataset?.nav;
    const old=$('#messages'),position=old?{customer:old.dataset.customer,top:old.scrollTop,bottom:old.scrollHeight-old.clientHeight-old.scrollTop}:null;
    renderNav();const pages={dashboard:renderDashboard,numbers:renderOpenwaNumbers,inbox:renderInbox,accounts:renderAccounts,customers:renderCustomers,tags:renderTags,followups:renderFollowups,team:renderTeam,members:renderMembers,'chat-records':renderChatRecords,'tag-stats':renderTagStats,materials:renderMaterials,ai:renderAiPage,prices:renderPriceList,emails:renderEmailInboxHost};
    $('#view').innerHTML=pages[ui.view]();paintIcons();
    if(ui.view==='inbox')requestAnimationFrame(()=>{const el=$('#messages');if(el)el.scrollTop=position&&position.customer===el.dataset.customer&&position.bottom>40?position.top:el.scrollHeight});
    let target=activeId?document.getElementById(activeId):null;
    if(!target&&action)target=[...document.querySelectorAll('[data-action]')].find(e=>e.dataset.action===action&&e.dataset.id===actionId);
    if(!target&&stage)target=document.querySelector('[data-stage="'+stage+'"]');
    if(!target&&nav)target=document.querySelector('[data-nav="'+nav+'"]');
    if(target&&target.getBoundingClientRect().width>0)target.focus({preventScroll:true});
  }
  function pageHeader(unused,title,desc,actions=''){return '<div class="page-heading"><div><h1>'+title+'</h1><p>'+desc+'</p></div><div class="heading-actions">'+actions+'</div></div>'}
  function empty(title,description){return '<div class="empty-state">'+icon('Inbox')+'<strong>'+esc(title)+'</strong><p>'+esc(description)+'</p></div>'}
  function filteredConversations(){let list=myCustomers().filter(c=>ui.account==='all'||c.account===ui.account);if(ui.conversationFilter==='unread')list=list.filter(c=>c.unread>0);if(ui.conversationFilter==='reply')list=list.filter(c=>((data.messages[c.id]||[]).at(-1)?.side||'in')==='in');if(ui.conversationFilter==='star')list=list.filter(c=>c.star);list=openwaOrder(list);const q=ui.query.trim().toLowerCase();if(q){if(typeof lcSearchMatch==='function'){list=list.filter(c=>Boolean(lcSearchMatch(c,q)));}else{const qd=q.replace(/\D/g,'');list=list.filter(c=>{const tagNames=(c.tags||[]).map(id=>tag(id)?.name||'').join(' ');const hay=[c.name,c.phone,c.email,c.notes,c.id,c.waChat,tagNames].join(' ').toLowerCase();if(hay.includes(q))return true;if(qd.length>=4&&String(c.phone||'').replace(/\D/g,'').includes(qd))return true;return false;});list.sort((a,b)=>(String(a.name||'').toLowerCase().includes(q)?0:1)-(String(b.name||'').toLowerCase().includes(q)?0:1));}}return list}
  function conversationRows() {
    return filteredConversations().map(c=>{const a=account(c.account);return '<button class="conversation '+(fid.chatOpen&&c.id===ui.customer?'selected':'')+'" aria-label="打开'+esc(c.name)+'的会话" data-action="openConversation" data-id="'+c.id+'">'+avatar(c)+'<span class="conversation-main"><span class="conversation-line"><strong>'+esc(c.name)+'</strong><time>'+esc(openwaLastLabel(c))+'</time></span><span class="conversation-preview"><span>'+esc(c.preview)+'</span>'+(c.unread?'<span class="unread">'+c.unread+'</span>':'')+'</span><span class="conversation-account"><span>'+(ui.account==='all'?'<span class="state-dot '+(a?.state==='online'?'':a?.state==='pending'?'offline':'warning')+'"></span>'+esc(a?.name):esc(c.stage))+'</span>'+(c.star?icon('Star'):'<span class="mini-stage">'+esc(tag(c.tags[0])?.name||c.stage)+'</span>')+'</span></span></button>'}).join('')||empty('没有匹配会话','切换筛选，或清空搜索后再试。');
  }
  function renderInbox() {
    const c=selectedCustomer();
    return '<section class="inbox-page"><div class="workspace-switch" aria-label="WhatsApp 工作区"><a class="active" href="#inbox" data-nav="inbox">'+icon('MessagesSquare')+'聚合会话</a><a href="#accounts" data-nav="accounts">'+icon('PanelsTopLeft')+'账号列表</a></div><div class="inbox-layout '+(ui.mobileChat?'mobile-chat':'mobile-list')+'"><section class="conversation-pane" aria-label="会话列表"><div class="conversation-top"><div class="conversation-title"><h1>客户会话 <span>'+myCustomers().filter(c=>ui.account==='all'||c.account===ui.account).length+'</span></h1><button class="icon-button" data-action="addCustomer" aria-label="新增客户">'+icon('SquarePen')+'</button></div><div class="account-select">'+icon('MessageCircle')+'<select id="account-filter" aria-label="按 WhatsApp 账号查看">'+option('all',manager()?'全部团队账号':'我的全部账号',ui.account)+myAccounts().map(a=>option(a.id,a.name+(a.state!=='online'?' · 待连接':''),ui.account)).join('')+'</select>'+icon('ChevronDown')+'</div><label class="search-field">'+icon('Search')+'<input id="conversation-search" aria-label="搜索会话" placeholder="搜索客户或号码…" value="'+esc(ui.query)+'"></label><div class="chips" role="group" aria-label="会话筛选">'+[['all','全部'],['unread','未读'],['reply','待回复'],['star','星标']].map(([id,title])=>'<button class="chip '+(ui.conversationFilter===id?'active':'')+'" data-action="conversationFilter" data-id="'+id+'" aria-pressed="'+(ui.conversationFilter===id)+'">'+title+'</button>').join('')+'</div></div><div class="conversation-list" id="conversation-list">'+conversationRows()+'</div><div class="conversation-footer">'+icon('ShieldCheck')+(manager()?'当前为团队视角':'当前为我的工作范围')+'</div></section>'+(c?chatHTML(c):'<section class="chat-pane"><div class="chat-empty">'+empty('选择客户后继续沟通','也可以新建一位客户。')+'</div></section>')+toolsRailHTML(c)+'</div></section>';
  }
  function chatHTML(c) {
    const a=account(c.account),online=a?.state==='online';return '<section class="chat-pane" aria-label="'+esc(c.name)+'的会话"><div class="chat-heading"><button class="icon-button back-list" data-action="backList" aria-label="返回会话列表">'+icon('ArrowLeft')+'</button>'+avatar(c)+'<div class="chat-person"><h2>'+esc(c.name)+'</h2><div class="customer-sub"><span>'+esc(a?.name)+'</span><span class="separator"></span><span>'+esc(aiLanguageLabel(c))+'</span></div></div><div class="chat-heading-actions"><button class="icon-button star-action '+(c.star?'active':'')+'" data-action="star" data-id="'+esc(c.id)+'" aria-label="'+(c.star?'取消星标':'星标客户')+'" aria-pressed="'+Boolean(c.star)+'">'+icon('Star')+'</button><button class="button small" data-action="followup" data-id="'+esc(c.id)+'">'+icon('CalendarPlus')+'安排跟进</button><button class="icon-button mobile-profile" data-action="profile" data-id="'+esc(c.id)+'" aria-label="查看客户资料">'+icon('ContactRound')+'</button><button class="icon-button mobile-tools" data-action="chatTools" data-id="'+esc(c.id)+'" aria-label="更多会话工具">'+icon('EllipsisVertical')+'</button></div></div><div class="source-strip">'+icon(c.source==='Facebook 广告'?'Target':'Link')+'<strong>'+esc(c.source)+'</strong><span>'+esc(c.campaign||'客户来源')+'</span></div>'+(online?'':'<div class="connection-banner">'+icon('WifiOff')+'<div><strong>'+esc(a?.name||'账号')+' 待连接</strong><span>当前草稿会保留，连接后可继续处理。</span></div><button class="button small" data-action="connect" data-id="'+esc(c.account||'')+'">重新连接</button></div>')+'<div class="messages" id="messages" data-customer="'+esc(c.id)+'" role="log" aria-label="会话消息" tabindex="0">'+messagesHTML(c)+'</div>'+composerHTML(c)+'</section>';
  }
  function conversationMessages(c) {
    return data.messages[c.id]||(c.preview==='新建客户档案'?[]:[{id:'seed'+c.id,side:'in',text:c.preview,translated:c.translation,time:c.last}]);
  }
  function messagesHTML(c,{list=conversationMessages(c),showTranslation=ui.receiveTranslation&&!(typeof fid!=='undefined'&&fid.waHideTranslations),emptyHint='输入消息开始对话。'}={}) {
    if(!list.length)return empty('还没有会话消息',emptyHint);
    let lastDay='',prevSide='',prevLegacy='',prevSender='';return list.map(m=>{const day=openwaDayLabel(m),separator=day!==lastDay?'<div class="day-separator">'+day+'</div>':'';lastDay=day;if(m.type==='handoff'&&typeof openwaHandoffDividerHTML==='function'){prevSide='';prevLegacy='';prevSender='';return separator+openwaHandoffDividerHTML(m);}const leg=m.legacyAccount||'',snd=m.side==='in'?(m.author||m.senderPhone||m.senderName||''):'',cont=!separator&&prevSide===m.side&&prevLegacy===leg&&prevSender===snd;prevSide=m.side;prevLegacy=leg;prevSender=snd;const meta='<span class="message-meta">'+(typeof openwaMessageMetaPrefix==='function'?openwaMessageMetaPrefix(m):'')+esc(openwaTimeLabel(m))+(m.side==='out'?openwaMessageMark(m):'')+'</span>',caption=openwaCaption(c,m),shown=m.translated&&showTranslation;const isStk=m.type==='sticker'&&!m.revoked&&!caption&&!shown&&!m.attachment&&Boolean(openwaMediaUrl(c,m));const pm=typeof priceMatchSideHTML==='function'?priceMatchSideHTML(c,m):'';return separator+'<div class="message-row '+(m.side==='out'?'out':'')+(cont?' is-group-cont':' is-group-first')+(m.revoked?' is-revoked':'')+(isStk?' is-sticker':'')+(pm?' has-price-match':'')+(typeof openwaMsgRowClass==='function'?openwaMsgRowClass(c,m):'')+'" data-msg-id="'+esc(m.id||'')+'"'+(m.wa?' data-wa-id="'+esc(m.wa)+'"':'')+'>'+(typeof openwaMsgCheckHTML==='function'?openwaMsgCheckHTML(c,m):'')+openwaMessageAvatarHTML(c,m)+'<div class="message-col"><div class="message-bubble">'+openwaMediaHTML(c,m)+(caption?'<div class="message-text">'+esc(caption)+(shown?'':meta)+'</div>':'')+(m.attachment?'<div class="attachment">'+icon('File')+esc(m.attachment)+'</div>':'')+(shown?'<div class="message-translation"><span class="translation-label">'+icon('Languages')+'译文</span><div>'+esc(m.translated)+meta+'</div></div>':'')+(caption||shown?'':meta)+(shown?'':(typeof aiTranslationPendingHTML==='function'?aiTranslationPendingHTML(c,m):''))+'</div>'+openwaReactionsHTML(m)+'</div>'+pm+'</div>'}).join('');
  }
  function composerHTML(c) {
    const d=draft(c),online=account(c.account)?.state==='online',enabled=online&&(d.text.trim()||ui.attachment);
    return '<div class="composer"><div id="ai-lang-mismatch">'+aiLanguageMismatchHTML(c)+'</div><div id="translation-preview">'+previewHTML(c)+'</div><div class="composer-tools">'+aiLanguagePicker(c)+aiGuardHTML(c)+'<span class="composer-tools-sep" aria-hidden="true"></span>'+priceQuoteButton()+aiRewriteButton()+materialsPickerButton()+(openwaIsGroup(c)?'':'<button type="button" class="composer-chip" data-action="assignTags" data-id="'+esc(c.id)+'" aria-label="设置标签" title="设置标签 / 选择列表">'+icon('Tags')+'<span>设置标签</span></button><button type="button" class="composer-chip" data-action="profile" data-id="'+esc(c.id)+'" aria-label="客户档案" title="查看客户档案">'+icon('ContactRound')+'<span>客户档案</span></button>')+'<span class="language-hint" data-state="'+esc(aiDraftBadge(c))+'"'+(aiDraftBadge(c)?'':' hidden')+'>'+esc(aiDraftBadge(c))+'</span><span class="composer-keys" title="'+esc(aiEnterHint(c))+'">'+esc(aiKeysShort(c))+'</span></div><div class="composer-input">'+openwaAttachButton()+'<textarea id="composer-text" rows="1" aria-label="消息内容" placeholder="输入消息…">'+esc(d.text)+'</textarea>'+openwaEmojiButton()+'<button class="send-button" data-action="send" aria-label="发送消息"'+(!enabled?' disabled':'')+'>'+icon('Send')+'</button></div></div>';
  }
  function previewHTML(c){const d=draft(c);if(!d.translated&&!ui.attachment)return '';return (d.translated?'<div class="translation-preview"><small>发送前预览 · '+esc(aiCustomerLanguage(c))+'译文</small>'+esc(d.translated)+'</div>':'')+(ui.attachment?'<div class="translation-preview"><small>附件</small>'+esc(ui.attachment)+' <button class="link" data-action="removeAttachment">移除</button></div>':'')}
  function localTime(c){const tz=c?.timezone||window.WA_TZ?.zone?.()||'';try{return tz?new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false,timeZone:tz}).format(new Date()):lcFormatClock()}catch(e){return lcFormatClock()}}
  function profileHTML(c,drawer=false) {
    const m=member(c.owner),a=account(c.account),task=data.tasks.filter(t=>t.customer===c.id&&!t.done).sort((a,b)=>new Date(a.due)-new Date(b.due))[0],dirty=Object.hasOwn(ui.noteDrafts,c.id);
    const details='<section class="profile-section"><h3>客户标签<button class="link" data-action="assignTags" data-id="'+c.id+'">'+icon('Plus')+'添加</button></h3><div class="tag-row">'+(tagsHTML(c,99,true)||'<span class="muted">还没有标签</span>')+'</div></section><section class="profile-section"><h3>客户归属'+(manager()?'<button class="link" data-action="transfer" data-id="'+c.id+'">转交</button>':'')+'</h3><div class="info-row"><span>负责人</span><span class="small-avatar">'+avatar(m||{name:'未分配'},'small')+esc(m?.name||'未分配')+'</span></div><div class="info-row"><span>聊天账号</span><span>'+esc(a?.name)+'</span></div>'+(c.contactRefs.length>1?'<button class="duplicate-note" data-action="duplicate" data-id="'+c.id+'">'+icon('Copy')+'另有 '+(c.contactRefs.length-1)+' 个账号接触记录'+icon('ChevronRight')+'</button>':'')+'</section><section class="profile-section"><h3>来源信息</h3><div class="profile-origin">'+icon('Target')+esc(c.source)+'</div><div class="origin-details">'+esc(c.campaign||'未关联广告活动')+'<br>'+esc(c.ad||'来源详情待补充')+'</div></section><div class="profile-permission">归属及可见范围为待确认方案。</div>';
    const activity=(data.activities[c.id]||[]).map(item=>'<div class="activity">'+esc(item.text)+'<small>'+esc(item.by)+' · '+esc(item.time)+'</small></div>').join('')||empty('还没有跟进记录','更新标签、备注或安排跟进后会显示在这里。');
    const notes='<textarea class="profile-note" data-note-customer="'+c.id+'" id="customer-note-'+c.id+(drawer?'-drawer':'')+'" aria-label="客户备注" placeholder="记下客户需求或下一步计划…">'+esc(dirty?ui.noteDrafts[c.id]:c.notes)+'</textarea><div class="note-save"><span role="status">'+(dirty?'未保存的修改':'已保存')+'</span><button class="button small" data-action="saveNote" data-id="'+c.id+'">保存备注</button></div>';
    return '<aside class="customer-profile'+(drawer?' in-drawer':'')+'" aria-label="客户资料"><div class="profile-head"><span>客户资料</span><button class="icon-button" '+(drawer?'data-action="close" aria-label="关闭客户资料"':'data-action="toggleProfile" aria-label="收起客户资料"')+'>'+icon('X')+'</button></div><div class="profile-top"><div class="profile-topline">'+avatar(c,'large')+'<div><h2>'+esc(c.name)+'</h2><p>'+esc(c.phone)+'</p></div></div><div class="profile-location"><span>'+esc(country(c))+'，'+esc(c.city)+'</span><span>当地 '+esc(localTime(c))+'</span></div></div><div class="profile-stage"><span>客户阶段</span><select data-stage="'+c.id+'" aria-label="客户阶段">'+['新客户','跟进中','已报价','已成交','培育中'].map(s=>option(s,s,c.stage)).join('')+'</select></div><section class="profile-next"><div class="profile-next-title"><strong>下一步跟进</strong><button class="icon-button" aria-label="新增跟进" data-action="followup" data-id="'+c.id+'">'+icon('Plus')+'</button></div>'+(task?'<div class="followup-card"><strong>'+esc(task.title)+'</strong><span class="due '+(beforeToday(task.due)?'overdue':'')+'">'+icon('Clock3')+dateLabel(task.due)+(beforeToday(task.due)?' · 已逾期':'')+'</span><button class="link" aria-label="完成此跟进" data-action="taskDone" data-id="'+task.id+'">'+icon('CircleCheck')+'</button></div>':'<button class="button small full" data-action="followup" data-id="'+c.id+'">'+icon('CalendarPlus')+'安排跟进</button>')+'</section><div class="profile-tabs" role="group" aria-label="客户资料内容">'+[['details','资料'],['activity','记录'],['notes','备注']].map(([id,title])=>'<button class="profile-tab '+(ui.profileTab===id?'active':'')+'" data-action="profileTab" data-id="'+id+'" data-customer="'+c.id+'" aria-pressed="'+(ui.profileTab===id)+'">'+title+'</button>').join('')+'</div><div class="profile-content">'+(ui.profileTab==='notes'?notes:ui.profileTab==='activity'?activity:details)+'</div></aside>';
  }
  function scrollMessages(){requestAnimationFrame(()=>{const el=$('#messages');if(el)el.scrollTop=el.scrollHeight})}
  function renderAccounts() {
    const list=filteredAccounts();
    return '<section class="section-page"><div class="replica-panel"><h1 class="sr-only">WhatsApp账号列表</h1><div class="channel-line"><span>业务渠道</span><span class="channel-badge">'+icon('Check')+'WhatsApp</span><span>'+(manager()?'团队账号':'我的账号')+'</span></div><div class="filter-row"><label class="filter-control wide">账号名称或号码<input id="account-query" aria-label="搜索账号" value="'+esc(ui.accountQuery)+'" placeholder="输入名称、号码或备注…"></label><label class="filter-control">连接状态<select id="account-state" aria-label="账号状态筛选">'+[['all','全部状态'],['online','在线'],['reconnect','需重连'],['pending','待连接']].map(([id,name])=>option(id,name,ui.accountStatus)).join('')+'</select></label><div class="filter-actions"><button class="button primary" data-action="queryAccounts">'+icon('Search')+'查询</button><button class="button" data-action="resetAccounts">'+icon('RotateCcw')+'清除筛选</button></div></div><div class="action-toolbar"><button class="button" data-action="addAccount">'+icon('Plus')+'添加账号</button><span class="toolbar-note">账号资料与连接状态</span></div><div class="table-wrap"><table class="data-table account-table"><thead><tr><th>序号</th><th>WhatsApp账号</th><th>在线状态</th><th>负责人</th><th>客户数</th><th>未读</th><th>待跟进</th><th>操作</th></tr></thead><tbody>'+paged(list,'accounts').map((a,i)=>{const customers=myCustomers().filter(c=>c.account===a.id);return '<tr><td>'+rowNumber('accounts',i)+'</td><td><button class="cell-link customer-cell" data-action="accountInbox" data-id="'+a.id+'" aria-label="查看'+esc(a.name)+'会话"><span class="avatar '+esc(a.color)+'">'+icon('MessageCircle')+'</span><span><strong>'+esc(a.name)+'</strong><span class="account-number">'+esc(a.number)+'</span><span class="account-note">'+esc(a.note||'暂无账号备注')+'</span></span></button></td><td>'+stateText(a)+'</td><td>'+esc(member(a.owner)?.name||'未分配')+'</td><td>'+customers.length+'</td><td>'+customers.reduce((n,c)=>n+c.unread,0)+'</td><td>'+data.tasks.filter(t=>!t.done&&customers.some(c=>c.id===t.customer)).length+'</td><td><div>'+(a.state==='online'?'<button class="button small" data-action="accountInbox" data-id="'+a.id+'">打开会话</button>':'<button class="button small" data-action="connect" data-id="'+a.id+'">'+icon('RefreshCw')+'重新连接</button>')+'<button class="icon-button" data-action="editAccount" data-id="'+a.id+'" aria-label="编辑'+esc(a.name)+'">'+icon('Pencil')+'</button></div></td></tr>'}).join('')+(!list.length?'<tr><td colspan="8">'+empty('没有匹配的账号','清除筛选，或添加一个账号。')+'</td></tr>':'')+'</tbody></table></div><div class="table-bottom"><span>共 '+myAccounts().length+' 个账号，当前匹配 '+list.length+' 个</span>'+pagerHTML(list.length,'accounts')+'</div></div><div class="helper-note">'+icon('Info')+'<div>人数与账号数可继续扩展。</div></div></section>';
  }
  function filteredCustomers(){let list=myCustomers();const q=ui.customerQuery.trim().toLowerCase();if(q)list=list.filter(c=>[c.name,c.phone,c.notes,c.source,account(c.account)?.name].join(' ').toLowerCase().includes(q));if(ui.customerTag!=='all')list=list.filter(c=>c.tags.includes(ui.customerTag));if(ui.customerStage!=='all')list=list.filter(c=>c.stage===ui.customerStage);if(manager()&&ui.customerOwner!=='all')list=list.filter(c=>c.owner===ui.customerOwner);return list}
  function customerRows() {
    const list=filteredCustomers();return paged(list,'customers').map((c,i)=>'<tr><td><input type="checkbox" data-select-customer="'+c.id+'" aria-label="选择'+esc(c.name)+'"'+(ui.selected.has(c.id)?' checked':'')+'></td><td>'+rowNumber('customers',i)+'</td><td><button class="cell-link customer-cell" data-action="profile" data-id="'+c.id+'" aria-label="查看'+esc(c.name)+'资料">'+avatar(c,'small')+'<span><strong>'+esc(c.name)+'</strong><small>'+esc(c.phone)+'</small></span></button></td><td><span class="account-cell">'+esc(account(c.account)?.name)+'</span><small class="muted">'+esc(member(c.owner)?.name||'未分配')+'</small></td><td><div class="tag-row">'+tagsHTML(c,2)+(c.tags.length>2?'<span class="muted">+'+(c.tags.length-2)+'</span>':'')+'</div></td><td><span class="stage '+(c.stage==='已成交'?'won':c.stage==='新客户'?'new':'')+'">'+esc(c.stage)+'</span></td><td>'+esc(country(c))+'</td><td>'+esc(c.source)+'</td><td><span class="'+(beforeToday(c.followup)?'notice':'')+'">'+dateLabel(c.followup)+'</span></td><td><button class="link" data-action="openConversation" data-id="'+c.id+'" aria-label="打开'+esc(c.name)+'会话">打开会话</button></td></tr>').join('')||'<tr><td colspan="10">'+empty('没有匹配客户','调整筛选条件，或新建一位客户。')+'</td></tr>';
  }
  function batchbar(){return '<div class="batchbar" id="batchbar"'+(!ui.selected.size?' hidden':'')+'><strong>已选 <span id="selected-count">'+ui.selected.size+'</span> 位客户</strong><button class="button" data-action="batchTags">'+icon('Tags')+'批量打标签</button>'+(manager()?'<button class="button" data-action="batchTransfer">'+icon('ArrowRightLeft')+'转交客户</button>':'')+'<button class="link" data-action="clearSelection">取消选择</button></div>'}
  function renderCustomers() {
    return '<section class="section-page"><div class="replica-panel"><h1 class="sr-only">客户列表</h1><div class="customer-filters"><div class="channel-line"><span>业务渠道</span><span class="channel-badge">'+icon('Check')+'WhatsApp</span></div><div class="filter-row"><label class="filter-control wide">客户检索<input id="customer-search" aria-label="搜索客户库" value="'+esc(ui.customerQuery)+'" placeholder="输入称呼、号码或备注…"></label><label class="filter-control">客户阶段<select id="customer-stage" aria-label="按阶段筛选">'+option('all','全部阶段',ui.customerStage)+['新客户','跟进中','已报价','已成交','培育中'].map(s=>option(s,s,ui.customerStage)).join('')+'</select></label>'+(manager()?'<label class="filter-control">负责人<select id="customer-owner" aria-label="按负责人筛选">'+option('all','全部负责人',ui.customerOwner)+data.members.map(m=>option(m.id,m.name,ui.customerOwner)).join('')+'</select></label>':'')+'<div class="filter-actions"><button class="button primary" data-action="queryCustomers">'+icon('Search')+'查询</button><button class="button" data-action="resetCustomerFilters">'+icon('RotateCcw')+'清除筛选</button></div></div><div class="tag-query-line"><span>标签条件</span><select id="customer-tag" aria-label="按标签筛选">'+option('all','全部标签',ui.customerTag)+myTags().map(t=>option(t.id,t.name,ui.customerTag)).join('')+'</select><button class="link" data-action="resetTagFilter">重置标签条件</button></div></div><div class="action-toolbar"><button class="button" data-action="addCustomer">'+icon('UserRoundPlus')+'新增客户</button><button class="button" data-action="batchTags">'+icon('Tags')+'批量打标签</button><button class="button" data-nav="followups">'+icon('ClipboardList')+'跟进管理</button><span class="toolbar-note">仅使用虚构号码与客户</span></div>'+batchbar()+'<div class="table-wrap"><table class="data-table"><thead><tr><th><input type="checkbox" id="select-all-customers" aria-label="选择当前结果全部客户"></th><th>序号</th><th>客户资料</th><th>账号 / 负责人</th><th>标签</th><th>客户阶段</th><th>国家 / 地区</th><th>来源</th><th>下次跟进</th><th>操作</th></tr></thead><tbody id="customer-rows">'+customerRows()+'</tbody></table></div><div class="table-bottom"><span id="customer-total">当前 '+filteredCustomers().length+' 位客户</span>'+pagerHTML(filteredCustomers().length,'customers')+'</div></div></section>';
  }
  function renderTags() {
    const groups=visibleTagGroups();if(ui.tagGroup!=='all'&&!groups.some(g=>g.id===ui.tagGroup))ui.tagGroup='all';const editable=ui.tagScope==='private'||manager(),list=filteredTags();
    return '<section class="section-page"><div class="replica-panel"><div class="section-heading"><h1>标签管理</h1><p>按分组维护标签，给客户添加工作标记。</p></div><div class="scope-tabs">'+[['team','公共标签'],['private','个人标签']].map(([id,label])=>'<button class="'+(ui.tagScope===id?'active':'')+'" data-action="tagScope" data-id="'+id+'" aria-pressed="'+(ui.tagScope===id)+'">'+label+'</button>').join('')+'</div><div class="filter-row"><label class="filter-control wide">查找标签<input id="replica-tag-search" aria-label="搜索标签" value="'+esc(ui.tagQuery)+'" placeholder="输入标签名称…"></label><div class="filter-actions"><button class="button primary" data-action="queryTags">'+icon('Search')+'查询</button><button class="button" data-action="resetTags">'+icon('RotateCcw')+'清除筛选</button></div></div><div class="action-toolbar"><button class="button" data-action="addTag"'+(ui.tagGroup!=='all'?' data-group="'+ui.tagGroup+'"':'')+(!editable?' disabled title="公共标签暂由主管维护"':'')+'>'+icon('Plus')+'添加标签</button><span class="toolbar-note">'+(ui.tagScope==='team'?'公共标签暂由主管维护，聊手可使用。':'个人标签仅当前成员维护。')+'</span></div><div class="tag-layout"><aside class="tag-group-list" aria-label="标签分组"><button class="tag-group-choice '+(ui.tagGroup==='all'?'active':'')+'" data-action="tagGroupSelect" data-id="all"><span>全部分组</span><small>'+groups.length+'</small></button>'+groups.map(g=>'<button class="tag-group-choice '+(ui.tagGroup===g.id?'active':'')+'" data-action="tagGroupSelect" data-id="'+g.id+'"><span>'+esc(g.name)+'</span><small>'+data.tags.filter(t=>t.group===g.id).length+'</small></button>').join('')+'<button class="button" data-action="addTagGroup">'+icon('Plus')+'新增分组</button></aside><div class="tag-table-area"><div class="table-wrap"><table class="data-table"><thead><tr><th>标签名称</th><th>标签预览</th><th>所属分组</th><th>客户数</th><th>操作</th></tr></thead><tbody>'+tagRows()+'</tbody></table></div><div class="table-bottom"><span>当前 '+list.length+' 个标签</span>'+pagerHTML(list.length,'tags')+'</div></div></div></div></section>';
  }
  const canEditGroup=g=>Boolean(g)&&!g.shared;
  function renderFollowups() {
    const all=myTasks(),pending=all.filter(t=>!t.done),today=pending.filter(t=>sameDay(t.due)),done=all.filter(t=>t.done),list=(ui.taskFilter==='done'?done:ui.taskFilter==='today'?today:pending).sort((a,b)=>new Date(a.due)-new Date(b.due));
    return '<section class="section-page"><div class="replica-panel"><div class="section-heading"><h1>跟进管理</h1><p>查看提醒与完成状态，操作记录保留在客户资料中。</p></div><div class="scope-tabs">'+[['pending','待跟进',pending.length],['today','今天',today.length],['done','已完成',done.length]].map(([id,name,n])=>'<button class="'+(ui.taskFilter===id?'active':'')+'" data-action="taskFilter" data-id="'+id+'" aria-pressed="'+(ui.taskFilter===id)+'">'+name+' '+n+'</button>').join('')+'</div><div class="action-toolbar"><button class="button primary" data-action="newTask">'+icon('Plus')+'安排跟进</button><span class="toolbar-note">按浏览器本地时间显示</span></div><div class="table-wrap"><table class="data-table followup-table"><thead><tr><th>客户</th><th>跟进事项</th><th>负责人</th><th>账号</th><th>提醒时间</th><th>优先级</th><th>状态</th><th>操作</th></tr></thead><tbody>'+paged(list,'followups').map(t=>{const c=customer(t.customer);return '<tr><td><button class="link customer-link" data-action="openConversation" data-id="'+c.id+'">'+esc(c.name)+'</button></td><td><span class="task-title '+(t.done?'completed':'')+'">'+esc(t.title)+'</span></td><td>'+esc(member(t.owner)?.name)+'</td><td>'+esc(account(c.account)?.name)+'</td><td><span class="task-time '+(!t.done&&beforeToday(t.due)?'overdue':'')+'">'+dateLabel(t.due)+(!t.done&&beforeToday(t.due)?'<br>逾期未完成':'')+'</span></td><td>'+(t.priority==='high'?'<span class="priority-badge">重点</span>':'普通')+'</td><td><span class="table-status '+(t.done?'done':'')+'">'+icon(t.done?'CircleCheck':'Clock3')+(t.done?'已完成':'待处理')+'</span></td><td><div class="task-actions"><button class="button small" data-action="taskDone" data-id="'+t.id+'" aria-label="'+(t.done?'重新打开':'完成')+esc(t.title)+'">'+icon(t.done?'RotateCcw':'Check')+(t.done?'重新打开':'完成')+'</button><button class="icon-button" data-action="profile" data-id="'+c.id+'" aria-label="查看'+esc(c.name)+'资料">'+icon('ContactRound')+'</button></div></td></tr>'}).join('')+(!list.length?'<tr><td colspan="8">'+empty('当前没有待处理记录','切换其他状态，或安排一次跟进。')+'</td></tr>':'')+'</tbody></table></div><div class="table-bottom"><span>共 '+list.length+' 条跟进</span>'+pagerHTML(list.length,'followups')+'</div></div></section>';
  }
  function renderTeam(){if(!manager())return '<div class="view-empty"><div><h2>团队管理在主站</h2><p>子站显示当前聊手的工作范围。</p></div></div>';return '<section class="section-page">'+pageHeader('TEAM & ACCESS','团队与权限','先明确谁管理账号、谁负责客户，再决定团队数据如何共享。','<button class="button primary" data-action="addMember">'+icon('UserRoundPlus')+'新增成员</button>')+'<div class="role-count"><strong>'+data.members.length+'</strong> 位成员 <span style="margin:0 12px;color:#cad8bf">/</span> '+data.accounts.length+' 个账号 · '+data.customers.length+' 位客户</div><div class="page-panel"><div class="panel-header"><div><h2>团队成员</h2><p>人数、角色和账号分配均可继续扩展</p></div><span class="tag slate">权限方案待确认</span></div><div class="table-wrap"><table class="data-table"><thead><tr><th>成员</th><th>团队</th><th>角色</th><th>负责账号</th><th>客户</th><th>待跟进</th><th>操作</th></tr></thead><tbody>'+data.members.map(m=>'<tr><td><div class="customer-cell">'+avatar(m,'small')+'<strong>'+esc(m.name)+'</strong></div></td><td>'+esc(m.team)+'</td><td><span class="tag '+(m.role==='manager'?'purple':'jade')+'">'+(m.role==='manager'?'主管':'聊手')+'</span></td><td>'+data.accounts.filter(a=>a.owner===m.id).length+'</td><td>'+data.customers.filter(c=>c.owner===m.id).length+'</td><td>'+data.tasks.filter(t=>t.owner===m.id&&!t.done).length+'</td><td><button class="link" data-action="memberAccounts" data-id="'+m.id+'">分配账号</button></td></tr>').join('')+'</tbody></table></div></div><div class="permission-grid"><section class="permission-card"><h3>'+icon('UserRound')+'聊手 <span class="tag jade">我的工作空间</span></h3><ul><li>使用获分配的 WhatsApp 账号</li><li>查看、标记并跟进自己负责的客户</li><li>使用公共标签，维护自己的个人标签</li><li>主管可见范围与转交规则需你确认</li></ul></section><section class="permission-card"><h3>'+icon('ShieldCheck')+'主管 <span class="tag purple">团队工作空间</span></h3><ul><li>查看团队账号、客户与待办</li><li>维护公共标签，分配账号和转交客户</li><li>成员与角色可在后续扩展</li><li>此页的角色说明尚未与登录权限关联</li></ul></section></div><p class="team-section-note">“客户属于聊手还是团队”“账号转移后历史归谁”“离职交接如何处理”仍待确认。当前只是可操作的默认方案。</p></section>'}
  const scopeDescriptions={
    'P-INBOX':'按账号聚合会话，将聊天、客户档案和下一步跟进放在一起。','P-ACCOUNTS':'账号状态、备注、负责人和重新连接流程。','P-CUSTOMERS':'客户档案、来源、客户等级、客户状态、跟进状态、标签及跨账号接触记录。','P-TAGS':'公共与个人标签分组，支持打标和筛选客户。','P-FOLLOW':'每位客户要么有下一步跟进，要么已明确结束跟进；以自定义标签辅助筛选。','P-TEAM':'团队成员、账号分配和客户交接由主站管理。','P-ASSIST':'接收译文展示和快捷话术填入。','P-WALLET':'识别聊天中的加密货币钱包地址，用白名单及记录/拦截/提醒策略管控。它不是钱包余额或收款账本。','P-GUARD':'监控敏感词或删除、编辑等操作。哪些行为需要记录与提醒尚未确定。','P-AUTO':'关键词回复和欢迎语回复暂缓。','P-BROADCAST':'群发任务和在线聊天的群发功能暂缓。','P-LIFECYCLE':'客户全生命周期看板与阶段漏斗暂缓。','P-PIPELINES':'生命周期流程配置暂缓。','P-DEALS':'报价、订单与复购台账暂缓。','P-CHAT-REVIEW':'把 WhatsApp 会话的快照移入聊天记录，用于绩效复盘与审核。','P-AI':'翻译等 AI 功能经由统一接入点调用，可逐项启停并逐次记录用量。','P-ATTRIBUTION':'已有Facebook转WhatsApp背景；真实广告关联和回传待确认。','P-ORDERS':'需要对接哪些订单信息、由谁查看或操作，后续再明确。','P-NETWORK':'代理与会话环境依赖最终接入路线，不先把配置入口塞进工作台。','P-LEGACY':'出海猫的工单、底库、分流和号池，逐项对照你的业务再决定。','P-COMMERCIAL':'套餐售卖、充值、推广返利、字符售卖和端口授权不出现在内部工作台。'};
  function modal(title,body,footer='',options={}) {
    const dlg=$('#dialog');if(dlg.open)dlg.close();dlg.className=options.drawer?'drawer':options.wide?'wide':'';dlg.setAttribute('aria-label',title);
    $('#dialog-content').innerHTML='<div class="modal-head"><h2>'+esc(title)+'</h2><button class="icon-button" data-action="close" aria-label="关闭弹窗">'+icon('X')+'</button></div>'+body+(footer?'<div class="modal-footer">'+footer+'</div>':'');paintIcons(dlg);dlg.showModal();
  }
  const close=()=>$('#dialog').close();
  const cancel='<button class="button" data-action="close">取消</button>';
  function formModal(title,formId,body,submitLabel='保存',options={}){modal(title,'<form id="'+formId+'" novalidate><div class="modal-body">'+body+'<div class="form-error" id="form-error" role="alert"></div></div><div class="modal-footer"><span class="footnote">保存后同步到服务器</span>'+cancel+'<button class="button primary" type="submit">'+submitLabel+'</button></div></form>','',options)}
  function error(message) {
    const form=$('#dialog form');$('#form-error').textContent=message;if(!form)return;
    form.querySelectorAll('[aria-invalid]').forEach(x=>{x.removeAttribute('aria-invalid');x.removeAttribute('aria-describedby')});form.querySelectorAll('.field-error').forEach(x=>x.remove());
    const field=[...form.querySelectorAll('[required]')].find(x=>!x.value.trim())||(message.includes('号码')?form.querySelector('[name="phone"]'):form.querySelector('input:not([type="hidden"]),textarea,select'));
    if(field){const label=field.closest('label');if(label&&!field.hasAttribute('aria-label'))field.setAttribute('aria-label',label.textContent.trim());const note=document.createElement('small');note.className='field-error';note.id='active-field-error';note.textContent=message;field.setAttribute('aria-invalid','true');field.setAttribute('aria-describedby',note.id);field.after(note);field.focus()}
  }
  function openProfile(id){const c=customer(id);if(!c||!myCustomers().includes(c))return;ui.customer=id;modal('客户资料','<div class="profile-dialog">'+profileHTML(c,true)+'</div>','',{drawer:true})}
  function openTagAssign(ids){const customers=ids.map(customer).filter(c=>c&&myCustomers().includes(c));if(!customers.length)return toast('请先选择客户。');const common=customers.length===1?customers[0].tags:[];const groups=data.tagGroups.filter(g=>g.scope==='team'||g.owner===ui.persona||manager());formModal(customers.length===1?'管理客户标签':'批量打标签','assign-tags-form','<input type="hidden" name="ids" value="'+esc(customers.map(c=>c.id).join(','))+'"><p class="modal-description">'+(customers.length===1?'为 '+esc(customers[0].name)+' 选择标签。':'为选中的 '+customers.length+' 位客户追加标签，不覆盖其他已有标签。')+'</p>'+groups.map(g=>'<div class="setting-block"><h3>'+esc(g.name)+' <span class="sample-label">'+(g.scope==='team'?'公共':'个人')+'</span></h3><div class="choice-list">'+data.tags.filter(t=>t.group===g.id).map(t=>'<label class="choice-option"><input type="checkbox" name="tags" value="'+t.id+'"'+(common.includes(t.id)?' checked':'')+'><span class="tag '+esc(t.color)+'">'+esc(t.name)+'</span></label>').join('')+'</div></div>').join(''),customers.length===1?'保存标签':'追加标签')}
  function openTagForm(id=null,groupId=null){const t=id?tag(id):null;if(t&&!canEditGroup(group(t.group)))return toast('当前聊手可以使用公共标签，由主管维护。');let groups=data.tagGroups.filter(canEditGroup);if(!groups.length){ui.tagScope='private';return openGroupForm()}formModal(t?'编辑标签':'新建标签','tag-form','<input name="id" type="hidden" value="'+esc(id||'')+'"><div class="form-grid"><label class="field full">标签名称<input name="name" required maxlength="24" placeholder="例如：等待确认" value="'+esc(t?.name||'')+'"></label><label class="field full">所属分组<select name="group">'+groups.map(g=>option(g.id,g.name+' · '+(g.scope==='team'?'公共':member(g.owner)?.name),(t?.group||groupId||groups.find(g=>g.scope===ui.tagScope)?.id))).join('')+'</select></label><div class="field full"><span>标签颜色</span><input type="hidden" name="color" id="tag-color" value="'+esc(t?.color||'jade')+'"><div class="color-options">'+['jade','blue','peach','purple','gold','slate'].map(c=>'<button class="color-option '+((t?.color||'jade')===c?'selected':'')+'" type="button" data-action="tagColor" data-id="'+c+'" aria-label="标签颜色'+c+'"><span class="color-dot '+c+'"></span></button>').join('')+'</div></div></div>')}
  function openGroupForm(){formModal('新增标签分组','group-form','<div class="form-grid"><label class="field full">分组名称<input name="name" required maxlength="30" placeholder="例如：我的跟进标记"></label><label class="field full">适用范围<select name="scope">'+option('private','我的个人分组','private')+(manager()?option('team','团队公共分组','private'):'')+'</select><small>公共分组暂由主管维护，个人分组归当前成员。</small></label></div>')}
  function openFollowup(id=null){const list=myCustomers(),c=id?customer(id):selectedCustomer();if(!list.length)return toast('请先新增客户。');formModal('安排下一步跟进','followup-form','<div class="form-grid"><label class="field full">客户<select name="customer">'+list.map(x=>option(x.id,x.name+' · '+account(x.account)?.name,c?.id)).join('')+'</select></label><label class="field full">跟进事项<input name="title" required maxlength="100" placeholder="写清下一次具体要做什么"></label><label class="field">提醒时间<input type="datetime-local" name="due" required value="'+inputDate()+'"></label><label class="field">优先级<select name="priority">'+option('normal','普通','normal')+option('high','重点','normal')+'</select></label></div>','创建跟进')}
  function openAccountForm(id=null){const a=id?account(id):null;if(a&&!myAccounts().includes(a))return;formModal(a?'编辑账号':'添加 WhatsApp 账号','account-form','<input type="hidden" name="id" value="'+esc(a?.id||'')+'"><p class="modal-description">填写账号信息与负责人。扫码绑定在「号码管理」中进行。</p><div class="form-grid"><label class="field full">账号名称<input name="name" required maxlength="40" placeholder="例如：美国 · 咨询 04" value="'+esc(a?.name||'')+'"></label><label class="field">号码（选填）<input name="number" placeholder="+1 …" value="'+esc(a?.number||'')+'"></label><label class="field">服务地区<select name="country">'+option('US','美国',a?.country||'US')+option('PR','波多黎各',a?.country||'US')+option('OTHER','其他地区',a?.country||'US')+'</select></label>'+(manager()?'<label class="field full">负责人<select name="owner">'+data.members.map(m=>option(m.id,m.name,a?.owner||ui.persona)).join('')+'</select></label>':'')+'<label class="field full">账号备注<textarea name="note" placeholder="账号用途、服务范围或注意事项">'+esc(a?.note||'')+'</textarea></label></div>',a?'保存信息':'添加账号')}
  function openCustomerForm(){const accounts=myAccounts();if(!accounts.length)return toast('请先添加账号。');formModal('新增客户','customer-form','<div class="form-grid"><label class="field full">客户称呼<input name="name" required maxlength="50" placeholder="客户姓名或备注名"></label><label class="field">WhatsApp 号码<input name="phone" required placeholder="含国家区号"></label><label class="field">沟通语言<select name="language">'+option('英语','英语','英语')+option('西班牙语','西班牙语','英语')+option('其他','其他','英语')+'</select></label><label class="field full">归属账号<select name="account">'+accounts.map(a=>option(a.id,a.name,accounts.find(x=>x.id===ui.account)?.id||accounts[0].id)).join('')+'</select></label><label class="field">国家 / 地区<select name="country">'+option('US','美国','US')+option('PR','波多黎各','US')+option('OTHER','其他','US')+'</select></label><label class="field">客户来源<select name="source">'+['手动添加','Facebook 广告','网站咨询','客户转介绍','其他'].map(s=>option(s,s,'手动添加')).join('')+'</select></label><label class="field full">客户备注<textarea name="notes" placeholder="记下已知需求或下一步计划"></textarea></label></div>','创建客户')}
  function openMemberForm(){if(!manager())return;formModal('新增团队成员','member-form','<p class="modal-description">这里只登记成员资料，不会发送邀请，也不会开通登录账号。</p><div class="form-grid"><label class="field full">成员姓名<input name="name" required maxlength="30" placeholder="成员姓名"></label><label class="field">所属团队<input name="team" required value="北美一组"></label><label class="field">角色<select name="role">'+option('agent','聊手','agent')+option('manager','主管','agent')+'</select></label></div>','创建成员')}
  function openMemberAccounts(id){if(!manager())return;const m=member(id);formModal('为 '+m.name+' 分配账号','member-accounts-form','<input type="hidden" name="member" value="'+id+'"><p class="modal-description">选择后将改变账号负责人；客户归属本轮保持独立，客户转交需单独处理。</p><div class="choice-list">'+data.accounts.map(a=>'<label class="choice-option" style="width:100%;justify-content:space-between"><span><input type="checkbox" name="accounts" value="'+a.id+'"'+(a.owner===id?' checked':'')+'> '+esc(a.name)+'</span><small>当前：'+esc(member(a.owner)?.name||'未分配')+'</small></label>').join('')+'</div><p class="transfer-note">取消此成员已分配的账号会将它改为未分配。账号转交时的历史访问范围仍待确认。</p>','保存分配')}
  function openTransfer(ids){if(!manager())return;const list=ids.map(customer).filter(Boolean);if(!list.length)return toast('请先选择客户。');formModal('转交客户','transfer-form','<input name="ids" type="hidden" value="'+list.map(c=>c.id).join(',')+'"><p class="modal-description">把 '+list.map(c=>esc(c.name)).join('、')+' 转给新的负责人。只改变客户与未完成跟进的负责人，不移动账号。</p><label class="field">接收成员<select name="owner">'+data.members.filter(m=>m.role==='agent').map(m=>option(m.id,m.name+(m.id===list[0].owner?'（当前负责人）':''),'')).join('')+'</select></label><label class="field" style="margin-top:18px">交接说明<textarea name="reason" placeholder="写明客户现状与下一步事项"></textarea></label><p class="transfer-note">转交后的消息访问、历史档案、个人标签和账号授权之间的关系，需要进一步确定。</p>','确认转交')}
  function openDuplicate(id){const c=customer(id);modal('跨账号接触记录','<div class="modal-body"><p class="modal-description">'+esc(c.name)+' 在多个账号下有接触记录。这里只做提示，不会自动合并、抢单或改归属。</p>'+c.contactRefs.map(r=>{const mine=manager()||r.owner===ui.persona;return '<div class="duplicate-item">'+icon(mine?'MessageCircle':'LockKeyhole')+'<div><strong>'+esc(mine?account(r.account)?.name:'其他成员负责的账号')+'</strong><small>'+esc(mine?member(r.owner)?.name:'当前视角不展示对方客户资料')+'</small></div></div>'}).join('')+'<p class="review-hint">同一位客户由谁跟进，请在团队内约定。</p></div>','<button class="button primary" data-action="close">知道了</button>')}
  function send() {}
  function refreshInboxProfiles(c) {
    const profile=$('#dialog .customer-profile');if($('#dialog').open&&profile){profile.outerHTML=profileHTML(c,true);paintIcons($('#dialog'));if($('#conversation-list')){$('#conversation-list').innerHTML=conversationRows();paintIcons($('#conversation-list'))}return}render();
  }
  function accountChoicesHTML() {
    const accounts=myAccounts();
    return '<div class="account-list"><button class="account-choice '+(ui.account==='all'?'active':'')+'" data-action="accountScope" data-id="all" aria-pressed="'+(ui.account==='all')+'" aria-label="切换到全部账号"><span class="account-choice-icon">'+icon('Inbox')+'</span><span class="account-choice-main"><strong>全部会话</strong><small>'+accounts.length+' 个账号</small></span>'+(unreadCount()?'<span class="unread">'+unreadCount()+'</span>':'')+'</button>'+accounts.map(a=>{const customers=myCustomers().filter(c=>c.account===a.id),unread=customers.reduce((n,c)=>n+c.unread,0);return '<button class="account-choice '+(ui.account===a.id?'active':'')+'" data-action="accountScope" data-id="'+a.id+'" aria-label="切换到'+esc(a.name)+'" aria-pressed="'+(ui.account===a.id)+'"><span class="account-choice-icon">'+icon('MessageCircle')+'</span><span class="account-choice-main"><strong>'+esc(a.name)+'</strong><small><span class="state-dot '+(a.state==='online'?'':a.state==='pending'?'offline':'warning')+'"></span>'+(a.state==='online'?'在线':a.state==='reconnect'?'需重连':'待连接')+'，'+customers.length+' 位客户</small></span>'+(unread?'<span class="unread">'+unread+'</span>':'')+'</button>'}).join('')+'</div>';
  }
  function accountPaneHTML(){return '<aside class="account-pane" aria-label="WhatsApp 账号列表"><div class="account-pane-head"><h2>我的账号 <span>'+myAccounts().length+'</span></h2><button class="icon-button" aria-label="添加账号" data-action="addAccount">'+icon('Plus')+'</button></div>'+accountChoicesHTML()+'<a class="account-pane-foot" href="#accounts" data-nav="accounts">'+icon('Settings2')+'账号管理'+icon('ChevronRight')+'</a></aside>'}
  function openAccountSwitcher(){modal('切换 WhatsApp 账号','<div class="account-switcher">'+accountChoicesHTML()+'</div>','')}
  function switchProfileTab(id,cid){ui.profileTab=id;const c=customer(cid),inDialog=$('#dialog').open&&!!$('.profile-dialog'),host=inDialog?$('#dialog .customer-profile'):$('.inbox-layout>.customer-profile');if(!c||!host)return;host.outerHTML=profileHTML(c,inDialog);const root=inDialog?$('#dialog'):$('#view');paintIcons(root);root.querySelector('[data-action="profileTab"][data-id="'+id+'"]')?.focus({preventScroll:true})}
  
  function viewIcon(id){return {inbox:'MessagesSquare',accounts:'PanelsTopLeft',customers:'ContactRound',tags:'Tags',followups:'ClipboardList',team:'UsersRound',scope:'SlidersHorizontal'}[id]||'FileText'}
  function menuLink(id,label,child=false){return '<a class="nav-item '+(ui.view===id?'active':'')+'" href="#'+id+'" data-nav="'+id+'" aria-label="'+views[id]+'" title="'+views[id]+'"'+(ui.view===id?' aria-current="page"':'')+'>'+icon(viewIcon(id))+'<span class="nav-label">'+label+'</span>'+(id==='inbox'&&unreadCount()?'<span class="nav-count">'+unreadCount()+'</span>':'')+'</a>'}
  function menuHTML(){const open=ui.customerNavOpen;return '<div class="nav-caption">工作空间</div>'+menuLink('inbox','聚合会话')+menuLink('accounts','WhatsApp账号')+'<div class="nav-caption">客户运营</div><button class="nav-group-button '+(['customers','tags','followups'].includes(ui.view)?'group-active':'')+'" data-action="toggleCustomerNav" aria-expanded="'+open+'">'+icon('ContactRound')+'<span class="nav-label">客户管理</span>'+icon(open?'ChevronUp':'ChevronDown')+'</button><div class="submenu"'+(!open?' hidden':'')+'>'+menuLink('customers','客户列表',true)+menuLink('tags','标签管理',true)+menuLink('followups','跟进管理',true)+'</div>'+(manager()?'<div class="nav-caption">团队协作</div>'+menuLink('team','团队与权限'):'')+'<div class="nav-caption">内部使用</div>'}
  function toolsRailHTML(c){const id=c?.id||'';return '<aside class="tool-rail" aria-label="会话工具"><button class="icon-button" data-action="profile" data-id="'+id+'" aria-label="查看客户资料"'+(!c?' disabled':'')+'>'+icon('ContactRound')+'</button><button class="icon-button" data-action="followup" data-id="'+id+'" aria-label="安排客户跟进"'+(!c?' disabled':'')+'>'+icon('CalendarPlus')+'</button><button class="icon-button" data-action="profileNote" data-id="'+id+'" aria-label="查看客户备注"'+(!c?' disabled':'')+'>'+icon('NotebookPen')+'</button><span class="tool-separator"></span><a class="icon-button" href="#accounts" data-nav="accounts" aria-label="管理WhatsApp账号" title="管理WhatsApp账号">'+icon('Settings2')+'</a><button class="icon-button" data-action="refreshUI" aria-label="刷新视图">'+icon('RefreshCw')+'</button></aside>'}
  function filteredAccounts(){const q=ui.accountQuery.trim().toLowerCase();return myAccounts().filter(a=>(ui.accountStatus==='all'||a.state===ui.accountStatus)&&(!q||[a.name,a.number,a.note,member(a.owner)?.name].join(' ').toLowerCase().includes(q)))}
  function visibleTagGroups(){return data.tagGroups.filter(g=>g.scope===ui.tagScope)}
  function filteredTags(){const groups=visibleTagGroups(),q=ui.tagQuery.trim().toLowerCase();return data.tags.filter(t=>groups.some(g=>g.id===t.group)&&(ui.tagGroup==='all'||t.group===ui.tagGroup)&&(!q||t.name.toLowerCase().includes(q)))}
  function tagRows(){const list=filteredTags();return paged(list,'tags').map(t=>'<tr><td>'+esc(t.name)+'</td><td><button class="tag '+esc(t.color)+'" data-action="tagCustomers" data-id="'+t.id+'">'+esc(t.name)+'</button></td><td>'+esc(group(t.group)?.name)+'</td><td>'+myCustomers().filter(c=>c.tags.includes(t.id)).length+'</td><td><div class="task-actions"><button class="link" data-action="tagCustomers" data-id="'+t.id+'">查看客户</button>'+(canEditGroup(group(t.group))?'<button class="icon-button" data-action="editTag" data-id="'+t.id+'" aria-label="编辑标签'+esc(t.name)+'">'+icon('Pencil')+'</button>':'')+'</div></td></tr>').join('')||'<tr><td colspan="5">'+empty('没有匹配标签','选择其他分组，或在有权限的范围添加标签。')+'</td></tr>'}
  function paged(list,view){const size=ui.pageSizes[view]||10,max=Math.max(0,Math.ceil(list.length/size)-1);ui.pages[view]=Math.min(max,Math.max(0,ui.pages[view]||0));return list.slice(ui.pages[view]*size,(ui.pages[view]+1)*size)}
  function rowNumber(view,i){return (ui.pages[view]||0)*(ui.pageSizes[view]||10)+i+1}
  function pagerHTML(total,view){const size=ui.pageSizes[view]||10,max=Math.max(1,Math.ceil(total/size)),page=Math.min(max,(ui.pages[view]||0)+1);return '<div class="pagination" id="'+view+'-pager"><span class="total-count">共 '+total+' 条</span><select data-page-size="'+view+'" aria-label="'+views[view]+'每页数量">'+[10,20,50].map(n=>option(String(n),n+'条/页',String(size))).join('')+'</select><button class="icon-button" data-action="turnPage" data-id="-1" data-view="'+view+'" aria-label="'+views[view]+'上一页"'+(page===1?' disabled':'')+'>'+icon('ChevronLeft')+'</button><span class="page-current">'+page+'</span><button class="icon-button" data-action="turnPage" data-id="1" data-view="'+view+'" aria-label="'+views[view]+'下一页"'+(page===max?' disabled':'')+'>'+icon('ChevronRight')+'</button><span class="jump-label">前往</span><input type="number" min="1" max="'+max+'" value="'+page+'" data-page-jump="'+view+'" aria-label="'+views[view]+'页码"><span class="jump-label">页</span></div>'}
  function openChatTools(id){const sid=esc(id);modal('会话工具','<div class="modal-body"><div class="mobile-tool-menu"><button data-action="profile" data-id="'+sid+'">'+icon('ContactRound')+'客户资料</button><button data-action="followup" data-id="'+sid+'">'+icon('CalendarPlus')+'安排跟进</button><button data-action="profileNote" data-id="'+sid+'">'+icon('NotebookPen')+'客户备注</button><a href="#numbers" data-nav="numbers">'+icon('Smartphone')+'号码管理</a></div></div>')}
  
  document.addEventListener('click',e=>{
    const nav=e.target.closest('[data-nav]');if(nav){if(e.ctrlKey||e.metaKey||e.shiftKey||e.altKey)return;e.preventDefault();if($('#dialog').open)close();if(customerMenu.includes(nav.dataset.nav))ui.customerNavOpen=true;if(operationsMenu.includes(nav.dataset.nav))fid.operationsOpen=true;navigate(nav.dataset.nav,'push',nav.dataset.nav==='inbox'?{listOnly:true}:{});return}
    const btn=e.target.closest('[data-action]');if(!btn)return;const a=btn.dataset.action,id=btn.dataset.id;
    switch(a){
      case 'close':close();break;
      case 'toggleSidebar':if(matchMedia('(max-width:760px)').matches)modal('功能导航','<div class="mobile-menu">'+menuHTML(true)+'</div>');else{ui.navCollapsed=!ui.navCollapsed;renderNav();paintIcons();persist()}break;
      case 'toggleCustomerNav':ui.customerNavOpen=!ui.customerNavOpen;renderNav();if($('#dialog').open&&$('#dialog .mobile-menu')){$('#dialog .mobile-menu').innerHTML=menuHTML(true);paintIcons($('#dialog'));$('#dialog .nav-group-button')?.focus()}else paintIcons();break;
      case 'closeTab':{if(id==='inbox'||id==='dashboard')break;const i=ui.openTabs.indexOf(id);ui.openTabs=ui.openTabs.filter(x=>x!==id);if(ui.view===id)navigate(ui.openTabs[Math.max(0,i-1)]||'inbox','replace');else{renderNav();paintIcons()}persist();break}
      case 'profileNote':ui.profileTab='notes';openProfile(id);break;
      case 'chatTools':openChatTools(id);break;
      case 'refreshUI':render();toast('已刷新当前视图。');break;
      case 'queryAccounts':ui.accountQuery=$('#account-query').value;ui.accountStatus=$('#account-state').value;ui.pages.accounts=0;render();break;
      case 'resetAccounts':ui.accountQuery='';ui.accountStatus='all';ui.pages.accounts=0;render();break;
      case 'queryCustomers':ui.pages.customers=0;updateCustomerRows();break;
      case 'resetTagFilter':ui.customerTag='all';$('#customer-tag').value='all';ui.selected.clear();updateCustomerRows();break;
      case 'tagGroupSelect':ui.tagGroup=id;ui.pages.tags=0;render();break;
      case 'queryTags':ui.tagQuery=$('#replica-tag-search').value;ui.pages.tags=0;render();break;
      case 'resetTags':ui.tagQuery='';ui.tagGroup='all';ui.pages.tags=0;render();break;
      case 'turnPage':ui.pages[btn.dataset.view]=(ui.pages[btn.dataset.view]||0)+Number(id);render();break;
      case 'accountScope':{ui.account=id;ui.query='';ui.conversationFilter='all';const c=myCustomers().find(c=>id==='all'||c.account===id);ui.customer=c?.id||null;ui.mobileChat=false;ui.profileTab='details';if($('#dialog').open)close();render();break}
      case 'switchAccount':openAccountSwitcher();break;
      case 'toggleProfile':ui.profileOpen=!ui.profileOpen;persist();render();break;
      case 'openConversation':{const c=customer(id);if(!c||!myCustomers().includes(c))return;ui.customer=id;if(ui.view==='dashboard'){ui.query='';ui.conversationFilter='all'}if(ui.view!=='inbox'||(ui.account!=='all'&&c.account!==ui.account))ui.account='all';ui.mobileChat=true;c.unread=0;ui.profileTab='details';if($('#dialog').open)close();persist();navigate('inbox','push',{customerId:id});break}
      case 'backList':ui.mobileChat=false;if(typeof fid!=='undefined')fid.chatOpen=false;if(window.WA_ROUTER){window.WA_ROUTER.back('/inbox');}else render();break;
      case 'conversationFilter':ui.conversationFilter=id;render();break;
      case 'star':{const c=customer(id);c.star=!c.star;persist();render();break}
      case 'profile':openProfile(id);break;
      case 'profileTab':switchProfileTab(id,btn.dataset.customer);break;
      case 'saveNote':{const c=customer(id);c.notes=btn.closest('.customer-profile').querySelector('.profile-note').value;delete ui.noteDrafts[c.id];addActivity(c.id,'更新客户备注');persist();btn.closest('.customer-profile').querySelector('.note-save span').textContent='已保存';toast('客户备注已保存。');break}
      case 'removeTag':{const c=customer(btn.dataset.customer),removed=tag(id);c.tags=c.tags.filter(t=>t!==id);addActivity(c.id,'移除标签「'+(removed?.name||'')+'」');persist();refreshInboxProfiles(c);toast('已移除标签「'+(removed?.name||'')+'」。',()=>{if(!c.tags.includes(id))c.tags.push(id);addActivity(c.id,'撤销移除标签「'+(removed?.name||'')+'」');persist();refreshInboxProfiles(c)});break}
      case 'assignTags':openTagAssign([id]);break;
      case 'batchTags':openTagAssign([...ui.selected]);break;
      case 'addTag':openTagForm(null,btn.dataset.group||null);break;
      case 'editTag':openTagForm(id);break;
      case 'addTagGroup':openGroupForm();break;
      case 'tagColor':$('#tag-color').value=id;document.querySelectorAll('.color-option').forEach(x=>x.classList.toggle('selected',x.dataset.id===id));break;
      case 'tagScope':ui.tagScope=id;ui.tagGroup='all';ui.tagQuery='';ui.pages.tags=0;render();break;
      case 'tagCustomers':ui.customerTag=id;ui.customerQuery='';ui.customerStage='all';ui.customerOwner='all';navigate('customers');break;
      case 'followup':openFollowup(id);break;
      case 'newTask':openFollowup();break;
      case 'taskFilter':ui.taskFilter=id;render();break;
      case 'taskDone':{const t=data.tasks.find(t=>t.id===id);if(!t||(!manager()&&t.owner!==ui.persona))return;t.done=!t.done;addActivity(t.customer,(t.done?'完成跟进：':'重新打开跟进：')+t.title);const c=customer(t.customer);const next=data.tasks.filter(x=>x.customer===c.id&&!x.done).sort((a,b)=>new Date(a.due)-new Date(b.due))[0];c.followup=next?.due||null;persist();render();if($('#dialog').open&&$('.profile-dialog'))openProfile(c.id);toast(t.done?'跟进已完成，记录已写回客户档案。':'已重新打开跟进。');break}
      case 'addAccount':openAccountForm();break;
      case 'editAccount':openAccountForm(id);break;
      case 'accountInbox':{ui.account=id;ui.conversationFilter='all';ui.query='';const c=myCustomers().find(c=>c.account===id);ui.customer=c?.id||null;ui.mobileChat=false;navigate('inbox');break}
      case 'addCustomer':openCustomerForm();break;
      case 'resetCustomerFilters':ui.customerQuery='';ui.customerTag='all';ui.customerStage='all';ui.customerOwner='all';ui.selected.clear();render();break;
      case 'clearSelection':ui.selected.clear();render();break;
      case 'addMember':openMemberForm();break;
      case 'memberAccounts':openMemberAccounts(id);break;
      case 'transfer':openTransfer([id]);break;
      case 'batchTransfer':openTransfer([...ui.selected]);break;
      case 'duplicate':openDuplicate(id);break;
      case 'send':send();break;
      case 'removeAttachment':ui.attachment=null;persist();updateSendState(selectedCustomer());$('#translation-preview').innerHTML=previewHTML(selectedCustomer());paintIcons();break;
    }
  });
  document.addEventListener('input',e=>{
    const t=e.target;
    if(t.id==='conversation-search'){if(typeof openwaHandleSearchInput==='function')openwaHandleSearchInput(t,e);else{ui.query=t.value;$('#conversation-list').innerHTML=conversationRows();paintIcons($('#conversation-list'))}}
    if(t.id==='customer-search'&&!t.closest('.fid-customer-filter')){ui.customerQuery=t.value;ui.selected.clear();updateCustomerRows()}
    if(t.id==='composer-text'){const c=selectedCustomer();const old=draft(c);const same=old.source===t.value.trim();ui.drafts[c.id]={text:t.value,translated:same?old.translated:'',source:same?old.source:'',...(same&&old.rewritten?{rewritten:old.rewritten,meaning:old.meaning||''}:{})};aiDraftPending.delete(c.id);$('#translation-preview').innerHTML=previewHTML(c);paintIcons($('#translation-preview'));persist();updateSendState(c);const hint=$('.language-hint');if(hint){aiSyncDraftHint(c);paintIcons(hint)}}
    if(t.dataset.noteCustomer){ui.noteDrafts[t.dataset.noteCustomer]=t.value;persist();t.closest('.customer-profile').querySelector('.note-save span').textContent='未保存的修改'}
  });
  function updateCustomerRows() {
    if(!$('#customer-rows'))return;ui.pages.customers=0;$('#customer-rows').innerHTML=customerRows();$('#customer-total').textContent='当前 '+filteredCustomers().length+' 位客户';$('#selected-count').textContent=ui.selected.size;$('#batchbar').hidden=!ui.selected.size;$('#select-all-customers').checked=filteredCustomers().length>0&&filteredCustomers().every(c=>ui.selected.has(c.id));$('#customers-pager').outerHTML=pagerHTML(filteredCustomers().length,'customers');paintIcons($('#view'));
  }
  document.addEventListener('change',e=>{
    const t=e.target;
    if(t.dataset.pageSize){ui.pageSizes[t.dataset.pageSize]=Number(t.value);ui.pages[t.dataset.pageSize]=0;render()}
    if(t.dataset.pageJump){ui.pages[t.dataset.pageJump]=Math.max(0,Number(t.value)-1);render()}
    if(t.id==='account-filter'){ui.account=t.value;const list=filteredConversations();if(list.length&&!list.some(c=>c.id===ui.customer))ui.customer=list[0].id;render()}
    if(t.dataset.stage){const c=customer(t.dataset.stage);c.stage=t.value;addActivity(c.id,'客户阶段更新为「'+t.value+'」');persist();refreshInboxProfiles(c);toast('客户阶段已更新。')}
    if(t.id==='customer-tag'||t.id==='customer-stage'||t.id==='customer-owner'){ui[{ 'customer-tag':'customerTag','customer-stage':'customerStage','customer-owner':'customerOwner'}[t.id]]=t.value;ui.selected.clear();updateCustomerRows()}
    if(t.dataset.selectCustomer){if(t.checked)ui.selected.add(t.dataset.selectCustomer);else ui.selected.delete(t.dataset.selectCustomer);$('#selected-count').textContent=ui.selected.size;$('#batchbar').hidden=!ui.selected.size}
    if(t.id==='select-all-customers'){filteredCustomers().forEach(c=>t.checked?ui.selected.add(c.id):ui.selected.delete(c.id));updateCustomerRows()}
    if(t.id==='receive-translation'){ui.receiveTranslation=t.checked;persist();if(ui.view==='inbox'&&$('#messages')){const c=selectedCustomer();$('#messages').innerHTML=messagesHTML(c);paintIcons($('#messages'))}toast(t.checked?'已展开中文译文。':'已收起中文译文。')}
  });
  document.addEventListener('keydown',e=>{if(e.key==='/'&&!$('#dialog').open&&!e.target.closest('input,textarea,select,[contenteditable]')){const search=$('#conversation-search')||$('#customer-search');if(search){e.preventDefault();search.focus()}}if(e.target.id==='composer-text'&&e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();send()}});
  document.addEventListener('submit',e=>{
    const form=e.target,formId=form.getAttribute('id')||'';if(!formId.endsWith('-form'))return;e.preventDefault();form.querySelectorAll('[aria-invalid]').forEach(x=>{x.removeAttribute('aria-invalid');x.removeAttribute('aria-describedby')});form.querySelectorAll('.field-error').forEach(x=>x.remove());const f=new FormData(form),val=k=>String(f.get(k)||'').trim();
    if(formId==='account-form'){const name=val('name');if(!name)return error('请填写账号名称。');let a=account(val('id'));const values={name,number:val('number')||'号码待授权后识别',country:val('country'),note:val('note'),owner:manager()?val('owner'):ui.persona};if(a)Object.assign(a,values);else data.accounts.push({id:nextId('a'),...values,state:'pending',color:['jade','blue','peach','purple','gold'][data.accounts.length%5],lastSync:'尚未连接'});persist();close();render();toast('账号已保存；在号码管理中扫码绑定后开始收发。')}
    if(formId==='customer-form'){if(!val('name')||!val('phone'))return error('请填写客户称呼和 WhatsApp 号码。');const phone=val('phone').replace(/[^\d]/g,'');if(phone.length<7)return error('请使用包含国家区号的号码。');const duplicate=data.customers.find(c=>c.phone.replace(/[^\d]/g,'')===phone);if(duplicate)return error('已有使用该号码的客户。');const a=account(val('account'));const c={id:nextId('c'),createdAt:new Date().toISOString(),name:val('name'),initials:initial(val('name')),phone:val('phone'),country:val('country'),city:'待补充',timezone:val('country')==='PR'?'America/Puerto_Rico':'America/New_York',language:val('language'),owner:a.owner||ui.persona,account:a.id,tags:[],stage:'新客户',source:val('source'),campaign:'',ad:'',unread:0,star:false,last:'刚刚',preview:'新建客户档案',translation:'',followup:null,notes:val('notes'),color:'jade',contactRefs:[{account:a.id,owner:a.owner||ui.persona}]};data.customers.unshift(c);addActivity(c.id,'手动建立客户档案');persist();close();render();toast('客户档案已创建。')}
    if(formId==='tag-form'){const name=val('name'),gid=val('group');if(!name)return error('请填写标签名称。');const g=group(gid);if(!g||!canEditGroup(g))return error('没有修改此分组的权限。');const t=tag(val('id'));if(data.tags.some(x=>x.name===name&&x.group===gid&&x.id!==t?.id))return error('同一分组已存在这个标签。');if(t)Object.assign(t,{name,group:gid,color:val('color')});else data.tags.push({id:nextId('tag'),name,group:gid,color:val('color')});ui.tagScope=g.scope;persist();close();render();toast('标签已保存。')}
    if(formId==='group-form'){if(!val('name'))return error('请填写分组名称。');const scope=manager()?val('scope'):'private';data.tagGroups.push({id:nextId('g'),name:val('name'),scope,owner:scope==='private'?ui.persona:null});ui.tagScope=scope;persist();close();navigate('tags');toast('标签分组已创建。')}
    if(formId==='assign-tags-form'){const ids=val('ids').split(','),selected=f.getAll('tags');for(const id of ids){const c=customer(id);if(!c||!myCustomers().includes(c))continue;c.tags=ids.length===1?selected:[...new Set([...c.tags,...selected])];addActivity(c.id,'更新客户标签')}persist();close();render();toast(ids.length===1?'客户标签已更新。':'已为所选客户追加标签。')}
    if(formId==='followup-form'){const c=customer(val('customer'));if(!c||!val('title')||!val('due'))return error('请填写客户、跟进事项和时间。');const due=new Date(val('due'));if(Number.isNaN(due.getTime()))return error('请填写有效的时间。');data.tasks.push({id:nextId('t'),customer:c.id,owner:c.owner,title:val('title'),due:due.toISOString(),priority:val('priority'),done:false});const tasks=data.tasks.filter(t=>t.customer===c.id&&!t.done).sort((a,b)=>new Date(a.due)-new Date(b.due));c.followup=tasks[0].due;addActivity(c.id,'安排跟进：'+val('title'));persist();close();render();toast('跟进已安排，客户档案与待办已同步。')}
    if(formId==='member-form'){if(!manager())return;if(!val('name')||!val('team'))return error('请填写成员姓名和团队。');data.members.push({id:nextId('u'),name:val('name'),initial:val('name').slice(-1),role:val('role'),team:val('team'),color:'blue'});persist();close();render();toast('成员已创建，可继续分配账号。')}
    if(formId==='member-accounts-form'){if(!manager())return;const id=val('member'),chosen=f.getAll('accounts');for(const a of data.accounts){if(chosen.includes(a.id))a.owner=id;else if(a.owner===id)a.owner=null}persist();close();render();toast('账号分配已更新，客户归属未改变。')}
    if(formId==='transfer-form'){if(!manager())return;const ids=val('ids').split(','),owner=val('owner');if(!member(owner))return error('请选择接收成员。');for(const id of ids){const c=customer(id);if(!c)continue;const old=member(c.owner)?.name;c.owner=owner;data.tasks.filter(t=>t.customer===id&&!t.done).forEach(t=>t.owner=owner);addActivity(id,'客户由 '+old+' 转交给 '+member(owner).name+(val('reason')?'：'+val('reason'):''))}persist();close();ui.selected.clear();render();toast('客户与未完成待办已转交。账号归属未改变。')}
  });
  $('#dialog').addEventListener('close',()=>{const d=$('#dialog'),t=$('#toast');if(!d.open){if(t.parentElement===d)document.body.append(t);if(t.dataset.dismissOnClose==='1'){t.classList.remove('show');t.dataset.dismissOnClose=''}}});
  let dialogBackdropDown=null;
  const dialogOutside=(d,e)=>{const r=d.getBoundingClientRect();return e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom};
  $('#dialog').addEventListener('pointerdown',e=>{const d=$('#dialog');dialogBackdropDown=e.button===0&&e.target===d&&dialogOutside(d,e)?{x:e.clientX,y:e.clientY}:null});
  $('#dialog').addEventListener('pointercancel',()=>{dialogBackdropDown=null});
  $('#dialog').addEventListener('click',e=>{const d=$('#dialog'),down=dialogBackdropDown;dialogBackdropDown=null;if(down&&e.target===d&&dialogOutside(d,e)&&Math.hypot(e.clientX-down.x,e.clientY-down.y)<=8)close()});

  function updateSendState(c){const b=document.querySelector('[data-action="send"]');if(b&&c)b.disabled=account(c.account)?.state!=='online'||(!draft(c).text.trim()&&!ui.attachment)}
  if(['team','members'].includes(ui.view)&&!manager())ui.view='inbox';
  // Presentation and demo interactions for the measured reference layout.
  const fid = { tagChecked:new Set(), accountChecked:new Set(), customerTags:[],
    waSelectMode:false, waChecked:new Set(),
    customerCountry:'all', customerType:'all', customerField:'name', customerStart:'',customerEnd:'',customerPlatform:true,
    accountField:'name',accountPlatform:true,accountChannel:'all',
    orgOpen:true, operationsOpen:true, roleState:'all', memberFilter:{id:'',name:'',role:'all',status:'all'},
    waTab:new URLSearchParams(location.search).get('tab')==='numbers'?'numbers':'chat', chatOpen:false, followMode:'history',
    logFilter:{start:'',end:'',app:'all',field:'customer',query:''} };
  const WA_LIST_COLORS = [
    ['crimson','红色'], ['rose','玫红'], ['peach','橙色'], ['jade','翠绿'],
    ['blue','靛蓝'], ['purple','紫色'], ['indigo','浅紫'], ['brown','棕色'],
  ];
  const WA_GROUP_PRESETS = [
    { name:'已成交 ❤️', color:'crimson' },
    { name:'老客 ❤️', color:'rose' },
    { name:'高意向', color:'peach' },
    { name:'新顾客', color:'blue' },
    { name:'待付款', color:'purple' },
    { name:'待发货', color:'jade' },
  ];
  const myChatGroups = () => (Array.isArray(data.chatGroups) ? data.chatGroups : (data.chatGroups = []));
  const chatGroup = id => myChatGroups().find(g => g.id === id) || null;
  const customerGroups = c => (Array.isArray(c?.groups) ? c.groups.map(chatGroup).filter(Boolean) : []);
  const oldFollowupView = renderFollowups;
  const customerMenu = ['customers','chat-records','tags','tag-stats','followups'];
  // Empty while the materials screen is hidden (plan 032): it comes back with real files.
  const operationsMenu = [];
  const fidDate = v => lcFormatDateTime(v);
  const fidDay = (offset=0) => new Date(Date.now()+offset*86400000).toISOString();
  const fidStages = ['新客户','跟进中','已报价','已成交','培育中'];
  const fidPerms = ['账号列表','会话管理','客户列表','标签管理','跟进记录'];
  const fidMemberRole = m => m?.roleGroup || (m?.role==='manager'?'lead':'agent');
  const fidRole = id => data.roleGroups.find(r=>r.id===id);
  const fidGroupList = () => [...fidSharedTagGroups(), ...data.tagGroups];
  const fidBaseTags=tagsHTML;
  tagsHTML=function(c,max=99,remove=false){const allowed=new Set(myTags().map(t=>t.id));return fidBaseTags({...c,tags:c.tags.filter(id=>allowed.has(id))},max,remove);};
  function fidMigrateTags() {
    if (!Array.isArray(data.tagDefs)) return;

    // Older definitions already stored each value as a tag and assigned its ID to customers.
    const tagIds = new Map();
    const aliases = new Map();
    data.tags = data.tags.filter(t=>{
      const key = JSON.stringify([t.group,t.name.trim().toLowerCase()]);
      const existing = tagIds.get(key);
      if (existing) {
        aliases.set(t.id,existing);
        return false;
      }
      tagIds.set(key,t.id);
      return true;
    });
    if (aliases.size) {
      for (const c of data.customers) c.tags = [...new Set(c.tags.map(id=>aliases.get(id)??id))];
    }
    delete data.tagDefs;
  }
  function fidSeed() {
    fidMigrateTags();
    if (!Array.isArray(data.chatGroups)) data.chatGroups = [];
    if (!Array.isArray(data.roleGroups)) data.roleGroups=[
      {id:'lead',name:'主管',enabled:true,view:[...fidPerms],write:[...fidPerms],created:fidDay(-7),builtIn:true},
      {id:'agent',name:'聊手',enabled:true,view:[...fidPerms],write:['会话管理','客户列表','跟进记录'],created:fidDay(-7),builtIn:true},
    ];
    for (const [i,c] of data.customers.entries()) {
      c.createdAt ||= fidDay(-i-2);
      c.updatedAt ||= fidDay(-Math.min(i,3));
      c.clientType ||= i===4?'新增线索-补录':c.contactRefs?.length>1?'重复线索':'新增线索-实时';
    }
  }
  fidSeed();
  ui.pageSizes.customers=20; ui.pageSizes.followups=20;
  ui.tagGroup=(fidGroupList().find(canEditGroup)||fidGroupList()[0])?.id||'all';
  ui.openTabs=[...new Set(['dashboard','inbox','numbers',...customerMenu,...ui.openTabs])];

  function fidButton(label, action, glyph='', style='', attrs='') {
    return `<button type="button" class="fid-btn ${style}" ${action?`data-action="${action}"`:''} ${attrs}>${glyph?icon(glyph):''}${esc(label)}</button>`;
  }
  function fidIcon(label,action,glyph,id='',extra='') {
    return `<button class="icon-button ${extra}" data-action="${action}" data-id="${esc(id)}" aria-label="${esc(label)}">${icon(glyph)}</button>`;
  }
  const fidActionID = id => `data-id="${esc(id)}"`;
  const fidOption = (values,value) => values.map(x=>Array.isArray(x)?option(x[0],x[1],value):option(x,x,value)).join('');
  const fidHead = (title,description='') => `<div class="fid-heading"><h1>${esc(title)}</h1>${description?`<p>${esc(description)}</p>`:''}</div>`;
  function fidTable(cls,columns,rows,emptyLabel='暂无数据',large=false,emptyIcon='Inbox') {
    return `<div class="fid-table-scroll" tabindex="0" aria-label="${esc(views[ui.view])}表格"><table class="fid-table ${cls}"><colgroup>${columns.map(()=>'<col>').join('')}</colgroup><thead><tr>${columns.map(s=>`<th scope="col">${s}</th>`).join('')}</tr></thead><tbody>${rows||fidEmptyRow(columns.length,emptyLabel,large,emptyIcon)}</tbody></table></div>`;
  }
  function fidEmptyRow(cols,label,large=false,glyph='Inbox') {
    return `<tr><td class="${large?'fid-large-empty':'fid-plain-empty'}" colspan="${cols}">${large?`<div class="fid-empty">${icon(glyph)}<span>${esc(label)}</span></div>`:esc(label)}</td></tr>`;
  }
  function fidPager(total,key,choices=[10,20,50,100]) {
    const size=ui.pageSizes[key]||10, max=Math.max(1,Math.ceil(total/size)), page=Math.min(max,(ui.pages[key]||0)+1), label=views[key]||'记录';
    return `<div class="fid-pager" id="${key}-pager"><span>共 ${total} 条</span><select class="fid-select" data-page-size="${key}" aria-label="${label}每页数量">${choices.map(n=>option(String(n),n+'条/页',String(size))).join('')}</select><button data-action="turnPage" data-id="-1" data-view="${key}" aria-label="上一页" ${page<=1?'disabled':''}>${icon('ChevronLeft')}</button><span class="fid-page-number" aria-current="page">${page}</span><button data-action="turnPage" data-id="1" data-view="${key}" aria-label="下一页" ${page>=max?'disabled':''}>${icon('ChevronRight')}</button><span class="fid-jump">前往</span><input class="fid-input fid-jump" type="number" min="1" max="${max}" value="${page}" data-page-jump="${key}" aria-label="${label}页码"><span class="fid-jump">页</span></div>`;
  }
  function fidDialog(title,body,footer='',wide=false) {
    modal(title,body,footer); $('#dialog').classList.add('fid-dialog'); if(wide)$('#dialog').classList.add('fid-wide');
  }
  function fidForm(title,id,body,submit='确 定',opts={}) {
    const save=`<button type="submit" class="fid-btn blue">${esc(submit)}</button>`, closeButton=fidButton('取 消','close');
    fidDialog(title,`<form id="${id}-form" novalidate><div class="modal-body">${body}<div id="form-error" class="form-error" role="alert"></div></div><div class="modal-footer">${opts.saveLast?closeButton+save:save+closeButton}</div></form>`,'',opts.wide);
    $('#dialog form input:not([type="hidden"]):not([disabled])')?.focus();
  }
  const fidFormRow = (label,content,field='',required=false) => `<div class="fid-form-row">${field?`<label for="${field}">`:'<span class="fid-form-label">'}${required?'<b class="fid-required">*</b>':''}${esc(label)}${field?'</label>':'</span>'}<div>${content}</div></div>`;
  function fidCountField(id,name,value,max,placeholder,required=false) {
    return `<span class="fid-count-field"><input class="fid-input" id="${id}" name="${name}" value="${esc(value)}" maxlength="${max}" placeholder="${esc(placeholder)}" ${required?'required':''} data-fid-count><span class="fid-count" aria-hidden="true">${String(value).length} / ${max}</span></span>`;
  }
  function fidConfirm(title,message,action,id='',style='blue') {
    fidDialog(title,`<div class="modal-body"><p>${esc(message)}</p></div>`,fidButton('确 定',action,'',style,fidActionID(id))+fidButton('取 消','close'));
  }

  viewIcon = id => ({dashboard:'LayoutDashboard',inbox:'MessageCircle',accounts:'Smartphone',customers:'ContactRound','chat-records':'MessagesSquare',tags:'Tags','tag-stats':'ChartColumn',followups:'ClipboardList',materials:'Images',team:'Network',members:'UsersRound'}[id]||'FileText');
  menuLink = function(id,label,child=false,mobile=false) {
    return `<a class="nav-item ${ui.view===id?'active':''}" href="/${id}" data-nav="${id}" aria-label="${esc(label)}" title="${esc(label)}" ${ui.view===id?'aria-current="page"':''}>${icon(viewIcon(id))}<span class="nav-label">${esc(label)}</span></a>`;
  };
  menuHTML = function(mobile=false) {
    const navGroup=(title,glyph,action,opened,ids)=>`<button class="nav-group-button ${ids.includes(ui.view)?'group-active':''}" data-action="${action}" aria-expanded="${opened}">${icon(glyph)}<span class="nav-label">${title}</span>${icon(opened?'ChevronUp':'ChevronDown')}</button><div class="submenu" ${opened?'':'hidden'}>${ids.map(id=>menuLink(id,views[id],true)).join('')}</div>`;
    return menuLink('dashboard',views.dashboard)+menuLink('accounts',views.accounts)+menuLink('inbox',views.inbox)+'<div class="nav-caption">客户运营</div>'+navGroup('客户管理','ContactRound','fidNavCustomers',ui.customerNavOpen,customerMenu)+navGroup('运营管理','ChartColumn','fidNavOperations',fid.operationsOpen,operationsMenu)+(manager()?'<div class="nav-caption">账户与组织</div>'+navGroup('组织管理','Network','fidNavOrg',fid.orgOpen,['team','members']):'');
  };

  const fidTagCount = (id, customers=myCustomers().filter(c=>!openwaIsGroup(c))) => customers.filter(c=>c.tags.includes(id)).length;
  const fidGroupForCreate = () => ui.tagGroup==='all' ? fidGroupList().find(canEditGroup) : group(ui.tagGroup);
  renderTags = function() {
    const groups=fidGroupList();
    if (!groups.length) {
      ui.tagGroup='all';
      return `<section class="fid-page"><div class="fid-panel">${fidHead('标签管理')}<div class="fid-tag-setup">
        ${icon('Tags')}<h2>还没有标签分组</h2><p>创建分组后可添加标签。</p>
        ${fidButton('添加分组','fidGroupAdd','Plus','blue')}
      </div></div></section>`;
    }
    if(ui.tagGroup!=='all'&&!groups.some(g=>g.id===ui.tagGroup))ui.tagGroup=groups[0].id;
    const tags=myTags(), customers=myCustomers().filter(c=>!openwaIsGroup(c));
    const list=tags.filter(t=>(ui.tagGroup==='all'||ui.tagGroup===t.group)&&fidMatch(t.name,ui.tagQuery));
    const selected=group(ui.tagGroup), candidate=fidGroupForCreate(), editable=candidate&&canEditGroup(candidate);
    const gRow=(id,label,g)=>`<div class="fid-group-row ${ui.tagGroup===id?'active':''}"><button data-action="fidGroupSelect" ${fidActionID(id)} aria-pressed="${ui.tagGroup===id}" title="${esc(label)}">${esc(label)}${g?.shared?' <span class="fid-shared-badge">团队</span>':''}</button>${g&&canEditGroup(g)?fidIcon('编辑分组'+g.name,'fidGroupEdit','SquarePen',g.id)+fidIcon('删除分组'+g.name,'fidGroupDelete','Trash2',g.id,'fid-danger'):''}</div>`;
    const pagedTags = paged(list, 'tags');
    const rows=pagedTags.map(t=>{
      const g=group(t.group), canEdit=canEditGroup(g);
      return `<tr>
        <td><input type="checkbox" data-fid-tag-select="${esc(t.id)}" aria-label="选择标签${esc(t.name)}" ${fid.tagChecked.has(t.id)?'checked':''} ${canEdit?'':'disabled'}></td>
        <td><button class="tag ${esc(t.color)}" data-action="fidTagCustomers" ${fidActionID(t.id)}>${esc(t.name)}</button>${t.shared?' <span class="fid-shared-badge">团队</span>':''}</td>
        <td>${esc(g.name)}</td>
        <td><button class="fid-link" data-action="fidTagCustomers" ${fidActionID(t.id)} aria-label="查看${esc(t.name)}客户">${fidTagCount(t.id,customers)}</button></td>
        <td><div class="fid-icon-actions">${canEdit?fidIcon('编辑标签'+t.name,'fidTagEdit','SquarePen',t.id)+fidIcon('删除标签'+t.name,'fidTagDelete','Trash2',t.id,'fid-danger'):`<span class="muted">${t.shared?'团队标准（不可修改）':'仅查看'}</span>`}</div></td>
      </tr>`;
    }).join('');
    const tagCards = pagedTags.length
      ? `<div class="mob-card-list mob-tag-cards">${pagedTags.map(t => {
          const g = group(t.group), canEdit = canEditGroup(g), cnt = fidTagCount(t.id, customers);
          return `<article class="mob-card">
            <div class="mob-card-top">
              <div><button type="button" class="tag ${esc(t.color)}" data-action="fidTagCustomers" ${fidActionID(t.id)}>${esc(t.name)}</button>${t.shared ? ' <span class="fid-shared-badge">团队</span>' : ''}</div>
              <button type="button" class="fid-link" data-action="fidTagCustomers" ${fidActionID(t.id)}>${cnt} 位客户</button>
            </div>
            <div class="mob-card-meta"><span>分组：${esc(g.name)}</span></div>
            ${canEdit ? `<div class="mob-card-actions">${fidButton('编辑', 'fidTagEdit', 'SquarePen', 'slim', fidActionID(t.id))}${fidButton('删除', 'fidTagDelete', 'Trash2', 'slim danger', fidActionID(t.id))}</div>` : ''}
          </article>`;
        }).join('')}</div>`
      : `<div class="mob-card-list mob-tag-cards"><div class="mob-card-empty">${icon('Tags')}<p>${ui.tagQuery ? '没有匹配的标签' : '此分组还没有标签'}</p></div></div>`;
    const columns=['<input id="fid-tag-all" type="checkbox" aria-label="全选可维护标签">','标签','分组','客户数','操作'];
    return `<section class="fid-page"><div class="fid-panel">
      ${fidHead('标签管理')}
      <div class="fid-filter-row fid-tag-query"><input class="fid-input" id="replica-tag-search" placeholder="搜索标签" aria-label="搜索标签" value="${esc(ui.tagQuery)}">${fidButton('搜索','queryTags','Search','blue')}${fidButton('重选','fidTagReset','RotateCw')}</div>
      <div class="fid-actions fid-tag-actions">${fidButton('添加标签','fidTagAdd','Plus','tint',editable?'':'disabled title="请选择个人可维护分组"')}${fidButton('批量删除','fidTagBatchDelete','Trash2','',fid.tagChecked.size?'':'disabled')}${selected?.shared?'<span class="fid-small-note">团队标准标签（主站统一维护，全站共用同一标签 ID）</span>':selected?.scope==='private'?'<span class="fid-small-note">个人分组</span>':''}</div>
      <div class="fid-tag-layout"><aside class="fid-tag-groups" aria-label="标签分组">
        ${gRow('all','全部分组',null)}${groups.map(g=>gRow(g.id,`${g.name} (${tags.filter(t=>t.group===g.id).length})`,g)).join('')}
        <button class="fid-btn fid-group-add" data-action="fidGroupAdd">${icon('Plus')}添加分组</button>
      </aside><div>${tagCards}${fidTable('fid-tag-table',columns,rows,ui.tagQuery?'没有匹配的标签':'此分组还没有标签')}${fidPager(list.length,'tags')}</div></div>
    </div></section>`;
  };
  function fidCreateChatGroup(rawName, rawColor = '') {
    const name = String(rawName || '').trim().slice(0, 30);
    if (!name) return { error: '请输入分组名称。' };
    const groups = myChatGroups();
    const existing = groups.find(g => g.name.trim().toLowerCase() === name.toLowerCase());
    if (existing) return { group: existing, reused: true };
    const validColors = WA_LIST_COLORS.map(([c]) => c);
    const color = validColors.includes(rawColor) ? rawColor : validColors[groups.length % validColors.length];
    const created = { id: nextId('cg'), name, color };
    groups.push(created);
    return { group: created, reused: false };
  }
  function fidDeleteChatGroupById(id) {
    const g = chatGroup(id);
    if (!g) return;
    const beforeGroups = myChatGroups().slice();
    const removedFrom = [];
    for (const c of data.customers) {
      if (Array.isArray(c.groups) && c.groups.includes(id)) {
        removedFrom.push(c.id);
        c.groups = c.groups.filter(x => x !== id);
      }
    }
    data.chatGroups = myChatGroups().filter(x => x.id !== id);
    if (ui.conversationFilter === 'group:' + id) ui.conversationFilter = 'all';
    persist();
    render();
    toast(`已删除分组「${g.name}」。`, () => {
      data.chatGroups = beforeGroups;
      for (const cid of removedFrom) {
        const c = customer(cid);
        if (c) c.groups = [...new Set([...(Array.isArray(c.groups) ? c.groups : []), id])];
      }
      persist();
      render();
    });
  }
  function fidEnsurePersonalTagGroup() {
    const editable = data.tagGroups.find(g => g.scope === 'private' && canEditGroup(g))
      || fidGroupList().find(canEditGroup);
    if (editable) return editable;
    const id = nextId('g');
    const created = { id, name: '我的标签', scope: 'private', owner: ui.persona };
    data.tagGroups.push(created);
    if (ui.tagGroup === 'all') ui.tagGroup = id;
    return created;
  }
  function fidCreateQuickTag(rawName, rawColor = '') {
    const name = String(rawName || '').trim().slice(0, 30);
    if (!name) return { error: '请输入标签名称。' };
    const existing = myTags().find(t => t.name.trim().toLowerCase() === name.toLowerCase());
    if (existing) return { tag: existing, reused: true };
    const g = fidEnsurePersonalTagGroup();
    const validColors = WA_LIST_COLORS.map(([c]) => c);
    const groupTags = data.tags.filter(x => x.group === g.id);
    const color = validColors.includes(rawColor) ? rawColor : validColors[groupTags.length % validColors.length];
    const created = { id: nextId('tag'), name, group: g.id, color };
    data.tags.push(created);
    return { tag: created, reused: false };
  }
  function fidColorDotsHTML(name, selected) {
    const pick = WA_LIST_COLORS.some(([c]) => c === selected) ? selected : WA_LIST_COLORS[0][0];
    return `<div class="wa-color-dots" role="radiogroup" aria-label="列表颜色">${WA_LIST_COLORS.map(([c, label]) => `<label class="wa-color-choice" title="${label}"><input type="radio" name="${esc(name)}" value="${esc(c)}" ${c === pick ? 'checked' : ''}><span class="wa-list-dot ${esc(c)}"></span></label>`).join('')}</div>`;
  }
  function fidTagEdit(id) {
    const t=tag(id),g=id?group(t?.group):fidGroupForCreate();
    if(!g||!canEditGroup(g)) return toast('选择可维护的分组后再添加标签。');
    fidForm(t?'编辑标签':'添加标签','fid-tag',`<input type="hidden" name="id" value="${esc(t?.id||'')}"><input type="hidden" name="group" value="${esc(g.id)}">
      ${fidFormRow('所属分组',`<span class="fid-tag-group-label">${esc(g.name)}</span>`)}
      ${fidFormRow('标签',fidCountField('fid-tag-name','name',t?.name||'',30,'输入标签内容',true),'fid-tag-name',true)}
      ${fidFormRow('颜色',fidColorDotsHTML('color', t?.color || WA_LIST_COLORS[data.tags.filter(x=>x.group===g.id).length % WA_LIST_COLORS.length][0]))}`,'保存');
  }
  function fidGroupEdit(id) {
    const g=group(id);if(g&&!canEditGroup(g))return;
    fidForm(g?'编辑分组':'添加分组','fid-group',`<input name="id" type="hidden" value="${esc(id||'')}">${fidFormRow('分组名称',fidCountField('fid-group-name','name',g?.name||'',20,'请输入分组名称',true),'fid-group-name',true)}${manager()&&!g?fidFormRow('适用范围',`<select id="fid-group-scope" name="scope" class="fid-select">${fidOption([['team','公共分组'],['private','个人分组']],'team')}</select>`,'fid-group-scope'):''}`);
  }
  function fidRemoveTags(ids) {
    const selected=myTags().filter(t=>ids.includes(t.id)&&canEditGroup(group(t.group)));
    if (!selected.length) return;
    const originalTags=data.tags.slice();
    const removed=new Set(selected.map(t=>t.id));
    const assignments=new Map();
    for (const c of data.customers) {
      const assigned=c.tags.filter(id=>removed.has(id));
      if (!assigned.length) continue;
      assignments.set(c.id,assigned);
      c.tags=c.tags.filter(id=>!removed.has(id));
    }
    data.tags=data.tags.filter(t=>!removed.has(t.id));
    fid.customerTags=fid.customerTags.filter(id=>!removed.has(id));
    if (removed.has(ui.customerTag)) ui.customerTag='all';
    if (ui.conversationFilter.startsWith('tag:') && removed.has(ui.conversationFilter.slice(4))) ui.conversationFilter='all';
    fid.tagChecked.clear();
    persist();close();render();
    toast('已删除 '+selected.length+' 个标签。',()=>{
      data.tags=originalTags;
      for (const [id,tags] of assignments) {
        const c=customer(id);
        if (c) c.tags=[...new Set([...c.tags,...tags])];
      }
      persist();render();
    });
  }
  function fidTagChoices(checked) {
    const tags=myTags();
    return fidGroupList().map(g=>{
      const values=tags.filter(t=>t.group===g.id).map(t=>`<label class="fid-choice" data-fid-tag-label="${esc(t.name.toLowerCase())}">
        <input type="checkbox" name="tags" value="${esc(t.id)}" ${checked.includes(t.id)?'checked':''}>
        <span class="tag ${esc(t.color)}">${esc(t.name)}</span>
      </label>`).join('');
      return values?`<section><h3>${esc(g.name)}${g.shared?' <span class="fid-shared-badge">团队标准</span>':''}</h3>${values}</section>`:'';
    }).join('');
  }
  function fidOpenTagPicker(title,formId,checked,{ids=[],submit}={}) {
    const choices=fidTagChoices(checked);
    const manage=`<a class="fid-btn ${choices?'':'blue'}" href="/tags" data-nav="tags">${icon('Settings2')}管理标签</a>`;
    if (!choices) {
      fidDialog(title,'<div class="modal-body"><p class="fid-empty">还没有标签</p></div>',fidButton('取消','close')+manage);
      return;
    }
    const targets=ids.length?`<input type="hidden" name="ids" value="${esc(ids.join(','))}">`:'';
    fidForm(title,formId,`${targets}<div class="fid-tag-picker-tools"><input class="fid-input" id="fid-choice-search" aria-label="搜索可用标签" placeholder="搜索标签">${manage}</div><div class="fid-tag-picker">${choices}<p class="fid-tag-no-match" role="status" hidden>没有匹配的标签</p></div>`,submit);
  }
  function fidOpenTagFilter() {
    fidOpenTagPicker('按标签筛选客户','fid-tag-filter',fid.customerTags,{submit:'筛选'});
  }
  function fidOpenWaGroupDialog(records) {
    const groups = myChatGroups();
    const existingNames = new Set(groups.map(g => g.name.trim().toLowerCase()));
    const single = records.length === 1;
    const managing = records.length === 0;
    const starAll = records.length > 0 && records.every(c => Boolean(c.star));
    const starSome = records.some(c => Boolean(c.star));
    const starMixed = !single && starSome && !starAll;
    const counts = new Map();
    for (const c of myCustomers()) for (const gid of (c.groups || [])) counts.set(gid, (counts.get(gid) || 0) + 1);
    const existingRows = groups.map(g => {
      const allHave = records.length > 0 && records.every(c => Array.isArray(c.groups) && c.groups.includes(g.id));
      const someHave = records.some(c => Array.isArray(c.groups) && c.groups.includes(g.id));
      const mixed = !single && someHave && !allHave;
      const cnt = counts.get(g.id) || 0;
      if (managing) {
        return `<div class="wa-list-row is-manage" data-wa-list-name="${esc(g.name.toLowerCase())}">
          <span class="wa-list-dot ${esc(g.color || 'crimson')}"></span>
          <span class="wa-list-label"><span class="wa-card-group is-${esc(g.color || 'crimson')}">${esc(g.name)}</span><small class="wa-list-cnt">${cnt} 位客户</small></span>
          <button type="button" class="icon-button wa-group-del-btn" data-action="waDeleteChatGroup" data-id="${esc(g.id)}" aria-label="删除分组${esc(g.name)}" title="删除分组">${icon('Trash2')}</button>
        </div>`;
      }
      return `<label class="wa-list-row" data-wa-list-name="${esc(g.name.toLowerCase())}">
        <span class="wa-list-dot ${esc(g.color || 'crimson')}"></span>
        <span class="wa-list-label"><span class="wa-card-group is-${esc(g.color || 'crimson')}">${esc(g.name)}</span>${cnt ? `<small class="wa-list-cnt">${cnt}</small>` : ''}</span>
        <input type="checkbox" class="wa-list-check" name="groups" value="${esc(g.id)}" ${allHave ? 'checked' : ''} ${mixed ? 'data-mixed="1"' : ''}>
      </label>`;
    }).join('');
    const presetRows = WA_GROUP_PRESETS.map((p, idx) => existingNames.has(p.name.toLowerCase()) ? '' : `<label class="wa-list-row is-preset" data-wa-list-name="${esc(p.name.toLowerCase())}" data-wa-preset-name="${esc(p.name.toLowerCase())}">
      <span class="wa-list-dot ${esc(p.color)}"></span>
      <span class="wa-list-label"><span class="wa-card-group is-${esc(p.color)}">${esc(p.name)}</span></span>
      <input type="checkbox" class="wa-list-check" name="preset_groups" value="${idx}">
    </label>`).filter(Boolean).join('');
    const subtitle = single ? `${esc(records[0].name)} · 分组显示在会话卡片底部与顶部筛选栏` : records.length > 1 ? `已选 ${records.length} 位客户 · 批量加入分组` : '分组显示在会话筛选栏与客户会话底部（如：已成交 ❤️、老客 ❤️）';
    const starRow = records.length ? `<label class="wa-list-row is-star">
      <span class="wa-list-star-ico">${icon('Star')}</span>
      <span class="wa-list-label">特别关注</span>
      <input type="checkbox" class="wa-list-check" name="wa_star" value="1" ${starAll ? 'checked' : ''} ${starMixed ? 'data-mixed="1"' : ''}>
    </label>` : '';
    const searchBar = groups.length > 8 ? `<div class="wa-list-search-wrap"><input class="fid-input wa-list-search" id="wa-list-search" aria-label="搜索分组" placeholder="搜索分组"></div>` : '';
    const newColorDefault = WA_LIST_COLORS[groups.length % WA_LIST_COLORS.length][0];
    const body = `<form id="fid-group-assign-form" class="wa-list-form" novalidate>
      <input type="hidden" name="ids" value="${esc(records.map(c => c.id).join(','))}">
      <div class="wa-list-sub">${subtitle}</div>
      <div class="modal-body wa-list-body">
        ${searchBar}
        <div class="wa-list-top-actions">
          <button type="button" class="wa-list-new-btn" id="wa-new-group-toggle" data-action="waToggleNewGroup">
            <span class="wa-list-plus-circle">${icon('Plus')}</span>
            <span>新建分组</span>
          </button>
          ${myAccounts().some(a => a.state === 'online') ? `<button type="button" class="wa-list-sync-btn" data-action="openwaImportWaLabels" title="从已连接的 WhatsApp Business 手机端导入自定义标签为分组">${icon('RefreshCw')}<span>从 WhatsApp 导入</span></button>` : ''}
        </div>
        <div class="wa-list-creator" id="wa-group-creator" hidden>
          <div class="wa-list-creator-row">
            <input class="fid-input" id="wa-new-group-name" maxlength="30" placeholder="输入分组名称，如：已成交 ❤️、老客" aria-label="新分组名称">
            <button type="button" class="wa-list-create-btn" data-action="waCreateQuickGroup">创建</button>
          </div>
          ${fidColorDotsHTML('new_group_color', newColorDefault)}
          <div class="wa-list-creator-err" id="wa-group-creator-err" role="alert"></div>
        </div>
        <div class="wa-list-scroll">
          ${starRow}
          <div class="wa-list-section" id="wa-group-existing">${existingRows || (managing ? '<div class="wa-list-pop-empty">还没有自定义分组，可直接在上方创建或勾选下方推荐分组</div>' : '')}</div>
          ${presetRows ? `<div class="wa-list-group-title" id="wa-group-preset-title">推荐分组（勾选即可创建）</div><div class="wa-list-section" id="wa-group-presets">${presetRows}</div>` : ''}
        </div>
        <div id="form-error" class="form-error" role="alert"></div>
      </div>
      <div class="modal-footer wa-list-footer">
        ${records.length ? `<button type="button" class="wa-list-manage-link wa-link-btn" data-action="waOpenManageGroups">${icon('Settings2')}管理分组</button>` : `<span class="wa-list-manage-link">共 ${groups.length} 个分组</span>`}
        <div class="wa-list-footer-actions">
          <button type="button" class="wa-list-cancel" data-action="close">取消</button>
          <button type="submit" class="wa-list-done">${records.length ? '完成' : '保存'}</button>
        </div>
      </div>
    </form>`;
    fidDialog(records.length ? '设置分组' : '管理 / 新建分组', body);
    const dlg = $('#dialog');
    dlg.classList.add('wa-list-dialog');
    for (const box of dlg.querySelectorAll('input[data-mixed="1"]')) box.indeterminate = true;
    paintIcons(dlg);
    if (typeof openwaWarmLabelCatalogs === 'function') openwaWarmLabelCatalogs(records);
    if (managing) {
      const box = $('#wa-group-creator');
      if (box) { box.hidden = false; $('#wa-new-group-name')?.focus(); }
    }
  }
  function fidOpenWaTagDialog(records) {
    const tags = myTags();
    const single = records.length === 1;
    const existingRows = tags.map(t => {
      const allHave = records.length > 0 && records.every(c => c.tags.includes(t.id));
      const someHave = records.some(c => c.tags.includes(t.id));
      const mixed = !single && someHave && !allHave;
      return `<label class="wa-list-row" data-wa-list-name="${esc(t.name.toLowerCase())}">
        <span class="wa-card-tag is-${esc(t.color || 'blue')}">${esc(t.name)}</span>
        <span class="wa-list-label">${t.shared ? '<em class="fid-shared-badge">团队</em>' : ''}</span>
        <input type="checkbox" class="wa-list-check" name="tags" value="${esc(t.id)}" ${allHave ? 'checked' : ''} ${mixed ? 'data-mixed="1"' : ''}>
      </label>`;
    }).join('');
    const subtitle = single ? `${esc(records[0].name)} · 标签将高亮显示在会话名称右侧` : records.length > 1 ? `已选 ${records.length} 位客户 · 批量打标签` : '标签显示在客户名称右侧，并同步到「标签管理」与「标签统计」';
    const searchBar = tags.length > 8 ? `<div class="wa-list-search-wrap"><input class="fid-input wa-list-search" id="wa-list-search" aria-label="搜索标签" placeholder="搜索标签"></div>` : '';
    const newColorDefault = WA_LIST_COLORS[tags.length % WA_LIST_COLORS.length][0];
    const body = `<form id="fid-tag-assign-form" class="wa-list-form" novalidate>
      <input type="hidden" name="ids" value="${esc(records.map(c => c.id).join(','))}">
      <div class="wa-list-sub">${subtitle}</div>
      <div class="modal-body wa-list-body">
        ${searchBar}
        <div class="wa-list-top-actions">
          <button type="button" class="wa-list-new-btn" id="wa-new-list-toggle" data-action="waToggleNewList">
            <span class="wa-list-plus-circle">${icon('Plus')}</span>
            <span>新建标签</span>
          </button>
          ${myAccounts().some(a => a.state === 'online') ? `<button type="button" class="wa-list-sync-btn" data-action="openwaImportWaLabelsToTags" title="从已连接的 WhatsApp Business 手机端导入已有标签（带 WA 标记的标签勾选/取消将同步到手机）">${icon('RefreshCw')}<span>从 WhatsApp 导入</span></button>` : ''}
        </div>
        <div class="wa-list-creator" id="wa-list-creator" hidden>
          <div class="wa-list-creator-row">
            <input class="fid-input" id="wa-new-list-name" maxlength="30" placeholder="输入标签名称，如：未回访、待回访、重点" aria-label="新标签名称">
            <button type="button" class="wa-list-create-btn" data-action="waCreateQuickList">创建</button>
          </div>
          ${fidColorDotsHTML('new_list_color', newColorDefault)}
          <div class="wa-list-creator-err" id="wa-list-creator-err" role="alert"></div>
        </div>
        <div class="wa-list-scroll">
          <div class="wa-list-section" id="wa-list-existing">${existingRows || '<div class="wa-list-pop-empty">还没有标签，在上方输入名称后点击「创建」即可添加</div>'}</div>
        </div>
        <div id="form-error" class="form-error" role="alert"></div>
      </div>
      <div class="modal-footer wa-list-footer">
        <a class="wa-list-manage-link" href="/tags" data-nav="tags">${icon('Settings2')}管理全部标签</a>
        <div class="wa-list-footer-actions">
          <button type="button" class="wa-list-cancel" data-action="close">取消</button>
          <button type="submit" class="wa-list-done">${records.length ? '完成' : '保存'}</button>
        </div>
      </div>
    </form>`;
    fidDialog(records.length ? '设置标签' : '新建标签', body);
    const dlg = $('#dialog');
    dlg.classList.add('wa-list-dialog');
    for (const box of dlg.querySelectorAll('input[data-mixed="1"]')) box.indeterminate = true;
    paintIcons(dlg);
    if (typeof openwaWarmLabelCatalogs === 'function') openwaWarmLabelCatalogs(records);
    if (!records.length) {
      const box = $('#wa-list-creator');
      if (box) { box.hidden = false; $('#wa-new-list-name')?.focus(); }
    }
  }
  openTagAssign = function(ids) {
    const records=ids.map(customer).filter(c=>c&&myCustomers().includes(c));if(!records.length)return toast('请先选择客户。');
    fidOpenWaTagDialog(records);
  };

  function fidViewCustomerTags(id) {
    const c=myCustomers().find(item=>item.id===id);
    if(!c)return;
    const assigned=myTags().filter(t=>c.tags.includes(t.id));
    const sections=fidGroupList().map(g=>{
      const tags=assigned.filter(t=>t.group===g.id);
      if(!tags.length)return '';
      const items=tags.map(t=>`<li class="tag ${esc(t.color)}">${esc(t.name)}</li>`).join('');
      return `<section><h3>${esc(g.name)}</h3><ul role="list">${items}</ul></section>`;
    }).join('');
    fidDialog('客户标签',`<div class="modal-body">
      <div class="fid-customer-tag-summary"><strong>${esc(c.name)}</strong><small>共 ${assigned.length} 个标签</small></div>
      ${sections?`<div class="fid-tag-picker fid-customer-tag-list">${sections}</div>`:'<p class="fid-customer-tag-empty">该客户还没有标签。</p>'}
    </div>`,fidButton('关闭','close'));
  }

  const fidInRange=(date,start,end)=>{const day=fidDate(date).slice(0,10);return (!start||day>=start)&&(!end||day<=end)};
  const fidMatch=(s,q)=>String(s??'').toLowerCase().includes(q.trim().toLowerCase());
  const fidPhoneDigits = value => String(value ?? '').replace(/\D/g, '');
  const fidCustomerHasTags=c=>fid.customerTags.every(id=>c.tags.includes(id));
  filteredCustomers = function() {
    return myCustomers().filter(c=>{
      if(openwaIsGroup(c))return false;
      if(!fid.customerPlatform || fid.customerCountry!=='all'&&c.country!==fid.customerCountry || fid.customerType!=='all'&&c.clientType!==fid.customerType)return false;
      if(ui.customerStage!=='all'&&c.stage!==ui.customerStage||manager()&&ui.customerOwner!=='all'&&c.owner!==ui.customerOwner)return false;
      if(!fidInRange(c.createdAt,fid.customerStart,fid.customerEnd)||!fidCustomerHasTags(c)||ui.customerTag!=='all'&&!c.tags.includes(ui.customerTag))return false;
      const fields={name:c.name,phone:c.phone,account:account(c.account)?.name,note:c.notes,source:c.source};
      if(fid.customerField==='phone'){const qd=ui.customerQuery.replace(/\D/g,'');if(qd.length>=4&&fidPhoneDigits(c.phone).includes(qd))return true;}
      return fidMatch(fields[fid.customerField],ui.customerQuery);
    });
  };
  customerRows = function() {
    const rows=paged(filteredCustomers(),'customers'), tags=myTags();
    return rows.map((c,i)=>{
      const a=account(c.account), assigned=tags.filter(t=>c.tags.includes(t.id)), first=assigned[0];
      const tagPreview=first?`<span class="tag ${esc(first.color)}">${esc(first.name)}</span>`:'<span>0 个</span>';
      const tagDetail=assigned.length>1?`<small>+${assigned.length-1}</small>`:icon('ChevronRight');
      return `<tr>
        <td><input type="checkbox" data-select-customer="${esc(c.id)}" aria-label="选择${esc(c.name)}" ${ui.selected.has(c.id)?'checked':''}></td>
        <td>${rowNumber('customers',i)}</td>
        <td>${esc(a?.name||'—')}<span class="fid-cell-detail">${esc(member(c.owner)?.name||'未分配')}</span></td>
        <td><button class="fid-link fid-note-link" data-action="profileNote" ${fidActionID(c.id)} title="${esc(c.notes||'')}" aria-label="查看${esc(c.name)}备注"><span class="fid-cell-note">${esc(c.notes||'—')}</span></button></td>
        <td><button class="fid-link" data-action="profile" ${fidActionID(c.id)} aria-label="查看${esc(c.name)}资料">${esc(c.name)}</button><span class="fid-cell-detail">${esc(c.source)}</span></td>
        <td><button type="button" class="fid-link fid-tag-cell" data-action="fidViewCustomerTags" ${fidActionID(c.id)} aria-label="查看${esc(c.name)}的标签，共 ${assigned.length} 个">${tagPreview}${tagDetail}</button></td><td>${esc(c.phone)}</td>
        <td>${esc(c.clientType||'新增线索-实时')}<span class="fid-cell-detail">${esc(c.stage)}</span></td>
        <td>${esc(country(c))}</td><td>${esc(fidDate(c.createdAt))}</td><td>${esc(fidDate(c.updatedAt))}</td>
        <td><div class="fid-icon-actions">${fidIcon('打开'+c.name+'会话','openConversation','MessageCircle',c.id)}${fidIcon('客户画像：'+c.name,'profile','ContactRound',c.id)}${manager()?fidIcon('转交'+c.name,'transfer','ArrowRightLeft',c.id):''}</div></td>
      </tr>`;
    }).join('');
  };
  renderCustomers = function() {
    const list=filteredCustomers(),marked=fid.customerTags.map(tag).filter(Boolean),selected=ui.selected.size;
    const filters=`<form class="fid-customer-filter fid-rounded" id="fid-customer-search-form">
      <div class="fid-customer-platform"><span>平台:</span>${fidButton(fid.customerPlatform?'全选(1)':'全选(0)','fidCustomerPlatform','Check','fid-platform',`aria-pressed="${fid.customerPlatform}"`)}<span class="sr-only">WhatsApp</span></div>
      <div class="fid-filter-row fid-customer-fields">
        <input class="fid-input" id="fid-customer-start" aria-label="开始时间" placeholder="开始时间" value="${esc(fid.customerStart)}" data-fid-date><span> - </span>
        <input class="fid-input" id="fid-customer-end" aria-label="截止时间" placeholder="截止时间" value="${esc(fid.customerEnd)}" data-fid-date>
        <select class="fid-select" id="fid-customer-field" aria-label="客户查询字段">${fidOption([['name','联系人'],['phone','手机号'],['account','主账号'],['note','备注'],['source','来源']],fid.customerField)}</select>
        <input class="fid-input" id="customer-search" aria-label="搜索客户库" placeholder="请输入" value="${esc(ui.customerQuery)}">
        <select class="fid-select" id="fid-customer-country" aria-label="国家">${fidOption([['all','请选择国家'],['US','美国'],['PR','波多黎各'],['OTHER','其他地区']],fid.customerCountry)}</select>
        <select class="fid-select" id="fid-customer-type" aria-label="客户类型">${fidOption([['all','请选择客户类型'],'新增线索-实时','新增线索-补录','重复线索'],fid.customerType)}</select>
      </div>
      <div class="fid-actions fid-filter-submit"><button class="fid-btn gradient" type="submit">${icon('Search')}搜索</button>${fidButton('重置','fidCustomerReset','RotateCw')}</div>
      <div class="fid-actions fid-tag-filter"><span>标签查询</span><span class="fid-small-note" aria-live="polite">${marked.length?marked.map(t=>esc(t.name)).join('、'):'未选'}</span>${fidButton('选择标签','fidCustomerChooseTags','Tag')}${fidButton('重置标签','fidCustomerClearFilter','X')}</div>
    </form>`;
    const hideExport = Boolean(window.WA_CRM_V2?.isPiiMasked?.());
    const toolbar=`<div class="fid-actions fid-list-toolbar">${fidButton('批量打标签','batchTags','Tag','gradient',selected?'':'disabled')}${fidButton('清空标签','fidClearCustomerTags','Eraser','',selected?'':'disabled')}${fidButton('跟进记录','','ClipboardList','green','data-nav="followups"')}${hideExport?'':fidButton('导出列表','fidExportCustomers','FileDown')}${fidButton('新增客户','addCustomer','Plus','slim')}${manager()&&selected?fidButton('转交客户','batchTransfer','ArrowRightLeft','slim'):''}</div>`;
    const header=['<input type="checkbox" id="select-all-customers" aria-label="选择当前结果全部客户">','序号','主账号信息','备注','联系人信息','标签','手机号','客户类型','国家','添加时间','更新时间','操作 '+icon('Settings2')];
    const table=fidTable('fid-customer-table',header,customerRows(),'暂无数据',true).replace('<tbody>','<tbody id="customer-rows">');
    return `<section class="fid-page"><h1 class="sr-only">客户列表</h1>${filters}${toolbar}<div class="fid-batchbar" id="batchbar" hidden><span id="selected-count">${selected}</span></div><div class="fid-table-card">${table}${fidPager(list.length,'customers',[10,20,50])}</div></section>`;
  };
  updateCustomerRows = function() {if(ui.view==='customers') render();};
  function fidSyncCustomerSelection() {
    const checks=[...document.querySelectorAll('[data-select-customer]')],all=$('#select-all-customers'),n=ui.selected.size;
    if(all){all.checked=checks.length>0&&checks.every(e=>e.checked);all.indeterminate=checks.some(e=>e.checked)&&!all.checked;}
    for(const el of document.querySelectorAll('.fid-list-toolbar [data-action="batchTags"],.fid-list-toolbar [data-action="fidClearCustomerTags"]'))el.disabled=!n;
    const count=$('#selected-count');if(count)count.textContent=n;
  }
  function fidApplyCustomerSearch() {
    Object.assign(fid,{customerField:$('#fid-customer-field').value,customerCountry:$('#fid-customer-country').value,customerType:$('#fid-customer-type').value,customerStart:$('#fid-customer-start').value,customerEnd:$('#fid-customer-end').value});
    ui.customerQuery=$('#customer-search').value;ui.customerTag='all';ui.selected.clear();ui.pages.customers=0;render();
  }
  function fidAccountList() {
    const query = ui.accountQuery.trim();
    const byPhone = fid.accountField === 'number';
    const digits = byPhone ? fidPhoneDigits(query) : '';
    return myAccounts().filter(a => {
      const matchesQuery = !query || (byPhone
        ? Boolean(digits) && fidPhoneDigits(a.number).includes(digits)
        : fidMatch(a.name, query));
      return fid.accountPlatform && matchesQuery && (ui.accountStatus === 'all' || ui.accountStatus === a.state);
    });
  }
  renderAccounts = function() {
    const list=fidAccountList(),n=fid.accountChecked.size;
    const top=`<div class="fid-account-platform fid-rounded"><b>平台 ${icon('Info')}</b><div class="fid-actions">${fidButton('全选','fidAccountPlatform','Check','fid-platform '+(fid.accountPlatform?'active':''),`aria-pressed="${fid.accountPlatform}"`)}${fidButton('WhatsApp','fidAccountPlatform',fid.accountPlatform?'Check':'','fid-platform',`aria-pressed="${fid.accountPlatform}"`)}</div></div>`;
    const filters=`<form class="fid-account-filter fid-filter-row fid-rounded" id="fid-account-search-form">
      <span class="fid-joined">
        <select class="fid-select" id="fid-account-field" aria-label="账号查询字段">${fidOption([['name','账号名'],['number','手机号']],fid.accountField)}</select>
        <input class="fid-input" id="account-query" aria-label="搜索账号" placeholder="请输入" value="${esc(ui.accountQuery)}">
      </span>
      <select class="fid-select" id="fid-account-channel" aria-label="平台">${fidOption([['all','全部平台'],['wa','WhatsApp']],fid.accountChannel)}</select>
      <select class="fid-select" id="account-state" aria-label="在线状态">${fidOption([['all','全部在线状态'],['online','在线'],['reconnect','离线'],['pending','待连接']],ui.accountStatus)}</select>
      <button class="fid-btn gradient" type="submit">${icon('Search')}搜索</button>${fidButton('重置','fidAccountReset','RotateCw')}
    </form>`;
    const toolbar=`<div class="fid-actions fid-account-actions">${fidButton('移除账号','fidAccountDelete','Trash2','danger',n?'':'disabled')}${fidButton('批量注释','fidAccountNote','SquarePen','warn',n?'':'disabled')}${fidButton('统计清零','fidAccountZero','Eraser','danger',n?'':'disabled')}${fidButton('添加账号','addAccount','Plus','slim')}</div>`;
    const rows=paged(list,'accounts').map((a,i)=>`<tr>
      <td><input type="checkbox" data-fid-account-select="${esc(a.id)}" aria-label="选择${esc(a.name)}" ${fid.accountChecked.has(a.id)?'checked':''}></td>
      <td>${rowNumber('accounts',i)}</td><td>${esc(member(a.owner)?.name||'未分配')}</td>
      <td><button class="fid-link" data-action="accountInbox" ${fidActionID(a.id)}>${esc(a.name)}</button></td>
      <td>${esc(a.number)}</td><td>${stateText(a)}</td>
      <td>${esc(a.annotation||'—')}</td><td>${esc(a.note||'—')}</td>
      <td>${esc(fidDate(a.createdAt||fidDay(-8)))} / ${esc(a.lastSync||'—')}</td>
      <td>${esc(country(a))}</td><td>—</td><td>—</td><td>—</td>
      <td><div class="fid-icon-actions">${fidIcon('编辑'+a.name,'editAccount','SquarePen',a.id)}${a.state!=='online'?fidIcon('重连'+a.name,'connect','RefreshCw',a.id):fidIcon('打开'+a.name+'会话','accountInbox','MessageCircle',a.id)}</div></td>
    </tr>`).join('');
    const columns=['<input type="checkbox" id="fid-account-all" aria-label="全选账号">','序号','主账号详情','用户名/ID','手机号','在线状态','注释','备注','首登时间/最近活跃','地区','版本号','主页地址','二维码','操作'];
    return `<section class="fid-page fid-accounts"><h1 class="sr-only">账号列表</h1>${top}${filters}${toolbar}<div class="fid-table-card">${fidTable('fid-account-table',columns,rows,'暂无数据',true)}${fidPager(list.length,'accounts')}</div></section>`;
  };
  const fidSelectedAccounts=()=>myAccounts().filter(a=>fid.accountChecked.has(a.id));

  function fidLogs() {
    const f=fid.logFilter;
    return myCustomers().filter(c=>!openwaIsGroup(c)).flatMap(c=>(data.activities[c.id]||[]).map((entry,i)=>({c,entry,at:entry.createdAt||fidDay(-i-1),kind:entry.text.includes('标签')?'标签修改':entry.text.includes('跟进')?'跟进记录':'资料更新'})))
      .filter(({c,entry,at})=>fidInRange(at,f.start,f.end)&&fidMatch({customer:[c.name,c.phone].join(' '),text:entry.text,actor:entry.by}[f.field],f.query)).sort((a,b)=>b.at.localeCompare(a.at));
  }
  renderFollowups = function() {
    if(fid.followMode==='todo')return oldFollowupView().replace('<section class="section-page">','<section class="section-page"><div class="fid-actions fid-return-tasks">'+fidButton('返回跟进记录','fidLogHistory','ArrowLeft')+'</div>').replace('跟进管理</h1>','跟进待办</h1>');
    const f=fid.logFilter,rows=fidLogs(),body=paged(rows,'followups').map(({c,entry,at,kind})=>`<tr><td>${esc(entry.by)}</td><td>${esc(kind)}</td><td>${esc(account(c.account)?.name||'—')}</td><td><button class="fid-link" data-action="profile" ${fidActionID(c.id)}>${esc(c.name)}</button></td><td>${esc(c.phone)}</td><td>${esc(fidDate(at))}</td><td>${esc(entry.text)}</td></tr>`).join('');
    return `<section class="fid-page"><div class="fid-panel fid-log">${fidHead('跟进记录','客户资料、标签与跟进操作会记录在这里。')}<form class="fid-filter-row fid-log-filter" id="fid-log-search-form"><div class="fid-range">${icon('Clock3')}<input id="fid-log-start" aria-label="开始时间" placeholder="开始时间" value="${esc(f.start)}" data-fid-date><span>~</span><input id="fid-log-end" aria-label="截止时间" placeholder="截止时间" value="${esc(f.end)}" data-fid-date></div><select class="fid-select" id="fid-log-app" aria-label="选择APP">${fidOption([['all','请选择APP'],['wa','WhatsApp']],f.app)}</select><div class="fid-joined"><select class="fid-select" id="fid-log-field" aria-label="跟进查询字段">${fidOption([['customer','线索账号'],['text','内容'],['actor','操作人']],f.field)}</select><input class="fid-input" id="fid-log-query" aria-label="搜索跟进记录" placeholder="请输入线索账号或内容" value="${esc(f.query)}"></div><button class="fid-btn blue" type="submit">${icon('Search')}搜索</button>${fidButton('重选','fidLogReset','RotateCw')}</form><div class="fid-log-line"><button class="fid-link" data-action="fidTasks">跟进待办 (${pendingTasks().length})</button></div>${fidTable('fid-log-table',['操作人','操作类型','主账号','线索账号信息','线索账号','创建日期','内容'],body)}${fidPager(rows.length,'followups')}</div></section>`;
  };

  toolsRailHTML = function(c) {
    const t=(label,action,glyph,needs=false,cls='')=>`<button class="icon-button${cls?' '+cls:''}" data-action="${action}" ${fidActionID(c?.id||'')} aria-label="${label}" title="${label}" ${needs&&!c?'disabled':''}>${icon(glyph)}</button>`;
    const starCount = c ? (data.messages[c.id] || []).filter(m => m.starred && !m.revoked).length : 0;
    const starBtn = `<button class="icon-button${starCount?' has-dot':''}" data-action="openwaShowStarred" ${fidActionID(c?.id||'')} aria-label="星标消息" title="${starCount ? '星标消息（'+starCount+' 条）' : '星标消息'}" ${!c?'disabled':''}>${icon('Star')}${starCount?`<span class="tool-badge">${starCount>99?'99+':starCount}</span>`:''}</button>`;
    const blockBtn = t(c?.blocked ? '取消拉黑联系人' : '拉黑联系人','openwaToggleBlock','Ban',true,c?.blocked?'is-danger-active':'');
    return `<aside class="tool-rail" aria-label="会话工具">${t('会话筛选','fidChatFilters','Bot')}${t('查看客户资料','profile','ContactRound',true)}${t('安排客户跟进','followup','ListOrdered',true)}${t('客户标签','assignTags','Tags',true)}${t('查看客户备注','profileNote','StickyNote',true)}${starBtn}${blockBtn}<span class="tool-separator"></span>${t('刷新视图','refreshUI','RefreshCw')}</aside>`;
  };

  function fidOrgHead(title,desc,action,button,glyph) {
    return `<header class="fid-org-header"><div><h1>${icon(glyph)}${title}</h1><p>${desc}</p></div>${fidButton(button,action,'Plus','gradient')}</header>`;
  }
  renderTeam = function() {
    if(!manager())return '';
    fidSeed();const roles=data.roleGroups.filter(g=>fid.roleState==='all'||g.enabled===(fid.roleState==='enabled'));
    const rows=roles.map((g,i)=>`<tr><td>${i+1}</td><td>${esc(g.name)}</td><td><button class="fid-link" data-action="fidRoleDetails" ${fidActionID(g.id)}>查看 ${g.view.length} 页 · 操作 ${g.write.length} 页</button></td><td>${data.members.filter(m=>fidMemberRole(m)===g.id).length}</td><td><span class="tag ${g.enabled?'jade':'slate'}">${g.enabled?'正常':'禁用'}</span></td><td>${esc(fidDate(g.created))}</td><td><div class="fid-icon-actions">${fidIcon('编辑权限组'+g.name,'fidRoleEdit','SquarePen',g.id)}${!g.builtIn?fidIcon('删除权限组'+g.name,'fidRoleDelete','Trash2',g.id,'fid-danger'):''}</div></td></tr>`).join('');
    return `<section class="fid-page">${fidOrgHead('组织架构','权限组决定子账号能查看的页面和可用操作。先配置权限组，再到「账号管理」创建子账号。','fidRoleAdd','新增权限组','Network')}<div class="fid-filter-row fid-org-filter"><select class="fid-select" id="fid-role-state" aria-label="权限组状态">${fidOption([['all','全部状态'],['enabled','正常'],['disabled','禁用']],fid.roleState)}</select></div><div class="fid-table-card">${fidTable('fid-org-table fid-role-table',['序号','权限组名称','权限','子账号数','状态','创建时间','操作'],rows,'还没有权限组，点右上角创建',true,'ShieldCheck')}</div></section>`;
  };
  function renderMembers() {
    if(!manager())return '';
    fidSeed();const f=fid.memberFilter, list=data.members.filter(m=>fidMatch(m.login||m.id,f.id)&&fidMatch([m.name,m.team,m.note].join(' '),f.name)&&(f.role==='all'||fidMemberRole(m)===f.role)&&(f.status==='all'||(m.enabled!==false)===(f.status==='enabled')));
    const rows=paged(list,'members').map((m,i)=>`<tr><td>${rowNumber('members',i)}</td><td>${esc(m.login||m.id)}</td><td>${esc(m.name)}</td><td>${esc(fidRole(fidMemberRole(m))?.name||'—')}</td><td>${esc(m.note||m.team)}</td><td><span class="tag ${m.enabled!==false?'jade':'slate'}">${m.enabled!==false?'正常':'禁用'}</span></td><td>—</td><td>${esc(fidDate(m.created||fidDay(-7)))}</td><td><div class="fid-icon-actions">${fidIcon('编辑子账号'+m.name,'fidMemberEdit','SquarePen',m.id)}${fidIcon('分配账号给'+m.name,'memberAccounts','UsersRound',m.id)}</div></td></tr>`).join('');
    return `<section class="fid-page">${fidOrgHead('账号管理','为员工建立子账号，并用权限组管理可查看和可操作的页面。','fidMemberAdd','新增子账号','UsersRound')}<p class="fid-org-help">子账号的资料、权限组和备注在这里维护。</p><form class="fid-filter-row fid-org-filter" id="fid-member-search-form"><input id="fid-member-id" class="fid-input" placeholder="账号" aria-label="筛选账号" value="${esc(f.id)}"><input id="fid-member-name" class="fid-input" placeholder="昵称 / 备注" aria-label="筛选昵称或备注" value="${esc(f.name)}"><select class="fid-select" id="fid-member-role" aria-label="筛选权限组">${fidOption([['all','全部权限组'],...data.roleGroups.map(g=>[g.id,g.name])],f.role)}</select><select class="fid-select" id="fid-member-status" aria-label="筛选子账号状态">${fidOption([['all','全部状态'],['enabled','正常'],['disabled','禁用']],f.status)}</select><button type="submit" class="fid-btn gradient">${icon('Search')}搜索</button>${fidButton('重置','fidMemberReset')}</form><div class="fid-table-card">${fidTable('fid-org-table fid-member-table',['序号','账号','昵称','权限组','备注','状态','最近登录','创建时间','操作'],rows,'暂无子账号',true,'UsersRound')}${fidPager(list.length,'members',[10,20,50])}</div></section>`;
  }
  function fidPermissionTree(g,readOnly=false) {
    return `<div class="fid-permission-box">${fidPerms.map((page,i)=>`<div class="fid-permission-row"><label><input type="checkbox" name="view" value="${esc(page)}" data-fid-perm="${i}" ${g?.view.includes(page)?'checked':''} ${readOnly?'disabled':''}>${esc(page)}</label><label><input type="checkbox" name="write" value="${esc(page)}" data-fid-perm="${i}" ${g?.write.includes(page)?'checked':''} ${readOnly?'disabled':''}>操作</label></div>`).join('')}</div>`;
  }
  function fidRoleEdit(id='') {
    if(!manager())return;const g=fidRole(id);
    fidForm(g?'编辑权限组':'新增权限组','fid-role',`<input type="hidden" name="id" value="${esc(id)}">${fidFormRow('权限组名称',fidCountField('fid-role-name','name',g?.name||'',30,'请输入权限组名称',true),'fid-role-name',true)}${fidFormRow('状态',`<select name="enabled" id="fid-role-enabled" class="fid-select" ${g?.builtIn?'disabled':''}>${fidOption([['1','正常'],['0','禁用']],g?.enabled===false?'0':'1')}</select>`,'fid-role-enabled')}${fidFormRow('页面权限',fidPermissionTree(g)+'<small class="fid-field-help">勾选操作会同时勾选查看。</small>')}`,'保存',{wide:true,saveLast:true});
  }
  function fidMemberEdit(id='') {
    if(!manager())return;const m=member(id),roles=data.roleGroups.filter(g=>g.enabled||g.id===fidMemberRole(m));
    fidForm(m?'编辑子账号':'新增子账号','fid-member',`<input type="hidden" name="id" value="${esc(id)}">${fidFormRow('账号',fidCountField('fid-member-login','login',m?.login||m?.id||'',30,'输入账号',true),'fid-member-login',true)}${fidFormRow('昵称',fidCountField('fid-member-nick','name',m?.name||'',30,'输入成员昵称',true),'fid-member-nick',true)}${fidFormRow('权限组',`<select class="fid-select" id="fid-member-group" name="roleGroup">${roles.map(g=>option(g.id,g.name,fidMemberRole(m))).join('')}</select>`,'fid-member-group',true)}${fidFormRow('所属团队',fidCountField('fid-member-team','team',m?.team||'北美一组',30,'输入团队名称',true),'fid-member-team',true)}${fidFormRow('备注',fidCountField('fid-member-note','note',m?.note||'',80,'选填'),'fid-member-note')}${fidFormRow('状态',`<select class="fid-select" id="fid-member-enabled" name="enabled" ${m?.id===ui.persona?'disabled':''}>${fidOption([['1','正常'],['0','禁用']],m?.enabled===false?'0':'1')}</select>`,'fid-member-enabled')}`,'保存',{wide:true,saveLast:true});
  }

  function fidResetExtras() {
    fid.tagChecked.clear();fid.accountChecked.clear();fid.customerTags=[];fid.waSelectMode=false;fid.waChecked.clear();fid.chatOpen=false;fid.waTab='chat';fid.followMode='history';resetCustomerPages();resetOperationsView();fidSeed();
  }
  function fidRenderNavInDialog() {
    renderNav();const mobile=$('#dialog .mobile-menu');if($('#dialog').open&&mobile)mobile.innerHTML=menuHTML(true);paintIcons();
  }
  function fidSyncCheck(which) {
    const isTag=which==='tag',set=isTag?fid.tagChecked:fid.accountChecked,box=$('#fid-'+which+'-all'),checks=[...document.querySelectorAll('[data-fid-'+which+'-select]:not(:disabled)')];
    if(box){box.disabled=!checks.length;box.checked=checks.length>0&&checks.every(e=>e.checked);box.indeterminate=checks.some(e=>e.checked)&&!box.checked;}
    for(const b of document.querySelectorAll(isTag?'[data-action="fidTagBatchDelete"]':'[data-action="fidAccountDelete"],[data-action="fidAccountNote"],[data-action="fidAccountZero"]'))b.disabled=!set.size;
  }
  function fidExportCustomers() {
    if (window.WA_CRM_V2?.isPiiMasked?.()) { toast('隐私保护模式下禁止导出客户列表'); return; }
    const safe=v=>'"'+( /^[=+\-@\t\r]/.test(String(v??'')) ? "'" : '' )+String(v??'').replaceAll('"','""')+'"';
    const rows=[['主账号','联系人','手机号','客户类型','国家','标签'],...filteredCustomers().map(c=>[account(c.account)?.name,c.name,c.phone,c.clientType,country(c),c.tags.map(tag).filter(t=>t&&myTags().includes(t)).map(t=>t.name).join('、')])];
    const url=URL.createObjectURL(new Blob(['\uFEFF'+rows.map(r=>r.map(safe).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'})),a=document.createElement('a');a.href=url;a.download='whatsapp-客户列表.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),2000);toast('已导出当前筛选的客户列表。');
  }
  const fidConversationFilters = {all:'全部',reply:'待我回复',followup:'待跟进',unread:'未读',star:'星标'};
  function fidResetCustomerFilters() {
    Object.assign(fid,{customerTags:[],customerCountry:'all',customerType:'all',customerField:'name',customerStart:'',customerEnd:'',customerPlatform:true});
    Object.assign(ui,{customerQuery:'',customerTag:'all',customerStage:'all',customerOwner:'all'});
    ui.pages.customers=0;
    ui.selected.clear();
  }
  const fidActions = {
    fidNavCustomers:()=>{ui.customerNavOpen=!ui.customerNavOpen;fidRenderNavInDialog();},
    fidNavOperations:()=>{fid.operationsOpen=!fid.operationsOpen;fidRenderNavInDialog();},
    fidNavOrg:()=>{fid.orgOpen=!fid.orgOpen;fidRenderNavInDialog();},
    fidGroupSelect:id=>{ui.tagGroup=id;fid.tagChecked.clear();ui.pages.tags=0;render();},
    queryTags:()=>{ui.tagQuery=$('#replica-tag-search').value;fid.tagChecked.clear();ui.pages.tags=0;render();},
    fidTagReset:()=>{ui.tagQuery='';fid.tagChecked.clear();ui.pages.tags=0;render();},
    fidTagAdd:()=>fidTagEdit(), fidTagEdit,
    fidTagDelete:id=>fidConfirm('删除标签','删除此标签并从客户资料中移除？','fidDoTagDelete',id),
    fidDoTagDelete:id=>fidRemoveTags([id]),
    fidTagBatchDelete:()=>fidConfirm('批量删除','删除选中的标签并从客户资料中移除？','fidDoTagBatchDelete'),
    fidDoTagBatchDelete:()=>fidRemoveTags([...fid.tagChecked]),
    fidGroupAdd:()=>fidGroupEdit(),fidGroupEdit,
    fidGroupDelete:id=>{if(!group(id)||!canEditGroup(group(id)))return;if(data.tags.some(t=>t.group===id))return toast('请先清空此分组的标签。');fidConfirm('删除分组','删除此空分组？','fidDoGroupDelete',id);},
    fidDoGroupDelete:id=>{const g=group(id);if(!g||!canEditGroup(g)||data.tags.some(t=>t.group===id))return;data.tagGroups=data.tagGroups.filter(x=>x!==g);ui.tagGroup='all';persist();close();render();toast('分组已删除。');},
    fidTagCustomers:id=>{if(!myTags().some(t=>t.id===id))return;fid.customerTags=[id];ui.customerTag='all';ui.customerQuery='';ui.pages.customers=0;navigate('customers');},
    fidViewCustomerTags,
    fidCustomerChooseTags:fidOpenTagFilter,
    fidCustomerClearFilter:()=>{fid.customerTags=[];ui.customerTag='all';ui.selected.clear();ui.pages.customers=0;render();},
    fidCustomerPlatform:()=>{fid.customerPlatform=!fid.customerPlatform;ui.selected.clear();ui.pages.customers=0;render();},
    fidCustomerReset:()=>{fidResetCustomerFilters();render();},
    fidClearCustomerTags:()=>{if(ui.selected.size)fidConfirm('清空标签','清空所选客户的可见标签？','fidDoClearCustomerTags');},
    fidDoClearCustomerTags:()=>{const scope=new Set(myTags().map(t=>t.id)),before=[];for(const c of myCustomers()){if(!ui.selected.has(c.id))continue;before.push([c,c.tags]);c.tags=c.tags.filter(id=>!scope.has(id));addActivity(c.id,'清空可见标签');}persist();close();render();toast('已清空所选客户的可见标签。',()=>{for(const [c,t] of before)c.tags=t;persist();render()});},
    fidExportCustomers,
    fidAccountPlatform:()=>{fid.accountPlatform=!fid.accountPlatform;fid.accountChecked.clear();ui.pages.accounts=0;render();},
    fidAccountReset:()=>{fid.accountChecked.clear();Object.assign(fid,{accountField:'name',accountPlatform:true,accountChannel:'all'});ui.accountQuery='';ui.accountStatus='all';ui.pages.accounts=0;render();},
    fidAccountNote:()=>fidForm('批量注释','fid-account-note',fidFormRow('注释',fidCountField('fid-annotation','note','',80,'输入选中账号的注释',true),'fid-annotation',true)),
    fidAccountDelete:()=>{const selected=fidSelectedAccounts();if(!selected.length)return;if(selected.some(a=>data.customers.some(c=>c.account===a.id)))return toast('选中的账号仍有关联客户，不能移除。');if(selected.some(a=>a.linked))return toast('选中的账号仍绑定着 WhatsApp，请先在号码管理中解除绑定。');fidConfirm('移除账号','移除选中的无客户账号？','fidDoAccountDelete');},
    fidDoAccountDelete:()=>{const selected=fidSelectedAccounts().filter(a=>!a.linked&&!data.customers.some(c=>c.account===a.id));data.accounts=data.accounts.filter(a=>!selected.includes(a));fid.accountChecked.clear();persist();close();render();toast('已移除选中的账号。');},
    fidAccountZero:()=>fidConfirm('统计清零','将已选账号的未读统计清零？','fidDoAccountZero'),
    fidDoAccountZero:()=>{const selected=new Set(fidSelectedAccounts().map(a=>a.id));myCustomers().filter(c=>selected.has(c.account)).forEach(c=>c.unread=0);persist();close();render();toast('未读统计已清零。');},
    fidLogReset:()=>{fid.logFilter={start:'',end:'',app:'all',field:'customer',query:''};ui.pages.followups=0;render();},
    fidTasks:()=>{fid.followMode='todo';ui.pages.followups=0;navigate('followups');},
    fidLogHistory:()=>{fid.followMode='history';ui.pages.followups=0;render();},
    fidWaTab:id=>navigate(id==='numbers'?'numbers':'inbox'),
    fidChatFilters:()=>{
      const builtIn = Object.entries(fidConversationFilters).map(([id,label])=>fidButton(label,'fidChatFilter','',ui.conversationFilter===id?'blue':'',`${fidActionID(id)} aria-pressed="${ui.conversationFilter===id}"`)).join('');
      const groupButtons = myChatGroups().map(g=>`<button type="button" class="fid-btn ${ui.conversationFilter==='group:'+g.id?'blue':''}" data-action="fidChatFilter" data-id="group:${esc(g.id)}" aria-pressed="${ui.conversationFilter==='group:'+g.id}"><span class="wa-list-dot ${esc(g.color||'crimson')}"></span>${esc(g.name)}</button>`).join('');
      const tagButtons = myTags().map(t=>`<button type="button" class="fid-btn ${ui.conversationFilter==='tag:'+t.id?'blue':''}" data-action="fidChatFilter" data-id="tag:${esc(t.id)}" aria-pressed="${ui.conversationFilter==='tag:'+t.id}"><span class="wa-list-dot ${esc(t.color||'blue')}"></span>${esc(t.name)}</button>`).join('');
      fidDialog('会话筛选',`<div class="modal-body"><div class="fid-conversation-filters">${builtIn}</div>${groupButtons?`<div class="wa-list-group-title" style="margin-top:12px">客户分组</div><div class="fid-conversation-filters">${groupButtons}</div>`:''}${tagButtons?`<div class="wa-list-group-title" style="margin-top:12px">客户标签</div><div class="fid-conversation-filters">${tagButtons}</div>`:''}</div>`);
    },
    fidChatFilter:id=>{ui.conversationFilter=id;close();render();},
    fidClearChatFilter:()=>{ui.conversationFilter='all';render();$('#conversation-search')?.focus({preventScroll:true});},
    waAssignGroups:id=>{
      const c = customer(id);
      if (!c || !myCustomers().includes(c)) return toast('请先选择客户。');
      fidOpenWaGroupDialog([c]);
    },
    waOpenManageGroups:()=>fidOpenWaGroupDialog([]),
    waOpenCreateList:()=>fidOpenWaGroupDialog([]),
    waOpenCreateTag:()=>fidOpenWaTagDialog([]),
    waToggleNewGroup:()=>{
      const box = $('#wa-group-creator');
      if (!box) return;
      box.hidden = !box.hidden;
      if (!box.hidden) $('#wa-new-group-name')?.focus();
    },
    waCreateQuickGroup:()=>{
      const form = $('#fid-group-assign-form'), input = $('#wa-new-group-name'), errEl = $('#wa-group-creator-err');
      if (!form || !input) return;
      const color = form.querySelector('input[name="new_group_color"]:checked')?.value || 'crimson';
      const result = fidCreateChatGroup(input.value, color);
      if (result.error) { if (errEl) errEl.textContent = result.error; input.focus(); return; }
      if (errEl) errEl.textContent = '';
      const g = result.group;
      const managing = !form.querySelector('input[name="ids"]')?.value;
      const list = $('#wa-group-existing');
      if (list) {
        list.querySelector('.wa-list-pop-empty')?.remove();
        const prev = list.querySelector(`input[name="groups"][value="${CSS.escape(g.id)}"]`);
        if (prev) {
          prev.indeterminate = false;
          prev.checked = true;
          prev.dataset.touched = '1';
        } else if (!list.querySelector(`[data-wa-list-name="${CSS.escape(g.name.toLowerCase())}"]`)) {
          const row = document.createElement(managing ? 'div' : 'label');
          row.className = managing ? 'wa-list-row is-manage' : 'wa-list-row';
          row.dataset.waListName = g.name.toLowerCase();
          row.innerHTML = managing
            ? `<span class="wa-list-dot ${esc(g.color || 'crimson')}"></span><span class="wa-list-label"><span class="wa-card-group is-${esc(g.color || 'crimson')}">${esc(g.name)}</span><small class="wa-list-cnt">0 位客户</small></span><button type="button" class="icon-button wa-group-del-btn" data-action="waDeleteChatGroup" data-id="${esc(g.id)}" aria-label="删除分组${esc(g.name)}" title="删除分组">${icon('Trash2')}</button>`
            : `<span class="wa-list-dot ${esc(g.color || 'crimson')}"></span><span class="wa-list-label"><span class="wa-card-group is-${esc(g.color || 'crimson')}">${esc(g.name)}</span></span><input type="checkbox" class="wa-list-check" name="groups" value="${esc(g.id)}" checked data-touched="1">`;
          list.prepend(row);
          paintIcons(row);
        }
      }
      const dupPreset = form.querySelector(`[data-wa-preset-name="${CSS.escape(g.name.toLowerCase())}"]`);
      if (dupPreset) dupPreset.remove();
      const presetsBox = $('#wa-group-presets');
      if (presetsBox && !presetsBox.children.length) { $('#wa-group-preset-title')?.remove(); presetsBox.remove(); }
      input.value = '';
      persist();
      render();
      toast(result.reused ? `已选中已有分组「${g.name}」。` : `已新建分组「${g.name}」。`);
    },
    waDeleteChatGroup:id=>{
      fidDeleteChatGroupById(id);
      if ($('#dialog').open && $('#fid-group-assign-form')) fidOpenWaGroupDialog([]);
    },
    waToggleNewList:()=>{
      const box = $('#wa-list-creator');
      if (!box) return;
      box.hidden = !box.hidden;
      if (!box.hidden) $('#wa-new-list-name')?.focus();
    },
    waCreateQuickList:()=>{
      const form = $('#fid-tag-assign-form'), input = $('#wa-new-list-name'), errEl = $('#wa-list-creator-err');
      if (!form || !input) return;
      const color = form.querySelector('input[name="new_list_color"]:checked')?.value || 'crimson';
      const result = fidCreateQuickTag(input.value, color);
      if (result.error) { if (errEl) errEl.textContent = result.error; input.focus(); return; }
      if (errEl) errEl.textContent = '';
      const t = result.tag;
      const list = $('#wa-list-existing');
      if (list) {
        list.querySelector('.wa-list-pop-empty')?.remove();
        const prev = list.querySelector(`input[name="tags"][value="${CSS.escape(t.id)}"]`);
        if (prev) {
          prev.indeterminate = false;
          prev.checked = true;
          prev.dataset.touched = '1';
        } else {
          const row = document.createElement('label');
          row.className = 'wa-list-row';
          row.dataset.waListName = t.name.toLowerCase();
          row.innerHTML = `<span class="wa-card-tag is-${esc(t.color || 'blue')}">${esc(t.name)}</span><span class="wa-list-label"></span><input type="checkbox" class="wa-list-check" name="tags" value="${esc(t.id)}" checked data-touched="1">`;
          list.prepend(row);
        }
      }
      input.value = '';
      persist();
      render();
      toast(result.reused ? `已勾选已有标签「${t.name}」。` : `已新建标签「${t.name}」。`);
    },
    fidRoleAdd:()=>fidRoleEdit(),fidRoleEdit,
    fidRoleDetails:id=>{if(!manager())return;const g=fidRole(id);if(g)fidDialog('权限详情 · '+g.name,'<div class="modal-body">'+fidPermissionTree(g,true)+'</div>',fidButton('关闭','close'));},
    fidRoleDelete:id=>{if(!manager())return;const g=fidRole(id);if(!g||g.builtIn)return;if(data.members.some(m=>fidMemberRole(m)===id))return toast('请先迁移此权限组下的子账号。');fidConfirm('删除权限组','删除此权限组？','fidDoRoleDelete',id);},
    fidDoRoleDelete:id=>{const g=fidRole(id);if(!manager()||!g||g.builtIn||data.members.some(m=>fidMemberRole(m)===id))return;data.roleGroups=data.roleGroups.filter(r=>r!==g);persist();close();render();toast('权限组已删除。');},
    fidMemberAdd:()=>fidMemberEdit(),fidMemberEdit,
    fidMemberReset:()=>{fid.memberFilter={id:'',name:'',role:'all',status:'all'};ui.pages.members=0;render();},
  };
  document.addEventListener('click',e=>{
    const btn=e.target.closest('[data-action]'),nav=e.target.closest('[data-nav]'),action=btn?.dataset.action;
    if(nav?.dataset.nav==='followups')fid.followMode='history';
    if(action==='openConversation'){
      fid.waTab='chat';fid.chatOpen=true;
      const targetC=customer(btn.dataset.id);
      if(targetC&&Number(targetC.unread)>0&&typeof openwaSetReadState==='function')openwaSetReadState(targetC,false,{silent:true});
    }
    if(action==='accountInbox'){fid.waTab='chat';fid.chatOpen=false;}
    if(action==='backList')fid.chatOpen=false;
    if(!Object.hasOwn(fidActions,action))return;
    e.preventDefault();e.stopImmediatePropagation();fidActions[action](btn.dataset.id,btn);
  },true);
  document.addEventListener('focusin',e=>{if(e.target.matches('[data-fid-date]'))e.target.type='date';});
  document.addEventListener('focusout',e=>{if(e.target.matches('[data-fid-date]')&&!e.target.value)e.target.type='text';});
  document.addEventListener('input',e=>{
    const t=e.target;
    if(t.hasAttribute('data-fid-count'))t.parentElement.querySelector('.fid-count').textContent=t.value.length+' / '+t.maxLength;
    if(t.id==='fid-choice-search'){
      const sections=[...t.form.querySelectorAll('.fid-tag-picker section')],q=t.value.trim().toLowerCase();
      for (const section of sections) {
        const choices=[...section.querySelectorAll('[data-fid-tag-label]')];
        for (const choice of choices) choice.hidden=!choice.dataset.fidTagLabel.includes(q);
        section.hidden=choices.every(choice=>choice.hidden);
      }
      t.form.querySelector('.fid-tag-no-match').hidden=sections.some(section=>!section.hidden);
    }
    if(t.id==='wa-list-search'){
      const q=t.value.trim().toLowerCase(), form=t.form;
      if(form){
        for(const row of form.querySelectorAll('[data-wa-list-name]')) row.hidden=!row.dataset.waListName.includes(q);
      }
    }
  });
  document.addEventListener('keydown',e=>{
    if(e.key==='Enter'&&e.target.id==='replica-tag-search'){e.preventDefault();fidActions.queryTags();}
    if(e.key==='Enter'&&e.target.id==='wa-new-list-name'){e.preventDefault();fidActions.waCreateQuickList();}
    if(e.key==='Enter'&&e.target.id==='wa-new-group-name'){e.preventDefault();fidActions.waCreateQuickGroup();}
  });
  document.addEventListener('change',e=>{
    const t=e.target;
    if(t.matches?.('#fid-tag-assign-form .wa-list-check, #fid-group-assign-form .wa-list-check')){t.dataset.touched='1';}
    if(t.id==='account-filter'){fid.chatOpen=false;ui.mobileChat=false;fid.waSelectMode=false;fid.waChecked.clear();}
    if(t.id==='fid-role-state'){fid.roleState=t.value;render();return;}
    if(t.dataset.fidPerm!==undefined){const matching=[...t.form.querySelectorAll('[data-fid-perm]')].find(x=>x!==t&&x.dataset.fidPerm===t.dataset.fidPerm);if(matching){if(t.name==='write'&&t.checked)matching.checked=true;if(t.name==='view'&&!t.checked)matching.checked=false;}}
    for(const key of ['tag','account']){
      const id=t.getAttribute('data-fid-'+key+'-select'),all=t.id==='fid-'+key+'-all',set=key==='tag'?fid.tagChecked:fid.accountChecked;
      if(all||id){for(const box of all?document.querySelectorAll('[data-fid-'+key+'-select]:not(:disabled)'):[t]){box.checked=t.checked;const v=box.getAttribute('data-fid-'+key+'-select');if(t.checked)set.add(v);else set.delete(v);}fidSyncCheck(key);return;}
    }
    if(t.id==='select-all-customers'||t.dataset.selectCustomer){
      e.stopImmediatePropagation();for(const box of t.id==='select-all-customers'?document.querySelectorAll('[data-select-customer]'):[t]){box.checked=t.checked;if(t.checked)ui.selected.add(box.dataset.selectCustomer);else ui.selected.delete(box.dataset.selectCustomer);}
      if(manager()&&t.id==='select-all-customers')render();else fidSyncCustomerSelection();
    }
  },true);

  const fidForms={
    'fid-tag-form':(f,v)=>{
      const id=v('id'),t=tag(id),g=group(v('group')),name=v('name');
      if(!g||!canEditGroup(g)||(id&&t?.group!==g.id))return error('没有维护此分组的权限。');
      if(!name)return error('请输入标签内容。');
      const groupTags=data.tags.filter(x=>x.group===g.id);
      if(groupTags.some(x=>x!==t&&x.name.trim().toLowerCase()===name.toLowerCase()))return error('同一分组已存在此标签。');
      const validColors=WA_LIST_COLORS.map(([c])=>c), chosenColor=validColors.includes(v('color'))?v('color'):validColors[groupTags.length%validColors.length];
      if(t){t.name=name;t.color=chosenColor;}
      else data.tags.push({id:nextId('tag'),name,group:g.id,color:chosenColor});
      ui.tagGroup=g.id;ui.tagQuery='';fid.tagChecked.clear();persist();close();render();toast('标签已保存。');
    },
    'fid-group-form':(f,v)=>{
      const g=group(v('id')),name=v('name');if(!name)return error('请输入分组名称。');if(g&&!canEditGroup(g))return error('没有维护此分组的权限。');
      if(fidGroupList().some(x=>x!==g&&x.name===name))return error('已存在同名分组。');
      if(g){g.name=name;ui.tagGroup=g.id;}else{const scope=manager()&&v('scope')==='team'?'team':'private';const id=nextId('g');data.tagGroups.push({id,name,scope,owner:scope==='team'?null:ui.persona});ui.tagGroup=id;}
      ui.tagQuery='';fid.tagChecked.clear();persist();close();render();toast('分组已保存。');
    },
    'fid-tag-filter-form':f=>{fid.customerTags=f.getAll('tags').map(String).filter(id=>myTags().some(t=>t.id===id));ui.customerTag='all';ui.selected.clear();ui.pages.customers=0;close();render();},
    'fid-group-assign-form':(f,v)=>{
      const form = $('#fid-group-assign-form');
      const pendingNew = $('#wa-new-group-name')?.value?.trim();
      const createdIds = [];
      if (pendingNew) {
        const color = form?.querySelector('input[name="new_group_color"]:checked')?.value || 'crimson';
        const res = fidCreateChatGroup(pendingNew, color);
        if (!res.error && res.group) createdIds.push(res.group.id);
      }
      for (const idxStr of f.getAll('preset_groups')) {
        const preset = WA_GROUP_PRESETS[Number(idxStr)];
        if (!preset) continue;
        const res = fidCreateChatGroup(preset.name, preset.color);
        if (!res.error && res.group) createdIds.push(res.group.id);
      }
      const rawIds = v('ids');
      const ids = rawIds ? rawIds.split(',').filter(Boolean) : [];
      if (!ids.length) {
        persist();close();render();
        toast(createdIds.length ? `已添加 ${createdIds.length} 个分组。` : '分组设置已保存。');
        return;
      }
      const allowed = new Set(myChatGroups().map(g => g.id));
      const boxes = [...(form?.querySelectorAll('input[name="groups"]') || [])];
      const addIds = new Set(createdIds.filter(id => allowed.has(id)));
      const removeIds = new Set();
      for (const box of boxes) {
        if (!allowed.has(box.value) || box.indeterminate) continue;
        if (box.checked) addIds.add(box.value);
        else removeIds.add(box.value);
      }
      const starBox = form?.querySelector('input[name="wa_star"]');
      const updateStar = Boolean(starBox && !starBox.indeterminate && (ids.length === 1 || starBox.dataset.touched === '1'));
      const starVal = Boolean(starBox?.checked);
      let updated = 0;
      const groupById = new Map(myChatGroups().map(g => [g.id, g]));
      const waChanges = [];
      for (const id of ids) {
        const c = customer(id);
        if (!c || !myCustomers().includes(c)) continue;
        const prev = Array.isArray(c.groups) ? [...c.groups] : [];
        const prevSet = new Set(prev);
        const next = prev.filter(gid => allowed.has(gid) && !removeIds.has(gid));
        for (const gid of addIds) if (!next.includes(gid)) next.push(gid);
        const nextSet = new Set(next);
        if (next.length) c.groups = next;
        else delete c.groups;
        if (updateStar) c.star = starVal;
        addActivity(c.id, '更新客户分组');
        const added = next.filter(gid => !prevSet.has(gid)).map(gid => groupById.get(gid)).filter(Boolean);
        const removed = prev.filter(gid => !nextSet.has(gid)).map(gid => groupById.get(gid)).filter(Boolean);
        if (added.length || removed.length) waChanges.push({ c, added, removed });
        updated += 1;
      }
      if (fid.waSelectMode) { fid.waSelectMode = false; fid.waChecked.clear(); }
      persist();close();render();
      const baseMsg = updated > 1 ? `已更新 ${updated} 位客户的分组。` : '客户分组已更新。';
      toast(baseMsg);
      if (waChanges.length && typeof openwaSyncChatLabels === 'function') {
        openwaSyncChatLabels(waChanges, { baseMessage: baseMsg });
      }
    },
    'fid-tag-assign-form':(f,v)=>{
      const form = $('#fid-tag-assign-form');
      const pendingNew = $('#wa-new-list-name')?.value?.trim();
      const createdIds = [];
      if (pendingNew) {
        const color = form?.querySelector('input[name="new_list_color"]:checked')?.value || 'crimson';
        const res = fidCreateQuickTag(pendingNew, color);
        if (!res.error && res.tag) createdIds.push(res.tag.id);
      }
      const rawIds = v('ids');
      const ids = rawIds ? rawIds.split(',').filter(Boolean) : [];
      if (!ids.length) {
        persist();close();render();
        toast(createdIds.length ? `已添加 ${createdIds.length} 个标签。` : '标签设置已保存。');
        return;
      }
      const allowed = new Set(myTags().map(t => t.id));
      const boxes = [...(form?.querySelectorAll('input[name="tags"]') || [])];
      const addIds = new Set(createdIds.filter(id => allowed.has(id)));
      const removeIds = new Set();
      for (const box of boxes) {
        if (!allowed.has(box.value) || box.indeterminate) continue;
        if (box.checked) addIds.add(box.value);
        else removeIds.add(box.value);
      }
      let updated = 0;
      const tagById = new Map(myTags().map(t => [t.id, t]));
      const waChanges = [];
      for (const id of ids) {
        const c = customer(id);
        if (!c || !myCustomers().includes(c)) continue;
        const prev = Array.isArray(c.tags) ? [...c.tags] : [];
        const prevSet = new Set(prev);
        const next = prev.filter(t => !removeIds.has(t));
        for (const t of addIds) if (!next.includes(t)) next.push(t);
        const nextSet = new Set(next);
        c.tags = next;
        addActivity(c.id, '更新客户标签');
        const added = next.filter(tid => !prevSet.has(tid)).map(tid => tagById.get(tid)).filter(Boolean);
        const removed = prev.filter(tid => !nextSet.has(tid)).map(tid => tagById.get(tid)).filter(Boolean);
        if (added.length || removed.length) waChanges.push({ c, added, removed });
        updated += 1;
      }
      if (fid.waSelectMode) { fid.waSelectMode = false; fid.waChecked.clear(); }
      persist();close();render();
      const baseMsg = updated > 1 ? `已更新 ${updated} 位客户的标签。` : '客户标签已更新。';
      toast(baseMsg);
      if (waChanges.length && typeof openwaSyncChatLabels === 'function') {
        openwaSyncChatLabels(waChanges, { baseMessage: baseMsg });
      }
    },
    'fid-customer-search-form':fidApplyCustomerSearch,
    'fid-account-search-form':()=>{Object.assign(fid,{accountField:$('#fid-account-field').value,accountChannel:$('#fid-account-channel').value});ui.accountQuery=$('#account-query').value;ui.accountStatus=$('#account-state').value;fid.accountChecked.clear();ui.pages.accounts=0;render();},
    'fid-account-note-form':(f,v)=>{if(!v('note'))return error('请输入注释。');fidSelectedAccounts().forEach(a=>a.annotation=v('note'));persist();close();render();toast('所选账号已更新注释。');},
    'fid-log-search-form':()=>{fid.logFilter={start:$('#fid-log-start').value,end:$('#fid-log-end').value,app:$('#fid-log-app').value,field:$('#fid-log-field').value,query:$('#fid-log-query').value};ui.pages.followups=0;render();},
    'fid-role-form':(f,v)=>{
      if(!manager())return;if(!v('name'))return error('请输入权限组名称。');const g=fidRole(v('id')),view=f.getAll('view').filter(x=>fidPerms.includes(x)),write=f.getAll('write').filter(x=>view.includes(x));
      if(data.roleGroups.some(r=>r!==g&&r.name===v('name')))return error('已存在同名权限组。');
      const values={name:v('name'),enabled:g?.builtIn?g.enabled:v('enabled')==='1',view,write};if(g)Object.assign(g,values);else data.roleGroups.push({id:nextId('role'),...values,created:fidDay()});persist();close();render();toast('权限组已保存。');
    },
    'fid-member-form':(f,v)=>{
      if(!manager())return;const m=member(v('id')),g=fidRole(v('roleGroup'));
      if(!v('login')||!v('name')||!v('team')||!g)return error('请填写账号、昵称、权限组和团队。');
      if(data.members.some(x=>x!==m&&(x.login||x.id).toLowerCase()===v('login').toLowerCase()))return error('账号已存在。');
      if(m?.id===ui.persona&&g.id!=='lead')return error('请保留当前主管的主管权限。');
      const values={login:v('login'),name:v('name'),team:v('team'),note:v('note'),roleGroup:g.id,role:g.id==='lead'?'manager':'agent',enabled:m?.id===ui.persona?true:v('enabled')==='1'};
      if(m)Object.assign(m,values);else data.members.push({id:nextId('u'),...values,initial:initial(values.name),color:'blue',created:fidDay()});persist();close();render();toast('子账号已保存。');
    },
    'fid-member-search-form':()=>{fid.memberFilter={id:$('#fid-member-id').value,name:$('#fid-member-name').value,role:$('#fid-member-role').value,status:$('#fid-member-status').value};ui.pages.members=0;render();},
  };
  document.addEventListener('submit',e=>{
    const id=e.target.getAttribute('id'),handler=fidForms[id];if(!Object.hasOwn(fidForms,id)||typeof handler!=='function')return;
    e.preventDefault();e.stopImmediatePropagation();const form=e.target,values=new FormData(form);
    form.querySelectorAll('.field-error').forEach(x=>x.remove());form.querySelectorAll('[aria-invalid]').forEach(x=>{x.removeAttribute('aria-invalid');x.removeAttribute('aria-describedby');});
    const report=form.querySelector('#form-error');if(report)report.textContent='';handler(values,k=>String(values.get(k)||'').trim());
  },true);

  const fidOldRender=render;
  render=function(){
    if(ui.view!=='inbox'&&fid.waSelectMode){fid.waSelectMode=false;fid.waChecked.clear();}
    fidOldRender();
    if(ui.view==='tags')fidSyncCheck('tag');
    if(ui.view==='accounts')fidSyncCheck('account');
    if(ui.view==='customers')fidSyncCustomerSelection();
  };

  // Chat history is an archive: conversations are moved here from the WhatsApp chat as frozen snapshots,
  // for performance review and auditing. It has no rating and no pass/fail classification.
  // Tag statistics share this file.
  const recordView = { translate: true };
  let statsTagId = '';

  const chatArchives = () => (data.chatArchives ??= []);
  const myArchives = () => chatArchives();

  function resetRecordFilters() {
    Object.assign(recordView, { recordId: '', listQuery: '', messageQuery: '', limit: 200, step: 'archives' });
  }

  function resetCustomerPages() {
    resetRecordFilters();
    statsTagId = '';
  }
  resetCustomerPages();

  // Freeze a conversation as it is now. The live conversation is not changed.
  function archiveConversation(c, reason) {
    const record = {
      id: nextId('ar'),
      customerId: c.id, customerName: c.name, customerPhone: c.phone, waChat: c.waChat || '', language: c.language,
      accountId: c.account, accountName: account(c.account)?.name || '',
      ownerId: ui.persona, ownerName: me()?.name || '',
      movedBy: me()?.name || '', movedAt: new Date().toISOString(), reason,
      messages: conversationMessages(c).map(message => ({ ...message })),
    };
    chatArchives().unshift(record);
    return record;
  }

  function recordListItem(label, detail, search, action, id, selected) {
    return `<button type="button" class="fid-record-item" data-record-search="${esc(search)}" data-action="${action}" ${fidActionID(id)} aria-label="${esc(label)}" aria-pressed="${selected}">
      <strong>${esc(label)}</strong><small>${esc(detail)}</small>
    </button>`;
  }

  function recordList(title, type, placeholder, query, rows, emptyLabel) {
    const searchId = `fid-record-${type}-search`;
    return `<section class="fid-record-column fid-record-${type}" aria-label="${title}">
      <div class="fid-record-heading"><h2>${title}</h2>${fidIcon('刷新'+title,'fidRecordsRefresh','RefreshCw')}</div>
      <div class="fid-record-search"><input type="search" id="${searchId}" class="fid-input" value="${esc(query)}" placeholder="${placeholder}" aria-label="${title}搜索"></div>
      <div class="fid-record-list" data-record-list="${type}">${rows}<p class="fid-record-empty" data-record-empty>${esc(emptyLabel)}</p></div>
    </section>`;
  }

  function filterRecordList(type, query) {
    const list = document.querySelector(`[data-record-list="${type}"]`);
    if (!list) return;
    let matches = 0;
    for (const row of list.querySelectorAll('[data-record-search]')) {
      row.hidden = !fidMatch(row.dataset.recordSearch, query);
      if (!row.hidden) matches++;
    }
    list.querySelector('[data-record-empty]').hidden = matches > 0;
  }

  function recordMessages(record) {
    if (!record) {
      return myArchives().length
        ? empty('选择左侧的归档会话查看快照', '')
        : empty('还没有归档会话', '在 WhatsApp 会话中点击「移入聊天记录」，或使用上方的「从 WhatsApp 会话移入」。');
    }
    const list = record.messages.filter(message =>
      fidMatch([message.text, message.translated, message.attachment].filter(Boolean).join(' '), recordView.messageQuery)
    );
    if (!list.length && recordView.messageQuery) return empty('没有匹配的消息', '试试其他关键词。');
    const older = list.length > recordView.limit ? fidButton('加载更早消息','fidRecordsOlder','', 'fid-record-older') : '';
    return older + messagesHTML(record, { list: list.slice(-recordView.limit), showTranslation: recordView.translate, emptyHint: '这个快照没有消息。' });
  }

  // Right-hand panel: snapshot facts, actions, and the translation switch.
  function archiveAside(record) {
    const translate = `<h2>翻译设置</h2>
      <label class="fid-record-toggle" for="fid-record-translation">聊天翻译 <input type="checkbox" id="fid-record-translation" role="switch" ${recordView.translate?'checked':''}></label>`;
    if (!record) return `<aside class="fid-record-translate fid-archive-aside" aria-label="快照信息与设置">${translate}</aside>`;
    const live = myCustomers().find(c => c.id === record.customerId);
    const newer = live ? conversationMessages(live).length - record.messages.length : 0;
    return `<aside class="fid-record-translate fid-archive-aside" aria-label="快照信息与设置">
      <h2>快照信息</h2>
      <dl class="fid-archive-meta">
        <dt>客户</dt><dd>${esc(record.customerName)}<small>${esc(record.customerPhone || '')}</small></dd>
        <dt>负责聊手</dt><dd>${esc(record.ownerName || '—')} · ${esc(record.accountName || '—')}</dd>
        <dt>移入</dt><dd>${esc(record.movedBy || '—')} · ${esc(fidDate(record.movedAt))}</dd>
        <dt>移入原因</dt><dd>${esc(record.reason)}</dd>
        <dt>快照消息</dt><dd>${record.messages.length} 条${newer > 0 ? `<small>实时会话之后新增 ${newer} 条，未计入快照</small>` : ''}</dd>
      </dl>
      <div class="fid-archive-actions">
        ${live ? fidButton('打开实时会话', 'openConversation', 'MessageCircle', 'slim', fidActionID(live.id)) : ''}
        ${fidButton('移出聊天记录', 'fidArchiveRemove', 'Trash2', 'slim', fidActionID(record.id))}
      </div>
      ${translate}
    </aside>`;
  }

  function renderChatRecords() {
    const records = myArchives();
    const selected = records.find(record => record.id === recordView.recordId);
    if (!selected) Object.assign(recordView, { recordId: '', step: 'archives' });
    const rows = records.map(record => recordListItem(record.customerName,
      `${record.ownerName || '—'} · ${fidDate(record.movedAt).slice(0, 10)}`,
      [record.customerName, record.customerPhone, record.ownerName, record.reason].join(' '),
      'fidArchiveSelect', record.id, record === selected)).join('');
    return `<section class="fid-page fid-history-page">
      ${fidHead('聊天记录','从 WhatsApp 会话移入的快照，用于绩效复盘与审核。实时会话不受影响。')}
      <div class="fid-filter-row fid-record-filters">
        ${fidButton('从 WhatsApp 会话移入','fidArchivePick','Plus','blue')}
        <span class="fid-small-note">共 ${records.length} 条归档</span>
      </div>
      <div class="fid-history-grid fid-archive-grid" data-record-step="${recordView.step}">
        ${recordList('归档会话','archive','客户/聊手/原因搜索',recordView.listQuery,rows,records.length?'暂无匹配的归档会话':'还没有归档会话')}
        <section class="fid-record-column fid-record-thread" aria-label="会话快照">
          <div class="fid-record-heading"><h2>${esc(selected ? selected.customerName + ' · 快照' : '未选择归档会话')}</h2></div>
          ${fidButton('返回归档列表','fidRecordBack','ArrowLeft','fid-record-back',fidActionID('archives'))}
          <div class="fid-record-search"><input type="search" id="fid-record-message-search" class="fid-input" aria-label="搜索快照消息" placeholder="搜索消息" value="${esc(recordView.messageQuery)}" ${selected?'':'disabled'}></div>
          <div class="messages fid-record-messages" id="fid-record-messages" tabindex="0">${recordMessages(selected)}</div>
        </section>
        ${archiveAside(selected)}
      </div>
    </section>`;
  }

  function selectArchive(id) {
    if (!myArchives().some(record => record.id === id)) return;
    Object.assign(recordView, { recordId: id, messageQuery: '', limit: 200, step: 'messages' });
    render();
  }

  function refreshRecordMessages() {
    const container = $('#fid-record-messages');
    if (!container) return;
    container.innerHTML = recordMessages(myArchives().find(record => record.id === recordView.recordId));
    paintIcons(container);
  }

  // Move a conversation in. With an id the customer is fixed (called from the chat screen); without one the user picks.
  function openArchiveAdd(id = '') {
    const list = myCustomers().filter(c => !openwaIsGroup(c));
    if (!list.length) return toast('还没有可移入的会话。');
    const fixed = list.find(c => c.id === id);
    const count = c => conversationMessages(c).length;
    const target = fixed
      ? `<input type="hidden" name="customerId" value="${esc(fixed.id)}">`
      : fidFormRow('选择会话', `<select class="fid-select" style="width:100%" name="customerId">${list.map(c => option(c.id, `${c.name}（${count(c)} 条消息 · ${account(c.account)?.name || '未绑号'}）`, list[0].id)).join('')}</select>`, '', true);
    fidForm(
      fixed ? `移入聊天记录 · ${fixed.name}` : '从 WhatsApp 会话移入',
      'fid-archive-add',
      `${target}
       <p class="fid-field-help" style="margin:0 0 12px">${fixed ? `将该会话当前的 ${count(fixed)} 条消息` : '将所选会话当前的全部消息'}作为快照移入「聊天记录」，用于绩效复盘与审核。实时会话不受影响，可继续沟通。</p>
       ${fidFormRow('移入原因', `<input class="fid-input" style="width:100%" name="reason" required maxlength="80" placeholder="如：首单成交过程复盘 / 客户投诉处理">`, '', true)}`,
      '确认移入',
      { wide: true }
    );
  }

  function tagStatCard(glyph, used, total, caption, tone) {
    return `<div class="fid-stat-card"><span class="fid-stat-symbol ${tone}">${icon(glyph)}</span>
      <div><strong>${used}/${total}</strong><span>${esc(caption)}</span></div></div>`;
  }

  function tagStatsDetail(item, customers) {
    if (!item) return '<p class="fid-stats-empty">还没有标签，请先到 <a class="fid-link" href="/tags" data-nav="tags">标签管理</a> 添加。</p>';
    const count = fidTagCount(item.id,customers);
    return `<div class="fid-stats-detail">
      <div class="fid-heading"><h2>${esc(item.name)}</h2><span class="fid-field-help">${esc(group(item.group)?.name)}</span></div>
      ${tagStatCard('UsersRound',count,customers.length,'打了此标签的客户数/客户总数','jade')}
      <p class="fid-stats-drill">${fidButton('查看客户','fidTagCustomers','UsersRound','tint',fidActionID(item.id))}</p>
    </div>`;
  }

  function renderTagStats() {
    const groups = fidGroupList();
    const tags = myTags();
    const customers = myCustomers().filter(c => !openwaIsGroup(c));
    const usedIds = new Set(customers.flatMap(item => item.tags));
    const usedTags = tags.filter(t=>usedIds.has(t.id)).length;
    const visibleIds = new Set(tags.map(t=>t.id));
    const taggedCustomers = customers.filter(item => item.tags.some(id => visibleIds.has(id))).length;
    const current = tags.find(item => item.id === statsTagId) || tags[0];
    statsTagId = current?.id || '';
    const tree = groups.map(group => {
      const groupTags = tags.filter(item => item.group === group.id);
      if (!groupTags.length) return '';
      const buttons = groupTags.map(item => `<button type="button" class="fid-stats-tag" data-action="fidStatsTag" ${fidActionID(item.id)} aria-pressed="${item===current}">${esc(item.name)}</button>`).join('');
      return `<details open><summary>${esc(group.name)}</summary>${buttons}</details>`;
    }).join('');
    return `<section class="fid-page"><div class="fid-panel fid-stats-panel">
      ${fidHead('标签统计')}
      <div class="fid-stats-cards">${tagStatCard('Tag',usedTags,tags.length,'已使用标签数/标签总数','blue')}${tagStatCard('UsersRound',taggedCustomers,customers.length,'已打标签客户数/客户总数','jade')}</div>
      <div class="fid-stats-grid"><aside class="fid-stats-tree" aria-label="标签分组"><h2>全部标签</h2>${tree}</aside>${tagStatsDetail(current,customers)}</div>
    </div></section>`;
  }

  Object.assign(fidActions, {
    fidArchiveSelect: selectArchive,
    fidArchiveOpen: id => openArchiveAdd(id),
    fidArchivePick: () => openArchiveAdd(),
    fidArchiveRemove: id => {
      const record = myArchives().find(item => item.id === id);
      if (record) fidConfirm('移出聊天记录', `确认移出与 ${record.customerName} 的会话快照？快照将被删除，实时会话不受影响。`, 'fidArchiveRemoveConfirm', id);
    },
    fidArchiveRemoveConfirm: id => {
      const index = chatArchives().findIndex(item => item.id === id && (manager() || item.ownerId === ui.persona));
      if (index < 0) return;
      const [record] = chatArchives().splice(index, 1);
      if (recordView.recordId === id) Object.assign(recordView, { recordId: '', step: 'archives' });
      persist();
      close();
      render();
      toast(`已移出与 ${record.customerName} 的会话快照。`);
    },
    fidRecordBack: () => { Object.assign(recordView, { recordId: '', step: 'archives' }); render(); },
    fidRecordsOlder: () => { recordView.limit += 200; refreshRecordMessages(); },
    fidRecordsRefresh: () => { render(); toast('聊天记录已刷新。'); },
    fidStatsTag: id => { statsTagId = id; render(); },
  });

  fidForms['fid-archive-add-form'] = (f, v) => {
    const c = myCustomers().find(item => item.id === v('customerId'));
    if (!c) return error('请选择要移入的会话。');
    if (!v('reason')) return error('请填写移入原因。');
    const size = conversationMessages(c).length;
    if (!size) return error('该会话还没有消息，无法移入。');
    if (chatArchives().some(record => record.customerId === c.id && record.messages.length === size)) {
      return error('该会话的当前内容已在聊天记录中。');
    }
    const record = archiveConversation(c, v('reason'));
    lcLog(c.id, 'profile', `会话快照已移入聊天记录：${record.reason}`);
    Object.assign(recordView, { recordId: record.id, listQuery: '', messageQuery: '', limit: 200, step: 'messages' });
    persist();
    close();
    render();
    toast(`已将与 ${c.name} 的会话移入聊天记录（${size} 条消息）。`);
  };

  document.addEventListener('input', event => {
    const input = event.target;
    if (input.id === 'fid-record-archive-search') {
      recordView.listQuery = input.value;
      filterRecordList('archive', input.value);
    } else if (input.id === 'fid-record-message-search') {
      recordView.messageQuery = input.value;
      refreshRecordMessages();
    }
  });
  document.addEventListener('change', event => {
    if (event.target.id !== 'fid-record-translation') return;
    recordView.translate = event.target.checked;
    refreshRecordMessages();
  });

  const renderCustomerPages = render;
  render = function() {
    renderCustomerPages();
    if (ui.view !== 'chat-records') return;
    filterRecordList('archive', recordView.listQuery);
  };

  // Shared materials library (public zone + employee folders) backed by /api/site/materials*.
  // Global reachability: every signed-in user can view, search, preview, download and send from any zone.
  // Write permissions: everyone can manage the public zone and their own folder; managers can manage all zones.
  const MAT_TYPES = {
    all: '全部',
    image: '图片',
    document: '文档/PDF',
    rich: '图文',
    video: '视频',
    audio: '音频',
    text: '文本',
  };
  const MAT_EDIT_TYPES = [['image', '图片'], ['document', '文档/PDF'], ['rich', '图文'], ['video', '视频'], ['audio', '音频'], ['text', '文本']];
  const MAT_FILE_MAX = 16 * 1024 * 1024;
  const matStore = {
    loaded: false,
    loading: false,
    error: '',
    etag: '',
    version: 0,
    myZone: 'public',
    myZoneName: '',
    canManageAll: false,
    zones: [],
    groups: [],
    items: [],
  };
  const operationsView = {
    zone: 'public',
    type: 'all',
    group: '',
    query: '',
    selection: new Set(),
    pickerZone: 'all',
    pickerType: 'all',
    pickerQuery: '',
    pickerOpen: false,
    pickerBusy: '',
    sendReq: new Map(), // `${customerId}:${itemId}` -> requestId (sticky idempotency key)
  };
  function resetOperationsView() {
    Object.assign(operationsView, {
      zone: 'public', type: 'all', group: '', query: '', selection: new Set(),
      pickerZone: 'all', pickerType: 'all', pickerQuery: '', pickerOpen: false, pickerBusy: '',
    });
  }
  ui.pageSizes.materials ||= 24;

  const matSize = bytes => {
    const n = Number(bytes) || 0;
    if (!n) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  };
  const matFileUrl = (item, download = false, thumb = false) =>
    `/api/site/materials/file?id=${encodeURIComponent(item.id)}${item.fileSha ? `&v=${encodeURIComponent(item.fileSha.slice(0, 12))}` : ''}${thumb && !download ? '&thumb=1' : ''}${download ? '&download=1' : ''}`;
  async function matBuildThumb(file) {
    if (!file || !/^image\/(jpeg|png|webp|gif)$/i.test(file.type || '') || file.size <= 45 * 1024) return null;
    try {
      const url = URL.createObjectURL(file);
      try {
        const img = await new Promise((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = reject;
          el.src = url;
        });
        const nw = img.naturalWidth || 0, nh = img.naturalHeight || 0;
        if (!nw || !nh) return null;
        const scale = Math.min(1, 480 / Math.max(nw, nh));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(nw * scale));
        canvas.height = Math.max(1, Math.round(nh * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const encode = (mime, q) => new Promise(resolve => canvas.toBlob(b => resolve(b && b.size ? b : null), mime, q));
        let blob = await encode('image/webp', 0.78);
        if (!blob || blob.type !== 'image/webp') blob = await encode('image/jpeg', 0.8);
        if (!blob || blob.size >= file.size || blob.size > 512 * 1024) return null;
        return blob;
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch {
      return null;
    }
  }
  const matZoneInfo = id => matStore.zones.find(z => z.id === id) || null;
  const matCanEditZone = id => Boolean(matZoneInfo(id)?.editable);
  const matEditableZones = () => matStore.zones.filter(z => z.editable);
  const matZoneLabel = id => {
    const z = matZoneInfo(id);
    if (!z) return id === 'public' ? '公共素材区' : id;
    return z.kind === 'public' ? '公共区' : z.isMine ? '我的文件夹' : z.ownerName;
  };
  const matGroupName = gid => {
    if (!gid) return '未分组';
    return matStore.groups.find(g => g.id === gid)?.name || '未分组';
  };
  const matExtBadge = item => {
    const name = String(item.fileName || '');
    const m = /\.([a-z0-9]{1,6})$/i.exec(name);
    if (m) return m[1].toUpperCase();
    if (item.fileMime === 'application/pdf') return 'PDF';
    return MAT_TYPES[item.type] || 'FILE';
  };

  function matErrorText(code) {
    return ({
      forbidden: '无权修改该员工文件夹的素材（可在公共素材区或自己的文件夹管理）。',
      'duplicate-name': '该区域下已有同名分组，请换一个名称。',
      'group-not-empty': '该分组下还有素材，请先移动或删除其中的素材。',
      'invalid-file': '文件格式与所选素材类型不符，请检查后重试。',
      'too-long': '文件超过 16 MB 上限或文字内容过长。',
      'limit-reached': '素材数量已达到上限，请先清理不再使用的旧素材。',
      'not-found': '素材或分组不存在，可能已被他人删除。',
    }[code] || '操作失败，请稍后重试。');
  }

  async function matApi(method, subPath, { json, binary } = {}) {
    const headers = {};
    let body;
    if (json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    } else if (binary !== undefined) {
      headers['Content-Type'] = 'application/octet-stream';
      const parts = [JSON.stringify(binary.meta) + '\n'];
      if (binary.thumb && binary.thumb.size > 0) parts.push(binary.thumb);
      parts.push(binary.file);
      body = new Blob(parts);
    }
    try {
      const response = await fetch('/api/site/materials' + subPath, { method, headers, body });
      const dataBody = await response.json().catch(() => ({}));
      return { status: response.status, body: dataBody };
    } catch {
      return { status: 0, body: { error: 'network' } };
    }
  }

  async function matLoad(force = false) {
    if (matStore.loading && !force) return;
    if (!/^https?:$/.test(location.protocol)) {
      matStore.loaded = true;
      matStore.error = '当前未连接服务器，素材库不可用。';
      return;
    }
    matStore.loading = true;
    matStore.error = '';
    const headers = !force && matStore.etag ? { 'If-None-Match': matStore.etag } : {};
    try {
      const res = await fetch('/api/site/materials', { headers });
      if (res.status === 304) {
        matStore.loaded = true;
      } else if (res.status === 200) {
        const body = await res.json();
        Object.assign(matStore, {
          loaded: true,
          error: '',
          etag: res.headers.get('etag') || '',
          version: Number(body.version) || 0,
          myZone: body.myZone || 'public',
          myZoneName: body.myZoneName || '',
          canManageAll: Boolean(body.canManageAll),
          zones: Array.isArray(body.zones) ? body.zones : [],
          groups: Array.isArray(body.groups) ? body.groups : [],
          items: Array.isArray(body.items) ? body.items : [],
        });
        if (operationsView.zone !== 'all' && !matStore.zones.some(z => z.id === operationsView.zone)) {
          operationsView.zone = 'public';
          operationsView.group = '';
        }
        if (operationsView.group && operationsView.group !== '__none' && !matStore.groups.some(g => g.id === operationsView.group)) {
          operationsView.group = '';
        }
        const validIds = new Set(matStore.items.map(x => x.id));
        for (const id of [...operationsView.selection]) if (!validIds.has(id)) operationsView.selection.delete(id);
      } else {
        matStore.loaded = true;
        matStore.error = res.status === 401 ? '请先登录后查看素材库。' : '加载素材库失败，请点击刷新重试。';
      }
    } catch {
      matStore.loaded = true;
      matStore.error = '网络连接异常，未能加载素材库。';
    } finally {
      matStore.loading = false;
      if (ui.view === 'materials') render();
      if (operationsView.pickerOpen && $('#dialog')?.open && $('#mat-picker-grid')) matRefreshPickerBody();
    }
  }

  function matFilteredItems({ zone, type, group, query }) {
    return matStore.items.filter(item => {
      if (zone && zone !== 'all' && item.zone !== zone) return false;
      if (type && type !== 'all' && item.type !== type) return false;
      if (group === '__none') { if (item.groupId) return false; }
      else if (group && item.groupId !== group) return false;
      if (query) {
        const hay = [item.title, item.body, item.fileName, matGroupName(item.groupId), item.createdByName, matZoneLabel(item.zone)].join(' ');
        if (!fidMatch(hay, query)) return false;
      }
      return true;
    });
  }

  function matThumbHTML(item, compact = false) {
    if ((item.type === 'image' || item.type === 'rich') && item.hasFile) {
      return `<div class="mat-thumb is-img${compact ? ' compact' : ''}" data-action="opsAssetPreview" ${fidActionID(item.id)}>
        <img src="${esc(matFileUrl(item, false, true))}" alt="${esc(item.title)}" loading="lazy" decoding="async">
        ${item.type === 'rich' ? '<span class="mat-thumb-pill">图文</span>' : ''}
      </div>`;
    }
    if (item.type === 'text') {
      return `<div class="mat-thumb is-text${compact ? ' compact' : ''}" data-action="opsAssetPreview" ${fidActionID(item.id)}>
        <div class="mat-thumb-quote">${esc(item.body.slice(0, compact ? 90 : 140))}</div>
      </div>`;
    }
    const kindClass = item.type === 'video' ? 'is-video' : item.type === 'audio' ? 'is-audio' : 'is-doc';
    const glyph = item.type === 'document' ? 'FileText' : 'File';
    return `<div class="mat-thumb ${kindClass}${compact ? ' compact' : ''}" data-action="opsAssetPreview" ${fidActionID(item.id)}>
      <span class="mat-thumb-ext">${icon(glyph)}<span>${esc(matExtBadge(item))}</span></span>
      <span class="mat-thumb-fname" title="${esc(item.fileName)}">${esc(item.fileName || item.title)}</span>
      ${item.fileSize ? `<small>${esc(matSize(item.fileSize))}</small>` : ''}
    </div>`;
  }

  function renderMaterials() {
    if (!matStore.loaded && !matStore.loading) matLoad(false);
    const activeZone = operationsView.zone;
    const zoneObj = activeZone === 'all' ? null : matZoneInfo(activeZone);
    const canEditCurrentZone = activeZone === 'all' ? matEditableZones().length > 0 : Boolean(zoneObj?.editable);
    const zoneItemsAll = matStore.items.filter(item => activeZone === 'all' || item.zone === activeZone);
    const list = matFilteredItems({
      zone: activeZone,
      type: operationsView.type,
      group: activeZone === 'all' ? '' : operationsView.group,
      query: operationsView.query,
    });
    const page = paged(list, 'materials');
    const editableOnPage = page.filter(item => matCanEditZone(item.zone));
    const selectedOnPage = editableOnPage.filter(item => operationsView.selection.has(item.id));
    const totalCount = matStore.items.length;

    const zoneTabs = [
      `<button type="button" class="mat-zone-tab${activeZone === 'all' ? ' active' : ''}" data-action="opsMatZone" ${fidActionID('all')}>${icon('Layers')}<span>全部区域</span><small>${totalCount}</small></button>`,
      ...matStore.zones.map(z => {
        const glyph = z.kind === 'public' ? 'UsersRound' : 'UserRound';
        const tag = z.kind === 'public' ? '' : z.isMine ? '<em class="mat-mine-tag">我的</em>' : '';
        return `<button type="button" class="mat-zone-tab${activeZone === z.id ? ' active' : ''}${z.kind === 'public' ? ' is-public' : ''}" data-action="opsMatZone" ${fidActionID(z.id)}>${icon(glyph)}<span>${esc(z.kind === 'public' ? '公共素材区' : z.ownerName)}</span>${tag}<small>${z.itemCount}</small></button>`;
      }),
    ].join('');

    const typeTabs = Object.entries(MAT_TYPES).map(([id, label]) => {
      const count = id === 'all' ? zoneItemsAll.length : zoneItemsAll.filter(x => x.type === id).length;
      return `<button type="button" class="mat-type-chip${operationsView.type === id ? ' active' : ''}" data-action="opsMaterialType" ${fidActionID(id)}>${esc(label)}<small>${count}</small></button>`;
    }).join('');

    const zoneGroups = activeZone === 'all' ? [] : matStore.groups.filter(g => g.zone === activeZone);
    const ungroupedCount = zoneItemsAll.filter(x => !x.groupId).length;
    const groupSidebar = activeZone === 'all' ? '' : `<aside class="mat-groups" aria-label="素材分组">
      <div class="mat-groups-head">
        <strong>${esc(zoneObj?.kind === 'public' ? '公共分组' : `${zoneObj?.ownerName || ''}的分组`)}</strong>
        ${zoneObj?.editable ? fidButton('新建分组', 'opsMaterialGroupAdd', 'Plus', 'slim') : ''}
      </div>
      <div class="mat-group-row${operationsView.group === '' ? ' active' : ''}">
        <button type="button" data-action="opsMaterialGroup" ${fidActionID('')}><span>全部素材</span><small>${zoneItemsAll.length}</small></button>
      </div>
      <div class="mat-group-row${operationsView.group === '__none' ? ' active' : ''}">
        <button type="button" data-action="opsMaterialGroup" ${fidActionID('__none')}><span>未分组</span><small>${ungroupedCount}</small></button>
      </div>
      ${zoneGroups.map(g => {
        const count = zoneItemsAll.filter(x => x.groupId === g.id).length;
        const editBtns = zoneObj?.editable
          ? `<div class="mat-group-ops">${fidIcon('编辑分组 ' + g.name, 'opsMaterialGroupEdit', 'Pencil', g.id)}${fidIcon('删除分组 ' + g.name, 'opsMaterialGroupDelete', 'Trash2', g.id, 'fid-danger')}</div>`
          : '';
        return `<div class="mat-group-row${operationsView.group === g.id ? ' active' : ''}">
          <button type="button" data-action="opsMaterialGroup" ${fidActionID(g.id)} title="${esc(g.note || g.name)}"><span>${esc(g.name)}</span><small>${count}</small></button>
          ${editBtns}
        </div>`;
      }).join('')}
    </aside>`;

    const zoneBanner = activeZone === 'all'
      ? '<span class="fid-small-note">全局检索公共素材区与所有员工文件夹；可在公共区和自己的文件夹中管理素材。</span>'
      : zoneObj?.kind === 'public'
        ? '<span class="fid-small-note">全员共享公共素材区：所有人均可上传、编辑、分类并在聊天中直接发送。</span>'
        : zoneObj?.editable
          ? `<span class="fid-small-note">${zoneObj.isMine ? '你的个人素材文件夹：自己可自由管理，同事也可全局查阅并在聊天中调用发送。' : `正在管理「${esc(zoneObj.ownerName)}」的文件夹（主管权限）。`}</span>`
          : `<span class="fid-small-note mat-readonly-note">${icon('LockKeyhole')}<span>归属：${esc(zoneObj?.ownerName || '')}（仅查看与发送，无法修改他人文件夹）</span></span>`;

    const cards = page.map(item => {
      const canEdit = matCanEditZone(item.zone);
      const checked = operationsView.selection.has(item.id);
      const zonePill = activeZone === 'all' ? `<span class="mat-badge ${item.zone === 'public' ? 'pub' : 'emp'}">${esc(matZoneLabel(item.zone))}</span>` : '';
      const groupPill = item.groupId ? `<span class="mat-badge grp">${esc(matGroupName(item.groupId))}</span>` : '';
      const excerpt = (item.type === 'rich' || (item.type !== 'text' && item.body))
        ? `<p class="mat-card-body" title="${esc(item.body)}">${esc(item.body)}</p>` : '';
      const copyOrDown = item.type === 'text'
        ? fidButton('复制', 'opsAssetCopy', 'Copy', 'slim', fidActionID(item.id))
        : `<a class="fid-btn slim" href="${esc(matFileUrl(item, true))}" download>${icon('Download')}下载</a>`;
      return `<article class="mat-card${checked ? ' is-checked' : ''}">
        ${canEdit ? `<label class="mat-card-check" title="勾选以批量移动或删除"><input type="checkbox" data-ops-asset-check="${esc(item.id)}" ${checked ? 'checked' : ''}></label>` : ''}
        ${matThumbHTML(item)}
        <div class="mat-card-info">
          <div class="mat-card-title" title="${esc(item.title)}">${esc(item.title)}</div>
          <div class="mat-card-meta">${zonePill}${groupPill}<span class="mat-badge kind">${esc(MAT_TYPES[item.type] || item.type)}</span>${item.fileSize ? `<span class="mat-meta-quiet">${esc(matSize(item.fileSize))}</span>` : ''}<span class="mat-meta-quiet">${esc(item.createdByName)}</span></div>
          ${excerpt}
          <div class="mat-card-actions">
            ${fidButton('预览', 'opsAssetPreview', '', 'slim', fidActionID(item.id))}
            ${copyOrDown}
            ${canEdit ? fidIcon('编辑素材', 'opsAssetEdit', 'SquarePen', item.id) + fidIcon('删除素材', 'opsAssetDeleteOne', 'Trash2', item.id, 'fid-danger') : ''}
          </div>
        </div>
      </article>`;
    }).join('');

    const contentArea = matStore.loading && !matStore.loaded
      ? '<div class="fid-ops-empty">正在加载素材库…</div>'
      : matStore.error
        ? `<div class="fid-ops-empty"><p>${esc(matStore.error)}</p>${fidButton('重试加载', 'opsMatReload', 'RefreshCw', 'blue')}</div>`
        : cards
          ? `<div class="mat-grid">${cards}</div>`
          : `<div class="fid-ops-empty"><p>${operationsView.query || operationsView.type !== 'all' ? '没有匹配的素材。' : '当前区域还没有素材。'}</p>${canEditCurrentZone ? fidButton('上传 / 新增素材', 'opsAssetAdd', 'Plus', 'blue') : ''}</div>`;

    return `<section class="fid-page fid-ops-materials"><div class="fid-panel">
      ${fidHead('素材管理', '公共素材区全员协作维护，员工文件夹按人分区存放；全站任意成员均可全局浏览、预览并在聊天中直接发送。')}
      <div class="mat-zones" role="tablist" aria-label="素材区域">${zoneTabs}</div>
      <div class="mat-zone-sub">${zoneBanner}</div>
      <div class="mat-toolbar">
        <form id="fid-ops-material-search-form" class="fid-filter-row mat-search-form">
          <input class="fid-input" name="query" value="${esc(operationsView.query)}" placeholder="搜索素材名称、文案、文件名或上传人…" aria-label="搜索素材">
          <button type="submit" class="fid-btn blue">${icon('Search')}搜索</button>
          ${operationsView.query || operationsView.type !== 'all' ? fidButton('重置', 'opsMaterialReset') : ''}
        </form>
        <div class="fid-actions">
          ${canEditCurrentZone ? fidButton('上传 / 新增素材', 'opsAssetAdd', 'Plus', 'gradient') : ''}
          ${editableOnPage.length ? `<label class="fid-ops-check"><input type="checkbox" id="fid-ops-asset-all" ${selectedOnPage.length && selectedOnPage.length === editableOnPage.length ? 'checked' : ''}>全选本页</label>` : ''}
          ${operationsView.selection.size ? fidButton(`移动 (${operationsView.selection.size})`, 'opsAssetMove', 'ArrowRightLeft', '') : ''}
          ${operationsView.selection.size ? fidButton(`删除 (${operationsView.selection.size})`, 'opsAssetDelete', 'Trash2', 'danger') : ''}
          ${fidButton('刷新', 'opsMatReload', 'RefreshCw', '')}
        </div>
      </div>
      <div class="mat-type-bar" aria-label="素材类型筛选">${typeTabs}</div>
      <div class="mat-layout${activeZone === 'all' ? ' no-side' : ''}">
        ${groupSidebar}
        <div class="mat-main">${contentArea}${fidPager(list.length, 'materials')}</div>
      </div>
    </div></section>`;
  }

  function matGroupOptionsForZone(zoneId, selectedGroup = '') {
    const groups = matStore.groups.filter(g => g.zone === zoneId);
    return option('', '未分组', selectedGroup) + groups.map(g => option(g.id, g.name, selectedGroup)).join('');
  }

  function openMaterialGroup(id = '') {
    const existing = id ? matStore.groups.find(g => g.id === id) : null;
    const zoneId = existing ? existing.zone : (operationsView.zone === 'all' ? 'public' : operationsView.zone);
    if (!matCanEditZone(zoneId)) return toast('只能在公共素材区或自己的文件夹中新建分组。');
    const zoneChoices = matEditableZones().map(z => option(z.id, z.name, zoneId)).join('');
    fidForm(existing ? '编辑素材分组' : '新建素材分组', 'fid-ops-group',
      `<input type="hidden" name="id" value="${esc(existing?.id || '')}">` +
      (existing ? `<input type="hidden" name="zone" value="${esc(zoneId)}">` : fidFormRow('所属区域', `<select class="fid-select" id="mat-group-zone" name="zone" style="width:100%">${zoneChoices}</select>`, 'mat-group-zone', true)) +
      fidFormRow('分组名称', `<input class="fid-input" id="mat-group-name" name="name" maxlength="30" style="width:100%" value="${esc(existing?.name || '')}" placeholder="例如：COA 检测报告、产品实拍图、物流打包图" required>`, 'mat-group-name', true) +
      fidFormRow('备注', `<input class="fid-input" id="mat-group-note" name="note" maxlength="120" style="width:100%" value="${esc(existing?.note || '')}" placeholder="选填，说明该分组用途">`, 'mat-group-note'),
      '保 存');
  }

  async function saveMaterialGroup(values, value) {
    const id = value('id'), zone = value('zone'), name = value('name'), note = value('note');
    if (!name) return error('请输入分组名称。');
    const btn = $('#dialog button[type="submit"]');
    if (btn) btn.disabled = true;
    const res = id
      ? await matApi('PUT', '/groups', { json: { id, name, note } })
      : await matApi('POST', '/groups', { json: { zone, name, note } });
    if (btn) btn.disabled = false;
    if (res.status !== 200) return error(matErrorText(res.body?.error));
    if (!id && res.body?.group) {
      operationsView.zone = res.body.group.zone;
      operationsView.group = res.body.group.id;
    }
    close();
    await matLoad(true);
    toast(id ? '分组已更新。' : '分组已创建。');
  }

  function deleteMaterialGroup(id) {
    const g = matStore.groups.find(x => x.id === id);
    if (!g || !matCanEditZone(g.zone)) return;
    if (matStore.items.some(item => item.groupId === id)) return toast('请先移动或删除该分组里的素材。');
    fidConfirm('删除素材分组', `确定删除空分组「${g.name}」？`, 'opsMaterialGroupDeleteConfirmed', id, 'danger');
  }

  function openAsset(id = '') {
    const item = id ? matStore.items.find(x => x.id === id) : null;
    const editable = matEditableZones();
    if (!editable.length) return toast('当前没有可写入的素材区域。');
    if (item && !matCanEditZone(item.zone)) return toast('无权编辑他人的文件夹素材。');
    const defaultZone = item ? item.zone : (operationsView.zone !== 'all' && matCanEditZone(operationsView.zone) ? operationsView.zone : 'public');
    const defaultGroup = item ? item.groupId : (operationsView.zone === defaultZone && operationsView.group && operationsView.group !== '__none' ? operationsView.group : '');
    const defaultType = item ? item.type : (operationsView.type !== 'all' ? operationsView.type : 'image');
    const acceptFor = t => t === 'image' || t === 'rich' ? 'image/jpeg,image/png,image/gif,image/webp' : t === 'video' ? 'video/mp4,video/webm' : t === 'audio' ? 'audio/*' : '';
    const isText = defaultType === 'text';
    const existingNote = item?.hasFile ? `<div class="mat-upload-kept">当前文件：<strong>${esc(item.fileName)}</strong>（${esc(matSize(item.fileSize))}），不重选则保留原文件。</div>` : '';
    fidForm(item ? '编辑素材' : '上传 / 新增素材', 'fid-ops-asset',
      `<input type="hidden" name="id" value="${esc(item?.id || '')}">` +
      fidFormRow('存放区域', `<select class="fid-select" id="mat-item-zone" name="zone" style="width:100%">${editable.map(z => option(z.id, z.name, defaultZone)).join('')}</select>`, 'mat-item-zone', true) +
      fidFormRow('所属分组', `<select class="fid-select" id="mat-item-group" name="groupId" style="width:100%">${matGroupOptionsForZone(defaultZone, defaultGroup)}</select>`, 'mat-item-group') +
      fidFormRow('素材类型', `<select class="fid-select" id="mat-item-type" name="type" style="width:100%">${MAT_EDIT_TYPES.map(([k, v]) => option(k, v, defaultType)).join('')}</select>`, 'mat-item-type', true) +
      fidFormRow('素材名称', `<input class="fid-input" id="mat-item-title" name="title" maxlength="80" style="width:100%" value="${esc(item?.title || '')}" placeholder="例如：TR30 批次 COA 检测报告、西林瓶包装实拍" required>`, 'mat-item-title', true) +
      `<div id="mat-file-row"${isText ? ' hidden' : ''}>` +
        fidFormRow('上传文件', `<input class="fid-input" id="mat-item-file" type="file" name="file" accept="${esc(acceptFor(defaultType))}" style="width:100%;height:auto;min-height:34px;padding:5px 8px"><span class="fid-field-help">支持图片、PDF、音视频及常见文档，单个文件最大 16 MB。</span>${existingNote}<div id="mat-file-preview" class="mat-file-preview"></div>`, 'mat-item-file', !item) +
      `</div>` +
      fidFormRow(isText ? '文本内容' : '附带文案', `<textarea class="fid-input" id="mat-item-body" name="body" rows="4" maxlength="4000" style="width:100%" placeholder="${isText ? '输入常用话术或文本素材内容' : '选填：图片/PDF 发送时自动带上的文字说明'}">${esc(item?.body || '')}</textarea><span class="fid-field-help" id="mat-body-help">${isText ? '必填；在聊天中选择此素材时可直接填入输入框。' : '选填；发送文件时可一并作为说明文字发出。'}</span>`, 'mat-item-body', isText),
      item ? '保存修改' : '上传并保存', { wide: true });
  }

  async function saveAsset(values, value) {
    const id = value('id');
    const zone = value('zone');
    const groupId = value('groupId');
    const type = value('type');
    const title = value('title');
    const body = value('body');
    const fileInput = $('#mat-item-file');
    const file = fileInput?.files?.[0] || null;
    if (!title) return error('请填写素材名称。');
    if (type === 'text' && !body) return error('请填写文本素材内容。');
    if (type !== 'text' && !file && !id) return error('请选择要上传的文件。');
    if (file && file.size <= 0) return error('不能上传空文件。');
    if (file && file.size > MAT_FILE_MAX) return error('文件超过 16 MB 上限。');
    const btn = $('#dialog button[type="submit"]');
    const oldLabel = btn?.textContent || '';
    if (btn) { btn.disabled = true; btn.textContent = '上传中…'; }
    const thumb = file && (type === 'image' || type === 'rich') ? await matBuildThumb(file) : null;
    const meta = {
      ...(id ? { id } : {}),
      zone, groupId, type, title, body,
      ...(file ? { fileName: file.name, fileType: file.type } : {}),
      ...(thumb ? { thumbBytes: thumb.size, thumbType: thumb.type } : {}),
    };
    const res = file && type !== 'text'
      ? await matApi('POST', '/item', { binary: { meta, file, thumb } })
      : await matApi('POST', '/item', { json: meta });
    if (btn) { btn.disabled = false; btn.textContent = oldLabel; }
    if (res.status !== 200) return error(matErrorText(res.body?.error));
    close();
    operationsView.selection.clear();
    await matLoad(true);
    toast(id ? '素材已更新。' : '素材已上传保存。');
  }

  function previewAsset(id) {
    const item = matStore.items.find(x => x.id === id);
    if (!item) return;
    const url = matFileUrl(item, false);
    const downUrl = matFileUrl(item, true);
    let media = '';
    if ((item.type === 'image' || item.type === 'rich') && item.hasFile) {
      media = `<div class="mat-preview-media"><img src="${esc(url)}" alt="${esc(item.title)}"></div>`;
    } else if (item.type === 'video' && item.hasFile) {
      media = `<div class="mat-preview-media"><video src="${esc(url)}" controls></video></div>`;
    } else if (item.type === 'audio' && item.hasFile) {
      media = `<div class="mat-preview-media"><audio src="${esc(url)}" controls></audio></div>`;
    } else if (item.type === 'document' && item.hasFile && item.fileMime === 'application/pdf') {
      media = `<iframe class="mat-pdf-frame" src="${esc(url)}" title="${esc(item.title)}"></iframe>`;
    } else if (item.hasFile) {
      media = `<div class="mat-preview-doc">${icon('FileText')}<div><strong>${esc(item.fileName)}</strong><small>${esc(matSize(item.fileSize))}</small></div></div>`;
    }
    const textBlock = item.body ? `<pre class="mat-preview-text">${esc(item.body)}</pre>` : '';
    const metaLine = `<p class="mat-preview-meta"><span>区域：${esc(matZoneLabel(item.zone))}</span><span>分组：${esc(matGroupName(item.groupId))}</span><span>类型：${esc(MAT_TYPES[item.type] || item.type)}</span>${item.fileSize ? `<span>大小：${esc(matSize(item.fileSize))}</span>` : ''}<span>上传：${esc(item.createdByName)}</span></p>`;
    const inboxUseBtn = ui.view === 'inbox' && selectedCustomer()
      ? (item.type === 'text'
        ? `<button type="button" class="fid-btn blue" data-mat-pick-fill="${esc(item.id)}">填入输入框</button>`
        : `<button type="button" class="fid-btn blue" data-mat-pick-attach="${esc(item.id)}">挂入待发</button>`)
      : '';
    const footerBtns = [
      inboxUseBtn,
      item.hasFile ? `<a class="fid-btn${inboxUseBtn ? '' : ' blue'}" href="${esc(url)}" target="_blank" rel="noopener">新窗口打开</a><a class="fid-btn" href="${esc(downUrl)}" download>${icon('Download')}下载文件</a>` : '',
      item.body ? fidButton('复制文案', 'opsAssetCopy', 'Copy', inboxUseBtn || item.hasFile ? '' : 'blue', fidActionID(item.id)) : '',
      fidButton('关闭', 'close'),
    ].filter(Boolean).join('');
    fidDialog(item.title, `<div class="modal-body mat-preview-body">${metaLine}${media}${textBlock}</div>`, footerBtns, true);
  }

  function moveAssets() {
    const editable = matEditableZones();
    if (!operationsView.selection.size || !editable.length) return;
    const defaultZone = operationsView.zone !== 'all' && matCanEditZone(operationsView.zone) ? operationsView.zone : 'public';
    fidForm('移动素材', 'fid-ops-move',
      fidFormRow('目标区域', `<select class="fid-select" id="mat-move-zone" name="zone" style="width:100%">${editable.map(z => option(z.id, z.name, defaultZone)).join('')}</select>`, 'mat-move-zone', true) +
      fidFormRow('目标分组', `<select class="fid-select" id="mat-move-group" name="groupId" style="width:100%">${matGroupOptionsForZone(defaultZone, '')}</select>`, 'mat-move-group'),
      '确认移动');
  }

  async function saveAssetMove(values, value) {
    const ids = [...operationsView.selection];
    const zone = value('zone'), groupId = value('groupId');
    const btn = $('#dialog button[type="submit"]');
    if (btn) btn.disabled = true;
    const res = await matApi('POST', '/move', { json: { ids, zone, groupId } });
    if (btn) btn.disabled = false;
    if (res.status !== 200) return error(matErrorText(res.body?.error));
    operationsView.selection.clear();
    close();
    await matLoad(true);
    toast(`已移动 ${res.body?.moved || ids.length} 项素材。`);
  }

  async function matDeleteIds(ids) {
    const res = await matApi('DELETE', '/item', { json: { ids } });
    if (res.status !== 200) return toast(matErrorText(res.body?.error));
    for (const id of ids) operationsView.selection.delete(id);
    if ($('#dialog')?.open) close();
    await matLoad(true);
    toast(`已删除 ${res.body?.deleted || ids.length} 项素材。`);
  }

  // ---- Chat composer "素材" button & picker modal ----
  function materialsPickerButton() {
    return `<button type="button" class="composer-chip" data-action="materialsPick" aria-label="素材库" title="从公共素材区或员工文件夹选择图片、PDF、视频或文案发给客户">${icon('Images')}<span>素材</span></button>`;
  }

  function matPickerCardsHTML() {
    if (matStore.loading && !matStore.loaded) return '<div class="fid-ops-empty">正在加载素材库…</div>';
    if (matStore.error) return `<div class="fid-ops-empty"><p>${esc(matStore.error)}</p>${fidButton('重试', 'opsMatReload', 'RefreshCw', 'blue')}</div>`;
    const list = matFilteredItems({
      zone: operationsView.pickerZone,
      type: operationsView.pickerType,
      group: '',
      query: operationsView.pickerQuery,
    }).slice(0, 60);
    if (!list.length) return '<div class="fid-ops-empty">没有匹配的素材。点击右上角「管理素材库」可上传新素材。</div>';
    return list.map(item => {
      const busy = operationsView.pickerBusy === item.id;
      const btns = item.type === 'text'
        ? `<button type="button" class="fid-btn blue slim" data-mat-pick-fill="${esc(item.id)}">填入输入框</button>`
        : `<button type="button" class="fid-btn slim" data-mat-pick-attach="${esc(item.id)}" ${busy ? 'disabled' : ''}>${busy ? '加载中…' : '挂入待发'}</button>
           <button type="button" class="fid-btn blue slim" data-mat-pick-send="${esc(item.id)}" ${busy ? 'disabled' : ''}>${icon('Send')}${busy ? '发送中…' : '直接发送'}</button>`;
      return `<div class="mat-pick-card">
        ${matThumbHTML(item, true)}
        <div class="mat-pick-info">
          <div class="mat-pick-title" title="${esc(item.title)}">${esc(item.title)}</div>
          <div class="mat-card-meta">
            <span class="mat-badge ${item.zone === 'public' ? 'pub' : 'emp'}">${esc(matZoneLabel(item.zone))}</span>
            ${item.groupId ? `<span class="mat-badge grp">${esc(matGroupName(item.groupId))}</span>` : ''}
            ${item.fileSize ? `<span class="mat-meta-quiet">${esc(matSize(item.fileSize))}</span>` : ''}
          </div>
          ${item.body && item.type !== 'text' ? `<p class="mat-pick-cap" title="${esc(item.body)}">${esc(item.body)}</p>` : ''}
          <div class="mat-pick-ops">${btns}</div>
        </div>
      </div>`;
    }).join('');
  }

  function matPickerZonesHTML() {
    return [
      `<button type="button" class="mat-zone-tab compact${operationsView.pickerZone === 'all' ? ' active' : ''}" data-mat-pick-zone="all">全部 (${matStore.items.length})</button>`,
      ...matStore.zones.map(z => `<button type="button" class="mat-zone-tab compact${operationsView.pickerZone === z.id ? ' active' : ''}" data-mat-pick-zone="${esc(z.id)}">${esc(z.kind === 'public' ? '公共区' : z.isMine ? '我的' : z.ownerName)} (${z.itemCount})</button>`),
    ].join('');
  }

  function matRefreshPickerBody() {
    const zEl = $('#mat-picker-zones'), gEl = $('#mat-picker-grid');
    if (zEl) zEl.innerHTML = matPickerZonesHTML();
    if (gEl) { gEl.innerHTML = matPickerCardsHTML(); paintIcons(gEl); }
  }

  function openMaterialsPicker() {
    const c = selectedCustomer();
    if (!c) return;
    operationsView.pickerOpen = true;
    operationsView.pickerQuery = '';
    operationsView.pickerBusy = '';
    const typeChips = Object.entries(MAT_TYPES).map(([id, label]) =>
      `<button type="button" class="mat-type-chip compact${operationsView.pickerType === id ? ' active' : ''}" data-mat-pick-type="${esc(id)}">${esc(label)}</button>`
    ).join('');
    fidDialog('选择素材发送', `<div class="modal-body mat-picker-modal">
      <div class="mat-picker-top">
        <input type="search" class="fid-input" id="mat-picker-search" placeholder="搜索素材名称、COA 型号、文案或文件名…" value="" aria-label="搜索素材">
        <button type="button" class="fid-btn slim" data-action="opsMatOpenPage">${icon('Images')}管理素材库</button>
      </div>
      <div class="mat-zones compact" id="mat-picker-zones">${matPickerZonesHTML()}</div>
      <div class="mat-type-bar compact" id="mat-picker-types">${typeChips}</div>
      <div class="mat-pick-grid" id="mat-picker-grid">${matPickerCardsHTML()}</div>
    </div>`, fidButton('关 闭', 'close'), true);
    $('#mat-picker-search')?.focus();
    matLoad(false);
  }

  async function matFetchAsFile(item) {
    const res = await fetch('/api/site/materials/file?id=' + encodeURIComponent(item.id) + (item.fileSha ? '&v=' + encodeURIComponent(item.fileSha.slice(0, 12)) : ''));
    if (!res.ok) throw new Error('fetch-failed');
    const blob = await res.blob();
    return new File([blob], item.fileName || `${item.title}.bin`, { type: item.fileMime || blob.type || 'application/octet-stream' });
  }

  async function matPickerUse(id, mode) {
    const c = selectedCustomer();
    const item = matStore.items.find(x => x.id === id);
    if (!c || !item) return;
    if (mode === 'fill') {
      const box = $('#composer-text');
      if (box) {
        box.value = item.body;
        box.dispatchEvent(new Event('input', { bubbles: true }));
        box.focus();
      }
      operationsView.pickerOpen = false;
      close();
      return;
    }
    if (operationsView.pickerBusy) return;
    if (mode === 'send' && account(c.account)?.state !== 'online') return toast('号码尚未连接，无法直接发送，可先「挂入待发」。');
    operationsView.pickerBusy = item.id;
    matRefreshPickerBody();
    try {
      if (mode === 'attach') {
        operationsView.pickerOpen = false;
        close();
        let attached = false;
        if (typeof openwaAttachMaterial === 'function') {
          attached = openwaAttachMaterial(item, matFileUrl(item, false, true), matFileUrl(item, false, false));
        } else if (typeof openwaAttach === 'function') {
          const file = await matFetchAsFile(item);
          openwaAttach([file]);
          attached = true;
        }
        if (attached) {
          const box = $('#composer-text');
          if (item.body && box && !box.value.trim()) {
            box.value = item.body;
            box.dispatchEvent(new Event('input', { bubbles: true }));
          }
          toast(`已将「${item.title}」挂入待发区，确认后点击发送。`);
        }
        return;
      }
      // Idempotent direct send: sticky requestId per (customer, material) until sent.
      const reqKey = `${c.id}:${item.id}`;
      let requestId = operationsView.sendReq.get(reqKey);
      if (!requestId) { requestId = nextId('r'); operationsView.sendReq.set(reqKey, requestId); }
      const caption = item.body ? item.body.slice(0, 1024) : '';
      let res = typeof openwaSendMaterial === 'function'
        ? await openwaSendMaterial(c, item, caption, requestId)
        : { ok: false, error: 'not-found', message: '当前发送通道不可用。' };
      // Seamless fallback only if a sub-site container has not yet rolled over to /api/wa/send-material.
      if (!res.ok && res.error === 'not-found' && typeof openwaSendMaterialFile === 'function') {
        const file = await matFetchAsFile(item);
        res = await openwaSendMaterialFile(c, file, caption, requestId);
      }
      if (res.ok) {
        operationsView.sendReq.delete(reqKey);
        operationsView.pickerOpen = false;
        close();
        toast(`已发送素材「${item.title}」。`);
      } else {
        if (!res.open) operationsView.sendReq.delete(reqKey);
        toast(res.message || '发送失败，请重试。');
      }
    } catch {
      toast('拉取素材文件失败，请稍后重试。');
    } finally {
      operationsView.pickerBusy = '';
      if (operationsView.pickerOpen && $('#dialog')?.open && $('#mat-picker-grid')) matRefreshPickerBody();
    }
  }

  function updateMaterialFilter(changes) {
    Object.assign(operationsView, changes);
    operationsView.selection.clear();
    ui.pages.materials = 0;
    render();
  }

  Object.assign(fidActions, {
    opsMatZone: id => updateMaterialFilter({ zone: id, group: '' }),
    opsMaterialType: id => { if (Object.hasOwn(MAT_TYPES, id)) updateMaterialFilter({ type: id }); },
    opsMaterialGroup: id => updateMaterialFilter({ group: id }),
    opsMaterialReset: () => updateMaterialFilter({ type: 'all', query: '' }),
    opsMatReload: () => matLoad(true),
    opsMatOpenPage: () => { operationsView.pickerOpen = false; close(); navigate('materials'); },
    opsMaterialGroupAdd: () => openMaterialGroup(''),
    opsMaterialGroupEdit: openMaterialGroup,
    opsMaterialGroupDelete: deleteMaterialGroup,
    opsMaterialGroupDeleteConfirmed: async id => {
      const res = await matApi('DELETE', '/groups', { json: { id } });
      close();
      if (res.status !== 200) return toast(matErrorText(res.body?.error));
      if (operationsView.group === id) operationsView.group = '';
      await matLoad(true);
      toast('分组已删除。');
    },
    opsAssetAdd: () => openAsset(''),
    opsAssetEdit: openAsset,
    opsAssetPreview: previewAsset,
    opsAssetCopy: id => {
      const item = matStore.items.find(x => x.id === id);
      const txt = item?.body || item?.title || '';
      if (!txt) return;
      if (typeof openwaCopyText === 'function') return openwaCopyText(txt, '已复制素材文案。');
      if (navigator.clipboard?.writeText) navigator.clipboard.writeText(txt).then(() => toast('已复制素材文案。'), () => toast('复制失败，请手动复制。'));
    },
    opsAssetMove: moveAssets,
    opsAssetDeleteOne: id => {
      const item = matStore.items.find(x => x.id === id);
      if (item && matCanEditZone(item.zone)) fidConfirm('删除素材', `确定删除素材「${item.title}」？删除后无法恢复。`, 'opsAssetDeleteOneConfirmed', id, 'danger');
    },
    opsAssetDeleteOneConfirmed: id => matDeleteIds([id]),
    opsAssetDelete: () => {
      if (operationsView.selection.size) fidConfirm('批量删除素材', `确定删除已选的 ${operationsView.selection.size} 项素材？删除后无法恢复。`, 'opsAssetDeleteConfirmed', '', 'danger');
    },
    opsAssetDeleteConfirmed: () => matDeleteIds([...operationsView.selection]),
    materialsPick: openMaterialsPicker,
  });

  Object.assign(fidForms, {
    'fid-ops-group-form': saveMaterialGroup,
    'fid-ops-asset-form': saveAsset,
    'fid-ops-move-form': saveAssetMove,
    'fid-ops-material-search-form': (values, value) => updateMaterialFilter({ query: value('query') }),
  });

  document.addEventListener('click', event => {
    const target = event.target.closest('[data-action="turnPage"][data-view="materials"]');
    if (target) operationsView.selection.clear();
    const pz = event.target.closest('[data-mat-pick-zone]');
    if (pz) { operationsView.pickerZone = pz.dataset.matPickZone; matRefreshPickerBody(); return; }
    const pt = event.target.closest('[data-mat-pick-type]');
    if (pt) {
      operationsView.pickerType = pt.dataset.matPickType;
      for (const b of document.querySelectorAll('#mat-picker-types [data-mat-pick-type]')) b.classList.toggle('active', b === pt);
      matRefreshPickerBody();
      return;
    }
    const pf = event.target.closest('[data-mat-pick-fill]');
    if (pf) { matPickerUse(pf.dataset.matPickFill, 'fill'); return; }
    const pa = event.target.closest('[data-mat-pick-attach]');
    if (pa) { matPickerUse(pa.dataset.matPickAttach, 'attach'); return; }
    const ps = event.target.closest('[data-mat-pick-send]');
    if (ps) { matPickerUse(ps.dataset.matPickSend, 'send'); return; }
  }, true);

  document.addEventListener('input', event => {
    if (event.target.id === 'mat-picker-search') {
      operationsView.pickerQuery = event.target.value;
      matRefreshPickerBody();
    }
  });

  document.addEventListener('change', event => {
    const input = event.target;
    if (input.dataset.pageSize === 'materials' || input.dataset.pageJump === 'materials') operationsView.selection.clear();
    if (input.id === 'fid-ops-asset-all') {
      const list = matFilteredItems({ zone: operationsView.zone, type: operationsView.type, group: operationsView.zone === 'all' ? '' : operationsView.group, query: operationsView.query });
      const editable = paged(list, 'materials').filter(item => matCanEditZone(item.zone));
      operationsView.selection = new Set(input.checked ? editable.map(item => item.id) : []);
      render();
      return;
    }
    if (input.hasAttribute('data-ops-asset-check')) {
      const id = input.dataset.opsAssetCheck;
      if (input.checked) operationsView.selection.add(id); else operationsView.selection.delete(id);
      render();
      return;
    }
    if (input.id === 'mat-item-zone') {
      const gSel = $('#mat-item-group');
      if (gSel) gSel.innerHTML = matGroupOptionsForZone(input.value, '');
      return;
    }
    if (input.id === 'mat-move-zone') {
      const gSel = $('#mat-move-group');
      if (gSel) gSel.innerHTML = matGroupOptionsForZone(input.value, '');
      return;
    }
    if (input.id === 'mat-item-type') {
      const isText = input.value === 'text';
      const fRow = $('#mat-file-row');
      if (fRow) fRow.hidden = isText;
      const fInput = $('#mat-item-file');
      if (fInput) fInput.accept = input.value === 'image' || input.value === 'rich' ? 'image/jpeg,image/png,image/gif,image/webp' : input.value === 'video' ? 'video/mp4,video/webm' : input.value === 'audio' ? 'audio/*' : '';
      const bodyLabel = document.querySelector('#dialog label[for="mat-item-body"]');
      if (bodyLabel) bodyLabel.innerHTML = isText ? '<b class="fid-required">*</b>文本内容' : '附带文案';
      const bodyHelp = $('#mat-body-help');
      if (bodyHelp) bodyHelp.textContent = isText ? '必填；在聊天中选择此素材时可直接填入输入框。' : '选填；发送文件时可一并作为说明文字发出。';
      const bodyTa = $('#mat-item-body');
      if (bodyTa) bodyTa.placeholder = isText ? '输入常用话术或文本素材内容' : '选填：图片/PDF 发送时自动带上的文字说明';
      return;
    }
    if (input.id === 'mat-item-file') {
      const file = input.files?.[0];
      const box = $('#mat-file-preview');
      if (!box) return;
      if (!file) { box.innerHTML = ''; return; }
      const titleInput = $('#mat-item-title');
      if (titleInput && !titleInput.value.trim()) titleInput.value = file.name.replace(/\.[^.]+$/, '').slice(0, 80);
      const typeSel = $('#mat-item-type');
      if (typeSel) {
        if (file.type.startsWith('image/') && typeSel.value !== 'rich') typeSel.value = 'image';
        else if (file.type.startsWith('video/')) typeSel.value = 'video';
        else if (file.type.startsWith('audio/')) typeSel.value = 'audio';
        else if (!file.type.startsWith('image/') && !file.type.startsWith('video/') && !file.type.startsWith('audio/')) typeSel.value = 'document';
      }
      if (file.type.startsWith('image/')) {
        const u = URL.createObjectURL(file);
        box.innerHTML = `<img src="${u}" alt=""><span>${esc(file.name)} · ${esc(matSize(file.size))}</span>`;
        box.querySelector('img')?.addEventListener('load', () => URL.revokeObjectURL(u), { once: true });
      } else {
        box.innerHTML = `<span>已选择：<strong>${esc(file.name)}</strong>（${esc(matSize(file.size))}）</span>`;
      }
    }
  }, true);

  document.addEventListener('close', () => { operationsView.pickerOpen = false; }, true);

  // WhatsApp numbers through the sub-site's own OpenWA. The page talks to its own server only (/api/wa/*):
  // linking a number by QR code, the feed of what happens on the numbers, and sending.
  const openwaDialog = $('#dialog');
  let openwaPairing = null;
  // What the server said about the link: null until asked, then { configured, reachable }.
  let openwaServer = null;
  // Multi-OpenWA container slots & quota cache (runtime-only, never persisted into site DB).
  let openwaSlotsMeta = { loaded: false, provisioned: false, isolateSlots: false, maxSlots: 2, usedSlots: 1, canCreate: false, slots: [], accountsById: new Map(), room: null };
  const openwaClient = 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  // OpenWA renews a QR code in rounds: the first code of a round after about a minute, five more every twenty
  // seconds, then nothing for about a minute until the next round. The longest it shows one code is about seventy
  // seconds; a code that has been shown longer than this without a new one is no longer renewed.
  const openwaQrLife = 90000;
  // While a code waits to be scanned the dialog asks for the current one every ten seconds — WhatsApp renews it about
  // every twenty — and for three minutes at most; then it says the code has expired and offers a new one, as
  // WhatsApp Web does (plan 091). While the code is being prepared or checked it asks every two seconds. A scan
  // that went through is told by the feed at once in either case.
  const OPENWA_SCAN_POLL_MS = 10000, OPENWA_BUSY_POLL_MS = 2000, OPENWA_SCAN_LIMIT_MS = 180000, OPENWA_PAIR_ERROR_MAX = 5;

  async function openwaCall(method, path, body) {
    const isFeed = path === 'status' || path === 'claim' || path.startsWith('events?');
    try {
      const response = await fetch('/api/wa/' + path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
      let answer = {};
      try { answer = await response.json(); } catch (e) {}
      if (isFeed) {
        if (response.status === 200) openwaConnOk();
        else if (response.status !== 401 && response.status !== 409) openwaConnFail();
      }
      return { status: response.status, body: answer };
    } catch (e) {
      if (isFeed) openwaConnFail();
      return { status: 0, body: {} };
    }
  }
  async function openwaAuthSlotsCall(method, sub = '', body = null) {
    try {
      const response = await fetch('/api/auth/wa-slots' + sub, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
      let answer = {};
      try { answer = await response.json(); } catch (e) {}
      return { status: response.status, body: answer };
    } catch (e) {
      return { status: 0, body: {} };
    }
  }
  async function openwaLoadSlotsMeta({ renderAfter = true } = {}) {
    const [waRes, authRes] = await Promise.all([
      openwaCall('GET', 'slots'),
      openwaAuthSlotsCall('GET', ''),
    ]);
    const accountsById = new Map();
    const waSlotMap = new Map();
    if (waRes.status === 200 && waRes.body) {
      if (Array.isArray(waRes.body.accounts)) {
        for (const acc of waRes.body.accounts) {
          if (acc?.account) accountsById.set(acc.account, acc);
        }
      }
      if (Array.isArray(waRes.body.slots)) {
        for (const s of waRes.body.slots) waSlotMap.set(s.slot, s);
      }
    }
    const mergedSlots = [];
    const seen = new Set();
    const authBody = authRes.status === 200 && authRes.body ? authRes.body : null;
    if (authBody && Array.isArray(authBody.slots)) {
      for (const s of authBody.slots) {
        const waInfo = waSlotMap.get(s.slot) || null;
        seen.add(s.slot);
        mergedSlots.push({
          ...s,
          reachable: waInfo ? Boolean(waInfo.reachable) : (s.state === 'ready'),
          proxy: waInfo?.proxy || null,
          shared: waInfo ? Boolean(waInfo.shared) : Boolean(s.shared),
          occupied: waInfo ? Boolean(waInfo.occupied) : Boolean(s.occupied),
          accountIds: waInfo?.accountIds || s.accountIds || [],
        });
      }
    }
    for (const [slot, waInfo] of waSlotMap) {
      if (seen.has(slot)) continue;
      mergedSlots.push({
        slot,
        slotNum: waInfo.slotNum || (slot === '1' ? 1 : Number(String(slot).slice(1)) || 2),
        primary: Boolean(waInfo.primary || slot === '1'),
        state: waInfo.reachable ? 'ready' : 'starting',
        envReady: Boolean(waInfo.configured),
        reachable: Boolean(waInfo.reachable),
        accountIds: waInfo.accountIds || [],
        accountCount: (waInfo.accountIds || []).length,
        occupied: Boolean(waInfo.occupied),
        shared: Boolean(waInfo.shared),
        removable: false,
        proxy: waInfo.proxy || null,
      });
    }
    mergedSlots.sort((a, b) => (a.slotNum || 99) - (b.slotNum || 99));
    openwaSlotsMeta = {
      loaded: true,
      provisioned: Boolean(authBody?.provisioned),
      isolateSlots: Boolean(waRes.status === 200 && waRes.body?.isolateSlots),
      maxSlots: Number(authBody?.maxSlots || 2),
      usedSlots: Number(authBody?.usedSlots || mergedSlots.length || 1),
      canCreate: Boolean(authBody?.canCreate),
      slots: mergedSlots,
      accountsById,
      room: authBody?.room || null,
    };
    if (renderAfter && ui.view === 'numbers') render();
    return openwaSlotsMeta;
  }
  function openwaStopScan(accountId, { keepalive = false } = {}) {
    if (!accountId) return;
    fetch('/api/wa/link/stop', { method: 'POST', keepalive, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ account: accountId }) }).catch(() => {});
  }
  const openwaProblem = answer => answer.status === 0 ? '无法连接服务器，请检查网络后重试。'
    : answer.body?.error === 'slot-quota-reached' ? `独立容器槽位已达配额上限（${answer.body?.usedSlots || openwaSlotsMeta.usedSlots}/${answer.body?.maxSlots || openwaSlotsMeta.maxSlots}），请联系主管扩容或先释放闲置容器。`
    : answer.body?.error === 'slot-occupied' ? '该独立容器槽位已绑定其他号码（一机一号隔离限制），请使用空闲槽位或新增独立容器。'
    : answer.body?.error === 'slot-required' ? '现有容器槽位均已绑定号码，需先创建新的独立 OpenWA 容器再绑定新号。'
    : answer.body?.error === 'slot-not-ready' ? '新独立 OpenWA 容器仍在初始化中，请稍候片刻后重试。'
    : answer.body?.error === 'workspace-low-memory' ? '服务器可用内存不足，暂时无法启动新的独立 OpenWA 容器，请联系运维或先释放闲置容器。'
    : answer.body?.error === 'workspace-full' || answer.body?.error === 'workspace-slot-limit' ? '服务器独立 OpenWA 容器数量已达上限，请联系运维扩容或释放闲置容器。'
    : answer.body?.error === 'workspace-busy' ? '独立容器正在启动或回收中，请稍后再试。'
    : answer.status === 503 ? '服务器尚未接入 WhatsApp 连接，请联系管理员。'
    : answer.status === 502 ? 'WhatsApp 连接服务暂时不可用，请稍后重试。'
    : answer.status === 501 ? '当前 WhatsApp 引擎暂不支持此操作。'
    : answer.status === 409 && answer.body?.error === 'not-connected' ? '号码尚未连接，无法执行该操作。'
    : answer.status === 404 && answer.body?.error === 'media-unavailable' ? '该消息已不在 WhatsApp 缓存中，无法同步操作。'
    : answer.status === 401 ? '登录已失效，请刷新页面后重新登录。'
    : answer.status === 403 ? '当前账号不能管理号码。' : '操作没有成功，请重试。';

  const openwaVisibleAccount = id => myAccounts().find(a => a.id === id);
  const openwaLinkStates = { scan: '需要重新扫码', attention: '需要在手机上处理', failed: '连接失败', missing: '需要重新绑定' };
  const openwaState = a => a.state === 'online' ? '在线' : a.state === 'reconnect' ? openwaLinkStates[a.linkState] || '已掉线' : '待绑定';
  const openwaClock = (at = Date.now()) => lcFormatClock(at);
  const openwaDayOf = at => lcLocalDateStr(at);
  const OPENWA_HAN_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
  const openwaCleanMode = () => typeof ui !== 'undefined' && ui.view === 'inbox' && typeof fid !== 'undefined' && Boolean(fid.waHideTranslations);
  const openwaCleanName = (name, waName, phone, fallback = 'Contact') => {
    const n = String(name || '').trim();
    if (n && !OPENWA_HAN_RE.test(n)) return n;
    const w = String(waName || '').trim();
    if (w && !OPENWA_HAN_RE.test(w)) return w;
    const p = String(phone || '').trim();
    if (p) return p;
    const stripped = n.replace(/[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]+/g, ' ').replace(/\s+/g, ' ').replace(/^[\s·\-–—•|:,/()]+|[\s·\-–—•|:,/()]+$/g, '');
    return stripped || fallback;
  };
  const openwaMediaText = { image: '[图片]', video: '[视频]', audio: '[语音]', voice: '[语音]', document: '[文件]', sticker: '[贴图]', location: '[位置]', contact: '[名片]', poll: '[投票]', call: '[通话]' };
  const openwaMediaTextEn = {
    '[图片]': '[Photo]', '[视频]': '[Video]', '[语音]': '[Voice message]', '[音频]': '[Audio]',
    '[文件]': '[Document]', '[贴图]': '[Sticker]', '[位置]': '[Location]', '[位置信息]': '[Location]',
    '[名片]': '[Contact]', '[投票]': '[Poll]', '[通话]': '[Call]', '[消息]': '[Message]', '[原消息]': '[Message]',
  };
  const openwaCleanPlaceholder = (raw, m) => {
    const s = String(raw || '').trim();
    if (m?.revoked) {
      if (s === '你撤回了这条消息' || s === '员工撤回了这条消息') return 'You deleted this message';
      if (!s || s === '对方撤回了这条消息' || s === '客户撤回了这条消息' || s === '此消息已撤回' || OPENWA_HAN_RE.test(s)) {
        return m.side === 'out' ? 'You deleted this message' : 'This message was deleted';
      }
      return s;
    }
    if (openwaMediaTextEn[s]) return openwaMediaTextEn[s];
    if (s === '你撤回了这条消息' || s === '员工撤回了这条消息') return 'You deleted this message';
    if (s === '对方撤回了这条消息' || s === '客户撤回了这条消息' || s === '此消息已撤回') return 'This message was deleted';
    return raw;
  };
  // How a message's day and time are shown. Messages from before the real connection carry a text only.
  const openwaDayLabel = m => {
    const raw = !m.at ? (String(m.time || '').startsWith('昨天') ? '昨天' : '今天')
      : openwaDayOf(m.at) === openwaDayOf(Date.now()) ? '今天' : openwaDayOf(m.at) === lcPrevDateStr(Date.now()) ? '昨天' : openwaDayOf(m.at);
    if (!openwaCleanMode()) return raw;
    return raw === '今天' ? 'Today' : raw === '昨天' ? 'Yesterday' : raw;
  };
  const openwaTimeLabel = m => m.at ? openwaClock(m.at) : String(m.time || '').replace('昨天 ', '');
  const openwaLastLabel = c => !c.lastAt ? c.last
    : openwaDayOf(c.lastAt) === openwaDayOf(Date.now()) ? openwaClock(c.lastAt) : openwaDayOf(c.lastAt) === lcPrevDateStr(Date.now()) ? '昨天' : openwaDayOf(c.lastAt).slice(5);
  // The conversation with the latest message comes first; conversations without a real message keep their order after them.
  const openwaOrder = list => list.map((c, i) => [c, i]).sort((x, y) => (y[0].lastAt || 0) - (x[0].lastAt || 0) || x[1] - y[1]).map(x => x[0]);

  // ---- the media of a message ----
  // How a kind of message shows its media: a picture, a player, or a link to the file.
  const openwaMediaShown = { image: 'image', sticker: 'image', video: 'video', audio: 'audio', voice: 'audio', document: 'file' };
  // The address of a message's media at this server; '' when the message has none or its chat is not known.
  // c is the customer, or a record of the chat archive that names one.
  function openwaMediaUrl(c, m) {
    if (m.wa && openwaMediaShown[m.type] && m.mediaAccount && m.mediaChat) {
      return '/api/wa/media?account=' + encodeURIComponent(m.mediaAccount) + '&chat=' + encodeURIComponent(m.mediaChat) + '&id=' + encodeURIComponent(m.wa);
    }
    const owner = c.waChat ? c : customer(c.customerId);
    if (!m.wa || !openwaMediaShown[m.type] || !owner?.waChat || !owner.account) return '';
    return '/api/wa/media?account=' + encodeURIComponent(owner.account) + '&chat=' + encodeURIComponent(owner.waChat) + '&id=' + encodeURIComponent(m.wa);
  }
  function openwaAdCardHTML(m) {
    const ad = m?.adReferral;
    if (!ad || typeof ad !== 'object') return '';
    const clean = openwaCleanMode();
    const plat = ad.platform === 'instagram' ? 'instagram' : ad.platform === 'facebook' ? 'facebook' : 'meta';
    const label = clean
      ? (plat === 'instagram' ? 'Instagram Ad' : plat === 'facebook' ? 'Facebook Ad' : 'Meta Ad')
      : (plat === 'instagram' ? 'Instagram 广告' : plat === 'facebook' ? 'Facebook 广告' : 'Meta 广告');
    const safeUrl = typeof ad.sourceUrl === 'string' && /^https?:\/\//i.test(ad.sourceUrl) ? ad.sourceUrl : '';
    const title = String(ad.title || '').trim();
    const sub = String(ad.description || ad.greeting || '').trim();
    const link = safeUrl ? `<a class="wa-ad-card-link" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">${clean ? 'View Ad' : '查看详情'}</a>` : '';
    return `<div class="wa-ad-card is-${plat}">
      <div class="wa-ad-card-head"><span class="wa-ad-card-badge">${icon('Target')}${label}</span>${link}</div>
      ${title ? `<div class="wa-ad-card-title">${esc(title)}</div>` : ''}
      ${sub ? `<div class="wa-ad-card-sub">${esc(sub)}</div>` : ''}
    </div>`;
  }
  function openwaApplyAdReferral(c, ad) {
    if (!c || !ad || typeof ad !== 'object') return false;
    let changed = false;
    const nextSource = ad.platform === 'instagram' ? 'Instagram 广告' : ad.platform === 'facebook' ? 'Facebook 广告' : '广告投流';
    if (!c.source || c.source === '未知来源') {
      c.source = nextSource;
      changed = true;
      if (typeof lcLog === 'function') lcLog(c.id, 'inbound', `自动识别客户来源：${nextSource}${ad.title ? `（${ad.title}）` : ''}`);
    }
    if (!c.campaign && (ad.title || ad.sourceId)) {
      c.campaign = ad.title || `Ad #${ad.sourceId}`;
      changed = true;
    }
    if (!c.ad && (ad.description || ad.sourceUrl)) {
      c.ad = ad.description || ad.sourceUrl;
      changed = true;
    }
    if (!c.adReferral) {
      c.adReferral = ad;
      changed = true;
    }
    return changed;
  }
  function openwaSnippet(c, m) {
    if (!m) return '';
    if (m.revoked) return m.text || '此消息已撤回';
    const raw = openwaRawCaption(c, m) || m.transcript || openwaMediaText[m.type] || m.text || '[消息]';
    return String(raw).replace(/\s+/g, ' ').trim();
  }
  function openwaCopyableText(c, m) {
    if (!m || m.revoked) return '';
    return String(openwaRawCaption(c, m) || m.transcript || '').trim();
  }
  function openwaSenderLabel(m) {
    if (!m) return '';
    const phone = m.senderPhone ? '+' + String(m.senderPhone).replace(/\D/g, '') : '';
    if (m.senderName) {
      const name = String(m.senderName).trim();
      return openwaCleanMode() ? openwaCleanName(name, '', phone, 'Member') : name;
    }
    if (phone) return phone;
    if (m.author) {
      const part = String(m.author).split('@')[0].split(':')[0];
      return /^\d{5,20}$/.test(part) ? '+' + part : part;
    }
    return '';
  }
  function openwaSenderToneIndex(m) {
    const key = String(m?.author || m?.senderPhone || m?.senderName || '');
    let h = 0;
    for (let i = 0; i < key.length; i += 1) h = (h * 31 + key.charCodeAt(i)) >>> 0;
    return h % 6;
  }
  function openwaGroupSenderHTML(c, m) {
    if (!openwaIsGroup(c) || !m || m.side !== 'in' || m.revoked) return '';
    const label = openwaSenderLabel(m);
    if (!label) return '';
    const phoneStr = m.senderPhone ? '+' + String(m.senderPhone).replace(/\D/g, '') : '';
    const phoneHint = m.senderName && phoneStr && label !== phoneStr ? `<small>${esc(phoneStr)}</small>` : '';
    return `<div class="wa-msg-sender is-c${openwaSenderToneIndex(m)}"><span>${esc(label)}</span>${phoneHint}</div>`;
  }
  function openwaGroupPreview(c) {
    const raw = String(c?.preview || '');
    if (!openwaIsGroup(c) || !raw) return raw;
    const last = openwaLastRealMessage(data.messages[c.id]);
    if (!last || last.side !== 'in' || last.revoked) return raw;
    const sender = openwaSenderLabel(last);
    if (!sender) return raw;
    return (raw.startsWith(sender + ':') || raw.startsWith(sender + '：')) ? raw : `${sender}: ${raw}`;
  }
  function openwaForwardedHTML(m) {
    if (!m?.forwarded || m.revoked) return '';
    return `<div class="wa-forwarded-label">${icon('Forward')}<span>${openwaCleanMode() ? 'Forwarded' : '已转发'}</span></div>`;
  }
  function openwaQuotedHTML(c, m) {
    if (!m?.quoted || m.revoked) return '';
    const clean = openwaCleanMode();
    const owner = c?.account ? c : customer(c?.customerId);
    const list = owner ? (data.messages[owner.id] || []) : [];
    const orig = (m.quoted.id && list.find(x => x.wa === m.quoted.id))
      || (m.quoted.localId && list.find(x => x.id === m.quoted.localId))
      || null;
    const isSelf = orig ? orig.side === 'out' : m.quoted.side === 'out';
    const ownerDisplay = clean ? openwaCleanName(owner?.name, owner?.waName, owner?.phone, 'Contact') : (owner?.name || '客户');
    const peerName = orig && openwaIsGroup(owner)
      ? (openwaSenderLabel(orig) || (clean ? openwaCleanName(owner?.name, owner?.waName, '', 'Member') : (owner?.name || '群成员')))
      : ownerDisplay;
    const selfLabel = clean ? 'You' : '你';
    let sender = orig ? (orig.side === 'out' ? selfLabel : peerName) : (m.quoted.sender || (isSelf ? selfLabel : peerName));
    if (clean) {
      if (sender === '你' || sender === '员工') sender = 'You';
      else if (sender === '客户') sender = 'Contact';
      else if (sender === '群成员') sender = 'Member';
      else if (OPENWA_HAN_RE.test(sender)) sender = isSelf ? 'You' : openwaCleanName(sender, owner?.waName, owner?.phone, 'Contact');
    }
    const rawBody = String(m.quoted.body || (orig ? openwaSnippet(owner, orig) : '') || (clean ? '[Message]' : '[原消息]')).trim();
    const body = clean ? String(openwaCleanPlaceholder(rawBody, orig) || '[Message]').trim() : rawBody;
    return `<button type="button" class="wa-quote-box${isSelf ? ' is-self' : ''}" data-wa-jump="${esc(orig?.id || '')}" data-wa-jump-wa="${esc(m.quoted.id || '')}" title="${clean ? 'Jump to message' : '点击定位到原消息'}"><span class="wa-quote-sender">${esc(sender)}</span><span class="wa-quote-text">${esc(body)}</span></button>`;
  }
  function openwaIsLegacyMsg(c, m) {
    return Boolean(m && m.legacyAccount && c && m.legacyAccount !== c.account);
  }
  function openwaLastRealMessage(list) {
    if (!Array.isArray(list)) return null;
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m && m.type !== 'handoff' && m.side !== 'sys') return m;
    }
    return null;
  }
  function openwaAfterHandoffAt(list, ts) {
    const raw = Number(ts) || Date.now();
    if (!Array.isArray(list)) return raw;
    let lastDivAt = 0;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]?.type === 'handoff') { lastDivAt = Number(list[i].at) || 0; break; }
    }
    return lastDivAt && raw <= lastDivAt && lastDivAt - raw < 300000 ? lastDivAt + 1 : raw;
  }
  function openwaHandoffDividerHTML(m) {
    const h = m?.handoff || {};
    const fromLabel = [h.fromAccountName, h.fromAccountNumber].filter(Boolean).join(' ') || '旧号';
    const toLabel = [h.toAccountName, h.toAccountNumber].filter(Boolean).join(' ') || '新号';
    const shownAt = Number(h.at) || Number(m?.at) || 0;
    const stamp = shownAt ? `${openwaDayOf(shownAt).slice(5)} ${openwaClock(shownAt)}` : (m?.time || '');
    return `<div class="wa-handoff-divider" role="separator" aria-label="账号迁移历史划分线" data-msg-id="${esc(m?.id || '')}">
      <span class="wa-handoff-line" aria-hidden="true"></span>
      <span class="wa-handoff-pill">${icon('ArrowRightLeft')}<span class="wa-handoff-text"><strong>以下由新号继续跟进</strong><span class="wa-handoff-sep">·</span><span class="wa-handoff-route">${esc(fromLabel)} → ${esc(toLabel)}</span>${stamp ? `<time class="wa-handoff-time">${esc(stamp)}</time>` : ''}</span></span>
      <span class="wa-handoff-line" aria-hidden="true"></span>
    </div>`;
  }
  function openwaMessageMetaPrefix(m) {
    if (!m || m.revoked) return '';
    const clean = openwaCleanMode();
    return (m.legacyAccount && !clean ? '<span class="wa-msg-legacy" title="迁移前旧号历史记录">旧号</span>' : '')
      + (m.starred ? `<span class="wa-msg-star" title="${clean ? 'Starred' : '已加星标'}" aria-label="${clean ? 'Starred' : '已加星标'}">★</span>` : '')
      + (m.edited ? `<span class="wa-msg-edited">${clean ? 'Edited' : '已编辑'}</span>` : '');
  }
  // What a message shows above its text. Pictures open in the in-app lightbox; files download directly.
  function openwaMediaHTML(c, m) {
    if (m?.revoked) return '';
    const clean = openwaCleanMode();
    const prefix = openwaGroupSenderHTML(c, m) + openwaForwardedHTML(m) + openwaQuotedHTML(c, m);
    const adCard = prefix + openwaAdCardHTML(m);
    const url = esc(openwaMediaUrl(c, m)), shown = openwaMediaShown[m.type];
    if (!url) return adCard;
    if (shown === 'image') {
      const altTxt = clean ? (m.type === 'sticker' ? 'Sticker' : 'Photo') : (m.type === 'sticker' ? '贴图' : '图片');
      return adCard + `<button type="button" class="openwa-media openwa-media-btn" data-wa-lightbox="${url}" data-wa-lightbox-alt="${altTxt}" aria-label="${clean ? 'Preview ' + altTxt : '预览' + altTxt}"><img src="${url}" alt="${altTxt}" loading="lazy"></button>`;
    }
    if (shown === 'video') return adCard + `<div class="openwa-media"><video src="${url}" controls preload="none" aria-label="${clean ? 'Video' : '视频'}"></video></div>`;
    if (shown === 'audio') return adCard + `<div class="openwa-media"><audio src="${url}" controls preload="none" aria-label="语音"></audio></div>` + aiTranscriptHTML(c, m);
    return adCard + `<a class="openwa-file" href="${url}&amp;download=1" download>${icon('FileDown')}<span>${esc(m.file || (clean ? 'File' : '文件'))}</span></a>`;
  }
  // The text under the media: the words that only stood for the media ("[图片]") are left out when it is shown.
  const openwaRawCaption = (c, m) => (openwaMediaUrl(c, m) && m.text === openwaMediaText[m.type] ? '' : m.text);
  const openwaCaption = (c, m) => {
    const raw = openwaRawCaption(c, m);
    return openwaCleanMode() ? openwaCleanPlaceholder(raw, m) : raw;
  };
  // Media that cannot be had — gone from the phone, or the number is not connected — gives way to a short note.
  document.addEventListener('error', event => {
    const el = event.target, holder = el.closest?.('.openwa-media');
    if (!holder || !['IMG', 'VIDEO', 'AUDIO'].includes(el.tagName)) return;
    const note = document.createElement('span');
    note.className = 'openwa-media-missing';
    if (openwaCleanMode()) {
      const kind = el.tagName === 'IMG' ? (el.alt === 'Sticker' || el.alt === '贴图' ? 'Sticker' : 'Photo') : el.tagName === 'VIDEO' ? 'Video' : 'Audio';
      note.textContent = kind + ' unavailable';
    } else {
      note.textContent = (el.tagName === 'IMG' ? (el.alt === '贴图' ? '贴图' : '图片') : el.tagName === 'VIDEO' ? '视频' : '语音') + '暂时无法加载';
    }
    holder.replaceWith(note);
  }, true);

  // ---- the customer's picture ----
  // A customer of a linked number shows the profile picture WhatsApp gives for the chat, laid over the initials
  // wherever an avatar is drawn. Where there is none — or the customer hides it from this number — the server
  // answers without a picture, and the initials stay.
  function openwaSenderChatId(m) {
    const author = String(m?.author || '').trim();
    if (/^[0-9]{5,20}@(?:c\.us|lid)$/i.test(author)) return author.toLowerCase();
    const bare = author.split('@')[0].split(':')[0];
    if (/^[0-9]{5,20}$/.test(bare)) return `${bare}@${/@lid$/i.test(author) ? 'lid' : 'c.us'}`;
    const phoneDigits = String(m?.senderPhone || '').replace(/\D/g, '');
    if (phoneDigits.length >= 7 && phoneDigits.length <= 20) return `${phoneDigits}@c.us`;
    return '';
  }
  const OPENWA_DEF_USER_SVG = '<svg class="wa-av-svg" viewBox="0 0 48 48" fill="none" aria-hidden="true" focusable="false"><rect width="48" height="48" rx="24" fill="#eef2f7"/><circle cx="24" cy="18.2" r="7.1" fill="#94a3b8"/><path d="M8.8 44.8C10.5 36.4 16.5 30.8 24 30.8s13.5 5.6 15.2 14V48H8.8v-3.2Z" fill="#94a3b8" opacity=".92"/><circle cx="24" cy="24" r="23.4" stroke="rgba(148,163,184,.28)" stroke-width="1.2"/></svg>';
  function openwaDefaultAvatarSvg(isGroup) {
    if (typeof window.WA_DEFAULT_AVATAR_SVG === 'function') return window.WA_DEFAULT_AVATAR_SVG(isGroup);
    return isGroup ? icon('UsersRound') : OPENWA_DEF_USER_SVG;
  }
  function openwaAvatar(c) {
    const isGroup = openwaIsGroup(c);
    const grpGlyph = isGroup
      ? `<span class="wa-group-avatar-glyph" aria-hidden="true">${openwaDefaultAvatarSvg(true)}</span>`
      : `<span class="wa-default-avatar-glyph" aria-hidden="true">${openwaDefaultAvatarSvg(false)}</span>`;
    const digits = fidPhoneDigits(c.phone || '');
    if (!c.account || !account(c.account)?.linked || (!c.waChat && digits.length < 7)) return grpGlyph;
    const chatParam = encodeURIComponent(c.waChat || digits + '@c.us');
    const cachedOnly = account(c.account)?.state !== 'online' ? '&amp;cached=1' : '';
    return grpGlyph + `<img class="openwa-avatar" src="/api/wa/avatar?account=${encodeURIComponent(c.account)}&amp;chat=${chatParam}${cachedOnly}" alt="" loading="lazy">`;
  }
  function openwaSelfAvatar(c, classes = 'small') {
    const owner = c?.account ? c : customer(c?.customerId);
    const a = account(owner?.account || c?.accountId);
    const digits = fidPhoneDigits(a?.number || a?.phone || '');
    const base = me() || { name: a?.name || '你', color: 'jade' };
    const rawName = base.name || a?.name || '你';
    const clean = openwaCleanMode();
    return avatar({
      name: clean ? openwaCleanName(rawName, '', digits ? '+' + digits : '', 'U') : rawName,
      ...(clean ? { initials: ' ' } : {}),
      color: a?.color || base.color || 'jade',
      account: a?.id || '',
      phone: digits.length >= 7 ? '+' + digits : '',
      waChat: digits.length >= 7 ? digits + '@c.us' : '',
    }, classes);
  }
  function openwaMessageAvatarHTML(c, m) {
    const clean = openwaCleanMode();
    if (m?.side === 'out') return openwaSelfAvatar(c, 'msg-avatar');
    if (openwaIsGroup(c)) {
      const sender = openwaSenderLabel(m);
      if (sender) {
        const tones = ['jade', 'blue', 'purple', 'peach', 'gold', 'slate'];
        const memberChat = openwaSenderChatId(m);
        const acctId = c?.account || '';
        return avatar({
          name: sender,
          ...(clean ? { initials: ' ' } : {}),
          color: tones[openwaSenderToneIndex(m)] || 'jade',
          ...(acctId && memberChat ? { account: acctId, waChat: memberChat } : {}),
        }, 'msg-avatar');
      }
    }
    const peer = c?.account ? c : (customer(c?.customerId) || { name: c?.customerName || '客', phone: c?.customerPhone || '', account: c?.accountId || '', waChat: c?.waChat || '', color: 'blue' });
    return avatar(clean ? { ...peer, initials: ' ', name: openwaCleanName(peer.name, peer.waName, peer.phone, 'C') } : peer, 'msg-avatar');
  }
  document.addEventListener('error', event => {
    if (event.target.classList?.contains('openwa-avatar')) event.target.remove();
  }, true);
  // Drawing a conversation again must not stop a voice note or a video that is playing: its element takes the
  // place of its redrawn twin. Every full redraw goes through here; so does the AI module's own redraw.
  function openwaKeepPlaying(draw) {
    const playing = [...document.querySelectorAll('#messages audio, #messages video')].filter(media => !media.paused && !media.ended);
    draw();
    for (const media of playing) {
      const twin = [...document.querySelectorAll('#messages ' + media.tagName.toLowerCase())].find(x => x.getAttribute('src') === media.getAttribute('src'));
      if (twin) twin.replaceWith(media);
    }
  }
  // Drawing the page again must not move the list of conversations either: choosing a conversation far down the
  // list draws the page again, and the list used to jump back to its top. Where the list stands is noted whenever
  // it is scrolled and given back after every redraw, for as long as the list shows the same choice of
  // conversations — also when the list was out of sight in between, as it is on a narrow screen while a
  // conversation is open. Another number, filter or search shows its list from the top.
  const openwaListKey = () => [ui.account, ui.conversationFilter, ui.query].join('\n');
  const openwaListPlace = { key: openwaListKey(), top: 0 };
  document.addEventListener('scroll', event => {
    if (event.target.id === 'conversation-list') Object.assign(openwaListPlace, { key: openwaListKey(), top: event.target.scrollTop });
  }, true);
  function openwaHandleSearchInput(input, event) {
    ui.query = input.value;
    const clearBtn = document.getElementById('wa-search-clear-btn');
    if (clearBtn) clearBtn.hidden = !ui.query;
    if (event?.isComposing) return;
    const list = $('#conversation-list');
    if (!list) return;
    const scopedArchived = myCustomers().filter(ch => (ui.account === 'all' || ch.account === ui.account) && Boolean(ch.archived));
    const archivedStrip = ui.query.trim()
      ? ''
      : (ui.conversationFilter === 'archived'
        ? `<button type="button" class="wa-archived-bar is-active" data-action="conversationFilter" data-id="all">${icon('ArrowLeft')}<span>返回全部对话</span><b>${scopedArchived.length}</b></button>`
        : (scopedArchived.length ? `<button type="button" class="wa-archived-bar" data-action="conversationFilter" data-id="archived">${icon('Archive')}<span>已归档</span><b>${scopedArchived.length}</b></button>` : ''));
    list.innerHTML = archivedStrip + conversationRows();
    paintIcons(list);
    list.scrollTop = 0;
    Object.assign(openwaListPlace, { key: openwaListKey(), top: 0 });
  }
  document.addEventListener('compositionend', event => {
    if (event.target?.id === 'conversation-search') openwaHandleSearchInput(event.target, null);
  });
  document.addEventListener('input', event => {
    const list = $('#conversation-list');
    if (event.target.id !== 'conversation-search' || !list) return;
    list.scrollTop = 0;
    Object.assign(openwaListPlace, { key: openwaListKey(), top: 0 });
  });
  const openwaDraw = render;
  render = function() {
    openwaKeepPlaying(openwaDraw);
    // Once the draw has put the conversation where it belongs: is its end in view?
    requestAnimationFrame(openwaNoteEnd);
    const list = $('#conversation-list');
    if (!list) return;
    if (openwaListPlace.key === openwaListKey() && openwaListPlace.top) window.__waIgnoreMenuScrollUntil = Date.now() + 180;
    if (openwaListPlace.key !== openwaListKey()) Object.assign(openwaListPlace, { key: openwaListKey(), top: 0 });
    else if (openwaListPlace.top) list.scrollTop = openwaListPlace.top;
  };
  // A picture or a video takes its height only once it has loaded, and a line above the message box takes room
  // from the conversation. A conversation that showed its end goes on showing it then: what was just sent, or has
  // just arrived, is not left below the edge. Whether the end is in view is noted, with where the conversation
  // stood, after every draw and whenever the page itself moves the conversation.
  let openwaAtEnd = true, openwaEndTop = 0;
  function openwaNoteEnd() {
    const box = $('#messages');
    if (!box) return;
    openwaAtEnd = box.scrollHeight - box.clientHeight - box.scrollTop <= 40;
    openwaEndTop = box.scrollTop;
  }
  function openwaShowEnd() {
    const box = $('#messages');
    if (!box) return;
    window.__waIgnoreMenuScrollUntil = Date.now() + 180;
    box.scrollTop = box.scrollHeight;
    openwaNoteEnd();
  }
  // Scrolling by hand changes the note. What the page did itself was noted when it happened: its scroll event
  // comes later, when a picture may have taken its height, and must not look like someone scrolling away.
  document.addEventListener('scroll', event => {
    if (event.target.id === 'messages' && event.target.scrollTop !== openwaEndTop) openwaNoteEnd();
  }, true);
  for (const type of ['load', 'loadedmetadata']) {
    document.addEventListener(type, event => {
      const box = event.target.closest?.('.openwa-media') && $('#messages');
      if (box && box.contains(event.target) && openwaAtEnd) openwaShowEnd();
    }, true);
  }
  // The text font (plan 081) comes after the first drawing, and its letters take other room than the ones drawn
  // before it: a conversation that showed its end goes on showing it once a weight of the font is there.
  document.fonts?.forEach(face => {
    if (face.family.replace(/"/g, '') === 'HarmonyOS Sans SC') face.loaded.then(() => { if (openwaAtEnd) openwaShowEnd(); }, () => {});
  });

  function openwaCanResend(m) {
    if (!m || m.side !== 'out' || m.file || (m.type && m.type !== 'text')) return false;
    if (m.status === 'unknown') return Boolean(m.request);
    return m.status === 'failed' && Boolean(m.text);
  }

  // The mark after the time of a message the employee sent.
  function openwaMessageMark(m) {
    if (typeof openwaCleanMode === 'function' && openwaCleanMode()) {
      if (m.status === 'sending') return icon('Clock3');
      if (m.status === 'failed') return `<span class="openwa-mark warn">${icon('TriangleAlert')}${m.error === 'quoted-message-unavailable' ? 'Quote too old' : 'Not sent'}</span>`;
      if (m.status === 'unknown') return `<span class="openwa-mark warn">${icon('ClockAlert')}Pending</span>`;
      if (m.status === 'read' || m.status === 'played') return `<span class="openwa-mark read">${icon('CheckCheck')}</span>`;
      return icon(m.status === 'delivered' ? 'CheckCheck' : 'Check');
    }
    if (m.status === 'sending') return icon('Clock3') + '<span>发送中</span>';
    if (m.status === 'failed' && m.error === 'quoted-message-unavailable') return `<span class="openwa-mark warn" title="被引用的早期消息已超出 WhatsApp 缓存窗口（约最近 100 条），无法带引用发出">${icon('TriangleAlert')}引用已过窗</span>` + (openwaCanResend(m) ? `<button type="button" class="link" data-action="openwaResendNoQuote" ${fidActionID(m.id)}>取消引用重发</button>` : '');
    if (m.status === 'failed') return `<span class="openwa-mark warn">${icon('TriangleAlert')}未发送</span>` + (openwaCanResend(m) ? `<button type="button" class="link" data-action="openwaResend" ${fidActionID(m.id)}>重试</button>` : '');
    if (m.status === 'unknown') return `<span class="openwa-mark warn">${icon('ClockAlert')}结果待确认</span>` + (openwaCanResend(m) ? `<button type="button" class="link" data-action="openwaResend" ${fidActionID(m.id)}>重试</button>` : '');
    if (m.status === 'read' || m.status === 'played') return `<span class="openwa-mark read">${icon('CheckCheck')}已读</span>`;
    return icon(m.status === 'delivered' ? 'CheckCheck' : 'Check');
  }

  // The page's three states of a number: online, reconnect (it was linked and is not connected now), pending.
  function openwaSetState(a, link) {
    const before = a.state + '|' + a.linkState + '|' + a.number;
    if (link.state === 'online') {
      Object.assign(a, { state: 'online', linked: true, lastSync: '刚刚' });
      if (link.phone) a.number = '+' + link.phone;
    } else if (a.linked || a.state === 'reconnect') {
      Object.assign(a, { state: 'reconnect', linked: true, lastSync: a.state === 'reconnect' ? a.lastSync : '已断开' });
    } else {
      a.state = 'pending';
    }
    a.linkState = link.state;
    return before !== a.state + '|' + a.linkState + '|' + a.number;
  }

  // 号码管理 is a page of its own (plan 090): the menu leads to it, and the chat page has no switch any more.
  function openwaNumbersTop() {
    const quotaChip = openwaSlotsMeta.loaded
      ? `<span class="openwa-quota-chip${openwaSlotsMeta.usedSlots >= openwaSlotsMeta.maxSlots ? ' is-full' : ''}" title="每个 WhatsApp 号码运行在独立的 OpenWA 容器中以降低风控关联">${icon('Server')}独立容器槽位：<strong>${openwaSlotsMeta.usedSlots} / ${openwaSlotsMeta.maxSlots}</strong></span>`
      : '';
    return `<div class="fid-wa-top">${fidButton('扫码绑定','openwaBind','QrCode','gradient')}${quotaChip}${fidButton('刷新状态','openwaRefreshSlotsBtn','RefreshCw','slim')}</div>`;
  }

  function openwaProxyBadgeHTML(proxy) {
    if (!proxy || !proxy.enabled) return '<span class="openwa-egress-chip is-muted">机房直连</span>';
    if (proxy.forceDirect) return '<span class="openwa-egress-chip is-warn">临时直连</span>';
    if (proxy.activeMode === 'fallback_direct') return '<span class="openwa-egress-chip is-danger" title="住宅代理故障已自动退回机房 IP 保活">已退回机房</span>';
    return '<span class="openwa-egress-chip is-ok">静态住宅代理</span>';
  }

  function openwaSlotCellHTML(a) {
    const meta = openwaSlotsMeta.accountsById.get(a.id) || null;
    if (!meta) return '<span class="openwa-egress-chip is-muted">未分配槽位</span>';
    const slotLabel = `容器 #${meta.slotNum || (meta.slot === '1' ? 1 : 2)}`;
    const sharedTag = meta.sharedSlot
      ? '<span class="openwa-slot-pill is-warn" title="历史共容容器：建议空闲时段迁移至独立新容器以降低风控关联">共容 · 建议迁出</span>'
      : '';
    return `<div class="openwa-slot-cell"><span class="openwa-slot-pill">${esc(slotLabel)}</span>${sharedTag}${openwaProxyBadgeHTML(meta.proxy)}</div>`;
  }

  function openwaIdleSlotsHTML() {
    if (!openwaSlotsMeta.loaded) return '';
    const idleExtras = (openwaSlotsMeta.slots || []).filter(s => !s.primary && !s.occupied);
    if (!idleExtras.length) return '';
    const items = idleExtras.map(s => {
      const busy = ['starting', 'stopping', 'removing'].includes(s.state);
      const ready = s.state === 'ready' && s.envReady;
      const stTxt = s.state === 'starting' ? '正在初始化…' : s.state === 'failed' ? '启动异常' : ready ? '空闲可用' : (s.state || '待就绪');
      const tone = ready ? 'is-ok' : (s.state === 'failed' ? 'is-danger' : 'is-warn');
      return `<div class="openwa-idle-slot-card">
        <div class="openwa-idle-slot-info">
          <span class="openwa-slot-pill">独立容器 #${s.slotNum}</span>
          <span class="openwa-egress-chip ${tone}">${esc(stTxt)}</span>
          ${openwaProxyBadgeHTML(s.proxy)}
        </div>
        <div class="openwa-idle-slot-ops">
          ${ready ? fidButton('在此槽位扫码', 'openwaBindSlot', 'QrCode', 'tint slim', fidActionID(s.slot)) : ''}
          ${s.removable && !busy ? fidButton('释放闲置容器', 'openwaReleaseSlotAsk', 'Trash2', 'slim', fidActionID(s.slot)) : ''}
        </div>
      </div>`;
    }).join('');
    return `<div class="openwa-idle-slots" data-openwa-idle-slots>
      <div class="openwa-idle-slots-head"><strong>闲置独立容器槽位</strong><span>可直接扫码绑定新号，或释放以回收服务器内存</span></div>
      <div class="openwa-idle-slots-list">${items}</div>
    </div>`;
  }

  function renderOpenwaNumbers() {
    if (!openwaSlotsMeta.loaded && openwaServer?.configured) {
      openwaLoadSlotsMeta({ renderAfter: true }).catch(() => {});
    }
    const list = myAccounts();
    const chatCounts = new Map();
    for (const c of myCustomers()) chatCounts.set(c.account, (chatCounts.get(c.account) || 0) + 1);
    const rows = list.map(a => {
      const count = chatCounts.get(a.id) || 0;
      const slotMeta = openwaSlotsMeta.accountsById.get(a.id) || null;
      const migrateBtn = count > 0 ? fidButton('迁移至新号','openwaMigrate','ArrowRightLeft','slim',fidActionID(a.id)) : '';
      const isolateBtn = slotMeta?.sharedSlot && a.state !== 'pending'
        ? fidButton('迁至独立容器','openwaMigrateSlotAsk','Server','tint slim',fidActionID(a.id))
        : '';
      const actions = a.state === 'pending'
        ? fidButton('扫码绑定','openwaBind','QrCode','tint',fidActionID(a.id)) + migrateBtn
        : fidButton('进入聊天','openwaOpenChat','MessageCircle',a.state==='online'?'tint':'',fidActionID(a.id)) +
          (a.state==='online' ? '' : fidButton('重新连接','connect','RefreshCw','tint',fidActionID(a.id))) +
          isolateBtn +
          migrateBtn +
          fidButton('解除绑定','openwaUnlinkAsk','','slim',fidActionID(a.id));
      const personaCell = typeof aiAccountPersonaSelectHtml === 'function' ? aiAccountPersonaSelectHtml(a.id, false) : '—';
      return `<tr>
        <td><strong>${esc(a.name)}</strong><span class="openwa-row-meta">${esc(a.number)}</span></td>
        <td><span class="state-text ${a.state==='reconnect'?'warn':''}"><span class="state-dot ${a.state==='reconnect'?'warning':a.state==='pending'?'offline':''}"></span>${openwaState(a)}</span></td>
        <td>${openwaSlotCellHTML(a)}</td>
        <td>${esc(member(a.owner)?.name||'未分配')}</td>
        <td>${personaCell}</td>
        <td>${chatCounts.get(a.id)||0}</td>
        <td>${esc(a.lastSync||'—')}</td>
        <td><div class="openwa-row-actions">${actions}</div></td>
      </tr>`;
    }).join('');
    const notice = !openwaServer ? '' : !openwaServer.configured ? '<span class="tag slate">服务器尚未接入 WhatsApp 连接</span>'
      : !openwaServer.reachable ? '<span class="tag slate">连接服务暂时不可用</span>' : '';
    const cards = list.length ? `<div class="mob-card-list mob-number-cards">${list.map(a => {
      const count = chatCounts.get(a.id) || 0;
      const slotMeta = openwaSlotsMeta.accountsById.get(a.id) || null;
      const migrateBtn = count > 0 ? fidButton('迁移','openwaMigrate','ArrowRightLeft','slim',fidActionID(a.id)) : '';
      const isolateBtn = slotMeta?.sharedSlot && a.state !== 'pending'
        ? fidButton('迁独立容器','openwaMigrateSlotAsk','Server','tint slim',fidActionID(a.id))
        : '';
      const actions = a.state === 'pending'
        ? fidButton('扫码绑定','openwaBind','QrCode','blue slim',fidActionID(a.id)) + migrateBtn
        : fidButton('进入聊天','openwaOpenChat','MessageCircle',a.state==='online'?'blue slim':'slim',fidActionID(a.id)) +
          (a.state==='online' ? '' : fidButton('重连','connect','RefreshCw','tint slim',fidActionID(a.id))) +
          isolateBtn +
          migrateBtn +
          fidButton('解绑','openwaUnlinkAsk','','slim danger',fidActionID(a.id));
      return `<article class="mob-card">
        <div class="mob-card-top">
          <div class="mob-card-title-wrap"><strong>${esc(a.name)}</strong><small>${esc(a.number || '未绑定号码')}</small></div>
          <span class="state-text ${a.state==='reconnect'?'warn':''}"><span class="state-dot ${a.state==='reconnect'?'warning':a.state==='pending'?'offline':''}"></span>${openwaState(a)}</span>
        </div>
        <div class="mob-card-meta">${openwaSlotCellHTML(a)}</div>
        <div class="mob-card-meta"><span>会话 ${count}</span><span>·</span><span>活跃 ${esc(a.lastSync||'—')}</span></div>
        ${typeof aiAccountPersonaSelectHtml === 'function' ? `<div class="mob-card-persona"><small>默认人设</small>${aiAccountPersonaSelectHtml(a.id, true)}</div>` : ''}
        <div class="mob-card-actions">${actions}</div>
      </article>`;
    }).join('')}</div>` : `<div class="mob-card-list mob-number-cards"><div class="mob-card-empty">${icon('Smartphone')}<p>还没有号码，点击「扫码绑定」开始。</p></div></div>`;
    return `<section class="fid-page fid-wa fid-wa-numbers">
      ${openwaNumbersTop()}
      <div class="fid-table-card openwa-panel">
        <div class="openwa-panel-head">${fidHead('号码管理','一机一号独立 OpenWA 容器隔离；支持配额内自动创建独立容器、独立静态住宅 IP 出口与按号设置默认 AI 人设。')}<div class="openwa-head-tools">${typeof aiSubsitePersonaSelectHtml === 'function' ? aiSubsitePersonaSelectHtml() : ''}${notice}</div></div>
        ${cards}
        ${fidTable('fid-numbers-table',['WhatsApp 号码','连接状态','独立容器 / 出口','负责人','默认 AI 人设','会话','最近活跃','操作'],rows,'还没有号码，点击「扫码绑定」开始。',true,'Smartphone')}
        ${openwaIdleSlotsHTML()}
      </div>
    </section>`;
  }

  function openwaDialogContent(title, body, footer, focus) {
    if (!openwaDialog.open || !$('#openwa-dialog-body')) {
      fidDialog(title, body, footer);
      openwaDialog.classList.add('openwa-pair-dialog');
    } else {
      openwaDialog.setAttribute('aria-label', title);
      $('#dialog .modal-head h2').textContent = title;
      $('#openwa-dialog-body').outerHTML = body;
      $('#dialog .modal-footer').innerHTML = footer;
      paintIcons(openwaDialog);
    }
    $('#dialog '+focus)?.focus();
  }

  function openwaShowPairing() {
    const pair = openwaPairing;
    const title = pair.mode === 'migrate-slot' ? '迁移至独立 OpenWA 容器'
      : pair.mode === 'bind' ? '扫码绑定 WhatsApp Business' : '重新连接';
    const description = pair.label ? `<p>${esc(pair.label)}</p>` : '';
    const slotTag = pair.targetSlot ? `<p class="openwa-pair-slot-note">目标容器：<strong>独立容器 #${esc(pair.targetSlot === '1' ? '1' : String(pair.targetSlot).replace(/^s/i, ''))}</strong>（一机一号隔离）</p>` : '';
    const status = pair.phase === 'scan' && pair.qr
      ? `<div class="openwa-qr" role="img" aria-label="WhatsApp 关联设备二维码"><img alt="" width="264" height="264" src="${esc(pair.qr)}"></div><div class="openwa-pair-state"><span class="state-dot warning"></span>等待扫码</div>`
      : pair.phase === 'error'
        ? `<div class="openwa-pair-state openwa-pair-error" role="alert" tabindex="-1"><span class="state-dot offline"></span><strong>${esc(pair.error)}</strong></div>`
        : pair.phase === 'provisioning'
          ? `<div class="openwa-pair-state" role="status" tabindex="-1">${icon('LoaderCircle')}<strong>${esc(pair.provisionMsg || '正在为新号码启动独立 OpenWA 容器，约需 15–30 秒…')}</strong></div>`
          : `<div class="openwa-pair-state" role="status" tabindex="-1">${icon('LoaderCircle')}<strong>${pair.phase === 'verifying' ? '已扫码，正在验证…' : pair.mode === 'bind' || pair.mode === 'migrate-slot' ? '正在准备二维码…' : '正在恢复连接…'}</strong></div>`;
    openwaDialogContent(title, `<div id="openwa-dialog-body" class="modal-body openwa-pair-body">
      <div class="openwa-pair-copy"><strong>在手机上打开 WhatsApp Business</strong><p>选择「关联设备」→「关联新设备」，扫描二维码。</p>${description}${slotTag}</div>
      ${status}
      <p class="openwa-pair-hint">${pair.mode === 'migrate-slot' ? '迁移过程完整保留全部历史聊天记录、客户档案与标签，仅需当前号码重新扫码 1 次。' : '二维码会自动更换；扫码没有成功时，请等新的二维码出现后再扫。绑定后，这个号码的新消息会显示在在线聊天里。'}</p>
    </div>`, fidButton('取消','close')+(pair.phase === 'error' ? fidButton(pair.expired ? '刷新二维码' : '重试','openwaRetry','RefreshCw','blue') : ''),
      pair.phase === 'error' ? '[data-action="openwaRetry"]' : '.openwa-pair-state');
  }

  // One answer of the server about the number that is being linked.
  function openwaPairStep(pair, link) {
    if (link.state === 'online') return openwaFinish(pair, link);
    const phase = link.state === 'scan' ? 'scan' : link.state === 'verifying' ? 'verifying' : link.state === 'starting' ? 'starting' : 'error';
    const error = phase !== 'error' ? '' : link.state === 'attention' ? (link.error || '需要先在手机上完成 WhatsApp 的验证，然后重试。') : '二维码已失效或连接中断，请重试。';
    const qr = phase === 'scan' ? link.qr || '' : '';
    if (phase === 'scan' && !pair.scanSince) pair.scanSince = Date.now();
    if (phase === pair.phase && qr === pair.qr && error === pair.error) return;
    if (qr !== pair.qr) pair.qrAt = Date.now();
    Object.assign(pair, { phase, qr, error });
    openwaShowPairing();
  }

  async function openwaEnsureFreeSlot(pair) {
    const meta = await openwaLoadSlotsMeta({ renderAfter: false });
    if (openwaPairing !== pair) return null;
    if (pair.targetSlot) {
      const matched = (meta.slots || []).find(s => s.slot === pair.targetSlot);
      if (matched && matched.state === 'ready' && matched.envReady && !matched.occupied) return matched.slot;
    }
    const existingEmpty = (meta.slots || []).find(s => s.state === 'ready' && s.envReady && !s.occupied);
    if (existingEmpty) {
      pair.targetSlot = existingEmpty.slot;
      return existingEmpty.slot;
    }
    // Check if an extra slot is already booting from an earlier request
    let booting = (meta.slots || []).find(s => !s.occupied && s.state === 'starting');
    if (!booting) {
      if (!meta.provisioned) {
        if (!meta.isolateSlots) return '';
        Object.assign(pair, { phase: 'error', qr: '', error: '当前所有容器槽位均已占用，请联系管理员扩容。' });
        openwaShowPairing();
        return null;
      }
      if (meta.usedSlots >= meta.maxSlots) {
        Object.assign(pair, { phase: 'error', qr: '', error: `独立容器槽位已达上限（${meta.usedSlots} / ${meta.maxSlots}），请联系主管扩容或先释放闲置容器。` });
        openwaShowPairing();
        return null;
      }
      Object.assign(pair, { phase: 'provisioning', qr: '', error: '', provisionMsg: '正在创建独立 OpenWA 容器，约需 15–30 秒…' });
      openwaShowPairing();
      const created = await openwaAuthSlotsCall('POST', '', {});
      if (openwaPairing !== pair) return null;
      if (created.status !== 202 && created.status !== 200) {
        Object.assign(pair, { phase: 'error', qr: '', error: openwaProblem(created) });
        openwaShowPairing();
        return null;
      }
      booting = { slot: created.body.slot, slotNum: Number(String(created.body.slot || '').replace(/^s/i, '')) || 2 };
    }
    const targetSlot = booting.slot;
    const slotNum = booting.slotNum || Number(String(targetSlot).replace(/^s/i, '')) || 2;
    pair.targetSlot = targetSlot;
    Object.assign(pair, { phase: 'provisioning', qr: '', error: '', provisionMsg: `正在启动独立容器 #${slotNum}，请稍候…` });
    openwaShowPairing();
    const deadline = Date.now() + 95000;
    while (Date.now() < deadline) {
      await openwaWait(2000);
      if (openwaPairing !== pair) return null;
      const next = await openwaLoadSlotsMeta({ renderAfter: false });
      const found = (next.slots || []).find(s => s.slot === targetSlot);
      if (found && found.state === 'ready' && found.envReady) {
        pair.startedAt = Date.now();
        Object.assign(pair, { phase: 'starting', provisionMsg: '' });
        openwaShowPairing();
        return targetSlot;
      }
      if (found && found.state === 'failed') {
        Object.assign(pair, { phase: 'error', qr: '', error: '独立容器启动失败，请重试或联系运维排查。' });
        openwaShowPairing();
        return null;
      }
    }
    Object.assign(pair, { phase: 'error', qr: '', error: '独立容器启动超时，请点击「重试」检查状态。' });
    openwaShowPairing();
    return null;
  }

  async function openwaRequestLink(pair) {
    if (pair.mode === 'migrate-slot') {
      const targetSlot = await openwaEnsureFreeSlot(pair);
      if (openwaPairing !== pair || !targetSlot) return;
      const answer = await openwaCall('POST', 'migrate-slot', { account: pair.accountId, targetSlot });
      if (openwaPairing !== pair) return openwaAbandon(pair);
      if (answer.status === 200) {
        pair.migratedDone = true;
        openwaLoadSlotsMeta({ renderAfter: true }).catch(() => {});
        openwaPairStep(pair, answer.body);
      } else {
        Object.assign(pair, { phase: 'error', qr: '', error: openwaProblem(answer) });
        openwaShowPairing();
      }
      if (openwaPairing === pair && pair.phase !== 'error') openwaNextPoll(pair);
      return;
    }
    let slotToUse = pair.targetSlot || '';
    const isNewAccount = pair.mode === 'bind' && !openwaSlotsMeta.accountsById.has(pair.accountId);
    if (isNewAccount && !pair.expired) {
      const readySlot = await openwaEnsureFreeSlot(pair);
      if (openwaPairing !== pair) return;
      if (readySlot === null) return;
      slotToUse = readySlot;
    }
    const payload = {
      account: pair.accountId,
      ...(pair.expired ? { fresh: true } : {}),
      ...(slotToUse ? { slot: slotToUse } : {}),
    };
    const answer = await openwaCall('POST', 'link', payload);
    if (openwaPairing !== pair) return openwaAbandon(pair);
    if (answer.status === 200) pair.expired = false;
    if (answer.status === 200) {
      openwaLoadSlotsMeta({ renderAfter: false }).catch(() => {});
      openwaPairStep(pair, answer.body);
    } else {
      Object.assign(pair, { phase: 'error', qr: '', error: openwaProblem(answer) });
      openwaShowPairing();
    }
    if (openwaPairing === pair && pair.phase !== 'error') openwaNextPoll(pair);
  }

  function openwaNextPoll(pair) {
    clearTimeout(pair.timer);
    const delay = pair.pollErrors ? Math.min(30000, OPENWA_BUSY_POLL_MS * 2 ** pair.pollErrors)
      : (pair.phase === 'scan' ? OPENWA_SCAN_POLL_MS : OPENWA_BUSY_POLL_MS);
    pair.timer = setTimeout(() => openwaPoll(pair), delay);
  }

  async function openwaPoll(pair) {
    if (openwaPairing !== pair || pair.polling) return;
    pair.polling = true;
    try {
      const answer = await openwaCall('GET', 'link?account=' + encodeURIComponent(pair.accountId));
      if (openwaPairing !== pair) return;
      if (answer.status === 200) {
        pair.pollErrors = 0;
        openwaPairStep(pair, answer.body);
      } else if (answer.status === 404) {
        pair.pollErrors = 0;
        openwaPairStep(pair, { state: 'missing' });
      } else {
        pair.pollErrors = (pair.pollErrors || 0) + 1;
        if (pair.pollErrors >= OPENWA_PAIR_ERROR_MAX || Date.now() - (pair.startedAt || 0) > OPENWA_SCAN_LIMIT_MS) {
          Object.assign(pair, { phase: 'error', qr: '', error: openwaProblem(answer) });
          return openwaShowPairing();
        }
      }
      if (openwaPairing !== pair) return;
      const qrStale = pair.qr && pair.qrAt && Date.now() - pair.qrAt > openwaQrLife;
      const scanTimedOut = pair.scanSince && Date.now() - pair.scanSince > OPENWA_SCAN_LIMIT_MS;
      if (pair.phase === 'scan' && (qrStale || scanTimedOut)) {
        // The code is no longer renewed, or three minutes have passed: stop polling and stop the OpenWA scan session
        // so it does not keep requesting QR codes from WhatsApp in the background.
        Object.assign(pair, { phase: 'error', qr: '', error: '二维码已过期，请点击「刷新二维码」获取新的二维码。', expired: true });
        openwaStopScan(pair.accountId);
        return openwaShowPairing();
      }
      if ((pair.phase === 'starting' || pair.phase === 'verifying') && Date.now() - (pair.startedAt || 0) > OPENWA_SCAN_LIMIT_MS) {
        Object.assign(pair, { phase: 'error', qr: '', error: '二维码等待超时，请点击「刷新二维码」重试。', expired: true });
        openwaStopScan(pair.accountId);
        return openwaShowPairing();
      }
      if (pair.phase !== 'error') openwaNextPoll(pair);
    } finally {
      pair.polling = false;
    }
  }

  function openwaBeginPairing(mode, a, { targetSlot = '' } = {}) {
    if (openwaServer && !openwaServer.configured) return toast('服务器尚未接入 WhatsApp 连接，请联系管理员。');
    if (openwaPairing) openwaAbandon(openwaPairing);
    const pair = openwaPairing = { mode, accountId: a?.id || nextId('a'), targetSlot: targetSlot || '', label: a ? a.name + (fidPhoneDigits(a.number).length >= 7 ? ' · ' + a.number : '') : '', phase: 'starting', provisionMsg: '', qr: '', error: '', held: [], startedAt: Date.now(), scanSince: 0, qrAt: 0, pollErrors: 0, polling: false };
    openwaShowPairing();
    openwaRequestLink(pair);
  }

  // The dialog was closed before the number came online. A number that was never linked leaves nothing behind;
  // an existing number stops waiting for a scan so OpenWA does not keep refreshing QR codes.
  function openwaAbandon(pair) {
    clearTimeout(pair.timer);
    if (pair.done) return;
    if (!account(pair.accountId)?.linked) openwaCall('POST', 'unlink', { account: pair.accountId });
    else openwaStopScan(pair.accountId);
  }

  function openwaFinish(pair, link) {
    pair.done = true;
    clearTimeout(pair.timer);
    openwaPairing = null;
    let a = account(pair.accountId);
    if (!a) {
      a = { id: pair.accountId, name: link.name || 'WhatsApp · ' + String(link.phone || '').slice(-4), owner: ui.persona, number: '', country: '', note: '',
        color: ['jade','blue','peach','purple','gold'][data.accounts.length % 5], createdAt: fidDay() };
      data.accounts.push(a);
    }
    openwaSetState(a, link);
    // What the feed brought for this number before it was recorded here.
    for (const e of pair.held) openwaApply(e);
    persist();
    openwaLoadSlotsMeta({ renderAfter: true }).catch(() => {});
    render();
    const bind = pair.mode === 'bind';
    const migrated = pair.mode === 'migrate-slot';
    const action = (bind || migrated) ? 'openwaOpenChat' : 'openwaReturnToChat';
    const inChat = ui.view === 'inbox';
    const label = !bind && !migrated && inChat && fid.chatOpen ? '返回当前会话' : '进入在线聊天';
    openwaDialogContent(migrated ? '已迁移至独立容器' : bind ? '绑定成功' : '连接已恢复', `<div id="openwa-dialog-body" class="modal-body openwa-pair-body">
      <div class="openwa-success-mark">${icon('Check')}</div>
      <div class="openwa-pair-copy"><strong>${esc(a.name)}</strong><p>${esc(a.number)} · 在线</p></div>
      <p class="openwa-pair-hint">${migrated ? '该号码已独立运行在专属 OpenWA 容器中，全部历史聊天记录完整保留。' : bind ? '客户给这个号码发消息后，会话会显示在在线聊天里。' : '原有会话和草稿已保留。'}</p>
    </div>`, fidButton('完成','close')+fidButton(label,action,'ArrowRight','blue',fidActionID(a.id)),
      `[data-action="${action}"]`);
  }

  function openwaOpenChat(id) {
    const a = openwaVisibleAccount(id);
    if (!a) return;
    const direct = openwaOrder(myCustomers().filter(c => c.account === id && !openwaIsGroup(c)))[0];
    const grp = !direct ? openwaOrder(myCustomers().filter(c => c.account === id && openwaIsGroup(c)))[0] : null;
    const c = direct || grp || null;
    if (openwaDialog.open) close();
    Object.assign(ui, {account:id, customer:c?.id||null, query:'', conversationFilter:grp ? 'groups' : 'all', mobileChat:Boolean(c), profileTab:'details'});
    fid.waTab = 'chat';
    fid.chatOpen = Boolean(c);
    navigate('inbox');
    if (c) $('.chat-person h2')?.focus({preventScroll:true});
    else $('#account-filter')?.focus({preventScroll:true});
  }

  function openwaReconnect(id) {
    const a = openwaVisibleAccount(id);
    if (!a || a.state === 'online') return;
    // An intact session comes back without a scan; otherwise the server answers with a new QR code.
    openwaBeginPairing(a.state === 'pending' ? 'bind' : 'reconnect', a);
  }

  const OPENWA_OFFLINE_MS = 15000;
  const openwaConn = { downSince: 0, offline: false, timer: 0 };
  function openwaConnOk() {
    clearTimeout(openwaConn.timer);
    openwaConn.timer = 0;
    const was = openwaConn.offline || Boolean(openwaServer?.configured && !openwaServer.reachable);
    openwaConn.downSince = 0;
    openwaConn.offline = false;
    if (openwaServer?.configured) openwaServer.reachable = true;
    if (was && ui.view === 'inbox') openwaRefresh();
  }
  function openwaConnFail() {
    if (!openwaConn.downSince) openwaConn.downSince = Date.now();
    if (openwaConn.offline) return;
    const left = OPENWA_OFFLINE_MS - (Date.now() - openwaConn.downSince);
    if (left <= 0) {
      openwaConn.offline = true;
      if (ui.view === 'inbox') openwaRefresh();
    } else if (!openwaConn.timer) {
      openwaConn.timer = setTimeout(() => {
        openwaConn.timer = 0;
        if (openwaConn.downSince && !openwaConn.offline && !window.WA_SITE?.halted?.()) {
          openwaConn.offline = true;
          if (ui.view === 'inbox') openwaRefresh();
        }
      }, left);
    }
  }
  function openwaConnBannerHTML(c) {
    if (openwaConn.offline || (openwaServer?.configured && !openwaServer.reachable)) {
      return `<div class="openwa-conn-banner is-error" role="alert"><span>${icon('TriangleAlert')}与服务器的消息连接已中断，正在自动重连…</span><a class="fid-btn slim" href="/numbers" data-nav="numbers">前往号码管理</a></div>`;
    }
    if (!c) {
      const dropped = myAccounts().find(a => a.state === 'reconnect' || a.state === 'missing');
      if (dropped) return `<div class="openwa-conn-banner is-warn" role="alert"><span>${icon('TriangleAlert')}号码「${esc(dropped.name)}」已断开连接，请及时重连以免漏消息。</span><a class="fid-btn slim" href="/numbers" data-nav="numbers">去扫码重连</a></div>`;
    }
    return '';
  }

  const openwaIsMobile = () => matchMedia('(max-width:760px)').matches;
  let mobComposerTray = false, mobCrmOpen = false, mobTrayCustomer = '', mobLastWinW = innerWidth;
  function mobComposerTrayHTML(c) {
    if (!c) return '';
    const isGroup = openwaIsGroup(c);
    const langLabel = typeof aiLanguageLabel === 'function' ? aiLanguageLabel(c) : '英语';
    const guardOn = typeof aiGuardOn === 'function' ? aiGuardOn() : false;
    const tile = (label, sub, glyph, attrs, tone = '') =>
      `<button type="button" class="mob-tray-tile${tone ? ' ' + tone : ''}" ${attrs}><span class="mob-tray-ico">${icon(glyph)}</span><strong>${esc(label)}</strong>${sub ? `<small>${esc(sub)}</small>` : ''}</button>`;
    return `<div class="mob-composer-tray${mobComposerTray ? ' is-open' : ''}" id="mob-composer-tray" ${mobComposerTray ? '' : 'hidden'} aria-label="快捷工具面板">
      ${tile('图片 / 文件', '相册或附件', 'Image', 'data-action="openwaPickFile"', 'is-emerald')}
      ${tile('素材库', '公共与个人', 'Images', 'data-action="materialsPick"', 'is-blue')}
      ${tile('价格表报价', '多选算总价', 'ListOrdered', 'data-action="priceQuote"', 'is-amber')}
      ${tile('AI 助手', '指令生成回复', 'Sparkles', 'data-ai-rewrite', 'is-violet')}
      ${tile(isGroup ? '群聊语言' : '客户语言', langLabel || '默认英语', 'Languages', `data-action="mobPickLanguage" data-id="${esc(c.id)}"`, 'is-sky')}
      ${tile('发送保护', guardOn ? '已开启' : '已关闭', 'ShieldCheck', 'data-ai-guard="1"', guardOn ? 'is-emerald' : '')}
      ${isGroup ? '' : tile('客户标签', `${(c.tags || []).length} 个标签`, 'Tags', `data-action="assignTags" data-id="${esc(c.id)}"`, 'is-rose')}
      ${isGroup ? '' : tile('安排跟进', '提醒与闭环', 'CalendarPlus', `data-action="followup" data-id="${esc(c.id)}"`, 'is-indigo')}
    </div>`;
  }

  const openwaBaseChat = chatHTML;
  chatHTML = function(c) {
    if (mobTrayCustomer !== c.id) {
      mobTrayCustomer = c.id;
      mobComposerTray = false;
      mobCrmOpen = false;
    }
    if (openwaMsgSelect.active && openwaMsgSelect.customerId !== c.id) {
      openwaMsgSelect.active = false;
      openwaMsgSelect.customerId = '';
      openwaMsgSelect.ids.clear();
    }
    const a = account(c.account);
    const isGroup = openwaIsGroup(c);
    let chat = openwaBaseChat(c);
    if (!a) return chat;
    const cleanMode = openwaCleanMode();
    const displayName = cleanMode ? openwaCleanName(c.name, c.waName, isGroup ? '' : c.phone, isGroup ? 'WhatsApp Group' : 'Contact') : c.name;
    const showPhonePill = !isGroup && Boolean(c.phone && String(displayName || '').trim() !== String(c.phone || '').trim());
    const nameTitle = isGroup
      ? 'WhatsApp 群聊（点击修改本地显示名）'
      : c.waName && c.waName !== c.name
        ? `原 WhatsApp 名称：${c.waName}（点击修改备注名）`
        : '点击修改客户备注名';
    const groupPill = isGroup ? `<span class="wa-group-badge">${cleanMode ? 'Group' : '群聊'}</span>` : '';
    const nameRowHTML = `<div class="chat-name-row" data-chat-name-row="${esc(c.id)}"><h2 tabindex="-1" class="chat-name-text" data-wa-edit-name="${esc(c.id)}" title="${esc(nameTitle)}">${esc(displayName)}</h2>${groupPill}${showPhonePill ? `<span class="chat-name-phone">${esc(c.phone)}</span>` : ''}<button type="button" class="chat-name-edit-btn" data-wa-edit-name="${esc(c.id)}" aria-label="${isGroup ? '修改群聊备注名' : '修改客户备注名'}" title="${isGroup ? '点击修改群聊备注名' : '点击修改客户备注名'}">${icon('Pencil')}</button></div>`;
    if (cleanMode) {
      const rawInit = esc(c.initials || c.initial || initial(c.name));
      if (rawInit && OPENWA_HAN_RE.test(rawInit)) {
        chat = chat.replace(`>${rawInit}<span class="wa-`, '><span class="wa-');
      }
    }
    chat = chat.replace('<div class="chat-person"><h2>' + esc(c.name) + '</h2>', () => '<div class="chat-person">' + nameRowHTML);
    // Beside a conversation, "online" reads as if the customer were online — which WhatsApp does not tell this
    // number. So the state of the employee's number is said here only when it is not connected.
    const state = a.state === 'online' ? '' : `<span class="state-text ${a.state==='reconnect'?'warn':''}" role="status"><span class="state-dot ${a.state==='reconnect'?'warning':'offline'}"></span>${openwaState(a)}</span>`;
    // The number, its state, and where the customer came from go into the line under the customer's name (plan
    // 090), so that no rows of their own stand above the messages.
    const source = isGroup
      ? `<span class="separator"></span><span class="wa-sub-group">${cleanMode ? 'WhatsApp Group' : 'WhatsApp 群聊 · 收发与翻译'}</span>`
      : `<span class="separator"></span><span>${esc(c.source || '未知来源')}${c.campaign ? ' · ' + esc(c.campaign) : ''}</span>`;
    // Inline co-following colleagues pill right next to chat subtitle (hidden for excluded staff/Meta accounts and clean screenshot mode)
    let coAgentPill = '';
    if (!isGroup && !cleanMode && !c._crmExcluded && !window.WA_CRM_V2?.isCrossIsolated?.()) {
      const selfSite = String(window.WA_SITE?.user?.site || window.WA_SITE?.user?.username || '').trim().toLowerCase();
      const fromDoc = Array.isArray(c._crmCoAgents) ? c._crmCoAgents : null;
      const fromHub = !fromDoc || fromDoc.length === 0
        ? (typeof window.WA_CRM_V2?.getGradeByIdentity === 'function' ? window.WA_CRM_V2.getGradeByIdentity(c)?.coAgents : null)
        : null;
      const rawPeers = (fromDoc && fromDoc.length ? fromDoc : (Array.isArray(fromHub) ? fromHub : []));
      const peers = rawPeers.filter(p => p && (p.name || p.siteId) && (!selfSite || String(p.siteId || '').toLowerCase() !== selfSite));
      if (peers.length > 0) {
        const namesText = peers.slice(0, 3).map(p => p.name || p.siteId).join(' · ') + (peers.length > 3 ? ` +${peers.length - 3}` : '');
        const detailLines = peers.map(p => {
          const ch = [
            p.hasWa ? 'WA跟进' : '',
            p.hasStore && Array.isArray(p.stores) && p.stores.length ? `独立站 ${p.stores.join('/')}` : (p.hasStore ? '独立站' : ''),
          ].filter(Boolean).join('+');
          return `${p.name || p.siteId}（${ch || '已建档'}）`;
        }).join(' · ');
        coAgentPill = `<span class="wa-coagent-pill" data-crm2-tip-host data-crm2-tip="同时跟进：${esc(peers.map(p => p.name || p.siteId).join('、'))}" data-crm2-tip-sub="${esc(detailLines)} · 客户为团队共享资产，请留意统一报价与协作">${icon('UsersRound')}<span>共跟：${esc(namesText)}</span></span>`;
      }
    }
    let headExtraActions = '';
    let h = null;
    if (!isGroup) {
      const cGroups = typeof customerGroups === 'function' ? customerGroups(c) : [];
      const firstGroup = cGroups[0] || null;
      const groupBtn = firstGroup
        ? `<button type="button" class="wa-head-group-btn has-group is-${esc(firstGroup.color || 'crimson')}" data-action="waAssignGroups" data-id="${esc(c.id)}" title="${esc('分组：' + cGroups.map(g => g.name).join('、') + '（点击调整）')}"><span class="wa-list-dot ${esc(firstGroup.color || 'crimson')}"></span><span>${esc(firstGroup.name)}</span>${cGroups.length > 1 ? `<small>+${cGroups.length - 1}</small>` : ''}${icon('ChevronDown')}</button>`
        : `<button type="button" class="wa-head-group-btn" data-action="waAssignGroups" data-id="${esc(c.id)}" title="设置客户分组">${icon('Layers')}<span>分组</span>${icon('ChevronDown')}</button>`;
      const allowedTagIds = new Set(myTags().map(t => t.id));
      const cTags = (c.tags || []).filter(id => allowedTagIds.has(id)).map(id => tag(id)).filter(Boolean);
      const tagBtn = `<button type="button" class="wa-head-tag-btn${cTags.length ? ' has-tags' : ''}" data-action="assignTags" data-id="${esc(c.id)}" title="${esc(cTags.length ? '标签：' + cTags.map(t => t.name).join('、') : '设置客户标签')}">${icon('Tag')}<span>标签</span>${cTags.length ? `<b>${cTags.length}</b>` : ''}${icon('ChevronDown')}</button>`;
      h = typeof lcHealth === 'function' ? lcHealth(c) : null;
      const crmTone = h?.overdue ? 'is-hot' : (h?.recontact || h?.awaitingReply ? 'is-warn' : h?.planned ? 'is-ok' : '');
      const mobCrmBtn = `<button type="button" class="icon-button mob-crm-toggle${mobCrmOpen ? ' is-open' : ''}${crmTone ? ' ' + crmTone : ''}" data-action="mobToggleCrm" aria-label="跟进与评级栏" aria-expanded="${mobCrmOpen ? 'true' : 'false'}">${icon('SlidersHorizontal')}${crmTone ? '<i class="mob-crm-dot" aria-hidden="true"></i>' : ''}</button>`;
      const hideTrans = Boolean(fid.waHideTranslations);
      const transBtn = `<button type="button" class="icon-button wa-head-icon-btn wa-head-trans-btn${hideTrans ? ' is-off' : ''}" data-action="waToggleHideTrans" aria-pressed="${hideTrans ? 'true' : 'false'}" aria-label="${hideTrans ? '显示译文' : '隐藏译文（方便截图）'}" title="${hideTrans ? '译文已隐藏 · 点击恢复显示' : '一键关闭翻译显示（方便截图）'}">${icon('Languages')}</button>`;
      const searchBtn = `<button type="button" class="icon-button wa-head-icon-btn${fid.waChatSearchOpen ? ' is-active' : ''}" data-action="waToggleChatSearch" aria-label="搜索聊天记录" title="搜索聊天记录">${icon('Search')}</button>`;
      const infoBtn = `<button type="button" class="icon-button wa-head-icon-btn${fid.waInfoOpen ? ' is-active' : ''}" data-action="waToggleInfoPane" data-id="${esc(c.id)}" aria-label="联系人信息" title="联系人信息">${icon('Info')}</button>`;
      headExtraActions = groupBtn + tagBtn + transBtn + searchBtn + infoBtn + mobCrmBtn;
    } else {
      const cachedGrp = openwaGroupInfoCache.get(`${c.account}:${c.waChat}`)?.data;
      const memberBadge = cachedGrp?.participantCount ? `<b>${cachedGrp.participantCount}</b>` : '';
      const hideTrans = Boolean(fid.waHideTranslations);
      const transBtn = `<button type="button" class="icon-button wa-head-icon-btn wa-head-trans-btn${hideTrans ? ' is-off' : ''}" data-action="waToggleHideTrans" aria-pressed="${hideTrans ? 'true' : 'false'}" aria-label="${hideTrans ? '显示译文' : '隐藏译文（方便截图）'}" title="${hideTrans ? '译文已隐藏 · 点击恢复显示' : '一键关闭翻译显示（方便截图）'}">${icon('Languages')}</button>`;
      const searchBtn = `<button type="button" class="icon-button wa-head-icon-btn${fid.waChatSearchOpen ? ' is-active' : ''}" data-action="waToggleChatSearch" aria-label="搜索群聊记录" title="搜索群聊记录">${icon('Search')}</button>`;
      headExtraActions = `<button type="button" class="wa-head-group-info-btn" data-action="waToggleInfoPane" data-id="${esc(c.id)}" title="查看群组信息与群简介">${icon('UsersRound')}<span>群信息</span>${memberBadge}</button>${transBtn}${searchBtn}`;
      // Remove 1:1 CRM header actions (安排跟进 & 客户资料) for group chats.
      chat = chat.replace(`<button class="button small" data-action="followup" data-id="${c.id}">${icon('CalendarPlus')}安排跟进</button>`, '')
        .replace(`<button class="icon-button mobile-profile" data-action="profile" data-id="${c.id}" aria-label="查看客户资料">${icon('ContactRound')}</button>`, '');
    }
    chat = chat
      .replace('<div class="customer-sub">', '<div class="customer-sub"><span class="wa-sub-meta">')
      .replace('</span></div></div><div class="chat-heading-actions">', () => `</span><span class="separator"></span><span class="openwa-chat-number">${esc(a.number)}</span>${state}${source}</span>${coAgentPill}</div></div><div class="chat-heading-actions">${headExtraActions}`);
    if (a.state !== 'online') {
      chat = chat.replace(`${esc(a.name)} 待连接`, '发送已暂停')
        .replace('当前草稿会保留，连接后可继续处理。','草稿和聊天记录已保留。');
      const label = a.state === 'pending' ? '扫码绑定' : '重新连接';
      chat = chat.replace('>重新连接</button>', `>${label}</button><a class="fid-btn slim" href="/numbers" data-nav="numbers">前往号码管理</a>`);
    }
    const connBanner = openwaConnBannerHTML(c);
    const pinBanner = openwaPinnedBannerHTML(c);
    const blockBanner = isGroup ? '' : openwaBlockedBannerHTML(c);
    const mobUrgentRibbon = !isGroup && (h?.overdue || h?.recontact) && !mobCrmOpen
      ? `<button type="button" class="mob-crm-alert ${h.overdue ? 'is-hot' : 'is-warn'}" data-action="mobToggleCrm"><span>${icon(h.overdue ? 'ClockAlert' : 'BellRing')}${h.overdue ? '待办已逾期 · 点击处理跟进' : '已结束跟进客户复联 · 点击处理'}</span>${icon('ChevronDown')}</button>`
      : '';
    const chatSearchBar = fid.waChatSearchOpen
      ? `<div class="wa-inchat-search" role="search">
          ${icon('Search')}
          <input type="search" id="wa-inchat-search-input" placeholder="${cleanMode ? 'Search messages…' : '在当前会话中搜索消息…'}" value="${esc(fid.waChatSearchQuery || '')}" autocomplete="off">
          <span class="wa-inchat-search-count" id="wa-inchat-search-count"></span>
          <button type="button" class="icon-button" data-action="waChatSearchStep" data-id="-1" title="上一条" aria-label="上一条">${icon('ChevronUp')}</button>
          <button type="button" class="icon-button" data-action="waChatSearchStep" data-id="1" title="下一条" aria-label="下一条">${icon('ChevronDown')}</button>
          <button type="button" class="icon-button" data-action="waToggleChatSearch" title="关闭搜索" aria-label="关闭搜索">${icon('X')}</button>
        </div>`
      : '';
    const topBanners = chatSearchBar + mobUrgentRibbon + connBanner + pinBanner + blockBanner;
    if (topBanners) chat = chat.replace('<div class="messages"', () => topBanners + '<div class="messages"');
    if (isGroup) chat = chat.replace('<section class="chat-pane', '<section class="chat-pane is-group-chat');
    if (fid.waHideTranslations) {
      chat = chat.replace('<section class="chat-pane', '<section class="chat-pane is-hide-translations')
        .replace('placeholder="输入消息…"', 'placeholder="Type a message"')
        .replace('>还没有会话消息<', '>No messages yet<')
        .replace('>输入消息开始对话。<', '>Type a message to start.<');
    }
    // Append mobile '+' native action tray inside composer (hidden on desktop).
    const compEnd = chat.lastIndexOf('</div></section>');
    if (compEnd >= 0) chat = chat.slice(0, compEnd) + mobComposerTrayHTML(c) + chat.slice(compEnd);
    if (!isGroup && mobCrmOpen) chat = chat.replace('<section class="chat-pane', '<section class="chat-pane is-mob-crm-open');
    if (mobComposerTray) chat = chat.replace('data-action="openwaAttach"', 'data-action="openwaAttach" aria-expanded="true"');
    // While a file is on its way the send button waits.
    if (openwaFiles.get(c.id)?.sending) chat = chat.replace('data-action="send" aria-label="发送消息">', 'data-action="send" aria-label="发送消息" disabled>');
    if (openwaIsMsgSelectMode(c)) {
      chat = chat.replace('<section class="chat-pane', '<section class="chat-pane is-msg-selecting');
      chat = chat.replace('<div class="messages"', '<div class="messages is-msg-select"');
      const endIdx = chat.lastIndexOf('</section>');
      if (endIdx >= 0) chat = chat.slice(0, endIdx) + openwaMsgSelectBarHTML(c) + chat.slice(endIdx);
    }
    return chat;
  };

  function waListMenuClose() {
    document.querySelectorAll('.wa-list-popover, .wa-sheet-backdrop[data-sheet-for="list"]').forEach(el => el.remove());
    const trigger = $('#wa-list-more-btn');
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
    const tagBtn = $('#wa-tag-filter-btn');
    if (tagBtn) tagBtn.setAttribute('aria-expanded', 'false');
  }
  function waPlacePopover(pop, anchor) {
    if (openwaIsMobile()) {
      pop.classList.add('is-sheet');
      const bd = document.createElement('div');
      bd.className = 'wa-sheet-backdrop';
      bd.dataset.sheetFor = 'list';
      bd.addEventListener('click', waListMenuClose);
      document.body.insertBefore(bd, pop);
      if (anchor) anchor.setAttribute('aria-expanded', 'true');
      return;
    }
    if (!anchor) return;
    anchor.setAttribute('aria-expanded', 'true');
    const r = anchor.getBoundingClientRect();
    const box = pop.getBoundingClientRect();
    const left = Math.max(8, Math.min(r.left, innerWidth - box.width - 8));
    const top = r.bottom + 6 + box.height > innerHeight - 8
      ? Math.max(8, r.top - box.height - 6)
      : r.bottom + 6;
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  }
  function waTagMenuOpen(anchor) {
    const existing = document.querySelector('.wa-list-popover.is-tag-menu');
    waListMenuClose();
    if (existing) return;
    const scopedChats = myCustomers().filter(x => ui.account === 'all' || x.account === ui.account);
    const visibleTags = myTags();
    const tagCounts = new Map();
    for (const t of visibleTags) tagCounts.set(t.id, 0);
    for (const chat of scopedChats) {
      for (const tid of (chat.tags || [])) if (tagCounts.has(tid)) tagCounts.set(tid, tagCounts.get(tid) + 1);
    }
    const isTagActive = ui.conversationFilter.startsWith('tag:');
    const pop = document.createElement('div');
    pop.className = 'wa-list-popover is-tag-menu';
    pop.setAttribute('role', 'menu');
    pop.setAttribute('aria-label', '按标签筛选会话');
    pop.innerHTML = `<div class="wa-list-pop-head">按标签筛选</div>
      <div class="wa-list-pop-group wa-list-pop-tags">
        ${isTagActive ? `<button type="button" class="wa-list-pop-item" role="menuitemradio" aria-checked="false" data-wa-filter="all"><span class="wa-list-pop-name">全部会话（清除标签筛选）</span></button>` : ''}
        ${visibleTags.length ? visibleTags.map(t => {
          const fidKey = 'tag:' + t.id;
          const cnt = tagCounts.get(t.id) || 0;
          const active = ui.conversationFilter === fidKey;
          return `<button type="button" class="wa-list-pop-item${active ? ' active' : ''}" role="menuitemradio" aria-checked="${active}" data-wa-filter="${esc(fidKey)}">
            <span class="wa-card-tag is-${esc(t.color || 'blue')}">${esc(t.name)}</span>
            <span class="wa-list-pop-name"></span>
            ${cnt ? `<span class="wa-list-pop-count">${cnt}</span>` : ''}
            ${active ? `<span class="wa-list-pop-check">${icon('Check')}</span>` : ''}
          </button>`;
        }).join('') : `<div class="wa-list-pop-empty">还没有标签，点击下方快速新建</div>`}
      </div>
      <div class="wa-list-pop-sep"></div>
      <div class="wa-list-pop-actions">
        <button type="button" class="wa-list-pop-item is-action" role="menuitem" data-action="waOpenCreateTag">${icon('Plus')}<span>新建标签</span></button>
        <a class="wa-list-pop-item is-action" role="menuitem" href="/tags" data-nav="tags">${icon('Settings2')}<span>管理全部标签</span></a>
      </div>`;
    document.body.append(pop);
    paintIcons(pop);
    waPlacePopover(pop, anchor);
    pop.querySelector('button')?.focus();
  }
  function waListMenuOpen(anchor) {
    const existing = document.querySelector('.wa-list-popover:not(.is-tag-menu)');
    waListMenuClose();
    if (existing) return;
    const scopedChats = myCustomers().filter(x => ui.account === 'all' || x.account === ui.account);
    const replyCount = scopedChats.filter(lcAwaitingReply).length;
    const followCount = scopedChats.filter(lcNeedsFollowupNow).length;
    const unreadChats = scopedChats.filter(x => x.unread > 0).length;
    const starCount = scopedChats.filter(x => x.star).length;
    const groups = typeof myChatGroups === 'function' ? myChatGroups() : [];
    const groupCounts = new Map();
    for (const g of groups) groupCounts.set(g.id, 0);
    for (const chat of scopedChats) {
      for (const gid of (chat.groups || [])) if (groupCounts.has(gid)) groupCounts.set(gid, groupCounts.get(gid) + 1);
    }
    const builtIn = [
      ['all', '全部会话', scopedChats.length],
      ['unread', '未读', unreadChats],
      ['reply', '待我回复', replyCount],
      ['followup', '待跟进', followCount],
      ['star', '特别关注', starCount],
    ];
    const pop = document.createElement('div');
    pop.className = 'wa-list-popover';
    pop.setAttribute('role', 'menu');
    pop.setAttribute('aria-label', '选择分组或筛选视图');
    pop.innerHTML = `<div class="wa-list-pop-group">
        ${builtIn.map(([id, label, count]) => `<button type="button" class="wa-list-pop-item${ui.conversationFilter === id ? ' active' : ''}" role="menuitemradio" aria-checked="${ui.conversationFilter === id}" data-wa-filter="${id}">
          <span class="wa-list-pop-name">${label}</span>
          ${count ? `<span class="wa-list-pop-count">${count}</span>` : ''}
          ${ui.conversationFilter === id ? `<span class="wa-list-pop-check">${icon('Check')}</span>` : ''}
        </button>`).join('')}
      </div>
      <div class="wa-list-pop-sep"></div>
      <div class="wa-list-pop-head">我的分组</div>
      <div class="wa-list-pop-group wa-list-pop-tags">
        ${groups.length ? groups.map(g => {
          const fidKey = 'group:' + g.id;
          const cnt = groupCounts.get(g.id) || 0;
          const active = ui.conversationFilter === fidKey;
          return `<button type="button" class="wa-list-pop-item${active ? ' active' : ''}" role="menuitemradio" aria-checked="${active}" data-wa-filter="${esc(fidKey)}">
            <span class="wa-list-dot ${esc(g.color || 'crimson')}"></span>
            <span class="wa-list-pop-name">${esc(g.name)}</span>
            ${cnt ? `<span class="wa-list-pop-count">${cnt}</span>` : ''}
            ${active ? `<span class="wa-list-pop-check">${icon('Check')}</span>` : ''}
          </button>`;
        }).join('') : `<div class="wa-list-pop-empty">还没有自定义分组，点击下方新建</div>`}
      </div>
      <div class="wa-list-pop-sep"></div>
      <div class="wa-list-pop-actions">
        <button type="button" class="wa-list-pop-item is-action" role="menuitem" data-action="waOpenManageGroups">${icon('Plus')}<span>新建 / 管理分组</span></button>
        <button type="button" class="wa-list-pop-item is-action" role="menuitem" data-action="waOpenCreateTag">${icon('Tag')}<span>新建客户标签</span></button>
        ${scopedChats.length ? `<button type="button" class="wa-list-pop-item is-action" role="menuitem" data-action="waEnterSelect">${icon('CheckCircle2')}<span>多选批量分组 / 打标</span></button>` : ''}
        <a class="wa-list-pop-item is-action" role="menuitem" href="/tags" data-nav="tags">${icon('Settings2')}<span>管理全部标签</span></a>
      </div>`;
    document.body.append(pop);
    paintIcons(pop);
    waPlacePopover(pop, anchor);
    pop.querySelector('button')?.focus();
  }
  document.addEventListener('click', event => {
    const pick = event.target.closest?.('.wa-list-popover [data-wa-filter]');
    if (pick) {
      event.preventDefault();
      ui.conversationFilter = pick.dataset.waFilter;
      waListMenuClose();
      render();
      return;
    }
    const popAction = event.target.closest?.('.wa-list-popover [data-action], .wa-list-popover [data-nav]');
    if (popAction) { waListMenuClose(); return; }
    const tagTrigger = event.target.closest?.('[data-action="waTagMenuToggle"]');
    if (tagTrigger) {
      event.preventDefault();
      event.stopImmediatePropagation();
      waTagMenuOpen(tagTrigger);
      return;
    }
    const trigger = event.target.closest?.('[data-action="waListMenuToggle"]');
    if (trigger) {
      event.preventDefault();
      event.stopImmediatePropagation();
      waListMenuOpen(trigger);
      return;
    }
    if (!event.target.closest?.('.wa-list-popover')) waListMenuClose();
  }, true);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      if (document.querySelector('.wa-list-popover')) {
        event.preventDefault();
        waListMenuClose();
        $('#wa-list-more-btn')?.focus();
        return;
      }
      if (fid.waSelectMode && !$('#dialog').open) {
        event.preventDefault();
        fid.waSelectMode = false;
        fid.waChecked.clear();
        render();
      }
    }
  });
  addEventListener('resize', () => {
    if (innerWidth !== mobLastWinW) { mobLastWinW = innerWidth; waListMenuClose(); }
  });

  Object.assign(fidActions, {
    waEnterSelect: () => {
      fid.waSelectMode = true;
      fid.waChecked.clear();
      render();
    },
    waExitSelect: () => {
      fid.waSelectMode = false;
      fid.waChecked.clear();
      render();
    },
    waToggleSelect: id => {
      if (!id) return;
      if (fid.waChecked.has(id)) fid.waChecked.delete(id);
      else fid.waChecked.add(id);
      render();
    },
    waSelectAll: () => {
      const visible = filteredConversations();
      const allChecked = visible.length > 0 && visible.every(x => fid.waChecked.has(x.id));
      if (allChecked) for (const x of visible) fid.waChecked.delete(x.id);
      else for (const x of visible) fid.waChecked.add(x.id);
      render();
    },
    waBatchAssignGroup: () => {
      const ids = [...fid.waChecked].filter(id => customer(id) && myCustomers().includes(customer(id)));
      if (!ids.length) return toast('请先勾选至少一个会话。');
      fidOpenWaGroupDialog(ids.map(customer).filter(Boolean));
    },
    waBatchAssignTag: () => {
      const ids = [...fid.waChecked].filter(id => customer(id) && myCustomers().includes(customer(id)));
      if (!ids.length) return toast('请先勾选至少一个会话。');
      openTagAssign(ids);
    },
    waBatchAssignList: () => {
      const ids = [...fid.waChecked].filter(id => customer(id) && myCustomers().includes(customer(id)));
      if (!ids.length) return toast('请先勾选至少一个会话。');
      fidOpenWaGroupDialog(ids.map(customer).filter(Boolean));
    },
  });

  // Draggable width resizer for the left conversation pane (persisted locally).
  const WA_LIST_WIDTH_KEY = 'wa-scrm-chat-list-w';
  const WA_LIST_WIDTH_DEFAULT = 412;
  const WA_LIST_WIDTH_MIN = 300;
  const WA_LIST_WIDTH_MAX = 540;
  const clampListWidth = w => Math.max(WA_LIST_WIDTH_MIN, Math.min(WA_LIST_WIDTH_MAX, Math.round(w)));
  function savedListWidth() {
    try {
      const n = Number(localStorage.getItem(WA_LIST_WIDTH_KEY));
      if (Number.isFinite(n) && n >= WA_LIST_WIDTH_MIN && n <= WA_LIST_WIDTH_MAX) return Math.round(n);
    } catch {}
    return WA_LIST_WIDTH_DEFAULT;
  }
  function applyListWidth(w) {
    const val = clampListWidth(w);
    document.documentElement.style.setProperty('--wa-list-w', val + 'px');
    try { localStorage.setItem(WA_LIST_WIDTH_KEY, String(val)); } catch {}
  }
  document.documentElement.style.setProperty('--wa-list-w', savedListWidth() + 'px');
  document.addEventListener('pointerdown', event => {
    const handle = event.target.closest?.('#wa-pane-resizer');
    if (!handle || event.button !== 0) return;
    const pane = handle.closest('.conversation-pane');
    if (!pane) return;
    event.preventDefault();
    const startX = event.clientX;
    const startW = pane.getBoundingClientRect().width;
    handle.classList.add('is-dragging');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    const onMove = ev => {
      const next = clampListWidth(startW + (ev.clientX - startX));
      document.documentElement.style.setProperty('--wa-list-w', next + 'px');
    };
    const onUp = ev => {
      handle.classList.remove('is-dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      applyListWidth(startW + (ev.clientX - startX));
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });
  document.addEventListener('dblclick', event => {
    if (event.target.closest?.('#wa-pane-resizer')) applyListWidth(WA_LIST_WIDTH_DEFAULT);
  });

  function waSafeLinkify(raw) {
    const text = String(raw || '');
    const parts = text.split(/(https?:\/\/[^\s<>"']+)/gi);
    return parts.map((p, i) => i % 2 === 1
      ? `<a class="wa-info-link" href="${esc(p)}" target="_blank" rel="noopener noreferrer">${esc(p)}</a>`
      : esc(p)).join('').replace(/\n/g, '<br>');
  }

  function waExtractChatMedia(c) {
    const msgs = Array.isArray(data.messages[c?.id]) ? data.messages[c.id] : [];
    const media = [], links = [], docs = [];
    for (const m of msgs) {
      if (!m || m.revoked) continue;
      if (m.media || m.type === 'image' || m.type === 'video') {
        const mime = String(m.media?.mime || m.mime || '');
        const isImg = m.type === 'image' || mime.startsWith('image/');
        const isVid = m.type === 'video' || mime.startsWith('video/');
        const url = typeof openwaMediaUrl === 'function' && m.wa ? openwaMediaUrl(c, m) : (m.mediaUrl || m.src || '');
        if (isImg || isVid) media.push({ id: m.id, url, isVid, name: m.media?.name || m.file || (isVid ? '视频' : '图片'), at: m.at });
        else if (m.type === 'document' || m.file || m.media?.name) docs.push({ id: m.id, url, name: m.media?.name || m.file || '文档', at: m.at });
      } else if (m.type === 'document' || m.file) {
        docs.push({ id: m.id, url: typeof openwaMediaUrl === 'function' && m.wa ? openwaMediaUrl(c, m) : '', name: m.file || '文档', at: m.at });
      }
      const txt = String(m.text || m.body || '');
      const urls = txt.match(/https?:\/\/[^\s<>"']+/gi);
      if (urls) {
        for (const u of urls) links.push({ url: u, at: m.at, preview: txt.slice(0, 80) });
      }
    }
    return { media: media.reverse(), links: links.reverse(), docs: docs.reverse(), total: media.length + links.length + docs.length };
  }

  const waInfoCrmCache = new Map();
  let waInfoHydrateSeq = 0;

  function waExtractChatLinkHint(localC) {
    const list = (localC && Array.isArray(data.messages?.[localC.id])) ? data.messages[localC.id] : [];
    const recent = list.slice(-25).reverse();
    for (const m of recent) {
      const txt = String(m?.text || m?.body || '');
      const ordM = /\b(?:US|PR|CA|UK|AU|EU|DH|VC|CHK)[-_]?\d{6,14}\b/i.exec(txt) || /#CHK-[A-Z0-9-]+/i.exec(txt);
      if (ordM) return ordM[0];
    }
    return '';
  }

  function waRenderInfoCrmTab(box, tab, cust, localC) {
    if (!box) return;
    const bindLinkBtn = () => {
      box.querySelectorAll('[data-wa-link-order]').forEach(b => b.addEventListener('click', () => {
        window.WA_CRM_V2?.openLinkModalForChat?.(localC, { hintQuery: waExtractChatLinkHint(localC) });
      }));
    };
    if (!cust) {
      box.innerHTML = `<div class="wa-info-empty-crm">
        <p>暂未匹配到统一客户档案</p>
        <small>若客户用其他手机号在独立站下单，可直接关联已有订单。</small>
        <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin-top:8px">
          <button type="button" class="fid-btn slim blue" data-wa-link-order>关联已有订单</button>
          <button type="button" class="fid-btn slim" data-action="profile" data-id="${esc(localC.id)}">打开客户档案</button>
        </div>
      </div>`;
      bindLinkBtn();
      return;
    }
    if (tab === 'crm') {
      const addrLine = cust.address ? [cust.address.street, cust.address.city, cust.address.state, cust.address.country].filter(Boolean).join(', ') : '';
      const postal = cust.address?.postalCode || cust.address?.postal_code || cust.address?.zip || '';
      const buyers = Array.from(new Set((cust.stores || []).map(s => s.mediaBuyerLabel || s.mediaBuyer).filter(Boolean))).join(' / ') || '未归属';
      const firstV = (cust.fingerprints || []).map(f => f.firstVisitedAt).filter(Boolean).sort()[0] || cust.createdAt || '';
      const fp0 = (cust.fingerprints || [])[0] || null;
      const fmtList = (arr, kind) => arr && arr.length
        ? arr.slice(0, 4).map(x => `<div class="wa-info-fp-item">${esc(x.title)}${kind === 'cart' ? ` ×${esc(x.qty || 1)}` : kind === 'view' ? ` (${esc(x.viewCount || 1)}次)` : kind === 'buy' ? ` ×${esc(x.totalQty || 1)}` : ''}</div>`).join('')
        : '<span class="wa-info-quiet">暂无</span>';
      const fDate = iso => { if (!iso) return '—'; const d = new Date(iso); return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString('zh-CN', { hour12: false }); };
      box.innerHTML = `
        <div class="wa-info-crm-head">
          <div class="crm2-row-tags">${cust.tier ? (window.WA_RANK_BADGE ? window.WA_RANK_BADGE(cust.tier, 'sm') : `<span class="crm2-pill is-tier">${esc(cust.tier)} 级</span>`) : ''} ${cust.customerStatus ? `<span class="crm2-pill is-paid">${esc(cust.customerStatus === 'converted' ? '已成交' : cust.customerStatus === 'abandoned' ? '弃单' : '自然线索')}</span>` : ''}</div>
          <div style="display:flex;gap:8px;align-items:center">
            <button type="button" class="wa-info-text-btn" data-wa-link-order>关联订单</button>
            <button type="button" class="wa-info-text-btn" data-wa-open-full-crm="${esc(cust.id)}">完整档案 ↗</button>
          </div>
        </div>
        ${cust.collisionBanner?.active ? `<div class="wa-info-collision">${esc(cust.collisionBanner.text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, fDate))}</div>` : ''}
        <div class="wa-info-kv-list">
          <div><span>姓名</span><strong>${esc(cust.name || '—')}</strong></div>
          <div><span>手机号</span><strong>${esc((cust.phones || []).join(' / ') || '—')}</strong></div>
          <div><span>邮箱</span><strong>${esc((cust.emails || []).join(' / ') || '—')}</strong></div>
          <div><span>归属投手</span><strong>${esc(buyers)}</strong></div>
          <div><span>地址</span><strong>${esc(addrLine || '未采集')}</strong></div>
          <div><span>邮编</span><strong>${esc(postal || '未采集')}</strong></div>
          <div><span>客户生日</span><strong>${esc(cust.birthday || '未填')}</strong></div>
          <div><span>进站时间</span><strong>${esc(fDate(firstV))}</strong></div>
        </div>
        <div class="wa-info-sec-sub">
          <div class="wa-info-sub-title">关注商品</div>${fmtList(fp0?.followedProducts, 'follow')}
          <div class="wa-info-sub-title">购物车商品</div>${fmtList(fp0?.cartItems, 'cart')}
          <div class="wa-info-sub-title">浏览商品</div>${fmtList(fp0?.viewedProducts, 'view')}
          <div class="wa-info-sub-title">购买商品</div>${fmtList(fp0?.purchasedProducts, 'buy')}
        </div>`;
    } else if (tab === 'orders') {
      const os = cust.orderSummary || { paidCount: 0, totalSpent: '0.00', activeAbandonedCount: 0, inTransitOrExceptionCount: 0 };
      const orders = (cust.orders || []).slice(0, 8);
      const stMap = { unfulfilled: '待发货', label_created: '已出单号', in_transit: '运输中', out_for_delivery: '派送中', delivered: '已妥投', exception: '物流异常', expired: '物流超时', archived: '物流未同步' };
      box.innerHTML = `
        <div class="wa-info-crm-head">
          <strong>订单汇总</strong>
          <div style="display:flex;gap:8px;align-items:center">
            <button type="button" class="wa-info-text-btn" data-wa-link-order>+ 关联订单</button>
            <button type="button" class="wa-info-text-btn" data-wa-open-full-crm="${esc(cust.id)}">全部详情 ↗</button>
          </div>
        </div>
        <div class="wa-info-kpi">
          <div><span>成交</span><strong>${os.paidCount}</strong></div>
          <div><span>消费</span><strong>$${esc(os.totalSpent)}</strong></div>
          <div><span>弃单</span><strong>${os.activeAbandonedCount}</strong></div>
          <div><span>在途/异常</span><strong>${os.inTransitOrExceptionCount}</strong></div>
        </div>
        ${orders.length ? orders.map(o => {
          const isAb = o.recordKind === 'abandoned' && !o.convertedOrderId;
          const sh = (o.shipments || [])[0];
          const shTrackUrl = sh ? (sh.trackingUrl || (sh.trackingNumber ? `https://t.17track.net/en#nums=${encodeURIComponent(sh.trackingNumber)}` : '')) : '';
          const fillTxt = isAb && o.checkoutUrl
            ? `Hi ${cust.name || ''}, here is your checkout link (${o.currency} ${o.amount}): ${o.checkoutUrl}`.trim()
            : sh
              ? ((sh.status === 'archived' || (o.orderRelationType === 'legacy_backfill' && !(sh.events || []).length))
                ? `${o.orderNumber} (${sh.carrier || 'Carrier'} ${sh.trackingNumber}): ${shTrackUrl}`.trim()
                : `${o.orderNumber} (${sh.carrier || 'Carrier'} ${sh.trackingNumber}): ${sh.lastEventText || stMap[sh.status] || sh.status}`)
              : '';
          const relSuffix = o.orderRelationType === 'reship'
            ? ' · 售后补发'
            : (o.orderRelationType === 'chat_sale' ? ' · 私域成交' : (o.orderRelationType === 'legacy_backfill' ? ' · 老站补录' : ''));
          return `<div class="wa-info-order-card${isAb ? ' is-abandoned' : ''}">
            <div class="wa-info-order-top"><strong>${esc(o.orderNumber || o.checkoutId)}</strong><span>$${esc(o.amount)}</span></div>
            <div class="wa-info-quiet">${esc(o.storeDomain)} · ${esc(isAb ? '未付弃单' : (stMap[o.fulfillmentStatus] || o.fulfillmentStatus || '处理中'))}${relSuffix}</div>
            ${sh ? `<div class="wa-info-quiet">${esc(sh.carrier || '')} ${esc(sh.trackingNumber)}</div>` : ''}
            ${fillTxt ? `<button type="button" class="wa-info-fill-btn" data-wa-fill-text="${esc(fillTxt)}">${isAb ? '填入恢复链接' : '填入物流状态'}</button>` : ''}
          </div>`;
        }).join('') : `<div class="wa-info-empty-crm" style="padding:14px 6px">
          <p style="margin:0 0 4px">暂无订单记录</p>
          <small>客户换了其他手机号下单？可直接关联对应订单并同步成交等级。</small>
          <button type="button" class="fid-btn slim blue" data-wa-link-order style="margin-top:8px">关联已有订单 / 客户</button>
        </div>`}`;
    }
    bindLinkBtn();
    box.querySelectorAll('[data-wa-open-full-crm]').forEach(b => b.addEventListener('click', () => window.WA_CRM_V2?.open?.(b.dataset.waOpenFullCrm)));
    box.querySelectorAll('[data-wa-fill-text]').forEach(b => b.addEventListener('click', () => window.WA_CRM_V2?.fillComposer?.(b.dataset.waFillText)));
  }

  function waHydrateInfoPane(c) {
    if (!c || !fid.waInfoOpen) return;
    const isGroup = openwaIsGroup(c);
    if (isGroup) {
      const cacheKey = `${c.account}:${c.waChat}`;
      const acct = account(c.account);
      if (!openwaGroupInfoCache.has(cacheKey) && c.waChat && acct?.linked && acct?.state === 'online') {
        openwaCall('GET', `group?account=${encodeURIComponent(c.account)}&chat=${encodeURIComponent(c.waChat)}`).then(res => {
          openwaGroupInfoCache.set(cacheKey, { at: Date.now(), data: res?.ok && res.group ? res.group : null });
          if (res?.ok && res.group && fid.waInfoOpen && ui.customer === c.id) render();
        }).catch(() => {
          openwaGroupInfoCache.set(cacheKey, { at: Date.now(), data: null });
        });
      }
      return;
    }
    const tab = fid.waInfoTab || 'info';
    if (!window.WA_CRM_V2 || (tab !== 'crm' && tab !== 'orders')) return;
    const box = document.getElementById('wa-info-crm-slot');
    if (!box) return;
    const key = `${c.id}|${c.phone || ''}|${c.email || ''}`;
    if (waInfoCrmCache.has(key)) {
      waRenderInfoCrmTab(box, tab, waInfoCrmCache.get(key), c);
    }
    const seq = ++waInfoHydrateSeq;
    window.WA_CRM_V2?.lookupByIdentity?.({ customerId: c._crmId || '', waChat: c.waChat || '', phone: c.phone || '', email: c.email || '', legacyId: c.id }).then(cust => {
      if (seq !== waInfoHydrateSeq) return;
      waInfoCrmCache.set(key, cust || null);
      const cur = document.getElementById('wa-info-crm-slot');
      if (cur && ui.customer === c.id && fid.waInfoTab === tab) waRenderInfoCrmTab(cur, tab, cust || null, c);
    }).catch(() => {});
  }

  function waInfoPaneHTML(c) {
    if (!c || !fid.waInfoOpen) return '';
    const isGroup = openwaIsGroup(c);
    const hasCrmV2 = Boolean(window.WA_CRM_V2);
    const tab = (isGroup || !hasCrmV2) ? 'info' : (['info', 'crm', 'orders'].includes(fid.waInfoTab) ? fid.waInfoTab : 'info');
    const starCount = (data.messages[c.id] || []).filter(m => m.starred && !m.revoked).length;
    const bundle = waExtractChatMedia(c);
    const mediaExpanded = Boolean(fid.waInfoMediaOpen);
    const mediaKind = fid.waInfoMediaTab || 'media';
    const grpInfo = isGroup ? openwaGroupInfoCache.get(`${c.account}:${c.waChat}`)?.data : null;
    const grpDesc = grpInfo?.description || c.groupDesc || c.description || '';
    const grpCount = grpInfo?.participantCount || (grpInfo?.participants || []).length || openwaGroupMemberMap(c).size || 0;
    const allowedTagIds = new Set(myTags().map(t => t.id));
    const cTags = (c.tags || []).filter(id => allowedTagIds.has(id)).map(id => tag(id)).filter(Boolean);
    const cGroups = typeof customerGroups === 'function' ? customerGroups(c) : [];

    const tabsHtml = (isGroup || !hasCrmV2) ? '' : `<div class="wa-info-tabs" role="tablist">
      <button type="button" class="wa-info-tab${tab === 'info' ? ' active' : ''}" data-action="waInfoTab" data-id="info">信息</button>
      <button type="button" class="wa-info-tab${tab === 'crm' ? ' active' : ''}" data-action="waInfoTab" data-id="crm">客户档案</button>
      <button type="button" class="wa-info-tab${tab === 'orders' ? ' active' : ''}" data-action="waInfoTab" data-id="orders">订单物流</button>
    </div>`;

    let bodyHtml = '';
    if (tab === 'info') {
      const thumbs = bundle.media.slice(0, 4).map(it => it.url
        ? `<a class="wa-info-thumb" href="${esc(it.url)}" target="_blank" rel="noopener noreferrer" title="${esc(it.name)}"><img src="${esc(it.url)}" alt="${esc(it.name)}" loading="lazy">${it.isVid ? '<span>▶</span>' : ''}</a>`
        : `<div class="wa-info-thumb is-placeholder" title="${esc(it.name)}">${icon('Image')}</div>`).join('');
      const mediaExpandedHtml = mediaExpanded ? `<div class="wa-info-media-panel">
        <div class="wa-info-media-tabs">
          <button type="button" class="${mediaKind === 'media' ? 'active' : ''}" data-action="waInfoMediaTab" data-id="media">影音 (${bundle.media.length})</button>
          <button type="button" class="${mediaKind === 'links' ? 'active' : ''}" data-action="waInfoMediaTab" data-id="links">链接 (${bundle.links.length})</button>
          <button type="button" class="${mediaKind === 'docs' ? 'active' : ''}" data-action="waInfoMediaTab" data-id="docs">文档 (${bundle.docs.length})</button>
        </div>
        ${mediaKind === 'media'
          ? (bundle.media.length ? `<div class="wa-info-thumb-grid">${bundle.media.slice(0, 12).map(it => it.url ? `<a class="wa-info-thumb" href="${esc(it.url)}" target="_blank" rel="noopener noreferrer"><img src="${esc(it.url)}" alt="${esc(it.name)}" loading="lazy"></a>` : `<div class="wa-info-thumb is-placeholder">${icon('Image')}</div>`).join('')}</div>` : '<div class="wa-info-quiet">暂无图片或视频</div>')
          : mediaKind === 'links'
            ? (bundle.links.length ? `<div class="wa-info-link-list">${bundle.links.slice(0, 12).map(l => `<a class="wa-info-link-row" href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">${icon('Link')}<span>${esc(l.url)}</span></a>`).join('')}</div>` : '<div class="wa-info-quiet">暂无链接</div>')
            : (bundle.docs.length ? `<div class="wa-info-link-list">${bundle.docs.slice(0, 12).map(d => `<div class="wa-info-link-row">${icon('FileText')}<span>${esc(d.name)}</span></div>`).join('')}</div>` : '<div class="wa-info-quiet">暂无文档</div>')}
      </div>` : (thumbs ? `<div class="wa-info-thumb-grid">${thumbs}</div>` : '');

      bodyHtml = `
        <div class="wa-info-hero">
          <div class="wa-info-avatar-lg">${avatar(c)}</div>
          <div class="chat-name-row wa-info-name-row" data-chat-name-row="${esc(c.id)}">
            <h2 class="wa-info-name" data-wa-edit-name="${esc(c.id)}" title="${esc(isGroup ? '点击修改群聊备注名' : '点击修改联系人名称（在线同步到 WhatsApp）')}">${esc(c.name)}</h2>
            <button type="button" class="chat-name-edit-btn" data-wa-edit-name="${esc(c.id)}" aria-label="${isGroup ? '修改群聊备注名' : '修改联系人名称'}" title="${isGroup ? '修改群聊备注名' : '修改联系人名称（在线同步到 WhatsApp）'}">${icon('Pencil')}</button>
          </div>
          <div class="wa-info-sub">${isGroup ? `群组${grpCount ? ` · ${grpCount} 位成员` : ''}` : esc(c.phone || c.email || '未留号码')}</div>
          ${!isGroup && c.source ? `<div class="wa-info-sub-muted">${esc(c.source)}${c.campaign ? ' · ' + esc(c.campaign) : ''}</div>` : ''}
          <div class="wa-info-quick-btns">
            ${isGroup
              ? `<button type="button" class="wa-info-circle-btn" data-action="openwaGroupInfo" data-id="${esc(c.id)}"><span>${icon('UsersRound')}</span><small>成员</small></button>`
              : `<button type="button" class="wa-info-circle-btn" data-action="waInfoOpenFullProfile" data-id="${esc(c.id)}"><span>${icon('ContactRound')}</span><small>档案</small></button>`}
            <button type="button" class="wa-info-circle-btn" data-action="waToggleChatSearch"><span>${icon('Search')}</span><small>搜索</small></button>
            ${isGroup ? '' : `<button type="button" class="wa-info-circle-btn" data-action="followup" data-id="${esc(c.id)}"><span>${icon('CalendarPlus')}</span><small>跟进</small></button>`}
          </div>
        </div>

        ${isGroup
          ? `<div class="wa-info-block">
              <div class="wa-info-block-label">群组描述 / 公告</div>
              <div class="wa-info-desc">${grpDesc ? waSafeLinkify(grpDesc) : '<span class="wa-info-quiet">暂无群组描述</span>'}</div>
            </div>`
          : `<div class="wa-info-block">
              <div class="wa-info-block-label">备注 / 个性说明</div>
              <div class="wa-info-note-edit">
                <textarea id="wa-info-note-input" rows="2" placeholder="点击填写客户备注…">${esc(c.notes || '')}</textarea>
                <button type="button" class="wa-info-note-save" data-action="waInfoSaveNote" data-id="${esc(c.id)}" title="保存备注" aria-label="保存备注">${icon('Check')}</button>
              </div>
              ${c.updatedAt ? `<div class="wa-info-quiet" style="margin-top:4px">更新于 ${esc(openwaLastLabel(c) || '')}</div>` : ''}
            </div>
            <div class="wa-info-block">
              <div class="wa-info-row-btn" data-action="assignTags" data-id="${esc(c.id)}" role="button" tabindex="0">
                <div class="wa-info-labels-wrap">
                  ${cTags.length || cGroups.length
                    ? cTags.map(t => `<span class="wa-info-label-dot"><i class="wa-list-dot ${esc(t.color || 'blue')}"></i>${esc(t.name)}</span>`).join('')
                      + cGroups.map(g => `<span class="wa-card-group is-${esc(g.color || 'crimson')}">${esc(g.name)}</span>`).join('')
                    : '<span class="wa-info-quiet">暂无标签，点击添加</span>'}
                </div>
                ${icon('ChevronRight')}
              </div>
            </div>`}

        <div class="wa-info-block">
          <button type="button" class="wa-info-row-btn" data-action="waInfoToggleMedia">
            <span>${icon('Image')}影音内容、链接和文档</span>
            <span class="wa-info-row-meta">${bundle.total}${icon(mediaExpanded ? 'ChevronDown' : 'ChevronRight')}</span>
          </button>
          ${mediaExpandedHtml}
        </div>

        <div class="wa-info-block">
          <button type="button" class="wa-info-row-btn" data-action="openwaShowStarred" data-id="${esc(c.id)}">
            <span>${icon('Star')}已加星标消息</span>
            <span class="wa-info-row-meta">${starCount || ''}${icon('ChevronRight')}</span>
          </button>
          <button type="button" class="wa-info-row-btn" data-action="lcToggleMuteChat" data-id="${esc(c.id)}">
            <span>${icon(c.muted ? 'Bell' : 'BellOff')}通知设置</span>
            <span class="wa-info-row-meta">${esc(openwaMuteLabel(c))}</span>
          </button>
          ${isGroup ? '' : `<button type="button" class="wa-info-row-btn" data-action="lcToggleStarChat" data-id="${esc(c.id)}">
            <span>${icon('Heart')}特别关注</span>
            <span class="wa-info-row-meta">${c.star ? '已添加' : '未添加'}</span>
          </button>`}
          <button type="button" class="wa-info-row-btn" data-action="lcToggleArchiveChat" data-id="${esc(c.id)}">
            <span>${icon('Archive')}${c.archived ? '取消归档聊天' : '归档聊天'}</span>
            <span class="wa-info-row-meta">${c.archived ? '已归档' : ''}</span>
          </button>
        </div>

        <div class="wa-info-block wa-info-danger-block">
          ${isGroup ? '' : `<button type="button" class="wa-info-row-btn is-danger" data-action="openwaToggleBlock" data-id="${esc(c.id)}"><span>${icon('Ban')}${c.blocked ? '取消拉黑 ' + esc(c.name) : '拉黑 ' + esc(c.name)}</span></button>`}
          <button type="button" class="wa-info-row-btn" data-action="lcClearChatMessages" data-id="${esc(c.id)}"><span>${icon('Eraser')}清空聊天</span></button>
          <button type="button" class="wa-info-row-btn is-danger" data-action="lcRemoveChatPrompt" data-id="${esc(c.id)}"><span>${icon('Trash2')}${isGroup ? '删除群聊会话' : '删除会话 / 移除客户'}</span></button>
        </div>
      `;
    } else {
      bodyHtml = `<div class="wa-info-crm-slot" id="wa-info-crm-slot"><div class="wa-info-quiet" style="padding:20px;text-align:center">正在加载客户数据…</div></div>`;
    }

    return `<aside class="wa-info-pane" aria-label="${isGroup ? '群组信息' : '联系人信息'}">
      <header class="wa-info-head">
        <button type="button" class="icon-button" data-action="waInfoClose" aria-label="关闭信息栏" title="关闭">${icon('X')}</button>
        <strong>${isGroup ? '群组信息' : '联系人信息'}</strong>
      </header>
      ${tabsHtml}
      <div class="wa-info-scroll">${bodyHtml}</div>
    </aside>`;
  }

  function waApplyInChatSearch(step = 0, target = null) {
    const rawQ = String(fid.waChatSearchQuery || '').trim();
    const tokens = typeof lcSearchTokens === 'function' ? lcSearchTokens(rawQ) : rawQ.toLowerCase().split(/\s+/).filter(Boolean);
    const list = [...document.querySelectorAll('#messages .message-row[data-msg-id]')];
    list.forEach(el => el.classList.remove('wa-search-hit', 'wa-search-current'));
    const cntEl = document.getElementById('wa-inchat-search-count');
    if (!tokens.length) { if (cntEl) cntEl.textContent = ''; fid.waChatSearchIdx = 0; return; }
    const curCust = selectedCustomer();
    const byId = new Map();
    const byWa = new Map();
    if (curCust && Array.isArray(data.messages[curCust.id])) {
      for (const m of data.messages[curCust.id]) {
        if (m?.id) byId.set(String(m.id), m);
        if (m?.wa) byWa.set(String(m.wa), m);
      }
    }
    const hits = list.filter(el => {
      const m = (el.dataset.msgId && byId.get(el.dataset.msgId)) || (el.dataset.waId && byWa.get(el.dataset.waId)) || null;
      if (m && curCust && typeof lcMsgMatchesTokens === 'function') {
        if (lcMsgMatchesTokens(curCust, m, tokens)) return true;
      }
      const txt = (el.textContent || '').toLowerCase();
      return tokens.every(t => txt.includes(t));
    });
    if (!hits.length) { if (cntEl) cntEl.textContent = '0 / 0'; return; }
    hits.forEach(el => el.classList.add('wa-search-hit'));
    let idx = -1;
    if (target && (target.id || target.wa)) {
      idx = hits.findIndex(el => (target.id && el.dataset.msgId === target.id) || (target.wa && el.dataset.waId === target.wa));
    }
    if (idx < 0) {
      idx = Number.isInteger(fid.waChatSearchIdx) ? fid.waChatSearchIdx : hits.length - 1;
      if (step) idx = (idx + step + hits.length) % hits.length;
      else idx = Math.max(0, Math.min(idx, hits.length - 1));
    }
    fid.waChatSearchIdx = idx;
    const hitEl = hits[idx];
    hitEl.classList.add('wa-search-current');
    hitEl.scrollIntoView({ behavior: target ? 'auto' : 'smooth', block: 'center' });
    if (target) {
      hitEl.classList.remove('is-flash');
      void hitEl.offsetWidth;
      hitEl.classList.add('is-flash');
      setTimeout(() => hitEl.classList.remove('is-flash'), 1600);
    }
    if (cntEl) cntEl.textContent = `${idx + 1} / ${hits.length}`;
  }

  renderInbox = function() {
    waListMenuClose();
    const scope = myAccounts();
    const c = fid.chatOpen ? selectedCustomer() : null;
    const a = openwaVisibleAccount(ui.account);
    const scopedChats = myCustomers().filter(ch => ui.account === 'all' || ch.account === ui.account);
    const activeChats = scopedChats.filter(ch => !ch.archived);
    const archivedChats = scopedChats.filter(ch => Boolean(ch.archived));
    const scopedDirect = activeChats.filter(ch => !openwaIsGroup(ch));
    const scopedGroups = activeChats.filter(openwaIsGroup);
    const hasChat = scopedChats.length > 0;
    if (!hasChat && fid.waSelectMode) { fid.waSelectMode = false; fid.waChecked.clear(); }
    const replyCount = scopedDirect.filter(lcAwaitingReply).length;
    const followCount = scopedDirect.filter(lcNeedsFollowupNow).length;
    const unreadChats = scopedDirect.filter(ch => ch.unread > 0).length;
    const groupChatCount = scopedGroups.length;
    const groupUnreadChats = scopedGroups.filter(ch => ch.unread > 0).length;
    const starCount = scopedDirect.filter(ch => ch.star).length;
    const visibleList = hasChat ? filteredConversations() : [];
    const visibleUnread = visibleList.filter(ch => ch.unread > 0).length;
    const visibleTags = myTags();
    const tagCounts = new Map();
    for (const t of visibleTags) tagCounts.set(t.id, 0);
    for (const chat of scopedDirect) {
      for (const tid of (chat.tags || [])) if (tagCounts.has(tid)) tagCounts.set(tid, tagCounts.get(tid) + 1);
    }
    const groups = typeof myChatGroups === 'function' ? myChatGroups() : [];
    const groupCounts = new Map();
    for (const g of groups) groupCounts.set(g.id, 0);
    for (const chat of scopedDirect) {
      for (const gid of (chat.groups || [])) if (groupCounts.has(gid)) groupCounts.set(gid, groupCounts.get(gid) + 1);
    }
    const activeGroupId = ui.conversationFilter.startsWith('group:') ? ui.conversationFilter.slice(6) : '';
    const activeTagId = ui.conversationFilter.startsWith('tag:') ? ui.conversationFilter.slice(4) : '';
    const activeTag = activeTagId ? visibleTags.find(t => t.id === activeTagId) : null;
    const sortedGroups = [...groups].sort((x, y) => {
      if (x.id === activeGroupId) return -1;
      if (y.id === activeGroupId) return 1;
      return (groupCounts.get(y.id) || 0) - (groupCounts.get(x.id) || 0);
    });
    const MAX_INLINE_GROUPS = 3;
    const inlineGroups = sortedGroups.slice(0, MAX_INLINE_GROUPS);
    const hiddenGroups = Math.max(0, sortedGroups.length - inlineGroups.length);
    const builtInChips = [
      ['all', '所有', 0],
      ['unread', '未读', unreadChats],
      ['star', '特别关注', starCount],
      ...(groupChatCount ? [['groups', '群组', groupChatCount]] : []),
      ...(replyCount ? [['reply', '待回复', replyCount]] : []),
      ...(followCount ? [['followup', '待跟进', followCount]] : []),
    ].map(([id, label, count]) => `<button type="button" class="fid-wa-filter-chip${ui.conversationFilter === id ? ' active' : ''}" data-action="conversationFilter" data-id="${id}" aria-pressed="${ui.conversationFilter === id}">${label}${count ? `<b>${count}</b>` : ''}${id === 'groups' && groupUnreadChats ? `<i class="wa-chip-unread-dot" aria-label="${groupUnreadChats} 个群有未读" title="${groupUnreadChats} 个群有未读"></i>` : ''}</button>`).join('');
    const tagMenuChip = activeTag
      ? `<button type="button" class="fid-wa-filter-chip is-tag-filter active" id="wa-tag-filter-btn" data-action="waTagMenuToggle" aria-haspopup="menu" aria-expanded="false" title="当前按标签筛选：${esc(activeTag.name)}"><span class="wa-list-dot ${esc(activeTag.color || 'blue')}"></span><span class="wa-filter-name">${esc(activeTag.name)}</span>${tagCounts.get(activeTag.id) ? `<b>${tagCounts.get(activeTag.id)}</b>` : ''}</button>`
      : (visibleTags.length ? `<button type="button" class="fid-wa-filter-chip is-tag-filter" id="wa-tag-filter-btn" data-action="waTagMenuToggle" aria-haspopup="menu" aria-expanded="false" title="按标签筛选">${icon('Tag')}<span>标签</span></button>` : '');
    const groupChips = inlineGroups.map(g => {
      const key = 'group:' + g.id;
      const cnt = groupCounts.get(g.id) || 0;
      const active = ui.conversationFilter === key;
      return `<button type="button" class="fid-wa-filter-chip is-group${active ? ' active' : ''}" data-action="conversationFilter" data-id="${esc(key)}" aria-pressed="${active}" title="列表：${esc(g.name)}"><span class="wa-list-dot ${esc(g.color || 'crimson')}"></span><span class="wa-filter-name">${esc(g.name)}</span>${cnt ? `<b>${cnt}</b>` : ''}</button>`;
    }).join('');
    const moreChip = `<button type="button" class="fid-wa-filter-chip fid-wa-filter-more${hiddenGroups ? ' has-more' : ''}" id="wa-list-more-btn" data-action="waListMenuToggle" aria-haspopup="menu" aria-expanded="false" title="更多列表与分组">${hiddenGroups ? `<small>+${hiddenGroups}</small>` : ''}${icon('ChevronDown')}</button>`;
    const filterPills = hasChat && ui.conversationFilter !== 'archived'
      ? `<div class="fid-wa-filters" role="group" aria-label="会话筛选">${builtInChips}${groupChips}${tagMenuChip}${moreChip}</div>`
      : '';
    const scopedIds = new Set(scopedChats.map(x => x.id));
    for (const id of [...fid.waChecked]) if (!scopedIds.has(id)) fid.waChecked.delete(id);
    const checkedCount = fid.waChecked.size;
    const allVisibleChecked = visibleList.length > 0 && visibleList.every(x => fid.waChecked.has(x.id));
    const selectBar = fid.waSelectMode && hasChat
      ? `<div class="wa-select-bar" role="region" aria-label="批量选择会话">
          <button type="button" class="wa-select-close" data-action="waExitSelect" aria-label="退出多选" title="退出多选">${icon('X')}</button>
          <span class="wa-select-count">已选 ${checkedCount}</span>
          <button type="button" class="wa-select-all" data-action="waSelectAll">${allVisibleChecked ? '取消全选' : '全选'}</button>
          <button type="button" class="wa-select-add" data-action="waBatchAssignGroup" ${checkedCount ? '' : 'disabled'} title="批量加入列表">${icon('Layers')}<span>列表</span></button>
          <button type="button" class="wa-select-add is-tag" data-action="waBatchAssignTag" ${checkedCount ? '' : 'disabled'} title="批量打标签">${icon('Tag')}<span>标签</span></button>
        </div>`
      : '';
    const archivedStrip = ui.query.trim()
      ? ''
      : (ui.conversationFilter === 'archived'
        ? `<button type="button" class="wa-archived-bar is-active" data-action="conversationFilter" data-id="all">${icon('ArrowLeft')}<span>返回全部对话</span><b>${archivedChats.length}</b></button>`
        : (archivedChats.length ? `<button type="button" class="wa-archived-bar" data-action="conversationFilter" data-id="archived">${icon('Archive')}<span>已归档</span><b>${archivedChats.length}</b></button>` : ''));
    const acctSelect = `<select class="fid-select fid-wa-select${scope.length <= 1 ? ' is-single' : ''}" id="account-filter" aria-label="按 WhatsApp 账号查看">
      ${option('all', scope.length ? (manager() ? '全部号码' : '全部号码') : '未绑号', ui.account)}
      ${scope.map(ac => option(ac.id, ac.name + (ac.state === 'online' ? '' : ' · ' + openwaState(ac)), ui.account)).join('')}
    </select>`;
    const blank = scope.length
      ? (hasChat ? '选择左侧对话开始沟通' : '当前号码还没有会话') : '扫码绑定后开始聊天';
    const blankBanner = !c ? openwaConnBannerHTML(null) : '';
    const rows = hasChat ? conversationRows() : (scope.length ? '<div class="fid-wa-empty">还没有会话</div>'
      : `<div class="fid-wa-empty">${fidButton('前往号码管理','fidWaTab','Smartphone','tint',fidActionID('numbers'))}</div>`);
    const infoOpen = Boolean(c && fid.waInfoOpen);
    setTimeout(() => {
      if (infoOpen) waHydrateInfoPane(c);
      if (fid.waChatSearchOpen && fid.waChatSearchQuery) {
        const pendingTarget = fid.waPendingJumpMsg || null;
        fid.waPendingJumpMsg = null;
        requestAnimationFrame(() => requestAnimationFrame(() => waApplyInChatSearch(0, pendingTarget)));
      }
    }, 0);
    return `<section class="inbox-page fid-wa"><h1 class="sr-only">会话管理</h1>
      <div class="inbox-layout ${ui.mobileChat&&c?'mobile-chat':'mobile-list'}${infoOpen ? ' is-info-open' : ''}">
        <section class="conversation-pane" aria-label="会话列表"><div class="conversation-top">
          ${lcWakeBannerHTML()}
          <div class="wa-pane-header">
            <div class="wa-pane-title-group">
              <strong class="wa-brand-title">WhatsApp</strong>
              ${scope.length > 1 ? acctSelect : ''}
            </div>
            <div class="wa-pane-head-actions">
              <button type="button" class="wa-head-dot-btn" id="wa-header-more-btn" data-action="waHeaderMenuToggle" data-unread="${visibleUnread}" data-archived="${archivedChats.length}" aria-label="更多操作" title="更多操作">${icon('EllipsisVertical')}</button>
              <button type="button" class="wa-new-chat-circle" data-action="addCustomer" aria-label="新建聊天" title="新建聊天" ${scope.length ? '' : 'disabled'}>${icon('Plus')}</button>
            </div>
          </div>
          <div class="wa-search-pill">
            ${icon('Search')}
            <input class="fid-wa-search" id="conversation-search" aria-label="搜索会话与聊天内容" placeholder="搜索姓名、号码或聊天内容" value="${esc(ui.query)}" ${hasChat?'':'disabled'}>
            <button type="button" class="wa-search-clear" id="wa-search-clear-btn" data-action="waClearSearch" aria-label="清空搜索" title="清空搜索"${ui.query ? '' : ' hidden'}>${icon('X')}</button>
          </div>
          ${filterPills}
          ${selectBar}
          ${!hasChat&&a&&a.state!=='online'?`<div class="openwa-empty-action">${fidButton(a.state==='reconnect'?'重新连接':'扫码绑定','connect','RefreshCw','tint',fidActionID(a.id))}</div>`:''}
        </div><div class="conversation-list" id="conversation-list">${archivedStrip}${rows}</div><div class="wa-pane-resizer" id="wa-pane-resizer" role="separator" aria-orientation="vertical" aria-label="调整会话列表宽度" title="拖动调整会话列表宽度（双击恢复默认）"></div></section>
        ${c?chatHTML(c):`<section class="chat-pane fid-chat-blank">${blankBanner}<div>${icon('MessageCircle')}<span>${blank}</span><small>客户给你的号码发消息后，会话会显示在这里</small></div></section>`}
        ${waInfoPaneHTML(c)}
        ${toolsRailHTML(c)}
      </div></section>`;
  };

  // ---- sending ----
  // Confirmed failures (WA ack -1, send-refused, not-connected, request-conflict) never delivered the message, or
  // already closed out the old idempotency row on the server: mint a fresh requestId and drop the dead WA id and
  // locked target so Retry performs a genuine new send (using the latest c.waChat, e.g. @lid). Ambiguous 'unknown'
  // outcomes keep the original requestId and locked target (m.to) so Retry stays idempotent and never double-sends.
  function openwaPrepareResend(m) {
    if (!openwaCanResend(m)) return false;
    if (m.status === 'failed') {
      m.request = nextId('r');
      delete m.wa;
      delete m.to;
    }
    delete m.error;
    m.status = 'sending';
    return true;
  }

  // One press of the send button is one request: repeating it with the same id never sends twice.
  async function openwaDeliver(c, message) {
    const digits = fidPhoneDigits(c.phone);
    const to = message.to || c.waChat || (digits.length >= 7 ? digits + '@c.us' : '');
    if (to) message.to = to;
    const answer = to
      ? await openwaCall('POST', 'send', {
          account: c.account,
          to,
          text: message.text,
          requestId: message.request,
          ...(message.quoted?.id ? { quotedMessageId: message.quoted.id } : {}),
        })
      : { status: 400, body: { error: 'no-number' } };
    const list = data.messages[c.id] || [];
    if (answer.status === 200) {
      // The feed may have brought the same message first: keep this one and what the feed learned about it.
      const twin = list.find(m => m !== message && m.wa === answer.body.messageId);
      if (twin) data.messages[c.id] = list.filter(m => m !== twin);
      const sentAt = openwaAfterHandoffAt(list, answer.body.timestamp);
      Object.assign(message, { wa: answer.body.messageId, at: sentAt, time: openwaClock(sentAt), status: twin?.status || (message.status === 'sending' ? 'sent' : message.status) });
      delete message.error;
      delete message.to;
      const nextList = data.messages[c.id] || [];
      nextList.sort((x, y) => (x.at || 0) - (y.at || 0));
      if (nextList.at(-1) === message) Object.assign(c, { preview: message.text, last: message.time, lastAt: message.at });
      openwaLearnChatFromSend(c, answer.body.messageId);
    } else {
      const errCode = answer.body?.error || 'network';
      const open = answer.status === 0 || answer.status === 502 || errCode === 'outcome-unknown';
      Object.assign(message, { status: open ? 'unknown' : 'failed', error: errCode });
      if (!open) delete message.to;
      toast(open ? '发送结果待确认，可稍后在消息旁重试。'
        : errCode === 'quoted-message-unavailable' ? '被引用的早期消息已超出 WhatsApp 缓存窗口，请取消引用后发送。'
        : errCode === 'not-connected' ? '号码未连接，消息没有发出。'
        : errCode === 'no-number' ? '这位客户没有可用的 WhatsApp 号码。'
        : '消息没有发出，可在消息旁重试。');
    }
    persist();
    openwaRefresh();
  }

  // Idempotent direct send used by AI candidate ghost bubbles: uses the caller's sticky requestId so retries
  // after network or outcome-unknown failures hit the exact same server/OpenWA idempotency key and never send twice.
  async function openwaSendDirect(c, { text, requestId, preview = '', zhStale = false, sourceText = '' }) {
    if (!c || !text || !requestId) return { ok: false, error: 'invalid-request', message: '发送内容不能为空。' };
    if (account(c.account)?.state !== 'online') return { ok: false, error: 'not-connected', message: '号码尚未连接，候选气泡已保留。' };
    const digits = fidPhoneDigits(c.phone);
    if (!c.waChat && digits.length < 7) return { ok: false, error: 'no-number', message: '这位客户没有可用的 WhatsApp 号码。' };
    const activeReply = openwaReplyMap.get(c.id) || null;
    const answer = await openwaCall('POST', 'send', {
      account: c.account,
      to: c.waChat || digits + '@c.us',
      text,
      requestId,
      ...(activeReply?.id ? { quotedMessageId: activeReply.id } : {}),
    });
    if (answer.status !== 200) {
      const open = answer.status === 0 || answer.status === 502 || answer.body?.error === 'outcome-unknown';
      const errCode = answer.body?.error || 'network';
      const list = data.messages[c.id] || [];
      const already = list.find(m => m.side === 'out' && m.request === requestId && m.wa);
      if (already) {
        if (preview && !zhStale) {
          already.translated = preview;
          already.translatedTo = aiSettings().readLanguage;
        }
        if (sourceText && draft(c).text.trim() === sourceText) ui.drafts[c.id] = { text: '', translated: '', source: '' };
        persist();
        return { ok: true, message: already, reconciled: true };
      }
      const message = open ? '发送结果待确认。可再点「发送」沿用同一幂等单号重试，不会重复发出。'
        : errCode === 'quoted-message-unavailable' ? '被引用的早期消息已超出 WhatsApp 缓存窗口，请取消引用后发送。'
        : errCode === 'not-connected' ? '号码未连接，消息没有发出。'
        : errCode === 'request-conflict' ? '内容已变更，请重新点击「发送」。'
        : '消息没有发出，可稍后再点「发送」重试。';
      return { ok: false, error: errCode, open, message };
    }
    const sent = answer.body;
    const list = data.messages[c.id] ??= conversationMessages(c);
    let message = list.find(m => m.wa === sent.messageId) || list.find(m => m.side === 'out' && m.request === requestId);
    if (!message) {
      const sentAt = openwaAfterHandoffAt(list, sent.timestamp);
      message = { id: nextId('m'), side: 'out', text, time: openwaClock(sentAt), at: sentAt, wa: sent.messageId, request: requestId, status: 'sent', ...(activeReply ? { quoted: { id: activeReply.id, localId: activeReply.localId, side: activeReply.side, sender: activeReply.sender, body: activeReply.body } } : {}) };
      list.push(message);
      list.sort((x, y) => (x.at || 0) - (y.at || 0));
    } else {
      const order = ['sending', 'unknown', 'failed', 'sent', 'delivered', 'read', 'played'];
      const nextStatus = order.indexOf(message.status) > order.indexOf('sent') ? message.status : 'sent';
      Object.assign(message, { text, wa: sent.messageId, at: openwaAfterHandoffAt(list, sent.timestamp || message.at), request: requestId, status: nextStatus, ...(activeReply && !message.quoted ? { quoted: { id: activeReply.id, localId: activeReply.localId, side: activeReply.side, sender: activeReply.sender, body: activeReply.body } } : {}) });
    }
    openwaLearnChatFromSend(c, sent.messageId);
    if (activeReply) openwaReplyMap.delete(c.id);
    if (preview && !zhStale) {
      message.translated = preview;
      message.translatedTo = aiSettings().readLanguage;
    } else {
      for (const field of ['translatedTo', 'translated']) delete message[field];
    }
    if (list.at(-1) === message) Object.assign(c, { preview: text, translation: '', last: message.time, lastAt: message.at });
    c.unread = 0;
    if (c.lastReaction?.unread) c.lastReaction = { ...c.lastReaction, unread: false };
    if (sourceText && draft(c).text.trim() === sourceText) ui.drafts[c.id] = { text: '', translated: '', source: '' };
    persist();
    if (!message.translated && !message.translatedTo) aiTranslateInbound(c, message);
    return { ok: true, message };
  }

  // ---- sending files ----
  // Files can be attached to a conversation, ten at most: with the "+" button, by pasting them into the message
  // box, or by dropping them on the conversation. They go out one after the other, each as a message of its own
  // — the way WhatsApp itself sends several files — and the first one carries what is in the message box as its
  // caption. A file stays attached until the server says it was sent: pressing send again goes on where the row
  // stopped and repeats the same request for the file whose outcome was open, which never sends twice. The files
  // live in this page only: after a reload nothing is attached.
  const OPENWA_FILE_MAX = 16 * 1024 * 1024;
  const OPENWA_FILES_MAX = 10;
  const OPENWA_CAPTION_MAX = 1024;
  // Pictures the browser can show are shown small beside the name of the file.
  const OPENWA_FILE_SHOWN = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
  // For each conversation: the files that wait, in the order they were added, and whether they are on their way.
  // The baseline's label of an attachment says how many there are; it is what enables the send button.
  const openwaFiles = new Map();
  const openwaFilesLabel = count => `${count} 个文件`;
  for (const id of Object.keys(ui.attachments)) delete ui.attachments[id];
  const openwaFileSize = bytes => bytes < 1024 * 1024 ? Math.max(1, Math.round(bytes / 1024)) + ' KB' : (bytes / 1024 / 1024).toFixed(1) + ' MB';
  function openwaAttachButton() {
    return `<button class="icon-button" type="button" data-action="openwaAttach" aria-label="添加文件" title="添加图片、视频、音频或文件，也可以粘贴或拖到会话里；一次最多 ${OPENWA_FILES_MAX} 个">${icon('Plus')}</button><input type="file" id="openwa-file" multiple hidden>`;
  }

  // ---- Emoji picker, WhatsApp unified message menu & message actions ----
  const OPENWA_EMOJI_RECENT_KEY = 'wa-scrm-recent-emoji-v1';
  const OPENWA_EMOJI_TONE_KEY = 'wa-scrm-emoji-tone-v1';
  const OPENWA_SKIN_TONES = ['\u{1F3FB}', '\u{1F3FC}', '\u{1F3FD}', '\u{1F3FE}', '\u{1F3FF}'];
  const OPENWA_TONE_SWATCHES = [
    [0, '默认肤色', '#ffcc22'],
    [1, '浅肤色', '#fadcbc'],
    [2, '偏浅肤色', '#e0bb95'],
    [3, '中等肤色', '#bf8f68'],
    [4, '偏深肤色', '#9b643d'],
    [5, '深肤色', '#594539'],
  ];
  const OPENWA_QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
  const OPENWA_EDIT_WINDOW_MS = 15 * 60 * 1000;
  const OPENWA_MSG_SELECT_MAX = 30;
  const openwaReplyMap = new Map();
  const openwaPinCycle = new Map();
  const openwaMsgSelect = { active: false, customerId: '', ids: new Set() };
  function openwaIsMsgSelectMode(c) {
    return Boolean(openwaMsgSelect.active && c && openwaMsgSelect.customerId === c.id);
  }
  function openwaMsgRowClass(c, m) {
    if (!openwaIsMsgSelectMode(c) || !m) return '';
    return openwaMsgSelect.ids.has(m.id) ? ' is-msg-selected' : (m.revoked ? ' is-msg-unselectable' : '');
  }
  function openwaMsgCheckHTML(c, m) {
    if (!openwaIsMsgSelectMode(c) || !m) return '';
    const checked = openwaMsgSelect.ids.has(m.id);
    const disabled = Boolean(m.revoked);
    return `<span class="wa-msg-check-wrap" aria-hidden="true"><span class="wa-msg-check${checked ? ' checked' : ''}${disabled ? ' is-disabled' : ''}">${checked ? icon('Check') : ''}</span></span>`;
  }
  function openwaSelectedMessages(c) {
    if (!c || !openwaIsMsgSelectMode(c)) return [];
    return (data.messages[c.id] || [])
      .filter(m => m && !m.revoked && m.type !== 'handoff' && m.side !== 'sys' && openwaMsgSelect.ids.has(m.id))
      .sort((a, b) => (a.at || 0) - (b.at || 0));
  }
  function openwaMsgSelectBarHTML(c) {
    const picked = openwaSelectedMessages(c);
    const count = picked.length;
    const waCount = picked.filter(m => Boolean(m.wa) && !openwaIsLegacyMsg(c, m)).length;
    const copyCount = picked.filter(m => Boolean(openwaCopyableText(c, m))).length;
    return `<div class="wa-msg-select-bar" role="region" aria-label="多选消息操作栏">
      <div class="wa-msg-sel-left">
        <button type="button" class="icon-button wa-msg-sel-close" data-wa-sel-exit="1" aria-label="取消多选" title="取消多选 (Esc)">${icon('X')}</button>
        <span class="wa-msg-sel-count" id="wa-msg-sel-count">已选 ${count} 项</span>
      </div>
      <div class="wa-msg-sel-actions">
        <button type="button" class="icon-button wa-msg-sel-btn" data-wa-sel-act="star" aria-label="星标所选消息" title="星标 / 取消星标"${!waCount ? ' disabled' : ''}>${icon('Star')}</button>
        <button type="button" class="icon-button wa-msg-sel-btn" data-wa-sel-act="copy" aria-label="复制所选文字" title="复制所选文字"${!copyCount ? ' disabled' : ''}>${icon('Copy')}</button>
        <button type="button" class="icon-button wa-msg-sel-btn is-danger" data-wa-sel-act="delete" aria-label="删除所选消息" title="删除所选消息"${!count ? ' disabled' : ''}>${icon('Trash2')}</button>
        <button type="button" class="wa-msg-sel-fwd" data-wa-sel-act="forward" aria-label="转发所选消息" title="转发所选消息"${!waCount ? ' disabled' : ''}>${icon('Forward')}<span>转发</span></button>
      </div>
    </div>`;
  }
  function openwaSyncMsgSelectBar(c) {
    const bar = $('.wa-msg-select-bar');
    if (!bar || !c) return;
    const picked = openwaSelectedMessages(c);
    const count = picked.length;
    const waCount = picked.filter(m => Boolean(m.wa) && !openwaIsLegacyMsg(c, m)).length;
    const copyCount = picked.filter(m => Boolean(openwaCopyableText(c, m))).length;
    const cntEl = $('#wa-msg-sel-count');
    if (cntEl) cntEl.textContent = `已选 ${count} 项`;
    const starBtn = bar.querySelector('[data-wa-sel-act="star"]');
    const copyBtn = bar.querySelector('[data-wa-sel-act="copy"]');
    const delBtn = bar.querySelector('[data-wa-sel-act="delete"]');
    const fwdBtn = bar.querySelector('[data-wa-sel-act="forward"]');
    if (starBtn) starBtn.disabled = !waCount;
    if (copyBtn) copyBtn.disabled = !copyCount;
    if (delBtn) delBtn.disabled = !count;
    if (fwdBtn) fwdBtn.disabled = !waCount;
  }
  function openwaEnterMsgSelect(c, initialMsg = null) {
    if (!c) return;
    openwaReactBarClose();
    openwaReactDetailClose();
    openwaEmojiClose();
    openwaMsgSelect.active = true;
    openwaMsgSelect.customerId = c.id;
    openwaMsgSelect.ids.clear();
    if (initialMsg && !initialMsg.revoked) openwaMsgSelect.ids.add(initialMsg.id);
    openwaRefresh();
  }
  function openwaExitMsgSelect(shouldRefresh = true) {
    if (!openwaMsgSelect.active) return;
    openwaMsgSelect.active = false;
    openwaMsgSelect.customerId = '';
    openwaMsgSelect.ids.clear();
    if (shouldRefresh) openwaRefresh();
  }
  function openwaToggleMsgSelect(c, m, rowEl) {
    if (!c || !m || m.revoked || !openwaIsMsgSelectMode(c)) return;
    let checked;
    if (openwaMsgSelect.ids.has(m.id)) {
      openwaMsgSelect.ids.delete(m.id);
      checked = false;
    } else {
      if (openwaMsgSelect.ids.size >= OPENWA_MSG_SELECT_MAX) return toast(`单次最多同时选择 ${OPENWA_MSG_SELECT_MAX} 条消息。`);
      openwaMsgSelect.ids.add(m.id);
      checked = true;
    }
    if (rowEl) {
      rowEl.classList.toggle('is-msg-selected', checked);
      const box = rowEl.querySelector('.wa-msg-check');
      if (box) {
        box.classList.toggle('checked', checked);
        box.innerHTML = checked ? icon('Check') : '';
        paintIcons(box);
      }
    }
    openwaSyncMsgSelectBar(c);
  }
  async function openwaBatchStar(c, list) {
    const waMsgs = list.filter(m => m && m.wa && !m.revoked && !openwaIsLegacyMsg(c, m));
    if (!waMsgs.length) return toast('所选消息无法添加星标。');
    if (account(c.account)?.state !== 'online') return toast('号码尚未连接，暂时无法操作星标。');
    const targetStar = !waMsgs.every(m => Boolean(m.starred));
    const todo = waMsgs.filter(m => Boolean(m.starred) !== targetStar);
    let okCount = 0;
    for (const m of todo) {
      const answer = await openwaCall('POST', 'message/star', { account: c.account, chat: c.waChat, id: m.wa, star: targetStar });
      if (answer.status === 200) {
        if (targetStar) m.starred = true;
        else delete m.starred;
        okCount += 1;
      }
    }
    openwaExitMsgSelect(false);
    persist();
    openwaRefresh();
    if (!okCount) return toast('星标操作未成功，请重试。');
    toast(targetStar ? `已为 ${okCount} 条消息添加星标。` : `已取消 ${okCount} 条消息的星标。`);
  }
  function openwaCopyFallback(text) {
    try {
      const host = document.querySelector('dialog[open]') || document.body;
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;pointer-events:none;';
      host.appendChild(ta);
      ta.focus({ preventScroll: true });
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }
  function openwaCopyText(text, okMsg = '已复制消息文字。', failMsg = '复制失败，请手动选中复制。') {
    if (!text) return;
    if (window.isSecureContext && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(
        () => toast(okMsg),
        () => toast(openwaCopyFallback(text) ? okMsg : failMsg)
      );
      return;
    }
    toast(openwaCopyFallback(text) ? okMsg : failMsg);
  }
  function openwaBatchCopy(c, list) {
    const parts = list.map(m => openwaCopyableText(c, m)).filter(Boolean);
    if (!parts.length) return toast('所选消息没有可复制的文字内容。');
    const joined = parts.join('\n\n');
    openwaCopyText(joined, `已复制 ${parts.length} 条消息文字。`);
    openwaExitMsgSelect(true);
  }
  function openwaOpenBatchDeleteModal(c, list) {
    if (!c || !list.length) return;
    const canRevokeAll = list.every(m => m.side === 'out' && Boolean(m.wa) && !m.revoked && !['sending', 'failed', 'unknown'].includes(m.status));
    const body = `<div class="modal-body wa-msg-modal-body">
      <p class="wa-msg-modal-sub">${canRevokeAll ? `将为选中的 ${list.length} 条消息执行删除或全部撤回。` : `选中的 ${list.length} 条消息将从你的 SCRM 会话与你的 WhatsApp 中移除，对方仍可看到。`}</p>
      <div class="wa-del-actions">
        ${canRevokeAll ? `<button type="button" class="wa-del-btn is-danger" data-wa-bdel-mode="everyone">为所有人删除（撤回 ${list.length} 条）</button>` : ''}
        <button type="button" class="wa-del-btn${canRevokeAll ? '' : ' is-danger'}" data-wa-bdel-mode="me">为我删除（${list.length} 条）</button>
        <button type="button" class="wa-del-btn is-cancel" data-action="close">取消</button>
      </div>
    </div>`;
    fidDialog(`删除 ${list.length} 条消息？`, body);
    const dlg = $('#dialog');
    dlg.classList.remove('wa-list-dialog');
    dlg.classList.add('wa-msg-dialog');
    for (const btn of dlg.querySelectorAll('[data-wa-bdel-mode]')) {
      btn.addEventListener('click', async () => {
        const forEveryone = btn.dataset.waBdelMode === 'everyone';
        for (const b of dlg.querySelectorAll('[data-wa-bdel-mode]')) b.disabled = true;
        const online = account(c.account)?.state === 'online';
        if (forEveryone && !online) {
          close();
          return toast('号码尚未连接，暂时无法为所有人撤回消息。');
        }
        let okCount = 0;
        const removed = new Set();
        for (const m of list) {
          if (m.wa && c.waChat && online) {
            const answer = await openwaCall('POST', 'message/delete', { account: c.account, chat: c.waChat, id: m.wa, forEveryone });
            if (answer.status !== 200 && (forEveryone || (answer.status !== 404 && answer.status !== 501))) continue;
          }
          if (forEveryone) {
            Object.assign(m, { text: '你撤回了这条消息', revoked: true, translated: '', type: 'text' });
            for (const field of ['file', 'media', 'transcript', 'translatedTo', 'reactions', 'starred', 'pinnedAt', 'pinUntil', 'pinSynced', 'pinPermanent', 'quoted', 'forwarded']) delete m[field];
          } else {
            removed.add(m);
            if (openwaReplyMap.get(c.id)?.localId === m.id) openwaReplyMap.delete(c.id);
          }
          okCount += 1;
        }
        if (removed.size) data.messages[c.id] = (data.messages[c.id] || []).filter(x => !removed.has(x));
        openwaRefreshCustomerLast(c);
        openwaExitMsgSelect(false);
        persist();
        close();
        openwaRefresh();
        if (!okCount) return toast('删除操作未成功，请重试。');
        toast(forEveryone ? `已为所有人撤回 ${okCount} 条消息。` : `已为你删除 ${okCount} 条消息。`);
      });
    }
  }
  function openwaActivePinned(c) {
    if (!c) return [];
    const now = Date.now();
    return (data.messages[c.id] || [])
      .filter(m => m && !m.revoked && m.pinnedAt && (!m.pinUntil || m.pinUntil > now))
      .sort((a, b) => (b.pinnedAt || 0) - (a.pinnedAt || 0))
      .slice(0, 3);
  }
  function openwaPinnedBannerHTML(c) {
    const pinned = openwaActivePinned(c);
    if (!pinned.length) return '';
    const clean = openwaCleanMode();
    const rawIdx = openwaPinCycle.get(c.id) || 0;
    const idx = ((rawIdx % pinned.length) + pinned.length) % pinned.length;
    const cur = pinned[idx];
    const who = cur.side === 'out' ? (clean ? 'You' : '你') : (clean ? openwaCleanName(c.name, c.waName, openwaIsGroup(c) ? '' : c.phone, 'Contact') : (c.name || '客户'));
    const rawPreview = openwaSnippet(c, cur);
    const preview = clean ? openwaCleanPlaceholder(rawPreview, cur) : rawPreview;
    return `<div class="wa-pinned-banner" role="region" aria-label="${clean ? 'Pinned message' : '置顶消息'}">
      <button type="button" class="wa-pinned-jump" data-wa-pin-jump="${esc(cur.id)}" title="${clean ? 'Jump to pinned message' : (pinned.length > 1 ? '点击定位并切换置顶消息' : '点击定位到置顶消息')}">
        <span class="wa-pinned-ico">${icon('Pin')}</span>
        <span class="wa-pinned-text"><strong>${esc(who)}${clean ? ': ' : '：'}</strong>${esc(preview)}</span>
        ${cur.pinPermanent ? `<span class="wa-pinned-perm">${clean ? 'Pinned' : '永久'}</span>` : ''}
        ${pinned.length > 1 ? `<span class="wa-pinned-count">${idx + 1}/${pinned.length}</span>` : ''}
      </button>
      <button type="button" class="wa-pinned-unpin" data-wa-pin-unpin="${esc(cur.id)}" aria-label="取消置顶" title="取消置顶">取消置顶</button>
    </div>`;
  }
  function openwaBlockedBannerHTML(c) {
    if (!c?.blocked) return '';
    if (openwaCleanMode()) {
      return `<div class="wa-blocked-banner" role="status"><span>${icon('Ban')}You blocked this contact.</span><button type="button" class="link" data-action="openwaToggleBlock" data-id="${esc(c.id)}">Unblock</button></div>`;
    }
    return `<div class="wa-blocked-banner" role="status"><span>${icon('Ban')}已拉黑此联系人，对方无法发送新消息。</span><button type="button" class="link" data-action="openwaToggleBlock" data-id="${esc(c.id)}">取消拉黑</button></div>`;
  }
  function openwaCanEdit(m) {
    if (!m || m.side !== 'out' || !m.wa || m.revoked || m.legacyAccount || m.type === 'handoff') return false;
    if (m.type && m.type !== 'text') return false;
    if (['sending', 'failed', 'unknown'].includes(m.status)) return false;
    return Boolean(m.at && Date.now() - m.at <= OPENWA_EDIT_WINDOW_MS);
  }
  function openwaRefreshCustomerLast(c) {
    const list = data.messages[c.id] || [];
    const last = openwaLastRealMessage(list);
    if (last) Object.assign(c, { preview: openwaSnippet(c, last), translation: '', last: last.time || openwaClock(last.at), lastAt: last.at || c.lastAt || 0 });
    else Object.assign(c, { preview: '', translation: '', last: '', lastAt: 0 });
  }
  function openwaJumpToMessage(msgId, waId = '') {
    const box = $('#messages');
    if (!box) return false;
    let row = null;
    if (msgId) {
      for (const el of box.querySelectorAll('.message-row[data-msg-id]')) {
        if (el.dataset.msgId === msgId) { row = el; break; }
      }
    }
    if (!row && waId) {
      for (const el of box.querySelectorAll('.message-row[data-wa-id]')) {
        if (el.dataset.waId === waId) { row = el; break; }
      }
    }
    if (!row) {
      toast('原消息不在当前已加载的聊天记录中。');
      return false;
    }
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    row.classList.remove('is-flash');
    void row.offsetWidth;
    row.classList.add('is-flash');
    setTimeout(() => row.classList.remove('is-flash'), 1600);
    return true;
  }
  function openwaStartReply(c, m) {
    if (!c || !m || !m.wa || m.revoked) return;
    openwaReplyMap.set(c.id, {
      id: m.wa,
      localId: m.id,
      side: m.side,
      sender: m.side === 'out' ? '你' : (openwaIsGroup(c) ? (openwaSenderLabel(m) || c.name || '群成员') : (c.name || '客户')),
      body: openwaSnippet(c, m).slice(0, 240),
    });
    openwaShowFile(c);
    $('#composer-text')?.focus({ preventScroll: true });
  }
  function openwaCancelReply(c = selectedCustomer()) {
    if (!c || !openwaReplyMap.has(c.id)) return;
    openwaReplyMap.delete(c.id);
    openwaShowFile(c);
    $('#composer-text')?.focus({ preventScroll: true });
  }
  function openwaAddMessageToNotes(c, m) {
    const text = openwaCopyableText(c, m);
    if (!c || !text) return toast('这条消息没有可添加到备注的文字内容。');
    const prev = String(c.notes || '');
    c.notes = prev ? `${prev}\n${text}` : text;
    if (typeof addActivity === 'function') addActivity(c.id, `将消息加入客户备注：${text.slice(0, 40)}${text.length > 40 ? '…' : ''}`);
    persist();
    openwaRefresh();
    toast('已将文字添加到客户备注。', () => {
      c.notes = prev;
      persist();
      openwaRefresh();
    });
  }
  async function openwaStarMessage(c, m, star) {
    if (!c || !m || m.revoked) return;
    if (!c.waChat || !m.wa) return toast('这条消息尚未关联 WhatsApp 消息 ID，无法添加星标。');
    if (account(c.account)?.state !== 'online') return toast('号码尚未连接，暂时无法操作星标。');
    const prev = Boolean(m.starred);
    if (star) m.starred = true;
    else delete m.starred;
    persist();
    openwaRefresh();
    const answer = await openwaCall('POST', 'message/star', { account: c.account, chat: c.waChat, id: m.wa, star: Boolean(star) });
    if (answer.status !== 200) {
      if (prev) m.starred = true;
      else delete m.starred;
      persist();
      openwaRefresh();
      return toast(openwaProblem(answer));
    }
    toast(star ? '已添加星标消息。' : '已取消星标消息。');
  }
  async function openwaUnpinMessage(c, m) {
    if (!c || !m) return;
    const synced = m.pinSynced !== false;
    if (synced && c.waChat && m.wa && account(c.account)?.state === 'online') {
      const answer = await openwaCall('POST', 'message/unpin', { account: c.account, chat: c.waChat, id: m.wa });
      if (answer.status !== 200 && answer.status !== 501 && answer.status !== 404) return toast(openwaProblem(answer));
    }
    delete m.pinnedAt;
    delete m.pinUntil;
    delete m.pinSynced;
    delete m.pinPermanent;
    persist();
    openwaRefresh();
    toast('已取消置顶消息。');
  }
  function openwaOpenPinModal(c, m) {
    if (!c || !m || !m.wa || m.revoked) return;
    if (account(c.account)?.state !== 'online') return toast('号码尚未连接，暂时无法置顶消息。');
    const preview = openwaSnippet(c, m);
    const body = `<form id="wa-pin-form" class="wa-msg-modal-form" novalidate>
      <div class="modal-body wa-msg-modal-body">
        <p class="wa-msg-modal-sub">你可以随时取消置顶</p>
        <div class="wa-msg-modal-preview">${esc(preview)}</div>
        <div class="wa-pin-options" role="radiogroup" aria-label="选择置顶时长">
          <label class="wa-pin-opt"><input type="radio" name="duration" value="86400"><span><strong>24 小时</strong><small>适合临时地址、验证码或当日报价</small></span></label>
          <label class="wa-pin-opt"><input type="radio" name="duration" value="604800" checked><span><strong>7 天</strong><small>WhatsApp 默认置顶时长</small></span></label>
          <label class="wa-pin-opt"><input type="radio" name="duration" value="2592000"><span><strong>30 天</strong><small>适合阶段性订单号或收款约定</small></span></label>
          <label class="wa-pin-opt"><input type="radio" name="duration" value="0"><span><strong>永久</strong><small>SCRM 永久置顶直到手动取消 · WhatsApp 端按最长 30 天同步</small></span></label>
        </div>
      </div>
      <div class="modal-footer wa-msg-modal-foot">
        <button type="button" class="wa-list-cancel" data-action="close">取消</button>
        <button type="submit" class="wa-list-done" id="wa-pin-submit">置顶</button>
      </div>
    </form>`;
    fidDialog('选择消息置顶时长', body);
    const dlg = $('#dialog');
    dlg.classList.remove('wa-list-dialog');
    dlg.classList.add('wa-msg-dialog');
    const form = $('#wa-pin-form');
    form?.addEventListener('submit', async e => {
      e.preventDefault();
      e.stopPropagation();
      const checkedVal = form.querySelector('input[name="duration"]:checked')?.value;
      const dur = checkedVal === undefined ? 604800 : Number(checkedVal);
      const btn = $('#wa-pin-submit');
      if (btn) { btn.disabled = true; btn.textContent = '置顶中…'; }
      const answer = await openwaCall('POST', 'message/pin', { account: c.account, chat: c.waChat, id: m.wa, durationSeconds: dur });
      if (answer.status !== 200 && answer.status !== 501) {
        if (btn) { btn.disabled = false; btn.textContent = '置顶'; }
        return toast(openwaProblem(answer));
      }
      const now = Date.now();
      m.pinnedAt = now;
      if (dur === 0) {
        delete m.pinUntil;
        m.pinPermanent = true;
      } else {
        m.pinUntil = now + dur * 1000;
        delete m.pinPermanent;
      }
      m.pinSynced = answer.status === 200;
      const active = (data.messages[c.id] || []).filter(x => x && !x.revoked && x.pinnedAt && (!x.pinUntil || x.pinUntil > now)).sort((a, b) => b.pinnedAt - a.pinnedAt);
      for (const extra of active.slice(3)) {
        delete extra.pinnedAt;
        delete extra.pinUntil;
        delete extra.pinSynced;
        delete extra.pinPermanent;
      }
      openwaPinCycle.set(c.id, 0);
      persist();
      close();
      openwaRefresh();
      if (dur === 0) {
        toast(answer.status === 200 ? '已永久置顶消息（SCRM 永久保留，WhatsApp 端已同步最长 30 天）。' : '已在本会话永久置顶消息（当前 WhatsApp 引擎暂不支持云端置顶）。');
      } else {
        toast(answer.status === 200 ? '已置顶消息（已同步到 WhatsApp）。' : '已在本会话置顶消息（当前 WhatsApp 引擎暂不支持云端置顶）。');
      }
    });
  }
  function openwaOpenForwardModal(c, input) {
    const msgs = (Array.isArray(input) ? input : [input])
      .filter(x => x && x.wa && !x.revoked && !openwaIsLegacyMsg(c, x))
      .sort((a, b) => (a.at || 0) - (b.at || 0));
    if (!c || !msgs.length) return toast('请选择可转发的消息。');
    if (account(c.account)?.state !== 'online') return toast('号码尚未连接，暂时无法转发消息。');
    const peers = myCustomers()
      .filter(x => x.account === c.account && (x.waChat || fidPhoneDigits(x.phone).length >= 7))
      .sort((a, b) => Number(b.id === c.id) - Number(a.id === c.id) || (b.lastAt || 0) - (a.lastAt || 0));
    if (!peers.length) return toast('当前号码下没有可转发的会话。');
    const preview = msgs.length === 1
      ? `<span>转发内容：</span>${esc(openwaSnippet(c, msgs[0]))}`
      : `<span>已选 ${msgs.length} 条消息（按时间顺序逐条转发）：</span>${esc(openwaSnippet(c, msgs[0]))} 等 ${msgs.length} 条`;
    const rowsHTML = peers.map(p => {
      const targetChat = p.waChat || (fidPhoneDigits(p.phone) + '@c.us');
      const searchKey = `${p.name || ''} ${p.phone || ''}`.toLowerCase();
      return `<label class="wa-fwd-row" data-fwd-search="${esc(searchKey)}">
        <input type="checkbox" class="wa-list-check wa-fwd-check" name="targets" value="${esc(targetChat)}" data-cid="${esc(p.id)}">
        ${avatar(p, 'small')}
        <span class="wa-fwd-info"><strong>${esc(p.name)}${p.id === c.id ? ' <em>当前会话</em>' : ''}</strong><small>${esc(p.phone || targetChat)}</small></span>
      </label>`;
    }).join('');
    const body = `<form id="wa-fwd-form" class="wa-msg-modal-form" novalidate>
      <div class="modal-body wa-msg-modal-body">
        <div class="wa-msg-modal-preview">${preview}</div>
        <div class="wa-list-search-wrap"><input class="fid-input wa-list-search" id="wa-fwd-search" placeholder="搜索联系人姓名或号码" aria-label="搜索转发目标"></div>
        <div class="wa-fwd-list" id="wa-fwd-list">${rowsHTML}</div>
        <div class="wa-fwd-hint" id="wa-fwd-hint">选择要转发的会话（单次最多 5 个）</div>
      </div>
      <div class="modal-footer wa-msg-modal-foot">
        <span class="wa-fwd-count" id="wa-fwd-count">已选 0/5</span>
        <div class="wa-list-footer-actions">
          <button type="button" class="wa-list-cancel" data-action="close">取消</button>
          <button type="submit" class="wa-list-done" id="wa-fwd-submit" disabled>${icon('Forward')}<span>转发</span></button>
        </div>
      </div>
    </form>`;
    fidDialog(msgs.length > 1 ? `转发 ${msgs.length} 条消息` : '转发消息', body);
    const dlg = $('#dialog');
    dlg.classList.remove('wa-list-dialog');
    dlg.classList.add('wa-msg-dialog');
    paintIcons(dlg);
    const form = $('#wa-fwd-form');
    const search = $('#wa-fwd-search');
    const countEl = $('#wa-fwd-count');
    const submitBtn = $('#wa-fwd-submit');
    const syncFwd = () => {
      const checks = [...form.querySelectorAll('.wa-fwd-check')];
      const picked = checks.filter(box => box.checked);
      if (countEl) countEl.textContent = `已选 ${picked.length}/5`;
      if (submitBtn) submitBtn.disabled = picked.length === 0;
      for (const box of checks) box.disabled = !box.checked && picked.length >= 5;
    };
    search?.addEventListener('input', () => {
      const q = search.value.trim().toLowerCase();
      for (const row of form.querySelectorAll('.wa-fwd-row')) row.hidden = Boolean(q && !row.dataset.fwdSearch.includes(q));
    });
    form?.addEventListener('change', syncFwd);
    form?.addEventListener('submit', async e => {
      e.preventDefault();
      e.stopPropagation();
      const pickedBoxes = [...form.querySelectorAll('.wa-fwd-check:checked')];
      const targets = pickedBoxes.map(box => box.value);
      const targetCids = pickedBoxes.map(box => box.dataset.cid).filter(Boolean);
      if (!targets.length || targets.length > 5) return;
      const jumpTarget = customer(targetCids[targetCids.length - 1]);
      // Align with WhatsApp Web: close the modal & exit multi-select immediately and jump into the target chat.
      openwaExitMsgSelect(false);
      close();
      if (jumpTarget) {
        if (ui.account !== 'all' && ui.account !== jumpTarget.account) ui.account = jumpTarget.account;
        Object.assign(ui, { customer: jumpTarget.id, query: '', conversationFilter: 'all', mobileChat: true });
        fid.waTab = 'chat';
        fid.chatOpen = true;
        jumpTarget.unread = 0;
      }
      render();
      requestAnimationFrame(openwaShowEnd);
      toast(msgs.length > 1 ? `正在转发 ${msgs.length} 条消息…` : '正在转发消息…');
      const answer = await openwaCall('POST', 'forward', { account: c.account, fromChat: c.waChat, toChats: targets, ids: msgs.map(x => x.wa) });
      if (answer.status !== 200) return toast(openwaProblem(answer));
      const okCount = Array.isArray(answer.body?.results) ? answer.body.results.filter(r => r.ok).length : targets.length;
      if (selectedCustomer() === jumpTarget) requestAnimationFrame(openwaShowEnd);
      toast(msgs.length > 1
        ? `已将 ${msgs.length} 条消息转发给${targets.length === 1 && jumpTarget ? `「${jumpTarget.name}」` : ` ${okCount} 个会话`}。`
        : (targets.length === 1 && jumpTarget ? `已转发给「${jumpTarget.name}」。` : `已成功转发 ${okCount}/${targets.length} 个会话。`));
    });
    search?.focus();
  }
  function openwaOpenEditModal(c, m) {
    if (!c || !openwaCanEdit(m)) return toast('仅支持编辑 15 分钟内自己发出的文字消息。');
    if (account(c.account)?.state !== 'online') return toast('号码尚未连接，暂时无法编辑消息。');
    const body = `<form id="wa-edit-form" class="wa-msg-modal-form" novalidate>
      <div class="modal-body wa-msg-modal-body">
        <p class="wa-msg-modal-sub">发送后 15 分钟内可修改文字内容，对方将看到「已编辑」标记。</p>
        <textarea class="fid-input wa-edit-textarea" id="wa-edit-text" rows="4" maxlength="4096" aria-label="编辑消息内容">${esc(m.text || '')}</textarea>
        <div id="wa-edit-err" class="wa-list-creator-err" role="alert"></div>
      </div>
      <div class="modal-footer wa-msg-modal-foot">
        <button type="button" class="wa-list-cancel" data-action="close">取消</button>
        <button type="submit" class="wa-list-done" id="wa-edit-submit">保存修改</button>
      </div>
    </form>`;
    fidDialog('编辑消息', body);
    const dlg = $('#dialog');
    dlg.classList.remove('wa-list-dialog');
    dlg.classList.add('wa-msg-dialog');
    const form = $('#wa-edit-form'), ta = $('#wa-edit-text'), err = $('#wa-edit-err'), btn = $('#wa-edit-submit');
    ta?.focus();
    try { ta?.setSelectionRange(ta.value.length, ta.value.length); } catch {}
    form?.addEventListener('submit', async e => {
      e.preventDefault();
      e.stopPropagation();
      const next = String(ta?.value || '').trim();
      if (!next) { if (err) err.textContent = '消息内容不能为空。'; ta?.focus(); return; }
      if (next === String(m.text || '').trim()) return close();
      if (err) err.textContent = '';
      if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
      const answer = await openwaCall('POST', 'message/edit', { account: c.account, chat: c.waChat, id: m.wa, text: next });
      if (answer.status !== 200) {
        if (btn) { btn.disabled = false; btn.textContent = '保存修改'; }
        if (err) err.textContent = openwaProblem(answer);
        return;
      }
      Object.assign(m, { text: next, edited: true, translated: '' });
      delete m.translatedTo;
      if ((data.messages[c.id] || []).at(-1) === m) openwaRefreshCustomerLast(c);
      persist();
      close();
      openwaRefresh();
      aiTranslateInbound(c, m);
      toast('消息已编辑。');
    });
  }
  async function openwaDeleteMessage(c, m, forEveryone) {
    if (!c || !m) return;
    const isLegacy = openwaIsLegacyMsg(c, m);
    if (forEveryone && (!m.wa || m.side !== 'out' || m.revoked || isLegacy)) return toast('仅可为所有人撤回自己发出的消息。');
    if (!isLegacy && m.wa && c.waChat && account(c.account)?.state === 'online') {
      const answer = await openwaCall('POST', 'message/delete', { account: c.account, chat: c.waChat, id: m.wa, forEveryone: Boolean(forEveryone) });
      if (answer.status !== 200) {
        if (forEveryone || (answer.status !== 404 && answer.status !== 501)) return toast(openwaProblem(answer));
      }
    } else if (forEveryone) {
      return toast('号码尚未连接，暂时无法为所有人撤回消息。');
    }
    if (forEveryone) {
      Object.assign(m, { text: '你撤回了这条消息', revoked: true, translated: '', type: 'text' });
      for (const field of ['file', 'media', 'transcript', 'translatedTo', 'reactions', 'starred', 'pinnedAt', 'pinUntil', 'pinSynced', 'pinPermanent', 'quoted', 'forwarded']) delete m[field];
      if ((data.messages[c.id] || []).at(-1) === m) openwaRefreshCustomerLast(c);
      persist();
      close();
      openwaRefresh();
      return toast('已为所有人撤回消息。');
    }
    data.messages[c.id] = (data.messages[c.id] || []).filter(x => x !== m);
    if (openwaReplyMap.get(c.id)?.localId === m.id) openwaReplyMap.delete(c.id);
    openwaRefreshCustomerLast(c);
    persist();
    close();
    openwaRefresh();
    toast('已为你删除此消息。');
  }
  function openwaOpenDeleteModal(c, m) {
    if (!c || !m) return;
    const canRevoke = m.side === 'out' && Boolean(m.wa) && !m.revoked && !openwaIsLegacyMsg(c, m) && !['sending', 'failed', 'unknown'].includes(m.status);
    const body = `<div class="modal-body wa-msg-modal-body">
      <p class="wa-msg-modal-sub">${canRevoke ? '你可以为所有人撤回此消息，或仅在自己这边删除。' : '此消息将从你的 SCRM 会话与你的 WhatsApp 中移除，对方仍可看到。'}</p>
      <div class="wa-del-actions">
        ${canRevoke ? '<button type="button" class="wa-del-btn is-danger" data-wa-del-mode="everyone">为所有人删除（撤回）</button>' : ''}
        <button type="button" class="wa-del-btn${canRevoke ? '' : ' is-danger'}" data-wa-del-mode="me">为我删除</button>
        <button type="button" class="wa-del-btn is-cancel" data-action="close">取消</button>
      </div>
    </div>`;
    fidDialog('删除消息？', body);
    const dlg = $('#dialog');
    dlg.classList.remove('wa-list-dialog');
    dlg.classList.add('wa-msg-dialog');
    for (const btn of dlg.querySelectorAll('[data-wa-del-mode]')) {
      btn.addEventListener('click', async () => {
        const mode = btn.dataset.waDelMode;
        for (const b of dlg.querySelectorAll('[data-wa-del-mode]')) b.disabled = true;
        await openwaDeleteMessage(c, m, mode === 'everyone');
      });
    }
  }
  function openwaShowStarred(customerId) {
    const c = customer(customerId) || selectedCustomer();
    if (!c) return toast('请先选择会话。');
    const items = (data.messages[c.id] || []).filter(m => m.starred && !m.revoked).slice().reverse();
    const rows = items.length ? items.map(m => `<div class="wa-starred-row" data-star-msg="${esc(m.id)}">
      <button type="button" class="wa-starred-main" data-wa-star-jump="${esc(m.id)}">
        <div class="wa-starred-meta"><strong>${esc(m.side === 'out' ? '你' : (openwaIsGroup(c) ? (openwaSenderLabel(m) || c.name) : c.name))}</strong><span>${esc(openwaDayLabel(m))} ${esc(openwaTimeLabel(m))}</span></div>
        <div class="wa-starred-text">${esc(openwaSnippet(c, m))}</div>
      </button>
      <button type="button" class="icon-button wa-starred-rm" data-wa-star-rm="${esc(m.id)}" aria-label="取消星标" title="取消星标">${icon('Star')}</button>
    </div>`).join('') : '<div class="wa-starred-empty">此会话暂无星标消息。右键点击消息气泡可快速「添加星标」。</div>';
    fidDialog(`星标消息 · ${c.name}`, `<div class="modal-body wa-msg-modal-body"><div class="wa-starred-list">${rows}</div></div>`, fidButton('关闭', 'close'));
    const dlg = $('#dialog');
    dlg.classList.remove('wa-list-dialog');
    dlg.classList.add('wa-msg-dialog');
    paintIcons(dlg);
    dlg.querySelectorAll('[data-wa-star-jump]').forEach(btn => {
      btn.addEventListener('click', () => {
        const mid = btn.dataset.waStarJump;
        close();
        openwaJumpToMessage(mid);
      });
    });
    dlg.querySelectorAll('[data-wa-star-rm]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const m = (data.messages[c.id] || []).find(x => x.id === btn.dataset.waStarRm);
        if (!m) return;
        await openwaStarMessage(c, m, false);
        if ($('#dialog').open) openwaShowStarred(c.id);
      });
    });
  }
  const openwaGroupInfoCache = new Map();
  function openwaGroupMemberMap(c) {
    const byPhone = new Map();
    const byAuthor = new Map();
    const a = account(c.account);
    const selfDigits = fidPhoneDigits(a?.number || '');
    for (const x of myCustomers()) {
      if (!x || x.account !== c.account || openwaIsGroup(x)) continue;
      const d = fidPhoneDigits(x.phone || '');
      if (d.length >= 7 && x.name && !byPhone.has(d)) byPhone.set(d, { name: x.name, crm: true, id: x.id });
    }
    for (const m of (data.messages[c.id] || [])) {
      if (!m || m.side !== 'in') continue;
      const nm = String(m.senderName || '').trim();
      if (!nm) continue;
      const d = fidPhoneDigits(m.senderPhone || '');
      if (d.length >= 7 && !byPhone.has(d)) byPhone.set(d, { name: nm, crm: false });
      if (m.author) byAuthor.set(String(m.author), nm);
    }
    return { selfDigits, selfName: a?.name || '当前号码', byPhone, byAuthor };
  }
  function openwaOpenGroupInfo(customerId, { refresh = false } = {}) {
    const c = customer(customerId) || selectedCustomer();
    if (!c || !openwaIsGroup(c)) return;
    if (!c.waChat) return toast('该群聊暂无有效的 WhatsApp 群 ID。');
    const a = account(c.account);
    const cacheKey = `${c.account}:${c.waChat}`;
    const cached = openwaGroupInfoCache.get(cacheKey);
    const showDrawer = (stateObj) => {
      const info = stateObj.info || null;
      const loading = Boolean(stateObj.loading);
      const errMsg = stateObj.error || '';
      const query = String(stateObj.query || '');
      const showAll = Boolean(stateObj.showAll);
      const localMap = openwaGroupMemberMap(c);
      const allMembers = (info?.participants || []).map(p => {
        const num = fidPhoneDigits(p.number || '');
        const isSelf = Boolean(localMap.selfDigits && num && num === localMap.selfDigits);
        const crmHit = num ? localMap.byPhone.get(num) : null;
        const authorHit = p.id ? localMap.byAuthor.get(p.id) : '';
        const displayName = isSelf
          ? localMap.selfName
          : (p.name || crmHit?.name || authorHit || (num ? '+' + num : (p.id ? String(p.id).split('@')[0] : '群成员')));
        const phoneStr = num ? '+' + num : '';
        return { ...p, num, isSelf, isCrm: Boolean(crmHit?.crm && !isSelf), displayName, phoneStr };
      });
      const q = query.trim().toLowerCase();
      const qd = q.replace(/\D/g, '');
      const filtered = q
        ? allMembers.filter(m => m.displayName.toLowerCase().includes(q) || m.phoneStr.toLowerCase().includes(q) || (qd.length >= 3 && m.num.includes(qd)))
        : allMembers;
      const LIMIT = 80;
      const shown = (q || showAll) ? filtered : filtered.slice(0, LIMIT);
      const remaining = filtered.length - shown.length;
      const adminCount = allMembers.filter(m => m.role === 'owner' || m.role === 'admin').length;
      const createdLabel = info?.createdAt ? `${openwaDayOf(info.createdAt)} 创建` : '';
      const flagsHTML = info ? [
        `<span class="wa-grp-pill">${icon('UsersRound')}${info.participantCount || allMembers.length} 位成员</span>`,
        adminCount ? `<span class="wa-grp-pill">${icon('ShieldCheck')}${adminCount} 位管理员</span>` : '',
        info.announce ? '<span class="wa-grp-pill is-warn">仅管理员可发言</span>' : '',
        info.readOnly ? '<span class="wa-grp-pill is-warn">只读群</span>' : '',
        createdLabel ? `<span class="wa-grp-pill is-muted">${esc(createdLabel)}</span>` : '',
      ].filter(Boolean).join('') : '';
      const descHTML = info?.description
        ? `<section class="wa-grp-sec"><h3>群简介 / 群公告</h3><p class="wa-grp-desc">${esc(info.description)}</p></section>`
        : '';
      const memberRows = shown.map(m => {
        const tones = ['jade', 'blue', 'purple', 'peach', 'gold', 'slate'];
        let h = 0;
        const key = m.num || m.id || m.displayName;
        for (let i = 0; i < key.length; i += 1) h = (h * 31 + key.charCodeAt(i)) >>> 0;
        const roleTag = m.role === 'owner' ? '<span class="wa-grp-role is-owner">群主</span>'
          : m.role === 'admin' ? '<span class="wa-grp-role is-admin">管理员</span>' : '';
        const selfTag = m.isSelf ? '<span class="wa-grp-role is-self">我</span>' : (m.isCrm ? '<span class="wa-grp-role is-crm">私聊客户</span>' : '');
        const sub = m.phoneStr && m.displayName !== m.phoneStr ? `<small>${esc(m.phoneStr)}</small>` : '';
        const copyBtn = m.phoneStr
          ? `<button type="button" class="icon-button wa-grp-copy" data-wa-copy-phone="${esc(m.phoneStr)}" title="复制号码 ${esc(m.phoneStr)}" aria-label="复制号码 ${esc(m.phoneStr)}">${icon('Copy')}</button>`
          : '';
        const memberChat = openwaSenderChatId({ author: m.id, senderPhone: m.num });
        const memberAvatar = avatar({
          name: m.displayName,
          color: tones[h % tones.length],
          ...(c?.account && memberChat ? { account: c.account, waChat: memberChat } : {}),
        }, 'small');
        return `<li class="wa-grp-member-row">
          ${memberAvatar}
          <div class="wa-grp-member-main">
            <div class="wa-grp-member-name"><strong>${esc(m.displayName)}</strong>${roleTag}${selfTag}</div>
            ${sub}
          </div>
          ${copyBtn}
        </li>`;
      }).join('');
      const bodyContent = loading && !info
        ? '<div class="wa-grp-state">正在读取群成员与群简介…</div>'
        : errMsg && !info
          ? `<div class="wa-grp-state is-error"><p>${esc(errMsg)}</p><button type="button" class="fid-btn slim blue" data-wa-group-refresh="1">${icon('RefreshCw')}重试</button></div>`
          : `${errMsg ? `<div class="wa-grp-inline-err">${esc(errMsg)}</div>` : ''}
            ${descHTML}
            <section class="wa-grp-sec">
              <div class="wa-grp-sec-head">
                <h3>群成员（${info?.participantCount || allMembers.length}）</h3>
                <button type="button" class="fid-btn slim" data-wa-group-refresh="1" ${loading ? 'disabled' : ''}>${icon('RefreshCw')}${loading ? '刷新中…' : '刷新'}</button>
              </div>
              <div class="wa-grp-search-wrap">${icon('Search')}<input type="search" id="wa-group-member-search" class="fid-input" value="${esc(query)}" placeholder="搜索成员名称或手机号…" aria-label="搜索群成员"></div>
              ${shown.length ? `<ul class="wa-grp-members">${memberRows}</ul>` : `<div class="wa-grp-state">${q ? '没有匹配的群成员' : '暂无可展示的群成员'}</div>`}
              ${remaining > 0 ? `<button type="button" class="fid-btn slim wa-grp-more" data-wa-group-more="1">展开剩余 ${remaining} 位成员</button>` : ''}
            </section>`;
      const html = `<div class="wa-group-info-drawer" data-wa-group-drawer="${esc(c.id)}">
        <div class="wa-grp-hero">
          ${avatar(c, 'large')}
          <div class="wa-grp-hero-copy">
            <h3>${esc(info?.name || c.name)}</h3>
            <p>${esc([a?.name, a?.number, 'WhatsApp 群聊'].filter(Boolean).join(' · '))}</p>
            ${flagsHTML ? `<div class="wa-grp-pills">${flagsHTML}</div>` : ''}
          </div>
        </div>
        <div class="wa-grp-body">${bodyContent}</div>
      </div>`;
      modal('群聊信息', html, '', { drawer: true });
      const dlg = $('#dialog');
      dlg.classList.add('wa-group-info-dialog');
      const searchEl = $('#wa-group-member-search');
      if (searchEl && stateObj.focusSearch) {
        searchEl.focus({ preventScroll: true });
        try { searchEl.setSelectionRange(searchEl.value.length, searchEl.value.length); } catch {}
      }
      searchEl?.addEventListener('input', () => {
        showDrawer({ ...stateObj, query: searchEl.value, focusSearch: true });
      });
      dlg.querySelector('[data-wa-group-more]')?.addEventListener('click', () => {
        showDrawer({ ...stateObj, showAll: true, focusSearch: false });
      });
      dlg.querySelector('[data-wa-group-refresh]')?.addEventListener('click', () => {
        openwaOpenGroupInfo(c.id, { refresh: true });
      });
      dlg.querySelectorAll('[data-wa-copy-phone]').forEach(btn => {
        btn.addEventListener('click', () => {
          const phone = btn.dataset.waCopyPhone || '';
          if (!phone) return;
          navigator.clipboard?.writeText(phone).then(() => toast(`已复制号码 ${phone}`), () => toast(phone));
        });
      });
    };

    if (a?.state !== 'online' && !cached?.data) {
      return showDrawer({ loading: false, error: '当前 WhatsApp 号码尚未连接，暂时无法读取群成员。' });
    }
    const freshEnough = !refresh && cached?.data && (Date.now() - cached.at < 5 * 60 * 1000);
    if (freshEnough) {
      showDrawer({ info: cached.data, loading: false });
      return;
    }
    showDrawer({ info: cached?.data || null, loading: true });
    const qs = `group?account=${encodeURIComponent(c.account)}&chat=${encodeURIComponent(c.waChat)}${refresh ? '&refresh=1' : ''}`;
    openwaCall('GET', qs).then(answer => {
      const activeDrawer = document.querySelector(`[data-wa-group-drawer="${c.id}"]`);
      if (answer.status !== 200 || !answer.body?.ok) {
        if (activeDrawer) showDrawer({ info: cached?.data || null, loading: false, error: openwaProblem(answer) });
        return;
      }
      const info = answer.body;
      openwaGroupInfoCache.set(cacheKey, { at: Date.now(), data: info });
      if (info.name) {
        c.waName = info.name;
        if (!c.nameManual && c.name !== info.name) {
          c.name = info.name;
          c.initials = initial(info.name);
          persist();
        }
      }
      const headBtn = document.querySelector(`.wa-head-group-info-btn[data-id="${c.id}"]`);
      if (headBtn && info.participantCount) {
        const existingB = headBtn.querySelector('b');
        if (existingB) existingB.textContent = String(info.participantCount);
        else headBtn.insertAdjacentHTML('beforeend', `<b>${info.participantCount}</b>`);
      }
      if (activeDrawer) showDrawer({ info, loading: false });
    });
  }
  function openwaToggleBlock(customerId) {
    const c = customer(customerId) || selectedCustomer();
    if (!c) return toast('请先选择会话。');
    if (openwaIsGroup(c)) return toast('群聊不支持拉黑联系人操作。');
    const digits = fidPhoneDigits(c.phone);
    const chatId = c.waChat || (digits.length >= 7 ? digits + '@c.us' : '');
    if (!chatId) return toast('这位客户没有可用的 WhatsApp 号码。');
    if (account(c.account)?.state !== 'online') return toast('号码尚未连接，暂时无法操作拉黑。');
    const nextBlock = !c.blocked;
    const title = nextBlock ? `拉黑「${c.name}」？` : `取消拉黑「${c.name}」？`;
    const desc = nextBlock
      ? '拉黑后，对方将无法再给你发消息或致电；你可以随时取消拉黑。'
      : '取消拉黑后，双方将恢复正常收发 WhatsApp 消息。';
    const body = `<div class="modal-body wa-msg-modal-body"><p class="wa-msg-modal-sub">${esc(desc)}</p></div>
      <div class="modal-footer wa-msg-modal-foot">
        <button type="button" class="wa-list-cancel" data-action="close">取消</button>
        <button type="button" class="${nextBlock ? 'wa-del-confirm' : 'wa-list-done'}" id="wa-block-confirm">${nextBlock ? '拉黑' : '取消拉黑'}</button>
      </div>`;
    fidDialog(title, body);
    const dlg = $('#dialog');
    dlg.classList.remove('wa-list-dialog');
    dlg.classList.add('wa-msg-dialog');
    const btn = $('#wa-block-confirm');
    btn?.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = '处理中…';
      const answer = await openwaCall('POST', 'contact/block', { account: c.account, chat: chatId, block: nextBlock });
      if (answer.status !== 200) {
        btn.disabled = false;
        btn.textContent = nextBlock ? '拉黑' : '取消拉黑';
        return toast(openwaProblem(answer));
      }
      if (nextBlock) c.blocked = true;
      else delete c.blocked;
      if (typeof addActivity === 'function') addActivity(c.id, nextBlock ? '已在 WhatsApp 拉黑联系人' : '已在 WhatsApp 取消拉黑联系人');
      persist();
      close();
      openwaRefresh();
      toast(nextBlock ? `已拉黑「${c.name}」。` : `已取消拉黑「${c.name}」。`);
    });
  }
  const openwaHexToGroupColor = (hex, fallbackIdx = 0) => {
    const palette = ['crimson', 'rose', 'peach', 'jade', 'blue', 'purple', 'indigo', 'brown'];
    if (!/^#[0-9a-f]{6}$/i.test(String(hex || ''))) return palette[fallbackIdx % palette.length];
    const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
    const refs = [
      ['crimson', 225, 29, 72], ['rose', 236, 72, 153], ['peach', 234, 88, 12], ['jade', 16, 185, 129],
      ['blue', 37, 99, 235], ['purple', 139, 92, 246], ['indigo', 99, 102, 241], ['brown', 180, 83, 9],
    ];
    let best = palette[0], minDist = Infinity;
    for (const [name, rr, gg, bb] of refs) {
      const dist = (r - rr) ** 2 + (g - gg) ** 2 + (b - bb) ** 2;
      if (dist < minDist) { minDist = dist; best = name; }
    }
    return best;
  };
  const OPENWA_MUTE_FOREVER_MS = 2145916800000;
  const OPENWA_LABEL_TTL_MS = 5 * 60 * 1000;
  const openwaLabelCache = new Map();
  const openwaLabelInflight = new Map();
  const openwaReadPending = new Map();
  const openwaLastWaUnread = new Map();
  function openwaChatId(c) {
    if (!c) return '';
    if (c.waChat) return c.waChat;
    if (openwaIsGroup(c)) return '';
    const d = fidPhoneDigits(c.phone);
    return d.length >= 7 ? d + '@c.us' : '';
  }
  function openwaCanSyncChat(c) {
    return Boolean(c && openwaChatId(c) && account(c.account)?.state === 'online');
  }
  function openwaMuteLabel(c) {
    if (!c?.muted) return '开启';
    const exp = Number(c.muteUntil) || 0;
    if (exp > Date.now() && exp < OPENWA_MUTE_FOREVER_MS - 86400000) {
      const d = new Date(exp);
      const pad = n => String(n).padStart(2, '0');
      return `静音至 ${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
    return '已静音';
  }
  async function openwaFetchLabelCatalog(accountId, { force = false } = {}) {
    if (!accountId || account(accountId)?.state !== 'online') return null;
    const hit = openwaLabelCache.get(accountId);
    if (!force && hit && Date.now() - hit.at < OPENWA_LABEL_TTL_MS) return hit;
    if (openwaLabelInflight.has(accountId)) return openwaLabelInflight.get(accountId);
    const task = (async () => {
      const answer = await openwaCall('GET', `labels?account=${encodeURIComponent(accountId)}&chats=0`);
      if (answer.status === 501) {
        const entry = { at: Date.now(), unsupported: true, labels: [], byKey: new Map(), byId: new Map() };
        openwaLabelCache.set(accountId, entry);
        return entry;
      }
      if (answer.status !== 200 || !Array.isArray(answer.body?.labels)) return hit || null;
      const labels = answer.body.labels.map(raw => {
        const name = String(raw?.name || '').trim().slice(0, 30);
        return { id: String(raw?.id || '').trim(), name, key: name.toLowerCase(), hexColor: String(raw?.hexColor || '') };
      }).filter(x => x.id && x.name);
      const byKey = new Map(labels.map(x => [x.key, x]));
      const byId = new Map(labels.map(x => [x.id, x]));
      const entry = { at: Date.now(), unsupported: false, labels, byKey, byId };
      openwaLabelCache.set(accountId, entry);
      return entry;
    })().finally(() => openwaLabelInflight.delete(accountId));
    openwaLabelInflight.set(accountId, task);
    return task;
  }
  function openwaHasCachedWaLabel(name, accountIds = null) {
    const key = String(name || '').trim().toLowerCase();
    if (!key) return false;
    const targets = accountIds && accountIds.length ? accountIds : [...openwaLabelCache.keys()];
    for (const accId of targets) {
      const entry = openwaLabelCache.get(accId);
      if (entry && !entry.unsupported && entry.byKey.has(key)) return true;
    }
    return false;
  }
  function openwaAnnotateDialogWaLabels(records = []) {
    const dlg = $('#dialog');
    if (!dlg?.open) return;
    const accIds = [...new Set((records.length ? records.map(c => c.account) : myAccounts().filter(a => a.state === 'online').map(a => a.id)).filter(Boolean))];
    if (!accIds.length) return;
    for (const row of dlg.querySelectorAll('.wa-list-row[data-wa-list-name]')) {
      const key = row.dataset.waListName || '';
      const has = openwaHasCachedWaLabel(key, accIds);
      const existing = row.querySelector('.wa-label-sync-badge');
      if (has && !existing) {
        const badge = document.createElement('em');
        badge.className = 'wa-label-sync-badge';
        badge.title = '已匹配 WhatsApp Business 标签，勾选/取消将同步到手机端';
        badge.textContent = 'WA';
        const labelEl = row.querySelector('.wa-list-label');
        if (labelEl) labelEl.append(badge);
      } else if (!has && existing) {
        existing.remove();
      }
    }
  }
  function openwaWarmLabelCatalogs(records = []) {
    const accIds = [...new Set((records.length ? records.map(c => c.account) : myAccounts().filter(a => a.state === 'online').map(a => a.id)).filter(id => id && account(id)?.state === 'online'))];
    if (!accIds.length) return;
    openwaAnnotateDialogWaLabels(records);
    Promise.all(accIds.map(id => openwaFetchLabelCatalog(id))).then(() => openwaAnnotateDialogWaLabels(records)).catch(() => {});
  }
  function openwaCustomerActiveLabelKeys(c) {
    const keys = new Set();
    for (const gid of (Array.isArray(c?.groups) ? c.groups : [])) {
      const g = (data.chatGroups || []).find(x => x.id === gid);
      if (g?.name) keys.add(g.name.trim().toLowerCase());
    }
    for (const tid of (Array.isArray(c?.tags) ? c.tags : [])) {
      const t = tag(tid);
      if (t?.name) keys.add(t.name.trim().toLowerCase());
    }
    return keys;
  }
  // Syncs added/removed group or tag assignments against existing WhatsApp Business labels (OpenWA 0.35.0
  // cannot create/edit/delete label definitions on whatsapp-web.js, so unmatched labels remain SCRM-local).
  async function openwaSyncChatLabels(changes, { silent = false, baseMessage = '' } = {}) {
    const list = (Array.isArray(changes) ? changes : []).filter(item => item?.c && ((item.added?.length || 0) + (item.removed?.length || 0) > 0));
    if (!list.length) return { synced: 0, unmatched: 0, failed: 0, unsupported: false };
    let synced = 0, unmatched = 0, failed = 0, unsupported = false;
    for (const item of list) {
      const c = item.c;
      if (!openwaCanSyncChat(c)) continue;
      const chatId = openwaChatId(c);
      const catalog = await openwaFetchLabelCatalog(c.account);
      if (!catalog) { failed += 1; continue; }
      if (catalog.unsupported) { unsupported = true; continue; }
      const activeKeys = openwaCustomerActiveLabelKeys(c);
      const resolveItem = entry => {
        const mappedId = entry?.waLabels?.[c.account];
        if (mappedId && catalog.byId.has(mappedId)) return catalog.byId.get(mappedId);
        const key = String(entry?.name || '').trim().toLowerCase();
        return key ? catalog.byKey.get(key) || null : null;
      };
      const seenOps = new Set();
      for (const entry of (item.added || [])) {
        const waLbl = resolveItem(entry);
        if (!waLbl) { unmatched += 1; continue; }
        const opKey = `add:${waLbl.id}`;
        if (seenOps.has(opKey)) continue;
        seenOps.add(opKey);
        const ans = await openwaCall('POST', 'labels/chat', { account: c.account, chat: chatId, labelId: waLbl.id, add: true });
        if (ans.status === 200 && ans.body?.synced) synced += 1;
        else if (ans.status === 501) unsupported = true;
        else failed += 1;
      }
      for (const entry of (item.removed || [])) {
        const key = String(entry?.name || '').trim().toLowerCase();
        if (key && activeKeys.has(key)) continue;
        const waLbl = resolveItem(entry);
        if (!waLbl) continue;
        const opKey = `del:${waLbl.id}`;
        if (seenOps.has(opKey)) continue;
        seenOps.add(opKey);
        const ans = await openwaCall('POST', 'labels/chat', { account: c.account, chat: chatId, labelId: waLbl.id, add: false });
        if (ans.status === 200 && ans.body?.synced) synced += 1;
        else if (ans.status === 501) unsupported = true;
        else failed += 1;
      }
    }
    if (!silent) {
      const prefix = baseMessage ? baseMessage.replace(/[。.]$/, '') : '标签已更新';
      if (synced > 0 && failed === 0) {
        const extra = unmatched > 0 ? `；另有 ${unmatched} 项未在手机端建同名标签，仅存站内` : '';
        toast(`${prefix}（已同步 ${synced} 项到 WhatsApp${extra}）。`);
      } else if (synced > 0 && failed > 0) {
        toast(`${prefix}（已同步 ${synced} 项到 WhatsApp，${failed} 项同步失败）。`);
      } else if (unsupported && list.some(x => openwaCanSyncChat(x.c))) {
        toast(`${prefix}（当前号码非 Business 或不支持标签接口，仅存站内）。`);
      } else if (failed > 0) {
        toast(`${prefix}（同步 WhatsApp 标签失败，已仅存站内）。`);
      }
    }
    return { synced, unmatched, failed, unsupported };
  }
  function openwaFindCustomersByIdentity(identity = {}) {
    const pDigits = fidPhoneDigits(identity.phone || '');
    const email = String(identity.email || '').trim().toLowerCase();
    return myCustomers().filter(c => {
      if (openwaIsGroup(c)) return false;
      if (identity.legacyId && c.id === identity.legacyId) return true;
      if (pDigits.length >= 7) {
        const cd = fidPhoneDigits(c.phone || '');
        if (cd === pDigits || (cd.length >= 10 && pDigits.length >= 10 && cd.slice(-10) === pDigits.slice(-10))) return true;
      }
      if (email && String(c.email || '').trim().toLowerCase() === email) return true;
      return false;
    });
  }
  window.WA_OPENWA_SYNC = {
    syncTagNamesByIdentity: async (identity, prevNames, nextNames) => {
      const matches = openwaFindCustomersByIdentity(identity).filter(c => openwaCanSyncChat(c));
      if (!matches.length) return null;
      const toMap = arr => {
        const m = new Map();
        for (const raw of (Array.isArray(arr) ? arr : [])) {
          const name = String(raw || '').trim();
          if (name) m.set(name.toLowerCase(), name);
        }
        return m;
      };
      const prevMap = toMap(prevNames), nextMap = toMap(nextNames);
      const added = [...nextMap.entries()].filter(([k]) => !prevMap.has(k)).map(([, name]) => ({ name }));
      const removed = [...prevMap.entries()].filter(([k]) => !nextMap.has(k)).map(([, name]) => ({ name }));
      if (!added.length && !removed.length) return null;
      // Keep local c.tags aligned for removed/added labels by name so Tab 1 and Tab 2 stay consistent
      // and openwaCustomerActiveLabelKeys only blocks removal when a chatGroup still holds that label.
      let touched = false;
      const removedKeys = new Set(removed.map(x => x.name.toLowerCase()));
      if (removedKeys.size) {
        for (const c of matches) {
          const cur = Array.isArray(c.tags) ? c.tags : [];
          const filtered = cur.filter(tid => !removedKeys.has(String(tag(tid)?.name || '').trim().toLowerCase()));
          if (filtered.length !== cur.length) { c.tags = filtered; touched = true; }
        }
      }
      if (touched) { persist(); openwaRefresh(); }
      return openwaSyncChatLabels(matches.map(c => ({ c, added, removed })), { silent: false, baseMessage: '客户属性已保存' });
    },
  };
  let openwaLabelsImporting = false;
  async function openwaImportWaLabels(target = 'group') {
    if (openwaLabelsImporting) return;
    const online = myAccounts().filter(a => a.state === 'online' && (ui.account === 'all' || a.id === ui.account));
    if (!online.length) return toast('请先连接至少一个 WhatsApp Business 号码。');
    openwaLabelsImporting = true;
    const toTags = target === 'tag';
    const syncBtns = document.querySelectorAll('[data-action="openwaImportWaLabels"], [data-action="openwaImportWaLabelsToTags"]');
    syncBtns.forEach(b => { b.disabled = true; });
    try {
      let created = 0, linkedChats = 0, foundLabels = 0, unsupported = false;
      if (!Array.isArray(data.chatGroups)) data.chatGroups = [];
      for (const a of online) {
        const answer = await openwaCall('GET', `labels?account=${encodeURIComponent(a.id)}`);
        if (answer.status === 501) {
          unsupported = true;
          openwaLabelCache.set(a.id, { at: Date.now(), unsupported: true, labels: [], byKey: new Map(), byId: new Map() });
          continue;
        }
        if (answer.status !== 200 || !Array.isArray(answer.body?.labels)) continue;
        const cacheLabels = [];
        for (const lbl of answer.body.labels) {
          const cleanName = String(lbl.name || '').trim().slice(0, 30);
          const lblId = String(lbl.id || '').trim();
          if (!cleanName || !lblId) continue;
          foundLabels += 1;
          cacheLabels.push({ id: lblId, name: cleanName, key: cleanName.toLowerCase(), hexColor: String(lbl.hexColor || '') });
          const color = openwaHexToGroupColor(lbl.hexColor, toTags ? data.tags.length : data.chatGroups.length);
          const chatSet = new Set(Array.isArray(lbl.chats) ? lbl.chats : []);
          if (toTags) {
            const res = fidCreateQuickTag(cleanName, color);
            const t = res?.tag;
            if (!t) continue;
            if (!res.reused) created += 1;
            if (!t.shared) t.waLabels = { ...(t.waLabels || {}), [a.id]: lblId };
            if (!chatSet.size) continue;
            for (const c of myCustomers()) {
              if (c.account !== a.id) continue;
              const cid = openwaChatId(c);
              if (!cid || !chatSet.has(cid)) continue;
              if (!Array.isArray(c.tags)) c.tags = [];
              if (!c.tags.includes(t.id)) {
                c.tags.push(t.id);
                linkedChats += 1;
              }
            }
          } else {
            let group = data.chatGroups.find(g => g.name.trim().toLowerCase() === cleanName.toLowerCase());
            if (!group) {
              group = { id: nextId('cg'), name: cleanName, color };
              data.chatGroups.push(group);
              created += 1;
            }
            group.waLabels = { ...(group.waLabels || {}), [a.id]: lblId };
            const matchingTag = data.tags.find(t => t.name.trim().toLowerCase() === cleanName.toLowerCase());
            if (matchingTag) matchingTag.waLabels = { ...(matchingTag.waLabels || {}), [a.id]: lblId };
            if (!chatSet.size) continue;
            for (const c of myCustomers()) {
              if (c.account !== a.id) continue;
              const cid = openwaChatId(c);
              if (!cid || !chatSet.has(cid)) continue;
              if (!Array.isArray(c.groups)) c.groups = [];
              if (!c.groups.includes(group.id)) {
                c.groups.push(group.id);
                linkedChats += 1;
              }
            }
          }
        }
        openwaLabelCache.set(a.id, {
          at: Date.now(),
          unsupported: false,
          labels: cacheLabels,
          byKey: new Map(cacheLabels.map(x => [x.key, x])),
          byId: new Map(cacheLabels.map(x => [x.id, x])),
        });
      }
      if (!foundLabels && unsupported) return toast('当前号码不是 WhatsApp Business 账号或暂不支持标签接口。');
      if (!foundLabels) return toast('手机端暂无可导入的自定义 WhatsApp Business 标签。');
      persist();
      const gForm = $('#fid-group-assign-form');
      const tForm = $('#fid-tag-assign-form');
      const form = toTags ? tForm : gForm;
      const ids = form?.querySelector('input[name="ids"]')?.value || '';
      const recs = ids ? ids.split(',').map(id => customer(id)).filter(Boolean) : [];
      render();
      if ($('#dialog').open && toTags && tForm && typeof fidOpenWaTagDialog === 'function') fidOpenWaTagDialog(recs);
      else if ($('#dialog').open && !toTags && gForm && typeof fidOpenWaGroupDialog === 'function') fidOpenWaGroupDialog(recs);
      toast(`已从 WhatsApp 同步 ${foundLabels} 个${toTags ? '标签' : '分组'}（新建 ${created} 个，关联 ${linkedChats} 位客户）。`);
    } finally {
      openwaLabelsImporting = false;
      document.querySelectorAll('[data-action="openwaImportWaLabels"], [data-action="openwaImportWaLabelsToTags"]').forEach(b => { b.disabled = false; });
    }
  }
  // Full WhatsApp-style Emoji Picker: 9 category icon tabs (Recent + 8 Unicode 16.0 categories),
  // instant Chinese/English keyword search, scroll-spy, hover preview, and global + right-click skin tones.
  const OPENWA_EMOJI_CAT_ICONS = {
    recent: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><polyline points="12 7 12 12 15.5 14"></polyline></svg>',
    smileys: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><path d="M8.5 14.5s1.4 2 3.5 2 3.5-2 3.5-2"></path><circle cx="9.2" cy="10" r="1" fill="currentColor" stroke="none"></circle><circle cx="14.8" cy="10" r="1" fill="currentColor" stroke="none"></circle></svg>',
    animals: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.5" cy="9" r="1.7"></circle><circle cx="16.5" cy="9" r="1.7"></circle><circle cx="10.5" cy="6.2" r="1.6"></circle><circle cx="13.5" cy="6.2" r="1.6"></circle><path d="M12 12c-3 0-5.2 2.2-5.2 4.6 0 1.4 1.1 2.4 2.6 2.4 1 0 1.7-.4 2.6-.4s1.6.4 2.6.4c1.5 0 2.6-1 2.6-2.4C17.2 14.2 15 12 12 12z"></path></svg>',
    food: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10h12v5a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5v-5z"></path><path d="M16 11h2a2.5 2.5 0 0 1 0 5h-2"></path><path d="M7.5 6.5c0-1 .8-1.5.8-2.5"></path><path d="M11.5 6.5c0-1 .8-1.5.8-2.5"></path></svg>',
    activities: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><path d="M3.2 12h17.6"></path><path d="M12 3.2v17.6"></path><path d="M5.6 5.6a10 10 0 0 1 0 12.8"></path><path d="M18.4 5.6a10 10 0 0 0 0 12.8"></path></svg>',
    travel: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l1.6-4.4A2 2 0 0 1 8.5 6.3h7a2 2 0 0 1 1.9 1.3L19 12"></path><rect x="3.5" y="12" width="17" height="5.5" rx="1.8"></rect><circle cx="7.5" cy="14.8" r="1"></circle><circle cx="16.5" cy="14.8" r="1"></circle><path d="M6 17.5V19"></path><path d="M18 17.5V19"></path></svg>',
    objects: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18h6"></path><path d="M10 21h4"></path><path d="M12 3a6 6 0 0 0-3.8 10.6c.7.6 1.3 1.4 1.5 2.4h4.6c.2-1 .8-1.8 1.5-2.4A6 6 0 0 0 12 3z"></path></svg>',
    symbols: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 6h6"></path><path d="M5 9h6"></path><path d="M8 9v5"></path><path d="M15 6v6a1.5 1.5 0 1 1-1.5-1.5"></path><path d="M15 6l4-1v5.5a1.5 1.5 0 1 1-1.5-1.5"></path><path d="M14 19l5-5"></path><circle cx="14.5" cy="14.5" r=".8" fill="currentColor" stroke="none"></circle><circle cx="18.5" cy="18.5" r=".8" fill="currentColor" stroke="none"></circle><path d="M10 19l-3.5-3.5a1.6 1.6 0 1 1 2.2-2.2L6.5 16.5a1.8 1.8 0 0 0 2.5 2.5"></path></svg>',
    flags: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 21V4"></path><path d="M5 4h11l-2 4.5 2 4.5H5"></path></svg>',
  };
  const OPENWA_EMOJI_FALLBACK_CATS = [
    ['smileys', '表情符号与人物'],
    ['animals', '动物与自然'],
    ['food', '食物与饮料'],
    ['activities', '活动'],
    ['travel', '旅行与地点'],
    ['objects', '物品'],
    ['symbols', '符号'],
    ['flags', '旗帜'],
  ];
  const OPENWA_EMOJI_FALLBACK_ITEMS = [
    ['😀', 0, '嘿嘿', '笑 开心 grin smile'], ['😃', 0, '哈哈', '笑 开心 smile'], ['😄', 0, '大笑', '笑 开心 laugh'],
    ['😁', 0, '嘻嘻', '露齿笑 grin'], ['😆', 0, '斜眼笑', '大笑 haha'], ['😅', 0, '苦笑', '尴尬 汗 sweat'],
    ['😂', 0, '笑哭', '哈哈 搞笑 lol'], ['🤣', 0, '笑得满地打滚', '笑死 哈哈 rofl'], ['😊', 0, '微笑', '开心 愉快 blush'],
    ['😇', 0, '微笑天使', '天使 halo'], ['🙂', 0, '呵呵', '微笑'], ['😉', 0, '眨眼', 'wink'],
    ['😍', 0, '花痴', '喜欢 爱心 love'], ['🥰', 0, '喜笑颜开', '爱心 喜欢'], ['😘', 0, '飞吻', '亲亲 kiss'],
    ['😋', 0, '好吃', '美味 yum'], ['😎', 0, '墨镜笑脸', '酷 cool'], ['🥳', 0, '聚会笑脸', '庆祝 party'],
    ['🤔', 0, '想一想', '思考 think'], ['🥺', 0, '恳求的脸', '委屈 可怜'], ['😢', 0, '哭', '难过 泪 cry'],
    ['😭', 0, '放声大哭', '大哭 sob'], ['😮', 0, '吃惊', '惊讶 wow'], ['😱', 0, '吓死了', '震惊 scream'],
    ['👍', 0, '拇指向上', '赞 点赞 棒 ok', 1], ['👎', 0, '拇指向下', '踩 差', 1], ['👌', 0, 'OK', '好的 没问题', 1],
    ['👏', 0, '鼓掌', '拍手 clap', 1], ['🙏', 0, '双手合十', '谢谢 感谢 拜托 pray', 1], ['🤝', 0, '握手', '合作 成交 handshake', 1],
    ['👋', 0, '挥手', '你好 再见 wave', 1], ['💪', 0, '肌肉', '加油 strong', 1], ['🖕', 0, '竖中指', '中指', 1],
    ['❤️', 0, '红心', '爱心 喜欢 heart love'], ['🔥', 1, '火焰', '火 热卖 fire'], ['⭐', 1, '星星', '星 star'],
    ['🌹', 1, '玫瑰', '花 rose'], ['☕', 2, '热饮', '咖啡 茶 coffee'], ['🥂', 2, '碰杯', '干杯 庆祝 cheers'],
    ['🎉', 3, '拉炮彩带', '庆祝 恭喜 礼花 party'], ['🏆', 3, '奖杯', '冠军 trophy'], ['🚀', 4, '火箭', '起飞 冲 rocket'],
    ['✈️', 4, '飞机', '空运 航班 plane'], ['🚢', 4, '船', '海运 货船 ship'], ['🚚', 4, '货车', '物流 快递 truck'],
    ['📦', 5, '包裹', '发货 快递 装箱 package'], ['💰', 5, '钱袋', '钱 报价 美元 money'], ['💵', 5, '美元', '美金 钱 dollar'],
    ['📱', 5, '手机', '电话 phone'], ['💻', 5, '笔记本电脑', '电脑 laptop'], ['✅', 6, '勾号按钮', '对勾 确认 完成 ok check'],
    ['❌', 6, '叉号', '取消 错误 cross'], ['💯', 6, '一百分', '满分 完美 100'], ['⚠️', 6, '警告', '注意 warning'],
    ['🇨🇳', 7, '中国', 'china cn'], ['🇺🇸', 7, '美国', 'usa us'], ['🇬🇧', 7, '英国', 'uk'], ['🇪🇺', 7, '欧盟', 'eu'],
  ];
  let openwaEmojiCatalog = null, openwaEmojiLoading = null;
  let openwaEmojiTab = 'recent', openwaEmojiCtx = null, openwaEmojiQuery = '', openwaEmojiSpyLock = 0;
  const OPENWA_STICKER_MAX_BYTES = 5 * 1024 * 1024;
  const OPENWA_STICKER_UPLOAD_BATCH_MAX = 12;
  const OPENWA_STICKER_ACCEPT = 'image/webp,image/png,image/jpeg,image/gif,.webp,.png,.jpg,.jpeg,.gif';
  let openwaPickerPane = 'emoji';
  let openwaStickers = [];
  let openwaStickersLoaded = false;
  let openwaStickersLoading = null;
  let openwaStickersMax = 300;
  let openwaStickerUploading = false;
  const openwaStickerWaMap = new Map();
  const openwaStickerSending = new Set();
  const openwaStickerRetryReq = new Map();
  let openwaEmojiTone = (() => {
    try {
      const n = Number(localStorage.getItem(OPENWA_EMOJI_TONE_KEY) || 0);
      return Number.isInteger(n) && n >= 0 && n <= 5 ? n : 0;
    } catch { return 0; }
  })();
  function openwaCompileEmojiCatalog(raw) {
    const cats = Array.isArray(raw?.c) && raw.c.length ? raw.c : OPENWA_EMOJI_FALLBACK_CATS;
    const rows = Array.isArray(raw?.e) && raw.e.length ? raw.e : OPENWA_EMOJI_FALLBACK_ITEMS;
    const items = rows.map((r, idx) => {
      const emoji = r[0], g = r[1], name = r[2] || '', kw = r[3] || '', skin = r[4] || 0;
      const nameLower = name.toLowerCase();
      const kwLower = kw.toLowerCase();
      const tokens = new Set((nameLower + ' ' + kwLower).split(' ').filter(Boolean));
      return { idx, emoji, g, name, nameLower, kwLower, tokens, skin };
    });
    const byCat = cats.map(() => []);
    for (const item of items) if (byCat[item.g]) byCat[item.g].push(item);
    return { cats, items, byCat };
  }
  function openwaEnsureEmojiCatalog() {
    if (openwaEmojiCatalog) return Promise.resolve(openwaEmojiCatalog);
    if (openwaEmojiLoading) return openwaEmojiLoading;
    if (location.protocol === 'file:') {
      openwaEmojiCatalog = openwaCompileEmojiCatalog(null);
      return Promise.resolve(openwaEmojiCatalog);
    }
    openwaEmojiLoading = fetch('/emoji-data.json')
      .then(r => (r.ok ? r.json() : null))
      .catch(() => null)
      .then(raw => {
        openwaEmojiCatalog = openwaCompileEmojiCatalog(raw);
        openwaEmojiLoading = null;
        return openwaEmojiCatalog;
      });
    return openwaEmojiLoading;
  }
  function openwaApplySkinTone(item, tone) {
    if (!item || !tone || !item.skin) return item?.emoji || '';
    if (Array.isArray(item.skin)) return item.skin[tone - 1] || item.emoji;
    const cps = [...item.emoji];
    if (cps[1] === '\uFE0F') cps.splice(1, 1, OPENWA_SKIN_TONES[tone - 1]);
    else cps.splice(1, 0, OPENWA_SKIN_TONES[tone - 1]);
    return cps.join('');
  }
  function openwaRecentEmojis() {
    try {
      const raw = JSON.parse(localStorage.getItem(OPENWA_EMOJI_RECENT_KEY) || '[]');
      return Array.isArray(raw) ? raw.filter(x => typeof x === 'string' && x.length <= 24).slice(0, 33) : [];
    } catch { return []; }
  }
  function openwaRememberEmoji(emoji) {
    if (!emoji) return;
    const next = [emoji, ...openwaRecentEmojis().filter(x => x !== emoji)].slice(0, 33);
    try { localStorage.setItem(OPENWA_EMOJI_RECENT_KEY, JSON.stringify(next)); } catch {}
  }
  function openwaSetEmojiTone(tone) {
    openwaEmojiTone = Number.isInteger(tone) && tone >= 0 && tone <= 5 ? tone : 0;
    try { localStorage.setItem(OPENWA_EMOJI_TONE_KEY, String(openwaEmojiTone)); } catch {}
  }
  const OPENWA_SMILEY_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><path d="M8 14s1.5 2 4 2 4-2 4-2"></path><line x1="9" y1="9" x2="9.01" y2="9"></line><line x1="15" y1="9" x2="15.01" y2="9"></line></svg>';
  const OPENWA_SMILEY_PLUS_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11v1a10 10 0 1 1-9-10"></path><path d="M8 14s1.5 2 4 2 4-2 4-2"></path><line x1="9" y1="9" x2="9.01" y2="9"></line><line x1="15" y1="9" x2="15.01" y2="9"></line><path d="M16 5h6"></path><path d="M19 2v6"></path></svg>';
  const OPENWA_SEARCH_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"></circle><line x1="20" y1="20" x2="16.2" y2="16.2"></line></svg>';
  const OPENWA_STICKER_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M15.5 3H5a2 2 0 0 0-2 2v14c0 1.1.9 2 2 2h14a2 2 0 0 0 2-2V8.5L15.5 3Z"></path><path d="M14 3v4a2 2 0 0 0 2 2h4"></path><path d="M8 13s1.5 2 4 2 4-2 4-2"></path><line x1="9" y1="9.5" x2="9.01" y2="9.5"></line><line x1="15" y1="9.5" x2="15.01" y2="9.5"></line></svg>';
  const OPENWA_UPLOAD_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="17 8 12 3 7 8"></polyline><line x1="12" y1="3" x2="12" y2="15"></line></svg>';
  function openwaEmojiButton() {
    return `<button class="icon-button openwa-emoji-btn" type="button" data-action="openwaEmoji" aria-label="插入表情或发送贴图" title="表情与贴图"><span class="icon" aria-hidden="true">${OPENWA_SMILEY_SVG}</span></button>`;
  }
  const openwaFreshReacts = new Map();
  function openwaReactionEntries(m) {
    if (!m?.reactions || typeof m.reactions !== 'object') return [];
    const list = [];
    for (const [actor, emoji] of Object.entries(m.reactions)) {
      const e = String(emoji || '').trim();
      if (e) list.push({ actor, emoji: e, mine: actor === 'me' });
    }
    return list.sort((a, b) => Number(b.mine) - Number(a.mine));
  }
  function openwaReactionsHTML(m) {
    const canReact = Boolean(m?.wa && !m.revoked && !m.legacyAccount);
    const triggers = `<div class="msg-hover-actions" aria-label="消息快捷操作">${
      canReact ? `<button type="button" class="msg-hover-btn" data-wa-react-trigger="1" aria-label="添加心情回应" title="留下心情"><span class="icon" aria-hidden="true">${OPENWA_SMILEY_SVG}</span></button>` : ''
    }<button type="button" class="msg-hover-btn" data-wa-menu-trigger="1" aria-label="更多消息操作" title="消息菜单">${icon('ChevronDown')}</button></div>`;
    const entries = openwaReactionEntries(m);
    if (!entries.length) return triggers;
    const counts = new Map();
    for (const { emoji, mine } of entries) {
      const item = counts.get(emoji) || { emoji, count: 0, mine: false };
      item.count += 1;
      if (mine) item.mine = true;
      counts.set(emoji, item);
    }
    const nowTs = Date.now();
    const pills = [...counts.values()].map(({ emoji, count, mine }) => {
      const fresh = (openwaFreshReacts.get(`${m.id}|${emoji}`) || 0) > nowTs;
      return `<button type="button" class="message-react-pill${mine ? ' is-mine' : ''}${fresh ? ' is-fresh' : ''}" data-wa-react-pill="${esc(emoji)}" aria-label="查看心情回应" title="查看心情回应"><span>${esc(emoji)}</span>${count > 1 ? `<small>${count}</small>` : ''}</button>`;
    }).join('');
    return `${triggers}<div class="message-reactions" aria-label="消息心情回应">${pills}</div>`;
  }
  const openwaEmojiToneClose = () => { $('#openwa-emoji-tone-pop')?.remove(); };
  const openwaEmojiClose = () => { openwaEmojiToneClose(); $('#openwa-emoji-pop')?.remove(); openwaEmojiCtx = null; openwaEmojiQuery = ''; };
  let openwaReactOpenedAt = 0;
  const openwaReactBarClose = () => {
    const had = Boolean($('.msg-action-wrap') || $('.msg-react-bar'));
    $('.msg-action-wrap')?.remove();
    $('.msg-react-bar')?.remove();
    document.querySelectorAll('.wa-sheet-backdrop[data-sheet-for="msg"]').forEach(el => el.remove());
    if (had && typeof openwaFlushStale === 'function') openwaFlushStale();
  };
  const openwaReactDetailClose = () => { $('.msg-react-detail')?.remove(); };
  function openwaEmojiRefreshRecentInPlace() {
    const pop = $('#openwa-emoji-pop');
    if (!pop || openwaEmojiQuery.trim()) return;
    const recent = openwaRecentEmojis();
    const sec = pop.querySelector('[data-emoji-sec="recent"]');
    const html = recent.length
      ? `<h4 class="openwa-emoji-sec-title">最近</h4><div class="openwa-emoji-grid">${recent.map(e => `<button type="button" class="openwa-emoji-cell" data-emoji-pick="${esc(e)}" aria-label="${esc(e)}">${esc(e)}</button>`).join('')}</div>`
      : '<h4 class="openwa-emoji-sec-title">最近</h4><p class="openwa-emoji-recent-empty">点击任意表情后会自动记录在这里</p>';
    if (sec) { sec.innerHTML = html; return; }
    const body = pop.querySelector('.openwa-emoji-body');
    if (body) {
      const el = document.createElement('section');
      el.className = 'openwa-emoji-sec';
      el.dataset.emojiSec = 'recent';
      el.innerHTML = html;
      body.prepend(el);
    }
  }
  function openwaInsertEmoji(emoji, keepOpen = true) {
    const box = $('#composer-text');
    if (!box) return openwaEmojiClose();
    const start = typeof box.selectionStart === 'number' ? box.selectionStart : box.value.length;
    const end = typeof box.selectionEnd === 'number' ? box.selectionEnd : start;
    box.value = box.value.slice(0, start) + emoji + box.value.slice(end);
    const pos = start + emoji.length;
    box.dispatchEvent(new Event('input', { bubbles: true }));
    openwaRememberEmoji(emoji);
    openwaEmojiToneClose();
    if (!keepOpen) openwaEmojiClose();
    else openwaEmojiRefreshRecentInPlace();
    box.focus();
    try { box.setSelectionRange(pos, pos); } catch {}
  }
  function openwaEmojiSetActiveTab(pop, id) {
    openwaEmojiTab = id;
    pop.querySelectorAll('[data-emoji-tab]').forEach(btn => {
      const on = btn.dataset.emojiTab === id;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }
  function openwaEmojiCellHTML(item) {
    const ch = openwaApplySkinTone(item, openwaEmojiTone);
    return `<button type="button" class="openwa-emoji-cell${item.skin ? ' has-skin' : ''}" data-emoji-pick="${esc(ch)}" data-emoji-idx="${item.idx}" title="${esc(item.name)}" aria-label="${esc(item.name || ch)}">${esc(ch)}</button>`;
  }
  function openwaEmojiSearch(cat, query) {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const scored = [];
    for (const item of cat.items) {
      let ok = true, score = 0;
      for (const w of words) {
        if (item.nameLower === w) score += 4;
        else if (item.tokens.has(w)) score += 3;
        else if (item.nameLower.includes(w)) score += 2;
        else if (item.kwLower.includes(w)) score += 1;
        else { ok = false; break; }
      }
      if (ok) scored.push([score, item]);
    }
    scored.sort((a, b) => b[0] - a[0] || a[1].idx - b[1].idx);
    return scored.slice(0, 160).map(x => x[1]);
  }
  function openwaEmojiRenderList(pop, { preserveScroll = false } = {}) {
    const body = pop.querySelector('.openwa-emoji-body');
    if (!body) return;
    const prevTop = preserveScroll ? body.scrollTop : 0;
    const cat = openwaEmojiCatalog;
    if (!cat) {
      body.innerHTML = '<div class="openwa-emoji-empty">正在加载完整表情库…</div>';
      return;
    }
    const q = openwaEmojiQuery.trim();
    if (q) {
      const hits = openwaEmojiSearch(cat, q);
      if (!hits.length) {
        body.innerHTML = `<div class="openwa-emoji-empty">未找到与「${esc(q)}」相关的表情符号</div>`;
      } else {
        body.innerHTML = `<section class="openwa-emoji-sec" data-emoji-sec="search"><h4 class="openwa-emoji-sec-title">搜索结果 (${hits.length})</h4><div class="openwa-emoji-grid">${hits.map(openwaEmojiCellHTML).join('')}</div></section>`;
      }
      body.scrollTop = 0;
      return;
    }
    const recent = openwaRecentEmojis();
    const sections = [
      recent.length
        ? `<section class="openwa-emoji-sec" data-emoji-sec="recent"><h4 class="openwa-emoji-sec-title">最近</h4><div class="openwa-emoji-grid">${recent.map(e => `<button type="button" class="openwa-emoji-cell" data-emoji-pick="${esc(e)}" aria-label="${esc(e)}">${esc(e)}</button>`).join('')}</div></section>`
        : '<section class="openwa-emoji-sec" data-emoji-sec="recent"><h4 class="openwa-emoji-sec-title">最近</h4><p class="openwa-emoji-recent-empty">点击任意表情后会自动记录在这里</p></section>',
    ];
    cat.cats.forEach(([id, label], idx) => {
      const list = cat.byCat[idx] || [];
      if (!list.length) return;
      sections.push(`<section class="openwa-emoji-sec" data-emoji-sec="${esc(id)}"><h4 class="openwa-emoji-sec-title">${esc(label)}</h4><div class="openwa-emoji-grid">${list.map(openwaEmojiCellHTML).join('')}</div></section>`);
    });
    body.innerHTML = sections.join('');
    if (preserveScroll) body.scrollTop = prevTop;
    else openwaEmojiSetActiveTab(pop, 'recent');
  }
  function openwaEmojiRenderFooter(pop) {
    const foot = pop.querySelector('.openwa-emoji-foot');
    if (!foot) return;
    const swatches = OPENWA_TONE_SWATCHES.map(([t, label, color]) =>
      `<button type="button" class="openwa-emoji-tone-dot${openwaEmojiTone === t ? ' active' : ''}" data-emoji-tone="${t}" style="--tone-c:${color}" title="${label}" aria-label="${label}" aria-pressed="${openwaEmojiTone === t}"></button>`
    ).join('');
    foot.innerHTML = `<div class="openwa-emoji-preview" id="openwa-emoji-preview"><span class="openwa-emoji-hint">支持中英文搜索 · 右键人物/手势可选单次肤色</span></div><div class="openwa-emoji-tones" role="group" aria-label="默认肤色">${swatches}</div>`;
  }
  function openwaEmojiOpenTonePop(cell, item) {
    openwaEmojiToneClose();
    if (!item?.skin) return;
    const pop = document.createElement('div');
    pop.id = 'openwa-emoji-tone-pop';
    pop.className = 'openwa-emoji-tone-pop';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', `${item.name || '表情'}肤色选择`);
    pop.innerHTML = [0, 1, 2, 3, 4, 5].map(t => {
      const ch = openwaApplySkinTone(item, t);
      return `<button type="button" class="openwa-emoji-tone-opt" data-emoji-pick="${esc(ch)}" title="${esc(OPENWA_TONE_SWATCHES[t][1])}" aria-label="${esc(OPENWA_TONE_SWATCHES[t][1])}">${esc(ch)}</button>`;
    }).join('');
    document.body.append(pop);
    const rect = cell.getBoundingClientRect();
    const box = pop.getBoundingClientRect();
    let left = rect.left + rect.width / 2 - box.width / 2;
    let top = rect.top - box.height - 6;
    if (top < 8) top = rect.bottom + 6;
    left = Math.max(8, Math.min(left, innerWidth - box.width - 8));
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  }
  function openwaStickerErrorMsg(answer, fallback = '贴图操作失败，请重试。') {
    const err = answer?.body?.error || '';
    if (err === 'sticker-limit') return `贴图收藏已达上限（${openwaStickersMax} 张），请先删除不常用的贴图。`;
    if (err === 'too-long' || answer?.status === 413) return '贴图文件超过 5 MB 上限。';
    if (err === 'not-image' || answer?.status === 415) return '仅支持 WebP（含动态）、PNG、JPG、GIF 图片。';
    if (err === 'media-unavailable') return '贴图原文件暂时无法读取，请稍后重试。';
    if (err === 'sticker-not-found') return '该贴图已从收藏夹移除。';
    if (err === 'quoted-message-unavailable') return '被引用的早期消息已超出 WhatsApp 缓存窗口，请取消引用后发送贴图。';
    if (err === 'not-connected') return '号码未连接，贴图没有发出。';
    if (err === 'send-refused') return 'WhatsApp 拒绝发送该贴图，请检查图片格式或引用消息。';
    if (err === 'outcome-unknown' || answer?.status === 0 || answer?.status === 502) return '发送结果待确认，可再点一次该贴图沿用同一单号重试，不会重复发出。';
    return fallback;
  }
  function openwaSortStickers() {
    openwaStickers.sort((a, b) => Math.max(b.usedAt || 0, b.createdAt || 0) - Math.max(a.usedAt || 0, a.createdAt || 0) || (b.createdAt || 0) - (a.createdAt || 0));
  }
  function openwaIndexStickers() {
    const alive = new Set(openwaStickers.map(s => s.id));
    for (const [wa, sid] of openwaStickerWaMap.entries()) {
      if (!alive.has(sid)) openwaStickerWaMap.delete(wa);
    }
    for (const s of openwaStickers) {
      if (s.sourceWa) openwaStickerWaMap.set(s.sourceWa, s.id);
    }
  }
  function openwaPickerUpdateStickerCount(pop = $('#openwa-emoji-pop')) {
    const badge = pop?.querySelector('[data-picker-sticker-count]');
    if (!badge) return;
    badge.textContent = openwaStickersLoaded && openwaStickers.length ? String(openwaStickers.length) : '';
    badge.hidden = !badge.textContent;
  }
  function openwaRefreshStickerPopIfOpen() {
    const pop = $('#openwa-emoji-pop');
    if (!pop || openwaEmojiCtx?.mode !== 'composer') return;
    openwaPickerUpdateStickerCount(pop);
    if (openwaPickerPane === 'sticker') openwaStickerRender(pop);
  }
  async function openwaLoadStickers(force = false) {
    if (openwaStickersLoaded && !force) return openwaStickers;
    if (openwaStickersLoading) return openwaStickersLoading;
    openwaStickersLoading = (async () => {
      const answer = await openwaCall('GET', 'stickers');
      if (answer.status === 200 && Array.isArray(answer.body?.stickers)) {
        openwaStickers = answer.body.stickers.map(s => ({
          ...s,
          url: s.url || ('/api/wa/sticker-file?id=' + encodeURIComponent(s.id)),
        }));
        if (Number(answer.body.max) > 0) openwaStickersMax = Number(answer.body.max);
        openwaSortStickers();
        openwaIndexStickers();
        openwaStickersLoaded = true;
      }
      return openwaStickers;
    })().finally(() => {
      openwaStickersLoading = null;
      openwaRefreshStickerPopIfOpen();
    });
    return openwaStickersLoading;
  }
  function openwaUpsertSticker(stk, sourceWa = '') {
    if (!stk?.id) return;
    const item = { ...stk, url: stk.url || ('/api/wa/sticker-file?id=' + encodeURIComponent(stk.id)) };
    const idx = openwaStickers.findIndex(s => s.id === item.id);
    if (idx >= 0) openwaStickers[idx] = { ...openwaStickers[idx], ...item };
    else openwaStickers.unshift(item);
    openwaSortStickers();
    if (item.sourceWa) openwaStickerWaMap.set(item.sourceWa, item.id);
    if (sourceWa) openwaStickerWaMap.set(sourceWa, item.id);
    openwaStickersLoaded = true;
    openwaRefreshStickerPopIfOpen();
  }
  function openwaRemoveSticker(id) {
    openwaStickers = openwaStickers.filter(s => s.id !== id);
    for (const [wa, sid] of openwaStickerWaMap.entries()) {
      if (sid === id) openwaStickerWaMap.delete(wa);
    }
    openwaRefreshStickerPopIfOpen();
  }
  async function openwaFavoriteSticker(c, m) {
    if (!c || !m || !m.wa || m.revoked) return;
    const acc = m.mediaAccount || c.account;
    const chat = m.mediaChat || c.waChat;
    if (!acc || !chat) return toast('这条贴图尚未关联会话，暂时无法收藏。');
    const answer = await openwaCall('POST', 'stickers/favorite', { account: acc, chat, id: m.wa });
    if (answer.status !== 200 || !answer.body?.sticker) {
      return toast(openwaStickerErrorMsg(answer, '收藏贴图失败，请重试。'));
    }
    openwaUpsertSticker(answer.body.sticker, m.wa);
    toast(answer.body.added ? '已收藏到「贴图」面板。' : '该贴图已在收藏夹中。');
  }
  async function openwaDeleteStickerById(id, okMsg = '已取消收藏该贴图。') {
    if (!id) return false;
    const answer = await openwaCall('POST', 'stickers/delete', { id });
    if (answer.status !== 200) {
      toast(openwaStickerErrorMsg(answer, '移除贴图失败，请重试。'));
      return false;
    }
    openwaRemoveSticker(id);
    if (okMsg) toast(okMsg);
    return true;
  }
  async function openwaUnfavoriteSticker(c, m) {
    if (!m?.wa) return;
    const sid = openwaStickerWaMap.get(m.wa);
    if (!sid) return toast('未找到对应的收藏记录。');
    await openwaDeleteStickerById(sid, '已取消收藏该贴图。');
  }
  async function openwaUploadStickers(fileList) {
    const picked = [...(fileList || [])].filter(Boolean);
    if (!picked.length || openwaStickerUploading) return;
    const batch = picked.slice(0, OPENWA_STICKER_UPLOAD_BATCH_MAX);
    const overflow = Math.max(0, picked.length - batch.length);
    openwaStickerUploading = true;
    openwaRefreshStickerPopIfOpen();
    let addedCount = 0, dupCount = 0, failedCount = 0, lastErr = '';
    try {
      for (const file of batch) {
        if (!file.size) { failedCount += 1; lastErr = '包含空文件。'; continue; }
        if (file.size > OPENWA_STICKER_MAX_BYTES) { failedCount += 1; lastErr = '贴图文件超过 5 MB 上限。'; continue; }
        const details = JSON.stringify({ type: file.type || 'application/octet-stream' });
        let answer;
        try {
          const response = await fetch('/api/wa/stickers/upload', {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: new Blob([details, '\n', file]),
          });
          answer = { status: response.status, body: await response.json().catch(() => ({})) };
        } catch {
          answer = { status: 0, body: {} };
        }
        if (answer.status === 200 && answer.body?.sticker) {
          openwaUpsertSticker(answer.body.sticker);
          if (answer.body.added) addedCount += 1;
          else dupCount += 1;
        } else {
          failedCount += 1;
          lastErr = openwaStickerErrorMsg(answer, '上传贴图失败，请重试。');
          if (answer.body?.error === 'sticker-limit') break;
        }
      }
    } finally {
      openwaStickerUploading = false;
      openwaRefreshStickerPopIfOpen();
    }
    const parts = [];
    if (addedCount) parts.push(`已添加 ${addedCount} 张贴图`);
    if (dupCount) parts.push(`${dupCount} 张已在收藏夹中`);
    if (failedCount) parts.push(`${failedCount} 张未添加${lastErr ? `（${lastErr.replace(/。$/, '')}）` : ''}`);
    if (overflow) parts.push(`单次最多选择 ${OPENWA_STICKER_UPLOAD_BATCH_MAX} 张，已忽略其余 ${overflow} 张`);
    if (parts.length) toast(parts.join('，') + '。');
  }
  async function openwaSendSticker(c, stk) {
    if (!c || !stk?.id) return;
    if (openwaStickerSending.has(stk.id)) return;
    if (account(c.account)?.state !== 'online') return toast('号码尚未连接，贴图没有发出。');
    const digits = fidPhoneDigits(c.phone);
    if (!c.waChat && digits.length < 7) return toast('这位客户没有可用的 WhatsApp 号码。');
    const reply = openwaReplyMap.get(c.id) || null;
    const retryKey = `${c.id}|${c.account}|${stk.id}|${reply?.id || ''}`;
    const requestId = openwaStickerRetryReq.get(retryKey) || nextId('r');
    openwaStickerSending.add(stk.id);
    openwaRefreshStickerPopIfOpen();
    if (typeof aiClearCandidates === 'function') aiClearCandidates(c.id, false);
    let answer;
    try {
      answer = await openwaCall('POST', 'send-sticker', {
        account: c.account,
        to: c.waChat || digits + '@c.us',
        requestId,
        stickerId: stk.id,
        ...(reply?.id ? { quotedMessageId: reply.id } : {}),
      });
    } finally {
      openwaStickerSending.delete(stk.id);
    }
    if (answer.status !== 200 || !answer.body?.messageId) {
      const open = answer.status === 0 || answer.status === 502 || answer.body?.error === 'outcome-unknown';
      if (open) openwaStickerRetryReq.set(retryKey, requestId);
      else openwaStickerRetryReq.delete(retryKey);
      if (answer.body?.error === 'sticker-not-found') openwaRemoveSticker(stk.id);
      else openwaRefreshStickerPopIfOpen();
      return toast(openwaStickerErrorMsg(answer, '贴图没有发出，可重试。'));
    }
    openwaStickerRetryReq.delete(retryKey);
    if (reply && openwaReplyMap.get(c.id)?.id === reply.id && openwaReplyMap.get(c.id)?.localId === reply.localId) {
      openwaReplyMap.delete(c.id);
    }
    const sent = answer.body;
    const list = data.messages[c.id] ??= conversationMessages(c);
    let message = list.find(m => m.wa === sent.messageId);
    if (!message) {
      const sentAt = openwaAfterHandoffAt(list, sent.timestamp);
      message = {
        id: nextId('m'),
        side: 'out',
        time: openwaClock(sentAt),
        at: sentAt,
        wa: sent.messageId,
        request: requestId,
        status: 'sent',
        ...(reply ? { quoted: { id: reply.id, localId: reply.localId, side: reply.side, sender: reply.sender, body: reply.body } } : {}),
      };
      list.push(message);
      list.sort((x, y) => (x.at || 0) - (y.at || 0));
    }
    Object.assign(message, { text: openwaMediaText.sticker, type: 'sticker' });
    openwaStickerWaMap.set(sent.messageId, stk.id);
    const localStk = openwaStickers.find(s => s.id === stk.id);
    if (localStk) {
      localStk.usedAt = Number(sent.usedAt) || Date.now();
      openwaSortStickers();
    }
    openwaLearnChatFromSend(c, sent.messageId);
    if (list.at(-1) === message) Object.assign(c, { preview: openwaMediaText.sticker, last: message.time, lastAt: message.at });
    c.unread = 0;
    persist();
    openwaEmojiClose();
    openwaRefresh();
    if (ui.view === 'inbox' && selectedCustomer() === c) requestAnimationFrame(openwaShowEnd);
  }
  function openwaStickerRender(pop) {
    const body = pop.querySelector('.openwa-emoji-body');
    const foot = pop.querySelector('.openwa-emoji-foot');
    if (!body || !foot) return;
    if (!openwaStickersLoaded) {
      body.innerHTML = '<div class="openwa-emoji-empty">正在加载收藏贴图…</div>';
    } else if (!openwaStickers.length) {
      body.innerHTML = `<div class="openwa-sticker-empty">
        <span class="openwa-sticker-empty-ic" aria-hidden="true">${OPENWA_STICKER_SVG}</span>
        <strong>还没有收藏贴图</strong>
        <p>在聊天贴图上右键或点 <code>v</code> 菜单即可一键收藏，也可以上传本地图片转为贴图。</p>
        <button type="button" class="openwa-sticker-upload-btn is-primary" data-sticker-upload="1"${openwaStickerUploading ? ' disabled' : ''}>${OPENWA_UPLOAD_SVG}<span>${openwaStickerUploading ? '上传中…' : '上传本地贴图'}</span></button>
      </div>`;
    } else {
      const tiles = openwaStickers.map(s => {
        const busy = openwaStickerSending.has(s.id);
        const isGif = s.mime === 'image/gif';
        const tip = busy ? '正在发送贴图…' : isGif ? '点击发送（GIF 将转为静态贴图）' : '点击直接发送贴图';
        return `<div class="openwa-sticker-tile${busy ? ' is-busy' : ''}">
          <button type="button" class="openwa-sticker-send" data-sticker-send="${esc(s.id)}" title="${esc(tip)}" aria-label="${esc(tip)}"${busy ? ' disabled' : ''}>
            <img src="${esc(s.url)}" alt="收藏贴图" loading="lazy" decoding="async">
          </button>
          <button type="button" class="openwa-sticker-del" data-sticker-del="${esc(s.id)}" title="取消收藏" aria-label="取消收藏该贴图"${busy ? ' disabled' : ''}>×</button>
        </div>`;
      }).join('');
      body.innerHTML = `<div class="openwa-sticker-grid" role="list" aria-label="已收藏贴图">${tiles}</div>`;
    }
    foot.innerHTML = `<div class="openwa-emoji-preview"><span class="openwa-emoji-hint">WebP（含动态）/ PNG / JPG / GIF · ≤ 5 MB（${openwaStickers.length}/${openwaStickersMax}）</span></div>
      <button type="button" class="openwa-sticker-upload-btn" data-sticker-upload="1"${openwaStickerUploading ? ' disabled' : ''}>${OPENWA_UPLOAD_SVG}<span>${openwaStickerUploading ? '上传中…' : '上传贴图'}</span></button>`;
  }
  function openwaPickerSetPane(pop, pane) {
    if (!pop) return;
    const isComposer = openwaEmojiCtx?.mode === 'composer';
    const next = isComposer && pane === 'sticker' ? 'sticker' : 'emoji';
    if (isComposer) openwaPickerPane = next;
    openwaEmojiToneClose();
    pop.classList.toggle('is-sticker-pane', next === 'sticker');
    pop.querySelectorAll('[data-picker-pane]').forEach(btn => {
      const on = btn.dataset.pickerPane === next;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    const tabsEl = pop.querySelector('.openwa-emoji-tabs');
    const searchWrap = pop.querySelector('.openwa-emoji-search-wrap');
    if (tabsEl) tabsEl.hidden = next === 'sticker';
    if (searchWrap) searchWrap.hidden = next === 'sticker';
    if (next === 'sticker') {
      openwaStickerRender(pop);
      if (!openwaStickersLoaded) openwaLoadStickers();
    } else {
      openwaEmojiRenderList(pop);
      openwaEmojiRenderFooter(pop);
    }
  }
  function openwaEmojiOpen({ mode = 'composer', anchor = null, customer: targetCustomer = null, message = null } = {}) {
    const wasSame = $('#openwa-emoji-pop') && openwaEmojiCtx?.mode === mode && (!message || openwaEmojiCtx?.message?.id === message.id);
    openwaEmojiClose();
    openwaReactDetailClose();
    if (wasSame) return;
    openwaEmojiCtx = { mode, customer: targetCustomer, message };
    openwaEmojiQuery = '';
    const recent = openwaRecentEmojis();
    openwaEmojiTab = recent.length ? 'recent' : 'smileys';
    const isComposer = mode === 'composer';
    const activePane = isComposer ? openwaPickerPane : 'emoji';
    const pop = document.createElement('div');
    pop.id = 'openwa-emoji-pop';
    pop.className = 'openwa-emoji-pop' + (activePane === 'sticker' ? ' is-sticker-pane' : '');
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', mode === 'react' ? '选择表情回应' : '选择表情符号或贴图');
    const modeBarHTML = isComposer
      ? `<div class="openwa-picker-mode" role="tablist" aria-label="面板切换">
          <button type="button" class="openwa-picker-mode-btn${activePane === 'emoji' ? ' active' : ''}" role="tab" aria-selected="${activePane === 'emoji'}" data-picker-pane="emoji"><span class="openwa-picker-mode-ic" aria-hidden="true">${OPENWA_SMILEY_SVG}</span><span>表情</span></button>
          <button type="button" class="openwa-picker-mode-btn${activePane === 'sticker' ? ' active' : ''}" role="tab" aria-selected="${activePane === 'sticker'}" data-picker-pane="sticker"><span class="openwa-picker-mode-ic" aria-hidden="true">${OPENWA_STICKER_SVG}</span><span>贴图</span><small class="openwa-picker-mode-cnt" data-picker-sticker-count${openwaStickersLoaded && openwaStickers.length ? '' : ' hidden'}>${openwaStickersLoaded && openwaStickers.length ? openwaStickers.length : ''}</small></button>
        </div>`
      : '';
    const allTabs = [['recent', '最近'], ...OPENWA_EMOJI_FALLBACK_CATS];
    const tabsHTML = allTabs.map(([id, label]) =>
      `<button type="button" class="openwa-emoji-tab${openwaEmojiTab === id ? ' active' : ''}" role="tab" aria-selected="${openwaEmojiTab === id}" data-emoji-tab="${id}" title="${esc(label)}" aria-label="${esc(label)}"><span class="openwa-emoji-tab-ic" aria-hidden="true">${OPENWA_EMOJI_CAT_ICONS[id] || ''}</span></button>`
    ).join('');
    pop.innerHTML = `${modeBarHTML}
      <div class="openwa-emoji-tabs" role="tablist" aria-label="表情分类"${activePane === 'sticker' ? ' hidden' : ''}>${tabsHTML}</div>
      <div class="openwa-emoji-search-wrap"${activePane === 'sticker' ? ' hidden' : ''}><span class="openwa-emoji-search-ic" aria-hidden="true">${OPENWA_SEARCH_SVG}</span><input type="text" id="openwa-emoji-search" class="openwa-emoji-search" placeholder="搜索表情符号" autocomplete="off" spellcheck="false" aria-label="搜索表情符号"><button type="button" class="openwa-emoji-search-clear" data-emoji-search-clear aria-label="清空搜索" hidden>×</button></div>
      <div class="openwa-emoji-body" id="openwa-emoji-body"></div>
      <div class="openwa-emoji-foot"></div>
      ${isComposer ? `<input type="file" id="openwa-sticker-file" accept="${OPENWA_STICKER_ACCEPT}" multiple hidden>` : ''}`;
    if (activePane === 'sticker') {
      openwaStickerRender(pop);
    } else {
      openwaEmojiRenderList(pop);
      openwaEmojiRenderFooter(pop);
    }
    document.body.append(pop);
    const box = pop.getBoundingClientRect();
    const rect = anchor?.getBoundingClientRect ? anchor.getBoundingClientRect() : (anchor?.width || anchor?.height ? anchor : $('.openwa-emoji-btn')?.getBoundingClientRect?.());
    let left = rect ? rect.right - box.width : innerWidth - box.width - 24;
    let top = rect ? rect.top - box.height - 10 : innerHeight - box.height - 80;
    if (top < 8 && rect) top = rect.bottom + 10;
    left = Math.max(8, Math.min(left, innerWidth - box.width - 8));
    top = Math.max(8, Math.min(top, innerHeight - box.height - 8));
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;

    // Wire search input, scroll-spy, hover preview, right-click skin-tone menu, and sticker uploader
    const searchEl = pop.querySelector('#openwa-emoji-search');
    const clearBtn = pop.querySelector('[data-emoji-search-clear]');
    const bodyEl = pop.querySelector('#openwa-emoji-body');
    const stickerInput = pop.querySelector('#openwa-sticker-file');
    stickerInput?.addEventListener('change', () => {
      const files = stickerInput.files;
      if (files && files.length) openwaUploadStickers(files);
      stickerInput.value = '';
    });
    if (isComposer && !openwaStickersLoaded) openwaLoadStickers();
    searchEl?.addEventListener('input', () => {
      openwaEmojiQuery = searchEl.value;
      if (clearBtn) clearBtn.hidden = !openwaEmojiQuery;
      openwaEmojiToneClose();
      openwaEmojiRenderList(pop);
    });
    searchEl?.addEventListener('keydown', ev => {
      if (ev.key === 'Enter') {
        const first = bodyEl?.querySelector('[data-emoji-pick]');
        if (first) { ev.preventDefault(); first.click(); }
      } else if (ev.key === 'Escape' && searchEl.value) {
        ev.preventDefault();
        ev.stopPropagation();
        searchEl.value = '';
        openwaEmojiQuery = '';
        if (clearBtn) clearBtn.hidden = true;
        openwaEmojiRenderList(pop);
      }
    });
    let spyTick = 0;
    bodyEl?.addEventListener('scroll', () => {
      openwaEmojiToneClose();
      if (pop.classList.contains('is-sticker-pane')) return;
      if (openwaEmojiQuery.trim() || spyTick || performance.now() < openwaEmojiSpyLock) return;
      spyTick = requestAnimationFrame(() => {
        spyTick = 0;
        if (performance.now() < openwaEmojiSpyLock) return;
        const secs = bodyEl.querySelectorAll('[data-emoji-sec]');
        if (!secs.length) return;
        const bodyTop = bodyEl.getBoundingClientRect().top;
        let active = secs[0].dataset.emojiSec;
        if (bodyEl.scrollTop + bodyEl.clientHeight >= bodyEl.scrollHeight - 4) {
          active = secs[secs.length - 1].dataset.emojiSec;
        } else {
          for (const s of secs) {
            if (s.getBoundingClientRect().top - bodyTop <= 24) active = s.dataset.emojiSec;
            else break;
          }
        }
        if (active && active !== openwaEmojiTab) openwaEmojiSetActiveTab(pop, active);
      });
    }, { passive: true });
    bodyEl?.addEventListener('mouseover', ev => {
      const cell = ev.target.closest?.('.openwa-emoji-cell');
      if (!cell) return;
      const pv = pop.querySelector('#openwa-emoji-preview');
      if (!pv) return;
      const idx = cell.dataset.emojiIdx;
      const item = idx != null && openwaEmojiCatalog ? openwaEmojiCatalog.items[Number(idx)] : null;
      const ch = cell.dataset.emojiPick || '';
      const label = item?.name || '';
      pv.innerHTML = `<span class="openwa-emoji-pv-ch">${esc(ch)}</span><span class="openwa-emoji-pv-name">${esc(label || '最近使用')}</span>${item?.skin ? '<span class="openwa-emoji-pv-tip">右键换肤色</span>' : ''}`;
    });
    bodyEl?.addEventListener('contextmenu', ev => {
      const cell = ev.target.closest?.('.openwa-emoji-cell[data-emoji-idx]');
      if (!cell || !openwaEmojiCatalog) return;
      const item = openwaEmojiCatalog.items[Number(cell.dataset.emojiIdx)];
      if (!item?.skin) return;
      ev.preventDefault();
      openwaEmojiOpenTonePop(cell, item);
    });
    if (!openwaEmojiCatalog) {
      openwaEnsureEmojiCatalog().then(() => {
        if ($('#openwa-emoji-pop') === pop && !pop.classList.contains('is-sticker-pane')) openwaEmojiRenderList(pop);
      });
    }
  }
  async function openwaReactMessage(c, m, emoji) {
    if (!c || !m) return;
    if (!c.waChat || !m.wa) return toast('这条消息尚未关联 WhatsApp 消息 ID，无法添加回应。');
    if (account(c.account)?.state !== 'online') return toast('号码尚未连接，暂时无法添加表情回应。');
    const prev = m.reactions && typeof m.reactions === 'object' ? { ...m.reactions } : null;
    const requested = String(emoji || '').trim();
    const nextEmoji = !requested || prev?.me === requested ? '' : requested;
    const updated = { ...(prev || {}) };
    if (nextEmoji) updated.me = nextEmoji;
    else delete updated.me;
    if (Object.keys(updated).length) m.reactions = updated;
    else delete m.reactions;
    if (nextEmoji) openwaRememberEmoji(nextEmoji);
    persist();
    openwaRefresh();
    const answer = await openwaCall('POST', 'react', { account: c.account, chat: c.waChat, id: m.wa, emoji: nextEmoji });
    if (answer.status !== 200) {
      if (prev && Object.keys(prev).length) m.reactions = prev;
      else delete m.reactions;
      persist();
      openwaRefresh();
      return toast(openwaProblem(answer));
    }
  }
  let openwaPinsBusy = false;
  // Reconciles WhatsApp-side pinned, archived, muted and unread deltas authoritatively on the existing poll (0 extra OpenWA calls).
  async function openwaSyncPins(live = true) {
    if (openwaPinsBusy || window.WA_SITE.halted() || !openwaServer?.configured) return false;
    openwaPinsBusy = true;
    try {
      const answer = await openwaCall('GET', live ? 'pins?live=1' : 'pins');
      if (answer.status !== 200 || !answer.body?.accounts || typeof answer.body.accounts !== 'object') return false;
      const states = answer.body.states && typeof answer.body.states === 'object' ? answer.body.states : null;
      let changed = false;
      for (const [accId, list] of Object.entries(answer.body.accounts)) {
        if (!Array.isArray(list)) continue;
        const st = states?.[accId];
        const pinnedSet = new Set(Array.isArray(st?.pinned) ? st.pinned : list);
        const hasFull = Boolean(st && Array.isArray(st.archived) && Array.isArray(st.muted));
        const archivedSet = hasFull ? new Set(st.archived) : null;
        const mutedSet = hasFull ? new Set(st.muted) : null;
        const unreadMap = st?.unread && typeof st.unread === 'object' ? st.unread : null;
        const muteExpMap = st?.muteExpiration && typeof st.muteExpiration === 'object' ? st.muteExpiration : null;
        for (const c of data.customers) {
          if (c.account !== accId || !c.waChat) continue;
          const isWaPinned = pinnedSet.has(c.waChat);
          if (isWaPinned) {
            if (!c.pinned || !c.waPinned) {
              c.pinned = true;
              c.waPinned = true;
              changed = true;
            }
          } else if (c.waPinned) {
            delete c.pinned;
            delete c.waPinned;
            changed = true;
          }
          if (archivedSet) {
            const isWaArch = archivedSet.has(c.waChat);
            if (isWaArch) {
              if (!c.archived || !c.waArchived) {
                c.archived = true;
                c.waArchived = true;
                changed = true;
              }
            } else if (c.waArchived) {
              delete c.archived;
              delete c.waArchived;
              changed = true;
            }
          }
          if (mutedSet) {
            const isWaMuted = mutedSet.has(c.waChat);
            if (isWaMuted) {
              const exp = Number(muteExpMap?.[c.waChat]) || 0;
              if (!c.muted || !c.waMuted || (exp > 0 && c.muteUntil !== exp)) {
                c.muted = true;
                c.waMuted = true;
                if (exp > 0) c.muteUntil = exp;
                changed = true;
              }
            } else if (c.waMuted) {
              delete c.muted;
              delete c.waMuted;
              delete c.muteUntil;
              changed = true;
            }
          }
          if (unreadMap) {
            const key = `${accId}:${c.waChat}`;
            const liveU = Math.max(0, Math.trunc(Number(unreadMap[c.waChat]) || 0));
            const prevU = openwaLastWaUnread.get(key);
            openwaLastWaUnread.set(key, liveU);
            if (prevU !== undefined && prevU !== liveU) {
              if (prevU > 0 && liveU === 0 && (Number(c.unread) || 0) > 0 && !c.lastReaction?.unread) {
                c.unread = 0;
                changed = true;
              } else if (liveU > prevU && !openwaIsOpenVisibleChat(c) && liveU > (Number(c.unread) || 0)) {
                c.unread = liveU;
                changed = true;
              }
            }
          }
        }
      }
      if (changed) {
        persist();
        openwaRefresh();
      }
      return changed;
    } finally {
      openwaPinsBusy = false;
    }
  }
  async function openwaArchiveChat(c, archived, undoCb = null) {
    const chatId = openwaChatId(c);
    if (!chatId || !c?.account) return;
    const answer = await openwaCall('POST', 'archive', { account: c.account, chat: chatId, archive: Boolean(archived) });
    if (answer.status === 200 && answer.body?.synced) {
      if (archived && c.archived) { c.waArchived = true; persist(); }
      else if (!archived && !c.archived) { delete c.waArchived; persist(); }
      return toast(archived ? `已归档「${c.name}」（已同步到 WhatsApp）` : `已取消归档「${c.name}」（已同步到 WhatsApp）`, undoCb);
    }
    delete c.waArchived;
    persist();
    toast(archived ? `已归档「${c.name}」（暂未同步到手机，仅存站内）` : `已取消归档「${c.name}」（暂未同步到手机，仅存站内）`, undoCb);
  }
  async function openwaMuteChat(c, muted, muteUntil = null, durationLabel = '') {
    const chatId = openwaChatId(c);
    if (!chatId || !c?.account) return;
    const payload = { account: c.account, chat: chatId, muted: Boolean(muted) };
    if (muted && muteUntil !== null) payload.muteUntil = muteUntil;
    const answer = await openwaCall('POST', 'mute', payload);
    const labelPart = durationLabel ? ` · ${durationLabel}` : '';
    if (answer.status === 200 && answer.body?.synced) {
      if (muted && c.muted) {
        c.waMuted = true;
        if (answer.body.muteUntil) c.muteUntil = answer.body.muteUntil;
        persist();
        openwaRefresh();
      } else if (!muted && !c.muted) {
        delete c.waMuted;
        delete c.muteUntil;
        persist();
        openwaRefresh();
      }
      return toast(muted ? `已静音「${c.name}」的通知${labelPart}（已同步到 WhatsApp）` : `已恢复「${c.name}」的通知（已同步到 WhatsApp）`);
    }
    delete c.waMuted;
    persist();
    toast(muted ? `已静音「${c.name}」的通知${labelPart}（暂未同步到手机，仅存站内）` : `已恢复「${c.name}」的通知（暂未同步到手机，仅存站内）`);
  }
  function openwaOpenMuteModal(c) {
    if (!c) return;
    const online = openwaCanSyncChat(c);
    const body = `<div class="modal-body wa-mute-dialog">
      <p class="fid-field-help" style="margin:0 0 12px">${online ? '选择静音时长，将即时同步到 WhatsApp 手机端：' : '当前号码离线，静音设置将先保存在 SCRM 站内：'}</p>
      <div class="wa-mute-options">
        <button type="button" class="wa-remove-opt" data-mute-choice="8h">
          <strong>${icon('Clock')}8 小时</strong>
          <small>8 小时后自动恢复消息通知提醒</small>
        </button>
        <button type="button" class="wa-remove-opt" data-mute-choice="1w">
          <strong>${icon('Calendar')}1 周</strong>
          <small>7 天后自动恢复消息通知提醒</small>
        </button>
        <button type="button" class="wa-remove-opt" data-mute-choice="forever">
          <strong>${icon('BellOff')}始终静音</strong>
          <small>持续静音，直到你手动恢复通知</small>
        </button>
      </div>
    </div>`;
    fidDialog(`静音通知 · ${c.name}`, body, fidButton('取 消', 'close'));
    const dlg = $('#dialog');
    dlg.classList.remove('wa-list-dialog');
    dlg.classList.add('wa-msg-dialog');
    paintIcons(dlg);
    const applyChoice = choice => {
      const nowMs = Date.now();
      const map = {
        '8h': [nowMs + 8 * 3600 * 1000, '8 小时'],
        '1w': [nowMs + 7 * 86400 * 1000, '1 周'],
        forever: [OPENWA_MUTE_FOREVER_MS, '始终静音'],
      };
      const picked = map[choice];
      if (!picked) return;
      const [untilMs, label] = picked;
      c.muted = true;
      c.muteUntil = untilMs;
      persist();
      close();
      render();
      if (openwaCanSyncChat(c)) {
        openwaMuteChat(c, true, untilMs, label);
      } else {
        toast(`已静音「${c.name}」的通知 · ${label}（仅 SCRM 本地）`);
      }
    };
    dlg.querySelectorAll('[data-mute-choice]').forEach(btn => {
      btn.addEventListener('click', () => applyChoice(btn.dataset.muteChoice));
    });
  }
  async function openwaSetReadState(c, unread, { silent = false } = {}) {
    const chatId = openwaChatId(c);
    if (!chatId || !c?.account || account(c.account)?.state !== 'online') return false;
    const key = `${c.account}:${chatId}`;
    const wantUnread = Boolean(unread);
    const nowMs = Date.now();
    const prev = openwaReadPending.get(key);
    if (silent && !wantUnread && prev && prev.unread === false && nowMs - prev.at < 2000) return false;
    openwaReadPending.set(key, { unread: wantUnread, at: nowMs });
    openwaLastWaUnread.set(key, wantUnread ? Math.max(1, Number(c.unread) || 1) : 0);
    const answer = await openwaCall('POST', 'read', { account: c.account, chat: chatId, unread: wantUnread });
    const ok = answer.status === 200 && Boolean(answer.body?.synced);
    if (!silent) {
      if (ok) toast(wantUnread ? `已将「${c.name}」标为未读（已同步到 WhatsApp）` : `已将「${c.name}」标为已读（已同步到 WhatsApp）`);
      else toast(wantUnread ? `已将「${c.name}」标为未读（暂未同步到手机，仅存站内）` : `已将「${c.name}」标为已读（暂未同步到手机，仅存站内）`);
    }
    return ok;
  }
  async function openwaSyncContactName(c, name) {
    const chatId = openwaChatId(c);
    if (!chatId || !c?.account || openwaIsGroup(c) || !name) return false;
    const answer = await openwaCall('POST', 'contact/name', {
      account: c.account,
      chat: chatId,
      phone: c.phone || '',
      name,
    });
    if (answer.status === 200 && answer.body?.synced) {
      c.waName = name;
      persist();
      toast(`客户备注名已更新为「${name}」（已同步到 WhatsApp）。`);
      return true;
    }
    if (answer.status === 501) {
      toast(`客户备注名已更新为「${name}」（暂无法解析对方手机号，仅保存在 SCRM）。`);
      return false;
    }
    toast(`客户备注名已更新为「${name}」（暂未同步到手机，仅保存在 SCRM）。`);
    return false;
  }
  async function openwaClearChatRemote(c) {
    const chatId = openwaChatId(c);
    if (!chatId || !c?.account || account(c.account)?.state !== 'online') {
      return { ok: false, message: '当前号码未连接，无法同步清空手机端聊天记录。' };
    }
    const answer = await openwaCall('POST', 'chat/clear', { account: c.account, chat: chatId });
    if (answer.status === 200 && answer.body?.synced) return { ok: true };
    return { ok: false, message: openwaProblem(answer) || '清空手机端聊天记录失败，请稍后重试。' };
  }
  async function openwaDeleteChatRemote(c) {
    const chatId = openwaChatId(c);
    if (!chatId || !c?.account || account(c.account)?.state !== 'online') {
      return { ok: false, message: '当前号码未连接，无法同步删除手机端会话。' };
    }
    const answer = await openwaCall('POST', 'chat/delete', { account: c.account, chat: chatId });
    if (answer.status === 200 && answer.body?.synced) return { ok: true };
    return { ok: false, message: openwaProblem(answer) || '删除手机端会话失败，请稍后重试。' };
  }
  // Syncs chat pin/unpin with WhatsApp (up to WhatsApp's 3-pin cap; extra pins stay safely as SCRM-local pins).
  async function openwaPinChat(c, pinned) {
    if (!c?.waChat || !c.account) return;
    const answer = await openwaCall('POST', 'pin', { account: c.account, chat: c.waChat, pin: Boolean(pinned) });
    if (pinned) {
      if (answer.status === 200 && answer.body?.synced) {
        if (c.pinned) { c.waPinned = true; persist(); }
        return toast(`已置顶「${c.name}」（已同步到 WhatsApp）。`);
      }
      delete c.waPinned;
      persist();
      if (answer.status === 200 && answer.body?.reason === 'pin-limit') {
        openwaSyncPins(true).catch(() => {});
        return toast(`已置顶「${c.name}」（WhatsApp 已满 3 个置顶上限，已仅在 SCRM 本地置顶）。`);
      }
      return toast(`已置顶「${c.name}」（暂未同步到手机，已仅在 SCRM 本地置顶）。`);
    }
    if (answer.status === 200 && answer.body?.synced) return toast(`已取消置顶「${c.name}」（已同步到 WhatsApp）。`);
    toast(`已取消置顶「${c.name}」。`);
  }
  // Unified WhatsApp-style floating context menu: quick-reaction pill strip directly above the vertical action card.
  function openwaReactBarOpen(c, m, x, y, bubbleEl) {
    openwaReactBarClose();
    openwaReactDetailClose();
    openwaEmojiClose();
    openwaReactOpenedAt = Date.now();
    const mine = m.reactions?.me || '';
    const isLegacy = openwaIsLegacyMsg(c, m);
    const hasWa = Boolean(m.wa && !m.revoked && !isLegacy);
    const copyText = openwaCopyableText(c, m);
    const isPinned = Boolean(m.pinnedAt && (!m.pinUntil || m.pinUntil > Date.now()));
    const canEdit = openwaCanEdit(m);
    const wrap = document.createElement('div');
    wrap.className = 'msg-action-wrap';
    wrap.dataset.customer = c.id;
    wrap.dataset.msgId = m.id;
    const reactStrip = hasWa ? `<div class="msg-react-bar" role="toolbar" aria-label="快速表情回应">${
      OPENWA_QUICK_REACTIONS.map(e =>
        `<button type="button" class="msg-react-btn${mine === e ? ' active' : ''}" data-react-pick="${esc(e)}" aria-label="${mine === e ? '取消 ' : ''}${esc(e)}" title="${mine === e ? '再次点击取消回应' : '点击回应 ' + esc(e)}">${esc(e)}</button>`
      ).join('')
    }<button type="button" class="msg-react-btn msg-react-more" data-react-more="1" aria-label="更多表情" title="更多表情">+</button></div>` : '';
    const item = (act, glyph, label, cls = '') => `<button type="button" class="msg-menu-item${cls ? ' ' + cls : ''}" role="menuitem" data-msg-act="${act}">${glyph}<span>${label}</span></button>`;
    const canStickerFav = Boolean(m && m.type === 'sticker' && !m.revoked && m.wa && (m.mediaAccount || c.account) && (m.mediaChat || c.waChat));
    const favStickerId = canStickerFav ? (openwaStickerWaMap.get(m.wa) || '') : '';
    const menuItems = [
      hasWa ? item('reply', icon('Reply'), '回复') : '',
      copyText ? item('copy', icon('Copy'), '复制') : '',
      canStickerFav ? item(favStickerId ? 'unfav-sticker' : 'fav-sticker', icon('Heart'), favStickerId ? '取消收藏贴图' : '收藏贴图', favStickerId ? 'is-sticker-fav' : '') : '',
      hasWa ? item('react', `<span class="icon" aria-hidden="true">${OPENWA_SMILEY_SVG}</span>`, '留下心情') : '',
      hasWa ? item('forward', icon('Forward'), '转发') : '',
      hasWa ? item(isPinned ? 'unpin' : 'pin', icon(isPinned ? 'PinOff' : 'Pin'), isPinned ? '取消置顶' : '置顶') : (isPinned ? item('unpin', icon('PinOff'), '取消置顶') : ''),
      hasWa ? item('star', icon('Star'), m.starred ? '取消星标' : '添加星标') : '',
      canEdit ? item('edit', icon('Pencil'), '编辑') : '',
      copyText ? item('add-note', icon('StickyNote'), '将文字添加到客户备注') : '',
    ].filter(Boolean);
    const mobile = openwaIsMobile();
    const menuCard = `<div class="msg-action-menu" role="menu" aria-label="消息操作">
      ${isLegacy ? '<div class="msg-menu-note">旧号历史记录 · 仅支持本地操作</div>' : ''}
      ${menuItems.join('')}
      ${menuItems.length ? '<div class="msg-action-sep" role="separator"></div>' : ''}
      ${item('delete', icon('Trash2'), '删除', 'is-danger')}
      ${mobile ? '<button type="button" class="msg-sheet-cancel" data-msg-sheet-cancel="1">取消</button>' : ''}
    </div>`;
    wrap.innerHTML = (mobile ? '<span class="wa-sheet-handle" aria-hidden="true"></span>' : '') + reactStrip + menuCard;
    if (mobile) {
      wrap.classList.add('is-sheet');
      const bd = document.createElement('div');
      bd.className = 'wa-sheet-backdrop';
      bd.dataset.sheetFor = 'msg';
      bd.addEventListener('click', openwaReactBarClose);
      document.body.append(bd);
    }
    document.body.append(wrap);
    paintIcons(wrap);
    if (!mobile) {
      const box = wrap.getBoundingClientRect();
      const rect = bubbleEl?.getBoundingClientRect ? bubbleEl.getBoundingClientRect() : (bubbleEl?.width || bubbleEl?.height ? bubbleEl : null);
      let left = x ? x : (rect ? (m.side === 'out' ? rect.right - box.width : rect.left) : innerWidth / 2 - box.width / 2);
      let top = y ? y - 44 : (rect ? rect.top - 48 : innerHeight / 2 - box.height / 2);
      if (top + box.height > innerHeight - 10) top = Math.max(10, (y || (rect ? rect.bottom : innerHeight)) - box.height);
      left = Math.max(10, Math.min(left, innerWidth - box.width - 10));
      top = Math.max(10, Math.min(top, innerHeight - box.height - 10));
      wrap.style.left = `${left}px`;
      wrap.style.top = `${top}px`;
    }
    wrap.querySelector('.msg-menu-item, .msg-react-btn')?.focus({ preventScroll: true });
    if (canStickerFav && !openwaStickersLoaded) {
      openwaLoadStickers().then(() => {
        if (!wrap.isConnected || !openwaStickerWaMap.has(m.wa)) return;
        const btn = wrap.querySelector('[data-msg-act="fav-sticker"]');
        if (!btn) return;
        btn.dataset.msgAct = 'unfav-sticker';
        btn.classList.add('is-sticker-fav');
        const span = btn.querySelector('span');
        if (span) span.textContent = '取消收藏贴图';
      });
    }
  }
  // WhatsApp-style "N 个心情" popover when clicking a reaction pill under a message bubble.
  function openwaReactDetailRender(card, c, m, activeFilter = 'all') {
    const entries = openwaReactionEntries(m);
    if (!entries.length) return openwaReactDetailClose();
    const counts = new Map();
    for (const { emoji } of entries) counts.set(emoji, (counts.get(emoji) || 0) + 1);
    const distinct = [...counts.entries()];
    const filter = activeFilter !== 'all' && counts.has(activeFilter) ? activeFilter : (distinct.length === 1 ? distinct[0][0] : 'all');
    const tabs = (distinct.length > 1
      ? `<button type="button" class="msg-react-detail-tab${filter === 'all' ? ' active' : ''}" data-react-detail-tab="all">全部 <span>${entries.length}</span></button>`
      : '')
      + distinct.map(([emoji, count]) =>
        `<button type="button" class="msg-react-detail-tab${filter === emoji ? ' active' : ''}" data-react-detail-tab="${esc(emoji)}"><span>${esc(emoji)}</span><small>${count}</small></button>`
      ).join('');
    const shown = filter === 'all' ? entries : entries.filter(item => item.emoji === filter);
    const rows = shown.map(({ mine, emoji }) => {
      if (mine) {
        return `<button type="button" class="msg-react-detail-row is-mine" data-react-detail-remove="1">
          ${openwaSelfAvatar(c, 'small')}
          <span class="msg-react-detail-who"><strong>你</strong><small>点击可移除</small></span>
          <span class="msg-react-detail-emoji">${esc(emoji)}</span>
        </button>`;
      }
      return `<div class="msg-react-detail-row">
        ${avatar(c, 'small')}
        <span class="msg-react-detail-who"><strong>${esc(c.name)}</strong></span>
        <span class="msg-react-detail-emoji">${esc(emoji)}</span>
      </div>`;
    }).join('');
    card.innerHTML = `<div class="msg-react-detail-head">
        <h3>${entries.length} 个心情</h3>
        <div class="msg-react-detail-tabs">
          <button type="button" class="msg-react-detail-add" data-react-detail-add="1" aria-label="更改或添加心情" title="更改或添加心情"><span class="icon" aria-hidden="true">${OPENWA_SMILEY_PLUS_SVG}</span></button>
          ${tabs}
        </div>
      </div>
      <div class="msg-react-detail-list">${rows}</div>`;
  }
  function openwaReactDetailOpen(c, m, anchorEl, initialFilter = 'all') {
    const existing = $('.msg-react-detail');
    const wasSame = existing && existing.dataset.msgId === m.id;
    openwaReactDetailClose();
    openwaReactBarClose();
    openwaEmojiClose();
    if (wasSame) return;
    if (!openwaReactionEntries(m).length) return;
    const card = document.createElement('div');
    card.className = 'msg-react-detail';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', '心情回应详情');
    card.dataset.customer = c.id;
    card.dataset.msgId = m.id;
    openwaReactDetailRender(card, c, m, initialFilter);
    document.body.append(card);
    const box = card.getBoundingClientRect();
    const rect = anchorEl?.getBoundingClientRect?.();
    let left = rect ? rect.left : innerWidth / 2 - box.width / 2;
    let top = rect ? rect.top - box.height - 10 : innerHeight / 2 - box.height / 2;
    if (top < 8 && rect) top = rect.bottom + 8;
    left = Math.max(8, Math.min(left, innerWidth - box.width - 8));
    top = Math.max(8, Math.min(top, innerHeight - box.height - 8));
    card.style.left = `${left}px`;
    card.style.top = `${top}px`;
  }
  document.addEventListener('contextmenu', event => {
    const bubble = event.target.closest?.('#messages .message-row .message-bubble');
    if (!bubble) return;
    if (window.getSelection()?.toString().trim()) return;
    const row = bubble.closest('.message-row'), c = selectedCustomer();
    if (openwaIsMsgSelectMode(c)) { event.preventDefault(); return; }
    const m = c && (data.messages[c.id] || []).find(item => item.id === row?.dataset.msgId || (row?.dataset.waId && item.wa === row.dataset.waId));
    if (!c || !m) return;
    event.preventDefault();
    openwaReactBarOpen(c, m, event.clientX, event.clientY, bubble);
  });
  // Touch long-press on message bubbles opens the WhatsApp reaction & action menu on mobile devices (no hover/right-click).
  {
    let msgPressTimer = 0, msgPressStart = null;
    const cancelMsgPress = () => { if (msgPressTimer) { clearTimeout(msgPressTimer); msgPressTimer = 0; } msgPressStart = null; };
    document.addEventListener('touchstart', event => {
      if (event.touches.length !== 1) return cancelMsgPress();
      const bubble = event.target.closest?.('#messages .message-row .message-bubble');
      if (!bubble || event.target.closest?.('a, button, audio, video, input')) return cancelMsgPress();
      const row = bubble.closest('.message-row'), c = selectedCustomer();
      if (!c || openwaIsMsgSelectMode(c)) return cancelMsgPress();
      const m = (data.messages[c.id] || []).find(item => item.id === row?.dataset.msgId || (row?.dataset.waId && item.wa === row.dataset.waId));
      if (!m) return cancelMsgPress();
      const touch = event.touches[0];
      cancelMsgPress();
      msgPressStart = { x: touch.clientX, y: touch.clientY };
      msgPressTimer = setTimeout(() => {
        msgPressTimer = 0;
        if (!bubble.isConnected) return;
        try { navigator.vibrate?.(12); } catch {}
        openwaReactBarOpen(c, m, msgPressStart?.x || 0, msgPressStart?.y || 0, bubble);
        msgPressStart = null;
      }, 340);
    }, { passive: true });
    document.addEventListener('touchmove', event => {
      if (!msgPressTimer || !msgPressStart || !event.touches.length) return;
      const t = event.touches[0];
      if (Math.hypot(t.clientX - msgPressStart.x, t.clientY - msgPressStart.y) > 10) cancelMsgPress();
    }, { passive: true });
    document.addEventListener('touchend', cancelMsgPress, { passive: true });
    document.addEventListener('touchcancel', cancelMsgPress, { passive: true });
  }
  // Capture-phase click interceptor for WhatsApp multi-select message mode: clicking anywhere on a row toggles its checkbox.
  document.addEventListener('click', event => {
    const selRow = event.target.closest?.('#messages.is-msg-select .message-row');
    if (!selRow) return;
    const c = selectedCustomer();
    if (!openwaIsMsgSelectMode(c)) return;
    event.preventDefault();
    event.stopPropagation();
    const m = (data.messages[c.id] || []).find(item => item.id === selRow.dataset.msgId || (selRow.dataset.waId && item.wa === selRow.dataset.waId));
    if (m) openwaToggleMsgSelect(c, m, selRow);
  }, true);
  function openwaCommitCustomerName(c, rawValue) {
    if (!c) return false;
    const prev = String(c.name || '').trim();
    const next = String(rawValue || '').trim().slice(0, 60);
    if (!c.waName && prev) c.waName = prev;
    let target = next;
    let restored = false;
    if (!target) {
      target = String(c.waName || c.phone || 'WhatsApp 客户').trim();
      delete c.nameManual;
      restored = true;
    }
    if (target === prev) return false;
    c.name = target;
    c.initials = initial(target);
    if (!restored) c.nameManual = true;
    c.updatedAt = new Date().toISOString();
    if (typeof addActivity === 'function') {
      addActivity(c.id, restored ? `恢复默认客户名称：「${prev}」→「${target}」` : `修改客户备注名：「${prev}」→「${target}」`);
    }
    persist();
    render();
    if ($('#dialog')?.open && $('#dialog .profile-dialog')) {
      $('#dialog .profile-dialog').innerHTML = profileHTML(c, true);
      paintIcons($('#dialog'));
    }
    if (restored) {
      toast(`已恢复默认客户名称「${target}」（仅 SCRM 本地，未删除手机通讯录）。`);
    } else if (!openwaIsGroup(c) && openwaCanSyncChat(c)) {
      toast(`客户备注名已更新为「${target}」，正在同步到 WhatsApp…`);
      openwaSyncContactName(c, target);
    } else {
      toast(`客户备注名已更新为「${target}」（仅 SCRM 本地）。`);
    }
    return true;
  }
  function openwaStartEditCustomerName(cid, hostRow) {
    const c = customer(cid);
    if (!c || !hostRow || hostRow.querySelector('#chat-name-input')) return;
    const savedHTML = hostRow.innerHTML;
    hostRow.classList.add('is-editing');
    hostRow.innerHTML = `<div class="chat-name-edit-wrap">
      <input type="text" class="chat-name-input" id="chat-name-input" value="${esc(c.name || '')}" maxlength="60" placeholder="输入客户备注名（留空恢复默认）" aria-label="修改客户备注名">
      <button type="button" class="chat-name-op is-save" data-chat-name-save aria-label="保存备注名" title="保存（Enter）">${icon('Check')}</button>
      <button type="button" class="chat-name-op is-cancel" data-chat-name-cancel aria-label="取消修改" title="取消（Esc）">${icon('X')}</button>
    </div>`;
    paintIcons(hostRow);
    const input = hostRow.querySelector('#chat-name-input');
    const saveBtn = hostRow.querySelector('[data-chat-name-save]');
    const cancelBtn = hostRow.querySelector('[data-chat-name-cancel]');
    let done = false;
    const restore = () => {
      hostRow.classList.remove('is-editing');
      hostRow.innerHTML = savedHTML;
      paintIcons(hostRow);
      if (openwaStale) openwaRefresh();
    };
    const commit = () => {
      if (done) return;
      done = true;
      const val = input.value;
      const changed = openwaCommitCustomerName(c, val);
      if (!changed) restore();
    };
    const cancel = () => {
      if (done) return;
      done = true;
      restore();
    };
    saveBtn?.addEventListener('mousedown', ev => ev.preventDefault());
    cancelBtn?.addEventListener('mousedown', ev => ev.preventDefault());
    saveBtn?.addEventListener('click', commit);
    cancelBtn?.addEventListener('click', cancel);
    input?.addEventListener('keydown', ev => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); commit(); }
      else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); cancel(); }
    });
    input?.addEventListener('blur', () => {
      if (!done) commit();
    });
    input?.focus();
    input?.select();
  }

  document.addEventListener('click', event => {
    if (event.target.closest?.('[data-msg-sheet-cancel]')) {
      event.preventDefault();
      openwaReactBarClose();
      return;
    }
    const editNameBtn = event.target.closest?.('[data-wa-edit-name]');
    if (editNameBtn) {
      event.preventDefault();
      // On mobile chat header, tapping the customer name opens the 360° dossier (just like WhatsApp/WeChat);
      // inline renaming stays active inside the dossier and on desktop.
      if (openwaIsMobile() && editNameBtn.closest('.chat-heading')) {
        const targetCust = customer(editNameBtn.dataset.waEditName);
        if (openwaIsGroup(targetCust)) openwaOpenGroupInfo(targetCust.id);
        else openProfile(editNameBtn.dataset.waEditName);
        return;
      }
      const row = editNameBtn.closest('[data-chat-name-row]');
      if (row) openwaStartEditCustomerName(editNameBtn.dataset.waEditName, row);
      return;
    }
    if (openwaIsMobile() && event.target.closest?.('.chat-heading .chat-person') && !event.target.closest('button, input')) {
      const c = selectedCustomer();
      if (c) {
        if (openwaIsGroup(c)) openwaOpenGroupInfo(c.id);
        else openProfile(c.id);
        return;
      }
    }
    const selExit = event.target.closest?.('[data-wa-sel-exit]');
    if (selExit) {
      openwaExitMsgSelect(true);
      return;
    }
    const selAct = event.target.closest?.('.wa-msg-select-bar [data-wa-sel-act]');
    if (selAct) {
      const c = selectedCustomer();
      const picked = openwaSelectedMessages(c);
      const act = selAct.dataset.waSelAct;
      if (!c || !picked.length) return;
      if (act === 'forward') return openwaOpenForwardModal(c, picked);
      if (act === 'star') return openwaBatchStar(c, picked);
      if (act === 'copy') return openwaBatchCopy(c, picked);
      if (act === 'delete') return openwaOpenBatchDeleteModal(c, picked);
      return;
    }
    const quoteJump = event.target.closest?.('[data-wa-jump]');
    if (quoteJump) {
      openwaJumpToMessage(quoteJump.dataset.waJump || '', quoteJump.dataset.waJumpWa || '');
      return;
    }
    const pinJump = event.target.closest?.('[data-wa-pin-jump]');
    if (pinJump) {
      const c = selectedCustomer();
      const mid = pinJump.dataset.waPinJump || '';
      openwaJumpToMessage(mid);
      if (c) {
        const pinned = openwaActivePinned(c);
        if (pinned.length > 1) {
          openwaPinCycle.set(c.id, ((openwaPinCycle.get(c.id) || 0) + 1) % pinned.length);
          const banner = $('.wa-pinned-banner');
          if (banner) {
            const fresh = document.createElement('div');
            fresh.innerHTML = openwaPinnedBannerHTML(c);
            const next = fresh.firstElementChild;
            if (next) { banner.replaceWith(next); paintIcons(next); }
          }
        }
      }
      return;
    }
    const pinUnpin = event.target.closest?.('[data-wa-pin-unpin]');
    if (pinUnpin) {
      const c = selectedCustomer();
      const m = c && (data.messages[c.id] || []).find(item => item.id === pinUnpin.dataset.waPinUnpin);
      if (c && m) openwaUnpinMessage(c, m);
      return;
    }
    const pickerPaneBtn = event.target.closest?.('#openwa-emoji-pop [data-picker-pane]');
    if (pickerPaneBtn) {
      openwaPickerSetPane($('#openwa-emoji-pop'), pickerPaneBtn.dataset.pickerPane);
      return;
    }
    const stickerUploadBtn = event.target.closest?.('#openwa-emoji-pop [data-sticker-upload]');
    if (stickerUploadBtn) {
      $('#openwa-emoji-pop #openwa-sticker-file')?.click();
      return;
    }
    const stickerDelBtn = event.target.closest?.('#openwa-emoji-pop [data-sticker-del]');
    if (stickerDelBtn) {
      event.stopPropagation();
      openwaDeleteStickerById(stickerDelBtn.dataset.stickerDel);
      return;
    }
    const stickerSendBtn = event.target.closest?.('#openwa-emoji-pop [data-sticker-send]');
    if (stickerSendBtn) {
      const stk = openwaStickers.find(s => s.id === stickerSendBtn.dataset.stickerSend);
      const c = selectedCustomer();
      if (c && stk) openwaSendSticker(c, stk);
      return;
    }
    const tab = event.target.closest?.('#openwa-emoji-pop [data-emoji-tab]');
    if (tab) {
      const pop = $('#openwa-emoji-pop');
      if (pop) {
        const targetId = tab.dataset.emojiTab;
        const searchEl = pop.querySelector('#openwa-emoji-search');
        const clearBtn = pop.querySelector('[data-emoji-search-clear]');
        if (openwaEmojiQuery) {
          openwaEmojiQuery = '';
          if (searchEl) searchEl.value = '';
          if (clearBtn) clearBtn.hidden = true;
          openwaEmojiRenderList(pop);
        }
        openwaEmojiToneClose();
        openwaEmojiSpyLock = performance.now() + 180;
        openwaEmojiSetActiveTab(pop, targetId);
        const body = pop.querySelector('#openwa-emoji-body');
        const sec = body?.querySelector(`[data-emoji-sec="${targetId}"]`);
        if (body && sec) {
          const top = sec.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop - 4;
          body.scrollTop = Math.max(0, top);
        } else if (body && targetId === 'recent') {
          body.scrollTop = 0;
        }
      }
      return;
    }
    const clearSearch = event.target.closest?.('#openwa-emoji-pop [data-emoji-search-clear]');
    if (clearSearch) {
      const pop = $('#openwa-emoji-pop');
      const searchEl = pop?.querySelector('#openwa-emoji-search');
      openwaEmojiQuery = '';
      if (searchEl) { searchEl.value = ''; searchEl.focus(); }
      clearSearch.hidden = true;
      if (pop) openwaEmojiRenderList(pop);
      return;
    }
    const toneBtn = event.target.closest?.('#openwa-emoji-pop [data-emoji-tone]');
    if (toneBtn) {
      const pop = $('#openwa-emoji-pop');
      openwaSetEmojiTone(Number(toneBtn.dataset.emojiTone));
      if (pop) {
        openwaEmojiRenderList(pop, { preserveScroll: true });
        openwaEmojiRenderFooter(pop);
      }
      return;
    }
    const emojiPick = event.target.closest?.('#openwa-emoji-pop [data-emoji-pick], #openwa-emoji-tone-pop [data-emoji-pick]');
    if (emojiPick) {
      const emoji = emojiPick.dataset.emojiPick;
      if (openwaEmojiCtx?.mode === 'react' && openwaEmojiCtx.customer && openwaEmojiCtx.message) {
        const { customer: tc, message: tm } = openwaEmojiCtx;
        openwaEmojiClose();
        return openwaReactMessage(tc, tm, emoji);
      }
      return openwaInsertEmoji(emoji, true);
    }
    const trigger = event.target.closest?.('#messages .message-row [data-wa-react-trigger], #messages .message-row [data-wa-menu-trigger]');
    if (trigger) {
      const row = trigger.closest('.message-row'), bubble = row?.querySelector('.message-bubble'), c = selectedCustomer();
      const m = c && (data.messages[c.id] || []).find(item => item.id === row?.dataset.msgId || (row?.dataset.waId && item.wa === row.dataset.waId));
      if (c && m) openwaReactBarOpen(c, m, 0, 0, bubble || trigger);
      return;
    }
    const reactPick = event.target.closest?.('.msg-action-wrap [data-react-pick]');
    if (reactPick) {
      const wrap = reactPick.closest('.msg-action-wrap');
      const c = customer(wrap?.dataset.customer), m = c && (data.messages[c.id] || []).find(item => item.id === wrap?.dataset.msgId);
      openwaReactBarClose();
      if (c && m) openwaReactMessage(c, m, reactPick.dataset.reactPick);
      return;
    }
    const reactMore = event.target.closest?.('.msg-action-wrap [data-react-more]');
    if (reactMore) {
      const wrap = reactMore.closest('.msg-action-wrap');
      const c = customer(wrap?.dataset.customer), m = c && (data.messages[c.id] || []).find(item => item.id === wrap?.dataset.msgId);
      const anchor = wrap?.getBoundingClientRect?.();
      openwaReactBarClose();
      if (c && m) openwaEmojiOpen({ mode: 'react', anchor, customer: c, message: m });
      return;
    }
    const menuAct = event.target.closest?.('.msg-action-wrap [data-msg-act]');
    if (menuAct) {
      const wrap = menuAct.closest('.msg-action-wrap');
      const c = customer(wrap?.dataset.customer), m = c && (data.messages[c.id] || []).find(item => item.id === wrap?.dataset.msgId);
      const anchor = wrap?.getBoundingClientRect?.();
      const act = menuAct.dataset.msgAct;
      openwaReactBarClose();
      if (!c || !m) return;
      if (act === 'reply') return openwaStartReply(c, m);
      if (act === 'fav-sticker') return openwaFavoriteSticker(c, m);
      if (act === 'unfav-sticker') return openwaUnfavoriteSticker(c, m);
      if (act === 'copy') {
        const text = openwaCopyableText(c, m);
        if (text) openwaCopyText(text, '已复制消息文字。');
        return;
      }
      if (act === 'react') return openwaEmojiOpen({ mode: 'react', anchor, customer: c, message: m });
      if (act === 'forward') return openwaEnterMsgSelect(c, m);
      if (act === 'pin') return openwaOpenPinModal(c, m);
      if (act === 'unpin') return openwaUnpinMessage(c, m);
      if (act === 'star') return openwaStarMessage(c, m, !m.starred);
      if (act === 'edit') return openwaOpenEditModal(c, m);
      if (act === 'add-note') return openwaAddMessageToNotes(c, m);
      if (act === 'delete') return openwaOpenDeleteModal(c, m);
      return;
    }
    const detailTab = event.target.closest?.('.msg-react-detail [data-react-detail-tab]');
    if (detailTab) {
      const card = detailTab.closest('.msg-react-detail');
      const c = customer(card?.dataset.customer), m = c && (data.messages[c.id] || []).find(item => item.id === card?.dataset.msgId);
      if (c && m) openwaReactDetailRender(card, c, m, detailTab.dataset.reactDetailTab);
      return;
    }
    const detailAdd = event.target.closest?.('.msg-react-detail [data-react-detail-add]');
    if (detailAdd) {
      const card = detailAdd.closest('.msg-react-detail');
      const c = customer(card?.dataset.customer), m = c && (data.messages[c.id] || []).find(item => item.id === card?.dataset.msgId);
      const anchor = detailAdd.getBoundingClientRect();
      openwaReactDetailClose();
      if (c && m) openwaReactBarOpen(c, m, 0, 0, anchor);
      return;
    }
    const detailRemove = event.target.closest?.('.msg-react-detail [data-react-detail-remove]');
    if (detailRemove) {
      const card = detailRemove.closest('.msg-react-detail');
      const c = customer(card?.dataset.customer), m = c && (data.messages[c.id] || []).find(item => item.id === card?.dataset.msgId);
      openwaReactDetailClose();
      if (c && m) openwaReactMessage(c, m, '');
      return;
    }
    const pill = event.target.closest?.('#messages .message-row[data-wa-id] [data-wa-react-pill]');
    if (pill) {
      const row = pill.closest('.message-row'), c = selectedCustomer();
      const m = c && (data.messages[c.id] || []).find(item => item.id === row?.dataset.msgId || item.wa === row?.dataset.waId);
      if (c && m) openwaReactDetailOpen(c, m, pill, pill.dataset.waReactPill);
      return;
    }
    if ($('#openwa-emoji-tone-pop') && !event.target.closest?.('#openwa-emoji-tone-pop')) openwaEmojiToneClose();
    if ($('#openwa-emoji-pop') && !event.target.closest?.('#openwa-emoji-pop, #openwa-emoji-tone-pop, [data-action="openwaEmoji"], .msg-action-wrap, .msg-react-detail')) openwaEmojiClose();
    if ($('.msg-action-wrap') && !event.target.closest?.('.msg-action-wrap, [data-wa-react-trigger], [data-wa-menu-trigger], .msg-react-detail')) openwaReactBarClose();
    if ($('.msg-react-detail') && !event.target.closest?.('.msg-react-detail, [data-wa-react-pill]')) openwaReactDetailClose();
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if ($('#openwa-emoji-tone-pop')) { event.preventDefault(); return openwaEmojiToneClose(); }
    if ($('#openwa-emoji-pop')) { event.preventDefault(); return openwaEmojiClose(); }
    if ($('.msg-action-wrap')) { event.preventDefault(); return openwaReactBarClose(); }
    if ($('.msg-react-detail')) { event.preventDefault(); return openwaReactDetailClose(); }
    if (!$('#dialog')?.open && openwaMsgSelect.active) { event.preventDefault(); return openwaExitMsgSelect(true); }
    if (document.activeElement?.id === 'composer-text' && selectedCustomer() && openwaReplyMap.has(selectedCustomer().id)) {
      event.preventDefault();
      openwaCancelReply(selectedCustomer());
    }
  });
  addEventListener('scroll', event => {
    if (event.target?.closest?.('#openwa-emoji-pop, #openwa-emoji-tone-pop, .msg-react-detail, .msg-action-wrap, .wa-list-popover')) return;
    if (!openwaIsMobile()) {
      const t = event.target;
      const isMsgScroll = t === document || t === document.documentElement || t === document.body || t?.id === 'messages';
      if (!isMsgScroll || Date.now() < (window.__waIgnoreMenuScrollUntil || 0)) return;
      if (Date.now() - openwaReactOpenedAt >= 250) openwaReactBarClose();
      openwaReactDetailClose();
      openwaEmojiClose();
    }
  }, true);
  addEventListener('resize', () => {
    // On mobile, opening the soft keyboard changes innerHeight without changing innerWidth:
    // never tear down an open emoji picker or bottom sheet when typing/searching inside it.
    if (openwaIsMobile() && innerWidth === mobLastWinW) return;
    mobLastWinW = innerWidth;
    openwaReactBarClose();
    openwaReactDetailClose();
    openwaEmojiClose();
  });
  addEventListener('blur', () => {
    if (openwaIsMobile()) return;
    openwaReactBarClose();
    openwaReactDetailClose();
    openwaEmojiClose();
  });
  // Mobile left-edge swipe-right returns from active chat to conversation list (iOS/Android native gesture).
  {
    let edgeStart = null;
    document.addEventListener('touchstart', event => {
      if (!openwaIsMobile() || ui.view !== 'inbox' || !ui.mobileChat || $('#dialog')?.open || event.touches.length !== 1) { edgeStart = null; return; }
      const t = event.touches[0];
      edgeStart = t.clientX <= 32 ? { x: t.clientX, y: t.clientY } : null;
    }, { passive: true });
    document.addEventListener('touchend', event => {
      if (!edgeStart || !event.changedTouches.length) return;
      const t = event.changedTouches[0];
      const dx = t.clientX - edgeStart.x, dy = Math.abs(t.clientY - edgeStart.y);
      edgeStart = null;
      if (dx > 72 && dy < 48) {
        ui.mobileChat = false;
        fid.chatOpen = false;
        mobComposerTray = false;
        mobCrmOpen = false;
        if (window.WA_ROUTER) window.WA_ROUTER.back('/inbox');
        else render();
      }
    }, { passive: true });
  }
  document.addEventListener('focusin', event => {
    if (event.target?.id === 'composer-text' && mobComposerTray) {
      mobComposerTray = false;
      const tray = $('#mob-composer-tray');
      if (tray) { tray.hidden = true; tray.classList.remove('is-open'); }
    }
  });
  document.addEventListener('click', event => {
    const tile = event.target.closest?.('#mob-composer-tray .mob-tray-tile');
    if (tile && !tile.hasAttribute('data-ai-guard')) {
      mobComposerTray = false;
      const tray = $('#mob-composer-tray');
      if (tray) { tray.hidden = true; tray.classList.remove('is-open'); }
    }
  }, true);
  // Draws the line above the message box and the send button again, as the page does while a message is typed.
  // The line takes room from the conversation: one that showed its end goes on showing it.
  function openwaShowFile(c) {
    const box = $('#translation-preview');
    if (ui.view !== 'inbox' || selectedCustomer() !== c || !box) return;
    box.innerHTML = previewHTML(c);
    paintIcons(box);
    updateSendState(c);
    if (openwaAtEnd) openwaShowEnd();
  }
  // Takes one file off a conversation — or, when none is named, all of them.
  function openwaDetach(id, item) {
    const held = openwaFiles.get(id);
    if (!held) return;
    for (const gone of item ? [item] : held.list) if (gone.url && gone.url.startsWith('blob:')) URL.revokeObjectURL(gone.url);
    held.list = item ? held.list.filter(other => other !== item) : [];
    if (held.list.length) return void (ui.attachments[id] = openwaFilesLabel(held.list.length));
    openwaFiles.delete(id);
    delete ui.attachments[id];
  }
  // Adds files to the ones that wait. What cannot be sent — an empty file, one that is too large, more than ten —
  // is left out, and one sentence says so.
  function openwaAttach(files) {
    const c = selectedCustomer();
    if (!c || !files.length || ui.view !== 'inbox' || !$('#composer-text')) return;
    const held = openwaFiles.get(c.id) || { list: [], sending: false };
    if (held.sending) return toast('文件还在发送，请稍候再添加。');
    const fit = files.filter(file => file.size && file.size <= OPENWA_FILE_MAX), room = OPENWA_FILES_MAX - held.list.length;
    for (const file of fit.slice(0, room)) held.list.push({ file, url: OPENWA_FILE_SHOWN.includes(file.type) ? URL.createObjectURL(file) : '' });
    if (held.list.length) {
      openwaFiles.set(c.id, held);
      ui.attachments[c.id] = openwaFilesLabel(held.list.length);
    }
    openwaShowFile(c);
    $('#composer-text').focus({ preventScroll: true });
    const empty = files.filter(file => !file.size).length, large = files.filter(file => file.size > OPENWA_FILE_MAX).length, many = Math.max(0, fit.length - room);
    const left = [empty && `${empty} 个空文件`, large && `${large} 个超过 16 MB 的文件`, many && `${many} 个超出数量的文件（一次最多 ${OPENWA_FILES_MAX} 个）`].filter(Boolean);
    if (left.length) toast(`没有添加：${left.join('、')}。`);
  }
  // Attaches a server-stored material by reference using its lightweight thumbnail URL for preview (zero full-file download/upload).
  function openwaAttachMaterial(mat, thumbUrl = '', fullUrl = '') {
    const c = selectedCustomer();
    if (!c || !mat?.id || ui.view !== 'inbox' || !$('#composer-text')) return false;
    const held = openwaFiles.get(c.id) || { list: [], sending: false };
    if (held.sending) { toast('文件还在发送，请稍候再添加。'); return false; }
    const size = Number(mat.fileSize) || 0;
    if (!size) { toast('没有添加：1 个空文件。'); return false; }
    if (size > OPENWA_FILE_MAX) { toast('没有添加：1 个超过 16 MB 的文件。'); return false; }
    if (held.list.length >= OPENWA_FILES_MAX) { toast(`没有添加：已达数量上限（一次最多 ${OPENWA_FILES_MAX} 个）。`); return false; }
    const mime = String(mat.fileMime || 'application/octet-stream');
    const isImage = OPENWA_FILE_SHOWN.includes(mime);
    held.list.push({
      materialId: mat.id,
      file: { name: mat.fileName || `${mat.title || '素材'}.bin`, type: mime, size },
      url: isImage ? (thumbUrl || fullUrl || '') : '',
      previewUrl: isImage ? (fullUrl || thumbUrl || '') : '',
      fallbackUrl: fullUrl || '',
    });
    openwaFiles.set(c.id, held);
    ui.attachments[c.id] = openwaFilesLabel(held.list.length);
    openwaShowFile(c);
    $('#composer-text').focus({ preventScroll: true });
    return true;
  }
  // WhatsApp-style compact attachment tray above the message box: 68x68 image cards (clickable to preview),
  // sleek file cards for PDF/video/audio/docs with corner "×" remove badges, and a trailing dashed "+" add tile.
  const openwaAttachMeta = file => {
    const name = String(file?.name || '文件');
    const ext = (/\.([a-z0-9]{1,5})$/i.exec(name)?.[1] || '').toUpperCase();
    const mime = String(file?.type || '').toLowerCase();
    if (mime === 'application/pdf' || ext === 'PDF') return { ext: 'PDF', tone: 'pdf' };
    if (mime.startsWith('video/') || ['MP4', 'MOV', 'WEBM'].includes(ext)) return { ext: ext || 'VIDEO', tone: 'video' };
    if (mime.startsWith('audio/') || ['MP3', 'OGG', 'M4A', 'WAV', 'AAC'].includes(ext)) return { ext: ext || 'AUDIO', tone: 'audio' };
    return { ext: ext || 'FILE', tone: 'doc' };
  };
  const openwaBasePreview = previewHTML;
  previewHTML = function(c) {
    const reply = openwaReplyMap.get(c.id);
    const replyBar = reply ? `<div class="wa-reply-bar" role="region" aria-label="回复消息">
      <div class="wa-reply-bar-inner${reply.side === 'out' ? ' is-self' : ''}">
        <span class="wa-reply-bar-sender">${esc(reply.sender)}</span>
        <span class="wa-reply-bar-text">${esc(reply.body)}</span>
      </div>
      <button type="button" class="wa-reply-bar-close" data-action="openwaCancelReply" aria-label="取消回复" title="取消回复 (Esc)">${icon('X')}</button>
    </div>` : '';
    const held = openwaFiles.get(c.id), html = openwaBasePreview(c);
    if (!held) return replyBar + html;
    const cards = held.list.map((item, at) => {
      const name = item.file.name || '文件', size = openwaFileSize(item.file.size);
      const rmBtn = held.sending ? '' : `<button type="button" class="openwa-att-rm" data-action="removeAttachment" ${fidActionID(at)} aria-label="移除 ${esc(name)}" title="移除">${icon('X')}</button>`;
      if (item.url) {
        return `<div class="openwa-att-card is-img" title="${esc(name)} · ${size}">
          <button type="button" class="openwa-att-thumb" data-openwa-att-preview="${at}" aria-label="查看大图 ${esc(name)}"><img src="${item.url}" alt="${esc(name)}"><span class="openwa-att-size">${size}</span></button>
          ${rmBtn}
        </div>`;
      }
      const meta = openwaAttachMeta(item.file);
      return `<div class="openwa-att-card is-file" title="${esc(name)} · ${size}">
        <span class="openwa-att-ext is-${meta.tone}">${esc(meta.ext)}</span>
        <div class="openwa-att-info"><strong>${esc(name)}</strong><small>${size}</small></div>
        ${rmBtn}
      </div>`;
    }).join('');
    const addTile = !held.sending && held.list.length < OPENWA_FILES_MAX
      ? `<button type="button" class="openwa-att-add" data-action="openwaAttach" aria-label="继续添加文件" title="继续添加文件（最多 ${OPENWA_FILES_MAX} 个）">${icon('Plus')}</button>`
      : '';
    const status = held.sending
      ? '<span class="openwa-att-busy" role="status"><span class="ai-ghost-dot" aria-hidden="true"></span><span>发送中…</span></span>'
      : held.list.length > 1
        ? `<span class="openwa-att-count" title="共 ${held.list.length} 个文件，将依次发出">${held.list.length}/${OPENWA_FILES_MAX}</span>`
        : '';
    const tray = `<div class="openwa-attach-tray" role="region" aria-label="待发送附件">${cards}${addTile}${status}</div>`;
    const legacyFull = `<div class="translation-preview"><small>附件</small>${esc(ui.attachments[c.id])} <button class="link" data-action="removeAttachment">移除</button></div>`;
    const body = html.includes(legacyFull)
      ? html.replace(legacyFull, () => tray)
      : html.replace(`<small>附件</small>${esc(ui.attachments[c.id])} <button class="link" data-action="removeAttachment">移除</button>`, () => tray);
    return replyBar + body;
  };
  document.addEventListener('click', event => {
    const thumb = event.target.closest?.('[data-openwa-att-preview]');
    if (!thumb) return;
    const c = selectedCustomer(), held = c && openwaFiles.get(c.id);
    const item = held?.list?.[Number(thumb.dataset.openwaAttPreview)];
    if (!item?.url) return;
    const imgSrc = item.previewUrl || item.url;
    fidDialog(item.file.name || '图片预览', `<div class="modal-body mat-preview-body"><div class="mat-preview-media"><img src="${imgSrc}" alt="${esc(item.file.name || '')}"></div><p class="mat-preview-meta"><span>大小：${openwaFileSize(item.file.size)}</span><span>待发送附件</span></p></div>`, fidButton('关闭', 'close'), true);
  });
  const openwaBaseSendState = updateSendState;
  updateSendState = function(c) {
    openwaBaseSendState(c);
    const button = document.querySelector('[data-action="send"]');
    if (button && c && openwaFiles.get(c.id)?.sending) button.disabled = true;
  };
  document.addEventListener('change', event => {
    if (event.target.id !== 'openwa-file') return;
    const files = [...event.target.files];
    event.target.value = '';
    openwaAttach(files);
  });
  document.addEventListener('paste', event => {
    const files = event.target.id === 'composer-text' ? [...(event.clipboardData?.files || [])] : [];
    if (!files.length) return;
    event.preventDefault();
    openwaAttach(files);
  });
  // A file that is dragged over the open conversation can be dropped anywhere on it.
  const openwaDragged = event => ([...(event.dataTransfer?.types || [])].includes('Files') ? event.target.closest?.('.chat-pane:not(.fid-chat-blank)') : null);
  document.addEventListener('dragover', event => {
    const pane = openwaDragged(event);
    if (!pane) return;
    event.preventDefault();
    pane.classList.add('openwa-file-over');
  });
  document.addEventListener('dragleave', event => {
    const pane = openwaDragged(event);
    if (pane && !pane.contains(event.relatedTarget)) pane.classList.remove('openwa-file-over');
  });
  document.addEventListener('drop', event => {
    const pane = openwaDragged(event);
    if (!pane) return;
    event.preventDefault();
    pane.classList.remove('openwa-file-over');
    if (event.dataTransfer.items?.[0]?.webkitGetAsEntry?.()?.isDirectory) return toast('不能发送文件夹，请选择文件。');
    openwaAttach([...event.dataTransfer.files]);
  });
  // The files go out one after the other, in their order; the first carries the caption. text is what was typed;
  // caption is what goes out with the first file (the translation when one was made). A file that is not sent
  // stops the row: it and the ones after it stay attached.
  async function openwaSendFiles(c, held, text, caption) {
    if (held.sending) return;
    const digits = fidPhoneDigits(c.phone);
    if (!c.waChat && digits.length < 7) return toast('这位客户没有可用的 WhatsApp 号码。');
    if (caption.length > OPENWA_CAPTION_MAX) return toast(`带文件发送时，文字最多 ${OPENWA_CAPTION_MAX} 个字符。`);
    if (typeof aiClearCandidates === 'function') aiClearCandidates(c.id, false);
    held.sending = true;
    openwaShowFile(c);
    let failed = '';
    for (let first = true; held.list.length && !failed; first = false) failed = await openwaSendFile(c, held.list[0], first ? text : '', first ? caption : '');
    held.sending = false;
    if (failed) toast(failed + (held.list.length > 1 ? `其余 ${held.list.length - 1} 个文件也还没有发出。` : ''));
    openwaShowFile(c);
  }
  // One file goes to the server as it is, behind one line with its details: whom it is for, its name, its type
  // and the caption. Answers with nothing when it was sent, and with what to tell the employee when it was not.
  async function openwaSendFile(c, item, text, caption) {
    const digits = fidPhoneDigits(c.phone);
    // The same press repeated is the same request; with another caption it is a new one.
    const captionChanged = item.caption !== caption;
    if (item.caption !== caption) Object.assign(item, { caption, request: nextId('r') });
    if (captionChanged) delete item.to;
    const to = item.to || c.waChat || digits + '@c.us';
    item.to = to;
    const details = JSON.stringify({ account: c.account, to, requestId: item.request, name: item.file.name, type: item.file.type, caption });
    let answer;
    try {
      if (item.materialId) {
        answer = await openwaCall('POST', 'send-material', { account: c.account, to, requestId: item.request, materialId: item.materialId, caption });
        // Seamless fallback during rolling deploy if a sub-site container does not yet expose send-material.
        if (answer.status === 404 && answer.body?.error === 'not-found') {
          const dl = await fetch('/api/site/materials/file?id=' + encodeURIComponent(item.materialId));
          if (dl.ok) {
            const blob = await dl.blob();
            const response = await fetch('/api/wa/send-file', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Blob([details, '\n', blob]) });
            answer = { status: response.status, body: await response.json().catch(() => ({})) };
          }
        }
      } else {
        const response = await fetch('/api/wa/send-file', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Blob([details, '\n', item.file]) });
        answer = { status: response.status, body: await response.json().catch(() => ({})) };
      }
    } catch (e) {
      answer = { status: 0, body: {} };
    }
    if (answer.status !== 200) {
      const open = answer.status === 0 || answer.status === 502 || answer.body.error === 'outcome-unknown';
      if (!open) { item.request = nextId('r'); delete item.to; }
      return open ? '发送结果待确认。文件还在消息框上方，再按一次发送即可，不会重复发出。' : answer.body.error === 'material-not-found' ? '该素材已被删除或文件不存在，请移除后重新选择。' : answer.body.error === 'not-connected' ? '号码未连接，文件没有发出。' : answer.status === 413 ? '文件超过 16 MB，无法从这里发送。' : '文件没有发出，可再按一次发送。';
    }
    const sent = answer.body, shown = caption || openwaMediaText[sent.type];
    const list = data.messages[c.id] ??= conversationMessages(c);
    // The feed may have brought the message first: that one is kept and completed.
    let message = list.find(m => m.wa === sent.messageId);
    if (!message) {
      message = { id: nextId('m'), side: 'out', time: openwaClock(sent.timestamp), at: sent.timestamp, wa: sent.messageId, status: 'sent' };
      list.push(message);
      list.sort((x, y) => (x.at || 0) - (y.at || 0));
    }
    // A caption that went out as it was typed skips translation only when already in the reading language;
    // raw foreign text or a reply translated into the customer's language is translated back after sending (plan 066).
    Object.assign(message, { text: shown, type: sent.type, ...(sent.file ? { file: sent.file } : {}) });
    openwaLearnChatFromSend(c, sent.messageId);
    if (caption === text && aiLikelyInReadLanguage(caption, aiSettings().readLanguage)) message.translatedTo = aiSettings().readLanguage;
    else for (const field of ['translatedTo', 'translated']) delete message[field];
    if (list.at(-1) === message) Object.assign(c, { preview: shown, last: message.time, lastAt: message.at });
    c.unread = 0;
    if (draft(c).text.trim() === text) ui.drafts[c.id] = { text: '', translated: '', source: '' };
    openwaDetach(c.id, item);
    persist();
    openwaRefresh();
    // What was just sent is in view, wherever the conversation stood.
    if (ui.view === 'inbox' && selectedCustomer() === c) requestAnimationFrame(openwaShowEnd);
    return '';
  }

  // Server-direct idempotent single-material send: passes only materialId so bytes stay strictly on the server.
  async function openwaSendMaterial(c, mat, caption = '', requestId = '') {
    if (!c || !mat?.id || !requestId) return { ok: false, error: 'invalid-request', message: '无效的素材发送请求。' };
    if (account(c.account)?.state !== 'online') return { ok: false, error: 'not-connected', message: '号码尚未连接，文件没有发出。' };
    const digits = fidPhoneDigits(c.phone);
    if (!c.waChat && digits.length < 7) return { ok: false, error: 'no-number', message: '这位客户没有可用的 WhatsApp 号码。' };
    const size = Number(mat.fileSize) || 0;
    if (size <= 0 || size > OPENWA_FILE_MAX) return { ok: false, error: 'too-long', message: '文件超过 16 MB 上限。' };
    const cleanCaption = String(caption || '').trim().slice(0, OPENWA_CAPTION_MAX);
    if (typeof aiClearCandidates === 'function') aiClearCandidates(c.id, false);
    const answer = await openwaCall('POST', 'send-material', {
      account: c.account,
      to: c.waChat || digits + '@c.us',
      requestId,
      materialId: mat.id,
      caption: cleanCaption,
    });
    if (answer.status !== 200) {
      const open = answer.status === 0 || answer.status === 502 || answer.body?.error === 'outcome-unknown';
      const err = answer.body?.error || 'network';
      const message = open ? '发送结果待确认，可再点一次「直接发送」沿用同一幂等单号重试，不会重复发出。'
        : err === 'material-not-found' ? '该素材已被删除或文件不存在，请刷新素材库。'
        : err === 'not-connected' ? '号码未连接，文件没有发出。'
        : answer.status === 413 ? '文件超过 16 MB，无法发送。'
        : '文件没有发出，可重试。';
      return { ok: false, error: err, open, message };
    }
    const sent = answer.body, shown = cleanCaption || openwaMediaText[sent.type];
    const list = data.messages[c.id] ??= conversationMessages(c);
    let message = list.find(m => m.wa === sent.messageId);
    if (!message) {
      const sentAt = openwaAfterHandoffAt(list, sent.timestamp);
      message = { id: nextId('m'), side: 'out', time: openwaClock(sentAt), at: sentAt, wa: sent.messageId, request: requestId, status: 'sent' };
      list.push(message);
      list.sort((x, y) => (x.at || 0) - (y.at || 0));
    }
    Object.assign(message, { text: shown, type: sent.type, ...(sent.file ? { file: sent.file } : {}) });
    openwaLearnChatFromSend(c, sent.messageId);
    if (list.at(-1) === message) Object.assign(c, { preview: shown, last: message.time, lastAt: message.at });
    c.unread = 0;
    persist();
    openwaRefresh();
    if (ui.view === 'inbox' && selectedCustomer() === c) requestAnimationFrame(openwaShowEnd);
    return { ok: true, message };
  }

  // Idempotent single-file send used by the shared materials picker ("直接发送"): caller passes a sticky requestId.
  async function openwaSendMaterialFile(c, file, caption = '', requestId = '') {
    if (!c || !file || !requestId) return { ok: false, error: 'invalid-request', message: '无效的素材发送请求。' };
    if (account(c.account)?.state !== 'online') return { ok: false, error: 'not-connected', message: '号码尚未连接，文件没有发出。' };
    const digits = fidPhoneDigits(c.phone);
    if (!c.waChat && digits.length < 7) return { ok: false, error: 'no-number', message: '这位客户没有可用的 WhatsApp 号码。' };
    if (file.size <= 0 || file.size > OPENWA_FILE_MAX) return { ok: false, error: 'too-long', message: '文件超过 16 MB 上限。' };
    const cleanCaption = String(caption || '').trim().slice(0, OPENWA_CAPTION_MAX);
    if (typeof aiClearCandidates === 'function') aiClearCandidates(c.id, false);
    const details = JSON.stringify({ account: c.account, to: c.waChat || digits + '@c.us', requestId, name: file.name, type: file.type || 'application/octet-stream', caption: cleanCaption });
    let answer;
    try {
      const response = await fetch('/api/wa/send-file', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Blob([details, '\n', file]) });
      answer = { status: response.status, body: await response.json().catch(() => ({})) };
    } catch {
      answer = { status: 0, body: {} };
    }
    if (answer.status !== 200) {
      const open = answer.status === 0 || answer.status === 502 || answer.body?.error === 'outcome-unknown';
      const err = answer.body?.error || 'network';
      const message = open ? '发送结果待确认，可再点一次「直接发送」沿用同一幂等单号重试，不会重复发出。'
        : err === 'not-connected' ? '号码未连接，文件没有发出。'
        : answer.status === 413 ? '文件超过 16 MB，无法发送。'
        : '文件没有发出，可重试。';
      return { ok: false, error: err, open, message };
    }
    const sent = answer.body, shown = cleanCaption || openwaMediaText[sent.type];
    const list = data.messages[c.id] ??= conversationMessages(c);
    let message = list.find(m => m.wa === sent.messageId);
    if (!message) {
      const sentAt = openwaAfterHandoffAt(list, sent.timestamp);
      message = { id: nextId('m'), side: 'out', time: openwaClock(sentAt), at: sentAt, wa: sent.messageId, request: requestId, status: 'sent' };
      list.push(message);
      list.sort((x, y) => (x.at || 0) - (y.at || 0));
    }
    Object.assign(message, { text: shown, type: sent.type, ...(sent.file ? { file: sent.file } : {}) });
    openwaLearnChatFromSend(c, sent.messageId);
    if (list.at(-1) === message) Object.assign(c, { preview: shown, last: message.time, lastAt: message.at });
    c.unread = 0;
    persist();
    openwaRefresh();
    if (ui.view === 'inbox' && selectedCustomer() === c) requestAnimationFrame(openwaShowEnd);
    return { ok: true, message };
  }

  send = function() {
    const c = selectedCustomer(), el = $('#composer-text');
    if (!c || !el) return;
    if (account(c.account)?.state !== 'online') return toast('号码尚未连接，草稿会保留。');
    const text = el.value.trim(), held = openwaFiles.get(c.id);
    if (!text && !held) return;
    openwaEmojiClose();
    const d = draft(c), outgoing = d.translated && d.source === text ? d.translated : text;
    // With files attached, the text is the caption of the first: they go out together.
    if (held) return openwaSendFiles(c, held, text, outgoing);
    // Any active outgoing message auto-cancels pending AI candidate ghost bubbles for this chat.
    if (typeof aiClearCandidates === 'function') aiClearCandidates(c.id, false);
    const reply = openwaReplyMap.get(c.id) || null;
    if (reply) openwaReplyMap.delete(c.id);
    // Raw outbound sends skip translation only when already written in the reading language; pasted/typed foreign
    // text and replies put into the customer's language are translated back into the reading language after sending (plan 066).
    const message = { id: nextId('m'), side: 'out', text: outgoing, time: openwaClock(), at: Date.now(), request: nextId('r'), status: 'sending', ...(reply ? { quoted: { id: reply.id, localId: reply.localId, side: reply.side, sender: reply.sender, body: reply.body } } : {}), ...(outgoing === text && aiLikelyInReadLanguage(outgoing, aiSettings().readLanguage) ? { translatedTo: aiSettings().readLanguage } : {}) };
    (data.messages[c.id] ??= conversationMessages(c)).push(message);
    Object.assign(c, { preview: outgoing, last: message.time, lastAt: message.at, unread: 0 });
    ui.drafts[c.id] = { text: '', translated: '', source: '' };
    persist();
    render();
    // What was just sent is in view, also when the line above the message box had pushed the end out of it.
    requestAnimationFrame(openwaShowEnd);
    openwaDeliver(c, message);
  };

  // ---- the feed ----
  function openwaNewCustomer(a, e) {
    const isGroup = Boolean(e.isGroup) || /@g\.us$/.test(String(e.chat || ''));
    const fmtPhone = e.phone ? (String(e.phone).startsWith('+') || String(e.phone).includes('*') ? String(e.phone) : '+' + e.phone) : '';
    const name = isGroup ? (e.name || 'WhatsApp 群聊') : (e.name || fmtPhone || 'WhatsApp 客户');
    const nowIso = new Date().toISOString();
    const c = { id: nextId('c'), name, initials: initial(name), color: isGroup ? 'jade' : 'blue', phone: isGroup ? '' : fmtPhone, waChat: e.chat,
      ...(isGroup ? { isGroup: true, ...(e.name ? { waName: e.name } : {}) } : {}),
      country: a.country || '', city: '', timezone: '', language: '', owner: ui.persona, account: a.id, tags: [], engagement: 'open',
      source: isGroup ? 'WhatsApp 群聊' : '未知来源', campaign: '', ad: '', unread: 0, star: false, last: '', preview: '', translation: '', followup: null, notes: '',
      contactRefs: [{ account: a.id, owner: ui.persona }], createdAt: nowIso, updatedAt: nowIso, clientType: isGroup ? '群聊' : '新增线索-实时', reactivatedCount: 0 };
    // The engagement module notes the first message in the customer's history on the next render. Not for what
    // was fetched while catching up: those conversations are not new. Groups stay outside 1:1 CRM follow-ups.
    if (!isGroup && !e.fromMe && !e.history) c.needsFirstReply = true;
    data.customers.unshift(c);
    data.messages[c.id] = [];
    if (!isGroup) {
      setTimeout(() => {
        if (!window.WA_SITE?.halted?.()) window.WA_CRM_V2?.hydrateChatGrade?.(c);
      }, 450);
    }
    return c;
  }

  // Transient RAM-only cache of sync.chat metadata for unknown 1:1 chats: sync.chat alone must NEVER create a
  // 0-message customer in the inbox, but when real sync.message events immediately follow for that chat, the
  // newly created customer inherits phone, contact name, unread, and pin/archive/mute flags losslessly.
  const openwaPendingChatMeta = new Map();
  const OPENWA_PENDING_CHAT_META_MAX = 500;
  function openwaHoldPendingChatMeta(accountId, chatId, e) {
    const key = `${accountId}:${chatId}`;
    if (openwaPendingChatMeta.has(key)) openwaPendingChatMeta.delete(key);
    else if (openwaPendingChatMeta.size >= OPENWA_PENDING_CHAT_META_MAX) {
      const oldest = openwaPendingChatMeta.keys().next().value;
      if (oldest !== undefined) openwaPendingChatMeta.delete(oldest);
    }
    openwaPendingChatMeta.set(key, e);
  }
  function openwaTakePendingChatMeta(accountId, chatId) {
    const key = `${accountId}:${chatId}`;
    const held = openwaPendingChatMeta.get(key) || null;
    if (held) openwaPendingChatMeta.delete(key);
    return held;
  }
  function openwaApplyChatState(c, e, isGroup) {
    if (isGroup) {
      c.isGroup = true;
      c.phone = '';
      if (e.name) {
        c.waName = e.name;
        if (!c.nameManual && c.name !== e.name) {
          c.name = e.name;
          c.initials = initial(e.name);
        }
      }
    } else {
      if (!c.phone && e.phone) {
        const pStr = String(e.phone).trim();
        c.phone = (pStr.startsWith('+') || pStr.includes('*')) ? pStr : ('+' + pStr);
        if (!c._crmId) {
          setTimeout(() => { if (!window.WA_SITE?.halted?.()) window.WA_CRM_V2?.hydrateChatGrade?.(c); }, 350);
        }
      }
      const cleanRemoteName = String(e.name || '').trim();
      const remoteIsMasked = cleanRemoteName.startsWith('客户 · 尾号 ') || cleanRemoteName.includes('***');
      const curWaIsReal = Boolean(c.waName && !String(c.waName).startsWith('客户 · 尾号 ') && !String(c.waName).includes('***'));
      const curNameIsReal = Boolean(c.name && !String(c.name).startsWith('客户 · 尾号 ') && !String(c.name).includes('***'));
      const remoteDigits = fidPhoneDigits(cleanRemoteName);
      const custDigits = fidPhoneDigits(c.phone || e.phone || '');
      if (cleanRemoteName && cleanRemoteName !== e.chat && (!custDigits || remoteDigits !== custDigits)) {
        if (!remoteIsMasked || !curWaIsReal) c.waName = cleanRemoteName;
        if (!c.nameManual && c.name !== cleanRemoteName && (!remoteIsMasked || !curNameIsReal)) {
          c.name = cleanRemoteName;
          c.initials = initial(cleanRemoteName);
        }
      }
    }
    const lastMsg = openwaLastRealMessage(data.messages[c.id]);
    const viewing = openwaIsOpenVisibleChat(c);
    const uKey = c.waChat ? `${c.account}:${c.waChat}` : '';
    const unreadTracker = typeof openwaLastWaUnread !== 'undefined' ? openwaLastWaUnread : null;
    const prevWaU = uKey && unreadTracker ? unreadTracker.get(uKey) : undefined;
    if (uKey && unreadTracker) unreadTracker.set(uKey, Number(e.unread) || 0);
    if (viewing || (e.unread === 0 && !c.lastReaction?.unread && (lastMsg?.side === 'out' || (typeof prevWaU === 'number' && prevWaU > 0)))) {
      c.unread = 0;
      if (viewing && c.lastReaction?.unread) c.lastReaction = { ...c.lastReaction, unread: false };
    } else {
      c.unread = Math.max(Number(c.unread) || 0, e.unread);
    }
    if (e.pinned === true) {
      c.pinned = true;
      c.waPinned = true;
    } else if (e.pinned === false && c.waPinned) {
      delete c.pinned;
      delete c.waPinned;
    }
    if (e.archived === true) {
      c.archived = true;
      c.waArchived = true;
    } else if (e.archived === false && c.waArchived) {
      delete c.archived;
      delete c.waArchived;
    }
    if (e.muted === true) {
      c.muted = true;
      c.waMuted = true;
      if (Number(e.muteExpiration) > 0) c.muteUntil = Number(e.muteExpiration);
    } else if (e.muted === false && c.waMuted) {
      delete c.muted;
      delete c.waMuted;
      delete c.muteUntil;
    }
  }

  function openwaChatFromMessageId(messageId) {
    const m = /^(?:true|false)_([0-9]{5,20}@(?:c\.us|lid)|[0-9]{5,24}(?:-[0-9]{6,15})?@g\.us)_/.exec(String(messageId || ''));
    return m ? m[1] : '';
  }
  function openwaIsGroup(c) {
    return Boolean(c && (c.isGroup || /@g\.us$/.test(String(c.waChat || ''))));
  }
  // A customer without waChat, or holding only a phone-derived @c.us (e.g. from /api/wa/check-number), can still
  // resolve to WhatsApp's real privacy @lid when messages flow. Group chats (@g.us) are already canonical.
  const openwaUnresolvedChat = c => !openwaIsGroup(c) && (!c.waChat || /@c\.us$/.test(c.waChat));
  function openwaLearnChatFromSend(c, messageId) {
    const realChat = openwaChatFromMessageId(messageId);
    if (!c || !realChat || c.waChat === realChat || openwaIsGroup(c) || /@g\.us$/.test(realChat)) return false;
    if (!c.waChat || (/@c\.us$/.test(c.waChat) && /@lid$/.test(realChat))) {
      const twin = data.customers.find(x => x !== c && x.account === c.account && x.waChat === realChat);
      if (twin) {
        openwaJoin(c, twin);
        return true;
      }
      c.waChat = realChat;
      return true;
    }
    return false;
  }

  // Two records of one person on one number: e.g. one made by hand (with no waChat or @c.us from check-number) and
  // one made from a message under WhatsApp's privacy @lid. The manual/richer record stays: it adopts the canonical
  // @lid and takes over messages, orders, qualification, tier/status, language, persona, draft, to-dos and history.
  function openwaJoin(keep, drop) {
    const order = ['sending', 'unknown', 'failed', 'sent', 'delivered', 'read', 'played'];
    const list = data.messages[keep.id] ??= conversationMessages(keep);
    for (const m of data.messages[drop.id] || []) {
      const same = (m.wa && list.find(x => x.wa === m.wa && (x.legacyAccount || '') === (m.legacyAccount || '')))
        || (m.side === 'out' && m.wa && list.find(x => x.side === 'out' && !x.wa && ['sending', 'unknown'].includes(x.status) && x.text === m.text));
      if (!same) list.push(m);
      else {
        if (m.wa && !same.wa) same.wa = m.wa;
        if (order.indexOf(m.status) > order.indexOf(same.status)) same.status = m.status;
        if (m.reactions && typeof m.reactions === 'object') same.reactions = { ...(same.reactions || {}), ...m.reactions };
        if (m.starred) same.starred = true;
        if (m.pinnedAt && (!same.pinnedAt || m.pinnedAt > same.pinnedAt)) Object.assign(same, { pinnedAt: m.pinnedAt, pinUntil: m.pinUntil, pinSynced: m.pinSynced, ...(m.pinPermanent ? { pinPermanent: true } : {}) });
        if (m.quoted && !same.quoted) same.quoted = m.quoted;
        if (m.forwarded) same.forwarded = true;
        if (m.edited) same.edited = true;
        if (m.revoked) same.revoked = true;
        if (m.mediaAccount && !same.mediaAccount) same.mediaAccount = m.mediaAccount;
        if (m.mediaChat && !same.mediaChat) same.mediaChat = m.mediaChat;
        if (m.legacyAccount && !same.legacyAccount) same.legacyAccount = m.legacyAccount;
      }
    }
    list.sort((x, y) => (x.at || 0) - (y.at || 0));
    const last = openwaLastRealMessage(list);
    // Merge orders without duplicates (by normalized order number, falling back to id).
    const mergedOrders = [...(Array.isArray(keep.orders) ? keep.orders : [])];
    const orderKeys = new Set(mergedOrders.map(o => String(o?.number || o?.id || '').trim().toLowerCase()).filter(Boolean));
    for (const o of Array.isArray(drop.orders) ? drop.orders : []) {
      const key = String(o?.number || o?.id || '').trim().toLowerCase();
      if (!key || !orderKeys.has(key)) { mergedOrders.push(o); if (key) orderKeys.add(key); }
    }
    // Field-level non-empty merge for qualification.
    const qual = { demand: '', volume: '', deliveryRegion: '', objection: '', commWindow: '' };
    for (const k of Object.keys(qual)) qual[k] = String(keep.qualification?.[k] || '').trim() || String(drop.qualification?.[k] || '').trim();
    const notes = keep.notes && drop.notes && keep.notes !== drop.notes ? `${keep.notes}\n${drop.notes}` : (keep.notes || drop.notes || '');
    const ackAt = Math.max(Number(keep.ackAt) || 0, Number(drop.ackAt) || 0);
    const keepClosed = keep.engagement === 'closed';
    const inheritClosed = !keepClosed && drop.engagement === 'closed' && !data.tasks.some(t => t.customer === keep.id && !t.done);
    const bestChat = /@lid$/.test(keep.waChat || '') ? keep.waChat
      : /@lid$/.test(drop.waChat || '') ? drop.waChat
      : (keep.waChat || drop.waChat || '');
    const bestSource = keep.source && keep.source !== '未知来源' ? keep.source : (drop.source || keep.source || '未知来源');
    Object.assign(keep, {
      ...(bestChat ? { waChat: bestChat } : {}),
      source: bestSource,
      ...(keep.campaign || drop.campaign ? { campaign: keep.campaign || drop.campaign } : {}),
      ...(keep.ad || drop.ad ? { ad: keep.ad || drop.ad } : {}),
      ...(keep.email || drop.email ? { email: keep.email || drop.email } : {}),
      ...(keep.city && keep.city !== '待补充' ? {} : drop.city ? { city: drop.city } : {}),
      ...(keep.country ? {} : drop.country ? { country: drop.country } : {}),
      unread: Math.max(Number(keep.unread) || 0, Number(drop.unread) || 0),
      star: keep.star || drop.star, pinned: keep.pinned || drop.pinned,
      ...(keep.waPinned || drop.waPinned ? { waPinned: true } : {}),
      ...(keep.archived || drop.archived ? { archived: true } : {}),
      ...(keep.waArchived || drop.waArchived ? { waArchived: true } : {}),
      ...(keep.muted || drop.muted ? { muted: true } : {}),
      ...(keep.waMuted || drop.waMuted ? { waMuted: true } : {}),
      ...(keep.muteUntil || drop.muteUntil ? { muteUntil: Math.max(Number(keep.muteUntil) || 0, Number(drop.muteUntil) || 0) } : {}),
      ...(keep.blocked || drop.blocked ? { blocked: true } : {}),
      ...(keep.waName || drop.waName ? { waName: keep.waName || drop.waName } : {}),
      ...(keep.nameManual ? { nameManual: true } : {}),
      tags: [...new Set([...(keep.tags || []), ...(drop.tags || [])])],
      ...((keep.groups?.length || drop.groups?.length) ? { groups: [...new Set([...(keep.groups || []), ...(drop.groups || [])])] } : {}),
      notes,
      tier: keep.tier || drop.tier || '',
      customerStatus: keep.customerStatus || drop.customerStatus || '',
      qualification: qual,
      language: aiExplicitLanguage(keep) || aiExplicitLanguage(drop),
      ...(mergedOrders.length ? { orders: mergedOrders } : {}),
      ...(keep.aiPersona || drop.aiPersona ? { aiPersona: keep.aiPersona || drop.aiPersona } : {}),
      ...(ackAt ? { ackAt } : {}),
      ...(inheritClosed ? { engagement: 'closed', closedAt: drop.closedAt, closedReason: drop.closedReason } : {}),
      ...(last?.at ? { preview: last.text, translation: '', last: last.time, lastAt: last.at } : {}),
    });
    if (!ui.drafts[keep.id]?.text && ui.drafts[drop.id]?.text) ui.drafts[keep.id] = ui.drafts[drop.id];
    delete ui.drafts[drop.id];
    if (typeof aiTransferCandidates === 'function') aiTransferCandidates(drop.id, keep.id);
    for (const t of data.tasks) if (t.customer === drop.id) t.customer = keep.id;
    for (const record of data.chatArchives || []) if (record.customerId === drop.id) record.customerId = keep.id;
    if (data.activities[drop.id]) data.activities[keep.id] = [...data.activities[drop.id], ...(data.activities[keep.id] || [])];
    delete data.activities[drop.id];
    delete data.messages[drop.id];
    data.customers = data.customers.filter(c => c !== drop);
    if (ui.customer === drop.id) ui.customer = keep.id;
  }
  function openwaTwinRank(c) {
    const digits = fidPhoneDigits(c.phone || '');
    const nm = String(c.name || '').trim();
    const hasRealName = Boolean(nm && nm !== 'WhatsApp 客户' && fidPhoneDigits(nm) !== digits);
    let score = 0;
    if (hasRealName) score += 100;
    if (c.nameManual) score += 50;
    if (c.clientType && c.clientType !== '新增线索-实时') score += 40;
    if (!c.waChat) score += 20;
    if (Array.isArray(c.tags) && c.tags.length) score += 15;
    if (Array.isArray(c.orders) && c.orders.length) score += 15;
    if (c.source && c.source !== '未知来源') score += 10;
    if (c.notes) score += 10;
    if (c.tier || c.customerStatus) score += 10;
    return score;
  }
  // Joins duplicate records of one phone number OR one WhatsApp chat id on the same account (e.g. manual @c.us +
  // WhatsApp privacy @lid, no-waChat + synced chat, or concurrent new-contact creation across desktop + mobile).
  // Returns true when it joined any.
  function openwaJoinTwins() {
    let joined = false;
    const mergeGroups = keyOf => {
      const groups = new Map();
      for (const c of data.customers) {
        const key = keyOf(c);
        if (!key) continue;
        let list = groups.get(key);
        if (!list) { list = []; groups.set(key, list); }
        list.push(c);
      }
      for (const list of groups.values()) {
        if (list.length < 2) continue;
        list.sort((a, b) => {
          const diff = openwaTwinRank(b) - openwaTwinRank(a);
          if (diff !== 0) return diff;
          const ta = Date.parse(a.createdAt || '') || 0;
          const tb = Date.parse(b.createdAt || '') || 0;
          return ta - tb;
        });
        const keep = list[0];
        for (let i = 1; i < list.length; i += 1) {
          openwaJoin(keep, list[i]);
          joined = true;
        }
      }
    };
    mergeGroups(c => (c.waChat ? (c.account || '') + ' wa:' + c.waChat : ''));
    mergeGroups(c => {
      if (openwaIsGroup(c)) return '';
      const digits = fidPhoneDigits(c.phone);
      return digits.length >= 7 ? (c.account || '') + ' ' + digits : '';
    });
    return joined;
  }

  const openwaFindMessage = (accountId, wa) => {
    for (const c of data.customers) {
      if (c.account !== accountId) continue;
      const m = (data.messages[c.id] || []).find(m => m.wa === wa);
      if (m) return [c, m];
    }
    return [];
  };

  const openwaStripWaDev = jid => String(jid || '').replace(/:\d+(?=@)/, '');
  function openwaIsSelfReaction(a, c, m, e) {
    if (e.fromMe === true) return true;
    const sender = String(e.sender || '').trim();
    if (!sender) return false;
    const isGroup = openwaIsGroup(c);
    const senderDigits = fidPhoneDigits(sender);
    const myDigits = fidPhoneDigits(a?.number || '');
    if (senderDigits && myDigits && senderDigits === myDigits) return true;
    const strippedSender = openwaStripWaDev(sender);
    const strippedChat = openwaStripWaDev(c?.waChat || e.chat || '');
    if (!isGroup && strippedChat && strippedSender !== strippedChat) {
      const custDigits = fidPhoneDigits(c?.phone || '');
      if (!custDigits || senderDigits !== custDigits) return true;
    }
    if (/:\d+@lid$/i.test(sender) && strippedSender !== strippedChat) return true;
    return false;
  }
  function openwaShowReactionAlert({ customer: c, message: m, emoji, snippet = '', senderLabel = '' }) {
    if (!c || !m || !emoji) return;
    let stack = document.getElementById('wa-react-toast-stack');
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'wa-react-toast-stack';
      stack.className = 'wa-react-toast-stack';
      stack.setAttribute('aria-live', 'polite');
      document.body.appendChild(stack);
    }
    const key = `${c.id}:${m.id}`;
    stack.querySelector(`.wa-react-toast[data-react-key="${CSS.escape(key)}"]`)?.remove();
    while (stack.children.length >= 3) stack.firstElementChild?.remove();

    const who = openwaIsGroup(c) && senderLabel ? `${c.name} · ${senderLabel}` : (c.name || c.phone || '客户');
    const actionLabel = m.side === 'out' ? `对你的消息回应了 ${emoji}` : `回应了消息 ${emoji}`;
    const card = document.createElement('div');
    card.className = 'wa-react-toast';
    card.setAttribute('role', 'status');
    card.dataset.reactKey = key;
    card.innerHTML = `
      <span class="wa-react-toast-emoji" aria-hidden="true">${esc(emoji)}</span>
      <div class="wa-react-toast-body">
        <div class="wa-react-toast-title"><strong>${esc(who)}</strong><span>${esc(actionLabel)}</span></div>
        ${snippet ? `<div class="wa-react-toast-quote">「${esc(snippet.slice(0, 72))}」</div>` : ''}
      </div>
      <div class="wa-react-toast-acts">
        <button type="button" class="wa-react-toast-go" data-react-go="1">查看</button>
        <button type="button" class="wa-react-toast-x" data-react-close="1" aria-label="关闭提醒">×</button>
      </div>
    `;
    let timer = 0;
    const dismiss = () => {
      clearTimeout(timer);
      card.classList.add('is-leaving');
      setTimeout(() => card.remove(), 180);
    };
    const arm = () => { clearTimeout(timer); timer = setTimeout(dismiss, 8000); };
    card.addEventListener('mouseenter', () => clearTimeout(timer));
    card.addEventListener('mouseleave', arm);
    card.addEventListener('click', ev => {
      if (ev.target?.closest?.('[data-react-close]')) {
        ev.stopPropagation();
        dismiss();
        return;
      }
      dismiss();
      if (c.lastReaction?.unread) c.lastReaction = { ...c.lastReaction, unread: false };
      fid.waPendingJumpMsg = { id: m.id, wa: m.wa || '' };
      openwaFocusCustomer(c.id);
      setTimeout(() => openwaJumpToMessage(m.id, m.wa || ''), 160);
    });
    stack.appendChild(card);
    arm();
  }

  // Applies one event of the feed to the data. Returns true when something changed.
  function openwaApply(e, { live = false } = {}) {
    const a = data.accounts.find(a => a.id === e.account);
    if (!a) {
      // The number that is being linked right now is recorded when its dialog sees it online. What the feed
      // brings for it before that moment is kept and applied then; the dialog is told to look at once.
      const pair = openwaPairing;
      if (pair?.accountId !== e.account) return false;
      pair.held.push(e);
      if (e.kind === 'state' && e.state === 'online') {
        clearTimeout(pair.timer);
        pair.timer = 0;
        openwaPoll(pair);
      }
      return false;
    }
    if (e.kind === 'state') {
      const changed = openwaSetState(a, e);
      if (e.state === 'online' && openwaPairing?.accountId === e.account) {
        const pair = openwaPairing;
        clearTimeout(pair.timer);
        pair.timer = 0;
        openwaPoll(pair);
      }
      return changed;
    }
    if (e.kind === 'restriction') {
      a.restricted = e.active;
      if (e.active) toast(`WhatsApp 限制了 ${a.name} 的使用，请在手机上查看。`);
      return true;
    }
    if (e.kind === 'receipt') {
      const [, m] = openwaFindMessage(a.id, e.id);
      const order = ['sending', 'unknown', 'sent', 'delivered', 'read', 'played'];
      if (!m || m.side !== 'out' || (e.status !== 'failed' && order.indexOf(e.status) <= order.indexOf(m.status))) return false;
      m.status = e.status;
      return true;
    }
    if (e.kind === 'reaction') {
      const [c, m] = openwaFindMessage(a.id, e.id);
      if (!c || !m) return false;
      const isGroup = openwaIsGroup(c);
      const isFromMe = openwaIsSelfReaction(a, c, m, e);
      const actor = isFromMe ? 'me' : openwaStripWaDev(e.sender || e.chat || 'peer');
      const next = m.reactions && typeof m.reactions === 'object' ? { ...m.reactions } : {};
      const prevEmoji = String(next[actor] || '').trim();
      const nextEmoji = String(e.emoji || '').trim();
      if (nextEmoji) next[actor] = nextEmoji;
      else delete next[actor];
      if (Object.keys(next).length) m.reactions = next;
      else delete m.reactions;

      if (!isFromMe && nextEmoji && nextEmoji !== prevEmoji && (m.side === 'out' || !isGroup)) {
        const reactAt = Number(e.at) > 0 ? Number(e.at) : Date.now();
        const snippet = String(openwaSnippet(c, m) || m.text || '[消息]').trim();
        const senderLabel = isGroup ? String(e.senderName || '').trim() : '';
        const visibleHere = openwaIsOpenVisibleChat(c);
        c.lastReaction = {
          emoji: nextEmoji,
          msgId: m.id,
          waId: m.wa || '',
          text: snippet.slice(0, 80),
          at: reactAt,
          side: m.side || 'out',
          actor: senderLabel,
          unread: !visibleHere,
        };
        if (reactAt >= (Number(c.lastAt) || 0)) {
          c.lastAt = reactAt;
          c.last = openwaClock(reactAt);
        }
        if (!visibleHere) {
          c.unread = (Number(c.unread) || 0) + 1;
        }
        openwaFreshReacts.set(`${m.id}|${nextEmoji}`, Date.now() + 3000);
        const recentEnough = live || (Date.now() - reactAt < 10 * 60 * 1000);
        if (recentEnough) {
          openwaShowReactionAlert({ customer: c, message: m, emoji: nextEmoji, snippet, senderLabel });
          if ((!visibleHere || !document.hasFocus()) && !c.muted) {
            const titleWho = isGroup ? (c.name || 'WhatsApp 群聊') : (c.name || '客户');
            const bodyLead = senderLabel ? `${senderLabel} ` : '';
            window.WA_NOTIFY?.notify({
              title: `${titleWho} 回应了 ${nextEmoji}`,
              body: `${bodyLead}${m.side === 'out' ? '对你的消息' : '对消息'}「${snippet.slice(0, 60)}」打了 ${nextEmoji}`,
              tag: `wa-react-${c.id}-${m.id}`,
              onClick: () => {
                if (c.lastReaction?.unread) c.lastReaction = { ...c.lastReaction, unread: false };
                fid.waPendingJumpMsg = { id: m.id, wa: m.wa || '' };
                openwaFocusCustomer(c.id);
                setTimeout(() => openwaJumpToMessage(m.id, m.wa || ''), 160);
              },
            });
          } else if (!c.muted) {
            window.WA_NOTIFY?.playChime?.();
          }
        }
      } else if (!isFromMe && !nextEmoji && c.lastReaction?.msgId === m.id && c.lastReaction?.emoji === prevEmoji) {
        delete c.lastReaction;
      }
      return true;
    }
    if (e.kind === 'revoked' || e.kind === 'edited') {
      const [c, m] = openwaFindMessage(a.id, e.id);
      if (!m) return false;
      if (e.kind === 'revoked') {
        Object.assign(m, { text: m.side === 'out' ? '你撤回了这条消息' : '对方撤回了这条消息', revoked: true, translated: '', type: 'text' });
        for (const field of ['file', 'media', 'transcript', 'translatedTo', 'reactions', 'starred', 'pinnedAt', 'pinUntil', 'pinSynced', 'pinPermanent', 'quoted', 'forwarded']) delete m[field];
      } else {
        Object.assign(m, { text: e.text, edited: true, translated: '' });
        delete m.translatedTo;
      }
      if (openwaLastRealMessage(data.messages[c.id]) === m) {
        c.preview = m.text;
        c.translation = '';
      }
      if (e.kind === 'edited') aiTranslateInbound(c, m);
      return true;
    }
    if ((e.kind !== 'message' && e.kind !== 'chat') || !e.chat) return false;
    const isGroup = Boolean(e.isGroup) || /@g\.us$/.test(String(e.chat || ''));
    let c = data.customers.find(c => c.account === a.id && c.waChat === e.chat)
      || (!isGroup && e.phone ? data.customers.find(c => c.account === a.id && !openwaIsGroup(c) && fidPhoneDigits(c.phone) === e.phone) : null);
    // A message this page sent to a customer who was known by phone number (or @c.us from check-number) comes back
    // under the privacy chat id (@lid) WhatsApp uses for that person: the customer who holds that message is the one
    // of this chat. Also when the message's outcome was open (结果待确认; plan 075), as below.
    if (!c && e.kind === 'message' && e.fromMe) {
      if (!isGroup) c = data.customers.find(x => x.account === a.id && openwaUnresolvedChat(x) && ((data.messages[x.id] || []).some(m => m.side === 'out' && (m.wa ? m.wa === e.id : ['sending', 'unknown'].includes(m.status) && m.text === e.text)) || (typeof aiSendingCandidateInfo === 'function' && aiSendingCandidateInfo(x.id)?.text?.trim() === String(e.text || '').trim())));
    }
    // The same for a file on its way to such a customer: no message of it exists yet, so the customer is the one
    // this number is sending a file to right now.
    if (!c && !isGroup && e.kind === 'message' && e.fromMe && e.type !== 'text') {
      const waiting = data.customers.filter(x => x.account === a.id && openwaUnresolvedChat(x) && openwaFiles.get(x.id)?.sending);
      if (waiting.length === 1) c = waiting[0];
    }
    // A customer who was known by phone number only (or @c.us) learns/upgrades to WhatsApp's real chat id here.
    const named = Boolean(c && !isGroup && c.waChat !== e.chat && (!c.waChat || (/@c\.us$/.test(c.waChat) && /@lid$/.test(e.chat))));
    if (named) c.waChat = e.chat;
    if (c && isGroup) {
      c.isGroup = true;
      if (c.phone) c.phone = '';
    } else if (c && !c.phone && e.phone) {
      c.phone = (String(e.phone).startsWith('+') || String(e.phone).includes('*')) ? String(e.phone) : ('+' + e.phone);
    }
    if (e.kind === 'chat') {
      // A chat that is on the number, found while catching up: never auto-create a 0-message 1:1 customer from
      // sync.chat alone (hold metadata in transient RAM until an actual message arrives); groups still sync normally.
      if (!c && !isGroup) {
        openwaHoldPendingChatMeta(a.id, e.chat, e);
        return false;
      }
      const before = c ? `${c.name}|${c.phone}|${c.unread}|${Boolean(c.pinned)}|${Boolean(c.waPinned)}|${Boolean(c.archived)}|${Boolean(c.waArchived)}|${Boolean(c.muted)}|${Boolean(c.waMuted)}|${Number(c.muteUntil) || 0}` : '';
      c ||= openwaNewCustomer(a, { ...e, history: true });
      openwaApplyChatState(c, e, isGroup);
      return named || before !== `${c.name}|${c.phone}|${c.unread}|${Boolean(c.pinned)}|${Boolean(c.waPinned)}|${Boolean(c.archived)}|${Boolean(c.waArchived)}|${Boolean(c.muted)}|${Boolean(c.waMuted)}|${Number(c.muteUntil) || 0}`;
    }
    const pendingMeta = !c && !isGroup ? openwaTakePendingChatMeta(a.id, e.chat) : null;
    if (!c) {
      c = openwaNewCustomer(a, pendingMeta ? { ...e, name: e.name || pendingMeta.name, phone: e.phone || pendingMeta.phone } : e);
      if (pendingMeta) openwaApplyChatState(c, pendingMeta, false);
    }
    const list = data.messages[c.id] ??= conversationMessages(c);
    // e.status is the receipt the server holds for a message of the number from before the message itself: a
    // receipt that came first found no message here and was left aside.
    const known = e.id && list.find(m => m.wa === e.id);
    if (known) {
      if (!isGroup && e.adReferral && !known.adReferral) {
        known.adReferral = e.adReferral;
        openwaApplyAdReferral(c, e.adReferral);
        if (known.side !== 'out' || !e.status) return true;
      }
      const order = ['sending', 'unknown', 'sent', 'delivered', 'read', 'played'];
      if (known.side !== 'out' || !e.status || order.indexOf(e.status) <= order.indexOf(known.status)) return named;
      known.status = e.status;
      return true;
    }
    const text = e.text || openwaMediaText[e.type] || '[消息]';
    if (e.fromMe) {
      // What this page sent comes back through the feed: it is the message that is still waiting for its answer, or
      // the one whose answer never came (结果待确认: the page was closed while it was on its way, or the answer was
      // lost) — taken for another message, the reply would show twice (plan 075).
      const mine = list.find(m => m.side === 'out' && !m.wa && ['sending', 'unknown'].includes(m.status) && m.text === e.text);
      if (mine) {
        Object.assign(mine, { wa: e.id, status: e.status || 'sent' });
        if (e.quoted && !mine.quoted) mine.quoted = e.quoted;
        if (e.forwarded) mine.forwarded = true;
        if (!isGroup && e.adReferral) {
          mine.adReferral = e.adReferral;
          openwaApplyAdReferral(c, e.adReferral);
        }
        return true;
      }
    }
    const message = { id: nextId('m'), side: e.fromMe ? 'out' : 'in', text, time: openwaClock(e.at), at: e.at, wa: e.id, type: e.type, ...(e.media?.name ? { file: e.media.name } : {}), ...(!isGroup && e.adReferral ? { adReferral: e.adReferral } : {}), ...(e.quoted ? { quoted: e.quoted } : {}), ...(e.forwarded ? { forwarded: true } : {}), ...(isGroup && !e.fromMe && e.senderName ? { senderName: e.senderName } : {}), ...(isGroup && !e.fromMe && e.senderPhone ? { senderPhone: e.senderPhone } : {}), ...(isGroup && !e.fromMe && e.author ? { author: e.author } : {}), ...(e.fromMe ? { status: e.status || 'sent' } : {}) };
    if (!isGroup && e.adReferral) openwaApplyAdReferral(c, e.adReferral);
    // A file this page is sending comes through the feed before the server has answered: it is the page's own
    // message, marked like everything the page sends.
    if (e.fromMe && openwaFiles.get(c.id)?.sending && aiLikelyInReadLanguage(message.text, aiSettings().readLanguage)) message.translatedTo = aiSettings().readLanguage;
    const sendingGhost = e.fromMe && typeof aiSendingCandidateInfo === 'function' ? aiSendingCandidateInfo(c.id) : null;
    if (sendingGhost && sendingGhost.text.trim() === String(e.text || '').trim()) message.request = sendingGhost.requestId;
    list.push(message);
    list.sort((x, y) => (x.at || 0) - (y.at || 0));
    if (list.at(-1) === message) Object.assign(c, { preview: text, translation: '', last: message.time, lastAt: e.at });
    // What was fetched while catching up is not news: no unread count of its own, no signal, no translation.
    if (!e.fromMe && !e.history) {
      const closed = !isGroup && lcIsClosed(c);
      const visibleHere = openwaIsOpenVisibleChat(c);
      if (visibleHere) {
        if ((Number(c.unread) || 0) > 0) c.unread = 0;
      } else {
        c.unread = (Number(c.unread) || 0) + 1;
      }
      if (!visibleHere || !document.hasFocus()) {
        const rawBody = openwaSnippet(c, message) || text || '发来了一条新消息';
        const sender = isGroup ? (e.senderName || (e.senderPhone ? '+' + e.senderPhone : '')) : '';
        const body = sender ? `${sender}: ${rawBody}` : rawBody;
        window.WA_NOTIFY?.notify({
          title: isGroup ? (c.name || 'WhatsApp 群聊') : (closed ? `${c.name}（复联来信）` : (c.name || '新客户消息')),
          body,
          tag: 'wa-msg-' + c.id,
          onClick: () => openwaFocusCustomer(c.id),
        });
      }
      if (closed) lcLog(c.id, 'inbound', '已结束跟进的客户主动发来新消息（触发复联信号）');
      if (typeof aiMarkCandidatesStale === 'function') aiMarkCandidatesStale(c.id);
    } else if (e.fromMe && !e.history) {
      if ((Number(c.unread) || 0) > 0) c.unread = 0;
      if (!sendingGhost && typeof aiClearCandidates === 'function') aiClearCandidates(c.id, false);
    }
    if (!e.history && e.type === 'text' && e.text) aiTranslateInbound(c, message);
    return true;
  }

  // Draws the page again after the feed changed the data, without disturbing what is being typed.
  let openwaComposing = false, openwaStale = false;
  document.addEventListener('compositionstart', () => { openwaComposing = true; });
  document.addEventListener('compositionend', () => { openwaComposing = false; if (openwaStale) openwaRefresh(); });
  // A list box in the strips above a conversation (the customer's language, grade, status) that has the focus is
  // being chosen from: drawing the page again would close it under the pointer. A refresh is put off until the
  // choice is made or the list box is left — and for ten seconds at most, so that a list box that merely kept
  // the focus cannot hold new messages back.
  const OPENWA_HOLD_MS = 10000;
  let openwaHold = 0;
  for (const type of ['change', 'focusout']) {
    document.addEventListener(type, event => {
      if (event.target?.tagName === 'SELECT') setTimeout(() => { if (openwaStale) openwaRefresh(); }, 0);
    });
  }
  function openwaFlushStale() {
    if (!openwaStale) return;
    setTimeout(() => {
      if (openwaStale && !document.querySelector('.chat-menu, .msg-action-wrap')) openwaRefresh();
    }, 0);
  }
  function openwaRefresh() {
    if (openwaComposing || document.activeElement?.id === 'chat-name-input' || document.querySelector('.chat-menu, .msg-action-wrap')) return void (openwaStale = true);
    const chosenFrom = document.activeElement?.tagName === 'SELECT' && document.activeElement.closest('.lc-chat-strip, .source-strip, .composer-tools');
    if (chosenFrom && openwaHold !== -1) {
      openwaHold ||= setTimeout(() => {
        openwaHold = -1;
        if (openwaStale) openwaRefresh();
      }, OPENWA_HOLD_MS);
      return void (openwaStale = true);
    }
    clearTimeout(openwaHold);
    openwaHold = 0;
    openwaStale = false;
    const el = document.activeElement, id = $('#view').contains(el) ? el.id : '';
    const range = id && typeof el.selectionStart === 'number' ? [el.selectionStart, el.selectionEnd] : null;
    const box = $('#messages'), atBottom = !box || box.scrollHeight - box.clientHeight - box.scrollTop <= 40, top = box?.scrollTop;
    const prevHeight = box?.scrollHeight || 0, prevCustomer = box?.dataset?.customer || '';
    const listTop = $('#conversation-list')?.scrollTop;
    window.__waIgnoreMenuScrollUntil = Date.now() + 180;
    render();
    if ($('#conversation-list') && listTop) {
      window.__waIgnoreMenuScrollUntil = Date.now() + 180;
      $('#conversation-list').scrollTop = listTop;
    }
    if (!atBottom && $('#messages')) requestAnimationFrame(() => {
      const again = $('#messages');
      if (!again) return;
      // Preserve exact viewport anchor when silent background history prepends older messages above current view.
      const delta = prevCustomer && again.dataset.customer === prevCustomer ? Math.max(0, again.scrollHeight - prevHeight) : 0;
      window.__waIgnoreMenuScrollUntil = Date.now() + 180;
      again.scrollTop = top + delta;
    });
    const again = id && document.getElementById(id);
    if (again) {
      if (again !== document.activeElement) again.focus({ preventScroll: true });
      if (range && typeof again.setSelectionRange === 'function') again.setSelectionRange(...range);
    }
  }

  const openwaWait = ms => new Promise(resolve => setTimeout(resolve, ms));
  // Reads the feed for as long as the page is open. Another page that opens the sub-site takes the feed over.
  // What is asked first — the server's state, then the feed for this page — is asked again, more slowly each time,
  // until it is answered (plan 074): a server that is restarting, or a moment without network, must not leave the
  // page without new messages until it is reloaded.
  async function openwaListen() {
    let status;
    for (let failures = 0; ;) {
      status = await openwaCall('GET', 'status');
      if (status.status === 200) break;
      if (window.WA_SITE.halted()) return;
      if (status.status === 401) return window.WA_SITE.halt('登录已失效', '请刷新页面后重新登录。');
      failures += 1;
      await openwaWait(Math.min(30000, 1000 * 2 ** failures));
    }
    openwaServer = { configured: Boolean(status.body.configured), reachable: Boolean(status.body.reachable) };
    if (!openwaServer.configured) return render();
    let changed = false;
    // Messages that were on their way when the page was closed: their outcome is open, and sending again is safe.
    for (const list of Object.values(data.messages)) for (const m of list) if (m.status === 'sending') { m.status = 'unknown'; changed = true; }
    if (openwaJoinTwins()) changed = true;
    if (changed) { persist(); openwaRefresh(); }
    for (let failures = 0; ;) {
      const claim = await openwaCall('POST', 'claim', { client: openwaClient });
      if (claim.status === 200) {
        const serverTail = Number(claim.body?.last);
        if (Number.isInteger(serverTail) && serverTail >= 0 && (Number(data.waCursor) || 0) > serverTail) {
          data.waCursor = Math.max(0, serverTail - 500);
          persist();
        }
        break;
      }
      if (window.WA_SITE.halted()) return;
      if (claim.status === 401) return window.WA_SITE.halt('登录已失效', '请刷新页面后重新登录。');
      if (!failures) render();
      failures += 1;
      await openwaWait(Math.min(30000, 1000 * 2 ** failures));
    }
    // First everything that happened while no page was open; then the numbers' states as the server sees them now.
    for (let failures = 0, caughtUp = false; ;) {
      const sentCursor = Number(data.waCursor) || 0;
      const answer = await openwaCall('GET', `events?after=${Number(data.waCursor) || 0}&client=${openwaClient}&wait=${caughtUp ? 25 : 0}`);
      // A page that was stopped (fidelity-boot.js) reads no further: nothing it took in could be saved (plan 072).
      if (window.WA_SITE.halted()) return;
      if (answer.status === 409 && answer.body.error === 'taken-over') return window.WA_SITE.halt('已在其他页面打开', '这个子站刚刚在另一个页面或设备上打开，新消息改由那里接收。需要在本页继续时，请刷新页面。');
      if (answer.status === 401) return window.WA_SITE.halt('登录已失效', '请刷新页面后重新登录。');
      if (answer.status !== 200 || !Array.isArray(answer.body?.events)) {
        openwaConnFail();
        failures += 1;
        await openwaWait(Math.min(30000, 1000 * 2 ** failures));
        continue;
      }
      failures = 0;
      try {
        let applied = false;
        let visibleApplied = false;
        const openCust = ui.view === 'inbox' && fid.chatOpen ? data.customers.find(x => x.id === ui.customer) : null;
        for (const e of answer.body.events) {
          const prevCust = e.kind === 'message' && e.history === true
            ? data.customers.find(x => x.account === e.account && x.waChat === e.chat)
            : null;
          const prevLastAt = prevCust ? Number(prevCust.lastAt) || 0 : -1;
          let changed = false;
          try { changed = openwaApply(e, { live: caughtUp }); } catch {}
          if (changed) {
            applied = true;
            const sameOrder = prevCust && (Number(prevCust.lastAt) || 0) === prevLastAt;
            const silentOtherHistory = e.kind === 'message' && e.history === true && sameOrder && ui.view === 'inbox' && (!openCust || openCust.waChat !== e.chat || openCust.account !== e.account);
            if (!silentOtherHistory) visibleApplied = true;
          }
        }
        if (openwaJoinTwins()) {
          applied = true;
          visibleApplied = true;
          persist();
        }
        if (answer.body.resetCursor === true) {
          const rawTail = Number.isInteger(answer.body.tail) ? answer.body.tail : Number(answer.body.last);
          if (Number.isInteger(rawTail) && rawTail >= 0) {
            const healed = Math.max(0, rawTail - 500);
            if (healed < (Number(data.waCursor) || 0)) {
              data.waCursor = healed;
              persist();
              continue;
            }
          }
        }
        if ((Number(data.waCursor) || 0) < sentCursor) {
          if (applied && visibleApplied) openwaRefresh();
          continue;
        }
        if (answer.body.last > (Number(data.waCursor) || 0)) {
          data.waCursor = answer.body.last;
          persist();
        }
        if (!caughtUp && !answer.body.events.length) {
          caughtUp = true;
          const now = await openwaCall('GET', 'status');
          if (now.status === 200) {
            openwaServer = { configured: true, reachable: Boolean(now.body.reachable) };
            if (now.body.reachable) {
              for (const a of data.accounts) {
                const link = now.body.accounts.find(x => x.account === a.id);
                if (link ? openwaSetState(a, link) : a.linked && openwaSetState(a, { state: 'missing' })) {
                  applied = true;
                  visibleApplied = true;
                }
              }
              if (applied) persist();
              openwaLoadSlotsMeta({ renderAfter: true }).catch(() => {});
              openwaSyncPins(true).catch(() => {});
              openwaCall('POST', 'sync', {}).catch(() => {});
            }
          }
          applied = true;
          visibleApplied = true;
        }
        if (applied && visibleApplied) openwaRefresh();
      } catch {
        openwaConnFail();
        failures += 1;
        await openwaWait(Math.min(30000, 1000 * 2 ** failures));
      }
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) openwaSyncPins(true).catch(() => {});
  });
  window.addEventListener('wa-crm-grades-updated', () => {
    waInfoCrmCache.clear();
    if (fid.waInfoOpen && ui.customer) {
      const cur = customer(ui.customer);
      if (cur) waHydrateInfoPane(cur);
    }
  });

  // Refresh smoothly when another device (phone/desktop) updates the same agent sub-site.
  window.addEventListener('wa-remote-synced', () => {
    if (window.WA_SITE.halted()) return;
    if (openwaJoinTwins()) persist();
    if (ui.customer && !data.customers.some(c => c.id === ui.customer)) {
      ui.customer = data.customers[0]?.id || null;
      if (!ui.customer) { ui.mobileChat = false; fid.chatOpen = false; }
    }
    if (ui.view === 'inbox') {
      openwaRefresh();
      return;
    }
    // Outside inbox, skip disruptive redraw while user is editing a form or has a dialog open.
    if ($('#dialog')?.open) return;
    const active = document.activeElement;
    if (active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName) && $('#view')?.contains(active)) return;
    render();
  });
  setInterval(() => {
    if (!document.hidden) openwaSyncPins(true).catch(() => {});
  }, 30000);

  // ---- Account Handoff Migration (old/banned account -> new account with historical divider & media preservation) ----
  function openwaMergeMigratedCustomer(keep, drop, fromAcc, toAcc, insertDivider, now) {
    const order = ['sending', 'unknown', 'failed', 'sent', 'delivered', 'read', 'played'];
    const keepList = data.messages[keep.id] ??= conversationMessages(keep);
    const dropList = data.messages[drop.id] ??= conversationMessages(drop);
    const oldMaxAt = dropList.reduce((mx, m) => Math.max(mx, Number(m?.at) || 0), 0);
    const newMinAt = keepList.reduce((mn, m) => (m && m.type !== 'handoff' && Number(m.at) > 0 ? Math.min(mn, Number(m.at)) : mn), Infinity);
    for (const m of dropList) {
      if (!m) continue;
      if (m.type === 'handoff') {
        if (!keepList.some(x => x.id === m.id)) keepList.push(m);
        continue;
      }
      const same = m.wa && keepList.find(x => x.wa === m.wa && (x.legacyAccount || '') === (m.legacyAccount || ''));
      if (!same) keepList.push(m);
      else {
        if (order.indexOf(m.status) > order.indexOf(same.status)) same.status = m.status;
        if (m.reactions && typeof m.reactions === 'object') same.reactions = { ...(same.reactions || {}), ...m.reactions };
        if (m.starred) same.starred = true;
        if (m.mediaAccount && !same.mediaAccount) same.mediaAccount = m.mediaAccount;
        if (m.mediaChat && !same.mediaChat) same.mediaChat = m.mediaChat;
        if (m.legacyAccount && !same.legacyAccount) same.legacyAccount = m.legacyAccount;
      }
    }
    if (insertDivider) {
      const dividerAt = Number.isFinite(newMinAt) && newMinAt > oldMaxAt ? Math.min(now, newMinAt - 1) : Math.max(oldMaxAt + 1, now);
      keepList.push({
        id: nextId('m'),
        side: 'sys',
        type: 'handoff',
        at: dividerAt,
        time: openwaClock(dividerAt),
        text: `已从旧号「${fromAcc.name}」迁移至新号「${toAcc.name}」`,
        handoff: {
          fromAccountId: fromAcc.id,
          fromAccountName: fromAcc.name,
          fromAccountNumber: fromAcc.number || '',
          toAccountId: toAcc.id,
          toAccountName: toAcc.name,
          toAccountNumber: toAcc.number || '',
          at: now,
        },
      });
    }
    keepList.sort((x, y) => (x.at || 0) - (y.at || 0));
    const last = openwaLastRealMessage(keepList);
    const mergedOrders = [...(Array.isArray(keep.orders) ? keep.orders : [])];
    const orderKeys = new Set(mergedOrders.map(o => String(o?.number || o?.id || '').trim().toLowerCase()).filter(Boolean));
    for (const o of Array.isArray(drop.orders) ? drop.orders : []) {
      const key = String(o?.number || o?.id || '').trim().toLowerCase();
      if (!key || !orderKeys.has(key)) { mergedOrders.push(o); if (key) orderKeys.add(key); }
    }
    const qual = { demand: '', volume: '', deliveryRegion: '', objection: '', commWindow: '' };
    for (const k of Object.keys(qual)) qual[k] = String(keep.qualification?.[k] || '').trim() || String(drop.qualification?.[k] || '').trim();
    const notes = keep.notes && drop.notes && keep.notes !== drop.notes ? `${keep.notes}\n${drop.notes}` : (keep.notes || drop.notes || '');
    const ackAt = Math.max(Number(keep.ackAt) || 0, Number(drop.ackAt) || 0);
    const refs = [...(Array.isArray(keep.contactRefs) ? keep.contactRefs : [])];
    for (const r of Array.isArray(drop.contactRefs) ? drop.contactRefs : []) {
      if (r?.account && !refs.some(x => x.account === r.account)) refs.push(r);
    }
    if (!refs.some(x => x.account === toAcc.id)) refs.push({ account: toAcc.id, owner: toAcc.owner || ui.persona });
    const keepSource = keep.source && keep.source !== '未知来源' ? keep.source : (drop.source || '未知来源');
    Object.assign(keep, {
      unread: Math.max(Number(keep.unread) || 0, Number(drop.unread) || 0),
      star: Boolean(keep.star || drop.star),
      pinned: Boolean(keep.pinned || drop.pinned),
      tags: [...new Set([...(keep.tags || []), ...(drop.tags || [])])],
      ...((keep.groups?.length || drop.groups?.length) ? { groups: [...new Set([...(keep.groups || []), ...(drop.groups || [])])] } : {}),
      notes,
      tier: keep.tier || drop.tier || '',
      customerStatus: keep.customerStatus || drop.customerStatus || '',
      qualification: qual,
      source: keepSource,
      campaign: keep.campaign || drop.campaign || '',
      ad: keep.ad || drop.ad || '',
      ...(keep.adReferral || drop.adReferral ? { adReferral: keep.adReferral || drop.adReferral } : {}),
      language: aiExplicitLanguage(keep) || aiExplicitLanguage(drop),
      contactRefs: refs,
      migratedFrom: { accountId: fromAcc.id, accountName: fromAcc.name, accountNumber: fromAcc.number || '', at: now },
      ...(mergedOrders.length ? { orders: mergedOrders } : {}),
      ...(keep.aiPersona || drop.aiPersona ? { aiPersona: keep.aiPersona || drop.aiPersona } : {}),
      ...(ackAt ? { ackAt } : {}),
      ...(last ? { preview: openwaSnippet(keep, last), translation: '', last: last.time || openwaClock(last.at), lastAt: last.at || keep.lastAt || 0 } : {}),
    });
    if (!ui.drafts[keep.id]?.text && ui.drafts[drop.id]?.text) ui.drafts[keep.id] = ui.drafts[drop.id];
    delete ui.drafts[drop.id];
    for (const t of data.tasks) if (t.customer === drop.id) t.customer = keep.id;
    for (const record of data.chatArchives || []) if (record.customerId === drop.id) record.customerId = keep.id;
    if (data.activities[drop.id]) data.activities[keep.id] = [...data.activities[drop.id], ...(data.activities[keep.id] || [])];
    delete data.activities[drop.id];
    delete data.messages[drop.id];
    data.customers = data.customers.filter(x => x !== drop);
    if (ui.customer === drop.id) ui.customer = keep.id;
    if (typeof addActivity === 'function') addActivity(keep.id, `账号换号迁移并合并：旧号「${fromAcc.name}」→ 新号「${toAcc.name}」`);
  }

  async function openwaExecuteMigrate({ fromAcc, toAcc, selectedCustomers, insertDivider, unlinkOld, onProgress }) {
    if (!fromAcc || !toAcc || fromAcc.id === toAcc.id || !selectedCustomers.length) return { ok: false, movedCount: 0 };
    const now = Date.now();
    const targetByPhone = new Map();
    for (const x of data.customers) {
      if (x.account !== toAcc.id) continue;
      const d = fidPhoneDigits(x.phone);
      if (d.length >= 7 && !targetByPhone.has(d)) targetByPhone.set(d, x);
    }
    let movedCount = 0, mergedCount = 0;
    for (const c of selectedCustomers) {
      if (c.account !== fromAcc.id) continue;
      const msgs = data.messages[c.id] ??= conversationMessages(c);
      for (const m of msgs) {
        if (!m || m.type === 'handoff' || m.side === 'sys') continue;
        if (!m.legacyAccount) m.legacyAccount = fromAcc.id;
        if (!m.mediaAccount && m.wa && openwaMediaShown[m.type] && c.waChat) {
          m.mediaAccount = fromAcc.id;
          m.mediaChat = c.waChat;
        }
        if (m.pinnedAt) m.pinSynced = false;
      }
      const d = fidPhoneDigits(c.phone);
      const twin = d.length >= 7 ? targetByPhone.get(d) : null;
      if (twin) {
        openwaMergeMigratedCustomer(twin, c, fromAcc, toAcc, insertDivider, now);
        mergedCount += 1;
        movedCount += 1;
        continue;
      }
      c.account = toAcc.id;
      delete c.waChat;
      delete c.waPinned;
      delete c.waArchived;
      delete c.waMuted;
      delete c.muteUntil;
      delete c.blocked;
      const refs = Array.isArray(c.contactRefs) ? c.contactRefs : [];
      if (!refs.some(r => r.account === fromAcc.id)) refs.push({ account: fromAcc.id, owner: fromAcc.owner || ui.persona });
      if (!refs.some(r => r.account === toAcc.id)) refs.push({ account: toAcc.id, owner: toAcc.owner || ui.persona });
      c.contactRefs = refs;
      c.migratedFrom = { accountId: fromAcc.id, accountName: fromAcc.name, accountNumber: fromAcc.number || '', at: now };
      if (insertDivider) {
        const lastReal = openwaLastRealMessage(msgs);
        const dividerAt = Math.max((Number(lastReal?.at) || 0) + 1, now);
        msgs.push({
          id: nextId('m'),
          side: 'sys',
          type: 'handoff',
          at: dividerAt,
          time: openwaClock(dividerAt),
          text: `已从旧号「${fromAcc.name}」迁移至新号「${toAcc.name}」`,
          handoff: {
            fromAccountId: fromAcc.id,
            fromAccountName: fromAcc.name,
            fromAccountNumber: fromAcc.number || '',
            toAccountId: toAcc.id,
            toAccountName: toAcc.name,
            toAccountNumber: toAcc.number || '',
            at: now,
          },
        });
      }
      openwaRefreshCustomerLast(c);
      if (d.length >= 7) targetByPhone.set(d, c);
      if (typeof addActivity === 'function') addActivity(c.id, `账号换号迁移：旧号「${fromAcc.name}」→ 新号「${toAcc.name}」`);
      movedCount += 1;
    }
    if (typeof onProgress === 'function') onProgress('正在写入服务器…');
    persist();
    if (typeof window.WA_SITE?.flushNow === 'function') {
      const saved = await window.WA_SITE.flushNow(({ round }) => {
        if (typeof onProgress === 'function') onProgress(`正在保存至服务器（第 ${round} 批）…`);
      });
      if (!saved?.ok) {
        toast(saved?.blocked ? '迁移数据保存被服务器拒绝，请联系管理员。' : '迁移数据尚未完成服务器保存，请稍候待重试完成，切勿立即刷新页面。');
        return { ok: false, movedCount };
      }
    }
    const remainingOnOld = data.customers.filter(x => x.account === fromAcc.id).length;
    let unlinked = false;
    if (unlinkOld && remainingOnOld === 0 && fromAcc.linked) {
      if (typeof onProgress === 'function') onProgress('正在解除旧号绑定…');
      const res = await openwaCall('POST', 'unlink', { account: fromAcc.id });
      if (res.status === 200 || res.status === 404) {
        Object.assign(fromAcc, { state: 'pending', linked: false, linkState: '', lastSync: '已迁出并解绑' });
        unlinked = true;
        persist();
        if (typeof window.WA_SITE?.flushNow === 'function') await window.WA_SITE.flushNow();
      }
    }
    close();
    if (movedCount > 0) openwaOpenChat(toAcc.id);
    else render();
    const parts = [`已迁移 ${movedCount} 位客户至「${toAcc.name}」`];
    if (mergedCount) parts.push(`其中 ${mergedCount} 位已与新号同号会话合并`);
    if (insertDivider) parts.push('已插入历史划分线');
    if (unlinked) parts.push('旧号已解绑');
    toast(parts.join('，') + '。');
    return { ok: true, movedCount, mergedCount, unlinked };
  }

  function openwaOpenMigrateModal(fromAccountId) {
    const fromAcc = openwaVisibleAccount(fromAccountId);
    if (!fromAcc) return;
    const fromCustomers = openwaOrder(myCustomers().filter(c => c.account === fromAcc.id));
    if (!fromCustomers.length) return toast('当前号码下暂无可迁移的客户。');
    const targets = myAccounts()
      .filter(a => a.id !== fromAcc.id)
      .sort((a, b) => Number(b.state === 'online') - Number(a.state === 'online'));
    if (!targets.length) {
      fidDialog(`迁移「${fromAcc.name}」的数据`, `<div class="modal-body wa-msg-modal-body">
        <p class="wa-msg-modal-sub">当前还没有可迁入的目标新号。请先点击「扫码绑定」上线新的 WhatsApp 号码，再把「${esc(fromAcc.name)}」下的 <strong>${fromCustomers.length}</strong> 位客户与历史记录迁入新号。</p>
      </div>`, fidButton('去扫码绑定新号', 'openwaBind', 'QrCode', 'blue') + fidButton('关闭', 'close'));
      const dlg = $('#dialog');
      dlg.classList.remove('wa-list-dialog');
      dlg.classList.add('wa-msg-dialog');
      return;
    }
    const targetCounts = new Map();
    for (const c of myCustomers()) targetCounts.set(c.account, (targetCounts.get(c.account) || 0) + 1);
    const targetOpts = targets.map(a => {
      const st = openwaState(a);
      const cnt = targetCounts.get(a.id) || 0;
      return `<option value="${esc(a.id)}">${esc(a.name)}${a.number ? ` (${esc(a.number)})` : ''} · ${st} · 现有 ${cnt} 会话</option>`;
    }).join('');
    const groupList = Array.isArray(data.chatGroups) ? data.chatGroups : [];
    const groupCounts = new Map();
    let ungroupedCount = 0;
    for (const c of fromCustomers) {
      const gs = Array.isArray(c.groups) ? c.groups.filter(id => groupList.some(g => g.id === id)) : [];
      if (!gs.length) ungroupedCount += 1;
      for (const gid of gs) groupCounts.set(gid, (groupCounts.get(gid) || 0) + 1);
    }
    const groupChipsHTML = [
      ...groupList.filter(g => groupCounts.get(g.id) > 0).map(g =>
        `<label class="wa-mig-gchip"><input type="checkbox" name="mig_group" value="${esc(g.id)}"><span class="wa-list-dot ${esc(g.color || 'crimson')}"></span><span>${esc(g.name)}</span><small>${groupCounts.get(g.id)}</small></label>`
      ),
      ungroupedCount > 0 ? `<label class="wa-mig-gchip"><input type="checkbox" name="mig_group" value="__none__"><span class="wa-list-dot slate"></span><span>未分组</span><small>${ungroupedCount}</small></label>` : '',
    ].filter(Boolean).join('');
    const customerRowsHTML = fromCustomers.map(c => {
      const d = fidPhoneDigits(c.phone);
      const hasPhone = d.length >= 7;
      const msgCount = (data.messages[c.id] || []).filter(m => m && m.type !== 'handoff' && m.side !== 'sys').length;
      const gNames = (Array.isArray(c.groups) ? c.groups : []).map(gid => groupList.find(g => g.id === gid)).filter(Boolean);
      const searchKey = `${c.name || ''} ${c.phone || ''} ${gNames.map(g => g.name).join(' ')}`.toLowerCase();
      return `<label class="wa-mig-row" data-mig-search="${esc(searchKey)}" data-cid="${esc(c.id)}">
        <input type="checkbox" class="wa-list-check wa-mig-check" value="${esc(c.id)}" checked>
        ${avatar(c, 'small')}
        <span class="wa-mig-info">
          <strong>${esc(c.name)}${gNames.slice(0, 2).map(g => `<span class="wa-card-group is-${esc(g.color || 'crimson')}">${esc(g.name)}</span>`).join('')}</strong>
          <small>${hasPhone ? esc(c.phone) : '<em class="wa-mig-nophone">无手机号 · 仅迁历史档案</em>'} · ${msgCount} 条记录</small>
        </span>
      </label>`;
    }).join('');
    const body = `<form id="wa-mig-form" class="wa-msg-modal-form" novalidate>
      <div class="modal-body wa-msg-modal-body wa-mig-body">
        <div class="wa-mig-field">
          <label for="wa-mig-target">迁移到哪个新号</label>
          <select id="wa-mig-target" class="fid-select">${targetOpts}</select>
        </div>
        <div class="wa-mig-field">
          <span>迁移范围</span>
          <div class="wa-mig-modes" role="tablist" aria-label="迁移范围模式">
            <button type="button" class="wa-mig-mode active" data-mig-mode="all">整号全迁 (${fromCustomers.length})</button>
            <button type="button" class="wa-mig-mode" data-mig-mode="group">按分组筛选</button>
            <button type="button" class="wa-mig-mode" data-mig-mode="custom">自定义勾选</button>
          </div>
        </div>
        <div class="wa-mig-group-box" id="wa-mig-group-box" hidden>
          ${groupChipsHTML || '<div class="wa-mig-empty">旧号下的客户暂未设置分组，可切换到「自定义勾选」挑选。</div>'}
        </div>
        <div class="wa-mig-picker" id="wa-mig-picker" hidden>
          <div class="wa-mig-picker-bar">
            <input class="fid-input wa-list-search" id="wa-mig-search" placeholder="搜索客户名称、手机号或分组" aria-label="搜索待迁移客户">
            <button type="button" class="wa-mig-mini-btn" id="wa-mig-sel-all">全选</button>
            <button type="button" class="wa-mig-mini-btn" id="wa-mig-sel-none">清空</button>
          </div>
          <div class="wa-mig-list" id="wa-mig-list">${customerRowsHTML}</div>
        </div>
        <div class="wa-mig-summary" id="wa-mig-summary" role="status"></div>
        <div class="wa-mig-opts">
          <label class="wa-mig-opt"><input type="checkbox" id="wa-mig-divider" checked><span>在每个会话插入<strong>历史记录划分线</strong>（分隔旧号历史与新号对话，旧号已缓存图片/语音保持可看）</span></label>
          ${fromAcc.linked ? `<label class="wa-mig-opt" id="wa-mig-unlink-row"><input type="checkbox" id="wa-mig-unlink"><span>全部客户迁出后，自动解除旧号「${esc(fromAcc.name)}」绑定</span></label>` : ''}
        </div>
      </div>
      <div class="modal-footer wa-msg-modal-foot">
        <button type="button" class="wa-list-cancel" data-action="close">取消</button>
        <button type="submit" class="wa-list-done" id="wa-mig-submit">${icon('ArrowRightLeft')}<span class="wa-mig-submit-label">确认迁移</span></button>
      </div>
    </form>`;
    fidDialog(`换号数据迁移 · ${fromAcc.name}`, body);
    const dlg = $('#dialog');
    dlg.classList.remove('wa-list-dialog');
    dlg.classList.add('wa-msg-dialog', 'wa-mig-dialog');
    paintIcons(dlg);

    const form = $('#wa-mig-form');
    const targetSel = $('#wa-mig-target');
    const groupBox = $('#wa-mig-group-box');
    const pickerBox = $('#wa-mig-picker');
    const searchInput = $('#wa-mig-search');
    const summaryEl = $('#wa-mig-summary');
    const unlinkRow = $('#wa-mig-unlink-row');
    const unlinkBox = $('#wa-mig-unlink');
    const submitBtn = $('#wa-mig-submit');
    let mode = 'all';

    const getChecks = () => [...form.querySelectorAll('.wa-mig-check')];
    const applyGroupSelection = () => {
      const pickedGroups = new Set([...form.querySelectorAll('input[name="mig_group"]:checked')].map(x => x.value));
      for (const box of getChecks()) {
        const c = fromCustomers.find(x => x.id === box.value);
        if (!c) continue;
        const gs = Array.isArray(c.groups) ? c.groups.filter(id => groupList.some(g => g.id === id)) : [];
        box.checked = gs.length ? gs.some(gid => pickedGroups.has(gid)) : pickedGroups.has('__none__');
      }
    };
    const updateSummary = () => {
      const targetId = targetSel.value;
      const targetPhones = new Set(myCustomers().filter(x => x.account === targetId).map(x => fidPhoneDigits(x.phone)).filter(d => d.length >= 7));
      const pickedIds = new Set(getChecks().filter(b => b.checked).map(b => b.value));
      const picked = fromCustomers.filter(c => pickedIds.has(c.id));
      let sendable = 0, mergeable = 0, historyOnly = 0;
      for (const c of picked) {
        const d = fidPhoneDigits(c.phone);
        if (d.length >= 7) {
          sendable += 1;
          if (targetPhones.has(d)) mergeable += 1;
        } else {
          historyOnly += 1;
        }
      }
      summaryEl.innerHTML = `
        <div class="wa-mig-stat"><span>待迁移客户</span><strong>${picked.length} 位</strong></div>
        <div class="wa-mig-stat is-ok"><span>新号直接发信</span><strong>${sendable} 位</strong></div>
        <div class="wa-mig-stat is-info"><span>同号自动合并</span><strong>${mergeable} 位</strong></div>
        ${historyOnly ? `<div class="wa-mig-stat is-warn"><span>无手机号仅迁历史</span><strong>${historyOnly} 位</strong></div>` : ''}
      `;
      if (submitBtn) {
        submitBtn.disabled = picked.length === 0;
        const span = submitBtn.querySelector('.wa-mig-submit-label');
        if (span) span.textContent = picked.length ? `确认迁移（${picked.length} 位）` : '请选择待迁移客户';
      }
      if (unlinkRow && unlinkBox) {
        const allPicked = picked.length === fromCustomers.length;
        unlinkBox.disabled = !allPicked;
        if (!allPicked) unlinkBox.checked = false;
        unlinkRow.classList.toggle('is-disabled', !allPicked);
      }
    };
    const setMode = next => {
      mode = next;
      for (const btn of form.querySelectorAll('.wa-mig-mode')) btn.classList.toggle('active', btn.dataset.migMode === mode);
      groupBox.hidden = mode !== 'group';
      pickerBox.hidden = mode === 'all';
      if (mode === 'all') {
        for (const box of getChecks()) box.checked = true;
      } else if (mode === 'group') {
        applyGroupSelection();
      }
      updateSummary();
    };
    for (const btn of form.querySelectorAll('.wa-mig-mode')) {
      btn.addEventListener('click', () => setMode(btn.dataset.migMode));
    }
    groupBox?.addEventListener('change', () => {
      if (mode === 'group') applyGroupSelection();
      updateSummary();
    });
    pickerBox?.addEventListener('change', updateSummary);
    targetSel?.addEventListener('change', updateSummary);
    searchInput?.addEventListener('input', () => {
      const q = searchInput.value.trim().toLowerCase();
      for (const row of form.querySelectorAll('.wa-mig-row')) row.hidden = Boolean(q && !row.dataset.migSearch.includes(q));
    });
    $('#wa-mig-sel-all')?.addEventListener('click', () => {
      for (const row of form.querySelectorAll('.wa-mig-row')) if (!row.hidden) row.querySelector('.wa-mig-check').checked = true;
      updateSummary();
    });
    $('#wa-mig-sel-none')?.addEventListener('click', () => {
      for (const row of form.querySelectorAll('.wa-mig-row')) if (!row.hidden) row.querySelector('.wa-mig-check').checked = false;
      updateSummary();
    });
    form?.addEventListener('submit', async e => {
      e.preventDefault();
      e.stopPropagation();
      const toAcc = openwaVisibleAccount(targetSel.value);
      const pickedIds = new Set(getChecks().filter(b => b.checked).map(b => b.value));
      const selectedCustomers = fromCustomers.filter(c => pickedIds.has(c.id));
      if (!toAcc || !selectedCustomers.length) {
        toast('请先勾选至少 1 位待迁移客户。');
        return;
      }
      const sp = submitBtn?.querySelector('.wa-mig-submit-label');
      const setLabel = txt => { if (sp) sp.textContent = txt; };
      if (submitBtn) submitBtn.disabled = true;
      setLabel('正在准备迁移…');
      try {
        const res = await openwaExecuteMigrate({
          fromAcc,
          toAcc,
          selectedCustomers,
          insertDivider: Boolean($('#wa-mig-divider')?.checked),
          unlinkOld: Boolean(unlinkBox?.checked && !unlinkBox.disabled),
          onProgress: setLabel,
        });
        if (!res?.ok && submitBtn) {
          submitBtn.disabled = false;
          setLabel('重试保存迁移');
        }
      } catch (err) {
        console.error('openwa migrate failed', err);
        if (submitBtn) submitBtn.disabled = false;
        setLabel('重试迁移');
        toast('迁移过程出现异常，请稍后重试。');
      }
    });
    updateSummary();
  }

  Object.assign(fidActions, {
    openwaMigrate: id => openwaOpenMigrateModal(id),
    openwaBind:id=>{
      const a = openwaVisibleAccount(id);
      if (id && a?.state !== 'pending') return;
      openwaBeginPairing('bind',a);
    },
    openwaBindSlot: slot => {
      if (!slot) return;
      openwaBeginPairing('bind', null, { targetSlot: slot });
    },
    openwaMigrateSlotAsk: id => {
      const a = openwaVisibleAccount(id);
      if (!a || a.state === 'pending') return;
      fidConfirm(
        '迁至独立容器',
        `将号码「${a.name}」从历史共容容器迁出到独立 OpenWA 容器？\n\n全部聊天记录、客户档案与标签都会原样保留；迁移完成后仅需该号码重新扫码 1 次即可恢复收发（如暂无空闲槽位将在配额内自动拉起新容器）。`,
        'openwaMigrateSlotDo',
        id
      );
    },
    openwaMigrateSlotDo: id => {
      const a = openwaVisibleAccount(id);
      if (!a) return;
      close();
      openwaBeginPairing('migrate-slot', a);
    },
    openwaReleaseSlotAsk: slot => {
      if (!slot || slot === '1') return;
      const num = String(slot).replace(/^s/i, '');
      fidConfirm(
        '释放闲置独立容器',
        `确认释放闲置的「独立容器 #${num}」？\n释放后将回收该容器占用的服务器内存，同时清除该槽位的代理配置；日后绑定新号时可在配额内自动重新创建。`,
        'openwaReleaseSlotDo',
        slot
      );
    },
    openwaReleaseSlotDo: async slot => {
      if (!slot || slot === '1') return;
      close();
      toast('正在释放闲置容器…');
      const res = await openwaAuthSlotsCall('POST', '/remove', { slot });
      if (res.status !== 200) return toast(openwaProblem(res));
      toast(`独立容器 #${String(slot).replace(/^s/i, '')} 已释放。`);
      await openwaLoadSlotsMeta({ renderAfter: true });
    },
    openwaRefreshSlotsBtn: async () => {
      await openwaLoadSlotsMeta({ renderAfter: true });
      toast('已刷新容器与连接状态。');
    },
    openwaRetry:()=>{
      const pair = openwaPairing;
      if (pair?.phase !== 'error') return;
      Object.assign(pair, { phase: 'starting', provisionMsg: '', qr: '', error: '', scanSince: 0, qrAt: 0, startedAt: Date.now(), pollErrors: 0 });
      openwaShowPairing();
      openwaRequestLink(pair);
    },
    openwaOpenChat,
    openwaReturnToChat:id=>{
      if (ui.view !== 'inbox' || !fid.chatOpen) return openwaOpenChat(id);
      close();
      render();
      $('#composer-text')?.focus({preventScroll:true});
    },
    connect:openwaReconnect,
    openwaUnlinkAsk:id=>{
      const a = openwaVisibleAccount(id);
      if (a && a.state !== 'pending') fidConfirm('解除绑定', `解除「${a.name}」与 WhatsApp 的关联？聊天记录会保留，之后可以重新扫码绑定。`, 'openwaUnlink', id);
    },
    openwaUnlink:async id=>{
      const a = openwaVisibleAccount(id);
      if (!a) return;
      close();
      const answer = await openwaCall('POST', 'unlink', { account: id });
      if (answer.status !== 200 && answer.status !== 404) return toast(openwaProblem(answer));
      Object.assign(a, { state: 'pending', linked: false, linkState: '', lastSync: '已解除绑定' });
      persist();
      openwaLoadSlotsMeta({ renderAfter: true }).catch(() => {});
      render();
      toast('已解除绑定。');
    },
    openwaResend:id=>{
      const c = selectedCustomer(), m = c && (data.messages[c.id] || []).find(m => m.id === id);
      if (!openwaCanResend(m)) return;
      if (account(c.account)?.state !== 'online') return toast('号码尚未连接，暂时不能重试。');
      openwaPrepareResend(m);
      persist();
      openwaRefresh();
      openwaDeliver(c, m);
    },
    openwaResendNoQuote:id=>{
      const c = selectedCustomer(), m = c && (data.messages[c.id] || []).find(m => m.id === id);
      if (!openwaCanResend(m)) return;
      if (account(c.account)?.state !== 'online') return toast('号码尚未连接，暂时不能重试。');
      delete m.quoted;
      openwaPrepareResend(m);
      persist();
      openwaRefresh();
      openwaDeliver(c, m);
    },
    openwaAttach:()=>{
      if (openwaIsMobile()) {
        openwaEmojiClose();
        mobComposerTray = !mobComposerTray;
        const tray = $('#mob-composer-tray');
        if (tray) {
          tray.hidden = !mobComposerTray;
          tray.classList.toggle('is-open', mobComposerTray);
          const plusBtn = $('.composer-input [data-action="openwaAttach"]');
          if (plusBtn) plusBtn.setAttribute('aria-expanded', mobComposerTray ? 'true' : 'false');
          if (mobComposerTray) { $('#composer-text')?.blur(); requestAnimationFrame(openwaShowEnd); }
        } else {
          render();
        }
        return;
      }
      $('#openwa-file')?.click();
    },
    openwaPickFile:()=>$('#openwa-file')?.click(),
    mobToggleCrm:()=>{
      mobCrmOpen = !mobCrmOpen;
      render();
    },
    openwaEmoji:(_, btn)=>{
      if (mobComposerTray) {
        mobComposerTray = false;
        const tray = $('#mob-composer-tray');
        if (tray) { tray.hidden = true; tray.classList.remove('is-open'); }
      }
      openwaEmojiOpen({ mode: 'composer', anchor: btn });
    },
    openwaCancelReply:()=>openwaCancelReply(),
    openwaShowStarred:id=>openwaShowStarred(id),
    openwaGroupInfo:id=>openwaOpenGroupInfo(id),
    openwaToggleBlock:id=>openwaToggleBlock(id),
    openwaImportWaLabels:()=>openwaImportWaLabels('group'),
    openwaImportWaLabelsToTags:()=>openwaImportWaLabels('tag'),
    waToggleInfoPane: () => {
      fid.waInfoOpen = !fid.waInfoOpen;
      if (fid.waInfoOpen && !fid.waInfoTab) fid.waInfoTab = 'info';
      render();
    },
    waInfoClose: () => {
      fid.waInfoOpen = false;
      render();
    },
    waInfoTab: id => {
      fid.waInfoTab = id || 'info';
      render();
    },
    waInfoToggleMedia: () => {
      fid.waInfoMediaOpen = !fid.waInfoMediaOpen;
      render();
    },
    waInfoMediaTab: id => {
      fid.waInfoMediaTab = id || 'media';
      fid.waInfoMediaOpen = true;
      render();
    },
    waInfoSaveNote: id => {
      const c = customer(id);
      const inp = document.getElementById('wa-info-note-input');
      if (!c || !inp) return;
      c.notes = inp.value.trim();
      c.updatedAt = new Date().toISOString();
      persist();
      toast('备注已保存');
    },
    waInfoOpenFullProfile: async id => {
      const c = customer(id);
      if (!c) return;
      const found = await window.WA_CRM_V2?.lookupByIdentity?.({ phone: c.phone || '', email: c.email || '', legacyId: c.id });
      if (found?.id) window.WA_CRM_V2.open(found.id);
      else fidActions.profile?.(id);
    },
    waClearSearch: () => {
      ui.query = '';
      const inp = document.getElementById('conversation-search');
      if (inp) {
        inp.value = '';
        openwaHandleSearchInput(inp, null);
        inp.focus({ preventScroll: true });
      } else {
        render();
      }
    },
    waToggleHideTrans: () => {
      const box = $('#messages');
      let wasAtEnd = true;
      let anchorId = '';
      let anchorOffset = 0;
      if (box) {
        wasAtEnd = box.scrollHeight - box.clientHeight - box.scrollTop <= 40;
        if (!wasAtEnd) {
          for (const row of box.querySelectorAll('.message-row[data-msg-id]')) {
            if (row.offsetTop + row.offsetHeight > box.scrollTop + 4) {
              anchorId = row.dataset.msgId || '';
              anchorOffset = row.offsetTop - box.scrollTop;
              break;
            }
          }
        }
      }
      fid.waHideTranslations = !fid.waHideTranslations;
      if (fid.waHideTranslations) {
        if (openwaMsgSelect.active) {
          openwaMsgSelect.active = false;
          openwaMsgSelect.customerId = '';
          openwaMsgSelect.ids.clear();
        }
        $('#toast')?.classList.remove('show');
      }
      render();
      requestAnimationFrame(() => {
        const nextBox = $('#messages');
        if (!nextBox) return;
        if (wasAtEnd) {
          nextBox.scrollTop = nextBox.scrollHeight;
        } else if (anchorId) {
          const targetRow = [...nextBox.querySelectorAll('.message-row[data-msg-id]')].find(r => r.dataset.msgId === anchorId);
          if (targetRow) nextBox.scrollTop = Math.max(0, targetRow.offsetTop - anchorOffset);
        }
        openwaNoteEnd();
      });
      if (!fid.waHideTranslations) toast('已恢复译文显示');
    },
    waToggleChatSearch: () => {
      fid.waChatSearchOpen = !fid.waChatSearchOpen;
      if (!fid.waChatSearchOpen) {
        fid.waChatSearchQuery = '';
        fid.waPendingJumpMsg = null;
      } else {
        fid.waChatSearchIdx = null;
      }
      render();
      if (fid.waChatSearchOpen) setTimeout(() => document.getElementById('wa-inchat-search-input')?.focus(), 20);
    },
    waChatSearchStep: dir => waApplyInChatSearch(Number(dir) || 1),
    waHeaderMenuToggle: (_, btn) => {
      const existing = document.querySelector('.wa-list-popover[data-header-menu]');
      waListMenuClose();
      if (existing) return;
      const pop = document.createElement('div');
      pop.className = 'wa-list-popover chat-menu';
      pop.dataset.headerMenu = '1';
      pop.setAttribute('role', 'menu');
      const unreadN = Number(btn?.dataset?.unread || 0);
      const archN = Number(btn?.dataset?.archived || 0);
      pop.innerHTML =
        `<button type="button" class="chat-menu-item" data-action="waEnterSelect">${icon('CheckCircle2')}选择对话（批量管理）</button>`
        + `<button type="button" class="chat-menu-item" data-action="conversationFilter" data-id="${ui.conversationFilter === 'archived' ? 'all' : 'archived'}">${icon('Archive')}${ui.conversationFilter === 'archived' ? '返回全部对话' : `已归档对话${archN ? ` (${archN})` : ''}`}</button>`
        + (unreadN ? `<button type="button" class="chat-menu-item" data-action="fidClearAllUnread">${icon('CheckCheck')}清空当前未读 (${unreadN})</button>` : '')
        + `<button type="button" class="chat-menu-item" data-action="openwaImportWaLabels">${icon('Tags')}同步 WA Business 标签</button>`;
      document.body.append(pop);
      paintIcons(pop);
      waPlacePopover(pop, btn);
    },
    removeAttachment:id=>{
      const c = selectedCustomer(), held = c && openwaFiles.get(c.id);
      if (!held || held.sending || !held.list[Number(id)]) return;
      openwaDetach(c.id, held.list[Number(id)]);
      openwaShowFile(c);
    },
  });

  openwaDialog.addEventListener('close', () => {
    if (openwaDialog.open || !openwaPairing) return;
    openwaAbandon(openwaPairing);
    openwaPairing = null;
  });
  addEventListener('pagehide', () => {
    if (openwaPairing && !openwaPairing.done) openwaStopScan(openwaPairing.accountId, { keepalive: true });
  });
  document.addEventListener('input', event => {
    if (event.target?.id === 'wa-inchat-search-input') {
      fid.waChatSearchQuery = event.target.value;
      fid.waChatSearchIdx = null;
      waApplyInChatSearch(0);
    }
  });
  document.addEventListener('click', event => {
    const convBtn = event.target.closest?.('.conversation[data-action="openConversation"]');
    if (convBtn && !event.target.closest('[data-chat-menu-trigger]') && !fid.waSelectMode) {
      const jumpId = convBtn.dataset.jumpMsg || '';
      const jumpWa = convBtn.dataset.jumpWa || '';
      const searchQ = convBtn.dataset.searchQ || '';
      if ((jumpId || jumpWa) && searchQ) {
        fid.waChatSearchOpen = true;
        fid.waChatSearchQuery = searchQ;
        fid.waChatSearchIdx = null;
        fid.waPendingJumpMsg = { id: jumpId, wa: jumpWa };
      } else {
        const targetCust = customer(convBtn.dataset.id);
        if (targetCust?.lastReaction?.unread) {
          fid.waPendingJumpMsg = (targetCust.lastReaction.msgId || targetCust.lastReaction.waId)
            ? { id: targetCust.lastReaction.msgId || '', wa: targetCust.lastReaction.waId || '' }
            : null;
          targetCust.lastReaction = { ...targetCust.lastReaction, unread: false };
        } else {
          fid.waPendingJumpMsg = null;
        }
      }
    }
  }, true);
  document.addEventListener('click', event => {
    const headPerson = !openwaIsMobile() && event.target.closest?.('.fid-wa .chat-heading .chat-person, .fid-wa .chat-heading > .avatar');
    if (headPerson && !event.target.closest('button, a, select, input')) {
      const c = selectedCustomer();
      if (c) {
        fid.waInfoOpen = !fid.waInfoOpen;
        if (fid.waInfoOpen && !fid.waInfoTab) fid.waInfoTab = 'info';
        render();
        return;
      }
    }
    if (event.target.closest?.('[data-action="refreshUI"]') && openwaServer?.configured) {
      openwaCall('POST', 'sync', {}).catch(() => {});
    }
  });

  // ---- WhatsApp-aligned auto-read, dynamic tab unread badge & due-task desktop alerts ----
  function openwaIsOpenVisibleChat(c) {
    if (!c || ui.view !== 'inbox' || !fid.chatOpen) return false;
    if (matchMedia('(max-width:760px)').matches && !ui.mobileChat) return false;
    if (selectedCustomer() !== c) return false;
    if (document.visibilityState !== 'visible') return false;
    const box = $('#messages');
    if (box && box.dataset.customer === c.id) {
      return box.scrollHeight - box.clientHeight - box.scrollTop <= 180;
    }
    return true;
  }
  // Full-featured mobile chat tools sheet (replaces desktop right tool-rail & header group/tag pills on phones).
  openChatTools = function(id) {
    const c = customer(id);
    if (!c) return;
    const sid = esc(id);
    const starCount = (data.messages[c.id] || []).filter(m => m.starred && !m.revoked).length;
    if (openwaIsGroup(c)) {
      modal('群聊工具', `<div class="modal-body"><div class="mobile-tool-menu">
        <button type="button" data-action="openwaGroupInfo" data-id="${sid}">${icon('UsersRound')}群成员与群简介</button>
        <button type="button" data-action="openwaShowStarred" data-id="${sid}">${icon('Star')}星标消息${starCount ? ` (${starCount})` : ''}</button>
        <a href="/numbers" data-nav="numbers">${icon('Smartphone')}号码管理</a>
      </div></div>`);
      return;
    }
    modal('会话工具', `<div class="modal-body"><div class="mobile-tool-menu">
      <button type="button" data-action="profile" data-id="${sid}">${icon('ContactRound')}客户档案</button>
      <button type="button" data-action="waAssignGroups" data-id="${sid}">${icon('Layers')}客户分组</button>
      <button type="button" data-action="assignTags" data-id="${sid}">${icon('Tags')}客户标签</button>
      <button type="button" data-action="followup" data-id="${sid}">${icon('CalendarPlus')}安排跟进</button>
      <button type="button" data-action="openwaShowStarred" data-id="${sid}">${icon('Star')}星标消息${starCount ? ` (${starCount})` : ''}</button>
      <button type="button" data-action="profileNote" data-id="${sid}">${icon('NotebookPen')}客户备注</button>
      <button type="button" data-action="fidArchiveOpen" data-id="${sid}">${icon('Archive')}移入聊天记录</button>
      <button type="button" data-action="openwaToggleBlock" data-id="${sid}">${icon('Ban')}${c.blocked ? '取消拉黑' : '拉黑联系人'}</button>
      <a href="/numbers" data-nav="numbers">${icon('Smartphone')}号码管理</a>
    </div></div>`);
  };
  function openwaFocusCustomer(customerId) {
    const c = customer(customerId);
    if (!c || !myCustomers().includes(c)) return;
    if (ui.account !== 'all' && ui.account !== c.account) ui.account = 'all';
    if (openwaIsGroup(c)) ui.conversationFilter = 'groups';
    else if (ui.conversationFilter === 'groups') ui.conversationFilter = 'all';
    ui.customer = c.id;
    ui.mobileChat = true;
    fid.waTab = 'chat';
    fid.chatOpen = true;
    if ((Number(c.unread) || 0) > 0 || c.lastReaction?.unread) {
      c.unread = 0;
      if (c.lastReaction?.unread) c.lastReaction = { ...c.lastReaction, unread: false };
      persist();
    }
    navigate('inbox', 'push', { customerId: c.id });
    openwaSyncBadges();
    requestAnimationFrame(openwaShowEnd);
  }
  function openwaRenderMobileShell(unreadChats) {
    const titleEl = $('#mobile-header-title');
    if (titleEl) titleEl.textContent = views[ui.view] || 'WA Desk';
    const bar = $('#mobile-bottom-nav');
    if (!bar) return;
    const dueCount = myTasks().filter(t => !t.done).length;
    const moreViews = ['emails', 'numbers', 'tags', 'tag-stats', 'chat-records', 'materials', 'prices', 'ai', 'team', 'members'];
    const tab = (id, label, glyph, badge = 0) => {
      const active = ui.view === id;
      const badgeHTML = badge > 0 ? `<em class="mob-nav-badge">${badge > 99 ? '99+' : badge}</em>` : '';
      return `<button type="button" class="mob-nav-item${active ? ' active' : ''}" data-mobile-nav="${id}" aria-current="${active ? 'page' : 'false'}"><span class="mob-nav-ico">${icon(glyph)}${badgeHTML}</span><span>${label}</span></button>`;
    };
    const moreActive = moreViews.includes(ui.view);
    bar.innerHTML = tab('dashboard', '概览', 'LayoutDashboard')
      + tab('customers', '客户', 'ContactRound')
      + tab('followups', '跟进', 'ClipboardList', dueCount)
      + tab('inbox', '会话', 'MessageCircle', unreadChats)
      + `<button type="button" class="mob-nav-item${moreActive ? ' active' : ''}" data-action="toggleSidebar" aria-label="更多功能菜单"><span class="mob-nav-ico">${icon('Menu')}</span><span>更多</span></button>`;
    paintIcons(bar);
  }
  document.addEventListener('click', event => {
    const btn = event.target.closest?.('[data-mobile-nav]');
    if (!btn) return;
    event.preventDefault();
    const target = btn.dataset.mobileNav;
    if (target === 'inbox') {
      ui.mobileChat = false;
      fid.chatOpen = false;
      fid.waTab = 'chat';
      navigate('inbox', 'push', { listOnly: true });
      return;
    }
    navigate(target);
  });
  function openwaSyncBadges() {
    const unreadChats = myCustomers().filter(c => !c.archived && !openwaIsGroup(c) && (Number(c.unread) || 0) > 0).length;
    window.WA_NOTIFY?.setBadge(unreadChats, { baseTitle: 'WA Desk SCRM', tone: 'unread' });
    document.querySelectorAll('[data-wa-inbox-badge]').forEach(el => {
      el.textContent = unreadChats > 99 ? '99+' : (unreadChats ? String(unreadChats) : '');
      el.hidden = unreadChats <= 0;
    });
    openwaRenderMobileShell(unreadChats);
  }
  function openwaMarkActiveRead() {
    if (ui.view !== 'inbox' || !fid.chatOpen || document.visibilityState !== 'visible') return;
    if (matchMedia('(max-width:760px)').matches && !ui.mobileChat) return;
    const c = selectedCustomer();
    if (!c || (!(Number(c.unread) || 0) && !c.lastReaction?.unread)) return;
    c.unread = 0;
    if (c.lastReaction?.unread) c.lastReaction = { ...c.lastReaction, unread: false };
    persist();
    openwaSyncBadges();
    openwaRefresh();
    openwaSetReadState(c, false, { silent: true });
  }
  window.addEventListener('focus', () => openwaMarkActiveRead());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') openwaMarkActiveRead();
  });
  document.addEventListener('pointerdown', event => {
    if (event.button === 0 && event.target.closest?.('.chat-pane')) openwaMarkActiveRead();
  }, true);
  document.addEventListener('focusin', event => {
    if (event.target?.id === 'composer-text') openwaMarkActiveRead();
  });

  const openwaRenderForBadges = render;
  render = function() {
    openwaRenderForBadges();
    openwaSyncBadges();
  };

  const openwaNotifiedTasks = new Set();
  let openwaTaskNotifyBooted = false;
  function openwaCheckDueTaskNotify() {
    if (window.WA_SITE?.halted?.()) return;
    const nowMs = Date.now();
    const tasks = Array.isArray(data.tasks) ? data.tasks : [];
    for (const t of tasks) {
      if (!t || t.done || !t.id || !t.due) continue;
      const dueMs = typeof lcTaskStartMs === 'function' ? lcTaskStartMs(t.due) : Date.parse(t.due);
      if (!Number.isFinite(dueMs)) continue;
      if (!openwaTaskNotifyBooted) {
        // On page boot, skip stale tasks already past due by > 10 minutes so reload never spams old alerts.
        if (dueMs < nowMs - 10 * 60 * 1000) { openwaNotifiedTasks.add(t.id); continue; }
      }
      if (dueMs <= nowMs && !openwaNotifiedTasks.has(t.id)) {
        openwaNotifiedTasks.add(t.id);
        const c = customer(t.customer);
        window.WA_NOTIFY?.notify({
          title: `跟进提醒 · ${c?.name || '客户待办'}`,
          body: t.title || '有一项计划跟进已到时间',
          tag: 'wa-task-' + t.id,
          urgent: t.priority === 'high',
          onClick: () => navigate('followups'),
        });
      }
    }
    openwaTaskNotifyBooted = true;
  }
  setTimeout(openwaCheckDueTaskNotify, 4000);
  setInterval(openwaCheckDueTaskNotify, 60000);
  setTimeout(openwaSyncBadges, 0);
  setTimeout(openwaListen, 0);

  const dashboardFollowFilters = { all:'全部', overdue:'逾期', today:'今天', later:'以后' };
  const dashboardDateFormat = new Intl.DateTimeFormat('zh-CN', {dateStyle:'full'});
  const dashboardNumberFormat = new Intl.NumberFormat('zh-CN');
  let dashboardFollowFilter = 'all';

  function dashboardTabLink(tab) {
    return tab === 'numbers' ? 'href="/numbers" data-nav="numbers"' : 'href="/inbox" data-nav="inbox" data-dashboard-tab="chat"';
  }

  function dashboardMetric({label, glyph, value, detail, tone='', action, tab}) {
    const attrs = tab ? dashboardTabLink(tab) : `type="button" data-action="${action}"`;
    const element = tab ? 'a' : 'button';
    return `<${element} class="dash-metric ${tone}" ${attrs}>
      <span class="dash-metric-label"><span class="dash-metric-icon">${icon(glyph)}</span>${label}${icon('ChevronRight','dash-metric-arrow')}</span>
      <strong class="dash-metric-value">${value}</strong>
      <small>${detail}</small>
    </${element}>`;
  }

  function dashboardEmpty(glyph, message) {
    return `<div class="dash-empty">${icon(glyph)}<p>${message}</p></div>`;
  }

  function dashboardFollowups(tasks) {
    const counts = {all:tasks.length,overdue:0,today:0,later:0};
    for (const {period} of tasks) counts[period]++;
    const filters = Object.entries(dashboardFollowFilters).map(([id,label])=>
      `<button type="button" data-action="dashboardFollowFilter" ${fidActionID(id)} aria-pressed="${id===dashboardFollowFilter}">${label} <span>${dashboardNumberFormat.format(counts[id])}</span></button>`).join('');
    const selected = dashboardFollowFilter==='all' ? tasks : tasks.filter(item=>item.period===dashboardFollowFilter);
    const rows = selected.slice(0,3).map(({task, customer:c, period})=>
      `<li>
        <button class="dash-task-row" type="button" data-action="openConversation" ${fidActionID(c.id)} aria-label="打开${esc(c.name)}会话，${esc(task.title)}">
          <span class="dash-task-date ${period}">${icon(period==='overdue'?'ClockAlert':'CalendarDays')}</span>
          <span class="dash-row-copy"><strong>${esc(task.title)}</strong><small>${esc(c.name)}<span class="dash-meta-dot">·</span>${esc(dateLabel(task.due))}</small></span>
          ${period==='overdue'?'<span class="dash-status warn">逾期</span>':icon('ChevronRight','dash-row-arrow')}
        </button>
      </li>`).join('');
    const emptyText = {all:'暂无待跟进事项',overdue:'暂无逾期跟进',today:'今天暂无跟进安排',later:'暂无后续跟进安排'};
    return `<section class="dash-panel" aria-labelledby="dash-follow-title">
      <header class="dash-panel-head"><h2 id="dash-follow-title">跟进待办</h2><button type="button" class="dash-link" data-action="dashboardTasks">查看待办${icon('ChevronRight')}</button></header>
      <div class="dash-segment" role="group" aria-label="筛选跟进时间">${filters}</div>
      <div aria-live="polite">${rows?`<ul class="dash-rows">${rows}</ul>`:dashboardEmpty('CalendarCheck',emptyText[dashboardFollowFilter])}</div>
    </section>`;
  }

  function dashboardAccounts(accounts) {
    const priority = {reconnect:0,pending:1,online:2};
    const rows = [...accounts].sort((a,b)=>(priority[a.state]??2)-(priority[b.state]??2)).slice(0,3).map(a=>{
      const online = a.state==='online';
      const owner = manager() ? `<span class="dash-meta-dot">·</span>${esc(member(a.owner)?.name||'未分配')}` : '';
      const action = online
        ? `<button type="button" class="dash-icon-button" data-action="accountInbox" ${fidActionID(a.id)} aria-label="打开${esc(a.name)}的会话">${icon('MessageCircle')}</button>`
        : `<button type="button" class="dash-reconnect" data-action="connect" ${fidActionID(a.id)} aria-label="${a.state==='reconnect'?'重连':'绑定'}${esc(a.name)}">${a.state==='reconnect'?'重连':'绑定'}</button>`;
      return `<li class="dash-account-row">
        <span class="dash-account-icon">${icon('Smartphone')}</span>
        <span class="dash-row-copy"><strong>${esc(a.name)}</strong><small><span class="dash-phone">${esc(a.number)}</span>${owner}</small></span>
        <span class="dash-status ${online?'ok':a.state==='reconnect'?'warn':'quiet'}"><i aria-hidden="true"></i>${openwaState(a)}</span>
        ${action}
      </li>`;
    }).join('');
    return `<section class="dash-panel dash-accounts" aria-labelledby="dash-accounts-title">
      <header class="dash-panel-head"><h2 id="dash-accounts-title">号码状态</h2><a class="dash-link" ${dashboardTabLink('numbers')}>号码管理${icon('ChevronRight')}</a></header>
      ${rows?`<ul class="dash-rows">${rows}</ul>`:dashboardEmpty('Smartphone','暂无号码，可前往号码管理扫码绑定。')}
    </section>`;
  }

  function dashboardUnread(customers) {
    const rows = customers.slice(0,3).map(c=>`<li>
      <button class="dash-unread-row" type="button" data-action="openConversation" ${fidActionID(c.id)} aria-label="打开${esc(c.name)}的会话，${c.unread}条未读">
        ${avatar(c,'small')}
        <span class="dash-row-copy"><strong>${esc(c.name)}${openwaIsGroup(c)?' <span class="wa-group-badge">群聊</span>':''}</strong><small>${esc((openwaIsGroup(c)&&typeof openwaGroupPreview==='function'?openwaGroupPreview(c):c.preview)||'有未读消息')}</small></span>
        <span class="dash-unread-meta"><span>${esc(openwaLastLabel(c) || '')}</span><b class="dash-unread-count">${dashboardNumberFormat.format(c.unread)}</b></span>
      </button>
    </li>`).join('');
    return `<section class="dash-panel" aria-labelledby="dash-unread-title">
      <header class="dash-panel-head"><h2 id="dash-unread-title">未读会话</h2><button type="button" class="dash-link" data-action="dashboardUnread">查看全部${icon('ChevronRight')}</button></header>
      ${rows?`<ul class="dash-rows">${rows}</ul>`:dashboardEmpty('MessageSquareCheck','当前没有未读会话')}
    </section>`;
  }

  function dashboardSources(customers) {
    const counts = new Map();
    for (const c of customers) {
      const key = c.source?.trim() || '未记录来源';
      counts.set(key,(counts.get(key)||0)+1);
    }
    const ranking = [...counts.entries()].sort((a,b)=>b[1]-a[1]);
    const visible = ranking.slice(0,4);
    if (ranking.length>4) visible.push(['其余来源',ranking.slice(4).reduce((sum,[,n])=>sum+n,0)]);
    const rows = visible.map(([label,count])=>`<li class="dash-source-row">
      <div><span>${esc(label)}</span><strong>${dashboardNumberFormat.format(count)}<small> 位</small></strong></div>
      <span class="dash-source-bar" aria-hidden="true"><span style="width:${count/customers.length*100}%"></span></span>
    </li>`).join('');
    return `<section class="dash-panel" aria-labelledby="dash-sources-title">
      <header class="dash-panel-head"><h2 id="dash-sources-title">客户来源</h2><button type="button" class="dash-link" data-action="dashboardCustomers">客户列表${icon('ChevronRight')}</button></header>
      ${rows?`<ul class="dash-sources">${rows}</ul>`:dashboardEmpty('UsersRound','新增客户后会显示来源分布')}
    </section>`;
  }

  function renderDashboard() {
    const customers = myCustomers().filter(c => !openwaIsGroup(c)), accounts = myAccounts(), now = new Date();
    const customerIndex = new Map(customers.map(c=>[c.id,c]));
    const unread = customers.filter(c=>c.unread>0);
    const tasks = pendingTasks().filter(t=>customerIndex.has(t.customer)).map(task=>({
      task, customer:customerIndex.get(task.customer),
      period:beforeToday(task.due)?'overdue':sameDay(task.due,now)?'today':'later',
    })).sort((a,b)=>(Number.isFinite(lcTaskStartMs(a.task.due))?lcTaskStartMs(a.task.due):Infinity)-(Number.isFinite(lcTaskStartMs(b.task.due))?lcTaskStartMs(b.task.due):Infinity));
    const overdue = tasks.filter(item=>item.period==='overdue').length;
    const today = tasks.filter(item=>item.period==='today').length;
    const online = accounts.filter(a=>a.state==='online').length;
    const dropped = accounts.filter(a=>a.state==='reconnect').length;
    const waiting = accounts.filter(a=>a.state==='pending').length;
    const unreadMessages = unread.reduce((sum,c)=>sum+Number(c.unread),0);
    const count = value => dashboardNumberFormat.format(value);
    const srcCounts = new Map();
    for (const c of customers) if (c.source && c.source !== '未知来源') srcCounts.set(c.source, (srcCounts.get(c.source) || 0) + 1);
    const topSrc = [...srcCounts.entries()].sort((a, b) => b[1] - a[1])[0];
    const customerSub = topSrc ? `${count(topSrc[1])} 位来自 ${topSrc[0]}` : '可在客户档案补充客户来源';

    return `<section class="fid-page dash" aria-labelledby="dashboard-title">
      <div class="dash-content">
        <header class="dash-header">
          <div><h1 id="dashboard-title">工作台概览</h1><p>${esc(window.WA_TZ ? `${window.WA_TZ.fullDate(now)} · ${window.WA_TZ.label()}（${window.WA_TZ.abbr(now)}）` : dashboardDateFormat.format(now))}<span class="dash-meta-dot">·</span>${manager()?'团队工作范围':'我的工作范围'}</p></div>
          <div class="dash-header-actions">${fidButton('新增客户','addCustomer','UserRoundPlus','dash-secondary')}
            <a ${dashboardTabLink('chat')} class="fid-btn dash-primary">${icon('MessagesSquare')}在线聊天${icon('ChevronRight')}</a>
          </div>
        </header>
        <div class="dash-metrics" aria-label="工作概况">
          ${dashboardMetric({label:'未读会话',glyph:'MessageSquare',value:count(unread.length),detail:unreadMessages?`${count(unreadMessages)} 条未读消息`:'没有未读消息',tone:'is-unread',action:'dashboardUnread'})}
          ${dashboardMetric({label:'待跟进',glyph:'ClipboardList',value:count(tasks.length),detail:`${count(overdue)} 项逾期 · ${count(today)} 项今天`,tone:overdue?'has-overdue':'',action:'dashboardTasks'})}
          ${dashboardMetric({label:'在线号码',glyph:'Smartphone',value:`${count(online)} <span>/ ${count(accounts.length)}</span>`,detail:dropped||waiting?[dropped?`${count(dropped)} 个掉线`:'',waiting?`${count(waiting)} 个待绑定`:''].filter(Boolean).join(' · '):accounts.length?'全部号码在线':'还没有绑定号码',tone:dropped?'has-overdue':'',tab:'numbers'})}
          ${dashboardMetric({label:'客户总数',glyph:'UsersRound',value:count(customers.length),detail:customerSub,action:'dashboardCustomers'})}
        </div>
        <div class="dash-grid">
          ${dashboardFollowups(tasks)}
          ${dashboardAccounts(accounts)}
          ${dashboardUnread(unread)}
          ${dashboardSources(customers)}
        </div>
      </div>
    </section>`;
  }

  function dashboardChatList(filter) {
    Object.assign(ui,{account:'all',query:'',conversationFilter:filter,mobileChat:false});
    fid.waTab='chat';
    fid.chatOpen=false;
  }

  document.addEventListener('click',event=>{
    const link=event.target.closest('a[data-dashboard-tab]');
    if (!link||event.defaultPrevented||event.altKey||event.ctrlKey||event.metaKey||event.shiftKey) return;
    if (link.dataset.dashboardTab==='chat') dashboardChatList('all');
  }, true);

  Object.assign(fidActions, {
    dashboardFollowFilter:id=>{
      if (!Object.hasOwn(dashboardFollowFilters,id)) return;
      dashboardFollowFilter=id;
      render();
    },
    dashboardTasks:()=>{
      ui.taskFilter='pending';
      fidActions.fidTasks();
      $('#view').focus({preventScroll:true});
    },
    dashboardUnread:()=>{
      dashboardChatList('unread');
      navigate('inbox');
      $('#view').focus({preventScroll:true});
    },
    dashboardCustomers:()=>{
      fidResetCustomerFilters();
      ui.customerNavOpen=true;
      navigate('customers');
      $('#view').focus({preventScroll:true});
    },
  });

  // ============================================================================
  // WhatsApp SCRM Customer Engagement Loop (v0.8)
  // Every customer being followed up must have a next follow-up. A customer leaves
  // the loop only when follow-up is explicitly ended, and resurfaces when they write
  // again. User-defined tags are the only classification.
  // Lifecycle stages, pipelines and quotes/orders were removed in v0.8 (deferred).
  // The file name and the `lc` prefix are kept from the lifecycle build on purpose.
  // ============================================================================

  const lcIsClosed = c => c?.engagement === 'closed';

  // Saved data from the stage-based builds (v0.6 / v0.7): a customer archived as lost becomes "已结束跟进".
  // This is the only place allowed to read the legacy stage fields.
  function lcMigrateEngagement(c) {
    if (c.engagement === 'open' || c.engagement === 'closed') return;
    const legacyStage = (data.pipelines || []).flatMap(p => p.stages || []).find(s => s.id === c.stage);
    const wasLost = legacyStage?.category === 'lost' || c.stage === '流失归档';
    c.engagement = wasLost ? 'closed' : 'open';
    if (wasLost) {
      c.closedReason ||= [c.lostReason, c.lostDetail].filter(Boolean).join(' · ') || '未记录原因';
      c.closedAt ||= c.stageEnteredAt || c.updatedAt || null;
    }
  }

  const LC_INTENT_LEVELS = ['高意向', '中意向', '了解中'];

  // Customer tier (set by hand; S is the highest). '' means not rated yet.
  const LC_TIERS = ['S', 'A', 'B', 'C', 'D'];
  const LC_TIER_TONES = { S: 'purple', A: 'blue', B: 'jade', C: 'gold', D: 'slate' };
  // Customer status (set by hand; one value). '' means not marked yet.
  const LC_CUSTOMER_STATUSES = [['converted', '已成交', 'ok'], ['abandoned', '弃单', 'warn'], ['organic', '自然线索', 'info']];
  const lcCrmGrade = c => {
    if (!c || c.isGroup || /@(g\.us|broadcast)$/i.test(String(c.waChat || ''))) return null;
    return typeof window.WA_CRM_V2?.getGradeByIdentity === 'function' ? window.WA_CRM_V2.getGradeByIdentity(c) : null;
  };
  const lcTier = c => {
    const g = lcCrmGrade(c);
    const raw = String(g?.tier ?? c?.tier ?? '').trim().toUpperCase();
    return LC_TIERS.includes(raw) ? raw : 'D';
  };
  const lcCustomerStatus = c => {
    const g = lcCrmGrade(c);
    const raw = g !== null ? g.customerStatus : c?.customerStatus;
    return LC_CUSTOMER_STATUSES.some(([id]) => id === raw) ? raw : '';
  };
  const lcCustomerStatusLabel = c => LC_CUSTOMER_STATUSES.find(([id]) => id === lcCustomerStatus(c))?.[1] || '未标记';
  const pwaRankHtml = (t, sz = 'xs') => {
    const k = String(t || '').trim().toUpperCase() || 'D';
    if (!LC_TIERS.includes(k)) return '';
    if (typeof window.WA_RANK_BADGE === 'function') return window.WA_RANK_BADGE(k, sz);
    return `<span class="pwa-rank is-${k} is-${sz} is-fallback" aria-label="客户等级 ${k} 级">${k}</span>`;
  };
  const lcTierBadge = c => {
    const t = lcTier(c);
    return `<span class="lc-stage-badge lc-tier is-pwa-wrap ${LC_TIER_TONES[t]}" title="客户等级：${t} 级">${pwaRankHtml(t, 'xs')}</span>`;
  };
  const lcCustomerStatusPill = c => `<span class="lc-pill ${LC_CUSTOMER_STATUSES.find(([id]) => id === lcCustomerStatus(c))?.[2] || 'neutral'}">${esc(lcCustomerStatusLabel(c))}</span>`;
  const lcCanEditCoreState = () => {
    const r = window.WA_SITE?.user?.role;
    return !r || r === 'admin' || r === 'supervisor';
  };
  // Two drop-downs showing authoritative team-shared tier & lifecycle status (locked read-only for agents; editable by supervisor/admin).
  function lcGradeControls(c) {
    const editable = lcCanEditCoreState();
    const lockAttr = editable ? '' : ' disabled';
    const lockCls = editable ? '' : ' is-locked';
    const tipAttr = editable
      ? ''
      : ' data-crm2-tip-host data-crm2-tip="团队共享真源状态（只读）" data-crm2-tip-sub="随独立站与订单事件流自动更新，仅主管可手动调整"';
    return `<label class="lc-inline-select${lockCls}"${tipAttr}><span>等级</span><select class="fid-select" data-lc-tier="${esc(c.id)}" aria-label="客户等级"${lockAttr}>${LC_TIERS.map(t => option(t, t + ' 级', lcTier(c))).join('')}</select></label>
      <label class="lc-inline-select${lockCls}"${tipAttr}><span>客户状态</span><select class="fid-select" data-lc-status="${esc(c.id)}" aria-label="客户状态"${lockAttr}>${option('', '未标记', lcCustomerStatus(c))}${LC_CUSTOMER_STATUSES.map(([id, label]) => option(id, label, lcCustomerStatus(c))).join('')}</select></label>`;
  }

  const LC_SOURCES = ['未知来源', '独立站', 'Facebook 广告', 'Instagram 广告', '广告投流', '网站询盘', '老客转介绍', '社媒自然流', '展会或其他'];
  const LC_CLOSE_REASONS = [
    ['已成交下单', 'converted', '已成交', true],
    ['预算不符', 'abandoned', '弃单', false],
    ['暂无采购计划', '', '', false],
    ['多次未回冷处理', '', '', false],
    ['无效或同行号码', 'abandoned', '弃单', false],
  ];
  const lcSourceOptions = current => {
    const cur = String(current || '未知来源').trim() || '未知来源';
    const list = LC_SOURCES.includes(cur) ? LC_SOURCES : [cur, ...LC_SOURCES];
    return list.map(s => option(s, s, cur)).join('');
  };
  function lcCloseChipsHTML(prefix = '') {
    const chips = LC_CLOSE_REASONS.map(([reason, status, label, checked]) =>
      `<button type="button" class="lc-reason-chip" data-lc-close-reason="${esc(reason)}" data-lc-close-status="${esc(status)}" data-lc-close-check="${checked ? '1' : '0'}">${esc(reason)}${label ? `<small>${esc(label)}</small>` : ''}</button>`
    ).join('');
    return `<div class="lc-reason-chips" role="group" aria-label="快捷结束原因">${chips}</div>
      <label class="lc-close-status-link"><input type="checkbox" id="${prefix}lc-close-sync-status" name="syncStatus" value="1"><span>同步将客户状态更新为</span><select class="fid-select" id="${prefix}lc-close-status-val" name="closeCustomerStatus" aria-label="联动客户状态">${LC_CUSTOMER_STATUSES.map(([id, label]) => option(id, label, 'converted')).join('')}</select></label>`;
  }

  const lcState = {
    followTab: 'todo',
    followTags: [],
    followFocus: null,
    customerHealthFilter: 'all',
    customerTier: 'all',
    customerStatus: 'all',
    dossierTab: 'overview',
    timelineFilter: 'all',
    orderOpen: [],
    wakeDismissed: false,
  };

  function lcSeed() {
    // Once, for the persona that the page used to fill in by itself (plan 079): a customer whose persona was never
    // saved by a person (no history line 更新客户需求画像) gets it empty again, without an intent level and without
    // the attribution the page made up. data.personaManual notes that it was done.
    if (!data.personaManual) {
      for (const c of data.customers) {
        if ((data.activities[c.id] || []).some(a => a.category === 'profile' && String(a.text || '').startsWith('更新客户需求画像'))) continue;
        c.qualification = { demand: '', volume: '', deliveryRegion: '', objection: '', commWindow: '' };
        delete c.intentLevel;
        delete c.attribution;
      }
      data.personaManual = 1;
    }
    // Ensure every customer has an engagement state and safe defaults. The persona holds only what a person entered
    // with 保存画像 (plan 079): its fields start empty and the intent level unselected.
    for (const c of data.customers) {
      lcMigrateEngagement(c);
      c.reactivatedCount ??= 0;
      c.qualification = { demand: '', volume: '', deliveryRegion: '', objection: '', commWindow: '', ...(c.qualification || {}) };
      const pending = data.tasks.filter(t => t.customer === c.id && !t.done).sort((a, b) => lcTaskSortMs(a.due) - lcTaskSortMs(b.due));
      c.followup = pending[0]?.due || null;
    }
  }

  lcSeed();
  const lcOrigResetExtras = fidResetExtras;
  fidResetExtras = function() {
    lcOrigResetExtras();
    Object.assign(lcState, { followTab: 'todo', followTags: [], followFocus: null, customerHealthFilter: 'all', customerTier: 'all', customerStatus: 'all', orderOpen: [] });
    lcSeed();
  };

  // Keep the engagement views in the workspace tabs; the base customer list's stage filter is no longer offered
  ui.openTabs = [...new Set(['dashboard', 'inbox', 'customers', 'followups', ...ui.openTabs.filter(id => Object.hasOwn(views, id))])];
  ui.customerStage = 'all';

  // ============================================================================
  // Engagement health signals
  // ============================================================================
  const lcTaskSortMs = due => { const ms = lcTaskStartMs(due); return Number.isFinite(ms) ? ms : Infinity; };
  const lcNextTask = cid => data.tasks.filter(t => t.customer === cid && !t.done).sort((a, b) => lcTaskSortMs(a.due) - lcTaskSortMs(b.due))[0] || null;
  const lcLastRealMsg = list => {
    if (!Array.isArray(list)) return null;
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m && m.type !== 'handoff' && m.side !== 'sys') return m;
    }
    return null;
  };
  const lcScheduledNow = c => Math.max(Date.now(), Number(lcLastRealMsg(data.messages[c?.id])?.at || c?.lastAt || 0));

  // A closed customer who wrote back stays in "复联待处理" even after reading or clearing unread,
  // until the agent replies, reopens follow-up, or explicitly marks "无需回复".
  function lcIsRecontact(c) {
    if (!c || openwaIsGroup(c) || !lcIsClosed(c)) return false;
    if (c.unread > 0) return true;
    const closedMs = c.closedAt ? Date.parse(c.closedAt) : NaN;
    if (!Number.isFinite(closedMs)) return false;
    const list = data.messages[c.id];
    const last = lcLastRealMsg(list);
    if (!last || last.side !== 'in') return false;
    const lastMs = Number(last.at || c.lastAt || 0);
    if (lastMs <= closedMs) return false;
    const ackMs = Number(c.recontactAckAt || c.ackAt || 0);
    return ackMs < lastMs;
  }

  // A customer has a follow-up status only where a person made one: an unfinished to-do (`planned`), or a
  // follow-up that was ended by hand (`closed`). Without either, `primary` is null and the page shows nothing
  // about follow-ups for the customer.
  function lcHealth(c) {
    if (openwaIsGroup(c)) return { primary: null, nextTask: null, closed: false, planned: false, awaitingReply: false, recontact: false, overdue: false };
    const closed = lcIsClosed(c);
    const nextTask = lcNextTask(c.id);
    const planned = !closed && Boolean(nextTask);
    const awaitingReply = planned && c.unread > 0;
    const recontact = lcIsRecontact(c);
    const overdue = planned && beforeToday(nextTask.due);

    let primary = planned ? { key: 'healthy', label: '跟进正常', tone: 'ok', icon: 'BadgeCheck' } : null;
    if (recontact) primary = { key: 'recontact', label: '复联待处理', tone: 'hot', icon: 'Flame' };
    else if (overdue) primary = { key: 'overdue', label: '跟进已逾期', tone: 'hot', icon: 'ClockAlert' };
    else if (awaitingReply) primary = { key: 'reply', label: '客户待回复', tone: 'warn', icon: 'Zap' };
    else if (closed) primary = { key: 'closed', label: '已结束跟进', tone: 'neutral', icon: 'Archive' };

    return { primary, nextTask, closed, planned, awaitingReply, recontact, overdue };
  }

  // Does the customer carry this status: 'reply', 'overdue' or 'recontact'. The dashboard counts by it.
  function lcMatchesSignal(c, signal) {
    const h = lcHealth(c);
    if (signal === 'reply') return h.awaitingReply;
    if (signal === 'overdue') return h.overdue;
    return signal === 'recontact' && h.recontact;
  }
  const lcHasFollowTags = c => lcState.followTags.every(id => c.tags.includes(id));

  function lcLog(customerId, category, text, extra = {}) {
    const entry = {
      id: nextId('act'),
      category,
      text,
      by: me()?.name || '林予',
      time: '刚刚',
      createdAt: new Date().toISOString(),
      ...extra,
    };
    (data.activities[customerId] ??= []).unshift(entry);
    const c = customer(customerId);
    if (c) c.updatedAt = entry.createdAt;
  }

  function lcCreateTask({ customerId, title, dueIso, priority = 'normal', scheduledAt }) {
    const c = customer(customerId);
    if (!c || !title) return null;
    const due = dueIso || new Date(Date.now() + 86400000).toISOString();
    const clampedScheduledAt = Math.max(Number(scheduledAt) || 0, lcScheduledNow(c));
    const t = {
      id: nextId('t'),
      customer: c.id,
      owner: c.owner || ui.persona,
      title,
      due,
      priority,
      done: false,
      scheduledAt: clampedScheduledAt,
    };
    data.tasks.push(t);
    const next = lcNextTask(c.id);
    c.followup = next?.due || due;
    return t;
  }

  // End follow-up: the customer leaves the loop and pending to-dos are settled.
  // A later inbound message raises the "复联待处理" signal.
  function lcCloseEngagement(c, reason) {
    c.engagement = 'closed';
    c.closedReason = reason;
    c.closedAt = new Date(lcScheduledNow(c)).toISOString();
    delete c.recontactAckAt;
    for (const t of data.tasks) {
      if (t.customer === c.id && !t.done) {
        t.done = true;
        t.outcome = '随结束跟进自动结清';
        t.completedAt = c.closedAt;
      }
    }
    c.followup = null;
    c.unread = 0; // messages already seen when ending; anything unread afterwards is a real re-contact
    lcLog(c.id, 'followup', `结束跟进 · ${reason}`);
  }

  // Resume follow-up for a customer whose follow-up had ended; all history is kept.
  function lcReopenEngagement(c) {
    if (!lcIsClosed(c)) return;
    c.engagement = 'open';
    c.reactivatedCount = (c.reactivatedCount || 0) + 1;
    c.unread = 0;
    delete c.recontactAckAt;
    lcLog(c.id, 'followup', `重新跟进（第 ${c.reactivatedCount} 次）· 此前结束原因：${c.closedReason || '未记录'}`);
  }

  // Apply the tag checkboxes embedded in a follow-up dialog. Tags the current agent cannot see stay untouched.
  function lcApplyFormTags(c, f) {
    if (f.get('tagsTouched') !== '1') return;
    const allowed = new Set(myTags().map(t => t.id));
    const chosen = f.getAll('tags').map(String).filter(id => allowed.has(id));
    const next = [...new Set([...c.tags.filter(id => !allowed.has(id)), ...chosen])];
    if (next.length === c.tags.length && next.every(id => c.tags.includes(id))) return;
    c.tags = next;
    lcLog(c.id, 'profile', '同步更新客户标签');
  }

  // Collapsed tag picker for follow-up dialogs; '' when the agent has no tags yet.
  function lcTagDetails(c) {
    const choices = fidTagChoices(c.tags);
    return choices
      ? `<details class="lc-tag-details"><summary>同步更新客户标签（当前 ${c.tags.length} 个）</summary><input type="hidden" name="tagsTouched" value="1"><div class="fid-tag-picker">${choices}</div></details>`
      : '';
  }

  // ============================================================================
  // Navigation & Sidebar Integration
  // ============================================================================
  const lcCustomerMenu = ['customers', 'followups', 'tags', 'tag-stats'];
  const lcChannelMenu = ['inbox', 'emails', 'chat-records', 'numbers'];
  viewIcon = id => ({
    dashboard: 'LayoutDashboard',
    inbox: 'MessageCircle',
    emails: 'Mail',
    numbers: 'Smartphone',
    customers: 'ContactRound',
    followups: 'ClipboardList',
    'chat-records': 'MessagesSquare',
    tags: 'Tags',
    'tag-stats': 'ChartColumn',
    materials: 'Images',
    team: 'Network',
    members: 'UsersRound',
    ai: 'Sparkles',
  }[id] || 'FileText');

  menuHTML = function(mobile = false) {
    // The follow-up centre holds what people entered by hand; its menu badge counts overdue, due-today and recontact.
    const late = myTasks().filter(t => !t.done && beforeToday(t.due)).length;
    const dueToday = myTasks().filter(t => !t.done && !beforeToday(t.due) && sameDay(t.due)).length;
    const recontact = myCustomers().filter(lcIsRecontact).length;
    const followCount = late + dueToday + recontact;
    const waUnread = myCustomers().filter(c => {
      if (c.archived) return false;
      const isGrp = typeof openwaIsGroup === 'function' ? openwaIsGroup(c) : Boolean(c.isGroup || /@g\.us$/i.test(String(c.waChat || '')));
      return !isGrp && (Number(c.unread) || 0) > 0;
    }).length;
    const renderItem = (id, label) => {
      const emailAwait = id === 'emails' && !mobile ? Number(window.WA_CRM_V2?.state?.emailCounts?.awaiting || 0) : 0;
      const badge = id === 'followups' && followCount && !mobile
        ? `<span class="nav-count" title="今日到期 ${dueToday} · 已逾期 ${late} · 复联待处理 ${recontact}">${followCount}</span>`
        : id === 'inbox' && !mobile
          ? `<span class="nav-count is-wa" data-wa-inbox-badge${waUnread ? '' : ' hidden'} title="未读 WhatsApp 会话">${waUnread > 99 ? '99+' : (waUnread || '')}</span>`
          : id === 'emails' && !mobile
            ? `<span class="nav-count is-email" data-crm2-email-badge${emailAwait ? '' : ' hidden'} title="待回复客户邮件">${emailAwait > 99 ? '99+' : (emailAwait || '')}</span>`
            : '';
      return `<a class="nav-item ${ui.view === id ? 'active' : ''}" href="/${id}" data-nav="${id}" aria-label="${esc(label)}" title="${esc(label)}" ${ui.view === id ? 'aria-current="page"' : ''}>${icon(viewIcon(id))}<span class="nav-label">${esc(label)}</span>${badge}</a>`;
    };
    const navGroup = (title, glyph, action, opened, ids) =>
      `<button class="nav-group-button ${ids.includes(ui.view) ? 'group-active' : ''}" data-action="${action}" aria-expanded="${opened}">${icon(glyph)}<span class="nav-label">${title}</span>${icon(opened ? 'ChevronUp' : 'ChevronDown')}</button><div class="submenu" ${opened ? '' : 'hidden'}>${ids.map(id => renderItem(id, views[id])).join('')}</div>`;
    return (
      renderItem('dashboard', views.dashboard) +
      '<div class="nav-caption">客户中心</div>' +
      lcCustomerMenu.map(id => renderItem(id, views[id])).join('') +
      '<div class="nav-caption">客户建联</div>' +
      renderItem('inbox', views.inbox) +
      renderItem('emails', views.emails) +
      renderItem('chat-records', views['chat-records']) +
      renderItem('numbers', views.numbers) +
      (operationsMenu.length ? navGroup('运营管理', 'Images', 'fidNavOperations', fid.operationsOpen, operationsMenu) : '') +
      (manager() ? '<div class="nav-caption">账户与组织</div>' + navGroup('组织管理', 'Network', 'fidNavOrg', fid.orgOpen, ['team', 'members']) : '') +
      '<div class="nav-caption">销售工具</div>' +
      renderItem('prices', views.prices) +
      renderItem('materials', views.materials)
    );
  };

  function renderEmailInboxHost() {
    setTimeout(() => { try { window.WA_CRM_V2?.mountEmails?.(); } catch {} }, 0);
    return '<section class="fid-page crm2-em-host-page"><div class="crm2-em-page-wrap" data-crm2-main-emails><div class="crm2-em-loading">正在加载邮件管理…</div></div></section>';
  }

  // ============================================================================
  // Customer 360° dossier drawer
  // ============================================================================
  // Order tracking (the 订单追踪 tab). Orders are typed in by hand — no shop or courier system is
  // connected — and live on the customer as c.orders: { id, number, placedAt, shipping }.
  // The top-level orders list that saved data of the removed deals centre may still hold has another
  // shape and is never read or written here.
  // Shipping status: [id, label, pill tone, icon].
  const LC_SHIPPING = [['pending', '待发货', 'warn', 'Clock3'], ['shipped', '已发货', 'info', 'Send'], ['delivered', '已签收', 'ok', 'CircleCheck'], ['problem', '异常（退回/丢件）', 'hot', 'TriangleAlert']];
  const lcShipping = id => LC_SHIPPING.find(s => s[0] === id) || LC_SHIPPING[0];
  // Shipping moves along one path, pending → shipped → delivered, or leaves it for `problem` at any
  // point before delivery. A delivered order and an order marked `problem` have no further step.
  const LC_SHIPPING_NEXT = { pending: 'shipped', shipped: 'delivered' };
  // The forward path as a list: the three segments of the progress bar in the head of an order block.
  const LC_SHIPPING_PATH = ['pending', 'shipped', 'delivered'];
  // The customer's orders, newest first (a copy; write through c.orders).
  const lcOrders = c => (Array.isArray(c?.orders) ? c.orders : []).slice().sort((a, b) => new Date(b.placedAt) - new Date(a.placedAt));
  // The shipping entries of an order, oldest first: { shipping, at }. An order saved before the history
  // existed gets the steps its status implies, with no time for the steps that were never recorded.
  function lcOrderHistory(o) {
    if (Array.isArray(o.history)) return o.history;
    const implied = { shipped: ['shipped'], delivered: ['shipped', 'delivered'], problem: ['problem'] }[lcShipping(o.shipping)[0]] || [];
    return [{ shipping: 'pending', at: o.placedAt }, ...implied.map(shipping => ({ shipping, at: null }))];
  }

  profileHTML = function(c) {
    const a = account(c.account);
    const m = member(c.owner);
    const h = lcHealth(c);
    const tab = ['overview', 'timeline', 'orders', 'notes'].includes(lcState.dossierTab) ? lcState.dossierTab : 'overview';
    const dirtyNote = Object.hasOwn(ui.noteDrafts, c.id);

    let tabBody = '';
    // Content pinned below the scrolling body; only the 订单追踪 tab uses it (the order form).
    let tabFoot = '';
    if (tab === 'overview') {
      const nextCard = h.nextTask
        ? `<div class="lc-card-block ${h.overdue ? 'hot-block' : ''}">
             <div class="lc-block-head">
               <h3>${icon(h.overdue ? 'ClockAlert' : 'CalendarClock')}当前待办跟进 ${h.overdue ? '<span class="lc-pill hot">已逾期</span>' : ''}</h3>
               <div class="lc-deal-actions">
                 ${fidButton('完成并闭环', 'taskDone', 'CheckCircle2', 'slim blue', fidActionID(h.nextTask.id))}
                 ${fidButton('新增待办', 'followup', 'Plus', 'slim', fidActionID(c.id))}
                 ${fidButton('结束跟进', 'lcCloseOpen', 'Archive', 'slim', fidActionID(c.id))}
               </div>
             </div>
             <p style="font-size:13px;font-weight:650">${esc(h.nextTask.title)}</p>
             <small style="color:var(--color-text-muted)">计划时间：${esc(dateLabel(h.nextTask.due))}</small>
           </div>`
        : h.closed
          ? `<div class="lc-card-block">
               <div class="lc-block-head">
                 <h3>${icon('Archive')}已结束跟进</h3>
                 ${fidButton('重新跟进', 'followup', 'RotateCcw', 'slim blue', fidActionID(c.id))}
               </div>
               <p style="font-size:12px;color:var(--fid-ink)">结束原因：${esc(c.closedReason || '未记录')}${c.closedAt ? `（${esc(fidDate(c.closedAt).slice(0, 10))}）` : ''}。客户再次来信时会提示「复联待处理」。</p>
             </div>`
          : '';

      const duplicateNotice = (c.contactRefs?.length || 0) > 1
        ? `<button type="button" class="duplicate-note" style="margin-top:10px;width:100%" data-action="duplicate" ${fidActionID(c.id)}>${icon('Copy')}跨号撞单提示：该号码在 ${c.contactRefs.length} 个业务 WhatsApp 号下有接触记录${icon('ChevronRight')}</button>`
        : '';

      tabBody = `
        ${nextCard}
        <form id="lc-qual-form" class="lc-card-block">
          <input type="hidden" name="customerId" value="${esc(c.id)}">
          <div class="lc-block-head">
            <h3>${icon('Compass')}结构化客户需求画像（Qualification）</h3>
            <button type="submit" class="fid-btn slim blue">${icon('Check')}保存画像</button>
          </div>
          <div class="lc-qual-grid">
            <label class="lc-field"><span>意向等级</span><select class="fid-select" name="intentLevel">${option('', '请选择', c.intentLevel || '')}${LC_INTENT_LEVELS.map(x => option(x, x, c.intentLevel)).join('')}</select></label>
            <label class="lc-field"><span>预计规模 / 预算区间</span><input class="fid-input" name="volume" value="${esc(c.qualification?.volume || '')}" placeholder="如 $1,500 - $2,500 / 批"></label>
            <label class="lc-field full"><span>核心咨询需求与关注点</span><input class="fid-input" name="demand" value="${esc(c.qualification?.demand || '')}" placeholder="客户主要询问的品类方向、规格或合作诉求"></label>
            <label class="lc-field"><span>收件地区与时效要求</span><input class="fid-input" name="deliveryRegion" value="${esc(c.qualification?.deliveryRegion || '')}" placeholder="如 US · TX Austin"></label>
            <label class="lc-field"><span>沟通时段与偏好</span><input class="fid-input" name="commWindow" value="${esc(c.qualification?.commWindow || '')}" placeholder="如 英语文字 · 美中上午"></label>
            <label class="lc-field full"><span>当前异议 / 推进卡点</span><input class="fid-input" name="objection" value="${esc(c.qualification?.objection || '')}" placeholder="如 对比运费、等待合伙人拍板、关注清关"></label>
          </div>
        </form>
        <div class="lc-card-block">
          <div class="lc-block-head">
            <h3>${icon('Tags')}客户标签与进线归因</h3>
            ${fidButton('设置标签', 'assignTags', 'Plus', 'slim', fidActionID(c.id))}
          </div>
          <div class="tag-row" style="margin-bottom:12px">${tagsHTML(c, 99, true) || '<span class="muted">暂未打标（可在标签管理自定义分组标签）</span>'}</div>
          <div class="info-row"><span>进线渠道</span><span><select class="fid-select lc-source-select" data-lc-source="${esc(c.id)}" aria-label="客户来源">${lcSourceOptions(c.source)}</select>${c.campaign ? ' · ' + esc(c.campaign) : ''}</span></div>
          ${c.email ? `<div class="info-row"><span>客户邮箱</span><span>${esc(c.email)}</span></div>` : ''}
          <div class="info-row"><span>广告素材 / 证据</span><span>${esc(c.ad || '—')}</span></div>
          <div class="info-row"><span>负责聊手 / 接待号</span><span>${esc(m?.name || '未分配')} · ${esc(a?.name || '—')}</span></div>
          ${duplicateNotice}
        </div>`;
    } else if (tab === 'timeline') {
      const raw = data.activities[c.id] || [];
      const catLabels = { all: '全部轨迹', followup: '跟进动作', inbound: '客户来信', order: '订单记录', profile: '资料与标签' };
      const filtered = raw.filter(item => {
        if (lcState.timelineFilter === 'all') return true;
        const cat = item.category || (item.text.includes('跟进') ? 'followup' : 'profile');
        return cat === lcState.timelineFilter;
      });
      tabBody = `
        <div class="lc-radar-chips">
          ${Object.entries(catLabels).map(([k, label]) =>
            `<button type="button" class="lc-radar-chip" data-action="lcTimelineFilter" ${fidActionID(k)} data-customer="${esc(c.id)}" aria-pressed="${lcState.timelineFilter === k}">${label}</button>`
          ).join('')}
        </div>
        <div class="lc-timeline">
          ${filtered.length
            ? filtered.map(item => {
                const cat = item.category || 'profile';
                return `<div class="lc-timeline-item cat-${esc(cat)}">
                  <div class="lc-timeline-top"><strong>${esc(item.by)}</strong><span>${esc(item.createdAt ? fidDate(item.createdAt) : (item.time || '—'))}</span></div>
                  <div class="lc-timeline-text">${esc(item.text)}</div>
                </div>`;
              }).join('')
            : '<p class="muted" style="padding:18px 0;text-align:center">该分类下暂无操作轨迹</p>'}
        </div>`;
    } else if (tab === 'orders') {
      const orders = lcOrders(c);
      // One block per order number. Inside it, one entry per shipping step the order has reached,
      // oldest first; the first entry carries the time the order was placed.
      const orderSections = orders.map(o => {
        const isAbandoned = o.kind === 'abandoned' || o.storeEvent === 'abandoned_checkout';
        const [status, statusLabel, statusTone] = lcShipping(o.shipping);
        const next = !isAbandoned && LC_SHIPPING_NEXT[status] ? lcShipping(LC_SHIPPING_NEXT[status]) : null;
        const stepAttrs = `${fidActionID(o.id)} data-customer="${esc(c.id)}"`;
        const history = lcOrderHistory(o);
        // Collapsed by default; lcState.orderOpen lists the blocks the viewer has opened.
        const open = lcState.orderOpen.includes(o.id);
        // Progress bar: one segment per step of the forward path, filled up to the furthest step the order
        // has reached (an order in exception keeps what it had reached), in the colour of the current status.
        const reached = Math.max(0, ...history.map(entry => LC_SHIPPING_PATH.indexOf(lcShipping(entry.shipping)[0]))) + 1;
        const payMap = {
          unpaid: ['弃单未付', 'warn'],
          pending: ['待付款', 'info'],
          paid: ['已付款', 'ok'],
          refunded: ['已退款', 'hot'],
          cancelled: ['已取消', 'hot'],
        };
        const payMeta = isAbandoned ? payMap.unpaid : (o.paymentStatus ? payMap[o.paymentStatus] : null);
        const progress = isAbandoned
          ? `<span class="lc-pill warn">弃单未付</span>`
          : `<span class="lc-order-progress ${statusTone}" role="img" title="${esc(statusLabel)}" aria-label="物流状态：${esc(statusLabel)}">${LC_SHIPPING_PATH.map((step, i) => `<i${i < reached ? ' class="on"' : ''}></i>`).join('')}</span>`;
        const amtBadge = o.amount ? `<span class="lc-store-amt">${esc(o.currency || 'USD')} ${esc(o.amount)}</span>` : '';
        const payBadge = !isAbandoned && payMeta ? `<span class="lc-pill ${payMeta[1]}">${esc(payMeta[0])}</span>` : '';
        const itemsList = Array.isArray(o.items) && o.items.length
          ? `<ul class="lc-store-items">${o.items.map(it => `<li><span>${esc(it.name)}${it.variant ? ` <em>(${esc(it.variant)})</em>` : ''}${it.sku ? ` <code>${esc(it.sku)}</code>` : ''}</span><b>×${esc(it.qty || 1)}${it.price ? ` · ${esc(it.price)}` : ''}</b></li>`).join('')}</ul>`
          : '';
        const storeDetail = (o.store || o.amount || itemsList || o.shippingAddress || o.checkoutUrl || o.note)
          ? `<div class="lc-store-meta">
              <div class="lc-store-meta-top">${o.store ? `<span class="lc-store-shop">${esc(o.store)}</span>` : ''}${payBadge}${amtBadge}</div>
              ${itemsList}
              ${o.shippingAddress ? `<div class="lc-store-line"><strong>收货地址：</strong>${esc(o.shippingAddress)}</div>` : ''}
              ${o.email ? `<div class="lc-store-line"><strong>下单邮箱：</strong>${esc(o.email)}</div>` : ''}
              ${o.note ? `<div class="lc-store-line"><strong>客户留言：</strong>${esc(o.note)}</div>` : ''}
              ${o.checkoutUrl ? `<div class="lc-store-line"><button type="button" class="fid-btn slim" data-lc-copy-url="${esc(o.checkoutUrl)}">${icon('Copy')}复制弃单结账链接</button></div>` : ''}
            </div>`
          : '';
        const entries = history.map((entry, i) => {
          const [, label, tone, glyph] = lcShipping(entry.shipping);
          return `<div class="lc-deal-item">
            <span class="lc-pill ${tone}">${icon(glyph)}${esc(label)}</span>
            <span class="muted" style="font-size:12px">${entry.at ? (i ? '' : (isAbandoned ? '弃单时间 ' : '下单时间 ')) + esc(fidDate(entry.at)) : '时间未记录'}</span>
          </div>`;
        }).join('');
        const timeHtml = isAbandoned
          ? `<span class="lc-order-time">弃单时间 ${esc(fidDate(o.placedAt))}</span>`
          : `<span class="lc-order-time">下单时间 ${esc(fidDate(o.placedAt))}</span>`;
        return `<div class="lc-card-block lc-order${open ? ' is-open' : ''}"${isAbandoned ? ' data-store-kind="abandoned"' : ''}>
          <div class="lc-block-head lc-order-head">
            <h3><button type="button" class="lc-order-toggle" data-action="lcOrderToggle" ${stepAttrs} aria-expanded="${open}" title="${open ? '收起物流记录' : '展开物流记录'}">${icon(open ? 'ChevronDown' : 'ChevronRight')}${isAbandoned ? '弃单' : '订单'} ${esc(o.number)}</button>${timeHtml}${progress}</h3>
            <div class="lc-deal-actions">
              ${next ? `<button type="button" class="icon-button lc-step-next" data-action="lcOrderShipping" ${stepAttrs} data-shipping="${next[0]}" title="标记${next[1]}" aria-label="订单 ${esc(o.number)}：标记${next[1]}">${icon(next[3])}</button>` : ''}
              ${next ? `<button type="button" class="icon-button lc-step-problem" data-action="lcOrderShipping" ${stepAttrs} data-shipping="problem" title="标记异常" aria-label="订单 ${esc(o.number)}：标记异常">${icon('TriangleAlert')}</button>` : ''}
              ${!isAbandoned ? `<button type="button" class="icon-button" data-action="lcOrderUndo" ${stepAttrs} title="${history.length > 1 ? '撤销上一步' : '暂无可撤销的步骤'}" aria-label="订单 ${esc(o.number)}：撤销上一步" ${history.length > 1 ? '' : 'disabled'}>${icon('RotateCcw')}</button>` : ''}
              <button type="button" class="icon-button" data-action="lcOrderRemove" ${stepAttrs} title="删除记录" aria-label="删除订单 ${esc(o.number)}">${icon('Trash2')}</button>
            </div>
          </div>
          ${storeDetail}
          ${open && !isAbandoned ? `<div class="lc-deal-list">${entries}</div>` : ''}
        </div>`;
      }).join('');
      tabBody = `
        <div class="lc-card-block">
          <div class="lc-block-head"><h3>${icon('MessageCircle')}首次联系</h3></div>
          <div class="info-row"><span>首次联系时间</span><span><strong>${esc(fidDate(c.createdAt))}</strong></span></div>
          <div class="info-row"><span>进线渠道</span><span><select class="fid-select lc-source-select" data-lc-source="${esc(c.id)}" aria-label="客户来源">${lcSourceOptions(c.source)}</select></span></div>
        </div>
        ${orderSections || `<div class="lc-card-block">
          <div class="lc-block-head"><h3>${icon('ClipboardList')}订单与物流</h3></div>
          <p class="muted" style="font-size:12px">暂无订单。客户下单后，在下方登记订单号与下单时间。</p>
        </div>`}`;
      // The order form is pinned to the bottom of the drawer; the list of orders scrolls above it.
      tabFoot = `
        <form id="lc-order-form" class="lc-card-block">
          <input type="hidden" name="customerId" value="${esc(c.id)}">
          <div class="lc-block-head">
            <h3>${icon('SquarePen')}登记订单</h3>
            <button type="submit" class="fid-btn slim blue">${icon('Plus')}添加订单</button>
          </div>
          <div class="lc-qual-grid">
            <label class="lc-field"><span>订单号</span><input class="fid-input" type="text" data-text-input name="number" required maxlength="40" placeholder="如 ORD-202611-105 / 1Z999AA"></label>
            <label class="lc-field"><span>下单时间（${esc(window.WA_TZ?.shortLabel?.() || '本地')}）</span><input class="fid-input" type="datetime-local" name="placedAt" required value="${inputDate(new Date().toISOString())}"></label>
          </div>
          <div id="form-error" class="form-error" role="alert"></div>
        </form>`;
    } else {
      tabBody = `
        <div class="lc-card-block customer-profile" style="border:1px solid var(--fid-frame)">
          <div class="lc-block-head"><h3>${icon('StickyNote')}客户沟通备忘与交接摘要</h3></div>
          <textarea class="profile-note" style="width:100%;min-height:140px" data-note-customer="${esc(c.id)}" id="customer-note-${esc(c.id)}-drawer" aria-label="客户备注" placeholder="记录客户性格偏好、关键决策人、特殊包装或历史约定…">${esc(dirtyNote ? ui.noteDrafts[c.id] : c.notes)}</textarea>
          <div class="note-save" style="margin-top:10px;display:flex;justify-content:space-between;align-items:center">
            <span role="status" style="font-size:12px;color:var(--color-text-muted)">${dirtyNote ? '有未保存的修改' : '已保存到客户档案'}</span>
            <button type="button" class="fid-btn blue slim" data-action="saveNote" ${fidActionID(c.id)}>保存备注</button>
          </div>
        </div>`;
    }

    return `<aside class="lc-dossier customer-profile in-drawer" aria-label="${esc(c.name)}的客户档案">
      <div class="lc-dossier-head">
        <div class="lc-dossier-topbar">
          <span class="lc-dossier-eyebrow">${icon('Layers')}SCRM 客户档案</span>
          <div class="lc-dossier-actions">
            <button type="button" class="icon-button star-action ${c.star ? 'active' : ''}" data-action="star" ${fidActionID(c.id)} aria-label="${c.star ? '取消星标' : '星标客户'}">${icon('Star')}</button>
            <button type="button" class="icon-button" data-action="close" aria-label="关闭客户档案">${icon('X')}</button>
          </div>
        </div>
        <div class="lc-dossier-identity">
          <div class="lc-dossier-person">
            ${avatar(c, 'large')}
            <div>
              <div class="chat-name-row is-dossier" data-chat-name-row="${esc(c.id)}">
                <h2 class="chat-name-text" data-wa-edit-name="${esc(c.id)}" title="点击修改客户备注名">${esc(c.name)}</h2>
                <button type="button" class="chat-name-edit-btn" data-wa-edit-name="${esc(c.id)}" aria-label="修改客户备注名" title="点击修改客户备注名">${icon('Pencil')}</button>
              </div>
              <div class="lc-dossier-meta">
                <span>${esc(c.phone)}</span>
                <span>·</span>
                <span>${esc(country(c))} ${esc(c.city !== '待补充' ? c.city : '')}（当地 ${esc(localTime(c))}）</span>
                <span>·</span>
                <span>${esc(aiLanguageLabel(c))}</span>
              </div>
            </div>
          </div>
          <div class="lc-dossier-actions">
            ${fidButton(h.closed ? '重新跟进' : '安排跟进', 'followup', 'CalendarPlus', 'tint slim', fidActionID(c.id))}
            ${fidButton('打开会话', 'openConversation', 'MessageCircle', 'blue slim', fidActionID(c.id))}
          </div>
        </div>
        <div class="lc-dossier-grade">${lcGradeControls(c)}</div>
      </div>
      <div class="lc-dossier-kpis">
        ${h.primary ? `<div class="lc-mini-kpi"><span>当前跟进状态</span><strong style="font-size:12px">${esc(h.primary.label)}</strong></div>
        <div class="lc-mini-kpi"><span>下次跟进</span><strong>${h.nextTask ? esc(dateLabel(h.nextTask.due)) : '未安排'}</strong></div>` : ''}
        <div class="lc-mini-kpi"><span>最近互动</span><strong>${esc(openwaLastLabel(c) || '—')}</strong></div>
        ${h.primary ? `<div class="lc-mini-kpi"><span>重新跟进次数</span><strong>${c.reactivatedCount || 0} 次</strong></div>` : ''}
      </div>
      <div class="lc-dossier-tabs" role="tablist" aria-label="客户档案分栏">
        ${[
          ['overview', '画像与跟进', ''],
          ['timeline', '互动轨迹', (data.activities[c.id] || []).length],
          ['orders', '订单追踪', lcOrders(c).length],
          ['notes', '沟通备注', ''],
        ].map(([id, label, count]) =>
          `<button type="button" role="tab" class="lc-dossier-tab ${tab === id ? 'active' : ''}" data-action="lcDossierTab" ${fidActionID(id)} data-customer="${esc(c.id)}" aria-selected="${tab === id}">${esc(label)}${count !== '' ? `<b>${count}</b>` : ''}</button>`
        ).join('')}
      </div>
      <div class="lc-dossier-body">${tabBody}</div>
      ${tabFoot ? `<div class="lc-dossier-foot">${tabFoot}</div>` : ''}
    </aside>`;
  };

  window.WA_OPEN_FOLLOWUP = id => openFollowup(id);
  window.WA_FIND_LOCAL_CUSTOMER = crmCust => {
    if (!crmCust || typeof crmCust !== 'object') return null;
    const pool = myCustomers().filter(x => x && !openwaIsGroup(x));
    const phones = new Set();
    const pushDigits = p => {
      const d = String(p || '').replace(/\D+/g, '');
      if (d.length >= 7) {
        phones.add(d);
        if (d.length >= 10) phones.add(d.slice(-10));
      }
    };
    pushDigits(crmCust.primaryPhone);
    for (const p of crmCust.phones || []) pushDigits(p);
    const emails = new Set();
    if (crmCust.primaryEmail) emails.add(String(crmCust.primaryEmail).trim().toLowerCase());
    for (const e of crmCust.emails || []) if (e) emails.add(String(e).trim().toLowerCase());
    const waChats = new Set();
    if (crmCust.waChat) waChats.add(String(crmCust.waChat).trim());
    for (const w of crmCust.waTouchpoints || []) if (w?.waChatId) waChats.add(String(w.waChatId).trim());
    const cid = String(crmCust.id || '').trim();
    for (const x of pool) {
      if (cid && x._crmId && String(x._crmId) === cid) return x;
      if (x.waChat && waChats.has(String(x.waChat).trim())) return x;
      const xd = String(x.phone || '').replace(/\D+/g, '');
      if (xd.length >= 7 && (phones.has(xd) || (xd.length >= 10 && phones.has(xd.slice(-10))))) return x;
      const wcRaw = String(x.waChat || '');
      if (wcRaw && !wcRaw.endsWith('@lid') && !/^wac_[a-f0-9]{24}$/i.test(wcRaw)) {
        const wc = wcRaw.split('@')[0].replace(/\D+/g, '');
        if (wc.length >= 7 && (phones.has(wc) || (wc.length >= 10 && phones.has(wc.slice(-10))))) return x;
      }
      const xe = String(x.email || '').trim().toLowerCase();
      if (xe && emails.has(xe)) return x;
    }
    return null;
  };
  window.WA_OPEN_CRM_WA_TARGET = target => {
    if (!target || typeof target !== 'object') return false;
    const pool = myCustomers().filter(x => x && !openwaIsGroup(x));
    const cid = String(target.customerId || target.id || '').trim();
    const waChat = String(target.waChat || '').trim();
    let existing = (cid ? pool.find(x => String(x._crmId || '') === cid) : null)
      || (waChat ? pool.find(x => String(x.waChat || '') === waChat) : null)
      || window.WA_FIND_LOCAL_CUSTOMER({ id: cid, waChat, primaryPhone: target.phone || '', primaryEmail: target.email || '' });
    if (!existing) {
      if (!waChat) return false;
      const accts = myAccounts();
      const onlineAcct = accts.find(a => a.state === 'online') || accts[0];
      if (!onlineAcct) {
        toast('当前尚无可用的 WhatsApp 号码，请先连接号码');
        return false;
      }
      const nowIso = new Date().toISOString();
      const id = nextId('c');
      const dispName = String(target.name || target.phone || 'WhatsApp 客户').trim();
      existing = {
        id,
        ...(cid ? { _crmId: cid } : {}),
        name: dispName,
        initials: initial(dispName),
        color: 'jade',
        phone: String(target.phone || '').trim(),
        waChat,
        ...(target.email ? { email: String(target.email).trim() } : {}),
        country: onlineAcct.country || 'US',
        city: '',
        timezone: '',
        language: '',
        owner: onlineAcct.owner || ui.persona,
        account: onlineAcct.id,
        tags: [],
        engagement: 'open',
        source: String(target.source || target.storeDomain || 'CRM 客户列表').trim(),
        campaign: '',
        ad: '',
        unread: 0,
        star: false,
        last: '刚刚',
        preview: '新建客户会话',
        translation: '',
        followup: null,
        notes: '',
        contactRefs: [{ account: onlineAcct.id, owner: onlineAcct.owner || ui.persona }],
        createdAt: nowIso,
        updatedAt: nowIso,
        clientType: 'CRM 一键发起',
        reactivatedCount: 0,
      };
      data.customers.unshift(existing);
      data.messages[id] = [];
      persist();
    } else if (cid && !existing._crmId) {
      existing._crmId = cid;
      persist();
    }
    fid.waTab = 'chat';
    fid.chatOpen = true;
    ui.customer = existing.id;
    ui.query = '';
    ui.conversationFilter = 'all';
    ui.mobileChat = true;
    navigate('inbox');
    render();
    requestAnimationFrame(() => document.querySelector('.conversation.selected')?.scrollIntoView({ block: 'nearest' }));
    return true;
  };

  let lcSyncingRoute = false;
  openProfile = function(id, initialTab = '', { fromRoute = false, forceLegacy = false } = {}) {
    const c = customer(id);
    if (!c || openwaIsGroup(c) || !myCustomers().includes(c)) return;
    ui.customer = id;
    const wantTab = initialTab || (ui.profileTab === 'notes' ? 'notes' : '');
    if (ui.profileTab === 'notes') ui.profileTab = 'details';
    if (!forceLegacy && window.WA_CRM_V2?.state?.ready && typeof window.WA_CRM_V2.openForLocalCustomer === 'function') {
      const openDlg = $('#dialog');
      if (openDlg?.open) openDlg.close();
      const focus = wantTab === 'notes' ? 'notes' : (wantTab === 'orders' ? 'orders' : '');
      const handled = window.WA_CRM_V2.openForLocalCustomer(c, {
        focus,
        fallback: () => openProfile(id, wantTab, { fromRoute, forceLegacy: true }),
      });
      if (handled) return;
    }
    if (wantTab) lcState.dossierTab = wantTab;
    modal('客户档案', '<div class="profile-dialog">' + profileHTML(c, true) + '</div>', '', { drawer: true });
    const dlg = $('#dialog');
    dlg.classList.add('lc-dossier-drawer');
    dlg.dataset.waDossierRoute = '1';
    if (!fromRoute && window.WA_ROUTER) {
      const target = ui.view === 'customers'
        ? window.WA_ROUTER.build('agent.customer', { customerId: id })
        : `${location.pathname}?dossier=${encodeURIComponent(id)}`;
      window.WA_ROUTER.push(target, { silent: true });
    }
    lcSyncDossierFoot();
  };
  function lcClearDossierRoute() {
    const dlg = $('#dialog');
    if (!dlg || dlg.dataset.waDossierRoute !== '1') return;
    dlg.dataset.waDossierRoute = '';
    if (lcSyncingRoute || !window.WA_ROUTER) return;
    const cur = window.WA_ROUTER.current();
    if (cur.name === 'agent.customer') window.WA_ROUTER.replace('/customers', { silent: true });
    else if (cur.query?.dossier) window.WA_ROUTER.replace(cur.path, { silent: true });
  }
  $('#dialog')?.addEventListener('close', lcClearDossierRoute);
  document.addEventListener('click', e => {
    if (e.target.closest?.('#dialog [data-action="close"]')) lcClearDossierRoute();
  });

  function lcRefreshOpenDossier(cid) {
    const dlg = $('#dialog');
    if (dlg?.open && dlg.classList.contains('lc-dossier-drawer') && ui.customer === cid) {
      const c = customer(cid);
      if (c) {
        // Re-rendering the same tab keeps the reading position; a change of tab starts at the top.
        const sameTab = $('#dialog .lc-dossier-tab.active')?.dataset.id === lcState.dossierTab;
        const scrollTop = sameTab ? $('#dialog .lc-dossier-body')?.scrollTop || 0 : 0;
        $('#dialog .profile-dialog').innerHTML = profileHTML(c, true);
        paintIcons(dlg);
        if (scrollTop) $('#dialog .lc-dossier-body').scrollTop = scrollTop;
        lcSyncDossierFoot();
      }
    }
  }

  // Toasts are placed at the bottom of the dialog. The drawer records the height of its pinned footer
  // (0 when the tab has none) so that the stylesheet can place them above it.
  function lcSyncDossierFoot() {
    $('#dialog').style.setProperty('--lc-dossier-foot', ($('#dialog .lc-dossier-foot')?.offsetHeight || 0) + 'px');
  }

  // ============================================================================
  // Page: #followups (跟进闭环中心 — 待办队列 + 已结束跟进 + 操作日志). Everything in it was entered by hand; the
  // system adds the reminders of a to-do's day (due today, overdue). The statuses the system works out for a
  // customer are shown in the customer list and on the dashboard, not here.
  // ============================================================================
  renderFollowups = function() {
    const inScope = c => Boolean(c) && !openwaIsGroup(c) && lcHasFollowTags(c);
    const allTasks = myTasks().filter(t => inScope(customer(t.customer)));
    const pending = allTasks.filter(t => !t.done);
    const overdue = pending.filter(t => beforeToday(t.due));
    const today = pending.filter(t => !beforeToday(t.due) && sameDay(t.due));
    const done = allTasks.filter(t => t.done);
    const customers = myCustomers().filter(inScope);
    const closedList = customers.filter(lcIsClosed);
    const marked = lcState.followTags.map(tag).filter(Boolean);
    const tab = ['todo', 'closed', 'history'].includes(lcState.followTab) ? lcState.followTab : 'todo';
    // The row opened from the chat strip (lcTrackFollow): a to-do, or a customer whose follow-up has ended.
    const focus = lcState.followFocus;
    const focusCustomer = c => focus && !focus.task && focus.customer === c.id ? ' class="lc-row-focus"' : '';

    const subtab = (id, label, glyph, count) =>
      `<button type="button" class="lc-subtab" data-action="lcFollowTab" data-id="${id}" aria-pressed="${tab === id}">${icon(glyph)}${label}<b>${count}</b></button>`;
    const headerTabs = `<div class="lc-radar-bar" style="margin-bottom:14px">
      <div class="lc-subtabs" role="tablist" aria-label="跟进闭环视图">
        ${subtab('todo', '跟进待办队列', 'ClipboardList', pending.length)}
        ${subtab('closed', '已结束跟进', 'Archive', closedList.length)}
        ${subtab('history', '跟进与操作日志', 'History', fidLogs().length)}
      </div>
      <div class="lc-radar-controls">
        ${fidButton('新建跟进任务', 'newTask', 'Plus', 'blue')}
      </div>
    </div>`;
    const tagBar = `<div class="fid-actions fid-tag-filter lc-follow-tags"><span>按标签筛选</span><span class="fid-small-note" aria-live="polite">${marked.length ? marked.map(t => esc(t.name)).join('、') : '未选'}</span>${fidButton('选择标签', 'lcFollowTagFilter', 'Tag')}${marked.length ? fidButton('清除标签', 'lcFollowTagClear', 'X') : ''}</div>`;
    const tagCell = c => `<div class="tag-row">${tagsHTML(c, 3) || '<span class="muted">未打标</span>'}</div>`;
    const nameCell = c => `<button type="button" class="fid-link" data-action="profile" ${fidActionID(c.id)}><strong>${esc(c.name)}</strong></button><span class="fid-cell-detail">${esc(c.phone)}</span>`;
    const page = (description, body) => `<section class="fid-page"><div class="lc-wrap">
      ${fidHead('跟进闭环中心', description)}
      ${headerTabs}
      ${body}
    </div></section>`;

    if (tab === 'closed') {
      const rows = closedList.map(c => {
        const h = lcHealth(c);
        return `<tr${focusCustomer(c)}>
          <td>${nameCell(c)}</td>
          <td>${esc(c.closedReason || '未记录原因')}<span class="fid-cell-detail">结束于 ${esc(c.closedAt ? fidDate(c.closedAt).slice(0, 10) : '—')}</span></td>
          <td>${tagCell(c)}</td>
          <td><span class="lc-pill ${h.primary.tone}">${icon(h.primary.icon)}${esc(h.primary.label)}</span></td>
          <td>${c.reactivatedCount || 0} 次</td>
          <td><div class="fid-icon-actions">
            ${fidButton('重新跟进', 'followup', 'RotateCcw', h.recontact ? 'slim blue' : 'slim tint', fidActionID(c.id))}
            ${fidButton('去聊天', 'openConversation', 'MessageCircle', 'slim', fidActionID(c.id))}
            ${fidIcon('移除已结束的跟进：' + c.name, 'lcClosedRemove', 'Trash2', c.id)}
          </div></td>
        </tr>`;
      }).join('');
      const closedCards = closedList.length
        ? `<div class="mob-card-list mob-closed-cards">${closedList.map(c => {
            const h = lcHealth(c);
            return `<article class="mob-card${focus && !focus.task && focus.customer === c.id ? ' lc-row-focus' : ''}">
              <div class="mob-card-top">
                <div class="mob-card-title-wrap"><button type="button" class="fid-link" data-action="profile" ${fidActionID(c.id)}><strong>${esc(c.name)}</strong></button><small>${esc(c.phone)}</small></div>
                <span class="lc-pill ${h.primary.tone}">${icon(h.primary.icon)}${esc(h.primary.label)}</span>
              </div>
              <p class="mob-card-body">${esc(c.closedReason || '未记录原因')}</p>
              <div class="mob-card-meta"><span>结束于 ${esc(c.closedAt ? fidDate(c.closedAt).slice(0, 10) : '—')}</span><span>·</span><span>重开 ${c.reactivatedCount || 0} 次</span></div>
              ${(c.tags || []).length ? `<div class="mob-card-tags">${tagCell(c)}</div>` : ''}
              <div class="mob-card-actions">
                ${fidButton('重新跟进', 'followup', 'RotateCcw', h.recontact ? 'blue slim' : 'tint slim', fidActionID(c.id))}
                ${fidButton('去聊天', 'openConversation', 'MessageCircle', 'slim', fidActionID(c.id))}
                ${fidIcon('移除已结束的跟进：' + c.name, 'lcClosedRemove', 'Trash2', c.id)}
              </div>
            </article>`;
          }).join('')}</div>`
        : `<div class="mob-card-list mob-closed-cards"><div class="mob-card-empty">${icon('Archive')}<p>暂无已结束跟进的客户</p></div></div>`;
      return page('已结束跟进的客户不再产生提醒；客户再次来信时会提示「复联待处理」，可随时重新跟进并保留全部历史。不再需要的记录可以移除。', `${tagBar}
        <div class="fid-table-card">${closedCards}${fidTable('lc-closed-table', ['客户', '结束原因', '标签', '当前信号', '重新跟进次数', '操作'], rows, '暂无已结束跟进的客户', true, 'Archive')}</div>`);
    }

    if (tab === 'history') {
      const f = fid.logFilter;
      const rows = fidLogs();
      const pagedLogs = paged(rows, 'followups');
      const body = pagedLogs.map(({ c, entry, at, kind }) => {
        const label = entry.category === 'inbound' ? '客户来信' : kind;
        return `<tr><td>${esc(entry.by)}</td><td><span class="lc-pill neutral">${esc(label)}</span></td><td>${esc(account(c.account)?.name || '—')}</td><td><button class="fid-link" data-action="profile" ${fidActionID(c.id)}>${esc(c.name)}</button></td><td>${esc(c.phone)}</td><td>${esc(fidDate(at))}</td><td>${esc(entry.text)}</td></tr>`;
      }).join('');
      const logCards = pagedLogs.length
        ? `<div class="mob-card-list mob-log-cards">${pagedLogs.map(({ c, entry, at, kind }) => {
            const label = entry.category === 'inbound' ? '客户来信' : kind;
            return `<article class="mob-card">
              <div class="mob-card-top">
                <span class="lc-pill neutral">${esc(label)}</span>
                <small class="mob-card-time">${esc(fidDate(at))}</small>
              </div>
              <p class="mob-card-body">${esc(entry.text)}</p>
              <div class="mob-card-meta"><button type="button" class="fid-link" data-action="profile" ${fidActionID(c.id)}>${esc(c.name)}</button><span>·</span><span>${esc(entry.by)}</span></div>
            </article>`;
          }).join('')}</div>`
        : `<div class="mob-card-list mob-log-cards"><div class="mob-card-empty">${icon('History')}<p>暂无操作日志</p></div></div>`;
      return page('完整留存每一次跟进结果、结束与重新跟进、标签与资料修改记录。', `<div class="fid-panel fid-log">
          <form class="fid-filter-row fid-log-filter" id="fid-log-search-form"><div class="fid-range">${icon('Clock3')}<input id="fid-log-start" aria-label="开始时间" placeholder="开始时间" value="${esc(f.start)}" data-fid-date><span>~</span><input id="fid-log-end" aria-label="截止时间" placeholder="截止时间" value="${esc(f.end)}" data-fid-date></div><select class="fid-select" id="fid-log-app" aria-label="选择APP">${fidOption([['all', '请选择APP'], ['wa', 'WhatsApp']], f.app)}</select><div class="fid-joined"><select class="fid-select" id="fid-log-field" aria-label="跟进查询字段">${fidOption([['customer', '线索账号'], ['text', '内容'], ['actor', '操作人']], f.field)}</select><input class="fid-input" id="fid-log-query" aria-label="搜索跟进记录" placeholder="请输入线索账号或内容" value="${esc(f.query)}"></div><button class="fid-btn blue" type="submit">${icon('Search')}搜索</button>${fidButton('重选', 'fidLogReset', 'RotateCw')}</form>
          <div style="margin-top:14px">${logCards}${fidTable('fid-log-table', ['操作人', '操作类型', '主账号', '线索账号信息', '线索账号', '创建日期', '内容'], body)}${fidPager(rows.length, 'followups')}</div>
        </div>`);
    }

    const filterKey = ui.taskFilter || 'pending';
    const list = (filterKey === 'done' ? done : filterKey === 'overdue' ? overdue : filterKey === 'today' ? today : pending)
      .slice().sort((a, b) => lcTaskSortMs(a.due) - lcTaskSortMs(b.due));
    if (focus?.task && !focus.placed) {
      const at = list.findIndex(t => t.id === focus.task);
      if (at >= 0) ui.pages.followups = Math.floor(at / (ui.pageSizes.followups || 10));
      focus.placed = true;
    }
    const pagedTasks = paged(list, 'followups');
    const taskRows = pagedTasks.map(t => {
      const c = customer(t.customer);
      if (!c) return '';
      const isOverdue = !t.done && beforeToday(t.due);
      return `<tr${focus?.task === t.id ? ' class="lc-row-focus"' : ''}>
        <td><button type="button" class="fid-link" data-action="profile" ${fidActionID(c.id)}><strong>${esc(c.name)}</strong></button><span class="fid-cell-detail">${esc(account(c.account)?.name || '')} · ${esc(aiLanguageLabel(c))}</span></td>
        <td>${tagCell(c)}</td>
        <td><span class="task-title ${t.done ? 'completed' : ''}"><strong>${esc(t.title)}</strong></span>${t.outcome ? `<span class="fid-cell-detail">结果：${esc(t.outcome)}</span>` : ''}</td>
        <td><span class="${isOverdue ? 'overdue' : ''}" style="font-weight:${isOverdue ? '700' : '400'}">${esc(dateLabel(t.due))}${isOverdue ? ' · 已逾期' : ''}</span></td>
        <td>${t.priority === 'high' ? '<span class="priority-badge">重点</span>' : '普通'}</td>
        <td><div class="fid-icon-actions">
          ${t.done
            ? fidButton('重开', 'taskDone', 'RotateCcw', 'slim', fidActionID(t.id))
            : fidButton('完成并闭环', 'taskDone', 'CheckCircle2', 'slim blue', fidActionID(t.id))}
          ${fidIcon('打开会话', 'openConversation', 'MessageCircle', c.id)}
          ${fidIcon('客户档案', 'profile', 'ContactRound', c.id)}
          ${fidIcon('删除待办：' + t.title, 'lcTaskDelete', 'Trash2', t.id)}
        </div></td>
      </tr>`;
    }).join('');
    const taskCards = pagedTasks.length
      ? `<div class="mob-card-list mob-followup-cards">${pagedTasks.map(t => {
          const c = customer(t.customer);
          if (!c) return '';
          const isOverdue = !t.done && beforeToday(t.due);
          const isToday = !t.done && !isOverdue && sameDay(t.due);
          const tone = isOverdue ? ' is-overdue' : isToday ? ' is-today' : t.done ? ' is-done' : '';
          return `<article class="mob-card${tone}${focus?.task === t.id ? ' lc-row-focus' : ''}">
            <div class="mob-card-top">
              <div class="mob-card-title-wrap"><button type="button" class="fid-link" data-action="profile" ${fidActionID(c.id)}><strong>${esc(c.name)}</strong></button><small>${esc(account(c.account)?.name || '')} · ${esc(aiLanguageLabel(c))}</small></div>
              <span class="mob-due-pill${isOverdue ? ' is-overdue' : isToday ? ' is-today' : ''}">${esc(dateLabel(t.due))}${isOverdue ? ' · 逾期' : ''}</span>
            </div>
            <p class="mob-card-body task-title ${t.done ? 'completed' : ''}"><strong>${esc(t.title)}</strong>${t.priority === 'high' ? ' <span class="priority-badge">重点</span>' : ''}</p>
            ${t.outcome ? `<div class="mob-card-meta">结果：${esc(t.outcome)}</div>` : ''}
            ${(c.tags || []).length ? `<div class="mob-card-tags">${tagCell(c)}</div>` : ''}
            <div class="mob-card-actions">
              ${t.done
                ? fidButton('重开', 'taskDone', 'RotateCcw', 'slim', fidActionID(t.id))
                : fidButton('完成并闭环', 'taskDone', 'CheckCircle2', 'blue slim', fidActionID(t.id))}
              ${fidButton('去聊天', 'openConversation', 'MessageCircle', 'slim', fidActionID(c.id))}
              ${fidButton('档案', 'profile', 'ContactRound', 'slim', fidActionID(c.id))}
              ${fidIcon('删除待办：' + t.title, 'lcTaskDelete', 'Trash2', t.id)}
            </div>
          </article>`;
        }).join('')}</div>`
      : `<div class="mob-card-list mob-followup-cards"><div class="mob-card-empty">${icon('CalendarCheck')}<p>当前筛选下没有跟进任务</p></div></div>`;
    const taskChips = [
      ['pending', '全部待处理', pending.length, ''],
      ['overdue', '已逾期必处理', overdue.length, overdue.length ? 'is-hot' : ''],
      ['today', '今日到期', today.length, ''],
      ['done', '已完成', done.length, ''],
    ].map(([id, label, n, cls]) =>
      `<button type="button" class="lc-radar-chip ${cls}" data-action="taskFilter" ${fidActionID(id)} aria-pressed="${filterKey === id}">${esc(label)}<b>${n}</b></button>`
    ).join('');
    return page('完成一次跟进时，必须安排下一次跟进或明确结束跟进，确保每位客户都不会悬空。', `${tagBar}
      <div class="fid-panel">
        <div class="lc-radar-chips" style="margin-bottom:14px">${taskChips}</div>
        ${taskCards}
        ${fidTable('lc-todo-table', ['客户 / 接待号', '标签', '跟进事项与结果', '计划跟进时间', '优先级', '闭环操作'], taskRows, '当前筛选下没有跟进任务', true, 'CalendarCheck')}
        ${fidPager(list.length, 'followups')}
      </div>`);
  };

  // ============================================================================
  // Page: #customers (客户列表 — 等级、客户状态、跟进状态与标签)
  // ============================================================================
  const lcOrigFilteredCustomers = filteredCustomers;
  // Customers after the search form and the follow-up filter, before the tier / status chips.
  const lcCustomerPool = () => lcOrigFilteredCustomers().filter(c => {
    if (lcState.customerHealthFilter === 'all') return true;
    const h = lcHealth(c);
    if (lcState.customerHealthFilter === 'reply') return h.awaitingReply;
    if (lcState.customerHealthFilter === 'overdue') return h.overdue;
    if (lcState.customerHealthFilter === 'recontact') return h.recontact;
    if (lcState.customerHealthFilter === 'closed') return h.closed;
    return true;
  });
  filteredCustomers = function() {
    return lcCustomerPool().filter(c =>
      (lcState.customerTier === 'all' || lcTier(c) === (lcState.customerTier === 'none' ? 'D' : lcState.customerTier)) &&
      (lcState.customerStatus === 'all' || (lcCustomerStatus(c) || 'none') === lcState.customerStatus));
  };

  customerRows = function() {
    const rows = paged(filteredCustomers(), 'customers');
    const tags = myTags();
    return rows.map((c, i) => {
      const a = account(c.account);
      const h = lcHealth(c);
      const assigned = tags.filter(t => c.tags.includes(t.id));
      const first = assigned[0];
      const tagPreview = first ? `<span class="tag ${esc(first.color)}">${esc(first.name)}</span>` : '<span>0 个</span>';
      const tagDetail = assigned.length > 1 ? `<small>+${assigned.length - 1}</small>` : icon('ChevronRight');
      return `<tr>
        <td><input type="checkbox" data-select-customer="${esc(c.id)}" aria-label="选择${esc(c.name)}" ${ui.selected.has(c.id) ? 'checked' : ''}></td>
        <td>${rowNumber('customers', i)}</td>
        <td>${esc(a?.name || '—')}<span class="fid-cell-detail">${esc(member(c.owner)?.name || '未分配')}</span></td>
        <td><button class="fid-link fid-note-link" data-action="profileNote" ${fidActionID(c.id)} title="${esc(c.notes || '')}" aria-label="查看${esc(c.name)}备注"><span class="fid-cell-note">${esc(c.qualification?.demand || c.notes || '—')}</span></button></td>
        <td><button class="fid-link" data-action="profile" ${fidActionID(c.id)} aria-label="查看${esc(c.name)}资料"><strong>${esc(c.name)}</strong></button><span class="fid-cell-detail">${esc(c.source)}</span></td>
        <td>${lcTierBadge(c)}</td>
        <td>${lcCustomerStatusPill(c)}</td>
        <td><button type="button" class="fid-link fid-tag-cell" data-action="fidViewCustomerTags" ${fidActionID(c.id)} aria-label="查看${esc(c.name)}的标签，共 ${assigned.length} 个">${tagPreview}${tagDetail}</button></td>
        <td>${esc(c.phone)}<span class="fid-cell-detail">${esc(country(c))} · ${esc(aiLanguageLabel(c))}</span></td>
        <td>${h.primary ? `<span class="lc-pill ${h.primary.tone}">${icon(h.primary.icon)}${esc(h.primary.label)}</span><span class="fid-cell-detail">${h.nextTask ? esc(dateLabel(h.nextTask.due)) : '无待办'}</span>` : '—'}</td>
        <td>${esc(openwaLastLabel(c) || '—')}${c.unread ? `<span class="fid-cell-detail">${c.unread} 条未读</span>` : ''}</td>
        <td>${esc(fidDate(c.createdAt))}<span class="fid-cell-detail">更新 ${esc(fidDate(c.updatedAt))}</span></td>
        <td><div class="fid-icon-actions">${fidIcon('打开' + c.name + '会话', 'openConversation', 'MessageCircle', c.id)}${fidIcon('客户档案：' + c.name, 'profile', 'ContactRound', c.id)}${fidIcon('安排跟进：' + c.name, 'followup', 'CalendarPlus', c.id)}</div></td>
      </tr>`;
    }).join('');
  };

  renderCustomers = function() {
    const list = filteredCustomers();
    const pool = lcCustomerPool();
    const marked = fid.customerTags.map(tag).filter(Boolean);
    const selected = ui.selected.size;
    const activeFilterCount = [
      fid.customerStart, fid.customerEnd,
      lcState.customerHealthFilter !== 'all',
      fid.customerCountry !== 'all',
      fid.customerType !== 'all',
      marked.length > 0,
    ].filter(Boolean).length;
    const mobBar = `<div class="mob-cust-bar">
      <form class="mob-cust-search" id="mob-customer-search-form">${icon('Search')}<input type="search" id="mob-customer-query" aria-label="搜索客户" placeholder="搜索姓名或手机号" value="${esc(ui.customerQuery)}"></form>
      <button type="button" class="fid-btn slim mob-filter-toggle${lcState.mobCustFilterOpen ? ' blue' : ''}" data-action="lcToggleMobCustFilter" aria-expanded="${Boolean(lcState.mobCustFilterOpen)}">${icon('Filter')}筛选${activeFilterCount ? `<b>${activeFilterCount}</b>` : ''}</button>
      ${fidButton('新建', 'addCustomer', 'Plus', 'blue slim')}
    </div>`;
    const filters = `<form class="fid-customer-filter fid-rounded${lcState.mobCustFilterOpen ? ' is-mob-open' : ''}" id="fid-customer-search-form">
      <div class="fid-customer-platform"><span>平台:</span>${fidButton(fid.customerPlatform ? '全选(1)' : '全选(0)', 'fidCustomerPlatform', 'Check', 'fid-platform', `aria-pressed="${fid.customerPlatform}"`)}<span class="sr-only">WhatsApp</span></div>
      <div class="fid-filter-row fid-customer-fields">
        <input class="fid-input" id="fid-customer-start" aria-label="开始时间" placeholder="开始时间" value="${esc(fid.customerStart)}" data-fid-date><span> - </span>
        <input class="fid-input" id="fid-customer-end" aria-label="截止时间" placeholder="截止时间" value="${esc(fid.customerEnd)}" data-fid-date>
        <select class="fid-select" id="fid-customer-field" aria-label="客户查询字段">${fidOption([['name', '联系人'], ['phone', '手机号'], ['account', '主账号'], ['note', '备注'], ['source', '来源']], fid.customerField)}</select>
        <input class="fid-input" id="customer-search" aria-label="搜索客户库" placeholder="请输入" value="${esc(ui.customerQuery)}">
        <select class="fid-select" id="fid-customer-health-select" aria-label="跟进状态">${fidOption([['all', '全部跟进状态'], ['reply', '客户待回复'], ['overdue', '跟进已逾期'], ['recontact', '复联待处理'], ['closed', '已结束跟进']], lcState.customerHealthFilter)}</select>
        <select class="fid-select" id="fid-customer-country" aria-label="国家">${fidOption([['all', '请选择国家'], ['US', '美国'], ['PR', '波多黎各'], ['OTHER', '其他地区']], fid.customerCountry)}</select>
        <select class="fid-select" id="fid-customer-type" aria-label="客户类型">${fidOption([['all', '请选择客户类型'], '新增线索-实时', '新增线索-补录', '重复线索'], fid.customerType)}</select>
      </div>
      <div class="fid-actions fid-filter-submit"><button class="fid-btn gradient" type="submit">${icon('Search')}搜索</button>${fidButton('重置', 'fidCustomerReset', 'RotateCw')}</div>
      <div class="fid-actions fid-tag-filter"><span>标签查询</span><span class="fid-small-note" aria-live="polite">${marked.length ? marked.map(t => esc(t.name)).join('、') : '未选'}</span>${fidButton('选择标签', 'fidCustomerChooseTags', 'Tag')}${fidButton('重置标签', 'fidCustomerClearFilter', 'X')}</div>
    </form>`;
    const chip = (action, current, id, label, count) =>
      `<button type="button" class="lc-radar-chip" data-action="${action}" ${fidActionID(id)} aria-pressed="${current === id}">${esc(label)}<b>${count}</b></button>`;
    const tierCount = id => pool.filter(c => lcTier(c) === id).length;
    const statusCount = id => pool.filter(c => (lcCustomerStatus(c) || 'none') === id).length;
    const facets = `<div class="lc-customer-facets">
      <div class="lc-radar-chips" role="group" aria-label="按客户等级筛选"><span class="lc-facet-label">客户等级</span>${chip('lcCustomerTier', lcState.customerTier, 'all', '全部', pool.length)}${LC_TIERS.map(t => chip('lcCustomerTier', lcState.customerTier, t, t + ' 级', tierCount(t))).join('')}</div>
      <div class="lc-radar-chips" role="group" aria-label="按客户状态筛选"><span class="lc-facet-label">客户状态</span>${chip('lcCustomerStatusFilter', lcState.customerStatus, 'all', '全部', pool.length)}${LC_CUSTOMER_STATUSES.map(([id, label]) => chip('lcCustomerStatusFilter', lcState.customerStatus, id, label, statusCount(id))).join('')}${chip('lcCustomerStatusFilter', lcState.customerStatus, 'none', '未标记', statusCount('none'))}</div>
    </div>`;
    const hideExport = Boolean(window.WA_CRM_V2?.isPiiMasked?.());
    const toolbar = `<div class="fid-actions fid-list-toolbar">${fidButton('批量打标签', 'batchTags', 'Tag', 'gradient', selected ? '' : 'disabled')}${fidButton('清空标签', 'fidClearCustomerTags', 'Eraser', '', selected ? '' : 'disabled')}${fidButton('跟进闭环', '', 'ClipboardList', 'green', 'data-nav="followups"')}${hideExport ? '' : fidButton('导出列表', 'fidExportCustomers', 'FileDown')}${fidButton('新增客户', 'addCustomer', 'Plus', 'slim')}<span class="fid-small-note">等级与客户状态在聊天界面或客户档案中调整</span></div>`;
    const header = ['<input type="checkbox" id="select-all-customers" aria-label="选择当前结果全部客户">', '序号', '主账号信息', '需求画像 / 备注', '联系人 / 来源', '等级', '客户状态', '标签', '手机号 / 地区', '跟进状态 / 下次跟进', '最近互动', '添加 / 更新时间', '操作 ' + icon('Settings2')];
    const table = fidTable('fid-customer-table', header, customerRows(), '暂无匹配客户', true).replace('<tbody>', '<tbody id="customer-rows">');
    const pagedCust = paged(list, 'customers');
    const custCards = pagedCust.length
      ? `<div class="mob-card-list mob-customer-cards">${pagedCust.map(c => {
          const a = account(c.account), h = lcHealth(c);
          const noteText = c.qualification?.demand || c.notes || '';
          return `<article class="mob-card">
            <div class="mob-card-top">
              <div class="mob-card-person" data-action="profile" ${fidActionID(c.id)}>
                ${avatar(c, 'small')}
                <div class="mob-card-title-wrap">
                  <div class="mob-card-name-line"><strong>${esc(c.name)}</strong>${lcTier(c) ? lcTierBadge(c) : ''}${lcCustomerStatus(c) ? lcCustomerStatusPill(c) : ''}</div>
                  <small>${esc(c.phone || '无号码')} · ${esc(a?.name || '—')}</small>
                </div>
              </div>
              <span class="mob-card-time">${esc(openwaLastLabel(c) || '')}${c.unread ? `<em class="mob-card-unread">${c.unread}</em>` : ''}</span>
            </div>
            ${noteText ? `<p class="mob-card-body">${esc(noteText)}</p>` : ''}
            <div class="mob-card-tags">
              ${h.primary ? `<span class="lc-pill ${h.primary.tone}">${icon(h.primary.icon)}${esc(h.primary.label)}${h.nextTask ? ' · ' + esc(lcShortDueLabel(h.nextTask.due)) : ''}</span>` : ''}
              ${tagsHTML(c, 4)}
            </div>
            <div class="mob-card-actions">
              ${fidButton('发消息', 'openConversation', 'MessageCircle', 'blue slim', fidActionID(c.id))}
              ${fidButton('跟进', 'followup', 'CalendarPlus', 'slim', fidActionID(c.id))}
              ${fidButton('客户档案', 'profile', 'ContactRound', 'slim', fidActionID(c.id))}
            </div>
          </article>`;
        }).join('')}</div>`
      : `<div class="mob-card-list mob-customer-cards"><div class="mob-card-empty">${icon('UsersRound')}<p>暂无匹配客户</p></div></div>`;
    return `<section class="fid-page"><h1 class="sr-only">客户列表</h1>${mobBar}${filters}${facets}${toolbar}<div class="fid-batchbar" id="batchbar" hidden><span id="selected-count">${selected}</span></div><div class="fid-table-card">${custCards}${table}${fidPager(list.length, 'customers', [10, 20, 50])}</div></section>`;
  };

  document.addEventListener('submit', event => {
    if (event.target?.id === 'mob-customer-search-form') {
      event.preventDefault();
      ui.customerQuery = $('#mob-customer-query')?.value || '';
      ui.pages.customers = 0;
      render();
    }
  });
  let mobCustSearchTimer = 0;
  document.addEventListener('input', event => {
    if (event.target?.id === 'mob-customer-query') {
      clearTimeout(mobCustSearchTimer);
      const val = event.target.value;
      mobCustSearchTimer = setTimeout(() => {
        ui.customerQuery = val;
        ui.pages.customers = 0;
        const pos = event.target.selectionStart;
        render();
        const again = $('#mob-customer-query');
        if (again) { again.focus({ preventScroll: true }); try { again.setSelectionRange(pos, pos); } catch {} }
      }, 220);
    }
  });
  fidActions.lcToggleMobCustFilter = () => {
    lcState.mobCustFilterOpen = !lcState.mobCustFilterOpen;
    render();
  };

  fidForms['fid-customer-search-form'] = () => {
    Object.assign(fid, {
      customerField: $('#fid-customer-field').value,
      customerCountry: $('#fid-customer-country').value,
      customerType: $('#fid-customer-type').value,
      customerStart: $('#fid-customer-start').value,
      customerEnd: $('#fid-customer-end').value,
    });
    lcState.customerHealthFilter = $('#fid-customer-health-select')?.value || 'all';
    ui.customerQuery = $('#customer-search').value;
    ui.customerTag = 'all';
    ui.selected.clear();
    ui.pages.customers = 0;
    render();
  };

  const lcOrigResetCustomerFilters = fidActions.fidCustomerReset;
  fidActions.fidCustomerReset = () => {
    Object.assign(lcState, { customerHealthFilter: 'all', customerTier: 'all', customerStatus: 'all' });
    lcOrigResetCustomerFilters();
  };

  // The export of the earlier module does not know about tier and status; this one replaces it.
  fidActions.fidExportCustomers = function() {
    if (window.WA_CRM_V2?.isPiiMasked?.()) {
      toast('隐私保护模式下禁止导出客户列表');
      return;
    }
    const safe = v => '"' + (/^[=+\-@\t\r]/.test(String(v ?? '')) ? "'" : '') + String(v ?? '').replaceAll('"', '""') + '"';
    const rows = [['主账号', '联系人', '手机号', '客户等级', '客户状态', '跟进状态', '最近互动', '客户类型', '国家', '标签'],
      ...filteredCustomers().map(c => [account(c.account)?.name, c.name, c.phone, lcTier(c), lcCustomerStatusLabel(c), lcHealth(c).primary?.label || '', openwaLastLabel(c), c.clientType, country(c), c.tags.map(tag).filter(t => t && myTags().includes(t)).map(t => t.name).join('、')])];
    const url = URL.createObjectURL(new Blob(['\uFEFF' + rows.map(r => r.map(safe).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'whatsapp-客户列表.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    toast('已导出当前筛选的客户列表。');
  };

  // ============================================================================
  // Page: #dashboard (经营概览 + 跟进闭环概览)
  // ============================================================================
  const lcBaseRenderDashboard = renderDashboard;
  renderDashboard = function() {
    const html = lcBaseRenderDashboard();
    const customers = myCustomers().filter(c => !openwaIsGroup(c));
    const closedCount = customers.filter(lcIsClosed).length;
    const plannedCount = customers.filter(c => lcHealth(c).planned).length;
    const chip = (id, label, glyph, tone) => {
      const n = customers.filter(c => lcMatchesSignal(c, id)).length;
      return `<button type="button" class="lc-radar-chip ${n ? tone : ''}" data-action="lcJumpSignal" data-id="${id}">${icon(glyph)}${label} <b>${n}</b></button>`;
    };
    const lcPanel = `<section class="dash-lc-panel" aria-label="跟进闭环概览">
      <div class="dash-lc-head">
        <h2>${icon('ClipboardList')}跟进闭环概览</h2>
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
          <span style="font-size:12px;color:var(--color-text-muted)">跟进中：<b>${plannedCount}</b> · 已结束跟进：<b>${closedCount}</b></span>
          <a class="dash-link" href="/followups" data-nav="followups">进入跟进闭环中心${icon('ChevronRight')}</a>
        </div>
      </div>
      <div class="dash-lc-alerts">
        <span style="font-size:12px;color:var(--color-text-muted);font-weight:600">待处理信号：</span>
        ${chip('reply', '客户待回复', 'Zap', 'is-alert')}
        ${chip('overdue', '跟进已逾期', 'ClockAlert', 'is-hot')}
        ${chip('recontact', '复联待处理', 'Flame', 'is-hot')}
      </div>
    </section>`;
    return html.replace('<div class="dash-grid">', lcPanel + '<div class="dash-grid">');
  };

  // ============================================================================
  // Page: #inbox (WhatsApp 在线聊天与跟进闭环联动)
  // ============================================================================
  // Tags on a conversation card: compact vivid inline pills right beside the customer name (WhatsApp-style).
  // The row never wraps; the full list is in its tooltip. A customer without tags gets no pills.
  const LC_CARD_TAGS = 3;
  function lcConversationTags(c) {
    if (openwaIsGroup(c)) return '';
    const visible = new Set(myTags().map(t => t.id));
    const list = (c.tags || []).filter(id => visible.has(id)).map(id => tag(id)).filter(Boolean);
    if (!list.length) return '';
    const more = list.length - LC_CARD_TAGS;
    const pills = list.slice(0, LC_CARD_TAGS).map(t => `<span class="wa-card-tag is-${esc(t.color || 'blue')}">${esc(t.name)}</span>`).join('');
    return `<span class="conversation-tags wa-inline-tags" title="${esc('标签：' + list.map(t => t.name).join('、'))}">${pills}${more > 0 ? `<span class="conversation-tags-more">+${more}</span>` : ''}</span>`;
  }
  const LC_CARD_GROUPS = 2;
  function lcConversationGroups(c) {
    if (openwaIsGroup(c)) return '';
    const list = typeof customerGroups === 'function' ? customerGroups(c) : [];
    if (!list.length) return '';
    const more = list.length - LC_CARD_GROUPS;
    const chips = list.slice(0, LC_CARD_GROUPS).map(g => `<span class="wa-card-group is-${esc(g.color || 'crimson')}">${esc(g.name)}</span>`).join('');
    return `<span class="wa-card-groups" title="${esc('分组：' + list.map(g => g.name).join('、'))}">${chips}${more > 0 ? `<span class="wa-card-group-more">+${more}</span>` : ''}</span>`;
  }

  // A green dot in every row of the list read as "this customer is online", which WhatsApp does not tell this
  // number. The dot is about the employee's number: it is drawn only when that number is not connected.
  const lcNumberDot = a => (a?.state === 'online' ? '' : `<span class="state-dot ${a?.state === 'pending' ? 'offline' : 'warning'}"></span>`);
  // Whether this customer's latest message came from the customer, has not been replied to, was not acknowledged,
  // and is not snoozed into a future follow-up scheduled after that inbound message.
  function lcAwaitingReply(c) {
    if (!c || openwaIsGroup(c) || lcIsClosed(c)) return false;
    const list = data.messages[c.id];
    const ackAt = Number(c.ackAt) || 0;
    const next = lcNextTask(c.id);
    if (Array.isArray(list)) {
      const last = lcLastRealMsg(list);
      if (!last || last.side !== 'in') return false;
      const at = Number(last.at || c.lastAt || 0);
      if (ackAt > 0 && at > 0 && at <= ackAt) return false;
      if (lcAwaitingTaskSuppressed(next, at)) return false;
      return true;
    }
    const at = Number(c.lastAt || 0);
    if (ackAt > 0 && at <= ackAt) return false;
    if (lcAwaitingTaskSuppressed(next, at)) return false;
    return Boolean(c.preview && c.preview !== '新建客户档案');
  }
  // Whether this customer has an unfinished follow-up due today or overdue (covers outbound quote follow-ups too).
  function lcNeedsFollowupNow(c) {
    if (!c || openwaIsGroup(c) || lcIsClosed(c)) return false;
    const next = lcNextTask(c.id);
    return Boolean(next && lcTaskIsDue(next.due));
  }
  function lcFollowBadgeHTML(c) {
    if (!c || lcIsClosed(c)) return '';
    const next = lcNextTask(c.id);
    if (!next || !lcTaskIsDue(next.due)) return '';
    if (lcTaskIsOverdue(next.due)) {
      const days = Math.max(1, Math.ceil((Date.now() - lcTaskOverdueMs(next.due)) / 86400000));
      return `<span class="lc-wait-pill is-urgent" title="跟进已逾期：${esc(dateLabel(next.due))}">逾期 ${days}d</span>`;
    }
    return `<span class="lc-wait-pill is-warn" title="今日到期跟进：${esc(next.title)}">今日跟进</span>`;
  }
  function lcWaitBadgeHTML(c) {
    const follow = lcFollowBadgeHTML(c);
    if (ui.conversationFilter === 'followup' && follow) return follow;
    if (!lcAwaitingReply(c)) return follow;
    const last = lcLastRealMsg(data.messages[c.id]);
    const isCall = last?.type === 'call';
    const mins = c.lastAt ? Math.max(0, Math.floor((Date.now() - c.lastAt) / 60000)) : 0;
    const wait = !c.lastAt ? '待回' : mins < 1 ? '待回' : mins < 60 ? `等 ${mins}m` : mins < 1440 ? `等 ${Math.floor(mins / 60)}h` : `等 ${Math.floor(mins / 1440)}d`;
    const label = isCall ? (c.lastAt ? `未接来电 · ${wait}` : '未接来电') : wait;
    const tone = isCall || mins >= 240 ? 'is-urgent' : mins >= 30 ? 'is-warn' : '';
    return `<span class="lc-wait-pill ${tone}" title="${isCall ? '客户来电尚未回拨或回复' : '客户发来最后一条消息后已等待时间'}">${label}</span>${follow ? follow : ''}`;
  }
  function lcWakeBannerHTML() {
    if (lcState.wakeDismissed) return '';
    const customers = myCustomers().filter(c => !openwaIsGroup(c));
    const dueNow = customers.filter(lcNeedsFollowupNow).length;
    const recontact = customers.filter(lcIsRecontact).length;
    if (!dueNow && !recontact) return '';
    const parts = [];
    if (dueNow) parts.push(`${dueNow} 位客户待跟进`);
    if (recontact) parts.push(`${recontact} 位复联待处理`);
    return `<div class="lc-wake-banner" role="status"><span>${icon('Bell')}你有 ${parts.join('，')}</span><button type="button" class="link" data-action="lcWakeAction" data-id="${dueNow ? 'followup' : 'recontact'}">立即查看</button><button type="button" class="lc-wake-close" data-action="lcWakeDismiss" aria-label="关闭提醒" title="本次会话不再提醒">×</button></div>`;
  }
  function lcPreviewStatusHTML(m) {
    if (!m || m.side !== 'out' || m.revoked) return '';
    const st = m.status || 'sent';
    if (st === 'sending') {
      return `<span class="wa-preview-tick is-sending" title="发送中" aria-label="发送中">${icon('Clock3')}</span>`;
    }
    if (st === 'failed') {
      return `<span class="wa-preview-tick is-failed" title="未发送（发送失败）" aria-label="未发送">${icon('TriangleAlert')}<small>未发送</small></span>`;
    }
    if (st === 'unknown') {
      return `<span class="wa-preview-tick is-warn" title="发送结果待确认" aria-label="待确认">${icon('ClockAlert')}<small>待确认</small></span>`;
    }
    if (st === 'read' || st === 'played') {
      const tip = st === 'played' ? '已播放' : '已读';
      const label = st === 'played' ? '已播' : '已读';
      return `<span class="wa-preview-tick is-read" title="${tip}" aria-label="${tip}">${icon('CheckCheck')}<small>${label}</small></span>`;
    }
    if (st === 'delivered') {
      return `<span class="wa-preview-tick is-delivered" title="已送达" aria-label="已送达">${icon('CheckCheck')}</span>`;
    }
    return `<span class="wa-preview-tick is-sent" title="已发送" aria-label="已发送">${icon('Check')}</span>`;
  }
  // ---- full message-content search (name, phone, notes, tags + text/translated/transcript/file/quoted/sender) ----
  let lcSearchCacheKey = '';
  let lcSearchCacheMap = new Map();
  let lcSearchCacheTick = 0;
  function lcSearchTokens(raw) {
    const parts = String(raw || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    const out = [];
    for (const p of parts) {
      if (!out.includes(p)) out.push(p);
      if (out.length >= 6) break;
    }
    return out;
  }
  function lcMsgSearchFields(c, m) {
    if (!m || m.revoked || m.type === 'handoff' || m.side === 'sys') return [];
    const fields = [];
    const cap = typeof openwaCaption === 'function' ? openwaCaption(c, m) : m.text;
    if (cap) fields.push({ kind: 'text', text: String(cap) });
    if (m.translated) fields.push({ kind: 'translated', text: String(m.translated) });
    if (m.transcript) fields.push({ kind: 'transcript', text: String(m.transcript) });
    const fileName = typeof m.file === 'string' ? m.file : (m.file?.name || m.media?.filename || m.attachment || '');
    if (fileName) fields.push({ kind: 'file', text: String(fileName) });
    if (m.quoted?.body) fields.push({ kind: 'quoted', text: String(m.quoted.body) });
    if (openwaIsGroup(c) && m.side === 'in' && typeof openwaSenderLabel === 'function') {
      const sender = openwaSenderLabel(m);
      if (sender) fields.push({ kind: 'sender', text: String(sender) });
    }
    return fields;
  }
  function lcMsgMatchesTokens(c, m, tokens) {
    if (!tokens.length) return null;
    const fields = lcMsgSearchFields(c, m);
    if (!fields.length) return null;
    if (tokens.length === 1) {
      const tok = tokens[0];
      for (const f of fields) {
        if (f.text.toLowerCase().includes(tok)) return f;
      }
      return null;
    }
    const combined = fields.map(f => f.text.toLowerCase()).join('\n');
    if (!tokens.every(tok => combined.includes(tok))) return null;
    for (const f of fields) {
      const lo = f.text.toLowerCase();
      if (tokens.every(tok => lo.includes(tok))) return f;
    }
    for (const f of fields) {
      const lo = f.text.toLowerCase();
      if (tokens.some(tok => lo.includes(tok))) return f;
    }
    return fields[0];
  }
  function lcHighlightText(raw, tokens) {
    const text = String(raw || '');
    if (!text || !tokens.length) return esc(text);
    const lo = text.toLowerCase();
    const ranges = [];
    for (const tok of tokens) {
      if (!tok) continue;
      let from = 0;
      while (from < lo.length) {
        const idx = lo.indexOf(tok, from);
        if (idx < 0) break;
        ranges.push([idx, idx + tok.length]);
        from = idx + tok.length;
        if (ranges.length >= 24) break;
      }
    }
    if (!ranges.length) return esc(text);
    ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const merged = [ranges[0]];
    for (let i = 1; i < ranges.length; i += 1) {
      const prev = merged[merged.length - 1], cur = ranges[i];
      if (cur[0] <= prev[1]) prev[1] = Math.max(prev[1], cur[1]);
      else merged.push(cur);
    }
    let out = '', pos = 0;
    for (const [s, e] of merged) {
      if (s > pos) out += esc(text.slice(pos, s));
      out += `<mark class="wa-search-mark">${esc(text.slice(s, e))}</mark>`;
      pos = e;
    }
    if (pos < text.length) out += esc(text.slice(pos));
    return out;
  }
  function lcHighlightSnippet(raw, tokens, maxLen = 68) {
    const clean = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    if (clean.length <= maxLen || !tokens.length) return lcHighlightText(clean, tokens);
    const lo = clean.toLowerCase();
    let first = -1;
    for (const tok of tokens) {
      const idx = lo.indexOf(tok);
      if (idx >= 0 && (first < 0 || idx < first)) first = idx;
    }
    const start = first > 18 ? Math.max(0, Math.min(first - 18, clean.length - maxLen)) : 0;
    const end = Math.min(clean.length, start + maxLen);
    const slice = clean.slice(start, end);
    return (start > 0 ? '…' : '') + lcHighlightText(slice, tokens) + (end < clean.length ? '…' : '');
  }
  function lcSearchMatch(c, rawQ) {
    const q = String(rawQ ?? ui.query ?? '').trim().toLowerCase();
    if (!q || !c) return null;
    const now = Date.now();
    if (q !== lcSearchCacheKey || now - lcSearchCacheTick > 120) {
      lcSearchCacheKey = q;
      lcSearchCacheMap = new Map();
      lcSearchCacheTick = now;
    }
    if (lcSearchCacheMap.has(c.id)) return lcSearchCacheMap.get(c.id);
    const tokens = lcSearchTokens(q);
    const nameStr = String(c.name || '').toLowerCase();
    const phoneStr = String(c.phone || '').toLowerCase();
    const phoneDigits = String(c.phone || '').replace(/\D/g, '');
    const qDigits = q.replace(/\D/g, '');
    const npHay = `${nameStr} ${phoneStr}`;
    const namePhoneHit = tokens.every(t => {
      if (npHay.includes(t)) return true;
      const td = t.replace(/\D/g, '');
      return td.length >= 4 && phoneDigits.includes(td);
    }) || (qDigits.length >= 4 && phoneDigits.includes(qDigits));
    let metaHit = namePhoneHit;
    if (!metaHit) {
      const tagNames = (c.tags || []).map(id => tag(id)?.name || '').join(' ');
      const metaHay = [c.name, c.phone, c.email, c.notes, c.id, c.waChat, tagNames].join(' ').toLowerCase();
      metaHit = tokens.every(t => metaHay.includes(t));
    }
    const msgs = data.messages[c.id] || [];
    let msgCount = 0;
    let latestMsg = null;
    let latestKind = '';
    let latestText = '';
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const m = msgs[i];
      const matched = lcMsgMatchesTokens(c, m, tokens);
      if (!matched) continue;
      msgCount += 1;
      if (!latestMsg) {
        latestMsg = m;
        latestKind = matched.kind;
        latestText = matched.text;
      }
    }
    const res = (metaHit || msgCount > 0)
      ? { tier: namePhoneHit ? 0 : (metaHit ? 1 : 2), msgCount, latestMsg, latestKind, latestText, hitAt: Number(latestMsg?.at || c.lastAt || 0) }
      : null;
    lcSearchCacheMap.set(c.id, res);
    return res;
  }
  function lcSearchPrefixLabel(c, hit) {
    if (!hit || !hit.latestMsg) return '';
    const m = hit.latestMsg;
    if (hit.latestKind === 'translated') return '译：';
    if (hit.latestKind === 'transcript') return '语音：';
    if (hit.latestKind === 'file') return '文件：';
    if (hit.latestKind === 'quoted') return '引用：';
    if (m.side === 'out') return '你：';
    if (openwaIsGroup(c) && typeof openwaSenderLabel === 'function') {
      const snd = openwaSenderLabel(m);
      if (snd && hit.latestKind !== 'sender') return `${snd}：`;
    }
    return '';
  }
  conversationRows = function() {
    const selecting = Boolean(fid.waSelectMode);
    const qRaw = String(ui.query || '').trim();
    const tokens = qRaw ? lcSearchTokens(qRaw) : [];
    const list = filteredConversations();
    const renderRow = c => {
      const a = account(c.account);
      const selected = !selecting && fid.chatOpen && c.id === ui.customer ? 'selected' : '';
      const checked = selecting && fid.waChecked.has(c.id);
      const action = selecting ? 'waToggleSelect' : 'openConversation';
      const checkEl = selecting ? `<span class="wa-row-check${checked ? ' checked' : ''}" aria-hidden="true">${checked ? icon('Check') : ''}</span>` : '';
      const isGroup = openwaIsGroup(c);
      const hit = qRaw ? lcSearchMatch(c, qRaw) : null;
      const hasMsgHit = Boolean(hit && hit.msgCount > 0 && hit.latestMsg);
      const previewText = isGroup && typeof openwaGroupPreview === 'function' ? openwaGroupPreview(c) : c.preview;
      const lastMsg = lcLastRealMsg(data.messages[c.id]);
      const showReactPreview = Boolean(!hasMsgHit && c.lastReaction?.emoji && (c.lastReaction.unread || Number(c.lastReaction.at || 0) >= Number(lastMsg?.at || 0)));
      const tickHtml = hasMsgHit
        ? (hit.latestMsg.side === 'out' ? lcPreviewStatusHTML(hit.latestMsg) : '')
        : (showReactPreview ? '' : lcPreviewStatusHTML(lastMsg));
      const previewInner = hasMsgHit
        ? `${esc(lcSearchPrefixLabel(c, hit))}${lcHighlightSnippet(hit.latestText, tokens)}`
        : showReactPreview
          ? `<span class="wa-react-preview-badge${c.lastReaction.unread ? ' is-unread' : ''}" title="客户消息心情回应">${esc(c.lastReaction.emoji)} ${c.lastReaction.side === 'out' ? '对你的消息回应了' : '回应了消息'}</span>${c.lastReaction.text ? `<span class="wa-react-preview-quote">${esc(c.lastReaction.text)}</span>` : ''}`
          : esc(previewText);
      const timeLabel = hasMsgHit && hit.tier === 2
        ? openwaLastLabel({ lastAt: hit.hitAt, last: hit.latestMsg.time || c.last })
        : openwaLastLabel(c);
      const hitPill = hasMsgHit ? `<span class="wa-search-count" title="共 ${hit.msgCount} 条匹配消息">${hit.msgCount} 条匹配</span>` : '';
      const groupsHtml = lcConversationGroups(c);
      const waitHtml = lcWaitBadgeHTML(c);
      const acctDot = lcNumberDot(a);
      const showAcctName = myAccounts().length > 1 && ui.account === 'all' && a?.name;
      const metaRow = (groupsHtml || waitHtml || acctDot || showAcctName)
        ? `<span class="conversation-account">${groupsHtml}${(acctDot || showAcctName) ? `<span>${acctDot}${esc(showAcctName ? a.name : '')}</span>` : ''}${waitHtml}</span>`
        : '';
      const hasUnread = Number(c.unread) > 0;
      const chevron = selecting ? '' : `<span class="wa-row-chevron" data-chat-menu-trigger="${esc(c.id)}" title="更多操作" aria-hidden="true">${icon('ChevronDown')}</span>`;
      const jumpAttrs = (!selecting && hasMsgHit)
        ? ` data-jump-msg="${esc(hit.latestMsg.id || '')}" data-jump-wa="${esc(hit.latestMsg.wa || '')}" data-search-q="${esc(qRaw)}"`
        : '';
      const titleHtml = tokens.length ? lcHighlightText(c.name, tokens) : esc(c.name);
      return `<button type="button" class="conversation ${selected}${hasUnread ? ' has-unread' : ''}${c.muted ? ' is-muted' : ''}${selecting ? ' is-select-mode' : ''}${checked ? ' is-checked' : ''}${isGroup ? ' is-group-chat' : ''}${hasMsgHit && hit.tier === 2 ? ' is-msg-hit' : ''}" aria-label="${selecting ? (checked ? '取消选择' : '选择') : '打开'}${esc(c.name)}的${isGroup ? '群聊' : '会话'}${c.pinned ? '（已置顶）' : ''}" ${selecting ? `aria-pressed="${checked}"` : ''} data-action="${action}" data-id="${esc(c.id)}"${jumpAttrs}>
        ${checkEl}
        ${avatar(c)}
        <span class="conversation-main">
          <span class="conversation-line">
            <span class="conversation-title-wrap"><strong class="conversation-name">${titleHtml}</strong>${isGroup ? '<span class="wa-group-badge">群聊</span>' : (lcTier(c) ? lcTierBadge(c) : '')}${c.star ? `<span class="conversation-star" title="特别关注">${icon('Star')}</span>` : ''}${lcConversationTags(c)}</span>
            <span class="conversation-time-wrap${hasUnread ? ' is-unread' : ''}">${hasMsgHit && hit.tier === 2 ? `<time title="命中消息时间">${esc(timeLabel)}</time>${c.pinned ? `<span class="conversation-pin" title="已置顶">${icon('Pin')}</span>` : ''}</span>` : `<time>${esc(openwaLastLabel(c))}</time>${c.pinned ? `<span class="conversation-pin" title="已置顶">${icon('Pin')}</span>` : ''}</span>`}
          </span>
          <span class="conversation-preview"><span class="wa-preview-body">${tickHtml}<span class="wa-preview-text">${previewInner}</span></span><span class="wa-preview-end">${hitPill}${c.muted ? `<span class="conversation-muted" title="已静音通知">${icon('BellOff')}</span>` : ''}${hasUnread ? `<span class="unread">${c.unread}</span>` : ''}${chevron}</span></span>
          ${metaRow}
        </span>
      </button>`;
    };
    let html = '';
    if (qRaw && list.length) {
      const contactHits = [];
      const msgHits = [];
      for (const c of list) {
        const hit = lcSearchMatch(c, qRaw);
        if (hit && hit.tier === 2) msgHits.push(c);
        else contactHits.push(c);
      }
      if (msgHits.length) {
        if (contactHits.length) html += `<div class="wa-search-sec">联系人与备注 <span>${contactHits.length}</span></div>` + contactHits.map(renderRow).join('');
        html += `<div class="wa-search-sec">聊天内容 <span>${msgHits.length}</span></div>` + msgHits.map(renderRow).join('');
      } else {
        html = list.map(renderRow).join('');
      }
    } else {
      html = list.map(renderRow).join('');
    }
    let groupHint = '';
    if (qRaw && ui.conversationFilter !== 'groups' && ui.conversationFilter !== 'archived') {
      const groupHits = myCustomers().filter(ch => (ui.account === 'all' || ch.account === ui.account) && !ch.archived && openwaIsGroup(ch) && lcSearchMatch(ch, qRaw)).length;
      if (groupHits > 0) {
        groupHint = `<button type="button" class="wa-search-group-hint" data-action="conversationFilter" data-id="groups">${icon('UsersRound')}<span>群聊中另有 <b>${groupHits}</b> 个匹配会话</span><small>去查看</small></button>`;
      }
    }
    if (!html) {
      return empty(ui.conversationFilter === 'archived' ? '没有已归档会话' : '没有匹配会话', ui.conversationFilter === 'archived' ? '在会话上右键选择「归档聊天」即可收纳到这里。' : '切换筛选，或清空搜索后再试。') + groupHint;
    }
    return html + groupHint;
  };

  // ---- pinning chats (plan 061) & accurate "待我回复" / "待跟进" / "已归档" / list-tag filtering ----
  const lcFilteredConversations = filteredConversations;
  filteredConversations = function() {
    const qRaw = String(ui.query || '').trim();
    const orderResult = arr => {
      if (!qRaw) return [...arr.filter(c => c.pinned), ...arr.filter(c => !c.pinned)];
      return [...arr].sort((a, b) => {
        const ha = lcSearchMatch(a, qRaw);
        const hb = lcSearchMatch(b, qRaw);
        const ta = ha ? ha.tier : 9;
        const tb = hb ? hb.tier : 9;
        if (ta !== tb) return ta - tb;
        if (ta < 2 && Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        const timeA = ta === 2 ? (ha?.hitAt || 0) : Number(a.lastAt || 0);
        const timeB = tb === 2 ? (hb?.hitAt || 0) : Number(b.lastAt || 0);
        return timeB - timeA;
      });
    };
    let list;
    if (ui.conversationFilter === 'archived') {
      const prev = ui.conversationFilter;
      ui.conversationFilter = 'all';
      list = lcFilteredConversations().filter(c => Boolean(c.archived));
      ui.conversationFilter = prev;
      return orderResult(list);
    }
    if (ui.conversationFilter.startsWith('group:')) {
      const groupId = ui.conversationFilter.slice(6);
      const prev = ui.conversationFilter;
      ui.conversationFilter = 'all';
      const base = lcFilteredConversations().filter(c => !c.archived);
      if (typeof myChatGroups === 'function' && myChatGroups().some(g => g.id === groupId)) {
        ui.conversationFilter = prev;
        list = base.filter(c => Array.isArray(c.groups) && c.groups.includes(groupId));
      } else {
        list = base;
      }
    } else if (ui.conversationFilter.startsWith('tag:')) {
      const tagId = ui.conversationFilter.slice(4);
      const prev = ui.conversationFilter;
      ui.conversationFilter = 'all';
      const base = lcFilteredConversations().filter(c => !c.archived);
      if (myTags().some(t => t.id === tagId)) {
        ui.conversationFilter = prev;
        list = base.filter(c => Array.isArray(c.tags) && c.tags.includes(tagId));
      } else {
        list = base;
      }
    } else if (ui.conversationFilter === 'groups') {
      const prev = ui.conversationFilter;
      ui.conversationFilter = 'all';
      list = lcFilteredConversations().filter(c => !c.archived && openwaIsGroup(c));
      ui.conversationFilter = prev;
    } else if (ui.conversationFilter === 'reply' || ui.conversationFilter === 'followup') {
      const prev = ui.conversationFilter;
      ui.conversationFilter = 'all';
      list = lcFilteredConversations().filter(c => !c.archived && !openwaIsGroup(c) && (prev === 'reply' ? lcAwaitingReply(c) : lcNeedsFollowupNow(c)));
      ui.conversationFilter = prev;
    } else {
      list = lcFilteredConversations().filter(c => !c.archived && !openwaIsGroup(c));
    }
    if (ui.conversationFilter !== 'groups') list = list.filter(c => !openwaIsGroup(c));
    if (qRaw) return orderResult(list);
    return [...list.filter(c => c.pinned), ...list.filter(c => !c.pinned)];
  };
  let lcChatMenuOpenedAt = 0;
  const lcChatMenuClose = () => {
    const had = Boolean(document.querySelector('.chat-menu'));
    document.querySelector('.chat-menu')?.remove();
    document.querySelectorAll('.wa-sheet-backdrop[data-sheet-for="chat-menu"]').forEach(el => el.remove());
    if (had && typeof openwaFlushStale === 'function') openwaFlushStale();
  };
  let lcChatMenuLastW = innerWidth;
  // The menu at a place on the screen (kept inside it), with the focus on its item.
  function lcChatMenuOpen(c, x, y) {
    lcChatMenuClose();
    lcChatMenuOpenedAt = Date.now();
    const mobile = matchMedia('(max-width:760px)').matches;
    const menu = document.createElement('div');
    menu.className = 'chat-menu' + (mobile ? ' is-sheet' : '');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', `${c.name}的会话`);
    const isGroup = openwaIsGroup(c);
    const hasUnread = Number(c.unread) > 0;
    menu.innerHTML = (mobile ? `<span class="wa-sheet-handle" aria-hidden="true"></span><div class="chat-menu-head"><strong>${esc(c.name)}</strong><small>${esc(isGroup ? 'WhatsApp 群聊' : (c.phone || ''))}</small></div>` : '')
      + `<button type="button" class="chat-menu-item" role="menuitem" data-info-chat="${esc(c.id)}">${icon(isGroup ? 'UsersRound' : 'UserRoundPlus')}${isGroup ? '群组信息' : '联系人信息'}</button>`
      + `<button type="button" class="chat-menu-item" role="menuitem" data-archive-chat="${esc(c.id)}">${icon('Archive')}${c.archived ? '取消归档' : '归档聊天'}</button>`
      + `<button type="button" class="chat-menu-item" role="menuitem" data-mute-chat="${esc(c.id)}">${icon(c.muted ? 'Bell' : 'BellOff')}${c.muted ? '取消静音' : '静音通知'}</button>`
      + `<button type="button" class="chat-menu-item" role="menuitem" data-pin-chat="${esc(c.id)}">${icon(c.pinned ? 'PinOff' : 'Pin')}${c.pinned ? '取消置顶' : '置顶'}</button>`
      + `<button type="button" class="chat-menu-item" role="menuitem" data-unread-chat="${esc(c.id)}">${icon('Mail')}${hasUnread ? '标记为已读' : '标记为未读'}</button>`
      + (isGroup ? '' : `<button type="button" class="chat-menu-item" role="menuitem" data-star-chat="${esc(c.id)}">${icon('Heart')}${c.star ? '移出“特别关注”' : '添加到“特别关注”'}</button>`)
      + (isGroup ? '' : `<button type="button" class="chat-menu-item" role="menuitem" data-group-chat="${esc(c.id)}">${icon('Layers')}更改列表</button>`)
      + (isGroup ? '' : `<button type="button" class="chat-menu-item" role="menuitem" data-tag-chat="${esc(c.id)}">${icon('Tag')}设置标签</button>`)
      + (isGroup ? '' : `<button type="button" class="chat-menu-item" role="menuitem" data-select-chat="${esc(c.id)}">${icon('CheckCircle2')}多选会话</button>`)
      + (!isGroup && (lcAwaitingReply(c) || lcIsRecontact(c)) ? `<button type="button" class="chat-menu-item" role="menuitem" data-ack-chat="${esc(c.id)}">${icon('Check')}标为无需回复</button>` : '')
      + `<div class="chat-menu-sep" role="separator"></div>`
      + (isGroup ? '' : `<button type="button" class="chat-menu-item${c.blocked ? '' : ' is-danger'}" role="menuitem" data-block-chat="${esc(c.id)}">${icon('Ban')}${c.blocked ? '取消拉黑' : '拉黑'}</button>`)
      + `<button type="button" class="chat-menu-item" role="menuitem" data-clear-chat="${esc(c.id)}">${icon('Eraser')}清空聊天</button>`
      + `<button type="button" class="chat-menu-item is-danger" role="menuitem" data-remove-chat="${esc(c.id)}">${icon('Trash2')}${isGroup ? '删除群聊会话' : '删除会话 / 移除客户'}</button>`
      + (mobile ? '<button type="button" class="msg-sheet-cancel" data-chat-menu-cancel="1">取消</button>' : '');
    if (mobile) {
      const bd = document.createElement('div');
      bd.className = 'wa-sheet-backdrop';
      bd.dataset.sheetFor = 'chat-menu';
      bd.addEventListener('click', lcChatMenuClose);
      document.body.append(bd);
    }
    document.body.append(menu);
    paintIcons(menu);
    if (!mobile) {
      const box = menu.getBoundingClientRect();
      menu.style.left = `${Math.max(8, Math.min(x, innerWidth - box.width - 8))}px`;
      menu.style.top = `${Math.max(8, Math.min(y, innerHeight - box.height - 8))}px`;
    }
    menu.querySelector('button')?.focus({ preventScroll: true });
  }
  function lcPinChat(id) {
    const c = customer(id);
    lcChatMenuClose();
    if (!c) return;
    if (c.pinned) delete c.pinned;
    else c.pinned = true;
    const pinned = Boolean(c.pinned);
    if (!pinned) delete c.waPinned;
    persist();
    render();
    if (c.waChat && account(c.account)?.state === 'online' && typeof openwaPinChat === 'function') {
      openwaPinChat(c, pinned);
    } else {
      toast(pinned ? `已置顶「${c.name}」（仅 SCRM 本地置顶）。` : `已取消置顶「${c.name}」。`);
    }
  }
  function lcAckReply(id) {
    const c = customer(id);
    lcChatMenuClose();
    const isRecontact = lcIsRecontact(c);
    if (!c || !myCustomers().includes(c) || (!lcAwaitingReply(c) && !isRecontact)) return;
    const prevAck = c.ackAt, prevRecontactAck = c.recontactAckAt, prevUnread = c.unread;
    const ackTime = lcScheduledNow(c);
    c.ackAt = ackTime;
    if (isRecontact) c.recontactAckAt = ackTime;
    c.unread = 0;
    persist();
    render();
    if (Number(prevUnread) > 0 && typeof openwaSetReadState === 'function') openwaSetReadState(c, false, { silent: true });
    toast(isRecontact ? `已将「${c.name}」的复联标为无需回复（客户下次来信自动恢复）。` : `已将「${c.name}」移出待我回复（客户下次来信自动恢复）。`, () => {
      if (prevAck) c.ackAt = prevAck;
      else delete c.ackAt;
      if (prevRecontactAck) c.recontactAckAt = prevRecontactAck;
      else delete c.recontactAckAt;
      c.unread = prevUnread;
      persist();
      render();
      toast(isRecontact ? '已撤销，恢复复联待处理。' : '已撤销，恢复至待我回复。');
    });
  }
  document.addEventListener('contextmenu', event => {
    const row = event.target.closest?.('#conversation-list .conversation[data-id]'), c = row && customer(row.dataset.id);
    if (!c) return;
    event.preventDefault();
    // A right-click opens the menu where it happened; the menu key opens it beside the chat.
    const place = row.getBoundingClientRect();
    lcChatMenuOpen(c, event.clientX || event.clientY ? event.clientX : place.left + 24, event.clientX || event.clientY ? event.clientY : place.top + place.height / 2);
  });
  // Touch long-press on a conversation row opens the pin/group/tag/multi-select menu on phones.
  {
    let chatPressTimer = 0, chatPressStart = null;
    const cancelChatPress = () => { if (chatPressTimer) { clearTimeout(chatPressTimer); chatPressTimer = 0; } chatPressStart = null; };
    document.addEventListener('touchstart', event => {
      if (event.touches.length !== 1) return cancelChatPress();
      const row = event.target.closest?.('#conversation-list .conversation[data-id]');
      if (!row || fid.waSelectMode) return cancelChatPress();
      const c = customer(row.dataset.id);
      if (!c) return cancelChatPress();
      const t = event.touches[0];
      cancelChatPress();
      chatPressStart = { x: t.clientX, y: t.clientY };
      chatPressTimer = setTimeout(() => {
        chatPressTimer = 0;
        if (!row.isConnected) return;
        try { navigator.vibrate?.(12); } catch {}
        lcChatMenuOpen(c, chatPressStart?.x || 24, chatPressStart?.y || 120);
        chatPressStart = null;
      }, 500);
    }, { passive: true });
    document.addEventListener('touchmove', event => {
      if (!chatPressTimer || !chatPressStart || !event.touches.length) return;
      const t = event.touches[0];
      if (Math.hypot(t.clientX - chatPressStart.x, t.clientY - chatPressStart.y) > 10) cancelChatPress();
    }, { passive: true });
    document.addEventListener('touchend', cancelChatPress, { passive: true });
    document.addEventListener('touchcancel', cancelChatPress, { passive: true });
  }
  function lcToggleArchiveChat(id) {
    const c = customer(id);
    lcChatMenuClose();
    if (!c) return;
    const prev = Boolean(c.archived);
    const next = !prev;
    if (prev) { delete c.archived; delete c.waArchived; }
    else c.archived = true;
    if (prev && ui.conversationFilter === 'archived' && !myCustomers().some(x => x.archived)) {
      ui.conversationFilter = 'all';
    }
    persist();
    render();
    const undo = () => {
      if (prev) c.archived = true;
      else { delete c.archived; delete c.waArchived; }
      persist();
      render();
      if (typeof openwaCanSyncChat === 'function' && openwaCanSyncChat(c) && typeof openwaArchiveChat === 'function') {
        openwaArchiveChat(c, prev);
      } else {
        toast('已撤销归档操作');
      }
    };
    if (typeof openwaCanSyncChat === 'function' && openwaCanSyncChat(c) && typeof openwaArchiveChat === 'function') {
      openwaArchiveChat(c, next, undo);
    } else {
      toast(prev ? `已取消归档「${c.name}」（仅 SCRM 本地）` : `已归档「${c.name}」（仅 SCRM 本地）`, undo);
    }
  }
  function lcToggleMuteChat(id) {
    const c = customer(id);
    lcChatMenuClose();
    if (!c) return;
    if (c.muted) {
      delete c.muted;
      delete c.waMuted;
      delete c.muteUntil;
      persist();
      render();
      if (typeof openwaCanSyncChat === 'function' && openwaCanSyncChat(c) && typeof openwaMuteChat === 'function') {
        openwaMuteChat(c, false, null);
      } else {
        toast(`已恢复「${c.name}」的通知（仅 SCRM 本地）`);
      }
      return;
    }
    if (typeof openwaOpenMuteModal === 'function') {
      openwaOpenMuteModal(c);
      return;
    }
    c.muted = true;
    persist();
    render();
    toast(`已静音「${c.name}」的通知`);
  }
  function lcToggleUnreadChat(id) {
    const c = customer(id);
    lcChatMenuClose();
    if (!c) return;
    const wasUnread = Number(c.unread) > 0;
    const nextUnread = !wasUnread;
    c.unread = nextUnread ? 1 : 0;
    if (!nextUnread && c.lastReaction?.unread) c.lastReaction = { ...c.lastReaction, unread: false };
    persist();
    render();
    if (typeof openwaCanSyncChat === 'function' && openwaCanSyncChat(c) && typeof openwaSetReadState === 'function') {
      openwaSetReadState(c, nextUnread, { silent: false });
    } else {
      toast(wasUnread ? `已将「${c.name}」标为已读（仅 SCRM 本地）` : `已将「${c.name}」标为未读（仅 SCRM 本地）`);
    }
  }
  function lcToggleStarChat(id) {
    const c = customer(id);
    lcChatMenuClose();
    if (!c) return;
    c.star = !c.star;
    persist();
    render();
    toast(c.star ? `已将「${c.name}」添加到“特别关注”` : `已将「${c.name}」移出“特别关注”`);
  }
  function lcPhoneSyncCheckHTML(inputId, labelText, canSync) {
    return `<label class="wa-sync-check${canSync ? '' : ' is-disabled'}">
      <input type="checkbox" id="${esc(inputId)}" ${canSync ? '' : 'disabled'}>
      <span>
        <strong>${esc(labelText)}</strong>
        <small>${canSync ? '默认不勾选。勾选后将同步删除 WhatsApp 手机端记录，操作不可恢复。' : '当前号码未连接或无 WhatsApp 会话，暂只能操作 SCRM 站内数据。'}</small>
      </span>
    </label>`;
  }
  function lcClearChatMessages(id) {
    const c = customer(id);
    lcChatMenuClose();
    if (!c) return;
    const canSync = typeof openwaCanSyncChat === 'function' && openwaCanSyncChat(c);
    const body = `<div class="modal-body wa-remove-dialog">
      <p class="fid-field-help" style="margin:0 0 10px">确定清空与「${esc(c.name)}」在当前工作区内的聊天消息吗？客户档案与订单记录会完整保留。</p>
      ${lcPhoneSyncCheckHTML('wa-clear-sync-phone', '同时清空手机端 WhatsApp 聊天记录（不可恢复）', canSync)}
    </div>`;
    fidDialog('清空聊天记录', body, `<button type="button" class="wa-list-cancel" data-action="close">取消</button><button type="button" class="wa-del-confirm" data-action="lcClearChatDo" data-id="${esc(c.id)}">确认清空</button>`);
    const dlg = $('#dialog');
    dlg.classList.remove('wa-list-dialog');
    dlg.classList.add('wa-msg-dialog');
  }
  function lcRemoveChatPrompt(id) {
    const c = customer(id);
    lcChatMenuClose();
    if (!c) return;
    const isGroup = openwaIsGroup(c);
    const canSync = typeof openwaCanSyncChat === 'function' && openwaCanSyncChat(c);
    if (isGroup) {
      const body = `<div class="modal-body wa-remove-dialog">
        <p class="fid-field-help" style="margin:0 0 10px">确定从当前工作区移除群聊「${esc(c.name)}」吗？不会退出群聊，有新消息时会重新出现。</p>
        ${lcPhoneSyncCheckHTML('wa-delete-sync-phone', '同时删除手机端 WhatsApp 群聊会话（不可恢复）', canSync)}
      </div>`;
      fidDialog('删除群聊会话', body, `<button type="button" class="wa-list-cancel" data-action="close">取消</button><button type="button" class="wa-del-confirm" data-action="lcDeleteChatOnlyDo" data-id="${esc(c.id)}">确认删除</button>`);
      const dlg = $('#dialog');
      dlg.classList.remove('wa-list-dialog');
      dlg.classList.add('wa-msg-dialog');
      return;
    }
    const hasCrmV2 = Boolean(window.WA_CRM_V2);
    const keepOpt = hasCrmV2
      ? `<button type="button" class="wa-remove-opt" data-action="lcDeleteChatOnlyDo" data-id="${esc(c.id)}">
          <strong>${icon('MessageSquare')}仅删除会话</strong>
          <small>从左侧会话列表移除该对话及本地消息缓存，<b>保留</b>「客户列表」中的客户档案、12 项字段与订单历史。</small>
        </button>`
      : `<button type="button" class="wa-remove-opt" data-action="lcClearChatDo" data-id="${esc(c.id)}">
          <strong>${icon('Eraser')}仅清空聊天记录</strong>
          <small>清空当前工作区内的本地聊天记录，<b>保留</b>客户档案、标签、备注与待跟进记录。</small>
        </button>`;
    const fullDesc = hasCrmV2
      ? '同时删除该会话、本地待办，并从<b>「客户列表」主档</b>中移除该客户（不可撤销）。'
      : '从当前工作区删除该会话、本地消息缓存、待办及客户记录（不可撤销；对方再来信时会重建）。';
    modal(`删除会话 / 移除客户 · ${esc(c.name)}`, `<div class="modal-body wa-remove-dialog">
      <p class="fid-field-help" style="margin:0 0 12px">请选择处理方式：</p>
      <div class="wa-remove-options">
        ${keepOpt}
        <button type="button" class="wa-remove-opt is-danger" data-action="lcRemoveCustomerFullDo" data-id="${esc(c.id)}">
          <strong>${icon('Trash2')}彻底移除客户</strong>
          <small>${fullDesc}</small>
        </button>
      </div>
      ${lcPhoneSyncCheckHTML('wa-delete-sync-phone', '同时删除手机端 WhatsApp 会话（不可恢复）', canSync)}
    </div><div class="modal-foot"><button type="button" class="fid-btn" data-action="close">取消</button></div>`);
  }
  function lcPurgeLocalChat(id) {
    const idx = data.customers.findIndex(x => x.id === id);
    if (idx < 0) return null;
    const [removed] = data.customers.splice(idx, 1);
    delete data.messages[id];
    data.tasks = (data.tasks || []).filter(t => t.customer !== id);
    fid.waChecked?.delete?.(id);
    if (ui.customer === id) {
      const next = filteredConversations()[0] || null;
      ui.customer = next ? next.id : null;
      fid.chatOpen = Boolean(next);
      ui.mobileChat = false;
      if (fid.waInfoOpen && !next) fid.waInfoOpen = false;
    }
    persist();
    render();
    return removed;
  }
  Object.assign(fidActions, {
    lcToggleArchiveChat,
    lcToggleMuteChat,
    lcToggleUnreadChat,
    lcToggleStarChat,
    lcClearChatMessages,
    lcRemoveChatPrompt,
    lcClearChatDo: async (id, btn) => {
      const c = customer(id);
      if (!c) { close(); return; }
      const syncPhone = Boolean($('#wa-clear-sync-phone')?.checked || $('#wa-delete-sync-phone')?.checked);
      if (syncPhone && typeof openwaClearChatRemote === 'function') {
        const prevText = btn?.textContent || '';
        if (btn) { btn.disabled = true; btn.textContent = '清空中…'; }
        const res = await openwaClearChatRemote(c);
        if (!res.ok) {
          if (btn) { btn.disabled = false; btn.textContent = prevText; }
          return toast(res.message);
        }
      }
      data.messages[id] = [];
      c.preview = '聊天记录已清空';
      c.unread = 0;
      delete c.lastReaction;
      persist();
      close();
      render();
      toast(syncPhone ? `已清空「${c.name}」的聊天记录（已同步清空 WhatsApp 手机端）` : `已清空「${c.name}」的本地聊天记录`);
    },
    lcDeleteChatOnlyDo: async (id, btn) => {
      const c = customer(id);
      if (!c) { close(); return; }
      const syncPhone = Boolean($('#wa-delete-sync-phone')?.checked);
      if (syncPhone && typeof openwaDeleteChatRemote === 'function') {
        const btns = [...($('#dialog')?.querySelectorAll('button') || [])];
        btns.forEach(b => { b.disabled = true; });
        const res = await openwaDeleteChatRemote(c);
        if (!res.ok) {
          btns.forEach(b => { b.disabled = false; });
          return toast(res.message);
        }
      }
      const removed = lcPurgeLocalChat(id);
      close();
      if (removed) {
        toast(syncPhone
          ? `已删除「${removed.name}」的会话（已同步删除 WhatsApp 手机端，客户档案已保留）`
          : `已删除「${removed.name}」的会话（客户档案已保留）`);
      }
    },
    lcRemoveCustomerFullDo: async id => {
      const c = customer(id);
      if (!c) { close(); return; }
      const syncPhone = Boolean($('#wa-delete-sync-phone')?.checked);
      if (syncPhone && typeof openwaDeleteChatRemote === 'function') {
        const btns = [...($('#dialog')?.querySelectorAll('button') || [])];
        btns.forEach(b => { b.disabled = true; });
        const res = await openwaDeleteChatRemote(c);
        if (!res.ok) {
          btns.forEach(b => { b.disabled = false; });
          return toast(res.message);
        }
      }
      const snap = { phone: c.phone || '', email: c.email || '', legacyId: c.id, name: c.name };
      lcPurgeLocalChat(id);
      close();
      try {
        await window.WA_CRM_V2?.deleteCustomerByIdentity?.(snap);
        toast(syncPhone ? `已移除客户「${snap.name}」及其会话（已同步删除 WhatsApp 手机端）` : `已移除客户「${snap.name}」及其会话`);
      } catch (err) {
        toast(`会话已移除，主档清理失败：${err?.message || '请稍后重试'}`);
      }
    },
  });

  document.addEventListener('click', event => {
    const chevron = event.target.closest?.('[data-chat-menu-trigger]');
    if (!chevron) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    const c = customer(chevron.dataset.chatMenuTrigger);
    if (c) {
      const rect = chevron.getBoundingClientRect();
      lcChatMenuOpen(c, rect.right - 12, rect.bottom + 4);
    }
  }, true);

  document.addEventListener('click', event => {
    if (event.target.closest?.('[data-chat-menu-cancel]')) { lcChatMenuClose(); return; }
    const infoItem = event.target.closest?.('[data-info-chat]');
    if (infoItem) {
      const id = infoItem.dataset.infoChat;
      lcChatMenuClose();
      ui.customer = id;
      fid.chatOpen = true;
      fid.waInfoOpen = true;
      fid.waInfoTab = 'info';
      render();
      return;
    }
    const archItem = event.target.closest?.('[data-archive-chat]');
    if (archItem) return lcToggleArchiveChat(archItem.dataset.archiveChat);
    const muteItem = event.target.closest?.('[data-mute-chat]');
    if (muteItem) return lcToggleMuteChat(muteItem.dataset.muteChat);
    const unreadItem = event.target.closest?.('[data-unread-chat]');
    if (unreadItem) return lcToggleUnreadChat(unreadItem.dataset.unreadChat);
    const starItem = event.target.closest?.('[data-star-chat]');
    if (starItem) return lcToggleStarChat(starItem.dataset.starChat);
    const blockItem = event.target.closest?.('[data-block-chat]');
    if (blockItem) { const id = blockItem.dataset.blockChat; lcChatMenuClose(); fidActions.openwaToggleBlock?.(id); return; }
    const clearItem = event.target.closest?.('[data-clear-chat]');
    if (clearItem) return lcClearChatMessages(clearItem.dataset.clearChat);
    const removeItem = event.target.closest?.('[data-remove-chat]');
    if (removeItem) return lcRemoveChatPrompt(removeItem.dataset.removeChat);
    const groupItem = event.target.closest?.('[data-group-chat]');
    if (groupItem) { const id = groupItem.dataset.groupChat; lcChatMenuClose(); fidActions.waAssignGroups?.(id); return; }
    const tagItem = event.target.closest?.('[data-tag-chat]');
    if (tagItem) { const id = tagItem.dataset.tagChat; lcChatMenuClose(); openTagAssign([id]); return; }
    const selectItem = event.target.closest?.('[data-select-chat]');
    if (selectItem) { const id = selectItem.dataset.selectChat; lcChatMenuClose(); fid.waSelectMode = true; fid.waChecked.add(id); render(); return; }
    const item = event.target.closest?.('[data-pin-chat]');
    if (item) return lcPinChat(item.dataset.pinChat);
    const ack = event.target.closest?.('[data-ack-chat]');
    if (ack) return lcAckReply(ack.dataset.ackChat);
    if (!event.target.closest?.('.chat-menu')) lcChatMenuClose();
  });
  // Escape closes the menu and gives the focus back to the chat; scrolling, resizing or leaving the page closes it.
  document.addEventListener('keydown', event => {
    const menu = document.querySelector('.chat-menu');
    if (!menu || event.key !== 'Escape') return;
    event.preventDefault();
    const id = menu.querySelector('[data-pin-chat]').dataset.pinChat;
    lcChatMenuClose();
    [...document.querySelectorAll('#conversation-list .conversation[data-id]')].find(row => row.dataset.id === id)?.focus();
  });
  addEventListener('scroll', event => {
    if (event.target?.closest?.('.chat-menu') || matchMedia('(max-width:760px)').matches) return;
    if (!document.querySelector('.chat-menu')) return;
    const t = event.target;
    if (t !== document && t !== document.documentElement && t !== document.body && t?.id !== 'conversation-list') return;
    if (Date.now() - lcChatMenuOpenedAt < 250 || Date.now() < (window.__waIgnoreMenuScrollUntil || 0)) return;
    lcChatMenuClose();
  }, true);
  addEventListener('resize', () => {
    if (matchMedia('(max-width:760px)').matches && innerWidth === lcChatMenuLastW) return;
    lcChatMenuLastW = innerWidth;
    lcChatMenuClose();
  });
  addEventListener('blur', () => {
    if (!matchMedia('(max-width:760px)').matches) lcChatMenuClose();
  });

  const lcPrevChatHTML = chatHTML;
  chatHTML = function(c) {
    let html = lcPrevChatHTML(c);
    if (openwaIsGroup(c)) return html;
    const h = lcHealth(c);
    const cid = esc(c.id);
    const snoozeBar = h.nextTask
      ? `<div class="lc-snooze-bar" role="group" aria-label="当前跟进操作">
          <button type="button" class="lc-snooze-chip ${h.overdue ? 'is-overdue' : 'is-scheduled'}" data-action="lcTrackFollow" data-id="${cid}" title="在跟进闭环中查看">${h.overdue ? '已逾期：' : '跟进：'}${esc(lcShortDueLabel(h.nextTask.due))}</button>
          <button type="button" class="lc-snooze-chip" data-action="lcSnooze" data-id="tomorrow" data-customer="${cid}" title="将当前待办顺延至明天">顺延明天</button>
          <button type="button" class="lc-snooze-chip is-primary" data-action="taskDone" data-id="${esc(h.nextTask.id)}">完成/结案</button>
        </div>`
      : !h.closed
        ? `<div class="lc-snooze-bar" role="group" aria-label="快捷跟进排期">
            <span class="lc-snooze-label">跟进:</span>
            <button type="button" class="lc-snooze-chip" data-action="lcSnooze" data-id="tomorrow" data-customer="${cid}" title="安排明天跟进并填写内容">明天</button>
            <button type="button" class="lc-snooze-chip" data-action="lcSnooze" data-id="3days" data-customer="${cid}" title="安排3天后跟进并填写内容">3天后</button>
            <button type="button" class="lc-snooze-chip" data-action="lcSnooze" data-id="nextMonday" data-customer="${cid}" title="安排下周一跟进并填写内容">下周一</button>
            <button type="button" class="lc-snooze-chip is-muted" data-action="lcSnoozePick" data-id="${cid}" title="自选日期并填写跟进内容">选日期</button>
          </div>`
        : '';
    const strip = `<div class="lc-chat-strip" aria-label="客户跟进协同栏">
      ${h.primary ? `<button type="button" class="lc-pill lc-pill-link ${h.primary.tone}" data-action="lcTrackFollow" ${fidActionID(c.id)} title="在跟进闭环中查看此客户">${icon(h.primary.icon)}${esc(h.primary.label)}</button>` : ''}
      ${snoozeBar}
      ${lcGradeControls(c)}
      <span class="tag-row">${tagsHTML(c, 3)}</span>
      <div class="lc-chat-strip-right">
        ${lcAwaitingReply(c) || h.recontact ? fidButton('无需回复', 'lcAckReply', 'Check', 'slim lc-ack-btn', fidActionID(c.id) + ' title="标为已处理并移出提醒，客户下次来信自动恢复"') : ''}
        ${fidButton(h.closed ? '重新跟进' : '安排跟进', 'followup', 'CalendarPlus', h.closed ? 'slim blue' : 'slim tint', fidActionID(c.id) + ` title="${h.closed ? '重新跟进' : '安排跟进'}"`)}
        ${fidButton('移入聊天记录', 'fidArchiveOpen', 'Archive', 'slim', fidActionID(c.id) + ' title="移入聊天记录"')}
      </div>
    </div>`;
    return html.replace('<div class="source-strip">', strip + '<div class="source-strip">');
  };

  toolsRailHTML = function(c) {
    const isGroup = openwaIsGroup(c);
    const t = (label, action, glyph, needs = false, extra = '', cls = '', noGroup = false) =>
      `<button type="button" class="icon-button${cls ? ' ' + cls : ''}" data-action="${action}" ${fidActionID(c?.id || '')} ${extra} aria-label="${label}" title="${label}" ${(needs && !c) || (noGroup && isGroup) ? 'disabled' : ''}>${icon(glyph)}</button>`;
    const starCount = c ? (data.messages[c.id] || []).filter(m => m.starred && !m.revoked).length : 0;
    const starBtn = `<button type="button" class="icon-button${starCount ? ' has-dot' : ''}" data-action="openwaShowStarred" ${fidActionID(c?.id || '')} aria-label="星标消息" title="${starCount ? '星标消息（' + starCount + ' 条）' : '星标消息'}" ${!c ? 'disabled' : ''}>${icon('Star')}${starCount ? `<span class="tool-badge">${starCount > 99 ? '99+' : starCount}</span>` : ''}</button>`;
    return `<aside class="tool-rail" aria-label="会话工具">
      ${t('会话筛选', 'fidChatFilters', 'Filter')}
      ${isGroup ? t('群成员与群简介', 'openwaGroupInfo', 'UsersRound', true) : t('客户档案', 'profile', 'ContactRound', true)}
      ${t('安排客户跟进', 'followup', 'CalendarPlus', true, '', '', true)}
      ${t('客户标签', 'assignTags', 'Tags', true, '', '', true)}
      ${t('客户沟通备注', 'profileNote', 'StickyNote', true, '', '', true)}
      ${starBtn}
      ${t(c?.blocked ? '取消拉黑联系人' : '拉黑联系人', 'openwaToggleBlock', 'Ban', true, '', c?.blocked ? 'is-danger-active' : '', true)}
      <span class="tool-separator"></span>
      ${t('刷新视图', 'refreshUI', 'RefreshCw')}
    </aside>`;
  };

  // ============================================================================
  // Dialogs: follow-up scheduling, closed-loop completion, ending follow-up, simulations
  // ============================================================================
  openFollowup = function(id = null) {
    const list = myCustomers().filter(x => !openwaIsGroup(x));
    const raw = id ? customer(id) : selectedCustomer();
    const c = raw && !openwaIsGroup(raw) ? raw : list[0];
    if (!list.length) return toast('请先新增客户。');
    const closed = lcIsClosed(c);
    const pickerMeta = x => `${account(x.account)?.name || '未绑号'}${x.phone ? ' · ' + x.phone : ''}${lcIsClosed(x) ? ' · 已结束跟进' : ''}`;
    fidForm(
      closed ? `重新跟进 · ${c.name}` : '安排客户下一步跟进',
      'lc-followup',
      `${fidFormRow('目标客户', `<input type="hidden" name="customer" id="lc-followup-customer" value="${esc(c.id)}"><button type="button" class="lc-picker-box" id="lc-followup-pick-btn"><span class="lc-picker-box-info"><strong id="lc-followup-pick-name">${esc(c.name)}</strong><small id="lc-followup-pick-sub">${esc(pickerMeta(c))}</small></span><span class="lc-picker-box-act">选择 / 更换客户</span></button>`, 'lc-followup-pick-btn', true)}
       <p class="fid-field-help" id="lc-followup-closed-tip" style="margin:0 0 12px"${closed ? '' : ' hidden'}>该客户已结束跟进。保存后重新纳入跟进闭环，历史记录全部保留。</p>
       ${fidFormRow('跟进事项', `<input class="fid-input" style="width:100%" name="title" required maxlength="100" value="${esc(closed ? '重新联系并了解最新需求' : '跟进客户最新反馈')}" placeholder="写清本次跟进要达成的具体目标">`, '', true)}
       ${fidFormRow(`提醒时间（${window.WA_TZ?.shortLabel?.() || '本地'}）`, `<input class="fid-input" style="width:100%" type="datetime-local" id="lc-due-input" name="due" required value="${inputDate(new Date(Date.now() + 24 * 3600000).toISOString())}">
         <div class="lc-quick-dates">
           <button type="button" data-action="lcQuickDue" data-id="2">2小时后</button>
           <button type="button" data-action="lcQuickDue" data-id="24">明天此时</button>
           <button type="button" data-action="lcQuickDue" data-id="72">3天后</button>
           <button type="button" data-action="lcQuickDue" data-id="168">7天后</button>
           <button type="button" data-action="lcQuickDue" data-id="720">30天后</button>
         </div>`, 'lc-due-input', true)}
       ${fidFormRow('优先级', `<select class="fid-select" style="width:100%" name="priority">${fidOption([['normal', '普通'], ['high', '重点优先']], 'normal')}</select>`)}`,
      '保存跟进计划',
      { wide: true }
    );
    const pickBtn = $('#lc-followup-pick-btn');
    if (pickBtn) {
      pickBtn.addEventListener('click', () => {
        const curId = $('#lc-followup-customer')?.value || c.id;
        const items = list.map(x => {
          const g = window.WA_CRM_V2?.getGradeByIdentity?.(x) || '';
          return {
            id: x.id,
            name: x.name,
            phone: x.phone || '',
            email: x.email || '',
            accountName: account(x.account)?.name || '未绑号',
            closed: lcIsClosed(x),
            tier: g || '',
          };
        });
        if (typeof window.WA_CRM_V2?.openCustomerPicker === 'function') {
          window.WA_CRM_V2.openCustomerPicker({
            title: '选择跟进客户',
            subtitle: '按姓名、手机号、邮箱或归属号码搜索并点选目标客户',
            initialId: curId,
            items,
            onPick: picked => {
              const target = customer(picked.id);
              if (!target) return;
              const hid = $('#lc-followup-customer');
              const nm = $('#lc-followup-pick-name');
              const sub = $('#lc-followup-pick-sub');
              const tip = $('#lc-followup-closed-tip');
              if (hid) hid.value = target.id;
              if (nm) nm.textContent = target.name;
              if (sub) sub.textContent = pickerMeta(target);
              if (tip) tip.hidden = !lcIsClosed(target);
            },
          });
        }
      });
    }
  };

  function openTaskCompleteModal(taskId) {
    const t = data.tasks.find(x => x.id === taskId);
    if (!t || (!manager() && t.owner !== ui.persona)) return;
    const c = customer(t.customer);
    if (!c) return;
    if (t.done) {
      if (lcIsClosed(c)) lcReopenEngagement(c);
      t.done = false;
      c.followup = lcNextTask(c.id)?.due || t.due;
      lcLog(c.id, 'followup', `重新打开跟进待办：${t.title}`);
      persist();
      render();
      lcRefreshOpenDossier(c.id);
      toast('已重新打开该条跟进待办。');
      return;
    }
    fidForm(
      `完成跟进闭环 · ${c.name}`,
      'lc-complete-task',
      `<input type="hidden" name="taskId" value="${esc(t.id)}">
       <div class="lc-card-block" style="margin-bottom:14px;background:var(--color-surface-alt)">
         <strong style="font-size:13px">已完成事项：${esc(t.title)}</strong>
         <small style="display:block;margin-top:3px;color:var(--color-text-muted)">完成后必须二选一：安排下一次跟进，或明确结束跟进，客户不会悬空。</small>
       </div>
       ${fidFormRow('跟进结果', `<select class="fid-select" style="width:100%" name="outcome" required>
         ${fidOption(['客户已积极回复推进', '已发送资料/方案待看', '客户暂未回复需顺延追访', '客户提出价格/时效异议', '客户确认意向', '已确认下单', '明确无需求/暂缓'], '客户已积极回复推进')}
       </select>`, '', true)}
       ${fidFormRow('结果纪要', `<input class="fid-input" style="width:100%" name="outcomeNote" placeholder="选填：补充客户反馈细节，将自动写入互动轨迹">`)}
       ${lcTagDetails(c)}
       ${fidFormRow('后续安排', `<select class="fid-select" style="width:100%" name="nextAction" id="lc-complete-next">${fidOption([['next', '继续跟进：安排下一次提醒'], ['close', '结束跟进：不再提醒，客户再次来信时提示复联']], 'next')}</select>`, 'lc-complete-next', true)}
       <div class="lc-card-block" id="lc-complete-next-block" style="background:var(--color-surface-alt)">
         <div class="lc-qual-grid">
           <label class="lc-field full"><span>下次跟进事项</span><input class="fid-input" name="nextTitle" required value="跟进客户最新反馈"></label>
           <label class="lc-field"><span>下次提醒时间（${esc(window.WA_TZ?.shortLabel?.() || '本地')}）</span><input class="fid-input" type="datetime-local" id="lc-due-input" name="nextDue" value="${inputDate(new Date(Date.now() + 48 * 3600000).toISOString())}"></label>
           <label class="lc-field"><span>优先级</span><select class="fid-select" name="nextPriority">${fidOption([['normal', '普通'], ['high', '重点优先']], 'normal')}</select></label>
         </div>
       </div>
       <div class="lc-card-block" id="lc-complete-close-block" style="background:var(--color-surface-alt)" hidden>
         ${lcCloseChipsHTML('complete-')}
         <label class="lc-field full" style="margin-top:8px"><span>结束原因</span><input class="fid-input" id="lc-close-reason-input" name="closeReason" maxlength="80" placeholder="点选上方常用原因，或手填补充说明"></label>
       </div>`,
      '确认完成并闭环',
      { wide: true }
    );
  }

  function openCloseEngagement(id) {
    const c = customer(id);
    if (!c || !myCustomers().includes(c) || lcIsClosed(c)) return;
    const pendingCount = data.tasks.filter(t => t.customer === c.id && !t.done).length;
    fidForm(
      `结束跟进 · ${c.name}`,
      'lc-close-engagement',
      `<input type="hidden" name="customerId" value="${esc(c.id)}">
       <p class="fid-field-help" style="margin:0 0 12px">结束后不再提醒跟进${pendingCount ? `，该客户名下 ${pendingCount} 条未完成待办会自动结清` : ''}。聊天、备注与轨迹全部保留；客户再次来信时会提示「复联待处理」，可随时重新跟进。</p>
       ${lcCloseChipsHTML('close-')}
       ${fidFormRow('结束原因', `<input class="fid-input" style="width:100%" id="lc-close-reason-input" name="closeReason" required maxlength="80" placeholder="点选上方常用原因，或手填补充说明">`, '', true)}
       ${lcTagDetails(c)}`,
      '确认结束跟进',
      { wide: true }
    );
  }

  function openSnoozeForm(c, due, heading = '安排跟进') {
    const existing = lcNextTask(c.id);
    const tzName = window.WA_TZ?.label?.() || '当前时区';
    const tzAbbr = window.WA_TZ?.abbr?.() || '';
    const presetTitle = existing?.title && existing.title !== '跟进客户' ? existing.title : '';
    fidForm(`${heading} · ${c.name}`, 'lc-snooze', `<input type="hidden" name="customer" value="${esc(c.id)}">
      ${fidFormRow('跟进日期', `<input class="fid-input" style="width:100%" type="date" name="due" required value="${esc(due)}" min="${lcLocalDateStr()}"><span class="fid-field-help">按 ${esc(tzName)}${tzAbbr ? `（${esc(tzAbbr)}）` : ''} 排期</span>`, '', true)}
      ${fidFormRow('跟进内容', `<input class="fid-input" style="width:100%" name="title" required maxlength="100" value="${esc(presetTitle)}" placeholder="输入要跟进的具体内容，如：确认报价反馈 / 跟进付款进度">`, '', true)}`, '确定安排');
    const titleInput = $('#lc-snooze-form input[name="title"]');
    if (titleInput) {
      titleInput.focus();
      if (presetTitle) titleInput.select();
    }
  }
  // New customers join the engagement loop with optional name (defaults to formatted phone), dial-code formatting, and OpenWA check.
  const LC_COUNTRY_OPTIONS = [
    ...LC_DIAL_CODES.filter(z => z.country !== 'OTHER').map(z => [z.country, z.label.replace(/\s*\+\d+$/, '')]),
    ['OTHER', '其他地区'],
  ];
  const LC_LANG_ALIASES = {
    en: '', english: '', 英语: '', 英文: '',
    es: '西班牙语', spanish: '西班牙语', español: '西班牙语', 西班牙语: '西班牙语',
    pt: '葡萄牙语', portuguese: '葡萄牙语', português: '葡萄牙语', 葡萄牙语: '葡萄牙语',
    fr: '法语', french: '法语', français: '法语', 法语: '法语',
    de: '德语', german: '德语', deutsch: '德语', 德语: '德语',
    it: '意大利语', italian: '意大利语', 意大利语: '意大利语',
    ar: '阿拉伯语', arabic: '阿拉伯语', 阿拉伯语: '阿拉伯语',
    ru: '俄语', russian: '俄语', 俄语: '俄语',
    ja: '日语', japanese: '日语', 日语: '日语',
    ko: '韩语', korean: '韩语', 韩语: '韩语',
    vi: '越南语', vietnamese: '越南语', 越南语: '越南语',
    id: '印尼语', indonesian: '印尼语', 印尼语: '印尼语',
    zh: '中文', chinese: '中文', 中文: '中文',
  };
  function lcResolveCountryCode(rawCountry, rawState) {
    const st = String(rawState || '').trim().toUpperCase();
    if (st === 'PR' || /puerto\s*rico|波多黎各/i.test(String(rawState || ''))) return 'PR';
    const raw = String(rawCountry || '').trim();
    if (!raw) return '';
    if (/puerto\s*rico|波多黎各/i.test(raw)) return 'PR';
    const paren = raw.match(/\(([A-Z]{2})\)/i);
    const code = (paren ? paren[1] : raw).trim().toUpperCase();
    if (LC_COUNTRY_OPTIONS.some(([c]) => c === code)) return code;
    const byName = { 'UNITED STATES': 'US', USA: 'US', CANADA: 'CA', 'UNITED KINGDOM': 'GB', UK: 'GB', AUSTRALIA: 'AU', GERMANY: 'DE', FRANCE: 'FR', SPAIN: 'ES', ITALY: 'IT', NETHERLANDS: 'NL', MEXICO: 'MX', BRAZIL: 'BR', COLOMBIA: 'CO', CHILE: 'CL', UAE: 'AE', 'SAUDI ARABIA': 'SA', SINGAPORE: 'SG', MALAYSIA: 'MY', JAPAN: 'JP', KOREA: 'KR', 'SOUTH KOREA': 'KR', 'HONG KONG': 'HK', TAIWAN: 'TW', CHINA: 'CN' };
    return byName[code] || '';
  }
  function lcParseDeepLink(searchStr, hashStr, pathnameStr = '') {
    let qs = '';
    const h = String(hashStr || '');
    const pn = String(pathnameStr || '');
    const isNewCustomerPath = pn === '/new-customer';
    if (/^#new-customer\?/i.test(h)) qs = h.slice('#new-customer?'.length);
    else if (String(searchStr || '').length > 1) qs = String(searchStr).replace(/^\?/, '');
    if (!qs) return null;
    const p = new URLSearchParams(qs);
    const get = (...keys) => {
      for (const k of keys) {
        const v = p.get(k);
        if (v !== null && v.trim() !== '') return v.trim();
      }
      return '';
    };
    const action = get('action').toLowerCase();
    const rawPhone = get('phone', 'tel', 'whatsapp', 'mobile');
    if (!isNewCustomerPath && action !== 'new-customer' && !/^#new-customer\?/i.test(h) && !rawPhone) return null;

    const first = get('firstName', 'first_name');
    const last = get('lastName', 'last_name');
    const name = (get('name', 'customerName', 'customer_name') || [first, last].filter(Boolean).join(' ')).slice(0, 50);
    const state = get('state', 'province', 'region');
    const city = get('city').slice(0, 60);
    const address = get('address', 'shippingAddress', 'shipping_address').slice(0, 240);
    const email = get('email', 'customerEmail').slice(0, 120);
    const store = get('store', 'domain', 'shop').slice(0, 80);
    const campaign = get('campaign', 'utm_campaign').slice(0, 120);
    const ad = get('ad', 'ad_name', 'utm_content').slice(0, 120);
    const order = get('order', 'orderNumber', 'order_number', 'checkoutId', 'checkout_id').slice(0, 48);
    const amount = get('amount', 'total', 'totalPrice').slice(0, 24);
    const currency = get('currency').toUpperCase().slice(0, 12) || (amount ? 'USD' : '');
    const rawEvent = get('event', 'type').toLowerCase();
    const event = /abandon|checkout/.test(rawEvent) ? 'abandoned_checkout' : /paid/.test(rawEvent) ? 'order_paid' : /order/.test(rawEvent) || order ? 'order_created' : '';
    const checkoutUrlRaw = get('checkoutUrl', 'checkout_url');
    const checkoutUrl = /^https?:\/\/\S+$/i.test(checkoutUrlRaw) ? checkoutUrlRaw.slice(0, 500) : '';
    const tags = get('tags').split(/[,，]/).map(s => s.trim().slice(0, 30)).filter(Boolean).slice(0, 8);
    const cleanJumpToken = (raw, max = 120) => {
      const s = String(raw || '').trim();
      if (!s || /\{\{[^}]+\}\}/.test(s) || /^(site_source_name|placement|campaign\.name|campaign\.id|adset\.name|ad\.name|ad\.id|\(none\)|\(not set\)|null|undefined)$/i.test(s)) return '';
      return s.slice(0, max);
    };
    const resolveJumpSource = (rawSrc, placementRaw, mediumRaw, storeDom) => {
      const pl = cleanJumpToken(placementRaw, 120).toLowerCase();
      const sRaw = cleanJumpToken(rawSrc, 80);
      const s = sRaw.toLowerCase();
      const med = cleanJumpToken(mediumRaw, 60).toLowerCase();
      const isPaid = /\b(paid|cpc|ppc|cpm|ads?|paidsocial|paid_social|ctwa)\b/.test(med);
      if (pl && /(instagram|ig_reels|ig_story|ig_stories|ig_feed|ig_post|ig_ad|ig_explore|\big\b)/.test(pl)) return 'Instagram 广告';
      if (s) {
        const host = s.replace(/^https?:\/\//, '').split('/')[0].replace(/^www\./, '');
        const sd = String(storeDom || '').trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0].replace(/^www\./, '');
        if ((sd && (host === sd || host.endsWith('.' + sd))) || /^(vialcove[a-z0-9-]*|sarnovea|rovkazar|lumornea|korgavex|dalhoben)\.com$/.test(host)) return '';
        if (/^(ig|instagram|ig_ad|instagram_ad)$/i.test(s) || /(^|\.)instagram\.com$|^ig\.me$|instagram/.test(s)) return 'Instagram 广告';
        if (/^(fb|facebook|fb_ad|facebook_ad|meta|an)$/i.test(s) || /(^|\.)facebook\.com$|^fb\.me$|facebook/.test(s)) return 'Facebook 广告';
        if (/^(tt|tiktok)$/i.test(s) || /tiktok\.com/.test(s)) return 'TikTok 广告';
        if (/^google$/i.test(s) || /(^|\.)google\.[a-z.]+$|googlequicksearchbox/.test(s)) return isPaid ? 'Google 广告' : 'Google 搜索';
        if (/^(yt|youtube)$/i.test(s) || /youtube\.com|youtu\.be/.test(s)) return 'YouTube';
        if (/^(email|mail|newsletter|klaviyo|mailchimp)$/i.test(s) || /android\.gm$|mail\.google\.com/.test(s)) return '邮件营销';
        if (/^(direct|organic|none|website|web|shop|store|shopify|woocommerce|独立站)$/i.test(s)) return '';
        return sRaw.slice(0, 40);
      }
      if (pl && /(facebook|fb_reels|fb_feed|fb_story|marketplace|messenger)/.test(pl)) return 'Facebook 广告';
      if (isPaid) return '广告投流';
      return '';
    };
    const rawSource = get('source', 'utm_source');
    const placement = cleanJumpToken(get('placement'), 120);
    const medium = cleanJumpToken(get('medium', 'utm_medium'), 60);
    const resolvedSource = resolveJumpSource(rawSource, placement, medium, store);
    const hasExplicitSource = Boolean(resolvedSource);
    const source = resolvedSource || '独立站';
    const rawLang = get('language', 'lang');
    const mappedLang = Object.hasOwn(LC_LANG_ALIASES, rawLang.toLowerCase()) ? LC_LANG_ALIASES[rawLang.toLowerCase()] : rawLang;
    let langAllowed = false;
    try { langAllowed = typeof AI_CUSTOMER_LANGUAGES !== 'undefined' && AI_CUSTOMER_LANGUAGES.includes(mappedLang); } catch {}
    const language = langAllowed || mappedLang === 'none' ? mappedLang : '';
    const countryHint = lcResolveCountryCode(get('country'), state);

    const hadRawPlus = /(?:^|&)(?:phone|tel|whatsapp|mobile)=\+/i.test(qs);
    const parsedPhone = lcParseDeepLinkPhone(rawPhone, { countryHint, hadRawPlus });
    const dialId = parsedPhone.dialId;
    const localPhone = parsedPhone.localPhone;
    const e164Digits = parsedPhone.e164Digits;
    const country = countryHint || lcDialSpec(dialId).country || 'US';
    const explicitDemand = get('demand', 'note', 'notes');
    const autoDemandParts = [];
    if (order) autoDemandParts.push(`${event === 'abandoned_checkout' ? '弃单' : '订单'} ${order}`);
    if (amount) autoDemandParts.push(`${currency || 'USD'} ${amount}`);
    if (city || state) autoDemandParts.push([city, state].filter(Boolean).join(', '));
    const demand = (explicitDemand || autoDemandParts.join(' · ')).slice(0, 300);

    return {
      fromDeepLink: true,
      rawPhone, dialId, localPhone, e164Digits, name, country, city, state, address,
      email, store, campaign, ad, order, amount, currency, event, checkoutUrl, tags,
      source, hasExplicitSource, placement, medium, language, demand,
      account: get('account'),
      waPhone: get('waPhone', 'wa_phone', 'staffPhone'),
    };
  }
  function openLifecycleCustomerForm(prefill = null) {
    const accounts = myAccounts();
    if (!accounts.length) return toast('请先添加账号。');
    const pf = prefill && typeof prefill === 'object' && prefill.fromDeepLink ? prefill : null;
    const chosenDial = pf?.dialId && LC_DIAL_CODES.some(z => z.id === pf.dialId) ? pf.dialId : 'US';
    const chosenCountry = pf?.country && LC_COUNTRY_OPTIONS.some(([c]) => c === pf.country) ? pf.country : (lcDialSpec(chosenDial).country || 'US');
    const waDigitsHint = pf?.waPhone ? fidPhoneDigits(pf.waPhone) : '';
    const chosenAcc = (pf?.account && accounts.find(a => a.id === pf.account))
      || (waDigitsHint && accounts.find(a => fidPhoneDigits(a.number || '') === waDigitsHint))
      || accounts.find(a => a.state === 'online')
      || accounts[0];
    const sourceList = pf?.source && !LC_SOURCES.includes(pf.source) ? [pf.source, ...LC_SOURCES] : LC_SOURCES;
    const chosenSource = pf?.source || '广告投流';
    const chosenLang = pf?.language || '';
    const dialOptions = LC_DIAL_CODES.map(z => option(z.id, z.short, chosenDial)).join('');
    const prefillMeta = pf
      ? JSON.stringify({
          fromDeepLink: true,
          city: pf.city || '', state: pf.state || '', address: pf.address || '', email: pf.email || '',
          store: pf.store || '', source: pf.source || '', campaign: pf.campaign || '', ad: pf.ad || '',
          order: pf.order || '', amount: pf.amount || '', currency: pf.currency || '',
          event: pf.event || '', checkoutUrl: pf.checkoutUrl || '', tags: pf.tags || [],
        })
      : '';
    const prefillBanner = pf
      ? `<div class="lc-prefill-banner">${icon('Link')}<span>已从独立站预填客户资料${pf.order ? `（${pf.event === 'abandoned_checkout' ? '弃单' : '订单'} ${esc(pf.order)}${pf.amount ? ` · ${esc(pf.currency || 'USD')} ${esc(pf.amount)}` : ''}）` : ''}，等待下方 WhatsApp 核验通过后直接点击「创建」即可。</span></div>`
      : '';
    const phoneControl = `<div class="lc-phone-field">
      <div class="lc-phone-row">
        <select class="fid-select lc-dial-select" name="dialCode" aria-label="国际电话区号">${dialOptions}</select>
        <input class="fid-input lc-phone-input" name="phone" required maxlength="24" autocomplete="off" value="${esc(pf?.localPhone || '')}" placeholder="${esc(lcDialSpec(chosenDial).placeholder)}" data-lc-phone-input="1">
      </div>
      <input type="hidden" name="verifiedChat" value="">
      <input type="hidden" name="verifiedDigits" value="">
      <input type="hidden" name="prefillMeta" value="${esc(prefillMeta)}">
      <div class="lc-wa-check-result" id="lc-wa-check-result" hidden aria-live="polite"></div>
    </div>`;
    fidForm(
      '新增 WhatsApp 客户档案',
      'lc-new-customer',
      `${prefillBanner}
       ${fidFormRow('客户称呼', `<input class="fid-input" style="width:100%" name="name" maxlength="50" value="${esc(pf?.name || '')}" placeholder="选填，留空则默认使用手机号">`)}
       ${fidFormRow('WhatsApp 号', phoneControl, '', true)}
       ${fidFormRow('归属接待号', `<select class="fid-select" style="width:100%" name="account">${accounts.map(a => option(a.id, `${a.name}${a.state === 'online' ? '' : '（未在线）'}`, chosenAcc.id)).join('')}</select>`)}
       ${fidFormRow('沟通语言', `<select class="fid-select" style="width:100%" name="language">${fidOption([['', '英语（默认）'], ...AI_CUSTOMER_LANGUAGES.map(language => [language, language]), ['none', '不翻译（发原文）']], chosenLang)}</select>`)}
       ${fidFormRow('国家地区', `<select class="fid-select" style="width:100%" name="country">${fidOption(LC_COUNTRY_OPTIONS, chosenCountry)}</select>`)}
       ${fidFormRow('来源渠道', `<select class="fid-select" style="width:100%" name="source">${fidOption(sourceList, chosenSource)}</select>`)}
       ${fidFormRow('初步需求', `<input class="fid-input" style="width:100%" name="demand" value="${esc(pf?.demand || '')}" placeholder="记录客户首句来意或咨询重点">`)}`,
      '创建并纳入跟进闭环',
      { wide: true }
    );
    const form = $('#lc-new-customer-form');
    if (form && pf?.localPhone) {
      const pi = form.elements.phone;
      if (pi) {
        pi.dataset.lcPrevVal = pf.localPhone;
        pi.dataset.lcPrevDigits = String(pf.localPhone).replace(/\D/g, '');
      }
    }
    lcSyncNewCustomerSubmit(form);
    if (form && pf?.localPhone) {
      lcScheduleWaCheck(form, true);
    } else {
      form?.elements?.phone?.focus();
    }
    // Also run CRM lookup for all deep-link opens: (1) auto-redirect if an existing @lid / legacy chat is already in inbox,
    // (2) backfill attribution source/campaign/ad from crm.db when deep-link omitted an explicit source.
    if (form && pf && (pf.e164Digits || pf.rawPhone || pf.email) && typeof window.WA_CRM_V2?.lookupByIdentity === 'function') {
      const srcSel = form.elements.source;
      if (srcSel && !pf.hasExplicitSource) {
        srcSel.addEventListener('change', () => { srcSel.dataset.lcUserEdited = '1'; }, { once: true });
      }
      Promise.resolve(window.WA_CRM_V2.lookupByIdentity({
        phone: pf.e164Digits ? '+' + pf.e164Digits : (pf.rawPhone || ''),
        email: pf.email || '',
      }))
        .then(c => {
          if (!c || !form.isConnected || !$('#dialog')?.open) return;
          // If user hasn't manually edited the phone, auto-open existing inbox thread matched by CRM touchpoint / _crmId
          if (form.dataset.lcPhoneUserEdited !== '1') {
            const mySite = String(window.WA_SITE?.site || window.WA_SITE?.user?.site || '').trim().toLowerCase();
            const tps = Array.isArray(c.waTouchpoints) ? c.waTouchpoints : [];
            const myTp = mySite ? tps.find(w => String(w?.siteId || w?.site_id || '').toLowerCase() === mySite) : null;
            const existing = lcFindExistingCustomer({
              e164Digits: pf.e164Digits,
              email: pf.email,
              crmId: c.id || '',
              waChatId: myTp?.waChatId || myTp?.wa_chat_id || '',
              legacyCustomerId: myTp?.legacyCustomerId || myTp?.legacy_customer_id || '',
              account: pf.account,
              waPhone: pf.waPhone,
            });
            if (existing) {
              lcOpenExistingDeepLink(existing, pf, { form });
              return;
            }
          }
          if (pf.hasExplicitSource) return;
          const attr = c.attribution || null;
          const ch = String(c.sourceChannel || attr?.channel || '').trim();
          if (ch && srcSel && !srcSel.dataset.lcUserEdited && srcSel.value === '独立站') {
            if (![...srcSel.options].some(o => o.value === ch)) {
              const opt = document.createElement('option');
              opt.value = ch;
              opt.textContent = ch;
              srcSel.insertBefore(opt, srcSel.firstChild);
            }
            srcSel.value = ch;
          }
          if (form.elements.prefillMeta?.value && (ch || attr?.campaign || attr?.creative)) {
            try {
              const pm = JSON.parse(form.elements.prefillMeta.value);
              if (ch && (!pm.source || pm.source === '独立站')) pm.source = ch;
              if (attr?.campaign && !pm.campaign) pm.campaign = attr.campaign;
              if (attr?.creative && !pm.ad) pm.ad = attr.creative;
              form.elements.prefillMeta.value = JSON.stringify(pm);
            } catch {}
          }
        })
        .catch(() => {});
    }
  }

  // ============================================================================
  // Register engagement actions & form submissions
  // ============================================================================
  Object.assign(fidActions, {
    lcDossierTab: (id, btn) => {
      lcState.dossierTab = id;
      const cid = btn?.dataset?.customer || ui.customer;
      lcRefreshOpenDossier(cid);
    },
    lcTimelineFilter: (id, btn) => {
      lcState.timelineFilter = id;
      lcRefreshOpenDossier(btn?.dataset?.customer || ui.customer);
    },
    // Order tracking tab: remove an order at once; the toast offers to put it back.
    lcOrderRemove: (id, btn) => {
      const c = customer(btn?.dataset?.customer);
      const o = lcOrders(c).find(x => x.id === id);
      if (!o || !myCustomers().includes(c)) return;
      const apply = (orders, text) => {
        c.orders = orders;
        lcLog(c.id, 'order', text);
        persist();
        render();
        lcRefreshOpenDossier(c.id);
      };
      apply(lcOrders(c).filter(x => x !== o), `删除订单记录 ${o.number}`);
      toast(`已删除订单 ${o.number}。`, () => apply([...lcOrders(c), o], `恢复订单记录 ${o.number}`));
    },
    // Order tracking tab: the two step buttons of an order. Shipping only moves one step forward
    // (LC_SHIPPING_NEXT) or to `problem`, and only while the order is not delivered. Each step adds an
    // entry to the order's history; the toast offers undo, which takes that entry away again.
    lcOrderShipping: (id, btn) => {
      const c = customer(btn?.dataset?.customer);
      const o = lcOrders(c).find(x => x.id === id);
      if (!o || !myCustomers().includes(c)) return;
      const before = lcShipping(o.shipping);
      const next = lcShipping(btn.dataset.shipping);
      const forward = LC_SHIPPING_NEXT[before[0]];
      if (!forward || (next[0] !== forward && next[0] !== 'problem')) return;
      const history = lcOrderHistory(o);
      const apply = (status, entries, text) => {
        o.shipping = status;
        o.history = entries;
        lcLog(c.id, 'order', text);
        persist();
        render();
        lcRefreshOpenDossier(c.id);
      };
      apply(next[0], [...history, { shipping: next[0], at: new Date().toISOString() }], `订单 ${o.number} 物流状态：${before[1]} → ${next[1]}`);
      toast(`订单 ${o.number} 已标记为「${next[1]}」。`, () => apply(before[0], history, `撤销：订单 ${o.number} 物流状态恢复为${before[1]}`));
    },
    // Order tracking tab: take back the latest step of an order, at any time. The newest entry of its
    // history is removed and the order returns to the step before — also from `delivered` or `problem`.
    // The first entry (the order being placed) is never taken back; removing the order does that.
    lcOrderUndo: (id, btn) => {
      const c = customer(btn?.dataset?.customer);
      const o = lcOrders(c).find(x => x.id === id);
      if (!o || !myCustomers().includes(c)) return;
      const history = lcOrderHistory(o);
      if (history.length < 2) return;
      const back = lcShipping(history[history.length - 2].shipping);
      o.history = history.slice(0, -1);
      o.shipping = back[0];
      lcLog(c.id, 'order', `撤销：订单 ${o.number} 物流状态恢复为${back[1]}`);
      persist();
      render();
      lcRefreshOpenDossier(c.id);
      toast(`已撤销订单 ${o.number} 的上一步，当前为「${back[1]}」。`);
    },
    // Order tracking tab: open or close an order block. Blocks are collapsed by default; which ones are
    // open is view state only (kept while the page is open, never saved). The drawer is re-rendered, so
    // the focus is put back on the button that was used.
    lcOrderToggle: (id, btn) => {
      lcState.orderOpen = lcState.orderOpen.includes(id) ? lcState.orderOpen.filter(x => x !== id) : [...lcState.orderOpen, id];
      lcRefreshOpenDossier(btn?.dataset?.customer || ui.customer);
      [...document.querySelectorAll('#dialog [data-action="lcOrderToggle"]')].find(b => b.dataset.id === id)?.focus({ preventScroll: true });
    },
    lcFollowTab: id => {
      lcState.followTab = id;
      ui.pages.followups = 0;
      if (window.WA_ROUTER) window.WA_ROUTER.push(window.WA_ROUTER.build('agent.followups', { tab: id }), { silent: true });
      render();
    },
    fidTasks: () => {
      const bell = document.querySelector('#app-shell .fid-notify');
      if (bell && typeof window.WA_CRM_V2?.toggleBellPopover === 'function') {
        window.WA_CRM_V2.toggleBellPopover(bell);
        return;
      }
      lcState.followTab = 'todo'; ui.taskFilter = 'pending'; ui.pages.followups = 0; navigate('followups');
    },
    // A status chip of the dashboard → the customer list, filtered by that status.
    lcJumpSignal: id => { lcState.customerHealthFilter = id; ui.pages.customers = 0; navigate('customers'); },
    // Chat strip → follow-up centre, on this customer's row: the earliest unfinished to-do if the viewer
    // has one for the customer, or the customer among the ended follow-ups. The row stays highlighted until
    // the follow-up centre is left (see the render wrapper). A customer in follow-up without such a to-do has
    // no row there: the form that plans a follow-up opens instead.
    lcTrackFollow: id => {
      const c = customer(id);
      if (!c || !myCustomers().includes(c)) return;
      const h = lcHealth(c);
      const task = !h.closed && h.nextTask && myTasks().includes(h.nextTask) ? h.nextTask : null;
      if (!h.closed && !task) return openFollowup(c.id);
      if (!lcHasFollowTags(c)) lcState.followTags = [];
      lcState.followTab = h.closed ? 'closed' : 'todo';
      if (task) ui.taskFilter = 'pending';
      lcState.followFocus = { customer: c.id, task: task ? task.id : null, placed: false };
      ui.pages.followups = 0;
      navigate('followups');
      $('#view .lc-row-focus')?.scrollIntoView({ block: 'center' });
    },
    lcCloseOpen: id => openCloseEngagement(id),
    lcFollowTagFilter: () => fidOpenTagPicker('按标签筛选跟进', 'lc-follow-tag-filter', lcState.followTags, { submit: '筛选' }),
    lcFollowTagClear: () => { lcState.followTags = []; ui.pages.followups = 0; render(); },
    lcCustomerTier: id => { lcState.customerTier = id; ui.selected.clear(); ui.pages.customers = 0; render(); },
    lcCustomerStatusFilter: id => { lcState.customerStatus = id; ui.selected.clear(); ui.pages.customers = 0; render(); },
    taskDone: id => openTaskCompleteModal(id),
    // A to-do is removed by hand, after a confirmation. What the customer shows as the next follow-up follows
    // the to-dos that are left, and the removal is noted in the customer's history.
    lcTaskDelete: id => {
      const t = data.tasks.find(x => x.id === id);
      if (!t) return;
      fidConfirm('删除待办', `删除待办「${t.title}」？删除后不能恢复。`, 'lcTaskDeleteDo', id);
    },
    lcTaskDeleteDo: id => {
      const t = data.tasks.find(x => x.id === id);
      if (!t) return;
      const c = customer(t.customer);
      data.tasks = data.tasks.filter(x => x !== t);
      if (c) {
        c.followup = lcNextTask(c.id)?.due || null;
        lcLog(c.id, 'followup', `删除待办「${t.title}」`);
      }
      persist();
      close();
      render();
      toast('待办已删除。');
    },
    // A follow-up that was ended by hand is removed by hand, after a confirmation: the customer leaves the list of
    // ended follow-ups and shows no follow-up information again, as if none had been made. To-dos that were
    // finished stay among the finished to-dos, and the removal is noted in the customer's history.
    lcClosedRemove: id => {
      const c = customer(id);
      if (!c || !lcIsClosed(c) || !myCustomers().includes(c)) return;
      fidConfirm('移除已结束的跟进', `把 ${c.name} 从「已结束跟进」中移除？移除后该客户不再显示跟进信息，之后仍可重新安排跟进。`, 'lcClosedRemoveDo', id);
    },
    lcClosedRemoveDo: id => {
      const c = customer(id);
      if (!c || !lcIsClosed(c) || !myCustomers().includes(c)) return;
      const reason = c.closedReason;
      c.engagement = 'open';
      delete c.closedReason;
      delete c.closedAt;
      lcLog(c.id, 'followup', `移除已结束的跟进${reason ? `（结束原因：${reason}）` : ''}`);
      persist();
      close();
      render();
      toast('已移除，该客户不再显示跟进信息。');
    },
    followup: id => openFollowup(id),
    newTask: () => openFollowup(),
    addCustomer: () => openLifecycleCustomerForm(),
    lcAckReply: id => lcAckReply(id),
    fidClearAllUnread: () => {
      const list = filteredConversations().filter(c => c.unread > 0);
      if (!list.length) return;
      const before = list.map(c => [c, c.unread]);
      for (const c of list) {
        c.unread = 0;
        if (c.lastReaction?.unread) c.lastReaction = { ...c.lastReaction, unread: false };
      }
      persist();
      render();
      toast(`已清空 ${list.length} 个可见会话的本地未读（不影响手机 WhatsApp）。`, () => {
        for (const [c, n] of before) c.unread = n;
        persist();
        render();
      });
    },
    profile: (id, btn) => openProfile(id, btn?.dataset?.tab || ''),
    profileNote: id => openProfile(id, 'notes'),
    star: id => {
      const c = customer(id);
      if (!c) return;
      c.star = !c.star;
      persist();
      render();
      lcRefreshOpenDossier(id);
    },
    lcSnooze: (kind, btn) => {
      const c = customer(btn?.dataset?.customer || ui.customer);
      if (!c || !myCustomers().includes(c)) return;
      const due = lcSnoozeDate(kind);
      const existing = lcNextTask(c.id);
      const labels = { tomorrow: '明天跟进', '3days': '3 天后跟进', nextMonday: '下周一跟进' };
      openSnoozeForm(c, due, existing ? '顺延跟进' : (labels[kind] || '安排跟进'));
    },
    lcSnoozePick: id => {
      const c = customer(id);
      if (!c || !myCustomers().includes(c)) return;
      openSnoozeForm(c, lcSnoozeDate('tomorrow'), '自选日期跟进');
    },
    lcWakeAction: kind => {
      if (kind === 'followup') {
        ui.conversationFilter = 'followup';
        if (ui.view !== 'inbox') navigate('inbox');
        else render();
      } else {
        lcState.followTab = 'closed';
        navigate('followups');
      }
    },
    lcWakeDismiss: () => {
      lcState.wakeDismissed = true;
      render();
    },
    saveNote: (id, btn) => {
      const c = customer(id);
      if (!c || !myCustomers().includes(c)) return;
      const field = btn?.closest('.customer-profile')?.querySelector('.profile-note');
      if (!field) return;
      c.notes = field.value;
      delete ui.noteDrafts[c.id];
      lcLog(c.id, 'profile', '更新客户备注');
      persist();
      render();
      lcRefreshOpenDossier(c.id);
      toast('客户备注已保存。');
    },
    removeTag: (id, btn) => {
      const c = customer(btn?.dataset?.customer), removed = tag(id);
      if (!c || !myCustomers().includes(c)) return;
      c.tags = c.tags.filter(t => t !== id);
      lcLog(c.id, 'profile', `移除标签「${removed?.name || ''}」`);
      persist();
      render();
      lcRefreshOpenDossier(c.id);
      if (removed && typeof openwaSyncChatLabels === 'function') {
        openwaSyncChatLabels([{ c, added: [], removed: [removed] }], { silent: true });
      }
      toast(`已移除标签「${removed?.name || ''}」。`, () => {
        if (!c.tags.includes(id)) c.tags.push(id);
        lcLog(c.id, 'profile', `撤销移除标签「${removed?.name || ''}」`);
        persist();
        render();
        lcRefreshOpenDossier(c.id);
        if (removed && typeof openwaSyncChatLabels === 'function') {
          openwaSyncChatLabels([{ c, added: [removed], removed: [] }], { silent: true });
        }
      });
    },
    lcQuickDue: hours => {
      const input = $('#lc-due-input');
      if (input) input.value = inputDate(new Date(Date.now() + Number(hours) * 3600000).toISOString());
    },
    lcOpenDupCustomer: id => {
      const c = customer(id);
      if (!c || !myCustomers().includes(c)) return;
      fid.waTab = 'chat';
      fid.chatOpen = true;
      ui.customer = c.id;
      ui.query = '';
      ui.conversationFilter = 'all';
      if (ui.account !== 'all' && c.account !== ui.account) ui.account = 'all';
      ui.mobileChat = true;
      const wasUnread = Number(c.unread) > 0;
      c.unread = 0;
      if (c.lastReaction?.unread) c.lastReaction = { ...c.lastReaction, unread: false };
      ui.profileTab = 'details';
      if ($('#dialog')?.open) close();
      persist();
      if (wasUnread && typeof openwaSetReadState === 'function') openwaSetReadState(c, false, { silent: true });
      if (ui.view !== 'inbox') navigate('inbox');
      else render();
      requestAnimationFrame(() => document.querySelector('.conversation.selected')?.scrollIntoView({ block: 'nearest' }));
    },
  });

  Object.assign(fidForms, {
    'lc-qual-form': (f, v) => {
      const c = customer(v('customerId'));
      if (!c) return;
      c.intentLevel = v('intentLevel');
      Object.assign(c.qualification, {
        demand: v('demand'),
        volume: v('volume'),
        deliveryRegion: v('deliveryRegion'),
        commWindow: v('commWindow'),
        objection: v('objection'),
      });
      lcLog(c.id, 'profile', `更新客户需求画像（意向度：${c.intentLevel || '未选择'}${c.qualification.volume ? ' · 规模：' + c.qualification.volume : ''}）`);
      persist();
      render();
      openProfile(c.id, 'overview');
      toast('客户需求画像已保存并写入轨迹。');
    },

    'lc-order-form': (f, v) => {
      const c = customer(v('customerId'));
      if (!c || !myCustomers().includes(c)) return;
      const number = v('number');
      const placed = new Date(lcParseDateTimeInput(v('placedAt')));
      if (!number) return error('请填写订单号。');
      if (Number.isNaN(placed.getTime())) return error('请填写有效的下单时间。');
      if (placed.getTime() > Date.now()) return error('下单时间不能晚于当前时间。');
      if (lcOrders(c).some(o => o.number === number)) return error(`该客户已登记订单号 ${number}。`);
      // Adding an order is a step of its own: a new order always starts at the first step of the shipping
      // path, and that step, at the time the order was placed, is the first entry of its history.
      const placedAt = placed.toISOString();
      c.orders = [{ id: nextId('ord'), number, placedAt, shipping: 'pending', history: [{ shipping: 'pending', at: placedAt }] }, ...lcOrders(c)];
      lcLog(c.id, 'order', `登记订单 ${number}（下单时间 ${fidDate(placedAt)}）`);
      persist();
      render();
      lcRefreshOpenDossier(c.id);
      toast(`订单 ${number} 已登记。`);
    },

    'lc-followup-form': (f, v) => {
      const c = customer(v('customer'));
      if (!c || !v('title') || !v('due')) return error('请填写完整的客户、事项和计划时间。');
      const due = new Date(lcParseDateTimeInput(v('due')));
      if (Number.isNaN(due.getTime())) return error('请填写有效的跟进时间。');
      if (lcIsClosed(c)) lcReopenEngagement(c);
      lcCreateTask({
        customerId: c.id,
        title: v('title'),
        dueIso: due.toISOString(),
        priority: v('priority') || 'normal',
      });
      lcLog(c.id, 'followup', `安排跟进待办：${v('title')}（${dateLabel(due.toISOString())}）`);
      persist();
      close();
      render();
      toast('跟进计划已建立，跟进状态已更新。');
    },

    'lc-snooze-form': (f, v) => {
      const c = customer(v('customer'));
      const due = v('due');
      if (!c || !LC_PURE_DATE.test(due)) return error('请选择有效的跟进日期。');
      const title = v('title');
      if (!title) return error('请输入要跟进的内容。');
      const now = lcScheduledNow(c);
      const existing = lcNextTask(c.id);
      if (existing) {
        const prevDue = existing.due, prevTitle = existing.title, prevScheduled = existing.scheduledAt, prevFollow = c.followup;
        existing.due = due;
        existing.title = title;
        existing.scheduledAt = now;
        c.followup = lcNextTask(c.id)?.due || due;
        lcLog(c.id, 'followup', `更新跟进：${title}（${dateLabel(due)}）`);
        persist();
        close();
        render();
        toast(`已安排 ${dateLabel(due)} 跟进：${title}`, () => {
          existing.due = prevDue;
          existing.title = prevTitle;
          existing.scheduledAt = prevScheduled;
          c.followup = prevFollow;
          persist();
          render();
          toast('已撤销本次修改。');
        });
      } else {
        if (lcIsClosed(c)) lcReopenEngagement(c);
        const created = lcCreateTask({ customerId: c.id, title, dueIso: due, scheduledAt: now });
        lcLog(c.id, 'followup', `安排跟进：${title}（${dateLabel(due)}）`);
        persist();
        close();
        render();
        toast(`已安排 ${dateLabel(due)} 跟进：${title}`, () => {
          data.tasks = data.tasks.filter(t => t !== created);
          c.followup = lcNextTask(c.id)?.due || null;
          persist();
          render();
          toast('已撤销本次跟进。');
        });
      }
    },

    'lc-complete-task-form': (f, v) => {
      const t = data.tasks.find(x => x.id === v('taskId'));
      if (!t) return;
      const c = customer(t.customer);
      if (!c) return;
      const closing = v('nextAction') === 'close';
      const due = new Date(lcParseDateTimeInput(v('nextDue')));
      if (closing && !v('closeReason')) return error('请填写结束跟进的原因。');
      if (!closing && (!v('nextTitle') || Number.isNaN(due.getTime()))) return error('请填写下次跟进事项和提醒时间，或选择结束跟进。');
      t.done = true;
      t.outcome = v('outcome') + (v('outcomeNote') ? ' — ' + v('outcomeNote') : '');
      t.completedAt = new Date().toISOString();
      lcLog(c.id, 'followup', `完成跟进「${t.title}」· 结果：${t.outcome}`);
      lcApplyFormTags(c, f);
      if (closing) {
        if (v('syncStatus') === '1' && LC_CUSTOMER_STATUSES.some(([id]) => id === v('closeCustomerStatus'))) {
          const nextStatus = v('closeCustomerStatus');
          if (nextStatus !== lcCustomerStatus(c)) {
            c.customerStatus = nextStatus;
            lcLog(c.id, 'profile', `结案联动客户状态 → ${LC_CUSTOMER_STATUSES.find(([id]) => id === nextStatus)?.[1] || '未标记'}`);
            window.WA_CRM_V2?.syncGradeFromChat?.(c, { customerStatus: nextStatus })?.catch?.(() => {});
          }
        }
        lcCloseEngagement(c, v('closeReason'));
      } else lcCreateTask({ customerId: c.id, title: v('nextTitle'), dueIso: due.toISOString(), priority: v('nextPriority') || 'normal', scheduledAt: Date.now() });
      persist();
      close();
      render();
      toast(closing ? `已结束对 ${c.name} 的跟进，待办已结清。` : '本次跟进已闭环，下一步计划已同步。');
    },

    'lc-close-engagement-form': (f, v) => {
      const c = customer(v('customerId'));
      if (!c || lcIsClosed(c)) return;
      if (!v('closeReason')) return error('请填写结束跟进的原因。');
      lcApplyFormTags(c, f);
      if (v('syncStatus') === '1' && LC_CUSTOMER_STATUSES.some(([id]) => id === v('closeCustomerStatus'))) {
        const nextStatus = v('closeCustomerStatus');
        if (nextStatus !== lcCustomerStatus(c)) {
          c.customerStatus = nextStatus;
          lcLog(c.id, 'profile', `结案联动客户状态 → ${LC_CUSTOMER_STATUSES.find(([id]) => id === nextStatus)?.[1] || '未标记'}`);
          window.WA_CRM_V2?.syncGradeFromChat?.(c, { customerStatus: nextStatus })?.catch?.(() => {});
        }
      }
      lcCloseEngagement(c, v('closeReason'));
      persist();
      close();
      render();
      toast(`已结束对 ${c.name} 的跟进；客户再次来信时会提示复联。`);
    },

    'lc-follow-tag-filter-form': f => {
      lcState.followTags = f.getAll('tags').map(String).filter(id => myTags().some(t => t.id === id));
      ui.pages.followups = 0;
      close();
      render();
    },

    'lc-new-customer-form': (f, v) => {
      const dialId = v('dialCode') || 'US';
      const spec = lcDialSpec(dialId);
      const localRaw = v('phone');
      const digits = lcPhoneE164Digits(dialId, localRaw);
      const fullPhone = lcComposeFullPhone(dialId, localRaw);
      if (!digits || digits.length < 7 || digits.length > 15) return error('请输入含区号的有效 WhatsApp 号码（7–15 位）。');
      if (spec.style === 'nanp' && digits.length !== 11) return error('北美 (+1) 号码需输入完整 10 位本地号码，如 (512) 555-0192。');
      const dup = lcFindExistingCustomer({ e164Digits: digits, waChatId: v('verifiedChat') });
      if (dup) return error(`该号码已存在于客户「${dup.name}」，请直接前往其档案跟进避免撞单。`);
      const verifiedChat = v('verifiedDigits') === digits && /^(?:[0-9]{5,20}@(c\.us|lid)|wac_[a-f0-9]{24})$/.test(v('verifiedChat')) ? v('verifiedChat') : '';
      if (!verifiedChat) return error('需等待该手机号通过 WhatsApp 注册检测后才可创建客户档案。');
      const a = account(v('account'));
      const rawName = v('name');
      const finalName = rawName || fullPhone;
      const nowIso = new Date().toISOString();
      const id = nextId('c');
      let pfMeta = null;
      try { if (v('prefillMeta')) pfMeta = JSON.parse(v('prefillMeta')); } catch {}
      const deliveryAddr = [pfMeta?.address, pfMeta?.city, pfMeta?.state].filter(Boolean).join(', ');
      const c = {
        id, name: finalName, initials: rawName ? initial(finalName) : digits.slice(-2), color: 'jade',
        phone: fullPhone, ...(verifiedChat ? { waChat: verifiedChat } : {}),
        ...(pfMeta?.email ? { email: pfMeta.email } : {}),
        country: v('country') || spec.country || 'US', city: pfMeta?.city || '待补充',
        timezone: spec.tz || (v('country') === 'PR' ? 'America/Puerto_Rico' : 'America/New_York'),
        language: v('language'), owner: a?.owner || ui.persona, account: a?.id || myAccounts()[0]?.id,
        tags: [], engagement: 'open',
        source: v('source'), campaign: pfMeta?.campaign || pfMeta?.store || '', ad: pfMeta?.ad || '',
        // The row's preview line reads 新建客户档案 until the first message (plan 077): the 初步需求 is the employee's
        // note, kept in the profile and the notes; as the preview it looked like the customer's last message.
        unread: 0, star: false, last: '刚刚', preview: '新建客户档案', translation: '',
        followup: null, notes: v('demand'), contactRefs: [{ account: a?.id, owner: a?.owner || ui.persona }],
        createdAt: nowIso, updatedAt: nowIso, clientType: pfMeta ? '独立站跳转建档' : '新增线索-补录',
        reactivatedCount: 0,
        // The persona starts empty (plan 079): the 初步需求 typed here stays in the notes.
        qualification: { demand: '', volume: '', deliveryRegion: '', objection: '', commWindow: '' },
      };
      if (pfMeta?.order) {
        const isAb = pfMeta.event === 'abandoned_checkout';
        c.orders = [{
          id: 'ord_dl_' + Date.now().toString(36),
          number: pfMeta.order,
          placedAt: nowIso,
          shipping: 'pending',
          kind: isAb ? 'abandoned' : 'order',
          storeEvent: pfMeta.event || 'order_created',
          paymentStatus: isAb ? 'unpaid' : pfMeta.event === 'order_paid' ? 'paid' : 'pending',
          ...(pfMeta.amount ? { amount: pfMeta.amount } : {}),
          ...(pfMeta.currency ? { currency: pfMeta.currency } : {}),
          ...(pfMeta.store ? { store: pfMeta.store } : {}),
          ...(pfMeta.checkoutUrl ? { checkoutUrl: pfMeta.checkoutUrl } : {}),
          ...(deliveryAddr ? { shippingAddress: deliveryAddr } : {}),
          ...(pfMeta.email ? { email: pfMeta.email } : {}),
          history: [{ shipping: 'pending', at: nowIso }],
        }];
      }
      if (pfMeta) {
        if (pfMeta.event === 'abandoned_checkout') {
          const tid = lcEnsureStoreTag('独立站弃单', 'gold');
          if (tid && !c.tags.includes(tid)) c.tags.push(tid);
        } else if (pfMeta.order || pfMeta.event === 'order_created' || pfMeta.event === 'order_paid') {
          const tid = lcEnsureStoreTag('独立站下单', 'jade');
          if (tid && !c.tags.includes(tid)) c.tags.push(tid);
        }
        for (const tName of (Array.isArray(pfMeta.tags) ? pfMeta.tags : [])) {
          const tid = lcEnsureStoreTag(tName, 'blue');
          if (tid && !c.tags.includes(tid)) c.tags.push(tid);
        }
      }
      data.customers.unshift(c);
      // A customer made by hand starts with an empty conversation (plan 076): the 初步需求 is the employee's note,
      // kept in the profile and the notes; without a list of its own, the conversation would show it as a message
      // from the customer, and the first message sent would save it so.
      data.messages[id] = [];
      lcLog(id, 'profile', '手动建档');
      if (pfMeta) lcLog(id, 'profile', '来源：独立站一键跳转预填');
      if (pfMeta?.order) lcLog(id, 'order', `关联${pfMeta.event === 'abandoned_checkout' ? '弃单' : '订单'} ${pfMeta.order}${pfMeta.amount ? ` · ${pfMeta.currency || 'USD'} ${pfMeta.amount}` : ''}`);
      if (verifiedChat) lcLog(id, 'profile', '已核验 WhatsApp 注册');
      if (ui.view === 'inbox') {
        fid.waTab = 'chat';
        fid.chatOpen = true;
        ui.customer = id;
        ui.query = '';
        ui.conversationFilter = 'all';
        ui.mobileChat = true;
      }
      persist();
      lcSyncJumpToCrm({
        phone: fullPhone,
        email: pfMeta?.email || '',
        name: finalName,
        storeDomain: pfMeta?.store || '',
        site: pfMeta?.store || '',
      });
      setTimeout(() => { window.WA_CRM_V2?.hydrateChatGrade?.(c); }, 350);
      if (pfMeta?.fromDeepLink) {
        lcReportStoreJump({
          outcome: 'created',
          event: pfMeta.event || 'general',
          phone: digits,
          orderNumber: pfMeta.order || '',
          amount: pfMeta.amount || '',
          currency: pfMeta.currency || '',
          store: pfMeta.store || '',
          source: v('source') || pfMeta.source || '',
        });
      }
      close();
      render();
      requestAnimationFrame(() => document.querySelector('.conversation.selected')?.scrollIntoView({ block: 'nearest' }));
      toast(`客户 ${c.name} 已创建。`);
    },
  });

  // Customers added outside this module (new WhatsApp chats, legacy saves) join the loop on the next render
  function lcSyncRuntimeCustomers() {
    for (const c of data.customers) {
      lcMigrateEngagement(c);
      // A customer that came in from WhatsApp gets an empty persona (plan 079): nothing is filled in by itself.
      c.qualification ||= { demand: '', volume: '', deliveryRegion: '', objection: '', commWindow: '' };
      // Follow-up to-dos are made by hand only. A first message is noted in the customer's history; nothing about
      // follow-ups shows for the customer until a person plans one.
      if (c.needsFirstReply) {
        delete c.needsFirstReply;
        lcLog(c.id, 'inbound', '客户首次来信');
      }
    }
  }
  const lcWrapRender = render;
  render = function() {
    lcSyncRuntimeCustomers();
    if (ui.view !== 'followups') lcState.followFocus = null;
    lcWrapRender();
  };

  // Field toggles of the completion dialog, and the tier / status drop-downs
  document.addEventListener('change', e => {
    const t = e.target;
    if (t.id === 'lc-complete-next') {
      const closing = t.value === 'close';
      $('#lc-complete-next-block').hidden = closing;
      $('#lc-complete-close-block').hidden = !closing;
      $('#dialog [name="nextTitle"]').required = !closing;
      $('#dialog [name="closeReason"]').required = closing;
    }
    if (t.dataset.lcTier || t.dataset.lcStatus) {
      const c = customer(t.dataset.lcTier || t.dataset.lcStatus);
      if (!c || !myCustomers().includes(c)) return;
      if (!lcCanEditCoreState()) {
        if (t.dataset.lcTier) t.value = lcTier(c);
        else t.value = lcCustomerStatus(c);
        toast('客户等级与流转状态由事件流自动更新，仅主管或管理员可手动调整。');
        return;
      }
      if (t.dataset.lcTier) {
        const next = LC_TIERS.includes(String(t.value || '').toUpperCase()) ? String(t.value).toUpperCase() : 'D';
        const curTier = lcTier(c);
        if (next === curTier) return;
        const prevLocal = c.tier;
        const before = curTier + ' 级';
        c.tier = next;
        lcLog(c.id, 'profile', `客户等级：${before} → ${next} 级`);
        toast(`已将 ${c.name} 的客户等级设为 ${next} 级。`);
        window.WA_CRM_V2?.syncGradeFromChat?.(c, { tier: next })?.catch?.(err => {
          c.tier = prevLocal;
          render();
          lcRefreshOpenDossier(c.id);
          toast(`等级同步至统一客户库失败：${err?.message || '请重试'}`);
        });
      } else {
        const next = LC_CUSTOMER_STATUSES.some(([id]) => id === t.value) ? t.value : '';
        const curSt = lcCustomerStatus(c);
        if (next === curSt) return;
        const prevLocal = c.customerStatus;
        const before = lcCustomerStatusLabel(c);
        c.customerStatus = next;
        const nextLabel = LC_CUSTOMER_STATUSES.find(([id]) => id === next)?.[1] || '未标记';
        lcLog(c.id, 'profile', `客户状态：${before} → ${nextLabel}`);
        toast(`已将 ${c.name} 的客户状态设为「${nextLabel}」。`);
        window.WA_CRM_V2?.syncGradeFromChat?.(c, { customerStatus: next })?.catch?.(err => {
          c.customerStatus = prevLocal;
          render();
          lcRefreshOpenDossier(c.id);
          toast(`状态同步至统一客户库失败：${err?.message || '请重试'}`);
        });
      }
      persist();
      render();
      lcRefreshOpenDossier(c.id);
    }
    if (t.dataset.lcSource) {
      const c = customer(t.dataset.lcSource);
      if (!c || !myCustomers().includes(c)) return;
      const next = String(t.value || '未知来源').trim() || '未知来源';
      if (next === (c.source || '未知来源')) return;
      const before = c.source || '未知来源';
      c.source = next;
      lcLog(c.id, 'profile', `客户来源：${before} → ${next}`);
      persist();
      render();
      lcRefreshOpenDossier(c.id);
      toast(`已将 ${c.name} 的客户来源设为「${next}」。`);
    }
  });
  document.addEventListener('click', e => {
    const chip = e.target.closest?.('[data-lc-close-reason]');
    if (!chip) return;
    const form = chip.closest('form');
    if (!form) return;
    const input = form.querySelector('input[name="closeReason"]');
    if (input) { input.value = chip.dataset.lcCloseReason; input.focus(); }
    const syncBox = form.querySelector('input[name="syncStatus"]');
    const statusSel = form.querySelector('select[name="closeCustomerStatus"]');
    const status = chip.dataset.lcCloseStatus || '';
    if (syncBox && statusSel) {
      if (status) {
        statusSel.value = status;
        syncBox.checked = chip.dataset.lcCloseCheck === '1';
      } else {
        syncBox.checked = false;
      }
    }
    for (const btn of form.querySelectorAll('[data-lc-close-reason]')) btn.classList.toggle('active', btn === chip);
  });
  // Live international phone formatting + automatic OpenWA registration check (required before create).
  let lcWaCheckTimer = 0;
  function lcSyncNewCustomerSubmit(form) {
    if (!form) return;
    const submitBtn = form.querySelector('button[type="submit"]');
    if (!submitBtn) return;
    const dialId = form.elements.dialCode?.value || 'US';
    const e164 = lcPhoneE164Digits(dialId, form.elements.phone?.value || '');
    const verified = Boolean(
      e164 &&
      form.elements.verifiedDigits?.value === e164 &&
      /^(?:[0-9]{5,20}@(c\.us|lid)|wac_[a-f0-9]{24})$/.test(form.elements.verifiedChat?.value || '') &&
      !lcFindExistingCustomer({ e164Digits: e164, waChatId: form.elements.verifiedChat?.value || '' })
    );
    submitBtn.disabled = !verified;
    submitBtn.title = verified ? '' : '请输入完整手机号并等待 WhatsApp 注册检测通过';
  }
  function lcResetWaCheck(form) {
    clearTimeout(lcWaCheckTimer);
    lcWaCheckTimer = 0;
    if (!form) return;
    form.dataset.lcCheckReq = '';
    if (form.elements.verifiedChat) form.elements.verifiedChat.value = '';
    if (form.elements.verifiedDigits) form.elements.verifiedDigits.value = '';
    const box = form.querySelector('#lc-wa-check-result');
    if (box) { box.hidden = true; box.innerHTML = ''; }
    lcSyncNewCustomerSubmit(form);
  }
  function lcSetWaCheckCard(form, tone, html) {
    const box = form?.querySelector('#lc-wa-check-result');
    if (!box) return;
    box.hidden = false;
    box.innerHTML = `<div class="lc-wa-check-card is-${tone}">${html}</div>`;
  }
  async function lcRunWaCheck(form) {
    if (!form || !form.isConnected || !$('#dialog')?.open) return;
    const dialId = form.elements.dialCode?.value || 'US';
    const readyInfo = lcPhoneReadyForCheck(dialId, form.elements.phone?.value || '');
    if (!readyInfo.ready) return lcResetWaCheck(form);
    const e164 = readyInfo.e164;
    const readDeepLinkMeta = () => {
      if (!form.elements.prefillMeta?.value) return null;
      try {
        const pm = JSON.parse(form.elements.prefillMeta.value);
        return pm?.fromDeepLink ? pm : null;
      } catch { return null; }
    };
    const showDupOrJump = dup => {
      const pm = form.dataset.lcPhoneUserEdited !== '1' ? readDeepLinkMeta() : null;
      if (pm) {
        lcOpenExistingDeepLink(dup, { ...pm, e164Digits: e164, phone: '+' + e164, source: form.elements.source?.value || pm.source || '' }, { form });
        return;
      }
      if (form.elements.verifiedChat) form.elements.verifiedChat.value = '';
      if (form.elements.verifiedDigits) form.elements.verifiedDigits.value = '';
      lcSyncNewCustomerSubmit(form);
      lcSetWaCheckCard(form, 'warn', `${icon('TriangleAlert')}<div class="lc-wa-check-body"><span class="lc-wa-check-title">本地已有档案「${esc(dup.name)}」</span><span>无需重复创建，可直接进入会话。</span></div><button type="button" class="lc-wa-check-use is-warn" data-action="lcOpenDupCustomer" data-id="${esc(dup.id)}">打开会话</button>`);
    };
    const dup = lcFindExistingCustomer({ e164Digits: e164, account: form.elements.account?.value || '' });
    if (dup) return showDupOrJump(dup);
    const accountId = form.elements.account?.value || '';
    const a = account(accountId);
    if (!a) return;
    const reqTag = `${accountId}:${e164}:${Date.now()}`;
    form.dataset.lcCheckReq = reqTag;
    if (form.elements.verifiedChat) form.elements.verifiedChat.value = '';
    if (form.elements.verifiedDigits) form.elements.verifiedDigits.value = '';
    lcSyncNewCustomerSubmit(form);
    lcSetWaCheckCard(form, 'loading', `${icon('LoaderCircle')}<div class="lc-wa-check-body"><span>正在自动检测该手机号是否已注册 WhatsApp…</span></div>`);
    const answer = typeof openwaCall === 'function'
      ? await openwaCall('POST', 'check-number', { account: accountId, number: e164 })
      : { status: 503, body: {} };
    if (!form.isConnected || form.dataset.lcCheckReq !== reqTag) return;
    if (answer.status === 200 && answer.body?.exists && /^(?:[0-9]{5,20}@(c\.us|lid)|wac_[a-f0-9]{24})$/.test(answer.body.whatsappId || '')) {
      const dupByJid = lcFindExistingCustomer({ e164Digits: e164, waChatId: answer.body.whatsappId, account: accountId });
      if (dupByJid) return showDupOrJump(dupByJid);
      if (form.elements.verifiedChat) form.elements.verifiedChat.value = answer.body.whatsappId;
      if (form.elements.verifiedDigits) form.elements.verifiedDigits.value = e164;
      lcSyncNewCustomerSubmit(form);
      const avatar = answer.body.avatarUrl ? `<img class="openwa-avatar lc-wa-check-avatar" src="${esc(answer.body.avatarUrl)}" alt="">` : icon('CheckCircle2');
      const nick = answer.body.name ? `<span class="lc-wa-check-nick">${esc(answer.body.name)}</span>` : '';
      const biz = answer.body.isBusiness ? '<span class="lc-wa-check-biz">企业号</span>' : '';
      const fillHtml = answer.body.name
        ? `<button type="button" class="lc-wa-check-use" data-lc-wa-fill-name="${esc(answer.body.name)}">填入称呼</button>`
        : '';
      lcSetWaCheckCard(form, 'ok', `${avatar}<div class="lc-wa-check-body"><span class="lc-wa-check-title">已注册 WhatsApp</span>${nick}${biz}</div>${fillHtml}`);
    } else if (answer.status === 200) {
      lcSyncNewCustomerSubmit(form);
      lcSetWaCheckCard(form, 'miss', `${icon('TriangleAlert')}<div class="lc-wa-check-body"><span class="lc-wa-check-title">未注册 WhatsApp</span><span>该手机号未开通 WhatsApp，无法创建客户档案。</span></div>`);
      if (form.elements.prefillMeta?.value && form.dataset.lcJumpUnregLogged !== e164) {
        form.dataset.lcJumpUnregLogged = e164;
        let pm = null;
        try { pm = JSON.parse(form.elements.prefillMeta.value); } catch {}
        if (pm?.fromDeepLink) {
          lcReportStoreJump({
            outcome: 'unregistered',
            event: pm.event || 'general',
            phone: e164,
            orderNumber: pm.order || '',
            amount: pm.amount || '',
            currency: pm.currency || '',
            store: pm.store || '',
            source: form.elements.source?.value || pm.source || '',
          });
        }
      }
    } else {
      lcSyncNewCustomerSubmit(form);
      const reason = answer.status === 409
        ? `当前接待号「${esc(a.name)}」未在线，请先在「号码管理」连接后再检测。`
        : answer.status === 404
          ? '当前接待号尚未绑定 WhatsApp，请先在「号码管理」扫码绑定。'
          : answer.status === 429
            ? '检测过于频繁，请稍等片刻后重试（保护 WhatsApp 账号安全）。'
            : '暂无法连接 WhatsApp 检测服务，请稍后重试。';
      lcSetWaCheckCard(form, 'warn', `${icon('TriangleAlert')}<div class="lc-wa-check-body"><span>${reason}</span></div><button type="button" class="lc-wa-check-use is-warn" data-lc-wa-retry="1">重新检测</button>`);
    }
  }
  function lcScheduleWaCheck(form, immediate = false) {
    if (!form) return;
    lcResetWaCheck(form);
    const dialId = form.elements.dialCode?.value || 'US';
    const readyInfo = lcPhoneReadyForCheck(dialId, form.elements.phone?.value || '');
    if (!readyInfo.ready) return;
    const delay = immediate ? 0 : (readyInfo.exact ? 300 : 650);
    lcWaCheckTimer = setTimeout(() => { lcWaCheckTimer = 0; lcRunWaCheck(form); }, delay);
  }
  document.addEventListener('input', e => {
    const input = e.target;
    if (!input?.dataset?.lcPhoneInput) return;
    const form = input.closest('#lc-new-customer-form');
    if (!form) return;
    form.dataset.lcPhoneUserEdited = '1';
    const dialSel = form.elements.dialCode;
    const curDial = dialSel?.value || 'US';
    const prevDigits = input.dataset.lcPrevDigits || '';
    const res = lcApplyPhoneEdit({
      rawValue: input.value,
      selectionStart: input.selectionStart,
      prevValue: input.dataset.lcPrevVal || '',
      prevDigits,
      inputType: e.inputType || '',
      dialId: curDial,
    });
    if (dialSel && res.dialId !== curDial) {
      dialSel.value = res.dialId;
      const spec = lcDialSpec(res.dialId);
      input.placeholder = spec.placeholder;
      if (form.elements.country && [...form.elements.country.options].some(o => o.value === spec.country)) {
        form.elements.country.value = spec.country;
      }
    }
    if (input.value !== res.formatted) {
      input.value = res.formatted;
      try { input.setSelectionRange(res.caret, res.caret); } catch {}
    }
    input.dataset.lcPrevVal = res.formatted;
    input.dataset.lcPrevDigits = res.localDigits;
    if (prevDigits !== res.localDigits || res.dialId !== curDial) lcScheduleWaCheck(form);
  });
  document.addEventListener('change', e => {
    const el = e.target;
    const form = el?.closest?.('#lc-new-customer-form');
    if (!form) return;
    if (el.name === 'dialCode') {
      form.dataset.lcPhoneUserEdited = '1';
      const spec = lcDialSpec(el.value);
      const phoneInput = form.elements.phone;
      if (phoneInput) {
        const rawDigits = String(phoneInput.value || '').replace(/\D/g, '').slice(0, spec.max || 15);
        const formatted = lcFormatLocalPhone(rawDigits, spec.id);
        phoneInput.value = formatted;
        phoneInput.placeholder = spec.placeholder;
        phoneInput.dataset.lcPrevVal = formatted;
        phoneInput.dataset.lcPrevDigits = rawDigits;
      }
      if (form.elements.country && [...form.elements.country.options].some(o => o.value === spec.country)) {
        form.elements.country.value = spec.country;
      }
      lcScheduleWaCheck(form);
    } else if (el.name === 'account') {
      lcScheduleWaCheck(form, true);
    }
  });
  document.addEventListener('click', e => {
    const fillBtn = e.target.closest?.('[data-lc-wa-fill-name]');
    if (fillBtn) {
      const form = fillBtn.closest('#lc-new-customer-form');
      if (form?.elements?.name) {
        form.elements.name.value = fillBtn.dataset.lcWaFillName || '';
        form.elements.name.focus();
        fillBtn.textContent = '已填入';
        fillBtn.disabled = true;
      }
      return;
    }
    const retryBtn = e.target.closest?.('[data-lc-wa-retry]');
    if (retryBtn) {
      const form = retryBtn.closest('#lc-new-customer-form');
      if (form) lcScheduleWaCheck(form, true);
      return;
    }
    const copyUrlBtn = e.target.closest?.('[data-lc-copy-url]');
    if (copyUrlBtn) {
      const url = copyUrlBtn.dataset.lcCopyUrl || '';
      if (!/^https?:\/\//i.test(url)) return;
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(url).then(() => toast('已复制弃单结账链接。'), () => toast('复制失败，请手动复制。'));
      } else {
        try {
          const ta = document.createElement('textarea');
          ta.value = url;
          ta.style.cssText = 'position:fixed;left:-9999px;opacity:0';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
          toast('已复制弃单结账链接。');
        } catch { toast('复制失败，请手动复制。'); }
      }
    }
  });
  window.addEventListener('wa-tz-changed', e => {
    if (ui.view === 'inbox' && typeof openwaRefresh === 'function') openwaRefresh();
    else render();
    if ($('#dialog')?.open && $('#dialog .lc-dossier')) lcRefreshOpenDossier(ui.customer);
    const label = e.detail?.info?.label || window.WA_TZ?.label?.() || '';
    const ab = window.WA_TZ?.abbr?.() || '';
    const safeAb = ab ? String(ab).replace(/-/g, '\u2011') : '';
    if (label) toast(`已切换至${label}${safeAb ? `（${safeAb}）` : ''}，全站时间已同步`);
  });

  // ============================================================================
  // One-click storefront deep-link: ?phone=+1787...&name=... OR #new-customer?phone=...
  // Captures params BEFORE initial render() replaces URL hash, opens prefilled modal + auto WA check,
  // jumps straight to existing customer chat if duplicate, and reports masked audit log to /api/site/store-jump.
  // ============================================================================
  function lcEnsureStoreTag(name, color) {
    if (typeof fidCreateQuickTag === 'function') {
      const res = fidCreateQuickTag(name, color);
      if (res?.tag) return res.tag.id;
    }
    const existing = myTags().find(t => t.name.trim().toLowerCase() === name.toLowerCase());
    return existing ? existing.id : '';
  }

  function lcReportStoreJump(payload) {
    if (!payload || window.WA_SITE?.user?.role !== 'agent' || window.WA_SITE?.halted?.()) return;
    fetch('/api/site/store-jump', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch(() => {});
  }

  function lcSyncJumpToCrm(payload) {
    if (!payload || !window.WA_SITE?.user || window.WA_SITE.user.role === 'tech' || window.WA_SITE?.halted?.()) return;
    if (!payload.phone && !payload.email) return;
    fetch('/api/crm/customers/resolve-jump', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(() => { try { window.WA_CRM_V2?.refreshEmbedded?.(); } catch {} }).catch(() => {});
  }

  const lcBootDeepLinkRaw = { search: location.search, hash: location.hash, pathname: location.pathname };
  let lcInitialDeepLink = lcParseDeepLink(lcBootDeepLinkRaw.search, lcBootDeepLinkRaw.hash, lcBootDeepLinkRaw.pathname);
  if (lcInitialDeepLink) {
    if (window.WA_ROUTER) window.WA_ROUTER.replace('/inbox', { silent: true });
    else { try { history.replaceState(null, '', '/inbox'); } catch {} }
  }

  function lcFindExistingCustomer(query = {}) {
    if (!query || !Array.isArray(data?.customers)) return null;
    const pool = (typeof myCustomers === 'function' ? myCustomers() : data.customers)
      .filter(x => x && typeof x === 'object' && !(typeof openwaIsGroup === 'function' ? openwaIsGroup(x) : (x.isGroup || /@g\.us$/.test(String(x.waChat || '')))));
    if (!pool.length) return null;

    const wantLegacyId = String(query.legacyCustomerId || '').trim();
    const wantWaChat = String(query.waChatId || '').trim().toLowerCase();
    const wantKeys = new Set(lcPhoneMatchKeys(query.e164Digits || query.phone || ''));
    // If e164Digits came empty, fall back to rawPhone; avoid adding bare rawPhone when an explicit non-NANP e164 already exists
    if (!wantKeys.size && query.rawPhone) {
      for (const k of lcPhoneMatchKeys(query.rawPhone)) wantKeys.add(k);
    }
    const wantEmail = String(query.email || '').trim().toLowerCase();
    let wantCrmId = String(query.crmId || '').trim();
    if (!wantCrmId && (query.e164Digits || wantEmail) && typeof window.WA_CRM_V2?.getGradeByIdentity === 'function') {
      try {
        const hit = window.WA_CRM_V2.getGradeByIdentity({
          phone: query.e164Digits ? '+' + query.e164Digits : '',
          email: wantEmail,
        });
        if (hit?.id) wantCrmId = String(hit.id);
      } catch {}
    }

    const candidates = [];
    for (const x of pool) {
      let matched = false;
      if (wantLegacyId && x.id === wantLegacyId) matched = true;
      else if (wantWaChat && String(x.waChat || '').trim().toLowerCase() === wantWaChat) matched = true;
      else if (wantCrmId && x._crmId && String(x._crmId) === wantCrmId) matched = true;
      else if (wantKeys.size) {
        const xKeys = lcPhoneMatchKeys(x.phone);
        if (xKeys.some(k => wantKeys.has(k))) matched = true;
        else if (x.waChat && /@c\.us$/i.test(String(x.waChat))) {
          if (lcPhoneMatchKeys(x.waChat).some(k => wantKeys.has(k))) matched = true;
        }
      }
      if (!matched && wantEmail && wantEmail.includes('@')) {
        const xe = String(x.email || '').trim().toLowerCase();
        if (xe && xe === wantEmail) {
          // Only match on email when the local row has no conflicting phone number
          const xKeys = lcPhoneMatchKeys(x.phone);
          if (!wantKeys.size || !xKeys.length || xKeys.some(k => wantKeys.has(k))) matched = true;
        }
      }
      if (matched) candidates.push(x);
    }
    if (!candidates.length) return null;
    if (candidates.length === 1) return candidates[0];

    const prefAccId = String(query.account || '').trim();
    const prefWaDigits = query.waPhone ? fidPhoneDigits(query.waPhone) : '';
    const prefAcc = (prefAccId && myAccounts().find(a => a.id === prefAccId)?.id)
      || (prefWaDigits && myAccounts().find(a => lcPhonesEquivalent(a.number || '', prefWaDigits))?.id)
      || '';
    const score = x => {
      let s = 0;
      if (prefAcc && x.account === prefAcc) s += 1000;
      if (!x.archived) s += 100;
      if ((data.messages?.[x.id]?.length || 0) > 0) s += 50;
      return s;
    };
    return candidates.slice().sort((a, b) => score(b) - score(a) || (Number(b.lastAt) || 0) - (Number(a.lastAt) || 0))[0];
  }

  function lcOpenExistingDeepLink(dup, pf = {}, { form = null } = {}) {
    if (!dup) return false;
    clearTimeout(lcWaCheckTimer);
    lcWaCheckTimer = 0;
    if (ui.view !== 'inbox') {
      ui.view = 'inbox';
      if (!ui.openTabs.includes('inbox')) ui.openTabs.push('inbox');
    }
    fid.waTab = 'chat';
    fid.chatOpen = true;
    ui.customer = dup.id;
    ui.query = '';
    if (ui.account !== 'all' && dup.account !== ui.account) ui.account = 'all';
    ui.conversationFilter = dup.archived ? 'archived' : 'all';
    ui.mobileChat = true;
    if ($('#dialog')?.open) close();
    if (window.WA_ROUTER) window.WA_ROUTER.replace(window.WA_ROUTER.build('agent.chat', { customerId: dup.id }), { silent: true });
    render();
    requestAnimationFrame(() => document.querySelector('.conversation.selected')?.scrollIntoView({ block: 'nearest' }));
    toast(`该号码已是客户「${dup.name}」，已直接打开聊天会话。`);
    const alreadyLogged = form && form.dataset.lcJumpExistingLogged === dup.id;
    if (!alreadyLogged) {
      if (form) form.dataset.lcJumpExistingLogged = dup.id;
      lcSyncJumpToCrm({
        phone: dup.phone || pf.phone || (pf.e164Digits ? '+' + pf.e164Digits : ''),
        email: pf.email || dup.email || '',
        name: pf.name || dup.name || '',
        storeDomain: pf.store || '',
        site: pf.store || '',
        storeId: pf.storeId || '',
        attachWaTouchpoint: true,
      });
      lcReportStoreJump({
        outcome: 'existing',
        event: pf.event || 'general',
        phone: pf.e164Digits || fidPhoneDigits(dup.phone || ''),
        orderNumber: pf.order || '',
        amount: pf.amount || '',
        currency: pf.currency || '',
        store: pf.store || '',
        source: pf.source || '',
      });
    }
    return true;
  }

  function lcExecuteDeepLink(pf) {
    if (!pf || window.WA_SITE?.halted?.()) return;
    if (ui.view !== 'inbox') {
      ui.view = 'inbox';
      if (!ui.openTabs.includes('inbox')) ui.openTabs.push('inbox');
    }
    const dup = lcFindExistingCustomer(pf);
    if (dup) {
      lcOpenExistingDeepLink(dup, pf);
      return;
    }
    // Do NOT pre-stamp crm_wa_touchpoints before the agent actually creates the chat
    // (prevents ghost WA touchpoints when the number is unregistered or the agent cancels the modal).
    if (window.WA_ROUTER) window.WA_ROUTER.replace('/inbox', { silent: true });
    render();
    openLifecycleCustomerForm(pf);
  }

  // Unified Agent SPA Route Synchronization (supports direct URL reload, deep links, and mobile Back stack).
  function lcApplyAgentRoute(route, meta = {}) {
    if (!route || window.WA_SITE?.halted?.()) return;
    if (route.name === 'agent.new-customer') {
      const pf = lcParseDeepLink(route.search, route.hash, route.path);
      if (pf) {
        lcExecuteDeepLink(pf);
        return;
      }
    }
    if (route.scope !== 'agent') return;
    lcSyncingRoute = true;
    try {
      const lb = document.querySelector('#wa-lightbox');
      if (lb?.open) lb.close();
      if (route.view && Object.hasOwn(views, route.view)) {
        ui.view = ['team', 'members'].includes(route.view) && !manager() ? 'dashboard' : route.view;
      }
      if (route.name === 'agent.chat' && route.params.customerId) {
        const c = customer(route.params.customerId);
        if (c && myCustomers().includes(c)) {
          if (ui.account !== 'all' && c.account !== ui.account) ui.account = 'all';
          if (openwaIsGroup(c)) ui.conversationFilter = 'groups';
          else if (ui.conversationFilter === 'groups') ui.conversationFilter = 'all';
          ui.customer = c.id;
          fid.waTab = 'chat';
          fid.chatOpen = true;
          ui.mobileChat = true;
          if ((Number(c.unread) || 0) > 0) { c.unread = 0; persist(); }
        } else {
          fid.chatOpen = false;
          ui.mobileChat = false;
          if (meta.source !== 'init') window.WA_ROUTER?.replace('/inbox', { silent: true });
        }
      } else if (route.name === 'agent.inbox') {
        fid.waTab = 'chat';
        fid.chatOpen = false;
        ui.mobileChat = false;
      } else if (route.name === 'agent.followups') {
        lcState.followTab = ['todo', 'closed', 'history'].includes(route.params.tab) ? route.params.tab : 'todo';
      }
      const dossierId = route.name === 'agent.customer' ? route.params.customerId : (route.query?.dossier || '');
      if (!dossierId && $('#dialog')?.open && meta.source !== 'init') {
        close();
      }
      if (meta.source !== 'init') render();
      if (dossierId) {
        const openIt = () => {
          const c = customer(dossierId);
          if (c && myCustomers().includes(c)) openProfile(c.id, '', { fromRoute: true });
        };
        if (meta.source === 'init') setTimeout(openIt, 0);
        else openIt();
      }
    } finally {
      lcSyncingRoute = false;
    }
  }

  if (window.WA_ROUTER) {
    lcApplyAgentRoute(window.WA_ROUTER.current(), { source: 'init' });
    window.WA_ROUTER.subscribe((route, meta) => {
      if (meta?.scope && meta.scope !== 'agent') return;
      lcApplyAgentRoute(route, meta);
    });
  }

  if (lcInitialDeepLink) {
    const raw = lcBootDeepLinkRaw;
    lcInitialDeepLink = null;
    setTimeout(() => {
      const pf = lcParseDeepLink(raw.search, raw.hash, raw.pathname);
      if (pf) lcExecuteDeepLink(pf);
    }, 120);
  }

  // Keep agent inbox & dossier badges/dropdowns synchronized in real time with unified customer grades
  let lcLastGradeSig = '';
  function lcPatchGradesInPlace() {
    document.querySelectorAll('.conversation[data-id]').forEach(row => {
      const c = customer(row.dataset.id);
      if (!c || c.isGroup || /@g\.us$/.test(String(c.waChat || ''))) return;
      const oldBadge = row.querySelector('.lc-tier');
      if (oldBadge) {
        const wrap = document.createElement('span');
        wrap.innerHTML = lcTierBadge(c);
        if (wrap.firstElementChild) oldBadge.replaceWith(wrap.firstElementChild);
      }
    });
    const lcEditable = lcCanEditCoreState();
    document.querySelectorAll('select[data-lc-tier]').forEach(sel => {
      sel.disabled = !lcEditable;
      sel.closest('.lc-inline-select')?.classList.toggle('is-locked', !lcEditable);
      if (sel === document.activeElement) return;
      const c = customer(sel.dataset.lcTier);
      if (c) sel.value = lcTier(c);
    });
    document.querySelectorAll('select[data-lc-status]').forEach(sel => {
      sel.disabled = !lcEditable;
      sel.closest('.lc-inline-select')?.classList.toggle('is-locked', !lcEditable);
      if (sel === document.activeElement) return;
      const c = customer(sel.dataset.lcStatus);
      if (c) sel.value = lcCustomerStatus(c);
    });
  }
  window.addEventListener('wa-crm-grades-updated', () => {
    const shell = $('#app-shell');
    if (!shell || shell.hidden) return;
    const list = typeof myCustomers === 'function' ? myCustomers() : [];
    const sig = list.map(c => `${c.id}:${lcTier(c)}:${lcCustomerStatus(c)}`).join('|');
    if (sig === lcLastGradeSig) return;
    lcLastGradeSig = sig;
    const ae = document.activeElement;
    const editing = Boolean(ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName));
    if (editing || ui.view === 'customers') {
      lcPatchGradesInPlace();
      return;
    }
    try { render(); } catch { lcPatchGradesInPlace(); }
  });

  // AI capabilities: the single integration point for every AI feature (translation today).
  // To add a capability: 1) list it in AI_CAPABILITIES; 2) call aiRun(id, input, meta) where the result is
  // needed and apply the result in .then(); 3) teach the provider to answer it.
  // Every provider call leaves one usage record in data.ai.usage and adds to the totals of its capability.
  const AI_CAPABILITIES = [
    { id: 'translate.inbound', name: '会话消息翻译', description: '把会话里的消息译为所选的译文语言，显示在原文下方。每条消息只翻译一次，译文保存后不再重复翻译；打开会话时补译还没有译文的消息。' },
    { id: 'translate.outbound', name: '发送前翻译', description: '把你输入的回复译为客户的语言，发送前可预览。' },
    { id: 'voice.transcribe', name: '语音转文字', description: '打开会话时自动将最新语音转成文字并译为所选的译文语言；历史语音也可点击「转文字」手动转写。' },
    { id: 'reply.rewrite', name: '改写回复', description: '点击消息框上方的「改写」，按你的要求与所选人设在聊天区生成 3 条候选草稿气泡（附译文），可点选、原地手动或 AI 微调后一键发送。' },
  ];
  // The provider answers run(capabilityId, input) with a Promise of { text } (a rewrite also with its preview): the
  // page's own server relays the request to the model service (ai-relay.cjs), so the service key never reaches the
  // browser. Without a server that has a model service configured there is no provider, and no capability runs.
  const AI_PROVIDERS = {
    server: { name: '服务器中转', run: (capabilityId, input) => capabilityId === 'voice.transcribe' ? aiRelayTranscribe(input) : capabilityId === 'reply.rewrite' ? aiRelayRewrite(input) : capabilityId === 'translate.outbound' ? aiRelayReply(input) : aiRelayTranslate(input) },
  };
  // Languages offered for a customer: the language replies are put into. Any other language can be typed in.
  const AI_CUSTOMER_LANGUAGES = ['英语', '西班牙语', '葡萄牙语', '法语', '德语', '意大利语', '荷兰语', '波兰语', '俄语', '土耳其语', '阿拉伯语', '印地语', '印尼语', '马来语', '越南语', '泰语', '菲律宾语', '日语', '韩语', '中文'];
  // A language name as the relay accepts it: letters of any script, spaces and a few separators.
  const AI_LANGUAGE_NAME = /^[\p{L}\p{M} ()·-]{1,40}$/u;
  // Default customer language is English at read time (owner decision 2026-11-28); unset chats keep language ''
  // so merges never confuse a fallback with a human choice. Agents can switch any chat or pick 'none' (original).
  const AI_DEFAULT_LANGUAGE = '英语';
  const AI_NO_LANGUAGE = 'none';
  const AI_LEGACY_OTHER = '其他';
  function aiExplicitLanguage(c) {
    const raw = String(c?.language || '').trim();
    return raw && raw !== AI_LEGACY_OTHER ? raw : '';
  }
  function aiCustomerLanguage(c) {
    if (!c || c.language === AI_NO_LANGUAGE) return '';
    return c.language && c.language !== '其他' ? c.language : AI_DEFAULT_LANGUAGE;
  }
  function aiLanguageLabel(c) {
    return aiCustomerLanguage(c) || '原文发送';
  }
  // Languages offered for the translation shown below incoming messages.
  const AI_READ_LANGUAGES = ['中文', 'English', 'Español', 'Português', 'Français', 'Deutsch', 'Русский', 'العربية', '日本語', '한국어', 'Tiếng Việt', 'Bahasa Indonesia'];
  // How a reply should sound when it is translated: [value sent to the relay, label].
  const AI_TONES = [['casual', '轻松随意'], ['friendly', '亲切专业']];
  const AI_BUSINESS_MAX = 600;
  // Personas for 改写 (plan 092): at most this many, a name and a text of at most this length each, and the template a
  // new one starts from (the headings of the wa-translation plugin's template). An instruction for a rewrite is at
  // most AI_INSTRUCTION_MAX long. The relay allows the same lengths (ai-relay.cjs).
  const AI_PERSONAS_MAX = 20;
  const AI_PERSONA_NAME_MAX = 30;
  const AI_PERSONA_MAX = 4000;
  const AI_REP_NAME_MAX = 40;
  const AI_INSTRUCTION_MAX = 300;
  const AI_PERSONA_TEMPLATE = ['我是谁：', '我提供什么：', '产品详情与政策（具体报价请用「报价」选择）：', '优势与案例：', '沟通目标（例如：弄清需求、给出报价、约电话）：', '语气：', '需要避免的说法或承诺：', '参考回复（可选）：'].join('\n');
  // Which provider this page uses: none until the page's own server reports that a model service is configured,
  // then the server relay. A page opened as a file has none.
  const aiRuntime = { provider: null, status: null };
  // Drafts waiting for their translation, or for a rewrite (plan 092; its token then says rewrite): customer id → a
  // token of the newest request.
  const aiDraftPending = new Map();
  const AI_USAGE_KEPT = 200;
  const AI_USAGE_SHOWN = 20;
  const aiHalted = () => Boolean(window.WA_SITE?.halted?.());
  function aiStopQueues() {
    for (const [, waiting] of aiWaiting.splice(0)) aiAsked.delete(waiting.id);
    aiVoiceQueue.length = 0;
    if (aiVoiceTimer) { clearTimeout(aiVoiceTimer); aiVoiceTimer = 0; }
  }

  // The translation settings dialog held the only switch for showing translations below incoming messages
  // and was removed on 2026-11-20. A translation a message carries is now always shown; whether new
  // messages get one is decided by the switch of the capability translate.inbound on the AI page.
  ui.receiveTranslation = true;

  function aiSharedConfig() {
    const cfg = window.WA_SITE?.shared?.aiConfig;
    return cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : null;
  }
  function aiCapEnabled(id) {
    const shared = aiSharedConfig();
    if (shared?.enabled && typeof shared.enabled[id] === 'boolean') return shared.enabled[id];
    return data.ai?.enabled?.[id] !== false;
  }

  function aiSettings() {
    const settings = (data.ai && typeof data.ai === 'object' && !Array.isArray(data.ai))
      ? data.ai
      : (data.ai = { enabled: {}, totals: {}, usage: [] });
    if (!settings.enabled || typeof settings.enabled !== 'object' || Array.isArray(settings.enabled)) settings.enabled = {};
    if (!settings.totals || typeof settings.totals !== 'object' || Array.isArray(settings.totals)) settings.totals = {};
    if (!Array.isArray(settings.usage)) settings.usage = [];
    const shared = aiSharedConfig();
    for (const { id } of AI_CAPABILITIES) {
      if (shared?.enabled && typeof shared.enabled[id] === 'boolean') settings.enabled[id] = shared.enabled[id];
      else settings.enabled[id] ??= true;
      settings.totals[id] ??= { calls: 0, inputChars: 0, outputChars: 0 };
    }
    if (shared) {
      if (AI_READ_LANGUAGES.includes(shared.readLanguage)) settings.readLanguage = shared.readLanguage;
      if (AI_TONES.some(tone => tone[0] === shared.tone)) settings.tone = shared.tone;
      if (typeof shared.business === 'string') settings.business = shared.business;
    }
    if (!AI_READ_LANGUAGES.includes(settings.readLanguage)) settings.readLanguage = AI_READ_LANGUAGES[0];
    if (!AI_TONES.some(tone => tone[0] === settings.tone)) settings.tone = AI_TONES[0][0];
    if (typeof settings.business !== 'string') settings.business = '';
    if (typeof settings.repName !== 'string') settings.repName = '';
    if (!settings.repNames || typeof settings.repNames !== 'object' || Array.isArray(settings.repNames)) settings.repNames = {};
    if (typeof settings.sendGuard !== 'boolean') settings.sendGuard = shared ? shared.sendGuard !== false : true;
    // Personas (plan 092): [{ id, name, text }]; while there are any, the default is one of them.
    if (!Array.isArray(settings.personas)) settings.personas = [];
    if (!settings.personas.some(persona => persona.id === settings.defaultPersona)) settings.defaultPersona = settings.personas[0]?.id || '';
    if (typeof settings.defaultSharedPersona !== 'string') settings.defaultSharedPersona = '';
    if (!settings.accountDefaultPersonas || typeof settings.accountDefaultPersonas !== 'object' || Array.isArray(settings.accountDefaultPersonas)) settings.accountDefaultPersonas = {};
    return settings;
  }

  // One neutral record per provider call, plus running totals per capability.
  function aiRecordUsage(capabilityId, providerId, input, result, meta) {
    const settings = aiSettings();
    const inputChars = String(input.text || input.instruction || '').length;
    const outputChars = Array.isArray(result.options) ? result.options.reduce((sum, item) => sum + String(item?.text || '').length, 0) : result.text.length;
    settings.usage.unshift({
      id: nextId('ai'), at: new Date().toISOString(), capability: capabilityId, provider: providerId,
      by: ui.persona, customerId: meta.customerId || '', inputChars, outputChars, ok: result.ok,
    });
    settings.usage.length = Math.min(settings.usage.length, AI_USAGE_KEPT);
    const total = settings.totals[capabilityId];
    total.calls += 1;
    total.inputChars += inputChars;
    total.outputChars += outputChars;
    persist();
  }

  // The single entry point for every AI call. Resolves to { ok, text } (a rewrite also with preview / options); it never rejects.
  // A capability that is switched off, and every capability while no model service is connected, is not run
  // and leaves no usage record.
  function aiRun(capabilityId, input, meta = {}) {
    if (aiHalted()) { aiStopQueues(); return Promise.resolve({ ok: false, text: '', skipped: true }); }
    const settings = aiSettings();
    if (!settings.enabled[capabilityId] || !aiRuntime.provider) return Promise.resolve({ ok: false, text: '', skipped: true });
    const providerId = aiRuntime.provider;
    return Promise.resolve()
      .then(() => AI_PROVIDERS[providerId].run(capabilityId, input))
      .then(output => ({ text: String(output?.text || ''), kept: output?.cached === true, preview: String(output?.preview || ''), options: Array.isArray(output?.options) ? output.options : null }), () => ({ text: '', kept: false, preview: '', options: null }))
      .then(({ text, kept, preview, options }) => {
        if (aiHalted()) { aiStopQueues(); return { ok: false, text: '', skipped: true }; }
        const result = { ok: Boolean(text), text };
        if (options) result.options = options;
        // A translation the server had kept was not made again: it is no call to the model service.
        if (!kept) aiRecordUsage(capabilityId, providerId, input, result, meta);
        if (preview) result.preview = preview;
        return result;
      });
  }

  // The server relay: one translation per call. The relay detects the language of the text itself.
  // Rejects when the relay answers with an error, which aiRun turns into a call without result.
  function aiRelayTranslate(input) {
    return fetch('/api/ai/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: input.text, to: input.to }),
    }).then(response => response.json().then(body => response.ok ? { text: body.text, cached: body.cached === true } : Promise.reject(new Error('relay ' + body.error))));
  }

  // The server relay for a reply: the text is put into the customer's language with the chosen tone, with the
  // business description and the recent chat as context. A text already in that language comes back unchanged.
  function aiRelayReply(input) {
    return fetch('/api/ai/reply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: input.text, to: input.to, tone: input.tone, business: input.business, context: input.context }),
    }).then(response => response.json().then(body => response.ok ? { text: body.text } : Promise.reject(new Error('relay ' + body.error))));
  }

  // The server relay for a rewrite (plan 092): count=3 returns 3 candidate options for ghost bubbles;
  // count=1 (default) performs a minimal single-message edit for the inline editor's "AI 改" action.
  function aiRelayRewrite(input) {
    return fetch('/api/ai/rewrite', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: input.text,
        to: input.to,
        instruction: input.instruction,
        persona: input.persona,
        previewLanguage: input.previewLanguage,
        ...(input.count ? { count: input.count } : {}),
        ...(Array.isArray(input.context) ? { context: input.context } : {}),
        ...(typeof input.notes === 'string' && input.notes ? { notes: input.notes } : {}),
        ...(typeof input.now === 'string' && input.now ? { now: input.now } : {}),
      }),
    }).then(response => response.json().then(body => response.ok
      ? { text: body.text, preview: body.preview, ...(Array.isArray(body.options) ? { options: body.options } : {}), ...(typeof body.analysis === 'string' && body.analysis ? { analysis: body.analysis } : {}) }
      : Promise.reject(new Error('relay ' + body.error))));
  }

  // The server turns the voice note of a message into text: it holds the file and calls the speech service.
  function aiRelayTranscribe(input) {
    return fetch('/api/wa/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: input.account, chat: input.chat, id: input.id }),
    }).then(response => response.json().then(body => response.ok ? { text: body.text } : Promise.reject(new Error('transcribe ' + body.error))));
  }

  // Ask the page's own server whether a model service is configured, and use the relay if it is.
  function aiDetectRelay() {
    if (!/^https?:$/.test(location.protocol)) return;
    fetch('/api/ai/status').then(response => response.ok ? response.json() : null).then(status => {
      aiRuntime.status = status;
      aiRuntime.provider = status?.configured ? 'server' : null;
      if (ui.view === 'ai' || ui.view === 'inbox') render();
    }).catch(() => {});
  }

  // ---- translation of the messages of a conversation ----
  // A message is translated at most once for a reading language. Its translation is kept on the message with
  // the language it was made for (translatedTo) and saved with the conversation; a message that is already in
  // the reading language is marked the same way and carries no translation. What is marked is never asked for
  // again: opening a conversation asks only for its messages that are not marked yet, the newest first, and a
  // message that arrives is asked for once. (A translation made before this marking existed carries no
  // language; it is left as it is.) The server keeps every translation too, so equal texts cost one request.
  const AI_TRANSLATE_AT_ONCE = 2;        // requests on their way at the same time
  const AI_TRANSLATE_GIVE_UP = 3;        // failures in a row after which the waiting messages are let go …
  const AI_TRANSLATE_PAUSE_MS = 60000;   // … and nothing more is asked for this long
  const aiWaiting = [];                  // [customer, message] pairs waiting for their turn
  const aiAsked = new Set();             // ids of the messages that wait or are on their way
  const aiTranslateFailed = new Set();   // ids of messages whose automatic translation failed (offers retry)
  let aiOnTheWay = 0, aiFailuresInARow = 0, aiPausedUntil = 0;

  function aiTranslationPendingHTML(c, m) {
    if (!m || m.revoked || m.translated || !ui.receiveTranslation) return '';
    if (aiAsked.has(m.id)) {
      return `<div class="message-translation is-pending" role="status"><span class="translation-label">${icon('LoaderCircle')}正在翻译…</span><span class="ai-trans-dots" aria-hidden="true"><i></i><i></i><i></i></span></div>`;
    }
    if (aiTranslateFailed.has(m.id)) {
      return `<div class="message-translation is-failed"><button type="button" class="fid-link ai-trans-retry" data-ai-retranslate="${esc(m.id)}">${icon('RotateCw')}译文获取失败 · 点击重试</button></div>`;
    }
    return '';
  }

  // Whether a text is already written in the reading language so raw outbound sends can skip redundant translation.
  // Raw pasted/typed foreign text (e.g. English when readLanguage is 中文) returns false and gets translated below.
  function aiLikelyInReadLanguage(text, language) {
    const bare = String(text || '').replace(/https?:\/\/\S+|\S+@\S+/g, ' ').trim();
    if (!bare) return true;
    const lang = String(language || '').trim();
    const count = re => (bare.match(re) || []).length;
    if (/中文|Chinese/i.test(lang)) {
      const han = count(/\p{Script=Han}/gu);
      const other = count(/\p{L}/gu) - han;
      return han > 0 && han >= Math.min(3, Math.ceil(other * 0.2));
    }
    if (/日本語|Japanese/i.test(lang)) {
      return count(/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/gu) > 0;
    }
    if (/한국어|Korean/i.test(lang)) return count(/\p{Script=Hangul}/gu) > 0;
    if (/Русский|Russian/i.test(lang)) return count(/\p{Script=Cyrillic}/gu) > 0;
    if (/العربية|Arabic/i.test(lang)) return count(/\p{Script=Arabic}/gu) > 0;
    return false;
  }

  // One-time cleanup for historical outbound foreign messages that were previously marked translatedTo without
  // a translation simply because they were pasted/sent raw (outgoing === text).
  function aiBackfillSkippedOutboundTranslations() {
    if (data.outTransBackfill === 1) return false;
    let cleared = 0;
    for (const list of Object.values(data.messages || {})) {
      if (!Array.isArray(list)) continue;
      for (const m of list) {
        if (!m || m.side !== 'out' || m.translated || !m.translatedTo || !aiTranslatable(m)) continue;
        if (!aiLikelyInReadLanguage(m.text, m.translatedTo)) {
          delete m.translatedTo;
          cleared += 1;
        }
      }
    }
    data.outTransBackfill = 1;
    if (cleared > 0) persist();
    return cleared > 0;
  }

  // Whether a message has words to translate: not the note that stands for a picture or a file, not a
  // withdrawn message, not a text without letters. A transcribed incoming voice note translates its transcript.
  const aiVoiceText = m => ((m.type === 'voice' || m.type === 'audio') && m.transcript ? String(m.transcript).trim() : '');
  function aiTranslatable(message) {
    const voice = aiVoiceText(message);
    if (voice) return !message.revoked && message.side === 'in' && !aiGuardNeutral(voice);
    const text = String(message.text || '').trim();
    return Boolean(text) && !message.revoked && text !== openwaMediaText[message.type] && text !== '[消息]' && !aiGuardNeutral(text);
  }
  const aiWantsTranslation = (message, language) => aiTranslatable(message) && !aiAsked.has(message.id)
    && (message.translatedTo ? message.translatedTo !== language : !message.translated);

  // Puts messages of a customer in the line. `first` puts them in front of what waits already: the conversation
  // on screen comes before messages that arrive elsewhere.
  function aiTranslateSoon(c, messages, first = false) {
    if (aiHalted()) return aiStopQueues();
    const settings = aiSettings();
    if (!aiCapEnabled('translate.inbound') || !aiRuntime.provider || Date.now() < aiPausedUntil) return;
    const pairs = messages.filter(message => aiWantsTranslation(message, settings.readLanguage)).map(message => [c, message]);
    for (const [, message] of pairs) { aiTranslateFailed.delete(message.id); aiAsked.add(message.id); }
    if (first) aiWaiting.unshift(...pairs);
    else aiWaiting.push(...pairs);
    if (pairs.length && ui.view === 'inbox' && $('#messages')?.dataset.customer === c.id) {
      queueMicrotask(() => aiRedraw(c));
    }
    aiTranslateNext();
  }
  function aiTranslateNext() {
    if (aiHalted()) return aiStopQueues();
    while (aiOnTheWay < AI_TRANSLATE_AT_ONCE && aiWaiting.length) {
      if (aiHalted()) return aiStopQueues();
      const [c, message] = aiWaiting.shift(), voice = aiVoiceText(message), text = voice || message.text, language = aiSettings().readLanguage;
      aiOnTheWay += 1;
      aiRun('translate.inbound', { text, to: language }, { customerId: c.id }).then(result => {
        aiOnTheWay -= 1;
        aiAsked.delete(message.id);
        if (aiHalted()) return aiStopQueues();
        if (result.ok && !message.revoked && (voice ? aiVoiceText(message) === text : message.text === text)) {
          aiFailuresInARow = 0;
          aiTranslateFailed.delete(message.id);
          message.translatedTo = language;
          if (result.text.trim() === text.trim()) delete message.translated;
          else message.translated = result.text;
          if (message.translated && c.preview === text) c.translation = message.translated;
          persist();
          aiRedraw(c);
        } else {
          if (!result.ok && !result.skipped) {
            aiTranslateFailed.add(message.id);
            if (++aiFailuresInARow >= AI_TRANSLATE_GIVE_UP) {
              // The service does not answer: what waits is let go, and asked for again when its conversation is
              // drawn after the pause.
              for (const [, waiting] of aiWaiting.splice(0)) aiAsked.delete(waiting.id);
              aiFailuresInARow = 0;
              aiPausedUntil = Date.now() + AI_TRANSLATE_PAUSE_MS;
            }
          }
          aiRedraw(c);
        }
        aiTranslateNext();
      });
    }
  }
  function aiRetryTranslate(messageId) {
    const c = selectedCustomer(), message = c && (data.messages[c.id] || []).find(m => m.id === messageId);
    if (!c || !message) return;
    aiPausedUntil = 0;
    aiFailuresInARow = 0;
    aiTranslateFailed.delete(message.id);
    delete message.translatedTo;
    aiTranslateSoon(c, [message], true);
  }
  // One message that has just arrived or was changed.
  function aiTranslateInbound(c, message) {
    aiTranslateSoon(c, [message]);
  }
  // The conversation on screen: its messages that carry no translation yet, the newest first.
  function aiTranslateConversation(c) {
    aiTranslateSoon(c, (data.messages[c.id] || []).slice().reverse(), true);
  }

  // Redraw the translation preview above the composer and the language hint beside it.
  function aiRefreshDraftPreview(c) {
    const preview = $('#translation-preview');
    if (ui.view !== 'inbox' || !preview || $('#messages')?.dataset.customer !== c.id) return;
    preview.innerHTML = previewHTML(c);
    paintIcons(preview);
    aiSyncDraftHint(c);
    const sendBtn = document.querySelector('[data-action="send"]');
    if (sendBtn) sendBtn.classList.toggle('is-translating', aiDraftPending.has(c.id));
  }
  function aiDraftBadge(c) {
    const state = aiDraftHint(c);
    return state === '发送原文' ? '' : state;
  }
  function aiSyncDraftHint(c) {
    const hint = $('.language-hint');
    if (!hint) return;
    const badge = aiDraftBadge(c);
    hint.textContent = badge;
    hint.dataset.state = badge;
    hint.hidden = !badge;
  }

  // What the relay gets for a reply: the text, the customer's language, the tone, the business description
  // and the last messages of the conversation as context.
  function aiOutboundInput(c, text) {
    const settings = aiSettings();
    const isGroup = openwaIsGroup(c);
    const context = (data.messages[c.id] || []).slice(-6)
      .map(message => {
        const sender = isGroup && message.side === 'in' ? (message.senderName || (message.senderPhone ? '+' + message.senderPhone : '')) : '';
        return { from: message.side === 'out' ? 'me' : 'customer', text: (sender ? `[${sender}] ` : '') + String(message.text || '').slice(0, 300) };
      })
      .filter(message => message.text.trim());
    return { text, to: aiCustomerLanguage(c), tone: settings.tone, business: settings.business, context };
  }

  // Send guard. While the relay is in use, a reply that is not in the customer's language is translated first
  // and sent only after a second Enter. A customer without a chosen language is not guarded.
  // These helpers run while the page is drawn, so they read the saved settings without creating them.
  const aiGuardOn = () => {
    if (data.ai?.sendGuardLocal === true) return data.ai.sendGuard !== false;
    const shared = aiSharedConfig();
    if (shared && typeof shared.sendGuard === 'boolean') return shared.sendGuard;
    return data.ai?.sendGuard !== false;
  };
  function aiGuardActive(c) {
    return aiRuntime.provider === 'server' && aiGuardOn() && aiCapEnabled('translate.outbound') && Boolean(aiCustomerLanguage(c));
  }
  // Text that needs no translation in any language: no letters at all (numbers, emoji, links), or ok / no.
  function aiGuardNeutral(text) {
    const bare = text.replace(/https?:\/\/\S+|\S+@\S+/g, ' ');
    return !/\p{L}/u.test(bare) || /^(ok|okay|no)[.!?]*$/i.test(bare.trim());
  }
  // The same words, whatever the spacing, punctuation and capitals.
  const aiSameText = (a, b) => a.replace(/[\s\p{P}]/gu, '').toLowerCase() === b.replace(/[\s\p{P}]/gu, '').toLowerCase();

  // The words beside the message box: what Enter will do with the draft.
  function aiDraftHint(c) {
    if (aiDraftPending.has(c.id)) return aiDraftPending.get(c.id).rewrite ? '改写中…' : '翻译中…';
    const d = draft(c), text = d.text.trim();
    if (d.translated) return d.rewritten === d.translated ? '发送改写' : '发送译文';
    return aiGuardActive(c) && text && !aiGuardNeutral(text) ? '待翻译' : '发送原文';
  }
  // The line under the message box that explains the Enter key, and the translation shortcut where it works. A
  // shortcut that is Enter or Shift + Enter takes that key's place: then the send button sends, or no key makes a
  // new line.
  function aiEnterHint(c) {
    const enter = aiGuardActive(c) ? 'Enter 先翻译，再按一次发送' : 'Enter 发送';
    const keys = aiGuardActive(c) ? `${enter}；Shift + Enter 换行` : `${enter}，Shift + Enter 换行`;
    if (!aiShortcutReady(c)) return keys;
    const shortcut = aiShortcut(), named = `${esc(aiShortcutLabel(shortcut))} 翻译`;
    if (shortcut === 'Enter') return `${named}，点击「发送」发出；Shift + Enter 换行`;
    if (shortcut === 'Shift+Enter') return `${enter}；${named}`;
    return `${keys}；${named}`;
  }
  function aiKeysShort(c) {
    if (aiShortcutReady(c) && aiShortcut() === 'Enter') return 'Enter 翻译';
    return aiGuardActive(c) ? 'Enter 先翻译' : 'Enter 发送';
  }
  // The switch of the send guard, beside the message box. Shown only while the relay is in use.
  function aiGuardHTML(c) {
    if (aiRuntime.provider !== 'server' || !aiCustomerLanguage(c)) return '';
    const on = aiGuardOn();
    return `<button class="ai-guard${on ? ' on' : ''}" type="button" data-ai-guard aria-pressed="${on}" title="${on ? '发送保护已开启：不是客户语言的回复先翻译，确认后再发送' : '发送保护已关闭：回复按原文直接发送'}">${icon('ShieldCheck')}发送保护${on ? '开' : '关'}</button>`;
  }
  function aiSetGuard(on) {
    const settings = aiSettings();
    settings.sendGuard = on;
    settings.sendGuardLocal = true;
    persist();
    if (ui.view === 'ai') render();
    const c = selectedCustomer(), button = $('[data-ai-guard]');
    if (c && button) {
      button.outerHTML = aiGuardHTML(c);
      paintIcons($('.composer-tools'));
      aiRefreshDraftPreview(c);
      const enter = $('.composer-keys');
      if (enter) { enter.textContent = aiKeysShort(c); enter.title = aiEnterHint(c); }
    }
    toast(on ? '发送保护已开启。' : '发送保护已关闭，回复按原文直接发送。');
  }

  // A reply typed into the message box. With the send guard active, Enter does not send a text that is not
  // in the customer's language: it asks for the translation, shows it above the box, and the next Enter sends
  // it. A text the relay returns unchanged already is in the customer's language and is sent as typed.
  function aiTranslateDraft(c, text) {
    const targetLang = aiCustomerLanguage(c);
    const request = {};
    aiDraftPending.set(c.id, request);
    aiRefreshDraftPreview(c);
    let payload;
    try {
      payload = aiOutboundInput(c, text);
    } catch {
      if (aiDraftPending.get(c.id) === request) aiDraftPending.delete(c.id);
      aiRefreshDraftPreview(c);
      return toast('翻译初始化失败，请刷新页面重试。');
    }
    aiRun('translate.outbound', payload, { customerId: c.id }).then(result => {
      if (aiDraftPending.get(c.id) === request) aiDraftPending.delete(c.id);
      const current = ui.drafts[c.id];
      const unchanged = current && current.text.trim() === text && aiCustomerLanguage(c) === targetLang;
      if (!result.ok) {
        if (!result.skipped) toast('未能取得译文，消息未发送。可再按 Enter 重试，或关闭发送保护后按原文发送。');
      } else if (unchanged && aiSameText(result.text, text)) {
        const box = $('#composer-text');
        if (ui.view === 'inbox' && selectedCustomer() === c && box && box.value.trim() === text) return aiOldSend();
      } else if (unchanged) {
        current.translated = result.text;
        current.source = text;
        delete current.rewritten;
        delete current.meaning;
        persist();
        toast(`已译为${targetLang}，确认后再按 Enter 发送。`);
      }
      aiRefreshDraftPreview(c);
    });
  }
  const aiOldSend = send;
  send = function() {
    const c = selectedCustomer(), box = $('#composer-text');
    const text = box ? box.value.trim() : '';
    if (!c || !text || account(c.account)?.state !== 'online') return aiOldSend();
    if (aiDraftPending.has(c.id)) return toast(aiDraftPending.get(c.id).rewrite ? '正在改写，请稍候。' : '正在翻译，请稍候。');
    if (!aiGuardActive(c)) return aiOldSend();
    const d = draft(c);
    if ((d.translated && d.source === text) || aiGuardNeutral(text)) return aiOldSend();
    aiTranslateDraft(c, text);
  };

  // ---- the translation shortcut (plans 060 and 062) ----
  // A key, or a combination of keys, set under the gear beside the customer's language. Pressed in the message
  // box it translates what was typed into the customer's language and shows the translation above the box,
  // whether or not the send guard is on; Enter (or the send button) then sends the translation, and what was typed
  // stays in the box. Any key can be the shortcut, with or without modifier keys, and so can modifier keys pressed
  // on their own (plan 062: the owner asked for any key). It is kept in the AI settings as e.g. "Ctrl+Enter", "F2",
  // "Backquote", "Alt+Shift+T" or "Ctrl": the modifier keys in the order Ctrl, Alt, Shift, Meta (on a Mac ⌘ counts
  // as Ctrl), then the key by its place on the keyboard (event.code; letters and digits as they are).
  const AI_SHORTCUT_DEFAULT = 'Ctrl+Enter';
  const AI_SHORTCUT_FORM = /^((Ctrl|Alt|Shift|Meta)\+){0,4}[A-Za-z0-9]{1,24}$/;
  const aiOnMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
  const AI_MODIFIERS = { Control: 'Ctrl', Alt: 'Alt', AltGraph: 'Alt', Shift: 'Shift', Meta: aiOnMac ? 'Ctrl' : 'Meta', OS: 'Meta' };
  const AI_MODIFIER_ORDER = ['Ctrl', 'Alt', 'Shift', 'Meta'];
  const AI_KEY_SIGNS = { Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\', IntlBackslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Space: '空格', Escape: 'Esc', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', NumpadAdd: '小键盘 +', NumpadSubtract: '小键盘 -', NumpadMultiply: '小键盘 *', NumpadDivide: '小键盘 /', NumpadDecimal: '小键盘 .', Meta: 'Win' };
  // How a shortcut is shown: "Ctrl + Enter", "F2", "`", "小键盘 5".
  const aiShortcutLabel = combo => combo.split('+').map(part => AI_KEY_SIGNS[part] || part.replace(/^Numpad(\d)$/, '小键盘 $1')).join(' + ');
  // Why a stored value cannot be the shortcut (it names no key), or '' when it can.
  const aiShortcutProblem = combo => (AI_SHORTCUT_FORM.test(combo || '') ? '' : '没有读到按键：请点击上面的框，再按一次想用的键。');
  // The shortcut in use: the one set under the gear, read without creating the settings, or the default.
  const aiShortcut = () => (aiShortcutProblem(data.ai?.translateKey) ? AI_SHORTCUT_DEFAULT : data.ai.translateKey);
  // The combination a key press makes, e.g. "Ctrl+Shift+K" or "F2"; '' for a modifier key, which counts only when
  // it is pressed on its own (below). The key is told by its place on the keyboard (event.code), so that Alt on a
  // Mac, which changes the character, still gives the letter.
  function aiShortcutOf(event) {
    if (AI_MODIFIERS[event.key]) return '';
    const code = event.code || '';
    const key = /^Key[A-Z]$/.test(code) ? code.slice(3) : /^Digit\d$/.test(code) ? code.slice(5) : code === 'NumpadEnter' ? 'Enter' : /^[A-Za-z0-9]{1,24}$/.test(code) ? code : String(event.key || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 24);
    if (!key) return '';
    const held = [event.ctrlKey || (aiOnMac && event.metaKey) ? 'Ctrl' : '', event.altKey ? 'Alt' : '', event.shiftKey ? 'Shift' : '', !aiOnMac && event.metaKey ? 'Meta' : ''];
    return [...held.filter(Boolean), key].join('+');
  }
  // Modifier keys pressed on their own (e.g. Ctrl pressed and let go): the ones held since every key was up, and
  // whether another key came in between, which makes them part of an ordinary combination instead.
  const aiLone = { held: new Set(), spoiled: false };
  const aiLoneReset = () => { aiLone.held.clear(); aiLone.spoiled = false; };
  function aiLoneDown(event) {
    if (AI_MODIFIERS[event.key]) aiLone.held.add(AI_MODIFIERS[event.key]);
    else aiLone.spoiled = true;
  }
  // At a key's release: once every modifier key is up, the ones pressed on their own ("Ctrl", "Ctrl+Shift"), or ''.
  function aiLoneUp(event) {
    if (event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return '';
    const combo = aiLone.spoiled ? '' : AI_MODIFIER_ORDER.filter(name => aiLone.held.has(name)).join('+');
    aiLoneReset();
    return combo;
  }
  // Whether Enter itself is the shortcut: then the send button sends the translation.
  const aiEnterTaken = () => aiShortcut() === 'Enter';
  // Whether the shortcut can translate for this customer: the relay is in use, translating replies is switched
  // on, and the customer has a language.
  const aiShortcutReady = c => aiRuntime.provider === 'server' && aiCapEnabled('translate.outbound') && Boolean(aiCustomerLanguage(c));
  // The gear beside the customer's language on desktop; replaced by an explicit 「翻译」 button on mobile.
  function aiShortcutGear() {
    const mobBtn = `<button type="button" class="composer-chip ai-mob-translate-btn" data-ai-translate-now aria-label="翻译当前输入">${icon('Languages')}<span>翻译</span></button>`;
    if (aiRuntime.provider !== 'server') return mobBtn;
    return `<button type="button" class="icon-button ai-shortcut-gear" data-ai-shortcut aria-label="翻译快捷键设置" title="翻译快捷键：${esc(aiShortcutLabel(aiShortcut()))}">${icon('Settings')}</button>` + mobBtn;
  }
  // The panel under the gear. Its field records the next key press once it is clicked (or Enter or Space is pressed
  // on it): any key, with or without modifier keys, or modifier keys on their own. Until then Tab and Escape keep
  // their use there, so that the panel can be left with the keyboard.
  let aiRecording = false;
  function aiShortcutOpen() {
    const combo = aiShortcut();
    aiRecording = false;
    fidForm('翻译快捷键', 'ai-shortcut', `<p class="fid-field-help ai-shortcut-about">在消息框中按下快捷键，输入的内容会译为客户语言，显示在消息框上方；再按 Enter 或点击「发送」发送译文。</p>
      ${fidFormRow('快捷键', `<input class="fid-input ai-shortcut-key" id="ai-shortcut-key" value="${esc(aiShortcutLabel(combo))}" readonly aria-describedby="ai-shortcut-help"><input type="hidden" name="combo" value="${esc(combo)}"><span class="fid-field-help" id="ai-shortcut-help">点击上面的框，再按下想用的键：任意一个键或组合键都可以，例如 F2、\`、Tab 或 Ctrl + Enter，也可以单独按 Ctrl、Alt 等键。设为单独的字母、数字、空格、Enter 或 Shift 等键后，在消息框里按它就会翻译，不再输入、发送或换行。浏览器自己的快捷键（如 Ctrl + W）网页收不到。Mac 上 ⌘ 等同于 Ctrl。</span>${fidButton(`恢复默认（${aiShortcutLabel(AI_SHORTCUT_DEFAULT)}）`, '', '', 'slim', 'data-ai-shortcut-default')}`, 'ai-shortcut-key')}`, '保 存');
  }
  // Starts or stops recording in the panel's field; stopped, the field shows the shortcut kept in the form.
  function aiShortcutRecord(on) {
    const field = $('#ai-shortcut-key'), kept = $('#dialog [name="combo"]');
    aiRecording = Boolean(on && field && kept);
    aiLoneReset();
    if (field && kept) field.value = aiRecording ? '请按下新的快捷键…' : aiShortcutLabel(kept.value);
  }
  // Puts a combination into the panel's field and stops recording; a message shown before goes away.
  function aiShortcutShow(combo) {
    const field = $('#ai-shortcut-key'), kept = $('#dialog [name="combo"]');
    if (!field || !kept) return;
    kept.value = combo;
    aiShortcutRecord(false);
    $('#form-error').textContent = '';
    $('#dialog .field-error')?.remove();
    field.removeAttribute('aria-invalid');
    field.setAttribute('aria-describedby', 'ai-shortcut-help');
  }
  fidForms['ai-shortcut-form'] = (f, v) => {
    const combo = v('combo'), problem = aiShortcutProblem(combo);
    if (problem) return error(problem);
    aiSettings().translateKey = combo;
    persist();
    close();
    render();
    toast(`翻译快捷键已设为 ${aiShortcutLabel(combo)}。`);
  };
  // Translates what is typed, when the shortcut is pressed or the explicit mobile translate button is tapped. Nothing is sent.
  function aiTranslateByShortcut(explicit = false) {
    const c = selectedCustomer(), box = $('#composer-text'), text = box ? box.value.trim() : '';
    if (!c) return;
    if (!text) {
      if (explicit) toast('请先输入要翻译的内容。');
      return;
    }
    if (aiRuntime.provider !== 'server') return toast('没有可用的翻译服务，无法翻译。');
    if (!aiCapEnabled('translate.outbound')) return toast('「发送前翻译」已由技术运维停用。');
    if (!aiCustomerLanguage(c)) return toast('请先在上方选择客户语言。');
    if (aiDraftPending.has(c.id)) return toast('正在翻译，请稍候。');
    const d = draft(c);
    if (d.translated && d.source === text) return toast(aiEnterTaken() ? '译文已在消息框上方，点击「发送」即可发出。' : '译文已在消息框上方，点击「发送译文」或按 Enter 发送。');
    const targetLang = aiCustomerLanguage(c);
    const request = {};
    aiDraftPending.set(c.id, request);
    aiRefreshDraftPreview(c);
    aiSyncTranslateBtn(c);
    let payload;
    try {
      payload = aiOutboundInput(c, text);
    } catch {
      if (aiDraftPending.get(c.id) === request) aiDraftPending.delete(c.id);
      aiRefreshDraftPreview(c);
      aiSyncTranslateBtn(c);
      return toast('翻译初始化失败，请刷新页面重试。');
    }
    aiRun('translate.outbound', payload, { customerId: c.id }).then(result => {
      if (aiDraftPending.get(c.id) === request) aiDraftPending.delete(c.id);
      const current = ui.drafts[c.id];
      const unchanged = current && current.text.trim() === text && aiCustomerLanguage(c) === targetLang;
      if (!result.ok) {
        if (!result.skipped) toast('未能取得译文，请稍后再试。');
      } else if (unchanged && aiSameText(result.text, text)) {
        toast(`这段内容已是${targetLang}，${aiEnterTaken() ? '点击「发送」直接发出' : '按 Enter 直接发送'}。`);
      } else if (unchanged) {
        current.translated = result.text;
        current.source = text;
        delete current.rewritten;
        delete current.meaning;
        persist();
        toast(`已译为${targetLang}，${explicit ? '点击「发送译文」即可发出' : (aiEnterTaken() ? '点击「发送」发出译文' : '按 Enter 发送译文')}。`);
      }
      aiRefreshDraftPreview(c);
      aiSyncTranslateBtn(c);
    });
  }
  function aiSyncTranslateBtn(c) {
    const btn = document.querySelector('[data-ai-translate-now]');
    if (!btn) return;
    const busy = Boolean(c && aiDraftPending.has(c.id));
    btn.classList.toggle('is-translating', busy);
    const lbl = btn.querySelector('span:last-child');
    if (lbl) lbl.textContent = busy ? '翻译中…' : '翻译';
  }
  // Key presses. In the message box the shortcut translates — these listeners come before the page's own one,
  // which sends on Enter, so a shortcut with Enter does not send; nothing counts while an input method composes.
  // In the panel's field, while it records, any press is the new shortcut; otherwise Enter or Space starts
  // recording there.
  document.addEventListener('keydown', event => {
    const id = event.target.id;
    if (id === 'composer-text') {
      if (event.isComposing || event.keyCode === 229) return void (aiLone.spoiled = true);
      aiLoneDown(event);
      if (aiShortcutOf(event) !== aiShortcut()) return;
      event.preventDefault();
      event.stopPropagation();
      return aiTranslateByShortcut();
    }
    if (id !== 'ai-shortcut-key') return;
    if (!aiRecording) {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      return aiShortcutRecord(true);
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.isComposing || event.keyCode === 229) return;
    aiLoneDown(event);
    const combo = aiShortcutOf(event);
    if (combo) aiShortcutShow(combo);
  }, true);
  // Modifier keys pressed on their own count when the last of them is let go.
  document.addEventListener('keyup', event => {
    const id = event.target.id;
    if (id !== 'composer-text' && id !== 'ai-shortcut-key') return aiLoneReset();
    const lone = aiLoneUp(event);
    if (lone && id === 'composer-text' && lone === aiShortcut()) aiTranslateByShortcut();
    else if (lone && id === 'ai-shortcut-key' && aiRecording) aiShortcutShow(lone);
  }, true);
  // Leaving the field stops recording; the shortcut kept so far stays.
  document.addEventListener('focusout', event => {
    if (event.target.id === 'ai-shortcut-key' && aiRecording) aiShortcutRecord(false);
  });

  // ---- 改写: 3-option AI ghost bubbles in the chat stream (with inline edit & idempotent send) ----
  // Personas live on the AI page (future supervisor control). A chat writes as the persona chosen for it
  // (aiPersona on the customer: persona id or 'none'), otherwise the default. Submitting the 改写 modal
  // closes it immediately and renders 3 high-distinction draft ghost bubbles at the bottom of #messages.
  // Each ghost bubble supports selection, wa-translator-aligned inline edit (manual edit + "AI 改" minimal
  // rewrite), idempotent direct send (sticky requestId), explicit cancel, and auto-cancel on the next active send.
  const aiCandidates = new Map();
  let aiCandidateSeq = 0;
  function aiSharedPersonas() {
    const raw = Array.isArray(window.WA_SITE?.shared?.personas) ? window.WA_SITE.shared.personas : [];
    const list = raw.filter(p => p && typeof p === 'object' && p.id && p.name && p.text);
    const def = typeof window.WA_SITE?.shared?.defaultPersona === 'string' ? window.WA_SITE.shared.defaultPersona : '';
    return { list, defaultId: list.some(p => p.id === def) ? def : (list[0]?.id || '') };
  }
  // Universal team personas apply to every sub-site by default; adding sub-site personas overrides them.
  // Each employee sub-site can also save its own defaultSharedPersona and per-WA-account accountDefaultPersonas
  // in site-*.db without being overwritten by global supervisor/Tech sync.
  function aiEffectivePersonas(settings = aiSettings()) {
    const shared = aiSharedPersonas();
    if (settings.personas.length > 0) {
      return { source: 'personal', list: settings.personas, defaultId: settings.defaultPersona, sharedCount: shared.list.length, globalDefaultId: shared.defaultId };
    }
    if (shared.list.length > 0) {
      const localDef = settings.defaultSharedPersona && shared.list.some(p => p.id === settings.defaultSharedPersona)
        ? settings.defaultSharedPersona
        : '';
      return { source: 'shared', list: shared.list, defaultId: localDef || shared.defaultId, localDefaultId: localDef, sharedCount: shared.list.length, globalDefaultId: shared.defaultId };
    }
    return { source: 'none', list: [], defaultId: '', sharedCount: 0, globalDefaultId: '' };
  }
  function aiAccountDefaultPersonaId(accountId, settings = aiSettings()) {
    const id = String(accountId || '').trim();
    if (!id) return '';
    const map = settings.accountDefaultPersonas;
    const raw = map && typeof map[id] === 'string' ? map[id].trim() : '';
    if (!raw) return '';
    if (raw === 'none') return 'none';
    const effective = aiEffectivePersonas(settings);
    return effective.list.some(p => p.id === raw) ? raw : '';
  }
  function aiSetAccountDefaultPersona(accountId, personaId) {
    const id = String(accountId || '').trim();
    if (!id) return '';
    const settings = aiSettings();
    const clean = String(personaId || '').trim();
    if (!clean) {
      delete settings.accountDefaultPersonas[id];
    } else if (clean === 'none' || aiEffectivePersonas(settings).list.some(p => p.id === clean)) {
      settings.accountDefaultPersonas[id] = clean;
    } else {
      return '';
    }
    persist();
    return settings.accountDefaultPersonas[id] || '';
  }
  function aiSetSubsiteDefaultPersona(personaId) {
    const settings = aiSettings();
    const effective = aiEffectivePersonas(settings);
    const clean = String(personaId || '').trim();
    if (effective.source === 'personal') {
      if (effective.list.some(p => p.id === clean)) settings.defaultPersona = clean;
    } else if (effective.source === 'shared') {
      settings.defaultSharedPersona = (clean && effective.list.some(p => p.id === clean)) ? clean : '';
    }
    persist();
    return aiEffectivePersonas(settings).defaultId;
  }
  function aiAccountPersonaSelectHtml(accountId, compact = false) {
    const settings = aiSettings();
    const effective = aiEffectivePersonas(settings);
    if (!effective.list.length) return '<span class="fid-small-note">未配置人设</span>';
    const cur = aiAccountDefaultPersonaId(accountId, settings);
    const defPersona = effective.list.find(p => p.id === effective.defaultId);
    const defLabel = defPersona ? `跟随默认（${defPersona.name}）` : '跟随默认';
    const opts = option('', defLabel, cur)
      + effective.list.map(p => option(p.id, p.name, cur)).join('')
      + option('none', '不使用人设', cur);
    return `<select class="fid-select ai-acc-persona-sel${compact ? ' is-compact' : ''}" data-ai-acc-persona="${esc(accountId)}" aria-label="该号码默认 AI 人设">${opts}</select>`;
  }
  function aiSubsitePersonaSelectHtml() {
    const settings = aiSettings();
    const effective = aiEffectivePersonas(settings);
    if (!effective.list.length) return '';
    const globalDef = effective.list.find(p => p.id === effective.globalDefaultId);
    if (effective.source === 'shared') {
      const cur = effective.localDefaultId || '';
      const opts = option('', `跟随团队默认（${globalDef?.name || '未设'}）`, cur)
        + effective.list.map(p => option(p.id, p.name, cur)).join('');
      return `<label class="ai-sub-default-wrap"><span>兜底默认人设</span><select class="fid-select ai-acc-persona-sel" data-ai-subsite-persona aria-label="本子站兜底默认 AI 人设">${opts}</select></label>`;
    }
    const opts = effective.list.map(p => option(p.id, p.name, effective.defaultId)).join('');
    return `<label class="ai-sub-default-wrap"><span>兜底默认人设</span><select class="fid-select ai-acc-persona-sel" data-ai-subsite-persona aria-label="本子站兜底默认 AI 人设">${opts}</select></label>`;
  }
  function aiChatPersona(c) {
    const settings = aiSettings();
    const effective = aiEffectivePersonas(settings);
    if (c.aiPersona === 'none') return null;
    if (c.aiPersona) {
      const exact = effective.list.find(persona => persona.id === c.aiPersona);
      if (exact) return exact;
    }
    const accDef = aiAccountDefaultPersonaId(c.account, settings);
    if (accDef === 'none') return null;
    if (accDef) {
      const accHit = effective.list.find(persona => persona.id === accDef);
      if (accHit) return accHit;
    }
    return effective.list.find(persona => persona.id === effective.defaultId) || null;
  }
  function aiRewriteContext(c) {
    const pad = n => String(n).padStart(2, '0');
    const msgTime = m => {
      if (m.at) {
        const ms = typeof m.at === 'number' ? m.at : Date.parse(m.at);
        if (Number.isFinite(ms)) {
          if (typeof lcLocalDateStr === 'function' && typeof lcFormatClock === 'function') {
            const d = lcLocalDateStr(ms), t = lcFormatClock(ms);
            if (d && t) return `${d} ${t}`;
          }
          const dt = new Date(ms);
          return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
        }
      }
      return m.time ? String(m.time).trim().slice(0, 32) : '';
    };
    return conversationMessages(c)
      .filter(m => !m.revoked && m.type !== 'handoff' && m.side !== 'sys')
      .slice(-20)
      .map(m => {
        const mediaTag = (typeof openwaMediaText === 'object' && openwaMediaText && openwaMediaText[m.type]) || '';
        const raw = (aiVoiceText(m) || (typeof openwaCaption === 'function' ? openwaCaption(c, m) : String(m.text || ''))).trim();
        let text = raw;
        if (!text || text === '[消息]') text = mediaTag;
        else if (mediaTag && text !== mediaTag && !text.startsWith(mediaTag)) text = `${mediaTag} ${text}`;
        if (!text) return null;
        const time = msgTime(m);
        return { from: m.side === 'out' ? 'me' : 'customer', text: text.slice(0, 600), ...(time ? { time } : {}) };
      })
      .filter(Boolean);
  }
  function aiCurrentTimeContext() {
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    try {
      const zone = typeof window !== 'undefined' ? window.WA_TZ?.zone?.() : '';
      if (zone && typeof lcLocalDateStr === 'function' && typeof lcFormatClock === 'function') {
        const day = lcLocalDateStr(now), clk = lcFormatClock(now);
        const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: zone }).format(now);
        const abbr = window.WA_TZ?.abbr?.(now) || zone;
        if (day && clk) return `${day} ${clk} ${weekday} (${abbr})`;
      }
    } catch {}
    const off = -now.getTimezoneOffset();
    const tz = `UTC${off >= 0 ? '+' : '-'}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
    const week = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][now.getDay()];
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())} ${week} (${tz})`;
  }
  function aiCustomerDossierContext(c) {
    if (!c) return '';
    const parts = [];
    const rawName = String(c.name || '').trim();
    const nameDigits = typeof fidPhoneDigits === 'function' ? fidPhoneDigits(rawName) : rawName.replace(/\D/g, '');
    const phoneDigits = typeof fidPhoneDigits === 'function' ? fidPhoneDigits(c.phone) : String(c.phone || '').replace(/\D/g, '');
    const looksLikePhone = !rawName || (nameDigits && phoneDigits && nameDigits === phoneDigits) || /^[\d+\s().-]{6,}$/.test(rawName);
    parts.push(looksLikePhone ? '客户姓名：未知（勿把手机号当姓名称呼）' : `客户姓名：${rawName.slice(0, 40)}`);
    const statusMap = { converted: '已成交', abandoned: '弃单', organic: '自然线索' };
    if (c.customerStatus) parts.push(`状态：${statusMap[c.customerStatus] || String(c.customerStatus).trim()}`);
    if (c.tier) parts.push(`意向等级：${String(c.tier).trim()}`);
    if (c.source) parts.push(`来源：${String(c.source).trim().slice(0, 40)}`);
    const tagNames = (Array.isArray(c.tags) ? c.tags : [])
      .map(id => (typeof tag === 'function' ? tag(id)?.name : '') || '')
      .filter(Boolean)
      .slice(0, 6);
    if (tagNames.length) parts.push(`标签：${tagNames.join('、')}`);
    const shipMap = { pending: '待发货', shipped: '已发货', delivered: '已签收', problem: '异常' };
    const orders = (Array.isArray(c.orders) ? c.orders : [])
      .slice()
      .sort((a, b) => (Date.parse(b?.placedAt || '') || 0) - (Date.parse(a?.placedAt || '') || 0))
      .slice(0, 2)
      .map(o => {
        const no = String(o?.number || o?.no || '').trim();
        const st = String(o?.shipping || o?.status || '').trim();
        const stLabel = st ? (shipMap[st] || st) : '';
        if (!no && !stLabel) return '';
        return no ? (stLabel ? `${no}(${stLabel})` : no) : stLabel;
      })
      .filter(Boolean);
    if (orders.length) parts.push(`订单：${orders.join('、')}`);
    const msgs = conversationMessages(c).filter(m => !m.revoked && m.type !== 'handoff' && m.side !== 'sys');
    const inbound = msgs.filter(m => m.side === 'in');
    if (!inbound.length) {
      parts.push('冷启动状态：客户尚未回复过任何消息（严格控制简短自然破冰）');
    } else {
      const lastIn = inbound[inbound.length - 1];
      const lastAt = typeof lastIn.at === 'number' ? lastIn.at : Date.parse(lastIn.at || '');
      const gapHrs = Number.isFinite(lastAt) ? Math.max(0, Math.round((Date.now() - lastAt) / 3600000)) : null;
      const gapText = gapHrs === null ? '' : (gapHrs >= 24 ? `，距上次回复约${Math.round(gapHrs / 24)}天` : `，距上次回复约${gapHrs}小时`);
      parts.push(`最近互动：客户已回复${inbound.length}条${gapText}`);
    }
    const notes = String(c.notes || '').replace(/\s+/g, ' ').trim();
    const base = parts.join('；');
    if (!notes) return base.slice(0, 600);
    const prefix = base ? `${base}；私密备注：` : '私密备注：';
    const remain = 600 - prefix.length;
    if (remain <= 0) return base.slice(0, 600);
    return prefix + notes.slice(0, remain);
  }
  function aiClearCandidates(customerId, redraw = true) {
    if (!customerId || !aiCandidates.has(customerId)) return;
    aiCandidates.delete(customerId);
    if (redraw) aiRefreshCandidates(customer(customerId));
  }
  function aiMarkCandidatesStale(customerId) {
    const batch = aiCandidates.get(customerId);
    if (!batch || batch.hasNewInbound) return;
    batch.hasNewInbound = true;
    aiRefreshCandidates(customer(customerId), false);
  }
  function aiTransferCandidates(fromId, toId) {
    if (!fromId || !toId || fromId === toId || !aiCandidates.has(fromId)) return;
    if (!aiCandidates.has(toId)) aiCandidates.set(toId, aiCandidates.get(fromId));
    aiCandidates.delete(fromId);
  }
  function aiSendingCandidateInfo(customerId) {
    const batch = aiCandidates.get(customerId);
    return batch?.sending && batch.sendingRequestId ? { requestId: batch.sendingRequestId, text: batch.sendingText } : null;
  }
  // The chip in the toolbar of the message box. Shown while the relay is in use and reply.rewrite is switched on.
  function aiRewriteButton() {
    if (aiRuntime.provider !== 'server' || !aiCapEnabled('reply.rewrite')) return '';
    return `<button type="button" class="composer-chip" data-ai-rewrite aria-label="AI 指令助手" title="打开 AI 指令助手：先选人设并确认指令（输入框内容会自动带入），再结合上下文生成局势分析与 3 条候选回复">${icon('Sparkles')}<span>AI 助手</span></button>`;
  }
  // Quick command chips shown in the AI 指令助手 dialog.
  const AI_REWRITE_CHIPS = [
    ['跟进这个客户', '结合历史聊天记录和客户状态，自然跟进这个客户并引导回复'],
    ['首次简短破冰', '客户尚未回复或刚联系，按冷启动防封原则发一条简短自然的首次破冰消息'],
    ['推进下单/凑单', '自然推进客户确认下单，顺带温和引导选款或凑单'],
    ['打消信任顾虑', '针对客户关心的纯度、品质、安全或真伪顾虑，专业真诚地打消疑虑'],
    ['物流/售后安抚', '先真诚安抚情绪，清晰告知当前物流或售后处理思路，给客户安全感'],
  ];
  function aiCleanInstruction(raw) {
    return String(raw || '').replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, AI_INSTRUCTION_MAX);
  }
  function aiCleanRepName(raw) {
    return String(raw || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, AI_REP_NAME_MAX);
  }
  function aiRepNameMap() {
    const s = aiSettings();
    if (!s.repNames || typeof s.repNames !== 'object' || Array.isArray(s.repNames)) s.repNames = {};
    return s.repNames;
  }
  function aiRepName(accountId) {
    const s = aiSettings();
    const id = typeof accountId === 'string' ? accountId.trim() : '';
    if (id && s.repNames && typeof s.repNames === 'object' && Object.hasOwn(s.repNames, id)) {
      return aiCleanRepName(s.repNames[id]);
    }
    return aiCleanRepName(s.repName);
  }
  function aiSetRepName(accountId, raw) {
    const next = aiCleanRepName(raw);
    const id = typeof accountId === 'string' ? accountId.trim() : '';
    if (id) aiRepNameMap()[id] = next;
    else aiSettings().repName = next;
    return next;
  }
  // Applies the WhatsApp account's configured English rep name into Plan B persona prompts: supports {{REP_NAME}} /
  // {{REP_NAME | Default}} placeholders as well as Plan B's inline "默认英文名 Marcus" wording, and prepends a
  // concise identity lock while staying safely within AI_PERSONA_MAX.
  function aiApplyRepName(personaText, repName = aiRepName()) {
    let text = String(personaText || '').trim();
    if (!text) return '';
    const name = aiCleanRepName(repName);
    text = text.replace(/\{\{\s*REP_NAME(?:\s*\|\s*([^}]+?))?\s*\}\}/gi, (_, fallback) => (name || (fallback ? String(fallback).trim() : '')));
    if (!name) return text;
    text = text.replace(/((?:默认)?英文名|默认名)([：:\s]+)([A-Za-z][A-Za-z .'-]{0,30})/g, (_, label, sep) => `${label.replace(/^默认/, '对外')}${sep}${name}`);
    const lockLine = `【顾问对外英文名锁定】当前顾问对外使用的英文名为 ${name}。在回复中自我介绍、落款或提及自己名字时，请严格使用 ${name}，不要使用人设原文中的其他默认英文名。`;
    if (text.includes(lockLine)) return text;
    const combined = `${lockLine}\n${text}`;
    return combined.length <= AI_PERSONA_MAX ? combined : `${lockLine}\n${text.slice(0, AI_PERSONA_MAX - lockLine.length - 1)}`;
  }
  function aiSyncRepNameUI() {
    const valEl = $('#ai-rep-name-value'), btnEl = $('#ai-rep-name-btn');
    if (!valEl && !btnEl) return;
    const activeAcc = aiActiveAccount();
    if (activeAcc) {
      const name = aiRepName(activeAcc.id);
      const accLabel = [activeAcc.name, activeAcc.number].filter(Boolean).join(' ');
      if (valEl) {
        valEl.textContent = name || '点击设置';
        valEl.classList.toggle('is-empty', !name);
      }
      if (btnEl) {
        btnEl.title = name
          ? `当前 WhatsApp 账号「${accLabel}」对外英文名：${name}（点击按账号管理英文名）`
          : `当前 WhatsApp 账号「${accLabel}」尚未设置对外英文名（点击按账号配置）`;
      }
      return;
    }
    const list = typeof myAccounts === 'function' ? myAccounts() : [];
    if (!list.length) {
      const name = aiRepName();
      if (valEl) {
        valEl.textContent = name || '点击设置';
        valEl.classList.toggle('is-empty', !name);
      }
      if (btnEl) {
        btnEl.title = name
          ? `当前默认对外英文名：${name}（点击修改；绑定 WhatsApp 账号后可按账号分别设置）`
          : '点击按 WhatsApp 账号设置对外英文名（AI 助手将自动替换方案 B 人设里的默认英文名）';
      }
      return;
    }
    const configured = list.map(a => aiRepName(a.id)).filter(Boolean);
    const unique = [...new Set(configured)];
    const shown = unique.length === 1 && configured.length === list.length
      ? unique[0]
      : configured.length ? `已配 ${configured.length}/${list.length} 号` : '按账号设置';
    if (valEl) {
      valEl.textContent = shown;
      valEl.classList.toggle('is-empty', !configured.length);
    }
    if (btnEl) {
      btnEl.title = '点击按 WhatsApp 账号分别设置对外英文名（AI 助手将按当前聊天的账号自动替换方案 B 人设里的默认英文名）';
    }
  }
  function aiActiveAccount() {
    if (typeof selectedCustomer === 'function' && ui.view === 'inbox') {
      const c = selectedCustomer();
      if (c?.account && typeof account === 'function') {
        const a = account(c.account);
        if (a) return a;
      }
    }
    if (ui.account && ui.account !== 'all' && typeof account === 'function') {
      const a = account(ui.account);
      if (a) return a;
    }
    if (typeof myAccounts === 'function') {
      const list = myAccounts();
      if (list.length === 1) return list[0];
    }
    return null;
  }
  function aiRepNameOpen() {
    const list = typeof myAccounts === 'function' ? myAccounts() : [];
    const activeAcc = aiActiveAccount();
    if (!list.length) {
      const cur = aiRepName();
      fidForm('设置对外英文名', 'ai-rep-name', `
        ${fidFormRow('默认对外英文名', `<input class="fid-input" style="width:100%" id="ai-rep-name-input" name="repName" maxlength="${AI_REP_NAME_MAX}" value="${esc(cur)}" placeholder="例如：Irene、Marcus、Chloe（留空则沿用人设默认名）"><span class="fid-field-help">当前尚未绑定 WhatsApp 账号；绑定号码后可在此按每个 WhatsApp 账号分别配置对外英文名。</span>`, 'ai-rep-name-input')}`, '保存英文名');
      return;
    }
    const ordered = activeAcc
      ? [activeAcc, ...list.filter(a => a.id !== activeAcc.id)]
      : list;
    const rows = ordered.map(a => {
      const isCur = activeAcc && a.id === activeAcc.id;
      const cur = aiRepName(a.id);
      const inputId = `ai-rep-acc-${esc(a.id)}`;
      return `<div class="ai-rep-acc-item${isCur ? ' is-active' : ''}">
        <div class="ai-rep-acc-head">
          <label for="${inputId}"><strong>${esc(a.name || '未命名账号')}</strong></label>
          ${a.number ? `<span class="ai-rep-acc-num">${esc(a.number)}</span>` : ''}
          ${isCur ? '<span class="ai-rep-acc-badge">当前账号</span>' : ''}
        </div>
        <input class="fid-input" style="width:100%" id="${inputId}" name="acc_${esc(a.id)}" maxlength="${AI_REP_NAME_MAX}" value="${esc(cur)}" placeholder="例如：Irene、Marcus、Chloe（留空沿用人设默认名）">
      </div>`;
    }).join('');
    fidForm('按 WhatsApp 账号设置对外英文名', 'ai-rep-name', `
      <input type="hidden" name="mode" value="accounts">
      <div class="ai-rep-acc-list">${rows}</div>
      <p class="fid-field-help" style="margin-top:8px">每个 WhatsApp 账号独立保存对外英文名；在该账号对应的客户会话中调用「AI 助手」时，会自动替换方案 B 人设里的默认英文名（Marcus / Ethan / Chloe / Evelyn）。</p>`, '保存全部');
  }
  fidForms['ai-rep-name-form'] = (f, v) => {
    if (v('mode') === 'accounts') {
      const list = typeof myAccounts === 'function' ? myAccounts() : [];
      for (const a of list) {
        aiSetRepName(a.id, v(`acc_${a.id}`));
      }
      if (list.length === 1) aiSettings().repName = aiRepName(list[0].id);
      persist();
      close();
      aiSyncRepNameUI();
      toast('已按 WhatsApp 账号保存对外英文名。');
      return;
    }
    const next = aiSetRepName('', v('repName'));
    persist();
    close();
    aiSyncRepNameUI();
    toast(next ? `已保存对外英文名：${next}` : '已清空对外英文名，将沿用人设默认名。');
  };

  function aiClearComposerCommand(c) {
    const box = $('#composer-text');
    if (box) {
      box.value = '';
      aiResizeComposer();
    }
    if (!c) return;
    aiDraftPending.delete(c.id);
    const d = draft(c);
    if (d) {
      d.text = '';
      d.translated = '';
      d.source = '';
      delete d.rewritten;
      delete d.meaning;
    }
    aiRefreshDraftPreview(c);
    aiSyncTranslateBtn(c);
    if (typeof updateSendState === 'function') updateSendState(c);
    persist();
  }

  function aiRewriteTrigger() {
    aiRewriteOpen('');
  }

  function aiRewriteOpen(presetInstruction = '') {
    const c = selectedCustomer(), box = $('#composer-text'), rawDraft = (box ? box.value : (draft(c)?.text || '')).trim();
    if (!c) return;
    if (aiRuntime.provider !== 'server') return toast('没有可用的 AI 服务，无法调用 AI 助手。');
    if (!aiCustomerLanguage(c)) return toast('当前会话已设为发原文，请先在上方选择目标语言。');
    if (aiCandidates.get(c.id)?.sending) return toast('候选回复正在发送，请稍候。');
    const effective = aiEffectivePersonas(), chosen = aiChatPersona(c)?.id || 'none';
    const personas = effective.list.map(persona => option(persona.id, persona.id === effective.defaultId ? `${persona.name}（默认）` : persona.name, chosen)).join('');
    const chips = AI_REWRITE_CHIPS.map(([label, prompt]) => `<button type="button" class="ai-rewrite-chip" data-ai-rewrite-chip="${esc(prompt)}">${esc(label)}</button>`).join('');
    const prevBatch = aiCandidates.get(c.id);
    const hasLongDraft = rawDraft.length > AI_INSTRUCTION_MAX;
    const initCmd = aiCleanInstruction(presetInstruction || (!hasLongDraft ? rawDraft : '') || prevBatch?.instruction || '');
    const acc = typeof account === 'function' ? account(c.account) : null;
    const accTag = acc ? [acc.name, acc.number].filter(Boolean).join(' · ') : '';
    const curRepName = aiRepName(c.account);
    const repHelp = accTag
      ? `按当前 WhatsApp 账号「${esc(accTag)}」独立保存，自动替换方案 B 人设里的默认英文名。`
      : '与顶部「英文名」联动保存，自动替换方案 B 人设里的默认英文名。';
    const intro = hasLongDraft
      ? `检测到输入框有较长内容（${rawDraft.length} 字），选好人设并提交后将结合最近 20 条带时间聊天记录改写为 3 条${aiCustomerLanguage(c)}候选回复。`
      : rawDraft
        ? `已将输入框内容自动带入上方「给 AI 的指令」（取消弹窗不会清空输入框）；选好人设点「生成候选回复」后，将结合最近 20 条带时间聊天记录与客户档案生成局势分析及 3 条${aiCustomerLanguage(c)}候选回复。`
        : `选好人设并点选或填写指令，AI 将结合最近 20 条带时间聊天记录与客户档案生成局势分析及 3 条${aiCustomerLanguage(c)}候选回复（附中文译文）。`;
    const accDefId = aiAccountDefaultPersonaId(c.account);
    const accDefName = accDefId === 'none' ? '不使用人设' : (effective.list.find(p => p.id === accDefId)?.name || '');
    const subDefName = effective.list.find(p => p.id === effective.defaultId)?.name || '';
    const personaHelp = effective.list.length
      ? `${accDefId ? `当前号码默认：「${esc(accDefName)}」` : `当前跟随兜底默认：「${esc(subDefName || '未设')}」`} · 仅保存在你的子站，不会被全局同步覆盖；可在「号码管理」分号配置。`
      : '还没有全站人设，请联系技术运维在 Tech 运维中心统一配置。';
    const personaRowBtns = effective.list.length
      ? `<div class="ai-persona-def-bar">
          ${c.account ? `<button type="button" class="fid-btn slim" data-ai-set-acc-default="${esc(c.account)}" title="将当前下拉框选中的人设设为该 WhatsApp 号码的默认人设">设为本号默认</button>` : ''}
          <button type="button" class="fid-btn slim" data-ai-set-sub-default title="将当前下拉框选中的人设设为本子站所有未单独配置号码的兜底默认">设为全站默认</button>
        </div>`
      : '';
    fidForm('AI 指令助手', 'ai-rewrite', `<input type="hidden" name="customer" value="${esc(c.id)}">
      ${fidFormRow('人设', `<div class="ai-persona-pick-row"><select class="fid-select" id="ai-rewrite-persona" name="persona" style="flex:1;min-width:0">${personas}${option('none', '不使用人设', chosen)}</select>${personaRowBtns}</div><span class="fid-field-help" id="ai-rewrite-persona-help">${personaHelp}</span>`, 'ai-rewrite-persona')}
      ${fidFormRow('对外英文名', `<input class="fid-input" style="width:100%" id="ai-rewrite-rep-name" name="repName" maxlength="${AI_REP_NAME_MAX}" value="${esc(curRepName)}" placeholder="例如：Irene（留空则沿用人设默认英文名）"><span class="fid-field-help">${repHelp}</span>`, 'ai-rewrite-rep-name')}
      ${fidFormRow('给 AI 的指令', `<div class="ai-rewrite-chips" role="group" aria-label="快捷业务指令">${chips}</div><textarea class="fid-input ai-rewrite-instruction-ta" id="ai-rewrite-instruction" name="instruction" rows="4" maxlength="${AI_INSTRUCTION_MAX}" placeholder="点选上方常用指令，或直接输入（支持 Enter 换行，Ctrl+Enter 直接生成）：例如&#10;我要跟进这个客户&#10;顺便提醒他满 380 刀免邮">${esc(initCmd)}</textarea>`, 'ai-rewrite-instruction', true)}
      <p class="fid-field-help">${esc(intro)}</p>`, '生成候选回复');
  }
  fidForms['ai-rewrite-form'] = (f, v) => {
    const c = customer(v('customer')), instruction = aiCleanInstruction(v('instruction'));
    if (!c) return;
    if (!instruction) return error('请填写给 AI 的指令，例如：我要跟进这个客户。');
    const persona = aiEffectivePersonas().list.find(item => item.id === v('persona')) || null;
    const repName = aiCleanRepName(v('repName'));
    let changed = false;
    if ((persona?.id || 'none') !== (aiChatPersona(c)?.id || 'none')) {
      c.aiPersona = persona?.id || 'none';
      changed = true;
    }
    if (repName !== aiRepName(c.account)) {
      aiSetRepName(c.account, repName);
      if (typeof myAccounts === 'function' && myAccounts().length <= 1) aiSettings().repName = repName;
      aiSyncRepNameUI();
      changed = true;
    }
    if (changed) persist();
    const rawDraft = ($('#composer-text')?.value ?? draft(c)?.text ?? '').trim();
    const text = rawDraft.length > AI_INSTRUCTION_MAX ? rawDraft : '';
    if (!text && rawDraft) aiClearComposerCommand(c);
    close();
    aiGenerateCandidates(c, { text, instruction, persona });
  };

  function aiGenerateCandidates(c, { text, instruction, persona }) {
    const targetLang = aiCustomerLanguage(c);
    if (!c || !targetLang || !instruction) return;
    const seq = ++aiCandidateSeq;
    const batch = {
      seq,
      loading: true,
      error: '',
      personaId: persona?.id || 'none',
      personaName: persona?.name || '',
      targetLang,
      sourceText: text,
      instruction,
      selected: 0,
      editing: false,
      editPending: false,
      editError: '',
      sending: false,
      sendingRequestId: '',
      sendingText: '',
      sendError: '',
      hasNewInbound: false,
      analysis: '',
      options: [],
    };
    aiCandidates.set(c.id, batch);
    aiRefreshCandidates(c, true);
    aiRun('reply.rewrite', {
      count: 3,
      text,
      to: targetLang,
      instruction,
      persona: aiApplyRepName(persona?.text || '', aiRepName(c.account)),
      previewLanguage: aiSettings().readLanguage,
      context: aiRewriteContext(c),
      notes: aiCustomerDossierContext(c),
      now: aiCurrentTimeContext(),
    }, { customerId: c.id }).then(result => {
      const current = aiCandidates.get(c.id);
      if (!current || current.seq !== seq) return;
      current.loading = false;
      current.analysis = String(result.analysis || '').trim();
      const list = Array.isArray(result.options) && result.options.length
        ? result.options
        : result.ok && result.text ? [{ label: '推荐方案', text: result.text, preview: result.preview || '' }] : [];
      if (!result.ok || !list.length) {
        current.error = result.skipped ? 'AI 助手功能当前不可用。' : '未能生成候选回复，请重试。';
      } else {
        current.options = list.slice(0, 3).map((item, idx) => ({
          label: String(item.label || '').trim() || `方案 ${idx + 1}`,
          text: String(item.text || '').trim(),
          aiText: String(item.text || '').trim(),
          preview: String(item.preview || '').trim(),
          zhStale: false,
          editHow: '',
          requestId: '',
          requestText: '',
        }));
        current.selected = 0;
      }
      aiRefreshCandidates(c, true);
    });
  }

  function aiCandidatesHTML(c) {
    const batch = c && aiCandidates.get(c.id);
    if (!batch) return '';
    const selfAv = typeof openwaSelfAvatar === 'function' ? openwaSelfAvatar(c, 'msg-avatar') : '';
    const cmdBrief = String(batch.instruction || '').replace(/\s+/g, ' ').trim();
    const cmdLabel = cmdBrief.length > 26 ? `${cmdBrief.slice(0, 26)}…` : cmdBrief;
    if (batch.loading) {
      const personaLoading = batch.personaName ? `按「${esc(batch.personaName)}」` : '按当前指令';
      return `<div class="ai-ghost-wrap is-loading" data-ai-ghost="${esc(c.id)}" role="region" aria-label="AI 候选回复生成中">
        <div class="ai-ghost-row">
          ${selfAv}
          <div class="ai-ghost-card is-loading-card">
            <div class="ai-ghost-loading-body"><span class="ai-ghost-dot" aria-hidden="true"></span><span>正在${personaLoading}结合上下文执行「${esc(cmdLabel || '生成回复')}」…</span></div>
          </div>
        </div>
        <div class="ai-ghost-actions">
          <button type="button" class="ai-ghost-btn ghost" data-ai-ghost-act="cancel">${icon('X')}<span>取消</span></button>
        </div>
      </div>`;
    }
    if (batch.error || !batch.options.length) {
      return `<div class="ai-ghost-wrap is-error" data-ai-ghost="${esc(c.id)}" role="region" aria-label="AI 候选回复生成失败">
        <div class="ai-ghost-row">
          ${selfAv}
          <div class="ai-ghost-card is-error-card">
            <div class="ai-ghost-err">${esc(batch.error || '未能生成候选回复，请重试。')}</div>
          </div>
        </div>
        <div class="ai-ghost-actions">
          <button type="button" class="ai-ghost-btn" data-ai-ghost-act="retry">${icon('RefreshCw')}<span>重试</span></button>
          <button type="button" class="ai-ghost-btn" data-ai-ghost-act="prompt">${icon('SlidersHorizontal')}<span>改指令</span></button>
          <button type="button" class="ai-ghost-btn ghost" data-ai-ghost-act="cancel">${icon('X')}<span>取消</span></button>
        </div>
      </div>`;
    }
    const selIdx = Math.max(0, Math.min(batch.selected, batch.options.length - 1));
    batch.selected = selIdx;
    const busy = batch.sending || batch.editPending;
    const effective = aiEffectivePersonas();
    const personaSelectHTML = effective.list.length
      ? `<select class="ai-ghost-persona" data-ai-ghost-persona aria-label="切换当前会话人设" title="切换人设并立即按当前指令重新生成" ${busy ? 'disabled' : ''}>${effective.list.map(persona => option(persona.id, persona.name, batch.personaId || 'none')).join('')}${option('none', '不使用人设', batch.personaId || 'none')}</select>${c.account ? `<button type="button" class="ai-ghost-link" data-ai-ghost-act="set-acc-default" title="将当前人设设为该 WhatsApp 号码默认人设" ${busy ? 'disabled' : ''}>设本号默认</button>` : ''}`
      : '';
    const staleBanner = batch.hasNewInbound
      ? `<div class="ai-ghost-stale" role="status">${icon('AlertCircle')}<span>客户刚发来新消息，可点「换一批」或直接发送当前方案</span></div>`
      : '';
    const analysisBanner = batch.analysis
      ? `<div class="ai-ghost-analysis" role="note" aria-label="AI 局势分析"><span class="ai-ghost-analysis-ico" aria-hidden="true">💡</span><div class="ai-ghost-analysis-text">${esc(batch.analysis)}</div></div>`
      : '';
    const cards = batch.options.map((opt, idx) => {
      const active = idx === selIdx;
      const isEditing = active && batch.editing;
      const numLabel = idx === 0 ? '方案 1 · 推荐' : `方案 ${idx + 1}`;
      const previewBlock = opt.preview
        ? `<div class="ai-ghost-preview${opt.zhStale ? ' is-stale' : ''}"><span class="ai-ghost-preview-label">${icon('Languages')}${opt.zhStale ? '改前译文' : '译文'}</span><div class="ai-ghost-preview-text">${esc(opt.preview)}</div></div>`
        : '';
      const bodyHTML = isEditing
        ? `<div class="ai-ghost-editor">
            <textarea id="ai-ghost-edit-text" class="ai-ghost-ta" rows="3" aria-label="编辑候选回复" ${batch.editPending ? 'disabled' : ''}>${esc(opt.text)}</textarea>
            <div class="ai-ghost-erow">
              <input id="ai-ghost-edit-how" class="ai-ghost-how" type="text" maxlength="${AI_INSTRUCTION_MAX}" value="${esc(opt.editHow || '')}" placeholder="哪里要改？（如：更短一点、去掉最后一句）" ${batch.editPending ? 'disabled' : ''}>
              <button type="button" class="ai-ghost-mini ai" data-ai-ghost-act="ai-edit" ${batch.editPending ? 'disabled' : ''}>${batch.editPending ? '改写中…' : 'AI 改'}</button>
              <button type="button" class="ai-ghost-mini done" data-ai-ghost-act="edit-done" ${batch.editPending ? 'disabled' : ''}>完成</button>
            </div>
            ${batch.editError ? `<div class="ai-ghost-edit-err">${esc(batch.editError)}</div>` : ''}
          </div>`
        : `<div class="ai-ghost-text">${esc(opt.text)}</div>${previewBlock}`;
      return `<div class="ai-ghost-row${isEditing ? ' is-editing' : ''}">
        ${selfAv}
        <div class="ai-ghost-card${active ? ' is-selected' : ''}${isEditing ? ' is-editing' : ''}" data-ai-ghost-opt="${idx}" role="radio" aria-checked="${active}" tabindex="${batch.sending ? '-1' : '0'}">
          <div class="ai-ghost-card-head">
            <span class="ai-ghost-radio" aria-hidden="true">${active ? '✓' : ''}</span>
            <span class="ai-ghost-opt-num">${numLabel}</span>
            <span class="ai-ghost-opt-label">${esc(opt.label)}</span>
            <span class="ai-ghost-draft-pill">${active ? '已选草稿' : '未发送'}</span>
          </div>
          ${bodyHTML}
        </div>
      </div>`;
    }).join('');
    const errHTML = batch.sendError ? `<div class="ai-ghost-err ai-ghost-send-err" role="alert">${esc(batch.sendError)}</div>` : '';
    return `<div class="ai-ghost-wrap" data-ai-ghost="${esc(c.id)}" role="region" aria-label="AI 候选草稿气泡（未发送）">
      <div class="ai-ghost-bar">
        <span class="ai-ghost-bar-note" title="${esc(cmdBrief)}">${icon('Sparkles')}<span>${cmdLabel ? `指令「${esc(cmdLabel)}」` : 'AI 候选草稿'} · ${esc(batch.targetLang)}</span></span>
        ${personaSelectHTML}
        <button type="button" class="ai-ghost-link" data-ai-ghost-act="prompt" ${busy ? 'disabled' : ''}>改指令</button>
        <button type="button" class="ai-ghost-link" data-ai-ghost-act="retry" ${busy ? 'disabled' : ''}>换一批</button>
      </div>
      ${staleBanner}
      ${analysisBanner}
      <div class="ai-ghost-list" role="radiogroup" aria-label="选择一条候选回复">${cards}</div>
      ${errHTML}
      <div class="ai-ghost-actions" title="下一次主动发送消息时自动取消候选草稿">
        <button type="button" class="ai-ghost-btn" data-ai-ghost-act="${batch.editing ? 'edit-done' : 'edit'}" ${busy ? 'disabled' : ''}>${icon(batch.editing ? 'Check' : 'SquarePen')}<span>${batch.editing ? '完成修改' : '修改'}</span></button>
        <button type="button" class="ai-ghost-btn send" data-ai-ghost-act="send" ${busy ? 'disabled' : ''}>${icon('Send')}<span>${batch.sending ? '发送中…' : `发送方案 ${selIdx + 1}`}</span></button>
        <button type="button" class="ai-ghost-btn ghost" data-ai-ghost-act="cancel" ${batch.sending ? 'disabled' : ''}>${icon('X')}<span>取消</span></button>
      </div>
    </div>`;
  }

  function aiRefreshCandidates(c, scrollToEnd = false) {
    const slot = $('#ai-candidates-slot');
    if (!c || ui.view !== 'inbox' || !slot || slot.dataset.customer !== c.id) return;
    slot.innerHTML = aiCandidatesHTML(c);
    paintIcons(slot);
    const ta = $('#ai-ghost-edit-text');
    if (ta) ta.style.height = Math.min(220, Math.max(66, ta.scrollHeight + 4)) + 'px';
    if (scrollToEnd && typeof openwaShowEnd === 'function') requestAnimationFrame(openwaShowEnd);
  }

  function aiGhostCommitEditor(batch) {
    const opt = batch?.options?.[batch.selected];
    const ta = $('#ai-ghost-edit-text');
    const how = $('#ai-ghost-edit-how');
    if (opt && ta) {
      if (ta.value !== opt.text) {
        opt.text = ta.value;
        if (opt.text !== opt.aiText) opt.zhStale = true;
        if (opt.text.trim() !== opt.requestText) { opt.requestId = ''; opt.requestText = ''; }
      }
    }
    if (opt && how) opt.editHow = how.value;
  }

  function aiGhostSelect(c, idx) {
    const batch = c && aiCandidates.get(c.id);
    if (!batch || batch.loading || batch.sending || batch.editPending) return;
    if (idx < 0 || idx >= batch.options.length) return;
    if (batch.selected === idx) return;
    if (batch.editing) {
      aiGhostCommitEditor(batch);
      batch.editing = false;
      batch.editError = '';
    }
    batch.selected = idx;
    batch.sendError = '';
    aiRefreshCandidates(c, false);
  }

  function aiGhostEditStart(c) {
    const batch = c && aiCandidates.get(c.id);
    if (!batch || batch.loading || batch.sending || batch.editPending || !batch.options.length) return;
    batch.editing = true;
    batch.editError = '';
    batch.sendError = '';
    aiRefreshCandidates(c, true);
    const ta = $('#ai-ghost-edit-text');
    if (ta) {
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(ta.value.length, ta.value.length);
    }
  }

  function aiGhostEditDone(c) {
    const batch = c && aiCandidates.get(c.id);
    if (!batch || !batch.editing || batch.editPending) return;
    aiGhostCommitEditor(batch);
    batch.editing = false;
    batch.editError = '';
    aiRefreshCandidates(c, false);
  }

  function aiGhostAiEdit(c) {
    const batch = c && aiCandidates.get(c.id);
    if (!batch || !batch.editing || batch.sending || batch.editPending) return;
    aiGhostCommitEditor(batch);
    const opt = batch.options[batch.selected];
    if (!opt) return;
    const how = String(opt.editHow || '').replace(/\s+/g, ' ').trim();
    if (!how) { $('#ai-ghost-edit-how')?.focus(); return; }
    const text = String(opt.text || '').trim();
    if (!text) return toast('当前候选内容为空，无法让 AI 修改。');
    const persona = aiEffectivePersonas().list.find(item => item.id === batch.personaId) || null;
    const seq = batch.seq;
    batch.editPending = true;
    batch.editError = '';
    aiRefreshCandidates(c, false);
    aiRun('reply.rewrite', {
      count: 1,
      text,
      to: batch.targetLang,
      instruction: how,
      persona: aiApplyRepName(persona?.text || '', aiRepName(c.account)),
      previewLanguage: aiSettings().readLanguage,
    }, { customerId: c.id }).then(result => {
      const current = aiCandidates.get(c.id);
      if (!current || current.seq !== seq) return;
      current.editPending = false;
      const target = current.options[current.selected];
      if (!result.ok || !result.text || !target) {
        current.editError = 'AI 局部改写失败，可重试或直接手动修改。';
      } else {
        target.text = result.text;
        target.aiText = result.text;
        if (result.preview) target.preview = result.preview;
        target.zhStale = false;
        target.editHow = '';
        target.requestId = '';
        target.requestText = '';
      }
      aiRefreshCandidates(c, false);
      $('#ai-ghost-edit-how')?.focus({ preventScroll: true });
    });
  }

  async function aiGhostSend(c) {
    const batch = c && aiCandidates.get(c.id);
    if (!batch || batch.loading || batch.sending || batch.editPending || !batch.options.length) return;
    if (batch.editing) aiGhostCommitEditor(batch);
    const opt = batch.options[batch.selected];
    const finalText = String(opt?.text || '').trim();
    if (!finalText) return toast('选中的候选内容为空，请先输入内容。');
    // Sticky per-option idempotency key: identical text retries always reuse the same requestId.
    if (!opt.requestId || opt.requestText !== finalText) {
      opt.requestId = nextId('r');
      opt.requestText = finalText;
    }
    const seq = batch.seq;
    batch.sending = true;
    batch.sendingRequestId = opt.requestId;
    batch.sendingText = finalText;
    batch.sendError = '';
    batch.editing = false;
    aiRefreshCandidates(c, false);
    const res = typeof openwaSendDirect === 'function'
      ? await openwaSendDirect(c, { text: finalText, requestId: opt.requestId, preview: opt.preview, zhStale: opt.zhStale, sourceText: batch.sourceText })
      : { ok: false, error: 'unavailable', message: '发送通道不可用。' };
    const current = aiCandidates.get(c.id);
    if (!current || current.seq !== seq) return;
    if (res.ok) {
      aiCandidates.delete(c.id);
      if (typeof openwaRefresh === 'function') openwaRefresh();
      else render();
      if (ui.view === 'inbox' && selectedCustomer() === c && typeof openwaShowEnd === 'function') requestAnimationFrame(openwaShowEnd);
      return;
    }
    current.sending = false;
    current.sendingRequestId = '';
    current.sendingText = '';
    if (!res.open) { opt.requestId = ''; opt.requestText = ''; }
    current.sendError = res.message || '发送失败，可重试。';
    aiRefreshCandidates(c, true);
    toast(current.sendError);
  }

  function aiGhostRegenerate(c) {
    const batch = c && aiCandidates.get(c.id);
    if (!batch || batch.sending || batch.editPending) return;
    const persona = aiEffectivePersonas().list.find(item => item.id === batch.personaId) || null;
    aiGenerateCandidates(c, { text: batch.sourceText, instruction: batch.instruction, persona });
  }

  // Append live AI candidate ghost bubbles at the end of #messages (inbox only; never inside archived snapshots).
  const aiBaseMessagesHTML = messagesHTML;
  messagesHTML = function(c, opts) {
    const html = aiBaseMessagesHTML(c, opts);
    if (opts?.list) return html;
    return html + `<div id="ai-candidates-slot" data-customer="${esc(c.id)}">${aiCandidatesHTML(c)}</div>`;
  };
  // Legacy translation-preview hook kept clean for normal outbound translations.
  const aiBasePreview = previewHTML;
  previewHTML = function(c) {
    const pending = c && aiDraftPending.get(c.id);
    const lang = aiCustomerLanguage(c);
    if (pending) {
      return `<div class="translation-preview is-pending" role="status" aria-live="polite"><small>${icon('LoaderCircle')}<span>${pending.rewrite ? `正在改写为${esc(lang || '目标语言')}…` : `正在翻译为${esc(lang || '目标语言')}…`}</span></small><div class="ai-trans-skeleton" aria-hidden="true"><span></span><span></span></div></div>`;
    }
    const d = draft(c), html = aiBasePreview(c);
    const mobActions = d.translated
      ? `<div class="mob-preview-actions"><button type="button" class="fid-btn green slim" data-action="send">${icon('Send')}发送译文</button><button type="button" class="fid-btn slim" data-action="mobClearTranslation">清除译文</button></div>`
      : '';
    if (!d.translated || d.rewritten !== d.translated) return d.translated && html ? html.replace(/<\/div>$/, () => mobActions + '</div>') : html;
    return html.replace(`<small>发送前预览 · ${esc(lang)}译文</small>${esc(d.translated)}</div>`,
      () => `<small>改写后 · ${esc(lang)}</small>${esc(d.translated)}${d.meaning ? `<span class="ai-rewrite-meaning"><b>意思</b>${esc(d.meaning)}</span>` : ''}${mobActions}</div>`);
  };

  // The personas on the AI page: a table that names the default, and the dialog that adds or edits one. The first
  // persona becomes the default; when the default is deleted the first of the others takes its place, and a chat
  // that had chosen a deleted persona writes as the default.
  function aiPersonaRows(settings) {
    const effective = aiEffectivePersonas(settings);
    if (effective.source === 'shared') {
      return effective.list.map(persona => `<tr>
        <td><strong>${esc(persona.name)}</strong> <span class="fid-shared-badge">全站通用</span></td>
        <td><span class="fid-ai-persona-text">${esc(persona.text.replace(/\s+/g, ' ').slice(0, 120))}</span></td>
        <td>${persona.id === effective.defaultId ? `<span class="lc-pill ok">${effective.localDefaultId === persona.id ? '本子站默认' : '团队默认'}</span>` : fidButton('设为默认', 'aiPersonaDefaultShared', '', 'slim', fidActionID(persona.id))}</td>
        <td>${fidButton('复制为覆盖', 'aiPersonaCopyShared', 'Copy', 'slim', fidActionID(persona.id))}</td>
      </tr>`).join('');
    }
    return settings.personas.map(persona => `<tr>
        <td><strong>${esc(persona.name)}</strong></td>
        <td><span class="fid-ai-persona-text">${esc(persona.text.replace(/\s+/g, ' ').slice(0, 120))}</span></td>
        <td>${persona.id === settings.defaultPersona ? '<span class="lc-pill ok">默认</span>' : fidButton('设为默认', 'aiPersonaDefault', '', 'slim', fidActionID(persona.id))}</td>
        <td><div class="fid-icon-actions">${fidIcon('编辑人设' + persona.name, 'aiPersonaEdit', 'SquarePen', persona.id)}${fidIcon('删除人设' + persona.name, 'aiPersonaDelete', 'Trash2', persona.id, 'fid-danger')}</div></td>
      </tr>`).join('');
  }
  function aiPersonaEdit(id) {
    const settings = aiSettings(), persona = settings.personas.find(item => item.id === id);
    if (!persona && settings.personas.length >= AI_PERSONAS_MAX) return toast(`最多可以建 ${AI_PERSONAS_MAX} 个人设。`);
    fidForm(persona ? '编辑人设' : '添加人设', 'ai-persona', `<input type="hidden" name="id" value="${esc(persona?.id || '')}">
      ${fidFormRow('名称', fidCountField('ai-persona-name', 'name', persona?.name || '', AI_PERSONA_NAME_MAX, '例如：外贸销售小王', true), 'ai-persona-name', true)}
      ${fidFormRow('人设内容', `<textarea class="fid-input ai-persona-text" id="ai-persona-text" name="text" rows="12" maxlength="${AI_PERSONA_MAX}" style="width:100%">${esc(persona ? persona.text : AI_PERSONA_TEMPLATE)}</textarea><span class="fid-field-help">按每一项填写，用不到的项可以删掉，最多 ${AI_PERSONA_MAX} 字。改写时 AI 以这个身份和口吻来写，不会自行报价：报价请用「报价」选择。</span>`, 'ai-persona-text', true)}`, '保 存', { wide: true });
  }
  fidForms['ai-persona-form'] = (f, v) => {
    const settings = aiSettings(), id = v('id'), persona = settings.personas.find(item => item.id === id), name = v('name'), text = v('text');
    if (id && !persona) return close();
    if (!name) return error('请填写人设名称。');
    if (settings.personas.some(item => item !== persona && item.name.toLowerCase() === name.toLowerCase())) return error('已有同名的人设，请换一个名称。');
    if (!text) return error('请填写人设内容。');
    if (!persona && settings.personas.length >= AI_PERSONAS_MAX) return error(`最多可以建 ${AI_PERSONAS_MAX} 个人设。`);
    const values = { name: name.slice(0, AI_PERSONA_NAME_MAX), text: text.slice(0, AI_PERSONA_MAX) };
    if (persona) Object.assign(persona, values);
    else settings.personas.push({ id: nextId('persona'), ...values });
    if (!settings.defaultPersona) settings.defaultPersona = settings.personas[0].id;
    persist();
    close();
    render();
    toast(persona ? '人设已保存。' : `人设「${values.name}」已添加。`);
  };
  Object.assign(fidActions, {
    aiPersonaAdd: () => aiPersonaEdit(''),
    aiPersonaEdit,
    aiPersonaCopyShared: id => {
      const settings = aiSettings(), shared = aiSharedPersonas().list.find(item => item.id === id);
      if (!shared) return;
      if (settings.personas.length >= AI_PERSONAS_MAX) return toast(`最多可以建 ${AI_PERSONAS_MAX} 个人设。`);
      const copy = { id: nextId('persona'), name: shared.name.slice(0, AI_PERSONA_NAME_MAX), text: shared.text.slice(0, AI_PERSONA_MAX) };
      settings.personas.push(copy);
      if (!settings.defaultPersona) settings.defaultPersona = copy.id;
      persist();
      render();
      aiPersonaEdit(copy.id);
      toast(`已复制「${shared.name}」为本子站覆盖人设，可按需修改。`);
    },
    aiPersonaResetShared: () => {
      const shared = aiSharedPersonas();
      if (!aiSettings().personas.length || !shared.list.length) return;
      fidConfirm('恢复使用全站通用人设', `将清空本子站自定义的 ${aiSettings().personas.length} 个人设，并自动恢复使用全站通用人设（共 ${shared.list.length} 个）。确认恢复？`, 'aiPersonaResetSharedDo', '', 'danger');
    },
    aiPersonaResetSharedDo: () => {
      const settings = aiSettings();
      close();
      settings.personas = [];
      settings.defaultPersona = '';
      persist();
      render();
      toast('已清空本子站覆盖，恢复使用全站通用人设。');
    },
    aiPersonaDefault: id => {
      const settings = aiSettings(), persona = settings.personas.find(item => item.id === id);
      if (!persona) return;
      settings.defaultPersona = persona.id;
      persist();
      render();
      toast(`「${persona.name}」已设为默认人设。`);
    },
    aiPersonaDefaultShared: id => {
      const persona = aiSharedPersonas().list.find(item => item.id === id);
      if (!persona) return;
      aiSetSubsiteDefaultPersona(persona.id);
      render();
      toast(`「${persona.name}」已设为本子站默认人设（不受全局同步覆盖）。`);
    },
    aiPersonaDelete: id => {
      const persona = aiSettings().personas.find(item => item.id === id);
      if (persona) fidConfirm('删除人设', `删除人设「${persona.name}」？选择了它的会话改用默认人设。`, 'aiPersonaDeleteDo', persona.id, 'danger');
    },
    aiPersonaDeleteDo: id => {
      const settings = aiSettings(), persona = settings.personas.find(item => item.id === id);
      close();
      if (!persona) return;
      settings.personas = settings.personas.filter(item => item !== persona);
      if (settings.defaultPersona === persona.id) settings.defaultPersona = settings.personas[0]?.id || '';
      persist();
      render();
      toast(`人设「${persona.name}」已删除${!settings.personas.length && aiSharedPersonas().list.length ? '，已自动恢复全站通用人设' : ''}。`);
    },
  });

  function renderAiPage() {
    // AI configuration moved out of the agent workspace into the dedicated Tech Ops Console.
    if (window.WA_SITE?.user?.role === 'agent') {
      if (Array.isArray(ui.tabs)) ui.tabs = ui.tabs.filter(tab => tab !== 'ai');
      setTimeout(() => navigate('inbox', 'replace'), 0);
      return '';
    }
    const settings = aiSettings();
    const capabilityName = id => AI_CAPABILITIES.find(item => item.id === id)?.name || id;
    const relay = aiRuntime.provider === 'server';
    const voice = Boolean(aiRuntime.status?.voice?.configured);
    const providerNote = relay
      ? '由本站服务器中转调用模型服务，密钥只保存在服务器，不进入浏览器。'
      : aiRuntime.status
        ? '服务器尚未配置可用的模型服务，翻译暂不可用。'
        : '当前页面没有连接服务器，翻译不可用。';
    const capabilityRows = AI_CAPABILITIES.map(({ id, name, description }) => {
      const total = settings.totals[id], on = settings.enabled[id];
      return `<tr>
        <td><strong>${esc(name)}</strong><small>${esc(id)}</small></td>
        <td>${esc(description)}</td>
        <td><label class="fid-ai-switch"><input type="checkbox" role="switch" id="fid-ai-${esc(id.replace('.', '-'))}" data-ai-capability="${esc(id)}" ${on ? 'checked' : ''} aria-label="${esc(name)}">${on ? '已启用' : '已停用'}</label></td>
        <td>${total.calls}</td><td>${total.inputChars}</td><td>${total.outputChars}</td>
      </tr>`;
    }).join('');
    const usageRows = settings.usage.slice(0, AI_USAGE_SHOWN).map(entry => `<tr>
        <td>${esc(fidDate(entry.at))}</td><td>${esc(capabilityName(entry.capability))}</td>
        <td>${esc(customer(entry.customerId)?.name || '—')}</td><td>${esc(member(entry.by)?.name || '—')}</td>
        <td>${entry.inputChars}</td><td>${entry.outputChars}</td>
        <td><span class="lc-pill ${entry.ok ? 'ok' : 'warn'}">${entry.ok ? '成功' : '无结果'}</span></td>
      </tr>`).join('');
    return `<section class="fid-page"><div class="fid-panel fid-ai">
      ${fidHead('AI 能力', '翻译等 AI 功能都经由同一个接入点调用，每次调用记录一条用量。')}
      <div class="fid-ai-provider"><strong>当前接入</strong><span class="lc-pill ${relay ? 'ok' : 'warn'}">${esc(relay ? `${aiRuntime.status.provider} · ${aiRuntime.status.model}` : '未连接')}</span><span>${providerNote}</span></div>
      <div class="fid-ai-provider"><strong>语音服务</strong><span class="lc-pill ${voice ? 'ok' : 'warn'}">${esc(voice ? `${aiRuntime.status.voice.provider} · ${aiRuntime.status.voice.model}` : '未连接')}</span><span>${voice ? '语音消息由本站服务器交给语音服务转成文字，每条语音只转一次。' : '服务器尚未配置语音服务，语音转文字暂不可用。'}</span></div>
      <div class="fid-ai-provider"><strong>译文语言</strong><select class="fid-select" data-ai-setting="readLanguage" aria-label="译文语言">${AI_READ_LANGUAGES.map(language => option(language, language, settings.readLanguage)).join('')}</select><span>客户发来的消息译为这种语言，显示在原文下方；只对之后收到的消息生效。</span></div>
      <div class="fid-ai-provider"><strong>回复语气</strong><select class="fid-select" data-ai-setting="tone" aria-label="回复语气">${AI_TONES.map(([value, label]) => option(value, label, settings.tone)).join('')}</select><span>把你的回复译给客户时采用的语气。</span></div>
      <div class="fid-ai-provider fid-ai-business"><strong>业务说明</strong><textarea class="fid-input" data-ai-setting="business" aria-label="业务说明" maxlength="${AI_BUSINESS_MAX}" rows="2" placeholder="选填，例如：我们向美国和波多黎各的小型餐饮企业销售厨房设备。">${esc(settings.business)}</textarea><span>选填。翻译回复时一并提供给模型，让用词贴合你的业务；同时提供的还有该会话最近 6 条消息。</span></div>
      <div class="fid-ai-provider"><strong>发送保护</strong><label class="fid-ai-switch"><input type="checkbox" role="switch" data-ai-setting="sendGuard" ${settings.sendGuard ? 'checked' : ''} aria-label="发送保护">${settings.sendGuard ? '已开启' : '已关闭'}</label><span>开启后，不是客户语言的回复不会直接发出：第一次按 Enter 先翻译，确认译文后再按一次发送。也可在输入框旁切换。</span></div>
      <h2>人设</h2>
      ${(() => {
        const eff = aiEffectivePersonas(settings);
        if (eff.source === 'shared') {
          return `<div class="price-shared-banner"><strong>当前使用全站通用人设</strong><span>由主站统一维护（共 ${eff.list.length} 个），全站所有子站自动生效；如需在本子站单独微调，可点击右侧「复制为覆盖」或下方「添加本子站覆盖人设」。</span></div>`;
        }
        if (eff.source === 'personal' && eff.sharedCount > 0) {
          return `<div class="price-shared-banner is-override"><strong>本子站已使用自定义人设覆盖全站通用人设</strong><span>当前「改写」按下方本子站人设生效（共 ${eff.list.length} 个）；清空全部个人人设后将自动恢复全站通用人设（共 ${eff.sharedCount} 个）。</span></div>`;
        }
        return '';
      })()}
      <p class="fid-field-help">点击消息框上方的「改写」，AI 以所选人设的身份和口吻在聊天区生成 3 条候选草稿气泡。全站通用人设默认对所有子站生效，子站也可自建人设进行覆盖。翻译回复不使用人设。</p>
      ${fidTable('fid-ai-personas', ['名称', '内容', '默认', '操作'], aiPersonaRows(settings), '还没有人设。可在主管主站设置全站通用人设，或点击「添加人设」创建本子站专属人设。')}
      <div class="fid-actions">${fidButton(aiEffectivePersonas(settings).source === 'shared' ? '添加本子站覆盖人设' : '添加人设', 'aiPersonaAdd', 'Plus', 'tint', settings.personas.length >= AI_PERSONAS_MAX ? 'disabled' : '')}${settings.personas.length > 0 && aiSharedPersonas().list.length > 0 ? fidButton('恢复全站通用人设', 'aiPersonaResetShared', 'RotateCcw') : ''}</div>
      <h2>能力清单</h2>
      ${fidTable('fid-ai-capabilities', ['能力', '说明', '状态', '调用次数', '输入字符', '输出字符'], capabilityRows)}
      <p class="fid-field-help">停用后该能力不再被调用，也不产生用量记录。</p>
      <h2>最近调用</h2>
      ${fidTable('fid-ai-usage', ['时间', '能力', '客户', '操作人', '输入字符', '输出字符', '结果'], usageRows, '暂无调用记录。收到客户消息或翻译回复后，这里会出现记录。')}
      <p class="fid-field-help">显示最近 ${AI_USAGE_SHOWN} 次调用，最多保留 ${AI_USAGE_KEPT} 条；累计数见上表。</p>
    </div></section>`;
  }

  // ---- the customer's language ----
  // The choice in the toolbar of a conversation: defaults to English at read time, switchable to any language or no translation.
  function aiLanguagePicker(c) {
    const explicit = aiExplicitLanguage(c);
    const current = aiCustomerLanguage(c);
    const listed = !current || AI_CUSTOMER_LANGUAGES.includes(current) ? AI_CUSTOMER_LANGUAGES : [current, ...AI_CUSTOMER_LANGUAGES];
    const defaultOpt = !explicit ? option('', '英语（默认）', '') : '';
    const opts = listed.map(language => option(language, language, explicit ? current : '')).join('');
    return `<label class="ai-language-pick" title="客户语言（默认英语，可随时切换）">${icon('Languages')}<span class="sr-only">客户语言</span><select class="fid-select" data-ai-language="${esc(c.id)}" aria-label="客户语言">${defaultOpt}${opts}${option(AI_NO_LANGUAGE, '不翻译（发原文）', current ? '' : AI_NO_LANGUAGE)}${option('__other', '其他语言…', '')}</select></label>${aiShortcutGear()}`;
  }
  // Lightweight non-blocking mismatch hint for chats still on unlocked default English when the customer writes in
  // Chinese or another clear non-English language. Clicking either button locks the chat's language and dismisses it.
  const AI_SPANISH_WORDS = /\b(hola|gracias|buenos|buenas|saludos|disculpa|quiero|necesito|cuanto|cuánto|precio|envio|envío|pueden|puede|por\s+favor|nevera|tengo|estoy|tambien|también|donde|dónde|como|cómo|querida|querido|feliz|navidad|están|estan|para|pero|siempre|cuando)\b/gi;
  const AI_PORTUGUESE_WORDS = /\b(olá|ola|obrigado|obrigada|você|voce|preço|bom\s+dia|boa\s+tarde|tudo\s+bem|quanto\s+custa|preciso|entrega)\b/gi;
  const AI_FRENCH_WORDS = /\b(bonjour|bonsoir|merci|combien|livraison|voudrais|besoin|pouvez|tarif|commande|salut|aujourd'hui|ça)\b/gi;
  const AI_GERMAN_WORDS = /\b(guten\s+tag|hallo|danke|bitte|wie\s+viel|können|möchte|lieferung|bestellung|versand)\b/gi;
  function aiDetectMismatch(c) {
    if (!c || aiExplicitLanguage(c)) return null;
    const list = (data.messages[c.id] || []).slice(-12).reverse();
    let snippet = '';
    for (const m of list) {
      if (m.side !== 'in' || m.revoked) continue;
      const raw = aiVoiceText(m) || String(m.text || '').trim();
      if (!raw || raw === openwaMediaText[m.type] || raw === '[消息]' || aiGuardNeutral(raw)) continue;
      snippet = raw;
      break;
    }
    if (!snippet) return null;
    const count = rx => (snippet.match(rx) || []).length;
    const distinct = rx => new Set((snippet.match(rx) || []).map(w => w.toLowerCase())).size;
    if (count(/[\u3040-\u30FF]/g) >= 2) return { label: '疑似日语消息', target: '日语', action: '切为日语' };
    if (count(/[\uAC00-\uD7AF]/g) >= 2) return { label: '疑似韩语消息', target: '韩语', action: '切为韩语' };
    if (count(/[\u4E00-\u9FFF]/g) >= 2) return { label: '对方发的是中文', target: AI_NO_LANGUAGE, action: '切为发原文' };
    if (count(/[\u0400-\u04FF]/g) >= 3) return { label: '疑似俄语消息', target: '俄语', action: '切为俄语' };
    if (count(/[\u0600-\u06FF]/g) >= 3) return { label: '疑似阿拉伯语消息', target: '阿拉伯语', action: '切为阿拉伯语' };
    const ptHits = distinct(AI_PORTUGUESE_WORDS);
    if (/[ãõÃÕ]/.test(snippet) || (/[çÇ]/.test(snippet) && ptHits >= 1) || ptHits >= 2) return { label: '疑似葡萄牙语消息', target: '葡萄牙语', action: '切为葡萄牙语' };
    const esHits = distinct(AI_SPANISH_WORDS);
    if (/[¿¡ñÑ]/.test(snippet) || (/[áéíóúüÁÉÍÓÚÜ]/.test(snippet) && esHits >= 1) || esHits >= 2) return { label: '疑似西班牙语消息', target: '西班牙语', action: '切为西班牙语' };
    if (distinct(AI_FRENCH_WORDS) >= 2) return { label: '疑似法语消息', target: '法语', action: '切为法语' };
    if (/ß/.test(snippet) || distinct(AI_GERMAN_WORDS) >= 2) return { label: '疑似德语消息', target: '德语', action: '切为德语' };
    return null;
  }
  function aiLanguageMismatchHTML(c) {
    const hit = aiDetectMismatch(c);
    if (!hit) return '';
    return `<div class="ai-lang-mismatch" role="status"><span>${icon('Languages')}${esc(hit.label)}，当前默认按英语回复</span><button type="button" class="ai-mismatch-btn is-primary" data-ai-lang-quick="${esc(hit.target)}" data-customer="${esc(c.id)}">${esc(hit.action)}</button><button type="button" class="ai-mismatch-btn" data-ai-lang-quick="${AI_DEFAULT_LANGUAGE}" data-customer="${esc(c.id)}">保持英语</button></div>`;
  }
  // Sets the customer's language ('none' for explicit opt-out, '' for read-time default). A translation made for another
  // language no longer fits the draft, so the draft goes back to what was typed.
  function aiSetLanguage(c, language) {
    const next = language === AI_NO_LANGUAGE ? AI_NO_LANGUAGE : String(language || '').trim();
    const effective = next === AI_NO_LANGUAGE ? '' : (next || AI_DEFAULT_LANGUAGE);
    if (c.language === next && aiCustomerLanguage(c) === effective) return;
    c.language = next;
    const d = ui.drafts[c.id];
    if (d) {
      Object.assign(d, { translated: '', source: '' });
      delete d.rewritten;
      delete d.meaning;
    }
    aiDraftPending.delete(c.id);
    lcLog(c.id, 'profile', next === AI_NO_LANGUAGE ? '客户语言设为不翻译（发原文）' : `客户语言设为${effective}`);
    persist();
    render();
    toast(next === AI_NO_LANGUAGE ? '已设为不翻译，回复将按原文直接发送。' : `客户语言已设为${effective}，回复会先译为${effective}。`);
  }
  fidForms['ai-language-form'] = (f, v) => {
    const c = customer(v('customer')), language = v('language').replace(/\s+/g, ' ').trim();
    if (!c) return;
    if (!AI_LANGUAGE_NAME.test(language) || language === '其他') return error('请填写语言的名称，例如 希腊语；只能包含文字、空格和括号。');
    close();
    aiSetLanguage(c, language);
  };

  document.addEventListener('change', event => {
    if (event.target.dataset?.aiLanguage) {
      const c = customer(event.target.dataset.aiLanguage), value = event.target.value;
      if (!c) return;
      if (value !== '__other') return aiSetLanguage(c, value);
      // Another language: asked for by name; the choice shows the current language again until it is given.
      event.target.value = aiExplicitLanguage(c);
      fidForm('其他语言', 'ai-language', `<input type="hidden" name="customer" value="${esc(c.id)}">${fidFormRow('语言名称', `<input class="fid-input" style="width:100%" name="language" maxlength="40" placeholder="例如 希腊语">`)}<p class="fid-field-help">回复会先译为这种语言，确认后再发送。</p>`);
      return;
    }
    if (event.target.dataset?.aiSetting === 'readLanguage') {
      aiSettings().readLanguage = event.target.value;
      persist();
      render();
      toast(`译文语言已设为 ${aiSettings().readLanguage}。`);
      return;
    }
    if (event.target.dataset?.aiSetting === 'tone') {
      aiSettings().tone = event.target.value;
      persist();
      render();
      toast(`回复语气已设为「${AI_TONES.find(tone => tone[0] === aiSettings().tone)[1]}」。`);
      return;
    }
    if (event.target.dataset?.aiSetting === 'business') {
      aiSettings().business = event.target.value.trim().slice(0, AI_BUSINESS_MAX);
      persist();
      render();
      toast('业务说明已保存。');
      return;
    }
    if (event.target.dataset?.aiSetting === 'sendGuard') return aiSetGuard(event.target.checked);
    const id = event.target.dataset?.aiCapability;
    const capability = AI_CAPABILITIES.find(item => item.id === id);
    if (!capability) return;
    const on = event.target.checked;
    aiSettings().enabled[id] = on;
    persist();
    render();
    toast(`${capability.name}已${on ? '启用' : '停用'}。`);
  });

  // ---- voice notes into text (auto-transcribe latest incoming voice notes after 600ms dwell + manual click) ----
  const AI_VOICE_AUTO_LIMIT = 5;
  const AI_VOICE_DWELL_MS = 600;
  const aiTranscribing = new Set();
  const aiVoiceFailed = new Set();
  const aiVoiceQueue = [];
  let aiVoiceBusy = false, aiVoiceTimer = 0, aiVoiceChat = '', aiVoiceDwelt = '';
  // Under a voice note or sound file: its words once they are known, otherwise inline busy/failed/retry status.
  function aiTranscriptHTML(c, m) {
    if (m.transcript) return `<div class="message-translation ai-transcript"><span class="translation-label">${icon('FileText')}转写</span><div>${esc(m.transcript)}</div></div>`;
    if (!c.waChat || !aiCapEnabled('voice.transcribe') || !aiRuntime.provider || !aiRuntime.status?.voice?.configured) return '';
    const busy = aiTranscribing.has(m.id), failed = aiVoiceFailed.has(m.id);
    return `<button type="button" class="fid-link ai-transcribe${failed ? ' is-failed' : ''}" data-ai-transcribe="${esc(m.id)}" ${busy ? 'disabled' : ''}>${icon('FileText')}${busy ? '语音转写中…' : failed ? '未转出 · 点击重试' : '转文字'}</button>`;
  }
  // Draws the open conversation again when it is this customer's.
  function aiRedraw(c) {
    const box = $('#messages');
    if (ui.view !== 'inbox' || !box || box.dataset.customer !== c.id) return;
    const atBottom = box.scrollHeight - box.clientHeight - box.scrollTop <= 40, fromEnd = box.scrollHeight - box.scrollTop;
    openwaKeepPlaying(() => {
      box.innerHTML = messagesHTML(c);
    });
    paintIcons(box);
    const mismatch = $('#ai-lang-mismatch');
    if (mismatch) { mismatch.innerHTML = aiLanguageMismatchHTML(c); paintIcons(mismatch); }
    // At its end the conversation stays at its end: scrolled there now and noted as the page's own move (plan 071),
    // so that a picture that takes its height a moment later keeps it there instead of reading as someone scrolling
    // away. Further up, what is being read stays where it is while translations come in above it.
    if (atBottom) openwaShowEnd();
    else box.scrollTop = box.scrollHeight - fromEnd;
  }
  // Turns one voice note into text and keeps the text on the message. Incoming voice transcripts are translated
  // into the reading language right away.
  function aiTranscribeMessage(c, message, { silent = false } = {}) {
    if (aiHalted()) { aiStopQueues(); return Promise.resolve(false); }
    if (!c || !message || !message.wa || !c.waChat || message.revoked || aiTranscribing.has(message.id)) return Promise.resolve(false);
    aiTranscribing.add(message.id);
    aiRedraw(c);
    return aiRun('voice.transcribe', { account: c.account, chat: c.waChat, id: message.wa }, { customerId: c.id }).then(result => {
      aiTranscribing.delete(message.id);
      if (aiHalted()) { aiStopQueues(); return false; }
      if (result.ok && !message.revoked) {
        aiVoiceFailed.delete(message.id);
        message.transcript = result.text;
        persist();
      } else {
        aiVoiceFailed.add(message.id);
        if (!silent && !result.skipped) toast('这条语音未能转成文字，请稍后再试。');
      }
      aiRedraw(c);
      if (!result.ok || message.revoked || message.side !== 'in') return result.ok;
      if (aiGuardNeutral(result.text) || aiAsked.has(message.id)) return true;
      const readLang = aiSettings().readLanguage;
      aiAsked.add(message.id);
      aiRedraw(c);
      return aiRun('translate.inbound', { text: result.text, to: aiSettings().readLanguage }, { customerId: c.id }).then(translated => {
        aiAsked.delete(message.id);
        if (aiHalted() || message.revoked) return true;
        if (translated.ok) {
          aiTranslateFailed.delete(message.id);
          message.translatedTo = readLang;
          if (translated.text.trim() !== result.text.trim()) message.translated = translated.text;
          persist();
        } else if (!translated.skipped) {
          aiTranslateFailed.add(message.id);
        }
        aiRedraw(c);
        return true;
      });
    });
  }
  function aiTranscribe(messageId) {
    const c = selectedCustomer(), message = c && (data.messages[c.id] || []).find(m => m.id === messageId);
    if (!message) return;
    aiVoiceFailed.delete(messageId);
    aiTranscribeMessage(c, message, { silent: false });
  }
  function aiVoicePump() {
    if (aiHalted()) return aiStopQueues();
    if (aiVoiceBusy || !aiVoiceQueue.length) return;
    const [c, message] = aiVoiceQueue.shift();
    if (!message || message.transcript || message.revoked || aiTranscribing.has(message.id) || aiVoiceFailed.has(message.id)) return aiVoicePump();
    aiVoiceBusy = true;
    aiTranscribeMessage(c, message, { silent: true }).finally(() => {
      aiVoiceBusy = false;
      if (!aiHalted()) aiVoicePump();
    });
  }
  function aiEnqueueVoice(c) {
    if (aiHalted() || !c?.waChat || !aiCapEnabled('voice.transcribe') || !aiRuntime.provider || !aiRuntime.status?.voice?.configured) return;
    const queued = new Set(aiVoiceQueue.map(([, m]) => m.id));
    // Auto-transcribe incoming customer voice notes only; outgoing voice keeps manual click.
    const list = (data.messages[c.id] || []).filter(m => (m.type === 'voice' || m.type === 'audio') && m.side === 'in' && m.wa && !m.transcript && !m.revoked && !aiTranscribing.has(m.id) && !aiVoiceFailed.has(m.id) && !queued.has(m.id));
    for (const m of list.slice(-AI_VOICE_AUTO_LIMIT).reverse()) aiVoiceQueue.push([c, m]);
    aiVoicePump();
  }
  function aiResetVoiceDwell() {
    clearTimeout(aiVoiceTimer);
    aiVoiceTimer = 0;
    aiVoiceChat = '';
    aiVoiceDwelt = '';
  }
  function aiAutoTranscribeConversation(c) {
    if (aiHalted()) { aiResetVoiceDwell(); return aiStopQueues(); }
    if (!c?.waChat || !aiCapEnabled('voice.transcribe') || !aiRuntime.provider || !aiRuntime.status?.voice?.configured) return;
    if (c.id !== aiVoiceChat) {
      for (let i = aiVoiceQueue.length - 1; i >= 0; i--) if (aiVoiceQueue[i][0].id !== c.id) aiVoiceQueue.splice(i, 1);
      clearTimeout(aiVoiceTimer);
      aiVoiceChat = c.id;
      aiVoiceDwelt = '';
      aiVoiceTimer = setTimeout(() => {
        aiVoiceTimer = 0;
        if (aiHalted() || ui.view !== 'inbox' || $('#messages')?.dataset.customer !== c.id) {
          if (aiVoiceChat === c.id) aiVoiceChat = '';
          return;
        }
        aiVoiceDwelt = c.id;
        aiEnqueueVoice(c);
      }, AI_VOICE_DWELL_MS);
    } else if (aiVoiceDwelt === c.id) {
      aiEnqueueVoice(c);
    }
  }
  // Auto-grows the message textarea between 36px and 140px as multi-line quotes or quick replies are typed/inserted.
  function aiResizeComposer(box = $('#composer-text')) {
    if (!box) return;
    box.style.height = 'auto';
    const next = Math.min(140, Math.max(36, box.scrollHeight));
    box.style.height = next + 'px';
    box.style.overflowY = box.scrollHeight > 140 ? 'auto' : 'hidden';
  }

  document.addEventListener('input', event => {
    if (event.target.id === 'composer-text') aiResizeComposer(event.target);
  });

  document.addEventListener('input', event => {
    if (event.target.id === 'ai-ghost-edit-text') {
      const wrap = event.target.closest?.('[data-ai-ghost]');
      const c = customer(wrap?.dataset.aiGhost), batch = c && aiCandidates.get(c.id), opt = batch?.options?.[batch.selected];
      if (opt) {
        opt.text = event.target.value;
        if (opt.text !== opt.aiText) opt.zhStale = true;
        if (opt.text.trim() !== opt.requestText) { opt.requestId = ''; opt.requestText = ''; }
      }
      event.target.style.height = 'auto';
      event.target.style.height = Math.min(220, Math.max(66, event.target.scrollHeight + 4)) + 'px';
      return;
    }
    if (event.target.id === 'ai-ghost-edit-how') {
      const wrap = event.target.closest?.('[data-ai-ghost]');
      const c = customer(wrap?.dataset.aiGhost), batch = c && aiCandidates.get(c.id), opt = batch?.options?.[batch.selected];
      if (opt) opt.editHow = event.target.value;
    }
  });
  document.addEventListener('keydown', event => {
    if (event.target.id === 'ai-rewrite-instruction') {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        event.target.form?.requestSubmit?.();
      }
      return;
    }
    if (event.target.id === 'ai-ghost-edit-how') {
      const wrap = event.target.closest?.('[data-ai-ghost]');
      const c = customer(wrap?.dataset.aiGhost);
      if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        event.stopPropagation();
        if (c) aiGhostAiEdit(c);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (c) aiGhostEditDone(c);
      }
      return;
    }
    if (event.target.id === 'ai-ghost-edit-text' && event.key === 'Escape') {
      const wrap = event.target.closest?.('[data-ai-ghost]');
      const c = customer(wrap?.dataset.aiGhost);
      event.preventDefault();
      event.stopPropagation();
      if (c) aiGhostEditDone(c);
      return;
    }
    const card = event.target.closest?.('.ai-ghost-card[data-ai-ghost-opt]');
    if (card && event.target === card && (event.key === 'Enter' || event.key === ' ')) {
      const wrap = card.closest('[data-ai-ghost]');
      const c = customer(wrap?.dataset.aiGhost);
      event.preventDefault();
      if (c) aiGhostSelect(c, Number(card.dataset.aiGhostOpt));
    }
  }, true);

  document.addEventListener('click', event => {
    if (event.target.closest?.('[data-ai-guard]')) {
      aiSetGuard(!aiGuardOn());
      const trayTile = $('#mob-composer-tray [data-ai-guard]');
      if (trayTile) {
        const on = aiGuardOn();
        trayTile.classList.toggle('is-emerald', on);
        const sub = trayTile.querySelector('small');
        if (sub) sub.textContent = on ? '已开启' : '已关闭';
      }
    }
    const langPickBtn = event.target.closest?.('[data-mob-lang-pick]');
    if (langPickBtn) {
      const c = customer(langPickBtn.dataset.customer);
      if (c) {
        aiSetLanguage(c, langPickBtn.dataset.mobLangPick);
        close();
        render();
      }
      return;
    }
    if (event.target.closest?.('[data-ai-shortcut]')) aiShortcutOpen();
    if (event.target.closest?.('[data-ai-rep-name]')) aiRepNameOpen();
    if (event.target.closest?.('[data-ai-translate-now]')) { aiTranslateByShortcut(true); return; }
    if (event.target.closest?.('[data-ai-rewrite]')) aiRewriteTrigger();
    const ghostAct = event.target.closest?.('[data-ai-ghost-act]');
    if (ghostAct) {
      const wrap = ghostAct.closest('[data-ai-ghost]');
      const c = customer(wrap?.dataset.aiGhost);
      if (c) {
        const act = ghostAct.dataset.aiGhostAct;
        if (act === 'cancel') aiClearCandidates(c.id, true);
        else if (act === 'retry') aiGhostRegenerate(c);
        else if (act === 'prompt') aiRewriteOpen(aiCandidates.get(c.id)?.instruction || '');
        else if (act === 'edit') aiGhostEditStart(c);
        else if (act === 'edit-done') aiGhostEditDone(c);
        else if (act === 'ai-edit') aiGhostAiEdit(c);
        else if (act === 'send') aiGhostSend(c);
        else if (act === 'set-acc-default' && c.account) {
          const curPid = aiCandidates.get(c.id)?.personaId || 'none';
          aiSetAccountDefaultPersona(c.account, curPid);
          const pName = curPid === 'none' ? '不使用人设' : (aiEffectivePersonas().list.find(x => x.id === curPid)?.name || curPid);
          toast(`已将「${pName}」设为本号码默认人设。`);
        }
      }
      return;
    }
    const setAccDefBtn = event.target.closest?.('[data-ai-set-acc-default]');
    if (setAccDefBtn) {
      const accId = setAccDefBtn.dataset.aiSetAccDefault;
      const sel = $('#ai-rewrite-persona');
      const val = sel?.value || 'none';
      aiSetAccountDefaultPersona(accId, val);
      const pName = val === 'none' ? '不使用人设' : (aiEffectivePersonas().list.find(x => x.id === val)?.name || val);
      const help = $('#ai-rewrite-persona-help');
      if (help) help.textContent = `当前号码默认：「${pName}」 · 已独立保存，不会被全局同步覆盖；可在「号码管理」分号配置。`;
      toast(`已将「${pName}」设为该 WhatsApp 号码的默认人设。`);
      return;
    }
    if (event.target.closest?.('[data-ai-set-sub-default]')) {
      const sel = $('#ai-rewrite-persona');
      const val = sel?.value || '';
      if (!val || val === 'none') return toast('请先选择一个具体人设作为全站兜底默认。');
      aiSetSubsiteDefaultPersona(val);
      const pName = aiEffectivePersonas().list.find(x => x.id === val)?.name || val;
      toast(`已将「${pName}」设为本子站兜底默认人设。`);
      return;
    }
    const ghostOpt = event.target.closest?.('.ai-ghost-card[data-ai-ghost-opt]');
    if (ghostOpt && !event.target.closest?.('.ai-ghost-editor')) {
      const wrap = ghostOpt.closest('[data-ai-ghost]');
      const c = customer(wrap?.dataset.aiGhost);
      if (c) aiGhostSelect(c, Number(ghostOpt.dataset.aiGhostOpt));
      return;
    }
    const langQuick = event.target.closest?.('[data-ai-lang-quick]');
    if (langQuick) {
      const c = customer(langQuick.dataset.customer);
      if (c) aiSetLanguage(c, langQuick.dataset.aiLangQuick);
    }
    const chip = event.target.closest?.('[data-ai-rewrite-chip]');
    if (chip) {
      const input = $('#ai-rewrite-instruction');
      if (input) {
        input.value = chip.dataset.aiRewriteChip;
        input.focus();
      }
    }
    if (event.target.closest?.('[data-ai-shortcut-default]')) aiShortcutShow(AI_SHORTCUT_DEFAULT);
    if (event.target.id === 'ai-shortcut-key') aiShortcutRecord(true);
    const ask = event.target.closest?.('[data-ai-transcribe]');
    if (ask) aiTranscribe(ask.dataset.aiTranscribe);
    const retryTrans = event.target.closest?.('[data-ai-retranslate]');
    if (retryTrans) aiRetryTranslate(retryTrans.dataset.aiRetranslate);
  });

  document.addEventListener('change', event => {
    const accPersonaSel = event.target.closest?.('[data-ai-acc-persona]');
    if (accPersonaSel) {
      const accId = accPersonaSel.dataset.aiAccPersona;
      const val = accPersonaSel.value;
      aiSetAccountDefaultPersona(accId, val);
      const eff = aiEffectivePersonas();
      const label = !val ? '跟随兜底默认' : val === 'none' ? '不使用人设' : (eff.list.find(x => x.id === val)?.name || val);
      toast(`已保存该号码默认 AI 人设：${label}`);
      return;
    }
    const subPersonaSel = event.target.closest?.('[data-ai-subsite-persona]');
    if (subPersonaSel) {
      const val = subPersonaSel.value;
      aiSetSubsiteDefaultPersona(val);
      const eff = aiEffectivePersonas();
      const defName = eff.list.find(x => x.id === eff.defaultId)?.name || '默认';
      toast(val ? `已将「${defName}」设为本子站兜底默认人设。` : `已恢复跟随团队默认人设（${defName}）。`);
      render();
      return;
    }
    const ghostPersona = event.target.closest?.('[data-ai-ghost-persona]');
    if (!ghostPersona) return;
    const wrap = ghostPersona.closest('[data-ai-ghost]');
    const c = customer(wrap?.dataset.aiGhost);
    const batch = c && aiCandidates.get(c.id);
    if (!c || !batch || batch.sending || batch.editPending) return;
    const nextId = ghostPersona.value || 'none';
    const persona = nextId === 'none' ? null : (aiEffectivePersonas().list.find(item => item.id === nextId) || null);
    c.aiPersona = persona?.id || 'none';
    persist();
    aiGenerateCandidates(c, { text: batch.sourceText, instruction: batch.instruction, persona });
  });

  Object.assign(fidActions, {
    mobPickLanguage: id => {
      const c = customer(id) || selectedCustomer();
      if (!c) return;
      const cur = aiCustomerLanguage(c);
      const explicit = aiExplicitLanguage(c);
      const opts = AI_CUSTOMER_LANGUAGES.map(l => {
        const active = explicit && cur === l;
        return `<button type="button" class="mob-lang-opt${active ? ' active' : ''}" data-mob-lang-pick="${esc(l)}" data-customer="${esc(c.id)}"><span>${esc(l)}</span>${active ? icon('Check') : ''}</button>`;
      }).join('');
      const isNoLang = explicit && !cur;
      modal('选择客户语言', `<div class="modal-body"><div class="mob-lang-list">
        <button type="button" class="mob-lang-opt${!explicit ? ' active' : ''}" data-mob-lang-pick="" data-customer="${esc(c.id)}"><span>英语（默认）</span>${!explicit ? icon('Check') : ''}</button>
        ${opts}
        <button type="button" class="mob-lang-opt${isNoLang ? ' active' : ''}" data-mob-lang-pick="${AI_NO_LANGUAGE}" data-customer="${esc(c.id)}"><span>不翻译（发送原文）</span>${isNoLang ? icon('Check') : ''}</button>
      </div></div>`);
    },
    mobClearTranslation: () => {
      const c = selectedCustomer();
      if (!c) return;
      const d = draft(c);
      if (!d) return;
      d.translated = '';
      d.source = '';
      delete d.rewritten;
      delete d.meaning;
      persist();
      const box = $('#translation-preview');
      if (box) box.innerHTML = '';
      if (typeof aiSyncDraftHint === 'function') aiSyncDraftHint(c);
    },
  });

  // Every time the page is drawn with a conversation on screen, untranslated messages and latest voice notes are queued.
  const aiDraw = render;
  render = function() {
    if (window.WA_SITE?.user?.role === 'agent') {
      if (Array.isArray(ui.tabs) && ui.tabs.includes('ai')) ui.tabs = ui.tabs.filter(tab => tab !== 'ai');
      if (ui.view === 'ai') ui.view = 'inbox';
    }
    aiDraw();
    aiSyncRepNameUI();
    if (ui.view === 'inbox') {
      aiResizeComposer();
      const ghostTa = $('#ai-ghost-edit-text');
      if (ghostTa) ghostTa.style.height = Math.min(220, Math.max(66, ghostTa.scrollHeight + 4)) + 'px';
      const activeC = selectedCustomer(), sendBtn = document.querySelector('[data-action="send"]');
      if (sendBtn) sendBtn.classList.toggle('is-translating', Boolean(activeC && aiDraftPending.has(activeC.id)));
      aiSyncTranslateBtn(activeC);
    } else aiResetVoiceDwell();
    if (aiHalted()) { aiResetVoiceDwell(); return aiStopQueues(); }
    const box = $('#messages'), c = ui.view === 'inbox' && box ? customer(box.dataset.customer) : null;
    if (!c) aiResetVoiceDwell();
    if (c) aiTranslateConversation(c);
    if (c) aiAutoTranscribeConversation(c);
  };

  aiBackfillSkippedOutboundTranslations();
  aiDetectRelay();
  window.WA_AI_REP_INFO = () => {
    const s = aiSettings();
    const list = [];
    const seen = new Set();
    const push = (val) => {
      const clean = aiCleanRepName(val);
      if (!clean) return;
      const k = clean.toLowerCase();
      if (seen.has(k)) return;
      seen.add(k);
      list.push(clean);
    };
    push(s.repName);
    if (s.repNames && typeof s.repNames === 'object') {
      for (const v of Object.values(s.repNames)) push(v);
    }
    return { defaultName: list[0] || '', names: list };
  };

  // ============================================================================
  // The price list (plan 037). A person uploads an Excel or CSV file on the page "价格表"; the file is read in the
  // browser (pricefile.js) and its products replace the list. In a conversation the button "报价" beside the
  // message box finds products; the products ticked there are checked in a confirm window — quantity, unit price,
  // amount and total — and go into the message box together (plans 078, 080). Nothing here sends a message, suggests
  // a product by itself or calls a server; a price is shown as the file gives it, with the sign of the currency
  // chosen for the list when it was uploaded (plans 059, 078).
  // ============================================================================
  const PRICE_MESSAGES = {
    'too-large': '文件超过 5 MB，无法作为价格表。',
    'too-long': '价格表的内容过多，请精简后再上传。',
    'too-many-rows': '价格表的行数过多，请拆分或精简后再上传。',
    'old-excel': '这是旧版 Excel（.xls）文件。请在 Excel 中另存为 .xlsx 或 CSV 后再上传。',
    unreadable: '无法读取这个文件。请上传 Excel（.xlsx）或 CSV 文件。',
    'no-table': '文件里没有找到表格：需要一行表头和至少一行产品。',
    'no-prices': '文件里没有找到价格列：价格一列的内容应为数字。',
  };
  const PRICE_QUOTE_ROWS = 50;
  const PRICE_MATCH_VISIBLE = 3;
  const priceMatchExpanded = new Set();
  const priceView = { query: '', quote: '', pending: null, picked: [], source: 'shared', quoteList: null };
  ui.pageSizes.prices ||= 20;

  // Personal override of this sub-site, and universal team price list published on master (personal overrides shared).
  const priceValidList = list => (list && Array.isArray(list.rows) && Array.isArray(list.columns?.prices) ? list : null);
  function priceList() {
    return priceValidList(data.priceList);
  }
  function sharedPriceList() {
    return priceValidList(window.WA_SITE?.shared?.priceList);
  }
  function effectivePriceList() {
    return priceList() || sharedPriceList() || null;
  }
  function activeQuoteList() {
    const shared = sharedPriceList(), mine = priceList();
    if (priceView.source === 'personal' && mine) return mine;
    if (priceView.source === 'shared' && shared) return shared;
    return mine || shared || null;
  }
  // Snapshot of the list currently displayed in an open quote dialog so background refreshes never shift row indexes.
  function priceQuoteList() {
    return priceValidList(priceView.quoteList) || activeQuoteList();
  }
  // Letters and digits only, in lower case: "PRD-A 01" is found by "prda01".
  const priceFold = value => String(value ?? '').toLowerCase().replace(/[\s\-_./]+/g, '');
  // The products that carry every word of the query in their code, name or specification; those whose code
  // starts with the query come first.
  function priceMatches(query, list = priceList()) {
    if (!list) return [];
    const words = String(query || '').trim().split(/\s+/).map(priceFold).filter(Boolean);
    if (!words.length) return list.rows;
    const whole = words.join('');
    const found = list.rows.filter(entry => {
      const hay = [entry.code, entry.name, entry.spec].map(priceFold).join(' ');
      return words.every(word => hay.includes(word));
    });
    return [...found.filter(entry => priceFold(entry.code).startsWith(whole)), ...found.filter(entry => !priceFold(entry.code).startsWith(whole))];
  }
  // The currency a price column's header names: "Price ($)" gives "$40", "USD" gives "USD 40", none gives "40".
  // A price that carries its own sign in the file ("$40") stays as it is.
  const PRICE_CURRENCY = /US\$|HK\$|[$€£¥₹₽₩₫฿]|\b(?:USD|EUR|GBP|CNY|RMB|HKD|JPY|AUD|CAD|SGD|MXN|BRL|INR|AED|SAR)\b/i;
  const PRICE_CURRENCY_WORDS = [[/美元|美金/, '$'], [/欧元/, '€'], [/英镑/, '£'], [/人民币/, '¥']];
  function priceMoney(label, value) {
    const sign = PRICE_CURRENCY.exec(label || '')?.[0] || PRICE_CURRENCY_WORDS.find(([word]) => word.test(label || ''))?.[1] || '';
    return !sign || /[$€£¥]/.test(value) ? value : /^[A-Za-z]{3}$/.test(sign) ? `${sign.toUpperCase()} ${value}` : sign + value;
  }
  // What a price column is called once the currency is taken out of its header: "100+ ($)" is "100+".
  const priceColumnName = label => String(label || '').replace(PRICE_CURRENCY, '').replace(/[（(]\s*[）)]/g, '').replace(/\s+/g, ' ').trim();
  // The currency of the whole list, chosen in the confirm dialog of an upload (plan 059): one of these codes, or ''
  // for none. The choice starts on the currency the price columns' headers name. A list saved before the choice
  // existed has no currency and shows every price in the currency its own column's header names, as before.
  const PRICE_CURRENCIES = [['USD', '美元'], ['EUR', '欧元'], ['CNY', '人民币'], ['GBP', '英镑'], ['HKD', '港币'], ['JPY', '日元'], ['AUD', '澳元'], ['CAD', '加元'], ['SGD', '新加坡元'], ['MXN', '墨西哥比索'], ['BRL', '巴西雷亚尔'], ['INR', '印度卢比'], ['AED', '阿联酋迪拉姆'], ['SAR', '沙特里亚尔'], ['RUB', '俄罗斯卢布'], ['KRW', '韩元'], ['VND', '越南盾'], ['THB', '泰铢']];
  const PRICE_SIGN_CODES = { 'US$': 'USD', 'HK$': 'HKD', $: 'USD', '€': 'EUR', '£': 'GBP', '¥': 'CNY', '₹': 'INR', '₽': 'RUB', '₩': 'KRW', '₫': 'VND', '฿': 'THB', RMB: 'CNY' };
  // The sign that stands for the list's currency in front of a price (plan 078): "$40", not "USD 40". The other
  // dollars and the yen have signs of their own, so that "$" always means US dollars; a currency without a common
  // sign (AED, SAR) keeps its code: "AED 40".
  const PRICE_SYMBOLS = { USD: '$', EUR: '€', GBP: '£', CNY: '¥', JPY: 'JP¥', HKD: 'HK$', AUD: 'A$', CAD: 'C$', SGD: 'S$', MXN: 'MX$', BRL: 'R$', INR: '₹', RUB: '₽', KRW: '₩', VND: '₫', THB: '฿' };
  // The currency a header names, as a code: "Price ($)" gives USD, "售价（人民币）" gives CNY, "售价" gives ''.
  function priceHeaderCurrency(label) {
    const sign = PRICE_CURRENCY.exec(label || '')?.[0]?.toUpperCase();
    const word = PRICE_CURRENCY_WORDS.find(([pattern]) => pattern.test(label || ''))?.[1];
    return sign ? PRICE_SIGN_CODES[sign] || sign : PRICE_SIGN_CODES[word] || '';
  }
  const priceCurrencyLabel = code => `${code} ${PRICE_CURRENCIES.find(([known]) => known === code)?.[1] || ''}`.trim();
  // A price as the page shows and quotes it: with the sign of the list's currency ("$40"; plan 078), or with none
  // when none was chosen. A price that carries its own sign in the file ("$40") stays as it is.
  function priceShown(list, at, value) {
    if (list.currency === undefined) return priceMoney(list.columns.prices[at], value);
    return list.currency && !/[$€£¥]/.test(value) ? (PRICE_SYMBOLS[list.currency] || list.currency + ' ') + value : value;
  }
  // A price column's head: as the file names it; once a currency was chosen for the list, without the header's own
  // currency and with the chosen one: "Price ($)" with EUR chosen is "Price（EUR）".
  const priceHead = (list, label, i) => (list.currency === undefined ? label || `价格 ${i + 1}` : `${priceColumnName(label) || `价格 ${i + 1}`}${list.currency ? `（${list.currency}）` : ''}`);
  const priceHeads = list => [list.columns.code || '简称', ...(list.columns.name ? [list.columns.name] : []), ...(list.columns.spec ? [list.columns.spec] : []), ...list.columns.prices.map((label, i) => priceHead(list, label, i))];
  const priceCells = (list, entry) => [entry.code, ...(list.columns.name ? [entry.name] : []), ...(list.columns.spec ? [entry.spec] : []), ...list.columns.prices.map((label, i) => entry.prices[i] || '')];
  // The line of a product, e.g. "Product Alpha PRDA01 (100*10 Units): $40", with the list's price or the unit price
  // given in the confirm window (plan 080). With several price columns the line says which one: "... : $10.5 (100+)".
  function priceLine(list, entry, at, value = entry.prices[at]) {
    const label = list.columns.prices[at] || '';
    const column = list.columns.prices.length > 1 ? priceColumnName(label) : '';
    return `${[entry.name, entry.code].filter(Boolean).join(' ')}${entry.spec ? ` (${entry.spec})` : ''}: ${priceShown(list, at, value)}${column ? ` (${column})` : ''}`;
  }
  // Figures of the confirm window (plan 080): a single price of the file as a number ("1,200.50" is 1200.5; ranges
  // like "$10-20" or notes are NaN so the agent enters the confirmed unit price), unit prices keep up to 6 decimals
  // without trailing zeros ($0.004 stays $0.004), line amounts round cleanly and Total sums the displayed line amounts.
  const PRICE_SINGLE = /^[-+]?(?:US\$|HK\$|[$€£¥₹₽₩₫฿]\s?)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?:\s?(?:US\$|HK\$|[$€£¥₹₽₩₫฿]))?$/;
  const priceNumber = value => {
    const m = PRICE_SINGLE.exec(String(value ?? '').trim());
    if (!m) return NaN;
    return Number(m[1].replace(/,/g, '') + (m[2] ? '.' + m[2] : ''));
  };
  const priceUnitFigure = number => (Number.isFinite(number) ? String(Number(number.toFixed(6))) : '');
  const priceFigure = number => (Number.isFinite(number) ? String(Number(number.toFixed(number > 0 && number < 0.01 ? 4 : 2))) : '');
  const priceValid = item => /^\d+$/.test(item.qty) && Number(item.qty) >= 1 && /^\d+(\.\d+)?$/.test(item.price);
  const priceAmount = item => {
    const raw = Number(item.qty) * Number(item.price);
    return Number.isFinite(raw) ? Number(raw.toFixed(raw > 0 && raw < 0.01 ? 4 : 2)) : NaN;
  };
  const priceMixedCurrencies = (list, items) => {
    if (!list || list.currency !== undefined || items.length < 2) return false;
    const seen = new Set(items.map(item => priceHeaderCurrency(list.columns.prices[item.at] || '')));
    return seen.size > 1;
  };
  const priceTotalText = (list, items) => {
    if (!items.length || !items.every(priceValid) || priceMixedCurrencies(list, items)) return '—';
    const sum = items.reduce((acc, item) => acc + Math.round(priceAmount(item) * 10000), 0) / 10000;
    return priceShown(list, items[0].at, priceFigure(sum));
  };

  // ---- page: #prices (价格表) ----
  function priceTableHTML() {
    const list = effectivePriceList();
    const found = priceMatches(priceView.query, list);
    const heads = ['序号', ...(list ? priceHeads(list) : ['简称', '名称', '规格', '价格'])].map(esc);
    const rows = paged(found, 'prices').map((entry, i) => `<tr><td>${rowNumber('prices', i)}</td>${priceCells(list, entry).map(cell => `<td>${esc(cell || '—')}</td>`).join('')}</tr>`).join('');
    return fidTable('price-table', heads, rows, list ? '没有匹配的产品' : '还没有价格表。请在主管主站上传全站通用价格表，或在此上传本子站专属价格表。', true, 'FileText') + fidPager(found.length, 'prices', [20, 50, 100]);
  }
  function renderPriceList() {
    const list = priceList(), shared = sharedPriceList(), active = effectivePriceList();
    const sharedNote = list && shared
      ? `<div class="price-shared-banner is-override"><strong>本子站已使用个人价格表覆盖全站通用表</strong><span>当前聊天自动识别产品价格与「报价」默认按本子站个人表生效（共 ${list.rows.length} 项）；彻底删除个人表后将自动恢复全站通用表（${esc(shared.file || '全站通用价格表')} · ${shared.rows.length} 项）。</span></div>`
      : shared
        ? `<div class="price-shared-banner"><strong>当前使用全站通用价格表</strong><span>${esc(shared.file || '全站通用价格表')} · 共 ${shared.rows.length} 个产品${shared.currency ? `（${esc(priceCurrencyLabel(shared.currency))}）` : ''}。全站所有子站自动生效；如需单独调整本子站报价，可在下方上传个人表进行覆盖。</span></div>`
        : '';
    const about = list
      ? `本子站覆盖表：${list.file || '未命名文件'}，共 ${list.rows.length} 个产品${list.currency === undefined ? '' : list.currency ? `，售价币种 ${priceCurrencyLabel(list.currency)}` : '，售价不显示币种'}，${fidDate(list.at)} 由 ${member(list.by)?.name || list.by || '—'} 上传`
      : shared
        ? `当前生效：全站通用表（${shared.rows.length} 个产品，未设置本子站覆盖）`
        : '尚未上传价格表';
    return `<section class="fid-page"><div class="fid-panel price-panel">
      ${fidHead('价格表', '全站通用价格表由主站统一维护并自动覆盖全站子站；如需为本子站单独调整价格，可上传一份 Excel（.xlsx）或 CSV 文件进行覆盖。')}
      ${sharedNote}
      <div class="fid-actions price-toolbar">
        ${fidButton(shared && !list ? '上传覆盖价格表' : '上传价格表', 'priceUpload', 'File', 'blue')}
        <input type="file" id="price-file" accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden>
        <input type="search" class="fid-input" id="price-search" aria-label="搜索价格表" placeholder="搜索简称 / 名称 / 规格" value="${esc(priceView.query)}" ${active ? '' : 'disabled'}>
        ${list ? fidButton('彻底删除价格表', 'priceClear', 'Trash2') : ''}
        <span class="fid-small-note" id="price-about">${esc(about)}</span>
      </div>
      <p class="price-note">文件要求：一张表，第一行为表头；内容为数字的列会被识别为价格（可以有多列），其余各列从左到右依次为产品简称、名称、规格。上传个人表会覆盖当前子站报价，删除个人表后自动恢复全站通用表。</p>
      <div class="fid-table-card" id="price-table-card">${priceTableHTML()}</div>
    </div></section>`;
  }
  function priceRefreshTable() {
    const card = $('#price-table-card');
    if (!card) return;
    card.innerHTML = priceTableHTML();
    paintIcons(card);
  }
  const priceProblem = code => fidDialog('无法使用这个文件', `<div class="modal-body"><p>${esc(PRICE_MESSAGES[code] || PRICE_MESSAGES.unreadable)}</p></div>`, fidButton('知道了', 'close', '', 'blue'));
  // A file was chosen: read it here in the browser and show what was found before anything is replaced.
  async function priceRead(file) {
    if (!file) return;
    if (file.size > window.WA_PRICE_FILE.LIMITS.bytes) return priceProblem('too-large');
    let list;
    try {
      list = await window.WA_PRICE_FILE.read(new Uint8Array(await file.arrayBuffer()));
    } catch (problem) {
      return priceProblem(problem?.code);
    }
    priceView.pending = { file: String(file.name || '').slice(0, 120), columns: list.columns, rows: list.rows };
    const heads = priceHeads(list).map(esc), first = list.rows.slice(0, 5);
    const names = [['简称', list.columns.code], ['名称', list.columns.name], ['规格', list.columns.spec], ['价格', list.columns.prices.join('、')]].filter(([, label]) => label);
    const start = list.columns.prices.map(priceHeaderCurrency).find(Boolean) || '';
    fidDialog('确认价格表', `<div class="modal-body price-preview">
      <p>文件：<strong>${esc(priceView.pending.file)}</strong></p>
      <p>读取到 <strong>${list.rows.length}</strong> 个产品${list.skipped ? `，另有 ${list.skipped} 行没有价格，已略过` : ''}。各列按表头识别为：${names.map(([name, label]) => `${name} = ${esc(label)}`).join('；')}。</p>
      ${fidFormRow('售价币种', `<select class="fid-select" id="price-currency">${option('', '不显示币种', start)}${PRICE_CURRENCIES.map(([code]) => option(code, priceCurrencyLabel(code), start)).join('')}</select><span class="fid-field-help">报价时每个价格前都带上这个币种的符号，例如「$40」；没有通用符号的币种写代码，例如「AED 40」。${start ? '已按表头选好，可以更改。' : ''}</span>`, 'price-currency')}
      <div class="fid-table-scroll"><table class="fid-table price-table"><thead><tr>${heads.map(head => `<th scope="col">${head}</th>`).join('')}</tr></thead><tbody>${first.map(entry => `<tr>${priceCells(list, entry).map(cell => `<td>${esc(cell || '—')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
      <p class="price-note">${list.rows.length > first.length ? `以上为前 ${first.length} 个产品。` : ''}确认后将${priceList() ? '替换当前价格表' : '作为价格表使用'}。</p>
    </div>`, fidButton('确认使用', 'priceUse', '', 'blue') + fidButton('取 消', 'close'), true);
  }

  // ---- conversation: the button "报价", its dialog, and inline bubble quote match box ----
  // Called by the message box (see build-fidelity.cjs); a function declaration, so it exists from the start.
  function priceQuoteButton() {
    return `<button type="button" class="price-quote-button" data-action="priceQuote" aria-label="报价" title="从价格表选择产品，把价格放入消息框">${icon('ListOrdered')}<span>报价</span></button>`;
  }
  // Sub-site personal price list overrides the universal team price list when uploaded.
  function priceMatchSources() {
    const mine = priceList(), shared = sharedPriceList();
    if (mine) return [{ src: 'personal', list: mine }];
    if (shared) return [{ src: 'shared', list: shared }];
    return [];
  }
  function priceMatchDollar(list, at, value) {
    const shown = priceShown(list, at, value);
    if (!shown) return '';
    return /[$€£¥₹₽₩₫฿]|^[A-Z]{2,3}\s/.test(shown) ? shown : `$${shown}`;
  }
  function priceMatchMessageText(c, m) {
    if (!m || m.revoked) return '';
    const body = typeof openwaCaption === 'function' ? openwaCaption(c, m) : (m.text || '');
    return String(body || m.transcript || '').trim();
  }
  // Renders a compact quote card beside both inbound and outbound bubbles when message text matches catalog items.
  function priceMatchSideHTML(c, m) {
    const matcher = window.WA_PRICE_FILE?.match;
    if (typeof matcher !== 'function') return '';
    const text = priceMatchMessageText(c, m);
    if (!text) return '';
    const sources = priceMatchSources();
    if (!sources.length) return '';
    const found = [], seen = new Set();
    for (const { src, list } of sources) {
      for (const hit of matcher(text, list, { limit: 16 })) {
        const key = priceFold(hit.code || hit.name);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const priceText = priceMatchDollar(list, hit.at, hit.price);
        if (!priceText) continue;
        found.push({ src, hit, priceText });
      }
    }
    if (!found.length) return '';
    const msgKey = String(m.id || m.wa || `${m.side || ''}:${m.at || ''}:${text.slice(0, 24)}`);
    const expanded = priceMatchExpanded.has(msgKey);
    const shown = expanded ? found : found.slice(0, PRICE_MATCH_VISIBLE);
    const rest = found.length - shown.length;
    const rows = shown.map(({ hit, priceText }) => {
      const tip = [hit.name && hit.name !== hit.code ? hit.name : '', hit.spec, priceText].filter(Boolean).join(' · ');
      return `<div class="wa-pm-item" title="${esc(tip || hit.code)}"><strong class="wa-pm-code">${esc(hit.code)}</strong><span class="wa-pm-price">${esc(priceText)}</span></div>`;
    }).join('');
    const toggle = found.length > PRICE_MATCH_VISIBLE
      ? `<button type="button" class="wa-pm-more" data-action="priceMatchExpand" data-id="${esc(msgKey)}">${expanded ? '收起' : `展开其余 ${rest} 项`}</button>`
      : '';
    return `<aside class="wa-price-match-box" aria-label="匹配报价">${rows}${toggle}</aside>`;
  }
  function priceQuoteRows() {
    const list = priceQuoteList();
    if (!list) return `<div class="price-quote-empty"><p>还没有价格表。</p>${fidButton('去上传价格表', 'priceOpenPage', 'File', 'blue')}</div>`;
    const found = priceMatches(priceView.quote, list);
    if (!found.length) return '<div class="price-quote-empty"><p>没有匹配的产品</p></div>';
    const several = list.columns.prices.length > 1;
    const rows = found.slice(0, PRICE_QUOTE_ROWS).map(entry => {
      // A box on the left ticks the product (plan 080); its prices are shown, and chosen in the confirm window.
      const row = list.rows.indexOf(entry), picked = priceView.picked.some(item => item.row === row);
      const prices = entry.prices.map((value, at) => (value ? `<span>${several && priceColumnName(list.columns.prices[at]) ? `<small>${esc(priceColumnName(list.columns.prices[at]))}</small> ` : ''}${esc(priceShown(list, at, value))}</span>` : '')).join('');
      return `<li class="price-quote-row"><label class="price-quote-product"><input type="checkbox" data-price-pick="${row}" ${picked ? 'checked' : ''}><strong>${esc(entry.code)}</strong>${entry.name ? ` <span>${esc(entry.name)}</span>` : ''}${entry.spec ? ` <small>${esc(entry.spec)}</small>` : ''}</label><span class="price-quote-prices">${prices}</span></li>`;
    }).join('');
    const more = found.length - PRICE_QUOTE_ROWS;
    return `<ul class="price-quote-list">${rows}</ul>${more > 0 ? `<p class="price-note">还有 ${more} 个产品未显示，请继续输入以缩小范围。</p>` : ''}`;
  }
  // Says how many products are ticked; 确认 needs at least one.
  function priceQuoteCount() {
    const count = $('#price-quote-count'), button = $('#price-quote-confirm');
    if (count) count.textContent = `已选 ${priceView.picked.length} 项`;
    if (button) button.disabled = !priceView.picked.length;
  }
  // Segmented tabs when both personal override and universal list exist; personal override takes default priority.
  function priceQuoteShow() {
    const shared = sharedPriceList(), mine = priceList(), active = priceQuoteList();
    const isPersonal = priceView.source === 'personal' && Boolean(mine);
    const switcher = shared && mine
      ? `<div class="price-source-tabs" role="tablist" aria-label="价格表来源">
          <button type="button" role="tab" class="price-source-tab${isPersonal ? ' active' : ''}" data-action="priceSource" data-id="personal" aria-selected="${isPersonal}">本子站覆盖表 (${mine.rows.length})</button>
          <button type="button" role="tab" class="price-source-tab${!isPersonal ? ' active' : ''}" data-action="priceSource" data-id="shared" aria-selected="${!isPersonal}">全站通用表 (${shared.rows.length})</button>
        </div>`
      : shared ? `<p class="price-source-tag"><span class="fid-shared-badge">全站通用表</span> ${esc(shared.file || '')}（共 ${shared.rows.length} 个产品）</p>` : '';
    fidDialog('报价', `<div class="modal-body price-quote">
      ${switcher}
      <input type="search" class="fid-input" id="price-quote-search" aria-label="查找产品" placeholder="输入产品简称或名称查找" value="${esc(priceView.quote)}" ${active ? '' : 'disabled'}>
      <p class="price-note">勾选左侧方框选择产品，可以多选；查找其他产品时，已选的保留。点击「确认」后核对数量和单价，再放入消息框，不会自动发送。</p>
      <div id="price-quote-rows">${priceQuoteRows()}</div>
    </div>`, `<span class="fid-small-note" id="price-quote-count">已选 ${priceView.picked.length} 项</span>${fidButton('确认', 'priceConfirm', '', 'blue', `id="price-quote-confirm" ${priceView.picked.length ? '' : 'disabled'}`)}${fidButton('关 闭', 'close')}`, true);
    $('#price-quote-search')?.focus();
  }
  function priceQuoteOpen() {
    if (!selectedCustomer() || !$('#composer-text')) return;
    Object.assign(priceView, { quote: '', picked: [], source: priceList() ? 'personal' : 'shared' });
    priceView.quoteList = activeQuoteList();
    priceQuoteShow();
    const before = window.WA_SITE?.shared?.version ?? -1;
    window.WA_SITE?.refreshShared?.(true)?.then(() => {
      if ((window.WA_SITE?.shared?.version ?? -1) === before) return;
      if (!$('#dialog')?.open || !$('#price-quote-rows') || priceView.picked.length > 0) return;
      if (priceView.source === 'personal' && priceList()) return;
      const keepSource = priceList() ? 'personal' : 'shared';
      Object.assign(priceView, { picked: [], source: keepSource });
      priceView.quoteList = activeQuoteList();
      priceQuoteShow();
    });
  }
  window.addEventListener('wa-shared-updated', () => {
    if ($('#dialog')?.open) return;
    if (ui.view === 'inbox') {
      openwaRefresh();
    } else if (['prices', 'ai', 'tags', 'customers', 'followups', 'tag-stats'].includes(ui.view)) {
      render();
    }
  });
  // The confirm window (plan 080): the ticked products in the order ticked, each with its quantity, its unit price
  // — and, when the list has several price columns, the column — its amount, and the total.
  function priceConfirmOpen() {
    const list = priceQuoteList();
    priceView.picked = priceView.picked.filter(item => list?.rows[item.row]?.prices[item.at]);
    const items = priceView.picked, several = list && list.columns.prices.length > 1, ready = items.length > 0 && items.every(priceValid);
    const rows = items.map((item, i) => {
      const entry = list.rows[item.row];
      const columns = several ? `<select class="fid-select" data-price-tier="${i}" aria-label="价格列">${entry.prices.map((value, at) => (value ? option(String(at), `${priceColumnName(list.columns.prices[at]) || `价格 ${at + 1}`}：${priceShown(list, at, value)}`, String(item.at)) : '')).join('')}</select>` : '';
      return `<tr><td><strong>${esc([entry.name, entry.code].filter(Boolean).join(' '))}</strong>${entry.spec ? ` <small>${esc(entry.spec)}</small>` : ''}${columns}</td>
        <td><input type="number" class="fid-input" min="1" step="1" inputmode="numeric" data-price-qty="${i}" value="${esc(item.qty)}" aria-label="数量"></td>
        <td><input type="number" class="fid-input" min="0" step="any" inputmode="decimal" data-price-unit="${i}" value="${esc(item.price)}" aria-label="单价"></td>
        <td id="price-amount-${i}">${esc(priceValid(item) ? priceShown(list, item.at, priceFigure(priceAmount(item))) : '—')}</td>
        <td>${fidButton('删除', 'priceDrop', '', 'slim', fidActionID(String(i)))}</td></tr>`;
    }).join('');
    const total = priceTotalText(list, items);
    fidDialog('确认报价', `<div class="modal-body price-quote">${items.length
      ? `<div class="fid-table-scroll"><table class="fid-table price-confirm-table"><colgroup><col><col><col><col><col></colgroup><thead><tr><th scope="col">产品</th><th scope="col">数量</th><th scope="col">单价</th><th scope="col">金额</th><th scope="col"><span class="sr-only">删除</span></th></tr></thead><tbody>${rows}</tbody><tfoot><tr><th scope="row" colspan="3">合计</th><td id="price-confirm-total">${esc(total)}</td><td></td></tr></tfoot></table></div>
      <p class="price-note">数量与单价可以修改，金额与合计随之计算。放入消息框后不会自动发送。</p>`
      : '<div class="price-quote-empty"><p>没有选中的产品</p></div>'}</div>`, `${fidButton('返回列表', 'priceBack')}${fidButton('放入消息框', 'priceInsert', '', 'blue', `id="price-confirm-insert" ${ready ? '' : 'disabled'}`)}${fidButton('取 消', 'close')}`, true);
  }
  // The amounts, the total and 放入消息框 follow what is typed in the confirm window.
  function priceConfirmTotals() {
    const list = priceQuoteList(), items = priceView.picked, ready = items.length > 0 && items.every(priceValid);
    items.forEach((item, i) => { const cell = $(`#price-amount-${i}`); if (cell) cell.textContent = priceValid(item) ? priceShown(list, item.at, priceFigure(priceAmount(item))) : '—'; });
    const total = $('#price-confirm-total');
    if (total) total.textContent = priceTotalText(list, items);
    const button = $('#price-confirm-insert');
    if (button) button.disabled = !ready;
  }

  Object.assign(fidActions, {
    priceUpload: () => $('#price-file')?.click(),
    priceUse: () => {
      const pending = priceView.pending;
      if (!pending) return;
      const chosen = $('#price-currency')?.value || '', currency = PRICE_CURRENCIES.some(([code]) => code === chosen) ? chosen : '';
      data.priceList = { file: pending.file, at: new Date().toISOString(), by: ui.persona, currency, columns: pending.columns, rows: pending.rows };
      Object.assign(priceView, { pending: null, query: '' });
      ui.pages.prices = 0;
      persist();
      close();
      render();
      toast(`价格表已更新，共 ${pending.rows.length} 个产品${currency ? `，售价币种 ${currency}` : ''}。`);
    },
    priceClear: () => { if (priceList()) fidConfirm('彻底删除价格表', '价格表会从系统中彻底删除：页面上、服务器保存的数据和保存记录里都不再留下它，无法恢复。删除后，聊天界面的「报价」将没有可选的产品；已经放进消息或草稿里的报价不受影响。确认彻底删除？', 'priceClearDo'); },
    // The server takes the list out with every trace of it (WA_SITE.purge); only then is it gone from the page.
    priceClearDo: async () => {
      close();
      if (!(await window.WA_SITE.purge('priceList'))) return toast('价格表没有删除：暂时无法连接服务器，请稍后重试。');
      Object.assign(priceView, { pending: null, query: '' });
      render();
      toast('价格表已彻底删除，没有留下记录。');
    },
    priceQuote: priceQuoteOpen,
    priceSource: src => {
      if (src !== 'shared' && src !== 'personal') return;
      if (priceView.source === src) return;
      priceView.source = src;
      priceView.picked = [];
      priceView.quoteList = activeQuoteList();
      priceQuoteShow();
    },
    priceOpenPage: () => { close(); navigate('prices'); },
    priceConfirm: () => { if (priceView.picked.length) priceConfirmOpen(); },
    priceBack: priceQuoteShow,
    priceDrop: id => {
      priceView.picked.splice(Number(id), 1);
      priceConfirmOpen();
    },
    // Puts one line per product — "Product Alpha PRDA01: $40 x 10 = $400" — and the total at the end of the message
    // box, in the order the products were ticked (plan 080). The message is not sent.
    priceInsert: () => {
      const list = priceQuoteList(), box = $('#composer-text'), items = priceView.picked;
      if (!list || !box || !items.length || !items.every(item => priceValid(item) && list.rows[item.row]?.prices[item.at])) return;
      const lines = items.map(item => `${priceLine(list, list.rows[item.row], item.at, priceUnitFigure(Number(item.price)))} x ${Number(item.qty)} = ${priceShown(list, item.at, priceFigure(priceAmount(item)))}`);
      const total = priceTotalText(list, items);
      if (total !== '—') lines.push(`Total: ${total}`);
      close();
      priceView.picked = [];
      priceView.quoteList = null;
      const before = box.value.replace(/\s+$/, '');
      box.value = (before ? before + '\n' : '') + lines.join('\n');
      box.dispatchEvent(new Event('input', { bubbles: true }));
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
    },
    priceMatchExpand: id => {
      if (!id) return;
      if (priceMatchExpanded.has(id)) priceMatchExpanded.delete(id);
      else priceMatchExpanded.add(id);
      if (typeof openwaRefresh === 'function') openwaRefresh();
      else render();
    },
  });

  document.addEventListener('change', event => {
    if (event.target.id !== 'price-file') return;
    const file = event.target.files?.[0];
    event.target.value = '';
    priceRead(file);
  });
  document.addEventListener('input', event => {
    const input = event.target;
    if (input.id === 'price-search') {
      priceView.query = input.value;
      ui.pages.prices = 0;
      priceRefreshTable();
    } else if (input.id === 'price-quote-search') {
      priceView.quote = input.value;
      const rows = $('#price-quote-rows');
      rows.innerHTML = priceQuoteRows();
      paintIcons(rows);
    } else if (input.dataset.priceQty !== undefined || input.dataset.priceUnit !== undefined) {
      const item = priceView.picked[Number(input.dataset.priceQty ?? input.dataset.priceUnit)];
      if (!item) return;
      item[input.dataset.priceQty !== undefined ? 'qty' : 'price'] = input.value.trim();
      priceConfirmTotals();
    }
  });
  // A product ticked or unticked in the list (it starts with quantity 1 and the price of its first price column), or
  // another price column chosen for a product in the confirm window (its unit price becomes that column's).
  document.addEventListener('change', event => {
    const input = event.target, list = priceQuoteList();
    if (input.dataset?.pricePick !== undefined) {
      const row = Number(input.dataset.pricePick), entry = list?.rows[row], at = entry ? entry.prices.findIndex(Boolean) : -1;
      priceView.picked = priceView.picked.filter(item => item.row !== row);
      if (input.checked && at >= 0) priceView.picked.push({ row, at, qty: '1', price: priceUnitFigure(priceNumber(entry.prices[at])) });
      priceQuoteCount();
    } else if (input.dataset?.priceTier !== undefined) {
      const item = priceView.picked[Number(input.dataset.priceTier)], at = Number(input.value), value = item && list?.rows[item.row]?.prices[at];
      if (!value) return;
      Object.assign(item, { at, price: priceUnitFigure(priceNumber(value)) });
      priceConfirmOpen();
    }
  });

  // Signing in happens before the app starts (fidelity-boot.js). The app shows itself and offers signing out,
  // which saves what is pending, ends the session on the server and returns to the sign-in screen.
  // The earlier layers ask this before they follow the address bar; the app only runs while someone is signed in.
  const subsiteSignedOut = false;
  function renderSignInState() {
    // A stopped page (the data changed elsewhere, the session ended, another page took over) keeps its notice:
    // drawing the app again would hide it, and nothing done there could be saved (plan 072).
    if (window.WA_SITE.halted()) return false;
    $('#app-shell').hidden = false;
    $('#subsite-login').hidden = true;
    $('.skip-link').hidden = false;
    return true;
  }

  Object.assign(fidActions, {
    subsiteLogout:()=>window.WA_SITE.signOut(),
  });

  render();
};
