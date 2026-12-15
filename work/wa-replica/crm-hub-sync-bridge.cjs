'use strict';

/**
 * Lightweight, non-blocking WAL sync bridge from sub-site processes
 * (openwa-link.cjs & site-api.cjs) into the shared <dir>/crm.db unified hub.
 *
 * Safety invariants:
 * - No-op when <dir>/crm.db does not exist (zero side effects for isolated legacy tests).
 * - Opens and closes the WAL connection per batch inside try/finally (zero leaked FDs).
 * - Skips WhatsApp group chats (@g.us) and records lacking valid phone/email.
 * - Never throws back to callers and never logs customer PII (phone, email, message text).
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { openCrmDb } = require('./crm-hub-db.cjs');
const { createCrmHubService } = require('./crm-hub-service.cjs');
const piiGuard = require('./pii-guard.cjs');
const {
  normalizePhone,
  normalizeEmail,
  normalizeMediaBuyer,
  loadExcludedPhoneSet,
  isExcludedPhone,
  safeJsonParse,
} = require('./crm-hub-shared.cjs');

const VALID_GRADE_TIERS = new Set(['S', 'A', 'B', 'C', 'D']);
const VALID_GRADE_STATUSES = new Set(['converted', 'abandoned', 'organic']);
const GRADE_TIER_RANK = { D: 0, C: 1, B: 2, A: 3, S: 4 };
const GRADE_STATUS_RANK = { '': 0, organic: 1, abandoned: 2, converted: 3 };
const C_TIER_DWELL_THRESHOLD_SEC = 600;
const C_TIER_VIEWED_THRESHOLD = 3;
const OWN_BRAND_EMAIL_DOMAIN_RE = /(?:rovkazar|vialcove|dalhoben|korgavex|lumornea|sarnovea|plucwj|example\.com|noreply|no-reply)/i;
const WA_EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/ig;
const WA_ORDER_RE = /\b(?:US202\d{7,}|PR202\d{7,}|hang-\d{7,}|#?CHK-S\d+-\d+|237209-\d+|239158-\d+|LEGACY-CHAT-\d+)\b/ig;

function extractWaStrongSignals(text) {
  const raw = String(text || '');
  if (!raw) return { emails: [], orderNumbers: [] };
  const emails = Array.from(
    new Set(
      (raw.match(WA_EMAIL_RE) || [])
        .map((e) => normalizeEmail(e))
        .filter((e) => e && !OWN_BRAND_EMAIL_DOMAIN_RE.test(e))
    )
  );
  const orderNumbers = Array.from(
    new Set((raw.match(WA_ORDER_RE) || []).map((o) => String(o).trim().toUpperCase()))
  );
  return { emails, orderNumbers };
}

/**
 * Conservative, zero-false-positive automatic identity stitching from INBOUND WhatsApp messages.
 * Triggers ONLY when:
 * 1) The customer (side === 'in') sends an exact non-brand email or exact order number.
 * 2) The WA contact is not an excluded staff phone and not a +86/+852/+63 internal/vendor prefix.
 * 3) Our WA cluster has NO conflicting email of its own (never merges two distinct customers with different emails).
 * 4) The matched target cluster does NOT already own a different active WA chat on the same site.
 */
function tryAutoStitchWaStrongSignals({ db, service, leafId, siteId, normPhone, side, text, iso }) {
  if (side !== 'in' || !leafId || !text) return null;
  if (normPhone && /^\+(?:86|852|63)/.test(String(normPhone))) return null;
  const { emails, orderNumbers } = extractWaStrongSignals(text);
  if (!emails.length && !orderNumbers.length) return null;

  const myCluster = service.resolveCluster(leafId);
  if (!myCluster?.rootId) return null;
  const myPh = myCluster.memberIds.map(() => '?').join(', ');
  const myEmailRows = db.prepare(`SELECT normalized_value FROM crm_customer_identities WHERE customer_id IN (${myPh}) AND kind = 'email'`).all(...myCluster.memberIds);
  const myEmails = new Set(myEmailRows.map((r) => String(r.normalized_value || '').toLowerCase()).filter(Boolean));
  const cleanSite = String(siteId || '').trim().toLowerCase();

  const canSafeStitch = (targetRootId) => {
    if (!targetRootId || targetRootId === myCluster.rootId) return false;
    const tCluster = service.resolveCluster(targetRootId);
    if (!tCluster?.rootId || tCluster.rootId === myCluster.rootId) return false;
    const tPh = tCluster.memberIds.map(() => '?').join(', ');
    // Never merge two distinct customers who already hold two DIFFERENT emails
    const tEmailRows = db.prepare(`SELECT normalized_value FROM crm_customer_identities WHERE customer_id IN (${tPh}) AND kind = 'email'`).all(...tCluster.memberIds);
    const tEmails = tEmailRows.map((r) => String(r.normalized_value || '').toLowerCase()).filter(Boolean);
    if (myEmails.size > 0 && tEmails.length > 0 && !tEmails.some((e) => myEmails.has(e))) return false;
    // Never steal a target cluster that already has a DIFFERENT active WA chat on the SAME sub-site
    if (cleanSite) {
      const existingSameSiteWa = db.prepare(`
        SELECT wa_chat_id FROM crm_wa_touchpoints
        WHERE customer_id IN (${tPh}) AND lower(site_id) = ? AND COALESCE(wa_chat_id, '') != ''
        LIMIT 1
      `).get(...tCluster.memberIds, cleanSite);
      if (existingSameSiteWa) return false;
    }
    return true;
  };

  for (const em of emails) {
    if (myEmails.size > 0 && !myEmails.has(em)) continue;
    const hit = db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'email' AND normalized_value = ?`).get(em);
    if (!hit?.customer_id) continue;
    const targetRoot = service.resolveCluster(hit.customer_id).rootId;
    if (!canSafeStitch(targetRoot)) continue;
    try {
      const res = service.linkIdentities({
        primaryCustomerId: targetRoot,
        linkedCustomerId: myCluster.rootId,
        actor: { username: 'system', name: 'WA强信号自动合流', role: 'admin' },
        reason: 'auto_wa_email_stitch',
        force: true,
      });
      if (res?.ok) return { ...res, via: 'email', matchKey: em };
    } catch {}
  }

  for (const on of orderNumbers) {
    const cleanOn = on.replace(/^#/, '');
    const hit = db.prepare(`SELECT customer_id FROM scrm_orders_mirror WHERE UPPER(order_number) IN (?, ?) LIMIT 1`).get(on, `#${cleanOn}`);
    if (!hit?.customer_id) continue;
    const targetRoot = service.resolveCluster(hit.customer_id).rootId;
    if (!canSafeStitch(targetRoot)) continue;
    try {
      const res = service.linkIdentities({
        primaryCustomerId: targetRoot,
        linkedCustomerId: myCluster.rootId,
        actor: { username: 'system', name: 'WA强信号自动合流', role: 'admin' },
        reason: 'auto_wa_order_stitch',
        force: true,
      });
      if (res?.ok) return { ...res, via: 'order', matchKey: on };
    } catch {}
  }
  return null;
}

function getCrmDbPath(dir) {
  if (!dir || typeof dir !== 'string') return null;
  const p = path.join(dir, 'crm.db');
  return fs.existsSync(p) ? p : null;
}

function isGroupChat(chatId) {
  const s = String(chatId || '').trim().toLowerCase();
  return !s || s.endsWith('@g.us') || s.includes('@broadcast') || s === 'status@broadcast';
}

function extractPhoneFromChatId(chatId) {
  const s = String(chatId || '').trim();
  if (!s || isGroupChat(s)) return null;
  if (s.endsWith('@lid')) return null; // privacy LID is not a phone number
  if (s.endsWith('@c.us') || s.endsWith('@s.whatsapp.net')) {
    return normalizePhone(s.split('@')[0]);
  }
  return normalizePhone(s);
}

function withCrmService(dir, fn) {
  const crmPath = getCrmDbPath(dir);
  if (!crmPath) return false;
  let db = null;
  try {
    db = openCrmDb(crmPath);
    const service = createCrmHubService(db, { dataDir: dir });
    fn(db, service);
    return true;
  } catch (err) {
    console.warn(`crm-sync-bridge skipped reason=${err?.code || err?.name || 'error'}`);
    return false;
  } finally {
    try { db?.close?.(); } catch {}
  }
}

function syncWaActivity({
  dir,
  siteId,
  chatId = '',
  phone = '',
  name = '',
  side = 'in',
  preview = '',
  fullText = '',
  actorName = '',
  messageId = '',
  occurredAt = new Date().toISOString(),
}) {
  if (!dir || !siteId) return false;
  if (chatId && isGroupChat(chatId)) return false;
  const normPhone = normalizePhone(phone) || extractPhoneFromChatId(chatId);
  const cleanChatId = String(chatId || '').trim();
  const isLid = cleanChatId.endsWith('@lid');
  if (!normPhone && !isLid) return false;
  if (normPhone && isExcludedPhone(normPhone, loadExcludedPhoneSet(dir))) return false;

  const iso = Number.isNaN(Date.parse(occurredAt)) ? new Date().toISOString() : new Date(occurredAt).toISOString();
  const cleanPreview = String(preview || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const cleanSide = side === 'out' ? 'out' : 'in';
  const cleanActor = String(actorName || siteId || '').trim();
  const cleanMsgId = String(messageId || '').trim();
  const isGenericActor = !String(actorName || '').trim() || cleanActor === String(siteId).trim();

  return withCrmService(dir, (db, service) => {
    let resolvedLeafId = null;
    db.exec('BEGIN IMMEDIATE');
    try {
      let leafId = null;
      if (isLid && !normPhone) {
        const hit = db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'wa_lid' AND normalized_value = ?`).get(cleanChatId);
        if (!hit) {
          db.exec('COMMIT');
          return;
        }
        leafId = hit.customer_id;
      } else {
        const up = service.resolveOrUpsertCustomer({
          phone: normPhone,
          name: String(name || '').trim() || undefined,
          siteIdForWa: siteId,
          waChatId: cleanChatId || undefined,
          nowIso: iso,
        });
        leafId = up.customerId;
      }
      if (!leafId) {
        db.exec('COMMIT');
        return;
      }
      resolvedLeafId = leafId;
      const { rootId } = service.resolveCluster(leafId);
      const targetId = rootId || leafId;

      db.prepare(`
        INSERT INTO crm_wa_touchpoints(customer_id, site_id, wa_chat_id, last_message_at, last_preview, last_side)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(customer_id, site_id) DO UPDATE SET
          wa_chat_id = COALESCE(excluded.wa_chat_id, crm_wa_touchpoints.wa_chat_id),
          last_message_at = CASE WHEN excluded.last_message_at >= COALESCE(crm_wa_touchpoints.last_message_at, '') THEN excluded.last_message_at ELSE crm_wa_touchpoints.last_message_at END,
          last_preview = CASE WHEN excluded.last_preview != '' AND excluded.last_message_at >= COALESCE(crm_wa_touchpoints.last_message_at, '') THEN excluded.last_preview ELSE crm_wa_touchpoints.last_preview END,
          last_side = CASE WHEN excluded.last_message_at >= COALESCE(crm_wa_touchpoints.last_message_at, '') THEN excluded.last_side ELSE crm_wa_touchpoints.last_side END
      `).run(leafId, siteId, cleanChatId || null, iso, cleanPreview, cleanSide);

      db.prepare(`UPDATE crm_customers SET wa_status = 'registered', updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at END WHERE id = ?`).run(iso, iso, leafId);

      if (cleanSide === 'out') {
        if (isGenericActor) {
          db.prepare(`
            UPDATE crm_customers
            SET last_contact_by = CASE
                  WHEN last_contact_at IS NULL OR ? > last_contact_at OR last_contact_by IS NULL OR last_contact_by = '' OR last_contact_by = ? THEN ?
                  ELSE last_contact_by
                END,
                last_contact_channel = 'WhatsApp',
                last_contact_at = CASE WHEN last_contact_at IS NULL OR ? > last_contact_at THEN ? ELSE last_contact_at END,
                updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at END
            WHERE id = ? AND (last_contact_at IS NULL OR ? >= last_contact_at)
          `).run(iso, siteId, cleanActor, iso, iso, iso, iso, targetId, iso);
        } else {
          db.prepare(`
            UPDATE crm_customers
            SET last_contact_by = ?,
                last_contact_channel = 'WhatsApp',
                last_contact_at = ?,
                updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at END
            WHERE id = ? AND (last_contact_at IS NULL OR ? >= last_contact_at)
          `).run(cleanActor, iso, iso, iso, targetId, iso);
        }
      }

      // Dedup HTTP send vs OpenWA webhook fromMe echo (can arrive in either order ~10-50ms apart)
      const nowWallIso = new Date().toISOString();
      let existingTl = null;
      if (cleanMsgId) {
        existingTl = db.prepare(`
          SELECT id, actor, title, detail, meta_json FROM crm_timeline_events
          WHERE customer_id = ? AND category = 'whatsapp_summary'
            AND json_extract(meta_json, '$.messageId') = ?
          LIMIT 1
        `).get(targetId, cleanMsgId);
      }
      if (!existingTl && cleanSide === 'out') {
        const cutoffIso = new Date(Date.now() - 5000).toISOString();
        const recent = db.prepare(`
          SELECT id, actor, title, detail, meta_json FROM crm_timeline_events
          WHERE customer_id = ? AND category = 'whatsapp_summary'
            AND created_at >= ?
            AND json_extract(meta_json, '$.siteId') = ?
            AND json_extract(meta_json, '$.side') = 'out'
          ORDER BY created_at DESC LIMIT 5
        `).all(targetId, cutoffIso, siteId);
        existingTl = recent.find((r) => {
          const existingIsGeneric = !r.actor || r.actor === String(siteId).trim();
          if (existingIsGeneric === isGenericActor) return false;
          if (cleanPreview && r.detail && r.detail === cleanPreview) return true;
          const rMeta = safeJsonParse(r.meta_json, {});
          if (cleanMsgId && rMeta.messageId && (String(rMeta.messageId).endsWith(cleanMsgId) || cleanMsgId.endsWith(String(rMeta.messageId)))) return true;
          return false;
        }) || null;
      }

      if (existingTl) {
        if (cleanSide === 'out' && !isGenericActor && (!existingTl.actor || existingTl.actor === String(siteId).trim())) {
          const mergedMeta = { ...safeJsonParse(existingTl.meta_json, {}), siteId, side: cleanSide, ...(cleanMsgId ? { messageId: cleanMsgId } : {}) };
          const nextDetail = cleanPreview || existingTl.detail || '';
          db.prepare(`
            UPDATE crm_timeline_events
            SET title = ?, actor = ?, detail = ?, meta_json = ?
            WHERE id = ?
          `).run(`${cleanActor} 通过 WhatsApp 发送消息`, cleanActor, nextDetail, JSON.stringify(mergedMeta), existingTl.id);
        }
      } else {
        const tlId = `tl_${crypto.randomUUID().replace(/-/g, '')}`;
        const meta = { siteId, side: cleanSide, ...(cleanMsgId ? { messageId: cleanMsgId } : {}) };
        db.prepare(`
          INSERT INTO crm_timeline_events(id, customer_id, store_id, category, title, detail, actor, meta_json, occurred_at, created_at)
          VALUES (?, ?, '', 'whatsapp_summary', ?, ?, ?, ?, ?, ?)
        `).run(
          tlId,
          targetId,
          cleanSide === 'out' ? `${cleanActor} 通过 WhatsApp 发送消息` : `收到客户 WhatsApp 来信（${siteId}）`,
          cleanPreview,
          cleanSide === 'out' ? cleanActor : 'customer',
          JSON.stringify(meta),
          iso,
          nowWallIso
        );
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
    if (resolvedLeafId && cleanSide === 'in') {
      tryAutoStitchWaStrongSignals({
        db,
        service,
        leafId: resolvedLeafId,
        siteId,
        normPhone,
        side: cleanSide,
        text: String(fullText || preview || ''),
        iso,
      });
    }
  });
}

function syncSiteCustomers({ dir, siteId, customers, actorName = '' }) {
  if (!dir || !siteId || !Array.isArray(customers) || customers.length === 0) return false;
  const slice = customers.slice(0, 2000);
  const nowIso = new Date().toISOString();

  const excludedSet = loadExcludedPhoneSet(dir);
  const cleanSiteId = normalizeMediaBuyer(siteId).toLowerCase();

  return withCrmService(dir, (db, service) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const c of slice) {
        if (!c || typeof c !== 'object') continue;
        if (c.isGroup || c.chatType === 'group') continue;
        if ((c.waChat && isGroupChat(c.waChat)) || (c.phone && isGroupChat(c.phone))) continue;
        const cleanPhoneRaw = piiGuard.isMaskedPlaceholder(c.phone) ? '' : c.phone;
        const cleanEmailRaw = piiGuard.isMaskedPlaceholder(c.email) ? '' : c.email;
        const cleanChatRaw = piiGuard.isChatToken(c.waChat) ? piiGuard.resolveChatToken(dir, c.waChat) : c.waChat;
        const normPhone = normalizePhone(cleanPhoneRaw) || extractPhoneFromChatId(cleanChatRaw);
        const normEmail = normalizeEmail(cleanEmailRaw);
        if (!normPhone && !normEmail) continue;
        if (normPhone && isExcludedPhone(normPhone, excludedSet)) continue;

        const custUpdated = c.updatedAt && !Number.isNaN(Date.parse(c.updatedAt))
          ? new Date(c.updatedAt).toISOString()
          : nowIso;
        const rawCustName = piiGuard.isMaskedPlaceholder(c.name) ? '' : String(c.name || '').trim();
        const up = service.resolveOrUpsertCustomer({
          phone: normPhone,
          email: normEmail,
          name: rawCustName || undefined,
          siteIdForWa: siteId,
          waChatId: typeof cleanChatRaw === 'string' && cleanChatRaw && !piiGuard.isChatToken(cleanChatRaw) ? cleanChatRaw : undefined,
          nowIso: custUpdated,
        });
        if (!up?.customerId) continue;

        if (c.id) {
          db.prepare(`
            INSERT OR IGNORE INTO crm_customer_identities(kind, normalized_value, customer_id, created_at)
            VALUES ('legacy_cid', ?, ?, ?)
          `).run(`${siteId}:${String(c.id)}`, up.customerId, nowIso);
        }
        if (typeof cleanChatRaw === 'string' && cleanChatRaw.endsWith('@lid')) {
          db.prepare(`
            INSERT OR IGNORE INTO crm_customer_identities(kind, normalized_value, customer_id, created_at)
            VALUES ('wa_lid', ?, ?, ?)
          `).run(cleanChatRaw, up.customerId, nowIso);
        }

        // Single-source-of-truth: NEVER accept client-submitted tier/customerStatus overwrites from sub-site agent docs!
        // Core state flows strictly downward (crm.db -> sub-site). Agent private alias/notes sync into per-agent profile table.
        const existing = db.prepare(`SELECT wa_status, tier FROM crm_customers WHERE id = ?`).get(up.customerId);
        if (existing) {
          const nextWa = cleanChatRaw ? 'registered' : existing.wa_status;
          const safeTier = VALID_GRADE_TIERS.has(String(existing.tier || '').toUpperCase())
            ? String(existing.tier).toUpperCase()
            : 'D';
          db.prepare(`UPDATE crm_customers SET wa_status = ?, tier = ? WHERE id = ?`)
            .run(nextWa, safeTier, up.customerId);
        }
        const { rootId } = service.resolveCluster(up.customerId);
        if (rootId && cleanSiteId) {
          const rawName = rawCustName;
          const phoneDigits = String(normPhone || '').replace(/\D/g, '');
          const nameDigits = rawName.replace(/\D/g, '');
          const isGenericName = !rawName || rawName === 'WhatsApp 客户' || rawName === 'Unknown user' || (phoneDigits && nameDigits === phoneDigits);
          const localAlias = isGenericName ? '' : rawName.slice(0, 120);
          const localNotes = String(c.notes || '').trim().slice(0, 4000);
          if (localAlias || localNotes) {
            const curProf = db.prepare(`SELECT alias_name, notes, tags_json FROM crm_customer_agent_profiles WHERE customer_id = ? AND agent_site = ?`).get(rootId, cleanSiteId);
            if (!curProf) {
              db.prepare(`
                INSERT INTO crm_customer_agent_profiles(customer_id, agent_site, alias_name, notes, tags_json, updated_at)
                VALUES (?, ?, ?, ?, '[]', ?)
              `).run(rootId, cleanSiteId, localAlias, localNotes, custUpdated);
            } else if ((!curProf.alias_name && localAlias) || (!curProf.notes && localNotes)) {
              db.prepare(`
                UPDATE crm_customer_agent_profiles
                SET alias_name = CASE WHEN alias_name = '' THEN ? ELSE alias_name END,
                    notes = CASE WHEN notes = '' THEN ? ELSE notes END,
                    updated_at = ?
                WHERE customer_id = ? AND agent_site = ?
              `).run(localAlias, localNotes, custUpdated, rootId, cleanSiteId);
            }
          }
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  });
}

/**
 * Read-only, zero-throw grade overlay backed by <dir>/crm.db (single source of truth for
 * customer tier & customerStatus across agent inbox, supervisor inspection, and collision radar).
 * Returns null when crm.db does not exist so isolated legacy tests remain untouched.
 */
function loadCrmGradeOverlay(dir) {
  const crmPath = getCrmDbPath(dir);
  if (!crmPath) return null;
  let db = null;
  try {
    db = new DatabaseSync(crmPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 3000');
    const customers = db.prepare(`SELECT id, primary_phone, primary_email, tier, customer_status, legacy_site, legacy_customer_id FROM crm_customers`).all();
    if (!customers.length) return null;

    const links = db.prepare(`SELECT primary_customer_id, linked_customer_id FROM crm_identity_links WHERE unlinked_at IS NULL`).all();
    const parentOf = new Map();
    for (const l of links) parentOf.set(l.linked_customer_id, l.primary_customer_id);
    const custById = new Map(customers.map((c) => [c.id, c]));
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

    const membersByRoot = new Map();
    for (const c of customers) {
      const rId = findRoot(c.id);
      if (!membersByRoot.has(rId)) membersByRoot.set(rId, []);
      membersByRoot.get(rId).push(c);
    }

    const paidRoots = new Set();
    const abandRoots = new Set();
    const ordersByRoot = new Map();
    for (const o of db.prepare(`
      SELECT customer_id, oms_order_id, store_id, media_buyer, record_kind, order_status, order_relation_type, amount, converted_order_id
      FROM scrm_orders_mirror
    `).all()) {
      const rId = findRoot(o.customer_id);
      const isPaid = o.record_kind === 'order' && ['paid', 'partially_refunded'].includes(String(o.order_status || '').toLowerCase()) && String(o.order_relation_type || 'normal') !== 'reship' && Number(o.amount || 0) > 0;
      const isActiveAb = o.record_kind === 'abandoned' && !o.converted_order_id;
      if (isPaid) paidRoots.add(rId);
      if (isActiveAb) abandRoots.add(rId);
      const buyerLow = normalizeMediaBuyer(o.media_buyer || '').toLowerCase();
      const buyerCanon = buyerLow === 'mangguo' ? 'mango' : buyerLow;
      if (!ordersByRoot.has(rId)) ordersByRoot.set(rId, []);
      ordersByRoot.get(rId).push({
        storeId: String(o.store_id || ''),
        omsOrderId: String(o.oms_order_id || ''),
        buyerCanon,
        isPaid,
        isActiveAb,
      });
    }
    const fpsByRoot = new Map();
    for (const fp of db.prepare(`
      SELECT customer_id, store_id, cart_items_json, viewed_products_json, dwell_seconds, tags_json
      FROM crm_customer_fingerprints
    `).all()) {
      const rId = findRoot(fp.customer_id);
      const cart = safeJsonParse(fp.cart_items_json, []);
      const tags = safeJsonParse(fp.tags_json, []);
      const viewed = safeJsonParse(fp.viewed_products_json, []);
      const hasCartOrLead = (Array.isArray(cart) && cart.length > 0) ||
        (Array.isArray(tags) && tags.some((t) => /^(?:v\d+_)?(?:lead_|coupon_)/i.test(String(t || '').trim())));
      const dwell = Math.max(0, Math.round(Number(fp.dwell_seconds || 0)));
      const viewedKeys = Array.isArray(viewed)
        ? viewed.map((it, idx) => (it && typeof it === 'object' ? String(it.sku || it.title || it.url || idx).trim().toLowerCase() : '')).filter(Boolean)
        : [];
      if (!fpsByRoot.has(rId)) fpsByRoot.set(rId, []);
      fpsByRoot.get(rId).push({ storeId: String(fp.store_id || ''), hasCartOrLead, dwell, viewedKeys });
    }

    const excludedSet = loadExcludedPhoneSet(dir, { db });

    // Agent display names from auth.db + crm_stores (read-only, zero-throw)
    const agentNames = new Map();
    const authPath = path.join(dir, 'auth.db');
    if (fs.existsSync(authPath)) {
      let adb = null;
      try {
        adb = new DatabaseSync(authPath, { readOnly: true });
        adb.exec('PRAGMA busy_timeout = 1500');
        for (const u of adb.prepare(`SELECT username, site, name FROM users WHERE role = 'agent'`).all()) {
          const nm = String(u.name || u.username || '').trim();
          if (u.username) agentNames.set(String(u.username).toLowerCase(), nm);
          if (u.site) agentNames.set(String(u.site).toLowerCase(), nm);
        }
      } catch {} finally { try { adb?.close?.(); } catch {} }
    }
    const storeOwners = new Map();
    const boundStoresByAgent = new Map();
    const addAgentStore = (rawAgent, sid) => {
      const low = normalizeMediaBuyer(rawAgent || '').toLowerCase();
      const canon = low === 'mangguo' ? 'mango' : low;
      if (!canon || !sid) return;
      if (!boundStoresByAgent.has(canon)) boundStoresByAgent.set(canon, new Set());
      boundStoresByAgent.get(canon).add(String(sid));
    };
    for (const s of db.prepare(`SELECT store_id, assigned_site, media_buyer, media_buyer_label FROM crm_stores`).all()) {
      const k = normalizeMediaBuyer(s.assigned_site || s.media_buyer || '').toLowerCase();
      if (k) {
        const canon = k === 'mangguo' ? 'mango' : k;
        storeOwners.set(s.store_id, canon);
        addAgentStore(canon, s.store_id);
        if (!agentNames.has(canon) && s.media_buyer_label) agentNames.set(canon, String(s.media_buyer_label));
      }
    }
    const storeBindings = new Map();
    try {
      for (const b of db.prepare(`SELECT store_id, username FROM crm_user_store_bindings`).all()) {
        const u = normalizeMediaBuyer(b.username || '').toLowerCase();
        if (!u) continue;
        const canon = u === 'mangguo' ? 'mango' : u;
        if (!storeBindings.has(b.store_id)) storeBindings.set(b.store_id, []);
        storeBindings.get(b.store_id).push(canon);
        addAgentStore(canon, b.store_id);
      }
    } catch {}

    const coMapByRoot = new Map();
    const ensureCo = (rId, rawSite) => {
      const low = normalizeMediaBuyer(rawSite || '').toLowerCase();
      const sid = low === 'mangguo' ? 'mango' : low;
      if (!sid) return null;
      if (!coMapByRoot.has(rId)) coMapByRoot.set(rId, new Map());
      const m = coMapByRoot.get(rId);
      if (!m.has(sid)) {
        m.set(sid, { siteId: sid, name: agentNames.get(sid) || sid, hasWa: false, hasStore: false, stores: [], lastMessageAt: null, lastSide: '' });
      }
      return m.get(sid);
    };
    const waRowsAll = db.prepare(`SELECT customer_id, site_id, legacy_customer_id, wa_chat_id, last_message_at, last_side FROM crm_wa_touchpoints`).all();
    for (const w of waRowsAll) {
      const rId = findRoot(w.customer_id);
      const e = ensureCo(rId, w.site_id);
      if (!e) continue;
      e.hasWa = true;
      if (w.last_message_at && (!e.lastMessageAt || Date.parse(w.last_message_at) > Date.parse(e.lastMessageAt))) {
        e.lastMessageAt = w.last_message_at;
        e.lastSide = w.last_side || '';
      }
    }
    for (const tp of db.prepare(`SELECT customer_id, store_id, media_buyer FROM crm_store_touchpoints`).all()) {
      const rId = findRoot(tp.customer_id);
      const owners = storeBindings.get(tp.store_id) || [storeOwners.get(tp.store_id) || tp.media_buyer].filter(Boolean);
      for (const o of owners) {
        const e = ensureCo(rId, o);
        if (!e) continue;
        e.hasStore = true;
        if (tp.store_id && !e.stores.includes(tp.store_id)) e.stores.push(tp.store_id);
      }
    }

    const gradeByRoot = new Map();
    for (const [rId, members] of membersByRoot.entries()) {
      const root = custById.get(rId) || members[0];
      let tier = '';
      for (const m of [root, ...members]) {
        const mt = String(m?.tier || '').trim().toUpperCase();
        if (VALID_GRADE_TIERS.has(mt) && (!tier || GRADE_TIER_RANK[mt] > GRADE_TIER_RANK[tier])) tier = mt;
      }
      if (!tier) tier = 'D';
      let explicitSt = '';
      for (const m of [root, ...members]) {
        const s = String(m?.customer_status || '').trim().toLowerCase();
        if (VALID_GRADE_STATUSES.has(s) && GRADE_STATUS_RANK[s] > GRADE_STATUS_RANK[explicitSt]) explicitSt = s;
      }
      const customerStatus = explicitSt || (paidRoots.has(rId) ? 'converted' : abandRoots.has(rId) ? 'abandoned' : '');
      const coAgents = coMapByRoot.has(rId) ? [...coMapByRoot.get(rId).values()] : [];
      gradeByRoot.set(rId, { customerId: rId, tier, customerStatus, coAgents });
    }

    const byPhone = new Map();
    const byDigits = new Map();
    const byEmail = new Map();
    const byLid = new Map();
    const byLegacy = new Map();

    const bind = (cid) => gradeByRoot.get(findRoot(cid)) || null;
    for (const c of customers) {
      const g = bind(c.id);
      if (!g) continue;
      if (c.primary_phone) {
        const np = normalizePhone(c.primary_phone);
        if (np) byPhone.set(np, g);
        const dg = String(c.primary_phone).replace(/\D/g, '');
        if (dg.length >= 7) byDigits.set(dg, g);
      }
      if (c.primary_email) {
        const ne = normalizeEmail(c.primary_email);
        if (ne) byEmail.set(ne, g);
      }
      if (c.legacy_site && c.legacy_customer_id) {
        byLegacy.set(`${c.legacy_site}:${c.legacy_customer_id}`, g);
      }
    }
    for (const idRow of db.prepare(`SELECT kind, normalized_value, customer_id FROM crm_customer_identities`).all()) {
      const g = bind(idRow.customer_id);
      if (!g) continue;
      if (idRow.kind === 'phone') {
        byPhone.set(idRow.normalized_value, g);
        const dg = String(idRow.normalized_value || '').replace(/\D/g, '');
        if (dg.length >= 7) byDigits.set(dg, g);
      } else if (idRow.kind === 'email') {
        byEmail.set(idRow.normalized_value, g);
      } else if (idRow.kind === 'wa_lid') {
        byLid.set(idRow.normalized_value, g);
      } else if (idRow.kind === 'legacy_cid') {
        byLegacy.set(idRow.normalized_value, g);
      }
    }
    for (const w of waRowsAll) {
      const g = bind(w.customer_id);
      if (!g) continue;
      if (w.site_id && w.legacy_customer_id) byLegacy.set(`${w.site_id}:${w.legacy_customer_id}`, g);
      if (w.wa_chat_id && String(w.wa_chat_id).endsWith('@lid')) byLid.set(String(w.wa_chat_id), g);
    }

    function lookup(c, siteId = '') {
      if (!c || typeof c !== 'object') return null;
      if (c.isGroup || c.chatType === 'group') return null;
      const waChat = String(c.waChat || '').trim();
      if (waChat && isGroupChat(waChat)) return null;
      const rawPhone = String(c.phone || '').trim();
      if (rawPhone) {
        if (isGroupChat(rawPhone)) return null;
        const np = normalizePhone(rawPhone);
        if (np && byPhone.has(np)) return byPhone.get(np);
        const dg = rawPhone.replace(/\D/g, '');
        if (dg.length >= 7 && byDigits.has(dg)) return byDigits.get(dg);
      }
      if (waChat) {
        if (waChat.endsWith('@lid') && byLid.has(waChat)) return byLid.get(waChat);
        const fromChat = extractPhoneFromChatId(waChat);
        if (fromChat && byPhone.has(fromChat)) return byPhone.get(fromChat);
      }
      const rawEmail = String(c.email || '').trim();
      if (rawEmail) {
        const ne = normalizeEmail(rawEmail);
        if (ne && byEmail.has(ne)) return byEmail.get(ne);
      }
      const cid = String(c.id || c.customerId || '').trim();
      if (siteId && cid) {
        const hit = byLegacy.get(`${siteId}:${cid}`);
        if (hit) return hit;
      }
      return null;
    }

    function isExcluded(c) {
      if (!c || typeof c !== 'object') return false;
      const rawPhone = String(c.phone || '').trim();
      if (rawPhone && isExcludedPhone(rawPhone, excludedSet)) return true;
      const waChat = String(c.waChat || '').trim();
      if (waChat && !isGroupChat(waChat)) {
        const fromChat = extractPhoneFromChatId(waChat);
        if (fromChat && isExcludedPhone(fromChat, excludedSet)) return true;
      }
      return false;
    }

    function isOrderInAgentScope(o, boundSet, agentCanon) {
      if (o.storeId && boundSet.has(o.storeId)) return true;
      const sid = String(o.storeId || '').trim().toLowerCase();
      const isManualOrLegacy = sid === 'chat_sale' || sid === 'legacy_site' || sid.startsWith('legacy_') || String(o.omsOrderId || '').startsWith('manual_');
      if (isManualOrLegacy) {
        return (o.buyerCanon && o.buyerCanon === agentCanon) || (!o.buyerCanon && boundSet.size > 0);
      }
      return false;
    }

    function scopeGradeForAgent(g, agentCanon) {
      if (!g || !agentCanon) return g;
      const boundSet = boundStoresByAgent.get(agentCanon) || new Set();
      const allOrds = ordersByRoot.get(g.customerId) || [];
      const allFps = fpsByRoot.get(g.customerId) || [];
      const scopedOrds = allOrds.filter((o) => isOrderInAgentScope(o, boundSet, agentCanon));
      const scopedFps = allFps.filter((f) => boundSet.has(f.storeId));
      const hasOtherStoreActivity = allOrds.length > scopedOrds.length || allFps.length > scopedFps.length;
      if (!hasOtherStoreActivity) return g;
      if (scopedOrds.some((o) => o.isPaid)) return { ...g, tier: 'S', customerStatus: 'converted' };
      if (scopedOrds.some((o) => o.isActiveAb)) return { ...g, tier: 'A', customerStatus: 'abandoned' };
      if (scopedFps.some((f) => f.hasCartOrLead)) return { ...g, tier: 'B', customerStatus: 'organic' };
      let totalDwell = 0;
      const seenViews = new Set();
      for (const f of scopedFps) {
        totalDwell += f.dwell;
        for (const k of f.viewedKeys) seenViews.add(k);
      }
      if (totalDwell > C_TIER_DWELL_THRESHOLD_SEC && seenViews.size > C_TIER_VIEWED_THRESHOLD) return { ...g, tier: 'C', customerStatus: 'organic' };
      return { ...g, tier: 'D', customerStatus: '' };
    }

    return { lookup, scopeGradeForAgent, isExcluded, excludedSet };
  } catch {
    return null;
  } finally {
    try { db?.close?.(); } catch {}
  }
}

function applyCrmGradeOverlay(list, overlay, siteId = '', opts = {}) {
  if (!overlay || !Array.isArray(list) || !list.length) return list;
  const selfSite = normalizeMediaBuyer(siteId || '').toLowerCase();
  const selfCanon = selfSite === 'mangguo' ? 'mango' : selfSite;
  const isolateCrossAgent = Boolean(opts?.isolateCrossAgent);
  for (const c of list) {
    if (!c || typeof c !== 'object') continue;
    if (overlay.isExcluded?.(c)) {
      c._crmExcluded = true;
      c._crmCoAgents = [];
      continue;
    }
    const gRaw = overlay.lookup(c, siteId);
    if (!gRaw) continue;
    const g = (isolateCrossAgent && selfCanon && typeof overlay.scopeGradeForAgent === 'function')
      ? overlay.scopeGradeForAgent(gRaw, selfCanon)
      : gRaw;
    c.tier = g.tier;
    c.customerStatus = g.customerStatus;
    c._crmId = g.customerId;
    c._crmCoAgents = isolateCrossAgent
      ? []
      : (Array.isArray(g.coAgents)
          ? g.coAgents.filter((a) => !selfCanon || a.siteId !== selfCanon)
          : []);
  }
  return list;
}

module.exports = {
  syncWaActivity,
  syncSiteCustomers,
  loadCrmGradeOverlay,
  applyCrmGradeOverlay,
  extractWaStrongSignals,
  tryAutoStitchWaStrongSignals,
};
