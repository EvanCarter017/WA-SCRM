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
    archived: '物流未同步',
  };
  const SUBSTATUS_ZH = {
    InfoReceived: '已收到运单信息',
    NotFound_Other: '暂未收录轨迹',
    NotFound_InvalidCode: '单号无效',
    InTransit_PickedUp: '已揽收',
    InTransit_Departure: '已离港/发往下一站',
    InTransit_Arrival: '已到达中转站',
    InTransit_CustomsProcessing: '清关处理中',
    InTransit_CustomsReleased: '清关已放行',
    InTransit_Other: '干线运输中',
    OutForDelivery: '正在派送',
    OutForDelivery_Other: '正在派送',
    AvailableForPickup: '待自提',
    Delivered_Other: '已签收',
    DeliveryFailure: '派送失败',
    DeliveryFailure_NoBody: '无人签收',
    DeliveryFailure_Security: '安全/门禁受限',
    DeliveryFailure_Rejected: '客户拒收',
    DeliveryFailure_InvalidAddress: '地址异常',
    Exception_Customs: '海关查验/扣留',
    Exception_Returning: '退回发件人途中',
    Exception_Returned: '已退回发件人',
    Exception_Lost: '疑似丢件',
    Exception_Damaged: '包裹破损',
    Exception_Held: '承运商暂扣',
    Exception_Other: '运输异常',
    Expired_Other: '长期无更新',
  };
  const TRANSIT_ORDER_PRIORITY = {
    exception: 0,
    expired: 1,
    out_for_delivery: 2,
    in_transit: 3,
    label_created: 4,
    unfulfilled: 5,
  };
  const REL_ZH = {
    normal: '普通单',
    reship: '售后补发',
    chat_sale: 'WA 聊单',
    legacy_backfill: '老站补录',
    addon: '额外加购',
    manual_wa: '私域手拉',
  };
  const CUST_STATUS_ZH = {
    converted: '已成交',
    abandoned: '弃单',
    organic: '自然线索',
  };
  const INITIATION_FILTER_DEFS = [
    ['all', '全部建联方式'],
    ['customer', '客户主动进线（全部）'],
    ['ctwa_ad', '├ 广告主动进线'],
    ['storefront_wa', '├ 独立站主动来加'],
    ['direct_referral', '└ 自然 / 推荐来加'],
    ['agent_outreach', '客服主动触达'],
    ['system_noise', '系统 / 噪音'],
    ['unknown_history', '历史不可考'],
  ];
  const INITIATION_LABEL_MAP = {
    customer: '客户主动进线',
    ctwa_ad: '广告主动进线',
    storefront_wa: '独立站主动来加',
    direct_referral: '自然/推荐来加',
    agent_outreach: '客服主动触达',
    system_noise: '系统/噪音',
    unknown_history: '历史不可考',
  };
  function initiationPillHtml(init, compact = true) {
    if (!init || (!init.initiatedBy && !init.channel)) return '';
    const tone = String(init.tone || 'unknown').replace(/[^a-z0-9_-]/gi, '');
    const text = compact ? (init.shortLabel || init.label || '') : (init.label || init.shortLabel || '');
    if (!text) return '';
    const atStr = init.initiatedAt ? ` · 首次建联 ${fmtTime(init.initiatedAt)}` : '';
    const greetNote = init.greetingEligible
      ? ' · 符合新客自动开场白条件'
      : (init.initiatedBy === 'customer' ? ' · 存量/老客不重复触发开场白' : ' · 不触发自动开场白');
    return `<span class="crm2-init-pill is-${esc(tone)}" data-crm2-init-channel="${esc(init.channel || '')}" title="${esc((init.label || text) + atStr + greetNote)}">${esc(text)}</span>`;
  }
  function matchesInitiationFilter(c, filterVal) {
    if (!filterVal || filterVal === 'all') return true;
    const init = c?.initiation;
    if (filterVal === 'customer') return init?.initiatedBy === 'customer';
    return init?.channel === filterVal;
  }
  const TIERS = ['S', 'A', 'B', 'C', 'D'];
  const RANK_ORDER = { S: 0, A: 1, B: 2, C: 3, D: 4, '': 4 };
  const RANK_META = {
    S: { label: 'S 级 · 成交客户', short: '成交客户', desc: '已付款成交客户（最高优先级）' },
    A: { label: 'A 级 · 弃单 / 高意向', short: '弃单/高意向', desc: '弃单客户 / 高意向客户' },
    B: { label: 'B 级 · 加购客户', short: '加购客户', desc: '站内已加购商品客户' },
    C: { label: 'C 级 · 潜在 / 深度浏览', short: '停留>10分·>3件', desc: '站内停留时长超过 10 分钟且浏览商品超过 3 件' },
    D: { label: 'D 级 · 进站 / 邮箱客户', short: '进站/邮箱', desc: '进站客户 / 邮箱客户（默认等级）' },
  };
  function normTier(raw) {
    const k = String(raw || '').trim().toUpperCase();
    return TIERS.includes(k) ? k : 'D';
  }
  const STATUS_DEFS = [
    ['converted', '已成交'],
    ['abandoned', '弃单'],
    ['organic', '自然线索'],
  ];

  function readPref(key, fallback) {
    try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
  }
  function writePref(key, val) {
    try { localStorage.setItem(key, String(val)); } catch {}
  }

  const savedView = readPref('crm2_view_mode', 'standard');
  const savedDensity = readPref('crm2_density', 'comfort');
  const savedPageSize = Number(readPref('crm2_page_size', '50'));

  const state = {
    ready: false,
    user: null,
    stores: [],
    userBindings: [],
    omsConfigured: false,
    piiStatus: { masked: false, crossIsolated: false, bodyMasking: false, tempUnlockUntil: null, exempt: false },
    blockedPiiSearch: false,
    masterPii: null,
    masterPiiLoading: false,
    masterPiiError: '',
    // Unified customer list filters & ergonomics
    filter: 'all',
    tier: 'all',
    customerStatus: 'all',
    channel: 'all',
    initiationFilter: 'all',
    storeId: '',
    q: '',
    sort: 'default', // 'default' | 'tier_asc' | 'spent_desc' | 'orders_desc' | 'last_visit_desc' | 'first_visit_desc' | 'last_contact_desc' | 'name_asc'
    viewMode: ['standard', 'full', 'behavior'].includes(savedView) ? savedView : 'standard',
    density: savedDensity === 'compact' ? 'compact' : 'comfort',
    page: 1,
    pageSize: [25, 50, 100].includes(savedPageSize) ? savedPageSize : 50,
    serverQueryKey: '',
    serverQueryIds: null,
    lastPopCid: '',
    allCustomers: [], // full accessible pool (single fetch, instant client-side facets/sort/paging)
    customers: [],
    customersLoaded: false,
    selectedIds: new Set(),
    // Single customer profile drawer
    drawerOpen: false,
    selectedId: null,
    detail: null,
    detailSuggestions: [],
    localBridge: null,
    pendingFocus: '',
    localOpenSeq: 0,
    profileTab: 'overview', // 'overview' | 'orders' | 'email' | 'footprint' | 'info' | 'timeline' | 'all'
    profileOrderFilter: 'all', // 'all' | 'active' | 'abandoned' | 'delivered'
    profileTimelineFilter: 'all', // 'all' | 'order' | 'tracking' | 'profile' | 'wa' | 'email'
    // Embedded 1-on-1 Email Workbench (Phase 3 / SCRM-007)
    emailMode: 'customer', // 'customer' | 'service' | 'business'
    emailCounts: { all: 0, awaiting: 0, unread: 0, unreadMessages: 0, sent: 0, suppressed: 0, blocked: 0, serviceTotal: 0, serviceUnread: 0, canAccessBusinessMailbox: false, businessTotal: 0, businessUnread: 0 },
    emailThreads: [],
    emailThreadsLoading: false,
    emailFilter: 'all', // 'all' | 'awaiting' | 'unread' | 'sent' | 'suppressed'
    emailStoreFilter: 'all',
    emailQuery: '',
    emailSelectedThreadId: '',
    emailThreadDetail: null,
    emailThreadLoading: false,
    emailServiceCounts: { all: 0, unread: 0, byService: [] },
    emailServiceItems: [],
    emailServiceRules: [],
    emailServiceLoading: false,
    emailServiceFilter: 'all',
    emailServiceUnreadOnly: false,
    emailServiceStoreFilter: 'all',
    emailServiceQuery: '',
    emailServiceSelectedId: '',
    emailServiceDetail: null,
    emailServiceReplies: [],
    emailServiceDetailLoading: false,
    emailServiceHtmlOpenIds: new Set(),
    emailServicePendingFiles: [],
    emailServiceSending: false,
    emailServiceIdentityOpen: false,
    emailServiceGlobalPolicy: null,
    emailServiceScrollPendingBottom: false,
    emailBusinessCounts: { all: 0, unread: 0, byDomain: [] },
    emailBusinessItems: [],
    emailBusinessLoading: false,
    emailBusinessDomainFilter: 'all',
    emailBusinessUnreadOnly: false,
    emailBusinessQuery: '',
    emailBusinessSelectedId: '',
    emailBusinessDetail: null,
    emailBusinessMessages: [],
    emailBusinessDetailLoading: false,
    emailBusinessHtmlOpenIds: new Set(),
    emailAvailableChannels: [],
    emailGlobalPolicy: null,
    profileEmailData: null,
    profileEmailCustomerId: '',
    profileEmailLoading: false,
    profileEmailThreadId: '',
    emailHtmlOpenIds: new Set(),
    emailHiddenTransIds: new Set(),
    emailPendingFiles: [],
    emailSending: false,
    emailAiBusy: false,
    emailAiLang: '英语',
    emailAiPanelOpen: false,
    emailAiMode: 'polish', // 'polish' (count=1) | 'options' (count=3)
    emailAiPersonaId: '',
    emailAiInstruction: '',
    emailAiResult: null,
    emailAiUndoDraft: '',
    emailAiUndoSubject: '',
    emailNewComposerOpen: false,
    emailNewTarget: null,
    emailCtxOpen: true,
    emailIdentityOpen: false,
    emailScrollPendingBottom: false,
    // Broadcast Queue & Transactional Campaign Management
    bcMarks: {},
    bcEditableCampaigns: [],
    bcDashboard: null,
    bcTemplates: [],
    bcSelectedCampaignId: '',
    bcCampaignDetail: null,
    bcLoading: false,
    bcDetailLoading: false,
    bcFilter: 'all', // 'all' | 'active' | 'editable' | 'archived'
    bcItemFilter: 'all', // 'all' | 'pending' | 'executed' | 'failed'
    bcPollTimer: 0,
    bcWorkingAttachments: null,
    // Follow-up merged queue
    todos: [],
    followupSource: 'all', // 'all' | 'system' | 'manual'
    // Bell notifications (tier upgrade suggestions, owner-scoped or broadcast)
    notifications: [],
    notifHistory: [],
    notifPendingCount: 0,
    notifTab: 'pending', // 'pending' | 'all'
    notifOpen: false,
    notifAnchor: null,
    // Master analytics dashboard
    analyticsRange: 'today', // 'today' | '7d' | '30d' | 'all'
    analytics: null,
    analyticsLoading: false,
    analyticsError: '',
    analyticsContribTier: 'all',
    analyticsContribOwner: 'all',
    // Realtime WebSocket
    ws: null,
    wsReconnectMs: 1000,
    linkSearchResults: [],
  };

  // Racing Sans One (SIL Open Font License 1.1) — native glyph subset S/A/B/C/D (viewBox 0 0 47.9 48, ~2.5 KB)
  const RANK_SVG_PATHS = {
    S: 'M29.7 16.3Q29.9 15.4 29.9 13.9Q29.9 13 29.8 12.2Q29.7 11.3 29.4 10.7Q29.1 10 28.5 9.6Q27.9 9.2 27 9.2Q25.9 9.2 25.1 9.7Q24.2 10.2 23.5 10.9Q22.8 11.6 22.5 12.6Q22.1 13.6 22.1 14.6Q22.1 16.1 22.9 16.9Q23.7 17.7 24.9 18.3Q26.2 18.8 27.8 19.1Q29.5 19.5 31.2 20Q32.7 20.4 34.1 21Q35.6 21.6 36.7 22.7Q37.9 23.8 38.6 25.5Q39.3 27.2 39.3 29.8Q39.3 33.5 37.8 36Q36.3 38.5 33.8 40Q31.2 41.6 27.7 42.3Q24.2 43 20.1 43Q15.9 43 13.2 42.4Q10.6 41.9 9.1 41.3Q7.2 40.5 6.4 39.5L8.4 31.5H18.6Q18.5 32.1 18.5 33Q18.4 33.9 18.4 34.4Q18.4 35.1 18.6 35.8Q18.8 36.6 19.1 37.2Q19.5 37.9 20.2 38.3Q20.9 38.7 22 38.7Q23.1 38.7 24 38.2Q24.9 37.6 25.6 36.9Q26.2 36.1 26.5 35.1Q26.8 34.2 26.8 33.2Q26.8 31.9 26.2 31.1Q25.6 30.2 24.5 29.6Q23.5 29 22.1 28.5Q20.7 28.1 19.3 27.6Q17.9 27.2 16.4 26.6Q14.8 26.1 13.5 25Q12.3 24 11.4 22.4Q10.6 20.8 10.6 18.3Q10.6 14.5 12.5 12Q14.3 9.5 17.2 7.9Q20.1 6.3 23.5 5.7Q27 5 30.1 5Q34.1 5 37.1 6Q40 6.9 41.5 8.2L39.4 16.3Z',
    A: 'M41.4 42.5H27.8L27 33.3H16.2L12.1 42.5H6.5L23.6 5.6H37.4ZM18.2 29H26.6L25.3 13.2Z',
    B: 'M41.8 14Q41.8 15.7 41.3 17Q40.8 18.4 39.9 19.4Q39.1 20.5 37.9 21.3Q36.7 22.1 35.3 22.8Q36 23 36.8 23.5Q37.7 24 38.5 24.9Q39.3 25.8 39.9 27.1Q40.4 28.5 40.4 30.5Q40.4 33.1 39.3 35.3Q38.2 37.5 36.1 39.1Q33.9 40.7 30.7 41.6Q27.5 42.5 23.4 42.5H6.1L14 5.6H29.3Q31.5 5.6 33.8 5.9Q36 6.2 37.8 7.2Q39.6 8.1 40.7 9.7Q41.8 11.4 41.8 14ZM26 21.1Q27.2 21.1 28.1 20.3Q29 19.5 29.6 18.4Q30.2 17.3 30.5 16Q30.8 14.7 30.8 13.6Q30.8 11.9 30 10.7Q29.2 9.5 27.5 9.5H25.8L23.3 21.1ZM21.8 38.9Q23.5 38.9 24.7 37.9Q25.8 36.9 26.6 35.4Q27.4 34 27.7 32.4Q28 30.8 28 29.6Q28 27.5 27.2 26.3Q26.3 25.1 24.4 25.1H22.3L19.4 38.9Z',
    C: 'M36.5 39.4Q35.1 40.1 33.6 40.8Q32 41.4 30.3 41.9Q28.5 42.4 26.5 42.7Q24.4 43 21.9 43Q14.1 43 9.9 39.5Q5.7 36 5.7 27.9Q5.7 23.2 7.2 19Q8.6 14.8 11.5 11.7Q14.3 8.6 18.5 6.8Q22.7 5 28.1 5Q30.7 5 32.8 5.3Q34.9 5.7 36.6 6.3Q38.4 6.8 39.7 7.4Q41.1 8.1 42.2 8.7L40.1 19.5H29.6Q29.7 18.9 29.8 18Q29.9 17 29.9 16.1Q30 15.1 30 14.2Q30.1 13.3 30.1 12.6Q30.1 12.2 30 11.5Q30 10.9 29.7 10.4Q29.5 9.8 29 9.4Q28.5 9 27.7 9Q26.2 9 24.9 10.3Q23.7 11.5 22.7 13.6Q21.7 15.6 21 18.3Q20.2 20.9 19.7 23.6Q19.2 26.3 18.9 28.9Q18.7 31.5 18.7 33.5Q18.7 34.1 18.7 35Q18.8 35.8 19.1 36.7Q19.4 37.5 20 38.1Q20.6 38.6 21.7 38.6Q23.5 38.6 25.1 36.4Q26.8 34.2 28.1 28.4H38.9Z',
    D: 'M5 42.5 12.9 5.6H28.5Q32.1 5.6 34.8 6.3Q37.5 7 39.3 8.7Q41.1 10.4 42 13.1Q42.9 15.9 42.9 19.8Q42.9 24.1 41.8 28.2Q40.7 32.2 38.2 35.4Q35.7 38.6 31.7 40.6Q27.6 42.5 21.7 42.5ZM21 38.5Q22.9 38.5 24.4 36.9Q25.8 35.3 26.9 32.8Q28 30.3 28.7 27.3Q29.4 24.3 29.9 21.5Q30.3 18.7 30.5 16.5Q30.7 14.3 30.7 13.4Q30.7 11.6 30 10.6Q29.3 9.5 27.5 9.5H24.7L18.5 38.5Z',
  };
  const RANK_SVG_STYLE = {
    S: { depth: '#5c3105', rim: '#3d1e02', lip: '#fffef0', lipOp: '0.78' },
    A: { depth: '#5e081c', rim: '#3f0412', lip: '#ffe4e6', lipOp: '0.68' },
    B: { depth: '#2e1065', rim: '#1b073e', lip: '#f3e8ff', lipOp: '0.68' },
    C: { depth: '#064e3b', rim: '#02291f', lip: '#d1fae5', lipOp: '0.68' },
    D: { depth: '#334155', rim: '#0f172a', lip: '#ffffff', lipOp: '0.82' },
  };

  function ensureRankSvgDefs() {
    if (typeof document === 'undefined') return;
    const host = document.body || document.documentElement;
    if (!host) return;
    const existing = document.getElementById('pwa-rank-svg-defs');
    if (existing) {
      if (document.body && existing.parentNode !== document.body) document.body.appendChild(existing);
      return;
    }
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.id = 'pwa-rank-svg-defs';
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:0;height:0;overflow:hidden;pointer-events:none;';
    svg.innerHTML = `<defs>
      <linearGradient id="pwa-grad-S" gradientUnits="userSpaceOnUse" x1="16" y1="5" x2="32" y2="43">
        <stop offset="0%" stop-color="#fffef5"/>
        <stop offset="18%" stop-color="#fde68a"/>
        <stop offset="42%" stop-color="#f59e0b"/>
        <stop offset="58%" stop-color="#b45309"/>
        <stop offset="78%" stop-color="#fbbf24"/>
        <stop offset="100%" stop-color="#78350f"/>
      </linearGradient>
      <linearGradient id="pwa-grad-A" gradientUnits="userSpaceOnUse" x1="18" y1="5" x2="30" y2="43">
        <stop offset="0%" stop-color="#fff1f2"/>
        <stop offset="18%" stop-color="#fb7185"/>
        <stop offset="46%" stop-color="#ef4444"/>
        <stop offset="76%" stop-color="#dc2626"/>
        <stop offset="100%" stop-color="#881337"/>
      </linearGradient>
      <linearGradient id="pwa-grad-B" gradientUnits="userSpaceOnUse" x1="18" y1="5" x2="30" y2="43">
        <stop offset="0%" stop-color="#faf5ff"/>
        <stop offset="20%" stop-color="#e9d5ff"/>
        <stop offset="48%" stop-color="#a855f7"/>
        <stop offset="76%" stop-color="#7e22ce"/>
        <stop offset="100%" stop-color="#4c1d95"/>
      </linearGradient>
      <linearGradient id="pwa-grad-C" gradientUnits="userSpaceOnUse" x1="18" y1="5" x2="30" y2="43">
        <stop offset="0%" stop-color="#ecfdf5"/>
        <stop offset="20%" stop-color="#6ee7b7"/>
        <stop offset="48%" stop-color="#10b981"/>
        <stop offset="76%" stop-color="#059669"/>
        <stop offset="100%" stop-color="#065f46"/>
      </linearGradient>
      <linearGradient id="pwa-grad-D" gradientUnits="userSpaceOnUse" x1="16" y1="5" x2="32" y2="43">
        <stop offset="0%" stop-color="#ffffff"/>
        <stop offset="22%" stop-color="#f1f5f9"/>
        <stop offset="43%" stop-color="#cbd5e1"/>
        <stop offset="60%" stop-color="#64748b"/>
        <stop offset="80%" stop-color="#e2e8f0"/>
        <stop offset="100%" stop-color="#475569"/>
      </linearGradient>
      <linearGradient id="pwa-facet-hi" gradientUnits="userSpaceOnUse" x1="20" y1="4" x2="26" y2="25">
        <stop offset="0%" stop-color="#ffffff" stop-opacity="0.46"/>
        <stop offset="55%" stop-color="#ffffff" stop-opacity="0.10"/>
        <stop offset="100%" stop-color="#ffffff" stop-opacity="0"/>
      </linearGradient>
      <linearGradient id="pwa-sheen-grad" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="18" y2="0">
        <stop offset="0%" stop-color="#ffffff" stop-opacity="0"/>
        <stop offset="45%" stop-color="#fffef4" stop-opacity="0.76"/>
        <stop offset="100%" stop-color="#ffffff" stop-opacity="0"/>
      </linearGradient>
      ${TIERS.map((t) => `<clipPath id="pwa-clip-${t}" clipPathUnits="userSpaceOnUse"><path d="${RANK_SVG_PATHS[t]}"/></clipPath>`).join('')}
    </defs>`;
    host.appendChild(svg);
  }
  ensureRankSvgDefs();

  function rankBadgeHtml(tier, size = 'md', interactive = false) {
    const k = String(tier || '').trim().toUpperCase();
    if (!TIERS.includes(k)) return '';
    ensureRankSvgDefs();
    const meta = RANK_META[k];
    const st = RANK_SVG_STYLE[k];
    const d = RANK_SVG_PATHS[k];
    const isTiny = size === 'xs';
    const isSmall = isTiny || size === 'sm';
    const rimW = isTiny ? 2.15 : (size === 'sm' ? 1.9 : (size === 'lg' ? 1.35 : 1.65));
    const innerLip = isSmall
      ? ''
      : `<path d="${d}" fill="none" stroke="${st.lip}" stroke-opacity="${st.lipOp}" stroke-width="0.95" stroke-linejoin="round"/>`;
    const spark = k === 'S' && size === 'lg'
      ? '<path class="pwa-art-spark" d="M40.6 4.0 L41.3 6.3 L43.6 7.0 L41.3 7.7 L40.6 10.0 L39.9 7.7 L37.6 7.0 L39.9 6.3 Z" fill="#fffdf0"/>'
      : '';
    return `<span class="pwa-rank is-${k} is-${size}${interactive ? ' is-interactive' : ''}" data-crm2-tip="${esc(meta ? meta.label : k + ' 级')}" data-crm2-tip-sub="${esc(meta ? meta.desc : '')}" data-crm2-tip-tier="${k}" aria-label="客户等级 ${k} 级"><svg class="pwa-rank-svg" viewBox="0 0 47.9 48" shape-rendering="geometricPrecision" aria-hidden="true" focusable="false"><path d="${d}" fill="${st.depth}" transform="translate(1.3 1.9)"/><path d="${d}" fill="url(#pwa-grad-${k})" stroke="${st.rim}" stroke-width="${rimW}" stroke-linejoin="round" paint-order="stroke fill"/><g clip-path="url(#pwa-clip-${k})"><polygon points="0,0 47.9,0 47.9,18 0,25" fill="url(#pwa-facet-hi)"/>${innerLip}${isTiny ? '' : '<rect class="pwa-art-sheen" x="0" y="-4" width="18" height="56" fill="url(#pwa-sheen-grad)"/>'}</g>${spark}</svg></span>`;
  }
  window.WA_RANK_BADGE = rankBadgeHtml;

  function rankButtonHtml(c, size = 'md') {
    const k = normTier(c?.tier);
    const popCls = state.lastPopCid && state.lastPopCid === c.id ? ' is-pop' : '';
    if (!isSupervisorOrAdmin()) {
      return `<span class="pwa-rank-readonly${popCls}" data-crm2-tip-host data-crm2-tip="${esc(RANK_META[k].label)}" data-crm2-tip-sub="${esc(RANK_META[k].desc)} · 事件流自动更新（仅主管可调）" data-crm2-tip-tier="${k}" aria-label="客户等级 ${k} 级（只读）">${rankBadgeHtml(k, size, false)}</span>`;
    }
    return `<button type="button" class="pwa-rank-btn${popCls}" data-crm2-pick-rank="${esc(c.id)}" data-cur-tier="${k}" data-crm2-tip-host data-crm2-tip="${esc(RANK_META[k].label)}" data-crm2-tip-sub="${esc(RANK_META[k].desc)} · 点击快速切换等级" data-crm2-tip-tier="${k}" aria-label="修改客户等级（当前 ${k} 级）">${rankBadgeHtml(k, size, true)}</button>`;
  }

  function statusPillBtnHtml(c) {
    const st = c?.customerStatus || '';
    const lbl = CUST_STATUS_ZH[st] || '未标记';
    const cls = st === 'converted' ? 'paid' : st === 'abandoned' ? 'abandoned' : 'unfulfilled';
    if (!isSupervisorOrAdmin()) {
      return `<span class="crm2-pill is-${cls} is-readonly" data-crm2-tip-host data-crm2-tip="客户状态：${esc(lbl)}" data-crm2-tip-sub="事件流自动更新（仅主管可调）">${esc(lbl)}</span>`;
    }
    return `<button type="button" class="crm2-pill crm2-pill-btn is-${cls}" data-crm2-pick-status="${esc(c.id)}" data-cur-status="${esc(st)}" data-crm2-tip="点击切换客户状态">${esc(lbl)}</button>`;
  }

  const WA_DEFAULT_USER_SVG = '<svg class="wa-av-svg" viewBox="0 0 48 48" fill="none" aria-hidden="true" focusable="false"><rect width="48" height="48" rx="24" fill="#eef2f7"/><circle cx="24" cy="18.2" r="7.1" fill="#94a3b8"/><path d="M8.8 44.8C10.5 36.4 16.5 30.8 24 30.8s13.5 5.6 15.2 14V48H8.8v-3.2Z" fill="#94a3b8" opacity=".92"/><circle cx="24" cy="24" r="23.4" stroke="rgba(148,163,184,.28)" stroke-width="1.2"/></svg>';
  const WA_DEFAULT_GROUP_SVG = '<svg class="wa-av-svg" viewBox="0 0 48 48" fill="none" aria-hidden="true" focusable="false"><rect width="48" height="48" rx="24" fill="#ebf1f8"/><g fill="#94a3b8" opacity=".62"><circle cx="13.2" cy="20.4" r="4.1"/><path d="M4.2 42.4c1-6.5 4.6-10.4 9.8-10.4 1.8 0 3.4.5 4.7 1.3V48H4.2v-5.6Z"/><circle cx="34.8" cy="20.4" r="4.1"/><path d="M43.8 42.4c-1-6.5-4.6-10.4-9.8-10.4-1.8 0-3.4.5-4.7 1.3V48h14.5v-5.6Z"/></g><path d="M12.2 42.6c1-7.4 5.3-11.8 11.8-11.8s10.8 4.4 11.8 11.8V48H12.2v-5.4Z" fill="#7d90aa" stroke="#ebf1f8" stroke-width="1.5" stroke-linejoin="round" paint-order="stroke fill"/><circle cx="24" cy="18" r="5.6" fill="#7d90aa" stroke="#ebf1f8" stroke-width="1.5" paint-order="stroke fill"/><circle cx="24" cy="24" r="23.4" stroke="rgba(148,163,184,.28)" stroke-width="1.2"/></svg>';
  window.WA_DEFAULT_AVATAR_SVG = (isGroup = false) => (isGroup ? WA_DEFAULT_GROUP_SVG : WA_DEFAULT_USER_SVG);

  const crmAvatarVersions = new Map(); // customerId -> manual upload version string

  function waAvatarImgHtml(custRef, { allowPhoneLookup = false } = {}) {
    if (!custRef) return '';
    let target = custRef;
    const cid = String(custRef.id || custRef.customerId || '').trim();
    if (cid && Array.isArray(state.allCustomers) && state.allCustomers.length) {
      const full = state.allCustomers.find((x) => x && x.id === cid);
      if (full) {
        target = {
          ...full,
          primaryPhone: full.primaryPhone || custRef.primaryPhone || custRef.customerPhone || '',
          primaryEmail: full.primaryEmail || custRef.primaryEmail || custRef.customerEmail || '',
          waAvatarChat: custRef.waAvatarChat || full.waAvatarChat || '',
        };
      }
    }
    const manualVer = cid ? crmAvatarVersions.get(cid) : '';
    if (cid && manualVer) {
      return `<img class="openwa-avatar" src="${esc(`/api/crm/customers/${encodeURIComponent(cid)}/avatar?v=${encodeURIComponent(manualVer)}`)}" alt="" loading="lazy">`;
    }
    const waUrl = typeof window.WA_GET_AVATAR_URL === 'function' ? window.WA_GET_AVATAR_URL(target, { allowPhoneLookup }) : '';
    if (waUrl) return `<img class="openwa-avatar" src="${esc(waUrl)}" alt="" loading="lazy">`;
    if (cid) {
      return `<img class="openwa-avatar" src="${esc(`/api/crm/customers/${encodeURIComponent(cid)}/avatar`)}" alt="" loading="lazy">`;
    }
    return '';
  }

  function avatarHtml(c, isLg = false) {
    const waImg = waAvatarImgHtml(c, { allowPhoneLookup: Boolean(isLg) });
    return `<span class="crm2-avatar is-wa-default${isLg ? ' is-lg' : ''}" aria-hidden="true"><span class="wa-default-avatar-glyph">${WA_DEFAULT_USER_SVG}</span>${waImg}</span>`;
  }

  function defaultAvatarSpanHtml(extraClass = '', unreadDot = false, styleAttr = '', waImg = '') {
    return `<span class="crm2-em-row-av${extraClass ? ' ' + extraClass : ''}"${styleAttr ? ` style="${styleAttr}"` : ''} aria-hidden="true"><span class="crm2-em-row-av-inner">${WA_DEFAULT_USER_SVG}</span>${waImg}${unreadDot ? '<i class="crm2-em-row-unread-dot" aria-hidden="true"></i>' : ''}</span>`;
  }

  function fmtRelShort(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    const ms = d.getTime();
    if (Number.isNaN(ms)) return String(iso);
    const diffMin = Math.floor((Date.now() - ms) / 60000);
    if (diffMin >= 0 && diffMin < 60) return diffMin <= 1 ? '刚刚' : `${diffMin} 分钟前`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr >= 0 && diffHr < 24) return `${diffHr} 小时前`;
    const pad = (n) => String(n).padStart(2, '0');
    const now = new Date();
    if (d.getFullYear() === now.getFullYear()) return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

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

  function fmtMonthDay(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function fmtSubStatus(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    return SUBSTATUS_ZH[s] || s.replace(/_/g, ' ');
  }

  function fmtEtaDate(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) return s;
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function deriveCarrierShippedAt(shipments, fallbackShippedAt) {
    const list = Array.isArray(shipments) ? shipments : (shipments ? [shipments] : []);
    let labelAt = null;
    let pickedAt = null;
    let earliestAt = null;
    const minIso = (cur, cand) => {
      if (!cand) return cur;
      const t = Date.parse(cand);
      if (!Number.isFinite(t)) return cur;
      if (!cur) return cand;
      return t < Date.parse(cur) ? cand : cur;
    };
    for (const sh of list) {
      const evs = Array.isArray(sh?.events) ? sh.events : [];
      for (const ev of evs) {
        if (!ev?.time) continue;
        const st = String(ev.stage || '').toLowerCase();
        if (st === 'label_created') labelAt = minIso(labelAt, ev.time);
        else if (st === 'picked_up') pickedAt = minIso(pickedAt, ev.time);
        earliestAt = minIso(earliestAt, ev.time);
      }
    }
    return labelAt || pickedAt || earliestAt || fallbackShippedAt || null;
  }

  function fmtEtaLabel(estimatedDelivery, lastEventAt) {
    const etaTxt = fmtEtaDate(estimatedDelivery);
    if (!etaTxt) return '';
    const etaMs = Date.parse(String(estimatedDelivery || '').trim());
    const lastMs = Date.parse(String(lastEventAt || '').trim());
    if (Number.isFinite(etaMs) && Number.isFinite(lastMs) && lastMs - etaMs > 12 * 3600 * 1000) {
      return `原预计 ${etaTxt}`;
    }
    return `预计 ${etaTxt}`;
  }

  function renderStepBarHtml(status, dates = {}) {
    const st = String(status || 'unfulfilled').toLowerCase();
    const isAlert = st === 'exception' || st === 'expired';
    const isDoneAll = st === 'delivered';
    const activeIdx = isDoneAll ? 3 : (st === 'in_transit' || st === 'out_for_delivery' || isAlert ? 2 : (st === 'label_created' ? 1 : 0));
    const midLabel = st === 'out_for_delivery' ? '派送中' : (st === 'exception' ? '异常' : (st === 'expired' ? '超时' : '运输中'));
    const shippedDate = dates.carrierShippedAt || dates.shippedAt;
    const steps = [
      { label: '已下单', sub: fmtMonthDay(dates.placedAt) },
      { label: '已出单号', sub: activeIdx >= 1 ? fmtMonthDay(shippedDate) : '' },
      { label: midLabel, sub: activeIdx === 2 ? fmtMonthDay(dates.lastEventAt) : '' },
      { label: '已签收', sub: isDoneAll ? fmtMonthDay(dates.deliveredAt || dates.lastEventAt) : '' },
    ];
    const barCls = isDoneAll ? ' is-delivered' : (isAlert ? ' is-alert' : '');
    return `<div class="crm2-stepbar${barCls}" role="img" aria-label="履约进度：${esc(FULFILL_ZH[st] || st)}">
      ${steps.map((sp, idx) => {
        const nodeCls = isDoneAll
          ? 'is-done'
          : (idx < activeIdx ? 'is-done' : (idx === activeIdx ? (isAlert ? 'is-alert' : 'is-cur') : 'is-pending'));
        const lineHtml = idx < steps.length - 1
          ? `<span class="crm2-step-line ${idx < activeIdx ? (isAlert && idx === activeIdx - 1 ? 'is-alert' : 'is-done') : ''}" aria-hidden="true"></span>`
          : '';
        return `<div class="crm2-step-node ${nodeCls}">
          <span class="crm2-step-dot" aria-hidden="true"></span>
          <span class="crm2-step-lbl">${esc(sp.label)}${sp.sub ? `<small>${esc(sp.sub)}</small>` : ''}</span>
        </div>${lineHtml}`;
      }).join('')}
    </div>`;
  }

  function renderCheckpointListHtml(events, alertHead = false) {
    if (!Array.isArray(events) || events.length === 0) return '';
    return `<div class="crm2-tl-timeline">
      ${events.map((ev, idx) => {
        const isHead = idx === 0;
        const dotCls = isHead ? (alertHead ? ' is-head is-alert' : ' is-head') : '';
        const tStr = ev.time ? fmtShortTime(ev.time) : '时间未记录';
        const locHtml = ev.location ? `<span class="crm2-tl-loc">${esc(ev.location)}</span>` : '';
        return `<div class="crm2-tl-cp${dotCls}">
          <span class="crm2-tl-dot" aria-hidden="true"></span>
          <div class="crm2-tl-body">
            <div class="crm2-tl-meta"><time>${esc(tStr)}</time>${locHtml}</div>
            <div class="crm2-tl-desc">${esc(ev.description || '—')}</div>
          </div>
        </div>`;
      }).join('')}
    </div>`;
  }

  function localBridgeMatchesCustomer(localC, crmC) {
    if (!localC || !crmC) return false;
    if (localC._crmId && String(localC._crmId) === String(crmC.id)) return true;
    const lw = String(localC.waChat || '').trim();
    if (lw && Array.isArray(crmC.waTouchpoints) && crmC.waTouchpoints.some((w) => w && String(w.waChatId || '').trim() === lw)) return true;
    const ld = phoneDigitsOf(localC.phone || (lw.endsWith('@lid') || /^wac_[a-f0-9]{24}$/i.test(lw) ? '' : lw.split('@')[0]));
    if (ld.length >= 7) {
      const pool = [crmC.primaryPhone, ...(crmC.phones || [])].map(phoneDigitsOf).filter((x) => x.length >= 7);
      if (pool.some((pd) => pd === ld || (pd.length >= 10 && ld.length >= 10 && pd.slice(-10) === ld.slice(-10)))) return true;
    }
    const le = String(localC.email || '').trim().toLowerCase();
    if (le) {
      const epool = [crmC.primaryEmail, ...(crmC.emails || [])].map((x) => String(x || '').trim().toLowerCase()).filter(Boolean);
      if (epool.includes(le)) return true;
    }
    return false;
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

  const NAME_TITLE_PREFIX_RE = /^(?:mr|mrs|ms|miss|dr|prof|sr|sra|srta)\.?$/i;
  const NAME_PLACEHOLDER_RE = /^(?:未命名客户|未填|独立站|whatsapp|unknown|customer|contact|client|guest|user|buyer)$/i;
  const NAME_COPY_SVG = '<svg class="crm2-np-svg" viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';

  function cleanLatinNameTokens(raw) {
    const str = String(raw || '').trim();
    if (!str) return [];
    if (str.includes('@') || str.includes('***') || str.includes('[已脱敏') || /尾号|未命名|独立站/.test(str)) return [];
    if (/\d/.test(str)) return [];
    if (!/[A-Za-zÀ-ÖØ-öø-ÿ]/.test(str)) return [];
    // Strip decorative symbols/emoji while preserving Latin diacritics, hyphens, apostrophes and spaces.
    const cleaned = str.replace(/[^A-Za-zÀ-ÖØ-öø-ÿ'\-.\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!cleaned) return [];
    let tokens = cleaned.split(' ')
      .map((t) => t.replace(/^['.\-]+|['\-]+$/g, ''))
      .filter((t) => /[A-Za-zÀ-ÖØ-öø-ÿ]/.test(t));
    if (!tokens.length) return [];
    if (tokens.length === 1 && NAME_PLACEHOLDER_RE.test(tokens[0])) return [];
    // Deduplicate accidental doubled full names from checkout forms (e.g. "Jason Theriot Jason Theriot").
    if (tokens.length >= 2 && tokens.length % 2 === 0) {
      const half = tokens.length / 2;
      const sameHalf = tokens.slice(0, half).every((t, idx) => t.toLowerCase() === tokens[half + idx].toLowerCase());
      if (sameHalf) tokens = tokens.slice(0, half);
    }
    if (tokens.length >= 2 && NAME_TITLE_PREFIX_RE.test(tokens[0])) {
      tokens = tokens.slice(1);
    }
    return tokens;
  }

  function splitWesternName(raw) {
    const tokens = cleanLatinNameTokens(raw);
    if (!tokens.length) return { first: '', last: '' };
    if (tokens.length === 1) return { first: tokens[0], last: '' };
    return { first: tokens[0], last: tokens.slice(1).join(' ') };
  }

  // Resolves separated First Name (名) & Last Name (姓) for Western/Hispanic names.
  // Priority (owner decision): 1) split current display/alias name first (e.g. "Paco Duran" -> Paco / Duran),
  // 2) preserve exact storefront firstName/lastName when no distinct alias overrides it or when displayName is non-name.
  function resolveCustomerNameParts(c) {
    if (!c || typeof c !== 'object') return { first: '', last: '', storeFirst: '', storeLast: '' };
    const dbFirst = cleanLatinNameTokens(c.firstName).join(' ');
    const dbLast = cleanLatinNameTokens(c.lastName).join(' ');
    const aliasRaw = String(c.myProfile?.aliasName || c.aliasName || '').trim();
    const primaryRaw = String(aliasRaw || c.displayName || c.name || '').trim();
    const primaryTokens = cleanLatinNameTokens(primaryRaw);
    const primarySplit = splitWesternName(primaryRaw);
    const dbFullNorm = [dbFirst, dbLast].filter(Boolean).join(' ').toLowerCase();
    const primaryNorm = primaryTokens.join(' ').toLowerCase();

    let first = '';
    let last = '';
    if (primarySplit.first) {
      if (!aliasRaw && dbFirst && dbFullNorm && primaryNorm === dbFullNorm) {
        first = dbFirst;
        last = dbLast;
      } else {
        first = primarySplit.first;
        last = primarySplit.last;
      }
    } else if (dbFirst || dbLast) {
      first = dbFirst;
      last = dbLast;
    }

    const storeDiffers = Boolean(
      dbFirst && first && (dbFirst.toLowerCase() !== first.toLowerCase() || (dbLast && dbLast.toLowerCase() !== last.toLowerCase()))
    );
    return {
      first,
      last,
      storeFirst: storeDiffers ? dbFirst : '',
      storeLast: storeDiffers ? dbLast : '',
    };
  }

  function namePartsHtml(c, variant = 'list') {
    const p = resolveCustomerNameParts(c);
    if (!p.first && !p.last) return '';
    const isSm = variant === 'list';
    const isHero = variant === 'hero';
    const firstHtml = p.first
      ? `<button type="button" class="crm2-fname-copy-btn${isSm ? ' is-sm' : ''}" data-crm2-copy="${esc(p.first)}" data-crm2-copy-msg="${esc(`已复制客户名：${p.first}`)}" title="${esc(`点击直接复制客户名（First Name）：${p.first}`)}"><em class="crm2-np-tag is-first">名</em><span class="crm2-np-val">${esc(p.first)}</span>${NAME_COPY_SVG}${isHero ? '<span class="crm2-np-copy-txt">复制名</span>' : ''}</button>`
      : '';
    const lastHtml = p.last
      ? (isSm
          ? `<span class="crm2-lname-pill is-sm" title="${esc(`姓氏（Last Name）：${p.last}`)}"><em class="crm2-np-tag is-last">姓</em><span class="crm2-np-val">${esc(p.last)}</span></span>`
          : `<button type="button" class="crm2-lname-pill is-copyable" data-crm2-copy="${esc(p.last)}" data-crm2-copy-msg="${esc(`已复制客户姓：${p.last}`)}" title="${esc(`姓氏（Last Name）：${p.last} · 点击可复制`)}"><em class="crm2-np-tag is-last">姓</em><span class="crm2-np-val">${esc(p.last)}</span></button>`)
      : (isHero ? '<span class="crm2-lname-pill is-empty" title="暂未采集到姓氏"><em class="crm2-np-tag is-last">姓</em><span class="crm2-np-val">—</span></span>' : '');
    return `<div class="crm2-name-parts is-${esc(variant)}" data-crm2-name-parts="${esc(variant)}">${firstHtml}${lastHtml}</div>`;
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

  function formatFingerprintAttribution(fp) {
    const raw = fp?.attribution;
    const norm = fp?.attributionNorm || raw?._norm || null;
    if (!raw && !norm) return '';
    const ch = norm?.channel || '';
    const src = norm?.source || raw?.source || raw?.lastTouchSource || raw?.firstTouchSource || raw?.utmSource || '';
    const med = norm?.medium || raw?.medium || raw?.utmMedium || '';
    const pl = norm?.placement || raw?.placement || '';
    const camp = norm?.campaign || raw?.campaign || raw?.utmCampaign || '';
    const cr = norm?.creative || raw?.creative || raw?.adName || raw?.utmContent || '';
    const parts = [];
    if (ch) parts.push(`来源 ${ch}${src && src !== ch ? ` (${src}${med ? '/' + med : ''})` : (med ? ` (${med})` : '')}`);
    else if (src) parts.push(`来源 ${src}${med ? ` (${med})` : ''}`);
    else if (med) parts.push(`媒介 ${med}`);
    if (raw?.firstTouchSource && raw?.lastTouchSource && raw.firstTouchSource !== raw.lastTouchSource) {
      parts.push(`首/末触 ${raw.firstTouchSource} → ${raw.lastTouchSource}`);
    }
    if (pl) parts.push(`版位 ${pl}`);
    if (camp) parts.push(`系列 ${camp}`);
    if (cr) parts.push(`创意 ${cr}`);
    if (!parts.length) return '';
    return `<div class="crm2-muted">广告归因：${esc(parts.join(' · '))}</div>`;
  }

  async function openWhatsAppForCustomer(c) {
    const phone = c?.primaryPhone || (Array.isArray(c?.phones) && c.phones[0]) || '';
    if (!phone && !c?.id) {
      showMsg('该客户暂未留手机号，无法发起 WhatsApp 会话');
      return;
    }
    closeProfile();
    const domain = (Array.isArray(c.storeDomains) && c.storeDomains[0]) || (Array.isArray(c.stores) && c.stores[0]?.storeDomain) || '';
    const fpWithAttr = Array.isArray(c.fingerprints)
      ? (c.fingerprints.find((f) => f?.attributionNorm?.channel) || c.fingerprints.find((f) => f?.attribution))
      : null;
    const attr = c.attribution || fpWithAttr?.attributionNorm || fpWithAttr?.attribution || null;
    const srcVal = c.sourceChannel || attr?.channel || attr?.source || attr?.lastTouchSource || attr?.firstTouchSource || attr?.utmSource || '';

    if (typeof window.WA_OPEN_CRM_WA_TARGET === 'function') {
      const localMatch = typeof window.WA_FIND_LOCAL_CUSTOMER === 'function' ? window.WA_FIND_LOCAL_CUSTOMER(c) : null;
      if (localMatch && window.WA_OPEN_CRM_WA_TARGET({
        customerId: c.id || localMatch._crmId || '',
        waChat: localMatch.waChat || '',
        phone: localMatch.phone || phone,
        email: localMatch.email || c.primaryEmail || '',
        name: localMatch.name || c.name || '',
        storeDomain: domain,
        source: srcVal,
      })) {
        return;
      }
      if (isPiiMasked() && c?.id) {
        try {
          const res = await api(`/api/crm/customers/${encodeURIComponent(c.id)}/wa-target`, { method: 'POST', body: {} });
          if (res?.waChat && window.WA_OPEN_CRM_WA_TARGET({
            customerId: c.id,
            waChat: res.waChat,
            phone: res.phone || phone,
            email: res.email || c.primaryEmail || '',
            name: res.name || c.name || '',
            storeDomain: domain,
            source: srcVal,
          })) {
            return;
          }
          showMsg('该客户暂未留手机号，无法发起 WhatsApp 会话');
          return;
        } catch (err) {
          showMsg(err?.message || '无法发起 WhatsApp 会话');
          return;
        }
      }
    }

    if (!phone) {
      showMsg('该客户暂未留手机号，无法发起 WhatsApp 会话');
      return;
    }
    const params = new URLSearchParams({ phone });
    if (c.name) params.set('name', c.name);
    const email = c.primaryEmail || (Array.isArray(c.emails) && c.emails[0]) || '';
    if (email) params.set('email', email);
    if (domain) params.set('store', domain);
    if (srcVal) params.set('source', srcVal);
    if (attr?.medium) params.set('medium', attr.medium);
    if (attr?.placement) params.set('placement', attr.placement);
    const campVal = attr?.campaign || attr?.utmCampaign || '';
    if (campVal) params.set('campaign', campVal);
    const adVal = attr?.creative || attr?.adName || attr?.utmContent || '';
    if (adVal) params.set('ad', adVal);
    const addr = c.address && typeof c.address === 'object' ? c.address : null;
    if (addr?.country) params.set('country', addr.country);
    if (addr?.state) params.set('state', addr.state);
    if (addr?.city) params.set('city', addr.city);
    if (c.addressLine || addr?.address1) params.set('address', c.addressLine || addr.address1);
    if (Array.isArray(c.orders) && c.orders.length > 0) {
      const latestAb = c.orders.find((o) => o.recordKind === 'abandoned' && !o.convertedOrderId);
      const latestOrd = latestAb || c.orders[0];
      if (latestOrd?.orderNumber) {
        params.set('order', latestOrd.orderNumber);
        if (latestOrd.amount) params.set('amount', String(latestOrd.amount));
        if (latestOrd.currency) params.set('currency', String(latestOrd.currency));
        params.set('event', latestOrd.recordKind === 'abandoned' ? 'abandoned_checkout' : (latestOrd.orderStatus === 'paid' ? 'order_paid' : 'order_created'));
      }
    }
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
    // Agent topbar indicator when temporary supervisor plaintext unlock is active
    const agentTopHost = document.querySelector('#app-shell .top-actions');
    if (agentTopHost && state.user?.role === 'agent') {
      let unlockEl = agentTopHost.querySelector('[data-crm2-pii-unlock-pill]');
      const untilIso = state.piiStatus?.tempUnlockUntil || null;
      const remMs = untilIso ? (Date.parse(untilIso) - Date.now()) : 0;
      if (untilIso && remMs > 0) {
        if (!unlockEl) {
          unlockEl = document.createElement('span');
          unlockEl.className = 'crm2-pii-unlock-pill';
          unlockEl.dataset.crm2PiiUnlockPill = '1';
          agentTopHost.prepend(unlockEl);
        }
        const remMins = Math.max(1, Math.ceil(remMs / 60000));
        unlockEl.hidden = false;
        unlockEl.title = `主管临时明文查看授权生效中，到期时间：${fmtTime(untilIso)}（到期自动恢复脱敏）`;
        unlockEl.textContent = `临时明文授权 · 剩余 ${remMins} 分`;
      } else if (unlockEl) {
        unlockEl.hidden = true;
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

  function parseMs(iso) {
    if (!iso) return 0;
    const t = Date.parse(iso);
    return Number.isNaN(t) ? 0 : t;
  }

  function hasSignal(c, sig) {
    const badges = c.badges || [];
    if (sig === 'logistics_alert') return badges.some((b) => b.kind === 'exception' || b.kind === 'expired') || c.latestFulfillmentStatus === 'exception' || c.latestFulfillmentStatus === 'expired';
    if (sig === 'abandoned_todo') return badges.some((b) => b.kind === 'abandoned') || Number(c.activeAbandonedCount || 0) > 0 && Number(c.activeTodoCount || 0) > 0;
    if (sig === 'has_cart') return Number(c.cartCount || (c.cartItems || []).length) > 0;
    if (sig === 'cross_store') return Boolean(c.isCrossStore);
    if (sig === 'delivered_repurchase') return badges.some((b) => b.kind === 'repurchase') || (c.tags || []).some((t) => String(t).includes('待复购'));
    if (sig === 'converted') return c.customerStatus === 'converted';
    return true;
  }

  function matchLocalQuery(c, tokens) {
    if (!tokens.length) return true;
    const hay = [
      c.name,
      ...(c.phones || []),
      c.primaryPhone,
      ...(c.emails || []),
      c.primaryEmail,
      ...(c.storeIds || []),
      ...(c.storeDomains || []),
      c.mediaBuyerLabel,
      ...(c.tags || []),
      c.notes,
      c.tier,
      c.addressLine,
      c.postalCode,
      c.latestOrderNumber,
      ...(c.followedProducts || []).map((x) => x.title),
      ...(c.viewedProducts || []).map((x) => x.title),
      ...(c.cartItems || []).map((x) => x.title),
      ...(c.purchasedProducts || []).map((x) => x.title),
    ].filter(Boolean).join(' ').toLowerCase();
    return tokens.every((tk) => hay.includes(tk));
  }

  function applyLocalFiltersAndSort(resetPage = false) {
    if (resetPage) state.page = 1;
    const pool = state.allCustomers || [];
    const tokens = String(state.q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    const useServerIds = state.q && state.serverQueryKey === state.q && state.serverQueryIds instanceof Set;

    let list = pool.filter((c) => {
      if (state.storeId && !(c.storeIds || []).includes(state.storeId)) return false;
      if (state.channel === 'whatsapp' && !(c.phones || []).length) return false;
      if (state.channel === 'email_only' && !c.isEmailOnly) return false;
      if (state.initiationFilter && state.initiationFilter !== 'all' && !matchesInitiationFilter(c, state.initiationFilter)) return false;
      if (state.tier && state.tier !== 'all') {
        const effTier = normTier(c.tier);
        if (effTier !== (state.tier === 'none' ? 'D' : state.tier)) return false;
      }
      if (state.customerStatus && state.customerStatus !== 'all') {
        if (state.customerStatus === 'none' ? Boolean(c.customerStatus) : c.customerStatus !== state.customerStatus) return false;
      }
      if (state.filter && state.filter !== 'all' && !hasSignal(c, state.filter)) return false;
      if (tokens.length) {
        const hitLocal = matchLocalQuery(c, tokens);
        const hitServer = useServerIds && state.serverQueryIds.has(c.id);
        if (!hitLocal && !hitServer) return false;
      }
      return true;
    });

    const sortKey = state.sort || 'default';
    list.sort((a, b) => {
      if (sortKey === 'tier_asc') return (RANK_ORDER[a.tier || ''] ?? 5) - (RANK_ORDER[b.tier || ''] ?? 5) || (Number(b.totalSpent) || 0) - (Number(a.totalSpent) || 0) || parseMs(b.updatedAt) - parseMs(a.updatedAt);
      if (sortKey === 'tier_desc') return (RANK_ORDER[b.tier || ''] ?? 5) - (RANK_ORDER[a.tier || ''] ?? 5) || parseMs(b.updatedAt) - parseMs(a.updatedAt);
      if (sortKey === 'spent_desc') return (Number(b.totalSpent) || 0) - (Number(a.totalSpent) || 0) || (b.paidCount || 0) - (a.paidCount || 0);
      if (sortKey === 'spent_asc') return (Number(a.totalSpent) || 0) - (Number(b.totalSpent) || 0);
      if (sortKey === 'cart_desc') return (Number(b.potentialAmount) || Number(b.abandonedAmount) || Number(b.cartAmount) || 0) - (Number(a.potentialAmount) || Number(a.abandonedAmount) || Number(a.cartAmount) || 0) || (Number(b.totalSpent) || 0) - (Number(a.totalSpent) || 0);
      if (sortKey === 'cart_asc') return (Number(a.potentialAmount) || Number(a.abandonedAmount) || Number(a.cartAmount) || 0) - (Number(b.potentialAmount) || Number(b.abandonedAmount) || Number(b.cartAmount) || 0);
      if (sortKey === 'orders_desc') return (b.paidCount || 0) - (a.paidCount || 0) || (Number(b.totalSpent) || 0) - (Number(a.totalSpent) || 0);
      if (sortKey === 'last_visit_desc') return parseMs(b.lastVisitedAt || b.firstVisitedAt) - parseMs(a.lastVisitedAt || a.firstVisitedAt);
      if (sortKey === 'first_visit_desc') return parseMs(b.firstVisitedAt) - parseMs(a.firstVisitedAt);
      if (sortKey === 'first_visit_asc') return parseMs(a.firstVisitedAt) - parseMs(b.firstVisitedAt);
      if (sortKey === 'last_contact_desc') return parseMs(b.lastContactAt) - parseMs(a.lastContactAt);
      if (sortKey === 'name_asc') return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
      if (sortKey === 'name_desc') return String(b.name || '').localeCompare(String(a.name || ''), 'zh-CN');
      return (a.pinRank ?? 3) - (b.pinRank ?? 3) || parseMs(b.updatedAt) - parseMs(a.updatedAt);
    });

    state.customers = list;
    const totalPages = Math.max(1, Math.ceil(list.length / state.pageSize));
    if (state.page > totalPages) state.page = totalPages;

    const validIds = new Set(pool.map((x) => x.id));
    for (const id of [...state.selectedIds]) {
      if (!validIds.has(id)) state.selectedIds.delete(id);
    }
    renderFacetCounts();
    renderActiveFilterPills();
    renderBatchToolbarState();
    renderUnifiedCustomerTables();
    updateDrawerNav();
  }

  async function syncServerQueryFallback(queryStr) {
    const q = String(queryStr || '').trim();
    if (!q || (!q.includes('#') && !q.includes('@') && !/\d{3,}/.test(q))) {
      state.serverQueryKey = '';
      state.serverQueryIds = null;
      if (state.blockedPiiSearch) {
        state.blockedPiiSearch = false;
        renderUnifiedCustomerTables();
      }
      return;
    }
    try {
      const res = await api(`/api/crm/customers?q=${encodeURIComponent(q)}`);
      if (state.q !== q) return;
      state.serverQueryKey = q;
      state.serverQueryIds = new Set((res.items || []).map((x) => x.id));
      state.blockedPiiSearch = Boolean(res.blockedPiiSearch);
      applyLocalFiltersAndSort(false);
    } catch {}
  }

  // Single-source-of-truth grade index (tier & customerStatus) synced with agent inbox UI
  let gradeIdx = { byId: new Map(), byWaChat: new Map(), byDigits: new Map(), byEmail: new Map(), byLegacy: new Map() };
  let lastGradeSig = '';

  function crmCustomerIsPr(info) {
    if (!info || typeof info !== 'object') return false;
    if (String(info.regionHint || info._regionHint || '').trim().toUpperCase() === 'PR') return true;
    const rawLang = String(info.language || info.crmLanguage || '').trim().toLowerCase();
    if (/^es-pr\b|波多黎各|puerto\s*rico/.test(rawLang)) return true;
    const phones = [info.primaryPhone, info.phone, ...(Array.isArray(info.phones) ? info.phones : [])];
    for (const p of phones) {
      const d = phoneDigitsOf(p);
      if (/^1(?:787|939)\d{7}$/.test(d) || /^(?:787|939)\d{7}$/.test(d)) return true;
    }
    const addr = info.address && typeof info.address === 'object' ? info.address : null;
    const country = String(addr?.country || addr?.country_code || info.country || '').trim().toUpperCase();
    if (country === 'PR' || /PUERTO\s*RICO|波多黎各/.test(country)) return true;
    const st = String(addr?.state || addr?.province || addr?.province_code || info.state || '').trim().toUpperCase();
    if (st === 'PR' || /PUERTO\s*RICO|波多黎各/.test(st)) return true;
    const zip = String(addr?.zip || addr?.postal_code || info.postalCode || info.zip || '').trim();
    if (/^00[6-9]\d{2}(?:-\d{4})?$/.test(zip)) return true;
    return false;
  }

  function rebuildGradeIndex(notify = true) {
    const byId = new Map();
    const byWaChat = new Map();
    const byDigits = new Map();
    const byEmail = new Map();
    const byLegacy = new Map();
    const sigParts = [];
    for (const c of state.allCustomers || []) {
      if (!c || !c.id) continue;
      const entry = {
        id: c.id,
        tier: normTier(c.tier),
        customerStatus: STATUS_DEFS.some(([id]) => id === c.customerStatus) ? c.customerStatus : '',
        coAgents: Array.isArray(c.coAgents) ? c.coAgents : [],
        initiation: c.initiation || null,
        isPr: crmCustomerIsPr(c),
        crmLanguage: String(c.language || '').trim(),
      };
      byId.set(c.id, entry);
      sigParts.push(`${c.id}:${entry.tier}:${entry.customerStatus}:${entry.initiation?.channel || ''}:${entry.isPr ? 'PR' : ''}:${entry.crmLanguage}:${entry.coAgents.map((a) => a.siteId).join(',')}`);
      for (const p of [c.primaryPhone, ...(c.phones || [])]) {
        const d = phoneDigitsOf(p);
        if (d.length >= 7) byDigits.set(d, entry);
      }
      for (const em of [c.primaryEmail, ...(c.emails || [])]) {
        const clean = String(em || '').trim().toLowerCase();
        if (clean) byEmail.set(clean, entry);
      }
      if (c.legacyCustomerId) {
        byLegacy.set(String(c.legacyCustomerId), entry);
        if (c.legacySite) byLegacy.set(`${c.legacySite}:${c.legacyCustomerId}`, entry);
      }
      for (const w of c.waTouchpoints || []) {
        if (w?.waChatId) byWaChat.set(String(w.waChatId).trim(), entry);
        if (w?.legacyCustomerId) {
          byLegacy.set(String(w.legacyCustomerId), entry);
          if (w.siteId) byLegacy.set(`${w.siteId}:${w.legacyCustomerId}`, entry);
        }
      }
      for (const lid of c.waLids || []) {
        const cleanLid = String(lid || '').trim();
        if (cleanLid) byWaChat.set(cleanLid, entry);
      }
    }
    gradeIdx = { byId, byWaChat, byDigits, byEmail, byLegacy };
    const sig = sigParts.join('|');
    if (notify && state.customersLoaded && sig !== lastGradeSig) {
      lastGradeSig = sig;
      try { window.dispatchEvent(new CustomEvent('wa-crm-grades-updated')); } catch {}
    } else if (!lastGradeSig && state.customersLoaded) {
      lastGradeSig = sig;
    }
  }

  function getGradeByIdentity(identity) {
    if (!state.customersLoaded || !identity || typeof identity !== 'object') return null;
    if (identity.isGroup || identity.chatType === 'group') return null;
    const directCid = String(identity._crmId || identity.crmId || '').trim();
    if (directCid && gradeIdx.byId.has(directCid)) return gradeIdx.byId.get(directCid);
    const waChat = String(identity.waChat || '').trim();
    if (waChat && /@(g\.us|broadcast)$/i.test(waChat)) return null;
    if (waChat && gradeIdx.byWaChat.has(waChat)) return gradeIdx.byWaChat.get(waChat);
    const rawPhone = String(identity.phone || identity.primaryPhone || '').trim();
    if (rawPhone) {
      const d = phoneDigitsOf(rawPhone);
      if (d.length >= 7 && gradeIdx.byDigits.has(d)) return gradeIdx.byDigits.get(d);
    }
    if (waChat && !waChat.endsWith('@lid') && !/^wac_[a-f0-9]{24}$/i.test(waChat)) {
      const d = phoneDigitsOf(waChat.split('@')[0]);
      if (d.length >= 7 && gradeIdx.byDigits.has(d)) return gradeIdx.byDigits.get(d);
    }
    const rawEmail = String(identity.email || identity.primaryEmail || '').trim().toLowerCase();
    if (rawEmail && gradeIdx.byEmail.has(rawEmail)) return gradeIdx.byEmail.get(rawEmail);
    const lid = String(identity.id || identity.legacyId || identity.customerId || '').trim();
    const mySite = String(state.user?.site || '').trim();
    if (lid) {
      if (mySite && gradeIdx.byLegacy.has(`${mySite}:${lid}`)) return gradeIdx.byLegacy.get(`${mySite}:${lid}`);
      if (gradeIdx.byLegacy.has(lid)) return gradeIdx.byLegacy.get(lid);
    }
    return null;
  }

  async function syncGradeFromChat(identity, patch = {}) {
    if (!state.ready || !identity || typeof identity !== 'object') return { ok: false, skipped: true };
    if (identity.isGroup || /@(g\.us|broadcast)$/i.test(String(identity.waChat || ''))) return { ok: false, skipped: true };
    const body = {};
    if (patch.tier !== undefined) body.tier = normTier(patch.tier);
    if (patch.customerStatus !== undefined) {
      body.customerStatus = STATUS_DEFS.some(([id]) => id === patch.customerStatus) ? patch.customerStatus : '';
    }
    if (!Object.keys(body).length) return { ok: false, skipped: true };

    const hit = getGradeByIdentity(identity);
    let targetId = hit?.id || '';
    const cachedItem = targetId ? state.allCustomers.find((x) => x.id === targetId) : null;
    const prevTier = cachedItem?.tier;
    const prevStatus = cachedItem?.customerStatus;

    // Optimistic cache update so inbox & customer list stay locked in sync immediately
    if (cachedItem) {
      if (body.tier !== undefined) cachedItem.tier = body.tier;
      if (body.customerStatus !== undefined) {
        cachedItem.customerStatus = body.customerStatus || ((cachedItem.paidCount || 0) > 0 ? 'converted' : (cachedItem.activeAbandonedCount || 0) > 0 ? 'abandoned' : '');
      }
      if (state.detail && state.detail.id === targetId) {
        if (body.tier !== undefined) state.detail.tier = cachedItem.tier;
        if (body.customerStatus !== undefined) state.detail.customerStatus = cachedItem.customerStatus;
      }
      rebuildGradeIndex(true);
      applyLocalFiltersAndSort(false);
    }

    try {
      const phone = String(identity.phone || '').trim();
      const email = String(identity.email || '').trim();
      const legacyId = String(identity.id || '').trim();
      if (!targetId) {
        const found = await lookupByIdentity({ phone, email, legacyId });
        if (found?.id) targetId = found.id;
      }
      if (!targetId && (phone || email)) {
        const jumped = await api('/api/crm/customers/resolve-jump', {
          method: 'POST',
          body: { phone, email, name: String(identity.name || '').trim() || phone || email },
        });
        if (jumped?.customerId) targetId = jumped.customerId;
      }
      if (!targetId) return { ok: false, skipped: true };

      const res = await api(`/api/crm/customers/${encodeURIComponent(targetId)}`, {
        method: 'PATCH',
        body,
      });
      if (res?.customer) {
        const item = state.allCustomers.find((x) => x.id === targetId);
        if (item) {
          item.tier = normTier(res.customer.tier);
          item.customerStatus = res.customer.customerStatus || '';
        } else {
          await loadCustomers(false);
        }
        if (state.detail && state.detail.id === targetId) {
          state.detail = res.customer;
          if (state.drawerOpen) renderProfileDetail();
        }
        rebuildGradeIndex(true);
        applyLocalFiltersAndSort(false);
      }
      if (body.tier !== undefined) loadNotifications('pending');
      return { ok: true, customerId: targetId, customer: res?.customer || null };
    } catch (err) {
      if (cachedItem) {
        if (body.tier !== undefined) cachedItem.tier = prevTier;
        if (body.customerStatus !== undefined) cachedItem.customerStatus = prevStatus;
        rebuildGradeIndex(true);
        applyLocalFiltersAndSort(false);
      }
      throw err;
    }
  }

  async function loadCustomers(preferRefreshDetail = false) {
    try {
      const res = await api('/api/crm/customers?filter=all');
      state.allCustomers = res.items || [];
      state.customersLoaded = true;
      rebuildGradeIndex(true);
      applyLocalFiltersAndSort(false);
      if (state.q) syncServerQueryFallback(state.q);
      if (preferRefreshDetail && state.drawerOpen && state.selectedId) {
        await loadProfileDetail(state.selectedId);
      }
    } catch (err) {
      renderUnifiedCustomerTables(err.message);
    }
  }

  function isSupervisorOrAdmin() {
    return state.user?.role === 'admin' || state.user?.role === 'supervisor';
  }

  function isPiiMasked() {
    return Boolean(!isSupervisorOrAdmin() && state.piiStatus?.masked);
  }

  function isCrossIsolated() {
    return Boolean(!isSupervisorOrAdmin() && state.piiStatus?.crossIsolated);
  }

  function agentOptionList() {
    const map = new Map();
    for (const u of state.userBindings || []) {
      const uname = String(u.username || '').trim().toLowerCase();
      if (!uname || u.disabled) continue;
      map.set(uname, { username: uname, name: u.name || uname, site: u.site || uname });
    }
    if (map.size === 0) {
      for (const s of state.stores || []) {
        const key = String(s.assignedSite || s.mediaBuyer || '').trim().toLowerCase();
        if (!key || map.has(key)) continue;
        map.set(key, { username: key, name: s.mediaBuyerLabel || key, site: key });
      }
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  function phoneDigitsOf(raw) {
    return String(raw || '').replace(/\D/g, '');
  }

  function findCustomerByPhone(phone) {
    const digits = phoneDigitsOf(phone);
    if (digits.length < 5) return null;
    for (const c of state.allCustomers || []) {
      const list = [c.primaryPhone, ...(c.phones || [])].filter(Boolean);
      if (list.some((p) => phoneDigitsOf(p) === digits)) return c;
    }
    return null;
  }

  // ---- Bell Notification Center (direct store-routed reactive event feed, zero broadcast) ----
  function updateBellBadges() {
    const pendingN = Number(state.notifPendingCount || 0);
    const appBadge = document.getElementById('header-tasks');
    if (appBadge) {
      const raw = String(appBadge.textContent || '').trim();
      if (raw !== String(appBadge.dataset.crm2Rendered ?? '')) {
        appBadge.dataset.crm2Base = String(Math.max(0, Number(raw) || 0));
      }
      const base = Number(appBadge.dataset.crm2Base || 0);
      const total = base + pendingN;
      const nextStr = total > 0 ? String(total) : '';
      appBadge.dataset.crm2Rendered = nextStr;
      appBadge.textContent = nextStr;
      appBadge.hidden = total <= 0;
      const appBell = appBadge.closest('.fid-notify');
      if (appBell) {
        appBell.title = pendingN > 0 ? `通知中心：${pendingN} 条未读动态通知 · ${base} 条跟进待办` : '通知中心 / 跟进待办';
        appBell.setAttribute('aria-label', appBell.title);
      }
    }
    document.querySelectorAll('[data-crm2-bell-count]').forEach((el) => {
      el.textContent = pendingN > 0 ? (pendingN > 99 ? '99+' : String(pendingN)) : '';
      el.hidden = pendingN <= 0;
    });
  }

  async function loadNotifications(status = 'pending') {
    if (!state.ready) return;
    try {
      const res = await api(`/api/crm/notifications?status=${encodeURIComponent(status)}&limit=60`);
      state.notifPendingCount = Number(res.pendingCount || 0);
      if (status === 'pending') state.notifications = res.items || [];
      else state.notifHistory = res.items || [];
      updateBellBadges();
      if (state.notifOpen) renderBellPopover();
    } catch {}
  }

  function closeBellPopover() {
    state.notifOpen = false;
    const pop = document.getElementById('crm2-bell-popover');
    if (pop) pop.hidden = true;
  }

  function toggleBellPopover(anchorEl) {
    const pop = document.getElementById('crm2-bell-popover');
    if (state.notifOpen && pop && !pop.hidden && state.notifAnchor === anchorEl) {
      closeBellPopover();
      return;
    }
    closeInlinePopovers();
    state.notifOpen = true;
    state.notifAnchor = anchorEl;
    renderBellPopover();
    loadNotifications(state.notifTab);
  }

  async function actOnNotification(id, action, btnEl) {
    if (btnEl) btnEl.disabled = true;
    try {
      const res = await api(`/api/crm/notifications/${encodeURIComponent(id)}/action`, {
        method: 'POST',
        body: { action },
      });
      if (res.alreadyResolved) {
        showMsg('该动态已处理');
      } else if (action === 'read') {
        showMsg('已标记已读');
      } else if (action === 'dismiss') {
        showMsg('已忽略该提醒');
      } else if (action === 'approve') {
        showMsg(res.upgraded ? `已确认升级：${res.upgraded.fromTier} → ${res.upgraded.toTier} 级` : '已确认通知');
      }
      await Promise.all([
        loadNotifications('pending'),
        state.notifTab === 'all' ? loadNotifications('all') : Promise.resolve(),
        action === 'approve' ? loadCustomers(state.drawerOpen) : Promise.resolve(),
        action === 'approve' && isSupervisorOrAdmin() && document.querySelector('[data-crm2-master-dashboard]')
          ? loadMasterAnalytics(state.analyticsRange, false)
          : Promise.resolve(),
      ]);
    } catch (err) {
      showMsg(`操作失败：${err.message}`);
      if (btnEl) btnEl.disabled = false;
    }
  }

  function repositionBellPopover() {
    const pop = document.getElementById('crm2-bell-popover');
    if (!state.notifOpen || !pop || pop.hidden || !state.notifAnchor || !state.notifAnchor.isConnected) return;
    const w = Math.min(392, window.innerWidth - 20);
    pop.style.width = `${w}px`;
    positionPopover(pop, state.notifAnchor, w, 420);
  }
  window.addEventListener('resize', repositionBellPopover, { passive: true });

  function renderBellPopover() {
    let pop = document.getElementById('crm2-bell-popover');
    if (!pop) {
      pop = document.createElement('div');
      pop.id = 'crm2-bell-popover';
      pop.className = 'crm2-bell-pop';
      pop.setAttribute('role', 'dialog');
      pop.setAttribute('aria-label', '通知中心');
      document.body.appendChild(pop);
    }
    const list = state.notifTab === 'all' ? state.notifHistory : state.notifications;
    const isSup = isSupervisorOrAdmin();
    const statusZh = { pending: '未读', approved: '已确认', dismissed: '已忽略', read: '已读' };
    const rowsHtml = list.length
      ? list.map((n) => {
          const p = n.payload || {};
          const curT = normTier(p.fromTier || p.currentTier);
          const propT = normTier(p.toTier || p.proposedTier);
          const scopeTag = n.targetOwner
            ? `<span class="crm2-ntf-scope is-owned" title="按事件发生站点定向推送">${isSup ? `路由：${esc(n.targetOwner)}` : '本站'}</span>`
            : '<span class="crm2-ntf-scope is-sup" title="未绑定客服的站点事件，仅主管可见">仅主管</span>';
          const isPending = n.status === 'pending';
          const isUpgradeFeed = n.kind === 'tier_auto_upgraded' || n.kind === 'tier_upgrade_suggestion';
          const isLogisticsEx = n.kind === 'logistics_exception';
          const isLogisticsExp = n.kind === 'logistics_expired';
          const isLogisticsDeliv = n.kind === 'logistics_delivered';
          const isLogisticsFeed = isLogisticsEx || isLogisticsExp || isLogisticsDeliv;
          const alertPill = isLogisticsFeed
            ? `<span class="crm2-ntf-alert ${isLogisticsEx ? 'is-exception' : (isLogisticsExp ? 'is-expired' : 'is-delivered')}">${esc(isLogisticsDeliv ? (p.severityLabel || '已妥投') : (p.isEscalation ? (p.severityLabel || '退运升级') : (p.severityLabel || (isLogisticsEx ? '物流异常' : '物流超时'))))}</span>`
            : '';
          const upgradeLine = isUpgradeFeed
            ? `<div class="crm2-ntf-ranks">${rankBadgeHtml(curT, 'xs')}<span class="crm2-ntf-arrow">→</span>${rankBadgeHtml(propT, 'xs')}<strong>${esc(n.customerName || p.customerName || '客户')}</strong>${n.kind === 'tier_auto_upgraded' ? '<span class="crm2-ntf-auto">已自动</span>' : ''}${scopeTag}</div>`
            : `<div class="crm2-ntf-ranks">${rankBadgeHtml(propT, 'xs')}${alertPill}<strong>${esc(n.customerName || p.customerName || n.title || '客户')}</strong>${scopeTag}</div>`;
          const openTabTarget = n.kind === 'email_inbound' ? 'email' : (isLogisticsFeed ? 'orders' : '');
          const openBtnLabel = n.kind === 'email_inbound' ? '看邮件' : (isLogisticsFeed ? '查物流' : '档案');
          const opsHtml = isPending
            ? `<div class="crm2-ntf-ops">
                <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary" data-crm2-ntf-act="read" data-id="${esc(n.id)}">知道了</button>
                ${n.customerId ? `<button type="button" class="crm2-btn crm2-btn-sm crm2-btn-ghost" data-crm2-ntf-open="${esc(n.customerId)}" data-crm2-ntf-tab-target="${openTabTarget}">${openBtnLabel}</button>` : ''}
              </div>`
            : `<div class="crm2-ntf-done"><span>${esc(statusZh[n.status] || n.status)}${n.resolvedBy ? ` · ${esc(n.resolvedBy)}` : ''}</span>${n.customerId ? `<button type="button" class="crm2-btn crm2-btn-sm crm2-btn-ghost" data-crm2-ntf-open="${esc(n.customerId)}" data-crm2-ntf-tab-target="${openTabTarget}">${openBtnLabel}</button>` : ''}</div>`;
          const itemToneCls = isLogisticsEx ? ' is-logistics-exception' : (isLogisticsExp ? ' is-logistics-expired' : (isLogisticsDeliv ? ' is-logistics-delivered' : ''));
          return `<article class="crm2-ntf-item${isPending ? ' is-pending' : ' is-done'}${itemToneCls}">
            <div class="crm2-ntf-top">
              ${upgradeLine}
              <time title="${esc(fmtTime(n.updatedAt || n.createdAt))}">${esc(fmtRelShort(n.updatedAt || n.createdAt))}</time>
            </div>
            <div class="crm2-ntf-reason">${esc(p.reason || n.detail || '')}${p.storeDomain ? ` <span class="crm2-ntf-dom">${esc(p.storeDomain)}</span>` : ''}</div>
            ${opsHtml}
          </article>`;
        }).join('')
      : `<div class="crm2-ntf-empty">${state.notifTab === 'pending' ? '当前没有未读的站点客户动态' : '暂无历史通知记录'}</div>`;

    pop.innerHTML = `
      <div class="crm2-bell-head">
        <div><strong>通知中心</strong><small>按独立站定向推送 · 零广播</small></div>
        <div class="crm2-bell-tabs" role="tablist">
          <button type="button" class="${state.notifTab === 'pending' ? 'active' : ''}" data-crm2-ntf-tab="pending">未读${state.notifPendingCount ? ` <b>${state.notifPendingCount}</b>` : ''}</button>
          <button type="button" class="${state.notifTab === 'all' ? 'active' : ''}" data-crm2-ntf-tab="all">全部记录</button>
        </div>
      </div>
      <div class="crm2-bell-list">${rowsHtml}</div>
      <div class="crm2-bell-foot">
        <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-ghost" data-crm2-ntf-refresh>刷新</button>
        <button type="button" class="crm2-btn crm2-btn-sm" data-crm2-ntf-followups>${isSup ? '前往全团客户与撞单 →' : '查看全部跟进待办 →'}</button>
      </div>
    `;
    pop.hidden = false;
    if (state.notifAnchor && state.notifAnchor.isConnected) {
      const w = Math.min(392, window.innerWidth - 20);
      pop.style.width = `${w}px`;
      positionPopover(pop, state.notifAnchor, w, 420);
    }
    pop.querySelectorAll('[data-crm2-ntf-tab]').forEach((b) => {
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        state.notifTab = b.dataset.crm2NtfTab;
        renderBellPopover();
        loadNotifications(state.notifTab);
      });
    });
    pop.querySelectorAll('[data-crm2-ntf-act]').forEach((b) => {
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        actOnNotification(b.dataset.id, b.dataset.crm2NtfAct, b);
      });
    });
    pop.querySelectorAll('[data-crm2-ntf-open]').forEach((b) => {
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closeBellPopover();
        const tab = b.dataset.crm2NtfTabTarget || '';
        openProfile(b.dataset.crm2NtfOpen, tab ? { tab } : {});
      });
    });
    pop.querySelector('[data-crm2-ntf-refresh]')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      loadNotifications(state.notifTab);
    });
    pop.querySelector('[data-crm2-ntf-followups]')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      closeBellPopover();
      goToFollowups();
    });
  }

  async function refreshAll(refreshOpenProfile = true) {
    const tasks = [loadTodos(), loadNotifications('pending'), loadCustomers(refreshOpenProfile)];
    if (isSupervisorOrAdmin() && document.querySelector('[data-crm2-master-dashboard]')) {
      tasks.push(loadMasterAnalytics(state.analyticsRange, false));
    }
    await Promise.all(tasks);
  }

  // ---- Single Customer Profile Drawer (the ONLY customer detail view) ----
  function updateDrawerNav() {
    const nav = document.getElementById('crm2-drawer-nav');
    if (!nav || !state.drawerOpen || !state.selectedId) return;
    const list = state.customers || [];
    const idx = list.findIndex((x) => x.id === state.selectedId);
    if (idx < 0 || list.length <= 1) {
      nav.hidden = true;
      return;
    }
    nav.hidden = false;
    nav.querySelector('[data-crm2-nav-pos]').textContent = `${idx + 1} / ${list.length}`;
    nav.querySelector('[data-crm2-nav-prev]').disabled = idx <= 0;
    nav.querySelector('[data-crm2-nav-next]').disabled = idx >= list.length - 1;
  }

  function stepDrawerCustomer(delta) {
    const list = state.customers || [];
    const idx = list.findIndex((x) => x.id === state.selectedId);
    const next = list[idx + delta];
    if (next) openProfile(next.id);
  }

  function highlightActiveRow() {
    document.querySelectorAll('[data-crm2-table-row]').forEach((tr) => {
      tr.classList.toggle('is-active-drawer', Boolean(state.drawerOpen && tr.dataset.crm2TableRow === state.selectedId));
    });
  }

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
            <div class="crm2-drawer-nav-group" id="crm2-drawer-nav" hidden>
              <button type="button" class="crm2-drawer-nav-btn" data-crm2-nav-prev title="上一位客户 (Alt+↑)" aria-label="上一位客户">↑</button>
              <span data-crm2-nav-pos>1 / 1</span>
              <button type="button" class="crm2-drawer-nav-btn" data-crm2-nav-next title="下一位客户 (Alt+↓)" aria-label="下一位客户">↓</button>
            </div>
            <button type="button" class="crm2-btn crm2-btn-close" id="crm2-btn-close" title="关闭 (Esc)">关闭</button>
          </div>
        </header>
        <section class="crm2-drawer-body" id="crm2-detail"></section>
      </aside>
    `;
    document.body.appendChild(el);

    el.addEventListener('click', (e) => {
      if (e.target === el) closeProfile();
    });
    el.querySelector('#crm2-btn-close').addEventListener('click', closeProfile);
    el.querySelector('[data-crm2-nav-prev]').addEventListener('click', () => stepDrawerCustomer(-1));
    el.querySelector('[data-crm2-nav-next]').addEventListener('click', () => stepDrawerCustomer(1));
    return el;
  }

  function ensureLinkModal() {
    let m = document.getElementById('crm2-link-modal');
    if (m) return m;
    m = document.createElement('div');
    m.className = 'crm2-modal-backdrop';
    m.id = 'crm2-link-modal';
    m.hidden = true;
    m.innerHTML = `
      <div class="crm2-modal">
        <div class="crm2-modal-head">
          <strong>关联已有订单 / 邮箱客户（无损合并）</strong>
          <button type="button" class="crm2-btn" id="crm2-link-close">取消</button>
        </div>
        <div class="crm2-modal-body">
          <div class="crm2-search-row">
            <input id="crm2-link-q" class="crm2-input" placeholder="输入订单号（如 PR2026...）、金额（如 318）、姓名或手机后 4 位">
            <button type="button" class="crm2-btn crm2-btn-primary" id="crm2-link-search-btn">搜索</button>
          </div>
          <div id="crm2-link-results" class="crm2-link-results"></div>
        </div>
      </div>
    `;
    document.body.appendChild(m);
    m.addEventListener('click', (e) => {
      if (e.target === m) m.hidden = true;
    });
    m.querySelector('#crm2-link-close').addEventListener('click', () => {
      m.hidden = true;
    });
    m.querySelector('#crm2-link-search-btn').addEventListener('click', () => runLinkSearch({ allowEmpty: true }));
    m.querySelector('#crm2-link-q').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') runLinkSearch({ allowEmpty: true });
    });
    return m;
  }

  async function openProfile(customerId = null, opts = {}) {
    closeInlinePopovers();
    const el = ensureProfileDrawer();
    const targetId = customerId || state.selectedId || state.customers[0]?.id || null;
    if (!targetId) {
      showMsg('未找到对应的客户档案');
      return;
    }
    if (!opts?.keepLocalBridge) {
      state.localOpenSeq += 1;
      state.localBridge = null;
    }
    const isDifferentCustomer = targetId !== state.selectedId || !state.drawerOpen;
    if (isDifferentCustomer) {
      state.profileTab = opts?.tab || (opts?.focus === 'orders' ? 'orders' : 'overview');
      state.profileOrderFilter = 'all';
      state.profileTimelineFilter = 'all';
    } else if (opts?.tab) {
      state.profileTab = opts.tab;
    } else if (opts?.focus === 'orders') {
      state.profileTab = 'orders';
    } else if (opts?.focus === 'notes') {
      state.profileTab = 'overview';
    }
    state.pendingFocus = opts?.focus || '';
    state.drawerOpen = true;
    state.selectedId = targetId;
    el.hidden = false;
    updateDrawerNav();
    highlightActiveRow();
    const dot = document.getElementById('crm2-ws-dot');
    if (dot) dot.classList.toggle('is-online', Boolean(state.ws && state.ws.readyState === WebSocket.OPEN));
    const box = document.getElementById('crm2-detail');
    if (box) box.innerHTML = '<div class="crm2-empty">正在加载客户档案…</div>';
    await loadProfileDetail(targetId);
  }

  function openForLocalCustomer(localC, opts = {}) {
    if (!state.ready || !localC || typeof localC !== 'object') return false;
    if (localC.isGroup || localC.chatType === 'group' || /@(g\.us|broadcast)$/i.test(String(localC.waChat || ''))) return false;
    closeInlinePopovers();
    const el = ensureProfileDrawer();
    const seq = ++state.localOpenSeq;
    state.localBridge = localC;
    state.profileTab = opts?.tab || (opts?.focus === 'orders' ? 'orders' : 'overview');
    state.profileOrderFilter = 'all';
    state.profileTimelineFilter = 'all';
    state.pendingFocus = opts?.focus || '';
    state.drawerOpen = true;
    el.hidden = false;
    const titleEl = document.getElementById('crm2-drawer-title');
    if (titleEl) titleEl.textContent = `客户档案 · ${localC.name || localC.phone || localC.email || ''}`;
    const box = document.getElementById('crm2-detail');
    if (box) box.innerHTML = '<div class="crm2-empty">正在加载客户档案…</div>';
    const dot = document.getElementById('crm2-ws-dot');
    if (dot) dot.classList.toggle('is-online', Boolean(state.ws && state.ws.readyState === WebSocket.OPEN));

    (async () => {
      try {
        const waChat = String(localC.waChat || '').trim();
        const waPhone = waChat && !waChat.endsWith('@lid') ? waChat.split('@')[0] : '';
        const rawPhone = String(localC.phone || waPhone || '').trim();
        const digits = phoneDigitsOf(rawPhone);
        const cleanPhone = digits.length >= 7 ? rawPhone : '';
        const cleanEmail = String(localC.email || '').trim().toLowerCase();

        let cid = localC._crmId || getGradeByIdentity(localC)?.id || null;
        if (!cid) {
          const found = await lookupByIdentity({
            customerId: localC._crmId || '',
            waChat,
            phone: cleanPhone,
            email: cleanEmail,
            legacyId: localC.id || '',
          });
          if (found?.id) cid = found.id;
        }
        if (!cid && (cleanPhone || cleanEmail.includes('@'))) {
          try {
            const rj = await api('/api/crm/customers/resolve-jump', {
              method: 'POST',
              body: {
                phone: cleanPhone || undefined,
                email: cleanEmail.includes('@') ? cleanEmail : undefined,
                name: String(localC.name || '').trim() || undefined,
                attachWaTouchpoint: true,
              },
            });
            cid = rj?.customerId || rj?.customer?.id || null;
          } catch {}
        }
        if (seq !== state.localOpenSeq || !state.drawerOpen) return;
        if (cid) {
          try { localC._crmId = cid; } catch {}
          await openProfile(cid, { keepLocalBridge: true, focus: opts?.focus || '' });
        } else {
          closeProfile();
          if (typeof opts?.fallback === 'function') {
            showMsg('该会话暂未识别手机号或邮箱，已切换本地视图');
            opts.fallback();
          } else {
            showMsg('该会话暂未识别手机号或邮箱，无法匹配客户档案');
          }
        }
      } catch (err) {
        if (seq !== state.localOpenSeq || !state.drawerOpen) return;
        closeProfile();
        if (typeof opts?.fallback === 'function') opts.fallback();
        else showMsg(err?.message || '加载客户档案失败');
      }
    })();
    return true;
  }

  function closeProfile() {
    closeInlinePopovers();
    const el = document.getElementById('crm2-profile-drawer');
    state.localOpenSeq += 1;
    state.drawerOpen = false;
    state.localBridge = null;
    state.pendingFocus = '';
    if (el) el.hidden = true;
    highlightActiveRow();
  }

  // ---- Inline 1-Click Rank & Status Picker Popovers (zero drawer friction!) ----
  function closeInlinePopovers() {
    const rp = document.getElementById('crm2-rank-popover');
    if (rp) rp.hidden = true;
    const sp = document.getElementById('crm2-status-popover');
    if (sp) sp.hidden = true;
    closeBellPopover();
  }

  function positionPopover(pop, anchorEl, width, estHeight) {
    const rect = anchorEl.getBoundingClientRect();
    let left = rect.left;
    if (left + width > window.innerWidth - 12) left = Math.max(12, window.innerWidth - width - 12);
    let top = rect.bottom + 6;
    if (top + estHeight > window.innerHeight - 12) top = Math.max(12, rect.top - estHeight - 6);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  async function quickSetTier(customerId, nextTier) {
    if (!isSupervisorOrAdmin()) {
      showMsg('客户等级由事件流自动更新，仅主管或管理员可手动调整');
      return;
    }
    const cleanTier = normTier(nextTier);
    const item = state.allCustomers.find((x) => x.id === customerId);
    const prevTier = item ? normTier(item.tier) : 'D';
    if (item && prevTier === cleanTier) return;
    if (item) item.tier = cleanTier;
    if (state.detail && state.detail.id === customerId) state.detail.tier = cleanTier;
    state.lastPopCid = customerId;
    rebuildGradeIndex(true);
    applyLocalFiltersAndSort(false);
    if (state.drawerOpen && state.selectedId === customerId && state.detail) renderProfileDetail();
    setTimeout(() => { if (state.lastPopCid === customerId) state.lastPopCid = ''; }, 420);
    try {
      await api(`/api/crm/customers/${encodeURIComponent(customerId)}`, {
        method: 'PATCH',
        body: { tier: cleanTier },
      });
      showMsg(`已将客户等级调整为 ${cleanTier} 级`);
      loadNotifications('pending');
      if (isSupervisorOrAdmin() && document.querySelector('[data-crm2-master-dashboard]')) {
        loadMasterAnalytics(state.analyticsRange, false);
      }
    } catch (err) {
      if (item) item.tier = prevTier;
      if (state.detail && state.detail.id === customerId) state.detail.tier = prevTier;
      rebuildGradeIndex(true);
      applyLocalFiltersAndSort(false);
      if (state.drawerOpen && state.selectedId === customerId && state.detail) renderProfileDetail();
      showMsg(`评级保存失败：${err.message}`);
    }
  }

  async function quickSetStatus(customerId, nextStatus) {
    const cleanSt = STATUS_DEFS.some(([id]) => id === nextStatus) ? nextStatus : '';
    const item = state.allCustomers.find((x) => x.id === customerId);
    const prevSt = item ? item.customerStatus : '';
    if (item) item.customerStatus = cleanSt || ((item.paidCount || 0) > 0 ? 'converted' : (item.activeAbandonedCount || 0) > 0 ? 'abandoned' : '');
    rebuildGradeIndex(true);
    applyLocalFiltersAndSort(false);
    try {
      const res = await api(`/api/crm/customers/${encodeURIComponent(customerId)}`, {
        method: 'PATCH',
        body: { customerStatus: cleanSt },
      });
      if (item && res.customer) item.customerStatus = res.customer.customerStatus || '';
      if (state.detail && state.detail.id === customerId && res.customer) {
        state.detail = res.customer;
        renderProfileDetail();
      }
      rebuildGradeIndex(true);
      applyLocalFiltersAndSort(false);
      showMsg(cleanSt ? `客户状态已更新为「${CUST_STATUS_ZH[cleanSt]}」` : '已恢复为自动识别状态');
    } catch (err) {
      if (item) item.customerStatus = prevSt;
      rebuildGradeIndex(true);
      applyLocalFiltersAndSort(false);
      showMsg(`状态保存失败：${err.message}`);
    }
  }

  function openRankPopover(anchorEl, customerId, currentTier = '') {
    if (!isSupervisorOrAdmin()) return;
    closeInlinePopovers();
    let pop = document.getElementById('crm2-rank-popover');
    if (!pop) {
      pop = document.createElement('div');
      pop.id = 'crm2-rank-popover';
      pop.className = 'crm2-rank-pop';
      pop.setAttribute('role', 'listbox');
      pop.setAttribute('aria-label', '选择客户等级');
      document.body.appendChild(pop);
    }
    const curTier = normTier(currentTier);
    const cust = state.allCustomers.find((x) => x.id === customerId) || state.detail;
    pop.innerHTML = `
      <div class="crm2-rank-pop-head">
        <strong>切换客户等级（默认 D 级）</strong>
        <span title="${esc(cust?.name || '')}">${esc(cust?.name || '')}</span>
      </div>
      <div class="crm2-rank-pop-list">
        ${TIERS.map((t) => `
          <button type="button" class="crm2-rank-opt is-${t}${curTier === t ? ' is-active' : ''}" data-pick-val="${t}">
            ${rankBadgeHtml(t, 'sm')}
            <span class="crm2-rank-opt-meta"><b>${RANK_META[t].label}</b><small>${RANK_META[t].desc}</small></span>
            ${curTier === t ? '<span class="crm2-rank-opt-chk">✓</span>' : ''}
          </button>
        `).join('')}
      </div>
    `;
    pop.hidden = false;
    positionPopover(pop, anchorEl, 266, 268);
    pop.querySelectorAll('[data-pick-val]').forEach((b) => {
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const val = b.dataset.pickVal;
        closeInlinePopovers();
        quickSetTier(customerId, val);
      });
    });
  }

  function openStatusPopover(anchorEl, customerId, currentStatus = '') {
    if (!isSupervisorOrAdmin()) return;
    closeInlinePopovers();
    let pop = document.getElementById('crm2-status-popover');
    if (!pop) {
      pop = document.createElement('div');
      pop.id = 'crm2-status-popover';
      pop.className = 'crm2-status-pop';
      pop.setAttribute('role', 'listbox');
      pop.setAttribute('aria-label', '选择客户状态');
      document.body.appendChild(pop);
    }
    pop.innerHTML = [
      ...STATUS_DEFS.map(([id, lbl]) => {
        const cls = id === 'converted' ? 'paid' : id === 'abandoned' ? 'abandoned' : 'unfulfilled';
        return `<button type="button" class="crm2-status-opt${currentStatus === id ? ' is-active' : ''}" data-st-val="${id}"><span class="crm2-pill is-${cls}">${esc(lbl)}</span>${currentStatus === id ? '<span>✓</span>' : ''}</button>`;
      }),
      `<button type="button" class="crm2-status-opt" data-st-val=""><span class="crm2-muted">自动识别 / 清除</span></button>`,
    ].join('');
    pop.hidden = false;
    positionPopover(pop, anchorEl, 164, 154);
    pop.querySelectorAll('[data-st-val]').forEach((b) => {
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const val = b.dataset.stVal;
        closeInlinePopovers();
        quickSetStatus(customerId, val);
      });
    });
  }

  async function runBatchSetTier(tier) {
    const ids = [...state.selectedIds];
    if (!ids.length) return;
    const cleanTier = TIERS.includes(tier) ? tier : '';
    const queue = [...ids];
    let ok = 0;
    const workers = Array.from({ length: Math.min(6, queue.length) }, async () => {
      while (queue.length) {
        const cid = queue.shift();
        try {
          await api(`/api/crm/customers/${encodeURIComponent(cid)}`, { method: 'PATCH', body: { tier: cleanTier } });
          const rec = state.allCustomers.find((x) => x.id === cid);
          if (rec) rec.tier = cleanTier;
          ok++;
        } catch {}
      }
    });
    await Promise.all(workers);
    applyLocalFiltersAndSort(false);
    showMsg(cleanTier ? `已批量将 ${ok} 位客户设为 ${cleanTier} 级` : `已清空 ${ok} 位客户评级`);
  }

  // Instant, high-contrast custom floating Tooltip (#crm2-tooltip) replacing slow native OS titles
  const tipState = { el: null, anchor: null, showTimer: 0, hideTimer: 0, lastClosedAt: 0 };
  function ensureTooltipEl() {
    if (tipState.el && tipState.el.isConnected) return tipState.el;
    const el = document.createElement('div');
    el.id = 'crm2-tooltip';
    el.className = 'crm2-tooltip';
    el.setAttribute('role', 'tooltip');
    el.hidden = true;
    document.body.appendChild(el);
    tipState.el = el;
    return el;
  }
  function hideCrmTooltip(immediate = false) {
    clearTimeout(tipState.showTimer);
    clearTimeout(tipState.hideTimer);
    tipState.anchor = null;
    const el = tipState.el;
    if (!el || el.hidden) return;
    if (immediate) {
      el.classList.remove('is-show');
      el.hidden = true;
      tipState.lastClosedAt = Date.now();
      return;
    }
    el.classList.remove('is-show');
    tipState.lastClosedAt = Date.now();
    tipState.hideTimer = setTimeout(() => {
      if (!tipState.anchor && tipState.el) tipState.el.hidden = true;
    }, 110);
  }
  function resolveTipTarget(raw) {
    if (!raw || typeof raw.closest !== 'function') return null;
    if (raw.closest('.is-hide-translations, #crm2-rank-popover, .crm2-funnel-lbl')) return null;
    const host = raw.closest('[data-crm2-tip-host]');
    if (host && host.getAttribute('data-crm2-tip')) return host;
    const el = raw.closest('[data-crm2-tip]');
    if (!el || !el.getAttribute('data-crm2-tip')) return null;
    // Strip duplicate native title on outer rank wrappers (e.g. supervisor inspection .fid-master-tier)
    const wrap = el.closest('.fid-master-tier[title], .lc-tier[title]');
    if (wrap) wrap.removeAttribute('title');
    return el;
  }
  function renderAndPlaceTooltip(anchor) {
    if (!anchor || !anchor.isConnected) return hideCrmTooltip(true);
    const title = String(anchor.getAttribute('data-crm2-tip') || '').trim();
    if (!title) return hideCrmTooltip(true);
    const sub = String(anchor.getAttribute('data-crm2-tip-sub') || '').trim();
    const tier = String(anchor.getAttribute('data-crm2-tip-tier') || '').trim().toUpperCase();
    const validTier = TIERS.includes(tier) ? tier : '';
    const el = ensureTooltipEl();
    el.className = `crm2-tooltip${validTier ? ` is-tier-${validTier}` : ''}${sub ? ' has-sub' : ''}`;
    el.innerHTML = validTier
      ? `<span class="crm2-tip-badge is-${validTier}" aria-hidden="true">${validTier}</span><span class="crm2-tip-body"><strong class="crm2-tip-title">${esc(title)}</strong>${sub ? `<span class="crm2-tip-sub">${esc(sub)}</span>` : ''}</span>`
      : `<span class="crm2-tip-body"><strong class="crm2-tip-title">${esc(title)}</strong>${sub ? `<span class="crm2-tip-sub">${esc(sub)}</span>` : ''}</span>`;
    el.hidden = false;
    el.style.left = '-9999px';
    el.style.top = '-9999px';
    const aRect = anchor.getBoundingClientRect();
    if (aRect.width === 0 && aRect.height === 0) return hideCrmTooltip(true);
    const tRect = el.getBoundingClientRect();
    const gap = 10;
    const pad = 10;
    const placeBelow = aRect.top < tRect.height + gap + 12;
    const top = placeBelow
      ? Math.min(window.innerHeight - tRect.height - pad, aRect.bottom + gap)
      : Math.max(pad, aRect.top - tRect.height - gap);
    const centerX = aRect.left + aRect.width / 2;
    const left = Math.max(pad, Math.min(window.innerWidth - tRect.width - pad, centerX - tRect.width / 2));
    const arrowX = Math.max(14, Math.min(tRect.width - 14, centerX - left));
    el.classList.toggle('is-below', placeBelow);
    el.style.setProperty('--tip-arrow-x', `${Math.round(arrowX)}px`);
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
    requestAnimationFrame(() => {
      if (tipState.anchor === anchor && tipState.el) tipState.el.classList.add('is-show');
    });
  }
  function scheduleCrmTooltip(anchor, delayMs) {
    if (!anchor) return;
    if (tipState.anchor === anchor && tipState.el && !tipState.el.hidden) return;
    clearTimeout(tipState.showTimer);
    clearTimeout(tipState.hideTimer);
    const warm = (tipState.el && !tipState.el.hidden) || (Date.now() - tipState.lastClosedAt < 220);
    tipState.anchor = anchor;
    if (warm || delayMs === 0) {
      renderAndPlaceTooltip(anchor);
    } else {
      tipState.showTimer = setTimeout(() => {
        if (tipState.anchor === anchor) renderAndPlaceTooltip(anchor);
      }, delayMs);
    }
  }
  document.addEventListener('pointerover', (e) => {
    if (e.pointerType === 'touch') return;
    const target = resolveTipTarget(e.target);
    if (!target) {
      if (tipState.anchor && !e.target?.closest?.('[data-crm2-tip], [data-crm2-tip-host]')) hideCrmTooltip(false);
      return;
    }
    scheduleCrmTooltip(target, 45);
  });
  document.addEventListener('pointerout', (e) => {
    if (!tipState.anchor) return;
    const next = resolveTipTarget(e.relatedTarget);
    if (next === tipState.anchor) return;
    if (!next) hideCrmTooltip(false);
  });
  document.addEventListener('focusin', (e) => {
    if (!e.target?.matches?.(':focus-visible')) return;
    const target = resolveTipTarget(e.target);
    if (target) scheduleCrmTooltip(target, 0);
  });
  document.addEventListener('focusout', () => hideCrmTooltip(true));
  document.addEventListener('pointerdown', () => hideCrmTooltip(true), true);
  document.addEventListener('scroll', () => hideCrmTooltip(true), true);
  window.addEventListener('blur', () => hideCrmTooltip(true));

  // Global keyboard shortcuts & outside click popover dismiss
  document.addEventListener('click', (e) => {
    hideCrmTooltip(true);
    const masterBell = e.target.closest?.('[data-crm2-bell-btn]');
    if (masterBell && state.ready) {
      e.stopPropagation();
      toggleBellPopover(masterBell);
      return;
    }
    if (!e.target.closest('#crm2-rank-popover, #crm2-status-popover, #crm2-bell-popover, [data-crm2-pick-rank], [data-crm2-pick-status], [data-crm2-bell-btn], .fid-notify')) {
      closeInlinePopovers();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      hideCrmTooltip(true);
      const rp = document.getElementById('crm2-rank-popover');
      const sp = document.getElementById('crm2-status-popover');
      const bp = document.getElementById('crm2-bell-popover');
      if ((rp && !rp.hidden) || (sp && !sp.hidden) || (bp && !bp.hidden)) { closeInlinePopovers(); return; }
      for (const mid of ['crm2-link-modal', 'crm2-new-cust-modal', 'crm2-batch-tag-modal', 'crm2-bind-modal']) {
        const m = document.getElementById(mid);
        if (m && !m.hidden) { m.hidden = true; return; }
      }
      if (state.drawerOpen) { closeProfile(); return; }
    }
    if (state.drawerOpen && e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      stepDrawerCustomer(e.key === 'ArrowUp' ? -1 : 1);
      return;
    }
    if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const tag = (document.activeElement?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || document.activeElement?.isContentEditable) return;
      const inp = document.querySelector('[data-crm2-main-customers] [data-crm2-main-search], #master:not([hidden]) [data-crm2-master-directory] [data-crm2-main-search]');
      if (inp && inp.offsetParent !== null) {
        e.preventDefault();
        inp.focus();
        inp.select();
      }
    }
  });

  const inboxSugCache = new Map(); // crmCustomerId -> { ts, items }
  const INBOX_SUG_TTL_MS = 60 * 1000;
  function clearLinkSugCache(cid = '') {
    if (cid) inboxSugCache.delete(String(cid));
    else inboxSugCache.clear();
  }

  function renderLinkSuggestionsCardHtml(c, items) {
    if (!c || !Array.isArray(items) || !items.length) return '';
    return `<div class="crm2-card crm2-sug-card" data-crm2-sug-card>
      <div class="crm2-card-head">
        <h4>疑似同人 · 建议合并 (${items.length})</h4>
        <span class="crm2-muted" style="font-size:11.5px">合并后同步独立站订单与等级，支持随时无损解绑</span>
      </div>
      <div class="crm2-sug-list">
        ${items.map((it) => {
          const contactLine = [it.phone, it.email].filter(Boolean).join(' · ') || '无手机/邮箱';
          const ordBits = [];
          if (it.paidCount > 0) ordBits.push(`已成交 ${it.paidCount} 单`);
          if (it.abandonedCount > 0) ordBits.push(`弃单 ${it.abandonedCount} 笔`);
          if (it.stores && it.stores.length) ordBits.push(it.stores[0]);
          return `<div class="crm2-sug-row" data-crm2-sug-cand="${esc(it.candidateId)}">
            <div class="crm2-sug-meta">
              <div class="crm2-sug-title">
                ${rankBadgeHtml(it.tier || 'D', 'xs')}
                <strong>${esc(it.name || it.candidateId)}</strong>
                ${ordBits.length ? `<span class="crm2-sug-stat">${esc(ordBits.join(' · '))}</span>` : ''}
              </div>
              <div class="crm2-muted" style="font-size:12px">${esc(contactLine)}</div>
              <div class="crm2-sug-reason">${esc(it.reason || '跨渠道疑似同一客户')}</div>
            </div>
            <div class="crm2-sug-ops">
              <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary" data-crm2-sug-link="${esc(it.candidateId)}" data-crm2-sug-primary="${esc(c.id)}">一键关联</button>
              <button type="button" class="crm2-btn crm2-btn-sm" data-crm2-sug-dismiss="${esc(it.candidateId)}" data-crm2-sug-primary="${esc(c.id)}">忽略</button>
            </div>
          </div>`;
        }).join('')}
      </div>
    </div>`;
  }

  async function executeSuggestedLink(primaryId, candidateId, { force = false, localChat = null, onDone = null } = {}) {
    if (!primaryId || !candidateId) return null;
    try {
      const res = await api('/api/crm/identities/link', {
        method: 'POST',
        body: { primaryCustomerId: primaryId, linkedCustomerId: candidateId, force, reason: 'suggested_merge' },
      });
      clearLinkSugCache();
      if (res && res.rootId && state.selectedId === primaryId) {
        state.selectedId = res.rootId;
      }
      if (localChat && res?.rootId) {
        try { localChat._crmId = res.rootId; } catch {}
      }
      showMsg(res?.resolvedAbandonedCount ? '已合并关联身份并同步成交状态，已自动消解对应弃单' : '已合并关联身份并同步等级，可随时无损解绑');
      await refreshAll(state.drawerOpen);
      if (localChat) {
        await hydrateChatGrade(localChat);
      }
      if (typeof window.WA_SITE?.reloadFullData === 'function') {
        await window.WA_SITE.reloadFullData().catch(() => {});
      }
      if (typeof onDone === 'function') onDone(res);
      return res;
    } catch (err) {
      if (err.status === 409 && err.body?.requiresConfirm && !force) {
        if (window.confirm(err.body.message || '该档案已关联另一个手机号，是否确认合并为同一客户多号码？')) {
          return executeSuggestedLink(primaryId, candidateId, { force: true, localChat, onDone });
        }
        return null;
      }
      showMsg(err.message || '关联失败');
      return null;
    }
  }

  async function dismissSuggestedLink(customerId, candidateId, { onDone = null } = {}) {
    if (!customerId || !candidateId) return false;
    try {
      await api(`/api/crm/customers/${encodeURIComponent(customerId)}/link-suggestions/dismiss`, {
        method: 'POST',
        body: { candidateId },
      });
      clearLinkSugCache();
      state.detailSuggestions = (state.detailSuggestions || []).filter((x) => x.candidateId !== candidateId);
      showMsg('已忽略该疑似同人推荐');
      if (typeof onDone === 'function') onDone();
      return true;
    } catch (err) {
      showMsg(err.message || '操作失败');
      return false;
    }
  }

  function bindDetailSuggestionHandlers(slotEl, primaryId) {
    if (!slotEl) return;
    slotEl.querySelectorAll('[data-crm2-sug-link]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const candId = btn.dataset.crm2SugLink;
        const pId = btn.dataset.crm2SugPrimary || primaryId;
        btn.disabled = true;
        const ok = await executeSuggestedLink(pId, candId);
        if (!ok && btn.isConnected) btn.disabled = false;
      });
    });
    slotEl.querySelectorAll('[data-crm2-sug-dismiss]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const candId = btn.dataset.crm2SugDismiss;
        const pId = btn.dataset.crm2SugPrimary || primaryId;
        btn.disabled = true;
        await dismissSuggestedLink(pId, candId, {
          onDone: () => {
            if (state.detail && state.detail.id === pId) {
              const s = document.getElementById('crm2-link-sug-slot');
              if (s) {
                s.innerHTML = renderLinkSuggestionsCardHtml(state.detail, state.detailSuggestions);
                bindDetailSuggestionHandlers(s, pId);
              }
            }
          },
        });
      });
    });
  }

  async function fetchLinkSuggestionsForDetail(customerId) {
    if (!customerId || !state.ready) return;
    try {
      const res = await api(`/api/crm/customers/${encodeURIComponent(customerId)}/link-suggestions`);
      if (state.selectedId !== customerId && state.detail?.id !== customerId) return;
      state.detailSuggestions = Array.isArray(res?.items) ? res.items : [];
      const slot = document.getElementById('crm2-link-sug-slot');
      if (slot && state.detail) {
        slot.innerHTML = renderLinkSuggestionsCardHtml(state.detail, state.detailSuggestions);
        bindDetailSuggestionHandlers(slot, state.detail.id);
      }
    } catch {}
  }

  async function loadProfileDetail(customerId) {
    state.selectedId = customerId;
    state.detailSuggestions = [];
    try {
      const res = await api(`/api/crm/customers/${encodeURIComponent(customerId)}`);
      state.detail = res.customer;
      renderProfileDetail();
      fetchLinkSuggestionsForDetail(res.customer?.id || customerId);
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
    const isUnlinkedPayment = !c.primaryPhone && !(c.phones && c.phones.length) && !c.primaryEmail && !(c.emails && c.emails.length) && Number(c.orderSummary?.paidCount || 0) > 0;
    const unlinkedPaymentHtml = isUnlinkedPayment
      ? `<div class="crm2-unlinked-banner" data-crm2-unlinked-payment>
          <span>外拉付款单待认领：该笔成交订单暂未回填客户手机号或邮箱，点击「关联身份」合并到对应 WhatsApp / 独立站客户后将自动同步 S 级成交并消解弃单待办。</span>
        </div>`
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
      const recStrip = renderRecoveryMailStripHtml(a.recoveryMail);
      return `<div class="crm2-abandoned-card">
        <div class="crm2-order-head">
          <div><span class="crm2-pill is-abandoned">待转化弃单</span> <strong>${esc(a.storeDomain)} · ${esc(a.orderNumber || a.checkoutId)}</strong></div>
          <strong>$${esc(a.amount)} ${esc(a.currency)}</strong>
        </div>
        <div class="crm2-muted">商品：${esc(itemsText)} · 留资时间：${esc(fmtTime(a.placedAt))}</div>
        ${recStrip}
        ${a.checkoutUrl ? `<div class="crm2-btn-row">
          <button type="button" class="crm2-btn crm2-btn-sm" data-crm2-copy="${esc(a.checkoutUrl)}">复制恢复链接</button>
          <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary" data-crm2-fill="${esc(recoverMsg)}">填入消息框</button>
        </div>` : ''}
      </div>`;
    }).join('');

    const formalOrders = (c.orders || []).filter((o) => o.recordKind !== 'abandoned');

    const fmtTzParts = (iso, tz) => {
      if (!iso) return '';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '';
      try {
        const ps = new Intl.DateTimeFormat('en-CA', {
          timeZone: tz,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: false,
        }).formatToParts(d);
        const get = (t) => ps.find((p) => p.type === t)?.value || '00';
        const hh = get('hour') === '24' ? '00' : get('hour');
        return {
          full: `${get('year')}-${get('month')}-${get('day')} ${hh}:${get('minute')}:${get('second')}`,
          mdhm: `${get('month')}-${get('day')} ${hh}:${get('minute')}`,
        };
      } catch {
        return null;
      }
    };

    const parseOrderItemMeta = (it) => {
      const rawTitle = String(it?.productName || it?.title || it?.sku || '未命名商品').trim();
      const hasGiftTag = Boolean(it?.isGift) || /\(\s*(?:free\s*gift|gift|赠品|满赠)\s*\)/i.test(rawTitle);
      const cleanTitle = rawTitle.replace(/\s*\(\s*(?:free\s*gift|gift|赠品|满赠)\s*\)\s*/gi, '').trim() || rawTitle;
      let name = String(it?.productName || '').trim();
      let spec = String(it?.spec || it?.variant || '').trim();
      if (!name) {
        const m = cleanTitle.match(/^(.+?)\s+[-–—]\s+(\d[^-–—]*)$/);
        if (m) {
          name = m[1].trim();
          if (!spec) spec = m[2].trim();
        } else {
          name = cleanTitle;
        }
      }
      const sku = String(it?.sku || '').trim();
      let spu = String(it?.spu || '').trim();
      const qty = Math.max(1, Number(it?.qty ?? it?.quantity ?? 1) || 1);
      const rawUnit = it?.unitPrice ?? it?.unit_price ?? it?.price;
      const unitNum = (rawUnit !== undefined && rawUnit !== null && rawUnit !== '' && Number.isFinite(Number(rawUnit))) ? Number(rawUnit) : NaN;
      const rawLine = it?.lineTotal ?? it?.line_total;
      const lineNum = (rawLine !== undefined && rawLine !== null && rawLine !== '' && Number.isFinite(Number(rawLine)))
        ? Number(rawLine)
        : (Number.isFinite(unitNum) ? unitNum * qty : NaN);
      let rawImg = String(it?.imageUrl || it?.image_url || it?.thumbnail || '').trim();
      // Enrich missing thumbnail/SPU from read-only Storefront catalog snapshot (NEVER overwrite historical unitPrice!)
      if ((!rawImg || !spu) && sku && Array.isArray(window.WA_SITE?.catalog?.items)) {
        const skuLow = sku.toLowerCase();
        const catHit = window.WA_SITE.catalog.items.find((ci) => String(ci?.sku || ci?.shortCode || '').trim().toLowerCase() === skuLow);
        if (catHit) {
          if (!rawImg && catHit.imageUrl) rawImg = String(catHit.imageUrl).trim();
          if (!spu && catHit.spu) spu = String(catHit.spu).trim();
        }
      }
      const imageUrl = (rawImg.startsWith('/api/crm/catalog/image') || rawImg.startsWith('/')) ? rawImg : '';
      const giftLabel = String(it?.giftLabel || '满赠赠品').trim() || '满赠赠品';
      return { name, spec, sku, spu, qty, unitNum, lineNum, isGift: hasGiftTag, giftLabel, imageUrl };
    };

    const renderOrderMiniCardHtml = (o) => {
      const cur = String(o.currency || 'USD').trim() || 'USD';
      const ordAmt = Number(o.amount || 0);
      const rawItems = Array.isArray(o.items) ? o.items : [];
      const parsedItems = rawItems.map(parseOrderItemMeta);
      const totalQty = parsedItems.reduce((s, it) => s + it.qty, 0);
      const hasAnyPricedItem = parsedItems.some((it) => (!it.isGift && Number.isFinite(it.unitNum) && it.unitNum > 0) || (Number.isFinite(it.lineNum) && it.lineNum > 0));
      const p = (o.pricing && typeof o.pricing === 'object') ? o.pricing : {};
      const hasPricingBreakdown = ['subtotal', 'shippingFee', 'protectionFee', 'discount', 'tax'].some((k) => p[k] !== undefined && p[k] !== null && p[k] !== '');

      const placedLa = fmtTzParts(o.placedAt, 'America/Los_Angeles');
      const placedBj = fmtTzParts(o.placedAt, 'Asia/Shanghai');
      const paidLa = fmtTzParts(o.paidAt, 'America/Los_Angeles');
      const createdLine = placedLa
        ? `创建：<b>${esc(placedLa.full)}</b>${placedBj ? ` <span class="crm2-muted">（美西 ${esc(placedLa.mdhm)} / 北京 ${esc(placedBj.mdhm)}）</span>` : ''}`
        : (o.placedAt ? `创建：<b>${esc(fmtTime(o.placedAt))}</b>` : '');
      const paidLine = paidLa
        ? `支付：<b>${esc(paidLa.full)}</b>`
        : (o.paidAt ? `支付：<b>${esc(fmtTime(o.paidAt))}</b>` : '');

      const statusBadges = [];
      const ostLow = String(o.orderStatus || '').toLowerCase();
      const fstLow = String(o.fulfillmentStatus || '').toLowerCase();
      if (fstLow === 'delivered') statusBadges.push('<span class="crm2-ord-mini-pill is-done">已完成</span>');
      if (ostLow) statusBadges.push(`<span class="crm2-ord-mini-pill is-${esc(ostLow)}">${esc(ORDER_STATUS_ZH[ostLow] || ostLow)}</span>`);
      if (fstLow && fstLow !== 'archived') statusBadges.push(`<span class="crm2-ord-mini-pill is-ful-${esc(fstLow)}">${esc(FULFILL_ZH[fstLow] || fstLow)}</span>`);

      const rowsHtml = parsedItems.length === 0
        ? '<div class="crm2-ord-mini-empty">暂无商品明细记录</div>'
        : parsedItems.map((it) => {
            const effectiveGift = it.isGift || (hasAnyPricedItem && ordAmt > 0 && Number.isFinite(it.unitNum) && it.unitNum === 0);
            const showPrice = hasAnyPricedItem || (ordAmt === 0 && Number.isFinite(it.unitNum));
            const unitText = showPrice && Number.isFinite(it.unitNum)
              ? `${it.unitNum.toFixed(2)} ${cur} × <b>${it.qty}</b>`
              : `× <b>${it.qty}</b>`;
            const lineText = showPrice && Number.isFinite(it.lineNum)
              ? `${it.lineNum.toFixed(2)} ${cur}`
              : (effectiveGift ? `0.00 ${cur}` : '—');
            const metaParts = [];
            if (it.spu) metaParts.push(`SPU: ${esc(it.spu)}`);
            if (it.sku) metaParts.push(`SKU: ${esc(it.sku)}`);
            if (it.spec) metaParts.push(`规格: ${esc(it.spec)}`);
            const thumbCode = (it.sku || it.name.slice(0, 4)).slice(0, 5).toUpperCase();
            const thumbHtml = it.imageUrl
              ? `<img class="crm2-ord-mini-thumb-img" src="${esc(it.imageUrl)}" data-thumb-code="${esc(thumbCode)}" alt="" loading="lazy">`
              : `<span class="crm2-ord-mini-thumb-ph" aria-hidden="true">${esc(thumbCode)}</span>`;
            return `<div class="crm2-ord-mini-row">
              <div class="crm2-ord-mini-prod">
                <div class="crm2-ord-mini-thumb">${thumbHtml}</div>
                <div class="crm2-ord-mini-prod-text">
                  <div class="crm2-ord-mini-prod-title">
                    <strong>${esc(it.name)}</strong>
                    ${effectiveGift ? `<span class="crm2-ord-mini-gift">${esc(it.giftLabel)}</span>` : ''}
                  </div>
                  ${metaParts.length ? `<div class="crm2-ord-mini-prod-meta">${metaParts.map((m) => `<span>${m}</span>`).join('')}</div>` : ''}
                </div>
              </div>
              <div class="crm2-ord-mini-qty">${unitText}</div>
              <div class="crm2-ord-mini-sub">${esc(lineText)}</div>
            </div>`;
          }).join('');

      const feeLines = [];
      if (hasPricingBreakdown) {
        if (p.subtotal !== undefined && p.subtotal !== null && p.subtotal !== '') {
          feeLines.push(`<div class="crm2-ord-mini-fee"><span>商品价格</span><strong>${esc(Number(p.subtotal).toFixed(2))} ${esc(cur)}</strong></div>`);
        }
        if (p.shippingFee !== undefined && p.shippingFee !== null && p.shippingFee !== '') {
          const shipLbl = p.shippingMethod ? `运费（${esc(p.shippingMethod)}）` : '运费';
          feeLines.push(`<div class="crm2-ord-mini-fee"><span>${shipLbl}</span><strong>${esc(Number(p.shippingFee).toFixed(2))} ${esc(cur)}</strong></div>`);
        }
        if (p.protectionFee !== undefined && p.protectionFee !== null && p.protectionFee !== '') {
          feeLines.push(`<div class="crm2-ord-mini-fee"><span>${esc(p.protectionLabel || 'Shipping & Customs Protection')}</span><strong>${esc(Number(p.protectionFee).toFixed(2))} ${esc(cur)}</strong></div>`);
        }
        if (Array.isArray(p.fees)) {
          for (const f of p.fees) {
            if (!f?.label) continue;
            feeLines.push(`<div class="crm2-ord-mini-fee"><span>${esc(f.label)}</span><strong>${esc(Number(f.amount || 0).toFixed(2))} ${esc(cur)}</strong></div>`);
          }
        }
        if (p.discount !== undefined && p.discount !== null && Number(p.discount) > 0) {
          const cpn = Array.isArray(p.couponCodes) && p.couponCodes.length ? `（${esc(p.couponCodes.join(', '))}）` : '';
          feeLines.push(`<div class="crm2-ord-mini-fee is-discount"><span>优惠折扣${cpn}</span><strong>-${esc(Number(p.discount).toFixed(2))} ${esc(cur)}</strong></div>`);
        }
        if (p.tax !== undefined && p.tax !== null && p.tax !== '') {
          feeLines.push(`<div class="crm2-ord-mini-fee"><span>税费</span><strong>${esc(Number(p.tax).toFixed(2))} ${esc(cur)}</strong></div>`);
        }
      } else {
        if (o.paymentMethod) {
          feeLines.push(`<div class="crm2-ord-mini-fee"><span>支付方式</span><span>${esc(o.paymentMethod)}</span></div>`);
        }
        if (ordAmt > 0 && !hasAnyPricedItem) {
          feeLines.push('<div class="crm2-ord-mini-fee is-pending"><span>单品价与运费明细</span><span>待独立站 / HQ 同步补全</span></div>');
        }
      }

      const ordLabel = String(o.orderNumber || o.omsOrderId || '').replace(/^#/, '');
      const summaryQty = totalQty > 0 ? `共 ${totalQty} 件` : '查看明细';
      return `<details class="crm2-ord-mini-details" data-crm2-ord-mini="${esc(o.omsOrderId || ordLabel)}">
        <summary class="crm2-ord-mini-summary">
          <span class="crm2-ord-mini-caret" aria-hidden="true">▸</span>
          <span class="crm2-ord-mini-sum-label">订单商品卡片</span>
          <span class="crm2-ord-mini-sum-cnt">${esc(summaryQty)}</span>
          <span class="crm2-ord-mini-sum-total">${esc(Number.isFinite(ordAmt) ? ordAmt.toFixed(2) : String(o.amount || '0.00'))} ${esc(cur)}</span>
          <span class="crm2-ord-mini-sum-toggle"><em class="is-closed">点击展开</em><em class="is-open">收起</em></span>
        </summary>
        <div class="crm2-ord-mini-card">
          <div class="crm2-ord-mini-head">
            <div class="crm2-ord-mini-head-top">
              <strong class="crm2-ord-mini-no">#${esc(ordLabel)}</strong>
              <div class="crm2-ord-mini-pills">${statusBadges.join('')}</div>
            </div>
            ${(createdLine || paidLine) ? `<div class="crm2-ord-mini-times">${createdLine ? `<span>${createdLine}</span>` : ''}${paidLine ? `<span>${paidLine}</span>` : ''}</div>` : ''}
          </div>
          <div class="crm2-ord-mini-table">
            <div class="crm2-ord-mini-thead">
              <span>商品名称与规格</span>
              <span class="is-r">单价 × 数量</span>
              <span class="is-r">小计</span>
            </div>
            <div class="crm2-ord-mini-tbody">${rowsHtml}</div>
          </div>
          <div class="crm2-ord-mini-foot">
            ${feeLines.join('')}
            <div class="crm2-ord-mini-total-row">
              <strong>订单总价</strong>
              <strong>${esc(Number.isFinite(ordAmt) ? ordAmt.toFixed(2) : String(o.amount || '0.00'))} ${esc(cur)}</strong>
            </div>
          </div>
        </div>
      </details>`;
    };

    const paidFormalOrders = formalOrders
      .filter((o) => {
        const ost = String(o.orderStatus || '').toLowerCase();
        const rel = String(o.orderRelationType || 'normal').toLowerCase();
        return (ost === 'paid' || ost === 'partially_refunded' || ost === 'completed') && rel !== 'reship' && Number(o.amount || 0) > 0;
      })
      .sort((a, b) => String(b.paidAt || b.placedAt || '').localeCompare(String(a.paidAt || a.placedAt || '')));
    const nonPaidExtraCnt = Math.max(0, formalOrders.length - paidFormalOrders.length);
    const paidTooltipHtml = (() => {
      const totalBoughtUnits = paidFormalOrders.reduce((sum, o) => {
        const items = Array.isArray(o.items) ? o.items : [];
        return sum + items.reduce((s, it) => s + Math.max(1, Number(it?.qty ?? it?.quantity ?? 1) || 1), 0);
      }, 0);
      const head = `<div class="crm2-paid-tip-head">
        <strong>客户成交商品明细</strong>
        <span>${paidFormalOrders.length} 单${totalBoughtUnits > 0 ? ` · 共 ${totalBoughtUnits} 件` : ''} · 累计 $${esc(c.orderSummary.totalSpent)}</span>
      </div>`;
      if (!paidFormalOrders.length) {
        return `<div class="crm2-hstat-tooltip" role="tooltip" data-crm2-paid-tooltip>
          ${head}
          <div class="crm2-paid-tip-empty">暂无已成交正式订单${abandonedList.length ? `（当前有 ${abandonedList.length} 笔待转化弃单）` : ''}</div>
        </div>`;
      }
      const listHtml = paidFormalOrders.map((o) => {
        const fst = String(o.fulfillmentStatus || 'unfulfilled').toLowerCase();
        const cur = String(o.currency || 'USD').trim() || 'USD';
        const curSym = cur === 'USD' ? '$' : `${cur} `;
        const ordAmt = Number(o.amount || 0);
        const netAmt = Math.max(0, ordAmt - Number(o.refundedAmount || 0)).toFixed(2);
        const rawItems = Array.isArray(o.items) ? o.items : [];
        const parsed = rawItems.map(parseOrderItemMeta);
        const ordQty = parsed.reduce((s, it) => s + it.qty, 0);
        const hasAnyPriced = parsed.some((it) => (!it.isGift && Number.isFinite(it.unitNum) && it.unitNum > 0) || (Number.isFinite(it.lineNum) && it.lineNum > 0));
        const dtIso = o.paidAt || o.placedAt || '';
        const dtStr = dtIso ? fmtShortTime(dtIso) : '时间未知';
        const ordNo = String(o.orderNumber || o.omsOrderId || '').replace(/^#/, '');
        const p = (o.pricing && typeof o.pricing === 'object') ? o.pricing : {};

        const itemRowsHtml = parsed.length === 0
          ? '<div class="crm2-paid-tip-noitems">暂无商品明细</div>'
          : `<div class="crm2-paid-tip-tbl">
              <div class="crm2-paid-tip-th">
                <span>商品与规格</span>
                <span class="is-r">单价</span>
                <span class="is-r">数量</span>
                <span class="is-r">小计</span>
              </div>
              ${parsed.map((it) => {
                const effGift = it.isGift || (hasAnyPriced && ordAmt > 0 && Number.isFinite(it.unitNum) && it.unitNum === 0);
                const showPrice = hasAnyPriced || (ordAmt === 0 && Number.isFinite(it.unitNum));
                const unitStr = showPrice && Number.isFinite(it.unitNum)
                  ? `${curSym}${it.unitNum.toFixed(2)}`
                  : (effGift ? `${curSym}0.00` : '待同步');
                const subStr = showPrice && Number.isFinite(it.lineNum)
                  ? `${curSym}${it.lineNum.toFixed(2)}`
                  : (effGift ? `${curSym}0.00` : '—');
                const metaTxt = [it.spec, it.sku ? `SKU:${it.sku}` : ''].filter(Boolean).join(' · ');
                return `<div class="crm2-paid-tip-item">
                  <div class="crm2-paid-tip-iname">
                    <span class="crm2-paid-tip-ititle">${esc(it.name)}${effGift ? ' <em class="crm2-paid-tip-gift">满赠</em>' : ''}</span>
                    ${metaTxt ? `<small>${esc(metaTxt)}</small>` : ''}
                  </div>
                  <span class="is-r${unitStr === '待同步' ? ' is-muted' : ''}">${esc(unitStr)}</span>
                  <span class="is-r is-qty">×${it.qty}</span>
                  <span class="is-r is-sub${subStr === '—' ? ' is-muted' : ''}">${esc(subStr)}</span>
                </div>`;
              }).join('')}
            </div>`;

        const extraFees = [];
        if (p.subtotal !== undefined && p.subtotal !== null && p.subtotal !== '') extraFees.push(`商品 ${curSym}${Number(p.subtotal).toFixed(2)}`);
        if (p.shippingFee !== undefined && p.shippingFee !== null && p.shippingFee !== '') extraFees.push(`运费 ${curSym}${Number(p.shippingFee).toFixed(2)}`);
        if (p.protectionFee !== undefined && p.protectionFee !== null && p.protectionFee !== '') extraFees.push(`保障 ${curSym}${Number(p.protectionFee).toFixed(2)}`);
        if (p.discount !== undefined && p.discount !== null && Number(p.discount) > 0) extraFees.push(`优惠 -${curSym}${Number(p.discount).toFixed(2)}`);
        if (p.tax !== undefined && p.tax !== null && Number(p.tax) > 0) extraFees.push(`税费 ${curSym}${Number(p.tax).toFixed(2)}`);
        const footLeft = extraFees.length
          ? extraFees.join(' · ')
          : (!hasAnyPriced && ordAmt > 0 ? '单品价待独立站/HQ 补推' : `共 ${parsed.length} 种 · ${ordQty} 件`);

        return `<div class="crm2-paid-tip-ord" data-crm2-paid-tip-ord="${esc(ordNo)}">
          <div class="crm2-paid-tip-ord-head">
            <div class="crm2-paid-tip-ord-meta">
              <strong class="crm2-paid-tip-time">${esc(dtStr)}</strong>
              <span class="crm2-paid-tip-no">#${esc(ordNo)}</span>
              <span class="crm2-pill is-${esc(fst)}">${esc(FULFILL_ZH[fst] || fst)}</span>
              ${o.storeDomain ? `<span class="crm2-paid-tip-dom">${esc(o.storeDomain)}</span>` : ''}
            </div>
            <span class="crm2-paid-tip-cnt">共 ${ordQty} 件</span>
          </div>
          ${itemRowsHtml}
          <div class="crm2-paid-tip-ord-foot">
            <span class="crm2-paid-tip-fees">${esc(footLeft)}</span>
            <strong class="crm2-paid-tip-ord-total">订单小计 ${esc(curSym)}${esc(netAmt)}</strong>
          </div>
        </div>`;
      }).join('');
      const footNote = nonPaidExtraCnt > 0
        ? `另含 ${nonPaidExtraCnt} 笔补发 / 未付 / 取消单 · 悬停可滚动浏览，点击上方卡片进入完整订单`
        : '悬停可滚动浏览全部订单与商品 · 点击上方卡片进入「订单与物流」';
      return `<div class="crm2-hstat-tooltip" role="tooltip" data-crm2-paid-tooltip>
        ${head}
        <div class="crm2-paid-tip-list">${listHtml}</div>
        <div class="crm2-paid-tip-foot">${esc(footNote)}</div>
      </div>`;
    })();

    // Active in-transit / unfulfilled parcel overview near the top of the profile drawer
    const transitEntries = [];
    for (const o of formalOrders) {
      const ost = String(o.orderStatus || '').toLowerCase();
      if (ost === 'cancelled' || ost === 'refunded' || ost === 'pending_payment') continue;
      const isManualOrd = String(o.omsOrderId || '').startsWith('manual_');
      const shipments = Array.isArray(o.shipments) ? o.shipments : [];
      if (shipments.length > 0) {
        for (const sh of shipments) {
          const sst = String(sh?.status || o.fulfillmentStatus || 'label_created').toLowerCase();
          if (sst === 'delivered' || sst === 'archived') continue;
          transitEntries.push({ order: o, shipment: sh, status: sst, isManualOrd });
        }
      } else {
        const fst = String(o.fulfillmentStatus || 'unfulfilled').toLowerCase();
        if (fst !== 'delivered' && fst !== 'archived') {
          transitEntries.push({ order: o, shipment: null, status: fst, isManualOrd });
        }
      }
    }
    transitEntries.sort((a, b) => {
      const pa = TRANSIT_ORDER_PRIORITY[a.status] ?? 9;
      const pb = TRANSIT_ORDER_PRIORITY[b.status] ?? 9;
      if (pa !== pb) return pa - pb;
      return String(b.order.placedAt || '').localeCompare(String(a.order.placedAt || ''));
    });
    const alertTransitCount = transitEntries.filter((x) => x.status === 'exception' || x.status === 'expired').length;
    const transitHtml = transitEntries.length > 0
      ? `<div class="crm2-card crm2-transit-card${alertTransitCount ? ' has-alert' : ''}" data-crm2-transit-overview>
          <div class="crm2-card-head">
            <div class="crm2-transit-head-left">
              <h4>在途物流速览 (${transitEntries.length})</h4>
              ${alertTransitCount ? `<span class="crm2-pill is-exception">${alertTransitCount} 件异常待跟进</span>` : '<span class="crm2-pill is-in_transit">跟踪中</span>'}
            </div>
            <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-ghost" id="crm2-btn-jump-orders">全部订单 (${formalOrders.length}) →</button>
          </div>
          <div class="crm2-transit-list">
            ${transitEntries.map(({ order: o, shipment: sh, status: st, isManualOrd }) => {
              const isAlert = st === 'exception' || st === 'expired';
              const subTxt = sh ? fmtSubStatus(sh.subStatus) : '';
              const evs = Array.isArray(sh?.events) ? sh.events : [];
              const lastEvAt = sh?.lastEventAt || evs[0]?.time;
              const etaLabel = sh ? fmtEtaLabel(sh.estimatedDelivery, lastEvAt) : '';
              const carrierShippedAt = deriveCarrierShippedAt(sh ? [sh] : o.shipments, o.shippedAt);
              const trackNo = sh?.trackingNumber || '';
              const trackUrl = sh?.trackingUrl || (trackNo ? `https://t.17track.net/en#nums=${encodeURIComponent(trackNo)}` : '');
              const statusMsg = sh
                ? `${o.orderNumber} (${sh.carrier || 'Carrier'} ${trackNo}): ${sh.lastEventText || FULFILL_ZH[st] || st} ${trackUrl}`
                : '';
              const relTag = o.orderRelationType === 'reship' ? '<span class="crm2-pill is-reship">售后补发</span>' : '';
              const topEvs = evs.slice(0, 2);
              const restEvs = evs.slice(2);
              return `<div class="crm2-transit-item${isAlert ? ' is-alert' : ''}" data-crm2-transit-status="${esc(st)}">
                <div class="crm2-transit-top">
                  <div class="crm2-transit-ord">
                    <strong>${esc(o.orderNumber)}</strong>
                    ${relTag}
                    <span class="crm2-muted">${esc(o.storeDomain || '')}${o.placedAt ? ` · 下单 ${esc(fmtMonthDay(o.placedAt))}` : ''} · $${esc(o.amount)}</span>
                  </div>
                  <div class="crm2-transit-pills">
                    <span class="crm2-pill is-${esc(st)}">${esc(FULFILL_ZH[st] || st)}</span>
                    ${subTxt ? `<span class="crm2-substatus-pill">${esc(subTxt)}</span>` : ''}
                    ${etaLabel ? `<span class="crm2-eta-pill">${esc(etaLabel)}</span>` : ''}
                  </div>
                </div>
                ${renderStepBarHtml(st, { placedAt: o.placedAt, shippedAt: o.shippedAt, carrierShippedAt, deliveredAt: o.deliveredAt, lastEventAt: lastEvAt })}
                ${sh ? `
                  <div class="crm2-transit-bar">
                    <div class="crm2-transit-tn">
                      <span>${esc(sh.carrier || '承运商')}</span>
                      <code>${esc(trackNo)}</code>
                    </div>
                    <div class="crm2-btn-row">
                      <button type="button" class="crm2-btn crm2-btn-sm" data-crm2-copy="${esc(trackNo)}">复制单号</button>
                      <button type="button" class="crm2-btn crm2-btn-sm" data-crm2-fill="${esc(statusMsg)}">发送物流</button>
                      ${!isManualOrd ? `<button type="button" class="crm2-btn crm2-btn-sm crm2-btn-poster" data-crm2-poster-ord="${esc(o.omsOrderId)}" data-crm2-poster-no="${esc(o.orderNumber || '')}">履约图</button>` : ''}
                      ${!isManualOrd && trackNo ? `<button type="button" class="crm2-btn crm2-btn-sm" data-crm2-refresh-track="${esc(o.omsOrderId)}">刷新物流</button>` : ''}
                      ${trackUrl ? `<a class="crm2-btn crm2-btn-sm" href="${esc(trackUrl)}" target="_blank" rel="noopener noreferrer">17TRACK</a>` : ''}
                    </div>
                  </div>
                  ${topEvs.length
                    ? `${renderCheckpointListHtml(topEvs, isAlert)}${restEvs.length ? `<details class="crm2-tl-details"><summary>展开其余 ${restEvs.length} 条历史节点</summary>${renderCheckpointListHtml(restEvs, false)}</details>` : ''}`
                    : `<div class="crm2-transit-fallback">${sh.lastEventText ? `<strong>${esc(sh.lastEventText)}</strong>` : '<span class="crm2-muted">暂无最新轨迹文本</span>'}${sh.lastEventAt ? ` <span class="crm2-muted">${esc(fmtShortTime(sh.lastEventAt))}</span>` : ''}<div class="crm2-transit-hint">完整中转节点待同步 · 可点「刷新物流」或前往 17TRACK 查看</div></div>`}
                ` : `<div class="crm2-transit-fallback crm2-transit-fallback-row"><span class="crm2-muted">已付款待仓库出单号</span>${!isManualOrd ? `<button type="button" class="crm2-btn crm2-btn-sm crm2-btn-poster" data-crm2-poster-ord="${esc(o.omsOrderId)}" data-crm2-poster-no="${esc(o.orderNumber || '')}">履约图</button>` : ''}</div>`}
                ${renderOrderMiniCardHtml(o)}
              </div>`;
            }).join('')}
          </div>
        </div>`
      : '';

    const ordersHtml = formalOrders.length === 0
      ? '<div class="crm2-muted">暂无正式订单</div>'
      : formalOrders.map((o) => {
          const isManualOrd = String(o.omsOrderId || '').startsWith('manual_');
          const relBadge = o.orderRelationType && o.orderRelationType !== 'normal'
            ? `<span class="crm2-pill ${isManualOrd ? 'is-manual-ord' : 'is-reship'}">${esc(REL_ZH[o.orderRelationType] || o.orderRelationType)}${o.parentOrderNumber ? ' ← ' + esc(o.parentOrderNumber) : ''}</span>`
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
          const firstEvAt = shipments[0]?.lastEventAt || shipments[0]?.events?.[0]?.time || null;
          const isCancelledOrRefunded = o.orderStatus === 'cancelled' || o.orderStatus === 'refunded';
          const ordFulfillLow = String(o.fulfillmentStatus || 'unfulfilled').toLowerCase();
          const isArchivedOrd = ordFulfillLow === 'archived';
          const isLegacyBackfill = o.orderRelationType === 'legacy_backfill';
          const orderDates = [];
          if (isManualOrd) {
            orderDates.push(`付款日：${String(o.paidAt || o.placedAt || '').slice(0, 10) || '—'}`);
          } else {
            orderDates.push(`下单：${fmtShortTime(o.placedAt)}`);
            if (o.paidAt && fmtMonthDay(o.paidAt) !== fmtMonthDay(o.placedAt)) orderDates.push(`付款：${fmtShortTime(o.paidAt)}`);
            const carrierShippedAt = deriveCarrierShippedAt(shipments, o.shippedAt);
            if (carrierShippedAt) orderDates.push(`发货：${fmtShortTime(carrierShippedAt)}`);
            if (o.deliveredAt && !isArchivedOrd) orderDates.push(`签收：${fmtShortTime(o.deliveredAt)}`);
          }
          const shipHtml = shipments.length
            ? shipments.map((sh) => {
                const sst = String(sh.status || o.fulfillmentStatus || 'label_created').toLowerCase();
                const isArchivedParcel = sst === 'archived' || isArchivedOrd;
                const isActiveParcel = ['exception', 'expired', 'out_for_delivery', 'in_transit'].includes(sst);
                const isAlertParcel = sst === 'exception' || sst === 'expired';
                const trackUrl = sh.trackingUrl || `https://t.17track.net/en#nums=${encodeURIComponent(sh.trackingNumber || '')}`;
                const evs = Array.isArray(sh.events) ? sh.events : [];
                const statusMsg = (isArchivedParcel || (isLegacyBackfill && evs.length === 0))
                  ? `${o.orderNumber} (${sh.carrier || 'Carrier'} ${sh.trackingNumber}): ${trackUrl}`
                  : `${o.orderNumber} (${sh.carrier || 'Carrier'} ${sh.trackingNumber}): ${sh.lastEventText || FULFILL_ZH[sst] || sst || 'In transit'} ${trackUrl}`;
                const subTxt = fmtSubStatus(sh.subStatus);
                const etaLabel = fmtEtaLabel(sh.estimatedDelivery, sh.lastEventAt || evs[0]?.time);
                const noEvHint = isArchivedParcel
                  ? '老站未接入 17TRACK 自动追踪 · 如需核实真实签收或异常请点「17TRACK」'
                  : (isLegacyBackfill
                    ? '老站单无 17TRACK 中转节点 · 可点「17TRACK」外链查看'
                    : '暂无详细中转节点 · 可点「刷新物流」或 17TRACK 查看');
                return `<div class="crm2-parcel${isAlertParcel ? ' is-alert' : ''}${isArchivedParcel ? ' is-archived' : ''}">
                  <div class="crm2-parcel-head">
                    <div class="crm2-parcel-title">
                      <strong>${esc(sh.carrier || '承运商')} <code>${esc(sh.trackingNumber)}</code></strong>
                      <span class="crm2-pill is-${esc(sst)}">${esc(FULFILL_ZH[sst] || sst || '已出单号')}</span>
                      ${subTxt ? `<span class="crm2-substatus-pill">${esc(subTxt)}</span>` : ''}
                      ${etaLabel && sst !== 'delivered' && !isArchivedParcel ? `<span class="crm2-eta-pill">${esc(etaLabel)}</span>` : ''}
                    </div>
                    <div class="crm2-btn-row">
                      <button type="button" class="crm2-btn crm2-btn-sm" data-crm2-copy="${esc(sh.trackingNumber)}">复制单号</button>
                      <button type="button" class="crm2-btn crm2-btn-sm" data-crm2-fill="${esc(statusMsg)}">发送物流</button>
                      ${sh.trackingNumber && !isArchivedParcel ? `<button type="button" class="crm2-btn crm2-btn-sm" data-crm2-refresh-track="${esc(o.omsOrderId)}">刷新物流</button>` : ''}
                      <a class="crm2-btn crm2-btn-sm" href="${esc(trackUrl)}" target="_blank" rel="noopener noreferrer">17TRACK</a>
                    </div>
                  </div>
                  ${sh.lastEventText ? `<div class="crm2-parcel-last">${esc(sh.lastEventText)}${sh.lastEventAt ? ` <span class="crm2-muted">${esc(fmtShortTime(sh.lastEventAt))}</span>` : ''}</div>` : ''}
                  ${evs.length
                    ? `<details class="crm2-tl-details"${isActiveParcel ? ' open' : ''}>
                        <summary>${isActiveParcel ? '物流轨迹' : '展开完整轨迹'} (${evs.length} 条)</summary>
                        ${renderCheckpointListHtml(evs, isAlertParcel)}
                      </details>`
                    : `<div class="crm2-transit-hint">${noEvHint}</div>`}
                </div>`;
              }).join('')
            : (isArchivedOrd ? '' : '<div class="crm2-muted" style="margin-top:6px">暂未回传运单号</div>');

          const delManualBtn = isManualOrd && isSupervisorOrAdmin()
            ? `<button type="button" class="crm2-btn crm2-btn-danger crm2-btn-sm" data-crm2-del-manual-order="${esc(o.omsOrderId)}" data-ord-num="${esc(o.orderNumber)}" data-crm2-tip="删除补录订单" data-crm2-tip-sub="仅主管 / 管理员可操作，自动同步单不可删">删除</button>`
            : '';
          const ordBucket = isCancelledOrRefunded
            ? 'other'
            : (ordFulfillLow === 'delivered' ? 'delivered' : (isArchivedOrd ? 'archived' : 'active'));
          const progressOrArchiveHtml = isCancelledOrRefunded
            ? ''
            : (isArchivedOrd
              ? `<div class="crm2-archived-note" data-crm2-archived-note>${shipments.length ? '老站归档 · 仅同步下单/付款与运单号，未同步真实物流状态（不作为已签收依据，请以 17TRACK 为准）' : '老站归档 · 源表未附运单号与物流状态'}</div>`
              : renderStepBarHtml(o.fulfillmentStatus, { placedAt: o.placedAt, shippedAt: o.shippedAt, carrierShippedAt: deriveCarrierShippedAt(shipments, o.shippedAt), deliveredAt: o.deliveredAt, lastEventAt: firstEvAt }));
          return `<div class="crm2-order-card${isManualOrd ? ' is-manual' : ''}${(o.fulfillmentStatus === 'exception' || o.fulfillmentStatus === 'expired') ? ' is-alert' : ''}" data-crm2-ord-bucket="${ordBucket}">
            <div class="crm2-order-head">
              <div><span class="crm2-store-tag">${esc(isManualOrd ? (o.storeDomain || (o.orderRelationType === 'legacy_backfill' ? '老站历史' : 'WA 聊单')) : `${o.storeId} · ${o.storeDomain}`)}</span> <strong>${esc(o.orderNumber)}</strong> ${relBadge}</div>
              <div class="crm2-order-badges">
                <span class="crm2-pill is-${esc(o.orderStatus)}">${esc(ORDER_STATUS_ZH[o.orderStatus] || o.orderStatus)}</span>
                <span class="crm2-pill is-${esc(o.fulfillmentStatus)}">${esc(FULFILL_ZH[o.fulfillmentStatus] || o.fulfillmentStatus)}</span>
                <strong>$${esc(o.amount)} ${esc(o.currency)}</strong>
                ${!isManualOrd && !isCancelledOrRefunded ? `<button type="button" class="crm2-btn crm2-btn-sm crm2-btn-poster" data-crm2-poster-ord="${esc(o.omsOrderId)}" data-crm2-poster-no="${esc(o.orderNumber || '')}">履约图</button>` : ''}
                ${delManualBtn}
              </div>
            </div>
            <div class="crm2-order-dates">${orderDates.map((d) => `<span>${esc(d)}</span>`).join('')}${o.paymentMethod ? `<span>支付：${esc(o.paymentMethod)}</span>` : ''}</div>
            ${progressOrArchiveHtml}
            ${isManualOrd && o.note ? `<div class="crm2-muted" style="margin-top:4px">${esc(o.note)}</div>` : ''}
            ${childrenHtml}
            ${isManualOrd ? '' : shipHtml}
            ${renderOrderMiniCardHtml(o)}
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

    const addrLine = c.address
      ? [c.address.street, c.address.city, c.address.state, c.address.country].filter(Boolean).join(', ')
      : '';
    const postalCode = c.address?.postalCode || c.address?.postal_code || c.address?.zip || '';
    const buyersLabel = Array.from(new Set((c.stores || []).map((s) => s.mediaBuyerLabel || s.mediaBuyer).filter(Boolean))).join(' / ') || '未归属';
    const fpsSortedFirst = (c.fingerprints || [])
      .filter((f) => f && f.firstVisitedAt && parseMs(f.firstVisitedAt) > 0)
      .sort((a, b) => parseMs(a.firstVisitedAt) - parseMs(b.firstVisitedAt));
    const earliestFp = fpsSortedFirst[0] || null;
    const firstVisitIso = earliestFp?.firstVisitedAt || c.createdAt || null;
    const lastVisitIso = (c.fingerprints || [])
      .map((f) => f?.lastVisitedAt)
      .filter((x) => x && parseMs(x) > 0)
      .sort((a, b) => parseMs(b) - parseMs(a))[0] || null;
    const lcAt = c.lastContactAt || c.collisionBanner?.lastContactAt || null;
    const lcBy = c.lastContactBy || c.collisionBanner?.lastContactBy || '—';
    const lcCh = c.lastContactChannel || c.collisionBanner?.lastContactChannel || 'WhatsApp';
    const lastContactText = lcAt ? `${lcBy} · ${lcCh} · ${fmtTime(lcAt)}` : '暂无登记';

    const localMatch = (state.localBridge && localBridgeMatchesCustomer(state.localBridge, c))
      ? state.localBridge
      : (state.user?.role === 'agent' && typeof window.WA_FIND_LOCAL_CUSTOMER === 'function' ? window.WA_FIND_LOCAL_CUSTOMER(c) : null);
    const localQual = localMatch?.qualification && typeof localMatch.qualification === 'object' ? localMatch.qualification : {};
    const legacyQualEntries = localMatch
      ? [
          ['意向等级', localMatch.intentLevel],
          ['预计规模 / 预算', localQual.volume],
          ['核心咨询需求', localQual.demand],
          ['收件地区与时效', localQual.deliveryRegion],
          ['沟通时段偏好', localQual.commWindow],
          ['当前异议 / 卡点', localQual.objection],
        ].filter(([, v]) => String(v || '').trim())
      : [];
    const legacyQualHtml = legacyQualEntries.length > 0
      ? `<details class="crm2-legacy-archive crm2-legacy-qual" data-crm2-legacy-qual>
          <summary>历史画像记录（只读归档 · ${legacyQualEntries.length} 项）</summary>
          <dl class="crm2-legacy-qual-grid">
            ${legacyQualEntries.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(String(v).trim())}</dd></div>`).join('')}
          </dl>
        </details>`
      : '';

    const activeTab = ['overview', 'orders', 'email', 'info', 'timeline', 'all'].includes(state.profileTab)
      ? state.profileTab
      : 'overview';
    const showPanel = (name) => activeTab === 'all' || activeTab === name;
    const activeFormalCnt = formalOrders.filter((o) => {
      const ost = String(o.orderStatus || '').toLowerCase();
      const fst = String(o.fulfillmentStatus || 'unfulfilled').toLowerCase();
      return ost !== 'cancelled' && ost !== 'refunded' && fst !== 'delivered' && fst !== 'archived';
    }).length;
    const deliveredFormalCnt = formalOrders.filter((o) => {
      const ost = String(o.orderStatus || '').toLowerCase();
      return ost !== 'cancelled' && ost !== 'refunded' && String(o.fulfillmentStatus || '').toLowerCase() === 'delivered';
    }).length;
    const archivedFormalCnt = formalOrders.filter((o) => {
      const ost = String(o.orderStatus || '').toLowerCase();
      return ost !== 'cancelled' && ost !== 'refunded' && String(o.fulfillmentStatus || '').toLowerCase() === 'archived';
    }).length;
    const ordTabBadge = formalOrders.length + abandonedList.length;
    const rawTlList = Array.isArray(c.timeline) ? c.timeline : [];
    const tlList = rawTlList.slice();
    const hasFirstVisitAnchor = rawTlList.some((e) => e && (e.isMilestone || String(e.title || '').startsWith('首次进站')));
    if (firstVisitIso && !hasFirstVisitAnchor) {
      const isFpAnchor = Boolean(earliestFp?.firstVisitedAt);
      const attrNorm = earliestFp?.attributionNorm || earliestFp?.attribution?._norm || null;
      const attrParts = [];
      if (attrNorm?.channelLabel || attrNorm?.source) {
        attrParts.push([attrNorm.channelLabel || attrNorm.source, attrNorm.medium].filter(Boolean).join(' / '));
      }
      if (attrNorm?.campaign) attrParts.push(attrNorm.campaign);
      const anchorTitle = isFpAnchor
        ? `首次进站${earliestFp.storeDomain ? ` (${earliestFp.storeDomain})` : ''}`
        : '首次建档';
      const anchorDetail = isFpAnchor
        ? (attrParts.length ? `${attrParts.join(' · ')} · 客户最早进站锚点` : '独立站最早进站记录（只读锚点）')
        : '客户首次进入 SCRM 建档时间（只读锚点）';
      tlList.push({
        id: `milestone_first_visit_${c.id}`,
        storeId: earliestFp?.storeId || null,
        category: 'profile',
        title: anchorTitle,
        detail: anchorDetail,
        actor: isFpAnchor ? 'storefront' : 'system',
        occurredAt: firstVisitIso,
        isMilestone: true,
      });
      tlList.sort((a, b) => {
        const diff = parseMs(b.occurredAt) - parseMs(a.occurredAt);
        if (diff !== 0) return diff;
        return (a.isMilestone ? 1 : 0) - (b.isMilestone ? 1 : 0);
      });
    }
    const tlBucketOf = (cat) => {
      const k = String(cat || '').toLowerCase();
      if (k === 'order' || k === 'abandoned') return 'order';
      if (k === 'tracking' || k === 'delivered') return 'tracking';
      if (k === 'profile') return 'profile';
      if (k === 'whatsapp_summary' || k === 'contact' || k === 'whatsapp') return 'wa';
      if (k === 'email_inbound' || k === 'email_outbound' || k === 'email_suppression' || k === 'email') return 'email';
      return 'other';
    };
    const tlCatCounts = {
      all: tlList.length,
      order: tlList.filter((e) => tlBucketOf(e.category) === 'order').length,
      tracking: tlList.filter((e) => tlBucketOf(e.category) === 'tracking').length,
      profile: tlList.filter((e) => tlBucketOf(e.category) === 'profile').length,
      wa: tlList.filter((e) => tlBucketOf(e.category) === 'wa').length,
      email: tlList.filter((e) => tlBucketOf(e.category) === 'email').length,
    };
    const linkedCnt = (c.linkedIdentities || []).length;
    const infoLinkedCardHtml = linkedCnt
      ? linkedHtml
      : `<div class="crm2-card">
          <div class="crm2-card-head">
            <h4>已关联身份 (0)</h4>
            <button type="button" class="crm2-btn crm2-btn-sm" data-crm2-link-open-alt>+ 关联身份</button>
          </div>
          <div class="crm2-muted">暂无手动软关联的其他档案（同手机号或同邮箱已自动合并）。</div>
        </div>`;

    const emSum = c.emailSummary || {};
    const emBadge = emSum.awaitingReplyCount > 0 ? emSum.awaitingReplyCount : (emSum.messageCount || '');
    const tabDefs = [
      { id: 'overview', label: '概览与备注', count: activeTodos.length || '', alert: activeTodos.length > 0 },
      { id: 'orders', label: '订单与物流', count: ordTabBadge, alert: alertTransitCount > 0 },
      { id: 'email', label: '邮件往来', count: emBadge, alert: Boolean(emSum.awaitingReplyCount > 0 || emSum.suppressed) },
      { id: 'info', label: '基础资料', count: linkedCnt ? `+${linkedCnt}` : '', alert: false },
      { id: 'timeline', label: '时间线', count: tlList.length, alert: false },
    ];

    box.innerHTML = `
      ${collisionHtml}
      ${unlinkedPaymentHtml}
      <div class="crm2-hero-card is-compact">
        <div class="crm2-hero-top">
          <div class="crm2-hero-id">
            <div class="crm2-avatar-upload-wrap">
              <button type="button" class="crm2-avatar-upload-btn" id="crm2-btn-upload-avatar" title="点击上传/更换客户头像（永久保存至 SCRM 资产库，不受 WhatsApp 掉线影响）；右键可恢复自动获取" aria-label="上传或更换客户头像">
                ${avatarHtml(c, true)}
                <span class="crm2-avatar-upload-badge" aria-hidden="true">换图</span>
              </button>
              <input type="file" id="crm2-avatar-file-input" accept="image/jpeg,image/png,image/webp,image/gif" hidden>
            </div>
            <div class="crm2-hero-id-text">
              <div class="crm2-hero-title-row">
                ${rankButtonHtml(c, 'lg')}
                <h3>${esc(c.name || '未命名客户')}</h3>
                ${statusPillBtnHtml(c)}
                ${initiationPillHtml(c.initiation, true)}
                ${broadcastMarkBadgeHtml(c.id)}
              </div>
              ${namePartsHtml(c, 'hero')}
              <div class="crm2-hero-sub">
                <span>${esc(c.primaryPhone || (c.phones.length ? c.phones[0] : '无手机号'))}</span>
                ${c.primaryPhone && !isPiiMasked() ? `<button type="button" class="crm2-btn crm2-btn-xs crm2-btn-ghost" data-crm2-copy="${esc(c.primaryPhone)}">复制</button>` : ''}
                ${c.primaryEmail ? `<span>·</span><span class="crm2-hero-email">${esc(c.primaryEmail)}</span>${!isPiiMasked() ? `<button type="button" class="crm2-btn crm2-btn-xs crm2-btn-ghost" data-crm2-copy="${esc(c.primaryEmail)}">复制</button>` : ''}` : ''}
                <span>·</span>
                <span>语言：${esc(c.language || '—')}</span>
                <span>·</span>
                <span>编号 ${esc(c.id.slice(0, 14))}</span>
              </div>
            </div>
          </div>
          <div class="crm2-btn-row">
            ${c.phones.length && state.user?.role === 'agent' ? '<button type="button" class="crm2-btn crm2-btn-green" id="crm2-btn-open-wa">发 WhatsApp</button>' : ''}
            ${(c.primaryEmail || (c.emails && c.emails.length)) ? `<button type="button" class="crm2-btn${!c.phones.length ? ' crm2-btn-indigo' : ''}" id="crm2-btn-open-email">发邮件${emSum.awaitingReplyCount ? ` (${emSum.awaitingReplyCount})` : ''}</button>` : ''}
            ${localMatch?.id && state.user?.role === 'agent' ? '<button type="button" class="crm2-btn" id="crm2-btn-schedule-followup">安排跟进</button>' : ''}
            <button type="button" class="crm2-btn" id="crm2-btn-record-contact">登记已联系</button>
            <button type="button" class="crm2-btn" id="crm2-btn-link-open">关联身份</button>
            ${state.user?.role !== 'supervisor' ? '<button type="button" class="crm2-btn crm2-btn-bc" id="crm2-btn-enqueue-bc" title="将该客户挂入群发队列">挂入群发</button>' : ''}
          </div>
        </div>
        <div class="crm2-hero-stats" data-crm2-hero-stats>
          <div class="crm2-hstat-wrap is-paid-tip" data-crm2-paid-summary-host>
            <button type="button" class="crm2-hstat" data-crm2-jump-tab="orders" data-crm2-jump-ord="all" aria-label="累计成交，悬停查看每笔订单汇总">
              <span class="crm2-hstat-label-row"><span>累计成交</span><em class="crm2-hstat-tip-hint" aria-hidden="true">明细 ▾</em></span>
              <strong>${c.orderSummary.paidCount} 单 · $${esc(c.orderSummary.totalSpent)}</strong>
            </button>
            ${paidTooltipHtml}
          </div>
          <button type="button" class="crm2-hstat${alertTransitCount ? ' is-alert' : (transitEntries.length ? ' is-active' : '')}" data-crm2-jump-tab="orders" data-crm2-jump-ord="active">
            <span>在途 / 异常</span>
            <strong>${transitEntries.length} 件${alertTransitCount ? `（${alertTransitCount} 异常）` : ''}</strong>
          </button>
          <button type="button" class="crm2-hstat${abandonedList.length ? ' is-warn' : ''}" data-crm2-jump-tab="orders" data-crm2-jump-ord="abandoned">
            <span>待转化弃单</span>
            <strong>${abandonedList.length} 笔</strong>
          </button>
        </div>
      </div>

      <nav class="crm2-profile-tabs" role="tablist" aria-label="客户档案模块" data-crm2-profile-tabs>
        <div class="crm2-profile-tab-group">
          ${tabDefs.map((t) => `<button type="button" role="tab" class="crm2-ptab${activeTab === t.id ? ' active' : ''}" data-crm2-profile-tab="${t.id}" aria-selected="${activeTab === t.id ? 'true' : 'false'}">
            ${t.alert ? '<span class="crm2-ptab-dot" aria-hidden="true"></span>' : ''}
            <span>${esc(t.label)}</span>
            ${t.count !== '' && t.count !== 0 ? `<b>${esc(t.count)}</b>` : ''}
          </button>`).join('')}
        </div>
        <button type="button" class="crm2-ptab-all${activeTab === 'all' ? ' active' : ''}" data-crm2-profile-tab="${activeTab === 'all' ? 'overview' : 'all'}" aria-pressed="${activeTab === 'all' ? 'true' : 'false'}" title="切换单模块聚焦或一次性展开全部内容">${activeTab === 'all' ? '收起为分栏' : '展开全部'}</button>
      </nav>

      <section class="crm2-tab-panel" data-crm2-tab-panel="overview"${showPanel('overview') ? '' : ' hidden'}>
        <div id="crm2-link-sug-slot">${renderLinkSuggestionsCardHtml(c, state.detailSuggestions)}</div>
        ${todosHtml}
        ${transitHtml}
        <div class="crm2-card">
          <div class="crm2-card-head">
            <h4>${isSupervisorOrAdmin() ? '核心状态（真源）与备注' : '团队共享状态（只读）与我的跟进笔记'}</h4>
            <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary" id="crm2-profile-save">${isSupervisorOrAdmin() ? '保存属性' : '保存我的备注/标签'}</button>
          </div>
          <div class="crm2-edit-grid">
            <div class="crm2-field crm2-field-full">
              <span>${isSupervisorOrAdmin() ? '客户等级（真源最高级 · 主管可手动覆写）' : '客户等级（团队共享真源 · 随事件流自动更新，仅主管可手动调整）'}</span>
              <select id="crm2-edit-tier" class="crm2-sr-select" aria-label="客户等级"${isSupervisorOrAdmin() ? '' : ' disabled'}>
                ${TIERS.map((t) => `<option value="${t}" ${normTier(c.tier) === t ? 'selected' : ''}>${t} 级 · ${RANK_META[t].short}</option>`).join('')}
              </select>
              <div class="crm2-drawer-rank-bar${isSupervisorOrAdmin() ? '' : ' is-readonly'}" data-crm2-drawer-ranks>
                ${TIERS.map((t) => `<button type="button" class="crm2-drawer-rank-card is-${t}${normTier(c.tier) === t ? ' is-active' : ''}" data-crm2-drawer-tier="${t}"${isSupervisorOrAdmin() ? '' : ' disabled'} data-crm2-tip-host data-crm2-tip="${esc(RANK_META[t].label)}" data-crm2-tip-sub="${esc(RANK_META[t].desc)}${isSupervisorOrAdmin() ? ' · 点击切换' : ' · 仅主管可手动调整'}" data-crm2-tip-tier="${t}">${rankBadgeHtml(t, 'sm')}<span>${t} 级</span></button>`).join('')}
              </div>
            </div>
            ${isSupervisorOrAdmin()
              ? `<label class="crm2-field">
                  <span>客户流转状态</span>
                  <select id="crm2-edit-status" class="crm2-select">
                    <option value="">自动识别（当前：${esc(CUST_STATUS_ZH[c.customerStatus] || '未标记')}）</option>
                    ${STATUS_DEFS.map(([id, lbl]) => `<option value="${id}" ${c.explicitCustomerStatus === id ? 'selected' : ''}>${lbl}</option>`).join('')}
                  </select>
                </label>`
              : `<div class="crm2-field">
                  <span>客户流转状态 <em class="crm2-field-hint">团队共享</em></span>
                  <div class="crm2-readonly-field" data-crm2-readonly-status>
                    <span class="crm2-pill is-${esc(c.customerStatus || 'unfulfilled')}">${esc(CUST_STATUS_ZH[c.customerStatus] || '未标记')}</span>
                    <span class="crm2-readonly-tag">随事件流自动更新</span>
                  </div>
                  <select id="crm2-edit-status" class="crm2-sr-select" aria-hidden="true" tabindex="-1" disabled>
                    <option value="">自动识别（当前：${esc(CUST_STATUS_ZH[c.customerStatus] || '未标记')}）</option>
                    ${STATUS_DEFS.map(([id, lbl]) => `<option value="${id}" ${c.explicitCustomerStatus === id ? 'selected' : ''}>${lbl}</option>`).join('')}
                  </select>
                </div>`}
            ${!isSupervisorOrAdmin()
              ? `<label class="crm2-field">
                  <span>我的备注名 <em class="crm2-field-hint">仅自己可见</em></span>
                  <input id="crm2-edit-alias" class="crm2-input" value="${esc(c.myProfile?.aliasName || '')}" placeholder="留空显示真源姓名：${esc(c.name || '')}">
                </label>`
              : ''}
            <div class="crm2-field${!isSupervisorOrAdmin() ? ' crm2-field-full' : ''}">
              <span>${isSupervisorOrAdmin() ? '系统 / 团队共享标签' : '我的标签'} <em class="crm2-field-hint">按 Enter 或逗号添加，点击 × 移除</em></span>
              <div class="crm2-tag-editor" data-crm2-tag-editor>
                ${(isSupervisorOrAdmin() ? (c.systemTags || c.tags || []) : (c.myProfile?.tags || [])).map((tg) => `<span class="crm2-tag-editor-chip" data-tag-val="${esc(tg)}"><span>${esc(tg)}</span><button type="button" data-crm2-tag-rm aria-label="移除标签 ${esc(tg)}">×</button></span>`).join('')}
                <input type="text" class="crm2-tag-editor-input" id="crm2-edit-tags-input" placeholder="输入标签如 VIP、高意向、复购老客，按 Enter 添加…" autocomplete="off">
              </div>
              <input type="hidden" id="crm2-edit-tags" value="${esc((isSupervisorOrAdmin() ? (c.systemTags || c.tags || []) : (c.myProfile?.tags || [])).join(', '))}">
            </div>
            <label class="crm2-field crm2-field-full">
              <span>${isSupervisorOrAdmin() ? '团队公共备注' : '我的跟进备注'} <em class="crm2-field-hint">${isSupervisorOrAdmin() ? '全体客服可见' : '独立存储，同事可只读查看'}</em></span>
              <textarea id="crm2-edit-notes" class="crm2-textarea" rows="3" placeholder="记录客户需求、沟通偏好或售后注意事项…">${esc(isSupervisorOrAdmin() ? (c.sharedNotes ?? c.notes ?? '') : (c.myProfile?.notes || ''))}</textarea>
            </label>
            ${(() => {
              const myKey = c.myProfile?.agentSite || '';
              const peers = isCrossIsolated()
                ? []
                : (c.agentProfiles || []).filter((p) => (isSupervisorOrAdmin() || p.agentSite !== myKey) && (p.aliasName || p.notes || (p.tags && p.tags.length)));
              const sysTags = !isSupervisorOrAdmin() && (c.systemTags || []).length
                ? `<div class="crm2-peer-item"><strong>系统 / 公共标签</strong><div class="crm2-row-tags">${c.systemTags.map((tg) => `<span class="crm2-tag">${esc(tg)}</span>`).join('')}</div></div>`
                : '';
              const sharedNoteHtml = !isSupervisorOrAdmin() && c.sharedNotes && c.sharedNotes !== (c.myProfile?.notes || '')
                ? `<div class="crm2-peer-item"><strong>团队公共备注</strong><p>${esc(c.sharedNotes)}</p></div>`
                : '';
              const peerCards = peers.map((p) => `<div class="crm2-peer-item">
                <div class="crm2-peer-head"><strong>${esc(p.agentName || p.agentSite)}</strong>${p.aliasName ? `<span>备注名：${esc(p.aliasName)}</span>` : ''}${p.updatedAt ? `<small>${esc(fmtRelShort(p.updatedAt))}</small>` : ''}</div>
                ${(p.tags || []).length ? `<div class="crm2-row-tags">${p.tags.map((tg) => `<span class="crm2-tag">${esc(tg)}</span>`).join('')}</div>` : ''}
                ${p.notes ? `<p>${esc(p.notes)}</p>` : ''}
              </div>`).join('');
              return (sysTags || sharedNoteHtml || peerCards)
                ? `<div class="crm2-field crm2-field-full crm2-peer-notes"><span>${isSupervisorOrAdmin() ? '各客服跟进笔记汇总（只读）' : '团队线索共享 · 同事备注与标签（只读）'}</span><div class="crm2-peer-list">${sysTags}${sharedNoteHtml}${peerCards}</div></div>`
                : '';
            })()}
          </div>
        </div>
      </section>

      <section class="crm2-tab-panel" data-crm2-tab-panel="orders"${showPanel('orders') ? '' : ' hidden'}>
        <div class="crm2-card" id="crm2-orders-card">
          <div class="crm2-card-head">
            <h4>订单与物流追踪</h4>
            <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary" id="crm2-btn-toggle-manual-ord">+ 补录订单</button>
          </div>
          <form class="crm2-manual-ord-form" id="crm2-manual-ord-form" hidden>
            <div class="crm2-manual-ord-tip">用于补录<strong>老站历史单</strong>或<strong>WhatsApp 聊单成交单</strong>。请填写<strong>原始付款日期</strong>（老站单按该日期归档，不虚增今日/近 7 日业绩；仅主管/管理员可删除）。</div>
            <div class="crm2-edit-grid">
              <label class="crm2-field">
                <span>订单类型 *</span>
                <select name="orderType" class="crm2-select">
                  <option value="legacy_backfill">老站历史单</option>
                  <option value="chat_sale">WhatsApp 聊单单</option>
                </select>
              </label>
              <label class="crm2-field">
                <span>原始付款日期 *</span>
                <input name="placedDate" type="date" class="crm2-input" required max="${(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })()}">
              </label>
              <label class="crm2-field">
                <span>成交金额 (必须 &gt; 0) *</span>
                <input name="amount" type="number" step="0.01" min="0.01" max="1000000" class="crm2-input" required placeholder="例如 189.00">
              </label>
              <label class="crm2-field">
                <span>订单号（留空自动生成）</span>
                <input name="orderNumber" class="crm2-input" maxlength="64" placeholder="如 #OLD-10293">
              </label>
              <label class="crm2-field">
                <span>来源站点 / 渠道</span>
                <input name="storeDomain" class="crm2-input" maxlength="80" placeholder="如 oldstore.com 或 私域转账">
              </label>
              <label class="crm2-field">
                <span>收款方式</span>
                <input name="paymentMethod" class="crm2-input" maxlength="40" placeholder="如 PayPal / Zelle / 卡支付">
              </label>
              <label class="crm2-field">
                <span>履约状态</span>
                <select name="fulfillmentStatus" class="crm2-select">
                  <option value="delivered" selected>已妥投</option>
                  <option value="archived">物流未同步（老站归档）</option>
                  <option value="in_transit">运输中</option>
                  <option value="label_created">已出单号</option>
                  <option value="unfulfilled">待发货</option>
                </select>
              </label>
              <label class="crm2-field">
                <span>商品摘要</span>
                <input name="itemSummary" class="crm2-input" maxlength="200" placeholder="如 Tirzepatide 15mg ×2">
              </label>
              ${isSupervisorOrAdmin()
                ? `<label class="crm2-field">
                    <span>业绩计入客服</span>
                    <select name="ownerUsername" class="crm2-select">
                      <option value="">自动（默认来源客服）</option>
                      ${agentOptionList().map((a) => `<option value="${esc(a.username)}" ${(c.mediaBuyer || '').toLowerCase() === a.username ? 'selected' : ''}>${esc(a.name)}（${esc(a.username)}）</option>`).join('')}
                    </select>
                  </label>`
                : ''}
              <label class="crm2-field crm2-field-full">
                <span>备注</span>
                <input name="note" class="crm2-input" maxlength="400" placeholder="老站截图/核对说明（自动记录补录人${isSupervisorOrAdmin() ? '' : '并计入本人业绩'}）">
              </label>
            </div>
            <div class="crm2-manual-ord-foot">
              <label class="crm2-chk-inline"><input type="checkbox" name="upgradeToS" checked><span>事件流自动升为 S 级 / 已成交（老站历史单按原付款日记录，不虚增今日升级）</span></label>
              <div class="crm2-btn-row">
                <button type="button" class="crm2-btn crm2-btn-sm" id="crm2-manual-ord-cancel">取消</button>
                <button type="submit" class="crm2-btn crm2-btn-sm crm2-btn-green">确认补录</button>
              </div>
            </div>
          </form>
          <div class="crm2-kpi-strip">
            <div><span>累计成交单数</span><strong>${c.orderSummary.paidCount}</strong></div>
            <div><span>累计消费总额</span><strong>$${esc(c.orderSummary.totalSpent)}</strong></div>
            <div><span>活跃未付弃单</span><strong>${c.orderSummary.activeAbandonedCount}</strong></div>
            <div><span>在途 / 异常包裹</span><strong>${c.orderSummary.inTransitOrExceptionCount}</strong></div>
          </div>
          ${(formalOrders.length + abandonedList.length) > 1
            ? `<div class="crm2-subfilter-row" role="group" aria-label="订单筛选" data-crm2-ord-filters>
                <button type="button" class="crm2-subchip${state.profileOrderFilter === 'all' ? ' active' : ''}" data-crm2-ord-filter="all">全部 <b>${formalOrders.length + abandonedList.length}</b></button>
                <button type="button" class="crm2-subchip${state.profileOrderFilter === 'active' ? ' active' : ''}" data-crm2-ord-filter="active">在途 / 待发 <b>${activeFormalCnt}</b></button>
                <button type="button" class="crm2-subchip${state.profileOrderFilter === 'abandoned' ? ' active' : ''}" data-crm2-ord-filter="abandoned">待转化弃单 <b>${abandonedList.length}</b></button>
                <button type="button" class="crm2-subchip${state.profileOrderFilter === 'delivered' ? ' active' : ''}" data-crm2-ord-filter="delivered">已妥投 <b>${deliveredFormalCnt}</b></button>
                ${archivedFormalCnt ? `<button type="button" class="crm2-subchip${state.profileOrderFilter === 'archived' ? ' active' : ''}" data-crm2-ord-filter="archived">老站归档 <b>${archivedFormalCnt}</b></button>` : ''}
              </div>`
            : ''}
          <div id="crm2-orders-list-wrap">
            ${abandonedHtml}
            ${ordersHtml}
          </div>
          <div class="crm2-muted crm2-subfilter-empty" id="crm2-ord-filter-empty" hidden>当前筛选条件下暂无订单</div>
          ${legacyHtml}
        </div>
      </section>

      <section class="crm2-tab-panel" data-crm2-tab-panel="info"${showPanel('info') ? '' : ' hidden'}>
        <div class="crm2-card">
          <div class="crm2-card-head"><h4>基础联系与归属资料</h4></div>
          <div class="crm2-atomic-grid" data-crm2-atomic-grid>
            <div class="crm2-atomic-item">
              <span>姓名</span>
              <strong>${esc(c.name || '未填')}</strong>
              ${(() => {
                const np = resolveCustomerNameParts(c);
                const mainRow = namePartsHtml(c, 'info');
                const storeRow = np.storeFirst
                  ? `<div class="crm2-store-realname">独立站实名：<button type="button" class="crm2-fname-copy-btn is-sm is-subtle" data-crm2-copy="${esc(np.storeFirst)}" data-crm2-copy-msg="${esc(`已复制独立站实名：${np.storeFirst}`)}" title="点击复制独立站下单名"><em class="crm2-np-tag is-first">名</em><span class="crm2-np-val">${esc(np.storeFirst)}</span>${NAME_COPY_SVG}</button>${np.storeLast ? `<span class="crm2-lname-pill is-sm"><em class="crm2-np-tag is-last">姓</em><span class="crm2-np-val">${esc(np.storeLast)}</span></span>` : ''}</div>`
                  : '';
                return mainRow + storeRow;
              })()}
            </div>
            <div class="crm2-atomic-item"><span>手机号</span><strong>${esc(c.phones.join(' / ') || '未留手机号')}</strong></div>
            <div class="crm2-atomic-item"><span>邮箱</span><strong>${esc(c.emails.join(' / ') || '未留邮箱')}</strong></div>
            <div class="crm2-atomic-item"><span>涉及站点投手</span><strong>${esc(buyersLabel)}</strong></div>
            ${isCrossIsolated() ? '' : `<div class="crm2-atomic-item"><span>共跟客服</span><strong>${(c.coAgents || []).length ? (c.coAgents || []).map((a) => `<span class="crm2-coagent-chip">${esc(a.name || a.siteId)}${a.hasWa ? '·WA' : ''}${a.hasStore ? '·站' : ''}</span>`).join(' ') : '—'}</strong></div>`}
            <div class="crm2-atomic-item"><span>地址</span><strong>${esc(addrLine || '未采集')}</strong></div>
            <div class="crm2-atomic-item"><span>邮编</span><strong>${esc(postalCode || '未采集')}</strong></div>
            <div class="crm2-atomic-item"><span>进站时间</span><strong>首访：${esc(fmtTime(firstVisitIso))}${lastVisitIso ? ' · 复访：' + esc(fmtTime(lastVisitIso)) : ''}</strong></div>
            <div class="crm2-atomic-item" data-crm2-initiation-info>
              <span>首次建联</span>
              <strong>${c.initiation ? `${initiationPillHtml(c.initiation, false)}${c.initiation.initiatedAt ? ` <small class="crm2-muted">${esc(fmtTime(c.initiation.initiatedAt))}</small>` : ''}` : '暂未建联'}</strong>
              ${c.initiation ? `<div class="crm2-muted" style="font-size:11.5px;margin-top:2px">${c.initiation.greetingEligible ? '实时新客首条主动进线 · 符合后续自动开场白条件' : (c.initiation.initiatedBy === 'customer' ? '存量/老客或非首触 · 自动开场白将自动跳过' : (c.initiation.channel === 'system_noise' ? '已识别为系统/非客户噪音 · 已屏蔽' : '客服主动触达或超长历史会话 · 不触发自动开场白'))}</div>` : ''}
            </div>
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
        ${infoLinkedCardHtml}
        ${legacyQualHtml}
        ${isSupervisorOrAdmin()
          ? `<div class="crm2-card crm2-danger-zone">
              <div>
                <strong>物理移除客户档案（测试号 / 无效数据）</strong>
                <div class="crm2-muted">将从统一客户库彻底物理清除 <b>${1 + linkedCnt}</b> 份档案、<b>${formalOrders.length}</b> 笔订单、<b>${(c.orders || []).length - formalOrders.length}</b> 笔弃单及全部足迹/待办/通知（不影响手机端 WhatsApp 历史）。</div>
                ${linkedCnt ? `<div class="crm2-danger-warn">注意：当前包含 ${linkedCnt} 份已关联身份，删除将移除整个集群；如混入真实客户，请先在上方「已关联身份」中解除绑定。</div>` : ''}
              </div>
              <button type="button" class="crm2-btn crm2-btn-danger crm2-btn-sm" id="crm2-btn-delete-customer">物理移除</button>
            </div>`
          : ''}
      </section>

      <section class="crm2-tab-panel" data-crm2-tab-panel="email"${showPanel('email') ? '' : ' hidden'}>
        <div id="crm2-profile-email-host" data-crm2-email-cid="${esc(c.id)}">
          <div class="crm2-em-loading">正在加载邮件往来…</div>
        </div>
      </section>

      <section class="crm2-tab-panel" data-crm2-tab-panel="timeline"${showPanel('timeline') ? '' : ' hidden'}>
        <div class="crm2-card">
          <div class="crm2-card-head"><h4>客户时间线 (${tlList.length})</h4></div>
          ${tlList.length > 0
            ? `<div class="crm2-subfilter-row" role="group" aria-label="时间线筛选" data-crm2-tl-filters>
                <button type="button" class="crm2-subchip${state.profileTimelineFilter === 'all' ? ' active' : ''}" data-crm2-tl-filter="all">全部 <b>${tlCatCounts.all}</b></button>
                ${tlCatCounts.order ? `<button type="button" class="crm2-subchip${state.profileTimelineFilter === 'order' ? ' active' : ''}" data-crm2-tl-filter="order">订单 / 弃单 <b>${tlCatCounts.order}</b></button>` : ''}
                ${tlCatCounts.tracking ? `<button type="button" class="crm2-subchip${state.profileTimelineFilter === 'tracking' ? ' active' : ''}" data-crm2-tl-filter="tracking">物流节点 <b>${tlCatCounts.tracking}</b></button>` : ''}
                ${tlCatCounts.profile ? `<button type="button" class="crm2-subchip${state.profileTimelineFilter === 'profile' ? ' active' : ''}" data-crm2-tl-filter="profile">站内行为 <b>${tlCatCounts.profile}</b></button>` : ''}
                ${tlCatCounts.wa ? `<button type="button" class="crm2-subchip${state.profileTimelineFilter === 'wa' ? ' active' : ''}" data-crm2-tl-filter="wa">WhatsApp <b>${tlCatCounts.wa}</b></button>` : ''}
                ${tlCatCounts.email ? `<button type="button" class="crm2-subchip${state.profileTimelineFilter === 'email' ? ' active' : ''}" data-crm2-tl-filter="email">邮件 <b>${tlCatCounts.email}</b></button>` : ''}
              </div>`
            : ''}
          <div class="crm2-timeline" id="crm2-tl-list">
            ${tlList.length ? tlList.map((e) => `<div class="crm2-tl-row${e.isMilestone ? ' is-milestone' : ''}" data-crm2-tl-cat="${tlBucketOf(e.category)}"${e.isMilestone ? ' data-crm2-tl-milestone="1"' : ''}><span class="crm2-muted">${esc(fmtTime(e.occurredAt))}</span>${e.isMilestone ? ' <span class="crm2-tl-anchor-badge">里程碑</span>' : ''} <strong>${esc(e.title)}</strong> ${esc(e.detail)}</div>`).join('') : '<div class="crm2-muted">暂无时间线记录</div>'}
          </div>
          <div class="crm2-muted crm2-subfilter-empty" id="crm2-tl-filter-empty" hidden>该分类暂无时间线记录</div>
        </div>
      </section>
    `;

    const switchProfileTab = (nextTab, { scrollToBar = false } = {}) => {
      const target = ['overview', 'orders', 'email', 'info', 'timeline', 'all'].includes(nextTab) ? nextTab : 'overview';
      state.profileTab = target;
      box.querySelectorAll('[data-crm2-tab-panel]').forEach((panel) => {
        panel.hidden = !(target === 'all' || panel.dataset.crm2TabPanel === target);
      });
      if (target === 'email' || target === 'all') {
        ensureProfileEmailLoaded(c.id, { renderOnlyIfLoaded: target === 'all' && state.profileEmailCustomerId === c.id });
      }
      box.querySelectorAll('.crm2-ptab[data-crm2-profile-tab]').forEach((btn) => {
        const isAct = btn.dataset.crm2ProfileTab === target;
        btn.classList.toggle('active', isAct);
        btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
      });
      const allBtn = box.querySelector('.crm2-ptab-all');
      if (allBtn) {
        const isAll = target === 'all';
        allBtn.classList.toggle('active', isAll);
        allBtn.dataset.crm2ProfileTab = isAll ? 'overview' : 'all';
        allBtn.setAttribute('aria-pressed', isAll ? 'true' : 'false');
        allBtn.textContent = isAll ? '收起为分栏' : '展开全部';
      }
      if (scrollToBar) {
        box.scrollTop = 0;
      }
    };

    const applyOrderSubFilter = (nextF) => {
      const f = ['all', 'active', 'abandoned', 'delivered', 'archived'].includes(nextF) ? nextF : 'all';
      state.profileOrderFilter = f;
      box.querySelectorAll('[data-crm2-ord-filter]').forEach((b) => b.classList.toggle('active', b.dataset.crm2OrdFilter === f));
      const wrap = box.querySelector('#crm2-orders-list-wrap');
      if (!wrap) return;
      let vis = 0;
      wrap.querySelectorAll('.crm2-abandoned-card').forEach((el) => {
        const show = f === 'all' || f === 'abandoned';
        el.hidden = !show;
        if (show) vis += 1;
      });
      wrap.querySelectorAll('.crm2-order-card[data-crm2-ord-bucket]').forEach((el) => {
        const bk = el.dataset.crm2OrdBucket;
        const show = f === 'all' || bk === f;
        el.hidden = !show;
        if (show) vis += 1;
      });
      const emptyEl = box.querySelector('#crm2-ord-filter-empty');
      if (emptyEl) emptyEl.hidden = (formalOrders.length + abandonedList.length === 0) || vis > 0;
    };

    const applyTimelineSubFilter = (nextF) => {
      const f = ['all', 'order', 'tracking', 'profile', 'wa'].includes(nextF) ? nextF : 'all';
      state.profileTimelineFilter = f;
      box.querySelectorAll('[data-crm2-tl-filter]').forEach((b) => b.classList.toggle('active', b.dataset.crm2TlFilter === f));
      const wrap = box.querySelector('#crm2-tl-list');
      if (!wrap) return;
      let vis = 0;
      wrap.querySelectorAll('[data-crm2-tl-cat]').forEach((el) => {
        const show = f === 'all' || el.dataset.crm2TlCat === f;
        el.hidden = !show;
        if (show) vis += 1;
      });
      const emptyEl = box.querySelector('#crm2-tl-filter-empty');
      if (emptyEl) emptyEl.hidden = tlList.length === 0 || vis > 0;
    };

    applyOrderSubFilter(state.profileOrderFilter);
    applyTimelineSubFilter(state.profileTimelineFilter);

    box.querySelectorAll('[data-crm2-profile-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchProfileTab(btn.dataset.crm2ProfileTab, { scrollToBar: true }));
    });
    box.querySelectorAll('[data-crm2-jump-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        switchProfileTab(btn.dataset.crm2JumpTab, { scrollToBar: true });
        if (btn.dataset.crm2JumpOrd) applyOrderSubFilter(btn.dataset.crm2JumpOrd);
      });
    });
    box.querySelectorAll('[data-crm2-ord-filter]').forEach((btn) => {
      btn.addEventListener('click', () => applyOrderSubFilter(btn.dataset.crm2OrdFilter));
    });
    box.querySelectorAll('[data-crm2-tl-filter]').forEach((btn) => {
      btn.addEventListener('click', () => applyTimelineSubFilter(btn.dataset.crm2TlFilter));
    });
    box.querySelector('[data-crm2-link-open-alt]')?.addEventListener('click', () => {
      box.querySelector('#crm2-btn-link-open')?.click();
    });

    box.querySelector('#crm2-btn-open-wa')?.addEventListener('click', () => openWhatsAppForCustomer(c));
    box.querySelector('#crm2-btn-enqueue-bc')?.addEventListener('click', () => {
      enqueueCustomersToBroadcast({
        customerIds: [c.id],
        label: c.name || c.primaryPhone || c.primaryEmail || '该客户',
        sourceEntry: 'profile',
      });
    });
    box.querySelector('#crm2-btn-open-email')?.addEventListener('click', () => {
      switchProfileTab('email', { scrollToBar: true });
      setTimeout(() => box.querySelector('#crm2-profile-email-host textarea[name="text"]')?.focus(), 120);
    });
    if (showPanel('email')) {
      ensureProfileEmailLoaded(c.id);
    }
    box.querySelector('#crm2-btn-schedule-followup')?.addEventListener('click', () => {
      if (localMatch?.id && typeof window.WA_OPEN_FOLLOWUP === 'function') {
        window.WA_OPEN_FOLLOWUP(localMatch.id);
      }
    });
    box.querySelector('#crm2-btn-jump-orders')?.addEventListener('click', () => {
      switchProfileTab('orders', { scrollToBar: true });
      applyOrderSubFilter('all');
    });
    box.querySelector('[data-crm2-pick-rank]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      openRankPopover(e.currentTarget, c.id, c.tier || '');
    });
    box.querySelector('[data-crm2-pick-status]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      openStatusPopover(e.currentTarget, c.id, c.customerStatus || '');
    });
    box.querySelectorAll('[data-crm2-drawer-tier]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!isSupervisorOrAdmin()) return;
        const val = btn.dataset.crm2DrawerTier;
        const sel = box.querySelector('#crm2-edit-tier');
        if (sel) sel.value = val;
        quickSetTier(c.id, val);
      });
    });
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
      openLinkModal(c.id);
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
    // Interactive Tag Chip Editor wiring (syncs seamlessly into #crm2-edit-tags)
    const tagEditor = box.querySelector('[data-crm2-tag-editor]');
    const tagHidden = box.querySelector('#crm2-edit-tags');
    const tagInput = box.querySelector('#crm2-edit-tags-input');
    if (tagEditor && tagHidden && tagInput) {
      const readTagList = () => [...tagEditor.querySelectorAll('.crm2-tag-editor-chip')].map((el) => el.dataset.tagVal).filter(Boolean);
      const syncTagHidden = () => {
        tagHidden.value = readTagList().join(', ');
      };
      const addTagsFromStr = (raw) => {
        const incoming = String(raw || '').split(/[,，、]/).map((s) => s.trim()).filter(Boolean);
        if (!incoming.length) return;
        const existing = new Set(readTagList().map((t) => t.toLowerCase()));
        for (const t of incoming) {
          if (existing.has(t.toLowerCase())) continue;
          existing.add(t.toLowerCase());
          const chip = document.createElement('span');
          chip.className = 'crm2-tag-editor-chip';
          chip.dataset.tagVal = t;
          chip.innerHTML = `<span>${esc(t)}</span><button type="button" data-crm2-tag-rm aria-label="移除标签 ${esc(t)}">×</button>`;
          tagEditor.insertBefore(chip, tagInput);
        }
        syncTagHidden();
      };
      tagEditor.addEventListener('click', (ev) => {
        const rmBtn = ev.target.closest?.('[data-crm2-tag-rm]');
        if (rmBtn) {
          rmBtn.closest('.crm2-tag-editor-chip')?.remove();
          syncTagHidden();
          tagInput.focus();
          return;
        }
        tagInput.focus();
      });
      tagInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ',' || ev.key === '，') {
          ev.preventDefault();
          addTagsFromStr(tagInput.value);
          tagInput.value = '';
        } else if (ev.key === 'Backspace' && !tagInput.value) {
          const chips = tagEditor.querySelectorAll('.crm2-tag-editor-chip');
          if (chips.length) {
            chips[chips.length - 1].remove();
            syncTagHidden();
          }
        }
      });
      tagInput.addEventListener('blur', () => {
        if (tagInput.value.trim()) {
          addTagsFromStr(tagInput.value);
          tagInput.value = '';
        }
      });
    }

    box.querySelector('#crm2-profile-save')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const pendingTagIn = box.querySelector('#crm2-edit-tags-input');
        if (pendingTagIn && pendingTagIn.value.trim()) pendingTagIn.blur();
        const isSup = isSupervisorOrAdmin();
        const prevTags = Array.isArray(isSup ? (c.systemTags || c.tags) : c.myProfile?.tags) ? [...(isSup ? (c.systemTags || c.tags) : c.myProfile?.tags)] : [];
        const rawTags = document.getElementById('crm2-edit-tags').value;
        const tags = rawTags.split(/[,，、]/).map((s) => s.trim()).filter(Boolean);
        const notes = document.getElementById('crm2-edit-notes').value;
        const body = isSup
          ? {
              tier: document.getElementById('crm2-edit-tier').value,
              customerStatus: document.getElementById('crm2-edit-status').value,
              tags,
              notes,
            }
          : {
              aliasName: document.getElementById('crm2-edit-alias')?.value || '',
              tags,
              notes,
            };
        await api(`/api/crm/customers/${encodeURIComponent(c.id)}`, {
          method: 'PATCH',
          body,
        });
        showMsg(isSup ? '真源档案已保存' : '我的跟进备注与标签已保存');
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
    box.querySelectorAll('[data-crm2-copy]').forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation();
      copyText(b.dataset.crm2Copy, b.dataset.crm2CopyMsg || `已复制：${b.dataset.crm2Copy}`);
    }));
    box.querySelectorAll('[data-crm2-fill]').forEach((b) => b.addEventListener('click', () => fillComposer(b.dataset.crm2Fill)));
    box.querySelectorAll('[data-crm2-poster-ord]').forEach((b) => {
      b.addEventListener('click', () => {
        openOrderPosterModal({
          omsOrderId: b.dataset.crm2PosterOrd || '',
          orderNo: b.dataset.crm2PosterNo || '',
          customerId: c.id || '',
          customerDetail: c,
        });
      });
    });
    box.querySelectorAll('[data-crm2-refresh-track]').forEach((b) => {
      b.addEventListener('click', async () => {
        const oid = b.dataset.crm2RefreshTrack;
        if (!oid) return;
        const orig = b.textContent;
        b.disabled = true;
        b.textContent = '刷新中…';
        try {
          const res = await api(`/api/crm/orders/${encodeURIComponent(oid)}/refresh-tracking`, { method: 'POST', body: {} });
          if (res?.ok && res.customer) {
            state.detail = res.customer;
            renderProfileDetail();
            const warnTxt = res.warnings?.length ? `（部分提示：${res.warnings.join('；')}）` : '';
            showMsg(`已刷新物流轨迹（${(res.refreshed || []).length} 个运单）${warnTxt}`);
            loadCustomers(false);
          } else {
            showMsg(res?.message || '暂未获取到新的物流轨迹');
            b.disabled = false;
            b.textContent = orig;
          }
        } catch (err) {
          showMsg(`刷新失败：${err.message}`);
          b.disabled = false;
          b.textContent = orig;
        }
      });
    });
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
    const manualForm = box.querySelector('#crm2-manual-ord-form');
    const avatarBtn = box.querySelector('#crm2-btn-upload-avatar');
    const avatarInput = box.querySelector('#crm2-avatar-file-input');
    const avatarKeysFor = () => [
      c.id,
      c.waAvatarChat || '',
      ...((c.waTouchpoints || []).map((w) => w?.waChatId || '')),
      ...(c.waLids || []),
      ...((c.phones || []).map((p) => { const d = phoneDigitsOf(p); return d.length >= 7 ? `${d}@c.us` : ''; })),
    ].filter(Boolean);
    avatarBtn?.addEventListener('click', () => {
      if (avatarInput) { avatarInput.value = ''; avatarInput.click(); }
    });
    avatarBtn?.addEventListener('contextmenu', async (e) => {
      e.preventDefault();
      if (!window.confirm('恢复使用 WhatsApp 自动获取的客户头像吗？（仅清除手动上传覆盖）')) return;
      try {
        await api(`/api/crm/customers/${encodeURIComponent(c.id)}/avatar`, { method: 'DELETE' });
        crmAvatarVersions.delete(c.id);
        window.WA_BUMP_AVATAR_VERSION?.(avatarKeysFor(), String(Date.now()));
        showMsg('已恢复自动获取客户头像');
        renderProfileDetail();
        renderUnifiedCustomerTables();
      } catch (err) {
        showMsg(`操作失败：${err.message}`);
      }
    });
    avatarInput?.addEventListener('change', async () => {
      const file = avatarInput.files?.[0];
      if (!file) return;
      if (file.size > 1024 * 1024) {
        showMsg('头像图片不能超过 1MB，请压缩后再试');
        return;
      }
      try {
        const dataUrl = await new Promise((resolve, reject) => {
          const fr = new FileReader();
          fr.onload = () => resolve(String(fr.result || ''));
          fr.onerror = () => reject(new Error('读取图片失败'));
          fr.readAsDataURL(file);
        });
        const res = await api(`/api/crm/customers/${encodeURIComponent(c.id)}/avatar`, {
          method: 'POST',
          body: { dataUrl },
        });
        const ver = String(res?.avatarVersion || Date.now());
        crmAvatarVersions.set(c.id, ver);
        window.WA_BUMP_AVATAR_VERSION?.(avatarKeysFor(), ver);
        showMsg('客户头像已永久保存到 SCRM 资产库');
        renderProfileDetail();
        renderUnifiedCustomerTables();
      } catch (err) {
        showMsg(`上传头像失败：${err.message}`);
      }
    });

    box.querySelector('#crm2-btn-toggle-manual-ord')?.addEventListener('click', () => {
      if (!manualForm) return;
      manualForm.hidden = !manualForm.hidden;
      if (!manualForm.hidden) manualForm.querySelector('input[name="placedDate"]')?.focus();
    });
    box.querySelector('#crm2-manual-ord-cancel')?.addEventListener('click', () => {
      if (manualForm) { manualForm.reset(); manualForm.hidden = true; }
    });
    manualForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(manualForm);
      const subBtn = manualForm.querySelector('button[type="submit"]');
      if (subBtn) subBtn.disabled = true;
      try {
        const res = await api(`/api/crm/customers/${encodeURIComponent(c.id)}/manual-orders`, {
          method: 'POST',
          body: {
            orderType: fd.get('orderType'),
            placedDate: fd.get('placedDate'),
            amount: Number(fd.get('amount')),
            orderNumber: fd.get('orderNumber'),
            storeDomain: fd.get('storeDomain'),
            paymentMethod: fd.get('paymentMethod'),
            fulfillmentStatus: fd.get('fulfillmentStatus'),
            itemSummary: fd.get('itemSummary'),
            note: fd.get('note'),
            ownerUsername: fd.get('ownerUsername') || undefined,
            upgradeToS: manualForm.querySelector('input[name="upgradeToS"]')?.checked !== false,
          },
        });
        showMsg(`已补录订单 ${res.orderNumber}`);
        manualForm.reset();
        manualForm.hidden = true;
        await refreshAll(true);
      } catch (err) {
        showMsg(`补录失败：${err.message}`);
      } finally {
        if (subBtn) subBtn.disabled = false;
      }
    });
    box.querySelectorAll('[data-crm2-del-manual-order]').forEach((b) => {
      b.addEventListener('click', async () => {
        const oid = b.dataset.crm2DelManualOrder;
        const onum = b.dataset.ordNum || oid;
        if (!window.confirm(`确定删除手工补录订单「${onum}」吗？\n删除后将重新计算客户累计消费与仪表盘业绩。`)) return;
        b.disabled = true;
        try {
          await api(`/api/crm/manual-orders/${encodeURIComponent(oid)}`, { method: 'DELETE' });
          showMsg(`已删除补录订单 ${onum}`);
          await refreshAll(true);
        } catch (err) {
          showMsg(`删除失败：${err.message}`);
          b.disabled = false;
        }
      });
    });
    box.querySelector('#crm2-btn-delete-customer')?.addEventListener('click', async (e) => {
      const memCnt = 1 + (c.linkedIdentities || []).length;
      const ordCnt = (c.orders || []).length;
      const idLine = [...(c.phones || []), ...(c.emails || [])].slice(0, 6).join('、') || c.id;
      const warnLink = memCnt > 1 ? `\n⚠ 包含 ${memCnt} 份软关联子档案，如混有真实客户请先取消并解除关联！` : '';
      if (!window.confirm(`确定从统一客户库【物理移除】「${c.name || c.primaryPhone || c.primaryEmail}」吗？\n标识：${idLine}\n将永久删除 ${memCnt} 份档案、${ordCnt} 条订单/弃单及全部足迹、待办与通知（不可恢复）。${warnLink}`)) return;
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const res = await api(`/api/crm/customers/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
        closeProfile();
        showMsg(`已物理移除 ${res.removedMembers || 1} 份档案及 ${res.removedOrders || 0} 条订单/弃单`);
        await refreshAll(false);
      } catch (err) {
        showMsg(`物理移除失败：${err.message}`);
        btn.disabled = false;
      }
    });
    box.querySelectorAll('[data-crm2-unlink]').forEach((b) => {
      b.addEventListener('click', async () => {
        try {
          await api('/api/crm/identities/unlink', { method: 'POST', body: { linkId: b.dataset.crm2Unlink } });
          clearLinkSugCache();
          showMsg('已无损解除关联，档案与订单已分离还原');
          await refreshAll(true);
        } catch (err) {
          showMsg(err.message);
        }
      });
    });
    bindDetailSuggestionHandlers(box.querySelector('#crm2-link-sug-slot'), c.id);
    if (state.pendingFocus) {
      const pf = state.pendingFocus;
      state.pendingFocus = '';
      requestAnimationFrame(() => {
        if (pf === 'notes') {
          switchProfileTab('overview');
          const ta = box.querySelector('#crm2-edit-notes');
          if (ta) {
            ta.scrollIntoView({ behavior: 'smooth', block: 'center' });
            ta.focus({ preventScroll: true });
          }
        } else if (pf === 'orders') {
          switchProfileTab('orders', { scrollToBar: true });
        }
      });
    }
  }

  function openLinkModal(customerId, { hintQuery = '', localChat = null } = {}) {
    const m = ensureLinkModal();
    if (customerId) state.selectedId = customerId;
    state._linkFromLocalChat = localChat || null;
    if (!m) return;
    m.hidden = false;
    const inp = document.getElementById('crm2-link-q');
    inp.value = String(hintQuery || '').trim();
    inp.placeholder = isPiiMasked()
      ? '输入订单号（如 PR2026...）、金额（如 318）、姓名或手机后 4 位'
      : '输入订单号、金额（如 318）、客户姓名、邮箱或手机号';
    inp.focus();
    runLinkSearch({ allowEmpty: true });
  }

  async function openLinkModalForChat(localC, { hintQuery = '' } = {}) {
    if (!localC || typeof localC !== 'object') return false;
    try {
      const waChat = String(localC.waChat || '').trim();
      const waPhone = waChat && !waChat.endsWith('@lid') && !/^wac_[a-f0-9]{24}$/i.test(waChat) ? waChat.split('@')[0] : '';
      const rawPhone = String(localC.phone || waPhone || '').trim();
      const cleanPhone = rawPhone.includes('*') ? '' : (phoneDigitsOf(rawPhone).length >= 7 ? rawPhone : '');
      const cleanEmail = String(localC.email || '').trim().toLowerCase();
      let cid = localC._crmId || getGradeByIdentity(localC)?.id || null;
      if (!cid) {
        const found = await lookupByIdentity({
          customerId: localC._crmId || '',
          waChat,
          phone: cleanPhone,
          email: cleanEmail.includes('*') ? '' : cleanEmail,
          legacyId: localC.id || '',
        });
        if (found?.id) cid = found.id;
      }
      if (!cid && (cleanPhone || cleanEmail.includes('@'))) {
        try {
          const rj = await api('/api/crm/customers/resolve-jump', {
            method: 'POST',
            body: {
              phone: cleanPhone || undefined,
              email: cleanEmail.includes('@') && !cleanEmail.includes('*') ? cleanEmail : undefined,
              name: String(localC.name || '').trim() || undefined,
              attachWaTouchpoint: true,
            },
          });
          cid = rj?.customerId || rj?.customer?.id || null;
        } catch {}
      }
      if (!cid) {
        showMsg('该会话暂未入库客户档案，请先发送/接收一条消息或刷新后重试');
        return false;
      }
      try { localC._crmId = cid; } catch {}
      openLinkModal(cid, { hintQuery, localChat: localC });
      return true;
    } catch (err) {
      showMsg(err?.message || '打开关联窗口失败');
      return false;
    }
  }

  async function runLinkSearch({ allowEmpty = false } = {}) {
    const q = document.getElementById('crm2-link-q').value.trim();
    const out = document.getElementById('crm2-link-results');
    if (!q && !allowEmpty) return;
    out.innerHTML = `<div class="crm2-muted">${q ? '搜索中…' : '正在加载近期本店订单与弃单…'}</div>`;
    try {
      const res = await api(`/api/crm/identities/search?q=${encodeURIComponent(q)}`);
      if (res.blockedPiiSearch) {
        out.innerHTML = '<div class="crm2-pii-search-notice">隐私保护模式下不支持按完整手机号或邮箱反查，请使用订单号、金额、客户姓名或手机后 4 位搜索。</div>';
        return;
      }
      const items = (res.items || []).filter((x) => x.customerId !== state.selectedId);
      if (!items.length) {
        out.innerHTML = `<div class="crm2-muted">${q ? '未找到匹配的候选客户' : '近 7 天暂无可关联的近期订单，请在上方输入订单号、金额、姓名或手机后 4 位搜索'}</div>`;
        return;
      }
      const headerHtml = !q
        ? '<div class="crm2-muted" style="margin-bottom:6px;font-size:12px">近 7 天本店已成交 / 弃单客户（客户换号下单时可直接一键关联）：</div>'
        : '';
      out.innerHTML = headerHtml + items.map((cand) => {
        const ordSummary = (cand.recentOrders || []).map((o) => `${o.orderNumber} ($${o.amount}${o.recordKind === 'abandoned' ? ' 弃单' : ' 已付'})`).join('、') || '暂无订单';
        const tierTxt = cand.tier ? `${cand.tier}级` : '';
        return `<div class="crm2-link-cand">
          <div>
            <strong>${esc(cand.name)}</strong>${tierTxt ? ` <span class="crm2-pill is-tier" style="margin-left:4px">${esc(tierTxt)}</span>` : ''}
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
      const res = await api('/api/crm/identities/link', {
        method: 'POST',
        body: { primaryCustomerId: state.selectedId, linkedCustomerId, force, reason: 'manual_merge' },
      });
      if (res && res.rootId && res.rootId !== state.selectedId) {
        state.selectedId = res.rootId;
      }
      document.getElementById('crm2-link-modal').hidden = true;
      showMsg(res?.resolvedAbandonedCount ? '身份已合并并同步成交状态，已自动消解对应弃单提醒' : '身份已软关联合并，可随时无损解绑');
      const localChat = state._linkFromLocalChat;
      state._linkFromLocalChat = null;
      if (localChat && res?.rootId) {
        try { localChat._crmId = res.rootId; } catch {}
      }
      await refreshAll(state.drawerOpen);
      if (localChat) {
        await hydrateChatGrade(localChat);
      }
      if (typeof window.WA_SITE?.reloadFullData === 'function') {
        await window.WA_SITE.reloadFullData().catch(() => {});
      }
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
            <label class="crm2-field"><span>客户等级</span><select name="tier" class="crm2-select">${TIERS.map((t) => `<option value="${t}" ${t === 'D' ? 'selected' : ''}>${t} 级 · ${RANK_META[t].short}</option>`).join('')}</select></label>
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
            const rec = (state.allCustomers || state.customers || []).find((x) => x.id === cid);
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
          const rec = (state.allCustomers || state.customers || []).find((x) => x.id === cid);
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
    if (isPiiMasked()) {
      showMsg('隐私保护模式下禁止导出客户列表');
      return;
    }
    const items = state.customers || [];
    if (!items.length) {
      showMsg('当前没有可导出的客户');
      return;
    }
    const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const headers = ['姓名', '等级', '客户状态', '标签', '手机号', '邮箱', '来源站点投手', '来源站点', '地址', '邮编', '客户生日', '首次进站', '最近复访', '关注商品', '购物车商品', '购物车/弃单追踪金额(USD)', '浏览商品', '购买商品', '成交单数', '累计消费(USD)', '备注'];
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
        c.potentialAmount || c.abandonedAmount || c.cartAmount || '0.00',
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
  function fmtUsdMoney(val) {
    const n = Number(val || 0);
    if (!Number.isFinite(n) || n <= 0) return '0.00';
    return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function fmtProductsCell(arr, mode, cust = null) {
    if (mode === 'cart' && cust) {
      const abAmt = Number(cust.abandonedAmount || 0);
      const cartAmt = Number(cust.cartAmount || 0);
      const t = normTier(cust.tier);
      const chipAmt = t === 'A' && abAmt > 0 ? abAmt : (cartAmt > 0 ? cartAmt : abAmt);
      const chipCls = t === 'A' && abAmt > 0 ? ' is-ab' : '';
      const chipLbl = t === 'A' && abAmt > 0 ? '弃单' : '加购';
      const amtChip = chipAmt > 0
        ? `<div><span class="crm2-cart-total-chip${chipCls}" title="实时追踪购物车/弃单价值">${chipLbl} $${fmtUsdMoney(chipAmt)}</span></div>`
        : '';
      if (!Array.isArray(arr) || arr.length === 0) return amtChip || '<span class="crm2-cell-empty">—</span>';
      const visible = arr.slice(0, 2).map((x) => `<div class="crm2-prod-line is-cart">${esc(x.title)} <b>×${esc(x.qty || 1)}</b></div>`).join('');
      const extra = arr.length > 2 ? `<small class="crm2-cell-more">+${arr.length - 2} 项</small>` : '';
      return amtChip + visible + extra;
    }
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

  const SIGNAL_KPI_DEFS = [
    ['all', '全部客户', 'is-blue'],
    ['converted', '已成交', 'is-ok'],
    ['abandoned_todo', '弃单待催付', 'is-warn'],
    ['has_cart', '有加购', 'is-amber'],
    ['cross_store', '跨站老客', 'is-violet'],
    ['logistics_alert', '物流异常', 'is-danger'],
  ];

  const SORT_DEFS = [
    ['default', '默认排序'],
    ['tier_asc', '等级 S → D'],
    ['spent_desc', '消费从高到低'],
    ['cart_desc', '加购/弃单金额 ↓'],
    ['orders_desc', '成交单数最多'],
    ['last_visit_desc', '最近复访'],
    ['first_visit_desc', '最新进站'],
    ['last_contact_desc', '最近联系'],
    ['name_asc', '姓名 A → Z'],
  ];

  function hasActiveFilters() {
    return (
      state.filter !== 'all' ||
      state.tier !== 'all' ||
      state.customerStatus !== 'all' ||
      state.channel !== 'all' ||
      state.initiationFilter !== 'all' ||
      Boolean(state.storeId) ||
      Boolean(state.q)
    );
  }

  function buildUnifiedToolbarHtml(scope) {
    const storeOpts = `<option value="">全部站点</option>` + state.stores
      .map((s) => `<option value="${esc(s.storeId)}" ${state.storeId === s.storeId ? 'selected' : ''}>${esc(s.storeId)} · ${esc(s.mediaBuyerLabel || s.mediaBuyer || '')}</option>`)
      .join('');
    const statusOpts = [
      ['all', '全部状态'],
      ...STATUS_DEFS,
      ['none', '未标记'],
    ].map(([id, lbl]) => `<option value="${id}" ${state.customerStatus === id ? 'selected' : ''}>${esc(lbl)}</option>`).join('');
    const sortOpts = SORT_DEFS
      .map(([id, lbl]) => `<option value="${id}" ${state.sort === id ? 'selected' : ''}>${esc(lbl)}</option>`)
      .join('');
    const visibleSignalDefs = isCrossIsolated()
      ? SIGNAL_KPI_DEFS.filter(([id]) => id !== 'cross_store')
      : SIGNAL_KPI_DEFS;
    const kpiCardsHtml = visibleSignalDefs.map(([id, lbl, tone]) => `
      <button type="button" class="crm2-kpi-card ${tone}${state.filter === id ? ' active' : ''}" data-crm2-main-filter="${id}">
        <span class="crm2-kpi-meta">
          <span class="crm2-kpi-lbl">${lbl}</span>
          <strong class="crm2-kpi-val" data-crm2-sig-cnt="${id}">0</strong>
        </span>
        <span class="crm2-kpi-dot" aria-hidden="true"></span>
      </button>
    `).join('');
    const tierChip = (id, innerHtml, extraCls = '') => {
      const tipAttrs = id === 'all'
        ? ` data-crm2-tip-host data-crm2-tip="全部客户等级" data-crm2-tip-sub="显示 S / A / B / C / D 全部客户"`
        : (RANK_META[id] ? ` data-crm2-tip-host data-crm2-tip="${esc(RANK_META[id].label)}" data-crm2-tip-sub="${esc(RANK_META[id].desc)} · 点击筛选" data-crm2-tip-tier="${id}"` : '');
      return `<button type="button" class="crm2-chip ${extraCls}${state.tier === id ? ' active' : ''}" data-crm2-tier="${id}"${tipAttrs}>${innerHtml}<b data-crm2-tier-cnt="${id}">0</b></button>`;
    };
    const viewBtn = (id, lbl) => `<button type="button" class="crm2-seg-btn${state.viewMode === id ? ' active' : ''}" data-crm2-view="${id}">${lbl}</button>`;

    return `
      <div class="crm2-ws-header" data-crm2-ws-header="${scope}">
        <div class="crm2-ws-title-group">
          <h2 class="crm2-ws-title">${scope === 'master' ? '全团客户总表' : '客户列表'}</h2>
          <span class="crm2-ws-subtitle" data-crm2-ws-sub>正在加载…</span>
        </div>
        <div class="crm2-ws-actions">
          ${scope === 'agent' ? '<button type="button" class="crm2-btn crm2-btn-soft" data-crm2-go-followups>跟进闭环</button>' : ''}
          ${canRunAdminSync() ? '<button type="button" class="crm2-btn" data-crm2-oms-catchup>同步订单</button>' : ''}
          ${state.user?.role === 'admin' ? '<button type="button" class="crm2-btn" data-crm2-open-binds>站点绑定</button>' : ''}
          ${isPiiMasked() ? '' : '<button type="button" class="crm2-btn" data-crm2-export-csv>导出</button>'}
          <button type="button" class="crm2-btn" data-crm2-main-refresh data-crm2-tip="重新拉取最新数据">刷新</button>
          <button type="button" class="crm2-btn crm2-btn-primary" data-crm2-main-add>+ 新增客户</button>
        </div>
      </div>
      <div class="crm2-signal-strip is-cols-${visibleSignalDefs.length}" data-crm2-signal-strip="${scope}">${kpiCardsHtml}</div>
      <div class="crm2-main-toolbar" data-crm2-table-toolbar="${scope}">
        <div class="crm2-main-filter-row">
          <div class="crm2-search-wrap">
            <span class="crm2-search-ico" aria-hidden="true">⌕</span>
            <input type="text" class="crm2-input crm2-main-search" data-crm2-main-search value="${esc(state.q)}" placeholder="${isPiiMasked() ? '搜索姓名 / 订单号 / 手机后4位 / 邮编 / 地址' : '搜索姓名 / 手机 / 邮箱 / 单号'}">
            <kbd class="crm2-search-kbd" data-crm2-search-kbd ${state.q ? 'hidden' : ''}>/</kbd>
            <button type="button" class="crm2-search-clear" data-crm2-search-clear aria-label="清空搜索" ${state.q ? '' : 'hidden'}>×</button>
          </div>
          <select class="crm2-select crm2-main-store" data-crm2-main-store aria-label="按站点筛选">${storeOpts}</select>
          <select class="crm2-select crm2-main-cstatus" data-crm2-main-cstatus aria-label="按客户状态筛选">${statusOpts}</select>
          <select class="crm2-select crm2-main-channel" data-crm2-main-channel aria-label="按渠道筛选">
            <option value="all" ${state.channel === 'all' ? 'selected' : ''}>全部渠道</option>
            <option value="whatsapp" ${state.channel === 'whatsapp' ? 'selected' : ''}>有手机 / WA</option>
            <option value="email_only" ${state.channel === 'email_only' ? 'selected' : ''}>仅邮箱</option>
          </select>
          <select class="crm2-select crm2-main-init" data-crm2-main-init aria-label="按首次建联方式筛选">
            ${INITIATION_FILTER_DEFS.map(([id, lbl]) => `<option value="${id}" ${state.initiationFilter === id ? 'selected' : ''}>${esc(lbl)}</option>`).join('')}
          </select>
          <select class="crm2-select crm2-main-sort" data-crm2-main-sort aria-label="排序方式">${sortOpts}</select>
          <div class="crm2-seg" role="group" aria-label="切换表格视图">
            ${viewBtn('standard', '标准')}
            ${viewBtn('full', '完整12列')}
            ${viewBtn('behavior', '足迹')}
          </div>
          <button type="button" class="crm2-btn crm2-btn-ghost" data-crm2-density-btn data-crm2-tip="切换舒适 / 紧凑行高">${state.density === 'compact' ? '舒适' : '紧凑'}</button>
          <button type="button" class="crm2-btn crm2-reset-btn${hasActiveFilters() ? ' has-filters' : ''}" data-crm2-main-reset>重置</button>
        </div>
        <div class="crm2-rank-strip">
          <div class="crm2-facet-line">
            <span class="crm2-facet-label">客户等级</span>
            ${tierChip('all', '全部')}
            ${TIERS.map((t) => tierChip(t, `${rankBadgeHtml(t, 'sm')}`, `is-rank-chip is-${t} `)).join('')}
            <button type="button" class="crm2-chip${state.filter === 'delivered_repurchase' ? ' active' : ''}" data-crm2-main-filter="delivered_repurchase" data-crm2-repurchase-chip hidden>已签收待复购<b data-crm2-sig-cnt="delivered_repurchase">0</b></button>
          </div>
          <div class="crm2-active-tags" data-crm2-active-tags></div>
        </div>
      </div>
    `;
  }

  function ensureBatchDock() {
    let dock = document.getElementById('crm2-batch-dock');
    if (dock) return dock;
    dock = document.createElement('div');
    dock.id = 'crm2-batch-dock';
    dock.className = 'crm2-batch-dock';
    dock.hidden = true;
    dock.innerHTML = `
      <strong data-crm2-sel-note>已选 0 位客户</strong>
      ${isSupervisorOrAdmin()
        ? `<span class="crm2-batch-sep"></span>
           <span style="font-size:11.5px;color:#94a3b8">设等级</span>
           <span class="crm2-batch-ranks">
             ${TIERS.map((t) => `<button type="button" class="pwa-rank-btn" data-crm2-batch-tier="${t}" data-crm2-tip-host data-crm2-tip="批量设为 ${t} 级" data-crm2-tip-sub="${esc(RANK_META[t].desc)}" data-crm2-tip-tier="${t}">${rankBadgeHtml(t, 'sm', true)}</button>`).join('')}
           </span>`
        : ''}
      <span class="crm2-batch-sep"></span>
      ${state.user?.role !== 'supervisor' ? '<button type="button" class="crm2-btn crm2-btn-bc" data-crm2-batch-bc disabled>批量挂入群发</button>' : ''}
      <button type="button" class="crm2-btn crm2-btn-primary" data-crm2-batch-tag disabled>${isSupervisorOrAdmin() ? '批量打标签' : '批量打我的标签'}</button>
      <button type="button" class="crm2-btn" data-crm2-batch-clear disabled>${isSupervisorOrAdmin() ? '清空标签' : '清空我的标签'}</button>
      ${isSupervisorOrAdmin() ? '<button type="button" class="crm2-btn crm2-btn-danger" data-crm2-batch-delete disabled data-crm2-tip="批量物理移除" data-crm2-tip-sub="主管 / 管理员：从统一客户库永久移除所选测试号">批量物理移除</button>' : ''}
      <button type="button" class="crm2-btn" data-crm2-batch-cancel>取消</button>
    `;
    document.body.appendChild(dock);
    dock.querySelector('[data-crm2-batch-tag]').addEventListener('click', openBatchTagModal);
    dock.querySelector('[data-crm2-batch-bc]')?.addEventListener('click', async () => {
      const ids = Array.from(state.selectedIds);
      if (!ids.length) return;
      await enqueueCustomersToBroadcast({
        customerIds: ids,
        label: `已选 ${ids.length} 位客户`,
        sourceEntry: 'customer_list_batch',
      });
    });
    dock.querySelector('[data-crm2-batch-clear]').addEventListener('click', runBatchClearTags);
    dock.querySelector('[data-crm2-batch-delete]')?.addEventListener('click', async () => {
      const ids = Array.from(state.selectedIds);
      if (!ids.length) return;
      if (!window.confirm(`确定从统一客户库【批量物理移除】已选的 ${ids.length} 位客户吗？\n将永久删除其全部关联子档案、订单/弃单、足迹、待办与通知（不可恢复，不影响手机端 WhatsApp 历史）。`)) return;
      let ok = 0;
      let members = 0;
      for (const cid of ids) {
        try {
          const r = await api(`/api/crm/customers/${encodeURIComponent(cid)}`, { method: 'DELETE' });
          ok += 1;
          members += Number(r.removedMembers || 1);
          if (state.selectedId === cid) closeProfile();
        } catch {}
      }
      state.selectedIds.clear();
      renderBatchToolbarState();
      showMsg(`已批量物理移除 ${ok} 位客户（共 ${members} 份档案）`);
      await refreshAll(false);
    });
    dock.querySelector('[data-crm2-batch-cancel]').addEventListener('click', () => {
      state.selectedIds.clear();
      renderBatchToolbarState();
      renderUnifiedCustomerTables();
    });
    dock.querySelectorAll('[data-crm2-batch-tier]').forEach((b) => {
      b.addEventListener('click', () => runBatchSetTier(b.dataset.crm2BatchTier));
    });
    return dock;
  }

  function renderFacetCounts() {
    const pool = state.allCustomers || [];
    const setCnt = (sel, n) => document.querySelectorAll(sel).forEach((el) => {
      el.textContent = String(n);
      if (el.classList.contains('crm2-kpi-val')) {
        el.classList.toggle('has-num', n > 0);
        el.closest('.crm2-kpi-card')?.classList.toggle('is-zero', n === 0);
      }
      if (el.hasAttribute('data-crm2-tier-cnt') && el.dataset.crm2TierCnt !== 'all') {
        el.closest('.crm2-chip')?.classList.toggle('is-zero-tier', n === 0);
      }
    });
    setCnt('[data-crm2-tier-cnt="all"]', pool.length);
    for (const t of TIERS) setCnt(`[data-crm2-tier-cnt="${t}"]`, pool.filter((c) => normTier(c.tier) === t).length);
    for (const [id] of SIGNAL_KPI_DEFS) {
      setCnt(`[data-crm2-sig-cnt="${id}"]`, id === 'all' ? pool.length : pool.filter((c) => hasSignal(c, id)).length);
    }
    const repCnt = pool.filter((c) => hasSignal(c, 'delivered_repurchase')).length;
    setCnt('[data-crm2-sig-cnt="delivered_repurchase"]', repCnt);
    document.querySelectorAll('[data-crm2-repurchase-chip]').forEach((el) => {
      el.hidden = repCnt === 0 && state.filter !== 'delivered_repurchase';
    });
    document.querySelectorAll('[data-crm2-ws-sub]').forEach((el) => {
      if (!state.customersLoaded) { el.textContent = '正在加载…'; return; }
      const total = pool.length;
      const shown = state.customers.length;
      const abScope = state.customers.filter((c) => {
        const t = normTier(c.tier);
        return t === 'A' || t === 'B';
      });
      const abPotSum = abScope.reduce((sum, c) => sum + (Number(c.potentialAmount) || Number(c.abandonedAmount) || Number(c.cartAmount) || 0), 0);
      const potChip = abPotSum > 0
        ? `<span class="crm2-sub-metric" title="A/B 类客户当前待转化弃单与购物车总金额">A/B 购物车追踪 <b>$${esc(fmtUsdMoney(abPotSum))}</b></span>`
        : '';
      const countHtml = shown === total
        ? `<span class="crm2-sub-count">共 <b>${total}</b> 位客户</span>`
        : `<span class="crm2-sub-count">已筛选 <b>${shown}</b> / ${total} 位客户</span>`;
      const hintHtml = shown === total
        ? '<span class="crm2-sub-hint">长按 <kbd class="crm2-kbd">Space</kbd> 可拖动画布</span>'
        : '';
      el.innerHTML = `${countHtml}${potChip}${hintHtml}`;
    });
  }

  function renderActiveFilterPills() {
    const pills = [];
    const sigMap = Object.fromEntries([...SIGNAL_KPI_DEFS.map(([k, l]) => [k, l]), ['delivered_repurchase', '已签收待复购']]);
    if (state.filter !== 'all') pills.push(['filter', `信号：${sigMap[state.filter] || state.filter}`]);
    if (state.tier !== 'all') pills.push(['tier', `等级：${normTier(state.tier)} 级`]);
    if (state.customerStatus !== 'all') pills.push(['cstatus', `状态：${state.customerStatus === 'none' ? '未标记' : CUST_STATUS_ZH[state.customerStatus] || state.customerStatus}`]);
    if (state.storeId) {
      const st = state.stores.find((s) => s.storeId === state.storeId);
      pills.push(['store', `站点：${state.storeId}${st?.mediaBuyerLabel ? ' ' + st.mediaBuyerLabel : ''}`]);
    }
    if (state.channel !== 'all') pills.push(['channel', `渠道：${state.channel === 'whatsapp' ? '有手机/WA' : '仅邮箱'}`]);
    if (state.initiationFilter !== 'all') pills.push(['init', `建联：${INITIATION_LABEL_MAP[state.initiationFilter] || state.initiationFilter}`]);
    if (state.q) pills.push(['q', `搜索：${state.q.slice(0, 18)}`]);

    document.querySelectorAll('[data-crm2-reset-btn], [data-crm2-main-reset]').forEach((b) => {
      b.classList.toggle('has-filters', pills.length > 0);
    });
    document.querySelectorAll('[data-crm2-active-tags]').forEach((box) => {
      box.innerHTML = pills.map(([k, lbl]) => `<span class="crm2-active-pill">${esc(lbl)}<button type="button" data-crm2-drop-filter="${k}" aria-label="移除筛选 ${esc(lbl)}">×</button></span>`).join('');
      box.querySelectorAll('[data-crm2-drop-filter]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const k = btn.dataset.crm2DropFilter;
          const panel = btn.closest('.crm2-main-panel');
          if (k === 'filter') state.filter = 'all';
          if (k === 'tier') state.tier = 'all';
          if (k === 'cstatus') state.customerStatus = 'all';
          if (k === 'store') state.storeId = '';
          if (k === 'channel') state.channel = 'all';
          if (k === 'init') state.initiationFilter = 'all';
          if (k === 'q') { state.q = ''; state.serverQueryKey = ''; state.serverQueryIds = null; }
          if (panel) syncToolbarControls(panel);
          applyLocalFiltersAndSort(true);
        });
      });
    });
  }

  function renderBatchToolbarState() {
    const dock = ensureBatchDock();
    const n = state.selectedIds.size;
    const isListVisible = Boolean(
      document.querySelector('#app-shell:not([hidden]) [data-crm2-main-customers], #master:not([hidden]) [data-crm2-master-directory]')
    );
    dock.hidden = n === 0 || !isListVisible;
    dock.querySelectorAll('[data-crm2-batch-bc], [data-crm2-batch-tag], [data-crm2-batch-clear], [data-crm2-batch-delete]').forEach((b) => { b.disabled = n === 0; });
    const note = dock.querySelector('[data-crm2-sel-note]');
    if (note) note.textContent = `已选 ${n} 位客户`;
  }

  function syncToolbarControls(container) {
    const s = container.querySelector('[data-crm2-main-search]');
    if (s && s.value !== state.q) s.value = state.q;
    const kbd = container.querySelector('[data-crm2-search-kbd]');
    const clr = container.querySelector('[data-crm2-search-clear]');
    if (kbd) kbd.hidden = Boolean(state.q);
    if (clr) clr.hidden = !state.q;
    const st = container.querySelector('[data-crm2-main-store]'); if (st) st.value = state.storeId;
    const cs = container.querySelector('[data-crm2-main-cstatus]'); if (cs) cs.value = state.customerStatus;
    const ch = container.querySelector('[data-crm2-main-channel]'); if (ch) ch.value = state.channel;
    const ini = container.querySelector('[data-crm2-main-init]'); if (ini) ini.value = state.initiationFilter;
    const so = container.querySelector('[data-crm2-main-sort]'); if (so) so.value = state.sort;
    container.querySelectorAll('[data-crm2-tier]').forEach((x) => x.classList.toggle('active', x.dataset.crm2Tier === state.tier));
    container.querySelectorAll('[data-crm2-main-filter]').forEach((x) => x.classList.toggle('active', x.dataset.crm2MainFilter === state.filter));
    container.querySelectorAll('[data-crm2-view]').forEach((x) => x.classList.toggle('active', x.dataset.crm2View === state.viewMode));
    const dBtn = container.querySelector('[data-crm2-density-btn]');
    if (dBtn) dBtn.textContent = state.density === 'compact' ? '舒适' : '紧凑';
  }

  function bindUnifiedToolbar(container) {
    ensureBatchDock();
    const searchEl = container.querySelector('[data-crm2-main-search]');
    const clrBtn = container.querySelector('[data-crm2-search-clear]');
    const kbdEl = container.querySelector('[data-crm2-search-kbd]');
    let localTimer = 0;
    let srvTimer = 0;
    let composing = false;
    const handleSearchInput = () => {
      state.q = (searchEl?.value || '').trim();
      if (kbdEl) kbdEl.hidden = Boolean(state.q);
      if (clrBtn) clrBtn.hidden = !state.q;
      clearTimeout(localTimer);
      clearTimeout(srvTimer);
      localTimer = setTimeout(() => applyLocalFiltersAndSort(true), 90);
      srvTimer = setTimeout(() => syncServerQueryFallback(state.q), 280);
    };
    searchEl?.addEventListener('compositionstart', () => { composing = true; });
    searchEl?.addEventListener('compositionend', () => { composing = false; handleSearchInput(); });
    searchEl?.addEventListener('input', () => { if (!composing) handleSearchInput(); });
    searchEl?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        clearTimeout(localTimer);
        state.q = searchEl.value.trim();
        applyLocalFiltersAndSort(true);
        syncServerQueryFallback(state.q);
      }
    });
    clrBtn?.addEventListener('click', () => {
      state.q = '';
      state.serverQueryKey = '';
      state.serverQueryIds = null;
      if (searchEl) { searchEl.value = ''; searchEl.focus(); }
      if (kbdEl) kbdEl.hidden = false;
      clrBtn.hidden = true;
      applyLocalFiltersAndSort(true);
    });

    container.querySelector('[data-crm2-main-store]')?.addEventListener('change', (e) => {
      state.storeId = e.target.value;
      applyLocalFiltersAndSort(true);
    });
    container.querySelector('[data-crm2-main-cstatus]')?.addEventListener('change', (e) => {
      state.customerStatus = e.target.value;
      applyLocalFiltersAndSort(true);
    });
    container.querySelector('[data-crm2-main-channel]')?.addEventListener('change', (e) => {
      state.channel = e.target.value;
      applyLocalFiltersAndSort(true);
    });
    container.querySelector('[data-crm2-main-init]')?.addEventListener('change', (e) => {
      state.initiationFilter = e.target.value;
      applyLocalFiltersAndSort(true);
    });
    container.querySelector('[data-crm2-main-sort]')?.addEventListener('change', (e) => {
      state.sort = e.target.value;
      applyLocalFiltersAndSort(true);
    });
    container.querySelectorAll('[data-crm2-view]').forEach((b) => {
      b.addEventListener('click', () => {
        state.viewMode = b.dataset.crm2View;
        writePref('crm2_view_mode', state.viewMode);
        document.querySelectorAll('.crm2-main-panel').forEach(syncToolbarControls);
        renderUnifiedCustomerTables('', { resetScrollLeft: true });
      });
    });
    container.querySelector('[data-crm2-density-btn]')?.addEventListener('click', () => {
      state.density = state.density === 'compact' ? 'comfort' : 'compact';
      writePref('crm2_density', state.density);
      document.querySelectorAll('.crm2-main-panel').forEach(syncToolbarControls);
      renderUnifiedCustomerTables();
    });
    container.querySelector('[data-crm2-main-reset]')?.addEventListener('click', () => {
      state.filter = 'all';
      state.tier = 'all';
      state.customerStatus = 'all';
      state.channel = 'all';
      state.initiationFilter = 'all';
      state.storeId = '';
      state.q = '';
      state.sort = 'default';
      state.serverQueryKey = '';
      state.serverQueryIds = null;
      syncToolbarControls(container);
      applyLocalFiltersAndSort(true);
    });
    container.querySelector('[data-crm2-main-refresh]')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = '刷新中…';
      try {
        await refreshAll(false);
        showMsg('客户列表已刷新');
      } finally {
        btn.disabled = false;
        btn.textContent = '刷新';
      }
    });
    container.querySelector('[data-crm2-main-add]')?.addEventListener('click', openNewCustomerModal);
    container.querySelector('[data-crm2-go-followups]')?.addEventListener('click', goToFollowups);
    container.querySelector('[data-crm2-export-csv]')?.addEventListener('click', exportCustomersCsv);
    container.querySelector('[data-crm2-oms-catchup]')?.addEventListener('click', (e) => triggerOmsCatchUp(e.currentTarget));
    container.querySelector('[data-crm2-open-binds]')?.addEventListener('click', openStoreBindingsModal);

    container.querySelectorAll('[data-crm2-tier]').forEach((b) => {
      b.addEventListener('click', () => {
        const val = b.dataset.crm2Tier;
        state.tier = (state.tier === val && val !== 'all') ? 'all' : val;
        syncToolbarControls(container);
        applyLocalFiltersAndSort(true);
      });
    });
    container.querySelectorAll('[data-crm2-main-filter]').forEach((b) => {
      b.addEventListener('click', () => {
        const val = b.dataset.crm2MainFilter;
        state.filter = (state.filter === val && val !== 'all') ? 'all' : val;
        syncToolbarControls(container);
        applyLocalFiltersAndSort(true);
      });
    });
    renderFacetCounts();
    renderActiveFilterPills();
    renderBatchToolbarState();
  }

  function sortThHtml(label, ascKey, descKey) {
    const isAsc = state.sort === ascKey;
    const isDesc = state.sort === descKey;
    const next = isDesc ? ascKey : (isAsc ? 'default' : descKey);
    const ico = isAsc ? '▲' : isDesc ? '▼' : '⇅';
    return `<button type="button" class="crm2-th-sort${isAsc || isDesc ? ' is-sorted' : ''}" data-crm2-sort-col="${next}">${esc(label)}<span class="crm2-sort-ico">${ico}</span></button>`;
  }

  function fmtBehaviorSummary(c) {
    const cart = Number(c.cartCount || (c.cartItems || []).length || 0);
    const view = Number(c.viewedCount || (c.viewedProducts || []).length || 0);
    const follow = Number(c.followedCount || (c.followedProducts || []).length || 0);
    const buy = Number(c.purchasedCount || (c.purchasedProducts || []).length || 0);
    const cartAmt = Number(c.cartAmount || 0);
    const tip = (arr, lbl) => (arr && arr.length) ? `${lbl}：${arr.map((x) => x.title).join('、')}` : '';
    const pills = [
      cart > 0 ? `<span class="crm2-bpill is-cart" title="${esc(tip(c.cartItems, '购物车商品'))}">加购 ${cart}${cartAmt > 0 ? ` · $${fmtUsdMoney(cartAmt)}` : ''}</span>` : '',
      buy > 0 ? `<span class="crm2-bpill is-buy" title="${esc(tip(c.purchasedProducts, '购买商品'))}">已购 ${buy}</span>` : '',
      view > 0 ? `<span class="crm2-bpill is-view" title="${esc(tip(c.viewedProducts, '浏览商品'))}">浏览 ${view}</span>` : '',
      follow > 0 ? `<span class="crm2-bpill is-follow" title="${esc(tip(c.followedProducts, '关注商品'))}">关注 ${follow}</span>` : '',
    ].filter(Boolean).join('');
    const visitText = c.lastVisitedAt
      ? `复访 ${fmtRelShort(c.lastVisitedAt)}`
      : c.firstVisitedAt ? `进站 ${fmtRelShort(c.firstVisitedAt)}` : '';
    return `<div class="crm2-behav-stack">
      <div class="crm2-behav-pills">${pills || '<span class="crm2-cell-empty">暂无站内足迹</span>'}</div>
      ${visitText ? `<small class="crm2-cell-sub" title="首次进站：${esc(fmtShortTime(c.firstVisitedAt))}${c.lastVisitedAt ? ' · 最近复访：' + esc(fmtShortTime(c.lastVisitedAt)) : ''}">${esc(visitText)}</small>` : ''}
    </div>`;
  }

  function buildPageNumbers(cur, total) {
    if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
    const out = [1];
    if (cur > 3) out.push('…');
    for (let p = Math.max(2, cur - 1); p <= Math.min(total - 1, cur + 1); p++) out.push(p);
    if (cur < total - 2) out.push('…');
    out.push(total);
    return out;
  }

  function renderUnifiedTableHtml(scope, errorMsg = '') {
    if (errorMsg) return `<div class="crm2-empty">加载失败：${esc(errorMsg)}</div>`;
    if (!state.customersLoaded) return '<div class="crm2-empty">正在加载客户列表…</div>';
    const allFiltered = state.customers || [];
    const total = allFiltered.length;
    const totalPages = Math.max(1, Math.ceil(total / state.pageSize));
    const curPage = Math.min(state.page, totalPages);
    const startIdx = (curPage - 1) * state.pageSize;
    const pageItems = allFiltered.slice(startIdx, startIdx + state.pageSize);
    const allPageChecked = pageItems.length > 0 && pageItems.every((c) => state.selectedIds.has(c.id));
    const mode = state.viewMode || 'standard';
    const isStaffStandard = mode === 'standard' && scope === 'agent' && state.user?.role === 'agent';
    const countryNames = isStaffStandard && typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function'
      ? new Intl.DisplayNames('zh-CN', { type: 'region', fallback: 'none' }) : null;
    const isCompact = state.density === 'compact';
    const piiMasked = isPiiMasked();
    const crossIso = isCrossIsolated();

    let headCells = [];
    if (isStaffStandard) {
      headCells = [
        `<th scope="col" class="crm2-sticky-chk"><input type="checkbox" data-crm2-select-all aria-label="全选本页客户" ${allPageChecked ? 'checked' : ''}></th>`,
        `<th scope="col" class="crm2-sticky-col">${sortThHtml('姓名 / 标签', 'name_asc', 'name_desc')}</th>`,
        `<th scope="col" class="crm2-col-country">国家</th>`,
        `<th scope="col" class="crm2-grade-head crm2-col-grade">${sortThHtml('等级', 'tier_asc', 'tier_desc')}</th>`,
        `<th scope="col" class="crm2-col-contact">联系方式</th>`,
        `<th scope="col" class="crm2-col-time crm2-col-visit">${sortThHtml('进站 / 复访', 'first_visit_asc', state.sort === 'first_visit_desc' ? 'first_visit_desc' : 'last_visit_desc')}</th>`,
        `<th scope="col" class="crm2-col-value">${sortThHtml('订单 / 购物车价值', 'spent_asc', 'spent_desc')}</th>`,
        `<th scope="col" class="crm2-col-time">最近下单时间</th>`,
        `<th scope="col" class="crm2-sticky-right">操作</th>`,
      ];
    } else if (mode === 'standard') {
      headCells = [
        `<th scope="col" class="crm2-sticky-chk"><input type="checkbox" data-crm2-select-all aria-label="全选本页客户" ${allPageChecked ? 'checked' : ''}></th>`,
        `<th scope="col" class="crm2-sticky-col">${sortThHtml('姓名 / 标签', 'name_asc', 'name_desc')}</th>`,
        `<th scope="col">${sortThHtml('等级 / 状态', 'tier_asc', 'tier_desc')}</th>`,
        `<th scope="col">联系方式</th>`,
        `<th scope="col">${crossIso ? '来源 / 邮编' : '来源 / 共跟 / 邮编'}</th>`,
        `<th scope="col">${sortThHtml('站内行为 / 进站时间', 'first_visit_asc', 'last_visit_desc')}</th>`,
        `<th scope="col">${sortThHtml('订单 / 消费', 'spent_asc', 'spent_desc')}</th>`,
        `<th scope="col" class="crm2-sticky-right">操作</th>`,
      ];
    } else if (mode === 'behavior') {
      headCells = [
        `<th scope="col" class="crm2-sticky-chk"><input type="checkbox" data-crm2-select-all aria-label="全选本页客户" ${allPageChecked ? 'checked' : ''}></th>`,
        `<th scope="col" class="crm2-sticky-col">${sortThHtml('姓名', 'name_asc', 'name_desc')}</th>`,
        `<th scope="col">${sortThHtml('等级', 'tier_asc', 'tier_desc')}</th>`,
        `<th scope="col">${crossIso ? '来源' : '来源 / 共跟'}</th>`,
        `<th scope="col">${sortThHtml('进站时间', 'first_visit_asc', 'last_visit_desc')}</th>`,
        `<th scope="col">关注商品</th>`,
        `<th scope="col">购物车商品</th>`,
        `<th scope="col">浏览商品</th>`,
        `<th scope="col">购买商品</th>`,
        `<th scope="col">${sortThHtml('订单 / 物流', 'spent_asc', 'spent_desc')}</th>`,
        `<th scope="col" class="crm2-sticky-right">操作</th>`,
      ];
    } else {
      headCells = [
        `<th scope="col" class="crm2-sticky-chk"><input type="checkbox" data-crm2-select-all aria-label="全选本页客户" ${allPageChecked ? 'checked' : ''}></th>`,
        `<th scope="col" class="crm2-sticky-col">${sortThHtml('姓名', 'name_asc', 'name_desc')}</th>`,
        `<th scope="col">${sortThHtml('等级 / 状态', 'tier_asc', 'tier_desc')}</th>`,
        `<th scope="col">标签</th>`,
        `<th scope="col">手机号</th>`,
        `<th scope="col">邮箱</th>`,
        `<th scope="col">${crossIso ? '来源' : '来源 / 共跟'}</th>`,
        `<th scope="col">地址</th>`,
        `<th scope="col">邮编</th>`,
        `<th scope="col">客户生日</th>`,
        `<th scope="col">${sortThHtml('进站时间', 'first_visit_asc', 'first_visit_desc')}</th>`,
        `<th scope="col">关注商品</th>`,
        `<th scope="col">购物车商品</th>`,
        `<th scope="col">浏览商品</th>`,
        `<th scope="col">购买商品</th>`,
        `<th scope="col">${sortThHtml('订单 / 物流', 'spent_asc', 'spent_desc')}</th>`,
        `<th scope="col" class="crm2-sticky-right">操作</th>`,
      ];
    }

    const rowsHtml = pageItems.length
      ? pageItems.map((c) => {
          const isSel = state.selectedIds.has(c.id);
          const isOpen = state.drawerOpen && state.selectedId === c.id;
          const rowCls = [
            c.pinRank === 0 ? 'is-urgent-red' : c.pinRank === 1 ? 'is-urgent-yellow' : '',
            isSel ? 'is-selected' : '',
            isOpen ? 'is-active-drawer' : '',
          ].filter(Boolean).join(' ');
          let badges = c.badges || [];
          let inlineTags = c.tags || [];
          if (isStaffStandard) {
            const repurchaseTag = '已签收·待复购关怀';
            const showDelivered = badges.some((b) => b.kind === 'repurchase' || String(b.text || '').trim() === repurchaseTag)
              || inlineTags.some((t) => String(t || '').trim() === repurchaseTag);
            const keepLabel = (text) => text !== '弃单待催付' && text !== repurchaseTag && !(showDelivered && text === '已签收');
            badges = badges.filter((b) => b.kind !== 'abandoned' && b.kind !== 'repurchase' && keepLabel(String(b.text || '').trim()));
            if (showDelivered) badges.push({ kind: 'repurchase', text: '已签收' });
            inlineTags = inlineTags.filter((t) => {
              const tag = String(t || '').trim();
              return !/^(?:v\d+_)?lead_/i.test(tag) && keepLabel(tag);
            });
          }
          const badgeHtml = [
            initiationPillHtml(c.initiation, true),
            broadcastMarkBadgeHtml(c.id, true),
            !crossIso && c.isCrossStore ? '<span class="crm2-pill is-cross">跨站</span>' : '',
            c.isEmailOnly ? '<span class="crm2-pill is-email-sm">仅邮箱</span>' : '',
            ...badges.map((b) => `<span class="crm2-pill is-${esc(b.kind)}">${esc(b.text)}</span>`),
          ].filter(Boolean).join('');
          const inlineTagsHtml = inlineTags.slice(0, 2).map((t) => `<span class="crm2-tag-chip" title="${esc(t)}">${esc(t)}</span>`).join('')
            + (inlineTags.length > 2 ? `<small class="crm2-cell-more">+${inlineTags.length - 2}</small>` : '');
          const fullTagsHtml = (c.tags || []).length
            ? c.tags.slice(0, 3).map((t) => `<span class="crm2-tag-chip" title="${esc(t)}">${esc(t)}</span>`).join('') + (c.tags.length > 3 ? `<small class="crm2-cell-more">+${c.tags.length - 3}</small>` : '')
            : '<span class="crm2-cell-empty">—</span>';
          const storeTags = (c.stores || []).map((s) => `<span class="crm2-store-tag" title="${esc(s.storeDomain || '')}">${esc(s.storeId)}</span>`).join('');
          const fulfillBadge = c.latestFulfillmentStatus
            ? `<span class="crm2-pill is-${esc(c.latestFulfillmentStatus)}">${esc(FULFILL_ZH[c.latestFulfillmentStatus] || c.latestFulfillmentStatus)}</span>`
            : '';
          const spentNum = Number(c.totalSpent || 0);
          const abAmt = Number(c.abandonedAmount || 0);
          const cartAmt = Number(c.cartAmount || 0);
          const tierNorm = normTier(c.tier);
          const spentHtml = `<span class="crm2-spent-amt${spentNum <= 0 ? ' is-zero' : ''}">$${esc(c.totalSpent || '0.00')}</span> <span class="crm2-order-cnt">· ${c.paidCount || 0} 单</span>`;
          let orderPrimaryHtml = `<div>${spentHtml}</div>`;
          let potSubBadge = '';
          if (spentNum <= 0 && (c.paidCount || 0) === 0) {
            if ((tierNorm === 'A' || abAmt > 0) && (abAmt > 0 || cartAmt > 0)) {
              const shownAmt = abAmt > 0 ? abAmt : cartAmt;
              orderPrimaryHtml = `<div><span class="crm2-pot-amt is-abandoned" title="A类弃单最新待转化购物车金额">弃单 $${fmtUsdMoney(shownAmt)}</span></div>`;
            } else if ((tierNorm === 'B' || cartAmt > 0) && cartAmt > 0) {
              orderPrimaryHtml = `<div><span class="crm2-pot-amt is-cart" title="B类客户实时加购车金额">购物车 $${fmtUsdMoney(cartAmt)}</span></div>`;
            }
          } else if (abAmt > 0) {
            potSubBadge = `<span class="crm2-pot-amt is-abandoned is-sub">待付弃单 $${fmtUsdMoney(abAmt)}</span>`;
          } else if (cartAmt > 0 && tierNorm === 'B') {
            potSubBadge = `<span class="crm2-pot-amt is-cart is-sub">新加购 $${fmtUsdMoney(cartAmt)}</span>`;
          }
          const inspectBtn = scope === 'master' && c.legacySite && c.legacyCustomerId
            ? `<button type="button" class="crm2-btn crm2-btn-sm" data-master="openCust" data-id="${esc(c.legacySite)}" data-cid="${esc(c.legacyCustomerId)}">巡检</button>`
            : '';
          const waBtn = scope === 'agent' && c.primaryPhone
            ? `<button type="button" class="crm2-btn crm2-btn-sm crm2-btn-soft" data-crm2-wa-cid="${esc(c.id)}">发消息</button>`
            : '';
          const emAwait = Number(c.emailSummary?.awaitingReplyCount || 0);
          const emailBtn = c.primaryEmail
            ? `<button type="button" class="crm2-btn crm2-btn-sm${!c.primaryPhone ? ' crm2-btn-indigo-soft' : ''}" data-crm2-email-cid="${esc(c.id)}" title="打开邮件往来 / 发邮件">${emAwait ? `邮件(${emAwait})` : '邮件'}</button>`
            : '';
          const bcBtn = state.user?.role !== 'supervisor'
            ? `<button type="button" class="crm2-btn crm2-btn-sm crm2-btn-bc" data-crm2-bc-cid="${esc(c.id)}" title="挂入群发队列">挂入群发</button>`
            : '';
          const opsTd = `<td class="crm2-sticky-right crm2-nowrap"><div class="crm2-row-ops">${waBtn}${emailBtn}${bcBtn}${inspectBtn}<button type="button" class="crm2-btn crm2-btn-sm" data-crm2-open-cid="${esc(c.id)}">档案</button></div></td>`;
          const chkTd = `<td class="crm2-sticky-chk"><input type="checkbox" data-crm2-select-row="${esc(c.id)}" ${isSel ? 'checked' : ''} aria-label="选择 ${esc(c.name)}"></td>`;
          const nameTd = (showInlineTags) => `<td class="crm2-sticky-col">
            <div class="crm2-cust-cell">
              ${avatarHtml(c)}
              <div class="crm2-cust-info">
                <button type="button" class="crm2-name-link" data-crm2-open-cid="${esc(c.id)}" title="${esc(c.name || '未命名客户')}">${esc(c.name || '未命名客户')}</button>
                ${namePartsHtml(c, 'list')}
                ${(badgeHtml || (showInlineTags && inlineTagsHtml)) ? `<div class="crm2-row-tags">${badgeHtml}${showInlineTags ? inlineTagsHtml : ''}</div>` : ''}
              </div>
            </div>
          </td>`;
          const gradeTd = `<td class="crm2-nowrap${isStaffStandard ? ' crm2-col-grade' : ''}"><div class="crm2-grade-cell">${rankButtonHtml(c, isCompact ? 'sm' : 'md')}${isStaffStandard ? '' : statusPillBtnHtml(c)}</div></td>`;
          const orderTd = `<td class="crm2-nowrap crm2-order-col">
            ${orderPrimaryHtml}
            ${(c.activeAbandonedCount || fulfillBadge || potSubBadge) ? `<div class="crm2-row-tags" style="margin-top:3px">${fulfillBadge}${potSubBadge}${c.activeAbandonedCount ? `<span class="crm2-warn-txt">弃单 ${c.activeAbandonedCount} 笔</span>` : ''}</div>` : ''}
            ${c.lastContactAt ? `<small class="crm2-cell-sub" title="最近联系：${esc(fmtShortTime(c.lastContactAt))}">${esc(c.lastContactBy || '')} · ${esc(fmtRelShort(c.lastContactAt))}</small>` : ''}
          </td>`;

          if (mode === 'standard') {
            const contactTd = `<td${isStaffStandard ? ' class="crm2-col-contact"' : ''}>
                <div class="crm2-contact-stack">
                  <div class="crm2-contact-line">
                    <span class="crm2-contact-txt${c.primaryPhone ? '' : ' crm2-cell-empty'}" title="${esc(c.primaryPhone || '')}">${esc(c.primaryPhone || '—')}</span>
                    ${c.primaryPhone && !piiMasked ? `<button type="button" class="crm2-copy-mini" data-crm2-copy="${esc(c.primaryPhone)}">复制</button>` : ''}
                  </div>
                  <div class="crm2-contact-line is-email">
                    <span class="crm2-contact-txt${c.primaryEmail ? '' : ' crm2-cell-empty'}" title="${esc(c.primaryEmail || '')}">${esc(c.primaryEmail || '—')}</span>
                    ${c.primaryEmail && !piiMasked ? `<button type="button" class="crm2-copy-mini" data-crm2-copy="${esc(c.primaryEmail)}">复制</button>` : ''}
                  </div>
                </div>
              </td>`;
            if (isStaffStandard) {
              const country = String(c.address?.country || '').trim();
              const code = country.toUpperCase();
              const countryLabel = /^[a-z]{2}$/i.test(country) && code !== 'ZZ'
                ? countryNames?.of(code) || (code === 'US' ? '美国' : country)
                : country || '—';
              const countryHtml = countryLabel === '—'
                ? '<span class="crm2-cell-empty">—</span>'
                : `<span class="crm2-country-name" title="${esc(countryLabel)}">${esc(countryLabel)}</span>`;
              let valueHtml = '';
              if (tierNorm === 'A' || tierNorm === 'B') {
                const isAbandonedVal = tierNorm === 'A' && abAmt > 0;
                const amount = isAbandonedVal ? abAmt : cartAmt;
                if (Number.isFinite(amount) && amount > 0) {
                  valueHtml = `<span class="crm2-spent-amt ${isAbandonedVal ? 'is-pot-abandoned' : 'is-pot-cart'}" title="${isAbandonedVal ? 'A类待转化弃单金额（未成交）' : 'B类实时加购车金额（未成交）'}">$${esc(fmtUsdMoney(amount))}</span>`;
                }
                if (Number.isSafeInteger(c.cartQuantity) && c.cartQuantity > 0) {
                  const cartTip = c.cartItems?.length ? `购物车商品：${c.cartItems.map((x) => x.title).join('、')}` : '';
                  valueHtml += `<small class="crm2-cell-sub crm2-cart-qty ${isAbandonedVal ? 'is-ab' : 'is-cart'}" title="${esc(cartTip)}">加购 ${esc(c.cartQuantity)} 件</small>`;
                }
                if (!valueHtml) valueHtml = '<span class="crm2-cell-empty">—</span>';
              } else if (c.paidCount > 0) {
                valueHtml = `<span class="crm2-spent-amt is-paid">$${esc(c.totalSpent || '0.00')}</span> <span class="crm2-order-cnt is-paid">· ${c.paidCount || 0} 单</span>`;
              } else {
                valueHtml = '<span class="crm2-cell-empty">—</span>';
              }
              const firstVisitTxt = fmtShortTime(c.firstVisitedAt);
              const lastVisitTxt = fmtShortTime(c.lastVisitedAt);
              const hasFirstVisit = firstVisitTxt !== '—';
              const hasLastVisit = lastVisitTxt !== '—';
              const isRevisitSort = state.sort === 'last_visit_desc';
              const visitTip = `首次进站：${hasFirstVisit ? firstVisitTxt : '暂无'} · 最近复访：${hasLastVisit ? lastVisitTxt : '暂无'}`;
              let visitCellHtml = '<span class="crm2-cell-empty">—</span>';
              if (hasFirstVisit || hasLastVisit) {
                if (isRevisitSort) {
                  if (hasLastVisit) {
                    visitCellHtml = `<div class="crm2-visit-stack" data-crm2-visit-cell="1" title="${esc(visitTip)}">
                      <div class="crm2-visit-line is-primary is-revisit"><span class="crm2-visit-k is-revisit">复</span><span>${esc(lastVisitTxt)}</span></div>
                      ${hasFirstVisit ? `<div class="crm2-visit-line is-sub"><span class="crm2-visit-k">首</span><span>${esc(firstVisitTxt)}</span></div>` : ''}
                    </div>`;
                  } else {
                    visitCellHtml = `<div class="crm2-visit-stack" data-crm2-visit-cell="1" title="${esc(visitTip)}">
                      <div class="crm2-visit-line is-primary"><span class="crm2-visit-k">首</span><span>${esc(firstVisitTxt)}</span></div>
                      <div class="crm2-visit-line is-sub"><span class="crm2-visit-none">暂无复访</span></div>
                    </div>`;
                  }
                } else {
                  const showRevisitSub = hasLastVisit && (!hasFirstVisit || lastVisitTxt !== firstVisitTxt);
                  visitCellHtml = `<div class="crm2-visit-stack" data-crm2-visit-cell="1" title="${esc(visitTip)}">
                    ${hasFirstVisit
                      ? `<div class="crm2-visit-line is-primary"><span class="crm2-visit-k">首</span><span>${esc(firstVisitTxt)}</span></div>`
                      : ''}
                    ${showRevisitSub
                      ? `<div class="crm2-visit-line ${hasFirstVisit ? 'is-sub' : 'is-primary'}"><span class="crm2-visit-k is-revisit">复</span><span>${esc(lastVisitTxt)}</span></div>`
                      : ''}
                  </div>`;
                }
              }
              const latestOrderTxt = fmtShortTime(c.latestOrderAt);
              return `<tr class="${rowCls}" data-crm2-table-row="${esc(c.id)}">
                ${chkTd}
                ${nameTd(true)}
                <td class="crm2-col-country">${countryHtml}</td>
                ${gradeTd}
                ${contactTd}
                <td class="crm2-time-cell crm2-col-time crm2-col-visit">${visitCellHtml}</td>
                <td class="crm2-nowrap crm2-order-col crm2-col-value">${valueHtml}</td>
                <td class="crm2-time-cell crm2-col-time">${latestOrderTxt === '—' ? '<span class="crm2-cell-empty">—</span>' : esc(latestOrderTxt)}</td>
                ${opsTd}
              </tr>`;
            }
            const addrTxt = c.addressLine ? `<span style="overflow:hidden;text-overflow:ellipsis">${esc(c.addressLine)}</span>` : '';
            const zipTxt = c.postalCode ? `<span class="crm2-zip-chip" title="邮编">${esc(c.postalCode)}</span>` : '';
            return `<tr class="${rowCls}" data-crm2-table-row="${esc(c.id)}">
              ${chkTd}
              ${nameTd(true)}
              ${gradeTd}
              ${contactTd}
              <td>
                <div class="crm2-region-stack">
                  <div class="crm2-row-tags"><strong style="font-size:12px">${esc(c.mediaBuyerLabel || '—')}</strong>${!crossIso && (c.coAgents || []).length >= 2 ? `<span class="crm2-coagent-chip" data-crm2-tip-host data-crm2-tip="多人共跟（${c.coAgents.length}人）" data-crm2-tip-sub="${esc(c.coAgents.map((a) => a.name || a.siteId).join(' · '))}">共跟 ${c.coAgents.length}人</span>` : ''}${storeTags}</div>
                  ${(zipTxt || addrTxt) ? `<div class="crm2-addr-line" title="${esc((c.addressLine || '') + (c.postalCode ? ' ' + c.postalCode : ''))}">${zipTxt}${addrTxt}</div>` : '<small class="crm2-cell-empty">未采地址</small>'}
                </div>
              </td>
              <td>${fmtBehaviorSummary(c)}</td>
              ${orderTd}
              ${opsTd}
            </tr>`;
          }

          if (mode === 'behavior') {
            return `<tr class="${rowCls}" data-crm2-table-row="${esc(c.id)}">
              ${chkTd}
              ${nameTd(false)}
              <td class="crm2-nowrap">${rankButtonHtml(c, isCompact ? 'sm' : 'md')}</td>
              <td>
                <div><strong>${esc(c.mediaBuyerLabel || '—')}</strong>${!crossIso && (c.coAgents || []).length >= 2 ? ` <span class="crm2-coagent-chip" data-crm2-tip-host data-crm2-tip="多人共跟（${c.coAgents.length}人）" data-crm2-tip-sub="${esc(c.coAgents.map((a) => a.name || a.siteId).join(' · '))}">共跟 ${c.coAgents.length}人</span>` : ''}</div>
                <div class="crm2-row-tags" style="margin-top:2px">${storeTags}</div>
              </td>
              <td class="crm2-nowrap">
                <div>首：${esc(fmtShortTime(c.firstVisitedAt))}</div>
                ${c.lastVisitedAt ? `<small class="crm2-cell-sub">复：${esc(fmtShortTime(c.lastVisitedAt))}</small>` : ''}
              </td>
              <td>${fmtProductsCell(c.followedProducts, 'followed')}</td>
              <td>${fmtProductsCell(c.cartItems, 'cart', c)}</td>
              <td>${fmtProductsCell(c.viewedProducts, 'viewed')}</td>
              <td>${fmtProductsCell(c.purchasedProducts, 'purchased')}</td>
              ${orderTd}
              ${opsTd}
            </tr>`;
          }

          // 'full' — all 12 explicit atomic fields as standalone columns
          return `<tr class="${rowCls}" data-crm2-table-row="${esc(c.id)}">
            ${chkTd}
            ${nameTd(false)}
            ${gradeTd}
            <td><div class="crm2-row-tags">${fullTagsHtml}</div></td>
            <td class="crm2-nowrap">
              <span>${esc(c.primaryPhone || '—')}</span>
              ${c.primaryPhone && !piiMasked ? ` <button type="button" class="crm2-copy-mini" data-crm2-copy="${esc(c.primaryPhone)}">复制</button>` : ''}
            </td>
            <td class="crm2-break">
              <span>${esc(c.primaryEmail || '—')}</span>
              ${c.primaryEmail && !piiMasked ? ` <button type="button" class="crm2-copy-mini" data-crm2-copy="${esc(c.primaryEmail)}">复制</button>` : ''}
            </td>
            <td>
              <div><strong>${esc(c.mediaBuyerLabel || '—')}</strong>${!crossIso && (c.coAgents || []).length >= 2 ? ` <span class="crm2-coagent-chip" data-crm2-tip-host data-crm2-tip="多人共跟（${c.coAgents.length}人）" data-crm2-tip-sub="${esc(c.coAgents.map((a) => a.name || a.siteId).join(' · '))}">共跟 ${c.coAgents.length}人</span>` : ''}</div>
              <div class="crm2-row-tags" style="margin-top:3px">${storeTags}</div>
              ${c.attributionSummary ? `<small class="crm2-cell-sub">${esc(c.attributionSummary)}</small>` : ''}
            </td>
            <td style="min-width:150px;max-width:220px">${esc(c.addressLine || '—')}</td>
            <td class="crm2-nowrap">${c.postalCode ? `<span class="crm2-zip-chip">${esc(c.postalCode)}</span>` : '<span class="crm2-cell-empty">—</span>'}</td>
            <td class="crm2-nowrap">${esc(c.birthday || '未填')}</td>
            <td class="crm2-nowrap">
              <div>首：${esc(fmtShortTime(c.firstVisitedAt))}</div>
              ${c.lastVisitedAt ? `<small class="crm2-cell-sub">复：${esc(fmtShortTime(c.lastVisitedAt))}</small>` : ''}
            </td>
            <td>${fmtProductsCell(c.followedProducts, 'followed')}</td>
            <td>${fmtProductsCell(c.cartItems, 'cart', c)}</td>
            <td>${fmtProductsCell(c.viewedProducts, 'viewed')}</td>
            <td>${fmtProductsCell(c.purchasedProducts, 'purchased')}</td>
            ${orderTd}
            ${opsTd}
          </tr>`;
        }).join('')
      : `<tr><td colspan="${headCells.length}" class="crm2-empty">没有符合当前筛选条件的客户 · <button type="button" class="crm2-btn crm2-btn-sm" data-crm2-empty-reset>清空筛选</button></td></tr>`;

    const mobCardsHtml = pageItems.length
      ? `<div class="crm2-mob-cards">${pageItems.map((c) => `
          <article class="crm2-mob-card ${c.pinRank === 0 ? 'is-urgent-red' : c.pinRank === 1 ? 'is-urgent-yellow' : ''}" data-crm2-table-row="${esc(c.id)}">
            <div class="crm2-row-top">
              <div style="display:flex;align-items:center;gap:7px;min-width:0">
                ${rankButtonHtml(c, 'sm')}
                <strong style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(c.name || '未命名客户')}</strong>
                ${statusPillBtnHtml(c)}
              </div>
              <span class="crm2-store-tag">${esc(c.mediaBuyerLabel || '未归属')}</span>
            </div>
            <div class="crm2-muted">手机：${esc(c.primaryPhone || '—')} · 邮箱：${esc(c.primaryEmail || '—')}</div>
            <div class="crm2-muted">首访：${esc(fmtShortTime(c.firstVisitedAt))}${c.lastVisitedAt ? ` · 复访：${esc(fmtShortTime(c.lastVisitedAt))}` : ''}</div>
            <div class="crm2-muted">地址：${esc(c.addressLine || '—')} · 邮编：${esc(c.postalCode || '—')} · 生日：${esc(c.birthday || '未填')}</div>
            <div class="crm2-muted">关注 ${c.followedCount || 0} · 加购 ${c.cartCount || 0} · 浏览 ${c.viewedCount || 0} · 已购 ${c.purchasedCount || 0} · ${Number(c.totalSpent || 0) > 0 ? `<strong>$${esc(c.totalSpent)}</strong>` : (Number(c.potentialAmount || 0) > 0 ? `<strong style="color:${normTier(c.tier) === 'A' ? '#c2410c' : '#6d28d9'}">${normTier(c.tier) === 'A' ? '弃单' : '购物车'} $${fmtUsdMoney(c.potentialAmount)}</strong>` : '<strong>$0.00</strong>')}</div>
            <div class="crm2-btn-row" style="margin-top:4px">
              <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary" data-crm2-open-cid="${esc(c.id)}">查看档案</button>
              ${scope === 'agent' && c.primaryPhone ? `<button type="button" class="crm2-btn crm2-btn-sm" data-crm2-wa-cid="${esc(c.id)}">发消息</button>` : ''}
              ${c.primaryEmail ? `<button type="button" class="crm2-btn crm2-btn-sm" data-crm2-email-cid="${esc(c.id)}">发邮件</button>` : ''}
            </div>
          </article>
        `).join('')}</div>`
      : '<div class="crm2-mob-cards"><div class="crm2-empty">暂无匹配客户</div></div>';

    const showHbar = mode !== 'standard';
    const rangeStart = total === 0 ? 0 : startIdx + 1;
    const rangeEnd = Math.min(total, startIdx + pageItems.length);
    const pageNums = buildPageNumbers(curPage, totalPages);
    const pageBtnsHtml = totalPages > 1
      ? `<button type="button" class="crm2-page-btn" data-crm2-page="${curPage - 1}" ${curPage <= 1 ? 'disabled' : ''} aria-label="上一页">‹</button>`
        + pageNums.map((p) => p === '…'
          ? '<span class="crm2-page-ellipsis">…</span>'
          : `<button type="button" class="crm2-page-btn${p === curPage ? ' active' : ''}" data-crm2-page="${p}">${p}</button>`
        ).join('')
        + `<button type="button" class="crm2-page-btn" data-crm2-page="${curPage + 1}" ${curPage >= totalPages ? 'disabled' : ''} aria-label="下一页">›</button>`
      : '';

    const piiSearchNoticeHtml = (piiMasked && state.blockedPiiSearch && state.q)
      ? '<div class="crm2-pii-search-notice">隐私保护模式下不支持按完整手机号或邮箱反查，请使用姓名、订单号、手机后 4 位、邮编或地址搜索。</div>'
      : '';

    return `
      ${piiSearchNoticeHtml}
      ${mobCardsHtml}
      <div class="crm2-hscroll-bar" ${showHbar ? '' : 'hidden'}>
        <span>${mode === 'full' ? '完整 12 项原子字段视图' : '站内行为足迹视图'} · 长按 <kbd class="crm2-kbd">Space</kbd> 键即可像拖动整张大图一样自由平移全表，或按住 <strong>Shift + 滚轮</strong> 横移</span>
        <span class="crm2-hscroll-btns">
          <button type="button" class="crm2-hscroll-btn" data-crm2-hscroll="-420">◀ 左移</button>
          <button type="button" class="crm2-hscroll-btn" data-crm2-hscroll="420">右移 ▶</button>
        </span>
      </div>
      <div class="crm2-table-scroll" tabindex="0" aria-label="客户列表">
        <table class="crm2-main-table is-view-${mode} is-scope-${scope}${isCompact ? ' is-compact' : ''}${isStaffStandard ? ' is-staff-standard' : ''}">
          <thead><tr>${headCells.join('')}</tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
      <div class="crm2-table-foot">
        <span>显示第 <strong>${rangeStart}–${rangeEnd}</strong> 条，共 <strong>${total}</strong> 位${total !== state.allCustomers.length ? `（总库 ${state.allCustomers.length} 位）` : ''}</span>
        <div class="crm2-pager-controls">
          <select class="crm2-pager-size" data-crm2-page-size aria-label="每页显示条数">
            ${[25, 50, 100].map((n) => `<option value="${n}" ${state.pageSize === n ? 'selected' : ''}>${n} 条/页</option>`).join('')}
          </select>
          ${pageBtnsHtml}
        </div>
      </div>
    `;
  }

  // ---- Space-Hold Canvas Drag Mode for Customer Table (Figma/Photoshop Hand Tool) ----
  const spacePan = {
    wired: false,
    active: false,
    dragging: false,
    scroller: null,
    startX: 0,
    startY: 0,
    startL: 0,
    startT: 0,
    vx: 0,
    vy: 0,
    lastX: 0,
    lastY: 0,
    lastT: 0,
    raf: 0,
    suppressClickUntil: 0,
  };

  function getVisibleCustomerTableScrollers() {
    return [...document.querySelectorAll('#app-shell:not([hidden]) [data-crm2-main-customers] .crm2-table-scroll, #master:not([hidden]) [data-crm2-master-directory] .crm2-table-scroll')]
      .filter((el) => el.offsetParent !== null && el.getBoundingClientRect().width > 0);
  }

  function ensurePanHud() {
    let hud = document.getElementById('crm2-pan-hud');
    if (hud) return hud;
    hud = document.createElement('div');
    hud.id = 'crm2-pan-hud';
    hud.className = 'crm2-pan-hud';
    hud.setAttribute('role', 'status');
    hud.setAttribute('aria-live', 'polite');
    hud.innerHTML = '<span>✋ 画布拖拽模式 · 按住鼠标左键自由拖看全部列 · 松开 <kbd class="crm2-kbd">Space</kbd> 恢复正常</span>';
    document.body.appendChild(hud);
    return hud;
  }

  function isSpacePanBlockedByContext(target) {
    if (state.drawerOpen) return true;
    if (document.querySelector('dialog[open], .crm2-modal-backdrop:not([hidden]), .crm2-picker-backdrop:not([hidden]), .crm2-link-backdrop:not([hidden])')) return true;
    if (!target || typeof target.closest !== 'function') return false;
    if (target.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]')) return true;
    return false;
  }

  function stopSpacePanMomentum() {
    if (spacePan.raf) { cancelAnimationFrame(spacePan.raf); spacePan.raf = 0; }
  }

  function exitSpacePanMode() {
    const wasActive = spacePan.active || spacePan.dragging;
    spacePan.active = false;
    spacePan.dragging = false;
    spacePan.scroller = null;
    if (wasActive) {
      document.querySelectorAll('.crm2-table-scroll.is-space-pan').forEach((el) => {
        el.classList.remove('is-space-pan', 'is-panning');
        updateScrollShadows(el);
      });
      const hud = document.getElementById('crm2-pan-hud');
      if (hud) hud.classList.remove('is-show');
    }
  }

  function ensureTableSpacePanWired() {
    if (spacePan.wired) return;
    spacePan.wired = true;

    document.addEventListener('keydown', (e) => {
      if (e.code !== 'Space' && e.key !== ' ') return;
      if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      if (isSpacePanBlockedByContext(e.target)) return;
      const scrollers = getVisibleCustomerTableScrollers();
      if (!scrollers.length) return;
      e.preventDefault();
      if (spacePan.active) return;
      spacePan.active = true;
      stopSpacePanMomentum();
      closeInlinePopovers();
      scrollers.forEach((el) => el.classList.add('is-space-pan'));
      ensurePanHud().classList.add('is-show');
    }, true);

    document.addEventListener('keyup', (e) => {
      if (e.code === 'Space' || e.key === ' ') exitSpacePanMode();
    }, true);

    window.addEventListener('blur', exitSpacePanMode);
    document.addEventListener('visibilitychange', () => { if (document.hidden) exitSpacePanMode(); });

    document.addEventListener('mousedown', (e) => {
      if (!spacePan.active || e.button !== 0) return;
      const scroller = e.target?.closest?.('.crm2-table-scroll.is-space-pan');
      if (!scroller) return;
      e.preventDefault();
      stopSpacePanMomentum();
      spacePan.dragging = true;
      spacePan.scroller = scroller;
      spacePan.startX = e.clientX;
      spacePan.startY = e.clientY;
      spacePan.startL = scroller.scrollLeft;
      spacePan.startT = scroller.scrollTop;
      spacePan.lastX = e.clientX;
      spacePan.lastY = e.clientY;
      spacePan.lastT = performance.now();
      spacePan.vx = 0;
      spacePan.vy = 0;
      spacePan.suppressClickUntil = Date.now() + 350;
      scroller.classList.add('is-panning');
    }, true);

    window.addEventListener('mousemove', (e) => {
      if (!spacePan.dragging || !spacePan.scroller) return;
      e.preventDefault();
      const scroller = spacePan.scroller;
      const dx = e.clientX - spacePan.startX;
      const dy = e.clientY - spacePan.startY;
      scroller.scrollLeft = spacePan.startL - dx;
      scroller.scrollTop = spacePan.startT - dy;
      const now = performance.now();
      const dt = Math.max(8, now - spacePan.lastT);
      spacePan.vx = ((e.clientX - spacePan.lastX) / dt) * 16;
      spacePan.vy = ((e.clientY - spacePan.lastY) / dt) * 16;
      spacePan.lastX = e.clientX;
      spacePan.lastY = e.clientY;
      spacePan.lastT = now;
      spacePan.suppressClickUntil = Date.now() + 260;
    }, { passive: false });

    window.addEventListener('mouseup', () => {
      if (!spacePan.dragging) return;
      const scroller = spacePan.scroller;
      spacePan.dragging = false;
      spacePan.scroller = null;
      if (scroller) scroller.classList.remove('is-panning');
      let vx = spacePan.vx;
      let vy = spacePan.vy;
      if (scroller && (Math.abs(vx) > 0.8 || Math.abs(vy) > 0.8)) {
        const glide = () => {
          vx *= 0.91;
          vy *= 0.91;
          if (Math.abs(vx) < 0.3 && Math.abs(vy) < 0.3) { spacePan.raf = 0; return; }
          scroller.scrollLeft -= vx;
          scroller.scrollTop -= vy;
          spacePan.raf = requestAnimationFrame(glide);
        };
        spacePan.raf = requestAnimationFrame(glide);
      }
    });
  }

  function updateScrollShadows(scroller) {
    if (!scroller) return;
    const top = scroller.scrollTop > 2;
    const left = scroller.scrollLeft > 4;
    const right = scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 4;
    scroller.classList.toggle('is-scrolled-top', top);
    scroller.classList.toggle('is-scrolled-left', left);
    scroller.classList.toggle('is-scrolled-right', right);
  }

  function renderUnifiedCustomerTables(errorMsg = '', opts = {}) {
    ensureTableSpacePanWired();
    document.querySelectorAll('[data-crm2-table-body]').forEach((el) => {
      const prevScroll = el.querySelector('.crm2-table-scroll');
      const keepLeft = opts.resetScrollLeft ? 0 : (prevScroll ? prevScroll.scrollLeft : 0);
      const scope = el.dataset.crm2Scope || 'agent';
      el.innerHTML = renderUnifiedTableHtml(scope, errorMsg);

      const scroller = el.querySelector('.crm2-table-scroll');
      if (scroller) {
        if (keepLeft > 0 && scroller.scrollWidth > scroller.clientWidth) scroller.scrollLeft = keepLeft;
        else scroller.scrollLeft = 0;
        updateScrollShadows(scroller);
        scroller.addEventListener('scroll', () => {
          closeInlinePopovers();
          updateScrollShadows(scroller);
        }, { passive: true });
        scroller.addEventListener('wheel', (ev) => {
          if (ev.shiftKey && Math.abs(ev.deltaY) > 0 && scroller.scrollWidth > scroller.clientWidth) {
            ev.preventDefault();
            scroller.scrollLeft += ev.deltaY;
          }
        }, { passive: false });
      }
      el.querySelectorAll('[data-crm2-hscroll]').forEach((btn) => {
        btn.addEventListener('click', () => {
          if (scroller) scroller.scrollBy({ left: Number(btn.dataset.crm2Hscroll || 0), behavior: 'smooth' });
        });
      });

      el.querySelectorAll('[data-crm2-sort-col]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.sort = btn.dataset.crm2SortCol;
          document.querySelectorAll('.crm2-main-panel').forEach(syncToolbarControls);
          applyLocalFiltersAndSort(true);
        });
      });
      el.querySelectorAll('[data-crm2-pick-rank]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          openRankPopover(btn, btn.dataset.crm2PickRank, btn.dataset.curTier || '');
        });
      });
      el.querySelectorAll('[data-crm2-pick-status]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          openStatusPopover(btn, btn.dataset.crm2PickStatus, btn.dataset.curStatus || '');
        });
      });
      el.querySelectorAll('[data-crm2-copy]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          copyText(btn.dataset.crm2Copy, btn.dataset.crm2CopyMsg || `已复制：${btn.dataset.crm2Copy}`);
        });
      });
      el.querySelectorAll('[data-crm2-open-cid]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          openProfile(btn.dataset.crm2OpenCid);
        });
      });
      el.querySelectorAll('[data-crm2-wa-cid]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const target = state.allCustomers.find((x) => x.id === btn.dataset.crm2WaCid);
          if (target) openWhatsAppForCustomer(target);
        });
      });
      el.querySelectorAll('[data-crm2-email-cid]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          openProfile(btn.dataset.crm2EmailCid, { tab: 'email' });
        });
      });
      el.querySelectorAll('[data-crm2-bc-cid]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const cid = btn.dataset.crm2BcCid;
          const target = state.allCustomers.find((x) => x.id === cid);
          enqueueCustomersToBroadcast({
            customerIds: [cid],
            label: target?.name || target?.primaryPhone || target?.primaryEmail || '该客户',
            sourceEntry: 'customer_list',
          });
        });
      });
      el.querySelectorAll('tbody tr[data-crm2-table-row]').forEach((tr) => {
        tr.addEventListener('click', (e) => {
          if (spacePan.active || Date.now() < spacePan.suppressClickUntil) return;
          if (e.target.closest('button, a, input, select, label, [data-master]')) return;
          if (window.getSelection?.()?.toString?.()) return;
          openProfile(tr.dataset.crm2TableRow);
        });
      });
      el.querySelector('[data-crm2-empty-reset]')?.addEventListener('click', () => {
        const panel = el.closest('.crm2-main-panel');
        panel?.querySelector('[data-crm2-main-reset]')?.click();
      });
      el.querySelector('[data-crm2-select-all]')?.addEventListener('change', (e) => {
        const rows = [...el.querySelectorAll('[data-crm2-select-row]')];
        rows.forEach((cb) => {
          cb.checked = e.target.checked;
          const id = cb.dataset.crm2SelectRow;
          if (e.target.checked) state.selectedIds.add(id);
          else state.selectedIds.delete(id);
          cb.closest('tr')?.classList.toggle('is-selected', e.target.checked);
        });
        renderBatchToolbarState();
      });
      el.querySelectorAll('[data-crm2-select-row]').forEach((cb) => {
        cb.addEventListener('change', () => {
          const id = cb.dataset.crm2SelectRow;
          if (cb.checked) state.selectedIds.add(id);
          else state.selectedIds.delete(id);
          cb.closest('tr')?.classList.toggle('is-selected', cb.checked);
          const allBoxes = [...el.querySelectorAll('[data-crm2-select-row]')];
          const headCb = el.querySelector('[data-crm2-select-all]');
          if (headCb) headCb.checked = allBoxes.length > 0 && allBoxes.every((x) => x.checked);
          renderBatchToolbarState();
        });
      });
      el.querySelector('[data-crm2-page-size]')?.addEventListener('change', (e) => {
        const n = Number(e.target.value);
        if ([25, 50, 100].includes(n)) {
          state.pageSize = n;
          state.page = 1;
          writePref('crm2_page_size', n);
          renderUnifiedCustomerTables();
        }
      });
      el.querySelectorAll('[data-crm2-page]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const p = Number(btn.dataset.crm2Page);
          if (p >= 1) {
            state.page = p;
            renderUnifiedCustomerTables();
            el.querySelector('.crm2-table-scroll')?.scrollTo({ top: 0 });
          }
        });
      });
    });
  }

  // Main Entry #1: Single Unified Left Sidebar "客户列表" (NO dual tabs!)
  function mountMainCustomerList() {
    if (!state.ready) return;
    const page = document.querySelector('#app-shell section.fid-page');
    if (!page) { renderBatchToolbarState(); return; }
    const h1 = page.querySelector('h1');
    const isCustomersPage = Boolean(h1 && h1.textContent.trim() === '客户列表' && page.querySelector('#fid-customer-search-form'));
    page.classList.toggle('crm2-host-page', isCustomersPage);
    if (!isCustomersPage) { renderBatchToolbarState(); return; }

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
    renderBatchToolbarState();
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
      rank: t.kind === 'logistics_exception' ? 0 : t.kind === 'logistics_expired' ? 1 : t.kind === 'email_reply' ? 2 : 3,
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
            const recStrip = t.kind === 'abandoned_checkout' ? renderRecoveryMailStripHtml(t.recoveryMail) : '';
            const tone = t.kind === 'logistics_exception' ? 'exception' : t.kind === 'logistics_expired' ? 'expired' : t.kind === 'email_reply' ? 'email_reply' : 'abandoned';
            const rowCls = t.kind === 'logistics_exception' ? 'is-urgent-red' : t.kind === 'email_reply' ? 'is-email-todo' : 'is-urgent-yellow';
            const openTab = t.kind === 'email_reply' ? 'email' : '';
            return `<tr class="${rowCls}">
              <td class="crm2-nowrap"><span class="crm2-pill is-${tone}">${esc(t.badge || (t.kind === 'email_reply' ? '邮件待回' : '系统预警'))}</span></td>
              <td><button type="button" class="crm2-name-link" data-crm2-fu-open="${esc(t.customerId)}" data-crm2-fu-tab="${openTab}"><strong>${esc(t.customerName || t.customerId)}</strong></button></td>
              <td>${t.storeId ? `<span class="crm2-store-tag">${esc(t.storeId)}</span>` : '<span class="crm2-cell-empty">—</span>'}</td>
              <td><strong>${esc(t.title)}</strong>${detailTxt ? `<div class="crm2-muted">${esc(detailTxt)}</div>` : ''}${recStrip}</td>
              <td class="crm2-nowrap">${esc(fmtShortTime(t.createdAt || t.dueAt))}</td>
              <td class="crm2-nowrap"><span class="crm2-pill is-${tone}">${t.kind === 'logistics_exception' ? '置顶紧急' : t.kind === 'email_reply' ? '高优待回' : '优先处理'}</span></td>
              <td class="crm2-nowrap">
                <div class="crm2-btn-row">
                  ${t.kind === 'email_reply' ? `<button type="button" class="crm2-btn crm2-btn-sm crm2-btn-indigo" data-crm2-fu-open="${esc(t.customerId)}" data-crm2-fu-tab="email">去回邮件</button>` : ''}
                  <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary" data-crm2-fu-resolve="${esc(t.id)}">完成并闭环</button>
                  <button type="button" class="crm2-btn crm2-btn-sm" data-crm2-fu-open="${esc(t.customerId)}" data-crm2-fu-tab="${openTab}">客户档案</button>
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
      b.addEventListener('click', () => {
        const tab = b.dataset.crm2FuTab || '';
        openProfile(b.dataset.crm2FuOpen, tab ? { tab } : {});
      });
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
    renderBatchToolbarState();
    mountMasterRadarOwners();
  }

  // Hydrate unified 360° archive shortcut on each co-following radar card (ownership assignment removed)
  function mountMasterRadarOwners() {
    if (!state.ready || !isSupervisorOrAdmin()) return;
    const master = document.getElementById('master');
    if (!master || master.hidden) return;
    const slots = master.querySelectorAll('[data-crm2-radar-owner]');
    if (!slots.length) return;

    slots.forEach((slot) => {
      const phone = slot.dataset.crm2RadarOwner || '';
      const directCid = slot.dataset.crm2RadarCid || '';
      const layout = slot.dataset.crm2RadarLayout || '';
      const matched = findCustomerByPhone(phone);
      const cid = matched?.id || directCid;
      const storeHint = matched?.stores?.length ? matched.stores.map((s) => s.storeId).join(' / ') : '';
      const pillTone = matched?.paidCount ? 'is-paid' : (matched?.activeAbandonedCount ? 'is-aband' : 'is-shared');
      const paidHint = matched?.paidCount
        ? `已成交 ${matched.paidCount} 单 · $${esc(matched.totalSpent || '0.00')}`
        : (matched?.activeAbandonedCount ? `弃单 ${matched.activeAbandonedCount} 笔` : (storeHint ? '独立站线索' : '纯 WA 共跟'));
      const sig = `${layout}|${cid}|${storeHint}|${paidHint}`;
      if (slot.dataset.crm2OwnerRendered === sig) return;
      slot.dataset.crm2OwnerRendered = sig;

      if (layout === 'signal') {
        slot.innerHTML = `<span class="crm2-owner-pill ${pillTone}">${paidHint}</span>${storeHint ? `<small class="ms-radar-store-sub">${esc(storeHint)}</small>` : ''}`;
        return;
      }
      if (layout === 'action') {
        slot.innerHTML = cid
          ? `<button type="button" class="crm2-btn crm2-btn-sm crm2-btn-ghost" data-crm2-radar-profile="${esc(cid)}">客户档案</button>`
          : '<span class="fid-master-quiet">—</span>';
        slot.querySelector('[data-crm2-radar-profile]')?.addEventListener('click', () => {
          if (cid) openProfile(cid);
        });
        return;
      }

      slot.innerHTML = `
        <span class="crm2-radar-owner-lbl"><span class="crm2-owner-pill ${pillTone}">${paidHint}${storeHint ? ` · ${esc(storeHint)}` : ''}</span></span>
        <div class="crm2-radar-owner-ctl">
          ${cid ? `<button type="button" class="crm2-btn crm2-btn-sm crm2-btn-ghost" data-crm2-radar-profile="${esc(cid)}">客户档案</button>` : ''}
        </div>
      `;
      slot.querySelector('[data-crm2-radar-profile]')?.addEventListener('click', () => {
        if (cid) openProfile(cid);
      });
    });
  }

  // ---- Main Entry #6: Master "/master/overview" Sales & Funnel Analytics Dashboard ----
  function fmtMoney(n) {
    const num = Number(n || 0);
    return '$' + num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  async function loadMasterAnalytics(range = state.analyticsRange, showLoading = true) {
    if (!state.ready || !isSupervisorOrAdmin()) return;
    state.analyticsRange = ['today', '7d', '30d', 'all'].includes(range) ? range : 'today';
    if (showLoading && !state.analytics) state.analyticsLoading = true;
    state.analyticsError = '';
    renderMasterDashboard();
    try {
      const tzOffset = new Date().getTimezoneOffset();
      const res = await api(`/api/crm/master/analytics?range=${encodeURIComponent(state.analyticsRange)}&tzOffset=${encodeURIComponent(tzOffset)}`);
      state.analytics = res;
      state.analyticsLoading = false;
      renderMasterDashboard();
    } catch (err) {
      state.analyticsLoading = false;
      state.analyticsError = err.message || '加载失败';
      renderMasterDashboard();
    }
  }

  function renderMasterDashboard() {
    const host = document.querySelector('#master:not([hidden]) [data-crm2-master-dashboard]');
    if (!host) return;
    const rangeDefs = [['today', '今日'], ['7d', '近 7 日'], ['30d', '近 30 日'], ['all', '全部']];
    const rangeBar = `<div class="crm2-ms-bar">
      <div class="crm2-seg" role="group" aria-label="统计时间范围">
        ${rangeDefs.map(([k, lbl]) => `<button type="button" class="${state.analyticsRange === k ? 'active' : ''}" data-crm2-dash-range="${k}">${lbl}</button>`).join('')}
      </div>
      <div class="crm2-ms-bar-meta">
        ${state.notifPendingCount > 0 ? `<button type="button" class="crm2-ms-sug-pill" data-crm2-dash-bell>待审批升级建议 <b>${state.notifPendingCount}</b></button>` : ''}
        ${state.analytics?.generatedAt ? `<span class="crm2-muted">更新于 ${esc(fmtShortTime(state.analytics.generatedAt))} · 归因优先取主管指定归属</span>` : ''}
      </div>
    </div>`;

    if (state.analyticsLoading && !state.analytics) {
      host.innerHTML = `${rangeBar}<div class="crm2-ms-empty">正在汇总销售业绩与等级漏斗数据…</div>`;
      bindMasterDashboard(host);
      return;
    }
    if (state.analyticsError && !state.analytics) {
      host.innerHTML = `${rangeBar}<div class="crm2-ms-empty is-err">数据加载失败：${esc(state.analyticsError)} <button type="button" class="crm2-btn crm2-btn-sm" data-crm2-dash-retry>重试</button></div>`;
      bindMasterDashboard(host);
      return;
    }
    const d = state.analytics;
    if (!d) {
      host.innerHTML = `${rangeBar}<div class="crm2-ms-empty">正在准备仪表盘…</div>`;
      bindMasterDashboard(host);
      return;
    }

    const s = d.summary || {};
    const f = d.funnel || { counts: { D: 0, C: 0, B: 0, A: 0, S: 0 }, totalCustomers: 0, transitions: {}, todayTransitions: {}, recentUpgrades: [] };
    const funnelOrder = ['D', 'C', 'B', 'A', 'S'];
    const maxFunnel = Math.max(1, ...funnelOrder.map((t) => Number(f.counts?.[t] || 0)));
    const trans = state.analyticsRange === 'today' ? (f.todayTransitions || {}) : (f.transitions || {});
    const transItems = [
      ['D→C', trans['D->C'] || 0],
      ['C→B', trans['C->B'] || 0],
      ['B→A', trans['B->A'] || 0],
      ['A→S', trans['A->S'] || 0],
      ...(trans.other ? [['跨级', trans.other]] : []),
    ];

    const byAgent = d.byAgent || [];
    const leaderboard = d.leaderboard || [];
    const topGmv = Math.max(1, ...leaderboard.map((a) => Number(a.netGmv || 0)));
    const byTier = d.byTier || [];
    const allContribs = d.contributions || [];
    const filteredContribs = allContribs.filter((r) => {
      if (state.analyticsContribTier !== 'all' && r.tierAtOrder !== state.analyticsContribTier) return false;
      if (state.analyticsContribOwner !== 'all' && r.ownerUsername !== state.analyticsContribOwner) return false;
      return true;
    });
    const rangeLabel = (rangeDefs.find(([k]) => k === state.analyticsRange) || ['', '今日'])[1];
    const ownerModeZh = { store_order: '站点下单', manual_order: '补录成交', store_default: '站点下单', unassigned: '未归类' };

    host.innerHTML = `
      ${rangeBar}
      <section class="crm2-ms-sec" aria-label="客服销售业绩">
        <div class="crm2-ms-sec-head">
          <div><h2>客服销售业绩</h2><p>${esc(rangeLabel)}大盘总数据与分客服细化销售业绩（按净成交额统计）</p></div>
        </div>
        <div class="crm2-ms-kpis">
          <div class="crm2-ms-kpi is-primary">
            <span>净成交总额 (USD)</span>
            <strong>${esc(fmtMoney(s.netGmv))}</strong>
            <small>毛额 ${esc(fmtMoney(s.grossGmv))}${s.refundedAmount > 0 ? ` · 退款 -${esc(fmtMoney(s.refundedAmount))}` : ''}</small>
          </div>
          <div class="crm2-ms-kpi">
            <span>成交订单数</span>
            <strong>${Number(s.paidOrders || 0)}</strong>
            <small>成交客户 ${Number(s.payingCustomers || 0)} 位</small>
          </div>
          <div class="crm2-ms-kpi">
            <span>平均客单价 (AOV)</span>
            <strong>${esc(fmtMoney(s.aov))}</strong>
            <small>净成交额 / 成交单数</small>
          </div>
          <div class="crm2-ms-kpi is-warn">
            <span>活跃未付弃单</span>
            <strong>${Number(s.activeAbandonedCount || 0)}</strong>
            <small>待挽回金额 ${esc(fmtMoney(s.activeAbandonedAmount))}</small>
          </div>
          <div class="crm2-ms-kpi is-ok">
            <span>订单转化率</span>
            <strong>${Number(s.conversionRate || 0).toFixed(1)}%</strong>
            <small>已挽回弃单 ${Number(s.recoveredAbandonedCount || 0)} 笔</small>
          </div>
        </div>
        <div class="crm2-ms-table-wrap">
          <table class="crm2-ms-table">
            <thead>
              <tr>
                <th>客服</th>
                <th class="num">净成交额</th>
                <th class="num">业绩占比</th>
                <th class="num">成交单数</th>
                <th class="num">成交客户</th>
                <th class="num">客单价</th>
                <th class="num">活跃弃单</th>
                <th class="num">转化率</th>
                <th class="num">${esc(rangeLabel)}升级客户</th>
              </tr>
            </thead>
            <tbody>
              ${byAgent.length ? byAgent.map((a) => `<tr>
                <td><strong>${esc(a.name)}</strong>${a.username !== 'unassigned' ? ` <small class="crm2-muted">${esc(a.username)}</small>` : ''}</td>
                <td class="num"><strong>${esc(fmtMoney(a.netGmv))}</strong></td>
                <td class="num">${a.sharePct.toFixed(1)}%</td>
                <td class="num">${a.paidOrders}</td>
                <td class="num">${a.payingCustomers}</td>
                <td class="num">${esc(fmtMoney(a.aov))}</td>
                <td class="num">${a.activeAbandonedCount}${a.activeAbandonedAmount > 0 ? ` <small class="crm2-muted">(${esc(fmtMoney(a.activeAbandonedAmount))})</small>` : ''}</td>
                <td class="num">${a.conversionRate.toFixed(1)}%</td>
                <td class="num">${a.upgradedCustomers > 0 ? `<span class="crm2-up-badge">+${a.upgradedCustomers}</span>` : '0'}</td>
              </tr>`).join('') : '<tr><td colspan="9" class="crm2-empty">暂无客服销售数据</td></tr>'}
            </tbody>
          </table>
        </div>
      </section>

      <div class="crm2-ms-grid-2">
        <section class="crm2-ms-sec" aria-label="客户等级漏斗">
          <div class="crm2-ms-sec-head">
            <div><h2>等级漏斗</h2><p>全团 ${Number(f.totalCustomers || 0)} 位客户当前分布（强制标记，默认 D 级）</p></div>
          </div>
          <div class="crm2-ms-upgrade-hero">
            <div class="crm2-ms-upgrade-main">
              <span>今日升级客户</span>
              <strong>${Number(f.todayUpgradedCustomers || 0)}<small>位</small></strong>
              <em>今日共 ${Number(f.todayUpgradeEvents || 0)} 次升级${state.analyticsRange !== 'today' ? ` · ${esc(rangeLabel)}累计 ${Number(f.rangeUpgradedCustomers || 0)} 位` : ''}</em>
            </div>
            <div class="crm2-ms-trans-chips">
              ${transItems.map(([lbl, cnt]) => `<span class="crm2-trans-chip${cnt > 0 ? ' has-val' : ''}">${esc(lbl)}<b>${cnt}</b></span>`).join('')}
            </div>
          </div>
          <div class="crm2-funnel-list">
            ${funnelOrder.map((t) => {
              const cnt = Number(f.counts?.[t] || 0);
              const totalC = Math.max(1, Number(f.totalCustomers || 0));
              const pct = ((cnt / totalC) * 100).toFixed(1);
              const barW = cnt > 0 ? Math.max(6, Math.round((cnt / maxFunnel) * 100)) : 0;
              return `<button type="button" class="crm2-funnel-row is-${t}" data-crm2-funnel-tier="${t}" title="${esc(RANK_META[t].desc)} · 点击查看全部 ${t} 级客户">
                <div class="crm2-funnel-lbl">${rankBadgeHtml(t, 'sm')}<span><b>${t} 级</b><small>${esc(RANK_META[t].short)}</small></span></div>
                <div class="crm2-funnel-track"><div class="crm2-funnel-bar is-${t}" style="width:${barW}%"></div></div>
                <div class="crm2-funnel-val"><strong>${cnt}</strong><small>${pct}%</small></div>
              </button>`;
            }).join('')}
          </div>
          ${(f.recentUpgrades || []).length ? `<div class="crm2-ms-recent-up">
            <div class="crm2-ms-subhead">最近升级动态</div>
            ${f.recentUpgrades.slice(0, 6).map((ev) => `<button type="button" class="crm2-up-row" data-crm2-dash-open="${esc(ev.customerId)}">
              <span class="crm2-up-who"><strong>${esc(ev.customerName)}</strong></span>
              <span class="crm2-up-step">${esc(ev.fromTier)} → ${esc(ev.toTier)}</span>
              <span class="crm2-up-meta">${esc(ev.source === 'suggestion_approved' ? '审批通过' : '手动')} · ${esc(ev.actor || '')} · ${esc(fmtRelShort(ev.occurredAt))}</span>
            </button>`).join('')}
          </div>` : ''}
        </section>

        <section class="crm2-ms-sec" aria-label="业绩榜单">
          <div class="crm2-ms-sec-head">
            <div><h2>业绩榜单</h2><p>${esc(rangeLabel)}客服净成交额排行</p></div>
          </div>
          <div class="crm2-lb-list">
            ${leaderboard.length ? leaderboard.map((a) => {
              const barW = a.netGmv > 0 ? Math.max(5, Math.round((a.netGmv / topGmv) * 100)) : 0;
              const medalCls = a.rank === 1 ? 'is-gold' : a.rank === 2 ? 'is-silver' : a.rank === 3 ? 'is-bronze' : '';
              return `<div class="crm2-lb-item">
                <span class="crm2-lb-rank ${medalCls}">${a.rank}</span>
                <div class="crm2-lb-body">
                  <div class="crm2-lb-top">
                    <span><strong>${esc(a.name)}</strong> <small class="crm2-muted">${esc(a.username)}</small></span>
                    <strong class="crm2-lb-amt">${esc(fmtMoney(a.netGmv))}</strong>
                  </div>
                  <div class="crm2-lb-track"><div class="crm2-lb-fill ${medalCls}" style="width:${barW}%"></div></div>
                  <div class="crm2-lb-sub"><span>${a.paidOrders} 单 · ${a.payingCustomers} 位客户 · 客单 ${esc(fmtMoney(a.aov))}</span><span>占比 ${a.sharePct.toFixed(1)}%</span></div>
                </div>
              </div>`;
            }).join('') : '<div class="crm2-ms-empty">暂无排行数据</div>'}
          </div>
        </section>
      </div>

      <section class="crm2-ms-sec" aria-label="业绩贡献明细">
        <div class="crm2-ms-sec-head">
          <div><h2>业绩贡献明细</h2><p>按客户下单时等级、订单金额、客户来源与归属客服拆解（点击行打开客户档案）</p></div>
          <div class="crm2-ms-contrib-filters">
            <select class="crm2-select" data-crm2-contrib-owner aria-label="按归属客服筛选">
              <option value="all">全部客服</option>
              ${byAgent.map((a) => `<option value="${esc(a.username)}" ${state.analyticsContribOwner === a.username ? 'selected' : ''}>${esc(a.name)} (${a.paidOrders})</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="crm2-tier-contrib-strip" role="group" aria-label="按客户等级筛选贡献明细">
          <button type="button" class="crm2-tc-pill${state.analyticsContribTier === 'all' ? ' active' : ''}" data-crm2-contrib-tier="all"><span>全部等级</span><strong>${Number(s.paidOrders || 0)} 单 · ${esc(fmtMoney(s.netGmv))}</strong></button>
          ${byTier.map((row) => `<button type="button" class="crm2-tc-pill is-${row.tier}${state.analyticsContribTier === row.tier ? ' active' : ''}" data-crm2-contrib-tier="${row.tier}" data-crm2-tip-host data-crm2-tip="${esc(RANK_META[row.tier]?.label || row.tier + ' 级')}" data-crm2-tip-sub="按 ${row.tier} 级筛选下方业绩明细" data-crm2-tip-tier="${row.tier}">${rankBadgeHtml(row.tier, 'xs')}<span>${row.orderCount} 单</span><strong>${esc(fmtMoney(row.netGmv))}</strong><small>${row.sharePct.toFixed(0)}%</small></button>`).join('')}
        </div>
        <div class="crm2-ms-table-wrap">
          <table class="crm2-ms-table is-clickable">
            <thead>
              <tr>
                <th>订单号 / 站点</th>
                <th>客户</th>
                <th>下单等级</th>
                <th class="num">净成交额</th>
                <th>客户来源</th>
                <th>归属客服</th>
                <th>成交时间</th>
              </tr>
            </thead>
            <tbody>
              ${filteredContribs.length ? filteredContribs.map((r) => `<tr data-crm2-dash-open="${esc(r.customerId)}">
                <td><strong>${esc(r.orderNumber)}</strong><div class="crm2-cell-sub">${esc(r.storeDomain || r.storeId)}</div></td>
                <td><strong>${esc(r.customerName)}</strong>${r.primaryPhone ? `<div class="crm2-cell-sub">${esc(r.primaryPhone)}</div>` : ''}</td>
                <td class="crm2-nowrap">
                  <span class="crm2-contrib-tier">${rankBadgeHtml(r.tierAtOrder, 'xs')}${r.currentTier && r.currentTier !== r.tierAtOrder ? `<small class="crm2-muted" title="当前等级已变为 ${esc(r.currentTier)}">→ ${esc(r.currentTier)}</small>` : ''}</span>
                </td>
                <td class="num"><strong>${esc(fmtMoney(r.netAmount))}</strong>${r.refundedAmount > 0 ? `<div class="crm2-cell-sub">退 -${esc(fmtMoney(r.refundedAmount))}</div>` : ''}</td>
                <td><span class="crm2-source-chip" title="${esc(r.source)}">${esc(r.source)}</span></td>
                <td><strong>${esc(r.ownerName)}</strong> <span class="crm2-mode-tag is-${esc(r.ownerMode)}">${esc(ownerModeZh[r.ownerMode] || '')}</span></td>
                <td class="crm2-nowrap">${esc(fmtShortTime(r.paidAt || r.placedAt))}</td>
              </tr>`).join('') : `<tr><td colspan="7" class="crm2-empty">${esc(rangeLabel)}暂无符合条件的成交订单明细</td></tr>`}
            </tbody>
          </table>
        </div>
      </section>
    `;
    bindMasterDashboard(host);
  }

  function bindMasterDashboard(host) {
    host.querySelectorAll('[data-crm2-dash-range]').forEach((b) => {
      b.addEventListener('click', () => loadMasterAnalytics(b.dataset.crm2DashRange, true));
    });
    host.querySelector('[data-crm2-dash-retry]')?.addEventListener('click', () => loadMasterAnalytics(state.analyticsRange, true));
    host.querySelector('[data-crm2-dash-bell]')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const bell = document.querySelector('#master [data-crm2-bell-btn]') || ev.currentTarget;
      toggleBellPopover(bell);
    });
    host.querySelectorAll('[data-crm2-funnel-tier]').forEach((b) => {
      b.addEventListener('click', () => {
        state.tier = b.dataset.crm2FunnelTier;
        state.page = 1;
        const dirBtn = document.querySelector('#master [data-master="tab"][data-id="directory"]');
        if (dirBtn) dirBtn.click();
        setTimeout(() => applyLocalFiltersAndSort(true), 80);
      });
    });
    host.querySelectorAll('[data-crm2-contrib-tier]').forEach((b) => {
      b.addEventListener('click', () => {
        state.analyticsContribTier = b.dataset.crm2ContribTier;
        renderMasterDashboard();
      });
    });
    host.querySelector('[data-crm2-contrib-owner]')?.addEventListener('change', (ev) => {
      state.analyticsContribOwner = ev.target.value || 'all';
      renderMasterDashboard();
    });
    host.querySelectorAll('[data-crm2-dash-open]').forEach((el) => {
      el.addEventListener('click', () => openProfile(el.dataset.crm2DashOpen));
    });
  }

  function mountMasterDashboard() {
    if (!state.ready || !isSupervisorOrAdmin()) return;
    const host = document.querySelector('#master:not([hidden]) [data-crm2-master-dashboard]');
    if (!host) return;
    if (!host.dataset.crm2DashMounted) {
      host.dataset.crm2DashMounted = '1';
      if (state.analytics) renderMasterDashboard();
      loadMasterAnalytics(state.analyticsRange, !state.analytics);
    }
  }

  // ---- Main Entry #7: Master "/master/admin" PII Masking & Temporary Unlock Console ----
  function computeTodayRemainingMinutes() {
    const now = new Date();
    const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
    return Math.max(15, Math.min(24 * 60, Math.ceil((end.getTime() - now.getTime()) / 60000)));
  }

  async function loadMasterPii(showLoading = true) {
    if (!state.ready || !isSupervisorOrAdmin()) return;
    if (showLoading && !state.masterPii) state.masterPiiLoading = true;
    state.masterPiiError = '';
    renderMasterPii();
    try {
      const res = await api('/api/crm/pii/policy');
      state.masterPii = res;
      state.masterPiiLoading = false;
      renderMasterPii();
    } catch (err) {
      state.masterPiiLoading = false;
      state.masterPiiError = err?.message || '读取隐私脱敏策略失败';
      renderMasterPii();
    }
  }

  function renderMasterPii() {
    const host = document.querySelector('#master:not([hidden]) [data-crm2-master-pii]');
    if (!host) return;
    if (!isSupervisorOrAdmin()) {
      host.innerHTML = '';
      return;
    }
    if (state.masterPiiLoading && !state.masterPii) {
      host.innerHTML = '<section class="crm2-pii-card"><p class="fid-master-note">正在读取隐私脱敏策略…</p></section>';
      return;
    }
    if (state.masterPiiError && !state.masterPii) {
      host.innerHTML = `<section class="crm2-pii-card"><p class="fid-master-note">加载失败：${esc(state.masterPiiError)}</p><button type="button" class="crm2-btn crm2-btn-sm" data-crm2-pii-reload>重试</button></section>`;
      host.querySelector('[data-crm2-pii-reload]')?.addEventListener('click', () => loadMasterPii(true));
      return;
    }
    const d = state.masterPii || {};
    const pol = d.policy || { piiMaskingEnabled: true, bodyRegexMaskingEnabled: true, crossAgentIsolationEnabled: true };
    const agents = Array.isArray(d.agents) ? d.agents : [];
    const history = Array.isArray(d.history) ? d.history : [];

    const stateBadge = (a) => {
      if (a.state === 'global_off') return '<span class="crm2-pii-badge is-off">全局关闭</span>';
      if (a.state === 'exempt') return '<span class="crm2-pii-badge is-exempt">永久豁免</span>';
      if (a.state === 'temp_unlock') {
        const rem = a.activeGrant?.expiresAt ? Math.max(1, Math.ceil((Date.parse(a.activeGrant.expiresAt) - Date.now()) / 60000)) : 0;
        return `<span class="crm2-pii-badge is-temp" title="到期：${esc(fmtTime(a.activeGrant?.expiresAt))}">临时明文 · 剩 ${rem} 分</span>`;
      }
      return '<span class="crm2-pii-badge is-masked">脱敏保护中</span>';
    };

    const agentRows = agents.length
      ? agents.map((a) => {
          const uname = esc(a.username);
          const isExempt = a.state === 'exempt';
          const isTemp = a.state === 'temp_unlock';
          const grantReason = a.activeGrant?.reason ? `<small class="crm2-cell-sub">原因：${esc(a.activeGrant.reason)}</small>` : '';
          return `<tr data-crm2-pii-row="${uname}">
            <td class="fid-master-who"><strong>${esc(a.name)}</strong><small>${uname}</small></td>
            <td>${stateBadge(a)}${grantReason}</td>
            <td>
              <div class="crm2-pii-grant-ctl">
                <select class="crm2-select" data-crm2-pii-dur="${uname}" aria-label="临时授权时长">
                  <option value="15">15 分钟</option>
                  <option value="30" selected>30 分钟</option>
                  <option value="60">1 小时</option>
                  <option value="120">2 小时</option>
                  <option value="today">当日有效</option>
                </select>
                <input type="text" class="crm2-input" data-crm2-pii-reason="${uname}" maxlength="120" placeholder="授权原因（选填）">
                <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary" data-crm2-pii-temp="${uname}">${isTemp ? '续期临时授权' : '临时开放明文'}</button>
                ${(isTemp || isExempt) ? `<button type="button" class="crm2-btn crm2-btn-sm crm2-btn-danger" data-crm2-pii-revoke="${uname}">立即撤销</button>` : ''}
                <button type="button" class="crm2-btn crm2-btn-sm" data-crm2-pii-exempt="${uname}" data-exempt-cur="${isExempt ? '1' : '0'}">${isExempt ? '取消永久豁免' : '设为永久豁免'}</button>
              </div>
            </td>
          </tr>`;
        }).join('')
      : '<tr><td colspan="3" class="fid-master-quiet">暂无在职客服账号</td></tr>';

    const auditRows = history.slice(0, 12).map((h) => {
      const modeTxt = h.mode === 'exempt' ? '永久豁免' : '临时明文授权';
      const statusTxt = h.revokedAt
        ? `已撤销（${fmtShortTime(h.revokedAt)} by ${h.revokedBy || '主管'}）`
        : (h.active ? (h.expiresAt ? `生效中 · 至 ${fmtShortTime(h.expiresAt)}` : '生效中') : '已自动到期');
      return `<div class="crm2-pii-audit-row">
        <span><strong>${esc(h.username)}</strong> · ${modeTxt}${h.reason ? `（${esc(h.reason)}）` : ''}</span>
        <span class="crm2-muted">${esc(h.grantedByName || h.grantedBy)} 于 ${esc(fmtShortTime(h.createdAt))} · ${esc(statusTxt)}</span>
      </div>`;
    }).join('');

    host.innerHTML = `<section class="crm2-pii-card" data-crm2-pii-console>
      <div class="crm2-pii-head">
        <div>
          <h2>客户隐私脱敏与跨站隔离控制</h2>
          <p>服务端全链路隐藏客户手机号、邮箱与 @c.us 标识（含 F12 Network 防泄露），不影响客服正常收发 WhatsApp / 邮件与查看地址邮编；主管/管理员始终保留完整明文与全团共跟视角。</p>
        </div>
        <button type="button" class="crm2-btn crm2-btn-sm" data-crm2-pii-reload>刷新状态</button>
      </div>
      <div class="crm2-pii-switches">
        <label class="crm2-pii-switch">
          <input type="checkbox" data-crm2-pii-toggle="piiMaskingEnabled" ${pol.piiMaskingEnabled ? 'checked' : ''}>
          <span><strong>客服隐私脱敏总开关</strong><small>隐藏手机号/邮箱、切换匿名 WA 句柄、禁止 CSV 导出与手机号/邮箱反查</small></span>
        </label>
        <label class="crm2-pii-switch">
          <input type="checkbox" data-crm2-pii-toggle="bodyRegexMaskingEnabled" ${pol.bodyRegexMaskingEnabled ? 'checked' : ''}>
          <span><strong>正文正则打码</strong><small>自动打码聊天与邮件正文中的手机号和邮箱（保留运单号、订单号与金额）</small></span>
        </label>
        <label class="crm2-pii-switch">
          <input type="checkbox" data-crm2-pii-toggle="crossAgentIsolationEnabled" ${pol.crossAgentIsolationEnabled ? 'checked' : ''}>
          <span><strong>客服跨站与共跟隔离</strong><small>客服端隐藏共跟/跨站标识及同事站点订单、备注与足迹（仅看自己负责站点）</small></span>
        </label>
      </div>
      <div class="fid-table-scroll" tabindex="0" aria-label="客服明文临时授权表">
        <table class="fid-table fid-master-table">
          <thead><tr><th scope="col">客服账号</th><th scope="col">当前脱敏状态</th><th scope="col">临时明文开放与豁免操作</th></tr></thead>
          <tbody>${agentRows}</tbody>
        </table>
      </div>
      ${history.length ? `<details class="crm2-pii-audit"><summary>最近明文授权与撤销审计记录 (${history.length})</summary><div class="crm2-pii-audit-list">${auditRows}</div></details>` : ''}
    </section>`;

    host.querySelector('[data-crm2-pii-reload]')?.addEventListener('click', () => loadMasterPii(true));
    host.querySelectorAll('[data-crm2-pii-toggle]').forEach((chk) => {
      chk.addEventListener('change', async () => {
        const key = chk.dataset.crm2PiiToggle;
        const val = chk.checked;
        chk.disabled = true;
        try {
          await api('/api/crm/pii/policy', { method: 'PUT', body: { [key]: val } });
          showMsg('全局隐私脱敏策略已更新并即时生效');
          await loadMasterPii(false);
        } catch (err) {
          chk.checked = !val;
          showMsg(err?.message || '策略更新失败');
        } finally {
          chk.disabled = false;
        }
      });
    });
    host.querySelectorAll('[data-crm2-pii-temp]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const username = btn.dataset.crm2PiiTemp;
        const durRaw = host.querySelector(`[data-crm2-pii-dur="${CSS.escape(username)}"]`)?.value || '30';
        const durationMinutes = durRaw === 'today' ? computeTodayRemainingMinutes() : Number(durRaw || 30);
        const reason = host.querySelector(`[data-crm2-pii-reason="${CSS.escape(username)}"]`)?.value?.trim() || '';
        btn.disabled = true;
        try {
          await api('/api/crm/pii/grants', {
            method: 'POST',
            body: { username, mode: 'temp_unlock', durationMinutes, reason },
          });
          showMsg(`已为 ${username} 临时开放明文权限（${durRaw === 'today' ? '当日有效' : `${durationMinutes} 分钟`}）`);
          await loadMasterPii(false);
        } catch (err) {
          showMsg(err?.message || '临时授权失败');
        } finally {
          btn.disabled = false;
        }
      });
    });
    host.querySelectorAll('[data-crm2-pii-revoke]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const username = btn.dataset.crm2PiiRevoke;
        btn.disabled = true;
        try {
          await api('/api/crm/pii/grants/revoke', { method: 'POST', body: { username } });
          showMsg(`已立即撤销 ${username} 的明文授权并恢复脱敏`);
          await loadMasterPii(false);
        } catch (err) {
          showMsg(err?.message || '撤销失败');
        } finally {
          btn.disabled = false;
        }
      });
    });
    host.querySelectorAll('[data-crm2-pii-exempt]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const username = btn.dataset.crm2PiiExempt;
        const cur = btn.dataset.exemptCur === '1';
        btn.disabled = true;
        try {
          if (cur) {
            await api('/api/crm/pii/grants/revoke', { method: 'POST', body: { username, mode: 'exempt' } });
            showMsg(`已取消 ${username} 的永久豁免，恢复脱敏保护`);
          } else {
            const reason = host.querySelector(`[data-crm2-pii-reason="${CSS.escape(username)}"]`)?.value?.trim() || '主管设置永久豁免';
            await api('/api/crm/pii/grants', { method: 'POST', body: { username, mode: 'exempt', reason } });
            showMsg(`已将 ${username} 设为永久豁免`);
          }
          await loadMasterPii(false);
        } catch (err) {
          showMsg(err?.message || '操作失败');
        } finally {
          btn.disabled = false;
        }
      });
    });
  }

  function mountMasterPii() {
    if (!state.ready || !isSupervisorOrAdmin()) return;
    const host = document.querySelector('#master:not([hidden]) [data-crm2-master-pii]');
    if (!host) return;
    if (!host.dataset.crm2PiiMounted) {
      host.dataset.crm2PiiMounted = '1';
      if (state.masterPii) renderMasterPii();
      loadMasterPii(!state.masterPii);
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

  // ============================================================================
  // Phase 3 (SCRM-007): Embedded 1-on-1 Email Workbench (Profile Tab + /emails)
  // ============================================================================
  function emailSanitizeLocal(raw) {
    let s = String(raw || '').trim().toLowerCase();
    if (!s) return '';
    if (s.includes('@')) s = s.split('@')[0];
    s = s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/['"`’]/g, '');
    s = s.replace(/[^a-z0-9._-]+/g, '.').replace(/\.{2,}/g, '.').replace(/^[._-]+|[._-]+$/g, '');
    return s.slice(0, 40).replace(/[._-]+$/g, '');
  }

  function emailAgentRepNames() {
    try {
      const info = window.WA_AI_REP_INFO?.();
      if (info && Array.isArray(info.names) && info.names.length) return info.names;
    } catch {}
    const el = document.getElementById('ai-rep-name-value');
    const txt = el && !el.classList.contains('is-empty') ? String(el.textContent || '').trim() : '';
    return txt && txt !== '点击设置' ? [txt] : [];
  }

  function emailFormatBytes(n) {
    const num = Number(n) || 0;
    if (num < 1024) return `${num} B`;
    if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
    return `${(num / (1024 * 1024)).toFixed(2)} MB`;
  }

  function syncEmailSidebarBadges() {
    const cnt = Number(state.emailCounts?.awaiting || 0);
    document.querySelectorAll('[data-crm2-email-badge]').forEach((el) => {
      el.textContent = cnt > 99 ? '99+' : (cnt ? String(cnt) : '');
      el.hidden = cnt <= 0;
    });
  }

  async function loadEmailThreads({ silent = false } = {}) {
    if (!state.ready) return;
    if (!silent) {
      state.emailThreadsLoading = true;
      renderMainEmailInbox();
    }
    try {
      const qs = new URLSearchParams();
      if (state.emailFilter && state.emailFilter !== 'all') qs.set('filter', state.emailFilter);
      if (state.emailStoreFilter && state.emailStoreFilter !== 'all') qs.set('storeId', state.emailStoreFilter);
      if (state.emailQuery.trim()) qs.set('q', state.emailQuery.trim());
      qs.set('limit', '80');
      const res = await api(`/api/crm/emails/threads?${qs.toString()}`);
      if (res?.ok) {
        state.emailThreads = res.items || [];
        state.emailCounts = res.counts || state.emailCounts;
        state.emailAvailableChannels = res.availableChannels || state.emailAvailableChannels;
        state.emailGlobalPolicy = res.globalPolicy || state.emailGlobalPolicy;
        syncEmailSidebarBadges();
      }
    } catch (err) {
      if (!silent) showMsg(err?.message || '读取邮件列表失败');
    } finally {
      state.emailThreadsLoading = false;
      renderMainEmailInbox();
    }
  }

  async function loadEmailThreadDetail(threadId, { markRead = true, silent = false } = {}) {
    if (!threadId) {
      state.emailSelectedThreadId = '';
      state.emailThreadDetail = null;
      state.emailAiResult = null;
      state.emailAiUndoDraft = '';
      state.emailAiUndoSubject = '';
      renderMainEmailInbox();
      return;
    }
    const switched = state.emailSelectedThreadId !== threadId;
    state.emailSelectedThreadId = threadId;
    if (switched) {
      state.emailAiResult = null;
      state.emailAiUndoDraft = '';
      state.emailAiUndoSubject = '';
    }
    if (!silent) {
      state.emailThreadLoading = true;
      renderMainEmailInbox();
    }
    try {
      const res = await api(`/api/crm/emails/threads/${encodeURIComponent(threadId)}?markRead=${markRead ? '1' : '0'}`);
      if (res?.ok && state.emailSelectedThreadId === threadId) {
        state.emailThreadDetail = res;
        if (switched) {
          state.emailAiLang = emailInferTargetLang(res.customerSummary, res.thread, res.messages);
        }
        if (markRead) {
          const hit = state.emailThreads.find((t) => t.id === threadId);
          if (hit && hit.unreadCount > 0) {
            hit.unreadCount = 0;
            loadEmailThreads({ silent: true });
          }
        }
      }
    } catch (err) {
      if (!silent) showMsg(err?.message || '读取邮件会话失败');
    } finally {
      state.emailThreadLoading = false;
      renderMainEmailInbox();
    }
  }

  async function loadServiceEmails({ silent = false } = {}) {
    if (!state.ready) return;
    if (!silent) {
      state.emailServiceLoading = true;
      renderMainEmailInbox();
    }
    try {
      const qs = new URLSearchParams();
      if (state.emailServiceFilter && state.emailServiceFilter !== 'all') qs.set('serviceKey', state.emailServiceFilter);
      if (state.emailServiceStoreFilter && state.emailServiceStoreFilter !== 'all') qs.set('storeId', state.emailServiceStoreFilter);
      if (state.emailServiceUnreadOnly) qs.set('unreadOnly', '1');
      if (state.emailServiceQuery.trim()) qs.set('q', state.emailServiceQuery.trim());
      qs.set('limit', '100');
      const res = await api(`/api/crm/emails/service?${qs.toString()}`);
      if (res?.ok) {
        state.emailServiceItems = res.items || [];
        state.emailServiceCounts = res.counts || state.emailServiceCounts;
        state.emailServiceRules = res.rules || state.emailServiceRules;
        if (Array.isArray(res.availableChannels) && res.availableChannels.length) {
          state.emailAvailableChannels = res.availableChannels;
        }
        if (res.globalPolicy) {
          state.emailServiceGlobalPolicy = res.globalPolicy;
        }
        if (!state.emailServiceStoreFilter || state.emailServiceStoreFilter === 'all') {
          state.emailCounts = {
            ...state.emailCounts,
            serviceTotal: Number(res.counts?.all ?? state.emailCounts.serviceTotal ?? 0),
            serviceUnread: Number(res.counts?.unread ?? state.emailCounts.serviceUnread ?? 0),
          };
        }
      }
    } catch (err) {
      if (!silent) showMsg(err?.message || '读取工具服务箱失败');
    } finally {
      state.emailServiceLoading = false;
      renderMainEmailInbox();
    }
  }

  async function loadServiceEmailDetail(id, { markRead = true, silent = false } = {}) {
    if (!id) {
      state.emailServiceSelectedId = '';
      state.emailServiceDetail = null;
      state.emailServiceReplies = [];
      state.emailServicePendingFiles = [];
      renderMainEmailInbox();
      return;
    }
    const switched = state.emailServiceSelectedId !== id;
    state.emailServiceSelectedId = id;
    if (switched) {
      state.emailServicePendingFiles = [];
      state.emailServiceIdentityOpen = false;
    }
    if (!silent) {
      state.emailServiceDetailLoading = true;
      renderMainEmailInbox();
    }
    try {
      const res = await api(`/api/crm/emails/service/${encodeURIComponent(id)}?markRead=${markRead ? '1' : '0'}`);
      if (res?.ok && state.emailServiceSelectedId === id) {
        state.emailServiceDetail = res.item || null;
        state.emailServiceReplies = Array.isArray(res.replies) ? res.replies : [];
        if (Array.isArray(res.availableChannels) && res.availableChannels.length) {
          state.emailAvailableChannels = res.availableChannels;
        }
        if (res.globalPolicy) {
          state.emailServiceGlobalPolicy = res.globalPolicy;
        }
        if (markRead) {
          const hit = state.emailServiceItems.find((x) => x.id === id);
          if (hit && hit.unread) {
            hit.unread = false;
            loadServiceEmails({ silent: true });
          }
        }
      }
    } catch (err) {
      if (!silent) showMsg(err?.message || '读取工具邮件正文失败');
    } finally {
      state.emailServiceDetailLoading = false;
      renderMainEmailInbox();
    }
  }

  async function toggleServiceEmailRead(id, unread) {
    if (!id) return;
    try {
      const res = await api(`/api/crm/emails/service/${encodeURIComponent(id)}/read`, {
        method: 'POST',
        body: { unread: Boolean(unread) },
      });
      if (res?.ok) {
        if (state.emailServiceDetail?.id === id) state.emailServiceDetail.unread = Boolean(res.unread);
        const hit = state.emailServiceItems.find((x) => x.id === id);
        if (hit) hit.unread = Boolean(res.unread);
        showMsg(res.unread ? '已标为未读' : '已标为已读');
        loadServiceEmails({ silent: true });
      }
    } catch (err) {
      showMsg(err?.message || '更新已读状态失败');
    }
  }

  async function deleteServiceEmailItem(id) {
    if (!id) return;
    if (!confirm('确认永久删除这封工具服务邮件？删除后不可恢复。')) return;
    try {
      const res = await api(`/api/crm/emails/service/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (res?.ok) {
        if (state.emailServiceSelectedId === id) {
          state.emailServiceSelectedId = '';
          state.emailServiceDetail = null;
          state.emailServiceReplies = [];
          state.emailServicePendingFiles = [];
        }
        state.emailServiceHtmlOpenIds.delete(id);
        showMsg('已删除工具邮件');
        loadServiceEmails({ silent: true });
      }
    } catch (err) {
      showMsg(err?.message || '删除工具邮件失败');
    }
  }

  function canViewBusinessMailbox() {
    if (state.user?.role === 'tech') return false;
    return Boolean(
      state.emailCounts?.canAccessBusinessMailbox
      || isSupervisorOrAdmin()
      || (Array.isArray(state.boundStoreIds) && state.boundStoreIds.includes('s0010'))
    );
  }

  async function loadBusinessEmails({ silent = false } = {}) {
    if (!state.ready || !canViewBusinessMailbox()) return;
    if (!silent) {
      state.emailBusinessLoading = true;
      renderMainEmailInbox();
    }
    try {
      const qs = new URLSearchParams();
      if (state.emailBusinessDomainFilter && state.emailBusinessDomainFilter !== 'all') qs.set('senderDomain', state.emailBusinessDomainFilter);
      if (state.emailBusinessUnreadOnly) qs.set('unreadOnly', '1');
      if (state.emailBusinessQuery.trim()) qs.set('q', state.emailBusinessQuery.trim());
      qs.set('limit', '100');
      const res = await api(`/api/crm/emails/business?${qs.toString()}`);
      if (res?.ok) {
        state.emailBusinessItems = res.items || [];
        state.emailBusinessCounts = res.counts || state.emailBusinessCounts;
        state.emailCounts = {
          ...state.emailCounts,
          canAccessBusinessMailbox: true,
          businessTotal: Number(res.counts?.all ?? state.emailCounts.businessTotal ?? 0),
          businessUnread: Number(res.counts?.unread ?? state.emailCounts.businessUnread ?? 0),
        };
      }
    } catch (err) {
      if (!silent) showMsg(err?.message || '读取商务抄送箱失败');
    } finally {
      state.emailBusinessLoading = false;
      renderMainEmailInbox();
    }
  }

  async function loadBusinessEmailDetail(id, { markRead = true, silent = false } = {}) {
    if (!id) {
      state.emailBusinessSelectedId = '';
      state.emailBusinessDetail = null;
      state.emailBusinessMessages = [];
      renderMainEmailInbox();
      return;
    }
    state.emailBusinessSelectedId = id;
    if (!silent) {
      state.emailBusinessDetailLoading = true;
      renderMainEmailInbox();
    }
    try {
      const res = await api(`/api/crm/emails/business/${encodeURIComponent(id)}?markRead=${markRead ? '1' : '0'}`);
      if (res?.ok && state.emailBusinessSelectedId === id) {
        state.emailBusinessDetail = res.item || null;
        state.emailBusinessMessages = Array.isArray(res.messages) ? res.messages : (res.item ? [res.item] : []);
        if (markRead) {
          const hit = state.emailBusinessItems.find((x) => x.id === id);
          if (hit && hit.unread) {
            hit.unread = false;
            loadBusinessEmails({ silent: true });
          }
        }
      }
    } catch (err) {
      if (!silent) showMsg(err?.message || '读取商务抄送详情失败');
    } finally {
      state.emailBusinessDetailLoading = false;
      renderMainEmailInbox();
    }
  }

  async function toggleBusinessEmailRead(id, unread) {
    if (!id) return;
    try {
      const res = await api(`/api/crm/emails/business/${encodeURIComponent(id)}/read`, {
        method: 'POST',
        body: { unread: Boolean(unread) },
      });
      if (res?.ok) {
        if (state.emailBusinessDetail?.id === id) state.emailBusinessDetail.unread = Boolean(res.unread);
        const hit = state.emailBusinessItems.find((x) => x.id === id);
        if (hit) hit.unread = Boolean(res.unread);
        showMsg(res.unread ? '已标为未读' : '已标为已读');
        loadBusinessEmails({ silent: true });
      }
    } catch (err) {
      showMsg(err?.message || '更新已读状态失败');
    }
  }

  async function deleteBusinessEmailItem(id) {
    if (!id) return;
    if (!confirm('确认永久删除该组商务抄送对话归档？删除后不可恢复。')) return;
    try {
      const res = await api(`/api/crm/emails/business/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (res?.ok) {
        if (state.emailBusinessSelectedId === id) {
          state.emailBusinessSelectedId = '';
          state.emailBusinessDetail = null;
          state.emailBusinessMessages = [];
        }
        state.emailBusinessHtmlOpenIds.delete(id);
        showMsg('已删除商务抄送对话');
        loadBusinessEmails({ silent: true });
      }
    } catch (err) {
      showMsg(err?.message || '删除商务抄送邮件失败');
    }
  }

  function extractServiceOtpCode(subject = '', text = '') {
    const combined = `${subject || ''}\n${text || ''}`;
    if (!/(?:verify|verification|code|otp|passcode|login|sign[\s-]?in|confirm|验证码)/i.test(combined)) return '';
    const labeled = combined.match(/(?:code(?:\s+below)?(?:\s+to\s+[^\n:]{1,40})?|otp|passcode|验证码)\s*[:：\-]?\s*\r?\n?\s*([0-9]{4,8})\b/i);
    if (labeled && labeled[1]) return labeled[1];
    const standalone = String(text || '').match(/(?:^|\r?\n)\s*([0-9]{5,8})\s*(?:\r?\n|$)/);
    return standalone && standalone[1] ? standalone[1] : '';
  }

  function serviceBadgeClass(serviceKey) {
    const k = String(serviceKey || '').toLowerCase();
    if (k === 'outscraper') return 'is-svc-outscraper';
    if (k === 'apollo') return 'is-svc-apollo';
    if (k === 'millionverifier') return 'is-svc-millionverifier';
    return 'is-svc-custom';
  }

  function openEmailServiceRulesModal() {
    document.getElementById('crm2-em-svc-rules-modal')?.remove();
    const wrap = document.createElement('div');
    wrap.id = 'crm2-em-svc-rules-modal';
    wrap.className = 'crm2-modal-backdrop';
    wrap.innerHTML = `
      <div class="crm2-modal crm2-em-svc-modal" role="dialog" aria-modal="true" aria-label="工具服务邮件分流域名管理">
        <div class="crm2-modal-head">
          <div style="min-width:0">
            <h3 style="margin:0;font-size:15px;font-weight:700;color:#0f172a">工具服务箱 · 分流域名管理</h3>
            <p class="crm2-muted" style="margin:3px 0 0;font-size:12px">命中以下域名（含所有子域）的入站邮件将自动收入「工具服务箱」，不再创建客户档案、不产生待办与铃铛提醒。</p>
          </div>
          <button type="button" class="crm2-em-svc-close" data-svc-rules-close aria-label="关闭">×</button>
        </div>
        <div class="crm2-modal-body crm2-em-svc-rules-body">
          <form class="crm2-em-svc-rule-form" data-svc-rule-form novalidate>
            <input type="text" class="crm2-input" name="domain" placeholder="输入发件域名，如 stripe.com 或 mail.apollo.io" autocomplete="off">
            <input type="text" class="crm2-input crm2-em-svc-lbl-in" name="serviceLabel" placeholder="显示名称（如 Stripe）" maxlength="40" autocomplete="off">
            <button type="submit" class="crm2-btn crm2-btn-sm crm2-btn-primary" data-svc-rule-submit disabled>添加并清理历史空壳</button>
          </form>
          <div class="crm2-em-svc-rule-err" data-svc-rule-err hidden></div>
          <div class="crm2-em-svc-rule-list" data-svc-rule-list></div>
        </div>
      </div>
    `;
    document.body.appendChild(wrap);

    const closeModal = () => {
      document.removeEventListener('keydown', onEsc);
      wrap.remove();
    };
    const onEsc = (e) => { if (e.key === 'Escape') closeModal(); };
    document.addEventListener('keydown', onEsc);
    wrap.addEventListener('click', (e) => { if (e.target === wrap) closeModal(); });
    wrap.querySelector('[data-svc-rules-close]')?.addEventListener('click', closeModal);

    const form = wrap.querySelector('[data-svc-rule-form]');
    const domIn = form?.querySelector('input[name="domain"]');
    const lblIn = form?.querySelector('input[name="serviceLabel"]');
    const subBtn = form?.querySelector('[data-svc-rule-submit]');
    const errEl = wrap.querySelector('[data-svc-rule-err]');
    const listEl = wrap.querySelector('[data-svc-rule-list]');

    const renderRules = () => {
      const rules = state.emailServiceRules || [];
      if (!rules.length) {
        listEl.innerHTML = '<div class="crm2-muted" style="padding:18px 0;text-align:center">暂无分流域名规则</div>';
        return;
      }
      listEl.innerHTML = rules.map((r) => `
        <div class="crm2-em-svc-rule-row">
          <span class="crm2-em-svc-pill ${serviceBadgeClass(r.serviceKey)}">${esc(r.serviceLabel || r.serviceKey)}</span>
          <code class="crm2-em-svc-rule-dom">@${esc(r.domain)}</code>
          <span class="crm2-muted" style="font-size:11.5px">${r.isBuiltin ? '默认内置' : `由 ${esc(r.actor || '手动')} 添加`} · 含子域</span>
          <button type="button" class="crm2-btn crm2-btn-xs crm2-btn-ghost" data-svc-rule-del="${esc(r.id)}" title="移除该分流域名">移除</button>
        </div>
      `).join('');
      listEl.querySelectorAll('[data-svc-rule-del]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const rid = btn.dataset.svcRuleDel;
          btn.disabled = true;
          try {
            const res = await api(`/api/crm/emails/service-rules/${encodeURIComponent(rid)}`, { method: 'DELETE' });
            if (res?.ok) {
              state.emailServiceRules = res.rules || state.emailServiceRules.filter((x) => x.id !== rid);
              showMsg('已移除分流域名');
              renderRules();
              loadServiceEmails({ silent: true });
            }
          } catch (err) {
            showMsg(err?.message || '移除失败');
            btn.disabled = false;
          }
        });
      });
    };

    domIn?.addEventListener('input', () => {
      const val = String(domIn.value || '').trim();
      if (subBtn) subBtn.disabled = !val;
      if (errEl) { errEl.hidden = true; errEl.textContent = ''; }
    });

    form?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const domain = String(domIn?.value || '').trim();
      const serviceLabel = String(lblIn?.value || '').trim();
      if (!domain) return;
      if (subBtn) { subBtn.disabled = true; subBtn.textContent = '添加中…'; }
      if (errEl) { errEl.hidden = true; errEl.textContent = ''; }
      try {
        const res = await api('/api/crm/emails/service-rules', {
          method: 'POST',
          body: { domain, serviceLabel, migrateExisting: true },
        });
        if (res?.ok) {
          state.emailServiceRules = res.rules || state.emailServiceRules;
          if (domIn) domIn.value = '';
          if (lblIn) lblIn.value = '';
          const note = res.migratedMessages > 0
            ? `已添加 @${res.rule.domain}，并自动迁出 ${res.migratedMessages} 封历史邮件、清理 ${res.purgedCustomers} 个空壳档案`
            : `已添加分流域名 @${res.rule.domain}`;
          showMsg(note);
          renderRules();
          loadServiceEmails({ silent: true });
          if (res.purgedCustomers > 0) {
            loadEmailThreads({ silent: true });
            loadCustomers(false);
            loadTodos();
          }
        }
      } catch (err) {
        if (errEl) {
          errEl.textContent = err?.message || '添加分流域名失败';
          errEl.hidden = false;
        }
      } finally {
        if (subBtn) {
          subBtn.textContent = '添加并清理历史空壳';
          subBtn.disabled = !String(domIn?.value || '').trim();
        }
      }
    });

    renderRules();
    domIn?.focus();
  }

  async function ensureProfileEmailLoaded(customerId, { force = false, renderOnlyIfLoaded = false } = {}) {
    if (!customerId) return;
    if (!force && state.profileEmailCustomerId === customerId && (state.profileEmailData || state.profileEmailLoading)) {
      if (state.profileEmailData) renderProfileEmailPanel();
      return;
    }
    if (renderOnlyIfLoaded) return;
    const sameCust = state.profileEmailCustomerId === customerId;
    state.profileEmailCustomerId = customerId;
    state.profileEmailLoading = true;
    state.profileEmailData = null;
    state.profileEmailThreadId = '';
    if (state.pendingPosterEmailFile && (!state.pendingPosterEmailFile.customerId || state.pendingPosterEmailFile.customerId === customerId)) {
      const f = state.pendingPosterEmailFile.file;
      state.emailPendingFiles = state.emailPendingFiles.filter((x) => x.filename !== f.filename);
      state.emailPendingFiles.push(f);
      state.pendingPosterEmailFile = null;
    } else if (!sameCust) {
      state.emailPendingFiles = [];
    }
    state.emailAiResult = null;
    state.emailAiUndoDraft = '';
    state.emailAiUndoSubject = '';
    renderProfileEmailPanel();
    try {
      const res = await api(`/api/crm/customers/${encodeURIComponent(customerId)}/emails`);
      if (res?.ok && state.profileEmailCustomerId === customerId) {
        state.profileEmailData = res;
        state.profileEmailThreadId = res.threads?.[0]?.id || '';
        const firstThread = res.threads?.[0] || null;
        state.emailAiLang = emailInferTargetLang(state.detail || null, firstThread, firstThread?.messages);
      }
    } catch (err) {
      if (state.profileEmailCustomerId === customerId) {
        state.profileEmailData = { error: err?.message || '加载邮件往来失败', threads: [], availableChannels: [], suppressions: [] };
      }
    } finally {
      if (state.profileEmailCustomerId === customerId) {
        state.profileEmailLoading = false;
        renderProfileEmailPanel();
      }
    }
  }

  // ---- Storefront Auto-Email Status-Only Tracking Capsules (dec_gv2nws37jd: ZERO body/subject) ----
  function renderRecoveryMailStripHtml(rm) {
    if (!rm || typeof rm !== 'object') return '';
    const st = String(rm.status || '').toLowerCase();
    const stage = Math.max(0, Number(rm.stage) || 0);
    const cnt = Math.max(stage, Number(rm.sentCount) || 0);
    if (!st && cnt === 0 && !rm.lastSentAt && !rm.clickedAt) return '';
    const pills = [];
    if (st === 'recovered' || rm.paidAt) {
      pills.push(`<span class="crm2-auto-mail-pill is-clicked" title="独立站自动挽回邮件已转化（仅状态追踪，不含邮件内容）">自动挽回已转化${cnt ? ` · 第 ${cnt} 封` : ''}</span>`);
    } else if (st === 'clicked' || rm.clickedAt) {
      pills.push(`<span class="crm2-auto-mail-pill is-clicked" title="客户已点击独立站自动挽回邮件（仅状态追踪）">挽回邮件 ${Math.min(3, Math.max(1, cnt))}/3 · 已点击${rm.clickedAt ? ` ${esc(fmtRelShort(rm.clickedAt))}` : ''}</span>`);
    } else if (st === 'sent' || st === 'sending' || cnt > 0 || rm.lastSentAt) {
      pills.push(`<span class="crm2-auto-mail-pill is-sent" title="独立站已自动发出弃单挽回邮件（仅状态追踪，不含邮件内容）">挽回邮件 ${Math.min(3, Math.max(1, cnt))}/3 已发${rm.lastSentAt ? ` · ${esc(fmtRelShort(rm.lastSentAt))}` : ''}</span>`);
    } else if (st === 'pending') {
      pills.push('<span class="crm2-auto-mail-pill is-pending">待触发自动挽回</span>');
    } else if (st === 'expired' || st === 'disabled' || st === 'failed') {
      pills.push(`<span class="crm2-auto-mail-pill is-muted">自动挽回${st === 'disabled' ? '已停用' : st === 'failed' ? '投递失败' : '已结束'}</span>`);
    }
    if (!pills.length) return '';
    return `<div class="crm2-auto-mail-strip" data-crm2-auto-mail>${pills.join('')}</div>`;
  }

  function renderAutoEmailSummaryHtml(sum) {
    if (!sum || typeof sum !== 'object') return '';
    const pills = [];
    const st = String(sum.recoveryStatus || '').toLowerCase();
    const stage = Math.max(0, Number(sum.recoveryStage) || 0);
    if (st === 'recovered') {
      pills.push(`<span class="crm2-auto-mail-pill is-clicked">挽回邮件已转化${stage ? ` (${stage}/3)` : ''}</span>`);
    } else if (st === 'clicked' || sum.recoveryClickedAt) {
      pills.push(`<span class="crm2-auto-mail-pill is-clicked">挽回邮件 ${Math.min(3, Math.max(1, stage))}/3 · 已点击</span>`);
    } else if (st === 'sent' || st === 'sending' || stage > 0 || sum.recoveryLastSentAt) {
      pills.push(`<span class="crm2-auto-mail-pill is-sent">挽回邮件 ${Math.min(3, Math.max(1, stage))}/3 已发</span>`);
    } else if (st === 'pending') {
      pills.push('<span class="crm2-auto-mail-pill is-pending">待自动挽回</span>');
    }
    const browseCnt = Math.max(0, Number(sum.browseReminderCount) || 0);
    if (browseCnt > 0) {
      pills.push(`<span class="crm2-auto-mail-pill is-sent">浏览提醒 ×${browseCnt}</span>`);
    }
    if (sum.vipWelcomeSent) {
      pills.push('<span class="crm2-auto-mail-pill is-clicked">VIP 欢迎信已发</span>');
    }
    if (!pills.length && Number(sum.totalAutoSent) > 0) {
      pills.push(`<span class="crm2-auto-mail-pill is-sent">独立站自动邮件 ×${Number(sum.totalAutoSent)}</span>`);
    }
    if (!pills.length) return '';
    return `<div class="crm2-auto-mail-strip" data-crm2-auto-mail title="仅同步独立站自动邮件发送/点击状态，不含正文内容">${pills.join('')}</div>`;
  }

  // ---- Unified Customer Picker Modal (replaces all site-wide customer <select> dropdowns) ----
  function openCustomerPicker({
    title = '选择客户',
    subtitle = '支持按姓名、手机号、邮箱、店铺或标签实时检索',
    filterMode = 'all',
    initialId = '',
    allowManualEmail = false,
    items = null,
    onPick = () => {},
  } = {}) {
    document.getElementById('crm2-customer-picker-modal')?.remove();
    const isCustomList = Array.isArray(items);
    let activeFilter = filterMode || 'all';
    let query = '';
    let focusIdx = 0;

    const backdrop = document.createElement('dialog');
    backdrop.id = 'crm2-customer-picker-modal';
    backdrop.className = 'crm2-picker-dialog';
    backdrop.setAttribute('aria-label', title);

    const facetDefs = isCustomList
      ? [
          ['all', '全部客户'],
          ['active', '跟进中'],
          ['closed', '已结束跟进'],
        ]
      : [
          ['all', '全部客户'],
          ['has_email', '有邮箱'],
          ['email_only', '纯邮箱'],
          ['sa', 'S/A 级'],
          ['abandoned', '待转化弃单'],
        ];

    backdrop.innerHTML = `
      <div class="crm2-picker-modal">
        <div class="crm2-picker-head">
          <div>
            <h3>${esc(title)}</h3>
            <p>${esc(subtitle)}</p>
          </div>
          <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-ghost" data-picker-close aria-label="关闭">关闭</button>
        </div>
        <div class="crm2-picker-controls">
          <div class="crm2-picker-search-wrap">
            <span class="crm2-picker-search-ico" aria-hidden="true">⌕</span>
            <input type="search" class="crm2-input" data-picker-search placeholder="${isPiiMasked() ? '输入姓名、手机后4位、站点或标签搜索…' : '输入姓名、手机号、邮箱、站点或标签搜索…'}" autocomplete="off">
            <button type="button" class="crm2-picker-clear" data-picker-clear aria-label="清空搜索" hidden>×</button>
          </div>
          <div class="crm2-chips" data-picker-facets>
            ${facetDefs.map(([id, lbl]) => `<button type="button" class="crm2-chip${activeFilter === id ? ' active' : ''}" data-picker-facet="${id}">${lbl}</button>`).join('')}
          </div>
        </div>
        <div class="crm2-picker-list" data-picker-list role="listbox" aria-label="客户列表"></div>
        <div class="crm2-picker-foot">
          <span class="crm2-picker-kbd"><kbd>↑</kbd><kbd>↓</kbd> 移动 · <kbd>Enter</kbd> 选择 · <kbd>Esc</kbd> 关闭</span>
          <div class="crm2-btn-row" data-picker-foot-right>
            ${allowManualEmail ? '<button type="button" class="crm2-btn crm2-btn-sm" data-picker-manual>不绑定客户 · 手动输入邮箱</button>' : ''}
            <span data-picker-count></span>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);
    if (typeof backdrop.showModal === 'function') {
      backdrop.showModal();
    } else {
      backdrop.setAttribute('open', '');
    }

    const searchIn = backdrop.querySelector('[data-picker-search]');
    const clearBtn = backdrop.querySelector('[data-picker-clear]');
    const listEl = backdrop.querySelector('[data-picker-list]');
    const countEl = backdrop.querySelector('[data-picker-count]');

    const closeModal = () => {
      document.removeEventListener('keydown', onKeyDown, true);
      try { if (backdrop.open) backdrop.close(); } catch {}
      backdrop.remove();
    };
    backdrop.addEventListener('cancel', (ev) => {
      ev.preventDefault();
      closeModal();
    });

    const sourceList = () => {
      if (isCustomList) return items;
      return state.allCustomers || [];
    };

    const getFiltered = () => {
      const q = query.trim().toLowerCase();
      const qDigits = q.replace(/\D/g, '');
      const base = sourceList().filter((c) => {
        if (isCustomList) {
          if (activeFilter === 'active' && c.closed) return false;
          if (activeFilter === 'closed' && !c.closed) return false;
        } else {
          if (activeFilter === 'has_email' && !c.primaryEmail) return false;
          if (activeFilter === 'email_only' && !c.isEmailOnly) return false;
          if (activeFilter === 'sa' && !['S', 'A'].includes(normTier(c.tier))) return false;
          if (activeFilter === 'abandoned' && !(Number(c.activeAbandonedCount) > 0)) return false;
        }
        if (!q) return true;
        const hay = [
          c.name,
          c.displayName,
          c.primaryPhone,
          c.phone,
          c.primaryEmail,
          c.email,
          c.accountName,
          ...(Array.isArray(c.storeIds) ? c.storeIds : []),
          ...(Array.isArray(c.tags) ? c.tags : []),
          c.id,
        ].filter(Boolean).join(' ').toLowerCase();
        if (hay.includes(q)) return true;
        if (qDigits.length >= 4 && String(c.primaryPhone || c.phone || '').replace(/\D/g, '').includes(qDigits)) return true;
        return false;
      });
      return base.slice(0, 120);
    };

    let currentRows = [];
    const renderList = () => {
      currentRows = getFiltered();
      if (focusIdx >= currentRows.length) focusIdx = Math.max(0, currentRows.length - 1);
      if (countEl) countEl.textContent = `显示 ${currentRows.length} 位`;
      const trimmedQ = query.trim();
      const looksLikeEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedQ);
      if (!currentRows.length) {
        listEl.innerHTML = `<div class="crm2-em-empty-list">
          <p>未找到匹配的客户</p>
          ${allowManualEmail && looksLikeEmail ? `<button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary" data-picker-use-email="${esc(trimmedQ)}">直接发信至 ${esc(trimmedQ)}（自动新建/匹配档案）</button>` : '<small class="crm2-muted">可尝试更换关键词或切换筛选条件</small>'}
        </div>`;
        listEl.querySelector('[data-picker-use-email]')?.addEventListener('click', (ev) => {
          const email = ev.currentTarget.dataset.pickerUseEmail;
          closeModal();
          onPick({ isManualEmail: true, email });
        });
        return;
      }

      listEl.innerHTML = currentRows.map((c, idx) => {
        const name = c.displayName || c.name || c.primaryEmail || c.primaryPhone || c.phone || '未命名客户';
        const phone = c.primaryPhone || c.phone || '';
        const email = c.primaryEmail || c.email || '';
        const tier = c.tier ? normTier(c.tier) : '';
        const selected = initialId && c.id === initialId;
        const focused = idx === focusIdx;
        const initCh = String(name).trim().slice(0, 1).toUpperCase() || '?';
        const storesHtml = isCustomList
          ? `${c.accountName ? `<span class="crm2-store-tag">${esc(c.accountName)}</span>` : ''}${c.closed ? '<span class="crm2-pill is-unfulfilled">已结束跟进</span>' : ''}`
          : `${(c.storeIds || []).slice(0, 2).map((sid) => `<span class="crm2-store-tag">${esc(sid)}</span>`).join('')}${c.isEmailOnly ? '<span class="crm2-pill is-email-sm">纯邮箱</span>' : ''}${Number(c.activeAbandonedCount) > 0 ? '<span class="crm2-pill is-abandoned">有弃单</span>' : ''}`;
        return `<button type="button" role="option" aria-selected="${selected ? 'true' : 'false'}" class="crm2-picker-item${selected ? ' is-selected' : ''}${focused ? ' is-focused' : ''}" data-picker-idx="${idx}">
          <div class="crm2-picker-item-left">
            ${defaultAvatarSpanHtml()}
            <div class="crm2-picker-item-info">
              <div class="crm2-picker-item-top">
                ${tier ? rankBadgeHtml(tier, 'xs') : ''}
                <strong>${esc(name)}</strong>
                ${c.displayName && c.name && c.displayName !== c.name ? `<span class="crm2-muted">(${esc(c.name)})</span>` : ''}
              </div>
              <div class="crm2-picker-item-meta">${esc([phone, email].filter(Boolean).join(' · ') || '暂无手机号或邮箱')}</div>
            </div>
          </div>
          <div class="crm2-picker-item-right">${storesHtml}</div>
        </button>`;
      }).join('');

      listEl.querySelectorAll('[data-picker-idx]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const picked = currentRows[Number(btn.dataset.pickerIdx)];
          if (!picked) return;
          closeModal();
          onPick(picked);
        });
      });
    };

    const onKeyDown = (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        closeModal();
      } else if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        if (currentRows.length) {
          focusIdx = Math.min(currentRows.length - 1, focusIdx + 1);
          renderList();
          listEl.querySelector(`[data-picker-idx="${focusIdx}"]`)?.scrollIntoView({ block: 'nearest' });
        }
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        if (currentRows.length) {
          focusIdx = Math.max(0, focusIdx - 1);
          renderList();
          listEl.querySelector(`[data-picker-idx="${focusIdx}"]`)?.scrollIntoView({ block: 'nearest' });
        }
      } else if (ev.key === 'Enter' && document.activeElement !== backdrop.querySelector('[data-picker-close]')) {
        if (currentRows[focusIdx]) {
          ev.preventDefault();
          const picked = currentRows[focusIdx];
          closeModal();
          onPick(picked);
        }
      }
    };
    document.addEventListener('keydown', onKeyDown, true);

    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) closeModal();
    });
    backdrop.querySelector('[data-picker-close]')?.addEventListener('click', closeModal);
    backdrop.querySelector('[data-picker-manual]')?.addEventListener('click', () => {
      const q = searchIn.value.trim();
      closeModal();
      onPick({ isManualEmail: true, email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(q) ? q : '' });
    });
    backdrop.querySelectorAll('[data-picker-facet]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeFilter = btn.dataset.pickerFacet;
        focusIdx = 0;
        backdrop.querySelectorAll('[data-picker-facet]').forEach((b) => b.classList.toggle('active', b === btn));
        renderList();
      });
    });
    searchIn?.addEventListener('input', () => {
      query = searchIn.value;
      focusIdx = 0;
      if (clearBtn) clearBtn.hidden = !query;
      renderList();
    });
    clearBtn?.addEventListener('click', () => {
      searchIn.value = '';
      query = '';
      focusIdx = 0;
      clearBtn.hidden = true;
      searchIn.focus();
      renderList();
    });

    if (!isCustomList && !(state.allCustomers || []).length && state.ready) {
      listEl.innerHTML = '<div class="crm2-em-loading">正在加载客户列表…</div>';
      loadCustomers(false).then(() => {
        if (document.getElementById('crm2-customer-picker-modal')) renderList();
      });
    } else {
      renderList();
    }
    setTimeout(() => searchIn?.focus(), 20);
  }

  function splitEmailQuotedBody(rawText) {
    const raw = String(rawText || '').replace(/\r\n/g, '\n');
    if (!raw.trim()) return { main: '', quoted: '', quoteLines: 0 };
    const lines = raw.split('\n');
    const isAttrHeader = (idx) => {
      const cur = lines[idx].trim();
      const next = (lines[idx + 1] || '').trim();
      const pair = `${cur} ${next}`.trim();
      if (/^-{3,}\s*(?:original message|forwarded message|原始邮件|转发的邮件)\s*-{3,}$/i.test(cur)) return true;
      if (/^_{10,}$/.test(cur) && idx + 1 < lines.length && /^(?:from|发件人)\s*[:：]/i.test(next)) return true;
      if (/^on\s+.{4,180}\s+wrote:\s*$/i.test(cur)) return true;
      if (/^on\s+.{4,180}$/i.test(cur) && /^.*wrote:\s*$/i.test(next)) return true;
      if (/^在\s*.{4,120}\s*写道[:：]\s*$/.test(cur)) return true;
      if (/^on\s+.{4,220}\s+wrote:\s*$/i.test(pair) && idx + 2 < lines.length && (lines[idx + 2].trim() === '' || lines[idx + 2].trim().startsWith('>'))) return true;
      return false;
    };
    const hasQuotedTail = (startIdx) => {
      let qCount = 0;
      for (let j = startIdx; j < lines.length; j += 1) {
        if (lines[j].trim().startsWith('>')) qCount += 1;
      }
      return qCount >= 1;
    };
    let splitAt = -1;
    for (let i = 1; i < lines.length; i += 1) {
      if (isAttrHeader(i) && (hasQuotedTail(i + 1) || /^-{3,}|^_{10,}/.test(lines[i].trim()))) {
        splitAt = i;
        break;
      }
    }
    if (splitAt < 0) {
      let firstQuote = -1;
      let qLines = 0;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const tr = lines[i].trim();
        if (!tr) continue;
        if (tr.startsWith('>')) {
          firstQuote = i;
          qLines += 1;
        } else {
          break;
        }
      }
      if (firstQuote > 0 && qLines >= 2) splitAt = firstQuote;
    }
    if (splitAt <= 0) return { main: raw.trimEnd(), quoted: '', quoteLines: 0 };
    const main = lines.slice(0, splitAt).join('\n').trimEnd();
    const quoted = lines.slice(splitAt).join('\n').trim();
    if (!main.trim() || !quoted) return { main: raw.trimEnd(), quoted: '', quoteLines: 0 };
    return { main, quoted, quoteLines: quoted.split('\n').length };
  }

  const EMAIL_AV_PALETTES = [
    { bg: '#e0e7ff', fg: '#3730a3', bd: '#c7d2fe' },
    { bg: '#d1fae5', fg: '#065f46', bd: '#a7f3d0' },
    { bg: '#ffedd5', fg: '#9a3412', bd: '#fed7aa' },
    { bg: '#fce7f3', fg: '#9d174d', bd: '#fbcfe8' },
    { bg: '#e0f2fe', fg: '#075985', bd: '#bae6fd' },
    { bg: '#ede9fe', fg: '#5b21b6', bd: '#ddd6fe' },
    { bg: '#ccfbf1', fg: '#115e59', bd: '#99f6e4' },
    { bg: '#fef3c7', fg: '#92400e', bd: '#fde68a' },
  ];

  function emailHashIndex(seed, mod) {
    const s = String(seed || 'x');
    let h = 2166136261;
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return Math.abs(h) % mod;
  }

  function emailExtractInitials(name, email) {
    const raw = String(name || '').trim();
    const isPhoneOrMask = !raw || /^[\d+\s().-]{6,}$/.test(raw) || raw.includes('尾号') || raw.includes('***');
    const clean = isPhoneOrMask
      ? String(email || '').split('@')[0].replace(/[._+-]+/g, ' ').trim()
      : raw.replace(/\s*[-–—|]\s*.+$/, '').trim();
    if (!clean || clean.includes('***')) return '';
    const words = clean.split(/\s+/).filter(Boolean);
    if (words.length >= 2 && /^[A-Za-z]/.test(words[0]) && /^[A-Za-z]/.test(words[1])) {
      return (words[0][0] + words[1][0]).toUpperCase();
    }
    const chars = Array.from(clean.replace(/[^\p{L}\p{N}]/gu, ''));
    if (!chars.length) return '';
    return (/^[\u4e00-\u9fff]/.test(chars[0]) ? chars[0] : chars.slice(0, 2).join('')).toUpperCase();
  }

  function emailAvatarHtml(name, email, { isOut = false, unreadDot = false, size = 36, extraClass = '', customer = null, allowPhoneLookup = false } = {}) {
    const initials = emailExtractInitials(name, email);
    const szStyle = `width:${size}px;height:${size}px;font-size:${Math.round(size * 0.36)}px`;
    const waImg = !isOut && customer ? waAvatarImgHtml(customer, { allowPhoneLookup }) : '';
    if (!initials) {
      return defaultAvatarSpanHtml(extraClass, unreadDot, szStyle, waImg);
    }
    const pal = isOut
      ? { bg: '#dbeafe', fg: '#1d4ed8', bd: '#93c5fd' }
      : EMAIL_AV_PALETTES[emailHashIndex(email || name, EMAIL_AV_PALETTES.length)];
    return `<span class="crm2-em-row-av is-mono${isOut ? ' is-out' : ''}${extraClass ? ' ' + extraClass : ''}" style="${szStyle};background:${pal.bg};color:${pal.fg};border:1px solid ${pal.bd}" aria-hidden="true"><span>${esc(initials)}</span>${waImg}${unreadDot ? '<i class="crm2-em-row-unread-dot" aria-hidden="true"></i>' : ''}</span>`;
  }

  function emailStoreTagHtml(storeId, labelText = '') {
    const id = String(storeId || '').trim();
    const toneIdx = emailHashIndex(id, 6);
    return `<span class="crm2-store-tag crm2-em-st is-st-${toneIdx}">${esc(labelText || id)}</span>`;
  }

  function renderFormattedEmailTextHtml(rawText) {
    const escaped = esc(rawText || '');
    return escaped.replace(/(https?:\/\/[^\s<>"')]+)/gi, (url) => {
      const cleanUrl = url.replace(/[.,;:!?]+$/, '');
      const trail = url.slice(cleanUrl.length);
      const disp = cleanUrl.length > 62 ? `${cleanUrl.slice(0, 56)}…` : cleanUrl;
      return `<a class="crm2-em-link" href="${cleanUrl}" target="_blank" rel="noopener noreferrer">${disp}</a>${trail}`;
    });
  }

  function renderStructuredEmailQuoteHtml(quotedRaw) {
    const lines = String(quotedRaw || '').replace(/\r\n/g, '\n').split('\n');
    const blocks = [];
    let cur = null;
    const flush = () => {
      if (!cur) return;
      if (cur.type === 'attr') {
        blocks.push(`<div class="crm2-em-q-attr">${esc(cur.lines.join(' ').trim())}</div>`);
      } else {
        const joined = cur.lines.join('\n').replace(/^\n+|\n+$/g, '').replace(/\n{3,}/g, '\n\n');
        if (joined.trim()) {
          const depth = Math.min(3, Math.max(1, cur.depth));
          blocks.push(`<blockquote class="crm2-em-q-block is-d${depth}">${renderFormattedEmailTextHtml(joined)}</blockquote>`);
        }
      }
      cur = null;
    };
    const isAttrLine = (s) => (
      /^on\s+.{4,200}\s+wrote:\s*$/i.test(s) ||
      /^on\s+.{4,200}$/i.test(s) ||
      /^wrote:\s*$/i.test(s) ||
      /^在\s*.{4,140}\s*写道[:：]\s*$/.test(s) ||
      /^-{3,}\s*(?:original message|forwarded message|原始邮件|转发的邮件)\s*-{3,}$/i.test(s) ||
      /^_{10,}$/.test(s) ||
      /^(?:from|sent|date|to|subject|发件人|发送时间|收件人|主题)\s*[:：]\s*.+/i.test(s)
    );
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const qm = /^((?:>\s*)+)(.*)$/.exec(line.trimStart());
      if (qm) {
        const depth = (qm[1].match(/>/g) || []).length;
        const text = qm[2].replace(/^ /, '');
        const trimmedInner = text.trim();
        if (depth >= 1 && (/^on\s+.{4,200}\s+wrote:\s*$/i.test(trimmedInner) || /^在\s*.{4,140}\s*写道[:：]\s*$/.test(trimmedInner))) {
          flush();
          blocks.push(`<div class="crm2-em-q-attr is-nested">${esc(trimmedInner)}</div>`);
          continue;
        }
        if (!cur || cur.type !== 'quote' || cur.depth !== depth) {
          flush();
          cur = { type: 'quote', depth, lines: [] };
        }
        cur.lines.push(text);
        continue;
      }
      const tr = line.trim();
      if (!tr) {
        if (cur && cur.type === 'quote') cur.lines.push('');
        continue;
      }
      if (isAttrLine(tr)) {
        if (cur && cur.type === 'attr' && /^wrote:\s*$/i.test(tr)) {
          cur.lines.push(tr);
          flush();
        } else {
          flush();
          cur = { type: 'attr', lines: [tr] };
          const nextTr = (lines[i + 1] || '').trim();
          if (!(/^on\s+/i.test(tr) && !/wrote:\s*$/i.test(tr) && /wrote:\s*$/i.test(nextTr))) {
            flush();
          }
        }
        continue;
      }
      if (!cur || cur.type !== 'quote' || cur.depth !== 1) {
        flush();
        cur = { type: 'quote', depth: 1, lines: [] };
      }
      cur.lines.push(line);
    }
    flush();
    return blocks.join('') || `<blockquote class="crm2-em-q-block is-d1">${renderFormattedEmailTextHtml(quotedRaw)}</blockquote>`;
  }

  function emailInferTargetLang(summary, thread, messages = null) {
    const raw = String(summary?.language || '').trim().toLowerCase();
    const isPr = crmCustomerIsPr(summary) || crmCustomerIsPr({ primaryPhone: thread?.customerPhone || '' });
    if (/^es-pr\b|波多黎各|puerto\s*rico/.test(raw)) return '西班牙语 (波多黎各)';
    if (/^es-mx\b|墨西哥/.test(raw)) return '西班牙语 (墨西哥)';
    if (raw.startsWith('es') || raw.includes('西班牙语') || raw.includes('español') || raw.includes('spanish')) {
      return isPr ? '西班牙语 (波多黎各)' : '西班牙语 (美国·拉美)';
    }
    if (raw.startsWith('pt') || raw.includes('葡萄牙语')) return '葡萄牙语';
    if (raw.startsWith('fr') || raw.includes('法语')) return '法语';
    if (raw.startsWith('de') || raw.includes('德语')) return '德语';
    if (raw.startsWith('it') || raw.includes('意大利语')) return '意大利语';
    if (raw.startsWith('zh') || raw.includes('中文')) return '中文';
    if (raw.startsWith('en') || raw.includes('英语')) return '英语';
    // When CRM language is empty, inspect recent inbound email text (never force PR English customers into Spanish).
    const inboundList = Array.isArray(messages) ? messages.filter((m) => m && m.direction === 'inbound' && m.textBody) : [];
    const sample = inboundList.slice(-3).map((m) => splitEmailQuotedBody(m.textBody || '').main || '').join(' ').trim();
    if (sample) {
      const esMatches = new Set((sample.match(/\b(hola|gracias|buenos|buenas|saludos|disculpa|quiero|necesito|cuanto|cuánto|precio|envio|envío|orden|estatus|chequear|ayuda|favor|tengo|estoy|donde|dónde|como|cómo|para|pero)\b/gi) || []).map((w) => w.toLowerCase())).size;
      const enMatches = new Set((sample.match(/\b(hello|thanks|thank|please|order|shipping|tracking|received|would|could|need|want|have|this|that|your|with|from)\b/gi) || []).map((w) => w.toLowerCase())).size;
      if ((/[¿¡ñÑ]/.test(sample) && esMatches >= 1) || (esMatches >= 2 && esMatches >= enMatches)) {
        return isPr ? '西班牙语 (波多黎各)' : '西班牙语 (美国·拉美)';
      }
    }
    return '英语';
  }

  const EMAIL_AI_CHIPS = [
    ['润色自然专业', '把当前草稿润色成自然、地道、专业的 1v1 客服邮件正文，保留所有事实、单号和金额不变'],
    ['更温和亲切', '语气更温和真诚有温度，像真人顾问亲自关怀客户，分段自然清晰'],
    ['精简干练', '保持核心信息不变，精简冗余表达，让客户在手机上一眼看清重点与下一步'],
    ['弃单温和催付', '结合客户弃单与邮件上下文，写一封礼貌自然、无压迫感的关心与协助完成订单邮件'],
    ['打消信任顾虑', '针对客户对产品品质、安全、配送或品牌名的顾虑，专业真诚地打消疑虑并给出具体承诺'],
    ['物流/售后安抚', '先真诚理解并安抚客户情绪，不找借口，清晰说明当前处理进度与我将亲自跟进到底的承诺'],
  ];

  function emailBuildThreadContext(detail) {
    const msgs = Array.isArray(detail?.messages) ? detail.messages : [];
    return msgs.slice(-12).map((m) => {
      const split = splitEmailQuotedBody(m.textBody || '');
      const clean = String(split.main || m.textBody || '').replace(/\s+/g, ' ').trim().slice(0, 500);
      if (!clean) return null;
      return {
        from: m.direction === 'outbound' ? 'me' : 'customer',
        text: clean,
        ...(m.occurredAt ? { time: fmtShortTime(m.occurredAt) } : {}),
      };
    }).filter(Boolean);
  }

  function emailBuildCustomerNotes(summary, thread) {
    const parts = [];
    const nm = summary?.displayName || summary?.name || thread?.customerName || '';
    if (nm && !nm.includes('***') && !nm.includes('尾号') && !/^[\d+\s().-]{6,}$/.test(nm)) {
      parts.push(`客户姓名：${nm}`);
    }
    if (summary?.tier) parts.push(`等级：${summary.tier}级`);
    if (summary?.customerStatus) parts.push(`状态：${CUST_STATUS_ZH[summary.customerStatus] || summary.customerStatus}`);
    if (Number(summary?.paidCount) > 0) parts.push(`已成交 ${summary.paidCount} 单（$${summary.totalSpent || '0.00'}）`);
    if (Number(summary?.activeAbandonedCount) > 0) parts.push(`待转化弃单 ${summary.activeAbandonedCount} 笔`);
    if (Number(summary?.inTransitOrExceptionCount) > 0) parts.push(`在途/异常包裹 ${summary.inTransitOrExceptionCount} 件`);
    if (thread?.storeDomain) parts.push(`往来店铺：${thread.storeDomain}`);
    if (thread?.subject) parts.push(`邮件主题：${thread.subject}`);
    if (Array.isArray(summary?.tags) && summary.tags.length) parts.push(`标签：${summary.tags.slice(0, 6).join('、')}`);
    return parts.join('；').slice(0, 600);
  }

  function emailMessageCardHTML(m, customerRef = null) {
    const isOut = m.direction === 'outbound';
    const htmlOpen = state.emailHtmlOpenIds.has(m.id);
    const transHidden = state.emailHiddenTransIds.has(m.id);
    const statusTag = m.status === 'failed'
      ? '<span class="crm2-pill is-exception">发送失败</span>'
      : m.status === 'bounced'
        ? '<span class="crm2-pill is-exception">硬退信</span>'
        : isOut
          ? '<span class="crm2-em-dir is-out">我方发出</span>'
          : '<span class="crm2-em-dir is-in">客户来信</span>';
    const fromLow = String(m.fromEmail || '').trim().toLowerCase();
    const replyToLow = String(m.replyTo || '').trim().toLowerCase();
    const hasReplyToDiff = Boolean(replyToLow && fromLow && replyToLow !== fromLow);
    const attHtml = (m.attachments || []).length
      ? `<div class="crm2-em-atts">${m.attachments.map((a) => {
          if (!a.hasFile) {
            return `<span class="crm2-em-att is-skipped" title="${esc(a.skippedReason || '未保存')}">📎 ${esc(a.filename)} (${esc(emailFormatBytes(a.sizeBytes))} · 已跳过)</span>`;
          }
          const attUrl = a.url || `/api/crm/emails/attachments/${encodeURIComponent(a.id)}`;
          const thumb = a.isImage
            ? `<img class="crm2-em-att-thumb" src="${esc(attUrl)}?inline=1" alt="${esc(a.filename)}" loading="lazy">`
            : '<span>📎</span>';
          return `<a class="crm2-em-att" href="${esc(attUrl)}" target="_blank" rel="noopener noreferrer" download="${esc(a.filename)}">${thumb}<span>${esc(a.filename)}</span><small>${esc(emailFormatBytes(a.sizeBytes))}</small></a>`;
        }).join('')}</div>`
      : '';
    const transHtml = (m.translatedText || m.translatedSubject) && !transHidden
      ? `<div class="crm2-em-trans">
          <div class="crm2-em-trans-hd">
            <span>中文译文（${esc(m.translatedLang || '中文')}）</span>
            <div class="crm2-em-trans-acts">
              <button type="button" class="crm2-btn crm2-btn-xs crm2-btn-ghost" data-crm2-copy="${esc(m.translatedSubject ? `${m.translatedSubject}\n\n${m.translatedText || ''}`.trim() : (m.translatedText || ''))}">复制译文</button>
              <button type="button" class="crm2-btn crm2-btn-xs crm2-btn-ghost" data-em-toggle-trans="${esc(m.id)}">收起</button>
            </div>
          </div>
          ${m.translatedSubject ? `<div class="crm2-em-trans-subj"><span class="crm2-em-trans-subj-lbl">标题</span><span>${esc(m.translatedSubject)}</span></div>` : ''}
          ${m.translatedText ? `<div class="crm2-em-trans-body">${esc(m.translatedText)}</div>` : ''}
        </div>`
      : '';
    const splitBody = splitEmailQuotedBody(m.textBody || '');
    const mainClean = splitBody.main || m.textBody || '';
    const plainBodyHtml = splitBody.quoted
      ? `<div class="crm2-em-text">${renderFormattedEmailTextHtml(mainClean)}</div>
         <details class="crm2-em-quote-fold">
           <summary title="展开或收起历史往来引用"><span class="crm2-em-ellipsis-pill" aria-hidden="true">···</span><span>查看历史引用（${splitBody.quoteLines} 行）</span></summary>
           <div class="crm2-em-quote-body">${renderStructuredEmailQuoteHtml(splitBody.quoted)}</div>
         </details>`
      : `<div class="crm2-em-text">${mainClean ? renderFormattedEmailTextHtml(mainClean) : '<span class="crm2-muted">(无正文)</span>'}</div>`;
    const bodyHtml = (htmlOpen && m.htmlBody)
      ? `<iframe class="crm2-em-html-frame" sandbox="" referrerpolicy="no-referrer" title="邮件 HTML 原文" srcdoc="${esc(m.htmlBody)}"></iframe>`
      : plainBodyHtml;
    const senderDisplay = m.fromName || m.fromEmail || '未知发件人';
    return `<article class="crm2-em-msg ${isOut ? 'is-out' : 'is-in'}${m.status === 'failed' || m.status === 'bounced' ? ' is-err' : ''}" data-em-msg-id="${esc(m.id)}">
      <div class="crm2-em-msg-hd">
        <div class="crm2-em-msg-lead">
          ${emailAvatarHtml(senderDisplay, m.fromEmail, { isOut, size: 34, customer: isOut ? null : customerRef, allowPhoneLookup: !isOut })}
          <div class="crm2-em-msg-who">
            <div class="crm2-em-msg-who-line">
              <strong class="crm2-em-sender-name">${esc(senderDisplay)}</strong>
              ${m.fromEmail && m.fromEmail !== senderDisplay ? `<span class="crm2-em-sender-addr">&lt;${esc(m.fromEmail)}&gt;</span>` : ''}
              ${statusTag}
              ${m.senderUser ? `<span class="crm2-em-meta-chip">顾问 ${esc(m.senderUser)}</span>` : ''}
              ${m.storeId ? emailStoreTagHtml(m.storeId) : ''}
            </div>
            <div class="crm2-em-msg-route">
              <span>收件人：${esc(m.toEmail || '—')}</span>
              ${hasReplyToDiff ? `<span class="crm2-em-replyto-diff" title="邮件头 Reply-To 与发件人 From 不同，回复将寄往 Reply-To 地址">Reply-To: ${esc(m.replyTo)}</span>` : ''}
            </div>
          </div>
        </div>
        <div class="crm2-em-msg-acts">
          <time class="crm2-em-msg-time">${esc(fmtTime(m.occurredAt))}</time>
          <div class="crm2-em-msg-btns">
            ${m.translatedText && transHidden ? `<button type="button" class="crm2-btn crm2-btn-xs" data-em-toggle-trans="${esc(m.id)}">显示译文</button>` : ''}
            <button type="button" class="crm2-btn crm2-btn-xs" data-em-translate="${esc(m.id)}">${m.translatedText ? '重译' : '译为中文'}</button>
            ${m.htmlBody ? `<button type="button" class="crm2-btn crm2-btn-xs crm2-btn-ghost" data-em-toggle-html="${esc(m.id)}">${htmlOpen ? '纯文本' : 'HTML 视图'}</button>` : ''}
            ${mainClean ? `<button type="button" class="crm2-btn crm2-btn-xs crm2-btn-ghost" data-crm2-copy="${esc(mainClean)}">复制</button>` : ''}
          </div>
        </div>
      </div>
      ${m.errorText ? `<div class="crm2-em-err-bar">发送异常：${esc(m.errorText)}</div>` : ''}
      <div class="crm2-em-body-wrap">${bodyHtml}</div>
      ${transHtml}
      ${attHtml}
    </article>`;
  }

  function emailComposerHTML({ customerId, toEmails = [], defaultTo = '', channels = [], defaultStoreId = '', globalPolicy = null, replyThread = null, suppressedInfo = null, scopeKey = 'profile', compactReply = false, pickedEmails = null }) {
    const readOnlySup = isSupervisorOrAdmin() && state.user?.role === 'supervisor';
    if (readOnlySup) {
      return '<div class="crm2-em-readonly">当前为主管只读视角，仅查看客户邮件往来与退订状态。</div>';
    }
    const chList = Array.isArray(channels) ? channels : [];
    const enabledCount = chList.filter((c) => c.enabled).length;
    const chosenStore = chList.find((c) => c.storeId === (replyThread?.storeId || defaultStoreId)) || chList.find((c) => c.enabled) || chList[0] || null;
    const basePrefix = chosenStore?.fromPrefix || globalPolicy?.defaultPrefix || 'support';
    const repNames = emailAgentRepNames();
    const firstRep = repNames[0] || '';
    const firstRepPrefix = emailSanitizeLocal(firstRep);
    const preferEn = chosenStore ? Boolean(chosenStore.effectiveUseEnglish) : (globalPolicy?.useAgentEnglishName !== false);
    const initPrefix = (preferEn && firstRepPrefix) ? firstRepPrefix : basePrefix;
    const emailDom = chosenStore?.emailDomain || chosenStore?.storeDomain || 'example.com';
    const allowOverride = globalPolicy?.allowAgentPrefixOverride !== false;
    const maxAtt = Number(globalPolicy?.maxAttachments || 3);
    const maxMb = Math.round(Number(globalPolicy?.maxAttachmentBytes || 5 * 1024 * 1024) / (1024 * 1024));
    const replySubj = replyThread ? (/^re:/i.test(replyThread.subject) ? replyThread.subject : `Re: ${replyThread.subject}`) : '';
    const isDecoupledInit = scopeKey === 'inbox-new' && !customerId;

    const suppBanner = suppressedInfo
      ? `<div class="crm2-em-supp-bar">
          <div><strong>发信硬锁已生效</strong>：<code>${esc(suppressedInfo.email)}</code> 已退订/硬退信（原因：${esc(suppressedInfo.reason || 'unsubscribed')}），系统已禁止继续发送。</div>
          <button type="button" class="crm2-btn crm2-btn-xs" data-em-unsuppress="${esc(suppressedInfo.email)}" data-em-store="${esc(suppressedInfo.storeId || '')}">手动解除锁定</button>
        </div>`
      : '';

    const noChanWarn = !enabledCount
      ? '<div class="crm2-em-warn-bar">当前尚无已启用的 Cloudflare 发信域名。请由运维在 <strong>/tech/email</strong> 配置并启用后即可直发。</div>'
      : '';

    const prefixChips = [
      `<button type="button" class="crm2-em-pchip${initPrefix === basePrefix ? ' active' : ''}" data-em-pick-prefix="${esc(basePrefix)}">${esc(basePrefix)}@</button>`,
      ...repNames.map((rn) => {
        const px = emailSanitizeLocal(rn);
        if (!px || px === basePrefix) return '';
        return `<button type="button" class="crm2-em-pchip${initPrefix === px ? ' active' : ''}" data-em-pick-prefix="${esc(px)}" title="使用客服对外英文名「${esc(rn)}」">${esc(px)}@ (${esc(rn)})</button>`;
      }).filter(Boolean),
    ].join('');

    const pendingFilesHtml = state.emailPendingFiles.length
      ? `<div class="crm2-em-pending-files">${state.emailPendingFiles.map((f, i) => `<span class="crm2-em-pfile">📎 ${esc(f.filename)} <small>${esc(emailFormatBytes(f.sizeBytes))}</small><button type="button" data-em-rm-file="${i}" aria-label="移除附件">×</button></span>`).join('')}</div>`
      : '';

    const clipSvg = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>';
    const scriptSvg = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M8 9h8"/><path d="M8 13h5"/></svg>';
    const sparkSvg = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/></svg>';
    const langSvg = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 8 6 6"/><path d="m4 14 6-6 2-3"/><path d="M2 5h12"/><path d="M7 2h1"/><path d="m22 22-5-10-5 10"/><path d="M14 18h6"/></svg>';

    const lockToMasked = Boolean(isPiiMasked() && (replyThread || customerId) && defaultTo);
    const lockReplyTo = Boolean((replyThread && toEmails.length <= 1) || lockToMasked);
    const identitySettingsHtml = `
      <div class="crm2-em-comp-grid">
        <label class="crm2-em-field">
          <span><span>收件人邮箱</span>${lockToMasked ? '<em class="crm2-field-hint">已脱敏锁定 · 服务端直发真实邮箱</em>' : (lockReplyTo ? '<em class="crm2-field-hint">已锁定当前会话</em>' : '')}</span>
          ${toEmails.length > 1 && scopeKey !== 'inbox-new' && !isPiiMasked()
            ? `<select name="toEmail" class="crm2-select">${toEmails.map((em) => `<option value="${esc(em)}"${em === defaultTo ? ' selected' : ''}>${esc(em)}</option>`).join('')}</select>`
            : `<input name="toEmail" type="${lockReplyTo ? 'text' : 'email'}" class="crm2-input" value="${esc(defaultTo)}" placeholder="buyer@example.com"${lockReplyTo ? ' readonly title="已锁定当前客户邮箱，发送时由服务端自动投递；如需发给独立新邮箱请先点取消绑定原客户或新建邮件"' : ' required'}>`}
        </label>
        <label class="crm2-em-field">
          <span>发件店铺域名</span>
          <select name="storeId" class="crm2-select">
            ${chList.length
              ? chList.map((ch) => `<option value="${esc(ch.storeId)}" data-domain="${esc(ch.emailDomain)}" data-base-prefix="${esc(ch.fromPrefix)}"${ch.storeId === chosenStore?.storeId ? ' selected' : ''}>${esc(ch.storeId)} · ${esc(ch.emailDomain)}${ch.enabled ? '' : '（未配置）'}</option>`).join('')
              : '<option value="">暂无可用店铺</option>'}
          </select>
        </label>
      </div>
      <div class="crm2-em-sender-row">
        <div class="crm2-em-prefix-box">
          <span class="crm2-em-lbl"><span>发件前缀</span><em class="crm2-field-hint">支持自定义或一键切换英文名 / support</em></span>
          <div class="crm2-em-prefix-line">
            <div class="crm2-em-prefix-group">
              <input name="senderPrefix" type="text" class="crm2-em-prefix-in" value="${esc(initPrefix)}" maxlength="40" placeholder="support / 英文名"${allowOverride ? '' : ' readonly'}>
              <span class="crm2-em-at-dom">@<b data-em-dom-preview>${esc(emailDom)}</b></span>
            </div>
            <div class="crm2-em-pchips">${prefixChips}</div>
          </div>
          <input type="hidden" name="agentEnglishName" value="${esc(firstRep)}">
        </div>
      </div>
      <div class="crm2-em-field">
        <div class="crm2-em-lbl-row">
          <span>邮件主题</span>
          <div class="crm2-em-subj-acts">
            <button type="button" class="crm2-btn crm2-btn-xs crm2-em-ai-btn" data-em-ai-subj ${state.emailAiBusy ? 'disabled' : ''} title="按下方所选目标语言翻译邮件主题（单行自然表达，不自动发送）">${langSvg}<span>AI 翻译标题</span></button>
            <button type="button" class="crm2-btn crm2-btn-xs crm2-btn-ghost" data-em-subj-undo hidden>撤销</button>
          </div>
        </div>
        <input name="subject" type="text" class="crm2-input" value="${esc(replySubj)}" maxlength="240" placeholder="${replyThread ? '回复主题' : '例如：Quick update on your order / 支持输入中文后点右侧 AI 翻译标题'}" required>
        <div class="crm2-em-subj-orig" data-em-subj-orig hidden></div>
      </div>
    `;

    const aiLangs = (typeof window.WA_AI_BRIDGE?.getLanguages === 'function' ? window.WA_AI_BRIDGE.getLanguages() : null) || ['英语', '西班牙语 (波多黎各)', '西班牙语 (美国·拉美)', '葡萄牙语', '法语', '德语', '意大利语', '日语', '中文'];
    const baseLangOpts = aiLangs.slice(0, 12);
    const curAiLang = String(state.emailAiLang || '').trim() || '英语';
    const langOpts = baseLangOpts.includes(curAiLang) ? baseLangOpts : [curAiLang, ...baseLangOpts];
    const aiLangSelectHtml = `<select class="crm2-em-ai-lang" data-em-ai-lang aria-label="AI 目标语言" title="选择 AI 译文与润色的目标语言">${langOpts.map((l) => `<option value="${esc(l)}"${l === curAiLang ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
    const effPersonas = typeof window.WA_AI_BRIDGE?.getEffectivePersonas === 'function' ? window.WA_AI_BRIDGE.getEffectivePersonas() : { list: [], defaultId: '' };
    const personaOptsHtml = [
      `<option value="">${effPersonas.list.length ? `跟随团队默认（${esc(effPersonas.list.find((p) => p.id === effPersonas.defaultId)?.name || '默认')}）` : '未配置人设（通用顾问）'}</option>`,
      ...effPersonas.list.map((p) => `<option value="${esc(p.id)}"${state.emailAiPersonaId === p.id ? ' selected' : ''}>${esc(p.name)}</option>`),
      `<option value="none"${state.emailAiPersonaId === 'none' ? ' selected' : ''}>不使用人设</option>`,
    ].join('');

    const aiPanelHtml = `<div class="crm2-em-ai-panel" data-em-ai-panel${state.emailAiPanelOpen ? '' : ' hidden'}>
      <div class="crm2-em-ai-panel-hd">
        <div class="crm2-em-ai-panel-title">${sparkSvg}<strong>邮件 AI 润色 / 撰写助手</strong><span class="crm2-em-ai-badge">与 WhatsApp 共享人设与引擎</span></div>
        <div class="crm2-em-ai-panel-ctrl">
          <select class="crm2-select crm2-em-ai-persona" data-em-ai-persona aria-label="选择 AI 人设">${personaOptsHtml}</select>
          <div class="crm2-em-ai-mode-seg" role="group" aria-label="润色模式">
            <button type="button" class="${state.emailAiMode !== 'options' ? 'active' : ''}" data-em-ai-mode="polish">精修 1 版</button>
            <button type="button" class="${state.emailAiMode === 'options' ? 'active' : ''}" data-em-ai-mode="options">3 套策略方案</button>
          </div>
          <button type="button" class="crm2-btn crm2-btn-xs crm2-btn-ghost" data-em-ai-panel-close aria-label="关闭 AI 面板">×</button>
        </div>
      </div>
      <div class="crm2-em-ai-chips">
        ${EMAIL_AI_CHIPS.map(([lbl, ins]) => `<button type="button" class="crm2-em-ai-chip" data-em-ai-chip="${esc(ins)}">${esc(lbl)}</button>`).join('')}
      </div>
      <div class="crm2-em-ai-cmd-row">
        <input type="text" class="crm2-input crm2-em-ai-ins" data-em-ai-ins value="${esc(state.emailAiInstruction)}" maxlength="300" placeholder="输入给 AI 的润色/写作要求（例如：更礼貌地解释物流时效、提醒满 380 免邮…）">
        <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary" data-em-ai-run ${state.emailAiBusy ? 'disabled' : ''}>${state.emailAiBusy ? '生成中…' : '开始生成'}</button>
      </div>
      <div class="crm2-em-ai-result-host" data-em-ai-result-host></div>
    </div>
    <div class="crm2-em-ai-preview-host" data-em-ai-preview-host hidden></div>`;

    const decoupleBannerHtml = scopeKey === 'inbox-new'
      ? `<div class="crm2-em-decouple-bar" data-em-decouple-bar${isDecoupledInit ? '' : ' hidden'}>
          <span data-em-decouple-text>${isDecoupledInit ? '独立邮箱发信模式：发送时将自动匹配或新建该收件邮箱对应的客户档案，不会错误挂靠其他客户。' : ''}</span>
          ${customerId ? '<button type="button" class="crm2-btn crm2-btn-xs" data-em-clear-picked>取消绑定原客户</button>' : ''}
        </div>`
      : '';

    const knownEmailsJson = JSON.stringify(Array.isArray(pickedEmails) ? pickedEmails : (defaultTo && customerId ? [defaultTo] : []));

    if (compactReply && replyThread) {
      return `<form class="crm2-em-composer" data-em-composer="${esc(scopeKey)}" data-em-cid="${esc(customerId)}" data-em-tid="${esc(replyThread.id)}" data-em-picked-emails="${esc(knownEmailsJson)}">
        ${suppBanner}
        ${noChanWarn}
        <div class="crm2-em-identity-bar">
          <div class="crm2-em-identity-summary">
            <span class="crm2-muted">发件</span>
            <code data-em-identity-addr>${esc(initPrefix)}@${esc(emailDom)}</code>
            <span class="crm2-muted">→ ${esc(defaultTo)}</span>
          </div>
          <div class="crm2-btn-row">
            ${!suppressedInfo && defaultTo ? `<button type="button" class="crm2-btn crm2-btn-xs crm2-btn-ghost" data-em-suppress="${esc(defaultTo)}">标记退订</button>` : ''}
            <button type="button" class="crm2-btn crm2-btn-xs" data-em-toggle-id>${state.emailIdentityOpen ? '收起发件设置' : '切换发件身份 / 主题'}</button>
          </div>
        </div>
        <div class="crm2-em-identity-panel" data-em-identity-panel${state.emailIdentityOpen ? '' : ' hidden'}>
          ${identitySettingsHtml}
        </div>
        ${aiPanelHtml}
        <div class="crm2-em-editor-shell">
          <textarea name="text" class="crm2-textarea crm2-em-textarea" rows="3" placeholder="输入回复正文（Ctrl/Cmd + Enter 发送），支持「话术库」「AI 译文」与「AI 润色」…" required></textarea>
          ${pendingFilesHtml}
          <div class="crm2-em-comp-foot">
            <div class="crm2-em-comp-tools">
              <label class="crm2-btn crm2-btn-sm crm2-em-file-btn" title="最多 ${maxAtt} 个附件，单个 ≤${maxMb}MB">
                ${clipSvg}<span>附件</span>
                <input type="file" data-em-file-input multiple accept=".png,.jpg,.jpeg,.gif,.webp,.pdf,.txt,.csv,.doc,.docx,.xls,.xlsx,.zip" hidden>
              </label>
              <button type="button" class="crm2-btn crm2-btn-sm" data-em-scripts-pick title="从话术库快速搜索并插入高频话术">${scriptSvg}<span>话术库</span></button>
              <span class="crm2-em-tool-sep" aria-hidden="true"></span>
              ${aiLangSelectHtml}
              <button type="button" class="crm2-btn crm2-btn-sm crm2-em-ai-btn" data-em-ai="translate" ${state.emailAiBusy ? 'disabled' : ''}>${langSvg}<span>AI 译文</span></button>
              <button type="button" class="crm2-btn crm2-btn-sm crm2-em-ai-btn is-polish${state.emailAiPanelOpen ? ' active' : ''}" data-em-ai-panel-toggle ${state.emailAiBusy ? 'disabled' : ''}>${sparkSvg}<span>AI 润色</span></button>
              <button type="button" class="crm2-btn crm2-btn-xs crm2-btn-ghost" data-em-ai-undo hidden>撤销还原</button>
            </div>
            <button type="submit" class="crm2-btn crm2-btn-primary" ${state.emailSending || suppressedInfo ? 'disabled' : ''}>${state.emailSending ? '发送中…' : '发送回复'}</button>
          </div>
        </div>
      </form>`;
    }

    return `<form class="crm2-em-composer is-card" data-em-composer="${esc(scopeKey)}" data-em-cid="${esc(customerId || '')}" data-em-tid="${esc(replyThread?.id || '')}" data-em-picked-emails="${esc(knownEmailsJson)}">
      ${suppBanner}
      ${noChanWarn}
      ${decoupleBannerHtml}
      ${identitySettingsHtml}
      <div class="crm2-em-field">
        <div class="crm2-em-lbl-row">
          <span>邮件正文</span>
          <em class="crm2-field-hint">Ctrl/Cmd + Enter 发送 · 1v1 纯文本主收件箱直发</em>
        </div>
        ${aiPanelHtml}
        <div class="crm2-em-editor-shell">
          <textarea name="text" class="crm2-textarea crm2-em-textarea" rows="5" placeholder="输入中文或外文正文，支持「话术库」「AI 译文」与「AI 润色」…" required></textarea>
          ${pendingFilesHtml}
          <div class="crm2-em-comp-foot">
            <div class="crm2-em-comp-tools">
              <label class="crm2-btn crm2-btn-sm crm2-em-file-btn" title="最多 ${maxAtt} 个附件，单个 ≤${maxMb}MB">
                ${clipSvg}<span>添加附件</span>
                <input type="file" data-em-file-input multiple accept=".png,.jpg,.jpeg,.gif,.webp,.pdf,.txt,.csv,.doc,.docx,.xls,.xlsx,.zip" hidden>
              </label>
              <button type="button" class="crm2-btn crm2-btn-sm" data-em-scripts-pick title="从话术库快速搜索并插入高频话术">${scriptSvg}<span>话术库</span></button>
              <span class="crm2-em-tool-sep" aria-hidden="true"></span>
              ${aiLangSelectHtml}
              <button type="button" class="crm2-btn crm2-btn-sm crm2-em-ai-btn" data-em-ai="translate" ${state.emailAiBusy ? 'disabled' : ''}>${langSvg}<span>AI 译文</span></button>
              <button type="button" class="crm2-btn crm2-btn-sm crm2-em-ai-btn is-polish${state.emailAiPanelOpen ? ' active' : ''}" data-em-ai-panel-toggle ${state.emailAiBusy ? 'disabled' : ''}>${sparkSvg}<span>AI 润色</span></button>
              <button type="button" class="crm2-btn crm2-btn-xs crm2-btn-ghost" data-em-ai-undo hidden>撤销还原</button>
              ${!suppressedInfo && defaultTo && scopeKey !== 'inbox-new' ? `<button type="button" class="crm2-btn crm2-btn-sm crm2-btn-ghost" data-em-suppress="${esc(defaultTo)}">标记退订</button>` : ''}
            </div>
            <button type="submit" class="crm2-btn crm2-btn-primary" ${state.emailSending || suppressedInfo ? 'disabled' : ''}>${state.emailSending ? '发送中…' : (replyThread ? '发送回复' : '发送邮件')}</button>
          </div>
        </div>
      </div>
    </form>`;
  }

  function wireEmailAreaEvents(root, { onSent, onReload, maxFiles = 3, maxBytes = 5 * 1024 * 1024 } = {}) {
    if (!root) return;
    root.querySelectorAll('[data-crm2-copy]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        copyText(btn.dataset.crm2Copy, btn.dataset.crm2CopyMsg || `已复制：${btn.dataset.crm2Copy}`);
      });
    });
    root.querySelectorAll('[data-em-toggle-html]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.emToggleHtml;
        if (state.emailHtmlOpenIds.has(id)) state.emailHtmlOpenIds.delete(id);
        else state.emailHtmlOpenIds.add(id);
        onReload({ localOnly: true });
      });
    });
    root.querySelectorAll('[data-em-toggle-trans]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.emToggleTrans;
        if (state.emailHiddenTransIds.has(id)) state.emailHiddenTransIds.delete(id);
        else state.emailHiddenTransIds.add(id);
        onReload({ localOnly: true });
      });
    });
    root.querySelectorAll('[data-em-translate]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const mid = btn.dataset.emTranslate;
        const oldTxt = btn.textContent;
        btn.disabled = true;
        btn.textContent = '翻译中…';
        try {
          const res = await api(`/api/crm/emails/messages/${encodeURIComponent(mid)}/translate`, {
            method: 'POST',
            body: { to: '中文', force: oldTxt === '重译' || oldTxt === '重新翻译' },
          });
          if (res?.ok) {
            state.emailHiddenTransIds.delete(mid);
            showMsg(res.cached ? '已加载缓存译文' : '已翻译标题与正文为中文');
            onReload({ force: true });
          }
        } catch (err) {
          showMsg(err?.message || '翻译失败');
          btn.disabled = false;
          btn.textContent = oldTxt;
        }
      });
    });
    root.querySelectorAll('[data-em-translate-subj]').forEach((btn) => {
      btn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        const tid = btn.dataset.emTranslateSubj;
        const force = btn.dataset.emSubjForce === '1';
        const oldTxt = btn.textContent;
        btn.disabled = true;
        btn.textContent = '译中…';
        try {
          const res = await api(`/api/crm/emails/threads/${encodeURIComponent(tid)}/translate-subject`, {
            method: 'POST',
            body: { to: '中文', force },
          });
          if (res?.ok) {
            const trSubj = String(res.translatedSubject || '').trim();
            if (state.emailThreadDetail?.thread?.id === tid) {
              state.emailThreadDetail.thread.translatedSubject = trSubj;
              state.emailThreadDetail.thread.translatedSubjectLang = res.translatedLang || '中文';
            }
            const hit = state.emailThreads.find((x) => x.id === tid);
            if (hit) {
              hit.translatedSubject = trSubj;
              hit.translatedSubjectLang = res.translatedLang || '中文';
            }
            const profHit = state.profileEmailData?.threads?.find?.((x) => x.id === tid);
            if (profHit) {
              profHit.translatedSubject = trSubj;
              profHit.translatedSubjectLang = res.translatedLang || '中文';
            }
            showMsg(res.cached ? '已加载缓存标题译文' : '邮件标题已译为中文');
            onReload({ force: true });
          }
        } catch (err) {
          showMsg(err?.message || '标题翻译失败');
          btn.disabled = false;
          btn.textContent = oldTxt;
        }
      });
    });
    root.querySelectorAll('[data-em-suppress]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const email = btn.dataset.emSuppress;
        const formEl = btn.closest('form[data-em-composer]');
        const customerId = formEl?.dataset?.emCid || state.emailThreadDetail?.thread?.customerId || state.selectedId || '';
        const threadId = formEl?.dataset?.emTid || state.emailThreadDetail?.thread?.id || '';
        const reason = prompt(`确认将 ${email} 加入退订硬锁（禁止再发送邮件）？可填原因：`, 'customer_requested');
        if (reason === null) return;
        try {
          await api('/api/crm/emails/suppression', { method: 'POST', body: { email, customerId, threadId, suppressed: true, reason: reason.trim() || 'manual_opt_out' } });
          showMsg('已开启邮件退订硬锁');
          onReload({ force: true });
        } catch (err) { showMsg(err?.message || '操作失败'); }
      });
    });
    root.querySelectorAll('[data-em-unsuppress]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const email = btn.dataset.emUnsuppress;
        const storeId = btn.dataset.emStore || '';
        const formEl = btn.closest('form[data-em-composer]');
        const customerId = formEl?.dataset?.emCid || state.emailThreadDetail?.thread?.customerId || state.selectedId || '';
        const threadId = formEl?.dataset?.emTid || state.emailThreadDetail?.thread?.id || '';
        const reason = prompt(`确认解除 ${email} 的退订硬锁？请填写核实原因（写入审计时间线）：`, 'customer_re_opted_in');
        if (reason === null) return;
        try {
          await api('/api/crm/emails/suppression', { method: 'POST', body: { email, customerId, threadId, storeId, suppressed: false, reason: reason.trim() || 'manual_re_enable' } });
          showMsg('已解除邮件退订硬锁');
          onReload({ force: true });
        } catch (err) { showMsg(err?.message || '操作失败'); }
      });
    });

    const form = root.querySelector('form[data-em-composer]');
    if (!form) return;
    const storeSel = form.querySelector('select[name="storeId"]');
    const prefixIn = form.querySelector('input[name="senderPrefix"]');
    const domPreview = form.querySelector('[data-em-dom-preview]');
    const idAddrEl = form.querySelector('[data-em-identity-addr]');
    const toIn = form.querySelector('input[name="toEmail"]');
    const decoupleBar = form.querySelector('[data-em-decouple-bar]');
    const decoupleText = form.querySelector('[data-em-decouple-text]');

    const syncIdentityAddr = () => {
      if (idAddrEl && prefixIn && domPreview) {
        idAddrEl.textContent = `${emailSanitizeLocal(prefixIn.value) || 'support'}@${domPreview.textContent || ''}`;
      }
    };
    form.querySelector('[data-em-toggle-id]')?.addEventListener('click', (ev) => {
      state.emailIdentityOpen = !state.emailIdentityOpen;
      const panel = form.querySelector('[data-em-identity-panel]');
      if (panel) panel.hidden = !state.emailIdentityOpen;
      ev.currentTarget.textContent = state.emailIdentityOpen ? '收起发件设置' : '切换发件身份 / 主题';
    });

    const checkDecoupleState = () => {
      if (form.dataset.emComposer !== 'inbox-new' || !toIn || !decoupleBar) return false;
      const curCid = String(form.dataset.emCid || '').trim();
      const typed = String(toIn.value || '').trim().toLowerCase();
      let known = [];
      try { known = JSON.parse(form.dataset.emPickedEmails || '[]').map((e) => String(e || '').trim().toLowerCase()).filter(Boolean); } catch {}
      const diverged = !curCid || (typed && known.length > 0 && !known.includes(typed));
      decoupleBar.hidden = !diverged;
      if (decoupleText) {
        decoupleText.textContent = !curCid
          ? '独立邮箱发信模式：发送时将自动匹配或新建该收件邮箱对应的客户档案，不会错误挂靠其他客户。'
          : '检测到收件邮箱已修改为新地址：发送时将自动解绑原客户，并归属至该新邮箱对应的客户档案。';
      }
      return diverged;
    };
    toIn?.addEventListener('input', checkDecoupleState);

    storeSel?.addEventListener('change', () => {
      const opt = storeSel.selectedOptions[0];
      if (opt && domPreview) domPreview.textContent = opt.dataset.domain || '';
      syncIdentityAddr();
    });
    form.querySelectorAll('[data-em-pick-prefix]').forEach((chip) => {
      chip.addEventListener('click', () => {
        if (!prefixIn) return;
        prefixIn.value = chip.dataset.emPickPrefix || 'support';
        form.querySelectorAll('[data-em-pick-prefix]').forEach((c) => c.classList.toggle('active', c === chip));
        syncIdentityAddr();
      });
    });
    prefixIn?.addEventListener('input', () => {
      const cur = emailSanitizeLocal(prefixIn.value);
      form.querySelectorAll('[data-em-pick-prefix]').forEach((c) => c.classList.toggle('active', c.dataset.emPickPrefix === cur));
      syncIdentityAddr();
    });

    const taBody = form.querySelector('textarea[name="text"]');
    taBody?.addEventListener('keydown', (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
        ev.preventDefault();
        form.requestSubmit();
      }
    });

    const fileIn = form.querySelector('[data-em-file-input]');
    fileIn?.addEventListener('change', async () => {
      const files = Array.from(fileIn.files || []);
      fileIn.value = '';
      for (const f of files) {
        if (state.emailPendingFiles.length >= maxFiles) {
          showMsg(`单封邮件最多添加 ${maxFiles} 个附件`);
          break;
        }
        if (f.size > maxBytes) {
          showMsg(`附件「${f.name}」超过 ${Math.round(maxBytes / (1024 * 1024))}MB 限制`);
          continue;
        }
        const b64 = await new Promise((resolve, reject) => {
          const r = new FileReader();
          r.onload = () => resolve(String(r.result || '').split(',')[1] || '');
          r.onerror = () => reject(new Error('读取文件失败'));
          r.readAsDataURL(f);
        }).catch(() => '');
        if (!b64) continue;
        state.emailPendingFiles.push({
          filename: f.name,
          contentType: f.type || 'application/octet-stream',
          sizeBytes: f.size,
          contentBase64: b64,
        });
      }
      const box = form.querySelector('.crm2-em-pending-files');
      const renderChips = () => state.emailPendingFiles.map((f, i) => `<span class="crm2-em-pfile">📎 ${esc(f.filename)} <small>${esc(emailFormatBytes(f.sizeBytes))}</small><button type="button" data-em-rm-file="${i}" aria-label="移除附件">×</button></span>`).join('');
      if (box) {
        box.innerHTML = renderChips();
        if (!state.emailPendingFiles.length) box.remove();
      } else if (state.emailPendingFiles.length) {
        const div = document.createElement('div');
        div.className = 'crm2-em-pending-files';
        div.innerHTML = renderChips();
        form.querySelector('.crm2-em-comp-foot')?.before(div);
      }
      form.querySelectorAll('[data-em-rm-file]').forEach((rb) => {
        rb.onclick = () => {
          state.emailPendingFiles.splice(Number(rb.dataset.emRmFile), 1);
          rb.closest('.crm2-em-pfile')?.remove();
        };
      });
    });
    form.querySelectorAll('[data-em-rm-file]').forEach((rb) => {
      rb.addEventListener('click', () => {
        state.emailPendingFiles.splice(Number(rb.dataset.emRmFile), 1);
        rb.closest('.crm2-em-pfile')?.remove();
      });
    });

    // ---- Scripts Library quick-insert button inside Email Composer ----
    form.querySelector('[data-em-scripts-pick]')?.addEventListener('click', (ev) => {
      if (typeof window.WA_SCRIPTS?.openPicker !== 'function') {
        showMsg('话术库模块暂不可用');
        return;
      }
      const curDetail = state.emailThreadDetail;
      const curCustName = curDetail?.customerSummary?.displayName || curDetail?.customerSummary?.name || curDetail?.thread?.customerName || state.emailNewTarget?.name || '';
      const curStoreDom = curDetail?.thread?.storeDomain || storeSel?.selectedOptions?.[0]?.dataset?.domain || '';
      const repEn = form.querySelector('input[name="agentEnglishName"]')?.value || emailAgentRepNames()[0] || '';
      window.WA_SCRIPTS.openPicker({
        mode: 'email',
        anchorEl: ev.currentTarget,
        customerName: curCustName,
        repName: repEn,
        storeName: curStoreDom,
        onInsert: (text) => {
          if (!taBody) return;
          const cur = taBody.value;
          taBody.value = cur.trim() ? `${cur.trimEnd()}\n\n${text}` : text;
          taBody.focus();
          showMsg('已插入话术至邮件正文');
        },
      });
    });

    // ---- Email-native AI Translate & AI Polish (aligned 100% with WhatsApp AI engine via WA_AI_BRIDGE) ----
    const aiLangSel = form.querySelector('[data-em-ai-lang]');
    const aiPanel = form.querySelector('[data-em-ai-panel]');
    const aiPersonaSel = form.querySelector('[data-em-ai-persona]');
    const aiInsIn = form.querySelector('[data-em-ai-ins]');
    const aiRunBtn = form.querySelector('[data-em-ai-run]');
    const aiResultHost = form.querySelector('[data-em-ai-result-host]');
    const aiPreviewHost = form.querySelector('[data-em-ai-preview-host]');
    const aiUndoBtn = form.querySelector('[data-em-ai-undo]');
    const aiToggleBtn = form.querySelector('[data-em-ai-panel-toggle]');
    const subjectIn = form.querySelector('input[name="subject"]');
    const aiSubjBtn = form.querySelector('[data-em-ai-subj]');
    const aiSubjUndoBtn = form.querySelector('[data-em-subj-undo]');
    const aiSubjOrigEl = form.querySelector('[data-em-subj-orig]');

    const cleanOutboundSubject = (raw) => String(raw || '')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .replace(/^["'“”「」『』]+|["'“”「」『』]+$/g, '')
      .trim()
      .replace(/^(?:subject|主题|标题)\s*[:：]\s*/i, '')
      .trim()
      .replace(/^["'“”「」『』]+|["'“”「」『』]+$/g, '')
      .trim()
      .slice(0, 240);

    const applyAiSubject = (newSubj, origSubj = '', toastLabel = '') => {
      if (!subjectIn || !newSubj) return;
      const prev = origSubj || subjectIn.value;
      state.emailAiUndoSubject = prev;
      subjectIn.value = newSubj;
      if (aiSubjUndoBtn) aiSubjUndoBtn.hidden = false;
      if (aiSubjOrigEl) {
        aiSubjOrigEl.textContent = prev ? `原主题：${prev}` : '';
        aiSubjOrigEl.hidden = !prev;
      }
      if (toastLabel) showMsg(toastLabel);
    };

    const applyAiTextToBody = (newText, toastLabel = '已填入邮件正文，可随时点「撤销还原」') => {
      if (!taBody || !newText) return;
      state.emailAiUndoDraft = taBody.value;
      taBody.value = newText;
      if (aiUndoBtn) aiUndoBtn.hidden = false;
      taBody.focus();
      if (toastLabel) showMsg(toastLabel);
    };

    aiSubjUndoBtn?.addEventListener('click', () => {
      if (!subjectIn) return;
      subjectIn.value = state.emailAiUndoSubject || '';
      state.emailAiUndoSubject = '';
      aiSubjUndoBtn.hidden = true;
      if (aiSubjOrigEl) { aiSubjOrigEl.textContent = ''; aiSubjOrigEl.hidden = true; }
      subjectIn.focus();
      showMsg('已还原原邮件主题');
    });

    aiUndoBtn?.addEventListener('click', () => {
      if (!taBody) return;
      taBody.value = state.emailAiUndoDraft || '';
      state.emailAiUndoDraft = '';
      aiUndoBtn.hidden = true;
      taBody.focus();
      showMsg('已还原为修改前原稿');
    });

    aiLangSel?.addEventListener('change', () => {
      state.emailAiLang = aiLangSel.value || '英语';
    });
    aiPersonaSel?.addEventListener('change', () => {
      state.emailAiPersonaId = aiPersonaSel.value || '';
    });
    aiInsIn?.addEventListener('input', () => {
      state.emailAiInstruction = aiInsIn.value;
    });
    aiInsIn?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.isComposing) {
        ev.preventDefault();
        aiRunBtn?.click();
      }
    });

    const renderEmailAiResult = () => {
      const res = state.emailAiResult;
      if (!res) {
        if (aiResultHost) aiResultHost.innerHTML = '';
        if (aiPreviewHost) { aiPreviewHost.innerHTML = ''; aiPreviewHost.hidden = true; }
        return;
      }
      if (res.kind === 'translate' && aiPreviewHost) {
        const hasSubj = Boolean(res.subjectText);
        aiPreviewHost.hidden = false;
        aiPreviewHost.innerHTML = `
          <div class="crm2-em-ai-trans-card">
            <div class="crm2-em-ai-trans-hd">
              <span>AI 译文预览（目标语：<strong>${esc(res.targetLang)}</strong> · 已结合上下文与区域习惯）</span>
              <div class="crm2-btn-row">
                ${hasSubj
                  ? `<button type="button" class="crm2-btn crm2-btn-xs crm2-btn-primary" data-em-ai-apply-both>一键替换标题与正文</button>
                     <button type="button" class="crm2-btn crm2-btn-xs" data-em-ai-apply-trans>仅替换正文</button>
                     <button type="button" class="crm2-btn crm2-btn-xs" data-em-ai-apply-subj>仅替换标题</button>`
                  : '<button type="button" class="crm2-btn crm2-btn-xs crm2-btn-primary" data-em-ai-apply-trans>一键替换正文</button>'}
                <button type="button" class="crm2-btn crm2-btn-xs" data-em-ai-copy-trans>复制</button>
                <button type="button" class="crm2-btn crm2-btn-xs crm2-btn-ghost" data-em-ai-dismiss>收起</button>
              </div>
            </div>
            ${hasSubj ? `<div class="crm2-em-ai-trans-subj"><span class="crm2-em-trans-subj-lbl">标题译文</span><strong>${esc(res.subjectText)}</strong></div>` : ''}
            <div class="crm2-em-ai-trans-text">${esc(res.text)}</div>
          </div>`;
        aiPreviewHost.querySelector('[data-em-ai-apply-both]')?.addEventListener('click', () => {
          applyAiSubject(res.subjectText, res.origSubject || '');
          applyAiTextToBody(res.text, `已同步替换 ${res.targetLang} 标题与正文，核对后发送`);
          state.emailAiResult = null;
          renderEmailAiResult();
        });
        aiPreviewHost.querySelector('[data-em-ai-apply-subj]')?.addEventListener('click', () => {
          applyAiSubject(res.subjectText, res.origSubject || '', `已替换为 ${res.targetLang} 邮件主题`);
        });
        aiPreviewHost.querySelector('[data-em-ai-apply-trans]')?.addEventListener('click', () => {
          applyAiTextToBody(res.text, `已替换为 ${res.targetLang} 译文，核对后发送`);
          state.emailAiResult = null;
          renderEmailAiResult();
        });
        aiPreviewHost.querySelector('[data-em-ai-copy-trans]')?.addEventListener('click', () => copyText(hasSubj ? `${res.subjectText}\n\n${res.text}` : res.text));
        aiPreviewHost.querySelector('[data-em-ai-dismiss]')?.addEventListener('click', () => {
          state.emailAiResult = null;
          renderEmailAiResult();
        });
        return;
      }
      if (!aiResultHost) return;
      if (aiPreviewHost) { aiPreviewHost.innerHTML = ''; aiPreviewHost.hidden = true; }
      const opts = Array.isArray(res.options) && res.options.length
        ? res.options
        : [{ label: '精修方案', text: res.text, preview: res.preview || '' }];
      const idx = Math.min(Math.max(0, Number(res.activeOpt) || 0), opts.length - 1);
      const cur = opts[idx];
      const tabsHtml = opts.length > 1
        ? `<div class="crm2-em-ai-opt-tabs">${opts.map((o, i) => `<button type="button" class="crm2-em-ai-opt-tab${i === idx ? ' active' : ''}" data-em-ai-opt="${i}">方案 ${i + 1}${o.label ? ` · ${esc(o.label)}` : ''}</button>`).join('')}</div>`
        : '';
      aiResultHost.innerHTML = `
        <div class="crm2-em-ai-out">
          ${res.analysis ? `<div class="crm2-em-ai-analysis"><strong>局势与写作策略：</strong>${esc(res.analysis)}</div>` : ''}
          ${tabsHtml}
          <div class="crm2-em-ai-out-grid">
            <div class="crm2-em-ai-out-col">
              <div class="crm2-em-ai-out-lbl">邮件正文（${esc(res.targetLang)}）</div>
              <div class="crm2-em-ai-out-txt">${esc(cur.text)}</div>
            </div>
            ${cur.preview ? `<div class="crm2-em-ai-out-col is-cn">
              <div class="crm2-em-ai-out-lbl">中文含义核对</div>
              <div class="crm2-em-ai-out-txt">${esc(cur.preview)}</div>
            </div>` : ''}
          </div>
          <div class="crm2-em-ai-out-acts">
            <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary" data-em-ai-apply-opt>一键填入邮件正文</button>
            <button type="button" class="crm2-btn crm2-btn-sm" data-em-ai-copy-opt>复制正文</button>
            <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-ghost" data-em-ai-clear-out>清空结果</button>
          </div>
        </div>`;
      aiResultHost.querySelectorAll('[data-em-ai-opt]').forEach((b) => {
        b.addEventListener('click', () => {
          res.activeOpt = Number(b.dataset.emAiOpt) || 0;
          renderEmailAiResult();
        });
      });
      aiResultHost.querySelector('[data-em-ai-apply-opt]')?.addEventListener('click', () => {
        applyAiTextToBody(cur.text, '已填入 AI 润色正文，可随时点「撤销还原」');
      });
      aiResultHost.querySelector('[data-em-ai-copy-opt]')?.addEventListener('click', () => copyText(cur.text));
      aiResultHost.querySelector('[data-em-ai-clear-out]')?.addEventListener('click', () => {
        state.emailAiResult = null;
        renderEmailAiResult();
      });
    };

    aiToggleBtn?.addEventListener('click', () => {
      state.emailAiPanelOpen = !state.emailAiPanelOpen;
      if (aiPanel) aiPanel.hidden = !state.emailAiPanelOpen;
      aiToggleBtn.classList.toggle('active', state.emailAiPanelOpen);
      if (state.emailAiPanelOpen) {
        if (!state.emailAiInstruction) {
          const hasDraft = Boolean(String(taBody?.value || '').trim());
          state.emailAiInstruction = hasDraft ? EMAIL_AI_CHIPS[0][1] : '结合历史往来邮件与客户档案，写一封自然真诚的跟进回复邮件';
          if (aiInsIn) aiInsIn.value = state.emailAiInstruction;
        }
        aiInsIn?.focus();
      }
    });
    form.querySelector('[data-em-ai-panel-close]')?.addEventListener('click', () => {
      state.emailAiPanelOpen = false;
      if (aiPanel) aiPanel.hidden = true;
      aiToggleBtn?.classList.remove('active');
    });
    form.querySelectorAll('[data-em-ai-mode]').forEach((mb) => {
      mb.addEventListener('click', () => {
        state.emailAiMode = mb.dataset.emAiMode === 'options' ? 'options' : 'polish';
        form.querySelectorAll('[data-em-ai-mode]').forEach((x) => x.classList.toggle('active', x === mb));
      });
    });
    form.querySelectorAll('[data-em-ai-chip]').forEach((cb) => {
      cb.addEventListener('click', () => {
        state.emailAiInstruction = cb.dataset.emAiChip || '';
        if (aiInsIn) aiInsIn.value = state.emailAiInstruction;
        aiRunBtn?.click();
      });
    });

    const getEmailAiRuntimeContext = () => {
      const activeDetail = (form.dataset.emTid && state.emailThreadDetail?.thread?.id === form.dataset.emTid)
        ? state.emailThreadDetail
        : null;
      const summary = activeDetail?.customerSummary || state.detail || null;
      const thread = activeDetail?.thread || null;
      const context = emailBuildThreadContext(activeDetail);
      const notes = emailBuildCustomerNotes(summary, thread);
      const repName = String(form.querySelector('input[name="agentEnglishName"]')?.value || '').trim()
        || String(prefixIn?.value || '').trim()
        || emailAgentRepNames()[0] || '';
      const customerId = form.dataset.emCid || thread?.customerId || '';
      return { context, notes, repName, customerId };
    };

    aiRunBtn?.addEventListener('click', async () => {
      const rawDraft = String(taBody?.value || '').trim();
      const ins = String(aiInsIn?.value || '').trim();
      const count = (!rawDraft || state.emailAiMode === 'options') ? 3 : 1;
      if (!ins && !rawDraft) { showMsg('请先输入润色要求或点选上方快捷指令'); return; }
      const targetLang = aiLangSel?.value || state.emailAiLang || '英语';
      const finalIns = ins || EMAIL_AI_CHIPS[0][1];
      const { context, notes, repName, customerId } = getEmailAiRuntimeContext();
      state.emailAiBusy = true;
      aiRunBtn.disabled = true;
      aiRunBtn.textContent = count === 3 ? '生成 3 方案中…' : 'AI 润色中…';
      try {
        let res = null;
        if (typeof window.WA_AI_BRIDGE?.runRewrite === 'function') {
          if (!window.WA_AI_BRIDGE.isConfigured()) throw new Error('AI 服务尚未配置，请联系运维在 /tech/ai 配置');
          if (!window.WA_AI_BRIDGE.isCapEnabled('reply.rewrite')) throw new Error('「AI 改写/润色」已在运维中心停用');
          res = await window.WA_AI_BRIDGE.runRewrite({
            text: rawDraft,
            to: targetLang,
            instruction: finalIns,
            personaId: aiPersonaSel?.value || state.emailAiPersonaId || '',
            repName,
            context,
            notes,
            count,
            customerId,
            channel: 'email',
          });
          if (!res?.ok) throw new Error('AI 润色暂未返回有效结果，请重试');
        } else {
          res = await api('/api/ai/rewrite', {
            method: 'POST',
            body: {
              text: rawDraft,
              to: targetLang,
              instruction: finalIns,
              previewLanguage: '中文',
              count,
              context,
              notes,
              channel: 'email',
            },
          });
        }
        state.emailAiResult = {
          kind: count === 3 ? 'options' : 'polish',
          text: String(res.text || '').trim(),
          preview: String(res.preview || '').trim(),
          options: Array.isArray(res.options) ? res.options : null,
          analysis: String(res.analysis || '').trim(),
          activeOpt: 0,
          targetLang,
        };
        renderEmailAiResult();
      } catch (err) {
        showMsg(err?.message || 'AI 润色暂不可用');
      } finally {
        state.emailAiBusy = false;
        aiRunBtn.disabled = false;
        aiRunBtn.textContent = '开始生成';
      }
    });

    const translateEmailOutboundChunk = async (text, targetLang, channel, { context, customerId }) => {
      if (typeof window.WA_AI_BRIDGE?.runReply === 'function') {
        if (!window.WA_AI_BRIDGE.isConfigured()) throw new Error('AI 服务尚未配置，请联系运维在 /tech/ai 配置');
        if (!window.WA_AI_BRIDGE.isCapEnabled('translate.outbound')) throw new Error('「发送前翻译」已在运维中心停用');
        const r = await window.WA_AI_BRIDGE.runReply({ text, to: targetLang, context, customerId, channel });
        if (!r?.ok) throw new Error('未能获取译文，请稍后重试');
        return String(r.text || '').trim();
      }
      const r = await api('/api/ai/reply', { method: 'POST', body: { text, to: targetLang, context, channel } });
      return String(r?.text || '').trim();
    };

    aiSubjBtn?.addEventListener('click', async () => {
      const rawSubj = String(subjectIn?.value || '').trim();
      if (!rawSubj) { showMsg('请先输入邮件主题'); subjectIn?.focus(); return; }
      const targetLang = aiLangSel?.value || state.emailAiLang || '英语';
      const { context, customerId } = getEmailAiRuntimeContext();
      const oldHtml = aiSubjBtn.innerHTML;
      state.emailAiBusy = true;
      aiSubjBtn.disabled = true;
      aiSubjBtn.textContent = '翻译中…';
      try {
        const nextSubj = cleanOutboundSubject(await translateEmailOutboundChunk(rawSubj, targetLang, 'email-subject', { context, customerId }));
        if (nextSubj) {
          applyAiSubject(nextSubj, rawSubj, `邮件主题已译为 ${targetLang}，核对后发送（可点撤销还原）`);
        }
      } catch (err) {
        showMsg(err?.message || '邮件主题 AI 翻译暂不可用');
      } finally {
        state.emailAiBusy = false;
        aiSubjBtn.disabled = false;
        aiSubjBtn.innerHTML = oldHtml;
      }
    });

    form.querySelectorAll('[data-em-ai="translate"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const raw = String(taBody?.value || '').trim();
        if (!raw) { showMsg('请先输入邮件正文草稿'); return; }
        const targetLang = aiLangSel?.value || state.emailAiLang || '英语';
        const rawSubj = String(subjectIn?.value || '').trim();
        const shouldCoTranslateSubj = Boolean(rawSubj && /[\u4e00-\u9fff]/.test(rawSubj) && !/中文|chinese/i.test(targetLang));
        const { context, customerId } = getEmailAiRuntimeContext();
        const oldHtml = btn.innerHTML;
        state.emailAiBusy = true;
        btn.disabled = true;
        btn.textContent = shouldCoTranslateSubj ? '翻译标题与正文…' : '翻译中…';
        try {
          const [nextTxt, rawNextSubj] = await Promise.all([
            translateEmailOutboundChunk(raw, targetLang, 'email', { context, customerId }),
            shouldCoTranslateSubj
              ? translateEmailOutboundChunk(rawSubj, targetLang, 'email-subject', { context, customerId }).catch(() => '')
              : Promise.resolve(''),
          ]);
          const nextSubj = rawNextSubj ? cleanOutboundSubject(rawNextSubj) : '';
          if (nextTxt) {
            state.emailAiResult = {
              kind: 'translate',
              text: nextTxt,
              subjectText: nextSubj && nextSubj !== rawSubj ? nextSubj : '',
              origSubject: rawSubj,
              targetLang,
            };
            renderEmailAiResult();
          }
        } catch (err) {
          showMsg(err?.message || 'AI 译文暂不可用');
        } finally {
          state.emailAiBusy = false;
          btn.disabled = false;
          btn.innerHTML = oldHtml;
        }
      });
    });

    renderEmailAiResult();

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (state.emailSending) return;
      const rawCid = String(form.dataset.emCid || '').trim();
      const tid = form.dataset.emTid || '';
      const fd = new FormData(form);
      const rawToEmail = String(fd.get('toEmail') || '').trim();
      const storeId = String(fd.get('storeId') || '').trim();
      const senderPrefix = emailSanitizeLocal(fd.get('senderPrefix') || '');
      const agentEnglishName = String(fd.get('agentEnglishName') || '').trim();
      const subject = String(fd.get('subject') || '').trim();
      const text = String(fd.get('text') || '').trim();
      const hasBoundTarget = Boolean(rawCid || tid);
      const maskedBoundSend = Boolean(isPiiMasked() && hasBoundTarget && (!rawToEmail || rawToEmail.includes('***')));
      const toEmail = maskedBoundSend ? '' : rawToEmail;
      if ((!toEmail && !maskedBoundSend) || !subject || !text) { showMsg('请完整填写收件人、主题与正文'); return; }
      if (!storeId) { showMsg('请选择发件店铺域名'); return; }

      const shouldResolveByEmail = !tid && !maskedBoundSend && form.dataset.emComposer === 'inbox-new' && checkDecoupleState();
      const targetCid = shouldResolveByEmail || !rawCid ? '__resolve__' : rawCid;

      state.emailSending = true;
      const subBtn = form.querySelector('button[type="submit"]');
      if (subBtn) { subBtn.disabled = true; subBtn.textContent = '发送中…'; }
      try {
        const res = await api(`/api/crm/customers/${encodeURIComponent(targetCid)}/emails/send`, {
          method: 'POST',
          body: {
            threadId: tid || undefined,
            resolveByEmail: shouldResolveByEmail || !rawCid ? true : undefined,
            toEmail,
            storeId,
            senderPrefix: senderPrefix || undefined,
            agentEnglishName: agentEnglishName || undefined,
            subject,
            text,
            attachments: state.emailPendingFiles,
          },
        });
        if (res?.ok) {
          state.emailPendingFiles = [];
          showMsg(`邮件已发出（${res.sender?.address || storeId}）`);
          await onSent(res);
        }
      } catch (err) {
        showMsg(err?.message || '邮件发送失败');
      } finally {
        state.emailSending = false;
        if (subBtn) { subBtn.disabled = false; subBtn.textContent = tid ? '发送回复' : '发送邮件'; }
      }
    });
  }

  function renderProfileEmailPanel() {
    const host = document.getElementById('crm2-profile-email-host');
    if (!host) return;
    const cid = host.dataset.crm2EmailCid;
    if (state.profileEmailLoading) {
      host.innerHTML = '<div class="crm2-em-loading">正在加载邮件往来…</div>';
      return;
    }
    const d = state.profileEmailData;
    if (!d || state.profileEmailCustomerId !== cid) {
      host.innerHTML = '<div class="crm2-em-loading">等待加载…</div>';
      return;
    }
    if (d.error) {
      host.innerHTML = `<div class="crm2-card"><div class="crm2-em-err-bar">${esc(d.error)}</div><button type="button" class="crm2-btn crm2-btn-sm" data-em-prof-reload>重试</button></div>`;
      host.querySelector('[data-em-prof-reload]')?.addEventListener('click', () => ensureProfileEmailLoaded(cid, { force: true }));
      return;
    }
    const threads = d.threads || [];
    const activeThread = state.profileEmailThreadId === '__new__'
      ? null
      : (threads.find((t) => t.id === state.profileEmailThreadId) || threads[0] || null);
    const defaultTo = activeThread?.customerEmail || d.primaryEmail || d.emails?.[0] || '';
    const activeSup = (d.suppressions || []).find((s) => s.email === String(defaultTo).toLowerCase()) || null;

    const threadTabsHtml = threads.length
      ? `<div class="crm2-em-thread-bar">
          ${threads.map((t) => `<button type="button" class="crm2-em-tchip${activeThread?.id === t.id ? ' active' : ''}" data-em-pick-thread="${esc(t.id)}" title="${esc(t.translatedSubject ? `${t.subject}\n译：${t.translatedSubject}` : (t.subject || ''))}">
            <span>${esc(t.subject || '(无主题)')}</span>
            <small>${t.messageCount}</small>
            ${t.awaitingReply ? '<i class="crm2-em-dot" title="待回复"></i>' : ''}
          </button>`).join('')}
          <button type="button" class="crm2-btn crm2-btn-xs${!activeThread ? ' crm2-btn-primary' : ''}" data-em-pick-thread="__new__">+ 新主题邮件</button>
          <button type="button" class="crm2-btn crm2-btn-xs crm2-btn-ghost" data-em-prof-reload>刷新</button>
        </div>`
      : `<div class="crm2-em-thread-bar"><span class="crm2-muted">暂无历史邮件往来，可直接在下方发起第一封 1v1 邮件。</span><button type="button" class="crm2-btn crm2-btn-xs crm2-btn-ghost" data-em-prof-reload>刷新</button></div>`;

    const activeCanTrSubj = Boolean(activeThread?.subject && !/^\((?:no subject|无主题)\)$/i.test(String(activeThread.subject).trim()));
    const msgsHtml = activeThread
      ? `<div class="crm2-em-thread-head" style="padding:0 0 10px;margin-bottom:12px">
          <div class="crm2-em-thread-head-main">
            <div class="crm2-em-subj-line">
              <h4>${esc(activeThread.subject)}</h4>
              ${activeCanTrSubj ? `<button type="button" class="crm2-btn crm2-btn-xs crm2-em-subj-tr-btn" data-em-translate-subj="${esc(activeThread.id)}" data-em-subj-force="${activeThread.translatedSubject ? '1' : '0'}" title="使用 AI 将该邮件主题译为中文（自动缓存）">${activeThread.translatedSubject ? '重译标题' : '译标题'}</button>` : ''}
            </div>
            ${activeThread.translatedSubject ? `<div class="crm2-em-subj-trans" data-em-subj-trans-line><span class="crm2-em-subj-trans-tag">译</span><span>${esc(activeThread.translatedSubject)}</span></div>` : ''}
            <div class="crm2-em-route-strip">
              <span class="crm2-store-tag">${esc(activeThread.storeId)} · ${esc(activeThread.storeDomain)}</span>
              <span>往来邮箱：<code>${esc(activeThread.customerEmail)}</code></span>
              <span>${activeThread.messageCount} 封往来</span>
            </div>
          </div>
          <div class="crm2-btn-row">
            ${!(isSupervisorOrAdmin() && state.user?.role === 'supervisor') ? `<button type="button" class="crm2-btn crm2-btn-xs crm2-btn-bc" data-em-prof-bc="${esc(cid)}" title="将该客户挂入群发队列">挂入群发</button>` : ''}
            ${!(isSupervisorOrAdmin() && state.user?.role === 'supervisor') ? `<button type="button" class="crm2-btn crm2-btn-xs${activeThread.awaitingReply ? ' crm2-btn-await-clear' : ''}" data-em-toggle-awaiting="${esc(activeThread.id)}" data-em-awaiting="${activeThread.awaitingReply ? '0' : '1'}">${activeThread.awaitingReply ? '取消待回复' : '标为待回复'}</button>` : ''}
            <button type="button" class="crm2-btn crm2-btn-xs" data-em-toggle-read="${esc(activeThread.id)}" data-em-unread="${activeThread.unreadCount > 0 ? '0' : '1'}">${activeThread.unreadCount > 0 ? '标为已读' : '标为未读'}</button>
          </div>
        </div>
        <div class="crm2-em-msgs" style="margin-bottom:12px">${(activeThread.messages || []).map((m) => emailMessageCardHTML(m, state.detail || { id: cid, primaryEmail: activeThread.customerEmail, primaryPhone: activeThread.customerPhone, waAvatarChat: activeThread.waAvatarChat || '' })).join('')}</div>`
      : '';

    host.innerHTML = `<div class="crm2-card crm2-em-card">
      ${threadTabsHtml}
      ${msgsHtml}
      ${emailComposerHTML({
        customerId: cid,
        toEmails: d.emails || [],
        defaultTo,
        channels: d.availableChannels || [],
        defaultStoreId: d.defaultStoreId || '',
        globalPolicy: d.globalPolicy || null,
        replyThread: activeThread,
        suppressedInfo: activeSup,
        scopeKey: 'profile',
        compactReply: Boolean(activeThread),
      })}
    </div>`;

    host.querySelector('[data-em-prof-reload]')?.addEventListener('click', () => ensureProfileEmailLoaded(cid, { force: true }));
    host.querySelectorAll('[data-em-pick-thread]').forEach((b) => {
      b.addEventListener('click', () => {
        state.profileEmailThreadId = b.dataset.emPickThread;
        state.emailPendingFiles = [];
        state.emailAiResult = null;
        state.emailAiUndoDraft = '';
        state.emailAiUndoSubject = '';
        renderProfileEmailPanel();
      });
    });
    host.querySelector('[data-em-prof-bc]')?.addEventListener('click', () => {
      enqueueCustomersToBroadcast({
        customerIds: [cid],
        label: state.detail?.name || activeThread?.customerEmail || '该客户',
        sourceEntry: 'email_thread',
      });
    });
    host.querySelector('[data-em-toggle-awaiting]')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const nextAwaiting = btn.dataset.emAwaiting === '1';
      try {
        await api(`/api/crm/emails/threads/${encodeURIComponent(btn.dataset.emToggleAwaiting)}/awaiting`, {
          method: 'POST',
          body: { awaiting: nextAwaiting },
        });
        showMsg(nextAwaiting ? '已标记为待回复' : '已取消待回复，关联邮件待办已清除');
        await Promise.all([
          ensureProfileEmailLoaded(cid, { force: true }),
          loadEmailThreads({ silent: true }),
          loadTodos(),
          loadCustomers(false),
        ]);
      } catch (err) { showMsg(err?.message || '更新待回复状态失败'); }
    });
    host.querySelector('[data-em-toggle-read]')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      try {
        await api(`/api/crm/emails/threads/${encodeURIComponent(btn.dataset.emToggleRead)}/read`, {
          method: 'POST',
          body: { unread: btn.dataset.emUnread === '1' },
        });
        await ensureProfileEmailLoaded(cid, { force: true });
        loadEmailThreads({ silent: true });
      } catch (err) { showMsg(err?.message || '更新已读状态失败'); }
    });
    wireEmailAreaEvents(host, {
      maxFiles: Number(d.globalPolicy?.maxAttachments || 3),
      maxBytes: Number(d.globalPolicy?.maxAttachmentBytes || 5 * 1024 * 1024),
      onReload: ({ localOnly = false } = {}) => {
        if (localOnly) renderProfileEmailPanel();
        else ensureProfileEmailLoaded(cid, { force: true });
      },
      onSent: async (res) => {
        state.profileEmailThreadId = res?.thread?.id || state.profileEmailThreadId;
        await Promise.all([
          ensureProfileEmailLoaded(cid, { force: true }),
          loadEmailThreads({ silent: true }),
          loadTodos(),
          loadCustomers(false),
        ]);
        requestAnimationFrame(() => {
          const lastMsg = document.querySelector('#crm2-profile-email-host .crm2-em-msg:last-child');
          if (lastMsg) lastMsg.scrollIntoView({ block: 'nearest' });
        });
      },
    });
  }

  function renderEmailContextPane(summary, thread) {
    if (!summary && !thread) return '';
    const name = summary?.displayName || summary?.name || thread?.customerName || thread?.customerEmail || '未命名客户';
    const tier = normTier(summary?.tier || thread?.customerTier || 'D');
    const phone = summary?.primaryPhone || thread?.customerPhone || '';
    const email = summary?.primaryEmail || thread?.customerEmail || '';
    const initCh = String(name).trim().slice(0, 1).toUpperCase() || '?';
    const stores = Array.isArray(summary?.stores) && summary.stores.length
      ? summary.stores
      : (thread?.storeId ? [{ storeId: thread.storeId, storeDomain: thread.storeDomain }] : []);
    const autoMailHtml = renderAutoEmailSummaryHtml(summary?.autoEmailSummary)
      || (summary?.latestAbandoned?.recoveryMail ? renderRecoveryMailStripHtml(summary.latestAbandoned.recoveryMail) : '')
      || '<div class="crm2-muted">暂无独立站自动挽回/提醒追踪记录</div>';
    const lastContact = summary?.lastContactAt
      ? `${summary.lastContactBy || '客服'} · ${summary.lastContactChannel || '跟进'} · ${fmtRelShort(summary.lastContactAt)}`
      : '暂无人工跟进记录';
    const cid = summary?.id || thread?.customerId || '';

    return `<aside class="crm2-em-ctx" data-crm2-em-ctx aria-label="客户上下文">
      <div class="crm2-em-ctx-head">
        ${emailAvatarHtml(name, email, { size: 42, customer: summary || { id: cid, primaryEmail: email, primaryPhone: thread?.customerPhone, waAvatarChat: thread?.waAvatarChat || '' }, allowPhoneLookup: true })}
        <div class="crm2-em-ctx-name">
          <div style="display:flex;align-items:center;gap:6px">
            ${rankBadgeHtml(tier, 'xs')}
            <strong>${esc(name)}</strong>
          </div>
          ${namePartsHtml(summary || { name }, 'email')}
          <div class="crm2-muted">${esc(CUST_STATUS_ZH[summary?.customerStatus] || '客户档案')}</div>
        </div>
      </div>

      <div class="crm2-em-ctx-kpis">
        <div class="crm2-em-ctx-kpi is-blue">
          <span>累计成交</span>
          <strong>${Number(summary?.paidCount) || 0} 单</strong>
        </div>
        <div class="crm2-em-ctx-kpi is-green">
          <span>成交金额</span>
          <strong>$${esc(summary?.totalSpent || '0.00')}</strong>
        </div>
        <div class="crm2-em-ctx-kpi is-teal">
          <span>在途 / 异常</span>
          <strong>${Number(summary?.inTransitOrExceptionCount) || 0} 件</strong>
        </div>
        <div class="crm2-em-ctx-kpi is-amber">
          <span>待转化弃单</span>
          <strong>${Number(summary?.activeAbandonedCount) || 0} 笔</strong>
        </div>
      </div>

      <div class="crm2-em-ctx-sec">
        <h5>联系方式</h5>
        <div class="crm2-em-ctx-kv">
          <span>邮箱：${esc(email || '—')}</span>
          ${email && !isPiiMasked() ? `<button type="button" class="crm2-btn crm2-btn-xs crm2-btn-ghost" data-crm2-copy="${esc(email)}">复制</button>` : ''}
        </div>
        <div class="crm2-em-ctx-kv">
          <span>手机：${esc(phone || '无手机号')}</span>
          ${phone && !isPiiMasked() ? `<button type="button" class="crm2-btn crm2-btn-xs crm2-btn-ghost" data-crm2-copy="${esc(phone)}">复制</button>` : ''}
        </div>
      </div>

      <div class="crm2-em-ctx-sec">
        <h5>涉及店铺与最近跟进</h5>
        <div class="crm2-row-tags">
          ${stores.map((s) => `<span class="crm2-store-tag">${esc(s.storeId)}${s.mediaBuyerLabel && s.mediaBuyerLabel !== s.storeId ? ` · ${esc(s.mediaBuyerLabel)}` : ''}</span>`).join('') || '<span class="crm2-muted">—</span>'}
        </div>
        <div class="crm2-muted">${esc(lastContact)}</div>
      </div>

      <div class="crm2-em-ctx-sec">
        <h5>独立站自动邮件状态（不含正文）</h5>
        ${autoMailHtml}
      </div>

      ${(summary?.tags || []).length ? `<div class="crm2-em-ctx-sec">
        <h5>客户标签</h5>
        <div class="crm2-row-tags">${summary.tags.map((tg) => `<span class="crm2-tag-chip">${esc(tg)}</span>`).join('')}</div>
      </div>` : ''}

      <div class="crm2-em-ctx-actions">
        ${cid ? `<button type="button" class="crm2-btn crm2-btn-primary" data-em-open-profile="${esc(cid)}">打开完整客户档案</button>` : ''}
        ${cid && Number(summary?.paidCount) > 0 ? `<button type="button" class="crm2-btn crm2-btn-poster" data-em-open-poster="${esc(cid)}">生成订单履约图</button>` : ''}
        ${phone && state.user?.role === 'agent' ? `<button type="button" class="crm2-btn crm2-btn-green" data-em-ctx-wa="${esc(phone)}" data-em-ctx-cid="${esc(cid || '')}" data-em-ctx-name="${esc(name)}">切换发 WhatsApp</button>` : ''}
      </div>
    </aside>`;
  }

  let emCtxDismissWired = false;
  function closeEmailThreadContextMenu() {
    document.querySelectorAll('.crm2-em-ctx-menu').forEach((el) => el.remove());
  }
  function ensureEmailCtxDismissWired() {
    if (emCtxDismissWired) return;
    emCtxDismissWired = true;
    document.addEventListener('click', (e) => {
      if (!e.target?.closest?.('.crm2-em-ctx-menu') && !e.target?.closest?.('[data-em-row-menu]')) {
        closeEmailThreadContextMenu();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeEmailThreadContextMenu();
    });
    window.addEventListener('resize', closeEmailThreadContextMenu);
    window.addEventListener('scroll', (e) => {
      if (!e.target?.closest?.('.crm2-em-ctx-menu')) closeEmailThreadContextMenu();
    }, true);
  }

  function openEmailThreadContextMenu(thread, clientX, clientY) {
    if (!thread) return;
    ensureEmailCtxDismissWired();
    closeEmailThreadContextMenu();
    const readOnlySup = isSupervisorOrAdmin() && state.user?.role === 'supervisor';
    const hasUnread = Number(thread.unreadCount || 0) > 0;
    const isAwaiting = Boolean(thread.awaitingReply);
    const isSupp = Boolean(thread.suppressed);
    const ico = (d) => `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
    const menu = document.createElement('div');
    menu.className = 'crm2-em-ctx-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', '邮件会话操作');
    menu.dataset.emCtxThread = thread.id;
    const headTitle = thread.customerName || thread.customerEmail || '邮件会话';
    const headSub = (thread.customerEmail && thread.customerEmail !== headTitle)
      ? thread.customerEmail
      : (thread.subject || '');
    menu.innerHTML = `
      <div class="crm2-em-ctx-head">
        <strong>${esc(headTitle)}</strong>
        ${headSub ? `<small>${esc(headSub)}</small>` : ''}
      </div>
      <button type="button" class="crm2-em-ctx-item" role="menuitem" data-em-ctx-act="profile">
        ${ico('<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>')}
        <span>打开客户档案</span>
      </button>
      ${!readOnlySup && thread.customerId ? `<button type="button" class="crm2-em-ctx-item" role="menuitem" data-em-ctx-act="enqueue-broadcast">
        ${ico('<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>')}
        <span>挂入群发队列</span>
      </button>` : ''}
      <button type="button" class="crm2-em-ctx-item" role="menuitem" data-em-ctx-act="toggle-read">
        ${ico(hasUnread ? '<path d="M22 13V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v12c0 1.1.9 2 2 2h8"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/><path d="m16 19 2 2 4-4"/>' : '<rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/>')}
        <span>${hasUnread ? '标记为已读' : '标记为未读'}</span>
      </button>
      ${readOnlySup ? '' : `<button type="button" class="crm2-em-ctx-item" role="menuitem" data-em-ctx-act="toggle-awaiting">
        ${ico(isAwaiting ? '<path d="M20 6 9 17l-5-5"/>' : '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>')}
        <span>${isAwaiting ? '取消待回复（无需回复）' : '标记为待回复'}</span>
      </button>`}
      <button type="button" class="crm2-em-ctx-item" role="menuitem" data-em-ctx-act="reply">
        ${ico('<polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/>')}
        <span>回复此邮件</span>
      </button>
      ${!isPiiMasked() ? `<button type="button" class="crm2-em-ctx-item" role="menuitem" data-em-ctx-act="copy-email">
        ${ico('<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>')}
        <span>复制客户邮箱</span>
      </button>` : ''}
      <button type="button" class="crm2-em-ctx-item" role="menuitem" data-em-ctx-act="copy-subject">
        ${ico('<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>')}
        <span>复制邮件主题</span>
      </button>
      ${readOnlySup ? '' : `
        <div class="crm2-em-ctx-sep" role="separator"></div>
        ${thread.customerEmail ? `<button type="button" class="crm2-em-ctx-item" role="menuitem" data-em-ctx-act="toggle-suppress">
          ${ico(isSupp ? '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>' : '<circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/>')}
          <span>${isSupp ? '解除退订锁定' : '标记为退订'}</span>
        </button>` : ''}
        <button type="button" class="crm2-em-ctx-item is-danger" role="menuitem" data-em-ctx-act="mark-spam">
          ${ico('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10"/><path d="m9.5 9.5 5 5"/><path d="m14.5 9.5-5 5"/>')}
          <span>标为钓鱼/垃圾并拉黑</span>
        </button>
        <button type="button" class="crm2-em-ctx-item is-danger" role="menuitem" data-em-ctx-act="delete">
          ${ico('<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>')}
          <span>删除邮件会话</span>
        </button>
      `}
    `;
    document.body.appendChild(menu);
    const rect = menu.getBoundingClientRect();
    const left = Math.max(8, Math.min(clientX, window.innerWidth - rect.width - 8));
    const top = Math.max(8, Math.min(clientY, window.innerHeight - rect.height - 8));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;

    menu.addEventListener('click', async (ev) => {
      const btn = ev.target?.closest?.('[data-em-ctx-act]');
      if (!btn) return;
      const act = btn.dataset.emCtxAct;
      closeEmailThreadContextMenu();
      try {
        if (act === 'profile') {
          if (thread.customerId) openProfile(thread.customerId, { tab: 'email' });
        } else if (act === 'enqueue-broadcast') {
          if (thread.customerId) {
            await enqueueCustomersToBroadcast({
              customerIds: [thread.customerId],
              label: thread.customerName || thread.customerEmail || '该客户',
              sourceEntry: 'email_thread',
            });
          }
        } else if (act === 'toggle-read') {
          await api(`/api/crm/emails/threads/${encodeURIComponent(thread.id)}/read`, {
            method: 'POST',
            body: { unread: !hasUnread },
          });
          showMsg(hasUnread ? '已标记为已读' : '已标记为未读');
          await Promise.all([
            loadEmailThreads({ silent: true }),
            state.emailSelectedThreadId === thread.id ? loadEmailThreadDetail(thread.id, { markRead: false, silent: true }) : Promise.resolve(),
          ]);
        } else if (act === 'toggle-awaiting') {
          await api(`/api/crm/emails/threads/${encodeURIComponent(thread.id)}/awaiting`, {
            method: 'POST',
            body: { awaiting: !isAwaiting },
          });
          showMsg(isAwaiting ? '已取消待回复，关联邮件待办已清除' : '已标记为待回复');
          await Promise.all([
            loadEmailThreads({ silent: true }),
            state.emailSelectedThreadId === thread.id ? loadEmailThreadDetail(thread.id, { markRead: false, silent: true }) : Promise.resolve(),
            loadTodos(),
            loadCustomers(false),
          ]);
        } else if (act === 'reply') {
          state.emailNewComposerOpen = false;
          state.emailPendingFiles = [];
          state.emailScrollPendingBottom = true;
          window.WA_ROUTER?.push(window.WA_ROUTER.build('agent.email', { threadId: thread.id }), { silent: true });
          await loadEmailThreadDetail(thread.id, { markRead: true });
          setTimeout(() => {
            document.querySelector('[data-crm2-main-emails] form[data-em-composer="inbox-reply"] textarea[name="text"]')?.focus();
          }, 60);
        } else if (act === 'copy-email') {
          if (thread.customerEmail) copyText(thread.customerEmail);
          else showMsg('该会话暂无邮箱地址');
        } else if (act === 'copy-subject') {
          copyText(thread.subject || '(无主题)');
        } else if (act === 'toggle-suppress') {
          const em = thread.customerEmail;
          if (!em && !thread.id) return;
          if (isSupp) {
            const reason = prompt(`确认解除 ${em || '该客户'} 的退订硬锁？可填核实原因：`, 'customer_re_opted_in');
            if (reason === null) return;
            await api('/api/crm/emails/suppression', { method: 'POST', body: { email: em, customerId: thread.customerId || '', threadId: thread.id, storeId: thread.storeId || '', suppressed: false, reason: reason.trim() || 'manual_re_enable' } });
            showMsg('已解除邮件退订硬锁');
          } else {
            const reason = prompt(`确认将 ${em || '该客户'} 加入退订硬锁（禁止再发送邮件）？可填原因：`, 'customer_requested');
            if (reason === null) return;
            await api('/api/crm/emails/suppression', { method: 'POST', body: { email: em, customerId: thread.customerId || '', threadId: thread.id, storeId: thread.storeId || '', suppressed: true, reason: reason.trim() || 'manual_opt_out' } });
            showMsg('已开启邮件退订硬锁');
          }
          await Promise.all([
            loadEmailThreads({ silent: true }),
            state.emailSelectedThreadId === thread.id ? loadEmailThreadDetail(thread.id, { markRead: false, silent: true }) : Promise.resolve(),
          ]);
        } else if (act === 'mark-spam') {
          await markEmailThreadAsSpamAction(thread);
        } else if (act === 'delete') {
          const label = thread.subject || thread.customerEmail || thread.id;
          if (!confirm(`确认删除邮件会话「${label}」（共 ${thread.messageCount || 0} 封消息）？\n\n将同步移除关联邮件待办与未读提醒，客户的订单与客户档案不受影响。`)) {
            return;
          }
          const delRes = await api(`/api/crm/emails/threads/${encodeURIComponent(thread.id)}`, { method: 'DELETE' });
          if (delRes?.ok) {
            if (state.emailSelectedThreadId === thread.id) {
              state.emailSelectedThreadId = '';
              state.emailThreadDetail = null;
              window.WA_ROUTER?.push(window.WA_ROUTER.build('agent.emails'), { silent: true });
            }
            showMsg('邮件会话已删除');
            await Promise.all([
              loadEmailThreads({ silent: true }),
              loadTodos(),
              loadNotifications('pending'),
            ]);
          }
        }
      } catch (err) {
        showMsg(err?.message || '操作失败');
      }
    });
  }

  async function markEmailThreadAsSpamAction(thread) {
    if (!thread || !thread.id) return;
    const label = thread.subject || thread.customerEmail || thread.id;
    if (!confirm(`确认将「${label}」标为钓鱼/垃圾邮件？\n\n系统将：\n1. 永久拉黑该发件邮箱及 Reply-To 地址，拦截后续同类骚扰\n2. 删除本邮件会话及关联待办提醒\n3. 若对应客户为 0 订单 / 0 足迹 / 0 手机号的空壳假档，自动彻底清出客户池（真实客户不受影响）`)) {
      return;
    }
    const res = await api(`/api/crm/emails/threads/${encodeURIComponent(thread.id)}/mark-spam`, {
      method: 'POST',
      body: { blockDomain: false, reason: '邮件工作台手动标为钓鱼/垃圾' },
    });
    if (res?.ok) {
      if (state.emailSelectedThreadId === thread.id) {
        state.emailSelectedThreadId = '';
        state.emailThreadDetail = null;
        window.WA_ROUTER?.push(window.WA_ROUTER.build('agent.emails'), { silent: true });
      }
      const blkCnt = Array.isArray(res.blockedEntries) ? res.blockedEntries.length : 0;
      showMsg(res.customerPurged
        ? `已拉黑 ${blkCnt} 个钓鱼地址并清除污染假客户档案`
        : `已拉黑 ${blkCnt} 个地址并删除该垃圾会话（真实客户档案已保留）`);
      await Promise.all([
        loadEmailThreads({ silent: true }),
        loadTodos(),
        loadNotifications('pending'),
        loadCustomers(false),
      ]);
    }
  }

  async function openEmailBlockedModal() {
    document.getElementById('crm2-em-blocked-modal')?.remove();
    const wrap = document.createElement('div');
    wrap.id = 'crm2-em-blocked-modal';
    wrap.className = 'crm2-modal-backdrop';
    wrap.innerHTML = `
      <div class="crm2-modal crm2-em-blk-modal" role="dialog" aria-modal="true" aria-label="邮件反钓鱼拦截记录与黑名单">
        <div class="crm2-modal-head">
          <div>
            <h3>反钓鱼 / 垃圾邮件拦截记录</h3>
            <p class="crm2-muted" style="margin:2px 0 0;font-size:12px">建档前自动拦截，不污染客户池、不产生待办与通知；已有订单/往来的真实客户自动白名单放行。</p>
          </div>
          <button type="button" class="crm2-icon-btn" data-em-blk-close aria-label="关闭">×</button>
        </div>
        <div class="crm2-em-blk-tabs" role="tablist">
          <button type="button" class="crm2-em-blk-tab active" data-em-blk-tab="logs">拦截记录 <b data-em-blk-log-cnt>0</b></button>
          <button type="button" class="crm2-em-blk-tab" data-em-blk-tab="list">已拉黑名单 <b data-em-blk-list-cnt>0</b></button>
        </div>
        <div class="crm2-modal-body crm2-em-blk-body" data-em-blk-body>
          <div class="crm2-muted" style="padding:20px 0;text-align:center">正在加载拦截记录…</div>
        </div>
      </div>
    `;
    document.body.appendChild(wrap);

    let activeTab = 'logs';
    let payload = { totalBlocked: 0, logs: [], blocklist: [] };

    const closeModal = () => {
      wrap.remove();
      document.removeEventListener('keydown', onKey);
    };
    const onKey = (ev) => { if (ev.key === 'Escape') closeModal(); };
    document.addEventListener('keydown', onKey);
    wrap.addEventListener('click', (ev) => { if (ev.target === wrap) closeModal(); });
    wrap.querySelector('[data-em-blk-close]')?.addEventListener('click', closeModal);

    const renderBody = () => {
      const bodyEl = wrap.querySelector('[data-em-blk-body]');
      const logCntEl = wrap.querySelector('[data-em-blk-log-cnt]');
      const listCntEl = wrap.querySelector('[data-em-blk-list-cnt]');
      if (logCntEl) logCntEl.textContent = String(payload.totalBlocked || payload.logs.length || 0);
      if (listCntEl) listCntEl.textContent = String(payload.blocklist.length || 0);
      wrap.querySelectorAll('[data-em-blk-tab]').forEach((b) => b.classList.toggle('active', b.dataset.emBlkTab === activeTab));
      if (!bodyEl) return;

      if (activeTab === 'logs') {
        if (!payload.logs.length) {
          bodyEl.innerHTML = '<div class="crm2-muted" style="padding:28px 0;text-align:center">暂无拦截记录，反钓鱼与反推销护盾持续运行中。</div>';
          return;
        }
        bodyEl.innerHTML = `<div class="crm2-em-blk-list">${payload.logs.map((item) => `
          <div class="crm2-em-blk-card">
            <div class="crm2-em-blk-top">
              <span class="crm2-em-blk-pill ${item.category === 'spam' ? 'is-spam' : 'is-phish'}">${item.category === 'spam' ? '推销垃圾' : '钓鱼拦截'}</span>
              ${item.storeId ? emailStoreTagHtml(item.storeId, item.storeDomain || item.storeId) : ''}
              <strong class="crm2-em-blk-subj">${esc(item.subject || '(无主题)')}</strong>
              <time class="crm2-muted">${esc(fmtTime(item.occurredAt))}</time>
            </div>
            <div class="crm2-em-blk-meta">
              <span>发件：<code>${esc(item.fromEmail || '—')}</code>${item.fromName ? `（${esc(item.fromName)}）` : ''}</span>
              ${item.replyTo && item.replyTo !== item.fromEmail ? `<span>Reply-To：<code>${esc(item.replyTo)}</code></span>` : ''}
            </div>
            <div class="crm2-em-blk-reason">命中原因：${esc(item.reason || item.ruleCode || '反垃圾规则')}</div>
            ${item.snippet ? `<div class="crm2-em-blk-snip">${esc(item.snippet)}</div>` : ''}
          </div>
        `).join('')}</div>`;
      } else {
        if (!payload.blocklist.length) {
          bodyEl.innerHTML = '<div class="crm2-muted" style="padding:28px 0;text-align:center">暂无手动拉黑名单。</div>';
          return;
        }
        bodyEl.innerHTML = `<div class="crm2-em-blk-list">${payload.blocklist.map((b) => `
          <div class="crm2-em-blk-row">
            <div class="crm2-em-blk-row-main">
              <span class="crm2-em-blk-pill is-phish">${b.matchType === 'domain' ? '整域' : '邮箱'}</span>
              <code>${esc(b.matchValue)}</code>
              <span class="crm2-muted">${esc(b.reason || '手动拉黑')} · ${esc(b.actor || 'system')} · ${esc(fmtShortTime(b.createdAt))}</span>
            </div>
            <button type="button" class="crm2-btn crm2-btn-xs" data-em-blk-remove="${esc(b.id)}">解除拉黑</button>
          </div>
        `).join('')}</div>`;
        bodyEl.querySelectorAll('[data-em-blk-remove]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const bid = btn.dataset.emBlkRemove;
            btn.disabled = true;
            try {
              await api(`/api/crm/emails/blocklist/${encodeURIComponent(bid)}`, { method: 'DELETE' });
              payload.blocklist = payload.blocklist.filter((x) => x.id !== bid);
              showMsg('已从黑名单移除');
              renderBody();
            } catch (err) {
              showMsg(err?.message || '移除失败');
              btn.disabled = false;
            }
          });
        });
      }
    };

    wrap.querySelectorAll('[data-em-blk-tab]').forEach((b) => {
      b.addEventListener('click', () => {
        activeTab = b.dataset.emBlkTab;
        renderBody();
      });
    });

    try {
      const res = await api('/api/crm/emails/blocked?limit=80');
      if (res?.ok) {
        payload = {
          totalBlocked: Number(res.totalBlocked || 0),
          logs: Array.isArray(res.logs) ? res.logs : [],
          blocklist: Array.isArray(res.blocklist) ? res.blocklist : [],
        };
      }
    } catch (err) {
      showMsg(err?.message || '加载拦截记录失败');
    }
    renderBody();
  }

  function renderMainEmailInbox() {
    const host = document.querySelector('[data-crm2-main-emails]');
    if (!host) return;
    if (!state.ready) {
      host.innerHTML = '<div class="crm2-em-loading">正在连接客户中心…</div>';
      return;
    }
    const prevListEl = host.querySelector('.crm2-em-list');
    const prevListScroll = prevListEl ? prevListEl.scrollTop : null;
    const prevMsgEl = host.querySelector('.crm2-em-scroll');
    const prevMsgTid = prevMsgEl?.dataset?.emScrollTid || '';
    const prevMsgScroll = prevMsgEl ? prevMsgEl.scrollTop : null;
    const wasNearBottom = prevMsgEl
      ? (prevMsgEl.scrollHeight - prevMsgEl.clientHeight - prevMsgEl.scrollTop <= 80)
      : true;
    const readOnlySup = isSupervisorOrAdmin() && state.user?.role === 'supervisor';
    const counts = state.emailCounts || { all: 0, awaiting: 0, unread: 0, sent: 0, suppressed: 0, blocked: 0, serviceTotal: 0, serviceUnread: 0, canAccessBusinessMailbox: false, businessTotal: 0, businessUnread: 0 };
    const svcTotalBadge = Number(counts.serviceTotal ?? state.emailServiceCounts?.all ?? 0);
    const svcUnreadBadge = Number(counts.serviceUnread ?? state.emailServiceCounts?.unread ?? 0);
    const canBiz = canViewBusinessMailbox();
    const bizTotalBadge = Number(counts.businessTotal ?? state.emailBusinessCounts?.all ?? 0);
    const bizUnreadBadge = Number(counts.businessUnread ?? state.emailBusinessCounts?.unread ?? 0);
    if (!canBiz && state.emailMode === 'business') state.emailMode = 'customer';
    const chList = state.emailAvailableChannels || [];
    const activeCount = chList.filter((c) => c.enabled).length;

    const switchEmailMode = (rawMode) => {
      const nextMode = rawMode === 'service' ? 'service' : (rawMode === 'business' && canBiz ? 'business' : 'customer');
      if (state.emailMode === nextMode) return;
      state.emailMode = nextMode;
      if (nextMode === 'service') loadServiceEmails();
      else if (nextMode === 'business') loadBusinessEmails();
      else loadEmailThreads();
    };

    const modeSwitchHtml = `
      <div class="crm2-em-mode-switch" role="tablist" aria-label="邮件分区切换">
        <button type="button" role="tab" aria-selected="${state.emailMode === 'customer' ? 'true' : 'false'}" class="crm2-em-mode-btn${state.emailMode === 'customer' ? ' active' : ''}" data-em-mode="customer">
          客户邮件<b>${Number(counts.all || 0)}</b>
        </button>
        <button type="button" role="tab" aria-selected="${state.emailMode === 'service' ? 'true' : 'false'}" class="crm2-em-mode-btn${state.emailMode === 'service' ? ' active' : ''}" data-em-mode="service" title="Outscraper / Apollo / MillionVerifier 等第三方工具邮件（不入客户池）">
          工具服务箱<b>${svcTotalBadge}</b>${svcUnreadBadge > 0 ? `<span class="crm2-em-mode-dot" title="${svcUnreadBadge} 封未读">${svcUnreadBadge}</span>` : ''}
        </button>
        ${canBiz ? `<button type="button" role="tab" aria-selected="${state.emailMode === 'business' ? 'true' : 'false'}" class="crm2-em-mode-btn${state.emailMode === 'business' ? ' active' : ''}" data-em-mode="business" title="专属 business@dalhoben.com 邮箱矩阵抄送只读归档（不入客户池、无站内通知）">
          商务抄送箱<b>${bizTotalBadge}</b>${bizUnreadBadge > 0 ? `<span class="crm2-em-mode-dot is-biz" title="${bizUnreadBadge} 组未读">${bizUnreadBadge}</span>` : ''}
        </button>` : ''}
      </div>
    `;

    if (state.emailMode === 'business' && canBiz) {
      const bizItems = state.emailBusinessItems || [];
      const bizCounts = state.emailBusinessCounts || { all: 0, unread: 0, byDomain: [] };
      const curBiz = state.emailBusinessDetail && state.emailBusinessDetail.id === state.emailBusinessSelectedId
        ? state.emailBusinessDetail
        : null;
      const bizMsgs = Array.isArray(state.emailBusinessMessages) && state.emailBusinessMessages.length
        ? state.emailBusinessMessages
        : (curBiz ? [curBiz] : []);
      const topDomains = (bizCounts.byDomain || []).slice(0, 4);

      const bizListHtml = state.emailBusinessLoading && !bizItems.length
        ? '<div class="crm2-em-loading">正在加载商务抄送归档…</div>'
        : bizItems.length
          ? bizItems.map((m) => {
              const dom = m.senderDomain || 'matrix';
              const monoSeed = String(m.fromName || (m.fromEmail || '').split('@')[0] || dom.split('.')[0] || 'CC').replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, '');
              const mono = (monoSeed || 'CC').slice(0, 2).toUpperCase();
              const targetHint = m.headerTo && m.headerTo !== 'business@dalhoben.com' ? m.headerTo : '';
              return `
                <div role="button" tabindex="0" class="crm2-em-row${m.id === state.emailBusinessSelectedId ? ' active' : ''}${m.unread ? ' is-unread' : ''}" data-em-open-biz="${esc(m.id)}">
                  <span class="crm2-em-svc-av is-biz-cc" aria-hidden="true">${esc(mono)}</span>
                  <div class="crm2-em-row-body">
                    <div class="crm2-em-row-top">
                      <span class="crm2-em-row-name">${esc(m.fromName || m.fromEmail)}</span>
                      <span class="crm2-em-row-time">${esc(fmtRelShort(m.lastOccurredAt || m.occurredAt))}</span>
                    </div>
                    <div class="crm2-em-row-subj">${esc(m.subject || '(无主题)')}</div>
                    <div class="crm2-em-row-snip">${esc(m.lastSnippet || m.snippet || m.fromEmail)}</div>
                    <div class="crm2-em-row-tags">
                      <span class="crm2-em-biz-dom-pill">${esc(dom)}</span>
                      ${targetHint ? `<span class="crm2-em-biz-to-tag" title="主收件人：${esc(targetHint)}">→ ${esc(targetHint)}</span>` : ''}
                      ${m.unread ? '<span class="crm2-em-unread-pill">未读</span>' : ''}
                      ${m.messageCount > 1 ? `<span class="crm2-muted" style="margin-left:auto;font-variant-numeric:tabular-nums">${m.messageCount} 封</span>` : ''}
                    </div>
                  </div>
                </div>
              `;
            }).join('')
          : `<div class="crm2-em-empty-list">
              <p>暂无 business@dalhoben.com 抄送记录</p>
              <small class="crm2-muted">在邮件营销工作台将邮箱矩阵的抄送地址设为 <code>business@dalhoben.com</code> 后，发出与往来抄送邮件会自动按对话串只读归档至此，绝不污染客户池。</small>
            </div>`;

      let bizDetailHtml = '';
      if (state.emailBusinessDetailLoading) {
        bizDetailHtml = '<div class="crm2-em-loading">正在加载对话归档…</div>';
      } else if (curBiz) {
        const renderBizMsgCard = (m, idx) => {
          const mHtmlOpen = state.emailBusinessHtmlOpenIds.has(m.id);
          const bodyHtml = (mHtmlOpen && m.htmlBody)
            ? `<iframe class="crm2-em-html-frame crm2-em-svc-html-frame" sandbox="" referrerpolicy="no-referrer" title="商务抄送 HTML 原文" srcdoc="${esc(m.htmlBody)}"></iframe>`
            : `<div class="crm2-em-text">${m.textBody ? renderFormattedEmailTextHtml(m.textBody) : '<span class="crm2-muted">(无纯文本正文，可切换右侧「HTML 视图」查看)</span>'}</div>`;
          const atts = Array.isArray(m.attachments) ? m.attachments : [];
          const attHtml = atts.length
            ? `<div class="crm2-em-svc-att-row">${atts.map((a) => `<span class="crm2-em-svc-att-tag">📎 ${esc(a.filename || 'attachment')}${a.sizeBytes ? ` <small>${esc(emailFormatBytes(a.sizeBytes))}</small>` : ''}</span>`).join('')}</div>`
            : '';
          const isFollow = idx > 0;
          const displayTo = m.headerTo || m.toEmail || 'business@dalhoben.com';
          return `<article class="crm2-em-msg crm2-em-biz-card${isFollow ? ' is-follow' : ''}">
            <div class="crm2-em-svc-msg-hd">
              <span class="crm2-em-biz-seq-pill">${idx === 0 ? '首封抄送' : `往来 #${idx + 1}`}</span>
              <strong>${esc(m.fromName || m.fromEmail)}</strong>
              <code class="crm2-em-svc-addr">${esc(m.fromEmail || '—')}</code>
              <span class="crm2-muted">→</span>
              <code class="crm2-em-svc-addr">${esc(displayTo)}</code>
              ${m.headerCc ? `<span class="crm2-em-biz-cc-chip" title="Cc: ${esc(m.headerCc)}">CC</span>` : ''}
              <span class="crm2-em-biz-msg-meta">
                <span class="crm2-muted">${esc(fmtTime(m.occurredAt))}</span>
                ${m.hasHtml ? `<button type="button" class="crm2-btn crm2-btn-xs" data-em-biz-html="${esc(m.id)}">${mHtmlOpen ? '纯文本' : 'HTML 视图'}</button>` : ''}
                ${m.textBody ? `<button type="button" class="crm2-btn crm2-btn-xs" data-crm2-copy="${esc(m.textBody)}" data-crm2-copy-msg="已复制邮件正文">复制正文</button>` : ''}
              </span>
            </div>
            <div class="crm2-em-body-wrap">${bodyHtml}</div>
            ${attHtml}
          </article>`;
        };

        bizDetailHtml = `
          <div class="crm2-em-detail-pane">
            <div class="crm2-em-thread-head">
              <div class="crm2-em-thread-head-main">
                <div class="crm2-em-subj-line">
                  <span class="crm2-em-biz-pill">business@dalhoben.com</span>
                  <h3>${esc(curBiz.subject || '(无主题)')}</h3>
                </div>
                <div class="crm2-em-route-strip">
                  <strong>${esc(curBiz.fromName || curBiz.fromEmail)}</strong>
                  <code>${esc(curBiz.fromEmail)}</code>
                  ${curBiz.headerTo && curBiz.headerTo !== 'business@dalhoben.com' ? `<span class="crm2-muted">→</span><code>${esc(curBiz.headerTo)}</code>` : ''}
                  <span class="crm2-em-biz-dom-pill">抄送至 business@dalhoben.com</span>
                  <span class="crm2-em-biz-cnt-pill">共 ${bizMsgs.length} 封</span>
                </div>
              </div>
              <div class="crm2-btn-row crm2-em-thread-head-acts">
                <button type="button" class="crm2-btn crm2-btn-xs" data-em-biz-read="${esc(curBiz.id)}" data-em-biz-unread="${curBiz.unread ? '0' : '1'}">${curBiz.unread ? '标为已读' : '标为未读'}</button>
                ${readOnlySup ? '' : `<button type="button" class="crm2-btn crm2-btn-xs crm2-btn-danger-soft" data-em-biz-del="${esc(curBiz.id)}">删除对话</button>`}
              </div>
            </div>
            <div class="crm2-em-scroll crm2-em-biz-scroll" data-em-biz-scroll-id="${esc(curBiz.id)}">
              <div class="crm2-em-msgs">${bizMsgs.map(renderBizMsgCard).join('')}</div>
            </div>
            <div class="crm2-em-reply-dock">
              <div class="crm2-em-biz-readonly-foot" data-em-biz-readonly>
                只读抄送归档（<code>business@dalhoben.com</code>）：专用于接收邮件营销工作台邮箱矩阵抄送，按对话串归档，不支持回复、静默无站内通知、彻底隔离客户池。
              </div>
            </div>
          </div>
        `;
      } else {
        bizDetailHtml = `
          <div class="crm2-em-placeholder">
            <div class="crm2-em-ph-icon" aria-hidden="true">📨</div>
            <h4>商务抄送箱 · business@dalhoben.com</h4>
            <p class="crm2-muted">专用于接收邮件营销工作台来自邮箱矩阵的抄送邮件，自动按对话串归档，只读查看、静默无铃铛、彻底隔离客户池。</p>
            <button type="button" class="crm2-btn crm2-btn-sm" data-crm2-copy="business@dalhoben.com" data-crm2-copy-msg="已复制抄送地址：business@dalhoben.com">复制抄送邮箱 business@dalhoben.com</button>
          </div>
        `;
      }

      host.innerHTML = `
        <header class="crm2-em-topbar">
          <div class="crm2-em-title-wrap">
            <h2>邮件管理</h2>
            ${modeSwitchHtml}
            <span class="crm2-muted">专属抄送归档 · <code>business@dalhoben.com</code></span>
          </div>
          <div class="crm2-btn-row">
            <button type="button" class="crm2-btn crm2-btn-sm" data-crm2-copy="business@dalhoben.com" data-crm2-copy-msg="已复制抄送地址：business@dalhoben.com">复制 business@dalhoben.com</button>
            <button type="button" class="crm2-btn crm2-btn-sm" data-em-biz-refresh>刷新</button>
          </div>
        </header>
        <div class="crm2-em-shell" data-crm2-business-inbox>
          <aside class="crm2-em-sidebar" aria-label="商务抄送对话列表">
            <div class="crm2-em-sidebar-hd">
              <div class="crm2-em-sidebar-search">
                <input type="search" class="crm2-input" data-em-biz-search value="${esc(state.emailBusinessQuery)}" placeholder="搜索发件人、收件人或主题">
                <select class="crm2-select" data-em-biz-dom-sel aria-label="按发件域名筛选">
                  <option value="all">全部发件域</option>
                  ${(bizCounts.byDomain || []).map((d) => `<option value="${esc(d.domain)}"${state.emailBusinessDomainFilter === d.domain ? ' selected' : ''}>${esc(d.domain)} (${d.total})</option>`).join('')}
                </select>
              </div>
              <div class="crm2-em-filter-tabs">
                <button type="button" class="crm2-em-ftab${state.emailBusinessDomainFilter === 'all' && !state.emailBusinessUnreadOnly ? ' active' : ''}" data-em-biz-dom="all">全部<b>${bizCounts.all || 0}</b></button>
                <button type="button" class="crm2-em-ftab${state.emailBusinessUnreadOnly ? ' active' : ''}" data-em-biz-unread-only>仅未读<b>${bizCounts.unread || 0}</b></button>
                ${topDomains.map((d) => `<button type="button" class="crm2-em-ftab${state.emailBusinessDomainFilter === d.domain ? ' active' : ''}" data-em-biz-dom="${esc(d.domain)}">${esc(d.domain)}<b>${d.total}</b></button>`).join('')}
              </div>
            </div>
            <div class="crm2-em-list">${bizListHtml}</div>
          </aside>
          <section class="crm2-em-main">${bizDetailHtml}</section>
        </div>
      `;

      host.querySelectorAll('[data-em-mode]').forEach((b) => {
        b.addEventListener('click', () => switchEmailMode(b.dataset.emMode));
      });
      host.querySelector('[data-em-biz-refresh]')?.addEventListener('click', () => {
        loadBusinessEmails();
        if (state.emailBusinessSelectedId) loadBusinessEmailDetail(state.emailBusinessSelectedId, { markRead: false, silent: true });
      });
      host.querySelectorAll('[data-em-biz-dom]').forEach((b) => {
        b.addEventListener('click', () => {
          const dom = b.dataset.emBizDom || 'all';
          state.emailBusinessDomainFilter = dom;
          if (dom === 'all') state.emailBusinessUnreadOnly = false;
          loadBusinessEmails();
        });
      });
      host.querySelector('[data-em-biz-unread-only]')?.addEventListener('click', () => {
        state.emailBusinessUnreadOnly = !state.emailBusinessUnreadOnly;
        loadBusinessEmails();
      });
      host.querySelector('[data-em-biz-dom-sel]')?.addEventListener('change', (e) => {
        state.emailBusinessDomainFilter = e.target.value || 'all';
        loadBusinessEmails();
      });
      let bizQTimer = 0;
      host.querySelector('[data-em-biz-search]')?.addEventListener('input', (e) => {
        state.emailBusinessQuery = e.target.value;
        clearTimeout(bizQTimer);
        bizQTimer = setTimeout(() => loadBusinessEmails({ silent: true }), 240);
      });
      host.querySelectorAll('[data-em-open-biz]').forEach((row) => {
        const bid = row.dataset.emOpenBiz;
        const openIt = () => loadBusinessEmailDetail(bid, { markRead: true });
        row.addEventListener('click', openIt);
        row.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openIt(); }
        });
      });
      host.querySelector('[data-em-biz-read]')?.addEventListener('click', (e) => {
        toggleBusinessEmailRead(e.currentTarget.dataset.emBizRead, e.currentTarget.dataset.emBizUnread === '1');
      });
      host.querySelectorAll('[data-em-biz-html]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const mid = btn.dataset.emBizHtml;
          if (state.emailBusinessHtmlOpenIds.has(mid)) state.emailBusinessHtmlOpenIds.delete(mid);
          else state.emailBusinessHtmlOpenIds.add(mid);
          renderMainEmailInbox();
        });
      });
      host.querySelector('[data-em-biz-del]')?.addEventListener('click', (e) => {
        deleteBusinessEmailItem(e.currentTarget.dataset.emBizDel);
      });
      host.querySelectorAll('[data-crm2-copy]').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          copyText(b.dataset.crm2Copy, b.dataset.crm2CopyMsg || `已复制：${b.dataset.crm2Copy}`);
        });
      });
      return;
    }

    if (state.emailMode === 'service') {
      const svcItems = state.emailServiceItems || [];
      const svcCounts = state.emailServiceCounts || { all: 0, unread: 0, byService: [] };
      const curSvc = state.emailServiceDetail && state.emailServiceDetail.id === state.emailServiceSelectedId
        ? state.emailServiceDetail
        : null;
      const svcFilters = [
        ['all', '全部', svcCounts.all || 0],
        ...(svcCounts.byService || []).map((b) => [b.key, b.label || b.key, b.total || 0]),
      ];

      const svcListHtml = state.emailServiceLoading && !svcItems.length
        ? '<div class="crm2-em-loading">正在加载工具服务邮件…</div>'
        : svcItems.length
          ? svcItems.map((m) => `
              <div role="button" tabindex="0" class="crm2-em-row${m.id === state.emailServiceSelectedId ? ' active' : ''}${m.unread ? ' is-unread' : ''}" data-em-open-svc="${esc(m.id)}">
                <span class="crm2-em-svc-av ${serviceBadgeClass(m.serviceKey)}" aria-hidden="true">${esc(String(m.serviceLabel || m.serviceKey || 'S').slice(0, 2).toUpperCase())}</span>
                <div class="crm2-em-row-body">
                  <div class="crm2-em-row-top">
                    <span class="crm2-em-row-name">${esc(m.fromName || m.serviceLabel || m.fromEmail)}</span>
                    <span class="crm2-em-row-time">${esc(fmtRelShort(m.lastOccurredAt || m.occurredAt))}</span>
                  </div>
                  <div class="crm2-em-row-subj">${esc(m.subject || '(无主题)')}</div>
                  <div class="crm2-em-row-snip">${esc(m.lastSnippet || m.snippet || m.fromEmail)}</div>
                  <div class="crm2-em-row-tags">
                    <span class="crm2-em-svc-pill ${serviceBadgeClass(m.serviceKey)}">${esc(m.serviceLabel || m.serviceKey)}</span>
                    ${m.storeId ? emailStoreTagHtml(m.storeId) : ''}
                    ${m.hasOutboundReply ? '<span class="crm2-em-svc-replied-pill">已回复</span>' : ''}
                    ${m.unread ? '<span class="crm2-em-unread-pill">未读</span>' : ''}
                    ${m.replyCount > 0 ? `<span class="crm2-muted" style="margin-left:auto;font-variant-numeric:tabular-nums">${m.replyCount + 1} 封</span>` : ''}
                  </div>
                </div>
              </div>
            `).join('')
          : `<div class="crm2-em-empty-list">
              <p>暂无符合条件的工具服务邮件</p>
              <small class="crm2-muted">来自 Outscraper、Apollo、MillionVerifier 或已配置分流域名的账号验证、任务与账单邮件会自动收入此处，不污染客户池。</small>
            </div>`;

      let svcDetailHtml = '';
      const svcPolicy = state.emailServiceGlobalPolicy || state.emailGlobalPolicy || {};
      const svcMaxAtt = Number(svcPolicy.maxAttachments || 3);
      const svcMaxBytes = Number(svcPolicy.maxAttachmentBytes || 5 * 1024 * 1024);
      if (state.emailServiceDetailLoading) {
        svcDetailHtml = '<div class="crm2-em-loading">正在加载邮件正文…</div>';
      } else if (curSvc) {
        const svcReplies = Array.isArray(state.emailServiceReplies) ? state.emailServiceReplies : [];
        const allSvcMsgs = [curSvc, ...svcReplies];
        const htmlOpen = state.emailServiceHtmlOpenIds.has(curSvc.id);
        const otpCode = extractServiceOtpCode(curSvc.subject, curSvc.textBody);

        const renderSvcMsgCard = (m, idx) => {
          const isOut = m.direction === 'outbound';
          const mHtmlOpen = idx === 0 ? htmlOpen : state.emailServiceHtmlOpenIds.has(m.id);
          const bodyHtml = (!isOut && mHtmlOpen && m.htmlBody)
            ? `<iframe class="crm2-em-html-frame crm2-em-svc-html-frame" sandbox="" referrerpolicy="no-referrer" title="工具邮件 HTML 原文" srcdoc="${esc(m.htmlBody)}"></iframe>`
            : `<div class="crm2-em-text">${m.textBody ? renderFormattedEmailTextHtml(m.textBody) : '<span class="crm2-muted">(无纯文本正文，可切换上方「HTML 视图」查看)</span>'}</div>`;
          const atts = Array.isArray(m.attachments) ? m.attachments : [];
          const attHtml = atts.length
            ? `<div class="crm2-em-svc-att-row">${atts.map((a) => `<span class="crm2-em-svc-att-tag">📎 ${esc(a.filename || 'attachment')}${a.sizeBytes ? ` <small>${esc(emailFormatBytes(a.sizeBytes))}</small>` : ''}</span>`).join('')}</div>`
            : '';
          const showHead = allSvcMsgs.length > 1 || isOut;
          return `<article class="crm2-em-msg ${isOut ? 'is-out crm2-em-svc-out-card' : 'is-in crm2-em-svc-card'}">
            ${showHead ? `<div class="crm2-em-svc-msg-hd">
              <span class="crm2-em-svc-dir-pill ${isOut ? 'is-out' : 'is-in'}">${isOut ? `我方回复${m.actor ? ` · ${esc(m.actor)}` : ''}` : esc(m.fromName || m.serviceLabel || '对方来信')}</span>
              <code class="crm2-em-svc-addr">${esc(m.fromEmail || '—')}</code>
              <span class="crm2-muted">→ ${esc(m.toEmail || '—')}</span>
              ${isOut ? '<span class="crm2-em-svc-sent-pill">已发送</span>' : ''}
              <span class="crm2-muted" style="margin-left:auto">${esc(fmtTime(m.occurredAt))}</span>
            </div>` : ''}
            <div class="crm2-em-body-wrap">${bodyHtml}</div>
            ${attHtml}
          </article>`;
        };

        const defaultTo = curSvc.replyTo || curSvc.fromEmail || '';
        const isNoReplyAddr = /^(?:no[-_.]?reply|donotreply|do[-_.]?not[-_.]?reply|mailer-daemon)@/i.test(defaultTo);
        const chosenStore = chList.find((c) => c.storeId === curSvc.storeId && c.enabled)
          || chList.find((c) => c.storeId === curSvc.storeId)
          || chList.find((c) => c.enabled)
          || chList[0]
          || null;
        const emailDom = chosenStore?.emailDomain || curSvc.storeDomain || 'store.com';
        const basePrefix = emailSanitizeLocal(chosenStore?.fromPrefix || svcPolicy.defaultPrefix || 'support') || 'support';
        const repNames = emailAgentRepNames();
        const firstRep = repNames[0] || '';
        const repPrefix = emailSanitizeLocal(firstRep);
        const useEn = chosenStore?.useAgentEnglishName === 'on'
          || (chosenStore?.useAgentEnglishName !== 'off' && svcPolicy.useAgentEnglishName !== false);
        const initPrefix = (useEn && repPrefix) ? repPrefix : basePrefix;
        const allowOverride = svcPolicy.allowAgentPrefixOverride !== false;
        const replySubj = /^re:/i.test(curSvc.subject || '') ? curSvc.subject : `Re: ${curSvc.subject || '(No Subject)'}`;
        const noChanWarn = (!chosenStore || !chosenStore.enabled)
          ? '<div class="crm2-em-warn-bar">当前店铺尚未配置并启用 Cloudflare 发信通道，请先在运维后台 <code>/tech/email</code> 启用后再回复。</div>'
          : '';
        const noReplyWarn = isNoReplyAddr
          ? `<div class="crm2-em-svc-noreply-warn">提示：原发件地址 <code>${esc(defaultTo)}</code> 为自动通知邮箱（no-reply），对方可能不收信；如需回复人工客服，请点右侧「切换身份 / 收件人」修改收件邮箱。</div>`
          : '';
        const prefixChips = [
          ...(repPrefix ? [[repPrefix, `${firstRep}（我的英文名）`]] : []),
          [basePrefix, `${basePrefix}@（通用）`],
          ...(basePrefix !== 'support' ? [['support', 'support@']] : []),
        ].filter((v, idx, arr) => arr.findIndex((x) => x[0] === v[0]) === idx)
          .map(([val, lbl]) => `<button type="button" class="crm2-chip${val === initPrefix ? ' active' : ''}" data-em-svc-pick-prefix="${esc(val)}">${esc(lbl)}</button>`)
          .join('');
        const pendingFilesHtml = state.emailServicePendingFiles.length
          ? `<div class="crm2-em-pending-files" data-em-svc-pfiles>${state.emailServicePendingFiles.map((f, i) => `<span class="crm2-em-pfile">📎 ${esc(f.filename)} <small>${esc(emailFormatBytes(f.sizeBytes))}</small><button type="button" data-em-svc-rm-file="${i}" aria-label="移除附件">×</button></span>`).join('')}</div>`
          : '';
        const clipSvg = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>';
        const langSvg = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 8 6 6"/><path d="m4 14 6-6 2-3"/><path d="M2 5h12"/><path d="M7 2h1"/><path d="m22 22-5-10-5 10"/><path d="M14 18h6"/></svg>';

        const svcReplyDockHtml = readOnlySup
          ? '<div class="crm2-em-reply-dock"><div class="crm2-em-readonly">主管只读监管视角：可查阅工具服务箱往来记录，不可直接发送回复。</div></div>'
          : `<div class="crm2-em-reply-dock">
              <form class="crm2-em-composer crm2-em-svc-reply-form" data-em-svc-reply-form="${esc(curSvc.id)}" data-channel-ready="${chosenStore && chosenStore.enabled ? '1' : '0'}">
                ${noChanWarn}
                ${noReplyWarn}
                <div class="crm2-em-identity-bar">
                  <div class="crm2-em-identity-summary">
                    <span class="crm2-muted">发件</span>
                    <code data-em-svc-id-addr>${esc(initPrefix)}@${esc(emailDom)}</code>
                    <span class="crm2-muted">→</span>
                    <code data-em-svc-to-preview>${esc(defaultTo || '请填写收件邮箱')}</code>
                  </div>
                  <div class="crm2-btn-row">
                    <button type="button" class="crm2-btn crm2-btn-xs" data-em-svc-toggle-id>${state.emailServiceIdentityOpen ? '收起身份 / 收件人' : '切换身份 / 收件人 / 主题'}</button>
                  </div>
                </div>
                <div class="crm2-em-identity-panel" data-em-svc-id-panel${state.emailServiceIdentityOpen ? '' : ' hidden'}>
                  <div class="crm2-em-comp-grid">
                    <label class="crm2-em-field">
                      <span>收件人邮箱</span>
                      <input name="toEmail" type="email" class="crm2-input" value="${esc(defaultTo)}" placeholder="support@vendor.com" required>
                    </label>
                    <label class="crm2-em-field">
                      <span>发件店铺域名</span>
                      <select name="storeId" class="crm2-select" data-em-svc-store-pick>
                        ${chList.length
                          ? chList.map((ch) => `<option value="${esc(ch.storeId)}" data-domain="${esc(ch.emailDomain)}" data-base-prefix="${esc(ch.fromPrefix)}"${ch.storeId === chosenStore?.storeId ? ' selected' : ''}>${esc(ch.storeId)} · ${esc(ch.emailDomain)}${ch.enabled ? '' : '（未配置）'}</option>`).join('')
                          : '<option value="">暂无可用店铺</option>'}
                      </select>
                    </label>
                  </div>
                  <div class="crm2-em-sender-row">
                    <div class="crm2-em-prefix-box">
                      <span class="crm2-em-lbl"><span>发件前缀</span><em class="crm2-field-hint">不污染客户池 · 仅归档至工具服务箱</em></span>
                      <div class="crm2-em-prefix-line">
                        <div class="crm2-em-prefix-group">
                          <input name="senderPrefix" type="text" class="crm2-em-prefix-in" value="${esc(initPrefix)}" maxlength="40" placeholder="support / 英文名"${allowOverride ? '' : ' readonly'}>
                          <span class="crm2-em-at-dom">@<b data-em-svc-dom-preview>${esc(emailDom)}</b></span>
                        </div>
                        <div class="crm2-em-pchips">${prefixChips}</div>
                      </div>
                      <input type="hidden" name="agentEnglishName" value="${esc(firstRep)}">
                    </div>
                  </div>
                  <label class="crm2-em-field">
                    <span>邮件主题</span>
                    <input name="subject" type="text" class="crm2-input" value="${esc(replySubj)}" maxlength="240" required>
                  </label>
                </div>
                <div class="crm2-em-editor-shell">
                  <textarea name="text" class="crm2-textarea crm2-em-textarea" rows="3" placeholder="输入回复正文（Ctrl/Cmd + Enter 发送），仅留在工具服务箱，绝不入客户池…" required></textarea>
                  ${pendingFilesHtml}
                  <div class="crm2-em-comp-foot">
                    <div class="crm2-em-comp-tools">
                      <label class="crm2-btn crm2-btn-sm crm2-em-file-btn" title="最多 ${svcMaxAtt} 个附件，单个 ≤${Math.round(svcMaxBytes / (1024 * 1024))}MB">
                        ${clipSvg}<span>附件</span>
                        <input type="file" data-em-svc-file-input multiple accept=".png,.jpg,.jpeg,.gif,.webp,.pdf,.txt,.csv,.doc,.docx,.xls,.xlsx,.zip" hidden>
                      </label>
                      <button type="button" class="crm2-btn crm2-btn-sm crm2-em-ai-btn" data-em-svc-ai-tr title="将中文草稿快速翻译为地道英文（不自动发送）">${langSvg}<span>AI 译英文</span></button>
                      <button type="button" class="crm2-btn crm2-btn-xs crm2-btn-ghost" data-em-svc-ai-undo hidden>撤销译文</button>
                    </div>
                    <button type="submit" class="crm2-btn crm2-btn-primary" data-em-svc-submit disabled>${state.emailServiceSending ? '发送中…' : '发送回复'}</button>
                  </div>
                </div>
              </form>
            </div>`;

        svcDetailHtml = `
          <div class="crm2-em-detail-pane">
            <div class="crm2-em-thread-head">
              <div class="crm2-em-thread-head-main">
                <div class="crm2-em-subj-line">
                  <span class="crm2-em-svc-pill ${serviceBadgeClass(curSvc.serviceKey)}">${esc(curSvc.serviceLabel || curSvc.serviceKey)}</span>
                  <h3>${esc(curSvc.subject || '(无主题)')}</h3>
                </div>
                <div class="crm2-em-route-strip">
                  <strong>${esc(curSvc.fromName || curSvc.fromEmail)}</strong>
                  <code>${esc(curSvc.fromEmail)}</code>
                  <span class="crm2-muted">→ ${esc(curSvc.toEmail || '—')}</span>
                  ${curSvc.storeId ? emailStoreTagHtml(curSvc.storeId, `${curSvc.storeId} · ${curSvc.storeDomain}`) : ''}
                  <span class="crm2-muted">${esc(fmtTime(curSvc.occurredAt))}</span>
                  ${svcReplies.length > 0 ? `<span class="crm2-em-svc-replied-pill">${svcReplies.length} 条回复</span>` : ''}
                </div>
              </div>
              <div class="crm2-btn-row crm2-em-thread-head-acts">
                <button type="button" class="crm2-btn crm2-btn-xs" data-em-svc-read="${esc(curSvc.id)}" data-em-svc-unread="${curSvc.unread ? '0' : '1'}">${curSvc.unread ? '标为已读' : '标为未读'}</button>
                ${curSvc.hasHtml ? `<button type="button" class="crm2-btn crm2-btn-xs" data-em-svc-html="${esc(curSvc.id)}">${htmlOpen ? '纯文本视图' : 'HTML 视图'}</button>` : ''}
                ${curSvc.textBody ? `<button type="button" class="crm2-btn crm2-btn-xs" data-crm2-copy="${esc(curSvc.textBody)}" data-crm2-copy-msg="已复制邮件正文">复制正文</button>` : ''}
                ${readOnlySup ? '' : `<button type="button" class="crm2-btn crm2-btn-xs crm2-btn-danger-soft" data-em-svc-del="${esc(curSvc.id)}">删除</button>`}
              </div>
            </div>
            ${otpCode ? `<div class="crm2-em-svc-otp-bar"><span>检测到登录 / 校验验证码：</span><strong class="crm2-em-svc-otp-code">${esc(otpCode)}</strong><button type="button" class="crm2-btn crm2-btn-xs crm2-btn-primary" data-crm2-copy="${esc(otpCode)}" data-crm2-copy-msg="已复制验证码 ${esc(otpCode)}">一键复制验证码</button></div>` : ''}
            <div class="crm2-em-scroll crm2-em-svc-scroll" data-em-svc-scroll-id="${esc(curSvc.id)}">
              <div class="crm2-em-msgs">${allSvcMsgs.map(renderSvcMsgCard).join('')}</div>
            </div>
            ${svcReplyDockHtml}
          </div>
        `;
      } else {
        svcDetailHtml = `
          <div class="crm2-em-placeholder">
            <div class="crm2-em-ph-icon" aria-hidden="true">🧰</div>
            <h4>工具服务邮件箱</h4>
            <p class="crm2-muted">集中存放 Outscraper、Apollo、MillionVerifier 等第三方工具的验证码、任务完成、账单收据邮件，与客户列表和待跟进待办彻底隔离。</p>
            ${readOnlySup ? '' : '<button type="button" class="crm2-btn crm2-btn-sm" data-em-open-svc-rules>管理分流域名</button>'}
          </div>
        `;
      }

      host.innerHTML = `
        <header class="crm2-em-topbar">
          <div class="crm2-em-title-wrap">
            <h2>邮件管理</h2>
            ${modeSwitchHtml}
            <span class="crm2-muted">第三方工具与账号服务邮件 · 物理隔离于客户池之外</span>
          </div>
          <div class="crm2-btn-row">
            ${readOnlySup ? '' : `<button type="button" class="crm2-btn crm2-btn-sm" data-em-open-svc-rules>分流域名 (${(state.emailServiceRules || []).length})</button>`}
            <button type="button" class="crm2-btn crm2-btn-sm" data-em-svc-refresh>刷新</button>
          </div>
        </header>
        <div class="crm2-em-shell" data-crm2-service-inbox>
          <aside class="crm2-em-sidebar" aria-label="工具服务邮件列表">
            <div class="crm2-em-sidebar-hd">
              <div class="crm2-em-sidebar-search">
                <input type="search" class="crm2-input" data-em-svc-search value="${esc(state.emailServiceQuery)}" placeholder="搜索工具、发件人或主题">
                <select class="crm2-select" data-em-svc-store-sel aria-label="按店铺筛选">
                  <option value="all">全部店铺</option>
                  ${chList.map((c) => `<option value="${esc(c.storeId)}"${state.emailServiceStoreFilter === c.storeId ? ' selected' : ''}>${esc(c.storeId)}</option>`).join('')}
                </select>
              </div>
              <div class="crm2-em-filter-tabs">
                ${svcFilters.map(([id, lbl, cnt]) => `<button type="button" class="crm2-em-ftab${state.emailServiceFilter === id ? ' active' : ''}" data-em-svc-filter="${esc(id)}">${esc(lbl)}<b>${cnt}</b></button>`).join('')}
                <button type="button" class="crm2-em-ftab${state.emailServiceUnreadOnly ? ' active' : ''}" data-em-svc-unread-only>仅未读<b>${svcCounts.unread || 0}</b></button>
              </div>
            </div>
            <div class="crm2-em-list">${svcListHtml}</div>
          </aside>
          <section class="crm2-em-main">${svcDetailHtml}</section>
        </div>
      `;

      host.querySelectorAll('[data-em-mode]').forEach((b) => {
        b.addEventListener('click', () => switchEmailMode(b.dataset.emMode));
      });
      host.querySelectorAll('[data-em-open-svc-rules]').forEach((b) => {
        b.addEventListener('click', () => openEmailServiceRulesModal());
      });
      host.querySelector('[data-em-svc-refresh]')?.addEventListener('click', () => {
        loadServiceEmails();
        if (state.emailServiceSelectedId) loadServiceEmailDetail(state.emailServiceSelectedId, { markRead: false, silent: true });
      });
      host.querySelectorAll('[data-em-svc-filter]').forEach((b) => {
        b.addEventListener('click', () => {
          state.emailServiceFilter = b.dataset.emSvcFilter || 'all';
          loadServiceEmails();
        });
      });
      host.querySelector('[data-em-svc-unread-only]')?.addEventListener('click', () => {
        state.emailServiceUnreadOnly = !state.emailServiceUnreadOnly;
        loadServiceEmails();
      });
      host.querySelector('[data-em-svc-store-sel]')?.addEventListener('change', (e) => {
        state.emailServiceStoreFilter = e.target.value;
        loadServiceEmails();
      });
      let svcQTimer = 0;
      host.querySelector('[data-em-svc-search]')?.addEventListener('input', (e) => {
        state.emailServiceQuery = e.target.value;
        clearTimeout(svcQTimer);
        svcQTimer = setTimeout(() => loadServiceEmails({ silent: true }), 240);
      });
      host.querySelectorAll('[data-em-open-svc]').forEach((row) => {
        const sid = row.dataset.emOpenSvc;
        const openIt = () => loadServiceEmailDetail(sid, { markRead: true });
        row.addEventListener('click', openIt);
        row.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openIt(); }
        });
      });
      host.querySelector('[data-em-svc-read]')?.addEventListener('click', (e) => {
        toggleServiceEmailRead(e.currentTarget.dataset.emSvcRead, e.currentTarget.dataset.emSvcUnread === '1');
      });
      host.querySelector('[data-em-svc-html]')?.addEventListener('click', (e) => {
        const sid = e.currentTarget.dataset.emSvcHtml;
        if (state.emailServiceHtmlOpenIds.has(sid)) state.emailServiceHtmlOpenIds.delete(sid);
        else state.emailServiceHtmlOpenIds.add(sid);
        renderMainEmailInbox();
      });
      host.querySelector('[data-em-svc-del]')?.addEventListener('click', (e) => {
        deleteServiceEmailItem(e.currentTarget.dataset.emSvcDel);
      });
      host.querySelectorAll('[data-crm2-copy]').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          copyText(b.dataset.crm2Copy, b.dataset.crm2CopyMsg || `已复制：${b.dataset.crm2Copy}`);
        });
      });

      const svcForm = host.querySelector('[data-em-svc-reply-form]');
      if (svcForm) {
        const svcId = svcForm.dataset.emSvcReplyForm;
        const idPanel = svcForm.querySelector('[data-em-svc-id-panel]');
        const idAddr = svcForm.querySelector('[data-em-svc-id-addr]');
        const toPrev = svcForm.querySelector('[data-em-svc-to-preview]');
        const domPrev = svcForm.querySelector('[data-em-svc-dom-preview]');
        const storeSel = svcForm.querySelector('[data-em-svc-store-pick]');
        const prefixIn = svcForm.querySelector('input[name="senderPrefix"]');
        const toIn = svcForm.querySelector('input[name="toEmail"]');
        const taBody = svcForm.querySelector('textarea[name="text"]');
        const fileIn = svcForm.querySelector('[data-em-svc-file-input]');
        const aiBtn = svcForm.querySelector('[data-em-svc-ai-tr]');
        const aiUndoBtn = svcForm.querySelector('[data-em-svc-ai-undo]');
        const submitBtn = svcForm.querySelector('[data-em-svc-submit]');
        const channelReady = svcForm.dataset.channelReady === '1';
        let svcAiPrevDraft = '';

        const syncSvcSubmitState = () => {
          if (!submitBtn) return;
          const hasText = Boolean(String(taBody?.value || '').trim());
          submitBtn.disabled = Boolean(state.emailServiceSending || !channelReady || !hasText);
        };
        syncSvcSubmitState();

        const syncSvcIdentity = () => {
          const opt = storeSel?.selectedOptions?.[0];
          const dom = opt?.dataset?.domain || domPrev?.textContent || '';
          const pref = emailSanitizeLocal(prefixIn?.value || '') || opt?.dataset?.basePrefix || 'support';
          if (domPrev && dom) domPrev.textContent = dom;
          if (idAddr && dom) idAddr.textContent = `${pref}@${dom}`;
          if (toPrev && toIn) toPrev.textContent = toIn.value.trim() || '请填写收件邮箱';
        };

        svcForm.querySelector('[data-em-svc-toggle-id]')?.addEventListener('click', (ev) => {
          state.emailServiceIdentityOpen = !state.emailServiceIdentityOpen;
          if (idPanel) idPanel.hidden = !state.emailServiceIdentityOpen;
          ev.currentTarget.textContent = state.emailServiceIdentityOpen ? '收起身份 / 收件人' : '切换身份 / 收件人 / 主题';
        });
        storeSel?.addEventListener('change', syncSvcIdentity);
        prefixIn?.addEventListener('input', () => {
          const cur = emailSanitizeLocal(prefixIn.value);
          svcForm.querySelectorAll('[data-em-svc-pick-prefix]').forEach((c) => c.classList.toggle('active', c.dataset.emSvcPickPrefix === cur));
          syncSvcIdentity();
        });
        toIn?.addEventListener('input', syncSvcIdentity);
        svcForm.querySelectorAll('[data-em-svc-pick-prefix]').forEach((chip) => {
          chip.addEventListener('click', () => {
            if (!prefixIn || prefixIn.readOnly) return;
            prefixIn.value = chip.dataset.emSvcPickPrefix;
            svcForm.querySelectorAll('[data-em-svc-pick-prefix]').forEach((c) => c.classList.toggle('active', c === chip));
            syncSvcIdentity();
          });
        });

        taBody?.addEventListener('input', syncSvcSubmitState);
        taBody?.addEventListener('keydown', (ev) => {
          if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
            ev.preventDefault();
            if (!submitBtn?.disabled) svcForm.requestSubmit();
          }
        });

        const wireSvcRmBtns = () => {
          svcForm.querySelectorAll('[data-em-svc-rm-file]').forEach((rb) => {
            rb.onclick = () => {
              state.emailServicePendingFiles.splice(Number(rb.dataset.emSvcRmFile), 1);
              rb.closest('.crm2-em-pfile')?.remove();
              const pbox = svcForm.querySelector('[data-em-svc-pfiles]');
              if (pbox && !state.emailServicePendingFiles.length) pbox.remove();
            };
          });
        };
        wireSvcRmBtns();

        fileIn?.addEventListener('change', async () => {
          const files = Array.from(fileIn.files || []);
          fileIn.value = '';
          for (const f of files) {
            if (state.emailServicePendingFiles.length >= svcMaxAtt) {
              showMsg(`单封邮件最多添加 ${svcMaxAtt} 个附件`);
              break;
            }
            if (f.size > svcMaxBytes) {
              showMsg(`附件「${f.name}」超过 ${Math.round(svcMaxBytes / (1024 * 1024))}MB 限制`);
              continue;
            }
            const b64 = await new Promise((resolve, reject) => {
              const r = new FileReader();
              r.onload = () => resolve(String(r.result || '').split(',')[1] || '');
              r.onerror = () => reject(new Error('读取文件失败'));
              r.readAsDataURL(f);
            }).catch(() => '');
            if (!b64) continue;
            state.emailServicePendingFiles.push({
              filename: f.name,
              contentType: f.type || 'application/octet-stream',
              sizeBytes: f.size,
              contentBase64: b64,
            });
          }
          const chipsHtml = state.emailServicePendingFiles.map((f, i) => `<span class="crm2-em-pfile">📎 ${esc(f.filename)} <small>${esc(emailFormatBytes(f.sizeBytes))}</small><button type="button" data-em-svc-rm-file="${i}" aria-label="移除附件">×</button></span>`).join('');
          let pbox = svcForm.querySelector('[data-em-svc-pfiles]');
          if (pbox) {
            pbox.innerHTML = chipsHtml;
            if (!state.emailServicePendingFiles.length) pbox.remove();
          } else if (state.emailServicePendingFiles.length) {
            pbox = document.createElement('div');
            pbox.className = 'crm2-em-pending-files';
            pbox.setAttribute('data-em-svc-pfiles', '');
            pbox.innerHTML = chipsHtml;
            svcForm.querySelector('.crm2-em-comp-foot')?.before(pbox);
          }
          wireSvcRmBtns();
        });

        aiBtn?.addEventListener('click', async () => {
          const raw = String(taBody?.value || '').trim();
          if (!raw) { showMsg('请先输入回复正文草稿'); taBody?.focus(); return; }
          const oldHtml = aiBtn.innerHTML;
          aiBtn.disabled = true;
          aiBtn.textContent = '翻译中…';
          try {
            let translated = '';
            if (typeof window.WA_AI_BRIDGE?.runReply === 'function') {
              if (!window.WA_AI_BRIDGE.isConfigured()) throw new Error('AI 服务尚未配置');
              const r = await window.WA_AI_BRIDGE.runReply({ text: raw, to: '英语', channel: 'email', context: [] });
              translated = String(r?.text || '').trim();
            } else {
              const r = await api('/api/ai/reply', { method: 'POST', body: { text: raw, to: '英语', channel: 'email', context: [] } });
              translated = String(r?.text || '').trim();
            }
            if (translated) {
              svcAiPrevDraft = raw;
              taBody.value = translated;
              syncSvcSubmitState();
              if (aiUndoBtn) aiUndoBtn.hidden = false;
              taBody.focus();
              showMsg('已译为英文，核对后发送（可点撤销还原）');
            }
          } catch (err) {
            showMsg(err?.message || 'AI 翻译暂不可用');
          } finally {
            aiBtn.disabled = false;
            aiBtn.innerHTML = oldHtml;
          }
        });
        aiUndoBtn?.addEventListener('click', () => {
          if (!taBody || !svcAiPrevDraft) return;
          taBody.value = svcAiPrevDraft;
          svcAiPrevDraft = '';
          syncSvcSubmitState();
          aiUndoBtn.hidden = true;
          taBody.focus();
        });

        svcForm.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          if (state.emailServiceSending) return;
          const fd = new FormData(svcForm);
          const toEmail = String(fd.get('toEmail') || '').trim();
          const storeId = String(fd.get('storeId') || '').trim();
          const senderPrefix = emailSanitizeLocal(fd.get('senderPrefix') || '');
          const agentEnglishName = String(fd.get('agentEnglishName') || '').trim();
          const subject = String(fd.get('subject') || '').trim();
          const text = String(fd.get('text') || '').trim();
          if (!toEmail || !subject || !text) {
            showMsg('请完整填写收件人、主题与回复正文');
            return;
          }
          if (!storeId) {
            showMsg('请选择发件店铺域名');
            return;
          }
          state.emailServiceSending = true;
          const subBtn = svcForm.querySelector('[data-em-svc-submit]') || svcForm.querySelector('button[type="submit"]');
          if (subBtn) { subBtn.disabled = true; subBtn.textContent = '发送中…'; }
          let sentOk = false;
          try {
            const res = await api(`/api/crm/emails/service/${encodeURIComponent(svcId)}/reply`, {
              method: 'POST',
              body: {
                toEmail,
                storeId,
                senderPrefix: senderPrefix || undefined,
                agentEnglishName: agentEnglishName || undefined,
                subject,
                text,
                attachments: state.emailServicePendingFiles,
              },
            });
            if (res?.ok) {
              sentOk = true;
              state.emailServiceSending = false;
              state.emailServicePendingFiles = [];
              state.emailServiceIdentityOpen = false;
              showMsg(`工具邮件回复已发出（${res.sender?.address || storeId}）`);
              await loadServiceEmailDetail(svcId, { markRead: false, silent: true });
              state.emailServiceScrollPendingBottom = true;
              renderMainEmailInbox();
              await loadServiceEmails({ silent: true });
              state.emailServiceScrollPendingBottom = true;
              renderMainEmailInbox();
            }
          } catch (err) {
            showMsg(err?.message || '回复发送失败');
          } finally {
            state.emailServiceSending = false;
            if (!sentOk && subBtn && subBtn.isConnected) {
              subBtn.textContent = '发送回复';
              syncSvcSubmitState();
            }
          }
        });
      }

      if (state.emailServiceScrollPendingBottom) {
        const svcScroll = host.querySelector('.crm2-em-svc-scroll');
        if (svcScroll) {
          svcScroll.scrollTop = svcScroll.scrollHeight;
          requestAnimationFrame(() => {
            const cur = document.querySelector('[data-crm2-main-emails] .crm2-em-svc-scroll');
            if (cur) cur.scrollTop = cur.scrollHeight;
          });
        }
        state.emailServiceScrollPendingBottom = false;
      }
      return;
    }

    const filters = [
      ['all', '全部', counts.all],
      ['awaiting', '待回复', counts.awaiting],
      ['unread', '未读', counts.unread],
      ['sent', '已发出', counts.sent],
      ['suppressed', '已退订', counts.suppressed],
    ];
    const threads = state.emailThreads || [];
    const detail = state.emailThreadDetail;
    const curThread = detail?.thread && detail.thread.id === state.emailSelectedThreadId ? detail.thread : null;
    const showCtxPane = Boolean(!state.emailNewComposerOpen && curThread && state.emailCtxOpen);

    const listHtml = state.emailThreadsLoading && !threads.length
      ? '<div class="crm2-em-loading">正在加载邮件会话…</div>'
      : threads.length
        ? threads.map((t) => {
            const dispName = t.customerName || t.customerEmail || '未知发件人';
            const avRef = { id: t.customerId, primaryEmail: t.customerEmail, primaryPhone: t.customerPhone, waAvatarChat: t.waAvatarChat || '' };
            return `<div role="button" tabindex="0" class="crm2-em-row${t.id === state.emailSelectedThreadId && !state.emailNewComposerOpen ? ' active' : ''}${t.unreadCount > 0 ? ' is-unread' : ''}" data-em-open-thread="${esc(t.id)}">
              ${emailAvatarHtml(dispName, t.customerEmail, { unreadDot: t.unreadCount > 0, size: 36, customer: avRef, allowPhoneLookup: true })}
              <div class="crm2-em-row-body">
                <div class="crm2-em-row-top">
                  <span class="crm2-em-row-name">${esc(dispName)}</span>
                  <span class="crm2-em-row-time">${esc(fmtRelShort(t.lastMessageAt))}</span>
                  <button type="button" class="crm2-em-row-menu-btn" data-em-row-menu="${esc(t.id)}" aria-label="更多操作" title="更多操作（支持右键）">
                    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>
                  </button>
                </div>
                <div class="crm2-em-row-subj">${esc(t.subject || '(无主题)')}</div>
                ${t.translatedSubject && t.translatedSubject !== t.subject ? `<div class="crm2-em-row-subj-trans" title="${esc(t.translatedSubject)}">${esc(t.translatedSubject)}</div>` : ''}
                <div class="crm2-em-row-snip">${esc(t.lastSnippet || t.customerEmail)}</div>
                <div class="crm2-em-row-tags">
                  ${emailStoreTagHtml(t.storeId)}
                  ${t.awaitingReply ? '<span class="crm2-pill is-email_reply">待回复</span>' : ''}
                  ${t.unreadCount > 0 ? `<span class="crm2-em-unread-pill">${t.unreadCount}</span>` : ''}
                  ${t.suppressed ? '<span class="crm2-pill is-unsubscribed">已退订</span>' : ''}
                  <span class="crm2-muted" style="margin-left:auto;font-variant-numeric:tabular-nums">${t.messageCount} 封</span>
                </div>
              </div>
            </div>`;
          }).join('')
        : `<div class="crm2-em-empty-list">
            <p>暂无符合条件的邮件会话</p>
            <small class="crm2-muted">客户回复店铺邮箱后将实时进入此处；也可点右上角「写新邮件」通过客户选择器发起 1v1 邮件跟进。</small>
          </div>`;

    const pickedTarget = state.emailNewTarget;
    const pickedIsCust = Boolean(pickedTarget && !pickedTarget.isManualEmail && pickedTarget.id);
    const pickedInitEmail = pickedIsCust
      ? (pickedTarget.primaryEmail || '')
      : (pickedTarget?.email || '');
    const pickedInitStore = pickedIsCust ? (pickedTarget.storeIds?.[0] || '') : '';
    const pickedKnownEmails = pickedIsCust
      ? Array.from(new Set([pickedTarget.primaryEmail, ...(pickedTarget.emails || [])].filter(Boolean)))
      : [];

    const newComposerHtml = state.emailNewComposerOpen
      ? `<div class="crm2-em-new-pick">
          <div class="crm2-em-thread-head" style="padding:0 0 12px">
            <div>
              <h4>写新邮件</h4>
              <div class="crm2-muted">从全站客户选择器挑选收件客户，或直接输入新邮箱自动归档至对应客户档案</div>
            </div>
            <button type="button" class="crm2-btn crm2-btn-sm" data-em-close-new>返回会话列表</button>
          </div>
          <div class="crm2-field">
            <span>目标客户（点击打开客户选择器）</span>
            <button type="button" class="crm2-picker-trigger" id="crm2-em-pick-cust-btn" data-em-pick-cust>
              <div class="crm2-picker-trigger-main">
                ${defaultAvatarSpanHtml()}
                <div class="crm2-picker-trigger-text">
                  <span class="crm2-picker-trigger-name">${esc(pickedIsCust ? (pickedTarget.displayName || pickedTarget.name || pickedTarget.primaryEmail) : '未绑定已有客户（按收件邮箱自动匹配或新建档案）')}</span>
                  <span class="crm2-picker-trigger-sub">${esc(pickedIsCust ? [pickedTarget.primaryEmail || '暂无邮箱', pickedTarget.primaryPhone || '', (pickedTarget.storeIds || []).join(' / ')].filter(Boolean).join(' · ') : '支持在下方直接输入任意收件人邮箱，不会错误绑定至其他客户')}</span>
                </div>
              </div>
              <span class="crm2-picker-trigger-act">${pickedIsCust ? '更换客户' : '选择客户'}</span>
            </button>
          </div>
          ${emailComposerHTML({
            customerId: pickedIsCust ? pickedTarget.id : '',
            toEmails: pickedKnownEmails,
            defaultTo: pickedInitEmail,
            channels: chList,
            defaultStoreId: pickedInitStore,
            globalPolicy: state.emailGlobalPolicy,
            replyThread: null,
            suppressedInfo: null,
            scopeKey: 'inbox-new',
            compactReply: false,
            pickedEmails: pickedKnownEmails,
          })}
        </div>`
      : '';

    const detailHtml = state.emailNewComposerOpen
      ? newComposerHtml
      : state.emailThreadLoading
        ? '<div class="crm2-em-loading">正在加载邮件正文…</div>'
        : curThread
          ? `<div class="crm2-em-detail-pane">
              <div class="crm2-em-thread-head">
                <div class="crm2-em-thread-head-main">
                  <div class="crm2-em-subj-line">
                    <h3>${esc(curThread.subject || '(无主题)')}</h3>
                    ${curThread.subject && !/^\((?:no subject|无主题)\)$/i.test(String(curThread.subject).trim()) ? `<button type="button" class="crm2-btn crm2-btn-xs crm2-em-subj-tr-btn" data-em-translate-subj="${esc(curThread.id)}" data-em-subj-force="${curThread.translatedSubject ? '1' : '0'}" title="使用 AI 将该邮件主题译为中文（自动缓存）">${curThread.translatedSubject ? '重译标题' : '译标题'}</button>` : ''}
                  </div>
                  ${curThread.translatedSubject ? `<div class="crm2-em-subj-trans" data-em-subj-trans-line><span class="crm2-em-subj-trans-tag">译</span><span>${esc(curThread.translatedSubject)}</span></div>` : ''}
                  <div class="crm2-em-route-strip">
                    <strong>${esc(curThread.customerName || curThread.customerEmail)}</strong>
                    ${namePartsHtml(detail.customerSummary || { name: curThread.customerName || '' }, 'email-head')}
                    <code>${esc(curThread.customerEmail)}</code>
                    ${emailStoreTagHtml(curThread.storeId, `${curThread.storeId} · ${curThread.storeDomain}`)}
                    ${curThread.awaitingReply ? '<span class="crm2-pill is-email_reply">待回复</span>' : ''}
                    ${curThread.suppressed ? '<span class="crm2-pill is-unsubscribed">已退订</span>' : ''}
                  </div>
                </div>
                <div class="crm2-btn-row crm2-em-thread-head-acts">
                  ${!readOnlySup && curThread.customerId ? `<button type="button" class="crm2-btn crm2-btn-xs crm2-btn-bc" data-em-enqueue-bc="${esc(curThread.customerId)}" data-em-bc-name="${esc(curThread.customerName || curThread.customerEmail || '')}" title="将该客户挂入群发队列">挂入群发</button>` : ''}
                  ${readOnlySup ? '' : `<button type="button" class="crm2-btn crm2-btn-xs${curThread.awaitingReply ? ' crm2-btn-await-clear' : ''}" data-em-inbox-awaiting="${esc(curThread.id)}" data-em-awaiting="${curThread.awaitingReply ? '0' : '1'}" title="${curThread.awaitingReply ? '标记为无需回复，清除待回复状态与邮件待办' : '重新标记为待回复'}">${curThread.awaitingReply ? '取消待回复' : '标为待回复'}</button>`}
                  <button type="button" class="crm2-btn crm2-btn-xs" data-em-inbox-read="${esc(curThread.id)}" data-em-unread="${curThread.unreadCount > 0 ? '0' : '1'}">${curThread.unreadCount > 0 ? '标为已读' : '标为未读'}</button>
                  <button type="button" class="crm2-btn crm2-btn-xs crm2-btn-danger-soft" data-em-inbox-spam="${esc(curThread.id)}" title="拉黑发件人与 Reply-To，删除该垃圾会话，并自动清理无订单空壳假客户">标为钓鱼/拉黑</button>
                  <button type="button" class="crm2-btn crm2-btn-xs" data-em-toggle-ctx>${state.emailCtxOpen ? '隐藏客户侧栏' : '客户侧栏'}</button>
                  <button type="button" class="crm2-btn crm2-btn-xs crm2-btn-primary" data-em-open-profile="${esc(curThread.customerId)}">客户档案</button>
                </div>
              </div>
              <div class="crm2-em-scroll" data-em-scroll-tid="${esc(curThread.id)}">
                <div class="crm2-em-msgs">${(detail.messages || []).map((m) => emailMessageCardHTML(m, detail.customerSummary || { id: curThread.customerId, primaryEmail: curThread.customerEmail, primaryPhone: curThread.customerPhone, waAvatarChat: curThread.waAvatarChat || '' })).join('')}</div>
              </div>
              <div class="crm2-em-reply-dock">
                ${emailComposerHTML({
                  customerId: curThread.customerId,
                  toEmails: [curThread.customerEmail],
                  defaultTo: curThread.customerEmail,
                  channels: detail.availableChannels || chList,
                  defaultStoreId: detail.defaultStoreId || curThread.storeId,
                  globalPolicy: detail.globalPolicy || state.emailGlobalPolicy,
                  replyThread: curThread,
                  suppressedInfo: curThread.suppression || null,
                  scopeKey: 'inbox-reply',
                  compactReply: true,
                })}
              </div>
            </div>`
          : `<div class="crm2-em-placeholder">
              <div class="crm2-em-ph-icon" aria-hidden="true">✉</div>
              <h4>客户邮件管理工作台</h4>
              <p class="crm2-muted">与 WhatsApp 会话平级的全渠道建联中心：选择左侧邮件查看来源路由、双语翻译与客户上下文，或点下方发起新邮件。</p>
              <button type="button" class="crm2-btn crm2-btn-primary" data-em-start-new>+ 写新邮件</button>
            </div>`;

    host.innerHTML = `
      <header class="crm2-em-topbar">
        <div class="crm2-em-title-wrap">
          <h2>邮件管理</h2>
          ${modeSwitchHtml}
          <span class="crm2-muted">全渠道 1v1 客户邮件工作台 · 来源路由与双语跟进</span>
        </div>
        <div class="crm2-btn-row">
          <span class="crm2-em-chan-pill ${activeCount ? 'is-ok' : ''}">已启域名 ${activeCount}/${chList.length || 7}</span>
          <button type="button" class="crm2-btn crm2-btn-sm crm2-em-blk-btn" data-em-open-blocked title="查看自动拦截的钓鱼/推销邮件记录与黑名单">拦截记录${Number(counts.blocked || 0) > 0 ? `<span class="crm2-em-blk-cnt">${Number(counts.blocked)}</span>` : ''}</button>
          <button type="button" class="crm2-btn crm2-btn-sm" data-em-refresh>刷新</button>
          <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary" data-em-start-new>+ 写新邮件</button>
        </div>
      </header>
      <div class="crm2-em-shell${showCtxPane ? ' has-ctx' : ''}">
        <aside class="crm2-em-sidebar" aria-label="邮件会话列表">
          <div class="crm2-em-sidebar-hd">
            <div class="crm2-em-sidebar-search">
              <input type="search" class="crm2-input" data-em-search value="${esc(state.emailQuery)}" placeholder="${isPiiMasked() ? '搜索客户姓名或邮件主题…' : '搜索客户、邮箱或主题…'}">
              <select class="crm2-select" data-em-store-sel aria-label="按店铺筛选">
                <option value="all">全部店铺</option>
                ${chList.map((c) => `<option value="${esc(c.storeId)}"${state.emailStoreFilter === c.storeId ? ' selected' : ''}>${esc(c.storeId)}</option>`).join('')}
              </select>
            </div>
            <div class="crm2-em-filter-tabs">
              ${filters.map(([id, lbl, cnt]) => `<button type="button" class="crm2-em-ftab${state.emailFilter === id ? ' active' : ''}" data-em-filter="${id}">${lbl}<b>${cnt}</b></button>`).join('')}
            </div>
          </div>
          <div class="crm2-em-list">${listHtml}</div>
        </aside>
        <section class="crm2-em-main">${detailHtml}</section>
        ${showCtxPane ? renderEmailContextPane(detail.customerSummary, curThread) : ''}
      </div>
    `;

    host.querySelectorAll('[data-em-mode]').forEach((b) => {
      b.addEventListener('click', () => switchEmailMode(b.dataset.emMode));
    });
    host.querySelector('[data-em-open-blocked]')?.addEventListener('click', () => {
      openEmailBlockedModal();
    });
    host.querySelector('[data-em-refresh]')?.addEventListener('click', () => {
      loadEmailThreads();
      if (state.emailSelectedThreadId) loadEmailThreadDetail(state.emailSelectedThreadId, { markRead: false, silent: true });
    });
    host.querySelectorAll('[data-em-start-new]').forEach((b) => {
      b.addEventListener('click', () => {
        state.emailNewComposerOpen = true;
        state.emailPendingFiles = [];
        state.emailAiResult = null;
        state.emailAiUndoDraft = '';
        state.emailAiUndoSubject = '';
        renderMainEmailInbox();
      });
    });
    host.querySelector('[data-em-close-new]')?.addEventListener('click', () => {
      state.emailNewComposerOpen = false;
      state.emailPendingFiles = [];
      state.emailAiResult = null;
      state.emailAiUndoDraft = '';
      state.emailAiUndoSubject = '';
      renderMainEmailInbox();
    });
    host.querySelector('[data-em-toggle-ctx]')?.addEventListener('click', () => {
      state.emailCtxOpen = !state.emailCtxOpen;
      renderMainEmailInbox();
    });
    host.querySelector('[data-em-pick-cust]')?.addEventListener('click', () => {
      openCustomerPicker({
        title: '选择发信客户',
        subtitle: '优先筛选有邮箱的客户，也可选择“不绑定客户”直接向新邮箱发信',
        filterMode: 'has_email',
        initialId: pickedIsCust ? pickedTarget.id : '',
        allowManualEmail: true,
        onPick: (picked) => {
          state.emailNewTarget = picked;
          state.emailAiLang = emailInferTargetLang(picked, null, null);
          renderMainEmailInbox();
        },
      });
    });
    host.querySelector('[data-em-clear-picked]')?.addEventListener('click', () => {
      const typed = host.querySelector('form[data-em-composer="inbox-new"] input[name="toEmail"]')?.value?.trim() || '';
      state.emailNewTarget = { isManualEmail: true, email: typed };
      renderMainEmailInbox();
    });
    host.querySelectorAll('[data-em-filter]').forEach((b) => {
      b.addEventListener('click', () => {
        state.emailFilter = b.dataset.emFilter;
        loadEmailThreads();
      });
    });
    host.querySelector('[data-em-store-sel]')?.addEventListener('change', (e) => {
      state.emailStoreFilter = e.target.value;
      loadEmailThreads();
    });
    let qTimer = 0;
    host.querySelector('[data-em-search]')?.addEventListener('input', (e) => {
      state.emailQuery = e.target.value;
      clearTimeout(qTimer);
      qTimer = setTimeout(() => loadEmailThreads({ silent: true }), 260);
    });
    const threadById = new Map(threads.map((t) => [t.id, t]));
    host.querySelectorAll('[data-em-open-thread]').forEach((row) => {
      const tid = row.dataset.emOpenThread;
      const openThis = () => {
        closeEmailThreadContextMenu();
        state.emailNewComposerOpen = false;
        state.emailPendingFiles = [];
        state.emailScrollPendingBottom = true;
        window.WA_ROUTER?.push(window.WA_ROUTER.build('agent.email', { threadId: tid }), { silent: true });
        loadEmailThreadDetail(tid, { markRead: true });
      };
      row.addEventListener('click', (e) => {
        if (e.target?.closest?.('[data-em-row-menu]')) return;
        openThis();
      });
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          if (e.target?.closest?.('[data-em-row-menu]')) return;
          e.preventDefault();
          openThis();
        }
      });
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const th = threadById.get(tid);
        if (th) openEmailThreadContextMenu(th, e.clientX, e.clientY);
      });
    });
    host.querySelectorAll('[data-em-row-menu]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const th = threadById.get(btn.dataset.emRowMenu);
        if (!th) return;
        const r = btn.getBoundingClientRect();
        openEmailThreadContextMenu(th, r.right - 180, r.bottom + 4);
      });
    });
    host.querySelectorAll('[data-em-open-profile]').forEach((b) => {
      b.addEventListener('click', (e) => {
        openProfile(e.currentTarget.dataset.emOpenProfile, { tab: 'email' });
      });
    });
    host.querySelectorAll('[data-em-enqueue-bc]').forEach((b) => {
      b.addEventListener('click', (e) => {
        const targetCid = e.currentTarget.dataset.emEnqueueBc || '';
        const targetNm = e.currentTarget.dataset.emBcName || '该客户';
        if (!targetCid) return;
        enqueueCustomersToBroadcast({
          customerIds: [targetCid],
          label: targetNm,
          sourceEntry: 'email_thread',
        });
      });
    });
    host.querySelectorAll('[data-em-open-poster]').forEach((b) => {
      b.addEventListener('click', (e) => {
        const targetCid = e.currentTarget.dataset.emOpenPoster || '';
        const found = targetCid ? state.allCustomers.find((x) => x.id === targetCid) : null;
        openOrderPosterModal({
          customerId: targetCid,
          customerDetail: found || null,
          fromEmailView: true,
        });
      });
    });
    host.querySelector('[data-em-ctx-wa]')?.addEventListener('click', (e) => {
      const phone = e.currentTarget.dataset.emCtxWa;
      const cid = e.currentTarget.dataset.emCtxCid || '';
      const nm = e.currentTarget.dataset.emCtxName || '';
      const found = cid ? state.allCustomers.find((x) => x.id === cid) : null;
      if (found) openWhatsAppForCustomer(found);
      else if (cid || phone) openWhatsAppForCustomer({ id: cid, primaryPhone: phone, name: nm });
    });
    host.querySelectorAll('[data-crm2-em-ctx] [data-crm2-copy], .crm2-em-thread-head [data-crm2-copy]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        copyText(b.dataset.crm2Copy, b.dataset.crm2CopyMsg || `已复制：${b.dataset.crm2Copy}`);
      });
    });
    host.querySelector('[data-em-inbox-awaiting]')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const nextAwaiting = btn.dataset.emAwaiting === '1';
      try {
        await api(`/api/crm/emails/threads/${encodeURIComponent(btn.dataset.emInboxAwaiting)}/awaiting`, {
          method: 'POST',
          body: { awaiting: nextAwaiting },
        });
        showMsg(nextAwaiting ? '已标记为待回复' : '已取消待回复，关联邮件待办已清除');
        await Promise.all([
          loadEmailThreads({ silent: true }),
          loadEmailThreadDetail(btn.dataset.emInboxAwaiting, { markRead: false, silent: true }),
          loadTodos(),
          loadCustomers(false),
        ]);
      } catch (err) { showMsg(err?.message || '更新待回复状态失败'); }
    });
    host.querySelector('[data-em-inbox-read]')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      try {
        await api(`/api/crm/emails/threads/${encodeURIComponent(btn.dataset.emInboxRead)}/read`, {
          method: 'POST',
          body: { unread: btn.dataset.emUnread === '1' },
        });
        await Promise.all([
          loadEmailThreads({ silent: true }),
          loadEmailThreadDetail(btn.dataset.emInboxRead, { markRead: false, silent: true }),
        ]);
      } catch (err) { showMsg(err?.message || '更新失败'); }
    });
    host.querySelector('[data-em-inbox-spam]')?.addEventListener('click', async () => {
      if (!curThread) return;
      try {
        await markEmailThreadAsSpamAction(curThread);
      } catch (err) {
        showMsg(err?.message || '标记钓鱼/拉黑失败');
      }
    });
    wireEmailAreaEvents(host.querySelector('.crm2-em-main'), {
      maxFiles: Number(state.emailGlobalPolicy?.maxAttachments || 3),
      maxBytes: Number(state.emailGlobalPolicy?.maxAttachmentBytes || 5 * 1024 * 1024),
      onReload: ({ localOnly = false } = {}) => {
        if (localOnly) renderMainEmailInbox();
        else if (state.emailSelectedThreadId) {
          loadEmailThreadDetail(state.emailSelectedThreadId, { markRead: false, silent: true });
          loadEmailThreads({ silent: true });
        }
      },
      onSent: async (res) => {
        state.emailNewComposerOpen = false;
        state.emailNewTarget = null;
        state.emailScrollPendingBottom = true;
        const nextTid = res?.thread?.id || state.emailSelectedThreadId;
        await Promise.all([
          loadEmailThreads({ silent: true }),
          nextTid ? loadEmailThreadDetail(nextTid, { markRead: false, silent: true }) : Promise.resolve(),
          loadTodos(),
          loadCustomers(false),
        ]);
      },
    });

    const nextListEl = host.querySelector('.crm2-em-list');
    if (nextListEl && prevListScroll !== null) nextListEl.scrollTop = prevListScroll;
    const nextMsgEl = host.querySelector('.crm2-em-scroll');
    if (nextMsgEl && curThread) {
      const pinBottom = Boolean(state.emailScrollPendingBottom || prevMsgTid !== curThread.id || wasNearBottom);
      if (pinBottom) {
        nextMsgEl.scrollTop = nextMsgEl.scrollHeight;
        state.emailScrollPendingBottom = false;
        requestAnimationFrame(() => {
          const curEl = document.querySelector('[data-crm2-main-emails] .crm2-em-scroll');
          if (curEl && curEl.dataset.emScrollTid === curThread.id) {
            curEl.scrollTop = curEl.scrollHeight;
          }
        });
        nextMsgEl.querySelectorAll('img.crm2-em-att-thumb').forEach((img) => {
          img.addEventListener('load', () => {
            const curEl = document.querySelector('[data-crm2-main-emails] .crm2-em-scroll');
            if (curEl && curEl.dataset.emScrollTid === curThread.id) curEl.scrollTop = curEl.scrollHeight;
          }, { once: true });
        });
      } else if (prevMsgScroll !== null) {
        nextMsgEl.scrollTop = prevMsgScroll;
      }
    }
  }

  function mountMainEmails() {
    const host = document.querySelector('[data-crm2-main-emails]');
    if (!host || host.dataset.crm2EmMounted === '1') return;
    host.dataset.crm2EmMounted = '1';
    const curRoute = window.WA_ROUTER?.current?.();
    if (curRoute?.name === 'agent.email' && curRoute.params?.threadId) {
      state.emailSelectedThreadId = curRoute.params.threadId;
      loadEmailThreadDetail(state.emailSelectedThreadId, { markRead: true });
    }
    loadEmailThreads();
  }

  // ---- Broadcast Queue & Management Page (群发管理) ----
  const BC_STATUS_META = {
    draft: { label: '草稿·可编辑', cls: 'is-draft' },
    running: { label: '执行中', cls: 'is-running' },
    pending: { label: '排队等配额', cls: 'is-pending' },
    stopped: { label: '已终止·可编辑', cls: 'is-stopped' },
    archived: { label: '已归档·只读', cls: 'is-archived' },
  };
  const BC_CHANNEL_LABELS = {
    wa: 'WhatsApp',
    email: '邮件（不限速）',
    both: 'WA + 邮件双渠道',
  };
  const BC_SOURCE_LABELS = {
    wa_chat: 'WA 会话',
    customer_list: '客户列表',
    customer_list_batch: '列表批量',
    profile: '客户档案',
    email_thread: '邮件往来',
    manual: '手动添加',
  };
  const BC_VARS = [
    ['{{firstName}}', '客户名'],
    ['{{lastName}}', '客户姓'],
    ['{{name}}', '全名'],
    ['{{storeDomain}}', '店铺域名'],
  ];

  function broadcastMarkBadgeHtml(customerId, compact = false) {
    const m = customerId ? state.bcMarks?.[customerId] : null;
    if (!m) return '';
    const parts = [];
    if (m.executedCount > 0) {
      parts.push(`<span class="crm2-bc-mark is-exec" title="已在群发任务中执行 ${m.executedCount} 次${m.lastExecutedAt ? `（最近：${fmtShortTime(m.lastExecutedAt)}）` : ''}">✓ ${compact ? '已群发' : `已群发 ${m.executedCount} 次`}</span>`);
    }
    if (m.queuedCount > 0) {
      const campTip = (m.activeCampaigns || []).map((x) => x.name).join(' / ');
      parts.push(`<span class="crm2-bc-mark is-queued" title="当前在待发群发队列中${campTip ? `：${campTip}` : ''}">${compact ? '待群发' : `待群发 (${m.queuedCount})`}</span>`);
    }
    return parts.join('');
  }

  function bcFmtSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function bcFileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const res = String(reader.result || '');
        const idx = res.indexOf(',');
        resolve(idx >= 0 ? res.slice(idx + 1) : res);
      };
      reader.onerror = () => reject(new Error('读取文件失败'));
      reader.readAsDataURL(file);
    });
  }

  async function uploadBroadcastFile(file) {
    if (!file) throw new Error('未选择文件');
    if (file.size > 10 * 1024 * 1024) throw new Error('单个附件不能超过 10 MB');
    const contentBase64 = await bcFileToBase64(file);
    const res = await api('/api/crm/broadcasts/attachments', {
      method: 'POST',
      body: {
        filename: file.name || 'attachment.bin',
        contentType: file.type || 'application/octet-stream',
        contentBase64,
      },
    });
    return res.attachment;
  }

  function bcAttachmentsHtml(atts, { removable = false, removeAttr = 'data-bc-att-rm' } = {}) {
    const list = Array.isArray(atts) ? atts : [];
    if (!list.length) return '';
    return `<div class="crm2-bc-att-list">${list.map((a) => {
      const attUrl = `/api/crm/broadcasts/attachments/${encodeURIComponent(a.id)}`;
      const thumb = a.isImage
        ? `<a href="${attUrl}?inline=1" target="_blank" rel="noopener" class="crm2-bc-att-thumb-link" title="点击查看大图"><img src="${attUrl}?inline=1" alt="${esc(a.filename)}" class="crm2-bc-att-thumb"></a>`
        : `<a href="${attUrl}" target="_blank" rel="noopener" class="crm2-bc-att-file-ico" title="点击下载附件">📎</a>`;
      return `<div class="crm2-bc-att-chip">
        ${thumb}
        <div class="crm2-bc-att-meta">
          <a href="${attUrl}" target="_blank" rel="noopener" class="crm2-bc-att-name" title="${esc(a.filename)}">${esc(a.filename)}</a>
          <small>${esc(bcFmtSize(a.sizeBytes))}</small>
        </div>
        ${removable ? `<button type="button" class="crm2-bc-att-rm" ${removeAttr}="${esc(a.id)}" aria-label="移除附件">×</button>` : ''}
      </div>`;
    }).join('')}</div>`;
  }

  function syncBroadcastSidebarBadge() {
    const sum = state.bcDashboard?.summary;
    const queuedSum = sum
      ? (Number(sum.activeCount || 0) > 0 ? Number(sum.totalPending || 0) : Number(sum.totalPending || 0))
      : Object.values(state.bcMarks || {}).reduce((acc, m) => acc + (m?.queuedCount > 0 ? 1 : 0), 0);
    document.querySelectorAll('[data-crm2-bc-badge]').forEach((el) => {
      el.textContent = queuedSum > 99 ? '99+' : String(queuedSum);
      el.hidden = queuedSum <= 0;
    });
  }

  async function loadBroadcastMarks({ silent = true } = {}) {
    if (!state.ready || state.user?.role === 'tech') return null;
    try {
      const res = await api('/api/crm/broadcasts/marks');
      if (res?.ok) {
        state.bcMarks = res.marks || {};
        state.bcEditableCampaigns = Array.isArray(res.editableCampaigns) ? res.editableCampaigns : [];
        syncBroadcastSidebarBadge();
        if (!silent) {
          renderUnifiedCustomerTables();
          if (state.drawerOpen && state.detail) renderProfile();
        }
      }
      return res;
    } catch {
      return null;
    }
  }

  async function loadBroadcastTemplates() {
    const res = await api('/api/crm/broadcasts/templates');
    if (res?.ok) state.bcTemplates = Array.isArray(res.items) ? res.items : [];
    return state.bcTemplates;
  }

  function navigateToBroadcastManager(campaignId = '') {
    if (campaignId) state.bcSelectedCampaignId = campaignId;
    if (state.drawerOpen) closeProfile();
    if (isSupervisorOrAdmin() && document.getElementById('master') && !document.getElementById('master').hidden) {
      const tabBtn = document.querySelector('#master [data-master="tab"][data-id="broadcasts"]');
      if (tabBtn) tabBtn.click();
      else window.WA_ROUTER?.push?.(window.WA_ROUTER.build('master.tab', { tab: 'broadcasts' }));
    } else if (window.WA_ROUTER?.push) {
      const url = campaignId
        ? window.WA_ROUTER.build('agent.broadcast', { campaignId })
        : window.WA_ROUTER.build('agent.broadcasts');
      window.WA_ROUTER.push(url);
    } else {
      document.querySelector('[data-nav="broadcasts"]')?.click();
    }
    setTimeout(() => {
      mountMainBroadcasts(true);
    }, 80);
  }

  function showBroadcastEnqueueToast(res, label = '') {
    document.getElementById('crm2-bc-toast')?.remove();
    const added = Number(res?.added || 0);
    const dup = Number(res?.alreadyQueued || 0);
    const cname = res?.campaignName || '默认待发群发队列';
    let msg = '';
    if (added > 0 && dup > 0) msg = `已将 ${added} 位客户挂入「${cname}」（${dup} 位已在队列中）`;
    else if (added > 0) msg = `已将${label ? `「${label}」` : ` ${added} 位客户`}挂入「${cname}」`;
    else msg = `${label ? `「${label}」` : '所选客户'}已在「${cname}」队列中`;

    const bar = document.createElement('div');
    bar.id = 'crm2-bc-toast';
    bar.className = 'crm2-bc-toast';
    bar.setAttribute('role', 'status');
    bar.innerHTML = `
      <span class="crm2-bc-toast-dot" aria-hidden="true"></span>
      <span class="crm2-bc-toast-txt">${esc(msg)}</span>
      <button type="button" class="crm2-btn crm2-btn-xs crm2-btn-primary" data-bc-toast-go>前往群发管理 →</button>
      <button type="button" class="crm2-bc-toast-x" data-bc-toast-close aria-label="关闭提示">×</button>
    `;
    document.body.appendChild(bar);
    const dismiss = () => bar.remove();
    bar.querySelector('[data-bc-toast-close]')?.addEventListener('click', dismiss);
    bar.querySelector('[data-bc-toast-go]')?.addEventListener('click', () => {
      dismiss();
      navigateToBroadcastManager(res?.campaignId || '');
    });
    setTimeout(() => {
      if (bar.isConnected) bar.remove();
    }, 6500);
  }

  async function doEnqueueToBroadcast({ campaignId = '', customerIds = [], customerRef = null, label = '', sourceEntry = 'manual' }) {
    const res = await api('/api/crm/broadcasts/enqueue', {
      method: 'POST',
      body: { campaignId, customerIds, customerRef, sourceEntry },
    });
    await loadBroadcastMarks({ silent: false });
    if (document.querySelector('[data-crm2-main-broadcasts]')) {
      loadBroadcastDashboard({ silent: true, selectId: res.campaignId });
    }
    showBroadcastEnqueueToast(res, label);
    return res;
  }

  function openBroadcastEnqueuePickerModal({ customerIds = [], customerRef = null, label = '', sourceEntry = 'manual' }) {
    document.querySelectorAll('.crm2-bc-picker-modal').forEach((el) => el.remove());
    const editable = state.bcEditableCampaigns || [];
    const wrap = document.createElement('div');
    wrap.className = 'crm2-modal-backdrop crm2-bc-picker-modal';
    wrap.innerHTML = `
      <div class="crm2-modal crm2-bc-modal-sm" role="dialog" aria-modal="true" aria-label="选择目标群发任务包">
        <div class="crm2-modal-head">
          <div>
            <h3>挂入群发队列</h3>
            <p class="crm2-muted" style="margin:2px 0 0;font-size:12px">将 ${esc(label || '所选客户')} 挂入一个可编辑的群发任务包（或一键新建）</p>
          </div>
          <button type="button" class="crm2-bc-close" data-bc-pk-close aria-label="关闭">×</button>
        </div>
        <div class="crm2-bc-pk-body">
          <div class="crm2-bc-pk-list">
            ${editable.map((c) => {
              const st = BC_STATUS_META[c.status] || BC_STATUS_META.draft;
              return `<button type="button" class="crm2-bc-pk-item" data-bc-pk-pick="${esc(c.id)}">
                <div class="crm2-bc-pk-item-l">
                  <strong>${esc(c.name)}</strong>
                  <span class="crm2-bc-pill ${st.cls}">${esc(st.label)}</span>
                </div>
                <span class="crm2-bc-pk-cnt">${Number(c.itemCount || 0)} 位客户 →</span>
              </button>`;
            }).join('')}
          </div>
          <form class="crm2-bc-pk-new" data-bc-pk-form>
            <input type="text" class="crm2-input" name="name" maxlength="80" placeholder="输入新任务包名称（例如：12月老客复购）">
            <button type="submit" class="crm2-btn crm2-btn-primary">新建并挂入</button>
          </form>
        </div>
      </div>
    `;
    document.body.appendChild(wrap);
    const closeModal = () => {
      wrap.remove();
      document.removeEventListener('keydown', onKey);
    };
    const onKey = (ev) => { if (ev.key === 'Escape') closeModal(); };
    document.addEventListener('keydown', onKey);
    wrap.addEventListener('click', (ev) => { if (ev.target === wrap) closeModal(); });
    wrap.querySelector('[data-bc-pk-close]')?.addEventListener('click', closeModal);

    wrap.querySelectorAll('[data-bc-pk-pick]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const cid = btn.dataset.bcPkPick;
        btn.disabled = true;
        try {
          closeModal();
          await doEnqueueToBroadcast({ campaignId: cid, customerIds, customerRef, label, sourceEntry });
        } catch (err) {
          showMsg(err?.message || '挂入群发失败');
        }
      });
    });

    wrap.querySelector('[data-bc-pk-form]')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const nameInput = ev.currentTarget.querySelector('input[name="name"]');
      const name = String(nameInput?.value || '').trim();
      const subBtn = ev.currentTarget.querySelector('button[type="submit"]');
      if (subBtn) subBtn.disabled = true;
      try {
        const created = await api('/api/crm/broadcasts/campaigns', { method: 'POST', body: { name: name || undefined } });
        closeModal();
        await doEnqueueToBroadcast({ campaignId: created.campaign.id, customerIds, customerRef, label, sourceEntry });
      } catch (err) {
        showMsg(err?.message || '新建任务包失败');
        if (subBtn) subBtn.disabled = false;
      }
    });
  }

  async function enqueueCustomersToBroadcast({ customerIds = [], customerRef = null, label = '', sourceEntry = 'manual' } = {}) {
    if (!state.ready || state.user?.role === 'tech') {
      showMsg('当前账号不可操作群发队列');
      return null;
    }
    if (state.user?.role === 'supervisor') {
      showMsg('主管视图为只读监管权限，不能直接挂入坐席群发队列');
      return null;
    }
    await loadBroadcastMarks({ silent: true });
    if ((state.bcEditableCampaigns || []).length >= 2) {
      openBroadcastEnqueuePickerModal({ customerIds, customerRef, label, sourceEntry });
      return null;
    }
    try {
      return await doEnqueueToBroadcast({ customerIds, customerRef, label, sourceEntry });
    } catch (err) {
      showMsg(err?.message || '挂入群发队列失败');
      return null;
    }
  }

  async function enqueueFromChat(chatObj) {
    if (!chatObj) return null;
    if (chatObj.isGroup || String(chatObj.waChat || '').endsWith('@g.us')) {
      showMsg('群聊不支持挂入个人客户群发队列');
      return null;
    }
    const ref = {
      customerId: chatObj._crmId || '',
      phone: chatObj.phone || '',
      email: chatObj.email || '',
      waChat: chatObj.waChat || '',
      legacyId: chatObj.id || '',
    };
    return enqueueCustomersToBroadcast({
      customerRef: ref,
      label: chatObj.name || chatObj.phone || '该客户',
      sourceEntry: 'wa_chat',
    });
  }

  function syncBroadcastLivePolling() {
    if (state.bcPollTimer) {
      clearInterval(state.bcPollTimer);
      state.bcPollTimer = 0;
    }
    const hasHost = Boolean(document.querySelector('#app-shell:not([hidden]) [data-crm2-main-broadcasts], #master:not([hidden]) [data-crm2-main-broadcasts]'));
    const hasActive = Boolean(state.bcDashboard?.summary?.activeCount > 0);
    if (hasHost && hasActive) {
      state.bcPollTimer = setInterval(() => {
        const stillVisible = Boolean(document.querySelector('#app-shell:not([hidden]) [data-crm2-main-broadcasts], #master:not([hidden]) [data-crm2-main-broadcasts]'));
        if (!stillVisible) {
          clearInterval(state.bcPollTimer);
          state.bcPollTimer = 0;
          return;
        }
        loadBroadcastDashboard({ silent: true });
      }, 6000);
    }
  }

  async function loadBroadcastCampaignDetail(campaignId, { silent = false } = {}) {
    const cid = String(campaignId || '').trim();
    if (!cid) {
      state.bcCampaignDetail = null;
      state.bcWorkingAttachments = null;
      renderBroadcastManager();
      return null;
    }
    state.bcSelectedCampaignId = cid;
    if (!silent) {
      state.bcDetailLoading = true;
      renderBroadcastManager();
    }
    try {
      const res = await api(`/api/crm/broadcasts/campaigns/${encodeURIComponent(cid)}`);
      if (res?.ok) {
        const changedCamp = state.bcCampaignDetail?.campaign?.id !== res.campaign?.id;
        state.bcCampaignDetail = { campaign: res.campaign, items: res.items || [] };
        if (changedCamp || !state.bcWorkingAttachments || !res.campaign?.canEdit) {
          state.bcWorkingAttachments = Array.isArray(res.campaign?.attachments) ? res.campaign.attachments.slice() : [];
        }
      }
      return res;
    } catch (err) {
      if (!silent) showMsg(err?.message || '加载任务包详情失败');
      return null;
    } finally {
      state.bcDetailLoading = false;
      renderBroadcastManager();
    }
  }

  async function loadBroadcastDashboard({ silent = false, selectId = '' } = {}) {
    if (!state.ready || state.user?.role === 'tech') return null;
    if (!silent) {
      state.bcLoading = true;
      renderBroadcastManager();
    }
    try {
      const res = await api('/api/crm/broadcasts/dashboard');
      if (res?.ok) {
        state.bcDashboard = res;
        state.bcTemplates = Array.isArray(res.templates) ? res.templates : [];
        syncBroadcastSidebarBadge();
        const camps = Array.isArray(res.campaigns) ? res.campaigns : [];
        let targetId = selectId || state.bcSelectedCampaignId;
        if (!targetId || !camps.some((c) => c.id === targetId)) {
          targetId = res.activeCampaign?.id || camps[0]?.id || '';
        }
        state.bcSelectedCampaignId = targetId;
        if (targetId) {
          await loadBroadcastCampaignDetail(targetId, { silent: true });
        } else {
          state.bcCampaignDetail = null;
          state.bcWorkingAttachments = null;
        }
        syncBroadcastLivePolling();
      }
      return res;
    } catch (err) {
      if (!silent) showMsg(err?.message || '加载群发管理失败');
      return null;
    } finally {
      state.bcLoading = false;
      renderBroadcastManager();
    }
  }

  async function openBroadcastTemplateModal({ onApply = null, initialDraft = null } = {}) {
    document.querySelectorAll('.crm2-bc-tpl-modal').forEach((el) => el.remove());
    const canManageGlobal = state.user?.role === 'admin' || state.user?.role === 'supervisor';
    const isSup = state.user?.role === 'supervisor';
    const wrap = document.createElement('div');
    wrap.className = 'crm2-modal-backdrop crm2-bc-tpl-modal';
    wrap.innerHTML = `
      <div class="crm2-modal crm2-bc-modal-lg" role="dialog" aria-modal="true" aria-label="群发模板库">
        <div class="crm2-modal-head">
          <div>
            <h3>群发模板库（全局通用 & 个人模板）</h3>
            <p class="crm2-muted" style="margin:2px 0 0;font-size:12px">支持动态变量 <code>{{firstName}}</code> / <code>{{lastName}}</code> / <code>{{name}}</code> / <code>{{storeDomain}}</code> 与图片/附件（WA 与邮件双渠道通用）</p>
          </div>
          <button type="button" class="crm2-bc-close" data-bc-tpl-close aria-label="关闭">×</button>
        </div>
        <div class="crm2-bc-tpl-grid">
          <div class="crm2-bc-tpl-list-pane" data-bc-tpl-list>
            <div class="crm2-muted" style="padding:20px;text-align:center">正在加载模板…</div>
          </div>
          <form class="crm2-bc-tpl-editor" data-bc-tpl-form>
            <input type="hidden" name="id" value="">
            <div class="crm2-bc-tpl-ed-head">
              <strong data-bc-tpl-ed-title>${initialDraft ? '存为群发模板' : '新建模板'}</strong>
              <button type="button" class="crm2-btn crm2-btn-xs" data-bc-tpl-reset>清空新建</button>
            </div>
            <div class="crm2-bc-field-row">
              <label class="crm2-bc-field">
                <span>模板名称</span>
                <input type="text" class="crm2-input" name="name" maxlength="80" placeholder="例如：节假日老客回访 / 弃单挽回" value="${esc(initialDraft?.name || '')}">
              </label>
              <label class="crm2-bc-field" style="max-width:165px">
                <span>模板作用域</span>
                <select class="crm2-select" name="scope">
                  ${canManageGlobal ? '<option value="global">全局通用模板（全站可用）</option>' : ''}
                  ${!isSup ? '<option value="personal">我的个人模板</option>' : ''}
                </select>
              </label>
              <label class="crm2-bc-field" style="max-width:140px">
                <span>分类（可选）</span>
                <input type="text" class="crm2-input" name="category" maxlength="40" placeholder="促销 / 回访">
              </label>
            </div>
            <div class="crm2-bc-var-bar">
              <span>插入变量：</span>
              ${BC_VARS.map(([tok, lbl]) => `<button type="button" class="crm2-bc-var-chip" data-bc-tpl-var="${esc(tok)}">${esc(tok)} <em>${esc(lbl)}</em></button>`).join('')}
            </div>
            <label class="crm2-bc-field">
              <span>WhatsApp 群发正文</span>
              <textarea class="crm2-textarea" name="waText" rows="3" placeholder="Hi {{firstName}}! ...">${esc(initialDraft?.waText || '')}</textarea>
            </label>
            <label class="crm2-bc-field">
              <span>邮件主题（使用邮件渠道时）</span>
              <input type="text" class="crm2-input" name="emailSubject" maxlength="200" placeholder="Hi {{firstName}}, exclusive update from {{storeDomain}}" value="${esc(initialDraft?.emailSubject || '')}">
            </label>
            <label class="crm2-bc-field">
              <span>邮件正文</span>
              <textarea class="crm2-textarea" name="emailBody" rows="4" placeholder="Hi {{firstName}},\n\n...">${esc(initialDraft?.emailBody || '')}</textarea>
            </label>
            <div class="crm2-bc-att-box">
              <div class="crm2-bc-att-bar">
                <span>模板图片 / 附件（最多 3 个，单文件 ≤10 MB，WA 与邮件通用）</span>
                <label class="crm2-btn crm2-btn-xs">
                  + 上传图片/附件
                  <input type="file" hidden multiple data-bc-tpl-file>
                </label>
              </div>
              <div data-bc-tpl-atts></div>
            </div>
            <div class="crm2-bc-ed-foot">
              <button type="submit" class="crm2-btn crm2-btn-primary">保存模板</button>
            </div>
          </form>
        </div>
      </div>
    `;
    document.body.appendChild(wrap);

    let tplAtts = Array.isArray(initialDraft?.attachments) ? initialDraft.attachments.slice() : [];
    let lastFocusedTa = wrap.querySelector('textarea[name="waText"]');
    const form = wrap.querySelector('[data-bc-tpl-form]');
    form.querySelectorAll('textarea, input[name="emailSubject"]').forEach((inp) => {
      inp.addEventListener('focus', () => { lastFocusedTa = inp; });
    });

    const closeModal = () => {
      wrap.remove();
      document.removeEventListener('keydown', onKey);
    };
    const onKey = (ev) => { if (ev.key === 'Escape') closeModal(); };
    document.addEventListener('keydown', onKey);
    wrap.addEventListener('click', (ev) => { if (ev.target === wrap) closeModal(); });
    wrap.querySelector('[data-bc-tpl-close]')?.addEventListener('click', closeModal);

    const renderTplAtts = () => {
      const box = wrap.querySelector('[data-bc-tpl-atts]');
      if (!box) return;
      box.innerHTML = tplAtts.length
        ? bcAttachmentsHtml(tplAtts, { removable: true, removeAttr: 'data-bc-tpl-att-rm' })
        : '<div class="crm2-muted" style="font-size:12px">暂无附件（可选上传产品海报、价目表 PDF 等）</div>';
      box.querySelectorAll('[data-bc-tpl-att-rm]').forEach((b) => {
        b.addEventListener('click', () => {
          tplAtts = tplAtts.filter((x) => x.id !== b.dataset.bcTplAttRm);
          renderTplAtts();
        });
      });
    };

    const loadIntoEditor = (t) => {
      form.querySelector('input[name="id"]').value = t ? t.id : '';
      form.querySelector('input[name="name"]').value = t ? (t.name || '') : '';
      const scSel = form.querySelector('select[name="scope"]');
      if (scSel && t) {
        const hasOpt = [...scSel.options].some((o) => o.value === t.scope);
        if (hasOpt) scSel.value = t.scope;
      }
      form.querySelector('input[name="category"]').value = t ? (t.category || '') : '';
      form.querySelector('textarea[name="waText"]').value = t ? (t.waText || '') : '';
      form.querySelector('input[name="emailSubject"]').value = t ? (t.emailSubject || '') : '';
      form.querySelector('textarea[name="emailBody"]').value = t ? (t.emailBody || '') : '';
      tplAtts = t && Array.isArray(t.attachments) ? t.attachments.slice() : [];
      const titleEl = wrap.querySelector('[data-bc-tpl-ed-title]');
      if (titleEl) titleEl.textContent = t ? `编辑模板：${t.name}` : '新建模板';
      renderTplAtts();
    };

    const renderTplList = () => {
      const listEl = wrap.querySelector('[data-bc-tpl-list]');
      if (!listEl) return;
      const items = state.bcTemplates || [];
      if (!items.length) {
        listEl.innerHTML = '<div class="crm2-muted" style="padding:24px 12px;text-align:center">暂无模板，可在右侧创建全局通用或个人群发模板。</div>';
        return;
      }
      const globals = items.filter((t) => t.scope === 'global');
      const personals = items.filter((t) => t.scope !== 'global');
      const cardHtml = (t) => {
        const canEdit = t.scope === 'global' ? canManageGlobal : (!isSup || state.user?.role === 'admin');
        const snippet = (t.waText || t.emailSubject || t.emailBody || '（仅附件模板）').slice(0, 72);
        return `<div class="crm2-bc-tpl-card">
          <div class="crm2-bc-tpl-card-top">
            <strong>${esc(t.name)}</strong>
            <span class="crm2-bc-scope-pill ${t.scope === 'global' ? 'is-global' : 'is-personal'}">${t.scope === 'global' ? '全局通用' : '个人'}</span>
            ${t.category ? `<span class="crm2-tag-chip">${esc(t.category)}</span>` : ''}
          </div>
          <div class="crm2-bc-tpl-snip">${esc(snippet)}</div>
          <div class="crm2-bc-tpl-card-foot">
            <span class="crm2-muted" style="font-size:11.5px">${t.attachments?.length ? `📎 ${t.attachments.length} 个附件` : '纯文本'}</span>
            <div class="crm2-btn-row">
              ${typeof onApply === 'function' ? `<button type="button" class="crm2-btn crm2-btn-xs crm2-btn-primary" data-bc-tpl-apply="${esc(t.id)}">套用</button>` : ''}
              ${canEdit ? `<button type="button" class="crm2-btn crm2-btn-xs" data-bc-tpl-edit="${esc(t.id)}">编辑</button>` : ''}
              ${canEdit ? `<button type="button" class="crm2-btn crm2-btn-xs crm2-btn-danger-soft" data-bc-tpl-del="${esc(t.id)}">删除</button>` : ''}
            </div>
          </div>
        </div>`;
      };
      listEl.innerHTML = `
        ${globals.length ? `<div class="crm2-bc-tpl-sec-lbl">全局通用模板 (${globals.length})</div>${globals.map(cardHtml).join('')}` : ''}
        ${personals.length ? `<div class="crm2-bc-tpl-sec-lbl">我的个人模板 (${personals.length})</div>${personals.map(cardHtml).join('')}` : ''}
      `;
      listEl.querySelectorAll('[data-bc-tpl-apply]').forEach((b) => {
        b.addEventListener('click', () => {
          const hit = items.find((x) => x.id === b.dataset.bcTplApply);
          if (hit && typeof onApply === 'function') {
            onApply(hit);
            closeModal();
          }
        });
      });
      listEl.querySelectorAll('[data-bc-tpl-edit]').forEach((b) => {
        b.addEventListener('click', () => {
          const hit = items.find((x) => x.id === b.dataset.bcTplEdit);
          if (hit) loadIntoEditor(hit);
        });
      });
      listEl.querySelectorAll('[data-bc-tpl-del]').forEach((b) => {
        b.addEventListener('click', async () => {
          const tid = b.dataset.bcTplDel;
          if (!window.confirm('确定删除该群发模板吗？不影响已创建的任务包。')) return;
          try {
            await api(`/api/crm/broadcasts/templates/${encodeURIComponent(tid)}`, { method: 'DELETE' });
            showMsg('模板已删除');
            await loadBroadcastTemplates();
            renderTplList();
            if (document.querySelector('[data-crm2-main-broadcasts]')) loadBroadcastDashboard({ silent: true });
          } catch (err) {
            showMsg(err?.message || '删除模板失败');
          }
        });
      });
    };

    wrap.querySelectorAll('[data-bc-tpl-var]').forEach((b) => {
      b.addEventListener('click', () => {
        const tok = b.dataset.bcTplVar;
        const target = lastFocusedTa || form.querySelector('textarea[name="waText"]');
        if (!target) return;
        const s = target.selectionStart ?? target.value.length;
        const e = target.selectionEnd ?? target.value.length;
        target.value = target.value.slice(0, s) + tok + target.value.slice(e);
        target.focus();
        target.selectionStart = target.selectionEnd = s + tok.length;
      });
    });

    wrap.querySelector('[data-bc-tpl-reset]')?.addEventListener('click', () => loadIntoEditor(null));
    wrap.querySelector('[data-bc-tpl-file]')?.addEventListener('change', async (ev) => {
      const files = [...(ev.target.files || [])];
      ev.target.value = '';
      for (const f of files) {
        if (tplAtts.length >= 3) { showMsg('最多上传 3 个附件'); break; }
        try {
          const att = await uploadBroadcastFile(f);
          tplAtts.push(att);
          renderTplAtts();
        } catch (err) {
          showMsg(err?.message || `上传 ${f.name} 失败`);
        }
      }
    });

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const fd = new FormData(form);
      const name = String(fd.get('name') || '').trim();
      if (!name) { showMsg('请填写模板名称'); return; }
      const btn = form.querySelector('button[type="submit"]');
      if (btn) btn.disabled = true;
      try {
        await api('/api/crm/broadcasts/templates', {
          method: 'POST',
          body: {
            id: String(fd.get('id') || '').trim() || undefined,
            scope: String(fd.get('scope') || (canManageGlobal ? 'global' : 'personal')),
            name,
            category: String(fd.get('category') || '').trim(),
            waText: String(fd.get('waText') || ''),
            emailSubject: String(fd.get('emailSubject') || ''),
            emailBody: String(fd.get('emailBody') || ''),
            attachments: tplAtts.map((a) => a.id),
          },
        });
        showMsg('群发模板已保存');
        await loadBroadcastTemplates();
        loadIntoEditor(null);
        renderTplList();
        if (document.querySelector('[data-crm2-main-broadcasts]')) loadBroadcastDashboard({ silent: true });
      } catch (err) {
        showMsg(err?.message || '保存模板失败');
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    renderTplAtts();
    try {
      await loadBroadcastTemplates();
    } catch {}
    renderTplList();
  }

  function openBroadcastCustomItemModal(item, campaign, waResources = []) {
    if (!item || !campaign) return;
    document.querySelectorAll('.crm2-bc-item-modal').forEach((el) => el.remove());
    const canEdit = Boolean(campaign.canEdit && !item.executed && state.user?.role !== 'supervisor');
    const wrap = document.createElement('div');
    wrap.className = 'crm2-modal-backdrop crm2-bc-item-modal';
    wrap.innerHTML = `
      <div class="crm2-modal crm2-bc-modal-md" role="dialog" aria-modal="true" aria-label="单客群发内容定制与预览">
        <div class="crm2-modal-head">
          <div>
            <h3>单客内容定制与变量预览 · ${esc(item.customerName)}</h3>
            <p class="crm2-muted" style="margin:2px 0 0;font-size:12px">
              ${esc(item.primaryPhone || '无手机号')} · ${esc(item.primaryEmail || '无邮箱')} · 留空则自动继承任务包通用模板与附件
            </p>
          </div>
          <button type="button" class="crm2-bc-close" data-bc-it-close aria-label="关闭">×</button>
        </div>
        <form class="crm2-bc-it-form" data-bc-it-form>
          ${item.executed ? '<div class="crm2-bc-banner is-archived">该客户已执行发送，永久保留执行标记，当前为只读预览。</div>' : ''}
          <div class="crm2-bc-preview-box">
            <div class="crm2-bc-preview-lbl">当前生效预览（已自动替换 <code>{{firstName}}</code> 等变量）</div>
            ${(campaign.channelMode === 'wa' || campaign.channelMode === 'both') ? `<div class="crm2-bc-preview-seg"><strong>WhatsApp：</strong><span>${esc(item.previewWaText || '（未配置文案）')}</span></div>` : ''}
            ${(campaign.channelMode === 'email' || campaign.channelMode === 'both') ? `<div class="crm2-bc-preview-seg"><strong>邮件主题：</strong><span>${esc(item.previewEmailSubject || '（未配置主题）')}</span></div><div class="crm2-bc-preview-seg"><strong>邮件正文：</strong><span>${esc(item.previewEmailBody || '（未配置正文）')}</span></div>` : ''}
          </div>
          ${(campaign.channelMode === 'wa' || campaign.channelMode === 'both') ? `
            <label class="crm2-bc-field">
              <span>指定 WhatsApp 发送账号（可选覆盖）</span>
              <select class="crm2-select" name="waAccountOverride" ${canEdit ? '' : 'disabled'}>
                <option value="">跟随任务包配置</option>
                ${(waResources || []).map((r) => `<option value="${esc(r.accountId)}" ${item.waAccountOverride === r.accountId ? 'selected' : ''}>${esc(r.accountName)}（近1h已发 ${r.used}/${r.limit}）</option>`).join('')}
              </select>
            </label>
            <label class="crm2-bc-field">
              <span>针对该客户的 WhatsApp 定制文案（留空则沿用任务包模板）</span>
              <textarea class="crm2-textarea" name="customWaText" rows="3" placeholder="留空继承任务包文案；支持 {{firstName}}" ${canEdit ? '' : 'disabled'}>${esc(item.customWaText || '')}</textarea>
            </label>
          ` : ''}
          ${(campaign.channelMode === 'email' || campaign.channelMode === 'both') ? `
            <label class="crm2-bc-field">
              <span>针对该客户的邮件定制主题（留空继承）</span>
              <input type="text" class="crm2-input" name="customEmailSubject" maxlength="200" value="${esc(item.customEmailSubject || '')}" ${canEdit ? '' : 'disabled'}>
            </label>
            <label class="crm2-bc-field">
              <span>针对该客户的邮件定制正文（留空继承）</span>
              <textarea class="crm2-textarea" name="customEmailBody" rows="4" ${canEdit ? '' : 'disabled'}>${esc(item.customEmailBody || '')}</textarea>
            </label>
          ` : ''}
          <div class="crm2-bc-att-box">
            <div class="crm2-bc-att-bar">
              <span>该客户专属图片 / 附件（留空则自动使用任务包附件）</span>
              ${canEdit ? `<label class="crm2-btn crm2-btn-xs">+ 上传专属附件<input type="file" hidden multiple data-bc-it-file></label>` : ''}
            </div>
            <div data-bc-it-atts></div>
          </div>
          <div class="crm2-bc-ed-foot">
            ${canEdit ? '<button type="button" class="crm2-btn crm2-btn-ghost" data-bc-it-clear>清空定制（恢复继承模板）</button>' : ''}
            <div style="flex:1"></div>
            <button type="button" class="crm2-btn" data-bc-it-cancel>关闭</button>
            ${canEdit ? '<button type="submit" class="crm2-btn crm2-btn-primary">保存单客定制</button>' : ''}
          </div>
        </form>
      </div>
    `;
    document.body.appendChild(wrap);

    let customAtts = Array.isArray(item.customAttachments) ? item.customAttachments.slice() : [];
    const form = wrap.querySelector('[data-bc-it-form]');
    const closeModal = () => {
      wrap.remove();
      document.removeEventListener('keydown', onKey);
    };
    const onKey = (ev) => { if (ev.key === 'Escape') closeModal(); };
    document.addEventListener('keydown', onKey);
    wrap.addEventListener('click', (ev) => { if (ev.target === wrap) closeModal(); });
    wrap.querySelector('[data-bc-it-close]')?.addEventListener('click', closeModal);
    wrap.querySelector('[data-bc-it-cancel]')?.addEventListener('click', closeModal);

    const renderItAtts = () => {
      const box = wrap.querySelector('[data-bc-it-atts]');
      if (!box) return;
      box.innerHTML = customAtts.length
        ? bcAttachmentsHtml(customAtts, { removable: canEdit, removeAttr: 'data-bc-it-att-rm' })
        : '<div class="crm2-muted" style="font-size:12px">未设置专属附件（将沿用任务包附件）</div>';
      box.querySelectorAll('[data-bc-it-att-rm]').forEach((b) => {
        b.addEventListener('click', () => {
          customAtts = customAtts.filter((x) => x.id !== b.dataset.bcItAttRm);
          renderItAtts();
        });
      });
    };
    renderItAtts();

    wrap.querySelector('[data-bc-it-file]')?.addEventListener('change', async (ev) => {
      const files = [...(ev.target.files || [])];
      ev.target.value = '';
      for (const f of files) {
        if (customAtts.length >= 3) { showMsg('单客最多上传 3 个附件'); break; }
        try {
          const att = await uploadBroadcastFile(f);
          customAtts.push(att);
          renderItAtts();
        } catch (err) {
          showMsg(err?.message || `上传 ${f.name} 失败`);
        }
      }
    });

    wrap.querySelector('[data-bc-it-clear]')?.addEventListener('click', () => {
      const waTa = form.querySelector('textarea[name="customWaText"]'); if (waTa) waTa.value = '';
      const esIn = form.querySelector('input[name="customEmailSubject"]'); if (esIn) esIn.value = '';
      const ebTa = form.querySelector('textarea[name="customEmailBody"]'); if (ebTa) ebTa.value = '';
      const accSel = form.querySelector('select[name="waAccountOverride"]'); if (accSel) accSel.value = '';
      customAtts = [];
      renderItAtts();
    });

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!canEdit) return;
      const fd = new FormData(form);
      const subBtn = form.querySelector('button[type="submit"]');
      if (subBtn) subBtn.disabled = true;
      try {
        await api(`/api/crm/broadcasts/items/${encodeURIComponent(item.id)}`, {
          method: 'PATCH',
          body: {
            customWaText: fd.has('customWaText') ? String(fd.get('customWaText') || '') : undefined,
            customEmailSubject: fd.has('customEmailSubject') ? String(fd.get('customEmailSubject') || '') : undefined,
            customEmailBody: fd.has('customEmailBody') ? String(fd.get('customEmailBody') || '') : undefined,
            waAccountOverride: fd.has('waAccountOverride') ? String(fd.get('waAccountOverride') || '') : undefined,
            customAttachments: customAtts.map((a) => a.id),
          },
        });
        showMsg('已保存该客户的定制群发内容');
        closeModal();
        await loadBroadcastCampaignDetail(campaign.id, { silent: true });
      } catch (err) {
        showMsg(err?.message || '保存单客定制失败');
        if (subBtn) subBtn.disabled = false;
      }
    });
  }

  function renderBroadcastManager() {
    const hosts = [...document.querySelectorAll('[data-crm2-main-broadcasts]')];
    if (!hosts.length) return;
    const isSupReadOnly = state.user?.role === 'supervisor';
    const isMasterView = isSupervisorOrAdmin();
    const dash = state.bcDashboard;
    const sum = dash?.summary || {
      totalCampaigns: 0, activeCount: 0, editableCount: 0, archivedCount: 0,
      totalQueued: 0, totalExecuted: 0, totalPending: 0, totalFailed: 0,
      totalWaSent: 0, totalEmailSent: 0, waHourlyLimit: 10,
    };
    const camps = Array.isArray(dash?.campaigns) ? dash.campaigns : [];
    const waResources = Array.isArray(dash?.waResources) ? dash.waResources : [];
    const emailChannels = Array.isArray(dash?.emailChannels) ? dash.emailChannels : [];
    const templates = Array.isArray(state.bcTemplates) && state.bcTemplates.length
      ? state.bcTemplates
      : (Array.isArray(dash?.templates) ? dash.templates : []);

    const filteredCamps = camps.filter((c) => {
      if (state.bcFilter === 'active') return c.status === 'running' || c.status === 'pending';
      if (state.bcFilter === 'editable') return c.status === 'draft' || c.status === 'stopped';
      if (state.bcFilter === 'archived') return c.status === 'archived';
      return true;
    });

    const curDetail = state.bcCampaignDetail;
    const camp = curDetail?.campaign || null;
    const allItems = Array.isArray(curDetail?.items) ? curDetail.items : [];
    const filteredItems = allItems.filter((it) => {
      if (state.bcItemFilter === 'pending') return !it.executed && it.status !== 'failed' && it.status !== 'skipped';
      if (state.bcItemFilter === 'executed') return Boolean(it.executed);
      if (state.bcItemFilter === 'failed') return it.status === 'failed' || it.waStatus === 'failed' || it.emailStatus === 'failed';
      return true;
    });

    const roleTag = state.user?.role === 'admin'
      ? '管理员全局控制台'
      : (isSupReadOnly ? '主管全局监控 · 只读' : '坐席独立队列');

    const waAccNameMap = new Map();
    for (const r of waResources) {
      if (r?.accountId) {
        waAccNameMap.set(`${r.siteId || ''}:${r.accountId}`, r.accountName || r.accountId);
        if (!waAccNameMap.has(r.accountId)) waAccNameMap.set(r.accountId, r.accountName || r.accountId);
      }
    }
    const resolveWaAccLabel = (accId, siteId = '') => {
      if (!accId) return '';
      return waAccNameMap.get(`${siteId}:${accId}`) || waAccNameMap.get(accId) || accId;
    };

    const waResHtml = waResources.length
      ? waResources.map((r) => {
          const pct = Math.min(100, Math.round((Number(r.used || 0) / Math.max(1, Number(r.limit || 10))) * 100));
          const toneCls = r.remaining <= 0 ? 'is-full' : (r.remaining <= 3 ? 'is-warn' : 'is-ok');
          const online = r.state === 'online' || r.state === 'connected';
          const nextTxt = r.remaining <= 0 && r.nextSlotAt
            ? `已满 · 预计 ${fmtShortTime(r.nextSlotAt)} 释放`
            : `剩余 ${r.remaining} 位可用`;
          return `<div class="crm2-bc-wa-card ${toneCls}">
            <div class="crm2-bc-wa-top">
              <span class="crm2-bc-wa-dot ${online ? 'is-on' : 'is-off'}" title="${online ? '在线' : '未连接'}"></span>
              <strong>${esc(r.accountName || r.accountId)}</strong>
              ${isMasterView && r.siteId ? `<span class="crm2-store-tag">${esc(r.siteId)}</span>` : ''}
              <span class="crm2-bc-wa-ratio">${r.used} / ${r.limit} 人·时</span>
            </div>
            <div class="crm2-bc-wa-bar"><span style="width:${pct}%"></span></div>
            <div class="crm2-bc-wa-sub">${esc(nextTxt)}</div>
          </div>`;
        }).join('')
      : '<div class="crm2-bc-wa-empty">暂未检测到在线 WhatsApp 账号（不影响邮件群发，邮件无每小时限额）</div>';

    const campItemStatusBadge = (label, st, err) => {
      if (st === 'na') return '';
      const map = {
        pending: ['待发', 'is-wait'],
        sent: ['已发', 'is-ok'],
        failed: ['失败', 'is-err'],
        skipped: ['跳过', 'is-skip'],
      };
      const [txt, cls] = map[st] || [st, 'is-wait'];
      return `<span class="crm2-bc-ch-pill ${cls}" ${err ? `title="${esc(err)}"` : ''}>${esc(label)}: ${esc(txt)}</span>`;
    };

    const renderStageHtml = () => {
      if (state.bcLoading && !dash) {
        return '<div class="crm2-bc-empty-stage">正在加载群发任务数据与账号配额…</div>';
      }
      if (!camp) {
        return `<div class="crm2-bc-empty-stage">
          <h4>还没有选中的群发任务包</h4>
          <p class="crm2-muted">你可以在「WhatsApp 会话右键菜单」「客户列表」「客户档案」或「邮件管理」中直接点击 <strong>挂入群发</strong>，系统会自动创建待发任务包；也可以点击右上角「+ 新建任务包」。</p>
          ${!isSupReadOnly ? '<button type="button" class="crm2-btn crm2-btn-primary" data-bc-new-camp>+ 新建群发任务包</button>' : ''}
        </div>`;
      }

      const stMeta = BC_STATUS_META[camp.status] || BC_STATUS_META.draft;
      const canEdit = Boolean(camp.canEdit && !isSupReadOnly);
      const canStop = Boolean(camp.canStop && !isSupReadOnly);
      const workingAtts = Array.isArray(state.bcWorkingAttachments) ? state.bcWorkingAttachments : (camp.attachments || []);
      const campPct = camp.stats.total > 0 ? Math.round((camp.stats.executed / camp.stats.total) * 100) : 0;
      const showWa = camp.channelMode === 'wa' || camp.channelMode === 'both';
      const showEm = camp.channelMode === 'email' || camp.channelMode === 'both';

      const globalTpls = templates.filter((t) => t.scope === 'global');
      const personalTpls = templates.filter((t) => t.scope !== 'global');

      let stateBanner = '';
      if (camp.status === 'archived') {
        stateBanner = `<div class="crm2-bc-banner is-archived">✓ 该任务包已于 ${esc(fmtShortTime(camp.archivedAt || camp.completedAt || camp.updatedAt))} 自动归档为只读历史记录（已执行 ${camp.stats.executed}/${camp.stats.total} 位客户），永久保留记录，不可修改或删除。</div>`;
      } else if (camp.status === 'pending') {
        stateBanner = `<div class="crm2-bc-banner is-pending">⏳ 当前 WhatsApp 账号已达每小时 ${sum.waHourlyLimit || 10} 位客户限额，任务包自动排队等待配额释放${camp.nextDispatchAt ? `（预计 ${esc(fmtShortTime(camp.nextDispatchAt))} 继续发送）` : ''}。你可随时点击「终止任务」回到可编辑态，已执行客户标记永久保留，不会重复发送。</div>`;
      } else if (camp.status === 'running') {
        stateBanner = `<div class="crm2-bc-banner is-running">🚀 事务任务包正在后台按规则自动执行中（同一坐席严禁并行其他任务包）。如需修改剩余未发客户，可点击「终止任务」。</div>`;
      } else if (camp.status === 'stopped') {
        stateBanner = `<div class="crm2-bc-banner is-stopped">⏸ 任务包已终止并重新开放编辑：已执行的 ${camp.stats.executed} 位客户永久保留标记（再次启动不会重复发送），可继续调整文案、增删未发客户，或重新点击「开始执行」。</div>`;
      }

      return `
        <div class="crm2-bc-stage-head">
          <div class="crm2-bc-stage-title-row">
            ${canEdit
              ? `<input type="text" class="crm2-input crm2-bc-title-in" data-bc-camp-name value="${esc(camp.name)}" maxlength="100" aria-label="任务包名称">`
              : `<h3>${esc(camp.name)}</h3>`}
            <span class="crm2-bc-pill ${stMeta.cls}">${esc(stMeta.label)}</span>
            ${isMasterView && camp.ownerSite ? `<span class="crm2-store-tag">坐席：${esc(camp.ownerSite)}</span>` : ''}
          </div>
          <div class="crm2-btn-row">
            ${canEdit ? '<button type="button" class="crm2-btn" data-bc-save-camp>保存配置</button>' : ''}
            ${canEdit ? '<button type="button" class="crm2-btn crm2-btn-green" data-bc-start-camp>开始执行</button>' : ''}
            ${canStop ? '<button type="button" class="crm2-btn crm2-btn-danger" data-bc-stop-camp>终止任务</button>' : ''}
            ${canEdit && camp.stats.executed > 0 ? '<button type="button" class="crm2-btn" data-bc-archive-camp title="立即归档为只读记录，不再继续发送剩余客户">手动归档</button>' : ''}
            ${canEdit && camp.stats.executed === 0 ? '<button type="button" class="crm2-btn crm2-btn-danger-soft" data-bc-delete-camp>删除草稿</button>' : ''}
          </div>
        </div>
        ${stateBanner}
        <div class="crm2-bc-progress-strip">
          <div class="crm2-bc-progress-meta">
            <span>执行进度：<strong>${camp.stats.executed} / ${camp.stats.total}</strong> 位客户（${campPct}%）</span>
            <span>WA 已发 <b>${camp.stats.waSent}</b>${camp.stats.waPending ? ` / 待发 ${camp.stats.waPending}` : ''} · 邮件已发 <b>${camp.stats.emailSent}</b>${camp.stats.emailPending ? ` / 待发 ${camp.stats.emailPending}` : ''}${camp.stats.failed ? ` · <em class="crm2-bc-err-txt">失败 ${camp.stats.failed}</em>` : ''}</span>
          </div>
          <div class="crm2-bc-progress-bar"><span style="width:${campPct}%"></span></div>
        </div>

        <details class="crm2-bc-config-card" ${canEdit ? 'open' : ''}>
          <summary class="crm2-bc-config-sum">
            <span class="crm2-bc-config-sum-l">群发渠道、模板与图文附件配置</span>
            <span class="crm2-bc-config-sum-r">
              <small class="crm2-muted">${esc(BC_CHANNEL_LABELS[camp.channelMode] || camp.channelMode)}${workingAtts.length ? ` · 📎 ${workingAtts.length} 个附件` : ''}</small>
              <span class="crm2-bc-chevron" aria-hidden="true">▾</span>
            </span>
          </summary>
          <div class="crm2-bc-config-body" data-bc-config-form>
            <div class="crm2-bc-field-row">
              <label class="crm2-bc-field" style="max-width:210px">
                <span>发送渠道</span>
                <select class="crm2-select" name="channelMode" ${canEdit ? '' : 'disabled'}>
                  <option value="wa" ${camp.channelMode === 'wa' ? 'selected' : ''}>仅 WhatsApp（≤10人/号/时）</option>
                  <option value="email" ${camp.channelMode === 'email' ? 'selected' : ''}>仅邮件（不限速）</option>
                  <option value="both" ${camp.channelMode === 'both' ? 'selected' : ''}>WhatsApp + 邮件双渠道</option>
                </select>
              </label>
              <label class="crm2-bc-field" style="max-width:240px" ${showWa ? '' : 'hidden'} data-bc-wa-only>
                <span>WhatsApp 发送账号</span>
                <select class="crm2-select" name="waAccountId" ${canEdit ? '' : 'disabled'}>
                  <option value="auto" ${!camp.waAccountId || camp.waAccountId === 'auto' ? 'selected' : ''}>自动分配（优先可用配额在线号）</option>
                  ${waResources.filter((r) => !camp.ownerSite || r.siteId === camp.ownerSite).map((r) => `<option value="${esc(r.accountId)}" ${camp.waAccountId === r.accountId ? 'selected' : ''}>${esc(r.accountName)}（${r.used}/${r.limit}）</option>`).join('')}
                </select>
              </label>
              <label class="crm2-bc-field" style="max-width:240px" ${showEm ? '' : 'hidden'} data-bc-em-only>
                <span>邮件发件店铺域</span>
                <select class="crm2-select" name="emailStoreId" ${canEdit ? '' : 'disabled'}>
                  <option value="">请选择店铺域名…</option>
                  ${emailChannels.map((ch) => `<option value="${esc(ch.storeId)}" ${camp.emailStoreId === ch.storeId ? 'selected' : ''}>${esc(ch.storeId)} · ${esc(ch.storeDomain || ch.domain || '')}</option>`).join('')}
                </select>
              </label>
              <div class="crm2-bc-field">
                <span>快速套用群发模板</span>
                <div class="crm2-bc-inline-ctl">
                  <select class="crm2-select" data-bc-tpl-pick ${canEdit ? '' : 'disabled'}>
                    <option value="">选择全局通用 / 个人模板…</option>
                    ${globalTpls.length ? `<optgroup label="全局通用模板">${globalTpls.map((t) => `<option value="${esc(t.id)}" ${camp.templateId === t.id ? 'selected' : ''}>[全局] ${esc(t.name)}</option>`).join('')}</optgroup>` : ''}
                    ${personalTpls.length ? `<optgroup label="我的个人模板">${personalTpls.map((t) => `<option value="${esc(t.id)}" ${camp.templateId === t.id ? 'selected' : ''}>[个人] ${esc(t.name)}</option>`).join('')}</optgroup>` : ''}
                  </select>
                  ${canEdit ? '<button type="button" class="crm2-btn crm2-btn-sm" data-bc-tpl-apply-now>套用</button>' : ''}
                  ${canEdit ? '<button type="button" class="crm2-btn crm2-btn-sm" data-bc-save-as-tpl>存为模板</button>' : ''}
                </div>
              </div>
            </div>

            ${canEdit ? `<div class="crm2-bc-var-bar">
              <span>动态变量（点击插入当前输入框）：</span>
              ${BC_VARS.map(([tok, lbl]) => `<button type="button" class="crm2-bc-var-chip" data-bc-camp-var="${esc(tok)}">${esc(tok)} <em>${esc(lbl)}</em></button>`).join('')}
            </div>` : ''}

            <label class="crm2-bc-field" ${showWa ? '' : 'hidden'} data-bc-wa-only>
              <span>WhatsApp 通用群发文案</span>
              <textarea class="crm2-textarea" name="waText" rows="3" placeholder="Hi {{firstName}}! ..." ${canEdit ? '' : 'disabled'}>${esc(camp.waText || '')}</textarea>
            </label>

            <div class="crm2-bc-field-row" ${showEm ? '' : 'hidden'} data-bc-em-only>
              <label class="crm2-bc-field">
                <span>邮件通用主题</span>
                <input type="text" class="crm2-input" name="emailSubject" maxlength="200" placeholder="Hi {{firstName}}, ..." value="${esc(camp.emailSubject || '')}" ${canEdit ? '' : 'disabled'}>
              </label>
              <label class="crm2-bc-field" style="max-width:170px">
                <span>发件英文名（可选）</span>
                <input type="text" class="crm2-input" name="emailAgentEnName" maxlength="60" placeholder="例如 Jessica" value="${esc(camp.emailAgentEnName || '')}" ${canEdit ? '' : 'disabled'}>
              </label>
            </div>

            <label class="crm2-bc-field" ${showEm ? '' : 'hidden'} data-bc-em-only>
              <span>邮件通用正文</span>
              <textarea class="crm2-textarea" name="emailBody" rows="4" placeholder="Hi {{firstName}},\n\n..." ${canEdit ? '' : 'disabled'}>${esc(camp.emailBody || '')}</textarea>
            </label>

            <div class="crm2-bc-att-box">
              <div class="crm2-bc-att-bar">
                <span>图片与附件（最多 3 个，单文件 ≤10 MB，WhatsApp 与邮件双渠道发送）</span>
                ${canEdit ? `<label class="crm2-btn crm2-btn-xs">+ 上传图片 / 附件<input type="file" hidden multiple data-bc-camp-file></label>` : ''}
              </div>
              ${workingAtts.length
                ? bcAttachmentsHtml(workingAtts, { removable: canEdit, removeAttr: 'data-bc-camp-att-rm' })
                : '<div class="crm2-muted" style="font-size:12px">未上传附件（支持 PNG/JPG/WebP 图片、PDF 价目表、文档等）</div>'}
            </div>
          </div>
        </details>

        <div class="crm2-bc-items-card">
          <div class="crm2-bc-items-head">
            <div class="crm2-bc-items-title">
              <h4>队列客户明细 (${allItems.length})</h4>
              <div class="crm2-bc-subtabs">
                ${[
                  ['all', `全部 ${allItems.length}`],
                  ['pending', `待执行 ${allItems.filter((x) => !x.executed && x.status !== 'failed' && x.status !== 'skipped').length}`],
                  ['executed', `已执行 ${allItems.filter((x) => x.executed).length}`],
                  ['failed', `失败 ${allItems.filter((x) => x.status === 'failed' || x.waStatus === 'failed' || x.emailStatus === 'failed').length}`],
                ].map(([k, l]) => `<button type="button" class="crm2-chip${state.bcItemFilter === k ? ' active' : ''}" data-bc-it-filter="${k}">${esc(l)}</button>`).join('')}
              </div>
            </div>
          </div>
          ${filteredItems.length
            ? `<div class="crm2-bc-table-wrap">
                <table class="crm2-bc-table">
                  <thead>
                    <tr>
                      <th>客户与联系方式</th>
                      <th>群发内容预览</th>
                      <th>执行状态与标记</th>
                      <th style="text-align:right">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${filteredItems.map((it) => {
                      const previewStr = showWa
                        ? (it.previewWaText || '（未填 WA 文案）')
                        : (it.previewEmailSubject || it.previewEmailBody || '（未填邮件内容）');
                      const errTip = [it.waError, it.emailError].filter(Boolean).join(' | ');
                      return `<tr class="${it.executed ? 'is-executed' : ''}">
                        <td>
                          <div class="crm2-bc-cust-main">
                            ${rankBadgeHtml(normTier(it.customerTier), 'sm')}
                            <button type="button" class="crm2-name-link" data-bc-open-profile="${esc(it.customerId)}">${esc(it.customerName)}</button>
                            ${it.sourceEntry ? `<span class="crm2-bc-src-tag">${esc(BC_SOURCE_LABELS[it.sourceEntry] || it.sourceEntry)}</span>` : ''}
                          </div>
                          <div class="crm2-bc-cust-sub">
                            <span>${esc(it.primaryPhone || '无手机号')}</span>
                            ${it.primaryEmail ? `<span>${esc(it.primaryEmail)}</span>` : ''}
                          </div>
                        </td>
                        <td>
                          <div class="crm2-bc-content-cell">
                            ${it.hasCustomContent ? '<span class="crm2-bc-custom-pill">定制内容</span>' : '<span class="crm2-bc-inherit-pill">通用模板</span>'}
                            ${it.effectiveAttachmentCount ? `<span class="crm2-bc-att-cnt-pill">📎 ${it.effectiveAttachmentCount}</span>` : ''}
                            <div class="crm2-bc-preview-snip" title="${esc(previewStr)}">${esc(previewStr.slice(0, 90))}${previewStr.length > 90 ? '…' : ''}</div>
                          </div>
                        </td>
                        <td>
                          <div class="crm2-bc-st-cell">
                            ${it.executed ? `<span class="crm2-bc-exec-badge" title="执行时间：${esc(fmtShortTime(it.executedAt))}">✓ 已执行</span>` : ''}
                            ${campItemStatusBadge('WA', it.waStatus, it.waError)}
                            ${campItemStatusBadge('邮件', it.emailStatus, it.emailError)}
                            ${it.waAccountUsed ? `<small class="crm2-bc-acc-tag" title="发送账号：${esc(resolveWaAccLabel(it.waAccountUsed, camp.ownerSite))}">${esc(resolveWaAccLabel(it.waAccountUsed, camp.ownerSite))}</small>` : ''}
                          </div>
                          ${errTip ? `<div class="crm2-bc-err-line" title="${esc(errTip)}">${esc(errTip.slice(0, 80))}</div>` : ''}
                        </td>
                        <td class="crm2-nowrap" style="text-align:right">
                          <div class="crm2-row-ops" style="justify-content:flex-end">
                            <button type="button" class="crm2-btn crm2-btn-xs" data-bc-it-edit="${esc(it.id)}">${canEdit && !it.executed ? '定制/预览' : '查看预览'}</button>
                            ${canEdit && !it.executed ? `<button type="button" class="crm2-btn crm2-btn-xs crm2-btn-danger-soft" data-bc-it-rm="${esc(it.id)}">移除</button>` : ''}
                          </div>
                        </td>
                      </tr>`;
                    }).join('')}
                  </tbody>
                </table>
              </div>`
            : `<div class="crm2-muted" style="padding:26px 14px;text-align:center">${allItems.length ? '当前筛选条件下暂无匹配客户。' : '该任务包暂无挂入客户，可从 WhatsApp 会话右键、客户列表、客户档案或邮件管理一键挂入。'}</div>`}
        </div>
      `;
    };

    const fullHtml = `
      <div class="crm2-bc-page">
        <div class="crm2-bc-topbar">
          <div class="crm2-bc-topbar-l">
            <h2>群发管理</h2>
            <span class="crm2-bc-role-pill">${esc(roleTag)}</span>
            <span class="crm2-bc-rule-pill" title="防封控确定性规则">WA 单号 ≤ ${sum.waHourlyLimit || 10}人/小时 · 邮件不限速 · 串行事务执行 · 完成自动归档</span>
          </div>
          <div class="crm2-btn-row">
            <button type="button" class="crm2-btn" data-bc-open-tpls>模板库 (${templates.length})</button>
            ${!isSupReadOnly ? '<button type="button" class="crm2-btn crm2-btn-primary" data-bc-new-camp>+ 新建任务包</button>' : ''}
            <button type="button" class="crm2-btn" data-bc-refresh>刷新</button>
          </div>
        </div>

        <div class="crm2-bc-dash">
          <div class="crm2-bc-kpis">
            <div class="crm2-bc-kpi ${sum.activeCount > 0 ? 'is-live' : ''}">
              <small>进行中 / 排队任务包</small>
              <strong>${sum.activeCount}</strong>
              <span>${dash?.activeCampaign ? `当前：${esc(dash.activeCampaign.name.slice(0, 18))}` : (isSupReadOnly ? '当前全部坐席空闲' : '空闲 · 可发起新任务包')}</span>
            </div>
            <div class="crm2-bc-kpi">
              <small>队列客户总数</small>
              <strong>${sum.totalQueued}</strong>
              <span>待执行 ${sum.totalPending} · 失败 ${sum.totalFailed}</span>
            </div>
            <div class="crm2-bc-kpi is-ok">
              <small>累计已执行客户</small>
              <strong>${sum.totalExecuted}</strong>
              <span>WA ${sum.totalWaSent} · 邮件 ${sum.totalEmailSent}</span>
            </div>
            <div class="crm2-bc-kpi">
              <small>已归档只读任务包</small>
              <strong>${sum.archivedCount}</strong>
              <span>全部 ${sum.totalCampaigns} 个（可编辑 ${sum.editableCount}）</span>
            </div>
          </div>
          <div class="crm2-bc-resources">
            <div class="crm2-bc-res-head">
              <strong>群发资源配额监控（近 60 分钟滚动窗口）</strong>
              <span class="crm2-bc-em-res-chip"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg><span>邮件渠道：已就绪 ${emailChannels.length} 个发件域 · 无每小时发送限额</span></span>
            </div>
            <div class="crm2-bc-wa-grid">${waResHtml}</div>
          </div>
        </div>

        <div class="crm2-bc-workspace">
          <aside class="crm2-bc-rail">
            <div class="crm2-bc-rail-tabs">
              ${[
                ['all', `全部 ${camps.length}`],
                ['active', `进行中 ${sum.activeCount}`],
                ['editable', `可编辑 ${sum.editableCount}`],
                ['archived', `归档 ${sum.archivedCount}`],
              ].map(([k, l]) => `<button type="button" class="crm2-bc-rtab${state.bcFilter === k ? ' active' : ''}" data-bc-camp-filter="${k}">${esc(l)}</button>`).join('')}
            </div>
            <div class="crm2-bc-rail-list">
              ${filteredCamps.length
                ? filteredCamps.map((c) => {
                    const sm = BC_STATUS_META[c.status] || BC_STATUS_META.draft;
                    const active = camp && camp.id === c.id;
                    const pct = c.stats.total > 0 ? Math.round((c.stats.executed / c.stats.total) * 100) : 0;
                    return `<button type="button" class="crm2-bc-camp-card${active ? ' active' : ''}" data-bc-pick-camp="${esc(c.id)}">
                      <div class="crm2-bc-cc-top">
                        <strong>${esc(c.name)}</strong>
                        <span class="crm2-bc-pill ${sm.cls}">${esc(sm.label)}</span>
                      </div>
                      <div class="crm2-bc-cc-meta">
                        <span>${esc(BC_CHANNEL_LABELS[c.channelMode] || c.channelMode)}</span>
                        ${isMasterView && c.ownerSite ? `<span>· ${esc(c.ownerSite)}</span>` : ''}
                        <span>· ${c.stats.executed}/${c.stats.total} 人</span>
                      </div>
                      <div class="crm2-bc-cc-bar"><span style="width:${pct}%"></span></div>
                    </button>`;
                  }).join('')
                : '<div class="crm2-muted" style="padding:20px 12px;text-align:center;font-size:12.5px">当前分类下暂无任务包</div>'}
            </div>
          </aside>
          <section class="crm2-bc-stage">${renderStageHtml()}</section>
        </div>
      </div>
    `;

    for (const host of hosts) {
      host.innerHTML = fullHtml;

      const collectCampaignPayload = () => {
        const box = host.querySelector('[data-bc-config-form]');
        const nameEl = host.querySelector('[data-bc-camp-name]');
        if (!box || !camp) return null;
        return {
          name: nameEl ? nameEl.value.trim() : camp.name,
          channelMode: box.querySelector('select[name="channelMode"]')?.value || camp.channelMode,
          waAccountId: box.querySelector('select[name="waAccountId"]')?.value || 'auto',
          emailStoreId: box.querySelector('select[name="emailStoreId"]')?.value || '',
          emailAgentEnName: box.querySelector('input[name="emailAgentEnName"]')?.value || '',
          templateId: box.querySelector('[data-bc-tpl-pick]')?.value || '',
          waText: box.querySelector('textarea[name="waText"]')?.value || '',
          emailSubject: box.querySelector('input[name="emailSubject"]')?.value || '',
          emailBody: box.querySelector('textarea[name="emailBody"]')?.value || '',
          attachments: (Array.isArray(state.bcWorkingAttachments) ? state.bcWorkingAttachments : (camp.attachments || [])).map((a) => a.id),
        };
      };

      const saveCurrentCampaign = async ({ silent = false } = {}) => {
        if (!camp || !camp.canEdit || isSupReadOnly) return null;
        const payload = collectCampaignPayload();
        if (!payload) return null;
        const res = await api(`/api/crm/broadcasts/campaigns/${encodeURIComponent(camp.id)}`, {
          method: 'PATCH',
          body: payload,
        });
        if (!silent) showMsg('任务包配置已保存');
        return res;
      };

      let lastCampFocus = host.querySelector('[data-bc-config-form] textarea[name="waText"]') || host.querySelector('[data-bc-config-form] textarea[name="emailBody"]');
      host.querySelectorAll('[data-bc-config-form] textarea, [data-bc-config-form] input[name="emailSubject"]').forEach((inp) => {
        inp.addEventListener('focus', () => { lastCampFocus = inp; });
      });

      host.querySelector('[data-bc-config-form] select[name="channelMode"]')?.addEventListener('change', (ev) => {
        const mode = ev.target.value;
        const sWa = mode === 'wa' || mode === 'both';
        const sEm = mode === 'email' || mode === 'both';
        host.querySelectorAll('[data-bc-wa-only]').forEach((el) => { el.hidden = !sWa; });
        host.querySelectorAll('[data-bc-em-only]').forEach((el) => { el.hidden = !sEm; });
      });

      host.querySelectorAll('[data-bc-camp-var]').forEach((b) => {
        b.addEventListener('click', () => {
          const tok = b.dataset.bcCampVar;
          const target = lastCampFocus || host.querySelector('[data-bc-config-form] textarea[name="waText"]');
          if (!target) return;
          const s = target.selectionStart ?? target.value.length;
          const e = target.selectionEnd ?? target.value.length;
          target.value = target.value.slice(0, s) + tok + target.value.slice(e);
          target.focus();
          target.selectionStart = target.selectionEnd = s + tok.length;
        });
      });

      host.querySelector('[data-bc-refresh]')?.addEventListener('click', () => loadBroadcastDashboard());
      host.querySelector('[data-bc-open-tpls]')?.addEventListener('click', () => {
        openBroadcastTemplateModal({
          onApply: (camp && camp.canEdit && !isSupReadOnly)
            ? async (tpl) => {
                state.bcWorkingAttachments = Array.isArray(tpl.attachments) ? tpl.attachments.slice() : [];
                const canEmail = emailChannels.length > 0;
                const mode = (tpl.waText && tpl.emailBody && canEmail)
                  ? 'both'
                  : (tpl.emailBody && !tpl.waText && canEmail ? 'email' : (camp.channelMode || 'wa'));
                try {
                  await api(`/api/crm/broadcasts/campaigns/${encodeURIComponent(camp.id)}`, {
                    method: 'PATCH',
                    body: {
                      templateId: tpl.id,
                      channelMode: mode,
                      emailStoreId: (mode === 'email' || mode === 'both') ? (camp.emailStoreId || emailChannels[0]?.storeId || '') : camp.emailStoreId,
                      waText: tpl.waText || '',
                      emailSubject: tpl.emailSubject || '',
                      emailBody: tpl.emailBody || '',
                      attachments: state.bcWorkingAttachments.map((a) => a.id),
                    },
                  });
                  showMsg(`已套用模板「${tpl.name}」`);
                  await loadBroadcastDashboard({ silent: true, selectId: camp.id });
                } catch (err) {
                  showMsg(err?.message || '套用模板失败');
                }
              }
            : null,
        });
      });

      host.querySelector('[data-bc-tpl-apply-now]')?.addEventListener('click', async () => {
        if (!camp || !camp.canEdit) return;
        const tid = host.querySelector('[data-bc-tpl-pick]')?.value || '';
        const tpl = templates.find((t) => t.id === tid);
        if (!tpl) { showMsg('请先选择一个模板'); return; }
        state.bcWorkingAttachments = Array.isArray(tpl.attachments) ? tpl.attachments.slice() : [];
        try {
          await api(`/api/crm/broadcasts/campaigns/${encodeURIComponent(camp.id)}`, {
            method: 'PATCH',
            body: {
              templateId: tpl.id,
              waText: tpl.waText || '',
              emailSubject: tpl.emailSubject || '',
              emailBody: tpl.emailBody || '',
              attachments: state.bcWorkingAttachments.map((a) => a.id),
            },
          });
          showMsg(`已套用模板「${tpl.name}」`);
          await loadBroadcastDashboard({ silent: true, selectId: camp.id });
        } catch (err) {
          showMsg(err?.message || '套用模板失败');
        }
      });

      host.querySelector('[data-bc-save-as-tpl]')?.addEventListener('click', () => {
        const p = collectCampaignPayload();
        openBroadcastTemplateModal({
          initialDraft: {
            name: p?.name || '',
            waText: p?.waText || '',
            emailSubject: p?.emailSubject || '',
            emailBody: p?.emailBody || '',
            attachments: Array.isArray(state.bcWorkingAttachments) ? state.bcWorkingAttachments : [],
          },
        });
      });

      host.querySelectorAll('[data-bc-new-camp]').forEach((b) => {
        b.addEventListener('click', async () => {
          const name = window.prompt('请输入新群发任务包名称（留空自动命名）：', '');
          if (name === null) return;
          try {
            const res = await api('/api/crm/broadcasts/campaigns', { method: 'POST', body: { name: name.trim() || undefined } });
            showMsg(`已创建任务包「${res.campaign.name}」`);
            await loadBroadcastMarks({ silent: true });
            await loadBroadcastDashboard({ silent: true, selectId: res.campaign.id });
          } catch (err) {
            showMsg(err?.message || '新建任务包失败');
          }
        });
      });

      host.querySelectorAll('[data-bc-camp-filter]').forEach((b) => {
        b.addEventListener('click', () => {
          state.bcFilter = b.dataset.bcCampFilter;
          renderBroadcastManager();
        });
      });

      host.querySelectorAll('[data-bc-pick-camp]').forEach((b) => {
        b.addEventListener('click', () => {
          const cid = b.dataset.bcPickCamp;
          if (!cid) return;
          if (!isMasterView && window.WA_ROUTER?.push) {
            window.WA_ROUTER.push(window.WA_ROUTER.build('agent.broadcast', { campaignId: cid }), { silent: true });
          }
          loadBroadcastCampaignDetail(cid);
        });
      });

      host.querySelector('[data-bc-camp-file]')?.addEventListener('change', async (ev) => {
        if (!camp || !camp.canEdit) return;
        const files = [...(ev.target.files || [])];
        ev.target.value = '';
        const list = Array.isArray(state.bcWorkingAttachments) ? state.bcWorkingAttachments.slice() : (camp.attachments || []).slice();
        for (const f of files) {
          if (list.length >= 3) { showMsg('每个任务包最多上传 3 个附件'); break; }
          try {
            const att = await uploadBroadcastFile(f);
            list.push(att);
          } catch (err) {
            showMsg(err?.message || `上传 ${f.name} 失败`);
          }
        }
        state.bcWorkingAttachments = list;
        try {
          await saveCurrentCampaign({ silent: true });
          await loadBroadcastCampaignDetail(camp.id, { silent: true });
          showMsg('附件已上传并保存到任务包');
        } catch (err) {
          showMsg(err?.message || '保存附件失败');
          renderBroadcastManager();
        }
      });

      host.querySelectorAll('[data-bc-camp-att-rm]').forEach((b) => {
        b.addEventListener('click', async () => {
          if (!camp || !camp.canEdit) return;
          const aid = b.dataset.bcCampAttRm;
          state.bcWorkingAttachments = (state.bcWorkingAttachments || camp.attachments || []).filter((a) => a.id !== aid);
          try {
            await saveCurrentCampaign({ silent: true });
            await loadBroadcastCampaignDetail(camp.id, { silent: true });
          } catch (err) {
            showMsg(err?.message || '移除附件失败');
          }
        });
      });

      host.querySelector('[data-bc-save-camp]')?.addEventListener('click', async () => {
        try {
          await saveCurrentCampaign({ silent: false });
          await loadBroadcastDashboard({ silent: true, selectId: camp.id });
        } catch (err) {
          showMsg(err?.message || '保存配置失败');
        }
      });

      host.querySelector('[data-bc-start-camp]')?.addEventListener('click', async (ev) => {
        if (!camp) return;
        const btn = ev.currentTarget;
        btn.disabled = true;
        try {
          await saveCurrentCampaign({ silent: true });
          await api(`/api/crm/broadcasts/campaigns/${encodeURIComponent(camp.id)}/start`, { method: 'POST', body: {} });
          showMsg('群发事务任务包已启动，系统将按限频规则后台自动执行');
          await loadBroadcastMarks({ silent: true });
          await loadBroadcastDashboard({ silent: true, selectId: camp.id });
        } catch (err) {
          showMsg(err?.message || '启动群发任务失败');
          btn.disabled = false;
        }
      });

      host.querySelector('[data-bc-stop-camp]')?.addEventListener('click', async (ev) => {
        if (!camp) return;
        if (!window.confirm('确定终止该任务包吗？终止后已执行的客户标记会永久保留，剩余未执行客户与模板将重新开放编辑。')) return;
        const btn = ev.currentTarget;
        btn.disabled = true;
        try {
          await api(`/api/crm/broadcasts/campaigns/${encodeURIComponent(camp.id)}/stop`, { method: 'POST', body: {} });
          showMsg('已终止任务包，现可重新编辑未执行客户');
          await loadBroadcastMarks({ silent: true });
          await loadBroadcastDashboard({ silent: true, selectId: camp.id });
        } catch (err) {
          showMsg(err?.message || '终止任务包失败');
          btn.disabled = false;
        }
      });

      host.querySelector('[data-bc-archive-camp]')?.addEventListener('click', async () => {
        if (!camp) return;
        if (!window.confirm('确定手动归档该任务包为只读记录吗？归档后不可再修改、删除或重启。')) return;
        try {
          await api(`/api/crm/broadcasts/campaigns/${encodeURIComponent(camp.id)}/archive`, { method: 'POST', body: {} });
          showMsg('任务包已归档为只读记录');
          await loadBroadcastMarks({ silent: true });
          await loadBroadcastDashboard({ silent: true, selectId: camp.id });
        } catch (err) {
          showMsg(err?.message || '归档失败');
        }
      });

      host.querySelector('[data-bc-delete-camp]')?.addEventListener('click', async () => {
        if (!camp) return;
        if (!window.confirm(`确定删除草稿任务包「${camp.name}」吗？（仅无执行记录的草稿可删除）`)) return;
        try {
          await api(`/api/crm/broadcasts/campaigns/${encodeURIComponent(camp.id)}`, { method: 'DELETE' });
          state.bcSelectedCampaignId = '';
          state.bcCampaignDetail = null;
          showMsg('草稿任务包已删除');
          await loadBroadcastMarks({ silent: true });
          await loadBroadcastDashboard({ silent: true });
        } catch (err) {
          showMsg(err?.message || '删除草稿失败');
        }
      });

      host.querySelectorAll('[data-bc-it-filter]').forEach((b) => {
        b.addEventListener('click', () => {
          state.bcItemFilter = b.dataset.bcItFilter;
          renderBroadcastManager();
        });
      });

      host.querySelectorAll('[data-bc-open-profile]').forEach((b) => {
        b.addEventListener('click', () => openProfile(b.dataset.bcOpenProfile));
      });

      host.querySelectorAll('[data-bc-it-edit]').forEach((b) => {
        b.addEventListener('click', () => {
          const hit = allItems.find((x) => x.id === b.dataset.bcItEdit);
          if (hit && camp) openBroadcastCustomItemModal(hit, camp, waResources);
        });
      });

      host.querySelectorAll('[data-bc-it-rm]').forEach((b) => {
        b.addEventListener('click', async () => {
          const iid = b.dataset.bcItRm;
          try {
            await api(`/api/crm/broadcasts/items/${encodeURIComponent(iid)}`, { method: 'DELETE' });
            showMsg('已从队列移除该客户');
            await loadBroadcastMarks({ silent: true });
            await loadBroadcastDashboard({ silent: true, selectId: camp?.id || '' });
          } catch (err) {
            showMsg(err?.message || '移除失败');
          }
        });
      });
    }
  }

  function mountMainBroadcasts(force = false) {
    if (!state.ready) return;
    const hosts = [...document.querySelectorAll('[data-crm2-main-broadcasts]')];
    if (!hosts.length) {
      syncBroadcastLivePolling();
      return;
    }
    const needMount = force || hosts.some((h) => h.dataset.crm2BcMounted !== '1');
    if (!needMount) return;
    hosts.forEach((h) => { h.dataset.crm2BcMounted = '1'; });
    const curRoute = window.WA_ROUTER?.current?.();
    if (curRoute?.name === 'agent.broadcast' && curRoute.params?.campaignId) {
      state.bcSelectedCampaignId = curRoute.params.campaignId;
    }
    loadBroadcastDashboard();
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
      if (msg.type === 'notification:created' || msg.type === 'notification:new' || msg.type === 'notification:resolved') {
        loadNotifications('pending');
        if (state.notifTab === 'all' && state.notifOpen) loadNotifications('all');
        if ((msg.type === 'notification:created' || msg.type === 'notification:new') && msg.notification) {
          try {
            window.WA_NOTIFY?.notify?.({
              title: msg.notification.title || '客户新通知',
              body: msg.notification.detail || '请点击右上角铃铛查看',
              tag: `crm-ntf-${msg.notification.id}`,
            });
          } catch {}
        }
        if (msg.type === 'notification:resolved' && msg.status === 'approved') {
          loadCustomers(state.drawerOpen);
          if (isSupervisorOrAdmin() && document.querySelector('[data-crm2-master-dashboard]')) {
            loadMasterAnalytics(state.analyticsRange, false);
          }
        }
        return;
      }
      if (msg.type === 'broadcast:updated') {
        loadBroadcastMarks({ silent: false });
        if (document.querySelector('[data-crm2-main-broadcasts]')) {
          loadBroadcastDashboard({ silent: true, selectId: state.bcSelectedCampaignId || msg.campaignId || '' });
        }
        return;
      }
      if (msg.type === 'email:business_received') {
        if (!canViewBusinessMailbox()) return;
        if (state.emailMode === 'business') {
          loadBusinessEmails({ silent: true });
          const targetBizId = msg.rootId || msg.businessMessageId || '';
          if (targetBizId && state.emailBusinessSelectedId === targetBizId) {
            loadBusinessEmailDetail(state.emailBusinessSelectedId, { markRead: false, silent: true });
          }
        } else {
          loadEmailThreads({ silent: true });
        }
        return;
      }
      if (msg.type === 'email:service_received') {
        if (state.emailMode === 'service') {
          loadServiceEmails({ silent: true });
          const targetSvcId = msg.rootId || msg.serviceMessageId || '';
          if (targetSvcId && state.emailServiceSelectedId === targetSvcId) {
            state.emailServiceScrollPendingBottom = true;
            loadServiceEmailDetail(state.emailServiceSelectedId, { markRead: false, silent: true });
          }
        } else {
          loadEmailThreads({ silent: true });
        }
        return;
      }
      if (msg.type === 'email:inbound' || msg.type === 'email:outbound' || msg.type === 'email:read' || msg.type === 'email:awaiting' || msg.type === 'email:suppression' || msg.type === 'email:deleted') {
        if (msg.type === 'email:deleted' && msg.threadId && state.emailSelectedThreadId === msg.threadId) {
          state.emailSelectedThreadId = '';
          state.emailThreadDetail = null;
        }
        loadEmailThreads({ silent: true });
        if (msg.type === 'email:outbound' && msg.threadId && state.emailSelectedThreadId === msg.threadId) {
          state.emailScrollPendingBottom = true;
        }
        if (msg.type !== 'email:deleted' && msg.threadId && state.emailSelectedThreadId === msg.threadId && document.querySelector('[data-crm2-main-emails]')) {
          loadEmailThreadDetail(msg.threadId, { markRead: false, silent: true });
        }
        if (state.drawerOpen && state.selectedId && msg.customerId === state.selectedId && (state.profileTab === 'email' || state.profileTab === 'all')) {
          ensureProfileEmailLoaded(state.selectedId, { force: true });
        }
        if (msg.type === 'email:inbound' || msg.type === 'email:outbound' || msg.type === 'email:awaiting' || msg.type === 'email:deleted') {
          loadTodos();
          loadNotifications('pending');
          loadCustomers(state.drawerOpen);
        }
        return;
      }
      loadTodos();
      if (
        msg.type === 'customer:updated' ||
        msg.type === 'order:updated' ||
        state.drawerOpen ||
        document.querySelector('[data-crm2-main-customers], [data-crm2-master-directory]')
      ) {
        if (msg.type === 'customer:updated' || msg.type === 'order:updated') clearLinkSugCache();
        loadCustomers(state.drawerOpen);
      }
      if (isSupervisorOrAdmin() && document.querySelector('[data-crm2-master-dashboard]')) {
        loadMasterAnalytics(state.analyticsRange, false);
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
      updateBellBadges();
      syncEmailSidebarBadges();
      syncBroadcastSidebarBadge();
      mountMainCustomerList();
      mountMainFollowups();
      mountMainEmails();
      mountMainBroadcasts();
      mountMasterDirectory();
      mountMasterRadarOwners();
      mountMasterDashboard();
      mountMasterPii();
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
      state.piiStatus = cfg.piiStatus || { masked: false, crossIsolated: false, bodyMasking: false, tempUnlockUntil: null, exempt: false };
      ensureTopbarTodoPill();
      observeMainViews();
      await Promise.all([loadTodos(), loadNotifications('pending'), loadCustomers(false), loadEmailThreads({ silent: true }), loadBroadcastMarks({ silent: true })]);
      scheduleMainMounts();
      connectWs();
      setInterval(scheduleMainMounts, 2500);
      if (state.user?.role === 'agent') {
        let lastPiiCheckAt = Date.now();
        let piiChecking = false;
        const checkPiiStatusUpdate = async (force = false) => {
          if (piiChecking) return;
          if (!force && Date.now() - lastPiiCheckAt < 5000) return;
          piiChecking = true;
          lastPiiCheckAt = Date.now();
          try {
            const fresh = await api('/api/crm/config');
            if (!fresh?.ok || !fresh.piiStatus) return;
            const prevKey = JSON.stringify(state.piiStatus || {});
            const nextKey = JSON.stringify(fresh.piiStatus || {});
            state.piiStatus = fresh.piiStatus;
            ensureTopbarTodoPill();
            if (prevKey !== nextKey) {
              document.querySelectorAll('[data-crm2-main-customers]').forEach((el) => { el.dataset.crm2Mounted = ''; });
              await Promise.all([
                refreshAll(state.drawerOpen),
                typeof window.WA_SITE?.reloadFullData === 'function' ? window.WA_SITE.reloadFullData().catch(() => {}) : Promise.resolve(),
              ]);
              scheduleMainMounts();
            }
          } catch {} finally {
            piiChecking = false;
          }
        };
        setInterval(() => { checkPiiStatusUpdate(true); }, 30000);
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') checkPiiStatusUpdate(false);
        });
        window.addEventListener('focus', () => { checkPiiStatusUpdate(false); });
      }
    } catch (err) {
      if (err && err.status === 403 && err.body && err.body.error === 'forbidden') return;
      setTimeout(initWhenSignedIn, 3000);
    }
  }

  async function lookupByIdentity({ customerId = '', waChat = '', phone = '', email = '', legacyId = '' } = {}) {
    if (!state.ready) return null;
    const qs = new URLSearchParams();
    if (customerId) qs.set('customerId', customerId);
    if (waChat) qs.set('waChat', waChat);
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

  async function hydrateChatGrade(localC) {
    if (!state.ready || !localC || typeof localC !== 'object') return null;
    if (localC.isGroup || localC.chatType === 'group' || /@(g\.us|broadcast)$/i.test(String(localC.waChat || ''))) return null;
    try {
      const waChat = String(localC.waChat || '').trim();
      const rawPhone = String(localC.phone || '').trim();
      const cleanPhone = rawPhone.includes('*') ? '' : rawPhone;
      const rawEmail = String(localC.email || '').trim();
      const cleanEmail = rawEmail.includes('*') ? '' : rawEmail;
      const found = await lookupByIdentity({
        customerId: localC._crmId || '',
        waChat,
        phone: cleanPhone,
        email: cleanEmail,
        legacyId: localC.id || '',
      });
      if (!found || !found.id) return null;
      const nextTier = normTier(found.tier);
      const nextStatus = STATUS_DEFS.some(([id]) => id === found.customerStatus) ? found.customerStatus : '';
      const entry = {
        id: found.id,
        tier: nextTier,
        customerStatus: nextStatus,
        coAgents: Array.isArray(found.coAgents) ? found.coAgents : [],
        isPr: crmCustomerIsPr(found),
        crmLanguage: String(found.language || '').trim(),
      };
      const prevEntry = gradeIdx.byId.get(found.id);
      const changed =
        localC._crmId !== found.id ||
        localC.tier !== nextTier ||
        (localC.customerStatus || '') !== nextStatus ||
        Boolean(prevEntry?.isPr) !== entry.isPr ||
        String(prevEntry?.crmLanguage || '') !== entry.crmLanguage;
      localC._crmId = found.id;
      localC.tier = nextTier;
      localC.customerStatus = nextStatus;
      gradeIdx.byId.set(found.id, entry);
      if (waChat) gradeIdx.byWaChat.set(waChat, entry);
      const d = phoneDigitsOf(cleanPhone);
      if (d.length >= 7) gradeIdx.byDigits.set(d, entry);
      if (cleanEmail) gradeIdx.byEmail.set(cleanEmail.toLowerCase(), entry);
      if (localC.id) {
        gradeIdx.byLegacy.set(String(localC.id), entry);
        if (state.user?.site) gradeIdx.byLegacy.set(`${state.user.site}:${localC.id}`, entry);
      }
      if (changed) {
        try { window.dispatchEvent(new CustomEvent('wa-crm-grades-updated')); } catch {}
      }
      return entry;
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

  async function hydrateInboxLinkBanner(localC) {
    const host = document.getElementById('crm2-inbox-sug-host');
    if (!host) return;
    if (!state.ready || !localC || typeof localC !== 'object') {
      host.hidden = true;
      host.innerHTML = '';
      return;
    }
    const localId = String(localC.id || '');
    if (host.dataset.localCid !== localId) return;
    if (localC.isGroup || localC.chatType === 'group' || /@(g\.us|broadcast)$/i.test(String(localC.waChat || ''))) {
      host.hidden = true;
      host.innerHTML = '';
      return;
    }
    let cid = localC._crmId || getGradeByIdentity(localC)?.id || '';
    if (!cid) {
      const hit = await hydrateChatGrade(localC);
      cid = hit?.id || '';
    }
    if (!cid) {
      if (host.isConnected && host.dataset.localCid === localId) {
        host.hidden = true;
        host.innerHTML = '';
      }
      return;
    }
    let items = null;
    const cached = inboxSugCache.get(cid);
    if (cached && (Date.now() - cached.ts) < INBOX_SUG_TTL_MS) {
      items = cached.items;
    } else {
      try {
        const res = await api(`/api/crm/customers/${encodeURIComponent(cid)}/link-suggestions`);
        items = Array.isArray(res?.items) ? res.items : [];
        inboxSugCache.set(cid, { ts: Date.now(), items });
      } catch {
        items = [];
      }
    }
    if (!host.isConnected || host.dataset.localCid !== localId) return;
    if (!items || !items.length) {
      host.hidden = true;
      host.innerHTML = '';
      return;
    }
    const top = items[0];
    const metaParts = [
      top.email || top.phone || '',
      top.paidCount > 0 ? `已成交 ${top.paidCount} 单` : (top.abandonedCount > 0 ? `弃单 ${top.abandonedCount} 笔` : ''),
      top.reason || '',
    ].filter(Boolean);
    host.innerHTML = `<div class="crm2-inbox-sug-bar" role="region" aria-label="疑似同人关联建议">
      <div class="crm2-inbox-sug-text">
        <span class="crm2-inbox-sug-tag">疑似同人</span>
        ${rankBadgeHtml(top.tier || 'D', 'xs')}
        <strong>${esc(top.name || top.candidateId)}</strong>
        ${metaParts.length ? `<span class="crm2-inbox-sug-meta">${esc(metaParts.join(' · '))}</span>` : ''}
      </div>
      <div class="crm2-inbox-sug-ops">
        <button type="button" class="crm2-btn crm2-btn-sm crm2-btn-primary" data-crm2-inbox-sug-link="${esc(top.candidateId)}">一键关联</button>
        <button type="button" class="crm2-btn crm2-btn-sm" data-crm2-inbox-sug-dismiss="${esc(top.candidateId)}">忽略</button>
        ${items.length > 1 ? `<button type="button" class="crm2-btn crm2-btn-sm" data-crm2-inbox-sug-more>更多(${items.length})</button>` : ''}
      </div>
    </div>`;
    host.hidden = false;
    host.querySelector('[data-crm2-inbox-sug-link]')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      const res = await executeSuggestedLink(cid, top.candidateId, {
        localChat: localC,
        onDone: () => {
          host.hidden = true;
          host.innerHTML = '';
        },
      });
      if (!res && btn.isConnected) btn.disabled = false;
    });
    host.querySelector('[data-crm2-inbox-sug-dismiss]')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      await dismissSuggestedLink(cid, top.candidateId, {
        onDone: () => {
          hydrateInboxLinkBanner(localC);
        },
      });
    });
    host.querySelector('[data-crm2-inbox-sug-more]')?.addEventListener('click', () => {
      openProfile(cid);
    });
  }

  // ============================================================================
  // One-Click Order Fulfillment Poster Preview & Attachment Bridge (Plan A)
  // ============================================================================
  const POSTER_LANG_LABELS = { auto: '自动', en: '英文 EN', es: '西语 ES', zh: '中文 ZH' };
  const POSTER_TRACK_LABELS = {
    delivered: '已签收',
    out_for_delivery: '派送中',
    in_transit: '运输中',
    label_created: '已出单号',
    info_received: '已录单',
    exception: '物流异常',
    expired: '物流超时',
    not_found: '待揽收',
    unfulfilled: '待发货',
  };

  let posterModalState = null;

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const s = String(reader.result || '');
        const idx = s.indexOf(',');
        resolve(idx >= 0 ? s.slice(idx + 1) : s);
      };
      reader.onerror = () => reject(new Error('图片编码失败'));
      reader.readAsDataURL(blob);
    });
  }

  function formatPosterBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    if (n >= 1024) return `${Math.round(n / 1024)} KB`;
    return `${n} B`;
  }

  async function waitForWaComposer(timeoutMs = 1800) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (document.querySelector('#composer-text') && typeof window.WA_OPENWA_SYNC?.attachFiles === 'function') {
        return true;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    return false;
  }

  function ensurePosterDialog() {
    let dlg = document.getElementById('crm2-poster-dialog');
    if (!dlg) {
      dlg = document.createElement('dialog');
      dlg.id = 'crm2-poster-dialog';
      dlg.className = 'crm2-poster-dialog';
      dlg.setAttribute('aria-labelledby', 'crm2-poster-title');
      dlg.addEventListener('click', (ev) => {
        if (ev.target === dlg) {
          const r = dlg.getBoundingClientRect();
          if (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom) dlg.close();
        }
      });
      document.body.appendChild(dlg);
    }
    return dlg;
  }

  function renderPosterModal() {
    const dlg = ensurePosterDialog();
    const ps = posterModalState;
    if (!ps) return;
    const meta = ps.meta;
    const isAgent = state.user?.role === 'agent';
    const lockedMask = Boolean(meta?.maskPrivacyLocked || isPiiMasked());
    const effectiveMask = lockedMask ? true : Boolean(ps.maskPrivacy);
    const activeOrderNo = meta?.orderNo || ps.orderNo || '';
    const imgUrl = meta?.imageProxyUrl || (meta?.posterToken ? `/api/crm/orders/poster/image?token=${encodeURIComponent(meta.posterToken)}` : '');
    const dlUrl = meta?.downloadUrl || (imgUrl ? `${imgUrl}&download=1` : '');
    const recentOrders = Array.isArray(meta?.recentOrders) ? meta.recentOrders : [];
    const activeLangCode = String(meta?.lang || '').toUpperCase();
    const cacheBadge = meta
      ? (meta.cacheHit
          ? '<span class="crm2-poster-pill is-hit">缓存秒出</span>'
          : `<span class="crm2-poster-pill is-fresh">实时渲染 ${meta.renderMs ? `${meta.renderMs}ms` : ''}</span>`)
      : '';
    const trackTxt = meta?.trackingNumber
      ? `<span>运单 <code>${esc(meta.trackingNumber)}</code>${meta.trackingState ? ` · ${esc(POSTER_TRACK_LABELS[String(meta.trackingState).toLowerCase()] || meta.trackingState)}` : ''}</span>`
      : '<span>暂未绑定运单号</span>';
    const supPhotos = Number(meta?.photoCounts?.supplier) || 0;
    const fwdPhotos = Number(meta?.photoCounts?.forwarder) || 0;
    const photoTxt = `<span>实拍图：仓库 ${supPhotos} 张 · 货代 ${fwdPhotos} 张</span>`;
    const dimTxt = meta?.width && meta?.height
      ? `<span>${meta.width}×${meta.height} · ${esc(formatPosterBytes(meta.sizeBytes))}</span>`
      : (meta?.sizeBytes ? `<span>${esc(formatPosterBytes(meta.sizeBytes))}</span>` : '');

    const orderSelectHtml = recentOrders.length > 1
      ? `<label class="crm2-poster-ctrl-ord">
          <span>切换订单</span>
          <select class="crm2-select crm2-poster-ord-sel" id="crm2-poster-ord-sel" ${ps.loading ? 'disabled' : ''}>
            ${recentOrders.map((ro) => {
              const dt = ro.createdAt ? fmtMonthDay(ro.createdAt) : '';
              const lbl = `${ro.orderNo}${ro.total ? ` · ${ro.total}` : ''}${dt ? ` · ${dt}` : ''}`;
              const sel = String(ro.orderNo || '').toUpperCase() === String(activeOrderNo || '').toUpperCase() ? ' selected' : '';
              return `<option value="${esc(ro.orderNo)}" data-store="${esc(ro.storeId || '')}"${sel}>${esc(lbl)}</option>`;
            }).join('')}
          </select>
        </label>`
      : '';

    const langSegHtml = `<div class="crm2-poster-lang-seg" role="group" aria-label="出图语言">
      ${['auto', 'en', 'es', 'zh'].map((code) => {
        const active = ps.lang === code;
        const label = code === 'auto' && active && activeLangCode ? `自动 (${activeLangCode})` : POSTER_LANG_LABELS[code];
        return `<button type="button" class="crm2-poster-seg-btn${active ? ' active' : ''}" data-poster-lang="${code}" ${ps.loading ? 'disabled' : ''}>${esc(label)}</button>`;
      }).join('')}
    </div>`;

    let canvasHtml = '';
    if (ps.error) {
      canvasHtml = `<div class="crm2-poster-empty is-err">
        <strong>生成履约图失败</strong>
        <p>${esc(ps.error)}</p>
        <button type="button" class="crm2-btn crm2-btn-primary" data-poster-retry>重新生成</button>
      </div>`;
    } else if (ps.loading && !imgUrl) {
      canvasHtml = `<div class="crm2-poster-empty">
        <div class="crm2-poster-spinner" aria-hidden="true"></div>
        <strong>正在向 HQ 履约引擎生成高清海报…</strong>
        <p>自动合成商品缩略图、仓库/物流实拍图与 17TRACK 实时轨迹，通常 0.5–3 秒内完成</p>
      </div>`;
    } else if (imgUrl) {
      canvasHtml = `<div class="crm2-poster-stage${ps.zoomed ? ' is-zoomed' : ''}">
        ${ps.loading ? '<div class="crm2-poster-busy-overlay"><div class="crm2-poster-spinner" aria-hidden="true"></div><span>正在重新生成履约图…</span></div>' : ''}
        <img id="crm2-poster-img" class="crm2-poster-img" src="${esc(imgUrl)}" alt="订单 ${esc(activeOrderNo)} 履约海报" title="点击切换适配窗口 / 100% 原图细节">
      </div>`;
    }

    const canAttachEmail = Boolean(isAgent || state.user?.role === 'admin');
    const waBusy = ps.attachingWa;
    const emBusy = ps.attachingEmail;

    dlg.innerHTML = `<div class="crm2-poster-sheet">
      <header class="crm2-poster-head">
        <div class="crm2-poster-head-l">
          <h3 id="crm2-poster-title">订单履约出图</h3>
          ${activeOrderNo ? `<span class="crm2-poster-ord-badge">#${esc(activeOrderNo)}</span>` : ''}
          ${meta?.storeId ? `<span class="crm2-store-tag">${esc(meta.storeId)}${meta.storeDomain ? ` · ${esc(meta.storeDomain)}` : ''}</span>` : ''}
          ${cacheBadge}
        </div>
        <div class="crm2-poster-head-r">
          ${imgUrl ? `<button type="button" class="crm2-btn crm2-btn-sm" data-poster-zoom>${ps.zoomed ? '适合窗口' : '100% 细节'}</button>` : ''}
          <button type="button" class="crm2-btn crm2-btn-sm" data-poster-close aria-label="关闭">关闭</button>
        </div>
      </header>
      <div class="crm2-poster-toolbar">
        ${orderSelectHtml}
        ${langSegHtml}
        <label class="crm2-poster-mask-toggle${lockedMask ? ' is-locked' : ''}" title="${lockedMask ? '隐私保护模式已开启，系统自动强制打码' : '勾选后对姓名、地址、邮编与手机号隐私打码'}">
          <input type="checkbox" id="crm2-poster-mask" ${effectiveMask ? 'checked' : ''} ${lockedMask || ps.loading ? 'disabled' : ''}>
          <span>隐私打码${lockedMask ? '（已强锁）' : ''}</span>
        </label>
        <button type="button" class="crm2-btn crm2-btn-sm" data-poster-fresh ${ps.loading ? 'disabled' : ''} title="向 17TRACK 零额度刷新最新轨迹并重新出图">${ps.loading && ps.freshRequested ? '刷新中…' : '刷新轨迹重出图'}</button>
      </div>
      ${meta ? `<div class="crm2-poster-meta">${trackTxt}${photoTxt}${dimTxt}</div>` : ''}
      <div class="crm2-poster-body">${canvasHtml}</div>
      <footer class="crm2-poster-foot">
        <div class="crm2-poster-foot-l">
          ${isAgent ? `<button type="button" class="crm2-btn crm2-btn-green" data-poster-attach-wa ${!imgUrl || ps.loading || waBusy ? 'disabled' : ''}>${waBusy ? '正在填入…' : '填入 WhatsApp 附件栏'}</button>` : ''}
          ${canAttachEmail ? `<button type="button" class="crm2-btn crm2-btn-indigo" data-poster-attach-email ${!imgUrl || ps.loading || emBusy ? 'disabled' : ''}>${emBusy ? '正在加入…' : '作为邮件附件'}</button>` : ''}
        </div>
        <div class="crm2-poster-foot-r">
          ${dlUrl ? `<a class="crm2-btn" href="${esc(dlUrl)}" download="${esc(meta.filename || 'order-poster.jpg')}">下载原图 JPG</a>` : ''}
          <button type="button" class="crm2-btn" data-poster-close>取消</button>
        </div>
      </footer>
    </div>`;

    dlg.querySelectorAll('[data-poster-close]').forEach((b) => b.addEventListener('click', () => dlg.close()));
    dlg.querySelector('[data-poster-zoom]')?.addEventListener('click', () => {
      ps.zoomed = !ps.zoomed;
      renderPosterModal();
    });
    dlg.querySelector('#crm2-poster-img')?.addEventListener('click', () => {
      ps.zoomed = !ps.zoomed;
      renderPosterModal();
    });
    dlg.querySelector('#crm2-poster-ord-sel')?.addEventListener('change', (ev) => {
      const sel = ev.currentTarget;
      const opt = sel.options[sel.selectedIndex];
      ps.omsOrderId = '';
      ps.orderNo = sel.value || '';
      ps.storeId = opt?.dataset?.store || '';
      ps.freshRequested = false;
      loadOrderPoster({ fresh: false });
    });
    dlg.querySelectorAll('[data-poster-lang]').forEach((b) => {
      b.addEventListener('click', () => {
        const nextLang = b.dataset.posterLang || 'auto';
        if (nextLang === ps.lang && ps.meta) return;
        ps.lang = nextLang;
        ps.freshRequested = false;
        loadOrderPoster({ fresh: false });
      });
    });
    dlg.querySelector('#crm2-poster-mask')?.addEventListener('change', (ev) => {
      if (lockedMask) return;
      ps.maskPrivacy = Boolean(ev.currentTarget.checked);
      ps.freshRequested = false;
      loadOrderPoster({ fresh: false });
    });
    dlg.querySelector('[data-poster-fresh]')?.addEventListener('click', () => {
      ps.freshRequested = true;
      loadOrderPoster({ fresh: true });
    });
    dlg.querySelector('[data-poster-retry]')?.addEventListener('click', () => {
      loadOrderPoster({ fresh: false });
    });
    dlg.querySelector('[data-poster-attach-wa]')?.addEventListener('click', () => attachPosterToWhatsApp());
    dlg.querySelector('[data-poster-attach-email]')?.addEventListener('click', () => attachPosterToEmail());

    if (!dlg.open) dlg.showModal();
  }

  async function loadOrderPoster({ fresh = false } = {}) {
    const ps = posterModalState;
    if (!ps) return;
    const reqId = ++ps.reqSeq;
    ps.loading = true;
    ps.error = '';
    renderPosterModal();
    try {
      const qs = new URLSearchParams();
      if (ps.omsOrderId) qs.set('omsOrderId', ps.omsOrderId);
      if (ps.orderNo) qs.set('orderNo', ps.orderNo);
      if (ps.customerId) qs.set('customerId', ps.customerId);
      if (ps.storeId) qs.set('storeId', ps.storeId);
      if (!ps.omsOrderId && !ps.orderNo && !ps.customerId) {
        if (ps.phone) qs.set('phone', ps.phone);
        if (ps.email) qs.set('email', ps.email);
      }
      qs.set('lang', ps.lang || 'auto');
      qs.set('maskPrivacy', ps.maskPrivacy ? '1' : '0');
      if (fresh) qs.set('fresh', '1');
      const res = await api(`/api/crm/orders/poster?${qs.toString()}`);
      if (!posterModalState || posterModalState.reqSeq !== reqId) return;
      ps.meta = res;
      if (res?.orderNo) ps.orderNo = res.orderNo;
      if (res?.storeId) ps.storeId = res.storeId;
      if (res?.maskPrivacyLocked) ps.maskPrivacy = true;
      ps.loading = false;
      ps.freshRequested = false;
      renderPosterModal();
    } catch (err) {
      if (!posterModalState || posterModalState.reqSeq !== reqId) return;
      ps.loading = false;
      ps.freshRequested = false;
      ps.error = err?.message || '履约图生成失败，请稍后重试';
      renderPosterModal();
    }
  }

  async function fetchCurrentPosterBlob() {
    const meta = posterModalState?.meta;
    if (!meta?.imageProxyUrl) throw new Error('请先等待履约图生成完成');
    const r = await fetch(meta.imageProxyUrl, { credentials: 'same-origin' });
    if (!r.ok) {
      const errBody = await r.json().catch(() => null);
      throw new Error(errBody?.error || `图片读取失败（HTTP ${r.status}）`);
    }
    const blob = await r.blob();
    if (!blob || !blob.size) throw new Error('图片内容为空');
    return {
      blob,
      filename: meta.filename || `VialCove_${meta.orderNo || 'Order'}.jpg`,
      mimeType: meta.mimeType || blob.type || 'image/jpeg',
    };
  }

  async function attachPosterToWhatsApp() {
    const ps = posterModalState;
    if (!ps?.meta?.imageProxyUrl || ps.attachingWa) return;
    ps.attachingWa = true;
    renderPosterModal();
    try {
      const { blob, filename, mimeType } = await fetchCurrentPosterBlob();
      const file = new File([blob], filename, { type: mimeType });
      const dlg = document.getElementById('crm2-poster-dialog');
      if (dlg?.open) dlg.close();

      let attached = false;
      if (ps.fromChat && document.querySelector('#composer-text') && typeof window.WA_OPENWA_SYNC?.attachFiles === 'function') {
        attached = window.WA_OPENWA_SYNC.attachFiles([file]);
      } else {
        const custTarget = ps.customerDetail
          || (ps.customerId ? state.allCustomers.find((x) => x.id === ps.customerId) : null)
          || (ps.customerId || ps.phone ? { id: ps.customerId, primaryPhone: ps.phone, primaryEmail: ps.email, name: ps.customerName || '' } : null);
        if (custTarget) {
          await openWhatsAppForCustomer(custTarget);
          const ready = await waitForWaComposer(2000);
          if (ready && typeof window.WA_OPENWA_SYNC?.attachFiles === 'function') {
            attached = window.WA_OPENWA_SYNC.attachFiles([file]);
          }
        } else if (document.querySelector('#composer-text') && typeof window.WA_OPENWA_SYNC?.attachFiles === 'function') {
          attached = window.WA_OPENWA_SYNC.attachFiles([file]);
        }
      }
      if (attached) {
        showMsg(`已将履约图（${filename}）填入 WhatsApp 附件栏，确认后按发送即可`);
      } else {
        showMsg('请先打开该客户的 WhatsApp 会话窗口后再填入附件（也可先下载 JPG 手动发送）');
      }
    } catch (err) {
      showMsg(`填入附件失败：${err?.message || '未知错误'}`);
    } finally {
      if (posterModalState) {
        posterModalState.attachingWa = false;
        const dlg = document.getElementById('crm2-poster-dialog');
        if (dlg?.open) renderPosterModal();
      }
    }
  }

  async function attachPosterToEmail() {
    const ps = posterModalState;
    if (!ps?.meta?.imageProxyUrl || ps.attachingEmail) return;
    ps.attachingEmail = true;
    renderPosterModal();
    try {
      const { blob, filename, mimeType } = await fetchCurrentPosterBlob();
      const b64 = await blobToBase64(blob);
      const maxAtt = Number(state.emailMeta?.globalPolicy?.maxAttachments || 3);
      state.emailPendingFiles = state.emailPendingFiles.filter((f) => f.filename !== filename);
      if (state.emailPendingFiles.length >= maxAtt) {
        throw new Error(`待发邮件附件已达上限（最多 ${maxAtt} 个），请先移除旧附件`);
      }
      const fileObj = {
        filename,
        contentType: mimeType,
        sizeBytes: blob.size,
        contentBase64: b64,
      };
      state.emailPendingFiles.push(fileObj);
      state.pendingPosterEmailFile = { customerId: ps.customerId || state.detail?.id || '', file: fileObj };
      const dlg = document.getElementById('crm2-poster-dialog');
      if (dlg?.open) dlg.close();

      // Sync visible email composer chips (main email view or 360° drawer email tab)
      const refreshVisibleEmailChips = () => {
        const forms = document.querySelectorAll('form[data-em-composer]');
        forms.forEach((form) => {
          const chipsHtml = state.emailPendingFiles
            .map((f, i) => `<span class="crm2-em-pfile">📎 ${esc(f.filename)} <small>${esc(emailFormatBytes(f.sizeBytes))}</small><button type="button" data-em-rm-file="${i}" aria-label="移除附件">×</button></span>`)
            .join('');
          let box = form.querySelector('.crm2-em-pending-files');
          if (!box) {
            box = document.createElement('div');
            box.className = 'crm2-em-pending-files';
            const bar = form.querySelector('.crm2-em-comp-foot');
            if (bar) bar.before(box);
            else form.appendChild(box);
          }
          box.innerHTML = chipsHtml;
          box.querySelectorAll('[data-em-rm-file]').forEach((rb) => {
            rb.addEventListener('click', () => {
              const idx = Number(rb.dataset.emRmFile);
              if (Number.isInteger(idx) && idx >= 0) {
                state.emailPendingFiles.splice(idx, 1);
                refreshVisibleEmailChips();
              }
            });
          });
        });
      };

      if (ps.fromEmailView && document.querySelector('#crm2-main-email-host form[data-em-composer]')) {
        state.pendingPosterEmailFile = null;
        refreshVisibleEmailChips();
        document.querySelector('#crm2-main-email-host textarea[name="text"]')?.focus();
      } else if (state.drawerOpen && state.detail?.id) {
        await ensureProfileEmailLoaded(state.detail.id);
        const emTabBtn = document.querySelector('[data-crm2-profile-tab="email"]');
        if (emTabBtn) emTabBtn.click();
        else state.profileTab = 'email';
        refreshVisibleEmailChips();
        document.querySelector('#crm2-profile-email-host textarea[name="text"]')?.focus();
      } else if (ps.customerId) {
        await openProfile(ps.customerId, { tab: 'email' });
        refreshVisibleEmailChips();
        document.querySelector('#crm2-profile-email-host textarea[name="text"]')?.focus();
      } else {
        state.pendingPosterEmailFile = null;
        refreshVisibleEmailChips();
      }
      showMsg(`已将履约图加入邮件待发附件（${formatPosterBytes(blob.size)}）`);
    } catch (err) {
      showMsg(`加入邮件附件失败：${err?.message || '未知错误'}`);
    } finally {
      if (posterModalState) {
        posterModalState.attachingEmail = false;
        const dlg = document.getElementById('crm2-poster-dialog');
        if (dlg?.open) renderPosterModal();
      }
    }
  }

  function openOrderPosterModal(opts = {}) {
    posterModalState = {
      omsOrderId: String(opts.omsOrderId || '').trim(),
      orderNo: String(opts.orderNo || '').trim(),
      customerId: String(opts.customerId || '').trim(),
      storeId: String(opts.storeId || '').trim(),
      phone: String(opts.phone || '').trim(),
      email: String(opts.email || '').trim(),
      customerName: String(opts.customerName || '').trim(),
      customerDetail: opts.customerDetail || null,
      fromChat: Boolean(opts.fromChat),
      fromEmailView: Boolean(opts.fromEmailView),
      lang: String(opts.lang || 'auto'),
      maskPrivacy: isPiiMasked() ? true : Boolean(opts.maskPrivacy),
      freshRequested: false,
      zoomed: false,
      loading: true,
      attachingWa: false,
      attachingEmail: false,
      error: '',
      meta: null,
      reqSeq: 0,
    };
    renderPosterModal();
    loadOrderPoster({ fresh: false });
  }

  async function openOrderPosterForChat(localCust) {
    if (!localCust) return;
    let cid = String(localCust._crmId || '').trim();
    if (!cid) {
      try {
        const looked = await lookupByIdentity({
          phone: localCust.phone || '',
          email: localCust.email || '',
          waChat: localCust.waChat || '',
        });
        if (looked?.id) cid = looked.id;
      } catch {}
    }
    openOrderPosterModal({
      customerId: cid,
      phone: cid ? '' : (localCust.phone || ''),
      email: cid ? '' : (localCust.email || ''),
      customerName: localCust.name || '',
      fromChat: true,
    });
  }

  window.WA_CRM_V2 = {
    open: openProfile,
    openForLocalCustomer,
    openCustomerPicker,
    openOrderPoster: openOrderPosterModal,
    openOrderPosterForChat,
    close: closeProfile,
    refresh: () => refreshAll(true),
    refreshEmbedded: () => refreshAll(false),
    refreshAnalytics: () => loadMasterAnalytics(state.analyticsRange, false),
    mountMasterRadar: mountMasterRadarOwners,
    mountMasterPii,
    mountEmails: mountMainEmails,
    mountBroadcasts: mountMainBroadcasts,
    enqueueFromChat,
    enqueueCustomersToBroadcast,
    isPiiMasked,
    isCrossIsolated,
    toggleBellPopover,
    getGradeByIdentity,
    getLocaleHintByIdentity: (identity) => {
      const hit = getGradeByIdentity(identity);
      return hit ? { isPr: Boolean(hit.isPr), crmLanguage: String(hit.crmLanguage || '') } : null;
    },
    lookupByIdentity,
    hydrateChatGrade,
    hydrateInboxLinkBanner,
    openLinkModalForChat,
    syncGradeFromChat,
    deleteCustomerByIdentity,
    fillComposer,
    state,
  };

  document.addEventListener('error', (event) => {
    const img = event.target;
    if (img?.tagName === 'IMG' && img.classList?.contains('crm2-ord-mini-thumb-img')) {
      const ph = document.createElement('span');
      ph.className = 'crm2-ord-mini-thumb-ph';
      ph.setAttribute('aria-hidden', 'true');
      ph.textContent = img.dataset.thumbCode || 'SKU';
      img.replaceWith(ph);
    } else if (img?.tagName === 'IMG' && img.classList?.contains('openwa-avatar') && img.closest('#master, #crm2-drawer')) {
      img.remove();
    }
  }, true);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(initWhenSignedIn, 400));
  } else {
    setTimeout(initWhenSignedIn, 400);
  }
})();
