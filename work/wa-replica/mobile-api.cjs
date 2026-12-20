// Lightweight Mobile BFF API (/api/mobile/*) for native SwiftUI (and future Android) clients.
// Thin projection over existing WA-SCRM auth.db, site doc (SQLite or PG16 Live Docs), OpenWA event store, and APNs.
// Keeps PC Web contracts untouched and enforces the same sub-site ownership and PII masking rules.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const piiGuard = require('./pii-guard.cjs');
const { syncSiteCustomers } = require('./crm-hub-sync-bridge.cjs');
const { present: presentWaEvent } = require('./openwa-link.cjs');

const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'same-origin',
};
const MAX_BODY = 64 * 1024;
const SSE_PING_MS = 20 * 1000;
const LIVE_OVERLAY_LIMIT = 2000;
const GROUP_CHAT_RE = /^[0-9]{5,24}(?:-[0-9]{6,15})?@g\.us$/;
const TIERS = new Set(['', 'S', 'A', 'B', 'C', 'D']);
const CUSTOMER_STATUSES = new Set(['', 'organic', 'converted', 'abandoned']);
const STATUS = {
  'invalid-request': 400,
  'invalid-device-token': 400,
  'not-signed-in': 401,
  'invalid-credentials': 401,
  'password-change-required': 403,
  'account-disabled': 403,
  'forbidden': 403,
  'read-only': 403,
  'not-found': 404,
  'method-not-allowed': 405,
  'version-conflict': 409,
  'too-long': 413,
  'too-many-attempts': 429,
  'not-enabled': 503,
};

const problem = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });
const isGroupChatId = id => GROUP_CHAT_RE.test(String(id || ''));
const safeDecode = s => { try { return decodeURIComponent(s); } catch { return String(s || ''); } };

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SEC_HEADERS,
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function readJson(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        req.destroy();
        return reject(problem('too-long'));
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
      } catch {
        reject(problem('invalid-request'));
      }
    });
    req.on('error', () => reject(problem('invalid-request')));
  });
}

function extractBearer(req) {
  const h = String(req?.headers?.authorization || '').trim();
  const m = h.match(/^Bearer\s+([A-Za-z0-9._~+/=-]{16,256})$/i);
  return m ? m[1] : '';
}

function parseStampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw > 1e12 ? raw : raw * 1000;
  const s = String(raw || '').trim();
  if (!s) return 0;
  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s);
    return n > 1e12 ? n : n * 1000;
  }
  const parsed = Date.parse(s);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function compareSemver(a, b) {
  const pa = String(a || '0').split('.').map(x => Number.parseInt(x, 10) || 0);
  const pb = String(b || '0').split('.').map(x => Number.parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da - db;
  }
  return 0;
}

function readVersionManifest(dir, platform = 'ios') {
  const cleanPlatform = platform === 'android' ? 'android' : 'ios';
  const manifestPath = path.join(dir, 'mobile-version.json');
  let fileData = null;
  if (fs.existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      fileData = parsed?.[cleanPlatform] && typeof parsed[cleanPlatform] === 'object' ? parsed[cleanPlatform] : parsed;
    } catch {}
  }
  const latestVersion = String(process.env.WA_SCRM_MOBILE_LATEST_VERSION || fileData?.latestVersion || '0.1.0').trim();
  const minSupportedVersion = String(process.env.WA_SCRM_MOBILE_MIN_VERSION || fileData?.minSupportedVersion || '0.1.0').trim();
  const buildNumber = Number(process.env.WA_SCRM_MOBILE_BUILD_NUMBER || fileData?.buildNumber || 1) || 1;
  const releaseNotes = String(process.env.WA_SCRM_MOBILE_RELEASE_NOTES || fileData?.releaseNotes || '').trim();
  const installUrl = String(process.env.WA_SCRM_MOBILE_INSTALL_URL || fileData?.installUrl || '').trim();
  const updatedAt = String(fileData?.updatedAt || '');
  return { platform: cleanPlatform, latestVersion, minSupportedVersion, buildNumber, releaseNotes, installUrl, updatedAt };
}

function normalizeMessage(m, fallbackChatId = '', fallbackAccount = '') {
  if (!m || typeof m !== 'object') return null;
  const side = m.side === 'out' || m.fromMe ? 'out' : (m.side === 'sys' || m.type === 'handoff' ? 'sys' : 'in');
  const ts = parseStampMs(m.ts || m.at || m.timestamp || m.time);
  const rawText = String(m.text ?? m.body ?? m.caption ?? m.transcript ?? '');
  const revoked = Boolean(m.revoked || m.status === 'revoked');
  const waId = String(m.wa || m.waId || (m.id && !String(m.id).startsWith('m_') ? m.id : ''));
  const id = String(m.id || waId || '');
  const quotedId = String(m.quotedId || m.quotedMessageId || (typeof m.quoted === 'object' && m.quoted ? m.quoted.id || '' : ''));
  const quotedText = String(m.quotedText || (typeof m.quoted === 'string' ? m.quoted : (m.quoted?.text || m.quoted?.body || '')));
  const rawType = String(m.type || (m.media ? (m.media.kind || 'media') : 'text')).toLowerCase();
  const inferredKind = rawType === 'voice' ? 'audio' : (['image', 'sticker', 'video', 'document', 'audio'].includes(rawType) ? rawType : '');
  const mediaObj = m.media && typeof m.media === 'object'
    ? {
        mime: String(m.media.mime || m.media.mimetype || ''),
        filename: String(m.media.filename || m.media.name || ''),
        kind: String(m.media.kind || inferredKind),
      }
    : (inferredKind ? { mime: '', filename: String(m.file?.name || m.file || ''), kind: inferredKind } : null);
  return {
    id: id || `m_${ts}_${crypto.createHash('sha1').update(`${side}|${rawText}`).digest('hex').slice(0, 8)}`,
    waId,
    chatId: String(m.chatId || m.chat || fallbackChatId || ''),
    account: String(m.account || fallbackAccount || ''),
    side,
    type: rawType,
    text: revoked ? '已撤回一条消息' : rawText,
    translation: revoked ? '' : String(m.translated || m.translation || ''),
    translatedTo: String(m.translatedTo || ''),
    senderName: String(m.senderName || m.authorName || ''),
    senderPhone: String(m.senderPhone || ''),
    quotedId,
    quotedText: quotedText.slice(0, 160),
    status: revoked ? 'revoked' : String(m.status || ''),
    starred: Boolean(m.starred),
    hasMedia: Boolean(m.hasMedia || mediaObj || m.file),
    media: mediaObj,
    timestampMs: ts,
    at: ts ? new Date(ts).toISOString() : String(m.at || ''),
  };
}

function createMobileApi({ dir, siteId, site, waLink = null, apnsPush = null, now = () => Date.now() }) {
  const sseClients = new Set();

  function requireAgent(req) {
    if (!site) throw problem('not-enabled');
    const user = site.authenticate(req);
    if (!user) throw problem('not-signed-in');
    if (user.mustChangePassword) throw problem('password-change-required');
    if (user.role === 'tech') throw problem('forbidden');
    if (user.role === 'agent' && user.site !== siteId) throw problem('forbidden');
    if (user.role !== 'agent' && siteId === 'master') throw problem('forbidden');
    return user;
  }

  function requireSignedInAny(req) {
    if (!site) throw problem('not-enabled');
    const user = site.authenticate(req);
    if (!user) throw problem('not-signed-in');
    if (user.role === 'tech') throw problem('forbidden');
    return user;
  }

  // Merge site doc (customers/messages/tasks) with any newer OpenWA events after waCursor so mobile stays
  // completely real-time even when the employee's PC browser is closed.
  async function loadMergedProjection(user) {
    const vm = piiGuard.getEffectiveViewerMode(dir, user);
    const docSnap = await site.readDocInternal(['customers', 'messages', 'tasks', 'waCursor', 'accounts']);
    const d = docSnap?.data || {};
    const customers = Array.isArray(d.customers) ? d.customers : [];
    const messagesMap = d.messages && typeof d.messages === 'object' ? d.messages : {};
    const tasks = Array.isArray(d.tasks) ? d.tasks : [];
    const accounts = Array.isArray(d.accounts) ? d.accounts : [];
    const rawCursor = Number(d.waCursor || 0);
    let lastEventSeq = rawCursor;

    const chatByKey = new Map();
    const keyByWaChat = new Map();

    for (const c of customers) {
      if (!c || typeof c !== 'object') continue;
      const cid = String(c.id || '');
      const waChat = String(c.waChat || c.chatId || '').trim();
      const isGroup = Boolean(c.isGroup) || isGroupChatId(waChat);
      const chatKey = waChat || cid;
      if (!chatKey) continue;
      const rawMsgs = Array.isArray(messagesMap[cid]) ? messagesMap[cid] : [];
      const msgList = [];
      const seenIds = new Set();
      for (const rm of rawMsgs) {
        const nm = normalizeMessage(rm, waChat || cid, c.account || '');
        if (!nm) continue;
        const dedupKey = nm.waId || nm.id;
        if (dedupKey && seenIds.has(dedupKey)) continue;
        if (dedupKey) seenIds.add(dedupKey);
        msgList.push(nm);
      }
      const lastMsg = msgList.length ? msgList[msgList.length - 1] : null;
      const entry = {
        chatId: waChat || cid,
        customerId: cid,
        account: String(c.account || ''),
        name: String(c.name || c.waName || c.pushName || c.phone || waChat || cid),
        phone: String(c.phone || ''),
        isGroup,
        unread: Math.max(0, Math.trunc(Number(c.unread) || 0)),
        pinned: Boolean(c.pinned),
        star: Boolean(c.star),
        muted: Boolean(c.muted || c.waMuted),
        archived: Boolean(c.archived),
        blocked: Boolean(c.blocked),
        tags: Array.isArray(c.tags) ? c.tags.map(String) : [],
        groups: Array.isArray(c.groups) ? c.groups.map(String) : [],
        tier: String(c.tier || ''),
        status: String(c.customerStatus || c.status || ''),
        notes: String(c.notes || ''),
        engagement: String(c.engagement || 'open'),
        closedReason: String(c.closedReason || ''),
        closedAt: String(c.closedAt || ''),
        reactivatedCount: Math.max(0, Math.trunc(Number(c.reactivatedCount) || 0)),
        recontactAckAt: parseStampMs(c.recontactAckAt || c.ackAt),
        source: String(c.source || '未知来源'),
        campaign: String(c.campaign || ''),
        language: String(c.language || ''),
        aiPersona: String(c.aiPersona || ''),
        createdAt: String(c.createdAt || ''),
        lastMessageText: lastMsg ? (lastMsg.text || (lastMsg.hasMedia ? '[媒体消息]' : '')) : String(c.preview || c.lastMessage || ''),
        lastMessageSide: lastMsg ? lastMsg.side : '',
        lastMessageStatus: lastMsg ? String(lastMsg.status || '') : '',
        lastMessageAt: lastMsg ? lastMsg.timestampMs : parseStampMs(c.lastAt || c.lastActiveAt || c.updatedAt),
        messages: msgList,
        seenIds,
      };
      chatByKey.set(chatKey, entry);
      if (cid) keyByWaChat.set(cid, chatKey);
      if (waChat) keyByWaChat.set(waChat, chatKey);
    }

    if (waLink?.store) {
      try {
        const tail = await waLink.store.lastEvent();
        lastEventSeq = Math.max(lastEventSeq, Number(tail || 0));
        const safeCursor = rawCursor > tail ? 0 : rawCursor;
        const liveRows = await waLink.store.eventsAfter(safeCursor, LIVE_OVERLAY_LIMIT);
        for (const row of liveRows) {
          lastEventSeq = Math.max(lastEventSeq, Number(row.seq || 0));
          const ev = presentWaEvent(row);
          if (!ev || ev.kind !== 'message' || !ev.chat) continue;
          const chatKey = keyByWaChat.get(ev.chat) || ev.chat;
          let entry = chatByKey.get(chatKey);
          if (!entry) {
            const group = Boolean(ev.isGroup) || isGroupChatId(ev.chat);
            entry = {
              chatId: ev.chat,
              customerId: '',
              account: String(ev.account || ''),
              name: String(ev.groupName || ev.name || ev.phone || ev.chat),
              phone: group ? '' : String(ev.phone || ''),
              isGroup: group,
              unread: 0,
              pinned: false,
              star: false,
              muted: false,
              archived: false,
              blocked: false,
              tags: [],
              groups: [],
              tier: '',
              status: '',
              notes: '',
              engagement: 'open',
              closedReason: '',
              closedAt: '',
              reactivatedCount: 0,
              recontactAckAt: 0,
              source: '未知来源',
              campaign: '',
              language: '',
              aiPersona: '',
              createdAt: '',
              lastMessageText: '',
              lastMessageSide: '',
              lastMessageStatus: '',
              lastMessageAt: 0,
              messages: [],
              seenIds: new Set(),
            };
            chatByKey.set(chatKey, entry);
            keyByWaChat.set(ev.chat, chatKey);
          }
          if (!entry.account && ev.account) entry.account = String(ev.account);
          const nm = normalizeMessage({
            id: ev.id,
            waId: ev.id,
            chatId: ev.chat,
            account: ev.account,
            fromMe: ev.fromMe,
            type: ev.type,
            text: ev.text,
            body: ev.body,
            senderName: ev.senderName || ev.name,
            senderPhone: ev.senderPhone,
            quotedId: ev.quoted?.id || ev.quotedId || '',
            quotedText: ev.quoted?.body || ev.quotedBody || '',
            status: ev.status,
            hasMedia: Boolean(ev.media),
            media: ev.media,
            at: ev.at,
          }, ev.chat, ev.account);
          if (nm) {
            const dk = nm.waId || nm.id;
            if (!dk || !entry.seenIds.has(dk)) {
              if (dk) entry.seenIds.add(dk);
              entry.messages.push(nm);
              if (nm.side === 'in' && row.name === 'message.received') {
                entry.unread += 1;
              }
            }
            if (nm.timestampMs >= entry.lastMessageAt) {
              entry.lastMessageAt = nm.timestampMs;
              entry.lastMessageText = nm.text || (nm.hasMedia ? '[媒体消息]' : '');
              entry.lastMessageSide = nm.side;
              entry.lastMessageStatus = String(nm.status || '');
            }
          }
        }
        // Overlay authoritative muted/pinned/archived flags from wa-<site>.db chat table when present.
        for (const entry of chatByKey.values()) {
          if (!entry.account || !entry.chatId) continue;
          const chatRow = await waLink.store.chat(entry.account, entry.chatId);
          if (chatRow) {
            if (chatRow.muted !== null && chatRow.muted !== undefined) entry.muted = Boolean(chatRow.muted);
            if (chatRow.archived !== null && chatRow.archived !== undefined) entry.archived = Boolean(chatRow.archived);
            if (chatRow.pinned !== null && chatRow.pinned !== undefined && !entry.pinned) entry.pinned = Boolean(chatRow.pinned);
          }
        }
      } catch (err) {
        console.error(`mobile overlay warning site=${siteId} error=${err?.code || err?.message}`);
      }
    }

    // Apply PII masking consistently with PC Web whenever enabled for this agent.
    if (vm.isMasked) {
      for (const entry of chatByKey.values()) {
        if (entry.phone && !entry.isGroup) {
          entry.phone = piiGuard.maskPhone(entry.phone);
        }
        if (vm.bodyMasking) {
          entry.lastMessageText = piiGuard.maskBodyText(entry.lastMessageText);
          entry.notes = piiGuard.maskBodyText(entry.notes);
          for (const m of entry.messages) {
            m.text = piiGuard.maskBodyText(m.text);
            if (m.translation) m.translation = piiGuard.maskBodyText(m.translation);
            if (m.quotedText) m.quotedText = piiGuard.maskBodyText(m.quotedText);
          }
        }
      }
    }

    return { chatByKey, keyByWaChat, tasks, accounts, docVersion: Number(docSnap?.version || 0), lastEventSeq, vm };
  }

  function findChatEntry(proj, rawId) {
    const id = String(rawId || '').trim();
    if (!id) return null;
    const direct = proj.chatByKey.get(id);
    if (direct) return direct;
    const mapped = proj.keyByWaChat.get(id);
    return mapped ? proj.chatByKey.get(mapped) || null : null;
  }

  function summarizeChat(entry) {
    return {
      chatId: entry.chatId,
      customerId: entry.customerId,
      account: entry.account,
      name: entry.name,
      phone: entry.phone,
      isGroup: entry.isGroup,
      unread: entry.unread,
      pinned: entry.pinned,
      star: Boolean(entry.star),
      muted: entry.muted,
      archived: entry.archived,
      blocked: Boolean(entry.blocked),
      tags: entry.tags,
      groups: Array.isArray(entry.groups) ? entry.groups : [],
      tier: entry.tier,
      status: entry.status,
      engagement: entry.engagement || 'open',
      closedReason: entry.closedReason || '',
      closedAt: entry.closedAt || '',
      reactivatedCount: Number(entry.reactivatedCount || 0),
      recontactAckAt: Number(entry.recontactAckAt || 0),
      source: entry.source || '未知来源',
      campaign: entry.campaign || '',
      language: entry.language || '',
      aiPersona: entry.aiPersona || '',
      createdAt: entry.createdAt || '',
      lastMessageText: entry.lastMessageText,
      lastMessageSide: entry.lastMessageSide,
      lastMessageStatus: entry.lastMessageStatus || '',
      lastMessageAt: entry.lastMessageAt,
      avatarUrl: entry.account && entry.chatId
        ? `/api/wa/avatar?account=${encodeURIComponent(entry.account)}&chat=${encodeURIComponent(entry.chatId)}`
        : '',
    };
  }

  async function handleSseStream(req, res, url) {
    const user = requireAgent(req);
    if (!waLink?.store) throw problem('not-enabled');
    const vm = piiGuard.getEffectiveViewerMode(dir, user);
    const tail = await waLink.store.lastEvent();
    const rawAfter = url.searchParams.get('after');
    let cursor = rawAfter !== null && /^\d+$/.test(rawAfter) ? Number(rawAfter) : Number(tail || 0);
    if (cursor > tail) cursor = 0;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...SEC_HEADERS,
    });
    const writeEvent = (eventName, payload) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    writeEvent('ready', { site: siteId, cursor, serverTime: new Date(now()).toISOString() });

    let pumping = false;
    let queued = false;
    async function pump() {
      if (pumping) { queued = true; return; }
      pumping = true;
      try {
        while (!res.writableEnded && !res.destroyed) {
          queued = false;
          const rows = await waLink.store.eventsAfter(cursor, 100);
          if (!rows.length) {
            if (!queued) break;
            continue;
          }
          for (const row of rows) {
            cursor = Math.max(cursor, Number(row.seq || 0));
            const ev = presentWaEvent(row);
            if (!ev) continue;
            if (vm.isMasked && ev.kind === 'message') {
              if (ev.phone && !ev.isGroup) ev.phone = piiGuard.maskPhone(ev.phone);
              if (vm.bodyMasking && ev.text) ev.text = piiGuard.maskBodyText(ev.text);
              if (vm.bodyMasking && ev.quoted?.body) ev.quoted = { ...ev.quoted, body: piiGuard.maskBodyText(ev.quoted.body) };
            }
            writeEvent('wa', { seq: row.seq, event: row.name, ...ev });
          }
          if (rows.length < 100 && !queued) break;
        }
      } catch {
      } finally {
        pumping = false;
      }
    }

    const unsubscribe = typeof waLink.subscribeWake === 'function' ? waLink.subscribeWake(() => { pump(); }) : () => {};
    const pingTimer = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`: ping ${now()}\n\n`);
    }, SSE_PING_MS);
    pingTimer.unref();

    const cleanup = () => {
      clearInterval(pingTimer);
      unsubscribe();
      sseClients.delete(cleanup);
      if (!res.writableEnded && !res.destroyed) {
        try { res.end(); } catch {}
      }
    };
    sseClients.add(cleanup);
    req.on('close', cleanup);
    res.on('close', cleanup);
    await pump();
  }

  async function patchCustomerCard(user, rawId, patch) {
    const id = String(rawId || '').trim();
    if (!id) throw problem('invalid-request');
    const maxRetries = 2;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const snap = await site.readDocInternal(['customers', 'tasks']);
      const baseVersion = Number(snap?.version || 0);
      const customers = Array.isArray(snap?.data?.customers) ? snap.data.customers : [];
      const tasks = Array.isArray(snap?.data?.tasks) ? [...snap.data.tasks] : [];
      const existing = customers.find(c => c && (String(c.id) === id || String(c.waChat || '') === id));
      if (!existing) throw problem('not-found');
      const updated = { ...existing };
      if (patch.name !== undefined) {
        const cleanName = String(patch.name || '').trim().slice(0, 120);
        if (!cleanName) throw problem('invalid-request');
        updated.name = cleanName;
      }
      if (patch.notes !== undefined) updated.notes = String(patch.notes || '').slice(0, 4000);
      if (patch.tags !== undefined) {
        if (!Array.isArray(patch.tags) || patch.tags.length > 30) throw problem('invalid-request');
        updated.tags = [...new Set(patch.tags.map(t => String(t || '').trim().slice(0, 40)).filter(Boolean))];
      }
      if (patch.groups !== undefined) {
        if (!Array.isArray(patch.groups) || patch.groups.length > 20) throw problem('invalid-request');
        updated.groups = [...new Set(patch.groups.map(g => String(g || '').trim().slice(0, 40)).filter(Boolean))];
      }
      if (patch.star !== undefined) updated.star = Boolean(patch.star);
      if (patch.language !== undefined) updated.language = String(patch.language || '').trim().slice(0, 60);
      if (patch.source !== undefined) updated.source = String(patch.source || '').trim().slice(0, 60);
      if (patch.tier !== undefined) {
        const tier = String(patch.tier || '').trim().toUpperCase();
        if (!TIERS.has(tier)) throw problem('invalid-request');
        updated.tier = tier;
      }
      if (patch.status !== undefined) {
        const st = String(patch.status || '').trim().toLowerCase();
        if (!CUSTOMER_STATUSES.has(st)) throw problem('invalid-request');
        updated.status = st;
        updated.customerStatus = st;
      }
      updated.updatedAt = new Date(now()).toISOString();
      const setPayload = { [`customers/${updated.id}`]: updated };

      let tasksChanged = false;
      if (patch.addTask && typeof patch.addTask === 'object') {
        const title = String(patch.addTask.title || '').trim().slice(0, 200);
        const due = String(patch.addTask.due || '').trim().slice(0, 40);
        if (!title) throw problem('invalid-request');
        const newTask = {
          id: `t_${now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
          customer: updated.id,
          customerId: updated.id,
          title,
          due: due || new Date(now() + 24 * 3600 * 1000).toISOString().slice(0, 10),
          priority: patch.addTask.priority === 'high' ? 'high' : 'normal',
          done: false,
          createdAt: new Date(now()).toISOString(),
        };
        tasks.unshift(newTask);
        updated.followup = newTask.due;
        tasksChanged = true;
      }
      if (patch.toggleTaskId) {
        const tid = String(patch.toggleTaskId).trim();
        const found = tasks.find(t => t && String(t.id) === tid && (String(t.customerId || t.customer) === String(updated.id)));
        if (!found) throw problem('not-found');
        found.done = !found.done;
        found.completedAt = found.done ? new Date(now()).toISOString() : null;
        tasksChanged = true;
      }
      if (tasksChanged) setPayload.tasks = tasks;

      try {
        const saved = await site.writeDocInternal({ baseVersion, set: setPayload, by: user.username });
        syncSiteCustomers({ dir, siteId, customers: [updated], actorName: user.name || user.username });
        const customerTasks = tasks.filter(t => t && String(t.customerId || t.customer) === String(updated.id));
        return { version: saved.version, customer: updated, tasks: customerTasks };
      } catch (err) {
        if (err?.code === 'version-conflict' && attempt < maxRetries) continue;
        throw err;
      }
    }
    throw problem('version-conflict');
  }

  async function handle(req, res, pathname) {
    try {
      const url = new URL(req.url, 'http://localhost');

      // 1. Public mobile app version & forced-upgrade check
      if (pathname === '/api/mobile/version') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' });
        const platform = url.searchParams.get('platform') || 'ios';
        const current = url.searchParams.get('current') || '';
        const info = readVersionManifest(dir, platform);
        const forceUpdate = Boolean(current && compareSemver(current, info.minSupportedVersion) < 0);
        const updateAvailable = Boolean(current && compareSemver(current, info.latestVersion) < 0);
        return sendJson(res, 200, { ...info, forceUpdate, updateAvailable });
      }

      // 2. Native mobile Bearer Token authentication
      if (pathname === '/api/mobile/auth/login') {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' });
        if (!site) throw problem('not-enabled');
        const body = await readJson(req);
        if (typeof body.username !== 'string' || typeof body.password !== 'string' || !body.username.trim() || !body.password) {
          throw problem('invalid-request');
        }
        const { token, user } = await site.auth.signIn(body.username, body.password);
        if (user.role === 'tech') {
          site.auth.signOut(token);
          throw problem('forbidden');
        }
        if (user.mustChangePassword) {
          site.auth.signOut(token);
          throw problem('password-change-required');
        }
        console.log(`mobile login ok user=${user.username} role=${user.role} site=${user.site || '-'}`);
        return sendJson(res, 200, {
          token,
          tokenType: 'Bearer',
          expiresInSeconds: 30 * 24 * 60 * 60,
          user,
          site: user.site || 'master',
          apnsConfigured: Boolean(apnsPush?.isConfigured?.()),
        });
      }

      if (pathname === '/api/mobile/auth/logout') {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' });
        const user = requireSignedInAny(req);
        const body = await readJson(req);
        const tok = extractBearer(req);
        if (body.deviceToken && apnsPush) {
          try { apnsPush.unregisterDevice({ deviceToken: body.deviceToken, userId: user.id }); } catch {}
        }
        if (tok) site.auth.signOut(tok);
        console.log(`mobile logout ok user=${user.username}`);
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === '/api/mobile/auth/me') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' });
        const user = requireSignedInAny(req);
        return sendJson(res, 200, {
          user,
          site: user.site || 'master',
          apnsConfigured: Boolean(apnsPush?.isConfigured?.()),
          devices: apnsPush ? apnsPush.listDevicesForUser(user.id) : [],
        });
      }

      // 3. APNs Device Push Token Registration (sub-site scoped)
      if (pathname === '/api/mobile/push/register') {
        const user = requireAgent(req);
        if (!apnsPush) throw problem('not-enabled');
        if (req.method === 'POST') {
          const body = await readJson(req);
          const result = apnsPush.registerDevice({
            deviceToken: body.deviceToken,
            userId: user.id,
            username: user.username,
            site: siteId,
            platform: body.platform || 'ios',
            environment: body.environment || 'production',
            bundleId: body.bundleId || '',
            deviceName: body.deviceName || '',
            appVersion: body.appVersion || '',
            mutedGroups: Boolean(body.mutedGroups),
          });
          console.log(`mobile push registered user=${user.username} site=${siteId} env=${result.environment}`);
          return sendJson(res, 200, { ...result, apnsConfigured: apnsPush.isConfigured() });
        }
        if (req.method === 'DELETE') {
          const body = await readJson(req);
          const token = body.deviceToken || url.searchParams.get('deviceToken') || '';
          const result = apnsPush.unregisterDevice({ deviceToken: token, userId: user.id });
          return sendJson(res, 200, result);
        }
        return sendJson(res, 405, { error: 'method-not-allowed' });
      }

      // 4. Real-time SSE stream for foreground mobile clients
      if (pathname === '/api/mobile/stream') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' });
        return await handleSseStream(req, res, url);
      }

      // 5. Chat list projection (strictly separates 1:1 chats vs WhatsApp groups, matching PC rules)
      if (pathname === '/api/mobile/chats') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' });
        const user = requireAgent(req);
        const tab = String(url.searchParams.get('tab') || 'all').toLowerCase();
        const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') || 50) || 50));
        const offset = Math.max(0, Number(url.searchParams.get('offset') || 0) || 0);
        const proj = await loadMergedProjection(user);

        let groupUnreadCount = 0;
        let directUnreadCount = 0;
        const allItems = [...proj.chatByKey.values()].filter(c => !c.archived);
        for (const c of allItems) {
          if (c.isGroup) groupUnreadCount += c.unread;
          else directUnreadCount += c.unread;
        }
        let filtered = allItems.filter(c => {
          if (tab === 'groups') return c.isGroup;
          if (tab === 'unread') return !c.isGroup && c.unread > 0;
          return !c.isGroup;
        });
        if (q) {
          filtered = filtered.filter(c =>
            c.name.toLowerCase().includes(q)
            || c.phone.toLowerCase().includes(q)
            || c.lastMessageText.toLowerCase().includes(q)
            || c.tags.some(t => t.toLowerCase().includes(q))
          );
        }
        filtered.sort((a, b) => {
          if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
          return (b.lastMessageAt || 0) - (a.lastMessageAt || 0);
        });
        const total = filtered.length;
        const chats = filtered.slice(offset, offset + limit).map(summarizeChat);
        return sendJson(res, 200, {
          site: siteId,
          tab,
          total,
          directUnreadCount,
          groupUnreadCount,
          docVersion: proj.docVersion,
          lastEventSeq: proj.lastEventSeq,
          accounts: proj.accounts.map(a => ({ id: a.id, name: a.name || a.id, phone: a.phone || '' })),
          chats,
        });
      }

      // 6. Paginated chat messages
      const msgMatch = pathname.match(/^\/api\/mobile\/chats\/([^/]+)\/messages$/);
      if (msgMatch) {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method-not-allowed' });
        const user = requireAgent(req);
        const chatId = safeDecode(msgMatch[1]);
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') || 50) || 50));
        const beforeMs = parseStampMs(url.searchParams.get('before') || '');
        const proj = await loadMergedProjection(user);
        const entry = findChatEntry(proj, chatId);
        if (!entry) throw problem('not-found');
        const sorted = [...entry.messages].sort((a, b) => (a.timestampMs || 0) - (b.timestampMs || 0));
        const eligible = beforeMs > 0 ? sorted.filter(m => m.timestampMs > 0 && m.timestampMs < beforeMs) : sorted;
        const start = Math.max(0, eligible.length - limit);
        const page = eligible.slice(start);
        const hasMore = start > 0;
        const nextCursor = hasMore && page.length ? page[0].timestampMs : null;
        return sendJson(res, 200, {
          chat: summarizeChat(entry),
          messages: page,
          hasMore,
          nextCursor,
          lastEventSeq: proj.lastEventSeq,
        });
      }

      // 7. Lightweight customer card & follow-up tasks
      const custMatch = pathname.match(/^\/api\/mobile\/customers\/([^/]+)$/);
      if (custMatch) {
        const user = requireAgent(req);
        const targetId = safeDecode(custMatch[1]);
        if (req.method === 'GET') {
          const proj = await loadMergedProjection(user);
          const entry = findChatEntry(proj, targetId);
          if (!entry) throw problem('not-found');
          const customerTasks = proj.tasks.filter(t => t && String(t.customerId || t.customer) === String(entry.customerId));
          return sendJson(res, 200, {
            customer: {
              ...summarizeChat(entry),
              notes: entry.notes,
              engagement: entry.engagement,
            },
            tasks: customerTasks,
          });
        }
        if (req.method === 'PATCH') {
          const body = await readJson(req);
          const result = await patchCustomerCard(user, targetId, body);
          return sendJson(res, 200, result);
        }
        return sendJson(res, 405, { error: 'method-not-allowed' });
      }

      return sendJson(res, 404, { error: 'not-found' });
    } catch (error) {
      if (!error.code || !Object.hasOwn(STATUS, error.code)) {
        console.error(`mobile request failed route=${req.method} ${pathname} error=${error?.code || error?.name}`);
        return sendJson(res, 500, { error: 'internal' });
      }
      const extra = error.retryAfter ? { retryAfter: error.retryAfter } : {};
      return sendJson(res, STATUS[error.code], { error: error.code, ...extra }, error.retryAfter ? { 'Retry-After': String(error.retryAfter) } : {});
    }
  }

  function close() {
    for (const cleanup of [...sseClients]) cleanup();
    sseClients.clear();
  }

  return {
    isMobileRoute: pathname => pathname === '/api/mobile' || pathname.startsWith('/api/mobile/'),
    handle,
    close,
  };
}

module.exports = { createMobileApi, compareSemver, readVersionManifest };
