'use strict';

/**
 * HTTP API layer for WA-SCRM V2 unified CRM hub:
 * - S2S HMAC Webhooks: POST /api/hub/events (Storefront), POST /api/oms-sync/events (OMS)
 * - Authenticated Business APIs: /api/crm/* (strictly 403 for tech role & /tech/api/*)
 */

const path = require('node:path');
const { openCrmDb, runCrmHotBackup, ensureDailyHotBackup } = require('./crm-hub-db.cjs');
const { createCrmHubService } = require('./crm-hub-service.cjs');
const { createCrmWsHub } = require('./crm-hub-ws.cjs');
const { getAgentTodaySalesSummaryFromDir } = require('./crm-hub-sync-bridge.cjs');
const { verifyHmacRequest } = require('./crm-hub-shared.cjs');
const crmEmail = require('./crm-email.cjs');
const aiRelay = require('./ai-relay.cjs');
const { createMailSyncApi } = require('./crm-mail-sync-api.cjs');

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_EMAIL_BODY_BYTES = 18 * 1024 * 1024;
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'same-origin',
};

function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('Payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SEC_HEADERS,
  });
  res.end(JSON.stringify(body));
}

function sameOriginOk(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = String(req.headers.host || '').trim().toLowerCase();
  if (!host) return false;
  try {
    const u = new URL(origin);
    const hasPort = host.startsWith('[') ? host.includes(']:') : host.includes(':');
    return hasPort ? u.host.toLowerCase() === host : u.hostname.toLowerCase() === host;
  } catch {
    return false;
  }
}

function createCrmHubApi({ dir, site, apnsPush = null, options = {} }) {
  const dbPath = path.join(dir, 'crm.db');
  const backupDir = path.join(dir, 'backups');
  const db = openCrmDb(dbPath);

  const storefrontSecret = options.storefrontSecret ?? process.env.WA_SCRM_STOREFRONT_SECRET ?? process.env.OMS_WEBHOOK_SECRET ?? 'dev-storefront-secret';
  const omsSecret = options.hqSecret ?? options.omsSecret ?? process.env.WA_SCRM_HQ_SECRET ?? process.env.WA_SCRM_OMS_SECRET ?? process.env.OMS_SCRM_SHARED_SECRET ?? 'dev-scrm-secret';
  const omsBaseUrl = String(options.hqSyncUrl ?? options.omsBaseUrl ?? process.env.WA_SCRM_HQ_SYNC_URL ?? process.env.WA_SCRM_OMS_URL ?? '').replace(/\/+$/, '');

  const mailSync = createMailSyncApi({ db, secret: options.mailSyncSecret ?? process.env.WA_SCRM_MAIL_SYNC_SECRET });

  let wsHub = null;
  const service = createCrmHubService(db, {
    dataDir: dir,
    abandonedCooldownMs: options.abandonedCooldownMs,
    omsBaseUrl,
    omsSecret,
    storefrontSecret,
    emailFetchImpl: options.emailFetchImpl,
    posterFetchImpl: options.posterFetchImpl,
    catalogFetchImpl: options.catalogFetchImpl,
    broadcastWaDispatcher: options.broadcastWaDispatcher,
    broadcastWaAccountsProvider: options.broadcastWaAccountsProvider,
    broadcastWaHourlyLimit: options.broadcastWaHourlyLimit,
    broadcastWaWindowMs: options.broadcastWaWindowMs,
    broadcastNowFn: options.broadcastNowFn,
    broadcastAutoKick: options.broadcastAutoKick !== undefined ? options.broadcastAutoKick : options.enableTimers !== false,
    onBroadcast: (customerId, payload) => {
      wsHub?.broadcastForCustomer(customerId, payload);
    },
    onNotify: (target, payload) => {
      wsHub?.broadcastNotification(target, payload);
      if (
        apnsPush &&
        typeof apnsPush.notifyCrmDevices === 'function' &&
        apnsPush.isConfigured?.() &&
        (payload?.type === 'notification:created' || payload?.type === 'notification:new') &&
        payload?.notification
      ) {
        dispatchCrmApnsPush(target, payload).catch((err) => {
          console.error(`apns crm dispatch error error=${err?.code || err?.message || 'unknown'}`);
        });
      }
    },
    resolveAgentName: (rawKey) => {
      const k = String(rawKey || '').trim().toLowerCase();
      if (!k) return '';
      try {
        const users = site?.auth?.listUsers?.() || [];
        const match = users.find(
          (u) => String(u.username || '').toLowerCase() === k || String(u.site || '').toLowerCase() === k
        );
        if (match?.name) return String(match.name);
      } catch {}
      return '';
    },
    canonicalizeAgent: (rawKey) => {
      const k = String(rawKey || '').trim().toLowerCase();
      if (!k) return '';
      try {
        const agents = site?.auth?.listUsers?.().filter((u) => u.role === 'agent' && !u.disabled) || [];
        const byName = agents.find((u) => String(u.username || '').toLowerCase() === k);
        if (byName) return String(byName.username).toLowerCase();
        const bySite = agents.filter((u) => String(u.site || '').toLowerCase() === k);
        if (bySite.length === 1) return String(bySite[0].username).toLowerCase();
      } catch {}
      return k;
    },
  });

  wsHub = createCrmWsHub({
    authenticateRequest: (req) => site?.authenticate?.(req) || null,
    canUserAccessCustomer: (user, customerId) => service.canUserAccessCustomer(user, customerId),
    sanitizePayloadForUser: (user, payload) => service.sanitizeWsPayloadForUser(user, payload),
  });

  function crmPushFallbackTitle(kind) {
    switch (String(kind || '')) {
      case 'email_inbound': return '收到客户邮件';
      case 'tier_auto_upgraded': return '客户等级自动升级';
      case 'tier_upgrade_suggestion': return '客户升级审批提醒';
      case 'logistics_exception': return '物流异常预警';
      case 'logistics_expired': return '物流超时预警';
      case 'customer_activity': return '客户新动态';
      default: return '系统通知';
    }
  }

  async function dispatchCrmApnsPush(target, payload) {
    const devices = typeof apnsPush.listAllIosDevices === 'function' ? apnsPush.listAllIosDevices() : [];
    if (!devices.length) return { attempted: 0, sent: 0 };

    const rawTargets = Array.isArray(target?.targetOwners)
      ? target.targetOwners
      : (target?.targetOwner ? [target.targetOwner] : []);
    const targetSet = new Set(rawTargets.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean));
    const customerId = String(target?.customerId || payload?.customerId || payload?.notification?.customerId || '').trim();

    let usersById = new Map();
    let usersByName = new Map();
    try {
      for (const u of site?.auth?.listUsers?.() || []) {
        if (u?.id) usersById.set(Number(u.id), u);
        if (u?.username) usersByName.set(String(u.username).trim().toLowerCase(), u);
      }
    } catch {}

    const badgeByUserKey = new Map();
    const deliveries = [];
    for (const d of devices) {
      const uname = String(d.username || '').trim().toLowerCase();
      const usite = String(d.site || '').trim().toLowerCase();
      const authUser = usersById.get(Number(d.user_id)) || usersByName.get(uname) || {
        id: Number(d.user_id) || 0,
        username: uname,
        site: usite,
        role: usite === 'master' ? 'admin' : 'agent',
        disabled: false,
      };
      if (!authUser || authUser.disabled || authUser.role === 'tech') continue;
      const isSup = authUser.role === 'admin' || authUser.role === 'supervisor';
      if (!isSup && customerId && !service.canUserAccessCustomer(authUser, customerId)) continue;
      const effName = String(authUser.username || uname).trim().toLowerCase();
      const effSite = String(authUser.site || usite).trim().toLowerCase();
      const userSites = new Set([effName, effSite, ...(Array.isArray(authUser.sites) ? authUser.sites : []), ...(Array.isArray(authUser.extraSites) ? authUser.extraSites : [])].map((x) => String(x || '').trim().toLowerCase()).filter(Boolean));
      const allowed =
        isSup ||
        (targetSet.size > 0 && Array.from(userSites).some((k) => targetSet.has(k)));
      if (!allowed) continue;

      const sanitized = service.sanitizeWsPayloadForUser(authUser, payload);
      const n = sanitized?.notification || payload.notification;
      if (!n) continue;

      const kind = String(n.kind || '');
      const storeDomain = String(n.payload?.storeDomain || '').trim();
      const threadId = String(n.payload?.threadId || '').trim();
      const title = String(n.title || '').trim() || crmPushFallbackTitle(kind);
      const detail = String(n.detail || '').trim();
      const subtitle = storeDomain || (n.customerName && !title.includes(n.customerName) ? String(n.customerName) : '');
      const body = detail || title;

      const badgeKey = `${authUser.role}:${effName}:${effSite}`;
      let badge = badgeByUserKey.get(badgeKey);
      if (badge === undefined) {
        try {
          badge = Math.max(1, Number(service.listNotifications(authUser, { status: 'pending', limit: 1 })?.pendingCount || 1));
        } catch {
          badge = 1;
        }
        badgeByUserKey.set(badgeKey, badge);
      }

      deliveries.push({
        device: d,
        title,
        subtitle,
        body,
        badge,
        collapseId: String(n.id || ''),
        threadId: kind === 'email_inbound' && threadId ? `email_${threadId}` : `crm_${kind || 'notif'}`,
        customData: {
          pushType: kind === 'email_inbound' ? 'email_inbound' : 'crm_notification',
          notificationId: String(n.id || ''),
          kind,
          customerId: String(n.customerId || customerId),
          customerPhone: String(n.customerPhone || n.payload?.customerPhone || ''),
          senderName: String(n.customerName || n.payload?.customerName || title),
          threadId,
          storeId: String(n.storeId || ''),
        },
      });
    }

    let alertResult = { attempted: 0, sent: 0 };
    if (deliveries.length) {
      alertResult = await apnsPush.notifyCrmDevices(deliveries);
    }

    // Live Activity daily sales tall-card push for deduplicated paid S-tier orders
    const eventKind = String(payload?.notification?.payload?.eventKind || '');
    if (
      eventKind === 'paid' &&
      typeof apnsPush.listAllLiveActivities === 'function' &&
      typeof apnsPush.notifySalesLiveActivity === 'function'
    ) {
      try {
        const laTokens = apnsPush.listAllLiveActivities();
        if (laTokens.length > 0) {
          const eightHoursAgoMs = Date.now() - 8 * 3600 * 1000;
          const tokensByUserKey = new Map();
          for (const t of laTokens) {
            const k = `${Number(t.user_id) || 0}:${String(t.username || '').toLowerCase()}`;
            if (!tokensByUserKey.has(k)) tokensByUserKey.set(k, []);
            tokensByUserKey.get(k).push(t);
          }
          const laDeliveries = [];
          for (const [, userTokens] of tokensByUserKey.entries()) {
            const sample = userTokens[0];
            const uname = String(sample.username || '').trim().toLowerCase();
            const usite = String(sample.site || '').trim().toLowerCase();
            const authUser = usersById.get(Number(sample.user_id)) || usersByName.get(uname) || {
              id: Number(sample.user_id) || 0,
              username: uname,
              site: usite,
              role: usite === 'master' ? 'admin' : 'agent',
              disabled: false,
            };
            if (!authUser || authUser.disabled || authUser.role === 'tech') continue;
            const isSup = authUser.role === 'admin' || authUser.role === 'supervisor';
            if (!isSup && customerId && !service.canUserAccessCustomer(authUser, customerId)) continue;
            const effName = String(authUser.username || uname).trim().toLowerCase();
            const effSite = String(authUser.site || usite).trim().toLowerCase();
            const userSites = new Set([effName, effSite, ...(Array.isArray(authUser.sites) ? authUser.sites : []), ...(Array.isArray(authUser.extraSites) ? authUser.extraSites : [])].map((x) => String(x || '').trim().toLowerCase()).filter(Boolean));
            const allowed = isSup || (targetSet.size > 0 && Array.from(userSites).some((k) => targetSet.has(k)));
            if (!allowed) continue;

            const summary = getAgentTodaySalesSummaryFromDir({ dir, user: authUser });
            if (!summary || summary.todayOrderCount <= 0 || !summary.latest) continue;
            const contentState = {
              todayRevenue: summary.todayRevenue,
              todayOrderCount: summary.todayOrderCount,
              latestCustomerName: summary.latest.customerName,
              latestOrderNo: summary.latest.orderNo,
              latestAmount: summary.latest.amount,
              latestStoreDomain: summary.latest.storeDomain,
              latestTierBadge: summary.latest.tierBadge,
              updatedAtEpoch: summary.updatedAtEpoch,
            };
            const siteLabel = isSup
              ? '全站汇总'
              : (Array.isArray(authUser.sites) && authUser.sites.length > 1 ? (authUser.name || effSite || effName) : (effSite || effName));
            const activeUpdates = userTokens.filter(t => t.token_kind === 'activity_update' && Number(t.updated_at || 0) >= eightHoursAgoMs);
            if (activeUpdates.length > 0) {
              for (const rec of activeUpdates) {
                laDeliveries.push({ tokenRecord: rec, event: 'update', contentState, dayKey: summary.dayKey });
              }
            } else {
              const startTokens = userTokens.filter(t => t.token_kind === 'push_to_start');
              for (const rec of startTokens) {
                laDeliveries.push({
                  tokenRecord: rec,
                  event: 'start',
                  dayKey: summary.dayKey,
                  attributes: { siteLabel, dayKey: summary.dayKey },
                  contentState,
                  alert: {
                    title: `今日成交 $${summary.todayRevenue}（${summary.todayOrderCount} 单）`,
                    body: `${summary.latest.customerName} · +$${summary.latest.amount} (${summary.latest.storeDomain})`,
                  },
                });
              }
            }
          }
          if (laDeliveries.length > 0) {
            await apnsPush.notifySalesLiveActivity(laDeliveries);
          }
        }
      } catch (err) {
        console.error(`apns liveactivity dispatch error error=${err?.code || err?.message || 'unknown'}`);
      }
    }

    return alertResult;
  }

  // Background schedulers (cooldown promotion + 10m OMS catch-up + resilient daily hot backup)
  const timers = [];
  if (options.enableTimers !== false) {
    const todoTickMs = options.todoPollMs ?? 5000;
    timers.push(setInterval(() => { try { service.processDueCooldownTodos(); } catch {} }, todoTickMs));
    const broadcastTickMs = options.broadcastPollMs ?? 15_000;
    timers.push(setInterval(() => {
      service.tickBroadcastQueue().catch((err) => {
        console.error(`[crm-hub] scheduled broadcast tick failed: ${err?.message || String(err)}`);
      });
    }, broadcastTickMs));
    if (omsBaseUrl) {
      const runScheduledCatchUp = () => {
        service.catchUpFromOms().catch((err) => {
          console.error(`[crm-hub] scheduled OMS catch-up failed: ${err?.message || String(err)}`);
        });
      };
      const initCatchUp = setTimeout(runScheduledCatchUp, 2500);
      initCatchUp.unref();
      timers.push(setInterval(runScheduledCatchUp, options.omsCatchUpMs ?? 10 * 60 * 1000));

      const runCatalogSync = () => {
        service.syncCatalogSnapshotFromHq({ force: false, trigger: 'scheduled' }).catch((err) => {
          console.error(`[crm-hub] scheduled catalog snapshot sync failed: ${err?.message || String(err)}`);
        });
      };
      const initCatSync = setTimeout(runCatalogSync, 4000);
      initCatSync.unref();
      timers.push(setInterval(runCatalogSync, options.catalogSyncMs ?? 15 * 60 * 1000));
    }
    const runSafeBackup = (onlyIfStale) => {
      try {
        if (onlyIfStale) ensureDailyHotBackup(db, backupDir, 7);
        else runCrmHotBackup(db, backupDir, 7);
      } catch (err) {
        console.error(`[crm-hub] hot backup failed: ${err?.message || String(err)}`);
      }
    };
    const initBackup = setTimeout(() => runSafeBackup(true), options.startupBackupDelayMs ?? 15_000);
    initBackup.unref();
    timers.push(setInterval(() => runSafeBackup(false), 24 * 60 * 60 * 1000));
    for (const t of timers) t.unref();
  }

  function requireBusinessUser(req) {
    const user = site?.authenticate?.(req) || null;
    if (!user) throw Object.assign(new Error('not-signed-in'), { status: 401 });
    if (user.mustChangePassword) throw Object.assign(new Error('password-change-required'), { status: 403 });
    // Redline #6: Tech ops strictly 403 on all business PII endpoints
    if (user.role === 'tech') throw Object.assign(new Error('forbidden'), { status: 403 });
    return user;
  }

  function isHubRoute(pathname) {
    return (
      pathname === '/api/hub/events' ||
      pathname === '/api/hq-sync/events' ||
      pathname === '/api/oms-sync/events' ||
      pathname === '/api/email/inbound' ||
      pathname === '/api/email/unsubscribe' ||
      mailSync.handles(pathname) ||
      pathname.startsWith('/api/crm/') ||
      pathname === '/api/crm'
    );
  }

  async function handle(req, res, pathname) {
    const method = String(req.method || 'GET').toUpperCase();
    const urlObj = new URL(req.url, 'http://localhost');

    try {
      if (mailSync.handles(pathname)) return await mailSync.handle(req, res, pathname);

      // 1. S2S Cloudflare Email Worker Inbound Webhook: POST /api/email/inbound
      if (method === 'POST' && pathname === '/api/email/inbound') {
        const rawBody = await readRawBody(req, MAX_EMAIL_BODY_BYTES);
        const v = crmEmail.verifyInboundHmac({
          headers: req.headers,
          rawBody,
          dataDir: dir,
          envSecret: options.emailInboundSecret ?? process.env.WA_SCRM_EMAIL_INBOUND_SECRET,
        });
        if (!v.ok) {
          return sendJson(res, v.status, { ok: false, code: v.code, error: v.error });
        }
        let payload;
        try {
          payload = JSON.parse(rawBody || '{}');
        } catch {
          return sendJson(res, 400, { ok: false, code: 'INVALID_JSON', error: 'Invalid JSON payload' });
        }
        const out = service.ingestInboundEmail(payload, { eventId: v.eventId });
        return sendJson(res, 200, out);
      }

      // 1b. Public RFC 8058 One-Click Unsubscribe: GET/POST /api/email/unsubscribe?t=<hmacToken>
      if ((method === 'GET' || method === 'POST') && pathname === '/api/email/unsubscribe') {
        let token = urlObj.searchParams.get('t') || urlObj.searchParams.get('token') || '';
        if (!token && method === 'POST') {
          const rawPost = await readRawBody(req, 16 * 1024);
          try {
            const p = new URLSearchParams(rawPost);
            token = p.get('t') || p.get('token') || '';
          } catch {}
        }
        const result = service.applySignedUnsubscribe(token);
        const html = crmEmail.renderUnsubscribeHtml(result);
        res.writeHead(result.ok ? 200 : 400, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          ...SEC_HEADERS,
        });
        res.end(html);
        return;
      }

      // 1c. S2S Storefront Webhook: POST /api/hub/events
      if (method === 'POST' && pathname === '/api/hub/events') {
        const rawBody = await readRawBody(req);
        const verify = verifyHmacRequest({
          method,
          url: req.url,
          rawBody,
          headers: req.headers,
          secret: storefrontSecret,
          requireEventId: true,
        });
        if (!verify.ok) return sendJson(res, verify.status, { ok: false, code: verify.code, error: verify.error });
        let parsed;
        try { parsed = JSON.parse(rawBody); } catch { return sendJson(res, 422, { ok: false, error: 'Invalid JSON' }); }
        const result = service.ingestStorefrontEvent({
          eventId: verify.eventId || parsed.eventId,
          eventType: String(parsed.eventType || '').trim(),
          envelope: parsed,
        });
        return sendJson(res, 200, result);
      }

      // 2. S2S HQ Direct Sync Webhook: POST /api/hq-sync/events (also accepts legacy /api/oms-sync/events)
      if (method === 'POST' && (pathname === '/api/hq-sync/events' || pathname === '/api/oms-sync/events')) {
        const rawBody = await readRawBody(req);
        const verify = verifyHmacRequest({
          method,
          url: req.url,
          rawBody,
          headers: req.headers,
          secret: omsSecret,
          requireEventId: true,
        });
        if (!verify.ok) return sendJson(res, verify.status, { ok: false, code: verify.code, error: verify.error });
        let parsed;
        try { parsed = JSON.parse(rawBody); } catch { return sendJson(res, 422, { ok: false, error: 'Invalid JSON' }); }
        const defaultEvt = pathname === '/api/hq-sync/events' ? 'hq.order.upserted' : 'oms.order.upserted';
        const result = service.ingestOmsEvent({
          eventId: verify.eventId || parsed.eventId,
          eventType: String(parsed.eventType || defaultEvt).trim(),
          envelope: parsed,
        });
        if (result?.triggerCatalogSync) {
          service.syncCatalogSnapshotFromHq({ force: false, trigger: 'webhook' }).catch((err) => {
            console.error(`[crm-hub] webhook catalog sync failed: ${err?.message || String(err)}`);
          });
        }
        return sendJson(res, 200, result);
      }

      // 3. Authenticated CRM Business APIs (/api/crm/*)
      if (method !== 'GET' && !sameOriginOk(req)) {
        req.resume();
        return sendJson(res, 403, { ok: false, error: 'forbidden' });
      }
      const user = requireBusinessUser(req);
      if (user.role === 'agent' && site?.pgBridge?.configured) {
        const grantedSites = await site.pgBridge.getActiveGrantedSiteSlugs(user.username);
        if (grantedSites.length > 0) user.grantedSites = grantedSites;
      }

      if (method === 'GET' && pathname === '/api/crm/catalog/snapshot') {
        const storeId = String(urlObj.searchParams.get('storeId') || '').trim();
        let snap = service.getCatalogSnapshot(user, { storeId });
        if (!snap.available && omsBaseUrl) {
          snap = await service.syncCatalogSnapshotFromHq({ force: false, trigger: 'lazy_read', actor: user.username, storeId });
        }
        return sendJson(res, 200, snap);
      }

      if (method === 'POST' && pathname === '/api/crm/catalog/sync') {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const storeId = String(body?.storeId || '').trim();
        const out = await service.syncCatalogSnapshotFromHq({
          force: body?.force !== false,
          trigger: 'manual',
          actor: user.username,
          storeId,
        });
        return sendJson(res, 200, out);
      }

      if (method === 'GET' && pathname === '/api/crm/catalog/image') {
        const img = await service.fetchCatalogImage(user, urlObj.searchParams.get('k') || '');
        res.writeHead(200, {
          'Content-Type': img.mimeType,
          'Content-Length': img.sizeBytes,
          'Cache-Control': 'private, max-age=86400',
          'Content-Security-Policy': "default-src 'none'",
          ...SEC_HEADERS,
        });
        res.end(img.buffer);
        return;
      }

      if (method === 'GET' && pathname === '/api/crm/config') {
        let userBindings = undefined;
        if (user.role === 'admin' || user.role === 'supervisor') {
          try {
            const allUsers = site.auth.listUsers().filter((u) => u.role === 'agent');
            userBindings = allUsers.map((u) => ({
              username: u.username,
              name: u.name,
              site: u.site,
              disabled: Boolean(u.disabled),
              storeIds: service.getUserBoundStoreIds(u) || [],
            }));
          } catch {}
        }
        return sendJson(res, 200, {
          ok: true,
          user: { username: user.username, name: user.name, role: user.role, site: user.site, sites: user.sites || (user.site ? [user.site] : []), extraSites: user.extraSites || [] },
          boundStoreIds: service.getUserBoundStoreIds(user),
          stores: service.listStores(),
          ...(userBindings ? { userBindings } : {}),
          piiStatus: service.getViewerPiiStatus(user),
          omsConfigured: Boolean(omsBaseUrl),
        });
      }

      if (method === 'GET' && pathname === '/api/crm/pii/policy') {
        if (user.role !== 'admin' && user.role !== 'supervisor') return sendJson(res, 403, { ok: false, error: 'forbidden' });
        let agents = [];
        try {
          agents = (site?.auth?.listUsers?.() || []).filter((u) => u.role === 'agent' && !u.disabled);
        } catch {}
        return sendJson(res, 200, { ok: true, ...service.getPiiOverviewForMaster(agents) });
      }

      if (method === 'PUT' && pathname === '/api/crm/pii/policy') {
        if (user.role !== 'admin' && user.role !== 'supervisor') return sendJson(res, 403, { ok: false, error: 'forbidden' });
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const policy = service.updatePiiPolicyByAdmin(body, user);
        return sendJson(res, 200, { ok: true, policy });
      }

      if (method === 'POST' && pathname === '/api/crm/pii/grants') {
        if (user.role !== 'admin' && user.role !== 'supervisor') return sendJson(res, 403, { ok: false, error: 'forbidden' });
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const grant = service.grantPiiAccessByAdmin(body, user);
        return sendJson(res, 200, { ok: true, grant });
      }

      if (method === 'POST' && pathname === '/api/crm/pii/grants/revoke') {
        if (user.role !== 'admin' && user.role !== 'supervisor') return sendJson(res, 403, { ok: false, error: 'forbidden' });
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const out = service.revokePiiAccessByAdmin(body, user);
        return sendJson(res, 200, out);
      }

      if (method === 'GET' && pathname === '/api/crm/customers') {
        const data = service.listCustomers(
          {
            filter: urlObj.searchParams.get('filter') || 'all',
            storeId: urlObj.searchParams.get('storeId') || '',
            tier: urlObj.searchParams.get('tier') || 'all',
            customerStatus: urlObj.searchParams.get('customerStatus') || 'all',
            channel: urlObj.searchParams.get('channel') || 'all',
            initiatedBy: urlObj.searchParams.get('initiatedBy') || 'all',
            initiationChannel: urlObj.searchParams.get('initiationChannel') || 'all',
            tag: urlObj.searchParams.get('tag') || '',
            q: urlObj.searchParams.get('q') || '',
          },
          user
        );
        return sendJson(res, 200, { ok: true, ...data });
      }

      if (method === 'POST' && pathname === '/api/crm/customers') {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        return sendJson(res, 200, service.createCustomerManual(body, user));
      }

      if (method === 'POST' && pathname === '/api/crm/customers/batch-tags') {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        return sendJson(res, 200, service.batchUpdateTags(body, user));
      }

      if (method === 'GET' && pathname === '/api/crm/customers/lookup') {
        const cust = service.lookupCustomerForAgent(
          {
            customerId: urlObj.searchParams.get('customerId') || '',
            waChat: urlObj.searchParams.get('waChat') || '',
            phone: urlObj.searchParams.get('phone') || '',
            email: urlObj.searchParams.get('email') || '',
            legacyId: urlObj.searchParams.get('legacyId') || '',
          },
          user
        );
        return sendJson(res, 200, { ok: true, customer: cust });
      }

      const waTargetMatch = pathname.match(/^\/api\/crm\/customers\/([^/]+)\/wa-target$/);
      if (method === 'POST' && waTargetMatch) {
        const cid = decodeURIComponent(waTargetMatch[1]);
        const target = service.resolveWaTargetForCustomer(cid, user);
        return sendJson(res, target.ok ? 200 : 400, target);
      }

      if (method === 'POST' && pathname === '/api/crm/customers/resolve-jump') {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        return sendJson(res, 200, service.resolveJumpIntoCrm(body, user));
      }

      const custDetailMatch = pathname.match(/^\/api\/crm\/customers\/([^/]+)$/);
      if (method === 'GET' && custDetailMatch) {
        const cid = decodeURIComponent(custDetailMatch[1]);
        const customer = service.getCustomer360(cid, user);
        if (!customer) return sendJson(res, 404, { ok: false, error: 'Customer not found' });
        return sendJson(res, 200, { ok: true, customer });
      }
      if (method === 'PATCH' && custDetailMatch) {
        const cid = decodeURIComponent(custDetailMatch[1]);
        const body = JSON.parse((await readRawBody(req)) || '{}');
        return sendJson(res, 200, service.updateCustomerProfile(cid, body, user));
      }
      if (method === 'DELETE' && custDetailMatch) {
        const cid = decodeURIComponent(custDetailMatch[1]);
        return sendJson(res, 200, service.deleteCustomer(cid, user));
      }

      const refreshFpMatch = pathname.match(/^\/api\/crm\/customers\/([^/]+)\/refresh-fingerprint$/);
      if (method === 'POST' && refreshFpMatch) {
        const cid = decodeURIComponent(refreshFpMatch[1]);
        const result = await service.refreshCustomerFingerprints(cid, user);
        return sendJson(res, 200, result);
      }

      const custAvatarMatch = pathname.match(/^\/api\/crm\/customers\/([^/]+)\/avatar$/);
      if (custAvatarMatch) {
        const cid = decodeURIComponent(custAvatarMatch[1]);
        if (method === 'GET') {
          const found = service.getCustomerAvatar(cid, user);
          if (!found?.bytes) {
            res.writeHead(204, {
              'Cache-Control': 'no-store',
              'Content-Security-Policy': "sandbox; default-src 'none'",
              ...SEC_HEADERS,
            });
            res.end();
            return;
          }
          res.writeHead(200, {
            'Content-Type': found.mime,
            'Content-Length': found.bytes.length,
            'Cache-Control': 'private, max-age=300',
            'Content-Security-Policy': "sandbox; default-src 'none'",
            ...SEC_HEADERS,
          });
          res.end(found.bytes);
          return;
        }
        if (method === 'POST') {
          const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
          if (ct.startsWith('image/')) {
            const chunks = [];
            let size = 0;
            await new Promise((resolve, reject) => {
              req.on('data', (c) => {
                size += c.length;
                if (size > 1.5 * 1024 * 1024) { reject(Object.assign(new Error('头像图片不能超过 1MB'), { status: 413 })); req.destroy(); return; }
                chunks.push(c);
              });
              req.on('end', resolve);
              req.on('error', reject);
            });
            return sendJson(res, 200, service.uploadCustomerAvatar(cid, { bytes: Buffer.concat(chunks) }, user));
          }
          const body = JSON.parse((await readRawBody(req, 2 * 1024 * 1024)) || '{}');
          return sendJson(res, 200, service.uploadCustomerAvatar(cid, { dataUrl: body?.dataUrl || '' }, user));
        }
        if (method === 'DELETE') {
          return sendJson(res, 200, service.clearCustomerManualAvatar(cid, user));
        }
      }

      const birthdayMatch = pathname.match(/^\/api\/crm\/customers\/([^/]+)\/birthday$/);
      if (method === 'POST' && birthdayMatch) {
        const cid = decodeURIComponent(birthdayMatch[1]);
        const body = JSON.parse((await readRawBody(req)) || '{}');
        return sendJson(res, 200, service.updateBirthday(cid, body.birthday, user));
      }

      const contactMatch = pathname.match(/^\/api\/crm\/customers\/([^/]+)\/contact$/);
      if (method === 'POST' && contactMatch) {
        const cid = decodeURIComponent(contactMatch[1]);
        const body = JSON.parse((await readRawBody(req)) || '{}');
        return sendJson(res, 200, service.recordAgentContact(cid, { user, channel: body.channel || 'WhatsApp', preview: body.preview || '' }));
      }

      const manualOrdMatch = pathname.match(/^\/api\/crm\/customers\/([^/]+)\/manual-orders$/);
      if (method === 'POST' && manualOrdMatch) {
        const cid = decodeURIComponent(manualOrdMatch[1]);
        const body = JSON.parse((await readRawBody(req)) || '{}');
        return sendJson(res, 200, service.createManualOrder(cid, body, user));
      }

      const delManualOrdMatch = pathname.match(/^\/api\/crm\/manual-orders\/([^/]+)$/);
      if (method === 'DELETE' && delManualOrdMatch) {
        const oid = decodeURIComponent(delManualOrdMatch[1]);
        return sendJson(res, 200, service.deleteManualOrder(oid, user));
      }

      const refreshTrackMatch = pathname.match(/^\/api\/crm\/orders\/([^/]+)\/refresh-tracking$/);
      if (method === 'POST' && refreshTrackMatch) {
        const oid = decodeURIComponent(refreshTrackMatch[1]);
        const result = await service.refreshOrderTracking(oid, user);
        return sendJson(res, 200, result);
      }

      if (method === 'GET' && pathname === '/api/crm/orders/poster') {
        const result = await service.fetchOrderPoster(
          {
            omsOrderId: urlObj.searchParams.get('omsOrderId') || '',
            orderNo: urlObj.searchParams.get('orderNo') || urlObj.searchParams.get('orderNumber') || '',
            customerId: urlObj.searchParams.get('customerId') || '',
            storeId: urlObj.searchParams.get('storeId') || '',
            phone: urlObj.searchParams.get('phone') || '',
            email: urlObj.searchParams.get('email') || '',
            lang: urlObj.searchParams.get('lang') || 'auto',
            maskPrivacy: urlObj.searchParams.get('maskPrivacy') || '0',
            fresh: urlObj.searchParams.get('fresh') || '0',
            showPartners: urlObj.searchParams.get('showPartners') || '1',
          },
          user
        );
        return sendJson(res, 200, result);
      }

      if (method === 'GET' && pathname === '/api/crm/orders/poster/image') {
        const token = urlObj.searchParams.get('token') || '';
        const img = await service.fetchOrderPosterImage(token, user);
        const asDownload = urlObj.searchParams.get('download') === '1';
        const asciiName = img.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
        res.writeHead(200, {
          'Content-Type': img.mimeType,
          'Content-Length': img.sizeBytes,
          'Content-Disposition': `${asDownload ? 'attachment' : 'inline'}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(img.filename)}`,
          'Cache-Control': 'private, max-age=300',
          ...SEC_HEADERS,
        });
        res.end(img.buffer);
        return;
      }

      const linkSugMatch = pathname.match(/^\/api\/crm\/customers\/([^/]+)\/link-suggestions$/);
      if (method === 'GET' && linkSugMatch) {
        const cid = decodeURIComponent(linkSugMatch[1]);
        return sendJson(res, 200, service.getLinkSuggestions(cid, user));
      }

      const linkDismissMatch = pathname.match(/^\/api\/crm\/customers\/([^/]+)\/link-suggestions\/dismiss$/);
      if (method === 'POST' && linkDismissMatch) {
        const cid = decodeURIComponent(linkDismissMatch[1]);
        const body = JSON.parse((await readRawBody(req)) || '{}');
        return sendJson(res, 200, service.dismissLinkSuggestion(cid, body.candidateId, user));
      }

      // Soft-link identity search / link / unlink (SCRM-002)
      if (method === 'GET' && pathname === '/api/crm/identities/search') {
        const q = urlObj.searchParams.get('q') || '';
        return sendJson(res, 200, { ok: true, items: service.searchIdentitiesForLink(q, user) });
      }

      if (method === 'POST' && pathname === '/api/crm/identities/link') {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const result = service.linkIdentities({
          primaryCustomerId: body.primaryCustomerId,
          linkedCustomerId: body.linkedCustomerId,
          actor: user,
          reason: body.reason || 'manual_merge',
          force: Boolean(body.force),
        });
        return sendJson(res, result.requiresConfirm ? 409 : 200, result);
      }

      if (method === 'POST' && pathname === '/api/crm/identities/unlink') {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        return sendJson(res, 200, service.unlinkIdentity({ linkId: body.linkId, actor: user }));
      }

      // Automated Todos (SCRM-006)
      if (method === 'GET' && pathname === '/api/crm/todos') {
        service.processDueCooldownTodos();
        const status = urlObj.searchParams.get('status') || 'active';
        return sendJson(res, 200, { ok: true, items: service.listTodos(user, { status }) });
      }

      const todoResolveMatch = pathname.match(/^\/api\/crm\/todos\/([^/]+)\/resolve$/);
      if (method === 'POST' && todoResolveMatch) {
        const tid = decodeURIComponent(todoResolveMatch[1]);
        const body = JSON.parse((await readRawBody(req)) || '{}');
        return sendJson(res, 200, service.resolveTodo(tid, body, user));
      }

      // Owner-scoped & broadcast bell notifications (e.g. tier upgrade suggestions)
      if (method === 'GET' && pathname === '/api/crm/notifications') {
        const status = urlObj.searchParams.get('status') || 'pending';
        const limit = Number(urlObj.searchParams.get('limit') || 60);
        return sendJson(res, 200, { ok: true, ...service.listNotifications(user, { status, limit }) });
      }

      const notifActionMatch = pathname.match(/^\/api\/crm\/notifications\/([^/]+)\/action$/);
      if (method === 'POST' && notifActionMatch) {
        const nid = decodeURIComponent(notifActionMatch[1]);
        const body = JSON.parse((await readRawBody(req)) || '{}');
        return sendJson(res, 200, service.actOnNotification(nid, body, user));
      }

      // Master Sales & Tier Funnel Analytics Dashboard (admin / supervisor only)
      if (method === 'GET' && pathname === '/api/crm/master/analytics') {
        if (user.role !== 'admin' && user.role !== 'supervisor') return sendJson(res, 403, { ok: false, error: 'forbidden' });
        const range = urlObj.searchParams.get('range') || 'today';
        const tzOffset = urlObj.searchParams.get('tzOffset') ?? -480;
        let agents = [];
        try {
          agents = site.auth.listUsers().filter((u) => u.role === 'agent');
        } catch {}
        return sendJson(res, 200, { ok: true, ...service.getMasterAnalytics({ range, tzOffset, agents }, user) });
      }

      // Manual OMS cursor catch-up & store bindings (admin / supervisor)
      if (method === 'POST' && pathname === '/api/crm/oms/catch-up') {
        if (user.role !== 'admin' && user.role !== 'supervisor') return sendJson(res, 403, { ok: false, error: 'forbidden' });
        const result = await service.catchUpFromOms();
        return sendJson(res, 200, result);
      }

      // Phase 3 (SCRM-007): Embedded 1-on-1 Email Workbench APIs (strictly 403 for tech role)
      if (method === 'GET' && pathname === '/api/crm/emails/threads') {
        const filter = urlObj.searchParams.get('filter') || 'all';
        const storeId = urlObj.searchParams.get('storeId') || '';
        const q = urlObj.searchParams.get('q') || '';
        const limit = Number(urlObj.searchParams.get('limit') || 60);
        const offset = Number(urlObj.searchParams.get('offset') || 0);
        return sendJson(res, 200, { ok: true, ...service.listEmailThreads(user, { filter, storeId, q, limit, offset }) });
      }

      const emailThreadReadMatch = pathname.match(/^\/api\/crm\/emails\/threads\/([^/]+)\/read$/);
      if (method === 'POST' && emailThreadReadMatch) {
        const tid = decodeURIComponent(emailThreadReadMatch[1]);
        const body = JSON.parse((await readRawBody(req)) || '{}');
        return sendJson(res, 200, service.markEmailThreadRead(user, tid, { unread: Boolean(body?.unread) }));
      }

      const emailThreadAwaitingMatch = pathname.match(/^\/api\/crm\/emails\/threads\/([^/]+)\/awaiting$/);
      if (method === 'POST' && emailThreadAwaitingMatch) {
        const tid = decodeURIComponent(emailThreadAwaitingMatch[1]);
        const body = JSON.parse((await readRawBody(req)) || '{}');
        return sendJson(res, 200, service.markEmailThreadAwaiting(user, tid, { awaiting: Boolean(body?.awaiting) }));
      }

      const emailThreadSpamMatch = pathname.match(/^\/api\/crm\/emails\/threads\/([^/]+)\/mark-spam$/);
      if (method === 'POST' && emailThreadSpamMatch) {
        const tid = decodeURIComponent(emailThreadSpamMatch[1]);
        const body = JSON.parse((await readRawBody(req)) || '{}');
        return sendJson(res, 200, service.markEmailThreadAsSpam(user, tid, {
          blockDomain: Boolean(body?.blockDomain),
          reason: typeof body?.reason === 'string' ? body.reason : '',
        }));
      }

      if (method === 'GET' && pathname === '/api/crm/emails/blocked') {
        const limit = Number(urlObj.searchParams.get('limit') || 60);
        return sendJson(res, 200, { ok: true, ...service.listBlockedEmails(user, { limit }) });
      }

      const emailBlocklistDelMatch = pathname.match(/^\/api\/crm\/emails\/blocklist\/([^/]+)$/);
      if (method === 'DELETE' && emailBlocklistDelMatch) {
        const bid = decodeURIComponent(emailBlocklistDelMatch[1]);
        return sendJson(res, 200, service.removeEmailBlocklistEntry(user, bid));
      }

      if (method === 'GET' && pathname === '/api/crm/emails/service') {
        const serviceKey = urlObj.searchParams.get('serviceKey') || 'all';
        const storeId = urlObj.searchParams.get('storeId') || '';
        const unreadOnly = urlObj.searchParams.get('unreadOnly') === '1';
        const q = urlObj.searchParams.get('q') || '';
        const limit = Number(urlObj.searchParams.get('limit') || 80);
        const offset = Number(urlObj.searchParams.get('offset') || 0);
        return sendJson(res, 200, { ok: true, ...service.listServiceEmails(user, { serviceKey, storeId, unreadOnly, q, limit, offset }) });
      }

      const emailSvcReadMatch = pathname.match(/^\/api\/crm\/emails\/service\/([^/]+)\/read$/);
      if (method === 'POST' && emailSvcReadMatch) {
        const sid = decodeURIComponent(emailSvcReadMatch[1]);
        const body = JSON.parse((await readRawBody(req)) || '{}');
        return sendJson(res, 200, service.markServiceEmailRead(user, sid, { unread: Boolean(body?.unread) }));
      }

      const emailSvcReplyMatch = pathname.match(/^\/api\/crm\/emails\/service\/([^/]+)\/reply$/);
      if (method === 'POST' && emailSvcReplyMatch) {
        const sid = decodeURIComponent(emailSvcReplyMatch[1]);
        const body = JSON.parse((await readRawBody(req, MAX_EMAIL_BODY_BYTES)) || '{}');
        const out = await service.replyServiceEmail(user, sid, body);
        return sendJson(res, 200, out);
      }

      const emailSvcItemMatch = pathname.match(/^\/api\/crm\/emails\/service\/([^/]+)$/);
      if (method === 'GET' && emailSvcItemMatch) {
        const sid = decodeURIComponent(emailSvcItemMatch[1]);
        const markRead = urlObj.searchParams.get('markRead') !== '0';
        return sendJson(res, 200, { ok: true, ...service.getServiceEmail(user, sid, { markRead }) });
      }
      if (method === 'DELETE' && emailSvcItemMatch) {
        const sid = decodeURIComponent(emailSvcItemMatch[1]);
        return sendJson(res, 200, service.deleteServiceEmail(user, sid));
      }

      if (method === 'POST' && pathname === '/api/crm/emails/service-rules') {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        return sendJson(res, 200, service.addServiceMailRule(user, {
          domain: typeof body?.domain === 'string' ? body.domain : '',
          serviceLabel: typeof body?.serviceLabel === 'string' ? body.serviceLabel : '',
          migrateExisting: body?.migrateExisting !== false,
        }));
      }

      const emailSvcRuleDelMatch = pathname.match(/^\/api\/crm\/emails\/service-rules\/([^/]+)$/);
      if (method === 'DELETE' && emailSvcRuleDelMatch) {
        const rid = decodeURIComponent(emailSvcRuleDelMatch[1]);
        return sendJson(res, 200, service.removeServiceMailRule(user, rid));
      }

      if (method === 'GET' && pathname === '/api/crm/emails/business') {
        const senderDomain = urlObj.searchParams.get('senderDomain') || 'all';
        const unreadOnly = urlObj.searchParams.get('unreadOnly') === '1';
        const q = urlObj.searchParams.get('q') || '';
        const limit = Number(urlObj.searchParams.get('limit') || 80);
        const offset = Number(urlObj.searchParams.get('offset') || 0);
        return sendJson(res, 200, { ok: true, ...service.listBusinessEmails(user, { senderDomain, unreadOnly, q, limit, offset }) });
      }

      const emailBizReadMatch = pathname.match(/^\/api\/crm\/emails\/business\/([^/]+)\/read$/);
      if (method === 'POST' && emailBizReadMatch) {
        const bid = decodeURIComponent(emailBizReadMatch[1]);
        const body = JSON.parse((await readRawBody(req)) || '{}');
        return sendJson(res, 200, service.markBusinessEmailRead(user, bid, { unread: Boolean(body?.unread) }));
      }

      const emailBizItemMatch = pathname.match(/^\/api\/crm\/emails\/business\/([^/]+)$/);
      if (method === 'GET' && emailBizItemMatch) {
        const bid = decodeURIComponent(emailBizItemMatch[1]);
        const markRead = urlObj.searchParams.get('markRead') !== '0';
        return sendJson(res, 200, { ok: true, ...service.getBusinessEmail(user, bid, { markRead }) });
      }
      if (method === 'DELETE' && emailBizItemMatch) {
        const bid = decodeURIComponent(emailBizItemMatch[1]);
        return sendJson(res, 200, service.deleteBusinessEmail(user, bid));
      }

      const emailThreadMatch = pathname.match(/^\/api\/crm\/emails\/threads\/([^/]+)$/);
      if (method === 'GET' && emailThreadMatch) {
        const tid = decodeURIComponent(emailThreadMatch[1]);
        const markRead = urlObj.searchParams.get('markRead') !== '0';
        return sendJson(res, 200, { ok: true, ...service.getEmailThread(user, tid, { markRead }) });
      }
      if (method === 'DELETE' && emailThreadMatch) {
        const tid = decodeURIComponent(emailThreadMatch[1]);
        return sendJson(res, 200, service.deleteEmailThread(user, tid));
      }

      const custEmailSendMatch = pathname.match(/^\/api\/crm\/customers\/([^/]+)\/emails\/send$/);
      if (method === 'POST' && custEmailSendMatch) {
        const cid = decodeURIComponent(custEmailSendMatch[1]);
        const body = JSON.parse((await readRawBody(req, MAX_EMAIL_BODY_BYTES)) || '{}');
        const out = await service.sendCustomerEmail(user, cid, body);
        return sendJson(res, 200, out);
      }

      const custEmailListMatch = pathname.match(/^\/api\/crm\/customers\/([^/]+)\/emails$/);
      if (method === 'GET' && custEmailListMatch) {
        const cid = decodeURIComponent(custEmailListMatch[1]);
        return sendJson(res, 200, { ok: true, ...service.listCustomerEmails(user, cid) });
      }

      const makeEmailTranslateFn = () => options.emailTranslateFn || (async ({ text, to }) => {
        const cfg = aiRelay.loadConfig();
        const fb = aiRelay.loadFallbackConfig();
        if (!cfg.configured) throw Object.assign(new Error('AI 翻译服务尚未配置'), { status: 503, code: 'AI_NOT_CONFIGURED' });
        const cleanText = String(text || '').trim().slice(0, 3900);
        if (!cleanText) return '';
        const r = await aiRelay.translate({ text: cleanText, to }, cfg, fb?.configured ? fb : null);
        return r?.text || '';
      });

      const emailThreadTranslateSubjMatch = pathname.match(/^\/api\/crm\/emails\/threads\/([^/]+)\/translate-subject$/);
      if (method === 'POST' && emailThreadTranslateSubjMatch) {
        const tid = decodeURIComponent(emailThreadTranslateSubjMatch[1]);
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const targetLang = body?.to || body?.targetLang || '中文';
        const force = Boolean(body?.force);
        const out = await service.translateEmailThreadSubject(user, tid, { targetLang, force, translateFn: makeEmailTranslateFn() });
        return sendJson(res, 200, out);
      }

      const emailTranslateMatch = pathname.match(/^\/api\/crm\/emails\/messages\/([^/]+)\/translate$/);
      if (method === 'POST' && emailTranslateMatch) {
        const mid = decodeURIComponent(emailTranslateMatch[1]);
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const targetLang = body?.to || body?.targetLang || '中文';
        const force = Boolean(body?.force);
        const out = await service.translateEmailMessage(user, mid, { targetLang, force, translateFn: makeEmailTranslateFn() });
        return sendJson(res, 200, out);
      }

      const emailAttMatch = pathname.match(/^\/api\/crm\/emails\/attachments\/([^/]+)$/);
      if (method === 'GET' && emailAttMatch) {
        const aid = decodeURIComponent(emailAttMatch[1]);
        const att = service.getEmailAttachment(user, aid);
        const inline = urlObj.searchParams.get('inline') === '1' && att.isInlineSafeImage;
        const asciiName = att.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
        res.writeHead(200, {
          'Content-Type': att.contentType,
          'Content-Length': att.sizeBytes,
          'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(att.filename)}`,
          'Cache-Control': 'private, max-age=300',
          ...SEC_HEADERS,
        });
        res.end(att.buffer);
        return;
      }

      if (method === 'POST' && pathname === '/api/crm/emails/suppression') {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const out = service.setEmailSuppression(user, {
          email: body?.email,
          customerId: body?.customerId || '',
          threadId: body?.threadId || '',
          storeId: body?.storeId || '',
          suppressed: body?.suppressed !== false,
          reason: body?.reason || '',
        });
        return sendJson(res, 200, out);
      }

      // Broadcast Management APIs (templates, transactional task packages, WA 10/hr quota, unlimited email, archive)
      if (method === 'GET' && pathname === '/api/crm/broadcasts/dashboard') {
        const out = await service.getBroadcastDashboard(user);
        return sendJson(res, 200, { ok: true, ...out });
      }
      if (method === 'GET' && pathname === '/api/crm/broadcasts/marks') {
        return sendJson(res, 200, { ok: true, ...service.getBroadcastCustomerMarks(user) });
      }
      if (method === 'GET' && pathname === '/api/crm/broadcasts/templates') {
        return sendJson(res, 200, { ok: true, ...service.listBroadcastTemplates(user) });
      }
      if (method === 'POST' && pathname === '/api/crm/broadcasts/templates') {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        return sendJson(res, 200, service.saveBroadcastTemplate(user, body));
      }
      const bcTplDelMatch = pathname.match(/^\/api\/crm\/broadcasts\/templates\/([^/]+)$/);
      if (method === 'DELETE' && bcTplDelMatch) {
        return sendJson(res, 200, service.deleteBroadcastTemplate(user, decodeURIComponent(bcTplDelMatch[1])));
      }
      if (method === 'POST' && pathname === '/api/crm/broadcasts/attachments') {
        const body = JSON.parse((await readRawBody(req, 16 * 1024 * 1024)) || '{}');
        return sendJson(res, 200, service.uploadBroadcastAttachment(user, body));
      }
      const bcAttMatch = pathname.match(/^\/api\/crm\/broadcasts\/attachments\/([^/]+)$/);
      if (method === 'GET' && bcAttMatch) {
        const att = service.getBroadcastAttachment(user, decodeURIComponent(bcAttMatch[1]));
        const inline = urlObj.searchParams.get('inline') === '1' && att.isInlineSafeImage;
        const asciiName = att.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
        res.writeHead(200, {
          'Content-Type': att.contentType,
          'Content-Length': att.sizeBytes,
          'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(att.filename)}`,
          'Cache-Control': 'private, max-age=300',
          ...SEC_HEADERS,
        });
        res.end(att.buffer);
        return;
      }
      if (method === 'POST' && pathname === '/api/crm/broadcasts/campaigns') {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        return sendJson(res, 200, service.createBroadcastCampaign(user, body));
      }
      if (method === 'POST' && pathname === '/api/crm/broadcasts/enqueue') {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        return sendJson(res, 200, service.enqueueBroadcastCustomers(user, body));
      }
      const bcCampStartMatch = pathname.match(/^\/api\/crm\/broadcasts\/campaigns\/([^/]+)\/start$/);
      if (method === 'POST' && bcCampStartMatch) {
        return sendJson(res, 200, service.startBroadcastCampaign(user, decodeURIComponent(bcCampStartMatch[1])));
      }
      const bcCampStopMatch = pathname.match(/^\/api\/crm\/broadcasts\/campaigns\/([^/]+)\/stop$/);
      if (method === 'POST' && bcCampStopMatch) {
        return sendJson(res, 200, service.stopBroadcastCampaign(user, decodeURIComponent(bcCampStopMatch[1])));
      }
      const bcCampArchiveMatch = pathname.match(/^\/api\/crm\/broadcasts\/campaigns\/([^/]+)\/archive$/);
      if (method === 'POST' && bcCampArchiveMatch) {
        return sendJson(res, 200, service.archiveBroadcastCampaign(user, decodeURIComponent(bcCampArchiveMatch[1])));
      }
      const bcCampMatch = pathname.match(/^\/api\/crm\/broadcasts\/campaigns\/([^/]+)$/);
      if (method === 'GET' && bcCampMatch) {
        return sendJson(res, 200, { ok: true, ...service.getBroadcastCampaignDetail(user, decodeURIComponent(bcCampMatch[1])) });
      }
      if (method === 'PATCH' && bcCampMatch) {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        return sendJson(res, 200, service.updateBroadcastCampaign(user, decodeURIComponent(bcCampMatch[1]), body));
      }
      if (method === 'DELETE' && bcCampMatch) {
        return sendJson(res, 200, service.deleteBroadcastCampaign(user, decodeURIComponent(bcCampMatch[1])));
      }
      const bcItemMatch = pathname.match(/^\/api\/crm\/broadcasts\/items\/([^/]+)$/);
      if (method === 'PATCH' && bcItemMatch) {
        const body = JSON.parse((await readRawBody(req)) || '{}');
        return sendJson(res, 200, service.updateBroadcastItem(user, decodeURIComponent(bcItemMatch[1]), body));
      }
      if (method === 'DELETE' && bcItemMatch) {
        return sendJson(res, 200, service.removeBroadcastItem(user, decodeURIComponent(bcItemMatch[1])));
      }

      const bindMatch = pathname.match(/^\/api\/crm\/users\/([^/]+)\/stores$/);
      if (method === 'POST' && bindMatch) {
        if (user.role !== 'admin') return sendJson(res, 403, { ok: false, error: 'forbidden' });
        const body = JSON.parse((await readRawBody(req)) || '{}');
        const bound = service.setUserBoundStoreIds(decodeURIComponent(bindMatch[1]), body.storeIds || []);
        return sendJson(res, 200, { ok: true, storeIds: bound });
      }

      return sendJson(res, 404, { ok: false, error: 'not-found' });
    } catch (err) {
      const status = err.status || 500;
      const body = { ok: false, code: err.code || (status === 500 ? 'INTERNAL' : 'ERROR'), error: err.message || 'internal' };
      if (err.retryAfterSec) body.retryAfterSec = err.retryAfterSec;
      return sendJson(res, status, body);
    }
  }

  function close() {
    for (const t of timers) clearInterval(t);
    timers.length = 0;
    try { service.closeBroadcast?.(); } catch {}
    try { wsHub?.close?.(); } catch {}
    try { db.close(); } catch {}
  }

  return {
    db,
    service,
    wsHub,
    isHubRoute,
    handle,
    handleUpgrade: (req, socket) => wsHub.handleUpgrade(req, socket),
    close,
  };
}

module.exports = {
  createCrmHubApi,
};
