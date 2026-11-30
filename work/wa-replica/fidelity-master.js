// The supervisor page: what a supervisor or an administrator sees after signing in. fidelity-boot.js calls
// window.WA_MASTER(user) instead of starting the app.
// Of a sub-site it ONLY reads (/site/<id>/api/…, GET only — never writes to any employee sub-site).
// Mutations go exclusively to master endpoints: accounts (/api/auth/users/*), signing out (/api/auth/logout),
// and team public assets stored in site-master.db (/api/site/shared).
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
    body: binary ? new Blob([JSON.stringify(binary.meta) + '\n', binary.file]) : JSON.stringify(json),
  }).then(async response => ({ status: response.status, body: await response.json().catch(() => ({})) }), () => ({ status: 0, body: {} }));
  // The address of a sub-site's own server for read-only GET API calls.
  const at = (site, path) => '/site/' + encodeURIComponent(site) + path;
  const rows = value => (Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : []);
  const guarded = (make, instead) => { try { return make(); } catch { return instead; } };
  const tone = c => String(c.color || '').replace(/[^a-z]/g, '') || 'jade';
  const nextPubId = prefix => 'pub_' + prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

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

  const state = {
    user: null,
    tab: 'overview', // 'overview' | 'shared' | 'materials'
    sites: [],
    users: [],
    shared: { version: 0, priceList: null, quickReplies: [], tagGroups: [], personas: [], defaultPersona: '' },
    materials: { loaded: false, zones: [], groups: [], items: [], zone: 'public', type: 'all', group: '', query: '' },
    pendingPrice: null,
    idleExpanded: false,
    provisioned: false,
    openwaMonitor: null,
    openwaMonitorBusy: false,
    loading: true,
    failed: false,
    sharedBusy: false,
    open: null,
    atEnd: true,
    endTop: -1,
    loadSeq: 0,
    openSeq: 0,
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
  const dayOf = at => (window.WA_TZ ? window.WA_TZ.day(at) : new Date(at).toLocaleDateString('sv-SE'));
  const prevDayOf = at => (window.WA_TZ ? window.WA_TZ.prevDay(at) : dayOf(at - 86400000));
  const clock = at => (window.WA_TZ ? window.WA_TZ.clock(at) : new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }));
  const dayWord = at => (window.WA_TZ ? window.WA_TZ.dayWord(at) : (dayOf(at) === dayOf(Date.now()) ? '今天' : dayOf(at) === prevDayOf(Date.now()) ? '昨天' : dayOf(at)));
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

  async function load(quiet = false) {
    const seq = ++state.loadSeq;
    if (!quiet) {
      state.loading = true;
      render();
    }
    const tzOff = window.WA_TZ ? window.WA_TZ.offset() : new Date().getTimezoneOffset();
    const [list, accounts, sharedRes, matRes] = await Promise.all([
      get('/api/auth/sites/overview' + '?tzOffset=' + tzOff),
      get('/api/auth/users'),
      get('/api/site/shared'),
      get('/api/site/materials'),
    ]);
    if (seq !== state.loadSeq) return;
    state.failed = list.status !== 200;
    state.users = accounts.status === 200 ? rows(accounts.body.users) : [];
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
    const baseSites = state.failed ? [] : rows(list.body.sites);
    state.sites = baseSites.map(entry => ({ ...entry, site: entry.siteId, state: entry.workspaceState, link: null }));
    state.loading = false;
    if (!quiet || !state.open) render();
    const line = $('#master-workspace'), made = line && state.sites.find(entry => entry.siteId === line.dataset.id);
    if (made?.workspaceState) line.textContent = workspaceText(made.workspaceState);
    watch();
    if (!state.openwaMonitor && !state.openwaMonitorBusy) loadOpenwaMonitor(false);
    // Hydrate live OpenWA status asynchronously per ready sub-site so one slow sub-site never blocks first paint.
    const liveTargets = state.sites.filter(entry => (!entry.workspaceState || entry.workspaceState === 'ready') && !entry.disabled);
    if (!liveTargets.length) return;
    await Promise.all(liveTargets.map(async entry => {
      const link = await get(at(entry.siteId, '/api/wa/status'));
      if (seq !== state.loadSeq) return;
      entry.link = link.status === 200 ? link.body : null;
    }));
    if (seq !== state.loadSeq) return;
    if (!state.open && state.tab === 'overview') render();
  }
  async function loadOpenwaMonitor(force = false) {
    if (state.openwaMonitorBusy) return;
    state.openwaMonitorBusy = true;
    if (force && !state.open && state.tab === 'overview') render();
    const res = await get('/api/auth/openwa-monitor' + (force ? '?refresh=1' : ''));
    state.openwaMonitorBusy = false;
    if (res.status === 200 && res.body && typeof res.body === 'object') {
      state.openwaMonitor = res.body;
      if (force) say(res.body.ok ? `OpenWA 上游检查完成：最新 ${res.body.latestTag || ''}` : '暂无法连接 GitHub，已保留上次缓存状态。');
    } else if (force) {
      say('检查 OpenWA 上游版本失败，请稍后重试。');
    }
    if (!state.open && state.tab === 'overview') render();
  }
  function watch() {
    clearTimeout(watch.timer);
    if (!state.open && state.sites.some(entry => ['starting', 'stopping', 'removing'].includes(entry.workspaceState))) watch.timer = setTimeout(() => load(true), 4000);
  }

  function siteRowHTML(entry) {
    const who = `<strong>${esc(names(entry))}</strong><small>${esc(entry.employees.map(e => e.username).join('、'))}</small>`;
    const acts = `<div class="fid-master-acts">${entry.employees.map(e => `<span>${entry.employees.length > 1 ? esc(e.username) + (e.disabled ? '（已停用）' : '') + '：' : ''}${accountActs(e)}</span>`).join('')}</div>`;
    if (entry.workspaceState === 'stopped') {
      return `<tr>
        <td class="fid-master-who">${who}</td>
        <td><span class="fid-master-badge is-muted fid-master-stopped-badge">已停用封存</span></td>
        <td><strong>${entry.totalCustomers || 0}</strong></td>
        <td colspan="3" class="fid-master-quiet">工作区已停机封存（历史客户与已缓存媒体完整保留，支持只读查阅）</td>
        <td><button type="button" class="fid-btn tint slim" data-master="open" data-id="${esc(entry.siteId)}">${icon('MessagesSquare')}查看</button>${acts}</td>
      </tr>`;
    }
    if (entry.workspaceState && entry.workspaceState !== 'ready') {
      return `<tr><td class="fid-master-who">${who}</td><td colspan="5" class="fid-master-quiet">${esc(workspaceText(entry.workspaceState))}</td><td>${acts}</td></tr>`;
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
      ? `<strong>${out}</strong> <small class="fid-master-quiet">（网页 ${pct}%）</small><small class="fid-master-subline">入站 ${inn} · 网页发出 ${web}</small>`
      : '<span class="fid-master-quiet">0（入站 0）</span>';
    return `<tr${alertCls}>
      <td class="fid-master-who">${who}</td>
      <td><span class="fid-master-badge is-${stTone}"><span class="fid-master-dot ${stTone === 'on' ? 'on' : stTone === 'danger' ? 'danger' : 'warn'}"></span>${esc(stLabel)}</span></td>
      <td><strong>${entry.totalCustomers}</strong>${entry.todayNewCustomers ? `<small class="fid-master-subline">今日 +${entry.todayNewCustomers}</small>` : ''}</td>
      <td>${waitHtml}</td>
      <td>${followHtml}</td>
      <td>${msgHtml}</td>
      <td><button type="button" class="fid-btn tint slim" data-master="open" data-id="${esc(entry.siteId)}">${icon('MessagesSquare')}查看</button>${acts}</td>
    </tr>`;
  }

  function listHTML() {
    if (state.loading) return '<p class="fid-master-note">正在读取…</p>';
    if (state.failed) return '<p class="fid-master-note">暂时无法读取员工总览，请稍后点击「刷新」。</p>';
    if (!state.sites.length) return '<p class="fid-master-note">还没有员工账号。</p>';
    const alerts = state.sites.filter(isAlertSite);
    const idle = state.sites.filter(e => !isAlertSite(e) && isIdleSite(e));
    const active = state.sites.filter(e => !isAlertSite(e) && !isIdleSite(e))
      .sort((a, b) => (b.awaitingOver30mCount - a.awaitingOver30mCount) || (b.totalCustomers - a.totalCustomers));
    const safeRow = entry => guarded(() => siteRowHTML(entry), `<tr><td class="fid-master-who"><strong>${esc(entry.siteId || '')}</strong></td><td colspan="6" class="fid-master-quiet">数据读取异常</td></tr>`);
    const mainRows = [...alerts, ...active].map(safeRow).join('');
    const idleToggle = idle.length
      ? `<tr class="fid-master-idle-toggle"><td colspan="7"><button type="button" class="link" data-master="toggleIdle">${icon(state.idleExpanded ? 'ChevronUp' : 'ChevronDown')}未启用空闲子站（${idle.length}）— ${state.idleExpanded ? '点击收起' : '点击展开'}</button></td></tr>`
        + (state.idleExpanded ? idle.map(safeRow).join('') : '')
      : '';
    return `<div class="fid-table-scroll" tabindex="0" aria-label="今日作战与漏单监控表"><table class="fid-table fid-master-table"><thead><tr>${['员工', 'WhatsApp 状态', '客户数', '待我回复', '今日/逾期待办', '今日出站（网页占比）', '操作'].map(title => `<th scope="col">${title}</th>`).join('')}</tr></thead><tbody>${mainRows}${idleToggle}</tbody></table></div>`;
  }

  // ---- accounts: create, handover, reset, archive (disable), enable, destroy (remove) ----
  const ROLE = { agent: '员工', supervisor: '主管', admin: '管理员' };
  const PROBLEM = {
    'invalid-username': '登录名需为 3–32 位：小写字母、数字、点、下划线或连字符，并以字母或数字开头。', 'username-taken': '这个登录名已经有人使用。', 'invalid-name': '请填写显示名称（最多 60 个字）。',
    'invalid-password': '密码至少 8 位；留空则生成临时密码。', 'own-account': '不能在这里操作自己的账号。', forbidden: '当前账号不能执行这个操作。', 'unknown-user': '这个账号已不存在，请刷新后再试。',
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
    return ((account.role || 'agent') === 'agent' ? `<button type="button" class="link" data-master="handover" data-id="${id}">过户交接</button>` : '')
      + `<button type="button" class="link" data-master="reset" data-id="${id}">重置密码</button>`
      + (account.disabled ? `<button type="button" class="link" data-master="enable" data-id="${id}">启用</button>` : `<button type="button" class="link" data-master="disable" data-id="${id}">停用封存</button>`)
      + ((account.role || 'agent') !== 'agent' || state.provisioned ? `<button type="button" class="link danger" data-master="remove" data-id="${id}">彻底销毁</button>` : '');
  }
  function managersHTML() {
    const list = state.users.filter(user => user.role !== 'agent');
    if (state.loading || state.failed || !list.length) return '';
    const body = list.map(user => `<tr><td class="fid-master-who"><strong>${esc(user.name)}</strong><small>${esc(user.username)}</small></td><td>${ROLE[user.role] || ''}</td><td>${user.disabled ? '<span class="fid-master-warn">已停用</span>' : user.mustChangePassword ? '使用临时密码' : '正常'}</td><td><div class="fid-master-acts">${accountActs(user)}</div></td></tr>`).join('');
    return `<h2 class="fid-master-sub">主管与管理员账号</h2><div class="fid-table-scroll" tabindex="0" aria-label="主管与管理员账号表格"><table class="fid-table fid-master-table fid-master-accounts"><thead><tr>${['账号', '类型', '状态', '操作'].map(title => `<th scope="col">${title}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>`;
  }
  function openwaMonitorHTML() {
    if (state.loading || state.failed) return '';
    const m = state.openwaMonitor;
    const busy = state.openwaMonitorBusy;
    if (!m) {
      return `<section class="fid-master-openwa-card" aria-label="OpenWA 上游版本监控"><div class="fid-master-openwa-head"><div><h2>${icon('ShieldCheck')}OpenWA 网关补丁与上游监控</h2><p>正在检查上游 <code>rmyndharis/OpenWA</code> 最新发布版与补丁兼容性…</p></div><button type="button" class="fid-btn slim" data-master="openwaCheck" ${busy ? 'disabled' : ''}>${icon('RefreshCw')}${busy ? '检查中…' : '立即检查'}</button></div></section>`;
    }
    const effective = m.ok ? m : (m.stale || m);
    const badgeMap = {
      'up-to-date': ['已是最新', 'on'],
      'update-low-risk': ['有新版 · 低风险', 'warn'],
      'upstream-native': ['上游可能已原生支持', 'on'],
      'update-needs-repatch': ['需 AI 适配新补丁', 'danger'],
    };
    const [badgeText, badgeTone] = !m.ok
      ? [m.error === 'github-rate-limited' ? 'GitHub 限流' : '暂无法连 GitHub', 'muted']
      : (badgeMap[m.status] || ['已检查', 'muted']);
    const watchedHtml = Array.isArray(effective.touchedWatched) && effective.touchedWatched.length
      ? `<div class="fid-master-openwa-alert">${icon('TriangleAlert')}<span>补丁敏感文件发生变更：<code>${esc(effective.touchedWatched.join('、'))}</code></span></div>`
      : '';
    const promptBtn = effective.aiPrompt
      ? `<button type="button" class="fid-btn blue slim" data-master="openwaCopyPrompt">${icon('Copy')}复制 AI 重做补丁指令</button>`
      : '';
    const relLink = effective.latestUrl && /^https?:\/\//i.test(effective.latestUrl)
      ? `<a class="fid-btn slim" href="${esc(effective.latestUrl)}" target="_blank" rel="noopener noreferrer">查看 Release</a>`
      : '';
    return `<section class="fid-master-openwa-card is-${badgeTone}" aria-label="OpenWA 上游版本监控">
      <div class="fid-master-openwa-head">
        <div>
          <h2>${icon('ShieldCheck')}OpenWA 网关补丁与上游监控 <span class="fid-master-badge is-${badgeTone}"><span class="fid-master-dot ${badgeTone === 'on' ? 'on' : badgeTone === 'danger' ? 'danger' : 'warn'}"></span>${esc(badgeText)}</span></h2>
          <p>${esc(m.ok ? m.summary : '当前服务器暂时无法直连 GitHub API，可稍后点击「立即检查」或在命令行运行监控脚本。')}</p>
        </div>
        <div class="fid-master-openwa-btns">
          ${promptBtn}
          ${relLink}
          <button type="button" class="fid-btn slim" data-master="openwaCheck" ${busy ? 'disabled' : ''}>${icon('RefreshCw')}${busy ? '检查中…' : '立即检查'}</button>
        </div>
      </div>
      ${watchedHtml}
      <div class="fid-master-openwa-meta">
        <span>当前基线：<strong>${esc(m.pinnedTag || 'v0.33.0')}</strong></span>
        <span>补丁版本：<code>${esc(m.patchVersion || 'ctwa-referral-v1')}</code></span>
        <span>配置镜像：<code>${esc(m.configuredImage || 'wa-scrm-openwa:0.33.0-ctwa')}</code></span>
        ${effective.latestTag ? `<span>上游最新：<strong>${esc(effective.latestTag)}</strong>${effective.latestPublishedAt ? `（${esc(String(effective.latestPublishedAt).slice(0, 10))}）` : ''}</span>` : ''}
        <span>上次检查：${esc(fullDate(m.checkedAt))}${m.cached ? '（缓存）' : ''}</span>
      </div>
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
    const kind = state.provisioned && isAdmin
      ? `<fieldset class="fid-master-kinds"><legend>类型</legend>
          <label><input type="radio" name="role" value="agent" ${values.role === 'supervisor' ? '' : 'checked'}>员工：独立工作区 + WhatsApp 号码</label>
          <label><input type="radio" name="role" value="supervisor" ${values.role === 'supervisor' ? 'checked' : ''}>主管：只读查看全部员工，并可管理账号与公共资产</label>
        </fieldset>`
      : state.provisioned
        ? '<p class="fid-master-kind">类型：员工（独立工作区 + WhatsApp 号码）</p><input type="hidden" name="role" value="agent">'
        : '<p class="fid-master-kind">类型：主管（只读查看全部员工，并可管理账号与公共资产）</p><input type="hidden" name="role" value="supervisor">';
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
  function sharedQuickForm(id = '', problem = '') {
    const item = state.shared.quickReplies.find(q => q.id === id);
    showDialog(item ? '编辑公共快捷话术' : '新增公共快捷话术', `<form id="master-shared-qr" class="fid-master-form" data-id="${esc(id)}" novalidate>
      <label class="field">标题<input name="title" required maxlength="30" value="${esc(item?.title || '')}" placeholder="例如：确认规格与数量"></label>
      <label class="field">分类<input name="scope" maxlength="16" value="${esc(item?.scope || '常用')}" placeholder="例如：开场 / 报价 / 跟进 / 售后"></label>
      <label class="field">话术内容<textarea name="zh" rows="4" required maxlength="600" placeholder="全团共享话术内容，员工可直接使用或复制为个人话术微调">${esc(item?.zh || '')}</textarea></label>
      <p class="fid-master-problem" role="alert" ${problem ? '' : 'hidden'}>${esc(problem)}</p>
    </form>`, '<button type="button" class="fid-btn" data-master="close">取消</button><button type="submit" form="master-shared-qr" class="fid-btn blue">保存并同步</button>');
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
    const pl = state.shared.priceList, qrs = state.shared.quickReplies, groups = state.shared.tagGroups, personas = state.shared.personas;
    const plCount = Array.isArray(pl?.rows) ? pl.rows.length : 0;
    const hasSubsitePrice = state.sites.some(s => s.priceListSummary && s.priceListSummary.rows > 0);
    const hasSubsitePersonas = state.sites.some(s => s.personasSummary && s.personasSummary.count > 0);
    const priceSection = `<section class="fid-master-card">
      <div class="fid-master-card-head">
        <div><h2>${icon('FileText')}全站通用价格表</h2><p>存储在主站，全站所有子站自动生效（聊天自动识别产品价格 + 报价弹窗）；各子站可单独上传个人表覆盖。</p></div>
        <div class="fid-master-card-ops">
          <button type="button" class="fid-btn blue slim" data-master="sharedPricePick">${icon('File')}上传 / 替换价格表</button>
          <input type="file" id="master-price-file" accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden>
          ${hasSubsitePrice ? `<button type="button" class="fid-btn tint slim" data-master="sharedPriceImport">${icon('Copy')}从现有子站导入</button>` : ''}
          ${pl && plCount ? `<button type="button" class="fid-btn slim" data-master="sharedPriceExport">${icon('Download')}导出 CSV</button>` : ''}
          ${pl ? `<button type="button" class="fid-btn slim" data-master="sharedPriceDelete">${icon('Trash2')}彻底删除</button>` : ''}
        </div>
      </div>
      ${pl ? `<p class="fid-master-quiet">当前生效：<strong>${esc(pl.file || '全站通用价格表')}</strong> · 共 <strong>${plCount}</strong> 个产品${pl.currency ? ` · 币种 ${esc(pl.currency)}` : ''} · 更新于 ${esc(fullDate(pl.at))}</p>` : '<p class="fid-master-quiet">尚未发布全站通用价格表。</p>'}
    </section>`;
    const personaRows = personas.map(p => `<tr><td><strong>${esc(p.name)}</strong></td><td style="text-align:left"><span class="fid-ai-persona-text">${esc(String(p.text || '').replace(/\s+/g, ' ').slice(0, 140))}</span></td><td>${p.id === state.shared.defaultPersona ? '<span class="lc-pill ok">默认</span>' : `<button type="button" class="fid-btn slim" data-master="sharedPersonaDefault" data-id="${esc(p.id)}">设为默认</button>`}</td><td><button type="button" class="link" data-master="sharedPersonaEdit" data-id="${esc(p.id)}">编辑</button> <button type="button" class="link danger" data-master="sharedPersonaDelete" data-id="${esc(p.id)}">删除</button></td></tr>`).join('');
    const personaSection = `<section class="fid-master-card">
      <div class="fid-master-card-head">
        <div><h2>${icon('Sparkles')}全站通用 AI 人设</h2><p>存储在主站，全站所有子站「AI 改写」默认自动生效；各子站可在「AI 能力」中添加个人人设进行覆盖。</p></div>
        <div class="fid-master-card-ops">
          <button type="button" class="fid-btn blue slim" data-master="sharedPersonaAdd">${icon('Plus')}新增通用人设</button>
          ${hasSubsitePersonas ? `<button type="button" class="fid-btn tint slim" data-master="sharedPersonaImport">${icon('Copy')}从现有子站导入</button>` : ''}
        </div>
      </div>
      ${personas.length ? `<div class="fid-table-scroll"><table class="fid-table"><thead><tr><th>名称</th><th>人设内容</th><th>默认</th><th>操作</th></tr></thead><tbody>${personaRows}</tbody></table></div>` : '<p class="fid-master-quiet">尚未发布全站通用 AI 人设。</p>'}
    </section>`;
    const qrRows = qrs.map(q => `<tr><td><strong>${esc(q.title)}</strong></td><td>${esc(q.scope || '常用')}</td><td style="text-align:left">${esc(q.zh)}</td><td><button type="button" class="link" data-master="sharedQrEdit" data-id="${esc(q.id)}">编辑</button> <button type="button" class="link danger" data-master="sharedQrDelete" data-id="${esc(q.id)}">删除</button></td></tr>`).join('');
    const qrSection = `<section class="fid-master-card">
      <div class="fid-master-card-head">
        <div><h2>${icon('MessagesSquare')}公共快捷话术库</h2><p>员工输入 <code>/</code> 或打开快捷回复即可直接调用，也可一键复制为个人话术微调。</p></div>
        <button type="button" class="fid-btn blue slim" data-master="sharedQrAdd">${icon('Plus')}新增公共话术</button>
      </div>
      ${qrs.length ? `<div class="fid-table-scroll"><table class="fid-table"><thead><tr><th>标题</th><th>分类</th><th>内容</th><th>操作</th></tr></thead><tbody>${qrRows}</tbody></table></div>` : '<p class="fid-master-quiet">暂无公共快捷话术。</p>'}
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
    return `<div class="fid-master-shared">${priceSection}${personaSection}${qrSection}${tagSection}</div>`;
  }

  // ---- supervisor materials library tab (public zone + all employee folders) ----
  const MAT_TYPE_LABELS = { all: '全部', image: '图片', document: '文档/PDF', rich: '图文', video: '视频', audio: '音频', text: '文本' };
  const matBytesLabel = n => (!n ? '' : n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
  const matUrl = (item, dl = false) => `/api/site/materials/file?id=${encodeURIComponent(item.id)}${item.fileSha ? `&v=${encodeURIComponent(item.fileSha.slice(0, 12))}` : ''}${dl ? '&download=1' : ''}`;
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
        ? `<div class="mat-thumb is-img" data-master="matPreview" data-id="${esc(item.id)}"><img src="${esc(matUrl(item))}" alt="${esc(item.title)}" loading="lazy"></div>`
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
    const tOpts = [['image', '图片'], ['document', '文档/PDF'], ['rich', '图文'], ['video', '视频'], ['audio', '音频'], ['text', '文本']].map(([k, v]) => `<option value="${k}"${k === t ? ' selected' : ''}>${v}</option>`).join('');
    showDialog(item ? '编辑素材' : '上传 / 新增素材', `<form id="master-mat-item" class="fid-master-form" data-id="${esc(id)}" novalidate>
      <label class="field"><span>存放区域</span><select id="master-mat-zone-sel" name="zone">${zOpts}</select></label>
      <label class="field"><span>所属分组</span><select id="master-mat-group-sel" name="groupId">${gOpts}</select></label>
      <label class="field"><span>素材类型</span><select name="type">${tOpts}</select></label>
      <label class="field"><span>素材名称</span><input name="title" maxlength="80" required value="${esc(item?.title || '')}" placeholder="输入素材名称"></label>
      <label class="field"><span>上传文件（≤16 MB，文本类型可不选）</span><input type="file" name="file">${item?.hasFile ? `<small class="fid-master-quiet">当前文件：${esc(item.fileName)}（不重选则保留）</small>` : ''}</label>
      <label class="field"><span>文案 / 文本内容</span><textarea name="body" rows="4" maxlength="4000">${esc(item?.body || '')}</textarea></label>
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

  // ---- read-only sub-site inspection (customers, messages, voice transcripts, dossier, chatArchives) ----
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
  function mediaHTML(c, m) {
    const url = esc(mediaUrl(c, m)), shown = SHOWN[m.type];
    if (!url) return '';
    if (shown === 'image') return `<button type="button" class="openwa-media openwa-media-btn" data-wa-lightbox="${url}" data-wa-lightbox-alt="${m.type === 'sticker' ? '贴图' : '图片'}" aria-label="预览${m.type === 'sticker' ? '贴图' : '图片'}"><img src="${url}" alt="${m.type === 'sticker' ? '贴图' : '图片'}" loading="lazy"></button>`;
    if (shown === 'video') return `<div class="openwa-media"><video src="${url}" controls preload="none" aria-label="视频"></video></div>`;
    if (shown === 'audio') return `<div class="openwa-media"><audio src="${url}" controls preload="none" aria-label="语音"></audio></div>`;
    return `<a class="openwa-file" href="${url}&amp;download=1" download>${icon('FileDown')}<span>${esc(m.file || '文件')}</span></a>`;
  }
  const caption = (c, m) => (mediaUrl(c, m) && m.text === WORDS[m.type] ? '' : m.text || '');
  const mark = m => (m.status === 'sending' ? '<span>发送中</span>' : m.status === 'failed' ? '<span class="fid-master-warn">未发送</span>' : m.status === 'unknown' ? '<span class="fid-master-warn">结果待确认</span>'
    : m.status === 'read' || m.status === 'played' ? icon('CheckCheck') + '<span>已读</span>' : icon(m.status === 'delivered' ? 'CheckCheck' : 'Check'));
  const selected = () => state.open.data.customers.find(c => c.id === state.open.customer);
  const selectedArchive = () => state.open.data.chatArchives.find(r => r.id === state.open.archive);
  function masterAwaiting(c, data) {
    if (!c || c.engagement === 'closed') return false;
    const list = rows(data.messages[c.id]);
    const last = list.at(-1);
    if (!last || last.side !== 'in') return false;
    const atMs = Number(last.at || c.lastAt || 0), ackAt = Number(c.ackAt) || 0;
    if (ackAt > 0 && atMs > 0 && atMs <= ackAt) return false;
    const next = data.tasks.filter(t => t.customer === c.id && !t.done).sort((a, b) => (taskStartMs(a.due) || 0) - (taskStartMs(b.due) || 0))[0] || null;
    if (awaitingSuppressed(next, atMs)) return false;
    return true;
  }
  function masterNeedsFollowup(c, data) {
    if (!c || c.engagement === 'closed') return false;
    return data.tasks.some(t => t.customer === c.id && !t.done && taskIsDue(t.due));
  }
  const matches = c => {
    const f = state.open.filter || 'all';
    if (f === 'reply' && !masterAwaiting(c, state.open.data)) return false;
    if (f === 'followup' && !masterNeedsFollowup(c, state.open.data)) return false;
    const words = state.open.query.trim().toLowerCase().split(/\s+/).filter(Boolean), text = (c.name + ' ' + c.phone).toLowerCase(), digits = String(c.phone ?? '').replace(/\D/g, '');
    return words.every(word => text.includes(word) || (/^\d+$/.test(word) && digits.includes(word)));
  };
  function resolveTagName(id, data) {
    const local = data.tags.find(t => t.id === id);
    if (local) return local.name;
    for (const g of state.shared.tagGroups) {
      const hit = rows(g.tags).find(t => t.id === id);
      if (hit) return `${hit.name}（团队）`;
    }
    return '';
  }
  function peopleHTML() {
    const open = state.open;
    if (open.filter === 'archives') {
      const list = open.data.chatArchives.filter(r => !open.query.trim() || `${r.customerName} ${r.customerPhone} ${r.reason}`.toLowerCase().includes(open.query.trim().toLowerCase()));
      if (!list.length) return `<p class="fid-master-note">${open.data.chatArchives.length ? '没有匹配的归档快照' : '该员工暂无移入归档的聊天记录'}</p>`;
      return list.map(r => `<button type="button" class="fid-master-row ${r.id === open.archive ? 'selected' : ''}" data-master="archive" data-id="${esc(r.id)}">
        <span class="avatar blue">${icon('Archive')}</span>
        <span class="fid-master-row-main"><span class="fid-master-row-line"><strong>${esc(r.customerName)}</strong><time>${esc(fullDate(r.movedAt).slice(5, 10))}</time></span>
        <span class="fid-master-row-line"><span class="fid-master-preview">${esc(r.reason || '未填原因')}</span></span></span>
      </button>`).join('');
    }
    const list = ordered(open.data.customers).filter(matches);
    if (!list.length) return `<p class="fid-master-note">${open.data.customers.length ? '没有匹配的客户' : '这位员工还没有客户'}</p>`;
    return list.map(c => `<button type="button" class="fid-master-row ${c.id === open.customer ? 'selected' : ''}" data-master="customer" data-id="${esc(c.id)}" aria-label="查看${esc(c.name)}的会话">
      <span class="avatar ${tone(c)}">${esc(c.initials || [...String(c.name || '')].slice(0, 1).join(''))}</span>
      <span class="fid-master-row-main"><span class="fid-master-row-line"><strong>${esc(c.name)}${c.tier ? ` <span class="fid-master-tier">${esc(c.tier)}</span>` : ''}</strong><time>${esc(lastLabel(c))}</time></span>
      <span class="fid-master-row-line"><span class="fid-master-preview">${esc(c.preview)}</span>${c.unread > 0 ? `<span class="fid-master-unread">${Number(c.unread)}</span>` : ''}</span></span>
    </button>`).join('');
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
  function renderMessageBubbles(c, list) {
    let lastDay = '', prevSide = '', prevLegacy = '';
    return list.map(m => {
      const day = messageDay(m), separator = day !== lastDay ? `<div class="fid-master-day">${esc(day)}</div>` : '';
      lastDay = day;
      if (m.type === 'handoff') {
        prevSide = ''; prevLegacy = '';
        const h = m.handoff || {};
        const fromLabel = [h.fromAccountName, h.fromAccountNumber].filter(Boolean).join(' ') || '旧号';
        const toLabel = [h.toAccountName, h.toAccountNumber].filter(Boolean).join(' ') || '新号';
        const stamp = (Number(h.at) || Number(m.at)) ? fullDate(Number(h.at) || Number(m.at)).slice(5, 16) : (m.time || '');
        return `${separator}<div class="wa-handoff-divider" role="separator" aria-label="账号迁移历史划分线"><span class="wa-handoff-line" aria-hidden="true"></span><span class="wa-handoff-pill">${icon('ArrowRightLeft')}<span class="wa-handoff-text"><strong>以下由新号继续跟进</strong><span class="wa-handoff-sep">·</span><span class="wa-handoff-route">${esc(fromLabel)} → ${esc(toLabel)}</span>${stamp ? `<span class="wa-handoff-sep">·</span><time class="wa-handoff-time">${esc(stamp)}</time>` : ''}</span></span><span class="wa-handoff-line" aria-hidden="true"></span></div>`;
      }
      const leg = m.legacyAccount || '', cont = !separator && prevSide === m.side && prevLegacy === leg;
      prevSide = m.side; prevLegacy = leg;
      const transcript = m.transcript ? `<div class="fid-master-translation fid-master-transcript">${icon('FileText')}<span>转写：</span>${esc(m.transcript)}</div>` : '';
      const translated = m.translated ? `<div class="fid-master-translation">${icon('Languages')}${esc(m.translated)}</div>` : '';
      const legacyTag = m.legacyAccount ? '<span class="wa-msg-legacy" title="迁移前旧号历史记录">旧号</span>' : '';
      return `${separator}<div class="fid-master-msg ${m.side === 'out' ? 'out' : ''}${cont ? ' is-group-cont' : ' is-group-first'}"><div class="fid-master-bubble">${mediaHTML(c, m)}${caption(c, m) ? `<div class="fid-master-text">${esc(caption(c, m))}</div>` : ''}${transcript}${translated}</div>${masterReactionsHTML(m)}<div class="fid-master-meta">${legacyTag}<time>${esc(messageTime(m))}</time>${m.side === 'out' ? mark(m) : ''}</div></div>`;
    }).join('');
  }
  function chatHTML() {
    const open = state.open, data = open.data;
    if (open.filter === 'archives') {
      const r = selectedArchive();
      if (!r) return '<p class="fid-master-note">选择左侧的归档快照只读查看</p>';
      const matched = data.customers.find(c => c.id === r.customerId);
      const fakeCustomer = { account: r.accountId || matched?.account || '', waChat: r.waChat || matched?.waChat || '' };
      const msgs = renderMessageBubbles(fakeCustomer, rows(r.messages));
      return `<div class="fid-master-chat-head"><button type="button" class="fid-btn fid-master-back" data-master="people" aria-label="返回列表">${icon('ArrowLeft')}</button><span class="avatar blue">${icon('Archive')}</span><div><h2>${esc(r.customerName)} · 归档快照</h2><p>${esc([r.customerPhone, r.ownerName, `移入于 ${fullDate(r.movedAt)}`].filter(Boolean).join(' · '))}</p></div></div>
        <dl class="fid-master-facts"><div><dt>移入原因</dt><dd>${esc(r.reason || '—')}</dd></div><div><dt>移入人</dt><dd>${esc(r.movedBy || '—')}（${rows(r.messages).length} 条消息）</dd></div></dl>
        <div class="fid-master-messages" id="master-messages" tabindex="0">${msgs || '<p class="fid-master-note">快照内无消息</p>'}</div>`;
    }
    const c = selected();
    if (!c) return '<p class="fid-master-note">选择左侧的客户查看会话</p>';
    const number = data.accounts.find(a => a.id === c.account);
    const tags = (Array.isArray(c.tags) ? c.tags : []).map(id => resolveTagName(id, data)).filter(Boolean);
    const tasks = data.tasks.filter(task => task.customer === c.id && !task.done).sort((a, b) => (taskStartMs(a.due) || 0) - (taskStartMs(b.due) || 0));
    const qual = c.qualification && typeof c.qualification === 'object' ? c.qualification : {};
    const qualParts = [['需求', qual.demand], ['规模', qual.volume], ['地区', qual.deliveryRegion], ['时段', qual.commWindow], ['卡点', qual.objection]].filter(([, v]) => String(v || '').trim());
    const orders = rows(c.orders);
    const ordersText = orders.map(o => `${o.number || '—'}（${SHIP_MAP[o.shipping] || o.shipping || '待发货'} · ${fullDate(o.placedAt).slice(0, 10)}）`).join('；');
    const messages = renderMessageBubbles(c, rows(data.messages[c.id]));
    return `<div class="fid-master-chat-head"><button type="button" class="fid-btn fid-master-back" data-master="people" aria-label="返回客户列表">${icon('ArrowLeft')}</button><span class="avatar ${tone(c)}">${esc(c.initials || [...String(c.name || '')].slice(0, 1).join(''))}</span><div><h2>${esc(c.name)}${c.tier ? ` <span class="fid-master-tier">${esc(c.tier)} 级</span>` : ''}</h2><p>${esc([c.phone, number?.name, c.language === 'none' ? '原文发送' : (c.language || '英语（默认）'), c.source || '未知来源'].filter(Boolean).join(' · '))}</p></div></div>
      <dl class="fid-master-facts">
        <div><dt>等级与状态</dt><dd>${esc(c.tier ? c.tier + ' 级' : '未评级')} · ${esc(STATUS_MAP[c.customerStatus] || '未标记')} · 来源：${esc(c.source || '未知来源')}</dd></div>
        <div><dt>标签</dt><dd>${esc(tags.join('、') || '无')}</dd></div>
        <div><dt>待跟进</dt><dd>${tasks.length ? tasks.map(t => `${esc(t.title)}（${esc(taskShortDue(t.due))}${taskIsOverdue(t.due) ? ' · 已逾期' : ''}）`).join('；') : '无'}</dd></div>
        ${qualParts.length ? `<div><dt>需求画像</dt><dd>${qualParts.map(([k, v]) => `${esc(k)}：${esc(v)}`).join(' · ')}</dd></div>` : ''}
        ${orders.length ? `<div><dt>订单追踪</dt><dd>${esc(ordersText)}</dd></div>` : ''}
        ${c.notes ? `<div><dt>备注</dt><dd>${esc(c.notes)}</dd></div>` : ''}
      </dl>
      <div class="fid-master-messages" id="master-messages" tabindex="0" aria-label="${esc(c.name)}的会话">${messages || '<p class="fid-master-note">还没有会话消息</p>'}</div>`;
  }
  async function openSite(site, keep = '', filter = 'all') {
    const seq = ++state.openSeq;
    const entry = state.sites.find(e => e.siteId === site || e.site === site);
    const directOnly = entry?.workspaceState === 'stopped';
    state.open = { site, name: entry ? names(entry) : site, direct: directOnly, data: null, customer: '', archive: '', filter, query: '', chat: false, failed: false };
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
        chatArchives: rows(saved.chatArchives),
        messages: saved.messages && typeof saved.messages === 'object' ? saved.messages : {},
      };
      state.open.data = data;
      const visible = ordered(data.customers).filter(matches);
      state.open.customer = visible.some(c => c.id === keep) ? keep : visible[0]?.id || '';
      state.open.archive = data.chatArchives[0]?.id || '';
    }
    render();
  }
  function siteHTML() {
    const open = state.open;
    const bar = `<div class="fid-master-bar"><button type="button" class="fid-btn" data-master="list">${icon('ArrowLeft')}返回员工总览</button><h1>${esc(open.name)} 的工作区</h1><span class="fid-master-readonly">${icon('LockKeyhole')}${open.direct ? '封存只读' : '只读'}</span><button type="button" class="fid-btn" data-master="reload">${icon('RefreshCw')}刷新</button><p>${open.direct ? '当前子站已停机封存，正在直接读取封存库与本地缓存媒体（全程只读）。' : '全程只读：可查看语音转写、客户画像、订单与归档快照，不会触发 AI 或写入员工数据。'}</p></div>`;
    if (open.failed) return bar + '<p class="fid-master-note">暂时无法读取这位员工的工作区，请稍后点击「刷新」。</p>';
    if (!open.data) return bar + '<p class="fid-master-note">正在读取…</p>';
    const replyN = open.data.customers.filter(c => masterAwaiting(c, open.data)).length;
    const followN = open.data.customers.filter(c => masterNeedsFollowup(c, open.data)).length;
    const archN = open.data.chatArchives.length;
    const filters = [['all', '全部', 0], ['reply', '待我回复', replyN], ['followup', '待跟进', followN], ['archives', '归档', archN]].map(([id, label, n]) =>
      `<button type="button" class="fid-wa-filter-chip${open.filter === id ? ' active' : ''}" data-master="siteFilter" data-id="${id}">${label}${n ? `<b>${n}</b>` : ''}</button>`
    ).join('');
    return `${bar}<div class="fid-master-site ${open.chat ? 'chat-open' : ''}">
      <aside class="fid-master-people" aria-label="客户列表"><div class="fid-master-search"><input id="master-search" type="search" placeholder="搜索客户姓名、号码或归档" aria-label="搜索客户" value="${esc(open.query)}"><div class="fid-master-filters">${filters}</div></div><div class="fid-master-list" id="master-list">${guarded(peopleHTML, UNSHOWN)}</div></aside>
      <section class="fid-master-chat" id="master-chat">${guarded(chatHTML, UNSHOWN)}</section>
    </div>`;
  }

  const UNSHOWN = '<p class="fid-master-note">这部分内容暂时无法显示</p>';

  function render() {
    const root = $('#master');
    const navTabs = !state.open
      ? `<div class="fid-master-tabs" role="tablist" aria-label="主管工作台切换">
          <button type="button" role="tab" class="fid-master-tab${state.tab === 'overview' ? ' active' : ''}" data-master="tab" data-id="overview" aria-selected="${state.tab === 'overview'}">${icon('ClipboardList')}今日作战总览</button>
          <button type="button" role="tab" class="fid-master-tab${state.tab === 'shared' ? ' active' : ''}" data-master="tab" data-id="shared" aria-selected="${state.tab === 'shared'}">${icon('Tags')}团队公共资产</button>
          <button type="button" role="tab" class="fid-master-tab${state.tab === 'materials' ? ' active' : ''}" data-master="tab" data-id="materials" aria-selected="${state.tab === 'materials'}">${icon('Images')}素材管理</button>
        </div>`
      : '';
    const mainBody = state.open
      ? siteHTML()
      : state.tab === 'shared'
        ? `<div class="fid-master-bar"><h1>团队公共资产</h1><button type="button" class="fid-btn" data-master="reload">${icon('RefreshCw')}刷新</button><p>维护团队标准价格表、公共快捷话术与统一标准标签组；所有员工子站实时只读拉取合并展示，零写冲突。</p></div>${sharedHTML()}`
        : state.tab === 'materials'
          ? `<div class="fid-master-bar"><h1>素材管理</h1><button type="button" class="fid-btn" data-master="reload">${icon('RefreshCw')}刷新</button><p>统一管理公共素材区与各员工文件夹；所有成员均可全局查看、预览并在聊天中一键发送。</p></div>${masterMaterialsHTML()}`
          : `<div class="fid-master-bar"><h1>今日作战总览</h1>${state.provisioned || state.user?.role === 'admin' ? `<button type="button" class="fid-btn blue" data-master="create">${icon('UserRoundPlus')}新建账号</button>` : ''}<button type="button" class="fid-btn" data-master="reload">${icon('RefreshCw')}刷新</button><p>实时汇总各子站号码健康度、超时未回、待办逾期与网页发送占比。异常号码自动标红置顶，点击数字或「查看」可只读穿透巡检。</p></div>${listHTML()}${managersHTML()}${openwaMonitorHTML()}`;
    root.innerHTML = `<header class="fid-master-top"><div class="fid-sign-in-brand" translate="no"><span class="brand-symbol" data-icon="MessagesSquare"></span><strong>WA Desk SCRM</strong></div><span class="fid-master-title">主管视图</span>${navTabs}<div class="wa-tz-switcher" data-wa-tz-host="master"></div><span class="fid-master-user">已登录：${esc(state.user.name)}（${esc(state.user.username)}）</span><button type="button" class="fid-btn" data-master="leave">${icon('LogOut')}退出登录</button></header>
      <div class="fid-master-body">${mainBody}</div>`;
    paintIcons(root);
    window.WA_TZ?.mount(root.querySelector('[data-wa-tz-host]'));
    showEnd();
  }
  function showEnd() {
    const box = $('#master-messages');
    if (!box) return;
    box.scrollTop = box.scrollHeight;
    Object.assign(state, { atEnd: true, endTop: box.scrollTop });
  }
  function showCustomer() {
    $('#master-list').innerHTML = guarded(peopleHTML, UNSHOWN);
    $('#master-chat').innerHTML = guarded(chatHTML, UNSHOWN);
    $('.fid-master-site')?.classList.toggle('chat-open', state.open.chat);
    paintIcons($('#master'));
    showEnd();
  }

  const actions = {
    tab: id => { state.tab = ['shared', 'materials'].includes(id) ? id : 'overview'; render(); if (state.tab === 'materials') reloadMaterials(); },
    toggleIdle: () => { state.idleExpanded = !state.idleExpanded; render(); },
    open: id => openSite(id),
    openFilter: (id, el) => openSite(id, '', el?.dataset?.filter || 'all'),
    siteFilter: id => {
      if (!state.open) return;
      state.open.filter = id;
      state.open.chat = false;
      if (id === 'archives') state.open.archive = state.open.data.chatArchives[0]?.id || '';
      else state.open.customer = ordered(state.open.data.customers).filter(matches)[0]?.id || '';
      render();
    },
    list: () => { state.open = null; load(); },
    reload: () => (state.open ? openSite(state.open.site, state.open.customer, state.open.filter) : load()),
    customer: id => { Object.assign(state.open, { customer: id, chat: true }); showCustomer(); },
    archive: id => { Object.assign(state.open, { archive: id, chat: true }); showCustomer(); },
    people: () => { state.open.chat = false; showCustomer(); },
    leave: async () => {
      await post('/api/auth/logout', {});
      location.reload();
    },
    create: () => createForm(),
    openwaCheck: () => loadOpenwaMonitor(true),
    openwaCopyPrompt: async () => {
      const text = state.openwaMonitor?.aiPrompt || state.openwaMonitor?.stale?.aiPrompt || '';
      if (!text) return say('当前已是最新版本，无需重做补丁。');
      try {
        await navigator.clipboard.writeText(text);
        say('已复制 AI 补丁更新指令，直接粘贴发给 AI 即可。');
      } catch {
        showDialog('AI 补丁更新指令', `<textarea id="master-openwa-prompt" class="fid-input" rows="9" readonly style="width:100%;height:auto;padding:10px;font-family:monospace;font-size:12px">${esc(text)}</textarea>`, DONE);
      }
    },
    handover: username => handoverForm(username),
    close: closeDialog,
    copy: () => {
      $('#master-secret').select();
      $('[data-master="copy"]').textContent = document.execCommand('copy') ? '已复制' : '请手动复制';
    },
    reset: username => askFirst('重置密码', `重置「${label(username)}」的密码？对方会被退出登录，需要用新的临时密码重新登录。`, '重置', 'resetDo', username),
    resetDo: resetAccount,
    disable: username => askFirst('停用封存账号', `停用封存「${label(username)}」的账号？对方将无法登录并立刻下线。${stops(username) ? '工作区容器将停止，但全部历史客户库与聊天媒体完整保留，主管仍可只读查阅并可随时重新启用。' : ''}`, '确认封存', 'disableDo', username, SHORT_LEAVE_TIP),
    disableDo: username => switchAccount(username, false),
    enable: username => switchAccount(username, true),
    remove: username => removeForm(username),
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
    sharedQrAdd: () => sharedQuickForm(''),
    sharedQrEdit: id => sharedQuickForm(id),
    sharedQrDelete: async id => {
      const next = state.shared.quickReplies.filter(q => q.id !== id);
      await saveShared({ sharedQuickReplies: next }, '公共快捷话术已删除。');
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
      else alert('请先移动或删除该分组内的素材。');
    },
    matAdd: () => masterMatItemForm(''),
    matEdit: id => masterMatItemForm(id),
    matPreview: id => masterMatPreview(id),
    matDelete: async id => {
      if (!confirm('确定删除这项素材？删除后无法恢复。')) return;
      const res = await matWrite('DELETE', '/item', { json: { ids: [id] } });
      if (res.status === 200) await reloadMaterials();
    },
  };

  window.WA_MASTER = user => {
    const root = $('#master');
    state.user = user;
    root.hidden = false;
    for (const place of [root, $('#dialog')]) {
      place.addEventListener('click', event => {
        const button = event.target.closest('[data-master]');
        if (button && actions[button.dataset.master]) actions[button.dataset.master](button.dataset.id, button);
      });
    }
    root.addEventListener('change', event => {
      if (event.target.id === 'master-price-file') {
        const file = event.target.files?.[0];
        event.target.value = '';
        handleSharedPriceFile(file);
      }
    });
    $('#dialog').addEventListener('submit', async event => {
      event.preventDefault();
      const form = event.target;
      if (form.id === 'master-create') return createAccount(form);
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
      if (form.id === 'master-shared-qr') {
        const id = form.dataset.id, title = form.elements.title.value.trim(), scope = form.elements.scope.value.trim() || '常用', zh = form.elements.zh.value.trim();
        if (!title || !zh) return setDialogProblem('请填写标题和话术内容。');
        const next = state.shared.quickReplies.slice();
        const idx = id ? next.findIndex(q => q.id === id) : -1;
        if (idx >= 0) next[idx] = { ...next[idx], title: title.slice(0, 30), scope: scope.slice(0, 16), zh: zh.slice(0, 600) };
        else next.unshift({ id: nextPubId('qr_'), title: title.slice(0, 30), scope: scope.slice(0, 16), zh: zh.slice(0, 600) });
        return saveShared({ sharedQuickReplies: next }, '公共快捷话术已同步全站。', { inDialog: true });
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
        if (type === 'text' && !body) return setDialogProblem('请填写文本内容。');
        if (type !== 'text' && !file && !id) return setDialogProblem('请选择要上传的文件。');
        const meta = { ...(id ? { id } : {}), zone, groupId, type, title, body, ...(file ? { fileName: file.name, fileType: file.type } : {}) };
        const res = file && type !== 'text'
          ? await matWrite('POST', '/item', { binary: { meta, file } })
          : await matWrite('POST', '/item', { json: meta });
        if (res.status !== 200) return setDialogProblem('上传或保存失败，请检查文件格式与大小（≤16 MB）。');
        closeDialog();
        return reloadMaterials();
      }
    });
    $('#dialog').addEventListener('change', event => {
      if (event.target.id === 'master-mat-zone-sel') {
        const gSel = $('#master-mat-group-sel');
        if (gSel) gSel.innerHTML = '<option value="">未分组</option>' + state.materials.groups.filter(g => g.zone === event.target.value).map(g => `<option value="${esc(g.id)}">${esc(g.name)}</option>`).join('');
      }
    });
    $('#dialog').addEventListener('close', closeDialog);
    root.addEventListener('input', event => {
      if (event.target.id === 'master-mat-search') {
        state.materials.query = event.target.value;
        render();
        const inp = $('#master-mat-search');
        if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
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
      if (!state.user) return;
      render();
      load(true);
    });
    return load();
  };
})();
