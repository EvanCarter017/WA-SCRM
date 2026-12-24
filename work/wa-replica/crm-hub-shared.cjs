'use strict';

const crypto = require('node:crypto');

const PRESET_STORES = Object.freeze([
  { storeId: 's0001', storeDomain: 'vialcovepeptides.com', mediaBuyer: 'digua', mediaBuyerLabel: '地瓜', assignedSite: 'digua', adminDomain: 's0001.vialcoveresearch.com', apiBaseUrl: 'https://www.vialcovepeptides.com' },
  { storeId: 's0006', storeDomain: 'sarnovea.com', mediaBuyer: 'lijun', mediaBuyerLabel: '李军', assignedSite: 'lijun', adminDomain: 's0006.vialcoveresearch.com', apiBaseUrl: 'https://www.sarnovea.com' },
  { storeId: 's0007', storeDomain: 'rovkazar.com', mediaBuyer: 'yang', mediaBuyerLabel: '阳', assignedSite: 'yang', adminDomain: 's0007.vialcoveresearch.com', apiBaseUrl: 'https://www.rovkazar.com' },
  { storeId: 's0008', storeDomain: 'lumornea.com', mediaBuyer: 'guanghui', mediaBuyerLabel: '光辉', assignedSite: 'guanghui', adminDomain: 's0008.vialcoveresearch.com', apiBaseUrl: 'https://www.lumornea.com' },
  { storeId: 's0009', storeDomain: 'korgavex.com', mediaBuyer: 'guanghui', mediaBuyerLabel: '光辉', assignedSite: 'guanghui', adminDomain: 's0009.vialcoveresearch.com', apiBaseUrl: 'https://www.korgavex.com' },
  { storeId: 's0010', storeDomain: 'dalhoben.com', mediaBuyer: 'mangguo', mediaBuyerLabel: '芒果', assignedSite: 'mango', adminDomain: 's0010.vialcoveresearch.com', apiBaseUrl: 'https://www.dalhoben.com' },
  { storeId: 'v2', storeDomain: 'v2.vialcovepeptides.com', mediaBuyer: 'digua', mediaBuyerLabel: '旗舰站 v2', assignedSite: 'digua', adminDomain: 'vialcoveresearch.com', apiBaseUrl: 'https://v2.vialcovepeptides.com' },
]);

const RETIRED_MEDIA_BUYER_MAP = Object.freeze({
  laomao: 'guanghui',
  '老毛': 'guanghui',
});

// Public standard SEO storefronts (non-media-buyer; `digua` is a demo workspace, not a sales media-buyer).
// Orders, fingerprints, and logistics on these stores automatically follow whichever real agent already has
// access to the customer, while notifications and active todos route to real WA follow-up agent(s) (never
// flooding agents with uncontacted standard-site visitors).
const PUBLIC_STANDARD_STORE_IDS = Object.freeze(new Set(['s0001', 'v2']));
const DEMO_SITE_IDS = Object.freeze(new Set(['digua']));

function isPublicStandardStoreId(storeId) {
  return PUBLIC_STANDARD_STORE_IDS.has(String(storeId || '').trim().toLowerCase());
}

// Internal staff numbers not bound in site accounts + official platform/OTP accounts (e.g. Meta/Facebook Business).
// Dynamic team WA accounts from all site-*.db docs (`accounts` / `accounts/*`) are merged automatically at runtime.
const DEFAULT_EXCLUDED_PHONES = Object.freeze([
  '+8618761388693', // 内部客服号（地瓜）
  '+14355677812',   // 内部测试号
  '+447710173736',  // Meta / Facebook Business 官方验证码号
]);

const excludedPhoneCache = new Map();
const EXCLUDED_CACHE_TTL_MS = 10_000;

function clearExcludedPhoneCache(dataDir) {
  if (dataDir) excludedPhoneCache.delete(String(dataDir));
  else excludedPhoneCache.clear();
}

function loadExcludedPhoneSet(dataDir = '', opts = {}) {
  const dirKey = dataDir ? String(dataDir) : '';
  const now = Date.now();
  if (dirKey && !opts.fresh && !opts.db) {
    const hit = excludedPhoneCache.get(dirKey);
    if (hit && now - hit.at < EXCLUDED_CACHE_TTL_MS) return hit.set;
  }
  const set = new Set(DEFAULT_EXCLUDED_PHONES);
  const addRaw = (raw) => {
    const np = normalizePhone(raw);
    if (np) set.add(np);
  };
  if (opts.db) {
    try {
      const row = opts.db.prepare(`SELECT value FROM crm_sync_state WHERE key = 'excluded_phones_custom'`).get();
      if (row?.value) {
        const parsed = safeJsonParse(row.value, []);
        if (Array.isArray(parsed)) for (const p of parsed) addRaw(p);
      }
      const accRow = opts.db.prepare(`SELECT value FROM crm_sync_state WHERE key = 'excluded_phones_accounts'`).get();
      if (accRow?.value) {
        const parsedAcc = safeJsonParse(accRow.value, []);
        if (Array.isArray(parsedAcc)) for (const p of parsedAcc) addRaw(p);
      }
    } catch {}
  }
  if (dirKey) {
    try {
      const fs = require('node:fs');
      const path = require('node:path');
      const { DatabaseSync } = require('node:sqlite');
      if (!opts.db) {
        const crmFile = path.join(dirKey, 'crm.db');
        if (fs.existsSync(crmFile)) {
          let cdb = null;
          try {
            cdb = new DatabaseSync(crmFile, { readOnly: true });
            cdb.exec('PRAGMA busy_timeout = 2000');
            const row = cdb.prepare(`SELECT value FROM crm_sync_state WHERE key = 'excluded_phones_custom'`).get();
            if (row?.value) {
              const parsed = safeJsonParse(row.value, []);
              if (Array.isArray(parsed)) for (const p of parsed) addRaw(p);
            }
            const accRow = cdb.prepare(`SELECT value FROM crm_sync_state WHERE key = 'excluded_phones_accounts'`).get();
            if (accRow?.value) {
              const parsedAcc = safeJsonParse(accRow.value, []);
              if (Array.isArray(parsedAcc)) for (const p of parsedAcc) addRaw(p);
            }
          } catch {} finally { try { cdb?.close(); } catch {} }
        }
      }
      const files = fs.readdirSync(dirKey).filter((f) => /^site-[a-z0-9_-]+\.db$/i.test(f) && f !== 'site-master.db');
      for (const f of files) {
        let sdb = null;
        try {
          sdb = new DatabaseSync(path.join(dirKey, f), { readOnly: true });
          sdb.exec('PRAGMA busy_timeout = 2000');
          const rows = sdb.prepare(`SELECT json FROM doc WHERE key = 'accounts' OR key GLOB 'accounts/*'`).all();
          for (const r of rows) {
            const parsed = safeJsonParse(r.json, null);
            const arr = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === 'object' ? [parsed] : []);
            for (const a of arr) {
              if (!a || typeof a !== 'object') continue;
              addRaw(a.number || a.phone || '');
            }
          }
        } catch {} finally { try { sdb?.close(); } catch {} }
      }
    } catch {}
    excludedPhoneCache.set(dirKey, { at: now, set });
  }
  return set;
}

function isExcludedPhone(rawPhone, excludedSet) {
  if (!rawPhone || !excludedSet || excludedSet.size === 0) return false;
  const np = normalizePhone(rawPhone);
  return Boolean(np && excludedSet.has(np));
}

function normalizeMediaBuyer(raw) {
  if (raw === null || raw === undefined) return '';
  const s = String(raw).trim();
  if (!s) return '';
  return RETIRED_MEDIA_BUYER_MAP[s.toLowerCase()] || s;
}

function normalizeDomain(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let s = raw.trim().toLowerCase();
  s = s.replace(/^https?:\/\//, '');
  s = s.split('/')[0].split('?')[0].split('#')[0];
  s = s.replace(/:\d+$/, '');
  s = s.replace(/^www\./, '');
  return s;
}

function normalizeEmail(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (!s || s.length > 190) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return null;
  return s;
}

const PLUS_ADDRESS_EMAIL_DOMAINS = Object.freeze(new Set([
  'gmail.com',
  'googlemail.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'proton.me',
  'protonmail.com',
  'fastmail.com',
  'fastmail.fm',
]));

function isTrailingPlusEmail(raw) {
  const norm = normalizeEmail(raw);
  if (!norm) return false;
  return /\+@/.test(norm);
}

/**
 * Provider-safe canonical email for identity deduplication (never replaces outbound primary_email):
 * - Strips `+tag` plus-addressing ONLY for providers that guarantee plus-aliases route to the same mailbox
 *   (Gmail/Googlemail, iCloud, Outlook/Hotmail/Live, Proton, Fastmail).
 * - Maps `googlemail.com` -> `gmail.com`.
 * - Preserves non-listed custom/corporate domains verbatim (zero cross-user collision risk).
 */
function canonicalizeEmail(raw) {
  const norm = normalizeEmail(raw);
  if (!norm) return null;
  const at = norm.indexOf('@');
  if (at <= 0) return norm;
  let local = norm.slice(0, at);
  let domain = norm.slice(at + 1);
  if (!PLUS_ADDRESS_EMAIL_DOMAINS.has(domain)) return norm;
  if (domain === 'googlemail.com') domain = 'gmail.com';
  const plusIdx = local.indexOf('+');
  if (plusIdx > 0) local = local.slice(0, plusIdx);
  return `${local}@${domain}`;
}

function emailsCanonicallyMatch(a, b) {
  const na = normalizeEmail(a);
  const nb = normalizeEmail(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  return canonicalizeEmail(na) === canonicalizeEmail(nb);
}

/**
 * Find all crm_customer_identities(kind='email') rows matching `rawEmail` either verbatim or
 * via provider-safe canonical +tag alias, using O(log N) B-tree lookups on PRIMARY KEY(kind, normalized_value).
 */
function findEmailIdentityMatches(db, rawEmail) {
  const norm = normalizeEmail(rawEmail);
  if (!norm || !db) return [];
  const exactRows = db.prepare(
    `SELECT customer_id, normalized_value FROM crm_customer_identities WHERE kind = 'email' AND normalized_value = ?`
  ).all(norm);

  const at = norm.indexOf('@');
  const domain = at > 0 ? norm.slice(at + 1) : '';
  if (!PLUS_ADDRESS_EMAIL_DOMAINS.has(domain)) {
    return exactRows.map((r) => ({ customer_id: r.customer_id, normalized_value: r.normalized_value, exact: true }));
  }

  const canon = canonicalizeEmail(norm);
  const cAt = canon ? canon.indexOf('@') : -1;
  if (cAt <= 0) {
    return exactRows.map((r) => ({ customer_id: r.customer_id, normalized_value: r.normalized_value, exact: true }));
  }
  const baseLocal = canon.slice(0, cAt);
  const canonDomain = canon.slice(cAt + 1);
  const domains = canonDomain === 'gmail.com' ? ['gmail.com', 'googlemail.com'] : [canonDomain];

  const byKey = new Map();
  const pushRow = (r, exact) => {
    if (!r?.customer_id) return;
    const key = `${r.customer_id}|${r.normalized_value}`;
    const prev = byKey.get(key);
    if (!prev || (exact && !prev.exact)) {
      byKey.set(key, { customer_id: r.customer_id, normalized_value: r.normalized_value, exact: Boolean(exact) });
    }
  };
  for (const r of exactRows) pushRow(r, true);

  for (const dom of domains) {
    const baseAddr = `${baseLocal}@${dom}`;
    if (baseAddr === norm) continue;
    const baseHit = db.prepare(
      `SELECT customer_id, normalized_value FROM crm_customer_identities WHERE kind = 'email' AND normalized_value = ?`
    ).get(baseAddr);
    if (baseHit) pushRow(baseHit, false);
  }

  // ASCII '+' (43) .. ',' (44) scans only `<baseLocal>+*` rows on the (kind, normalized_value) PK index
  const lo = `${baseLocal}+`;
  const hi = `${baseLocal},`;
  const plusRows = db.prepare(
    `SELECT customer_id, normalized_value FROM crm_customer_identities WHERE kind = 'email' AND normalized_value >= ? AND normalized_value < ? LIMIT 32`
  ).all(lo, hi);
  for (const r of plusRows) {
    if (canonicalizeEmail(r.normalized_value) === canon) {
      pushRow(r, r.normalized_value === norm);
    }
  }
  return Array.from(byKey.values());
}

const EMAIL_MATCH_TIER_PRI = Object.freeze({ S: 5, A: 4, B: 3, C: 2, D: 1 });

function findBestEmailCustomerId(db, rawEmail) {
  const matches = findEmailIdentityMatches(db, rawEmail);
  if (!matches.length) return null;
  const byCid = new Map();
  for (const m of matches) {
    const prev = byCid.get(m.customer_id);
    if (!prev || (m.exact && !prev.exact)) byCid.set(m.customer_id, m);
  }
  const cids = Array.from(byCid.keys());
  if (cids.length === 1) return cids[0];
  const ph = cids.map(() => '?').join(', ');
  const custRows = db.prepare(`SELECT id, tier, created_at FROM crm_customers WHERE id IN (${ph})`).all(...cids);
  const custById = new Map(custRows.map((c) => [c.id, c]));
  cids.sort((a, b) => {
    const ca = custById.get(a);
    const cb = custById.get(b);
    const ta = EMAIL_MATCH_TIER_PRI[String(ca?.tier || '').toUpperCase()] || 0;
    const tb = EMAIL_MATCH_TIER_PRI[String(cb?.tier || '').toUpperCase()] || 0;
    if (tb !== ta) return tb - ta;
    const ea = byCid.get(a)?.exact ? 1 : 0;
    const eb = byCid.get(b)?.exact ? 1 : 0;
    if (eb !== ea) return eb - ea;
    return parseIsoMs(ca?.created_at) - parseIsoMs(cb?.created_at);
  });
  return cids[0];
}

/**
 * PRD 5.3 phone normalization iron rule:
 * - Strip spaces, '-', '()', '.', etc.; leading '00' -> '+'
 * - Bare 10-digit US/CA/PR NANP number (first digit 2-9) -> '+1' + 10 digits (never misclassified as +7)
 * - Bare 11-digit number starting with '1' -> '+' + 11 digits
 * - Valid international E.164 (8-15 digits, not all zeros) -> '+<digits>'
 */
function normalizePhone(raw) {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).trim();
  if (!s) return null;
  if (s.includes('@g.us')) return null;
  if (s.includes('@')) s = s.split('@')[0];
  s = s.replace(/[\s\-().\u00A0\u200B-\u200D\uFEFF]/g, '');
  if (s.startsWith('00')) s = '+' + s.slice(2);
  const hasPlus = s.startsWith('+');
  const digits = s.replace(/\D/g, '');
  if (!digits || /^0+$/.test(digits)) return null;
  if (!hasPlus) {
    if (digits.length === 10 && /^[2-9]/.test(digits)) return '+1' + digits;
    if (digits.length === 11 && digits.startsWith('1') && /^[2-9]/.test(digits[1])) return '+' + digits;
    if (digits.length >= 8 && digits.length <= 15) return '+' + digits;
    return null;
  }
  return digits.length >= 8 && digits.length <= 15 ? '+' + digits : null;
}

function normalizeOrderNumberKey(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw.trim().replace(/^#+/, '').trim().toUpperCase();
}

function toIsoUtc(input, fallbackIso = null) {
  if (input === null || input === undefined || input === '') return fallbackIso;
  if (typeof input === 'number') {
    const ms = input > 1e12 ? input : input * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? fallbackIso : d.toISOString();
  }
  const d = new Date(String(input).trim());
  return Number.isNaN(d.getTime()) ? fallbackIso : d.toISOString();
}

function parseIsoMs(iso) {
  if (!iso) return 0;
  const ms = Date.parse(String(iso));
  return Number.isFinite(ms) ? ms : 0;
}

function isNewerOrEqual(incomingIso, existingIso) {
  if (!existingIso) return true;
  if (!incomingIso) return false;
  return parseIsoMs(incomingIso) >= parseIsoMs(existingIso);
}

function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

function getHeader(headers, primary, alias) {
  if (!headers) return '';
  const v = headers[primary.toLowerCase()] ?? (alias ? headers[alias.toLowerCase()] : '');
  return Array.isArray(v) ? String(v[0] || '').trim() : String(v || '').trim();
}

function canonicalizeGetTarget(rawUrl) {
  const u = new URL(rawUrl, 'http://localhost');
  const pairs = [];
  for (const [k, v] of u.searchParams.entries()) pairs.push([k, v]);
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  if (pairs.length === 0) return u.pathname;
  return `${u.pathname}?${pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}`;
}

function computeHmacSignature(secret, payloadToSign) {
  const hex = crypto.createHmac('sha256', String(secret)).update(String(payloadToSign), 'utf8').digest('hex');
  return `sha256=${hex}`;
}

function signPostHeaders(secret, rawBody, eventId, timestampSec = Math.floor(Date.now() / 1000)) {
  const ts = String(timestampSec);
  return {
    'X-Hub-Timestamp': ts,
    'X-Hub-Event-Id': String(eventId),
    'X-Hub-Signature': computeHmacSignature(secret, `${ts}.${rawBody}`),
  };
}

function signGetHeaders(secret, urlPathAndQuery, timestampSec = Math.floor(Date.now() / 1000)) {
  const ts = String(timestampSec);
  return {
    'X-Hub-Timestamp': ts,
    'X-Hub-Signature': computeHmacSignature(secret, `${ts}.${canonicalizeGetTarget(urlPathAndQuery)}`),
  };
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function verifyHmacRequest({
  method,
  url,
  rawBody = '',
  headers,
  secret,
  nowSec = Math.floor(Date.now() / 1000),
  maxSkewSec = 300,
  requireEventId = false,
}) {
  if (!secret) return { ok: false, status: 401, code: 'SECRET_NOT_CONFIGURED', error: 'Shared secret not configured' };
  const tsRaw = getHeader(headers, 'x-hub-timestamp', 'x-scrm-timestamp');
  const sigRaw = getHeader(headers, 'x-hub-signature', 'x-scrm-signature');
  const eventId = getHeader(headers, 'x-hub-event-id', 'x-scrm-event-id');

  if (!tsRaw || !/^\d+$/.test(tsRaw)) return { ok: false, status: 401, code: 'INVALID_TIMESTAMP', error: 'Missing or invalid timestamp' };
  const tsNum = Number(tsRaw);
  if (Math.abs(nowSec - tsNum) > maxSkewSec) return { ok: false, status: 401, code: 'TIMESTAMP_EXPIRED', error: `Timestamp skew exceeds ${maxSkewSec}s` };
  if (requireEventId && !eventId) return { ok: false, status: 400, code: 'MISSING_EVENT_ID', error: 'Missing Event-Id header' };
  if (!sigRaw || !sigRaw.startsWith('sha256=')) return { ok: false, status: 401, code: 'INVALID_SIGNATURE_FORMAT', error: 'Malformed signature header' };

  const upper = String(method || 'GET').toUpperCase();
  const payload = upper === 'GET' || upper === 'HEAD' ? `${tsRaw}.${canonicalizeGetTarget(url)}` : `${tsRaw}.${rawBody}`;
  const expected = computeHmacSignature(secret, payload);
  if (!safeEqual(sigRaw.toLowerCase(), expected.toLowerCase())) {
    return { ok: false, status: 401, code: 'SIGNATURE_MISMATCH', error: 'HMAC signature mismatch' };
  }
  return { ok: true, status: 200, timestamp: tsNum, eventId };
}

const INTERNAL_REFERRER_HOSTS = new Set(
  PRESET_STORES.map((s) => String(s.storeDomain || '').trim().toLowerCase().replace(/^www\./, '')).filter(Boolean)
);
const ATTR_PLACEHOLDER_RE = /^\{\{.*\}\}$|^(site_source_name|placement|campaign\.name|campaign\.id|adset\.name|ad\.name|ad\.id|\(none\)|\(not set\)|null|undefined)$/i;

function cleanAttrToken(raw, maxLen = 160) {
  const s = String(raw ?? '').trim();
  if (!s || ATTR_PLACEHOLDER_RE.test(s) || /\{\{[^}]+\}\}/.test(s)) return '';
  return s.slice(0, maxLen);
}

function isInternalReferrer(val, storeDomain = '') {
  const s = String(val || '').trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0].replace(/^www\./, '');
  if (!s) return false;
  const sd = String(storeDomain || '').trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0].replace(/^www\./, '');
  if (sd && (s === sd || s.endsWith('.' + sd))) return true;
  if (INTERNAL_REFERRER_HOSTS.has(s)) return true;
  if (/^vialcove[a-z0-9-]*\.com$/.test(s)) return true;
  return false;
}

function resolveAttributionChannel({ source = '', placement = '', medium = '', storeDomain = '', landingParams = null } = {}) {
  const pl = cleanAttrToken(placement || landingParams?.get?.('placement') || '', 120).toLowerCase();
  const srcRaw = cleanAttrToken(source || landingParams?.get?.('utm_source') || '', 120);
  const src = srcRaw.toLowerCase();
  const med = cleanAttrToken(medium || landingParams?.get?.('utm_medium') || '', 60).toLowerCase();
  const isPaid = /\b(paid|cpc|ppc|cpm|ads?|paidsocial|paid_social|ctwa)\b/.test(med);
  // Placement priority: Meta often puts utm_source=fb even for Instagram Reels/Stories placements
  if (pl && /(instagram|ig_reels|ig_story|ig_stories|ig_feed|ig_post|ig_ad|ig_explore|\big\b)/.test(pl)) {
    return 'Instagram 广告';
  }
  if (src) {
    if (isInternalReferrer(src, storeDomain)) return '';
    if (/^(ig|instagram|ig_ad|instagram_ad)$/i.test(src) || /(^|\.)instagram\.com$|^ig\.me$|instagram/.test(src)) {
      return 'Instagram 广告';
    }
    if (/^(fb|facebook|fb_ad|facebook_ad|meta|an)$/i.test(src) || /(^|\.)facebook\.com$|^fb\.me$|facebook/.test(src)) {
      return 'Facebook 广告';
    }
    if (/^(tt|tiktok)$/i.test(src) || /tiktok\.com/.test(src)) {
      return 'TikTok 广告';
    }
    if (/^google$/i.test(src) || /(^|\.)google\.[a-z.]+$|googlequicksearchbox/.test(src) || landingParams?.get?.('gclid')) {
      return isPaid || Boolean(landingParams?.get?.('gclid')) ? 'Google 广告' : 'Google 搜索';
    }
    if (/^(yt|youtube)$/i.test(src) || /youtube\.com|youtu\.be/.test(src)) {
      return 'YouTube';
    }
    if (/^(email|mail|newsletter|klaviyo|mailchimp)$/i.test(src) || /android\.gm$|mail\.google\.com/.test(src)) {
      return '邮件营销';
    }
    if (/^(direct|organic|none|website|web|shop|store|shopify|woocommerce|独立站)$/i.test(src)) {
      return '';
    }
    if (srcRaw === 'Facebook 广告' || srcRaw === 'Instagram 广告' || srcRaw === '广告投流') return srcRaw;
  }
  if (pl && /(facebook|fb_reels|fb_feed|fb_story|marketplace|messenger)/.test(pl)) {
    return 'Facebook 广告';
  }
  if (isPaid) return '广告投流';
  return '';
}

function normalizeAttribution(raw, storeDomain = '') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const landingUrl = typeof raw.landingUrl === 'string' && /^https?:\/\/\S+$/i.test(raw.landingUrl.trim())
    ? raw.landingUrl.trim().slice(0, 500)
    : (typeof raw.landing_url === 'string' && /^https?:\/\/\S+$/i.test(raw.landing_url.trim()) ? raw.landing_url.trim().slice(0, 500) : '');
  let landingParams = null;
  if (landingUrl) {
    try { landingParams = new URL(landingUrl).searchParams; } catch {}
  }
  const firstTouchSource = cleanAttrToken(raw.firstTouchSource || raw.first_touch_source || '', 120);
  const lastTouchSource = cleanAttrToken(raw.lastTouchSource || raw.last_touch_source || '', 120);
  const utmSource = cleanAttrToken(raw.utmSource || raw.utm_source || landingParams?.get('utm_source') || '', 120);
  const directSource = cleanAttrToken(raw.source || '', 120);
  const source = [directSource, lastTouchSource, firstTouchSource, utmSource].find((v) => v && !isInternalReferrer(v, storeDomain)) || '';
  const medium = cleanAttrToken(raw.medium || raw.utmMedium || raw.utm_medium || landingParams?.get('utm_medium') || '', 60);
  const placement = cleanAttrToken(raw.placement || landingParams?.get('placement') || '', 120);
  const campaign = cleanAttrToken(raw.campaign || raw.utmCampaign || raw.utm_campaign || landingParams?.get('utm_campaign') || '', 160);
  const creative = cleanAttrToken(raw.creative || raw.adName || raw.ad_name || raw.utmContent || raw.utm_content || landingParams?.get('ad_name') || landingParams?.get('utm_content') || '', 160);
  const channel = resolveAttributionChannel({ source, placement, medium, storeDomain, landingParams });
  const summaryParts = [];
  if (channel) summaryParts.push(channel);
  else if (source) summaryParts.push(source);
  if (placement) summaryParts.push(placement);
  if (creative) summaryParts.push(creative);
  else if (campaign) summaryParts.push(campaign);
  const summary = summaryParts.join(' / ');
  if (!channel && !source && !medium && !placement && !campaign && !creative && !landingUrl) return null;
  return {
    channel,
    source,
    firstTouchSource,
    lastTouchSource,
    medium,
    placement,
    campaign,
    creative,
    landingUrl,
    summary,
  };
}

function pickPrimaryAttribution(fingerprints = []) {
  let fallback = null;
  for (const fp of fingerprints || []) {
    const raw = fp && typeof fp.attribution === 'object' && fp.attribution
      ? fp.attribution
      : safeJsonParse(fp?.attribution_json, null);
    const norm = normalizeAttribution(raw, fp?.store_domain || fp?.storeDomain || '');
    if (!norm) continue;
    if (norm.channel) return norm;
    if (!fallback && (norm.summary || norm.campaign || norm.creative)) fallback = norm;
  }
  return fallback;
}

module.exports = {
  PRESET_STORES,
  RETIRED_MEDIA_BUYER_MAP,
  PUBLIC_STANDARD_STORE_IDS,
  DEMO_SITE_IDS,
  isPublicStandardStoreId,
  DEFAULT_EXCLUDED_PHONES,
  loadExcludedPhoneSet,
  isExcludedPhone,
  clearExcludedPhoneCache,
  normalizeMediaBuyer,
  normalizeDomain,
  normalizeEmail,
  PLUS_ADDRESS_EMAIL_DOMAINS,
  isTrailingPlusEmail,
  canonicalizeEmail,
  emailsCanonicallyMatch,
  findEmailIdentityMatches,
  findBestEmailCustomerId,
  normalizePhone,
  normalizeOrderNumberKey,
  resolveAttributionChannel,
  normalizeAttribution,
  pickPrimaryAttribution,
  toIsoUtc,
  parseIsoMs,
  isNewerOrEqual,
  safeJsonParse,
  canonicalizeGetTarget,
  computeHmacSignature,
  signPostHeaders,
  signGetHeaders,
  verifyHmacRequest,
};
