// Lightweight Mobile BFF API (/api/mobile/*) for native SwiftUI (and future Android) clients.
// Thin projection over existing WA-SCRM auth.db, site doc (SQLite or PG16 Live Docs), OpenWA event store, and APNs.
// Keeps PC Web contracts untouched and enforces the same sub-site ownership and PII masking rules.
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const crypto = require('node:crypto');
const piiGuard = require('./pii-guard.cjs');
const avatarVault = require('./crm-avatar-vault.cjs');
const { userAllowedSites, userCanAccessSite } = require('./site-auth.cjs');
const { syncSiteCustomers, getAgentTodaySalesSummaryFromDir } = require('./crm-hub-sync-bridge.cjs');
const { present: presentWaEvent } = require('./openwa-link.cjs');

const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'same-origin',
};
const MAX_BODY = 64 * 1024;
const SSE_PING_MS = 20 * 1000;
const LIVE_OVERLAY_LIMIT = 2000;
const GROUP_CHAT_RE = /^[0-9]{5,24}(?:-[0-9]{6,15})?@g\.us$/;
const TIERS = new Set(['', 'S', 'A', 'B', 'C', 'D']);
const CUSTOMER_STATUSES = new Set(['', 'organic', 'converted', 'abandoned']);
const STATUS = {
  'invalid-request': 400,
  'invalid-device-token': 400,
  'not-signed-in': 401,
  'invalid-credentials': 401,
  'password-change-required': 403,
  'account-disabled': 403,
  'forbidden': 403,
  'read-only': 403,
  'not-found': 404,
  'method-not-allowed': 405,
  'version-conflict': 409,
  'too-long': 413,
  'too-many-attempts': 429,
  'not-enabled': 503,
};

const problem = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });
const isGroupChatId = id => GROUP_CHAT_RE.test(String(id || ''));
const safeDecode = s => { try { return decodeURIComponent(s); } catch { return String(s || ''); } };

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SEC_HEADERS,
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function readJson(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        req.destroy();
        return reject(problem('too-long'));
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
      } catch {
        reject(problem('invalid-request'));
      }
    });
    req.on('error', () => reject(problem('invalid-request')));
  });
}

function extractBearer(req) {
  const h = String(req?.headers?.authorization || '').trim();
  const m = h.match(/^Bearer\s+([A-Za-z0-9._~+/=-]{16,256})$/i);
  return m ? m[1] : '';
}

function parseStampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw > 1e12 ? raw : raw * 1000;
  const s = String(raw || '').trim();
  if (!s) return 0;
  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s);
    return n > 1e12 ? n : n * 1000;
  }
  const parsed = Date.parse(s);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function compareSemver(a, b) {
  const pa = String(a || '0').split('.').map(x => Number.parseInt(x, 10) || 0);
  const pb = String(b || '0').split('.').map(x => Number.parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da - db;
  }
  return 0;
}

function parseWindowMinutes(hhmm) {
  const m = String(hhmm || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number.parseInt(m[1], 10);
  const min = Number.parseInt(m[2], 10);
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function isWithinForceUpdateWindow({ nowMs = Date.now(), startHHMM = '', endHHMM = '', tzOffsetMinutes = 480 } = {}) {
  const startMin = parseWindowMinutes(startHHMM);
  const endMin = parseWindowMinutes(endHHMM);
  if (startMin === null || endMin === null || startMin === endMin) return true;
  const offset = Number.isFinite(Number(tzOffsetMinutes)) ? Number(tzOffsetMinutes) : 480;
  const shifted = new Date(Number(nowMs) + offset * 60 * 1000);
  const minuteOfDay = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
  if (startMin < endMin) {
    return minuteOfDay >= startMin && minuteOfDay < endMin;
  }
  return minuteOfDay >= startMin || minuteOfDay < endMin;
}

function readPublishSecret(dir) {
  const fromEnv = String(process.env.WA_SCRM_MOBILE_PUBLISH_SECRET || '').trim();
  if (fromEnv) return fromEnv;
  const secretFile = path.join(dir, 'mobile-publish.secret');
  if (fs.existsSync(secretFile)) {
    try {
      return fs.readFileSync(secretFile, 'utf8').trim();
    } catch {}
  }
  return '';
}

function constantTimeTokenMatch(provided, expected) {
  const a = Buffer.from(String(provided || ''), 'utf8');
  const b = Buffer.from(String(expected || ''), 'utf8');
  if (!a.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readVersionManifest(dir, platform = 'ios') {
  const cleanPlatform = platform === 'android' ? 'android' : 'ios';
  const manifestPath = path.join(dir, 'mobile-version.json');
  let fileData = null;
  if (fs.existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      fileData = parsed?.[cleanPlatform] && typeof parsed[cleanPlatform] === 'object' ? parsed[cleanPlatform] : parsed;
    } catch {}
  }
  const latestVersion = String(process.env.WA_SCRM_MOBILE_LATEST_VERSION || fileData?.latestVersion || '0.1.0').trim();
  const minSupportedVersion = String(process.env.WA_SCRM_MOBILE_MIN_VERSION || fileData?.minSupportedVersion || '0.1.0').trim();
  const buildNumber = Number(process.env.WA_SCRM_MOBILE_BUILD_NUMBER || fileData?.buildNumber || 1) || 1;
  const rawMinBuild = process.env.WA_SCRM_MOBILE_MIN_BUILD ?? fileData?.minSupportedBuild ?? 0;
  const minSupportedBuild = Math.max(0, Number.parseInt(String(rawMinBuild || 0), 10) || 0);
  const forceWindowStart = String(process.env.WA_SCRM_MOBILE_FORCE_WINDOW_START ?? fileData?.forceWindowStart ?? '').trim();
  const forceWindowEnd = String(process.env.WA_SCRM_MOBILE_FORCE_WINDOW_END ?? fileData?.forceWindowEnd ?? '').trim();
  const rawTzOffset = process.env.WA_SCRM_MOBILE_FORCE_WINDOW_TZ_OFFSET ?? fileData?.forceWindowTzOffsetMinutes ?? 480;
  const forceWindowTzOffsetMinutes = Number.isFinite(Number(rawTzOffset)) ? Number(rawTzOffset) : 480;
  const releaseNotes = String(process.env.WA_SCRM_MOBILE_RELEASE_NOTES || fileData?.releaseNotes || '').trim();
  const installUrl = String(process.env.WA_SCRM_MOBILE_INSTALL_URL || fileData?.installUrl || '').trim();
  const updatedAt = String(fileData?.updatedAt || '');
  return {
    platform: cleanPlatform,
    latestVersion,
    minSupportedVersion,
    buildNumber,
    minSupportedBuild,
    forceWindowStart,
    forceWindowEnd,
    forceWindowTzOffsetMinutes,
    releaseNotes,
    installUrl,
    updatedAt,
  };
}

function writeVersionManifest(dir, platform, patch, nowMs = Date.now()) {
  const cleanPlatform = platform === 'android' ? 'android' : 'ios';
  const manifestPath = path.join(dir, 'mobile-version.json');
  let root = {};
  if (fs.existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        root = parsed.ios || parsed.android ? { ...parsed } : { ios: parsed };
      }
    } catch {}
  }
  const prev = (root[cleanPlatform] && typeof root[cleanPlatform] === 'object') ? root[cleanPlatform] : {};
  const latestVersion = String(patch.latestVersion || prev.latestVersion || '0.1.0').trim().slice(0, 32);
  const minSupportedVersion = String(patch.minSupportedVersion || prev.minSupportedVersion || latestVersion).trim().slice(0, 32);
  const buildNumber = Math.max(1, Number.parseInt(String(patch.buildNumber ?? prev.buildNumber ?? 1), 10) || 1);
  const minSupportedBuild = Math.max(0, Number.parseInt(String(patch.minSupportedBuild ?? buildNumber), 10) || 0);
  const forceWindowStart = String(patch.forceWindowStart !== undefined ? patch.forceWindowStart : (prev.forceWindowStart ?? '')).trim();
  const forceWindowEnd = String(patch.forceWindowEnd !== undefined ? patch.forceWindowEnd : (prev.forceWindowEnd ?? '')).trim();
  const forceWindowTzOffsetMinutes = Number.isFinite(Number(patch.forceWindowTzOffsetMinutes ?? prev.forceWindowTzOffsetMinutes))
    ? Number(patch.forceWindowTzOffsetMinutes ?? prev.forceWindowTzOffsetMinutes)
    : 480;
  const releaseNotes = String(patch.releaseNotes ?? prev.releaseNotes ?? '').trim().slice(0, 1000);
  const installUrl = String(patch.installUrl ?? prev.installUrl ?? 'itms-beta://').trim().slice(0, 512);
  const updatedAt = new Date(Number(nowMs)).toISOString();

  const nextEntry = {
    latestVersion,
    minSupportedVersion,
    buildNumber,
    minSupportedBuild,
    forceWindowStart,
    forceWindowEnd,
    forceWindowTzOffsetMinutes,
    releaseNotes,
    installUrl,
    updatedAt,
  };
  root[cleanPlatform] = nextEntry;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${manifestPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(root, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, manifestPath);
  return { platform: cleanPlatform, ...nextEntry };
}

function normalizeMessage(m, fallbackChatId = '', fallbackAccount = '', accountMap = null) {
  if (!m || typeof m !== 'object') return null;
  const side = m.side === 'out' || m.fromMe ? 'out' : (m.side === 'sys' || m.type === 'handoff' ? 'sys' : 'in');
  const ts = parseStampMs(m.ts || m.at || m.timestamp || m.time);
  const rawText = String(m.text ?? m.body ?? m.caption ?? m.transcript ?? '');
  const revoked = Boolean(m.revoked || m.status === 'revoked');
  const waId = String(m.wa || m.waId || (m.id && !String(m.id).startsWith('m_') ? m.id : ''));
  const id = String(m.id || waId || '');
  const quotedId = String(m.quotedId || m.quotedMessageId || (typeof m.quoted === 'object' && m.quoted ? m.quoted.id || '' : ''));
  const quotedText = String(m.quotedText || (typeof m.quoted === 'string' ? m.quoted : (m.quoted?.text || m.quoted?.body || '')));
  const rawType = String(m.type || (m.media ? (m.media.kind || 'media') : 'text')).toLowerCase();
  const isHandoff = rawType === 'handoff';
  const inferredKind = rawType === 'voice' ? 'audio' : (['image', 'sticker', 'video', 'document', 'audio'].includes(rawType) ? rawType : '');
  const mediaObj = m.media && typeof m.media === 'object'
    ? {
        mime: String(m.media.mime || m.media.mimetype || ''),
        filename: String(m.media.filename || m.media.name || ''),
        kind: String(m.media.kind || inferredKind),
      }
    : (inferredKind ? { mime: '', filename: String(m.file?.name || m.file || ''), kind: inferredKind } : null);

  let handoffObj = null;
  if (isHandoff) {
    const h = m.handoff && typeof m.handoff === 'object' ? m.handoff : {};
    const fromAccountId = String(h.fromAccountId || m.fromAccount || '').trim();
    const toAccountId = String(h.toAccountId || m.toAccount || fallbackAccount || '').trim();
    const fromAcc = fromAccountId && accountMap ? accountMap.get(fromAccountId) : null;
    const toAcc = toAccountId && accountMap ? accountMap.get(toAccountId) : null;
    handoffObj = {
      fromAccountId,
      fromAccountName: String(h.fromAccountName || fromAcc?.name || ''),
      fromAccountNumber: String(h.fromAccountNumber || fromAcc?.phone || ''),
      toAccountId,
      toAccountName: String(h.toAccountName || toAcc?.name || ''),
      toAccountNumber: String(h.toAccountNumber || toAcc?.phone || ''),
      at: parseStampMs(h.at || ts),
    };
  }

  return {
    id: id || `m_${ts}_${crypto.createHash('sha1').update(`${side}|${rawText}`).digest('hex').slice(0, 8)}`,
    waId,
    chatId: String(m.chatId || m.chat || fallbackChatId || ''),
    account: String(m.account || fallbackAccount || ''),
    legacyAccount: String(m.legacyAccount || ''),
    mediaAccount: String(m.mediaAccount || ''),
    mediaChat: String(m.mediaChat || ''),
    handoff: handoffObj,
    side,
    type: rawType,
    text: revoked ? '已撤回一条消息' : (isHandoff && !rawText ? '已切换至新号码继续沟通 · 以上为旧号历史记录' : rawText),
    translation: revoked ? '' : String(m.translated || m.translation || ''),
    translatedTo: String(m.translatedTo || ''),
    senderName: String(m.senderName || m.authorName || ''),
    senderPhone: String(m.senderPhone || ''),
    quotedId,
    quotedText: quotedText.slice(0, 160),
    status: revoked ? 'revoked' : String(m.status || ''),
    edited: Boolean(m.edited),
    starred: Boolean(m.starred),
    hasMedia: Boolean(m.hasMedia || mediaObj || m.file),
    media: mediaObj,
    timestampMs: ts,
    at: ts ? new Date(ts).toISOString() : String(m.at || ''),
  };
}

function createMobileApi({ dir, siteId, site, waLink = null, apnsPush = null, now = () => Date.now(), subsiteBaseUrl = null }) {
  const sseClients = new Set();

  function resolveSubsiteOrigin(targetSite) {
    if (typeof subsiteBaseUrl === 'function') return String(subsiteBaseUrl(targetSite) || '').replace(/\/+$/, '');
    if (typeof subsiteBaseUrl === 'string' && subsiteBaseUrl.trim()) return subsiteBaseUrl.trim().replace(/\/+$/, '');
    return `http://wa-scrm-site-${targetSite}:8080`;
  }

  function requireAgent(req) {
    if (!site) throw problem('not-enabled');
    const user = site.authenticate(req);
    if (!user) throw problem('not-signed-in');
    if (user.mustChangePassword) throw problem('password-change-required');
    if (user.role === 'tech') throw problem('forbidden');
    if (user.role === 'agent' && !userCanAccessSite(user, siteId)) throw problem('forbidden');
    if (user.role !== 'agent' && siteId === 'master') throw problem('forbidden');
    return user;
  }

  function requireMultiUser(req) {
    if (!site) throw problem('not-enabled');
    const user = site.authenticate(req);
    if (!user) throw problem('not-signed-in');
    if (user.mustChangePassword) throw problem('password-change-required');
    if (user.role === 'tech') throw problem('forbidden');
    return user;
  }

  function resolveMultiTargetSites(user, requestedSite = '') {
    const cleanReq = String(requestedSite || '').trim().toLowerCase();
    if (user.role === 'agent') {
      const allowed = userAllowedSites(user);
      if (cleanReq) {
        if (!allowed.includes(cleanReq)) throw problem('forbidden');
        return [cleanReq];
      }
      return allowed;
    }
    // Admin / Supervisor: allow explicit ?site= or all active agent sub-sites (capped at 16)
    const allAgentSites = [];
    for (const u of (site?.auth?.listUsers?.() || [])) {
      if (!u || u.disabled || u.role !== 'agent') continue;
      for (const s of userAllowedSites(u)) {
        if (!allAgentSites.includes(s)) allAgentSites.push(s);
      }
    }
    if (cleanReq) {
      if (!allAgentSites.includes(cleanReq)) throw problem('not-found');
      return [cleanReq];
    }
    return allAgentSites.slice(0, 16);
  }

  async function runBounded(items, concurrency, fn) {
    const list = Array.isArray(items) ? items : [];
    const results = new Array(list.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(Math.max(1, concurrency), list.length || 1) }, async () => {
      while (cursor < list.length) {
        const idx = cursor++;
        results[idx] = await fn(list[idx], idx);
      }
    });
    await Promise.all(workers);
    return results;
  }

  function fetchSubsiteJson(targetSite, pathAndQuery, { method = 'GET', token = '', body = null, timeoutMs = 10000 } = {}) {
    return new Promise(resolve => {
      const origin = resolveSubsiteOrigin(targetSite);
      let url;
      try {
        url = new URL(pathAndQuery, origin);
      } catch {
        return resolve({ ok: false, status: 0, error: 'invalid-upstream-url' });
      }
      const mod = url.protocol === 'https:' ? https : http;
      const payload = body !== null && body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null;
      const headers = {
        Accept: 'application/json',
        'X-SCRM-Site': targetSite,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(payload ? { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(payload.length) } : {}),
      };
      const req = mod.request(url, { method, headers }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try { parsed = raw ? JSON.parse(raw) : {}; } catch {}
          if (res.statusCode >= 200 && res.statusCode < 300 && parsed !== null) {
            resolve({ ok: true, status: res.statusCode, data: parsed });
          } else {
            resolve({ ok: false, status: res.statusCode || 0, error: String(parsed?.error || parsed?.message || `http-${res.statusCode || 0}`), data: parsed });
          }
        });
      });
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error('timeout'));
      });
      req.on('error', err => {
        resolve({ ok: false, status: 0, error: err?.code || err?.message || 'unreachable' });
      });
      if (payload) req.write(payload);
      req.end();
    });
  }

  function mergeCanonicalTags(perSiteLists) {
    const out = [];
    const seenIds = new Set();
    const seenPrivNames = new Set();
    for (const list of perSiteLists) {
      for (const t of (Array.isArray(list) ? list : [])) {
        if (!t || !t.id) continue;
        const tid = String(t.id);
        const lowName = String(t.name || '').trim().toLowerCase();
        if (seenIds.has(tid)) continue;
        if (!t.shared && lowName && seenPrivNames.has(lowName)) continue;
        seenIds.add(tid);
        if (!t.shared && lowName) seenPrivNames.add(lowName);
        out.push(t);
      }
    }
    return out;
  }

  function mergeCanonicalChatGroups(perSiteLists) {
    const out = [];
    const seenIds = new Set();
    const seenNames = new Set();
    for (const list of perSiteLists) {
      for (const g of (Array.isArray(list) ? list : [])) {
        if (!g || !g.id) continue;
        const gid = String(g.id);
        const lowName = String(g.name || '').trim().toLowerCase();
        if (seenIds.has(gid) || (lowName && seenNames.has(lowName))) continue;
        seenIds.add(gid);
        if (lowName) seenNames.add(lowName);
        out.push(g);
      }
    }
    return out;
  }

  async function handleMultiSseStream(req, res, url) {
    const user = requireMultiUser(req);
    const token = extractBearer(req);
    const targetSites = resolveMultiTargetSites(user, url.searchParams.get('site') || '');
    if (!targetSites.length) throw problem('not-found');

    const cursorBySite = {};
    const rawCursors = String(url.searchParams.get('cursors') || '').trim();
    if (rawCursors) {
      if (rawCursors.startsWith('{')) {
        try {
          const parsed = JSON.parse(rawCursors);
          if (parsed && typeof parsed === 'object') {
            for (const [k, v] of Object.entries(parsed)) {
              const n = Number.parseInt(String(v), 10);
              if (Number.isFinite(n) && n >= 0) cursorBySite[String(k).toLowerCase()] = n;
            }
          }
        } catch {}
      } else {
        for (const pair of rawCursors.split(',')) {
          const idx = pair.indexOf(':');
          if (idx <= 0) continue;
          const sid = pair.slice(0, idx).trim().toLowerCase();
          const n = Number.parseInt(pair.slice(idx + 1).trim(), 10);
          if (sid && Number.isFinite(n) && n >= 0) cursorBySite[sid] = n;
        }
      }
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...SEC_HEADERS,
    });
    const writeEvent = (eventName, payload) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    writeEvent('ready', { sites: targetSites, cursors: cursorBySite, serverTime: new Date(now()).toISOString() });

    let closed = false;
    const activeReqs = new Map();
    const retryTimers = new Map();

    function connectSite(sid, attempt = 0) {
      if (closed) return;
      const origin = resolveSubsiteOrigin(sid);
      const after = cursorBySite[sid];
      const q = Number.isInteger(after) && after >= 0 ? `?after=${after}` : '';
      let upUrl;
      try {
        upUrl = new URL(`/api/mobile/stream${q}`, origin);
      } catch {
        return;
      }
      const mod = upUrl.protocol === 'https:' ? https : http;
      const upReq = mod.request(upUrl, {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          'X-SCRM-Site': sid,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      }, upRes => {
        if (closed) {
          try { upRes.destroy(); } catch {}
          return;
        }
        if (upRes.statusCode !== 200) {
          upRes.resume();
          scheduleReconnect(sid, attempt + 1);
          return;
        }
        let buf = '';
        let curEvent = 'message';
        let dataLines = [];
        let okAttempt = 0;

        const flushFrame = () => {
          if (!dataLines.length) {
            curEvent = 'message';
            return;
          }
          const rawData = dataLines.join('\n');
          const evName = curEvent;
          curEvent = 'message';
          dataLines = [];
          try {
            const obj = JSON.parse(rawData);
            if (evName === 'ready') {
              const c = Number(obj?.cursor || 0);
              if (Number.isFinite(c) && c >= 0) cursorBySite[sid] = Math.max(cursorBySite[sid] || 0, c);
              writeEvent('site_ready', { site: sid, cursor: cursorBySite[sid] || 0 });
            } else if (evName === 'wa') {
              const seq = Number(obj?.seq || 0);
              if (Number.isFinite(seq) && seq > 0) cursorBySite[sid] = Math.max(cursorBySite[sid] || 0, seq);
              writeEvent('wa', { ...obj, site: sid });
            }
          } catch {}
        };

        upRes.setEncoding('utf8');
        upRes.on('data', chunk => {
          if (closed) return;
          buf += chunk;
          let nl;
          while ((nl = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nl).replace(/\r$/, '');
            buf = buf.slice(nl + 1);
            if (line === '') {
              flushFrame();
            } else if (line.startsWith(':')) {
              // ignore upstream keepalive comments
            } else if (line.startsWith('event:')) {
              curEvent = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              let v = line.slice(5);
              if (v.startsWith(' ')) v = v.slice(1);
              dataLines.push(v);
            }
          }
        });
        upRes.on('end', () => {
          activeReqs.delete(sid);
          scheduleReconnect(sid, okAttempt);
        });
        upRes.on('error', () => {
          activeReqs.delete(sid);
          scheduleReconnect(sid, attempt + 1);
        });
      });

      upReq.on('error', () => {
        activeReqs.delete(sid);
        scheduleReconnect(sid, attempt + 1);
      });
      activeReqs.set(sid, upReq);
      upReq.end();
    }

    function scheduleReconnect(sid, nextAttempt) {
      if (closed || retryTimers.has(sid)) return;
      const delayMs = Math.min(15000, 2500 * Math.pow(1.6, Math.min(nextAttempt, 4)));
      const t = setTimeout(() => {
        retryTimers.delete(sid);
        connectSite(sid, nextAttempt);
      }, Math.round(delayMs));
      t.unref?.();
      retryTimers.set(sid, t);
    }

    for (const sid of targetSites) connectSite(sid, 0);

    const pingTimer = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`: ping ${now()}\n\n`);
    }, SSE_PING_MS);
    pingTimer.unref();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(pingTimer);
      for (const t of retryTimers.values()) clearTimeout(t);
      retryTimers.clear();
      for (const r of activeReqs.values()) {
        try { r.destroy(); } catch {}
      }
      activeReqs.clear();
      sseClients.delete(cleanup);
      if (!res.writableEnded && !res.destroyed) {
        try { res.end(); } catch {}
      }
    };
    sseClients.add(cleanup);
    req.on('close', cleanup);
    res.on('close', cleanup);
  }

  function requireSignedInAny(req) {
    if (!site) throw problem('not-enabled');
    const user = site.authenticate(req);
    if (!user) throw problem('not-signed-in');
    if (user.role === 'tech') throw problem('forbidden');
    return user;
  }

  function normalizeWorkspaceTags(d) {
    const tagGroups = Array.isArray(d?.tagGroups) ? d.tagGroups : [];
    const tgNameById = new Map(tagGroups.filter(g => g?.id).map(g => [String(g.id), String(g.name || '我的标签')]));
    return (Array.isArray(d?.tags) ? d.tags : [])
      .filter(t => t && t.id)
      .map(t => ({
        id: String(t.id),
        name: String(t.name || t.id),
        color: String(t.color || 'blue'),
        groupName: tgNameById.get(String(t.group || '')) || String(t.groupName || '我的标签'),
        shared: Boolean(t.shared || t.scope === 'shared'),
      }));
  }

  // Merge site doc (customers/messages/tasks) with any newer OpenWA events after waCursor so mobile stays
  // completely real-time even when the employee's PC browser is closed.
  async function loadMergedProjection(user) {
    const vm = piiGuard.getEffectiveViewerMode(dir, user);
    const docSnap = await site.readDocInternal(['customers', 'messages', 'tasks', 'waCursor', 'accounts', 'tags', 'tagGroups']);
    const d = docSnap?.data || {};
    const customers = Array.isArray(d.customers) ? d.customers : [];
    const messagesMap = d.messages && typeof d.messages === 'object' ? d.messages : {};
    const tasks = Array.isArray(d.tasks) ? d.tasks : [];
    const accounts = Array.isArray(d.accounts) ? d.accounts : [];
    const tags = normalizeWorkspaceTags(d);
    const rawCursor = Number(d.waCursor || 0);
    let lastEventSeq = rawCursor;

    const chatByKey = new Map();
    const keyByWaChat = new Map();
    const accountMap = new Map();
    for (const a of accounts) {
      if (!a || !a.id) continue;
      accountMap.set(String(a.id), {
        id: String(a.id),
        name: String(a.name || a.number || a.phone || a.id),
        phone: String(a.number || a.phone || ''),
      });
    }

    for (const c of customers) {
      if (!c || typeof c !== 'object') continue;
      const cid = String(c.id || '');
      const waChat = String(c.waChat || c.chatId || '').trim();
      const isGroup = Boolean(c.isGroup) || isGroupChatId(waChat);
      const chatKey = waChat || cid;
      if (!chatKey) continue;
      const rawMsgs = Array.isArray(messagesMap[cid]) ? messagesMap[cid] : [];
      const msgList = [];
      const seenIds = new Set();
      for (const rm of rawMsgs) {
        const nm = normalizeMessage(rm, waChat || cid, c.account || '', accountMap);
        if (!nm) continue;
        const rawKey = nm.waId || nm.id;
        const dedupKey = rawKey ? `${nm.legacyAccount || ''}|${rawKey}` : '';
        if (dedupKey && seenIds.has(dedupKey)) continue;
        if (dedupKey) seenIds.add(dedupKey);
        msgList.push(nm);
      }
      // Guarantee every message chronologically placed before a handoff divider carries legacyAccount
      let lastHandoffIdx = -1;
      for (let i = msgList.length - 1; i >= 0; i--) {
        if (msgList[i].type === 'handoff') { lastHandoffIdx = i; break; }
      }
      if (lastHandoffIdx > 0) {
        const divFrom = msgList[lastHandoffIdx]?.handoff?.fromAccountId || String(c.migratedFromAccount || '') || 'legacy';
        for (let i = 0; i < lastHandoffIdx; i++) {
          const item = msgList[i];
          if (item.type === 'handoff' || item.side === 'sys') continue;
          if (!item.legacyAccount) item.legacyAccount = divFrom;
          if (item.hasMedia && !item.mediaAccount && divFrom && divFrom !== 'legacy') {
            item.mediaAccount = divFrom;
          }
        }
      }
      let lastMsg = null;
      for (let i = msgList.length - 1; i >= 0; i--) {
        if (msgList[i].type !== 'handoff' && msgList[i].side !== 'sys') { lastMsg = msgList[i]; break; }
      }
      const entry = {
        chatId: waChat || cid,
        customerId: cid,
        account: String(c.account || ''),
        name: String(c.name || c.waName || c.pushName || c.phone || waChat || cid),
        phone: String(c.phone || ''),
        isGroup,
        unread: Math.max(0, Math.trunc(Number(c.unread) || 0)),
        pinned: Boolean(c.pinned),
        star: Boolean(c.star),
        muted: Boolean(c.muted || c.waMuted),
        archived: Boolean(c.archived),
        blocked: Boolean(c.blocked),
        tags: Array.isArray(c.tags) ? c.tags.map(String) : [],
        groups: Array.isArray(c.groups) ? c.groups.map(String) : [],
        tier: String(c.tier || ''),
        status: String(c.customerStatus || c.status || ''),
        notes: String(c.notes || ''),
        engagement: String(c.engagement || 'open'),
        closedReason: String(c.closedReason || ''),
        closedAt: String(c.closedAt || ''),
        reactivatedCount: Math.max(0, Math.trunc(Number(c.reactivatedCount) || 0)),
        recontactAckAt: parseStampMs(c.recontactAckAt || c.ackAt),
        source: String(c.source || '未知来源'),
        campaign: String(c.campaign || ''),
        language: String(c.language || ''),
        aiPersona: String(c.aiPersona || ''),
        createdAt: String(c.createdAt || ''),
        lastMessageText: lastMsg ? (lastMsg.text || (lastMsg.hasMedia ? '[媒体消息]' : '')) : String(c.preview || c.lastMessage || ''),
        lastMessageSide: lastMsg ? lastMsg.side : '',
        lastMessageStatus: lastMsg ? String(lastMsg.status || '') : '',
        lastMessageAt: lastMsg ? lastMsg.timestampMs : parseStampMs(c.lastAt || c.lastActiveAt || c.updatedAt),
        messages: msgList,
        seenIds,
        liveInboundSeqs: [],
      };
      chatByKey.set(chatKey, entry);
      if (cid) keyByWaChat.set(cid, chatKey);
      if (waChat) keyByWaChat.set(waChat, chatKey);
    }

    if (waLink?.store) {
      try {
        const tail = await waLink.store.lastEvent();
        lastEventSeq = Math.max(lastEventSeq, Number(tail || 0));
        const safeCursor = rawCursor > tail ? 0 : rawCursor;
        const liveRows = await waLink.store.eventsAfter(safeCursor, LIVE_OVERLAY_LIMIT);
        for (const row of liveRows) {
          lastEventSeq = Math.max(lastEventSeq, Number(row.seq || 0));
          const ev = presentWaEvent(row);
          if (!ev || ev.kind !== 'message' || !ev.chat) continue;
          const chatKey = keyByWaChat.get(ev.chat) || ev.chat;
          let entry = chatByKey.get(chatKey);
          if (!entry) {
            const group = Boolean(ev.isGroup) || isGroupChatId(ev.chat);
            entry = {
              chatId: ev.chat,
              customerId: '',
              account: String(ev.account || ''),
              name: String(ev.groupName || ev.name || ev.phone || ev.chat),
              phone: group ? '' : String(ev.phone || ''),
              isGroup: group,
              unread: 0,
              pinned: false,
              star: false,
              muted: false,
              archived: false,
              blocked: false,
              tags: [],
              groups: [],
              tier: '',
              status: '',
              notes: '',
              engagement: 'open',
              closedReason: '',
              closedAt: '',
              reactivatedCount: 0,
              recontactAckAt: 0,
              source: '未知来源',
              campaign: '',
              language: '',
              aiPersona: '',
              createdAt: '',
              lastMessageText: '',
              lastMessageSide: '',
              lastMessageStatus: '',
              lastMessageAt: 0,
              messages: [],
              seenIds: new Set(),
              liveInboundSeqs: [],
            };
            chatByKey.set(chatKey, entry);
            keyByWaChat.set(ev.chat, chatKey);
          }
          if (!entry.account && ev.account) entry.account = String(ev.account);
          const nm = normalizeMessage({
            id: ev.id,
            waId: ev.id,
            chatId: ev.chat,
            account: ev.account,
            fromMe: ev.fromMe,
            type: ev.type,
            text: ev.text,
            body: ev.body,
            senderName: ev.senderName || ev.name,
            senderPhone: ev.senderPhone,
            quotedId: ev.quoted?.id || ev.quotedId || '',
            quotedText: ev.quoted?.body || ev.quotedBody || '',
            status: ev.status,
            hasMedia: Boolean(ev.media),
            media: ev.media,
            at: ev.at,
          }, ev.chat, ev.account);
          if (nm) {
            const rawDk = nm.waId || nm.id;
            const dk = rawDk ? `|${rawDk}` : '';
            if (!dk || !entry.seenIds.has(dk)) {
              if (dk) entry.seenIds.add(dk);
              entry.messages.push(nm);
              if (nm.side === 'in' && row.name === 'message.received') {
                entry.unread += 1;
                entry.liveInboundSeqs.push(Number(row.seq || 0));
              }
            }
            if (nm.type !== 'handoff' && nm.side !== 'sys' && nm.timestampMs >= entry.lastMessageAt) {
              entry.lastMessageAt = nm.timestampMs;
              entry.lastMessageText = nm.text || (nm.hasMedia ? '[媒体消息]' : '');
              entry.lastMessageSide = nm.side;
              entry.lastMessageStatus = String(nm.status || '');
            }
          }
        }
        // Overlay authoritative muted/pinned/archived/unread flags from wa store chat table when present.
        for (const entry of chatByKey.values()) {
          if (!entry.account || !entry.chatId) continue;
          const chatRow = await waLink.store.chat(entry.account, entry.chatId);
          if (chatRow) {
            if (chatRow.muted !== null && chatRow.muted !== undefined) entry.muted = Boolean(chatRow.muted);
            if (chatRow.archived !== null && chatRow.archived !== undefined) entry.archived = Boolean(chatRow.archived);
            if (chatRow.pinned !== null && chatRow.pinned !== undefined && !entry.pinned) entry.pinned = Boolean(chatRow.pinned);
            if (chatRow.unread !== null && chatRow.unread !== undefined) {
              const rawU = Math.trunc(Number(chatRow.unread) || 0);
              const baseUnread = rawU < 0 ? 1 : rawU;
              const ov = typeof waLink.getReadOverride === 'function'
                ? waLink.getReadOverride(entry.account, entry.chatId)
                : null;
              const newerInbound = ov
                ? entry.liveInboundSeqs.filter(s => s > ov.seq).length
                : entry.liveInboundSeqs.length;
              entry.unread = baseUnread + newerInbound;
            }
          }
        }
      } catch (err) {
        console.error(`mobile overlay warning site=${siteId} error=${err?.code || err?.message}`);
      }
    }

    // Apply PII masking consistently with PC Web whenever enabled for this agent.
    if (vm.isMasked) {
      for (const entry of chatByKey.values()) {
        if (entry.phone && !entry.isGroup) {
          entry.phone = piiGuard.maskPhone(entry.phone);
        }
        if (vm.bodyMasking) {
          entry.lastMessageText = piiGuard.maskBodyText(entry.lastMessageText);
          entry.notes = piiGuard.maskBodyText(entry.notes);
          for (const m of entry.messages) {
            if (m.type === 'handoff' || m.side === 'sys') continue;
            m.text = piiGuard.maskBodyText(m.text);
            if (m.translation) m.translation = piiGuard.maskBodyText(m.translation);
            if (m.quotedText) m.quotedText = piiGuard.maskBodyText(m.quotedText);
          }
        }
      }
    }

    return { chatByKey, keyByWaChat, tasks, accounts, tags, docVersion: Number(docSnap?.version || 0), lastEventSeq, vm };
  }

  function findChatEntry(proj, rawId) {
    const id = String(rawId || '').trim();
    if (!id) return null;
    const direct = proj.chatByKey.get(id);
    if (direct) return direct;
    const mapped = proj.keyByWaChat.get(id);
    return mapped ? proj.chatByKey.get(mapped) || null : null;
  }

  function summarizeChat(entry) {
    return {
      site: siteId,
      chatId: entry.chatId,
      customerId: entry.customerId,
      account: entry.account,
      name: entry.name,
      phone: entry.phone,
      isGroup: entry.isGroup,
      unread: entry.unread,
      pinned: entry.pinned,
      star: Boolean(entry.star),
      muted: entry.muted,
      archived: entry.archived,
      blocked: Boolean(entry.blocked),
      tags: entry.tags,
      groups: Array.isArray(entry.groups) ? entry.groups : [],
      tier: entry.tier,
      status: entry.status,
      engagement: entry.engagement || 'open',
      closedReason: entry.closedReason || '',
      closedAt: entry.closedAt || '',
      reactivatedCount: Number(entry.reactivatedCount || 0),
      recontactAckAt: Number(entry.recontactAckAt || 0),
      source: entry.source || '未知来源',
      campaign: entry.campaign || '',
      language: entry.language || '',
      aiPersona: entry.aiPersona || '',
      createdAt: entry.createdAt || '',
      lastMessageText: entry.lastMessageText,
      lastMessageSide: entry.lastMessageSide,
      lastMessageStatus: entry.lastMessageStatus || '',
      lastMessageAt: entry.lastMessageAt,
      avatarUrl: entry.account && entry.chatId
        ? `/api/wa/avatar?account=${encodeURIComponent(entry.account)}&chat=${encodeURIComponent(entry.chatId)}`
        : '',
    };
  }

  async function handleSseStream(req, res, url) {
    const user = requireAgent(req);
    if (!waLink?.store) throw problem('not-enabled');
    const vm = piiGuard.getEffectiveViewerMode(dir, user);
    const tail = await waLink.store.lastEvent();
    const rawAfter = url.searchParams.get('after');
    let cursor = rawAfter !== null && /^\d+$/.test(rawAfter) ? Number(rawAfter) : Number(tail || 0);
    if (cursor > tail) cursor = 0;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...SEC_HEADERS,
    });
    const writeEvent = (eventName, payload) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    writeEvent('ready', { site: siteId, cursor, serverTime: new Date(now()).toISOString() });

    let pumping = false;
    let queued = false;
    async function pump() {
      if (pumping) { queued = true; return; }
      pumping = true;
      try {
        while (!res.writableEnded && !res.destroyed) {
          queued = false;
          const rows = await waLink.store.eventsAfter(cursor, 100);
          if (!rows.length) {
            if (!queued) break;
            continue;
          }
          for (const row of rows) {
            cursor = Math.max(cursor, Number(row.seq || 0));
            const ev = presentWaEvent(row);
            if (!ev) continue;
            if (vm.isMasked && ev.kind === 'message') {
              if (ev.phone && !ev.isGroup) ev.phone = piiGuard.maskPhone(ev.phone);
              if (vm.bodyMasking && ev.text) ev.text = piiGuard.maskBodyText(ev.text);
              if (vm.bodyMasking && ev.quoted?.body) ev.quoted = { ...ev.quoted, body: piiGuard.maskBodyText(ev.quoted.body) };
            }
            writeEvent('wa', { site: siteId, seq: row.seq, event: row.name, ...ev });
          }
          if (rows.length < 100 && !queued) break;
        }
      } catch {
      } finally {
        pumping = false;
      }
    }

    const unsubscribe = typeof waLink.subscribeWake === 'function' ? waLink.subscribeWake(() => { pump(); }) : () => {};
    const pingTimer = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`: ping ${now()}\n\n`);
    }, SSE_PING_MS);
    pingTimer.unref();

    const cleanup = () => {
      clearInterval(pingTimer);
      unsubscribe();
      sseClients.delete(cleanup);
      if (!res.writableEnded && !res.destroyed) {
        try { res.end(); } catch {}
      }
    };
    sseClients.add(cleanup);
    req.on('close', cleanup);
    res.on('close', cleanup);
    await pump();
  }

  async function patchCustomerCard(user, rawId, patch) {
    const id = String(rawId || '').trim();
    if (!id) throw problem('invalid-request');
    const VALID_SHIPPING = new Set(['pending', 'shipped', 'delivered', 'problem']);
    const maxRetries = 2;
    const wantDeleteMsgs = Array.isArray(patch.deleteMessageIds) && patch.deleteMessageIds.length > 0;
    const deleteIdSet = wantDeleteMsgs
      ? new Set(patch.deleteMessageIds.slice(0, 50).map(x => String(x || '').trim()).filter(Boolean))
      : null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const wantEnsureTags = Array.isArray(patch.ensureTags) && patch.ensureTags.length > 0;
      const wantEnsureGroups = Array.isArray(patch.ensureChatGroups) && patch.ensureChatGroups.length > 0;
      const readKeys = ['customers', 'tasks', 'activities'];
      if (wantDeleteMsgs) readKeys.push('messages');
      if (wantEnsureTags) readKeys.push('tags', 'tagGroups');
      if (wantEnsureGroups) readKeys.push('chatGroups');
      const snap = await site.readDocInternal(readKeys);
      const baseVersion = Number(snap?.version || 0);
      const customers = Array.isArray(snap?.data?.customers) ? snap.data.customers : [];
      const messagesMap = snap?.data?.messages && typeof snap.data.messages === 'object' ? snap.data.messages : {};
      const tasks = Array.isArray(snap?.data?.tasks) ? [...snap.data.tasks] : [];
      const activitiesMap = snap?.data?.activities && typeof snap.data.activities === 'object' ? snap.data.activities : {};
      const existing = customers.find(c => c && (String(c.id) === id || String(c.waChat || '') === id));
      if (!existing) throw problem('not-found');
      const updated = { ...existing };
      const nowIso = new Date(now()).toISOString();
      const actorName = String(user.name || user.username || siteId);

      if (patch.name !== undefined) {
        const cleanName = String(patch.name || '').trim().slice(0, 120);
        if (!cleanName) throw problem('invalid-request');
        updated.name = cleanName;
      }
      if (patch.notes !== undefined) updated.notes = String(patch.notes || '').slice(0, 4000);
      if (patch.tags !== undefined) {
        if (!Array.isArray(patch.tags) || patch.tags.length > 30) throw problem('invalid-request');
        updated.tags = [...new Set(patch.tags.map(t => String(t || '').trim().slice(0, 40)).filter(Boolean))];
      }
      if (patch.groups !== undefined) {
        if (!Array.isArray(patch.groups) || patch.groups.length > 20) throw problem('invalid-request');
        updated.groups = [...new Set(patch.groups.map(g => String(g || '').trim().slice(0, 40)).filter(Boolean))];
      }
      if (patch.star !== undefined) updated.star = Boolean(patch.star);
      if (patch.pinned !== undefined) updated.pinned = Boolean(patch.pinned);
      if (patch.archived !== undefined) updated.archived = Boolean(patch.archived);
      if (patch.blocked !== undefined) updated.blocked = Boolean(patch.blocked);
      let patchedUnreadValue = null;
      if (patch.unread !== undefined) {
        patchedUnreadValue = typeof patch.unread === 'boolean'
          ? (patch.unread ? 1 : 0)
          : Math.max(0, Math.trunc(Number(patch.unread) || 0));
        updated.unread = patchedUnreadValue;
      }
      if (patch.language !== undefined) updated.language = String(patch.language || '').trim().slice(0, 60);
      if (patch.country !== undefined) updated.country = String(patch.country || '').trim().slice(0, 60);
      if (patch.source !== undefined) updated.source = String(patch.source || '').trim().slice(0, 60);
      if (patch.campaign !== undefined) updated.campaign = String(patch.campaign || '').trim().slice(0, 120);
      if (patch.aiPersona !== undefined) updated.aiPersona = String(patch.aiPersona || '').trim().slice(0, 80);
      if (patch.tier !== undefined) {
        const tier = String(patch.tier || '').trim().toUpperCase();
        if (!TIERS.has(tier)) throw problem('invalid-request');
        updated.tier = tier;
      }
      if (patch.status !== undefined) {
        const st = String(patch.status || '').trim().toLowerCase();
        if (!CUSTOMER_STATUSES.has(st)) throw problem('invalid-request');
        updated.status = st;
        updated.customerStatus = st;
      }

      const pendingActivities = [];
      const pushAct = (category, text) => {
        const clean = String(text || '').trim().slice(0, 300);
        if (!clean) return;
        pendingActivities.push({
          id: `act_${now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
          category: String(category || 'profile').slice(0, 32),
          text: clean,
          by: actorName,
          createdAt: nowIso,
        });
      };

      let tasksChanged = false;
      const isThisCustomerTask = t => t && String(t.customerId || t.customer) === String(updated.id);

      if (patch.addTask && typeof patch.addTask === 'object') {
        const title = String(patch.addTask.title || '').trim().slice(0, 200);
        const due = String(patch.addTask.due || '').trim().slice(0, 40);
        if (!title) throw problem('invalid-request');
        const newTask = {
          id: `t_${now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
          customer: updated.id,
          customerId: updated.id,
          title,
          due: due || new Date(now() + 24 * 3600 * 1000).toISOString().slice(0, 10),
          priority: patch.addTask.priority === 'high' ? 'high' : 'normal',
          done: false,
          createdAt: nowIso,
        };
        tasks.unshift(newTask);
        updated.followup = newTask.due;
        if (updated.engagement === 'closed') {
          updated.engagement = 'open';
          updated.closedReason = '';
          updated.closedAt = '';
        }
        tasksChanged = true;
        pushAct('followup', `设置跟进计划：${newTask.title}`);
      }
      if (patch.toggleTaskId) {
        const tid = String(patch.toggleTaskId).trim();
        const found = tasks.find(t => isThisCustomerTask(t) && String(t.id) === tid);
        if (!found) throw problem('not-found');
        found.done = !found.done;
        found.completedAt = found.done ? nowIso : null;
        tasksChanged = true;
      }
      if (patch.postponeTaskId && patch.postponeDue) {
        const tid = String(patch.postponeTaskId).trim();
        const due = String(patch.postponeDue).trim().slice(0, 40);
        const found = tasks.find(t => isThisCustomerTask(t) && String(t.id) === tid);
        if (!found) throw problem('not-found');
        found.due = due;
        updated.followup = due;
        tasksChanged = true;
        pushAct('followup', `顺延跟进时间至 ${due}`);
      }
      if (patch.completeTaskId) {
        const tid = String(patch.completeTaskId).trim();
        const found = tasks.find(t => isThisCustomerTask(t) && String(t.id) === tid);
        if (!found) throw problem('not-found');
        found.done = true;
        found.outcome = String(patch.outcome || '').trim().slice(0, 200);
        found.completedAt = nowIso;
        tasksChanged = true;
        pushAct('followup', `完成跟进：${found.title}${found.outcome ? `（${found.outcome}）` : ''}`);
        if (patch.nextTask && typeof patch.nextTask === 'object') {
          const ntTitle = String(patch.nextTask.title || '').trim().slice(0, 200);
          const ntDue = String(patch.nextTask.due || '').trim().slice(0, 40);
          if (ntTitle) {
            const nt = {
              id: `t_${now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
              customer: updated.id,
              customerId: updated.id,
              title: ntTitle,
              due: ntDue || new Date(now() + 24 * 3600 * 1000).toISOString().slice(0, 10),
              priority: patch.nextTask.priority === 'high' ? 'high' : 'normal',
              done: false,
              createdAt: nowIso,
            };
            tasks.unshift(nt);
            updated.followup = nt.due;
            pushAct('followup', `衔接下次跟进：${nt.title}`);
          }
        }
      }
      if (patch.closeEngagement && typeof patch.closeEngagement === 'object') {
        const reason = String(patch.closeEngagement.reason || '').trim().slice(0, 120) || '结束跟进';
        updated.engagement = 'closed';
        updated.closedReason = reason;
        updated.closedAt = nowIso;
        updated.followup = null;
        for (let i = tasks.length - 1; i >= 0; i--) {
          if (isThisCustomerTask(tasks[i]) && !tasks[i].done) {
            tasks.splice(i, 1);
            tasksChanged = true;
          }
        }
        const syncSt = String(patch.closeEngagement.syncStatus || '').trim().toLowerCase();
        if (syncSt === 'converted' || syncSt === 'abandoned') {
          updated.status = syncSt;
          updated.customerStatus = syncSt;
        }
        pushAct('followup', `结束跟进（原因：${reason}）`);
      }
      if (patch.reopenEngagement === true) {
        updated.engagement = 'open';
        updated.closedReason = '';
        updated.closedAt = '';
        updated.reactivatedCount = Math.max(0, Math.trunc(Number(updated.reactivatedCount) || 0)) + 1;
        pushAct('followup', '重新开启客户跟进');
      }
      if (patch.ackRecontact === true) {
        updated.recontactAckAt = now();
        updated.ackAt = now();
        pushAct('followup', '标记无需回复 / 已处理复联');
      }

      if (patch.orderOp && typeof patch.orderOp === 'object') {
        const op = patch.orderOp;
        const orders = Array.isArray(updated.orders) ? updated.orders.map(o => ({ ...o, history: Array.isArray(o.history) ? [...o.history] : [] })) : [];
        if (op.action === 'add') {
          const num = String(op.number || '').trim().slice(0, 60);
          if (!num) throw problem('invalid-request');
          const placed = String(op.placedAt || nowIso).slice(0, 40);
          const newOrd = {
            id: `ord_${now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
            number: num,
            placedAt: placed,
            shipping: 'pending',
            history: [{ shipping: 'pending', at: placed }],
            store: String(op.store || '').trim().slice(0, 80),
            amount: String(op.amount ?? '').trim().slice(0, 32),
            currency: String(op.currency || 'USD').trim().slice(0, 12) || 'USD',
            isAbandoned: false,
          };
          orders.unshift(newOrd);
          updated.orders = orders;
          pushAct('order', `登记订单 ${num}`);
        } else if (op.orderId) {
          const idx = orders.findIndex(o => String(o.id) === String(op.orderId));
          if (idx < 0) throw problem('not-found');
          const ord = orders[idx];
          if (op.action === 'advance') {
            const next = ord.shipping === 'pending' ? 'shipped' : (ord.shipping === 'shipped' ? 'delivered' : null);
            if (next) {
              ord.shipping = next;
              ord.history.push({ shipping: next, at: nowIso });
              pushAct('order', `订单 ${ord.number} 推进至 ${next}`);
            }
          } else if (op.action === 'problem') {
            ord.shipping = 'problem';
            ord.history.push({ shipping: 'problem', at: nowIso });
            pushAct('order', `订单 ${ord.number} 标记异常`);
          } else if (op.action === 'undo') {
            if (ord.history.length > 1) {
              ord.history.pop();
              const prev = ord.history[ord.history.length - 1];
              ord.shipping = VALID_SHIPPING.has(prev?.shipping) ? prev.shipping : 'pending';
              pushAct('order', `撤回订单 ${ord.number} 上一步状态`);
            }
          } else if (op.action === 'delete') {
            const removed = orders.splice(idx, 1)[0];
            pushAct('order', `删除订单 ${removed.number}`);
          } else {
            throw problem('invalid-request');
          }
          updated.orders = orders;
        } else {
          throw problem('invalid-request');
        }
      }

      if (patch.activityText) {
        pushAct(patch.activityCategory || 'profile', patch.activityText);
      }

      updated.updatedAt = nowIso;
      const setPayload = { [`customers/${updated.id}`]: updated };
      if (deleteIdSet && deleteIdSet.size > 0) {
        const curMsgs = Array.isArray(messagesMap[updated.id]) ? messagesMap[updated.id] : [];
        const nextMsgs = curMsgs.filter(m => {
          if (!m || typeof m !== 'object') return false;
          if (m.type === 'handoff' || m.side === 'sys') return true;
          const mid = String(m.id || '');
          const mwa = String(m.wa || m.waId || '');
          return !(deleteIdSet.has(mid) || (mwa && deleteIdSet.has(mwa)));
        });
        if (nextMsgs.length !== curMsgs.length) {
          setPayload[`messages/${updated.id}`] = nextMsgs;
          let lastReal = null;
          for (let i = nextMsgs.length - 1; i >= 0; i--) {
            const x = nextMsgs[i];
            if (x && x.type !== 'handoff' && x.side !== 'sys') { lastReal = x; break; }
          }
          if (lastReal) {
            updated.preview = String(lastReal.text ?? lastReal.body ?? lastReal.caption ?? '').slice(0, 120) || (lastReal.media || lastReal.file ? '[媒体消息]' : '');
            updated.lastAt = parseStampMs(lastReal.at || lastReal.ts || lastReal.timestamp) || updated.lastAt || 0;
          } else {
            updated.preview = '';
          }
          setPayload[`customers/${updated.id}`] = updated;
        }
      }
      if (tasksChanged) setPayload.tasks = tasks;
      if (pendingActivities.length) {
        const existingActs = Array.isArray(activitiesMap[updated.id]) ? activitiesMap[updated.id] : [];
        setPayload[`activities/${updated.id}`] = [...pendingActivities, ...existingActs].slice(0, 80);
      }
      if (wantEnsureTags) {
        const curTags = Array.isArray(snap?.data?.tags) ? [...snap.data.tags] : [];
        const curTagGroups = Array.isArray(snap?.data?.tagGroups) ? [...snap.data.tagGroups] : [];
        let tagsDirty = false;
        let tagGroupsDirty = false;
        let privGroup = curTagGroups.find(g => g && g.id && (g.scope === 'private' || !g.shared));
        for (const et of patch.ensureTags.slice(0, 30)) {
          if (!et || typeof et !== 'object' || et.shared) continue;
          const etId = String(et.id || '').trim().slice(0, 48);
          const etName = String(et.name || '').trim().slice(0, 40);
          if (!etId || !etName) continue;
          if (curTags.some(t => String(t?.id) === etId)) continue;
          if (!privGroup) {
            privGroup = {
              id: `g_${now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
              name: String(et.groupName || '我的标签').trim().slice(0, 40) || '我的标签',
              owner: siteId,
              scope: 'private',
            };
            curTagGroups.push(privGroup);
            tagGroupsDirty = true;
          }
          curTags.push({
            id: etId,
            name: etName,
            color: String(et.color || 'blue').slice(0, 20),
            group: String(privGroup.id),
            groupName: String(privGroup.name || '我的标签'),
            shared: false,
          });
          tagsDirty = true;
        }
        if (tagGroupsDirty) setPayload.tagGroups = curTagGroups;
        if (tagsDirty) setPayload.tags = curTags;
      }
      if (wantEnsureGroups) {
        const curGroups = Array.isArray(snap?.data?.chatGroups) ? [...snap.data.chatGroups] : [];
        let groupsDirty = false;
        for (const eg of patch.ensureChatGroups.slice(0, 20)) {
          if (!eg || typeof eg !== 'object') continue;
          const egId = String(eg.id || '').trim().slice(0, 48);
          const egName = String(eg.name || '').trim().slice(0, 40);
          if (!egId || !egName) continue;
          if (curGroups.some(g => String(g?.id) === egId)) continue;
          curGroups.push({ id: egId, name: egName, color: String(eg.color || 'blue').slice(0, 20) });
          groupsDirty = true;
        }
        if (groupsDirty) setPayload.chatGroups = curGroups;
      }

      try {
        const saved = await site.writeDocInternal({ baseVersion, set: setPayload, by: user.username });
        if (patchedUnreadValue !== null && waLink?.store && typeof waLink.store.setChatUnread === 'function' && updated.account && updated.waChat) {
          try {
            await waLink.store.setChatUnread(updated.account, updated.waChat, patchedUnreadValue);
            if (typeof waLink.recordReadOverride === 'function') {
              waLink.recordReadOverride(updated.account, updated.waChat, patchedUnreadValue, await waLink.store.lastEvent());
            }
          } catch {}
        }
        syncSiteCustomers({ dir, siteId, customers: [updated], actorName });
        const customerTasks = tasks.filter(isThisCustomerTask);
        return { version: saved.version, customer: updated, tasks: customerTasks, orders: updated.orders || [] };
      } catch (err) {
        if (err?.code === 'version-conflict' && attempt < maxRetries) continue;
        throw err;
      }
    }
    throw problem('version-conflict');
  }

  async function createCustomerRecord(user, body) {
    const rawPhone = String(body.phone || '').trim();
    const digits = rawPhone.replace(/\D+/g, '');
    if (digits.length < 7 || digits.length > 16) throw problem('invalid-request');
    const cleanName = String(body.name || rawPhone).trim().slice(0, 120) || rawPhone;
    const waChat = String(body.waChat || `${digits}@c.us`).trim();
    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();
    const actorName = String(user.name || user.username || siteId);

    for (let attempt = 0; attempt <= 2; attempt++) {
      const snap = await site.readDocInternal(['customers', 'accounts']);
      const baseVersion = Number(snap?.version || 0);
      const customers = Array.isArray(snap?.data?.customers) ? snap.data.customers : [];
      const accounts = Array.isArray(snap?.data?.accounts) ? snap.data.accounts : [];
      const existing = customers.find(c => c && (String(c.waChat || '') === waChat || String(c.phone || '').replace(/\D+/g, '') === digits));
      if (existing) {
        return { version: baseVersion, created: false, customer: existing };
      }
      const cid = `cmob_${nowMs.toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
      const account = String(body.account || accounts[0]?.id || '').trim();
      const source = String(body.source || '广告投流').trim().slice(0, 60);
      const language = String(body.language || '').trim().slice(0, 60);
      const country = String(body.country || '').trim().slice(0, 60);
      const notes = String(body.notes || '').trim().slice(0, 2000);
      const rec = {
        id: cid,
        name: cleanName,
        phone: rawPhone.startsWith('+') ? rawPhone : `+${digits}`,
        waChat,
        account,
        tier: 'D',
        status: 'organic',
        customerStatus: 'organic',
        engagement: 'open',
        source,
        language,
        country,
        notes,
        tags: [],
        groups: [],
        orders: [],
        unread: 0,
        pinned: false,
        star: false,
        archived: false,
        blocked: false,
        lastAt: nowMs,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const act = {
        id: `act_${nowMs.toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
        category: 'profile',
        text: `移动端新建客户档案（来源：${source}）`,
        by: actorName,
        createdAt: nowIso,
      };
      try {
        const saved = await site.writeDocInternal({
          baseVersion,
          set: { [`customers/${cid}`]: rec, [`activities/${cid}`]: [act] },
          by: user.username,
        });
        syncSiteCustomers({ dir, siteId, customers: [rec], actorName });
        return { version: saved.version, created: true, customer: rec };
      } catch (err) {
        if (err?.code === 'version-conflict' && attempt < 2) continue;
        throw err;
      }
    }
    throw problem('version-conflict');
  }

  async function readWorkspaceMeta() {
    const snap = await site.readDocInternal(['customers', 'tasks', 'tags', 'tagGroups', 'chatGroups', 'ai', 'accounts', 'activities']);
    const d = snap?.data || {};
    const tags = normalizeWorkspaceTags(d);
    const chatGroups = (Array.isArray(d.chatGroups) ? d.chatGroups : [])
      .filter(g => g && g.id && g.name)
      .map(g => ({ id: String(g.id), name: String(g.name), color: String(g.color || 'blue') }));
    const customers = Array.isArray(d.customers) ? d.customers : [];
    const nameByCid = new Map(customers.filter(c => c?.id).map(c => [String(c.id), String(c.name || c.phone || c.id)]));

    const tasksByCustomer = {};
    for (const t of (Array.isArray(d.tasks) ? d.tasks : [])) {
      if (!t || typeof t !== 'object') continue;
      const cid = String(t.customerId || t.customer || '').trim();
      if (!cid) continue;
      if (!tasksByCustomer[cid]) tasksByCustomer[cid] = [];
      tasksByCustomer[cid].push({
        id: String(t.id || ''),
        customerId: cid,
        title: String(t.title || t.note || '客户跟进'),
        due: String(t.due || t.dueAt || ''),
        done: Boolean(t.done),
        priority: t.priority === 'high' ? 'high' : 'normal',
        outcome: String(t.outcome || ''),
        completedAt: String(t.completedAt || ''),
      });
    }

    const VALID_SHIPPING = new Set(['pending', 'shipped', 'delivered', 'problem']);
    const ordersByCustomer = {};
    for (const c of customers) {
      if (!c?.id || !Array.isArray(c.orders) || !c.orders.length) continue;
      ordersByCustomer[String(c.id)] = c.orders.map((o, idx) => {
        const sh = VALID_SHIPPING.has(String(o.shipping || '')) ? String(o.shipping) : 'pending';
        const placedAt = String(o.placedAt || o.createdAt || '');
        const hist = Array.isArray(o.history) && o.history.length
          ? o.history.map(h => ({ shipping: VALID_SHIPPING.has(String(h.shipping || '')) ? String(h.shipping) : sh, at: String(h.at || placedAt) }))
          : [{ shipping: sh, at: placedAt }];
        return {
          id: String(o.id || `ord_${c.id}_${idx}`),
          number: String(o.number || `#ORD-${idx + 1}`),
          placedAt,
          shipping: sh,
          history: hist,
          store: String(o.store || ''),
          amount: String(o.amount ?? ''),
          currency: String(o.currency || 'USD'),
          isAbandoned: Boolean(o.isAbandoned || o.kind === 'abandoned'),
        };
      });
    }

    const activitiesByCustomer = {};
    const actMap = d.activities && typeof d.activities === 'object' ? d.activities : {};
    for (const [cid, arr] of Object.entries(actMap)) {
      if (!Array.isArray(arr) || !arr.length) continue;
      activitiesByCustomer[cid] = arr.slice(0, 30).map((a, idx) => ({
        id: String(a.id || `act_${cid}_${idx}`),
        customerId: cid,
        customerName: nameByCid.get(cid) || cid,
        category: String(a.category || 'profile'),
        text: String(a.text || ''),
        by: String(a.by || siteId),
        createdAt: String(a.createdAt || ''),
      }));
    }

    const ai = d.ai && typeof d.ai === 'object' ? d.ai : {};
    const rawAccounts = Array.isArray(d.accounts) ? d.accounts : [];
    const accounts = rawAccounts
      .filter(a => a && a.id)
      .map(a => ({
        site: siteId,
        account: String(a.id),
        name: String(a.name || a.number || a.phone || a.id),
        phone: String(a.number || a.phone || ''),
        state: String(a.linkState || a.state || 'offline'),
        restricted: Boolean(a.restricted),
      }));
    const notesByChat = {};
    const countryByChat = {};
    for (const c of customers) {
      if (!c) continue;
      const key = String(c.waChat || c.chatId || c.id || '').trim();
      if (!key) continue;
      if (typeof c.notes === 'string' && c.notes.trim()) notesByChat[key] = c.notes;
      if (typeof c.country === 'string' && c.country.trim()) countryByChat[key] = c.country;
    }
    const defaultRep = String(ai.repName || '');
    const repNamesByAccount = {};
    for (const a of rawAccounts) {
      if (!a?.id) continue;
      const mapped = (ai.repNames && ai.repNames[a.id]) || defaultRep;
      if (mapped) repNamesByAccount[String(a.id)] = String(mapped);
    }
    const personas = Array.isArray(ai.personas)
      ? ai.personas.filter(p => p && p.id && p.name).map(p => ({
          id: String(p.id),
          name: String(p.name),
          summary: String(p.summary || ''),
          text: String(p.text || p.prompt || ''),
        }))
      : [];

    return {
      site: siteId,
      docVersion: Number(snap?.version || 0),
      accounts,
      tags,
      chatGroups,
      tasksByCustomer,
      ordersByCustomer,
      activitiesByCustomer,
      notesByChat,
      countryByChat,
      personas,
      defaultPersonaId: String(ai.defaultPersona || ''),
      repNamesByAccount,
    };
  }

  async function updateWorkspaceMeta(user, body) {
    for (let attempt = 0; attempt <= 2; attempt++) {
      const snap = await site.readDocInternal(['tags', 'tagGroups', 'chatGroups', 'ai']);
      const baseVersion = Number(snap?.version || 0);
      const d = snap?.data || {};
      const setPayload = {};
      let createdTag = null;
      let createdChatGroup = null;

      if (body.createTag && typeof body.createTag === 'object') {
        const name = String(body.createTag.name || '').trim().slice(0, 40);
        if (!name) throw problem('invalid-request');
        const tags = Array.isArray(d.tags) ? [...d.tags] : [];
        const existing = tags.find(t => String(t?.name || '').toLowerCase() === name.toLowerCase());
        if (existing) {
          createdTag = existing;
        } else {
          // Align with PC Web (fidelity-ui.js) which groups private tags by `tag.group === group.id`
          const tagGroups = Array.isArray(d.tagGroups) ? [...d.tagGroups] : [];
          const preferredGroupName = String(body.createTag.groupName || '我的标签').trim().slice(0, 40) || '我的标签';
          let privGroup = tagGroups.find(g => g && g.id && (g.scope === 'private' || !g.shared));
          if (!privGroup) {
            privGroup = {
              id: `g_${now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
              name: preferredGroupName,
              owner: siteId,
              scope: 'private',
            };
            tagGroups.push(privGroup);
            setPayload.tagGroups = tagGroups;
          }
          const rawClientId = String(body.createTag.id || '').trim();
          const tagId = /^tag[a-z0-9_-]{3,40}$/i.test(rawClientId) && !tags.some(t => String(t?.id) === rawClientId)
            ? rawClientId
            : `tag_${now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
          createdTag = {
            id: tagId,
            name,
            color: String(body.createTag.color || 'blue').slice(0, 20),
            group: String(privGroup.id),
            groupName: String(privGroup.name || preferredGroupName),
            shared: false,
          };
          tags.push(createdTag);
        }
        setPayload.tags = tags;
      }
      if (body.deleteTagId) {
        const tid = String(body.deleteTagId).trim();
        const tags = (Array.isArray(d.tags) ? d.tags : []).filter(t => String(t?.id) !== tid);
        setPayload.tags = tags;
      }
      if (body.createChatGroup && typeof body.createChatGroup === 'object') {
        const name = String(body.createChatGroup.name || '').trim().slice(0, 40);
        if (!name) throw problem('invalid-request');
        const groups = Array.isArray(d.chatGroups) ? [...d.chatGroups] : [];
        const existingGrp = groups.find(g => String(g?.name || '').toLowerCase() === name.toLowerCase());
        if (existingGrp) {
          createdChatGroup = existingGrp;
        } else {
          const rawGrpId = String(body.createChatGroup.id || '').trim();
          const grpId = /^cg_[a-z0-9_-]{3,40}$/i.test(rawGrpId) && !groups.some(g => String(g?.id) === rawGrpId)
            ? rawGrpId
            : `cg_${now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
          createdChatGroup = {
            id: grpId,
            name,
            color: String(body.createChatGroup.color || 'blue').slice(0, 20),
          };
          groups.push(createdChatGroup);
        }
        setPayload.chatGroups = groups;
      }
      if (body.deleteChatGroupId) {
        const gid = String(body.deleteChatGroupId).trim();
        const groups = (Array.isArray(d.chatGroups) ? d.chatGroups : []).filter(g => String(g?.id) !== gid);
        setPayload.chatGroups = groups;
      }
      if (body.setRepName && typeof body.setRepName === 'object') {
        const acc = String(body.setRepName.account || '').trim();
        if (!acc) throw problem('invalid-request');
        const ai = d.ai && typeof d.ai === 'object' ? { ...d.ai } : {};
        const repNames = ai.repNames && typeof ai.repNames === 'object' ? { ...ai.repNames } : {};
        const cleanRep = String(body.setRepName.repName || '').trim().slice(0, 60);
        if (cleanRep) repNames[acc] = cleanRep;
        else delete repNames[acc];
        ai.repNames = repNames;
        setPayload.ai = ai;
      }
      if (body.defaultPersonaId !== undefined) {
        const ai = setPayload.ai || (d.ai && typeof d.ai === 'object' ? { ...d.ai } : {});
        ai.defaultPersona = String(body.defaultPersonaId || '').trim().slice(0, 80);
        setPayload.ai = ai;
      }

      if (!Object.keys(setPayload).length) throw problem('invalid-request');
      try {
        const saved = await site.writeDocInternal({ baseVersion, set: setPayload, by: user.username });
        return { version: saved.version, ok: true, createdTag, createdChatGroup };
      } catch (err) {
        if (err?.code === 'version-conflict' && attempt < 2) continue;
        throw err;
      }
    }
    throw problem('version-conflict');
  }

  async function handle(req, res, pathname) {
    try {
      const url = new URL(req.url, 'http://localhost');

      // 1b. HMAC-signed ephemeral avatar stream for iOS NotificationServiceExtension (zero session token in APNs)
      if (pathname === '/api/mobile/push/avatar') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' });
        if (!apnsPush || typeof apnsPush.verifyAvatarToken !== 'function') {
          return sendJson(res, 503, { error: 'not-enabled' });
        }
        const tok = url.searchParams.get('t') || '';
        const verified = apnsPush.verifyAvatarToken(tok);
        if (!verified) return sendJson(res, 403, { error: 'invalid-or-expired-token' });
        const blob = avatarVault.readAvatarBlobBySha(dir, verified.sha);
        if (!blob) return sendJson(res, 404, { error: 'not-found' });
        res.writeHead(200, {
          'Content-Type': blob.mime,
          'Content-Length': blob.bytes.length,
          'Cache-Control': 'private, max-age=600',
          ...SEC_HEADERS,
        });
        return res.end(blob.bytes);
      }

      // 1. Public mobile app version & 11:00-13:00 windowed forced-upgrade check
      if (pathname === '/api/mobile/version') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' });
        const platform = url.searchParams.get('platform') || 'ios';
        const current = url.searchParams.get('current') || '';
        const currentBuild = Number.parseInt(url.searchParams.get('build') || '0', 10) || 0;
        const info = readVersionManifest(dir, platform);
        const nowMs = now();
        const isBehindVersion = Boolean(current && compareSemver(current, info.latestVersion) < 0);
        const isBehindBuild = Boolean(currentBuild > 0 && info.buildNumber > 0 && currentBuild < info.buildNumber);
        const updateAvailable = isBehindVersion || isBehindBuild;
        const needsForceVersion = Boolean(current && compareSemver(current, info.minSupportedVersion) < 0);
        const needsForceBuild = Boolean(currentBuild > 0 && info.minSupportedBuild > 0 && currentBuild < info.minSupportedBuild);
        const forceEligible = needsForceVersion || needsForceBuild;
        const hasWindow = Boolean(parseWindowMinutes(info.forceWindowStart) !== null && parseWindowMinutes(info.forceWindowEnd) !== null);
        const inForceWindow = hasWindow
          ? isWithinForceUpdateWindow({
              nowMs,
              startHHMM: info.forceWindowStart,
              endHHMM: info.forceWindowEnd,
              tzOffsetMinutes: info.forceWindowTzOffsetMinutes,
            })
          : true;
        const forceUpdate = Boolean(forceEligible && inForceWindow);
        const forceUpdatePending = Boolean(forceEligible && !inForceWindow);
        const forceWindowLabel = hasWindow ? `${info.forceWindowStart}–${info.forceWindowEnd}` : '';
        return sendJson(res, 200, {
          ...info,
          forceUpdate,
          forceUpdatePending,
          updateAvailable,
          inForceWindow,
          forceWindowLabel,
          serverTimeMs: nowMs,
        });
      }

      // 1b. Authenticated CI/CD version publish endpoint (invoked only after ASC confirms build is VALID)
      if (pathname === '/api/mobile/version/publish') {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' });
        const expectedSecret = readPublishSecret(dir);
        if (!expectedSecret) return sendJson(res, 503, { error: 'publish-not-configured' });
        const authHeader = String(req.headers.authorization || '').trim();
        const provided = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
        if (!constantTimeTokenMatch(provided, expectedSecret)) {
          return sendJson(res, 401, { error: 'unauthorized' });
        }
        const body = await readJson(req, 32 * 1024);
        const platform = body.platform === 'android' ? 'android' : 'ios';
        const buildNumber = Number.parseInt(String(body.buildNumber || 0), 10);
        if (!Number.isInteger(buildNumber) || buildNumber < 1) {
          throw problem('invalid-request');
        }
        const hasExistingManifest = fs.existsSync(path.join(dir, 'mobile-version.json'));
        const prevManifest = readVersionManifest(dir, platform);
        const startStr = body.forceAllDay === true
          ? ''
          : (body.forceWindowStart !== undefined ? String(body.forceWindowStart).trim() : '');
        const endStr = body.forceAllDay === true
          ? ''
          : (body.forceWindowEnd !== undefined ? String(body.forceWindowEnd).trim() : '');
        if ((startStr || endStr) && (parseWindowMinutes(startStr) === null || parseWindowMinutes(endStr) === null)) {
          throw problem('invalid-request');
        }
        const manifest = writeVersionManifest(dir, platform, {
          latestVersion: body.latestVersion || '0.1.0',
          minSupportedVersion: body.minSupportedVersion || body.latestVersion || '0.1.0',
          buildNumber,
          minSupportedBuild: body.minSupportedBuild !== undefined ? body.minSupportedBuild : buildNumber,
          forceWindowStart: startStr,
          forceWindowEnd: endStr,
          forceWindowTzOffsetMinutes: body.forceWindowTzOffsetMinutes !== undefined ? body.forceWindowTzOffsetMinutes : 480,
          releaseNotes: body.releaseNotes,
          installUrl: body.installUrl,
        }, now());
        const windowDesc = manifest.forceWindowStart && manifest.forceWindowEnd
          ? `${manifest.forceWindowStart}-${manifest.forceWindowEnd}`
          : 'all-day';
        let push = { attempted: 0, sent: 0, skipped: 'not-triggered' };
        const shouldNotify = platform === 'ios'
          && body.notifyDevices !== false
          && (!hasExistingManifest || buildNumber > prevManifest.buildNumber || body.forceNotify === true);
        if (shouldNotify && apnsPush && typeof apnsPush.notifyAppUpdate === 'function') {
          try {
            push = await apnsPush.notifyAppUpdate({
              latestVersion: manifest.latestVersion,
              buildNumber: manifest.buildNumber,
              releaseNotes: manifest.releaseNotes,
              installUrl: manifest.installUrl,
              forceUpdate: !manifest.forceWindowStart && !manifest.forceWindowEnd,
            });
          } catch (err) {
            push = { attempted: 0, sent: 0, error: err?.code || err?.message || 'push-failed' };
          }
        }
        console.log(`mobile version published platform=${manifest.platform} ver=${manifest.latestVersion} build=${manifest.buildNumber} minBuild=${manifest.minSupportedBuild} window=${windowDesc} pushSent=${push.sent || 0}/${push.attempted || 0}`);
        return sendJson(res, 200, { ok: true, manifest, push: { attempted: push.attempted || 0, sent: push.sent || 0, ...(push.skipped ? { skipped: push.skipped } : {}) } });
      }

      // 2. Native mobile Bearer Token authentication
      if (pathname === '/api/mobile/auth/login') {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' });
        if (!site) throw problem('not-enabled');
        const body = await readJson(req);
        if (typeof body.username !== 'string' || typeof body.password !== 'string' || !body.username.trim() || !body.password) {
          throw problem('invalid-request');
        }
        const { token, user } = await site.auth.signIn(body.username, body.password);
        if (user.role === 'tech') {
          site.auth.signOut(token);
          throw problem('forbidden');
        }
        if (user.mustChangePassword) {
          site.auth.signOut(token);
          throw problem('password-change-required');
        }
        const sites = userAllowedSites(user);
        console.log(`mobile login ok user=${user.username} role=${user.role} site=${user.site || '-'} sites=${sites.length}`);
        return sendJson(res, 200, {
          token,
          tokenType: 'Bearer',
          expiresInSeconds: 30 * 24 * 60 * 60,
          user,
          site: user.site || 'master',
          sites,
          extraSites: user.extraSites || [],
          apnsConfigured: Boolean(apnsPush?.isConfigured?.()),
        });
      }

      if (pathname === '/api/mobile/auth/logout') {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' });
        const user = requireSignedInAny(req);
        const body = await readJson(req);
        const tok = extractBearer(req);
        if (body.deviceToken && apnsPush) {
          try { apnsPush.unregisterDevice({ deviceToken: body.deviceToken, userId: user.id }); } catch {}
        }
        if (tok) site.auth.signOut(tok);
        console.log(`mobile logout ok user=${user.username}`);
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === '/api/mobile/auth/me') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' });
        const user = requireSignedInAny(req);
        const sites = userAllowedSites(user);
        return sendJson(res, 200, {
          user,
          site: user.site || 'master',
          sites,
          extraSites: user.extraSites || [],
          apnsConfigured: Boolean(apnsPush?.isConfigured?.()),
          devices: apnsPush ? apnsPush.listDevicesForUser(user.id) : [],
        });
      }

      // 2b. Master-side Multi-Sub-Site Aggregation APIs (logical merge over physically isolated sub-sites)
      if (pathname === '/api/mobile/multi/stream') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' });
        return await handleMultiSseStream(req, res, url);
      }

      if (pathname === '/api/mobile/multi/chats') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' });
        const user = requireMultiUser(req);
        const token = extractBearer(req);
        const tab = String(url.searchParams.get('tab') || 'all').toLowerCase();
        const q = String(url.searchParams.get('q') || '').trim();
        const limit = Math.max(1, Math.min(1500, Number(url.searchParams.get('limit') || 500) || 500));
        const filterSite = String(url.searchParams.get('site') || '').trim().toLowerCase();
        const targetSites = resolveMultiTargetSites(user, filterSite);
        const perSiteLimit = Math.min(500, Math.max(200, Math.ceil(limit / Math.max(1, targetSites.length)) + 150));
        const qs = new URLSearchParams({ tab, limit: String(perSiteLimit), ...(q ? { q } : {}) }).toString();

        const perSite = await runBounded(targetSites, 6, async sid => {
          const r = await fetchSubsiteJson(sid, `/api/mobile/chats?${qs}`, { token, timeoutMs: 12000 });
          return { sid, ...r };
        });

        let directUnreadCount = 0;
        let groupUnreadCount = 0;
        let total = 0;
        let lastEventSeqSum = 0;
        const allChats = [];
        const allAccounts = [];
        const seenAcc = new Set();
        const tagLists = [];
        const cursorsBySite = {};
        const docVersionsBySite = {};
        const siteStatuses = [];

        for (const item of perSite) {
          if (!item.ok || !item.data) {
            siteStatuses.push({ site: item.sid, ok: false, error: item.error || 'unreachable' });
            continue;
          }
          const d = item.data;
          const seq = Math.max(0, Number(d.lastEventSeq || 0));
          const dv = Math.max(0, Number(d.docVersion || 0));
          cursorsBySite[item.sid] = seq;
          docVersionsBySite[item.sid] = dv;
          lastEventSeqSum += seq;
          directUnreadCount += Math.max(0, Number(d.directUnreadCount || 0));
          groupUnreadCount += Math.max(0, Number(d.groupUnreadCount || 0));
          total += Math.max(0, Number(d.total || 0));
          const chatsArr = Array.isArray(d.chats) ? d.chats : [];
          for (const c of chatsArr) {
            allChats.push({ ...c, site: c.site || item.sid });
          }
          const accArr = Array.isArray(d.accounts) ? d.accounts : [];
          for (const a of accArr) {
            const accId = String(a.account || a.id || '');
            if (!accId) continue;
            const k = `${item.sid}::${accId}`;
            if (seenAcc.has(k)) continue;
            seenAcc.add(k);
            allAccounts.push({ ...a, site: a.site || item.sid, account: accId });
          }
          if (Array.isArray(d.tags)) tagLists.push(d.tags);
          siteStatuses.push({
            site: item.sid,
            ok: true,
            accountsCount: accArr.length,
            chatsCount: chatsArr.length,
            docVersion: dv,
            lastEventSeq: seq,
          });
        }

        allChats.sort((a, b) => {
          if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
          return (Number(b.lastMessageAt) || 0) - (Number(a.lastMessageAt) || 0);
        });
        const mergedChats = allChats.slice(0, limit);
        const mergedTags = mergeCanonicalTags(tagLists);
        return sendJson(res, 200, {
          site: user.site || targetSites[0] || 'master',
          sites: targetSites,
          tab,
          total,
          directUnreadCount,
          groupUnreadCount,
          docVersion: Object.values(docVersionsBySite).reduce((a, b) => a + b, 0),
          lastEventSeq: lastEventSeqSum,
          cursorsBySite,
          docVersionsBySite,
          accounts: allAccounts,
          tags: mergedTags,
          chats: mergedChats,
          siteStatuses,
        });
      }

      if (pathname === '/api/mobile/multi/wa-status') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' });
        const user = requireMultiUser(req);
        const token = extractBearer(req);
        const targetSites = resolveMultiTargetSites(user, url.searchParams.get('site') || '');
        const perSite = await runBounded(targetSites, 6, async sid => {
          const r = await fetchSubsiteJson(sid, '/api/wa/status', { token, timeoutMs: 10000 });
          return { sid, ...r };
        });
        const accounts = [];
        const siteStatuses = [];
        for (const item of perSite) {
          if (!item.ok || !item.data) {
            siteStatuses.push({ site: item.sid, ok: false, error: item.error || 'unreachable' });
            continue;
          }
          const list = Array.isArray(item.data.accounts) ? item.data.accounts : [];
          for (const a of list) {
            accounts.push({ ...a, site: item.sid });
          }
          siteStatuses.push({ site: item.sid, ok: true, accountsCount: list.length });
        }
        return sendJson(res, 200, { ok: true, sites: targetSites, accounts, siteStatuses });
      }

      if (pathname === '/api/mobile/multi/workspace') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' });
        const user = requireMultiUser(req);
        const token = extractBearer(req);
        const targetSites = resolveMultiTargetSites(user, url.searchParams.get('site') || '');
        const perSite = await runBounded(targetSites, 6, async sid => {
          const r = await fetchSubsiteJson(sid, '/api/mobile/workspace', { token, timeoutMs: 12000 });
          return { sid, ...r };
        });

        const primarySite = user.site || targetSites[0] || '';
        const accounts = [];
        const tagLists = [];
        const chatGroupLists = [];
        const tasksByCustomer = {};
        const ordersByCustomer = {};
        const activitiesByCustomer = {};
        const notesByChat = {};
        const countryByChat = {};
        const repNamesByAccount = {};
        const personas = [];
        const seenPersonaIds = new Set();
        let defaultPersonaId = '';
        let docVersionSum = 0;
        const siteStatuses = [];

        for (const item of perSite) {
          if (!item.ok || !item.data) {
            siteStatuses.push({ site: item.sid, ok: false, error: item.error || 'unreachable' });
            continue;
          }
          const d = item.data;
          docVersionSum += Math.max(0, Number(d.docVersion || 0));
          for (const a of (Array.isArray(d.accounts) ? d.accounts : [])) {
            accounts.push({ ...a, site: a.site || item.sid });
          }
          if (Array.isArray(d.tags)) tagLists.push(d.tags);
          if (Array.isArray(d.chatGroups)) chatGroupLists.push(d.chatGroups);
          if (item.sid === primarySite && d.defaultPersonaId) defaultPersonaId = String(d.defaultPersonaId);
          for (const p of (Array.isArray(d.personas) ? d.personas : [])) {
            if (!p?.id || seenPersonaIds.has(String(p.id))) continue;
            seenPersonaIds.add(String(p.id));
            personas.push(p);
          }
          for (const [cid, list] of Object.entries(d.tasksByCustomer || {})) {
            tasksByCustomer[`${item.sid}::${cid}`] = Array.isArray(list) ? list : [];
          }
          for (const [cid, list] of Object.entries(d.ordersByCustomer || {})) {
            ordersByCustomer[`${item.sid}::${cid}`] = Array.isArray(list) ? list : [];
          }
          for (const [cid, list] of Object.entries(d.activitiesByCustomer || {})) {
            activitiesByCustomer[`${item.sid}::${cid}`] = Array.isArray(list) ? list : [];
          }
          for (const [ck, val] of Object.entries(d.notesByChat || {})) {
            notesByChat[`${item.sid}::${ck}`] = String(val || '');
          }
          for (const [ck, val] of Object.entries(d.countryByChat || {})) {
            countryByChat[`${item.sid}::${ck}`] = String(val || '');
          }
          for (const [accId, rep] of Object.entries(d.repNamesByAccount || {})) {
            repNamesByAccount[`${item.sid}::${accId}`] = String(rep || '');
          }
          siteStatuses.push({ site: item.sid, ok: true, docVersion: Number(d.docVersion || 0) });
        }

        return sendJson(res, 200, {
          site: primarySite || 'master',
          primarySite,
          sites: targetSites,
          docVersion: docVersionSum,
          accounts,
          tags: mergeCanonicalTags(tagLists),
          chatGroups: mergeCanonicalChatGroups(chatGroupLists),
          tasksByCustomer,
          ordersByCustomer,
          activitiesByCustomer,
          notesByChat,
          countryByChat,
          personas,
          defaultPersonaId,
          repNamesByAccount,
          siteStatuses,
        });
      }

      if (pathname === '/api/mobile/multi/workspace/meta') {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' });
        const user = requireMultiUser(req);
        const token = extractBearer(req);
        const body = await readJson(req);
        const targetSites = resolveMultiTargetSites(user);
        if (!targetSites.length) throw problem('not-found');
        const primarySite = user.site && targetSites.includes(user.site) ? user.site : targetSites[0];

        // Per-account repName routes exclusively to that account's owning sub-site
        if (body.setRepName && typeof body.setRepName === 'object') {
          const owningSite = String(body.site || body.setRepName.site || primarySite).trim().toLowerCase();
          if (!targetSites.includes(owningSite)) throw problem('forbidden');
          const r = await fetchSubsiteJson(owningSite, '/api/mobile/workspace/meta', {
            method: 'POST',
            token,
            body: { setRepName: body.setRepName },
            timeoutMs: 10000,
          });
          if (!r.ok) return sendJson(res, r.status || 502, { error: r.error || 'upstream-failed' });
          return sendJson(res, 200, { ...r.data, site: owningSite });
        }

        // Canonical primary-site write first, then mirror unified tag/group/persona definitions to secondary sites
        const primaryRes = await fetchSubsiteJson(primarySite, '/api/mobile/workspace/meta', {
          method: 'POST',
          token,
          body,
          timeoutMs: 10000,
        });
        if (!primaryRes.ok) {
          return sendJson(res, primaryRes.status || 502, { error: primaryRes.error || 'upstream-failed' });
        }
        const secondarySites = targetSites.filter(s => s !== primarySite);
        const mirrorBody = { ...body };
        if (primaryRes.data?.createdTag?.id && mirrorBody.createTag) {
          mirrorBody.createTag = {
            ...mirrorBody.createTag,
            id: primaryRes.data.createdTag.id,
            name: primaryRes.data.createdTag.name,
            color: primaryRes.data.createdTag.color,
            groupName: primaryRes.data.createdTag.groupName,
          };
        }
        if (primaryRes.data?.createdChatGroup?.id && mirrorBody.createChatGroup) {
          mirrorBody.createChatGroup = {
            ...mirrorBody.createChatGroup,
            id: primaryRes.data.createdChatGroup.id,
            name: primaryRes.data.createdChatGroup.name,
            color: primaryRes.data.createdChatGroup.color,
          };
        }
        const syncedSites = [primarySite];
        const failedSites = [];
        if (secondarySites.length) {
          const mirrorResults = await runBounded(secondarySites, 6, async sid => {
            const r = await fetchSubsiteJson(sid, '/api/mobile/workspace/meta', {
              method: 'POST',
              token,
              body: mirrorBody,
              timeoutMs: 10000,
            });
            return { sid, ok: r.ok };
          });
          for (const mr of mirrorResults) {
            if (mr.ok) syncedSites.push(mr.sid);
            else failedSites.push(mr.sid);
          }
        }
        return sendJson(res, 200, {
          ...primaryRes.data,
          primarySite,
          syncedSites,
          failedSites,
        });
      }

      // 3. APNs Device Push Token Registration (sub-site or master)
      if (pathname === '/api/mobile/push/register') {
        const user = siteId === 'master' ? requireSignedInAny(req) : requireAgent(req);
        if (user.role === 'tech') throw problem('forbidden');
        if (!apnsPush) throw problem('not-enabled');
        const deviceSite = siteId === 'master' ? (user.site || 'master') : siteId;
        if (req.method === 'POST') {
          const body = await readJson(req);
          const result = apnsPush.registerDevice({
            deviceToken: body.deviceToken,
            userId: user.id,
            username: user.username,
            site: deviceSite,
            platform: body.platform || 'ios',
            environment: body.environment || 'production',
            bundleId: body.bundleId || '',
            deviceName: body.deviceName || '',
            appVersion: body.appVersion || '',
            mutedGroups: Boolean(body.mutedGroups),
          });
          console.log(`mobile push registered user=${user.username} site=${deviceSite} env=${result.environment}`);
          return sendJson(res, 200, { ...result, apnsConfigured: apnsPush.isConfigured() });
        }
        if (req.method === 'DELETE') {
          const body = await readJson(req);
          const token = body.deviceToken || url.searchParams.get('deviceToken') || '';
          const result = apnsPush.unregisterDevice({ deviceToken: token, userId: user.id });
          return sendJson(res, 200, result);
        }
        return sendJson(res, 405, { error: 'method-not-allowed' });
      }

      // 3b. Live Activity (ActivityKit) Push-to-Start & Update Token Registration
      if (pathname === '/api/mobile/push/live-activity') {
        const user = siteId === 'master' ? requireSignedInAny(req) : requireAgent(req);
        if (user.role === 'tech') throw problem('forbidden');
        if (!apnsPush || typeof apnsPush.registerLiveActivityToken !== 'function') throw problem('not-enabled');
        const deviceSite = siteId === 'master' ? (user.site || 'master') : siteId;
        if (req.method === 'POST') {
          const body = await readJson(req);
          const result = apnsPush.registerLiveActivityToken({
            token: body.token,
            tokenKind: body.tokenKind || 'push_to_start',
            activityId: body.activityId || '',
            userId: user.id,
            username: user.username,
            site: deviceSite,
            environment: body.environment || 'production',
            bundleId: body.bundleId || '',
          });
          console.log(`mobile liveactivity registered user=${user.username} site=${deviceSite} kind=${result.tokenKind}`);
          return sendJson(res, 200, result);
        }
        if (req.method === 'DELETE') {
          const body = await readJson(req);
          const result = apnsPush.unregisterLiveActivityToken({
            token: body.token || url.searchParams.get('token') || '',
            activityId: body.activityId || url.searchParams.get('activityId') || '',
            userId: user.id,
          });
          return sendJson(res, 200, result);
        }
        return sendJson(res, 405, { error: 'method-not-allowed' });
      }

      // 3c. Today's tenant-scoped paid sales summary (hydrates iOS Live Activity tall card)
      if (pathname === '/api/mobile/sales/today') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' });
        const user = siteId === 'master' ? requireSignedInAny(req) : requireAgent(req);
        if (user.role === 'tech') throw problem('forbidden');
        const tz = Number(url.searchParams.get('tzOffsetMinutes') || 480);
        const summary = getAgentTodaySalesSummaryFromDir({
          dir,
          user,
          tzOffsetMinutes: Number.isFinite(tz) ? tz : 480,
          nowMs: now(),
        });
        return sendJson(res, 200, { ok: true, ...summary });
      }

      // 4. Real-time SSE stream for foreground mobile clients
      if (pathname === '/api/mobile/stream') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' });
        return await handleSseStream(req, res, url);
      }

      // 5. Chat list projection (strictly separates 1:1 chats vs WhatsApp groups, matching PC rules)
      if (pathname === '/api/mobile/chats') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' });
        const user = requireAgent(req);
        const tab = String(url.searchParams.get('tab') || 'all').toLowerCase();
        const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
        const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') || 200) || 200));
        const offset = Math.max(0, Number(url.searchParams.get('offset') || 0) || 0);
        const proj = await loadMergedProjection(user);

        let groupUnreadCount = 0;
        let directUnreadCount = 0;
        const rawAll = [...proj.chatByKey.values()];
        const allItems = rawAll.filter(c => !c.archived);
        for (const c of allItems) {
          if (c.isGroup) groupUnreadCount += c.unread;
          else directUnreadCount += c.unread;
        }
        let filtered = tab === 'archived'
          ? rawAll.filter(c => c.archived && !c.isGroup)
          : allItems.filter(c => {
              if (tab === 'groups') return c.isGroup;
              if (tab === 'unread') return !c.isGroup && c.unread > 0;
              return !c.isGroup;
            });
        if (q) {
          filtered = filtered.filter(c =>
            c.name.toLowerCase().includes(q)
            || c.phone.toLowerCase().includes(q)
            || c.lastMessageText.toLowerCase().includes(q)
            || c.tags.some(t => t.toLowerCase().includes(q))
          );
        }
        filtered.sort((a, b) => {
          if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
          return (b.lastMessageAt || 0) - (a.lastMessageAt || 0);
        });
        const total = filtered.length;
        const chats = filtered.slice(offset, offset + limit).map(summarizeChat);
        return sendJson(res, 200, {
          site: siteId,
          tab,
          total,
          directUnreadCount,
          groupUnreadCount,
          docVersion: proj.docVersion,
          lastEventSeq: proj.lastEventSeq,
          accounts: proj.accounts.map(a => ({
            site: siteId,
            account: String(a.id || ''),
            id: String(a.id || ''),
            name: String(a.name || a.number || a.phone || a.id || ''),
            phone: String(a.number || a.phone || ''),
            state: String(a.linkState || a.state || 'offline'),
            restricted: Boolean(a.restricted),
          })),
          tags: proj.tags,
          chats,
        });
      }

      // 6. Paginated chat messages
      const msgMatch = pathname.match(/^\/api\/mobile\/chats\/([^/]+)\/messages$/);
      if (msgMatch) {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' });
        const user = requireAgent(req);
        const chatId = safeDecode(msgMatch[1]);
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') || 50) || 50));
        const beforeMs = parseStampMs(url.searchParams.get('before') || '');
        const proj = await loadMergedProjection(user);
        const entry = findChatEntry(proj, chatId);
        if (!entry) throw problem('not-found');
        const sorted = [...entry.messages].sort((a, b) => (a.timestampMs || 0) - (b.timestampMs || 0));
        const eligible = beforeMs > 0 ? sorted.filter(m => m.timestampMs > 0 && m.timestampMs < beforeMs) : sorted;
        const start = Math.max(0, eligible.length - limit);
        const page = eligible.slice(start);
        const hasMore = start > 0;
        const nextCursor = hasMore && page.length ? page[0].timestampMs : null;
        return sendJson(res, 200, {
          chat: summarizeChat(entry),
          messages: page,
          hasMore,
          nextCursor,
          lastEventSeq: proj.lastEventSeq,
        });
      }

      // 7. Workspace metadata & CRM sync (tags, groups, tasks, orders, activities, AI personas/repNames)
      if (pathname === '/api/mobile/workspace') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' });
        requireAgent(req);
        const meta = await readWorkspaceMeta();
        return sendJson(res, 200, meta);
      }

      if (pathname === '/api/mobile/workspace/meta') {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' });
        const user = requireAgent(req);
        const body = await readJson(req);
        const result = await updateWorkspaceMeta(user, body);
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/mobile/customers') {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' });
        const user = requireAgent(req);
        const body = await readJson(req);
        const result = await createCustomerRecord(user, body);
        return sendJson(res, result.created ? 201 : 200, result);
      }

      // 8. Lightweight customer card, follow-up closed loop, and order tracking
      const custMatch = pathname.match(/^\/api\/mobile\/customers\/([^/]+)$/);
      if (custMatch) {
        const user = requireAgent(req);
        const targetId = safeDecode(custMatch[1]);
        if (req.method === 'GET') {
          const proj = await loadMergedProjection(user);
          const entry = findChatEntry(proj, targetId);
          if (!entry) throw problem('not-found');
          const customerTasks = proj.tasks.filter(t => t && String(t.customerId || t.customer) === String(entry.customerId));
          return sendJson(res, 200, {
            customer: {
              ...summarizeChat(entry),
              notes: entry.notes,
              engagement: entry.engagement,
            },
            tasks: customerTasks,
          });
        }
        if (req.method === 'PATCH') {
          const body = await readJson(req);
          const result = await patchCustomerCard(user, targetId, body);
          return sendJson(res, 200, result);
        }
        return sendJson(res, 405, { error: 'method-not-allowed' });
      }

      return sendJson(res, 404, { error: 'not-found' });
    } catch (error) {
      if (!error.code || !Object.hasOwn(STATUS, error.code)) {
        console.error(`mobile request failed route=${req.method} ${pathname} error=${error?.code || error?.name}`);
        return sendJson(res, 500, { error: 'internal' });
      }
      const extra = error.retryAfter ? { retryAfter: error.retryAfter } : {};
      return sendJson(res, STATUS[error.code], { error: error.code, ...extra }, error.retryAfter ? { 'Retry-After': String(error.retryAfter) } : {});
    }
  }

  function close() {
    for (const cleanup of [...sseClients]) cleanup();
    sseClients.clear();
  }

  return {
    isMobileRoute: pathname => pathname === '/api/mobile' || pathname.startsWith('/api/mobile/'),
    handle,
    close,
  };
}

module.exports = { createMobileApi, compareSemver, readVersionManifest, writeVersionManifest, isWithinForceUpdateWindow };
