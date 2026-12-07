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
const { openCrmDb } = require('./crm-hub-db.cjs');
const { createCrmHubService } = require('./crm-hub-service.cjs');
const { normalizePhone, normalizeEmail, safeJsonParse } = require('./crm-hub-shared.cjs');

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
    const service = createCrmHubService(db);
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

  const iso = Number.isNaN(Date.parse(occurredAt)) ? new Date().toISOString() : new Date(occurredAt).toISOString();
  const cleanPreview = String(preview || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const cleanSide = side === 'out' ? 'out' : 'in';
  const cleanActor = String(actorName || siteId || '').trim();
  const cleanMsgId = String(messageId || '').trim();
  const isGenericActor = !String(actorName || '').trim() || cleanActor === String(siteId).trim();

  return withCrmService(dir, (db, service) => {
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
  });
}

function syncSiteCustomers({ dir, siteId, customers, actorName = '' }) {
  if (!dir || !siteId || !Array.isArray(customers) || customers.length === 0) return false;
  const slice = customers.slice(0, 2000);
  const nowIso = new Date().toISOString();

  return withCrmService(dir, (db, service) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const c of slice) {
        if (!c || typeof c !== 'object') continue;
        if (c.isGroup || c.chatType === 'group') continue;
        if ((c.waChat && isGroupChat(c.waChat)) || (c.phone && isGroupChat(c.phone))) continue;
        const normPhone = normalizePhone(c.phone);
        const normEmail = normalizeEmail(c.email);
        if (!normPhone && !normEmail) continue;

        const custUpdated = c.updatedAt && !Number.isNaN(Date.parse(c.updatedAt))
          ? new Date(c.updatedAt).toISOString()
          : nowIso;
        const up = service.resolveOrUpsertCustomer({
          phone: normPhone,
          email: normEmail,
          name: String(c.name || '').trim() || undefined,
          siteIdForWa: siteId,
          waChatId: typeof c.waChat === 'string' && c.waChat ? c.waChat : undefined,
          nowIso: custUpdated,
        });
        if (!up?.customerId) continue;

        if (c.id) {
          db.prepare(`
            INSERT OR IGNORE INTO crm_customer_identities(kind, normalized_value, customer_id, created_at)
            VALUES ('legacy_cid', ?, ?, ?)
          `).run(`${siteId}:${String(c.id)}`, up.customerId, nowIso);
        }
        if (typeof c.waChat === 'string' && c.waChat.endsWith('@lid')) {
          db.prepare(`
            INSERT OR IGNORE INTO crm_customer_identities(kind, normalized_value, customer_id, created_at)
            VALUES ('wa_lid', ?, ?, ?)
          `).run(c.waChat, up.customerId, nowIso);
        }

        const existing = db.prepare(`SELECT notes, tags_json, wa_status, tier, customer_status FROM crm_customers WHERE id = ?`).get(up.customerId);
        if (existing) {
          const nextNotes = existing.notes || String(c.notes || '').trim();
          const curTags = safeJsonParse(existing.tags_json, []);
          const mergedTags = Array.isArray(curTags) ? curTags : [];
          const nextWa = c.waChat ? 'registered' : existing.wa_status;
          const v1Tier = ['S', 'A', 'B', 'C', 'D'].includes(String(c.tier || '').toUpperCase()) ? String(c.tier).toUpperCase() : '';
          const v1Status = ['converted', 'abandoned', 'organic'].includes(String(c.customerStatus || '').toLowerCase()) ? String(c.customerStatus).toLowerCase() : '';
          const nextTier = ['S', 'A', 'B', 'C', 'D'].includes(String(existing.tier || '').toUpperCase())
            ? String(existing.tier).toUpperCase()
            : (v1Tier || 'D');
          db.prepare(`UPDATE crm_customers SET notes = ?, tags_json = ?, wa_status = ?, tier = ?, customer_status = ? WHERE id = ?`)
            .run(nextNotes, JSON.stringify(mergedTags), nextWa, nextTier, existing.customer_status || v1Status, up.customerId);
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  });
}

module.exports = {
  syncWaActivity,
  syncSiteCustomers,
};
