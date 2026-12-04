// WA-SCRM V2 Native-UI Compatibility Adapter (/api/v2/compat/data & /api/v2/compat/wa/*).
// Lets the exact original V1 WA Desk SCRM frontend (app.js + fidelity-openwa.js + fidelity-ai.js +
// fidelity-lifecycle.js + fidelity-dashboard.js) run 100% natively on top of the unified V2 crm.db
// and pooled WhatsApp middleware (sticky routing, anti-ban rate guard, direct webhooks, Layer 1/2 attributes),
// with ZERO visual changes and full V1/V2 parallel non-exclusivity.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { cleanStr, safeJsonParse, normalizePhone, normalizeEmail, normalizeJid, problem } = require('./crm-v2-store.cjs');
const { MEDIA_FILE } = require('./crm-v2-bridge.cjs');
const { lcTaskStartMs, lcTaskIsOverdue, lcTaskIsToday, lcLocalDateStr, lcAwaitingTaskSuppressed } = require('./task-dates.cjs');
const aiRelay = require('./ai-relay.cjs');

const V2_HOOK_EVENTS = [
  'message.received', 'message.sent', 'message.ack', 'message.revoked',
  'message.edited', 'message.reaction', 'session.status',
  'session.authenticated', 'session.disconnected', 'session.restriction',
];
const CUSTOMER_EXTRA_KEYS = [
  'orders', 'closedReason', 'closedAt', 'recontactAckAt', 'ackAt', 'reactivatedCount',
  'campaign', 'ad', 'adReferral', 'timezone', 'qualification', 'blocked', 'migratedFrom',
];
const PREF_EXTRA_KEYS = ['star', 'aiPersona', 'waPinned'];
const AI_CAPS = ['translate.inbound', 'translate.outbound', 'voice.transcribe', 'reply.rewrite'];

function normalizeCompatAi(rawAi, repNameOverride) {
  const src = rawAi && typeof rawAi === 'object' && !Array.isArray(rawAi) ? rawAi : {};
  const enabled = src.enabled && typeof src.enabled === 'object' && !Array.isArray(src.enabled) ? { ...src.enabled } : {};
  const totals = src.totals && typeof src.totals === 'object' && !Array.isArray(src.totals) ? { ...src.totals } : {};
  for (const id of AI_CAPS) {
    if (typeof enabled[id] !== 'boolean') enabled[id] = true;
    const t = totals[id];
    totals[id] = (t && typeof t === 'object')
      ? { calls: Number(t.calls) || 0, inputChars: Number(t.inputChars) || 0, outputChars: Number(t.outputChars) || 0 }
      : { calls: 0, inputChars: 0, outputChars: 0 };
  }
  const usage = Array.isArray(src.usage) ? src.usage : [];
  const personas = Array.isArray(src.personas) ? src.personas : [];
  const repName = repNameOverride !== undefined ? String(repNameOverride || '') : (typeof src.repName === 'string' ? src.repName : '');
  return {
    ...src,
    enabled,
    totals,
    usage,
    personas,
    defaultPersona: typeof src.defaultPersona === 'string' ? src.defaultPersona : (personas[0]?.id || ''),
    readLanguage: typeof src.readLanguage === 'string' && src.readLanguage ? src.readLanguage : '中文',
    tone: typeof src.tone === 'string' && src.tone ? src.tone : 'casual',
    business: typeof src.business === 'string' ? src.business : '',
    sendGuard: typeof src.sendGuard === 'boolean' ? src.sendGuard : true,
    repName,
  };
}

const COLORS = ['blue', 'jade', 'purple', 'peach', 'rose', 'indigo', 'crimson', 'brown'];
const MAX_UPLOAD_BODY = 16 * 1024 * 1024 + 4096;
const CLIENT_KV_FIELDS = new Set([
  'ai', 'waCursor', 'outTransBackfill', 'personaManual', 'chatArchives',
  'operations', 'roleGroups', 'members', 'quickReplies', 'ui',
]);
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'same-origin',
};

function colorFor(seed) {
  let h = 0;
  const s = String(seed || '');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return COLORS[h % COLORS.length];
}

function makeInitials(name, fallback = '客') {
  const s = String(name || '').trim();
  if (!s) return fallback;
  const parts = s.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return s.slice(0, 2).toUpperCase();
}

function fmtClock(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function digitsOnly(v) {
  return String(v || '').replace(/\D/g, '');
}

function readOpenwaEnv(dir, slotId) {
  const file = path.join(dir, `openwa-${slotId}.env`);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 4096) return null;
  const raw = fs.readFileSync(file, 'utf8');
  const get = key => ((raw.match(new RegExp(`^${key}=(.+)$`, 'm')) || [])[1] || '').trim();
  const baseUrl = get('OPENWA_BASE_URL').replace(/\/+$/, '');
  const apiKey = get('OPENWA_API_KEY');
  const hookSecret = get('OPENWA_HOOK_SECRET');
  if (!baseUrl || !apiKey) return null;
  return { baseUrl, apiKey, hookSecret };
}

function createV2Compat({
  dir,
  store,
  router,
  bridge,
  site,
  perms = null,
  pushEvent,
  readJsonBody,
  readRawBuffer,
  sendJson,
  requireBusiness,
  now = () => Date.now(),
}) {
  // Per-user monotonic compat data version + saveId dedup ring (prevents cross-agent 4s full-doc thrashing!)
  let globalVersionCounter = 1;
  const userVersions = new Map(); // userId -> number
  const recentSaveIds = new Map(); // `${user}:${saveId}` -> version
  const getUserVersion = uid => {
    const key = cleanStr(uid || '', 80) || '_global';
    if (!userVersions.has(key)) userVersions.set(key, globalVersionCounter);
    return userVersions.get(key);
  };
  const pureOverviewCache = new Map(); // tzKey -> { at, value }
  const pureCustomersCache = new Map(); // tzKey -> { at, value }
  const PURE_CACHE_MS = 3000;
  const clearPureCaches = () => { pureOverviewCache.clear(); pureCustomersCache.clear(); };
  const bumpUserVersion = uid => {
    clearPureCaches();
    globalVersionCounter += 1;
    if (uid) userVersions.set(cleanStr(uid, 80), globalVersionCounter);
    else {
      for (const k of userVersions.keys()) userVersions.set(k, globalVersionCounter);
    }
    return globalVersionCounter;
  };
  const bumpCuidViewersVersion = cuid => {
    clearPureCaches();
    if (!cuid) return bumpUserVersion(null);
    const affected = new Set();
    const c = store.getCustomer(cuid);
    if (c?.ownerUserId) affected.add(c.ownerUserId);
    for (const p of store.listPermissions(cuid)) if (p.canView) affected.add(p.userId);
    // Also bump any active manager viewing compat data
    for (const uid of userVersions.keys()) {
      if (affected.has(uid) || uid === 'admin' || uid.startsWith('sup')) {
        userVersions.set(uid, ++globalVersionCounter);
      }
    }
    for (const uid of affected) {
      if (!userVersions.has(uid)) userVersions.set(uid, ++globalVersionCounter);
    }
  };

  // Monotonic WA compat event sequence (starts from epoch ms >= 1e12 so it NEVER falls behind legacy V1 cursors like 2410 across Master restarts!)
  let waEventSeq = Math.max(Number(now()) || Date.now(), 1_000_000);
  let draining = false;
  const waEventRing = [];
  const WA_RING_MAX = 600;
  const waWaiters = new Set();

  // Lazy one-time import of legacy site-<uid>.db `ai` settings (preserves historical usage/personas/repName cleanly)
  const legacyAiChecked = new Set();
  function readLegacySiteAi(uid) {
    if (!uid || legacyAiChecked.has(uid)) return null;
    legacyAiChecked.add(uid);
    const dbFile = path.join(dir, `site-${uid}.db`);
    if (!fs.existsSync(dbFile)) return null;
    let sdb = null;
    try {
      sdb = new DatabaseSync(dbFile, { readOnly: true });
      sdb.exec('PRAGMA busy_timeout = 1000');
      const row = sdb.prepare("SELECT json FROM doc WHERE key = 'ai'").get();
      if (!row?.json) return null;
      const parsed = JSON.parse(row.json);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    } finally {
      try { sdb?.close(); } catch {}
    }
  }

  function pushCompatWaEvent(evt) {
    const entry = { seq: ++waEventSeq, ...evt };
    waEventRing.push(entry);
    if (waEventRing.length > WA_RING_MAX) waEventRing.splice(0, waEventRing.length - WA_RING_MAX);
    if (evt.cuid) bumpCuidViewersVersion(evt.cuid);
    else bumpUserVersion(null);
    for (const wake of [...waWaiters]) wake();
    return entry;
  }

  // Called by crm-v2-api whenever bridge/direct webhook/hub emits an event!
  function onBridgeEvent(evt) {
    if (!evt || typeof evt !== 'object') return;
    if (evt.kind === 'slot.status' && evt.slotId) {
      pushCompatWaEvent({
        account: evt.slotId,
        kind: 'state',
        state: evt.connectionState === 'online' ? 'online' : 'offline',
      });
      return;
    }
    if ((evt.kind === 'message.in' || evt.kind === 'message.out') && evt.msgId) {
      const m = store.getMessageById(evt.msgId);
      if (!m || m.channel !== 'whatsapp') return;
      const cust = store.getCustomer(m.cuid);
      const route = router.getAllRoutes(m.cuid).find(r => r.slotId === m.slotId) || router.getActiveRoutes(m.cuid)[0];
      const chat = m.media?.waChat || route?.targetJid || (cust?.primaryPhone ? digitsOnly(cust.primaryPhone) + '@c.us' : '');
      if (!chat) return;
      const md = m.media && typeof m.media === 'object' ? m.media : {};
      pushCompatWaEvent({
        cuid: m.cuid,
        account: m.slotId,
        kind: 'message',
        id: m.externalMsgId || md.waMsgId || m.id,
        chat,
        fromMe: m.direction === 'out',
        type: md.mediaType || 'text',
        text: m.bodyText || '',
        at: Date.parse(m.sentAt) || now(),
        name: m.direction === 'out' ? '' : (cust?.name || ''),
        phone: digitsOnly(cust?.primaryPhone || ''),
        media: md.hasMedia ? { mime: md.mime || '', name: md.name || '', size: Number(md.size) || 0 } : null,
      });
      return;
    }
    if (evt.kind === 'message.ack' && evt.msgId) {
      const m = store.getMessageById(evt.msgId);
      if (!m) return;
      pushCompatWaEvent({
        cuid: m.cuid,
        account: m.slotId,
        kind: 'receipt',
        id: m.externalMsgId || m.media?.waMsgId || m.id,
        status: m.status,
      });
      return;
    }
    if (evt.kind === 'message.reaction' && evt.msgId) {
      const m = store.getMessageById(evt.msgId);
      if (!m) return;
      const reactions = m.media?.reactions || {};
      const entries = Object.entries(reactions);
      const [sender, emoji] = entries[entries.length - 1] || ['', ''];
      pushCompatWaEvent({
        cuid: m.cuid,
        account: m.slotId,
        kind: 'reaction',
        id: m.externalMsgId || m.media?.waMsgId || m.id,
        chat: m.media?.waChat || '',
        emoji,
        fromMe: sender === 'me',
        sender,
      });
      return;
    }
    if ((evt.kind === 'message.edited' || evt.kind === 'message.revoked') && evt.msgId) {
      const m = store.getMessageById(evt.msgId);
      if (!m) return;
      pushCompatWaEvent({
        cuid: m.cuid,
        account: m.slotId,
        kind: evt.kind === 'message.revoked' ? 'revoked' : 'edited',
        id: m.externalMsgId || m.media?.waMsgId || m.id,
        chat: m.media?.waChat || '',
        ...(evt.kind === 'message.edited' ? { text: m.bodyText } : {}),
      });
    }
  }

  function drain() {
    draining = true;
    for (const wake of [...waWaiters]) wake();
  }

  // Helper: pick default slot ID for unlinked customers (prefer user's permission-authorized online slot, else own slot, else active pool slot)
  function defaultActiveSlotId(slots, user = null) {
    const uid = typeof user === 'string' ? user : (user?.username || '');
    if (perms && user && typeof user === 'object') {
      const authOnline = slots.find(s => s.connectionState === 'online' && perms.can(user, `wa.slot.${s.slotId}.send`));
      if (authOnline) return authOnline.slotId;
      const authView = slots.find(s => s.lifecycleStage !== 'dead' && perms.can(user, `wa.slot.${s.slotId}.view`));
      if (authView) return authView.slotId;
    }
    if (uid) {
      const ownOnline = slots.find(s => s.slotId === uid && s.connectionState === 'online');
      if (ownOnline) return ownOnline.slotId;
      const ownSlot = slots.find(s => s.slotId === uid && s.lifecycleStage !== 'dead');
      if (ownSlot) return ownSlot.slotId;
    }
    const activeOnline = slots.find(s => s.lifecycleStage === 'active' && s.connectionState === 'online');
    if (activeOnline) return activeOnline.slotId;
    const anyOnline = slots.find(s => s.lifecycleStage !== 'dead' && s.connectionState === 'online');
    if (anyOnline) return anyOnline.slotId;
    return slots.find(s => s.lifecycleStage !== 'dead')?.slotId || slots[0]?.slotId || 'default';
  }

  // Helper: scope visible WA slots strictly via dot-namespace permission nodes (`wa.slot.<slotId>.view`)
  // plus actively routed customer slots (unless explicitly denied by `-wa.slot.<slotId>.view`).
  function scopeSlotsForUser(user, allSlots, usedSlotIds = null) {
    const isMgr = user.role === 'admin' || user.role === 'supervisor';
    if (isMgr) {
      if (!perms) return allSlots;
      return allSlots.filter(s => perms.can(user, `wa.slot.${s.slotId}.view`));
    }
    const uid = user.username;
    const allowed = new Set();
    if (perms) {
      for (const s of allSlots) {
        if (perms.can(user, `wa.slot.${s.slotId}.view`)) allowed.add(s.slotId);
      }
    } else if (allSlots.some(s => s.slotId === uid)) {
      allowed.add(uid);
    }

    const routedIds = usedSlotIds || (() => {
      const set = new Set();
      const rows = store.db.prepare(`
        SELECT DISTINCT (
          SELECT r.slot_id FROM customer_wa_routes r
          WHERE r.cuid = c.cuid AND r.status = 'active'
          ORDER BY (r.slot_id = ?) DESC, r.is_primary DESC, r.updated_at DESC
          LIMIT 1
        ) AS slot_id
        FROM customers c
        WHERE c.owner_user_id = ?
           OR EXISTS (SELECT 1 FROM customer_permissions cp WHERE cp.cuid = c.cuid AND cp.user_id = ? AND cp.can_view = 1)
      `).all(uid, uid, uid);
      for (const r of rows) if (r.slot_id) set.add(r.slot_id);
      return set;
    })();
    for (const sid of routedIds) {
      if (!sid) continue;
      if (perms && perms.hasExplicitDeny(user, `wa.slot.${sid}.view`)) continue;
      allowed.add(sid);
    }
    if (allowed.size === 0) {
      const fb = defaultActiveSlotId(allSlots, user);
      if (fb && !(perms && perms.hasExplicitDeny(user, `wa.slot.${fb}.view`))) allowed.add(fb);
    }
    return allSlots.filter(s => allowed.has(s.slotId));
  }

  function assertSlotSendAllowed(user, cuid, requestedSlotId) {
    if (!perms || !requestedSlotId) return;
    const sid = cleanStr(requestedSlotId, 40).toLowerCase();
    if (!sid) return;
    if (perms.hasExplicitDeny(user, `wa.slot.${sid}.send`)) throw problem('forbidden');
    const hasSticky = Boolean(cuid && router.getActiveRoutes(cuid).some(r => r.slotId === sid));
    if (!hasSticky && !perms.can(user, `wa.slot.${sid}.send`)) {
      throw problem('forbidden');
    }
  }

  // Helper: project unified crm.db into exact V1 WA Desk SCRM document shape for `user`
  function buildCompatDocument(user) {
    const isMgr = user.role === 'admin' || user.role === 'supervisor';
    const uid = user.username;
    const allSlots = router.listSlots({ includeDead: false });
    const fallbackSlot = defaultActiveSlotId(allSlots, isMgr ? null : user);

    // 1) Visible customers (strictly ACL-filtered for agents; all assigned+visible for managers)
    const custRows = isMgr
      ? store.db.prepare('SELECT * FROM customers WHERE owner_user_id IS NOT NULL ORDER BY last_activity_at DESC LIMIT 600').all()
      : store.db.prepare(`SELECT c.* FROM customers c
          WHERE c.owner_user_id = ? OR EXISTS (SELECT 1 FROM customer_permissions cp WHERE cp.cuid = c.cuid AND cp.user_id = ? AND cp.can_view = 1)
          ORDER BY c.last_activity_at DESC LIMIT 600`).all(uid, uid);

    const prefsRows = store.db.prepare('SELECT * FROM user_customer_prefs WHERE user_id = ?').all(uid);
    const prefsMap = new Map(prefsRows.map(r => [r.cuid, store.hydratePrefs(r)]));

    // Prefer the agent's own slot route when a cross-site merged customer has active routes on multiple slots!
    const activeRouteRows = store.db.prepare(
      "SELECT * FROM customer_wa_routes WHERE status = 'active' ORDER BY (slot_id = ?) DESC, is_primary DESC, updated_at DESC"
    ).all(isMgr ? '' : uid);
    const activeRouteMap = new Map();
    for (const r of activeRouteRows) {
      if (!activeRouteMap.has(r.cuid)) activeRouteMap.set(r.cuid, store.hydrateRoute(r));
    }

    // 2) Accounts = scoped WhatsApp slots (agent sees own slot + any slot actively used by their customers; managers see all)
    const usedSlotIds = new Set();
    for (const row of custRows) {
      const route = activeRouteMap.get(row.cuid);
      usedSlotIds.add(route?.slotId || fallbackSlot);
    }
    const visibleSlots = scopeSlotsForUser(user, allSlots, usedSlotIds);
    const accounts = visibleSlots.map(s => {
      const online = s.connectionState === 'online';
      const hasLinkedPhone = online || Boolean(s.phoneE164);
      return {
        id: s.slotId,
        name: s.displayName || s.slotId,
        owner: uid,
        number: s.phoneE164 || '',
        country: '',
        note: s.lifecycleStage === 'warming' ? '养号保护中' : (s.slotId === uid ? '我的主号' : '池化协作号'),
        color: colorFor(s.slotId),
        createdAt: s.createdAt,
        state: online ? 'online' : (hasLinkedPhone ? 'reconnect' : 'pending'),
        linked: hasLinkedPhone,
        lastSync: online ? '在线' : (hasLinkedPhone ? '已断开' : '待绑定'),
        linkState: online ? 'ready' : (hasLinkedPhone ? (s.lifecycleStage === 'warming' ? 'warming' : 'disconnected') : 'scan'),
        v2Slot: true,
        lifecycleStage: s.lifecycleStage,
        hourlyColdLimit: s.hourlyColdLimit,
        dailyColdLimit: s.dailyColdLimit,
        hourlyRemaining: s.hourlyRemaining,
        dailyRemaining: s.dailyRemaining,
      };
    });

    const permRows = store.db.prepare('SELECT cuid, role_type FROM customer_permissions WHERE user_id = ?').all(uid);
    const permMap = new Map(permRows.map(r => [r.cuid, r.role_type]));

    const visibleCuids = custRows.map(r => r.cuid);
    const messagesByCuid = {};
    const activitiesByCuid = {};
    const lastMsgByCuid = new Map();

    // Load messages & activities efficiently for visible customers
    const msgStmt = store.db.prepare('SELECT * FROM channel_messages WHERE cuid = ? ORDER BY sent_at DESC LIMIT 200');
    const actStmt = store.db.prepare('SELECT * FROM customer_activities WHERE cuid = ? ORDER BY created_at DESC LIMIT 80');

    for (const cuid of visibleCuids) {
      const mRows = msgStmt.all(cuid).reverse();
      const route = activeRouteMap.get(cuid);
      const list = mRows.map(r => {
        const m = store.hydrateMessage(r);
        const md = m.media && typeof m.media === 'object' ? m.media : {};
        const atMs = Date.parse(m.sentAt) || now();
        const rawType = md.mediaType || md.type || (md.hasMedia ? 'document' : 'text');
        const type = rawType === 'ptt' ? 'voice' : rawType;
        const waId = m.externalMsgId || md.waMsgId || '';
        const parsedChatMatch = String(waId).match(/^(?:true|false)_([^_]+@(?:lid|c\.us|s\.whatsapp\.net))_/i);
        const mediaChat = md.waChat || md.mediaChat || (parsedChatMatch ? parsedChatMatch[1] : '') || route?.targetJid || '';
        const obj = {
          id: m.id,
          side: m.direction === 'out' ? 'out' : (m.direction === 'system' ? 'sys' : 'in'),
          text: m.bodyText || '',
          time: fmtClock(m.sentAt),
          at: atMs,
          status: m.status || 'sent',
          ...(waId ? { wa: waId } : {}),
          ...(type && type !== 'text' ? { type } : {}),
          ...(md.hasMedia || (type && type !== 'text') ? { media: { mime: md.mime || '', name: md.name || md.file || '', size: Number(md.size) || 0 } } : {}),
          ...(md.file || md.name ? { file: md.file || md.name } : {}),
          ...(m.slotId ? { mediaAccount: m.slotId } : {}),
          ...(mediaChat ? { mediaChat } : {}),
          ...(m.translatedText ? { translated: m.translatedText, translatedTo: md.translatedTo || '中文' } : (md.translatedTo ? { translatedTo: md.translatedTo } : {})),
          ...(md.transcript ? { transcript: md.transcript } : {}),
          ...(md.reactions && Object.keys(md.reactions).length ? { reactions: md.reactions } : {}),
          ...(md.starred ? { starred: true } : {}),
          ...(md.pinnedAt ? { pinnedAt: md.pinnedAt, ...(md.pinUntil ? { pinUntil: md.pinUntil } : {}), ...(md.pinSynced !== undefined ? { pinSynced: Boolean(md.pinSynced) } : {}), ...(md.pinPermanent ? { pinPermanent: true } : {}) } : {}),
          ...(md.edited ? { edited: true } : {}),
          ...(md.revoked ? { revoked: true } : {}),
          ...(md.quoted && typeof md.quoted === 'object' ? { quoted: md.quoted } : (md.quotedMessageId ? { quoted: { id: md.quotedMessageId, body: md.quotedBody || '' } } : {})),
          ...(md.adReferral && typeof md.adReferral === 'object' ? { adReferral: md.adReferral } : {}),
          ...(md.forwarded ? { forwarded: true } : {}),
          v2Channel: m.channel,
          v2Sender: m.senderUserId,
        };
        return obj;
      });
      messagesByCuid[cuid] = list;
      if (list.length) lastMsgByCuid.set(cuid, list[list.length - 1]);

      const aRows = actStmt.all(cuid);
      if (aRows.length) {
        activitiesByCuid[cuid] = aRows.map(a => ({
          text: a.text,
          by: a.actor || '系统',
          time: a.time_label || fmtClock(a.created_at),
          createdAt: a.created_at,
        }));
      }
    }

    // 3) Followups -> V1 tasks[] (loaded before customers so c.followup is computed accurately!)
    const fuList = store.listFollowups({ user, limit: 400 });
    const tasks = fuList.map(f => ({
      id: f.id,
      customerId: f.cuid,
      customer: f.cuid,
      owner: uid,
      done: f.status === 'done',
      status: f.status,
      due: f.dueAt || '',
      note: f.note || '',
      title: f.note || '跟进提醒',
      createdAt: f.createdAt,
      completedAt: f.completedAt || null,
      ...(f.data && typeof f.data === 'object' ? f.data : {}),
    }));
    const nextFollowupByCuid = new Map();
    for (const t of tasks) {
      if (t.done || t.status === 'cancelled' || !t.due) continue;
      const cur = nextFollowupByCuid.get(t.customer);
      if (!cur || String(t.due) < String(cur)) nextFollowupByCuid.set(t.customer, t.due);
    }

    // 4) Assemble V1 customer objects (Layer 1 global + Layer 2 personal merged cleanly with ZERO dropped fields!)
    const customers = custRows.map(row => {
      const c = store.hydrateCustomer(row);
      const cEx = c.extra && typeof c.extra === 'object' ? c.extra : {};
      const prefs = prefsMap.get(c.cuid) || { chatGroups: [], privateTags: [], pinned: false, draftText: '', unreadCount: 0, extra: {} };
      const pEx = prefs.extra && typeof prefs.extra === 'object' ? prefs.extra : {};
      const route = activeRouteMap.get(c.cuid);
      const lastMsg = lastMsgByCuid.get(c.cuid);
      const digits = digitsOnly(c.primaryPhone);
      const accountId = route?.slotId || fallbackSlot;
      const waChat = route?.targetJid || (digits ? `${digits}@c.us` : '');
      const mergedTags = [...new Set([...(c.teamTags || []), ...(prefs.privateTags || [])])];
      const lastAt = lastMsg?.at || Date.parse(c.lastActivityAt) || Date.parse(c.createdAt) || now();
      return {
        id: c.cuid,
        name: c.name || c.primaryPhone || c.primaryEmail || c.cuid,
        initials: makeInitials(c.name || c.primaryPhone),
        color: colorFor(c.cuid),
        phone: c.primaryPhone || '',
        email: c.primaryEmail || '',
        waChat,
        country: c.address?.country || '',
        city: c.address?.city || '',
        timezone: typeof cEx.timezone === 'string' ? cEx.timezone : '',
        language: c.language || '',
        owner: uid,
        account: accountId,
        tags: mergedTags,
        groups: prefs.chatGroups || [],
        engagement: c.engagement || 'open',
        customerStatus: c.customerStatus || '',
        status: c.customerStatus || '',
        tier: c.tier || '',
        source: c.source || '未知来源',
        campaign: typeof cEx.campaign === 'string' ? cEx.campaign : '',
        ad: typeof cEx.ad === 'string' ? cEx.ad : '',
        ...(cEx.adReferral ? { adReferral: cEx.adReferral } : {}),
        unread: Number(prefs.unreadCount) || 0,
        star: Boolean(pEx.star),
        pinned: Boolean(prefs.pinned),
        ...(pEx.waPinned ? { waPinned: true } : {}),
        ...(pEx.aiPersona ? { aiPersona: pEx.aiPersona } : {}),
        last: fmtClock(new Date(lastAt).toISOString()),
        lastAt,
        preview: lastMsg ? (lastMsg.text || (lastMsg.type ? `[${lastMsg.type}]` : '')) : '新建客户档案',
        translation: lastMsg?.translated || '',
        followup: nextFollowupByCuid.get(c.cuid) || null,
        notes: c.notes || '',
        ...(cEx.closedReason ? { closedReason: cEx.closedReason } : {}),
        ...(cEx.closedAt ? { closedAt: cEx.closedAt } : {}),
        ...(cEx.recontactAckAt ? { recontactAckAt: cEx.recontactAckAt } : {}),
        ...(cEx.ackAt ? { ackAt: cEx.ackAt } : {}),
        ...(cEx.reactivatedCount ? { reactivatedCount: cEx.reactivatedCount } : {}),
        ...(Array.isArray(cEx.orders) && cEx.orders.length ? { orders: cEx.orders } : {}),
        ...(cEx.blocked ? { blocked: true } : {}),
        ...(cEx.migratedFrom ? { migratedFrom: cEx.migratedFrom } : {}),
        contactRefs: route ? [{ account: route.slotId, owner: uid }] : [],
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        clientType: 'V2 统一客户',
        qualification: { demand: '', volume: '', deliveryRegion: '', objection: '', commWindow: '', ...(cEx.qualification && typeof cEx.qualification === 'object' ? cEx.qualification : {}) },
        // V2 enrichment metadata (safe extra fields for native V2 drawer card!)
        v2Cuid: c.cuid,
        v2Owner: c.ownerUserId || null,
        v2Role: permMap.get(c.cuid) || (c.ownerUserId === uid ? 'owner' : (isMgr ? user.role : 'viewer')),
        v2PoolStatus: c.poolStatus,
        v2RouteSlot: route?.slotId || '',
        v2WaStatus: c.waStatus,
      };
    });

    // 5) Layer 2 workspace defs (chatGroups, private tagGroups/tags, repName) + client KV state (ai, waCursor, etc.)
    const defs = store.listUserWorkspaceDefs(uid);
    const chatGroups = defs.filter(d => d.kind === 'chat_group').map(d => ({ id: d.id, ...d.data }));
    const tagGroups = defs.filter(d => d.kind === 'private_tag_group').map(d => ({ id: d.id, scope: 'private', owner: uid, ...d.data }));
    const tags = defs.filter(d => d.kind === 'private_tag').map(d => ({ id: d.id, ...d.data }));
    const repDef = defs.find(d => d.kind === 'rep_name');
    const savedKv = store.listCompatKv(uid);

    let rawAi = savedKv.ai && typeof savedKv.ai === 'object' ? savedKv.ai : null;
    if (!rawAi) {
      const legacyAi = readLegacySiteAi(uid);
      if (legacyAi) {
        rawAi = legacyAi;
        try { store.setCompatKv(uid, 'ai', normalizeCompatAi(legacyAi, repDef?.data?.repName)); } catch {}
      }
    }
    const aiObj = normalizeCompatAi(rawAi, repDef?.data?.repName);

    const data = {
      version: 6,
      members: Array.isArray(savedKv.members) && savedKv.members.length
        ? savedKv.members
        : [{ id: uid, name: user.name || uid, initial: makeInitials(user.name || uid, '我'), role: 'agent', team: '', color: colorFor(uid) }],
      accounts,
      tagGroups,
      tags,
      chatGroups,
      customers,
      messages: messagesByCuid,
      activities: activitiesByCuid,
      tasks,
      quickReplies: Array.isArray(savedKv.quickReplies) ? savedKv.quickReplies : [],
      chatArchives: Array.isArray(savedKv.chatArchives) ? savedKv.chatArchives : [],
      ai: aiObj,
      waCursor: waEventSeq,
      ...(savedKv.roleGroups ? { roleGroups: savedKv.roleGroups } : {}),
      ...(savedKv.operations ? { operations: savedKv.operations } : {}),
      ...(savedKv.outTransBackfill ? { outTransBackfill: savedKv.outTransBackfill } : {}),
      ...(savedKv.personaManual ? { personaManual: savedKv.personaManual } : {}),
    };

    return { version: getUserVersion(uid), data };
  }

  // Determine whether a tag ID belongs to team/shared Layer 1 (starts with pub_ or exists in team_tag_defs)
  function isTeamTagId(tagId, teamDefSet) {
    return typeof tagId === 'string' && (tagId.startsWith('pub_') || teamDefSet.has(tagId));
  }

  function resolveCuidForCompatId(user, rawId, customerPayload = null) {
    const id = cleanStr(rawId || '', 80);
    if (id.startsWith('cuid_') && store.getCustomer(id)) return id;
    if (id) {
      const mapped = store.findCuidByLegacy(user.username, id);
      if (mapped && store.getCustomer(mapped)) return mapped;
    }
    if (customerPayload && typeof customerPayload === 'object') {
      const p = normalizePhone(customerPayload.phone || '').e164;
      if (p) {
        const hit = store.findCuidByIdentity('phone', p);
        if (hit) return hit;
      }
      const em = normalizeEmail(customerPayload.email || '');
      if (em) {
        const hit = store.findCuidByIdentity('email', em);
        if (hit) return hit;
      }
      const jid = normalizeJid(customerPayload.waChat || '');
      if (jid && customerPayload.account) {
        const al = store.db.prepare('SELECT cuid FROM wa_jid_aliases WHERE slot_id = ? AND jid = ?').get(cleanStr(customerPayload.account, 40), jid);
        if (al?.cuid) return al.cuid;
      }
    }
    return null;
  }

  // Persist V1 PUT /api/v2/compat/data mutations cleanly into unified crm.db (Layer 1 vs Layer 2 separation!)
  function applyCompatWrite(user, { baseVersion, saveId, set = {}, remove = [] }) {
    const uid = user.username;
    if (saveId) {
      const prior = recentSaveIds.get(`${uid}:${saveId}`);
      if (prior) return { version: prior };
    }
    const teamDefSet = new Set(store.listTeamTagDefs().filter(d => d.kind === 'tag').map(d => d.id));
    const entries = set && typeof set === 'object' ? Object.entries(set) : [];

    store.transaction(() => {
      for (const [key, val] of entries) {
        const [field, subId] = key.split('/');

        // 1) Customer upsert / Layer 1 + Layer 2 split
        if (field === 'customers') {
          const list = subId ? (val && typeof val === 'object' ? [val] : []) : (Array.isArray(val) ? val : []);
          for (const c of list) {
            if (!c || typeof c !== 'object') continue;
            let cuid = resolveCuidForCompatId(user, subId || c.id, c);
            const allTags = Array.isArray(c.tags) ? c.tags.filter(t => typeof t === 'string' && t) : [];
            const teamTags = allTags.filter(t => isTeamTagId(t, teamDefSet));
            const privateTags = allTags.filter(t => !isTeamTagId(t, teamDefSet));

            const custStatus = c.customerStatus !== undefined ? cleanStr(c.customerStatus, 40) : (c.status !== undefined ? cleanStr(c.status, 40) : undefined);
            const custExtra = {};
            for (const k of CUSTOMER_EXTRA_KEYS) {
              if (Object.hasOwn(c, k)) custExtra[k] = c[k];
            }
            const prefExtra = {};
            for (const k of PREF_EXTRA_KEYS) {
              if (Object.hasOwn(c, k)) prefExtra[k] = c[k];
            }

            if (!cuid) {
              const p = normalizePhone(c.phone || '').e164;
              const em = normalizeEmail(c.email || '');
              if (!p && !em) continue; // Wait until real phone or email exists
              const up = store.upsertCustomer({
                name: cleanStr(c.name || '', 120),
                phone: p,
                email: em,
                language: cleanStr(c.language || '', 40),
                tier: ['','S','A','B','C','D'].includes(c.tier) ? c.tier : '',
                customerStatus: custStatus || '',
                engagement: cleanStr(c.engagement || 'open', 40),
                notes: cleanStr(c.notes || '', 4000),
                teamTags,
                source: cleanStr(c.source || '', 80),
                ownerUserId: uid,
                actorUserId: uid,
                grantedReason: 'v2_compat_create',
              });
              cuid = up.cuid;
              if (Object.keys(custExtra).length) store.patchCustomerGlobal(cuid, { extra: custExtra }, uid);
              if (c.id && c.id !== cuid) store.bindLegacyMap(uid, c.id, cuid);
            } else if (router.canUserAccessCustomer(user, cuid, 'edit')) {
              store.patchCustomerGlobal(cuid, {
                name: c.name,
                tier: ['','S','A','B','C','D'].includes(c.tier) ? c.tier : undefined,
                customerStatus: custStatus,
                engagement: c.engagement !== undefined ? cleanStr(c.engagement, 40) : undefined,
                notes: c.notes !== undefined ? cleanStr(c.notes, 4000) : undefined,
                language: c.language !== undefined ? cleanStr(c.language, 40) : undefined,
                source: c.source !== undefined ? cleanStr(c.source, 80) : undefined,
                primaryEmail: c.email !== undefined ? (normalizeEmail(c.email) || '') : undefined,
                teamTags,
                ...(Object.keys(custExtra).length ? { extra: custExtra } : {}),
              }, uid);
            }

            if (cuid && router.canUserAccessCustomer(user, cuid, 'view')) {
              // Persist learned @lid / waChat JID aliases from client edits so subsequent sends never 400!
              const learnedJid = normalizeJid(c.waChat || '');
              if (learnedJid) {
                const aliasSlot = cleanStr(c.account || '', 40) || router.getActiveRoutes(cuid)[0]?.slotId || '';
                if (aliasSlot) {
                  try { router.upsertJidAlias(aliasSlot, learnedJid, cuid, normalizePhone(c.phone || '').e164); } catch {}
                }
                if (learnedJid.endsWith('@lid')) {
                  try { store.linkIdentity(cuid, 'wa_lid', learnedJid); } catch {}
                }
              }
              store.setUserCustomerPrefs(uid, cuid, {
                chatGroups: Array.isArray(c.groups) ? c.groups : undefined,
                privateTags,
                pinned: c.pinned !== undefined ? Boolean(c.pinned) : undefined,
                unreadCount: typeof c.unread === 'number' ? Math.max(0, Math.floor(c.unread)) : undefined,
                ...(Object.keys(prefExtra).length ? { extra: prefExtra } : {}),
              });
            }
          }
          continue;
        }

        // 2) Messages translation / transcript / star / pin metadata persistence
        if (field === 'messages' && subId && Array.isArray(val)) {
          const cuid = resolveCuidForCompatId(user, subId);
          if (!cuid || !router.canUserAccessCustomer(user, cuid, 'view')) continue;
          for (const m of val) {
            if (!m || typeof m !== 'object') continue;
            const existing = (m.id && store.getMessageById(m.id))
              || (m.wa ? store.db.prepare("SELECT * FROM channel_messages WHERE cuid = ? AND external_msg_id = ? LIMIT 1").get(cuid, String(m.wa)) : null);
            const targetId = existing?.id;
            if (!targetId) continue;
            if (typeof m.translated === 'string' && m.translated && m.translated !== (existing.translatedText ?? existing.translated_text ?? '')) {
              store.updateMessageTranslation(targetId, m.translated);
            }
            if (typeof m.transcript === 'string' && m.transcript) {
              store.updateMessageTranscript(targetId, m.transcript);
            }
            const metaPatch = {};
            if (m.translatedTo) metaPatch.translatedTo = cleanStr(m.translatedTo, 32);
            if (m.starred !== undefined) metaPatch.starred = Boolean(m.starred);
            if (m.pinnedAt !== undefined) {
              metaPatch.pinnedAt = m.pinnedAt || false;
              metaPatch.pinUntil = m.pinUntil || false;
              metaPatch.pinSynced = m.pinSynced !== undefined ? Boolean(m.pinSynced) : false;
              metaPatch.pinPermanent = m.pinPermanent ? true : false;
            }
            if (Object.keys(metaPatch).length) store.updateMessageMeta(targetId, metaPatch);
          }
          continue;
        }

        // 3) Activities persistence
        if (field === 'activities' && subId && Array.isArray(val)) {
          const cuid = resolveCuidForCompatId(user, subId);
          if (!cuid || !router.canUserAccessCustomer(user, cuid, 'view')) continue;
          for (let i = 0; i < Math.min(val.length, 40); i++) {
            const a = val[i];
            if (!a || typeof a !== 'object' || !a.text) continue;
            const lKey = `${cuid}:${a.createdAt || a.time || i}:${cleanStr(a.text, 60)}`;
            store.upsertActivity({
              cuid,
              siteId: uid,
              legacyKey: lKey,
              text: a.text,
              actor: a.by || user.name || uid,
              timeLabel: a.time || '',
              createdAt: a.createdAt || store.isoNow(),
            });
          }
          continue;
        }

        // 4) Tasks -> followups table (syncs upserts AND removals cleanly)
        if (field === 'tasks' && Array.isArray(val)) {
          const keepIds = new Set();
          for (const t of val) {
            if (!t || typeof t !== 'object') continue;
            const cuid = resolveCuidForCompatId(user, t.customerId || t.customer || '');
            if (!cuid || !router.canUserAccessCustomer(user, cuid, 'followup')) continue;
            const st = t.done || t.status === 'done' ? 'done' : (t.status === 'cancelled' ? 'cancelled' : 'open');
            const savedFu = store.upsertFollowup({
              id: typeof t.id === 'string' && t.id.startsWith('fu_') ? t.id : undefined,
              cuid,
              siteId: typeof t.id === 'string' && !t.id.startsWith('fu_') ? uid : '',
              legacyId: typeof t.id === 'string' && !t.id.startsWith('fu_') ? t.id : '',
              status: st,
              dueAt: cleanStr(t.due || t.dueAt || '', 40),
              note: cleanStr(t.note || t.title || '', 2000),
              ownerUserId: uid,
              createdBy: uid,
              completedAt: st === 'done' ? (t.completedAt || store.isoNow()) : null,
              data: { scheduledAt: t.scheduledAt, kind: t.kind, title: t.title },
            });
            if (savedFu?.id) keepIds.add(savedFu.id);
          }
          // Cancel followups owned by this user that were explicitly deleted from the client's tasks array
          const existingOwned = store.db.prepare("SELECT id FROM followups WHERE owner_user_id = ? AND status != 'cancelled'").all(uid);
          for (const row of existingOwned) {
            if (!keepIds.has(row.id)) {
              store.db.prepare("UPDATE followups SET status = 'cancelled', updated_at = ? WHERE id = ?").run(store.isoNow(), row.id);
            }
          }
          continue;
        }

        // 5) Layer 2 workspace defs (chatGroups, private tagGroups, private tags)
        if (field === 'chatGroups' && Array.isArray(val)) {
          store.db.prepare("DELETE FROM user_workspace_defs WHERE user_id = ? AND kind = 'chat_group'").run(uid);
          for (const g of val) {
            if (g && typeof g === 'object' && g.id) store.upsertUserWorkspaceDef(uid, 'chat_group', g.id, g);
          }
          continue;
        }
        if (field === 'tagGroups' && Array.isArray(val)) {
          store.db.prepare("DELETE FROM user_workspace_defs WHERE user_id = ? AND kind = 'private_tag_group'").run(uid);
          for (const g of val) {
            if (g && typeof g === 'object' && g.id && !g.shared) store.upsertUserWorkspaceDef(uid, 'private_tag_group', g.id, g);
          }
          continue;
        }
        if (field === 'tags' && Array.isArray(val)) {
          store.db.prepare("DELETE FROM user_workspace_defs WHERE user_id = ? AND kind = 'private_tag'").run(uid);
          for (const t of val) {
            if (t && typeof t === 'object' && t.id && !t.shared) store.upsertUserWorkspaceDef(uid, 'private_tag', t.id, t);
          }
          continue;
        }

        // 6) AI settings (extract repName to user_workspace_defs + persist normalized ai object in user_compat_kv)
        if (field === 'ai' && val && typeof val === 'object') {
          const normalized = normalizeCompatAi(val, typeof val.repName === 'string' ? cleanStr(val.repName, 40) : undefined);
          if (typeof val.repName === 'string') {
            store.upsertUserWorkspaceDef(uid, 'rep_name', 'default', { repName: normalized.repName });
          }
          store.setCompatKv(uid, 'ai', normalized);
          continue;
        }

        // 7) Other V1 client KV fields (waCursor, chatArchives, outTransBackfill, etc.)
        if (CLIENT_KV_FIELDS.has(field)) {
          if (!subId) store.setCompatKv(uid, field, val);
          else {
            const cur = store.getCompatKv(uid, field) || [];
            if (Array.isArray(cur)) {
              const next = cur.filter(x => x?.id !== subId);
              next.push(val);
              store.setCompatKv(uid, field, next);
            }
          }
        }
      }

      if (Array.isArray(remove)) {
        for (const key of remove) {
          const [field, subId] = String(key || '').split('/');
          if (CLIENT_KV_FIELDS.has(field) && !subId) store.deleteCompatKv(uid, field);
        }
      }
    });

    const nextVer = bumpUserVersion(uid);
    if (saveId) {
      recentSaveIds.set(`${uid}:${saveId}`, nextVer);
      if (recentSaveIds.size > 500) {
        const firstKey = recentSaveIds.keys().next().value;
        if (firstKey) recentSaveIds.delete(firstKey);
      }
    }
    return { version: nextVer };
  }

  // Resolve cuid from WA compat params (chat jid / phone / account)
  function resolveCuidByWaTarget(slotId, chatId) {
    const jid = normalizeJid(chatId || '');
    const sId = cleanStr(slotId || '', 40);
    if (jid && sId) {
      const al = store.db.prepare('SELECT cuid FROM wa_jid_aliases WHERE slot_id = ? AND jid = ?').get(sId, jid);
      if (al?.cuid) return al.cuid;
      const rt = store.db.prepare('SELECT cuid FROM customer_wa_routes WHERE slot_id = ? AND target_jid = ? ORDER BY updated_at DESC LIMIT 1').get(sId, jid);
      if (rt?.cuid) return rt.cuid;
    }
    if (jid) {
      const alAny = store.db.prepare('SELECT cuid FROM wa_jid_aliases WHERE jid = ? ORDER BY updated_at DESC LIMIT 1').get(jid);
      if (alAny?.cuid) return alAny.cuid;
      const lidHit = jid.endsWith('@lid') ? store.findCuidByIdentity('wa_lid', jid) : null;
      if (lidHit) return lidHit;
      // Fallback: recover cuid from any stored WhatsApp message whose external_msg_id embeds this @lid / JID!
      const msgHit = store.db.prepare("SELECT cuid, slot_id FROM channel_messages WHERE channel = 'whatsapp' AND external_msg_id LIKE ? ORDER BY sent_at DESC LIMIT 1").get(`%_${jid}_%`);
      if (msgHit?.cuid) {
        const aliasSlot = sId || msgHit.slot_id;
        if (aliasSlot) try { router.upsertJidAlias(aliasSlot, jid, msgHit.cuid, ''); } catch {}
        if (jid.endsWith('@lid')) try { store.linkIdentity(msgHit.cuid, 'wa_lid', jid); } catch {}
        return msgHit.cuid;
      }
    }
    const phone = normalizePhone(chatId || '').e164;
    if (phone) {
      const pHit = store.findCuidByIdentity('phone', phone);
      if (pHit) return pHit;
    }
    return null;
  }

  function findMessageByCompatParams(account, id) {
    const ext = cleanStr(id || '', 160);
    if (!ext) return null;
    const acc = cleanStr(account || '', 60);
    if (acc) {
      const row = store.db.prepare("SELECT * FROM channel_messages WHERE channel = 'whatsapp' AND slot_id = ? AND external_msg_id = ? LIMIT 1").get(acc, ext);
      if (row) return store.hydrateMessage(row);
    }
    const byAny = store.db.prepare("SELECT * FROM channel_messages WHERE channel = 'whatsapp' AND external_msg_id = ? LIMIT 1").get(ext);
    if (byAny) return store.hydrateMessage(byAny);
    return store.getMessageById(ext);
  }

  // Forward miscellaneous OpenWA chat/message actions (edit, delete, star, pin, forward) through the resolved slot
  async function proxySlotAction(slotId, chatId, method, endpointPath, payload) {
    const env = readOpenwaEnv(dir, slotId);
    if (!env) throw problem('not-connected');
    const { sessionId } = bridge.resolveSessionForChat(slotId, chatId, '');
    if (!sessionId) throw problem('not-connected');
    const res = await fetch(`${env.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}${endpointPath}`, {
      method,
      headers: { 'X-API-Key': env.apiKey, ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body };
  }

  async function handle(req, res, sub, url) {
    // ---- /api/v2/compat/data ----
    if (sub === '/compat/data') {
      const user = requireBusiness(req);
      if (req.method === 'GET') {
        const sinceRaw = url.searchParams.get('since');
        if (sinceRaw !== null && sinceRaw !== '') {
          const since = Number(sinceRaw);
          const curVer = getUserVersion(user.username);
          if (Number.isInteger(since) && since === curVer) {
            return sendJson(res, 200, { version: curVer, delta: true, changed: {}, removed: [] });
          }
          const full = buildCompatDocument(user);
          return sendJson(res, 200, { ...full, delta: false });
        }
        return sendJson(res, 200, buildCompatDocument(user));
      }
      if (req.method === 'PUT') {
        const body = await readJsonBody(req);
        const saved = applyCompatWrite(user, body);
        return sendJson(res, 200, saved);
      }
      if (req.method === 'DELETE') {
        const body = await readJsonBody(req);
        if (CLIENT_KV_FIELDS.has(body.field)) store.deleteCompatKv(user.username, body.field);
        const nextVer = bumpUserVersion(user.username);
        return sendJson(res, 200, { version: nextVer });
      }
      return sendJson(res, 405, { error: 'method-not-allowed' });
    }

    // ---- /api/v2/compat/wa/* ----
    if (!sub.startsWith('/compat/wa/')) return false;
    const waSub = sub.slice('/compat/wa'.length);
    const user = requireBusiness(req);

    if (req.method === 'GET' && waSub === '/status') {
      const allSlots = router.listSlots({ includeDead: false });
      const slots = scopeSlotsForUser(user, allSlots);
      return sendJson(res, 200, {
        configured: true,
        reachable: true,
        v2Pooled: true,
        accounts: slots.map(s => {
          const online = s.connectionState === 'online';
          const linked = online || Boolean(s.phoneE164);
          return {
            account: s.slotId,
            state: online ? 'online' : (linked ? 'offline' : 'pending'),
            phone: digitsOnly(s.phoneE164),
            name: s.displayName || s.slotId,
            error: '',
            restricted: s.lifecycleStage === 'warming' && s.dailyColdLimit === 0,
            lifecycleStage: s.lifecycleStage,
          };
        }),
      });
    }

    if (req.method === 'POST' && waSub === '/claim') {
      await readJsonBody(req).catch(() => ({}));
      return sendJson(res, 200, { ok: true, last: waEventSeq });
    }

    if (req.method === 'GET' && waSub === '/events') {
      const rawAfter = Math.max(0, Math.floor(Number(url.searchParams.get('after')) || 0));
      // If client has a stale higher cursor from an older instance/V1, clamp cleanly to current waEventSeq so it never freezes!
      const after = rawAfter > waEventSeq ? waEventSeq : rawAfter;
      const wait = Math.max(0, Math.min(25, Math.floor(Number(url.searchParams.get('wait')) || 0)));
      const readAllowed = () => {
        const slice = waEventRing.filter(e => e.seq > after);
        if (!slice.length) return null;
        const events = slice
          .filter(e => !e.cuid || router.canUserAccessCustomer(user, e.cuid, 'view'))
          .map(({ cuid, ...rest }) => rest);
        return { events, last: slice[slice.length - 1].seq };
      };
      let found = readAllowed();
      if (!found && wait > 0 && !draining) {
        await new Promise(resolve => {
          const release = () => {
            clearTimeout(t);
            waWaiters.delete(release);
            req.off('close', release);
            resolve();
          };
          const t = setTimeout(release, wait * 1000);
          waWaiters.add(release);
          req.on('close', release);
        });
        requireBusiness(req);
        if (draining) return sendJson(res, 200, { events: [], last: waEventSeq });
        found = readAllowed();
      }
      return sendJson(res, 200, found || { events: [], last: Math.max(after, waEventSeq) });
    }

    if (req.method === 'POST' && waSub === '/send') {
      const body = await readJsonBody(req);
      const account = cleanStr(body.account || '', 40);
      const to = cleanStr(body.to || '', 120);
      const text = cleanStr(body.text || '', 4000);
      if (!to || !text) throw problem('invalid-request');

      let cuid = resolveCuidByWaTarget(account, to);
      if (!cuid) {
        const p = normalizePhone(to).e164;
        if (!p) throw problem('invalid-request');
        cuid = store.upsertCustomer({ name: p, phone: p, ownerUserId: user.username, actorUserId: user.username }).cuid;
      }
      if (!router.canUserAccessCustomer(user, cuid, 'message')) throw problem('forbidden');
      assertSlotSendAllowed(user, cuid, account);

      try {
        const out = await bridge.sendWhatsAppMessage({
          cuid,
          text,
          quotedMessageId: cleanStr(body.quotedMessageId || '', 160),
          requestId: cleanStr(body.requestId || '', 80),
          actorUserId: user.username,
          preferredSlotId: account,
        });
        return sendJson(res, 200, {
          messageId: out.message.externalMsgId || out.message.id,
          timestamp: Date.parse(out.message.sentAt) || now(),
          slotId: out.slotId,
          isColdOutreach: out.isColdOutreach,
        });
      } catch (err) {
        if (err.code === 'cold-outreach-quota-exceeded') return sendJson(res, 429, { error: 'rate-limited' });
        if (['slot-offline', 'slot-unavailable', 'slot-dead', 'slot-paused', 'no-available-slot-in-pool'].includes(err.code)) {
          return sendJson(res, 409, { error: 'not-connected', reason: err.code });
        }
        throw err;
      }
    }

    if (req.method === 'POST' && waSub === '/send-file') {
      const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (ct !== 'application/octet-stream') { req.resume(); throw problem('invalid-request'); }
      const buf = await readRawBuffer(req, MAX_UPLOAD_BODY);
      const nl = buf.subarray(0, 4096).indexOf(10);
      if (nl < 2) throw problem('invalid-request');
      let details = null;
      try { details = JSON.parse(buf.subarray(0, nl).toString('utf8')); } catch {}
      if (!details || typeof details !== 'object') throw problem('invalid-request');
      const account = cleanStr(details.account || '', 40);
      const to = cleanStr(details.to || '', 120);
      let cuid = resolveCuidByWaTarget(account, to);
      if (!cuid) {
        const p = normalizePhone(to).e164;
        if (!p) throw problem('invalid-request');
        cuid = store.upsertCustomer({ name: p, phone: p, ownerUserId: user.username, actorUserId: user.username }).cuid;
      }
      if (!router.canUserAccessCustomer(user, cuid, 'message')) throw problem('forbidden');
      assertSlotSendAllowed(user, cuid, account);

      try {
        const out = await bridge.sendWhatsAppFile({
          cuid,
          bytes: buf.subarray(nl + 1),
          mime: cleanStr(details.type || '', 100),
          filename: cleanStr(details.name || '', 140),
          caption: cleanStr(details.caption || '', 1000),
          requestId: cleanStr(details.requestId || '', 80),
          actorUserId: user.username,
          preferredSlotId: account,
        });
        return sendJson(res, 200, {
          messageId: out.message.externalMsgId || out.message.id,
          timestamp: Date.parse(out.message.sentAt) || now(),
          type: out.message.media?.mediaType || 'document',
          ...(out.message.media?.name ? { file: out.message.media.name } : {}),
        });
      } catch (err) {
        if (err.code === 'cold-outreach-quota-exceeded') return sendJson(res, 429, { error: 'rate-limited' });
        if (['slot-offline', 'slot-unavailable', 'slot-dead', 'slot-paused', 'no-available-slot-in-pool'].includes(err.code)) {
          return sendJson(res, 409, { error: 'not-connected', reason: err.code });
        }
        throw err;
      }
    }

    if (req.method === 'GET' && waSub === '/media') {
      const account = cleanStr(url.searchParams.get('account') || '', 60);
      const id = cleanStr(url.searchParams.get('id') || '', 160);
      const msg = findMessageByCompatParams(account, id);
      if (!msg) return sendJson(res, 404, { error: 'media-unavailable' });
      if (!router.canUserAccessCustomer(user, msg.cuid, 'view')) throw problem('forbidden');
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
      res.end(found.bytes);
      return true;
    }

    if (req.method === 'GET' && waSub === '/avatar') {
      const account = cleanStr(url.searchParams.get('account') || '', 60);
      const chat = cleanStr(url.searchParams.get('chat') || '', 120);
      const cuid = resolveCuidByWaTarget(account, chat);
      if (!cuid || !router.canUserAccessCustomer(user, cuid, 'view')) {
        res.writeHead(204, { ...SEC_HEADERS, 'Cache-Control': 'private, max-age=600' });
        res.end();
        return true;
      }
      const pic = await bridge.fetchCustomerAvatar({ cuid });
      if (!pic?.bytes) {
        res.writeHead(204, { ...SEC_HEADERS, 'Cache-Control': 'private, max-age=600' });
        res.end();
        return true;
      }
      res.writeHead(200, {
        'Content-Type': pic.mime,
        'Content-Length': pic.bytes.length,
        'Content-Security-Policy': "sandbox; default-src 'none'",
        'Cache-Control': 'private, max-age=3600',
        ...SEC_HEADERS,
      });
      res.end(pic.bytes);
      return true;
    }

    if (req.method === 'POST' && waSub === '/transcribe') {
      const body = await readJsonBody(req);
      const msg = findMessageByCompatParams(body.account, body.id);
      if (!msg) return sendJson(res, 404, { error: 'media-unavailable' });
      if (!router.canUserAccessCustomer(user, msg.cuid, 'view')) throw problem('forbidden');
      const out = await bridge.transcribeMessageAudio({ message: msg });
      return sendJson(res, 200, { text: out.text });
    }

    if (req.method === 'POST' && waSub === '/react') {
      const body = await readJsonBody(req);
      const msg = findMessageByCompatParams(body.account, body.id);
      if (!msg) return sendJson(res, 404, { error: 'media-unavailable' });
      if (!router.canUserAccessCustomer(user, msg.cuid, 'message')) throw problem('forbidden');
      const out = await bridge.reactWhatsAppMessage({ cuid: msg.cuid, message: msg, emoji: body.emoji || '', actorUserId: user.username });
      return sendJson(res, 200, { ok: true, emoji: out.emoji });
    }

    if (req.method === 'POST' && waSub === '/check-number') {
      const body = await readJsonBody(req);
      const numDigits = digitsOnly(body.number || '');
      if (numDigits.length < 7 || numDigits.length > 15) throw problem('invalid-request');
      // Pick healthiest active online slot (prefer user's authorized slot; NEVER a warming/lijun slot!)
      const slots = router.listSlots({ includeDead: false });
      const activeSlot = slots.find(s => s.slotId === body.account && s.lifecycleStage === 'active' && s.connectionState === 'online' && (!perms || !perms.hasExplicitDeny(user, `wa.slot.${s.slotId}.view`)))
        || (perms && slots.find(s => s.lifecycleStage === 'active' && s.connectionState === 'online' && perms.can(user, `wa.slot.${s.slotId}.view`)))
        || slots.find(s => s.lifecycleStage === 'active' && s.connectionState === 'online');
      if (!activeSlot) return sendJson(res, 409, { error: 'not-connected' });
      const ans = await proxySlotAction(activeSlot.slotId, '', 'GET', `/contacts/check/${numDigits}`);
      if (ans.status !== 200) return sendJson(res, ans.status === 409 ? 409 : 502, { error: ans.status === 409 ? 'not-connected' : 'gateway-failed' });
      const exists = Boolean(ans.body?.exists);
      const whatsappId = exists && typeof ans.body?.whatsappId === 'string' ? ans.body.whatsappId : null;
      return sendJson(res, 200, {
        ok: true,
        exists,
        whatsappId,
        name: '',
        isBusiness: false,
        avatarUrl: exists && whatsappId ? `/api/v2/compat/wa/avatar?account=${encodeURIComponent(activeSlot.slotId)}&chat=${encodeURIComponent(whatsappId)}` : '',
      });
    }

    if (req.method === 'GET' && waSub === '/pins') {
      return sendJson(res, 200, { ok: true, accounts: {} });
    }

    if (req.method === 'POST' && waSub === '/sync') {
      await bridge.refreshAllLiveSlots({ force: true }).catch(() => {});
      return sendJson(res, 200, { ok: true, started: true });
    }

    if (req.method === 'POST' && waSub === '/pin') {
      const body = await readJsonBody(req);
      const cuid = resolveCuidByWaTarget(body.account, body.chat);
      if (cuid && router.canUserAccessCustomer(user, cuid, 'view')) {
        store.setUserCustomerPrefs(user.username, cuid, { pinned: Boolean(body.pin) });
      }
      return sendJson(res, 200, { ok: true, pin: Boolean(body.pin), synced: true });
    }

    if (req.method === 'POST' && waSub === '/message/edit') {
      const body = await readJsonBody(req);
      const msg = findMessageByCompatParams(body.account, body.id);
      if (!msg || !router.canUserAccessCustomer(user, msg.cuid, 'message')) throw problem('forbidden');
      const nextText = cleanStr(body.text || '', 4000);
      if (!nextText) throw problem('invalid-request');
      const ans = await proxySlotAction(msg.slotId, body.chat || msg.media?.waChat || '', 'POST', '/messages/edit', {
        chatId: body.chat || msg.media?.waChat,
        messageId: msg.externalMsgId || body.id,
        body: nextText,
      });
      if (ans.status >= 200 && ans.status < 300) {
        store.updateMessageEditOrRevoke(msg.slotId, msg.externalMsgId || body.id, { bodyText: nextText });
        return sendJson(res, 200, { ok: true, text: nextText });
      }
      return sendJson(res, ans.status === 409 ? 409 : 502, { error: ans.status === 409 ? 'not-connected' : 'gateway-failed' });
    }

    if (req.method === 'POST' && waSub === '/message/delete') {
      const body = await readJsonBody(req);
      const msg = findMessageByCompatParams(body.account, body.id);
      if (!msg || !router.canUserAccessCustomer(user, msg.cuid, 'message')) throw problem('forbidden');
      const ans = await proxySlotAction(msg.slotId, body.chat || msg.media?.waChat || '', 'POST', '/messages/delete', {
        chatId: body.chat || msg.media?.waChat,
        messageId: msg.externalMsgId || body.id,
        forEveryone: Boolean(body.forEveryone),
      });
      if (ans.status >= 200 && ans.status < 300) {
        if (body.forEveryone) store.updateMessageEditOrRevoke(msg.slotId, msg.externalMsgId || body.id, { revoked: true });
        return sendJson(res, 200, { ok: true, forEveryone: Boolean(body.forEveryone) });
      }
      return sendJson(res, ans.status === 409 ? 409 : 502, { error: ans.status === 409 ? 'not-connected' : 'gateway-failed' });
    }

    if (req.method === 'POST' && waSub === '/message/star') {
      const body = await readJsonBody(req);
      const msg = findMessageByCompatParams(body.account, body.id);
      if (!msg || !router.canUserAccessCustomer(user, msg.cuid, 'view')) throw problem('forbidden');
      const star = Boolean(body.star);
      const ans = await proxySlotAction(msg.slotId, body.chat || msg.media?.waChat || '', 'POST', '/messages/star', {
        chatId: body.chat || msg.media?.waChat,
        messageId: msg.externalMsgId || body.id,
        star,
      }).catch(() => ({ status: 502 }));
      store.updateMessageMeta(msg.id, { starred: star });
      if (ans.status >= 200 && ans.status < 300) return sendJson(res, 200, { ok: true, star });
      return sendJson(res, 200, { ok: true, star, localOnly: true });
    }

    if (req.method === 'POST' && waSub === '/message/pin') {
      const body = await readJsonBody(req);
      const msg = findMessageByCompatParams(body.account, body.id);
      if (!msg || !router.canUserAccessCustomer(user, msg.cuid, 'view')) throw problem('forbidden');
      const durationSeconds = body.durationSeconds === undefined ? 604800 : Number(body.durationSeconds);
      const waDurationSeconds = durationSeconds === 0 ? 2592000 : durationSeconds;
      const ans = await proxySlotAction(msg.slotId, body.chat || msg.media?.waChat || '', 'POST', '/messages/pin', {
        chatId: body.chat || msg.media?.waChat,
        messageId: msg.externalMsgId || body.id,
        durationSeconds: waDurationSeconds,
      }).catch(() => ({ status: 502 }));
      const synced = ans.status >= 200 && ans.status < 300;
      const ts = now();
      store.updateMessageMeta(msg.id, {
        pinnedAt: ts,
        pinUntil: durationSeconds === 0 ? false : ts + durationSeconds * 1000,
        pinSynced: synced,
        pinPermanent: durationSeconds === 0,
      });
      return sendJson(res, 200, { ok: true, durationSeconds, waDurationSeconds, permanent: durationSeconds === 0, synced });
    }

    if (req.method === 'POST' && waSub === '/message/unpin') {
      const body = await readJsonBody(req);
      const msg = findMessageByCompatParams(body.account, body.id);
      if (!msg || !router.canUserAccessCustomer(user, msg.cuid, 'view')) throw problem('forbidden');
      await proxySlotAction(msg.slotId, body.chat || msg.media?.waChat || '', 'POST', '/messages/unpin', {
        chatId: body.chat || msg.media?.waChat,
        messageId: msg.externalMsgId || body.id,
      }).catch(() => {});
      store.updateMessageMeta(msg.id, { pinnedAt: false, pinUntil: false, pinSynced: false, pinPermanent: false });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && waSub === '/contact/block') {
      const body = await readJsonBody(req);
      const slotId = cleanStr(body.account || '', 40);
      const chat = cleanStr(body.chat || '', 120);
      const block = Boolean(body.block);
      if (!slotId || !chat) throw problem('invalid-request');
      const cuid = resolveCuidByWaTarget(slotId, chat);
      if (cuid && !router.canUserAccessCustomer(user, cuid, 'edit')) throw problem('forbidden');
      const ans = await proxySlotAction(slotId, chat, 'POST', `/contacts/${encodeURIComponent(chat)}/${block ? 'block' : 'unblock'}`).catch(() => ({ status: 502 }));
      if (cuid) store.patchCustomerGlobal(cuid, { extra: { blocked: block } }, user.username);
      if (ans.status >= 200 && ans.status < 300) return sendJson(res, 200, { ok: true, block });
      return sendJson(res, ans.status === 409 ? 409 : 502, { error: ans.status === 409 ? 'not-connected' : 'gateway-failed' });
    }

    if (req.method === 'POST' && waSub === '/forward') {
      const body = await readJsonBody(req);
      const slotId = cleanStr(body.account || '', 40);
      const fromChat = cleanStr(body.fromChat || '', 120);
      const ids = Array.isArray(body.ids) ? body.ids : [];
      const toChats = Array.isArray(body.toChats) ? body.toChats : [];
      if (!slotId || !fromChat || !ids.length || !toChats.length) throw problem('invalid-request');
      const results = [];
      for (const toChat of toChats) {
        let okCount = 0;
        for (const mid of ids) {
          const ans = await proxySlotAction(slotId, fromChat, 'POST', '/messages/forward', { fromChatId: fromChat, toChatId: toChat, messageId: mid });
          if (ans.status >= 200 && ans.status < 300) okCount += 1;
        }
        results.push({ chat: toChat, ok: okCount > 0, sent: okCount, total: ids.length });
      }
      return sendJson(res, 200, { ok: results.some(r => r.ok), results });
    }

    if (req.method === 'GET' && waSub === '/labels') {
      const acc = cleanStr(url.searchParams.get('account') || '', 40);
      if (acc) {
        try {
          const ans = await proxySlotAction(acc, '', 'GET', '/labels');
          if (ans.status === 200 && Array.isArray(ans.body)) return sendJson(res, 200, { ok: true, labels: ans.body });
        } catch {}
      }
      return sendJson(res, 200, { ok: true, labels: [] });
    }

    // ---- Permission-node gated OpenWA QR Code Linking & Unlinking (wa.slot.<slotId>.manage) ----
    const resolveManagedSlot = rawAcc => {
      const reqId = cleanStr(rawAcc || '', 60).toLowerCase();
      const allSlots = router.listSlots({ includeDead: false });
      let slot = allSlots.find(s => s.slotId === reqId);
      if (!slot) {
        // Frontend "扫码绑定" generates a fresh id like `a...` — map to the user's own manageable slot!
        slot = allSlots.find(s => s.slotId === user.username && (!perms || perms.can(user, `wa.slot.${s.slotId}.manage`)))
          || (perms && allSlots.find(s => perms.can(user, `wa.slot.${s.slotId}.manage`) && s.connectionState !== 'online'))
          || (perms && allSlots.find(s => perms.can(user, `wa.slot.${s.slotId}.manage`)));
      }
      if (!slot) throw problem('forbidden');
      if (perms && !perms.can(user, `wa.slot.${slot.slotId}.manage`)) throw problem('forbidden');
      return slot;
    };

    const ensureV2MasterWebhook = async (env, slotId, sessionId) => {
      if (!env.hookSecret) return;
      const hookUrl = `http://wa-scrm-master:8080/api/v2/wa/hook/${slotId}`;
      const curRes = await fetch(`${env.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/webhooks`, {
        headers: { 'X-API-Key': env.apiKey },
        signal: AbortSignal.timeout(8000),
      }).catch(() => null);
      const hooks = curRes?.status === 200 ? await curRes.json().catch(() => []) : [];
      if (Array.isArray(hooks) && hooks.some(h => h?.url === hookUrl)) return;
      await fetch(`${env.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/webhooks`, {
        method: 'POST',
        headers: { 'X-API-Key': env.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: hookUrl, secret: env.hookSecret, events: V2_HOOK_EVENTS }),
        signal: AbortSignal.timeout(8000),
      }).catch(() => {});
    };

    const buildQrLinkView = async (env, slot, session, accountLabel) => {
      const st = String(session?.status || '').toLowerCase();
      if (st === 'ready') {
        const phoneDigits = digitsOnly(session.phone || '');
        const phoneE164 = phoneDigits ? '+' + phoneDigits : slot.phoneE164;
        if (slot.connectionState !== 'online' || (phoneE164 && phoneE164 !== slot.phoneE164)) {
          router.updateSlotConfig(slot.slotId, { connectionState: 'online', ...(phoneE164 ? { phoneE164 } : {}) }, user.username);
        }
        await ensureV2MasterWebhook(env, slot.slotId, session.id);
        return { account: accountLabel, slotId: slot.slotId, state: 'online', phone: phoneDigits, name: session.name || slot.displayName || slot.slotId, error: '' };
      }
      if (st === 'qr_ready') {
        const qrRes = await fetch(`${env.baseUrl}/api/sessions/${encodeURIComponent(session.id)}/qr`, {
          headers: { 'X-API-Key': env.apiKey },
          signal: AbortSignal.timeout(8000),
        }).catch(() => null);
        const qrBody = qrRes?.status === 200 ? await qrRes.json().catch(() => ({})) : {};
        return { account: accountLabel, slotId: slot.slotId, state: 'scan', qr: qrBody?.qr || qrBody?.dataUrl || '', phone: '', name: '', error: '' };
      }
      if (st === 'authenticated') {
        return { account: accountLabel, slotId: slot.slotId, state: 'verifying', qr: '', phone: '', name: '', error: '' };
      }
      if (st === 'starting' || st === 'initializing' || st === 'created') {
        return { account: accountLabel, slotId: slot.slotId, state: 'starting', qr: '', phone: '', name: '', error: '' };
      }
      return { account: accountLabel, slotId: slot.slotId, state: 'attention', qr: '', phone: '', name: '', error: session?.error || '连接中断，请点击重试。' };
    };

    if (req.method === 'POST' && waSub === '/link') {
      const body = await readJsonBody(req);
      const slot = resolveManagedSlot(body.account);
      const env = readOpenwaEnv(dir, slot.slotId);
      if (!env) return sendJson(res, 502, { error: 'gateway-failed' });
      const listRes = await fetch(`${env.baseUrl}/api/sessions`, { headers: { 'X-API-Key': env.apiKey }, signal: AbortSignal.timeout(10000) });
      if (listRes.status !== 200) return sendJson(res, 502, { error: 'gateway-failed' });
      const sessions = await listRes.json().catch(() => []);
      let session = Array.isArray(sessions) ? (sessions.find(s => s.status !== 'ready') || sessions[0]) : null;
      if (!session) {
        const cr = await fetch(`${env.baseUrl}/api/sessions`, {
          method: 'POST',
          headers: { 'X-API-Key': env.apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: slot.slotId }),
          signal: AbortSignal.timeout(15000),
        });
        if (cr.status !== 200 && cr.status !== 201) return sendJson(res, 502, { error: 'gateway-failed' });
        session = await cr.json();
      }
      await ensureV2MasterWebhook(env, slot.slotId, session.id);
      if (body.fresh === true && session.status === 'qr_ready') {
        await fetch(`${env.baseUrl}/api/sessions/${encodeURIComponent(session.id)}/stop`, { method: 'POST', headers: { 'X-API-Key': env.apiKey }, signal: AbortSignal.timeout(10000) }).catch(() => {});
        const cur = await fetch(`${env.baseUrl}/api/sessions/${encodeURIComponent(session.id)}`, { headers: { 'X-API-Key': env.apiKey }, signal: AbortSignal.timeout(10000) });
        if (cur.status === 200) session = await cur.json();
      }
      if (['created', 'disconnected', 'stopped', 'failed'].includes(String(session.status || '').toLowerCase())) {
        const st = await fetch(`${env.baseUrl}/api/sessions/${encodeURIComponent(session.id)}/start`, { method: 'POST', headers: { 'X-API-Key': env.apiKey }, signal: AbortSignal.timeout(15000) });
        if (st.status === 200 || st.status === 201) session = await st.json();
      }
      const view = await buildQrLinkView(env, slot, session, cleanStr(body.account || slot.slotId, 60));
      return sendJson(res, 200, view);
    }

    if (req.method === 'GET' && waSub === '/link') {
      const reqAcc = url.searchParams.get('account') || '';
      const slot = resolveManagedSlot(reqAcc);
      const env = readOpenwaEnv(dir, slot.slotId);
      if (!env) return sendJson(res, 502, { error: 'gateway-failed' });
      const listRes = await fetch(`${env.baseUrl}/api/sessions`, { headers: { 'X-API-Key': env.apiKey }, signal: AbortSignal.timeout(10000) });
      if (listRes.status !== 200) return sendJson(res, 502, { error: 'gateway-failed' });
      const sessions = await listRes.json().catch(() => []);
      const session = Array.isArray(sessions) ? (sessions.find(s => s.status === 'ready') || sessions[0]) : null;
      if (!session) return sendJson(res, 404, { error: 'unknown-account' });
      const view = await buildQrLinkView(env, slot, session, cleanStr(reqAcc || slot.slotId, 60));
      return sendJson(res, 200, view);
    }

    if (req.method === 'POST' && waSub === '/link/stop') {
      const body = await readJsonBody(req).catch(() => ({}));
      try {
        const slot = resolveManagedSlot(body.account);
        const env = readOpenwaEnv(dir, slot.slotId);
        if (env) {
          const listRes = await fetch(`${env.baseUrl}/api/sessions`, { headers: { 'X-API-Key': env.apiKey }, signal: AbortSignal.timeout(8000) });
          const sessions = listRes.status === 200 ? await listRes.json().catch(() => []) : [];
          for (const s of Array.isArray(sessions) ? sessions : []) {
            if (s.status === 'qr_ready' || s.status === 'starting') {
              await fetch(`${env.baseUrl}/api/sessions/${encodeURIComponent(s.id)}/stop`, { method: 'POST', headers: { 'X-API-Key': env.apiKey }, signal: AbortSignal.timeout(8000) }).catch(() => {});
            }
          }
        }
      } catch {}
      return sendJson(res, 200, { ok: true, stopped: true });
    }

    if (req.method === 'POST' && waSub === '/unlink') {
      const body = await readJsonBody(req);
      const slot = resolveManagedSlot(body.account);
      const env = readOpenwaEnv(dir, slot.slotId);
      if (!env) return sendJson(res, 502, { error: 'gateway-failed' });
      const listRes = await fetch(`${env.baseUrl}/api/sessions`, { headers: { 'X-API-Key': env.apiKey }, signal: AbortSignal.timeout(10000) });
      const sessions = listRes.status === 200 ? await listRes.json().catch(() => []) : [];
      for (const s of Array.isArray(sessions) ? sessions : []) {
        await fetch(`${env.baseUrl}/api/sessions/${encodeURIComponent(s.id)}/logout`, { method: 'POST', headers: { 'X-API-Key': env.apiKey }, signal: AbortSignal.timeout(10000) }).catch(() => {});
        await fetch(`${env.baseUrl}/api/sessions/${encodeURIComponent(s.id)}`, { method: 'DELETE', headers: { 'X-API-Key': env.apiKey }, signal: AbortSignal.timeout(10000) }).catch(() => {});
      }
      router.updateSlotConfig(slot.slotId, { connectionState: 'offline', phoneE164: '' }, user.username);
      bumpUserVersion(null);
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { error: 'not-found' });
  }

  async function handleSiteCompat(req, res, targetSiteId, subPath, url) {
    const user = requireBusiness(req);
    const isMgr = user.role === 'admin' || user.role === 'supervisor';
    if (!isMgr && user.username !== targetSiteId) throw problem('forbidden');
    // Supervisors read sub-site views strictly read-only (matching V1 invariant)
    if (isMgr && req.method !== 'GET' && user.username !== targetSiteId) throw problem('forbidden');
    const virtualUser = { username: targetSiteId, name: targetSiteId, role: 'agent' };

    if (subPath === '/data' && req.method === 'GET') {
      const sinceRaw = url.searchParams.get('since');
      if (sinceRaw !== null && sinceRaw !== '') {
        const since = Number(sinceRaw);
        const curVer = getUserVersion(targetSiteId);
        if (Number.isInteger(since) && since === curVer) {
          return sendJson(res, 200, { version: curVer, delta: true, changed: {}, removed: [] });
        }
        return sendJson(res, 200, { ...buildCompatDocument(virtualUser), delta: false });
      }
      const doc = buildCompatDocument(virtualUser);
      const fieldsParam = url.searchParams.get('fields');
      if (fieldsParam) {
        const want = fieldsParam.split(',').map(s => s.trim()).filter(Boolean);
        const slim = {};
        for (const f of want) if (Object.hasOwn(doc.data, f)) slim[f] = doc.data[f];
        return sendJson(res, 200, { version: doc.version, data: slim });
      }
      return sendJson(res, 200, doc);
    }

    if (subPath === '/wa/status' && req.method === 'GET') {
      const slots = router.listSlots({ includeDead: false });
      const slot = slots.find(s => s.slotId === targetSiteId);
      // Omit unlinked (never-bound) slots so supervisor effectiveWaStatus accurately classifies them as 'unlinked' instead of false-alarm 'reconnect'.
      const shown = (slot ? [slot] : slots).filter(s => s.connectionState === 'online' || Boolean(s.phoneE164));
      return sendJson(res, 200, {
        configured: true,
        reachable: true,
        v2Pooled: true,
        accounts: shown.map(s => ({
          account: s.slotId,
          state: s.connectionState === 'online' ? 'online' : 'offline',
          phone: digitsOnly(s.phoneE164),
          name: s.displayName || s.slotId,
          error: '',
          restricted: s.lifecycleStage === 'warming' && s.dailyColdLimit === 0,
        })),
      });
    }

    if (subPath.startsWith('/wa/')) {
      return handle(req, res, '/compat' + subPath, url);
    }
    return sendJson(res, 404, { error: 'not-found' });
  }

  // ---- Pure-V2 live read-only supervisor & tech projections (reads live crm.db instead of frozen V1 site-*.db!) ----
  const lastRealMsg = list => {
    if (!Array.isArray(list)) return null;
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m && m.type !== 'handoff' && m.side !== 'sys') return m;
    }
    return null;
  };
  const slotWaStatus = slotId => {
    const slot = router.listSlots({ includeDead: false }).find(s => s.slotId === slotId);
    if (!slot) return 'unlinked';
    if (slot.connectionState === 'online') return 'online';
    if (slot.phoneE164) return 'reconnect';
    return 'unlinked';
  };
  const sharedReadMaster = keys => {
    try { return site?.data?.read ? site.data.read(keys) : { version: 0, data: {} }; } catch { return { version: 0, data: {} }; }
  };

  // Fast bulk SQL snapshot loader for Pure-V2 supervisor overview & directory (7 bulk queries total instead of N+1 per customer!)
  function loadPureV2BulkSnapshot(dayStartIso) {
    const custRows = store.db.prepare('SELECT * FROM customers WHERE owner_user_id IS NOT NULL').all();
    const custById = new Map();
    const cuidsByAgent = new Map(); // agentId -> Set<cuid>
    const addAgentCuid = (uid, cuid) => {
      if (!uid || !cuid) return;
      let set = cuidsByAgent.get(uid);
      if (!set) { set = new Set(); cuidsByAgent.set(uid, set); }
      set.add(cuid);
    };
    for (const r of custRows) {
      const c = store.hydrateCustomer(r);
      custById.set(c.cuid, c);
      addAgentCuid(c.ownerUserId, c.cuid);
    }
    for (const p of store.db.prepare('SELECT cuid, user_id FROM customer_permissions WHERE can_view = 1').all()) {
      if (custById.has(p.cuid)) addAgentCuid(p.user_id, p.cuid);
    }
    const prefsByUserCuid = new Map();
    for (const r of store.db.prepare('SELECT * FROM user_customer_prefs').all()) {
      prefsByUserCuid.set(`${r.user_id}\n${r.cuid}`, store.hydratePrefs(r));
    }
    const routesByCuid = new Map();
    for (const r of store.db.prepare("SELECT cuid, slot_id, is_primary, updated_at FROM customer_wa_routes WHERE status = 'active' ORDER BY is_primary DESC, updated_at DESC").all()) {
      let arr = routesByCuid.get(r.cuid);
      if (!arr) { arr = []; routesByCuid.set(r.cuid, arr); }
      arr.push(r.slot_id);
    }
    const pendingFollowupsByCuid = new Map();
    for (const r of store.db.prepare("SELECT id, cuid, owner_user_id, due_at, note, data_json FROM followups WHERE status = 'open'").all()) {
      let arr = pendingFollowupsByCuid.get(r.cuid);
      if (!arr) { arr = []; pendingFollowupsByCuid.set(r.cuid, arr); }
      arr.push({ id: r.id, customer: r.cuid, owner: r.owner_user_id, due: r.due_at || '', note: r.note || '', done: false });
    }
    // Latest real message (in/out) per customer chronologically in ONE SQL pass!
    const lastMsgByCuid = new Map();
    for (const m of store.db.prepare(`
      SELECT cuid, direction, body_text, media_json, sent_at FROM (
        SELECT cuid, direction, body_text, media_json, sent_at,
               ROW_NUMBER() OVER (PARTITION BY cuid ORDER BY sent_at DESC, rowid DESC) AS rn
        FROM channel_messages
        WHERE direction IN ('in', 'out')
      ) WHERE rn = 1
    `).all()) {
      const md = safeJsonParse(m.media_json, {});
      if (md?.revoked || md?.mediaType === 'handoff') continue;
      lastMsgByCuid.set(m.cuid, {
        side: m.direction === 'out' ? 'out' : 'in',
        text: m.body_text || (md?.mediaType ? `[${md.mediaType}]` : ''),
        at: Date.parse(m.sent_at) || 0,
      });
    }
    // Today's messages in ONE tiny indexed query!
    const todayStatsByCuid = new Map();
    if (dayStartIso) {
      for (const m of store.db.prepare(`
        SELECT cuid, direction, sender_user_id, media_json
        FROM channel_messages
        WHERE sent_at >= ? AND direction IN ('in', 'out')
      `).all(dayStartIso)) {
        const md = safeJsonParse(m.media_json, {});
        if (md?.revoked || md?.mediaType === 'handoff') continue;
        let st = todayStatsByCuid.get(m.cuid);
        if (!st) { st = { inCount: 0, outCount: 0, webCount: 0 }; todayStatsByCuid.set(m.cuid, st); }
        if (m.direction === 'in') st.inCount += 1;
        else {
          st.outCount += 1;
          if (m.sender_user_id && m.sender_user_id !== 'wa_phone_sync') st.webCount += 1;
        }
      }
    }
    return { custById, cuidsByAgent, prefsByUserCuid, routesByCuid, pendingFollowupsByCuid, lastMsgByCuid, todayStatsByCuid };
  }

  async function buildPureV2SitesOverview({ workspaces = null, tzOffset } = {}) {
    const t = now();
    const cacheKey = `${tzOffset ?? 'local'}`;
    const cached = pureOverviewCache.get(cacheKey);
    if (cached && t - cached.at >= 0 && t - cached.at < PURE_CACHE_MS) return cached.value;

    const todayLocal = lcLocalDateStr(t, tzOffset);
    const dayStartMs = lcTaskStartMs(todayLocal, tzOffset);
    const dayStartIso = new Date(dayStartMs).toISOString();
    const grouped = new Map();
    const allUsers = site?.auth?.listUsers ? site.auth.listUsers() : [];
    for (const account of allUsers) {
      if (account.role !== 'agent' || !account.site) continue;
      if (!grouped.has(account.site)) grouped.set(account.site, []);
      grouped.get(account.site).push({ username: account.username, name: account.name, disabled: account.disabled });
    }
    const [made, snap] = await Promise.all([
      workspaces ? workspaces.list().catch(() => null) : Promise.resolve(null),
      Promise.resolve(loadPureV2BulkSnapshot(dayStartIso)),
    ]);
    const sortMs = due => { const ms = lcTaskStartMs(due, tzOffset); return Number.isFinite(ms) ? ms : Infinity; };

    const sites = [...grouped].sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, employees]) => {
      const active = employees.filter(e => !e.disabled);
      const shown = active.length ? active : employees;
      const ws = made ? (made.sites.find(entry => entry.id === id)?.state || 'missing') : null;
      const cuidSet = snap.cuidsByAgent.get(id) || new Set();

      let overdueTasks = 0, todayDueTasks = 0;
      let todayNewCustomers = 0, convertedCount = 0, abandonedCount = 0, migratedCount = 0;
      let awaitingReplyCount = 0, awaitingOver30mCount = 0, awaitingOver4hCount = 0;
      let todayInMessages = 0, todayOutMessages = 0, todayWebSentCount = 0, lastActiveAt = 0;

      for (const cuid of cuidSet) {
        const c = snap.custById.get(cuid);
        if (!c) continue;
        const cEx = c.extra && typeof c.extra === 'object' ? c.extra : {};
        if (c.customerStatus === 'converted') convertedCount += 1;
        else if (c.customerStatus === 'abandoned') abandonedCount += 1;
        if (cEx.migratedFrom) migratedCount += 1;
        if (c.createdAt) {
          const cMs = Date.parse(c.createdAt);
          if (Number.isFinite(cMs) && lcLocalDateStr(cMs, tzOffset) === todayLocal) todayNewCustomers += 1;
        }
        const last = snap.lastMsgByCuid.get(cuid) || null;
        const cLastAt = last?.at || Date.parse(c.lastActivityAt) || Date.parse(c.createdAt) || 0;
        if (Number.isFinite(cLastAt) && cLastAt > lastActiveAt) lastActiveAt = cLastAt;

        const todaySt = snap.todayStatsByCuid.get(cuid);
        if (todaySt) {
          todayInMessages += todaySt.inCount;
          todayOutMessages += todaySt.outCount;
          todayWebSentCount += todaySt.webCount;
        }

        const cTasks = (snap.pendingFollowupsByCuid.get(cuid) || []).filter(tk => !tk.owner || tk.owner === id);
        if (cTasks.length > 1) cTasks.sort((a, b) => sortMs(a.due) - sortMs(b.due));
        for (const tk of cTasks) {
          if (lcTaskIsOverdue(tk.due, t, tzOffset)) overdueTasks += 1;
          else if (lcTaskIsToday(tk.due, t, tzOffset)) todayDueTasks += 1;
        }

        if (c.engagement === 'closed' || !last || last.side !== 'in') continue;
        const ackAt = Number(cEx.ackAt) || 0;
        if (ackAt > 0 && cLastAt > 0 && cLastAt <= ackAt) continue;
        if (lcAwaitingTaskSuppressed(cTasks[0] || null, cLastAt, t, tzOffset)) continue;
        awaitingReplyCount += 1;
        if (cLastAt > 0) {
          const waitMs = t - cLastAt;
          if (waitMs >= 30 * 60000) awaitingOver30mCount += 1;
          if (waitMs >= 4 * 3600000) awaitingOver4hCount += 1;
        }
      }

      const pl = store.getCompatKv(id, 'priceList');
      const aiObj = store.getCompatKv(id, 'ai') || readLegacySiteAi(id);
      return {
        siteId: id,
        agentName: shown.map(e => e.name + (e.disabled ? '（已停用）' : '')).join('、'),
        employees,
        disabled: active.length === 0,
        ...(ws ? { workspaceState: ws } : {}),
        waStatus: slotWaStatus(id),
        totalCustomers: cuidSet.size,
        todayNewCustomers,
        awaitingReplyCount,
        awaitingOver30mCount,
        awaitingOver4hCount,
        todayDueTasks,
        overdueTasks,
        todayInMessages,
        todayOutMessages,
        todayWebSentCount,
        convertedCount,
        abandonedCount,
        migratedCount,
        lastActiveAt,
        priceListSummary: pl && Array.isArray(pl.rows) && pl.rows.length ? { file: String(pl.file || ''), rows: pl.rows.length, currency: String(pl.currency || '') } : null,
        personasSummary: aiObj && Array.isArray(aiObj.personas) && aiObj.personas.length ? { count: aiObj.personas.length, names: aiObj.personas.slice(0, 5).map(p => String(p?.name || '')).filter(Boolean) } : null,
        snapshotError: false,
      };
    });
    const out = { sites, ...(workspaces ? { provisioned: true } : {}) };
    pureOverviewCache.set(cacheKey, { at: t, value: out });
    return out;
  }

  function buildPureV2SitesCustomers({ tzOffset } = {}) {
    const t = now();
    const cacheKey = `${tzOffset ?? 'local'}`;
    const cached = pureCustomersCache.get(cacheKey);
    if (cached && t - cached.at >= 0 && t - cached.at < PURE_CACHE_MS) return cached.value;

    const sharedTags = new Map();
    const sh = sharedReadMaster(['sharedTagGroups']);
    for (const g of Array.isArray(sh?.data?.sharedTagGroups) ? sh.data.sharedTagGroups : []) {
      for (const tg of Array.isArray(g?.tags) ? g.tags : []) {
        if (tg?.id && tg?.name) sharedTags.set(String(tg.id), { id: String(tg.id), name: String(tg.name), color: String(tg.color || 'blue'), team: true });
      }
    }

    const grouped = new Map();
    const allUsers = site?.auth?.listUsers ? site.auth.listUsers() : [];
    for (const account of allUsers) {
      if (account.role !== 'agent' || !account.site) continue;
      if (!grouped.has(account.site)) grouped.set(account.site, []);
      grouped.get(account.site).push({ username: account.username, name: account.name, disabled: account.disabled });
    }

    const snap = loadPureV2BulkSnapshot('');
    const slotNameMap = new Map(router.listSlots({ includeDead: false }).map(s => [s.slotId, s.displayName || s.slotId]));
    const all = [];
    const byPhone = new Map();
    const sortMs = due => { const ms = lcTaskStartMs(due, tzOffset); return Number.isFinite(ms) ? ms : Infinity; };

    for (const [id, employees] of [...grouped].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const active = employees.filter(e => !e.disabled);
      const shown = active.length ? active : employees;
      const agentName = shown.map(e => e.name + (e.disabled ? '（已停用）' : '')).join('、');
      const siteDisabled = active.length === 0;
      const cuidSet = snap.cuidsByAgent.get(id) || new Set();

      const tagMap = new Map();
      for (const tg of store.listUserWorkspaceDefs(id, 'private_tag')) {
        if (tg?.id && tg?.data?.name) tagMap.set(String(tg.id), { id: String(tg.id), name: String(tg.data.name), color: String(tg.data.color || 'slate'), team: false });
      }
      const grpMap = new Map();
      for (const g of store.listUserWorkspaceDefs(id, 'chat_group')) {
        if (g?.id && g?.data?.name) grpMap.set(String(g.id), String(g.data.name));
      }

      for (const cuid of cuidSet) {
        const c = snap.custById.get(cuid);
        if (!c) continue;
        const cEx = c.extra && typeof c.extra === 'object' ? c.extra : {};
        const prefs = snap.prefsByUserCuid.get(`${id}\n${cuid}`) || { chatGroups: [], privateTags: [], unreadCount: 0 };
        const last = snap.lastMsgByCuid.get(cuid) || null;
        const lastAt = last?.at || Date.parse(c.lastActivityAt) || Date.parse(c.createdAt) || 0;
        const cTasks = (snap.pendingFollowupsByCuid.get(cuid) || []).filter(tk => !tk.owner || tk.owner === id);
        if (cTasks.length > 1) cTasks.sort((a, b) => sortMs(a.due) - sortMs(b.due));
        let overdueTasks = 0, todayTasks = 0;
        for (const tk of cTasks) {
          if (lcTaskIsOverdue(tk.due, t, tzOffset)) overdueTasks += 1;
          else if (lcTaskIsToday(tk.due, t, tzOffset)) todayTasks += 1;
        }
        let awaiting = false, waitMinutes = 0;
        if (c.engagement !== 'closed' && last && last.side === 'in') {
          const ackAt = Number(cEx.ackAt) || 0;
          if (!(ackAt > 0 && lastAt > 0 && lastAt <= ackAt) && !lcAwaitingTaskSuppressed(cTasks[0] || null, lastAt, t, tzOffset)) {
            awaiting = true;
            waitMinutes = lastAt > 0 ? Math.max(0, Math.floor((t - lastAt) / 60000)) : 0;
          }
        }
        const phone = String(c.primaryPhone || '').trim();
        const phoneDigits = phone.replace(/\D/g, '');
        const mergedTagIds = [...new Set([...(c.teamTags || []), ...(prefs.privateTags || [])])];
        const resolvedTags = mergedTagIds.map(tid => tagMap.get(String(tid)) || sharedTags.get(String(tid))).filter(Boolean);
        const resolvedGroups = (Array.isArray(prefs.chatGroups) ? prefs.chatGroups : []).map(gid => grpMap.get(String(gid))).filter(Boolean);
        const orders = Array.isArray(cEx.orders) ? cEx.orders : [];
        const orderNumbers = orders.map(o => String(o?.number || '').trim()).filter(Boolean).slice(0, 12);
        const routes = snap.routesByCuid.get(cuid) || [];
        const slotId = routes.includes(id) ? id : (routes[0] || id);

        const rec = {
          siteId: id,
          agentName,
          siteDisabled,
          customerId: cuid,
          name: String(c.name || phone || '未命名客户'),
          initials: makeInitials(c.name || phone),
          color: colorFor(cuid),
          phone,
          phoneDigits,
          accountName: slotNameMap.get(slotId) || slotId,
          language: String(c.language || ''),
          source: String(c.source || '未知来源'),
          tier: String(c.tier || ''),
          customerStatus: String(c.customerStatus || ''),
          engagement: String(c.engagement || 'open'),
          tags: resolvedTags,
          groups: resolvedGroups,
          notes: String(c.notes || '').replace(/\s+/g, ' ').trim().slice(0, 160),
          orderNumbers,
          ordersCount: orders.length,
          lastAt,
          preview: String(last?.text || '新建客户档案').replace(/\s+/g, ' ').trim().slice(0, 100),
          unread: Number(prefs.unreadCount) || 0,
          awaiting,
          waitMinutes,
          overdueTasks,
          todayTasks,
          migrated: Boolean(cEx.migratedFrom),
          collision: false,
          collisionCount: 0,
          collisionPeers: [],
        };
        all.push(rec);
        if (phoneDigits.length >= 7) {
          if (!byPhone.has(phoneDigits)) byPhone.set(phoneDigits, new Map());
          const siteBucket = byPhone.get(phoneDigits);
          if (!siteBucket.has(id)) siteBucket.set(id, []);
          siteBucket.get(id).push(rec);
        }
      }
    }

    const collisions = [];
    for (const [phoneDigits, siteMap] of byPhone.entries()) {
      if (siteMap.size < 2) continue;
      const flat = [];
      for (const recs of siteMap.values()) flat.push(...recs);
      flat.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
      const peersSummary = flat.map(r => ({
        siteId: r.siteId,
        agentName: r.agentName,
        customerId: r.customerId,
        name: r.name,
        lastAt: r.lastAt,
        customerStatus: r.customerStatus,
        tier: r.tier,
      }));
      for (const r of flat) {
        r.collision = true;
        r.collisionCount = siteMap.size;
        r.collisionPeers = peersSummary.filter(p => !(p.siteId === r.siteId && p.customerId === r.customerId));
      }
      collisions.push({
        phone: flat[0].phone || '+' + phoneDigits,
        phoneDigits,
        siteCount: siteMap.size,
        latestAt: flat[0].lastAt || 0,
        entries: peersSummary,
      });
    }
    collisions.sort((a, b) => (b.siteCount - a.siteCount) || ((b.latestAt || 0) - (a.latestAt || 0)));
    all.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
    const result = {
      customers: all,
      collisions,
      totalCustomers: all.length,
      collisionPhones: collisions.length,
      generatedAt: t,
    };
    pureCustomersCache.set(cacheKey, { at: t, value: result });
    return result;
  }

  async function servePureV2SiteMedia(req, res, { targetSite, account, chat, msgId, download = false }) {
    const msg = findMessageByCompatParams(account, msgId);
    if (msg) {
      try {
        const hit = await bridge.fetchMessageMedia({ message: msg });
        if (hit?.bytes) {
          const shown = Boolean(hit.kind) && !download;
          const name = hit.name || (hit.kind ? 'whatsapp.' + (MEDIA_FILE[hit.kind] || 'bin') : 'whatsapp-file');
          res.writeHead(200, {
            'Content-Type': shown ? hit.kind : 'application/octet-stream',
            'Content-Length': hit.bytes.length,
            'Content-Disposition': shown ? 'inline' : `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "sandbox; default-src 'none'",
            'Cache-Control': 'private, max-age=31536000, immutable',
          });
          res.end(hit.bytes);
          return true;
        }
      } catch {}
    }
    // Fallback to legacy V1 wa-media-<site> cache on disk
    const key = crypto.createHash('sha256').update(`${account}\n${chat}\n${msgId}`).digest('hex');
    const mdir = path.join(dir, `wa-media-${targetSite}`);
    let note, bytes;
    try {
      note = JSON.parse(fs.readFileSync(path.join(mdir, key + '.json'), 'utf8'));
      bytes = fs.readFileSync(path.join(mdir, key + '.bin'));
    } catch {
      return sendJson(res, 404, { error: 'media-unavailable' });
    }
    const { mediaKind } = require('./openwa-link.cjs');
    const kind = mediaKind(bytes, note.mime);
    const shown = Boolean(kind) && !download;
    const name = note.name || (kind ? 'whatsapp.' + (MEDIA_FILE[kind] || 'bin') : 'whatsapp-file');
    res.writeHead(200, {
      'Content-Type': shown ? kind : 'application/octet-stream',
      'Content-Length': bytes.length,
      'Content-Disposition': shown ? 'inline' : `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'",
      'Cache-Control': 'private, max-age=31536000, immutable',
    });
    res.end(bytes);
    return true;
  }

  // Strictly ZERO-PII numeric-only Tech Ops telemetry from live crm.db + wa_slots (never reads customer names, phones, JIDs, or texts).
  async function buildPureV2TechOverview({ workspaces = null } = {}) {
    const t = now();
    const doc = sharedReadMaster(['sharedAiConfig', 'sharedPersonas']);
    const sp = doc.data.sharedPersonas && typeof doc.data.sharedPersonas === 'object' ? doc.data.sharedPersonas : null;
    const sharedPersonas = Array.isArray(sp?.list) ? sp.list : [];
    const sharedDefaultPersona = sharedPersonas.some(p => p.id === sp?.defaultId) ? sp.defaultId : (sharedPersonas[0]?.id || '');
    const rawAiCfg = doc.data.sharedAiConfig && typeof doc.data.sharedAiConfig === 'object' ? doc.data.sharedAiConfig : {};
    const aiCfgEnabled = {};
    for (const cap of AI_CAPS) aiCfgEnabled[cap] = rawAiCfg.enabled?.[cap] !== false;
    const aiConfig = {
      enabled: aiCfgEnabled,
      readLanguage: typeof rawAiCfg.readLanguage === 'string' && rawAiCfg.readLanguage.trim() ? rawAiCfg.readLanguage.trim() : '中文',
      tone: rawAiCfg.tone === 'friendly' ? 'friendly' : 'casual',
      business: typeof rawAiCfg.business === 'string' ? rawAiCfg.business.slice(0, 600) : '',
      sendGuard: rawAiCfg.sendGuard !== false,
      updatedAt: typeof rawAiCfg.updatedAt === 'string' ? rawAiCfg.updatedAt : '',
      updatedBy: typeof rawAiCfg.updatedBy === 'string' ? rawAiCfg.updatedBy : '',
    };

    const grouped = new Map();
    const allUsers = site?.auth?.listUsers ? site.auth.listUsers() : [];
    for (const account of allUsers) {
      if (account.role !== 'agent' || !account.site) continue;
      if (!grouped.has(account.site)) grouped.set(account.site, []);
      grouped.get(account.site).push({ disabled: account.disabled });
    }
    const made = workspaces ? await workspaces.list().catch(() => null) : null;
    const fileSize = fp => { try { return fs.statSync(fp).size; } catch { return 0; } };
    const crmDbBytes = fileSize(path.join(dir, 'crm.db'));
    const allSlots = router.listSlots({ includeDead: false });
    const slotById = new Map(allSlots.map(s => [s.slotId, s]));

    const totals = Object.fromEntries(AI_CAPS.map(id => [id, { calls: 0, inputChars: 0, outputChars: 0 }]));
    let totalCalls = 0, totalInputChars = 0, totalOutputChars = 0, recentCount = 0, recentOk = 0;
    const usageBySite = [];
    const opsSites = [];

    const custCountStmt = store.db.prepare('SELECT COUNT(*) AS c FROM customers WHERE owner_user_id = ?');
    const msgCountStmt = store.db.prepare('SELECT COUNT(*) AS c FROM channel_messages WHERE slot_id = ?');
    const routeCountStmt = store.db.prepare("SELECT COUNT(*) AS c FROM customer_wa_routes WHERE slot_id = ? AND status = 'active'");

    for (const [id, emps] of [...grouped].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const disabled = emps.every(e => e.disabled);
      const ws = made ? (made.sites.find(entry => entry.id === id)?.state || 'missing') : null;

      // Numeric-only AI counters from live crm.db user_settings (fallback to legacy site-<id>.db if not yet written in V2)
      const siteCaps = Object.fromEntries(AI_CAPS.map(c => [c, { calls: 0, inputChars: 0, outputChars: 0 }]));
      let sCalls = 0, sIn = 0, sOut = 0;
      const aiObj = store.getCompatKv(id, 'ai') || readLegacySiteAi(id);
      if (aiObj && typeof aiObj === 'object') {
        if (aiObj.totals && typeof aiObj.totals === 'object') {
          for (const cap of AI_CAPS) {
            const rec = aiObj.totals[cap];
            if (!rec || typeof rec !== 'object') continue;
            const c = Math.max(0, Number(rec.calls) || 0);
            const ic = Math.max(0, Number(rec.inputChars) || 0);
            const oc = Math.max(0, Number(rec.outputChars) || 0);
            siteCaps[cap] = { calls: c, inputChars: ic, outputChars: oc };
            totals[cap].calls += c; totals[cap].inputChars += ic; totals[cap].outputChars += oc;
            sCalls += c; sIn += ic; sOut += oc;
            totalCalls += c; totalInputChars += ic; totalOutputChars += oc;
          }
        }
        if (Array.isArray(aiObj.usage)) {
          for (const u of aiObj.usage) {
            if (!u || typeof u !== 'object') continue;
            recentCount += 1;
            if (u.ok) recentOk += 1;
          }
        }
      }
      usageBySite.push({ siteId: id, disabled, calls: sCalls, inputChars: sIn, outputChars: sOut, byCapability: siteCaps });

      const slot = slotById.get(id) || null;
      const waStatus = slotWaStatus(id);
      const accountCount = slot && (slot.connectionState === 'online' || Boolean(slot.phoneE164)) ? 1 : 0;
      const onlineAccounts = slot && slot.connectionState === 'online' ? 1 : 0;
      const totalChats = Number(custCountStmt.get(id)?.c) || 0;
      const importedChats = Number(routeCountStmt.get(id)?.c) || 0;
      const seenMessages = Number(msgCountStmt.get(id)?.c) || 0;

      opsSites.push({
        siteId: id,
        disabled,
        ...(ws ? { workspaceState: ws } : {}),
        waStatus,
        accountCount,
        onlineAccounts,
        totalChats,
        importedChats,
        deepSyncedChats: importedChats,
        seenMessages,
        eventCount: 0,
        siteDbBytes: crmDbBytes,
        waDbBytes: fileSize(path.join(dir, `wa-${id}.db`)),
      });
    }

    const providerConfig = aiRelay.readProviderSummary(dir);
    const aiSummary = {
      text: providerConfig.text.configured
        ? { configured: true, provider: providerConfig.text.providerName, model: providerConfig.text.model, ...(providerConfig.text.reasoning ? { reasoning: providerConfig.text.reasoning } : {}) }
        : { configured: false, reason: providerConfig.text.reason },
      voice: providerConfig.voice.configured
        ? { configured: true, provider: providerConfig.voice.providerName, model: providerConfig.voice.model }
        : { configured: false, reason: providerConfig.voice.reason },
    };

    return {
      ai: aiSummary,
      providerConfig,
      sharedVersion: doc.version,
      aiConfig,
      personas: sharedPersonas,
      defaultPersona: sharedDefaultPersona,
      usage: { totals, totalCalls, totalInputChars, totalOutputChars, recentCount, recentOk, bySite: usageBySite },
      ops: { provisioned: Boolean(workspaces), room: made?.room || null, sites: opsSites },
      runtime: {
        siteId: site?.siteId || 'master',
        pureV2: true,
        nodeVersion: process.version,
        uptimeSec: Math.floor(process.uptime()),
        cookieSecure: process.env.WA_SCRM_COOKIE_SECURE === '1',
        tz: process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || '',
        crmDbBytes,
        aiTranslationsDbBytes: fileSize(path.join(dir, 'ai-translations.db')),
        deepSyncLimit: process.env.WA_SCRM_OPENWA_DEEP_LIMIT === undefined ? 2000 : Number(process.env.WA_SCRM_OPENWA_DEEP_LIMIT),
        deepSyncPauseMs: process.env.WA_SCRM_OPENWA_DEEP_PAUSE_MS === undefined ? 4500 : Number(process.env.WA_SCRM_OPENWA_DEEP_PAUSE_MS),
      },
      generatedAt: t,
    };
  }

  return {
    handle,
    handleSiteCompat,
    onBridgeEvent,
    drain,
    buildCompatDocument,
    buildPureV2SitesOverview,
    buildPureV2SitesCustomers,
    servePureV2SiteMedia,
    buildPureV2TechOverview,
  };
}

module.exports = { createV2Compat };
