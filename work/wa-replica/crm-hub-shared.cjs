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

module.exports = {
  PRESET_STORES,
  RETIRED_MEDIA_BUYER_MAP,
  DEFAULT_EXCLUDED_PHONES,
  loadExcludedPhoneSet,
  isExcludedPhone,
  clearExcludedPhoneCache,
  normalizeMediaBuyer,
  normalizeDomain,
  normalizeEmail,
  normalizePhone,
  normalizeOrderNumberKey,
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
