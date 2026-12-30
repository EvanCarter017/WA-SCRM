// The supervisor workspace: what a supervisor or an administrator sees after signing in. fidelity-boot.js calls
// window.WA_MASTER(user) instead of starting the agent app.
// Of a sub-site it ONLY reads (/site/<id>/api/…, GET only — never writes to any employee sub-site).
// Mutations go exclusively to master endpoints: accounts (/api/auth/users/*), signing out (/api/auth/logout),
// team public assets (/api/site/shared), and shared materials (/api/site/materials/*).
(() => {
  'use strict';
  const $ = selector => document.querySelector(selector);
  const esc = text => String(text ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
  const icon = name => `<span class="icon" data-icon="${name}" aria-hidden="true"></span>`;
  const get = path => fetch(path).then(async response => ({ status: response.status, body: await response.json().catch(() => ({})) }), () => ({ status: 0, body: {} }));
  const post = (path, body) => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async response => ({ status: response.status, body: await response.json().catch(() => ({})) }), () => ({ status: 0, body: {} }));
  const sharedWrite = (method, body) => fetch('/api/site/shared', { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async response => ({ status: response.status, body: await response.json().catch(() => ({})) }), () => ({ status: 0, body: {} }));
  const matWrite = (method, subPath, { json, binary } = {}) => fetch('/api/site/materials' + subPath, {
    method,
    headers: binary ? { 'Content-Type': 'application/octet-stream' } : { 'Content-Type': 'application/json' },
    body: binary ? new Blob([JSON.stringify(binary.meta) + '\n', ...(binary.thumb && binary.thumb.size > 0 ? [binary.thumb] : []), binary.file]) : JSON.stringify(json),
  }).then(async response => ({ status: response.status, body: await response.json().catch(() => ({})) }), () => ({ status: 0, body: {} }));
  const scrWrite = (method, subPath, json) => fetch('/api/site/scripts' + subPath, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(json),
  }).then(async response => ({ status: response.status, body: await response.json().catch(() => ({})) }), () => ({ status: 0, body: {} }));
  // The address of a sub-site's own server for read-only GET API calls.
  const at = (site, path) => '/site/' + encodeURIComponent(site) + path;
  const rows = value => (Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : []);
  const guarded = (make, instead) => { try { return make(); } catch { return instead; } };
  const tone = c => String(c?.color || '').replace(/[^a-z]/g, '') || 'jade';
  const MASTER_DEF_USER_SVG = '<svg class="wa-av-svg" viewBox="0 0 48 48" fill="none" aria-hidden="true" focusable="false"><rect width="48" height="48" rx="24" fill="#eef2f7"/><circle cx="24" cy="18.2" r="7.1" fill="#94a3b8"/><path d="M8.8 44.8C10.5 36.4 16.5 30.8 24 30.8s13.5 5.6 15.2 14V48H8.8v-3.2Z" fill="#94a3b8" opacity=".92"/><circle cx="24" cy="24" r="23.4" stroke="rgba(148,163,184,.28)" stroke-width="1.2"/></svg>';
  const masterAvatarHtml = isGroup => {
    const svg = typeof window.WA_DEFAULT_AVATAR_SVG === 'function'
      ? window.WA_DEFAULT_AVATAR_SVG(Boolean(isGroup))
      : (isGroup ? icon('UsersRound') : MASTER_DEF_USER_SVG);
    return `<span class="avatar wa-is-default"><span class="${isGroup ? 'wa-group-avatar-glyph' : 'wa-default-avatar-glyph'}" aria-hidden="true">${svg}</span></span>`;
  };
  const nextPubId = prefix => 'pub_' + prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const lastRealMsg = list => {
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m && m.type !== 'handoff' && m.side !== 'sys') return m;
    }
    return null;
  };
  function masterCopyText(text) {
    const str = String(text ?? '');
    if (!str) return false;
    const host = $('#dialog')?.open ? $('#dialog') : document.body;
    const ta = document.createElement('textarea');
    ta.value = str;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;';
    host.append(ta);
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, str.length);
    let ok = false;
    try { ok = Boolean(document.execCommand('copy')); } catch {}
    ta.remove();
    if (!ok && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(str).catch(() => {});
      return true;
    }
    return ok;
  }

  // Unified task-date & overdue rules (bound to window.WA_TZ; identical to task-dates.cjs / sub-site app / server overview).
  const PURE_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
  const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
  const taskStartMs = due => {
    if (!due) return NaN;
    const m = PURE_DATE.exec(String(due).trim());
    if (m) return window.WA_TZ ? window.WA_TZ.wallToUtc(Number(m[1]), Number(m[2]), Number(m[3]), 0, 0, 0, 0) : new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0).getTime();
    return new Date(due).getTime();
  };
  const taskOverdueMs = due => {
    if (!due) return NaN;
    const m = PURE_DATE.exec(String(due).trim());
    if (m) return window.WA_TZ ? window.WA_TZ.wallToUtc(Number(m[1]), Number(m[2]), Number(m[3]), 23, 59, 59, 999) : new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999).getTime();
    return new Date(due).getTime();
  };
  const taskIsOverdue = (due, now = Date.now()) => { const ms = taskOverdueMs(due); return Number.isFinite(ms) && now > ms; };
  const taskIsToday = (due, now = Date.now()) => {
    const start = taskStartMs(due);
    if (!Number.isFinite(start)) return false;
    return dayOf(start) === dayOf(now);
  };
  const taskIsDue = (due, now = Date.now()) => taskIsOverdue(due, now) || taskIsToday(due, now);
  const taskShortDue = due => {
    const start = taskStartMs(due);
    if (!Number.isFinite(start)) return '未设置';
    if (taskIsToday(due)) return PURE_DATE.test(String(due).trim()) ? '今天' : `今天 ${clock(start)}`;
    const p = window.WA_TZ ? window.WA_TZ.parts(start) : (() => { const d = new Date(start); return { month: d.getMonth() + 1, day: d.getDate(), weekday: d.getDay() }; })();
    return `${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}（周${WEEKDAYS[p.weekday]}）`;
  };
  const awaitingSuppressed = (task, lastInboundAt, now = Date.now()) => {
    if (!task || task.done) return false;
    const startMs = taskStartMs(task.due);
    if (!Number.isFinite(startMs) || startMs <= now) return false;
    const scheduledAt = Number(task.scheduledAt) || 0, inboundAt = Number(lastInboundAt) || 0;
    if (inboundAt > 0 && scheduledAt < inboundAt) return false;
    return scheduledAt > 0 || inboundAt === 0;
  };
  const formatWait = mins => {
    const m = Math.max(0, Math.floor(Number(mins) || 0));
    if (m < 60) return `${m} 分钟`;
    const h = Math.floor(m / 60), rem = m % 60;
    if (h < 24) return rem ? `${h}h ${rem}m` : `${h} 小时`;
    const d = Math.floor(h / 24);
    return `${d} 天+`;
  };

  const state = {
    user: null,
    tab: 'overview', // 'overview' | 'directory' | 'shared' | 'materials' | 'admin'
    navCollapsed: false,
    navMobileOpen: false,
    sites: [],
    users: [],
    overviewSort: 'default', // 'default' | 'wait' | 'overdue' | 'out' | 'customers'
    overviewQuery: '',
    directory: {
      loaded: false,
      loading: false,
      failed: false,
      customers: [],
      collisions: [],
      totalCustomers: 0,
      rawEntriesCount: 0,
      excludedCount: 0,
      collisionPhones: 0,
      mutualCollisionPhones: 0,
      outreachCollisionPhones: 0,
      radarMode: 'all', // 'all' | 'mutual' | 'outreach'
      radarView: 'table', // 'table' | 'cards'
      radarAgent: 'all',
      radarPair: '', // 'siteA|siteB'
      radarTier: 'all', // 'all' | 'SA' | 'S' | 'A' | 'B' | 'C' | 'D'
      radarMinAgents: 0, // 0 | 2 | 3
      radarSort: 'mutual', // 'mutual' | 'recent' | 'agents' | 'tier' | 'heat'
      radarQuery: '',
      radarPage: 0,
      radarPageSize: 10,
      radarShowAll: false,
      filter: 'all', // 'all' | 'collision' | 'mutual' | 'wait30m' | 'wait4h' | 'overdue' | 'converted' | 'abandoned' | 'migrated'
      site: 'all',
      tier: 'all',
      query: '',
      page: 0,
      pageSize: 25,
      radarExpanded: true,
    },
    shared: { version: 0, priceList: null, quickReplies: [], tagGroups: [], personas: [], defaultPersona: '' },
    waSlots: { loaded: false, provisioned: false, defaultMaxSlots: 2, sites: [], room: null },
    materials: { loaded: false, zones: [], groups: [], items: [], zone: 'public', type: 'all', group: '', query: '' },
    scripts: { loaded: false, zones: [], groups: [], items: [], zone: 'public', group: '', query: '', onlyPinned: false },
    pendingPrice: null,
    idleExpanded: false,
    provisioned: false,
    loading: true,
    failed: false,
    sharedBusy: false,
    open: null, // { site, name, direct, returnTab, data, customer, archive, filter, query, msgQuery, dossierOpen, dossierTab, chat, failed }
    hideTranslations: false,
    atEnd: true,
    endTop: -1,
    loadSeq: 0,
    dirSeq: 0,
    openSeq: 0,
    lastAlertCount: -1,
  };

  function paintIcons(root) {
    for (const el of root.querySelectorAll('[data-icon]:empty')) {
      const nodes = window.WA_ICONS?.[el.dataset.icon];
      if (!nodes) continue;
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      for (const [name, value] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(name, value);
      for (const [tag, attributes] of nodes) {
        const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
        for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
        svg.append(node);
      }
      el.replaceChildren(svg);
    }
  }

  // ---- days and times (bound to window.WA_TZ) ----
  const dayOf = atMs => (window.WA_TZ ? window.WA_TZ.day(atMs) : new Date(atMs).toLocaleDateString('sv-SE'));
  const prevDayOf = atMs => (window.WA_TZ ? window.WA_TZ.prevDay(atMs) : dayOf(atMs - 86400000));
  const clock = atMs => (window.WA_TZ ? window.WA_TZ.clock(atMs) : new Date(atMs).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }));
  const dayWord = atMs => (window.WA_TZ ? window.WA_TZ.dayWord(atMs) : (dayOf(atMs) === dayOf(Date.now()) ? '今天' : dayOf(atMs) === prevDayOf(Date.now()) ? '昨天' : dayOf(atMs)));
  const time = value => (Number.isFinite(value) ? value : 0);
  const fullDate = value => (window.WA_TZ ? window.WA_TZ.dateTime(value) : (!value || Number.isNaN(new Date(value).getTime()) ? '—' : new Date(value).toLocaleString('sv-SE').slice(0, 16)));
  const lastLabel = c => (!time(c.lastAt) ? c.last || '' : dayOf(c.lastAt) === dayOf(Date.now()) ? clock(c.lastAt) : dayOf(c.lastAt) === prevDayOf(Date.now()) ? '昨天' : dayOf(c.lastAt).slice(5));
  const messageDay = m => (time(m.at) ? dayWord(m.at) : String(m.time || '').startsWith('昨天') ? '昨天' : '今天');
  const messageTime = m => (time(m.at) ? clock(m.at) : String(m.time || '').replace('昨天 ', ''));
  const ordered = list => list.map((c, i) => [c, i]).sort((x, y) => time(y[0].lastAt) - time(x[0].lastAt) || x[1] - y[1]).map(x => x[0]);

  // ---- overview & live status ----
  const WA_BADGE = {
    online: ['在线', 'on'],
    reconnect: ['掉线需重连', 'danger'],
    scan: ['扫码未完成', 'warn'],
    unlinked: ['未绑号', 'muted'],
  };
  const WORKSPACE = { starting: '正在准备，大约需要一分钟…', ready: '已就绪', stopping: '正在停止…', removing: '正在删除…', stopped: '已停止', failed: '启动失败，可先「停用封存」再「启用」重试', missing: '尚未创建' };
  const workspaceText = value => '工作区：' + (WORKSPACE[value] || '状态未知');
  const shown = entry => {
    const active = entry.employees.filter(employee => !employee.disabled);
    return active.length ? active : entry.employees;
  };
  const names = entry => shown(entry).map(employee => employee.name + (employee.disabled ? '（已停用）' : '')).join('、');

  function effectiveWaStatus(entry) {
    if (entry.link?.configured && entry.link.reachable) {
      const states = rows(entry.link.accounts).map(a => a.state);
      if (states.includes('online')) return 'online';
      if (states.some(s => s === 'scan' || s === 'starting' || s === 'verifying')) return 'scan';
      if (states.length) return 'reconnect';
      return 'unlinked';
    }
    return entry.waStatus || 'unlinked';
  }
  const isIdleSite = entry => !entry.disabled && entry.totalCustomers === 0 && effectiveWaStatus(entry) === 'unlinked' && (!entry.workspaceState || entry.workspaceState === 'ready');
  const isAlertSite = entry => !entry.disabled && entry.workspaceState !== 'stopped' && (effectiveWaStatus(entry) === 'reconnect' || effectiveWaStatus(entry) === 'scan');

  async function loadDirectory(quiet = false) {
    const seq = ++state.dirSeq;
    if (!quiet) {
      state.directory.loading = true;
      if (!state.open && state.tab === 'directory') render();
    }
    const tzOff = window.WA_TZ ? window.WA_TZ.offset() : new Date().getTimezoneOffset();
    const res = await get('/api/auth/sites/customers' + '?tzOffset=' + tzOff);
    if (seq !== state.dirSeq) return;
    state.directory.loading = false;
    state.directory.failed = res.status !== 200;
    if (res.status === 200 && res.body && typeof res.body === 'object') {
      Object.assign(state.directory, {
        loaded: true,
        customers: rows(res.body.customers),
        collisions: rows(res.body.collisions),
        totalCustomers: Number(res.body.totalCustomers) || 0,
        rawEntriesCount: Number(res.body.rawEntriesCount) || 0,
        excludedCount: Number(res.body.excludedCount) || 0,
        collisionPhones: Number(res.body.collisionPhones) || 0,
        mutualCollisionPhones: Number(res.body.mutualCollisionPhones) || 0,
        outreachCollisionPhones: Number(res.body.outreachCollisionPhones) || 0,
      });
    }
    if (!state.open && (state.tab === 'directory' || state.tab === 'overview' || state.tab === 'inspect')) render();
  }

  async function load(quiet = false) {
    const seq = ++state.loadSeq;
    if (!quiet) {
      state.loading = true;
      render();
    }
    const tzOff = window.WA_TZ ? window.WA_TZ.offset() : new Date().getTimezoneOffset();
    const [list, accounts, sharedRes, matRes, scrRes, waSlotsRes, catRes] = await Promise.all([
      get('/api/auth/sites/overview' + '?tzOffset=' + tzOff),
      get('/api/auth/users'),
      get('/api/site/shared'),
      get('/api/site/materials'),
      get('/api/site/scripts'),
      get('/api/auth/wa-slots'),
      get('/api/crm/catalog/snapshot'),
    ]);
    if (seq !== state.loadSeq) return;
    if (catRes.status === 200 && catRes.body && typeof catRes.body === 'object') {
      state.catalog = catRes.body;
    }
    if (waSlotsRes.status === 200 && waSlotsRes.body && typeof waSlotsRes.body === 'object') {
      state.waSlots = {
        loaded: true,
        provisioned: Boolean(waSlotsRes.body.provisioned),
        defaultMaxSlots: Number(waSlotsRes.body.defaultMaxSlots || 2),
        sites: rows(waSlotsRes.body.sites),
        room: waSlotsRes.body.room || null,
      };
    }
    state.failed = list.status !== 200;
    state.users = accounts.status === 200 ? rows(accounts.body.users) : [];
    state.availableSites = accounts.status === 200 && Array.isArray(accounts.body.availableSites) ? accounts.body.availableSites : [];
    state.siteLinks = accounts.status === 200 && Array.isArray(accounts.body.siteLinks) ? accounts.body.siteLinks : [];
    state.provisioned = !state.failed && list.body.provisioned === true;
    if (sharedRes.status === 200 && sharedRes.body && typeof sharedRes.body === 'object') {
      state.shared = {
        version: sharedRes.body.version || 0,
        priceList: sharedRes.body.priceList || null,
        quickReplies: rows(sharedRes.body.quickReplies),
        tagGroups: rows(sharedRes.body.tagGroups),
        personas: rows(sharedRes.body.personas),
        defaultPersona: typeof sharedRes.body.defaultPersona === 'string' ? sharedRes.body.defaultPersona : '',
      };
    }
    if (matRes.status === 200 && matRes.body && typeof matRes.body === 'object') {
      Object.assign(state.materials, {
        loaded: true,
        zones: rows(matRes.body.zones),
        groups: rows(matRes.body.groups),
        items: rows(matRes.body.items),
      });
    }
    if (scrRes.status === 200 && scrRes.body && typeof scrRes.body === 'object') {
      Object.assign(state.scripts, {
        loaded: true,
        zones: rows(scrRes.body.zones),
        groups: rows(scrRes.body.groups),
        items: rows(scrRes.body.items),
      });
    }
    const baseSites = state.failed ? [] : rows(list.body.sites);
    state.sites = baseSites.map(entry => ({ ...entry, site: entry.siteId, state: entry.workspaceState, link: null }));
    if (state.open) {
      const matched = state.sites.find(e => e.siteId === state.open.site);
      if (matched) state.open.name = names(matched);
    }
    state.loading = false;
    if (!quiet || !state.open) render();
    const line = $('#master-workspace'), made = line && state.sites.find(entry => entry.siteId === line.dataset.id);
    if (made?.workspaceState) line.textContent = workspaceText(made.workspaceState);
    watch();
    // Load cross-team directory & collision radar asynchronously so overview paints immediately (skip if already loading/loaded).
    if (!state.directory.loading) loadDirectory(state.tab !== 'directory');
    // Hydrate live OpenWA status asynchronously per ready sub-site so one slow sub-site never blocks first paint.
    const liveTargets = state.sites.filter(entry => (!entry.workspaceState || entry.workspaceState === 'ready') && !entry.disabled);
    if (!liveTargets.length) return;
    await Promise.all(liveTargets.map(async entry => {
      const link = await get(at(entry.siteId, '/api/wa/status'));
      if (seq !== state.loadSeq) return;
      entry.link = link.status === 200 ? link.body : null;
    }));
    if (seq !== state.loadSeq) return;
    if (!state.open && (state.tab === 'overview' || state.tab === 'inspect' || state.tab === 'admin')) render();
  }
  function watch() {
    clearTimeout(watch.timer);
    if (!state.open && state.sites.some(entry => ['starting', 'stopping', 'removing'].includes(entry.workspaceState))) watch.timer = setTimeout(() => load(true), 4000);
  }

  // ---- executive KPI cards & alert strip ----
  function overviewSummary() {
    let activeSites = 0, onlineSites = 0, alertSites = 0, stoppedSites = 0;
    let totalCustomers = 0, todayNew = 0, converted = 0, awaiting = 0, over30m = 0, over4h = 0;
    let todayDue = 0, overdue = 0, todayOut = 0, todayIn = 0, todayWeb = 0;
    for (const e of state.sites) {
      totalCustomers += Number(e.totalCustomers) || 0;
      todayNew += Number(e.todayNewCustomers) || 0;
      converted += Number(e.convertedCount) || 0;
      if (e.workspaceState === 'stopped' || e.disabled) { stoppedSites += 1; continue; }
      activeSites += 1;
      const st = effectiveWaStatus(e);
      if (st === 'online') onlineSites += 1;
      if (isAlertSite(e)) alertSites += 1;
      awaiting += Number(e.awaitingReplyCount) || 0;
      over30m += Number(e.awaitingOver30mCount) || 0;
      over4h += Number(e.awaitingOver4hCount) || 0;
      todayDue += Number(e.todayDueTasks) || 0;
      overdue += Number(e.overdueTasks) || 0;
      todayOut += Number(e.todayOutMessages) || 0;
      todayIn += Number(e.todayInMessages) || 0;
      todayWeb += Number(e.todayWebSentCount) || 0;
    }
    const webPct = todayOut > 0 ? Math.min(100, Math.round((todayWeb / todayOut) * 100)) : 0;
    const collisions = state.directory.collisionPhones || 0;
    return { activeSites, onlineSites, alertSites, stoppedSites, totalCustomers, todayNew, converted, awaiting, over30m, over4h, todayDue, overdue, todayOut, todayIn, todayWeb, webPct, collisions };
  }

  function alertStripHTML(sum) {
    if (state.loading || state.failed) return '';
    const chips = [];
    const badSites = state.sites.filter(isAlertSite);
    if (badSites.length) {
      const first = badSites[0];
      chips.push(`<button type="button" class="ms-alert-chip is-danger" data-master="open" data-id="${esc(first.siteId)}">${icon('WifiOff')}<span><strong>${badSites.length} 个号码异常</strong>（${esc(badSites.slice(0, 2).map(names).join('、'))}${badSites.length > 2 ? ' 等' : ''}）</span>${icon('ChevronRight')}</button>`);
    }
    if (sum.over4h > 0) {
      chips.push(`<button type="button" class="ms-alert-chip is-danger" data-master="dirJump" data-id="wait4h">${icon('ClockAlert')}<span><strong>${sum.over4h} 位客户</strong> 等待回复超 4 小时</span>${icon('ChevronRight')}</button>`);
    } else if (sum.over30m > 0) {
      chips.push(`<button type="button" class="ms-alert-chip is-warn" data-master="dirJump" data-id="wait30m">${icon('Clock3')}<span><strong>${sum.over30m} 位客户</strong> 等待回复超 30 分钟</span>${icon('ChevronRight')}</button>`);
    }
    if (sum.overdue > 0) {
      chips.push(`<button type="button" class="ms-alert-chip is-warn" data-master="dirJump" data-id="overdue">${icon('CalendarClock')}<span><strong>${sum.overdue} 条待办</strong> 已逾期未闭环</span>${icon('ChevronRight')}</button>`);
    }
    if (sum.collisions > 0) {
      chips.push(`<button type="button" class="ms-alert-chip is-info" data-master="dirJump" data-id="collision">${icon('UsersRound')}<span>撞单雷达：发现 <strong>${sum.collisions} 组</strong> 跨员工同号跟进</span>${icon('ChevronRight')}</button>`);
    }
    if (!chips.length) return '';
    return `<section class="ms-alert-strip" aria-label="今日异常与风险告警"><div class="ms-alert-label">${icon('TriangleAlert')}<span>重点关注</span></div><div class="ms-alert-chips">${chips.join('')}</div></section>`;
  }

  function kpiCardsHTML(sum) {
    if (state.loading || state.failed) return '';
    const waTone = sum.alertSites > 0 ? 'is-danger' : sum.onlineSites > 0 ? 'is-ok' : 'is-muted';
    const waitTone = sum.over4h > 0 ? 'is-danger' : sum.over30m > 0 ? 'is-warn' : 'is-ok';
    const taskTone = sum.overdue > 0 ? 'is-danger' : sum.todayDue > 0 ? 'is-warn' : 'is-ok';
    return `<section class="ms-kpi-grid" aria-label="团队核心指标">
      <div class="ms-kpi-card ${waTone}">
        <div class="ms-kpi-head"><span>WhatsApp 号码健康</span>${icon('Smartphone')}</div>
        <div class="ms-kpi-val"><strong>${sum.onlineSites}</strong><small>/ ${sum.activeSites} 在线</small></div>
        <div class="ms-kpi-sub">${sum.alertSites ? `<span class="is-danger">异常 ${sum.alertSites} 个</span>` : '全部活跃号码正常'}${sum.stoppedSites ? ` · 封存 ${sum.stoppedSites}` : ''}</div>
      </div>
      <button type="button" class="ms-kpi-card is-click" data-master="dirJump" data-id="all">
        <div class="ms-kpi-head"><span>全团客户资产</span>${icon('UsersRound')}</div>
        <div class="ms-kpi-val"><strong>${sum.totalCustomers}</strong><small>位</small></div>
        <div class="ms-kpi-sub">今日新增 +${sum.todayNew} · 已成交 ${sum.converted}</div>
      </button>
      <button type="button" class="ms-kpi-card is-click ${waitTone}" data-master="dirJump" data-id="${sum.over4h ? 'wait4h' : sum.over30m ? 'wait30m' : 'all'}">
        <div class="ms-kpi-head"><span>待回复 &amp; 超时 SLA</span>${icon('ClockAlert')}</div>
        <div class="ms-kpi-val"><strong>${sum.awaiting}</strong><small>位待回</small></div>
        <div class="ms-kpi-sub">&gt;30m: <b>${sum.over30m}</b> · &gt;4h: <b class="${sum.over4h ? 'is-danger' : ''}">${sum.over4h}</b></div>
      </button>
      <button type="button" class="ms-kpi-card is-click ${taskTone}" data-master="dirJump" data-id="overdue">
        <div class="ms-kpi-head"><span>今日 / 逾期待办</span>${icon('CalendarCheck')}</div>
        <div class="ms-kpi-val"><strong>${sum.todayDue + sum.overdue}</strong><small>条</small></div>
        <div class="ms-kpi-sub">逾期 <b class="${sum.overdue ? 'is-danger' : ''}">${sum.overdue}</b> · 今日到期 ${sum.todayDue}</div>
      </button>
      <div class="ms-kpi-card">
        <div class="ms-kpi-head"><span>今日出站 &amp; 网页占比</span>${icon('Send')}</div>
        <div class="ms-kpi-val"><strong>${sum.todayOut}</strong><small>条出站</small></div>
        <div class="ms-kpi-sub">入站 ${sum.todayIn} · 网页发出 ${sum.todayWeb}（${sum.webPct}%）</div>
      </div>
    </section>`;
  }

  function siteRowHTML(entry, { compactActs = false } = {}) {
    const slotRec = !compactActs ? state.waSlots.sites.find(x => x.siteId === entry.siteId) : null;
    const slotPill = slotRec
      ? `<span class="ms-slot-badge${slotRec.usedSlots > 1 ? ' is-multi' : ''}" title="独立 OpenWA 容器槽位：已开 ${slotRec.usedSlots} / 配额上限 ${slotRec.maxSlots}">容器 ${slotRec.usedSlots}/${slotRec.maxSlots}</span>`
      : '';
    const slotBtn = !compactActs && state.waSlots.loaded
      ? `<button type="button" class="fid-btn slim" data-master="waSlotsManage" data-id="${esc(entry.siteId)}">${icon('Server')}容器配额</button>`
      : '';
    const boundExtraSites = [...new Set(
      entry.employees.flatMap(e => {
        const full = state.users.find(u => u.username === e.username);
        return Array.isArray(full?.extraSites) ? full.extraSites : [];
      })
    )];
    const multiSitePill = boundExtraSites.length
      ? ` <span class="ms-slot-pill" style="display:inline-flex;align-items:center;white-space:nowrap;margin-left:4px;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:600;background:#ecfdf5;color:#047857;border:1px solid #a7f3d0;" title="子站双向互通组：${esc([entry.siteId, ...boundExtraSites].join(' ↔ '))}（全链路对称互通，容器与代理独立）">互通 ${1 + boundExtraSites.length} 站</span>`
      : '';
    const who = `<strong>${esc(names(entry))}${slotPill}${multiSitePill}</strong><small>${esc(entry.employees.map(e => e.username).join('、'))}</small>`;
    const acts = `<div class="fid-master-acts">${entry.employees.map(e => `<span>${entry.employees.length > 1 ? esc(e.username) + (e.disabled ? '（已停用）' : '') + '：' : ''}${accountActs(e)}</span>`).join('')}</div>`;
    if (entry.workspaceState === 'stopped') {
      return `<tr>
        <td class="fid-master-who">${who}</td>
        <td><span class="fid-master-badge is-muted fid-master-stopped-badge">已停用封存</span></td>
        <td><strong>${entry.totalCustomers || 0}</strong></td>
        <td colspan="3" class="fid-master-quiet">工作区已停机封存（历史客户与已缓存媒体完整保留，支持只读查阅）</td>
        <td><div class="ms-row-ops"><button type="button" class="fid-btn tint slim" data-master="open" data-id="${esc(entry.siteId)}">${icon('MessagesSquare')}只读查看</button>${slotBtn}</div>${compactActs ? '' : acts}</td>
      </tr>`;
    }
    if (entry.workspaceState && entry.workspaceState !== 'ready') {
      return `<tr><td class="fid-master-who">${who}</td><td colspan="5" class="fid-master-quiet">${esc(workspaceText(entry.workspaceState))}</td><td>${compactActs ? '<button type="button" class="fid-btn slim" data-master="tab" data-id="admin">账号管理</button>' : `<div class="ms-row-ops">${slotBtn}</div>${acts}`}</td></tr>`;
    }
    const st = effectiveWaStatus(entry);
    const [stLabel, stTone] = WA_BADGE[st] || WA_BADGE.unlinked;
    const alertCls = isAlertSite(entry) ? ' class="fid-master-alert-row"' : '';
    const waitHtml = entry.awaitingReplyCount
      ? `<button type="button" class="fid-master-metric-link" data-master="openFilter" data-id="${esc(entry.siteId)}" data-filter="reply" title="只读查看待回复客户"><strong>${entry.awaitingReplyCount}</strong>${entry.awaitingOver30mCount ? `<small class="${entry.awaitingOver4hCount ? 'fid-master-late' : 'fid-master-warn'}">&gt;30m: ${entry.awaitingOver30mCount}${entry.awaitingOver4hCount ? ` · &gt;4h: ${entry.awaitingOver4hCount}` : ''}</small>` : ''}</button>`
      : '<span class="fid-master-quiet">0</span>';
    const followTotal = (entry.todayDueTasks || 0) + (entry.overdueTasks || 0);
    const followHtml = followTotal
      ? `<button type="button" class="fid-master-metric-link" data-master="openFilter" data-id="${esc(entry.siteId)}" data-filter="followup" title="只读查看待跟进客户"><strong>${followTotal}</strong>${entry.overdueTasks ? `<small class="fid-master-late">逾期 ${entry.overdueTasks}</small>` : `<small>今日 ${entry.todayDueTasks}</small>`}</button>`
      : '<span class="fid-master-quiet">0</span>';
    const out = entry.todayOutMessages || 0, web = entry.todayWebSentCount || 0, inn = entry.todayInMessages || 0;
    const pct = out > 0 ? Math.min(100, Math.round((web / out) * 100)) : 0;
    const msgHtml = out || inn
      ? `<div class="ms-msg-metric"><strong>${out}</strong> <small class="fid-master-quiet">（网页 ${pct}%）</small><div class="ms-mini-bar" aria-hidden="true"><span style="width:${pct}%"></span></div><small class="fid-master-subline">入站 ${inn} · 网页发出 ${web}</small></div>`
      : '<span class="fid-master-quiet">0（入站 0）</span>';
    const custSub = [entry.todayNewCustomers ? `今日 +${entry.todayNewCustomers}` : '', entry.convertedCount ? `已成交 ${entry.convertedCount}` : ''].filter(Boolean).join(' · ');
    return `<tr${alertCls}>
      <td class="fid-master-who">${who}</td>
      <td><span class="fid-master-badge is-${stTone}"><span class="fid-master-dot ${stTone === 'on' ? 'on' : stTone === 'danger' ? 'danger' : 'warn'}"></span>${esc(stLabel)}</span></td>
      <td><strong>${entry.totalCustomers}</strong>${custSub ? `<small class="fid-master-subline">${esc(custSub)}</small>` : ''}</td>
      <td>${waitHtml}</td>
      <td>${followHtml}</td>
      <td>${msgHtml}</td>
      <td><div class="ms-row-ops"><button type="button" class="fid-btn tint slim" data-master="open" data-id="${esc(entry.siteId)}">${icon('MessagesSquare')}巡检</button>${slotBtn}${compactActs ? `<button type="button" class="fid-btn slim" data-master="dirBySite" data-id="${esc(entry.siteId)}">客户</button>` : ''}</div>${compactActs ? '' : acts}</td>
    </tr>`;
  }

  function listHTML() {
    if (state.loading) return '<p class="fid-master-note">正在读取…</p>';
    if (state.failed) return '<p class="fid-master-note">暂时无法读取员工总览，请稍后点击「刷新」。</p>';
    if (!state.sites.length) return '<p class="fid-master-note">还没有员工账号。</p>';
    const q = state.overviewQuery.trim().toLowerCase();
    const matchedSites = state.sites.filter(e => !q || `${names(e)} ${e.siteId} ${e.employees.map(x => x.username).join(' ')}`.toLowerCase().includes(q));
    const alerts = matchedSites.filter(isAlertSite);
    const idle = matchedSites.filter(e => !isAlertSite(e) && isIdleSite(e));
    const sorters = {
      default: (a, b) => (b.awaitingOver4hCount - a.awaitingOver4hCount) || (b.awaitingOver30mCount - a.awaitingOver30mCount) || (b.overdueTasks - a.overdueTasks) || (b.totalCustomers - a.totalCustomers),
      wait: (a, b) => (b.awaitingReplyCount - a.awaitingReplyCount) || (b.awaitingOver30mCount - a.awaitingOver30mCount),
      overdue: (a, b) => (b.overdueTasks - a.overdueTasks) || (b.todayDueTasks - a.todayDueTasks),
      out: (a, b) => (b.todayOutMessages - a.todayOutMessages) || (b.todayInMessages - a.todayInMessages),
      customers: (a, b) => (b.totalCustomers - a.totalCustomers) || (b.todayNewCustomers - a.todayNewCustomers),
    };
    const active = matchedSites.filter(e => !isAlertSite(e) && !isIdleSite(e)).sort(sorters[state.overviewSort] || sorters.default);
    const safeRow = entry => guarded(() => siteRowHTML(entry, { compactActs: true }), `<tr><td class="fid-master-who"><strong>${esc(entry.siteId || '')}</strong></td><td colspan="6" class="fid-master-quiet">数据读取异常</td></tr>`);
    const mainRows = [...alerts, ...active].map(safeRow).join('');
    const idleToggle = idle.length
      ? `<tr class="fid-master-idle-toggle"><td colspan="7"><button type="button" class="link" data-master="toggleIdle">${icon(state.idleExpanded ? 'ChevronUp' : 'ChevronDown')}未启用空闲子站（${idle.length}）— ${state.idleExpanded ? '点击收起' : '点击展开'}</button></td></tr>`
        + (state.idleExpanded ? idle.map(safeRow).join('') : '')
      : '';
    const sortBtns = [['default', '告警优先'], ['wait', '待回最多'], ['overdue', '逾期最多'], ['out', '出站最多'], ['customers', '客户最多']]
      .map(([k, lbl]) => `<button type="button" class="ms-pill-btn${state.overviewSort === k ? ' active' : ''}" data-master="ovSort" data-id="${k}">${lbl}</button>`).join('');
    const mobSiteCard = entry => guarded(() => {
      const online = entry.waOnline || 0, total = entry.waTotal || 0;
      const stTone = entry.failed ? 'danger' : (total > 0 && online === total ? 'on' : total > 0 ? 'warn' : 'muted');
      const stLabel = entry.failed ? '离线/异常' : total ? `${online}/${total} 在线` : '未绑号';
      return `<article class="mob-card${isAlertSite(entry) ? ' is-overdue' : ''}">
        <div class="mob-card-top">
          <div class="mob-card-title-wrap"><strong>${esc(names(entry))}</strong><small>${esc(entry.siteId)}</small></div>
          <span class="fid-master-badge is-${stTone}"><span class="fid-master-dot ${stTone === 'on' ? 'on' : stTone === 'danger' ? 'danger' : 'warn'}"></span>${esc(stLabel)}</span>
        </div>
        <div class="mob-master-stats">
          <span><b>${entry.totalCustomers || 0}</b><small>客户</small></span>
          <span><b${entry.awaitingOver4hCount ? ' class="is-danger"' : ''}>${entry.awaitingReplyCount || 0}</b><small>待回复</small></span>
          <span><b${entry.overdueTasks ? ' class="is-danger"' : ''}>${entry.overdueTasks || 0}</b><small>逾期待办</small></span>
          <span><b>${entry.todayOutMessages || 0}</b><small>今日出站</small></span>
        </div>
        <div class="mob-card-actions">
          <button type="button" class="fid-btn blue slim" data-master="open" data-id="${esc(entry.siteId)}">${icon('MessagesSquare')}巡检会话</button>
          <button type="button" class="fid-btn slim" data-master="dirBySite" data-id="${esc(entry.siteId)}">${icon('UsersRound')}查看客户</button>
        </div>
      </article>`;
    }, '');
    const allMainSites = [...alerts, ...active];
    const mobCards = `<div class="mob-card-list mob-master-sites">${allMainSites.map(mobSiteCard).join('') || '<div class="mob-card-empty"><p>没有匹配的员工子站</p></div>'}${idle.length ? `<button type="button" class="fid-btn slim" data-master="toggleIdle">${icon(state.idleExpanded ? 'ChevronUp' : 'ChevronDown')}空闲子站（${idle.length}）</button>${state.idleExpanded ? idle.map(mobSiteCard).join('') : ''}` : ''}</div>`;
    return `<section class="fid-master-card ms-table-card">
      <div class="ms-card-toolbar">
        <div class="ms-card-title"><h2>${icon('ClipboardList')}今日作战与漏单监控</h2><span>点击待回 / 待办数字直接穿透查看对应客户</span></div>
        <div class="ms-card-controls">
          <div class="ms-sort-pills" role="group" aria-label="排序方式">${sortBtns}</div>
          <input type="search" id="master-ov-search" class="fid-input ms-mini-search" value="${esc(state.overviewQuery)}" placeholder="筛选员工姓名或登录名…">
        </div>
      </div>
      ${mobCards}
      <div class="fid-table-scroll" tabindex="0" aria-label="今日作战与漏单监控表"><table class="fid-table fid-master-table"><thead><tr>${['员工', 'WhatsApp 状态', '客户数', '待我回复', '今日/逾期待办', '今日出站（网页占比）', '操作'].map(title => `<th scope="col">${title}</th>`).join('')}</tr></thead><tbody>${mainRows || '<tr><td colspan="7" class="fid-master-quiet">没有匹配的员工子站</td></tr>'}${idleToggle}</tbody></table></div>
    </section>`;
  }

  // ---- cross-team customer directory & duplicate-phone collision radar ----
  function filteredDirectoryCustomers() {
    const d = state.directory;
    const q = d.query.trim().toLowerCase();
    const qDigits = q.replace(/\D/g, '');
    return d.customers.filter(c => {
      if (d.site !== 'all') {
        const sids = Array.isArray(c.siteIds) && c.siteIds.length ? c.siteIds : [c.siteId];
        if (!sids.includes(d.site)) return false;
      }
      if (d.tier !== 'all' && (c.tier || 'D') !== (d.tier === '__none' ? 'D' : d.tier)) return false;
      if (d.filter === 'collision' && !c.collision) return false;
      if (d.filter === 'mutual' && c.collisionType !== 'mutual') return false;
      if (d.filter === 'wait30m' && !(c.awaiting && c.waitMinutes >= 30)) return false;
      if (d.filter === 'wait4h' && !(c.awaiting && c.waitMinutes >= 240)) return false;
      if (d.filter === 'overdue' && !(c.overdueTasks > 0)) return false;
      if (d.filter === 'converted' && c.customerStatus !== 'converted') return false;
      if (d.filter === 'abandoned' && c.customerStatus !== 'abandoned') return false;
      if (d.filter === 'migrated' && !c.migrated) return false;
      if (q) {
        const hay = [
          c.name, c.phone, c.agentName, c.siteId, c.accountName, c.notes, c.preview, c.source,
          ...(c.orderNumbers || []),
          ...(c.tags || []).map(t => t.name),
          ...(c.groups || []),
        ].join(' ').toLowerCase();
        const hitText = hay.includes(q);
        const hitDigits = qDigits.length >= 4 && c.phoneDigits && c.phoneDigits.includes(qDigits);
        if (!hitText && !hitDigits) return false;
      }
      return true;
    });
  }

  function directoryResultsHTML() {
    const d = state.directory;
    if (d.loading && !d.loaded) return '<p class="fid-master-note">正在汇总全团客户与撞单数据…</p>';
    if (d.failed) return '<p class="fid-master-note">暂时无法读取全团客户目录，请点击右上角「刷新」。</p>';
    const list = filteredDirectoryCustomers();
    const maxPage = Math.max(0, Math.ceil(list.length / d.pageSize) - 1);
    if (d.page > maxPage) d.page = maxPage;
    const slice = list.slice(d.page * d.pageSize, (d.page + 1) * d.pageSize);
    const body = slice.map(c => {
      const stLabel = STATUS_MAP[c.customerStatus] || '';
      const stCls = c.customerStatus === 'converted' ? 'ok' : c.customerStatus === 'abandoned' ? 'danger' : 'neutral';
      const tagsHtml = (c.tags || []).slice(0, 3).map(t => `<span class="tag ${esc(String(t.color || 'blue').replace(/[^a-z]/g, '') || 'blue')}">${esc(t.name)}${t.team ? '·团' : ''}</span>`).join('');
      const moreTags = (c.tags || []).length > 3 ? `<small class="fid-master-quiet">+${c.tags.length - 3}</small>` : '';
      const agentList = Array.isArray(c.agents) && c.agents.length ? c.agents : [{ siteId: c.siteId, agentName: c.agentName, customerId: c.customerId, accountCount: 1, replied: false, lastAt: c.lastAt }];
      const agentChipsHtml = `<div class="ms-agent-chips">${agentList.map(a => `<button type="button" class="ms-peer-chip${a.replied ? ' is-replied' : ''}" data-master="openCust" data-id="${esc(a.siteId)}" data-cid="${esc(a.customerId)}" data-crm2-tip-host data-crm2-tip="巡检 ${esc(a.agentName)} 的会话" data-crm2-tip-sub="${esc(a.replied ? '双向互动（客户已回复）' : '仅外呼 / 待回复')}${a.accountCount > 1 ? ` · 已合并 ${a.accountCount} 个工作号` : ''}">${esc(a.agentName)}${a.accountCount > 1 ? `<b>×${a.accountCount}</b>` : ''}</button>`).join('')}</div>`;
      const collisionHtml = c.collision
        ? `<div class="ms-col-peers"><span class="ms-col-badge${c.collisionType === 'mutual' ? ' is-mutual' : ' is-outreach'}">${icon('UsersRound')}${c.collisionType === 'mutual' ? `双向共跟 ${c.collisionCount} 人` : `多客触达 ${c.collisionCount} 人`}</span></div>`
        : '';
      const signals = [];
      if (c.awaiting) {
        const toneCls = c.waitMinutes >= 240 ? 'danger' : c.waitMinutes >= 30 ? 'warn' : 'info';
        signals.push(`<span class="lc-pill ${toneCls}">待回 ${esc(formatWait(c.waitMinutes))}</span>`);
      }
      if (c.overdueTasks > 0) signals.push(`<span class="lc-pill danger">逾期待办 ${c.overdueTasks}</span>`);
      else if (c.todayTasks > 0) signals.push(`<span class="lc-pill warn">今日待办 ${c.todayTasks}</span>`);
      if (c.migrated) signals.push('<span class="lc-pill neutral">已换号迁移</span>');
      const ordersLine = (c.orderNumbers || []).length ? `<small class="fid-master-subline">订单：${esc(c.orderNumbers.slice(0, 2).join('、'))}${c.ordersCount > 2 ? ` 等 ${c.ordersCount} 单` : ''}</small>` : '';
      return `<tr class="${c.collision ? 'ms-collision-row' : ''}">
        <td>
          <div class="ms-dir-cust">
            <strong>${esc(c.name)}${c.tier ? ` <span class="fid-master-tier is-pwa-wrap" title="客户等级：${esc(c.tier)} 级">${window.WA_RANK_BADGE ? window.WA_RANK_BADGE(c.tier, 'xs') : `${esc(c.tier)} 级`}</span>` : ''}</strong>
            <small>${esc(c.phone || '无手机号')}</small>
            ${collisionHtml}
          </div>
        </td>
        <td>${agentChipsHtml}</td>
        <td>
          <div class="ms-dir-tags">
            ${stLabel ? `<span class="lc-pill ${stCls}">${esc(stLabel)}</span>` : '<span class="fid-master-quiet">未标记</span>'}
            ${tagsHtml}${moreTags}
          </div>
        </td>
        <td><div class="ms-dir-tags">${signals.length ? signals.join('') : '<span class="fid-master-quiet">正常</span>'}</div></td>
        <td>
          <div class="ms-dir-preview" title="${esc(c.preview || c.notes || '')}">${esc(c.preview || c.notes || '—')}</div>
          ${ordersLine}
          <small class="fid-master-subline">${c.lastAt ? esc(lastLabel({ lastAt: c.lastAt })) : '—'}</small>
        </td>
        <td><button type="button" class="fid-btn tint slim" data-master="openCust" data-id="${esc(c.siteId)}" data-cid="${esc(c.customerId)}">${icon('MessagesSquare')}巡检会话</button></td>
      </tr>`;
    }).join('');
    const pager = list.length > d.pageSize
      ? `<div class="ms-dir-pager"><span>共匹配 <strong>${list.length}</strong> 位客户（第 ${d.page + 1} / ${maxPage + 1} 页）</span><div class="ms-pager-btns"><button type="button" class="fid-btn slim" data-master="dirPage" data-id="-1" ${d.page <= 0 ? 'disabled' : ''}>${icon('ChevronLeft')}上一页</button><button type="button" class="fid-btn slim" data-master="dirPage" data-id="1" ${d.page >= maxPage ? 'disabled' : ''}>下一页${icon('ChevronRight')}</button></div></div>`
      : `<div class="ms-dir-pager"><span>共匹配 <strong>${list.length}</strong> 位客户（全团共 ${d.totalCustomers} 位）</span></div>`;
    const dirCards = slice.length
      ? `<div class="mob-card-list mob-master-dir">${slice.map(c => {
          const stLabel = STATUS_MAP[c.customerStatus] || '';
          const stCls = c.customerStatus === 'converted' ? 'ok' : c.customerStatus === 'abandoned' ? 'hot' : 'neutral';
          return `<article class="mob-card${c.collision ? ' is-overdue' : ''}">
            <div class="mob-card-top">
              <div class="mob-card-title-wrap">
                <div class="mob-card-name-line"><strong>${esc(c.name)}</strong>${c.tier ? `<span class="lc-pill lc-tier is-pwa-wrap" title="客户等级：${esc(c.tier)} 级">${window.WA_RANK_BADGE ? window.WA_RANK_BADGE(c.tier, 'xs') : esc(c.tier)}</span>` : ''}${stLabel ? `<span class="lc-pill ${stCls}">${esc(stLabel)}</span>` : ''}${c.collision ? '<span class="ms-col-badge">撞单</span>' : ''}</div>
                <small>${esc(c.phone || '无号码')} · ${esc(c.agentName || c.siteId)}</small>
              </div>
              <small class="mob-card-time">${c.lastAt ? esc(lastLabel({ lastAt: c.lastAt })) : '—'}</small>
            </div>
            ${c.preview ? `<p class="mob-card-body">${esc(c.preview)}</p>` : ''}
            <div class="mob-card-actions">
              <button type="button" class="fid-btn blue slim" data-master="openCust" data-id="${esc(c.siteId)}" data-cid="${esc(c.customerId)}">${icon('MessagesSquare')}只读巡检会话</button>
            </div>
          </article>`;
        }).join('')}</div>`
      : '<div class="mob-card-list mob-master-dir"><div class="mob-card-empty"><p>当前筛选条件下暂无匹配客户</p></div></div>';
    return `${dirCards}<div class="fid-table-scroll" tabindex="0" aria-label="全团唯一客户检索表"><table class="fid-table fid-master-dir-table"><thead><tr>${['客户（全局唯一）', '跟进客服（点击巡检）', '真源状态与标签', 'SLA / 待办信号', '最近消息 / 订单', '操作'].map(t => `<th scope="col">${t}</th>`).join('')}</tr></thead><tbody>${body || '<tr><td colspan="6" class="fid-master-quiet">当前筛选条件下暂无匹配客户</td></tr>'}</tbody></table></div>${pager}`;
  }

  const RADAR_TIER_ORDER = ['S', 'A', 'B', 'C', 'D'];
  const RADAR_TIER_WEIGHT = { S: 5, A: 4, B: 3, C: 2, D: 1 };
  const RADAR_SVG_TABLE = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M9 9v12"/></svg>';
  const RADAR_SVG_CARDS = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>';
  const radarNormTier = t => {
    const u = String(t || '').toUpperCase();
    return RADAR_TIER_WEIGHT[u] ? u : 'D';
  };
  const radarDisplayName = col => {
    const entries = rows(col?.entries);
    const digits = String(col?.phoneDigits || '').replace(/\D/g, '');
    const named = entries.find(e => {
      const n = String(e.name || '').trim();
      if (!n || n === 'WhatsApp 客户' || n === '未命名客户') return false;
      const nd = n.replace(/\D/g, '');
      return !digits || nd !== digits;
    });
    return named ? String(named.name).trim() : '';
  };
  const radarHeat = col => rows(col?.entries).reduce((s, e) => s + (Number(e.inCount) || 0) + (Number(e.outCount) || 0), 0);
  const radarMaxWait = col => rows(col?.entries).reduce((m, e) => (e.awaiting ? Math.max(m, Number(e.waitMinutes) || 0) : m), -1);
  const radarPct = (part, total) => (total > 0 ? Math.round((part / total) * 100) : 0);
  const radarHasActiveFilter = d => Boolean(
    (d.radarMode && d.radarMode !== 'all')
    || (d.radarAgent && d.radarAgent !== 'all')
    || d.radarPair
    || (d.radarTier && d.radarTier !== 'all')
    || Number(d.radarMinAgents || 0) > 0
    || String(d.radarQuery || '').trim()
  );

  function radarComputeMetrics(d) {
    const list = rows(d.collisions);
    let mutualCnt = 0, threePlusCnt = 0, sCnt = 0, aCnt = 0, awaitingCnt = 0, foldedSlots = 0;
    const tierCounts = { S: 0, A: 0, B: 0, C: 0, D: 0 };
    const agentMap = new Map();
    const pairMap = new Map();
    for (const col of list) {
      const isMutual = col.collisionType === 'mutual';
      if (isMutual) mutualCnt += 1;
      const entries = rows(col.entries);
      if ((Number(col.siteCount) || entries.length) >= 3) threePlusCnt += 1;
      const t = radarNormTier(col.tier);
      tierCounts[t] += 1;
      if (t === 'S') sCnt += 1;
      else if (t === 'A') aCnt += 1;
      if (entries.some(e => e.awaiting)) awaitingCnt += 1;
      for (const e of entries) {
        const ac = Math.max(1, Number(e.accountCount) || 1);
        if (ac > 1) foldedSlots += (ac - 1);
        const key = String(e.siteId || '');
        if (!key) continue;
        let rec = agentMap.get(key);
        if (!rec) {
          rec = { siteId: key, agentName: e.agentName || key, mutual: 0, outreach: 0, total: 0, awaiting: 0 };
          agentMap.set(key, rec);
        }
        rec.total += 1;
        if (isMutual) rec.mutual += 1;
        else rec.outreach += 1;
        if (e.awaiting) rec.awaiting += 1;
      }
      for (let i = 0; i < entries.length; i++) {
        for (let j = i + 1; j < entries.length; j++) {
          const ea = entries[i], eb = entries[j];
          if (!ea.siteId || !eb.siteId || ea.siteId === eb.siteId) continue;
          const [x, y] = ea.siteId < eb.siteId ? [ea, eb] : [eb, ea];
          const pkey = `${x.siteId}|${y.siteId}`;
          let pr = pairMap.get(pkey);
          if (!pr) {
            pr = { key: pkey, nameA: x.agentName || x.siteId, nameB: y.agentName || y.siteId, total: 0, mutual: 0 };
            pairMap.set(pkey, pr);
          }
          pr.total += 1;
          if (isMutual) pr.mutual += 1;
        }
      }
    }
    const agents = [...agentMap.values()].sort((a, b) => b.mutual - a.mutual || b.total - a.total || a.agentName.localeCompare(b.agentName, 'zh-CN'));
    const pairs = [...pairMap.values()].sort((a, b) => b.mutual - a.mutual || b.total - a.total).slice(0, 5);
    return {
      total: list.length,
      mutualCnt,
      outreachCnt: list.length - mutualCnt,
      threePlusCnt,
      sCnt,
      aCnt,
      saCnt: sCnt + aCnt,
      awaitingCnt,
      foldedSlots,
      tierCounts,
      agents,
      pairs,
      agentMap,
      pairMap,
    };
  }

  function radarFilteredCollisions(d) {
    const mode = d.radarMode || 'all';
    const agent = d.radarAgent || 'all';
    const pairParts = d.radarPair ? String(d.radarPair).split('|').filter(Boolean) : [];
    const tier = d.radarTier || 'all';
    const minAgents = Number(d.radarMinAgents || 0);
    const q = String(d.radarQuery || '').trim().toLowerCase();
    const qDigits = q.replace(/\D/g, '');
    const filtered = rows(d.collisions).filter(col => {
      if (mode === 'mutual' && col.collisionType !== 'mutual') return false;
      if (mode === 'outreach' && col.collisionType === 'mutual') return false;
      const entries = rows(col.entries);
      if (agent !== 'all' && !entries.some(e => e.siteId === agent)) return false;
      if (pairParts.length === 2 && !(entries.some(e => e.siteId === pairParts[0]) && entries.some(e => e.siteId === pairParts[1]))) return false;
      const t = radarNormTier(col.tier);
      if (tier === 'SA' && t !== 'S' && t !== 'A') return false;
      else if (tier !== 'all' && tier !== 'SA' && t !== tier) return false;
      const sc = Number(col.siteCount) || entries.length;
      if (minAgents === 2 && sc !== 2) return false;
      if (minAgents >= 3 && sc < 3) return false;
      if (q) {
        const hay = [col.phone, ...entries.flatMap(e => [e.name, e.agentName, e.siteId, e.accountName])].join(' ').toLowerCase();
        const hitText = hay.includes(q);
        const hitDigits = qDigits.length >= 3 && String(col.phoneDigits || '').includes(qDigits);
        if (!hitText && !hitDigits) return false;
      }
      return true;
    });
    const sortBy = d.radarSort || 'mutual';
    return filtered.slice().sort((a, b) => {
      if (sortBy === 'recent') return time(b.latestAt) - time(a.latestAt);
      if (sortBy === 'agents') return (Number(b.siteCount) || 0) - (Number(a.siteCount) || 0) || (b.collisionType === 'mutual' ? 1 : 0) - (a.collisionType === 'mutual' ? 1 : 0) || time(b.latestAt) - time(a.latestAt);
      if (sortBy === 'tier') return (RADAR_TIER_WEIGHT[radarNormTier(b.tier)] || 0) - (RADAR_TIER_WEIGHT[radarNormTier(a.tier)] || 0) || (b.collisionType === 'mutual' ? 1 : 0) - (a.collisionType === 'mutual' ? 1 : 0) || time(b.latestAt) - time(a.latestAt);
      if (sortBy === 'heat') return radarHeat(b) - radarHeat(a) || time(b.latestAt) - time(a.latestAt);
      // default: mutual first, then replied agent count, then recent activity
      return (b.collisionType === 'mutual' ? 1 : 0) - (a.collisionType === 'mutual' ? 1 : 0)
        || (Number(b.repliedAgentCount) || 0) - (Number(a.repliedAgentCount) || 0)
        || (Number(b.siteCount) || 0) - (Number(a.siteCount) || 0)
        || time(b.latestAt) - time(a.latestAt);
    });
  }

  function radarActiveChipsHTML(d, metrics) {
    if (!radarHasActiveFilter(d)) return '';
    const chips = [];
    if (d.radarMode === 'mutual') chips.push(`<button type="button" class="ms-radar-ftag is-rose" data-master="radarClear" data-id="mode">类型：双向真撞 <span>×</span></button>`);
    else if (d.radarMode === 'outreach') chips.push(`<button type="button" class="ms-radar-ftag is-amber" data-master="radarClear" data-id="mode">类型：单向触达 <span>×</span></button>`);
    if (d.radarAgent && d.radarAgent !== 'all') {
      const an = metrics?.agentMap?.get(d.radarAgent)?.agentName || d.radarAgent;
      chips.push(`<button type="button" class="ms-radar-ftag" data-master="radarClear" data-id="agent">客服：${esc(an)} <span>×</span></button>`);
    }
    if (d.radarPair) {
      const pr = metrics?.pairMap?.get(d.radarPair);
      const plabel = pr ? `${pr.nameA} × ${pr.nameB}` : d.radarPair.replace('|', ' × ');
      chips.push(`<button type="button" class="ms-radar-ftag" data-master="radarClear" data-id="pair">组合：${esc(plabel)} <span>×</span></button>`);
    }
    if (d.radarTier && d.radarTier !== 'all') {
      const tl = d.radarTier === 'SA' ? '高价值 (S/A)' : `${d.radarTier} 级`;
      chips.push(`<button type="button" class="ms-radar-ftag is-indigo" data-master="radarClear" data-id="tier">等级：${esc(tl)} <span>×</span></button>`);
    }
    if (Number(d.radarMinAgents || 0) === 2) chips.push(`<button type="button" class="ms-radar-ftag" data-master="radarClear" data-id="min">人数：仅 2 人 <span>×</span></button>`);
    else if (Number(d.radarMinAgents || 0) >= 3) chips.push(`<button type="button" class="ms-radar-ftag" data-master="radarClear" data-id="min">人数：3 人及以上 <span>×</span></button>`);
    if (String(d.radarQuery || '').trim()) chips.push(`<button type="button" class="ms-radar-ftag" data-master="radarClear" data-id="query">关键词：${esc(String(d.radarQuery).trim())} <span>×</span></button>`);
    return `<div class="ms-radar-active-bar"><span class="ms-radar-active-lbl">已选条件：</span>${chips.join('')}<button type="button" class="ms-radar-reset-link" data-master="radarReset">重置全部</button></div>`;
  }

  function radarBodyHTML(d) {
    const list = radarFilteredCollisions(d);
    const totalAll = rows(d.collisions).length;
    if (!list.length) {
      return `<div class="ms-radar-empty">
        <p>当前筛选条件下暂无共跟客户（全团共 ${totalAll} 位共跟客户）。</p>
        ${radarHasActiveFilter(d) ? '<button type="button" class="fid-btn slim" data-master="radarReset">重置筛选条件</button>' : ''}
      </div>`;
    }
    const pageSize = Math.max(5, Number(d.radarPageSize) || 10);
    const showAll = Boolean(d.radarShowAll);
    const pageCount = Math.max(1, Math.ceil(list.length / pageSize));
    if (d.radarPage >= pageCount) d.radarPage = pageCount - 1;
    if (d.radarPage < 0) d.radarPage = 0;
    const start = showAll ? 0 : d.radarPage * pageSize;
    const slice = showAll ? list : list.slice(start, start + pageSize);
    const end = start + slice.length;

    let mainHtml = '';
    if (d.radarView === 'cards') {
      mainHtml = `<div class="ms-radar-grid">${slice.map(col => {
        const isMutual = col.collisionType === 'mutual';
        const dname = radarDisplayName(col);
        const stLabel = STATUS_MAP[col.customerStatus] || '';
        const stCls = col.customerStatus === 'converted' ? 'ok' : col.customerStatus === 'abandoned' ? 'danger' : 'neutral';
        const maxW = radarMaxWait(col);
        const heat = radarHeat(col);
        return `<article class="ms-radar-item ms-radar-tile${isMutual ? ' is-mutual' : ' is-outreach'}">
          <div class="ms-radar-phone">
            <div class="ms-radar-phone-main">
              ${window.WA_RANK_BADGE ? window.WA_RANK_BADGE(radarNormTier(col.tier), 'xs') : ''}
              <div class="ms-radar-who-txt">
                ${dname ? `<strong class="ms-radar-cname" title="${esc(dname)}">${esc(dname)}</strong><code class="ms-radar-cphone">${esc(col.phone)}</code>` : `<code class="ms-radar-cphone is-solo">${esc(col.phone)}</code>`}
              </div>
            </div>
            <span class="ms-col-badge${isMutual ? ' is-mutual' : ' is-outreach'}">${isMutual ? `双向 · ${col.siteCount}人` : `触达 · ${col.siteCount}人`}</span>
          </div>
          ${stLabel || maxW >= 0 || heat > 0 ? `<div class="ms-radar-tile-meta">
            ${stLabel ? `<span class="ms-radar-st is-${stCls}">${esc(stLabel)}</span>` : ''}
            ${maxW >= 0 ? `<span class="ms-radar-wait${maxW >= 240 ? ' is-late' : ''}">待回 ${esc(formatWait(maxW))}</span>` : ''}
            <span class="ms-radar-tile-stat">${col.repliedAgentCount}/${col.siteCount} 有回复${heat > 0 ? ` · ${heat} 条消息` : ''}</span>
          </div>` : ''}
          <div class="ms-radar-entries">${rows(col.entries).map(en => {
            const io = (Number(en.inCount) || 0) + (Number(en.outCount) || 0);
            return `<button type="button" class="ms-radar-entry" data-master="openCust" data-id="${esc(en.siteId)}" data-cid="${esc(en.customerId)}" title="点击只读巡检 ${esc(en.agentName)} 的会话">
              <span class="ms-radar-entry-l"><strong>${esc(en.agentName)}</strong>${en.accountCount > 1 ? ` <em class="ms-acct-fold">×${en.accountCount}号</em>` : ''}<em class="ms-reply-tag${en.replied ? ' is-in' : ''}">${en.replied ? '双向' : '未回'}</em>${en.awaiting ? '<i class="ms-wait-dot" title="待回复"></i>' : ''}</span>
              <small>${io > 0 ? `<span class="ms-chip-io">${Number(en.inCount) || 0}↓/${Number(en.outCount) || 0}↑</span> · ` : ''}${en.lastAt ? esc(lastLabel({ lastAt: en.lastAt })) : '无互动'}</small>
            </button>`;
          }).join('')}</div>
          <div class="ms-radar-owner" data-crm2-radar-owner="${esc(col.phone)}" data-crm2-radar-cid="${esc(col.crmCustomerId || '')}" data-crm2-radar-name="${esc(dname || col.entries[0]?.name || '')}"></div>
        </article>`;
      }).join('')}</div>`;
    } else {
      const trs = slice.map(col => {
        const isMutual = col.collisionType === 'mutual';
        const dname = radarDisplayName(col);
        const stLabel = STATUS_MAP[col.customerStatus] || '';
        const stCls = col.customerStatus === 'converted' ? 'ok' : col.customerStatus === 'abandoned' ? 'danger' : 'neutral';
        const heat = radarHeat(col);
        const maxW = radarMaxWait(col);
        const chipsHtml = rows(col.entries).map(en => {
          const io = (Number(en.inCount) || 0) + (Number(en.outCount) || 0);
          return `<button type="button" class="ms-radar-chip${en.replied ? ' is-replied' : ''}${en.awaiting ? ' is-awaiting' : ''}" data-master="openCust" data-id="${esc(en.siteId)}" data-cid="${esc(en.customerId)}" title="只读巡检 ${esc(en.agentName)}（${en.replied ? '客户已回复' : '暂未回复'}${en.accountCount > 1 ? ` · 折叠 ${en.accountCount} 个号` : ''}${en.lastAt ? ` · 最近 ${lastLabel({ lastAt: en.lastAt })}` : ''}）">
            <span class="ms-chip-name">${esc(en.agentName)}</span>${en.accountCount > 1 ? `<em class="ms-acct-fold">×${en.accountCount}号</em>` : ''}<em class="ms-reply-tag${en.replied ? ' is-in' : ''}">${en.replied ? '双向' : '未回'}</em>${io > 0 ? `<span class="ms-chip-io">${Number(en.inCount) || 0}↓/${Number(en.outCount) || 0}↑</span>` : ''}${en.awaiting ? '<i class="ms-wait-dot" aria-label="待回复"></i>' : ''}
          </button>`;
        }).join('');
        return `<tr class="ms-radar-item${isMutual ? ' is-mutual' : ''}">
          <td>
            <div class="ms-radar-cust-cell">
              ${window.WA_RANK_BADGE ? window.WA_RANK_BADGE(radarNormTier(col.tier), 'xs') : ''}
              <div class="ms-radar-cust-info">
                <div class="ms-radar-cust-line">
                  ${dname ? `<strong class="ms-radar-cname" title="${esc(dname)}">${esc(dname)}</strong>` : `<code class="ms-radar-cphone is-solo">${esc(col.phone)}</code>`}
                  ${stLabel ? `<span class="ms-radar-st is-${stCls}">${esc(stLabel)}</span>` : ''}
                  ${maxW >= 0 ? `<span class="ms-radar-wait${maxW >= 240 ? ' is-late' : ''}">待回 ${esc(formatWait(maxW))}</span>` : ''}
                </div>
                ${dname ? `<code class="ms-radar-cphone">${esc(col.phone)}</code>` : ''}
              </div>
            </div>
          </td>
          <td>
            <div class="ms-radar-type-cell">
              <span class="ms-col-badge${isMutual ? ' is-mutual' : ' is-outreach'}">${isMutual ? `双向真撞 · ${col.siteCount}人` : `单向触达 · ${col.siteCount}人`}</span>
              <small>${Number(col.repliedAgentCount) || 0}/${col.siteCount} 位收到回复</small>
            </div>
          </td>
          <td><div class="ms-radar-chips">${chipsHtml}</div></td>
          <td><div class="ms-radar-sig-slot" data-crm2-radar-owner="${esc(col.phone)}" data-crm2-radar-cid="${esc(col.crmCustomerId || '')}" data-crm2-radar-name="${esc(dname || col.entries[0]?.name || '')}" data-crm2-radar-layout="signal"><span class="crm2-owner-pill is-shared">团队共享</span></div></td>
          <td class="ms-radar-time-cell">
            <strong>${col.latestAt ? esc(lastLabel({ lastAt: col.latestAt })) : '—'}</strong>
            <small>${heat > 0 ? `共 ${heat} 条` : '无消息记录'}</small>
          </td>
          <td class="ms-radar-act-cell"><div class="ms-radar-act-slot" data-crm2-radar-owner="${esc(col.phone)}" data-crm2-radar-cid="${esc(col.crmCustomerId || '')}" data-crm2-radar-name="${esc(dname || col.entries[0]?.name || '')}" data-crm2-radar-layout="action"></div></td>
        </tr>`;
      }).join('');
      mainHtml = `<div class="fid-table-scroll ms-radar-table-wrap" tabindex="0" aria-label="多人共跟客户明细表"><table class="fid-table ms-radar-table"><thead><tr><th>客户 / 号码</th><th>共跟类型</th><th>参与客服（点击只读巡检）</th><th>商业信号</th><th>最近互动</th><th class="is-right">操作</th></tr></thead><tbody>${trs}</tbody></table></div>`;
    }

    const pagerHtml = `<div class="ms-radar-foot">
      <span class="ms-radar-foot-meta">当前匹配 <b>${list.length}</b> / ${totalAll} 位共跟客户${list.length > pageSize ? ` · 显示第 ${start + 1}–${end} 位` : ''}</span>
      ${list.length > pageSize ? `<div class="ms-radar-pager">
        ${!showAll ? `<button type="button" class="fid-btn slim" data-master="radarPage" data-id="-1"${d.radarPage <= 0 ? ' disabled' : ''}>上一页</button><span class="ms-radar-page-num">${d.radarPage + 1} / ${pageCount}</span><button type="button" class="fid-btn slim" data-master="radarPage" data-id="1"${d.radarPage >= pageCount - 1 ? ' disabled' : ''}>下一页</button>` : ''}
        <button type="button" class="fid-btn slim" data-master="toggleRadarAll">${showAll ? `分页显示 (${pageSize}/页)` : `显示全部 ${list.length} 位`}</button>
      </div>` : ''}
    </div>`;
    return mainHtml + pagerHtml;
  }

  function refreshRadarBodyInPlace() {
    const d = state.directory;
    const metrics = radarComputeMetrics(d);
    const activeBox = $('#master-radar-active');
    if (activeBox) activeBox.innerHTML = radarActiveChipsHTML(d, metrics);
    const bodyBox = $('#master-radar-body');
    if (bodyBox) {
      bodyBox.innerHTML = radarBodyHTML(d);
      paintIcons(bodyBox);
      window.WA_CRM_V2?.mountMasterRadar?.();
    }
  }

  function radarDashboardHTML(d) {
    if (!rows(d.collisions).length) {
      return d.loaded
        ? `<section class="ms-radar-clean">${icon('ShieldCheck')}<span>共跟监控正常：当前未检测到同一手机号被多名客服同时跟进。</span></section>`
        : '';
    }
    const m = radarComputeMetrics(d);
    const shareOfAll = d.totalCustomers > 0 ? ((m.total / d.totalCustomers) * 100).toFixed(1) : '0.0';
    const mutualPct = radarPct(m.mutualCnt, m.total);
    const outreachPct = m.total > 0 ? 100 - mutualPct : 0;
    const saPct = radarPct(m.saCnt, m.total);
    const hasFilter = radarHasActiveFilter(d);
    const radarMode = d.radarMode || 'all';
    const radarView = d.radarView || 'table';
    const maxAgent = Math.max(1, ...m.agents.map(a => a.total));
    const maxPair = Math.max(1, ...m.pairs.map(p => p.total));

    const agentBarsHtml = m.agents.map(a => {
      const wTrack = Math.max(8, Math.round((a.total / maxAgent) * 100));
      const wMut = a.total > 0 ? Math.round((a.mutual / a.total) * 100) : 0;
      const wOut = 100 - wMut;
      const active = d.radarAgent === a.siteId;
      const dim = d.radarAgent !== 'all' && !active;
      return `<button type="button" class="ms-radar-bar-row${active ? ' is-active' : ''}${dim ? ' is-dim' : ''}" data-master="radarAgent" data-id="${esc(a.siteId)}" title="点击筛选 ${esc(a.agentName)} 参与的共跟客户（双向 ${a.mutual} · 单向 ${a.outreach}）">
        <span class="ms-rbar-name">${esc(a.agentName)}</span>
        <span class="ms-rbar-track"><span class="ms-rbar-fill" style="width:${wTrack}%">${a.mutual ? `<i class="is-mutual" style="width:${wMut}%"></i>` : ''}${a.outreach ? `<i class="is-outreach" style="width:${wOut}%"></i>` : ''}</span></span>
        <span class="ms-rbar-num"><b>${a.total}</b>${a.mutual ? `<em>真撞 ${a.mutual}</em>` : '<em class="is-muted">单向</em>'}</span>
      </button>`;
    }).join('');

    const tierSegsHtml = RADAR_TIER_ORDER.map(t => {
      const n = m.tierCounts[t] || 0;
      if (!n) return '';
      const w = (n / m.total) * 100;
      return `<i class="is-t-${t.toLowerCase()}" style="width:${w.toFixed(2)}%" title="${t} 级：${n} 位（${radarPct(n, m.total)}%）"></i>`;
    }).join('');
    const tierPillsHtml = RADAR_TIER_ORDER.map(t => {
      const n = m.tierCounts[t] || 0;
      const active = d.radarTier === t;
      return `<button type="button" class="ms-rtier-pill is-t-${t.toLowerCase()}${active ? ' is-active' : ''}${!n ? ' is-zero' : ''}" data-master="radarTier" data-id="${t}"${!n ? ' disabled' : ''}><i class="ms-rdot"></i><span>${t}级</span><b>${n}</b></button>`;
    }).join('');

    const pairsHtml = m.pairs.length
      ? m.pairs.map(p => {
          const w = Math.max(10, Math.round((p.total / maxPair) * 100));
          const wMut = p.total > 0 ? Math.round((p.mutual / p.total) * 100) : 0;
          const active = d.radarPair === p.key;
          const dim = Boolean(d.radarPair) && !active;
          return `<button type="button" class="ms-radar-pair${active ? ' is-active' : ''}${dim ? ' is-dim' : ''}" data-master="radarPair" data-id="${esc(p.key)}" title="点击仅看 ${esc(p.nameA)} 与 ${esc(p.nameB)} 共同跟进的客户">
            <span class="ms-rpair-lbl">${esc(p.nameA)} <i>×</i> ${esc(p.nameB)}</span>
            <span class="ms-rpair-track"><span class="ms-rpair-fill" style="width:${w}%">${p.mutual ? `<i class="is-mutual" style="width:${wMut}%"></i>` : ''}${p.total - p.mutual ? `<i class="is-outreach" style="width:${100 - wMut}%"></i>` : ''}</span></span>
            <span class="ms-rpair-num"><b>${p.total}</b>${p.mutual ? `<em>真撞 ${p.mutual}</em>` : ''}</span>
          </button>`;
        }).join('')
      : '<p class="ms-radar-sub-empty">暂无多客服交叉组合数据</p>';

    const tierOpts = [
      ['all', '全部等级'],
      ['SA', `高价值 S/A (${m.saCnt})`],
      ...RADAR_TIER_ORDER.map(t => [t, `${t} 级 (${m.tierCounts[t] || 0})`]),
    ].map(([v, l]) => `<option value="${v}"${d.radarTier === v ? ' selected' : ''}>${l}</option>`).join('');
    const minOpts = [
      ['0', '全部人数'],
      ['2', '仅 2 人共跟'],
      ['3', `3 人及以上 (${m.threePlusCnt})`],
    ].map(([v, l]) => `<option value="${v}"${String(d.radarMinAgents || 0) === v ? ' selected' : ''}>${l}</option>`).join('');
    const sortOpts = [
      ['mutual', '排序：双向优先'],
      ['recent', '排序：最近互动'],
      ['agents', '排序：共跟人数'],
      ['tier', '排序：客户等级'],
      ['heat', '排序：消息热度'],
    ].map(([v, l]) => `<option value="${v}"${(d.radarSort || 'mutual') === v ? ' selected' : ''}>${l}</option>`).join('');

    return `<section class="ms-radar-card" aria-label="多人共跟监控">
      <div class="ms-radar-head">
        <div class="ms-radar-head-l">
          <span class="ms-radar-ico">${icon('UsersRound')}</span>
          <div>
            <h2>多人共跟监控看板${d.excludedCount ? ` <span class="ms-radar-meta-pill">已过滤内部/官方号 ${d.excludedCount}</span>` : ''}${m.foldedSlots ? ` <span class="ms-radar-meta-pill">同客服多号折叠 ${m.foldedSlots} 处</span>` : ''}</h2>
            <p>客户为团队唯一共享资产（已移除人工归属权分配）；点击上方指标、客服负荷或交叉组合即可联动下钻，点击客服芯片可只读巡检。</p>
          </div>
        </div>
        <div class="ms-radar-head-ops">
          <div class="ms-radar-seg" role="group" aria-label="明细视图切换">
            <button type="button" class="ms-radar-seg-btn${radarView !== 'cards' ? ' active' : ''}" data-master="radarView" data-id="table">${RADAR_SVG_TABLE}<span>数据表</span></button>
            <button type="button" class="ms-radar-seg-btn${radarView === 'cards' ? ' active' : ''}" data-master="radarView" data-id="cards">${RADAR_SVG_CARDS}<span>卡片</span></button>
          </div>
          <button type="button" class="fid-btn slim" data-master="toggleRadar">${icon(d.radarExpanded ? 'ChevronUp' : 'ChevronDown')}${d.radarExpanded ? '收起明细' : '展开明细'}</button>
        </div>
      </div>

      <div class="ms-radar-kpis" role="group" aria-label="共跟核心指标">
        <button type="button" class="ms-radar-kpi is-total${!hasFilter ? ' is-active' : ''}" data-master="radarKpi" data-id="all">
          <span class="ms-rkpi-lbl">共跟唯一客户</span>
          <div class="ms-rkpi-val"><strong>${m.total}</strong><em>位</em></div>
          <span class="ms-rkpi-bar"><i style="width:${Math.min(100, Math.max(4, Number(shareOfAll) || 0))}%"></i></span>
          <small>占全团 ${shareOfAll}% · 3人+ 共跟 ${m.threePlusCnt} 位</small>
        </button>
        <button type="button" class="ms-radar-kpi is-mutual${radarMode === 'mutual' ? ' is-active' : ''}" data-master="radarKpi" data-id="mutual">
          <span class="ms-rkpi-lbl">双向真撞<b class="ms-rkpi-tag is-rose">高关注</b></span>
          <div class="ms-rkpi-val"><strong>${m.mutualCnt}</strong><em>位</em></div>
          <span class="ms-rkpi-bar"><i style="width:${m.mutualCnt ? Math.max(4, mutualPct) : 0}%"></i></span>
          <small>占比 ${mutualPct}% · ≥2 位客服收到回复</small>
        </button>
        <button type="button" class="ms-radar-kpi is-outreach${radarMode === 'outreach' ? ' is-active' : ''}" data-master="radarKpi" data-id="outreach">
          <span class="ms-rkpi-lbl">单向触达<b class="ms-rkpi-tag is-amber">低冲突</b></span>
          <div class="ms-rkpi-val"><strong>${m.outreachCnt}</strong><em>位</em></div>
          <span class="ms-rkpi-bar"><i style="width:${m.outreachCnt ? Math.max(4, outreachPct) : 0}%"></i></span>
          <small>占比 ${outreachPct}% · ≤1 位客服收到回复</small>
        </button>
        <button type="button" class="ms-radar-kpi is-value${d.radarTier === 'SA' ? ' is-active' : ''}" data-master="radarKpi" data-id="sa">
          <span class="ms-rkpi-lbl">高价值共跟<b class="ms-rkpi-tag is-indigo">S / A</b></span>
          <div class="ms-rkpi-val"><strong>${m.saCnt}</strong><em>位</em></div>
          <span class="ms-rkpi-bar"><i style="width:${m.saCnt ? Math.max(4, saPct) : 0}%"></i></span>
          <small>S 级 ${m.sCnt} · A 级 ${m.aCnt} · 待回 ${m.awaitingCnt} 位</small>
        </button>
      </div>

      ${d.radarExpanded ? `<div class="ms-radar-viz">
        <div class="ms-radar-panel">
          <div class="ms-rpanel-head">
            <h3>客服共跟负荷分布</h3>
            <span class="ms-rpanel-legend"><i><b class="is-mutual"></b>双向真撞</i><i><b class="is-outreach"></b>单向触达</i></span>
          </div>
          <div class="ms-rpanel-bars">${agentBarsHtml}</div>
        </div>
        <div class="ms-radar-panel">
          <div class="ms-rpanel-head">
            <h3>等级结构与高频交叉组合</h3>
            <span class="ms-rpanel-hint">点击下钻</span>
          </div>
          <div class="ms-rtier-bar" aria-label="共跟客户等级占比">${tierSegsHtml}</div>
          <div class="ms-rtier-pills">${tierPillsHtml}</div>
          <div class="ms-rpanel-subhead"><span>高频交叉 Top 5</span><small>共跟 / 双向</small></div>
          <div class="ms-rpanel-pairs">${pairsHtml}</div>
        </div>
      </div>

      <div class="ms-radar-toolbar">
        <div class="ms-radar-filters" role="tablist" aria-label="共跟类型筛选">
          <button type="button" class="ms-pill-btn${radarMode === 'all' ? ' active' : ''}" data-master="radarMode" data-id="all">全部共跟<b>${m.total}</b></button>
          <button type="button" class="ms-pill-btn is-danger${radarMode === 'mutual' ? ' active' : ''}" data-master="radarMode" data-id="mutual">双向真撞<b>${m.mutualCnt}</b></button>
          <button type="button" class="ms-pill-btn${radarMode === 'outreach' ? ' active' : ''}" data-master="radarMode" data-id="outreach">单向触达<b>${m.outreachCnt}</b></button>
        </div>
        <div class="ms-radar-controls">
          <div class="ms-radar-search-wrap">${icon('Search')}<input type="search" id="master-radar-search" class="fid-input" value="${esc(d.radarQuery || '')}" placeholder="搜索号码、客户名或客服…"></div>
          <select id="master-radar-tier" class="fid-select ms-radar-sel" aria-label="按等级筛选共跟客户">${tierOpts}</select>
          <select id="master-radar-min" class="fid-select ms-radar-sel" aria-label="按共跟人数筛选">${minOpts}</select>
          <select id="master-radar-sort" class="fid-select ms-radar-sel" aria-label="共跟列表排序">${sortOpts}</select>
        </div>
      </div>
      <div id="master-radar-active">${radarActiveChipsHTML(d, m)}</div>
      <div id="master-radar-body">${radarBodyHTML(d)}</div>` : ''}
    </section>`;
  }

  function directoryHTML() {
    const d = state.directory;
    const cntCollision = d.customers.filter(c => c.collision).length;
    const cntMutual = d.customers.filter(c => c.collisionType === 'mutual').length;
    const cntWait30 = d.customers.filter(c => c.awaiting && c.waitMinutes >= 30).length;
    const cntWait4h = d.customers.filter(c => c.awaiting && c.waitMinutes >= 240).length;
    const cntOverdue = d.customers.filter(c => c.overdueTasks > 0).length;
    const cntConv = d.customers.filter(c => c.customerStatus === 'converted').length;
    const cntAband = d.customers.filter(c => c.customerStatus === 'abandoned').length;
    const cntMig = d.customers.filter(c => c.migrated).length;

    const radarCard = radarDashboardHTML(d);

    const filterDefs = [
      ['all', '全部唯一客户', d.totalCustomers, ''],
      ['mutual', '双向真撞', cntMutual, cntMutual ? 'is-danger' : ''],
      ['collision', '多人共跟', cntCollision, cntCollision ? 'is-warn' : ''],
      ['wait4h', '待回 >4h', cntWait4h, cntWait4h ? 'is-danger' : ''],
      ['wait30m', '待回 >30m', cntWait30, cntWait30 ? 'is-warn' : ''],
      ['overdue', '逾期待办', cntOverdue, cntOverdue ? 'is-warn' : ''],
      ['converted', '已成交', cntConv, ''],
      ['abandoned', '弃单', cntAband, ''],
      ['migrated', '已换号迁移', cntMig, ''],
    ];
    const filterPills = filterDefs.map(([k, lbl, n, toneCls]) =>
      `<button type="button" class="ms-pill-btn ${toneCls}${d.filter === k ? ' active' : ''}" data-master="dirFilter" data-id="${k}">${lbl}${n ? `<b>${n}</b>` : ''}</button>`
    ).join('');
    const siteOpts = `<option value="all"${d.site === 'all' ? ' selected' : ''}>全部员工（${state.sites.length}）</option>`
      + state.sites.map(s => `<option value="${esc(s.siteId)}"${d.site === s.siteId ? ' selected' : ''}>${esc(names(s))}（${s.totalCustomers || 0}）</option>`).join('');
    const tierOpts = [['all', '全部等级'], ['S', 'S 级'], ['A', 'A 级'], ['B', 'B 级'], ['C', 'C 级'], ['D', 'D 级']]
      .map(([v, l]) => `<option value="${v}"${d.tier === v ? ' selected' : ''}>${l}</option>`).join('');

    return `${radarCard}<section class="fid-master-card ms-table-card">
      <div class="ms-dir-toolbar">
        <div class="ms-dir-search-wrap">${icon('Search')}<input type="search" id="master-dir-search" class="fid-input" value="${esc(d.query)}" placeholder="一框搜索全团客户姓名、手机号、订单号、备注、标签或员工名…"></div>
        <select id="master-dir-site" class="fid-select" aria-label="按员工筛选">${siteOpts}</select>
        <select id="master-dir-tier" class="fid-select" aria-label="按客户等级筛选">${tierOpts}</select>
      </div>
      <div class="ms-dir-pills" role="group" aria-label="快捷筛选">${filterPills}</div>
      <div id="master-dir-results">${directoryResultsHTML()}</div>
    </section>`;
  }

  // ---- accounts: create, handover, reset, archive (disable), enable, destroy (remove) ----
  const ROLE = { agent: '员工', supervisor: '主管', admin: '管理员', tech: 'Tech 运维' };
  const PROBLEM = {
    'invalid-username': '登录名需为 3–32 位：小写字母、数字、点、下划线或连字符，并以字母或数字开头。', 'username-taken': '这个登录名已经有人使用。', 'invalid-name': '请填写显示名称（最多 60 个字）。',
    'invalid-password': '密码至少 8 位；留空则生成临时密码。', 'own-account': '不能在这里操作自己的账号。', forbidden: '当前账号不能执行这个操作。', 'unknown-user': '这个账号已不存在，请刷新后再试。',
    'unknown-site': '包含不存在的子站标识，请刷新后重试。',
    'limit-reached': '单个账号最多可绑定 20 个附加子站。',
    'version-conflict': '公共资产刚刚在别处被修改，请刷新后再保存。',
    'workspace-full': '工作区数量已达上限，无法再启动新的工作区。停用一位员工可以空出位置。', 'workspace-low-memory': '服务器的可用内存不足，暂时无法启动新的工作区。', 'workspace-busy': '这个工作区正在准备中，请稍后再试。',
    'workspace-exists': '这个登录名对应的工作区已经存在，请换一个登录名。', 'workspace-unavailable': '暂时无法创建或启动工作区，请稍后再试。',
  };
  const EMPLOYEE_NAME = '员工的登录名需为 3–32 位：小写字母、数字或连字符，并以字母或数字开头和结尾。';
  const problemText = (answer, role) => (role === 'agent' && answer.body.error === 'invalid-username' ? EMPLOYEE_NAME : PROBLEM[answer.body.error]) || (answer.status === 401 ? '登录已失效，请刷新页面后重新登录。' : '暂时无法完成，请稍后再试。');
  const label = username => {
    const user = state.users.find(candidate => candidate.username === username);
    return user ? `${user.name}（${user.username}）` : username;
  };
  function accountActs(account) {
    if (account.username === state.user.username) return '<span class="fid-master-quiet">当前账号</span>';
    if ((account.role || 'agent') !== 'agent' && state.user.role !== 'admin') return '<span class="fid-master-quiet">由管理员管理</span>';
    const id = esc(account.username);
    return ((account.role || 'agent') === 'agent' ? `<button type="button" class="link" data-master="bindSites" data-id="${id}">子站互联</button><button type="button" class="link" data-master="handover" data-id="${id}">过户交接</button>` : '')
      + `<button type="button" class="link" data-master="reset" data-id="${id}">重置密码</button>`
      + (account.disabled ? `<button type="button" class="link" data-master="enable" data-id="${id}">启用</button>` : `<button type="button" class="link" data-master="disable" data-id="${id}">停用封存</button>`)
      + ((account.role || 'agent') !== 'agent' || state.provisioned ? `<button type="button" class="link danger" data-master="remove" data-id="${id}">彻底销毁</button>` : '');
  }
  function adminSitesHTML() {
    if (state.loading) return '<p class="fid-master-note">正在读取…</p>';
    if (state.failed) return '<p class="fid-master-note">暂时无法读取员工账号列表，请稍后点击「刷新」。</p>';
    if (!state.sites.length) return '<p class="fid-master-note">还没有员工账号。</p>';
    const rowsHtml = state.sites.map(entry => guarded(() => siteRowHTML(entry), `<tr><td class="fid-master-who"><strong>${esc(entry.siteId || '')}</strong></td><td colspan="6" class="fid-master-quiet">数据读取异常</td></tr>`)).join('');
    return `<section class="fid-master-card ms-table-card">
      <div class="ms-card-toolbar">
        <div class="ms-card-title"><h2>${icon('UsersRound')}员工账号与独立工作区生命周期</h2><span>支持一机一号多 OpenWA 容器槽位配额、一键过户交接、重置密码、停用封存及彻底销毁</span></div>
        <div class="ms-bar-ops">
          ${state.waSlots.loaded ? `<button type="button" class="fid-btn slim" data-master="waSlotsGlobal">${icon('Server')}默认容器配额（${state.waSlots.defaultMaxSlots}）</button>` : ''}
          ${state.provisioned || state.user?.role === 'admin' ? `<button type="button" class="fid-btn blue slim" data-master="create">${icon('UserRoundPlus')}新建账号</button>` : ''}
        </div>
      </div>
      <div class="fid-table-scroll" tabindex="0" aria-label="员工账号生命周期表"><table class="fid-table fid-master-table"><thead><tr>${['员工', 'WhatsApp 状态', '客户数', '待我回复', '今日/逾期待办', '今日出站（网页占比）', '生命周期操作'].map(title => `<th scope="col">${title}</th>`).join('')}</tr></thead><tbody>${rowsHtml}</tbody></table></div>
    </section>`;
  }
  function managersHTML() {
    const list = state.users.filter(user => user.role !== 'agent');
    if (state.loading || state.failed || !list.length) return '';
    const body = list.map(user => `<tr><td class="fid-master-who"><strong>${esc(user.name)}</strong><small>${esc(user.username)}</small></td><td>${ROLE[user.role] || ''}</td><td>${user.disabled ? '<span class="fid-master-warn">已停用</span>' : user.mustChangePassword ? '使用临时密码' : '正常'}</td><td><div class="fid-master-acts">${accountActs(user)}</div></td></tr>`).join('');
    return `<section class="fid-master-card ms-table-card">
      <div class="ms-card-toolbar"><div class="ms-card-title"><h2>${icon('ShieldCheck')}主管、运维与管理员账号</h2><span>主管负责全团只读巡检与业务资产；Tech 运维专管 AI 与系统配置（不可看业务聊天）；管理员可统筹全部角色</span></div></div>
      <div class="fid-table-scroll" tabindex="0" aria-label="主管与管理员账号表格"><table class="fid-table fid-master-table fid-master-accounts"><thead><tr>${['账号', '类型', '状态', '操作'].map(title => `<th scope="col">${title}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>
    </section>`;
  }

  function showDialog(title, body, footer) {
    const box = $('#dialog');
    $('#dialog-content').innerHTML = `<div class="modal-head"><h2>${esc(title)}</h2><button type="button" class="icon-button" data-master="close" aria-label="关闭弹窗">${icon('X')}</button></div><div class="modal-body fid-master-dialog">${body}</div><div class="modal-footer">${footer}</div>`;
    paintIcons(box);
    if (!box.open) box.showModal();
  }
  function closeDialog() {
    const dlg = $('#dialog'), toast = $('#toast');
    if (toast && toast.parentElement === dlg) document.body.append(toast);
    if (dlg.open) dlg.close();
    $('#dialog-content').innerHTML = '';
  }
  function say(text) {
    const toast = $('#toast'), dlg = $('#dialog'), host = dlg?.open ? dlg : document.body;
    if (toast.parentElement !== host) host.append(toast);
    toast.textContent = text;
    toast.classList.add('show');
    clearTimeout(say.timer);
    say.timer = setTimeout(() => toast.classList.remove('show'), 2800);
  }
  function setDialogProblem(text) {
    const el = $('#dialog .fid-master-problem');
    if (!el) return say(text);
    el.textContent = text;
    el.hidden = !text;
  }
  const askFirst = (title, text, word, action, username, note = '') => showDialog(title, `<p>${esc(text)}</p>${note ? `<p class="fid-master-tip">${esc(note)}</p>` : ''}`, `<button type="button" class="fid-btn" data-master="close">取消</button><button type="button" class="fid-btn blue" data-master="${action}" data-id="${esc(username)}">${word}</button>`);
  const secretHTML = password => `<div class="fid-master-secret"><span>初始临时密码</span><input id="master-secret" readonly value="${esc(password)}" aria-label="初始临时密码"><button type="button" class="fid-btn" data-master="copy">复制</button></div><p class="fid-master-quiet">密码只显示这一次。接手人首次登录时必须修改为自己的密码。</p>`;
  const DONE = '<button type="button" class="fid-btn blue" data-master="close">完成</button>';
  const SHORT_LEAVE_TIP = '提示：若仅短期请假需由同事临时兼看两个子站，无需过户，请让同事使用浏览器「无痕窗口」或独立浏览器 Profile 登录第二个账号，避免同域名会话 Cookie 互顶。';

  function createForm(problem = '', values = {}) {
    const isAdmin = state.user?.role === 'admin';
    const picked = values.role || (state.provisioned ? 'agent' : 'supervisor');
    const kind = state.provisioned
      ? (isAdmin
        ? `<fieldset class="fid-master-kinds"><legend>类型</legend>
            <label><input type="radio" name="role" value="agent" ${picked === 'agent' ? 'checked' : ''}>员工：独立工作区 + WhatsApp 号码</label>
            <label><input type="radio" name="role" value="supervisor" ${picked === 'supervisor' ? 'checked' : ''}>主管：只读查看全部员工，并可管理账号与公共资产</label>
            <label><input type="radio" name="role" value="tech" ${picked === 'tech' ? 'checked' : ''}>Tech 运维：专管 AI 全局配置与系统/引擎监控（不可访问客户与聊天数据）</label>
          </fieldset>`
        : '<p class="fid-master-kind">类型：员工（独立工作区 + WhatsApp 号码）</p><input type="hidden" name="role" value="agent">')
      : (isAdmin
        ? `<fieldset class="fid-master-kinds"><legend>类型</legend>
            <label><input type="radio" name="role" value="supervisor" ${picked === 'tech' ? '' : 'checked'}>主管：只读查看全部员工，并可管理账号与公共资产</label>
            <label><input type="radio" name="role" value="tech" ${picked === 'tech' ? 'checked' : ''}>Tech 运维：专管 AI 全局配置与系统/引擎监控（不可访问客户与聊天数据）</label>
          </fieldset>`
        : '<p class="fid-master-kind">类型：主管（只读查看全部员工，并可管理账号与公共资产）</p><input type="hidden" name="role" value="supervisor">');
    showDialog('新建账号', `<form id="master-create" class="fid-master-form" novalidate>
        ${kind}
        <label class="field">登录名<input name="username" autocomplete="off" autocapitalize="none" spellcheck="false" value="${esc(values.username)}"></label>
        <label class="field">显示名称<input name="name" autocomplete="off" value="${esc(values.name)}"></label>
        <label class="field">密码<input name="password" type="password" autocomplete="new-password" placeholder="留空则生成临时密码"></label>
        <p class="fid-master-problem" role="alert" ${problem ? '' : 'hidden'}>${esc(problem)}</p>
      </form>`, '<button type="button" class="fid-btn" data-master="close">取消</button><button type="submit" form="master-create" class="fid-btn blue">创建</button>');
    $('#master-create [name="username"]').focus();
  }
  async function createAccount(form) {
    const values = { role: form.elements.role?.value || (state.provisioned ? 'agent' : 'supervisor'), username: form.elements.username.value.trim().toLowerCase(), name: form.elements.name.value.trim(), password: form.elements.password.value };
    for (const button of $('#dialog').querySelectorAll('button')) button.disabled = true;
    const answer = await post('/api/auth/users', values);
    if (answer.status !== 200) return createForm(problemText(answer, values.role), values);
    const made = answer.body.user;
    showDialog('账号已创建', `<p>登录名：<strong>${esc(made.username)}</strong>（${esc(made.name)}，${ROLE[made.role] || ''}）</p>${answer.body.password ? secretHTML(answer.body.password) : '<p class="fid-master-quiet">请使用刚才填写的密码登录。</p>'}${made.role === 'agent' ? `<p id="master-workspace" data-id="${esc(made.username)}" role="status">${esc(workspaceText('starting'))}</p>` : ''}`, DONE);
    load();
  }
  function bindSitesForm(username, problem = '') {
    const acc = state.users.find(u => u.username === username);
    if (!acc || acc.role !== 'agent') return say('仅支持为员工账号配置子站双向互联。');
    const primary = String(acc.site || '').trim().toLowerCase();
    const connectedExtra = Array.isArray(acc.extraSites) ? acc.extraSites.map(s => String(s).toLowerCase()).filter(s => s && s !== primary) : [];
    const connectedSet = new Set(connectedExtra);
    const directSet = new Set();
    if (Array.isArray(state.siteLinks) && state.siteLinks.length) {
      for (const pair of state.siteLinks) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        const a = String(pair[0] || '').toLowerCase(), b = String(pair[1] || '').toLowerCase();
        if (a === primary && b && b !== primary) directSet.add(b);
        else if (b === primary && a && a !== primary) directSet.add(a);
      }
    } else {
      for (const s of connectedExtra) directSet.add(s);
    }
    const allCandidates = [...new Set([
      ...(Array.isArray(state.availableSites) ? state.availableSites : []),
      ...state.sites.map(s => s.siteId),
      ...state.users.map(u => u.site).filter(Boolean),
    ].map(s => String(s || '').trim().toLowerCase()).filter(s => s && s !== primary && s !== 'master'))].sort();

    const rowsHtml = allCandidates.length
      ? allCandidates.map(sid => {
          const siteInfo = state.sites.find(s => s.siteId === sid);
          const ownerLabel = siteInfo ? names(siteInfo) : (state.users.find(u => u.site === sid)?.name || sid);
          const waCount = siteInfo ? `${siteInfo.waOnline || 0}/${siteInfo.waTotal || 0} 号在线` : '独立子站';
          const isDirect = directSet.has(sid);
          const isIndirect = !isDirect && connectedSet.has(sid);
          const checked = isDirect ? ' checked' : '';
          const edgeTag = isDirect
            ? '<span class="ms-slot-pill" style="display:inline-flex;align-items:center;white-space:nowrap;margin-left:4px;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:600;background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe;">直接连边</span>'
            : (isIndirect ? '<span class="ms-slot-pill" style="display:inline-flex;align-items:center;white-space:nowrap;margin-left:4px;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:600;background:#fef3c7;color:#92400e;border:1px solid #fde68a;">传递互通</span>' : '');
          return `<label class="ms-slot-row" style="cursor:pointer;gap:10px;">
            <span class="ms-slot-row-left" style="gap:8px;">
              <input type="checkbox" name="extraSites" value="${esc(sid)}"${checked}>
              <strong>${esc(ownerLabel)}</strong>
              <code>${esc(sid)}</code>${edgeTag}
            </span>
            <span class="fid-master-quiet">${esc(waCount)}</span>
          </label>`;
        }).join('')
      : '<p class="fid-master-quiet">暂无其他可关联的子站（先新建其他子站后即可勾选建立双向连边）。</p>';

    const groupSummary = [primary || '—', ...connectedExtra].join(' ↔ ');
    showDialog(`子站双向互联 · ${acc.name}（${acc.username}）`, `<form id="master-bind-sites" class="fid-master-form" data-id="${esc(acc.username)}" novalidate>
      <p>子站关联按<strong>无向图连边</strong>生效（<code>账号A ↔ 子站A ↔ 子站B ↔ 账号B</code>）：任一侧勾选建立连边后，同一连通组内的全部子站在移动端收件箱、APNs 推送与 CRM（客户/订单/待办/邮件）上<strong>全链路对称互通</strong>；各子站容器与代理出口仍保持独立。</p>
      <p class="fid-master-quiet">当前连通互通组（共 <strong>${1 + connectedExtra.length}</strong> 站）：<code>${esc(groupSummary)}</code></p>
      <div class="ms-slot-list" style="max-height:280px;overflow:auto;">${rowsHtml}</div>
      <p class="fid-master-tip">勾选/取消仅调整与 <code>${esc(primary)}</code> 直接相连的边；若某子站标为「传递互通」，说明通过其他中间子站连通。停用任意账号仅禁登，不会关闭共享子站容器。</p>
      <p class="fid-master-problem" role="alert" ${problem ? '' : 'hidden'}>${esc(problem)}</p>
    </form>`, '<button type="button" class="fid-btn" data-master="close">取消</button><button type="submit" form="master-bind-sites" class="fid-btn blue">保存互联关系</button>');
  }
  async function saveBindSites(form) {
    const username = form.dataset.id;
    const extraSites = [...form.querySelectorAll('input[name="extraSites"]:checked')].map(el => el.value);
    for (const button of $('#dialog').querySelectorAll('button')) button.disabled = true;
    const answer = await post('/api/auth/users/sites', { username, extraSites });
    if (answer.status !== 200) return bindSitesForm(username, problemText(answer));
    closeDialog();
    const total = (answer.body?.user?.sites || []).length || (1 + extraSites.length);
    say(`已更新「${label(username)}」的子站双向互联（当前连通组共 ${total} 个子站，双向对称实时生效）。`);
    load();
  }
  function handoverForm(username, problem = '', values = {}) {
    const acc = state.users.find(u => u.username === username) || { username, name: username, site: '' };
    showDialog('账号一键过户交接', `<form id="master-handover" class="fid-master-form" data-id="${esc(username)}" novalidate>
        <p>将「<strong>${esc(label(username))}</strong>」过户给接手人：立即踢出原员工登录会话并重置为首次需改密的初始密码；原有客户数据${acc.site ? `（子站 <code>${esc(acc.site)}</code>）` : ''}与在线 WhatsApp 容器零中断完整继承。</p>
        <label class="field">接手人显示名称<input name="name" required maxlength="60" autocomplete="off" placeholder="例如：小陈（接手北美一组）" value="${esc(values.name || '')}"></label>
        <label class="field">新登录名（选填，留空沿用「${esc(username)}」）<input name="newUsername" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="如：xiaochen" value="${esc(values.newUsername || '')}"></label>
        <label class="field">新初始密码（选填，留空自动生成临时密码）<input name="password" type="password" autocomplete="new-password" placeholder="至少 8 位；留空自动生成"></label>
        <p class="fid-master-tip">${esc(SHORT_LEAVE_TIP)}</p>
        <p class="fid-master-problem" role="alert" ${problem ? '' : 'hidden'}>${esc(problem)}</p>
      </form>`, '<button type="button" class="fid-btn" data-master="close">取消</button><button type="submit" form="master-handover" class="fid-btn blue">确认过户</button>');
    $('#master-handover [name="name"]').focus();
  }
  async function handoverAccount(form) {
    const username = form.dataset.id;
    const values = {
      username,
      name: form.elements.name.value.trim(),
      ...(form.elements.newUsername.value.trim() ? { newUsername: form.elements.newUsername.value.trim().toLowerCase() } : {}),
      ...(form.elements.password.value ? { password: form.elements.password.value } : {}),
    };
    if (!values.name) return handoverForm(username, '请填写接手人显示名称。', values);
    for (const button of $('#dialog').querySelectorAll('button')) button.disabled = true;
    const answer = await post('/api/auth/users/handover', values);
    if (answer.status !== 200) return handoverForm(username, problemText(answer), values);
    const done = answer.body.user;
    showDialog('过户交接完成', `<p>新登录名：<strong>${esc(done.username)}</strong>（${esc(done.name)}）${done.site ? `，已无缝继承子站 <code>${esc(done.site)}</code> 与在线号码。` : '。'}原员工全部登录会话已立即失效。</p>${secretHTML(answer.body.password)}`, DONE);
    load();
  }
  async function resetAccount(username) {
    const asking = $('#dialog').open ? $('#dialog-content').firstElementChild : null;
    for (const button of $('#dialog').querySelectorAll('button')) button.disabled = true;
    const answer = await post('/api/auth/users/reset', { username });
    if (asking && !asking.isConnected && $('#dialog').open) {
      say(answer.status === 200 ? '密码已重置' : problemText(answer));
      return load();
    }
    if (answer.status !== 200) return showDialog('重置密码', `<p>${esc(problemText(answer))}</p>`, DONE);
    showDialog('密码已重置', `<p>登录名：<strong>${esc(username)}</strong></p>${secretHTML(answer.body.password)}`, DONE);
    load();
  }
  const stops = username => state.provisioned && state.sites.some(entry => entry.employees.some(e => e.username === username) && entry.employees.every(e => e.disabled || e.username === username));
  async function switchAccount(username, on) {
    const asking = $('#dialog').open ? $('#dialog-content').firstElementChild : null;
    for (const button of $('#dialog').querySelectorAll('button')) button.disabled = true;
    if (!on && $('#dialog [data-master="disableDo"]')) $('#dialog [data-master="disableDo"]').textContent = '正在封存…';
    const answer = await post(on ? '/api/auth/users/enable' : '/api/auth/users/disable', { username });
    if (asking?.isConnected) closeDialog();
    const also = { starting: '，工作区正在启动', stopped: '，工作区已停机封存（数据完整保留）', running: '，但工作区没能停止' }[answer.body.workspace] || '';
    say(answer.status === 200 ? (on ? '账号已启用' : '账号已停用封存') + also : problemText(answer));
    load();
  }
  async function waSlotsRequest(method, sub = '', body = null) {
    try {
      const res = await fetch('/api/auth/wa-slots' + sub, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
      let json = {};
      try { json = await res.json(); } catch {}
      return { status: res.status, body: json };
    } catch {
      return { status: 0, body: {} };
    }
  }
  async function reloadWaSlots() {
    const res = await waSlotsRequest('GET', '');
    if (res.status === 200 && res.body) {
      state.waSlots = {
        loaded: true,
        provisioned: Boolean(res.body.provisioned),
        defaultMaxSlots: Number(res.body.defaultMaxSlots || 2),
        sites: rows(res.body.sites),
        room: res.body.room || null,
      };
    }
    return state.waSlots;
  }
  function waSlotsGlobalDialog() {
    const cur = state.waSlots.defaultMaxSlots || 2;
    const rm = state.waSlots.room;
    const roomTip = rm ? `当前宿主机 OpenWA 容器：运行 ${rm.runningOpenwa} / 上限 ${rm.maxOpenwa}，可用内存 ${Math.round((rm.freeMb || 0) / 102.4) / 10} GB。` : '';
    showDialog('全站默认独立容器配额', `<form id="master-wa-slots-global" class="fid-master-form" novalidate>
      <p>每位客服在配额范围内，点击「扫码绑定」新增 WhatsApp 号码时会自动创建并启动独立的 OpenWA 容器（一机一号隔离，降低风控关联）。${roomTip ? '<br>' + esc(roomTip) : ''}</p>
      <label class="field">默认单客服最大独立容器数（1–8）<input type="number" name="defaultMaxSlots" min="1" max="8" required value="${cur}"></label>
      <p class="fid-master-problem" role="alert" hidden></p>
    </form>`, '<button type="button" class="fid-btn" data-master="close">取消</button><button type="submit" form="master-wa-slots-global" class="fid-btn blue">保存默认配额</button>');
  }
  function waSlotsDialog(siteId) {
    const rec = state.waSlots.sites.find(s => s.siteId === siteId);
    if (!rec) return say('未找到该子站的容器槽位信息，请先刷新。');
    const rm = state.waSlots.room;
    const listHtml = (rec.slots || []).map(s => {
      const tone = s.state === 'ready' ? 'on' : s.state === 'starting' ? 'warn' : s.state === 'failed' ? 'danger' : 'muted';
      const stTxt = { ready: '运行中', starting: '启动中…', stopping: '停止中', stopped: '已停机', failed: '异常', missing: '未创建' }[s.state] || s.state;
      const accTxt = s.accountCount > 0 ? `已绑 ${s.accountCount} 个号${s.shared ? '（历史共容）' : ''}` : '空闲（0 号）';
      const delBtn = !s.primary && state.waSlots.provisioned && !['starting', 'stopping', 'removing'].includes(s.state)
        ? `<button type="button" class="fid-btn danger slim" data-master="waSlotRemove" data-id="${esc(siteId)}" data-slot="${esc(s.slot)}">销毁此容器</button>`
        : (s.primary ? '<span class="fid-master-quiet">主容器</span>' : '');
      return `<div class="ms-slot-row">
        <div class="ms-slot-row-left">
          <strong>${s.primary ? '主容器 #1' : `独立容器 #${s.slotNum} (${esc(s.slot)})`}</strong>
          <span class="fid-master-badge is-${tone}">${esc(stTxt)}</span>
          <span class="fid-master-quiet">${esc(accTxt)}</span>
        </div>
        <div>${delBtn}</div>
      </div>`;
    }).join('');
    const canAdd = state.waSlots.provisioned && rec.canCreate;
    showDialog(`独立容器槽位管理 · ${siteId}`, `
      <form id="master-wa-slots-site" class="ms-slot-quota-bar" data-site="${esc(siteId)}" novalidate>
        <label>单客服容器上限（1–8；留空继承默认 ${state.waSlots.defaultMaxSlots}）
          <input type="number" name="maxSlots" class="fid-input" min="1" max="8" placeholder="默认 ${state.waSlots.defaultMaxSlots}" value="${rec.isCustomQuota ? rec.maxSlots : ''}">
        </label>
        <button type="submit" class="fid-btn blue slim">保存配额</button>
        ${canAdd ? `<button type="button" class="fid-btn slim" data-master="waSlotAdd" data-id="${esc(siteId)}">${icon('Plus')}预建新独立容器</button>` : ''}
      </form>
      <p class="fid-master-quiet" style="margin-top:8px">已用槽位：<strong>${rec.usedSlots} / ${rec.maxSlots}</strong>${rm ? ` · 主机 OpenWA 总容器 ${rm.runningOpenwa}/${rm.maxOpenwa}` : ''}</p>
      <div class="ms-slot-list">${listHtml}</div>
      <p class="fid-master-problem" role="alert" hidden></p>
    `, '<button type="button" class="fid-btn" data-master="close">关闭</button>');
  }

  function removeForm(username, problem = '') {
    const account = state.users.find(user => user.username === username) || { username, role: 'agent' };
    const shared = state.sites.some(entry => entry.employees.length > 1 && entry.employees.some(e => e.username === username));
    const text = account.role !== 'agent' ? `彻底销毁「${label(username)}」的账号？账号会被永久删除，无法恢复。`
      : shared ? `彻底销毁「${label(username)}」的账号？账号会被永久删除。工作区还有其他员工账号，会保留。`
        : `彻底销毁「${label(username)}」的账号与容器？账号、工作区、WhatsApp 连接（手机也会退出）以及全部客户、聊天记录与媒体文件将被永久清除且无法恢复！若仅需离职交接请用「过户交接」，若需保留历史请改用「停用封存」。`;
    showDialog('彻底销毁账号与容器', `<form id="master-remove" class="fid-master-form" data-id="${esc(username)}" novalidate>
        <p>${esc(text)}</p>
        <label class="field">请输入目标登录名「${esc(username)}」确认彻底销毁<input name="confirm" autocomplete="off" autocapitalize="none" spellcheck="false"></label>
        <p class="fid-master-tip">${esc(SHORT_LEAVE_TIP)}</p>
        <p class="fid-master-problem" role="alert" ${problem ? '' : 'hidden'}>${esc(problem)}</p>
      </form>`, '<button type="button" class="fid-btn" data-master="close">取消</button><button type="submit" form="master-remove" class="fid-btn danger">彻底销毁</button>');
    $('#master-remove [name="confirm"]').focus();
  }
  const REMOVE_PROBLEM = { 'workspace-busy': '这个工作区正在准备或停止中，请稍后再试。', 'workspace-unavailable': '暂时无法销毁工作区，请稍后再试。' };
  const NOT_SIGNED_OUT = 'WhatsApp 号码没能在手机上自动退出：如果这位员工绑定过号码，请在手机 WhatsApp 的「设置 → 已关联的设备」中把它移除。';
  async function removeAccount(form) {
    const username = form.dataset.id;
    if (form.elements.confirm.value.trim().toLowerCase() !== username) return removeForm(username, '输入的登录名不一致。');
    const asking = $('#dialog-content').firstElementChild;
    for (const button of $('#dialog').querySelectorAll('button')) button.disabled = true;
    $('#dialog [type="submit"]').textContent = '正在销毁…';
    const answer = await post('/api/auth/users/remove', { username });
    const phone = answer.status === 200 && answer.body.phone === 'not-signed-out';
    if (phone && (asking.isConnected || !$('#dialog').open)) showDialog('账号已删除', `<p>账号已删除。${NOT_SIGNED_OUT}</p>`, DONE);
    else if (!asking.isConnected) say(phone ? '账号已销毁。' + NOT_SIGNED_OUT : answer.status === 200 ? '账号已彻底销毁' : problemText(answer));
    else if (answer.status !== 200) removeForm(username, REMOVE_PROBLEM[answer.body.error] || problemText(answer));
    else {
      closeDialog();
      say('账号与容器已彻底销毁');
    }
    load();
  }

  // ---- team shared public assets (stored in site-master.db via /api/site/shared) ----
  const CURRENCIES = [['USD', '美元'], ['EUR', '欧元'], ['CNY', '人民币'], ['GBP', '英镑'], ['HKD', '港币'], ['AUD', '澳元'], ['CAD', '加元'], ['MXN', '墨西哥比索'], ['BRL', '巴西雷亚尔'], ['AED', '阿联酋迪拉姆']];
  const TAG_COLORS = [['blue', '蓝'], ['purple', '紫'], ['jade', '青'], ['gold', '金'], ['peach', '橙'], ['slate', '灰']];
  async function saveShared(setObj, okMsg, { inDialog = false } = {}) {
    if (state.sharedBusy) return false;
    state.sharedBusy = true;
    const buttons = inDialog ? [...$('#dialog').querySelectorAll('button')] : [];
    for (const button of buttons) button.disabled = true;
    try {
      const res = await sharedWrite('PUT', { baseVersion: state.shared.version, set: setObj });
      if (res.status !== 200) {
        const msg = problemText(res);
        if (inDialog) setDialogProblem(msg);
        else say(msg);
        await load(true);
        return false;
      }
      state.shared.version = res.body.version;
      if (Object.hasOwn(setObj, 'sharedPriceList')) state.shared.priceList = setObj.sharedPriceList;
      if (Object.hasOwn(setObj, 'sharedQuickReplies')) state.shared.quickReplies = setObj.sharedQuickReplies;
      if (Object.hasOwn(setObj, 'sharedTagGroups')) state.shared.tagGroups = setObj.sharedTagGroups;
      if (Object.hasOwn(setObj, 'sharedPersonas')) {
        state.shared.personas = rows(setObj.sharedPersonas?.list);
        state.shared.defaultPersona = typeof setObj.sharedPersonas?.defaultId === 'string' ? setObj.sharedPersonas.defaultId : (state.shared.personas[0]?.id || '');
      }
      if (inDialog) closeDialog();
      say(okMsg);
      render();
      return true;
    } finally {
      state.sharedBusy = false;
      for (const button of buttons) if (button.isConnected) button.disabled = false;
    }
  }
  function sharedPriceExportCsv() {
    const pl = state.shared.priceList;
    if (!pl || !Array.isArray(pl.rows) || !pl.rows.length) return;
    const cols = pl.columns || { code: '简称', name: '', spec: '', prices: [] };
    const heads = [cols.code || '简称', ...(cols.name ? [cols.name] : []), ...(cols.spec ? [cols.spec] : []), ...(Array.isArray(cols.prices) ? cols.prices : [])];
    const cell = v => { const s = String(v ?? ''); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const lines = [heads.map(cell).join(',')];
    for (const r of pl.rows) {
      const vals = [r.code, ...(cols.name ? [r.name] : []), ...(cols.spec ? [r.spec] : []), ...(Array.isArray(r.prices) ? r.prices : [])];
      lines.push(vals.map(cell).join(','));
    }
    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url;
    a.download = (String(pl.file || 'team-price-list').replace(/\.[^.]+$/, '') || 'team-price-list') + '.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  }
  function sharedPriceImportDialog() {
    const candidates = state.sites.filter(s => s.priceListSummary && s.priceListSummary.rows > 0);
    if (!candidates.length) return say('当前没有检测到包含个人价格表的员工子站。');
    const items = candidates.map(s => {
      const sum = s.priceListSummary;
      return `<li class="fid-master-import-row">
        <div><strong>${esc(names(s))}（${esc(s.siteId)}）</strong><small>${esc(sum.file || '个人价格表')} · ${sum.rows} 行${sum.currency ? ` · ${esc(sum.currency)}` : ''}</small></div>
        <button type="button" class="fid-btn blue slim" data-master="sharedPriceImportDo" data-id="${esc(s.siteId)}">导入为团队标准表</button>
      </li>`;
    }).join('');
    showDialog('从现有子站导入团队标准价格表', `<p>选择一个员工子站的个人价格表，直接复制为全团只读共享的「团队标准价格表」（不会修改该子站原有数据）。</p>
      <ul class="fid-master-import-list">${items}</ul>
      <p class="fid-master-problem" role="alert" hidden></p>`,
      '<button type="button" class="fid-btn" data-master="close">关闭</button>');
  }
  async function handleSharedPriceFile(file) {
    if (!file || !window.WA_PRICE_FILE) return;
    if (file.size > window.WA_PRICE_FILE.LIMITS.bytes) return say('文件超过 5 MB，无法上传。');
    let parsed;
    try {
      parsed = await window.WA_PRICE_FILE.read(new Uint8Array(await file.arrayBuffer()));
    } catch {
      return say('无法读取价格表文件，请上传标准 .xlsx 或 CSV 文件。');
    }
    state.pendingPrice = { file: String(file.name || '').slice(0, 120), columns: parsed.columns, rows: parsed.rows };
    const sampleRows = parsed.rows.slice(0, 5);
    const heads = [parsed.columns.code || '简称', ...(parsed.columns.name ? [parsed.columns.name] : []), ...(parsed.columns.spec ? [parsed.columns.spec] : []), ...parsed.columns.prices];
    const body = sampleRows.map(r => `<tr>${[r.code, ...(parsed.columns.name ? [r.name] : []), ...(parsed.columns.spec ? [r.spec] : []), ...r.prices].map(v => `<td>${esc(v || '—')}</td>`).join('')}</tr>`).join('');
    showDialog('发布团队标准价格表', `<p>文件：<strong>${esc(state.pendingPrice.file)}</strong>，共 <strong>${parsed.rows.length}</strong> 个产品。</p>
      <label class="field" style="margin:10px 0">统一币种<select id="master-price-currency" class="fid-select"><option value="USD" selected>USD 美元</option><option value="">不显示币种</option>${CURRENCIES.filter(([c]) => c !== 'USD').map(([c, l]) => `<option value="${c}">${c} ${l}</option>`).join('')}</select></label>
      <div class="fid-table-scroll"><table class="fid-table"><thead><tr>${heads.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>
      <p class="fid-master-quiet" style="margin-top:8px">发布后所有子站在「报价」弹窗中自动同步生效，不覆盖员工个人上传的价格表。</p>
      <p class="fid-master-problem" role="alert" hidden></p>`,
      '<button type="button" class="fid-btn" data-master="close">取消</button><button type="button" class="fid-btn blue" data-master="sharedPriceCommit">确认发布</button>');
  }
  function sharedGroupForm(id = '', problem = '') {
    const g = state.shared.tagGroups.find(x => x.id === id);
    showDialog(g ? '编辑标准标签组' : '新增标准标签组', `<form id="master-shared-group" class="fid-master-form" data-id="${esc(id)}" novalidate>
      <label class="field">分组名称<input name="name" required maxlength="20" value="${esc(g?.name || '')}" placeholder="例如：客户意向阶段"></label>
      <p class="fid-master-problem" role="alert" ${problem ? '' : 'hidden'}>${esc(problem)}</p>
    </form>`, '<button type="button" class="fid-btn" data-master="close">取消</button><button type="submit" form="master-shared-group" class="fid-btn blue">保存</button>');
  }
  function sharedTagForm(groupId, problem = '') {
    const g = state.shared.tagGroups.find(x => x.id === groupId);
    if (!g) return;
    showDialog(`新增标准标签 · ${g.name}`, `<form id="master-shared-tag" class="fid-master-form" data-group="${esc(groupId)}" novalidate>
      <label class="field">标签名称<input name="name" required maxlength="24" placeholder="例如：高意向大客"></label>
      <label class="field">颜色<select name="color" class="fid-select">${TAG_COLORS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></label>
      <p class="fid-master-problem" role="alert" ${problem ? '' : 'hidden'}>${esc(problem)}</p>
    </form>`, '<button type="button" class="fid-btn" data-master="close">取消</button><button type="submit" form="master-shared-tag" class="fid-btn blue">添加</button>');
  }
  const MASTER_PERSONA_TEMPLATE = ['我是谁：', '我提供什么：', '产品详情与政策（具体报价请用「报价」选择）：', '优势与案例：', '沟通目标（例如：弄清需求、给出报价、约电话）：', '语气：', '需要避免的说法或承诺：', '参考回复（可选）：'].join('\n');
  function sharedPersonaForm(id = '', problem = '') {
    const item = state.shared.personas.find(p => p.id === id);
    if (!item && state.shared.personas.length >= 20) return say('全站通用人设最多可建 20 个。');
    showDialog(item ? '编辑全站通用人设' : '新增全站通用人设', `<form id="master-shared-persona" class="fid-master-form" data-id="${esc(id)}" novalidate>
      <label class="field">人设名称<input name="name" required maxlength="30" value="${esc(item?.name || '')}" placeholder="例如：外贸顾问 / 品牌客服"></label>
      <label class="field">人设内容<textarea name="text" rows="12" required maxlength="4000" placeholder="全站子站默认通用的人设提示词">${esc(item ? item.text : MASTER_PERSONA_TEMPLATE)}</textarea></label>
      <p class="fid-master-quiet">保存后全站所有子站「AI 改写」自动生效；个别子站可在「AI 能力」中添加个人人设进行覆盖。</p>
      <p class="fid-master-problem" role="alert" ${problem ? '' : 'hidden'}>${esc(problem)}</p>
    </form>`, '<button type="button" class="fid-btn" data-master="close">取消</button><button type="submit" form="master-shared-persona" class="fid-btn blue">保存并同步</button>');
  }
  function sharedPersonaImportDialog() {
    const candidates = state.sites.filter(s => s.personasSummary && s.personasSummary.count > 0);
    if (!candidates.length) return say('当前没有检测到包含个人人设的员工子站。');
    const items = candidates.map(s => {
      const sum = s.personasSummary;
      return `<li class="fid-master-import-row">
        <div><strong>${esc(names(s))}（${esc(s.siteId)}）</strong><small>${sum.count} 个人设：${esc((sum.names || []).join('、'))}</small></div>
        <button type="button" class="fid-btn blue slim" data-master="sharedPersonaImportDo" data-id="${esc(s.siteId)}">导入为全站通用人设</button>
      </li>`;
    }).join('');
    showDialog('从现有子站导入全站通用人设', `<p>选择一个员工子站的 AI 人设，直接复制发布为全站通用人设（所有子站默认生效，子站仍可单独覆盖）。</p>
      <ul class="fid-master-import-list">${items}</ul>
      <p class="fid-master-problem" role="alert" hidden></p>`,
      '<button type="button" class="fid-btn" data-master="close">关闭</button>');
  }
  function sharedHTML() {
    const pl = state.shared.priceList, groups = state.shared.tagGroups, personas = state.shared.personas;
    const plCount = Array.isArray(pl?.rows) ? pl.rows.length : 0;
    const cat = state.catalog || null;
    const catCount = Number(cat?.itemCount || (Array.isArray(cat?.items) ? cat.items.length : 0));
    const hasSubsitePersonas = state.sites.some(s => s.personasSummary && s.personasSummary.count > 0);
    const priceSection = `<section class="fid-master-card">
      <div class="fid-master-card-head">
        <div><h2>${icon('FileText')}独立站实时报价快照（只读真源）</h2><p>商品售价、库存、运费档位、Shipping &amp; Customs Protection、满赠与公开优惠码均自动从独立站 / HQ 拉取，全站子站「报价」弹窗与 AI 助手实时消费，无需手工上传 Excel。</p></div>
        <div class="fid-master-card-ops">
          <button type="button" class="fid-btn blue slim" data-master="catalogSyncNow"${state.catalogSyncing ? ' disabled' : ''}>${icon('RefreshCw')}${state.catalogSyncing ? '同步中…' : '立即同步最新报价'}</button>
          ${pl ? `<button type="button" class="fid-btn slim" data-master="sharedPriceDelete">${icon('Trash2')}清理旧手工表 (${plCount})</button>` : ''}
        </div>
      </div>
      ${cat?.available
        ? `<p class="fid-master-quiet">当前快照版本：<code>${esc(cat.snapshotVersion || '—')}</code> · 共 <strong>${catCount}</strong> 个在售商品（${esc(cat.currency || 'USD')}） · ${(cat.shippingRules || []).length} 套运费 · ${(cat.giftRules || []).length} 档满赠 · ${(cat.couponPresets || []).length} 个公开优惠码 · 同步于 ${esc(fullDate(cat.syncedAt))}${cat.stale ? ' · <strong style="color:#b45309">快照已超 24 小时，建议刷新</strong>' : ''}${cat.lastError ? ` · <span style="color:#be123c">上次检查异常：${esc(cat.lastError)}</span>` : ''}</p>`
        : `<p class="fid-master-quiet">尚未拉取到独立站报价快照，点击右上角「立即同步最新报价」即可拉取。${cat?.lastError ? `（${esc(cat.lastError)}）` : ''}</p>`}
    </section>`;
    const personaRows = personas.map(p => `<tr><td><strong>${esc(p.name)}</strong></td><td><span class="fid-ai-persona-text">${esc(String(p.text || '').replace(/\s+/g, ' ').slice(0, 140))}</span></td><td>${p.id === state.shared.defaultPersona ? '<span class="lc-pill ok">默认</span>' : `<button type="button" class="fid-btn slim" data-master="sharedPersonaDefault" data-id="${esc(p.id)}">设为默认</button>`}</td><td><button type="button" class="link" data-master="sharedPersonaEdit" data-id="${esc(p.id)}">编辑</button> <button type="button" class="link danger" data-master="sharedPersonaDelete" data-id="${esc(p.id)}">删除</button></td></tr>`).join('');
    const personaSection = `<section class="fid-master-card">
      <div class="fid-master-card-head">
        <div><h2>${icon('Sparkles')}全站通用 AI 人设</h2><p>存储在主站，全站所有子站「AI 改写」默认自动生效；也可由技术运维在「Tech Ops」中统一维护。</p></div>
        <div class="fid-master-card-ops">
          <button type="button" class="fid-btn blue slim" data-master="sharedPersonaAdd">${icon('Plus')}新增通用人设</button>
          ${hasSubsitePersonas ? `<button type="button" class="fid-btn tint slim" data-master="sharedPersonaImport">${icon('Copy')}从现有子站导入</button>` : ''}
        </div>
      </div>
      ${personas.length ? `<div class="fid-table-scroll"><table class="fid-table"><thead><tr><th>名称</th><th>人设内容</th><th>默认</th><th>操作</th></tr></thead><tbody>${personaRows}</tbody></table></div>` : '<p class="fid-master-quiet">尚未发布全站通用 AI 人设。</p>'}
    </section>`;
    const groupCards = groups.map(g => `<div class="fid-master-tag-group">
      <div class="fid-master-tag-head"><strong>${esc(g.name)}</strong><small>ID: ${esc(g.id)}</small><div><button type="button" class="link" data-master="sharedTagAdd" data-id="${esc(g.id)}">+ 添加标签</button> <button type="button" class="link" data-master="sharedGroupEdit" data-id="${esc(g.id)}">改名</button> <button type="button" class="link danger" data-master="sharedGroupDelete" data-id="${esc(g.id)}">删除分组</button></div></div>
      <div class="fid-master-tag-pills">${rows(g.tags).map(t => `<span class="tag ${esc(t.color || 'blue')}">${esc(t.name)}<button type="button" class="fid-master-tag-x" data-master="sharedTagDelete" data-id="${esc(t.id)}" data-group="${esc(g.id)}" aria-label="删除标签">×</button></span>`).join('') || '<span class="fid-master-quiet">暂无标签</span>'}</div>
    </div>`).join('');
    const tagSection = `<section class="fid-master-card">
      <div class="fid-master-card-head">
        <div><h2>${icon('Tags')}团队标准标签组（统一 <code>pub_</code> ID）</h2><p>全站共用同一标签 ID 直接打标、禁止复制副本，确保跨员工统计口径一致。</p></div>
        <button type="button" class="fid-btn blue slim" data-master="sharedGroupAdd">${icon('Plus')}新增标准分组</button>
      </div>
      ${groupCards || '<p class="fid-master-quiet">暂无团队标准标签组。</p>'}
    </section>`;
    return `<div class="fid-master-shared">${priceSection}${personaSection}${tagSection}</div>`;
  }

  // ---- supervisor materials library tab (public zone + all employee folders) ----
  const MAT_TYPE_LABELS = { all: '全部', image: '图片', document: '文档/PDF', rich: '图文', video: '视频', audio: '音频' };
  const matBytesLabel = n => (!n ? '' : n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
  const matUrl = (item, dl = false, thumb = false) => `/api/site/materials/file?id=${encodeURIComponent(item.id)}${item.fileSha ? `&v=${encodeURIComponent(item.fileSha.slice(0, 12))}` : ''}${thumb && !dl ? '&thumb=1' : ''}${dl ? '&download=1' : ''}`;
  async function masterMatBuildThumb(file) {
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
  const matZoneTitle = id => {
    const z = state.materials.zones.find(x => x.id === id);
    return !z ? id : z.kind === 'public' ? '公共区' : z.ownerName;
  };
  const matGrpTitle = gid => (!gid ? '未分组' : state.materials.groups.find(g => g.id === gid)?.name || '未分组');
  async function reloadMaterials() {
    const res = await get('/api/site/materials');
    if (res.status === 200 && res.body) {
      Object.assign(state.materials, { loaded: true, zones: rows(res.body.zones), groups: rows(res.body.groups), items: rows(res.body.items) });
      render();
    }
  }
  function masterMaterialsHTML() {
    const m = state.materials;
    const activeZone = m.zone;
    const zoneItems = m.items.filter(x => activeZone === 'all' || x.zone === activeZone);
    const list = zoneItems.filter(x => {
      if (m.type !== 'all' && x.type !== m.type) return false;
      if (m.group === '__none' && x.groupId) return false;
      if (m.group && m.group !== '__none' && x.groupId !== m.group) return false;
      if (m.query) {
        const q = m.query.trim().toLowerCase();
        if (![x.title, x.body, x.fileName, x.createdByName, matGrpTitle(x.groupId)].join(' ').toLowerCase().includes(q)) return false;
      }
      return true;
    });
    const zoneTabs = [
      `<button type="button" class="mat-zone-tab${activeZone === 'all' ? ' active' : ''}" data-master="matZone" data-id="all">${icon('Layers')}<span>全部区域</span><small>${m.items.length}</small></button>`,
      ...m.zones.map(z => `<button type="button" class="mat-zone-tab${activeZone === z.id ? ' active' : ''}${z.kind === 'public' ? ' is-public' : ''}" data-master="matZone" data-id="${esc(z.id)}">${icon(z.kind === 'public' ? 'UsersRound' : 'UserRound')}<span>${esc(z.kind === 'public' ? '公共素材区' : z.ownerName)}</span><small>${z.itemCount}</small></button>`),
    ].join('');
    const typeTabs = Object.entries(MAT_TYPE_LABELS).map(([k, v]) => {
      const cnt = k === 'all' ? zoneItems.length : zoneItems.filter(x => x.type === k).length;
      return `<button type="button" class="mat-type-chip${m.type === k ? ' active' : ''}" data-master="matType" data-id="${esc(k)}">${esc(v)}<small>${cnt}</small></button>`;
    }).join('');
    const zGroups = activeZone === 'all' ? [] : m.groups.filter(g => g.zone === activeZone);
    const groupBar = activeZone === 'all' ? '' : `<div class="mat-master-groups">
      <button type="button" class="mat-type-chip${m.group === '' ? ' active' : ''}" data-master="matGroup" data-id="">全部分组</button>
      <button type="button" class="mat-type-chip${m.group === '__none' ? ' active' : ''}" data-master="matGroup" data-id="__none">未分组</button>
      ${zGroups.map(g => `<span class="mat-master-gchip"><button type="button" class="mat-type-chip${m.group === g.id ? ' active' : ''}" data-master="matGroup" data-id="${esc(g.id)}">${esc(g.name)}</button><button type="button" class="mat-master-gx" data-master="matGroupDel" data-id="${esc(g.id)}" title="删除空分组">×</button></span>`).join('')}
      <button type="button" class="fid-btn slim" data-master="matGroupAdd">${icon('Plus')}新建分组</button>
    </div>`;
    const cards = list.map(item => {
      const thumb = (item.type === 'image' || item.type === 'rich') && item.hasFile
        ? `<div class="mat-thumb is-img" data-master="matPreview" data-id="${esc(item.id)}"><img src="${esc(matUrl(item, false, true))}" alt="${esc(item.title)}" loading="lazy" decoding="async"></div>`
        : item.type === 'text'
          ? `<div class="mat-thumb is-text" data-master="matPreview" data-id="${esc(item.id)}"><div class="mat-thumb-quote">${esc(item.body.slice(0, 120))}</div></div>`
          : `<div class="mat-thumb is-doc" data-master="matPreview" data-id="${esc(item.id)}"><span class="mat-thumb-ext">${icon('FileText')}<span>${esc(MAT_TYPE_LABELS[item.type] || item.type)}</span></span><span class="mat-thumb-fname">${esc(item.fileName || item.title)}</span><small>${esc(matBytesLabel(item.fileSize))}</small></div>`;
      return `<article class="mat-card">
        ${thumb}
        <div class="mat-card-info">
          <div class="mat-card-title" title="${esc(item.title)}">${esc(item.title)}</div>
          <div class="mat-card-meta"><span class="mat-badge ${item.zone === 'public' ? 'pub' : 'emp'}">${esc(matZoneTitle(item.zone))}</span>${item.groupId ? `<span class="mat-badge grp">${esc(matGrpTitle(item.groupId))}</span>` : ''}<span class="mat-meta-quiet">${esc(item.createdByName)}</span></div>
          ${item.body && item.type !== 'text' ? `<p class="mat-card-body">${esc(item.body)}</p>` : ''}
          <div class="mat-card-actions">
            <button type="button" class="fid-btn slim" data-master="matPreview" data-id="${esc(item.id)}">预览</button>
            <button type="button" class="fid-btn slim" data-master="matEdit" data-id="${esc(item.id)}">编辑</button>
            <button type="button" class="fid-btn slim fid-danger" data-master="matDelete" data-id="${esc(item.id)}">删除</button>
          </div>
        </div>
      </article>`;
    }).join('');
    return `<section class="fid-master-card mat-master-panel">
      <div class="mat-zones">${zoneTabs}</div>
      <div class="mat-toolbar">
        <input type="search" id="master-mat-search" class="fid-input" style="flex:1;min-width:200px" value="${esc(m.query)}" placeholder="搜索素材名称、文案、文件名或上传人…">
        <button type="button" class="fid-btn blue" data-master="matAdd">${icon('Plus')}上传 / 新增素材</button>
      </div>
      <div class="mat-type-bar">${typeTabs}</div>
      ${groupBar}
      ${cards ? `<div class="mat-grid">${cards}</div>` : '<p class="fid-master-quiet">当前区域暂无素材。</p>'}
    </section>`;
  }
  function masterMatGroupForm() {
    const z = state.materials.zone === 'all' ? 'public' : state.materials.zone;
    const opts = state.materials.zones.map(x => `<option value="${esc(x.id)}"${x.id === z ? ' selected' : ''}>${esc(x.name)}</option>`).join('');
    showDialog('新建素材分组', `<form id="master-mat-group" class="fid-master-form" novalidate>
      <label class="field"><span>所属区域</span><select name="zone">${opts}</select></label>
      <label class="field"><span>分组名称</span><input name="name" maxlength="30" required placeholder="例如：COA 检测报告、产品实拍图"></label>
      <label class="field"><span>备注</span><input name="note" maxlength="120" placeholder="选填"></label>
      <p id="master-form-error" class="form-error" role="alert"></p>
    </form>`, '<button type="button" class="fid-btn" data-master="close">取消</button><button type="submit" form="master-mat-group" class="fid-btn blue">保存</button>');
  }
  function masterMatItemForm(id = '') {
    const item = id ? state.materials.items.find(x => x.id === id) : null;
    const z = item ? item.zone : (state.materials.zone === 'all' ? 'public' : state.materials.zone);
    const t = item ? item.type : (state.materials.type === 'all' ? 'image' : state.materials.type);
    const zOpts = state.materials.zones.map(x => `<option value="${esc(x.id)}"${x.id === z ? ' selected' : ''}>${esc(x.name)}</option>`).join('');
    const gOpts = '<option value="">未分组</option>' + state.materials.groups.filter(g => g.zone === z).map(g => `<option value="${esc(g.id)}"${g.id === item?.groupId ? ' selected' : ''}>${esc(g.name)}</option>`).join('');
    const tOpts = [['image', '图片'], ['document', '文档/PDF'], ['rich', '图文'], ['video', '视频'], ['audio', '音频']].map(([k, v]) => `<option value="${k}"${k === t ? ' selected' : ''}>${v}</option>`).join('');
    showDialog(item ? '编辑素材' : '上传 / 新增素材', `<form id="master-mat-item" class="fid-master-form" data-id="${esc(id)}" novalidate>
      <label class="field"><span>存放区域</span><select id="master-mat-zone-sel" name="zone">${zOpts}</select></label>
      <label class="field"><span>所属分组</span><select id="master-mat-group-sel" name="groupId">${gOpts}</select></label>
      <label class="field"><span>素材类型</span><select name="type">${tOpts}</select></label>
      <label class="field"><span>素材名称</span><input name="title" maxlength="80" required value="${esc(item?.title || '')}" placeholder="输入素材名称"></label>
      <label class="field"><span>上传文件（≤16 MB，纯文本话术请至「话术库」）</span><input type="file" name="file">${item?.hasFile ? `<small class="fid-master-quiet">当前文件：${esc(item.fileName)}（不重选则保留）</small>` : ''}</label>
      <label class="field"><span>附带说明</span><textarea name="body" rows="4" maxlength="4000">${esc(item?.body || '')}</textarea></label>
      <p id="master-form-error" class="form-error" role="alert"></p>
    </form>`, '<button type="button" class="fid-btn" data-master="close">取消</button><button type="submit" form="master-mat-item" class="fid-btn blue">保存</button>');
  }
  function masterMatPreview(id) {
    const item = state.materials.items.find(x => x.id === id);
    if (!item) return;
    const url = matUrl(item, false);
    const media = (item.type === 'image' || item.type === 'rich') && item.hasFile
      ? `<div class="mat-preview-media"><img src="${esc(url)}" alt="${esc(item.title)}"></div>`
      : item.type === 'video' && item.hasFile ? `<div class="mat-preview-media"><video src="${esc(url)}" controls></video></div>`
      : item.type === 'audio' && item.hasFile ? `<div class="mat-preview-media"><audio src="${esc(url)}" controls></audio></div>`
      : item.type === 'document' && item.hasFile && item.fileMime === 'application/pdf' ? `<iframe class="mat-pdf-frame" src="${esc(url)}" title="${esc(item.title)}"></iframe>`
      : '';
    const txt = item.body ? `<pre class="mat-preview-text">${esc(item.body)}</pre>` : '';
    showDialog(item.title, `<div class="mat-preview-body">${media}${txt}</div>`, `${item.hasFile ? `<a class="fid-btn blue" href="${esc(url)}" target="_blank" rel="noopener">新窗口打开</a><a class="fid-btn" href="${esc(matUrl(item, true))}" download>下载</a>` : ''}<button type="button" class="fid-btn" data-master="close">关闭</button>`);
  }

  // ---- supervisor standalone scripts library tab ----
  const scrZoneTitle = id => {
    const z = state.scripts.zones.find(x => x.id === id);
    return !z ? id : z.kind === 'public' ? '公共区' : z.ownerName;
  };
  const scrGrpTitle = gid => (!gid ? '未分组' : state.scripts.groups.find(g => g.id === gid)?.name || '未分组');
  async function reloadScripts() {
    const res = await get('/api/site/scripts');
    if (res.status === 200 && res.body) {
      Object.assign(state.scripts, { loaded: true, zones: rows(res.body.zones), groups: rows(res.body.groups), items: rows(res.body.items) });
      render();
    }
  }
  function masterScriptsHTML() {
    const s = state.scripts;
    const activeZone = s.zone;
    const zoneItems = s.items.filter(x => activeZone === 'all' || x.zone === activeZone);
    const list = zoneItems.filter(x => {
      if (s.onlyPinned && !x.pinned) return false;
      if (s.group === '__none' && x.groupId) return false;
      if (s.group && s.group !== '__none' && x.groupId !== s.group) return false;
      if (s.query) {
        const q = s.query.trim().toLowerCase().replace(/^\/+/, '');
        if (q && ![x.title, x.shortcut, x.cnSummary, x.body, x.createdByName, scrGrpTitle(x.groupId)].join(' ').toLowerCase().includes(q)) return false;
      }
      return true;
    });
    const zoneTabs = [
      `<button type="button" class="mat-zone-tab${activeZone === 'all' ? ' active' : ''}" data-master="scrZone" data-id="all">${icon('Layers')}<span>全部区域</span><small>${s.items.length}</small></button>`,
      ...s.zones.map(z => `<button type="button" class="mat-zone-tab${activeZone === z.id ? ' active' : ''}${z.kind === 'public' ? ' is-public' : ''}" data-master="scrZone" data-id="${esc(z.id)}">${icon(z.kind === 'public' ? 'UsersRound' : 'UserRound')}<span>${esc(z.kind === 'public' ? '公共话术区' : z.ownerName)}</span><small>${z.itemCount}</small></button>`),
    ].join('');
    const zGroups = activeZone === 'all' ? [] : s.groups.filter(g => g.zone === activeZone);
    const groupBar = `<div class="mat-master-groups">
      <button type="button" class="mat-type-chip${!s.onlyPinned && s.group === '' ? ' active' : ''}" data-master="scrGroup" data-id="">全部话术</button>
      <button type="button" class="mat-type-chip${s.onlyPinned ? ' active' : ''}" data-master="scrPinned" data-id="1">★ 置顶常用</button>
      ${activeZone !== 'all' ? `<button type="button" class="mat-type-chip${!s.onlyPinned && s.group === '__none' ? ' active' : ''}" data-master="scrGroup" data-id="__none">未分组</button>` : ''}
      ${zGroups.map(g => `<span class="mat-master-gchip"><button type="button" class="mat-type-chip${!s.onlyPinned && s.group === g.id ? ' active' : ''}" data-master="scrGroup" data-id="${esc(g.id)}">${esc(g.name)}</button><button type="button" class="mat-master-gx" data-master="scrGroupDel" data-id="${esc(g.id)}" title="删除空分组">×</button></span>`).join('')}
      ${activeZone !== 'all' ? `<button type="button" class="fid-btn slim" data-master="scrGroupAdd">${icon('Plus')}新建分组</button>` : ''}
    </div>`;
    const cards = list.map(item => `
      <article class="scr-card${item.pinned ? ' is-pinned' : ''}">
        <div class="scr-card-head">
          <div class="scr-card-title-row">
            <button type="button" class="scr-pin-btn${item.pinned ? ' is-pinned' : ''}" data-master="scrPin" data-id="${esc(item.id)}" title="${item.pinned ? '取消置顶' : '置顶'}">${icon(item.pinned ? 'PinOff' : 'Pin')}</button>
            <strong class="scr-card-title">${esc(item.title)}</strong>
            ${item.shortcut ? `<code class="scr-shortcut-tag">/${esc(item.shortcut)}</code>` : ''}
          </div>
          <div class="scr-card-ops">
            <button type="button" class="fid-btn slim" data-master="scrEdit" data-id="${esc(item.id)}">编辑</button>
            <button type="button" class="fid-btn slim fid-danger" data-master="scrDelete" data-id="${esc(item.id)}">删除</button>
          </div>
        </div>
        ${item.cnSummary ? `<div class="scr-card-cn">${esc(item.cnSummary)}</div>` : ''}
        <div class="scr-card-body">${esc(item.body)}</div>
        <div class="scr-card-foot">
          <div class="mat-card-meta">
            <span class="mat-badge ${item.zone === 'public' ? 'pub' : 'emp'}">${esc(scrZoneTitle(item.zone))}</span>
            ${item.groupId ? `<span class="mat-badge grp">${esc(scrGrpTitle(item.groupId))}</span>` : ''}
            ${item.useCount > 0 ? `<span class="scr-use-badge">已用 ${item.useCount} 次</span>` : ''}
            <span class="mat-meta-quiet">${esc(item.createdByName)}</span>
          </div>
        </div>
      </article>
    `).join('');
    return `<section class="fid-master-card mat-master-panel">
      <div class="mat-zones">${zoneTabs}</div>
      <div class="mat-toolbar">
        <input type="search" id="master-scr-search" class="fid-input" style="flex:1;min-width:200px" value="${esc(s.query)}" placeholder="搜索话术标题、/快捷码、中文说明或正文…">
        <button type="button" class="fid-btn blue" data-master="scrAdd">${icon('Plus')}新建话术</button>
      </div>
      ${groupBar}
      ${cards ? `<div class="scr-grid">${cards}</div>` : '<p class="fid-master-quiet">当前区域暂无话术。</p>'}
    </section>`;
  }
  function masterScrGroupForm() {
    const z = state.scripts.zone === 'all' ? 'public' : state.scripts.zone;
    const opts = state.scripts.zones.map(x => `<option value="${esc(x.id)}"${x.id === z ? ' selected' : ''}>${esc(x.name)}</option>`).join('');
    showDialog('新建话术分组', `<form id="master-scr-group" class="fid-master-form" novalidate>
      <label class="field"><span>所属区域</span><select name="zone">${opts}</select></label>
      <label class="field"><span>分组名称</span><input name="name" maxlength="30" required placeholder="例如：破冰开场、弃单挽回、物流安抚"></label>
      <label class="field"><span>备注</span><input name="note" maxlength="120" placeholder="选填"></label>
      <p id="master-form-error" class="form-error" role="alert"></p>
    </form>`, '<button type="button" class="fid-btn" data-master="close">取消</button><button type="submit" form="master-scr-group" class="fid-btn blue">保存</button>');
  }
  function masterScrItemForm(id = '') {
    const item = id ? state.scripts.items.find(x => x.id === id) : null;
    const z = item ? item.zone : (state.scripts.zone === 'all' ? 'public' : state.scripts.zone);
    const zOpts = state.scripts.zones.map(x => `<option value="${esc(x.id)}"${x.id === z ? ' selected' : ''}>${esc(x.name)}</option>`).join('');
    const gOpts = '<option value="">未分组</option>' + state.scripts.groups.filter(g => g.zone === z).map(g => `<option value="${esc(g.id)}"${g.id === item?.groupId ? ' selected' : ''}>${esc(g.name)}</option>`).join('');
    showDialog(item ? '编辑话术' : '新建话术', `<form id="master-scr-item" class="fid-master-form" data-id="${esc(id)}" novalidate>
      <label class="field"><span>存放区域</span><select id="master-scr-zone-sel" name="zone">${zOpts}</select></label>
      <label class="field"><span>所属分组</span><select id="master-scr-group-sel" name="groupId">${gOpts}</select></label>
      <label class="field"><span>话术标题</span><input name="title" maxlength="80" required value="${esc(item?.title || '')}" placeholder="输入话术标题"></label>
      <label class="field"><span>快捷码（选填，如 ship / pay）</span><input name="shortcut" maxlength="24" value="${esc(item?.shortcut || '')}" placeholder="选填，便于在话术库中快速搜索定位"></label>
      <label class="field"><span>中文场景说明（选填）</span><input name="cnSummary" maxlength="300" value="${esc(item?.cnSummary || '')}" placeholder="一句话说明适用时机与中文含义"></label>
      <label class="field"><span>话术正文（支持 {{客户名}}、{{顾问名}}）</span><textarea name="body" rows="5" maxlength="4000" required>${esc(item?.body || '')}</textarea></label>
      <label class="field" style="display:flex;align-items:center;gap:6px"><input type="checkbox" name="pinned" value="1"${item?.pinned ? ' checked' : ''} style="width:auto"><span>置顶为常用话术</span></label>
      <p id="master-form-error" class="form-error" role="alert"></p>
    </form>`, '<button type="button" class="fid-btn" data-master="close">取消</button><button type="submit" form="master-scr-item" class="fid-btn blue">保存</button>');
  }

  // ---- read-only 3-column sub-site inspection (customers, full WhatsApp thread, 360° dossier & starred messages) ----
  const SHOWN = { image: 'image', sticker: 'image', video: 'video', audio: 'audio', voice: 'audio', document: 'file' };
  const WORDS = { image: '[图片]', video: '[视频]', audio: '[语音]', voice: '[语音]', document: '[文件]', sticker: '[贴图]', location: '[位置]', contact: '[名片]', poll: '[投票]', call: '[通话]' };
  const STATUS_MAP = { converted: '已成交', abandoned: '弃单', organic: '自然线索' };
  const SHIP_MAP = { pending: '待发货', shipped: '已发货', delivered: '已签收', problem: '异常' };
  const mediaUrl = (c, m) => {
    const acc = m.mediaAccount || c.account;
    const chat = m.mediaChat || c.waChat;
    if (!m.wa || !SHOWN[m.type] || !chat || !acc) return '';
    if (state.open?.direct) {
      return '/api/auth/sites/media' + '?site=' + encodeURIComponent(state.open.site) + '&account=' + encodeURIComponent(acc) + '&chat=' + encodeURIComponent(chat) + '&id=' + encodeURIComponent(m.wa);
    }
    return at(state.open.site, '/api/wa/media?account=' + encodeURIComponent(acc) + '&chat=' + encodeURIComponent(chat) + '&id=' + encodeURIComponent(m.wa));
  };
  const HAN_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
  const cleanName = (name, waName, phone, fallback = 'Contact') => {
    const n = String(name || '').trim();
    if (n && !HAN_RE.test(n)) return n;
    const w = String(waName || '').trim();
    if (w && !HAN_RE.test(w)) return w;
    const p = String(phone || '').trim();
    if (p) return p;
    const stripped = n.replace(/[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]+/g, ' ').replace(/\s+/g, ' ').replace(/^[\s·\-–—•|:,/()]+|[\s·\-–—•|:,/()]+$/g, '');
    return stripped || fallback;
  };
  const WORDS_EN = {
    '[图片]': '[Photo]', '[视频]': '[Video]', '[语音]': '[Voice message]', '[音频]': '[Audio]',
    '[文件]': '[Document]', '[贴图]': '[Sticker]', '[位置]': '[Location]', '[位置信息]': '[Location]',
    '[名片]': '[Contact]', '[投票]': '[Poll]', '[通话]': '[Call]', '[消息]': '[Message]', '[原消息]': '[Message]',
  };
  const cleanPlaceholder = (raw, m) => {
    const s = String(raw || '').trim();
    if (m?.revoked) {
      if (s === '你撤回了这条消息' || s === '员工撤回了这条消息') return 'You deleted this message';
      if (!s || s === '对方撤回了这条消息' || s === '客户撤回了这条消息' || s === '此消息已撤回' || HAN_RE.test(s)) {
        return m.side === 'out' ? 'You deleted this message' : 'This message was deleted';
      }
      return s;
    }
    if (WORDS_EN[s]) return WORDS_EN[s];
    if (s === '你撤回了这条消息' || s === '员工撤回了这条消息') return 'You deleted this message';
    if (s === '对方撤回了这条消息' || s === '客户撤回了这条消息' || s === '此消息已撤回') return 'This message was deleted';
    return raw;
  };
  const cleanDay = d => (!state.hideTranslations ? d : d === '今天' ? 'Today' : d === '昨天' ? 'Yesterday' : d);
  function mediaHTML(c, m) {
    if (m?.revoked) return '';
    const clean = Boolean(state.hideTranslations);
    const url = esc(mediaUrl(c, m)), shown = SHOWN[m.type];
    if (!url) return '';
    if (shown === 'image') {
      const altTxt = clean ? (m.type === 'sticker' ? 'Sticker' : 'Photo') : (m.type === 'sticker' ? '贴图' : '图片');
      return `<button type="button" class="openwa-media openwa-media-btn" data-wa-lightbox="${url}" data-wa-lightbox-alt="${altTxt}" aria-label="${clean ? 'Preview ' + altTxt : '预览' + altTxt}"><img src="${url}" alt="${altTxt}" loading="lazy"></button>`;
    }
    if (shown === 'video') return `<div class="openwa-media"><video src="${url}" controls preload="none" aria-label="${clean ? 'Video' : '视频'}"></video></div>`;
    if (shown === 'audio') return `<div class="openwa-media"><audio src="${url}" controls preload="none" aria-label="${clean ? 'Audio' : '语音'}"></audio></div>`;
    return `<a class="openwa-file" href="${url}&amp;download=1" download>${icon('FileDown')}<span>${esc(m.file || (clean ? 'File' : '文件'))}</span></a>`;
  }
  const caption = (c, m) => {
    if (m?.revoked) return m.side === 'out' ? '员工撤回了这条消息' : '客户撤回了这条消息';
    return mediaUrl(c, m) && m.text === WORDS[m.type] ? '' : m.text || '';
  };
  const snippet = (c, m) => String(caption(c, m) || WORDS[m?.type] || m?.file || '[消息]').replace(/\s+/g, ' ').trim();
  const mark = m => {
    if (state.hideTranslations) {
      return m.status === 'sending' ? icon('Clock3') : m.status === 'failed' ? '<span class="fid-master-warn">Not sent</span>' : m.status === 'unknown' ? '<span class="fid-master-warn">Pending</span>'
        : m.status === 'read' || m.status === 'played' ? icon('CheckCheck') : icon(m.status === 'delivered' ? 'CheckCheck' : 'Check');
    }
    return m.status === 'sending' ? '<span>发送中</span>' : m.status === 'failed' ? '<span class="fid-master-warn">未发送</span>' : m.status === 'unknown' ? '<span class="fid-master-warn">结果待确认</span>'
      : m.status === 'read' || m.status === 'played' ? icon('CheckCheck') + '<span>已读</span>' : icon(m.status === 'delivered' ? 'CheckCheck' : 'Check');
  };
  const selected = () => state.open?.data?.customers.find(c => c.id === state.open.customer);
  const selectedArchive = () => state.open?.data?.chatArchives.find(r => r.id === state.open.archive);

  const masterIsGroup = c => Boolean(c && (c.isGroup || /@g\.us$/.test(String(c.waChat || ''))));
  const masterSenderLabel = m => {
    if (!m) return '';
    if (m.senderName) return String(m.senderName).trim();
    if (m.senderPhone) return '+' + String(m.senderPhone).replace(/\D/g, '');
    if (m.author) {
      const part = String(m.author).split('@')[0].split(':')[0];
      return /^\d{5,20}$/.test(part) ? '+' + part : part;
    }
    return '';
  };
  const masterSenderTone = m => {
    const key = String(m?.author || m?.senderPhone || m?.senderName || '');
    let h = 0;
    for (let i = 0; i < key.length; i += 1) h = (h * 31 + key.charCodeAt(i)) >>> 0;
    return h % 6;
  };
  const masterSenderHTML = (c, m) => {
    if (!masterIsGroup(c) || !m || m.side !== 'in' || m.revoked) return '';
    const rawLabel = masterSenderLabel(m);
    if (!rawLabel) return '';
    const phoneStr = m.senderPhone ? '+' + String(m.senderPhone).replace(/\D/g, '') : '';
    const label = state.hideTranslations ? cleanName(rawLabel, '', phoneStr, 'Member') : rawLabel;
    const phoneHint = m.senderName && phoneStr && label !== phoneStr ? `<small>${esc(phoneStr)}</small>` : '';
    return `<div class="wa-msg-sender is-c${masterSenderTone(m)}"><span>${esc(label)}</span>${phoneHint}</div>`;
  };
  function masterWaitInfo(c, data) {
    if (!c || masterIsGroup(c) || c.engagement === 'closed') return { awaiting: false, minutes: 0 };
    const list = rows(data.messages[c.id]);
    const last = lastRealMsg(list);
    if (!last || last.side !== 'in') return { awaiting: false, minutes: 0 };
    const atMs = Number(last.at || c.lastAt || 0), ackAt = Number(c.ackAt) || 0;
    if (ackAt > 0 && atMs > 0 && atMs <= ackAt) return { awaiting: false, minutes: 0 };
    const next = data.tasks.filter(t => t.customer === c.id && !t.done).sort((a, b) => (taskStartMs(a.due) || 0) - (taskStartMs(b.due) || 0))[0] || null;
    if (awaitingSuppressed(next, atMs)) return { awaiting: false, minutes: 0 };
    return { awaiting: true, minutes: atMs > 0 ? Math.max(0, Math.floor((Date.now() - atMs) / 60000)) : 0 };
  }
  const masterAwaiting = (c, data) => masterWaitInfo(c, data).awaiting;
  function masterNeedsFollowup(c, data) {
    if (!c || masterIsGroup(c) || c.engagement === 'closed') return false;
    return data.tasks.some(t => t.customer === c.id && !t.done && taskIsDue(t.due));
  }
  function masterSearchTokens(raw) {
    const parts = String(raw || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    const out = [];
    for (const p of parts) {
      if (!out.includes(p)) out.push(p);
      if (out.length >= 6) break;
    }
    return out;
  }
  function masterHighlightText(raw, tokens) {
    const text = String(raw || '');
    if (!text || !tokens.length) return esc(text);
    const lo = text.toLowerCase();
    const ranges = [];
    for (const tok of tokens) {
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
  function masterHighlightSnippet(raw, tokens, maxLen = 62) {
    const clean = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    if (clean.length <= maxLen || !tokens.length) return masterHighlightText(clean, tokens);
    const lo = clean.toLowerCase();
    let first = -1;
    for (const tok of tokens) {
      const idx = lo.indexOf(tok);
      if (idx >= 0 && (first < 0 || idx < first)) first = idx;
    }
    const start = first > 16 ? Math.max(0, Math.min(first - 16, clean.length - maxLen)) : 0;
    const end = Math.min(clean.length, start + maxLen);
    return (start > 0 ? '…' : '') + masterHighlightText(clean.slice(start, end), tokens) + (end < clean.length ? '…' : '');
  }
  function masterMsgFields(c, m) {
    if (!m || m.revoked || m.type === 'handoff' || m.side === 'sys') return [];
    const out = [];
    const cap = caption(c, m);
    if (cap) out.push({ kind: 'text', text: String(cap) });
    if (m.translated) out.push({ kind: 'translated', text: String(m.translated) });
    if (m.transcript) out.push({ kind: 'transcript', text: String(m.transcript) });
    const fileName = typeof m.file === 'string' ? m.file : (m.file?.name || m.attachment || '');
    if (fileName) out.push({ kind: 'file', text: String(fileName) });
    if (m.quoted?.body) out.push({ kind: 'quoted', text: String(m.quoted.body) });
    if (c && masterIsGroup(c) && m.side === 'in') {
      const snd = masterSenderLabel(m);
      if (snd) out.push({ kind: 'sender', text: String(snd) });
    }
    return out;
  }
  function masterMsgMatchesTokens(c, m, tokens) {
    if (!tokens.length) return null;
    const fields = masterMsgFields(c, m);
    if (!fields.length) return null;
    if (tokens.length === 1) {
      for (const f of fields) if (f.text.toLowerCase().includes(tokens[0])) return f;
      return null;
    }
    const all = fields.map(f => f.text.toLowerCase()).join('\n');
    if (!tokens.every(t => all.includes(t))) return null;
    return fields.find(f => tokens.every(t => f.text.toLowerCase().includes(t))) || fields.find(f => tokens.some(t => f.text.toLowerCase().includes(t))) || fields[0];
  }
  function masterCustomerSearchHit(c, msgs, tokens) {
    if (!tokens.length) return { tier: 0, count: 0, latest: null, kind: '', text: '', hitAt: Number(c.lastAt || 0) };
    const np = `${c.name || ''} ${c.phone || ''}`.toLowerCase();
    const digits = String(c.phone ?? '').replace(/\D/g, '');
    const meta = `${np} ${c.notes || ''} ${c.email || ''}`.toLowerCase();
    const namePhoneHit = tokens.every(w => np.includes(w) || (/^\d{4,}$/.test(w) && digits.includes(w)));
    const metaHit = namePhoneHit || tokens.every(w => meta.includes(w));
    let count = 0, latest = null, kind = '', text = '';
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const hit = masterMsgMatchesTokens(c, msgs[i], tokens);
      if (!hit) continue;
      count += 1;
      if (!latest) { latest = msgs[i]; kind = hit.kind; text = hit.text; }
    }
    if (!metaHit && !count) return null;
    return { tier: namePhoneHit ? 0 : (metaHit ? 1 : 2), count, latest, kind, text, hitAt: Number(latest?.at || c.lastAt || 0) };
  }
  const matches = c => {
    const f = state.open.filter || 'all';
    if (f === 'groups') {
      if (!masterIsGroup(c)) return false;
    } else {
      if (masterIsGroup(c)) return false;
      if (f === 'reply' && !masterAwaiting(c, state.open.data)) return false;
      if (f === 'followup' && !masterNeedsFollowup(c, state.open.data)) return false;
      if (f === 'migrated' && !c.migratedFrom) return false;
    }
    const tokens = masterSearchTokens(state.open.query);
    if (!tokens.length) return true;
    return Boolean(masterCustomerSearchHit(c, rows(state.open.data.messages[c.id]), tokens));
  };
  function resolveTag(id, data) {
    const local = data.tags.find(t => t.id === id);
    if (local) return { name: local.name, color: String(local.color || 'slate').replace(/[^a-z]/g, '') || 'slate', team: false };
    for (const g of state.shared.tagGroups) {
      const hit = rows(g.tags).find(t => t.id === id);
      if (hit) return { name: hit.name, color: String(hit.color || 'blue').replace(/[^a-z]/g, '') || 'blue', team: true };
    }
    return null;
  }
  function peopleHTML() {
    const open = state.open;
    const qRaw = String(open.query || '').trim();
    const tokens = masterSearchTokens(qRaw);
    if (open.filter === 'archives') {
      const entries = [];
      for (const r of open.data.chatArchives) {
        if (!tokens.length) { entries.push({ r, hit: null }); continue; }
        const fakeC = { name: r.customerName, phone: r.customerPhone, waChat: r.waChat || '', account: r.accountId || '' };
        const meta = `${r.customerName} ${r.customerPhone} ${r.reason}`.toLowerCase();
        const metaHit = tokens.every(w => meta.includes(w));
        const rMsgs = rows(r.messages);
        let count = 0, text = '', kind = '';
        for (let i = rMsgs.length - 1; i >= 0; i -= 1) {
          const h = masterMsgMatchesTokens(fakeC, rMsgs[i], tokens);
          if (!h) continue;
          count += 1;
          if (!text) { text = h.text; kind = h.kind; }
        }
        if (metaHit || count) entries.push({ r, hit: { count, text, kind } });
      }
      if (!entries.length) return `<p class="fid-master-note">${open.data.chatArchives.length ? '没有匹配的归档快照' : '该员工暂无移入归档的聊天记录'}</p>`;
      return entries.map(({ r, hit }) => {
        const prefix = hit?.kind === 'translated' ? '译：' : hit?.kind === 'transcript' ? '语音：' : hit?.kind === 'file' ? '文件：' : '';
        const previewHtml = hit?.count ? `${esc(prefix)}${masterHighlightSnippet(hit.text, tokens)}` : esc(r.reason || '未填原因');
        return `<button type="button" class="fid-master-row ${r.id === open.archive ? 'selected' : ''}" data-master="archive" data-id="${esc(r.id)}"${hit?.count ? ` data-hit-q="${esc(qRaw)}"` : ''}>
        <span class="avatar blue">${icon('Archive')}</span>
        <span class="fid-master-row-main"><span class="fid-master-row-line"><strong>${tokens.length ? masterHighlightText(r.customerName, tokens) : esc(r.customerName)}</strong><time>${esc(fullDate(r.movedAt).slice(5, 10))}</time></span>
        <span class="fid-master-row-line"><span class="fid-master-preview">${previewHtml}</span>${hit?.count ? `<span class="wa-search-count">${hit.count} 条匹配</span>` : ''}</span></span>
      </button>`;
      }).join('');
    }
    const rawList = ordered(open.data.customers).filter(matches);
    const items = rawList.map(c => ({ c, hit: tokens.length ? masterCustomerSearchHit(c, rows(open.data.messages[c.id]), tokens) : null }));
    if (tokens.length) {
      items.sort((a, b) => (a.hit.tier - b.hit.tier) || ((a.hit.tier === 2 ? b.hit.hitAt - a.hit.hitAt : time(b.c.lastAt) - time(a.c.lastAt))));
    }
    let groupHint = '';
    if (tokens.length && open.filter !== 'groups') {
      const gHits = open.data.customers.filter(c => masterIsGroup(c) && masterCustomerSearchHit(c, rows(open.data.messages[c.id]), tokens)).length;
      if (gHits > 0) {
        groupHint = `<button type="button" class="wa-search-group-hint" data-master="siteFilter" data-id="groups">${icon('UsersRound')}<span>群聊中另有 <b>${gHits}</b> 个匹配会话</span><small>去查看</small></button>`;
      }
    }
    if (!items.length) return `<p class="fid-master-note">${open.data.customers.length ? '没有匹配的客户或聊天内容' : '这位员工还没有客户'}</p>${groupHint}`;
    return items.map(({ c, hit }) => {
      const isGroup = masterIsGroup(c);
      const w = masterWaitInfo(c, open.data);
      const waitPill = w.awaiting
        ? `<span class="ms-row-wait ${w.minutes >= 240 ? 'is-danger' : w.minutes >= 30 ? 'is-warn' : ''}">${w.minutes >= 30 ? esc(formatWait(w.minutes)) : '待回'}</span>`
        : '';
      const statusBadge = !isGroup && c.customerStatus === 'converted' ? '<span class="ms-mini-status ok">已成交</span>' : !isGroup && c.customerStatus === 'abandoned' ? '<span class="ms-mini-status danger">弃单</span>' : '';
      const groupBadge = isGroup ? ' <span class="wa-group-badge">群聊</span>' : '';
      const hasMsgHit = Boolean(hit && hit.count > 0 && hit.latest);
      const last = isGroup ? lastRealMsg(rows(open.data.messages[c.id])) : null;
      const sender = isGroup && last && last.side === 'in' && !last.revoked ? masterSenderLabel(last) : '';
      const basePreview = sender && c.preview ? `${sender}: ${c.preview}` : c.preview;
      const hitPrefix = !hasMsgHit ? '' : hit.kind === 'translated' ? '译：' : hit.kind === 'transcript' ? '语音：' : hit.kind === 'file' ? '文件：' : hit.kind === 'quoted' ? '引用：' : hit.latest.side === 'out' ? '员工：' : '';
      const previewHtml = hasMsgHit ? `${esc(hitPrefix)}${masterHighlightSnippet(hit.text, tokens)}` : esc(basePreview);
      const tLabel = hasMsgHit && hit.tier === 2 ? lastLabel({ lastAt: hit.hitAt, last: hit.latest.time || c.last }) : lastLabel(c);
      return `<button type="button" class="fid-master-row ${c.id === open.customer ? 'selected' : ''}" data-master="customer" data-id="${esc(c.id)}"${hasMsgHit ? ` data-hit-q="${esc(qRaw)}"` : ''} aria-label="查看${esc(c.name)}的会话">
        ${masterAvatarHtml(isGroup)}
        <span class="fid-master-row-main"><span class="fid-master-row-line"><strong>${tokens.length ? masterHighlightText(c.name, tokens) : esc(c.name)}${groupBadge}${!isGroup && c.tier ? ` <span class="fid-master-tier is-pwa-wrap" title="客户等级：${esc(c.tier)} 级">${window.WA_RANK_BADGE ? window.WA_RANK_BADGE(c.tier, 'xs') : esc(c.tier)}</span>` : ''}${statusBadge}</strong><time>${esc(tLabel)}</time></span>
        <span class="fid-master-row-line"><span class="fid-master-preview">${previewHtml}</span>${hasMsgHit ? `<span class="wa-search-count">${hit.count} 条</span>` : ''}${waitPill}${c.unread > 0 ? `<span class="fid-master-unread">${Number(c.unread)}</span>` : ''}</span></span>
      </button>`;
    }).join('') + groupHint;
  }
  function masterReactionsHTML(m) {
    if (!m?.reactions || typeof m.reactions !== 'object') return '';
    const counts = new Map();
    for (const emoji of Object.values(m.reactions)) {
      const e = String(emoji || '').trim();
      if (e) counts.set(e, (counts.get(e) || 0) + 1);
    }
    if (!counts.size) return '';
    return `<div class="message-reactions">${[...counts.entries()].map(([e, n]) => `<span class="message-react-pill"><span>${esc(e)}</span>${n > 1 ? `<small>${n}</small>` : ''}</span>`).join('')}</div>`;
  }
  function masterQuotedHTML(c, m, allMsgs) {
    if (!m?.quoted || m.revoked) return '';
    const clean = Boolean(state.hideTranslations);
    const orig = allMsgs.find(x => (m.quoted.localId && x.id === m.quoted.localId) || (m.quoted.id && x.wa === m.quoted.id));
    const isSelf = orig ? orig.side === 'out' : m.quoted.side === 'out';
    const cDisp = clean ? cleanName(c?.name, c?.waName, c?.phone, 'Contact') : (c?.name || '客户');
    const origSnd = orig ? masterSenderLabel(orig) : '';
    const peerLabel = orig && masterIsGroup(c)
      ? ((clean ? cleanName(origSnd, '', orig?.senderPhone ? '+' + String(orig.senderPhone).replace(/\D/g, '') : '', 'Member') : origSnd) || (clean ? 'Member' : (c?.name || '群成员')))
      : cDisp;
    const selfLabel = clean ? 'You' : '员工';
    let sender = orig ? (orig.side === 'out' ? selfLabel : peerLabel) : (m.quoted.sender || (isSelf ? selfLabel : peerLabel));
    if (clean) {
      if (sender === '你' || sender === '员工') sender = 'You';
      else if (sender === '客户') sender = 'Contact';
      else if (sender === '群成员') sender = 'Member';
      else if (HAN_RE.test(sender)) sender = isSelf ? 'You' : cleanName(sender, c?.waName, c?.phone, 'Contact');
    }
    const rawBody = String(m.quoted.body || (orig ? snippet(c, orig) : '') || (clean ? '[Message]' : '[原消息]')).trim();
    const body = clean ? String(cleanPlaceholder(rawBody, orig) || '[Message]').trim() : rawBody;
    return `<button type="button" class="wa-quote-box${isSelf ? ' is-self' : ''}" data-master="jumpMsg" data-id="${esc(orig?.id || '')}" data-wa-id="${esc(m.quoted.id || '')}" title="${clean ? 'Jump to message' : '点击定位到原消息'}"><span class="wa-quote-sender">${esc(sender)}</span><span class="wa-quote-text">${esc(body)}</span></button>`;
  }
  function masterPinnedBannerHTML(c, list) {
    const now = Date.now();
    const pinned = list.filter(m => m && m.pinnedAt && !m.revoked && (m.pinPermanent || !m.pinUntil || Number(m.pinUntil) > now)).sort((a, b) => (b.pinnedAt || 0) - (a.pinnedAt || 0));
    if (!pinned.length) return '';
    const clean = Boolean(state.hideTranslations);
    const top = pinned[0];
    const sender = top.side === 'out' ? (clean ? 'You' : '员工') : (clean ? cleanName(c?.name, c?.waName, masterIsGroup(c) ? '' : c?.phone, 'Contact') : (c?.name || '客户'));
    const body = clean ? cleanPlaceholder(snippet(c, top), top) : snippet(c, top);
    return `<div class="wa-pinned-banner ms-pinned-banner" role="region" aria-label="${clean ? 'Pinned message' : '置顶消息'}">
      <button type="button" class="wa-pinned-jump" data-master="jumpMsg" data-id="${esc(top.id || '')}" data-wa-id="${esc(top.wa || '')}" title="${clean ? 'Jump to pinned message' : '点击定位到置顶消息'}">
        <span class="wa-pinned-ico">${icon('Pin')}</span>
        <span class="wa-pinned-text"><strong>${esc(sender)}${clean ? ': ' : '：'}</strong>${esc(body)}</span>
        ${top.pinPermanent ? `<span class="wa-pinned-perm">${clean ? 'Pinned' : '永久'}</span>` : ''}
        ${pinned.length > 1 ? `<span class="wa-pinned-count">${clean ? pinned.length : `${pinned.length} 条`}</span>` : ''}
      </button>
    </div>`;
  }
  function renderMessageBubbles(c, list, msgQuery = '') {
    const clean = Boolean(state.hideTranslations);
    const tokens = masterSearchTokens(msgQuery);
    const shownList = tokens.length ? list.filter(m => Boolean(masterMsgMatchesTokens(c, m, tokens))) : list;
    if (tokens.length && !shownList.length) return `<p class="fid-master-note">${clean ? 'No matching messages' : '当前会话中没有匹配关键词的消息'}</p>`;
    let lastDay = '', prevSide = '', prevLegacy = '', prevSender = '';
    return shownList.map(m => {
      const day = cleanDay(messageDay(m)), separator = day !== lastDay ? `<div class="fid-master-day">${esc(day)}</div>` : '';
      lastDay = day;
      if (m.type === 'handoff') {
        prevSide = ''; prevLegacy = ''; prevSender = '';
        if (clean) return separator;
        const h = m.handoff || {};
        const fromLabel = [h.fromAccountName, h.fromAccountNumber].filter(Boolean).join(' ') || '旧号';
        const toLabel = [h.toAccountName, h.toAccountNumber].filter(Boolean).join(' ') || '新号';
        const stamp = (Number(h.at) || Number(m.at)) ? fullDate(Number(h.at) || Number(m.at)).slice(5, 16) : (m.time || '');
        return `${separator}<div class="wa-handoff-divider" role="separator" aria-label="账号迁移历史划分线"><span class="wa-handoff-line" aria-hidden="true"></span><span class="wa-handoff-pill">${icon('ArrowRightLeft')}<span class="wa-handoff-text"><strong>以下由新号继续跟进</strong><span class="wa-handoff-sep">·</span><span class="wa-handoff-route">${esc(fromLabel)} → ${esc(toLabel)}</span>${stamp ? `<time class="wa-handoff-time">${esc(stamp)}</time>` : ''}</span></span><span class="wa-handoff-line" aria-hidden="true"></span></div>`;
      }
      const leg = m.legacyAccount || '', snd = m.side === 'in' ? (m.author || m.senderPhone || m.senderName || '') : '', cont = !separator && prevSide === m.side && prevLegacy === leg && prevSender === snd;
      prevSide = m.side; prevLegacy = leg; prevSender = snd;
      const senderTag = masterSenderHTML(c, m);
      const fwd = m.forwarded && !m.revoked ? `<div class="wa-forwarded-label">${icon('Forward')}<span>${clean ? 'Forwarded' : '已转发'}</span></div>` : '';
      const quote = masterQuotedHTML(c, m, list);
      const transcript = !clean && !m.revoked && m.transcript ? `<div class="fid-master-translation fid-master-transcript">${icon('FileText')}<span>转写：</span>${tokens.length ? masterHighlightText(m.transcript, tokens) : esc(m.transcript)}</div>` : '';
      const translated = !clean && !m.revoked && m.translated ? `<div class="fid-master-translation">${icon('Languages')}${tokens.length ? masterHighlightText(m.translated, tokens) : esc(m.translated)}</div>` : '';
      const legacyTag = !clean && m.legacyAccount ? '<span class="wa-msg-legacy" title="迁移前旧号历史记录">旧号</span>' : '';
      const starTag = m.starred && !m.revoked ? `<span class="wa-msg-star" title="${clean ? 'Starred' : '已加星标'}">★</span>` : '';
      const editTag = m.edited && !m.revoked ? `<span class="wa-msg-edited">${clean ? 'Edited' : '已编辑'}</span>` : '';
      const copyable = !m.revoked ? [caption(c, m), m.transcript, m.translated].filter(Boolean).join('\n') : '';
      const copyBtn = copyable ? `<button type="button" class="ms-msg-copy" data-master="copyMsg" data-id="${esc(m.id || '')}" title="${clean ? 'Copy' : '复制消息文字'}" aria-label="${clean ? 'Copy' : '复制消息文字'}">${icon('Copy')}</button>` : '';
      const rawCap = caption(c, m);
      const capText = clean ? cleanPlaceholder(rawCap, m) : rawCap;
      const isStk = m.type === 'sticker' && !m.revoked && !capText && !transcript && !translated && Boolean(mediaUrl(c, m));
      return `${separator}<div class="fid-master-msg ${m.side === 'out' ? 'out' : ''}${cont ? ' is-group-cont' : ' is-group-first'}${m.revoked ? ' is-revoked' : ''}${isStk ? ' is-sticker' : ''}" data-msg-id="${esc(m.id || '')}"${m.wa ? ` data-wa-id="${esc(m.wa)}"` : ''}><div class="fid-master-bubble">${copyBtn}${senderTag}${fwd}${quote}${mediaHTML(c, m)}${capText ? `<div class="fid-master-text">${tokens.length ? masterHighlightText(capText, tokens) : esc(capText)}</div>` : ''}${transcript}${translated}<div class="fid-master-meta">${legacyTag}${starTag}${editTag}<time>${esc(messageTime(m))}</time>${m.side === 'out' && !m.revoked ? mark(m) : ''}</div></div>${masterReactionsHTML(m)}</div>`;
    }).join('');
  }
  function dossierHTML(c, data, allMsgs) {
    if (!c) return '';
    const open = state.open;
    const starred = allMsgs.filter(m => m && m.starred && !m.revoked).sort((a, b) => (b.at || 0) - (a.at || 0));
    const tabs = `<div class="ms-dossier-tabs">
      <button type="button" class="ms-dtab${open.dossierTab !== 'starred' ? ' active' : ''}" data-master="dossierTab" data-id="profile">${icon('ContactRound')}客户档案</button>
      <button type="button" class="ms-dtab${open.dossierTab === 'starred' ? ' active' : ''}" data-master="dossierTab" data-id="starred">${icon('Star')}星标${starred.length ? ` <b>${starred.length}</b>` : ''}</button>
    </div>`;
    if (open.dossierTab === 'starred') {
      const items = starred.length
        ? starred.map(m => `<button type="button" class="ms-starred-card" data-master="jumpMsg" data-id="${esc(m.id || '')}" data-wa-id="${esc(m.wa || '')}">
            <div class="ms-starred-head"><strong>${m.side === 'out' ? '员工' : esc(c.name)}</strong><time>${esc(m.at ? fullDate(m.at).slice(5, 16) : messageTime(m))}</time></div>
            <div class="ms-starred-body">${esc(snippet(c, m))}</div>
          </button>`).join('')
        : '<p class="fid-master-note">该会话暂无星标消息</p>';
      return `<aside class="ms-dossier" aria-label="客户档案与星标">${tabs}<div class="ms-dossier-body">${items}</div></aside>`;
    }
    const number = data.accounts.find(a => a.id === c.account);
    const tagObjs = (Array.isArray(c.tags) ? c.tags : []).map(id => resolveTag(id, data)).filter(Boolean);
    const groupNames = (Array.isArray(c.groups) ? c.groups : []).map(gid => data.chatGroups.find(g => g.id === gid)?.name).filter(Boolean);
    const tasks = data.tasks.filter(task => task.customer === c.id && !task.done).sort((a, b) => (taskStartMs(a.due) || 0) - (taskStartMs(b.due) || 0));
    const qual = c.qualification && typeof c.qualification === 'object' ? c.qualification : {};
    const qualParts = [['需求', qual.demand], ['规模', qual.volume], ['地区', qual.deliveryRegion], ['时段', qual.commWindow], ['卡点', qual.objection]].filter(([, v]) => String(v || '').trim());
    const orders = rows(c.orders);
    const w = masterWaitInfo(c, data);
    const mig = c.migratedFrom;
    return `<aside class="ms-dossier" aria-label="客户档案">
      ${tabs}
      <div class="ms-dossier-body">
        <section class="ms-dsec">
          <h3>基础画像</h3>
          <dl class="ms-dl">
            <div><dt>等级</dt><dd><span class="fid-master-tier is-pwa-wrap" title="客户等级：${esc(c.tier || 'D')} 级">${window.WA_RANK_BADGE ? window.WA_RANK_BADGE(c.tier || 'D', 'sm') : `${esc(c.tier || 'D')} 级`}</span></dd></div>
            <div><dt>状态</dt><dd>${esc(STATUS_MAP[c.customerStatus] || '未标记')}${w.awaiting ? ` · <span class="${w.minutes >= 240 ? 'fid-master-late' : 'fid-master-warn'}">待回 ${esc(formatWait(w.minutes))}</span>` : ''}</dd></div>
            <div><dt>来源</dt><dd>${esc(c.source || '未知来源')}</dd></div>
            <div><dt>语言</dt><dd>${esc(c.language === 'none' ? '原文发送' : (c.language || '英语（默认）'))}</dd></div>
            <div><dt>接待号</dt><dd>${esc(number ? `${number.name}${number.number ? ' · ' + number.number : ''}` : '—')}</dd></div>
            ${groupNames.length ? `<div><dt>分组</dt><dd>${esc(groupNames.join('、'))}</dd></div>` : ''}
          </dl>
        </section>
        <section class="ms-dsec">
          <h3>客户标签</h3>
          <div class="ms-dtags">${tagObjs.length ? tagObjs.map(t => `<span class="tag ${t.color}">${esc(t.name)}${t.team ? ' · 团' : ''}</span>`).join('') : '<span class="fid-master-quiet">暂无标签</span>'}</div>
        </section>
        <section class="ms-dsec">
          <h3>待跟进任务（${tasks.length}）</h3>
          ${tasks.length ? `<ul class="ms-dlist">${tasks.map(t => `<li class="${taskIsOverdue(t.due) ? 'is-late' : ''}"><strong>${esc(t.title)}</strong><small>${esc(taskShortDue(t.due))}${taskIsOverdue(t.due) ? ' · 已逾期' : ''}</small></li>`).join('')}</ul>` : '<p class="fid-master-quiet">无未完成跟进</p>'}
        </section>
        ${qualParts.length ? `<section class="ms-dsec"><h3>需求画像</h3><dl class="ms-dl">${qualParts.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl></section>` : ''}
        ${orders.length ? `<section class="ms-dsec"><h3>订单追踪（${orders.length}）</h3><ul class="ms-dlist">${orders.map(o => `<li><strong>${esc(o.number || '—')}</strong><small>${esc(SHIP_MAP[o.shipping] || o.shipping || '待发货')} · ${esc(fullDate(o.placedAt).slice(0, 10))}</small></li>`).join('')}</ul></section>` : ''}
        <section class="ms-dsec">
          <div class="ms-dsec-head"><h3>客户备注</h3>${c.notes ? `<button type="button" class="link" data-master="copyNote">复制</button>` : ''}</div>
          <p class="ms-dnote">${esc(c.notes || '暂无备注')}</p>
        </section>
        ${mig ? `<section class="ms-dsec"><h3>换号迁移记录</h3><p class="ms-dnote">于 ${esc(fullDate(mig.at))} 从旧号「${esc(mig.accountName || mig.accountId)}${mig.accountNumber ? ' ' + esc(mig.accountNumber) : ''}」迁入当前号码。</p></section>` : ''}
      </div>
    </aside>`;
  }
  function chatHTML() {
    const open = state.open, data = open.data;
    const clean = Boolean(state.hideTranslations);
    if (open.filter === 'archives') {
      const r = selectedArchive();
      if (!r) return `<p class="fid-master-note">${clean ? 'Select an archived chat' : '选择左侧的归档快照只读查看'}</p>`;
      const matched = data.customers.find(c => c.id === r.customerId);
      const fakeCustomer = { account: r.accountId || matched?.account || '', waChat: r.waChat || matched?.waChat || '', name: r.customerName, phone: r.customerPhone };
      const msgs = renderMessageBubbles(fakeCustomer, rows(r.messages), open.msgQuery || '');
      const archTitle = clean ? cleanName(r.customerName, '', r.customerPhone, 'Archive') : `${r.customerName} · 归档快照`;
      const archSub = clean ? (r.customerPhone || fullDate(r.movedAt)) : [r.customerPhone, r.ownerName, `移入于 ${fullDate(r.movedAt)}`].filter(Boolean).join(' · ');
      return `<div class="fid-master-chat-head">
          <button type="button" class="fid-btn fid-master-back" data-master="people" aria-label="返回列表">${icon('ArrowLeft')}</button>
          <span class="avatar blue">${icon('Archive')}</span>
          <div class="ms-chat-who"><h2>${esc(archTitle)}</h2><p>${esc(archSub)}</p></div>
          <div class="ms-chat-head-ops">
            <input type="search" id="master-msg-search" class="fid-input ms-msg-search" value="${esc(open.msgQuery || '')}" placeholder="${clean ? 'Search messages…' : '搜索本快照消息…'}">
            <button type="button" class="fid-btn slim wa-master-trans-btn${clean ? ' is-off' : ''}" data-master="toggleHideTrans" aria-pressed="${clean ? 'true' : 'false'}" title="${clean ? '译文已隐藏 · 点击恢复显示' : '一键关闭翻译显示（方便截图）'}">${icon('Languages')}${clean ? '' : '<span>隐藏译文</span>'}</button>
          </div>
        </div>
        ${clean ? '' : `<div class="ms-arch-strip"><span>移入原因：<strong>${esc(r.reason || '—')}</strong></span><span>移入人：${esc(r.movedBy || '—')}（${rows(r.messages).length} 条消息）</span></div>`}
        <div class="fid-master-messages" id="master-messages" tabindex="0">${msgs || `<p class="fid-master-note">${clean ? 'No messages' : '快照内无消息'}</p>`}</div>`;
    }
    const c = selected();
    if (!c) return `<p class="fid-master-note">${clean ? 'Select a conversation' : '选择左侧的客户查看会话'}</p>`;
    const isGroup = masterIsGroup(c);
    const number = data.accounts.find(a => a.id === c.account);
    const allMsgs = rows(data.messages[c.id]);
    const pinnedHtml = masterPinnedBannerHTML(c, allMsgs);
    const messages = renderMessageBubbles(c, allMsgs, open.msgQuery || '');
    const chatTitle = clean ? cleanName(c.name, c.waName, isGroup ? '' : c.phone, isGroup ? 'WhatsApp Group' : 'Contact') : c.name;
    const chatSub = clean
      ? (isGroup ? ['WhatsApp Group', number?.number].filter(Boolean).join(' · ') : [c.phone && c.phone !== chatTitle ? c.phone : '', number?.number].filter(Boolean).join(' · '))
      : (isGroup ? ['WhatsApp 群聊', number?.name, c.language === 'none' ? '原文发送' : (c.language || '英语（默认）')] : [c.phone, number?.name, c.language === 'none' ? '原文发送' : (c.language || '英语（默认）'), c.source || '未知来源']).filter(Boolean).join(' · ');
    const msPeers = !clean && !isGroup && !c._crmExcluded && Array.isArray(c._crmCoAgents) ? c._crmCoAgents.filter(p => p && (p.name || p.siteId)) : [];
    const msCoPill = msPeers.length
      ? ` <span class="wa-coagent-pill" data-crm2-tip-host data-crm2-tip="其他共跟客服：${esc(msPeers.map(p => p.name || p.siteId).join('、'))}" data-crm2-tip-sub="团队共享客户 · 同事也有 WA 或独立站触点">${icon('UsersRound')}<span>共跟：${esc(msPeers.slice(0, 3).map(p => p.name || p.siteId).join(' · '))}${msPeers.length > 3 ? ` +${msPeers.length - 3}` : ''}</span></span>`
      : '';
    return `<div class="fid-master-chat-head">
        <button type="button" class="fid-btn fid-master-back" data-master="people" aria-label="返回客户列表">${icon('ArrowLeft')}</button>
        ${masterAvatarHtml(isGroup)}
        <div class="ms-chat-who">
          <h2>${esc(chatTitle)}${isGroup ? ` <span class="wa-group-badge">${clean ? 'Group' : '群聊'}</span>` : ''}${!clean && !isGroup && c.tier ? ` <span class="fid-master-tier is-pwa-wrap" title="客户等级：${esc(c.tier)} 级">${window.WA_RANK_BADGE ? window.WA_RANK_BADGE(c.tier, 'sm') : `${esc(c.tier)} 级`}</span>` : ''}${!clean && !isGroup && c.migratedFrom ? ' <span class="ms-migrated-chip">已换号</span>' : ''}</h2>
          <p class="ms-chat-sub"><span class="wa-sub-meta">${esc(chatSub)}</span>${msCoPill}</p>
        </div>
        <div class="ms-chat-head-ops">
          <input type="search" id="master-msg-search" class="fid-input ms-msg-search" value="${esc(open.msgQuery || '')}" placeholder="${clean ? 'Search messages…' : '搜索本会话消息…'}">
          <button type="button" class="fid-btn slim wa-master-trans-btn${clean ? ' is-off' : ''}" data-master="toggleHideTrans" aria-pressed="${clean ? 'true' : 'false'}" title="${clean ? '译文已隐藏 · 点击恢复显示' : '一键关闭翻译显示（方便截图）'}">${icon('Languages')}${clean ? '' : '<span>隐藏译文</span>'}</button>
          ${!clean && !isGroup ? `<button type="button" class="fid-btn slim${open.dossierOpen ? ' tint' : ''}" data-master="toggleDossier" title="展开/收起右侧客户档案">${icon('ContactRound')}<span>客户档案</span></button>` : ''}
        </div>
      </div>
      ${pinnedHtml}
      <div class="fid-master-messages" id="master-messages" tabindex="0" aria-label="${esc(chatTitle)}">${messages || `<p class="fid-master-note">${clean ? 'No messages yet' : '还没有会话消息'}</p>`}</div>`;
  }

  async function openSite(site, keep = '', filter = 'all', returnTab = '', { fromRoute = false } = {}) {
    const seq = ++state.openSeq;
    const entry = state.sites.find(e => e.siteId === site || e.site === site);
    const directOnly = entry?.workspaceState === 'stopped';
    const backTab = returnTab || state.open?.returnTab || state.tab || 'overview';
    state.open = {
      site,
      name: entry ? names(entry) : site,
      direct: directOnly,
      returnTab: backTab,
      data: null,
      customer: '',
      archive: '',
      filter,
      query: '',
      msgQuery: '',
      dossierOpen: true,
      dossierTab: 'profile',
      chat: Boolean(keep),
      failed: false,
    };
    if (!fromRoute && window.WA_ROUTER) {
      const target = keep
        ? window.WA_ROUTER.build('master.chat', { siteId: site, customerId: keep })
        : window.WA_ROUTER.build('master.site', { siteId: site }, filter && filter !== 'all' ? { filter } : null);
      window.WA_ROUTER.push(target, { silent: true });
    }
    render();
    let doc = directOnly
      ? await get('/api/auth/sites/data' + '?site=' + encodeURIComponent(site))
      : await get(at(site, '/api/data'));
    if (!directOnly && [0, 502, 503, 504].includes(doc.status)) {
      const fallback = await get('/api/auth/sites/data' + '?site=' + encodeURIComponent(site));
      if (fallback.status === 200) {
        doc = fallback;
        if (state.open?.site === site) state.open.direct = true;
      }
    }
    if (seq !== state.openSeq || state.open?.site !== site) return;
    if (doc.status !== 200) state.open.failed = true;
    else {
      const saved = doc.body.data && typeof doc.body.data === 'object' ? doc.body.data : {};
      const data = {
        accounts: rows(saved.accounts),
        customers: rows(saved.customers),
        tasks: rows(saved.tasks),
        tags: rows(saved.tags),
        chatGroups: rows(saved.chatGroups),
        chatArchives: rows(saved.chatArchives),
        messages: saved.messages && typeof saved.messages === 'object' ? saved.messages : {},
      };
      state.open.data = data;
      const kept = keep ? data.customers.find(c => c.id === keep) : null;
      if (kept) {
        if (masterIsGroup(kept)) state.open.filter = 'groups';
        else if (!ordered(data.customers).filter(matches).some(c => c.id === keep)) state.open.filter = 'all';
        state.open.customer = keep;
      } else {
        const visible = ordered(data.customers).filter(matches);
        state.open.customer = visible[0]?.id || '';
      }
      state.open.archive = data.chatArchives[0]?.id || '';
    }
    render();
  }
  function siteHTML() {
    const open = state.open;
    const empOpts = state.sites.map(s => `<option value="${esc(s.siteId)}"${s.siteId === open.site ? ' selected' : ''}>${esc(names(s))}（${s.totalCustomers || 0} 客户${s.workspaceState === 'stopped' ? ' · 封存' : ''}）</option>`).join('');
    const backLabel = open.returnTab === 'inspect' ? '返回子站巡检' : open.returnTab === 'directory' ? '返回客户检索' : open.returnTab === 'admin' ? '返回账号管理' : '返回作战总览';
    const bar = `<div class="fid-master-bar ms-inspect-bar">
      <button type="button" class="fid-btn slim" data-master="list">${icon('ArrowLeft')}${backLabel}</button>
      <div class="ms-emp-switch-wrap">
        <label for="master-emp-switch">巡检员工</label>
        <select id="master-emp-switch" class="fid-select">${empOpts || `<option value="${esc(open.site)}">${esc(open.name)}</option>`}</select>
      </div>
      <span class="fid-master-readonly">${icon('LockKeyhole')}${open.direct ? '封存只读' : '全程只读'}</span>
      <button type="button" class="fid-btn slim" data-master="reload">${icon('RefreshCw')}刷新</button>
    </div>`;
    if (open.failed) return bar + '<p class="fid-master-note">暂时无法读取这位员工的工作区，请稍后点击「刷新」。</p>';
    if (!open.data) return bar + '<p class="fid-master-note">正在读取…</p>';
    const replyN = open.data.customers.filter(c => masterAwaiting(c, open.data)).length;
    const followN = open.data.customers.filter(c => masterNeedsFollowup(c, open.data)).length;
    const groupN = open.data.customers.filter(masterIsGroup).length;
    const migN = open.data.customers.filter(c => !masterIsGroup(c) && Boolean(c.migratedFrom)).length;
    const archN = open.data.chatArchives.length;
    const filterItems = [['all', '全部', 0], ['reply', '待回', replyN], ['followup', '待跟进', followN], ...(groupN ? [['groups', '群聊', groupN]] : []), ...(migN ? [['migrated', '已换号', migN]] : []), ['archives', '归档', archN]];
    const filters = filterItems.map(([id, lbl, n]) =>
      `<button type="button" class="fid-wa-filter-chip${open.filter === id ? ' active' : ''}" data-master="siteFilter" data-id="${id}">${lbl}${n ? `<b>${n}</b>` : ''}</button>`
    ).join('');
    const c = open.filter === 'archives' ? null : selected();
    const showDossier = Boolean(c && !masterIsGroup(c) && open.dossierOpen);
    const allMsgs = c ? rows(open.data.messages[c.id]) : [];
    return `${bar}<div class="fid-master-site${open.chat ? ' chat-open' : ''}${showDossier ? ' has-dossier' : ''}">
      <aside class="fid-master-people" aria-label="客户列表">
        <div class="fid-master-search">
          <input id="master-search" type="search" placeholder="搜索姓名、号码或聊天内容" aria-label="搜索客户与聊天内容" value="${esc(open.query)}">
          <div class="fid-master-filters">${filters}</div>
        </div>
        <div class="fid-master-list" id="master-list">${guarded(peopleHTML, UNSHOWN)}</div>
      </aside>
      <section class="fid-master-chat${state.hideTranslations ? ' is-hide-translations' : ''}" id="master-chat">${guarded(chatHTML, UNSHOWN)}</section>
      <div id="master-dossier-slot" class="ms-dossier-slot"${showDossier ? '' : ' hidden'}>${showDossier ? guarded(() => dossierHTML(c, open.data, allMsgs), '') : ''}</div>
    </div>`;
  }

  const UNSHOWN = '<p class="fid-master-note">这部分内容暂时无法显示</p>';

  function sidebarHTML(sum) {
    const activeTab = state.open ? (state.open.returnTab || 'overview') : state.tab;
    const ovAlerts = sum.alertSites + (sum.over4h > 0 ? 1 : 0);
    const navBtn = (id, labelTxt, ico, badge = '', badgeTone = '') =>
      `<button type="button" class="ms-nav-item${!state.open && activeTab === id ? ' active' : ''}" data-master="tab" data-id="${id}" title="${esc(labelTxt)}" aria-current="${!state.open && activeTab === id ? 'page' : 'false'}">
        ${icon(ico)}<span class="ms-nav-label">${esc(labelTxt)}</span>
        ${badge ? `<span class="ms-nav-badge ${badgeTone}">${esc(badge)}</span>` : ''}
      </button>`;
    return `<aside class="ms-sidebar${state.navCollapsed ? ' is-collapsed' : ''}${state.navMobileOpen ? ' is-mobile-open' : ''}" aria-label="主管导航栏">
      <div class="ms-side-brand">
        <span class="brand-symbol is-custom-logo"><svg class="wa-brand-svg" viewBox="0 0 40 40" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><defs><linearGradient id="waDeskGradM" x1="4" y1="3" x2="36" y2="37" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#10b981"/><stop offset="52%" stop-color="#0d9488"/><stop offset="100%" stop-color="#2563eb"/></linearGradient></defs><rect width="40" height="40" rx="11" fill="url(#waDeskGradM)"/><path d="M20 8.5C13.37 8.5 8 13.42 8 19.5c0 2.48.9 4.77 2.42 6.62L9.2 31.3a.85.85 0 0 0 1.07 1.02l5.26-1.56c1.38.48 2.89.74 4.47.74 6.63 0 12-4.92 12-11S26.63 8.5 20 8.5Z" fill="#ffffff" fill-opacity="0.97"/><path d="M13.5 16.5l2.55 6.8 3.95-5.15 3.95 5.15 2.55-6.8" stroke="url(#waDeskGradM)" stroke-width="2.55" stroke-linecap="round" stroke-linejoin="round"/><circle cx="30.5" cy="9.5" r="3.2" fill="#34d399" stroke="#ffffff" stroke-width="1.6"/></svg></span>
        <div class="ms-side-brand-text"><strong>WA Desk SCRM</strong><small>主管工作台</small></div>
      </div>
      <nav class="ms-nav">
        <div class="ms-nav-sec">业务监控</div>
        ${navBtn('overview', '今日作战总览', 'LayoutDashboard')}
        ${navBtn('inspect', '子站巡检', 'ClipboardList', ovAlerts ? String(ovAlerts) : '', 'is-danger')}
        ${navBtn('directory', '全团客户与撞单', 'UsersRound', sum.collisions ? `撞单 ${sum.collisions}` : '', 'is-warn')}
        <div class="ms-nav-sec">团队资产</div>
        ${navBtn('shared', '团队公共资产', 'Tags')}
        ${navBtn('scripts', '话术库', 'MessageSquareText')}
        ${navBtn('materials', '素材管理', 'Images')}
        ${navBtn('broadcasts', '群发管理', 'Send')}
        <div class="ms-nav-sec">组织与系统</div>
        ${navBtn('admin', '账号与权限管理', 'ShieldCheck')}
        ${state.user?.role === 'admin' && typeof window.WA_TECH === 'function' ? `<button type="button" class="ms-nav-item" data-master="openTech" title="切换至 Tech 运维中心">${icon('Settings')}<span class="ms-nav-label">Tech 运维中心</span></button>` : ''}
      </nav>
      <div class="ms-side-foot">
        <button type="button" class="ms-nav-collapse" data-master="toggleNav" aria-label="${state.navCollapsed ? '展开侧边栏' : '收起侧边栏'}">${icon(state.navCollapsed ? 'PanelLeftOpen' : 'PanelLeftClose')}<span>${state.navCollapsed ? '展开' : '收起'}</span></button>
      </div>
    </aside>`;
  }

  function render() {
    const root = $('#master');
    const sum = overviewSummary();
    const pageMeta = {
      overview: ['今日作战总览', '全团销售业绩大盘、客户等级转化漏斗、客服业绩榜单与订单贡献明细。'],
      inspect: ['子站巡检', '实时汇总全团号码健康度、客户增长、SLA 超时未回、逾期待办与网页发送占比。'],
      directory: ['全团唯一客户与共跟监控', '一客一行全局去重检索客户、手机号、订单号与标签，直观查看多位客服共跟情况并支持只读巡检。'],
      shared: ['团队公共资产', '维护全站通用价格表、AI 人设与统一标准标签组，所有员工子站实时只读同步。'],
      scripts: ['话术库', '统一维护全员公共高频话术区与各员工话术文件夹；客服在 WhatsApp 与邮件回复中均可一键调用。'],
      materials: ['素材管理', '统一管理公共素材区与各员工文件夹（图片、PDF、音视频）；所有成员均可全局查看、预览并在聊天中一键发送。'],
      broadcasts: ['群发管理', '统一维护全局通用群发模板，总览全团队群发任务包、WhatsApp 账号配额资源与只读归档记录。'],
      admin: ['账号与权限管理', '管理员工独立工作区生命周期、主管、运维与管理员账号权限。'],
    };
    const activeTab = state.open ? (state.open.returnTab || 'overview') : state.tab;
    const ovAlerts = sum.alertSites + (sum.over4h > 0 ? 1 : 0);
    const [curTitle, curDesc] = state.open ? [`只读会话巡检 · ${state.open.name}`, ''] : (pageMeta[state.tab] || pageMeta.overview);
    let mainBody = '';
    if (state.open) {
      mainBody = siteHTML();
    } else if (state.tab === 'inspect') {
      mainBody = `<div class="fid-master-bar"><div><h1>${esc(curTitle)}</h1><p>${esc(curDesc)}</p></div><div class="ms-bar-ops"><button type="button" class="fid-btn" data-master="reload">${icon('RefreshCw')}刷新</button></div></div>${alertStripHTML(sum)}${kpiCardsHTML(sum)}${listHTML()}`;
    } else if (state.tab === 'directory') {
      mainBody = `<div class="fid-master-bar"><div><h1>${esc(curTitle)}</h1><p>${esc(curDesc)}</p></div><div class="ms-bar-ops"><button type="button" class="fid-btn" data-master="reload">${icon('RefreshCw')}刷新全团数据</button></div></div>${directoryHTML()}`;
    } else if (state.tab === 'shared') {
      mainBody = `<div class="fid-master-bar"><div><h1>${esc(curTitle)}</h1><p>${esc(curDesc)}</p></div><div class="ms-bar-ops"><button type="button" class="fid-btn" data-master="reload">${icon('RefreshCw')}刷新</button></div></div>${sharedHTML()}`;
    } else if (state.tab === 'scripts') {
      mainBody = `<div class="fid-master-bar"><div><h1>${esc(curTitle)}</h1><p>${esc(curDesc)}</p></div><div class="ms-bar-ops"><button type="button" class="fid-btn" data-master="reload">${icon('RefreshCw')}刷新</button></div></div>${masterScriptsHTML()}`;
    } else if (state.tab === 'materials') {
      mainBody = `<div class="fid-master-bar"><div><h1>${esc(curTitle)}</h1><p>${esc(curDesc)}</p></div><div class="ms-bar-ops"><button type="button" class="fid-btn" data-master="reload">${icon('RefreshCw')}刷新</button></div></div>${masterMaterialsHTML()}`;
    } else if (state.tab === 'broadcasts') {
      mainBody = `<div class="crm2-bc-page-wrap" data-crm2-main-broadcasts><div class="crm2-em-loading">正在加载群发管理…</div></div>`;
    } else if (state.tab === 'admin') {
      mainBody = `<div class="fid-master-bar"><div><h1>${esc(curTitle)}</h1><p>${esc(curDesc)}</p></div><div class="ms-bar-ops">${state.provisioned || state.user?.role === 'admin' ? `<button type="button" class="fid-btn blue" data-master="create">${icon('UserRoundPlus')}新建账号</button>` : ''}<button type="button" class="fid-btn" data-master="reload">${icon('RefreshCw')}刷新</button></div></div><div class="ms-admin-stack"><div class="crm2-ms-pii-host" data-crm2-master-pii></div>${adminSitesHTML()}${managersHTML()}</div>`;
    } else {
      mainBody = `<div class="fid-master-bar"><div><h1>${esc(curTitle)}</h1><p>${esc(curDesc)}</p></div><div class="ms-bar-ops"><button type="button" class="fid-btn slim" data-master="tab" data-id="inspect">${icon('ClipboardList')}子站巡检${ovAlerts ? ` (${ovAlerts})` : ''}</button>${state.provisioned || state.user?.role === 'admin' ? `<button type="button" class="fid-btn blue" data-master="create">${icon('UserRoundPlus')}新建账号</button>` : ''}<button type="button" class="fid-btn" data-master="reload">${icon('RefreshCw')}刷新</button></div></div>${alertStripHTML(sum)}<div class="crm2-ms-dash-host" data-crm2-master-dashboard></div>`;
    }

    const mobMasterNav = `<nav class="mobile-bottom-nav ms-mobile-bottom-nav" aria-label="主管移动端导航">
      ${[
        ['overview', '总览', 'LayoutDashboard', 0],
        ['inspect', '巡检', 'ClipboardList', ovAlerts],
        ['directory', '客户', 'UsersRound', sum.collisions || 0],
        ['shared', '资产', 'Tags', 0],
        ['admin', '账号', 'ShieldCheck', 0],
      ].map(([id, lbl, ico, badge]) => `<button type="button" class="mob-nav-item${!state.open && activeTab === id ? ' active' : ''}" data-master="tab" data-id="${id}"><span class="mob-nav-ico">${icon(ico)}${badge > 0 ? `<em class="mob-nav-badge">${badge > 99 ? '99+' : badge}</em>` : ''}</span><span>${lbl}</span></button>`).join('')}
    </nav>`;

    root.innerHTML = `<div class="ms-shell${state.navCollapsed ? ' is-collapsed' : ''}${state.open?.chat ? ' is-mob-chat-inspect' : ''}">
      ${sidebarHTML(sum)}
      ${state.navMobileOpen ? '<div class="ms-nav-backdrop" data-master="closeMobileNav"></div>' : ''}
      <div class="ms-main">
        <header class="fid-master-top">
          <button type="button" class="icon-button ms-mobile-menu" data-master="toggleMobileNav" aria-label="展开导航">${icon('Menu')}</button>
          <span class="fid-master-title">${esc(state.user.role === 'admin' ? '管理员视角' : '主管视角')}</span>
          <span class="ms-top-crumb">${esc(curTitle)}</span>
          <div class="ms-top-right">
            <div class="wa-tz-switcher" data-wa-tz-host="master"></div>
            <div class="wa-notify-host" data-wa-notify-host="master"></div>
            <button type="button" class="icon-button fid-notify ms-notify-btn" data-crm2-bell-btn="master" aria-label="通知中心" title="通知中心（客户动态与物流提醒）">${icon('Bell')}<span class="header-count" data-crm2-bell-count hidden></span></button>
            <span class="fid-master-user">${esc(state.user.name)}（${esc(state.user.username)}）</span>
            <button type="button" class="fid-btn slim wa-bridge-btn${window.WA_BRIDGE_GUIDE?.isInstalled?.() ? ' is-installed' : ''}" data-master="openBridgeGuide" title="${window.WA_BRIDGE_GUIDE?.isInstalled?.() ? `WA Desk SCRM 智能跳转桥 v${esc(window.WA_BRIDGE_GUIDE.version())} 已就绪（点击查看说明或下载）` : '安装 WA Desk SCRM 智能跳转桥插件（独立站零闪屏切回当前标签页）'}" aria-label="跳转插件安装指引">${icon('Puzzle')}<span class="wa-bridge-label">跳转插件</span><span class="wa-bridge-dot" aria-hidden="true"></span></button>
            <button type="button" class="fid-btn slim ms-leave-btn" data-master="leave" aria-label="退出登录">${icon('LogOut')}<span class="ms-leave-label">退出登录</span></button>
          </div>
        </header>
        <div class="fid-master-body${state.open ? ' is-inspect' : ''}">${mainBody}</div>
        ${mobMasterNav}
      </div>
    </div>`;
    paintIcons(root);
    window.WA_CRM_V2?.mountMasterRadar?.();
    window.WA_CRM_V2?.mountMasterPii?.();
    window.WA_CRM_V2?.mountBroadcasts?.();
    window.WA_TZ?.mount(root.querySelector('[data-wa-tz-host]'));
    window.WA_NOTIFY?.mount(root.querySelector('[data-wa-notify-host]'));
    const alertTotal = sum.alertSites + sum.over4h;
    window.WA_NOTIFY?.setBadge(alertTotal, { baseTitle: 'WA Desk SCRM · 主管工作台', tone: 'danger' });
    if (!state.loading && !state.failed) {
      if (state.lastAlertCount >= 0 && alertTotal > state.lastAlertCount) {
        const parts = [];
        if (sum.alertSites) parts.push(`${sum.alertSites} 个号码异常`);
        if (sum.over4h) parts.push(`${sum.over4h} 位客户超 4h 未回`);
        window.WA_NOTIFY?.notify({
          title: '主管预警 · 团队状态变动',
          body: parts.join('，') || '有新的团队 SLA 预警需要关注',
          tag: 'wa-master-alert',
          urgent: true,
          onClick: () => { state.open = null; state.tab = 'overview'; render(); },
        });
      }
      state.lastAlertCount = alertTotal;
    }
    showEnd();
  }
  function showEnd() {
    const box = $('#master-messages');
    if (!box) return;
    box.scrollTop = box.scrollHeight;
    Object.assign(state, { atEnd: true, endTop: box.scrollTop });
  }
  function showCustomer() {
    const open = state.open;
    if (!open) return;
    const c = open.filter === 'archives' ? null : selected();
    const showDossier = Boolean(c && open.dossierOpen);
    const allMsgs = c ? rows(open.data.messages[c.id]) : [];
    $('#master-list').innerHTML = guarded(peopleHTML, UNSHOWN);
    $('#master-chat').innerHTML = guarded(chatHTML, UNSHOWN);
    const slot = $('#master-dossier-slot');
    if (slot) {
      slot.hidden = !showDossier;
      slot.innerHTML = showDossier ? guarded(() => dossierHTML(c, open.data, allMsgs), '') : '';
    }
    const siteEl = $('.fid-master-site');
    if (siteEl) {
      siteEl.classList.toggle('chat-open', open.chat);
      siteEl.classList.toggle('has-dossier', showDossier);
    }
    paintIcons($('#master'));
    showEnd();
  }
  function jumpToMessage(localId, waId) {
    const box = $('#master-messages');
    if (!box) return;
    const rowsEl = [...box.querySelectorAll('.fid-master-msg')];
    const target = rowsEl.find(el => (localId && el.dataset.msgId === localId) || (waId && el.dataset.waId === waId));
    if (!target) return say('原消息不在当前筛选视图中。');
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    target.classList.remove('is-flash');
    void target.offsetWidth;
    target.classList.add('is-flash');
    setTimeout(() => target.classList.remove('is-flash'), 1600);
  }

  const actions = {
    tab: id => {
      state.open = null;
      state.navMobileOpen = false;
      state.tab = ['overview', 'inspect', 'directory', 'shared', 'scripts', 'materials', 'broadcasts', 'admin'].includes(id) ? id : 'overview';
      window.WA_ROUTER?.push(window.WA_ROUTER.build('master.tab', { tab: state.tab }), { silent: true });
      render();
      if (state.tab === 'materials') reloadMaterials();
      if (state.tab === 'scripts') reloadScripts();
      if (state.tab === 'directory' && !state.directory.loaded) loadDirectory(false);
    },
    toggleNav: () => { state.navCollapsed = !state.navCollapsed; render(); },
    toggleMobileNav: () => { state.navMobileOpen = !state.navMobileOpen; render(); },
    closeMobileNav: () => { state.navMobileOpen = false; render(); },
    ovSort: id => { state.overviewSort = id || 'default'; render(); },
    toggleIdle: () => { state.idleExpanded = !state.idleExpanded; render(); },
    toggleRadar: () => { state.directory.radarExpanded = !state.directory.radarExpanded; render(); },
    toggleRadarAll: () => { state.directory.radarShowAll = !state.directory.radarShowAll; state.directory.radarPage = 0; render(); },
    radarMode: id => { state.directory.radarMode = id || 'all'; state.directory.radarPage = 0; state.directory.radarShowAll = false; render(); },
    radarView: id => { state.directory.radarView = id === 'cards' ? 'cards' : 'table'; render(); },
    radarKpi: id => {
      const d = state.directory;
      d.radarExpanded = true;
      d.radarPage = 0;
      d.radarShowAll = false;
      if (id === 'all') {
        Object.assign(d, { radarMode: 'all', radarAgent: 'all', radarPair: '', radarTier: 'all', radarMinAgents: 0, radarQuery: '' });
      } else if (id === 'mutual' || id === 'outreach') {
        d.radarMode = d.radarMode === id ? 'all' : id;
      } else if (id === 'sa') {
        d.radarTier = d.radarTier === 'SA' ? 'all' : 'SA';
      }
      render();
    },
    radarAgent: id => {
      const d = state.directory;
      d.radarAgent = d.radarAgent === id ? 'all' : (id || 'all');
      d.radarPair = '';
      d.radarPage = 0;
      d.radarShowAll = false;
      render();
    },
    radarPair: id => {
      const d = state.directory;
      d.radarPair = d.radarPair === id ? '' : (id || '');
      d.radarAgent = 'all';
      d.radarPage = 0;
      d.radarShowAll = false;
      render();
    },
    radarTier: id => {
      const d = state.directory;
      d.radarTier = d.radarTier === id ? 'all' : (id || 'all');
      d.radarPage = 0;
      d.radarShowAll = false;
      render();
    },
    radarClear: id => {
      const d = state.directory;
      if (id === 'mode') d.radarMode = 'all';
      else if (id === 'agent') d.radarAgent = 'all';
      else if (id === 'pair') d.radarPair = '';
      else if (id === 'tier') d.radarTier = 'all';
      else if (id === 'min') d.radarMinAgents = 0;
      else if (id === 'query') d.radarQuery = '';
      d.radarPage = 0;
      render();
    },
    radarReset: () => {
      Object.assign(state.directory, { radarMode: 'all', radarAgent: 'all', radarPair: '', radarTier: 'all', radarMinAgents: 0, radarQuery: '', radarPage: 0, radarShowAll: false });
      render();
    },
    radarPage: delta => {
      state.directory.radarPage = Math.max(0, (Number(state.directory.radarPage) || 0) + Number(delta || 0));
      refreshRadarBodyInPlace();
    },
    dirJump: id => {
      state.open = null;
      state.tab = 'directory';
      Object.assign(state.directory, { filter: id || 'all', site: 'all', tier: 'all', page: 0 });
      window.WA_ROUTER?.push('/master/directory', { silent: true });
      render();
      if (!state.directory.loaded) loadDirectory(false);
    },
    dirBySite: siteId => {
      state.open = null;
      state.tab = 'directory';
      Object.assign(state.directory, { filter: 'all', site: siteId || 'all', tier: 'all', page: 0 });
      window.WA_ROUTER?.push('/master/directory', { silent: true });
      render();
      if (!state.directory.loaded) loadDirectory(false);
    },
    dirFilter: id => { state.directory.filter = id || 'all'; state.directory.page = 0; render(); },
    dirPage: delta => { state.directory.page = Math.max(0, state.directory.page + Number(delta || 0)); render(); },
    open: id => openSite(id, '', 'all', state.tab),
    openFilter: (id, el) => openSite(id, '', el?.dataset?.filter || 'all', state.tab),
    openCust: (id, el) => openSite(id, el?.dataset?.cid || '', 'all', state.tab),
    siteFilter: id => {
      if (!state.open) return;
      state.open.filter = id;
      state.open.msgQuery = '';
      state.open.chat = false;
      if (id === 'archives') state.open.archive = state.open.data.chatArchives[0]?.id || '';
      else state.open.customer = ordered(state.open.data.customers).filter(matches)[0]?.id || '';
      render();
    },
    list: () => {
      const back = state.open?.returnTab || 'overview';
      state.open = null;
      state.tab = back;
      if (window.WA_ROUTER) window.WA_ROUTER.back(window.WA_ROUTER.build('master.tab', { tab: back }));
      else load();
    },
    reload: () => {
      if (state.open) return openSite(state.open.site, state.open.customer, state.open.filter, state.open.returnTab, { fromRoute: true });
      if (state.tab === 'directory') return loadDirectory(false);
      if (state.tab === 'materials') return reloadMaterials();
      if (state.tab === 'scripts') return reloadScripts();
      if (state.tab === 'overview') window.WA_CRM_V2?.refreshAnalytics?.();
      return load();
    },
    customer: (id, btn) => {
      const hitQ = btn?.dataset?.hitQ || '';
      Object.assign(state.open, { customer: id, msgQuery: hitQ, chat: true });
      if (window.WA_ROUTER && state.open?.site) {
        window.WA_ROUTER.push(window.WA_ROUTER.build('master.chat', { siteId: state.open.site, customerId: id }), { silent: true });
      }
      render();
    },
    archive: (id, btn) => { Object.assign(state.open, { archive: id, msgQuery: btn?.dataset?.hitQ || '', chat: true }); render(); },
    toggleHideTrans: () => {
      const prevBox = $('#master-messages');
      const wasAtEnd = !prevBox || (prevBox.scrollHeight - prevBox.clientHeight - prevBox.scrollTop <= 40);
      let anchorId = '', anchorOffset = 0;
      if (prevBox && !wasAtEnd) {
        for (const row of prevBox.querySelectorAll('.fid-master-msg[data-msg-id]')) {
          if (row.offsetTop + row.offsetHeight > prevBox.scrollTop + 4) {
            anchorId = row.dataset.msgId || '';
            anchorOffset = row.offsetTop - prevBox.scrollTop;
            break;
          }
        }
      }
      state.hideTranslations = !state.hideTranslations;
      const pane = $('#master-chat');
      if (pane) {
        pane.classList.toggle('is-hide-translations', state.hideTranslations);
        pane.innerHTML = guarded(chatHTML, UNSHOWN);
        paintIcons(pane);
        const nextBox = $('#master-messages');
        if (nextBox) {
          if (wasAtEnd) nextBox.scrollTop = nextBox.scrollHeight;
          else if (anchorId) {
            const target = [...nextBox.querySelectorAll('.fid-master-msg[data-msg-id]')].find(r => r.dataset.msgId === anchorId);
            if (target) nextBox.scrollTop = Math.max(0, target.offsetTop - anchorOffset);
          }
        }
      }
    },
    people: () => {
      if (!state.open) return;
      state.open.chat = false;
      if (window.WA_ROUTER) window.WA_ROUTER.back(window.WA_ROUTER.build('master.site', { siteId: state.open.site }));
      else render();
    },
    toggleDossier: () => { if (!state.open) return; state.open.dossierOpen = !state.open.dossierOpen; showCustomer(); },
    dossierTab: id => { if (!state.open) return; state.open.dossierTab = id === 'starred' ? 'starred' : 'profile'; showCustomer(); },
    jumpMsg: (id, el) => jumpToMessage(id || '', el?.dataset?.waId || ''),
    copyMsg: id => {
      const c = state.open?.filter === 'archives' ? selectedArchive() : selected();
      const list = state.open?.filter === 'archives' ? rows(c?.messages) : rows(state.open?.data?.messages?.[c?.id]);
      const m = list.find(x => x.id === id);
      if (!m) return;
      const txt = [caption(c, m), m.transcript, m.translated].filter(Boolean).join('\n');
      say(masterCopyText(txt) ? '已复制消息文字。' : '复制失败，请手动选中复制。');
    },
    copyNote: () => {
      const c = selected();
      if (!c?.notes) return;
      say(masterCopyText(c.notes) ? '已复制客户备注。' : '复制失败，请手动选中复制。');
    },
    leave: async () => {
      await post('/api/auth/logout', {});
      window.WA_ROUTER?.replace('/login', { silent: true });
      location.reload();
    },
    openBridgeGuide: () => {
      window.WA_BRIDGE_GUIDE?.open?.();
    },
    openPasskey: () => {
      window.WA_SSO?.openEnroll?.();
    },
    openTech: () => {
      if (state.user?.role !== 'admin' || typeof window.WA_TECH !== 'function') return;
      state.active = false;
      if (state.timer) { clearInterval(state.timer); state.timer = null; }
      if (state.poll) { clearInterval(state.poll); state.poll = null; }
      window.WA_ROUTER?.push('/tech/ai', { silent: true });
      window.WA_ROUTER?.setScope('tech');
      window.WA_TECH(state.user, {
        onBack: ({ fromRoute = false } = {}) => {
          if (!fromRoute) window.WA_ROUTER?.push('/master/overview', { silent: true });
          window.WA_ROUTER?.setScope('master');
          window.WA_MASTER(state.user);
        },
      });
    },
    create: () => createForm(),
    bindSites: username => bindSitesForm(username),
    handover: username => handoverForm(username),
    waSlotsGlobal: () => waSlotsGlobalDialog(),
    waSlotsManage: async siteId => { await reloadWaSlots(); waSlotsDialog(siteId); },
    waSlotAdd: async siteId => {
      const res = await waSlotsRequest('POST', '', { siteId });
      if (res.status !== 202 && res.status !== 200) {
        return setDialogProblem(res.body?.error === 'slot-quota-reached' ? '已达到该客服的容器上限，请先调高配额。' : (res.body?.error === 'workspace-low-memory' ? '主机可用内存不足。' : '创建独立容器失败。'));
      }
      say(`已开始为 ${siteId} 启动独立容器 ${res.body.slot}（约 20 秒就绪）。`);
      await reloadWaSlots();
      waSlotsDialog(siteId);
      render();
    },
    waSlotRemove: async (siteId, el) => {
      const slot = el?.dataset?.slot || '';
      if (!siteId || !slot || slot === '1') return;
      if (!confirm(`确定销毁 ${siteId} 的独立容器 ${slot}？该容器内绑定的号码将被退出并删除数据卷。`)) return;
      const res = await waSlotsRequest('POST', '/remove', { siteId, slot });
      if (res.status !== 200) return setDialogProblem('销毁容器失败，请稍后重试。');
      say(`已销毁 ${siteId} 的独立容器 ${slot}。`);
      await reloadWaSlots();
      waSlotsDialog(siteId);
      render();
    },
    close: closeDialog,
    copy: () => {
      const input = $('#master-secret');
      const ok = masterCopyText(input?.value || '');
      const btn = $('[data-master="copy"]');
      if (btn) btn.textContent = ok ? '已复制' : '请手动复制';
    },
    reset: username => askFirst('重置密码', `重置「${label(username)}」的密码？对方会被退出登录，需要用新的临时密码重新登录。`, '重置', 'resetDo', username),
    resetDo: resetAccount,
    disable: username => askFirst('停用封存账号', `停用封存「${label(username)}」的账号？对方将无法登录并立刻下线。${stops(username) ? '工作区容器将停止，但全部历史客户库与聊天媒体完整保留，主管仍可只读查阅并可随时重新启用。' : ''}`, '确认封存', 'disableDo', username, SHORT_LEAVE_TIP),
    disableDo: username => switchAccount(username, false),
    enable: username => switchAccount(username, true),
    remove: username => removeForm(username),
    catalogSyncNow: async () => {
      if (state.catalogSyncing) return;
      state.catalogSyncing = true;
      render();
      try {
        const res = await post('/api/crm/catalog/sync', { force: true });
        const body = res.body || {};
        if (res.status === 200 && body && typeof body === 'object') {
          state.catalog = body;
          say(body.degraded
            ? `独立站同步暂不可用，已保留缓存快照（${body.error || '请稍后重试'}）。`
            : `独立站报价快照已更新：共 ${Number(body.itemCount || 0)} 个产品（${body.snapshotVersion || ''}）。`);
        } else {
          say(body?.error || '同步独立站报价快照失败，请稍后重试。');
        }
      } finally {
        state.catalogSyncing = false;
        render();
      }
    },
    sharedPricePick: () => $('#master-price-file')?.click(),
    sharedPriceImport: () => sharedPriceImportDialog(),
    sharedPriceImportDo: async site => {
      if (!site || state.sharedBusy) return;
      const buttons = [...$('#dialog').querySelectorAll('button')];
      for (const b of buttons) b.disabled = true;
      const doc = await get('/api/auth/sites/data' + '?site=' + encodeURIComponent(site) + '&fields=priceList');
      for (const b of buttons) if (b.isConnected) b.disabled = false;
      const pl = doc.status === 200 ? doc.body?.data?.priceList : null;
      if (!pl || !Array.isArray(pl.rows) || !pl.rows.length || !Array.isArray(pl.columns?.prices)) {
        return setDialogProblem('无法从该子站读取有效的价格表数据，请稍后重试。');
      }
      const payload = {
        file: String(pl.file || `${site}-price-list`).slice(0, 120),
        at: new Date().toISOString(),
        by: state.user.username,
        currency: String(pl.currency || ''),
        columns: pl.columns,
        rows: pl.rows,
      };
      await saveShared({ sharedPriceList: payload }, `已从 ${site} 导入团队标准价格表（${pl.rows.length} 个产品），全站子站实时生效。`, { inDialog: true });
    },
    sharedPriceExport: () => sharedPriceExportCsv(),
    sharedPriceCommit: async () => {
      if (!state.pendingPrice) return;
      const currency = $('#master-price-currency')?.value || '';
      const payload = { file: state.pendingPrice.file, at: new Date().toISOString(), by: state.user.username, currency, columns: state.pendingPrice.columns, rows: state.pendingPrice.rows };
      const ok = await saveShared({ sharedPriceList: payload }, '团队标准价格表已发布，全站子站实时生效。', { inDialog: true });
      if (ok) state.pendingPrice = null;
    },
    sharedPriceDelete: () => askFirst('彻底删除团队价格表', '删除后各子站将不再展示团队标准价格表（员工个人表不受影响）。确认删除？', '确认删除', 'sharedPriceDeleteDo', ''),
    sharedPriceDeleteDo: async () => {
      if (state.sharedBusy) return;
      state.sharedBusy = true;
      const buttons = [...$('#dialog').querySelectorAll('button')];
      for (const b of buttons) b.disabled = true;
      try {
        const res = await sharedWrite('DELETE', { baseVersion: state.shared.version, field: 'sharedPriceList' });
        if (res.status !== 200) {
          say(problemText(res));
          await load(true);
          return;
        }
        closeDialog();
        state.shared.version = res.body.version;
        state.shared.priceList = null;
        say('团队标准价格表已彻底删除。');
        render();
      } finally {
        state.sharedBusy = false;
        for (const b of buttons) if (b.isConnected) b.disabled = false;
      }
    },
    sharedPersonaAdd: () => sharedPersonaForm(''),
    sharedPersonaEdit: id => sharedPersonaForm(id),
    sharedPersonaImport: () => sharedPersonaImportDialog(),
    sharedPersonaImportDo: async site => {
      if (!site || state.sharedBusy) return;
      const buttons = [...$('#dialog').querySelectorAll('button')];
      for (const b of buttons) b.disabled = true;
      const doc = await get('/api/auth/sites/data' + '?site=' + encodeURIComponent(site) + '&fields=ai');
      for (const b of buttons) if (b.isConnected) b.disabled = false;
      const ai = doc.status === 200 ? doc.body?.data?.ai : null;
      const list = rows(ai?.personas).filter(p => p.id && p.name && p.text).slice(0, 20).map(p => ({
        id: String(p.id).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || nextPubId('p_'),
        name: String(p.name).trim().slice(0, 30),
        text: String(p.text).trim().slice(0, 4000),
      }));
      if (!list.length) return setDialogProblem('无法从该子站读取有效的 AI 人设，请稍后重试。');
      const defaultId = list.some(p => p.id === ai?.defaultPersona) ? ai.defaultPersona : list[0].id;
      await saveShared({ sharedPersonas: { list, defaultId } }, `已从 ${site} 导入全站通用 AI 人设（${list.length} 个），全站子站实时生效。`, { inDialog: true });
    },
    sharedPersonaDefault: async id => {
      if (!state.shared.personas.some(p => p.id === id)) return;
      await saveShared({ sharedPersonas: { list: state.shared.personas, defaultId: id } }, '已更新全站默认人设。');
    },
    sharedPersonaDelete: async id => {
      const next = state.shared.personas.filter(p => p.id !== id);
      const defaultId = next.some(p => p.id === state.shared.defaultPersona) ? state.shared.defaultPersona : (next[0]?.id || '');
      await saveShared({ sharedPersonas: { list: next, defaultId } }, '全站通用人设已删除。');
    },
    sharedGroupAdd: () => sharedGroupForm(''),
    sharedGroupEdit: id => sharedGroupForm(id),
    sharedGroupDelete: async id => {
      const next = state.shared.tagGroups.filter(g => g.id !== id);
      await saveShared({ sharedTagGroups: next }, '标准标签分组已删除。');
    },
    sharedTagAdd: id => sharedTagForm(id),
    sharedTagDelete: async (id, el) => {
      const gid = el?.dataset?.group;
      const next = state.shared.tagGroups.map(g => g.id === gid ? { ...g, tags: rows(g.tags).filter(t => t.id !== id) } : g);
      await saveShared({ sharedTagGroups: next }, '标准标签已删除。');
    },
    matZone: id => { state.materials.zone = id; state.materials.group = ''; render(); },
    matType: id => { state.materials.type = id; render(); },
    matGroup: id => { state.materials.group = id; render(); },
    matGroupAdd: () => masterMatGroupForm(),
    matGroupDel: async id => {
      const res = await matWrite('DELETE', '/groups', { json: { id } });
      if (res.status === 200) { if (state.materials.group === id) state.materials.group = ''; await reloadMaterials(); }
      else say('请先移动或删除该分组内的素材。');
    },
    matAdd: () => masterMatItemForm(''),
    matEdit: id => masterMatItemForm(id),
    matPreview: id => masterMatPreview(id),
    matDelete: async id => {
      if (!confirm('确定删除这项素材？删除后无法恢复。')) return;
      const res = await matWrite('DELETE', '/item', { json: { ids: [id] } });
      if (res.status === 200) await reloadMaterials();
    },
    scrZone: id => { state.scripts.zone = id; state.scripts.group = ''; state.scripts.onlyPinned = false; render(); },
    scrGroup: id => { state.scripts.group = id; state.scripts.onlyPinned = false; render(); },
    scrPinned: () => { state.scripts.onlyPinned = !state.scripts.onlyPinned; state.scripts.group = ''; render(); },
    scrGroupAdd: () => masterScrGroupForm(),
    scrGroupDel: async id => {
      const res = await scrWrite('DELETE', '/groups', { id });
      if (res.status === 200) { if (state.scripts.group === id) state.scripts.group = ''; await reloadScripts(); }
      else say('请先移动或删除该分组内的话术。');
    },
    scrAdd: () => masterScrItemForm(''),
    scrEdit: id => masterScrItemForm(id),
    scrPin: async id => {
      const res = await scrWrite('POST', '/pin', { id });
      if (res.status === 200) await reloadScripts();
    },
    scrDelete: async id => {
      if (!confirm('确定删除这条话术？删除后无法恢复。')) return;
      const res = await scrWrite('DELETE', '/item', { ids: [id] });
      if (res.status === 200) await reloadScripts();
    },
  };

  let masterWired = false;
  function masterApplyRoute(route) {
    if (!route || !state.active) return;
    if (route.scope === 'tech' && state.user?.role === 'admin' && typeof window.WA_TECH === 'function') {
      state.active = false;
      if (state.timer) { clearInterval(state.timer); state.timer = null; }
      if (state.poll) { clearInterval(state.poll); state.poll = null; }
      window.WA_ROUTER?.setScope('tech');
      window.WA_TECH(state.user, {
        onBack: ({ fromRoute = false } = {}) => {
          if (!fromRoute) window.WA_ROUTER?.push('/master/overview', { silent: true });
          window.WA_ROUTER?.setScope('master');
          window.WA_MASTER(state.user);
        },
      });
      return;
    }
    if (route.scope !== 'master') return;
    if ($('#dialog')?.open) closeDialog();
    const lb = document.querySelector('#wa-lightbox');
    if (lb?.open) lb.close();
    if (route.name === 'master.chat' && route.params.siteId) {
      if (state.open?.site === route.params.siteId && state.open.data) {
        Object.assign(state.open, { customer: route.params.customerId || state.open.customer, msgQuery: '', chat: true });
        render();
      } else {
        openSite(route.params.siteId, route.params.customerId || '', 'all', state.tab || 'overview', { fromRoute: true });
      }
      return;
    }
    if (route.name === 'master.site' && route.params.siteId) {
      if (state.open?.site === route.params.siteId && state.open.data) {
        state.open.chat = false;
        render();
      } else {
        openSite(route.params.siteId, '', route.query?.filter || 'all', state.tab || 'overview', { fromRoute: true });
      }
      return;
    }
    state.open = null;
    state.navMobileOpen = false;
    state.tab = ['overview', 'inspect', 'directory', 'shared', 'scripts', 'materials', 'broadcasts', 'admin'].includes(route.params.tab) ? route.params.tab : 'overview';
    render();
    if (state.tab === 'materials') reloadMaterials();
    if (state.tab === 'scripts') reloadScripts();
    if (state.tab === 'directory' && !state.directory.loaded) loadDirectory(false);
  }

  window.WA_MASTER = user => {
    const root = $('#master');
    state.user = user;
    state.active = true;
    root.hidden = false;
    root.setAttribute('aria-label', '主管视图');
    const initRoute = window.WA_ROUTER?.current();
    if (initRoute?.scope === 'master') {
      if (initRoute.name === 'master.tab') {
        state.open = null;
        state.tab = ['overview', 'inspect', 'directory', 'shared', 'scripts', 'materials', 'broadcasts', 'admin'].includes(initRoute.params.tab) ? initRoute.params.tab : 'overview';
      }
      if (initRoute.canonical) window.WA_ROUTER?.replace(initRoute.canonical, { silent: true });
    } else {
      state.open = null;
      state.tab = 'overview';
      window.WA_ROUTER?.replace('/master/overview', { silent: true });
    }
    if (!masterWired) {
    masterWired = true;
    window.WA_ROUTER?.subscribe(route => masterApplyRoute(route));
    for (const place of [root, $('#dialog')]) {
      place.addEventListener('click', event => {
        if (!state.active) return;
        const button = event.target.closest('[data-master]');
        if (button && actions[button.dataset.master]) actions[button.dataset.master](button.dataset.id, button);
      });
    }
    root.addEventListener('change', event => {
      if (!state.active) return;
      if (event.target.id === 'master-price-file') {
        const file = event.target.files?.[0];
        event.target.value = '';
        handleSharedPriceFile(file);
        return;
      }
      if (event.target.id === 'master-emp-switch' && event.target.value) {
        return openSite(event.target.value, '', 'all', state.open?.returnTab || 'overview');
      }
      if (event.target.id === 'master-dir-site') {
        state.directory.site = event.target.value;
        state.directory.page = 0;
        const box = $('#master-dir-results');
        if (box) { box.innerHTML = directoryResultsHTML(); paintIcons(box); }
        return;
      }
      if (event.target.id === 'master-dir-tier') {
        state.directory.tier = event.target.value;
        state.directory.page = 0;
        const box = $('#master-dir-results');
        if (box) { box.innerHTML = directoryResultsHTML(); paintIcons(box); }
        return;
      }
      if (event.target.id === 'master-radar-tier') {
        state.directory.radarTier = event.target.value || 'all';
        state.directory.radarPage = 0;
        render();
        return;
      }
      if (event.target.id === 'master-radar-min') {
        state.directory.radarMinAgents = Number(event.target.value || 0);
        state.directory.radarPage = 0;
        refreshRadarBodyInPlace();
        return;
      }
      if (event.target.id === 'master-radar-sort') {
        state.directory.radarSort = event.target.value || 'mutual';
        state.directory.radarPage = 0;
        refreshRadarBodyInPlace();
      }
    });
    $('#dialog').addEventListener('submit', async event => {
      if (!state.active) return;
      event.preventDefault();
      const form = event.target;
      if (form.id === 'master-create') return createAccount(form);
      if (form.id === 'master-bind-sites') return saveBindSites(form);
      if (form.id === 'master-handover') return handoverAccount(form);
      if (form.id === 'master-remove') return removeAccount(form);
      if (form.id === 'master-shared-persona') {
        const id = form.dataset.id, name = form.elements.name.value.trim(), text = form.elements.text.value.trim();
        if (!name || !text) return setDialogProblem('请填写人设名称和内容。');
        const next = state.shared.personas.slice();
        const idx = id ? next.findIndex(p => p.id === id) : -1;
        if (next.some((p, i) => i !== idx && p.name.toLowerCase() === name.toLowerCase())) return setDialogProblem('已有同名的全站通用人设，请换一个名称。');
        if (idx >= 0) next[idx] = { ...next[idx], name: name.slice(0, 30), text: text.slice(0, 4000) };
        else {
          if (next.length >= 20) return setDialogProblem('最多可建 20 个全站通用人设。');
          next.push({ id: nextPubId('p_'), name: name.slice(0, 30), text: text.slice(0, 4000) });
        }
        const defaultId = next.some(p => p.id === state.shared.defaultPersona) ? state.shared.defaultPersona : (next[0]?.id || '');
        return saveShared({ sharedPersonas: { list: next, defaultId } }, '全站通用人设已同步全站。', { inDialog: true });
      }
      if (form.id === 'master-shared-group') {
        const id = form.dataset.id, name = form.elements.name.value.trim();
        if (!name) return setDialogProblem('请填写分组名称。');
        const next = state.shared.tagGroups.slice();
        const idx = id ? next.findIndex(g => g.id === id) : -1;
        if (idx >= 0) next[idx] = { ...next[idx], name: name.slice(0, 20) };
        else next.push({ id: nextPubId('g_'), name: name.slice(0, 20), tags: [] });
        return saveShared({ sharedTagGroups: next }, '标准标签分组已同步全站。', { inDialog: true });
      }
      if (form.id === 'master-shared-tag') {
        const gid = form.dataset.group, name = form.elements.name.value.trim(), color = form.elements.color.value || 'blue';
        if (!name) return setDialogProblem('请填写标签名称。');
        const next = state.shared.tagGroups.map(g => g.id === gid ? { ...g, tags: [...rows(g.tags), { id: nextPubId('t_'), name: name.slice(0, 24), color }] } : g);
        return saveShared({ sharedTagGroups: next }, '标准标签已添加并同步全站。', { inDialog: true });
      }
      if (form.id === 'master-wa-slots-global') {
        const val = Number(form.elements.defaultMaxSlots?.value);
        if (!Number.isInteger(val) || val < 1 || val > 8) return setDialogProblem('默认容器配额需为 1–8 的整数。');
        const res = await waSlotsRequest('PUT', '/quota', { defaultMaxSlots: val });
        if (res.status !== 200) return setDialogProblem(res.body?.message || '保存失败。');
        closeDialog();
        say(`全站默认容器配额已更新为 ${val}。`);
        await reloadWaSlots();
        return render();
      }
      if (form.id === 'master-wa-slots-site') {
        const sid = form.dataset.site;
        const raw = String(form.elements.maxSlots?.value || '').trim();
        const maxSlots = raw === '' ? null : Number(raw);
        if (maxSlots !== null && (!Number.isInteger(maxSlots) || maxSlots < 1 || maxSlots > 8)) {
          return setDialogProblem('单客服配额需为 1–8 的整数，或留空继承默认值。');
        }
        const res = await waSlotsRequest('PUT', '/quota', { siteId: sid, maxSlots });
        if (res.status !== 200) return setDialogProblem(res.body?.message || '保存失败。');
        say(maxSlots === null ? `${sid} 已恢复继承全站默认配额。` : `${sid} 独立容器配额已更新为 ${maxSlots}。`);
        await reloadWaSlots();
        waSlotsDialog(sid);
        return render();
      }
      if (form.id === 'master-mat-group') {
        const zone = form.elements.zone.value, name = form.elements.name.value.trim(), note = form.elements.note.value.trim();
        if (!name) return setDialogProblem('请填写分组名称。');
        const res = await matWrite('POST', '/groups', { json: { zone, name, note } });
        if (res.status !== 200) return setDialogProblem('保存失败（可能已有同名分组）。');
        closeDialog();
        return reloadMaterials();
      }
      if (form.id === 'master-mat-item') {
        const id = form.dataset.id, zone = form.elements.zone.value, groupId = form.elements.groupId.value, type = form.elements.type.value;
        const title = form.elements.title.value.trim(), body = form.elements.body.value.trim();
        const file = form.elements.file?.files?.[0] || null;
        if (!title) return setDialogProblem('请填写素材名称。');
        if (!file && !id) return setDialogProblem('请选择要上传的文件。');
        const thumb = file && (type === 'image' || type === 'rich') ? await masterMatBuildThumb(file) : null;
        const meta = {
          ...(id ? { id } : {}),
          zone, groupId, type, title, body,
          ...(file ? { fileName: file.name, fileType: file.type } : {}),
          ...(thumb ? { thumbBytes: thumb.size, thumbType: thumb.type } : {}),
        };
        const res = file
          ? await matWrite('POST', '/item', { binary: { meta, file, thumb } })
          : await matWrite('POST', '/item', { json: meta });
        if (res.status !== 200) return setDialogProblem('上传或保存失败，请检查文件格式与大小（≤16 MB）。');
        closeDialog();
        return reloadMaterials();
      }
      if (form.id === 'master-scr-group') {
        const zone = form.elements.zone.value, name = form.elements.name.value.trim(), note = form.elements.note.value.trim();
        if (!name) return setDialogProblem('请填写分组名称。');
        const res = await scrWrite('POST', '/groups', { zone, name, note });
        if (res.status !== 200) return setDialogProblem('保存失败（可能已有同名分组）。');
        closeDialog();
        return reloadScripts();
      }
      if (form.id === 'master-scr-item') {
        const id = form.dataset.id, zone = form.elements.zone.value, groupId = form.elements.groupId.value;
        const title = form.elements.title.value.trim(), body = form.elements.body.value.trim();
        const shortcut = form.elements.shortcut.value.trim(), cnSummary = form.elements.cnSummary.value.trim();
        const pinned = Boolean(form.elements.pinned?.checked);
        if (!title || !body) return setDialogProblem('请填写话术标题和正文。');
        const res = await scrWrite('POST', '/item', { ...(id ? { id } : {}), zone, groupId, title, body, shortcut, cnSummary, pinned });
        if (res.status !== 200) return setDialogProblem(res.body?.error === 'invalid-shortcut' ? '快捷码仅支持英文字母、数字、横线或下划线。' : '保存失败。');
        closeDialog();
        return reloadScripts();
      }
    });
    $('#dialog').addEventListener('change', event => {
      if (!state.active) return;
      if (event.target.id === 'master-mat-zone-sel') {
        const gSel = $('#master-mat-group-sel');
        if (gSel) gSel.innerHTML = '<option value="">未分组</option>' + state.materials.groups.filter(g => g.zone === event.target.value).map(g => `<option value="${esc(g.id)}">${esc(g.name)}</option>`).join('');
      }
      if (event.target.id === 'master-scr-zone-sel') {
        const gSel = $('#master-scr-group-sel');
        if (gSel) gSel.innerHTML = '<option value="">未分组</option>' + state.scripts.groups.filter(g => g.zone === event.target.value).map(g => `<option value="${esc(g.id)}">${esc(g.name)}</option>`).join('');
      }
    });
    $('#dialog').addEventListener('close', () => { if (state.active) closeDialog(); });
    root.addEventListener('input', event => {
      if (!state.active) return;
      if (event.target.id === 'master-ov-search') {
        state.overviewQuery = event.target.value;
        render();
        const inp = $('#master-ov-search');
        if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
        return;
      }
      if (event.target.id === 'master-radar-search') {
        state.directory.radarQuery = event.target.value;
        state.directory.radarPage = 0;
        refreshRadarBodyInPlace();
        return;
      }
      if (event.target.id === 'master-dir-search') {
        state.directory.query = event.target.value;
        state.directory.page = 0;
        const box = $('#master-dir-results');
        if (box) { box.innerHTML = directoryResultsHTML(); paintIcons(box); }
        return;
      }
      if (event.target.id === 'master-mat-search') {
        state.materials.query = event.target.value;
        render();
        const inp = $('#master-mat-search');
        if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
        return;
      }
      if (event.target.id === 'master-scr-search') {
        state.scripts.query = event.target.value;
        render();
        const inp = $('#master-scr-search');
        if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
        return;
      }
      if (event.target.id === 'master-msg-search' && state.open) {
        state.open.msgQuery = event.target.value;
        const box = $('#master-messages');
        if (box) {
          const isArch = state.open.filter === 'archives';
          const target = isArch ? selectedArchive() : selected();
          const fakeC = isArch ? { account: target?.accountId || '', waChat: target?.waChat || '', name: target?.customerName || '' } : target;
          const msgs = isArch ? rows(target?.messages) : rows(state.open.data?.messages?.[target?.id]);
          box.innerHTML = renderMessageBubbles(fakeC, msgs, state.open.msgQuery);
          paintIcons(box);
        }
        return;
      }
      if (event.target.id !== 'master-search') return;
      state.open.query = event.target.value;
      $('#master-list').innerHTML = guarded(peopleHTML, UNSHOWN);
      paintIcons($('#master-list'));
    });
    root.addEventListener('error', event => {
      const el = event.target, holder = el.closest?.('.openwa-media');
      if (!holder || !['IMG', 'VIDEO', 'AUDIO'].includes(el.tagName)) return;
      const note = document.createElement('span');
      note.className = 'openwa-media-missing';
      note.textContent = (el.tagName === 'IMG' ? '图片' : el.tagName === 'VIDEO' ? '视频' : '语音') + '暂时无法加载';
      holder.replaceWith(note);
    }, true);
    root.addEventListener('scroll', event => {
      const box = event.target;
      if (box.id === 'master-messages' && box.scrollTop !== state.endTop) state.atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    }, true);
    root.addEventListener('load', event => { if (state.atEnd && event.target.tagName === 'IMG' && event.target.closest('#master-messages')) showEnd(); }, true);
    window.addEventListener('wa-tz-changed', () => {
      if (!state.active || !state.user) return;
      render();
      load(true);
    });
    }
    if (state.tab === 'directory') loadDirectory(false);
    if (initRoute?.name === 'master.chat' && initRoute.params.siteId) {
      openSite(initRoute.params.siteId, initRoute.params.customerId || '', 'all', 'overview', { fromRoute: true });
    } else if (initRoute?.name === 'master.site' && initRoute.params.siteId) {
      openSite(initRoute.params.siteId, '', initRoute.query?.filter || 'all', 'overview', { fromRoute: true });
    }
    return load();
  };
})();
