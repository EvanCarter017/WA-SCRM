'use strict';

/**
 * Idempotent backfill of first-contact initiation (`initiated_by`, `initiation_channel`,
 * `first_side`, `first_message_at`, `initiation_locked`) for existing 1-on-1 WhatsApp chats.
 *
 * Reads per-workspace `customers/*` + `messages/*` from PG16 (or SQLite `site-*.db` fallback)
 * and populates `crm_wa_touchpoints` and canonical `crm_customers` cluster roots in `<dir>/crm.db`.
 *
 * Safety invariant: every backfilled record sets `isLive = false` and `greeting_eligible = 0`
 * so historical chats NEVER falsely trigger future Phase 2 auto-greetings.
 *
 * Usage:
 *   node work/wa-replica/backfill-initiation.cjs /data --dry-run
 *   node work/wa-replica/backfill-initiation.cjs /data --apply
 */

const fs = require('node:fs');
const path = require('node:path');
const { openCrmDb, withTransaction } = require('./crm-hub-db.cjs');
const { createCrmHubService } = require('./crm-hub-service.cjs');
const {
  normalizePhone,
  normalizeEmail,
  loadExcludedPhoneSet,
  isExcludedPhone,
} = require('./crm-hub-shared.cjs');
const {
  HISTORY_TRUNCATION_THRESHOLD,
  classifyFirstContact,
  normalizeAdReferralSignal,
} = require('./crm-initiation.cjs');

function isGroupChat(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return s.endsWith('@g.us') || s.endsWith('@broadcast') || s === 'status@broadcast';
}

function extractPhoneFromChatId(chatId) {
  const s = String(chatId || '').trim();
  if (!s || isGroupChat(s) || s.endsWith('@lid')) return null;
  const base = s.split('@')[0];
  return normalizePhone(base);
}

async function loadWorkspaceChatRecords(dir) {
  const pgUrl = process.env.WA_SCRM_PG_ADMIN_URL || process.env.WA_SCRM_PG_URL || '';
  const records = [];
  if (pgUrl) {
    const { Client } = require('./v3-pg/node_modules/pg');
    const c = new Client({ connectionString: pgUrl });
    await c.connect();
    try {
      await c.query("SELECT set_config('app.role', 'admin', false)");
      const docs = await c.query(`
        SELECT w.slug, d.key AS k, d.value_json AS v
        FROM v3_workspace_docs d
        JOIN v3_workspaces w ON w.workspace_uid = d.workspace_uid
        WHERE d.key LIKE 'customers/%' OR d.key LIKE 'messages/%'
      `);
      const custs = [];
      const msgsBySiteCid = new Map();
      for (const r of docs.rows) {
        const val = typeof r.v === 'string' ? JSON.parse(r.v) : r.v;
        if (r.k.startsWith('customers/')) custs.push({ siteId: r.slug, localId: r.k.slice(10), cu: val });
        else if (r.k.startsWith('messages/')) msgsBySiteCid.set(`${r.slug}:${r.k.slice(9)}`, Array.isArray(val) ? val : []);
      }
      for (const item of custs) {
        records.push({
          siteId: item.siteId,
          localId: item.localId,
          customer: item.cu,
          messages: msgsBySiteCid.get(`${item.siteId}:${item.localId}`) || [],
        });
      }
      return { source: 'pg16', records };
    } finally {
      await c.end();
    }
  }

  // SQLite fallback for local/dev runs without PG16
  const { DatabaseSync } = require('node:sqlite');
  const files = fs.readdirSync(dir).filter((f) => /^site-[a-z0-9_-]+\.db$/i.test(f));
  for (const f of files) {
    const siteId = f.slice(5, -3);
    const sdb = new DatabaseSync(path.join(dir, f), { readOnly: true });
    try {
      const rows = sdb.prepare(`SELECT key, value FROM doc WHERE key LIKE 'customers/%' OR key LIKE 'messages/%' OR key = 'customers'`).all();
      const custs = [];
      const msgs = new Map();
      for (const r of rows) {
        let val;
        try { val = JSON.parse(r.value); } catch { continue; }
        if (r.key === 'customers' && Array.isArray(val)) {
          for (const cu of val) if (cu?.id) custs.push({ siteId, localId: String(cu.id), cu });
        } else if (r.key.startsWith('customers/') && val && typeof val === 'object') {
          custs.push({ siteId, localId: r.key.slice(10), cu: val });
        } else if (r.key.startsWith('messages/') && Array.isArray(val)) {
          msgs.set(r.key.slice(9), val);
        }
      }
      for (const item of custs) {
        records.push({
          siteId: item.siteId,
          localId: item.localId,
          customer: item.cu,
          messages: msgs.get(item.localId) || [],
        });
      }
    } catch {} finally {
      sdb.close();
    }
  }
  return { source: 'sqlite', records };
}

function runInitiationBackfill({ db, dir, records, apply = false, force = false }) {
  const service = createCrmHubService(db, { dataDir: dir });
  const excludedSet = loadExcludedPhoneSet(dir, { db });
  const customStoreDomains = db.prepare(`SELECT store_domain FROM crm_stores WHERE enabled = 1`).all().map((r) => r.store_domain).filter(Boolean);

  const stats = {
    totalWorkspaceChats: 0,
    skippedGroupOrExcluded: 0,
    skippedNoMessages: 0,
    skippedUnmapped: 0,
    skippedAlreadyLocked: 0,
    classified: 0,
    byChannel: {
      ctwa_ad: 0,
      storefront_wa: 0,
      direct_referral: 0,
      agent_outreach: 0,
      system_noise: 0,
      unknown_history: 0,
    },
    rootClustersUpdated: 0,
    touchpointsUpdated: 0,
    samples: {},
  };

  // Resolve leaf & cluster for each workspace chat and compute its first-contact classification
  const perTouchpointUpdates = [];
  const candidatesByRoot = new Map();

  for (const rec of records) {
    const cu = rec.customer;
    if (!cu || typeof cu !== 'object') continue;
    if (cu.isGroup || cu.chatType === 'group' || isGroupChat(cu.waChat) || isGroupChat(cu.phone)) {
      stats.skippedGroupOrExcluded += 1;
      continue;
    }
    stats.totalWorkspaceChats += 1;

    const normPhone = normalizePhone(cu.phone) || extractPhoneFromChatId(cu.waChat);
    const normEmail = normalizeEmail(cu.email);
    const waChat = String(cu.waChat || '').trim();
    if (normPhone && isExcludedPhone(normPhone, excludedSet)) {
      stats.skippedGroupOrExcluded += 1;
      continue;
    }

    const ms = (Array.isArray(rec.messages) ? rec.messages : [])
      .filter((m) => m && m.type !== 'handoff' && m.side !== 'sys' && (m.side === 'in' || m.side === 'out'))
      .sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
    if (!ms.length) {
      stats.skippedNoMessages += 1;
      continue;
    }

    // Lookup existing crm.db customer leaf (never create ghost rows during backfill)
    let leafId = null;
    if (normPhone) {
      leafId = db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'phone' AND normalized_value = ?`).get(normPhone)?.customer_id
        || db.prepare(`SELECT id FROM crm_customers WHERE primary_phone = ?`).get(normPhone)?.id
        || null;
    }
    if (!leafId && waChat && waChat.endsWith('@lid')) {
      leafId = db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'wa_lid' AND normalized_value = ?`).get(waChat)?.customer_id
        || db.prepare(`SELECT customer_id FROM crm_wa_touchpoints WHERE wa_chat_id = ? LIMIT 1`).get(waChat)?.customer_id
        || null;
    }
    if (!leafId && rec.siteId && rec.localId) {
      leafId = db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'legacy_cid' AND normalized_value = ?`).get(`${rec.siteId}:${rec.localId}`)?.customer_id
        || db.prepare(`SELECT customer_id FROM crm_wa_touchpoints WHERE site_id = ? AND legacy_customer_id = ? LIMIT 1`).get(rec.siteId, rec.localId)?.customer_id
        || null;
    }
    if (!leafId && normEmail) {
      leafId = db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'email' AND normalized_value = ?`).get(normEmail)?.customer_id
        || db.prepare(`SELECT id FROM crm_customers WHERE lower(primary_email) = ?`).get(normEmail)?.id
        || null;
    }
    if (!leafId) {
      stats.skippedUnmapped += 1;
      continue;
    }

    const { rootId, memberIds } = service.resolveCluster(leafId);
    const targetRoot = rootId || leafId;
    const clusterIds = memberIds && memberIds.length ? memberIds : [targetRoot];
    const ph = clusterIds.map(() => '?').join(', ');

    const firstMsg = ms[0];
    const firstAtMs = Number(firstMsg.at) || Date.parse(firstMsg.at || '') || 0;
    const firstIso = firstAtMs > 0 ? new Date(firstAtMs).toISOString() : new Date().toISOString();
    const firstText = String(firstMsg.text || firstMsg.caption || '').replace(/\s+/g, ' ').trim();
    const firstPreview = firstText.slice(0, 200);
    const adSignal = normalizeAdReferralSignal(firstMsg.adReferral || cu.adReferral);
    const isHistoryTruncated = ms.length >= HISTORY_TRUNCATION_THRESHOLD && !adSignal;

    let hasPriorStoreRecord = false;
    let priorStoreDomain = '';
    let hasPriorPaidOrder = false;
    if (firstMsg.side === 'in') {
      const cutoffIso = new Date((firstAtMs || Date.now()) + 10 * 60 * 1000).toISOString();
      const stHit = db.prepare(`
        SELECT store_domain, first_seen_at FROM crm_store_touchpoints
        WHERE customer_id IN (${ph}) AND first_seen_at <= ?
        ORDER BY first_seen_at ASC LIMIT 1
      `).get(...clusterIds, cutoffIso);
      const fpHit = !stHit
        ? db.prepare(`
            SELECT store_domain, COALESCE(first_visited_at, updated_at) AS seen_at
            FROM crm_customer_fingerprints
            WHERE customer_id IN (${ph}) AND COALESCE(first_visited_at, updated_at) <= ?
            ORDER BY seen_at ASC LIMIT 1
          `).get(...clusterIds, cutoffIso)
        : null;
      const ordHit = db.prepare(`
        SELECT store_domain, record_kind, order_status, order_relation_type, amount
        FROM scrm_orders_mirror
        WHERE customer_id IN (${ph}) AND COALESCE(placed_at, synced_at) <= ?
        ORDER BY COALESCE(placed_at, synced_at) ASC
      `).all(...clusterIds, cutoffIso);
      hasPriorPaidOrder = ordHit.some(
        (o) => o.record_kind === 'order' && ['paid', 'partially_refunded'].includes(String(o.order_status || '').toLowerCase()) && String(o.order_relation_type || 'normal') !== 'reship' && Number(o.amount || 0) > 0
      );
      if (stHit || fpHit || ordHit.length > 0) {
        hasPriorStoreRecord = true;
        priorStoreDomain = stHit?.store_domain || fpHit?.store_domain || ordHit[0]?.store_domain || '';
      }
    }

    const cls = classifyFirstContact({
      side: firstMsg.side,
      text: firstText,
      adReferral: adSignal,
      hasPriorStoreRecord,
      priorStoreDomain,
      hasPriorPaidOrder,
      customStoreDomains,
      isLive: false,
      isFirstTouchEver: false,
      isHistoryTruncated,
      isExcluded: false,
    });
    cls.detail.backfilled = true;
    cls.detail.messageCount = ms.length;

    stats.classified += 1;
    stats.byChannel[cls.channel] = (stats.byChannel[cls.channel] || 0) + 1;
    if (!stats.samples[cls.channel]) stats.samples[cls.channel] = [];
    if (stats.samples[cls.channel].length < 4) {
      stats.samples[cls.channel].push({
        site: rec.siteId,
        name: String(cu.name || '').slice(0, 40),
        side: firstMsg.side,
        firstAt: firstIso.slice(0, 16),
        preview: firstPreview.slice(0, 80),
        reason: cls.detail.reason,
      });
    }

    perTouchpointUpdates.push({
      leafId,
      rootId: targetRoot,
      siteId: rec.siteId,
      waChatId: waChat || null,
      localId: rec.localId || null,
      firstSide: firstMsg.side,
      firstIso,
      firstPreview,
      cls,
    });
    if (!candidatesByRoot.has(targetRoot)) candidatesByRoot.set(targetRoot, []);
    candidatesByRoot.get(targetRoot).push({
      siteId: rec.siteId,
      firstAtMs: firstAtMs || Number.MAX_SAFE_INTEGER,
      firstIso,
      cls,
    });
  }

  if (apply) {
    withTransaction(db, () => {
      for (const u of perTouchpointUpdates) {
        const curTp = db.prepare(`SELECT initiation_locked FROM crm_wa_touchpoints WHERE customer_id = ? AND site_id = ?`).get(u.leafId, u.siteId);
        if (curTp && curTp.initiation_locked && !force) {
          stats.skippedAlreadyLocked += 1;
          continue;
        }
        if (curTp) {
          db.prepare(`
            UPDATE crm_wa_touchpoints
            SET first_side = ?, first_message_at = ?, first_preview = ?,
                initiated_by = ?, initiation_channel = ?, initiation_detail_json = ?,
                initiation_locked = 1
            WHERE customer_id = ? AND site_id = ?
          `).run(
            u.firstSide,
            u.firstIso,
            u.firstPreview,
            u.cls.initiatedBy,
            u.cls.channel,
            JSON.stringify(u.cls.detail || {}),
            u.leafId,
            u.siteId
          );
        } else {
          db.prepare(`
            INSERT INTO crm_wa_touchpoints(
              customer_id, site_id, wa_chat_id, legacy_customer_id,
              last_message_at, last_preview, last_side,
              first_side, first_message_at, first_preview,
              initiated_by, initiation_channel, initiation_detail_json, initiation_locked
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
          `).run(
            u.leafId,
            u.siteId,
            u.waChatId,
            u.localId,
            u.firstIso,
            u.firstPreview,
            u.firstSide,
            u.firstSide,
            u.firstIso,
            u.firstPreview,
            u.cls.initiatedBy,
            u.cls.channel,
            JSON.stringify(u.cls.detail || {})
          );
        }
        stats.touchpointsUpdated += 1;
      }

      for (const [rId, list] of candidatesByRoot.entries()) {
        const curRoot = db.prepare(`SELECT initiation_locked FROM crm_customers WHERE id = ?`).get(rId);
        if (!curRoot) continue;
        if (curRoot.initiation_locked && !force) continue;
        // Prefer earliest known initiation (avoid picking unknown_history if another site has a clean record)
        list.sort((a, b) => {
          const aUnk = a.cls.channel === 'unknown_history' ? 1 : 0;
          const bUnk = b.cls.channel === 'unknown_history' ? 1 : 0;
          if (aUnk !== bUnk) return aUnk - bUnk;
          return a.firstAtMs - b.firstAtMs;
        });
        const best = list[0];
        db.prepare(`
          UPDATE crm_customers
          SET initiated_by = ?,
              initiation_channel = ?,
              initiated_at = ?,
              initiation_site = ?,
              initiation_detail_json = ?,
              initiation_locked = 1,
              greeting_eligible = 0
          WHERE id = ?
        `).run(
          best.cls.initiatedBy,
          best.cls.channel,
          best.firstIso,
          best.siteId,
          JSON.stringify(best.cls.detail || {}),
          rId
        );
        stats.rootClustersUpdated += 1;
      }
    });
  }

  return stats;
}

if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    const dir = args.find((a) => !a.startsWith('-')) || process.env.WA_SCRM_DATA_DIR || '/data';
    const apply = args.includes('--apply');
    const force = args.includes('--force');
    const crmPath = path.join(dir, 'crm.db');
    if (!fs.existsSync(crmPath)) {
      console.error('crm.db not found at', crmPath);
      process.exit(1);
    }
    const { source, records } = await loadWorkspaceChatRecords(dir);
    const db = openCrmDb(crmPath);
    try {
      const stats = runInitiationBackfill({ db, dir, records, apply, force });
      console.log(JSON.stringify({ mode: apply ? 'APPLY' : 'DRY_RUN', source, force, ...stats }, null, 2));
    } finally {
      db.close();
    }
  })().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  runInitiationBackfill,
};
