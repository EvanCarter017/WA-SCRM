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
  const lcHasFollowTags = c => lcState.followTags.every(id => Array.isArray(c.tags) && c.tags.includes(id));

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
    const cur = Array.isArray(c.tags) ? c.tags : [];
    const allowed = new Set(myTags().map(t => t.id));
    const chosen = f.getAll('tags').map(String).filter(id => allowed.has(id));
    const next = [...new Set([...cur.filter(id => !allowed.has(id)), ...chosen])];
    if (next.length === cur.length && next.every(id => cur.includes(id))) return;
    c.tags = next;
    lcLog(c.id, 'profile', '同步更新客户标签');
  }

  // Collapsed tag picker for follow-up dialogs; '' when the agent has no tags yet.
  function lcTagDetails(c) {
    const cur = Array.isArray(c.tags) ? c.tags : [];
    const choices = fidTagChoices(cur);
    return choices
      ? `<details class="lc-tag-details"><summary>同步更新客户标签（当前 ${cur.length} 个）</summary><input type="hidden" name="tagsTouched" value="1"><div class="fid-tag-picker">${choices}</div></details>`
      : '';
  }

  // ============================================================================
  // Navigation & Sidebar Integration
  // ============================================================================
  const lcCustomerMenu = ['customers', 'followups', 'tags', 'tag-stats'];
  const lcChannelMenu = ['inbox', 'emails', 'broadcasts', 'chat-records', 'numbers'];
  viewIcon = id => ({
    dashboard: 'LayoutDashboard',
    inbox: 'MessageCircle',
    emails: 'Mail',
    broadcasts: 'Send',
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
      const bcActive = id === 'broadcasts' && !mobile ? Number(window.WA_CRM_V2?.state?.broadcastSummary?.activeCount || 0) : 0;
      const badge = id === 'followups' && followCount && !mobile
        ? `<span class="nav-count" title="今日到期 ${dueToday} · 已逾期 ${late} · 复联待处理 ${recontact}">${followCount}</span>`
        : id === 'inbox' && !mobile
          ? `<span class="nav-count is-wa" data-wa-inbox-badge${waUnread ? '' : ' hidden'} title="未读 WhatsApp 会话">${waUnread > 99 ? '99+' : (waUnread || '')}</span>`
          : id === 'emails' && !mobile
            ? `<span class="nav-count is-email" data-crm2-email-badge${emailAwait ? '' : ' hidden'} title="待回复客户邮件">${emailAwait > 99 ? '99+' : (emailAwait || '')}</span>`
            : id === 'broadcasts' && !mobile
              ? `<span class="nav-count is-bc" data-crm2-bc-badge${bcActive ? '' : ' hidden'} title="进行中的群发任务包">${bcActive || ''}</span>`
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
      renderItem('broadcasts', views.broadcasts) +
      renderItem('chat-records', views['chat-records']) +
      renderItem('numbers', views.numbers) +
      (operationsMenu.length ? navGroup('运营管理', 'Images', 'fidNavOperations', fid.operationsOpen, operationsMenu) : '') +
      (manager() ? '<div class="nav-caption">账户与组织</div>' + navGroup('组织管理', 'Network', 'fidNavOrg', fid.orgOpen, ['team', 'members']) : '') +
      '<div class="nav-caption">销售工具</div>' +
      renderItem('prices', views.prices) +
      renderItem('scripts', views.scripts) +
      renderItem('materials', views.materials)
    );
  };

  function renderEmailInboxHost() {
    setTimeout(() => { try { window.WA_CRM_V2?.mountEmails?.(); } catch {} }, 0);
    return '<section class="fid-page crm2-em-host-page"><div class="crm2-em-page-wrap" data-crm2-main-emails><div class="crm2-em-loading">正在加载邮件管理…</div></div></section>';
  }

  function renderBroadcastHost() {
    setTimeout(() => { try { window.WA_CRM_V2?.mountBroadcasts?.(); } catch {} }, 0);
    return '<section class="fid-page crm2-bc-host-page"><div class="crm2-bc-page-wrap" data-crm2-main-broadcasts><div class="crm2-em-loading">正在加载群发管理…</div></div></section>';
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
        lastAt: Date.now(),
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
    if (typeof window.openwaScrollListToTop === 'function') window.openwaScrollListToTop(existing.id);
    else requestAnimationFrame(() => document.querySelector('.conversation.selected')?.scrollIntoView({ block: 'nearest' }));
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
      const cTags = Array.isArray(c.tags) ? c.tags : [];
      const assigned = tags.filter(t => cTags.includes(t.id));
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
      ...filteredCustomers().map(c => [account(c.account)?.name, c.name, c.phone, lcTier(c), lcCustomerStatusLabel(c), lcHealth(c).primary?.label || '', openwaLastLabel(c), c.clientType, country(c), (Array.isArray(c.tags) ? c.tags : []).map(tag).filter(t => t && myTags().includes(t)).map(t => t.name).join('、')])];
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
    const hasPinned = list.some(x => x.pinned);
    const hasUnpinned = list.some(x => !x.pinned);
    const lastPinnedIdx = (!qRaw && hasPinned && hasUnpinned)
      ? list.reduce((acc, x, idx) => (x.pinned ? idx : acc), -1)
      : -1;
    const renderRow = (c, rowIdx = -1) => {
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
      const isPinned = Boolean(c.pinned);
      const isPinnedLast = isPinned && rowIdx === lastPinnedIdx;
      return `<button type="button" class="conversation ${selected}${isPinned ? ' is-pinned' : ''}${isPinnedLast ? ' is-pinned-last' : ''}${hasUnread ? ' has-unread' : ''}${c.muted ? ' is-muted' : ''}${selecting ? ' is-select-mode' : ''}${checked ? ' is-checked' : ''}${isGroup ? ' is-group-chat' : ''}${hasMsgHit && hit.tier === 2 ? ' is-msg-hit' : ''}" aria-label="${selecting ? (checked ? '取消选择' : '选择') : '打开'}${esc(c.name)}的${isGroup ? '群聊' : '会话'}${c.pinned ? '（已置顶）' : ''}" ${selecting ? `aria-pressed="${checked}"` : ''} data-action="${action}" data-id="${esc(c.id)}"${jumpAttrs}>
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
        if (contactHits.length) html += `<div class="wa-search-sec">联系人与备注 <span>${contactHits.length}</span></div>` + contactHits.map(c => renderRow(c, -1)).join('');
        html += `<div class="wa-search-sec">聊天内容 <span>${msgHits.length}</span></div>` + msgHits.map(c => renderRow(c, -1)).join('');
      } else {
        html = list.map((c, idx) => renderRow(c, idx)).join('');
      }
    } else {
      html = list.map((c, idx) => renderRow(c, idx)).join('');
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
  // opts.canvas = true opens the WhatsApp-Web-style blank chat canvas context menu (with search/select messages/close chat).
  function lcChatMenuOpen(c, x, y, opts = {}) {
    lcChatMenuClose();
    lcChatMenuOpenedAt = Date.now();
    const isCanvas = Boolean(opts?.canvas);
    const mobile = matchMedia('(max-width:760px)').matches;
    const menu = document.createElement('div');
    menu.className = 'chat-menu' + (isCanvas ? ' is-canvas-menu' : '') + (mobile ? ' is-sheet' : '');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', isCanvas ? `${c.name}的聊天区操作` : `${c.name}的会话`);
    const isGroup = openwaIsGroup(c);
    const hasUnread = Number(c.unread) > 0;
    const starCount = (data.messages[c.id] || []).filter(m => m && m.starred && !m.revoked).length;
    menu.innerHTML = (mobile ? `<span class="wa-sheet-handle" aria-hidden="true"></span><div class="chat-menu-head"><strong>${esc(c.name)}</strong><small>${esc(isGroup ? 'WhatsApp 群聊' : (c.phone || ''))}</small></div>` : '')
      + `<button type="button" class="chat-menu-item" role="menuitem" data-info-chat="${esc(c.id)}">${icon(isGroup ? 'UsersRound' : 'UserRoundPlus')}${isGroup ? '群组信息' : '联系人信息'}</button>`
      + (isCanvas ? `<button type="button" class="chat-menu-item" role="menuitem" data-search-chat="${esc(c.id)}">${icon('Search')}搜索消息</button>` : '')
      + (isCanvas ? `<button type="button" class="chat-menu-item" role="menuitem" data-select-msgs-chat="${esc(c.id)}">${icon('CheckCircle2')}选择消息</button>` : '')
      + `<button type="button" class="chat-menu-item" role="menuitem" data-mute-chat="${esc(c.id)}">${icon(c.muted ? 'Bell' : 'BellOff')}${c.muted ? '取消静音' : '静音通知'}</button>`
      + `<button type="button" class="chat-menu-item" role="menuitem" data-pin-chat="${esc(c.id)}">${icon(c.pinned ? 'PinOff' : 'Pin')}${c.pinned ? '取消置顶' : '置顶'}</button>`
      + `<button type="button" class="chat-menu-item" role="menuitem" data-unread-chat="${esc(c.id)}">${icon('Mail')}${hasUnread ? '标记为已读' : '标记为未读'}</button>`
      + (isGroup ? '' : `<button type="button" class="chat-menu-item" role="menuitem" data-star-chat="${esc(c.id)}">${icon('Heart')}${c.star ? '移出“特别关注”' : '添加到“特别关注”'}</button>`)
      + (isGroup ? '' : `<button type="button" class="chat-menu-item" role="menuitem" data-group-chat="${esc(c.id)}">${icon('Layers')}${isCanvas ? '添加到列表' : '更改列表'}</button>`)
      + (isGroup ? '' : `<button type="button" class="chat-menu-item" role="menuitem" data-tag-chat="${esc(c.id)}">${icon('Tag')}设置标签</button>`)
      + (isGroup ? '' : `<button type="button" class="chat-menu-item" role="menuitem" data-broadcast-chat="${esc(c.id)}">${icon('Send')}挂入群发队列</button>`)
      + (isCanvas ? `<button type="button" class="chat-menu-item" role="menuitem" data-starred-msgs-chat="${esc(c.id)}">${icon('Star')}已加星标消息${starCount ? ` (${starCount})` : ''}</button>` : '')
      + `<button type="button" class="chat-menu-item" role="menuitem" data-archive-chat="${esc(c.id)}">${icon('Archive')}${c.archived ? '取消归档' : '归档聊天'}</button>`
      + (!isCanvas && !isGroup ? `<button type="button" class="chat-menu-item" role="menuitem" data-select-chat="${esc(c.id)}">${icon('CheckCircle2')}多选会话</button>` : '')
      + (!isGroup && (lcAwaitingReply(c) || lcIsRecontact(c)) ? `<button type="button" class="chat-menu-item" role="menuitem" data-ack-chat="${esc(c.id)}">${icon('Check')}标为无需回复</button>` : '')
      + (isCanvas ? `<button type="button" class="chat-menu-item" role="menuitem" data-close-chat="${esc(c.id)}">${icon('XCircle')}关闭聊天</button>` : '')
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
      const pad = 12;
      const left = Math.max(pad, Math.min(x, innerWidth - box.width - pad));
      const fitsBelow = y + box.height + pad <= innerHeight;
      const top = fitsBelow
        ? Math.max(pad, y)
        : Math.max(pad, Math.min(y - box.height, innerHeight - box.height - pad));
      menu.style.left = `${Math.round(left)}px`;
      menu.style.top = `${Math.round(top)}px`;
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
    if (pinned && typeof window.openwaScrollListToTop === 'function') window.openwaScrollListToTop(c.id);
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
      fid.waScriptsOpen = false;
      fid.waInfoOpen = true;
      fid.waInfoTab = 'info';
      render();
      return;
    }
    const searchItem = event.target.closest?.('[data-search-chat]');
    if (searchItem) {
      lcChatMenuClose();
      if (!fid.waChatSearchOpen) fidActions.waToggleChatSearch?.();
      else $('#wa-chat-search-input')?.focus();
      return;
    }
    const selMsgsItem = event.target.closest?.('[data-select-msgs-chat]');
    if (selMsgsItem) {
      const c = customer(selMsgsItem.dataset.selectMsgsChat) || selectedCustomer();
      lcChatMenuClose();
      if (c && typeof openwaEnterMsgSelect === 'function') openwaEnterMsgSelect(c);
      return;
    }
    const starredItem = event.target.closest?.('[data-starred-msgs-chat]');
    if (starredItem) {
      const id = starredItem.dataset.starredMsgsChat;
      lcChatMenuClose();
      if (typeof openwaShowStarred === 'function') openwaShowStarred(id);
      return;
    }
    const closeChatItem = event.target.closest?.('[data-close-chat]');
    if (closeChatItem) {
      lcChatMenuClose();
      if (typeof openwaExitMsgSelect === 'function') openwaExitMsgSelect(false);
      fid.chatOpen = false;
      fid.waInfoOpen = false;
      fid.waChatSearchOpen = false;
      ui.mobileChat = false;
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
    const bcItem = event.target.closest?.('[data-broadcast-chat]');
    if (bcItem) {
      const id = bcItem.dataset.broadcastChat;
      lcChatMenuClose();
      const c = customer(id);
      if (c && typeof window.WA_CRM_V2?.enqueueFromChat === 'function') {
        window.WA_CRM_V2.enqueueFromChat(c);
      } else {
        toast('群发服务尚未就绪，请稍后重试。');
      }
      return;
    }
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
    const isCanvas = menu.classList.contains('is-canvas-menu');
    const id = menu.querySelector('[data-pin-chat]')?.dataset?.pinChat || '';
    lcChatMenuClose();
    if (isCanvas) $('#composer-text')?.focus({ preventScroll: true });
    else if (id) [...document.querySelectorAll('#conversation-list .conversation[data-id]')].find(row => row.dataset.id === id)?.focus();
  });
  addEventListener('scroll', event => {
    if (event.target?.closest?.('.chat-menu') || matchMedia('(max-width:760px)').matches) return;
    if (!document.querySelector('.chat-menu')) return;
    const t = event.target;
    if (t !== document && t !== document.documentElement && t !== document.body && t?.id !== 'conversation-list' && t?.id !== 'messages') return;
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
    const sugHost = `<div class="crm2-inbox-sug-host" id="crm2-inbox-sug-host" data-local-cid="${cid}" hidden></div>`;
    return html.replace('<div class="source-strip">', strip + sugHost + '<div class="source-strip">');
  };

  toolsRailHTML = function(c) {
    const isGroup = openwaIsGroup(c);
    const t = (label, action, glyph, needs = false, extra = '', cls = '', noGroup = false) =>
      `<button type="button" class="icon-button${cls ? ' ' + cls : ''}" data-action="${action}" ${fidActionID(c?.id || '')} ${extra} aria-label="${label}" title="${label}" ${(needs && !c) || (noGroup && isGroup) ? 'disabled' : ''}>${icon(glyph)}</button>`;
    const starCount = c ? (data.messages[c.id] || []).filter(m => m.starred && !m.revoked).length : 0;
    const starBtn = `<button type="button" class="icon-button${starCount ? ' has-dot' : ''}" data-action="openwaShowStarred" ${fidActionID(c?.id || '')} aria-label="星标消息" title="${starCount ? '星标消息（' + starCount + ' 条）' : '星标消息'}" ${!c ? 'disabled' : ''}>${icon('Star')}${starCount ? `<span class="tool-badge">${starCount > 99 ? '99+' : starCount}</span>` : ''}</button>`;
    const scriptsOpen = Boolean(fid.waScriptsOpen);
    const scriptsBtn = `<button type="button" class="icon-button${scriptsOpen ? ' is-active' : ''}" data-action="waToggleScriptsDrawer" aria-label="话术库" aria-pressed="${scriptsOpen}" title="${scriptsOpen ? '收起话术库抽屉' : '展开话术库抽屉'}">${icon('MessageSquareText')}</button>`;
    return `<aside class="tool-rail" aria-label="会话工具">
      ${t('会话筛选', 'fidChatFilters', 'Filter')}
      ${scriptsBtn}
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
    en: '', 'en-us': '', 'en-gb': '', english: '', 英语: '', 英文: '',
    'es-pr': '西班牙语 (波多黎各)', 波多黎各西语: '西班牙语 (波多黎各)', '西班牙语 (波多黎各)': '西班牙语 (波多黎各)',
    'es-us': '西班牙语 (美国·拉美)', 'es-419': '西班牙语 (美国·拉美)', '西班牙语 (美国·拉美)': '西班牙语 (美国·拉美)',
    'es-mx': '西班牙语 (墨西哥)', '西班牙语 (墨西哥)': '西班牙语 (墨西哥)',
    es: '西班牙语 (美国·拉美)', spanish: '西班牙语 (美国·拉美)', español: '西班牙语 (美国·拉美)', 西班牙语: '西班牙语 (美国·拉美)',
    pt: '葡萄牙语', 'pt-br': '葡萄牙语', portuguese: '葡萄牙语', português: '葡萄牙语', 葡萄牙语: '葡萄牙语',
    fr: '法语', french: '法语', français: '法语', 法语: '法语',
    de: '德语', german: '德语', deutsch: '德语', 德语: '德语',
    it: '意大利语', italian: '意大利语', italiano: '意大利语', 意大利语: '意大利语',
    ar: '阿拉伯语', arabic: '阿拉伯语', 阿拉伯语: '阿拉伯语',
    ru: '俄语', russian: '俄语', 俄语: '俄语',
    ja: '日语', japanese: '日语', 日语: '日语',
    ko: '韩语', korean: '韩语', 韩语: '韩语',
    vi: '越南语', vietnamese: '越南语', 越南语: '越南语',
    id: '印尼语', indonesian: '印尼语', 印尼语: '印尼语',
    zh: '中文', 'zh-cn': '中文', 'zh-tw': '中文', chinese: '中文', 中文: '中文',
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
    const countryHint = lcResolveCountryCode(get('country'), state);
    const hadRawPlus = /(?:^|&)(?:phone|tel|whatsapp|mobile)=\+/i.test(qs);
    const parsedPhone = lcParseDeepLinkPhone(rawPhone, { countryHint, hadRawPlus });
    const dialId = parsedPhone.dialId;
    const localPhone = parsedPhone.localPhone;
    const e164Digits = parsedPhone.e164Digits;
    const country = countryHint || lcDialSpec(dialId).country || 'US';
    const isPrDeepLink = country === 'PR' || /^1(?:787|939)\d{7}$/.test(e164Digits) || /\b00[6-9]\d{2}\b/.test(address);
    const rawLang = get('language', 'lang');
    const rawLangKey = rawLang.toLowerCase();
    let mappedLang = Object.hasOwn(LC_LANG_ALIASES, rawLangKey) ? LC_LANG_ALIASES[rawLangKey] : rawLang;
    if (isPrDeepLink && mappedLang === '西班牙语 (美国·拉美)' && rawLangKey !== 'es-mx') {
      mappedLang = '西班牙语 (波多黎各)';
    }
    let langAllowed = false;
    try { langAllowed = typeof AI_CUSTOMER_LANGUAGES !== 'undefined' && AI_CUSTOMER_LANGUAGES.includes(mappedLang); } catch {}
    const language = langAllowed || mappedLang === 'none' ? mappedLang : '';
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
      c.tags = (Array.isArray(c.tags) ? c.tags : []).filter(t => t !== id);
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
      if (typeof window.openwaScrollListToTop === 'function') window.openwaScrollListToTop(c.id);
      else requestAnimationFrame(() => document.querySelector('.conversation.selected')?.scrollIntoView({ block: 'nearest' }));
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
        lastAt: Date.now(),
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
      if (ui.view === 'inbox' && typeof window.openwaScrollListToTop === 'function') window.openwaScrollListToTop(c.id);
      render();
      if (ui.view === 'inbox' && typeof window.openwaScrollListToTop === 'function') window.openwaScrollListToTop(c.id);
      else requestAnimationFrame(() => document.querySelector('.conversation.selected')?.scrollIntoView({ block: 'nearest' }));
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
    if (typeof window.openwaScrollListToTop === 'function') window.openwaScrollListToTop(dup.id);
    render();
    if (typeof window.openwaScrollListToTop === 'function') window.openwaScrollListToTop(dup.id);
    else requestAnimationFrame(() => document.querySelector('.conversation.selected')?.scrollIntoView({ block: 'nearest' }));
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
    try { window.WA_CRM_V2?.close?.(); } catch {}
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

  // ============================================================================
  // Single-tab deep-link reuse:
  // 1) Same-origin BroadcastChannel('wa_scrm_deeplink_v1'): absorbs new #new-customer tabs BEFORE
  //    they claim the OpenWA feed (eliminates duplicate tabs & "已在其他页面打开" takeovers).
  // 2) Cross-origin window.postMessage({ type: 'wa-scrm:deeplink', url }): lets storefront admin
  //    reuse & focus an existing wa_scrm_desk window with 0 reload, verified against crm_stores allowlist.
  // ============================================================================
  const lcHandledDeepLinkNonces = new Set();
  const lcExtraStoreDomains = new Set();
  let lcExtraDomainsLoading = null;
  let lcTitleFlashTimer = 0;
  let lcTitleBase = '';

  function lcExtractRegistrableDomain(raw) {
    const host = String(raw || '').trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0].split(':')[0].replace(/\.+$/, '');
    if (!host || !host.includes('.')) return '';
    const stripped = host.replace(/^(?:www|v2|hq|admin|shop|store|app)\./, '');
    return stripped.includes('.') ? stripped : host;
  }

  const lcBuiltinTrustedStoreDomains = ['vialcoveresearch.com', 'vialcovepeptides.com'];

  function lcCollectAllowedStoreDomains() {
    const domains = new Set([...lcBuiltinTrustedStoreDomains, ...lcExtraStoreDomains]);
    const stores = window.WA_CRM_V2?.state?.stores;
    if (Array.isArray(stores)) {
      for (const s of stores) {
        const d1 = lcExtractRegistrableDomain(s?.storeDomain || s?.store_domain || '');
        if (d1) domains.add(d1);
        const d2 = lcExtractRegistrableDomain(s?.apiBaseUrl || s?.api_base_url || '');
        if (d2) domains.add(d2);
      }
    }
    return domains;
  }

  async function lcEnsureStoreDomainsLoaded() {
    if (window.WA_CRM_V2?.state?.ready) return;
    if (lcExtraDomainsLoading) return lcExtraDomainsLoading;
    lcExtraDomainsLoading = new Promise(resolve => {
      const deadline = Date.now() + 1500;
      const poll = () => {
        if (window.WA_CRM_V2?.state?.ready || Date.now() >= deadline) {
          resolve();
          return;
        }
        setTimeout(poll, 80);
      };
      poll();
    }).finally(() => { lcExtraDomainsLoading = null; });
    return lcExtraDomainsLoading;
  }

  function lcIsTrustedStoreOrigin(origin) {
    if (!origin || typeof origin !== 'string') return false;
    if (origin === location.origin) return true;
    let u;
    try { u = new URL(origin); } catch { return false; }
    const host = String(u.hostname || '').toLowerCase().replace(/\.+$/, '');
    const selfHost = String(location.hostname || '').toLowerCase();
    if ((selfHost === '127.0.0.1' || selfHost === 'localhost') && (host === '127.0.0.1' || host === 'localhost') && (u.protocol === 'http:' || u.protocol === 'https:')) {
      return true;
    }
    if (u.protocol !== 'https:') return false;
    const allowed = lcCollectAllowedStoreDomains();
    for (const base of allowed) {
      if (host === base || host.endsWith('.' + base)) return true;
    }
    return false;
  }

  function lcFlashTabForBackgroundDeepLink(pf) {
    if (!document.hidden) return;
    const who = pf?.name || (pf?.e164Digits ? `+${pf.e164Digits}` : pf?.rawPhone) || '客户';
    try {
      window.WA_NOTIFY?.notify?.({
        title: '独立站客户跳转 · 点击切回 SCRM',
        body: `已在原 SCRM 标签页打开「${who}」，点击通知立即切回窗口`,
        tag: 'wa-scrm-deeplink',
        forceDesktop: false,
      });
    } catch {}
    try {
      if (!lcTitleBase) lcTitleBase = document.title;
      clearInterval(lcTitleFlashTimer);
      let tick = 0;
      const flashText = `【客户跳转】${who} · WA Desk SCRM`;
      document.title = flashText;
      const stopFlash = () => {
        clearInterval(lcTitleFlashTimer);
        lcTitleFlashTimer = 0;
        if (lcTitleBase) {
          document.title = lcTitleBase;
          lcTitleBase = '';
        }
      };
      lcTitleFlashTimer = setInterval(() => {
        if (!document.hidden || ++tick > 20) { stopFlash(); return; }
        document.title = tick % 2 === 0 ? flashText : lcTitleBase;
      }, 1000);
      document.addEventListener('visibilitychange', () => { if (!document.hidden) stopFlash(); }, { once: true });
    } catch {}
  }

  function lcAcceptExternalDeepLink(payload, { source = 'relay' } = {}) {
    if (window.WA_SITE?.halted?.() || window.WA_SITE?.user?.role !== 'agent') return false;
    const shell = $('#app-shell');
    if (!shell || shell.hidden) return false;
    let search = '';
    let hash = '';
    let pathname = '';
    if (typeof payload === 'string') {
      try {
        const u = new URL(payload, location.origin);
        if (u.origin !== location.origin) return false;
        search = u.search;
        hash = u.hash;
        pathname = u.pathname;
      } catch {
        return false;
      }
    } else if (payload && typeof payload === 'object') {
      if (typeof payload.url === 'string' && payload.url.trim()) {
        return lcAcceptExternalDeepLink(payload.url.trim(), { source });
      }
      if (typeof payload.href === 'string' && payload.href.trim()) {
        return lcAcceptExternalDeepLink(payload.href.trim(), { source });
      }
      search = String(payload.search || '');
      hash = String(payload.hash || '');
      pathname = String(payload.pathname || '');
    } else {
      return false;
    }
    const pf = lcParseDeepLink(search, hash, pathname);
    if (!pf) return false;
    lcExecuteDeepLink(pf);
    try { window.focus(); } catch {}
    if (source === 'broadcast') lcFlashTabForBackgroundDeepLink(pf);
    return true;
  }

  if (typeof BroadcastChannel === 'function') {
    try {
      const dlChannel = new BroadcastChannel('wa_scrm_deeplink_v1');
      dlChannel.onmessage = ev => {
        const msg = ev?.data;
        if (!msg || msg.type !== 'deeplink_handoff') return;
        if (window.WA_SITE?.halted?.() || window.WA_SITE?.user?.role !== 'agent') return;
        const shell = $('#app-shell');
        if (!shell || shell.hidden) return;
        const nonce = String(msg.nonce || '');
        if (nonce && lcHandledDeepLinkNonces.has(nonce)) {
          try { dlChannel.postMessage({ type: 'deeplink_ack', nonce }); } catch {}
          return;
        }
        const ok = lcAcceptExternalDeepLink({
          href: msg.href,
          pathname: msg.pathname,
          search: msg.search,
          hash: msg.hash,
        }, { source: 'broadcast' });
        if (ok) {
          if (nonce) {
            lcHandledDeepLinkNonces.add(nonce);
            if (lcHandledDeepLinkNonces.size > 80) lcHandledDeepLinkNonces.clear();
          }
          try { dlChannel.postMessage({ type: 'deeplink_ack', nonce }); } catch {}
        }
      };
      window.addEventListener('pagehide', () => { try { dlChannel.close(); } catch {} }, { once: true });
    } catch {}
  }

  window.addEventListener('message', async ev => {
    const msg = ev?.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type !== 'wa-scrm:deeplink' && msg.type !== 'wa-scrm:new-customer') return;
    if (window.WA_SITE?.halted?.() || window.WA_SITE?.user?.role !== 'agent') return;
    if (!lcIsTrustedStoreOrigin(ev.origin)) {
      await lcEnsureStoreDomainsLoaded();
      if (!lcIsTrustedStoreOrigin(ev.origin)) return;
    }
    const nonce = String(msg.nonce || '');
    if (nonce && lcHandledDeepLinkNonces.has(nonce)) {
      try { ev.source?.postMessage?.({ type: 'wa-scrm:deeplink-ack', ok: true, nonce }, ev.origin); } catch {}
      return;
    }
    const ok = lcAcceptExternalDeepLink(msg.url || msg, { source: 'postMessage' });
    if (ok && nonce) {
      lcHandledDeepLinkNonces.add(nonce);
      if (lcHandledDeepLinkNonces.size > 80) lcHandledDeepLinkNonces.clear();
    }
    try { ev.source?.postMessage?.({ type: 'wa-scrm:deeplink-ack', ok: Boolean(ok), nonce }, ev.origin); } catch {}
  });

  window.WA_SCRM_DEEPLINK = {
    handleUrl: url => lcAcceptExternalDeepLink(url, { source: 'api' }),
    isTrustedOrigin: lcIsTrustedStoreOrigin,
  };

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
    const curSel = ui.view === 'inbox' && ui.customer ? customer(ui.customer) : null;
    if (curSel && !openwaIsGroup(curSel) && typeof window.WA_CRM_V2?.hydrateInboxLinkBanner === 'function') {
      window.WA_CRM_V2.hydrateInboxLinkBanner(curSel);
    }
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
