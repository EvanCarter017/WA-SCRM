'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { withTransaction } = require('./crm-hub-db.cjs');
const { createCrmEmailService } = require('./crm-email-service.cjs');
const { createCrmBroadcastService } = require('./crm-broadcast-service.cjs');
const piiGuard = require('./pii-guard.cjs');
const avatarVault = require('./crm-avatar-vault.cjs');
const { formatInitiationOutput } = require('./crm-initiation.cjs');
const {
  PUBLIC_STANDARD_STORE_IDS,
  DEMO_SITE_IDS,
  isPublicStandardStoreId,
  normalizeMediaBuyer,
  loadExcludedPhoneSet,
  isExcludedPhone,
  normalizeDomain,
  normalizeEmail,
  isTrailingPlusEmail,
  canonicalizeEmail,
  emailsCanonicallyMatch,
  findEmailIdentityMatches,
  findBestEmailCustomerId,
  normalizePhone,
  normalizeOrderNumberKey,
  normalizeAttribution,
  pickPrimaryAttribution,
  toIsoUtc,
  parseIsoMs,
  isNewerOrEqual,
  safeJsonParse,
  canonicalizeGetTarget,
  signGetHeaders,
} = require('./crm-hub-shared.cjs');

const FOURTEEN_DAYS_MS = 14 * 86400 * 1000;
const REVISIT_DEDUP_MS = 5 * 60 * 1000;
const REFRESH_COOLDOWN_MS = 30 * 1000;
const TRACK_REFRESH_COOLDOWN_MS = 5 * 60 * 1000;
const BARE_TRACK_STATUS_RE = /^(?:not[\s_-]?found|info[\s_-]?received|label[\s_-]?created|in[\s_-]?transit|out[\s_-]?for[\s_-]?delivery|available[\s_-]?for[\s_-]?pickup|pick[\s_-]?up|delivered|delivery[\s_-]?failure|exception|expired|undelivered|pending|unfulfilled|alert|待发货|已出单号|运输中|派送中|已妥投|已签收|物流异常|物流超时)$/i;
const REPURCHASE_TAG = '已签收·待复购关怀';
const TIER_RANK = Object.freeze({ D: 0, C: 1, B: 2, A: 3, S: 4 });
const STATUS_RANK = Object.freeze({ '': 0, organic: 1, abandoned: 2, converted: 3 });
const VALID_EXPLICIT_TIERS = new Set(['S', 'A', 'B', 'C', 'D']);
const DWELL_THRESHOLD_SEC = 600; // C-tier requires dwell strictly > 10 minutes (> 600s)
const VIEWED_PRODUCTS_THRESHOLD = 3; // C-tier requires unique viewed products strictly > 3 (> 3 items)
const TIER_BACKFILL_KEY = 'tier_default_d_backfill_v1';
const ZERO_PAID_FIX_KEY = 'tier_zero_paid_fix_v1';
const MERGE_LAOMAO_KEY = 'merge_laomao_to_guanghui_v1';
const TEAM_ASSET_KEY = 'team_asset_v1';

// Computes a non-PII regional hint ('PR' or '') from raw phone/address/language before PII masking,
// so agent views with PII masking enabled still accurately detect Puerto Rico localization signals.
function detectRegionHint({ phones = [], address = null, language = '' } = {}) {
  const rawLang = String(language || '').trim().toLowerCase();
  if (/^es-pr\b|波多黎各|puerto\s*rico/.test(rawLang)) return 'PR';
  for (const p of Array.isArray(phones) ? phones : []) {
    const d = String(p || '').replace(/\D+/g, '');
    if (/^1(?:787|939)\d{7}$/.test(d) || /^(?:787|939)\d{7}$/.test(d)) return 'PR';
  }
  if (address && typeof address === 'object') {
    const country = String(address.country || address.country_code || '').trim().toUpperCase();
    if (country === 'PR' || /PUERTO\s*RICO|波多黎各/.test(country)) return 'PR';
    const st = String(address.state || address.province || address.province_code || '').trim().toUpperCase();
    if (st === 'PR' || /PUERTO\s*RICO|波多黎各/.test(st)) return 'PR';
    const zip = String(address.postalCode || address.postal_code || address.zip || '').trim();
    if (/^00[6-9]\d{2}(?:-\d{4})?$/.test(zip)) return 'PR';
  }
  return '';
}
const ABANDONED_RECOVERY_KEY = 'abandoned_recovery_backfill_v1';
const ABANDONED_CLOCK_SKEW_MS = 5 * 60 * 1000;
const VALID_MANUAL_CURRENCIES = new Set(['USD', 'EUR', 'GBP', 'CAD', 'AUD']);
const VALID_MANUAL_FULFILL = new Set(['delivered', 'in_transit', 'label_created', 'unfulfilled', 'archived']);
const VALID_RECOVERY_MAIL_STATUSES = new Set(['pending', 'sending', 'sent', 'clicked', 'recovered', 'expired', 'disabled', 'failed']);

function parseOptionalIso(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    const ms = val < 1e12 ? val * 1000 : val;
    return new Date(ms).toISOString();
  }
  const s = String(val).trim();
  if (!s) return null;
  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s);
    return new Date(n < 1e12 ? n * 1000 : n).toISOString();
  }
  return toIsoUtc(s, null);
}

const MIN_VALID_VISIT_MS = Date.UTC(2020, 0, 1);

function sanitizeVisitIso(val) {
  const iso = parseOptionalIso(val);
  if (!iso) return null;
  const ms = parseIsoMs(iso);
  if (!ms || ms < MIN_VALID_VISIT_MS) return null;
  return iso;
}

function pickEarlierVisitIso(prevVal, incomingVal) {
  const prevIso = sanitizeVisitIso(prevVal);
  const incIso = sanitizeVisitIso(incomingVal);
  if (!prevIso) return incIso;
  if (!incIso) return prevIso;
  return parseIsoMs(incIso) < parseIsoMs(prevIso) ? incIso : prevIso;
}

function pickLaterVisitIso(prevVal, incomingVal) {
  const prevIso = sanitizeVisitIso(prevVal);
  const incIso = sanitizeVisitIso(incomingVal);
  if (!prevIso) return incIso;
  if (!incIso) return prevIso;
  return parseIsoMs(incIso) > parseIsoMs(prevIso) ? incIso : prevIso;
}

// Privacy boundary (dec_gv2nws37jd): STRICT allowlist of status-only storefront auto-email tracking fields.
// Subject, body, HTML, and template text are NEVER stored or forwarded into SCRM.
function sanitizeRecoveryMailMeta(raw, fallback = null) {
  const prev = (fallback && typeof fallback === 'object') ? fallback : {};
  const src = (raw && typeof raw === 'object') ? raw : null;
  if (!src && !Object.keys(prev).length) return null;

  const pickStatus = (v) => {
    const low = String(v || '').trim().toLowerCase();
    return VALID_RECOVERY_MAIL_STATUSES.has(low) ? low : '';
  };
  const nextStatusRaw = src ? pickStatus(src.status ?? src.recoveryStatus ?? src.recovery_status) : '';
  const prevStatus = pickStatus(prev.status);
  const status = nextStatusRaw || prevStatus;

  const rawStage = src ? Number(src.stage ?? src.recoveryStage ?? src.recovery_stage) : NaN;
  const prevStage = Number.isFinite(Number(prev.stage)) ? Math.max(0, Math.min(3, Math.trunc(Number(prev.stage)))) : 0;
  const stage = Number.isFinite(rawStage) ? Math.max(prevStage, Math.max(0, Math.min(3, Math.trunc(rawStage)))) : prevStage;

  const sent1At = (src ? parseOptionalIso(src.sent1At ?? src.sent1_at ?? src.sent1Ms ?? src.sent1_ms) : null) || parseOptionalIso(prev.sent1At) || null;
  const sent2At = (src ? parseOptionalIso(src.sent2At ?? src.sent2_at ?? src.sent2Ms ?? src.sent2_ms) : null) || parseOptionalIso(prev.sent2At) || null;
  const sent3At = (src ? parseOptionalIso(src.sent3At ?? src.sent3_at ?? src.sent3Ms ?? src.sent3_ms) : null) || parseOptionalIso(prev.sent3At) || null;
  const clickedAt = (src ? parseOptionalIso(src.clickedAt ?? src.clicked_at ?? src.clickedMs ?? src.clicked_ms) : null) || parseOptionalIso(prev.clickedAt) || null;
  const paidAt = (src ? parseOptionalIso(src.paidAt ?? src.paid_at ?? src.paidMs ?? src.paid_ms) : null) || parseOptionalIso(prev.paidAt) || null;
  const lastSentCand = [
    src ? parseOptionalIso(src.lastSentAt ?? src.last_sent_at ?? src.lastSentMs ?? src.last_sent_ms) : null,
    parseOptionalIso(prev.lastSentAt),
    sent1At,
    sent2At,
    sent3At,
  ].filter(Boolean).sort();
  const lastSentAt = lastSentCand.length ? lastSentCand[lastSentCand.length - 1] : null;
  const derivedCount = [sent1At, sent2At, sent3At].filter(Boolean).length;
  const rawCount = src ? Number(src.sentCount ?? src.sent_count) : NaN;
  const prevCount = Number.isFinite(Number(prev.sentCount)) ? Math.max(0, Math.trunc(Number(prev.sentCount))) : 0;
  const sentCount = Math.max(prevCount, stage, derivedCount, Number.isFinite(rawCount) ? Math.max(0, Math.min(99, Math.trunc(rawCount))) : 0);
  const updatedAt = (src ? parseOptionalIso(src.updatedAt ?? src.updated_at) : null) || parseOptionalIso(prev.updatedAt) || lastSentAt || clickedAt || null;

  if (!status && stage === 0 && sentCount === 0 && !lastSentAt && !clickedAt && !paidAt) return null;
  const effectiveStatus = status || (paidAt ? 'recovered' : clickedAt ? 'clicked' : (stage > 0 || sentCount > 0 || lastSentAt) ? 'sent' : 'pending');
  return {
    status: effectiveStatus,
    stage,
    sentCount,
    sent1At,
    sent2At,
    sent3At,
    lastSentAt,
    clickedAt,
    paidAt,
    updatedAt,
  };
}

function sanitizeAutoEmailFunnel(raw, fallback = null) {
  const prev = (fallback && typeof fallback === 'object') ? fallback : {};
  const src = (raw && typeof raw === 'object') ? raw : null;
  if (!src && !Object.keys(prev).length) return null;

  const pickStatus = (v) => {
    const low = String(v || '').trim().toLowerCase();
    return VALID_RECOVERY_MAIL_STATUSES.has(low) ? low : '';
  };
  const recoveryStatus = (src ? pickStatus(src.recoveryStatus ?? src.recovery_status) : '') || pickStatus(prev.recoveryStatus);
  const rawStage = src ? Number(src.recoveryStage ?? src.recovery_stage) : NaN;
  const prevStage = Number.isFinite(Number(prev.recoveryStage)) ? Math.max(0, Math.min(3, Math.trunc(Number(prev.recoveryStage)))) : 0;
  const recoveryStage = Number.isFinite(rawStage) ? Math.max(prevStage, Math.max(0, Math.min(3, Math.trunc(rawStage)))) : prevStage;
  const recoveryLastSentAt = (src ? parseOptionalIso(src.recoveryLastSentAt ?? src.recovery_last_sent_at ?? src.recoveryLastSentMs) : null) || parseOptionalIso(prev.recoveryLastSentAt) || null;
  const recoveryClickedAt = (src ? parseOptionalIso(src.recoveryClickedAt ?? src.recovery_clicked_at ?? src.recoveryClickedMs) : null) || parseOptionalIso(prev.recoveryClickedAt) || null;

  const rawBrowse = src ? Number(src.browseReminderCount ?? src.browse_reminder_count) : NaN;
  const prevBrowse = Number.isFinite(Number(prev.browseReminderCount)) ? Math.max(0, Math.trunc(Number(prev.browseReminderCount))) : 0;
  const browseReminderCount = Number.isFinite(rawBrowse) ? Math.max(prevBrowse, Math.max(0, Math.min(999, Math.trunc(rawBrowse)))) : prevBrowse;
  const browseReminderLastAt = (src ? parseOptionalIso(src.browseReminderLastAt ?? src.browse_reminder_last_at ?? src.browseReminderLastMs) : null) || parseOptionalIso(prev.browseReminderLastAt) || null;

  const vipWelcomeSent = Boolean((src && (src.vipWelcomeSent ?? src.vip_welcome_sent)) || prev.vipWelcomeSent);
  const vipWelcomeAt = (src ? parseOptionalIso(src.vipWelcomeAt ?? src.vip_welcome_at ?? src.vipWelcomeMs) : null) || parseOptionalIso(prev.vipWelcomeAt) || null;

  const rawTotal = src ? Number(src.totalAutoSent ?? src.total_auto_sent) : NaN;
  const prevTotal = Number.isFinite(Number(prev.totalAutoSent)) ? Math.max(0, Math.trunc(Number(prev.totalAutoSent))) : 0;
  const derivedMinTotal = recoveryStage + browseReminderCount + (vipWelcomeSent ? 1 : 0);
  const totalAutoSent = Math.max(prevTotal, derivedMinTotal, Number.isFinite(rawTotal) ? Math.max(0, Math.min(9999, Math.trunc(rawTotal))) : 0);

  const lastCand = [
    src ? parseOptionalIso(src.lastAutoEmailAt ?? src.last_auto_email_at ?? src.lastAutoEmailMs) : null,
    parseOptionalIso(prev.lastAutoEmailAt),
    recoveryLastSentAt,
    browseReminderLastAt,
    vipWelcomeAt,
  ].filter(Boolean).sort();
  const lastAutoEmailAt = lastCand.length ? lastCand[lastCand.length - 1] : null;
  const updatedAt = (src ? parseOptionalIso(src.updatedAt ?? src.updated_at) : null) || parseOptionalIso(prev.updatedAt) || lastAutoEmailAt || null;

  if (!recoveryStatus && recoveryStage === 0 && browseReminderCount === 0 && !vipWelcomeSent && totalAutoSent === 0 && !lastAutoEmailAt) {
    return null;
  }
  return {
    recoveryStatus,
    recoveryStage,
    recoveryLastSentAt,
    recoveryClickedAt,
    browseReminderCount,
    browseReminderLastAt,
    vipWelcomeSent,
    vipWelcomeAt,
    totalAutoSent,
    lastAutoEmailAt,
    updatedAt,
  };
}

function summarizeAutoEmailTracking(orders = [], fingerprints = []) {
  let recoveryStatus = '';
  let recoveryStage = 0;
  let recoveryLastSentAt = null;
  let recoveryClickedAt = null;
  let browseReminderCount = 0;
  let browseReminderLastAt = null;
  let vipWelcomeSent = false;
  let vipWelcomeAt = null;
  let totalAutoSent = 0;
  let lastAutoEmailAt = null;

  const laterOf = (a, b) => (!a ? b : !b ? a : (parseIsoMs(b) > parseIsoMs(a) ? b : a));
  const statusPrio = { '': 0, pending: 1, disabled: 1, expired: 2, failed: 2, sending: 3, sent: 4, clicked: 5, recovered: 6 };

  for (const o of orders) {
    const rm = o?.recoveryMail;
    if (!rm || typeof rm !== 'object') continue;
    if ((statusPrio[rm.status] || 0) >= (statusPrio[recoveryStatus] || 0) && rm.status) recoveryStatus = rm.status;
    if (Number(rm.stage) > recoveryStage) recoveryStage = Number(rm.stage);
    recoveryLastSentAt = laterOf(recoveryLastSentAt, rm.lastSentAt || null);
    recoveryClickedAt = laterOf(recoveryClickedAt, rm.clickedAt || null);
    lastAutoEmailAt = laterOf(lastAutoEmailAt, rm.lastSentAt || rm.clickedAt || null);
    totalAutoSent = Math.max(totalAutoSent, Number(rm.sentCount) || 0);
  }
  for (const fp of fingerprints) {
    const af = fp?.autoEmailFunnel;
    if (!af || typeof af !== 'object') continue;
    if ((statusPrio[af.recoveryStatus] || 0) >= (statusPrio[recoveryStatus] || 0) && af.recoveryStatus) recoveryStatus = af.recoveryStatus;
    if (Number(af.recoveryStage) > recoveryStage) recoveryStage = Number(af.recoveryStage);
    recoveryLastSentAt = laterOf(recoveryLastSentAt, af.recoveryLastSentAt || null);
    recoveryClickedAt = laterOf(recoveryClickedAt, af.recoveryClickedAt || null);
    browseReminderCount += Math.max(0, Number(af.browseReminderCount) || 0);
    browseReminderLastAt = laterOf(browseReminderLastAt, af.browseReminderLastAt || null);
    if (af.vipWelcomeSent) vipWelcomeSent = true;
    vipWelcomeAt = laterOf(vipWelcomeAt, af.vipWelcomeAt || null);
    totalAutoSent = Math.max(totalAutoSent, Number(af.totalAutoSent) || 0);
    lastAutoEmailAt = laterOf(lastAutoEmailAt, af.lastAutoEmailAt || null);
  }

  const hasTracking = Boolean(recoveryStatus || recoveryStage > 0 || browseReminderCount > 0 || vipWelcomeSent || totalAutoSent > 0 || lastAutoEmailAt);
  return {
    hasTracking,
    recoveryStatus,
    recoveryStage,
    recoveryLastSentAt,
    recoveryClickedAt,
    browseReminderCount,
    browseReminderLastAt,
    vipWelcomeSent,
    vipWelcomeAt,
    totalAutoSent,
    lastAutoEmailAt,
  };
}

function extractDwellSeconds(snap) {
  if (!snap || typeof snap !== 'object') return 0;
  const raw = snap.dwellSeconds ?? snap.browseDurationSec ?? snap.totalDwellSeconds ?? snap.stayDurationSec ?? snap.staySeconds ?? snap.sessionDurationSec ?? 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

function viewedProductDedupKey(item, fallbackIdx = 0) {
  if (!item || typeof item !== 'object') return '';
  const id = String(item.productId ?? item.product_id ?? item.id ?? '').trim();
  if (id) return `id:${id.toLowerCase()}`;
  const sku = String(item.sku ?? '').trim();
  if (sku) return `sku:${sku.toLowerCase()}`;
  const slug = String(item.slug ?? item.url ?? item.permalink ?? '').trim();
  if (slug) return `url:${slug.toLowerCase()}`;
  const title = String(item.title ?? item.name ?? '').trim();
  if (title) return `t:${title.toLowerCase()}`;
  return `idx:${fallbackIdx}`;
}

function countUniqueViewedProducts(viewedList) {
  if (!Array.isArray(viewedList) || viewedList.length === 0) return 0;
  const seen = new Set();
  for (let i = 0; i < viewedList.length; i++) {
    const it = viewedList[i];
    if (!it || typeof it !== 'object') continue;
    const k = viewedProductDedupKey(it, i);
    if (k) seen.add(k);
  }
  return seen.size;
}

function clusterMeetsBTier(fps) {
  if (!Array.isArray(fps) || fps.length === 0) return false;
  for (const fp of fps) {
    if (!fp) continue;
    const cart = Array.isArray(fp.cartItems) ? fp.cartItems : safeJsonParse(fp.cart_items_json, []);
    if (Array.isArray(cart) && cart.length > 0) return true;
    const tags = Array.isArray(fp.tags) ? fp.tags : safeJsonParse(fp.tags_json, []);
    if (Array.isArray(tags) && tags.some((t) => /^(?:v\d+_)?(?:lead_|coupon_)/i.test(String(t || '').trim()))) return true;
  }
  return false;
}

function computeScopedCartAndAbandonedAmounts(fingerprints, orderRows, includeCartQuantity = false) {
  // Latest cart snapshot per store (avoids double counting older snapshots for same store)
  const latestFpByStore = new Map();
  for (const fp of Array.isArray(fingerprints) ? fingerprints : []) {
    if (!fp) continue;
    const sk = String(fp.store_id || fp.storeId || fp.store_domain || fp.storeDomain || '__default__').trim().toLowerCase();
    const ts = Math.max(
      parseIsoMs(fp.last_visited_at || fp.lastVisitedAt),
      parseIsoMs(fp.updated_at || fp.updatedAt),
      parseIsoMs(fp.synced_at || fp.syncedAt)
    );
    const prev = latestFpByStore.get(sk);
    if (!prev || ts >= prev.ts) latestFpByStore.set(sk, { fp, ts });
  }
  const cartByStore = new Map();
  let cartSum = 0;
  let cartQuantity = 0;
  for (const [sk, { fp }] of latestFpByStore.entries()) {
    const cart = Array.isArray(fp.cartItems) ? fp.cartItems : safeJsonParse(fp.cart_items_json, []);
    if (!Array.isArray(cart)) continue;
    let storeCart = 0;
    for (const it of cart) {
      if (!it || typeof it !== 'object') continue;
      const unit = Number(it.unitPrice ?? it.unit_price ?? it.price ?? 0);
      const qty = Math.max(1, Number(it.qty ?? it.quantity ?? 1) || 1);
      if (includeCartQuantity) cartQuantity += Number.isSafeInteger(qty) ? qty : 1;
      if (Number.isFinite(unit) && unit > 0) storeCart += unit * qty;
      else {
        const line = Number(it.lineTotal ?? it.line_total ?? 0);
        if (Number.isFinite(line) && line > 0) storeCart += line;
      }
    }
    if (storeCart > 0) {
      cartByStore.set(sk, storeCart);
      cartSum += storeCart;
    }
  }
  // Latest active abandoned checkout per store (prevents progressive cart-edit checkouts from multiplying 3x)
  const latestAbByStore = new Map();
  for (const o of Array.isArray(orderRows) ? orderRows : []) {
    if (!o) continue;
    const kind = o.record_kind ?? o.recordKind ?? '';
    const conv = o.converted_order_id ?? o.convertedOrderId ?? null;
    if (kind !== 'abandoned' || conv) continue;
    const sk = String(o.store_id || o.storeId || o.store_domain || o.storeDomain || '__default__').trim().toLowerCase();
    const ts = Math.max(parseIsoMs(o.placed_at || o.placedAt), parseIsoMs(o.updated_at || o.updatedAt));
    const amt = Math.max(0, Number(o.amount || 0) || 0);
    const prev = latestAbByStore.get(sk);
    if (!prev || ts > prev.ts || (ts === prev.ts && amt > prev.amt)) {
      latestAbByStore.set(sk, { amt, ts });
    }
  }
  let abandonedSum = 0;
  for (const { amt } of latestAbByStore.values()) abandonedSum += amt;
  // Per-store potential: abandoned checkout supersedes same-store cart snapshot (no double count),
  // while distinct stores with independent carts/abandoned checkouts sum cleanly.
  const allStoreKeys = new Set([...cartByStore.keys(), ...latestAbByStore.keys()]);
  let potentialSum = 0;
  for (const sk of allStoreKeys) {
    const ab = latestAbByStore.get(sk)?.amt || 0;
    const ct = cartByStore.get(sk) || 0;
    potentialSum += ab > 0 ? ab : ct;
  }
  return {
    cartAmount: cartSum.toFixed(2),
    ...(includeCartQuantity ? { cartQuantity } : {}),
    abandonedAmount: abandonedSum.toFixed(2),
    potentialAmount: potentialSum.toFixed(2),
  };
}

function clusterMeetsCTier(fps) {
  if (!Array.isArray(fps) || fps.length === 0) return false;
  let totalDwell = 0;
  const seenProducts = new Set();
  for (const fp of fps) {
    if (!fp) continue;
    const ds = Number(fp.dwell_seconds ?? fp.dwellSeconds ?? 0);
    if (Number.isFinite(ds) && ds > 0) totalDwell += Math.round(ds);
    const viewed = Array.isArray(fp.viewedProducts) ? fp.viewedProducts : safeJsonParse(fp.viewed_products_json, []);
    if (Array.isArray(viewed)) {
      for (let i = 0; i < viewed.length; i++) {
        const it = viewed[i];
        if (!it || typeof it !== 'object') continue;
        const k = viewedProductDedupKey(it, i);
        if (k) seenProducts.add(k);
      }
    }
  }
  return totalDwell > DWELL_THRESHOLD_SEC && seenProducts.size > VIEWED_PRODUCTS_THRESHOLD;
}

const ANON_PAID_NAME_PREFIX = '待绑定付款单 · ';
const GENERIC_CUSTOMER_PLACEHOLDER_NAMES = new Set([
  'whatsapp 客户',
  'whatsapp客户',
  '独立站客户',
  '新客户',
  '匿名访客',
  '匿名客户',
  'unknown',
  'customer',
  'guest',
]);
const GENERIC_V2_CHECKOUT_HOSTS = new Set([
  'vialmaylin.com',
  'www.vialmaylin.com',
  'v2.vialcovepeptides.com',
]);

function isAnonymousPlaceholderName(name, id) {
  const n = String(name || '').trim();
  return !n || n === id || n.startsWith(ANON_PAID_NAME_PREFIX);
}

function isGenericCustomerPlaceholderName(name, id = '') {
  const n = String(name || '').trim();
  if (!n || (id && n === id) || n.startsWith(ANON_PAID_NAME_PREFIX)) return true;
  return GENERIC_CUSTOMER_PLACEHOLDER_NAMES.has(n.toLowerCase());
}

function formatFullNameFromRow(row) {
  if (!row) return '';
  const parts = [String(row.first_name || '').trim(), String(row.last_name || '').trim()].filter(Boolean);
  const full = parts.join(' ').trim();
  return full && !isGenericCustomerPlaceholderName(full, row.id) ? full : '';
}

function isRealPaidOrderRow(o) {
  if (!o) return false;
  const kind = o.record_kind ?? o.recordKind ?? 'order';
  const status = o.order_status ?? o.orderStatus ?? '';
  const rel = o.order_relation_type ?? o.orderRelationType ?? 'normal';
  const amt = Number(o.amount || 0);
  return (
    kind === 'order' &&
    (status === 'paid' || status === 'partially_refunded') &&
    rel !== 'reship' &&
    Number.isFinite(amt) &&
    amt > 0
  );
}

function hasDeliveredOrderInScope(scopedOrders = [], scopedLegacyOrders = []) {
  const hitOrder = (scopedOrders || []).some((o) => {
    if ((o.record_kind ?? o.recordKind ?? 'order') !== 'order') return false;
    const ost = String(o.order_status ?? o.orderStatus ?? '').toLowerCase();
    if (ost === 'cancelled' || ost === 'refunded') return false;
    return String(o.fulfillment_status ?? o.fulfillmentStatus ?? '').toLowerCase() === 'delivered';
  });
  if (hitOrder) return true;
  return (scopedLegacyOrders || []).some((l) => {
    const st = String(l.fulfillment_status ?? l.shipping ?? l.status ?? '').toLowerCase();
    return st === 'delivered';
  });
}

function normalizeShipmentKey(sh) {
  if (!sh || typeof sh !== 'object') return '';
  return String(sh.trackingNumber ?? sh.tracking_number ?? sh.number ?? '').trim().toUpperCase();
}

function normalizeShipmentStatus(raw, fallback = 'label_created') {
  const s = String(raw || '').trim();
  if (!s) return fallback;
  const low = s.toLowerCase().replace(/[\s-]+/g, '_');
  if (['unfulfilled', 'label_created', 'in_transit', 'out_for_delivery', 'delivered', 'exception', 'expired', 'archived'].includes(low)) {
    return low;
  }
  if (low === 'notfound' || low === 'not_found' || low === 'inforeceived' || low === 'info_received' || low === 'pending') return 'label_created';
  if (low === 'intransit' || low === 'transit') return 'in_transit';
  if (low === 'outfordelivery' || low === 'pickup' || low === 'pick_up' || low === 'availableforpickup' || low === 'available_for_pickup') return 'out_for_delivery';
  if (low === 'undelivered' || low === 'deliveryfailure' || low === 'delivery_failure' || low === 'alert') return 'exception';
  return low;
}

function normalizeShipmentEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const timeRaw = String(ev.time ?? ev.time_iso ?? ev.timeIso ?? ev.occurredAt ?? ev.date ?? '').trim();
  const location = String(ev.location ?? ev.city ?? '').trim();
  const description = String(ev.description ?? ev.text ?? ev.detail ?? ev.message ?? '').trim();
  const stage = String(ev.stage ?? ev.subStatus ?? ev.sub_status ?? '').trim();
  if (!description && !timeRaw && !location) return null;
  const out = {
    time: timeRaw || null,
    location,
    description,
  };
  if (stage) out.stage = stage;
  return out;
}

function normalizeShipmentEventsList(list) {
  if (!Array.isArray(list) || list.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const n = normalizeShipmentEvent(item);
    if (!n) continue;
    const key = `${n.time || ''}|${n.location.toLowerCase()}|${n.description.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(n);
  }
  return out;
}

const FULFILLMENT_PROGRESS_RANK = Object.freeze({
  unfulfilled: 0,
  label_created: 1,
  in_transit: 2,
  out_for_delivery: 3,
  exception: 4,
  expired: 4,
  delivered: 5,
  archived: 6,
});

function getFulfillmentProgressRank(status) {
  const s = String(status || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(FULFILLMENT_PROGRESS_RANK, s)
    ? FULFILLMENT_PROGRESS_RANK[s]
    : 0;
}

function getStoreSpecificity(storeId) {
  const s = String(storeId || '').trim().toLowerCase();
  if (!s || s === 'v2' || s === 'hq') return 0;
  if (s === 's0001') return 1;
  return 2;
}

function isCanonicalOrderNumberKey(ordNumKey) {
  const k = String(ordNumKey || '').trim().toUpperCase();
  if (k.length < 6) return false;
  if (!/[A-Z]/.test(k) || !/\d/.test(k)) return false;
  if (/^(?:CHK|WC|VC2|CHAT|MANUAL|OMS)/.test(k)) return false;
  return true;
}

function isVirtualShadowOrderKey(extId, omsId) {
  const s = String(extId || omsId || '').toLowerCase();
  return /(?:^|:)(?:wc_9002\d+|wc_200\d+|chat_sale_row_\d+)$/.test(s);
}

function extractOrderNumericTail(extId, omsId) {
  const s = String(extId || omsId || '').toLowerCase();
  const mVc2 = s.match(/(?:^|:)vc2_(\d+)$/);
  if (mVc2) return mVc2[1];
  const mWc9 = s.match(/(?:^|:)wc_9002(\d{4,})$/);
  if (mWc9) return mWc9[1];
  const mWc2 = s.match(/(?:^|:)wc_200(\d{4,})\d$/);
  if (mWc2) return mWc2[1];
  const mWc = s.match(/(?:^|:)wc_(\d+)$/);
  if (mWc) return mWc[1];
  return '';
}

function scoreItemsRichness(items) {
  if (!Array.isArray(items) || items.length === 0) return 0;
  let score = items.length * 10;
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    if (it.imageUrl) score += 20;
    if (it.spu) score += 10;
    if (it.isGift || it.giftLabel) score += 5;
    if (Number(it.unitPrice || it.lineTotal || 0) > 0) score += 15;
  }
  return score;
}

function mergeOneShipment(prev, inc, options = {}) {
  const prevObj = prev && typeof prev === 'object' ? prev : null;
  const incObj = inc && typeof inc === 'object' ? inc : {};
  const trackingNumber = String(incObj.trackingNumber ?? incObj.tracking_number ?? incObj.number ?? prevObj?.trackingNumber ?? '').trim();
  const carrier = String(incObj.carrier ?? incObj.carrierName ?? incObj.carrier_name ?? '').trim() || String(prevObj?.carrier ?? '').trim();
  const carrierCode = String(incObj.carrierCode ?? incObj.carrier_code ?? '').trim() || String(prevObj?.carrierCode ?? '').trim();
  const prevStatus = prevObj?.status ? normalizeShipmentStatus(prevObj.status) : '';
  const rawStatus = normalizeShipmentStatus(incObj.status, prevStatus || 'label_created');
  const regressed = Boolean(
    options.preventStatusRegression &&
    prevStatus &&
    getFulfillmentProgressRank(prevStatus) > getFulfillmentProgressRank(rawStatus)
  );
  const status = regressed ? prevStatus : rawStatus;
  const prevSubStatus = String(prevObj?.subStatus ?? prevObj?.sub_status ?? '').trim();
  const incSubStatus = String(incObj.subStatus ?? incObj.sub_status ?? '').trim();
  const subStatus = regressed ? (prevSubStatus || incSubStatus) : (incSubStatus || prevSubStatus);
  const estimatedDelivery = String(incObj.estimatedDelivery ?? incObj.estimated_delivery ?? incObj.eta ?? '').trim()
    || String(prevObj?.estimatedDelivery ?? prevObj?.estimated_delivery ?? prevObj?.eta ?? '').trim()
    || null;
  const trackingUrl = String(incObj.trackingUrl ?? incObj.tracking_url ?? '').trim() || String(prevObj?.trackingUrl ?? prevObj?.tracking_url ?? '').trim();

  const prevEvs = normalizeShipmentEventsList(prevObj?.events);
  const incEvs = normalizeShipmentEventsList(incObj.events);
  let events = incEvs.length > 0 ? incEvs : prevEvs;
  if (prevEvs.length > 0 && (regressed || (incEvs.length === 1 && prevEvs.length > 1))) {
    const combined = normalizeShipmentEventsList([...incEvs, ...prevEvs]);
    combined.sort((a, b) => (parseIsoMs(b.time) || 0) - (parseIsoMs(a.time) || 0));
    events = combined;
  }

  let incText = String(incObj.lastEventText ?? incObj.last_event_text ?? '').trim();
  const prevText = String(prevObj?.lastEventText ?? prevObj?.last_event_text ?? '').trim();
  let incAt = incObj.lastEventAt ?? incObj.last_event_at ?? null;
  const prevAt = prevObj?.lastEventAt ?? prevObj?.last_event_at ?? null;

  if (incEvs.length > 0 && (!incText || BARE_TRACK_STATUS_RE.test(incText)) && incEvs[0].description) {
    incText = incEvs[0].location ? `${incEvs[0].description} (${incEvs[0].location})` : incEvs[0].description;
    if (!incAt && incEvs[0].time) incAt = incEvs[0].time;
  }

  const incAtMs = parseIsoMs(incAt) || 0;
  const prevAtMs = parseIsoMs(prevAt) || 0;
  const incIsBare = !incText || BARE_TRACK_STATUS_RE.test(incText);
  const prevIsRich = Boolean(prevText && !BARE_TRACK_STATUS_RE.test(prevText));

  let lastEventText = incText;
  let lastEventAt = incAt || prevAt || null;
  if (regressed && prevText && (prevAtMs >= incAtMs || !incAtMs)) {
    lastEventText = prevText;
    lastEventAt = prevAt || incAt || null;
  } else if (!incText && prevText) {
    lastEventText = prevText;
    lastEventAt = prevAt || incAt || null;
  } else if (incIsBare && prevIsRich && (!prevStatus || status === prevStatus) && (incAtMs === 0 || prevAtMs === 0 || incAtMs <= prevAtMs + 60_000)) {
    lastEventText = prevText;
    lastEventAt = prevAtMs >= incAtMs ? (prevAt || incAt) : (incAt || prevAt);
  } else if (prevIsRich && status === prevStatus && prevAtMs > 0 && incAtMs > 0 && incAtMs < prevAtMs) {
    lastEventText = prevText;
    lastEventAt = prevAt;
  }

  const out = {
    ...(prevObj || {}),
    ...incObj,
    trackingNumber,
    carrier,
    status,
    lastEventAt,
    lastEventText,
  };
  if (carrierCode) out.carrierCode = carrierCode;
  if (subStatus) out.subStatus = subStatus;
  else delete out.subStatus;
  if (estimatedDelivery) out.estimatedDelivery = estimatedDelivery;
  else delete out.estimatedDelivery;
  if (trackingUrl) out.trackingUrl = trackingUrl;
  if (events.length > 0) out.events = events;
  else if (Array.isArray(out.events) && out.events.length === 0) out.events = [];
  delete out.tracking_number;
  delete out.carrier_code;
  delete out.sub_status;
  delete out.estimated_delivery;
  delete out.tracking_url;
  delete out.last_event_text;
  delete out.last_event_at;
  return out;
}

function mergeShipmentsPreservingHistory(existingRaw, incomingRaw, options = {}) {
  const existingList = Array.isArray(existingRaw) ? existingRaw.filter((s) => s && typeof s === 'object') : [];
  if (!Array.isArray(incomingRaw)) {
    return existingList.map((s) => mergeOneShipment(null, s));
  }
  const incomingList = incomingRaw.filter((s) => s && typeof s === 'object');
  if (incomingList.length === 0) {
    return options.keepExistingWhenEmpty && existingList.length > 0
      ? existingList.map((s) => mergeOneShipment(null, s))
      : [];
  }

  const prevByKey = new Map();
  for (const prev of existingList) {
    const k = normalizeShipmentKey(prev);
    if (k && !prevByKey.has(k)) prevByKey.set(k, prev);
  }

  const seenKeys = new Set();
  const merged = [];
  for (const inc of incomingList) {
    const k = normalizeShipmentKey(inc);
    const prev = k ? prevByKey.get(k) : null;
    if (k) {
      if (seenKeys.has(k)) {
        const idx = merged.findIndex((x) => normalizeShipmentKey(x) === k);
        if (idx >= 0) merged[idx] = mergeOneShipment(merged[idx], inc, options);
        continue;
      }
      seenKeys.add(k);
    }
    merged.push(mergeOneShipment(prev, inc, options));
  }

  if (options.keepUnmentioned) {
    for (const prev of existingList) {
      const k = normalizeShipmentKey(prev);
      if (k && !seenKeys.has(k)) {
        merged.push(mergeOneShipment(null, prev));
      }
    }
  }
  return merged;
}

function deriveOrderFulfillmentFromShipments(shipments, fallback = 'unfulfilled') {
  const list = Array.isArray(shipments) ? shipments.filter(Boolean) : [];
  if (list.length === 0) return fallback || 'unfulfilled';
  const statuses = list.map((s) => normalizeShipmentStatus(s.status, 'label_created'));
  if (statuses.includes('exception')) return 'exception';
  if (statuses.includes('expired')) return 'expired';
  if (statuses.includes('out_for_delivery')) return 'out_for_delivery';
  if (statuses.includes('in_transit')) return 'in_transit';
  if (statuses.includes('label_created')) return 'label_created';
  if (statuses.every((s) => s === 'delivered')) return 'delivered';
  if (statuses.every((s) => s === 'archived')) return 'archived';
  return fallback || statuses[0] || 'unfulfilled';
}

function createCrmHubService(db, opts = {}) {
  const dataDir = String(opts.dataDir || '').trim();
  const abandonedCooldownMs = opts.abandonedCooldownMs ?? 25 * 60 * 1000;
  const omsBaseUrl = String(opts.omsBaseUrl ?? process.env.WA_SCRM_OMS_URL ?? '').replace(/\/+$/, '');
  const omsSecret = String(opts.omsSecret ?? process.env.WA_SCRM_OMS_SECRET ?? process.env.OMS_SCRM_SHARED_SECRET ?? 'dev-scrm-secret');
  const storefrontSecret = String(opts.storefrontSecret ?? process.env.WA_SCRM_STOREFRONT_SECRET ?? process.env.OMS_WEBHOOK_SECRET ?? 'dev-storefront-secret');
  const onBroadcast = typeof opts.onBroadcast === 'function' ? opts.onBroadcast : () => {};
  const onNotify = typeof opts.onNotify === 'function' ? opts.onNotify : () => {};
  const canonicalizeAgent = typeof opts.canonicalizeAgent === 'function'
    ? (k) => String(opts.canonicalizeAgent(normalizeMediaBuyer(k)) || normalizeMediaBuyer(k) || '').trim().toLowerCase()
    : (k) => String(normalizeMediaBuyer(k) || '').trim().toLowerCase();
  const resolveAgentDisplayName = (rawKey) => {
    const k = canonicalizeAgent(rawKey);
    if (!k) return '';
    if (typeof opts.resolveAgentName === 'function') {
      const hit = String(opts.resolveAgentName(k) || '').trim();
      if (hit) return hit;
    }
    const st = db.prepare(`SELECT media_buyer_label FROM crm_stores WHERE lower(assigned_site) = ? OR lower(media_buyer) = ? LIMIT 1`).get(k, k);
    if (st?.media_buyer_label) return String(st.media_buyer_label);
    return k;
  };
  const getExcludedPhones = (fresh = false) => loadExcludedPhoneSet(dataDir, fresh ? { db, fresh: true } : { db });
  const isSupRole = (u) => Boolean(u && (u.role === 'admin' || u.role === 'supervisor'));
  const agentKeyOf = (u) => canonicalizeAgent(u?.site || u?.username || '');
  const refreshTimestamps = new Map(); // customerId -> lastMs
  const trackingRefreshTimestamps = new Map(); // normalized trackingNumber -> lastMs
  const trackingCooldownMs = opts.trackingRefreshCooldownMs ?? TRACK_REFRESH_COOLDOWN_MS;
  const posterFetchImpl = typeof opts.posterFetchImpl === 'function' ? opts.posterFetchImpl : fetch;
  const catalogFetchImpl = typeof opts.catalogFetchImpl === 'function' ? opts.catalogFetchImpl : fetch;
  const CATALOG_STALE_MS = 24 * 60 * 60 * 1000;
  let catalogSyncInflight = null;
  let cachedCatalogSkuIndex = { version: '', map: new Map() };

  function getCatalogSkuIndex() {
    try {
      const row = db.prepare(`SELECT snapshot_version, payload_json FROM crm_catalog_snapshots WHERE scope_key = 'global'`).get();
      if (!row || !row.payload_json) return new Map();
      const ver = String(row.snapshot_version || '');
      if (ver && cachedCatalogSkuIndex.version === ver && cachedCatalogSkuIndex.map.size > 0) {
        return cachedCatalogSkuIndex.map;
      }
      const payload = safeJsonParse(row.payload_json, {});
      const items = Array.isArray(payload.items) ? payload.items : [];
      const map = new Map();
      const putKey = (rawKey, item) => {
        const k = String(rawKey || '').trim().toUpperCase();
        if (!k || map.has(k)) return;
        map.set(k, item);
      };
      for (const it of items) {
        if (!it || typeof it !== 'object') continue;
        const priceNum = Number(it.unitPrice ?? it.price ?? 0);
        if (!Number.isFinite(priceNum) || priceNum <= 0) continue;
        const norm = {
          sku: String(it.sku || it.shortCode || '').trim(),
          productName: String(it.productName || it.displayTitle || it.sku || '').trim(),
          spec: String(it.spec || '').trim(),
          unitPrice: priceNum.toFixed(2),
          imageUrl: String(it.imageUrl || '').trim(),
        };
        putKey(it.sku, norm);
        putKey(it.shortCode, norm);
        if (Array.isArray(it.aliases)) {
          for (const al of it.aliases) putKey(al, norm);
        }
      }
      cachedCatalogSkuIndex = { version: ver || String(Date.now()), map };
      return map;
    } catch {
      return new Map();
    }
  }

  function enrichZeroAmountAbandonedOrder(rawAmount, rawItems, isAbandoned, { proxyImages = true } = {}) {
    const items = Array.isArray(rawItems) ? rawItems : [];
    const baseAmt = Number(rawAmount || 0);
    if (!isAbandoned || (Number.isFinite(baseAmt) && baseAmt > 0) || items.length === 0) {
      return { amount: String(rawAmount || '0.00'), amountEstimated: false, items };
    }
    const skuIndex = getCatalogSkuIndex();
    if (!skuIndex || skuIndex.size === 0) {
      return { amount: String(rawAmount || '0.00'), amountEstimated: false, items };
    }
    let estTotal = 0;
    let matchedAny = false;
    const enrichedItems = items.map((it) => {
      if (!it || typeof it !== 'object') return it;
      const qty = Math.max(1, Math.trunc(Number(it.qty ?? it.quantity ?? 1) || 1));
      const existingPrice = Number(it.unitPrice ?? it.price ?? 0);
      if (Number.isFinite(existingPrice) && existingPrice > 0) {
        estTotal += existingPrice * qty;
        return it;
      }
      const skuKey = String(it.sku || it.shortCode || it.title || '').trim().toUpperCase();
      const hit = skuKey ? skuIndex.get(skuKey) : null;
      if (!hit) return it;
      matchedAny = true;
      const unitNum = Number(hit.unitPrice);
      const lineTotal = (unitNum * qty).toFixed(2);
      estTotal += unitNum * qty;
      const rawTitle = String(it.title || '').trim();
      const bareSkuTitle = !rawTitle || rawTitle.toUpperCase() === skuKey;
      const resolvedTitle = bareSkuTitle ? hit.productName : rawTitle;
      const rawImg = String(it.imageUrl || it.image_url || it.thumbnail || hit.imageUrl || '').trim();
      const resolvedImg = rawImg ? (proxyImages ? registerCatalogImageUrl(rawImg) : rawImg) : '';
      return {
        ...it,
        title: resolvedTitle,
        productName: String(it.productName || '').trim() || hit.productName,
        spec: String(it.spec || it.variant || '').trim() || hit.spec,
        unitPrice: hit.unitPrice,
        lineTotal,
        priceEstimated: true,
        ...(resolvedImg ? { imageUrl: resolvedImg } : {}),
      };
    });
    if (!matchedAny || estTotal <= 0) {
      return { amount: String(rawAmount || '0.00'), amountEstimated: false, items };
    }
    return {
      amount: estTotal.toFixed(2),
      amountEstimated: true,
      items: enrichedItems,
    };
  }

  function backfillZeroAmountAbandonedOrders(nowIso = new Date().toISOString()) {
    const skuIndex = getCatalogSkuIndex();
    if (!skuIndex || skuIndex.size === 0) {
      return { ok: true, scanned: 0, updatedOrders: 0, updatedTodos: 0, updatedTimeline: 0, updatedNotifications: 0 };
    }
    const zeroRows = db.prepare(`
      SELECT oms_order_id, customer_id, order_number, amount, items_json, pricing_json
      FROM scrm_orders_mirror
      WHERE (record_kind = 'abandoned' OR order_status = 'abandoned')
        AND CAST(IFNULL(amount, 0) AS REAL) <= 0
        AND IFNULL(items_json, '') NOT IN ('', '[]', 'null')
    `).all();
    if (zeroRows.length === 0) {
      return { ok: true, scanned: 0, updatedOrders: 0, updatedTodos: 0, updatedTimeline: 0, updatedNotifications: 0 };
    }
    let updatedOrders = 0;
    let updatedTodos = 0;
    let updatedTimeline = 0;
    let updatedNotifications = 0;
    const replaceZeroMoney = (str, amt) => String(str || '')
      .replace(/\(\$0(?:\.00)?\)/g, `($${amt})`)
      .replace(/\$0\.00\b/g, `$${amt}`);

    withTransaction(db, () => {
      for (const row of zeroRows) {
        const items = safeJsonParse(row.items_json, []);
        const est = enrichZeroAmountAbandonedOrder(row.amount, items, true, { proxyImages: false });
        if (!est.amountEstimated || !(Number(est.amount) > 0)) continue;
        const nextPricing = safeJsonParse(row.pricing_json, {});
        const pricingObj = (nextPricing && typeof nextPricing === 'object' && !Array.isArray(nextPricing)) ? { ...nextPricing } : {};
        pricingObj.amountEstimated = true;
        db.prepare(`
          UPDATE scrm_orders_mirror
          SET amount = ?, items_json = ?, pricing_json = ?, synced_at = ?
          WHERE oms_order_id = ?
        `).run(est.amount, JSON.stringify(est.items), JSON.stringify(pricingObj), nowIso, row.oms_order_id);
        updatedOrders += 1;

        const todos = db.prepare(`
          SELECT id, title, detail_json FROM crm_todos
          WHERE kind = 'abandoned_checkout' AND ref_order_id = ?
        `).all(row.oms_order_id);
        for (const t of todos) {
          const nextTitle = replaceZeroMoney(t.title, est.amount);
          const det = safeJsonParse(t.detail_json, {});
          const nextDet = (det && typeof det === 'object' && !Array.isArray(det)) ? { ...det } : {};
          if (Number(nextDet.amount || 0) <= 0) {
            nextDet.amount = est.amount;
            nextDet.amountEstimated = true;
          }
          const nextDetStr = JSON.stringify(nextDet);
          if (nextTitle !== t.title || nextDetStr !== t.detail_json) {
            db.prepare(`UPDATE crm_todos SET title = ?, detail_json = ?, updated_at = ? WHERE id = ?`)
              .run(nextTitle, nextDetStr, nowIso, t.id);
            updatedTodos += 1;
          }
        }

        const ordNum = String(row.order_number || '').trim();
        if (ordNum) {
          const tls = db.prepare(`
            SELECT id, detail FROM crm_timeline_events
            WHERE customer_id = ? AND category = 'abandoned'
              AND title LIKE '%' || ? || '%'
              AND (detail LIKE '%$0.00%' OR detail LIKE '%$0 %')
          `).all(row.customer_id, ordNum);
          for (const tl of tls) {
            const nextDetail = replaceZeroMoney(tl.detail, est.amount);
            if (nextDetail !== tl.detail) {
              db.prepare(`UPDATE crm_timeline_events SET detail = ? WHERE id = ?`).run(nextDetail, tl.id);
              updatedTimeline += 1;
            }
          }

          const refKey = `oms:${row.oms_order_id}:A`;
          const notifs = db.prepare(`
            SELECT id, title, detail, payload_json FROM crm_notifications
            WHERE customer_id = ? AND (ref_key = ? OR detail LIKE '%' || ? || '%$0.00%')
          `).all(row.customer_id, refKey, ordNum);
          for (const nf of notifs) {
            const nextTitle = replaceZeroMoney(nf.title, est.amount);
            const nextDetail = replaceZeroMoney(nf.detail, est.amount);
            const nextPayload = replaceZeroMoney(nf.payload_json, est.amount);
            if (nextTitle !== nf.title || nextDetail !== nf.detail || nextPayload !== nf.payload_json) {
              db.prepare(`UPDATE crm_notifications SET title = ?, detail = ?, payload_json = ?, updated_at = ? WHERE id = ?`)
                .run(nextTitle, nextDetail, nextPayload, nowIso, nf.id);
              updatedNotifications += 1;
            }
          }
        }
      }
    });
    return { ok: true, scanned: zeroRows.length, updatedOrders, updatedTodos, updatedTimeline, updatedNotifications };
  }

  function resolveAgentCheckoutDomain(user, preferredStoreIds = []) {
    if (!user || isSupRole(user)) return '';
    const boundIds = getUserBoundStoreIds(user);
    if (!Array.isArray(boundIds) || boundIds.length === 0) return '';
    const privateIds = boundIds.filter((sid) => sid && !isPublicStandardStoreId(sid));
    if (privateIds.length === 0) return '';
    const ph = privateIds.map(() => '?').join(', ');
    const rows = db.prepare(`SELECT store_id, store_domain FROM crm_stores WHERE store_id IN (${ph}) AND enabled = 1 ORDER BY store_id ASC`).all(...privateIds);
    if (!rows.length) return '';
    const byId = new Map(rows.map((r) => [String(r.store_id), String(r.store_domain || '').trim().toLowerCase()]));
    for (const sid of preferredStoreIds) {
      const hit = byId.get(String(sid || '').trim());
      if (hit) return hit;
    }
    return String(rows[0].store_domain || '').trim().toLowerCase();
  }

  function rewriteCheckoutUrlForViewer(rawUrl, user, preferredStoreIds = []) {
    const clean = String(rawUrl || '').trim();
    if (!clean) return clean || null;
    const targetDomain = resolveAgentCheckoutDomain(user, preferredStoreIds);
    if (!targetDomain) return clean;
    try {
      const u = new URL(clean);
      const hostLow = u.hostname.toLowerCase();
      if (!GENERIC_V2_CHECKOUT_HOSTS.has(hostLow)) return clean;
      if (!u.pathname.toLowerCase().startsWith('/checkout')) return clean;
      const dotCount = (targetDomain.match(/\./g) || []).length;
      u.hostname = dotCount === 1 ? `www.${targetDomain}` : targetDomain;
      return u.toString();
    } catch {
      return clean;
    }
  }

  function resolveBestCustomerDisplayName(root, members = [], recipientAgentKey = '') {
    const memberList = Array.isArray(members) && members.length ? members : (root ? [root] : []);
    const memberIds = memberList.map((m) => m?.id).filter(Boolean);
    const cleanAgent = canonicalizeAgent(recipientAgentKey);
    if (cleanAgent && memberIds.length > 0) {
      const ph = memberIds.map(() => '?').join(', ');
      const aliasRow = db.prepare(`
        SELECT alias_name FROM crm_customer_agent_profiles
        WHERE customer_id IN (${ph}) AND lower(agent_site) = ? AND trim(alias_name) != ''
        ORDER BY updated_at DESC LIMIT 1
      `).get(...memberIds, cleanAgent);
      const alias = String(aliasRow?.alias_name || '').trim();
      if (alias && !isGenericCustomerPlaceholderName(alias, root?.id)) return alias;
    }
    if (root && !isGenericCustomerPlaceholderName(root.name, root.id)) {
      return String(root.name).trim();
    }
    for (const m of [root, ...memberList]) {
      const full = formatFullNameFromRow(m);
      if (full) return full;
    }
    for (const m of memberList) {
      if (m && !isGenericCustomerPlaceholderName(m.name, m.id)) {
        return String(m.name).trim();
      }
    }
    if (!cleanAgent && memberIds.length > 0) {
      const ph = memberIds.map(() => '?').join(', ');
      const anyAlias = db.prepare(`
        SELECT alias_name FROM crm_customer_agent_profiles
        WHERE customer_id IN (${ph}) AND trim(alias_name) != ''
        ORDER BY updated_at DESC LIMIT 1
      `).get(...memberIds);
      const alias = String(anyAlias?.alias_name || '').trim();
      if (alias && !isGenericCustomerPlaceholderName(alias, root?.id)) return alias;
    }
    return String(root?.primary_phone || root?.primary_email || root?.name || root?.id || '').trim();
  }
  const posterTokenCache = new Map(); // posterToken -> { ownerUsername, customerId, storeId, imageUrl, filename, mimeType, buffer, expiresAtMs, createdAtMs }
  const POSTER_MAX_CACHE = 150;
  const POSTER_MAX_BYTES = 10 * 1024 * 1024;
  const POSTER_ALLOWED_LANGS = new Set(['auto', 'en', 'es', 'zh']);

  function normalizeTier(raw, fallback = 'D') {
    const s = String(raw ?? '').trim().toUpperCase();
    if (!s) return fallback;
    if (!VALID_EXPLICIT_TIERS.has(s)) {
      throw Object.assign(new Error('无效的客户等级'), { status: 400 });
    }
    return s;
  }

  function collectClusterIdentities(memberIds, members = []) {
    const phones = [];
    const seenPhones = new Set();
    const addPhone = (p) => {
      const s = String(p || '').trim();
      if (!s || seenPhones.has(s)) return;
      seenPhones.add(s);
      phones.push(s);
    };
    const emails = [];
    const seenEmails = new Set();
    const addEmail = (em) => {
      const s = String(em || '').trim().toLowerCase();
      if (!s || seenEmails.has(s)) return;
      seenEmails.add(s);
      emails.push(s);
    };
    const waLids = [];
    const seenLids = new Set();
    for (const m of members || []) {
      addPhone(m?.primary_phone);
      addEmail(m?.primary_email);
    }
    if (Array.isArray(memberIds) && memberIds.length > 0) {
      const ph = memberIds.map(() => '?').join(', ');
      const idRows = db.prepare(`
        SELECT kind, normalized_value
        FROM crm_customer_identities
        WHERE customer_id IN (${ph}) AND kind IN ('phone', 'email', 'wa_lid')
        ORDER BY created_at ASC
      `).all(...memberIds);
      for (const r of idRows) {
        if (r.kind === 'phone') addPhone(r.normalized_value);
        else if (r.kind === 'email') addEmail(r.normalized_value);
        else if (r.kind === 'wa_lid') {
          const lid = String(r.normalized_value || '').trim();
          if (lid && !seenLids.has(lid)) {
            seenLids.add(lid);
            waLids.push(lid);
          }
        }
      }
    }
    return { phones, emails, waLids };
  }

  function syncClusterTierAndStatus(customerId, nowIso = new Date().toISOString(), { allowDowngrade = false } = {}) {
    const { rootId, memberIds } = resolveCluster(customerId);
    if (!rootId || memberIds.length === 0) return null;
    const ph = memberIds.map(() => '?').join(', ');
    const members = db.prepare(`SELECT id, tier, customer_status FROM crm_customers WHERE id IN (${ph})`).all(...memberIds);
    const root = members.find((m) => m.id === rootId) || members[0];
    if (!root) return null;

    const orders = db.prepare(`
      SELECT record_kind, order_status, order_relation_type, amount, converted_order_id
      FROM scrm_orders_mirror
      WHERE customer_id IN (${ph})
    `).all(...memberIds);
    const fps = db.prepare(`
      SELECT cart_items_json, viewed_products_json, dwell_seconds, tags_json
      FROM crm_customer_fingerprints
      WHERE customer_id IN (${ph})
    `).all(...memberIds);

    let derivedTier = 'D';
    let derivedStatus = '';
    if (orders.some(isRealPaidOrderRow)) {
      derivedTier = 'S';
      derivedStatus = 'converted';
    } else if (orders.some((o) => o.record_kind === 'abandoned' && !o.converted_order_id)) {
      derivedTier = 'A';
      derivedStatus = 'abandoned';
    } else if (clusterMeetsBTier(fps)) {
      derivedTier = 'B';
      derivedStatus = 'organic';
    } else if (clusterMeetsCTier(fps)) {
      derivedTier = 'C';
      derivedStatus = 'organic';
    }

    let finalTier = derivedTier;
    let finalStatus = derivedStatus;
    if (!allowDowngrade) {
      const curT = getClusterTier(root, members);
      const curSt = getClusterStatus(root, members);
      finalTier = TIER_RANK[curT] >= TIER_RANK[derivedTier] ? curT : derivedTier;
      finalStatus = STATUS_RANK[curSt] >= STATUS_RANK[derivedStatus] ? curSt : derivedStatus;
    } else {
      const hasManual = db.prepare(`
        SELECT 1 FROM crm_tier_events
        WHERE customer_id IN (${ph}) AND source IN ('manual', 'suggestion_approved')
        LIMIT 1
      `).get(...memberIds);
      if (hasManual) {
        const curT = getClusterTier(root, members);
        finalTier = TIER_RANK[curT] >= TIER_RANK[derivedTier] ? curT : derivedTier;
      }
    }

    const needsUpdate = members.some(
      (m) => String(m.tier || '').trim().toUpperCase() !== finalTier || String(m.customer_status || '').trim().toLowerCase() !== finalStatus
    );
    if (needsUpdate) {
      db.prepare(`
        UPDATE crm_customers
        SET tier = ?, customer_status = ?, updated_at = ?
        WHERE id IN (${ph})
      `).run(finalTier, finalStatus, nowIso, ...memberIds);
    }
    return { rootId, memberIds, tier: finalTier, customerStatus: finalStatus, updated: needsUpdate };
  }

  function reconcileAllClusterTiers(nowIso = new Date().toISOString()) {
    const roots = db.prepare(`
      SELECT id FROM crm_customers
      WHERE id NOT IN (SELECT linked_customer_id FROM crm_identity_links WHERE unlinked_at IS NULL)
    `).all();
    let updatedClusters = 0;
    const details = [];
    withTransaction(db, () => {
      for (const r of roots) {
        const res = syncClusterTierAndStatus(r.id, nowIso, { allowDowngrade: false });
        if (res?.updated) {
          updatedClusters += 1;
          details.push({ rootId: res.rootId, tier: res.tier, customerStatus: res.customerStatus, memberCount: res.memberIds.length });
        }
      }
    });
    return { ok: true, scannedClusters: roots.length, updatedClusters, details };
  }

  function getClusterTier(root, members) {
    let best = '';
    const rt = String(root?.tier || '').trim().toUpperCase();
    if (VALID_EXPLICIT_TIERS.has(rt)) best = rt;
    for (const m of members || []) {
      const mt = String(m?.tier || '').trim().toUpperCase();
      if (VALID_EXPLICIT_TIERS.has(mt) && (!best || TIER_RANK[mt] > TIER_RANK[best])) {
        best = mt;
      }
    }
    return best || 'D';
  }

  function getClusterStatus(root, members) {
    let best = '';
    const consider = (raw) => {
      const s = String(raw || '').trim().toLowerCase();
      if (Object.prototype.hasOwnProperty.call(STATUS_RANK, s) && STATUS_RANK[s] > STATUS_RANK[best]) {
        best = s;
      }
    };
    consider(root?.customer_status);
    for (const m of members || []) consider(m?.customer_status);
    return best;
  }

  function recordTierEvent({ customerId, fromTier = '', toTier, source = 'manual', reason = '', actor = 'system', occurredAt = new Date().toISOString() }) {
    const toClean = String(toTier || '').trim().toUpperCase();
    if (!VALID_EXPLICIT_TIERS.has(toClean)) return null;
    const fromClean = String(fromTier || '').trim().toUpperCase();
    const isUpgrade =
      source !== 'initial_backfill' &&
      VALID_EXPLICIT_TIERS.has(fromClean) &&
      TIER_RANK[toClean] > TIER_RANK[fromClean]
        ? 1
        : 0;
    const id = `te_${crypto.randomUUID().replace(/-/g, '')}`;
    db.prepare(`
      INSERT INTO crm_tier_events(id, customer_id, from_tier, to_tier, is_upgrade, source, reason, actor, occurred_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, customerId, fromClean, toClean, isUpgrade, source, String(reason || '').slice(0, 300), String(actor || ''), occurredAt, new Date().toISOString());
    return { id, fromTier: fromClean, toTier: toClean, isUpgrade: Boolean(isUpgrade) };
  }

  function resolveActiveWaFollowupSites(customerId) {
    if (!customerId) return [];
    const { memberIds } = resolveCluster(customerId);
    if (!memberIds.length) return [];
    const ph = memberIds.map(() => '?').join(', ');
    const waRows = db.prepare(`
      SELECT site_id FROM crm_wa_touchpoints
      WHERE customer_id IN (${ph}) AND COALESCE(site_id, '') != ''
      ORDER BY COALESCE(last_message_at, first_message_at) DESC
    `).all(...memberIds);
    const sites = [];
    const seen = new Set();
    for (const r of waRows) {
      const k = canonicalizeAgent(r.site_id);
      if (!k || DEMO_SITE_IDS.has(k) || seen.has(k)) continue;
      seen.add(k);
      sites.push(k);
    }
    return sites;
  }

  /**
   * Direct store-routed notification targets (zero global broadcast!).
   * - For public standard SEO stores (`s0001` / `v2`), route to explicit non-demo store bindings if any,
   *   otherwise directly to active real WA follow-up agent(s) on this customer cluster (excluding demo `digua`);
   *   if uncontacted, return `[]` (supervisor/admin-only).
   * - For private media-buyer stores (`s0006`..`s0010`), route strictly to explicit store bindings or `assigned_site || media_buyer`.
   */
  function resolveStoreNotificationTargets(storeId = '', storeDomain = '', customerId = '') {
    const targets = new Set();
    const st = resolveStore(storeId, storeDomain);
    const sid = st.storeId && st.storeId !== 'unknown' ? st.storeId : String(storeId || '').trim();
    if (sid) {
      const bound = db.prepare(`SELECT username FROM crm_user_store_bindings WHERE store_id = ?`).all(sid);
      if (bound.length > 0) {
        for (const b of bound) {
          const u = canonicalizeAgent(b.username);
          if (u && (!isPublicStandardStoreId(sid) || !DEMO_SITE_IDS.has(u))) targets.add(u);
        }
        if (targets.size > 0 || !isPublicStandardStoreId(sid)) return [...targets];
      }
      if (isPublicStandardStoreId(sid)) {
        for (const waSite of resolveActiveWaFollowupSites(customerId)) targets.add(waSite);
        return [...targets];
      }
      const owner = canonicalizeAgent(st.assignedSite || st.mediaBuyer);
      if (owner) targets.add(owner);
    }
    return [...targets];
  }

  function formatNotificationRow(r) {
    if (!r) return null;
    const payload = safeJsonParse(r.payload_json, {});
    return {
      id: r.id,
      kind: r.kind,
      customerId: r.customer_id,
      customerName: r.customer_name || payload.customerName || '',
      customerPhone: r.primary_phone || payload.customerPhone || null,
      customerEmail: r.primary_email || payload.customerEmail || null,
      storeId: r.store_id || '',
      targetOwner: r.target_owner || '',
      isBroadcast: false,
      status: r.status,
      title: r.title,
      detail: r.detail,
      payload,
      refKey: r.ref_key || '',
      resolvedBy: r.resolved_by || '',
      resolvedAt: r.resolved_at || null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  /**
   * Event-stream reactive state engine + direct store-routed notifications (zero approval friction, zero broadcast!).
   * - Monotonically promotes shared team `tier` (`D < C < B < A < S`) and `customer_status` (`'' < organic < abandoned < converted`).
   * - Emits directed notification to the agent(s) bound to the triggering store (or supervisor-only if unbound).
   * - When `forceNotify` is true (e.g. an already-S veteran places a new paid order or abandoned checkout), notifies the store's agent even without tier change.
   */
  function applyReactiveEventAndNotify({
    customerId,
    proposedTier = '',
    proposedStatus = '',
    reason = '',
    storeId = '',
    storeDomain = '',
    refKey = '',
    orderDedupId = '',
    eventKind = 'activity',
    forceNotify = false,
    occurredAt = new Date().toISOString(),
  }) {
    const nextT = String(proposedTier || '').trim().toUpperCase();
    const hasNextT = VALID_EXPLICIT_TIERS.has(nextT);
    const nextSt = String(proposedStatus || '').trim().toLowerCase();
    const hasNextSt = Boolean(nextSt) && Object.prototype.hasOwnProperty.call(STATUS_RANK, nextSt);
    const { rootId, memberIds } = resolveCluster(customerId);
    if (!rootId || memberIds.length === 0) return null;
    const ph = memberIds.map(() => '?').join(', ');
    const members = db.prepare(`SELECT id, name, first_name, last_name, primary_phone, primary_email, tier, customer_status FROM crm_customers WHERE id IN (${ph})`).all(...memberIds);
    const root = members.find((m) => m.id === rootId) || members[0];
    if (!root) return null;

    const currentTier = getClusterTier(root, members);
    const currentStatus = getClusterStatus(root, members);
    const shouldUpgradeTier = hasNextT && TIER_RANK[nextT] > TIER_RANK[currentTier];
    const shouldUpgradeStatus = hasNextSt && STATUS_RANK[nextSt] > STATUS_RANK[currentStatus];
    if (!shouldUpgradeTier && !shouldUpgradeStatus && !forceNotify) return null;

    const nowIso = new Date().toISOString();
    const targets = resolveStoreNotificationTargets(storeId, storeDomain, rootId);
    const eventActor = targets[0] || 'system';
    const finalTier = shouldUpgradeTier ? nextT : currentTier;
    const finalStatus = shouldUpgradeStatus ? nextSt : currentStatus;

    if (shouldUpgradeTier || shouldUpgradeStatus) {
      db.prepare(`
        UPDATE crm_customers
        SET tier = ?, customer_status = ?, updated_at = ?
        WHERE id IN (${ph})
      `).run(finalTier, finalStatus, nowIso, ...memberIds);

      if (shouldUpgradeTier) {
        recordTierEvent({
          customerId: rootId,
          fromTier: currentTier,
          toTier: finalTier,
          source: 'event_stream',
          reason: `${reason}${storeDomain ? ` (${storeDomain})` : ''}`,
          actor: eventActor,
          occurredAt,
        });
        addTimeline({
          customerId: rootId,
          storeId: storeId || '',
          category: 'tier',
          title: `事件流自动升级：${currentTier} → ${finalTier} 级`,
          detail: `${reason}${storeDomain ? ` (${storeDomain})` : ''}`,
          actor: eventActor,
          meta: { fromTier: currentTier, toTier: finalTier, storeId, storeDomain, refKey },
          occurredAt,
        });
      }
    }

    if (!shouldUpgradeTier && !forceNotify) {
      return {
        action: 'status_updated',
        upgraded: false,
        statusUpgraded: shouldUpgradeStatus,
        fromTier: currentTier,
        toTier: finalTier,
        notifications: [],
        target: null,
        notification: null,
      };
    }

    const cleanRef = String(refKey || '').trim();
    const cleanOrderDedup = String(orderDedupId || '').trim();
    const recipients = targets.length > 0 ? targets : [''];
    const kind = shouldUpgradeTier ? 'tier_auto_upgraded' : 'customer_activity';
    const title = shouldUpgradeTier
      ? `已自动升级：${currentTier} → ${finalTier}`
      : (eventKind === 'paid' ? `老客新成交（${finalTier} 级）` : eventKind === 'abandoned' ? `老客新弃单（${finalTier} 级）` : `客户新动态（${finalTier} 级）`);

    const createdList = [];
    for (const targetOwner of recipients) {
      const custName = resolveBestCustomerDisplayName(root, members, targetOwner);
      const detail = `${custName} · ${reason}${storeDomain ? ` (${storeDomain})` : ''}`;
      const payload = {
        customerName: custName,
        customerPhone: root.primary_phone || null,
        customerEmail: root.primary_email || null,
        currentTier,
        fromTier: currentTier,
        toTier: finalTier,
        proposedTier: finalTier,
        autoUpgraded: shouldUpgradeTier,
        eventKind,
        reason,
        storeId,
        storeDomain,
        occurredAt,
      };
      if (cleanOrderDedup && eventKind === 'paid') {
        const baseOrderRef = `oms:${cleanOrderDedup}:S`;
        const legacyOrderLike = `oms:${cleanOrderDedup}:%:S`;
        const existingOrderNotif = db.prepare(`
          SELECT * FROM crm_notifications
          WHERE customer_id = ? AND target_owner = ? AND (ref_key = ? OR ref_key LIKE ?)
          ORDER BY created_at ASC LIMIT 1
        `).get(rootId, targetOwner, baseOrderRef, legacyOrderLike);
        if (existingOrderNotif) {
          // Order attribution promoted (e.g. v2 -> s0001 -> s0010): refresh store/domain & real name in-place
          // without emitting a duplicate notification or re-firing APNs to the same agent!
          const prevSpec = getStoreSpecificity(existingOrderNotif.store_id);
          const nextSpec = getStoreSpecificity(storeId);
          if (storeId && (nextSpec >= prevSpec || !existingOrderNotif.store_id)) {
            const prevPayload = safeJsonParse(existingOrderNotif.payload_json, {});
            const mergedPayload = {
              ...prevPayload,
              customerName: custName || prevPayload.customerName,
              storeId,
              storeDomain: storeDomain || prevPayload.storeDomain || '',
            };
            const mergedReason = prevPayload.reason || reason;
            const mergedDetail = `${mergedPayload.customerName || custName} · ${mergedReason}${mergedPayload.storeDomain ? ` (${mergedPayload.storeDomain})` : ''}`;
            db.prepare(`
              UPDATE crm_notifications
              SET store_id = ?, detail = ?, payload_json = ?, updated_at = ?
              WHERE id = ?
            `).run(storeId, mergedDetail, JSON.stringify(mergedPayload), nowIso, existingOrderNotif.id);
          }
          continue;
        }
      }
      if (cleanRef) {
        const dup = db.prepare(`
          SELECT id FROM crm_notifications
          WHERE customer_id = ? AND target_owner = ? AND ref_key = ?
          LIMIT 1
        `).get(rootId, targetOwner, cleanRef);
        if (dup) continue;
      }
      const id = `ntf_${crypto.randomUUID().replace(/-/g, '')}`;
      const storedRefKey = (cleanOrderDedup && eventKind === 'paid') ? `oms:${cleanOrderDedup}:S` : cleanRef;
      db.prepare(`
        INSERT INTO crm_notifications(
          id, kind, customer_id, store_id, target_owner, is_broadcast, status,
          title, detail, payload_json, ref_key, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 0, 'pending', ?, ?, ?, ?, ?, ?)
      `).run(id, kind, rootId, storeId, targetOwner, title, detail, JSON.stringify(payload), storedRefKey, nowIso, nowIso);
      const row = db.prepare(`SELECT * FROM crm_notifications WHERE id = ?`).get(id);
      const formatted = formatNotificationRow(row);
      createdList.push({
        target: { targetOwner, targetOwners: targetOwner ? [targetOwner] : [], customerId: rootId },
        notification: formatted,
      });
    }

    return {
      action: shouldUpgradeTier ? 'auto_upgraded' : 'activity',
      upgraded: shouldUpgradeTier,
      statusUpgraded: shouldUpgradeStatus,
      fromTier: currentTier,
      toTier: finalTier,
      notifications: createdList,
      target: createdList[0]?.target || null,
      notification: createdList[0]?.notification || null,
    };
  }

  function buildCoAgents(touchpoints = [], waTouchpoints = []) {
    const map = new Map();
    const ensure = (rawSite) => {
      const siteId = canonicalizeAgent(rawSite);
      if (!siteId) return null;
      if (!map.has(siteId)) {
        map.set(siteId, {
          siteId,
          name: resolveAgentDisplayName(siteId),
          hasWa: false,
          hasStore: false,
          stores: [],
          lastMessageAt: null,
          lastSide: '',
        });
      }
      return map.get(siteId);
    };
    for (const w of waTouchpoints) {
      const e = ensure(w.site_id);
      if (!e) continue;
      e.hasWa = true;
      if (w.last_message_at && (!e.lastMessageAt || parseIsoMs(w.last_message_at) > parseIsoMs(e.lastMessageAt))) {
        e.lastMessageAt = w.last_message_at;
        e.lastSide = w.last_side || '';
      }
    }
    for (const tp of touchpoints) {
      const bound = db.prepare(`SELECT username FROM crm_user_store_bindings WHERE store_id = ?`).all(tp.store_id);
      const owners = bound.length > 0
        ? bound.map((b) => canonicalizeAgent(b.username)).filter(Boolean)
        : [canonicalizeAgent(resolveStore(tp.store_id, tp.store_domain).assignedSite || tp.media_buyer)].filter(Boolean);
      for (const o of owners) {
        const e = ensure(o);
        if (!e) continue;
        e.hasStore = true;
        if (tp.store_id && !e.stores.includes(tp.store_id)) e.stores.push(tp.store_id);
      }
    }
    return [...map.values()].sort((a, b) => parseIsoMs(b.lastMessageAt) - parseIsoMs(a.lastMessageAt) || a.siteId.localeCompare(b.siteId));
  }

  function loadAgentProfiles(memberIds = []) {
    if (!memberIds.length) return [];
    const ph = memberIds.map(() => '?').join(', ');
    const rows = db.prepare(`
      SELECT customer_id, agent_site, alias_name, notes, tags_json, updated_at
      FROM crm_customer_agent_profiles
      WHERE customer_id IN (${ph})
      ORDER BY updated_at DESC
    `).all(...memberIds);
    const bySite = new Map();
    for (const r of rows) {
      const siteId = canonicalizeAgent(r.agent_site);
      if (!siteId) continue;
      const tags = safeJsonParse(r.tags_json, []);
      const prev = bySite.get(siteId);
      if (!prev) {
        bySite.set(siteId, {
          agentSite: siteId,
          agentName: resolveAgentDisplayName(siteId),
          aliasName: String(r.alias_name || ''),
          notes: String(r.notes || ''),
          tags: Array.isArray(tags) ? tags : [],
          updatedAt: r.updated_at || '',
        });
      } else {
        if (!prev.aliasName && r.alias_name) prev.aliasName = String(r.alias_name);
        if (r.notes && !prev.notes.includes(r.notes)) prev.notes = [prev.notes, String(r.notes)].filter(Boolean).join('\n');
        if (Array.isArray(tags)) prev.tags = Array.from(new Set([...prev.tags, ...tags]));
      }
    }
    return [...bySite.values()];
  }

  function runOneTimeTierBackfill() {
    const done = db.prepare(`SELECT value FROM crm_sync_state WHERE key = ?`).get(TIER_BACKFILL_KEY);
    if (done) return { skipped: true, info: safeJsonParse(done.value, {}) };

    const nowIso = new Date().toISOString();
    const counts = { S: 0, A: 0, B: 0, C: 0, D: 0 };
    let updatedRoots = 0;
    let preservedManual = 0;

    withTransaction(db, () => {
      const again = db.prepare(`SELECT value FROM crm_sync_state WHERE key = ?`).get(TIER_BACKFILL_KEY);
      if (again) return;

      const roots = db.prepare(`
        SELECT c.id, c.tier FROM crm_customers c
        WHERE NOT EXISTS (
          SELECT 1 FROM crm_identity_links l
          WHERE l.linked_customer_id = c.id AND l.unlinked_at IS NULL
        )
      `).all();

      const updateTierStmt = db.prepare(`UPDATE crm_customers SET tier = ? WHERE id = ?`);

      for (const r of roots) {
        const { memberIds } = resolveCluster(r.id);
        const ph = memberIds.map(() => '?').join(', ');
        const members = db.prepare(`SELECT id, tier FROM crm_customers WHERE id IN (${ph})`).all(...memberIds);

        const existingRootTier = String(r.tier || '').trim().toUpperCase();
        let resolvedTier = '';
        if (VALID_EXPLICIT_TIERS.has(existingRootTier)) {
          resolvedTier = existingRootTier;
          preservedManual += 1;
        } else {
          // Preserve highest manual tier on any linked member if present
          let memberBest = '';
          for (const m of members) {
            const mt = String(m.tier || '').trim().toUpperCase();
            if (VALID_EXPLICIT_TIERS.has(mt) && (!memberBest || TIER_RANK[mt] > TIER_RANK[memberBest])) {
              memberBest = mt;
            }
          }
          if (memberBest) {
            resolvedTier = memberBest;
            preservedManual += 1;
          } else {
            const hasPaid = db.prepare(`
              SELECT 1 FROM scrm_orders_mirror
              WHERE customer_id IN (${ph}) AND record_kind = 'order'
                AND order_status IN ('paid', 'partially_refunded')
                AND COALESCE(order_relation_type, 'normal') != 'reship'
                AND CAST(amount AS REAL) > 0
              LIMIT 1
            `).get(...memberIds);
            if (hasPaid) {
              resolvedTier = 'S';
            } else {
              const hasAbandoned = db.prepare(`
                SELECT 1 FROM scrm_orders_mirror
                WHERE customer_id IN (${ph}) AND record_kind = 'abandoned'
                  AND (converted_order_id IS NULL OR converted_order_id = '')
                LIMIT 1
              `).get(...memberIds);
              if (hasAbandoned) {
                resolvedTier = 'A';
              } else {
                const fps = db.prepare(`
                  SELECT cart_items_json, viewed_products_json, dwell_seconds
                  FROM crm_customer_fingerprints WHERE customer_id IN (${ph})
                `).all(...memberIds);
                const hasCart = fps.some((fp) => safeJsonParse(fp.cart_items_json, []).length > 0);
                if (hasCart) {
                  resolvedTier = 'B';
                } else {
                  resolvedTier = clusterMeetsCTier(fps) ? 'C' : 'D';
                }
              }
            }
          }
          updateTierStmt.run(resolvedTier, r.id);
          updatedRoots += 1;
        }
        counts[resolvedTier] = (counts[resolvedTier] || 0) + 1;

        // Ensure zero empty tier rows remain on linked children without disturbing valid child tiers
        for (const m of members) {
          if (m.id === r.id) continue;
          const mt = String(m.tier || '').trim().toUpperCase();
          if (!VALID_EXPLICIT_TIERS.has(mt)) {
            updateTierStmt.run(resolvedTier, m.id);
          }
        }
      }

      // Catch any stray empty rows
      db.prepare(`UPDATE crm_customers SET tier = 'D' WHERE tier IS NULL OR trim(tier) = ''`).run();

      const summary = { ranAt: nowIso, updatedRoots, preservedManual, counts };
      db.prepare(`
        INSERT INTO crm_sync_state(key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(TIER_BACKFILL_KEY, JSON.stringify(summary), nowIso);
    });

    return { skipped: false, updatedRoots, preservedManual, counts };
  }

  // One-time idempotent fix: downgrade clusters that were auto-backfilled to 'S' solely due to a $0.00 test/reship order.
  // Never touches manually rated 'S' customers (e.g. WA chat-sale VIPs with 0 orders or explicit customer_status).
  function runZeroPaidTierCleanup() {
    const done = db.prepare(`SELECT value FROM crm_sync_state WHERE key = ?`).get(ZERO_PAID_FIX_KEY);
    if (done) return { skipped: true, info: safeJsonParse(done.value, {}) };
    const nowIso = new Date().toISOString();
    const fixed = [];

    withTransaction(db, () => {
      const again = db.prepare(`SELECT value FROM crm_sync_state WHERE key = ?`).get(ZERO_PAID_FIX_KEY);
      if (again) return;

      const sRoots = db.prepare(`
        SELECT c.id FROM crm_customers c
        WHERE c.tier = 'S' AND NOT EXISTS (
          SELECT 1 FROM crm_identity_links l
          WHERE l.linked_customer_id = c.id AND l.unlinked_at IS NULL
        )
      `).all();

      for (const r of sRoots) {
        const { memberIds } = resolveCluster(r.id);
        const ph = memberIds.map(() => '?').join(', ');
        const hasManualStatus = db.prepare(`SELECT 1 FROM crm_customers WHERE id IN (${ph}) AND trim(COALESCE(customer_status, '')) != '' LIMIT 1`).get(...memberIds);
        if (hasManualStatus) continue;
        const hasManualEvent = db.prepare(`SELECT 1 FROM crm_tier_events WHERE customer_id IN (${ph}) AND source IN ('manual', 'suggestion_approved') LIMIT 1`).get(...memberIds);
        if (hasManualEvent) continue;

        const hasZeroPaid = db.prepare(`
          SELECT 1 FROM scrm_orders_mirror
          WHERE customer_id IN (${ph}) AND record_kind = 'order'
            AND order_status IN ('paid', 'partially_refunded')
            AND (CAST(amount AS REAL) <= 0 OR COALESCE(order_relation_type, 'normal') = 'reship')
          LIMIT 1
        `).get(...memberIds);
        if (!hasZeroPaid) continue;

        const hasRealPaid = db.prepare(`
          SELECT 1 FROM scrm_orders_mirror
          WHERE customer_id IN (${ph}) AND record_kind = 'order'
            AND order_status IN ('paid', 'partially_refunded')
            AND COALESCE(order_relation_type, 'normal') != 'reship'
            AND CAST(amount AS REAL) > 0
          LIMIT 1
        `).get(...memberIds);
        if (hasRealPaid) continue;

        const hasAband = db.prepare(`
          SELECT 1 FROM scrm_orders_mirror
          WHERE customer_id IN (${ph}) AND record_kind = 'abandoned'
            AND (converted_order_id IS NULL OR converted_order_id = '')
          LIMIT 1
        `).get(...memberIds);
        let nextTier = 'D';
        if (hasAband) nextTier = 'A';
        else {
          const fps = db.prepare(`SELECT cart_items_json, viewed_products_json, dwell_seconds FROM crm_customer_fingerprints WHERE customer_id IN (${ph})`).all(...memberIds);
          if (fps.some((fp) => safeJsonParse(fp.cart_items_json, []).length > 0)) nextTier = 'B';
          else if (clusterMeetsCTier(fps)) nextTier = 'C';
        }
        db.prepare(`UPDATE crm_customers SET tier = ? WHERE id IN (${ph}) AND tier = 'S'`).run(nextTier, ...memberIds);
        fixed.push({ id: r.id, toTier: nextTier });
      }

      db.prepare(`
        INSERT INTO crm_sync_state(key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(ZERO_PAID_FIX_KEY, JSON.stringify({ ranAt: nowIso, fixedCount: fixed.length, byTier: fixed.reduce((m, x) => ((m[x.toTier] = (m[x.toTier] || 0) + 1), m), {}) }), nowIso);
    });
    return { skipped: false, fixedCount: fixed.length, fixed };
  }

  function runMergeLaomaoToGuanghui() {
    const done = db.prepare(`SELECT value FROM crm_sync_state WHERE key = ?`).get(MERGE_LAOMAO_KEY);
    if (done) return { skipped: true, info: safeJsonParse(done.value, {}) };

    const nowIso = new Date().toISOString();
    const counts = {};
    let ran = false;
    withTransaction(db, () => {
      const again = db.prepare(`SELECT value FROM crm_sync_state WHERE key = ?`).get(MERGE_LAOMAO_KEY);
      if (again) return;
      ran = true;

      // Retired buyer alias 'laomao' / '老毛' (s0009 korgavex.com) -> 'guanghui' (光辉).
      // NOTE: 'yang' (阳 / s0007 rovkazar.com) is an active separate employee and is NEVER touched.
      counts.stores = db.prepare(`
        UPDATE crm_stores
        SET media_buyer = 'guanghui', media_buyer_label = '光辉', assigned_site = 'guanghui', updated_at = ?
        WHERE store_id = 's0009'
          OR lower(media_buyer) IN ('laomao', '老毛')
          OR lower(assigned_site) IN ('laomao', '老毛')
      `).run(nowIso).changes;

      counts.customersBuyer = db.prepare(`
        UPDATE crm_customers SET media_buyer = 'guanghui'
        WHERE lower(media_buyer) IN ('laomao', '老毛')
      `).run().changes;

      counts.customersOwner = db.prepare(`
        UPDATE crm_customers SET assigned_owner = 'guanghui', assigned_owner_name = '光辉'
        WHERE lower(assigned_owner) IN ('laomao', '老毛')
      `).run().changes;

      counts.customersLegacySite = db.prepare(`
        UPDATE crm_customers SET legacy_site = 'guanghui'
        WHERE lower(legacy_site) IN ('laomao', '老毛')
      `).run().changes;

      counts.storeTouchpoints = db.prepare(`
        UPDATE crm_store_touchpoints SET media_buyer = 'guanghui'
        WHERE store_id = 's0009' OR lower(media_buyer) IN ('laomao', '老毛')
      `).run().changes;

      counts.orders = db.prepare(`
        UPDATE scrm_orders_mirror SET media_buyer = 'guanghui'
        WHERE store_id = 's0009' OR lower(media_buyer) IN ('laomao', '老毛')
      `).run().changes;

      counts.fingerprints = db.prepare(`
        UPDATE crm_customer_fingerprints SET media_buyer = 'guanghui'
        WHERE store_id = 's0009' OR lower(media_buyer) IN ('laomao', '老毛')
      `).run().changes;

      counts.todos = db.prepare(`
        UPDATE crm_todos SET assigned_site = 'guanghui'
        WHERE store_id = 's0009' OR lower(assigned_site) IN ('laomao', '老毛')
      `).run().changes;

      counts.notifications = db.prepare(`
        UPDATE crm_notifications SET target_owner = 'guanghui'
        WHERE lower(target_owner) IN ('laomao', '老毛')
      `).run().changes;

      counts.legacyManualOrders = db.prepare(`
        UPDATE legacy_manual_orders SET source_site = 'guanghui'
        WHERE lower(source_site) IN ('laomao', '老毛')
      `).run().changes;

      counts.userStoreBindingsDeleted = db.prepare(`
        DELETE FROM crm_user_store_bindings
        WHERE lower(username) IN ('laomao', '老毛')
      `).run().changes;

      db.prepare(`
        INSERT OR IGNORE INTO crm_customer_collaborators(customer_id, username, granted_by, created_at)
        SELECT customer_id, 'guanghui', granted_by, created_at
        FROM crm_customer_collaborators
        WHERE lower(username) IN ('laomao', '老毛')
      `).run();
      counts.collaborators = db.prepare(`
        DELETE FROM crm_customer_collaborators
        WHERE lower(username) IN ('laomao', '老毛')
      `).run().changes;

      db.prepare(`
        INSERT OR IGNORE INTO crm_wa_touchpoints(customer_id, site_id, wa_chat_id, legacy_customer_id, last_message_at, last_preview, last_side)
        SELECT customer_id, 'guanghui', wa_chat_id, legacy_customer_id, last_message_at, last_preview, last_side
        FROM crm_wa_touchpoints
        WHERE lower(site_id) IN ('laomao', '老毛')
      `).run();
      counts.waTouchpoints = db.prepare(`
        DELETE FROM crm_wa_touchpoints
        WHERE lower(site_id) IN ('laomao', '老毛')
      `).run().changes;

      db.prepare(`
        INSERT INTO crm_sync_state(key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(MERGE_LAOMAO_KEY, JSON.stringify({ ranAt: nowIso, counts }), nowIso);
    });
    if (!ran) return { skipped: true, info: {} };
    return { skipped: false, counts };
  }

  function runTeamAssetMigration() {
    const done = db.prepare(`SELECT value FROM crm_sync_state WHERE key = ?`).get(TEAM_ASSET_KEY);
    if (done) return { skipped: true, info: safeJsonParse(done.value, {}) };

    const nowIso = new Date().toISOString();
    const excludedSet = getExcludedPhones(true);
    const summary = {
      clearedOwners: 0,
      seededNotes: 0,
      clearedBroadcasts: 0,
      purgedExcludedCustomers: 0,
      purgedExcludedOrders: 0,
    };
    let ran = false;

    withTransaction(db, () => {
      const again = db.prepare(`SELECT value FROM crm_sync_state WHERE key = ?`).get(TEAM_ASSET_KEY);
      if (again) return;
      ran = true;

      summary.clearedOwners = db.prepare(`
        UPDATE crm_customers
        SET assigned_owner = '', assigned_owner_name = '', assigned_by = '', assigned_at = NULL
        WHERE assigned_owner != '' OR assigned_owner_name != '' OR assigned_by != '' OR assigned_at IS NOT NULL
      `).run().changes;

      summary.clearedBroadcasts = db.prepare(`
        UPDATE crm_notifications SET is_broadcast = 0 WHERE is_broadcast != 0
      `).run().changes;

      // Seed existing single-origin non-empty notes into per-agent profile table without wiping legacy notes column
      const noted = db.prepare(`
        SELECT id, legacy_site, media_buyer, notes, updated_at
        FROM crm_customers
        WHERE TRIM(COALESCE(notes, '')) != ''
      `).all();
      const seedStmt = db.prepare(`
        INSERT OR IGNORE INTO crm_customer_agent_profiles(customer_id, agent_site, alias_name, notes, tags_json, updated_at)
        VALUES (?, ?, '', ?, '[]', ?)
      `);
      for (const r of noted) {
        const siteId = canonicalizeAgent(r.legacy_site || r.media_buyer);
        if (!siteId) continue;
        const { rootId } = resolveCluster(r.id);
        if (!rootId) continue;
        const info = seedStmt.run(rootId, siteId, String(r.notes).trim(), r.updated_at || nowIso);
        if (info.changes > 0) summary.seededNotes += 1;
      }

      // Safely purge whitelisted internal staff & official Meta/platform accounts (ONLY when 0 real paid orders!)
      if (excludedSet.size > 0) {
        const roots = db.prepare(`
          SELECT c.id, c.primary_phone FROM crm_customers c
          WHERE NOT EXISTS (
            SELECT 1 FROM crm_identity_links l
            WHERE l.linked_customer_id = c.id AND l.unlinked_at IS NULL
          )
        `).all();
        for (const r of roots) {
          const { memberIds } = resolveCluster(r.id);
          if (!memberIds.length) continue;
          const ph = memberIds.map(() => '?').join(', ');
          const mPhones = db.prepare(`SELECT primary_phone FROM crm_customers WHERE id IN (${ph})`).all(...memberIds).map((x) => x.primary_phone);
          const idPhones = db.prepare(`SELECT normalized_value FROM crm_customer_identities WHERE customer_id IN (${ph}) AND kind = 'phone'`).all(...memberIds).map((x) => x.normalized_value);
          const matchedExcluded = [...mPhones, ...idPhones].some((p) => isExcludedPhone(p, excludedSet));
          if (!matchedExcluded) continue;
          const ordRows = db.prepare(`SELECT record_kind, order_status, order_relation_type, amount FROM scrm_orders_mirror WHERE customer_id IN (${ph})`).all(...memberIds);
          if (ordRows.some(isRealPaidOrderRow)) continue; // Safety guard: NEVER purge a cluster with real paid orders
          summary.purgedExcludedOrders += ordRows.length;
          db.prepare(`DELETE FROM crm_notifications WHERE customer_id IN (${ph})`).run(...memberIds);
          db.prepare(`DELETE FROM crm_tier_events WHERE customer_id IN (${ph})`).run(...memberIds);
          db.prepare(`DELETE FROM crm_customer_agent_profiles WHERE customer_id IN (${ph})`).run(...memberIds);
          db.prepare(`DELETE FROM crm_customer_collaborators WHERE customer_id IN (${ph})`).run(...memberIds);
          db.prepare(`DELETE FROM crm_revisit_throttle WHERE customer_id IN (${ph})`).run(...memberIds);
          db.prepare(`DELETE FROM crm_identity_links WHERE primary_customer_id IN (${ph}) OR linked_customer_id IN (${ph})`).run(...memberIds, ...memberIds);
          db.prepare(`DELETE FROM crm_todos WHERE customer_id IN (${ph})`).run(...memberIds);
          db.prepare(`DELETE FROM crm_timeline_events WHERE customer_id IN (${ph})`).run(...memberIds);
          db.prepare(`DELETE FROM crm_customer_fingerprints WHERE customer_id IN (${ph})`).run(...memberIds);
          db.prepare(`DELETE FROM crm_store_touchpoints WHERE customer_id IN (${ph})`).run(...memberIds);
          db.prepare(`DELETE FROM crm_wa_touchpoints WHERE customer_id IN (${ph})`).run(...memberIds);
          db.prepare(`DELETE FROM crm_customer_identities WHERE customer_id IN (${ph})`).run(...memberIds);
          db.prepare(`DELETE FROM legacy_manual_orders WHERE customer_id IN (${ph})`).run(...memberIds);
          db.prepare(`DELETE FROM scrm_orders_mirror WHERE customer_id IN (${ph})`).run(...memberIds);
          summary.purgedExcludedCustomers += db.prepare(`DELETE FROM crm_customers WHERE id IN (${ph})`).run(...memberIds).changes;
        }
      }

      db.prepare(`
        INSERT INTO crm_sync_state(key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(TEAM_ASSET_KEY, JSON.stringify({ ranAt: nowIso, summary }), nowIso);
    });
    if (!ran) return { skipped: true, info: {} };
    return { skipped: false, summary };
  }

  /**
   * Idempotent one-time reconciliation: mark historical abandoned checkout rows in scrm_orders_mirror
   * with converted_order_id when the same customer cluster already completed a real paid order on the
   * same store within [-5m, +14d] (or matching checkout_id), and close any lingering abandoned todos.
   */
  function runAbandonedRecoveryBackfill() {
    const done = db.prepare(`SELECT value FROM crm_sync_state WHERE key = ?`).get(ABANDONED_RECOVERY_KEY);
    if (done) return { skipped: true };
    const nowIso = new Date().toISOString();
    const summary = withTransaction(db, () => {
      const again = db.prepare(`SELECT value FROM crm_sync_state WHERE key = ?`).get(ABANDONED_RECOVERY_KEY);
      if (again) return null;
      const openAb = db.prepare(`
        SELECT oms_order_id, customer_id, store_id, checkout_id, placed_at, synced_at
        FROM scrm_orders_mirror
        WHERE record_kind = 'abandoned' AND (converted_order_id IS NULL OR converted_order_id = '')
        ORDER BY placed_at ASC
      `).all();
      let recoveredOrders = 0;
      let resolvedTodos = 0;
      for (const ab of openAb) {
        const { memberIds } = resolveCluster(ab.customer_id);
        if (!memberIds.length) continue;
        const ph = memberIds.map(() => '?').join(', ');
        const abMs = parseIsoMs(ab.placed_at || ab.synced_at);
        const paidRows = db.prepare(`
          SELECT oms_order_id, order_number, checkout_id, order_status, order_relation_type, amount, paid_at, placed_at, synced_at
          FROM scrm_orders_mirror
          WHERE customer_id IN (${ph}) AND store_id = ? AND record_kind = 'order'
            AND order_status IN ('paid', 'partially_refunded')
            AND COALESCE(order_relation_type, 'normal') <> 'reship'
            AND CAST(amount AS REAL) > 0
          ORDER BY COALESCE(paid_at, placed_at, synced_at) ASC
        `).all(...memberIds, ab.store_id);
        const hit = paidRows.find((p) => {
          if (ab.checkout_id && p.checkout_id && p.checkout_id === ab.checkout_id) return true;
          const pMs = parseIsoMs(p.paid_at || p.placed_at || p.synced_at);
          if (!abMs || !pMs) return false;
          return pMs >= abMs - ABANDONED_CLOCK_SKEW_MS && (pMs - abMs) <= FOURTEEN_DAYS_MS;
        });
        if (!hit) continue;
        db.prepare(`
          UPDATE scrm_orders_mirror
          SET converted_order_id = ?, synced_at = ?
          WHERE oms_order_id = ? AND (converted_order_id IS NULL OR converted_order_id = '')
        `).run(hit.oms_order_id, nowIso, ab.oms_order_id);
        recoveredOrders += 1;
        const tInfo = db.prepare(`
          UPDATE crm_todos
          SET status = 'auto_resolved_by_payment', resolved_at = ?, resolved_reason = ?, updated_at = ?
          WHERE ref_order_id = ? AND kind = 'abandoned_checkout' AND status IN ('pending_cooldown', 'active')
        `).run(nowIso, `Paid order ${hit.order_number || hit.oms_order_id}`, nowIso, ab.oms_order_id);
        resolvedTodos += Number(tInfo.changes || 0);
      }
      const res = { recoveredOrders, resolvedTodos };
      db.prepare(`
        INSERT INTO crm_sync_state(key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(ABANDONED_RECOVERY_KEY, JSON.stringify({ ranAt: nowIso, ...res }), nowIso);
      return res;
    });
    if (!summary) return { skipped: true };
    return { skipped: false, summary };
  }

  function resolveStore(rawStoreId, rawStoreDomain) {
    const dom = normalizeDomain(rawStoreDomain);
    const sid = String(rawStoreId || '').trim();
    let row = null;
    if (sid) row = db.prepare(`SELECT * FROM crm_stores WHERE store_id = ?`).get(sid);
    if (!row && dom) row = db.prepare(`SELECT * FROM crm_stores WHERE store_domain = ?`).get(dom);
    if (row) {
      const normBuyer = normalizeMediaBuyer(row.media_buyer);
      const normSite = normalizeMediaBuyer(row.assigned_site || row.media_buyer);
      const rawBuyerLow = String(row.media_buyer || '').trim().toLowerCase();
      const buyerLabel =
        normBuyer === 'guanghui' && (row.media_buyer_label === '老毛' || rawBuyerLow === 'laomao' || rawBuyerLow === '老毛')
          ? '光辉'
          : (row.media_buyer_label || normBuyer);
      return {
        storeId: row.store_id,
        storeDomain: row.store_domain,
        mediaBuyer: normBuyer,
        mediaBuyerLabel: buyerLabel,
        assignedSite: normSite,
        apiBaseUrl: row.api_base_url,
        webhookSecret: row.webhook_secret || storefrontSecret,
      };
    }
    return {
      storeId: sid || dom || 'unknown',
      storeDomain: dom,
      mediaBuyer: '',
      mediaBuyerLabel: '',
      assignedSite: '',
      apiBaseUrl: '',
      webhookSecret: storefrontSecret,
    };
  }

  function addTimeline({ customerId, storeId = '', category, title, detail = '', actor = 'system', meta = {}, occurredAt = new Date().toISOString() }) {
    const id = `tl_${crypto.randomUUID().replace(/-/g, '')}`;
    db.prepare(`
      INSERT INTO crm_timeline_events(id, customer_id, store_id, category, title, detail, actor, meta_json, occurred_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, customerId, storeId, category, title, detail, actor, JSON.stringify(meta), occurredAt, new Date().toISOString());
    return id;
  }

  function resolveCluster(customerId) {
    if (!customerId) return { rootId: null, memberIds: [], links: [] };
    // Walk up active links to root (with cycle guard)
    let rootId = customerId;
    const seenUp = new Set([rootId]);
    while (true) {
      const parentLink = db.prepare(`
        SELECT primary_customer_id FROM crm_identity_links
        WHERE linked_customer_id = ? AND unlinked_at IS NULL
      `).get(rootId);
      if (!parentLink || seenUp.has(parentLink.primary_customer_id)) break;
      rootId = parentLink.primary_customer_id;
      seenUp.add(rootId);
    }

    // BFS downward from rootId across active links
    const memberIds = [rootId];
    const visited = new Set([rootId]);
    const links = [];
    const queue = [rootId];
    while (queue.length > 0) {
      const cur = queue.shift();
      const childLinks = db.prepare(`
        SELECT * FROM crm_identity_links
        WHERE primary_customer_id = ? AND unlinked_at IS NULL
        ORDER BY created_at ASC
      `).all(cur);
      for (const l of childLinks) {
        links.push(l);
        if (!visited.has(l.linked_customer_id)) {
          visited.add(l.linked_customer_id);
          memberIds.push(l.linked_customer_id);
          queue.push(l.linked_customer_id);
        }
      }
    }
    return { rootId, memberIds, links };
  }

  function getUserAllowedSites(user) {
    if (!user) return [];
    const list = [];
    const push = (s) => {
      const clean = String(s || '').trim().toLowerCase();
      if (clean && !list.includes(clean)) list.push(clean);
    };
    if (user.site) push(user.site);
    if (Array.isArray(user.sites)) for (const s of user.sites) push(s);
    if (Array.isArray(user.extraSites)) for (const s of user.extraSites) push(s);
    if (Array.isArray(user.grantedSites)) for (const s of user.grantedSites) push(s);
    return list;
  }

  function getUserBoundStoreIds(user) {
    if (!user) return [];
    if (user.role === 'tech') return [];
    if (user.role === 'admin' || user.role === 'supervisor') return null; // full access
    const uname = String(user.username || '').trim().toLowerCase();
    const explicitPrimary = db.prepare(`SELECT store_id FROM crm_user_store_bindings WHERE lower(username) = ?`).all(uname).map((r) => r.store_id);
    const allowedSites = getUserAllowedSites(user);
    const primaryLow = String(user.site || '').trim().toLowerCase();
    const hasMultiOrInherited = allowedSites.some((s) => s !== primaryLow);
    if (explicitPrimary.length > 0 && !hasMultiOrInherited) return explicitPrimary;
    const keys = Array.from(new Set([...allowedSites, uname].filter(Boolean)));
    let explicitAll = explicitPrimary;
    let derived = [];
    if (keys.length > 0) {
      const kph = keys.map(() => '?').join(', ');
      explicitAll = db.prepare(`
        SELECT store_id FROM crm_user_store_bindings
        WHERE lower(username) IN (${kph})
      `).all(...keys).map((r) => r.store_id);
      derived = db.prepare(`
        SELECT store_id FROM crm_stores
        WHERE lower(assigned_site) IN (${kph}) OR lower(media_buyer) IN (${kph})
      `).all(...keys, ...keys).map((r) => r.store_id);
    }
    return Array.from(new Set([...explicitAll, ...derived]));
  }

  function setUserBoundStoreIds(username, storeIds) {
    const uname = String(username || '').trim().toLowerCase();
    const clean = Array.from(new Set((Array.isArray(storeIds) ? storeIds : []).map((s) => String(s).trim()).filter(Boolean)));
    const nowIso = new Date().toISOString();
    withTransaction(db, () => {
      db.prepare(`DELETE FROM crm_user_store_bindings WHERE username = ?`).run(uname);
      const ins = db.prepare(`INSERT INTO crm_user_store_bindings(username, store_id, created_at) VALUES (?, ?, ?)`);
      for (const sid of clean) ins.run(uname, sid, nowIso);
    });
    return clean;
  }

  function canUserAccessCustomer(user, customerId) {
    if (!user || user.role === 'tech') return false;
    if (user.role === 'admin' || user.role === 'supervisor') return true;
    const { memberIds } = resolveCluster(customerId);
    if (memberIds.length === 0) return false;
    const ph = memberIds.map(() => '?').join(', ');

    const boundStores = getUserBoundStoreIds(user);
    if (boundStores && boundStores.length > 0) {
      const sph = boundStores.map(() => '?').join(', ');
      const hitStore = db.prepare(`
        SELECT 1 FROM crm_store_touchpoints
        WHERE customer_id IN (${ph}) AND store_id IN (${sph})
        LIMIT 1
      `).get(...memberIds, ...boundStores);
      if (hitStore) return true;
    }

    const allowedSites = getUserAllowedSites(user);
    if (allowedSites.length > 0) {
      const sph = allowedSites.map(() => '?').join(', ');
      const hitWa = db.prepare(`
        SELECT 1 FROM crm_wa_touchpoints
        WHERE customer_id IN (${ph}) AND lower(site_id) IN (${sph})
        LIMIT 1
      `).get(...memberIds, ...allowedSites);
      if (hitWa) return true;
    }

    const hitCollab = db.prepare(`
      SELECT 1 FROM crm_customer_collaborators
      WHERE customer_id IN (${ph}) AND username = ?
      LIMIT 1
    `).get(...memberIds, user.username);
    return Boolean(hitCollab);
  }

  /**
   * PRD SCRM-001: Dual-key (phone U email) atomic customer resolution + automatic soft-link stitching.
   */
  function resolveOrUpsertCustomer({
    phone,
    email,
    storeId,
    storeDomain,
    storeCustomerId,
    name,
    firstName,
    lastName,
    birthday,
    language,
    address,
    mediaBuyer,
    waStatus,
    tags,
    siteIdForWa,
    waChatId,
    preferIncomingEmail = false,
    nowIso = new Date().toISOString(),
  }) {
    const normPhone = normalizePhone(phone);
    const rawNormEmail = normalizeEmail(email);
    const trailingPlusEmail = isTrailingPlusEmail(rawNormEmail);
    const normEmail = trailingPlusEmail ? canonicalizeEmail(rawNormEmail) : rawNormEmail;
    const store = resolveStore(storeId, storeDomain);
    const normMediaBuyer = normalizeMediaBuyer(mediaBuyer) || store.mediaBuyer || '';
    const cleanStoreCid = storeCustomerId ? String(storeCustomerId).trim() : null;
    const storeCidKey = cleanStoreCid && store.storeDomain ? `${store.storeDomain}:${cleanStoreCid}` : null;

    const findById = (kind, val) => {
      if (!val) return null;
      const row = db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = ? AND normalized_value = ?`).get(kind, val);
      return row ? row.customer_id : null;
    };

    const byPhone = findById('phone', normPhone);
    const byEmail = findBestEmailCustomerId(db, normEmail);
    const byStoreCid = findById('store_cid', storeCidKey);

    let targetId = byPhone || byEmail || byStoreCid || null;
    let autoStitched = false;

    // Historical split auto-stitching: phone matched C1 and email matched C2 in different clusters!
    if (byPhone && byEmail) {
      const rootPhone = resolveCluster(byPhone).rootId;
      const rootEmail = resolveCluster(byEmail).rootId;
      if (rootPhone && rootEmail && rootPhone !== rootEmail) {
        const rowA = db.prepare(`SELECT id, created_at FROM crm_customers WHERE id = ?`).get(rootPhone);
        const rowB = db.prepare(`SELECT id, created_at FROM crm_customers WHERE id = ?`).get(rootEmail);
        const primaryRoot = parseIsoMs(rowA.created_at) <= parseIsoMs(rowB.created_at) ? rootPhone : rootEmail;
        const secondaryRoot = primaryRoot === rootPhone ? rootEmail : rootPhone;
        const linkId = `lnk_${crypto.randomUUID().replace(/-/g, '')}`;
        db.prepare(`
          INSERT OR IGNORE INTO crm_identity_links(
            id, primary_customer_id, linked_customer_id, linked_by_user_id, linked_by_name, link_reason, created_at
          ) VALUES (?, ?, ?, 'system', '双键自动合流', 'auto_dual_key_stitch', ?)
        `).run(linkId, primaryRoot, secondaryRoot, nowIso);
        syncClusterTierAndStatus(primaryRoot, nowIso, { allowDowngrade: false });
        addTimeline({
          customerId: primaryRoot,
          storeId: store.storeId,
          category: 'merge',
          title: '双键自动合流归并',
          detail: `手机号 ${normPhone} 与邮箱 ${normEmail} 命中两份历史档案，已自动软关联合流`,
          actor: 'system',
          meta: { linkId, primaryRoot, secondaryRoot },
          occurredAt: nowIso,
        });
        targetId = primaryRoot;
        autoStitched = true;
      } else {
        targetId = rootPhone || byPhone;
      }
    } else if (byPhone || byEmail || byStoreCid) {
      // Keep writes pinned to the matched leaf customer_id (never rewrite onto a manually soft-linked parent),
      // so soft-linked archives stay 100% lossless on unlink even if new orders arrive while linked!
      targetId = byPhone || byEmail || byStoreCid;
    }

    const displayName =
      String(name || '').trim() ||
      [firstName, lastName].filter(Boolean).join(' ').trim() ||
      '';
    const incomingTags = Array.isArray(tags) ? tags.map((t) => String(t).trim()).filter(Boolean) : [];

    if (!targetId) {
      targetId = `cust_${crypto.randomUUID().replace(/-/g, '')}`;
      db.prepare(`
        INSERT INTO crm_customers(
          id, name, first_name, last_name, primary_phone, primary_email,
          birthday, language, address_json, media_buyer, wa_status,
          tags_json, notes, tier, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 'D', ?, ?)
      `).run(
        targetId,
        displayName || normPhone || normEmail || cleanStoreCid || targetId,
        firstName ? String(firstName).trim() : null,
        lastName ? String(lastName).trim() : null,
        normPhone,
        normEmail,
        birthday || null,
        language ? String(language).trim() : null,
        address ? JSON.stringify(address) : null,
        normMediaBuyer,
        waStatus || (normPhone ? 'unknown' : 'unregistered'),
        JSON.stringify(Array.from(new Set(incomingTags))),
        nowIso,
        nowIso
      );
    } else {
      const existing = db.prepare(`SELECT * FROM crm_customers WHERE id = ?`).get(targetId);
      const mergedTags = Array.from(new Set([...safeJsonParse(existing.tags_json, []), ...incomingTags]));
      let nextPrimaryEmail = existing.primary_email || null;
      if (!nextPrimaryEmail && normEmail) {
        nextPrimaryEmail = normEmail;
      } else if (nextPrimaryEmail && normEmail && !trailingPlusEmail && nextPrimaryEmail !== normEmail) {
        const existingNorm = normalizeEmail(nextPrimaryEmail);
        if (existingNorm && emailsCanonicallyMatch(existingNorm, normEmail)) {
          const existingLocal = existingNorm.split('@')[0];
          const incomingLocal = normEmail.split('@')[0];
          const extendsPlusTag =
            incomingLocal.includes('+') &&
            incomingLocal.length > existingLocal.length &&
            (existingLocal.includes('+') ? incomingLocal.startsWith(existingLocal) : incomingLocal.startsWith(`${existingLocal}+`));
          if (isTrailingPlusEmail(existingNorm) || preferIncomingEmail || extendsPlusTag) {
            nextPrimaryEmail = normEmail;
          }
        }
      }
      const existingNameIsEmailPlaceholder = Boolean(
        existing.name && (
          existing.name === existing.primary_email ||
          (existing.primary_email && emailsCanonicallyMatch(existing.name, existing.primary_email)) ||
          (normEmail && emailsCanonicallyMatch(existing.name, normEmail))
        )
      );
      const nextName =
        displayName && (!existing.name || existing.name === existing.primary_phone || existingNameIsEmailPlaceholder || isAnonymousPlaceholderName(existing.name, existing.id))
          ? displayName
          : (existingNameIsEmailPlaceholder && nextPrimaryEmail ? nextPrimaryEmail : (existing.name || displayName));
      db.prepare(`
        UPDATE crm_customers SET
          name = ?,
          first_name = COALESCE(?, first_name),
          last_name = COALESCE(?, last_name),
          primary_phone = COALESCE(primary_phone, ?),
          primary_email = ?,
          birthday = COALESCE(?, birthday),
          language = COALESCE(?, language),
          address_json = COALESCE(?, address_json),
          media_buyer = CASE WHEN media_buyer = '' THEN ? ELSE media_buyer END,
          wa_status = CASE WHEN ? IN ('registered', 'unregistered') THEN ? ELSE wa_status END,
          tags_json = ?,
          updated_at = ?
        WHERE id = ?
      `).run(
        nextName,
        firstName ? String(firstName).trim() : null,
        lastName ? String(lastName).trim() : null,
        normPhone,
        nextPrimaryEmail,
        birthday || null,
        language ? String(language).trim() : null,
        address ? JSON.stringify(address) : null,
        normMediaBuyer,
        waStatus || '',
        waStatus || existing.wa_status,
        JSON.stringify(mergedTags),
        nowIso,
        targetId
      );
    }

    const addIdentity = db.prepare(`
      INSERT OR IGNORE INTO crm_customer_identities(kind, normalized_value, customer_id, created_at)
      VALUES (?, ?, ?, ?)
    `);
    if (normPhone) addIdentity.run('phone', normPhone, targetId, nowIso);
    if (normEmail) addIdentity.run('email', normEmail, targetId, nowIso);
    if (storeCidKey) addIdentity.run('store_cid', storeCidKey, targetId, nowIso);

    if (store.storeDomain) {
      db.prepare(`
        INSERT INTO crm_store_touchpoints(customer_id, store_id, store_domain, media_buyer, store_customer_id, first_seen_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(customer_id, store_id) DO UPDATE SET
          media_buyer = CASE WHEN excluded.media_buyer != '' THEN excluded.media_buyer ELSE crm_store_touchpoints.media_buyer END,
          store_customer_id = COALESCE(excluded.store_customer_id, crm_store_touchpoints.store_customer_id),
          last_seen_at = excluded.last_seen_at
      `).run(targetId, store.storeId, store.storeDomain, normMediaBuyer, cleanStoreCid, nowIso, nowIso);
    }

    if (siteIdForWa) {
      db.prepare(`
        INSERT INTO crm_wa_touchpoints(customer_id, site_id, wa_chat_id, last_message_at, last_preview, last_side)
        VALUES (?, ?, ?, ?, '', '')
        ON CONFLICT(customer_id, site_id) DO UPDATE SET
          wa_chat_id = COALESCE(excluded.wa_chat_id, crm_wa_touchpoints.wa_chat_id),
          last_message_at = excluded.last_message_at
      `).run(targetId, siteIdForWa, waChatId || null, nowIso);
    }

    return { customerId: targetId, autoStitched, store };
  }

  function getViewerMode(user) {
    return piiGuard.getEffectiveViewerMode(db, user);
  }

  function getAgentBoundStoreSet(user) {
    if (!user || user.role !== 'agent') return null;
    return new Set((getUserBoundStoreIds(user) || []).filter(Boolean));
  }

  function isStoreVisibleInAgentScope(storeId, boundSet) {
    if (!boundSet) return true;
    const sid = String(storeId || '').trim();
    if (!sid) return false;
    return boundSet.has(sid) || isPublicStandardStoreId(sid);
  }

  function extractBestShippingName(orderRows = []) {
    for (const o of orderRows || []) {
      const addr = typeof o.shipping_address_json === 'string'
        ? safeJsonParse(o.shipping_address_json, null)
        : (o.shippingAddress || null);
      const nm = String(addr?.name || [addr?.firstName, addr?.lastName].filter(Boolean).join(' ') || '').trim();
      if (nm && piiGuard.isRealHumanName(nm)) return nm;
    }
    return '';
  }

  function computeScopedTierAndStatus({ root, members, allOrders, scopedOrders, allFingerprints, scopedFingerprints, isCrossIsolated }) {
    const paidOrders = scopedOrders.filter(isRealPaidOrderRow);
    const activeAbandoned = scopedOrders.filter((o) => o.record_kind === 'abandoned' && !o.converted_order_id);
    if (!isCrossIsolated) {
      const explicitStatus = getClusterStatus(root, members);
      return {
        tier: getClusterTier(root, members),
        customerStatus: explicitStatus || (paidOrders.length > 0 ? 'converted' : activeAbandoned.length > 0 ? 'abandoned' : ''),
        explicitStatus,
      };
    }
    // Option 1A single-agent store view: if the customer ONLY has activity on this agent's bound store(s),
    // preserve manual tier/status overrides (e.g. chat-sale VIP); if activity exists on OTHER stores too,
    // align tier/status strictly to this agent's own visible store orders/abandoned/footprints.
    const hasOtherStoreActivity =
      allOrders.length > scopedOrders.length ||
      allFingerprints.length > scopedFingerprints.length;
    if (!hasOtherStoreActivity) {
      const explicitStatus = getClusterStatus(root, members);
      return {
        tier: getClusterTier(root, members),
        customerStatus: explicitStatus || (paidOrders.length > 0 ? 'converted' : activeAbandoned.length > 0 ? 'abandoned' : ''),
        explicitStatus,
      };
    }
    if (paidOrders.length > 0) {
      return { tier: 'S', customerStatus: 'converted', explicitStatus: 'converted' };
    }
    if (activeAbandoned.length > 0) {
      return { tier: 'A', customerStatus: 'abandoned', explicitStatus: 'abandoned' };
    }
    if (clusterMeetsBTier(scopedFingerprints)) {
      return { tier: 'B', customerStatus: 'organic', explicitStatus: 'organic' };
    }
    if (clusterMeetsCTier(scopedFingerprints)) {
      return { tier: 'C', customerStatus: 'organic', explicitStatus: 'organic' };
    }
    return { tier: 'D', customerStatus: '', explicitStatus: '' };
  }

  function isSameAgentActor(rawActor, user) {
    if (!rawActor || !user) return false;
    const low = String(rawActor).trim().toLowerCase();
    const checks = [user.username, user.site, ...getUserAllowedSites(user), user.name, agentKeyOf(user)]
      .map((x) => String(x || '').trim().toLowerCase())
      .filter(Boolean);
    return checks.includes(low);
  }

  function formatNotificationForViewer(n, vm) {
    if (!n || !vm?.isMasked) return n;
    const out = {
      ...n,
      customerName: piiGuard.maskDisplayName(n.customerName, { fallbackPhone: n.customerPhone, fallbackEmail: n.customerEmail }),
      customerPhone: n.customerPhone ? piiGuard.maskPhone(n.customerPhone) : null,
      customerEmail: n.customerEmail ? piiGuard.maskEmail(n.customerEmail) : null,
      title: vm.bodyMasking ? piiGuard.maskBodyText(n.title) : n.title,
      detail: vm.bodyMasking ? piiGuard.maskBodyText(n.detail) : n.detail,
    };
    if (out.payload && typeof out.payload === 'object') {
      const p = { ...out.payload };
      if (p.customerName) p.customerName = piiGuard.maskDisplayName(p.customerName, { fallbackPhone: p.customerPhone || n.customerPhone, fallbackEmail: p.customerEmail || n.customerEmail });
      if (p.customerPhone) p.customerPhone = piiGuard.maskPhone(p.customerPhone);
      if (p.customerEmail) p.customerEmail = piiGuard.maskEmail(p.customerEmail);
      if (p.fromEmail) p.fromEmail = piiGuard.maskEmail(p.fromEmail);
      if (p.subject && vm.bodyMasking) p.subject = piiGuard.maskBodyText(p.subject);
      if (p.snippet && vm.bodyMasking) p.snippet = piiGuard.maskBodyText(p.snippet);
      if (p.reason && vm.bodyMasking) p.reason = piiGuard.maskBodyText(p.reason);
      out.payload = p;
    }
    return out;
  }

  function sanitizeWsPayloadForUser(user, payload) {
    if (!payload || typeof payload !== 'object') return payload;
    const vm = getViewerMode(user);
    if (!vm.isMasked) return payload;
    const out = { ...payload };
    if (out.notification && typeof out.notification === 'object') {
      out.notification = formatNotificationForViewer(out.notification, vm);
    }
    if (out.subject && vm.bodyMasking) out.subject = piiGuard.maskBodyText(out.subject);
    if (out.preview && vm.bodyMasking) out.preview = piiGuard.maskBodyText(out.preview);
    if (out.snippet && vm.bodyMasking) out.snippet = piiGuard.maskBodyText(out.snippet);
    if (out.phone) out.phone = piiGuard.maskPhone(out.phone);
    if (out.email) out.email = piiGuard.maskEmail(out.email);
    if (out.fromEmail) out.fromEmail = piiGuard.maskEmail(out.fromEmail);
    if (out.toEmail) out.toEmail = piiGuard.maskEmail(out.toEmail);
    if (out.customerPhone) out.customerPhone = piiGuard.maskPhone(out.customerPhone);
    if (out.customerEmail) out.customerEmail = piiGuard.maskEmail(out.customerEmail);
    if (out.customerName) out.customerName = piiGuard.maskDisplayName(out.customerName, { fallbackPhone: payload.customerPhone || payload.phone, fallbackEmail: payload.customerEmail || payload.email });
    return out;
  }

  /**
   * PRD SCRM-002: Search candidates by order number (#DH-10982), email, phone, or name for manual soft-link merge.
   */
  function searchIdentitiesForLink(rawQuery, user = null) {
    const q = String(rawQuery || '').trim();
    const vm = user ? getViewerMode(user) : { isMasked: false, isCrossIsolated: false, bodyMasking: false };
    const boundSet = vm.isCrossIsolated ? getAgentBoundStoreSet(user) : null;
    const matchedIds = new Set();

    if (!q) {
      // Empty query -> suggest recent 7-day same-store orders & active abandoned checkouts for 1-click WA chat linking!
      const sinceIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      const recentRows = db.prepare(`
        SELECT customer_id, store_id, record_kind, order_status, amount, COALESCE(paid_at, placed_at, synced_at) AS ts
        FROM scrm_orders_mirror
        WHERE COALESCE(paid_at, placed_at, synced_at) >= ?
          AND (
            (record_kind = 'order' AND order_status IN ('paid', 'partially_refunded') AND CAST(amount AS REAL) > 0)
            OR (record_kind = 'abandoned' AND (converted_order_id IS NULL OR converted_order_id = ''))
          )
        ORDER BY CASE WHEN record_kind = 'order' THEN 0 ELSE 1 END, ts DESC
        LIMIT 80
      `).all(sinceIso);
      for (const r of recentRows) {
        if (boundSet && !boundSet.has(r.store_id)) continue;
        const rid = resolveCluster(r.customer_id).rootId;
        if (rid) matchedIds.add(rid);
        if (matchedIds.size >= 15) break;
      }
    } else {
      const searchCls = vm.isMasked ? piiGuard.classifyAgentSearchQuery(q) : { blocked: false, tail4: '' };
      if (searchCls.blocked) return [];

      const ordKey = normalizeOrderNumberKey(q);
      const normPhone = vm.isMasked ? null : normalizePhone(q);
      const normEmail = vm.isMasked ? null : normalizeEmail(q);
      const like = `%${q}%`;

      if (ordKey) {
        for (const r of db.prepare(`SELECT DISTINCT customer_id FROM scrm_orders_mirror WHERE order_number_key = ? OR order_number LIKE ? LIMIT 20`).all(ordKey, like)) {
          matchedIds.add(resolveCluster(r.customer_id).rootId);
        }
      }
      // Amount search (e.g. "318" or "$318" or "318.00") against recent 30-day orders/abandoned checkouts
      const amtMatch = /^\$?\s*(\d{2,5}(?:\.\d{1,2})?)$/.exec(q);
      if (amtMatch) {
        const amtNum = Number(amtMatch[1]);
        if (Number.isFinite(amtNum) && amtNum >= 10) {
          const since30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
          for (const r of db.prepare(`
            SELECT DISTINCT customer_id, store_id
            FROM scrm_orders_mirror
            WHERE COALESCE(paid_at, placed_at, synced_at) >= ?
              AND ABS(CAST(amount AS REAL) - ?) < 0.015
            ORDER BY COALESCE(paid_at, placed_at, synced_at) DESC
            LIMIT 20
          `).all(since30d, amtNum)) {
            if (boundSet && !isStoreVisibleInAgentScope(r.store_id, boundSet)) continue;
            matchedIds.add(resolveCluster(r.customer_id).rootId);
          }
        }
      }
      if (normPhone) {
        for (const r of db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'phone' AND normalized_value = ?`).all(normPhone)) {
          matchedIds.add(resolveCluster(r.customer_id).rootId);
        }
      }
      if (normEmail) {
        for (const r of findEmailIdentityMatches(db, normEmail)) {
          matchedIds.add(resolveCluster(r.customer_id).rootId);
        }
      }
      if (vm.isMasked) {
        // Option 2A: match non-phone real names, aliases, IDs, or exact last-4 phone digits (never full phone/email probing)
        for (const r of db.prepare(`SELECT id, name FROM crm_customers WHERE id LIKE ? OR name LIKE ? LIMIT 30`).all(like, like)) {
          if (!piiGuard.looksLikePhone(r.name) && !piiGuard.looksLikeEmail(r.name)) {
            matchedIds.add(resolveCluster(r.id).rootId);
          } else if (String(r.id || '').toLowerCase().includes(q.toLowerCase())) {
            matchedIds.add(resolveCluster(r.id).rootId);
          }
        }
        if (user?.role === 'agent') {
          const myKey = agentKeyOf(user);
          for (const r of db.prepare(`SELECT customer_id FROM crm_customer_agent_profiles WHERE agent_site = ? AND alias_name LIKE ? LIMIT 20`).all(myKey, like)) {
            matchedIds.add(resolveCluster(r.customer_id).rootId);
          }
        }
        if (searchCls.tail4) {
          for (const r of db.prepare(`SELECT id FROM crm_customers WHERE primary_phone LIKE ? LIMIT 20`).all(`%${searchCls.tail4}`)) {
            matchedIds.add(resolveCluster(r.id).rootId);
          }
          for (const r of db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'phone' AND normalized_value LIKE ? LIMIT 20`).all(`%${searchCls.tail4}`)) {
            matchedIds.add(resolveCluster(r.customer_id).rootId);
          }
        }
      } else {
        for (const r of db.prepare(`SELECT id FROM crm_customers WHERE id LIKE ? OR name LIKE ? OR primary_email LIKE ? OR primary_phone LIKE ? LIMIT 20`).all(like, like, like, like)) {
          matchedIds.add(resolveCluster(r.id).rootId);
        }
        for (const r of db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind IN ('phone', 'email') AND normalized_value LIKE ? LIMIT 20`).all(like)) {
          matchedIds.add(resolveCluster(r.customer_id).rootId);
        }
      }
    }

    const out = [];
    for (const rootId of matchedIds) {
      if (!rootId) continue;
      if (user && !canUserAccessCustomer(user, rootId)) continue;
      const { memberIds } = resolveCluster(rootId);
      const ph = memberIds.map(() => '?').join(', ');
      const members = db.prepare(`SELECT * FROM crm_customers WHERE id IN (${ph})`).all(...memberIds);
      const root = members.find((m) => m.id === rootId) || members[0];
      const allRecentOrders = db.prepare(`
        SELECT oms_order_id, record_kind, order_relation_type, order_number, store_id, store_domain, media_buyer, order_status, fulfillment_status, amount, currency, placed_at, converted_order_id, shipping_address_json
        FROM scrm_orders_mirror
        WHERE customer_id IN (${ph})
        ORDER BY COALESCE(placed_at, synced_at) DESC
        LIMIT 8
      `).all(...memberIds);
      const allFps = db.prepare(`SELECT store_id, cart_items_json, viewed_products_json, dwell_seconds, tags_json FROM crm_customer_fingerprints WHERE customer_id IN (${ph})`).all(...memberIds);
      const recentOrders = boundSet ? allRecentOrders.filter((o) => isOrderVisibleInAgentScope(o, boundSet, user)) : allRecentOrders;
      const scopedFps = boundSet ? allFps.filter((f) => isStoreVisibleInAgentScope(f.store_id, boundSet)) : allFps;
      const { phones, emails } = collectClusterIdentities(memberIds, members);
      const shipName = extractBestShippingName(recentOrders);
      const myProf = user?.role === 'agent'
        ? db.prepare(`SELECT alias_name FROM crm_customer_agent_profiles WHERE customer_id = ? AND agent_site = ?`).get(rootId, agentKeyOf(user))
        : null;
      const dispName = vm.isMasked
        ? piiGuard.maskDisplayName(root.name, { aliasName: myProf?.alias_name, firstName: root.first_name, lastName: root.last_name, shippingName: shipName, fallbackPhone: phones[0], fallbackEmail: emails[0] })
        : (myProf?.alias_name || root.name);
      const outPhones = vm.isMasked ? phones.map(piiGuard.maskPhone) : phones;
      const outEmails = vm.isMasked ? emails.map(piiGuard.maskEmail) : emails;
      const scopedState = computeScopedTierAndStatus({
        root,
        members,
        allOrders: allRecentOrders,
        scopedOrders: recentOrders,
        allFingerprints: allFps,
        scopedFingerprints: scopedFps,
        isCrossIsolated: vm.isCrossIsolated,
      });
      out.push({
        customerId: rootId,
        name: dispName,
        tier: scopedState.tier,
        customerStatus: scopedState.customerStatus,
        isUnboundPayment: Boolean(phones.length === 0 && emails.length === 0 && recentOrders.some(isRealPaidOrderRow)),
        primaryPhone: outPhones[0] || null,
        primaryEmail: outEmails[0] || null,
        phones: outPhones,
        emails: outEmails,
        recentOrders: recentOrders.slice(0, 5).map((o) => ({
          omsOrderId: o.oms_order_id,
          recordKind: o.record_kind,
          orderNumber: o.order_number,
          storeId: o.store_id,
          storeDomain: o.store_domain,
          orderStatus: o.order_status,
          fulfillmentStatus: o.fulfillment_status,
          amount: o.amount,
          currency: o.currency,
          placedAt: o.placed_at,
        })),
      });
    }
    return out.slice(0, 20);
  }

  function reclaimEmptyAnonymousShell(oldCid, keepClusterRootId = '', nowIso = new Date().toISOString()) {
    if (!oldCid) return false;
    const oldCust = db.prepare(`SELECT id, name, primary_phone, primary_email, notes FROM crm_customers WHERE id = ?`).get(oldCid);
    const isEmptyShell = Boolean(
      oldCust &&
      !normalizePhone(oldCust.primary_phone) &&
      !normalizeEmail(oldCust.primary_email) &&
      isAnonymousPlaceholderName(oldCust.name, oldCust.id) &&
      (!oldCust.notes || !String(oldCust.notes).trim())
    );
    if (!isEmptyShell) return false;
    const hasCoreRef =
      Number(db.prepare(`SELECT COUNT(*) AS n FROM crm_customer_identities WHERE customer_id = ?`).get(oldCid)?.n || 0) > 0 ||
      Number(db.prepare(`SELECT COUNT(*) AS n FROM scrm_orders_mirror WHERE customer_id = ?`).get(oldCid)?.n || 0) > 0 ||
      Number(db.prepare(`SELECT COUNT(*) AS n FROM legacy_manual_orders WHERE customer_id = ?`).get(oldCid)?.n || 0) > 0 ||
      Number(db.prepare(`SELECT COUNT(*) AS n FROM crm_email_threads WHERE customer_id = ?`).get(oldCid)?.n || 0) > 0 ||
      Number(db.prepare(`SELECT COUNT(*) AS n FROM crm_wa_touchpoints WHERE customer_id = ?`).get(oldCid)?.n || 0) > 0;
    if (hasCoreRef) return false;

    const activeLinks = db.prepare(`
      SELECT id, primary_customer_id, linked_customer_id
      FROM crm_identity_links
      WHERE (primary_customer_id = ? OR linked_customer_id = ?) AND unlinked_at IS NULL
    `).all(oldCid, oldCid);
    if (activeLinks.length > 0) {
      // Only reclaim linked anonymous shells when every active link simply attached oldCid as a child of keepClusterRootId.
      const canDropRedundantLinks = Boolean(
        keepClusterRootId &&
        activeLinks.every((l) => l.linked_customer_id === oldCid && resolveCluster(l.primary_customer_id).rootId === keepClusterRootId)
      );
      if (!canDropRedundantLinks) return false;
      for (const l of activeLinks) {
        db.prepare(`UPDATE crm_identity_links SET unlinked_at = ? WHERE id = ?`).run(nowIso, l.id);
      }
    }

    db.prepare(`DELETE FROM crm_tier_events WHERE customer_id = ?`).run(oldCid);
    db.prepare(`DELETE FROM crm_timeline_events WHERE customer_id = ?`).run(oldCid);
    db.prepare(`DELETE FROM crm_notifications WHERE customer_id = ?`).run(oldCid);
    db.prepare(`DELETE FROM crm_todos WHERE customer_id = ?`).run(oldCid);
    db.prepare(`DELETE FROM crm_store_touchpoints WHERE customer_id = ?`).run(oldCid);
    db.prepare(`DELETE FROM crm_customer_fingerprints WHERE customer_id = ?`).run(oldCid);
    db.prepare(`DELETE FROM crm_customer_agent_profiles WHERE customer_id = ?`).run(oldCid);
    db.prepare(`DELETE FROM crm_customer_collaborators WHERE customer_id = ?`).run(oldCid);
    db.prepare(`DELETE FROM crm_revisit_throttle WHERE customer_id = ?`).run(oldCid);
    db.prepare(`DELETE FROM crm_customers WHERE id = ?`).run(oldCid);
    return true;
  }

  function linkIdentities({ primaryCustomerId, linkedCustomerId, actor, reason = 'manual_merge', force = false }) {
    if (!primaryCustomerId || !linkedCustomerId) {
      throw Object.assign(new Error('primaryCustomerId and linkedCustomerId are required'), { status: 400 });
    }
    if (actor && !canUserAccessCustomer(actor, primaryCustomerId)) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
    const primaryCluster = resolveCluster(primaryCustomerId);
    const linkedCluster = resolveCluster(linkedCustomerId);
    if (!primaryCluster.rootId || !linkedCluster.rootId) {
      throw Object.assign(new Error('Customer not found'), { status: 404 });
    }
    if (primaryCluster.rootId === linkedCluster.rootId) {
      return { ok: true, alreadyLinked: true, rootId: primaryCluster.rootId };
    }

    // Conflict check: does linked cluster already carry a DIFFERENT WhatsApp phone than primary cluster?
    const pPh = primaryCluster.memberIds.map(() => '?').join(', ');
    const lPh = linkedCluster.memberIds.map(() => '?').join(', ');
    const primaryRows = db.prepare(`SELECT id, name, primary_phone, primary_email FROM crm_customers WHERE id IN (${pPh})`).all(...primaryCluster.memberIds);
    const linkedRows = db.prepare(`SELECT id, name, primary_phone, primary_email FROM crm_customers WHERE id IN (${lPh})`).all(...linkedCluster.memberIds);
    const primaryPhones = collectClusterIdentities(primaryCluster.memberIds, primaryRows).phones;
    const linkedPhones = collectClusterIdentities(linkedCluster.memberIds, linkedRows).phones;
    const conflictingPhone = linkedPhones.find((p) => primaryPhones.length > 0 && !primaryPhones.includes(p));
    if (conflictingPhone && !force) {
      const actorVm = actor ? getViewerMode(actor) : { isMasked: false };
      const shownPhone = actorVm.isMasked ? piiGuard.maskPhone(conflictingPhone) : conflictingPhone;
      return {
        ok: false,
        requiresConfirm: true,
        conflictPhone: shownPhone,
        message: `该档案已关联另一个手机号 ${shownPhone}，是否确认合并为同一客户多号码？`,
      };
    }

    // Auto-orient anonymous payment-link placeholder under the real identified customer so linking from either
    // drawer never overwrites a real customer's display identity with "待绑定付款单 · ..." / "cust_xxxx".
    const primaryRootRow = primaryRows.find((r) => r.id === primaryCluster.rootId) || primaryRows[0];
    const primaryEmails = primaryRows.map((r) => r.primary_email).filter(Boolean);
    const linkedEmails = linkedRows.map((r) => r.primary_email).filter(Boolean);
    const primaryIsAnonPlaceholder = Boolean(
      primaryRootRow &&
      primaryPhones.length === 0 &&
      primaryEmails.length === 0 &&
      isAnonymousPlaceholderName(primaryRootRow.name, primaryRootRow.id)
    );
    const primaryOrderCount = Number(
      db.prepare(`SELECT COUNT(*) AS n FROM scrm_orders_mirror WHERE customer_id IN (${pPh})`).get(...primaryCluster.memberIds)?.n || 0
    );
    const linkedOrderCount = Number(
      db.prepare(`SELECT COUNT(*) AS n FROM scrm_orders_mirror WHERE customer_id IN (${lPh})`).get(...linkedCluster.memberIds)?.n || 0
    );
    const primaryNameStr = String(primaryRootRow?.name || '').trim();
    const primaryIsGenericWaShell = Boolean(
      primaryOrderCount === 0 &&
      (!primaryNameStr || primaryNameStr === 'WhatsApp 客户' || primaryNameStr === 'Unknown user' || piiGuard.looksLikePhone(primaryNameStr))
    );
    const linkedHasRealIdentity = linkedPhones.length > 0 || linkedEmails.length > 0;
    let effectivePrimary = primaryCluster;
    let effectiveLinked = linkedCluster;
    if (
      ((primaryIsAnonPlaceholder && linkedHasRealIdentity) || (primaryIsGenericWaShell && linkedOrderCount > 0)) &&
      (!actor || canUserAccessCustomer(actor, linkedCluster.rootId))
    ) {
      effectivePrimary = linkedCluster;
      effectiveLinked = primaryCluster;
    }

    const nowIso = new Date().toISOString();
    const linkId = `lnk_${crypto.randomUUID().replace(/-/g, '')}`;
    let resolvedAbandonedCount = 0;
    withTransaction(db, () => {
      db.prepare(`
        INSERT INTO crm_identity_links(
          id, primary_customer_id, linked_customer_id, linked_by_user_id, linked_by_name, link_reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        linkId,
        effectivePrimary.rootId,
        effectiveLinked.rootId,
        actor?.username || 'system',
        actor?.name || actor?.username || 'system',
        reason,
        nowIso
      );

      // Reconcile open abandoned checkouts & abandoned_checkout todos when a linked external payment-link
      // order satisfies an earlier abandoned checkout within [-5m, +14d] (same store preferred, cross-store
      // allowed on explicit manual merge because media buyers may pull PayPal links on a separate store).
      const mergedIds = Array.from(new Set([...effectivePrimary.memberIds, ...effectiveLinked.memberIds]));
      const mPh = mergedIds.map(() => '?').join(', ');
      const mergedOrders = db.prepare(`
        SELECT oms_order_id, customer_id, record_kind, store_id, order_number, order_status, order_relation_type,
               amount, converted_order_id, paid_at, placed_at, synced_at
        FROM scrm_orders_mirror
        WHERE customer_id IN (${mPh})
      `).all(...mergedIds);
      const realPaidOrders = mergedOrders.filter(isRealPaidOrderRow);
      if (realPaidOrders.length > 0) {
        const findMatchingPaid = (abStoreId, abMs) => {
          const inWindow = realPaidOrders.filter((p) => {
            const pMs = parseIsoMs(p.paid_at || p.placed_at || p.synced_at);
            if (!abMs || !pMs) return true;
            return pMs >= abMs - ABANDONED_CLOCK_SKEW_MS && (pMs - abMs) <= FOURTEEN_DAYS_MS;
          });
          if (!inWindow.length) return null;
          return inWindow.find((p) => abStoreId && p.store_id === abStoreId) || inWindow[0];
        };

        for (const ab of mergedOrders) {
          if (ab.record_kind !== 'abandoned' || ab.converted_order_id) continue;
          const abMs = parseIsoMs(ab.placed_at || ab.synced_at);
          const matchedPaid = findMatchingPaid(ab.store_id, abMs);
          if (matchedPaid) {
            db.prepare(`
              UPDATE scrm_orders_mirror
              SET converted_order_id = ?, synced_at = ?
              WHERE oms_order_id = ? AND (converted_order_id IS NULL OR converted_order_id = '')
            `).run(matchedPaid.oms_order_id, nowIso, ab.oms_order_id);
            resolvedAbandonedCount += 1;
          }
        }

        const openAbTodos = db.prepare(`
          SELECT t.id, t.store_id, t.created_at, o.placed_at AS ab_placed_at
          FROM crm_todos t
          LEFT JOIN scrm_orders_mirror o ON o.oms_order_id = t.ref_order_id
          WHERE t.kind = 'abandoned_checkout' AND t.status IN ('pending_cooldown', 'active')
            AND t.customer_id IN (${mPh})
        `).all(...mergedIds);
        for (const t of openAbTodos) {
          const abMs = parseIsoMs(t.ab_placed_at || t.created_at);
          const matchedPaid = findMatchingPaid(t.store_id, abMs);
          if (matchedPaid) {
            db.prepare(`
              UPDATE crm_todos
              SET status = 'auto_resolved_by_payment', resolved_at = ?, resolved_reason = ?, updated_at = ?
              WHERE id = ?
            `).run(nowIso, `Linked paid order ${matchedPaid.order_number || matchedPaid.oms_order_id}`, nowIso, t.id);
          }
        }
      }

      syncClusterTierAndStatus(effectivePrimary.rootId, nowIso, { allowDowngrade: false });

      addTimeline({
        customerId: effectivePrimary.rootId,
        category: 'merge',
        title: '人工软关联身份合并',
        detail: `由 ${actor?.name || actor?.username || 'system'} 关联档案 ${effectiveLinked.rootId}`,
        actor: actor?.username || 'system',
        meta: { linkId, linkedCustomerId: effectiveLinked.rootId, reason, resolvedAbandonedCount },
        occurredAt: nowIso,
      });
    });

    onBroadcast(effectivePrimary.rootId, { type: 'customer:updated', customerId: effectivePrimary.rootId, reason: 'identity_linked' });
    return { ok: true, linkId, rootId: effectivePrimary.rootId, linkedCustomerId: effectiveLinked.rootId, resolvedAbandonedCount };
  }

  const OWN_BRAND_EMAIL_RE = /(?:rovkazar|vialcove|dalhoben|korgavex|lumornea|sarnovea|plucwj|example\.com|noreply|no-reply)/i;
  const GENERIC_FIRST_NAMES = new Set(['whatsapp', 'unknown', 'customer', 'client', 'friend', 'amigo', 'amiga', 'there', 'dear', 'hola', 'hello', 'order', 'payment', 'support', 'admin', 'user', 'test']);

  function extractSuggestionNameTokens(rows, aliases = [], timelineRows = []) {
    const fullNames = new Set();
    const firstTokens = new Set();
    const cleanTok = (raw) => {
      const s = String(raw || '')
        .replace(/[\u{1F000}-\u{1FFFF}\u2600-\u27BF]/gu, ' ')
        .replace(/[^\p{L}\s.'-]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      return s;
    };
    const addName = (raw) => {
      const s = String(raw || '').trim();
      if (!s || piiGuard.looksLikePhone(s) || piiGuard.looksLikeEmail(s) || isAnonymousPlaceholderName(s, '')) return;
      const cleaned = cleanTok(s);
      if (!cleaned) return;
      const low = cleaned.toLowerCase();
      if (low.length >= 5 && low.includes(' ')) fullNames.add(low);
      const first = low.split(/\s+/)[0].replace(/[^a-z\u00c0-\u024f]/gi, '');
      if (first.length >= 4 && !GENERIC_FIRST_NAMES.has(first)) firstTokens.add(first);
    };
    for (const r of rows) {
      addName(r.name);
      addName(r.first_name);
      if (r.first_name && r.last_name) addName(`${r.first_name} ${r.last_name}`);
    }
    for (const a of aliases) addName(a);
    for (const tl of timelineRows) {
      const detail = String(tl.detail || '');
      const m = detail.match(/\b(?:Hi|Hello|Hola|Dear)\s+([A-Z][a-z\u00c0-\u024f]{3,16})\b/);
      if (m) {
        const fn = m[1].toLowerCase();
        if (!GENERIC_FIRST_NAMES.has(fn)) firstTokens.add(fn);
      }
    }
    return { fullNames, firstTokens };
  }

  function getLinkSuggestions(customerId, user) {
    if (!canUserAccessCustomer(user, customerId)) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
    const { rootId, memberIds } = resolveCluster(customerId);
    if (!rootId || memberIds.length === 0) {
      throw Object.assign(new Error('Customer not found'), { status: 404 });
    }
    const ph = memberIds.map(() => '?').join(', ');
    const members = db.prepare(`SELECT * FROM crm_customers WHERE id IN (${ph})`).all(...memberIds);
    const { phones, emails } = collectClusterIdentities(memberIds, members);
    const excludedSet = getExcludedPhones();
    if (phones.some((p) => isExcludedPhone(p, excludedSet))) {
      return { ok: true, customerId: rootId, items: [] };
    }
    const hasNonCustomerPrefix = phones.length > 0 && phones.every((p) => /^\+(?:86|852|63)/.test(String(p || '')));
    if (hasNonCustomerPrefix && emails.length === 0) {
      return { ok: true, customerId: rootId, items: [] };
    }

    const dismissed = new Set();
    try {
      for (const r of db.prepare(`SELECT candidate_id FROM crm_link_dismissals WHERE customer_id = ?`).all(rootId)) {
        dismissed.add(r.candidate_id);
      }
    } catch {}

    const vm = getViewerMode(user);
    const boundSet = user?.role === 'agent' ? getAgentBoundStoreSet(user) : null;
    const allStores = listStores();
    const storeMap = new Map(allStores.map((s) => [s.storeId, s]));

    const myAliases = db.prepare(`SELECT alias_name FROM crm_customer_agent_profiles WHERE customer_id IN (${ph}) AND alias_name != ''`).all(...memberIds).map((r) => r.alias_name);
    const myWaTimeline = db.prepare(`
      SELECT detail, occurred_at, meta_json FROM crm_timeline_events
      WHERE customer_id IN (${ph}) AND category = 'whatsapp_summary'
      ORDER BY occurred_at DESC LIMIT 80
    `).all(...memberIds);
    const myTokens = extractSuggestionNameTokens(members, myAliases, myWaTimeline);

    const candidateScores = new Map(); // candRootId -> { score, reason, signal }
    const offer = (candRootId, score, reason, signal) => {
      if (!candRootId || candRootId === rootId || dismissed.has(candRootId)) return;
      if (!canUserAccessCustomer(user, candRootId)) return;
      const prev = candidateScores.get(candRootId);
      if (!prev || score > prev.score) {
        candidateScores.set(candRootId, { score, reason, signal });
      }
    };

    // Signal 1: Email or exact order number mentioned in WA timeline matching another cluster
    const emailRe = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/ig;
    const orderRe = /\b(?:US202\d{7,}|PR202\d{7,}|hang-\d{7,}|#?CHK-S\d+-\d+|237209-\d+|239158-\d+|LEGACY-CHAT-\d+)\b/ig;
    const dollarRe = /\$\s*(\d{2,5}(?:\.\d{1,2})?)\b/g;
    const mentionedAmounts = [];
    for (const tl of myWaTimeline) {
      const txt = String(tl.detail || '');
      const ems = (txt.match(emailRe) || []).map((x) => normalizeEmail(x)).filter((x) => x && !OWN_BRAND_EMAIL_RE.test(x));
      for (const em of ems) {
        const hitCid = findBestEmailCustomerId(db, em);
        if (hitCid) {
          const cr = resolveCluster(hitCid).rootId;
          offer(cr, 96, `聊天提及邮箱命中该档案`, 'timeline_email');
        }
      }
      const ords = (txt.match(orderRe) || []).map((x) => x.toUpperCase());
      for (const on of ords) {
        const oHit = db.prepare(`SELECT customer_id, store_id, order_number FROM scrm_orders_mirror WHERE UPPER(order_number) IN (?, ?) LIMIT 1`).get(on, `#${on.replace(/^#/, '')}`);
        if (oHit?.customer_id) {
          if (boundSet && oHit.store_id && !isStoreVisibleInAgentScope(oHit.store_id, boundSet)) continue;
          const cr = resolveCluster(oHit.customer_id).rootId;
          offer(cr, 98, `聊天提及订单 ${oHit.order_number} 命中该档案`, 'timeline_order');
        }
      }
      let dm;
      dollarRe.lastIndex = 0;
      const tlMs = parseIsoMs(tl.occurred_at);
      while ((dm = dollarRe.exec(txt)) !== null) {
        const amt = Number(dm[1]);
        if (Number.isFinite(amt) && amt >= 40 && amt <= 10000 && tlMs > 0) {
          mentionedAmounts.push({ amt, ms: tlMs });
        }
      }
    }

    // Signal 2: Exact dollar amount mentioned in chat matching a same-store order within ±3 hours without WA touchpoint on this site
    if (mentionedAmounts.length > 0) {
      const mySiteLow = user?.role === 'agent' ? canonicalizeAgent(user.site || user.username) : '';
      const seenAmts = new Set();
      for (const { amt, ms } of mentionedAmounts.slice(0, 12)) {
        const key = `${amt.toFixed(2)}:${Math.floor(ms / 3600000)}`;
        if (seenAmts.has(key)) continue;
        seenAmts.add(key);
        const loIso = new Date(ms - 3 * 3600 * 1000).toISOString();
        const hiIso = new Date(ms + 3 * 3600 * 1000).toISOString();
        const oRows = db.prepare(`
          SELECT customer_id, store_id, order_number, record_kind, amount, placed_at
          FROM scrm_orders_mirror
          WHERE ABS(CAST(amount AS REAL) - ?) < 0.02
            AND COALESCE(paid_at, placed_at, synced_at) BETWEEN ? AND ?
          LIMIT 10
        `).all(amt, loIso, hiIso);
        for (const o of oRows) {
          if (boundSet && !boundSet.has(o.store_id)) continue;
          const cr = resolveCluster(o.customer_id).rootId;
          if (!cr || cr === rootId) continue;
          if (mySiteLow) {
            const crMem = resolveCluster(cr).memberIds;
            const hasWa = db.prepare(`SELECT 1 FROM crm_wa_touchpoints WHERE customer_id IN (${crMem.map(() => '?').join(', ')}) AND lower(site_id) = ? LIMIT 1`).get(...crMem, mySiteLow);
            if (hasWa) continue;
          }
          offer(cr, 92, `聊天金额 $${Number(o.amount).toFixed(2)} 与同站${o.record_kind === 'abandoned' ? '弃单' : '订单'} ${o.order_number || ''} 时间吻合`, 'amount_time');
        }
      }
    }

    // Signal 3: Complementary-channel name / email-prefix match (phone-only WA <-> email-only high-tier S/A/B in same store)
    const isPhoneOnly = phones.length > 0 && emails.length === 0;
    const isEmailOnly = emails.length > 0 && phones.length === 0;
    if ((isPhoneOnly || isEmailOnly) && (myTokens.fullNames.size > 0 || myTokens.firstTokens.size > 0)) {
      const compRoots = isPhoneOnly
        ? db.prepare(`
            SELECT c.id, c.name, c.first_name, c.last_name, c.primary_phone, c.primary_email, c.tier
            FROM crm_customers c
            WHERE COALESCE(c.primary_phone, '') = ''
              AND COALESCE(c.primary_email, '') != ''
              AND c.tier IN ('S', 'A', 'B')
              AND NOT EXISTS (SELECT 1 FROM crm_identity_links l WHERE l.linked_customer_id = c.id AND l.unlinked_at IS NULL)
            LIMIT 400
          `).all()
        : db.prepare(`
            SELECT c.id, c.name, c.first_name, c.last_name, c.primary_phone, c.primary_email, c.tier
            FROM crm_customers c
            WHERE COALESCE(c.primary_phone, '') != ''
              AND COALESCE(c.primary_email, '') = ''
              AND NOT EXISTS (SELECT 1 FROM crm_identity_links l WHERE l.linked_customer_id = c.id AND l.unlinked_at IS NULL)
            LIMIT 400
          `).all();

      for (const cr of compRoots) {
        const cRoot = resolveCluster(cr.id).rootId;
        if (!cRoot || cRoot === rootId || dismissed.has(cRoot)) continue;
        if (!canUserAccessCustomer(user, cRoot)) continue;
        const cMem = resolveCluster(cRoot).memberIds;
        const cPh = cMem.map(() => '?').join(', ');
        const cRows = db.prepare(`SELECT id, name, first_name, last_name, primary_phone, primary_email FROM crm_customers WHERE id IN (${cPh})`).all(...cMem);
        const cIdents = collectClusterIdentities(cMem, cRows);
        if (isPhoneOnly && cIdents.phones.length > 0) continue;
        if (isEmailOnly && cIdents.emails.length > 0) continue;
        if (cIdents.phones.some((p) => isExcludedPhone(p, excludedSet))) continue;

        const cAliases = db.prepare(`SELECT alias_name FROM crm_customer_agent_profiles WHERE customer_id IN (${cPh}) AND alias_name != ''`).all(...cMem).map((r) => r.alias_name);
        const cTokens = extractSuggestionNameTokens(cRows, cAliases, []);
        const cEmailLocals = cIdents.emails.map((e) => String(e).split('@')[0].toLowerCase().replace(/[^a-z]/g, ''));

        let matched = false;
        for (const fn of myTokens.fullNames) {
          if (cTokens.fullNames.has(fn)) {
            offer(cRoot, 95, '同站全名精确匹配（互补联系方式）', 'name_full');
            matched = true;
            break;
          }
        }
        if (!matched) {
          for (const tok of myTokens.firstTokens) {
            if (cTokens.firstTokens.has(tok)) {
              offer(cRoot, 84, `同站姓名「${tok}」高度吻合（互补联系方式）`, 'name_first');
              matched = true;
              break;
            }
            if (isPhoneOnly && tok.length >= 5 && cEmailLocals.some((loc) => loc.startsWith(tok))) {
              offer(cRoot, 82, `姓名与同站邮箱前缀「${tok}」吻合`, 'name_email_prefix');
              matched = true;
              break;
            }
          }
        }
      }
    }

    const out = [];
    for (const [candRootId, meta] of candidateScores.entries()) {
      const { memberIds: cMem } = resolveCluster(candRootId);
      const cPh = cMem.map(() => '?').join(', ');
      const cRows = db.prepare(`SELECT * FROM crm_customers WHERE id IN (${cPh})`).all(...cMem);
      const cRoot = cRows.find((r) => r.id === candRootId) || cRows[0];
      if (!cRoot) continue;
      const cIdents = collectClusterIdentities(cMem, cRows);
      const allOrds = db.prepare(`SELECT record_kind, store_id, order_status, order_relation_type, amount, converted_order_id, shipping_address_json FROM scrm_orders_mirror WHERE customer_id IN (${cPh})`).all(...cMem);
      const scopedOrds = boundSet ? allOrds.filter((o) => isOrderVisibleInAgentScope(o, boundSet, user)) : allOrds;
      const allFps = db.prepare(`SELECT store_id, cart_items_json, viewed_products_json, dwell_seconds, tags_json FROM crm_customer_fingerprints WHERE customer_id IN (${cPh})`).all(...cMem);
      const scopedFps = boundSet ? allFps.filter((f) => isStoreVisibleInAgentScope(f.store_id, boundSet)) : allFps;
      const paidCount = scopedOrds.filter(isRealPaidOrderRow).length;
      const abandonedCount = scopedOrds.filter((o) => o.record_kind === 'abandoned' && !o.converted_order_id).length;
      const allTps = db.prepare(`SELECT DISTINCT store_id, store_domain FROM crm_store_touchpoints WHERE customer_id IN (${cPh})`).all(...cMem);
      const scopedTps = boundSet ? allTps.filter((t) => isStoreVisibleInAgentScope(t.store_id, boundSet)) : allTps;
      const stores = scopedTps.map((t) => storeMap.get(t.store_id)?.storeDomain || t.store_domain || t.store_id);
      const scopedState = computeScopedTierAndStatus({
        root: cRoot,
        members: cRows,
        allOrders: allOrds,
        scopedOrders: scopedOrds,
        allFingerprints: allFps,
        scopedFingerprints: scopedFps,
        isCrossIsolated: vm.isCrossIsolated,
      });
      const tier = scopedState.tier;
      const customerStatus = scopedState.customerStatus;
      const rawPhone = cIdents.phones[0] || '';
      const rawEmail = cIdents.emails[0] || '';
      const shipName = extractBestShippingName(scopedOrds);
      const myProf = user?.role === 'agent'
        ? db.prepare(`SELECT alias_name FROM crm_customer_agent_profiles WHERE customer_id = ? AND agent_site = ?`).get(candRootId, agentKeyOf(user))
        : null;
      const displayName = vm.isMasked
        ? piiGuard.maskDisplayName(cRoot.name, { aliasName: myProf?.alias_name, firstName: cRoot.first_name, lastName: cRoot.last_name, shippingName: shipName, fallbackPhone: rawPhone, fallbackEmail: rawEmail })
        : (myProf?.alias_name || cRoot.name || rawPhone || rawEmail || candRootId);
      out.push({
        candidateId: candRootId,
        name: displayName,
        tier,
        customerStatus,
        phone: rawPhone ? (vm.isMasked ? piiGuard.maskPhone(rawPhone) : rawPhone) : '',
        email: rawEmail ? (vm.isMasked ? piiGuard.maskEmail(rawEmail) : rawEmail) : '',
        stores,
        paidCount,
        abandonedCount,
        score: meta.score,
        reason: meta.reason,
        signal: meta.signal,
      });
    }

    out.sort((a, b) => (b.score - a.score) || ((TIER_RANK[b.tier] || 0) - (TIER_RANK[a.tier] || 0)));
    return { ok: true, customerId: rootId, items: out.slice(0, 5) };
  }

  function dismissLinkSuggestion(customerId, candidateId, user) {
    if (!canUserAccessCustomer(user, customerId)) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
    const rootA = resolveCluster(customerId).rootId;
    const rootB = resolveCluster(candidateId).rootId;
    if (!rootA || !rootB || rootA === rootB) {
      throw Object.assign(new Error('Invalid customer or candidate'), { status: 400 });
    }
    const nowIso = new Date().toISOString();
    const actor = String(user?.username || 'system');
    withTransaction(db, () => {
      const ins = db.prepare(`INSERT OR REPLACE INTO crm_link_dismissals(customer_id, candidate_id, dismissed_by, dismissed_at) VALUES (?, ?, ?, ?)`);
      ins.run(rootA, rootB, actor, nowIso);
      ins.run(rootB, rootA, actor, nowIso);
    });
    return { ok: true, customerId: rootA, candidateId: rootB };
  }

  function unlinkIdentity({ linkId, actor }) {
    const link = db.prepare(`SELECT * FROM crm_identity_links WHERE id = ?`).get(linkId);
    if (!link) throw Object.assign(new Error('Identity link not found'), { status: 404 });
    if (actor && !canUserAccessCustomer(actor, link.primary_customer_id)) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
    if (link.unlinked_at) return { ok: true, alreadyUnlinked: true, linkId };

    const nowIso = new Date().toISOString();
    withTransaction(db, () => {
      db.prepare(`UPDATE crm_identity_links SET unlinked_at = ? WHERE id = ?`).run(nowIso, linkId);

      // Lossless restore: revert any abandoned checkout's converted_order_id that pointed to a paid order
      // on the other side of the now-separated clusters.
      const sideA = resolveCluster(link.primary_customer_id).memberIds;
      const sideB = resolveCluster(link.linked_customer_id).memberIds;
      const clearCrossConverted = (abSideIds, paidSideIds) => {
        if (!abSideIds.length || !paidSideIds.length) return;
        const abPh = abSideIds.map(() => '?').join(', ');
        const paidPh = paidSideIds.map(() => '?').join(', ');
        db.prepare(`
          UPDATE scrm_orders_mirror
          SET converted_order_id = NULL, synced_at = ?
          WHERE record_kind = 'abandoned'
            AND customer_id IN (${abPh})
            AND converted_order_id IN (SELECT oms_order_id FROM scrm_orders_mirror WHERE customer_id IN (${paidPh}))
        `).run(nowIso, ...abSideIds, ...paidSideIds);
      };
      clearCrossConverted(sideA, sideB);
      clearCrossConverted(sideB, sideA);
      syncClusterTierAndStatus(link.primary_customer_id, nowIso, { allowDowngrade: true });
      syncClusterTierAndStatus(link.linked_customer_id, nowIso, { allowDowngrade: true });

      addTimeline({
        customerId: link.primary_customer_id,
        category: 'merge',
        title: '解除身份软关联',
        detail: `由 ${actor?.name || actor?.username || 'system'} 解除与 ${link.linked_customer_id} 的绑定，历史订单与记录已无损还原`,
        actor: actor?.username || 'system',
        meta: { linkId, unlinkedCustomerId: link.linked_customer_id },
        occurredAt: nowIso,
      });
    });

    onBroadcast(link.primary_customer_id, { type: 'customer:updated', customerId: link.primary_customer_id, reason: 'identity_unlinked' });
    onBroadcast(link.linked_customer_id, { type: 'customer:updated', customerId: link.linked_customer_id, reason: 'identity_unlinked' });
    return { ok: true, linkId, primaryCustomerId: link.primary_customer_id, unlinkedCustomerId: link.linked_customer_id };
  }

  /**
   * PRD SCRM-004: Storefront -> SCRM 12-item customer fingerprint ingestion (with anonymous 422 reject & 5m dedup).
   */
  function ingestStorefrontEvent({ eventId, eventType, envelope, nowIso = new Date().toISOString() }) {
    // Option A direct storefront push: abandoned checkouts & order/tracking events reuse ingestOmsEvent directly
    if (['checkout.abandoned', 'order.created', 'order.updated', 'order.lifecycle', 'tracking.updated'].includes(eventType)) {
      return ingestOmsEvent({ eventId, eventType, envelope, nowIso });
    }
    if (!['customer.identified', 'customer.revisited'].includes(eventType)) {
      throw Object.assign(new Error(`Unsupported Phase-2 storefront eventType "${eventType}"`), { status: 400, code: 'UNSUPPORTED_EVENT' });
    }
    const snap = envelope && envelope.customer;
    if (!snap || typeof snap !== 'object') {
      throw Object.assign(new Error('Missing "customer" snapshot payload'), { status: 422, code: 'MISSING_CUSTOMER' });
    }

    const store = resolveStore(snap.storeId || envelope.storeId, snap.storeDomain || envelope.storeDomain);
    if (!store.storeDomain) {
      throw Object.assign(new Error('Missing "storeDomain"'), { status: 422, code: 'MISSING_STORE_DOMAIN' });
    }

    const normPhone = normalizePhone(snap.phone);
    const normEmail = normalizeEmail(snap.email);
    const cleanStoreCid = snap.storeCustomerId ? String(snap.storeCustomerId).trim() : null;
    const knownByStoreCid = cleanStoreCid
      ? db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'store_cid' AND normalized_value = ?`).get(`${store.storeDomain}:${cleanStoreCid}`)
      : null;

    // PRD SCRM-004: Strictly reject anonymous visitors (no phone, no email, no known storeCustomerId) with HTTP 422!
    if (!normPhone && !normEmail && !knownByStoreCid) {
      throw Object.assign(new Error('Anonymous visitor without phone, email, or known storeCustomerId is rejected'), {
        status: 422,
        code: 'ANONYMOUS_VISITOR_REJECTED',
      });
    }

    // Internal staff numbers & official platform/OTP accounts are excluded from CRM customer ingestion
    if (normPhone && isExcludedPhone(normPhone, getExcludedPhones())) {
      return { ok: true, duplicate: false, ignoredExcluded: true, eventId };
    }

    const incomingUpdatedAt = toIsoUtc(snap.updatedAt || envelope.occurredAt, nowIso);
    const nowMs = parseIsoMs(nowIso) || Date.now();

    const result = withTransaction(db, () => {
      if (eventId) {
        if (db.prepare(`SELECT 1 FROM crm_processed_events WHERE event_id = ?`).get(eventId)) {
          return { ok: true, duplicate: true, eventId };
        }
        db.prepare(`INSERT INTO crm_processed_events(event_id, source, event_type, received_at) VALUES (?, 'storefront', ?, ?)`).run(
          eventId,
          eventType,
          nowIso
        );
      }

      const resolved = resolveOrUpsertCustomer({
        phone: normPhone,
        email: normEmail,
        storeId: store.storeId,
        storeDomain: store.storeDomain,
        storeCustomerId: cleanStoreCid,
        name: snap.name,
        firstName: snap.firstName,
        lastName: snap.lastName,
        birthday: snap.birthday || null,
        language: snap.language || null,
        address: snap.address || null,
        mediaBuyer: normalizeMediaBuyer(snap.mediaBuyer) || store.mediaBuyer,
        tags: snap.tags,
        nowIso,
      });

      const cid = resolved.customerId;
      const existingFp = db.prepare(`SELECT updated_at, first_visited_at, last_visited_at, dwell_seconds, followed_products_json, viewed_products_json, cart_items_json, purchased_products_json, tags_json, auto_email_funnel_json FROM crm_customer_fingerprints WHERE customer_id = ? AND store_domain = ?`).get(cid, store.storeDomain);
      const incomingFirstVisitedAt = sanitizeVisitIso(snap.firstVisitedAt);
      const incomingLastVisitedAt = sanitizeVisitIso(snap.lastVisitedAt);
      if (existingFp && !isNewerOrEqual(incomingUpdatedAt, existingFp.updated_at)) {
        const prevFirstIso = sanitizeVisitIso(existingFp.first_visited_at);
        const earlierFirstIso = pickEarlierVisitIso(prevFirstIso, incomingFirstVisitedAt);
        if (earlierFirstIso && earlierFirstIso !== prevFirstIso) {
          db.prepare(`UPDATE crm_customer_fingerprints SET first_visited_at = ?, synced_at = ? WHERE customer_id = ? AND store_domain = ?`)
            .run(earlierFirstIso, nowIso, cid, store.storeDomain);
          return { ok: true, duplicate: false, ignoredOutdated: true, backfilledFirstVisitedAt: true, customerId: cid };
        }
        return { ok: true, duplicate: false, ignoredOutdated: true, customerId: cid };
      }

      const isRevisit = eventType === 'customer.revisited';
      const pickArr = (key, col, limit) => {
        if (Array.isArray(snap[key])) {
          const next = snap[key].slice(0, limit);
          if (isRevisit && next.length === 0 && existingFp && existingFp[col] && existingFp[col] !== '[]') {
            return safeJsonParse(existingFp[col], []);
          }
          return next;
        }
        return existingFp ? safeJsonParse(existingFp[col], []) : [];
      };
      const followed = pickArr('followedProducts', 'followed_products_json', 30);
      const viewed = pickArr('viewedProducts', 'viewed_products_json', 30);
      const cart = pickArr('cartItems', 'cart_items_json', 30);
      const purchased = pickArr('purchasedProducts', 'purchased_products_json', 50);
      const fpTags = pickArr('tags', 'tags_json', 16);
      const prevDwell = Math.max(0, Number(existingFp?.dwell_seconds) || 0);
      const incomingDwell = extractDwellSeconds(snap);
      const nextDwell = Math.max(prevDwell, incomingDwell);
      const prevFunnel = existingFp ? safeJsonParse(existingFp.auto_email_funnel_json, null) : null;
      const incomingFunnel = snap.autoEmailFunnel || snap.autoEmailStatus || snap.auto_email_funnel || null;
      const nextFunnel = sanitizeAutoEmailFunnel(incomingFunnel, prevFunnel);
      const nextFirstVisitedAt = pickEarlierVisitIso(existingFp?.first_visited_at, incomingFirstVisitedAt);
      const nextLastVisitedAt = pickLaterVisitIso(existingFp?.last_visited_at, incomingLastVisitedAt);

      db.prepare(`
        INSERT INTO crm_customer_fingerprints(
          customer_id, store_id, store_domain, store_customer_id, media_buyer,
          attribution_json, first_visited_at, last_visited_at, dwell_seconds,
          followed_products_json, viewed_products_json, cart_items_json,
          purchased_products_json, tags_json, auto_email_funnel_json, updated_at, synced_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(customer_id, store_domain) DO UPDATE SET
          store_id = excluded.store_id,
          store_customer_id = COALESCE(excluded.store_customer_id, crm_customer_fingerprints.store_customer_id),
          media_buyer = CASE WHEN excluded.media_buyer != '' THEN excluded.media_buyer ELSE crm_customer_fingerprints.media_buyer END,
          attribution_json = COALESCE(excluded.attribution_json, crm_customer_fingerprints.attribution_json),
          first_visited_at = excluded.first_visited_at,
          last_visited_at = excluded.last_visited_at,
          dwell_seconds = MAX(crm_customer_fingerprints.dwell_seconds, excluded.dwell_seconds),
          followed_products_json = excluded.followed_products_json,
          viewed_products_json = excluded.viewed_products_json,
          cart_items_json = excluded.cart_items_json,
          purchased_products_json = excluded.purchased_products_json,
          tags_json = excluded.tags_json,
          auto_email_funnel_json = excluded.auto_email_funnel_json,
          updated_at = excluded.updated_at,
          synced_at = excluded.synced_at
      `).run(
        cid,
        store.storeId,
        store.storeDomain,
        cleanStoreCid,
        normalizeMediaBuyer(snap.mediaBuyer) || store.mediaBuyer || '',
        snap.attribution ? JSON.stringify(snap.attribution) : null,
        nextFirstVisitedAt,
        nextLastVisitedAt,
        nextDwell,
        JSON.stringify(followed),
        JSON.stringify(viewed),
        JSON.stringify(cart),
        JSON.stringify(purchased),
        JSON.stringify(fpTags),
        JSON.stringify(nextFunnel || {}),
        incomingUpdatedAt,
        nowIso
      );

      // 5-minute server-side defensive revisit throttle (SCRM-004 rule 2)
      const isHistSf = Boolean(envelope?.isHistoricalBackfill || snap?.isHistoricalBackfill);
      let throttledNotify = false;
      if (isHistSf) {
        throttledNotify = true;
      } else if (eventType === 'customer.revisited') {
        const th = db.prepare(`SELECT last_notified_at FROM crm_revisit_throttle WHERE customer_id = ? AND store_domain = ?`).get(cid, store.storeDomain);
        if (th && nowMs - parseIsoMs(th.last_notified_at) < REVISIT_DEDUP_MS) {
          throttledNotify = true;
        } else {
          db.prepare(`
            INSERT INTO crm_revisit_throttle(customer_id, store_domain, last_notified_at)
            VALUES (?, ?, ?)
            ON CONFLICT(customer_id, store_domain) DO UPDATE SET last_notified_at = excluded.last_notified_at
          `).run(cid, store.storeDomain, nowIso);
          addTimeline({
            customerId: cid,
            storeId: store.storeId,
            category: 'profile',
            title: `客户复访独立站 (${store.storeDomain})`,
            detail: `购物车 ${cart.length} 件 · 最近浏览 ${viewed.length} 款商品`,
            actor: 'storefront',
            occurredAt: incomingUpdatedAt,
          });
        }
      } else {
        const profileTitle = `独立站留资同步 (${store.storeDomain})`;
        const recentProfileTl = db.prepare(`
          SELECT created_at FROM crm_timeline_events
          WHERE customer_id = ? AND store_id = ? AND category = 'profile' AND title = ?
          ORDER BY created_at DESC LIMIT 1
        `).get(cid, store.storeId, profileTitle);
        const recentMs = recentProfileTl ? parseIsoMs(recentProfileTl.created_at) : 0;
        const curMs = parseIsoMs(nowIso) || Date.now();
        if (!recentMs || curMs - recentMs >= 10 * 60 * 1000) {
          addTimeline({
            customerId: cid,
            storeId: store.storeId,
            category: 'profile',
            title: profileTitle,
            detail: `${normPhone || normEmail || cleanStoreCid}`,
            actor: 'storefront',
            occurredAt: incomingUpdatedAt,
          });
        }
      }

      // Event-stream reactive tier/status auto-upgrade + direct store-routed notification
      let upgradeProposal = null;
      if (!isHistSf) {
        const matchedLeadTag = fpTags.find((t) => /^(?:v\d+_)?(?:lead_|coupon_)/i.test(String(t || '').trim())) || '';
        if (cart.length > 0 || matchedLeadTag) {
          upgradeProposal = applyReactiveEventAndNotify({
            customerId: cid,
            proposedTier: 'B',
            proposedStatus: 'organic',
            reason: cart.length > 0 ? `独立站加购 ${cart.length} 件商品` : `独立站留资/领券 (${matchedLeadTag})`,
            storeId: store.storeId,
            storeDomain: store.storeDomain,
            refKey: `sf:${store.storeDomain}:B`,
            eventKind: cart.length > 0 ? 'cart' : 'lead',
            occurredAt: incomingUpdatedAt,
          });
        } else {
          const { memberIds } = resolveCluster(cid);
          const cFps = db.prepare(`SELECT dwell_seconds, viewed_products_json FROM crm_customer_fingerprints WHERE customer_id IN (${memberIds.map(() => '?').join(', ')})`).all(...memberIds);
          if (clusterMeetsCTier(cFps)) {
            const totalDwell = cFps.reduce((s, f) => s + Math.max(0, Number(f.dwell_seconds) || 0), 0);
            const allViewed = cFps.flatMap((f) => (Array.isArray(f.viewedProducts) ? f.viewedProducts : safeJsonParse(f.viewed_products_json, [])));
            const viewedCount = countUniqueViewedProducts(allViewed);
            const mins = Math.floor(totalDwell / 60);
            const secs = totalDwell % 60;
            const durLabel = secs ? `${mins}分${secs}秒` : `${mins}分钟`;
            upgradeProposal = applyReactiveEventAndNotify({
              customerId: cid,
              proposedTier: 'C',
              proposedStatus: 'organic',
              reason: `站内停留 ${durLabel}（>10分钟）且浏览 ${viewedCount} 件商品（>3件）`,
              storeId: store.storeId,
              storeDomain: store.storeDomain,
              refKey: `sf:${store.storeDomain}:C`,
              eventKind: 'browse',
              occurredAt: incomingUpdatedAt,
            });
          }
        }
      }

      return { ok: true, duplicate: false, customerId: cid, throttledNotify, upgradeProposal };
    });

    if (!result.duplicate && !result.ignoredOutdated && !result.throttledNotify) {
      const rootCid = resolveCluster(result.customerId).rootId || result.customerId;
      onBroadcast(rootCid, { type: 'fingerprint:updated', customerId: rootCid });
      if (result.upgradeProposal?.upgraded || result.upgradeProposal?.statusUpgraded) {
        onBroadcast(rootCid, { type: 'customer:updated', customerId: rootCid, reason: 'event_stream_upgrade', tier: result.upgradeProposal.toTier });
      }
    }
    for (const item of result.upgradeProposal?.notifications || []) {
      onNotify(item.target, {
        type: 'notification:created',
        action: result.upgradeProposal.action,
        notification: item.notification,
      });
    }
    return result;
  }

  /**
   * PRD SCRM-005 & SCRM-006: Ingest standardized OrderPayload from OMS (Webhook OR Cursor Pull),
   * mirror order, and execute Automated Todo Engine.
   */
  function ingestOmsEvent({ eventId = null, eventType = 'hq.order.upserted', envelope, nowIso = new Date().toISOString() }) {
    if (eventType === 'hq.catalog.updated' || eventType === 'catalog.updated' || eventType === 'catalog.snapshot.updated') {
      if (eventId) {
        if (db.prepare(`SELECT 1 FROM crm_processed_events WHERE event_id = ?`).get(eventId)) {
          return { ok: true, duplicate: true, eventId, eventType };
        }
        db.prepare(`INSERT INTO crm_processed_events(event_id, source, event_type, received_at) VALUES (?, 'oms', ?, ?)`).run(
          eventId,
          eventType,
          nowIso
        );
      }
      return {
        ok: true,
        accepted: true,
        eventType,
        snapshotVersion: String(envelope?.snapshotVersion || ''),
        triggerCatalogSync: true,
      };
    }
    const rawOrder = envelope && envelope.order ? envelope.order : envelope;
    if (!rawOrder || typeof rawOrder !== 'object') {
      throw Object.assign(new Error('Invalid OrderPayload'), { status: 422 });
    }
    const storeKeyForId = String(rawOrder.storeId || envelope?.storeId || normalizeDomain(rawOrder.storeDomain || envelope?.storeDomain || '') || 'hq').trim();
    const fallbackKey = String(rawOrder.externalOrderId || rawOrder.checkoutId || rawOrder.orderNumber || '').trim();
    const derivedId = String(rawOrder.id || (fallbackKey ? `${storeKeyForId}:${fallbackKey}` : '')).trim();
    if (!derivedId) {
      throw Object.assign(new Error('Invalid OrderPayload (missing order.id / externalOrderId / checkoutId / orderNumber)'), { status: 422 });
    }
    const rawStatus = String(rawOrder.orderStatus || rawOrder.status || '').trim().toLowerCase();
    const isRecoveredStatus = rawStatus === 'recovered';
    const isAbandonedEvt = eventType === 'checkout.abandoned' || eventType === 'checkout.recovered';
    const normOrderStatus = (rawStatus === 'trash' || rawStatus === 'deleted')
      ? 'cancelled'
      : (rawOrder.orderStatus || (isRecoveredStatus ? 'abandoned' : (isAbandonedEvt ? 'abandoned' : 'pending_payment')));
    const order = {
      ...rawOrder,
      id: derivedId,
      orderStatus: normOrderStatus,
      recordKind: rawOrder.recordKind || (isAbandonedEvt || normOrderStatus === 'abandoned' || isRecoveredStatus ? 'abandoned' : 'order'),
      amount: rawOrder.amount ?? rawOrder.totalAmount ?? '0.00',
    };

    const store = resolveStore(order.storeId || envelope?.storeId, order.storeDomain || envelope?.storeDomain);
    const custIdInfo = order.customerIdentity || {};
    const incomingPhone = normalizePhone(custIdInfo.phone || order.shippingAddress?.phone);
    const incomingEmail = normalizeEmail(custIdInfo.email);
    const cleanStoreCid = custIdInfo.storeCustomerId ? String(custIdInfo.storeCustomerId).trim() : null;
    const incomingName = String(custIdInfo.name || order.shippingAddress?.name || '').trim();
    const recordKind = order.recordKind || (order.orderStatus === 'abandoned' ? 'abandoned' : 'order');
    const ordNum = String(order.orderNumber || order.externalOrderId || order.checkoutId || order.id);
    const ordNumKey = normalizeOrderNumberKey(ordNum);
    const changeSeq = Number(order.changeSeq || envelope?.changeSeq || 0);
    const hasIdentity = Boolean(incomingPhone || incomingEmail || cleanStoreCid);
    const isPaidReal = isRealPaidOrderRow({ ...order, recordKind });

    // Skip non-paid internal staff / official Meta checkout tests so they never pollute CRM abandoned counts
    if (incomingPhone && !isPaidReal && isExcludedPhone(incomingPhone, getExcludedPhones())) {
      return { ok: true, duplicate: false, ignoredExcluded: true, omsOrderId: order.id };
    }
    const isHistoricalBackfill = Boolean(envelope?.isHistoricalBackfill || order.isHistoricalBackfill);
    const incomingUpdatedAt = toIsoUtc(order.updatedAt || envelope?.occurredAt, nowIso);
    const nowMs = parseIsoMs(nowIso) || Date.now();

    const persistChangeSeq = () => {
      if (changeSeq > 0) {
        const curRow = db.prepare(`SELECT value FROM crm_sync_state WHERE key = 'last_oms_cursor'`).get();
        const prevSeq = curRow ? Number(curRow.value) || 0 : 0;
        if (changeSeq > prevSeq) {
          db.prepare(`
            INSERT INTO crm_sync_state(key, value, updated_at) VALUES ('last_oms_cursor', ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
          `).run(String(changeSeq), nowIso);
        }
      }
    };

    const outcome = withTransaction(db, () => {
      if (eventId) {
        if (db.prepare(`SELECT 1 FROM crm_processed_events WHERE event_id = ?`).get(eventId)) {
          return { ok: true, duplicate: true, eventId };
        }
        db.prepare(`INSERT INTO crm_processed_events(event_id, source, event_type, received_at) VALUES (?, 'oms', ?, ?)`).run(
          eventId,
          eventType,
          nowIso
        );
      }

      // Inspect existing order BEFORE resolving/creating a customer so outdated events and repeat updates on
      // anonymous external PayPal payment-link orders never spawn duplicate cust_xxxx ghost customers!
      let existing = db.prepare(`SELECT * FROM scrm_orders_mirror WHERE oms_order_id = ?`).get(order.id);
      let matchedByOrderNumber = false;
      if (
        !existing &&
        recordKind === 'order' &&
        (order.orderRelationType || 'normal') !== 'reship' &&
        isCanonicalOrderNumberKey(ordNumKey)
      ) {
        const canonRows = db.prepare(`
          SELECT * FROM scrm_orders_mirror
          WHERE record_kind = 'order'
            AND COALESCE(order_relation_type, 'normal') <> 'reship'
            AND order_number_key = ?
            AND oms_order_id NOT LIKE 'manual_%'
        `).all(ordNumKey);
        if (canonRows.length > 0) {
          const matchedCids = new Set();
          if (incomingPhone) {
            for (const r of db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'phone' AND normalized_value = ?`).all(incomingPhone)) {
              matchedCids.add(resolveCluster(r.customer_id).rootId);
            }
          }
          if (incomingEmail) {
            for (const r of findEmailIdentityMatches(db, incomingEmail)) {
              matchedCids.add(resolveCluster(r.customer_id).rootId);
            }
          }
          const incTail = extractOrderNumericTail(order.externalOrderId, order.id);
          const incPlacedMs = parseIsoMs(order.placedAt || order.paidAt || incomingUpdatedAt) || 0;
          const incAmt = Number(order.amount || 0);
          const eligible = canonRows.filter((cand) => {
            if (!hasIdentity) return true;
            const candRoot = resolveCluster(cand.customer_id).rootId;
            if (matchedCids.has(candRoot)) return true;
            const candCust = db.prepare(`SELECT id, name, primary_phone, primary_email FROM crm_customers WHERE id = ?`).get(cand.customer_id);
            if (candCust && ((!candCust.primary_phone && !candCust.primary_email) || isAnonymousPlaceholderName(candCust.name, candCust.id))) {
              return true;
            }
            const candTail = extractOrderNumericTail(cand.external_order_id, cand.oms_order_id);
            if (incTail && candTail && incTail === candTail) return true;
            const candPlacedMs = parseIsoMs(cand.placed_at || cand.paid_at || cand.synced_at) || 0;
            const within72h = Boolean(incPlacedMs && candPlacedMs && Math.abs(incPlacedMs - candPlacedMs) <= 72 * 3600 * 1000);
            if (within72h && incAmt > 0 && Math.abs(Number(cand.amount || 0) - incAmt) < 0.01) return true;
            return false;
          });
          if (eligible.length > 0) {
            const scoreRow = (r) => (
              (isRealPaidOrderRow(r) ? 10000 : 0) +
              (String(r.order_status || '').toLowerCase() !== 'cancelled' ? 2000 : 0) +
              (getStoreSpecificity(r.store_id) * 500) +
              (isVirtualShadowOrderKey(r.external_order_id, r.oms_order_id) ? 0 : 300) +
              (Number(r.amount || 0) > 0 ? 200 : 0) +
              (r.pricing_json && r.pricing_json.length > 2 ? 100 : 0) +
              (getFulfillmentProgressRank(r.fulfillment_status) * 20) +
              (r.items_json && r.items_json.length > 2 ? 10 : 0)
            );
            eligible.sort((a, b) => scoreRow(b) - scoreRow(a) || (parseIsoMs(a.synced_at) || 0) - (parseIsoMs(b.synced_at) || 0));
            existing = eligible[0];
            matchedByOrderNumber = true;
            order.id = existing.oms_order_id;
          }
        }
      }

      const incomingFulfillRaw = order.fulfillmentStatus || 'unfulfilled';
      const existingFulfillRank = existing ? getFulfillmentProgressRank(existing.fulfillment_status) : -1;
      const incomingFulfillRank = getFulfillmentProgressRank(incomingFulfillRaw);
      const existingStoreSpec = existing ? getStoreSpecificity(existing.store_id) : -1;
      const incomingStoreSpec = getStoreSpecificity(store.storeId);
      const existingIsPaidReal = Boolean(existing && isRealPaidOrderRow(existing));
      const crossKeyPromotesRealInfo = Boolean(
        matchedByOrderNumber && existing && (
          (!existingIsPaidReal && isPaidReal) ||
          (incomingStoreSpec > existingStoreSpec && isPaidReal) ||
          (incomingFulfillRank > existingFulfillRank && String(order.orderStatus || '').toLowerCase() !== 'cancelled') ||
          (Number(existing.amount || 0) <= 0 && Number(order.amount || 0) > 0)
        )
      );
      if (existing && !isNewerOrEqual(incomingUpdatedAt, existing.updated_at) && !crossKeyPromotesRealInfo) {
        return {
          ok: true,
          duplicate: false,
          ignoredOutdated: true,
          ...(matchedByOrderNumber ? { mergedByOrderNumber: true } : {}),
          customerId: existing.customer_id,
          omsOrderId: existing.oms_order_id,
        };
      }

      // Guard against unpaid/cancelled $0 anonymous external PayPal payment-link stubs (no phone/email/storeCid).
      if (!hasIdentity && !isPaidReal && recordKind !== 'abandoned') {
        persistChangeSeq();
        if (!existing) {
          return { ok: true, duplicate: false, ignoredAnonymousStub: true, omsOrderId: order.id, changeSeq };
        }
        if (!isRealPaidOrderRow(existing) && Number(order.amount || 0) <= 0 && Number(existing.amount || 0) <= 0) {
          db.prepare(`DELETE FROM scrm_orders_mirror WHERE oms_order_id = ?`).run(order.id);
          reclaimEmptyAnonymousShell(existing.customer_id, '', nowIso);
          return { ok: true, duplicate: false, ignoredAnonymousStub: true, cleanedStub: true, omsOrderId: order.id, changeSeq };
        }
      }

      // On cross-key canonical order-number merge, protect real store ownership from generic fallback mirrors (v2 / s0001)
      // and protect real paid status, amount, rich items, and fulfillment progress from stale/virtual shadow rows.
      const keepExistingStore = Boolean(
        matchedByOrderNumber && existing && existingIsPaidReal && (
          existingStoreSpec > incomingStoreSpec ||
          (existingStoreSpec === incomingStoreSpec && isVirtualShadowOrderKey(order.externalOrderId, derivedId) && !isVirtualShadowOrderKey(existing.external_order_id, existing.oms_order_id))
        )
      );
      const effectiveStore = keepExistingStore
        ? resolveStore(existing.store_id, existing.store_domain)
        : store;
      const effectiveMediaBuyer = keepExistingStore
        ? (existing.media_buyer || effectiveStore.mediaBuyer || '')
        : (normalizeMediaBuyer(order.mediaBuyer) || effectiveStore.mediaBuyer || existing?.media_buyer || '');
      const effectiveOrderStatus = (
        matchedByOrderNumber &&
        existingIsPaidReal &&
        String(order.orderStatus || '').toLowerCase() === 'cancelled' &&
        (incomingStoreSpec < existingStoreSpec || isVirtualShadowOrderKey(order.externalOrderId, derivedId))
      )
        ? existing.order_status
        : (order.orderStatus || 'pending_payment');
      let effectiveAmount = (
        matchedByOrderNumber &&
        Number(existing?.amount || 0) > 0 &&
        Number(order.amount || 0) <= 0
      )
        ? String(existing.amount)
        : String(order.amount || '0.00');
      const effectiveUpdatedAt = (
        existing && !isNewerOrEqual(incomingUpdatedAt, existing.updated_at)
      )
        ? existing.updated_at
        : incomingUpdatedAt;

      let cid = '';
      if (!hasIdentity && existing?.customer_id) {
        // Keep anonymous external payment-link order pinned to its existing record on tracking/status updates
        // so manual links, notes, and tags attached by the agent are never orphaned.
        cid = existing.customer_id;
        if (incomingName) {
          const exCust = db.prepare(`SELECT id, name FROM crm_customers WHERE id = ?`).get(cid);
          if (exCust && isAnonymousPlaceholderName(exCust.name, exCust.id)) {
            db.prepare(`UPDATE crm_customers SET name = ?, updated_at = ? WHERE id = ?`).run(incomingName, nowIso, cid);
          }
        }
        if (effectiveStore.storeDomain) {
          db.prepare(`
            INSERT INTO crm_store_touchpoints(customer_id, store_id, store_domain, media_buyer, store_customer_id, first_seen_at, last_seen_at)
            VALUES (?, ?, ?, ?, NULL, ?, ?)
            ON CONFLICT(customer_id, store_id) DO UPDATE SET
              media_buyer = CASE WHEN excluded.media_buyer != '' THEN excluded.media_buyer ELSE crm_store_touchpoints.media_buyer END,
              last_seen_at = excluded.last_seen_at
          `).run(cid, effectiveStore.storeId, effectiveStore.storeDomain, effectiveMediaBuyer, nowIso, nowIso);
        }
      } else {
        const resolved = resolveOrUpsertCustomer({
          phone: custIdInfo.phone || order.shippingAddress?.phone,
          email: custIdInfo.email,
          storeId: effectiveStore.storeId,
          storeDomain: effectiveStore.storeDomain,
          storeCustomerId: cleanStoreCid,
          name: incomingName || (!hasIdentity && isPaidReal ? `${ANON_PAID_NAME_PREFIX}${ordNum}` : ''),
          address: order.shippingAddress || null,
          mediaBuyer: effectiveMediaBuyer,
          preferIncomingEmail: Boolean(isPaidReal),
          nowIso,
        });
        cid = resolved.customerId;
      }

      const prevFulfillment = existing ? existing.fulfillment_status : null;
      const rawNextFulfillment = order.fulfillmentStatus || existing?.fulfillment_status || 'unfulfilled';
      const nextFulfillment = (
        matchedByOrderNumber &&
        existing &&
        effectiveOrderStatus !== 'cancelled' &&
        getFulfillmentProgressRank(existing.fulfillment_status) > getFulfillmentProgressRank(rawNextFulfillment)
      )
        ? existing.fulfillment_status
        : rawNextFulfillment;
      const existingShipments = existing ? safeJsonParse(existing.shipments_json, []) : [];
      const mergedShipments = mergeShipmentsPreservingHistory(existingShipments, order.shipments, {
        keepExistingWhenEmpty: effectiveOrderStatus !== 'cancelled',
        preventStatusRegression: matchedByOrderNumber && effectiveOrderStatus !== 'cancelled',
      });
      const existingItems = existing ? safeJsonParse(existing.items_json, []) : [];
      const incomingItems = Array.isArray(order.items) ? order.items : [];
      let effectiveItems = (
        matchedByOrderNumber &&
        existingItems.length > 0 &&
        scoreItemsRichness(existingItems) >= scoreItemsRichness(incomingItems)
      )
        ? existingItems
        : (incomingItems.length > 0 ? incomingItems : existingItems);
      const isAbandonedRecord = recordKind === 'abandoned' || effectiveOrderStatus === 'abandoned';
      let amountEstimatedOnIngest = false;
      if (isAbandonedRecord && Number(effectiveAmount || 0) <= 0 && effectiveItems.length > 0) {
        const enrichedAb = enrichZeroAmountAbandonedOrder(effectiveAmount, effectiveItems, true, { proxyImages: false });
        if (enrichedAb.amountEstimated) {
          effectiveAmount = enrichedAb.amount;
          effectiveItems = enrichedAb.items;
          amountEstimatedOnIngest = true;
        }
      }
      const effectiveRelationType = (
        matchedByOrderNumber &&
        existing &&
        String(existing.order_relation_type || 'normal') === 'normal' &&
        String(order.orderRelationType || 'normal') === 'chat_sale'
      )
        ? 'normal'
        : (order.orderRelationType || existing?.order_relation_type || 'normal');
      const snapCluster = resolveCluster(cid);
      const prevRootId = existing?.customer_id ? resolveCluster(existing.customer_id).rootId : '';
      const reassignedCluster = Boolean(prevRootId && snapCluster.rootId && prevRootId !== snapCluster.rootId);
      const snapMembers = snapCluster.memberIds.length
        ? db.prepare(`SELECT id, tier FROM crm_customers WHERE id IN (${snapCluster.memberIds.map(() => '?').join(', ')})`).all(...snapCluster.memberIds)
        : [];
      const snapRoot = snapMembers.find((m) => m.id === snapCluster.rootId) || snapMembers[0];
      const tierSnapshot = (!reassignedCluster && existing?.order_tier_snapshot)
        ? existing.order_tier_snapshot
        : getClusterTier(snapRoot, snapMembers);

      // Bidirectional recovery Case B: if a delayed checkout.abandoned arrives AFTER the buyer already paid
      // on the same store (within [-5m, +14d] or matching checkoutId), mark converted_order_id immediately
      // so we never raise a spurious abandoned card, todo, or bell notification.
      let normConvertedId = String(order.convertedOrderId || existing?.converted_order_id || '').trim() || null;
      if (recordKind === 'abandoned' && !normConvertedId && snapCluster.memberIds.length) {
        const phC = snapCluster.memberIds.map(() => '?').join(', ');
        const abMs = parseIsoMs(order.placedAt || incomingUpdatedAt);
        const existingPaid = db.prepare(`
          SELECT oms_order_id, checkout_id, paid_at, placed_at, synced_at
          FROM scrm_orders_mirror
          WHERE customer_id IN (${phC}) AND store_id = ? AND record_kind = 'order'
            AND order_status IN ('paid', 'partially_refunded')
            AND COALESCE(order_relation_type, 'normal') <> 'reship'
            AND CAST(amount AS REAL) > 0
          ORDER BY COALESCE(paid_at, placed_at, synced_at) ASC
        `).all(...snapCluster.memberIds, store.storeId);
        const matchedPaid = existingPaid.find((p) => {
          if (order.checkoutId && p.checkout_id && p.checkout_id === order.checkoutId) return true;
          const pMs = parseIsoMs(p.paid_at || p.placed_at || p.synced_at);
          if (!abMs || !pMs) return false;
          return pMs >= abMs - ABANDONED_CLOCK_SKEW_MS && (pMs - abMs) <= FOURTEEN_DAYS_MS;
        });
        if (matchedPaid) normConvertedId = matchedPaid.oms_order_id;
      }

      const prevRecoveryMeta = existing
        ? sanitizeRecoveryMailMeta({
            ...safeJsonParse(existing.recovery_mail_meta_json, {}),
            status: existing.recovery_mail_status || undefined,
            stage: existing.recovery_mail_stage || undefined,
            lastSentAt: existing.recovery_mail_sent_at || undefined,
            clickedAt: existing.recovery_mail_clicked_at || undefined,
          })
        : null;
      const incomingRecoveryRaw =
        order.recoveryMail ||
        order.recovery_mail ||
        order.autoEmailRecovery ||
        (order.recoveryStatus !== undefined || order.recoveryStage !== undefined || order.recovery_status !== undefined || order.recovery_stage !== undefined
          ? {
              status: order.recoveryStatus ?? order.recovery_status,
              stage: order.recoveryStage ?? order.recovery_stage,
              sent1At: order.recoverySent1At ?? order.sent1At ?? order.sent1_ms,
              sent2At: order.recoverySent2At ?? order.sent2At ?? order.sent2_ms,
              sent3At: order.recoverySent3At ?? order.sent3At ?? order.sent3_ms,
              lastSentAt: order.recoveryLastSentAt ?? order.lastSentAt ?? order.last_sent_ms,
              clickedAt: order.recoveryClickedAt ?? order.clickedAt ?? order.clicked_ms,
              paidAt: order.recoveryPaidAt ?? order.paidAt ?? order.paid_ms,
            }
          : null);
      const nextRecoveryMeta = sanitizeRecoveryMailMeta(incomingRecoveryRaw, prevRecoveryMeta);
      const prevPricing = existing ? safeJsonParse(existing.pricing_json, {}) : {};
      const rawPricing = (order.pricing && typeof order.pricing === 'object') ? order.pricing : {};
      const pickMoney = (...vals) => {
        for (const v of vals) {
          if (v === undefined || v === null || v === '') continue;
          const n = Number(v);
          if (Number.isFinite(n)) return n.toFixed(2);
        }
        return null;
      };
      const nextPricing = { ...(prevPricing && typeof prevPricing === 'object' ? prevPricing : {}) };
      const pSub = pickMoney(rawPricing.subtotal, rawPricing.itemsSubtotal, order.subtotal, order.itemsSubtotal, order.subtotalAmount);
      const pShip = pickMoney(rawPricing.shippingFee, rawPricing.shipping, rawPricing.shippingAmount, order.shippingFee, order.shippingTotal, order.shippingAmount);
      const pProt = pickMoney(rawPricing.protectionFee, rawPricing.shippingProtection, rawPricing.insuranceFee, order.protectionFee, order.shippingProtection, order.insuranceFee);
      const pDisc = pickMoney(rawPricing.discount, rawPricing.discountAmount, order.discount, order.discountTotal, order.discountAmount);
      const pTax = pickMoney(rawPricing.tax, rawPricing.taxAmount, order.tax, order.taxTotal, order.taxAmount);
      if (pSub !== null) nextPricing.subtotal = pSub;
      if (pShip !== null) nextPricing.shippingFee = pShip;
      if (pProt !== null) nextPricing.protectionFee = pProt;
      if (pDisc !== null) nextPricing.discount = pDisc;
      if (pTax !== null) nextPricing.tax = pTax;
      const pShipMethod = String(rawPricing.shippingMethod ?? order.shippingMethod ?? order.shippingMethodName ?? '').trim();
      if (pShipMethod) nextPricing.shippingMethod = pShipMethod.slice(0, 160);
      const pShipDetail = String(rawPricing.shippingDetail ?? order.shippingDetail ?? '').trim();
      if (pShipDetail) nextPricing.shippingDetail = pShipDetail.slice(0, 240);
      const pProtLabel = String(rawPricing.protectionLabel ?? order.protectionLabel ?? '').trim();
      if (pProtLabel) nextPricing.protectionLabel = pProtLabel.slice(0, 120);
      const pCoupons = Array.isArray(rawPricing.couponCodes)
        ? rawPricing.couponCodes
        : (Array.isArray(order.couponCodes) ? order.couponCodes : (order.couponCode ? [order.couponCode] : null));
      if (pCoupons && pCoupons.length) {
        nextPricing.couponCodes = Array.from(new Set(pCoupons.map((x) => String(x || '').trim()).filter(Boolean))).slice(0, 10);
      }
      if (Array.isArray(rawPricing.fees) && rawPricing.fees.length) {
        nextPricing.fees = rawPricing.fees.slice(0, 10).map((f) => ({
          label: String(f?.label || f?.name || '').trim().slice(0, 100),
          amount: pickMoney(f?.amount, f?.total) ?? '0.00',
        })).filter((f) => f.label);
      }
      if (amountEstimatedOnIngest) {
        nextPricing.amountEstimated = true;
      } else if (Number(effectiveAmount || 0) > 0 && nextPricing.amountEstimated) {
        delete nextPricing.amountEstimated;
      }
      const nextPricingJson = JSON.stringify(nextPricing);

      db.prepare(`
        INSERT INTO scrm_orders_mirror(
          oms_order_id, customer_id, record_kind, store_id, store_domain,
          external_order_id, checkout_id, checkout_url, order_number, order_number_key,
          order_relation_type, parent_order_number, parent_order_id, converted_order_id,
          order_status, fulfillment_status, amount, refunded_amount, currency,
          payment_method, media_buyer, placed_at, paid_at, shipped_at, delivered_at,
          items_json, pricing_json, shipments_json, related_child_orders_json, shipping_address_json,
          note, order_tier_snapshot, recovery_mail_status, recovery_mail_stage,
          recovery_mail_sent_at, recovery_mail_clicked_at, recovery_mail_meta_json,
          is_historical_backfill, change_seq, updated_at, synced_at
        ) VALUES (
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?
        )
        ON CONFLICT(oms_order_id) DO UPDATE SET
          customer_id = excluded.customer_id,
          record_kind = excluded.record_kind,
          store_id = excluded.store_id,
          store_domain = excluded.store_domain,
          checkout_id = COALESCE(excluded.checkout_id, scrm_orders_mirror.checkout_id),
          checkout_url = COALESCE(excluded.checkout_url, scrm_orders_mirror.checkout_url),
          order_number = excluded.order_number,
          order_number_key = excluded.order_number_key,
          order_relation_type = excluded.order_relation_type,
          parent_order_number = excluded.parent_order_number,
          parent_order_id = excluded.parent_order_id,
          converted_order_id = COALESCE(excluded.converted_order_id, scrm_orders_mirror.converted_order_id),
          order_status = excluded.order_status,
          fulfillment_status = excluded.fulfillment_status,
          amount = excluded.amount,
          refunded_amount = excluded.refunded_amount,
          currency = excluded.currency,
          payment_method = excluded.payment_method,
          media_buyer = excluded.media_buyer,
          placed_at = COALESCE(excluded.placed_at, scrm_orders_mirror.placed_at),
          paid_at = COALESCE(excluded.paid_at, scrm_orders_mirror.paid_at),
          shipped_at = COALESCE(excluded.shipped_at, scrm_orders_mirror.shipped_at),
          delivered_at = COALESCE(excluded.delivered_at, scrm_orders_mirror.delivered_at),
          items_json = CASE WHEN excluded.items_json <> '[]' THEN excluded.items_json ELSE scrm_orders_mirror.items_json END,
          pricing_json = CASE WHEN excluded.pricing_json <> '{}' THEN excluded.pricing_json ELSE scrm_orders_mirror.pricing_json END,
          shipments_json = excluded.shipments_json,
          related_child_orders_json = excluded.related_child_orders_json,
          shipping_address_json = COALESCE(excluded.shipping_address_json, scrm_orders_mirror.shipping_address_json),
          note = excluded.note,
          order_tier_snapshot = CASE WHEN scrm_orders_mirror.customer_id <> excluded.customer_id THEN excluded.order_tier_snapshot ELSE COALESCE(NULLIF(scrm_orders_mirror.order_tier_snapshot, ''), excluded.order_tier_snapshot) END,
          recovery_mail_status = CASE WHEN excluded.recovery_mail_status <> '' THEN excluded.recovery_mail_status ELSE scrm_orders_mirror.recovery_mail_status END,
          recovery_mail_stage = MAX(scrm_orders_mirror.recovery_mail_stage, excluded.recovery_mail_stage),
          recovery_mail_sent_at = COALESCE(excluded.recovery_mail_sent_at, scrm_orders_mirror.recovery_mail_sent_at),
          recovery_mail_clicked_at = COALESCE(excluded.recovery_mail_clicked_at, scrm_orders_mirror.recovery_mail_clicked_at),
          recovery_mail_meta_json = CASE WHEN excluded.recovery_mail_meta_json <> '{}' THEN excluded.recovery_mail_meta_json ELSE scrm_orders_mirror.recovery_mail_meta_json END,
          is_historical_backfill = excluded.is_historical_backfill,
          change_seq = MAX(scrm_orders_mirror.change_seq, excluded.change_seq),
          updated_at = excluded.updated_at,
          synced_at = excluded.synced_at
      `).run(
        order.id,
        cid,
        recordKind,
        effectiveStore.storeId,
        effectiveStore.storeDomain,
        keepExistingStore ? (existing.external_order_id || order.externalOrderId || null) : (order.externalOrderId || existing?.external_order_id || null),
        order.checkoutId || null,
        order.checkoutUrl || null,
        ordNum,
        ordNumKey,
        effectiveRelationType,
        order.parentOrderNumber || null,
        order.parentOrderId || null,
        normConvertedId,
        effectiveOrderStatus,
        nextFulfillment,
        effectiveAmount,
        String(order.refundedAmount || existing?.refunded_amount || '0.00'),
        String(order.currency || existing?.currency || 'USD'),
        String(order.paymentMethod || existing?.payment_method || ''),
        effectiveMediaBuyer,
        order.placedAt || null,
        order.paidAt || null,
        order.shippedAt || null,
        order.deliveredAt || null,
        JSON.stringify(effectiveItems),
        nextPricingJson,
        JSON.stringify(mergedShipments),
        JSON.stringify(Array.isArray(order.relatedChildOrders) ? order.relatedChildOrders : []),
        order.shippingAddress ? JSON.stringify(order.shippingAddress) : null,
        String(order.note || existing?.note || ''),
        tierSnapshot,
        nextRecoveryMeta?.status || '',
        nextRecoveryMeta?.stage || 0,
        nextRecoveryMeta?.lastSentAt || null,
        nextRecoveryMeta?.clickedAt || null,
        JSON.stringify(nextRecoveryMeta || {}),
        isHistoricalBackfill ? 1 : 0,
        changeSeq,
        effectiveUpdatedAt,
        nowIso
      );

      // Reclaim temporary empty ghost/placeholder shell when an order moves onto a real identified customer
      // (both unlinked shells and shells already soft-linked into the same customer cluster).
      const reclaimedShell = Boolean(
        existing?.customer_id &&
        existing.customer_id !== cid &&
        reclaimEmptyAnonymousShell(existing.customer_id, snapCluster.rootId, nowIso)
      );

      // Persist monotonic OMS cursor
      persistChangeSeq();

      // -----------------------------------------------------------------------
      // PRD SCRM-006: Automated Todo Engine (Single-Point Store Owner Assignment)
      // -----------------------------------------------------------------------
      const waFollowSitesForStore = isPublicStandardStoreId(effectiveStore.storeId) ? resolveActiveWaFollowupSites(cid) : [];
      const assignedSite = waFollowSitesForStore[0] || effectiveStore.assignedSite || effectiveStore.mediaBuyer || '';
      const occurredMs = parseIsoMs(order.placedAt || incomingUpdatedAt) || nowMs;
      const olderThan14d = nowMs - occurredMs > FOURTEEN_DAYS_MS;
      const todosChanged = [];

      // Bidirectional recovery Case A: any real paid order backfills converted_order_id on matching
      // abandoned mirror rows for the same customer cluster + store (even on historical/delayed sync).
      if (isRealPaidOrderRow({ ...order, orderStatus: effectiveOrderStatus, amount: effectiveAmount, recordKind }) && snapCluster.memberIds.length) {
        const phR = snapCluster.memberIds.map(() => '?').join(', ');
        const paidMsR = parseIsoMs(order.paidAt || order.placedAt || incomingUpdatedAt) || nowMs;
        const openMirrorAb = db.prepare(`
          SELECT oms_order_id, checkout_id, placed_at, synced_at
          FROM scrm_orders_mirror
          WHERE customer_id IN (${phR}) AND store_id = ? AND record_kind = 'abandoned'
            AND (converted_order_id IS NULL OR converted_order_id = '')
        `).all(...snapCluster.memberIds, effectiveStore.storeId);
        for (const ab of openMirrorAb) {
          const exactChk = Boolean(order.checkoutId && ab.checkout_id && ab.checkout_id === order.checkoutId);
          const abMsR = parseIsoMs(ab.placed_at || ab.synced_at);
          const inWindow = Boolean(abMsR && paidMsR >= abMsR - ABANDONED_CLOCK_SKEW_MS && (paidMsR - abMsR) <= FOURTEEN_DAYS_MS);
          if (exactChk || inWindow) {
            db.prepare(`
              UPDATE scrm_orders_mirror
              SET converted_order_id = ?, synced_at = ?
              WHERE oms_order_id = ? AND (converted_order_id IS NULL OR converted_order_id = '')
            `).run(order.id, nowIso, ab.oms_order_id);
          }
        }
      }

      // Case C: explicit or auto-matched convertedOrderId on checkout.abandoned resolves any open todo for it.
      if (recordKind === 'abandoned' && normConvertedId) {
        const resolvedRows = db.prepare(`
          SELECT id FROM crm_todos
          WHERE ref_order_id = ? AND kind = 'abandoned_checkout' AND status IN ('pending_cooldown', 'active')
        `).all(order.id);
        for (const t of resolvedRows) {
          db.prepare(`
            UPDATE crm_todos
            SET status = 'auto_resolved_by_payment', resolved_at = ?, resolved_reason = ?, updated_at = ?
            WHERE id = ?
          `).run(nowIso, `Recovered order ${normConvertedId}`, nowIso, t.id);
          todosChanged.push({ id: t.id, action: 'auto_resolved_by_payment' });
        }
      }

      if (!isHistoricalBackfill && !olderThan14d) {
        // Rule 1A: Abandoned checkout -> 25-minute persisted cooldown timer (silent until due)
        // Coalesce repeated abandoned carts from the same customer cluster on the same store into 1 open todo.
        if (order.orderStatus === 'abandoned' && !normConvertedId) {
          const existingTodo = db.prepare(`
            SELECT id, status, title, detail_json FROM crm_todos
            WHERE kind = 'abandoned_checkout' AND ref_order_id = ?
              AND status IN ('pending_cooldown', 'active', 'auto_resolved_by_payment')
            LIMIT 1
          `).get(order.id);
          const nextTitle = `弃单待催付 · ${ordNum} ($${effectiveAmount || '0.00'})`;
          const nextDetail = JSON.stringify({
            orderNumber: ordNum,
            amount: effectiveAmount || '0.00',
            ...(amountEstimatedOnIngest ? { amountEstimated: true } : {}),
            checkoutUrl: order.checkoutUrl || null,
            storeDomain: store.storeDomain,
          });
          if (existingTodo) {
            if (
              (existingTodo.status === 'pending_cooldown' || existingTodo.status === 'active') &&
              Number(effectiveAmount || 0) > 0 &&
              /\(\$0(?:\.00)?\)/.test(String(existingTodo.title || ''))
            ) {
              db.prepare(`UPDATE crm_todos SET title = ?, detail_json = ?, updated_at = ? WHERE id = ?`)
                .run(nextTitle, nextDetail, nowIso, existingTodo.id);
              todosChanged.push({ id: existingTodo.id, action: 'amount_enriched' });
            }
          } else {
            const { memberIds } = resolveCluster(cid);
            const ph = memberIds.map(() => '?').join(', ');
            const openClusterTodo = db.prepare(`
              SELECT id FROM crm_todos
              WHERE kind = 'abandoned_checkout'
                AND customer_id IN (${ph}) AND store_id = ?
                AND status IN ('pending_cooldown', 'active')
              ORDER BY created_at DESC LIMIT 1
            `).get(...memberIds, store.storeId);
            if (openClusterTodo) {
              db.prepare(`
                UPDATE crm_todos
                SET ref_order_id = ?, ref_checkout_id = ?, title = ?, detail_json = ?, updated_at = ?
                WHERE id = ?
              `).run(order.id, order.checkoutId || null, nextTitle, nextDetail, nowIso, openClusterTodo.id);
              todosChanged.push({ id: openClusterTodo.id, action: 'coalesced_open' });
            } else {
              const dueAt = new Date(occurredMs + abandonedCooldownMs).toISOString();
              const isAlreadyDue = parseIsoMs(dueAt) <= nowMs;
              const todoId = `todo_${crypto.randomUUID().replace(/-/g, '')}`;
              db.prepare(`
                INSERT INTO crm_todos(
                  id, customer_id, store_id, assigned_site, kind, status, priority, badge,
                  ref_order_id, ref_checkout_id, due_at, activated_at, title, detail_json, created_at, updated_at
                ) VALUES (?, ?, ?, ?, 'abandoned_checkout', ?, 'high', '弃单待催付', ?, ?, ?, ?, ?, ?, ?, ?)
              `).run(
                todoId,
                cid,
                store.storeId,
                assignedSite,
                isAlreadyDue ? 'active' : 'pending_cooldown',
                order.id,
                order.checkoutId || null,
                dueAt,
                isAlreadyDue ? nowIso : null,
                nextTitle,
                nextDetail,
                nowIso,
                nowIso
              );
              todosChanged.push({ id: todoId, action: isAlreadyDue ? 'activated' : 'cooldown_scheduled' });
            }
          }
        }

        // Rule 1B: Normal PAID order auto-resolves pending/active abandoned todos!
        // IRON RULE: $0 reship (orderRelationType === 'reship') MUST NEVER clear abandoned checkout todos!
        // TIME GUARD: fallback (customer_id, store_id) matching only clears abandoned todos placed on or before
        // the paid order (+5m clock skew tolerance), so historical/delayed catch-up orders never clear newer carts.
        if (effectiveOrderStatus === 'paid' && effectiveRelationType !== 'reship') {
          const { memberIds } = resolveCluster(cid);
          const ph = memberIds.map(() => '?').join(', ');
          const paidMs = parseIsoMs(order.paidAt || order.placedAt || incomingUpdatedAt) || nowMs;
          const CLOCK_SKEW_MS = 5 * 60 * 1000;
          const candidates = order.checkoutId
            ? db.prepare(`
                SELECT t.id, t.ref_checkout_id, t.created_at, o.placed_at AS ab_placed_at
                FROM crm_todos t
                LEFT JOIN scrm_orders_mirror o ON o.oms_order_id = t.ref_order_id
                WHERE t.kind = 'abandoned_checkout' AND t.status IN ('pending_cooldown', 'active')
                  AND (t.ref_checkout_id = ? OR (t.customer_id IN (${ph}) AND t.store_id = ?))
              `).all(order.checkoutId, ...memberIds, effectiveStore.storeId)
            : db.prepare(`
                SELECT t.id, t.ref_checkout_id, t.created_at, o.placed_at AS ab_placed_at
                FROM crm_todos t
                LEFT JOIN scrm_orders_mirror o ON o.oms_order_id = t.ref_order_id
                WHERE t.kind = 'abandoned_checkout' AND t.status IN ('pending_cooldown', 'active')
                  AND t.customer_id IN (${ph}) AND t.store_id = ?
              `).all(...memberIds, effectiveStore.storeId);

          const toClear = candidates.filter((t) => {
            if (order.checkoutId && t.ref_checkout_id && t.ref_checkout_id === order.checkoutId) return true;
            const abMs = parseIsoMs(t.ab_placed_at || t.created_at);
            if (!abMs) return true;
            return paidMs >= abMs - CLOCK_SKEW_MS;
          });

          for (const t of toClear) {
            db.prepare(`
              UPDATE crm_todos
              SET status = 'auto_resolved_by_payment', resolved_at = ?, resolved_reason = ?, updated_at = ?
              WHERE id = ?
            `).run(nowIso, `Paid order ${ordNum}`, nowIso, t.id);
            todosChanged.push({ id: t.id, action: 'auto_resolved_by_payment' });
          }
        }
      }

      // Rules 2 & 3 (17TRACK exception/expired & delivered) evaluate the 14-day window
      // against the latest tracking event / delivery timestamp rather than order.placedAt,
      // so international parcels ordered >14d ago that fail delivery today still alert!
      const logisticsNotifications = [];
      const logisticsResolvedNotifications = [];
      if (!isHistoricalBackfill) {
        const logRes = applyLogisticsRules({
          cid,
          store: effectiveStore,
          assignedSite,
          orderId: order.id,
          ordNum,
          recordKind,
          orderStatus: effectiveOrderStatus,
          prevFulfillment,
          nextFulfillment,
          deliveredAt: order.deliveredAt || null,
          prevShipments: existingShipments,
          shipments: mergedShipments,
          occurredAt: incomingUpdatedAt,
          nowIso,
          nowMs,
        });
        for (const ch of logRes.changes) todosChanged.push(ch);
        for (const n of logRes.notifications) logisticsNotifications.push(n);
        for (const rn of logRes.resolvedNotifications || []) logisticsResolvedNotifications.push(rn);
      }

      if ((!existing || reassignedCluster) && !isHistoricalBackfill) {
        addTimeline({
          customerId: cid,
          storeId: effectiveStore.storeId,
          category: recordKind === 'abandoned' ? 'abandoned' : 'order',
          title: recordKind === 'abandoned' ? `新弃单 · ${ordNum}` : `新订单 · ${ordNum} (${effectiveOrderStatus})`,
          detail: `${effectiveStore.storeDomain} · $${effectiveAmount} ${order.currency || 'USD'}`,
          actor: 'oms',
          occurredAt: order.placedAt || incomingUpdatedAt,
        });
      }

      let upgradeProposal = null;
      if (!isHistoricalBackfill && !olderThan14d) {
        const ordAmtNum = Number(effectiveAmount || 0);
        const wasRealPaid = Boolean(existing && isRealPaidOrderRow(existing));
        const promotedFromFallbackStore = Boolean(
          existing &&
          wasRealPaid &&
          existingStoreSpec < incomingStoreSpec &&
          effectiveStore.storeId !== existing.store_id
        );
        const isNewlyPaid = !existing || !wasRealPaid || reassignedCluster || reclaimedShell || promotedFromFallbackStore;
        const isNewAbandoned = !existing || existing.record_kind !== 'abandoned' || reassignedCluster;
        if (
          recordKind === 'order' &&
          isNewlyPaid &&
          (effectiveOrderStatus === 'paid' || effectiveOrderStatus === 'partially_refunded') &&
          effectiveRelationType !== 'reship' &&
          Number.isFinite(ordAmtNum) &&
          ordAmtNum > 0
        ) {
          upgradeProposal = applyReactiveEventAndNotify({
            customerId: cid,
            proposedTier: 'S',
            proposedStatus: 'converted',
            reason: `新成交订单 ${ordNum} ($${effectiveAmount})`,
            storeId: effectiveStore.storeId,
            storeDomain: effectiveStore.storeDomain,
            refKey: `oms:${order.id}:S`,
            orderDedupId: order.id,
            eventKind: 'paid',
            forceNotify: true,
            occurredAt: order.paidAt || order.placedAt || incomingUpdatedAt,
          });
        } else if (recordKind === 'abandoned' && isNewAbandoned && !normConvertedId) {
          upgradeProposal = applyReactiveEventAndNotify({
            customerId: cid,
            proposedTier: 'A',
            proposedStatus: 'abandoned',
            reason: `新弃单 ${ordNum} ($${effectiveAmount})`,
            storeId: effectiveStore.storeId,
            storeDomain: effectiveStore.storeDomain,
            refKey: `oms:${order.id}:A`,
            eventKind: 'abandoned',
            forceNotify: true,
            occurredAt: order.placedAt || incomingUpdatedAt,
          });
        }
      }

      return {
        ok: true,
        duplicate: false,
        ...(matchedByOrderNumber ? { mergedByOrderNumber: true } : {}),
        customerId: cid,
        omsOrderId: order.id,
        changeSeq,
        todosChanged,
        upgradeProposal,
        logisticsNotifications,
        logisticsResolvedNotifications,
      };
    });

    if (!outcome.duplicate && !outcome.ignoredOutdated && !outcome.ignoredAnonymousStub) {
      const rootCid = resolveCluster(outcome.customerId).rootId || outcome.customerId;
      onBroadcast(rootCid, {
        type: 'order:updated',
        customerId: rootCid,
        omsOrderId: outcome.omsOrderId,
        changeSeq: outcome.changeSeq,
      });
      if (outcome.upgradeProposal?.upgraded || outcome.upgradeProposal?.statusUpgraded) {
        onBroadcast(rootCid, {
          type: 'customer:updated',
          customerId: rootCid,
          reason: 'event_stream_upgrade',
          tier: outcome.upgradeProposal.toTier,
        });
      }
      if (outcome.todosChanged && outcome.todosChanged.length > 0) {
        onBroadcast(rootCid, {
          type: 'todo:changed',
          customerId: rootCid,
          changes: outcome.todosChanged,
        });
      }
      for (const item of outcome.upgradeProposal?.notifications || []) {
        onNotify(item.target, {
          type: 'notification:created',
          action: outcome.upgradeProposal.action,
          notification: item.notification,
        });
      }
      for (const item of outcome.logisticsNotifications || []) {
        onNotify(item.target, {
          type: 'notification:created',
          action: item.action || 'logistics_alert',
          notification: item.notification,
        });
      }
      for (const item of outcome.logisticsResolvedNotifications || []) {
        onNotify(item.target, {
          type: 'notification:resolved',
          id: item.id,
          status: 'read',
          customerId: rootCid,
        });
      }
    }
    return outcome;
  }

  function classifyLogisticsAlertSignal(parcel = {}, fulfillmentStatus = 'exception') {
    const sub = String(parcel?.subStatus || '').trim();
    const latestEv = Array.isArray(parcel?.events) && parcel.events.length ? parcel.events[0] : null;
    const stage = String(latestEv?.stage || '').trim();
    const text = String(parcel?.lastEventText || latestEv?.description || '').trim();
    const combined = `${sub} ${stage} ${text}`.toLowerCase();

    let returnTrackingNumber = '';
    const retMatch = /(?:return\s+tracking\s*(?:number|no\.?|#)?|退回单号)\s*[:：#]?\s*([A-Za-z0-9-]{8,40})/i.exec(text);
    if (retMatch && retMatch[1]) returnTrackingNumber = retMatch[1].trim();

    if (/exception_returned|\breturned\s+to\s+(?:sender|shipper)\b|已退回发件人/i.test(combined)) {
      return { severityKey: 'returned', labelZh: '已退回发件人', rank: 4, returnTrackingNumber };
    }
    if (/exception_returning|\breturning\b|return(?:ing)?\s+(?:package\s+)?to\s+(?:shipper|sender)|return\s+tracking\s+number|退回发件人|退运/i.test(combined)) {
      return { severityKey: 'returning', labelZh: '退回发件人途中', rank: 3, returnTrackingNumber };
    }
    if (/exception_lost|\b(?:lost|destroyed|abandoned|unable to locate)\b|疑似丢件|丢件|销毁/i.test(combined)) {
      return { severityKey: 'lost', labelZh: '疑似丢件/销毁', rank: 3, returnTrackingNumber };
    }
    if (/delivery[_\s-]?failure|undelivered|undeliverable|delivery\s+attempt|refused|rejected|insufficient\s+address|incorrect\s+address|派送失败|拒收/i.test(combined)) {
      return { severityKey: 'delivery_failed', labelZh: '派送失败/拒收', rank: 2, returnTrackingNumber };
    }
    if (/exception_customs|clearance\s+delay|\bcustoms\b|import.*hold|海关|清关/i.test(combined)) {
      return { severityKey: 'customs', labelZh: '海关查验/扣留', rank: 2, returnTrackingNumber };
    }
    if (fulfillmentStatus === 'expired') {
      return { severityKey: 'expired', labelZh: '物流超时', rank: 1, returnTrackingNumber };
    }
    return { severityKey: 'exception', labelZh: '物流异常', rank: 1, returnTrackingNumber };
  }

  function emitLogisticsNotification({
    cid,
    store,
    orderId,
    ordNum,
    kind,
    badge,
    signal,
    parcel = {},
    isEscalation = false,
    occurredAt,
    nowIso,
    refKey,
    extraPayload = null,
  }) {
    const { rootId, memberIds } = resolveCluster(cid);
    if (!rootId || memberIds.length === 0) return [];
    const ph = memberIds.map(() => '?').join(', ');
    const members = db.prepare(`SELECT id, name, primary_phone, primary_email, tier FROM crm_customers WHERE id IN (${ph})`).all(...memberIds);
    const root = members.find((m) => m.id === rootId) || members[0];
    if (!root) return [];

    const currentTier = getClusterTier(root, members);
    const custName = root.name || root.primary_phone || root.primary_email || rootId;
    const targets = resolveStoreNotificationTargets(store.storeId, store.storeDomain, rootId);
    const recipients = targets.length > 0 ? targets : [''];

    const tn = String(parcel?.trackingNumber || '').trim();
    const carrier = String(parcel?.carrier || '').trim();
    const rawEvText = String(parcel?.lastEventText || '').trim().slice(0, 140);
    const evText = (kind === 'logistics_delivered' && /^(?:delivered|已妥投|已签收)$/i.test(rawEvText)) ? '' : rawEvText;
    const retSuffix = signal.returnTrackingNumber ? ` · 退回单号 ${signal.returnTrackingNumber}` : '';
    const title = isEscalation
      ? `物流异常升级：${signal.labelZh} · ${ordNum}`
      : (kind === 'logistics_delivered'
        ? (signal.labelZh && signal.labelZh !== badge && signal.labelZh !== '已妥投签收'
          ? `${badge}（${signal.labelZh}）· ${ordNum}`
          : `${badge} · ${ordNum}`)
        : (signal.labelZh && signal.labelZh !== badge ? `${badge}：${signal.labelZh} · ${ordNum}` : `${badge} · ${ordNum}`));
    const parcelDesc = `${carrier ? `${carrier} ` : ''}${tn || '无单号'}${retSuffix}`;
    const reason = `${ordNum} (${parcelDesc}) · ${signal.labelZh}${evText ? `：${evText}` : ''}`;
    const detail = `${custName} · ${reason}${store.storeDomain ? ` (${store.storeDomain})` : ''}`;

    const payload = {
      customerName: custName,
      customerPhone: root.primary_phone || null,
      customerEmail: root.primary_email || null,
      currentTier,
      toTier: currentTier,
      orderId,
      orderNumber: ordNum,
      trackingNumber: tn || null,
      returnTrackingNumber: signal.returnTrackingNumber || null,
      carrier,
      severityKey: signal.severityKey,
      severityLabel: signal.labelZh,
      isEscalation: Boolean(isEscalation),
      reason,
      storeId: store.storeId || '',
      storeDomain: store.storeDomain || '',
      occurredAt,
      ...(extraPayload && typeof extraPayload === 'object' ? extraPayload : {}),
    };

    const cleanRef = String(refKey || '').trim();
    const created = [];
    for (const targetOwner of recipients) {
      if (cleanRef) {
        const dup = db.prepare(`
          SELECT id FROM crm_notifications
          WHERE customer_id = ? AND target_owner = ? AND ref_key = ?
          LIMIT 1
        `).get(rootId, targetOwner, cleanRef);
        if (dup) continue;
      }
      const id = `ntf_${crypto.randomUUID().replace(/-/g, '')}`;
      db.prepare(`
        INSERT INTO crm_notifications(
          id, kind, customer_id, store_id, target_owner, is_broadcast, status,
          title, detail, payload_json, ref_key, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 0, 'pending', ?, ?, ?, ?, ?, ?)
      `).run(id, kind, rootId, store.storeId || '', targetOwner, title, detail, JSON.stringify(payload), cleanRef, nowIso, nowIso);
      const row = db.prepare(`SELECT * FROM crm_notifications WHERE id = ?`).get(id);
      created.push({
        action: isEscalation ? 'logistics_escalated' : kind,
        target: { targetOwner, targetOwners: targetOwner ? [targetOwner] : [], customerId: rootId },
        notification: formatNotificationRow(row),
      });
    }
    return created;
  }

  function applyLogisticsRules({
    cid,
    store,
    assignedSite,
    orderId,
    ordNum,
    recordKind = 'order',
    orderStatus = '',
    prevFulfillment,
    nextFulfillment,
    deliveredAt,
    prevShipments = [],
    shipments,
    occurredAt,
    nowIso,
    nowMs,
  }) {
    const changes = [];
    const notifications = [];
    const resolvedNotifications = [];
    const list = Array.isArray(shipments) ? shipments : [];
    const prevList = Array.isArray(prevShipments) ? prevShipments : [];

    // Rule 2: 17TRACK exception / expired -> ZERO-DELAY urgent pinned alert todo + directed bell/desktop notification
    if ((nextFulfillment === 'exception' || nextFulfillment === 'expired') && prevFulfillment !== nextFulfillment) {
      const badParcel = list.find((s) => s.status === nextFulfillment) || list[0] || {};
      const evIso = badParcel.lastEventAt || badParcel.events?.[0]?.time || occurredAt;
      const evMs = parseIsoMs(evIso) || parseIsoMs(occurredAt) || nowMs;
      if (nowMs - evMs <= FOURTEEN_DAYS_MS) {
        const isEx = nextFulfillment === 'exception';
        const kind = isEx ? 'logistics_exception' : 'logistics_expired';
        const badge = isEx ? '物流异常' : '物流超时';
        const signal = classifyLogisticsAlertSignal(badParcel, nextFulfillment);
        const existingAlert = db.prepare(`
          SELECT id FROM crm_todos
          WHERE kind = ? AND ref_order_id = ? AND status = 'active'
          LIMIT 1
        `).get(kind, orderId);
        if (!existingAlert) {
          const todoId = `todo_${crypto.randomUUID().replace(/-/g, '')}`;
          db.prepare(`
            INSERT INTO crm_todos(
              id, customer_id, store_id, assigned_site, kind, status, priority, badge,
              ref_order_id, ref_tracking_number, due_at, activated_at, title, detail_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, 'active', 'urgent', ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            todoId,
            cid,
            store.storeId,
            assignedSite,
            kind,
            badge,
            orderId,
            badParcel.trackingNumber || null,
            nowIso,
            nowIso,
            `${badge} · ${ordNum} (${badParcel.trackingNumber || '无单号'})`,
            JSON.stringify({
              orderNumber: ordNum,
              trackingNumber: badParcel.trackingNumber || null,
              returnTrackingNumber: signal.returnTrackingNumber || null,
              severityKey: signal.severityKey,
              severityLabel: signal.labelZh,
              subStatus: badParcel.subStatus || '',
              lastEventText: badParcel.lastEventText || '',
              storeDomain: store.storeDomain,
            }),
            nowIso,
            nowIso
          );
          changes.push({ id: todoId, action: kind });
          addTimeline({
            customerId: cid,
            storeId: store.storeId,
            category: 'tracking',
            title: `${badge}预警（${signal.labelZh}）· ${ordNum}`,
            detail: badParcel.lastEventText || `运单 ${badParcel.trackingNumber || ''} 进入 ${nextFulfillment}`,
            actor: '17track',
            occurredAt: evIso || occurredAt,
          });
        }
        const ntfList = emitLogisticsNotification({
          cid,
          store,
          orderId,
          ordNum,
          kind,
          badge,
          signal,
          parcel: badParcel,
          isEscalation: false,
          occurredAt: evIso || occurredAt,
          nowIso,
          refKey: `logistics:${orderId}:${kind}:${signal.severityKey}:${signal.returnTrackingNumber || badParcel.trackingNumber || '0'}`,
        });
        for (const n of ntfList) notifications.push(n);
      }
    } else if (nextFulfillment === 'exception' && prevFulfillment === 'exception') {
      // Rule 2B: Secondary escalation while already in exception (e.g. customs clearance delay -> returning to shipper / lost)
      const nextBad = list.find((s) => s.status === 'exception') || list[0] || {};
      const prevBad = prevList.find((s) => s.trackingNumber && s.trackingNumber === nextBad.trackingNumber)
        || prevList.find((s) => s.status === 'exception')
        || prevList[0]
        || {};
      const nextSig = classifyLogisticsAlertSignal(nextBad, 'exception');
      const prevSig = classifyLogisticsAlertSignal(prevBad, 'exception');
      const escalated = (
        nextSig.rank > prevSig.rank ||
        (nextSig.severityKey !== prevSig.severityKey && ['returning', 'returned', 'lost', 'delivery_failed'].includes(nextSig.severityKey)) ||
        Boolean(nextSig.returnTrackingNumber && nextSig.returnTrackingNumber !== prevSig.returnTrackingNumber)
      );
      if (escalated) {
        const evIso = nextBad.lastEventAt || nextBad.events?.[0]?.time || occurredAt;
        const evMs = parseIsoMs(evIso) || parseIsoMs(occurredAt) || nowMs;
        if (nowMs - evMs <= FOURTEEN_DAYS_MS) {
          const detailJson = JSON.stringify({
            orderNumber: ordNum,
            trackingNumber: nextBad.trackingNumber || null,
            returnTrackingNumber: nextSig.returnTrackingNumber || null,
            severityKey: nextSig.severityKey,
            severityLabel: nextSig.labelZh,
            subStatus: nextBad.subStatus || '',
            lastEventText: nextBad.lastEventText || '',
            storeDomain: store.storeDomain,
          });
          const nextTitle = `物流异常（${nextSig.labelZh}）· ${ordNum} (${nextBad.trackingNumber || '无单号'})`;
          const existingAlert = db.prepare(`
            SELECT id FROM crm_todos
            WHERE kind = 'logistics_exception' AND ref_order_id = ? AND status = 'active'
            LIMIT 1
          `).get(orderId);
          if (existingAlert) {
            db.prepare(`
              UPDATE crm_todos
              SET title = ?, detail_json = ?, ref_tracking_number = COALESCE(?, ref_tracking_number), updated_at = ?
              WHERE id = ?
            `).run(nextTitle, detailJson, nextBad.trackingNumber || null, nowIso, existingAlert.id);
            changes.push({ id: existingAlert.id, action: 'logistics_exception_escalated' });
          } else {
            const todoId = `todo_${crypto.randomUUID().replace(/-/g, '')}`;
            db.prepare(`
              INSERT INTO crm_todos(
                id, customer_id, store_id, assigned_site, kind, status, priority, badge,
                ref_order_id, ref_tracking_number, due_at, activated_at, title, detail_json, created_at, updated_at
              ) VALUES (?, ?, ?, ?, 'logistics_exception', 'active', 'urgent', '物流异常', ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              todoId, cid, store.storeId, assignedSite, orderId, nextBad.trackingNumber || null,
              nowIso, nowIso, nextTitle, detailJson, nowIso, nowIso
            );
            changes.push({ id: todoId, action: 'logistics_exception_escalated' });
          }
          addTimeline({
            customerId: cid,
            storeId: store.storeId,
            category: 'tracking',
            title: `物流异常升级（${nextSig.labelZh}）· ${ordNum}`,
            detail: nextBad.lastEventText || `运单 ${nextBad.trackingNumber || ''} 升级为 ${nextSig.labelZh}`,
            actor: '17track',
            occurredAt: evIso || occurredAt,
          });
          const ntfList = emitLogisticsNotification({
            cid,
            store,
            orderId,
            ordNum,
            kind: 'logistics_exception',
            badge: '物流异常',
            signal: nextSig,
            parcel: nextBad,
            isEscalation: true,
            occurredAt: evIso || occurredAt,
            nowIso,
            refKey: `logistics:${orderId}:escalation:${nextSig.severityKey}:${nextSig.returnTrackingNumber || nextBad.trackingNumber || '0'}`,
          });
          for (const n of ntfList) notifications.push(n);
        }
      }
    }

    // Rule 3: Delivered -> Auto repurchase care tag + timeline milestone (and close open logistics alert todos & pending alerts)
    if (nextFulfillment === 'delivered' && prevFulfillment !== 'delivered') {
      const delivParcel = list.find((s) => s.status === 'delivered') || list[0] || {};
      const evIso = deliveredAt || delivParcel.lastEventAt || delivParcel.events?.[0]?.time || occurredAt;
      const evMs = parseIsoMs(evIso) || parseIsoMs(occurredAt) || nowMs;
      if (nowMs - evMs <= FOURTEEN_DAYS_MS) {
        const custRow = db.prepare(`SELECT tags_json FROM crm_customers WHERE id = ?`).get(cid);
        const nextTags = Array.from(new Set([...safeJsonParse(custRow?.tags_json, []), REPURCHASE_TAG]));
        db.prepare(`UPDATE crm_customers SET tags_json = ?, updated_at = ? WHERE id = ?`).run(
          JSON.stringify(nextTags),
          nowIso,
          cid
        );
        const closed = db.prepare(`
          UPDATE crm_todos SET status = 'resolved', resolved_at = ?, resolved_reason = 'Package delivered', updated_at = ?
          WHERE ref_order_id = ? AND kind IN ('logistics_exception', 'logistics_expired') AND status = 'active'
        `).run(nowIso, nowIso, orderId);
        if (closed.changes > 0) changes.push({ id: orderId, action: 'resolved_by_delivery' });
        const { rootId: delivRootId, memberIds: delivMembers } = resolveCluster(cid);
        if (delivMembers.length) {
          const dph = delivMembers.map(() => '?').join(', ');
          const pendings = db.prepare(`
            SELECT id, target_owner FROM crm_notifications
            WHERE customer_id IN (${dph})
              AND kind IN ('logistics_exception', 'logistics_expired')
              AND status = 'pending'
              AND ref_key LIKE ?
          `).all(...delivMembers, `logistics:${orderId}:%`);
          if (pendings.length) {
            db.prepare(`
              UPDATE crm_notifications
              SET status = 'read', resolved_by = '17track', resolved_at = ?, updated_at = ?
              WHERE customer_id IN (${dph})
                AND kind IN ('logistics_exception', 'logistics_expired')
                AND status = 'pending'
                AND ref_key LIKE ?
            `).run(nowIso, nowIso, ...delivMembers, `logistics:${orderId}:%`);
            for (const rn of pendings) {
              resolvedNotifications.push({
                id: rn.id,
                target: { targetOwner: rn.target_owner, targetOwners: rn.target_owner ? [rn.target_owner] : [], customerId: delivRootId || cid },
              });
            }
          }
        }
        addTimeline({
          customerId: cid,
          storeId: store.storeId,
          category: 'delivered',
          title: `包裹已妥投签收 · ${ordNum}`,
          detail: `已自动打标「${REPURCHASE_TAG}」，可开展用药关怀与复购跟进`,
          actor: '17track',
          meta: { orderNumber: ordNum, deliveredAt: evIso || occurredAt },
          occurredAt: evIso || occurredAt,
        });
      }
    }

    // Rule 3B: Per-parcel first-delivery directed notification across all stores (bell + desktop notification, no extra todo).
    // Fires strictly once per canonical (orderNumber, trackingNumber) when a parcel first enters 'delivered' within the 14-day window.
    const cleanOrdStatus = String(orderStatus || '').trim().toLowerCase();
    const eligibleForDelivNtf = recordKind !== 'abandoned' && cleanOrdStatus !== 'cancelled' && cleanOrdStatus !== 'refunded' && nextFulfillment !== 'archived';
    if (eligibleForDelivNtf) {
      const canonicalOrderRef = normalizeOrderNumberKey(ordNum) || String(orderId || '').trim();
      const prevByTn = new Map();
      let prevHadUntrackedDelivered = false;
      for (const ps of prevList) {
        const ptn = String(ps?.trackingNumber || '').trim().toUpperCase();
        if (ptn) {
          const prevSt = normalizeShipmentStatus(ps?.status || '', '');
          const curBest = prevByTn.get(ptn);
          if (!curBest || prevSt === 'delivered') prevByTn.set(ptn, prevSt);
        } else if (normalizeShipmentStatus(ps?.status || '', '') === 'delivered') {
          prevHadUntrackedDelivered = true;
        }
      }
      // If an existing order was ALREADY 'delivered' with 0 shipments and shipments are only being backfilled now, do not re-alert.
      const orderAlreadyDeliveredWithoutShipments = prevFulfillment === 'delivered' && prevList.length === 0;
      const totalParcels = list.length;
      const deliveredCount = list.filter((s) => normalizeShipmentStatus(s?.status || '', '') === 'delivered').length;
      const seenNotifiedTn = new Set();

      if (totalParcels > 0 && !orderAlreadyDeliveredWithoutShipments) {
        for (const sh of list) {
          if (normalizeShipmentStatus(sh?.status || '', '') !== 'delivered') continue;
          const tn = String(sh?.trackingNumber || '').trim();
          const tnKey = tn.toUpperCase();
          if (tnKey) {
            if (seenNotifiedTn.has(tnKey)) continue;
            seenNotifiedTn.add(tnKey);
            if (prevByTn.get(tnKey) === 'delivered') continue;
          } else {
            if (prevHadUntrackedDelivered || prevFulfillment === 'delivered') continue;
            if (seenNotifiedTn.has('__untracked__')) continue;
            seenNotifiedTn.add('__untracked__');
          }
          const evIso = sh.lastEventAt || sh.events?.[0]?.time || deliveredAt || occurredAt;
          const evMs = parseIsoMs(evIso) || parseIsoMs(occurredAt) || nowMs;
          if (nowMs - evMs > FOURTEEN_DAYS_MS) continue;
          const labelZh = totalParcels > 1
            ? (deliveredCount >= totalParcels ? `全部妥投 (${deliveredCount}/${totalParcels})` : `部分妥投 (${deliveredCount}/${totalParcels})`)
            : '已妥投签收';
          const ntfList = emitLogisticsNotification({
            cid,
            store,
            orderId,
            ordNum,
            kind: 'logistics_delivered',
            badge: '包裹已妥投',
            signal: { severityKey: 'delivered', labelZh, returnTrackingNumber: '' },
            parcel: sh,
            isEscalation: false,
            occurredAt: evIso || occurredAt,
            nowIso,
            refKey: `logistics:${canonicalOrderRef}:delivered:${tnKey || 'parcel'}`,
            extraPayload: {
              deliveredCount,
              totalParcels,
              deliveredAt: evIso || occurredAt,
            },
          });
          if (ntfList.length > 0 && totalParcels > 1 && nextFulfillment !== 'delivered') {
            addTimeline({
              customerId: cid,
              storeId: store.storeId,
              category: 'delivered',
              title: `部分包裹已妥投 (${deliveredCount}/${totalParcels}) · ${ordNum}`,
              detail: `${sh.carrier ? `${sh.carrier} ` : ''}${tn || '无单号'} 已签收，其余包裹仍在途`,
              actor: '17track',
              meta: { orderNumber: ordNum, trackingNumber: tn || null, deliveredCount, totalParcels, deliveredAt: evIso || occurredAt },
              occurredAt: evIso || occurredAt,
            });
          }
          for (const n of ntfList) notifications.push(n);
        }
      } else if (totalParcels === 0 && nextFulfillment === 'delivered' && prevFulfillment !== 'delivered') {
        const evIso = deliveredAt || occurredAt;
        const evMs = parseIsoMs(evIso) || parseIsoMs(occurredAt) || nowMs;
        if (nowMs - evMs <= FOURTEEN_DAYS_MS) {
          const ntfList = emitLogisticsNotification({
            cid,
            store,
            orderId,
            ordNum,
            kind: 'logistics_delivered',
            badge: '包裹已妥投',
            signal: { severityKey: 'delivered', labelZh: '已妥投签收', returnTrackingNumber: '' },
            parcel: {},
            isEscalation: false,
            occurredAt: evIso || occurredAt,
            nowIso,
            refKey: `logistics:${canonicalOrderRef}:delivered:order`,
            extraPayload: {
              deliveredCount: 1,
              totalParcels: 1,
              deliveredAt: evIso || occurredAt,
            },
          });
          for (const n of ntfList) notifications.push(n);
        }
      }
    }

    return { changes, notifications, resolvedNotifications };
  }

  /**
   * Live per-order tracking refresh via HQ GET /wp-json/scrm-bridge/v1/tracking?number=<tn>
   * Enforces per-tracking-number 5-minute cooldown and gracefully handles HQ 404 before T-10 rollout.
   */
  async function refreshOrderTracking(omsOrderId, user) {
    const id = String(omsOrderId || '').trim();
    if (!id) throw Object.assign(new Error('缺少订单 ID'), { status: 400 });
    const ord = db.prepare(`SELECT * FROM scrm_orders_mirror WHERE oms_order_id = ?`).get(id);
    if (!ord) throw Object.assign(new Error('未找到该订单'), { status: 404 });
    if (!canUserAccessCustomer(user, ord.customer_id)) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
    if (id.startsWith('manual_')) {
      return { ok: false, message: '手工补录订单暂不支持自动拉取物流轨迹' };
    }
    const existingShipments = safeJsonParse(ord.shipments_json, []);
    const trackingNumbers = [];
    const seenTn = new Set();
    for (const sh of existingShipments) {
      const tn = String(sh?.trackingNumber || '').trim();
      const k = tn.toUpperCase();
      if (tn && !seenTn.has(k)) {
        seenTn.add(k);
        trackingNumbers.push(tn);
      }
    }
    if (trackingNumbers.length === 0) {
      return { ok: false, message: '该订单暂未回传运单号' };
    }
    if (!omsBaseUrl) {
      return { ok: false, unsupported: true, message: '尚未配置 HQ 同步地址，请点击 17TRACK 查看完整轨迹' };
    }

    const nowMs = Date.now();
    const eligible = [];
    let minWaitSec = Infinity;
    for (const tn of trackingNumbers) {
      const k = tn.toUpperCase();
      const lastMs = trackingRefreshTimestamps.get(k) || 0;
      const elapsed = nowMs - lastMs;
      if (trackingCooldownMs > 0 && lastMs > 0 && elapsed < trackingCooldownMs) {
        minWaitSec = Math.min(minWaitSec, Math.max(1, Math.ceil((trackingCooldownMs - elapsed) / 1000)));
      } else {
        eligible.push(tn);
      }
    }
    if (eligible.length === 0) {
      const retryAfterSec = Number.isFinite(minWaitSec) ? minWaitSec : 60;
      const mins = Math.floor(retryAfterSec / 60);
      const secs = retryAfterSec % 60;
      const waitTxt = mins > 0 ? `${mins} 分 ${secs ? `${secs} 秒` : ''}`.trim() : `${retryAfterSec} 秒`;
      return {
        ok: false,
        skippedCooldown: true,
        retryAfterSec,
        message: `该运单 5 分钟内已刷新过，请 ${waitTxt} 后再试`,
      };
    }

    const fetched = [];
    const refreshed = [];
    const warnings = [];
    let routeMissing = false;

    for (const tn of eligible) {
      const pathAndQuery = `/wp-json/scrm-bridge/v1/tracking?number=${encodeURIComponent(tn)}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8_000);
      try {
        const res = await fetch(`${omsBaseUrl}${pathAndQuery}`, {
          method: 'GET',
          headers: { Accept: 'application/json', ...signGetHeaders(omsSecret, pathAndQuery) },
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (res.status === 404) {
          const errBody = await res.json().catch(() => null);
          const code = String(errBody?.code || errBody?.error || '').toLowerCase();
          if (code === 'tracking_not_found' || code === 'not_found') {
            warnings.push(`${tn} 暂未查到轨迹缓存`);
            continue;
          }
          if (code === 'tracking_not_registered') {
            warnings.push(`${tn} 暂未在 17TRACK 注册（未扣额度）`);
            continue;
          }
          routeMissing = true;
          break;
        }
        if (!res.ok) {
          warnings.push(`${tn} HQ HTTP ${res.status}`);
          continue;
        }
        const data = await res.json();
        const items = Array.isArray(data?.shipments)
          ? data.shipments
          : [data?.shipment || data?.data?.shipment || data?.data || data];
        let matched = false;
        for (const rawSh of items) {
          if (!rawSh || typeof rawSh !== 'object') continue;
          const shTn = String(rawSh.trackingNumber ?? rawSh.tracking_number ?? rawSh.number ?? tn).trim();
          if (!shTn) continue;
          fetched.push({ ...rawSh, trackingNumber: shTn });
          matched = true;
        }
        if (matched) {
          trackingRefreshTimestamps.set(tn.toUpperCase(), Date.now());
          refreshed.push(tn);
        } else {
          warnings.push(`${tn} 返回为空`);
        }
      } catch (err) {
        clearTimeout(timer);
        warnings.push(`${tn} ${err?.name === 'AbortError' ? '请求超时' : (err?.message || '网络异常')}`);
      }
    }

    if (routeMissing) {
      return {
        ok: false,
        unsupported: true,
        message: 'HQ 暂未启用单号即时刷新接口（待独立站 T-10 上线），请先点击 17TRACK 查看完整轨迹',
      };
    }

    if (fetched.length === 0) {
      return {
        ok: false,
        warnings,
        message: warnings.length ? `未获取到新轨迹：${warnings.join('；')}` : '暂未获取到新的物流轨迹',
      };
    }

    const nowIso = new Date().toISOString();
    const mergedShipments = mergeShipmentsPreservingHistory(existingShipments, fetched, {
      keepUnmentioned: true,
      keepExistingWhenEmpty: true,
    });
    const nextFulfillment = deriveOrderFulfillmentFromShipments(mergedShipments, ord.fulfillment_status);
    const delivParcel = mergedShipments.find((s) => s.status === 'delivered');
    const nextDeliveredAt = ord.delivered_at || (nextFulfillment === 'delivered' ? (delivParcel?.lastEventAt || nowIso) : null);
    const nextShippedAt = ord.shipped_at || (nextFulfillment !== 'unfulfilled' ? nowIso : null);

    let maxEvIso = ord.updated_at;
    for (const sh of mergedShipments) {
      const cand = sh.lastEventAt || sh.events?.[0]?.time;
      if (cand && parseIsoMs(cand) > (parseIsoMs(maxEvIso) || 0)) {
        maxEvIso = toIsoUtc(cand, maxEvIso);
      }
    }

    const store = resolveStore(ord.store_id, ord.store_domain);
    const waFollowSitesForStore = isPublicStandardStoreId(store.storeId) ? resolveActiveWaFollowupSites(ord.customer_id) : [];
    const assignedSite = waFollowSitesForStore[0] || store.assignedSite || store.mediaBuyer || '';
    const logRes = withTransaction(db, () => {
      db.prepare(`
        UPDATE scrm_orders_mirror
        SET shipments_json = ?,
            fulfillment_status = ?,
            shipped_at = COALESCE(shipped_at, ?),
            delivered_at = COALESCE(delivered_at, ?),
            updated_at = ?,
            synced_at = ?
        WHERE oms_order_id = ?
      `).run(
        JSON.stringify(mergedShipments),
        nextFulfillment,
        nextShippedAt,
        nextDeliveredAt,
        maxEvIso,
        nowIso,
        id
      );
      return applyLogisticsRules({
        cid: ord.customer_id,
        store,
        assignedSite,
        orderId: id,
        ordNum: ord.order_number || id,
        recordKind: ord.record_kind || 'order',
        orderStatus: ord.order_status || '',
        prevFulfillment: ord.fulfillment_status,
        nextFulfillment,
        deliveredAt: nextDeliveredAt,
        prevShipments: existingShipments,
        shipments: mergedShipments,
        occurredAt: maxEvIso,
        nowIso,
        nowMs: Date.now(),
      });
    });

    const { rootId } = resolveCluster(ord.customer_id);
    onBroadcast(rootId, { type: 'order:updated', customerId: rootId, omsOrderId: id });
    if (logRes.changes.length > 0) {
      onBroadcast(rootId, { type: 'todo:changed', customerId: rootId, changes: logRes.changes });
    }
    for (const item of logRes.notifications || []) {
      onNotify(item.target, {
        type: 'notification:created',
        action: item.action || 'logistics_alert',
        notification: item.notification,
      });
    }
    for (const item of logRes.resolvedNotifications || []) {
      onNotify(item.target, {
        type: 'notification:resolved',
        id: item.id,
        status: 'read',
        customerId: rootId,
      });
    }

    const skippedCooldownCount = trackingNumbers.length - eligible.length;
    return {
      ok: true,
      refreshed,
      skippedCooldownCount,
      warnings,
      fulfillmentStatus: nextFulfillment,
      customer: getCustomer360(rootId, user),
    };
  }

  function prunePosterTokenCache(nowMs = Date.now()) {
    for (const [k, v] of posterTokenCache.entries()) {
      if (!v || v.expiresAtMs <= nowMs) posterTokenCache.delete(k);
    }
    while (posterTokenCache.size > POSTER_MAX_CACHE) {
      const oldestKey = posterTokenCache.keys().next().value;
      if (!oldestKey) break;
      posterTokenCache.delete(oldestKey);
    }
  }

  function listCustomerMirrorOrdersForPoster(customerId) {
    if (!customerId) return [];
    const { memberIds } = resolveCluster(customerId);
    if (!memberIds.length) return [];
    const ph = memberIds.map(() => '?').join(', ');
    return db.prepare(`
      SELECT oms_order_id, store_id, store_domain, order_number, order_status, fulfillment_status, amount, currency, placed_at, paid_at, updated_at
      FROM scrm_orders_mirror
      WHERE customer_id IN (${ph})
        AND oms_order_id NOT LIKE 'manual_%'
        AND lower(COALESCE(order_status, '')) NOT IN ('abandoned', 'cancelled', 'refunded', 'failed')
      ORDER BY COALESCE(paid_at, placed_at, updated_at) DESC
      LIMIT 10
    `).all(...memberIds);
  }

  /**
   * Same-origin authenticated proxy for HQ Order Fulfillment Poster API:
   * GET /wp-json/scrm-bridge/v1/orders/poster (HMAC-SHA256 GET signed with omsSecret).
   * Enforces customer/store tenant isolation and forces maskPrivacy=1 whenever PII masking is active.
   */
  async function fetchOrderPoster(query = {}, user) {
    if (!user) throw Object.assign(new Error('Unauthorized'), { status: 401, code: 'UNAUTHORIZED' });
    if (user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403, code: 'FORBIDDEN' });
    if (!omsBaseUrl) {
      throw Object.assign(new Error('尚未配置 HQ 履约出图服务地址（WA_SCRM_HQ_SYNC_URL）'), { status: 503, code: 'POSTER_UNAVAILABLE' });
    }

    const vm = getViewerMode(user);
    const forceMaskPrivacy = Boolean(vm?.isMasked);
    const maskPrivacy = forceMaskPrivacy
      ? true
      : (String(query.maskPrivacy ?? '0') === '1' || query.maskPrivacy === true);
    const rawLang = String(query.lang || 'auto').trim().toLowerCase();
    const lang = POSTER_ALLOWED_LANGS.has(rawLang) ? rawLang : 'auto';
    const fresh = String(query.fresh ?? '0') === '1' || query.fresh === true ? '1' : '0';
    const showPartners = String(query.showPartners ?? '1') === '0' || query.showPartners === false ? '0' : '1';

    const omsOrderId = String(query.omsOrderId || '').trim();
    const rawOrderNo = String(query.orderNo || query.orderNumber || '').trim();
    const rawCustomerId = String(query.customerId || '').trim();
    const rawPhone = String(query.phone || '').trim();
    const rawEmail = String(query.email || '').trim();
    const rawStoreId = String(query.storeId || '').trim();

    let resolvedCustomerId = '';
    let resolvedStoreId = '';
    let mirrorOrders = [];
    const hqParams = { format: 'json', lang, maskPrivacy: maskPrivacy ? '1' : '0', fresh, showPartners };

    const canAgentAccessStore = (sid) => {
      if (isSupRole(user)) return true;
      const cleanSid = String(sid || '').trim();
      if (!cleanSid) return false;
      if (isPublicStandardStoreId(cleanSid)) return true;
      const bound = getUserBoundStoreIds(user);
      if (bound === null) return true;
      return Array.isArray(bound) && bound.includes(cleanSid);
    };

    if (omsOrderId) {
      if (omsOrderId.startsWith('manual_')) {
        throw Object.assign(new Error('手工补录订单暂不支持生成履约出图'), { status: 400, code: 'MANUAL_ORDER_UNSUPPORTED' });
      }
      const ord = db.prepare(`SELECT * FROM scrm_orders_mirror WHERE oms_order_id = ?`).get(omsOrderId);
      if (!ord) throw Object.assign(new Error('未找到该订单记录'), { status: 404, code: 'ORDER_NOT_FOUND' });
      if (!canUserAccessCustomer(user, ord.customer_id)) {
        throw Object.assign(new Error('无权查看该客户订单履约图'), { status: 403, code: 'FORBIDDEN' });
      }
      resolvedCustomerId = resolveCluster(ord.customer_id).rootId;
      resolvedStoreId = String(ord.store_id || '').trim();
      mirrorOrders = listCustomerMirrorOrdersForPoster(resolvedCustomerId);
      const ordNum = String(ord.order_number || '').trim();
      if (ordNum) {
        hqParams.orderNo = ordNum;
      } else if (resolvedStoreId && /^\d+$/.test(omsOrderId)) {
        hqParams.storeId = resolvedStoreId;
        hqParams.orderId = omsOrderId;
      } else {
        throw Object.assign(new Error('该订单缺少可查询的订单编号'), { status: 400, code: 'MISSING_IDENTIFIER' });
      }
    } else if (rawOrderNo) {
      const normKey = normalizeOrderNumberKey(rawOrderNo);
      const allCand = db.prepare(`SELECT * FROM scrm_orders_mirror WHERE upper(replace(ltrim(COALESCE(order_number,''), '#'), ' ', '')) = ? LIMIT 5`).all(normKey.replace(/\s+/g, ''));
      const matchedOrd = allCand.find((o) => !String(o.oms_order_id || '').startsWith('manual_')) || allCand[0] || null;
      if (matchedOrd) {
        if (String(matchedOrd.oms_order_id || '').startsWith('manual_')) {
          throw Object.assign(new Error('手工补录订单暂不支持生成履约出图'), { status: 400, code: 'MANUAL_ORDER_UNSUPPORTED' });
        }
        if (!canUserAccessCustomer(user, matchedOrd.customer_id)) {
          throw Object.assign(new Error('无权查看该订单履约图'), { status: 403, code: 'FORBIDDEN' });
        }
        resolvedCustomerId = resolveCluster(matchedOrd.customer_id).rootId;
        resolvedStoreId = String(matchedOrd.store_id || '').trim();
        mirrorOrders = listCustomerMirrorOrdersForPoster(resolvedCustomerId);
        hqParams.orderNo = String(matchedOrd.order_number || rawOrderNo).trim();
      } else if (rawCustomerId) {
        if (!canUserAccessCustomer(user, rawCustomerId)) {
          throw Object.assign(new Error('无权查看该客户订单履约图'), { status: 403, code: 'FORBIDDEN' });
        }
        if (rawStoreId && !canAgentAccessStore(rawStoreId)) {
          throw Object.assign(new Error('无权访问该店铺订单履约图'), { status: 403, code: 'FORBIDDEN' });
        }
        resolvedCustomerId = resolveCluster(rawCustomerId).rootId;
        resolvedStoreId = rawStoreId;
        mirrorOrders = listCustomerMirrorOrdersForPoster(resolvedCustomerId);
        hqParams.orderNo = rawOrderNo;
      } else if (!forceMaskPrivacy && (rawPhone || rawEmail)) {
        const looked = lookupCustomerForAgent({ phone: rawPhone, email: rawEmail }, user);
        if (!looked?.id || !canUserAccessCustomer(user, looked.id)) {
          throw Object.assign(new Error('无权查看该客户订单履约图'), { status: 403, code: 'FORBIDDEN' });
        }
        if (rawStoreId && !canAgentAccessStore(rawStoreId)) {
          throw Object.assign(new Error('无权访问该店铺订单履约图'), { status: 403, code: 'FORBIDDEN' });
        }
        resolvedCustomerId = resolveCluster(looked.id).rootId;
        resolvedStoreId = rawStoreId;
        mirrorOrders = listCustomerMirrorOrdersForPoster(resolvedCustomerId);
        hqParams.orderNo = rawOrderNo;
      } else if (isSupRole(user)) {
        hqParams.orderNo = rawOrderNo;
      } else {
        throw Object.assign(new Error('无权按订单号跨范围查询履约图'), { status: 403, code: 'FORBIDDEN' });
      }
    } else if (rawCustomerId) {
      if (!canUserAccessCustomer(user, rawCustomerId)) {
        throw Object.assign(new Error('无权查看该客户订单履约图'), { status: 403, code: 'FORBIDDEN' });
      }
      const cl = resolveCluster(rawCustomerId);
      resolvedCustomerId = cl.rootId;
      mirrorOrders = listCustomerMirrorOrdersForPoster(resolvedCustomerId);
      if (mirrorOrders.length > 0 && mirrorOrders[0].order_number) {
        hqParams.orderNo = String(mirrorOrders[0].order_number).trim();
        resolvedStoreId = String(mirrorOrders[0].store_id || '').trim();
      } else {
        const ids = collectClusterIdentities(cl.memberIds, cl.members);
        if (ids.phones[0]) hqParams.phone = ids.phones[0];
        else if (ids.emails[0]) hqParams.email = ids.emails[0];
        else throw Object.assign(new Error('该客户暂无正式订单，也未留存可查单的手机号或邮箱'), { status: 404, code: 'ORDER_NOT_FOUND' });
      }
    } else if (rawPhone || rawEmail) {
      if (forceMaskPrivacy) {
        throw Object.assign(new Error('隐私保护模式下请通过客户档案或会话入口生成履约图'), { status: 403, code: 'PII_MASKED_FORBIDDEN' });
      }
      const looked = lookupCustomerForAgent({ phone: rawPhone, email: rawEmail }, user);
      if (looked?.id) {
        resolvedCustomerId = resolveCluster(looked.id).rootId;
        mirrorOrders = listCustomerMirrorOrdersForPoster(resolvedCustomerId);
        if (mirrorOrders.length > 0 && mirrorOrders[0].order_number) {
          hqParams.orderNo = String(mirrorOrders[0].order_number).trim();
          resolvedStoreId = String(mirrorOrders[0].store_id || '').trim();
        } else {
          const cl = resolveCluster(resolvedCustomerId);
          const ids = collectClusterIdentities(cl.memberIds, cl.members);
          if (ids.phones[0]) hqParams.phone = ids.phones[0];
          else if (ids.emails[0]) hqParams.email = ids.emails[0];
        }
      } else {
        const np = normalizePhone(rawPhone);
        const ne = normalizeEmail(rawEmail);
        if (np) hqParams.phone = np;
        else if (ne) hqParams.email = ne;
        else throw Object.assign(new Error('缺少有效的订单号、手机号或邮箱'), { status: 400, code: 'MISSING_IDENTIFIER' });
      }
    } else {
      throw Object.assign(new Error('请提供订单号或客户信息'), { status: 400, code: 'MISSING_IDENTIFIER' });
    }

    const qs = Object.entries(hqParams)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join('&');
    const canonical = canonicalizeGetTarget(`/wp-json/scrm-bridge/v1/orders/poster?${qs}`);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25_000);
    let res;
    try {
      res = await posterFetchImpl(`${omsBaseUrl}${canonical}`, {
        method: 'GET',
        headers: { Accept: 'application/json', ...signGetHeaders(omsSecret, canonical) },
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const msg = err?.name === 'AbortError' ? '履约出图请求超时（请稍后重试）' : `连接 HQ 出图服务失败：${err?.message || '网络异常'}`;
      throw Object.assign(new Error(msg), { status: 502, code: 'POSTER_UPSTREAM_ERROR' });
    }
    clearTimeout(timer);

    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.ok === false) {
      const code = String(data?.code || data?.error || '').toUpperCase() || `HTTP_${res.status}`;
      const friendly = {
        MISSING_IDENTIFIER: '缺少订单查询标识',
        SIGNATURE_MISMATCH: 'HQ 鉴权签名校验失败，请联系运维检查 WA_SCRM_HQ_SECRET',
        TIMESTAMP_EXPIRED: '服务器时钟偏差超出允许范围，请稍后重试',
        ORDER_NOT_FOUND: 'HQ 暂未查到该客户的正式已付订单',
        POSTER_RENDER_FAILED: '履约出图渲染队列繁忙，请稍后重试',
        POSTER_DISABLED: 'HQ 履约出图功能当前已关闭',
      }[code] || data?.message || data?.error || `HQ 履约出图异常（HTTP ${res.status}）`;
      const status = res.status >= 400 && res.status < 600 ? res.status : 502;
      throw Object.assign(new Error(friendly), { status, code });
    }

    const hqStoreId = String(data.storeId || resolvedStoreId || '').trim();
    if (!isSupRole(user) && !resolvedCustomerId && hqStoreId && !canAgentAccessStore(hqStoreId)) {
      throw Object.assign(new Error('该订单属于其他店铺，当前账号无权查看'), { status: 403, code: 'FORBIDDEN' });
    }

    const rawImageUrl = String(data.imageUrl || '').trim();
    let parsedImgUrl;
    let parsedBaseUrl;
    try {
      parsedImgUrl = new URL(rawImageUrl);
      parsedBaseUrl = new URL(omsBaseUrl);
    } catch {
      throw Object.assign(new Error('HQ 返回了无效的图片地址'), { status: 502, code: 'POSTER_INVALID_URL' });
    }
    if (parsedImgUrl.origin !== parsedBaseUrl.origin) {
      throw Object.assign(new Error('HQ 返回的图片地址不在同源域名内，已拦截'), { status: 502, code: 'POSTER_UNTRUSTED_URL' });
    }

    const filename = String(data.filename || `VialCove_${data.orderNo || 'Order'}_${String(data.lang || 'EN').toUpperCase()}.jpg`)
      .replace(/[^A-Za-z0-9._-]/g, '_')
      .slice(0, 120);
    const mimeType = /^image\/(jpeg|jpg|png|webp)$/i.test(String(data.mimeType || ''))
      ? String(data.mimeType).toLowerCase().replace('image/jpg', 'image/jpeg')
      : 'image/jpeg';
    const nowMs = Date.now();
    const expMs = parseIsoMs(data.expiresAt) || (nowMs + 14 * 60 * 1000);
    const expiresAtMs = Math.min(expMs, nowMs + 15 * 60 * 1000);

    prunePosterTokenCache(nowMs);
    const posterToken = `pt_${crypto.randomBytes(18).toString('base64url')}`;
    posterTokenCache.set(posterToken, {
      ownerUsername: String(user.username || '').trim().toLowerCase(),
      ownerRole: user.role || 'agent',
      customerId: resolvedCustomerId,
      storeId: hqStoreId,
      imageUrl: rawImageUrl,
      filename,
      mimeType,
      buffer: null,
      expiresAtMs,
      createdAtMs: nowMs,
    });

    // Merge HQ recentOrders with local mirrored formal orders so agents can switch across orders cleanly.
    const recentByKey = new Map();
    const pushRecent = (item) => {
      const no = String(item?.orderNo || item?.orderNumber || '').trim();
      const key = normalizeOrderNumberKey(no);
      if (!key) return;
      if (!recentByKey.has(key)) {
        recentByKey.set(key, {
          orderNo: no,
          storeId: String(item.storeId || '').trim(),
          status: String(item.status || item.orderStatus || '').trim(),
          isPaid: item.isPaid !== false,
          total: String(item.total || (item.amount !== undefined ? `${item.amount} ${item.currency || 'USD'}` : '')).trim(),
          createdAt: item.createdAt || item.paidAt || item.placedAt || null,
        });
      }
    };
    if (Array.isArray(data.recentOrders)) {
      for (const ro of data.recentOrders) {
        if (!isSupRole(user) && ro?.storeId && !canAgentAccessStore(ro.storeId)) continue;
        pushRecent(ro);
      }
    }
    for (const mo of mirrorOrders) {
      pushRecent({
        orderNo: mo.order_number,
        storeId: mo.store_id,
        status: mo.order_status,
        isPaid: true,
        amount: mo.amount,
        currency: mo.currency || 'USD',
        paidAt: mo.paid_at,
        placedAt: mo.placed_at,
      });
    }
    if (data.orderNo) {
      pushRecent({ orderNo: data.orderNo, storeId: hqStoreId, status: 'paid', isPaid: true });
    }
    const recentOrders = [...recentByKey.values()]
      .sort((a, b) => (parseIsoMs(b.createdAt) || 0) - (parseIsoMs(a.createdAt) || 0))
      .slice(0, 8);

    const encToken = encodeURIComponent(posterToken);
    return {
      ok: true,
      customerId: resolvedCustomerId,
      posterToken,
      imageProxyUrl: `/api/crm/orders/poster/image?token=${encToken}`,
      downloadUrl: `/api/crm/orders/poster/image?token=${encToken}&download=1`,
      cacheHit: Boolean(data.cacheHit),
      renderMs: Number(data.renderMs) || 0,
      orderNo: String(data.orderNo || hqParams.orderNo || ''),
      storeId: hqStoreId,
      storeDomain: String(data.storeDomain || ''),
      lang: String(data.lang || lang),
      langSource: String(data.langSource || ''),
      maskPrivacy: Boolean(data.maskPrivacy ?? maskPrivacy),
      maskPrivacyLocked: forceMaskPrivacy,
      width: Number(data.width) || 0,
      height: Number(data.height) || 0,
      sizeBytes: Number(data.sizeBytes) || 0,
      mimeType,
      filename,
      expiresAt: new Date(expiresAtMs).toISOString(),
      trackingNumber: String(data.trackingNumber || ''),
      trackingState: String(data.trackingState || ''),
      photoCounts: data.photoCounts && typeof data.photoCounts === 'object'
        ? { supplier: Number(data.photoCounts.supplier) || 0, forwarder: Number(data.photoCounts.forwarder) || 0 }
        : { supplier: 0, forwarder: 0 },
      recentOrders,
    };
  }

  /**
   * Streams the cached/signed HQ poster JPEG through SCRM same-origin (satisfies CSP img-src 'self' & zero external browser calls).
   */
  async function fetchOrderPosterImage(token, user) {
    if (!user) throw Object.assign(new Error('Unauthorized'), { status: 401, code: 'UNAUTHORIZED' });
    if (user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403, code: 'FORBIDDEN' });
    const cleanToken = String(token || '').trim();
    if (!cleanToken) throw Object.assign(new Error('缺少图片令牌'), { status: 400, code: 'MISSING_TOKEN' });

    const nowMs = Date.now();
    prunePosterTokenCache(nowMs);
    const entry = posterTokenCache.get(cleanToken);
    if (!entry || entry.expiresAtMs <= nowMs) {
      posterTokenCache.delete(cleanToken);
      throw Object.assign(new Error('履约图临时链接已过期，请重新生成'), { status: 410, code: 'LINK_EXPIRED' });
    }
    const actor = String(user.username || '').trim().toLowerCase();
    if (entry.ownerUsername !== actor && !isSupRole(user)) {
      throw Object.assign(new Error('无权访问该履约图片'), { status: 403, code: 'FORBIDDEN' });
    }
    if (entry.buffer && Buffer.isBuffer(entry.buffer)) {
      return { buffer: entry.buffer, mimeType: entry.mimeType, filename: entry.filename, sizeBytes: entry.buffer.length };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    let res;
    try {
      res = await posterFetchImpl(entry.imageUrl, { method: 'GET', signal: controller.signal });
    } catch (err) {
      clearTimeout(timer);
      throw Object.assign(new Error(`拉取履约图片失败：${err?.name === 'AbortError' ? '超时' : (err?.message || '网络异常')}`), { status: 502, code: 'POSTER_IMAGE_FETCH_FAILED' });
    }
    clearTimeout(timer);

    if (res.status === 410) {
      posterTokenCache.delete(cleanToken);
      throw Object.assign(new Error('履约图临时链接已过期，请重新生成'), { status: 410, code: 'LINK_EXPIRED' });
    }
    if (!res.ok) {
      throw Object.assign(new Error(`拉取履约图片失败（HTTP ${res.status}）`), { status: 502, code: 'POSTER_IMAGE_FETCH_FAILED' });
    }
    const ct = String(res.headers?.get?.('content-type') || entry.mimeType || 'image/jpeg').split(';')[0].trim().toLowerCase();
    if (!ct.startsWith('image/')) {
      throw Object.assign(new Error('HQ 返回的履约图内容类型异常'), { status: 502, code: 'POSTER_INVALID_IMAGE' });
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > POSTER_MAX_BYTES) {
      throw Object.assign(new Error('履约图片大小超出安全限制'), { status: 502, code: 'POSTER_INVALID_SIZE' });
    }
    entry.buffer = buf;
    entry.mimeType = ct;
    return { buffer: buf, mimeType: ct, filename: entry.filename, sizeBytes: buf.length };
  }

  /**
   * PRD SCRM-006: Promote due SQLite-persisted 25m abandoned cooldown todos to active (survives server restarts!).
   */
  function processDueCooldownTodos(nowMs = Date.now()) {
    const nowIso = new Date(nowMs).toISOString();
    const due = db.prepare(`
      SELECT id, customer_id, store_id, title
      FROM crm_todos
      WHERE status = 'pending_cooldown' AND due_at <= ?
      ORDER BY due_at ASC
      LIMIT 100
    `).all(nowIso);

    const activated = [];
    for (const row of due) {
      const info = db.prepare(`
        UPDATE crm_todos
        SET status = 'active', activated_at = ?, updated_at = ?
        WHERE id = ? AND status = 'pending_cooldown'
      `).run(nowIso, nowIso, row.id);
      if (info.changes > 0) {
        activated.push(row);
        onBroadcast(row.customer_id, {
          type: 'todo:changed',
          customerId: row.customer_id,
          todoId: row.id,
          action: 'cooldown_activated',
        });
      }
    }
    return { activatedCount: activated.length, activated };
  }

  async function catchUpFromOms(customBaseUrl = omsBaseUrl, customSecret = omsSecret) {
    if (!customBaseUrl) return { ok: false, skipped: true, reason: 'OMS URL not configured' };
    const curRow = db.prepare(`SELECT value FROM crm_sync_state WHERE key = 'last_oms_cursor'`).get();
    let cursor = curRow ? Number(curRow.value) || 0 : 0;
    let pulled = 0;
    let pages = 0;
    const writeCatchUpState = (ok, errMsg = null) => {
      try {
        const prevRow = db.prepare(`SELECT value FROM crm_sync_state WHERE key = 'last_oms_catchup'`).get();
        const prevObj = prevRow ? safeJsonParse(prevRow.value, {}) : {};
        const prevFails = Number(prevObj?.consecutiveFailures || 0);
        const nowAt = new Date().toISOString();
        const payload = {
          at: nowAt,
          ok: Boolean(ok),
          pulled,
          lastCursor: cursor,
          pages,
          consecutiveFailures: ok ? 0 : prevFails + 1,
          error: ok ? null : String(errMsg || 'unknown error').slice(0, 240),
        };
        db.prepare(`
          INSERT INTO crm_sync_state(key, value, updated_at) VALUES ('last_oms_catchup', ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `).run(JSON.stringify(payload), nowAt);
      } catch {}
    };

    try {
      while (pages < 100) {
        pages += 1;
        const candidates = [
          `/wp-json/scrm-bridge/v1/orders?cursor=${cursor}&limit=100`,
          `/api/oms/v1/orders/changes?cursor=${cursor}&limit=100`,
        ];
        let res = null;
        for (const pathAndQuery of candidates) {
          const headers = { Accept: 'application/json', ...signGetHeaders(customSecret, pathAndQuery) };
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 15_000);
          try {
            res = await fetch(`${customBaseUrl.replace(/\/+$/, '')}${pathAndQuery}`, { method: 'GET', headers, signal: controller.signal });
          } finally {
            clearTimeout(timer);
          }
          if (res.status !== 404) break;
        }
        if (!res || !res.ok) throw new Error(`OMS catch-up HTTP ${res ? res.status : 'none'}`);
        const data = await res.json();
        const items = Array.isArray(data.items) ? data.items : [];
        for (const ord of items) {
          ingestOmsEvent({
            eventId: null,
            eventType: ord.recordKind === 'abandoned' ? 'oms.checkout.abandoned' : 'oms.order.upserted',
            envelope: { order: ord, isHistoricalBackfill: Boolean(ord.isHistoricalBackfill), changeSeq: ord.changeSeq },
          });
          pulled += 1;
        }
        const nextCursor = Number(data.nextCursor || cursor);
        if (nextCursor > cursor) {
          cursor = nextCursor;
          db.prepare(`
            INSERT INTO crm_sync_state(key, value, updated_at) VALUES ('last_oms_cursor', ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
          `).run(String(cursor), new Date().toISOString());
        }
        if (!data.hasMore || items.length === 0) break;
      }
      writeCatchUpState(true, null);
      return { ok: true, pulled, lastCursor: cursor, pages };
    } catch (err) {
      writeCatchUpState(false, err?.message || String(err));
      throw err;
    }
  }

  async function refreshCustomerFingerprints(customerId, user) {
    if (!canUserAccessCustomer(user, customerId)) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
    const { rootId, memberIds } = resolveCluster(customerId);
    const nowMs = Date.now();
    const lastMs = refreshTimestamps.get(rootId) || 0;
    if (nowMs - lastMs < REFRESH_COOLDOWN_MS) {
      const retryAfterSec = Math.ceil((REFRESH_COOLDOWN_MS - (nowMs - lastMs)) / 1000);
      throw Object.assign(new Error(`刷新过于频繁，请 ${retryAfterSec} 秒后再试`), { status: 429, retryAfterSec });
    }
    refreshTimestamps.set(rootId, nowMs);

    const ph = memberIds.map(() => '?').join(', ');
    const members = db.prepare(`SELECT * FROM crm_customers WHERE id IN (${ph})`).all(...memberIds);
    const phones = Array.from(new Set(members.map((m) => m.primary_phone).filter(Boolean)));
    const emails = Array.from(new Set(members.map((m) => m.primary_email).filter(Boolean)));
    const touchpoints = db.prepare(`SELECT DISTINCT store_id, store_domain, store_customer_id FROM crm_store_touchpoints WHERE customer_id IN (${ph})`).all(...memberIds);

    const refreshed = [];
    const warnings = [];

    await Promise.all(
      touchpoints.map(async (tp) => {
        const store = resolveStore(tp.store_id, tp.store_domain);
        if (!store.apiBaseUrl) return;
        // Ordered multi-key fallback: handles WA-phone + email-only storefront merges seamlessly
        const queryKeys = [];
        for (const p of phones) queryKeys.push(new URLSearchParams({ phone: p }).toString());
        for (const e of emails) queryKeys.push(new URLSearchParams({ email: e }).toString());
        if (tp.store_customer_id) queryKeys.push(new URLSearchParams({ storeCustomerId: String(tp.store_customer_id) }).toString());
        if (queryKeys.length === 0) return;

        const baseUrl = store.apiBaseUrl.replace(/\/+$/, '');
        const bases = ['/api/scrm/customers/snapshot', '/wp-json/scrm-bridge/v1/customers/snapshot'];
        let confirmedBase = null;
        let lastErr = null;
        for (const qs of queryKeys) {
          const candidateBases = confirmedBase ? [confirmedBase] : bases;
          for (const basePath of candidateBases) {
            const p = `${basePath}?${qs}`;
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 8_000);
            try {
              const res = await fetch(`${baseUrl}${p}`, {
                method: 'GET',
                headers: { Accept: 'application/json', ...signGetHeaders(store.webhookSecret, p) },
                signal: controller.signal,
              });
              clearTimeout(timer);
              if (res.status === 404) {
                const errBody = await res.json().catch(() => null);
                const errCode = errBody?.code || errBody?.error || '';
                if (errCode === 'CUSTOMER_NOT_FOUND') {
                  // Route is live; this lookup key is absent on this store -> try next key (e.g. email)
                  confirmedBase = basePath;
                  break;
                }
                continue;
              }
              if (!res.ok) throw new Error(`HTTP ${res.status}`);
              const data = await res.json();
              if (data && data.customer) {
                ingestStorefrontEvent({
                  eventId: null,
                  eventType: 'customer.identified',
                  envelope: { storeId: store.storeId, storeDomain: store.storeDomain, customer: data.customer },
                });
                refreshed.push(store.storeDomain);
              }
              return;
            } catch (err) {
              clearTimeout(timer);
              lastErr = err;
            }
          }
        }
        if (lastErr) {
          warnings.push(`${store.storeDomain}: ${lastErr.name === 'AbortError' ? '独立站实时拉取超时，保留上次缓存快照' : lastErr.message}`);
        }
      })
    );

    return { ok: true, customerId: rootId, refreshed, warnings, customer: getCustomer360(rootId, user) };
  }

  function buildCollisionBanner(members, touchpoints) {
    const distinctStores = new Map();
    for (const tp of touchpoints) {
      if (!distinctStores.has(tp.store_id)) {
        const st = resolveStore(tp.store_id, tp.store_domain);
        distinctStores.set(tp.store_id, {
          storeId: tp.store_id,
          storeDomain: tp.store_domain,
          mediaBuyer: tp.media_buyer || st.mediaBuyer,
          mediaBuyerLabel: st.mediaBuyerLabel || tp.media_buyer || tp.store_id,
        });
      }
    }
    if (distinctStores.size < 2) return null;

    const latestContact = members
      .filter((m) => m.last_contact_at)
      .sort((a, b) => parseIsoMs(b.last_contact_at) - parseIsoMs(a.last_contact_at))[0] || null;
    const storeText = [...distinctStores.values()].map((s) => {
      const sid = String(s.storeId || '').trim();
      const lbl = String(s.mediaBuyerLabel || '').trim();
      if (!lbl || lbl.toLowerCase() === sid.toLowerCase()) return sid;
      return `${sid} ${lbl}`;
    }).join(' / ');
    const contactText = latestContact
      ? `最近人工跟进：[${latestContact.last_contact_by}] 于 ${latestContact.last_contact_at} 通过 [${latestContact.last_contact_channel}] 联系`
      : '尚无人工联系记录';

    return {
      active: true,
      stores: [...distinctStores.values()],
      lastContactBy: latestContact?.last_contact_by || null,
      lastContactChannel: latestContact?.last_contact_channel || null,
      lastContactAt: latestContact?.last_contact_at || null,
      text: `跨站老客（涉及：${storeText}）｜${contactText}`,
    };
  }

  function sanitizeTodoDetailForViewer(detail, vm) {
    if (!detail || typeof detail !== 'object' || (!vm?.isMasked && !vm?.bodyMasking)) return detail;
    const out = { ...detail };
    if (vm.isMasked) {
      if (out.email) out.email = piiGuard.maskEmail(out.email);
      if (out.fromEmail) out.fromEmail = piiGuard.maskEmail(out.fromEmail);
      if (out.toEmail) out.toEmail = piiGuard.maskEmail(out.toEmail);
      if (out.phone) out.phone = piiGuard.maskPhone(out.phone);
    }
    if (vm.bodyMasking) {
      if (out.subject) out.subject = piiGuard.maskBodyText(out.subject);
      if (out.snippet) out.snippet = piiGuard.maskBodyText(out.snippet);
      if (out.preview) out.preview = piiGuard.maskBodyText(out.preview);
      if (out.lastEventText) out.lastEventText = piiGuard.maskBodyText(out.lastEventText);
    }
    return out;
  }

  function isLegacyStoreId(storeId) {
    const s = String(storeId || '').trim().toLowerCase();
    return s === 'legacy_site' || s.startsWith('legacy_');
  }

  function isOrderVisibleInAgentScope(o, boundSet, user) {
    if (!boundSet) return true;
    if (o.store_id && (boundSet.has(o.store_id) || isPublicStandardStoreId(o.store_id))) return true;
    const isManualOrLegacy = o.store_id === 'chat_sale' || isLegacyStoreId(o.store_id) || String(o.oms_order_id || '').startsWith('manual_');
    if (isManualOrLegacy) {
      return isSameAgentActor(o.media_buyer, user) || (!o.media_buyer && boundSet.size > 0);
    }
    return false;
  }

  function resolveClusterInitiation({ root, members = [], waTps = [], isCrossIsolated = false, selfSite = '' } = {}) {
    const cleanSelf = normalizeMediaBuyer(selfSite || '').toLowerCase();
    const selfCanon = cleanSelf === 'mangguo' ? 'mango' : cleanSelf;
    const normSite = (s) => {
      const low = normalizeMediaBuyer(s || '').toLowerCase();
      return low === 'mangguo' ? 'mango' : low;
    };
    const fromWaRow = (w) => {
      if (!w || (!w.initiated_by && !w.initiation_channel)) return null;
      const detail = safeJsonParse(w.initiation_detail_json, {});
      return formatInitiationOutput({
        initiatedBy: w.initiated_by,
        channel: w.initiation_channel,
        initiatedAt: w.first_message_at || null,
        siteId: w.site_id || '',
        greetingEligible: Boolean(detail.isLive && detail.isFirstTouchEver && w.initiated_by === 'customer'),
        detail,
      });
    };
    const fromCustRow = (m) => {
      if (!m || (!m.initiated_by && !m.initiation_channel)) return null;
      return formatInitiationOutput({
        initiatedBy: m.initiated_by,
        channel: m.initiation_channel,
        initiatedAt: m.initiated_at || null,
        siteId: m.initiation_site || '',
        greetingEligible: Boolean(m.greeting_eligible),
        detail: safeJsonParse(m.initiation_detail_json, {}),
      });
    };
    const byEarliest = (a, b) => (parseIsoMs(a?.initiatedAt) || Number.MAX_SAFE_INTEGER) - (parseIsoMs(b?.initiatedAt) || Number.MAX_SAFE_INTEGER);

    if (isCrossIsolated && selfCanon) {
      const myWaInits = (Array.isArray(waTps) ? waTps : [])
        .filter((w) => normSite(w.site_id) === selfCanon)
        .map(fromWaRow)
        .filter(Boolean)
        .sort(byEarliest);
      if (myWaInits.length) return myWaInits[0];
      const myCustInits = [root, ...(Array.isArray(members) ? members : [])]
        .filter((m) => m && normSite(m.initiation_site) === selfCanon)
        .map(fromCustRow)
        .filter(Boolean)
        .sort(byEarliest);
      return myCustInits[0] || null;
    }

    const custInits = [root, ...(Array.isArray(members) ? members : [])]
      .map(fromCustRow)
      .filter(Boolean)
      .sort(byEarliest);
    if (custInits.length) return custInits[0];
    const waInits = (Array.isArray(waTps) ? waTps : [])
      .map(fromWaRow)
      .filter(Boolean)
      .sort(byEarliest);
    return waInits[0] || null;
  }

  function getCustomer360(customerId, user) {
    if (!canUserAccessCustomer(user, customerId)) {
      throw Object.assign(new Error('Forbidden: no touchpoint access to this customer'), { status: 403 });
    }
    const vm = getViewerMode(user);
    const boundSet = vm.isCrossIsolated ? getAgentBoundStoreSet(user) : null;
    const allowedSiteSet = new Set(getUserAllowedSites(user));
    const myAgentKey = user?.role === 'agent' ? agentKeyOf(user) : '';

    const { rootId, memberIds, links } = resolveCluster(customerId);
    const ph = memberIds.map(() => '?').join(', ');
    const members = db.prepare(`SELECT * FROM crm_customers WHERE id IN (${ph}) ORDER BY created_at ASC`).all(...memberIds);
    const root = members.find((m) => m.id === rootId) || members[0];
    if (!root) return null;

    const allTouchpoints = db.prepare(`SELECT * FROM crm_store_touchpoints WHERE customer_id IN (${ph}) ORDER BY last_seen_at DESC`).all(...memberIds);
    const allWaTouchpoints = db.prepare(`SELECT * FROM crm_wa_touchpoints WHERE customer_id IN (${ph}) ORDER BY last_message_at DESC`).all(...memberIds);
    const allFingerprints = db.prepare(`SELECT * FROM crm_customer_fingerprints WHERE customer_id IN (${ph}) ORDER BY updated_at DESC`).all(...memberIds);
    const allOrders = db.prepare(`SELECT * FROM scrm_orders_mirror WHERE customer_id IN (${ph}) ORDER BY COALESCE(placed_at, synced_at) DESC`).all(...memberIds);
    const allLegacyManualOrders = db.prepare(`SELECT * FROM legacy_manual_orders WHERE customer_id IN (${ph}) ORDER BY placed_at DESC`).all(...memberIds);
    const allTodos = db.prepare(`
      SELECT * FROM crm_todos
      WHERE customer_id IN (${ph})
      ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'pending_cooldown' THEN 1 ELSE 2 END,
               CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END,
               created_at DESC
      LIMIT 50
    `).all(...memberIds);
    const allTimeline = db.prepare(`
      SELECT * FROM crm_timeline_events
      WHERE customer_id IN (${ph})
      ORDER BY occurred_at DESC, created_at DESC
      LIMIT 100
    `).all(...memberIds);

    // Option 1A: strict single-agent store isolation for private media-buyer stores;
    // public standard SEO stores (s0001 / v2) automatically follow any agent who already has access to the customer,
    // while standard-site active todos follow agents actively chatting with the customer on WhatsApp.
    const touchpoints = boundSet ? allTouchpoints.filter((tp) => isStoreVisibleInAgentScope(tp.store_id, boundSet)) : allTouchpoints;
    const waTouchpoints = vm.isCrossIsolated
      ? allWaTouchpoints.filter((w) => allowedSiteSet.has(String(w.site_id || '').trim().toLowerCase()))
      : allWaTouchpoints;
    const hasMyWaFollowup = waTouchpoints.length > 0;
    const fingerprints = boundSet ? allFingerprints.filter((f) => isStoreVisibleInAgentScope(f.store_id, boundSet)) : allFingerprints;
    const orders = boundSet ? allOrders.filter((o) => isOrderVisibleInAgentScope(o, boundSet, user)) : allOrders;
    const legacyManualOrders = vm.isCrossIsolated
      ? allLegacyManualOrders.filter((l) => allowedSiteSet.has(String(l.source_site || '').trim().toLowerCase()))
      : allLegacyManualOrders;
    const todos = vm.isCrossIsolated
      ? allTodos.filter((t) =>
          (boundSet && boundSet.has(t.store_id)) ||
          allowedSiteSet.has(String(t.assigned_site || '').trim().toLowerCase()) ||
          (hasMyWaFollowup && isPublicStandardStoreId(t.store_id))
        )
      : allTodos;
    const timeline = vm.isCrossIsolated
      ? allTimeline.filter((e) => {
          const isManualStore = isLegacyStoreId(e.store_id) || e.store_id === 'chat_sale';
          if (e.store_id && !isManualStore && boundSet && !isStoreVisibleInAgentScope(e.store_id, boundSet)) return false;
          const act = String(e.actor || '').trim().toLowerCase();
          if (act && !['system', 'oms', 'storefront', 'email', '17track'].includes(act) && !isSameAgentActor(act, user)) return false;
          return true;
        })
      : allTimeline;

    const { phones, emails } = collectClusterIdentities(memberIds, members);
    const allowRepurchaseTag = !vm.isCrossIsolated || hasDeliveredOrderInScope(orders, legacyManualOrders);
    const rawSystemTags = Array.from(new Set(members.flatMap((m) => safeJsonParse(m.tags_json, []))));
    const systemTags = allowRepurchaseTag ? rawSystemTags : rawSystemTags.filter((t) => t !== REPURCHASE_TAG);
    const allAgentProfiles = loadAgentProfiles(memberIds);
    const myProfile = myAgentKey
      ? (allAgentProfiles.find((p) => p.agentSite === myAgentKey) || { agentSite: myAgentKey, agentName: user.name || myAgentKey, aliasName: '', notes: '', tags: [], updatedAt: '' })
      : null;
    const agentProfiles = vm.isCrossIsolated ? (myProfile ? [myProfile] : []) : allAgentProfiles;
    const rawAllTags = vm.isCrossIsolated
      ? Array.from(new Set([...systemTags, ...(myProfile?.tags || [])]))
      : Array.from(new Set([...systemTags, ...allAgentProfiles.flatMap((p) => p.tags || [])]));
    const allTags = allowRepurchaseTag ? rawAllTags : rawAllTags.filter((t) => t !== REPURCHASE_TAG);
    const coAgents = vm.isCrossIsolated ? [] : buildCoAgents(touchpoints, waTouchpoints);
    const rawAddress = members.map((m) => safeJsonParse(m.address_json, null)).find(Boolean) || null;
    const address = vm.isMasked ? piiGuard.maskShippingAddress(rawAddress) : rawAddress;
    const birthday = members.map((m) => m.birthday).find(Boolean) || null;
    const language = members.map((m) => m.language).find(Boolean) || null;

    const customerPreferredStores = Array.from(new Set([
      ...touchpoints.map((tp) => tp.store_id),
      ...orders.map((o) => o.store_id),
    ].filter(Boolean)));
    const parsedOrders = orders.map((o) => {
      const rawShipAddr = safeJsonParse(o.shipping_address_json, null);
      const baseItems = safeJsonParse(o.items_json, []).map((it) => {
        if (!it || typeof it !== 'object') return it;
        const rawImg = String(it.imageUrl || it.image_url || it.thumbnail || '').trim();
        if (!rawImg) return it;
        const proxied = registerCatalogImageUrl(rawImg);
        return proxied && proxied !== it.imageUrl ? { ...it, imageUrl: proxied } : it;
      });
      const isAbandonedOrder = o.record_kind === 'abandoned' || o.order_status === 'abandoned';
      const parsedPricing = safeJsonParse(o.pricing_json, {});
      const enriched = enrichZeroAmountAbandonedOrder(o.amount, baseItems, isAbandonedOrder);
      const isAmountEstimated = Boolean(enriched.amountEstimated || (isAbandonedOrder && parsedPricing && parsedPricing.amountEstimated));
      return {
        omsOrderId: o.oms_order_id,
        recordKind: o.record_kind,
        storeId: o.store_id,
        storeDomain: o.store_domain,
        externalOrderId: o.external_order_id,
        checkoutId: o.checkout_id,
        checkoutUrl: rewriteCheckoutUrlForViewer(o.checkout_url, user, customerPreferredStores),
        orderNumber: o.order_number,
        orderRelationType: o.order_relation_type,
        parentOrderNumber: o.parent_order_number,
        parentOrderId: o.parent_order_id,
        convertedOrderId: o.converted_order_id,
        orderStatus: o.order_status,
        fulfillmentStatus: o.fulfillment_status,
        amount: enriched.amount,
        amountEstimated: isAmountEstimated,
        refundedAmount: o.refunded_amount,
        currency: o.currency,
        paymentMethod: o.payment_method,
        mediaBuyer: o.media_buyer,
        placedAt: o.placed_at,
        paidAt: o.paid_at,
        shippedAt: o.shipped_at,
        deliveredAt: o.delivered_at,
        items: enriched.items,
        pricing: parsedPricing,
        shipments: safeJsonParse(o.shipments_json, []),
        relatedChildOrders: safeJsonParse(o.related_child_orders_json, []),
        shippingAddress: vm.isMasked ? piiGuard.maskShippingAddress(rawShipAddr) : rawShipAddr,
        note: vm.bodyMasking ? piiGuard.maskBodyText(o.note) : o.note,
        recoveryMail: sanitizeRecoveryMailMeta({
          ...safeJsonParse(o.recovery_mail_meta_json, {}),
          status: o.recovery_mail_status || undefined,
          stage: o.recovery_mail_stage || undefined,
          lastSentAt: o.recovery_mail_sent_at || undefined,
          clickedAt: o.recovery_mail_clicked_at || undefined,
        }),
        isHistoricalBackfill: Boolean(o.is_historical_backfill),
        updatedAt: o.updated_at,
      };
    });

    // Order summary strip metrics (PRD SCRM-005)
    let paidCount = 0;
    let totalSpent = 0;
    let activeAbandonedCount = 0;
    let inTransitOrExceptionCount = 0;
    for (const o of parsedOrders) {
      if (o.recordKind === 'abandoned') {
        if (!o.convertedOrderId) activeAbandonedCount += 1;
      } else {
        if (isRealPaidOrderRow(o)) {
          paidCount += 1;
          totalSpent += Math.max(0, Number(o.amount || 0) - Number(o.refundedAmount || 0));
        }
        if (['label_created', 'in_transit', 'out_for_delivery', 'exception', 'expired'].includes(o.fulfillmentStatus)) {
          inTransitOrExceptionCount += 1;
        }
      }
    }

    const linkedIdentities = links.map((l) => {
      const m = members.find((x) => x.id === l.linked_customer_id);
      return {
        linkId: l.id,
        linkedCustomerId: l.linked_customer_id,
        name: vm.isMasked
          ? piiGuard.maskDisplayName(m?.name || l.linked_customer_id, { firstName: m?.first_name, lastName: m?.last_name, fallbackPhone: m?.primary_phone, fallbackEmail: m?.primary_email })
          : (m?.name || l.linked_customer_id),
        phone: m?.primary_phone ? (vm.isMasked ? piiGuard.maskPhone(m.primary_phone) : m.primary_phone) : null,
        email: m?.primary_email ? (vm.isMasked ? piiGuard.maskEmail(m.primary_email) : m.primary_email) : null,
        linkedBy: vm.isCrossIsolated && !isSameAgentActor(l.linked_by_user_id, user) ? '系统' : (l.linked_by_name || l.linked_by_user_id),
        reason: l.link_reason,
        createdAt: l.created_at,
      };
    });

    const sharedNotes = vm.isCrossIsolated ? '' : members.map((m) => m.notes).filter(Boolean).join('\n');
    const scopedState = computeScopedTierAndStatus({
      root,
      members,
      allOrders,
      scopedOrders: orders,
      allFingerprints,
      scopedFingerprints: fingerprints,
      isCrossIsolated: vm.isCrossIsolated,
    });
    const shipName = extractBestShippingName(orders.length ? orders : allOrders);
    const outPhones = vm.isMasked ? phones.map(piiGuard.maskPhone) : phones;
    const outEmails = vm.isMasked ? emails.map(piiGuard.maskEmail) : emails;
    const maskedCanonicalName = vm.isMasked
      ? piiGuard.maskDisplayName(root.name, { firstName: root.first_name, lastName: root.last_name, shippingName: shipName, fallbackPhone: phones[0], fallbackEmail: emails[0] })
      : root.name;
    const maskedDisplayName = vm.isMasked
      ? piiGuard.maskDisplayName(root.name, { aliasName: myProfile?.aliasName, firstName: root.first_name, lastName: root.last_name, shippingName: shipName, fallbackPhone: phones[0], fallbackEmail: emails[0] })
      : ((myProfile?.aliasName || '').trim() || root.name);
    const lastContactRow = members
      .filter((m) => m.last_contact_at)
      .sort((a, b) => parseIsoMs(b.last_contact_at) - parseIsoMs(a.last_contact_at))[0] || null;
    const showLastContact = lastContactRow && (!vm.isCrossIsolated || isSameAgentActor(lastContactRow.last_contact_by, user));

    const rawFirstName = root.first_name || members.map((m) => m.first_name).find(Boolean) || null;
    const rawLastName = root.last_name || members.map((m) => m.last_name).find(Boolean) || null;

    return {
      id: rootId,
      name: maskedDisplayName,
      canonicalName: maskedCanonicalName,
      displayName: maskedDisplayName,
      firstName: vm.isMasked && piiGuard.looksLikePhone(rawFirstName) ? null : rawFirstName,
      lastName: vm.isMasked && piiGuard.looksLikePhone(rawLastName) ? null : rawLastName,
      primaryPhone: outPhones[0] || null,
      primaryEmail: outEmails[0] || null,
      phones: outPhones,
      emails: outEmails,
      hasPhone: phones.length > 0,
      hasEmail: emails.length > 0,
      piiMasked: Boolean(vm.isMasked),
      crossIsolated: Boolean(vm.isCrossIsolated),
      birthday,
      language,
      address,
      regionHint: detectRegionHint({ phones, address: rawAddress, language }),
      mediaBuyer: touchpoints[0]?.media_buyer || (vm.isCrossIsolated ? (user.site || '') : root.media_buyer || ''),
      canEditCoreState: isSupRole(user),
      waStatus: phones.length ? (members.some((m) => m.wa_status === 'registered') ? 'registered' : root.wa_status) : 'unregistered',
      tier: scopedState.tier,
      customerStatus: scopedState.customerStatus,
      explicitCustomerStatus: scopedState.explicitStatus,
      tags: allTags,
      systemTags,
      notes: myProfile ? myProfile.notes : (sharedNotes || agentProfiles.map((p) => p.notes ? `[${p.agentName}] ${p.notes}` : '').filter(Boolean).join('\n')),
      sharedNotes,
      agentProfiles,
      myProfile,
      coAgents,
      collisionBanner: vm.isCrossIsolated ? null : buildCollisionBanner(members, touchpoints),
      lastContactBy: showLastContact ? lastContactRow.last_contact_by : null,
      lastContactChannel: showLastContact ? lastContactRow.last_contact_channel : null,
      lastContactAt: showLastContact ? lastContactRow.last_contact_at : null,
      ...(() => {
        const primaryAttr = pickPrimaryAttribution(fingerprints);
        const initiation = resolveClusterInitiation({
          root,
          members,
          waTps: waTouchpoints,
          isCrossIsolated: vm.isCrossIsolated,
          selfSite: user?.site || user?.username || '',
        });
        return {
          sourceChannel: primaryAttr?.channel || '',
          attributionSummary: primaryAttr?.summary || '',
          attribution: primaryAttr || null,
          initiation,
        };
      })(),
      stores: (() => {
        const dedup = new Map();
        for (const tp of touchpoints) {
          const st = resolveStore(tp.store_id, tp.store_domain);
          const key = tp.store_id || tp.store_domain || '';
          const prev = dedup.get(key);
          if (!prev) {
            dedup.set(key, {
              storeId: tp.store_id,
              storeDomain: tp.store_domain || st.storeDomain,
              mediaBuyer: tp.media_buyer || st.mediaBuyer,
              mediaBuyerLabel: st.mediaBuyerLabel || tp.media_buyer,
              storeCustomerId: tp.store_customer_id,
              firstSeenAt: tp.first_seen_at,
              lastSeenAt: tp.last_seen_at,
            });
          } else {
            if (tp.first_seen_at && (!prev.firstSeenAt || parseIsoMs(tp.first_seen_at) < parseIsoMs(prev.firstSeenAt))) prev.firstSeenAt = tp.first_seen_at;
            if (tp.last_seen_at && (!prev.lastSeenAt || parseIsoMs(tp.last_seen_at) > parseIsoMs(prev.lastSeenAt))) prev.lastSeenAt = tp.last_seen_at;
            if (!prev.storeCustomerId && tp.store_customer_id) prev.storeCustomerId = tp.store_customer_id;
          }
        }
        return [...dedup.values()];
      })(),
      waTouchpoints: waTouchpoints.map((w) => ({
        siteId: w.site_id,
        waChatId: vm.isMasked ? piiGuard.tokenizeChatId(db, w.wa_chat_id) : w.wa_chat_id,
        legacyCustomerId: w.legacy_customer_id,
        lastMessageAt: w.last_message_at,
        lastPreview: vm.bodyMasking ? piiGuard.maskBodyText(w.last_preview) : w.last_preview,
        lastSide: w.last_side,
        firstSide: w.first_side || '',
        firstMessageAt: w.first_message_at || null,
        initiatedBy: w.initiated_by || '',
        initiationChannel: w.initiation_channel || '',
        canSendDirect: user.role === 'agent' ? allowedSiteSet.has(String(w.site_id || '').trim().toLowerCase()) : false,
      })),
      waAvatarChat: (() => {
        const tp = (user?.role === 'agent' ? waTouchpoints.find((w) => allowedSiteSet.has(String(w.site_id || '').trim().toLowerCase()) && w.wa_chat_id) : null) || waTouchpoints.find((w) => w.wa_chat_id);
        const pd = String(phones[0] || '').replace(/\D+/g, '');
        const raw = tp?.wa_chat_id || (pd.length >= 7 ? `${pd}@c.us` : '');
        if (!raw) return '';
        return vm.isMasked ? piiGuard.tokenizeChatId(db, raw) : raw;
      })(),
      fingerprints: fingerprints.map((f) => {
        const rawAttr = safeJsonParse(f.attribution_json, null);
        const normAttr = normalizeAttribution(rawAttr, f.store_domain || '');
        return {
          storeId: f.store_id,
          storeDomain: f.store_domain,
          storeCustomerId: f.store_customer_id,
          mediaBuyer: f.media_buyer,
          attribution: rawAttr ? { ...rawAttr, ...(normAttr ? { _norm: normAttr } : {}) } : null,
          attributionNorm: normAttr,
          firstVisitedAt: f.first_visited_at,
          lastVisitedAt: f.last_visited_at,
          dwellSeconds: Math.max(0, Number(f.dwell_seconds) || 0),
          followedProducts: safeJsonParse(f.followed_products_json, []),
          viewedProducts: safeJsonParse(f.viewed_products_json, []),
          cartItems: safeJsonParse(f.cart_items_json, []),
          purchasedProducts: safeJsonParse(f.purchased_products_json, []),
          tags: safeJsonParse(f.tags_json, []),
          autoEmailFunnel: sanitizeAutoEmailFunnel(safeJsonParse(f.auto_email_funnel_json, null)),
          updatedAt: f.updated_at,
          syncedAt: f.synced_at,
        };
      }),
      autoEmailSummary: summarizeAutoEmailTracking(
        parsedOrders,
        fingerprints.map((f) => ({ autoEmailFunnel: sanitizeAutoEmailFunnel(safeJsonParse(f.auto_email_funnel_json, null)) }))
      ),
      orderSummary: {
        paidCount,
        totalSpent: totalSpent.toFixed(2),
        activeAbandonedCount,
        inTransitOrExceptionCount,
        ...computeScopedCartAndAbandonedAmounts(fingerprints, parsedOrders),
      },
      emailSummary: emailService.getCustomerEmailSummary(memberIds, emails, boundSet ? [...boundSet] : null),
      orders: parsedOrders,
      legacyManualOrders: legacyManualOrders.map((l) => ({
        id: l.id,
        sourceSite: l.source_site,
        orderNumber: l.order_number,
        placedAt: l.placed_at,
        shippingStatus: l.shipping_status,
        migratedAt: l.migrated_at,
      })),
      todos: todos.map((t) => {
        const rawDet = safeJsonParse(t.detail_json, {});
        if (rawDet && typeof rawDet === 'object' && rawDet.checkoutUrl) {
          rawDet.checkoutUrl = rewriteCheckoutUrlForViewer(rawDet.checkoutUrl, user, customerPreferredStores);
        }
        return {
          id: t.id,
          storeId: t.store_id,
          assignedSite: t.assigned_site,
          kind: t.kind,
          status: t.status,
          priority: t.priority,
          badge: t.badge,
          refOrderId: t.ref_order_id,
          refTrackingNumber: t.ref_tracking_number,
          dueAt: t.due_at,
          activatedAt: t.activated_at,
          resolvedAt: t.resolved_at,
          resolvedReason: t.resolved_reason,
          title: vm.bodyMasking ? piiGuard.maskBodyText(t.title) : t.title,
          detail: sanitizeTodoDetailForViewer(rawDet, vm),
          createdAt: t.created_at,
        };
      }),
      linkedIdentities,
      timeline: timeline.map((e) => {
        const meta = sanitizeTodoDetailForViewer(safeJsonParse(e.meta_json, {}), vm);
        if (vm.isMasked && meta && typeof meta === 'object') {
          if (meta.toEmail) meta.toEmail = piiGuard.maskEmail(meta.toEmail);
          if (meta.fromEmail && e.category === 'email_inbound') meta.fromEmail = piiGuard.maskEmail(meta.fromEmail);
        }
        return {
          id: e.id,
          storeId: e.store_id,
          category: e.category,
          title: vm.bodyMasking ? piiGuard.maskBodyText(e.title) : e.title,
          detail: vm.bodyMasking ? piiGuard.maskBodyText(e.detail) : e.detail,
          actor: e.actor,
          meta,
          occurredAt: e.occurred_at,
        };
      }),
      updatedAt: root.updated_at,
    };
  }

  function listCustomers(filters = {}, user) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const vm = getViewerMode(user);
    const boundSet = vm.isCrossIsolated ? getAgentBoundStoreSet(user) : null;
    const allowedSiteSet = new Set(getUserAllowedSites(user));

    const q = String(filters.q || '').trim().toLowerCase();
    const filterKind = String(filters.filter || 'all');
    const storeFilter = String(filters.storeId || '').trim();
    const tierFilter = String(filters.tier || 'all').trim();
    const statusFilter = String(filters.customerStatus || 'all').trim();
    const tagFilter = String(filters.tag || '').trim().toLowerCase();
    const channelFilter = String(filters.channel || 'all').trim();
    const initiatedByFilter = String(filters.initiatedBy || 'all').trim();
    const initiationChannelFilter = String(filters.initiationChannel || 'all').trim();

    if (vm.isCrossIsolated && filterKind === 'cross_store') {
      return { items: [], total: 0 };
    }
    const searchCls = vm.isMasked && q ? piiGuard.classifyAgentSearchQuery(q) : { blocked: false, tail4: '' };
    if (searchCls.blocked) {
      return { items: [], total: 0, blockedPiiSearch: true };
    }

    // Only list cluster roots (exclude linked child rows so merged customers never duplicate!)
    const roots = db.prepare(`
      SELECT c.* FROM crm_customers c
      WHERE NOT EXISTS (
        SELECT 1 FROM crm_identity_links l
        WHERE l.linked_customer_id = c.id AND l.unlinked_at IS NULL
      )
      ORDER BY c.updated_at DESC
      LIMIT 20000
    `).all();

    const allStores = listStores();
    const storeMap = new Map(allStores.map((s) => [s.storeId, s]));
    const excludedSet = getExcludedPhones();
    const viewerAgentKey = user.role === 'agent' ? agentKeyOf(user) : '';
    const viewerCanEditCore = isSupRole(user);

    const items = [];
    for (const root of roots) {
      if (!canUserAccessCustomer(user, root.id)) continue;
      const { memberIds } = resolveCluster(root.id);
      const ph = memberIds.map(() => '?').join(', ');
      const members = db.prepare(`SELECT * FROM crm_customers WHERE id IN (${ph})`).all(...memberIds);
      const allTouchpoints = db.prepare(`SELECT * FROM crm_store_touchpoints WHERE customer_id IN (${ph})`).all(...memberIds);
      const allFingerprints = db.prepare(`SELECT * FROM crm_customer_fingerprints WHERE customer_id IN (${ph}) ORDER BY updated_at DESC`).all(...memberIds);
      const allWaTps = db.prepare(`SELECT site_id, wa_chat_id, legacy_customer_id, last_message_at, last_preview, last_side, first_side, first_message_at, initiated_by, initiation_channel, initiation_detail_json FROM crm_wa_touchpoints WHERE customer_id IN (${ph}) ORDER BY last_message_at DESC`).all(...memberIds);
      const allActiveTodos = db.prepare(`SELECT * FROM crm_todos WHERE customer_id IN (${ph}) AND status = 'active'`).all(...memberIds);
      const allOrderRows = db.prepare(`SELECT oms_order_id, store_id, media_buyer, order_number, order_status, order_relation_type, fulfillment_status, record_kind, converted_order_id, amount, refunded_amount, items_json, shipments_json, shipping_address_json, placed_at FROM scrm_orders_mirror WHERE customer_id IN (${ph}) ORDER BY COALESCE(placed_at, synced_at) DESC`).all(...memberIds);

      const touchpoints = boundSet ? allTouchpoints.filter((t) => isStoreVisibleInAgentScope(t.store_id, boundSet)) : allTouchpoints;
      const fingerprints = boundSet ? allFingerprints.filter((f) => isStoreVisibleInAgentScope(f.store_id, boundSet)) : allFingerprints;
      const waTps = vm.isCrossIsolated
        ? allWaTps.filter((w) => allowedSiteSet.has(String(w.site_id || '').trim().toLowerCase()))
        : allWaTps;
      const hasMyWaFollowup = waTps.length > 0;
      const activeTodos = vm.isCrossIsolated
        ? allActiveTodos.filter((t) =>
            (boundSet && boundSet.has(t.store_id)) ||
            allowedSiteSet.has(String(t.assigned_site || '').trim().toLowerCase()) ||
            (hasMyWaFollowup && isPublicStandardStoreId(t.store_id))
          )
        : allActiveTodos;
      const orderRows = boundSet ? allOrderRows.filter((o) => isOrderVisibleInAgentScope(o, boundSet, user)) : allOrderRows;

      const { phones, emails, waLids } = collectClusterIdentities(memberIds, members);
      const paidOrdersPre = orderRows.filter(isRealPaidOrderRow);
      if (allOrderRows.filter(isRealPaidOrderRow).length === 0 && phones.some((p) => isExcludedPhone(p, excludedSet))) continue;
      const allAgentProfiles = loadAgentProfiles(memberIds);
      const myProf = viewerAgentKey ? allAgentProfiles.find((p) => p.agentSite === viewerAgentKey) : null;
      const agentProfiles = vm.isCrossIsolated ? (myProf ? [myProf] : []) : allAgentProfiles;
      const allowRepurchaseTag = !vm.isCrossIsolated || hasDeliveredOrderInScope(orderRows);
      const rawTags = vm.isCrossIsolated
        ? Array.from(new Set([...members.flatMap((m) => safeJsonParse(m.tags_json, [])), ...(myProf?.tags || [])]))
        : Array.from(new Set([...members.flatMap((m) => safeJsonParse(m.tags_json, [])), ...allAgentProfiles.flatMap((p) => p.tags || [])]));
      const tags = allowRepurchaseTag ? rawTags : rawTags.filter((t) => t !== REPURCHASE_TAG);
      const coAgents = vm.isCrossIsolated ? [] : buildCoAgents(touchpoints, waTps);
      const storeIds = Array.from(new Set(touchpoints.map((t) => t.store_id)));
      const stores = storeIds.map((sid) => {
        const meta = storeMap.get(sid);
        const tp = touchpoints.find((t) => t.store_id === sid);
        return {
          storeId: sid,
          storeDomain: meta?.storeDomain || tp?.store_domain || '',
          mediaBuyer: tp?.media_buyer || meta?.mediaBuyer || '',
          mediaBuyerLabel: meta?.mediaBuyerLabel || tp?.media_buyer || '',
        };
      });

      if (storeFilter && !storeIds.includes(storeFilter)) continue;

      // Aggregate 12 user-specified atomic customer fields across the soft-linked cluster
      const rawAddress = members.map((m) => safeJsonParse(m.address_json, null)).find((a) => a && typeof a === 'object' && Object.values(a).some(Boolean)) || null;
      const primaryAddress = vm.isMasked ? piiGuard.maskShippingAddress(rawAddress) : rawAddress;
      const addressLine = primaryAddress
        ? [primaryAddress.street, primaryAddress.city, primaryAddress.state, primaryAddress.country].filter(Boolean).join(', ')
        : '';
      const postalCode = primaryAddress?.postalCode || primaryAddress?.postal_code || primaryAddress?.zip || '';
      const birthday = members.map((m) => m.birthday).find(Boolean) || null;
      const language = members.map((m) => m.language).find(Boolean) || '';

      const followedProducts = [];
      const viewedProducts = [];
      const cartItems = [];
      const purchasedProducts = [];
      const firstVisits = [];
      const lastVisits = [];
      const buyerLabels = new Set();
      const primaryAttr = pickPrimaryAttribution(fingerprints);
      const attributionSummary = primaryAttr?.summary || '';
      const sourceChannel = primaryAttr?.channel || '';

      for (const s of stores) {
        if (s.mediaBuyerLabel) buyerLabels.add(s.mediaBuyerLabel);
        else if (s.mediaBuyer) buyerLabels.add(s.mediaBuyer);
      }
      if (!vm.isCrossIsolated) {
        for (const m of members) {
          if (m.media_buyer && buyerLabels.size === 0) buyerLabels.add(m.media_buyer);
        }
      } else if (buyerLabels.size === 0 && user.name) {
        buyerLabels.add(user.name);
      }

      for (const fp of fingerprints) {
        if (fp.first_visited_at) firstVisits.push(fp.first_visited_at);
        if (fp.last_visited_at) lastVisits.push(fp.last_visited_at);
        const fpStore = storeMap.get(fp.store_id);
        if (fpStore?.mediaBuyerLabel) buyerLabels.add(fpStore.mediaBuyerLabel);
        else if (fp.media_buyer) buyerLabels.add(fp.media_buyer);
        for (const x of safeJsonParse(fp.followed_products_json, [])) if (x?.title) followedProducts.push(x);
        for (const x of safeJsonParse(fp.viewed_products_json, [])) if (x?.title) viewedProducts.push(x);
        for (const x of safeJsonParse(fp.cart_items_json, [])) if (x?.title) cartItems.push(x);
        for (const x of safeJsonParse(fp.purchased_products_json, [])) if (x?.title) purchasedProducts.push(x);
      }

      // Fallback purchased products from paid OMS mirrored orders if fingerprint snapshot has not synced yet
      if (purchasedProducts.length === 0) {
        const seenProd = new Map();
        for (const o of orderRows) {
          if (o.record_kind !== 'order' || o.order_status !== 'paid') continue;
          for (const it of safeJsonParse(o.items_json, [])) {
            const title = it?.title || it?.sku;
            if (!title) continue;
            const prev = seenProd.get(title) || 0;
            seenProd.set(title, prev + (Number(it.qty) || 1));
          }
        }
        for (const [title, totalQty] of seenProd.entries()) purchasedProducts.push({ title, totalQty });
      }

      firstVisits.sort((a, b) => parseIsoMs(a) - parseIsoMs(b));
      lastVisits.sort((a, b) => parseIsoMs(b) - parseIsoMs(a));
      const firstVisitedAt = firstVisits[0] || root.created_at || null;
      const lastVisitedAt = lastVisits[0] || null;
      const mediaBuyers = Array.from(buyerLabels);

      const hasException = activeTodos.some((t) => t.kind === 'logistics_exception') || orderRows.some((o) => o.fulfillment_status === 'exception');
      const hasExpired = activeTodos.some((t) => t.kind === 'logistics_expired') || orderRows.some((o) => o.fulfillment_status === 'expired');
      const hasAbandonedTodo = activeTodos.some((t) => t.kind === 'abandoned_checkout');
      const hasEmailReplyTodo = activeTodos.some((t) => t.kind === 'email_reply');
      const emailSummary = emailService.getCustomerEmailSummary(memberIds, emails, boundSet ? [...boundSet] : null);
      const isEmailOnly = phones.length === 0 && emails.length > 0;
      const hasWhatsApp = phones.length > 0 && (members.some((m) => m.wa_status === 'registered') || waTps.length > 0);
      const hasRepurchase = allowRepurchaseTag && tags.includes(REPURCHASE_TAG);
      const hasCart = cartItems.length > 0;
      const isCrossStore = vm.isCrossIsolated ? false : storeIds.length >= 2;
      const paidOrders = paidOrdersPre;
      const activeAbandonedCount = orderRows.filter((o) => o.record_kind === 'abandoned' && !o.converted_order_id).length;
      const scopedState = computeScopedTierAndStatus({
        root,
        members,
        allOrders: allOrderRows,
        scopedOrders: orderRows,
        allFingerprints,
        scopedFingerprints: fingerprints,
        isCrossIsolated: vm.isCrossIsolated,
      });
      const tier = scopedState.tier;
      const customerStatus = scopedState.customerStatus;
      const notes = vm.isCrossIsolated
        ? (myProf?.notes || '')
        : Array.from(new Set([
            ...(myProf?.notes ? [myProf.notes] : []),
            ...agentProfiles.map((p) => p.notes).filter(Boolean),
            ...members.map((m) => m.notes).filter(Boolean),
          ])).join('；');

      if (filterKind === 'email_only' && !isEmailOnly) continue;
      if (filterKind === 'abandoned_todo' && !hasAbandonedTodo) continue;
      if (filterKind === 'logistics_alert' && !hasException && !hasExpired) continue;
      if (filterKind === 'delivered_repurchase' && !hasRepurchase) continue;
      if (filterKind === 'has_cart' && !hasCart) continue;
      if (filterKind === 'cross_store' && !isCrossStore) continue;
      if (channelFilter === 'whatsapp' && !phones.length) continue;
      if (channelFilter === 'email_only' && !isEmailOnly) continue;
      if (tierFilter && tierFilter !== 'all') {
        if (tierFilter === 'none') {
          if (tier !== 'D') continue;
        } else if (tier !== tierFilter.toUpperCase()) {
          continue;
        }
      }
      if (statusFilter && statusFilter !== 'all') {
        if (statusFilter === 'none' ? Boolean(customerStatus) : customerStatus !== statusFilter) continue;
      }
      if (tagFilter && !tags.some((t) => String(t).toLowerCase().includes(tagFilter))) continue;

      const initiation = resolveClusterInitiation({
        root,
        members,
        waTps,
        isCrossIsolated: vm.isCrossIsolated,
        selfSite: user?.site || user?.username || '',
      });
      if (initiatedByFilter && initiatedByFilter !== 'all') {
        if (initiatedByFilter === 'none') {
          if (initiation) continue;
        } else if (initiation?.initiatedBy !== initiatedByFilter) {
          continue;
        }
      }
      if (initiationChannelFilter && initiationChannelFilter !== 'all') {
        if (initiation?.channel !== initiationChannelFilter) continue;
      }

      const shipName = extractBestShippingName(orderRows.length ? orderRows : allOrderRows);
      const displayName = vm.isMasked
        ? piiGuard.maskDisplayName(root.name, { aliasName: myProf?.aliasName, firstName: root.first_name, lastName: root.last_name, shippingName: shipName, fallbackPhone: phones[0], fallbackEmail: emails[0] })
        : ((myProf?.aliasName || '').trim() || root.name);
      const canonicalName = vm.isMasked
        ? piiGuard.maskDisplayName(root.name, { firstName: root.first_name, lastName: root.last_name, shippingName: shipName, fallbackPhone: phones[0], fallbackEmail: emails[0] })
        : root.name;

      if (q) {
        const trackingNums = orderRows.flatMap((o) => safeJsonParse(o.shipments_json, []).map((s) => s?.trackingNumber || '')).filter(Boolean);
        const hay = vm.isMasked
          ? [
              root.id,
              displayName,
              myProf?.aliasName || '',
              ...phones.map((p) => { const t4 = piiGuard.extractDigits(p).slice(-4); return t4 ? `${t4} 尾号${t4} 尾号 ${t4}` : ''; }),
              ...storeIds,
              ...mediaBuyers,
              ...tags,
              notes,
              tier,
              addressLine,
              postalCode,
              ...orderRows.map((o) => o.order_number),
              ...trackingNums,
              ...followedProducts.map((x) => x.title),
              ...viewedProducts.map((x) => x.title),
              ...cartItems.map((x) => x.title),
              ...purchasedProducts.map((x) => x.title),
            ].join(' ').toLowerCase()
          : [
              root.id,
              root.name,
              ...phones,
              ...emails,
              ...storeIds,
              ...mediaBuyers,
              ...coAgents.map((a) => `${a.siteId} ${a.name}`),
              ...agentProfiles.map((p) => p.aliasName).filter(Boolean),
              ...tags,
              notes,
              tier,
              addressLine,
              postalCode,
              ...orderRows.map((o) => o.order_number),
              ...trackingNums,
              ...followedProducts.map((x) => x.title),
              ...viewedProducts.map((x) => x.title),
              ...cartItems.map((x) => x.title),
              ...purchasedProducts.map((x) => x.title),
            ].join(' ').toLowerCase();
        if (!hay.includes(q)) continue;
      }

      // Pin priority: 0=logistics_exception (red), 1=logistics_expired (yellow), 2=abandoned_todo, 3=normal
      const pinRank = hasException ? 0 : hasExpired ? 1 : hasAbandonedTodo ? 2 : 3;
      const isUnlinkedPayment = phones.length === 0 && emails.length === 0 && paidOrders.length > 0;
      const badges = [];
      if (isUnlinkedPayment) badges.push({ kind: 'unlinked_payment', text: '待绑定付款单' });
      if (hasException) badges.push({ kind: 'exception', text: '物流异常' });
      if (hasExpired) badges.push({ kind: 'expired', text: '物流超时' });
      if (hasEmailReplyTodo) badges.push({ kind: 'email_reply', text: '邮件待回' });
      if (hasAbandonedTodo) badges.push({ kind: 'abandoned', text: '弃单待催付' });
      if (emailSummary.suppressed) badges.push({ kind: 'unsubscribed', text: '邮件已退订' });
      if (hasRepurchase) badges.push({ kind: 'repurchase', text: REPURCHASE_TAG });

      const totalSpent = paidOrders.reduce((sum, o) => sum + Math.max(0, (Number(o.amount) || 0) - (Number(o.refunded_amount) || 0)), 0).toFixed(2);
      const { cartAmount, cartQuantity, abandonedAmount, potentialAmount } = computeScopedCartAndAbandonedAmounts(fingerprints, orderRows, true);
      const latestOrder = orderRows.find((o) => o.record_kind === 'order') || null;
      const lastContactRow = members
        .filter((m) => m.last_contact_at)
        .sort((a, b) => parseIsoMs(b.last_contact_at) - parseIsoMs(a.last_contact_at))[0] || null;
      const showLastContact = lastContactRow && (!vm.isCrossIsolated || isSameAgentActor(lastContactRow.last_contact_by, user));
      const primaryWa = waTps[0] || null;
      const outPhones = vm.isMasked ? phones.map(piiGuard.maskPhone) : phones;
      const outEmails = vm.isMasked ? emails.map(piiGuard.maskEmail) : emails;
      const rawFirstName = root.first_name || members.map((m) => m.first_name).find(Boolean) || null;
      const rawLastName = root.last_name || members.map((m) => m.last_name).find(Boolean) || null;

      items.push({
        id: root.id,
        name: displayName,
        canonicalName,
        firstName: vm.isMasked && piiGuard.looksLikePhone(rawFirstName) ? null : rawFirstName,
        lastName: vm.isMasked && piiGuard.looksLikePhone(rawLastName) ? null : rawLastName,
        aliasName: (myProf?.aliasName || '').trim() || '',
        primaryPhone: outPhones[0] || null,
        phones: outPhones,
        primaryEmail: outEmails[0] || null,
        emails: outEmails,
        hasPhone: phones.length > 0,
        hasEmail: emails.length > 0,
        piiMasked: Boolean(vm.isMasked),
        crossIsolated: Boolean(vm.isCrossIsolated),
        address: primaryAddress,
        addressLine,
        postalCode,
        birthday,
        language,
        regionHint: detectRegionHint({ phones, address: rawAddress, language }),
        tier,
        customerStatus,
        canEditCoreState: viewerCanEditCore,
        notes,
        hasWhatsApp,
        waSiteCount: new Set(waTps.map((w) => w.site_id).filter(Boolean)).size,
        waTouchpoints: waTps.map((w) => ({
          siteId: w.site_id,
          waChatId: vm.isMasked ? piiGuard.tokenizeChatId(db, w.wa_chat_id) : w.wa_chat_id,
          legacyCustomerId: w.legacy_customer_id,
          lastMessageAt: w.last_message_at,
        })),
        waAvatarChat: (() => {
          const pd = String(phones[0] || '').replace(/\D+/g, '');
          const raw = primaryWa?.wa_chat_id || (pd.length >= 7 ? `${pd}@c.us` : '');
          if (!raw) return '';
          return vm.isMasked ? piiGuard.tokenizeChatId(db, raw) : raw;
        })(),
        waLids: waLids.map((lid) => (vm.isMasked ? piiGuard.tokenizeChatId(db, lid) : lid)),
        coAgents,
        coAgentCount: coAgents.length,
        legacySite: primaryWa?.site_id || (vm.isCrossIsolated ? null : root.legacy_site) || null,
        legacyCustomerId: primaryWa?.legacy_customer_id || (vm.isCrossIsolated ? null : root.legacy_customer_id) || null,
        mediaBuyers,
        mediaBuyerLabel: mediaBuyers.join(' / '),
        sourceChannel,
        attributionSummary,
        initiation,
        attribution: primaryAttr ? {
          channel: primaryAttr.channel,
          source: primaryAttr.source,
          medium: primaryAttr.medium,
          placement: primaryAttr.placement,
          campaign: primaryAttr.campaign,
          creative: primaryAttr.creative,
        } : null,
        firstVisitedAt,
        lastVisitedAt,
        followedProducts: followedProducts.slice(0, 6),
        followedCount: followedProducts.length,
        viewedProducts: viewedProducts.slice(0, 6),
        viewedCount: viewedProducts.length,
        cartItems: cartItems.slice(0, 6),
        cartCount: cartItems.length,
        cartQuantity,
        purchasedProducts: purchasedProducts.slice(0, 6),
        purchasedCount: purchasedProducts.length,
        tags,
        isEmailOnly,
        storeIds,
        storeDomains: Array.from(new Set(touchpoints.map((t) => t.store_domain))),
        stores,
        isCrossStore,
        ordersCount: orderRows.filter((o) => o.record_kind === 'order').length,
        paidCount: paidOrders.length,
        totalSpent,
        cartAmount,
        abandonedAmount,
        potentialAmount,
        latestOrderNumber: latestOrder?.order_number || null,
        latestOrderAt: latestOrder?.placed_at || null,
        latestFulfillmentStatus: latestOrder?.fulfillment_status || null,
        activeAbandonedCount,
        activeTodoCount: activeTodos.length,
        emailSummary,
        lastContactBy: showLastContact ? lastContactRow.last_contact_by : null,
        lastContactChannel: showLastContact ? lastContactRow.last_contact_channel : null,
        lastContactAt: showLastContact ? lastContactRow.last_contact_at : null,
        badges,
        pinRank,
        updatedAt: root.updated_at,
      });
    }

    items.sort((a, b) => a.pinRank - b.pinRank || parseIsoMs(b.updatedAt) - parseIsoMs(a.updatedAt));
    return { items, total: items.length };
  }

  function lookupCustomerForAgent({ customerId = '', waChat = '', phone = '', email = '', legacyId = '' }, user) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const vm = getViewerMode(user);
    let cid = null;
    if (customerId && String(customerId).trim()) {
      const candidate = String(customerId).trim();
      const row = db.prepare(`SELECT id FROM crm_customers WHERE id = ?`).get(candidate);
      if (row) cid = row.id;
    }
    if (!cid && waChat) {
      const realChat = piiGuard.resolveChatToken(db, String(waChat).trim());
      if (realChat) {
        const tp = db.prepare(`SELECT customer_id FROM crm_wa_touchpoints WHERE wa_chat_id = ? LIMIT 1`).get(realChat);
        if (tp?.customer_id) cid = tp.customer_id;
        if (!cid && realChat.endsWith('@lid')) {
          cid = db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'wa_lid' AND normalized_value = ?`).get(realChat)?.customer_id || null;
        }
        if (!cid) {
          const m = /^([0-9]{5,20})@(?:c\.us|s\.whatsapp\.net)$/i.exec(realChat);
          const np = m ? normalizePhone(m[1]) : null;
          if (np) cid = db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'phone' AND normalized_value = ?`).get(np)?.customer_id || null;
        }
      }
    }
    if (!cid && legacyId) {
      for (const s of getUserAllowedSites(user)) {
        cid = db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'legacy_cid' AND normalized_value = ?`).get(`${s}:${legacyId}`)?.customer_id || null;
        if (cid) break;
      }
    }
    const normPhone = (!piiGuard.isMaskedPlaceholder(phone) && (!vm.isMasked || !phone)) ? normalizePhone(phone) : (!piiGuard.isMaskedPlaceholder(phone) ? normalizePhone(phone) : null);
    const normEmail = !piiGuard.isMaskedPlaceholder(email) ? normalizeEmail(email) : null;
    if (!cid && normPhone) {
      cid = db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'phone' AND normalized_value = ?`).get(normPhone)?.customer_id || null;
    }
    if (!cid && normEmail) {
      cid = findBestEmailCustomerId(db, normEmail);
    }
    if (!cid) return null;
    const rootId = resolveCluster(cid).rootId;
    if (!canUserAccessCustomer(user, rootId)) return null;
    return getCustomer360(rootId, user);
  }

  function resolveWaTargetForCustomer(customerId, user) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    if (!canUserAccessCustomer(user, customerId)) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
    const vm = getViewerMode(user);
    const { rootId, memberIds } = resolveCluster(customerId);
    const ph = memberIds.map(() => '?').join(', ');
    const members = db.prepare(`SELECT * FROM crm_customers WHERE id IN (${ph}) ORDER BY created_at ASC`).all(...memberIds);
    const root = members.find((m) => m.id === rootId) || members[0];
    if (!root) throw Object.assign(new Error('Customer not found'), { status: 404 });

    const { phones, emails } = collectClusterIdentities(memberIds, members);
    const allowedSites = getUserAllowedSites(user);
    const myWaTp = allowedSites.length > 0
      ? db.prepare(`SELECT site_id, wa_chat_id, legacy_customer_id FROM crm_wa_touchpoints WHERE customer_id IN (${ph}) AND lower(site_id) IN (${allowedSites.map(() => '?').join(', ')}) AND wa_chat_id IS NOT NULL ORDER BY last_message_at DESC LIMIT 1`).get(...memberIds, ...allowedSites)
      : null;

    const realPhone = phones[0] || '';
    const digits = piiGuard.extractDigits(realPhone);
    const realChatId = (myWaTp?.wa_chat_id && String(myWaTp.wa_chat_id).trim()) || (digits.length >= 7 ? `${digits}@c.us` : '');
    if (!realChatId) {
      return { ok: false, error: '该客户暂未留手机号，无法发起 WhatsApp 会话' };
    }

    const myProf = user.role === 'agent'
      ? db.prepare(`SELECT alias_name FROM crm_customer_agent_profiles WHERE customer_id = ? AND agent_site = ?`).get(rootId, agentKeyOf(user))
      : null;
    const ordRows = db.prepare(`SELECT shipping_address_json FROM scrm_orders_mirror WHERE customer_id IN (${ph}) LIMIT 5`).all(...memberIds);
    const shipName = extractBestShippingName(ordRows);
    const outName = vm.isMasked
      ? piiGuard.maskDisplayName(root.name, { aliasName: myProf?.alias_name, firstName: root.first_name, lastName: root.last_name, shippingName: shipName, fallbackPhone: realPhone, fallbackEmail: emails[0] })
      : ((myProf?.alias_name || '').trim() || root.name);

    const outChat = vm.isMasked ? piiGuard.tokenizeChatId(db, realChatId) : realChatId;
    const outPhone = vm.isMasked ? piiGuard.maskPhone(realPhone) : realPhone;
    const outEmail = vm.isMasked ? piiGuard.maskEmail(emails[0] || '') : (emails[0] || '');
    return {
      ok: true,
      customerId: rootId,
      siteId: myWaTp?.site_id || user.site || '',
      legacyCustomerId: myWaTp?.legacy_customer_id || null,
      waChat: outChat,
      phone: outPhone,
      email: outEmail,
      name: outName,
      masked: Boolean(vm.isMasked),
    };
  }

  function resolveJumpIntoCrm(payload, user) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const nowIso = new Date().toISOString();
    const attachWa = payload?.attachWaTouchpoint !== false;
    const res = withTransaction(db, () =>
      resolveOrUpsertCustomer({
        phone: payload.phone,
        email: payload.email,
        storeId: payload.storeId,
        storeDomain: payload.storeDomain || payload.site,
        name: payload.name,
        mediaBuyer: payload.mediaBuyer,
        siteIdForWa: attachWa && user.role === 'agent' ? user.site : null,
        nowIso,
      })
    );
    return { ok: true, customerId: res.customerId, customer: getCustomer360(res.customerId, user) };
  }

  function recordAgentContact(customerId, { user, channel = 'WhatsApp', preview = '' }) {
    if (!canUserAccessCustomer(user, customerId)) throw Object.assign(new Error('Forbidden'), { status: 403 });
    const { rootId } = resolveCluster(customerId);
    const nowIso = new Date().toISOString();
    withTransaction(db, () => {
      db.prepare(`
        UPDATE crm_customers SET last_contact_by = ?, last_contact_channel = ?, last_contact_at = ?, updated_at = ?
        WHERE id = ?
      `).run(user.name || user.username, channel, nowIso, nowIso, rootId);
      if (channel === 'WhatsApp' && user.site) {
        db.prepare(`
          INSERT INTO crm_wa_touchpoints(customer_id, site_id, last_message_at, last_preview, last_side)
          VALUES (?, ?, ?, ?, 'out')
          ON CONFLICT(customer_id, site_id) DO UPDATE SET
            last_message_at = excluded.last_message_at,
            last_preview = CASE WHEN excluded.last_preview != '' THEN excluded.last_preview ELSE crm_wa_touchpoints.last_preview END,
            last_side = 'out'
        `).run(rootId, user.site, nowIso, String(preview || '').slice(0, 200));
      }
      addTimeline({
        customerId: rootId,
        category: 'whatsapp_summary',
        title: `${user.name || user.username} 通过 ${channel} 联系了客户`,
        detail: String(preview || '').slice(0, 200),
        actor: user.username,
        occurredAt: nowIso,
      });
    });
    onBroadcast(rootId, { type: 'customer:updated', customerId: rootId, reason: 'agent_contact' });
    return { ok: true };
  }

  function updateBirthday(customerId, birthday, user) {
    if (!canUserAccessCustomer(user, customerId)) throw Object.assign(new Error('Forbidden'), { status: 403 });
    const clean = birthday ? String(birthday).trim() : null;
    if (clean && !/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
      throw Object.assign(new Error('Birthday must match YYYY-MM-DD'), { status: 400 });
    }
    const { rootId } = resolveCluster(customerId);
    db.prepare(`UPDATE crm_customers SET birthday = ?, updated_at = ? WHERE id = ?`).run(clean, new Date().toISOString(), rootId);
    onBroadcast(rootId, { type: 'customer:updated', customerId: rootId, reason: 'birthday_updated' });
    return { ok: true, customerId: rootId, birthday: clean };
  }

  const VALID_TIERS = new Set(['', 'S', 'A', 'B', 'C', 'D']);
  const VALID_STATUSES = new Set(['', 'converted', 'abandoned', 'organic']);

  function normalizeTagList(input) {
    if (!Array.isArray(input)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of input) {
      const s = String(raw || '').trim().slice(0, 40);
      if (!s || seen.has(s)) continue;
      seen.add(s);
      out.push(s);
      if (out.length >= 30) break;
    }
    return out;
  }

  function createCustomerManual(payload = {}, user) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const normPhone = normalizePhone(payload.phone);
    const normEmail = normalizeEmail(payload.email);
    if (!normPhone && !normEmail) {
      throw Object.assign(new Error('手机号和邮箱至少填写一项'), { status: 400 });
    }
    const rawTier = String(payload.tier ?? '').trim().toUpperCase();
    const explicitTier = rawTier ? normalizeTier(rawTier) : '';
    const customerStatus = String(payload.customerStatus || '').trim().toLowerCase();
    if (!VALID_STATUSES.has(customerStatus)) throw Object.assign(new Error('无效的客户状态'), { status: 400 });
    const birthday = payload.birthday ? String(payload.birthday).trim() : null;
    if (birthday && !/^\d{4}-\d{2}-\d{2}$/.test(birthday)) {
      throw Object.assign(new Error('生日格式须为 YYYY-MM-DD'), { status: 400 });
    }

    const bound = getUserBoundStoreIds(user);
    const requestedStoreId = String(payload.storeId || '').trim();
    let effectiveStoreId = requestedStoreId;
    if (bound !== null) {
      if (effectiveStoreId && !bound.includes(effectiveStoreId)) {
        throw Object.assign(new Error('无权为未绑定站点建档'), { status: 403 });
      }
      if (!effectiveStoreId) effectiveStoreId = bound[0] || '';
    }
    const storeMeta = effectiveStoreId ? resolveStore(effectiveStoreId, '') : null;
    const addrObj = payload.address && typeof payload.address === 'object'
      ? {
          street: String(payload.address.street || '').trim(),
          city: String(payload.address.city || '').trim(),
          state: String(payload.address.state || '').trim(),
          postalCode: String(payload.address.postalCode || payload.postalCode || '').trim(),
          country: String(payload.address.country || '').trim(),
        }
      : (payload.postalCode || payload.addressLine)
        ? { street: String(payload.addressLine || '').trim(), postalCode: String(payload.postalCode || '').trim() }
        : null;
    const hasAddr = addrObj && Object.values(addrObj).some(Boolean);
    const nowIso = new Date().toISOString();
    const cleanTags = normalizeTagList(payload.tags);

    const createdId = withTransaction(db, () => {
      const up = resolveOrUpsertCustomer({
        phone: normPhone,
        email: normEmail,
        name: String(payload.name || '').trim() || normPhone || normEmail,
        storeId: storeMeta?.storeId || '',
        storeDomain: storeMeta?.storeDomain || '',
        mediaBuyer: storeMeta?.mediaBuyer || '',
        address: hasAddr ? addrObj : undefined,
        birthday: birthday || undefined,
        language: payload.language ? String(payload.language).trim() : undefined,
        siteIdForWa: user.role === 'agent' ? user.site : null,
        nowIso,
      });
      const { rootId } = resolveCluster(up.customerId);
      const row = db.prepare(`SELECT tags_json, notes, tier, customer_status, address_json FROM crm_customers WHERE id = ?`).get(rootId);
      const mergedTags = normalizeTagList([...safeJsonParse(row?.tags_json, []), ...cleanTags]);
      const nextNotes = String(payload.notes || '').trim() || row?.notes || '';
      const prevTier = VALID_EXPLICIT_TIERS.has(String(row?.tier || '').toUpperCase()) ? String(row.tier).toUpperCase() : 'D';
      const nextTier = explicitTier || prevTier || 'D';
      const nextStatus = customerStatus || row?.customer_status || '';
      const nextAddr = hasAddr ? JSON.stringify(addrObj) : (row?.address_json || null);
      db.prepare(`
        UPDATE crm_customers
        SET tags_json = ?, notes = ?, tier = ?, customer_status = ?, address_json = ?, birthday = COALESCE(?, birthday), updated_at = ?
        WHERE id = ?
      `).run(JSON.stringify(mergedTags), nextNotes, nextTier, nextStatus, nextAddr, birthday, nowIso, rootId);
      if (explicitTier && prevTier !== nextTier) {
        recordTierEvent({
          customerId: rootId,
          fromTier: prevTier,
          toTier: nextTier,
          source: 'manual',
          reason: '建档/更新手动评级',
          actor: user.username,
          occurredAt: nowIso,
        });
      }
      addTimeline({
        customerId: rootId,
        storeId: storeMeta?.storeId || '',
        category: 'profile',
        title: `${user.name || user.username} 创建/更新了客户档案`,
        detail: [normPhone, normEmail].filter(Boolean).join(' · '),
        actor: user.username,
        occurredAt: nowIso,
      });
      return rootId;
    });

    onBroadcast(createdId, { type: 'customer:updated', customerId: createdId, reason: 'manual_create' });
    return { ok: true, customerId: createdId, customer: getCustomer360(createdId, user) };
  }

  function updateCustomerProfile(customerId, patch = {}, user) {
    if (!canUserAccessCustomer(user, customerId)) throw Object.assign(new Error('Forbidden'), { status: 403 });
    const { rootId, memberIds } = resolveCluster(customerId);
    const root = db.prepare(`SELECT * FROM crm_customers WHERE id = ?`).get(rootId);
    if (!root) throw Object.assign(new Error('Customer not found'), { status: 404 });

    const isSup = isSupRole(user);
    const ph = memberIds.map(() => '?').join(', ');
    const membersBefore = db.prepare(`SELECT id, tier, customer_status FROM crm_customers WHERE id IN (${ph})`).all(...memberIds);
    const prevTier = getClusterTier(root, membersBefore);
    const prevStatus = getClusterStatus(root, membersBefore);
    // Normalize empty string from unrefreshed legacy tabs to mandatory default 'D'
    const nextTier = patch.tier !== undefined ? normalizeTier(patch.tier, 'D') : prevTier;
    const nextStatus = patch.customerStatus !== undefined ? String(patch.customerStatus || '').trim().toLowerCase() : prevStatus;
    if (!VALID_STATUSES.has(nextStatus)) throw Object.assign(new Error('无效的客户状态'), { status: 400 });

    // Core customer tier & lifecycle status are team shared state driven by the event stream; ONLY supervisor/admin may override!
    if (!isSup) {
      const ordRows = db.prepare(`SELECT record_kind, order_status, order_relation_type, amount, converted_order_id FROM scrm_orders_mirror WHERE customer_id IN (${ph})`).all(...memberIds);
      const effStatus = prevStatus || (ordRows.some(isRealPaidOrderRow) ? 'converted' : ordRows.some((o) => o.record_kind === 'abandoned' && !o.converted_order_id) ? 'abandoned' : '');
      if (patch.tier !== undefined && nextTier !== prevTier) {
        throw Object.assign(new Error('客户等级由事件流自动更新，仅主管或管理员可手动调整'), { status: 403 });
      }
      if (patch.customerStatus !== undefined && nextStatus !== prevStatus && nextStatus !== effStatus) {
        throw Object.assign(new Error('客户流转状态由事件流自动更新，仅主管或管理员可手动调整'), { status: 403 });
      }
    }

    let nextBirthday = root.birthday;
    if (patch.birthday !== undefined) {
      const b = patch.birthday ? String(patch.birthday).trim() : null;
      if (b && !/^\d{4}-\d{2}-\d{2}$/.test(b)) throw Object.assign(new Error('生日格式须为 YYYY-MM-DD'), { status: 400 });
      nextBirthday = b;
    }
    let nextAddrJson = root.address_json;
    if (patch.address !== undefined && patch.address && typeof patch.address === 'object') {
      const cur = safeJsonParse(root.address_json, {}) || {};
      const safePatchAddr = { ...patch.address };
      if (piiGuard.isMaskedPlaceholder(safePatchAddr.phone)) safePatchAddr.phone = cur.phone;
      if (piiGuard.isMaskedPlaceholder(safePatchAddr.email)) safePatchAddr.email = cur.email;
      nextAddrJson = JSON.stringify({ ...cur, ...safePatchAddr });
    }
    const nowIso = new Date().toISOString();

    let autoResolvedNotif = null;
    withTransaction(db, () => {
      if (!isSup) {
        // Agent writes go strictly into their own per-agent profile row (shared read-only to colleagues, zero cross-agent overwrite)
        const myKey = agentKeyOf(user);
        const existingProf = db.prepare(`
          SELECT alias_name, notes, tags_json FROM crm_customer_agent_profiles
          WHERE customer_id = ? AND agent_site = ?
        `).get(rootId, myKey);
        const rawAlias = patch.aliasName !== undefined
          ? String(patch.aliasName || '').trim().slice(0, 120)
          : patch.name !== undefined
            ? String(patch.name || '').trim().slice(0, 120)
            : (existingProf?.alias_name || '');
        const nextAlias = piiGuard.isMaskedPlaceholder(rawAlias) ? (existingProf?.alias_name || '') : rawAlias;
        const nextNotes = patch.notes !== undefined
          ? String(patch.notes || '').slice(0, 4000)
          : (existingProf?.notes || '');
        const nextTags = patch.tags !== undefined
          ? normalizeTagList(patch.tags)
          : safeJsonParse(existingProf?.tags_json, []);
        db.prepare(`
          INSERT INTO crm_customer_agent_profiles(customer_id, agent_site, alias_name, notes, tags_json, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(customer_id, agent_site) DO UPDATE SET
            alias_name = excluded.alias_name,
            notes = excluded.notes,
            tags_json = excluded.tags_json,
            updated_at = excluded.updated_at
        `).run(rootId, myKey, nextAlias, nextNotes, JSON.stringify(nextTags), nowIso);

        // Objective shared facts (birthday / address) merge cleanly onto canonical root
        if (patch.birthday !== undefined || patch.address !== undefined) {
          db.prepare(`UPDATE crm_customers SET birthday = ?, address_json = ?, updated_at = ? WHERE id = ?`)
            .run(nextBirthday, nextAddrJson, nowIso, rootId);
        } else {
          db.prepare(`UPDATE crm_customers SET updated_at = ? WHERE id = ?`).run(nowIso, rootId);
        }
        addTimeline({
          customerId: rootId,
          category: 'profile',
          title: `${user.name || user.username} 更新了个人跟进信息`,
          detail: [
            patch.notes !== undefined ? '已更新备注' : '',
            patch.tags !== undefined ? `标签 ${nextTags.length} 个` : '',
            (patch.aliasName !== undefined || patch.name !== undefined) && nextAlias ? `备注名：${nextAlias}` : '',
          ].filter(Boolean).join(' · ') || '已保存跟进信息',
          actor: user.username,
          occurredAt: nowIso,
        });
        return;
      }

      // Supervisor / Admin: authoritative team truth updates (propagates tier & status across whole cluster so manual downgrade sticks!)
      const nextName = patch.name !== undefined ? String(patch.name || '').trim().slice(0, 120) || root.name : root.name;
      const nextNotes = patch.notes !== undefined ? String(patch.notes || '').slice(0, 4000) : (root.notes || '');
      if (patch.tags !== undefined) {
        const cleanTags = normalizeTagList(patch.tags);
        db.prepare(`UPDATE crm_customers SET tags_json = '[]' WHERE id IN (${ph})`).run(...memberIds);
        db.prepare(`UPDATE crm_customers SET tags_json = ? WHERE id = ?`).run(JSON.stringify(cleanTags), rootId);
      }
      db.prepare(`UPDATE crm_customers SET tier = ?, customer_status = ? WHERE id IN (${ph})`).run(nextTier, nextStatus, ...memberIds);
      db.prepare(`
        UPDATE crm_customers
        SET name = ?, notes = ?, birthday = ?, address_json = ?, updated_at = ?
        WHERE id = ?
      `).run(nextName, nextNotes, nextBirthday, nextAddrJson, nowIso, rootId);
      if (patch.tier !== undefined && nextTier !== prevTier) {
        recordTierEvent({
          customerId: rootId,
          fromTier: prevTier,
          toTier: nextTier,
          source: 'manual',
          reason: `${user.name || user.username}（主管）手动调整等级`,
          actor: user.username,
          occurredAt: nowIso,
        });
        const pendings = db.prepare(`
          SELECT id, target_owner, payload_json FROM crm_notifications
          WHERE customer_id = ? AND kind = 'tier_upgrade_suggestion' AND status = 'pending'
        `).all(rootId);
        for (const p of pendings) {
          const propT = String(safeJsonParse(p.payload_json, {}).proposedTier || '').toUpperCase();
          if (VALID_EXPLICIT_TIERS.has(propT) && TIER_RANK[nextTier] >= TIER_RANK[propT]) {
            db.prepare(`
              UPDATE crm_notifications SET status = 'approved', resolved_by = ?, resolved_at = ?, updated_at = ?
              WHERE id = ?
            `).run(user.username, nowIso, nowIso, p.id);
            autoResolvedNotif = { id: p.id, targetOwner: p.target_owner, status: 'approved' };
          }
        }
      }
      addTimeline({
        customerId: rootId,
        category: 'profile',
        title: `${user.name || user.username} 更新了客户真源档案`,
        detail: [
          patch.tier !== undefined && nextTier !== prevTier ? `等级 ${prevTier} → ${nextTier}` : `等级 ${nextTier}`,
          nextStatus ? `状态 ${nextStatus}` : '',
        ].filter(Boolean).join(' · '),
        actor: user.username,
        occurredAt: nowIso,
      });
    });

    onBroadcast(rootId, { type: 'customer:updated', customerId: rootId, reason: 'profile_updated' });
    if (autoResolvedNotif) {
      onNotify(
        { targetOwner: autoResolvedNotif.targetOwner, customerId: rootId },
        { type: 'notification:resolved', id: autoResolvedNotif.id, status: 'approved', customerId: rootId }
      );
    }
    return { ok: true, customer: getCustomer360(rootId, user) };
  }

  function batchUpdateTags({ customerIds = [], action = 'add', tags = [] }, user) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const ids = Array.from(new Set((Array.isArray(customerIds) ? customerIds : []).map((x) => String(x || '').trim()).filter(Boolean))).slice(0, 200);
    if (ids.length === 0) throw Object.assign(new Error('请先选择至少一位客户'), { status: 400 });
    const cleanTags = normalizeTagList(tags);
    if (action === 'add' && cleanTags.length === 0) throw Object.assign(new Error('请输入至少一个标签'), { status: 400 });
    const isSup = isSupRole(user);
    const myKey = agentKeyOf(user);
    const nowIso = new Date().toISOString();
    let updated = 0;

    withTransaction(db, () => {
      for (const cid of ids) {
        if (!canUserAccessCustomer(user, cid)) continue;
        const { rootId, memberIds } = resolveCluster(cid);
        const ph = memberIds.map(() => '?').join(', ');
        if (!isSup && myKey) {
          // Agents modify strictly their own private tag list without wiping system or colleague tags
          const cur = db.prepare(`SELECT alias_name, notes, tags_json FROM crm_customer_agent_profiles WHERE customer_id = ? AND agent_site = ?`).get(rootId, myKey);
          const nextTags = action === 'clear' ? [] : normalizeTagList([...safeJsonParse(cur?.tags_json, []), ...cleanTags]);
          db.prepare(`
            INSERT INTO crm_customer_agent_profiles(customer_id, agent_site, alias_name, notes, tags_json, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(customer_id, agent_site) DO UPDATE SET
              tags_json = excluded.tags_json,
              updated_at = excluded.updated_at
          `).run(rootId, myKey, cur?.alias_name || '', cur?.notes || '', JSON.stringify(nextTags), nowIso);
          db.prepare(`UPDATE crm_customers SET updated_at = ? WHERE id = ?`).run(nowIso, rootId);
        } else if (action === 'clear') {
          db.prepare(`UPDATE crm_customers SET tags_json = '[]', updated_at = ? WHERE id IN (${ph})`).run(nowIso, ...memberIds);
        } else {
          const rows = db.prepare(`SELECT tags_json FROM crm_customers WHERE id IN (${ph})`).all(...memberIds);
          const merged = normalizeTagList([...rows.flatMap((r) => safeJsonParse(r.tags_json, [])), ...cleanTags]);
          db.prepare(`UPDATE crm_customers SET tags_json = '[]' WHERE id IN (${ph})`).run(...memberIds);
          db.prepare(`UPDATE crm_customers SET tags_json = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify(merged), nowIso, rootId);
        }
        updated += 1;
      }
    });

    for (const cid of ids) onBroadcast(resolveCluster(cid).rootId, { type: 'customer:updated', customerId: cid, reason: 'batch_tags' });
    return { ok: true, updated };
  }

  /**
   * Manual order backfill (legacy old-site orders & private WhatsApp chat-sale orders).
   * Agents (with touchpoint access), supervisors, and admins may create; ONLY supervisors/admins may delete.
   * Stored in scrm_orders_mirror with oms_order_id prefix 'manual_' so all summaries & analytics stay unified.
   */
  function createManualOrder(customerId, payload = {}, user) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    if (!canUserAccessCustomer(user, customerId)) throw Object.assign(new Error('Forbidden'), { status: 403 });
    const { rootId, memberIds } = resolveCluster(customerId);
    const root = db.prepare(`SELECT * FROM crm_customers WHERE id = ?`).get(rootId);
    if (!root) throw Object.assign(new Error('Customer not found'), { status: 404 });

    const orderType = payload.orderType === 'chat_sale' ? 'chat_sale' : 'legacy_backfill';
    const isLegacy = orderType === 'legacy_backfill';
    const amountNum = Number(payload.amount);
    if (!Number.isFinite(amountNum) || amountNum <= 0 || amountNum > 1_000_000) {
      throw Object.assign(new Error('请填写大于 0 的有效成交金额'), { status: 400 });
    }
    const placedDate = String(payload.placedDate || '').trim();
    const placedMs = Date.parse(`${placedDate}T12:00:00.000Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(placedDate) || Number.isNaN(placedMs) || new Date(placedMs).toISOString().slice(0, 10) !== placedDate) {
      throw Object.assign(new Error('请填写有效的原始付款日期（YYYY-MM-DD）'), { status: 400 });
    }
    const paidAtIso = `${placedDate}T12:00:00.000Z`;
    const currencyRaw = String(payload.currency || 'USD').trim().toUpperCase();
    const currency = VALID_MANUAL_CURRENCIES.has(currencyRaw) ? currencyRaw : 'USD';
    const fulfillRaw = String(payload.fulfillmentStatus || (isLegacy ? 'delivered' : 'unfulfilled')).trim().toLowerCase();
    const fulfillmentStatus = VALID_MANUAL_FULFILL.has(fulfillRaw) ? fulfillRaw : (isLegacy ? 'delivered' : 'unfulfilled');
    const sourceLabel = String(payload.storeDomain || '').trim().slice(0, 80) || (isLegacy ? '老站历史' : 'WhatsApp 聊单');
    const paymentMethod = String(payload.paymentMethod || '').trim().slice(0, 40);
    const itemSummary = String(payload.itemSummary || '').trim().slice(0, 200);
    const userNote = String(payload.note || '').trim().slice(0, 400);
    const shortRand = crypto.randomBytes(2).toString('hex').toUpperCase();
    const orderNumber = String(payload.orderNumber || '').trim().slice(0, 64)
      || `${isLegacy ? 'OLD' : 'WA'}-${placedDate.replace(/-/g, '')}-${shortRand}`;
    const orderNumberKey = normalizeOrderNumberKey(orderNumber);
    const omsOrderId = `manual_${crypto.randomUUID().replace(/-/g, '')}`;
    const storeId = isLegacy ? 'legacy_site' : 'chat_sale';
    const amountStr = amountNum.toFixed(2);
    const actorLabel = user.name || user.username;
    const noteText = [userNote, `补录人：${actorLabel}`].filter(Boolean).join(' ｜ ');
    const items = itemSummary ? [{ title: itemSummary, qty: 1, price: amountStr }] : [];
    const requestedOwner = isSupRole(user) ? String(payload.ownerUsername || payload.mediaBuyer || '').trim() : '';
    const ownerBuyer = normalizeMediaBuyer(
      user.role === 'agent'
        ? (user.site || user.username)
        : (requestedOwner || root.media_buyer || '')
    );
    const nowIso = new Date().toISOString();
    // Under reactive event-stream rules, recording a real paid manual order automatically upgrades to S + converted unless explicitly disabled
    const upgradeToS = payload.upgradeToS !== false;

    let upgradedTier = false;
    let resolvedNotifs = [];
    withTransaction(db, () => {
      const members = db.prepare(`SELECT id, tier FROM crm_customers WHERE id IN (${memberIds.map(() => '?').join(', ')})`).all(...memberIds);
      const prevTier = getClusterTier(root, members);

      db.prepare(`
        INSERT INTO scrm_orders_mirror(
          oms_order_id, customer_id, record_kind, store_id, store_domain,
          order_number, order_number_key, order_relation_type,
          order_status, fulfillment_status, amount, refunded_amount, currency,
          payment_method, media_buyer, placed_at, paid_at, delivered_at,
          items_json, shipments_json, related_child_orders_json,
          note, order_tier_snapshot, is_historical_backfill, change_seq, updated_at, synced_at
        ) VALUES (
          ?, ?, 'order', ?, ?,
          ?, ?, ?,
          'paid', ?, ?, '0.00', ?,
          ?, ?, ?, ?, ?,
          ?, '[]', '[]',
          ?, ?, ?, 0, ?, ?
        )
      `).run(
        omsOrderId,
        rootId,
        storeId,
        sourceLabel,
        orderNumber,
        orderNumberKey,
        orderType,
        fulfillmentStatus,
        amountStr,
        currency,
        paymentMethod,
        ownerBuyer,
        paidAtIso,
        paidAtIso,
        fulfillmentStatus === 'delivered' ? paidAtIso : null,
        JSON.stringify(items),
        noteText,
        prevTier,
        isLegacy ? 1 : 0,
        nowIso,
        nowIso
      );

      const mph = memberIds.map(() => '?').join(', ');
      if (upgradeToS && prevTier !== 'S') {
        db.prepare(`UPDATE crm_customers SET tier = 'S', customer_status = 'converted', updated_at = ? WHERE id IN (${mph})`).run(nowIso, ...memberIds);
        // Backfilled legacy orders log tier event at historical paidAt so they do NOT inflate "today's upgrades"
        recordTierEvent({
          customerId: rootId,
          fromTier: prevTier,
          toTier: 'S',
          source: 'event_stream',
          reason: `${actorLabel} 补录${isLegacy ? '老站历史单' : 'WA 聊单'} ${orderNumber} ($${amountStr})`,
          actor: ownerBuyer || user.username,
          occurredAt: isLegacy ? paidAtIso : nowIso,
        });
        upgradedTier = true;
        const pendings = db.prepare(`SELECT id, target_owner FROM crm_notifications WHERE customer_id = ? AND kind = 'tier_upgrade_suggestion' AND status = 'pending'`).all(rootId);
        for (const p of pendings) {
          db.prepare(`UPDATE crm_notifications SET status = 'approved', resolved_by = ?, resolved_at = ?, updated_at = ? WHERE id = ?`).run(user.username, nowIso, nowIso, p.id);
          resolvedNotifs.push({ id: p.id, targetOwner: p.target_owner });
        }
      } else {
        db.prepare(`UPDATE crm_customers SET customer_status = 'converted', updated_at = ? WHERE id IN (${mph})`).run(nowIso, ...memberIds);
      }

      addTimeline({
        customerId: rootId,
        storeId,
        category: 'order',
        title: `${actorLabel} 补录${isLegacy ? '老站历史单' : 'WA 聊单'} · ${orderNumber}`,
        detail: `${sourceLabel} · $${amountStr} ${currency}${paymentMethod ? ` · ${paymentMethod}` : ''} · 付款日 ${placedDate}${upgradedTier ? ' · 已升 S 级' : ''}`,
        actor: user.username,
        meta: { omsOrderId, orderType, amount: amountStr, placedDate },
        occurredAt: nowIso,
      });
    });

    onBroadcast(rootId, { type: 'order:updated', customerId: rootId, omsOrderId, reason: 'manual_order_created' });
    if (upgradedTier) onBroadcast(rootId, { type: 'customer:updated', customerId: rootId, reason: 'manual_order_tier_s' });
    for (const rn of resolvedNotifs) {
      onNotify({ targetOwner: rn.targetOwner, customerId: rootId }, { type: 'notification:resolved', id: rn.id, status: 'approved', customerId: rootId });
    }
    return { ok: true, omsOrderId, orderNumber, customer: getCustomer360(rootId, user) };
  }

  function deleteManualOrder(orderId, user) {
    if (!user || (user.role !== 'admin' && user.role !== 'supervisor')) {
      throw Object.assign(new Error('仅主管或管理员可删除补录订单'), { status: 403 });
    }
    const oid = String(orderId || '').trim();
    if (!oid.startsWith('manual_')) {
      throw Object.assign(new Error('仅允许删除手工补录订单，自动同步单不可删除'), { status: 400 });
    }
    const row = db.prepare(`SELECT * FROM scrm_orders_mirror WHERE oms_order_id = ?`).get(oid);
    if (!row) throw Object.assign(new Error('补录订单不存在'), { status: 404 });
    const { rootId } = resolveCluster(row.customer_id);
    const nowIso = new Date().toISOString();
    withTransaction(db, () => {
      db.prepare(`DELETE FROM scrm_orders_mirror WHERE oms_order_id = ?`).run(oid);
      db.prepare(`UPDATE crm_customers SET updated_at = ? WHERE id = ?`).run(nowIso, rootId);
      addTimeline({
        customerId: rootId,
        storeId: row.store_id || '',
        category: 'order',
        title: `${user.name || user.username} 删除了补录订单 · ${row.order_number}`,
        detail: `原金额 $${row.amount} ${row.currency || 'USD'} · ${row.store_domain || ''}`,
        actor: user.username,
        meta: { deletedOrderId: oid },
        occurredAt: nowIso,
      });
    });
    onBroadcast(rootId, { type: 'order:updated', customerId: rootId, omsOrderId: oid, reason: 'manual_order_deleted' });
    return { ok: true, deletedOrderId: oid, customerId: rootId, customer: getCustomer360(rootId, user) };
  }

  function deleteCustomer(customerId, user) {
    if (!isSupRole(user)) {
      throw Object.assign(new Error('客户属于团队共享资产，仅主管或管理员可彻底删除'), { status: 403 });
    }
    const { rootId, memberIds } = resolveCluster(customerId);
    if (!rootId || memberIds.length === 0) throw Object.assign(new Error('Customer not found'), { status: 404 });
    const ph = memberIds.map(() => '?').join(', ');
    let removedOrders = 0;
    withTransaction(db, () => {
      removedOrders = Number(db.prepare(`SELECT COUNT(*) AS n FROM scrm_orders_mirror WHERE customer_id IN (${ph})`).get(...memberIds)?.n || 0);
      db.prepare(`DELETE FROM crm_notifications WHERE customer_id IN (${ph})`).run(...memberIds);
      db.prepare(`DELETE FROM crm_tier_events WHERE customer_id IN (${ph})`).run(...memberIds);
      db.prepare(`DELETE FROM crm_customer_agent_profiles WHERE customer_id IN (${ph})`).run(...memberIds);
      db.prepare(`DELETE FROM crm_customer_collaborators WHERE customer_id IN (${ph})`).run(...memberIds);
      db.prepare(`DELETE FROM crm_revisit_throttle WHERE customer_id IN (${ph})`).run(...memberIds);
      db.prepare(`DELETE FROM crm_identity_links WHERE primary_customer_id IN (${ph}) OR linked_customer_id IN (${ph})`).run(...memberIds, ...memberIds);
      db.prepare(`DELETE FROM crm_todos WHERE customer_id IN (${ph})`).run(...memberIds);
      db.prepare(`DELETE FROM crm_timeline_events WHERE customer_id IN (${ph})`).run(...memberIds);
      db.prepare(`DELETE FROM crm_customer_fingerprints WHERE customer_id IN (${ph})`).run(...memberIds);
      db.prepare(`DELETE FROM crm_store_touchpoints WHERE customer_id IN (${ph})`).run(...memberIds);
      db.prepare(`DELETE FROM crm_wa_touchpoints WHERE customer_id IN (${ph})`).run(...memberIds);
      db.prepare(`DELETE FROM crm_customer_identities WHERE customer_id IN (${ph})`).run(...memberIds);
      db.prepare(`DELETE FROM legacy_manual_orders WHERE customer_id IN (${ph})`).run(...memberIds);
      db.prepare(`DELETE FROM scrm_orders_mirror WHERE customer_id IN (${ph})`).run(...memberIds);
      db.prepare(`DELETE FROM crm_customers WHERE id IN (${ph})`).run(...memberIds);
    });
    onBroadcast(rootId, { type: 'customer:deleted', customerId: rootId });
    return { ok: true, deletedId: rootId, removedMembers: memberIds.length, removedOrders };
  }

  function listTodos(user, { status = 'active' } = {}) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const boundStores = getUserBoundStoreIds(user);
    let rows;
    if (boundStores === null) {
      rows = db.prepare(`
        SELECT t.*, c.name AS customer_name, c.first_name, c.last_name, c.primary_phone, c.primary_email,
               o.amount AS order_amount, o.items_json AS order_items_json, o.checkout_url AS order_checkout_url,
               o.recovery_mail_status, o.recovery_mail_stage, o.recovery_mail_sent_at, o.recovery_mail_clicked_at, o.recovery_mail_meta_json
        FROM crm_todos t
        JOIN crm_customers c ON c.id = t.customer_id
        LEFT JOIN scrm_orders_mirror o ON o.oms_order_id = t.ref_order_id
        WHERE t.status = ?
        ORDER BY CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END, t.created_at DESC
        LIMIT 200
      `).all(status);
    } else {
      const allowedSites = getUserAllowedSites(user);
      const allowedSiteSet = new Set(allowedSites);
      const publicStoreArr = Array.from(PUBLIC_STANDARD_STORE_IDS);
      const storeConds = boundStores.length > 0 ? `t.store_id IN (${boundStores.map(() => '?').join(', ')})` : '0';
      const siteConds = allowedSites.length > 0 ? `lower(t.assigned_site) IN (${allowedSites.map(() => '?').join(', ')})` : '0';
      const pubConds = allowedSites.length > 0 && publicStoreArr.length > 0
        ? `t.store_id IN (${publicStoreArr.map(() => '?').join(', ')})`
        : '0';
      const rawRows = db.prepare(`
        SELECT t.*, c.name AS customer_name, c.first_name, c.last_name, c.primary_phone, c.primary_email,
               o.amount AS order_amount, o.items_json AS order_items_json, o.checkout_url AS order_checkout_url,
               o.recovery_mail_status, o.recovery_mail_stage, o.recovery_mail_sent_at, o.recovery_mail_clicked_at, o.recovery_mail_meta_json
        FROM crm_todos t
        JOIN crm_customers c ON c.id = t.customer_id
        LEFT JOIN scrm_orders_mirror o ON o.oms_order_id = t.ref_order_id
        WHERE t.status = ? AND (${storeConds} OR ${siteConds} OR ${pubConds})
        ORDER BY CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END, t.created_at DESC
        LIMIT 400
      `).all(status, ...boundStores, ...allowedSites, ...(allowedSites.length > 0 ? publicStoreArr : []));
      const boundSetLocal = new Set(boundStores);
      const clusterWaCache = new Map();
      const clusterHasMyWa = (cid) => {
        const rootId = resolveCluster(cid).rootId;
        if (clusterWaCache.has(rootId)) return clusterWaCache.get(rootId);
        const { memberIds } = resolveCluster(rootId);
        if (!memberIds.length) { clusterWaCache.set(rootId, false); return false; }
        const ph = memberIds.map(() => '?').join(', ');
        const hit = db.prepare(`
          SELECT 1 FROM crm_wa_touchpoints
          WHERE customer_id IN (${ph}) AND lower(site_id) IN (${allowedSites.map(() => '?').join(', ')})
          LIMIT 1
        `).get(...memberIds, ...allowedSites);
        const ok = Boolean(hit);
        clusterWaCache.set(rootId, ok);
        return ok;
      };
      rows = rawRows.filter((r) => {
        if (boundSetLocal.has(r.store_id)) return true;
        if (allowedSiteSet.has(String(r.assigned_site || '').trim().toLowerCase())) return true;
        return isPublicStandardStoreId(r.store_id) && clusterHasMyWa(r.customer_id);
      }).slice(0, 200);
    }
    const vm = getViewerMode(user);
    const viewerAgent = isSupRole(user) ? '' : agentKeyOf(user);
    return rows.map((r) => {
      const rootCid = resolveCluster(r.customer_id).rootId;
      const bestName = resolveBestCustomerDisplayName(
        { id: rootCid, name: r.customer_name, first_name: r.first_name, last_name: r.last_name, primary_phone: r.primary_phone, primary_email: r.primary_email },
        [{ id: r.customer_id, name: r.customer_name, first_name: r.first_name, last_name: r.last_name, primary_phone: r.primary_phone, primary_email: r.primary_email }],
        viewerAgent
      );
      const det = safeJsonParse(r.detail_json, {});
      let displayTitle = r.title;
      if (det && typeof det === 'object') {
        const rawUrl = det.checkoutUrl || r.order_checkout_url || '';
        if (rawUrl) det.checkoutUrl = rewriteCheckoutUrlForViewer(rawUrl, user, [r.store_id]);
        if (r.kind === 'abandoned_checkout' && Number(det.amount || r.order_amount || 0) <= 0 && r.order_items_json) {
          const est = enrichZeroAmountAbandonedOrder(det.amount || r.order_amount || '0.00', safeJsonParse(r.order_items_json, []), true);
          if (est.amountEstimated) {
            det.amount = est.amount;
            det.amountEstimated = true;
            displayTitle = String(displayTitle || '').replace(/\(\$0(?:\.00)?\)/g, `($${est.amount})`);
          }
        }
      }
      return {
        id: r.id,
        customerId: rootCid,
        customerName: vm.isMasked ? piiGuard.maskDisplayName(bestName, { firstName: r.first_name, lastName: r.last_name, fallbackPhone: r.primary_phone, fallbackEmail: r.primary_email }) : bestName,
        customerPhone: r.primary_phone ? (vm.isMasked ? piiGuard.maskPhone(r.primary_phone) : r.primary_phone) : null,
        customerEmail: r.primary_email ? (vm.isMasked ? piiGuard.maskEmail(r.primary_email) : r.primary_email) : null,
        storeId: r.store_id,
        assignedSite: r.assigned_site,
        kind: r.kind,
        status: r.status,
        priority: r.priority,
        badge: r.badge,
        refOrderId: r.ref_order_id,
        refTrackingNumber: r.ref_tracking_number,
        dueAt: r.due_at,
        activatedAt: r.activated_at,
        title: vm.bodyMasking ? piiGuard.maskBodyText(displayTitle) : displayTitle,
        detail: sanitizeTodoDetailForViewer(det, vm),
        recoveryMail: sanitizeRecoveryMailMeta({
          ...safeJsonParse(r.recovery_mail_meta_json, {}),
          status: r.recovery_mail_status || undefined,
          stage: r.recovery_mail_stage || undefined,
          lastSentAt: r.recovery_mail_sent_at || undefined,
          clickedAt: r.recovery_mail_clicked_at || undefined,
        }),
        createdAt: r.created_at,
      };
    });
  }

  function resolveTodo(todoId, { status = 'resolved', reason = '' }, user) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const row = db.prepare(`SELECT * FROM crm_todos WHERE id = ?`).get(todoId);
    if (!row) throw Object.assign(new Error('Todo not found'), { status: 404 });
    if (!canUserAccessCustomer(user, row.customer_id)) throw Object.assign(new Error('Forbidden'), { status: 403 });
    const nextStatus = status === 'dismissed' ? 'dismissed' : 'resolved';
    const nowIso = new Date().toISOString();
    db.prepare(`
      UPDATE crm_todos SET status = ?, resolved_at = ?, resolved_reason = ?, updated_at = ?
      WHERE id = ?
    `).run(nextStatus, nowIso, reason || `Marked by ${user.username}`, nowIso, todoId);
    if (row.kind === 'email_reply' && row.ref_checkout_id) {
      const changed = db.prepare(`UPDATE crm_email_threads SET awaiting_reply = 0, updated_at = ? WHERE id = ? AND awaiting_reply <> 0`).run(nowIso, row.ref_checkout_id).changes;
      if (changed > 0) {
        onBroadcast(row.customer_id, { type: 'email:awaiting', customerId: row.customer_id, threadId: row.ref_checkout_id, awaitingReply: false });
      }
    }
    onBroadcast(row.customer_id, { type: 'todo:changed', customerId: row.customer_id, todoId, action: nextStatus });
    return { ok: true, id: todoId, status: nextStatus };
  }

  function listStores() {
    return db.prepare(`SELECT * FROM crm_stores ORDER BY store_id ASC`).all().map((r) => ({
      storeId: r.store_id,
      storeDomain: r.store_domain,
      mediaBuyer: r.media_buyer,
      mediaBuyerLabel: r.media_buyer_label,
      assignedSite: r.assigned_site,
      adminDomain: r.admin_domain,
      apiBaseUrl: r.api_base_url,
      enabled: Boolean(r.enabled),
    }));
  }

  function updateStoreConfig(storeId, patch = {}) {
    const existing = db.prepare(`SELECT * FROM crm_stores WHERE store_id = ?`).get(storeId);
    if (!existing) throw Object.assign(new Error('Store not found'), { status: 404 });
    db.prepare(`
      UPDATE crm_stores SET
        api_base_url = ?,
        webhook_secret = ?,
        assigned_site = ?,
        updated_at = ?
      WHERE store_id = ?
    `).run(
      patch.apiBaseUrl !== undefined ? String(patch.apiBaseUrl).trim() : existing.api_base_url,
      patch.webhookSecret !== undefined ? String(patch.webhookSecret).trim() : existing.webhook_secret,
      patch.assignedSite !== undefined ? normalizeMediaBuyer(patch.assignedSite) : existing.assigned_site,
      new Date().toISOString(),
      storeId
    );
    return { ok: true, storeId };
  }

  function canUserSeeNotification(user, row) {
    if (!user || user.role === 'tech') return false;
    if (user.role === 'admin' || user.role === 'supervisor') return true;
    // Strictly directed store-routed notifications: ZERO broadcast to agents.
    const t = String(row.target_owner || '').trim().toLowerCase();
    if (!t) return false;
    const uname = String(user.username || '').trim().toLowerCase();
    const allowedOwners = new Set([uname, ...getUserAllowedSites(user)].filter(Boolean));
    if (!allowedOwners.has(t)) return false;
    const cid = String(row.customer_id || '').trim();
    if (cid && !canUserAccessCustomer(user, cid)) return false;
    return true;
  }

  function listNotifications(user, { status = 'pending', limit = 60 } = {}) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const lim = Math.min(200, Math.max(1, Number(limit) || 60));
    const st = String(status || 'pending').trim().toLowerCase();
    const isSup = user.role === 'admin' || user.role === 'supervisor';
    const uname = String(user.username || '').trim().toLowerCase();
    const ownerKeys = Array.from(new Set([uname, ...getUserAllowedSites(user)].filter(Boolean)));
    const ownerPh = ownerKeys.length ? ownerKeys.map(() => '?').join(', ') : '?';
    const ownerParams = ownerKeys.length ? ownerKeys : [uname || '__none__'];

    const whereStatus = st === 'all' ? '1=1' : 'n.status = ?';
    const baseSql = `
      SELECT n.*, c.name AS customer_name, c.first_name, c.last_name, c.primary_phone, c.primary_email
      FROM crm_notifications n
      LEFT JOIN crm_customers c ON c.id = n.customer_id
      WHERE ${whereStatus}
      ${isSup ? '' : `AND n.target_owner != '' AND lower(n.target_owner) IN (${ownerPh})`}
      ORDER BY CASE n.status WHEN 'pending' THEN 0 ELSE 1 END, n.updated_at DESC, n.created_at DESC
      LIMIT ?
    `;
    const params = [];
    if (st !== 'all') params.push(st);
    if (!isSup) params.push(...ownerParams);
    params.push(isSup ? lim : Math.max(lim * 10, 1000));
    const rawRows = db.prepare(baseSql).all(...params);
    const rows = isSup ? rawRows : rawRows.filter((r) => canUserSeeNotification(user, r)).slice(0, lim);

    let pendingCount = 0;
    if (isSup) {
      pendingCount = Number(db.prepare(`SELECT COUNT(*) AS cnt FROM crm_notifications WHERE status = 'pending'`).get()?.cnt || 0);
    } else {
      const pendingRows = db.prepare(`
        SELECT id, customer_id, target_owner FROM crm_notifications n
        WHERE n.status = 'pending'
          AND n.target_owner != '' AND lower(n.target_owner) IN (${ownerPh})
      `).all(...ownerParams);
      pendingCount = pendingRows.filter((r) => canUserSeeNotification(user, r)).length;
    }

    const vm = getViewerMode(user);
    const viewerAgent = isSup ? '' : agentKeyOf(user);
    return {
      items: rows.map((r) => {
        const formatted = formatNotificationRow(r);
        if (formatted && r.customer_id) {
          const bestName = resolveBestCustomerDisplayName(
            { id: r.customer_id, name: r.customer_name, first_name: r.first_name, last_name: r.last_name, primary_phone: r.primary_phone, primary_email: r.primary_email },
            [{ id: r.customer_id, name: r.customer_name, first_name: r.first_name, last_name: r.last_name, primary_phone: r.primary_phone, primary_email: r.primary_email }],
            viewerAgent || r.target_owner || ''
          );
          if (bestName && !isGenericCustomerPlaceholderName(bestName, r.customer_id)) {
            if (isGenericCustomerPlaceholderName(formatted.customerName, r.customer_id)) {
              formatted.customerName = bestName;
            }
            if (formatted.detail && /^WhatsApp\s*客户\s*·/.test(formatted.detail)) {
              formatted.detail = formatted.detail.replace(/^WhatsApp\s*客户(\s*·)/, `${bestName}$1`);
            }
            if (formatted.payload && isGenericCustomerPlaceholderName(formatted.payload.customerName, r.customer_id)) {
              formatted.payload = { ...formatted.payload, customerName: bestName };
            }
          }
        }
        return formatNotificationForViewer(formatted, vm);
      }),
      pendingCount,
    };
  }

  function actOnNotification(notificationId, { action = 'read' } = {}, user) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const cleanAction = String(action || '').trim().toLowerCase();
    if (!['approve', 'dismiss', 'read'].includes(cleanAction)) {
      throw Object.assign(new Error('无效的通知操作'), { status: 400 });
    }
    const existing = db.prepare(`SELECT * FROM crm_notifications WHERE id = ?`).get(notificationId);
    if (!existing) throw Object.assign(new Error('通知不存在'), { status: 404 });
    if (!canUserSeeNotification(user, existing)) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
    if (existing.status !== 'pending') {
      return { ok: true, alreadyResolved: true, notification: formatNotificationRow(existing) };
    }

    const nowIso = new Date().toISOString();
    const nextStatus = cleanAction === 'approve' ? 'approved' : cleanAction === 'dismiss' ? 'dismissed' : 'read';
    let upgradedInfo = null;

    withTransaction(db, () => {
      const fresh = db.prepare(`SELECT * FROM crm_notifications WHERE id = ?`).get(notificationId);
      if (!fresh || fresh.status !== 'pending') return;

      if (cleanAction === 'approve' && fresh.kind === 'tier_upgrade_suggestion' && fresh.customer_id) {
        const payload = safeJsonParse(fresh.payload_json, {});
        const proposedTier = String(payload.proposedTier || '').trim().toUpperCase();
        if (VALID_EXPLICIT_TIERS.has(proposedTier)) {
          const { rootId, memberIds } = resolveCluster(fresh.customer_id);
          if (rootId && memberIds.length > 0) {
            const ph = memberIds.map(() => '?').join(', ');
            const members = db.prepare(`SELECT id, tier FROM crm_customers WHERE id IN (${ph})`).all(...memberIds);
            const root = members.find((m) => m.id === rootId) || members[0];
            const prevTier = getClusterTier(root, members);
            if (TIER_RANK[proposedTier] > TIER_RANK[prevTier]) {
              db.prepare(`UPDATE crm_customers SET tier = ?, updated_at = ? WHERE id = ?`).run(proposedTier, nowIso, rootId);
              recordTierEvent({
                customerId: rootId,
                fromTier: prevTier,
                toTier: proposedTier,
                source: 'suggestion_approved',
                reason: payload.reason || '审批通过系统升级建议',
                actor: user.username,
                occurredAt: nowIso,
              });
              addTimeline({
                customerId: rootId,
                storeId: fresh.store_id || '',
                category: 'profile',
                title: `${user.name || user.username} 同意客户升级 (${prevTier} → ${proposedTier})`,
                detail: payload.reason || '来自系统等级升级建议',
                actor: user.username,
                meta: { notificationId, fromTier: prevTier, toTier: proposedTier },
                occurredAt: nowIso,
              });
              upgradedInfo = { rootId, fromTier: prevTier, toTier: proposedTier };
            }
          }
        }
      }

      db.prepare(`
        UPDATE crm_notifications
        SET status = ?, resolved_by = ?, resolved_at = ?, updated_at = ?
        WHERE id = ?
      `).run(nextStatus, user.username, nowIso, nowIso, notificationId);
    });

    const updated = db.prepare(`
      SELECT n.*, c.name AS customer_name, c.primary_phone, c.primary_email
      FROM crm_notifications n
      LEFT JOIN crm_customers c ON c.id = n.customer_id
      WHERE n.id = ?
    `).get(notificationId);

    if (upgradedInfo) {
      onBroadcast(upgradedInfo.rootId, {
        type: 'customer:updated',
        customerId: upgradedInfo.rootId,
        reason: 'tier_upgrade_approved',
        fromTier: upgradedInfo.fromTier,
        toTier: upgradedInfo.toTier,
      });
    }
    onNotify(
      { targetOwner: existing.target_owner, customerId: existing.customer_id },
      {
        type: 'notification:resolved',
        id: notificationId,
        status: nextStatus,
        resolvedBy: user.username,
        customerId: existing.customer_id,
      }
    );
    return {
      ok: true,
      alreadyResolved: false,
      upgraded: upgradedInfo,
      notification: formatNotificationRow(updated),
    };
  }

  /**
   * Supervisor/Admin Sales & Tier Funnel Analytics Dashboard (GET /api/crm/master/analytics).
   */
  function getMasterAnalytics({ range = 'today', tzOffset = -480, agents = [] } = {}, user) {
    if (!user || (user.role !== 'admin' && user.role !== 'supervisor')) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
    const cleanRange = ['today', '7d', '30d', 'all'].includes(String(range || '').toLowerCase())
      ? String(range).toLowerCase()
      : 'today';
    const rawTz = Number(tzOffset);
    const offsetMin = Number.isFinite(rawTz) ? Math.max(-840, Math.min(840, Math.trunc(rawTz))) : -480;
    const shiftMs = -offsetMin * 60 * 1000; // e.g. UTC+8 -> tzOffset=-480 -> +8h
    const nowMs = Date.now();
    const localNow = new Date(nowMs + shiftMs);
    const todayLocalMidnightUtcMs =
      Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate()) - shiftMs;
    const rangeStartMs =
      cleanRange === 'today'
        ? todayLocalMidnightUtcMs
        : cleanRange === '7d'
          ? todayLocalMidnightUtcMs - 6 * 86400 * 1000
          : cleanRange === '30d'
            ? todayLocalMidnightUtcMs - 29 * 86400 * 1000
            : 0;

    const allStores = listStores();
    const storeMap = new Map(allStores.map((s) => [s.storeId, s]));

    // Build agent lookup map (match by username or site)
    const agentInfoByKey = new Map();
    const agentCanonicalList = [];
    for (const a of Array.isArray(agents) ? agents : []) {
      const uname = String(a.username || '').trim().toLowerCase();
      if (!uname) continue;
      const entry = {
        username: uname,
        name: String(a.name || uname).trim(),
        site: String(a.site || uname).trim().toLowerCase(),
        disabled: Boolean(a.disabled),
      };
      agentCanonicalList.push(entry);
      agentInfoByKey.set(uname, entry);
      if (entry.site) agentInfoByKey.set(entry.site, entry);
    }

    // Build customer cluster map in memory (excluding whitelisted internal/official accounts without real paid orders)
    const excludedSet = getExcludedPhones();
    const allCustomers = db.prepare(`SELECT id, name, primary_phone, primary_email, tier, media_buyer, created_at FROM crm_customers`).all();
    const activeLinks = db.prepare(`SELECT primary_customer_id, linked_customer_id FROM crm_identity_links WHERE unlinked_at IS NULL`).all();
    const parentOf = new Map();
    for (const l of activeLinks) parentOf.set(l.linked_customer_id, l.primary_customer_id);

    const custById = new Map(allCustomers.map((c) => [c.id, c]));
    const findRoot = (cid) => {
      let cur = cid;
      const seen = new Set([cur]);
      while (parentOf.has(cur)) {
        const p = parentOf.get(cur);
        if (seen.has(p) || !custById.has(p)) break;
        seen.add(p);
        cur = p;
      }
      return cur;
    };

    const clusterMembers = new Map(); // rootId -> row[]
    for (const c of allCustomers) {
      const rId = findRoot(c.id);
      if (!clusterMembers.has(rId)) clusterMembers.set(rId, []);
      clusterMembers.get(rId).push(c);
    }

    // Current tier funnel snapshot across all active (non-excluded) cluster roots
    const paidRootSet = new Set();
    for (const po of db.prepare(`SELECT customer_id, record_kind, order_status, order_relation_type, amount FROM scrm_orders_mirror`).all()) {
      if (isRealPaidOrderRow(po)) paidRootSet.add(findRoot(po.customer_id));
    }
    const excludedRootSet = new Set();
    const funnelCounts = { D: 0, C: 0, B: 0, A: 0, S: 0 };
    const rootTierMap = new Map();
    for (const [rId, members] of clusterMembers.entries()) {
      if (!paidRootSet.has(rId) && members.some((m) => isExcludedPhone(m.primary_phone, excludedSet))) {
        excludedRootSet.add(rId);
        continue;
      }
      const root = custById.get(rId) || members[0];
      const t = getClusterTier(root, members);
      rootTierMap.set(rId, t);
      funnelCounts[t] = (funnelCounts[t] || 0) + 1;
    }

    // Fingerprints index for customer source resolution
    const allFps = db.prepare(`SELECT customer_id, store_domain, attribution_json, updated_at FROM crm_customer_fingerprints ORDER BY updated_at DESC`).all();
    const fpByRoot = new Map();
    for (const fp of allFps) {
      const rId = findRoot(fp.customer_id);
      if (!fpByRoot.has(rId)) fpByRoot.set(rId, []);
      fpByRoot.get(rId).push(fp);
    }

    function resolveSourceLabel(rId, storeDomain) {
      const list = fpByRoot.get(rId) || [];
      const ordered = storeDomain
        ? [...list.filter((f) => f.store_domain === storeDomain), ...list.filter((f) => f.store_domain !== storeDomain)]
        : list;
      const norm = pickPrimaryAttribution(ordered);
      if (norm?.summary) return norm.summary;
      return storeDomain || '直接 / WhatsApp';
    }

    const bindingByStore = new Map();
    for (const br of db.prepare(`SELECT store_id, username FROM crm_user_store_bindings ORDER BY created_at ASC`).all()) {
      if (!bindingByStore.has(br.store_id)) bindingByStore.set(br.store_id, canonicalizeAgent(br.username));
    }

    // Revenue attribution: strictly where the order was placed (store -> bound agent; manual chat_sale/legacy -> order.media_buyer)
    function resolveOrderOwner(root, order) {
      const isManual = order.store_id === 'chat_sale' || order.store_id === 'legacy_site' || String(order.oms_order_id || '').startsWith('manual_');
      if (isManual) {
        const mKey = canonicalizeAgent(order.media_buyer || root?.media_buyer || '');
        if (mKey) {
          const info = agentInfoByKey.get(mKey);
          return {
            username: info?.username || mKey,
            name: info?.name || resolveAgentDisplayName(mKey) || mKey,
            mode: 'manual_order',
          };
        }
        return { username: 'unassigned', name: '未归类', mode: 'unassigned' };
      }
      const boundKey = bindingByStore.get(order.store_id);
      const st = storeMap.get(order.store_id);
      const storeKey = canonicalizeAgent(boundKey || st?.assignedSite || st?.mediaBuyer || order.media_buyer || '');
      if (storeKey) {
        const info = agentInfoByKey.get(storeKey);
        return {
          username: info?.username || storeKey,
          name: info?.name || st?.mediaBuyerLabel || storeKey,
          mode: 'store_order',
        };
      }
      return { username: 'unassigned', name: '未归类', mode: 'unassigned' };
    }

    // Seed agent accumulators
    const agentStats = new Map();
    const ensureAgent = (username, name) => {
      if (!agentStats.has(username)) {
        agentStats.set(username, {
          username,
          name: name || username,
          paidOrders: 0,
          grossGmv: 0,
          refundedAmount: 0,
          netGmv: 0,
          payingCustomerSet: new Set(),
          activeAbandonedCount: 0,
          activeAbandonedAmount: 0,
          recoveredAbandonedCount: 0,
          upgradedCustomerSet: new Set(),
        });
      }
      return agentStats.get(username);
    };
    for (const a of agentCanonicalList) {
      if (!a.disabled) ensureAgent(a.username, a.name);
    }

    // Aggregate orders & abandoned checkouts
    const allOrders = db.prepare(`
      SELECT oms_order_id, customer_id, record_kind, store_id, store_domain, order_number,
             order_relation_type, converted_order_id, order_status, fulfillment_status,
             amount, refunded_amount, currency, media_buyer, placed_at, paid_at, synced_at,
             order_tier_snapshot
      FROM scrm_orders_mirror
      ORDER BY COALESCE(paid_at, placed_at, synced_at) DESC
    `).all();

    const summaryPayingSet = new Set();
    let totalPaidOrders = 0;
    let totalGrossGmv = 0;
    let totalRefunded = 0;
    let totalNetGmv = 0;
    let totalActiveAbandoned = 0;
    let totalActiveAbandonedAmt = 0;
    let totalRecoveredAbandoned = 0;

    const tierContrib = {
      S: { tier: 'S', orderCount: 0, grossGmv: 0, netGmv: 0 },
      A: { tier: 'A', orderCount: 0, grossGmv: 0, netGmv: 0 },
      B: { tier: 'B', orderCount: 0, grossGmv: 0, netGmv: 0 },
      C: { tier: 'C', orderCount: 0, grossGmv: 0, netGmv: 0 },
      D: { tier: 'D', orderCount: 0, grossGmv: 0, netGmv: 0 },
    };
    const contributions = [];

    for (const o of allOrders) {
      const eventMs = parseIsoMs(o.record_kind === 'order' ? (o.paid_at || o.placed_at || o.synced_at) : (o.placed_at || o.synced_at));
      if (rangeStartMs > 0 && (!eventMs || eventMs < rangeStartMs)) continue;

      const rId = findRoot(o.customer_id);
      if (excludedRootSet.has(rId) && !isRealPaidOrderRow(o)) continue;
      const root = custById.get(rId);
      const owner = resolveOrderOwner(root, o);
      const bucket = ensureAgent(owner.username, owner.name);
      const amt = Math.max(0, Number(o.amount || 0));
      const refAmt = Math.max(0, Number(o.refunded_amount || 0));

      if (o.record_kind === 'abandoned') {
        if (o.converted_order_id) {
          totalRecoveredAbandoned += 1;
          bucket.recoveredAbandonedCount += 1;
        } else {
          totalActiveAbandoned += 1;
          totalActiveAbandonedAmt += amt;
          bucket.activeAbandonedCount += 1;
          bucket.activeAbandonedAmount += amt;
        }
        continue;
      }

      if (o.order_status !== 'paid' && o.order_status !== 'partially_refunded') continue;
      if (o.order_relation_type === 'reship' || amt <= 0) continue;

      const netAmt = Math.max(0, amt - refAmt);
      totalPaidOrders += 1;
      totalGrossGmv += amt;
      totalRefunded += refAmt;
      totalNetGmv += netAmt;
      summaryPayingSet.add(rId);

      bucket.paidOrders += 1;
      bucket.grossGmv += amt;
      bucket.refundedAmount += refAmt;
      bucket.netGmv += netAmt;
      bucket.payingCustomerSet.add(rId);

      const currentTier = rootTierMap.get(rId) || 'D';
      const snapT = String(o.order_tier_snapshot || '').trim().toUpperCase();
      const tierAtOrder = VALID_EXPLICIT_TIERS.has(snapT) ? snapT : currentTier;
      tierContrib[tierAtOrder].orderCount += 1;
      tierContrib[tierAtOrder].grossGmv += amt;
      tierContrib[tierAtOrder].netGmv += netAmt;

      if (contributions.length < 200) {
        contributions.push({
          omsOrderId: o.oms_order_id,
          orderNumber: o.order_number,
          storeId: o.store_id,
          storeDomain: o.store_domain,
          customerId: rId,
          customerName: root?.name || root?.primary_phone || root?.primary_email || rId,
          primaryPhone: root?.primary_phone || null,
          tierAtOrder,
          currentTier,
          amount: Number(amt.toFixed(2)),
          refundedAmount: Number(refAmt.toFixed(2)),
          netAmount: Number(netAmt.toFixed(2)),
          currency: o.currency || 'USD',
          source: String(o.oms_order_id || '').startsWith('manual_')
            ? (o.order_relation_type === 'legacy_backfill'
              ? `老站补录${o.store_domain && o.store_domain !== '老站历史' ? ' / ' + o.store_domain : ''}`
              : `WA 聊单${o.store_domain && o.store_domain !== 'WhatsApp 聊单' ? ' / ' + o.store_domain : ''}`)
            : resolveSourceLabel(rId, o.store_domain),
          ownerUsername: owner.username,
          ownerName: owner.name,
          ownerMode: owner.mode,
          placedAt: o.placed_at,
          paidAt: o.paid_at || o.placed_at,
          orderStatus: o.order_status,
          fulfillmentStatus: o.fulfillment_status,
        });
      }
    }

    // Tier upgrade events (exclude initial_backfill!)
    const upgradeRows = db.prepare(`
      SELECT e.*, c.name AS customer_name, c.primary_phone, c.primary_email
      FROM crm_tier_events e
      LEFT JOIN crm_customers c ON c.id = e.customer_id
      WHERE e.is_upgrade = 1 AND e.source != 'initial_backfill'
      ORDER BY e.occurred_at DESC, e.created_at DESC
      LIMIT 2000
    `).all();

    const todayUpgradedSet = new Set();
    const rangeUpgradedSet = new Set();
    let todayUpgradeEvents = 0;
    let rangeUpgradeEvents = 0;
    const todayTransitions = { 'D->C': 0, 'C->B': 0, 'B->A': 0, 'A->S': 0, other: 0 };
    const rangeTransitions = { 'D->C': 0, 'C->B': 0, 'B->A': 0, 'A->S': 0, other: 0 };
    const recentUpgrades = [];

    for (const ev of upgradeRows) {
      const ms = parseIsoMs(ev.occurred_at || ev.created_at);
      const rId = findRoot(ev.customer_id);
      const key = `${ev.from_tier}->${ev.to_tier}`;
      if (ms && ms >= todayLocalMidnightUtcMs) {
        todayUpgradedSet.add(rId);
        todayUpgradeEvents += 1;
        if (Object.prototype.hasOwnProperty.call(todayTransitions, key)) todayTransitions[key] += 1;
        else todayTransitions.other += 1;
      }
      if (rangeStartMs === 0 || (ms && ms >= rangeStartMs)) {
        rangeUpgradedSet.add(rId);
        rangeUpgradeEvents += 1;
        if (Object.prototype.hasOwnProperty.call(rangeTransitions, key)) rangeTransitions[key] += 1;
        else rangeTransitions.other += 1;

        const root = custById.get(rId);
        const actorKey = ev.actor && ev.actor !== 'system' ? canonicalizeAgent(ev.actor) : '';
        const ownerKey = actorKey || canonicalizeAgent(root?.media_buyer || '');
        const ownerInfo = ownerKey ? agentInfoByKey.get(ownerKey) : null;
        if (ownerInfo && agentStats.has(ownerInfo.username)) {
          agentStats.get(ownerInfo.username).upgradedCustomerSet.add(rId);
        }
        if (recentUpgrades.length < 15) {
          recentUpgrades.push({
            id: ev.id,
            customerId: rId,
            customerName: ev.customer_name || root?.name || ev.primary_phone || ev.primary_email || rId,
            fromTier: ev.from_tier,
            toTier: ev.to_tier,
            source: ev.source,
            reason: ev.reason,
            actor: ev.actor,
            occurredAt: ev.occurred_at,
          });
        }
      }
    }

    const pendingSugRow = db.prepare(`
      SELECT COUNT(*) AS cnt FROM crm_notifications
      WHERE kind = 'tier_upgrade_suggestion' AND status = 'pending'
    `).get();

    const formatAgent = (s) => {
      const payingCustomers = s.payingCustomerSet.size;
      const denom = s.paidOrders + s.activeAbandonedCount;
      return {
        username: s.username,
        name: s.name,
        paidOrders: s.paidOrders,
        payingCustomers,
        grossGmv: Number(s.grossGmv.toFixed(2)),
        refundedAmount: Number(s.refundedAmount.toFixed(2)),
        netGmv: Number(s.netGmv.toFixed(2)),
        aov: s.paidOrders > 0 ? Number((s.netGmv / s.paidOrders).toFixed(2)) : 0,
        activeAbandonedCount: s.activeAbandonedCount,
        activeAbandonedAmount: Number(s.activeAbandonedAmount.toFixed(2)),
        recoveredAbandonedCount: s.recoveredAbandonedCount,
        conversionRate: denom > 0 ? Number(((s.paidOrders / denom) * 100).toFixed(1)) : 0,
        sharePct: totalNetGmv > 0 ? Number(((s.netGmv / totalNetGmv) * 100).toFixed(1)) : 0,
        upgradedCustomers: s.upgradedCustomerSet.size,
      };
    };

    const byAgent = [...agentStats.values()]
      .filter((s) => s.username !== 'unassigned' || s.paidOrders > 0 || s.activeAbandonedCount > 0)
      .map(formatAgent)
      .sort((a, b) => {
        if (a.username === 'unassigned') return 1;
        if (b.username === 'unassigned') return -1;
        return b.netGmv - a.netGmv || b.paidOrders - a.paidOrders || a.name.localeCompare(b.name);
      });

    const leaderboard = byAgent
      .filter((a) => a.username !== 'unassigned')
      .map((a, idx) => ({ rank: idx + 1, ...a }));

    const byTier = ['S', 'A', 'B', 'C', 'D'].map((t) => {
      const row = tierContrib[t];
      return {
        tier: t,
        orderCount: row.orderCount,
        grossGmv: Number(row.grossGmv.toFixed(2)),
        netGmv: Number(row.netGmv.toFixed(2)),
        sharePct: totalNetGmv > 0 ? Number(((row.netGmv / totalNetGmv) * 100).toFixed(1)) : 0,
      };
    });

    const totalDenom = totalPaidOrders + totalActiveAbandoned;
    return {
      range: cleanRange,
      generatedAt: new Date().toISOString(),
      summary: {
        paidOrders: totalPaidOrders,
        payingCustomers: summaryPayingSet.size,
        grossGmv: Number(totalGrossGmv.toFixed(2)),
        refundedAmount: Number(totalRefunded.toFixed(2)),
        netGmv: Number(totalNetGmv.toFixed(2)),
        aov: totalPaidOrders > 0 ? Number((totalNetGmv / totalPaidOrders).toFixed(2)) : 0,
        activeAbandonedCount: totalActiveAbandoned,
        activeAbandonedAmount: Number(totalActiveAbandonedAmt.toFixed(2)),
        recoveredAbandonedCount: totalRecoveredAbandoned,
        conversionRate: totalDenom > 0 ? Number(((totalPaidOrders / totalDenom) * 100).toFixed(1)) : 0,
      },
      byAgent,
      funnel: {
        totalCustomers: clusterMembers.size,
        counts: funnelCounts,
        todayUpgradedCustomers: todayUpgradedSet.size,
        todayUpgradeEvents,
        todayTransitions,
        rangeUpgradedCustomers: rangeUpgradedSet.size,
        rangeUpgradeEvents,
        transitions: rangeTransitions,
        pendingSuggestions: Number(pendingSugRow?.cnt || 0),
        rules: {
          C: {
            minDwellSeconds: DWELL_THRESHOLD_SEC,
            minViewedProducts: VIEWED_PRODUCTS_THRESHOLD,
            operator: 'AND',
            strict: true,
          },
        },
        recentUpgrades,
      },
      leaderboard,
      byTier,
      contributions,
    };
  }

  function getCustomerCompactSummary(customerId, user) {
    try {
      const c360 = getCustomer360(customerId, user);
      if (!c360) return null;
      const abandoned = (c360.orders || []).filter((o) => o.recordKind === 'abandoned' && !o.convertedOrderId);
      return {
        id: c360.id,
        name: c360.name || '',
        displayName: c360.displayName || c360.name || '',
        firstName: c360.firstName || null,
        lastName: c360.lastName || null,
        aliasName: (c360.myProfile?.aliasName || '').trim() || '',
        tier: c360.tier || 'D',
        customerStatus: c360.customerStatus || '',
        primaryPhone: c360.primaryPhone || null,
        primaryEmail: c360.primaryEmail || null,
        phones: c360.phones || [],
        emails: c360.emails || [],
        waAvatarChat: c360.waAvatarChat || '',
        language: c360.language || '',
        address: c360.address || null,
        regionHint: c360.regionHint || '',
        stores: (c360.stores || []).map((s) => ({ storeId: s.storeId, storeDomain: s.storeDomain, mediaBuyerLabel: s.mediaBuyerLabel })),
        paidCount: Number(c360.orderSummary?.paidCount) || 0,
        totalSpent: c360.orderSummary?.totalSpent || '0.00',
        activeAbandonedCount: Number(c360.orderSummary?.activeAbandonedCount) || 0,
        inTransitOrExceptionCount: Number(c360.orderSummary?.inTransitOrExceptionCount) || 0,
        latestAbandoned: abandoned[0]
          ? {
              storeDomain: abandoned[0].storeDomain,
              amount: abandoned[0].amount,
              currency: abandoned[0].currency,
              placedAt: abandoned[0].placedAt,
              recoveryMail: abandoned[0].recoveryMail || null,
            }
          : null,
        autoEmailSummary: c360.autoEmailSummary || null,
        lastContactAt: c360.lastContactAt || c360.collisionBanner?.lastContactAt || null,
        lastContactBy: c360.lastContactBy || c360.collisionBanner?.lastContactBy || null,
        lastContactChannel: c360.lastContactChannel || c360.collisionBanner?.lastContactChannel || null,
        tags: (c360.tags || []).slice(0, 8),
      };
    } catch {
      return null;
    }
  }

  const emailService = createCrmEmailService({
    db,
    dataDir,
    defaultFetchImpl: opts.emailFetchImpl || fetch,
    helpers: {
      resolveCluster,
      canUserAccessCustomer,
      getUserBoundStoreIds,
      resolveOrUpsertCustomer,
      resolveStore,
      getCustomerCompactSummary,
      getViewerMode,
      addTimeline,
      listStores,
      isSupRole,
      agentKeyOf,
      resolveStoreNotificationTargets,
      formatNotificationRow,
      onBroadcast,
      onNotify,
    },
  });

  const broadcastService = createCrmBroadcastService({
    db,
    dataDir: opts.dataDir || '',
    emailService,
    waDispatcher: opts.broadcastWaDispatcher || null,
    waAccountsProvider: opts.broadcastWaAccountsProvider || null,
    waHourlyLimit: opts.broadcastWaHourlyLimit,
    waWindowMs: opts.broadcastWaWindowMs,
    nowFn: opts.broadcastNowFn,
    autoKick: opts.broadcastAutoKick !== false,
    helpers: {
      resolveCluster,
      canUserAccessCustomer,
      getUserBoundStoreIds,
      getViewerMode,
      addTimeline,
      listStores,
      onBroadcast,
      onNotify,
    },
  });

  if (opts.autoBackfillTier !== false) {
    try { runOneTimeTierBackfill(); } catch {}
    try { runZeroPaidTierCleanup(); } catch {}
    try { runMergeLaomaoToGuanghui(); } catch {}
    try { runTeamAssetMigration(); } catch {}
    try { runAbandonedRecoveryBackfill(); } catch {}
    try { backfillZeroAmountAbandonedOrders(); } catch {}
    try { emailService.runServiceMailAutoMigration(); } catch {}
  }

  function getViewerPiiStatus(user) {
    const vm = getViewerMode(user);
    return {
      masked: Boolean(vm.isMasked),
      crossIsolated: Boolean(vm.isCrossIsolated),
      bodyMasking: Boolean(vm.bodyMasking),
      tempUnlockUntil: vm.activeGrant?.mode === 'temp_unlock' ? vm.activeGrant.expiresAt : null,
      exempt: vm.activeGrant?.mode === 'exempt',
      policy: vm.policy,
    };
  }

  function getPiiOverviewForMaster(agents = []) {
    return piiGuard.listPiiOverview(db, agents);
  }

  function updatePiiPolicyByAdmin(patch, actor) {
    return piiGuard.updatePiiPolicy(db, patch, actor);
  }

  function grantPiiAccessByAdmin(input, actor) {
    return piiGuard.grantPiiAccess(db, { ...input, actor });
  }

  function revokePiiAccessByAdmin(input, actor) {
    return piiGuard.revokePiiAccess(db, { ...input, actor });
  }

  function collectClusterAvatarKeys(customerId) {
    const { rootId, memberIds } = resolveCluster(customerId);
    const ph = memberIds.map(() => '?').join(', ');
    const members = db.prepare(`SELECT id, primary_phone FROM crm_customers WHERE id IN (${ph})`).all(...memberIds);
    const phones = [];
    const chats = [];
    for (const m of members) if (m?.primary_phone) phones.push(m.primary_phone);
    for (const r of db.prepare(`SELECT kind, normalized_value FROM crm_customer_identities WHERE customer_id IN (${ph}) AND kind IN ('phone', 'wa_lid')`).all(...memberIds)) {
      if (r.kind === 'phone') phones.push(r.normalized_value);
      else if (r.kind === 'wa_lid') chats.push(r.normalized_value);
    }
    for (const w of db.prepare(`SELECT wa_chat_id FROM crm_wa_touchpoints WHERE customer_id IN (${ph}) AND wa_chat_id IS NOT NULL AND wa_chat_id != ''`).all(...memberIds)) {
      chats.push(w.wa_chat_id);
    }
    return { rootId, keys: { customerIds: memberIds, phones, chats } };
  }

  function getCustomerAvatar(customerId, user) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    if (!canUserAccessCustomer(user, customerId)) throw Object.assign(new Error('Forbidden'), { status: 403 });
    if (!dataDir) return null;
    const { keys } = collectClusterAvatarKeys(customerId);
    return avatarVault.lookupAvatar(dataDir, keys, { expandCrm: false });
  }

  function uploadCustomerAvatar(customerId, { bytes, dataUrl }, user) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    if (!canUserAccessCustomer(user, customerId)) throw Object.assign(new Error('Forbidden'), { status: 403 });
    if (!dataDir) throw Object.assign(new Error('Avatar vault unavailable'), { status: 503 });
    let buf = Buffer.isBuffer(bytes) ? bytes : null;
    if (!buf && typeof dataUrl === 'string' && dataUrl.trim()) {
      const m = /^data:image\/(?:jpeg|jpg|png|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl.trim());
      if (!m) throw Object.assign(new Error('仅支持 JPG / PNG / WebP / GIF 格式图片'), { status: 415 });
      buf = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
    }
    if (!buf || !buf.length) throw Object.assign(new Error('请提供有效的图片文件'), { status: 400 });
    if (buf.length > avatarVault.MAX_AVATAR_BYTES) throw Object.assign(new Error('头像图片不能超过 1MB'), { status: 413 });
    const { rootId, keys } = collectClusterAvatarKeys(customerId);
    const saved = avatarVault.saveAvatar(dataDir, keys, {
      bytes: buf,
      source: 'manual',
      by: user.username || user.site || 'user',
      expandCrm: false,
    });
    return {
      ok: true,
      customerId: rootId,
      avatarVersion: String(Date.now()),
      mime: saved.mime,
      size: saved.size,
      source: saved.source,
      keysWritten: saved.keysWritten,
    };
  }

  function clearCustomerManualAvatar(customerId, user) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    if (!canUserAccessCustomer(user, customerId)) throw Object.assign(new Error('Forbidden'), { status: 403 });
    if (!dataDir) return { ok: true, cleared: 0 };
    const { rootId, keys } = collectClusterAvatarKeys(customerId);
    const out = avatarVault.clearManualAvatar(dataDir, keys, { expandCrm: false });
    return { ok: true, customerId: rootId, cleared: out.cleared };
  }

  // ---------------------------------------------------------------------------
  // Read-only Storefront/HQ Catalog & Pricing Snapshot Cache (PRD Phase 2)
  // + Same-Origin Disk-Cached Product Image Proxy (keeps PAGE_CSP img-src 'self')
  // ---------------------------------------------------------------------------
  const CATALOG_IMG_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  const CATALOG_IMG_MAX_BYTES = 5 * 1024 * 1024;
  const catalogImageUrlByKey = new Map();
  const catalogImageInflight = new Map();
  let catalogImageIndexHydratedAt = 0;

  function registerCatalogImageUrl(rawUrl) {
    const clean = String(rawUrl || '').trim();
    if (!clean) return '';
    if (clean.startsWith('/api/crm/catalog/image?') || clean.startsWith('/')) return clean;
    let parsed;
    try {
      parsed = new URL(clean);
    } catch {
      return '';
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    const key = crypto.createHash('sha256').update(clean).digest('hex').slice(0, 16);
    catalogImageUrlByKey.set(key, clean);
    return `/api/crm/catalog/image?k=${key}`;
  }

  function hydrateCatalogImageIndexFromDb(force = false) {
    const now = Date.now();
    if (!force && catalogImageIndexHydratedAt && now - catalogImageIndexHydratedAt < 30_000) return;
    catalogImageIndexHydratedAt = now;
    try {
      const catRow = readCatalogSnapshotRow('global');
      if (catRow?.payload_json) {
        const p = safeJsonParse(catRow.payload_json, {});
        for (const it of Array.isArray(p.items) ? p.items : []) {
          if (it?.imageUrl) registerCatalogImageUrl(it.imageUrl);
        }
      }
      const ordRows = db.prepare(`SELECT items_json FROM scrm_orders_mirror WHERE items_json LIKE '%http%'`).all();
      for (const r of ordRows) {
        for (const it of safeJsonParse(r.items_json, [])) {
          const u = it?.imageUrl || it?.image_url || it?.thumbnail;
          if (u) registerCatalogImageUrl(u);
        }
      }
    } catch {}
  }

  function detectSafeCatalogImageMime(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
      return 'image/png';
    }
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return 'image/jpeg';
    }
    const head6 = buf.subarray(0, 6).toString('ascii');
    if (head6 === 'GIF87a' || head6 === 'GIF89a') {
      return 'image/gif';
    }
    if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
      return 'image/webp';
    }
    return '';
  }

  async function fetchCatalogImage(user, rawKey) {
    if (!user || user.role === 'tech') {
      throw Object.assign(new Error('Forbidden'), { status: 403, code: 'FORBIDDEN' });
    }
    const key = String(rawKey || '').trim().toLowerCase();
    if (!/^[a-f0-9]{16}$/.test(key)) {
      throw Object.assign(new Error('Invalid catalog image key'), { status: 400, code: 'INVALID_IMAGE_KEY' });
    }
    let targetUrl = catalogImageUrlByKey.get(key);
    if (!targetUrl) {
      hydrateCatalogImageIndexFromDb(true);
      targetUrl = catalogImageUrlByKey.get(key);
    }
    if (!targetUrl) {
      throw Object.assign(new Error('Catalog image not found'), { status: 404, code: 'IMAGE_NOT_FOUND' });
    }

    const cacheDir = dataDir ? path.join(dataDir, 'catalog-images') : '';
    const binPath = cacheDir ? path.join(cacheDir, `${key}.bin`) : '';
    const mimePath = cacheDir ? path.join(cacheDir, `${key}.mime`) : '';
    if (binPath && mimePath) {
      try {
        const st = fs.statSync(binPath);
        if (st.isFile() && st.size > 0 && Date.now() - st.mtimeMs < CATALOG_IMG_TTL_MS) {
          const mimeType = fs.readFileSync(mimePath, 'utf8').trim();
          if (/^image\/(png|jpeg|webp|gif)$/.test(mimeType)) {
            const buffer = fs.readFileSync(binPath);
            return { buffer, mimeType, sizeBytes: buffer.length, cached: true };
          }
        }
      } catch {}
    }

    if (catalogImageInflight.has(key)) return catalogImageInflight.get(key);
    const job = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        const res = await catalogFetchImpl(targetUrl, {
          method: 'GET',
          headers: {
            Accept: 'image/webp,image/png,image/jpeg,image/gif,*/*;q=0.8',
            'User-Agent': 'WA-SCRM-CatalogProxy/1.0',
          },
          redirect: 'follow',
          signal: controller.signal,
        });
        if (!res.ok) {
          throw Object.assign(new Error(`Upstream image HTTP ${res.status}`), { status: 502, code: 'UPSTREAM_IMAGE_ERROR' });
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (!buf.length || buf.length > CATALOG_IMG_MAX_BYTES) {
          throw Object.assign(new Error('Upstream image size out of range'), { status: 502, code: 'UPSTREAM_IMAGE_SIZE' });
        }
        const mimeType = detectSafeCatalogImageMime(buf);
        if (!mimeType) {
          throw Object.assign(new Error('Upstream response is not a valid image'), { status: 502, code: 'UPSTREAM_IMAGE_INVALID' });
        }
        if (cacheDir) {
          try {
            fs.mkdirSync(cacheDir, { recursive: true });
            const suffix = `.tmp.${process.pid}.${Date.now()}`;
            fs.writeFileSync(binPath + suffix, buf);
            fs.renameSync(binPath + suffix, binPath);
            fs.writeFileSync(mimePath + suffix, mimeType, 'utf8');
            fs.renameSync(mimePath + suffix, mimePath);
          } catch {}
        }
        return { buffer: buf, mimeType, sizeBytes: buf.length, cached: false };
      } catch (err) {
        if (err?.status) throw err;
        throw Object.assign(new Error(err?.name === 'AbortError' ? 'Upstream image fetch timeout' : 'Upstream image fetch failed'), {
          status: 502,
          code: 'UPSTREAM_IMAGE_FETCH_FAILED',
        });
      } finally {
        clearTimeout(timer);
      }
    })();
    catalogImageInflight.set(key, job);
    try {
      return await job;
    } finally {
      if (catalogImageInflight.get(key) === job) catalogImageInflight.delete(key);
    }
  }

  function readCatalogSnapshotRow(scopeKey = 'global') {
    try {
      return db.prepare(`SELECT * FROM crm_catalog_snapshots WHERE scope_key = ?`).get(scopeKey) || null;
    } catch {
      return null;
    }
  }

  function formatCatalogSnapshotRow(row, { storeId = '' } = {}) {
    if (!row) {
      return {
        ok: true,
        available: false,
        stale: false,
        snapshotVersion: '',
        etag: '',
        currency: 'USD',
        source: 'vialcove-hq',
        storeId: String(storeId || '').trim().toLowerCase() || 'global',
        itemCount: 0,
        generatedAt: null,
        syncedAt: null,
        lastCheckedAt: null,
        lastError: '',
        items: [],
        shippingRules: [],
        protectionRule: null,
        giftRules: [],
        couponPresets: [],
        storeOverrides: {},
      };
    }
    const payload = safeJsonParse(row.payload_json, {});
    const rawItems = Array.isArray(payload.items) ? payload.items : [];
    const items = rawItems.map((it) => {
      if (!it || typeof it !== 'object') return it;
      const rawImg = String(it.imageUrl || '').trim();
      if (!rawImg) return it;
      const proxied = registerCatalogImageUrl(rawImg);
      return proxied && proxied !== it.imageUrl ? { ...it, imageUrl: proxied } : it;
    });
    const storeOverrides = (payload.storeOverrides && typeof payload.storeOverrides === 'object') ? payload.storeOverrides : {};
    const sid = String(storeId || '').trim().toLowerCase();
    const override = sid && storeOverrides[sid] && typeof storeOverrides[sid] === 'object' ? storeOverrides[sid] : null;
    const shippingRules = Array.isArray(override?.shippingRules) && override.shippingRules.length
      ? override.shippingRules
      : (Array.isArray(payload.shippingRules) ? payload.shippingRules : []);
    const protectionRule = override?.protectionRule && typeof override.protectionRule === 'object'
      ? override.protectionRule
      : (payload.protectionRule && typeof payload.protectionRule === 'object' ? payload.protectionRule : null);
    const giftRules = Array.isArray(override?.giftRules) && override.giftRules.length
      ? override.giftRules
      : (Array.isArray(payload.giftRules) ? payload.giftRules : []);
    const couponPresets = Array.isArray(override?.couponPresets) && override.couponPresets.length
      ? override.couponPresets
      : (Array.isArray(payload.couponPresets) ? payload.couponPresets : []);
    const syncedMs = parseIsoMs(row.synced_at);
    const stale = Boolean(syncedMs && (Date.now() - syncedMs > CATALOG_STALE_MS));
    return {
      ok: true,
      available: items.length > 0,
      stale,
      snapshotVersion: row.snapshot_version || payload.snapshotVersion || '',
      etag: row.etag || '',
      currency: row.currency || payload.currency || 'USD',
      source: row.source || payload.source || 'vialcove-hq',
      storeId: sid || 'global',
      itemCount: items.length,
      generatedAt: row.generated_at || payload.generatedAt || null,
      syncedAt: row.synced_at || null,
      lastCheckedAt: row.last_checked_at || row.synced_at || null,
      lastError: row.last_error || '',
      items,
      shippingRules,
      protectionRule,
      giftRules,
      couponPresets,
      storeOverrides,
    };
  }

  function getCatalogSnapshot(user, { storeId = '' } = {}) {
    if (user && user.role === 'tech') {
      throw Object.assign(new Error('Forbidden'), { status: 403, code: 'FORBIDDEN' });
    }
    const row = readCatalogSnapshotRow('global');
    return formatCatalogSnapshotRow(row, { storeId });
  }

  async function syncCatalogSnapshotFromHq({ force = false, trigger = 'manual', actor = '', storeId = '' } = {}) {
    if (catalogSyncInflight) return catalogSyncInflight;
    const job = (async () => {
      const cachedRow = readCatalogSnapshotRow('global');
      if (!omsBaseUrl || !omsSecret) {
        return {
          ...formatCatalogSnapshotRow(cachedRow, { storeId }),
          degraded: true,
          error: 'HQ 同步地址或密钥未配置',
        };
      }
      const nowIso = new Date().toISOString();
      const pathAndQuery = '/wp-json/scrm-bridge/v1/catalog/snapshot';
      const headers = {
        Accept: 'application/json',
        ...signGetHeaders(omsSecret, pathAndQuery),
      };
      if (!force && cachedRow?.snapshot_version) {
        headers['If-None-Match'] = cachedRow.etag || `W/"${cachedRow.snapshot_version}"`;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      try {
        const res = await catalogFetchImpl(`${omsBaseUrl}${pathAndQuery}`, {
          method: 'GET',
          headers,
          signal: controller.signal,
        });
        if (res.status === 304) {
          if (cachedRow) {
            db.prepare(`UPDATE crm_catalog_snapshots SET last_checked_at = ?, last_error = '' WHERE scope_key = 'global'`).run(nowIso);
          }
          return {
            ...formatCatalogSnapshotRow(readCatalogSnapshotRow('global'), { storeId }),
            unchanged: true,
            trigger,
          };
        }
        if (!res.ok) {
          const errMsg = `HQ catalog HTTP ${res.status}`;
          if (cachedRow) {
            db.prepare(`UPDATE crm_catalog_snapshots SET last_checked_at = ?, last_error = ? WHERE scope_key = 'global'`).run(nowIso, errMsg);
          }
          return {
            ...formatCatalogSnapshotRow(readCatalogSnapshotRow('global'), { storeId }),
            degraded: true,
            error: errMsg,
            trigger,
          };
        }
        const data = await res.json();
        if (data?.unchanged === true) {
          if (cachedRow) {
            db.prepare(`UPDATE crm_catalog_snapshots SET last_checked_at = ?, last_error = '' WHERE scope_key = 'global'`).run(nowIso);
          }
          return {
            ...formatCatalogSnapshotRow(readCatalogSnapshotRow('global'), { storeId }),
            unchanged: true,
            trigger,
          };
        }
        if (!data || !Array.isArray(data.items) || data.items.length === 0) {
          const errMsg = 'HQ 报价快照返回空商品目录，已保留本地缓存';
          if (cachedRow) {
            db.prepare(`UPDATE crm_catalog_snapshots SET last_checked_at = ?, last_error = ? WHERE scope_key = 'global'`).run(nowIso, errMsg);
          }
          return {
            ...formatCatalogSnapshotRow(readCatalogSnapshotRow('global'), { storeId }),
            degraded: true,
            error: errMsg,
            trigger,
          };
        }
        const version = String(data.snapshotVersion || '').trim();
        const etag = String(res.headers?.get?.('etag') || (version ? `W/"${version}"` : '')).trim();
        const currency = String(data.currency || 'USD').trim().toUpperCase() || 'USD';
        const source = String(data.source || 'vialcove-hq').trim() || 'vialcove-hq';
        const generatedAt = toIsoUtc(data.generatedAt, nowIso);
        const cleanPayload = {
          snapshotVersion: version,
          generatedAt,
          currency,
          source,
          items: data.items,
          shippingRules: Array.isArray(data.shippingRules) ? data.shippingRules : [],
          protectionRule: data.protectionRule && typeof data.protectionRule === 'object' ? data.protectionRule : null,
          giftRules: Array.isArray(data.giftRules) ? data.giftRules : [],
          couponPresets: Array.isArray(data.couponPresets) ? data.couponPresets : [],
          storeOverrides: data.storeOverrides && typeof data.storeOverrides === 'object' ? data.storeOverrides : {},
        };
        db.prepare(`
          INSERT INTO crm_catalog_snapshots(
            scope_key, snapshot_version, etag, currency, source, item_count,
            generated_at, synced_at, last_checked_at, last_error, payload_json
          ) VALUES ('global', ?, ?, ?, ?, ?, ?, ?, ?, '', ?)
          ON CONFLICT(scope_key) DO UPDATE SET
            snapshot_version = excluded.snapshot_version,
            etag = excluded.etag,
            currency = excluded.currency,
            source = excluded.source,
            item_count = excluded.item_count,
            generated_at = excluded.generated_at,
            synced_at = excluded.synced_at,
            last_checked_at = excluded.last_checked_at,
            last_error = '',
            payload_json = excluded.payload_json
        `).run(
          version,
          etag,
          currency,
          source,
          cleanPayload.items.length,
          generatedAt,
          nowIso,
          nowIso,
          JSON.stringify(cleanPayload)
        );
        cachedCatalogSkuIndex = { version: '', map: new Map() };
        try { backfillZeroAmountAbandonedOrders(nowIso); } catch {}
        return {
          ...formatCatalogSnapshotRow(readCatalogSnapshotRow('global'), { storeId }),
          updated: true,
          trigger,
          actor: String(actor || ''),
        };
      } catch (err) {
        const errMsg = err?.name === 'AbortError' ? 'HQ 报价快照拉取超时' : String(err?.message || 'HQ 报价快照拉取失败').slice(0, 180);
        if (cachedRow) {
          try {
            db.prepare(`UPDATE crm_catalog_snapshots SET last_checked_at = ?, last_error = ? WHERE scope_key = 'global'`).run(nowIso, errMsg);
          } catch {}
        }
        return {
          ...formatCatalogSnapshotRow(readCatalogSnapshotRow('global'), { storeId }),
          degraded: true,
          error: errMsg,
          trigger,
        };
      } finally {
        clearTimeout(timer);
      }
    })();
    catalogSyncInflight = job;
    try {
      return await job;
    } finally {
      if (catalogSyncInflight === job) catalogSyncInflight = null;
    }
  }

  return {
    REPURCHASE_TAG,
    TIER_RANK,
    getViewerMode,
    getViewerPiiStatus,
    getPiiOverviewForMaster,
    updatePiiPolicyByAdmin,
    getCatalogSnapshot,
    syncCatalogSnapshotFromHq,
    fetchCatalogImage,
    grantPiiAccessByAdmin,
    revokePiiAccessByAdmin,
    getCustomerAvatar,
    uploadCustomerAvatar,
    clearCustomerManualAvatar,
    sanitizeWsPayloadForUser,
    resolveWaTargetForCustomer,
    runOneTimeTierBackfill,
    runZeroPaidTierCleanup,
    runMergeLaomaoToGuanghui,
    runTeamAssetMigration,
    runAbandonedRecoveryBackfill,
    backfillZeroAmountAbandonedOrders,
    reconcileAllClusterTiers,
    resolveCluster,
    getUserBoundStoreIds,
    setUserBoundStoreIds,
    canUserAccessCustomer,
    resolveOrUpsertCustomer,
    searchIdentitiesForLink,
    linkIdentities,
    unlinkIdentity,
    getLinkSuggestions,
    dismissLinkSuggestion,
    ingestStorefrontEvent,
    ingestOmsEvent,
    processDueCooldownTodos,
    catchUpFromOms,
    refreshCustomerFingerprints,
    refreshOrderTracking,
    fetchOrderPoster,
    fetchOrderPosterImage,
    getCustomer360,
    listCustomers,
    lookupCustomerForAgent,
    resolveJumpIntoCrm,
    recordAgentContact,
    updateBirthday,
    createCustomerManual,
    updateCustomerProfile,
    batchUpdateTags,
    createManualOrder,
    deleteManualOrder,
    deleteCustomer,
    listTodos,
    resolveTodo,
    listNotifications,
    actOnNotification,
    getMasterAnalytics,
    listStores,
    updateStoreConfig,
    isEmailSuppressed: emailService.isEmailSuppressed,
    ingestInboundEmail: emailService.ingestInboundEmail,
    listEmailThreads: emailService.listEmailThreads,
    listCustomerEmails: emailService.listCustomerEmails,
    getEmailThread: emailService.getEmailThread,
    markEmailThreadRead: emailService.markEmailThreadRead,
    markEmailThreadAwaiting: emailService.markEmailThreadAwaiting,
    deleteEmailThread: emailService.deleteEmailThread,
    markEmailThreadAsSpam: emailService.markEmailThreadAsSpam,
    listBlockedEmails: emailService.listBlockedEmails,
    removeEmailBlocklistEntry: emailService.removeEmailBlocklistEntry,
    listServiceEmails: emailService.listServiceEmails,
    getServiceEmail: emailService.getServiceEmail,
    markServiceEmailRead: emailService.markServiceEmailRead,
    deleteServiceEmail: emailService.deleteServiceEmail,
    replyServiceEmail: emailService.replyServiceEmail,
    addServiceMailRule: emailService.addServiceMailRule,
    removeServiceMailRule: emailService.removeServiceMailRule,
    migrateExistingServiceEmails: emailService.migrateExistingServiceEmails,
    runServiceMailAutoMigration: emailService.runServiceMailAutoMigration,
    BUSINESS_MAILBOX_ADDRESS: emailService.BUSINESS_MAILBOX_ADDRESS,
    canAccessBusinessMailbox: emailService.canAccessBusinessMailbox,
    listBusinessEmails: emailService.listBusinessEmails,
    getBusinessEmail: emailService.getBusinessEmail,
    markBusinessEmailRead: emailService.markBusinessEmailRead,
    deleteBusinessEmail: emailService.deleteBusinessEmail,
    sendCustomerEmail: emailService.sendCustomerEmail,
    translateEmailMessage: emailService.translateEmailMessage,
    translateEmailThreadSubject: emailService.translateEmailThreadSubject,
    getEmailAttachment: emailService.getEmailAttachment,
    setEmailSuppression: emailService.setEmailSuppression,
    applySignedUnsubscribe: emailService.applySignedUnsubscribe,
    getBroadcastDashboard: broadcastService.getDashboard,
    getBroadcastCampaignDetail: broadcastService.getCampaignDetail,
    getBroadcastCustomerMarks: broadcastService.getCustomerBroadcastMarks,
    listBroadcastTemplates: broadcastService.listTemplates,
    saveBroadcastTemplate: broadcastService.saveTemplate,
    deleteBroadcastTemplate: broadcastService.deleteTemplate,
    uploadBroadcastAttachment: broadcastService.uploadAttachment,
    getBroadcastAttachment: broadcastService.getAttachment,
    createBroadcastCampaign: broadcastService.createCampaign,
    updateBroadcastCampaign: broadcastService.updateCampaign,
    deleteBroadcastCampaign: broadcastService.deleteDraftCampaign,
    archiveBroadcastCampaign: broadcastService.archiveCampaign,
    enqueueBroadcastCustomers: broadcastService.enqueueCustomers,
    updateBroadcastItem: broadcastService.updateCampaignItemById,
    removeBroadcastItem: broadcastService.removeCampaignItemById,
    startBroadcastCampaign: broadcastService.startCampaign,
    stopBroadcastCampaign: broadcastService.stopCampaign,
    tickBroadcastQueue: broadcastService.tickBroadcastQueue,
    getBroadcastWaQuota: broadcastService.getWaAccountQuota,
    closeBroadcast: broadcastService.close,
  };
}

module.exports = {
  createCrmHubService,
  mergeShipmentsPreservingHistory,
  REPURCHASE_TAG,
};
