'use strict';

/**
 * PRD SCRM-001: Lossless, idempotent V1 -> V2 migration script.
 * 1. Creates a timestamped physical cold backup of every *.db file in dataDir BEFORE migrating.
 * 2. Reads every site-<slot>.db (excluding site-master.db) read-only, skipping WhatsApp groups (@g.us / isGroup).
 * 3. Merges customers idempotently into unified crm.db by normalized phone/email, preserving WA touchpoints, tags, notes.
 * 4. Archives V1 manual orders (c.orders[]) into read-only legacy_manual_orders (never pushed to OMS, never triggers todos).
 *
 * Usage: node work/wa-replica/crm-hub-migrate.cjs [dataDir]
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { openCrmDb, withTransaction } = require('./crm-hub-db.cjs');
const { normalizePhone, normalizeEmail, toIsoUtc, safeJsonParse } = require('./crm-hub-shared.cjs');

function createColdBackup(dataDir) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupRoot = path.join(dataDir, 'backups', `v1-pre-v2-${stamp}`);
  fs.mkdirSync(backupRoot, { recursive: true });
  const copied = [];
  if (!fs.existsSync(dataDir)) return { backupRoot, copied };
  for (const entry of fs.readdirSync(dataDir)) {
    if (!/\.db(-wal|-shm)?$/.test(entry)) continue;
    const src = path.join(dataDir, entry);
    if (!fs.statSync(src).isFile()) continue;
    fs.copyFileSync(src, path.join(backupRoot, entry));
    copied.push(entry);
  }
  return { backupRoot, copied };
}

function collectTagNames(raw, outMap) {
  if (!raw) return;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      if (item.id && item.name) outMap.set(String(item.id), String(item.name).trim());
      if (Array.isArray(item.tags)) collectTagNames(item.tags, outMap);
    }
  } else if (typeof raw === 'object') {
    for (const k of ['tags', 'tagGroups', 'sharedTagGroups']) {
      if (Array.isArray(raw[k])) collectTagNames(raw[k], outMap);
    }
  }
}

function readLegacySiteDoc(siteDbPath) {
  const sdb = new DatabaseSync(siteDbPath, { readOnly: true });
  sdb.exec('PRAGMA busy_timeout = 3000;');
  try {
    const hasDoc = sdb.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'doc'`).get();
    if (!hasDoc) return { customers: [], messages: {}, tagMap: new Map() };
    const customers = [];
    const messages = {};
    const tagMap = new Map();
    for (const row of sdb.prepare(`SELECT key, json FROM doc`).all()) {
      if (row.key === 'customers') {
        const arr = safeJsonParse(row.json, []);
        if (Array.isArray(arr)) customers.push(...arr);
      } else if (row.key.startsWith('customers/')) {
        const obj = safeJsonParse(row.json, null);
        if (obj && typeof obj === 'object') customers.push(obj);
      } else if (row.key.startsWith('messages/')) {
        const cid = row.key.slice('messages/'.length);
        const arr = safeJsonParse(row.json, []);
        if (Array.isArray(arr)) messages[cid] = arr;
      } else if (['tags', 'tagGroups', 'sharedTagGroups', 'shared'].includes(row.key)) {
        collectTagNames(safeJsonParse(row.json, null), tagMap);
      }
    }
    return { customers, messages, tagMap };
  } finally {
    sdb.close();
  }
}

function isGroupCustomer(c) {
  if (!c || typeof c !== 'object') return true;
  if (c.isGroup || c.chatType === 'group') return true;
  const wa = String(c.waChat || c.waChatId || c.phone || c.id || '').toLowerCase();
  return wa.includes('@g.us') || wa.includes('@broadcast');
}

function migrateV1ToCrmDb(dataDir, { skipBackup = false } = {}) {
  if (!fs.existsSync(dataDir)) {
    throw new Error(`Data directory not found: ${dataDir}`);
  }
  const backup = skipBackup ? { backupRoot: null, copied: [] } : createColdBackup(dataDir);
  const crmDbPath = path.join(dataDir, 'crm.db');
  const crmDb = openCrmDb(crmDbPath);

  const summary = {
    backupRoot: backup.backupRoot,
    backedUpFiles: backup.copied.length,
    sitesScanned: [],
    customersMigrated: 0,
    customersMerged: 0,
    groupsSkipped: 0,
    legacyOrdersArchived: 0,
  };

  try {
    const siteFiles = fs
      .readdirSync(dataDir)
      .filter((f) => /^site-([a-z0-9][a-z0-9-]{0,39})\.db$/.test(f) && f !== 'site-master.db')
      .sort();

    const nowIso = new Date().toISOString();

    const sharedTagMap = new Map();
    const masterDbPath = path.join(dataDir, 'site-master.db');
    if (fs.existsSync(masterDbPath)) {
      try {
        for (const [k, v] of readLegacySiteDoc(masterDbPath).tagMap.entries()) sharedTagMap.set(k, v);
      } catch {}
    }

    for (const file of siteFiles) {
      const siteId = file.replace(/^site-/, '').replace(/\.db$/, '');
      summary.sitesScanned.push(siteId);
      const { customers, messages, tagMap } = readLegacySiteDoc(path.join(dataDir, file));
      const resolveTagName = (raw) => {
        const s = String(raw || '').trim();
        if (!s) return '';
        return tagMap.get(s) || sharedTagMap.get(s) || s;
      };

      withTransaction(crmDb, () => {
        for (const c of customers) {
          if (isGroupCustomer(c)) {
            summary.groupsSkipped += 1;
            continue;
          }
          const legacyId = String(c.id || '').trim();
          if (!legacyId) continue;

          const waJid = String(c.waChat || c.waChatId || '').trim();
          const waPhoneFallback = waJid && !waJid.endsWith('@lid') ? waJid : '';
          const phone = normalizePhone(c.phone || c.waPhone || waPhoneFallback);
          const email = normalizeEmail(c.email);
          const legacyKey = `${siteId}:${legacyId}`;
          const waLid = waJid.endsWith('@lid') ? waJid : '';

          let existingRow = null;
          if (phone) {
            const idRow = crmDb.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'phone' AND normalized_value = ?`).get(phone);
            if (idRow) existingRow = crmDb.prepare(`SELECT * FROM crm_customers WHERE id = ?`).get(idRow.customer_id);
          }
          if (!existingRow && email) {
            const idRow = crmDb.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'email' AND normalized_value = ?`).get(email);
            if (idRow) existingRow = crmDb.prepare(`SELECT * FROM crm_customers WHERE id = ?`).get(idRow.customer_id);
          }
          if (!existingRow && waLid) {
            const idRow = crmDb.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'wa_lid' AND normalized_value = ?`).get(waLid);
            if (idRow) existingRow = crmDb.prepare(`SELECT * FROM crm_customers WHERE id = ?`).get(idRow.customer_id);
          }
          if (!existingRow) {
            const idRow = crmDb.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'legacy_cid' AND normalized_value = ?`).get(legacyKey);
            if (idRow) existingRow = crmDb.prepare(`SELECT * FROM crm_customers WHERE id = ?`).get(idRow.customer_id);
          }

          const createdAt = toIsoUtc(c.createdAt, nowIso);
          const tags = Array.isArray(c.tags) ? c.tags.map(resolveTagName).filter(Boolean) : [];
          const notes = String(c.notes || c.note || '').trim();
          const name = String(c.name || c.pushName || phone || email || legacyId).trim();
          const waStatus = (phone || waJid) ? 'registered' : 'unknown';
          const v1Tier = ['S', 'A', 'B', 'C', 'D'].includes(String(c.tier || '').toUpperCase()) ? String(c.tier).toUpperCase() : '';
          const v1Status = ['converted', 'abandoned', 'organic'].includes(String(c.customerStatus || '').toLowerCase()) ? String(c.customerStatus).toLowerCase() : '';

          let customerId;
          if (!existingRow) {
            customerId = `cust_${crypto.randomUUID().replace(/-/g, '')}`;
            crmDb.prepare(`
              INSERT INTO crm_customers(
                id, name, primary_phone, primary_email, birthday, language,
                address_json, media_buyer, wa_status, tags_json, notes, tier, customer_status,
                legacy_site, legacy_customer_id, created_at, updated_at
              ) VALUES (?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              customerId,
              name,
              phone,
              email,
              c.language || null,
              siteId,
              waStatus,
              JSON.stringify(Array.from(new Set(tags))),
              notes,
              v1Tier,
              v1Status,
              siteId,
              legacyId,
              createdAt,
              nowIso
            );
            summary.customersMigrated += 1;
          } else {
            customerId = existingRow.id;
            const mergedTags = Array.from(new Set([...safeJsonParse(existingRow.tags_json, []), ...tags]));
            const mergedNotes = existingRow.notes && notes && !existingRow.notes.includes(notes)
              ? `${existingRow.notes}\n[${siteId}] ${notes}`
              : existingRow.notes || notes;
            crmDb.prepare(`
              UPDATE crm_customers
              SET name = CASE WHEN name = '' THEN ? ELSE name END,
                  primary_phone = COALESCE(primary_phone, ?),
                  primary_email = COALESCE(primary_email, ?),
                  wa_status = CASE WHEN ? = 'registered' THEN 'registered' ELSE wa_status END,
                  tags_json = ?,
                  notes = ?,
                  tier = CASE WHEN tier = '' THEN ? ELSE tier END,
                  customer_status = CASE WHEN customer_status = '' THEN ? ELSE customer_status END,
                  updated_at = ?
              WHERE id = ?
            `).run(name, phone, email, waStatus, JSON.stringify(mergedTags), mergedNotes, v1Tier, v1Status, nowIso, customerId);
            summary.customersMerged += 1;
          }

          // Register identity keys idempotently
          const addId = crmDb.prepare(`INSERT OR IGNORE INTO crm_customer_identities(kind, normalized_value, customer_id, created_at) VALUES (?, ?, ?, ?)`);
          if (phone) addId.run('phone', phone, customerId, nowIso);
          if (email) addId.run('email', email, customerId, nowIso);
          if (waLid) addId.run('wa_lid', waLid, customerId, nowIso);
          addId.run('legacy_cid', legacyKey, customerId, nowIso);

          // Record WA touchpoint for this site/OpenWA slot
          const msgList = Array.isArray(messages[legacyId]) ? messages[legacyId] : [];
          const lastMsg = msgList.length ? msgList[msgList.length - 1] : null;
          const lastPreview = String((lastMsg && lastMsg.text) || c.preview || '').slice(0, 240);
          const lastMsgAt = toIsoUtc((lastMsg && (lastMsg.createdAt || lastMsg.at)) || c.lastAt || c.updatedAt, createdAt);
          const lastSide = String((lastMsg && lastMsg.side) || '');

          crmDb.prepare(`
            INSERT INTO crm_wa_touchpoints(customer_id, site_id, wa_chat_id, legacy_customer_id, last_message_at, last_preview, last_side)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(customer_id, site_id) DO UPDATE SET
              wa_chat_id = COALESCE(excluded.wa_chat_id, crm_wa_touchpoints.wa_chat_id),
              legacy_customer_id = COALESCE(excluded.legacy_customer_id, crm_wa_touchpoints.legacy_customer_id),
              last_message_at = COALESCE(excluded.last_message_at, crm_wa_touchpoints.last_message_at),
              last_preview = CASE WHEN excluded.last_preview != '' THEN excluded.last_preview ELSE crm_wa_touchpoints.last_preview END,
              last_side = CASE WHEN excluded.last_side != '' THEN excluded.last_side ELSE crm_wa_touchpoints.last_side END
          `).run(customerId, siteId, waJid || null, legacyId, lastMsgAt, lastPreview, lastSide);

          // Archive V1 manual orders into read-only legacy_manual_orders (NEVER pushed to OMS, NEVER triggers todos)
          const manualOrders = Array.isArray(c.orders) ? c.orders : [];
          for (const ord of manualOrders) {
            if (!ord || typeof ord !== 'object') continue;
            const ordNum = String(ord.number || ord.id || '').trim();
            if (!ordNum) continue;
            const archiveId = `leg_${crypto.createHash('sha1').update(`${siteId}|${legacyId}|${ord.id || ordNum}`).digest('hex').slice(0, 20)}`;
            const info = crmDb.prepare(`
              INSERT OR IGNORE INTO legacy_manual_orders(
                id, customer_id, source_site, legacy_customer_id, order_number,
                placed_at, shipping_status, raw_json, migrated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              archiveId,
              customerId,
              siteId,
              legacyId,
              ordNum,
              toIsoUtc(ord.placedAt, null),
              String(ord.shipping || 'pending'),
              JSON.stringify(ord),
              nowIso
            );
            if (info.changes > 0) summary.legacyOrdersArchived += 1;
          }
        }
      });
    }
  } finally {
    crmDb.close();
  }

  return summary;
}

if (require.main === module) {
  const dir = process.argv[2] || process.env.WA_SCRM_DATA_DIR;
  if (!dir) {
    console.error('Usage: node work/wa-replica/crm-hub-migrate.cjs <dataDir>');
    process.exit(1);
  }
  const res = migrateV1ToCrmDb(path.resolve(dir));
  console.log(JSON.stringify(res, null, 2));
}

module.exports = {
  createColdBackup,
  migrateV1ToCrmDb,
};
