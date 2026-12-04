// WA-SCRM V2 HTTP API mounted on wa-scrm-master:
//   Business scope (/api/v2/*):       agents, supervisors, admins ONLY (strictly 403 for tech role)
//   Tech Ops scope (/tech/api/v2/*):  tech & admin ONLY, STRICTLY ZERO BUSINESS PII (slot health/warmup/retire + dry-run metrics)
//   External Hub (/api/hub/events):   HMAC-SHA256 verified storefront/ERP/17TRACK webhook (returns 503 placeholder until secret configured)
// Pure additive mount: never alters V1 /api/data, /api/wa/*, site-*.db, or running OpenWA containers.
'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { openCrmStore, cleanStr, safeJsonParse, normalizePhone, normalizeEmail } = require('./crm-v2-store.cjs');
const { createPermissionEngine } = require('./crm-v2-perms.cjs');
const { createCrmRouter } = require('./crm-v2-router.cjs');
const { createCrmBridge, MEDIA_FILE } = require('./crm-v2-bridge.cjs');
const { createV2Compat } = require('./crm-v2-compat.cjs');
const { migrateV1ToV2 } = require('./crm-v2-migrate.cjs');

const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'same-origin',
};

const MAX_BODY = 2 * 1024 * 1024;
const MAX_UPLOAD_BODY = 16 * 1024 * 1024 + 4096;
const HUB_REPLAY_WINDOW_MS = 5 * 60 * 1000;

const ERROR_STATUS = {
  'invalid-request': 400,
  'invalid-slot-id': 400,
  'invalid-pool-tag': 400,
  'invalid-stage': 400,
  'invalid-connection-state': 400,
  'invalid-identity-kind': 400,
  'invalid-permission-subject': 400,
  'invalid-permission-node': 400,
  'use-retire-endpoint': 400,
  'confirm-required': 400,
  'not-signed-in': 401,
  'invalid-signature': 401,
  'stale-timestamp': 401,
  'password-change-required': 403,
  'forbidden': 403,
  'not-found': 404,
  'unknown-slot': 404,
  'already-assigned': 409,
  'identity-conflict': 409,
  'slot-already-dead': 409,
  'slot-unavailable': 409,
  'slot-offline': 409,
  'slot-paused': 409,
  'slot-dead': 409,
  'no-available-slot-in-pool': 409,
  'no-active-route': 409,
  'cold-outreach-quota-exceeded': 429,
  'not-audio': 415,
  'no-speech': 422,
  'not-configured': 503,
  'too-long': 413,
  'openwa-send-failed': 502,
  'hub-not-configured': 503,
  'source-dir-not-found': 404,
};

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS, ...extraHeaders });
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

function readRawBuffer(req, limit = MAX_UPLOAD_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > limit) {
        req.resume();
        return reject(Object.assign(new Error('too-long'), { code: 'too-long' }));
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function readRawBody(req, limit = MAX_BODY) {
  return readRawBuffer(req, limit).then(buf => buf.toString('utf8'));
}

async function readJsonBody(req) {
  const raw = await readRawBody(req);
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
    }
    return parsed;
  } catch (err) {
    if (err.code === 'invalid-request') throw err;
    throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
  }
}

function maskPhone(e164) {
  const d = String(e164 || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.length <= 6) return '+' + d.slice(0, 2) + '****';
  return '+' + d.slice(0, Math.min(4, d.length - 4)) + '****' + d.slice(-3);
}

function sanitizeSlotForTech(slot) {
  return {
    slotId: slot.slotId,
    poolTag: slot.poolTag,
    displayName: slot.displayName,
    phoneMask: maskPhone(slot.phoneE164),
    lifecycleStage: slot.lifecycleStage,
    connectionState: slot.connectionState,
    warmingUntil: slot.warmingUntil,
    hourlyColdLimit: slot.hourlyColdLimit,
    dailyColdLimit: slot.dailyColdLimit,
    coldHourUsed: slot.coldHourUsed,
    coldDayUsed: slot.coldDayUsed,
    hourlyRemaining: slot.hourlyRemaining,
    dailyRemaining: slot.dailyRemaining,
    activeCustomerCount: slot.activeCustomerCount,
    pendingRescueRouteCount: slot.pendingRescueRouteCount,
    retiredAt: slot.retiredAt,
    retiredBy: slot.retiredBy,
    retiredReason: slot.retiredReason,
    updatedAt: slot.updatedAt,
  };
}

function createCrmV2Api({
  dir,
  site,
  workspaces = null,
  now = () => Date.now(),
  hubSecret = process.env.WA_SCRM_HUB_SECRET || '',
  emailConfigured = Boolean(process.env.WA_SCRM_EMAIL_PROVIDER),
  tracking17Configured = Boolean(process.env.WA_SCRM_17TRACK_KEY),
  enableBridge = process.env.WA_SCRM_V2_BRIDGE !== '0',
  pureV2 = process.env.WA_SCRM_PURE_V2 === '1',
  bridgePollMs = 8000,
}) {
  const dbPath = path.join(dir, 'crm.db');
  const store = openCrmStore(dbPath, { now });
  const perms = createPermissionEngine(store);
  const safeListUsers = () => {
    try { return site?.auth?.listUsers ? site.auth.listUsers() : []; } catch { return []; }
  };
  const router = createCrmRouter(store, { perms, listUsers: safeListUsers });
  const syncPermissionSeeds = () => {
    try { perms.ensureSeeded({ users: safeListUsers(), slots: router.listSlots({ includeDead: false }) }); } catch {}
  };
  syncPermissionSeeds();

  // Real-time event ring buffer & long-poll waiters (sub-100ms push on direct webhooks, sends, followups, pool changes).
  let eventSeq = 0;
  let draining = false;
  const eventLog = [];
  const EVENT_RING_MAX = 400;
  const eventWaiters = new Set();
  let compat = null;
  function pushEvent(evt) {
    const entry = { seq: ++eventSeq, at: store.isoNow(), ...evt };
    eventLog.push(entry);
    if (eventLog.length > EVENT_RING_MAX) eventLog.splice(0, eventLog.length - EVENT_RING_MAX);
    for (const wake of [...eventWaiters]) wake();
    try { compat?.onBridgeEvent(evt); } catch {}
    return entry;
  }
  function drain() {
    draining = true;
    for (const wake of [...eventWaiters]) wake();
    try { compat?.drain(); } catch {}
  }

  const bridge = createCrmBridge({ dir, store, router, pollMs: bridgePollMs, onEvent: pushEvent, now });
  compat = createV2Compat({
    dir,
    store,
    router,
    bridge,
    site,
    perms,
    pushEvent,
    readJsonBody,
    readRawBuffer,
    sendJson,
    requireBusiness,
    now,
  });
  if (enableBridge) bridge.start();

  function requireSignedIn(req) {
    const user = site.authenticate(req);
    if (!user) throw Object.assign(new Error('not-signed-in'), { code: 'not-signed-in' });
    if (user.mustChangePassword) throw Object.assign(new Error('password-change-required'), { code: 'password-change-required' });
    return user;
  }

  function requireBusiness(req) {
    const user = requireSignedIn(req);
    if (user.role === 'tech') throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
    return user;
  }

  function requireManager(req) {
    const user = requireBusiness(req);
    if (user.role !== 'supervisor' && user.role !== 'admin') throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
    return user;
  }

  function requireTechOp(req) {
    const user = requireSignedIn(req);
    if (user.role !== 'tech' && user.role !== 'admin') throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
    return user;
  }

  function integrationPlaceholders() {
    return {
      storefrontWebhook: {
        configured: Boolean(hubSecret),
        status: hubSecret ? 'active' : 'placeholder',
        endpoint: '/api/hub/events',
        label: hubSecret ? '已接入独立站 Webhook' : '待接入独立站 Webhook（占位就绪）',
      },
      emailChannel: {
        configured: Boolean(emailConfigured),
        status: emailConfigured ? 'active' : 'placeholder',
        label: emailConfigured ? '已接入 1 对 1 邮件通道' : '待接入邮件网关（占位就绪）',
      },
      tracking17: {
        configured: Boolean(tracking17Configured),
        status: tracking17Configured ? 'active' : 'placeholder',
        label: tracking17Configured ? '已接入 17TRACK 物流追踪' : '待接入 17TRACK 追踪（占位就绪）',
      },
      whatsappPool: {
        configured: true,
        status: 'active',
        label: 'WA 池化粘性路由与风控闸门已就绪',
      },
    };
  }

  // ---- Storefront / ERP / 17TRACK HMAC Webhook Handler (Placeholder-Ready) ----
  function verifyHubSignature(req, rawBody) {
    if (!hubSecret) throw Object.assign(new Error('hub-not-configured'), { code: 'hub-not-configured' });
    const tsRaw = String(req.headers['x-hub-timestamp'] || '').trim();
    const sigRaw = String(req.headers['x-hub-signature'] || '').trim();
    const tsNum = Number(tsRaw);
    if (!tsRaw || !Number.isFinite(tsNum) || !sigRaw.startsWith('sha256=')) {
      throw Object.assign(new Error('invalid-signature'), { code: 'invalid-signature' });
    }
    const tsMs = tsNum > 1e12 ? tsNum : tsNum * 1000;
    if (Math.abs(now() - tsMs) > HUB_REPLAY_WINDOW_MS) {
      throw Object.assign(new Error('stale-timestamp'), { code: 'stale-timestamp' });
    }
    const expected = crypto.createHmac('sha256', hubSecret).update(`${tsRaw}.${rawBody}`).digest('hex');
    const provided = sigRaw.slice('sha256='.length).toLowerCase();
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(provided, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw Object.assign(new Error('invalid-signature'), { code: 'invalid-signature' });
    }
  }

  function processHubEvent(payload) {
    const eventId = cleanStr(payload.event_id || payload.eventId || '', 160);
    const eventType = cleanStr(payload.event_type || payload.eventType || '', 80);
    const storeDomain = cleanStr(payload.store_domain || payload.storeDomain || '', 120).toLowerCase();
    if (!eventId || !eventType) throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
    if (store.hasWebhookEvent(eventId)) {
      return { ok: true, duplicate: true, eventId };
    }

    return store.transaction(() => {
      const cIn = payload.customer && typeof payload.customer === 'object' ? payload.customer : {};
      const phone = normalizePhone(cIn.phone || payload.phone || '').e164;
      const email = normalizeEmail(cIn.email || payload.email || '');
      const storeCid = cIn.store_customer_id ? `${storeDomain}:${cleanStr(cIn.store_customer_id, 120)}` : '';
      if (!phone && !email && !storeCid) {
        store.recordWebhookEvent({ eventId, eventType, storeDomain, status: 'ignored', errorCode: 'missing-identity' });
        return { ok: true, ignored: true, reason: 'missing-identity', eventId };
      }

      const up = store.upsertCustomer({
        name: cleanStr(cIn.name || '', 120),
        phone,
        email,
        storeCustomerKey: storeCid,
        address: cIn.address && typeof cIn.address === 'object' ? cIn.address : undefined,
        postalCode: cleanStr(cIn.postal_code || cIn.postalCode || '', 32),
        birthday: cIn.birthday || undefined,
        language: cleanStr(cIn.language || '', 40),
        poolStatus: 'public_pool',
        poolReason: storeDomain ? `storefront:${storeDomain}` : 'storefront_event',
        source: storeDomain || 'storefront',
        lastActivityAt: cleanStr(payload.occurred_at || payload.occurredAt || store.isoNow(), 40),
        actorUserId: 'hub_webhook',
      });
      const cuid = up.cuid;

      if (storeDomain) {
        store.upsertStoreProfile(cuid, storeDomain, {
          storeCustomerId: cIn.store_customer_id || cIn.storeCustomerId,
          mediaBuyer: cIn.media_buyer || cIn.mediaBuyer || payload.media_buyer || payload.mediaBuyer,
          attribution: cIn.attribution,
          firstVisitedAt: cIn.first_visited_at || cIn.firstVisitedAt,
          lastVisitedAt: cIn.last_visited_at || cIn.lastVisitedAt || payload.occurred_at,
          followedProducts: cIn.followed_products || cIn.followedProducts,
          viewedProducts: cIn.viewed_products || cIn.viewedProducts,
          cartItems: cIn.cart_items || cIn.cartItems,
          purchasedProducts: cIn.purchased_products || cIn.purchasedProducts,
        });
      }

      let orderResult = null;
      if (payload.order && typeof payload.order === 'object') {
        const o = payload.order;
        orderResult = store.upsertOrder({
          cuid,
          storeDomain,
          externalOrderId: o.external_order_id || o.externalOrderId || o.id || '',
          checkoutId: o.checkout_id || o.checkoutId || '',
          orderNumber: o.order_number || o.orderNumber || '',
          mediaBuyer: o.media_buyer || o.mediaBuyer || cIn.media_buyer || '',
          orderStatus: o.order_status || o.orderStatus || (eventType === 'checkout.abandoned' ? 'abandoned' : 'created'),
          fulfillmentStatus: o.fulfillment_status || o.fulfillmentStatus || 'unfulfilled',
          amount: o.amount !== undefined ? String(o.amount) : '',
          currency: o.currency || 'USD',
          items: Array.isArray(o.items) ? o.items : [],
          checkoutUrl: o.checkout_url || o.checkoutUrl || '',
          sourceUpdatedAt: o.updated_at || payload.occurred_at || store.isoNow(),
        });
        if (orderResult?.order && Array.isArray(o.shipments)) {
          for (const shp of o.shipments) {
            if (shp && (shp.tracking_number || shp.trackingNumber)) {
              store.upsertShipment(orderResult.order.id, {
                trackingNumber: shp.tracking_number || shp.trackingNumber,
                carrier: shp.carrier,
                status: shp.status,
                lastEventText: shp.last_event_text || shp.lastEventText,
                lastEventAt: shp.last_event_at || shp.lastEventAt,
                trackingUrl: shp.tracking_url || shp.trackingUrl,
                raw: shp,
              });
            }
          }
        }
      }

      // Optional store-assigned collaborator (cross-store repeat customer collision!)
      const customer = store.getCustomer(cuid);
      const storeAgent = cleanStr(payload.store_agent_user_id || payload.storeAgentUserId || '', 80);
      if (storeAgent && customer.ownerUserId && customer.ownerUserId !== storeAgent) {
        router.grantCollaborator({
          cuid,
          userId: storeAgent,
          actorUserId: 'hub_webhook',
          reason: `cross_store_order:${storeDomain || 'storefront'}`,
        });
        store.addNotification({
          userId: customer.ownerUserId,
          cuid,
          kind: 'cross_store_collision',
          title: `老客 ${customer.name || customer.primaryPhone || cuid} 在 ${storeDomain || '独立站'} 触发新动态`,
          body: `事件 ${eventType} 已归并到您名下，并自动授予 ${storeAgent} 协作权限。`,
          payload: { cuid, storeDomain, eventType, collaborator: storeAgent },
        });
        store.addNotification({
          userId: storeAgent,
          cuid,
          kind: 'cross_store_collision',
          title: `${storeDomain || '独立站'} 客户命中 ${customer.ownerUserId} 名下老客`,
          body: `您已获得 ${customer.name || cuid} 的协作权限，可直接查看上下文、沟通与跟进。`,
          payload: { cuid, storeDomain, eventType, ownerUserId: customer.ownerUserId },
        });
      }

      // GAP-WINDOW BLACKBOX ALERT: customer is unassigned in public/rescue pool and just generated storefront activity!
      if (!customer.ownerUserId) {
        const noteText = `独立站(${storeDomain || 'storefront'})事件：${eventType}`;
        store.db.prepare('UPDATE customers SET has_urgent_pool_activity = 1, urgent_activity_note = ?, last_activity_at = MAX(last_activity_at, ?), updated_at = ? WHERE cuid = ?')
          .run(noteText, store.isoNow(), store.isoNow(), cuid);
        store.addNotification({
          userId: '__supervisors__',
          cuid,
          kind: 'gap_window_storefront',
          title: `公海客户 ${customer.name || customer.primaryPhone || customer.primaryEmail || cuid} 产生独立站新动态`,
          body: noteText,
          payload: { cuid, storeDomain, eventType, previousOwnerUserId: customer.previousOwnerUserId },
        });
        if (customer.previousOwnerUserId) {
          store.addNotification({
            userId: customer.previousOwnerUserId,
            cuid,
            kind: 'gap_window_storefront',
            title: `原归属公海客户 ${customer.name || cuid} 产生独立站新动态`,
            body: noteText,
            payload: { cuid, storeDomain, eventType },
          });
        }
      }

      store.recordWebhookEvent({ eventId, eventType, storeDomain, status: 'processed' });
      return {
        ok: true,
        duplicate: false,
        eventId,
        cuid,
        createdCustomer: up.created,
        orderId: orderResult?.order?.id || null,
      };
    });
  }

  // ---- Query helpers for Business Endpoints ----
  function queryCustomersForUser(user, params) {
    const isMgr = user.role === 'admin' || user.role === 'supervisor';
    const limit = Math.max(1, Math.min(200, Math.floor(Number(params.get('limit')) || 50)));
    const offset = Math.max(0, Math.floor(Number(params.get('offset')) || 0));
    const q = cleanStr(params.get('q') || '', 80).toLowerCase();
    const tier = cleanStr(params.get('tier') || '', 8);
    const waStatus = cleanStr(params.get('waStatus') || '', 24);
    const poolStatus = cleanStr(params.get('poolStatus') || '', 24);
    const owner = cleanStr(params.get('owner') || '', 80);

    const clauses = [];
    const bind = [];

    if (!isMgr) {
      clauses.push('(c.owner_user_id = ? OR EXISTS (SELECT 1 FROM customer_permissions cp WHERE cp.cuid = c.cuid AND cp.user_id = ? AND cp.can_view = 1))');
      bind.push(user.username, user.username);
    } else if (owner) {
      clauses.push('c.owner_user_id = ?');
      bind.push(owner);
    }

    if (tier) { clauses.push('c.tier = ?'); bind.push(tier); }
    if (waStatus) { clauses.push('c.wa_status = ?'); bind.push(waStatus); }
    if (poolStatus) { clauses.push('c.pool_status = ?'); bind.push(poolStatus); }
    if (q) {
      const qDigits = q.replace(/\D/g, '');
      if (qDigits.length >= 4) {
        clauses.push("(LOWER(c.name) LIKE ? OR LOWER(c.primary_phone) LIKE ? OR REPLACE(REPLACE(REPLACE(REPLACE(c.primary_phone,'+',''),'-',''),' ',''),'(','') LIKE ? OR LOWER(c.primary_email) LIKE ? OR LOWER(c.notes) LIKE ? OR LOWER(c.cuid) LIKE ?)");
        const pat = `%${q}%`;
        bind.push(pat, pat, `%${qDigits}%`, pat, pat, pat);
      } else {
        clauses.push('(LOWER(c.name) LIKE ? OR LOWER(c.primary_phone) LIKE ? OR LOWER(c.primary_email) LIKE ? OR LOWER(c.notes) LIKE ? OR LOWER(c.cuid) LIKE ?)');
        const pat = `%${q}%`;
        bind.push(pat, pat, pat, pat, pat);
      }
    }

    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    const total = Number(store.db.prepare(`SELECT COUNT(*) AS cnt FROM customers c ${where}`).get(...bind)?.cnt) || 0;
    const rows = store.db.prepare(`SELECT c.* FROM customers c ${where} ORDER BY c.last_activity_at DESC LIMIT ? OFFSET ?`).all(...bind, limit, offset);
    const items = rows.map(row => {
      const cust = store.hydrateCustomer(row);
      const prefs = store.getUserCustomerPrefs(user.username, cust.cuid);
      const activeRoutes = router.getActiveRoutes(cust.cuid);
      const perm = isMgr ? { roleType: user.role } : store.getPermission(cust.cuid, user.username);
      return {
        ...cust,
        prefs,
        activeRoute: activeRoutes[0] || null,
        myRole: perm?.roleType || (cust.ownerUserId === user.username ? 'owner' : 'viewer'),
      };
    });
    return { total, limit, offset, items };
  }

  function queryPool(params) {
    const limit = Math.max(1, Math.min(200, Math.floor(Number(params.get('limit')) || 50)));
    const poolStatus = cleanStr(params.get('poolStatus') || 'all', 24);
    const priority = cleanStr(params.get('priority') || '', 8);
    const urgentOnly = params.get('urgentOnly') === '1' || params.get('urgentOnly') === 'true';

    const clauses = ['owner_user_id IS NULL'];
    const bind = [];
    if (poolStatus === 'rescue_pool' || poolStatus === 'public_pool') {
      clauses.push('pool_status = ?');
      bind.push(poolStatus);
    } else {
      clauses.push("pool_status IN ('rescue_pool', 'public_pool')");
    }
    if (priority && ['P0', 'P1', 'P2'].includes(priority)) {
      clauses.push('rescue_priority = ?');
      bind.push(priority);
    }
    if (urgentOnly) clauses.push('has_urgent_pool_activity = 1');

    const where = 'WHERE ' + clauses.join(' AND ');
    const total = Number(store.db.prepare(`SELECT COUNT(*) AS cnt FROM customers ${where}`).get(...bind)?.cnt) || 0;
    const rows = store.db.prepare(`SELECT * FROM customers ${where}
      ORDER BY has_urgent_pool_activity DESC,
        CASE rescue_priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END ASC,
        last_activity_at DESC
      LIMIT ?`).all(...bind, limit);
    const items = rows.map(r => {
      const cust = store.hydrateCustomer(r);
      const routes = router.getAllRoutes(cust.cuid);
      return { ...cust, routes };
    });
    return { total, items };
  }

  function queryOrdersForUser(user, params) {
    const isMgr = user.role === 'admin' || user.role === 'supervisor';
    const limit = Math.max(1, Math.min(200, Math.floor(Number(params.get('limit')) || 50)));
    const orderStatus = cleanStr(params.get('orderStatus') || '', 40);
    const fulfillmentStatus = cleanStr(params.get('fulfillmentStatus') || '', 40);
    const storeDomain = cleanStr(params.get('storeDomain') || '', 120).toLowerCase();
    const mediaBuyer = cleanStr(params.get('mediaBuyer') || '', 80);
    const q = cleanStr(params.get('q') || '', 80).toLowerCase();

    const clauses = [];
    const bind = [];
    if (!isMgr) {
      clauses.push('(c.owner_user_id = ? OR c.owner_user_id IS NULL OR EXISTS (SELECT 1 FROM customer_permissions cp WHERE cp.cuid = c.cuid AND cp.user_id = ? AND cp.can_view = 1))');
      bind.push(user.username, user.username);
    }
    if (orderStatus) { clauses.push('o.order_status = ?'); bind.push(orderStatus); }
    if (fulfillmentStatus) { clauses.push('o.fulfillment_status = ?'); bind.push(fulfillmentStatus); }
    if (storeDomain) { clauses.push('o.store_domain = ?'); bind.push(storeDomain); }
    if (mediaBuyer) { clauses.push('o.media_buyer = ?'); bind.push(mediaBuyer); }
    if (q) {
      clauses.push('(LOWER(o.order_number) LIKE ? OR LOWER(c.name) LIKE ? OR LOWER(c.primary_phone) LIKE ? OR LOWER(c.primary_email) LIKE ?)');
      const pat = `%${q}%`;
      bind.push(pat, pat, pat, pat);
    }

    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    const total = Number(store.db.prepare(`SELECT COUNT(*) AS cnt FROM orders o JOIN customers c ON c.cuid = o.cuid ${where}`).get(...bind)?.cnt) || 0;
    const rows = store.db.prepare(`SELECT o.*, c.name AS customer_name, c.primary_phone, c.primary_email, c.wa_status, c.owner_user_id, c.tier
      FROM orders o JOIN customers c ON c.cuid = o.cuid ${where}
      ORDER BY CASE WHEN o.fulfillment_status IN ('exception', 'expired') THEN 0 ELSE 1 END ASC, o.updated_at DESC
      LIMIT ?`).all(...bind, limit);
    const items = rows.map(r => {
      const ord = store.hydrateOrder(r);
      const shipments = store.db.prepare('SELECT * FROM order_shipments WHERE order_id = ? ORDER BY updated_at DESC').all(ord.id).map(s => ({
        id: s.id,
        trackingNumber: s.tracking_number,
        carrier: s.carrier,
        status: s.status,
        lastEventText: s.last_event_text,
        lastEventAt: s.last_event_at,
        trackingUrl: s.tracking_url,
        updatedAt: s.updated_at,
      }));
      return {
        ...ord,
        shipments,
        customer: {
          cuid: ord.cuid,
          name: r.customer_name,
          primaryPhone: r.primary_phone,
          primaryEmail: r.primary_email,
          waStatus: r.wa_status,
          ownerUserId: r.owner_user_id || null,
          tier: r.tier,
        },
      };
    });
    return {
      total,
      integration: integrationPlaceholders().storefrontWebhook,
      tracking17: integrationPlaceholders().tracking17,
      items,
    };
  }

  async function handle(req, res, pathname) {
    // External HMAC webhook (no cookie auth; uses HMAC-SHA256)
    if (pathname === '/api/hub/events') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' });
      try {
        const raw = await readRawBody(req);
        verifyHubSignature(req, raw);
        let parsed;
        try { parsed = JSON.parse(raw); } catch { throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' }); }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
        const outcome = processHubEvent(parsed);
        if (outcome?.cuid) pushEvent({ kind: 'hub.event', cuid: outcome.cuid });
        return sendJson(res, 200, outcome);
      } catch (err) {
        const status = ERROR_STATUS[err.code] || 500;
        return sendJson(res, status, { error: err.code || 'internal', ...(err.code === 'hub-not-configured' ? { placeholder: true } : {}) });
      }
    }

    // Internal Docker-network direct OpenWA -> Master webhook (no cookie auth; HMAC-SHA256 verified against openwa-<slot>.env; blocked at external Nginx!).
    const directHookMatch = /^\/api\/v2\/wa\/hook\/([a-z0-9][a-z0-9_-]{0,39})$/.exec(pathname);
    if (directHookMatch) {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' });
      try {
        const rawBuf = await readRawBuffer(req, MAX_BODY);
        const out = bridge.handleDirectWebhook(directHookMatch[1], rawBuf, req.headers['x-openwa-signature']);
        return sendJson(res, 200, out);
      } catch (err) {
        const status = ERROR_STATUS[err.code] || 500;
        return sendJson(res, status, { error: err.code || 'internal' });
      }
    }

    // Same-origin CSRF protection for all cookie-authenticated mutations
    if (req.method !== 'GET' && !sameOriginOk(req)) {
      req.resume();
      return sendJson(res, 403, { error: 'forbidden' });
    }

    const url = new URL(req.url, 'http://localhost');
    const isTechEndpoint = pathname.startsWith('/tech/api/v2/');
    if (isTechEndpoint) req._techScope = true;

    try {
      // ==================== TECH OPS ZERO-PII ROUTES (/tech/api/v2/*) ====================
      if (isTechEndpoint) {
        const actor = requireTechOp(req);
        const sub = pathname.slice('/tech/api/v2'.length);

        if (req.method === 'GET' && sub === '/status') {
          return sendJson(res, 200, {
            v2Enabled: true,
            scope: 'tech',
            zeroPii: true,
            integrations: integrationPlaceholders(),
            bridge: bridge.status(),
            metrics: store.summaryMetrics(),
          });
        }
        if (req.method === 'GET' && sub === '/slots') {
          if (url.searchParams.get('refresh') === '1') await bridge.refreshAllLiveSlots({ force: true }).catch(() => {});
          return sendJson(res, 200, {
            slots: router.listSlots({ poolTag: url.searchParams.get('poolTag') || '' }).map(sanitizeSlotForTech),
          });
        }
        if (req.method === 'POST' && sub === '/slots') {
          const body = await readJsonBody(req);
          const created = router.registerSlot({
            slotId: body.slotId,
            poolTag: body.poolTag || 'default',
            displayName: body.displayName || '',
            phoneE164: body.phoneE164 || '',
            lifecycleStage: body.lifecycleStage || 'warming',
            connectionState: body.connectionState || 'offline',
            warmingDays: body.warmingDays,
            hourlyColdLimit: body.hourlyColdLimit,
            dailyColdLimit: body.dailyColdLimit,
            actorUserId: actor.username,
          });
          const full = router.listSlots().find(s => s.slotId === created.slotId) || created;
          return sendJson(res, 201, { slot: sanitizeSlotForTech(full) });
        }
        const slotMatch = /^\/slots\/([a-z0-9][a-z0-9_-]{0,39})$/.exec(sub);
        if (req.method === 'PATCH' && slotMatch) {
          const body = await readJsonBody(req);
          router.updateSlotConfig(slotMatch[1], body, actor.username);
          const full = router.listSlots().find(s => s.slotId === slotMatch[1]);
          return sendJson(res, 200, { slot: sanitizeSlotForTech(full) });
        }
        const previewMatch = /^\/slots\/([a-z0-9][a-z0-9_-]{0,39})\/retire-preview$/.exec(sub);
        if (req.method === 'GET' && previewMatch) {
          return sendJson(res, 200, router.previewSlotRetirement(previewMatch[1]));
        }
        const retireMatch = /^\/slots\/([a-z0-9][a-z0-9_-]{0,39})\/retire$/.exec(sub);
        if (req.method === 'POST' && retireMatch) {
          const body = await readJsonBody(req);
          if (body.confirm !== true) throw Object.assign(new Error('confirm-required'), { code: 'confirm-required' });
          const summary = router.retireSlot({
            slotId: retireMatch[1],
            actorUserId: actor.username,
            reason: body.reason || 'banned',
            mode: body.mode || 'release_to_pool',
          });
          return sendJson(res, 200, { ok: true, summary });
        }
        if (req.method === 'POST' && sub === '/migration/dry-run') {
          const report = migrateV1ToV2({ sourceDir: dir, dryRun: true, now });
          return sendJson(res, 200, { ok: true, report });
        }
        return sendJson(res, 404, { error: 'not-found' });
      }

      // ==================== BUSINESS ROUTES (/api/v2/*) ====================
      const sub = pathname.slice('/api/v2'.length);

      if (sub.startsWith('/compat/')) {
        if (sub === '/compat/data' || sub === '/compat/wa/status') syncPermissionSeeds();
        const handled = await compat.handle(req, res, sub, url);
        if (handled !== false) return;
      }

      if (req.method === 'GET' && sub === '/status') {
        const user = requireBusiness(req);
        return sendJson(res, 200, {
          v2Enabled: true,
          scope: 'business',
          user: { username: user.username, name: user.name, role: user.role, site: user.site },
          integrations: integrationPlaceholders(),
          bridge: bridge.status(),
          metrics: store.summaryMetrics(),
        });
      }

      if (req.method === 'GET' && sub === '/dashboard') {
        const user = requireBusiness(req);
        return sendJson(res, 200, {
          summary: store.getDashboardSummary(user),
          slots: router.listSlots({ includeDead: false }),
          bridge: bridge.status(),
          integrations: integrationPlaceholders(),
        });
      }

      if (req.method === 'GET' && sub === '/events') {
        const user = requireBusiness(req);
        const after = Math.max(0, Math.floor(Number(url.searchParams.get('after')) || 0));
        const wait = Math.max(0, Math.min(25, Math.floor(Number(url.searchParams.get('wait')) || 0)));
        const visibleEvents = () => {
          const slice = eventLog.filter(e => e.seq > after);
          if (!slice.length) return null;
          const allowed = slice.filter(e => !e.cuid || router.canUserAccessCustomer(user, e.cuid, 'view'));
          return { events: allowed, last: slice[slice.length - 1].seq };
        };
        let found = visibleEvents();
        if (!found && wait > 0 && !draining) {
          await new Promise(resolve => {
            const release = () => {
              clearTimeout(t);
              eventWaiters.delete(release);
              req.off('close', release);
              resolve();
            };
            const t = setTimeout(release, wait * 1000);
            eventWaiters.add(release);
            req.on('close', release);
          });
          requireBusiness(req);
          if (draining) return sendJson(res, 200, { events: [], last: eventSeq });
          found = visibleEvents();
        }
        return sendJson(res, 200, found || { events: [], last: Math.max(after, eventSeq) });
      }

      if (req.method === 'GET' && sub === '/slots') {
        requireBusiness(req);
        if (url.searchParams.get('refresh') === '1') await bridge.refreshAllLiveSlots({ force: true }).catch(() => {});
        return sendJson(res, 200, {
          slots: router.listSlots({ poolTag: url.searchParams.get('poolTag') || '' }),
        });
      }

      // ---- Canary Feature Flags & Workspace Defs (Layer 2 + repName parity) ----
      if (req.method === 'GET' && sub === '/me/flags') {
        const user = requireBusiness(req);
        syncPermissionSeeds();
        const flag = store.getCanaryFlag(user.username);
        const isMgr = user.role === 'admin' || user.role === 'supervisor';
        return sendJson(res, 200, {
          username: user.username,
          role: user.role,
          pureV2,
          v2Workspace: pureV2 ? true : flag.v2Workspace,
          canPreviewV2: pureV2 || isMgr || flag.v2Workspace,
          updatedBy: flag.updatedBy,
          updatedAt: flag.updatedAt,
        });
      }

      if (req.method === 'GET' && sub === '/canary') {
        requireManager(req);
        const allUsers = typeof site.auth?.listUsers === 'function' ? site.auth.listUsers() : [];
        const flagsByUser = new Map(store.listCanaryFlags().map(f => [f.username, f]));
        const agents = allUsers
          .filter(u => u.role === 'agent')
          .map(u => {
            const f = flagsByUser.get(u.username);
            return {
              username: u.username,
              name: u.name,
              site: u.site || u.username,
              disabled: Boolean(u.disabled),
              v2Workspace: Boolean(f?.v2Workspace),
              updatedBy: f?.updatedBy || '',
              updatedAt: f?.updatedAt || null,
            };
          });
        return sendJson(res, 200, {
          agents,
          enabledCount: agents.filter(a => a.v2Workspace).length,
          bridge: bridge.status(),
          metrics: store.summaryMetrics(),
        });
      }

      const canaryMatch = /^\/canary\/([a-z0-9][a-z0-9_.-]{0,63})$/i.exec(sub);
      if (req.method === 'PUT' && canaryMatch) {
        const mgr = requireManager(req);
        if (mgr.role !== 'admin') throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
        const targetUser = canaryMatch[1].toLowerCase();
        const body = await readJsonBody(req);
        if (typeof body.v2Workspace !== 'boolean') throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
        const flag = store.setCanaryFlag(targetUser, { v2Workspace: body.v2Workspace, actorUserId: mgr.username });
        return sendJson(res, 200, { ok: true, flag });
      }

      if (req.method === 'GET' && sub === '/agents') {
        requireBusiness(req);
        const allUsers = typeof site.auth?.listUsers === 'function' ? site.auth.listUsers() : [];
        const agents = allUsers
          .filter(u => u.role !== 'tech' && !u.disabled)
          .map(u => ({ username: u.username, name: u.name, role: u.role, site: u.site || '' }));
        return sendJson(res, 200, { agents });
      }

      if (req.method === 'GET' && sub === '/workspace') {
        const user = requireBusiness(req);
        const defs = store.listUserWorkspaceDefs(user.username);
        const repRow = defs.find(d => d.kind === 'rep_name');
        const allUsers = typeof site.auth?.listUsers === 'function' ? site.auth.listUsers() : [];
        const agents = allUsers
          .filter(u => u.role !== 'tech' && !u.disabled)
          .map(u => ({ username: u.username, name: u.name, role: u.role, site: u.site || '' }));
        return sendJson(res, 200, {
          user: { username: user.username, name: user.name, role: user.role, site: user.site || '' },
          repName: cleanStr(repRow?.data?.repName || '', 40),
          chatGroups: defs.filter(d => d.kind === 'chat_group').map(d => ({ id: d.id, ...d.data })),
          privateTagGroups: defs.filter(d => d.kind === 'private_tag_group').map(d => ({ id: d.id, ...d.data })),
          privateTags: defs.filter(d => d.kind === 'private_tag').map(d => ({ id: d.id, ...d.data })),
          teamTagDefs: store.listTeamTagDefs(),
          canaryFlag: store.getCanaryFlag(user.username),
          agents,
          integrations: integrationPlaceholders(),
          bridge: bridge.status(),
        });
      }

      if (req.method === 'PUT' && sub === '/workspace/rep-name') {
        const user = requireBusiness(req);
        const body = await readJsonBody(req);
        const repName = cleanStr(body.repName || '', 40);
        store.upsertUserWorkspaceDef(user.username, 'rep_name', 'default', { repName });
        return sendJson(res, 200, { ok: true, repName });
      }

      if (req.method === 'PUT' && sub === '/workspace/defs') {
        const user = requireBusiness(req);
        const body = await readJsonBody(req);
        const kind = cleanStr(body.kind || '', 40);
        const itemId = cleanStr(body.id || '', 80);
        if (!['chat_group', 'private_tag_group', 'private_tag'].includes(kind) || !itemId || !body.data || typeof body.data !== 'object') {
          throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
        }
        store.upsertUserWorkspaceDef(user.username, kind, itemId, body.data);
        return sendJson(res, 200, { ok: true, kind, id: itemId, data: body.data });
      }

      if (req.method === 'DELETE' && sub === '/workspace/defs') {
        const user = requireBusiness(req);
        const body = await readJsonBody(req);
        const kind = cleanStr(body.kind || '', 40);
        const itemId = cleanStr(body.id || '', 80);
        if (!['chat_group', 'private_tag_group', 'private_tag'].includes(kind) || !itemId) {
          throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
        }
        store.deleteUserWorkspaceDef(user.username, kind, itemId);
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && sub === '/slots') {
        const mgr = requireManager(req);
        if (mgr.role !== 'admin') throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
        const body = await readJsonBody(req);
        const slot = router.registerSlot({ ...body, actorUserId: mgr.username });
        return sendJson(res, 201, { slot });
      }

      const bizSlotMatch = /^\/slots\/([a-z0-9][a-z0-9_-]{0,39})$/.exec(sub);
      if (req.method === 'PATCH' && bizSlotMatch) {
        const mgr = requireManager(req);
        const body = await readJsonBody(req);
        const slot = router.updateSlotConfig(bizSlotMatch[1], body, mgr.username);
        return sendJson(res, 200, { slot });
      }

      const bizRetirePreview = /^\/slots\/([a-z0-9][a-z0-9_-]{0,39})\/retire-preview$/.exec(sub);
      if (req.method === 'GET' && bizRetirePreview) {
        requireManager(req);
        return sendJson(res, 200, router.previewSlotRetirement(bizRetirePreview[1]));
      }

      const bizRetire = /^\/slots\/([a-z0-9][a-z0-9_-]{0,39})\/retire$/.exec(sub);
      if (req.method === 'POST' && bizRetire) {
        const mgr = requireManager(req);
        const body = await readJsonBody(req);
        if (body.confirm !== true) throw Object.assign(new Error('confirm-required'), { code: 'confirm-required' });
        const summary = router.retireSlot({
          slotId: bizRetire[1],
          actorUserId: mgr.username,
          reason: body.reason || 'banned',
          mode: body.mode || 'release_to_pool',
        });
        return sendJson(res, 200, { ok: true, summary });
      }

      if (req.method === 'GET' && sub === '/customers') {
        const user = requireBusiness(req);
        return sendJson(res, 200, queryCustomersForUser(user, url.searchParams));
      }

      if (req.method === 'POST' && sub === '/customers') {
        const user = requireBusiness(req);
        const body = await readJsonBody(req);
        const ownerUserId = user.role === 'agent' ? user.username : (cleanStr(body.ownerUserId || '', 80) || null);
        const resUp = store.upsertCustomer({
          ...body,
          ownerUserId,
          actorUserId: user.username,
          grantedReason: 'manual_create',
        });
        return sendJson(res, resUp.created ? 201 : 200, resUp);
      }

      const custMatch = /^\/customers\/(cuid_[a-z0-9_]{8,48})$/i.exec(sub);
      if (custMatch) {
        const cuid = custMatch[1];
        const user = requireBusiness(req);
        if (req.method === 'GET') {
          if (!router.canUserAccessCustomer(user, cuid, 'view')) throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
          const customer = store.getCustomer(cuid);
          if (!customer) throw Object.assign(new Error('not-found'), { code: 'not-found' });
          const storeProfiles = store.listStoreProfiles(cuid);
          const orders = store.db.prepare('SELECT * FROM orders WHERE cuid = ? ORDER BY updated_at DESC').all(cuid).map(store.hydrateOrder);
          const followups = store.db.prepare('SELECT * FROM followups WHERE cuid = ? ORDER BY status ASC, due_at ASC').all(cuid).map(store.hydrateFollowup);
          return sendJson(res, 200, {
            customer,
            prefs: store.getUserCustomerPrefs(user.username, cuid),
            routes: router.getAllRoutes(cuid),
            permissions: store.listPermissions(cuid),
            storeProfiles,
            storeProfilesPlaceholder: storeProfiles.length === 0 && !hubSecret,
            orders,
            followups,
            activities: store.listActivities(cuid),
            messages: store.listMessages(cuid, { limit: Number(url.searchParams.get('msgLimit')) || 200 }),
            integrations: integrationPlaceholders(),
          });
        }
        if (req.method === 'PATCH') {
          if (!router.canUserAccessCustomer(user, cuid, 'edit')) throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
          const body = await readJsonBody(req);
          const customer = store.patchCustomerGlobal(cuid, body, user.username);
          return sendJson(res, 200, { customer });
        }
      }

      const msgReactMatch = /^\/customers\/(cuid_[a-z0-9_]{8,48})\/messages\/([a-z0-9_]{6,80})\/react$/i.exec(sub);
      if (req.method === 'POST' && msgReactMatch) {
        const [, cuid, msgId] = msgReactMatch;
        const user = requireBusiness(req);
        if (!router.canUserAccessCustomer(user, cuid, 'message')) throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
        const msg = store.getMessageById(msgId);
        if (!msg || msg.cuid !== cuid) throw Object.assign(new Error('not-found'), { code: 'not-found' });
        const body = await readJsonBody(req);
        const out = await bridge.reactWhatsAppMessage({ cuid, message: msg, emoji: body.emoji || '', actorUserId: user.username });
        return sendJson(res, 200, out);
      }

      const custMessagesFile = /^\/customers\/(cuid_[a-z0-9_]{8,48})\/messages\/file$/i.exec(sub);
      if (req.method === 'POST' && custMessagesFile) {
        const cuid = custMessagesFile[1];
        const user = requireBusiness(req);
        if (!router.canUserAccessCustomer(user, cuid, 'message')) throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
        const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (ct !== 'application/octet-stream') {
          req.resume();
          throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
        }
        const buf = await readRawBuffer(req, MAX_UPLOAD_BODY);
        const nl = buf.subarray(0, 4096).indexOf(10);
        if (nl < 2) throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
        let details = null;
        try { details = JSON.parse(buf.subarray(0, nl).toString('utf8')); } catch {}
        if (!details || typeof details !== 'object' || Array.isArray(details)) {
          throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
        }
        const bytes = buf.subarray(nl + 1);
        const sent = await bridge.sendWhatsAppFile({
          cuid,
          bytes,
          mime: cleanStr(details.type || '', 100),
          filename: cleanStr(details.name || '', 140),
          caption: cleanStr(details.caption || '', 1000),
          requestId: cleanStr(details.requestId || '', 80),
          actorUserId: user.username,
          brandTag: cleanStr(details.brandTag || 'default', 40) || 'default',
          preferredSlotId: cleanStr(details.preferredSlotId || '', 40),
          allowWarmingFallback: details.allowWarmingFallback === true,
        });
        return sendJson(res, 201, sent);
      }

      const custAction = /^\/customers\/(cuid_[a-z0-9_]{8,48})\/(prefs|claim|assign|transfer|collaborators|route-preview|notes|messages|followups|avatar)$/i.exec(sub);
      if (custAction) {
        const [, cuid, action] = custAction;
        const user = requireBusiness(req);
        if (action === 'messages' && req.method === 'GET') {
          if (!router.canUserAccessCustomer(user, cuid, 'view')) throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
          const messages = store.listMessages(cuid, {
            channel: cleanStr(url.searchParams.get('channel') || '', 32),
            after: cleanStr(url.searchParams.get('after') || '', 40),
            limit: Number(url.searchParams.get('limit')) || 200,
          });
          return sendJson(res, 200, { messages });
        }
        if (action === 'messages' && req.method === 'POST') {
          if (!router.canUserAccessCustomer(user, cuid, 'message')) throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
          const body = await readJsonBody(req);
          const sent = await bridge.sendWhatsAppMessage({
            cuid,
            text: body.text,
            quotedMessageId: body.quotedMessageId || '',
            requestId: body.requestId || '',
            actorUserId: user.username,
            brandTag: cleanStr(body.brandTag || 'default', 40) || 'default',
            preferredSlotId: cleanStr(body.preferredSlotId || '', 40),
            allowWarmingFallback: body.allowWarmingFallback === true,
          });
          return sendJson(res, 201, sent);
        }
        if (action === 'followups' && req.method === 'POST') {
          if (!router.canUserAccessCustomer(user, cuid, 'followup')) throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
          const body = await readJsonBody(req);
          const fu = store.upsertFollowup({
            cuid,
            status: body.status || 'open',
            dueAt: body.dueAt || '',
            note: body.note || '',
            ownerUserId: cleanStr(body.ownerUserId || user.username, 80),
            createdBy: user.username,
            data: body.data && typeof body.data === 'object' ? body.data : {},
          });
          store.upsertActivity({
            cuid,
            text: `安排跟进：${cleanStr(body.note || body.dueAt || '待跟进', 160)}`,
            actor: user.name || user.username,
            timeLabel: '刚刚',
          });
          return sendJson(res, 201, { followup: fu });
        }
        if (action === 'avatar' && req.method === 'GET') {
          if (!router.canUserAccessCustomer(user, cuid, 'view')) throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
          const pic = await bridge.fetchCustomerAvatar({ cuid });
          if (!pic?.bytes) {
            res.writeHead(204, { ...SEC_HEADERS, 'Cache-Control': 'private, max-age=600' });
            return res.end();
          }
          res.writeHead(200, {
            'Content-Type': pic.mime,
            'Content-Length': pic.bytes.length,
            'Content-Security-Policy': "sandbox; default-src 'none'",
            'Cache-Control': 'private, max-age=3600',
            ...SEC_HEADERS,
          });
          return res.end(pic.bytes);
        }
        if (action === 'prefs' && req.method === 'PUT') {
          if (!router.canUserAccessCustomer(user, cuid, 'view')) throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
          const body = await readJsonBody(req);
          const prefs = store.setUserCustomerPrefs(user.username, cuid, body);
          return sendJson(res, 200, { prefs });
        }
        if (action === 'claim' && req.method === 'POST') {
          if (user.role !== 'agent') throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
          const customer = router.claimCustomer({ cuid, userId: user.username });
          return sendJson(res, 200, { ok: true, customer });
        }
        if (action === 'assign' && req.method === 'POST') {
          const mgr = requireManager(req);
          const body = await readJsonBody(req);
          const customer = router.assignCustomer({ cuid, targetUserId: body.targetUserId, actorUserId: mgr.username, reason: body.reason || 'supervisor_assign' });
          return sendJson(res, 200, { ok: true, customer });
        }
        if (action === 'transfer' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const customer = user.role === 'admin' || user.role === 'supervisor'
            ? router.assignCustomer({ cuid, targetUserId: body.toUserId, actorUserId: user.username, reason: body.reason || 'manager_transfer' })
            : router.transferOwnership({ cuid, fromUserId: user.username, toUserId: body.toUserId, keepPreviousAsCollaborator: Boolean(body.keepPreviousAsCollaborator), reason: body.reason || 'owner_handover' });
          return sendJson(res, 200, { ok: true, customer });
        }
        if (action === 'collaborators' && req.method === 'POST') {
          const c = store.getCustomer(cuid);
          if (!c) throw Object.assign(new Error('not-found'), { code: 'not-found' });
          const allowed = user.role === 'admin' || user.role === 'supervisor' || c.ownerUserId === user.username;
          if (!allowed) throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
          const body = await readJsonBody(req);
          const perm = router.grantCollaborator({ cuid, userId: body.userId, actorUserId: user.username, reason: body.reason || 'manual_collaborator' });
          return sendJson(res, 200, { ok: true, permission: perm });
        }
        if (action === 'route-preview' && req.method === 'POST') {
          if (!router.canUserAccessCustomer(user, cuid, 'view')) throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
          const body = await readJsonBody(req);
          const resolution = router.resolveOutboundRoute(cuid, {
            brandTag: body.brandTag || 'default',
            preferredSlotId: body.preferredSlotId || '',
            allowWarmingFallback: body.allowWarmingFallback !== false,
          });
          return sendJson(res, 200, resolution);
        }
        if (action === 'notes' && req.method === 'POST') {
          if (!router.canUserAccessCustomer(user, cuid, 'view')) throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
          const body = await readJsonBody(req);
          const text = cleanStr(body.text || '', 4000);
          if (!text) throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
          const resMsg = store.appendMessage({
            cuid,
            channel: 'internal_note',
            direction: 'system',
            senderUserId: user.username,
            bodyText: text,
            status: 'logged',
          });
          return sendJson(res, 201, resMsg);
        }
      }

      const msgTransMatch = /^\/messages\/([a-z0-9_]{6,80})\/translation$/i.exec(sub);
      if (req.method === 'PATCH' && msgTransMatch) {
        const user = requireBusiness(req);
        const msg = store.getMessageById(msgTransMatch[1]);
        if (!msg) throw Object.assign(new Error('not-found'), { code: 'not-found' });
        if (!router.canUserAccessCustomer(user, msg.cuid, 'view')) throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
        const body = await readJsonBody(req);
        const updated = store.updateMessageTranslation(msg.id, cleanStr(body.translatedText || '', 8000));
        return sendJson(res, 200, { message: updated });
      }

      const mediaTranscribeMatch = /^\/media\/([a-z0-9_]{6,80})\/transcribe$/i.exec(sub);
      if (req.method === 'POST' && mediaTranscribeMatch) {
        const user = requireBusiness(req);
        const msg = store.getMessageById(mediaTranscribeMatch[1]);
        if (!msg) throw Object.assign(new Error('not-found'), { code: 'not-found' });
        if (!router.canUserAccessCustomer(user, msg.cuid, 'view')) throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
        const out = await bridge.transcribeMessageAudio({ message: msg });
        return sendJson(res, 200, out);
      }

      const mediaMatch = /^\/media\/([a-z0-9_]{6,80})$/i.exec(sub);
      if (req.method === 'GET' && mediaMatch) {
        const user = requireBusiness(req);
        const msg = store.getMessageById(mediaMatch[1]);
        if (!msg) throw Object.assign(new Error('not-found'), { code: 'not-found' });
        if (!router.canUserAccessCustomer(user, msg.cuid, 'view')) throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
        const found = await bridge.fetchMessageMedia({ message: msg });
        const shown = Boolean(found.kind) && url.searchParams.get('download') !== '1';
        const fileName = found.name || (found.kind ? 'whatsapp.' + (MEDIA_FILE[found.kind] || 'bin') : 'whatsapp-file');
        res.writeHead(200, {
          'Content-Type': shown ? found.kind : 'application/octet-stream',
          'Content-Length': found.bytes.length,
          'Content-Disposition': shown ? 'inline' : `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
          'Content-Security-Policy': "sandbox; default-src 'none'",
          'Cache-Control': 'private, max-age=31536000, immutable',
          ...SEC_HEADERS,
        });
        return res.end(found.bytes);
      }

      if (req.method === 'GET' && sub === '/followups') {
        const user = requireBusiness(req);
        const items = store.listFollowups({
          user,
          status: cleanStr(url.searchParams.get('status') || '', 24),
          cuid: cleanStr(url.searchParams.get('cuid') || '', 80),
          limit: Number(url.searchParams.get('limit')) || 100,
        });
        return sendJson(res, 200, { items });
      }

      const fuMatch = /^\/followups\/([a-z0-9_]{4,80})$/i.exec(sub);
      if (req.method === 'PATCH' && fuMatch) {
        const user = requireBusiness(req);
        const existing = store.getFollowupById(fuMatch[1]);
        if (!existing) throw Object.assign(new Error('not-found'), { code: 'not-found' });
        if (!router.canUserAccessCustomer(user, existing.cuid, 'followup')) throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
        const body = await readJsonBody(req);
        const nextStatus = body.status !== undefined ? body.status : existing.status;
        const completedAt = nextStatus === 'done'
          ? (existing.completedAt || store.isoNow())
          : (nextStatus === 'open' ? null : existing.completedAt);
        const updated = store.upsertFollowup({
          id: existing.id,
          cuid: existing.cuid,
          status: nextStatus,
          dueAt: body.dueAt !== undefined ? body.dueAt : existing.dueAt,
          note: body.note !== undefined ? body.note : existing.note,
          ownerUserId: body.ownerUserId !== undefined ? body.ownerUserId : existing.ownerUserId,
          completedAt,
          data: body.data !== undefined ? body.data : existing.data,
        });
        if (nextStatus !== existing.status) {
          store.upsertActivity({
            cuid: existing.cuid,
            text: `更新跟进状态为 ${nextStatus}${updated.note ? '：' + updated.note.slice(0, 80) : ''}`,
            actor: user.name || user.username,
            timeLabel: '刚刚',
          });
        }
        return sendJson(res, 200, { followup: updated });
      }

      if (req.method === 'GET' && sub === '/pool') {
        requireBusiness(req);
        return sendJson(res, 200, queryPool(url.searchParams));
      }

      if (req.method === 'GET' && sub === '/orders') {
        const user = requireBusiness(req);
        return sendJson(res, 200, queryOrdersForUser(user, url.searchParams));
      }

      if (req.method === 'GET' && sub === '/notifications') {
        const user = requireBusiness(req);
        const isMgr = user.role === 'admin' || user.role === 'supervisor';
        const items = store.listNotifications(user.username, {
          includeSupervisorBroadcast: isMgr,
          unreadOnly: url.searchParams.get('unreadOnly') === '1',
          limit: Number(url.searchParams.get('limit')) || 50,
        });
        return sendJson(res, 200, { items });
      }

      const ntfRead = /^\/notifications\/([a-z0-9_]+)\/read$/i.exec(sub);
      if (req.method === 'POST' && ntfRead) {
        const user = requireBusiness(req);
        const isMgr = user.role === 'admin' || user.role === 'supervisor';
        store.markNotificationRead(ntfRead[1], user.username, isMgr);
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && sub === '/migration/dry-run') {
        requireManager(req);
        const report = migrateV1ToV2({ sourceDir: dir, dryRun: true, now });
        return sendJson(res, 200, { ok: true, report });
      }

      if (req.method === 'POST' && sub === '/migration/sync') {
        const mgr = requireManager(req);
        if (mgr.role !== 'admin') throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
        const report = migrateV1ToV2({ sourceDir: dir, targetDbPath: dbPath, dryRun: false, now });
        syncPermissionSeeds();
        pushEvent({ kind: 'migration.sync' });
        return sendJson(res, 200, { ok: true, report });
      }

      // ---- Flat Dot-Namespace Hierarchical Permission Engine (/api/v2/permissions/*) ----
      if (sub === '/permissions' && req.method === 'GET') {
        requireManager(req);
        syncPermissionSeeds();
        const subjectFilter = url.searchParams.get('subject') || '';
        const users = safeListUsers().map(u => ({ username: u.username, name: u.name, role: u.role, disabled: Boolean(u.disabled) }));
        const slots = router.listSlots({ includeDead: true }).map(s => ({
          slotId: s.slotId,
          displayName: s.displayName,
          phoneE164: s.phoneE164,
          lifecycleStage: s.lifecycleStage,
          connectionState: s.connectionState,
          inboundAgents: perms.resolveSlotInboundAgents(s.slotId, users),
        }));
        const rules = perms.listRules(subjectFilter ? { subject: subjectFilter } : {});
        return sendJson(res, 200, {
          ok: true,
          rules,
          exported: perms.exportConfig(),
          catalog: perms.NODE_CATALOG,
          users,
          slots,
        });
      }

      if (sub === '/permissions/rule' && req.method === 'PUT') {
        const actor = requireManager(req);
        if (actor.role !== 'admin') throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
        const body = await readJsonBody(req);
        const saved = perms.setRule({
          subject: body.subject,
          node: body.node,
          effect: body.effect,
          note: body.note || '',
          actorUserId: actor.username,
        });
        pushEvent({ kind: 'permissions.updated', subject: saved.subject });
        return sendJson(res, 200, { ok: true, rule: saved });
      }

      if (sub === '/permissions/rule' && req.method === 'DELETE') {
        const actor = requireManager(req);
        if (actor.role !== 'admin') throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
        const body = await readJsonBody(req);
        const removed = perms.deleteRule({
          subject: body.subject,
          node: body.node,
          actorUserId: actor.username,
        });
        pushEvent({ kind: 'permissions.updated', subject: removed.subject });
        return sendJson(res, 200, { ok: true, ...removed });
      }

      if (sub === '/permissions/subject' && req.method === 'PUT') {
        const actor = requireManager(req);
        if (actor.role !== 'admin') throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
        const body = await readJsonBody(req);
        const list = perms.replaceSubjectRules({
          subject: body.subject,
          rules: body.rules,
          actorUserId: actor.username,
        });
        pushEvent({ kind: 'permissions.updated', subject: body.subject });
        return sendJson(res, 200, { ok: true, rules: list });
      }

      if (sub === '/permissions/export' && req.method === 'GET') {
        const actor = requireManager(req);
        if (actor.role !== 'admin') throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
        syncPermissionSeeds();
        return sendJson(res, 200, perms.exportConfig());
      }

      if (sub === '/permissions/import' && req.method === 'POST') {
        const actor = requireManager(req);
        if (actor.role !== 'admin') throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
        const body = await readJsonBody(req);
        const mode = body.mode === 'merge' ? 'merge' : 'replace';
        const config = body.config && typeof body.config === 'object' ? body.config : body;
        const exported = perms.importConfig(config, { mode, actorUserId: actor.username });
        pushEvent({ kind: 'permissions.updated', mode });
        return sendJson(res, 200, { ok: true, exported });
      }

      if (sub === '/permissions/explain' && req.method === 'POST') {
        requireManager(req);
        syncPermissionSeeds();
        const body = await readJsonBody(req);
        const targetNode = cleanStr(body.node || '', 160);
        if (!targetNode) throw Object.assign(new Error('invalid-permission-node'), { code: 'invalid-permission-node' });
        const users = safeListUsers();
        let targetUser = null;
        if (body.username) {
          targetUser = users.find(u => u.username === body.username) || { username: cleanStr(body.username, 64), role: cleanStr(body.role || 'agent', 24) };
        } else if (body.role) {
          targetUser = { username: '', role: cleanStr(body.role, 24) };
        } else {
          throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
        }
        return sendJson(res, 200, { ok: true, user: { username: targetUser.username, role: targetUser.role }, result: perms.explain(targetUser, targetNode) });
      }

      return sendJson(res, 404, { error: 'not-found' });
    } catch (err) {
      if (req.aborted || err?.code === 'ECONNRESET' || err?.message === 'aborted') {
        if (!res.writableEnded) try { res.end(); } catch {}
        return;
      }
      const code = err?.code || 'internal';
      const status = ERROR_STATUS[code] || 500;
      if (status === 500) {
        console.error(`crm-v2 request failed route=${req.method} ${pathname} error=${err?.code || err?.message || err}`);
      }
      const extra = {};
      if (err?.reason) extra.reason = err.reason;
      if (err?.slotId) extra.slotId = err.slotId;
      if (err?.upstreamStatus) extra.upstreamStatus = err.upstreamStatus;
      return sendJson(res, status, { error: code, ...extra });
    }
  }

  async function handleSiteCompat(req, res, targetSiteId, subPath) {
    if (req.method !== 'GET' && !sameOriginOk(req)) {
      req.resume();
      return sendJson(res, 403, { error: 'forbidden' });
    }
    const url = new URL(req.url, 'http://localhost');
    try {
      await compat.handleSiteCompat(req, res, targetSiteId, subPath, url);
    } catch (err) {
      const code = err?.code || 'internal';
      const status = ERROR_STATUS[code] || 500;
      return sendJson(res, status, { error: code });
    }
  }

  const PURE_V2_SITE_ROUTES = new Set([
    '/api/auth/sites/overview',
    '/api/auth/sites/customers',
    '/api/auth/sites/data',
    '/api/auth/sites/media',
    '/api/site/tech/overview',
    '/tech/api/site/tech/overview',
  ]);
  const isPureV2SiteRoute = (pathname, method = 'GET') => method === 'GET' && PURE_V2_SITE_ROUTES.has(pathname);

  async function handlePureV2SiteRoute(req, res, pathname) {
    const url = new URL(req.url || '/', 'http://localhost');
    const parseTz = () => {
      const rawTz = url.searchParams.get('tzOffset');
      const parsedTz = rawTz !== null && /^-?\d+$/.test(rawTz.trim()) ? Number(rawTz.trim()) : undefined;
      return Number.isFinite(parsedTz) && parsedTz >= -840 && parsedTz <= 840 ? parsedTz : undefined;
    };
    try {
      if (pathname === '/api/site/tech/overview' || pathname === '/tech/api/site/tech/overview') {
        if (pathname.startsWith('/tech/')) req._techScope = true;
        const actor = requireTechOp(req);
        const body = await compat.buildPureV2TechOverview({ workspaces: workspaces || site?.workspaces || null });
        console.log(`site tech overview read (pure-v2) user=${actor.username} sites=${body.ops.sites.length}`);
        return sendJson(res, 200, body);
      }
      if (pathname === '/api/auth/sites/overview') {
        const actor = requireManager(req);
        const body = await compat.buildPureV2SitesOverview({ workspaces: workspaces || site?.workspaces || null, tzOffset: parseTz() });
        console.log(`site overview read (pure-v2) user=${actor.username} sites=${body.sites.length}`);
        return sendJson(res, 200, body);
      }
      if (pathname === '/api/auth/sites/customers') {
        const actor = requireManager(req);
        const body = compat.buildPureV2SitesCustomers({ tzOffset: parseTz() });
        console.log(`site customers read (pure-v2) user=${actor.username} customers=${body.totalCustomers} collisions=${body.collisionPhones}`);
        return sendJson(res, 200, body);
      }
      if (pathname === '/api/auth/sites/data') {
        const actor = requireManager(req);
        const targetSite = url.searchParams.get('site') || '';
        if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(targetSite) || ['master', 'gateway', 'provisioner'].includes(targetSite)) {
          throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
        }
        const asked = url.searchParams.get('fields');
        const fields = asked === null ? null : asked.split(',');
        if (fields && (fields.length > 20 || !fields.every(f => /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(f)))) {
          throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
        }
        const doc = compat.buildCompatDocument({ username: targetSite, name: targetSite, role: 'agent' });
        console.log(`site data read (pure-v2) user=${actor.username} role=${actor.role} site=${targetSite} fields=${fields ? fields.join(',') : 'all'}`);
        if (!fields) return sendJson(res, 200, doc);
        const slim = {};
        for (const f of fields) if (Object.hasOwn(doc.data, f)) slim[f] = doc.data[f];
        return sendJson(res, 200, { version: doc.version, data: slim });
      }
      if (pathname === '/api/auth/sites/media') {
        requireManager(req);
        const targetSite = url.searchParams.get('site') || '';
        const account = url.searchParams.get('account') || '';
        const chat = url.searchParams.get('chat') || '';
        const msgId = url.searchParams.get('id') || '';
        if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(targetSite) || ['master', 'gateway', 'provisioner'].includes(targetSite) || !account || !chat || !msgId) {
          throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
        }
        return await compat.servePureV2SiteMedia(req, res, {
          targetSite, account, chat, msgId,
          download: url.searchParams.get('download') === '1',
        });
      }
      return sendJson(res, 404, { error: 'not-found' });
    } catch (err) {
      const code = err?.code || 'internal';
      const status = ERROR_STATUS[code] || 500;
      if (status === 500) console.error(`pure-v2 site route failed route=${req.method} ${pathname} error=${err?.code || err?.message || err}`);
      return sendJson(res, status, { error: code });
    }
  }

  return {
    handle,
    handleSiteCompat,
    isPureV2SiteRoute,
    handlePureV2SiteRoute,
    pureV2,
    store,
    perms,
    router,
    bridge,
    pushEvent,
    drain,
    close: () => { drain(); bridge.stop(); store.close(); },
  };
}

module.exports = {
  createCrmV2Api,
};
