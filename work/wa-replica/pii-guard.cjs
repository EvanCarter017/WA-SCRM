'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const CHAT_TOKEN_RE = /^wac_[a-f0-9]{24}$/;
const DIRECT_CHAT_RE = /^([0-9]{5,20})@(c\.us|s\.whatsapp\.net)$|^[^@\s]+@lid$/i;
const GROUP_OR_BCAST_RE = /@(g\.us|broadcast|newsletter)$/i;

const DEFAULT_POLICY = Object.freeze({
  piiMaskingEnabled: true,
  crossAgentIsolationEnabled: true,
  bodyRegexMaskingEnabled: true,
});

// In-memory deterministic cache for chat_id <-> wac_... tokens per crm.db path (zero Windows FD lock).
const aliasCacheByPath = new Map();
const secretCacheByPath = new Map();

function getCrmDbPath(dirOrDb) {
  if (!dirOrDb) return null;
  if (typeof dirOrDb === 'object' && typeof dirOrDb.prepare === 'function') return null;
  const p = path.join(String(dirOrDb), 'crm.db');
  return fs.existsSync(p) ? p : null;
}

function withCrmDb(dirOrDb, readonly, fn) {
  if (dirOrDb && typeof dirOrDb === 'object' && typeof dirOrDb.prepare === 'function') {
    return fn(dirOrDb);
  }
  const dbPath = getCrmDbPath(dirOrDb);
  if (!dbPath) return null;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, readonly ? { readOnly: true } : {});
    db.exec('PRAGMA busy_timeout = 5000');
    return fn(db, dbPath);
  } catch {
    return null;
  } finally {
    try { db?.close?.(); } catch {}
  }
}

function ensureAliasTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS crm_sync_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS crm_wa_chat_aliases (
      token TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_wa_aliases_chat ON crm_wa_chat_aliases(chat_id);
    CREATE TABLE IF NOT EXISTS crm_pii_grants (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('exempt', 'temp_unlock')),
      expires_at TEXT,
      granted_by TEXT NOT NULL DEFAULT '',
      granted_by_name TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      revoked_at TEXT,
      revoked_by TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_pii_grants_user ON crm_pii_grants(username, revoked_at, expires_at);
  `);
}

function normUserKey(u) {
  return String(u || '').trim().toLowerCase();
}

function getPiiPolicy(dirOrDb) {
  const res = withCrmDb(dirOrDb, true, (db) => {
    const row = db.prepare(`SELECT value FROM crm_sync_state WHERE key = 'pii_policy'`).get();
    if (!row || !row.value) return { ...DEFAULT_POLICY };
    try {
      const parsed = JSON.parse(row.value);
      return {
        piiMaskingEnabled: parsed.piiMaskingEnabled !== false,
        crossAgentIsolationEnabled: parsed.crossAgentIsolationEnabled !== false,
        bodyRegexMaskingEnabled: parsed.bodyRegexMaskingEnabled !== false,
        updatedBy: parsed.updatedBy || '',
        updatedAt: parsed.updatedAt || null,
      };
    } catch {
      return { ...DEFAULT_POLICY };
    }
  });
  return res || { ...DEFAULT_POLICY };
}

function updatePiiPolicy(db, patch = {}, actor = null) {
  ensureAliasTables(db);
  const cur = getPiiPolicy(db);
  const next = {
    piiMaskingEnabled: patch.piiMaskingEnabled !== undefined ? Boolean(patch.piiMaskingEnabled) : cur.piiMaskingEnabled,
    crossAgentIsolationEnabled: patch.crossAgentIsolationEnabled !== undefined ? Boolean(patch.crossAgentIsolationEnabled) : cur.crossAgentIsolationEnabled,
    bodyRegexMaskingEnabled: patch.bodyRegexMaskingEnabled !== undefined ? Boolean(patch.bodyRegexMaskingEnabled) : cur.bodyRegexMaskingEnabled,
    updatedBy: actor?.name || actor?.username || 'system',
    updatedAt: new Date().toISOString(),
  };
  db.prepare(`
    INSERT INTO crm_sync_state(key, value, updated_at) VALUES ('pii_policy', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(JSON.stringify(next), next.updatedAt);
  return next;
}

function getActiveGrantForUser(dirOrDb, user, nowIso = new Date().toISOString()) {
  if (!user || user.role !== 'agent') return null;
  const keys = Array.from(new Set([normUserKey(user.username), normUserKey(user.site)].filter(Boolean)));
  if (!keys.length) return null;
  return withCrmDb(dirOrDb, true, (db) => {
    try {
      const ph = keys.map(() => '?').join(', ');
      const rows = db.prepare(`
        SELECT * FROM crm_pii_grants
        WHERE lower(username) IN (${ph})
          AND revoked_at IS NULL
          AND (mode = 'exempt' OR (mode = 'temp_unlock' AND expires_at IS NOT NULL AND expires_at > ?))
        ORDER BY CASE mode WHEN 'exempt' THEN 0 ELSE 1 END, expires_at DESC, created_at DESC
        LIMIT 1
      `).all(...keys, nowIso);
      const r = rows[0];
      if (!r) return null;
      return {
        id: r.id,
        username: r.username,
        mode: r.mode,
        expiresAt: r.expires_at || null,
        grantedBy: r.granted_by,
        grantedByName: r.granted_by_name || r.granted_by,
        reason: r.reason || '',
        createdAt: r.created_at,
      };
    } catch {
      return null;
    }
  });
}

/**
 * Resolve effective viewer mode for any request:
 * - admin / supervisor: ALWAYS full plaintext + full cross-store panorama
 * - agent without crm.db (standalone legacy sub-site tests): unmasked
 * - agent with crm.db: follows live `pii_policy` + active `crm_pii_grants`
 */
function getEffectiveViewerMode(dirOrDb, user, nowIso = new Date().toISOString()) {
  if (!user || user.role === 'admin' || user.role === 'supervisor') {
    return {
      isMasked: false,
      isCrossIsolated: false,
      bodyMasking: false,
      activeGrant: null,
      policy: dirOrDb ? getPiiPolicy(dirOrDb) : { ...DEFAULT_POLICY },
    };
  }
  if (user.role !== 'agent') {
    return {
      isMasked: true,
      isCrossIsolated: true,
      bodyMasking: true,
      activeGrant: null,
      policy: { ...DEFAULT_POLICY },
    };
  }
  const hasCrm =
    (typeof dirOrDb === 'object' && dirOrDb && typeof dirOrDb.prepare === 'function') ||
    Boolean(getCrmDbPath(dirOrDb));
  if (!hasCrm) {
    return {
      isMasked: false,
      isCrossIsolated: false,
      bodyMasking: false,
      activeGrant: null,
      policy: { piiMaskingEnabled: false, crossAgentIsolationEnabled: false, bodyRegexMaskingEnabled: false },
    };
  }
  const policy = getPiiPolicy(dirOrDb);
  const activeGrant = getActiveGrantForUser(dirOrDb, user, nowIso);
  const piiUnlocked = Boolean(activeGrant) || !policy.piiMaskingEnabled;
  return {
    isMasked: !piiUnlocked,
    isCrossIsolated: Boolean(policy.crossAgentIsolationEnabled),
    bodyMasking: !piiUnlocked && Boolean(policy.bodyRegexMaskingEnabled),
    activeGrant,
    policy,
  };
}

function grantPiiAccess(db, { username, mode = 'temp_unlock', durationMinutes = 30, reason = '', actor = null }) {
  ensureAliasTables(db);
  const uname = normUserKey(username);
  if (!uname) throw Object.assign(new Error('username is required'), { status: 400 });
  if (!['exempt', 'temp_unlock'].includes(mode)) {
    throw Object.assign(new Error('Invalid grant mode'), { status: 400 });
  }
  const now = new Date();
  const nowIso = now.toISOString();
  let expiresAt = null;
  if (mode === 'temp_unlock') {
    const mins = Math.max(5, Math.min(24 * 60, Math.round(Number(durationMinutes) || 30)));
    expiresAt = new Date(now.getTime() + mins * 60 * 1000).toISOString();
  }
  // Supersede any existing active grant of the same mode for this user so state stays clean
  db.prepare(`
    UPDATE crm_pii_grants
    SET revoked_at = ?, revoked_by = ?
    WHERE lower(username) = ? AND mode = ? AND revoked_at IS NULL
  `).run(nowIso, actor?.username || 'system', uname, mode);

  const id = `piig_${crypto.randomUUID().replace(/-/g, '')}`;
  db.prepare(`
    INSERT INTO crm_pii_grants(id, username, mode, expires_at, granted_by, granted_by_name, reason, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    uname,
    mode,
    expiresAt,
    actor?.username || 'system',
    actor?.name || actor?.username || 'system',
    String(reason || '').trim().slice(0, 200),
    nowIso
  );
  return {
    id,
    username: uname,
    mode,
    expiresAt,
    grantedBy: actor?.username || 'system',
    grantedByName: actor?.name || actor?.username || 'system',
    reason: String(reason || '').trim().slice(0, 200),
    createdAt: nowIso,
  };
}

function revokePiiAccess(db, { username = '', grantId = '', mode = '', actor = null }) {
  ensureAliasTables(db);
  const nowIso = new Date().toISOString();
  const revoker = actor?.username || 'system';
  if (grantId) {
    const r = db.prepare(`UPDATE crm_pii_grants SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL`).run(nowIso, revoker, grantId);
    return { ok: true, revoked: Number(r.changes || 0) };
  }
  const uname = normUserKey(username);
  if (!uname) throw Object.assign(new Error('username or grantId is required'), { status: 400 });
  if (mode && ['exempt', 'temp_unlock'].includes(mode)) {
    const r = db.prepare(`UPDATE crm_pii_grants SET revoked_at = ?, revoked_by = ? WHERE lower(username) = ? AND mode = ? AND revoked_at IS NULL`).run(nowIso, revoker, uname, mode);
    return { ok: true, revoked: Number(r.changes || 0) };
  }
  const r = db.prepare(`UPDATE crm_pii_grants SET revoked_at = ?, revoked_by = ? WHERE lower(username) = ? AND revoked_at IS NULL`).run(nowIso, revoker, uname);
  return { ok: true, revoked: Number(r.changes || 0) };
}

function listPiiOverview(db, agents = [], nowIso = new Date().toISOString()) {
  ensureAliasTables(db);
  const policy = getPiiPolicy(db);
  const recentGrants = db.prepare(`
    SELECT * FROM crm_pii_grants
    ORDER BY created_at DESC
    LIMIT 60
  `).all().map((r) => ({
    id: r.id,
    username: r.username,
    mode: r.mode,
    expiresAt: r.expires_at || null,
    grantedBy: r.granted_by,
    grantedByName: r.granted_by_name || r.granted_by,
    reason: r.reason || '',
    revokedAt: r.revoked_at || null,
    revokedBy: r.revoked_by || null,
    createdAt: r.created_at,
    active: !r.revoked_at && (r.mode === 'exempt' || (Boolean(r.expires_at) && r.expires_at > nowIso)),
  }));
  const agentStatuses = (agents || []).map((a) => {
    const keys = [normUserKey(a.username), normUserKey(a.site)].filter(Boolean);
    const active = recentGrants.find((g) => g.active && keys.includes(normUserKey(g.username))) || null;
    const isExempt = active?.mode === 'exempt';
    const isTempUnlocked = active?.mode === 'temp_unlock';
    return {
      username: a.username,
      name: a.name || a.username,
      site: a.site || a.username,
      activeGrant: active,
      state: !policy.piiMaskingEnabled
        ? 'global_off'
        : isExempt
          ? 'exempt'
          : isTempUnlocked
            ? 'temp_unlock'
            : 'masked',
    };
  });
  return { policy, agents: agentStatuses, history: recentGrants.slice(0, 30) };
}

// =============================================================================
// Deterministic, Opaque Chat Alias Engine (wac_<24hex> <-> real chatId)
// =============================================================================

const dbCacheMap = new WeakMap();
const dbSecretMap = new WeakMap();

function getCacheBucket(cacheKey) {
  let b = aliasCacheByPath.get(cacheKey);
  if (!b) {
    b = { toToken: new Map(), toChat: new Map() };
    aliasCacheByPath.set(cacheKey, b);
  }
  return b;
}

function getCacheBucketFor(dirOrDb, dbPath) {
  if (dbPath) return getCacheBucket(dbPath);
  if (dirOrDb && typeof dirOrDb === 'object') {
    let b = dbCacheMap.get(dirOrDb);
    if (!b) {
      b = { toToken: new Map(), toChat: new Map() };
      dbCacheMap.set(dirOrDb, b);
    }
    return b;
  }
  return null;
}

function getOrCreateAliasSecret(db, dbPath) {
  if (dbPath && secretCacheByPath.has(dbPath)) return secretCacheByPath.get(dbPath);
  if (!dbPath && db && typeof db === 'object' && dbSecretMap.has(db)) return dbSecretMap.get(db);
  ensureAliasTables(db);
  const row = db.prepare(`SELECT value FROM crm_sync_state WHERE key = 'wa_alias_secret'`).get();
  let secret = row?.value ? String(row.value) : '';
  if (!secret) {
    secret = crypto.randomBytes(32).toString('hex');
    db.prepare(`INSERT OR IGNORE INTO crm_sync_state(key, value, updated_at) VALUES ('wa_alias_secret', ?, ?)`).run(secret, new Date().toISOString());
    const check = db.prepare(`SELECT value FROM crm_sync_state WHERE key = 'wa_alias_secret'`).get();
    if (check?.value) secret = String(check.value);
  }
  if (dbPath) secretCacheByPath.set(dbPath, secret);
  else if (db && typeof db === 'object') dbSecretMap.set(db, secret);
  return secret;
}

function isChatToken(val) {
  return typeof val === 'string' && CHAT_TOKEN_RE.test(val.trim());
}

function shouldTokenizeChatId(chatId) {
  const s = String(chatId || '').trim();
  if (!s) return false;
  if (CHAT_TOKEN_RE.test(s)) return false;
  if (GROUP_OR_BCAST_RE.test(s)) return false;
  return DIRECT_CHAT_RE.test(s);
}

function tokenizeChatId(dirOrDb, rawChatId) {
  const chatId = String(rawChatId || '').trim();
  if (!chatId) return '';
  if (CHAT_TOKEN_RE.test(chatId)) return chatId;
  if (!shouldTokenizeChatId(chatId)) return chatId;

  const dbPath = getCrmDbPath(dirOrDb);
  const bucket = getCacheBucketFor(dirOrDb, dbPath);
  if (bucket && bucket.toToken.has(chatId)) return bucket.toToken.get(chatId);

  const token = withCrmDb(dirOrDb, false, (db) => {
    ensureAliasTables(db);
    const existing = db.prepare(`SELECT token FROM crm_wa_chat_aliases WHERE chat_id = ?`).get(chatId);
    if (existing?.token) return String(existing.token);
    const secret = getOrCreateAliasSecret(db, dbPath);
    const tok = 'wac_' + crypto.createHmac('sha256', secret).update(chatId).digest('hex').slice(0, 24);
    db.prepare(`INSERT OR IGNORE INTO crm_wa_chat_aliases(token, chat_id, created_at) VALUES (?, ?, ?)`).run(
      tok,
      chatId,
      new Date().toISOString()
    );
    const finalRow = db.prepare(`SELECT token FROM crm_wa_chat_aliases WHERE chat_id = ?`).get(chatId);
    return finalRow?.token ? String(finalRow.token) : tok;
  });

  if (token && bucket) {
    bucket.toToken.set(chatId, token);
    bucket.toChat.set(token, chatId);
  }
  return token || chatId;
}

function resolveChatToken(dirOrDb, maybeToken) {
  const s = String(maybeToken || '').trim();
  if (!s || !CHAT_TOKEN_RE.test(s)) return s;

  const dbPath = getCrmDbPath(dirOrDb);
  const bucket = getCacheBucketFor(dirOrDb, dbPath);
  if (bucket && bucket.toChat.has(s)) return bucket.toChat.get(s);

  const resolved = withCrmDb(dirOrDb, true, (db) => {
    try {
      const row = db.prepare(`SELECT chat_id FROM crm_wa_chat_aliases WHERE token = ?`).get(s);
      return row?.chat_id ? String(row.chat_id) : null;
    } catch {
      return null;
    }
  });
  if (resolved && bucket) {
    bucket.toChat.set(s, resolved);
    bucket.toToken.set(resolved, s);
  }
  return resolved || s;
}

const EMBEDDED_DIRECT_CHAT_RE = /[0-9]{5,20}@(?:c\.us|lid)/g;
const EMBEDDED_CHAT_TOKEN_RE = /wac_[a-f0-9]{24}/g;

function tokenizeMessageId(dirOrDb, rawId) {
  const s = String(rawId || '');
  if (!s) return s;
  return s.replace(EMBEDDED_DIRECT_CHAT_RE, (m) => tokenizeChatId(dirOrDb, m));
}

function resolveMessageId(dirOrDb, rawId) {
  const s = String(rawId || '');
  if (!s || !s.includes('wac_')) return s;
  return s.replace(EMBEDDED_CHAT_TOKEN_RE, (tok) => resolveChatToken(dirOrDb, tok));
}

function clearAliasCacheForPath(dir) {
  const p = getCrmDbPath(dir) || (dir ? path.join(String(dir), 'crm.db') : null);
  if (p) {
    aliasCacheByPath.delete(p);
    secretCacheByPath.delete(p);
  }
  aliasCacheByPath.delete('__live_db__');
  secretCacheByPath.delete('__live_db__');
}

// =============================================================================
// Server-Side PII Masking Primitives
// =============================================================================

function extractDigits(raw) {
  return String(raw || '').replace(/\D/g, '');
}

function isMaskedPlaceholder(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  return s.includes('***') || s.includes('[已脱敏') || s.startsWith('客户 · 尾号 ') || CHAT_TOKEN_RE.test(s);
}

function looksLikePhone(raw) {
  const s = String(raw || '').trim();
  if (!s || isMaskedPlaceholder(s)) return false;
  if (/[a-zA-Z\u4e00-\u9fff@]/.test(s)) return false;
  const d = extractDigits(s);
  return d.length >= 7 && d.length <= 16;
}

function looksLikeEmail(raw) {
  const s = String(raw || '').trim();
  if (!s || isMaskedPlaceholder(s)) return false;
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/.test(s);
}

function maskPhone(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (isMaskedPlaceholder(s)) return s;
  const d = extractDigits(s);
  if (d.length < 4) return '***';
  const last4 = d.slice(-4);
  if ((d.length === 11 && d.startsWith('1')) || d.length === 10) {
    return `+1 ***-***-${last4}`;
  }
  return s.startsWith('+') ? `+***-***-${last4}` : `***-***-${last4}`;
}

function maskEmail(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (isMaskedPlaceholder(s)) return s;
  const at = s.indexOf('@');
  if (at <= 0) return '***';
  const local = s.slice(0, at);
  const domain = s.slice(at + 1);
  const localMasked = local.length <= 2 ? `${local[0]}***` : `${local[0]}***${local[local.length - 1]}`;
  const dot = domain.lastIndexOf('.');
  if (dot <= 0) return `${localMasked}@***`;
  const host = domain.slice(0, dot);
  const tld = domain.slice(dot + 1);
  const hostMasked = `${host[0]}***`;
  return `${localMasked}@${hostMasked}.${tld}`;
}

const EMAIL_IN_BODY_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9-])/g;
// International (+1 787-718-1409, +1 (920) 382-6557, +44 7700 900123)
const INTL_PHONE_RE = /(?<![A-Za-z0-9_])\+\d{1,3}(?:[\s.-]?(?:\(\d{2,4}\)|\d{2,4})){2,4}(?![A-Za-z0-9_])/g;
// Formatted NANP / local phone: (787) 718-1409, 787-718-1409, 1-787-718-1409, 787.718.1409, 787 718 1409
const FMT_PHONE_RE = /(?<![A-Za-z0-9_/#.-])(?:(?:1[\s.-])?\(\d{3}\)[\s.-]?\d{3}[\s.-]?\d{4}|(?:1[\s.-])?[2-9]\d{2}[\s.-]\d{3}[\s.-]\d{4})(?![A-Za-z0-9_.-])/g;
// Bare 10 or 11-digit NANP phone (excludes 12+ digit tracking numbers, dates, order numbers with letters, prices)
const BARE_NANP_RE = /(?<![A-Za-z0-9_/#.$:-])(?:1[2-9]\d{2}[2-9]\d{6}|[2-9]\d{2}[2-9]\d{6})(?![A-Za-z0-9_.:-])/g;

function maskBodyText(raw) {
  if (raw === null || raw === undefined) return '';
  const text = String(raw);
  if (!text) return '';

  // Temporarily protect already-masked tokens and URLs (while masking phone=/email= query params inside URLs)
  const stash = [];
  const hold = (val) => {
    const idx = stash.length;
    stash.push(val);
    return `\uE000PII${idx}\uE001`;
  };

  let out = text.replace(/\[已脱敏(?:邮箱|号码)[^\]]*\]/g, (m) => hold(m));
  out = out.replace(/https?:\/\/[^\s<>"']+/gi, (url) => {
    const cleaned = url
      .replace(/([?&](?:email|mail|customer_email|e)=)([^&#\s]+)/gi, (_, k, v) => {
        try {
          const dec = decodeURIComponent(v);
          return looksLikeEmail(dec) ? `${k}${encodeURIComponent(maskEmail(dec))}` : `${k}${v}`;
        } catch {
          return `${k}***`;
        }
      })
      .replace(/([?&](?:phone|tel|mobile|whatsapp|p)=)([^&#\s]+)/gi, (_, k, v) => {
        try {
          const dec = decodeURIComponent(v);
          return extractDigits(dec).length >= 7 ? `${k}${encodeURIComponent(maskPhone(dec))}` : `${k}${v}`;
        } catch {
          return `${k}***`;
        }
      });
    return hold(cleaned);
  });

  // 1. Mask emails
  out = out.replace(EMAIL_IN_BODY_RE, (m) => {
    if (m.includes('***')) return m;
    return hold(`[已脱敏邮箱 ${maskEmail(m)}]`);
  });

  // 2. Mask international phones
  out = out.replace(INTL_PHONE_RE, (m) => {
    const d = extractDigits(m);
    if (d.length < 7 || d.length > 15) return m;
    return hold(`[已脱敏号码 ***${d.slice(-4)}]`);
  });

  // 3. Mask formatted US/PR phones
  out = out.replace(FMT_PHONE_RE, (m) => {
    const d = extractDigits(m);
    if (d.length < 10 || d.length > 11) return m;
    return hold(`[已脱敏号码 ***${d.slice(-4)}]`);
  });

  // 4. Mask bare 10/11-digit NANP phones (ignoring dates like 2026120901)
  out = out.replace(BARE_NANP_RE, (m) => {
    if (/^20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])/.test(m)) return m;
    const d = extractDigits(m);
    return hold(`[已脱敏号码 ***${d.slice(-4)}]`);
  });

  // Restore stashed tokens
  return out.replace(/\uE000PII(\d+)\uE001/g, (_, i) => stash[Number(i)] ?? '');
}

function maskHtmlBody(rawHtml) {
  const html = String(rawHtml || '');
  if (!html) return '';
  // Mask mailto:/tel: links first, then mask text nodes between tags
  const safeHref = html
    .replace(/mailto:([^"'\s>?&]+)/gi, (_, addr) => `mailto:${maskEmail(addr)}`)
    .replace(/tel:([^"'\s>?&]+)/gi, (_, num) => `tel:${maskPhone(num)}`);
  return safeHref
    .split(/(<[^>]+>)/g)
    .map((part) => (part.startsWith('<') && part.endsWith('>') ? part : maskBodyText(part)))
    .join('');
}

function isRealHumanName(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  if (isMaskedPlaceholder(s)) return false;
  if (looksLikePhone(s) || looksLikeEmail(s)) return false;
  if (/^cust_[a-f0-9]{12,}$/i.test(s)) return false;
  if (/^待绑定付款单\s*·/.test(s)) return true;
  return true;
}

function maskDisplayName(rawName, { aliasName = '', firstName = '', lastName = '', shippingName = '', fallbackPhone = '', fallbackEmail = '' } = {}) {
  const alias = String(aliasName || '').trim();
  if (alias && isRealHumanName(alias)) return maskBodyText(alias);

  const cur = String(rawName || '').trim();
  if (cur && isRealHumanName(cur)) return maskBodyText(cur);

  const fl = [firstName, lastName].map((x) => String(x || '').trim()).filter(Boolean).join(' ').trim();
  if (fl && isRealHumanName(fl)) return maskBodyText(fl);

  const ship = String(shippingName || '').trim();
  if (ship && isRealHumanName(ship)) return maskBodyText(ship);

  const phoneSrc = looksLikePhone(cur) ? cur : fallbackPhone;
  const pDigits = extractDigits(phoneSrc);
  if (pDigits.length >= 4) {
    return `客户 · 尾号 ${pDigits.slice(-4)}`;
  }

  const emailSrc = looksLikeEmail(cur) ? cur : fallbackEmail;
  if (emailSrc && looksLikeEmail(emailSrc)) {
    return maskEmail(emailSrc);
  }

  return cur ? maskBodyText(cur) : '未命名客户';
}

/**
 * Option 2A anti-enumeration search classifier for masked agents:
 * - Blocks probing by full email address or 7-11 digit phone numbers (prevents membership enumeration).
 * - Allows searching by real name, order number, tracking number (>=12 digits), last-4 phone digits, zip, address, tags.
 */
function classifyAgentSearchQuery(rawQuery) {
  const q = String(rawQuery || '').trim();
  if (!q) return { blocked: false, tail4: '' };

  // Block email probing (any x@y pattern)
  if (/[^\s@]+@[^\s@]+/.test(q) || /^@[a-z0-9.-]+/i.test(q)) {
    return { blocked: true, reason: 'email_probe', tail4: '' };
  }

  // Extract explicit tail-4 search ("1409" or "尾号 1409" / "尾号1409")
  const tailMatch = /^(?:尾号\s*)?(\d{4})$/.exec(q);
  if (tailMatch) {
    return { blocked: false, tail4: tailMatch[1] };
  }

  // Allow explicit order numbers (letters + digits like US202612091009, #DH-10982, hang-..., wc_...)
  const looksLikeOrderNum = /^[#]?[A-Za-z]{1,6}[-_]?[A-Za-z0-9-]{3,}$/.test(q);
  if (looksLikeOrderNum) {
    return { blocked: false, tail4: '' };
  }

  // Digits-only or phone-formatted strings with 7..11 digits are treated as phone probes and blocked
  // (12+ pure digits are allowed as courier tracking numbers, e.g. FedEx 12-digit / USPS 20-22-digit)
  const onlyPhoneChars = /^[+\d\s\-().]+$/.test(q);
  const d = extractDigits(q);
  if (onlyPhoneChars && d.length >= 7 && d.length <= 11) {
    return { blocked: true, reason: 'phone_probe', tail4: '' };
  }
  // Mixed query embedding a formatted phone number like "+17875551234"
  if (/\+\d{7,15}/.test(q.replace(/[\s\-().]/g, ''))) {
    return { blocked: true, reason: 'phone_probe', tail4: '' };
  }

  return { blocked: false, tail4: '' };
}

function maskShippingAddress(addr) {
  if (!addr || typeof addr !== 'object') return addr || null;
  const out = { ...addr };
  if (out.phone) out.phone = maskPhone(out.phone);
  if (out.email) out.email = maskEmail(out.email);
  if (out.name && (looksLikePhone(out.name) || looksLikeEmail(out.name))) {
    out.name = maskDisplayName(out.name, { fallbackPhone: addr.phone, fallbackEmail: addr.email });
  }
  return out;
}

module.exports = {
  CHAT_TOKEN_RE,
  DEFAULT_POLICY,
  getPiiPolicy,
  updatePiiPolicy,
  getActiveGrantForUser,
  getEffectiveViewerMode,
  grantPiiAccess,
  revokePiiAccess,
  listPiiOverview,
  isChatToken,
  shouldTokenizeChatId,
  tokenizeChatId,
  resolveChatToken,
  tokenizeMessageId,
  resolveMessageId,
  clearAliasCacheForPath,
  extractDigits,
  isMaskedPlaceholder,
  looksLikePhone,
  looksLikeEmail,
  isRealHumanName,
  maskPhone,
  maskEmail,
  maskBodyText,
  maskHtmlBody,
  maskDisplayName,
  maskShippingAddress,
  classifyAgentSearchQuery,
};
