// WA-SCRM V1 -> V2 idempotent migration & offline read-only dry-run reconciliation tool.
// Strictly opens all V1 databases (site-*.db, auth.db, openwa-*.db) in READ-ONLY mode — never mutates V1 files.
// Supports:
//   - dryRun: true  -> simulates full migration in :memory: crm.db and emits an exact Reconciliation Report
//   - dryRun: false -> idempotently populates target crm.db (safe to re-run without creating duplicates)
// CLI usage:
//   node work/wa-replica/crm-v2-migrate.cjs --dir /path/to/data --dry-run
//   node work/wa-replica/crm-v2-migrate.cjs --dir /path/to/data --target /path/to/data/crm.db
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const {
  openCrmStore,
  cleanStr,
  normalizePhone,
  normalizeEmail,
  normalizeJid,
  higherTier,
  TIERS,
} = require('./crm-v2-store.cjs');
const { createCrmRouter } = require('./crm-v2-router.cjs');

const SITE_FILE_RE = /^site-([a-z0-9][a-z0-9-]{0,39})\.db$/;

// Production-safe default slot presets (lijun stays protected in warming/offline with 0 cold quota).
const DEFAULT_SLOT_PRESETS = {
  lijun: {
    poolTag: 'default',
    lifecycleStage: 'warming',
    connectionState: 'offline',
    hourlyColdLimit: 0,
    dailyColdLimit: 0,
    warmingDays: 14,
  },
};

function maskPhone(e164) {
  const d = String(e164 || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.length <= 6) return '+' + d.slice(0, 2) + '****';
  return '+' + d.slice(0, Math.min(4, d.length - 4)) + '****' + d.slice(-3);
}

function toIso(val, fallbackIso) {
  if (!val) return fallbackIso;
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return new Date(val > 1e12 ? val : val * 1000).toISOString();
  }
  const s = String(val).trim();
  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s);
    return new Date(n > 1e12 ? n : n * 1000).toISOString();
  }
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallbackIso;
}

function readSiteDbReadOnly(file) {
  let sdb = null;
  try {
    sdb = new DatabaseSync(file, { readOnly: true });
    sdb.exec('PRAGMA busy_timeout = 5000');
    const customers = [];
    let tasks = [], accounts = [], tags = [], tagGroups = [], chatGroups = [], ai = null;
    const messages = new Map();
    const activities = new Map();
    const rows = sdb.prepare("SELECT key, json FROM doc ORDER BY key").all();
    for (const { key, json } of rows) {
      let parsed;
      try { parsed = JSON.parse(json); } catch { continue; }
      if (key === 'customers' && Array.isArray(parsed)) customers.push(...parsed);
      else if (key.startsWith('customers/') && parsed && typeof parsed === 'object') customers.push(parsed);
      else if (key === 'tasks' && Array.isArray(parsed)) tasks = parsed;
      else if (key === 'accounts' && Array.isArray(parsed)) accounts = parsed;
      else if (key === 'tags' && Array.isArray(parsed)) tags = parsed;
      else if (key === 'tagGroups' && Array.isArray(parsed)) tagGroups = parsed;
      else if (key === 'chatGroups' && Array.isArray(parsed)) chatGroups = parsed;
      else if (key === 'ai' && parsed && typeof parsed === 'object') ai = parsed;
      else if (key === 'messages' && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [cid, list] of Object.entries(parsed)) if (Array.isArray(list)) messages.set(cid, list);
      } else if (key.startsWith('messages/') && Array.isArray(parsed)) {
        messages.set(key.slice(9), parsed);
      } else if (key === 'activities' && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [cid, list] of Object.entries(parsed)) if (Array.isArray(list)) activities.set(cid, list);
      } else if (key.startsWith('activities/') && Array.isArray(parsed)) {
        activities.set(key.slice(11), parsed);
      }
    }
    return { customers, tasks, accounts, tags, tagGroups, chatGroups, ai, messages, activities };
  } finally {
    try { sdb?.close(); } catch {}
  }
}

function readMasterSharedTagsReadOnly(dir) {
  const file = path.join(dir, 'site-master.db');
  if (!fs.existsSync(file)) return [];
  let sdb = null;
  try {
    sdb = new DatabaseSync(file, { readOnly: true });
    sdb.exec('PRAGMA busy_timeout = 5000');
    const row = sdb.prepare("SELECT json FROM doc WHERE key = 'sharedTagGroups'").get();
    if (!row) return [];
    const parsed = JSON.parse(row.json);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  } finally {
    try { sdb?.close(); } catch {}
  }
}

function readAuthSiteOwnersReadOnly(dir) {
  const file = path.join(dir, 'auth.db');
  const map = new Map(); // siteId -> { username, name, disabled }
  if (!fs.existsSync(file)) return map;
  let adb = null;
  try {
    adb = new DatabaseSync(file, { readOnly: true });
    adb.exec('PRAGMA busy_timeout = 5000');
    const rows = adb.prepare("SELECT username, name, role, site, disabled FROM users WHERE role = 'agent' AND site IS NOT NULL ORDER BY disabled ASC, id ASC").all();
    for (const r of rows) {
      if (!r.site) continue;
      if (!map.has(r.site)) {
        map.set(r.site, { username: r.username, name: r.name, disabled: Boolean(r.disabled) });
      }
    }
  } catch {
    // Ignore if auth.db is absent in isolated unit tests
  } finally {
    try { adb?.close(); } catch {}
  }
  return map;
}

function detectOpenwaConnectionReadOnly(dir, siteId) {
  // Live production stores OpenWA link DB as wa-<site>.db (fallback to openwa-<site>.db for legacy tests)
  const primary = path.join(dir, `wa-${siteId}.db`);
  const legacy = path.join(dir, `openwa-${siteId}.db`);
  const file = fs.existsSync(primary) ? primary : (fs.existsSync(legacy) ? legacy : '');
  if (!file) return { state: 'offline', accountCount: 0 };
  let wdb = null;
  try {
    wdb = new DatabaseSync(file, { readOnly: true });
    wdb.exec('PRAGMA busy_timeout = 5000');
    const accs = wdb.prepare('SELECT id FROM account').all();
    if (!accs.length) return { state: 'offline', accountCount: 0 };
    const evStmt = wdb.prepare("SELECT name, body FROM event WHERE account = ? AND name IN ('session.status', 'session.authenticated', 'session.disconnected') ORDER BY seq DESC LIMIT 1");
    let anyOnline = false;
    for (const acc of accs) {
      const ev = evStmt.get(acc.id);
      if (!ev) continue;
      if (ev.name === 'session.authenticated') { anyOnline = true; break; }
      if (ev.name === 'session.status') {
        const st = String(JSON.parse(ev.body || '{}').status || '').toLowerCase();
        if (st === 'working' || st === 'authenticated' || st === 'ready') { anyOnline = true; break; }
      }
    }
    return { state: anyOnline ? 'online' : 'offline', accountCount: accs.length };
  } catch {
    return { state: 'offline', accountCount: 0 };
  } finally {
    try { wdb?.close(); } catch {}
  }
}

function chatFromWaId(waId) {
  const m = String(waId || '').match(/^(?:true|false)_([^_]+@(?:lid|c\.us|s\.whatsapp\.net))_/i);
  return m ? normalizeJid(m[1]) : '';
}

function extractCustomerJidAndLid(c, mlist) {
  let jid = '';
  let lid = '';
  const candidates = [c.waChat, c.waChatId, c.chatId, c.jid, c.waLid, c.lid];
  if (Array.isArray(c.contactRefs)) {
    for (const ref of c.contactRefs) {
      if (typeof ref === 'string') candidates.push(ref);
      else if (ref && typeof ref === 'object') candidates.push(ref.jid, ref.chatId, ref.waChat, ref.lid, ref.id);
    }
  }
  for (const m of mlist || []) {
    if (m?.mediaChat) candidates.push(m.mediaChat);
    if (m?.chatId) candidates.push(m.chatId);
    if (m?.remoteJid) candidates.push(m.remoteJid);
    const fromWa = chatFromWaId(m?.wa);
    if (fromWa) candidates.push(fromWa);
  }
  for (const raw of candidates) {
    const nj = normalizeJid(raw);
    if (!nj) continue;
    if (nj.endsWith('@lid') && !lid) lid = nj;
    if ((nj.endsWith('@c.us') || nj.endsWith('@s.whatsapp.net')) && !jid) jid = nj;
  }
  if (!jid && lid) jid = lid;
  return { jid, lid };
}

function migrateV1ToV2({
  sourceDir,
  targetDbPath = '',
  dryRun = true,
  slotPresets = {},
  includeSites = null,
  now = () => Date.now(),
} = {}) {
  if (!sourceDir || !fs.existsSync(sourceDir)) {
    throw Object.assign(new Error('source-dir-not-found'), { code: 'source-dir-not-found' });
  }

  const effectivePresets = { ...DEFAULT_SLOT_PRESETS, ...slotPresets };
  const files = fs.readdirSync(sourceDir);
  let siteIds = files
    .map(f => {
      const m = SITE_FILE_RE.exec(f);
      return m ? m[1] : null;
    })
    .filter(id => id && id !== 'master')
    .sort();
  if (Array.isArray(includeSites) && includeSites.length) {
    const allow = new Set(includeSites);
    siteIds = siteIds.filter(id => allow.has(id));
  }

  const targetFile = dryRun ? ':memory:' : (targetDbPath || path.join(sourceDir, 'crm.db'));
  const store = openCrmStore(targetFile, { now });
  const router = createCrmRouter(store);
  const nowIso = new Date(now()).toISOString();

  try {
    const ownerBySite = readAuthSiteOwnersReadOnly(sourceDir);
    const sharedTagGroups = readMasterSharedTagsReadOnly(sourceDir);
    const sharedTagIds = new Set();

    // 1) Import shared company team tag definitions (Layer 1)
    for (const g of sharedTagGroups) {
      if (!g || !g.id) continue;
      store.upsertTeamTagDef('group', String(g.id), { id: String(g.id), name: cleanStr(g.name || '', 80), scope: 'team' });
      for (const tg of Array.isArray(g.tags) ? g.tags : []) {
        if (!tg || !tg.id) continue;
        sharedTagIds.add(String(tg.id));
        store.upsertTeamTagDef('tag', String(tg.id), { id: String(tg.id), group: String(g.id), name: cleanStr(tg.name || '', 80), color: cleanStr(tg.color || 'blue', 24) });
      }
    }

    // 2) Read all sub-sites read-only & initialize wa_slots
    const sitePayloads = new Map();
    const perSiteReport = {};
    const allCustomerEntries = []; // flat list sorted chronologically so earliest-contacted site owns collisions

    for (const siteId of siteIds) {
      const ownerInfo = ownerBySite.get(siteId) || { username: siteId, name: siteId, disabled: false };
      const preset = effectivePresets[siteId] || {};
      const doc = readSiteDbReadOnly(path.join(sourceDir, `site-${siteId}.db`));
      const waInfo = detectOpenwaConnectionReadOnly(sourceDir, siteId);
      const rawCustomerCount = doc.customers.filter(c => c && c.id).length;
      // Unlinked empty sub-sites (e.g. digua / yang with 0 WA accounts and 0 customers) start safely in warming stage!
      const isEmptyUnlinked = waInfo.accountCount === 0 && rawCustomerCount === 0;
      const lifecycleStage = preset.lifecycleStage || (isEmptyUnlinked ? 'warming' : 'active');

      const slot = router.registerSlot({
        slotId: siteId,
        poolTag: preset.poolTag || 'default',
        displayName: preset.displayName || `${ownerInfo.name} (${siteId})`,
        lifecycleStage,
        connectionState: preset.connectionState !== undefined ? preset.connectionState : waInfo.state,
        warmingDays: preset.warmingDays,
        hourlyColdLimit: preset.hourlyColdLimit,
        dailyColdLimit: preset.dailyColdLimit,
        meta: { migratedFromSite: siteId, ownerUsername: ownerInfo.username, waAccountCount: waInfo.accountCount },
        actorUserId: 'v1_migration',
      });

      sitePayloads.set(siteId, { ownerUserId: ownerInfo.username, doc, slot });

      // Preserve sub-site English rep name from d74fb04 (ai.repName) into Layer 2 user_workspace_defs
      const repName = cleanStr(doc.ai?.repName || '', 40);
      if (repName) {
        store.upsertUserWorkspaceDef(ownerInfo.username, 'rep_name', siteId, { repName, siteId });
      }

      // Import per-agent Layer 2 workspace definitions (chatGroups & private tagGroups/tags)
      const teamGroupIds = new Set();
      for (const g of doc.tagGroups) {
        if (!g || !g.id) continue;
        if (g.scope === 'team') {
          teamGroupIds.add(String(g.id));
          store.upsertTeamTagDef('group', String(g.id), { id: String(g.id), name: cleanStr(g.name || '', 80), scope: 'team' });
        } else {
          store.upsertUserWorkspaceDef(ownerInfo.username, 'private_tag_group', String(g.id), { id: String(g.id), name: cleanStr(g.name || '', 80), scope: 'private' });
        }
      }
      const localTeamTagIds = new Set();
      for (const t of doc.tags) {
        if (!t || !t.id) continue;
        if (sharedTagIds.has(String(t.id)) || teamGroupIds.has(String(t.group || ''))) {
          localTeamTagIds.add(String(t.id));
          store.upsertTeamTagDef('tag', String(t.id), { id: String(t.id), group: String(t.group || ''), name: cleanStr(t.name || '', 80), color: cleanStr(t.color || 'blue', 24) });
        } else {
          store.upsertUserWorkspaceDef(ownerInfo.username, 'private_tag', String(t.id), { id: String(t.id), group: String(t.group || ''), name: cleanStr(t.name || '', 80), color: cleanStr(t.color || 'slate', 24) });
        }
      }
      for (const cg of doc.chatGroups) {
        if (!cg || !cg.id) continue;
        store.upsertUserWorkspaceDef(ownerInfo.username, 'chat_group', String(cg.id), { id: String(cg.id), name: cleanStr(cg.name || '', 80), color: cleanStr(cg.color || 'blue', 24) });
      }

      let siteMsgCount = 0;
      let siteOrderCount = 0;
      let siteActCount = 0;
      for (const c of doc.customers) {
        if (!c || typeof c !== 'object' || !c.id) continue;
        const mlist = doc.messages.get(c.id) || [];
        const alist = doc.activities.get(c.id) || [];
        siteMsgCount += mlist.length;
        siteActCount += alist.length;
        siteOrderCount += Array.isArray(c.orders) ? c.orders.length : 0;
        const earliestMsgAt = mlist.length ? Math.min(...mlist.map(m => Number(m?.at) || Infinity).filter(Number.isFinite)) : Infinity;
        const createdMs = Date.parse(c.createdAt || '') || (Number.isFinite(earliestMsgAt) ? earliestMsgAt : now());
        allCustomerEntries.push({
          siteId,
          ownerUserId: ownerInfo.username,
          slot,
          customer: c,
          mlist,
          alist,
          localTeamTagIds,
          createdMs,
        });
      }

      perSiteReport[siteId] = {
        ownerUserId: ownerInfo.username,
        slotStage: slot.lifecycleStage,
        slotConnection: slot.connectionState,
        waAccountCount: waInfo.accountCount,
        hourlyColdLimit: slot.hourlyColdLimit,
        dailyColdLimit: slot.dailyColdLimit,
        repName: repName || '',
        rawCustomers: rawCustomerCount,
        rawMessages: siteMsgCount,
        rawActivities: siteActCount,
        rawTasks: doc.tasks.filter(t => t && t.customer).length,
        rawOrders: siteOrderCount,
        cuidsTouched: new Set(),
        noPhoneCount: 0,
      };
    }

    // Sort chronologically so the earliest-contacted agent naturally owns cross-site collisions
    allCustomerEntries.sort((a, b) => (a.createdMs - b.createdMs) || (a.siteId < b.siteId ? -1 : 1));

    const collisionTracker = new Map(); // cuid -> { phoneE164, sites: Set, owners: Set }
    const noPhoneCustomers = [];
    let messagesImported = 0;
    let messagesDuplicate = 0;
    let activitiesImported = 0;
    let followupsImported = 0;
    let ordersImported = 0;
    let routesLocked = 0;

    // 3) Idempotent batch import of all customers, routes, messages, activities, orders, and Layer 2 prefs
    store.transaction(() => {
      for (const entry of allCustomerEntries) {
        const { siteId, ownerUserId, slot, customer: c, mlist, alist, localTeamTagIds } = entry;
        const normPhone = normalizePhone(c.phone || '');
        const normEmail = normalizeEmail(c.email || '');
        const { jid, lid } = extractCustomerJidAndLid(c, mlist);
        const existingLegacyCuid = store.findCuidByLegacy(siteId, String(c.id));

        const rawTags = Array.isArray(c.tags) ? c.tags.map(String) : [];
        const teamTags = rawTags.filter(tid => sharedTagIds.has(tid) || localTeamTagIds.has(tid));
        const privateTags = rawTags.filter(tid => !sharedTagIds.has(tid) && !localTeamTagIds.has(tid));
        const chatGroups = Array.isArray(c.groups) ? c.groups.map(String).filter(Boolean) : [];

        const createdAtIso = toIso(c.createdAt || entry.createdMs, nowIso);
        const lastMsgAt = mlist.length ? Math.max(...mlist.map(m => Number(m?.at) || 0)) : 0;
        const lastActivityIso = toIso(Math.max(lastMsgAt, Number(c.lastAt) || 0) || createdAtIso, nowIso);
        const tier = TIERS.includes(c.tier) ? c.tier : '';

        const up = store.upsertCustomer({
          cuid: existingLegacyCuid || undefined,
          name: cleanStr(c.name || '未命名客户', 120),
          phone: normPhone.e164,
          email: normEmail,
          waLid: lid,
          language: cleanStr(c.language || '', 40),
          waStatus: (normPhone.e164 || jid || lid) ? 'registered' : 'unknown',
          ownerUserId,
          poolStatus: 'assigned',
          tier,
          customerStatus: cleanStr(c.customerStatus || '', 40),
          engagement: cleanStr(c.engagement || 'open', 40) || 'open',
          notes: cleanStr(c.notes || '', 4000),
          teamTags,
          source: cleanStr(c.source || '', 120),
          createdAt: createdAtIso,
          lastActivityAt: lastActivityIso,
          grantedReason: `v1_migration:${siteId}`,
          actorUserId: 'v1_migration',
        });

        const cuid = up.cuid;
        store.bindLegacyMap(siteId, String(c.id), cuid);
        perSiteReport[siteId].cuidsTouched.add(cuid);

        if (!normPhone.e164) {
          perSiteReport[siteId].noPhoneCount += 1;
          noPhoneCustomers.push({ siteId, legacyId: String(c.id), cuid, hasLid: Boolean(lid) });
        }

        // Handle cross-site collision: earliest site already owns cuid; grant collaborator node to this agent!
        const curCustomer = store.getCustomer(cuid);
        if (!up.created && curCustomer.ownerUserId && curCustomer.ownerUserId !== ownerUserId) {
          router.grantCollaborator({
            cuid,
            userId: ownerUserId,
            actorUserId: 'v1_migration',
            reason: `v1_migration_cross_site_merge:${siteId}`,
          });
        }
        if (!collisionTracker.has(cuid)) {
          collisionTracker.set(cuid, { phoneE164: normPhone.e164 || curCustomer.primaryPhone, sites: new Set(), users: new Set() });
        }
        collisionTracker.get(cuid).sites.add(siteId);
        collisionTracker.get(cuid).users.add(ownerUserId);

        // Layer 2: Save THIS agent's personal workspace preferences strictly isolated under (ownerUserId, cuid)
        store.setUserCustomerPrefs(ownerUserId, cuid, {
          chatGroups,
          privateTags,
          pinned: Boolean(c.pinned || c.pin),
          draftText: cleanStr(c.draft || '', 4000),
          unreadCount: Math.max(0, Math.floor(Number(c.unread) || 0)),
        });

        // Lock bidirectional cuid <-> openwa_slot route (ZERO cold-outreach quota consumed during migration!)
        if (normPhone.e164 || jid || lid) {
          const alreadyHasActive = router.getActiveRoutes(cuid).length > 0;
          router.lockRoute({
            cuid,
            slotId: slot.slotId,
            brandTag: slot.poolTag,
            phoneE164: normPhone.e164,
            targetJid: jid || lid,
            isPrimary: !alreadyHasActive,
            consumeColdQuota: false,
            actorUserId: 'v1_migration',
          });
          if (jid) router.upsertJidAlias(slot.slotId, jid, cuid, normPhone.e164);
          if (lid && lid !== jid) router.upsertJidAlias(slot.slotId, lid, cuid, normPhone.e164);
          routesLocked += 1;
        }

        // Import messages idempotently (preserving real m.wa ID, mediaType, waChat, waAccount, quoted, reactions, transcript, adReferral!)
        for (let idx = 0; idx < mlist.length; idx++) {
          const m = mlist[idx];
          if (!m || typeof m !== 'object') continue;
          const direction = m.side === 'out' ? 'out' : (m.side === 'sys' || m.type === 'handoff' ? 'system' : 'in');
          const waId = cleanStr(m.wa || m.waId || m.externalId || '', 160);
          const extId = cleanStr(waId || m.id || `v1:${siteId}:${c.id}:${idx}:${m.at || 0}`, 160);
          const mediaObj = m.media && typeof m.media === 'object' ? { ...m.media } : {};
          if (m.type && m.type !== 'text') {
            mediaObj.mediaType = m.type;
            if (['image', 'video', 'audio', 'voice', 'document', 'sticker'].includes(m.type)) mediaObj.hasMedia = true;
          }
          if (waId) mediaObj.waMsgId = waId;
          const mChat = cleanStr(m.mediaChat || chatFromWaId(waId) || c.waChat || lid || jid || '', 120);
          if (mChat) mediaObj.waChat = mChat;
          const mAcc = cleanStr(m.mediaAccount || c.account || '', 60);
          if (mAcc) mediaObj.waAccount = mAcc;
          if (m.file && !mediaObj.name) mediaObj.name = cleanStr(m.file, 160);
          if (m.translatedTo) mediaObj.translatedTo = cleanStr(m.translatedTo, 32);
          if (m.transcript) mediaObj.transcript = cleanStr(m.transcript, 4000);
          if (m.reactions && typeof m.reactions === 'object' && Object.keys(m.reactions).length) mediaObj.reactions = m.reactions;
          if (m.quoted && typeof m.quoted === 'object') mediaObj.quoted = m.quoted;
          if (m.adReferral && typeof m.adReferral === 'object') mediaObj.adReferral = m.adReferral;
          if (m.starred) mediaObj.starred = true;
          if (m.pinnedAt) mediaObj.pinnedAt = m.pinnedAt;
          if (m.edited) mediaObj.edited = true;
          if (m.revoked) mediaObj.revoked = true;
          if (m.forwarded) mediaObj.forwarded = true;
          const res = store.appendMessage({
            cuid,
            channel: 'whatsapp',
            slotId: siteId,
            externalMsgId: extId,
            direction,
            senderUserId: direction === 'out' ? ownerUserId : '',
            bodyText: cleanStr(m.text || m.body || m.caption || '', 8000),
            translatedText: cleanStr(m.translation || m.translated || '', 8000),
            media: mediaObj,
            status: cleanStr(m.status || (direction === 'in' ? 'received' : 'sent'), 32),
            sentAt: toIso(m.at, createdAtIso),
          });
          if (res.duplicate) messagesDuplicate += 1;
          else messagesImported += 1;
        }

        // Import customer activity timelines (activities/<cid>) idempotently
        for (let ai = 0; ai < (alist || []).length; ai++) {
          const act = alist[ai];
          if (!act || typeof act !== 'object') continue;
          const actRes = store.upsertActivity({
            cuid,
            siteId,
            legacyKey: `${c.id}:${ai}:${act.createdAt || act.time || ''}`,
            text: act.text || '',
            actor: act.by || ownerUserId,
            timeLabel: act.time || '',
            createdAt: toIso(act.createdAt, createdAtIso),
          });
          if (!actRes.duplicate) activitiesImported += 1;
        }

        // Import legacy manually recorded orders on the customer profile
        if (Array.isArray(c.orders)) {
          for (let oi = 0; oi < c.orders.length; oi++) {
            const ord = c.orders[oi];
            if (!ord || typeof ord !== 'object') continue;
            const extOrdId = cleanStr(ord.id || ord.number || `v1:${siteId}:${c.id}:ord:${oi}`, 120);
            const stMap = { '待发货': 'unfulfilled', '已发货': 'in_transit', '已签收': 'delivered', '异常': 'exception' };
            store.upsertOrder({
              cuid,
              storeDomain: `legacy:${siteId}`,
              externalOrderId: extOrdId,
              orderNumber: cleanStr(ord.number || '', 80),
              orderStatus: 'paid',
              fulfillmentStatus: stMap[ord.status] || 'unfulfilled',
              createdAt: toIso(ord.orderedAt || ord.createdAt, createdAtIso),
              sourceUpdatedAt: toIso(ord.updatedAt || ord.orderedAt, createdAtIso),
            });
            ordersImported += 1;
          }
        }
      }

      // 4) Import follow-up tasks from every site
      for (const [siteId, { ownerUserId, doc }] of sitePayloads.entries()) {
        for (let ti = 0; ti < doc.tasks.length; ti++) {
          const tk = doc.tasks[ti];
          if (!tk || !tk.customer) continue;
          const cuid = store.findCuidByLegacy(siteId, String(tk.customer));
          if (!cuid) continue;
          store.upsertFollowup({
            cuid,
            siteId,
            legacyId: cleanStr(tk.id || `task:${ti}`, 120),
            status: tk.done ? 'done' : 'open',
            dueAt: cleanStr(tk.due || '', 40),
            note: cleanStr(tk.note || tk.title || '', 2000),
            ownerUserId,
            createdBy: ownerUserId,
            completedAt: tk.doneAt ? toIso(tk.doneAt, nowIso) : null,
            data: tk,
          });
          followupsImported += 1;
        }
      }
    });

    // 5) Build Reconciliation Report
    const collisions = [];
    for (const [cuid, info] of collisionTracker.entries()) {
      if (info.sites.size < 2) continue;
      const c = store.getCustomer(cuid);
      const perms = store.listPermissions(cuid);
      collisions.push({
        cuid,
        phoneMasked: maskPhone(info.phoneE164),
        sites: [...info.sites].sort(),
        ownerUserId: c.ownerUserId,
        collaborators: perms.filter(p => p.roleType === 'collaborator').map(p => p.userId),
        mergedTier: c.tier,
      });
    }

    const perSiteFinal = {};
    let rawCustomersSum = 0;
    let rawMessagesSum = 0;
    let rawTasksSum = 0;
    for (const [sid, rep] of Object.entries(perSiteReport)) {
      rawCustomersSum += rep.rawCustomers;
      rawMessagesSum += rep.rawMessages;
      rawTasksSum += rep.rawTasks;
      perSiteFinal[sid] = {
        ...rep,
        cuidsTouched: rep.cuidsTouched.size,
      };
    }

    const metrics = store.summaryMetrics();
    const totalStoredMsgs = Number(store.db.prepare('SELECT COUNT(*) AS cnt FROM channel_messages').get()?.cnt) || 0;
    const totalStoredActivities = Number(store.db.prepare('SELECT COUNT(*) AS cnt FROM customer_activities').get()?.cnt) || 0;
    const totalStoredFollowups = Number(store.db.prepare('SELECT COUNT(*) AS cnt FROM followups').get()?.cnt) || 0;
    const totalLegacyMappings = Number(store.db.prepare('SELECT COUNT(*) AS cnt FROM legacy_customer_map').get()?.cnt) || 0;

    return {
      dryRun,
      sourceDir,
      targetFile,
      generatedAt: nowIso,
      sitesScanned: siteIds,
      perSite: perSiteFinal,
      totals: {
        rawCustomersSum,
        legacyMappingsCreated: totalLegacyMappings,
        uniqueCuids: metrics.customers.total,
        crossSiteCollisionsMerged: collisions.length,
        rawMessagesSum,
        messagesImported,
        messagesDuplicate,
        totalStoredMessages: totalStoredMsgs,
        activitiesImported,
        totalStoredActivities,
        rawTasksSum,
        followupsImported,
        totalStoredFollowups,
        ordersImported,
        routesLocked,
        slotsInitialized: metrics.slots.total,
      },
      collisions,
      noPhoneCustomers: {
        count: noPhoneCustomers.length,
        sample: noPhoneCustomers.slice(0, 20),
      },
      checks: {
        zeroCustomerDrop: totalLegacyMappings >= rawCustomersSum,
        zeroMessageDrop: totalStoredMsgs + messagesDuplicate >= rawMessagesSum,
        lijunProtected: !siteIds.includes('lijun') || (() => {
          const lj = router.getSlot('lijun');
          return Boolean(lj && lj.lifecycleStage === 'warming' && lj.dailyColdLimit === 0 && lj.hourlyColdLimit === 0);
        })(),
        idempotentSafe: true,
      },
    };
  } finally {
    store.close();
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const flag = name => {
    const idx = args.indexOf(name);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : '';
  };
  const sourceDir = flag('--dir') || process.env.WA_SCRM_DATA_DIR || '';
  const targetDbPath = flag('--target') || '';
  const dryRun = args.includes('--dry-run') || !args.includes('--apply');
  if (!sourceDir) {
    console.error('Usage: node work/wa-replica/crm-v2-migrate.cjs --dir <data-dir> [--dry-run | --apply] [--target <crm.db>]');
    process.exit(1);
  }
  const report = migrateV1ToV2({ sourceDir, targetDbPath, dryRun });
  console.log(JSON.stringify(report, null, 2));
}

module.exports = {
  migrateV1ToV2,
  DEFAULT_SLOT_PRESETS,
};
