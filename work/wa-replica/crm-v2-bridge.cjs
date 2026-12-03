// WA-SCRM V2 Zero-Restart OpenWA Shadow Bridge (runs inside wa-scrm-master).
// Bridges existing V1 OpenWA slots into unified crm.db with ZERO restarts to wa-scrm-site-* or wa-scrm-openwa-*:
//   1) Read-only shadow tailer of /data/wa-<slot>.db event logs (monotonic seq cursor persisted in bridge_cursors):
//      - Continuously syncs real-time slot connection_state (online / offline) without ever auto-retiring slots;
//      - Mirrors live inbound & outbound WhatsApp messages idempotently into crm.db (gap-window blackbox safe!).
//   2) Direct Master -> OpenWA outbound helper over Docker internal network using /data/openwa-<slot>.env,
//      enforcing sticky routing + anti-ban cold-outreach rate guard.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { cleanStr, normalizePhone, normalizeJid, problem } = require('./crm-v2-store.cjs');

const DEFAULT_POLL_MS = 8000;
const BATCH_LIMIT = 200;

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

function waDbPathFor(dir, slotId) {
  const p = path.join(dir, `wa-${slotId}.db`);
  if (fs.existsSync(p)) return p;
  const legacy = path.join(dir, `openwa-${slotId}.db`);
  return fs.existsSync(legacy) ? legacy : '';
}

function computeConnectionState(wdb) {
  const accs = wdb.prepare('SELECT id FROM account').all();
  if (!accs.length) return 'offline';
  const evStmt = wdb.prepare("SELECT name, body FROM event WHERE account = ? AND name IN ('session.status', 'session.authenticated', 'session.disconnected') ORDER BY seq DESC LIMIT 1");
  for (const acc of accs) {
    const ev = evStmt.get(acc.id);
    if (!ev) continue;
    if (ev.name === 'session.authenticated') return 'online';
    if (ev.name === 'session.status') {
      try {
        const st = String(JSON.parse(ev.body || '{}').status || '').toLowerCase();
        if (st === 'working' || st === 'authenticated' || st === 'ready') return 'online';
      } catch {}
    }
  }
  return 'offline';
}

function parseWaMessageEvent(name, rawBody, atIso) {
  let b;
  try { b = JSON.parse(rawBody || '{}'); } catch { return null; }
  if (!b || typeof b !== 'object') return null;
  const m = b.message && typeof b.message === 'object' ? b.message : b;
  const chatId = cleanStr(m.chatId || b.chatId || '', 120).toLowerCase();
  if (m.isGroup || b.isGroup || m.isStatusBroadcast || b.isStatusBroadcast) return null;
  if (chatId.endsWith('@g.us') || chatId === 'status@broadcast') return null;

  const fromMe = Boolean(m.fromMe ?? b.fromMe ?? (name === 'message.sent'));
  const remoteJid = normalizeJid(chatId || (fromMe ? (m.to || b.to) : (m.from || b.from)));
  const lid = remoteJid.endsWith('@lid') ? remoteJid : normalizeJid(m.lid || b.lid || '');
  const phoneCandidate = fromMe
    ? (m.recipientPhone || m.to || b.to || chatId)
    : (m.senderPhone || b.senderPhone || m.contact?.phone || m.from || b.from || chatId);
  const phone = normalizePhone(phoneCandidate).e164;
  if (!phone && !remoteJid && !lid) return null;

  const extId = cleanStr(m.id || b.id || m.messageId || b.messageId || '', 160);
  const bodyText = cleanStr(m.body || m.text || m.caption || b.body || '', 8000);
  const senderName = cleanStr(m.contact?.pushName || m.contact?.name || m.notifyName || b.contact?.name || '', 120);
  const tsRaw = Number(m.timestamp || b.timestamp || 0);
  const sentAt = tsRaw > 0 ? new Date(tsRaw > 1e12 ? tsRaw : tsRaw * 1000).toISOString() : (atIso || new Date().toISOString());
  const media = m.media && typeof m.media === 'object' ? m.media : {};
  return { fromMe, remoteJid, lid, phone, extId, bodyText, senderName, sentAt, media };
}

function createCrmBridge({
  dir,
  store,
  router,
  pollMs = DEFAULT_POLL_MS,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
}) {
  let timer = null;
  let running = false;
  let inFlight = false;
  let lastTickAt = null;
  let totalEventsProcessed = 0;
  let totalMessagesMirrored = 0;

  function syncSlotOnce(slotId, { initializeAtTail = true } = {}) {
    const dbFile = waDbPathFor(dir, slotId);
    if (!dbFile) return { slotId, skipped: true, reason: 'no-wa-db' };

    let wdb = null;
    try {
      wdb = new DatabaseSync(dbFile, { readOnly: true });
      wdb.exec('PRAGMA busy_timeout = 3000');

      const slot = router.getSlot(slotId);
      if (!slot) return { slotId, skipped: true, reason: 'unknown-slot' };

      // 1) Sync live connection_state (never mutates dead slots or releases customers!)
      const liveConn = computeConnectionState(wdb);
      if (slot.lifecycleStage !== 'dead' && slot.connectionState !== liveConn) {
        router.reportSlotConnectionState(slotId, liveConn, { detail: 'bridge_wa_db_sync' });
      }

      // 2) Tail new events from bridge_cursors
      let cursor = store.getBridgeCursor(slotId);
      if (!cursor) {
        const maxSeq = Number(wdb.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM event').get()?.m) || 0;
        const startSeq = initializeAtTail ? maxSeq : 0;
        store.setBridgeCursor(slotId, { lastEventSeq: startSeq });
        if (initializeAtTail) return { slotId, initializedAtSeq: startSeq, processed: 0, mirrored: 0 };
        cursor = { lastEventSeq: 0 };
      }

      const rows = wdb.prepare('SELECT seq, account, name, at, body FROM event WHERE seq > ? ORDER BY seq ASC LIMIT ?').all(cursor.lastEventSeq, BATCH_LIMIT);
      if (!rows.length) return { slotId, processed: 0, mirrored: 0 };

      let lastSeq = cursor.lastEventSeq;
      let mirrored = 0;

      for (const row of rows) {
        lastSeq = Number(row.seq) || lastSeq;
        if (row.name !== 'message.received' && row.name !== 'message.sent') continue;
        const msg = parseWaMessageEvent(row.name, row.body, row.at);
        if (!msg) continue;

        if (!msg.fromMe) {
          const res = router.ingestInboundWhatsApp({
            slotId,
            phone: msg.phone,
            jid: msg.remoteJid,
            lid: msg.lid,
            senderName: msg.senderName,
            externalMsgId: msg.extId,
            bodyText: msg.bodyText,
            media: msg.media,
            sentAt: msg.sentAt,
          });
          if (!res.duplicate) mirrored += 1;
        } else {
          // Outbound message sent via V1 sub-site or phone: attach cleanly to matching cuid
          let cuid = null;
          if (msg.remoteJid) {
            const alias = store.db.prepare('SELECT cuid FROM wa_jid_aliases WHERE slot_id = ? AND jid = ?').get(slotId, msg.remoteJid);
            if (alias) cuid = alias.cuid;
          }
          if (!cuid && msg.phone) cuid = store.findCuidByIdentity('phone', msg.phone);
          if (!cuid && msg.lid) cuid = store.findCuidByIdentity('wa_lid', msg.lid);
          if (cuid) {
            const app = store.appendMessage({
              cuid,
              channel: 'whatsapp',
              slotId,
              externalMsgId: msg.extId,
              direction: 'out',
              senderUserId: slot.meta?.ownerUsername || slotId,
              bodyText: msg.bodyText,
              media: msg.media,
              status: 'sent',
              sentAt: msg.sentAt,
            });
            if (!app.duplicate) mirrored += 1;
          }
        }
      }

      store.setBridgeCursor(slotId, { lastEventSeq: lastSeq });
      totalEventsProcessed += rows.length;
      totalMessagesMirrored += mirrored;
      return { slotId, processed: rows.length, mirrored, lastSeq };
    } catch (err) {
      return { slotId, error: err?.code || err?.message || 'bridge-error' };
    } finally {
      try { wdb?.close(); } catch {}
    }
  }

  function tick({ initializeAtTail = true } = {}) {
    if (inFlight) return [];
    inFlight = true;
    try {
      const slots = router.listSlots({ includeDead: true });
      const results = [];
      for (const s of slots) {
        results.push(syncSlotOnce(s.slotId, { initializeAtTail }));
      }
      lastTickAt = new Date(now()).toISOString();
      return results;
    } finally {
      inFlight = false;
    }
  }

  function start() {
    if (running || pollMs <= 0) return;
    running = true;
    tick({ initializeAtTail: true });
    timer = setInterval(() => {
      try { tick({ initializeAtTail: true }); } catch {}
    }, pollMs);
    timer.unref();
  }

  function stop() {
    running = false;
    if (timer) { clearInterval(timer); timer = null; }
  }

  // Direct Master -> OpenWA outbound proxy (enforces V2 sticky routing + anti-ban cold-outreach quota guard!)
  async function sendWhatsAppMessage({
    cuid,
    text,
    actorUserId,
    brandTag = 'default',
    preferredSlotId = '',
    allowWarmingFallback = false,
  }) {
    const bodyText = cleanStr(text, 4000);
    if (!bodyText) throw problem('invalid-request');
    const customer = store.getCustomer(cuid);
    if (!customer) throw problem('not-found');

    const resolved = router.resolveOutboundRoute(cuid, { brandTag, preferredSlotId, allowWarmingFallback });
    if (!resolved.ok) throw problem(resolved.reason || 'slot-unavailable', resolved);

    const slotId = resolved.slot.slotId;
    const env = readOpenwaEnv(dir, slotId);
    if (!env) throw problem('slot-unavailable', { reason: 'missing-openwa-env', slotId });

    // Find active session id in wa-<slot>.db
    const dbFile = waDbPathFor(dir, slotId);
    if (!dbFile) throw problem('slot-unavailable', { reason: 'missing-wa-db', slotId });
    let sessionId = '';
    const wdb = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const accs = wdb.prepare('SELECT id, session FROM account ORDER BY at DESC').all();
      const evStmt = wdb.prepare("SELECT name, body FROM event WHERE account = ? AND name IN ('session.status', 'session.authenticated', 'session.disconnected') ORDER BY seq DESC LIMIT 1");
      for (const a of accs) {
        const ev = evStmt.get(a.id);
        const st = ev?.name === 'session.authenticated' ? 'ready' : (() => { try { return String(JSON.parse(ev?.body || '{}').status || '').toLowerCase(); } catch { return ''; } })();
        if (st === 'working' || st === 'authenticated' || st === 'ready') { sessionId = a.session; break; }
      }
      if (!sessionId && accs[0]) sessionId = accs[0].session;
    } finally {
      try { wdb.close(); } catch {}
    }
    if (!sessionId) throw problem('slot-unavailable', { reason: 'no-openwa-session', slotId });

    const targetChatId = resolved.route?.targetJid || (customer.primaryPhone ? customer.primaryPhone.replace(/\D/g, '') + '@c.us' : '');
    if (!targetChatId) throw problem('invalid-request', { reason: 'missing-target-phone' });

    const res = await fetchImpl(`${env.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages/send-text`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': env.apiKey },
      body: JSON.stringify({ chatId: targetChatId, text: bodyText }),
      signal: AbortSignal.timeout(20000),
    });
    const resJson = await res.json().catch(() => ({}));
    if (res.status < 200 || res.status >= 300) {
      throw problem('openwa-send-failed', { upstreamStatus: res.status, slotId });
    }

    // Confirmed sent! Now atomically lock route (and charge cold-outreach quota if cold!) + store message
    const route = resolved.isColdOutreach
      ? router.lockRoute({
          cuid,
          slotId,
          brandTag: resolved.slot.poolTag,
          phoneE164: customer.primaryPhone,
          targetJid: targetChatId,
          consumeColdQuota: true,
          actorUserId,
        })
      : resolved.route;

    const extMsgId = cleanStr(resJson.messageId || resJson.id || resJson.data?.id || '', 160);
    const saved = store.appendMessage({
      cuid,
      channel: 'whatsapp',
      slotId,
      externalMsgId: extMsgId,
      direction: 'out',
      senderUserId: actorUserId,
      bodyText,
      status: 'sent',
      sentAt: store.isoNow(),
    });
    return { ok: true, slotId, isColdOutreach: resolved.isColdOutreach, route, message: saved.message };
  }

  function status() {
    return {
      running,
      pollMs,
      lastTickAt,
      totalEventsProcessed,
      totalMessagesMirrored,
    };
  }

  return {
    start,
    stop,
    tick,
    syncSlotOnce,
    sendWhatsAppMessage,
    status,
  };
}

module.exports = {
  createCrmBridge,
  computeConnectionState,
  parseWaMessageEvent,
};
