// Unified SCRM Customer Directory, Single Customer Profile Drawer, Merged Follow-Up Queue & Realtime WS UI.
// Zero Iframe; strictly disabled on /tech and for tech role; zero V1/V2 dual-tab split or internal storage jargon.
(() => {
  'use strict';
  if (location.pathname === '/tech' || location.pathname.startsWith('/tech/')) return;

  const ORDER_STATUS_ZH = {
    abandoned: '弃单',
    pending_payment: '待付款',
    paid: '已付款',
    partially_refunded: '部分退款',
    refunded: '全额退款',
    cancelled: '已取消',
  };
  const FULFILL_ZH = {
    unfulfilled: '待发货',
    label_created: '已出单号',
    in_transit: '运输中',
    out_for_delivery: '派送中',
    delivered: '已妥投',
    exception: '物流异常',
    expired: '物流超时',
  };
  const REL_ZH = {
    normal: '普通单',
    reship: '售后补发',
    chat_sale: '私域成交',
    addon: '额外加购',
    manual_wa: '私域手拉',
  };
  const CUST_STATUS_ZH = {
    converted: '已成交',
    abandoned: '弃单',
    organic: '自然线索',
  };
  const TIERS = ['S', 'A', 'B', 'C', 'D'];
  const STATUS_DEFS = [
    ['converted', '已成交'],
    ['abandoned', '弃单'],
    ['organic', '自然线索'],
  ];

  const state = {
    ready: false,
    user: null,
    stores: [],
    userBindings: [],
    omsConfigured: false,
    // Unified customer list filters
    filter: 'all',
    tier: 'all',
    customerStatus: 'all',
    channel: 'all',
    storeId: '',
    q: '',
    allCustomers: [], // unfiltered slice for accurate facet chip counts
    customers: [],
    customersLoaded: false,
    selectedIds: new Set(),
    // Single customer profile drawer
    drawerOpen: false,
    selectedId: null,
    detail: null,
    // Follow-up merged queue
    todos: [],
    followupSource: 'all', // 'all' | 'system' | 'manual'
    // Realtime WebSocket
    ws: null,
    wsReconnectMs: 1000,
    linkSearchResults: [],
  };

  function esc(v) {
    return String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('zh-CN', { hour12: false });
  }

  function fmtShortTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function fmtTodoDetail(d) {
    if (!d) return '';
    if (typeof d === 'string') return d;
    if (typeof d !== 'object') return String(d);
    const parts = [];
    if (d.lastEventText) parts.push(d.lastEventText);
    if (d.orderNumber) parts.push(`订单 ${d.orderNumber}`);
    if (d.trackingNumber) parts.push(`运单 ${d.trackingNumber}`);
    if (d.amount) parts.push(`金额 ${d.currency || 'USD'} ${d.amount}`);
    if (d.checkoutId && !d.orderNumber) parts.push(`弃单 ${d.checkoutId}`);
    return parts.join(' · ');
  }

  function showMsg(msg) {
    const t = document.getElementById('toast');
    if (t) {
      t.style.zIndex = '240';
      t.textContent = msg;
      t.classList.add('show');
      clearTimeout(t._crm2Timer);
      t._crm2Timer = setTimeout(() => t.classList.remove('show'), 3600);
    }
  }

  async function api(url, opts = {}) {
    const init = {
      method: opts.method || 'GET',
      credentials: 'same-origin',
      headers: { ...(opts.headers || {}) },
    };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    const res = await fetch(url, init);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = { ok: false, error: text || `HTTP ${res.status}` }; }
    if (!res.ok) {
      const err = new Error(json.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.body = json;
      throw err;
    }
    return json;
  }

  function copyText(text, label = '已复制') {
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => showMsg(label)).catch(() => showMsg(label));
    } else {
      showMsg(label);
    }
  }

  function fillComposer(text) {
    const composer =
      document.querySelector('#composer-text, #composer textarea, #composer input, textarea[data-composer], .composer textarea, #msg-input');
    if (composer) {
      composer.value = text;
      composer.dispatchEvent(new Event('input', { bubbles: true }));
      composer.focus();
      closeProfile();
      showMsg('已填入消息输入框');
      return;
    }
    copyText(text, '当前未打开聊天框，已复制到剪贴板');
  }

  function openWhatsAppForCustomer(c) {
    const phone = c?.primaryPhone || (Array.isArray(c?.phones) && c.phones[0]) || '';
    if (!phone) {
      showMsg('该客户暂未留手机号，无法发起 WhatsApp 会话');
      return;
    }
    closeProfile();
    const params = new URLSearchParams({ phone });
    if (c.name) params.set('name', c.name);
    const email = c.primaryEmail || (Array.isArray(c.emails) && c.emails[0]) || '';
    if (email) params.set('email', email);
    const domain = (Array.isArray(c.storeDomains) && c.storeDomains[0]) || (Array.isArray(c.stores) && c.stores[0]?.storeDomain) || '';
    if (domain) params.set('store', domain);
    location.hash = `#new-customer?${params.toString()}`;
  }

  function canRunAdminSync() {
    return Boolean(state.user && (state.user.role === 'admin' || state.user.role === 'supervisor'));
  }

  function goToFollowups() {
    const master = document.getElementById('master');
    if (master && !master.hidden) {
      const dirBtn = master.querySelector('[data-master="tab"][data-id="directory"], a[href="/master/directory"]');
      if (dirBtn) dirBtn.click();
      else location.href = '/master/directory';
      return;
    }
    const navBtn = document.querySelector('#app-shell [data-nav="followups"]');
    if (navBtn) navBtn.click();
    else location.hash = '#followups';
  }

  // Topbar reminder pill (navigates straight to Follow-Up Centre / Master Directory — NO separate modal!)
  function ensureTopbarTodoPill() {
    if (!state.ready) return;
    const hosts = [
      document.querySelector('#app-shell .top-actions'),
      document.querySelector('#master .ms-topbar-actions, #master header'),
    ].filter(Boolean);
    const alertCount = state.todos.length;
    for (const host of hosts) {
      let btn = host.querySelector('[data-crm2-nav-todos]');
      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'crm2-todo-nav-btn';
        btn.dataset.crm2NavTodos = '1';
        btn.addEventListener('click', goToFollowups);
        host.prepend(btn);
      }
      if (alertCount > 0) {
        btn.hidden = false;
        btn.title = `有 ${alertCount} 条待处理预警，点击前往跟进闭环`;
        btn.innerHTML = `<span>待跟进</span><span class="crm2-trigger-badge" data-crm2-badge>${alertCount}</span>`;
      } else {
        btn.hidden = true;
      }
    }
  }

  // ---- Data loading ----
  async function loadTodos() {
    try {
      const res = await api('/api/crm/todos?status=active');
      state.todos = res.items || [];
      ensureTopbarTodoPill();
      renderMergedFollowupQueue();
    } catch {}
  }

  async function loadCustomers(preferRefreshDetail = false) {
    const qs = new URLSearchParams({ filter: state.filter });
    if (state.storeId) qs.set('storeId', state.storeId);
    if (state.tier && state.tier !== 'all') qs.set('tier', state.tier);
    if (state.customerStatus && state.customerStatus !== 'all') qs.set('customerStatus', state.customerStatus);
    if (state.channel && state.channel !== 'all') qs.set('channel', state.channel);
    if (state.q) qs.set('q', state.q);
    try {
      const hasFacetFilter =
        state.filter !== 'all' ||
        state.tier !== 'all' ||
        state.customerStatus !== 'all' ||
        state.channel !== 'all' ||
        Boolean(state.storeId) ||
        Boolean(state.q);
      const [filteredRes, poolRes] = await Promise.all([
        api(`/api/crm/customers?${qs.toString()}`),
        hasFacetFilter ? api('/api/crm/customers?filter=all') : Promise.resolve(null),
      ]);
      state.customers = filteredRes.items || [];
      state.allCustomers = poolRes ? (poolRes.items || []) : state.customers;
      state.customersLoaded = true;
      // Drop selections no longer present
      const validIds = new Set(state.customers.map((x) => x.id));
      for (const id of [...state.selectedIds]) {
        if (!validIds.has(id)) state.selectedIds.delete(id);
      }
      renderFacetCounts();
      renderBatchToolbarState();
      renderUnifiedCustomerTables();
      if (preferRefreshDetail && state.drawerOpen && state.selectedId) {
        await loadProfileDetail(state.selectedId);
      }
    } catch (err) {
      renderUnifiedCustomerTables(err.message);
    }
  }

  async function refreshAll(refreshOpenProfile = true) {
    await Promise.all([loadTodos(), loadCustomers(refreshOpenProfile)]);
  }

  // ---- Single Customer Profile Drawer (the ONLY customer detail view) ----
  function ensureProfileDrawer() {
    let el = document.getElementById('crm2-profile-drawer');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'crm2-profile-drawer';
    el.className = 'crm2-drawer-backdrop';
    el.hidden = true;
    el.innerHTML = `
      <aside class="crm2-drawer-sheet" role="dialog" aria-modal="true" aria-label="客户档案">
        <header class="crm2-head">
          <div class="crm2-head-left">
            <strong id="crm2-drawer-title">客户档案</strong>
            <span class="crm2-ws-dot" id="crm2-ws-dot" title="实时同步状态"></span>
          </div>
          <div class="crm2-head-actions">
            <button type="button" class="crm2-btn crm2-btn-close" id="crm2-btn-close">关闭</button>
          </div>
        </header>
        <section class="crm2-drawer-body" id="crm2-detail"></section>
      </aside>
      <div class="crm2-modal-backdrop" id="crm2-link-modal" hidden>
        <div class="crm2-modal">
          <div class="crm2-modal-head">
            <strong>关联已有订单 / 邮箱客户（无损合并）</strong>
            <button type="button" class="crm2-btn" id="crm2-link-close">取消</button>
          </div>
          <div class="crm2-modal-body">
            <div class="crm2-search-row">
              <input id="crm2-link-q" class="crm2-input" placeholder="输入订单号（如 #DH-10982）或买家邮箱 / 手机号">
              <button type="button" class="crm2-btn crm2-btn-primary" id="crm2-link-search-btn">搜索</button>
            </div>
            <div id="crm2-link-results" class="crm2-link-results"></div>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(el);

    el.addEventListener('click', (e) => {
      if (e.target === el) closeProfile();
    });
    el.querySelector('#crm2-btn-close').addEventListener('click', closeProfile);
    el.querySelector('#crm2-link-close').addEventListener('click', () => {
      el.querySelector('#crm2-link-modal').hidden = true;
    });
    el.querySelector('#crm2-link-search-btn').addEventListener('click', () => runLinkSearch());
    el.querySelector('#crm2-link-q').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') runLinkSearch();
    });
    return el;
  }

  async function openProfile(customerId = null) {
    const el = ensureProfileDrawer();
    const targetId = customerId || state.selectedId || state.customers[0]?.id || null;
    if (!targetId) {
      showMsg('未找到对应的客户档案');
      return;
    }
    state.drawerOpen = true;
    state.selectedId = targetId;
    el.hidden = false;
    const dot = document.getElementById('crm2-ws-dot');
    if (dot) dot.classList.toggle('is-online', Boolean(state.ws && state.ws.readyState === WebSocket.OPEN));
    const box = document.getElementById('crm2-detail');
    if (box) box.innerHTML = '<div class="crm2-empty">正在加载客户档案…</div>';
    await loadProfileDetail(targetId);
  }

  function closeProfile() {
    const el = document.getElementById('crm2-profile-drawer');
    state.drawerOpen = false;
    if (el) el.hidden = true;
  }

  async function loadProfileDetail(customerId) {
    state.selectedId = customerId;
    try {
      const res = await api(`/api/crm/customers/${encodeURIComponent(customerId)}`);
      state.detail = res.customer;
      renderProfileDetail();
    } catch (err) {
      const box = document.getElementById('crm2-detail');
      if (box) box.innerHTML = `<div class="crm2-empty">${esc(err.message)}</div>`;
    }
  }

  function renderProfileDetail() {
    const box = document.getElementById('crm2-detail');
    const titleEl = document.getElementById('crm2-drawer-title');
    if (!box) return;
    const c = state.detail;
    if (!c) {
      if (titleEl) titleEl.textContent = '客户档案';
      box.innerHTML = '<div class="crm2-empty">请选择一位客户查看档案</div>';
      return;
    }
    if (titleEl) titleEl.textContent = `客户档案 · ${c.name || c.primaryPhone || c.primaryEmail || ''}`;

    const bannerText = c.collisionBanner?.text
      ? c.collisionBanner.text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, (iso) => fmtTime(iso))
      : '';
    const collisionHtml = c.collisionBanner?.active
      ? `<div class="crm2-collision-banner" data-crm2-collision>${esc(bannerText)}</div>`
      : '';

    const activeTodos = (c.todos || []).filter((t) => t.status === 'active');
    const todosHtml = activeTodos.length
      ? `<div class="crm2-card">
          <div class="crm2-card-head"><h4>待处理提醒 (${activeTodos.length})</h4></div>
          ${activeTodos.map((t) => {
            const dt = fmtTodoDetail(t.detail);
            return `<div class="crm2-todo-item is-${esc(t.kind)}">
              <div>
                <span class="crm2-pill is-${t.kind === 'logistics_exception' ? 'exception' : t.kind === 'logistics_expired' ? 'expired' : 'abandoned'}">${esc(t.badge)}</span>
                <strong>${esc(t.title)}</strong>
                ${dt ? `<div class="crm2-muted">${esc(dt)}</div>` : ''}
              </div>
              <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary" data-crm2-resolve-todo="${esc(t.id)}">完成并闭环</button>
            </div>`;
          }).join('')}
        </div>`
      : '';

    const linkedHtml = (c.linkedIdentities || []).length
      ? `<div class="crm2-card">
          <div class="crm2-card-head"><h4>已关联身份 (${c.linkedIdentities.length})</h4></div>
          ${c.linkedIdentities.map((l) => `
            <div class="crm2-link-item">
              <div>
                <strong>${esc(l.name)}</strong>
                <span class="crm2-muted">${esc(l.phone || '无手机')} · ${esc(l.email || '无邮箱')} · 关联人：${esc(l.linkedBy || '-')} · ${esc(fmtTime(l.createdAt))}</span>
              </div>
              <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-danger" data-crm2-unlink="${esc(l.linkId)}">解除绑定</button>
            </div>
          `).join('')}
        </div>`
      : '';

    const abandonedList = (c.orders || []).filter((o) => o.recordKind === 'abandoned' && !o.convertedOrderId);
    const abandonedHtml = abandonedList.map((a) => {
      const itemsText = (a.items || []).map((i) => `${i.title || i.sku} ×${i.qty || 1}`).join('、') || '未附商品明细';
      const recoverMsg = a.checkoutUrl
        ? `Hi ${c.name || ''}, here is your checkout link to complete your order (${a.currency} ${a.amount}): ${a.checkoutUrl}`.trim()
        : '';
      return `<div class="crm2-abandoned-card">
        <div class="crm2-order-head">
          <div><span class="crm2-pill is-abandoned">待转化弃单</span> <strong>${esc(a.storeDomain)} · ${esc(a.orderNumber || a.checkoutId)}</strong></div>
          <strong>$${esc(a.amount)} ${esc(a.currency)}</strong>
        </div>
        <div class="crm2-muted">商品：${esc(itemsText)} · 留资时间：${esc(fmtTime(a.placedAt))}</div>
        ${a.checkoutUrl ? `<div class="crm2-btn-row">
          <button type="button" class="crm2-btn crm2-btn-sm" data-crm2-copy="${esc(a.checkoutUrl)}">复制恢复链接</button>
          <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary" data-crm2-fill="${esc(recoverMsg)}">填入消息框</button>
        </div>` : ''}
      </div>`;
    }).join('');

    const formalOrders = (c.orders || []).filter((o) => o.recordKind !== 'abandoned');
    const ordersHtml = formalOrders.length === 0
      ? '<div class="crm2-muted">暂无正式订单</div>'
      : formalOrders.map((o) => {
          const itemsText = (o.items || []).map((i) => `${i.title || i.sku}${i.sku ? ' (' + i.sku + ')' : ''} ×${i.qty || 1}`).join('、') || '—';
          const relBadge = o.orderRelationType && o.orderRelationType !== 'normal'
            ? `<span class="crm2-pill is-reship">${esc(REL_ZH[o.orderRelationType] || o.orderRelationType)}${o.parentOrderNumber ? ' ← ' + esc(o.parentOrderNumber) : ''}</span>`
            : '';
          const children = o.relatedChildOrders || [];
          const childrenHtml = children.length
            ? `<details class="crm2-suborders">
                <summary>关联子单 (${children.length})</summary>
                ${children.map((ch) => `<div class="crm2-suborder-row">
                  <span class="crm2-pill is-reship">${esc(REL_ZH[ch.orderRelationType] || ch.orderRelationType)}</span>
                  <strong>${esc(ch.orderNumber)}</strong>
                  <span>$${esc(ch.amount || '0.00')}</span>
                  <span class="crm2-pill is-${esc(ch.fulfillmentStatus || 'unfulfilled')}">${esc(FULFILL_ZH[ch.fulfillmentStatus] || ch.fulfillmentStatus || '待发货')}</span>
                </div>`).join('')}
              </details>`
            : '';
          const shipments = o.shipments || [];
          const shipHtml = shipments.length
            ? shipments.map((sh) => {
                const trackUrl = sh.trackingUrl || `https://t.17track.net/en#nums=${encodeURIComponent(sh.trackingNumber || '')}`;
                const statusMsg = `${o.orderNumber} (${sh.carrier || 'Carrier'} ${sh.trackingNumber}): ${sh.lastEventText || FULFILL_ZH[sh.status] || sh.status || 'In transit'} ${trackUrl}`;
                const evs = sh.events || [];
                return `<div class="crm2-parcel">
                  <div class="crm2-parcel-head">
                    <div>
                      <strong>${esc(sh.carrier || '承运商')} ${esc(sh.trackingNumber)}</strong>
                      <span class="crm2-pill is-${esc(sh.status || 'label_created')}">${esc(FULFILL_ZH[sh.status] || sh.status || '已出单号')}</span>
                    </div>
                    <div class="crm2-btn-row">
                      <button type="button" class="crm2-btn crm2-btn-sm" data-crm2-copy="${esc(sh.trackingNumber)}">复制单号</button>
                      <button type="button" class="crm2-btn crm2-btn-sm" data-crm2-fill="${esc(statusMsg)}">发送物流</button>
                      <a class="crm2-btn crm2-btn-sm" href="${esc(trackUrl)}" target="_blank" rel="noopener noreferrer">17TRACK</a>
                    </div>
                  </div>
                  ${sh.lastEventText ? `<div class="crm2-parcel-last">${esc(sh.lastEventText)} <span class="crm2-muted">${esc(fmtTime(sh.lastEventAt))}</span></div>` : ''}
                  ${evs.length ? `<details class="crm2-tl-details">
                    <summary>展开完整轨迹 (${evs.length} 条)</summary>
                    <div class="crm2-parcel-tl">
                      ${evs.map((e) => `<div class="crm2-tl-row"><span class="crm2-muted">${esc(fmtTime(e.time))}</span> ${esc(e.location || '')} — ${esc(e.description || '')}</div>`).join('')}
                    </div>
                  </details>` : ''}
                </div>`;
              }).join('')
            : '<div class="crm2-muted" style="margin-top:4px">暂未回传运单号</div>';

          return `<div class="crm2-order-card">
            <div class="crm2-order-head">
              <div><span class="crm2-store-tag">${esc(o.storeId)} · ${esc(o.storeDomain)}</span> <strong>${esc(o.orderNumber)}</strong> ${relBadge}</div>
              <div class="crm2-order-badges">
                <span class="crm2-pill is-${esc(o.orderStatus)}">${esc(ORDER_STATUS_ZH[o.orderStatus] || o.orderStatus)}</span>
                <span class="crm2-pill is-${esc(o.fulfillmentStatus)}">${esc(FULFILL_ZH[o.fulfillmentStatus] || o.fulfillmentStatus)}</span>
                <strong>$${esc(o.amount)} ${esc(o.currency)}</strong>
              </div>
            </div>
            <div class="crm2-muted">商品：${esc(itemsText)} · 下单：${esc(fmtTime(o.placedAt))}</div>
            ${childrenHtml}
            ${shipHtml}
          </div>`;
        }).join('');

    const legacyHtml = (c.legacyManualOrders || []).length
      ? `<details class="crm2-legacy-archive" data-crm2-legacy-archive>
          <summary>历史手工订单（只读归档 · ${c.legacyManualOrders.length} 条）</summary>
          <div class="crm2-legacy-list">
            ${c.legacyManualOrders.map((l) => `<div class="crm2-legacy-row">
              <strong>${esc(l.orderNumber)}</strong>
              <span class="crm2-muted">记录来源：${esc(l.sourceSite)} · 下单：${esc(fmtTime(l.placedAt))} · 状态：${esc(l.shippingStatus)}</span>
            </div>`).join('')}
          </div>
        </details>`
      : '';

    const fpHtml = (c.fingerprints || []).length === 0
      ? '<div class="crm2-muted">暂无站内行为足迹（可点击上方「刷新足迹」实时拉取）</div>'
      : c.fingerprints.map((fp) => `<div class="crm2-fp-block">
          <div class="crm2-fp-head">
            <strong>${esc(fp.storeId)} · ${esc(fp.storeDomain)}</strong>
            <span class="crm2-muted">归属投手：${esc(fp.mediaBuyer || '—')} · 进站：${esc(fmtTime(fp.firstVisitedAt))} · 最近复访：${esc(fmtTime(fp.lastVisitedAt))}</span>
          </div>
          ${fp.attribution ? `<div class="crm2-muted">广告归因：首触 ${esc(fp.attribution.firstTouchSource || '—')} / 末触 ${esc(fp.attribution.lastTouchSource || '—')} · 版位 ${esc(fp.attribution.placement || '—')} · UTM ${esc(fp.attribution.utmCampaign || '—')} · 广告 ${esc(fp.attribution.adName || '—')}</div>` : ''}
          <div class="crm2-fp-grid">
            <div>
              <div class="crm2-fp-label">购物车商品 (${fp.cartItems.length})</div>
              ${fp.cartItems.length ? fp.cartItems.map((x) => `<div class="crm2-fp-item">${esc(x.title)} ×${esc(x.qty || 1)} ($${esc(x.unitPrice || x.price || '0')})</div>`).join('') : '<div class="crm2-muted">空</div>'}
            </div>
            <div>
              <div class="crm2-fp-label">浏览商品（访问过什么产品 · ${fp.viewedProducts.length}）</div>
              ${fp.viewedProducts.length ? fp.viewedProducts.map((x) => `<div class="crm2-fp-item">${esc(x.title)}（浏览 ${esc(x.viewCount || 1)} 次）</div>`).join('') : '<div class="crm2-muted">无</div>'}
            </div>
            <div>
              <div class="crm2-fp-label">关注商品 (${fp.followedProducts.length})</div>
              ${fp.followedProducts.length ? fp.followedProducts.map((x) => `<div class="crm2-fp-item">${esc(x.title)}${x.price ? ' ($' + esc(x.price) + ')' : ''}</div>`).join('') : '<div class="crm2-muted">无</div>'}
            </div>
            <div>
              <div class="crm2-fp-label">购买商品 (${fp.purchasedProducts.length})</div>
              ${fp.purchasedProducts.length ? fp.purchasedProducts.map((x) => `<div class="crm2-fp-item">${esc(x.title)} 累计 ${esc(x.totalQty || 1)} 件</div>`).join('') : '<div class="crm2-muted">无</div>'}
            </div>
          </div>
        </div>`).join('');

    const addrLine = c.address
      ? [c.address.street, c.address.city, c.address.state, c.address.country].filter(Boolean).join(', ')
      : '';
    const postalCode = c.address?.postalCode || c.address?.postal_code || c.address?.zip || '';
    const buyersLabel = Array.from(new Set((c.stores || []).map((s) => s.mediaBuyerLabel || s.mediaBuyer).filter(Boolean))).join(' / ') || '未归属';
    const firstVisitIso = (c.fingerprints || []).map((f) => f.firstVisitedAt).filter(Boolean).sort()[0] || c.createdAt || null;
    const lastVisitIso = (c.fingerprints || []).map((f) => f.lastVisitedAt).filter(Boolean).sort().reverse()[0] || null;
    const lcAt = c.lastContactAt || c.collisionBanner?.lastContactAt || null;
    const lcBy = c.lastContactBy || c.collisionBanner?.lastContactBy || '—';
    const lcCh = c.lastContactChannel || c.collisionBanner?.lastContactChannel || 'WhatsApp';
    const lastContactText = lcAt ? `${lcBy} · ${lcCh} · ${fmtTime(lcAt)}` : '暂无登记';

    box.innerHTML = `
      ${collisionHtml}
      <div class="crm2-card">
        <div class="crm2-card-head">
          <div>
            <h3>${esc(c.name || '未命名客户')}</h3>
            <div class="crm2-muted">客户编号：${esc(c.id)} · 语言：${esc(c.language || '—')} · 渠道：${c.phones.length ? '手机号 / WhatsApp' : '仅邮箱'}</div>
          </div>
          <div class="crm2-btn-row">
            ${c.phones.length && state.user?.role === 'agent' ? '<button type="button" class="crm2-btn" id="crm2-btn-open-wa">发 WhatsApp</button>' : ''}
            <button type="button" class="crm2-btn" id="crm2-btn-record-contact">登记已联系</button>
            <button type="button" class="crm2-btn" id="crm2-btn-link-open">关联身份</button>
            <button type="button" class="crm2-btn crm2-btn-primary" id="crm2-btn-refresh-fp">刷新足迹</button>
          </div>
        </div>
        <div class="crm2-atomic-grid" data-crm2-atomic-grid>
          <div class="crm2-atomic-item"><span>姓名</span><strong>${esc(c.name || '未填')}</strong></div>
          <div class="crm2-atomic-item"><span>手机号</span><strong>${esc(c.phones.join(' / ') || '未留手机号')}</strong></div>
          <div class="crm2-atomic-item"><span>邮箱</span><strong>${esc(c.emails.join(' / ') || '未留邮箱')}</strong></div>
          <div class="crm2-atomic-item"><span>归属投手</span><strong>${esc(buyersLabel)}</strong></div>
          <div class="crm2-atomic-item"><span>地址</span><strong>${esc(addrLine || '未采集')}</strong></div>
          <div class="crm2-atomic-item"><span>邮编</span><strong>${esc(postalCode || '未采集')}</strong></div>
          <div class="crm2-atomic-item"><span>进站时间</span><strong>首访：${esc(fmtTime(firstVisitIso))}${lastVisitIso ? ' · 复访：' + esc(fmtTime(lastVisitIso)) : ''}</strong></div>
          <div class="crm2-atomic-item"><span>最近人工联系</span><strong>${esc(lastContactText)}</strong></div>
        </div>
        <div class="crm2-meta-row">
          <div>来源站点：${c.stores.map((s) => `<span class="crm2-store-tag">${esc(s.storeId)} ${esc(s.mediaBuyerLabel || '')} (${esc(s.storeDomain)})</span>`).join(' ') || '—'}</div>
          <div class="crm2-birthday-form">
            <label>客户生日：<input type="date" id="crm2-birthday-input" class="crm2-input crm2-input-sm" value="${esc(c.birthday || '')}"></label>
            <button type="button" class="crm2-btn crm2-btn-sm" id="crm2-birthday-save">保存生日</button>
          </div>
        </div>
      </div>

      <div class="crm2-card">
        <div class="crm2-card-head">
          <h4>跟进属性与备注</h4>
          <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary" id="crm2-profile-save">保存属性</button>
        </div>
        <div class="crm2-edit-grid">
          <label class="crm2-field">
            <span>客户等级</span>
            <select id="crm2-edit-tier" class="crm2-select">
              <option value="">未评级</option>
              ${TIERS.map((t) => `<option value="${t}" ${c.tier === t ? 'selected' : ''}>${t} 级</option>`).join('')}
            </select>
          </label>
          <label class="crm2-field">
            <span>客户状态</span>
            <select id="crm2-edit-status" class="crm2-select">
              <option value="">自动识别（当前：${esc(CUST_STATUS_ZH[c.customerStatus] || '未标记')}）</option>
              ${STATUS_DEFS.map(([id, lbl]) => `<option value="${id}" ${c.explicitCustomerStatus === id ? 'selected' : ''}>${lbl}</option>`).join('')}
            </select>
          </label>
          <label class="crm2-field crm2-field-wide">
            <span>标签（用逗号分隔）</span>
            <input id="crm2-edit-tags" class="crm2-input" value="${esc((c.tags || []).join(', '))}" placeholder="例如：VIP, 高意向, 复购老客">
          </label>
          <label class="crm2-field crm2-field-full">
            <span>跟进备注</span>
            <textarea id="crm2-edit-notes" class="crm2-textarea" rows="2" placeholder="记录客户需求、沟通偏好或售后注意事项…">${esc(c.notes || '')}</textarea>
          </label>
        </div>
      </div>

      ${todosHtml}
      ${linkedHtml}

      <div class="crm2-card">
        <div class="crm2-card-head"><h4>订单与物流追踪</h4></div>
        <div class="crm2-kpi-strip">
          <div><span>累计成交单数</span><strong>${c.orderSummary.paidCount}</strong></div>
          <div><span>累计消费总额</span><strong>$${esc(c.orderSummary.totalSpent)}</strong></div>
          <div><span>活跃未付弃单</span><strong>${c.orderSummary.activeAbandonedCount}</strong></div>
          <div><span>在途 / 异常包裹</span><strong>${c.orderSummary.inTransitOrExceptionCount}</strong></div>
        </div>
        ${abandonedHtml}
        ${ordersHtml}
        ${legacyHtml}
      </div>

      <div class="crm2-card">
        <div class="crm2-card-head"><h4>站内行为指纹</h4></div>
        ${fpHtml}
      </div>

      <div class="crm2-card">
        <div class="crm2-card-head"><h4>客户时间线</h4></div>
        <div class="crm2-timeline">
          ${(c.timeline || []).length ? c.timeline.map((e) => `<div class="crm2-tl-row"><span class="crm2-muted">${esc(fmtTime(e.occurredAt))}</span> <strong>${esc(e.title)}</strong> ${esc(e.detail)}</div>`).join('') : '<div class="crm2-muted">暂无时间线记录</div>'}
        </div>
      </div>

      <div class="crm2-card crm2-danger-zone">
        <div>
          <strong>移除客户档案</strong>
          <div class="crm2-muted">从客户列表中移除该客户及其关联待办与足迹（不影响手机端 WhatsApp 记录）。</div>
        </div>
        <button type="button" class="crm2-btn crm2-btn-danger crm2-btn-sm" id="crm2-btn-delete-customer">移除客户</button>
      </div>
    `;

    box.querySelector('#crm2-btn-open-wa')?.addEventListener('click', () => openWhatsAppForCustomer(c));
    box.querySelector('#crm2-btn-record-contact')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        await api(`/api/crm/customers/${encodeURIComponent(c.id)}/contact`, {
          method: 'POST',
          body: { channel: 'WhatsApp', preview: '客服登记已跟进联系' },
        });
        showMsg('已登记联系记录');
        await refreshAll(true);
      } catch (err) {
        showMsg(err.message);
      } finally {
        btn.disabled = false;
      }
    });
    box.querySelector('#crm2-btn-link-open')?.addEventListener('click', () => {
      const m = document.getElementById('crm2-link-modal');
      m.hidden = false;
      const inp = document.getElementById('crm2-link-q');
      inp.value = '';
      document.getElementById('crm2-link-results').innerHTML = '<div class="crm2-muted">请输入单号、邮箱或手机号搜索待关联客户</div>';
      inp.focus();
    });
    box.querySelector('#crm2-btn-refresh-fp')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const res = await api(`/api/crm/customers/${encodeURIComponent(c.id)}/refresh-fingerprint`, { method: 'POST', body: {} });
        state.detail = res.customer;
        renderProfileDetail();
        showMsg(res.warnings?.length ? `部分站点拉取超时，已保留缓存：${res.warnings.join('; ')}` : `已实时刷新足迹 (${res.refreshed.join(', ') || '无变动'})`);
      } catch (err) {
        showMsg(err.message);
      } finally {
        btn.disabled = false;
      }
    });
    box.querySelector('#crm2-birthday-save')?.addEventListener('click', async () => {
      const val = document.getElementById('crm2-birthday-input').value;
      try {
        await api(`/api/crm/customers/${encodeURIComponent(c.id)}/birthday`, { method: 'POST', body: { birthday: val || null } });
        showMsg('客户生日已保存');
        await refreshAll(true);
      } catch (err) {
        showMsg(err.message);
      }
    });
    box.querySelector('#crm2-profile-save')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const tier = document.getElementById('crm2-edit-tier').value;
        const customerStatus = document.getElementById('crm2-edit-status').value;
        const prevTags = Array.isArray(c.tags) ? [...c.tags] : [];
        const rawTags = document.getElementById('crm2-edit-tags').value;
        const tags = rawTags.split(/[,，、]/).map((s) => s.trim()).filter(Boolean);
        const notes = document.getElementById('crm2-edit-notes').value;
        await api(`/api/crm/customers/${encodeURIComponent(c.id)}`, {
          method: 'PATCH',
          body: { tier, customerStatus, tags, notes },
        });
        showMsg('客户属性已保存');
        window.WA_OPENWA_SYNC?.syncTagNamesByIdentity?.(
          { phone: c.primaryPhone, email: c.primaryEmail, name: c.name },
          prevTags,
          tags
        )?.catch?.(() => {});
        await refreshAll(true);
      } catch (err) {
        showMsg(err.message);
      } finally {
        btn.disabled = false;
      }
    });
    box.querySelectorAll('[data-crm2-copy]').forEach((b) => b.addEventListener('click', () => copyText(b.dataset.crm2Copy)));
    box.querySelectorAll('[data-crm2-fill]').forEach((b) => b.addEventListener('click', () => fillComposer(b.dataset.crm2Fill)));
    box.querySelectorAll('[data-crm2-resolve-todo]').forEach((b) => {
      b.addEventListener('click', async () => {
        try {
          await api(`/api/crm/todos/${encodeURIComponent(b.dataset.crm2ResolveTodo)}/resolve`, { method: 'POST', body: { status: 'resolved' } });
          showMsg('待办已完成并闭环');
          await refreshAll(true);
        } catch (err) {
          showMsg(err.message);
        }
      });
    });
    box.querySelector('#crm2-btn-delete-customer')?.addEventListener('click', async (e) => {
      if (!window.confirm(`确定移除客户「${c.name || c.primaryPhone || c.primaryEmail}」吗？\n移除后将清理其待办与足迹快照（不会删除手机端 WhatsApp 历史）。`)) return;
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        await api(`/api/crm/customers/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
        closeProfile();
        showMsg(`已移除客户「${c.name || ''}」`);
        await refreshAll(false);
      } catch (err) {
        showMsg(`移除失败：${err.message}`);
        btn.disabled = false;
      }
    });
    box.querySelectorAll('[data-crm2-unlink]').forEach((b) => {
      b.addEventListener('click', async () => {
        try {
          await api('/api/crm/identities/unlink', { method: 'POST', body: { linkId: b.dataset.crm2Unlink } });
          showMsg('已无损解除关联，档案与订单已分离还原');
          await refreshAll(true);
        } catch (err) {
          showMsg(err.message);
        }
      });
    });
  }

  async function runLinkSearch() {
    const q = document.getElementById('crm2-link-q').value.trim();
    const out = document.getElementById('crm2-link-results');
    if (!q) return;
    out.innerHTML = '<div class="crm2-muted">搜索中…</div>';
    try {
      const res = await api(`/api/crm/identities/search?q=${encodeURIComponent(q)}`);
      const items = (res.items || []).filter((x) => x.customerId !== state.selectedId);
      if (!items.length) {
        out.innerHTML = '<div class="crm2-muted">未找到匹配的候选客户</div>';
        return;
      }
      out.innerHTML = items.map((cand) => {
        const ordSummary = (cand.recentOrders || []).map((o) => `${o.orderNumber} ($${o.amount})`).join('、') || '暂无订单';
        return `<div class="crm2-link-cand">
          <div>
            <strong>${esc(cand.name)}</strong>
            <div class="crm2-muted">${esc(cand.primaryPhone || '无手机')} · ${esc(cand.primaryEmail || '无邮箱')}</div>
            <div class="crm2-muted">订单：${esc(ordSummary)}</div>
          </div>
          <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary" data-crm2-do-link="${esc(cand.customerId)}">确认合并</button>
        </div>`;
      }).join('');
      out.querySelectorAll('[data-crm2-do-link]').forEach((b) => {
        b.addEventListener('click', () => performSoftLink(b.dataset.crm2DoLink, false));
      });
    } catch (err) {
      out.innerHTML = `<div class="crm2-muted">${esc(err.message)}</div>`;
    }
  }

  async function performSoftLink(linkedCustomerId, force) {
    try {
      await api('/api/crm/identities/link', {
        method: 'POST',
        body: { primaryCustomerId: state.selectedId, linkedCustomerId, force, reason: 'manual_merge' },
      });
      document.getElementById('crm2-link-modal').hidden = true;
      showMsg('身份已软关联合并，可随时无损解绑');
      await refreshAll(true);
    } catch (err) {
      if (err.status === 409 && err.body?.requiresConfirm) {
        if (window.confirm(err.body.message || '该客户已关联其他手机号，是否仍确认合并为同一客户多号码？')) {
          await performSoftLink(linkedCustomerId, true);
        }
        return;
      }
      showMsg(err.message);
    }
  }

  // ---- Modals: New Customer (phone OR email, NOT locked to WhatsApp), Batch Tags, Store Bindings ----
  function openNewCustomerModal() {
    let backdrop = document.getElementById('crm2-new-cust-modal');
    if (!backdrop) {
      backdrop = document.createElement('div');
      backdrop.id = 'crm2-new-cust-modal';
      backdrop.className = 'crm2-modal-backdrop';
      document.body.appendChild(backdrop);
    }
    const storeOpts = state.stores.map((s) => `<option value="${esc(s.storeId)}">${esc(s.storeId)} · ${esc(s.mediaBuyerLabel || s.mediaBuyer)} (${esc(s.storeDomain)})</option>`).join('');
    backdrop.innerHTML = `
      <form class="crm2-modal" id="crm2-new-cust-form" role="dialog" aria-label="新增客户">
        <div class="crm2-modal-head">
          <strong>新增客户</strong>
          <button type="button" class="crm2-btn" data-crm2-new-close>取消</button>
        </div>
        <div class="crm2-modal-body">
          <div class="crm2-muted">手机号与邮箱至少填写一项；无需绑定 WhatsApp 即可建档跟进。</div>
          <div class="crm2-edit-grid">
            <label class="crm2-field"><span>姓名</span><input name="name" class="crm2-input" placeholder="客户姓名"></label>
            <label class="crm2-field"><span>来源站点</span><select name="storeId" class="crm2-select"><option value="">自动匹配默认站点</option>${storeOpts}</select></label>
            <label class="crm2-field"><span>手机号</span><input name="phone" class="crm2-input" placeholder="如 +17875550192"></label>
            <label class="crm2-field"><span>邮箱</span><input name="email" type="email" class="crm2-input" placeholder="buyer@example.com"></label>
            <label class="crm2-field"><span>地址</span><input name="addressLine" class="crm2-input" placeholder="街道、城市、州/国家"></label>
            <label class="crm2-field"><span>邮编</span><input name="postalCode" class="crm2-input" placeholder="如 00725"></label>
            <label class="crm2-field"><span>客户生日</span><input name="birthday" type="date" class="crm2-input"></label>
            <label class="crm2-field"><span>客户等级</span><select name="tier" class="crm2-select"><option value="">未评级</option>${TIERS.map((t) => `<option value="${t}">${t} 级</option>`).join('')}</select></label>
            <label class="crm2-field"><span>客户状态</span><select name="customerStatus" class="crm2-select"><option value="">未标记</option>${STATUS_DEFS.map(([id, l]) => `<option value="${id}">${l}</option>`).join('')}</select></label>
            <label class="crm2-field"><span>标签（逗号分隔）</span><input name="tags" class="crm2-input" placeholder="VIP, 新线索"></label>
            <label class="crm2-field crm2-field-full"><span>备注</span><textarea name="notes" class="crm2-textarea" rows="2" placeholder="需求或来源说明"></textarea></label>
          </div>
          <div class="crm2-btn-row" style="justify-content:flex-end;margin-top:6px">
            <button type="button" class="crm2-btn" data-crm2-new-close>取消</button>
            <button type="submit" class="crm2-btn crm2-btn-primary">保存客户</button>
          </div>
        </div>
      </form>
    `;
    backdrop.hidden = false;
    backdrop.querySelectorAll('[data-crm2-new-close]').forEach((b) => b.addEventListener('click', () => { backdrop.hidden = true; }));
    backdrop.querySelector('#crm2-new-cust-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const rawTags = String(fd.get('tags') || '');
      const body = {
        name: String(fd.get('name') || '').trim(),
        storeId: String(fd.get('storeId') || '').trim(),
        phone: String(fd.get('phone') || '').trim(),
        email: String(fd.get('email') || '').trim(),
        addressLine: String(fd.get('addressLine') || '').trim(),
        postalCode: String(fd.get('postalCode') || '').trim(),
        birthday: String(fd.get('birthday') || '').trim() || null,
        tier: String(fd.get('tier') || '').trim(),
        customerStatus: String(fd.get('customerStatus') || '').trim(),
        tags: rawTags.split(/[,，、]/).map((s) => s.trim()).filter(Boolean),
        notes: String(fd.get('notes') || '').trim(),
      };
      if (!body.phone && !body.email) {
        showMsg('手机号和邮箱至少填写一项');
        return;
      }
      const btn = e.currentTarget.querySelector('button[type="submit"]');
      btn.disabled = true;
      try {
        await api('/api/crm/customers', { method: 'POST', body });
        backdrop.hidden = true;
        showMsg('客户已创建');
        await refreshAll(false);
      } catch (err) {
        showMsg(err.message);
      } finally {
        btn.disabled = false;
      }
    });
  }

  function openBatchTagModal() {
    const ids = [...state.selectedIds];
    if (!ids.length) return;
    let backdrop = document.getElementById('crm2-batch-tag-modal');
    if (!backdrop) {
      backdrop = document.createElement('div');
      backdrop.id = 'crm2-batch-tag-modal';
      backdrop.className = 'crm2-modal-backdrop';
      document.body.appendChild(backdrop);
    }
    backdrop.innerHTML = `
      <form class="crm2-modal" id="crm2-batch-tag-form" role="dialog" aria-label="批量打标签">
        <div class="crm2-modal-head">
          <strong>批量打标签（已选 ${ids.length} 位客户）</strong>
          <button type="button" class="crm2-btn" data-crm2-bt-close>取消</button>
        </div>
        <div class="crm2-modal-body">
          <label class="crm2-field">
            <span>输入要追加的标签（多个用逗号分隔）</span>
            <input name="tags" class="crm2-input" placeholder="例如：高意向, 待复购, 重点跟进" required>
          </label>
          <div class="crm2-btn-row" style="justify-content:flex-end;margin-top:8px">
            <button type="button" class="crm2-btn" data-crm2-bt-close>取消</button>
            <button type="submit" class="crm2-btn crm2-btn-primary">确认打标</button>
          </div>
        </div>
      </form>
    `;
    backdrop.hidden = false;
    backdrop.querySelectorAll('[data-crm2-bt-close]').forEach((b) => b.addEventListener('click', () => { backdrop.hidden = true; }));
    backdrop.querySelector('#crm2-batch-tag-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const raw = String(new FormData(e.currentTarget).get('tags') || '');
      const tags = raw.split(/[,，、]/).map((s) => s.trim()).filter(Boolean);
      if (!tags.length) return;
      try {
        const res = await api('/api/crm/customers/batch-tags', { method: 'POST', body: { customerIds: ids, action: 'add', tags } });
        backdrop.hidden = true;
        showMsg(`已为 ${res.updated || ids.length} 位客户追加标签`);
        if (window.WA_OPENWA_SYNC?.syncTagNamesByIdentity) {
          for (const cid of ids) {
            const rec = (state.customers || []).find((x) => x.id === cid);
            if (!rec) continue;
            const prev = Array.isArray(rec.tags) ? rec.tags : [];
            window.WA_OPENWA_SYNC.syncTagNamesByIdentity(
              { phone: rec.primaryPhone, email: rec.primaryEmail, name: rec.name },
              prev,
              [...new Set([...prev, ...tags])]
            )?.catch?.(() => {});
          }
        }
        await refreshAll(false);
      } catch (err) {
        showMsg(err.message);
      }
    });
  }

  async function runBatchClearTags() {
    const ids = [...state.selectedIds];
    if (!ids.length) return;
    if (!window.confirm(`确定清空已选 ${ids.length} 位客户的全部标签吗？`)) return;
    try {
      const res = await api('/api/crm/customers/batch-tags', { method: 'POST', body: { customerIds: ids, action: 'clear', tags: [] } });
      showMsg(`已清空 ${res.updated || ids.length} 位客户标签`);
      if (window.WA_OPENWA_SYNC?.syncTagNamesByIdentity) {
        for (const cid of ids) {
          const rec = (state.customers || []).find((x) => x.id === cid);
          if (!rec || !rec.tags?.length) continue;
          window.WA_OPENWA_SYNC.syncTagNamesByIdentity(
            { phone: rec.primaryPhone, email: rec.primaryEmail, name: rec.name },
            rec.tags,
            []
          )?.catch?.(() => {});
        }
      }
      await refreshAll(false);
    } catch (err) {
      showMsg(err.message);
    }
  }

  function exportCustomersCsv() {
    const items = state.customers || [];
    if (!items.length) {
      showMsg('当前没有可导出的客户');
      return;
    }
    const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const headers = ['姓名', '等级', '客户状态', '标签', '手机号', '邮箱', '归属投手', '来源站点', '地址', '邮编', '客户生日', '首次进站', '最近复访', '关注商品', '购物车商品', '浏览商品', '购买商品', '成交单数', '累计消费(USD)', '备注'];
    const lines = [headers.map(q).join(',')];
    for (const c of items) {
      lines.push([
        c.name,
        c.tier ? `${c.tier}级` : '',
        CUST_STATUS_ZH[c.customerStatus] || '',
        (c.tags || []).join('; '),
        c.primaryPhone || '',
        c.primaryEmail || '',
        c.mediaBuyerLabel || '',
        (c.storeIds || []).join('; '),
        c.addressLine || '',
        c.postalCode || '',
        c.birthday || '',
        fmtShortTime(c.firstVisitedAt),
        fmtShortTime(c.lastVisitedAt),
        (c.followedProducts || []).map((x) => x.title).join('; '),
        (c.cartItems || []).map((x) => `${x.title} x${x.qty || 1}`).join('; '),
        (c.viewedProducts || []).map((x) => `${x.title}(${x.viewCount || 1}次)`).join('; '),
        (c.purchasedProducts || []).map((x) => `${x.title} x${x.totalQty || 1}`).join('; '),
        c.paidCount || 0,
        c.totalSpent || '0.00',
        c.notes || '',
      ].map(q).join(','));
    }
    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `customers-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showMsg(`已导出 ${items.length} 位客户`);
  }

  async function triggerOmsCatchUp(btn) {
    if (btn) btn.disabled = true;
    try {
      const res = await api('/api/crm/oms/catch-up', { method: 'POST', body: {} });
      showMsg(res.skipped ? '尚未配置订单同步地址' : `订单同步完成：拉取 ${res.pulled || 0} 条变更`);
      await refreshAll(true);
    } catch (err) {
      showMsg(`同步失败：${err.message}`);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function openStoreBindingsModal() {
    let backdrop = document.getElementById('crm2-bind-modal');
    if (!backdrop) {
      backdrop = document.createElement('div');
      backdrop.id = 'crm2-bind-modal';
      backdrop.className = 'crm2-modal-backdrop';
      backdrop.innerHTML = `
        <div class="crm2-modal" role="dialog" aria-label="员工站点绑定管理">
          <div class="crm2-modal-head">
            <strong>员工绑定站点管理</strong>
            <button type="button" class="crm2-btn" data-crm2-bind-close>关闭</button>
          </div>
          <div class="crm2-modal-body" id="crm2-bind-body"></div>
        </div>
      `;
      document.body.appendChild(backdrop);
      backdrop.querySelector('[data-crm2-bind-close]').addEventListener('click', () => { backdrop.hidden = true; });
    }
    backdrop.hidden = false;
    const body = backdrop.querySelector('#crm2-bind-body');
    const agents = state.userBindings || [];
    if (!agents.length) {
      body.innerHTML = '<div class="crm2-empty">暂无可配置的员工账号</div>';
      return;
    }
    body.innerHTML = agents.map((ag) => `
      <div class="crm2-bind-row" data-crm2-bind-user="${esc(ag.username)}">
        <div class="crm2-bind-head">
          <strong>${esc(ag.name)}（${esc(ag.username)}）</strong>
          <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary" data-crm2-bind-save="${esc(ag.username)}">保存绑定</button>
        </div>
        <div class="crm2-bind-checks">
          ${state.stores.map((s) => `
            <label class="crm2-bind-check">
              <input type="checkbox" value="${esc(s.storeId)}" ${(ag.storeIds || []).includes(s.storeId) ? 'checked' : ''}>
              <span>${esc(s.storeId)} ${esc(s.mediaBuyerLabel || '')} (${esc(s.storeDomain)})</span>
            </label>
          `).join('')}
        </div>
      </div>
    `).join('');
    body.querySelectorAll('[data-crm2-bind-save]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const uname = btn.dataset.crm2BindSave;
        const row = body.querySelector(`[data-crm2-bind-user="${CSS.escape(uname)}"]`);
        const storeIds = [...row.querySelectorAll('input[type="checkbox"]:checked')].map((x) => x.value);
        btn.disabled = true;
        try {
          const res = await api(`/api/crm/users/${encodeURIComponent(uname)}/stores`, { method: 'POST', body: { storeIds } });
          const target = state.userBindings.find((u) => u.username === uname);
          if (target) target.storeIds = res.storeIds || storeIds;
          showMsg(`已更新 ${uname} 的绑定站点`);
        } catch (err) {
          showMsg(`保存失败：${err.message}`);
        } finally {
          btn.disabled = false;
        }
      });
    });
  }

  // ---- Single Unified Customer List (used in both left sidebar #customers AND #master/directory) ----
  function fmtProductsCell(arr, mode) {
    if (!Array.isArray(arr) || arr.length === 0) return '<span class="crm2-cell-empty">—</span>';
    const visible = arr.slice(0, 2).map((x) => {
      if (mode === 'cart') return `<div class="crm2-prod-line is-cart">${esc(x.title)} <b>×${esc(x.qty || 1)}</b></div>`;
      if (mode === 'viewed') return `<div class="crm2-prod-line">${esc(x.title)} <small>(${esc(x.viewCount || 1)}次)</small></div>`;
      if (mode === 'purchased') return `<div class="crm2-prod-line">${esc(x.title)} <small>×${esc(x.totalQty || x.qty || 1)}</small></div>`;
      return `<div class="crm2-prod-line">${esc(x.title)}${x.price ? ` <small>$${esc(x.price)}</small>` : ''}</div>`;
    }).join('');
    const extra = arr.length > 2 ? `<small class="crm2-cell-more">+${arr.length - 2} 项</small>` : '';
    return visible + extra;
  }

  function buildUnifiedToolbarHtml(scope) {
    const signalChips = [
      ['all', '全部'],
      ['logistics_alert', '物流异常'],
      ['abandoned_todo', '弃单待催付'],
      ['has_cart', '有加购'],
      ['cross_store', '跨站老客'],
      ['delivered_repurchase', '已签收待复购'],
    ];
    const storeOpts = `<option value="">全部站点</option>` + state.stores
      .map((s) => `<option value="${esc(s.storeId)}" ${state.storeId === s.storeId ? 'selected' : ''}>${esc(s.storeId)} · ${esc(s.mediaBuyerLabel || s.mediaBuyer || '')} (${esc(s.storeDomain)})</option>`)
      .join('');
    const tierChip = (id, lbl) => `<button type="button" class="crm2-chip ${state.tier === id ? 'active' : ''}" data-crm2-tier="${id}">${lbl}<b data-crm2-tier-cnt="${id}">0</b></button>`;
    const statusChip = (id, lbl) => `<button type="button" class="crm2-chip ${state.customerStatus === id ? 'active' : ''}" data-crm2-cstatus="${id}">${lbl}<b data-crm2-cstatus-cnt="${id}">0</b></button>`;
    return `
      <div class="crm2-main-toolbar" data-crm2-table-toolbar="${scope}">
        <div class="crm2-main-filter-row">
          <input type="search" class="crm2-input crm2-main-search" data-crm2-main-search value="${esc(state.q)}" placeholder="搜索姓名 / 手机号 / 邮箱 / 邮编 / 地址 / 订单号 / 商品 / 标签…">
          <select class="crm2-select crm2-main-store" data-crm2-main-store aria-label="按站点筛选">${storeOpts}</select>
          <select class="crm2-select crm2-main-channel" data-crm2-main-channel aria-label="按渠道筛选">
            <option value="all" ${state.channel === 'all' ? 'selected' : ''}>全部渠道</option>
            <option value="whatsapp" ${state.channel === 'whatsapp' ? 'selected' : ''}>有手机号 / WhatsApp</option>
            <option value="email_only" ${state.channel === 'email_only' ? 'selected' : ''}>仅邮箱</option>
          </select>
          <button type="button" class="crm2-btn" data-crm2-main-reset>重置</button>
          <button type="button" class="crm2-btn" data-crm2-main-refresh>刷新</button>
        </div>
        <div class="crm2-facet-rows">
          <div class="crm2-facet-line"><span class="crm2-facet-label">客户等级</span>${tierChip('all', '全部')}${TIERS.map((t) => tierChip(t, `${t} 级`)).join('')}${tierChip('none', '未评级')}</div>
          <div class="crm2-facet-line"><span class="crm2-facet-label">客户状态</span>${statusChip('all', '全部')}${STATUS_DEFS.map(([id, l]) => statusChip(id, l)).join('')}${statusChip('none', '未标记')}</div>
          <div class="crm2-facet-line"><span class="crm2-facet-label">业务信号</span>${signalChips.map(([id, label]) => `<button type="button" class="crm2-chip ${state.filter === id ? 'active' : ''}" data-crm2-main-filter="${id}">${label}</button>`).join('')}</div>
        </div>
        <div class="crm2-action-bar">
          <button type="button" class="crm2-btn" data-crm2-batch-tag disabled>批量打标签</button>
          <button type="button" class="crm2-btn" data-crm2-batch-clear disabled>清空标签</button>
          ${scope === 'agent' ? '<button type="button" class="crm2-btn crm2-btn-green" data-crm2-go-followups>跟进闭环</button>' : ''}
          <button type="button" class="crm2-btn" data-crm2-export-csv>导出列表</button>
          <button type="button" class="crm2-btn crm2-btn-primary" data-crm2-main-add>+ 新增客户</button>
          ${canRunAdminSync() ? '<button type="button" class="crm2-btn" data-crm2-oms-catchup>同步订单</button>' : ''}
          ${state.user?.role === 'admin' ? '<button type="button" class="crm2-btn" data-crm2-open-binds>员工站点绑定</button>' : ''}
          <span class="crm2-muted crm2-sel-note" data-crm2-sel-note></span>
        </div>
      </div>
    `;
  }

  function renderFacetCounts() {
    const pool = state.allCustomers || [];
    const setCnt = (sel, n) => document.querySelectorAll(sel).forEach((el) => { el.textContent = String(n); });
    setCnt('[data-crm2-tier-cnt="all"]', pool.length);
    for (const t of TIERS) setCnt(`[data-crm2-tier-cnt="${t}"]`, pool.filter((c) => c.tier === t).length);
    setCnt('[data-crm2-tier-cnt="none"]', pool.filter((c) => !c.tier).length);
    setCnt('[data-crm2-cstatus-cnt="all"]', pool.length);
    for (const [id] of STATUS_DEFS) setCnt(`[data-crm2-cstatus-cnt="${id}"]`, pool.filter((c) => c.customerStatus === id).length);
    setCnt('[data-crm2-cstatus-cnt="none"]', pool.filter((c) => !c.customerStatus).length);
  }

  function renderBatchToolbarState() {
    const n = state.selectedIds.size;
    document.querySelectorAll('[data-crm2-batch-tag], [data-crm2-batch-clear]').forEach((b) => { b.disabled = n === 0; });
    document.querySelectorAll('[data-crm2-sel-note]').forEach((el) => {
      el.textContent = n > 0 ? `已选 ${n} 位客户` : '点击客户姓名可打开完整客户档案并编辑等级、状态与备注';
    });
  }

  function bindUnifiedToolbar(container) {
    const searchEl = container.querySelector('[data-crm2-main-search]');
    let timer = 0;
    searchEl?.addEventListener('input', (e) => {
      state.q = e.target.value.trim();
      clearTimeout(timer);
      timer = setTimeout(() => loadCustomers(false), 180);
    });
    container.querySelector('[data-crm2-main-store]')?.addEventListener('change', (e) => {
      state.storeId = e.target.value;
      loadCustomers(false);
    });
    container.querySelector('[data-crm2-main-channel]')?.addEventListener('change', (e) => {
      state.channel = e.target.value;
      loadCustomers(false);
    });
    container.querySelector('[data-crm2-main-reset]')?.addEventListener('click', () => {
      state.filter = 'all';
      state.tier = 'all';
      state.customerStatus = 'all';
      state.channel = 'all';
      state.storeId = '';
      state.q = '';
      if (searchEl) searchEl.value = '';
      const st = container.querySelector('[data-crm2-main-store]'); if (st) st.value = '';
      const ch = container.querySelector('[data-crm2-main-channel]'); if (ch) ch.value = 'all';
      syncToolbarActiveChips(container);
      loadCustomers(false);
    });
    container.querySelector('[data-crm2-main-refresh]')?.addEventListener('click', () => refreshAll(false));
    container.querySelector('[data-crm2-main-add]')?.addEventListener('click', openNewCustomerModal);
    container.querySelector('[data-crm2-batch-tag]')?.addEventListener('click', openBatchTagModal);
    container.querySelector('[data-crm2-batch-clear]')?.addEventListener('click', runBatchClearTags);
    container.querySelector('[data-crm2-go-followups]')?.addEventListener('click', goToFollowups);
    container.querySelector('[data-crm2-export-csv]')?.addEventListener('click', exportCustomersCsv);
    container.querySelector('[data-crm2-oms-catchup]')?.addEventListener('click', (e) => triggerOmsCatchUp(e.currentTarget));
    container.querySelector('[data-crm2-open-binds]')?.addEventListener('click', openStoreBindingsModal);

    container.querySelectorAll('[data-crm2-tier]').forEach((b) => {
      b.addEventListener('click', () => {
        state.tier = b.dataset.crm2Tier;
        syncToolbarActiveChips(container);
        loadCustomers(false);
      });
    });
    container.querySelectorAll('[data-crm2-cstatus]').forEach((b) => {
      b.addEventListener('click', () => {
        state.customerStatus = b.dataset.crm2Cstatus;
        syncToolbarActiveChips(container);
        loadCustomers(false);
      });
    });
    container.querySelectorAll('[data-crm2-main-filter]').forEach((b) => {
      b.addEventListener('click', () => {
        state.filter = b.dataset.crm2MainFilter;
        syncToolbarActiveChips(container);
        loadCustomers(false);
      });
    });
    renderFacetCounts();
    renderBatchToolbarState();
  }

  function syncToolbarActiveChips(container) {
    container.querySelectorAll('[data-crm2-tier]').forEach((x) => x.classList.toggle('active', x.dataset.crm2Tier === state.tier));
    container.querySelectorAll('[data-crm2-cstatus]').forEach((x) => x.classList.toggle('active', x.dataset.crm2Cstatus === state.customerStatus));
    container.querySelectorAll('[data-crm2-main-filter]').forEach((x) => x.classList.toggle('active', x.dataset.crm2MainFilter === state.filter));
  }

  function renderUnifiedTableHtml(scope, errorMsg = '') {
    if (errorMsg) return `<div class="crm2-empty">加载失败：${esc(errorMsg)}</div>`;
    if (!state.customersLoaded) return '<div class="crm2-empty">正在加载客户列表…</div>';
    const items = state.customers || [];
    const allChecked = items.length > 0 && items.every((c) => state.selectedIds.has(c.id));
    const headers = [
      `<input type="checkbox" data-crm2-select-all aria-label="全选当前客户" ${allChecked ? 'checked' : ''}>`,
      '姓名',
      '等级 / 状态',
      '标签',
      '手机号',
      '邮箱',
      '归属投手',
      '地址',
      '邮编',
      '客户生日',
      '进站时间',
      '关注商品',
      '购物车商品',
      '浏览商品',
      '购买商品',
      '订单 / 物流',
      '操作',
    ];
    const rowsHtml = items.length
      ? items.map((c) => {
          const rowCls = c.pinRank === 0 ? 'is-urgent-red' : c.pinRank === 1 ? 'is-urgent-yellow' : '';
          const badgeHtml = [
            c.isCrossStore ? '<span class="crm2-pill is-abandoned">跨站</span>' : '',
            c.isEmailOnly ? '<span class="crm2-pill is-email-only">仅邮箱</span>' : '',
            ...(c.badges || []).map((b) => `<span class="crm2-pill is-${esc(b.kind)}">${esc(b.text)}</span>`),
          ].filter(Boolean).join(' ');
          const tierBadge = c.tier ? `<span class="crm2-pill is-tier">${esc(c.tier)} 级</span>` : '';
          const stLabel = CUST_STATUS_ZH[c.customerStatus] || '';
          const stCls = c.customerStatus === 'converted' ? 'paid' : c.customerStatus === 'abandoned' ? 'abandoned' : 'unfulfilled';
          const statusBadge = stLabel ? `<span class="crm2-pill is-${stCls}">${esc(stLabel)}</span>` : '';
          const tagsHtml = (c.tags || []).length
            ? c.tags.slice(0, 3).map((t) => `<span class="crm2-tag-chip">${esc(t)}</span>`).join('') + (c.tags.length > 3 ? `<small class="crm2-cell-more">+${c.tags.length - 3}</small>` : '')
            : '<span class="crm2-cell-empty">—</span>';
          const storeTags = (c.stores || []).map((s) => `<span class="crm2-store-tag">${esc(s.storeId)} ${esc(s.mediaBuyerLabel || '')}</span>`).join(' ');
          const fulfillBadge = c.latestFulfillmentStatus
            ? `<span class="crm2-pill is-${esc(c.latestFulfillmentStatus)}">${esc(FULFILL_ZH[c.latestFulfillmentStatus] || c.latestFulfillmentStatus)}</span>`
            : '';
          const inspectBtn = scope === 'master' && c.legacySite && c.legacyCustomerId
            ? `<button type="button" class="crm2-btn crm2-btn-sm" data-master="openCust" data-id="${esc(c.legacySite)}" data-cid="${esc(c.legacyCustomerId)}">巡检会话</button>`
            : '';
          const waBtn = scope === 'agent' && c.primaryPhone
            ? `<button type="button" class="crm2-btn crm2-btn-sm" data-crm2-wa-cid="${esc(c.id)}">发消息</button>`
            : '';
          return `<tr class="${rowCls}" data-crm2-table-row="${esc(c.id)}">
            <td class="crm2-sticky-chk"><input type="checkbox" data-crm2-select-row="${esc(c.id)}" ${state.selectedIds.has(c.id) ? 'checked' : ''} aria-label="选择 ${esc(c.name)}"></td>
            <td class="crm2-sticky-col">
              <button type="button" class="crm2-name-link" data-crm2-open-cid="${esc(c.id)}"><strong>${esc(c.name || '未命名客户')}</strong></button>
              ${badgeHtml ? `<div class="crm2-row-tags" style="margin-top:4px">${badgeHtml}</div>` : ''}
            </td>
            <td class="crm2-nowrap"><div class="crm2-row-tags">${tierBadge}${statusBadge || (!tierBadge ? '<span class="crm2-cell-empty">未标记</span>' : '')}</div></td>
            <td><div class="crm2-row-tags">${tagsHtml}</div></td>
            <td class="crm2-nowrap">${esc(c.primaryPhone || '—')}</td>
            <td class="crm2-break">${esc(c.primaryEmail || '—')}</td>
            <td>
              <div><strong>${esc(c.mediaBuyerLabel || '未归属')}</strong></div>
              <div class="crm2-row-tags" style="margin-top:3px">${storeTags}</div>
              ${c.attributionSummary ? `<small class="crm2-cell-sub">${esc(c.attributionSummary)}</small>` : ''}
            </td>
            <td>${esc(c.addressLine || '—')}</td>
            <td class="crm2-nowrap"><strong>${esc(c.postalCode || '—')}</strong></td>
            <td class="crm2-nowrap">${esc(c.birthday || '未填')}</td>
            <td class="crm2-nowrap">
              <div>首：${esc(fmtShortTime(c.firstVisitedAt))}</div>
              ${c.lastVisitedAt ? `<small class="crm2-cell-sub">复：${esc(fmtShortTime(c.lastVisitedAt))}</small>` : ''}
            </td>
            <td>${fmtProductsCell(c.followedProducts, 'followed')}</td>
            <td>${fmtProductsCell(c.cartItems, 'cart')}</td>
            <td>${fmtProductsCell(c.viewedProducts, 'viewed')}</td>
            <td>${fmtProductsCell(c.purchasedProducts, 'purchased')}</td>
            <td>
              <div><strong>${c.paidCount || 0}</strong> 单 · $${esc(c.totalSpent || '0.00')}</div>
              ${c.activeAbandonedCount ? `<small class="crm2-warn-txt">弃单 ${c.activeAbandonedCount}</small>` : ''}
              <div class="crm2-row-tags" style="margin-top:3px">${fulfillBadge}</div>
              ${c.lastContactAt ? `<small class="crm2-cell-sub">最近联系：${esc(c.lastContactBy || '')} ${esc(fmtShortTime(c.lastContactAt))}</small>` : ''}
            </td>
            <td class="crm2-nowrap">
              <div class="crm2-btn-row">
                <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary" data-crm2-open-cid="${esc(c.id)}">档案</button>
                ${waBtn}${inspectBtn}
              </div>
            </td>
          </tr>`;
        }).join('')
      : `<tr><td colspan="${headers.length}" class="crm2-empty">暂无匹配客户</td></tr>`;

    const mobCardsHtml = items.length
      ? `<div class="crm2-mob-cards">${items.map((c) => `
          <article class="crm2-mob-card ${c.pinRank === 0 ? 'is-urgent-red' : c.pinRank === 1 ? 'is-urgent-yellow' : ''}">
            <div class="crm2-row-top">
              <strong>${esc(c.name || '未命名客户')}${c.tier ? ` · ${esc(c.tier)}级` : ''}</strong>
              <span>${esc(c.mediaBuyerLabel || '未归属')}</span>
            </div>
            <div class="crm2-muted">手机：${esc(c.primaryPhone || '—')} · 邮箱：${esc(c.primaryEmail || '—')}</div>
            <div class="crm2-muted">地址：${esc(c.addressLine || '—')} · 邮编：${esc(c.postalCode || '—')} · 生日：${esc(c.birthday || '未填')}</div>
            <div class="crm2-muted">关注 ${c.followedCount || 0} · 加购 ${c.cartCount || 0} · 浏览 ${c.viewedCount || 0} · 已购 ${c.purchasedCount || 0} · $${esc(c.totalSpent || '0.00')}</div>
            <div class="crm2-btn-row" style="margin-top:6px">
              <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary" data-crm2-open-cid="${esc(c.id)}">查看档案</button>
              ${scope === 'agent' && c.primaryPhone ? `<button type="button" class="crm2-btn crm2-btn-sm" data-crm2-wa-cid="${esc(c.id)}">发消息</button>` : ''}
            </div>
          </article>
        `).join('')}</div>`
      : '<div class="crm2-mob-cards"><div class="crm2-empty">暂无匹配客户</div></div>';

    return `
      ${mobCardsHtml}
      <div class="crm2-table-scroll" tabindex="0" aria-label="客户列表">
        <table class="crm2-main-table">
          <thead><tr>${headers.map((h, i) => `<th scope="col" class="${i === 0 ? 'crm2-sticky-chk' : i === 1 ? 'crm2-sticky-col' : ''}">${i === 0 ? h : esc(h)}</th>`).join('')}</tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
      <div class="crm2-table-foot">
        <span>共 <strong>${items.length}</strong> 位客户（总库 ${state.allCustomers.length} 位；表格支持横向滚动查看全部字段）</span>
      </div>
    `;
  }

  function renderUnifiedCustomerTables(errorMsg = '') {
    document.querySelectorAll('[data-crm2-table-body]').forEach((el) => {
      const scope = el.dataset.crm2Scope || 'agent';
      el.innerHTML = renderUnifiedTableHtml(scope, errorMsg);
      el.querySelectorAll('[data-crm2-open-cid]').forEach((btn) => {
        btn.addEventListener('click', () => openProfile(btn.dataset.crm2OpenCid));
      });
      el.querySelectorAll('[data-crm2-wa-cid]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const target = state.customers.find((x) => x.id === btn.dataset.crm2WaCid);
          if (target) openWhatsAppForCustomer(target);
        });
      });
      el.querySelector('[data-crm2-select-all]')?.addEventListener('change', (e) => {
        if (e.target.checked) state.customers.forEach((c) => state.selectedIds.add(c.id));
        else state.customers.forEach((c) => state.selectedIds.delete(c.id));
        el.querySelectorAll('[data-crm2-select-row]').forEach((cb) => { cb.checked = e.target.checked; });
        renderBatchToolbarState();
      });
      el.querySelectorAll('[data-crm2-select-row]').forEach((cb) => {
        cb.addEventListener('change', () => {
          const id = cb.dataset.crm2SelectRow;
          if (cb.checked) state.selectedIds.add(id);
          else state.selectedIds.delete(id);
          renderBatchToolbarState();
        });
      });
    });
  }

  // Main Entry #1: Single Unified Left Sidebar "客户列表" (NO dual tabs!)
  function mountMainCustomerList() {
    if (!state.ready) return;
    const page = document.querySelector('#app-shell section.fid-page');
    if (!page) return;
    const h1 = page.querySelector('h1');
    if (!h1 || h1.textContent.trim() !== '客户列表' || !page.querySelector('#fid-customer-search-form')) return;

    for (const ch of [...page.children]) {
      if (ch !== h1 && !ch.hasAttribute('data-crm2-main-customers')) ch.hidden = true;
    }
    let panel = page.querySelector('[data-crm2-main-customers]');
    if (!panel) {
      panel = document.createElement('div');
      panel.className = 'crm2-main-panel';
      panel.dataset.crm2MainCustomers = '1';
      panel.innerHTML = `${buildUnifiedToolbarHtml('agent')}<div class="crm2-table-card" data-crm2-table-body data-crm2-scope="agent"></div>`;
      h1.insertAdjacentElement('afterend', panel);
      bindUnifiedToolbar(panel);
      if (!state.customersLoaded) loadCustomers(false);
      else renderUnifiedCustomerTables();
    }
  }

  // Main Entry #2: Single Merged Follow-Up Queue inside Left Sidebar "跟进闭环"
  function extractManualFollowupRows(legacyCard) {
    if (!legacyCard) return [];
    const rows = [...legacyCard.querySelectorAll('table tbody tr')];
    const out = [];
    rows.forEach((tr, idx) => {
      const tds = tr.querySelectorAll('td');
      if (tds.length < 6) return; // skip empty-state row
      const isOverdue = Boolean(tds[3].querySelector('.overdue'));
      const isHigh = tds[4].textContent.includes('重点');
      out.push({
        idx,
        source: 'manual',
        rank: isOverdue ? 3 : isHigh ? 4 : 5,
        customerHtml: tds[0].innerHTML,
        tagHtml: tds[1].innerHTML,
        titleHtml: tds[2].innerHTML,
        dueHtml: tds[3].innerHTML,
        priorityText: isOverdue ? '已逾期' : isHigh ? '重点' : '普通',
        actionDoneBtn: tds[5].querySelector('[data-action="taskDone"]'),
        actionChatBtn: tds[5].querySelector('[data-action="openConversation"]'),
        actionProfileBtn: tds[5].querySelector('[data-action="profile"]'),
        actionDeleteBtn: tds[5].querySelector('[data-action="lcTaskDelete"]'),
      });
    });
    return out;
  }

  function renderMergedFollowupQueue() {
    const box = document.querySelector('[data-crm2-main-followups]');
    if (!box) return;
    const wrap = box.closest('.lc-wrap');
    const legacyCard = wrap ? [...wrap.querySelectorAll('.fid-table-card')].find((el) => !box.contains(el)) : null;
    const manualRows = extractManualFollowupRows(legacyCard);
    const sysRows = (state.todos || []).map((t) => ({
      source: 'system',
      rank: t.kind === 'logistics_exception' ? 0 : t.kind === 'logistics_expired' ? 1 : 2,
      todo: t,
    }));

    // Update "跟进待办队列" tab count badge to unified total
    const todoTabBadge = wrap?.querySelector('[data-action="lcFollowTab"][data-id="todo"] b');
    if (todoTabBadge) todoTabBadge.textContent = String(sysRows.length + manualRows.length);

    const visible = [...sysRows, ...manualRows]
      .filter((r) => state.followupSource === 'all' || r.source === state.followupSource)
      .sort((a, b) => a.rank - b.rank);

    const srcChip = (id, lbl, cnt) => `<button type="button" class="crm2-chip ${state.followupSource === id ? 'active' : ''}" data-crm2-fu-src="${id}">${lbl}<b>${cnt}</b></button>`;
    const bodyHtml = visible.length
      ? visible.map((item, rowIndex) => {
          if (item.source === 'system') {
            const t = item.todo;
            const detailTxt = fmtTodoDetail(t.detail);
            const tone = t.kind === 'logistics_exception' ? 'exception' : t.kind === 'logistics_expired' ? 'expired' : 'abandoned';
            const rowCls = t.kind === 'logistics_exception' ? 'is-urgent-red' : 'is-urgent-yellow';
            return `<tr class="${rowCls}">
              <td class="crm2-nowrap"><span class="crm2-pill is-${tone}">${esc(t.badge || '系统预警')}</span></td>
              <td><button type="button" class="crm2-name-link" data-crm2-fu-open="${esc(t.customerId)}"><strong>${esc(t.customerName || t.customerId)}</strong></button></td>
              <td>${t.storeId ? `<span class="crm2-store-tag">${esc(t.storeId)}</span>` : '<span class="crm2-cell-empty">—</span>'}</td>
              <td><strong>${esc(t.title)}</strong>${detailTxt ? `<div class="crm2-muted">${esc(detailTxt)}</div>` : ''}</td>
              <td class="crm2-nowrap">${esc(fmtShortTime(t.createdAt || t.dueAt))}</td>
              <td class="crm2-nowrap"><span class="crm2-pill is-${tone}">${t.kind === 'logistics_exception' ? '置顶紧急' : '优先处理'}</span></td>
              <td class="crm2-nowrap">
                <div class="crm2-btn-row">
                  <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary" data-crm2-fu-resolve="${esc(t.id)}">完成并闭环</button>
                  <button type="button" class="crm2-btn crm2-btn-sm" data-crm2-fu-open="${esc(t.customerId)}">客户档案</button>
                </div>
              </td>
            </tr>`;
          }
          return `<tr data-crm2-manual-row="${rowIndex}">
            <td class="crm2-nowrap"><span class="crm2-pill is-unfulfilled">手动任务</span></td>
            <td>${item.customerHtml}</td>
            <td>${item.tagHtml}</td>
            <td>${item.titleHtml}</td>
            <td class="crm2-nowrap">${item.dueHtml}</td>
            <td class="crm2-nowrap">${esc(item.priorityText)}</td>
            <td class="crm2-nowrap">
              <div class="crm2-btn-row">
                ${item.actionDoneBtn ? `<button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary" data-crm2-m-act="done" data-crm2-m-idx="${item.idx}">${esc(item.actionDoneBtn.textContent.trim() || '完成并闭环')}</button>` : ''}
                ${item.actionChatBtn ? `<button type="button" class="crm2-btn crm2-btn-sm" data-crm2-m-act="chat" data-crm2-m-idx="${item.idx}">去聊天</button>` : ''}
                ${item.actionProfileBtn ? `<button type="button" class="crm2-btn crm2-btn-sm" data-crm2-m-act="profile" data-crm2-m-idx="${item.idx}">档案</button>` : ''}
                ${item.actionDeleteBtn ? `<button type="button" class="crm2-btn crm2-btn-sm" data-crm2-m-act="del" data-crm2-m-idx="${item.idx}">删除</button>` : ''}
              </div>
            </td>
          </tr>`;
        }).join('')
      : '<tr><td colspan="7" class="crm2-empty">当前筛选下没有待跟进任务</td></tr>';

    box.innerHTML = `
      <div class="crm2-fu-toolbar">
        <div class="crm2-chips">
          ${srcChip('all', '全部待办', sysRows.length + manualRows.length)}
          ${srcChip('system', '系统预警', sysRows.length)}
          ${srcChip('manual', '手动任务', manualRows.length)}
        </div>
        <button type="button" class="crm2-btn crm2-btn-sm" data-crm2-fu-refresh>刷新待办</button>
      </div>
      <div class="crm2-table-card">
        <div class="crm2-table-scroll">
          <table class="crm2-fu-table">
            <thead><tr>
              <th>来源</th><th>客户</th><th>站点 / 标签</th><th>跟进事项</th><th>触发 / 截止时间</th><th>优先级</th><th>操作</th>
            </tr></thead>
            <tbody>${bodyHtml}</tbody>
          </table>
        </div>
      </div>
    `;

    box.querySelectorAll('[data-crm2-fu-src]').forEach((b) => {
      b.addEventListener('click', () => {
        state.followupSource = b.dataset.crm2FuSrc;
        renderMergedFollowupQueue();
      });
    });
    box.querySelector('[data-crm2-fu-refresh]')?.addEventListener('click', () => loadTodos());
    box.querySelectorAll('[data-crm2-fu-open]').forEach((b) => {
      b.addEventListener('click', () => openProfile(b.dataset.crm2FuOpen));
    });
    box.querySelectorAll('[data-crm2-fu-resolve]').forEach((b) => {
      b.addEventListener('click', async () => {
        b.disabled = true;
        try {
          await api(`/api/crm/todos/${encodeURIComponent(b.dataset.crm2FuResolve)}/resolve`, { method: 'POST', body: { status: 'resolved' } });
          showMsg('待办已完成并闭环');
          await refreshAll(true);
        } catch (err) {
          showMsg(err.message);
          b.disabled = false;
        }
      });
    });
    box.querySelectorAll('[data-crm2-m-act]').forEach((b) => {
      b.addEventListener('click', () => {
        const m = manualRows.find((r) => r.idx === Number(b.dataset.crm2MIdx));
        if (!m) return;
        const map = { done: m.actionDoneBtn, chat: m.actionChatBtn, profile: m.actionProfileBtn, del: m.actionDeleteBtn };
        map[b.dataset.crm2MAct]?.click();
      });
    });
  }

  function mountMainFollowups() {
    if (!state.ready) return;
    const wrap = document.querySelector('#app-shell section.fid-page .lc-wrap');
    if (!wrap) return;
    const todoTab = wrap.querySelector('[data-action="lcFollowTab"][data-id="todo"]');
    const isTodoTab = Boolean(todoTab && todoTab.getAttribute('aria-pressed') === 'true');
    const bar = wrap.querySelector('.lc-radar-bar');
    if (!isTodoTab || !bar) {
      wrap.querySelector('[data-crm2-main-followups]')?.remove();
      for (const ch of [...wrap.children]) {
        if (ch.dataset.crm2HiddenFu === '1') {
          ch.hidden = false;
          delete ch.dataset.crm2HiddenFu;
        }
      }
      return;
    }

    // Hide every sibling rendered after the sub-tab bar (their live manual rows are merged into our single queue table)
    let pastBar = false;
    for (const ch of [...wrap.children]) {
      if (ch === bar) { pastBar = true; continue; }
      if (!pastBar || ch.hasAttribute('data-crm2-main-followups')) continue;
      ch.hidden = true;
      ch.dataset.crm2HiddenFu = '1';
    }

    let box = wrap.querySelector('[data-crm2-main-followups]');
    if (!box) {
      box = document.createElement('section');
      box.className = 'crm2-fu-wrap';
      box.dataset.crm2MainFollowups = '1';
      bar.insertAdjacentElement('afterend', box);
      renderMergedFollowupQueue();
    }
  }

  // Main Entry #5: Single Unified Supervisor "#master" Customer Directory (NO dual tabs!)
  function mountMasterDirectory() {
    if (!state.ready) return;
    const master = document.getElementById('master');
    if (!master || master.hidden) return;
    const results = master.querySelector('#master-dir-results');
    if (!results) return;
    const card = results.closest('section.ms-table-card');
    if (!card) return;

    for (const el of [card.querySelector('.ms-dir-toolbar'), card.querySelector('.ms-dir-pills'), results]) {
      if (el) el.hidden = true;
    }
    let panel = card.querySelector('[data-crm2-master-directory]');
    if (!panel) {
      panel = document.createElement('div');
      panel.className = 'crm2-main-panel';
      panel.dataset.crm2MasterDirectory = '1';
      panel.innerHTML = `${buildUnifiedToolbarHtml('master')}<div class="crm2-table-card" data-crm2-table-body data-crm2-scope="master"></div>`;
      card.prepend(panel);
      bindUnifiedToolbar(panel);
      if (!state.customersLoaded) loadCustomers(false);
      else renderUnifiedCustomerTables();
    }
  }

  // Seamless link inside chat 360° drawer -> opens the same unified Customer Profile
  function observeDossierDrawer() {
    const dlg = document.getElementById('dialog');
    if (!dlg) return;
    const mo = new MutationObserver(() => {
      if (!state.ready || !dlg.open || !dlg.classList.contains('lc-dossier-drawer')) return;
      const body = dlg.querySelector('.lc-dossier-body');
      if (!body || body.querySelector('[data-crm2-dossier-bridge]')) return;
      const bar = document.createElement('div');
      bar.className = 'crm2-dossier-bridge';
      bar.dataset.crm2DossierBridge = '1';
      bar.innerHTML = `<span>完整客户档案（12 项字段 / 订单物流 / 身份关联）</span><button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary">打开客户档案</button>`;
      bar.querySelector('button').addEventListener('click', async () => {
        const phoneMatch = (dlg.textContent || '').match(/\+?\d[\d\s\-()]{7,18}/);
        let cid = null;
        if (phoneMatch) {
          try {
            const lk = await api(`/api/crm/customers/lookup?phone=${encodeURIComponent(phoneMatch[0])}`);
            if (lk.customer) cid = lk.customer.id;
          } catch {}
        }
        dlg.close?.();
        openProfile(cid);
      });
      body.prepend(bar);
    });
    mo.observe(dlg, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'class'] });
  }

  // ---- Realtime WebSocket ----
  function connectWs() {
    if (!state.ready || state.ws) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws;
    try {
      ws = new WebSocket(`${proto}//${location.host}/api/crm/ws`);
    } catch {
      return;
    }
    state.ws = ws;
    const setDot = (ok) => {
      const d = document.getElementById('crm2-ws-dot');
      if (d) d.classList.toggle('is-online', ok);
    };
    ws.addEventListener('open', () => {
      state.wsReconnectMs = 1000;
      setDot(true);
    });
    ws.addEventListener('message', (ev) => {
      let msg = null;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (!msg || msg.type === 'ws:ready') return;
      loadTodos();
      if (state.drawerOpen || document.querySelector('[data-crm2-main-customers], [data-crm2-master-directory]')) {
        loadCustomers(state.drawerOpen);
      }
    });
    ws.addEventListener('close', () => {
      state.ws = null;
      setDot(false);
      const delay = state.wsReconnectMs;
      state.wsReconnectMs = Math.min(15000, state.wsReconnectMs * 2);
      setTimeout(connectWs, delay);
    });
    ws.addEventListener('error', () => {
      try { ws.close(); } catch {}
    });
  }

  let mountTimer = 0;
  function scheduleMainMounts() {
    if (!state.ready) return;
    clearTimeout(mountTimer);
    mountTimer = setTimeout(() => {
      ensureTopbarTodoPill();
      mountMainCustomerList();
      mountMainFollowups();
      mountMasterDirectory();
    }, 35);
  }

  function observeMainViews() {
    for (const id of ['app-shell', 'master']) {
      const root = document.getElementById(id);
      if (!root) continue;
      const mo = new MutationObserver(() => scheduleMainMounts());
      mo.observe(root, { childList: true, subtree: true });
    }
    window.addEventListener('hashchange', scheduleMainMounts);
    window.addEventListener('popstate', scheduleMainMounts);
  }

  function isSignedInUiVisible() {
    const shell = document.getElementById('app-shell');
    const master = document.getElementById('master');
    return Boolean((shell && !shell.hidden) || (master && !master.hidden));
  }

  async function initWhenSignedIn() {
    if (state.ready) return;
    if (!isSignedInUiVisible()) {
      setTimeout(initWhenSignedIn, 350);
      return;
    }
    try {
      const cfg = await api('/api/crm/config');
      if (!cfg.ok || cfg.user?.role === 'tech') return;
      state.ready = true;
      state.user = cfg.user;
      state.stores = cfg.stores || [];
      state.userBindings = cfg.userBindings || [];
      state.omsConfigured = Boolean(cfg.omsConfigured);
      ensureTopbarTodoPill();
      observeDossierDrawer();
      observeMainViews();
      await Promise.all([loadTodos(), loadCustomers(false)]);
      scheduleMainMounts();
      connectWs();
      setInterval(scheduleMainMounts, 2500);
    } catch (err) {
      if (err && err.status === 403 && err.body && err.body.error === 'forbidden') return;
      setTimeout(initWhenSignedIn, 3000);
    }
  }

  async function lookupByIdentity({ phone = '', email = '', legacyId = '' } = {}) {
    if (!state.ready) return null;
    const qs = new URLSearchParams();
    if (phone) qs.set('phone', phone);
    if (email) qs.set('email', email);
    if (legacyId) qs.set('legacyId', legacyId);
    if (!qs.toString()) return null;
    try {
      const res = await api(`/api/crm/customers/lookup?${qs.toString()}`);
      return res.customer || null;
    } catch {
      return null;
    }
  }

  async function deleteCustomerByIdentity(identity = {}) {
    const found = await lookupByIdentity(identity);
    if (!found || !found.id) return { ok: true, deleted: false };
    await api(`/api/crm/customers/${encodeURIComponent(found.id)}`, { method: 'DELETE' });
    if (state.selectedId === found.id) closeProfile();
    await refreshAll(false);
    return { ok: true, deleted: true, deletedId: found.id };
  }

  window.WA_CRM_V2 = {
    open: openProfile,
    close: closeProfile,
    refresh: () => refreshAll(true),
    refreshEmbedded: () => refreshAll(false),
    lookupByIdentity,
    deleteCustomerByIdentity,
    fillComposer,
    state,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(initWhenSignedIn, 400));
  } else {
    setTimeout(initWhenSignedIn, 400);
  }
})();
