'use strict';

const crypto = require('node:crypto');
const { withTransaction } = require('./crm-hub-db.cjs');
const {
  normalizeDomain,
  normalizeEmail,
  normalizePhone,
  normalizeOrderNumberKey,
  toIsoUtc,
  parseIsoMs,
  isNewerOrEqual,
  safeJsonParse,
  signGetHeaders,
} = require('./crm-hub-shared.cjs');

const FOURTEEN_DAYS_MS = 14 * 86400 * 1000;
const REVISIT_DEDUP_MS = 5 * 60 * 1000;
const REFRESH_COOLDOWN_MS = 30 * 1000;
const REPURCHASE_TAG = '已签收·待复购关怀';

function createCrmHubService(db, opts = {}) {
  const abandonedCooldownMs = opts.abandonedCooldownMs ?? 25 * 60 * 1000;
  const omsBaseUrl = String(opts.omsBaseUrl ?? process.env.WA_SCRM_OMS_URL ?? '').replace(/\/+$/, '');
  const omsSecret = String(opts.omsSecret ?? process.env.WA_SCRM_OMS_SECRET ?? process.env.OMS_SCRM_SHARED_SECRET ?? 'dev-scrm-secret');
  const storefrontSecret = String(opts.storefrontSecret ?? process.env.WA_SCRM_STOREFRONT_SECRET ?? process.env.OMS_WEBHOOK_SECRET ?? 'dev-storefront-secret');
  const onBroadcast = typeof opts.onBroadcast === 'function' ? opts.onBroadcast : () => {};
  const refreshTimestamps = new Map(); // customerId -> lastMs

  function resolveStore(rawStoreId, rawStoreDomain) {
    const dom = normalizeDomain(rawStoreDomain);
    const sid = String(rawStoreId || '').trim();
    let row = null;
    if (sid) row = db.prepare(`SELECT * FROM crm_stores WHERE store_id = ?`).get(sid);
    if (!row && dom) row = db.prepare(`SELECT * FROM crm_stores WHERE store_domain = ?`).get(dom);
    if (row) {
      return {
        storeId: row.store_id,
        storeDomain: row.store_domain,
        mediaBuyer: row.media_buyer,
        mediaBuyerLabel: row.media_buyer_label || row.media_buyer,
        assignedSite: row.assigned_site || row.media_buyer,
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

  function getUserBoundStoreIds(user) {
    if (!user) return [];
    if (user.role === 'tech') return [];
    if (user.role === 'admin' || user.role === 'supervisor') return null; // full access
    const explicit = db.prepare(`SELECT store_id FROM crm_user_store_bindings WHERE username = ?`).all(user.username).map((r) => r.store_id);
    if (explicit.length > 0) return explicit;
    const site = String(user.site || '').trim().toLowerCase();
    const uname = String(user.username || '').trim().toLowerCase();
    const derived = db.prepare(`
      SELECT store_id FROM crm_stores
      WHERE lower(assigned_site) IN (?, ?) OR lower(media_buyer) IN (?, ?)
    `).all(site, uname, site, uname).map((r) => r.store_id);
    return Array.from(new Set(derived));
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

    if (user.site) {
      const hitWa = db.prepare(`
        SELECT 1 FROM crm_wa_touchpoints
        WHERE customer_id IN (${ph}) AND site_id = ?
        LIMIT 1
      `).get(...memberIds, user.site);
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
    nowIso = new Date().toISOString(),
  }) {
    const normPhone = normalizePhone(phone);
    const normEmail = normalizeEmail(email);
    const store = resolveStore(storeId, storeDomain);
    const cleanStoreCid = storeCustomerId ? String(storeCustomerId).trim() : null;
    const storeCidKey = cleanStoreCid && store.storeDomain ? `${store.storeDomain}:${cleanStoreCid}` : null;

    const findById = (kind, val) => {
      if (!val) return null;
      const row = db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = ? AND normalized_value = ?`).get(kind, val);
      return row ? row.customer_id : null;
    };

    const byPhone = findById('phone', normPhone);
    const byEmail = findById('email', normEmail);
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
          tags_json, notes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)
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
        mediaBuyer || store.mediaBuyer || '',
        waStatus || (normPhone ? 'unknown' : 'unregistered'),
        JSON.stringify(Array.from(new Set(incomingTags))),
        nowIso,
        nowIso
      );
    } else {
      const existing = db.prepare(`SELECT * FROM crm_customers WHERE id = ?`).get(targetId);
      const mergedTags = Array.from(new Set([...safeJsonParse(existing.tags_json, []), ...incomingTags]));
      const nextName =
        displayName && (!existing.name || existing.name === existing.primary_phone || existing.name === existing.primary_email || existing.name === existing.id)
          ? displayName
          : existing.name || displayName;
      db.prepare(`
        UPDATE crm_customers SET
          name = ?,
          first_name = COALESCE(?, first_name),
          last_name = COALESCE(?, last_name),
          primary_phone = COALESCE(primary_phone, ?),
          primary_email = COALESCE(primary_email, ?),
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
        normEmail,
        birthday || null,
        language ? String(language).trim() : null,
        address ? JSON.stringify(address) : null,
        mediaBuyer || store.mediaBuyer || '',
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
      `).run(targetId, store.storeId, store.storeDomain, mediaBuyer || store.mediaBuyer || '', cleanStoreCid, nowIso, nowIso);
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

  /**
   * PRD SCRM-002: Search candidates by order number (#DH-10982), email, phone, or name for manual soft-link merge.
   */
  function searchIdentitiesForLink(rawQuery) {
    const q = String(rawQuery || '').trim();
    if (!q) return [];
    const ordKey = normalizeOrderNumberKey(q);
    const normPhone = normalizePhone(q);
    const normEmail = normalizeEmail(q);
    const like = `%${q}%`;

    const matchedIds = new Set();
    if (ordKey) {
      for (const r of db.prepare(`SELECT DISTINCT customer_id FROM scrm_orders_mirror WHERE order_number_key = ? OR order_number LIKE ? LIMIT 20`).all(ordKey, like)) {
        matchedIds.add(resolveCluster(r.customer_id).rootId);
      }
    }
    if (normPhone) {
      for (const r of db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'phone' AND normalized_value = ?`).all(normPhone)) {
        matchedIds.add(resolveCluster(r.customer_id).rootId);
      }
    }
    if (normEmail) {
      for (const r of db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'email' AND normalized_value = ?`).all(normEmail)) {
        matchedIds.add(resolveCluster(r.customer_id).rootId);
      }
    }
    for (const r of db.prepare(`SELECT id FROM crm_customers WHERE name LIKE ? OR primary_email LIKE ? OR primary_phone LIKE ? LIMIT 20`).all(like, like, like)) {
      matchedIds.add(resolveCluster(r.id).rootId);
    }

    const out = [];
    for (const rootId of matchedIds) {
      if (!rootId) continue;
      const { memberIds } = resolveCluster(rootId);
      const ph = memberIds.map(() => '?').join(', ');
      const members = db.prepare(`SELECT * FROM crm_customers WHERE id IN (${ph})`).all(...memberIds);
      const root = members.find((m) => m.id === rootId) || members[0];
      const recentOrders = db.prepare(`
        SELECT oms_order_id, order_number, store_id, store_domain, order_status, fulfillment_status, amount, currency, placed_at
        FROM scrm_orders_mirror
        WHERE customer_id IN (${ph})
        ORDER BY COALESCE(placed_at, synced_at) DESC
        LIMIT 5
      `).all(...memberIds);
      const phones = Array.from(new Set(members.map((m) => m.primary_phone).filter(Boolean)));
      const emails = Array.from(new Set(members.map((m) => m.primary_email).filter(Boolean)));
      out.push({
        customerId: rootId,
        name: root.name,
        primaryPhone: phones[0] || null,
        primaryEmail: emails[0] || null,
        phones,
        emails,
        recentOrders: recentOrders.map((o) => ({
          omsOrderId: o.oms_order_id,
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
    const primaryPhones = db.prepare(`SELECT DISTINCT primary_phone FROM crm_customers WHERE id IN (${pPh}) AND primary_phone IS NOT NULL`).all(...primaryCluster.memberIds).map((r) => r.primary_phone);
    const linkedPhones = db.prepare(`SELECT DISTINCT primary_phone FROM crm_customers WHERE id IN (${lPh}) AND primary_phone IS NOT NULL`).all(...linkedCluster.memberIds).map((r) => r.primary_phone);
    const conflictingPhone = linkedPhones.find((p) => primaryPhones.length > 0 && !primaryPhones.includes(p));
    if (conflictingPhone && !force) {
      return {
        ok: false,
        requiresConfirm: true,
        conflictPhone: conflictingPhone,
        message: `该档案已关联另一个手机号 ${conflictingPhone}，是否确认合并为同一客户多号码？`,
      };
    }

    const nowIso = new Date().toISOString();
    const linkId = `lnk_${crypto.randomUUID().replace(/-/g, '')}`;
    withTransaction(db, () => {
      db.prepare(`
        INSERT INTO crm_identity_links(
          id, primary_customer_id, linked_customer_id, linked_by_user_id, linked_by_name, link_reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        linkId,
        primaryCluster.rootId,
        linkedCluster.rootId,
        actor?.username || 'system',
        actor?.name || actor?.username || 'system',
        reason,
        nowIso
      );
      addTimeline({
        customerId: primaryCluster.rootId,
        category: 'merge',
        title: '人工软关联身份合并',
        detail: `由 ${actor?.name || actor?.username || 'system'} 关联档案 ${linkedCluster.rootId}`,
        actor: actor?.username || 'system',
        meta: { linkId, linkedCustomerId: linkedCluster.rootId, reason },
        occurredAt: nowIso,
      });
    });

    onBroadcast(primaryCluster.rootId, { type: 'customer:updated', customerId: primaryCluster.rootId, reason: 'identity_linked' });
    return { ok: true, linkId, rootId: primaryCluster.rootId, linkedCustomerId: linkedCluster.rootId };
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
        mediaBuyer: snap.mediaBuyer || store.mediaBuyer,
        tags: snap.tags,
        nowIso,
      });

      const cid = resolved.customerId;
      const existingFp = db.prepare(`SELECT updated_at, followed_products_json, viewed_products_json, cart_items_json, purchased_products_json, tags_json FROM crm_customer_fingerprints WHERE customer_id = ? AND store_domain = ?`).get(cid, store.storeDomain);
      if (existingFp && !isNewerOrEqual(incomingUpdatedAt, existingFp.updated_at)) {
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

      db.prepare(`
        INSERT INTO crm_customer_fingerprints(
          customer_id, store_id, store_domain, store_customer_id, media_buyer,
          attribution_json, first_visited_at, last_visited_at,
          followed_products_json, viewed_products_json, cart_items_json,
          purchased_products_json, tags_json, updated_at, synced_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(customer_id, store_domain) DO UPDATE SET
          store_id = excluded.store_id,
          store_customer_id = COALESCE(excluded.store_customer_id, crm_customer_fingerprints.store_customer_id),
          media_buyer = CASE WHEN excluded.media_buyer != '' THEN excluded.media_buyer ELSE crm_customer_fingerprints.media_buyer END,
          attribution_json = COALESCE(excluded.attribution_json, crm_customer_fingerprints.attribution_json),
          first_visited_at = COALESCE(crm_customer_fingerprints.first_visited_at, excluded.first_visited_at),
          last_visited_at = COALESCE(excluded.last_visited_at, crm_customer_fingerprints.last_visited_at),
          followed_products_json = excluded.followed_products_json,
          viewed_products_json = excluded.viewed_products_json,
          cart_items_json = excluded.cart_items_json,
          purchased_products_json = excluded.purchased_products_json,
          tags_json = excluded.tags_json,
          updated_at = excluded.updated_at,
          synced_at = excluded.synced_at
      `).run(
        cid,
        store.storeId,
        store.storeDomain,
        cleanStoreCid,
        snap.mediaBuyer || store.mediaBuyer || '',
        snap.attribution ? JSON.stringify(snap.attribution) : null,
        toIsoUtc(snap.firstVisitedAt, null),
        toIsoUtc(snap.lastVisitedAt, null),
        JSON.stringify(followed),
        JSON.stringify(viewed),
        JSON.stringify(cart),
        JSON.stringify(purchased),
        JSON.stringify(fpTags),
        incomingUpdatedAt,
        nowIso
      );

      // 5-minute server-side defensive revisit throttle (SCRM-004 rule 2)
      let throttledNotify = false;
      if (eventType === 'customer.revisited') {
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

      return { ok: true, duplicate: false, customerId: cid, throttledNotify };
    });

    if (!result.duplicate && !result.ignoredOutdated && !result.throttledNotify) {
      const rootCid = resolveCluster(result.customerId).rootId || result.customerId;
      onBroadcast(rootCid, { type: 'fingerprint:updated', customerId: rootCid });
    }
    return result;
  }

  /**
   * PRD SCRM-005 & SCRM-006: Ingest standardized OrderPayload from OMS (Webhook OR Cursor Pull),
   * mirror order, and execute Automated Todo Engine.
   */
  function ingestOmsEvent({ eventId = null, eventType = 'hq.order.upserted', envelope, nowIso = new Date().toISOString() }) {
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
    const rawStatus = String(rawOrder.orderStatus || '').trim().toLowerCase();
    const normOrderStatus = (rawStatus === 'trash' || rawStatus === 'deleted') ? 'cancelled' : (rawOrder.orderStatus || (eventType === 'checkout.abandoned' ? 'abandoned' : 'pending_payment'));
    const order = {
      ...rawOrder,
      id: derivedId,
      orderStatus: normOrderStatus,
      recordKind: rawOrder.recordKind || (eventType === 'checkout.abandoned' || normOrderStatus === 'abandoned' ? 'abandoned' : 'order'),
      amount: rawOrder.amount ?? rawOrder.totalAmount ?? '0.00',
    };

    const store = resolveStore(order.storeId || envelope?.storeId, order.storeDomain || envelope?.storeDomain);
    const custIdInfo = order.customerIdentity || {};
    const isHistoricalBackfill = Boolean(envelope?.isHistoricalBackfill || order.isHistoricalBackfill);
    const incomingUpdatedAt = toIsoUtc(order.updatedAt || envelope?.occurredAt, nowIso);
    const nowMs = parseIsoMs(nowIso) || Date.now();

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

      const resolved = resolveOrUpsertCustomer({
        phone: custIdInfo.phone || order.shippingAddress?.phone,
        email: custIdInfo.email,
        storeId: store.storeId,
        storeDomain: store.storeDomain,
        storeCustomerId: custIdInfo.storeCustomerId,
        name: custIdInfo.name || order.shippingAddress?.name,
        address: order.shippingAddress || null,
        mediaBuyer: order.mediaBuyer || store.mediaBuyer,
        nowIso,
      });
      const cid = resolved.customerId;

      const existing = db.prepare(`SELECT * FROM scrm_orders_mirror WHERE oms_order_id = ?`).get(order.id);
      if (existing && !isNewerOrEqual(incomingUpdatedAt, existing.updated_at)) {
        return { ok: true, duplicate: false, ignoredOutdated: true, customerId: cid, omsOrderId: order.id };
      }

      const prevFulfillment = existing ? existing.fulfillment_status : null;
      const recordKind = order.recordKind || (order.orderStatus === 'abandoned' ? 'abandoned' : 'order');
      const ordNum = String(order.orderNumber || order.externalOrderId || order.checkoutId || order.id);
      const ordNumKey = normalizeOrderNumberKey(ordNum);
      const changeSeq = Number(order.changeSeq || envelope?.changeSeq || 0);

      db.prepare(`
        INSERT INTO scrm_orders_mirror(
          oms_order_id, customer_id, record_kind, store_id, store_domain,
          external_order_id, checkout_id, checkout_url, order_number, order_number_key,
          order_relation_type, parent_order_number, parent_order_id, converted_order_id,
          order_status, fulfillment_status, amount, refunded_amount, currency,
          payment_method, media_buyer, placed_at, paid_at, shipped_at, delivered_at,
          items_json, shipments_json, related_child_orders_json, shipping_address_json,
          note, is_historical_backfill, change_seq, updated_at, synced_at
        ) VALUES (
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?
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
          items_json = excluded.items_json,
          shipments_json = excluded.shipments_json,
          related_child_orders_json = excluded.related_child_orders_json,
          shipping_address_json = COALESCE(excluded.shipping_address_json, scrm_orders_mirror.shipping_address_json),
          note = excluded.note,
          is_historical_backfill = excluded.is_historical_backfill,
          change_seq = MAX(scrm_orders_mirror.change_seq, excluded.change_seq),
          updated_at = excluded.updated_at,
          synced_at = excluded.synced_at
      `).run(
        order.id,
        cid,
        recordKind,
        store.storeId,
        store.storeDomain,
        order.externalOrderId || null,
        order.checkoutId || null,
        order.checkoutUrl || null,
        ordNum,
        ordNumKey,
        order.orderRelationType || 'normal',
        order.parentOrderNumber || null,
        order.parentOrderId || null,
        order.convertedOrderId || null,
        order.orderStatus || 'pending_payment',
        order.fulfillmentStatus || 'unfulfilled',
        String(order.amount || '0.00'),
        String(order.refundedAmount || '0.00'),
        String(order.currency || 'USD'),
        String(order.paymentMethod || ''),
        order.mediaBuyer || store.mediaBuyer || '',
        order.placedAt || null,
        order.paidAt || null,
        order.shippedAt || null,
        order.deliveredAt || null,
        JSON.stringify(Array.isArray(order.items) ? order.items : []),
        JSON.stringify(Array.isArray(order.shipments) ? order.shipments : []),
        JSON.stringify(Array.isArray(order.relatedChildOrders) ? order.relatedChildOrders : []),
        order.shippingAddress ? JSON.stringify(order.shippingAddress) : null,
        String(order.note || ''),
        isHistoricalBackfill ? 1 : 0,
        changeSeq,
        incomingUpdatedAt,
        nowIso
      );

      // Persist monotonic OMS cursor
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

      // -----------------------------------------------------------------------
      // PRD SCRM-006: Automated Todo Engine (Single-Point Store Owner Assignment)
      // -----------------------------------------------------------------------
      const assignedSite = store.assignedSite || store.mediaBuyer || '';
      const occurredMs = parseIsoMs(order.placedAt || incomingUpdatedAt) || nowMs;
      const olderThan14d = nowMs - occurredMs > FOURTEEN_DAYS_MS;
      const todosChanged = [];

      if (!isHistoricalBackfill && !olderThan14d) {
        // Rule 1A: Abandoned checkout -> 25-minute persisted cooldown timer (silent until due)
        // Coalesce repeated abandoned carts from the same customer cluster on the same store into 1 open todo.
        if (order.orderStatus === 'abandoned' && !order.convertedOrderId) {
          const existingTodo = db.prepare(`
            SELECT id FROM crm_todos
            WHERE kind = 'abandoned_checkout' AND ref_order_id = ?
              AND status IN ('pending_cooldown', 'active', 'auto_resolved_by_payment')
            LIMIT 1
          `).get(order.id);
          if (!existingTodo) {
            const { memberIds } = resolveCluster(cid);
            const ph = memberIds.map(() => '?').join(', ');
            const openClusterTodo = db.prepare(`
              SELECT id FROM crm_todos
              WHERE kind = 'abandoned_checkout'
                AND customer_id IN (${ph}) AND store_id = ?
                AND status IN ('pending_cooldown', 'active')
              ORDER BY created_at DESC LIMIT 1
            `).get(...memberIds, store.storeId);
            const nextTitle = `弃单待催付 · ${ordNum} ($${order.amount || '0.00'})`;
            const nextDetail = JSON.stringify({ orderNumber: ordNum, amount: order.amount, checkoutUrl: order.checkoutUrl || null, storeDomain: store.storeDomain });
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
        if (order.orderStatus === 'paid' && (order.orderRelationType || 'normal') !== 'reship') {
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
              `).all(order.checkoutId, ...memberIds, store.storeId)
            : db.prepare(`
                SELECT t.id, t.ref_checkout_id, t.created_at, o.placed_at AS ab_placed_at
                FROM crm_todos t
                LEFT JOIN scrm_orders_mirror o ON o.oms_order_id = t.ref_order_id
                WHERE t.kind = 'abandoned_checkout' AND t.status IN ('pending_cooldown', 'active')
                  AND t.customer_id IN (${ph}) AND t.store_id = ?
              `).all(...memberIds, store.storeId);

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

        // Rule 2: 17TRACK exception / expired -> ZERO-DELAY urgent pinned alert todo
        if (
          (order.fulfillmentStatus === 'exception' || order.fulfillmentStatus === 'expired') &&
          prevFulfillment !== order.fulfillmentStatus
        ) {
          const isEx = order.fulfillmentStatus === 'exception';
          const kind = isEx ? 'logistics_exception' : 'logistics_expired';
          const badge = isEx ? '物流异常' : '物流超时';
          const badParcel = (order.shipments || []).find((s) => s.status === order.fulfillmentStatus) || (order.shipments || [])[0] || {};
          const existingAlert = db.prepare(`
            SELECT id FROM crm_todos
            WHERE kind = ? AND ref_order_id = ? AND status = 'active'
            LIMIT 1
          `).get(kind, order.id);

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
              order.id,
              badParcel.trackingNumber || null,
              nowIso,
              nowIso,
              `${badge} · ${ordNum} (${badParcel.trackingNumber || '无单号'})`,
              JSON.stringify({
                orderNumber: ordNum,
                trackingNumber: badParcel.trackingNumber || null,
                lastEventText: badParcel.lastEventText || '',
                storeDomain: store.storeDomain,
              }),
              nowIso,
              nowIso
            );
            todosChanged.push({ id: todoId, action: kind });
            addTimeline({
              customerId: cid,
              storeId: store.storeId,
              category: 'tracking',
              title: `${badge}预警 · ${ordNum}`,
              detail: badParcel.lastEventText || `运单 ${badParcel.trackingNumber || ''} 进入 ${order.fulfillmentStatus}`,
              actor: '17track',
              occurredAt: incomingUpdatedAt,
            });
          }
        }

        // Rule 3: Delivered -> Auto repurchase care tag + timeline milestone (and close open logistics alert todos)
        if (order.fulfillmentStatus === 'delivered' && prevFulfillment !== 'delivered') {
          const custRow = db.prepare(`SELECT tags_json FROM crm_customers WHERE id = ?`).get(cid);
          const nextTags = Array.from(new Set([...safeJsonParse(custRow?.tags_json, []), REPURCHASE_TAG]));
          db.prepare(`UPDATE crm_customers SET tags_json = ?, updated_at = ? WHERE id = ?`).run(
            JSON.stringify(nextTags),
            nowIso,
            cid
          );
          db.prepare(`
            UPDATE crm_todos SET status = 'resolved', resolved_at = ?, resolved_reason = 'Package delivered', updated_at = ?
            WHERE ref_order_id = ? AND kind IN ('logistics_exception', 'logistics_expired') AND status = 'active'
          `).run(nowIso, nowIso, order.id);
          addTimeline({
            customerId: cid,
            storeId: store.storeId,
            category: 'delivered',
            title: `包裹已妥投签收 · ${ordNum}`,
            detail: `已自动打标「${REPURCHASE_TAG}」，可开展用药关怀与复购跟进`,
            actor: '17track',
            meta: { orderNumber: ordNum, deliveredAt: order.deliveredAt || incomingUpdatedAt },
            occurredAt: order.deliveredAt || incomingUpdatedAt,
          });
        }
      }

      if (!existing && !isHistoricalBackfill) {
        addTimeline({
          customerId: cid,
          storeId: store.storeId,
          category: recordKind === 'abandoned' ? 'abandoned' : 'order',
          title: recordKind === 'abandoned' ? `新弃单 · ${ordNum}` : `新订单 · ${ordNum} (${order.orderStatus})`,
          detail: `${store.storeDomain} · $${order.amount || '0.00'} ${order.currency || 'USD'}`,
          actor: 'oms',
          occurredAt: order.placedAt || incomingUpdatedAt,
        });
      }

      return {
        ok: true,
        duplicate: false,
        customerId: cid,
        omsOrderId: order.id,
        changeSeq,
        todosChanged,
      };
    });

    if (!outcome.duplicate && !outcome.ignoredOutdated) {
      const rootCid = resolveCluster(outcome.customerId).rootId || outcome.customerId;
      onBroadcast(rootCid, {
        type: 'order:updated',
        customerId: rootCid,
        omsOrderId: outcome.omsOrderId,
        changeSeq: outcome.changeSeq,
      });
      if (outcome.todosChanged && outcome.todosChanged.length > 0) {
        onBroadcast(rootCid, {
          type: 'todo:changed',
          customerId: rootCid,
          changes: outcome.todosChanged,
        });
      }
    }
    return outcome;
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
    return { ok: true, pulled, lastCursor: cursor, pages };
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
    const storeText = [...distinctStores.values()].map((s) => `${s.storeId} ${s.mediaBuyerLabel}`).join(' / ');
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

  function getCustomer360(customerId, user) {
    if (!canUserAccessCustomer(user, customerId)) {
      throw Object.assign(new Error('Forbidden: no touchpoint access to this customer'), { status: 403 });
    }
    const { rootId, memberIds, links } = resolveCluster(customerId);
    const ph = memberIds.map(() => '?').join(', ');
    const members = db.prepare(`SELECT * FROM crm_customers WHERE id IN (${ph}) ORDER BY created_at ASC`).all(...memberIds);
    const root = members.find((m) => m.id === rootId) || members[0];
    if (!root) return null;

    const touchpoints = db.prepare(`SELECT * FROM crm_store_touchpoints WHERE customer_id IN (${ph}) ORDER BY last_seen_at DESC`).all(...memberIds);
    const waTouchpoints = db.prepare(`SELECT * FROM crm_wa_touchpoints WHERE customer_id IN (${ph}) ORDER BY last_message_at DESC`).all(...memberIds);
    const fingerprints = db.prepare(`SELECT * FROM crm_customer_fingerprints WHERE customer_id IN (${ph}) ORDER BY updated_at DESC`).all(...memberIds);
    const orders = db.prepare(`SELECT * FROM scrm_orders_mirror WHERE customer_id IN (${ph}) ORDER BY COALESCE(placed_at, synced_at) DESC`).all(...memberIds);
    const legacyManualOrders = db.prepare(`SELECT * FROM legacy_manual_orders WHERE customer_id IN (${ph}) ORDER BY placed_at DESC`).all(...memberIds);
    const todos = db.prepare(`
      SELECT * FROM crm_todos
      WHERE customer_id IN (${ph})
      ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'pending_cooldown' THEN 1 ELSE 2 END,
               CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END,
               created_at DESC
      LIMIT 50
    `).all(...memberIds);
    const timeline = db.prepare(`
      SELECT * FROM crm_timeline_events
      WHERE customer_id IN (${ph})
      ORDER BY occurred_at DESC, created_at DESC
      LIMIT 100
    `).all(...memberIds);

    const phones = Array.from(new Set(members.map((m) => m.primary_phone).filter(Boolean)));
    const emails = Array.from(new Set(members.map((m) => m.primary_email).filter(Boolean)));
    const allTags = Array.from(new Set(members.flatMap((m) => safeJsonParse(m.tags_json, []))));
    const address = members.map((m) => safeJsonParse(m.address_json, null)).find(Boolean) || null;
    const birthday = members.map((m) => m.birthday).find(Boolean) || null;
    const language = members.map((m) => m.language).find(Boolean) || null;

    const parsedOrders = orders.map((o) => ({
      omsOrderId: o.oms_order_id,
      recordKind: o.record_kind,
      storeId: o.store_id,
      storeDomain: o.store_domain,
      externalOrderId: o.external_order_id,
      checkoutId: o.checkout_id,
      checkoutUrl: o.checkout_url,
      orderNumber: o.order_number,
      orderRelationType: o.order_relation_type,
      parentOrderNumber: o.parent_order_number,
      parentOrderId: o.parent_order_id,
      convertedOrderId: o.converted_order_id,
      orderStatus: o.order_status,
      fulfillmentStatus: o.fulfillment_status,
      amount: o.amount,
      refundedAmount: o.refunded_amount,
      currency: o.currency,
      paymentMethod: o.payment_method,
      mediaBuyer: o.media_buyer,
      placedAt: o.placed_at,
      paidAt: o.paid_at,
      shippedAt: o.shipped_at,
      deliveredAt: o.delivered_at,
      items: safeJsonParse(o.items_json, []),
      shipments: safeJsonParse(o.shipments_json, []),
      relatedChildOrders: safeJsonParse(o.related_child_orders_json, []),
      shippingAddress: safeJsonParse(o.shipping_address_json, null),
      note: o.note,
      isHistoricalBackfill: Boolean(o.is_historical_backfill),
      updatedAt: o.updated_at,
    }));

    // Order summary strip metrics (PRD SCRM-005)
    let paidCount = 0;
    let totalSpent = 0;
    let activeAbandonedCount = 0;
    let inTransitOrExceptionCount = 0;
    for (const o of parsedOrders) {
      if (o.recordKind === 'abandoned') {
        if (!o.convertedOrderId) activeAbandonedCount += 1;
      } else {
        if (o.orderStatus === 'paid' || o.orderStatus === 'partially_refunded') {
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
        name: m?.name || l.linked_customer_id,
        phone: m?.primary_phone || null,
        email: m?.primary_email || null,
        linkedBy: l.linked_by_name || l.linked_by_user_id,
        reason: l.link_reason,
        createdAt: l.created_at,
      };
    });

    return {
      id: rootId,
      name: root.name,
      firstName: root.first_name,
      lastName: root.last_name,
      primaryPhone: phones[0] || null,
      primaryEmail: emails[0] || null,
      phones,
      emails,
      birthday,
      language,
      address,
      mediaBuyer: root.media_buyer || (touchpoints[0]?.media_buyer || ''),
      waStatus: phones.length ? (members.some((m) => m.wa_status === 'registered') ? 'registered' : root.wa_status) : 'unregistered',
      tier: members.map((m) => m.tier).find(Boolean) || '',
      customerStatus: members.map((m) => m.customer_status).find(Boolean) || (paidCount > 0 ? 'converted' : activeAbandonedCount > 0 ? 'abandoned' : ''),
      explicitCustomerStatus: members.map((m) => m.customer_status).find(Boolean) || '',
      tags: allTags,
      notes: members.map((m) => m.notes).filter(Boolean).join('\n'),
      collisionBanner: buildCollisionBanner(members, touchpoints),
      stores: touchpoints.map((tp) => {
        const st = resolveStore(tp.store_id, tp.store_domain);
        return {
          storeId: tp.store_id,
          storeDomain: tp.store_domain,
          mediaBuyer: tp.media_buyer || st.mediaBuyer,
          mediaBuyerLabel: st.mediaBuyerLabel || tp.media_buyer,
          storeCustomerId: tp.store_customer_id,
          firstSeenAt: tp.first_seen_at,
          lastSeenAt: tp.last_seen_at,
        };
      }),
      waTouchpoints: waTouchpoints.map((w) => ({
        siteId: w.site_id,
        waChatId: w.wa_chat_id,
        legacyCustomerId: w.legacy_customer_id,
        lastMessageAt: w.last_message_at,
        lastPreview: w.last_preview,
        lastSide: w.last_side,
        canSendDirect: user.role === 'agent' ? w.site_id === user.site : false,
      })),
      fingerprints: fingerprints.map((f) => ({
        storeId: f.store_id,
        storeDomain: f.store_domain,
        storeCustomerId: f.store_customer_id,
        mediaBuyer: f.media_buyer,
        attribution: safeJsonParse(f.attribution_json, null),
        firstVisitedAt: f.first_visited_at,
        lastVisitedAt: f.last_visited_at,
        followedProducts: safeJsonParse(f.followed_products_json, []),
        viewedProducts: safeJsonParse(f.viewed_products_json, []),
        cartItems: safeJsonParse(f.cart_items_json, []),
        purchasedProducts: safeJsonParse(f.purchased_products_json, []),
        tags: safeJsonParse(f.tags_json, []),
        updatedAt: f.updated_at,
        syncedAt: f.synced_at,
      })),
      orderSummary: {
        paidCount,
        totalSpent: totalSpent.toFixed(2),
        activeAbandonedCount,
        inTransitOrExceptionCount,
      },
      orders: parsedOrders,
      legacyManualOrders: legacyManualOrders.map((l) => ({
        id: l.id,
        sourceSite: l.source_site,
        orderNumber: l.order_number,
        placedAt: l.placed_at,
        shippingStatus: l.shipping_status,
        migratedAt: l.migrated_at,
      })),
      todos: todos.map((t) => ({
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
        title: t.title,
        detail: safeJsonParse(t.detail_json, {}),
        createdAt: t.created_at,
      })),
      linkedIdentities,
      timeline: timeline.map((e) => ({
        id: e.id,
        storeId: e.store_id,
        category: e.category,
        title: e.title,
        detail: e.detail,
        actor: e.actor,
        meta: safeJsonParse(e.meta_json, {}),
        occurredAt: e.occurred_at,
      })),
      updatedAt: root.updated_at,
    };
  }

  function listCustomers(filters = {}, user) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });

    // Only list cluster roots (exclude linked child rows so merged customers never duplicate!)
    const roots = db.prepare(`
      SELECT c.* FROM crm_customers c
      WHERE NOT EXISTS (
        SELECT 1 FROM crm_identity_links l
        WHERE l.linked_customer_id = c.id AND l.unlinked_at IS NULL
      )
      ORDER BY c.updated_at DESC
      LIMIT 1000
    `).all();

    const q = String(filters.q || '').trim().toLowerCase();
    const filterKind = String(filters.filter || 'all');
    const storeFilter = String(filters.storeId || '').trim();
    const tierFilter = String(filters.tier || 'all').trim();
    const statusFilter = String(filters.customerStatus || 'all').trim();
    const tagFilter = String(filters.tag || '').trim().toLowerCase();
    const channelFilter = String(filters.channel || 'all').trim();

    const allStores = listStores();
    const storeMap = new Map(allStores.map((s) => [s.storeId, s]));

    const items = [];
    for (const root of roots) {
      if (!canUserAccessCustomer(user, root.id)) continue;
      const { memberIds } = resolveCluster(root.id);
      const ph = memberIds.map(() => '?').join(', ');
      const members = db.prepare(`SELECT * FROM crm_customers WHERE id IN (${ph})`).all(...memberIds);
      const touchpoints = db.prepare(`SELECT * FROM crm_store_touchpoints WHERE customer_id IN (${ph})`).all(...memberIds);
      const fingerprints = db.prepare(`SELECT * FROM crm_customer_fingerprints WHERE customer_id IN (${ph}) ORDER BY updated_at DESC`).all(...memberIds);
      const waTps = db.prepare(`SELECT site_id, wa_chat_id, legacy_customer_id, last_message_at, last_preview, last_side FROM crm_wa_touchpoints WHERE customer_id IN (${ph}) ORDER BY last_message_at DESC`).all(...memberIds);
      const activeTodos = db.prepare(`SELECT * FROM crm_todos WHERE customer_id IN (${ph}) AND status = 'active'`).all(...memberIds);
      const orderRows = db.prepare(`SELECT order_number, order_status, fulfillment_status, record_kind, converted_order_id, amount, items_json, placed_at FROM scrm_orders_mirror WHERE customer_id IN (${ph}) ORDER BY COALESCE(placed_at, synced_at) DESC`).all(...memberIds);

      const phones = Array.from(new Set(members.map((m) => m.primary_phone).filter(Boolean)));
      const emails = Array.from(new Set(members.map((m) => m.primary_email).filter(Boolean)));
      const tags = Array.from(new Set(members.flatMap((m) => safeJsonParse(m.tags_json, []))));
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
      const primaryAddress = members.map((m) => safeJsonParse(m.address_json, null)).find((a) => a && typeof a === 'object' && Object.values(a).some(Boolean)) || null;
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
      let attributionSummary = '';

      for (const s of stores) {
        if (s.mediaBuyerLabel) buyerLabels.add(s.mediaBuyerLabel);
        else if (s.mediaBuyer) buyerLabels.add(s.mediaBuyer);
      }
      for (const m of members) {
        if (m.media_buyer && buyerLabels.size === 0) buyerLabels.add(m.media_buyer);
      }

      for (const fp of fingerprints) {
        if (fp.first_visited_at) firstVisits.push(fp.first_visited_at);
        if (fp.last_visited_at) lastVisits.push(fp.last_visited_at);
        const fpStore = storeMap.get(fp.store_id);
        if (fpStore?.mediaBuyerLabel) buyerLabels.add(fpStore.mediaBuyerLabel);
        else if (fp.media_buyer) buyerLabels.add(fp.media_buyer);
        if (!attributionSummary) {
          const attr = safeJsonParse(fp.attribution_json, null);
          if (attr) {
            attributionSummary = [attr.lastTouchSource || attr.firstTouchSource, attr.placement, attr.adName || attr.utmCampaign].filter(Boolean).join(' / ');
          }
        }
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
      const isEmailOnly = phones.length === 0 && emails.length > 0;
      const hasWhatsApp = phones.length > 0 && (members.some((m) => m.wa_status === 'registered') || waTps.length > 0);
      const hasRepurchase = tags.includes(REPURCHASE_TAG);
      const hasCart = cartItems.length > 0;
      const isCrossStore = storeIds.length >= 2;
      const paidOrders = orderRows.filter((o) => o.record_kind === 'order' && o.order_status === 'paid');
      const activeAbandonedCount = orderRows.filter((o) => o.record_kind === 'abandoned' && !o.converted_order_id).length;
      const tier = members.map((m) => m.tier).find(Boolean) || '';
      const explicitStatus = members.map((m) => m.customer_status).find(Boolean) || '';
      const customerStatus = explicitStatus || (paidOrders.length > 0 ? 'converted' : activeAbandonedCount > 0 ? 'abandoned' : '');
      const notes = members.map((m) => m.notes).filter(Boolean).join('；');

      if (filterKind === 'email_only' && !isEmailOnly) continue;
      if (filterKind === 'abandoned_todo' && !hasAbandonedTodo) continue;
      if (filterKind === 'logistics_alert' && !hasException && !hasExpired) continue;
      if (filterKind === 'delivered_repurchase' && !hasRepurchase) continue;
      if (filterKind === 'has_cart' && !hasCart) continue;
      if (filterKind === 'cross_store' && !isCrossStore) continue;
      if (channelFilter === 'whatsapp' && !phones.length) continue;
      if (channelFilter === 'email_only' && !isEmailOnly) continue;
      if (tierFilter && tierFilter !== 'all') {
        if (tierFilter === 'none' ? Boolean(tier) : tier !== tierFilter) continue;
      }
      if (statusFilter && statusFilter !== 'all') {
        if (statusFilter === 'none' ? Boolean(customerStatus) : customerStatus !== statusFilter) continue;
      }
      if (tagFilter && !tags.some((t) => String(t).toLowerCase().includes(tagFilter))) continue;

      if (q) {
        const hay = [
          root.name,
          ...phones,
          ...emails,
          ...storeIds,
          ...mediaBuyers,
          ...tags,
          notes,
          tier,
          addressLine,
          postalCode,
          ...orderRows.map((o) => o.order_number),
          ...followedProducts.map((x) => x.title),
          ...viewedProducts.map((x) => x.title),
          ...cartItems.map((x) => x.title),
          ...purchasedProducts.map((x) => x.title),
        ].join(' ').toLowerCase();
        if (!hay.includes(q)) continue;
      }

      // Pin priority: 0=logistics_exception (red), 1=logistics_expired (yellow), 2=abandoned_todo, 3=normal
      const pinRank = hasException ? 0 : hasExpired ? 1 : hasAbandonedTodo ? 2 : 3;
      const badges = [];
      if (hasException) badges.push({ kind: 'exception', text: '物流异常' });
      if (hasExpired) badges.push({ kind: 'expired', text: '物流超时' });
      if (hasAbandonedTodo) badges.push({ kind: 'abandoned', text: '弃单待催付' });
      if (hasRepurchase) badges.push({ kind: 'repurchase', text: REPURCHASE_TAG });

      const totalSpent = paidOrders.reduce((sum, o) => sum + (Number(o.amount) || 0), 0).toFixed(2);
      const latestOrder = orderRows.find((o) => o.record_kind === 'order') || null;
      const lastContactRow = members
        .filter((m) => m.last_contact_at)
        .sort((a, b) => parseIsoMs(b.last_contact_at) - parseIsoMs(a.last_contact_at))[0] || null;
      const primaryWa = waTps[0] || null;

      items.push({
        id: root.id,
        name: root.name,
        primaryPhone: phones[0] || null,
        phones,
        primaryEmail: emails[0] || null,
        emails,
        address: primaryAddress,
        addressLine,
        postalCode,
        birthday,
        language,
        tier,
        customerStatus,
        notes,
        hasWhatsApp,
        waSiteCount: new Set(waTps.map((w) => w.site_id).filter(Boolean)).size,
        waTouchpoints: waTps.map((w) => ({ siteId: w.site_id, legacyCustomerId: w.legacy_customer_id, lastMessageAt: w.last_message_at })),
        legacySite: primaryWa?.site_id || root.legacy_site || null,
        legacyCustomerId: primaryWa?.legacy_customer_id || root.legacy_customer_id || null,
        mediaBuyers,
        mediaBuyerLabel: mediaBuyers.join(' / '),
        attributionSummary,
        firstVisitedAt,
        lastVisitedAt,
        followedProducts: followedProducts.slice(0, 6),
        followedCount: followedProducts.length,
        viewedProducts: viewedProducts.slice(0, 6),
        viewedCount: viewedProducts.length,
        cartItems: cartItems.slice(0, 6),
        cartCount: cartItems.length,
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
        latestOrderNumber: latestOrder?.order_number || null,
        latestFulfillmentStatus: latestOrder?.fulfillment_status || null,
        activeAbandonedCount,
        activeTodoCount: activeTodos.length,
        lastContactBy: lastContactRow?.last_contact_by || null,
        lastContactChannel: lastContactRow?.last_contact_channel || null,
        lastContactAt: lastContactRow?.last_contact_at || null,
        badges,
        pinRank,
        updatedAt: root.updated_at,
      });
    }

    items.sort((a, b) => a.pinRank - b.pinRank || parseIsoMs(b.updatedAt) - parseIsoMs(a.updatedAt));
    return { items, total: items.length };
  }

  function lookupCustomerForAgent({ phone, email, legacyId }, user) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const normPhone = normalizePhone(phone);
    const normEmail = normalizeEmail(email);
    let cid = null;
    if (normPhone) {
      cid = db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'phone' AND normalized_value = ?`).get(normPhone)?.customer_id || null;
    }
    if (!cid && normEmail) {
      cid = db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'email' AND normalized_value = ?`).get(normEmail)?.customer_id || null;
    }
    if (!cid && legacyId && user.site) {
      cid = db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'legacy_cid' AND normalized_value = ?`).get(`${user.site}:${legacyId}`)?.customer_id || null;
    }
    if (!cid) return null;
    const rootId = resolveCluster(cid).rootId;
    if (!canUserAccessCustomer(user, rootId)) return null;
    return getCustomer360(rootId, user);
  }

  function resolveJumpIntoCrm(payload, user) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const nowIso = new Date().toISOString();
    const res = withTransaction(db, () =>
      resolveOrUpsertCustomer({
        phone: payload.phone,
        email: payload.email,
        storeId: payload.storeId,
        storeDomain: payload.storeDomain || payload.site,
        name: payload.name,
        mediaBuyer: payload.mediaBuyer,
        siteIdForWa: user.role === 'agent' ? user.site : null,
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
    const tier = String(payload.tier || '').trim().toUpperCase();
    const customerStatus = String(payload.customerStatus || '').trim().toLowerCase();
    if (!VALID_TIERS.has(tier)) throw Object.assign(new Error('无效的客户等级'), { status: 400 });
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
      const nextTier = tier || row?.tier || '';
      const nextStatus = customerStatus || row?.customer_status || '';
      const nextAddr = hasAddr ? JSON.stringify(addrObj) : (row?.address_json || null);
      db.prepare(`
        UPDATE crm_customers
        SET tags_json = ?, notes = ?, tier = ?, customer_status = ?, address_json = ?, birthday = COALESCE(?, birthday), updated_at = ?
        WHERE id = ?
      `).run(JSON.stringify(mergedTags), nextNotes, nextTier, nextStatus, nextAddr, birthday, nowIso, rootId);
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

    const nextName = patch.name !== undefined ? String(patch.name || '').trim().slice(0, 120) || root.name : root.name;
    const nextTier = patch.tier !== undefined ? String(patch.tier || '').trim().toUpperCase() : (root.tier || '');
    const nextStatus = patch.customerStatus !== undefined ? String(patch.customerStatus || '').trim().toLowerCase() : (root.customer_status || '');
    if (!VALID_TIERS.has(nextTier)) throw Object.assign(new Error('无效的客户等级'), { status: 400 });
    if (!VALID_STATUSES.has(nextStatus)) throw Object.assign(new Error('无效的客户状态'), { status: 400 });
    const nextNotes = patch.notes !== undefined ? String(patch.notes || '').slice(0, 4000) : (root.notes || '');
    let nextBirthday = root.birthday;
    if (patch.birthday !== undefined) {
      const b = patch.birthday ? String(patch.birthday).trim() : null;
      if (b && !/^\d{4}-\d{2}-\d{2}$/.test(b)) throw Object.assign(new Error('生日格式须为 YYYY-MM-DD'), { status: 400 });
      nextBirthday = b;
    }
    let nextAddrJson = root.address_json;
    if (patch.address !== undefined && patch.address && typeof patch.address === 'object') {
      const cur = safeJsonParse(root.address_json, {}) || {};
      nextAddrJson = JSON.stringify({ ...cur, ...patch.address });
    }
    const nowIso = new Date().toISOString();

    withTransaction(db, () => {
      const ph = memberIds.map(() => '?').join(', ');
      if (patch.tags !== undefined) {
        const cleanTags = normalizeTagList(patch.tags);
        db.prepare(`UPDATE crm_customers SET tags_json = '[]' WHERE id IN (${ph})`).run(...memberIds);
        db.prepare(`UPDATE crm_customers SET tags_json = ? WHERE id = ?`).run(JSON.stringify(cleanTags), rootId);
      }
      db.prepare(`UPDATE crm_customers SET tier = '', customer_status = '' WHERE id IN (${ph}) AND id != ?`).run(...memberIds, rootId);
      db.prepare(`
        UPDATE crm_customers
        SET name = ?, tier = ?, customer_status = ?, notes = ?, birthday = ?, address_json = ?, updated_at = ?
        WHERE id = ?
      `).run(nextName, nextTier, nextStatus, nextNotes, nextBirthday, nextAddrJson, nowIso, rootId);
      addTimeline({
        customerId: rootId,
        category: 'profile',
        title: `${user.name || user.username} 更新了客户档案`,
        detail: [nextTier ? `等级 ${nextTier}` : '', nextStatus ? `状态 ${nextStatus}` : ''].filter(Boolean).join(' · '),
        actor: user.username,
        occurredAt: nowIso,
      });
    });

    onBroadcast(rootId, { type: 'customer:updated', customerId: rootId, reason: 'profile_updated' });
    return { ok: true, customer: getCustomer360(rootId, user) };
  }

  function batchUpdateTags({ customerIds = [], action = 'add', tags = [] }, user) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const ids = Array.from(new Set((Array.isArray(customerIds) ? customerIds : []).map((x) => String(x || '').trim()).filter(Boolean))).slice(0, 200);
    if (ids.length === 0) throw Object.assign(new Error('请先选择至少一位客户'), { status: 400 });
    const cleanTags = normalizeTagList(tags);
    if (action === 'add' && cleanTags.length === 0) throw Object.assign(new Error('请输入至少一个标签'), { status: 400 });
    const nowIso = new Date().toISOString();
    let updated = 0;

    withTransaction(db, () => {
      for (const cid of ids) {
        if (!canUserAccessCustomer(user, cid)) continue;
        const { rootId, memberIds } = resolveCluster(cid);
        const ph = memberIds.map(() => '?').join(', ');
        if (action === 'clear') {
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

  function deleteCustomer(customerId, user) {
    if (!canUserAccessCustomer(user, customerId)) throw Object.assign(new Error('Forbidden'), { status: 403 });
    const { rootId, memberIds } = resolveCluster(customerId);
    if (!rootId || memberIds.length === 0) throw Object.assign(new Error('Customer not found'), { status: 404 });
    const ph = memberIds.map(() => '?').join(', ');
    withTransaction(db, () => {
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
    return { ok: true, deletedId: rootId, removedMembers: memberIds.length };
  }

  function listTodos(user, { status = 'active' } = {}) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const boundStores = getUserBoundStoreIds(user);
    let rows;
    if (boundStores === null) {
      rows = db.prepare(`
        SELECT t.*, c.name AS customer_name, c.primary_phone, c.primary_email
        FROM crm_todos t
        JOIN crm_customers c ON c.id = t.customer_id
        WHERE t.status = ?
        ORDER BY CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END, t.created_at DESC
        LIMIT 200
      `).all(status);
    } else {
      const storeConds = boundStores.length > 0 ? `t.store_id IN (${boundStores.map(() => '?').join(', ')})` : '0';
      rows = db.prepare(`
        SELECT t.*, c.name AS customer_name, c.primary_phone, c.primary_email
        FROM crm_todos t
        JOIN crm_customers c ON c.id = t.customer_id
        WHERE t.status = ? AND (${storeConds} OR t.assigned_site = ?)
        ORDER BY CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END, t.created_at DESC
        LIMIT 200
      `).all(status, ...boundStores, user.site || '');
    }
    return rows.map((r) => ({
      id: r.id,
      customerId: resolveCluster(r.customer_id).rootId,
      customerName: r.customer_name,
      customerPhone: r.primary_phone,
      customerEmail: r.primary_email,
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
      title: r.title,
      detail: safeJsonParse(r.detail_json, {}),
      createdAt: r.created_at,
    }));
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
      patch.assignedSite !== undefined ? String(patch.assignedSite).trim() : existing.assigned_site,
      new Date().toISOString(),
      storeId
    );
    return { ok: true, storeId };
  }

  return {
    REPURCHASE_TAG,
    resolveCluster,
    getUserBoundStoreIds,
    setUserBoundStoreIds,
    canUserAccessCustomer,
    resolveOrUpsertCustomer,
    searchIdentitiesForLink,
    linkIdentities,
    unlinkIdentity,
    ingestStorefrontEvent,
    ingestOmsEvent,
    processDueCooldownTodos,
    catchUpFromOms,
    refreshCustomerFingerprints,
    getCustomer360,
    listCustomers,
    lookupCustomerForAgent,
    resolveJumpIntoCrm,
    recordAgentContact,
    updateBirthday,
    createCustomerManual,
    updateCustomerProfile,
    batchUpdateTags,
    deleteCustomer,
    listTodos,
    resolveTodo,
    listStores,
    updateStoreConfig,
  };
}

module.exports = {
  createCrmHubService,
  REPURCHASE_TAG,
};
