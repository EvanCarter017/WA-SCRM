// WA-SCRM V2 Zero-Restart OpenWA Shadow Bridge (runs inside wa-scrm-master).
// Bridges existing V1 OpenWA slots into unified crm.db with ZERO restarts to wa-scrm-site-* or wa-scrm-openwa-*:
//   1) Read-only shadow tailer of /data/wa-<slot>.db event logs (monotonic seq cursor persisted in bridge_cursors)
//      + periodic lightweight live OpenWA /api/sessions probe (accurate connection_state + phone_e164 + multi-session map;
//        never alters dead slots, never changes warming/quota policy, never auto-releases customers);
//   2) Direct Master -> OpenWA outbound helper over Docker internal network using /data/openwa-<slot>.env:
//      text send, quoted reply, idempotent requestId, file/image/audio/video send — all enforcing V2 sticky routing + anti-ban cold-outreach rate guard;
//   3) Master-side read-only media & avatar proxy (reads wa-media-v2 / V1 wa-media-<slot> cache first, falls back to OpenWA, strict magic-byte validation).
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { cleanStr, normalizePhone, normalizeJid, problem } = require('./crm-v2-store.cjs');
const aiRelay = require('./ai-relay.cjs');

const OPENWA_HOOK_EVENTS = [
  'message.received', 'message.sent', 'message.ack', 'message.revoked',
  'message.edited', 'message.reaction', 'session.status', 'session.authenticated',
  'session.disconnected', 'session.restriction',
];

const DEFAULT_POLL_MS = 8000;
const LIVE_STATUS_CACHE_MS = 25000;
const BATCH_LIMIT = 200;
const MEDIA_MAX = 16 * 1024 * 1024;
const AVATAR_MAX = 2 * 1024 * 1024;
const AVATAR_HOSTS = /(?:^|\.)(?:whatsapp\.net|whatsapp\.com|fbcdn\.net)$/i;
const MEDIA_FILE = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/aac': 'aac', 'audio/mp4': 'm4a', 'audio/wav': 'wav', 'audio/webm': 'webm',
  'video/mp4': 'mp4', 'video/webm': 'webm',
};
const SEND_AS = {
  'image/jpeg': 'image', 'image/png': 'image', 'image/gif': 'image', 'image/webp': 'image',
  'audio/ogg': 'audio', 'audio/mpeg': 'audio', 'audio/aac': 'audio', 'audio/mp4': 'audio', 'audio/wav': 'audio', 'audio/webm': 'audio',
  'video/mp4': 'video', 'video/webm': 'video',
};
const SEND_VIDEO_KINDS = ['isom', 'mp41', 'mp42', 'M4V ', 'avc1', 'iso2'];
const SEND_VIDEO_OTHER = ['hev1', 'hvc1', 'av01', 'vp09'].map(s => Buffer.from(s, 'latin1'));
const MEDIA_TYPE_LABELS = {
  image: '[图片]',
  audio: '[语音]',
  ptt: '[语音]',
  video: '[视频]',
  document: '[文件]',
  sticker: '[贴纸]',
};

// Magic-byte MIME inspection (identical security guarantee to openwa-link.cjs).
function mediaKind(bytes, declared = '') {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return null;
  const text = (from, to) => bytes.subarray(from, to).toString('latin1');
  const sound = String(declared || '').toLowerCase().startsWith('audio/');
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (text(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (text(0, 6) === 'GIF87a' || text(0, 6) === 'GIF89a') return 'image/gif';
  if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') return 'image/webp';
  if (text(0, 4) === 'RIFF' && text(8, 12) === 'WAVE') return 'audio/wav';
  if (text(0, 4) === 'OggS') return 'audio/ogg';
  if (text(0, 3) === 'ID3' || (bytes[0] === 0xff && [0xfb, 0xf3, 0xf2].includes(bytes[1]))) return 'audio/mpeg';
  if (bytes[0] === 0xff && [0xf1, 0xf9].includes(bytes[1])) return 'audio/aac';
  if (text(4, 8) === 'ftyp') return sound || text(8, 11) === 'M4A' ? 'audio/mp4' : 'video/mp4';
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return sound ? 'audio/webm' : 'video/webm';
  return null;
}

function sendForm(bytes, declared = '') {
  const decl = String(declared || '').split(';')[0].trim().toLowerCase();
  const kind = mediaKind(bytes, decl);
  const usual = kind !== 'video/mp4' || (SEND_VIDEO_KINDS.includes(bytes.subarray(8, 12).toString('latin1')) && !SEND_VIDEO_OTHER.some(code => bytes.includes(code)));
  const type = (usual && SEND_AS[kind]) || 'document';
  const named = decl.length <= 100 && /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(decl);
  return { type, mime: type !== 'document' ? kind : named ? decl : kind || 'application/octet-stream' };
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

function verifyOpenwaHookSignature(rawBuf, sigHeader, secret) {
  if (typeof sigHeader !== 'string' || !secret || secret.length < 16) return false;
  const expected = Buffer.from('sha256=' + crypto.createHmac('sha256', secret).update(rawBuf).digest('hex'));
  const given = Buffer.from(sigHeader);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function waDbPathFor(dir, slotId) {
  const p = path.join(dir, `wa-${slotId}.db`);
  if (fs.existsSync(p)) return p;
  const legacy = path.join(dir, `openwa-${slotId}.db`);
  return fs.existsSync(legacy) ? legacy : '';
}

function isOnlineStatus(st) {
  const s = String(st || '').toLowerCase();
  return s === 'working' || s === 'authenticated' || s === 'ready';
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
        if (isOnlineStatus(JSON.parse(ev.body || '{}').status)) return 'online';
      } catch {}
    }
  }
  return 'offline';
}

function parseWaMessageEvent(name, rawBody, atIso, waAccount = '') {
  let b;
  try { b = JSON.parse(rawBody || '{}'); } catch { return null; }
  if (!b || typeof b !== 'object') return null;
  const m = b.message && typeof b.message === 'object' ? b.message : b;
  const chatId = cleanStr(m.chatId || b.chatId || '', 120).toLowerCase();
  const kind = cleanStr(m.kind || b.kind || '', 32).toLowerCase();
  if (m.isGroup || b.isGroup || m.isStatusBroadcast || b.isStatusBroadcast) return null;
  if (kind && kind !== 'individual') return null;
  if (chatId.endsWith('@g.us') || chatId.endsWith('@newsletter') || chatId.endsWith('@broadcast') || chatId === 'status@broadcast') return null;

  const fromMe = Boolean(m.fromMe ?? b.fromMe ?? (name === 'message.sent'));
  const remoteJid = normalizeJid(chatId || (fromMe ? (m.to || b.to) : (m.from || b.from)));
  if (remoteJid.endsWith('@g.us') || remoteJid.endsWith('@newsletter') || remoteJid.endsWith('@broadcast')) return null;
  const lid = remoteJid.endsWith('@lid') ? remoteJid : normalizeJid(m.lid || b.lid || '');
  const phoneCandidate = fromMe
    ? (m.recipientPhone || m.to || b.to || chatId)
    : (m.senderPhone || b.senderPhone || m.contact?.phone || m.from || b.from || chatId);
  const phone = normalizePhone(phoneCandidate).e164;
  if (!phone && !remoteJid && !lid) return null;

  const extId = cleanStr(m.id || b.id || m.messageId || b.messageId || '', 160);
  const rawMsgType = cleanStr(m.type || b.type || 'text', 32).toLowerCase();
  const msgType = rawMsgType === 'ptt' ? 'voice' : rawMsgType;
  let bodyText = cleanStr(m.body || m.text || m.caption || b.body || '', 8000);
  if (!bodyText && (MEDIA_TYPE_LABELS[rawMsgType] || MEDIA_TYPE_LABELS[msgType])) bodyText = MEDIA_TYPE_LABELS[rawMsgType] || MEDIA_TYPE_LABELS[msgType];

  const senderName = cleanStr(m.contact?.pushName || m.contact?.name || m.notifyName || b.contact?.name || '', 120);
  const tsRaw = Number(m.timestamp || b.timestamp || 0);
  const sentAt = tsRaw > 0 ? new Date(tsRaw > 1e12 ? tsRaw : tsRaw * 1000).toISOString() : (atIso || new Date().toISOString());
  const rawMedia = m.media && typeof m.media === 'object' ? m.media : {};
  const hasMedia = Boolean(rawMedia.mimetype || rawMedia.mime || rawMedia.sizeBytes || rawMedia.filename || MEDIA_TYPE_LABELS[rawMsgType] || MEDIA_TYPE_LABELS[msgType]);
  const media = {
    ...(hasMedia ? {
      mime: cleanStr(rawMedia.mimetype || rawMedia.mime || '', 100),
      name: cleanStr(rawMedia.filename || rawMedia.name || '', 180),
      size: Number(rawMedia.sizeBytes || rawMedia.size) || 0,
      mediaType: msgType,
      hasMedia: true,
    } : {}),
    ...(waAccount ? { waAccount: cleanStr(waAccount, 60) } : {}),
    ...(remoteJid ? { waChat: remoteJid } : {}),
    ...(extId ? { waMsgId: extId } : {}),
  };
  return { fromMe, remoteJid, lid, phone, extId, bodyText, senderName, sentAt, media, msgType };
}

function createCrmBridge({
  dir,
  store,
  router,
  pollMs = DEFAULT_POLL_MS,
  fetchImpl = globalThis.fetch,
  transcribeImpl = aiRelay.transcribeAudio,
  onEvent = null,
  now = () => Date.now(),
}) {
  let timer = null;
  let running = false;
  let inFlight = false;
  let liveProbeInFlight = false;
  let lastTickAt = null;
  let totalEventsProcessed = 0;
  let totalMessagesMirrored = 0;
  let totalDirectWebhooks = 0;

  const emitEvent = evt => {
    if (typeof onEvent === 'function') {
      try { onEvent(evt); } catch {}
    }
  };

  const liveSessionCache = new Map(); // slotId -> { at, sessions, online, phoneE164 }
  const directWebhookSlots = new Set(); // slots that have received real-time direct webhooks
  const lastHttpPollAt = new Map(); // slotId -> ms
  const HTTP_FALLBACK_POLL_MS = 25000;
  const v2MediaDir = path.join(dir, 'wa-media-v2');
  const mediaKeyFor = (slotId, account, chat, msgId) =>
    crypto.createHash('sha256').update(`${account || slotId}\n${chat}\n${msgId}`).digest('hex');
  const avatarKeyFor = (account, chat) =>
    crypto.createHash('sha256').update(`avatar\n${account}\n${chat}`).digest('hex');
  const chatFromWaMsgId = msgId => {
    const m = String(msgId || '').match(/^(?:true|false)_([^_]+@(?:lid|c\.us|s\.whatsapp\.net))_/i);
    return m ? normalizeJid(m[1]) : '';
  };
  function listLegacyAccountIds(slotId) {
    const out = [];
    const waFile = path.join(dir, `wa-${slotId}.db`);
    if (!fs.existsSync(waFile)) return out;
    let wdb = null;
    try {
      wdb = new DatabaseSync(waFile, { readOnly: true });
      wdb.exec('PRAGMA busy_timeout = 1000');
      for (const r of wdb.prepare('SELECT id FROM account').all()) {
        if (r?.id) out.push(String(r.id));
      }
    } catch {} finally { try { wdb?.close(); } catch {} }
    return out;
  }

  function readCachedMediaFile(folder, key) {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(folder, key + '.json'), 'utf8'));
      const bytes = meta.none ? null : fs.readFileSync(path.join(folder, key + '.bin'));
      return { ...meta, bytes };
    } catch {
      return null;
    }
  }

  function writeV2MediaCache(key, { mime, name, bytes }) {
    fs.mkdirSync(v2MediaDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(v2MediaDir, key + '.bin'), bytes, { mode: 0o600 });
    fs.writeFileSync(path.join(v2MediaDir, key + '.json'), JSON.stringify({ mime, name: name || '' }), { mode: 0o600 });
  }

  // Lightweight live OpenWA /api/sessions probe (accurate connection state + real phone_e164 + multi-session map).
  async function refreshSlotLiveStatus(slotId, { force = false } = {}) {
    const cached = liveSessionCache.get(slotId);
    if (!force && cached && now() - cached.at < LIVE_STATUS_CACHE_MS) return cached;
    const env = readOpenwaEnv(dir, slotId);
    if (!env || typeof fetchImpl !== 'function') return null;
    const slot = router.getSlot(slotId);
    if (!slot) return null;

    try {
      const res = await fetchImpl(`${env.baseUrl}/api/sessions`, {
        headers: { 'X-API-Key': env.apiKey },
        signal: AbortSignal.timeout(4500),
      });
      if (!res || res.status !== 200) return null;
      const list = await res.json().catch(() => null);
      if (!Array.isArray(list)) return null;

      const sessions = list.map(s => {
        const rawPhone = String(s.phoneNumber || s.phone || s.me?.id || '').replace(/@.*$/, '');
        return {
          id: cleanStr(s.id || '', 80),
          name: cleanStr(s.name || '', 80),
          status: cleanStr(s.status || '', 32).toLowerCase(),
          phoneE164: normalizePhone(rawPhone).e164,
        };
      }).filter(s => s.id);

      const readySessions = sessions.filter(s => isOnlineStatus(s.status));
      const online = readySessions.length > 0;
      const primaryPhone = readySessions.find(s => s.phoneE164)?.phoneE164 || sessions.find(s => s.phoneE164)?.phoneE164 || '';
      const snap = { at: now(), sessions, online, phoneE164: primaryPhone };
      liveSessionCache.set(slotId, snap);

      if (slot.lifecycleStage !== 'dead') {
        const nextConn = online ? 'online' : 'offline';
        if (slot.connectionState !== nextConn) {
          router.reportSlotConnectionState(slotId, nextConn, { detail: 'bridge_openwa_live_sessions' });
        }
        store.updateSlotLiveMeta(slotId, { phoneE164: primaryPhone, sessions });
      }
      return snap;
    } catch {
      return null;
    }
  }

  // Lightweight read-only OpenWA HTTP fallback poller for slots without direct Master webhook yet (e.g., untouched lijun).
  // Allows retiring wa-scrm-site-lijun cleanly with ZERO restart of wa-scrm-openwa-lijun!
  async function pollOpenwaHttpChats(slotId) {
    if (directWebhookSlots.has(slotId)) return { slotId, skipped: 'direct-webhook-active' };
    const last = lastHttpPollAt.get(slotId) || 0;
    if (now() - last < HTTP_FALLBACK_POLL_MS) return { slotId, skipped: 'cooldown' };
    lastHttpPollAt.set(slotId, now());
    const env = readOpenwaEnv(dir, slotId);
    if (!env || typeof fetchImpl !== 'function') return { slotId, skipped: 'no-env' };
    const live = liveSessionCache.get(slotId);
    const readySessions = (live?.sessions || []).filter(s => isOnlineStatus(s.status));
    if (!readySessions.length) return { slotId, skipped: 'not-online' };

    let mirrored = 0;
    for (const sess of readySessions) {
      try {
        // If OpenWA already has an active direct V2 Master webhook registered, mark active & never HTTP-poll!
        const whRes = await fetchImpl(`${env.baseUrl}/api/sessions/${encodeURIComponent(sess.id)}/webhooks`, {
          headers: { 'X-API-Key': env.apiKey },
          signal: AbortSignal.timeout(5000),
        }).catch(() => null);
        if (whRes && whRes.status === 200) {
          const hooks = await whRes.json().catch(() => []);
          if (Array.isArray(hooks) && hooks.some(h => h?.active !== false && String(h?.url || '').includes('wa-scrm-master:8080/api/v2/wa/hook/'))) {
            directWebhookSlots.add(slotId);
            return { slotId, skipped: 'direct-webhook-registered' };
          }
        }
        const chatsRes = await fetchImpl(`${env.baseUrl}/api/sessions/${encodeURIComponent(sess.id)}/chats?limit=15`, {
          headers: { 'X-API-Key': env.apiKey },
          signal: AbortSignal.timeout(8000),
        });
        if (chatsRes.status !== 200) continue;
        const chats = await chatsRes.json().catch(() => []);
        const waAccount = resolveAccountIdBySession(slotId, sess.id);
        for (const ch of Array.isArray(chats) ? chats.slice(0, 12) : []) {
          const cid = cleanStr(ch?.id || ch?.chatId || '', 120).toLowerCase();
          if (!cid || ch?.isGroup || cid.endsWith('@g.us') || cid.endsWith('@newsletter') || cid === 'status@broadcast') continue;
          // Skip unresolved @lid chats without phone/alias so HTTP fallback never creates phoneless duplicate pool ghosts
          if (cid.endsWith('@lid') && !ch?.phone && !store.findCuidByJidAlias(slotId, cid)) continue;
          const hRes = await fetchImpl(`${env.baseUrl}/api/sessions/${encodeURIComponent(sess.id)}/messages/${encodeURIComponent(cid)}/history?limit=6`, {
            headers: { 'X-API-Key': env.apiKey },
            signal: AbortSignal.timeout(8000),
          });
          if (hRes.status !== 200) continue;
          const msgs = await hRes.json().catch(() => []);
          for (const m of Array.isArray(msgs) ? msgs : []) {
            if (!m || !m.id) continue;
            const evName = m.fromMe ? 'message.sent' : 'message.received';
            const out = applyWaEventPayload({
              slotId,
              eventName: evName,
              rawBody: { ...m, chatId: m.chatId || cid, kind: m.kind || 'individual' },
              atIso: store.isoNow(),
              waAccount,
              allowSessionState: false,
            });
            if (out?.mirrored) mirrored += 1;
          }
        }
      } catch {}
    }
    if (mirrored > 0) totalMessagesMirrored += mirrored;
    return { slotId, mirrored };
  }

  async function refreshAllLiveSlots({ force = false } = {}) {
    if (liveProbeInFlight) return [];
    liveProbeInFlight = true;
    try {
      const slots = router.listSlots({ includeDead: false });
      const results = [];
      for (const s of slots) {
        results.push(await refreshSlotLiveStatus(s.slotId, { force }));
        const freshSlot = router.getSlot(s.slotId) || s;
        if (freshSlot.lifecycleStage === 'warming' && freshSlot.connectionState === 'online' && !directWebhookSlots.has(freshSlot.slotId)) {
          await pollOpenwaHttpChats(freshSlot.slotId).catch(() => {});
        }
      }
      return results;
    } finally {
      liveProbeInFlight = false;
    }
  }

  function resolveSessionForChat(slotId, targetChatId = '', preferredAccountId = '') {
    const dbFile = waDbPathFor(dir, slotId);
    const live = liveSessionCache.get(slotId);
    const readyIds = new Set((live?.sessions || []).filter(s => isOnlineStatus(s.status)).map(s => s.id));
    let accounts = [];
    let matchedAccountId = cleanStr(preferredAccountId, 60);

    if (dbFile) {
      let wdb = null;
      try {
        wdb = new DatabaseSync(dbFile, { readOnly: true });
        wdb.exec('PRAGMA busy_timeout = 3000');
        accounts = wdb.prepare('SELECT id, session, at FROM account ORDER BY at DESC').all();
        if (!matchedAccountId && targetChatId && accounts.length > 1) {
          // Multi-account slot (e.g., guanghui): find the exact account that previously spoke with targetChatId!
          const hit = wdb.prepare(
            "SELECT account FROM event WHERE name IN ('message.received', 'message.sent', 'sync.message') AND body LIKE ? ORDER BY seq DESC LIMIT 1"
          ).get(`%${targetChatId}%`);
          if (hit?.account) matchedAccountId = hit.account;
        }
        if (!readyIds.size && accounts.length) {
          const evStmt = wdb.prepare("SELECT name, body FROM event WHERE account = ? AND name IN ('session.status', 'session.authenticated', 'session.disconnected') ORDER BY seq DESC LIMIT 1");
          for (const a of accounts) {
            const ev = evStmt.get(a.id);
            const ok = ev?.name === 'session.authenticated' || (() => {
              try { return isOnlineStatus(JSON.parse(ev?.body || '{}').status); } catch { return false; }
            })();
            if (ok) readyIds.add(a.session);
          }
        }
      } catch {
      } finally {
        try { wdb?.close(); } catch {}
      }
    }

    if (matchedAccountId) {
      const exact = accounts.find(a => a.id === matchedAccountId);
      if (exact && (!readyIds.size || readyIds.has(exact.session))) {
        return { sessionId: exact.session, accountId: exact.id };
      }
    }
    const readyAcc = accounts.find(a => readyIds.has(a.session));
    if (readyAcc) return { sessionId: readyAcc.session, accountId: readyAcc.id };
    if (live?.sessions?.length) {
      const readyLive = live.sessions.find(s => isOnlineStatus(s.status)) || live.sessions[0];
      return { sessionId: readyLive.id, accountId: matchedAccountId || readyLive.name || '' };
    }
    if (accounts[0]) return { sessionId: accounts[0].session, accountId: accounts[0].id };
    return { sessionId: '', accountId: '' };
  }

  function syncSlotOnce(slotId, { initializeAtTail = true } = {}) {
    const dbFile = waDbPathFor(dir, slotId);
    if (!dbFile) return { slotId, skipped: true, reason: 'no-wa-db' };

    let wdb = null;
    try {
      wdb = new DatabaseSync(dbFile, { readOnly: true });
      wdb.exec('PRAGMA busy_timeout = 3000');

      const slot = router.getSlot(slotId);
      if (!slot) return { slotId, skipped: true, reason: 'unknown-slot' };

      // 1) Fallback connection_state sync from wa-<slot>.db ONLY when no fresh live /api/sessions probe exists.
      const freshLive = liveSessionCache.get(slotId);
      if (!freshLive || now() - freshLive.at > LIVE_STATUS_CACHE_MS * 3) {
        const liveConn = computeConnectionState(wdb);
        if (slot.lifecycleStage !== 'dead' && slot.connectionState !== liveConn) {
          router.reportSlotConnectionState(slotId, liveConn, { detail: 'bridge_wa_db_sync' });
        }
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
        const applied = applyWaEventPayload({
          slotId,
          eventName: row.name,
          rawBody: row.body,
          atIso: row.at,
          waAccount: row.account,
          allowSessionState: !freshLive || now() - freshLive.at > LIVE_STATUS_CACHE_MS * 3,
        });
        if (applied?.mirrored) mirrored += 1;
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
    refreshAllLiveSlots({ force: true }).catch(() => {});
    tick({ initializeAtTail: true });
    timer = setInterval(() => {
      refreshAllLiveSlots({ force: false }).catch(() => {});
      try { tick({ initializeAtTail: true }); } catch {}
    }, pollMs);
    timer.unref();
  }

  function stop() {
    running = false;
    if (timer) { clearInterval(timer); timer = null; }
  }

  function resolveTargetForOutbound(cuid, { brandTag = 'default', preferredSlotId = '', allowWarmingFallback = false } = {}) {
    const customer = store.getCustomer(cuid);
    if (!customer) throw problem('not-found');
    const resolved = router.resolveOutboundRoute(cuid, { brandTag, preferredSlotId, allowWarmingFallback });
    if (!resolved.ok) throw problem(resolved.reason || 'slot-unavailable', resolved);
    const slotId = resolved.slot.slotId;
    const env = readOpenwaEnv(dir, slotId);
    if (!env) throw problem('slot-unavailable', { reason: 'missing-openwa-env', slotId });
    const targetChatId = resolved.route?.targetJid || (customer.primaryPhone ? customer.primaryPhone.replace(/\D/g, '') + '@c.us' : '');
    if (!targetChatId) throw problem('invalid-request', { reason: 'missing-target-phone' });

    // Look for previously observed waAccount in recent messages of this customer on this slot
    const recentMsg = store.db.prepare(
      "SELECT media_json FROM channel_messages WHERE cuid = ? AND slot_id = ? AND media_json LIKE '%waAccount%' ORDER BY sent_at DESC LIMIT 1"
    ).get(cuid, slotId);
    let preferredAccount = '';
    if (recentMsg?.media_json) {
      try { preferredAccount = JSON.parse(recentMsg.media_json).waAccount || ''; } catch {}
    }
    const { sessionId, accountId } = resolveSessionForChat(slotId, targetChatId, preferredAccount);
    if (!sessionId) throw problem('slot-unavailable', { reason: 'no-openwa-session', slotId });
    return { customer, resolved, slotId, env, targetChatId, sessionId, accountId };
  }

  // Direct Master -> OpenWA outbound text / quoted-reply proxy (enforces sticky routing + cold-outreach rate guard!)
  async function sendWhatsAppMessage({
    cuid,
    text,
    quotedMessageId = '',
    requestId = '',
    actorUserId,
    brandTag = 'default',
    preferredSlotId = '',
    allowWarmingFallback = false,
  }) {
    const bodyText = cleanStr(text, 4000);
    if (!bodyText) throw problem('invalid-request');
    const quoteId = cleanStr(quotedMessageId, 160);
    const reqKey = cleanStr(requestId, 80);

    const ctx = resolveTargetForOutbound(cuid, { brandTag, preferredSlotId, allowWarmingFallback });
    const endpoint = quoteId
      ? `${ctx.env.baseUrl}/api/sessions/${encodeURIComponent(ctx.sessionId)}/messages/reply`
      : `${ctx.env.baseUrl}/api/sessions/${encodeURIComponent(ctx.sessionId)}/messages/send-text`;
    const payload = quoteId
      ? { chatId: ctx.targetChatId, quotedMessageId: quoteId, text: bodyText }
      : { chatId: ctx.targetChatId, text: bodyText };

    const headers = {
      'Content-Type': 'application/json',
      'X-API-Key': ctx.env.apiKey,
      ...(reqKey ? { 'Idempotency-Key': `v2-${ctx.slotId}-${reqKey}` } : {}),
    };
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20000),
    });
    const resJson = await res.json().catch(() => ({}));
    if (res.status < 200 || res.status >= 300) {
      throw problem('openwa-send-failed', { upstreamStatus: res.status, slotId: ctx.slotId });
    }

    const route = ctx.resolved.isColdOutreach
      ? router.lockRoute({
          cuid,
          slotId: ctx.slotId,
          brandTag: ctx.resolved.slot.poolTag,
          phoneE164: ctx.customer.primaryPhone,
          targetJid: ctx.targetChatId,
          consumeColdQuota: true,
          actorUserId,
        })
      : ctx.resolved.route;

    const extMsgId = cleanStr(resJson.messageId || resJson.id || resJson.data?.id || '', 160);
    // Learn privacy @lid JID from OpenWA's returned messageId so subsequent sends using @lid never 400!
    const learnedChat = chatFromWaMsgId(extMsgId);
    if (learnedChat) {
      try { router.upsertJidAlias(ctx.slotId, learnedChat, cuid, ctx.customer.primaryPhone); } catch {}
      if (learnedChat.endsWith('@lid')) {
        try { store.linkIdentity(cuid, 'wa_lid', learnedChat); } catch {}
      }
    }
    const saved = store.appendMessage({
      cuid,
      channel: 'whatsapp',
      slotId: ctx.slotId,
      externalMsgId: extMsgId,
      direction: 'out',
      senderUserId: actorUserId,
      bodyText,
      media: {
        ...(ctx.accountId ? { waAccount: ctx.accountId } : {}),
        waChat: learnedChat || ctx.targetChatId,
        ...(extMsgId ? { waMsgId: extMsgId } : {}),
        ...(quoteId ? { quotedMessageId: quoteId } : {}),
      },
      status: 'sent',
      sentAt: store.isoNow(),
    });
    return { ok: true, slotId: ctx.slotId, isColdOutreach: ctx.resolved.isColdOutreach, route, message: saved.message };
  }

  // Direct Master -> OpenWA outbound file/image/audio/video send (magic-byte validated, sticky-routed, quota-guarded!)
  async function sendWhatsAppFile({
    cuid,
    bytes,
    mime = '',
    filename = '',
    caption = '',
    requestId = '',
    actorUserId,
    brandTag = 'default',
    preferredSlotId = '',
    allowWarmingFallback = false,
  }) {
    if (!Buffer.isBuffer(bytes) || !bytes.length) throw problem('invalid-request');
    if (bytes.length > MEDIA_MAX) throw problem('too-long');
    const cleanName = cleanStr(filename, 140).replace(/[\\/]/g, ' ').trim();
    const cleanCaption = cleanStr(caption, 1000);
    const reqKey = cleanStr(requestId, 80);
    const form = sendForm(bytes, mime);

    const ctx = resolveTargetForOutbound(cuid, { brandTag, preferredSlotId, allowWarmingFallback });
    const endpoint = `${ctx.env.baseUrl}/api/sessions/${encodeURIComponent(ctx.sessionId)}/messages/send-${form.type}`;
    const payload = {
      chatId: ctx.targetChatId,
      base64: bytes.toString('base64'),
      mimetype: form.mime,
      ...(form.type === 'document' ? { filename: cleanName || 'file' } : {}),
      ...(cleanCaption ? { caption: cleanCaption } : {}),
    };
    const headers = {
      'Content-Type': 'application/json',
      'X-API-Key': ctx.env.apiKey,
      ...(reqKey ? { 'Idempotency-Key': `v2-${ctx.slotId}-${reqKey}` } : {}),
    };
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(45000),
    });
    const resJson = await res.json().catch(() => ({}));
    if (res.status < 200 || res.status >= 300) {
      throw problem('openwa-send-failed', { upstreamStatus: res.status, slotId: ctx.slotId });
    }

    const route = ctx.resolved.isColdOutreach
      ? router.lockRoute({
          cuid,
          slotId: ctx.slotId,
          brandTag: ctx.resolved.slot.poolTag,
          phoneE164: ctx.customer.primaryPhone,
          targetJid: ctx.targetChatId,
          consumeColdQuota: true,
          actorUserId,
        })
      : ctx.resolved.route;

    const extMsgId = cleanStr(resJson.messageId || resJson.id || resJson.data?.id || '', 160);
    const learnedChat = chatFromWaMsgId(extMsgId);
    if (learnedChat) {
      try { router.upsertJidAlias(ctx.slotId, learnedChat, cuid, ctx.customer.primaryPhone); } catch {}
      if (learnedChat.endsWith('@lid')) {
        try { store.linkIdentity(cuid, 'wa_lid', learnedChat); } catch {}
      }
    }
    if (extMsgId) {
      const mKey = mediaKeyFor(ctx.slotId, ctx.accountId, learnedChat || ctx.targetChatId, extMsgId);
      try { writeV2MediaCache(mKey, { mime: form.mime, name: cleanName, bytes }); } catch {}
    }

    const bodyText = cleanCaption || MEDIA_TYPE_LABELS[form.type] || '[文件]';
    const saved = store.appendMessage({
      cuid,
      channel: 'whatsapp',
      slotId: ctx.slotId,
      externalMsgId: extMsgId,
      direction: 'out',
      senderUserId: actorUserId,
      bodyText,
      media: {
        mime: form.mime,
        name: cleanName,
        size: bytes.length,
        mediaType: form.type,
        hasMedia: true,
        ...(ctx.accountId ? { waAccount: ctx.accountId } : {}),
        waChat: learnedChat || ctx.targetChatId,
        ...(extMsgId ? { waMsgId: extMsgId } : {}),
      },
      status: 'sent',
      sentAt: store.isoNow(),
    });
    return { ok: true, slotId: ctx.slotId, isColdOutreach: ctx.resolved.isColdOutreach, route, message: saved.message };
  }

  // Master-side read-only Media Proxy (checks wa-media-v2 -> V1 wa-media-<slot> -> OpenWA live fetch; strict magic-byte check!)
  async function fetchMessageMedia({ message }) {
    if (!message || message.channel !== 'whatsapp') throw problem('not-found');
    const slotId = message.slotId;
    const m = message.media && typeof message.media === 'object' ? message.media : {};
    const waMsgId = cleanStr(m.waMsgId || message.externalMsgId || '', 160);
    const route = router.getAllRoutes(message.cuid).find(r => r.slotId === slotId) || null;
    const parsedChat = chatFromWaMsgId(waMsgId);
    const aliasChats = store.db.prepare('SELECT jid FROM wa_jid_aliases WHERE slot_id = ? AND cuid = ?').all(slotId, message.cuid).map(r => r.jid);
    const candidateChats = [...new Set([
      cleanStr(m.waChat || '', 120),
      cleanStr(m.mediaChat || '', 120),
      parsedChat,
      ...aliasChats,
      cleanStr(route?.targetJid || '', 120),
    ].filter(Boolean))];
    const waChat = candidateChats[0] || '';
    const waAccount = cleanStr(m.waAccount || m.mediaAccount || '', 60);
    if (!slotId || !waMsgId) throw problem('not-found');

    // Candidate cache keys across V2 cache and V1 wa-media-<slot> cache (checks both @lid & @c.us chats and legacy account IDs!)
    const resolved = resolveSessionForChat(slotId, waChat, waAccount);
    const candidateAccounts = [...new Set([
      waAccount,
      resolved.accountId,
      ...listLegacyAccountIds(slotId),
      slotId,
    ].filter(Boolean))];
    const v1MediaDir = path.join(dir, `wa-media-${slotId}`);
    for (const acc of candidateAccounts) {
      for (const chat of candidateChats) {
        const key = mediaKeyFor(slotId, acc, chat, waMsgId);
        const hitV2 = readCachedMediaFile(v2MediaDir, key);
        if (hitV2?.bytes) return { ...hitV2, kind: mediaKind(hitV2.bytes, hitV2.mime) };
        const hitV1 = readCachedMediaFile(v1MediaDir, key);
        if (hitV1?.bytes) return { ...hitV1, kind: mediaKind(hitV1.bytes, hitV1.mime) };
      }
    }

    // Fallback: live read from OpenWA container over internal Docker network (try @lid / parsed chat first, then fallback routes)
    const env = readOpenwaEnv(dir, slotId);
    if (!env || !candidateChats.length) throw problem('not-found');
    const { sessionId, accountId } = resolved;
    if (!sessionId) throw problem('not-found');

    for (const chat of candidateChats) {
      const base = `${env.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(chat)}`;
      const stored = await fetchImpl(`${base}/${encodeURIComponent(waMsgId)}/media`, {
        headers: { 'X-API-Key': env.apiKey },
        signal: AbortSignal.timeout(25000),
      }).catch(() => null);
      if (stored && stored.status === 200) {
        const bytes = Buffer.from(await stored.arrayBuffer());
        if (!bytes.length || bytes.length > MEDIA_MAX) throw problem('not-found');
        let name = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(stored.headers.get('content-disposition') || '')?.[1] || m.name || '';
        try { name = decodeURIComponent(name); } catch {}
        const mime = String(stored.headers.get('content-type') || m.mime || '').split(';')[0].trim().toLowerCase();
        const cacheKey = mediaKeyFor(slotId, accountId || waAccount, chat, waMsgId);
        try { writeV2MediaCache(cacheKey, { mime, name, bytes }); } catch {}
        return { mime, name, bytes, kind: mediaKind(bytes, mime) };
      }
    }

    throw problem('not-found');
  }

  // Master-side read-only Customer Avatar Proxy (reads V1 cache first, then OpenWA profile-picture with strict host whitelist).
  async function fetchCustomerAvatar({ cuid }) {
    const routes = router.getAllRoutes(cuid);
    const active = routes.find(r => r.status === 'active') || routes[0];
    if (!active) return null;
    const slotId = active.slotId;
    const customer = store.getCustomer(cuid);
    const waChat = active.targetJid || (customer?.primaryPhone ? customer.primaryPhone.replace(/\D/g, '') + '@c.us' : '');
    if (!waChat) return null;

    const { sessionId, accountId } = resolveSessionForChat(slotId, waChat, '');
    const v1MediaDir = path.join(dir, `wa-media-${slotId}`);
    if (accountId) {
      const aKey = avatarKeyFor(accountId, waChat);
      const cached = readCachedMediaFile(v1MediaDir, aKey) || readCachedMediaFile(v2MediaDir, aKey);
      if (cached) {
        if (cached.none || !cached.bytes) return null;
        const kind = mediaKind(cached.bytes);
        return kind?.startsWith('image/') ? { mime: kind, bytes: cached.bytes } : null;
      }
    }

    const env = readOpenwaEnv(dir, slotId);
    if (!env || !sessionId) return null;
    try {
      const res = await fetchImpl(`${env.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/contacts/${encodeURIComponent(waChat)}/profile-picture`, {
        headers: { 'X-API-Key': env.apiKey },
        signal: AbortSignal.timeout(8000),
      });
      if (res.status !== 200) return null;
      const body = await res.json().catch(() => null);
      let addr = null;
      try { addr = new URL(body?.url); } catch {}
      if (!addr) return null;
      if (addr.origin !== new URL(env.baseUrl).origin && !(addr.protocol === 'https:' && AVATAR_HOSTS.test(addr.hostname))) return null;
      const pic = await fetchImpl(addr.href, { redirect: 'error', signal: AbortSignal.timeout(8000) });
      if (!pic.ok) return null;
      const bytes = Buffer.from(await pic.arrayBuffer());
      if (!bytes.length || bytes.length > AVATAR_MAX) return null;
      const kind = mediaKind(bytes);
      if (!kind?.startsWith('image/')) return null;
      if (accountId) {
        try { writeV2MediaCache(avatarKeyFor(accountId, waChat), { mime: kind, name: 'avatar', bytes }); } catch {}
      }
      return { mime: kind, bytes };
    } catch {
      return null;
    }
  }

  function resolveAccountIdBySession(slotId, sessionId) {
    const sid = cleanStr(sessionId, 80);
    if (!sid) return '';
    const dbFile = waDbPathFor(dir, slotId);
    if (!dbFile) return '';
    let wdb = null;
    try {
      wdb = new DatabaseSync(dbFile, { readOnly: true });
      wdb.exec('PRAGMA busy_timeout = 2000');
      const r = wdb.prepare('SELECT id FROM account WHERE session = ?').get(sid);
      return r?.id || '';
    } catch {
      return '';
    } finally {
      try { wdb?.close(); } catch {}
    }
  }

  function applyWaEventPayload({ slotId, eventName, rawBody, atIso, waAccount = '', allowSessionState = true }) {
    const slot = router.getSlot(slotId);
    if (!slot) return { mirrored: false };

    if (eventName === 'message.ack') {
      let b;
      try { b = typeof rawBody === 'string' ? JSON.parse(rawBody || '{}') : rawBody; } catch { return { mirrored: false }; }
      const extId = cleanStr(b?.messageId || b?.id || '', 160);
      const st = cleanStr(b?.status || '', 32);
      const updated = extId && st ? store.updateMessageStatusByExternalId(slotId, extId, st) : null;
      if (updated) emitEvent({ kind: 'message.ack', slotId, cuid: updated.cuid, msgId: updated.id, status: updated.status });
      return { mirrored: false, updated: Boolean(updated) };
    }
    if (eventName === 'message.reaction') {
      let b;
      try { b = typeof rawBody === 'string' ? JSON.parse(rawBody || '{}') : rawBody; } catch { return { mirrored: false }; }
      const extId = cleanStr(b?.messageId || b?.targetMessageId || b?.id || '', 160);
      const updated = extId ? store.updateMessageReactionByExternalId(slotId, extId, {
        emoji: b?.emoji ?? b?.reaction ?? '',
        sender: b?.senderId || b?.sender || '',
        fromMe: Boolean(b?.fromMe),
      }) : null;
      if (updated) emitEvent({ kind: 'message.reaction', slotId, cuid: updated.cuid, msgId: updated.id });
      return { mirrored: false, updated: Boolean(updated) };
    }
    if (eventName === 'message.edited' || eventName === 'message.revoked') {
      let b;
      try { b = typeof rawBody === 'string' ? JSON.parse(rawBody || '{}') : rawBody; } catch { return { mirrored: false }; }
      const extId = cleanStr(b?.messageId || b?.id || '', 160);
      const updated = extId ? store.updateMessageEditOrRevoke(slotId, extId, {
        bodyText: b?.newBody || b?.body || b?.text || '',
        revoked: eventName === 'message.revoked',
      }) : null;
      if (updated) emitEvent({ kind: eventName, slotId, cuid: updated.cuid, msgId: updated.id });
      return { mirrored: false, updated: Boolean(updated) };
    }
    if (eventName === 'session.status' || eventName === 'session.authenticated' || eventName === 'session.disconnected') {
      if (allowSessionState && slot.lifecycleStage !== 'dead') {
        let b = {};
        try { b = typeof rawBody === 'string' ? JSON.parse(rawBody || '{}') : (rawBody || {}); } catch {}
        const nextConn = eventName === 'session.authenticated'
          ? 'online'
          : eventName === 'session.disconnected'
            ? 'offline'
            : (isOnlineStatus(b?.status) ? 'online' : (['disconnected', 'stopped', 'failed'].includes(String(b?.status || '').toLowerCase()) ? 'offline' : slot.connectionState));
        if (nextConn !== slot.connectionState) {
          router.reportSlotConnectionState(slotId, nextConn, { detail: `hook_${eventName}` });
          emitEvent({ kind: 'slot.status', slotId, connectionState: nextConn });
        }
      }
      return { mirrored: false };
    }

    if (eventName !== 'message.received' && eventName !== 'message.sent') return { mirrored: false };
    const bodyStr = typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody || {});
    const msg = parseWaMessageEvent(eventName, bodyStr, atIso, waAccount);
    if (!msg) return { mirrored: false };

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
      if (!res.duplicate) {
        emitEvent({ kind: 'message.in', slotId, cuid: res.cuid, msgId: res.message?.id || '' });
        return { mirrored: true, cuid: res.cuid };
      }
      return { mirrored: false, duplicate: true, cuid: res.cuid };
    }

    // Outbound message sent via phone or V1 sub-site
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
      if (!app.duplicate) {
        emitEvent({ kind: 'message.out', slotId, cuid, msgId: app.message?.id || '' });
        return { mirrored: true, cuid };
      }
    }
    return { mirrored: false };
  }

  // Real-time direct OpenWA -> Master webhook receiver (HMAC-SHA256 verified against openwa-<slotId>.env!).
  function handleDirectWebhook(slotId, rawBuf, sigHeader) {
    const cleanSlot = cleanStr(slotId, 40);
    const env = readOpenwaEnv(dir, cleanSlot);
    if (!env || !env.hookSecret) throw problem('unknown-slot');
    if (!verifyOpenwaHookSignature(rawBuf, sigHeader, env.hookSecret)) throw problem('invalid-signature');

    let delivery = null;
    try { delivery = JSON.parse(rawBuf.toString('utf8')); } catch {}
    if (!delivery || typeof delivery.event !== 'string' || typeof delivery.sessionId !== 'string' || typeof delivery.idempotencyKey !== 'string' || !delivery.idempotencyKey) {
      throw problem('invalid-request');
    }
    const dedupId = `ow:${cleanSlot}:${delivery.idempotencyKey}`.slice(0, 160);
    if (store.hasWebhookEvent(dedupId)) return { ok: true, duplicate: true };
    if (!OPENWA_HOOK_EVENTS.includes(delivery.event)) {
      store.recordWebhookEvent({ eventId: dedupId, eventType: delivery.event, storeDomain: `openwa:${cleanSlot}`, status: 'ignored' });
      return { ok: true, stored: false };
    }

    const data = delivery.data && typeof delivery.data === 'object' ? { ...delivery.data } : {};
    if (data.media && typeof data.media === 'object') delete data.media.data;
    const atIso = Number.isNaN(Date.parse(delivery.timestamp)) ? store.isoNow() : new Date(delivery.timestamp).toISOString();
    const waAccount = resolveAccountIdBySession(cleanSlot, delivery.sessionId);
    const out = applyWaEventPayload({ slotId: cleanSlot, eventName: delivery.event, rawBody: data, atIso, waAccount });
    store.recordWebhookEvent({ eventId: dedupId, eventType: delivery.event, storeDomain: `openwa:${cleanSlot}`, status: 'processed' });
    directWebhookSlots.add(cleanSlot);
    totalDirectWebhooks += 1;
    if (out.mirrored) totalMessagesMirrored += 1;
    return { ok: true, stored: true, ...out };
  }

  // Send emoji reaction directly via Master -> OpenWA and persist on channel_messages.media_json.
  async function reactWhatsAppMessage({ cuid, message, emoji, actorUserId }) {
    if (!message || message.channel !== 'whatsapp' || message.cuid !== cuid) throw problem('not-found');
    const cleanEmoji = cleanStr(emoji || '', 16);
    const slotId = message.slotId;
    const m = message.media && typeof message.media === 'object' ? message.media : {};
    const waMsgId = cleanStr(m.waMsgId || message.externalMsgId || '', 160);
    const route = router.getAllRoutes(cuid).find(r => r.slotId === slotId) || null;
    const waChat = cleanStr(m.waChat || route?.targetJid || '', 120);
    if (!slotId || !waMsgId || !waChat) throw problem('invalid-request');
    const env = readOpenwaEnv(dir, slotId);
    if (!env) throw problem('slot-unavailable', { slotId });
    const { sessionId } = resolveSessionForChat(slotId, waChat, m.waAccount || '');
    if (!sessionId) throw problem('slot-unavailable', { slotId });

    const res = await fetchImpl(`${env.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages/react`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': env.apiKey },
      body: JSON.stringify({ chatId: waChat, messageId: waMsgId, emoji: cleanEmoji }),
      signal: AbortSignal.timeout(15000),
    });
    if (res.status < 200 || res.status >= 300) {
      throw problem('openwa-send-failed', { upstreamStatus: res.status, slotId });
    }
    const updated = store.updateMessageReactionByExternalId(slotId, waMsgId, { emoji: cleanEmoji, sender: actorUserId, fromMe: true });
    emitEvent({ kind: 'message.reaction', slotId, cuid, msgId: message.id });
    return { ok: true, emoji: cleanEmoji, message: updated || message };
  }

  // Voice-to-text (STT) on a WhatsApp audio message, cached in crm.db media_json.transcript!
  const transcribingMap = new Map();
  async function transcribeMessageAudio({ message }) {
    if (!message || message.channel !== 'whatsapp') throw problem('not-found');
    if (typeof message.media?.transcript === 'string' && message.media.transcript) {
      return { text: message.media.transcript, cached: true };
    }
    const found = await fetchMessageMedia({ message });
    const kind = found.kind || mediaKind(found.bytes, found.mime);
    if (!kind || !kind.startsWith('audio/')) throw problem('not-audio');
    if (!transcribingMap.has(message.id)) {
      transcribingMap.set(message.id, Promise.resolve().then(() => transcribeImpl(found.bytes, kind)).then(text => {
        const clean = cleanStr(text || '', 8000);
        if (clean) store.updateMessageTranscript(message.id, clean);
        return clean;
      }).finally(() => transcribingMap.delete(message.id)));
    }
    const text = await transcribingMap.get(message.id);
    if (!text) throw problem('no-speech');
    return { text, cached: false };
  }

  // Idempotently ensure a live OpenWA slot delivers real-time webhooks directly to wa-scrm-master (keeping V1 site hook intact!).
  async function ensureMasterWebhook(slotId, { masterBaseUrl = 'http://wa-scrm-master:8080' } = {}) {
    const cleanSlot = cleanStr(slotId, 40);
    const env = readOpenwaEnv(dir, cleanSlot);
    if (!env || !env.hookSecret) return { slotId: cleanSlot, ok: false, reason: 'missing-openwa-env' };
    const hookUrl = `${masterBaseUrl.replace(/\/+$/, '')}/api/v2/wa/hook/${encodeURIComponent(cleanSlot)}`;
    const listRes = await fetchImpl(`${env.baseUrl}/api/sessions`, { headers: { 'X-API-Key': env.apiKey }, signal: AbortSignal.timeout(8000) });
    if (listRes.status !== 200) return { slotId: cleanSlot, ok: false, reason: 'openwa-unreachable' };
    const sessions = await listRes.json().catch(() => []);
    const registered = [];
    for (const s of Array.isArray(sessions) ? sessions : []) {
      const hRes = await fetchImpl(`${env.baseUrl}/api/sessions/${encodeURIComponent(s.id)}/webhooks`, {
        headers: { 'X-API-Key': env.apiKey },
        signal: AbortSignal.timeout(8000),
      });
      const existing = hRes.status === 200 ? (await hRes.json().catch(() => [])) : [];
      const already = (Array.isArray(existing) ? existing : []).find(h => h.url === hookUrl);
      if (already) {
        registered.push({ sessionId: s.id, webhookId: already.id, action: 'already-present' });
        continue;
      }
      const mk = await fetchImpl(`${env.baseUrl}/api/sessions/${encodeURIComponent(s.id)}/webhooks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': env.apiKey },
        body: JSON.stringify({ url: hookUrl, events: OPENWA_HOOK_EVENTS, secret: env.hookSecret, retryCount: 5 }),
        signal: AbortSignal.timeout(8000),
      });
      const mkJson = await mk.json().catch(() => ({}));
      registered.push({ sessionId: s.id, status: mk.status, webhookId: mkJson.id || '', action: mk.status === 201 ? 'created' : 'failed', error: mk.status === 201 ? '' : (mkJson.message || mkJson.error || '') });
    }
    return { slotId: cleanSlot, ok: registered.every(r => r.action !== 'failed'), hookUrl, registered };
  }

  function status() {
    return {
      running,
      pollMs,
      lastTickAt,
      totalEventsProcessed,
      totalMessagesMirrored,
      totalDirectWebhooks,
      liveCachedSlots: liveSessionCache.size,
    };
  }

  return {
    start,
    stop,
    tick,
    syncSlotOnce,
    refreshSlotLiveStatus,
    refreshAllLiveSlots,
    pollOpenwaHttpChats,
    resolveSessionForChat,
    handleDirectWebhook,
    ensureMasterWebhook,
    sendWhatsAppMessage,
    sendWhatsAppFile,
    reactWhatsAppMessage,
    transcribeMessageAudio,
    fetchMessageMedia,
    fetchCustomerAvatar,
    status,
  };
}

module.exports = {
  createCrmBridge,
  computeConnectionState,
  parseWaMessageEvent,
  verifyOpenwaHookSignature,
  OPENWA_HOOK_EVENTS,
  mediaKind,
  sendForm,
  MEDIA_FILE,
};
