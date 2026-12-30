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
  emailsCanonicallyMatch,
  findBestEmailCustomerId,
  normalizeMediaBuyer,
  loadExcludedPhoneSet,
  isExcludedPhone,
  isPublicStandardStoreId,
  safeJsonParse,
} = require('./crm-hub-shared.cjs');
const {
  classifyFirstContact,
  formatInitiationOutput,
  normalizeAdReferralSignal,
} = require('./crm-initiation.cjs');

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
    const myEmailList = Array.from(myEmails);
    if (myEmailList.length > 0 && tEmails.length > 0 && !tEmails.some((e) => myEmailList.some((me) => emailsCanonicallyMatch(me, e)))) return false;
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
    if (myEmails.size > 0 && !Array.from(myEmails).some((me) => emailsCanonicallyMatch(me, em))) continue;
    const hitCid = findBestEmailCustomerId(db, em);
    if (!hitCid) continue;
    const targetRoot = service.resolveCluster(hitCid).rootId;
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
  adReferral = null,
  isLive = false,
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
      const { rootId, memberIds } = service.resolveCluster(leafId);
      const targetId = rootId || leafId;
      const clusterIds = memberIds && memberIds.length ? memberIds : [targetId];
      const phCluster = clusterIds.map(() => '?').join(', ');

      const existingSiteTp = db.prepare(`
        SELECT first_side, first_message_at, initiated_by, initiation_channel, initiation_detail_json, initiation_locked
        FROM crm_wa_touchpoints
        WHERE customer_id = ? AND site_id = ?
      `).get(leafId, siteId);
      const existingClusterTps = db.prepare(`
        SELECT customer_id, site_id, initiation_locked
        FROM crm_wa_touchpoints
        WHERE customer_id IN (${phCluster})
          AND (
            initiation_locked = 1
            OR last_side IN ('in', 'out')
            OR first_side IN ('in', 'out')
          )
      `).all(...clusterIds);
      const rootInit = db.prepare(`
        SELECT initiated_by, initiation_channel, initiated_at, initiation_site, initiation_detail_json, initiation_locked, greeting_eligible
        FROM crm_customers
        WHERE id = ?
      `).get(targetId);

      const normAd = normalizeAdReferralSignal(adReferral);
      const isFirstTouchEver = Boolean(!rootInit?.initiation_locked && existingClusterTps.length === 0);
      let firstContactClass = null;

      if (!existingSiteTp || !existingSiteTp.initiation_locked) {
        let hasPriorStoreRecord = false;
        let priorStoreDomain = '';
        let hasPriorPaidOrder = false;
        let customStoreDomains = [];
        if (cleanSide === 'in') {
          const cutoffIso = new Date(Date.parse(iso) + 5 * 60 * 1000).toISOString();
          const stHit = db.prepare(`
            SELECT store_domain, first_seen_at
            FROM crm_store_touchpoints
            WHERE customer_id IN (${phCluster}) AND first_seen_at <= ?
            ORDER BY first_seen_at ASC LIMIT 1
          `).get(...clusterIds, cutoffIso);
          const fpHit = !stHit
            ? db.prepare(`
                SELECT store_domain, COALESCE(first_visited_at, updated_at) AS seen_at
                FROM crm_customer_fingerprints
                WHERE customer_id IN (${phCluster}) AND COALESCE(first_visited_at, updated_at) <= ?
                ORDER BY seen_at ASC LIMIT 1
              `).get(...clusterIds, cutoffIso)
            : null;
          const ordHit = db.prepare(`
            SELECT store_domain, record_kind, order_status, order_relation_type, amount
            FROM scrm_orders_mirror
            WHERE customer_id IN (${phCluster}) AND COALESCE(placed_at, synced_at) <= ?
            ORDER BY COALESCE(placed_at, synced_at) ASC
          `).all(...clusterIds, cutoffIso);
          hasPriorPaidOrder = ordHit.some(
            (o) => o.record_kind === 'order' && ['paid', 'partially_refunded'].includes(String(o.order_status || '').toLowerCase()) && String(o.order_relation_type || 'normal') !== 'reship' && Number(o.amount || 0) > 0
          );
          if (stHit || fpHit || ordHit.length > 0) {
            hasPriorStoreRecord = true;
            priorStoreDomain = stHit?.store_domain || fpHit?.store_domain || ordHit[0]?.store_domain || '';
          }
          try {
            customStoreDomains = db.prepare(`SELECT store_domain FROM crm_stores WHERE enabled = 1`).all().map((r) => r.store_domain).filter(Boolean);
          } catch {}
        }
        firstContactClass = classifyFirstContact({
          side: cleanSide,
          text: String(fullText || preview || ''),
          adReferral: normAd,
          hasPriorStoreRecord,
          priorStoreDomain,
          hasPriorPaidOrder,
          customStoreDomains,
          isLive: Boolean(isLive),
          isFirstTouchEver,
          isHistoryTruncated: false,
          isExcluded: false,
        });
      }

      db.prepare(`
        INSERT INTO crm_wa_touchpoints(
          customer_id, site_id, wa_chat_id, last_message_at, last_preview, last_side,
          first_side, first_message_at, first_preview, initiated_by, initiation_channel, initiation_detail_json, initiation_locked
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(customer_id, site_id) DO UPDATE SET
          wa_chat_id = COALESCE(excluded.wa_chat_id, crm_wa_touchpoints.wa_chat_id),
          last_message_at = CASE WHEN excluded.last_message_at >= COALESCE(crm_wa_touchpoints.last_message_at, '') THEN excluded.last_message_at ELSE crm_wa_touchpoints.last_message_at END,
          last_preview = CASE WHEN excluded.last_preview != '' AND excluded.last_message_at >= COALESCE(crm_wa_touchpoints.last_message_at, '') THEN excluded.last_preview ELSE crm_wa_touchpoints.last_preview END,
          last_side = CASE WHEN excluded.last_message_at >= COALESCE(crm_wa_touchpoints.last_message_at, '') THEN excluded.last_side ELSE crm_wa_touchpoints.last_side END,
          first_side = CASE WHEN crm_wa_touchpoints.initiation_locked = 1 THEN crm_wa_touchpoints.first_side ELSE excluded.first_side END,
          first_message_at = CASE WHEN crm_wa_touchpoints.initiation_locked = 1 THEN crm_wa_touchpoints.first_message_at ELSE excluded.first_message_at END,
          first_preview = CASE WHEN crm_wa_touchpoints.initiation_locked = 1 THEN crm_wa_touchpoints.first_preview ELSE excluded.first_preview END,
          initiated_by = CASE WHEN crm_wa_touchpoints.initiation_locked = 1 THEN crm_wa_touchpoints.initiated_by ELSE excluded.initiated_by END,
          initiation_channel = CASE WHEN crm_wa_touchpoints.initiation_locked = 1 THEN crm_wa_touchpoints.initiation_channel ELSE excluded.initiation_channel END,
          initiation_detail_json = CASE WHEN crm_wa_touchpoints.initiation_locked = 1 THEN crm_wa_touchpoints.initiation_detail_json ELSE excluded.initiation_detail_json END,
          initiation_locked = CASE WHEN crm_wa_touchpoints.initiation_locked = 1 THEN 1 ELSE excluded.initiation_locked END
      `).run(
        leafId,
        siteId,
        cleanChatId || null,
        iso,
        cleanPreview,
        cleanSide,
        firstContactClass ? cleanSide : (existingSiteTp?.first_side || ''),
        firstContactClass ? iso : (existingSiteTp?.first_message_at || null),
        firstContactClass ? cleanPreview : '',
        firstContactClass ? firstContactClass.initiatedBy : (existingSiteTp?.initiated_by || ''),
        firstContactClass ? firstContactClass.channel : (existingSiteTp?.initiation_channel || ''),
        firstContactClass ? JSON.stringify(firstContactClass.detail || {}) : (existingSiteTp?.initiation_detail_json || '{}'),
        firstContactClass ? 1 : Number(existingSiteTp?.initiation_locked || 0)
      );

      // Late CTWA adReferral enrichment on the very first message (never flips agent <-> customer)
      if (existingSiteTp?.initiation_locked && existingSiteTp.initiation_channel === 'direct_referral' && normAd) {
        const mergedDetail = {
          ...safeJsonParse(existingSiteTp.initiation_detail_json, {}),
          reason: 'ctwa_ad_referral',
          platform: normAd.platform,
          ...(normAd.sourceId ? { sourceId: normAd.sourceId } : {}),
          ...(normAd.headline ? { headline: normAd.headline } : {}),
        };
        db.prepare(`
          UPDATE crm_wa_touchpoints
          SET initiation_channel = 'ctwa_ad', initiation_detail_json = ?
          WHERE customer_id = ? AND site_id = ?
        `).run(JSON.stringify(mergedDetail), leafId, siteId);
      }

      if (firstContactClass && !rootInit?.initiation_locked) {
        db.prepare(`
          UPDATE crm_customers
          SET initiated_by = ?,
              initiation_channel = ?,
              initiated_at = ?,
              initiation_site = ?,
              initiation_detail_json = ?,
              initiation_locked = 1,
              greeting_eligible = ?
          WHERE id = ? AND initiation_locked = 0
        `).run(
          firstContactClass.initiatedBy,
          firstContactClass.channel,
          iso,
          siteId,
          JSON.stringify(firstContactClass.detail || {}),
          firstContactClass.greetingEligible ? 1 : 0,
          targetId
        );
      } else if (rootInit?.initiation_locked && rootInit.initiation_channel === 'direct_referral' && normAd) {
        const mergedRootDetail = {
          ...safeJsonParse(rootInit.initiation_detail_json, {}),
          reason: 'ctwa_ad_referral',
          platform: normAd.platform,
          ...(normAd.sourceId ? { sourceId: normAd.sourceId } : {}),
          ...(normAd.headline ? { headline: normAd.headline } : {}),
        };
        db.prepare(`
          UPDATE crm_customers
          SET initiation_channel = 'ctwa_ad', initiation_detail_json = ?
          WHERE id = ?
        `).run(JSON.stringify(mergedRootDetail), targetId);
      }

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
        // Upgrade direct_referral -> ctwa_ad when subsite doc carries Meta CTWA adReferral (e.g. @lid mapped after first hook)
        const docAdRef = normalizeAdReferralSignal(c.adReferral);
        if (rootId && docAdRef) {
          const curInit = db.prepare(`SELECT initiation_channel, initiation_detail_json FROM crm_customers WHERE id = ?`).get(rootId);
          if (curInit && curInit.initiation_channel === 'direct_referral') {
            const merged = {
              ...safeJsonParse(curInit.initiation_detail_json, {}),
              reason: 'ctwa_ad_referral',
              platform: docAdRef.platform,
              ...(docAdRef.sourceId ? { sourceId: docAdRef.sourceId } : {}),
              ...(docAdRef.headline ? { headline: docAdRef.headline } : {}),
            };
            db.prepare(`UPDATE crm_customers SET initiation_channel = 'ctwa_ad', initiation_detail_json = ? WHERE id = ?`).run(JSON.stringify(merged), rootId);
            db.prepare(`UPDATE crm_wa_touchpoints SET initiation_channel = 'ctwa_ad', initiation_detail_json = ? WHERE customer_id = ? AND site_id = ? AND initiation_channel = 'direct_referral'`).run(JSON.stringify(merged), up.customerId, siteId);
          }
        }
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
    const custColSet = new Set(db.prepare(`PRAGMA table_info(crm_customers)`).all().map((c) => c.name));
    const hasInitCols = custColSet.has('initiated_by') && custColSet.has('initiation_channel');
    const customers = db.prepare(
      hasInitCols
        ? `SELECT id, primary_phone, primary_email, tier, customer_status, legacy_site, legacy_customer_id,
                  initiated_by, initiation_channel, initiated_at, initiation_site, greeting_eligible, initiation_detail_json
           FROM crm_customers`
        : `SELECT id, primary_phone, primary_email, tier, customer_status, legacy_site, legacy_customer_id FROM crm_customers`
    ).all();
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
    const waColSet = new Set(db.prepare(`PRAGMA table_info(crm_wa_touchpoints)`).all().map((c) => c.name));
    const hasWaInitCols = waColSet.has('initiated_by') && waColSet.has('initiation_channel');
    const waRowsAll = db.prepare(
      hasWaInitCols
        ? `SELECT customer_id, site_id, legacy_customer_id, wa_chat_id, last_message_at, last_side,
                  first_message_at, initiated_by, initiation_channel, initiation_detail_json
           FROM crm_wa_touchpoints`
        : `SELECT customer_id, site_id, legacy_customer_id, wa_chat_id, last_message_at, last_side FROM crm_wa_touchpoints`
    ).all();
    const siteInitByRoot = new Map();
    for (const w of waRowsAll) {
      const rId = findRoot(w.customer_id);
      const e = ensureCo(rId, w.site_id);
      if (!e) continue;
      e.hasWa = true;
      if (w.last_message_at && (!e.lastMessageAt || Date.parse(w.last_message_at) > Date.parse(e.lastMessageAt))) {
        e.lastMessageAt = w.last_message_at;
        e.lastSide = w.last_side || '';
      }
      if (hasWaInitCols && (w.initiated_by || w.initiation_channel)) {
        const sLow = normalizeMediaBuyer(w.site_id || '').toLowerCase();
        const sCanon = sLow === 'mangguo' ? 'mango' : sLow;
        if (sCanon) {
          if (!siteInitByRoot.has(rId)) siteInitByRoot.set(rId, {});
          const prevSiteInit = siteInitByRoot.get(rId)[sCanon];
          const curTs = Date.parse(w.first_message_at || '') || 0;
          const prevTs = Date.parse(prevSiteInit?.initiatedAt || '') || 0;
          if (!prevSiteInit || (curTs > 0 && (prevTs === 0 || curTs < prevTs))) {
            siteInitByRoot.get(rId)[sCanon] = formatInitiationOutput({
              initiatedBy: w.initiated_by,
              channel: w.initiation_channel,
              initiatedAt: w.first_message_at || null,
              siteId: sCanon,
              greetingEligible: Boolean(safeJsonParse(w.initiation_detail_json, {}).isLive && safeJsonParse(w.initiation_detail_json, {}).isFirstTouchEver && w.initiated_by === 'customer'),
              detail: safeJsonParse(w.initiation_detail_json, {}),
            });
          }
        }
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
      let initiation = null;
      if (hasInitCols) {
        const initSource = [root, ...members]
          .filter((m) => m && (m.initiated_by || m.initiation_channel))
          .sort((a, b) => (Date.parse(a.initiated_at || '') || Number.MAX_SAFE_INTEGER) - (Date.parse(b.initiated_at || '') || Number.MAX_SAFE_INTEGER))[0];
        if (initSource) {
          initiation = formatInitiationOutput({
            initiatedBy: initSource.initiated_by,
            channel: initSource.initiation_channel,
            initiatedAt: initSource.initiated_at || null,
            siteId: initSource.initiation_site || '',
            greetingEligible: Boolean(initSource.greeting_eligible),
            detail: safeJsonParse(initSource.initiation_detail_json, {}),
          });
        }
      }
      const siteInitiations = siteInitByRoot.get(rId) || {};
      gradeByRoot.set(rId, { customerId: rId, tier, customerStatus, coAgents, initiation, siteInitiations });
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
      if (o.storeId && (boundSet.has(o.storeId) || isPublicStandardStoreId(o.storeId))) return true;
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
      const scopedFps = allFps.filter((f) => boundSet.has(f.storeId) || isPublicStandardStoreId(f.storeId));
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
    c._crmInitiation = (isolateCrossAgent && selfCanon)
      ? (g.siteInitiations?.[selfCanon] || (g.initiation?.siteId && normalizeMediaBuyer(g.initiation.siteId).toLowerCase() === selfCanon ? g.initiation : null))
      : (g.initiation || (selfCanon && g.siteInitiations?.[selfCanon]) || null);
    c._crmCoAgents = isolateCrossAgent
      ? []
      : (Array.isArray(g.coAgents)
          ? g.coAgents.filter((a) => !selfCanon || a.siteId !== selfCanon)
          : []);
  }
  return list;
}

const PUSH_PLACEHOLDER_NAMES = new Set([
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

function isPushPlaceholderName(raw, id = '') {
  const n = String(raw || '').trim();
  if (!n || (id && n === id) || n.startsWith('待绑定付款单')) return true;
  return PUSH_PLACEHOLDER_NAMES.has(n.toLowerCase());
}

function looksLikeBarePhone(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  const stripped = s.replace(/[\s\-()+.]/g, '');
  return /^\d{7,18}$/.test(stripped);
}

/**
 * Lightweight read-only lookup for incoming WhatsApp APNs push notifications:
 * resolves the agent's real customer card name (private alias -> CRM real name -> first+last)
 * and canonical CRM customerId so lock-screen pushes show the customer card name instead of bare phone digits.
 */
function resolveWaChatPushProfile({ dir, siteId = '', chatId = '', phone = '' } = {}) {
  const dbPath = getCrmDbPath(dir);
  if (!dbPath) return { customerId: '', displayName: '' };
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const cleanSite = normalizeMediaBuyer(siteId || '').toLowerCase();
    const agentCanon = cleanSite === 'mangguo' ? 'mango' : cleanSite;
    const cleanChat = String(chatId || '').trim();
    const normPhone = normalizePhone(phone || extractPhoneFromChatId(cleanChat) || '');

    let matchedCustomerId = '';
    if (cleanChat && agentCanon) {
      const tp = db.prepare(`
        SELECT customer_id FROM crm_wa_touchpoints
        WHERE lower(site_id) = ? AND wa_chat_id = ?
        LIMIT 1
      `).get(agentCanon, cleanChat);
      if (tp?.customer_id) matchedCustomerId = String(tp.customer_id);
    }
    if (!matchedCustomerId && cleanChat) {
      const tpAny = db.prepare(`
        SELECT customer_id FROM crm_wa_touchpoints
        WHERE wa_chat_id = ?
        ORDER BY last_message_at DESC LIMIT 1
      `).get(cleanChat);
      if (tpAny?.customer_id) matchedCustomerId = String(tpAny.customer_id);
    }
    if (!matchedCustomerId && normPhone) {
      const idHit = db.prepare(`
        SELECT customer_id FROM crm_customer_identities
        WHERE kind = 'phone' AND normalized_value = ?
        LIMIT 1
      `).get(normPhone);
      if (idHit?.customer_id) matchedCustomerId = String(idHit.customer_id);
    }
    if (!matchedCustomerId && normPhone) {
      const cHit = db.prepare(`
        SELECT id FROM crm_customers WHERE primary_phone = ? LIMIT 1
      `).get(normPhone);
      if (cHit?.id) matchedCustomerId = String(cHit.id);
    }
    if (!matchedCustomerId) return { customerId: '', displayName: '' };

    // Resolve soft-link cluster root & all member IDs
    const seen = new Set([matchedCustomerId]);
    let rootId = matchedCustomerId;
    for (let i = 0; i < 6; i++) {
      const up = db.prepare(`SELECT primary_customer_id FROM crm_identity_links WHERE linked_customer_id = ? AND unlinked_at IS NULL LIMIT 1`).get(rootId);
      if (!up?.primary_customer_id || seen.has(up.primary_customer_id)) break;
      rootId = String(up.primary_customer_id);
      seen.add(rootId);
    }
    const queue = [rootId];
    const memberIds = new Set([rootId]);
    while (queue.length > 0 && memberIds.size < 20) {
      const cur = queue.shift();
      const children = db.prepare(`SELECT linked_customer_id FROM crm_identity_links WHERE primary_customer_id = ? AND unlinked_at IS NULL`).all(cur);
      for (const ch of children) {
        const cid = String(ch.linked_customer_id || '');
        if (cid && !memberIds.has(cid)) {
          memberIds.add(cid);
          queue.push(cid);
        }
      }
    }
    const mArr = Array.from(memberIds);
    const ph = mArr.map(() => '?').join(', ');

    if (agentCanon) {
      const aliasRow = db.prepare(`
        SELECT alias_name FROM crm_customer_agent_profiles
        WHERE customer_id IN (${ph}) AND lower(agent_site) = ? AND trim(alias_name) != ''
        ORDER BY updated_at DESC LIMIT 1
      `).get(...mArr, agentCanon);
      const alias = String(aliasRow?.alias_name || '').trim();
      if (alias && !isPushPlaceholderName(alias, rootId) && !looksLikeBarePhone(alias)) {
        return { customerId: rootId, displayName: alias };
      }
    }

    const rows = db.prepare(`SELECT id, name, first_name, last_name FROM crm_customers WHERE id IN (${ph})`).all(...mArr);
    const rootRow = rows.find((r) => r.id === rootId) || rows[0];
    const ordered = rootRow ? [rootRow, ...rows.filter((r) => r.id !== rootRow.id)] : rows;
    for (const r of ordered) {
      const n = String(r?.name || '').trim();
      if (n && !isPushPlaceholderName(n, r.id) && !looksLikeBarePhone(n)) {
        return { customerId: rootId, displayName: n };
      }
      const full = [String(r?.first_name || '').trim(), String(r?.last_name || '').trim()].filter(Boolean).join(' ').trim();
      if (full && !isPushPlaceholderName(full, r.id) && !looksLikeBarePhone(full)) {
        return { customerId: rootId, displayName: full };
      }
    }
    return { customerId: rootId, displayName: '' };
  } catch {
    return { customerId: '', displayName: '' };
  } finally {
    try { db?.close?.(); } catch {}
  }
}

/**
 * Computes strictly tenant-scoped today's paid order summary (default Asia/Shanghai UTC+8 business day)
 * for iOS Lock Screen Live Activity (`SalesTickerAttributes`) and `GET /api/mobile/sales/today`.
 * Works identically on master and every sub-site process (read-only against shared `<dir>/crm.db`).
 */
function getAgentTodaySalesSummaryFromDir({ dir, user = null, tzOffsetMinutes = 480, nowMs = Date.now() } = {}) {
  const offsetMs = (Number.isFinite(Number(tzOffsetMinutes)) ? Number(tzOffsetMinutes) : 480) * 60 * 1000;
  const shifted = new Date(nowMs + offsetMs);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  const dayKey = `${y}-${m}-${d}`;
  const dayStartUtcMs = Date.UTC(y, shifted.getUTCMonth(), shifted.getUTCDate(), 0, 0, 0) - offsetMs;
  const dayStartIso = new Date(dayStartUtcMs).toISOString();

  const empty = {
    dayKey,
    todayOrderCount: 0,
    todayRevenue: '0.00',
    currency: 'USD',
    latest: null,
    updatedAtEpoch: Math.floor(nowMs / 1000),
  };

  const dbPath = getCrmDbPath(dir);
  if (!dbPath || !user || user.role === 'tech') return empty;

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const isSup = user.role === 'admin' || user.role === 'supervisor';
    const rawSiteList = [];
    const addSiteCand = (raw) => {
      const clean = String(raw || '').trim().toLowerCase();
      if (!clean) return;
      if (!rawSiteList.includes(clean)) rawSiteList.push(clean);
      const norm = normalizeMediaBuyer(clean).toLowerCase();
      const canon = norm === 'mangguo' ? 'mango' : norm;
      if (canon && !rawSiteList.includes(canon)) rawSiteList.push(canon);
    };
    addSiteCand(user.site);
    addSiteCand(user.username);
    if (Array.isArray(user.sites)) for (const s of user.sites) addSiteCand(s);
    if (Array.isArray(user.extraSites)) for (const s of user.extraSites) addSiteCand(s);
    if (Array.isArray(user.grantedSites)) for (const s of user.grantedSites) addSiteCand(s);
    const agentCanonSet = new Set(rawSiteList);

    let boundSet = null;
    if (!isSup) {
      boundSet = new Set();
      const candidates = rawSiteList;
      if (candidates.length) {
        const ph = candidates.map(() => '?').join(', ');
        for (const r of db.prepare(`SELECT store_id FROM crm_user_store_bindings WHERE lower(username) IN (${ph})`).all(...candidates)) {
          if (r?.store_id) boundSet.add(String(r.store_id));
        }
        for (const r of db.prepare(`SELECT store_id FROM crm_stores WHERE lower(assigned_site) IN (${ph}) OR lower(media_buyer) IN (${ph})`).all(...candidates, ...candidates)) {
          if (r?.store_id) boundSet.add(String(r.store_id));
        }
      }
    }

    const rawOrders = db.prepare(`
      SELECT o.oms_order_id, o.customer_id, o.store_id, o.store_domain, o.order_number,
             o.order_status, o.order_relation_type, o.amount, o.refunded_amount, o.currency,
             o.media_buyer, o.paid_at, o.placed_at, o.synced_at,
             c.name AS customer_name, c.first_name, c.last_name, c.primary_phone, c.primary_email
      FROM scrm_orders_mirror o
      JOIN crm_customers c ON c.id = o.customer_id
      WHERE o.record_kind = 'order'
        AND o.order_status IN ('paid', 'partially_refunded')
        AND COALESCE(o.order_relation_type, 'normal') != 'reship'
        AND CAST(o.amount AS REAL) > 0
        AND COALESCE(o.paid_at, o.placed_at, o.synced_at) >= ?
      ORDER BY COALESCE(o.paid_at, o.placed_at, o.synced_at) DESC
      LIMIT 300
    `).all(dayStartIso);

    const waClusterCache = new Map();
    const hasAgentWaTouchpoint = (cid) => {
      if (!rawSiteList.length) return false;
      if (waClusterCache.has(cid)) return waClusterCache.get(cid);
      const ph = rawSiteList.map(() => '?').join(', ');
      const hit = db.prepare(`
        SELECT 1 FROM crm_wa_touchpoints
        WHERE customer_id = ? AND lower(site_id) IN (${ph})
        LIMIT 1
      `).get(cid, ...rawSiteList);
      const ok = Boolean(hit);
      waClusterCache.set(cid, ok);
      return ok;
    };

    const visible = [];
    for (const o of rawOrders) {
      if (!isSup) {
        const sid = String(o.store_id || '');
        const inBound = boundSet && boundSet.has(sid);
        const ordBuyerRaw = normalizeMediaBuyer(o.media_buyer || '').toLowerCase();
        const ordBuyer = ordBuyerRaw === 'mangguo' ? 'mango' : ordBuyerRaw;
        const isManualOwn = (sid === 'chat_sale' || String(o.oms_order_id || '').startsWith('manual_'))
          && Boolean(ordBuyer) && agentCanonSet.has(ordBuyer);
        const inPublicWa = isPublicStandardStoreId(sid) && hasAgentWaTouchpoint(o.customer_id);
        if (!inBound && !isManualOwn && !inPublicWa) continue;
      }
      visible.push(o);
    }

    if (!visible.length) return empty;

    let totalRev = 0;
    for (const o of visible) {
      totalRev += Math.max(0, Number(o.amount || 0) - Number(o.refunded_amount || 0));
    }

    const latestRow = visible[0];
    let latestName = '';
    if (rawSiteList.length) {
      const ph = rawSiteList.map(() => '?').join(', ');
      const aliasRow = db.prepare(`
        SELECT alias_name FROM crm_customer_agent_profiles
        WHERE customer_id = ? AND lower(agent_site) IN (${ph}) AND trim(alias_name) != ''
        ORDER BY updated_at DESC LIMIT 1
      `).get(latestRow.customer_id, ...rawSiteList);
      const alias = String(aliasRow?.alias_name || '').trim();
      if (alias && !isPushPlaceholderName(alias, latestRow.customer_id)) latestName = alias;
    }
    if (!latestName) {
      const n = String(latestRow.customer_name || '').trim();
      if (n && !isPushPlaceholderName(n, latestRow.customer_id)) {
        latestName = n;
      } else {
        const full = [String(latestRow.first_name || '').trim(), String(latestRow.last_name || '').trim()].filter(Boolean).join(' ').trim();
        latestName = full || String(latestRow.primary_phone || latestRow.primary_email || '客户');
      }
    }

    const paidCountForCust = Number(db.prepare(`
      SELECT COUNT(*) AS n FROM scrm_orders_mirror
      WHERE customer_id = ? AND record_kind = 'order'
        AND order_status IN ('paid', 'partially_refunded')
        AND COALESCE(order_relation_type, 'normal') != 'reship'
        AND CAST(amount AS REAL) > 0
    `).get(latestRow.customer_id)?.n || 1);
    const tierBadge = paidCountForCust > 1 ? '老客复购 · S' : '新晋 S 级';
    const paidTs = Date.parse(latestRow.paid_at || latestRow.placed_at || latestRow.synced_at || '') || nowMs;

    return {
      dayKey,
      todayOrderCount: visible.length,
      todayRevenue: totalRev.toFixed(2),
      currency: String(latestRow.currency || 'USD'),
      latest: {
        customerId: String(latestRow.customer_id || ''),
        customerName: latestName,
        orderNo: String(latestRow.order_number || latestRow.oms_order_id || ''),
        amount: Number(latestRow.amount || 0).toFixed(2),
        storeDomain: String(latestRow.store_domain || ''),
        tierBadge,
        paidAt: latestRow.paid_at || latestRow.placed_at || latestRow.synced_at || new Date(nowMs).toISOString(),
      },
      updatedAtEpoch: Math.floor(Math.max(paidTs, nowMs) / 1000),
    };
  } catch {
    return empty;
  } finally {
    try { db?.close?.(); } catch {}
  }
}

module.exports = {
  syncWaActivity,
  syncSiteCustomers,
  loadCrmGradeOverlay,
  applyCrmGradeOverlay,
  extractWaStrongSignals,
  tryAutoStitchWaStrongSignals,
  resolveWaChatPushProfile,
  getAgentTodaySalesSummaryFromDir,
};
