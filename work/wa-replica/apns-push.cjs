// Apple Push Notification service (APNs) HTTP/2 sender and device token registry for WA-SCRM mobile clients.
// Zero third-party dependencies: uses Node 22+ built-in node:sqlite, node:crypto (ES256 IEEE-P1363 JWT) and node:http2.
// Never logs device tokens, private keys, message bodies, phone numbers or customer names.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http2 = require('node:http2');
const { DatabaseSync } = require('node:sqlite');
const { parseEnv } = require('./ai-relay.cjs');
const avatarVault = require('./crm-avatar-vault.cjs');

const DEVICE_TOKEN_RE = /^[a-f0-9]{64,256}$/i;
const LIVE_ACTIVITY_KINDS = new Set(['push_to_start', 'activity_update']);
const AVATAR_SHA_RE = /^[a-f0-9]{64}$/;
const DEFAULT_PUBLIC_ORIGIN = 'https://scrm.lunhuiyan.com';
const BUNDLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/;
const SITE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PLATFORMS = new Set(['ios', 'android']);
const ENVIRONMENTS = new Set(['production', 'sandbox']);
const APNS_HOSTS = {
  production: 'https://api.push.apple.com',
  sandbox: 'https://api.sandbox.push.apple.com',
};
const JWT_CACHE_MS = 45 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10000;
const CONFIG_CACHE_MS = 15 * 1000;
const MAX_DEVICES_PER_USER = 10;

const problem = code => Object.assign(new Error(code), { code });
const b64url = buf => Buffer.from(buf).toString('base64url');

function cleanText(raw, maxLen = 140) {
  return String(raw || '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, maxLen);
}

function loadApnsConfig({ dir, envFile = process.env.WA_SCRM_APNS_ENV || '' } = {}) {
  let fileVals = {};
  const candidate = envFile || (dir ? path.join(dir, 'apns.env') : '');
  if (candidate && fs.existsSync(candidate)) {
    try {
      fileVals = parseEnv(fs.readFileSync(candidate, 'utf8'));
    } catch {}
  }
  const pick = key => String(process.env[key] || fileVals[key] || '').trim();
  const keyId = pick('APNS_KEY_ID');
  const teamId = pick('APNS_TEAM_ID');
  const bundleId = pick('APNS_BUNDLE_ID');
  const defaultEnvRaw = pick('APNS_ENV').toLowerCase();
  const defaultEnv = ENVIRONMENTS.has(defaultEnvRaw) ? defaultEnvRaw : 'production';
  let privateKeyPem = pick('APNS_KEY_P8').replace(/\\n/g, '\n');
  const keyPath = pick('APNS_KEY_PATH');
  if (!privateKeyPem && keyPath) {
    const resolved = path.isAbsolute(keyPath)
      ? keyPath
      : (candidate ? path.resolve(path.dirname(candidate), keyPath) : path.resolve(dir || '.', keyPath));
    if (fs.existsSync(resolved)) {
      try {
        privateKeyPem = fs.readFileSync(resolved, 'utf8').trim();
      } catch {}
    }
  }
  if (!keyId || !teamId || !bundleId || !privateKeyPem) {
    return { configured: false, reason: 'missing-apns-config', defaultEnv, bundleId };
  }
  if (!BUNDLE_ID_RE.test(bundleId)) {
    return { configured: false, reason: 'invalid-bundle-id', defaultEnv, bundleId: '' };
  }
  return { configured: true, keyId, teamId, bundleId, privateKeyPem, defaultEnv };
}

function signApnsJwt({ keyId, teamId, privateKeyPem, nowMs = Date.now() }) {
  const iat = Math.floor(nowMs / 1000);
  const header = b64url(JSON.stringify({ alg: 'ES256', kid: keyId }));
  const claims = b64url(JSON.stringify({ iss: teamId, iat }));
  const signingInput = `${header}.${claims}`;
  const sig = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: privateKeyPem,
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${b64url(sig)}`;
}

function openDeviceRegistry(file, { now = () => Date.now() } = {}) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS push_devices (
      device_token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      site TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT 'ios',
      environment TEXT NOT NULL DEFAULT 'production',
      bundle_id TEXT NOT NULL DEFAULT '',
      device_name TEXT NOT NULL DEFAULT '',
      app_version TEXT NOT NULL DEFAULT '',
      muted_groups INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_push_devices_site ON push_devices(site);
    CREATE INDEX IF NOT EXISTS idx_push_devices_user ON push_devices(user_id);

    CREATE TABLE IF NOT EXISTS push_live_activities (
      token TEXT PRIMARY KEY,
      token_kind TEXT NOT NULL CHECK (token_kind IN ('push_to_start', 'activity_update')),
      activity_id TEXT NOT NULL DEFAULT '',
      user_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      site TEXT NOT NULL,
      environment TEXT NOT NULL DEFAULT 'production',
      bundle_id TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_push_la_user ON push_live_activities(user_id, token_kind);
    CREATE INDEX IF NOT EXISTS idx_push_la_site ON push_live_activities(site, token_kind);
  `);
  const walTimer = setInterval(() => { try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {} }, 6 * 60 * 60 * 1000);
  walTimer.unref();

  function register({ deviceToken, userId, username, site, platform = 'ios', environment = 'production', bundleId = '', deviceName = '', appVersion = '', mutedGroups = false }) {
    const token = String(deviceToken || '').trim().toLowerCase();
    if (!DEVICE_TOKEN_RE.test(token)) throw problem('invalid-device-token');
    const uid = Number(userId);
    if (!Number.isInteger(uid) || uid <= 0) throw problem('invalid-request');
    const uname = String(username || '').trim().toLowerCase().slice(0, 64);
    const siteName = String(site || '').trim().toLowerCase();
    if (!uname || !SITE_ID_RE.test(siteName)) throw problem('invalid-request');
    const plat = PLATFORMS.has(String(platform || '').toLowerCase()) ? String(platform).toLowerCase() : 'ios';
    const env = ENVIRONMENTS.has(String(environment || '').toLowerCase()) ? String(environment).toLowerCase() : 'production';
    const bid = bundleId ? String(bundleId).trim() : '';
    if (bid && !BUNDLE_ID_RE.test(bid)) throw problem('invalid-request');
    const dname = cleanText(deviceName, 80);
    const ver = cleanText(appVersion, 32);
    const mg = mutedGroups ? 1 : 0;
    const t = now();
    db.prepare(`
      INSERT INTO push_devices (device_token, user_id, username, site, platform, environment, bundle_id, device_name, app_version, muted_groups, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(device_token) DO UPDATE SET
        user_id = excluded.user_id,
        username = excluded.username,
        site = excluded.site,
        platform = excluded.platform,
        environment = excluded.environment,
        bundle_id = excluded.bundle_id,
        device_name = excluded.device_name,
        app_version = excluded.app_version,
        muted_groups = excluded.muted_groups,
        updated_at = excluded.updated_at
    `).run(token, uid, uname, siteName, plat, env, bid, dname, ver, mg, t, t);

    // Cap devices per user to prevent unbounded growth across reinstalls.
    const extra = db.prepare('SELECT device_token FROM push_devices WHERE user_id = ? ORDER BY updated_at DESC LIMIT -1 OFFSET ?').all(uid, MAX_DEVICES_PER_USER);
    for (const row of extra) db.prepare('DELETE FROM push_devices WHERE device_token = ?').run(row.device_token);
    return { ok: true, platform: plat, environment: env, mutedGroups: Boolean(mg), updatedAt: t };
  }

  function unregister({ deviceToken, userId = null }) {
    const token = String(deviceToken || '').trim().toLowerCase();
    if (!DEVICE_TOKEN_RE.test(token)) throw problem('invalid-device-token');
    const res = userId !== null
      ? db.prepare('DELETE FROM push_devices WHERE device_token = ? AND user_id = ?').run(token, Number(userId))
      : db.prepare('DELETE FROM push_devices WHERE device_token = ?').run(token);
    return { ok: true, removed: Number(res.changes || 0) > 0 };
  }

  function removeStale(deviceToken) {
    const token = String(deviceToken || '').trim().toLowerCase();
    if (!token) return false;
    return Number(db.prepare('DELETE FROM push_devices WHERE device_token = ?').run(token).changes || 0) > 0;
  }

  function listForSite(site) {
    return db.prepare('SELECT * FROM push_devices WHERE site = ? ORDER BY updated_at DESC').all(String(site || '').trim().toLowerCase());
  }

  function listForUserIds(userIds = []) {
    const ids = [...new Set((Array.isArray(userIds) ? userIds : []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
    if (!ids.length) return [];
    const ph = ids.map(() => '?').join(', ');
    return db.prepare(`SELECT * FROM push_devices WHERE user_id IN (${ph}) ORDER BY updated_at DESC`).all(...ids);
  }

  function listAllIos() {
    return db.prepare("SELECT * FROM push_devices WHERE platform = 'ios' ORDER BY updated_at DESC").all();
  }

  function listForUser(userId) {
    return db.prepare('SELECT platform, environment, device_name AS deviceName, app_version AS appVersion, muted_groups AS mutedGroups, updated_at AS updatedAt FROM push_devices WHERE user_id = ? ORDER BY updated_at DESC').all(Number(userId));
  }

  function registerLiveActivity({ token, tokenKind = 'push_to_start', activityId = '', userId, username, site, environment = 'production', bundleId = '' }) {
    const cleanToken = String(token || '').trim().toLowerCase();
    if (!DEVICE_TOKEN_RE.test(cleanToken)) throw problem('invalid-device-token');
    const kind = LIVE_ACTIVITY_KINDS.has(String(tokenKind || '').toLowerCase()) ? String(tokenKind).toLowerCase() : 'push_to_start';
    const uid = Number(userId);
    if (!Number.isInteger(uid) || uid <= 0) throw problem('invalid-request');
    const uname = String(username || '').trim().toLowerCase().slice(0, 64);
    const siteName = String(site || '').trim().toLowerCase();
    if (!uname || !SITE_ID_RE.test(siteName)) throw problem('invalid-request');
    const env = ENVIRONMENTS.has(String(environment || '').toLowerCase()) ? String(environment).toLowerCase() : 'production';
    const bid = bundleId ? String(bundleId).trim() : '';
    if (bid && !BUNDLE_ID_RE.test(bid)) throw problem('invalid-request');
    const cleanActId = cleanText(activityId, 120);
    const t = now();
    db.prepare(`
      INSERT INTO push_live_activities (token, token_kind, activity_id, user_id, username, site, environment, bundle_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(token) DO UPDATE SET
        token_kind = excluded.token_kind,
        activity_id = excluded.activity_id,
        user_id = excluded.user_id,
        username = excluded.username,
        site = excluded.site,
        environment = excluded.environment,
        bundle_id = excluded.bundle_id,
        updated_at = excluded.updated_at
    `).run(cleanToken, kind, cleanActId, uid, uname, siteName, env, bid, t);
    // Keep at most 6 tokens per (user_id, token_kind)
    const extra = db.prepare('SELECT token FROM push_live_activities WHERE user_id = ? AND token_kind = ? ORDER BY updated_at DESC LIMIT -1 OFFSET 6').all(uid, kind);
    for (const row of extra) db.prepare('DELETE FROM push_live_activities WHERE token = ?').run(row.token);
    return { ok: true, tokenKind: kind, activityId: cleanActId, environment: env, updatedAt: t };
  }

  function unregisterLiveActivity({ token = '', activityId = '', userId = null }) {
    const cleanToken = String(token || '').trim().toLowerCase();
    const cleanActId = cleanText(activityId, 120);
    let changes = 0;
    if (cleanToken && DEVICE_TOKEN_RE.test(cleanToken)) {
      changes += Number((userId !== null
        ? db.prepare('DELETE FROM push_live_activities WHERE token = ? AND user_id = ?').run(cleanToken, Number(userId))
        : db.prepare('DELETE FROM push_live_activities WHERE token = ?').run(cleanToken)).changes || 0);
    }
    if (cleanActId) {
      changes += Number((userId !== null
        ? db.prepare('DELETE FROM push_live_activities WHERE activity_id = ? AND user_id = ?').run(cleanActId, Number(userId))
        : db.prepare('DELETE FROM push_live_activities WHERE activity_id = ?').run(cleanActId)).changes || 0);
    }
    return { ok: true, removed: changes > 0 };
  }

  function removeStaleLiveActivity(token) {
    const cleanToken = String(token || '').trim().toLowerCase();
    if (!cleanToken) return false;
    return Number(db.prepare('DELETE FROM push_live_activities WHERE token = ?').run(cleanToken).changes || 0) > 0;
  }

  function listAllLiveActivities() {
    return db.prepare('SELECT * FROM push_live_activities ORDER BY updated_at DESC').all();
  }

  return {
    register,
    unregister,
    removeStale,
    listForSite,
    listForUserIds,
    listAllIos,
    listForUser,
    registerLiveActivity,
    unregisterLiveActivity,
    removeStaleLiveActivity,
    listAllLiveActivities,
    close: () => { clearInterval(walTimer); try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {} db.close(); },
  };
}

function createHttp2Transport({ timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const clients = new Map();
  function getClient(origin) {
    const existing = clients.get(origin);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const client = http2.connect(origin);
    client.on('error', () => { if (clients.get(origin) === client) clients.delete(origin); });
    client.on('close', () => { if (clients.get(origin) === client) clients.delete(origin); });
    client.on('goaway', () => {
      if (clients.get(origin) === client) clients.delete(origin);
      try { client.close(); } catch {}
    });
    clients.set(origin, client);
    return client;
  }
  return {
    send({ origin, path: reqPath, headers, body }) {
      return new Promise((resolve, reject) => {
        let client;
        try {
          client = getClient(origin);
        } catch (err) {
          return reject(err);
        }
        const payload = Buffer.from(JSON.stringify(body), 'utf8');
        const req = client.request({
          ':method': 'POST',
          ':path': reqPath,
          'content-type': 'application/json',
          'content-length': payload.length,
          ...headers,
        });
        let status = 0;
        const chunks = [];
        const timer = setTimeout(() => {
          try { req.close(http2.constants.NGHTTP2_CANCEL); } catch {}
          reject(new Error('apns-timeout'));
        }, timeoutMs);
        timer.unref();
        req.on('response', resHeaders => {
          status = Number(resHeaders[':status'] || 0);
        });
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
          clearTimeout(timer);
          let parsed = null;
          try {
            const raw = Buffer.concat(chunks).toString('utf8');
            if (raw) parsed = JSON.parse(raw);
          } catch {}
          resolve({ status, reason: String(parsed?.reason || ''), body: parsed });
        });
        req.on('error', err => {
          clearTimeout(timer);
          reject(err);
        });
        req.end(payload);
      });
    },
    close() {
      for (const client of clients.values()) {
        try { client.close(); } catch {}
      }
      clients.clear();
    },
  };
}

function createApnsService({ dir, envFile = '', auth = null, now = () => Date.now(), transport = null } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const registry = openDeviceRegistry(path.join(dir, 'mobile-push.db'), { now });
  const h2 = transport || createHttp2Transport();
  let cachedConfig = null;
  let cachedConfigAt = 0;
  let cachedJwt = { token: '', sig: '', at: 0 };

  function getConfig() {
    const t = now();
    if (cachedConfig && t - cachedConfigAt >= 0 && t - cachedConfigAt < CONFIG_CACHE_MS) return cachedConfig;
    cachedConfig = loadApnsConfig({ dir, envFile });
    cachedConfigAt = t;
    return cachedConfig;
  }

  function getJwt(cfg) {
    const t = now();
    const sig = `${cfg.keyId}:${cfg.teamId}:${cfg.privateKeyPem.length}`;
    if (cachedJwt.token && cachedJwt.sig === sig && t - cachedJwt.at >= 0 && t - cachedJwt.at < JWT_CACHE_MS) {
      return cachedJwt.token;
    }
    const token = signApnsJwt({ keyId: cfg.keyId, teamId: cfg.teamId, privateKeyPem: cfg.privateKeyPem, nowMs: t });
    cachedJwt = { token, sig, at: t };
    return token;
  }

  async function sendToDevice(device, payload, { collapseId = '' } = {}) {
    const cfg = getConfig();
    if (!cfg.configured) return { sent: false, skipped: 'not-configured' };
    if (device.platform !== 'ios') return { sent: false, skipped: 'unsupported-platform' };
    const env = ENVIRONMENTS.has(device.environment) ? device.environment : cfg.defaultEnv;
    const origin = APNS_HOSTS[env] || APNS_HOSTS.production;
    const topic = device.bundle_id || cfg.bundleId;
    const jwt = getJwt(cfg);
    const headers = {
      authorization: `bearer ${jwt}`,
      'apns-topic': topic,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-expiration': String(Math.floor(now() / 1000) + 86400),
      ...(collapseId ? { 'apns-collapse-id': String(collapseId).slice(0, 64) } : {}),
    };
    try {
      const res = await h2.send({
        origin,
        path: `/3/device/${device.device_token}`,
        headers,
        body: payload,
      });
      if (res.status === 200) return { sent: true, status: 200 };
      if (res.status === 410 || (res.status === 400 && res.reason === 'BadDeviceToken')) {
        registry.removeStale(device.device_token);
        console.log(`apns token pruned site=${device.site} status=${res.status} reason=${res.reason || 'stale'}`);
      } else {
        console.error(`apns push failed site=${device.site} status=${res.status} reason=${res.reason || 'unknown'}`);
      }
      return { sent: false, status: res.status, reason: res.reason };
    } catch (err) {
      console.error(`apns push error site=${device.site} error=${err?.code || err?.message || 'unknown'}`);
      return { sent: false, error: err?.code || err?.message || 'unknown' };
    }
  }

  function getAvatarHmacKey() {
    const cfg = getConfig();
    const material = String(
      process.env.WA_SCRM_MOBILE_AVATAR_SECRET ||
      process.env.WA_SCRM_MOBILE_PUBLISH_SECRET ||
      cfg.privateKeyPem ||
      'wadesk-local-avatar-hmac'
    );
    return crypto.createHash('sha256').update(`wadesk-apns-avatar-v1:${material}`).digest();
  }

  function signAvatarToken(sha, ttlSec = 900) {
    const cleanSha = String(sha || '').trim().toLowerCase();
    if (!AVATAR_SHA_RE.test(cleanSha)) return '';
    const expSec = Math.floor(now() / 1000) + Math.max(60, Math.min(3600, Math.trunc(Number(ttlSec) || 900)));
    const mac = crypto.createHmac('sha256', getAvatarHmacKey()).update(`${cleanSha}.${expSec}`).digest('hex').slice(0, 24);
    return `${cleanSha}.${expSec}.${mac}`;
  }

  function verifyAvatarToken(token) {
    const parts = String(token || '').trim().split('.');
    if (parts.length !== 3) return null;
    const [sha, expStr, mac] = parts;
    if (!AVATAR_SHA_RE.test(sha) || !/^\d{9,12}$/.test(expStr) || !/^[a-f0-9]{24}$/.test(mac)) return null;
    const expSec = Number(expStr);
    if (!Number.isFinite(expSec) || expSec < Math.floor(now() / 1000)) return null;
    const expected = crypto.createHmac('sha256', getAvatarHmacKey()).update(`${sha}.${expStr}`).digest('hex').slice(0, 24);
    if (!crypto.timingSafeEqual(Buffer.from(mac, 'utf8'), Buffer.from(expected, 'utf8'))) return null;
    return { sha, expSec };
  }

  function buildSignedAvatarUrl({ customerId = '', phone = '', chatId = '', publicOrigin = '' } = {}) {
    try {
      const hit = avatarVault.lookupAvatar(dir, { customerId, phone, chat: chatId });
      if (!hit?.sha) return '';
      const tok = signAvatarToken(hit.sha, 900);
      if (!tok) return '';
      const base = String(publicOrigin || process.env.WA_SCRM_PUBLIC_URL || DEFAULT_PUBLIC_ORIGIN).replace(/\/+$/, '');
      return `${base}/api/mobile/push/avatar?t=${encodeURIComponent(tok)}`;
    } catch {
      return '';
    }
  }

  async function notifyIncomingMessage({ siteId, account = '', chatId = '', customerId = '', phone = '', messageId = '', title = '', subtitle = '', body = '', badge = 1, isGroup = false }) {
    const cfg = getConfig();
    if (!cfg.configured) return { attempted: 0, sent: 0, skipped: 'not-configured' };
    const directDevices = registry.listForSite(siteId);
    const boundUsers = typeof auth?.listUsersForSite === 'function' ? auth.listUsersForSite(siteId) : [];
    const boundUserIds = boundUsers.map(u => u.id);
    const boundDevices = boundUserIds.length ? registry.listForUserIds(boundUserIds) : [];
    const userById = new Map(boundUsers.map(u => [Number(u.id), u]));
    const mergedByToken = new Map();
    for (const d of [...directDevices, ...boundDevices]) {
      if (!d || d.platform !== 'ios' || (isGroup && d.muted_groups)) continue;
      if (!mergedByToken.has(d.device_token)) mergedByToken.set(d.device_token, d);
    }
    const devices = [...mergedByToken.values()];
    if (!devices.length) return { attempted: 0, sent: 0, skipped: 'no-devices' };
    const safeTitle = cleanText(title || (isGroup ? '新群聊消息' : '新客户消息'), 80);
    const safeSubtitleBase = cleanText(subtitle, 60);
    const safeBody = cleanText(body || '发来一条新消息', 180);
    const safeBadge = Math.max(1, Math.min(9999, Math.trunc(Number(badge) || 1)));
    const avatarUrl = buildSignedAvatarUrl({ customerId, phone, chatId });
    const compositeThread = `${String(siteId || '')}::${String(chatId || siteId || '')}`;
    const results = await Promise.all(devices.map(d => {
      const owner = userById.get(Number(d.user_id));
      const isMultiSite = Boolean(owner && Array.isArray(owner.sites) && owner.sites.length > 1);
      const effSubtitle = safeSubtitleBase || (isMultiSite && siteId ? cleanText(`子站 ${siteId}`, 60) : '');
      const alert = effSubtitle ? { title: safeTitle, subtitle: effSubtitle, body: safeBody } : { title: safeTitle, body: safeBody };
      const payload = {
        aps: {
          alert,
          sound: 'default',
          badge: safeBadge,
          'mutable-content': 1,
          'thread-id': compositeThread.slice(0, 80),
        },
        site: String(siteId || ''),
        account: String(account || ''),
        chatId: String(chatId || ''),
        customerId: String(customerId || ''),
        senderName: safeTitle,
        conversationId: `${String(siteId || '')}::${String(chatId || customerId || siteId)}`,
        ...(avatarUrl ? { avatarUrl } : {}),
        messageId: String(messageId || ''),
        isGroup: Boolean(isGroup),
      };
      return sendToDevice(d, payload, { collapseId: `${siteId || 'site'}:${messageId || chatId}` });
    }));
    const sent = results.filter(r => r.sent).length;
    if (sent > 0) console.log(`apns push ok site=${siteId} devices=${devices.length} sent=${sent} group=${isGroup ? 1 : 0}`);
    return { attempted: devices.length, sent, results };
  }

  /**
   * Dispatches system CRM notifications (tier upgrades, paid/abandoned activity, inbound emails,
   * logistics exceptions, etc.) to per-device sanitized deliveries over HTTP/2 APNs.
   */
  async function notifyCrmDevices(deliveries = []) {
    const cfg = getConfig();
    if (!cfg.configured) return { attempted: 0, sent: 0, skipped: 'not-configured' };
    const list = Array.isArray(deliveries) ? deliveries.filter(x => x && x.device && x.device.platform === 'ios') : [];
    if (!list.length) return { attempted: 0, sent: 0, skipped: 'no-devices' };
    const results = await Promise.all(list.map(item => {
      const { device, title = '', subtitle = '', body = '', badge = 1, collapseId = '', threadId = '', customData = {} } = item;
      const safeTitle = cleanText(title || '系统通知', 80);
      const safeSubtitle = cleanText(subtitle, 60);
      const safeBody = cleanText(body || safeTitle, 180);
      const safeBadge = Math.max(1, Math.min(9999, Math.trunc(Number(badge) || 1)));
      const alert = safeSubtitle ? { title: safeTitle, subtitle: safeSubtitle, body: safeBody } : { title: safeTitle, body: safeBody };
      const avatarUrl = String(customData.avatarUrl || '') || buildSignedAvatarUrl({
        customerId: customData.customerId || '',
        phone: customData.customerPhone || '',
      });
      const senderName = cleanText(customData.senderName || safeTitle, 80);
      const payload = {
        aps: {
          alert,
          sound: 'default',
          badge: safeBadge,
          'mutable-content': 1,
          'thread-id': String(threadId || customData.kind || 'crm_notifications').slice(0, 80),
        },
        pushType: String(customData.pushType || 'crm_notification'),
        notificationId: String(customData.notificationId || ''),
        kind: String(customData.kind || ''),
        customerId: String(customData.customerId || ''),
        senderName,
        conversationId: String(customData.customerId || threadId || customData.kind || 'crm_notifications'),
        ...(avatarUrl ? { avatarUrl } : {}),
        threadId: String(customData.threadId || ''),
        storeId: String(customData.storeId || ''),
        site: String(device.site || ''),
      };
      return sendToDevice(device, payload, { collapseId: collapseId || customData.notificationId || '' });
    }));
    const sent = results.filter(r => r.sent).length;
    const sampleKind = String(list[0]?.customData?.kind || 'crm');
    if (sent > 0) console.log(`apns crm push ok kind=${sampleKind} devices=${list.length} sent=${sent}`);
    return { attempted: list.length, sent, results };
  }

  /**
   * Dispatches iOS Live Activity (ActivityKit) pushes (`event: "start"` via push-to-start token or
   * `event: "update"` via per-activity push token) to keep the Lock Screen / Dynamic Island daily sales tall card live.
   */
  async function notifySalesLiveActivity(deliveries = []) {
    const cfg = getConfig();
    if (!cfg.configured) return { attempted: 0, sent: 0, skipped: 'not-configured' };
    const list = Array.isArray(deliveries) ? deliveries.filter(x => x && x.tokenRecord && x.contentState) : [];
    if (!list.length) return { attempted: 0, sent: 0, skipped: 'no-tokens' };
    const nowSec = Math.floor(now() / 1000);
    const jwt = getJwt(cfg);

    const results = await Promise.all(list.map(async (item) => {
      const rec = item.tokenRecord;
      const event = item.event === 'start' ? 'start' : (item.event === 'end' ? 'end' : 'update');
      const env = ENVIRONMENTS.has(rec.environment) ? rec.environment : cfg.defaultEnv;
      const origin = APNS_HOSTS[env] || APNS_HOSTS.production;
      const baseBundle = rec.bundle_id || cfg.bundleId;
      const topic = `${baseBundle}.push-type.liveactivity`;
      const aps = {
        timestamp: nowSec,
        event,
        'content-state': item.contentState,
        'stale-date': nowSec + 8 * 3600,
      };
      if (event === 'start') {
        aps['attributes-type'] = 'SalesTickerAttributes';
        aps.attributes = item.attributes || { siteLabel: rec.site || 'SCRM', dayKey: String(item.dayKey || '') };
      }
      if (item.alert && typeof item.alert === 'object') {
        aps.alert = item.alert;
      }
      const headers = {
        authorization: `bearer ${jwt}`,
        'apns-topic': topic,
        'apns-push-type': 'liveactivity',
        'apns-priority': '10',
        'apns-expiration': String(nowSec + 3600),
      };
      try {
        const res = await h2.send({
          origin,
          path: `/3/device/${rec.token}`,
          headers,
          body: { aps },
        });
        if (res.status === 200) return { sent: true, status: 200, event };
        if (res.status === 410 || res.reason === 'Unregistered' || res.reason === 'BadDeviceToken') {
          registry.removeStaleLiveActivity(rec.token);
          console.log(`apns liveactivity token pruned site=${rec.site} kind=${rec.token_kind} status=${res.status}`);
        } else {
          console.error(`apns liveactivity failed site=${rec.site} event=${event} status=${res.status} reason=${res.reason || 'unknown'}`);
        }
        return { sent: false, status: res.status, reason: res.reason, event };
      } catch (err) {
        console.error(`apns liveactivity error site=${rec.site} error=${err?.code || err?.message || 'unknown'}`);
        return { sent: false, error: err?.code || err?.message || 'unknown', event };
      }
    }));
    const sent = results.filter(r => r.sent).length;
    if (sent > 0) console.log(`apns liveactivity ok tokens=${list.length} sent=${sent}`);
    return { attempted: list.length, sent, results };
  }

  /**
   * Broadcasts an App update notification to all registered iOS devices once TestFlight build is VALID.
   * Deliberately omits `aps.badge` so it never overwrites each agent's unread message count.
   */
  async function notifyAppUpdate({ latestVersion = '0.1.0', buildNumber = 1, releaseNotes = '', installUrl = 'itms-beta://', forceUpdate = true } = {}) {
    const cfg = getConfig();
    if (!cfg.configured) return { attempted: 0, sent: 0, skipped: 'not-configured' };
    const devices = registry.listAllIos();
    if (!devices.length) return { attempted: 0, sent: 0, skipped: 'no-devices' };
    const ver = cleanText(latestVersion || '0.1.0', 32);
    const build = Math.max(1, Math.trunc(Number(buildNumber) || 1));
    const safeTitle = cleanText(`发现新版本 v${ver} (Build ${build})`, 80);
    const safeSubtitle = cleanText('TestFlight 已就绪，请立即更新', 60);
    const safeBody = cleanText(releaseNotes || '点击前往 TestFlight 安装最新版本，保障消息与客户同步正常', 180);
    const cleanUrl = cleanText(installUrl || 'itms-beta://', 512);
    const payload = {
      aps: {
        alert: { title: safeTitle, subtitle: safeSubtitle, body: safeBody },
        sound: 'default',
        'mutable-content': 1,
        'thread-id': 'app_update',
      },
      pushType: 'app_update',
      latestVersion: ver,
      buildNumber: build,
      installUrl: cleanUrl,
      forceUpdate: Boolean(forceUpdate),
    };
    const collapseId = `app_update_build_${build}`;
    const results = await Promise.all(devices.map(d => sendToDevice(d, payload, { collapseId })));
    const sent = results.filter(r => r.sent).length;
    console.log(`apns app-update push done build=${build} devices=${devices.length} sent=${sent}`);
    return { attempted: devices.length, sent, results };
  }

  return {
    getConfig,
    isConfigured: () => Boolean(getConfig().configured),
    registerDevice: args => registry.register(args),
    unregisterDevice: args => registry.unregister(args),
    listDevicesForSite: siteId => registry.listForSite(siteId),
    listAllIosDevices: () => registry.listAllIos(),
    listDevicesForUser: userId => registry.listForUser(userId),
    registerLiveActivityToken: args => registry.registerLiveActivity(args),
    unregisterLiveActivityToken: args => registry.unregisterLiveActivity(args),
    listAllLiveActivities: () => registry.listAllLiveActivities(),
    signAvatarToken,
    verifyAvatarToken,
    buildSignedAvatarUrl,
    notifyIncomingMessage,
    notifyCrmDevices,
    notifySalesLiveActivity,
    notifyAppUpdate,
    close: () => {
      try { h2.close?.(); } catch {}
      try { registry.close(); } catch {}
    },
  };
}

module.exports = {
  createApnsService,
  loadApnsConfig,
  signApnsJwt,
  openDeviceRegistry,
  DEVICE_TOKEN_RE,
};
