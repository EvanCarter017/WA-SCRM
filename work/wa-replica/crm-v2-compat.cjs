// WA-SCRM V2 Native-UI Compatibility Adapter (/api/v2/compat/data & /api/v2/compat/wa/*).
// Lets the exact original V1 WA Desk SCRM frontend (app.js + fidelity-openwa.js + fidelity-ai.js +
// fidelity-lifecycle.js + fidelity-dashboard.js) run 100% natively on top of the unified V2 crm.db
// and pooled WhatsApp middleware (sticky routing, anti-ban rate guard, direct webhooks, Layer 1/2 attributes),
// with ZERO visual changes and full V1/V2 parallel non-exclusivity.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { cleanStr, safeJsonParse, normalizePhone, normalizeEmail, normalizeJid, problem } = require('./crm-v2-store.cjs');
const { MEDIA_FILE } = require('./crm-v2-bridge.cjs');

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
  if (!baseUrl || !apiKey) return null;
  return { baseUrl, apiKey };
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
  // Monotonic compat data version + saveId dedup ring (per user)
  let compatDataVersion = 1;
  const recentSaveIds = new Map(); // `${user}:${saveId}` -> version

  // Real-time WA compat event ring matching exact openwa-link.cjs present() schema
  let waEventSeq = 0;
  let draining = false;
  const waEventRing = [];
  const WA_RING_MAX = 600;
  const waWaiters = new Set();

  function pushCompatWaEvent(evt) {
    const entry = { seq: ++waEventSeq, ...evt };
    waEventRing.push(entry);
    if (waEventRing.length > WA_RING_MAX) waEventRing.splice(0, waEventRing.length - WA_RING_MAX);
    compatDataVersion += 1;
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
    const accounts = visibleSlots.map(s => ({
      id: s.slotId,
      name: s.displayName || s.slotId,
      owner: uid,
      number: s.phoneE164 || '',
      country: '',
      note: s.lifecycleStage === 'warming' ? '养号保护中' : (s.slotId === uid ? '我的主号' : '池化协作号'),
      color: colorFor(s.slotId),
      createdAt: s.createdAt,
      state: s.connectionState === 'online' ? 'online' : 'reconnect',
      linked: s.connectionState === 'online' || Boolean(s.phoneE164),
      lastSync: s.connectionState === 'online' ? '在线' : '已断开',
      linkState: s.connectionState === 'online' ? 'ready' : (s.lifecycleStage === 'warming' ? 'warming' : 'disconnected'),
      v2Slot: true,
      lifecycleStage: s.lifecycleStage,
      hourlyColdLimit: s.hourlyColdLimit,
      dailyColdLimit: s.dailyColdLimit,
      hourlyRemaining: s.hourlyRemaining,
      dailyRemaining: s.dailyRemaining,
    }));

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
        const type = md.mediaType || (md.hasMedia ? 'document' : 'text');
        const obj = {
          id: m.id,
          side: m.direction === 'out' ? 'out' : (m.direction === 'system' ? 'sys' : 'in'),
          text: m.bodyText || '',
          time: fmtClock(m.sentAt),
          at: atMs,
          status: m.status || 'sent',
          ...(m.externalMsgId || md.waMsgId ? { wa: m.externalMsgId || md.waMsgId } : {}),
          ...(type && type !== 'text' ? { type } : {}),
          ...(md.hasMedia ? { media: { mime: md.mime || '', name: md.name || '', size: Number(md.size) || 0 } } : {}),
          ...(m.slotId ? { mediaAccount: m.slotId } : {}),
          ...(md.waChat || route?.targetJid ? { mediaChat: md.waChat || route?.targetJid } : {}),
          ...(m.translatedText ? { translated: m.translatedText, translatedTo: '中文' } : {}),
          ...(md.transcript ? { transcript: md.transcript } : {}),
          ...(md.reactions && Object.keys(md.reactions).length ? { reactions: md.reactions } : {}),
          ...(md.edited ? { edited: true } : {}),
          ...(md.revoked ? { revoked: true } : {}),
          ...(md.quotedMessageId ? { quoted: { id: md.quotedMessageId, body: '' } } : {}),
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

    // 3) Assemble V1 customer objects (Layer 1 global + Layer 2 personal merged cleanly!)
    const customers = custRows.map(row => {
      const c = store.hydrateCustomer(row);
      const prefs = prefsMap.get(c.cuid) || { chatGroups: [], privateTags: [], pinned: false, draftText: '', unreadCount: 0 };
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
        timezone: '',
        language: c.language || '英语',
        owner: uid,
        account: accountId,
        tags: mergedTags,
        groups: prefs.chatGroups || [],
        engagement: c.engagement || 'open',
        status: c.customerStatus || '',
        tier: c.tier || '',
        source: c.source || 'WhatsApp',
        campaign: '',
        ad: '',
        unread: Number(prefs.unreadCount) || 0,
        star: false,
        pinned: Boolean(prefs.pinned),
        last: fmtClock(new Date(lastAt).toISOString()),
        lastAt,
        preview: lastMsg ? (lastMsg.text || (lastMsg.type ? `[${lastMsg.type}]` : '')) : '新建客户档案',
        translation: lastMsg?.translated || '',
        followup: null,
        notes: c.notes || '',
        contactRefs: route ? [{ account: route.slotId, owner: uid }] : [],
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        clientType: 'V2 统一客户',
        qualification: { demand: '', volume: '', deliveryRegion: '', objection: '', commWindow: '' },
        // V2 enrichment metadata (safe extra fields for native V2 drawer card!)
        v2Cuid: c.cuid,
        v2Owner: c.ownerUserId || null,
        v2Role: permMap.get(c.cuid) || (c.ownerUserId === uid ? 'owner' : (isMgr ? user.role : 'viewer')),
        v2PoolStatus: c.poolStatus,
        v2RouteSlot: route?.slotId || '',
        v2WaStatus: c.waStatus,
      };
    });

    // 4) Followups -> V1 tasks[]
    const fuList = store.listFollowups({ user, limit: 300 });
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

    // 5) Layer 2 workspace defs (chatGroups, private tagGroups/tags, repName) + client KV state (ai, waCursor, etc.)
    const defs = store.listUserWorkspaceDefs(uid);
    const chatGroups = defs.filter(d => d.kind === 'chat_group').map(d => ({ id: d.id, ...d.data }));
    const tagGroups = defs.filter(d => d.kind === 'private_tag_group').map(d => ({ id: d.id, scope: 'private', owner: uid, ...d.data }));
    const tags = defs.filter(d => d.kind === 'private_tag').map(d => ({ id: d.id, ...d.data }));
    const repDef = defs.find(d => d.kind === 'rep_name');
    const savedKv = store.listCompatKv(uid);

    const aiObj = (savedKv.ai && typeof savedKv.ai === 'object') ? { ...savedKv.ai } : {};
    if (repDef?.data?.repName !== undefined) aiObj.repName = repDef.data.repName;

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

    return { version: compatDataVersion, data };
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
                customerStatus: cleanStr(c.status || '', 40),
                engagement: cleanStr(c.engagement || 'open', 40),
                notes: cleanStr(c.notes || '', 4000),
                teamTags,
                source: cleanStr(c.source || '', 80),
                ownerUserId: uid,
                actorUserId: uid,
                grantedReason: 'v2_compat_create',
              });
              cuid = up.cuid;
              if (c.id && c.id !== cuid) store.bindLegacyMap(uid, c.id, cuid);
            } else if (router.canUserAccessCustomer(user, cuid, 'edit')) {
              store.patchCustomerGlobal(cuid, {
                name: c.name,
                tier: ['','S','A','B','C','D'].includes(c.tier) ? c.tier : undefined,
                customerStatus: c.status !== undefined ? cleanStr(c.status, 40) : undefined,
                engagement: c.engagement !== undefined ? cleanStr(c.engagement, 40) : undefined,
                notes: c.notes !== undefined ? cleanStr(c.notes, 4000) : undefined,
                language: c.language !== undefined ? cleanStr(c.language, 40) : undefined,
                primaryEmail: c.email !== undefined ? (normalizeEmail(c.email) || '') : undefined,
                teamTags,
              }, uid);
            }

            if (cuid && router.canUserAccessCustomer(user, cuid, 'view')) {
              store.setUserCustomerPrefs(uid, cuid, {
                chatGroups: Array.isArray(c.groups) ? c.groups : undefined,
                privateTags,
                pinned: c.pinned !== undefined ? Boolean(c.pinned) : undefined,
                unreadCount: typeof c.unread === 'number' ? Math.max(0, Math.floor(c.unread)) : undefined,
              });
            }
          }
          continue;
        }

        // 2) Messages translation / transcript persistence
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

        // 4) Tasks -> followups table
        if (field === 'tasks' && Array.isArray(val)) {
          for (const t of val) {
            if (!t || typeof t !== 'object') continue;
            const cuid = resolveCuidForCompatId(user, t.customerId || t.customer || '');
            if (!cuid || !router.canUserAccessCustomer(user, cuid, 'followup')) continue;
            const st = t.done || t.status === 'done' ? 'done' : (t.status === 'cancelled' ? 'cancelled' : 'open');
            store.upsertFollowup({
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

        // 6) AI settings (extract repName to user_workspace_defs + persist full ai object in user_compat_kv)
        if (field === 'ai' && val && typeof val === 'object') {
          if (typeof val.repName === 'string') {
            store.upsertUserWorkspaceDef(uid, 'rep_name', 'default', { repName: cleanStr(val.repName, 40) });
          }
          store.setCompatKv(uid, 'ai', val);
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

    compatDataVersion += 1;
    if (saveId) {
      recentSaveIds.set(`${uid}:${saveId}`, compatDataVersion);
      if (recentSaveIds.size > 500) {
        const firstKey = recentSaveIds.keys().next().value;
        if (firstKey) recentSaveIds.delete(firstKey);
      }
    }
    return { version: compatDataVersion };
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
          if (Number.isInteger(since) && since === compatDataVersion) {
            return sendJson(res, 200, { version: compatDataVersion, delta: true, changed: {}, removed: [] });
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
        compatDataVersion += 1;
        return sendJson(res, 200, { version: compatDataVersion });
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
        accounts: slots.map(s => ({
          account: s.slotId,
          state: s.connectionState === 'online' ? 'online' : 'offline',
          phone: digitsOnly(s.phoneE164),
          name: s.displayName || s.slotId,
          error: '',
          restricted: s.lifecycleStage === 'warming' && s.dailyColdLimit === 0,
          lifecycleStage: s.lifecycleStage,
        })),
      });
    }

    if (req.method === 'POST' && waSub === '/claim') {
      await readJsonBody(req).catch(() => ({}));
      return sendJson(res, 200, { ok: true, last: waEventSeq });
    }

    if (req.method === 'GET' && waSub === '/events') {
      const after = Math.max(0, Math.floor(Number(url.searchParams.get('after')) || 0));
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

    if (req.method === 'POST' && (waSub === '/sync' || waSub === '/link/stop')) {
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
      const ans = await proxySlotAction(msg.slotId, body.chat || msg.media?.waChat || '', 'POST', '/messages/edit', {
        chatId: body.chat || msg.media?.waChat,
        messageId: msg.externalMsgId || body.id,
        newText: cleanStr(body.text || '', 4000),
      });
      if (ans.status >= 200 && ans.status < 300) {
        store.updateMessageEditOrRevoke(msg.slotId, msg.externalMsgId || body.id, { bodyText: body.text });
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 502, { error: 'gateway-failed' });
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
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 502, { error: 'gateway-failed' });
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
      return sendJson(res, 200, { ok: true, labels: [] });
    }

    // Pooled numbers are centrally managed in /tech/v2; block per-agent QR unlink/link cleanly
    if (waSub === '/link' || waSub === '/unlink') {
      return sendJson(res, 403, { error: 'forbidden' });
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
        if (Number.isInteger(since) && since === compatDataVersion) {
          return sendJson(res, 200, { version: compatDataVersion, delta: true, changed: {}, removed: [] });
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
      const shown = slot ? [slot] : slots;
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

  return {
    handle,
    handleSiteCompat,
    onBridgeEvent,
    drain,
    buildCompatDocument,
  };
}

module.exports = { createV2Compat };
