// WA-SCRM V2 Unified Agent Workspace (Canary Cutover behind per-user Feature Flag, 1-click V1 rollback).
// Completely decoupled from V1 sub-site app.js/fidelity-openwa.js so V1 employees remain 100% untouched.
// Communicates strictly with wa-scrm-master (/api/v2/*, /api/ai/*, /api/site/shared).
(() => {
  'use strict';

  const $ = sel => document.querySelector(sel);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const icon = name => `<span class="fid-ico" data-icon="${esc(name)}" aria-hidden="true"></span>`;
  const nextReqId = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : 'r_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10));

  const TIER_LIST = ['', 'S', 'A', 'B', 'C', 'D'];
  const STATUS_PRESETS = ['新客户', '跟进中', '已报价', '已成交', '复购老客', '售后中', '暂缓'];
  const AI_PERSONA_MAX = 4000;
  const AI_REP_NAME_MAX = 40;
  const REWRITE_PRESETS = [
    ['更地道礼貌', '改写得更地道、自然礼貌，保持原意不变'],
    ['简短催单', '改写得更简短友好，温和提醒客户确认下单'],
    ['售后安抚', '语气更真诚体贴，先安抚客户情绪并清晰说明处理方案'],
  ];

  function paintIcons(root) {
    if (!root) return;
    for (const el of root.querySelectorAll('[data-icon]:empty')) {
      const nodes = window.WA_ICONS?.[el.dataset.icon];
      if (!nodes) continue;
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) {
        svg.setAttribute(k, v);
      }
      for (const [tag, attrs] of nodes) {
        const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
        for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
        svg.append(node);
      }
      el.replaceChildren(svg);
    }
  }

  function toast(msg) {
    const box = $('#toast');
    if (!box) return;
    box.textContent = String(msg || '');
    box.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => box.classList.remove('show'), 3600);
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16);
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    const hm = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
    if (sameDay) return hm;
    return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  }

  function initials(name, fallback = '客') {
    const s = String(name || '').trim();
    if (!s) return fallback;
    const parts = s.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return s.slice(0, 2).toUpperCase();
  }

  function applyRepName(personaText, repName) {
    let text = String(personaText || '').trim();
    if (!text) return '';
    const name = String(repName || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, AI_REP_NAME_MAX);
    text = text.replace(/\{\{\s*REP_NAME(?:\s*\|\s*([^}]+?))?\s*\}\}/gi, (_, fb) => (name || (fb ? String(fb).trim() : '')));
    if (!name) return text;
    text = text.replace(/((?:默认)?英文名|默认名)([：:\s]+)([A-Za-z][A-Za-z .'-]{0,30})/g, (_, label, sep) => `${label.replace(/^默认/, '对外')}${sep}${name}`);
    const lockLine = `【顾问对外英文名锁定】当前顾问对外使用的英文名为 ${name}。在回复中自我介绍、落款或提及自己名字时，请严格使用 ${name}，不要使用人设原文中的其他默认英文名。`;
    if (text.includes(lockLine)) return text;
    const combined = `${lockLine}\n${text}`;
    return combined.length <= AI_PERSONA_MAX ? combined : `${lockLine}\n${text.slice(0, AI_PERSONA_MAX - lockLine.length - 1)}`;
  }

  async function api(path, { method = 'GET', body, rawBody, contentType, timeout = 25000 } = {}) {
    const headers = {};
    let payload;
    if (rawBody !== undefined) {
      headers['Content-Type'] = contentType || 'application/octet-stream';
      payload = rawBody;
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    try {
      const res = await fetch(path, {
        method,
        headers,
        body: payload,
        signal: AbortSignal.timeout(timeout),
      });
      const json = await res.json().catch(() => ({}));
      return { status: res.status, body: json };
    } catch {
      return { status: 0, body: { error: 'network-error' } };
    }
  }

  const state = {
    active: false,
    user: null,
    opts: {},
    tab: 'inbox', // dashboard | inbox | pool | followups | orders | prices | notifications
    workspace: null,
    dashboard: null,
    shared: { priceList: null, quickReplies: [], tagGroups: [], personas: [], defaultPersona: '', aiConfig: null },
    priceQuery: '',
    aiStatus: null,
    customers: [],
    customersTotal: 0,
    customerQuery: '',
    customerTier: '',
    customerGroupFilter: '',
    selectedCuid: '',
    detail: null, // { customer, prefs, routes, permissions, storeProfiles, orders, followups, activities, messages }
    detailLoading: false,
    routePreview: null,
    composerText: '',
    composerMode: 'whatsapp', // whatsapp | internal_note
    composerBusy: false,
    sendGuard: (() => { try { return localStorage.getItem('wa_v2_send_guard') !== '0'; } catch { return true; } })(),
    quotedMsg: null, // { id, externalMsgId, bodyText }
    rewriteOptions: [], // [{ text, preview }]
    rewriteBusy: false,
    translateBusy: false,
    translatingIds: new Set(),
    transcribingIds: new Set(),
    pool: { total: 0, items: [], priority: '', urgentOnly: false },
    followups: { items: [], status: 'open' },
    orders: { total: 0, items: [], integration: null, tracking17: null },
    notifications: [],
    unreadNotifs: 0,
    mobileView: 'list', // list | chat | profile
    eventSeq: 0,
    eventAbort: null,
    eventRunning: false,
    pollTimer: null,
    notifTimer: null,
    draftTimer: null,
    routeUnsub: null,
    wired: false,
  };

  function isManager() {
    return state.user?.role === 'admin' || state.user?.role === 'supervisor';
  }

  function stopTimers() {
    state.eventRunning = false;
    if (state.eventAbort) { try { state.eventAbort.abort(); } catch {} state.eventAbort = null; }
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
    if (state.notifTimer) { clearInterval(state.notifTimer); state.notifTimer = null; }
    if (state.draftTimer) { clearTimeout(state.draftTimer); state.draftTimer = null; }
  }

  function destroy() {
    state.active = false;
    stopTimers();
    if (state.routeUnsub) { state.routeUnsub(); state.routeUnsub = null; }
    const root = $('#v2-agent');
    if (root) root.hidden = true;
  }

  function sharedTagMap() {
    const map = new Map();
    for (const g of state.shared.tagGroups || []) {
      for (const t of g.tags || []) {
        map.set(t.id, { ...t, groupName: g.name });
      }
    }
    return map;
  }

  async function loadWorkspaceAndShared() {
    const [wsRes, shRes, aiRes] = await Promise.all([
      api('/api/v2/workspace'),
      api('/api/site/shared'),
      api('/api/ai/status'),
    ]);
    if (wsRes.status === 200) state.workspace = wsRes.body;
    if (shRes.status === 200 && shRes.body) {
      state.shared = {
        priceList: shRes.body.priceList || null,
        quickReplies: Array.isArray(shRes.body.quickReplies) ? shRes.body.quickReplies : [],
        tagGroups: Array.isArray(shRes.body.tagGroups) ? shRes.body.tagGroups : [],
        personas: Array.isArray(shRes.body.personas) ? shRes.body.personas : [],
        defaultPersona: typeof shRes.body.defaultPersona === 'string' ? shRes.body.defaultPersona : '',
        aiConfig: shRes.body.aiConfig || null,
      };
    }
    if (aiRes.status === 200) state.aiStatus = aiRes.body;
  }

  async function loadCustomers({ keepSelection = true } = {}) {
    const sp = new URLSearchParams({ limit: '150' });
    if (state.customerQuery.trim()) sp.set('q', state.customerQuery.trim());
    if (state.customerTier) sp.set('tier', state.customerTier);
    const res = await api('/api/v2/customers?' + sp.toString());
    if (res.status === 200) {
      state.customers = res.body.items || [];
      state.customersTotal = res.body.total || state.customers.length;
      if (!keepSelection && state.customers.length && !state.selectedCuid) {
        state.selectedCuid = state.customers[0].cuid;
      }
    }
  }

  async function loadCustomerDetail(cuid, { silent = false } = {}) {
    if (!cuid) { state.detail = null; state.routePreview = null; return; }
    if (!silent) { state.detailLoading = true; render(); }
    const [detRes, rpRes] = await Promise.all([
      api(`/api/v2/customers/${encodeURIComponent(cuid)}?msgLimit=200`),
      api(`/api/v2/customers/${encodeURIComponent(cuid)}/route-preview`, { method: 'POST', body: {} }),
    ]);
    state.detailLoading = false;
    if (detRes.status === 200) {
      const switched = state.detail?.customer?.cuid !== cuid;
      state.detail = detRes.body;
      if (switched) {
        state.composerText = detRes.body.prefs?.draftText || '';
        state.quotedMsg = null;
        state.rewriteOptions = [];
        if (detRes.body.prefs?.unreadCount > 0) {
          api(`/api/v2/customers/${encodeURIComponent(cuid)}/prefs`, {
            method: 'PUT',
            body: { unreadCount: 0, lastReadAt: new Date().toISOString() },
          }).catch(() => {});
          const row = state.customers.find(c => c.cuid === cuid);
          if (row?.prefs) row.prefs.unreadCount = 0;
        }
      }
    }
    if (rpRes.status === 200) state.routePreview = rpRes.body;
    render();
    if (!silent) scrollMessagesBottom();
  }

  async function pollActiveMessages() {
    if (!state.active || document.hidden || state.tab !== 'inbox' || !state.selectedCuid || !state.detail) return;
    const msgs = state.detail.messages || [];
    const lastSentAt = msgs.length ? msgs[msgs.length - 1].sentAt : '';
    const qs = lastSentAt ? `?after=${encodeURIComponent(lastSentAt)}&limit=50` : '?limit=200';
    const res = await api(`/api/v2/customers/${encodeURIComponent(state.selectedCuid)}/messages${qs}`);
    if (res.status === 200 && Array.isArray(res.body.messages) && res.body.messages.length) {
      const seen = new Set(msgs.map(m => m.id));
      let added = 0;
      for (const m of res.body.messages) {
        if (!seen.has(m.id)) {
          msgs.push(m);
          seen.add(m.id);
          added += 1;
        }
      }
      if (added > 0) {
        renderMessagesOnly();
        scrollMessagesBottom();
      }
    }
  }

  async function loadPool() {
    const sp = new URLSearchParams({ limit: '100' });
    if (state.pool.priority) sp.set('priority', state.pool.priority);
    if (state.pool.urgentOnly) sp.set('urgentOnly', '1');
    const res = await api('/api/v2/pool?' + sp.toString());
    if (res.status === 200) {
      state.pool.total = res.body.total || 0;
      state.pool.items = res.body.items || [];
    }
  }

  async function loadFollowups() {
    const sp = new URLSearchParams({ limit: '150' });
    if (state.followups.status) sp.set('status', state.followups.status);
    const res = await api('/api/v2/followups?' + sp.toString());
    if (res.status === 200) {
      state.followups.items = res.body.items || [];
    }
  }

  async function loadOrders() {
    const res = await api('/api/v2/orders?limit=100');
    if (res.status === 200) {
      state.orders = {
        total: res.body.total || 0,
        items: res.body.items || [],
        integration: res.body.integration || null,
        tracking17: res.body.tracking17 || null,
      };
    }
  }

  async function loadNotifications() {
    const res = await api('/api/v2/notifications?limit=60');
    if (res.status === 200) {
      state.notifications = res.body.items || [];
      state.unreadNotifs = state.notifications.filter(n => !n.readAt).length;
    }
  }

  async function loadDashboard() {
    const res = await api('/api/v2/dashboard');
    if (res.status === 200) state.dashboard = res.body;
  }

  // Real-time long-poll event loop (/api/v2/events) for sub-100ms message/ack/reaction delivery!
  async function startEventLoop() {
    if (state.eventRunning) return;
    state.eventRunning = true;
    while (state.active && state.eventRunning) {
      if (document.hidden) {
        await new Promise(r => setTimeout(r, 1200));
        continue;
      }
      const ac = new AbortController();
      state.eventAbort = ac;
      try {
        const res = await fetch(`/api/v2/events?after=${state.eventSeq}&wait=20`, { signal: ac.signal });
        if (res.status === 401) break;
        if (res.status === 200) {
          const data = await res.json().catch(() => ({}));
          if (typeof data.last === 'number' && data.last > state.eventSeq) state.eventSeq = data.last;
          const evts = Array.isArray(data.events) ? data.events : [];
          if (evts.length && state.active) {
            const touchesActive = state.selectedCuid && evts.some(e => e.cuid === state.selectedCuid);
            const hasMsg = evts.some(e => e.kind === 'message.in' || e.kind === 'message.out' || e.kind === 'hub.event');
            if (touchesActive && state.tab === 'inbox') {
              await loadCustomerDetail(state.selectedCuid, { silent: true });
              scrollMessagesBottom();
            }
            if (hasMsg && state.tab === 'inbox') {
              await loadCustomers();
              render();
            }
            if (state.tab === 'dashboard') {
              await loadDashboard();
              render();
            }
          }
        } else {
          await new Promise(r => setTimeout(r, 2500));
        }
      } catch {
        if (!state.active || !state.eventRunning) break;
        await new Promise(r => setTimeout(r, 2500));
      } finally {
        if (state.eventAbort === ac) state.eventAbort = null;
      }
    }
    state.eventRunning = false;
  }

  async function switchTab(tab, { cuid = '', pushRoute = true } = {}) {
    const next = ['dashboard', 'inbox', 'pool', 'followups', 'orders', 'prices', 'notifications'].includes(tab) ? tab : 'inbox';
    state.tab = next;
    if (cuid) {
      state.selectedCuid = cuid;
      state.mobileView = 'chat';
    }
    if (pushRoute && window.WA_ROUTER) {
      const path = next === 'inbox' && state.selectedCuid
        ? window.WA_ROUTER.build('v2.inbox', { cuid: state.selectedCuid })
        : window.WA_ROUTER.build('v2.tab', { tab: next });
      window.WA_ROUTER.push(path, { silent: true });
    }
    render();
    if (next === 'dashboard') {
      await loadDashboard();
      render();
    } else if (next === 'inbox') {
      await loadCustomers();
      if (state.selectedCuid) await loadCustomerDetail(state.selectedCuid);
      else render();
    } else if (next === 'pool') {
      await loadPool();
      render();
    } else if (next === 'followups') {
      await loadFollowups();
      render();
    } else if (next === 'orders') {
      await loadOrders();
      render();
    } else if (next === 'prices') {
      render();
    } else if (next === 'notifications') {
      await loadNotifications();
      render();
    }
  }

  function scrollMessagesBottom() {
    requestAnimationFrame(() => {
      const box = $('#messages');
      if (box) box.scrollTop = box.scrollHeight;
    });
  }

  function visibleCustomers() {
    const list = state.customers || [];
    const gf = state.customerGroupFilter;
    const filtered = gf ? list.filter(c => (c.prefs?.chatGroups || []).includes(gf)) : list;
    return [...filtered].sort((a, b) => {
      const pa = a.prefs?.pinned ? 1 : 0;
      const pb = b.prefs?.pinned ? 1 : 0;
      if (pa !== pb) return pb - pa;
      return String(b.lastActivityAt || '').localeCompare(String(a.lastActivityAt || ''));
    });
  }

  function renderMediaContent(m) {
    const md = m.media && typeof m.media === 'object' ? m.media : {};
    if (!md.hasMedia && !md.mime && !['image', 'audio', 'ptt', 'video', 'document', 'sticker'].includes(md.mediaType)) return '';
    const url = `/api/v2/media/${encodeURIComponent(m.id)}`;
    const mime = String(md.mime || '').toLowerCase();
    const mt = String(md.mediaType || '').toLowerCase();
    if (mt === 'image' || mt === 'sticker' || mime.startsWith('image/')) {
      return `<div class="v2-msg-media"><button type="button" class="v2-img-btn" data-wa-lightbox="${esc(url)}" data-wa-lightbox-alt="${esc(md.name || '图片')}"><img src="${esc(url)}" alt="${esc(md.name || '图片')}" loading="lazy"></button></div>`;
    }
    if (mt === 'audio' || mt === 'ptt' || mime.startsWith('audio/')) {
      const sttBusy = state.transcribingIds.has(m.id);
      const transcript = md.transcript || '';
      return `<div class="v2-msg-media">
        <audio controls preload="none" src="${esc(url)}"></audio>
        <div class="v2-stt-bar">
          <button type="button" class="v2-mini-btn" data-v2="transcribeMsg" data-id="${esc(m.id)}"${sttBusy ? ' disabled' : ''}>${sttBusy ? '转写中…' : (transcript ? '已转文字' : '语音转文字')}</button>
        </div>
        ${transcript ? `<div class="v2-msg-trans">${icon('MessageSquare')}<span>${esc(transcript)}</span></div>` : ''}
      </div>`;
    }
    if (mt === 'video' || mime.startsWith('video/')) {
      return `<div class="v2-msg-media"><video controls preload="metadata" src="${esc(url)}" style="max-width:280px;border-radius:8px"></video></div>`;
    }
    return `<div class="v2-msg-media"><a class="v2-file-link" href="${esc(url)}?download=1" download>${icon('Paperclip')}<span>${esc(md.name || '下载附件')}</span></a></div>`;
  }

  function messagesListHTML() {
    const msgs = state.detail?.messages || [];
    if (!msgs.length) {
      return '<div class="v2-empty">暂无消息记录。输入消息并发送，系统将按 V2 粘性路由与防封风控闸门发出。</div>';
    }
    return msgs.map(m => {
      const isNote = m.channel === 'internal_note';
      const isOut = m.direction === 'out';
      const cls = isNote ? 'is-note' : (isOut ? 'is-out' : 'is-in');
      const chBadge = m.channel === 'whatsapp'
        ? (m.slotId ? `WA · ${m.slotId}` : 'WA')
        : m.channel === 'internal_note'
          ? '内部备注'
          : m.channel === 'email' ? '1对1邮件' : 'CRO系统邮件';
      const canTranslate = !isNote && m.bodyText && !/^\[(?:图片|语音|视频|文件|贴纸)\]$/.test(m.bodyText);
      const translating = state.translatingIds.has(m.id);
      const mediaHtml = renderMediaContent(m);
      const quoteTag = m.media?.quotedMessageId ? `<div class="v2-quote-ref">${icon('Reply')}引用回复</div>` : '';
      const receiptHtml = isOut && m.channel === 'whatsapp'
        ? (() => {
            const st = String(m.status || 'sent').toLowerCase();
            if (st === 'read' || st === 'played') return '<span class="v2-ack is-read" title="客户已读">✓✓</span>';
            if (st === 'delivered') return '<span class="v2-ack" title="已送达手机">✓✓</span>';
            if (st === 'failed') return '<span class="v2-ack is-fail" title="发送失败">!</span>';
            return '<span class="v2-ack" title="已发至服务器">✓</span>';
          })()
        : '';
      const reactObj = m.media?.reactions && typeof m.media.reactions === 'object' ? m.media.reactions : null;
      const reactList = reactObj ? Object.values(reactObj).filter(Boolean) : [];
      const reactHtml = reactList.length ? `<div class="v2-react-row">${reactList.map(e => `<span class="v2-react-pill">${esc(e)}</span>`).join('')}</div>` : '';
      const editedTag = m.media?.edited ? ' <small class="v2-muted">(已编辑)</small>' : '';
      const hasWaId = m.channel === 'whatsapp' && Boolean(m.externalMsgId || m.media?.waMsgId);
      return `<div class="v2-msg-row ${cls}">
        <div class="v2-bubble message-bubble">
          <div class="v2-bubble-head">
            <span class="v2-ch-tag">${esc(chBadge)}</span>
            ${m.senderUserId ? `<span class="v2-sender">${esc(m.senderUserId)}</span>` : ''}
            <span class="v2-time">${esc(fmtTime(m.sentAt))} ${receiptHtml}</span>
          </div>
          ${quoteTag}
          ${mediaHtml}
          ${m.bodyText ? `<div class="v2-msg-text message-text">${esc(m.bodyText)}${editedTag}</div>` : ''}
          ${m.translatedText ? `<div class="v2-msg-trans">${icon('Languages')}<span>${esc(m.translatedText)}</span></div>` : ''}
          ${reactHtml}
          <div class="v2-bubble-ops">
            ${canTranslate ? `<button type="button" class="v2-mini-btn" data-v2="translateMsg" data-id="${esc(m.id)}"${translating ? ' disabled' : ''}>${translating ? '翻译中…' : (m.translatedText ? '重译' : '翻译')}</button>` : ''}
            ${hasWaId ? `<button type="button" class="v2-mini-btn" data-v2="quoteMsg" data-id="${esc(m.id)}">引用</button>` : ''}
            ${hasWaId ? `<button type="button" class="v2-mini-btn" data-v2="reactMsg" data-id="${esc(m.id)}">回应</button>` : ''}
          </div>
        </div>
      </div>`;
    }).join('');
  }

  function renderMessagesOnly() {
    const box = $('#messages');
    if (!box) return;
    box.innerHTML = messagesListHTML();
    paintIcons(box);
  }

  function routeBannerHTML() {
    const rp = state.routePreview;
    if (!rp) return '';
    if (rp.ok && !rp.isColdOutreach) {
      return `<div class="v2-route-strip is-warm">${icon('Lock')}<span>粘性直连槽位 <strong>${esc(rp.slot?.slotId)}</strong>（老客续聊 · 不扣首触配额）</span></div>`;
    }
    if (rp.ok && rp.isColdOutreach) {
      return `<div class="v2-route-strip is-cold">${icon('Zap')}<span>首触/重绑将分配槽位 <strong>${esc(rp.slot?.slotId)}</strong>（${esc(rp.slot?.lifecycleStage)} · 剩余配额：本时 ${rp.slot?.hourlyRemaining ?? '—'} / 今日 ${rp.slot?.dailyRemaining ?? '—'}）</span></div>`;
    }
    const reasonText = {
      'slot-offline': '锁定槽位当前离线（系统仅告警不自动释放公海，请等待恢复或由运维人工确认报废）',
      'slot-dead': '原槽位已人工确认报废，首条发送将自动走健康主力号重绑',
      'slot-paused': '锁定槽位已暂停',
      'no-available-slot-in-pool': '当前号池无可用健康槽位或首触配额已达上限',
    }[rp.reason] || `发送受限：${rp.reason || '无可用槽位'}`;
    return `<div class="v2-route-strip is-warn">${icon('AlertTriangle')}<span>${esc(reasonText)}</span></div>`;
  }

  function renderInboxHTML() {
    const list = visibleCustomers();
    const chatGroups = state.workspace?.chatGroups || [];
    const tagMap = sharedTagMap();
    const d = state.detail;
    const c = d?.customer;
    const prefs = d?.prefs || { chatGroups: [], privateTags: [], pinned: false };

    const listHTML = list.length ? list.map(item => {
      const sel = item.cuid === state.selectedCuid;
      const route = item.activeRoute;
      const isCollab = item.myRole === 'collaborator';
      const avatarUrl = `/api/v2/customers/${encodeURIComponent(item.cuid)}/avatar`;
      return `<button type="button" class="v2-conv-item${sel ? ' is-selected' : ''}" data-v2="selectCustomer" data-id="${esc(item.cuid)}">
        <div class="v2-avatar" data-initials="${esc(initials(item.name || item.primaryPhone))}">
          <img src="${esc(avatarUrl)}" alt="" loading="lazy" onerror="this.remove()">
          <span>${esc(initials(item.name || item.primaryPhone))}</span>
        </div>
        <div class="v2-conv-body">
          <div class="v2-conv-top">
            <strong class="v2-conv-name">${item.prefs?.pinned ? '📌 ' : ''}${esc(item.name || item.primaryPhone || item.primaryEmail || item.cuid)}</strong>
            <span class="v2-conv-time">${esc(fmtTime(item.lastActivityAt))}</span>
          </div>
          <div class="v2-conv-meta">
            ${item.tier ? `<span class="v2-pill is-tier">${esc(item.tier)}级</span>` : ''}
            ${item.customerStatus ? `<span class="v2-pill">${esc(item.customerStatus)}</span>` : ''}
            ${isCollab ? '<span class="v2-pill is-collab">协作</span>' : ''}
            ${route ? `<span class="v2-pill is-slot">${esc(route.slotId)}</span>` : '<span class="v2-pill is-warn">未绑号</span>'}
            ${item.prefs?.unreadCount > 0 ? `<span class="v2-unread">${item.prefs.unreadCount}</span>` : ''}
          </div>
          <div class="v2-conv-sub">${esc(item.primaryPhone || item.primaryEmail || item.cuid)}</div>
        </div>
      </button>`;
    }).join('') : '<div class="v2-empty">暂无匹配客户</div>';

    const chatHTML = !c ? `<div class="v2-chat-empty">${state.detailLoading ? '正在加载客户详情…' : '请在左侧选择一位客户开始 V2 统一会话'}</div>` : `
      <div class="v2-chat-head">
        <div class="v2-chat-head-left">
          <button type="button" class="v2-mob-only v2-icon-btn" data-v2="mobileList">${icon('ArrowLeft')}</button>
          <div>
            <div class="v2-chat-title">
              <strong>${esc(c.name || c.primaryPhone || c.cuid)}</strong>
              ${c.tier ? `<span class="v2-pill is-tier">${esc(c.tier)}级</span>` : ''}
              <span class="v2-cuid-chip" title="全局不可变客户主键">${esc(c.cuid)}</span>
            </div>
            <div class="v2-chat-sub">
              <span>${esc(c.primaryPhone || '无手机号')}</span>
              ${c.primaryEmail ? ` · <span>${esc(c.primaryEmail)}</span>` : ''}
              · <span>归属：<strong>${esc(c.ownerUserId || '公海待认领')}</strong></span>
            </div>
          </div>
        </div>
        <div class="v2-chat-head-ops">
          <button type="button" class="v2-btn slim" data-v2="togglePin">${prefs.pinned ? '取消置顶' : '置顶'}</button>
          <button type="button" class="v2-btn slim" data-v2="refreshDetail">${icon('RefreshCw')}刷新</button>
          <button type="button" class="v2-mob-only v2-btn slim" data-v2="mobileProfile">客户画像</button>
        </div>
      </div>
      ${routeBannerHTML()}
      <div class="v2-messages" id="messages">${messagesListHTML()}</div>
      <div class="v2-composer">
        <div class="v2-composer-bar">
          <div class="v2-mode-tabs">
            <button type="button" class="v2-tab-chip${state.composerMode === 'whatsapp' ? ' is-on' : ''}" data-v2="setMode" data-id="whatsapp">WhatsApp 发送</button>
            <button type="button" class="v2-tab-chip${state.composerMode === 'internal_note' ? ' is-on' : ''}" data-v2="setMode" data-id="internal_note">内部协作备注</button>
          </div>
          <div class="v2-ai-tools">
            ${state.composerMode === 'whatsapp' ? `
              <button type="button" class="v2-mini-btn" data-v2="pickFile">${icon('Paperclip')}图片/文件</button>
              <button type="button" class="v2-mini-btn" data-v2="openQuickReplies">${icon('Zap')}快捷回复</button>
              <button type="button" class="v2-mini-btn" data-v2="translateDraft"${state.translateBusy ? ' disabled' : ''}>${icon('Languages')}${state.translateBusy ? '翻译中…' : '译为外语'}</button>
              <button type="button" class="v2-mini-btn is-ai" data-v2="openRewrite"${state.rewriteBusy ? ' disabled' : ''}>${icon('Sparkles')}${state.rewriteBusy ? '改写中…' : 'AI 改写'}</button>
              <button type="button" class="v2-mini-btn${state.sendGuard ? ' is-guard-on' : ''}" data-v2="toggleSendGuard" title="开启后输入中文按 Enter 先译为客户语言，再按 Enter 发送">${state.sendGuard ? '🛡️ 发送保护:开' : '发送保护:关'}</button>
            ` : ''}
          </div>
        </div>
        ${state.quotedMsg ? `<div class="v2-quote-banner"><span>${icon('Reply')}引用：${esc((state.quotedMsg.bodyText || '').slice(0, 80))}</span><button type="button" class="v2-mini-btn" data-v2="clearQuote">取消</button></div>` : ''}
        ${state.rewriteOptions.length ? `<div class="v2-rewrite-list">${state.rewriteOptions.map((opt, idx) => `
          <button type="button" class="v2-rewrite-opt" data-v2="useRewrite" data-id="${idx}">
            <div class="v2-rw-en">${esc(opt.text)}</div>
            ${opt.preview ? `<div class="v2-rw-zh">${esc(opt.preview)}</div>` : ''}
          </button>`).join('')}<button type="button" class="v2-mini-btn" data-v2="clearRewrite">收起候选</button></div>` : ''}
        <div class="v2-composer-input-wrap">
          <textarea id="v2-composer-input" rows="3" placeholder="${state.composerMode === 'whatsapp' ? (state.sendGuard ? '输入消息（Enter 译文/发送，Shift+Enter 换行）…' : '输入消息（Enter 发送，Shift+Enter 换行）…') : '记录团队内部协作备注（不会发给客户）…'}">${esc(state.composerText)}</textarea>
          <input type="file" id="v2-file-input" hidden>
          <button type="button" class="fid-btn blue v2-send-btn" data-v2="sendMessage"${state.composerBusy ? ' disabled' : ''}>${state.composerBusy ? '发送中…' : (state.composerMode === 'whatsapp' ? '发送' : '记备注')}</button>
        </div>
      </div>`;

    const allSharedTags = [...tagMap.values()];
    const activeTeamTags = new Set(c?.teamTags || []);
    const activeGroups = new Set(prefs.chatGroups || []);
    const storeProfiles = d?.storeProfiles || [];
    const orders = d?.orders || [];
    const followups = d?.followups || [];
    const activities = d?.activities || [];
    const perms = d?.permissions || [];

    const profileHTML = !c ? '' : `
      <div class="v2-profile-head">
        <strong>客户双层档案</strong>
        <button type="button" class="v2-mob-only v2-mini-btn" data-v2="mobileChat">返回会话</button>
      </div>
      <div class="v2-profile-scroll">
        <section class="v2-card">
          <div class="v2-card-title"><span>Layer 1 · 全局真源</span><small>归属转移永不封存</small></div>
          <label class="v2-field">客户姓名<input id="v2-f-name" value="${esc(c.name || '')}"></label>
          <div class="v2-grid-2">
            <label class="v2-field">客户等级
              <select id="v2-f-tier">${TIER_LIST.map(t => `<option value="${esc(t)}"${c.tier === t ? ' selected' : ''}>${t ? t + ' 级' : '未评级'}</option>`).join('')}</select>
            </label>
            <label class="v2-field">客户状态
              <input id="v2-f-status" list="v2-status-list" value="${esc(c.customerStatus || '')}" placeholder="如：跟进中">
              <datalist id="v2-status-list">${STATUS_PRESETS.map(s => `<option value="${esc(s)}">`).join('')}</datalist>
            </label>
          </div>
          <div class="v2-grid-2">
            <label class="v2-field">客户语言<input id="v2-f-lang" value="${esc(c.language || '')}" placeholder="如：English / Spanish"></label>
            <label class="v2-field">客户邮箱<input id="v2-f-email" value="${esc(c.primaryEmail || '')}" placeholder="name@example.com"></label>
          </div>
          <label class="v2-field">全局备注<textarea id="v2-f-notes" rows="2">${esc(c.notes || '')}</textarea></label>
          <div class="v2-field"><span>团队公共标签</span>
            <div class="v2-tag-pool">${allSharedTags.length ? allSharedTags.map(t => `<button type="button" class="v2-tag-chip${activeTeamTags.has(t.id) ? ' is-on' : ''}" data-v2="toggleTeamTag" data-id="${esc(t.id)}">${esc(t.name)}</button>`).join('') : '<span class="v2-muted">暂无主站公共标签</span>'}</div>
          </div>
          <button type="button" class="fid-btn blue slim" data-v2="saveGlobalProfile">保存全局真源</button>
        </section>

        <section class="v2-card">
          <div class="v2-card-title"><span>归属权与协作权限 (ACL)</span></div>
          <div class="v2-acl-list">
            ${perms.map(p => `<div class="v2-acl-row"><strong>${esc(p.userId)}</strong><span class="v2-pill">${esc(p.roleType === 'owner' ? '归属人' : p.roleType === 'collaborator' ? '协作者' : '只读')}</span></div>`).join('') || '<span class="v2-muted">公海待认领</span>'}
          </div>
          <div class="v2-row-ops">
            <button type="button" class="v2-btn slim" data-v2="addCollaborator">+ 协作者</button>
            <button type="button" class="v2-btn slim" data-v2="transferCustomer">转交客户</button>
          </div>
        </section>

        <section class="v2-card">
          <div class="v2-card-title"><span>Layer 2 · 我的个人视图</span><small>仅自己可见，过户静默隔离</small></div>
          <div class="v2-field"><span>我的会话分组</span>
            <div class="v2-tag-pool">
              ${chatGroups.map(g => `<button type="button" class="v2-tag-chip${activeGroups.has(g.id) ? ' is-on' : ''}" data-v2="toggleChatGroup" data-id="${esc(g.id)}">${esc(g.name || g.id)}</button>`).join('')}
              <button type="button" class="v2-mini-btn" data-v2="createChatGroup">+ 新建分组</button>
            </div>
          </div>
          <label class="v2-field">我的私人标签（逗号分隔）<input id="v2-f-ptags" value="${esc((prefs.privateTags || []).join(', '))}" placeholder="如：晚间联系, 重点跟催"></label>
          <button type="button" class="v2-btn slim" data-v2="savePrivatePrefs">保存个人视图</button>
        </section>

        <section class="v2-card">
          <div class="v2-card-title"><span>跟进安排 (${followups.length})</span><button type="button" class="v2-mini-btn" data-v2="addFollowup">+ 安排跟进</button></div>
          ${followups.length ? followups.slice(0, 6).map(f => `<div class="v2-fu-item">
            <div><span class="v2-pill ${f.status === 'done' ? 'is-ok' : 'is-warn'}">${esc(f.status === 'done' ? '已完成' : f.status === 'cancelled' ? '已取消' : '待办')}</span> <strong>${esc(f.note || '跟进提醒')}</strong></div>
            <div class="v2-fu-meta"><span>${esc(f.dueAt ? fmtTime(f.dueAt) : '未设时间')}</span>${f.status === 'open' ? `<button type="button" class="v2-mini-btn" data-v2="doneFollowup" data-id="${esc(f.id)}">完成</button>` : ''}</div>
          </div>`).join('') : '<div class="v2-muted">暂无跟进任务</div>'}
        </section>

        <section class="v2-card">
          <div class="v2-card-title"><span>独立站 12 项指纹 & 订单</span><span class="v2-pill ${storeProfiles.length || orders.length ? 'is-ok' : 'is-warn'}">${storeProfiles.length || orders.length ? '已接入' : '占位就绪'}</span></div>
          ${storeProfiles.length ? storeProfiles.map(sp => `<div class="v2-sp-item"><strong>${esc(sp.storeDomain)}</strong> · 投手：${esc(sp.mediaBuyer || '—')}<br><small>加购 ${sp.cartItems?.length || 0} · 浏览 ${sp.viewedProducts?.length || 0} · 已购 ${sp.purchasedProducts?.length || 0}</small></div>`).join('') : '<div class="v2-muted">Step 4 接通 POST /api/hub/events 后，独立站投放来源、加购、浏览、已购与 17TRACK 订单将自动点亮于此。</div>'}
          ${orders.length ? orders.slice(0, 5).map(o => `<div class="v2-sp-item"><strong>#${esc(o.orderNumber || o.id)}</strong> · ${esc(o.orderStatus)} / ${esc(o.fulfillmentStatus)} · ${esc(o.amount ? `${o.amount} ${o.currency}` : '')}</div>`).join('') : ''}
        </section>

        <section class="v2-card">
          <div class="v2-card-title"><span>互动轨迹 (${activities.length})</span></div>
          ${activities.length ? activities.slice(0, 12).map(a => `<div class="v2-act-item"><span>${esc(a.text)}</span><small>${esc(a.actor || '')} · ${esc(fmtTime(a.createdAt))}</small></div>`).join('') : '<div class="v2-muted">暂无互动记录</div>'}
        </section>
      </div>`;

    return `<div class="v2-inbox-grid mob-${esc(state.mobileView)}">
      <section class="v2-col-list">
        <div class="v2-list-tools">
          <div class="v2-search-row">
            <input type="search" id="v2-search-input" placeholder="搜姓名 / 手机号 / 邮箱 / cuid…" value="${esc(state.customerQuery)}">
            <button type="button" class="v2-btn slim" data-v2="newCustomer" title="新建客户">${icon('Plus')}</button>
          </div>
          <div class="v2-filter-row">
            ${['', 'S', 'A', 'B', 'C', 'D'].map(t => `<button type="button" class="v2-chip${state.customerTier === t ? ' is-on' : ''}" data-v2="filterTier" data-id="${esc(t)}">${t ? t + '级' : '全部'}</button>`).join('')}
          </div>
          ${chatGroups.length ? `<div class="v2-filter-row">
            <button type="button" class="v2-chip${!state.customerGroupFilter ? ' is-on' : ''}" data-v2="filterGroup" data-id="">全部组</button>
            ${chatGroups.map(g => `<button type="button" class="v2-chip${state.customerGroupFilter === g.id ? ' is-on' : ''}" data-v2="filterGroup" data-id="${esc(g.id)}">${esc(g.name || g.id)}</button>`).join('')}
          </div>` : ''}
        </div>
        <div class="v2-list-scroll">${listHTML}</div>
      </section>
      <section class="v2-col-chat">${chatHTML}</section>
      <aside class="v2-col-profile">${profileHTML}</aside>
    </div>`;
  }

  function renderPoolHTML() {
    const items = state.pool.items || [];
    const rows = items.length ? items.map(c => `<tr>
      <td><strong>${esc(c.name || '未命名客户')}</strong><br><small class="v2-muted">${esc(c.primaryPhone || c.primaryEmail || c.cuid)}</small></td>
      <td>${c.tier ? `<span class="v2-pill is-tier">${esc(c.tier)}级</span>` : '未评级'}</td>
      <td>${c.rescuePriority ? `<span class="v2-pill ${c.rescuePriority === 'P0' ? 'is-danger' : 'is-warn'}">${esc(c.rescuePriority)}</span>` : esc(c.poolStatus)}${c.hasUrgentPoolActivity ? ` <span class="v2-pill is-danger">🔥 ${esc(c.urgentActivityNote || '空窗期新动态')}</span>` : ''}</td>
      <td>${esc(c.previousOwnerUserId || '—')}</td>
      <td>${esc(fmtTime(c.lastActivityAt))}</td>
      <td>${isManager()
        ? `<button type="button" class="fid-btn blue slim" data-v2="assignPool" data-id="${esc(c.cuid)}">分配客服</button>`
        : `<button type="button" class="fid-btn blue slim" data-v2="claimPool" data-id="${esc(c.cuid)}">认领客户</button>`}</td>
    </tr>`).join('') : '<tr><td colspan="6" class="v2-empty">当前公海 / 换号抢救池为空（老号人工确认报废释放或独立站新客进入后将显示于此）</td></tr>';

    return `<div class="v2-page-pad">
      <div class="v2-page-head">
        <div><h2>公海与换号抢救池（${state.pool.total}）</h2><p>系统绝不因掉线自动踢客户进公海；仅人工确认报废释放或独立站新客进池，空窗期新消息自动 🔥 置顶。</p></div>
        <div class="v2-row-ops">
          ${['', 'P0', 'P1', 'P2'].map(p => `<button type="button" class="v2-chip${state.pool.priority === p ? ' is-on' : ''}" data-v2="poolPriority" data-id="${esc(p)}">${p || '全部优先级'}</button>`).join('')}
          <button type="button" class="v2-chip${state.pool.urgentOnly ? ' is-on' : ''}" data-v2="poolUrgent">🔥 仅紧急动态</button>
          <button type="button" class="v2-btn slim" data-v2="reloadTab">${icon('RefreshCw')}刷新</button>
        </div>
      </div>
      <div class="v2-table-card"><table class="fid-table"><thead><tr><th>客户 / 联系方式</th><th>全局等级</th><th>抢救分级 / 空窗动态</th><th>原归属客服</th><th>最近活跃</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>
    </div>`;
  }

  function renderFollowupsHTML() {
    const items = state.followups.items || [];
    const rows = items.length ? items.map(f => `<tr>
      <td><button type="button" class="v2-link-btn" data-v2="jumpCustomer" data-id="${esc(f.cuid)}"><strong>${esc(f.customer?.name || f.customer?.primaryPhone || f.cuid)}</strong></button>${f.customer?.tier ? ` <span class="v2-pill is-tier">${esc(f.customer.tier)}级</span>` : ''}</td>
      <td>${esc(f.note || '跟进任务')}</td>
      <td>${esc(f.dueAt ? fmtTime(f.dueAt) : '未设置')}</td>
      <td><span class="v2-pill ${f.status === 'done' ? 'is-ok' : f.status === 'cancelled' ? '' : 'is-warn'}">${esc(f.status === 'done' ? '已完成' : f.status === 'cancelled' ? '已取消' : '待办')}</span></td>
      <td>${esc(f.ownerUserId || '—')}</td>
      <td>${f.status === 'open'
        ? `<button type="button" class="fid-btn blue slim" data-v2="doneFollowup" data-id="${esc(f.id)}">标记完成</button>`
        : `<button type="button" class="v2-btn slim" data-v2="reopenFollowup" data-id="${esc(f.id)}">重新打开</button>`}</td>
    </tr>`).join('') : '<tr><td colspan="6" class="v2-empty">暂无跟进任务</td></tr>';

    return `<div class="v2-page-pad">
      <div class="v2-page-head">
        <div><h2>统一跟进闭环</h2><p>跨通道客户跟进待办，点击客户名直达统一会话。</p></div>
        <div class="v2-row-ops">
          ${[['open', '待跟进'], ['done', '已完成'], ['', '全部']].map(([st, lbl]) => `<button type="button" class="v2-chip${state.followups.status === st ? ' is-on' : ''}" data-v2="fuStatus" data-id="${esc(st)}">${esc(lbl)}</button>`).join('')}
          <button type="button" class="v2-btn slim" data-v2="reloadTab">${icon('RefreshCw')}刷新</button>
        </div>
      </div>
      <div class="v2-table-card"><table class="fid-table"><thead><tr><th>客户</th><th>跟进内容</th><th>计划时间</th><th>状态</th><th>负责人</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>
    </div>`;
  }

  function renderOrdersHTML() {
    const items = state.orders.items || [];
    const rows = items.length ? items.map(o => `<tr>
      <td><strong>${esc(o.orderNumber || o.id)}</strong><br><small class="v2-muted">${esc(o.storeDomain || '—')}</small></td>
      <td><button type="button" class="v2-link-btn" data-v2="jumpCustomer" data-id="${esc(o.cuid)}">${esc(o.customer?.name || o.cuid)}</button> <span class="v2-pill">${esc(o.customer?.waStatus || 'unknown')}</span></td>
      <td>${esc(o.orderStatus)} / <strong>${esc(o.fulfillmentStatus)}</strong></td>
      <td>${esc(o.amount ? `${o.amount} ${o.currency}` : '—')}</td>
      <td>${esc(o.mediaBuyer || '—')}</td>
    </tr>`).join('') : '<tr><td colspan="5" class="v2-empty">全局订单中心已就绪（占位态）：Step 4 独立站 Webhook 与 17TRACK 接入后，全站成交单、弃单及异常物流件将实时展示于此。</td></tr>';

    return `<div class="v2-page-pad">
      <div class="v2-page-head">
        <div><h2>全局订单流转中心（${state.orders.total}）</h2><p>支持有 WA 与无 WA 客户的全站订单与 17TRACK 物流异常置顶。</p></div>
        <button type="button" class="v2-btn slim" data-v2="reloadTab">${icon('RefreshCw')}刷新</button>
      </div>
      <div class="v2-table-card"><table class="fid-table"><thead><tr><th>订单号 / 站点</th><th>客户 / WA 状态</th><th>订单 / 物流状态</th><th>金额</th><th>投手</th></tr></thead><tbody>${rows}</tbody></table></div>
    </div>`;
  }

  function renderNotificationsHTML() {
    const items = state.notifications || [];
    const rows = items.length ? items.map(n => `<div class="v2-ntf-card${n.readAt ? '' : ' is-unread'}">
      <div class="v2-ntf-head"><strong>${esc(n.title)}</strong><small>${esc(fmtTime(n.createdAt))}</small></div>
      <p>${esc(n.body)}</p>
      <div class="v2-row-ops">
        ${n.cuid ? `<button type="button" class="v2-btn slim" data-v2="jumpCustomer" data-id="${esc(n.cuid)}">查看客户</button>` : ''}
        ${!n.readAt ? `<button type="button" class="v2-mini-btn" data-v2="readNotif" data-id="${esc(n.id)}">标为已读</button>` : '<span class="v2-muted">已读</span>'}
      </div>
    </div>`).join('') : '<div class="v2-empty">暂无通知</div>';

    return `<div class="v2-page-pad">
      <div class="v2-page-head">
        <div><h2>通知中心</h2><p>跨站撞单协作提醒、公海空窗期紧急动态、号池掉线告警。</p></div>
        <button type="button" class="v2-btn slim" data-v2="reloadTab">${icon('RefreshCw')}刷新</button>
      </div>
      <div class="v2-ntf-list">${rows}</div>
    </div>`;
  }

  function renderDashboardHTML() {
    const d = state.dashboard?.summary;
    const slots = state.dashboard?.slots || [];
    const br = state.dashboard?.bridge || {};
    if (!d) return '<div class="v2-page-pad"><div class="v2-empty">正在加载工作台大盘…</div></div>';
    const kpis = [
      ['我负责/协作的客户', d.myCustomers, `S/A 重点客户 ${d.keyAccounts} · 近24h活跃 ${d.active24h}`, 'inbox'],
      ['未读消息', d.unreadMessages, `今日全站消息 ${d.messagesToday}`, 'inbox'],
      ['待办跟进', d.openFollowups, `今日到期 ${d.todayFollowups} · 已逾期 ${d.overdueFollowups}`, 'followups'],
      ['公海 / 抢救池', d.poolTotal, d.urgentPool ? `🔥 ${d.urgentPool} 位客户有空窗期紧急动态` : '空窗期黑匣子 0 丢消息护航中', 'pool'],
    ].map(([label, val, sub, target]) => `<button type="button" class="v2-kpi-card" data-v2="nav" data-id="${target}">
      <span class="v2-kpi-label">${esc(label)}</span>
      <strong class="v2-kpi-val">${esc(val)}</strong>
      <small class="v2-muted">${esc(sub)}</small>
    </button>`).join('');

    const slotRows = slots.map(s => `<tr>
      <td><strong>${esc(s.displayName || s.slotId)}</strong> <small class="v2-muted">(${esc(s.slotId)})</small></td>
      <td><span class="v2-pill ${s.lifecycleStage === 'active' ? 'is-ok' : 'is-warn'}">${esc(s.lifecycleStage)}</span></td>
      <td><span class="v2-pill ${s.connectionState === 'online' ? 'is-ok' : 'is-danger'}">${esc(s.connectionState)}</span></td>
      <td>${esc(s.phoneE164 || '未绑定')}</td>
      <td>本时 ${s.coldHourUsed}/${s.hourlyColdLimit} · 今日 ${s.coldDayUsed}/${s.dailyColdLimit}</td>
      <td>${s.activeCustomerCount || 0}</td>
    </tr>`).join('');

    return `<div class="v2-page-pad">
      <div class="v2-page-head">
        <div><h2>V2 统一工作台首页</h2><p>实时事件推送已就绪（直连 Webhook ${br.totalDirectWebhooks || 0} · 影子兜底镜像 ${br.totalMessagesMirrored || 0} · 探活在线槽位 ${d.slots?.online || 0}/${d.slots?.total || 0}）</p></div>
        <button type="button" class="v2-btn slim" data-v2="reloadTab">${icon('RefreshCw')}刷新</button>
      </div>
      <div class="v2-kpi-grid">${kpis}</div>
      <div class="v2-table-card">
        <div class="v2-card-title" style="padding:12px 14px 4px"><span>WhatsApp 号池实时状态（无主共享，防封限流护航）</span></div>
        <table class="fid-table"><thead><tr><th>槽位</th><th>阶段</th><th>实时连接</th><th>绑定号码</th><th>陌生首触配额</th><th>粘性绑定客户</th></tr></thead><tbody>${slotRows || '<tr><td colspan="6" class="v2-empty">暂无槽位</td></tr>'}</tbody></table>
      </div>
    </div>`;
  }

  function renderPricesHTML() {
    const pl = state.shared.priceList;
    if (!pl || !Array.isArray(pl.rows) || !pl.rows.length) {
      return '<div class="v2-page-pad"><div class="v2-empty">主站暂未上传团队公共价格表（主管可在主站「团队公共资产」上传 Excel/CSV 后实时同步至此）。</div></div>';
    }
    const q = (state.priceQuery || '').trim().toLowerCase();
    const cols = pl.columns || { code: '编号', name: '品名', spec: '规格', prices: [] };
    const filtered = q
      ? pl.rows.filter(r => `${r.code || ''} ${r.name || ''} ${r.spec || ''}`.toLowerCase().includes(q))
      : pl.rows;
    const rows = filtered.slice(0, 200).map(r => `<tr>
      <td>${esc(r.code || '')}</td>
      <td><strong>${esc(r.name || '')}</strong></td>
      <td>${esc(r.spec || '')}</td>
      ${(cols.prices || []).map((_, i) => `<td>${esc(r.prices?.[i] ?? '')}</td>`).join('')}
    </tr>`).join('');
    return `<div class="v2-page-pad">
      <div class="v2-page-head">
        <div><h2>团队公共价格表（${filtered.length}/${pl.rows.length}）</h2><p>币种：${esc(pl.currency || '默认')} · 文件：${esc(pl.file || '共享价格表')}</p></div>
        <input type="search" id="v2-price-search" class="v2-price-search" placeholder="搜品名 / 编号 / 规格…" value="${esc(state.priceQuery)}">
      </div>
      <div class="v2-table-card"><table class="fid-table"><thead><tr><th>${esc(cols.code || '编号')}</th><th>${esc(cols.name || '品名')}</th><th>${esc(cols.spec || '规格')}</th>${(cols.prices || []).map(p => `<th>${esc(p)}</th>`).join('')}</tr></thead><tbody>${rows || '<tr><td colspan="4" class="v2-empty">无匹配报价</td></tr>'}</tbody></table></div>
    </div>`;
  }

  function render() {
    const root = $('#v2-agent');
    if (!root || !state.active) return;
    const repName = state.workspace?.repName || '';
    const bridge = state.workspace?.bridge || {};
    const navBtn = (id, label, ico, badge = '') => `<button type="button" class="v2-nav-btn${state.tab === id ? ' is-on' : ''}" data-v2="nav" data-id="${esc(id)}">${icon(ico)}<span>${esc(label)}</span>${badge ? `<em class="v2-nav-badge">${esc(badge)}</em>` : ''}</button>`;

    let bodyHTML = '';
    if (state.tab === 'dashboard') bodyHTML = renderDashboardHTML();
    else if (state.tab === 'inbox') bodyHTML = renderInboxHTML();
    else if (state.tab === 'pool') bodyHTML = renderPoolHTML();
    else if (state.tab === 'followups') bodyHTML = renderFollowupsHTML();
    else if (state.tab === 'orders') bodyHTML = renderOrdersHTML();
    else if (state.tab === 'prices') bodyHTML = renderPricesHTML();
    else bodyHTML = renderNotificationsHTML();

    root.innerHTML = `<div class="v2-shell">
      <header class="v2-topbar">
        <div class="v2-topbar-left">
          <span class="v2-brand-pill">WA Desk <strong>V2 统一工作台</strong></span>
          <button type="button" class="fid-edition fid-rep-btn" data-v2="editRepName" title="设置对外英文名（AI 改写自动替换人设默认英文名）"><b>英文名</b><span><strong class="${repName ? '' : 'is-empty'}">${esc(repName || '点击设置')}</strong></span></button>
          <span class="v2-bridge-pill" title="实时直连 Webhook + 影子兜底状态">${bridge.totalDirectWebhooks > 0 ? '⚡ 实时直连' : (bridge.running ? '🟢 影子在线' : '⚪ 待命')} · 客户 ${state.customersTotal}</span>
        </div>
        <div class="v2-topbar-right">
          <span class="v2-user-tag">${esc(state.user?.name || state.user?.username)} (${esc(state.user?.role)})</span>
          <button type="button" class="v2-btn slim" data-v2="fallbackV1">${icon('ArrowLeft')}${isManager() ? '返回主站控制台' : '10 秒切回 V1'}</button>
          <button type="button" class="v2-btn slim" data-v2="signOut">${icon('LogOut')}退出</button>
        </div>
      </header>
      <div class="v2-main">
        <nav class="v2-sidenav" aria-label="V2 主导航">
          ${navBtn('dashboard', '工作台首页', 'LayoutDashboard')}
          ${navBtn('inbox', '统一会话', 'MessageSquare', state.customersTotal ? String(state.customersTotal) : '')}
          ${navBtn('pool', '公海抢救池', 'UsersRound', state.pool.total ? String(state.pool.total) : '')}
          ${navBtn('followups', '跟进闭环', 'CalendarCheck2')}
          ${navBtn('orders', '全局订单', 'BarChart3')}
          ${navBtn('prices', '公共价格表', 'Tags')}
          ${navBtn('notifications', '通知中心', 'Bell', state.unreadNotifs ? String(state.unreadNotifs) : '')}
        </nav>
        <div class="v2-content">${bodyHTML}</div>
      </div>
    </div>`;
    paintIcons(root);
  }

  // ---- Interactive Actions ----
  async function handleSend() {
    const cuid = state.selectedCuid;
    const text = (state.composerText || '').trim();
    if (!cuid || !text || state.composerBusy) return;
    state.composerBusy = true;
    render();
    try {
      if (state.composerMode === 'internal_note') {
        const res = await api(`/api/v2/customers/${encodeURIComponent(cuid)}/notes`, { method: 'POST', body: { text } });
        if (res.status === 201) {
          state.composerText = '';
          toast('已记录内部协作备注');
          await loadCustomerDetail(cuid, { silent: true });
          scrollMessagesBottom();
        } else {
          toast('备注保存失败：' + (res.body?.error || res.status));
        }
      } else {
        const res = await api(`/api/v2/customers/${encodeURIComponent(cuid)}/messages`, {
          method: 'POST',
          body: {
            text,
            quotedMessageId: state.quotedMsg?.externalMsgId || '',
            requestId: nextReqId(),
          },
        });
        if (res.status === 201) {
          state.composerText = '';
          state.quotedMsg = null;
          state.rewriteOptions = [];
          api(`/api/v2/customers/${encodeURIComponent(cuid)}/prefs`, { method: 'PUT', body: { draftText: '' } }).catch(() => {});
          toast(res.body.isColdOutreach ? `已通过槽位 ${res.body.slotId} 首触发送并锁死粘性路由` : `已通过粘性槽位 ${res.body.slotId} 发送`);
          await loadCustomerDetail(cuid, { silent: true });
          scrollMessagesBottom();
        } else if (res.status === 429) {
          toast('防封风控拦截：当前号池首触配额已达上限，请稍后再试。');
        } else if (res.status === 409) {
          toast('通道暂不可用：' + (res.body?.reason || res.body?.error || '槽位离线'));
        } else {
          toast('发送失败：' + (res.body?.error || res.status));
        }
      }
    } finally {
      state.composerBusy = false;
      render();
    }
  }

  async function handleFileUpload(file) {
    const cuid = state.selectedCuid;
    if (!cuid || !file) return;
    if (file.size > 16 * 1024 * 1024) return toast('文件超过 16MB 限制');
    state.composerBusy = true;
    render();
    try {
      const details = JSON.stringify({
        requestId: nextReqId(),
        name: file.name || 'file',
        type: file.type || 'application/octet-stream',
        caption: (state.composerText || '').trim(),
      });
      const blob = new Blob([details, '\n', file]);
      const res = await api(`/api/v2/customers/${encodeURIComponent(cuid)}/messages/file`, {
        method: 'POST',
        rawBody: blob,
        contentType: 'application/octet-stream',
        timeout: 45000,
      });
      if (res.status === 201) {
        state.composerText = '';
        toast(`附件已通过槽位 ${res.body.slotId} 发送`);
        await loadCustomerDetail(cuid, { silent: true });
        scrollMessagesBottom();
      } else {
        toast('附件发送失败：' + (res.body?.reason || res.body?.error || res.status));
      }
    } finally {
      state.composerBusy = false;
      render();
    }
  }

  async function handleTranslateMsg(msgId) {
    const m = (state.detail?.messages || []).find(x => x.id === msgId);
    if (!m || !m.bodyText) return;
    state.translatingIds.add(msgId);
    renderMessagesOnly();
    try {
      const targetLang = state.shared.aiConfig?.receiveLanguage || '简体中文';
      const res = await api('/api/ai/translate', { method: 'POST', body: { text: m.bodyText, to: targetLang } });
      if (res.status === 200 && res.body?.text) {
        m.translatedText = res.body.text;
        await api(`/api/v2/messages/${encodeURIComponent(msgId)}/translation`, {
          method: 'PATCH',
          body: { translatedText: res.body.text },
        });
      } else {
        toast('翻译失败：' + (res.body?.error || 'AI 服务未配置'));
      }
    } finally {
      state.translatingIds.delete(msgId);
      renderMessagesOnly();
    }
  }

  async function handleTranslateDraft() {
    const text = (state.composerText || '').trim();
    if (!text) return toast('请先输入要翻译的回复内容');
    state.translateBusy = true;
    render();
    try {
      const toLang = state.detail?.customer?.language || 'English';
      const res = await api('/api/ai/translate', { method: 'POST', body: { text, to: toLang } });
      if (res.status === 200 && res.body?.text) {
        state.composerText = res.body.text;
        toast(`已译为 ${toLang}`);
      } else {
        toast('翻译失败：' + (res.body?.error || 'AI 服务未配置'));
      }
    } finally {
      state.translateBusy = false;
      render();
    }
  }

  async function handleRewrite() {
    const text = (state.composerText || '').trim();
    if (!text) return toast('请先输入草稿要点，再使用 AI 改写');
    const instruction = prompt(`请输入改写要求（留空则按「${REWRITE_PRESETS[0][0]}」生成 3 条候选）：`, REWRITE_PRESETS[0][1]);
    if (instruction === null) return;
    state.rewriteBusy = true;
    render();
    try {
      const personas = state.shared.personas || [];
      const defP = personas.find(p => p.id === state.shared.defaultPersona) || personas[0];
      const personaPrompt = applyRepName(defP?.prompt || '', state.workspace?.repName || '');
      const toLang = state.detail?.customer?.language || 'English';
      const ctx = (state.detail?.messages || []).slice(-10).map(m => ({
        side: m.direction === 'out' ? 'out' : 'in',
        text: m.bodyText || '',
      })).filter(x => x.text);
      const res = await api('/api/ai/rewrite', {
        method: 'POST',
        body: {
          text,
          to: toLang,
          instruction: instruction.trim() || REWRITE_PRESETS[0][1],
          persona: personaPrompt,
          previewLanguage: '简体中文',
          count: 3,
          context: ctx,
          notes: state.detail?.customer?.notes || '',
        },
        timeout: 35000,
      });
      if (res.status === 200) {
        state.rewriteOptions = Array.isArray(res.body.options) && res.body.options.length
          ? res.body.options
          : (res.body.text ? [{ text: res.body.text, preview: res.body.preview || '' }] : []);
        if (!state.rewriteOptions.length) toast('未返回改写候选');
      } else {
        toast('AI 改写失败：' + (res.body?.error || res.status));
      }
    } finally {
      state.rewriteBusy = false;
      render();
    }
  }

  const actions = {
    nav: id => switchTab(id),
    reloadTab: () => switchTab(state.tab, { pushRoute: false }),
    selectCustomer: async cuid => {
      state.selectedCuid = cuid;
      state.mobileView = 'chat';
      if (window.WA_ROUTER) window.WA_ROUTER.push(window.WA_ROUTER.build('v2.inbox', { cuid }), { silent: true });
      await loadCustomerDetail(cuid);
    },
    jumpCustomer: async cuid => {
      await switchTab('inbox', { cuid });
    },
    mobileList: () => { state.mobileView = 'list'; render(); },
    mobileChat: () => { state.mobileView = 'chat'; render(); },
    mobileProfile: () => { state.mobileView = 'profile'; render(); },
    filterTier: async tier => {
      state.customerTier = tier;
      await loadCustomers();
      render();
    },
    filterGroup: groupId => {
      state.customerGroupFilter = groupId;
      render();
    },
    refreshDetail: () => loadCustomerDetail(state.selectedCuid),
    setMode: mode => { state.composerMode = mode; render(); },
    sendMessage: () => handleSend(),
    pickFile: () => $('#v2-file-input')?.click(),
    translateMsg: id => handleTranslateMsg(id),
    transcribeMsg: async id => {
      const m = (state.detail?.messages || []).find(x => x.id === id);
      if (!m || state.transcribingIds.has(id)) return;
      state.transcribingIds.add(id);
      renderMessagesOnly();
      try {
        const res = await api(`/api/v2/media/${encodeURIComponent(id)}/transcribe`, { method: 'POST', body: {}, timeout: 45000 });
        if (res.status === 200 && res.body?.text) {
          m.media = { ...(m.media || {}), transcript: res.body.text };
        } else {
          toast('语音转文字失败：' + (res.body?.error || res.status));
        }
      } finally {
        state.transcribingIds.delete(id);
        renderMessagesOnly();
      }
    },
    reactMsg: async id => {
      const cuid = state.selectedCuid;
      if (!cuid) return;
      const emoji = prompt('输入回应表情（如 👍 ❤️ 😂 🙏，留空撤销回应）：', '👍');
      if (emoji === null) return;
      const res = await api(`/api/v2/customers/${encodeURIComponent(cuid)}/messages/${encodeURIComponent(id)}/react`, {
        method: 'POST',
        body: { emoji: emoji.trim() },
      });
      if (res.status === 200) {
        await loadCustomerDetail(cuid, { silent: true });
      } else {
        toast('表情回应失败：' + (res.body?.error || res.status));
      }
    },
    toggleSendGuard: () => {
      state.sendGuard = !state.sendGuard;
      try { localStorage.setItem('wa_v2_send_guard', state.sendGuard ? '1' : '0'); } catch {}
      render();
    },
    translateDraft: () => handleTranslateDraft(),
    openRewrite: () => handleRewrite(),
    clearRewrite: () => { state.rewriteOptions = []; render(); },
    useRewrite: idx => {
      const opt = state.rewriteOptions[Number(idx)];
      if (opt?.text) {
        state.composerText = opt.text;
        state.rewriteOptions = [];
        render();
      }
    },
    quoteMsg: id => {
      const m = (state.detail?.messages || []).find(x => x.id === id);
      if (m) {
        state.quotedMsg = { id: m.id, externalMsgId: m.externalMsgId || m.media?.waMsgId || '', bodyText: m.bodyText || '' };
        render();
      }
    },
    clearQuote: () => { state.quotedMsg = null; render(); },
    openQuickReplies: () => {
      const list = state.shared.quickReplies || [];
      if (!list.length) return toast('主站暂未配置公共快捷回复');
      const menu = list.slice(0, 15).map((q, i) => `${i + 1}. ${q.title}: ${q.zh.slice(0, 40)}`).join('\n');
      const pick = prompt('输入编号插入快捷回复：\n' + menu, '1');
      const idx = Number(pick) - 1;
      if (Number.isInteger(idx) && list[idx]) {
        state.composerText = (state.composerText ? state.composerText + '\n' : '') + list[idx].zh;
        render();
      }
    },
    editRepName: async () => {
      const cur = state.workspace?.repName || '';
      const next = prompt('设置对外英文名（用于 AI 改写自动替换人设默认名，留空清除）：', cur);
      if (next === null) return;
      const res = await api('/api/v2/workspace/rep-name', { method: 'PUT', body: { repName: next.trim() } });
      if (res.status === 200) {
        if (state.workspace) state.workspace.repName = res.body.repName;
        toast(res.body.repName ? `对外英文名已更新为 ${res.body.repName}` : '已清空对外英文名');
        render();
      }
    },
    newCustomer: async () => {
      const name = prompt('请输入客户姓名：', '');
      if (name === null) return;
      const phone = prompt('请输入客户手机号（含区号，如 +13035551234，可留空仅填邮箱）：', '');
      if (phone === null) return;
      const email = !phone.trim() ? prompt('请输入客户邮箱：', '') : '';
      if (email === null) return;
      if (!phone.trim() && !email.trim()) return toast('手机号与邮箱至少填写一项');
      const res = await api('/api/v2/customers', {
        method: 'POST',
        body: { name: name.trim(), phone: phone.trim(), email: (email || '').trim() },
      });
      if (res.status === 201 || res.status === 200) {
        toast(res.body.created ? '已建档并生成全局 cuid' : '命中已有全局 cuid，已自动防重归并');
        await loadCustomers();
        await switchTab('inbox', { cuid: res.body.cuid });
      } else {
        toast('建档失败：' + (res.body?.error || res.status));
      }
    },
    saveGlobalProfile: async () => {
      const cuid = state.selectedCuid;
      if (!cuid) return;
      const res = await api(`/api/v2/customers/${encodeURIComponent(cuid)}`, {
        method: 'PATCH',
        body: {
          name: $('#v2-f-name')?.value || '',
          tier: $('#v2-f-tier')?.value || '',
          customerStatus: $('#v2-f-status')?.value || '',
          language: $('#v2-f-lang')?.value || '',
          primaryEmail: $('#v2-f-email')?.value || '',
          notes: $('#v2-f-notes')?.value || '',
          teamTags: state.detail?.customer?.teamTags || [],
        },
      });
      if (res.status === 200) {
        toast('全局真源已保存（归属转移时永久保留）');
        await loadCustomers();
        await loadCustomerDetail(cuid, { silent: true });
      } else {
        toast('保存失败：' + (res.body?.error || res.status));
      }
    },
    toggleTeamTag: tagId => {
      const c = state.detail?.customer;
      if (!c) return;
      const set = new Set(c.teamTags || []);
      if (set.has(tagId)) set.delete(tagId); else set.add(tagId);
      c.teamTags = [...set];
      render();
    },
    togglePin: async () => {
      const cuid = state.selectedCuid;
      if (!cuid || !state.detail) return;
      const next = !state.detail.prefs?.pinned;
      const res = await api(`/api/v2/customers/${encodeURIComponent(cuid)}/prefs`, { method: 'PUT', body: { pinned: next } });
      if (res.status === 200) {
        state.detail.prefs = res.body.prefs;
        const row = state.customers.find(x => x.cuid === cuid);
        if (row) row.prefs = res.body.prefs;
        render();
      }
    },
    toggleChatGroup: async groupId => {
      const cuid = state.selectedCuid;
      if (!cuid || !state.detail) return;
      const set = new Set(state.detail.prefs?.chatGroups || []);
      if (set.has(groupId)) set.delete(groupId); else set.add(groupId);
      const res = await api(`/api/v2/customers/${encodeURIComponent(cuid)}/prefs`, { method: 'PUT', body: { chatGroups: [...set] } });
      if (res.status === 200) {
        state.detail.prefs = res.body.prefs;
        const row = state.customers.find(x => x.cuid === cuid);
        if (row) row.prefs = res.body.prefs;
        render();
      }
    },
    createChatGroup: async () => {
      const name = prompt('新建个人会话分组名称（仅自己可见）：', '');
      if (!name || !name.trim()) return;
      const id = 'cg_' + Date.now().toString(36);
      const res = await api('/api/v2/workspace/defs', {
        method: 'PUT',
        body: { kind: 'chat_group', id, data: { name: name.trim() } },
      });
      if (res.status === 200) {
        await loadWorkspaceAndShared();
        toast(`已创建个人分组「${name.trim()}」`);
        render();
      }
    },
    savePrivatePrefs: async () => {
      const cuid = state.selectedCuid;
      if (!cuid) return;
      const raw = $('#v2-f-ptags')?.value || '';
      const privateTags = raw.split(/[,，]/).map(s => s.trim()).filter(Boolean);
      const res = await api(`/api/v2/customers/${encodeURIComponent(cuid)}/prefs`, { method: 'PUT', body: { privateTags } });
      if (res.status === 200) {
        state.detail.prefs = res.body.prefs;
        toast('个人视图已保存（过户时自动隔离不污染接手人）');
        render();
      }
    },
    addCollaborator: async () => {
      const cuid = state.selectedCuid;
      const agents = (state.workspace?.agents || []).map(a => a.username);
      const target = prompt(`输入要添加的协作者账号名（可选：${agents.join(', ')}）：`, agents[0] || '');
      if (!target || !target.trim()) return;
      const res = await api(`/api/v2/customers/${encodeURIComponent(cuid)}/collaborators`, {
        method: 'POST',
        body: { userId: target.trim() },
      });
      if (res.status === 200) {
        toast(`已授予 ${target.trim()} 协作权限`);
        await loadCustomerDetail(cuid, { silent: true });
      } else {
        toast('授权失败：' + (res.body?.error || res.status));
      }
    },
    transferCustomer: async () => {
      const cuid = state.selectedCuid;
      const agents = (state.workspace?.agents || []).filter(a => a.role === 'agent').map(a => a.username);
      const target = prompt(`输入接收归属权的客服账号名（可选：${agents.join(', ')}）：\n（全局等级/公共标签/消息完整保留，你的个人分组自动隐藏留档）`, agents[0] || '');
      if (!target || !target.trim()) return;
      const res = await api(`/api/v2/customers/${encodeURIComponent(cuid)}/transfer`, {
        method: 'POST',
        body: { toUserId: target.trim() },
      });
      if (res.status === 200) {
        toast(`已将客户转交给 ${target.trim()}`);
        await loadCustomers();
        await loadCustomerDetail(cuid, { silent: true });
      } else {
        toast('转交失败：' + (res.body?.error || res.status));
      }
    },
    addFollowup: async () => {
      const cuid = state.selectedCuid;
      if (!cuid) return;
      const note = prompt('请输入跟进内容：', '');
      if (!note || !note.trim()) return;
      const defaultDue = new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 16);
      const due = prompt('计划跟进时间（YYYY-MM-DDTHH:MM，可留空）：', defaultDue);
      if (due === null) return;
      const res = await api(`/api/v2/customers/${encodeURIComponent(cuid)}/followups`, {
        method: 'POST',
        body: { note: note.trim(), dueAt: due.trim() },
      });
      if (res.status === 201) {
        toast('已安排跟进');
        await loadCustomerDetail(cuid, { silent: true });
      }
    },
    doneFollowup: async id => {
      const res = await api(`/api/v2/followups/${encodeURIComponent(id)}`, { method: 'PATCH', body: { status: 'done' } });
      if (res.status === 200) {
        toast('跟进已完成');
        if (state.tab === 'followups') { await loadFollowups(); render(); }
        else if (state.selectedCuid) await loadCustomerDetail(state.selectedCuid, { silent: true });
      }
    },
    reopenFollowup: async id => {
      const res = await api(`/api/v2/followups/${encodeURIComponent(id)}`, { method: 'PATCH', body: { status: 'open' } });
      if (res.status === 200) {
        toast('已重新打开跟进');
        await loadFollowups();
        render();
      }
    },
    poolPriority: async p => { state.pool.priority = p; await loadPool(); render(); },
    poolUrgent: async () => { state.pool.urgentOnly = !state.pool.urgentOnly; await loadPool(); render(); },
    claimPool: async cuid => {
      const res = await api(`/api/v2/customers/${encodeURIComponent(cuid)}/claim`, { method: 'POST', body: {} });
      if (res.status === 200) {
        toast('认领成功！即将进入会话（等级与历史记录已完整继承）');
        await loadPool();
        await switchTab('inbox', { cuid });
      } else {
        toast('认领失败：' + (res.body?.error === 'already-assigned' ? '已被其他同事抢先认领' : (res.body?.error || res.status)));
      }
    },
    assignPool: async cuid => {
      const agents = (state.workspace?.agents || []).filter(a => a.role === 'agent').map(a => a.username);
      const target = prompt(`输入分配目标客服账号名（可选：${agents.join(', ')}）：`, agents[0] || '');
      if (!target || !target.trim()) return;
      const res = await api(`/api/v2/customers/${encodeURIComponent(cuid)}/assign`, { method: 'POST', body: { targetUserId: target.trim() } });
      if (res.status === 200) {
        toast(`已分配给 ${target.trim()}`);
        await loadPool();
        render();
      } else {
        toast('分配失败：' + (res.body?.error || res.status));
      }
    },
    fuStatus: async st => { state.followups.status = st; await loadFollowups(); render(); },
    readNotif: async id => {
      await api(`/api/v2/notifications/${encodeURIComponent(id)}/read`, { method: 'POST', body: {} });
      await loadNotifications();
      render();
    },
    fallbackV1: () => {
      destroy();
      if (typeof state.opts.onBack === 'function') {
        state.opts.onBack();
        return;
      }
      // Agent 1-click instant rollback to V1 sub-site workspace (?v1=1 bypasses canary redirect)
      location.href = '/dashboard?v1=1';
    },
    signOut: async () => {
      destroy();
      await api('/api/auth/logout', { method: 'POST', body: {} });
      window.WA_ROUTER?.replace('/login', { silent: true });
      location.reload();
    },
  };

  function wireEvents() {
    if (state.wired) return;
    state.wired = true;
    const root = $('#v2-agent');
    if (!root) return;

    root.addEventListener('click', event => {
      const btn = event.target.closest?.('[data-v2]');
      if (!btn) return;
      const fn = actions[btn.dataset.v2];
      if (fn) fn(btn.dataset.id || '');
    });

    root.addEventListener('input', event => {
      const t = event.target;
      if (t.id === 'v2-search-input') {
        state.customerQuery = t.value;
        clearTimeout(wireEvents._st);
        wireEvents._st = setTimeout(async () => {
          await loadCustomers();
          render();
          const inp = $('#v2-search-input');
          if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
        }, 220);
      } else if (t.id === 'v2-price-search') {
        state.priceQuery = t.value;
        render();
        const inp = $('#v2-price-search');
        if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
      } else if (t.id === 'v2-composer-input') {
        state.composerText = t.value;
        const cuid = state.selectedCuid;
        if (cuid) {
          clearTimeout(state.draftTimer);
          state.draftTimer = setTimeout(() => {
            api(`/api/v2/customers/${encodeURIComponent(cuid)}/prefs`, { method: 'PUT', body: { draftText: state.composerText } }).catch(() => {});
          }, 800);
        }
      }
    });

    root.addEventListener('keydown', event => {
      if (event.target?.id === 'v2-composer-input' && event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        if (state.composerMode === 'whatsapp' && state.sendGuard) {
          const toLang = (state.detail?.customer?.language || 'English').toLowerCase();
          const isChineseTarget = /中文|chinese|zh/.test(toLang);
          if (!isChineseTarget && /[\u4e00-\u9fff]/.test(state.composerText || '')) {
            handleTranslateDraft();
            return;
          }
        }
        handleSend();
      }
    });

    root.addEventListener('change', event => {
      if (event.target?.id === 'v2-file-input' && event.target.files?.[0]) {
        const f = event.target.files[0];
        event.target.value = '';
        handleFileUpload(f);
      }
    });
  }

  window.WA_V2_AGENT = async (user, opts = {}) => {
    const root = $('#v2-agent');
    if (!root) return;
    if ($('#app-shell')) $('#app-shell').hidden = true;
    if ($('#master')) $('#master').hidden = true;
    if ($('#subsite-login')) $('#subsite-login').hidden = true;
    if ($('.skip-link')) $('.skip-link').hidden = true;
    root.hidden = false;

    state.active = true;
    state.user = user;
    state.opts = opts || {};
    wireEvents();

    const cur = window.WA_ROUTER?.current();
    if (cur?.scope === 'v2') {
      state.tab = ['dashboard', 'inbox', 'pool', 'followups', 'orders', 'prices', 'notifications'].includes(cur.params?.tab) ? cur.params.tab : 'inbox';
      if (cur.params?.cuid) state.selectedCuid = cur.params.cuid;
    } else {
      state.tab = 'inbox';
    }

    render();
    await Promise.all([loadWorkspaceAndShared(), loadNotifications()]);
    await switchTab(state.tab, { cuid: state.selectedCuid, pushRoute: false });

    stopTimers();
    startEventLoop().catch(() => {});
    state.pollTimer = setInterval(() => { pollActiveMessages().catch(() => {}); }, 12000);
    state.notifTimer = setInterval(async () => {
      if (!state.active || document.hidden) return;
      await loadNotifications().catch(() => {});
    }, 20000);

    if (window.WA_ROUTER?.subscribe) {
      if (state.routeUnsub) state.routeUnsub();
      state.routeUnsub = window.WA_ROUTER.subscribe(route => {
        if (!state.active || !route) return;
        if (route.scope === 'master' && typeof state.opts.onBack === 'function') {
          destroy();
          state.opts.onBack({ fromRoute: true });
          return;
        }
        if (route.scope === 'v2') {
          const t = route.params?.tab || 'inbox';
          const cid = route.params?.cuid || '';
          if (t !== state.tab || (cid && cid !== state.selectedCuid)) {
            switchTab(t, { cuid: cid, pushRoute: false });
          }
        }
      });
    }
  };
})();
