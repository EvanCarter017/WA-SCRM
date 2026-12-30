// The link between one sub-site and its own OpenWA (https://github.com/rmyndharis/OpenWA), used by the preview
// server when WA_SCRM_DATA_DIR is set. The settings are read on every call from the file named by
// WA_SCRM_OPENWA_ENV (KEY=VALUE lines):
//   OPENWA_BASE_URL     where this server reaches OpenWA, for example http://127.0.0.1:2785
//   OPENWA_API_KEY      OpenWA's key; it never leaves the server
//   OPENWA_HOOK_URL     where OpenWA reaches this server's /api/wa/hook
//   OPENWA_HOOK_SECRET  signs OpenWA's deliveries; at least 32 characters
// Routes:
//   GET  /api/wa/status                          is the link set up and reachable; the numbers and their state
//   POST /api/wa/link    { account, fresh? }     creates the number's session if needed and starts it; with fresh,
//                                                a session that waits for the scan is started anew (a new QR code)
//   POST /api/wa/link/stop { account }           stops a session that is still waiting for a scan (aligns with WhatsApp Web)
//   GET  /api/wa/link?account=<id>               the number's state; while it waits for the scan, the QR code
//   POST /api/wa/unlink  { account }             unlinks the phone and removes the session
//   POST /api/wa/send    { account, to, text, requestId, quotedMessageId? }
//   POST /api/wa/forward { account, fromChat, toChats, id }
//   POST /api/wa/message/pin|unpin|star|delete|edit
//   POST /api/wa/contact/block { account, chat, block }
//   POST /api/wa/contact/name  { account, chat, phone?, name }
//   POST /api/wa/archive       { account, chat, archive }
//   POST /api/wa/mute          { account, chat, muted, muteUntil? }
//   POST /api/wa/read          { account, chat, unread }
//   POST /api/wa/chat/clear    { account, chat }
//   POST /api/wa/chat/delete   { account, chat }
//   GET  /api/wa/labels?account=<id>[&chats=0]   WhatsApp Business labels (and optionally their chats)
//   POST /api/wa/labels/chat   { account, chat, labelId, add }
//   POST /api/wa/claim   { client }              this page takes the event feed over from any other page
//   GET  /api/wa/events?after=<seq>&client=<id>&wait=<seconds>
//   POST /api/wa/hook                            deliveries from OpenWA, stored before they are acknowledged
//   GET  /api/wa/media?account=<id>&chat=<chat>&id=<message>[&download=1]
//                                                the picture, voice note, video or file of a message
//   POST /api/wa/check-number { account, number } checks whether a phone number is registered on WhatsApp
//   POST /api/wa/transcribe { account, chat, id }
//                                                the words of a voice note or sound file, by the speech service
// The link also catches up by itself: when a number comes online it fetches the number's chats with one person
// and the latest messages of each, and every quarter of an hour it looks for what the hook did not deliver.
// The media of a message is fetched from OpenWA the first time it is asked for and kept in the folder
// wa-media-<site> beside the records; that folder may be emptied at any time. A file is shown inside the page
// only when its first bytes are those of a picture, sound or video a browser plays; anything else is a download.
// The text of a voice note is kept beside its file, so the speech service is paid once for each voice note.
// The employee of the sub-site uses all of them; supervisors and administrators read the status and media. The hook
// takes no cookie: it accepts only a body signed with the hook secret. A delivery is stored as OpenWA sent it
// and put into this project's own form when a page reads it, so the page never depends on OpenWA's structures.
// A log line carries the action, the number's id and the outcome; never a key, a phone number or message text.
// Needs Node 22.13 or newer (built-in SQLite).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { userCanAccessSite } = require('./site-auth.cjs');
const { parseEnv, transcribeAudio } = require('./ai-relay.cjs');
const { syncWaActivity, resolveWaChatPushProfile } = require('./crm-hub-sync-bridge.cjs');
const openwaProxy = require('./openwa-proxy.cjs');
const openwaSlots = require('./openwa-slots.cjs');
const piiGuard = require('./pii-guard.cjs');
const avatarVault = require('./crm-avatar-vault.cjs');
const waHandoff = require('./wa-handoff.cjs');
const {
  ensureBroadcastInternalSecret,
  verifyInternalBroadcastHeaders,
  broadcastFilesDirOf,
} = require('./crm-broadcast-service.cjs');

const MAX_BODY = 16 * 1024;
const MAX_HOOK_BODY = 4 * 1024 * 1024;
const MAX_TEXT = 4096;
const MAX_WAIT_SECONDS = 25;
const FEED_PAGE = 200;
const EVENTS_KEPT = 200000;
const TIMEOUT_MS = Number(process.env.WA_SCRM_OPENWA_TIMEOUT_MS) || 20000;
// Catching up: how often, how long to wait between two chats, how many of a chat's latest messages, and which
// kinds of message are not taken over (what WhatsApp shows as a notice of its own, or has taken back).
const SYNC_EVERY_MS = Number(process.env.WA_SCRM_OPENWA_SYNC_MS) || 15 * 60 * 1000;
const SYNC_PAUSE_MS = process.env.WA_SCRM_OPENWA_SYNC_PAUSE_MS === undefined ? 1000 : Number(process.env.WA_SCRM_OPENWA_SYNC_PAUSE_MS);
const SYNC_MESSAGES = 50;
const SYNC_SKIP = ['unknown', 'masked', 'revoked'];
// Silent async full-history backfill: after fast initial sync (latest 50 messages per chat), gradually fetches
// older messages (up to OpenWA's 2000-message deep ceiling, metadata-only) one chat at a time in the background,
// newest active chats first, with gentle pacing so live messaging stays responsive and WhatsApp is not hammered.
const DEEP_SYNC_VERSION = 3;
const DEEP_SYNC_LIMIT = process.env.WA_SCRM_OPENWA_DEEP_LIMIT === undefined ? 2000 : Number(process.env.WA_SCRM_OPENWA_DEEP_LIMIT);
const DEEP_SYNC_PAUSE_MS = process.env.WA_SCRM_OPENWA_DEEP_PAUSE_MS === undefined ? 4500 : Number(process.env.WA_SCRM_OPENWA_DEEP_PAUSE_MS);
const DEEP_SYNC_DELAY_MS = process.env.WA_SCRM_OPENWA_DEEP_DELAY_MS === undefined ? 12000 : Number(process.env.WA_SCRM_OPENWA_DEEP_DELAY_MS);
const DEEP_SYNC_TIMEOUT_MS = Number(process.env.WA_SCRM_OPENWA_DEEP_TIMEOUT_MS) || 120000;
const DEEP_SYNC_RETRY_MS = 15 * 60 * 1000;
// How long a session waiting for a QR scan may stay running before the server stops it automatically, so OpenWA
// does not keep renewing QR codes against WhatsApp forever (aligned with WhatsApp Web's ~3 min pause).
const QR_IDLE_MS = process.env.WA_SCRM_OPENWA_QR_IDLE_MS === undefined ? 210000 : Number(process.env.WA_SCRM_OPENWA_QR_IDLE_MS);
// Media: the largest file taken over, how long OpenWA may take, how many of a chat's latest messages are read
// again for the media of one that OpenWA holds no copy of, and how long a file that could not be had is not
// asked for again.
const MEDIA_MAX = 50 * 1024 * 1024;
const MEDIA_TIMEOUT_MS = Number(process.env.WA_SCRM_OPENWA_MEDIA_TIMEOUT_MS) || 60000;
const MEDIA_MESSAGES = 100;
const MEDIA_RETRY_MS = 10 * 60 * 1000;
const MEDIA_FILE = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/aac': 'aac', 'audio/mp4': 'm4a', 'audio/wav': 'wav', 'audio/webm': 'webm', 'video/mp4': 'mp4', 'video/webm': 'webm' };
// The picture of a customer: the largest one taken, how long one is good for before it is looked up again, and
// where, besides the gateway itself, a picture may be fetched from: WhatsApp's own servers.
const AVATAR_MAX = 2 * 1024 * 1024;
const AVATAR_FRESH_MS = 24 * 60 * 60 * 1000;
const AVATAR_HOSTS = /(^|\.)whatsapp\.net$/;
// Sending a file from the page: the largest file taken, the room for its details in front of it, how long OpenWA
// may take (the proxy in front of this server gives a request a minute), and the longest caption and file name
// passed on.
const SEND_FILE_MAX = 16 * 1024 * 1024;
const SEND_DETAILS_MAX = 16 * 1024;
const SEND_FILE_TIMEOUT_MS = 45000;
const SEND_CAPTION_MAX = 1024;
const SEND_NAME_MAX = 200;
const MATERIAL_ID = /^mat_[a-z0-9]{6,32}$/;
const STICKER_ID = /^stk_[0-9a-f]{12,32}$/;
const STICKER_MAX_BYTES = 5 * 1024 * 1024;
const STICKER_MAX_COUNT = 300;
const STICKER_MIMES = new Set(['image/webp', 'image/png', 'image/jpeg', 'image/gif']);
// What a file goes out as. A picture, a video or a recording goes out as one only in a format WhatsApp shows as
// such; everything else — also a picture or a video of another kind — goes out as a document under its own name.
const SEND_AS = { 'image/jpeg': 'image', 'image/png': 'image', 'video/mp4': 'video', 'audio/mpeg': 'audio', 'audio/ogg': 'audio', 'audio/mp4': 'audio', 'audio/aac': 'audio' };
// An MP4 file is a video for WhatsApp only when it is of the usual kind (H.264): one that calls itself something
// else at its start, or holds pictures in H.265, AV1 or VP9, would never finish loading in WhatsApp Web.
const SEND_VIDEO_KINDS = ['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ', 'mmp4'];
const SEND_VIDEO_OTHER = ['hvc1', 'hev1', 'av01', 'vp09'];
// Number registration check: cache answers briefly per account and cap live queries per minute to protect the WhatsApp session.
const CHECK_CACHE_MS = 5 * 60 * 1000;
const CHECK_CACHE_MAX = 200;
const CHECK_WINDOW_MS = 60 * 1000;
const CHECK_MAX_PER_MIN = 20;
// Read-only group metadata/members lookup: cached per group to protect OpenWA from burst clicks.
const GROUP_INFO_CACHE_MS = 5 * 60 * 1000;
const GROUP_INFO_REFRESH_COOLDOWN_MS = 15 * 1000;
const GROUP_INFO_CACHE_MAX = 200;
const GROUP_INFO_MAX_PARTICIPANTS = 2000;
const SENT = Symbol('answered');
const ACCOUNT = /^[A-Za-z0-9]{1,24}$/;
const MESSAGE = /^[A-Za-z0-9_@.:-]{3,160}$/;
const CLIENT = /^[A-Za-z0-9_-]{8,64}$/;
const LABEL_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
// 2038-01-01T00:00:00Z in epoch ms: fits signed 32-bit Unix seconds when wwebjs converts Date -> s.
const MUTE_FOREVER_MS = 2145916800000;
const MUTE_UNTIL_MAX_MS = 4102444800000;
const CONTACT_NAME_MAX = 100;
// Direct chats (@c.us / @lid) and WhatsApp groups (@g.us); status broadcasts and channels remain excluded.
const DIRECT_CHAT = /^[0-9]{5,20}@(c\.us|lid)$/;
const GROUP_CHAT = /^[0-9]{5,24}(?:-[0-9]{6,15})?@g\.us$/;
const CHAT = /^(?:[0-9]{5,20}@(?:c\.us|lid)|[0-9]{5,24}(?:-[0-9]{6,15})?@g\.us)$/;
const isGroupChatId = id => GROUP_CHAT.test(String(id || ''));
const isAllowedChatKind = (id, kind, isGroupFlag) => {
  if (!CHAT.test(id)) return false;
  const group = Boolean(isGroupFlag) || kind === 'group' || isGroupChatId(id);
  return (kind || (group ? 'group' : 'individual')) === (group ? 'group' : 'individual');
};
// What OpenWA is asked to deliver. Group, call, presence and QR events are not used.
const EVENTS = ['message.received', 'message.sent', 'message.ack', 'message.revoked', 'message.edited', 'message.reaction', 'session.status', 'session.authenticated', 'session.disconnected', 'session.restriction'];
// OpenWA's session states in this project's words.
const STATES = { created: 'starting', initializing: 'starting', qr_ready: 'scan', authenticating: 'verifying', ready: 'online', disconnected: 'offline', stopped: 'offline', action_required: 'attention', failed: 'failed' };
const RECEIPTS = ['sent', 'delivered', 'read', 'played', 'failed'];
// The receipts that say more than "sent", from the least to the most. A message of the number is given the best
// of them that reached the link before the message itself did.
const RECEIPTS_BEFORE = ['delivered', 'read', 'played'];
const STATUS = {
  'invalid-request': 400, 'send-refused': 400, 'not-signed-in': 401, 'bad-signature': 401, 'password-change-required': 403, 'forbidden': 403,
  'read-only': 403, 'unknown-account': 404, 'outbox-not-found': 404, 'media-unavailable': 404, 'quoted-message-unavailable': 404, 'material-not-found': 404, 'sticker-not-found': 404, 'not-connected': 409, 'sticker-limit': 409, 'slot-occupied': 409, 'slot-required': 409, 'duplicate-phone': 409, 'not-audio': 415, 'not-image': 415, 'no-speech': 422, 'rate-limited': 429, 'transcription-failed': 502, 'request-conflict': 409, 'outcome-unknown': 409, 'taken-over': 409,
  'too-long': 413, 'not-supported': 501, 'gateway-refused': 502, 'gateway-unreachable': 502, 'gateway-failed': 502, 'not-configured': 503, 'slot-not-ready': 503,
};
const problem = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });
const digits = value => String(value || '').replace(/\D/g, '');
const mapWaProblem = (answer, { business = false } = {}) => {
  const msg = String(answer?.body?.message || '');
  if (answer?.status === 501 || (answer?.status === 400 && (/not supported|LT01/i.test(msg) || (business && /business/i.test(msg))))) return 'not-supported';
  if (answer?.status === 400) return 'send-refused';
  if (answer?.status === 404) return 'media-unavailable';
  if (answer?.status === 409) return 'not-connected';
  return 'gateway-failed';
};

// Returns { configured: true, baseUrl, key, hookUrl, hookSecret } or { configured: false, reason }.
function loadConfigFromFile(file) {
  if (!file) return { configured: false, reason: 'no-settings-file' };
  let values;
  try {
    values = parseEnv(fs.readFileSync(file, 'utf8'));
  } catch {
    return { configured: false, reason: 'no-settings-file' };
  }
  const baseUrl = (values.OPENWA_BASE_URL || '').replace(/\/+$/, '');
  if (!/^https?:\/\/\S+$/.test(baseUrl)) return { configured: false, reason: 'missing-address' };
  if (!values.OPENWA_API_KEY) return { configured: false, reason: 'missing-key' };
  if (!/^https?:\/\/\S+$/.test(values.OPENWA_HOOK_URL || '')) return { configured: false, reason: 'missing-hook-address' };
  if ((values.OPENWA_HOOK_SECRET || '').length < 32) return { configured: false, reason: 'missing-hook-secret' };
  return { configured: true, baseUrl, key: values.OPENWA_API_KEY, hookUrl: values.OPENWA_HOOK_URL, hookSecret: values.OPENWA_HOOK_SECRET };
}

function loadConfig(file = process.env.WA_SCRM_OPENWA_ENV) {
  return loadConfigFromFile(file);
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readRaw(req, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw problem('too-long');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  if ((req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') throw problem('invalid-request');
  let body = null;
  try {
    body = JSON.parse((await readRaw(req, MAX_BODY)).toString('utf8'));
  } catch (error) {
    if (error.code) throw error;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw problem('invalid-request');
  return body;
}

// Is the header the HMAC-SHA256 of exactly these bytes? Compared in constant time.
function signed(raw, header, secret) {
  if (typeof header !== 'string') return false;
  const expected = Buffer.from('sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex'));
  const given = Buffer.from(header);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

// One call to OpenWA: { status, body } for every answer. No answer at all is 'gateway-unreachable', a key
// OpenWA does not accept is 'gateway-refused'.
async function ask(config, method, pathname, body, headers = {}, timeout = TIMEOUT_MS) {
  let response;
  try {
    response = await fetch(config.baseUrl + pathname, {
      method,
      headers: { 'X-API-Key': config.key, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
  } catch {
    throw problem('gateway-unreachable');
  }
  if (response.status === 401 || response.status === 403) throw problem('gateway-refused');
  let json = null;
  try {
    json = await response.json();
  } catch {}
  return { status: response.status, body: json };
}

// What kind of picture, sound or video these bytes are, told by how they begin — never by a name or a declared
// type, because the answer decides whether a browser shows the file inside the page. Null for anything else.
function mediaKind(bytes, declared = '') {
  const text = (from, to) => bytes.subarray(from, to).toString('latin1');
  const sound = declared.startsWith('audio/');
  if (bytes.length < 12) return null;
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

// What a file is sent as, and under which type: told by its bytes, never by its name. declared is the type the
// browser gave the file; a document keeps it.
function sendForm(bytes, declared = '') {
  const kind = mediaKind(bytes, declared);
  const usual = kind !== 'video/mp4' || (SEND_VIDEO_KINDS.includes(bytes.subarray(8, 12).toString('latin1')) && !SEND_VIDEO_OTHER.some(code => bytes.includes(code)));
  const type = (usual && SEND_AS[kind]) || 'document';
  const named = declared.length <= 100 && /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(declared);
  return { type, mime: type !== 'document' ? kind : named ? declared : kind || 'application/octet-stream' };
}

function normalizeAdReferral(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const sourceApp = str(raw.sourceApp, 60);
  const sourceType = str(raw.sourceType, 60);
  const rawUrl = str(raw.sourceUrl, 400);
  const sourceUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : '';
  const sourceId = str(raw.sourceId, 80);
  const title = str(raw.title, 200);
  const description = str(raw.description, 400);
  const greeting = str(raw.greeting || raw.greetingMessageBody, 300);
  const ctwaClid = str(raw.ctwaClid, 200);
  let platform = str(raw.platform, 20).toLowerCase();
  if (!['facebook', 'instagram', 'meta'].includes(platform)) {
    const hay = `${sourceApp} ${sourceType} ${sourceUrl}`.toLowerCase();
    if (/\b(instagram|ig|ig_ad|ig_post|ig_story|ig_reel)\b/.test(hay) || /instagram\.com|ig\.me/.test(hay)) platform = 'instagram';
    else if (/\b(facebook|fb|fb_ad|fb_post|fb_page|ctwa_ad)\b/.test(hay) || /facebook\.com|fb\.me/.test(hay)) platform = 'facebook';
    else if (sourceId || title || ctwaClid || sourceUrl) platform = 'meta';
    else platform = '';
  }
  const out = {};
  if (platform) out.platform = platform;
  if (sourceApp) out.sourceApp = sourceApp;
  if (sourceType) out.sourceType = sourceType;
  if (sourceUrl) out.sourceUrl = sourceUrl;
  if (sourceId) out.sourceId = sourceId;
  if (title) out.title = title;
  if (description) out.description = description;
  if (greeting) out.greeting = greeting;
  if (ctwaClid) out.ctwaClid = ctwaClid;
  return Object.keys(out).length ? out : null;
}

function normalizeOpenWaUnread(raw) {
  const n = Math.trunc(Number(raw) || 0);
  if (n < 0) return 1; // WhatsApp Web / OpenWA uses -1 sentinel for manually marked unread
  return n;
}

// One stored delivery in this project's own form, or null when the page has no use for it.
function present({ seq, account, name, at, body }) {
  const d = JSON.parse(body);
  const event = { seq, account };
  if (name === 'sync.chat') {
    const chat = String(d.chatId || '');
    const isGroup = Boolean(d.isGroup) || isGroupChatId(chat);
    const ts = Number(d.timestamp) || 0;
    const unread = normalizeOpenWaUnread(d.unread);
    // Empty 1:1 chat shells (timestamp=0, unread=0, e.g. materialized in WhatsApp Web by check-number/contact lookups)
    // must never be delivered to browsers (including older unrefreshed tabs).
    if (!isGroup && ts <= 0 && unread === 0) return null;
    return {
      ...event, kind: 'chat', chat, name: String(d.name || ''), phone: isGroup ? '' : digits(d.phone),
      unread, at: ts > 0 ? ts * 1000 : Date.parse(at),
      ...(isGroup ? { isGroup: true } : {}),
      ...(typeof d.pinned === 'boolean' ? { pinned: d.pinned } : {}),
      ...(typeof d.archived === 'boolean' ? { archived: d.archived } : {}),
      ...(typeof d.muted === 'boolean' ? { muted: d.muted } : {}),
      ...(typeof d.muteExpiration === 'number' && d.muteExpiration > 0 ? { muteExpiration: d.muteExpiration } : {}),
    };
  }
  if (name === 'message.received' || name === 'message.sent' || name === 'sync.message') {
    // Direct chats and WhatsApp groups are delivered; channels, status posts and broadcast lists are left out.
    const fromMe = Boolean(d.fromMe);
    const chat = String(d.chatId || (fromMe ? d.to : d.from) || '');
    const isGroup = Boolean(d.isGroup) || d.kind === 'group' || isGroupChatId(chat);
    if (d.isStatusBroadcast || chat === 'status@broadcast' || !CHAT.test(chat) || !['individual', 'group'].includes(d.kind || (isGroup ? 'group' : 'individual'))) return null;
    if (d.hdCopyOf || (d.metadata && typeof d.metadata === 'object' && d.metadata.hdCopyOf)) return null;
    const number = !isGroup ? /^([0-9]{5,20})@c\.us$/.exec(chat) : null;
    const adReferral = !isGroup ? normalizeAdReferral(d.adReferral || d.referral || d.ctwaContext) : null;
    const quoted = d.quotedMessage && typeof d.quotedMessage === 'object' && (d.quotedMessage.id || d.quotedMessage.body)
      ? { id: String(d.quotedMessage.id || ''), body: String(d.quotedMessage.body || '').slice(0, 500) }
      : null;
    const author = isGroup && !fromMe ? String(d.author || '').trim() : '';
    const authorNum = author ? (/^([0-9]{5,20})@c\.us$/.exec(author)?.[1] || '') : '';
    const senderName = isGroup && !fromMe ? String(d.contact?.name || d.contact?.pushName || d.notifyName || '').trim() : '';
    const senderPhone = isGroup && !fromMe ? (digits(d.senderPhone) || authorNum) : '';
    const mentionedIds = Array.isArray(d.mentionedIds)
      ? [...new Set(d.mentionedIds.map(x => String(x || '').trim()).filter(x => DIRECT_CHAT.test(x)))].slice(0, 100)
      : [];
    return {
      ...event, kind: 'message', id: String(d.id || ''), chat, fromMe, type: String(d.type || 'text'), text: String(d.body || ''),
      at: Number(d.timestamp) > 0 ? Number(d.timestamp) * 1000 : Date.parse(at),
      name: fromMe || isGroup ? '' : String(d.contact?.name || d.contact?.pushName || ''),
      phone: isGroup ? '' : (digits(fromMe ? '' : d.senderPhone) || (number ? number[1] : '')),
      media: d.media ? { mime: String(d.media.mimetype || ''), name: String(d.media.filename || ''), size: Number(d.media.sizeBytes) || 0 } : null,
      ...(isGroup ? { isGroup: true } : {}),
      ...(senderName ? { senderName } : {}),
      ...(senderPhone ? { senderPhone } : {}),
      ...(author ? { author } : {}),
      ...(adReferral ? { adReferral } : {}),
      ...(quoted ? { quoted } : {}),
      ...(mentionedIds.length ? { mentionedIds } : {}),
      ...(d.isForwarded === true ? { forwarded: true } : {}),
      // Fetched while catching up, not delivered as it happened: the page takes it over without treating it as news.
      ...(name === 'sync.message' ? { history: true } : {}),
    };
  }
  if (name === 'message.ack') return RECEIPTS.includes(d.status) ? { ...event, kind: 'receipt', id: String(d.messageId || d.id || ''), status: d.status } : null;
  if (name === 'message.revoked') return { ...event, kind: 'revoked', id: String(d.revokedId || d.id || ''), chat: String(d.chatId || '') };
  // An edit that leaves no text (WhatsApp sends one for some pictures) says nothing the page could show.
  if (name === 'message.edited') return d.body ? { ...event, kind: 'edited', id: String(d.messageId || ''), chat: String(d.chatId || ''), text: String(d.body) } : null;
  if (name === 'message.reaction') {
    const mid = String(d.messageId || d.msgId || d.id || '');
    if (!mid) return null;
    const chat = String(d.chatId || '');
    const sender = String(d.senderId || d.sender || '');
    const isGroup = Boolean(d.isGroup) || isGroupChatId(chat);
    const stripDev = jid => String(jid || '').replace(/:\d+(?=@)/, '');
    // OpenWA v0.36 omits `fromMe` on `message.reaction`; in 1-on-1 chats a reaction whose sender JID
    // differs from the peer chatId (e.g. agent's own companion `:5@lid`) came from our own account.
    const inferredFromMe = typeof d.fromMe === 'boolean'
      ? d.fromMe
      : Boolean(!isGroup && chat && sender && stripDev(sender) !== stripDev(chat));
    const senderName = String(d.senderName || d.contact?.name || d.contact?.pushName || '').trim();
    const reactAt = Number(d.timestamp) > 0 ? Number(d.timestamp) * 1000 : Date.parse(at);
    return {
      ...event,
      kind: 'reaction',
      id: mid,
      chat,
      emoji: String(d.emoji ?? d.reaction ?? '').slice(0, 16),
      fromMe: inferredFromMe,
      sender,
      ...(senderName ? { senderName } : {}),
      ...(Number.isFinite(reactAt) && reactAt > 0 ? { at: reactAt } : {}),
    };
  }
  if (name === 'session.status') return { ...event, kind: 'state', state: STATES[d.status] || 'offline' };
  if (name === 'session.authenticated') return { ...event, kind: 'state', state: 'online', phone: digits(d.phone), name: String(d.pushName || '') };
  if (name === 'session.disconnected') return { ...event, kind: 'state', state: 'offline', reason: String(d.reason || '') };
  if (name === 'session.restriction') return { ...event, kind: 'restriction', active: Boolean(d.active), code: String(d.code || '') };
  if (name === 'outbox.delivered') {
    return {
      ...event,
      kind: 'outbox',
      outboxId: String(d.outboxId || ''),
      requestId: String(d.requestId || ''),
      customerId: String(d.customerId || ''),
      chat: String(d.chat || ''),
      messageId: String(d.messageId || ''),
      text: String(d.text || ''),
      status: String(d.status || 'sent'),
      at: Number(d.timestamp) > 0 ? Number(d.timestamp) : Date.parse(at),
    };
  }
  return null;
}

// The link's own records of one sub-site: its numbers, the deliveries, and what was sent for which request.
function openStore(file, now) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS account (id TEXT PRIMARY KEY, session TEXT NOT NULL UNIQUE, hook TEXT NOT NULL, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS event (seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, account TEXT NOT NULL, name TEXT NOT NULL, at TEXT NOT NULL, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sent (request TEXT PRIMARY KEY, digest TEXT NOT NULL, outcome TEXT, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS chat (account TEXT NOT NULL, chat TEXT NOT NULL, stamp INTEGER NOT NULL, imported INTEGER NOT NULL, PRIMARY KEY (account, chat));
    CREATE TABLE IF NOT EXISTS seen_message (account TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (account, id));
    CREATE TABLE IF NOT EXISTS sticker (
      id TEXT PRIMARY KEY,
      sha TEXT NOT NULL UNIQUE,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      source_wa TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      used_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS outbox (
      id TEXT PRIMARY KEY,
      account TEXT NOT NULL,
      chat TEXT NOT NULL,
      customer_id TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL,
      request_id TEXT NOT NULL UNIQUE,
      quoted_message_id TEXT NOT NULL DEFAULT '',
      mentions_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'cancelled')),
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      message_id TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      sent_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox(status, account, created_at);
    CREATE INDEX IF NOT EXISTS idx_event_account_name_seq ON event(account, name, seq);
    CREATE INDEX IF NOT EXISTS idx_event_name_seq ON event(name, seq);
    CREATE INDEX IF NOT EXISTS idx_event_ack_msg ON event(name, COALESCE(json_extract(body, '$.messageId'), json_extract(body, '$.id')), seq) WHERE name = 'message.ack';
    CREATE INDEX IF NOT EXISTS idx_event_chat_seq ON event(name, json_extract(body, '$.chatId'), seq);
    CREATE INDEX IF NOT EXISTS idx_event_msg_id ON event(COALESCE(json_extract(body, '$.messageId'), json_extract(body, '$.id')));
    CREATE INDEX IF NOT EXISTS idx_sent_at ON sent(at);
    CREATE INDEX IF NOT EXISTS idx_sticker_order ON sticker(used_at DESC, created_at DESC);
  `);
  try { db.exec("ALTER TABLE account ADD COLUMN slot TEXT NOT NULL DEFAULT '1'"); } catch {}
  try { db.exec('ALTER TABLE chat ADD COLUMN pinned INTEGER'); } catch {}
  try { db.exec('ALTER TABLE chat ADD COLUMN deep_synced INTEGER NOT NULL DEFAULT 0'); } catch {}
  try { db.exec('ALTER TABLE chat ADD COLUMN archived INTEGER'); } catch {}
  try { db.exec('ALTER TABLE chat ADD COLUMN muted INTEGER'); } catch {}
  try { db.exec('ALTER TABLE chat ADD COLUMN unread INTEGER'); } catch {}
  const normAccount = row => (row ? { ...row, slot: openwaSlots.normalizeSlot(row.slot) || openwaSlots.PRIMARY_SLOT } : row);
  const stamp = () => new Date(now()).toISOString();
  const walTimer = setInterval(() => { try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {} }, 6 * 60 * 60 * 1000);
  walTimer.unref();
  return {
    accounts: () => db.prepare('SELECT id, session, hook, slot FROM account ORDER BY at, id').all().map(normAccount),
    account: id => normAccount(db.prepare('SELECT id, session, hook, slot FROM account WHERE id = ?').get(id)),
    accountsInSlot: slot => {
      const s = openwaSlots.normalizeSlot(slot) || openwaSlots.PRIMARY_SLOT;
      return db.prepare("SELECT id, session, hook, slot FROM account WHERE COALESCE(NULLIF(slot, ''), '1') = ? ORDER BY at, id").all(s).map(normAccount);
    },
    accountOfSession: (session, slot = null) => {
      if (slot) {
        const s = openwaSlots.normalizeSlot(slot) || openwaSlots.PRIMARY_SLOT;
        return normAccount(db.prepare("SELECT id, session, hook, slot FROM account WHERE session = ? AND COALESCE(NULLIF(slot, ''), '1') = ?").get(session, s));
      }
      return normAccount(db.prepare('SELECT id, session, hook, slot FROM account WHERE session = ?').get(session));
    },
    addAccount: (id, session, hook, slot = openwaSlots.PRIMARY_SLOT) => {
      const s = openwaSlots.normalizeSlot(slot) || openwaSlots.PRIMARY_SLOT;
      return db.prepare('INSERT INTO account (id, session, hook, slot, at) VALUES (?, ?, ?, ?, ?)').run(id, session, hook, s, stamp());
    },
    updateAccountSlot: (id, session, hook, slot) => {
      const s = openwaSlots.normalizeSlot(slot) || openwaSlots.PRIMARY_SLOT;
      return db.prepare('UPDATE account SET session = ?, hook = ?, slot = ?, at = ? WHERE id = ?').run(session, hook, s, stamp(), id);
    },
    removeAccount: id => {
      db.prepare('DELETE FROM account WHERE id = ?').run(id);
      db.prepare('DELETE FROM chat WHERE account = ?').run(id);
      db.prepare('DELETE FROM seen_message WHERE account = ?').run(id);
    },
    markMessage: (account, id) => db.prepare('INSERT OR IGNORE INTO seen_message (account, id) VALUES (?, ?)').run(account, id),
    hasMessage: (account, id) => Boolean(db.prepare('SELECT 1 FROM seen_message WHERE account = ? AND id = ?').get(account, id)),
    // What is known of a chat: newest stamp, imported flag, synced chat flags, and whether deep backfill finished.
    chat: (account, chat) => db.prepare('SELECT stamp, imported, pinned, deep_synced, archived, muted, unread FROM chat WHERE account = ? AND chat = ?').get(account, chat),
    keepChat: (account, chat, stamp, imported, pinned = null, archived = null, muted = null, unread = null) => db.prepare(
      'INSERT INTO chat (account, chat, stamp, imported, pinned, archived, muted, unread) VALUES (?, ?, ?, ?, ?, ?, ?, ?) '
      + 'ON CONFLICT(account, chat) DO UPDATE SET stamp = MAX(stamp, excluded.stamp), imported = MAX(imported, excluded.imported), '
      + 'pinned = COALESCE(excluded.pinned, chat.pinned), archived = COALESCE(excluded.archived, chat.archived), '
      + 'muted = COALESCE(excluded.muted, chat.muted), unread = COALESCE(excluded.unread, chat.unread)'
    ).run(
      account, chat, stamp, imported ? 1 : 0,
      pinned === null ? null : (pinned ? 1 : 0),
      archived === null ? null : (archived ? 1 : 0),
      muted === null ? null : (muted ? 1 : 0),
      unread === null ? null : Math.max(0, Math.trunc(Number(unread) || 0))
    ),
    pendingDeepChats: account => db.prepare('SELECT chat FROM chat WHERE account = ? AND imported = 1 AND deep_synced < ? ORDER BY stamp DESC').all(account, DEEP_SYNC_VERSION).map(r => r.chat),
    markChatDeepSynced: (account, chat) => db.prepare('UPDATE chat SET deep_synced = ? WHERE account = ? AND chat = ?').run(DEEP_SYNC_VERSION, account, chat),
    setChatPinned: (account, chat, pinned) => db.prepare('UPDATE chat SET pinned = ? WHERE account = ? AND chat = ?').run(pinned ? 1 : 0, account, chat),
    setChatArchived: (account, chat, archived) => db.prepare('UPDATE chat SET archived = ? WHERE account = ? AND chat = ?').run(archived ? 1 : 0, account, chat),
    setChatMuted: (account, chat, muted) => db.prepare('UPDATE chat SET muted = ? WHERE account = ? AND chat = ?').run(muted ? 1 : 0, account, chat),
    setChatUnread: (account, chat, unread) => db.prepare(
      'INSERT INTO chat (account, chat, stamp, imported, unread) VALUES (?, ?, 0, 1, ?) '
      + 'ON CONFLICT(account, chat) DO UPDATE SET unread = excluded.unread'
    ).run(account, chat, Math.max(0, Math.trunc(Number(unread) || 0))),
    deleteChatRow: (account, chat) => db.prepare('DELETE FROM chat WHERE account = ? AND chat = ?').run(account, chat),
    pinnedChats: account => db.prepare('SELECT chat FROM chat WHERE account = ? AND pinned = 1').all(account).map(r => r.chat),
    archivedChats: account => db.prepare('SELECT chat FROM chat WHERE account = ? AND archived = 1').all(account).map(r => r.chat),
    mutedChats: account => db.prepare('SELECT chat FROM chat WHERE account = ? AND muted = 1').all(account).map(r => r.chat),
    unreadChats: account => {
      const out = {};
      for (const r of db.prepare('SELECT chat, unread FROM chat WHERE account = ? AND unread > 0').all(account)) out[r.chat] = r.unread;
      return out;
    },
    reconcileAccountPins: (account, pinnedIds) => {
      const set = new Set(pinnedIds);
      const current = db.prepare('SELECT chat FROM chat WHERE account = ? AND pinned = 1').all(account).map(r => r.chat);
      for (const id of current) if (!set.has(id)) db.prepare('UPDATE chat SET pinned = 0 WHERE account = ? AND chat = ?').run(account, id);
      for (const id of set) db.prepare('UPDATE chat SET pinned = 1 WHERE account = ? AND chat = ?').run(account, id);
    },
    reconcileAccountStates: (account, { pinnedIds, archivedIds, mutedIds, unreadMap }) => {
      const syncFlag = (col, ids) => {
        const set = new Set(ids);
        const cur = db.prepare(`SELECT chat FROM chat WHERE account = ? AND ${col} = 1`).all(account).map(r => r.chat);
        for (const id of cur) if (!set.has(id)) db.prepare(`UPDATE chat SET ${col} = 0 WHERE account = ? AND chat = ?`).run(account, id);
        for (const id of set) db.prepare(`UPDATE chat SET ${col} = 1 WHERE account = ? AND chat = ?`).run(account, id);
      };
      syncFlag('pinned', pinnedIds);
      syncFlag('archived', archivedIds);
      syncFlag('muted', mutedIds);
      const curUnread = db.prepare('SELECT chat, unread FROM chat WHERE account = ? AND unread > 0').all(account);
      for (const r of curUnread) if (!Object.hasOwn(unreadMap, r.chat)) db.prepare('UPDATE chat SET unread = 0 WHERE account = ? AND chat = ?').run(account, r.chat);
      for (const [id, cnt] of Object.entries(unreadMap)) db.prepare('UPDATE chat SET unread = ? WHERE account = ? AND chat = ?').run(Math.max(0, Math.trunc(Number(cnt) || 0)), account, id);
    },
    // Stores a delivery once; false when its key is already there.
    addEvent({ key, account, name, at, body }) {
      if (db.prepare('SELECT 1 FROM event WHERE key = ?').get(key)) return false;
      const seq = Number(db.prepare('INSERT INTO event (key, account, name, at, body) VALUES (?, ?, ?, ?, ?)').run(key, account, name, at, body).lastInsertRowid);
      if (seq % 1000 === 0) db.prepare('DELETE FROM event WHERE seq <= ?').run(seq - EVENTS_KEPT);
      return true;
    },
    eventsAfter: (seq, limit) => db.prepare('SELECT seq, account, name, at, body FROM event WHERE seq > ? ORDER BY seq LIMIT ?').all(seq, limit),
    // The receipts among the deliveries before seq that are about one of these messages: [{ seq, account, id, status }].
    receiptsBefore(seq, ids) {
      if (!ids.length) return [];
      const about = "COALESCE(json_extract(body, '$.messageId'), json_extract(body, '$.id'))";
      return db.prepare(`SELECT seq, account, ${about} AS id, json_extract(body, '$.status') AS status FROM event WHERE name = 'message.ack' AND seq < ? AND ${about} IN (${ids.map(() => '?').join(', ')})`).all(seq, ...ids);
    },
    lastEvent: () => db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM event').get().seq,
    request: id => db.prepare('SELECT request, digest, outcome FROM sent WHERE request = ?').get(id),
    addRequest: (id, digest) => db.prepare('INSERT INTO sent (request, digest, at) VALUES (?, ?, ?)').run(id, digest, stamp()),
    finishRequest: (id, outcome) => db.prepare('UPDATE sent SET outcome = ? WHERE request = ?').run(JSON.stringify(outcome), id),
    stickers: () => db.prepare('SELECT id, sha, mime, size, source_wa, created_at, used_at FROM sticker ORDER BY MAX(created_at, used_at) DESC, created_at DESC').all(),
    sticker: id => db.prepare('SELECT id, sha, mime, size, source_wa, created_at, used_at FROM sticker WHERE id = ?').get(id),
    stickerBySha: sha => db.prepare('SELECT id, sha, mime, size, source_wa, created_at, used_at FROM sticker WHERE sha = ?').get(sha),
    stickerCount: () => Number(db.prepare('SELECT COUNT(*) AS c FROM sticker').get()?.c || 0),
    addSticker: ({ id, sha, mime, size, sourceWa, createdAt }) => db.prepare(
      'INSERT INTO sticker (id, sha, mime, size, source_wa, created_at, used_at) VALUES (?, ?, ?, ?, ?, ?, 0)'
    ).run(id, sha, mime, size, sourceWa || '', createdAt),
    setStickerSourceWa: (id, sourceWa) => db.prepare("UPDATE sticker SET source_wa = ? WHERE id = ? AND source_wa = ''").run(sourceWa, id),
    touchSticker: (id, usedAt) => db.prepare('UPDATE sticker SET used_at = ? WHERE id = ?').run(usedAt, id),
    deleteSticker: id => Number(db.prepare('DELETE FROM sticker WHERE id = ?').run(id).changes || 0) > 0,
    outboxList: ({ limit = 100 } = {}) => db.prepare(
      `SELECT * FROM outbox WHERE status IN ('queued', 'sending', 'failed') OR (status = 'sent' AND sent_at >= ?) ORDER BY CASE status WHEN 'failed' THEN 0 WHEN 'queued' THEN 1 WHEN 'sending' THEN 2 ELSE 3 END, created_at DESC LIMIT ?`
    ).all(now() - 24 * 60 * 60 * 1000, Math.max(1, Math.min(200, Number(limit) || 100))),
    outboxGet: id => db.prepare('SELECT * FROM outbox WHERE id = ?').get(id),
    outboxByRequest: reqId => db.prepare('SELECT * FROM outbox WHERE request_id = ?').get(reqId),
    outboxDueForAccount: account => db.prepare(
      `SELECT * FROM outbox WHERE account = ? AND status = 'queued' ORDER BY created_at ASC LIMIT 50`
    ).all(account),
    outboxCounts: () => {
      const r = db.prepare(`SELECT COUNT(*) FILTER (WHERE status = 'queued') AS queued, COUNT(*) FILTER (WHERE status = 'failed') AS failed, COUNT(*) FILTER (WHERE status = 'sent') AS sent FROM outbox`).get();
      return { queued: Number(r?.queued || 0), failed: Number(r?.failed || 0), sent: Number(r?.sent || 0) };
    },
    outboxEnqueue: ({ id, account, chat, customerId = '', text, requestId, quotedMessageId = '', mentions = [], createdBy = '' }) => {
      const t = now();
      db.prepare(
        `INSERT INTO outbox (id, account, chat, customer_id, text, request_id, quoted_message_id, mentions_json, status, attempts, last_error, message_id, created_by, created_at, updated_at, sent_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, '', '', ?, ?, ?, 0)`
      ).run(id, account, chat, customerId, text, requestId, quotedMessageId, JSON.stringify(mentions || []), createdBy, t, t);
      return db.prepare('SELECT * FROM outbox WHERE id = ?').get(id);
    },
    outboxUpdate: (id, patch = {}) => {
      const sets = ['updated_at = ?'];
      const vals = [now()];
      for (const [k, col] of [['account', 'account'], ['status', 'status'], ['attempts', 'attempts'], ['lastError', 'last_error'], ['messageId', 'message_id'], ['sentAt', 'sent_at']]) {
        if (patch[k] !== undefined) { sets.push(`${col} = ?`); vals.push(patch[k]); }
      }
      vals.push(id);
      db.prepare(`UPDATE outbox SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
      return db.prepare('SELECT * FROM outbox WHERE id = ?').get(id);
    },
    close: () => { clearInterval(walTimer); try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {} db.close(); },
  };
}

// site is what site-api.cjs's create() returned; it says who is signed in.
// sync says how the link catches up: every (milliseconds between two rounds; 0 for none), pause (between two
// chats), delay (before a run that something triggered).
function create({ dir, siteId, site, apnsPush = null, now = () => Date.now(), sync = { every: SYNC_EVERY_MS, pause: SYNC_PAUSE_MS, delay: 3000 }, deepSync = { limit: DEEP_SYNC_LIMIT, pause: DEEP_SYNC_PAUSE_MS, delay: DEEP_SYNC_DELAY_MS, timeout: DEEP_SYNC_TIMEOUT_MS }, qrIdleMs = QR_IDLE_MS, isolateSlots = process.env.WA_SCRM_OPENWA_ISOLATE_SLOTS === '1' }) {
  const usePgLiveWa = Boolean(site?.pgBridge?.configured && site?.pgBridge?.liveDocs);
  const store = usePgLiveWa
    ? require('./v3-pg/pg-wa-store.cjs').createPgWaStore({
        siteId,
        pgBridge: site.pgBridge,
        now,
        eventsKept: EVENTS_KEPT,
        deepSyncVersion: DEEP_SYNC_VERSION,
      })
    : openStore(path.join(dir, `wa-${siteId}.db`), now);
  const waiting = new Set();
  const wake = () => { for (const release of [...waiting]) release(); };
  const readOverrides = new Map();
  const recordReadOverride = (account, chat, unread, seq) => {
    if (!account || !chat) return;
    readOverrides.set(`${account}|${chat}`, {
      unread: Math.max(0, Math.trunc(Number(unread) || 0)),
      seq: Math.max(0, Number(seq) || 0),
    });
  };
  const getReadOverride = (account, chat) => (account && chat ? (readOverrides.get(`${account}|${chat}`) || null) : null);
  const scanTimers = new Map();
  const clearScanTimer = account => {
    const timer = scanTimers.get(account);
    if (!timer) return;
    clearTimeout(timer);
    scanTimers.delete(account);
  };
  function envFileForSlot(rawSlot = openwaSlots.PRIMARY_SLOT) {
    const slot = openwaSlots.normalizeSlot(rawSlot) || openwaSlots.PRIMARY_SLOT;
    if (slot === openwaSlots.PRIMARY_SLOT) {
      if (process.env.WA_SCRM_OPENWA_ENV) return process.env.WA_SCRM_OPENWA_ENV;
      const n = openwaSlots.slotNames(siteId, slot);
      return n ? path.join(dir, n.settings) : '';
    }
    const n = openwaSlots.slotNames(siteId, slot);
    if (!n) return '';
    const inData = path.join(dir, n.settings);
    if (fs.existsSync(inData)) return inData;
    if (process.env.WA_SCRM_OPENWA_ENV) {
      const sibling = path.join(path.dirname(process.env.WA_SCRM_OPENWA_ENV), n.settings);
      if (fs.existsSync(sibling)) return sibling;
    }
    return inData;
  }
  function loadConfigForSlot(rawSlot = openwaSlots.PRIMARY_SLOT) {
    const slot = openwaSlots.normalizeSlot(rawSlot) || openwaSlots.PRIMARY_SLOT;
    const cfg = loadConfigFromFile(envFileForSlot(slot));
    return { ...cfg, slot };
  }
  function discoverConfiguredSlots() {
    const candidates = new Set([openwaSlots.PRIMARY_SLOT]);
    for (const s of openwaSlots.discoverSlotEnvFiles(dir, siteId)) candidates.add(s);
    if (process.env.WA_SCRM_OPENWA_ENV) {
      const envDir = path.dirname(process.env.WA_SCRM_OPENWA_ENV);
      if (envDir !== dir) {
        for (const s of openwaSlots.discoverSlotEnvFiles(envDir, siteId)) candidates.add(s);
      }
    }
    const found = [];
    for (const slot of [...candidates].sort(openwaSlots.compareSlots)) {
      const cfg = loadConfigForSlot(slot);
      if (cfg.configured) found.push(cfg);
    }
    return found;
  }
  function settingsForSlot(rawSlot = openwaSlots.PRIMARY_SLOT) {
    const cfg = loadConfigForSlot(rawSlot);
    if (!cfg.configured) throw problem('not-configured');
    return cfg;
  }
  function ensureAnyConfigured() {
    const list = discoverConfiguredSlots();
    if (!list.length) throw problem('not-configured');
    return list;
  }
  function settingsForRow(row) {
    return settingsForSlot(row?.slot || openwaSlots.PRIMARY_SLOT);
  }
  async function stopIdleQr(account, reason = 'qr-timeout') {
    clearScanTimer(account);
    const row = await store.account(account);
    if (!row) return { ok: true, stopped: false };
    const config = loadConfigForSlot(row.slot);
    if (!config.configured) return { ok: true, stopped: false };
    const session = await ask(config, 'GET', `/api/sessions/${row.session}`);
    if (session.status !== 200) return { ok: true, stopped: false };
    if (!['created', 'initializing', 'qr_ready'].includes(session.body?.status)) return { ok: true, stopped: false };
    const stopped = await ask(config, 'POST', `/api/sessions/${row.session}/stop`);
    if (stopped.status === 200 || stopped.status === 400) {
      console.log(`wa link stop account=${row.id} slot=${row.slot} reason=${reason}`);
      return { ok: true, stopped: stopped.status === 200 };
    }
    return { ok: true, stopped: false };
  }
  function armScanTimer(account, { reset = false } = {}) {
    if (qrIdleMs <= 0) return;
    if (!reset && scanTimers.has(account)) return;
    clearScanTimer(account);
    const timer = setTimeout(() => {
      scanTimers.delete(account);
      stopIdleQr(account, 'qr-timeout').catch(() => {});
    }, qrIdleMs);
    timer.unref();
    scanTimers.set(account, timer);
  }
  async function sweepIdleQr() {
    if (qrIdleMs <= 0) return;
    const rows = await store.accounts();
    if (!rows.length) return;
    const bySlot = new Map();
    for (const row of rows) {
      if (!bySlot.has(row.slot)) bySlot.set(row.slot, []);
      bySlot.get(row.slot).push(row);
    }
    for (const [slot, slotRows] of bySlot) {
      const config = loadConfigForSlot(slot);
      if (!config.configured) continue;
      let list;
      try { list = await ask(config, 'GET', '/api/sessions'); } catch { continue; }
      if (list.status !== 200 || !Array.isArray(list.body)) continue;
      for (const row of slotRows) {
        const session = list.body.find(s => s.id === row.session);
        if (session?.status === 'qr_ready') armScanTimer(row.id, { reset: false });
        else if (session && session.status !== 'created' && session.status !== 'initializing') clearScanTimer(row.id);
      }
    }
  }
  // Multiple devices/tabs of the same agent sub-site can subscribe to the event feed concurrently without kicking
  // each other off. An explicit { exclusive: true } claim still enforces single-client takeover when requested.
  const activeClients = new Map();
  const CLIENT_TTL_MS = 10 * 60 * 1000;
  let exclusiveHolder = null;
  const touchClient = id => {
    const nowMs = Date.now();
    activeClients.set(id, nowMs);
    if (activeClients.size > 32) {
      for (const [k, ts] of activeClients) if (nowMs - ts > CLIENT_TTL_MS) activeClients.delete(k);
    }
  };

  function signedIn(req) {
    const user = site.authenticate(req);
    if (!user) throw problem('not-signed-in');
    if (user.mustChangePassword) throw problem('password-change-required');
    if (user.role === 'tech') throw problem('forbidden');
    if (user.role === 'agent' && !userCanAccessSite(user, siteId)) throw problem('forbidden');
    return user;
  }
  function employee(req) {
    const user = signedIn(req);
    if (user.role !== 'agent') throw problem('read-only');
    return user;
  }
  function settings() {
    const list = discoverConfiguredSlots();
    if (!list.length) throw problem('not-configured');
    return list[0];
  }
  const sessionName = account => `${siteId}-${account}`;
  const accountPhones = new Map();
  const duplicateRejects = new Map();
  const DUPLICATE_REJECT_TTL_MS = 5 * 60 * 1000;
  function getDuplicateReject(account) {
    const rec = duplicateRejects.get(account);
    if (!rec) return null;
    if (now() - rec.at > DUPLICATE_REJECT_TTL_MS) {
      duplicateRejects.delete(account);
      return null;
    }
    return rec;
  }
  async function findDuplicatePhoneAccount(accountId, rawPhone) {
    const target = digits(rawPhone);
    if (target.length < 7) return null;
    try {
      const snap = typeof site?.readDocInternal === 'function'
        ? await site.readDocInternal(['accounts'])
        : (typeof site?.data?.read === 'function' ? site.data.read() : null);
      const docAccounts = Array.isArray(snap?.data?.accounts) ? snap.data.accounts : [];
      for (const a of docAccounts) {
        if (!a || !a.id || a.id === accountId) continue;
        const d = digits(a.number || a.phone);
        if (d.length >= 7 && d === target) {
          return {
            id: String(a.id),
            name: String(a.name || ''),
            number: String(a.number || '+' + d),
            state: String(a.state || ''),
            linked: Boolean(a.linked),
          };
        }
      }
    } catch {}
    try {
      const rows = await store.accounts();
      for (const r of rows) {
        if (!r?.id || r.id === accountId) continue;
        const known = digits(accountPhones.get(r.id) || '');
        if (known.length >= 7 && known === target) {
          return {
            id: String(r.id),
            name: '',
            number: '+' + known,
            state: 'online',
            linked: true,
          };
        }
      }
    } catch {}
    return null;
  }
  async function rejectDuplicatePhoneBinding(row, config, rawPhone, dup) {
    const ph = digits(rawPhone);
    const payload = {
      phone: ph,
      existingAccountId: dup.id,
      existingAccountName: dup.name || '',
      existingNumber: dup.number || (ph ? '+' + ph : ''),
      existingState: dup.state || '',
    };
    duplicateRejects.set(row.id, { ...payload, at: now() });
    clearScanTimer(row.id);
    accountPhones.delete(row.id);
    if (config?.configured && row.session) {
      await ask(config, 'POST', `/api/sessions/${row.session}/logout`).catch(() => {});
      await ask(config, 'DELETE', `/api/sessions/${row.session}`).catch(() => {});
    }
    await store.removeAccount(row.id);
    const deepTimer = deepTimers.get(row.id);
    if (deepTimer) {
      clearTimeout(deepTimer);
      timers.delete(deepTimer);
      deepTimers.delete(row.id);
    }
    console.warn(`wa link blocked duplicate-phone account=${row.id} existing=${dup.id} slot=${row.slot}`);
    return payload;
  }
  const view = (account, session, missing = 'missing') => {
    const ph = digits(session?.phone);
    if (ph) accountPhones.set(account, ph);
    return {
      account, state: session ? STATES[session.status] || 'offline' : missing, phone: ph, name: String(session?.pushName || ''),
      error: String(session?.lastError || ''), restricted: Boolean(session?.restriction),
    };
  };

  // ---- the media of a message ----
  const mediaDir = path.join(dir, `wa-media-${siteId}`);
  const mediaKey = (account, chat, id) => crypto.createHash('sha256').update(`${account}\n${chat}\n${id}`).digest('hex');
  const mediaType = value => String(value || '').split(';')[0].trim().toLowerCase();
  function mediaKept(key) {
    try {
      return { ...JSON.parse(fs.readFileSync(path.join(mediaDir, key + '.json'), 'utf8')), bytes: fs.readFileSync(path.join(mediaDir, key + '.bin')) };
    } catch {
      return null;
    }
  }
  // The note is written last: a file without its note counts as not kept and is fetched again.
  // Any transcript already saved beside the file is preserved so a history fallback never wipes it.
  function mediaKeep(key, { mime, name, bytes }) {
    fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
    let prev = null;
    try {
      prev = JSON.parse(fs.readFileSync(path.join(mediaDir, key + '.json'), 'utf8'));
    } catch {}
    fs.writeFileSync(path.join(mediaDir, key + '.bin'), bytes, { mode: 0o600 });
    const note = { mime, name, ...(typeof prev?.transcript === 'string' && prev.transcript ? { transcript: prev.transcript } : {}) };
    fs.writeFileSync(path.join(mediaDir, key + '.json'), JSON.stringify(note), { mode: 0o600 });
  }
  // The words of a kept voice note go into its note.
  function mediaKeepText(key, { mime, name }, transcript) {
    fs.writeFileSync(path.join(mediaDir, key + '.json'), JSON.stringify({ mime, name, transcript }), { mode: 0o600 });
  }
  async function mediaAsk(config, pathname) {
    let response;
    try {
      response = await fetch(config.baseUrl + pathname, { headers: { 'X-API-Key': config.key }, signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS) });
    } catch {
      throw problem('gateway-unreachable');
    }
    if (response.status === 401 || response.status === 403) throw problem('gateway-refused');
    return response;
  }
  const mediaMissing = new Map();
  const mediaReading = new Map();
  // Fetches the media of one message and keeps it. OpenWA holds a copy of what came in or went out while it was
  // linked. For a message that was fetched while catching up there is no such copy: the latest messages of the
  // chat are read again with their media, and everything that comes with that answer is kept, so that one read
  // serves the whole conversation. Returns what was kept, or null when the media cannot be had.
  async function mediaFetch(config, row, chat, id) {
    const base = `/api/sessions/${row.session}/messages/${encodeURIComponent(chat)}`;
    const key = mediaKey(row.id, chat, id);
    const stored = await mediaAsk(config, `${base}/${encodeURIComponent(id)}/media`);
    if (stored.status === 200) {
      const bytes = Buffer.from(await stored.arrayBuffer());
      if (!bytes.length || bytes.length > MEDIA_MAX) return null;
      let name = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(stored.headers.get('content-disposition') || '')?.[1] || '';
      try {
        name = decodeURIComponent(name);
      } catch {}
      mediaKeep(key, { mime: mediaType(stored.headers.get('content-type')), name, bytes });
      console.log(`wa media ok account=${row.id} source=stored bytes=${bytes.length}`);
      return mediaKept(key);
    }
    await stored.arrayBuffer().catch(() => {});
    if (stored.status !== 404) throw problem('gateway-failed');
    const reading = row.id + ' ' + chat;
    if (!mediaReading.has(reading)) {
      mediaReading.set(reading, (async () => {
        const answer = await mediaAsk(config, `${base}/history?limit=${MEDIA_MESSAGES}&includeMedia=true`);
        if (answer.status !== 200) {
          await answer.arrayBuffer().catch(() => {});
          if (answer.status === 409) throw problem('not-connected');
          throw problem('gateway-failed');
        }
        const list = await answer.json().catch(() => null);
        let files = 0, total = 0;
        for (const m of Array.isArray(list) ? list : []) {
          if (!m || typeof m.id !== 'string' || !MESSAGE.test(m.id) || typeof m.media?.data !== 'string') continue;
          const bytes = Buffer.from(m.media.data, 'base64');
          if (!bytes.length || bytes.length > MEDIA_MAX) continue;
          mediaKeep(mediaKey(row.id, chat, m.id), { mime: mediaType(m.media.mimetype), name: String(m.media.filename || ''), bytes });
          files += 1;
          total += bytes.length;
        }
        console.log(`wa media ok account=${row.id} source=history files=${files} bytes=${total}`);
      })().finally(() => mediaReading.delete(reading)));
    }
    await mediaReading.get(reading);
    return mediaKept(key);
  }
  // The media of one message: what was kept, or what OpenWA has now. Fails with the reason when there is none.
  async function mediaOf(account, chat, id) {
    if (!ACCOUNT.test(account) || !CHAT.test(chat) || !MESSAGE.test(id)) throw problem('invalid-request');
    const key = mediaKey(account, chat, id);
    let found = mediaKept(key);
    if (!found) {
      if ((mediaMissing.get(key) || 0) > now()) throw problem('media-unavailable');
      const row = await store.account(account);
      if (!row) throw problem('unknown-account');
      found = await mediaFetch(settingsForRow(row), row, chat, id);
      if (!found) {
        mediaMissing.set(key, now() + MEDIA_RETRY_MS);
        throw problem('media-unavailable');
      }
    }
    return found;
  }
  // Answers with the file itself. Only what mediaKind recognises is shown inside the page; everything else, and
  // anything asked for with download=1, is handed over as a download under its own name.
  function resolveIncomingChat(raw) {
    return piiGuard.resolveChatToken(dir, typeof raw === 'string' ? raw.trim() : '');
  }
  function resolveIncomingMessageId(raw) {
    return piiGuard.resolveMessageId(dir, typeof raw === 'string' ? raw.trim() : '');
  }
  function maskOutcomeForViewer(outcome, actor) {
    if (!outcome || typeof outcome !== 'object') return outcome;
    const vm = piiGuard.getEffectiveViewerMode(dir, actor);
    if (!vm.isMasked || !outcome.messageId) return outcome;
    return { ...outcome, messageId: piiGuard.tokenizeMessageId(dir, outcome.messageId) };
  }

  function sanitizeWaEventForViewer(ev, vm) {
    if (!ev || !vm?.isMasked) return ev;
    if (ev.kind === 'state' || ev.kind === 'restriction') return ev;
    const out = { ...ev };
    if (out.id) out.id = piiGuard.tokenizeMessageId(dir, out.id);
    if (ev.kind === 'receipt') return out;
    if (out.chat) out.chat = piiGuard.tokenizeChatId(dir, out.chat);
    if (out.sender) out.sender = piiGuard.tokenizeChatId(dir, out.sender);
    if (out.author) out.author = piiGuard.tokenizeChatId(dir, out.author);
    if (out.phone) out.phone = piiGuard.maskPhone(out.phone);
    if (out.senderPhone) out.senderPhone = piiGuard.maskPhone(out.senderPhone);
    if (out.name) out.name = piiGuard.maskDisplayName(out.name, { fallbackPhone: ev.phone });
    if (out.senderName) out.senderName = piiGuard.maskDisplayName(out.senderName, { fallbackPhone: ev.senderPhone });
    if (out.quoted && typeof out.quoted === 'object') {
      out.quoted = {
        ...out.quoted,
        ...(out.quoted.id ? { id: piiGuard.tokenizeMessageId(dir, out.quoted.id) } : {}),
        ...(vm.bodyMasking && typeof out.quoted.body === 'string' ? { body: piiGuard.maskBodyText(out.quoted.body) } : {}),
      };
    }
    if (Array.isArray(out.mentionedIds) && out.mentionedIds.length) {
      if (typeof out.text === 'string' && out.text && out.text.includes('@')) {
        const grp = groupInfoCache.get(`${ev.account}:${ev.chat}`)?.result;
        const parts = Array.isArray(grp?.participants) ? grp.participants : [];
        if (parts.length) {
          for (const rawMid of ev.mentionedIds) {
            const up = String(rawMid || '').split('@')[0];
            if (!up || !out.text.includes('@' + up)) continue;
            const hit = parts.find(p => p.id === rawMid || (p.number && p.number === up) || (p.id && p.id.split('@')[0] === up));
            if (hit?.name) {
              const safeName = piiGuard.maskDisplayName(hit.name, { fallbackPhone: hit.number });
              if (safeName) out.text = out.text.split('@' + up).join('@' + safeName);
            }
          }
        }
      }
      out.mentionedIds = out.mentionedIds.map(id => piiGuard.tokenizeChatId(dir, id));
    }
    if (vm.bodyMasking) {
      if (typeof out.text === 'string' && out.text) out.text = piiGuard.maskBodyText(out.text);
    }
    return out;
  }

  // Resolves outgoing WhatsApp group @mentions (accepting raw JIDs or masked wac_ tokens, either string[] or
  // { id, display }[]), rewrites @display into WhatsApp wire format @<jidUserPart> for individual mentions,
  // and returns { wireText, mentionJids } so OpenWA triggers native WhatsApp mention highlights & notifications.
  function resolveOutgoingMentions(rawText, rawMentions) {
    if (!Array.isArray(rawMentions) || !rawMentions.length) return { wireText: rawText, mentionJids: [] };
    const seen = new Set();
    const mentionJids = [];
    const replacements = [];
    for (const entry of rawMentions.slice(0, 200)) {
      const rawId = typeof entry === 'string' ? entry : (entry && typeof entry.id === 'string' ? entry.id : '');
      const display = entry && typeof entry === 'object' && typeof entry.display === 'string' ? entry.display.trim().slice(0, 80) : '';
      const isAll = Boolean(entry && typeof entry === 'object' && entry.all);
      const resolved = resolveIncomingChat(rawId.trim());
      if (!DIRECT_CHAT.test(resolved)) continue;
      if (!seen.has(resolved)) {
        seen.add(resolved);
        mentionJids.push(resolved);
      }
      if (!isAll && display) {
        const userPart = resolved.split('@')[0];
        if (userPart) replacements.push({ display, userPart });
      }
    }
    let wireText = String(rawText || '');
    if (replacements.length) {
      // Replace longest display names first to avoid partial prefix collisions (e.g. "@VialCove 李军" before "@VialCove").
      replacements.sort((a, b) => b.display.length - a.display.length);
      for (const { display, userPart } of replacements) {
        const needle = '@' + display;
        if (wireText.includes(needle)) wireText = wireText.split(needle).join('@' + userPart);
      }
    }
    return { wireText, mentionJids };
  }

  async function media(req, url, res) {
    signedIn(req);
    const found = await mediaOf(url.searchParams.get('account') || '', resolveIncomingChat(url.searchParams.get('chat') || ''), resolveIncomingMessageId(url.searchParams.get('id') || ''));
    const kind = mediaKind(found.bytes, found.mime);
    const shown = Boolean(kind) && url.searchParams.get('download') !== '1';
    const name = found.name || (kind ? 'whatsapp.' + MEDIA_FILE[kind] : 'whatsapp-file');
    res.writeHead(200, {
      'Content-Type': shown ? kind : 'application/octet-stream',
      'Content-Length': found.bytes.length,
      'Content-Disposition': shown ? 'inline' : `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'",
      'Cache-Control': 'private, max-age=31536000, immutable',
    });
    res.end(found.bytes);
    return SENT;
  }
  // ---- private sticker favorites (per sub-site, deduplicated by sha256) ----
  const stickerDir = path.join(dir, `wa-stickers-${siteId}`);
  function stickerPathOf(id) {
    if (!STICKER_ID.test(id)) throw problem('invalid-request');
    return path.join(stickerDir, `${id}.bin`);
  }
  function writeStickerAtomic(id, bytes) {
    fs.mkdirSync(stickerDir, { recursive: true, mode: 0o700 });
    const target = stickerPathOf(id);
    const tmp = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, bytes, { mode: 0o600 });
    fs.renameSync(tmp, target);
    try { fs.chmodSync(target, 0o600); } catch {}
  }
  function removeStickerFile(id) {
    try { fs.unlinkSync(stickerPathOf(id)); } catch {}
  }
  function presentSticker(r) {
    return {
      id: r.id,
      sha: r.sha,
      mime: r.mime,
      size: Number(r.size) || 0,
      sourceWa: String(r.source_wa || ''),
      createdAt: Number(r.created_at) || 0,
      usedAt: Number(r.used_at) || 0,
      url: `/api/wa/sticker-file?id=${encodeURIComponent(r.id)}`,
    };
  }
  async function saveStickerBytes(bytes, declaredMime = '', sourceWa = '') {
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw problem('invalid-request');
    if (bytes.length > STICKER_MAX_BYTES) throw problem('too-long');
    const kind = mediaKind(bytes, mediaType(declaredMime));
    if (!kind || !STICKER_MIMES.has(kind)) throw problem('not-image');
    const sha = crypto.createHash('sha256').update(bytes).digest('hex');
    const existing = await store.stickerBySha(sha);
    if (existing) {
      if (!fs.existsSync(stickerPathOf(existing.id))) writeStickerAtomic(existing.id, bytes);
      if (sourceWa && !existing.source_wa) {
        await store.setStickerSourceWa(existing.id, sourceWa);
        existing.source_wa = sourceWa;
      }
      return { added: false, sticker: presentSticker(existing) };
    }
    if ((await store.stickerCount()) >= STICKER_MAX_COUNT) throw problem('sticker-limit');
    const id = `stk_${crypto.randomBytes(8).toString('hex')}`;
    const createdAt = now();
    writeStickerAtomic(id, bytes);
    try {
      await store.addSticker({ id, sha, mime: kind, size: bytes.length, sourceWa, createdAt });
    } catch (error) {
      removeStickerFile(id);
      const race = await store.stickerBySha(sha);
      if (race) return { added: false, sticker: presentSticker(race) };
      throw error;
    }
    return { added: true, sticker: presentSticker({ id, sha, mime: kind, size: bytes.length, source_wa: sourceWa, created_at: createdAt, used_at: 0 }) };
  }
  async function stickerFile(req, url, res) {
    employee(req);
    const id = url.searchParams.get('id') || '';
    if (!STICKER_ID.test(id)) throw problem('invalid-request');
    const row = await store.sticker(id);
    if (!row) throw problem('sticker-not-found');
    let bytes;
    try {
      bytes = fs.readFileSync(stickerPathOf(id));
    } catch {
      throw problem('sticker-not-found');
    }
    const kind = mediaKind(bytes, row.mime);
    if (!kind || !STICKER_MIMES.has(kind)) throw problem('not-image');
    res.writeHead(200, {
      'Content-Type': kind,
      'Content-Length': bytes.length,
      'Content-Disposition': 'inline',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'",
      'Cache-Control': 'private, max-age=31536000, immutable',
    });
    res.end(bytes);
    return SENT;
  }
  // ---- the picture of a customer ----
  // The profile picture WhatsApp shows for a chat. OpenWA names its address; the picture is fetched from there —
  // from WhatsApp's own servers or from the gateway itself, nowhere else — and kept beside the media. After a
  // day it is looked up again; until then, and whenever it cannot be looked up, what was kept is handed out. A
  // chat without a picture (none set, or hidden from this number) is kept as that. Lookups go one after the
  // other, and two requests for the same chat share one.
  const avatarKey = (account, chat) => crypto.createHash('sha256').update(`avatar\n${account}\n${chat}`).digest('hex');
  function avatarKept(key) {
    try {
      const note = JSON.parse(fs.readFileSync(path.join(mediaDir, key + '.json'), 'utf8'));
      return { ...note, bytes: note.none ? null : fs.readFileSync(path.join(mediaDir, key + '.bin')) };
    } catch {
      return null;
    }
  }
  // The note is written last, as for media.
  // OpenWA is treated as a low-availability pipe: once a real image was captured, a later `none`
  // response (privacy / rate-limit / account swap) NEVER deletes the saved `.bin` file.
  function avatarKeep(key, picture, chat = '') {
    fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
    if (picture) {
      fs.writeFileSync(path.join(mediaDir, key + '.bin'), picture.bytes, { mode: 0o600 });
      fs.writeFileSync(path.join(mediaDir, key + '.json'), JSON.stringify({ mime: picture.mime, at: now() }), { mode: 0o600 });
      if (chat) {
        try {
          avatarVault.saveAvatar(dir, { chat }, { bytes: picture.bytes, source: 'openwa', now: now() });
        } catch {}
      }
      return;
    }
    const prev = avatarKept(key);
    if (prev?.bytes && prev.bytes.length > 0) {
      fs.writeFileSync(path.join(mediaDir, key + '.json'), JSON.stringify({ mime: prev.mime || 'image/jpeg', at: now(), pipeNoneAt: now() }), { mode: 0o600 });
      return;
    }
    fs.writeFileSync(path.join(mediaDir, key + '.json'), JSON.stringify({ none: true, at: now() }), { mode: 0o600 });
  }
  // Looks a picture up: { mime, bytes }, null when the chat has none, or a failure when that cannot be told now.
  async function avatarLook(config, row, chat) {
    const endpoint = GROUP_CHAT.test(chat)
      ? `/api/sessions/${row.session}/groups/${encodeURIComponent(chat)}/picture`
      : `/api/sessions/${row.session}/contacts/${encodeURIComponent(chat)}/profile-picture`;
    const answer = await ask(config, 'GET', endpoint);
    if (answer.status !== 200) throw problem(answer.status === 409 ? 'not-connected' : 'gateway-failed');
    let address = null;
    try {
      address = new URL(answer.body?.url);
    } catch {}
    if (!address) return null;
    if (address.origin !== new URL(config.baseUrl).origin && !(address.protocol === 'https:' && AVATAR_HOSTS.test(address.hostname))) throw problem('gateway-failed');
    let response;
    try {
      response = await fetch(address, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw problem('gateway-unreachable');
    }
    if (!response.ok || Number(response.headers.get('content-length')) > AVATAR_MAX) {
      await response.body?.cancel().catch(() => {});
      throw problem('gateway-failed');
    }
    const bytes = Buffer.from(await response.arrayBuffer()), mime = mediaKind(bytes);
    if (bytes.length > AVATAR_MAX || !mime?.startsWith('image/')) throw problem('gateway-failed');
    return { mime, bytes };
  }
  const avatarMissing = new Map(), avatarLooking = new Map();
  let avatarLine = Promise.resolve();
  // When a newly bound / migrated account gets no avatar from WhatsApp (e.g. customer privacy = "My Contacts"),
  // fall back cleanly to: (1) a cached `.bin` already on disk under a sibling account of this site, or
  // (2) the durable SCRM customer avatar vault (<dir>/crm-avatars/), surviving account deletion & cross-site swaps.
  async function avatarFallbackFromSiblingAccounts(account, chat) {
    try {
      for (const other of await store.accounts()) {
        if (!other?.id || other.id === account) continue;
        const otherKept = avatarKept(avatarKey(other.id, chat));
        if (otherKept?.bytes && otherKept.bytes.length > 0) return otherKept;
      }
    } catch {}
    try {
      const durable = avatarVault.lookupAvatar(dir, { chat });
      if (durable?.bytes && durable.bytes.length > 0) return durable;
    } catch {}
    return null;
  }
  // The picture of one chat as it is handed out now: manual SCRM avatar always wins; otherwise what was kept
  // (refreshed after a day when online, never deleted on `none`), with sibling + durable vault fallback.
  async function avatarOf(account, chat, { cachedOnly = false } = {}) {
    if (!ACCOUNT.test(account) || !CHAT.test(chat)) throw problem('invalid-request');
    const row = await store.account(account);
    if (!row) throw problem('unknown-account');
    try {
      const manual = avatarVault.lookupAvatar(dir, { chat }, { manualOnly: true });
      if (manual?.bytes && manual.bytes.length > 0) return manual;
    } catch {}
    const key = avatarKey(account, chat), kept = avatarKept(key);
    if (cachedOnly) {
      return (kept?.bytes ? kept : null) || (await avatarFallbackFromSiblingAccounts(account, chat)) || kept;
    }
    if ((kept && now() - kept.at < AVATAR_FRESH_MS) || (avatarMissing.get(key) || 0) > now()) {
      return (kept?.bytes ? kept : null) || (await avatarFallbackFromSiblingAccounts(account, chat)) || kept;
    }
    if (!avatarLooking.has(key)) {
      const config = settingsForRow(row), looked = avatarLine.then(() => avatarLook(config, row, chat));
      avatarLine = looked.catch(() => {});
      avatarLooking.set(key, looked.then(picture => {
        avatarKeep(key, picture, chat);
        console.log(`wa avatar ok account=${row.id} ${picture ? 'bytes=' + picture.bytes.length : 'none'}`);
      }, error => {
        avatarMissing.set(key, now() + MEDIA_RETRY_MS);
        console.error(`wa avatar failed account=${row.id} error=${error.code || error.name}`);
      }).finally(() => avatarLooking.delete(key)));
    }
    await avatarLooking.get(key);
    const fresh = avatarKept(key);
    return (fresh?.bytes ? fresh : null) || (await avatarFallbackFromSiblingAccounts(account, chat)) || fresh;
  }
  // Answers with the picture, or with "no content" when the chat has none or nothing can be told now: the page
  // then leaves the initials. Empty 204 responses use `no-store` so browsers never pin a stale missing avatar.
  async function avatar(req, url, res) {
    signedIn(req);
    const found = await avatarOf(url.searchParams.get('account') || '', resolveIncomingChat(url.searchParams.get('chat') || ''), { cachedOnly: url.searchParams.get('cached') === '1' });
    const kind = found?.bytes ? mediaKind(found.bytes) : null, shown = Boolean(kind?.startsWith('image/'));
    res.writeHead(shown ? 200 : 204, {
      ...(shown ? { 'Content-Type': kind, 'Content-Length': found.bytes.length } : {}),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'",
      'Cache-Control': shown ? 'private, max-age=3600' : 'no-store',
    });
    res.end(shown ? found.bytes : undefined);
    return SENT;
  }
  // The words of a voice note or sound file. The speech service is asked once for each: the text is kept beside
  // the file, and two requests for the same voice note at the same time share one call.
  const transcribing = new Map();
  async function transcribe(req) {
    const actor = employee(req);
    const vm = piiGuard.getEffectiveViewerMode(dir, actor);
    const body = await readJson(req);
    const account = String(body.account || ''), chat = resolveIncomingChat(String(body.chat || '')), id = resolveIncomingMessageId(String(body.id || ''));
    const found = await mediaOf(account, chat, id);
    if (typeof found.transcript === 'string') return { text: vm.bodyMasking ? piiGuard.maskBodyText(found.transcript) : found.transcript };
    const kind = mediaKind(found.bytes, found.mime);
    if (!kind || !kind.startsWith('audio/')) throw problem('not-audio');
    const key = mediaKey(account, chat, id);
    if (!transcribing.has(key)) {
      transcribing.set(key, transcribeAudio(found.bytes, kind).then(text => {
        if (text) mediaKeepText(key, found, text);
        console.log(`wa transcribe ${text ? 'ok' : 'empty'} account=${account} bytes=${found.bytes.length} chars=${text.length}`);
        return text;
      }, error => {
        console.error(`wa transcribe failed account=${account} error=${error.message}`);
        throw problem(error.message === 'not-configured' ? 'not-configured' : error.message === 'unsupported-audio' ? 'not-audio' : error.message === 'too-long' ? 'too-long' : 'transcription-failed');
      }).finally(() => transcribing.delete(key)));
    }
    const text = await transcribing.get(key);
    if (!text) throw problem('no-speech');
    return { text: vm.bodyMasking ? piiGuard.maskBodyText(text) : text };
  }

  async function resolveSlotForNewAccount(preferredSlot = '') {
    const configured = discoverConfiguredSlots();
    if (!configured.length) throw problem('not-configured');
    const strict = Boolean(isolateSlots) || configured.length > 1 || Boolean(preferredSlot);
    if (preferredSlot) {
      const norm = openwaSlots.normalizeSlot(preferredSlot);
      if (!norm) throw problem('invalid-request');
      const cfg = configured.find(c => c.slot === norm);
      if (!cfg) throw problem('slot-not-ready');
      if (strict && (await store.accountsInSlot(norm)).length > 0) throw problem('slot-occupied');
      return cfg;
    }
    let empty = null;
    for (const c of configured) {
      if ((await store.accountsInSlot(c.slot)).length === 0) { empty = c; break; }
    }
    if (empty) return empty;
    if (strict) throw problem('slot-required');
    return configured[0];
  }

  async function provisionSessionOnSlot(config, account) {
    const made = await ask(config, 'POST', '/api/sessions', { name: sessionName(account) });
    let session = made.status === 201 ? made.body?.id : null;
    if (made.status === 409) {
      const list = await ask(config, 'GET', '/api/sessions');
      session = (Array.isArray(list.body) ? list.body : []).find(s => s.name === sessionName(account))?.id;
    }
    if (!session) throw problem('gateway-failed');
    await openwaProxy.bindNewSessionIfEnabled({
      dir,
      siteId,
      slot: config.slot,
      sessionId: session,
      relayPort: Number(process.env.WA_SCRM_EGRESS_PROXY_PORT || openwaProxy.DEFAULT_RELAY_PORT),
    }).catch(() => {});
    const hooks = await ask(config, 'GET', `/api/sessions/${session}/webhooks`);
    for (const old of (Array.isArray(hooks.body) ? hooks.body : []).filter(h => h.url === config.hookUrl)) await ask(config, 'DELETE', `/api/sessions/${session}/webhooks/${old.id}`);
    const hook = await ask(config, 'POST', `/api/sessions/${session}/webhooks`, { url: config.hookUrl, events: EVENTS, secret: config.hookSecret, retryCount: 5 });
    if (hook.status !== 201 || !hook.body?.id) throw problem('gateway-failed');
    return { session, hookId: hook.body.id };
  }

  // The number's record. When there is none yet, picks a free isolated OpenWA container slot (enforcing 1 account
  // per container whenever isolation is active) and creates its session + webhook there.
  async function ensureAccount(account, preferredSlot = '') {
    const known = await store.account(account);
    if (known) return { row: known, config: settingsForRow(known) };
    const config = await resolveSlotForNewAccount(preferredSlot);
    const { session, hookId } = await provisionSessionOnSlot(config, account);
    await store.addAccount(account, session, hookId, config.slot);
    return { row: await store.account(account), config };
  }

  // The number's state for the page; while it waits for the scan, with the QR code.
  async function linkView(config, row, session) {
    const state = view(row.id, session);
    if (state.state === 'online' && state.phone) {
      const dup = await findDuplicatePhoneAccount(row.id, state.phone);
      if (dup) {
        const payload = await rejectDuplicatePhoneBinding(row, config, state.phone, dup);
        throw problem('duplicate-phone', { payload });
      }
    }
    if (state.state !== 'scan') return state;
    const qr = await ask(config, 'GET', `/api/sessions/${row.session}/qr`);
    return { ...state, qr: qr.status === 200 ? String(qr.body?.qrCode || '') : '' };
  }

  async function probeAllConfiguredSlots() {
    const configured = discoverConfiguredSlots();
    if (!configured.length) {
      const primary = loadConfigForSlot(openwaSlots.PRIMARY_SLOT);
      return { configured: false, reason: primary.reason, slotConfigs: [], sessionsBySlot: new Map() };
    }
    const sessionsBySlot = new Map();
    await Promise.all(configured.map(async cfg => {
      let sessions = null;
      try {
        const list = await ask(cfg, 'GET', '/api/sessions');
        if (list.status === 200 && Array.isArray(list.body)) sessions = list.body;
      } catch (error) {
        if (!error.code) throw error;
      }
      sessionsBySlot.set(cfg.slot, sessions);
    }));
    return { configured: true, slotConfigs: configured, sessionsBySlot };
  }

  async function handleHook(req, rawSlot = openwaSlots.PRIMARY_SLOT) {
    const slot = openwaSlots.normalizeSlot(rawSlot) || openwaSlots.PRIMARY_SLOT;
    const config = settingsForSlot(slot);
    const raw = await readRaw(req, MAX_HOOK_BODY);
    if (!signed(raw, req.headers['x-openwa-signature'], config.hookSecret)) throw problem('bad-signature');
    let delivery = null;
    try {
      delivery = JSON.parse(raw.toString('utf8'));
    } catch {}
    if (!delivery || typeof delivery.event !== 'string' || typeof delivery.sessionId !== 'string' || typeof delivery.idempotencyKey !== 'string' || !delivery.idempotencyKey) throw problem('invalid-request');
    const row = await store.accountOfSession(delivery.sessionId, slot);
    if (!row || !EVENTS.includes(delivery.event)) return { ok: true, stored: false };
    const data = delivery.data && typeof delivery.data === 'object' ? delivery.data : {};
    // Baseline guard: block re-binding the same WhatsApp phone number onto a second slot within the same workspace.
    if (delivery.event === 'session.authenticated' || (delivery.event === 'session.status' && data.status === 'ready')) {
      let hookPhone = digits(data.phone || '');
      if (!hookPhone && row.session) {
        try {
          const sess = await ask(config, 'GET', `/api/sessions/${row.session}`);
          if (sess.status === 200) hookPhone = digits(sess.body?.phone || '');
        } catch {}
      }
      if (hookPhone) {
        const dup = await findDuplicatePhoneAccount(row.id, hookPhone);
        if (dup) {
          await rejectDuplicatePhoneBinding(row, config, hookPhone, dup);
          return { ok: true, stored: false, rejected: 'duplicate-phone' };
        }
        accountPhones.set(row.id, hookPhone);
      }
    }
    // The bytes of a picture or a recording are not kept here; they are fetched from OpenWA when needed.
    if (data.media && typeof data.media === 'object') delete data.media.data;
    const at = Number.isNaN(Date.parse(delivery.timestamp)) ? new Date(now()).toISOString() : new Date(delivery.timestamp).toISOString();
    const stored = await store.addEvent({ key: delivery.idempotencyKey, account: row.id, name: delivery.event, at, body: JSON.stringify(data) });
    if (stored) {
      console.log(`wa hook stored event=${delivery.event} account=${row.id} slot=${slot}`);
      wake();
      // Record webhook message IDs for deduplication without advancing chat.stamp, so the next catch-up still verifies
      // history and recovers any earlier or same-second message whose webhook dropped.
      if ((delivery.event === 'message.received' || delivery.event === 'message.sent') && typeof data.id === 'string' && data.id) {
        await store.markMessage(row.id, data.id);
        const msgChat = String(data.chatId || (data.fromMe ? data.to : data.from) || '');
        if ((data.hasMedia || data.media) && msgChat && CHAT.test(msgChat) && MESSAGE.test(data.id)) {
          scheduleWarmMediaArchive(row, msgChat, data.id);
        }
        if (sync.every > 0 && isGroupChatId(msgChat) && !(await store.chat(row.id, msgChat))) syncSoon(row.id);
        if (msgChat && !isGroupChatId(msgChat)) {
          const rawMsgText = String(data.body || data.text || data.caption || (data.media ? `[${data.media.mimetype || 'media'}]` : ''));
          const hookAdRef = normalizeAdReferral(data.adReferral || data.referral || data.ctwaContext);
          let resolvedHookPhone = String(data.senderPhone || '').trim();
          if (!resolvedHookPhone && msgChat.endsWith('@lid')) {
            try {
              const knownChat = await store.chat(row.id, msgChat);
              if (knownChat?.phone) resolvedHookPhone = String(knownChat.phone).trim();
            } catch {}
          }
          syncWaActivity({
            dir,
            siteId,
            chatId: msgChat,
            phone: resolvedHookPhone,
            name: data.fromMe ? '' : String(data.pushName || data.notifyName || data.senderName || ''),
            side: data.fromMe ? 'out' : 'in',
            preview: rawMsgText,
            fullText: rawMsgText,
            actorName: siteId,
            messageId: data.id ? String(data.id) : '',
            adReferral: hookAdRef,
            isLive: true,
            occurredAt: at,
          });
        }
        if (apnsPush && delivery.event === 'message.received' && !data.fromMe && msgChat && CHAT.test(msgChat)) {
          Promise.resolve().then(async () => {
            const chatState = await Promise.resolve().then(() => store.chat(row.id, msgChat)).catch(() => null);
            if (chatState?.muted) return;
            const isGroup = isGroupChatId(msgChat);
            const vm = piiGuard.getEffectiveViewerMode(dir, { role: 'agent', site: siteId });
            const rawPreview = String(data.body || data.text || data.caption || (data.media ? '[媒体消息]' : '发来一条新消息'));
            const safeBody = vm.bodyMasking ? piiGuard.maskBodyText(rawPreview) : rawPreview;
            let crmPushProfile = { customerId: '', displayName: '' };
            let siteCardName = '';
            if (!isGroup) {
              try {
                crmPushProfile = resolveWaChatPushProfile({
                  dir,
                  siteId,
                  chatId: msgChat,
                  phone: String(data.senderPhone || ''),
                });
              } catch {}
              try {
                const docSnap = typeof site?.readDocInternal === 'function'
                  ? await site.readDocInternal(['customers'])
                  : null;
                const custList = Array.isArray(docSnap?.data?.customers) ? docSnap.data.customers : [];
                const targetDigits = String(data.senderPhone || msgChat.replace(/@.*$/, '')).replace(/\D+/g, '');
                const matchedCard = custList.find((c) => {
                  if (!c || typeof c !== 'object') return false;
                  const wc = String(c.waChat || c.chatId || '').trim();
                  if (wc && wc === msgChat) return true;
                  if (targetDigits.length >= 7) {
                    const cDigits = String(c.phone || '').replace(/\D+/g, '');
                    if (cDigits && (cDigits === targetDigits || cDigits.endsWith(targetDigits.slice(-10)) || targetDigits.endsWith(cDigits.slice(-10)))) return true;
                  }
                  return false;
                });
                const candidate = String(matchedCard?.name || '').trim();
                if (candidate && !/^(?:whatsapp\s*客户|独立站客户|新客户|匿名访客|unknown|customer)$/i.test(candidate)) {
                  siteCardName = candidate;
                }
              } catch {}
            }
            const waPushName = String(data.pushName || data.notifyName || data.senderName || '').trim();
            const isBarePhone = (s) => {
              const d = String(s || '').trim().replace(/[\s\-()+.]/g, '');
              return /^\d{7,18}$/.test(d);
            };
            const bestDirectName =
              (crmPushProfile.displayName && !isBarePhone(crmPushProfile.displayName) ? crmPushProfile.displayName : '') ||
              (siteCardName && !isBarePhone(siteCardName) ? siteCardName : '') ||
              (waPushName && !isBarePhone(waPushName) ? waPushName : '') ||
              crmPushProfile.displayName ||
              siteCardName ||
              waPushName ||
              (vm.isMasked ? '新客户消息' : (data.senderPhone || '新客户消息'));
            let title = isGroup
              ? String(data.groupName || data.chatName || '群聊消息')
              : String(bestDirectName);
            if (vm.isMasked && !isGroup && /\d{6,}/.test(title)) title = piiGuard.maskPhone(title);
            const subtitle = isGroup ? String(data.pushName || data.notifyName || data.senderName || '') : '';
            const allAccs = await Promise.resolve().then(() => store.accounts()).catch(() => [row]);
            let unreadSum = 0;
            for (const acc of (Array.isArray(allAccs) && allAccs.length ? allAccs : [row])) {
              const map = await Promise.resolve().then(() => store.unreadChats(acc.id)).catch(() => ({}));
              for (const cnt of Object.values(map || {})) {
                unreadSum += Math.max(0, Number(cnt) || 0);
              }
            }
            const badge = Math.max(1, unreadSum + 1);
            await apnsPush.notifyIncomingMessage({
              siteId,
              account: row.id,
              chatId: msgChat,
              customerId: crmPushProfile.customerId || '',
              phone: String(data.senderPhone || ''),
              messageId: String(data.id || ''),
              title,
              subtitle,
              body: safeBody,
              badge,
              isGroup,
            });
          }).catch(err => console.error(`apns hook dispatch error site=${siteId} error=${err?.code || err?.message || 'unknown'}`));
        }
      }
      if (delivery.event === 'session.authenticated' || delivery.event === 'session.disconnected' || (delivery.event === 'session.status' && ['ready', 'disconnected', 'failed', 'stopped'].includes(data.status))) clearScanTimer(row.id);
      if (delivery.event === 'session.authenticated' || (delivery.event === 'session.status' && data.status === 'ready')) {
        syncSoon(row.id);
        flushOutboxForAccount(row.id).catch(() => {});
      }
    }
    return { ok: true, stored };
  }

  const routes = {
    'GET /api/wa/status': async req => {
      signedIn(req);
      const counts = await store.outboxCounts();
      const probed = await probeAllConfiguredSlots();
      if (!probed.configured) {
        return {
          configured: false,
          reason: probed.reason,
          engine: { healthy: true, durableMedia: true, avatarVault: true, outboxQueued: counts.queued, outboxFailed: counts.failed },
        };
      }
      const reachable = [...probed.sessionsBySlot.values()].some(Boolean);
      return {
        configured: true,
        reachable,
        engine: { healthy: true, durableMedia: true, avatarVault: true, outboxQueued: counts.queued, outboxFailed: counts.failed },
        accounts: (await store.accounts()).map(row => {
          const sessions = probed.sessionsBySlot.get(row.slot) || null;
          return view(row.id, sessions?.find(s => s.id === row.session), sessions ? 'missing' : 'unknown');
        }),
      };
    },
    'GET /api/wa/slots': async req => {
      signedIn(req);
      const probed = await probeAllConfiguredSlots();
      if (!probed.configured) {
        return { configured: false, reason: probed.reason, isolateSlots: Boolean(isolateSlots), accounts: [], slots: [] };
      }
      const rows = await store.accounts();
      const accountsBySlot = new Map();
      for (const row of rows) {
        if (!accountsBySlot.has(row.slot)) accountsBySlot.set(row.slot, []);
        accountsBySlot.get(row.slot).push(row);
      }
      const slotSet = new Set(probed.slotConfigs.map(c => c.slot));
      for (const s of accountsBySlot.keys()) slotSet.add(s);
      const proxyCfgAll = openwaProxy.readConfig(dir);
      const safeProxySummary = slot => {
        const key = openwaSlots.makeProxyKey(siteId, slot);
        const rec = key ? proxyCfgAll.sites[key] : null;
        if (!rec || !rec.enabled) return { enabled: false, activeMode: 'direct', forceDirect: false, healthy: null };
        const rt = openwaProxy.readRuntimeState(dir, siteId, slot);
        return {
          enabled: true,
          forceDirect: Boolean(rec.forceDirect),
          activeMode: rec.forceDirect ? 'direct' : (rt?.activeMode || 'proxy'),
          healthy: rt?.healthy ?? null,
        };
      };
      const slots = [...slotSet].sort(openwaSlots.compareSlots).map(slot => {
        const cfg = probed.slotConfigs.find(c => c.slot === slot);
        const sessions = probed.sessionsBySlot.get(slot) || null;
        const slotAccs = accountsBySlot.get(slot) || [];
        return {
          slot,
          slotNum: openwaSlots.slotNumber(slot),
          primary: openwaSlots.isPrimarySlot(slot),
          configured: Boolean(cfg?.configured),
          reachable: Boolean(sessions),
          accountIds: slotAccs.map(r => r.id),
          occupied: slotAccs.length > 0,
          shared: slotAccs.length > 1,
          proxy: safeProxySummary(slot),
        };
      });
      const accounts = rows.map(row => {
        const sessions = probed.sessionsBySlot.get(row.slot) || null;
        const slotAccs = accountsBySlot.get(row.slot) || [];
        return {
          ...view(row.id, sessions?.find(s => s.id === row.session), sessions ? 'missing' : 'unknown'),
          slot: row.slot,
          slotNum: openwaSlots.slotNumber(row.slot),
          sharedSlot: slotAccs.length > 1,
          proxy: safeProxySummary(row.slot),
        };
      });
      const reachable = [...probed.sessionsBySlot.values()].some(Boolean);
      return { configured: true, reachable, isolateSlots: Boolean(isolateSlots), accounts, slots };
    },
    'POST /api/wa/link': async req => {
      employee(req);
      ensureAnyConfigured();
      const { account, fresh, slot: rawSlot } = await readJson(req);
      if (typeof account !== 'string' || !ACCOUNT.test(account)) throw problem('invalid-request');
      duplicateRejects.delete(account);
      const preferredSlot = rawSlot !== undefined && rawSlot !== null && rawSlot !== '' ? openwaSlots.normalizeSlot(rawSlot) : '';
      if (rawSlot !== undefined && rawSlot !== null && rawSlot !== '' && !preferredSlot) throw problem('invalid-request');
      let { row, config } = await ensureAccount(account, preferredSlot);
      let session = await ask(config, 'GET', `/api/sessions/${row.session}`);
      if (session.status === 404) {
        // The session is gone at OpenWA (removed there): recreate on the same slot container.
        const keepSlot = row.slot;
        await store.removeAccount(account);
        const recreated = await provisionSessionOnSlot(config, account);
        await store.addAccount(account, recreated.session, recreated.hookId, keepSlot);
        row = await store.account(account);
        session = await ask(config, 'GET', `/api/sessions/${row.session}`);
      }
      if (session.status !== 200) throw problem('gateway-failed');
      // When the page finds that a QR code is no longer renewed, it asks for a new one: a session that still
      // waits for the scan is stopped, so that the start below brings a new code.
      if (fresh === true && session.body.status === 'qr_ready') {
        await ask(config, 'POST', `/api/sessions/${row.session}/stop`);
        session = await ask(config, 'GET', `/api/sessions/${row.session}`);
        if (session.status !== 200) throw problem('gateway-failed');
      }
      if (['created', 'disconnected', 'stopped', 'failed'].includes(session.body.status)) {
        const started = await ask(config, 'POST', `/api/sessions/${row.session}/start`);
        session = started.status === 200 ? started : await ask(config, 'GET', `/api/sessions/${row.session}`);
        if (session.status !== 200) throw problem('gateway-failed');
      }
      const result = await linkView(config, row, session.body);
      if (['starting', 'scan'].includes(result.state)) armScanTimer(account, { reset: true });
      else clearScanTimer(account);
      console.log(`wa link ok account=${account} state=${result.state} slot=${row.slot}`);
      return result;
    },
    'POST /api/wa/migrate-slot': async req => {
      employee(req);
      ensureAnyConfigured();
      const body = await readJson(req);
      const account = typeof body.account === 'string' ? body.account : '';
      const targetSlot = body.targetSlot !== undefined && body.targetSlot !== null && body.targetSlot !== ''
        ? openwaSlots.normalizeSlot(body.targetSlot)
        : '';
      if (!ACCOUNT.test(account) || !targetSlot) throw problem('invalid-request');
      const row = await store.account(account);
      if (!row) throw problem('unknown-account');
      if (row.slot === targetSlot) throw problem('invalid-request');
      const targetConfig = loadConfigForSlot(targetSlot);
      if (!targetConfig.configured) throw problem('slot-not-ready');
      if ((await store.accountsInSlot(targetSlot)).length > 0) throw problem('slot-occupied');

      clearScanTimer(row.id);
      const previousSlot = row.slot;
      const oldConfig = loadConfigForSlot(previousSlot);
      if (oldConfig.configured) {
        await ask(oldConfig, 'POST', `/api/sessions/${row.session}/logout`).catch(() => {});
        await ask(oldConfig, 'DELETE', `/api/sessions/${row.session}`).catch(() => {});
      }

      const { session: newSessionId, hookId } = await provisionSessionOnSlot(targetConfig, row.id);
      await store.updateAccountSlot(row.id, newSessionId, hookId, targetSlot);
      const updatedRow = await store.account(row.id);
      let session = await ask(targetConfig, 'GET', `/api/sessions/${updatedRow.session}`);
      if (session.status === 200 && ['created', 'disconnected', 'stopped', 'failed'].includes(session.body.status)) {
        const started = await ask(targetConfig, 'POST', `/api/sessions/${updatedRow.session}/start`);
        session = started.status === 200 ? started : await ask(targetConfig, 'GET', `/api/sessions/${updatedRow.session}`);
      }
      if (session.status !== 200) throw problem('gateway-failed');
      const result = await linkView(targetConfig, updatedRow, session.body);
      if (['starting', 'scan'].includes(result.state)) armScanTimer(row.id, { reset: true });
      else clearScanTimer(row.id);
      console.log(`wa migrate-slot ok account=${row.id} from=${previousSlot} to=${targetSlot} state=${result.state}`);
      return { ...result, slot: targetSlot, previousSlot };
    },
    'POST /api/wa/link/stop': async req => {
      employee(req);
      ensureAnyConfigured();
      const { account } = await readJson(req);
      if (typeof account !== 'string' || !ACCOUNT.test(account)) throw problem('invalid-request');
      return stopIdleQr(account, 'client-stop');
    },
    'GET /api/wa/link': async (req, url) => {
      employee(req);
      ensureAnyConfigured();
      const reqAcc = url.searchParams.get('account') || '';
      const dupRej = getDuplicateReject(reqAcc);
      if (dupRej) {
        const { at: _at, ...payload } = dupRej;
        throw problem('duplicate-phone', { payload });
      }
      const row = await store.account(reqAcc);
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      const session = await ask(config, 'GET', `/api/sessions/${row.session}`);
      if (session.status === 404) {
        clearScanTimer(row.id);
        return view(row.id, null);
      }
      if (session.status !== 200) throw problem('gateway-failed');
      const result = await linkView(config, row, session.body);
      if (['starting', 'scan'].includes(result.state)) armScanTimer(row.id, { reset: false });
      else clearScanTimer(row.id);
      return result;
    },
    'POST /api/wa/unlink': async req => {
      employee(req);
      ensureAnyConfigured();
      const { account } = await readJson(req);
      const row = await store.account(typeof account === 'string' ? account : '');
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      clearScanTimer(row.id);
      // Logging out fails for a session that is not running; removing the session is what counts.
      await ask(config, 'POST', `/api/sessions/${row.session}/logout`);
      const removed = await ask(config, 'DELETE', `/api/sessions/${row.session}`);
      if (removed.status !== 204 && removed.status !== 404) throw problem('gateway-failed');
      await store.removeAccount(row.id);
      for (const k of checkCache.keys()) if (k.startsWith(row.id + ':')) checkCache.delete(k);
      for (const k of groupInfoCache.keys()) if (k.startsWith(row.id + ':')) groupInfoCache.delete(k);
      for (const k of deepRetry.keys()) if (k.startsWith(row.id + ':')) deepRetry.delete(k);
      const deepTimer = deepTimers.get(row.id);
      if (deepTimer) {
        clearTimeout(deepTimer);
        timers.delete(deepTimer);
        deepTimers.delete(row.id);
      }
      console.log(`wa unlink ok account=${row.id} slot=${row.slot}`);
      return { ok: true };
    },
    'GET /api/wa/internal/accounts': async req => {
      const secret = ensureBroadcastInternalSecret(dir);
      if (!verifyInternalBroadcastHeaders(secret, 'GET', '/api/wa/internal/accounts', '', req.headers)) {
        throw problem('forbidden');
      }
      const probed = await probeAllConfiguredSlots();
      if (!probed.configured) return { ok: true, configured: false, accounts: [] };
      const rows = await store.accounts();
      const accounts = rows.map(row => {
        const sessions = probed.sessionsBySlot.get(row.slot) || null;
        const v = view(row.id, sessions?.find(s => s.id === row.session), sessions ? 'missing' : 'unknown');
        return {
          ...v,
          id: row.id,
          account: row.id,
          name: v.name || row.id,
          slot: row.slot,
        };
      });
      return { ok: true, configured: true, accounts };
    },
    'POST /api/wa/internal/broadcast-send': async req => {
      const secret = ensureBroadcastInternalSecret(dir);
      const rawBuf = await readRaw(req, MAX_BODY * 4);
      const rawStr = rawBuf.toString('utf8');
      if (!verifyInternalBroadcastHeaders(secret, 'POST', '/api/wa/internal/broadcast-send', rawStr, req.headers)) {
        throw problem('forbidden');
      }
      let payload = {};
      try { payload = JSON.parse(rawStr || '{}'); } catch { throw problem('invalid-request'); }
      ensureAnyConfigured();
      const to = resolveIncomingChat(String(payload.to || '').trim());
      const text = String(payload.text || '').trim();
      const requestId = String(payload.requestId || '').trim();
      const actorName = String(payload.actorName || siteId || 'broadcast').trim();
      const attachments = Array.isArray(payload.attachments) ? payload.attachments : [];
      if (!CHAT.test(to) || !CLIENT.test(requestId) || (!text && !attachments.length)) {
        throw problem('invalid-request');
      }
      const allAccs = await store.accounts();
      let row = payload.accountId && payload.accountId !== 'auto'
        ? allAccs.find(r => r.id === String(payload.accountId).trim())
        : null;
      if (!row) {
        const probed = await probeAllConfiguredSlots();
        for (const cand of allAccs) {
          const sess = (probed.sessionsBySlot?.get(cand.slot) || []).find(s => s.id === cand.session);
          if (sess && view(cand.id, sess).state === 'online') { row = cand; break; }
        }
        if (!row) row = allAccs[0] || null;
      }
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      const filesDir = broadcastFilesDirOf(dir);
      let firstMessageId = '';
      let lastTimestamp = now();

      if (attachments.length > 0) {
        const longTextFirst = text && text.length > SEND_CAPTION_MAX;
        if (longTextFirst) {
          const tAns = await ask(config, 'POST', `/api/sessions/${row.session}/messages/send-text`,
            { chatId: to, text: text.slice(0, MAX_TEXT) },
            { 'Idempotency-Key': `${siteId}-${requestId}-t` });
          if (!((tAns.status === 201 || tAns.status === 200) && tAns.body?.messageId)) {
            throw problem(tAns.status === 404 ? 'not-connected' : 'send-refused');
          }
          firstMessageId = String(tAns.body.messageId);
          lastTimestamp = Number(tAns.body.timestamp) > 0 ? Number(tAns.body.timestamp) * 1000 : now();
        }
        for (let i = 0; i < attachments.length; i += 1) {
          const att = attachments[i];
          const safeKey = path.basename(String(att?.storageKey || '').trim());
          if (!safeKey) continue;
          const fp = path.join(filesDir, safeKey);
          if (!fs.existsSync(fp)) throw problem('invalid-request');
          const bytes = fs.readFileSync(fp);
          if (!bytes.length || bytes.length > SEND_FILE_MAX) throw problem('too-long');
          const { type, mime } = sendForm(bytes, mediaType(String(att?.contentType || '')));
          const fname = String(att?.filename || 'file').replace(/[\u0000-\u001f\\/]/g, ' ').trim().slice(0, SEND_NAME_MAX) || 'file';
          const cap = (!longTextFirst && i === 0 && text) ? text.slice(0, SEND_CAPTION_MAX) : '';
          const answer = await ask(
            config,
            'POST',
            `/api/sessions/${row.session}/messages/send-${type}`,
            {
              chatId: to,
              base64: bytes.toString('base64'),
              mimetype: mime,
              ...(type === 'document' ? { filename: fname } : {}),
              ...(cap ? { caption: cap } : {}),
            },
            { 'Idempotency-Key': `${siteId}-${requestId}-f${i}` },
            SEND_FILE_TIMEOUT_MS
          );
          if (!((answer.status === 201 || answer.status === 200) && answer.body?.messageId)) {
            const code = answer.status === 404 ? 'not-connected' : (answer.status === 400 || answer.status === 413 ? 'send-refused' : 'outcome-unknown');
            throw problem(code);
          }
          const mid = String(answer.body.messageId);
          const ts = Number(answer.body.timestamp) > 0 ? Number(answer.body.timestamp) * 1000 : now();
          if (!firstMessageId) firstMessageId = mid;
          lastTimestamp = ts;
          mediaKeep(mediaKey(row.id, to, mid), { mime, name: fname, bytes });
        }
      } else {
        const answer = await ask(
          config,
          'POST',
          `/api/sessions/${row.session}/messages/send-text`,
          { chatId: to, text: text.slice(0, MAX_TEXT) },
          { 'Idempotency-Key': `${siteId}-${requestId}` }
        );
        if (!((answer.status === 201 || answer.status === 200) && answer.body?.messageId)) {
          const code = answer.status === 404 ? 'not-connected' : (answer.status === 400 ? 'send-refused' : 'outcome-unknown');
          throw problem(code);
        }
        firstMessageId = String(answer.body.messageId);
        lastTimestamp = Number(answer.body.timestamp) > 0 ? Number(answer.body.timestamp) * 1000 : now();
      }

      syncWaActivity({
        dir,
        siteId,
        chatId: to,
        side: 'out',
        preview: text || `[群发附件 ×${attachments.length}]`,
        fullText: text,
        actorName,
        messageId: firstMessageId,
        isLive: true,
        occurredAt: new Date(lastTimestamp).toISOString(),
      });
      console.log(`wa broadcast send ok site=${siteId} account=${row.id} chars=${text.length} files=${attachments.length}`);
      return { ok: true, accountId: row.id, messageId: firstMessageId, timestamp: lastTimestamp };
    },
    // requestId names one press of the send button. Repeating a request never sends twice: an answer that was
    // already "sent" is given again, and OpenWA gets the same idempotency key until it has answered.
    'POST /api/wa/send': async req => {
      const actor = employee(req);
      ensureAnyConfigured();
      const { account, to: rawTo, text, requestId, quotedMessageId, mentions: rawMentions } = await readJson(req);
      const to = resolveIncomingChat(rawTo);
      const quoteId = quotedMessageId === undefined || quotedMessageId === null || quotedMessageId === '' ? '' : resolveIncomingMessageId(quotedMessageId);
      if (typeof text !== 'string' || !text.trim() || typeof rawTo !== 'string' || !CHAT.test(to) || typeof requestId !== 'string' || !CLIENT.test(requestId)) throw problem('invalid-request');
      if (quoteId && (typeof quoteId !== 'string' || !MESSAGE.test(quoteId))) throw problem('invalid-request');
      if (rawMentions !== undefined && !Array.isArray(rawMentions)) throw problem('invalid-request');
      const { wireText, mentionJids } = isGroupChatId(to) ? resolveOutgoingMentions(text, rawMentions) : { wireText: text, mentionJids: [] };
      if (wireText.length > MAX_TEXT) throw problem('too-long');
      const row = await store.account(typeof account === 'string' ? account : '');
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      const digestTuple = [row.id, to, wireText];
      if (quoteId) digestTuple.push(quoteId);
      if (mentionJids.length) digestTuple.push(mentionJids);
      const digest = crypto.createHash('sha256').update(JSON.stringify(digestTuple)).digest('hex');
      const earlier = await store.request(requestId);
      if (earlier && earlier.digest !== digest) throw problem('request-conflict');
      if (earlier?.outcome) return maskOutcomeForViewer(JSON.parse(earlier.outcome), actor);
      if (!earlier) await store.addRequest(requestId, digest);
      const endpoint = quoteId ? `/api/sessions/${row.session}/messages/reply` : `/api/sessions/${row.session}/messages/send-text`;
      const payload = quoteId
        ? { chatId: to, quotedMessageId: quoteId, text: wireText, ...(mentionJids.length ? { mentions: mentionJids } : {}) }
        : { chatId: to, text: wireText, ...(mentionJids.length ? { mentions: mentionJids } : {}) };
      const answer = await ask(config, 'POST', endpoint, payload, { 'Idempotency-Key': `${siteId}-${requestId}` });
      if ((answer.status === 201 || answer.status === 200) && answer.body?.messageId) {
        const outcome = { messageId: String(answer.body.messageId), timestamp: Number(answer.body.timestamp) > 0 ? Number(answer.body.timestamp) * 1000 : now() };
        await store.finishRequest(requestId, outcome);
        syncWaActivity({
          dir,
          siteId,
          chatId: to,
          side: 'out',
          preview: text,
          fullText: text,
          actorName: actor?.name || actor?.username || siteId,
          messageId: outcome.messageId,
          isLive: true,
          occurredAt: new Date(outcome.timestamp).toISOString(),
        });
        console.log(`wa send ok account=${row.id} chars=${wireText.length}${quoteId ? ' reply=1' : ''}${mentionJids.length ? ' mentions=' + mentionJids.length : ''}`);
        return maskOutcomeForViewer(outcome, actor);
      }
      const upstreamMsg = String(answer.body?.message || '');
      const code = answer.status === 422 ? 'request-conflict'
        : answer.status === 400 ? 'send-refused'
        : answer.status === 404 ? (quoteId && !/\bsession\b/i.test(upstreamMsg) ? 'quoted-message-unavailable' : 'not-connected')
        : answer.status === 409 && !String(answer.body?.code || '').startsWith('IDEMPOTENCY_') ? 'not-connected'
        : 'outcome-unknown';
      console.error(`wa send failed account=${row.id} error=${code} upstream=${answer.status}`);
      throw problem(code);
    },
    // A file, with what was typed as its caption. The body of the request is one line of JSON with the details
    // { account, to, requestId, name, type, caption } — type is what the browser calls the file — and, after the
    // end of that line, the file as it is. Nothing of it is in the address, which a proxy writes into its log. The
    // body is always announced as application/octet-stream, a type a page of another site cannot send here. As
    // for a text, requestId names one press of the send button and repeating a request never sends twice. What
    // was sent is kept beside the media that came in, so the page can show it at once.
    'POST /api/wa/send-file': async req => {
      const actor = employee(req);
      ensureAnyConfigured();
      if (mediaType(req.headers['content-type']) !== 'application/octet-stream') {
        req.resume();
        throw problem('invalid-request');
      }
      const body = await readRaw(req, SEND_DETAILS_MAX + SEND_FILE_MAX), end = body.subarray(0, SEND_DETAILS_MAX).indexOf(10);
      let details = null;
      try {
        details = JSON.parse(body.subarray(0, Math.max(end, 0)).toString('utf8'));
      } catch {}
      if (!details || typeof details !== 'object' || Array.isArray(details)) throw problem('invalid-request');
      const given = name => (typeof details[name] === 'string' ? details[name] : '');
      const to = resolveIncomingChat(given('to')), requestId = given('requestId'), caption = given('caption').trim(), bytes = body.subarray(end + 1);
      const name = given('name').replace(/[\u0000-\u001f\\/]/g, ' ').trim().slice(0, SEND_NAME_MAX);
      if (!CHAT.test(to) || !CLIENT.test(requestId) || caption.length > SEND_CAPTION_MAX || !bytes.length) throw problem('invalid-request');
      if (bytes.length > SEND_FILE_MAX) throw problem('too-long');
      const row = await store.account(given('account'));
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      const { type, mime } = sendForm(bytes, mediaType(given('type')));
      const { wireText: wireCaption, mentionJids } = isGroupChatId(to) ? resolveOutgoingMentions(caption, details.mentions) : { wireText: caption, mentionJids: [] };
      const digest = crypto.createHash('sha256').update(JSON.stringify(mentionJids.length ? [row.id, to, crypto.createHash('sha256').update(bytes).digest('hex'), name, wireCaption, mentionJids] : [row.id, to, crypto.createHash('sha256').update(bytes).digest('hex'), name, wireCaption])).digest('hex');
      const earlier = await store.request(requestId);
      if (earlier && earlier.digest !== digest) throw problem('request-conflict');
      if (earlier?.outcome) return maskOutcomeForViewer(JSON.parse(earlier.outcome), actor);
      if (!earlier) await store.addRequest(requestId, digest);
      const answer = await ask(config, 'POST', `/api/sessions/${row.session}/messages/send-${type}`,
        { chatId: to, base64: bytes.toString('base64'), mimetype: mime, ...(type === 'document' ? { filename: name || 'file' } : {}), ...(wireCaption ? { caption: wireCaption } : {}), ...(mentionJids.length ? { mentions: mentionJids } : {}) },
        { 'Idempotency-Key': `${siteId}-${requestId}` }, SEND_FILE_TIMEOUT_MS);
      if (answer.status === 201 && answer.body?.messageId) {
        const outcome = { messageId: String(answer.body.messageId), timestamp: Number(answer.body.timestamp) > 0 ? Number(answer.body.timestamp) * 1000 : now(), type, ...(name ? { file: name } : {}) };
        mediaKeep(mediaKey(row.id, to, outcome.messageId), { mime, name, bytes });
        await store.finishRequest(requestId, outcome);
        syncWaActivity({
          dir,
          siteId,
          chatId: to,
          side: 'out',
          preview: caption || `[文件] ${name || type}`,
          actorName: actor?.name || actor?.username || siteId,
          messageId: outcome.messageId,
          isLive: true,
          occurredAt: new Date(outcome.timestamp).toISOString(),
        });
        console.log(`wa send ok account=${row.id} file=${type} bytes=${bytes.length}`);
        return maskOutcomeForViewer(outcome, actor);
      }
      const code = answer.status === 422 ? 'request-conflict' : answer.status === 400 || answer.status === 413 ? 'send-refused' : answer.status === 404 ? 'not-connected'
        : answer.status === 409 && !String(answer.body?.code || '').startsWith('IDEMPOTENCY_') ? 'not-connected' : 'outcome-unknown';
      console.error(`wa send failed account=${row.id} file=${type} error=${code} upstream=${answer.status}`);
      throw problem(code);
    },
    // Sends a file already stored in the shared materials library (/data/materials.db + materials-files/<id>.bin)
    // directly from local disk to OpenWA so the browser never downloads and re-uploads multi-MB assets.
    'POST /api/wa/send-material': async req => {
      const actor = employee(req);
      ensureAnyConfigured();
      const body = await readJson(req);
      const given = name => (typeof body[name] === 'string' ? body[name] : '');
      const to = resolveIncomingChat(given('to')), requestId = given('requestId'), materialId = given('materialId').trim();
      const caption = given('caption').trim();
      if (!CHAT.test(to) || !CLIENT.test(requestId) || !MATERIAL_ID.test(materialId) || caption.length > SEND_CAPTION_MAX) {
        throw problem('invalid-request');
      }
      const row = await store.account(given('account'));
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      let meta = null;
      if (site?.readMaterialMetaInternal) {
        meta = await site.readMaterialMetaInternal(materialId).catch(() => null);
      } else {
        const matDbPath = path.join(dir, 'materials.db');
        if (!fs.existsSync(matDbPath)) throw problem('material-not-found');
        let mdb = null;
        try {
          mdb = new DatabaseSync(matDbPath, { readOnly: true });
          mdb.exec('PRAGMA busy_timeout = 2000');
          meta = mdb.prepare('SELECT id, file_name, file_mime, file_size FROM materials WHERE id = ?').get(materialId) || null;
        } catch {
          throw problem('material-not-found');
        } finally {
          try { mdb?.close(); } catch {}
        }
      }
      if (!meta || !meta.file_name || !(Number(meta.file_size) > 0)) throw problem('material-not-found');
      if (Number(meta.file_size) > SEND_FILE_MAX) throw problem('too-long');
      const binPath = path.join(dir, 'materials-files', `${materialId}.bin`);
      let bytes;
      try {
        bytes = fs.readFileSync(binPath);
      } catch {
        throw problem('material-not-found');
      }
      if (!bytes.length) throw problem('material-not-found');
      if (bytes.length > SEND_FILE_MAX) throw problem('too-long');
      const name = String(meta.file_name || '').replace(/[\u0000-\u001f\\/]/g, ' ').trim().slice(0, SEND_NAME_MAX);
      const { type, mime } = sendForm(bytes, mediaType(String(meta.file_mime || '')));
      const digest = crypto.createHash('sha256').update(JSON.stringify([row.id, to, crypto.createHash('sha256').update(bytes).digest('hex'), name, caption])).digest('hex');
      const earlier = await store.request(requestId);
      if (earlier && earlier.digest !== digest) throw problem('request-conflict');
      if (earlier?.outcome) return maskOutcomeForViewer(JSON.parse(earlier.outcome), actor);
      if (!earlier) await store.addRequest(requestId, digest);
      const answer = await ask(config, 'POST', `/api/sessions/${row.session}/messages/send-${type}`,
        { chatId: to, base64: bytes.toString('base64'), mimetype: mime, ...(type === 'document' ? { filename: name || 'file' } : {}), ...(caption ? { caption } : {}) },
        { 'Idempotency-Key': `${siteId}-${requestId}` }, SEND_FILE_TIMEOUT_MS);
      if (answer.status === 201 && answer.body?.messageId) {
        const outcome = { messageId: String(answer.body.messageId), timestamp: Number(answer.body.timestamp) > 0 ? Number(answer.body.timestamp) * 1000 : now(), type, ...(name ? { file: name } : {}) };
        mediaKeep(mediaKey(row.id, to, outcome.messageId), { mime, name, bytes });
        await store.finishRequest(requestId, outcome);
        console.log(`wa send ok account=${row.id} file=${type} bytes=${bytes.length} via=material`);
        return maskOutcomeForViewer(outcome, actor);
      }
      const code = answer.status === 422 ? 'request-conflict' : answer.status === 400 || answer.status === 413 ? 'send-refused' : answer.status === 404 ? 'not-connected'
        : answer.status === 409 && !String(answer.body?.code || '').startsWith('IDEMPOTENCY_') ? 'not-connected' : 'outcome-unknown';
      console.error(`wa send failed account=${row.id} file=${type} error=${code} upstream=${answer.status} via=material`);
      throw problem(code);
    },
    'GET /api/wa/stickers': async req => {
      const actor = employee(req);
      const vm = piiGuard.getEffectiveViewerMode(dir, actor);
      return {
        ok: true,
        max: STICKER_MAX_COUNT,
        maxBytes: STICKER_MAX_BYTES,
        stickers: (await store.stickers()).map(r => {
          const s = presentSticker(r);
          if (vm.isMasked && s.sourceWa) return { ...s, sourceWa: piiGuard.tokenizeMessageId(dir, s.sourceWa) };
          return s;
        }),
      };
    },
    'GET /api/wa/sticker-file': stickerFile,
    'POST /api/wa/stickers/favorite': async req => {
      const actor = employee(req);
      const vm = piiGuard.getEffectiveViewerMode(dir, actor);
      const body = await readJson(req);
      const given = name => (typeof body[name] === 'string' ? body[name].trim() : '');
      const account = given('account'), chat = resolveIncomingChat(given('chat')), id = resolveIncomingMessageId(given('id'));
      if (!ACCOUNT.test(account) || !CHAT.test(chat) || !MESSAGE.test(id)) throw problem('invalid-request');
      const found = await mediaOf(account, chat, id);
      const saved = await saveStickerBytes(found.bytes, found.mime || '', id);
      console.log(`wa sticker favorite ok account=${account} id=${saved.sticker.id} bytes=${saved.sticker.size} added=${saved.added ? 1 : 0}`);
      const outSticker = vm.isMasked && saved.sticker?.sourceWa
        ? { ...saved.sticker, sourceWa: piiGuard.tokenizeMessageId(dir, saved.sticker.sourceWa) }
        : saved.sticker;
      return { ok: true, added: saved.added, sticker: outSticker };
    },
    'POST /api/wa/stickers/upload': async req => {
      employee(req);
      if (mediaType(req.headers['content-type']) !== 'application/octet-stream') {
        req.resume();
        throw problem('invalid-request');
      }
      const body = await readRaw(req, SEND_DETAILS_MAX + STICKER_MAX_BYTES);
      const end = body.subarray(0, SEND_DETAILS_MAX).indexOf(10);
      if (end < 0) throw problem('invalid-request');
      let details = null;
      try {
        details = JSON.parse(body.subarray(0, end).toString('utf8'));
      } catch {}
      if (!details || typeof details !== 'object' || Array.isArray(details)) throw problem('invalid-request');
      const declared = typeof details.type === 'string' ? details.type : '';
      const bytes = body.subarray(end + 1);
      const saved = await saveStickerBytes(bytes, declared, '');
      console.log(`wa sticker upload ok id=${saved.sticker.id} bytes=${saved.sticker.size} added=${saved.added ? 1 : 0}`);
      return { ok: true, added: saved.added, sticker: saved.sticker };
    },
    'POST /api/wa/stickers/delete': async req => {
      employee(req);
      const body = await readJson(req);
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      if (!STICKER_ID.test(id)) throw problem('invalid-request');
      const deleted = await store.deleteSticker(id);
      removeStickerFile(id);
      console.log(`wa sticker delete ok id=${id} deleted=${deleted ? 1 : 0}`);
      return { ok: true, id, deleted };
    },
    'POST /api/wa/send-sticker': async req => {
      const actor = employee(req);
      ensureAnyConfigured();
      const body = await readJson(req);
      const given = name => (typeof body[name] === 'string' ? body[name].trim() : '');
      const to = resolveIncomingChat(given('to')), requestId = given('requestId'), stickerId = given('stickerId');
      const quoteId = resolveIncomingMessageId(given('quotedMessageId'));
      if (!CHAT.test(to) || !CLIENT.test(requestId) || !STICKER_ID.test(stickerId)) throw problem('invalid-request');
      if (quoteId && !MESSAGE.test(quoteId)) throw problem('invalid-request');
      const row = await store.account(given('account'));
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      const stk = await store.sticker(stickerId);
      if (!stk) throw problem('sticker-not-found');
      let bytes;
      try {
        bytes = fs.readFileSync(stickerPathOf(stickerId));
      } catch {
        throw problem('sticker-not-found');
      }
      if (!bytes.length) throw problem('sticker-not-found');
      if (bytes.length > STICKER_MAX_BYTES) throw problem('too-long');
      const kind = mediaKind(bytes, stk.mime);
      if (!kind || !STICKER_MIMES.has(kind)) throw problem('not-image');
      const digest = crypto.createHash('sha256').update(JSON.stringify(['sticker', row.id, to, stk.sha, quoteId])).digest('hex');
      const earlier = await store.request(requestId);
      if (earlier && earlier.digest !== digest) throw problem('request-conflict');
      if (earlier?.outcome) return JSON.parse(earlier.outcome);
      if (!earlier) await store.addRequest(requestId, digest);
      const answer = await ask(
        config,
        'POST',
        `/api/sessions/${row.session}/messages/send-sticker`,
        { chatId: to, base64: bytes.toString('base64'), mimetype: kind, ...(quoteId ? { quotedMessageId: quoteId } : {}) },
        { 'Idempotency-Key': `${siteId}-${requestId}` },
        SEND_FILE_TIMEOUT_MS
      );
      if ((answer.status === 201 || answer.status === 200) && answer.body?.messageId) {
        const usedAt = now();
        const outcome = {
          messageId: String(answer.body.messageId),
          timestamp: Number(answer.body.timestamp) > 0 ? Number(answer.body.timestamp) * 1000 : usedAt,
          type: 'sticker',
          usedAt,
        };
        mediaKeep(mediaKey(row.id, to, outcome.messageId), { mime: kind, name: `sticker.${MEDIA_FILE[kind] || 'webp'}`, bytes });
        await store.touchSticker(stk.id, usedAt);
        await store.finishRequest(requestId, outcome);
        syncWaActivity({
          dir,
          siteId,
          chatId: to,
          side: 'out',
          preview: '[贴图]',
          actorName: actor?.name || actor?.username || siteId,
          messageId: outcome.messageId,
          isLive: true,
          occurredAt: new Date(outcome.timestamp).toISOString(),
        });
        console.log(`wa send ok account=${row.id} file=sticker bytes=${bytes.length}${quoteId ? ' reply=1' : ''}`);
        return maskOutcomeForViewer(outcome, actor);
      }
      const upstreamMsg = String(answer.body?.message || '');
      const code = answer.status === 422 ? 'request-conflict'
        : answer.status === 400 || answer.status === 413 ? 'send-refused'
        : answer.status === 404 ? (quoteId && !/\bsession\b/i.test(upstreamMsg) ? 'quoted-message-unavailable' : 'not-connected')
        : answer.status === 409 && !String(answer.body?.code || '').startsWith('IDEMPOTENCY_') ? 'not-connected'
        : 'outcome-unknown';
      console.error(`wa send failed account=${row.id} file=sticker error=${code} upstream=${answer.status}`);
      throw problem(code);
    },
    'POST /api/wa/claim': async req => {
      employee(req);
      const { client, exclusive = false } = await readJson(req);
      if (typeof client !== 'string' || !CLIENT.test(client)) throw problem('invalid-request');
      if (exclusive === true) {
        exclusiveHolder = client;
        activeClients.clear();
        touchClient(client);
        wake();
      } else {
        if (exclusiveHolder && exclusiveHolder !== client) exclusiveHolder = null;
        touchClient(client);
      }
      return { ok: true, last: await store.lastEvent() };
    },
    'GET /api/wa/events': async (req, url) => {
      const actor = employee(req);
      const client = url.searchParams.get('client') || '';
      const after = Number(url.searchParams.get('after') || 0);
      const wait = Math.min(MAX_WAIT_SECONDS, Number(url.searchParams.get('wait') || 0));
      if (!CLIENT.test(client) || !Number.isInteger(after) || after < 0 || !(wait >= 0)) throw problem('invalid-request');
      touchClient(client);
      const read = async () => {
        if (exclusiveHolder && exclusiveHolder !== client) throw problem('taken-over');
        const rows = await store.eventsAfter(after, FEED_PAGE);
        if (!rows.length) {
          const tail = await store.lastEvent();
          if (after > tail) return { events: [], last: 0, tail, resetCursor: true };
          return null;
        }
        const events = rows.map(present).filter(Boolean), own = events.filter(e => e.kind === 'message' && e.fromMe && e.id);
        const receipts = await store.receiptsBefore(rows.at(-1).seq, own.map(e => e.id));
        for (const e of own) {
          const status = RECEIPTS_BEFORE.findLast(s => receipts.some(r => r.account === e.account && r.id === e.id && r.seq < e.seq && r.status === s));
          if (status) e.status = status;
        }
        const vm = piiGuard.getEffectiveViewerMode(dir, actor);
        const outEvents = vm.isMasked ? events.map(e => sanitizeWaEventForViewer(e, vm)) : events;
        return { events: outEvents, last: rows.at(-1).seq };
      };
      let found = await read();
      if (found?.resetCursor && wait > 0 && !draining) {
        await new Promise(resolve => setTimeout(resolve, Math.min(wait * 1000, 200)));
        employee(req);
      }
      if (!found && wait > 0 && !draining) {
        await new Promise(resolve => {
          const release = () => {
            clearTimeout(timer);
            waiting.delete(release);
            req.off('close', release);
            resolve();
          };
          const timer = setTimeout(release, wait * 1000);
          waiting.add(release);
          req.on('close', release);
        });
        // Re-verify session after long-poll wait so revoked/handed-over sessions never receive newly arrived events.
        employee(req);
        if (draining) return { events: [], last: after };
        found = await read();
      }
      return found || { events: [], last: after };
    },
    'POST /api/wa/react': async req => {
      employee(req);
      ensureAnyConfigured();
      const body = await readJson(req);
      const account = typeof body.account === 'string' ? body.account : '';
      const chat = resolveIncomingChat(body.chat);
      const id = resolveIncomingMessageId(body.id);
      const emoji = typeof body.emoji === 'string' ? body.emoji.trim() : null;
      if (!ACCOUNT.test(account) || !CHAT.test(chat) || !MESSAGE.test(id) || emoji === null || emoji.length > 16) throw problem('invalid-request');
      const row = await store.account(account);
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      const answer = await ask(config, 'POST', `/api/sessions/${row.session}/messages/react`, { chatId: chat, messageId: id, emoji });
      if (answer.status === 200 || answer.status === 201) return { ok: true, emoji };
      const code = answer.status === 400 ? 'send-refused' : answer.status === 404 ? 'media-unavailable' : answer.status === 409 ? 'not-connected' : 'gateway-failed';
      throw problem(code);
    },
    'POST /api/wa/forward': async req => {
      const actor = employee(req);
      const vm = piiGuard.getEffectiveViewerMode(dir, actor);
      ensureAnyConfigured();
      const body = await readJson(req);
      const account = typeof body.account === 'string' ? body.account : '';
      const fromChat = resolveIncomingChat(body.fromChat);
      const rawIds = Array.isArray(body.ids) ? body.ids : (typeof body.id === 'string' ? [body.id] : []);
      const ids = [...new Set(rawIds.filter(x => typeof x === 'string').map(x => resolveIncomingMessageId(x)))];
      const rawTargets = Array.isArray(body.toChats) ? body.toChats : [];
      const resolvedTargets = [...new Set(rawTargets.filter(t => typeof t === 'string').map(t => resolveIncomingChat(t)))];
      if (!ACCOUNT.test(account) || !CHAT.test(fromChat) || !ids.length || ids.length > 30 || ids.length !== rawIds.length || !ids.every(x => MESSAGE.test(x)) || !resolvedTargets.length || resolvedTargets.length > 5 || resolvedTargets.length !== rawTargets.length || !resolvedTargets.every(t => CHAT.test(t))) throw problem('invalid-request');
      const row = await store.account(account);
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      const results = [];
      for (const toChat of resolvedTargets) {
        let okCount = 0, lastErr = '';
        for (const msgId of ids) {
          const answer = await ask(config, 'POST', `/api/sessions/${row.session}/messages/forward`, { fromChatId: fromChat, toChatId: toChat, messageId: msgId });
          if (answer.status === 200 || answer.status === 201) {
            okCount += 1;
          } else {
            const code = answer.status === 501 || (answer.status === 400 && /not supported/i.test(String(answer.body?.message || ''))) ? 'not-supported'
              : answer.status === 400 ? 'send-refused' : answer.status === 404 ? 'media-unavailable' : answer.status === 409 ? 'not-connected' : 'gateway-failed';
            if (code === 'not-connected') throw problem(code);
            lastErr = code;
          }
        }
        const outChat = vm.isMasked ? piiGuard.tokenizeChatId(dir, toChat) : toChat;
        results.push(okCount === ids.length ? { chat: outChat, ok: true } : { chat: outChat, ok: okCount > 0, sent: okCount, total: ids.length, ...(lastErr ? { error: lastErr } : {}) });
      }
      if (results.every(r => !r.ok)) throw problem(results[0].error || 'gateway-failed');
      console.log(`wa forward ok account=${row.id} msgs=${ids.length} sent=${results.filter(r => r.ok).length}/${results.length}`);
      return { ok: true, results };
    },
    'POST /api/wa/message/pin': async req => {
      employee(req);
      ensureAnyConfigured();
      const body = await readJson(req);
      const account = typeof body.account === 'string' ? body.account : '';
      const chat = resolveIncomingChat(body.chat);
      const id = resolveIncomingMessageId(body.id);
      const durationSeconds = body.durationSeconds === undefined ? 604800 : Number(body.durationSeconds);
      if (!ACCOUNT.test(account) || !CHAT.test(chat) || !MESSAGE.test(id) || ![0, 86400, 604800, 2592000].includes(durationSeconds)) throw problem('invalid-request');
      const row = await store.account(account);
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      // OpenWA v0.33.0 PinMessageDto caps cloud pin duration at 30 days (2592000s); permanent (0) syncs 30d to WhatsApp while SCRM pins indefinitely.
      const waDurationSeconds = durationSeconds === 0 ? 2592000 : durationSeconds;
      const answer = await ask(config, 'POST', `/api/sessions/${row.session}/messages/pin`, { chatId: chat, messageId: id, durationSeconds: waDurationSeconds });
      if (answer.status === 200 || answer.status === 201) {
        console.log(`wa msg-pin ok account=${row.id} duration=${durationSeconds}`);
        return { ok: true, durationSeconds, waDurationSeconds, permanent: durationSeconds === 0 };
      }
      const code = answer.status === 501 || (answer.status === 400 && /not supported/i.test(String(answer.body?.message || ''))) ? 'not-supported'
        : answer.status === 400 ? 'send-refused' : answer.status === 404 ? 'media-unavailable' : answer.status === 409 ? 'not-connected' : 'gateway-failed';
      throw problem(code);
    },
    'POST /api/wa/message/unpin': async req => {
      employee(req);
      ensureAnyConfigured();
      const body = await readJson(req);
      const account = typeof body.account === 'string' ? body.account : '';
      const chat = resolveIncomingChat(body.chat);
      const id = resolveIncomingMessageId(body.id);
      if (!ACCOUNT.test(account) || !CHAT.test(chat) || !MESSAGE.test(id)) throw problem('invalid-request');
      const row = await store.account(account);
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      const answer = await ask(config, 'POST', `/api/sessions/${row.session}/messages/unpin`, { chatId: chat, messageId: id });
      if (answer.status === 200 || answer.status === 201) {
        console.log(`wa msg-unpin ok account=${row.id}`);
        return { ok: true };
      }
      const code = answer.status === 501 || (answer.status === 400 && /not supported/i.test(String(answer.body?.message || ''))) ? 'not-supported'
        : answer.status === 400 ? 'send-refused' : answer.status === 404 ? 'media-unavailable' : answer.status === 409 ? 'not-connected' : 'gateway-failed';
      throw problem(code);
    },
    'POST /api/wa/message/star': async req => {
      employee(req);
      ensureAnyConfigured();
      const body = await readJson(req);
      const account = typeof body.account === 'string' ? body.account : '';
      const chat = resolveIncomingChat(body.chat);
      const id = resolveIncomingMessageId(body.id);
      const star = body.star;
      if (!ACCOUNT.test(account) || !CHAT.test(chat) || !MESSAGE.test(id) || typeof star !== 'boolean') throw problem('invalid-request');
      const row = await store.account(account);
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      const answer = await ask(config, 'POST', `/api/sessions/${row.session}/messages/star`, { chatId: chat, messageId: id, star });
      if (answer.status === 200 || answer.status === 201) {
        console.log(`wa msg-star ok account=${row.id} star=${star ? 1 : 0}`);
        return { ok: true, star };
      }
      const code = answer.status === 501 || (answer.status === 400 && /not supported/i.test(String(answer.body?.message || ''))) ? 'not-supported'
        : answer.status === 400 ? 'send-refused' : answer.status === 404 ? 'media-unavailable' : answer.status === 409 ? 'not-connected' : 'gateway-failed';
      throw problem(code);
    },
    'POST /api/wa/message/delete': async req => {
      employee(req);
      ensureAnyConfigured();
      const body = await readJson(req);
      const account = typeof body.account === 'string' ? body.account : '';
      const chat = resolveIncomingChat(body.chat);
      const id = resolveIncomingMessageId(body.id);
      const forEveryone = body.forEveryone;
      if (!ACCOUNT.test(account) || !CHAT.test(chat) || !MESSAGE.test(id) || typeof forEveryone !== 'boolean') throw problem('invalid-request');
      const row = await store.account(account);
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      const answer = await ask(config, 'POST', `/api/sessions/${row.session}/messages/delete`, { chatId: chat, messageId: id, forEveryone });
      if (answer.status === 200 || answer.status === 201) {
        console.log(`wa msg-delete ok account=${row.id} everyone=${forEveryone ? 1 : 0}`);
        return { ok: true, forEveryone };
      }
      const code = answer.status === 501 || (answer.status === 400 && /not supported/i.test(String(answer.body?.message || ''))) ? 'not-supported'
        : answer.status === 400 ? 'send-refused' : answer.status === 404 ? 'media-unavailable' : answer.status === 409 ? 'not-connected' : 'gateway-failed';
      throw problem(code);
    },
    'POST /api/wa/message/edit': async req => {
      employee(req);
      ensureAnyConfigured();
      const body = await readJson(req);
      const account = typeof body.account === 'string' ? body.account : '';
      const chat = resolveIncomingChat(body.chat);
      const id = resolveIncomingMessageId(body.id);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!ACCOUNT.test(account) || !CHAT.test(chat) || !MESSAGE.test(id) || !text) throw problem('invalid-request');
      if (text.length > MAX_TEXT) throw problem('too-long');
      const row = await store.account(account);
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      const answer = await ask(config, 'POST', `/api/sessions/${row.session}/messages/edit`, { chatId: chat, messageId: id, body: text });
      if (answer.status === 200 || answer.status === 201) {
        console.log(`wa msg-edit ok account=${row.id} chars=${text.length}`);
        return { ok: true, text };
      }
      const code = answer.status === 501 || (answer.status === 400 && /not supported/i.test(String(answer.body?.message || ''))) ? 'not-supported'
        : answer.status === 400 ? 'send-refused' : answer.status === 404 ? 'media-unavailable' : answer.status === 409 ? 'not-connected' : 'gateway-failed';
      throw problem(code);
    },
    'POST /api/wa/contact/block': async req => {
      employee(req);
      ensureAnyConfigured();
      const body = await readJson(req);
      const account = typeof body.account === 'string' ? body.account : '';
      const chat = resolveIncomingChat(body.chat);
      const block = body.block;
      if (!ACCOUNT.test(account) || !DIRECT_CHAT.test(chat) || typeof block !== 'boolean') throw problem('invalid-request');
      const row = await store.account(account);
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      const answer = await ask(config, block ? 'POST' : 'DELETE', `/api/sessions/${row.session}/contacts/${encodeURIComponent(chat)}/block`);
      if (answer.status === 200 || answer.status === 201 || answer.status === 204) {
        console.log(`wa block ok account=${row.id} block=${block ? 1 : 0}`);
        return { ok: true, blocked: block };
      }
      const code = answer.status === 501 || (answer.status === 400 && /not supported/i.test(String(answer.body?.message || ''))) ? 'not-supported'
        : answer.status === 400 ? 'send-refused' : answer.status === 404 ? 'media-unavailable' : answer.status === 409 ? 'not-connected' : 'gateway-failed';
      throw problem(code);
    },
    'POST /api/wa/contact/name': async req => {
      employee(req);
      ensureAnyConfigured();
      const body = await readJson(req);
      const account = typeof body.account === 'string' ? body.account : '';
      const chat = resolveIncomingChat(body.chat);
      const rawName = typeof body.name === 'string' ? body.name.trim() : '';
      if (!ACCOUNT.test(account) || !DIRECT_CHAT.test(chat) || !rawName) throw problem('invalid-request');
      if (rawName.length > CONTACT_NAME_MAX) throw problem('too-long');
      const row = await store.account(account);
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      // OpenWA's whatsapp-web.js adapter passes userPart(contactId) as phoneNumber to saveOrEditAddressbookContact,
      // so @lid chats MUST be resolved to a real phone number before calling PUT /contacts/:contactId.
      let num = piiGuard.isMaskedPlaceholder(body.phone) ? '' : digits(body.phone);
      if (num.length < 7 && chat.endsWith('@c.us')) num = digits(chat.split('@')[0]);
      if (num.length < 7 && chat.endsWith('@lid')) {
        const lookup = await ask(config, 'GET', `/api/sessions/${row.session}/contacts/${encodeURIComponent(chat)}`);
        if (lookup.status === 409) throw problem('not-connected');
        if (lookup.status === 200 && lookup.body && typeof lookup.body === 'object') {
          num = digits(lookup.body.number || lookup.body.phone);
        }
      }
      if (num.length < 7 || num.length > 15) throw problem('not-supported');
      const contactId = `${num}@c.us`;
      const answer = await ask(config, 'PUT', `/api/sessions/${row.session}/contacts/${encodeURIComponent(contactId)}`, { firstName: rawName });
      if (answer.status === 200 || answer.status === 201 || answer.status === 204) {
        const synced = answer.body?.success !== false;
        console.log(`wa contact-name ok account=${row.id} chars=${rawName.length} synced=${synced ? 1 : 0}`);
        return { ok: true, synced };
      }
      throw problem(mapWaProblem(answer));
    },
    'GET /api/wa/labels': async (req, url) => {
      const actor = employee(req);
      const vm = piiGuard.getEffectiveViewerMode(dir, actor);
      ensureAnyConfigured();
      const account = url.searchParams.get('account') || '';
      const includeChats = url.searchParams.get('chats') !== '0';
      if (!ACCOUNT.test(account)) throw problem('invalid-request');
      const row = await store.account(account);
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      const list = await ask(config, 'GET', `/api/sessions/${row.session}/labels`);
      if (list.status !== 200 || !Array.isArray(list.body)) {
        throw problem(mapWaProblem(list, { business: true }));
      }
      const labels = [];
      for (const raw of list.body.slice(0, 50)) {
        const id = String(raw?.id || '').trim();
        const name = String(raw?.name || '');
        if (!id || !name.trim() || /^[\u200e\u200f]/.test(name)) continue;
        const cleanName = name.trim().slice(0, 30);
        const rawHex = String(raw?.hexColor || '').trim();
        const hexColor = /^#[0-9a-f]{6}$/i.test(rawHex) ? rawHex : '';
        let chats = [];
        if (includeChats) {
          try {
            const ch = await ask(config, 'GET', `/api/sessions/${row.session}/labels/${encodeURIComponent(id)}/chats`);
            if (ch.status === 200 && Array.isArray(ch.body)) {
              chats = ch.body
                .filter(c => c && !c.isGroup && (c.kind || 'individual') === 'individual' && typeof c.id === 'string' && DIRECT_CHAT.test(c.id))
                .map(c => (vm.isMasked ? piiGuard.tokenizeChatId(dir, c.id) : c.id));
            }
          } catch {}
        }
        labels.push(includeChats ? { id, name: cleanName, hexColor, chats } : { id, name: cleanName, hexColor });
      }
      console.log(`wa labels ok account=${row.id} count=${labels.length} chats=${includeChats ? 1 : 0}`);
      return { ok: true, labels };
    },
    'POST /api/wa/labels/chat': async req => {
      employee(req);
      ensureAnyConfigured();
      const body = await readJson(req);
      const account = typeof body.account === 'string' ? body.account : '';
      const chat = resolveIncomingChat(body.chat);
      const labelId = typeof body.labelId === 'string' ? body.labelId.trim() : '';
      const add = body.add;
      if (!ACCOUNT.test(account) || !CHAT.test(chat) || !LABEL_ID.test(labelId) || typeof add !== 'boolean') throw problem('invalid-request');
      const row = await store.account(account);
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      const answer = add
        ? await ask(config, 'POST', `/api/sessions/${row.session}/labels/chat/${encodeURIComponent(chat)}`, { labelId })
        : await ask(config, 'DELETE', `/api/sessions/${row.session}/labels/chat/${encodeURIComponent(chat)}/${encodeURIComponent(labelId)}`);
      if (answer.status === 200 || answer.status === 201 || answer.status === 204) {
        const synced = answer.body?.success !== false;
        console.log(`wa label-chat ok account=${row.id} add=${add ? 1 : 0} synced=${synced ? 1 : 0}`);
        return { ok: true, labelId, add, synced };
      }
      throw problem(mapWaProblem(answer, { business: true }));
    },
    'POST /api/wa/archive': async req => {
      employee(req);
      ensureAnyConfigured();
      const body = await readJson(req);
      const account = typeof body.account === 'string' ? body.account : '';
      const chat = resolveIncomingChat(body.chat);
      const archive = body.archive;
      if (!ACCOUNT.test(account) || !CHAT.test(chat) || typeof archive !== 'boolean') throw problem('invalid-request');
      const row = await store.account(account);
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      const answer = await ask(config, 'POST', `/api/sessions/${row.session}/chats/archive`, { chatId: chat, archive });
      if (answer.status === 200 || answer.status === 201) {
        const synced = answer.body?.success !== false;
        if (synced) await store.setChatArchived(row.id, chat, archive);
        console.log(`wa archive ok account=${row.id} archive=${archive ? 1 : 0} synced=${synced ? 1 : 0}`);
        return { ok: true, archive, synced };
      }
      throw problem(mapWaProblem(answer));
    },
    'POST /api/wa/mute': async req => {
      employee(req);
      ensureAnyConfigured();
      const body = await readJson(req);
      const account = typeof body.account === 'string' ? body.account : '';
      const chat = resolveIncomingChat(body.chat);
      const muted = body.muted;
      if (!ACCOUNT.test(account) || !CHAT.test(chat) || typeof muted !== 'boolean') throw problem('invalid-request');
      let targetUntil = null;
      if (muted) {
        if (body.muteUntil === undefined || body.muteUntil === null) {
          targetUntil = MUTE_FOREVER_MS;
        } else {
          const n = body.muteUntil;
          if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MUTE_UNTIL_MAX_MS) throw problem('invalid-request');
          targetUntil = n;
        }
      }
      const row = await store.account(account);
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      const answer = await ask(config, 'POST', `/api/sessions/${row.session}/chats/mute`, { chatId: chat, muteUntil: targetUntil });
      if (answer.status === 200 || answer.status === 201) {
        const synced = answer.body?.success !== false;
        if (synced) await store.setChatMuted(row.id, chat, muted);
        console.log(`wa mute ok account=${row.id} muted=${muted ? 1 : 0} synced=${synced ? 1 : 0}`);
        return { ok: true, muted, muteUntil: targetUntil, synced };
      }
      throw problem(mapWaProblem(answer));
    },
    'POST /api/wa/read': async req => {
      employee(req);
      ensureAnyConfigured();
      const body = await readJson(req);
      const account = typeof body.account === 'string' ? body.account : '';
      const chat = resolveIncomingChat(body.chat);
      const unread = body.unread;
      if (!ACCOUNT.test(account) || !CHAT.test(chat) || typeof unread !== 'boolean') throw problem('invalid-request');
      const row = await store.account(account);
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      const endpoint = unread ? 'unread' : 'read';
      const answer = await ask(config, 'POST', `/api/sessions/${row.session}/chats/${endpoint}`, { chatId: chat });
      if (answer.status === 200 || answer.status === 201) {
        const synced = answer.body?.success !== false;
        if (synced) {
          await store.setChatUnread(row.id, chat, unread ? 1 : 0);
          recordReadOverride(row.id, chat, unread ? 1 : 0, await store.lastEvent());
        }
        console.log(`wa read ok account=${row.id} unread=${unread ? 1 : 0} synced=${synced ? 1 : 0}`);
        return { ok: true, unread, synced };
      }
      throw problem(mapWaProblem(answer));
    },
    'POST /api/wa/chat/clear': async req => {
      employee(req);
      ensureAnyConfigured();
      const body = await readJson(req);
      const account = typeof body.account === 'string' ? body.account : '';
      const chat = resolveIncomingChat(body.chat);
      if (!ACCOUNT.test(account) || !CHAT.test(chat)) throw problem('invalid-request');
      const row = await store.account(account);
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      const answer = await ask(config, 'DELETE', `/api/sessions/${row.session}/chats/${encodeURIComponent(chat)}/messages`);
      if (answer.status === 200 || answer.status === 201 || answer.status === 204) {
        const synced = answer.body?.success !== false;
        console.log(`wa chat-clear ok account=${row.id} synced=${synced ? 1 : 0}`);
        return { ok: true, synced };
      }
      throw problem(mapWaProblem(answer));
    },
    'POST /api/wa/chat/delete': async req => {
      employee(req);
      ensureAnyConfigured();
      const body = await readJson(req);
      const account = typeof body.account === 'string' ? body.account : '';
      const chat = resolveIncomingChat(body.chat);
      if (!ACCOUNT.test(account) || !CHAT.test(chat)) throw problem('invalid-request');
      const row = await store.account(account);
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      const answer = await ask(config, 'POST', `/api/sessions/${row.session}/chats/delete`, { chatId: chat });
      if (answer.status === 200 || answer.status === 201 || answer.status === 204) {
        const synced = answer.body?.success !== false;
        if (synced) await store.deleteChatRow(row.id, chat);
        console.log(`wa chat-delete ok account=${row.id} synced=${synced ? 1 : 0}`);
        return { ok: true, synced };
      }
      throw problem(mapWaProblem(answer));
    },
    'POST /api/wa/pin': async req => {
      employee(req);
      ensureAnyConfigured();
      const body = await readJson(req);
      const account = typeof body.account === 'string' ? body.account : '';
      const chat = resolveIncomingChat(body.chat);
      const pin = body.pin;
      if (!ACCOUNT.test(account) || !CHAT.test(chat) || typeof pin !== 'boolean') throw problem('invalid-request');
      const row = await store.account(account);
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      const answer = await ask(config, 'POST', `/api/sessions/${row.session}/chats/pin`, { chatId: chat, pin });
      if (answer.status === 200 || answer.status === 201) {
        const synced = answer.body?.success !== false;
        if (synced) await store.setChatPinned(row.id, chat, pin);
        console.log(`wa pin ok account=${row.id} pin=${pin ? 1 : 0} synced=${synced ? 1 : 0}`);
        return { ok: true, pin, synced, ...(synced ? {} : { reason: 'pin-limit' }) };
      }
      const code = answer.status === 400 ? 'send-refused' : answer.status === 404 ? 'media-unavailable' : answer.status === 409 ? 'not-connected' : 'gateway-failed';
      throw problem(code);
    },
    'GET /api/wa/pins': async (req, url) => {
      const actor = signedIn(req);
      const vm = piiGuard.getEffectiveViewerMode(dir, actor);
      const mapId = id => (vm.isMasked ? piiGuard.tokenizeChatId(dir, id) : id);
      const mapObj = obj => {
        if (!vm.isMasked || !obj) return obj;
        const out = {};
        for (const [k, v] of Object.entries(obj)) out[mapId(k)] = v;
        return out;
      };
      const configuredSlots = discoverConfiguredSlots();
      const accounts = {};
      const states = {};
      const rows = await store.accounts();
      for (const row of rows) {
        const pinned = (await store.pinnedChats(row.id)).map(mapId);
        accounts[row.id] = pinned;
        states[row.id] = {
          pinned,
          archived: (await store.archivedChats(row.id)).map(mapId),
          muted: (await store.mutedChats(row.id)).map(mapId),
          unread: mapObj(await store.unreadChats(row.id)),
          muteExpiration: {},
        };
      }
      const wantLive = url.searchParams.get('live') === '1';
      if (wantLive && configuredSlots.length && rows.length && now() - lastPinSyncAt >= 10000) {
        lastPinSyncAt = now();
        for (const row of rows) {
          const rowCfg = loadConfigForSlot(row.slot);
          if (!rowCfg.configured) continue;
          try {
            const list = await ask(rowCfg, 'GET', `/api/sessions/${row.session}/chats?limit=1000`);
            if (list.status !== 200 || !Array.isArray(list.body)) continue;
            const livePinned = [], liveArchived = [], liveMuted = [], liveUnread = {}, liveMuteExp = {};
            for (const chat of list.body) {
              const id = String(chat.id || '');
              if (!isAllowedChatKind(id, chat.kind, chat.isGroup)) continue;
              if (chat.pinned) livePinned.push(id);
              if (chat.archived) liveArchived.push(id);
              if (chat.muted) {
                liveMuted.push(id);
                const exp = Number(chat.muteExpiration) || 0;
                if (exp > 0) liveMuteExp[id] = exp;
              }
              const u = normalizeOpenWaUnread(chat.unreadCount);
              if (u > 0) liveUnread[id] = u;
            }
            await store.reconcileAccountStates(row.id, { pinnedIds: livePinned, archivedIds: liveArchived, mutedIds: liveMuted, unreadMap: liveUnread });
            accounts[row.id] = livePinned.map(mapId);
            states[row.id] = {
              pinned: livePinned.map(mapId),
              archived: liveArchived.map(mapId),
              muted: liveMuted.map(mapId),
              unread: mapObj(liveUnread),
              muteExpiration: mapObj(liveMuteExp),
            };
          } catch {}
        }
      }
      return { ok: true, accounts, states };
    },
    'POST /api/wa/sync': async req => {
      employee(req);
      ensureAnyConfigured();
      const t = now();
      if (t - lastManualSyncAt < 15000) return { ok: true, started: false };
      lastManualSyncAt = t;
      syncAll().catch(() => {});
      return { ok: true, started: true };
    },
    'POST /api/wa/check-number': async req => {
      const actor = employee(req);
      const vm = piiGuard.getEffectiveViewerMode(dir, actor);
      ensureAnyConfigured();
      const body = await readJson(req);
      const account = typeof body.account === 'string' ? body.account : '';
      const numDigits = typeof body.number === 'string' ? digits(body.number) : '';
      if (!ACCOUNT.test(account) || numDigits.length < 7 || numDigits.length > 15) throw problem('invalid-request');
      const row = await store.account(account);
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      const formatCheckOut = (res, cached) => {
        if (!vm.isMasked || !res?.whatsappId) return { ...res, cached };
        const tok = piiGuard.tokenizeChatId(dir, res.whatsappId);
        return {
          ...res,
          whatsappId: tok,
          avatarUrl: `/api/wa/avatar?account=${encodeURIComponent(row.id)}&chat=${encodeURIComponent(tok)}`,
          cached,
        };
      };
      const t = now(), cacheKey = `${row.id}:${numDigits}`, hit = checkCache.get(cacheKey);
      if (hit && t - hit.at < CHECK_CACHE_MS) return formatCheckOut(hit.result, true);
      while (checkTimestamps.length && t - checkTimestamps[0] >= CHECK_WINDOW_MS) checkTimestamps.shift();
      if (checkTimestamps.length >= CHECK_MAX_PER_MIN) throw problem('rate-limited');
      checkTimestamps.push(t);
      const answer = await ask(config, 'GET', `/api/sessions/${row.session}/contacts/check/${numDigits}`);
      if (answer.status === 409 || (answer.status === 400 && /not started|not connected|not ready/i.test(String(answer.body?.message || '')))) throw problem('not-connected');
      if (answer.status === 400) throw problem('invalid-request');
      if (answer.status !== 200) throw problem('gateway-failed');
      const exists = Boolean(answer.body?.exists);
      const whatsappId = exists && typeof answer.body?.whatsappId === 'string' && CHAT.test(answer.body.whatsappId)
        ? answer.body.whatsappId : null;
      let name = '', isBusiness = false;
      if (exists && whatsappId) {
        try {
          const profile = await ask(config, 'GET', `/api/sessions/${row.session}/contacts/${encodeURIComponent(whatsappId)}`);
          if (profile.status === 200 && profile.body && typeof profile.body === 'object') {
            const raw = String(profile.body.pushName || profile.body.pushname || profile.body.verifiedName || profile.body.name || profile.body.shortName || '').trim();
            if (raw && digits(raw) !== numDigits) name = raw.slice(0, 60);
            isBusiness = Boolean(profile.body.isBusiness);
          }
        } catch {}
      }
      const avatarUrl = exists && whatsappId
        ? `/api/wa/avatar?account=${encodeURIComponent(row.id)}&chat=${encodeURIComponent(whatsappId)}`
        : '';
      const result = { ok: true, exists, whatsappId, name, isBusiness, avatarUrl };
      if (checkCache.size >= CHECK_CACHE_MAX) {
        const oldest = checkCache.keys().next().value;
        if (oldest !== undefined) checkCache.delete(oldest);
      }
      checkCache.set(cacheKey, { at: t, result });
      console.log(`wa check ok account=${row.id} exists=${exists ? 1 : 0}`);
      return formatCheckOut(result, false);
    },
    'GET /api/wa/media': media,
    'GET /api/wa/avatar': avatar,
    'GET /api/wa/group': async (req, url) => {
      const actor = signedIn(req);
      const vm = piiGuard.getEffectiveViewerMode(dir, actor);
      const maskGroupOut = (res, cached) => {
        if (!vm.isMasked) return { ...res, cached };
        return {
          ...res,
          description: vm.bodyMasking ? piiGuard.maskBodyText(res.description) : res.description,
          participants: (res.participants || []).map(p => ({
            ...p,
            id: piiGuard.tokenizeChatId(dir, p.id),
            number: p.number ? piiGuard.maskPhone(p.number) : '',
            name: piiGuard.maskDisplayName(p.name, { fallbackPhone: p.number }),
          })),
          cached,
        };
      };
      ensureAnyConfigured();
      const account = url.searchParams.get('account') || '';
      const chat = url.searchParams.get('chat') || '';
      const wantRefresh = url.searchParams.get('refresh') === '1';
      if (!ACCOUNT.test(account) || !GROUP_CHAT.test(chat)) throw problem('invalid-request');
      const row = await store.account(account);
      if (!row) throw problem('unknown-account');
      const config = settingsForRow(row);
      const t = now(), cacheKey = `${row.id}:${chat}`, hit = groupInfoCache.get(cacheKey);
      if (hit && ((!wantRefresh && t - hit.at < GROUP_INFO_CACHE_MS) || (wantRefresh && t - hit.at < GROUP_INFO_REFRESH_COOLDOWN_MS))) {
        return maskGroupOut(hit.result, true);
      }
      const answer = await ask(config, 'GET', `/api/sessions/${row.session}/groups/${encodeURIComponent(chat)}`);
      if (answer.status === 409 || (answer.status === 400 && /not started|not connected|not ready/i.test(String(answer.body?.message || '')))) throw problem('not-connected');
      if (answer.status === 404) throw problem('media-unavailable');
      if (answer.status === 400) throw problem('send-refused');
      if (answer.status !== 200 || !answer.body || typeof answer.body !== 'object') throw problem('gateway-failed');
      const raw = answer.body;
      const rawParts = Array.isArray(raw.participants) ? raw.participants : [];
      // OpenWA's /groups/:gid often omits contact pushNames; enrich cleanly from /contacts in one cached call.
      const contactNames = new Map();
      if (rawParts.some(p => !String(p?.name || p?.pushName || p?.notifyName || '').trim())) {
        try {
          const cRes = await ask(config, 'GET', `/api/sessions/${row.session}/contacts`);
          const cArr = cRes.status === 200 ? (Array.isArray(cRes.body) ? cRes.body : (Array.isArray(cRes.body?.contacts) ? cRes.body.contacts : [])) : [];
          for (const ct of cArr) {
            const cName = String(ct?.name || ct?.pushName || ct?.pushname || ct?.verifiedName || ct?.shortName || '').trim().slice(0, 80);
            if (!cName) continue;
            const cId = String(ct?.id || '').trim();
            const cNum = digits(ct?.number || ct?.phone || '') || (/^([0-9]{5,20})@c\.us$/.exec(cId)?.[1] || '');
            if (cId && !contactNames.has(cId)) contactNames.set(cId, cName);
            if (cNum && !contactNames.has(cNum)) contactNames.set(cNum, cName);
          }
        } catch {}
      }
      const rank = p => (p.role === 'owner' ? 0 : p.role === 'admin' ? 1 : 2);
      let selfDigits = accountPhones.get(row.id) || digits(raw.me || raw.selfPhone || '');
      if (!selfDigits && (site?.readDocInternal || site?.data?.read)) {
        try {
          const accts = (site?.readDocInternal
            ? await site.readDocInternal(['accounts'])
            : site.data.read(['accounts']))?.data?.accounts;
          const hitA = Array.isArray(accts) ? accts.find(a => a && a.id === row.id) : null;
          selfDigits = digits(hitA?.phone || hitA?.number || '');
        } catch {}
      }
      const participants = rawParts.slice(0, GROUP_INFO_MAX_PARTICIPANTS).map(p => {
        const id = String(p?.id || '').trim().slice(0, 80);
        const idNum = /^([0-9]{5,20})@c\.us$/.exec(id)?.[1] || '';
        const number = digits(p?.number || p?.phone || '') || idNum;
        const rawName = String(p?.name || p?.pushName || p?.notifyName || '').trim().slice(0, 80)
          || contactNames.get(id)
          || (number ? contactNames.get(number) : '')
          || '';
        const name = rawName && digits(rawName) !== number ? rawName : '';
        const role = p?.isSuperAdmin ? 'owner' : p?.isAdmin ? 'admin' : 'member';
        const isSelf = Boolean(selfDigits && number && number === selfDigits);
        return { id, number, name, role, ...(isSelf ? { isSelf: true } : {}) };
      }).filter(p => p.id || p.number);
      participants.sort((a, b) => rank(a) - rank(b) || (a.number || a.id).localeCompare(b.number || b.id));
      const rawCreated = Number(raw.createdAt) || 0;
      const createdAt = rawCreated > 0 ? (rawCreated < 1e12 ? rawCreated * 1000 : rawCreated) : 0;
      const result = {
        ok: true,
        id: String(raw.id || chat),
        name: String(raw.name || '').trim().slice(0, 120),
        description: String(raw.description || '').trim().slice(0, 2000),
        announce: Boolean(raw.announce || raw.isAnnounce),
        readOnly: Boolean(raw.isReadOnly),
        locked: Boolean(raw.locked),
        createdAt,
        participantCount: rawParts.length,
        participants,
        fetchedAt: t,
      };
      if (groupInfoCache.size >= GROUP_INFO_CACHE_MAX) {
        const oldest = groupInfoCache.keys().next().value;
        if (oldest !== undefined) groupInfoCache.delete(oldest);
      }
      groupInfoCache.set(cacheKey, { at: t, result });
      console.log(`wa group-info ok account=${row.id} members=${result.participantCount}`);
      return maskGroupOut(result, false);
    },
    'POST /api/wa/transcribe': transcribe,

    // Wave M2A: Durable Outbox & OpenWA Pipe Decoupling Routes
    'GET /api/wa/outbox': async req => {
      const actor = employee(req);
      const vm = piiGuard.getEffectiveViewerMode(dir, actor);
      const rows = await store.outboxList({ limit: 100 });
      const counts = await store.outboxCounts();
      return {
        ok: true,
        counts,
        items: rows.map(r => formatOutboxForViewer(r, vm)),
      };
    },
    'POST /api/wa/outbox/enqueue': async req => {
      const actor = employee(req);
      const vm = piiGuard.getEffectiveViewerMode(dir, actor);
      const body = await readJson(req);
      const account = typeof body.account === 'string' ? body.account.trim() : '';
      const rawTo = typeof body.to === 'string' ? body.to.trim() : '';
      const to = resolveIncomingChat(rawTo);
      const text = typeof body.text === 'string' ? body.text : '';
      const requestId = typeof body.requestId === 'string' && CLIENT.test(body.requestId)
        ? body.requestId
        : `obx_${crypto.randomBytes(10).toString('hex')}`;
      const customerId = typeof body.customerId === 'string' ? body.customerId.trim().slice(0, 64) : '';
      const quoteId = body.quotedMessageId ? resolveIncomingMessageId(body.quotedMessageId) : '';
      const mentions = Array.isArray(body.mentions) ? body.mentions : [];
      if (!ACCOUNT.test(account) || !CHAT.test(to) || !text.trim() || text.length > MAX_TEXT) throw problem('invalid-request');
      if (quoteId && !MESSAGE.test(quoteId)) throw problem('invalid-request');
      const existing = await store.outboxByRequest(requestId);
      if (existing) {
        return { ok: true, deduplicated: true, item: formatOutboxForViewer(existing, vm), counts: await store.outboxCounts() };
      }
      const id = `ob_${crypto.randomBytes(10).toString('hex')}`;
      const created = await store.outboxEnqueue({
        id, account, chat: to, customerId, text: text.trim(), requestId, quotedMessageId: quoteId, mentions, createdBy: actor.username || siteId,
      });
      console.log(`wa outbox enqueued id=${id} account=${account} chars=${text.trim().length}`);
      // Best-effort non-blocking immediate flush if account is currently online
      if (body.tryImmediate && await store.account(account)) {
        const res = await deliverOutboxItem(created, actor).catch(() => null);
        if (res?.item) return { ok: true, delivered: res.delivered, item: formatOutboxForViewer(res.item, vm), counts: await store.outboxCounts() };
      }
      return { ok: true, delivered: false, item: formatOutboxForViewer(created, vm), counts: await store.outboxCounts() };
    },
    'POST /api/wa/outbox/retry': async req => {
      const actor = employee(req);
      const vm = piiGuard.getEffectiveViewerMode(dir, actor);
      const body = await readJson(req);
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      const targetAccount = typeof body.targetAccount === 'string' && ACCOUNT.test(body.targetAccount.trim())
        ? body.targetAccount.trim()
        : '';
      if (id) {
        let item = await store.outboxGet(id);
        if (!item) throw problem('outbox-not-found');
        if (item.status === 'sent' || item.status === 'cancelled') {
          return { ok: true, delivered: item.status === 'sent', item: formatOutboxForViewer(item, vm), counts: await store.outboxCounts() };
        }
        if (targetAccount && targetAccount !== item.account) {
          item = await store.outboxUpdate(id, { account: targetAccount, status: 'queued', lastError: '' });
        } else if (item.status === 'failed') {
          item = await store.outboxUpdate(id, { status: 'queued', lastError: '' });
        }
        const res = await deliverOutboxItem(item, actor);
        return { ok: true, delivered: res.delivered, error: res.error || '', item: formatOutboxForViewer(res.item, vm), counts: await store.outboxCounts() };
      }
      // Retry all queued/failed for a given account (or all accounts)
      const acctFilter = typeof body.account === 'string' && ACCOUNT.test(body.account.trim()) ? body.account.trim() : '';
      const rows = (await store.outboxList({ limit: 50 })).filter(r => ['queued', 'failed'].includes(r.status) && (!acctFilter || r.account === acctFilter));
      let sent = 0, failed = 0;
      for (const r of rows) {
        let cur = r;
        if (targetAccount && targetAccount !== cur.account) cur = await store.outboxUpdate(cur.id, { account: targetAccount, status: 'queued', lastError: '' });
        else if (cur.status === 'failed') cur = await store.outboxUpdate(cur.id, { status: 'queued', lastError: '' });
        const res = await deliverOutboxItem(cur, actor);
        if (res.delivered) sent += 1;
        else failed += 1;
      }
      return { ok: true, attempted: rows.length, sent, failed, counts: await store.outboxCounts() };
    },
    'POST /api/wa/outbox/cancel': async req => {
      const actor = employee(req);
      const vm = piiGuard.getEffectiveViewerMode(dir, actor);
      const body = await readJson(req);
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      const item = await store.outboxGet(id);
      if (!item) throw problem('outbox-not-found');
      if (item.status === 'sent') return { ok: true, item: formatOutboxForViewer(item, vm), counts: await store.outboxCounts() };
      const updated = await store.outboxUpdate(id, { status: 'cancelled' });
      console.log(`wa outbox cancelled id=${id} by=${actor.username || siteId}`);
      return { ok: true, item: formatOutboxForViewer(updated, vm), counts: await store.outboxCounts() };
    },
    'POST /api/wa/handoff-account': async req => {
      const actor = employee(req);
      const body = await readJson(req);
      const fromAccount = typeof body.fromAccount === 'string' ? body.fromAccount.trim() : '';
      const toAccount = typeof body.toAccount === 'string' ? body.toAccount.trim() : '';
      if (!ACCOUNT.test(fromAccount) || !ACCOUNT.test(toAccount) || fromAccount === toAccount) throw problem('invalid-request');
      // Re-route any queued/failed outbox items on fromAccount -> toAccount atomically too
      const pendingOutbox = (await store.outboxList({ limit: 200 })).filter(r => r.account === fromAccount && ['queued', 'failed'].includes(r.status));
      for (const ob of pendingOutbox) {
        await store.outboxUpdate(ob.id, { account: toAccount, status: 'queued', lastError: '' });
      }
      const result = await waHandoff.handoffAccountThreads({
        dir,
        siteId,
        fromAccountId: fromAccount,
        toAccountId: toAccount,
        actor,
        site,
        now,
      });
      console.log(`wa handoff-account ok site=${siteId} from=${fromAccount} to=${toAccount} merged=${result.merged} moved=${result.moved} outboxRerouted=${pendingOutbox.length}`);
      if (pendingOutbox.length > 0 && await store.account(toAccount)) {
        flushOutboxForAccount(toAccount).catch(() => {});
      }
      return { ...result, outboxRerouted: pendingOutbox.length };
    },

    'POST /api/wa/hook': async req => handleHook(req, openwaSlots.PRIMARY_SLOT),
  };

  async function handle(req, res, pathname) {
    const slotHookMatch = pathname.match(/^\/api\/wa\/hook\/(s[2-8])$/);
    const isHookRoute = pathname === '/api/wa/hook' || Boolean(slotHookMatch);
    const route = slotHookMatch
      ? (req.method === 'POST' ? (r => handleHook(r, slotHookMatch[1])) : null)
      : routes[`${req.method} ${pathname}`];
    if (!route) {
      const known = Boolean(slotHookMatch) || Object.keys(routes).some(key => key.endsWith(' ' + pathname));
      return sendJson(res, known ? 405 : 404, { error: known ? 'method-not-allowed' : 'not-found' });
    }
    // A page of another site must not act with this site's cookie: check Sec-Fetch-Site and Origin against Host.
    const origin = req.headers.origin;
    const host = String(req.headers.host || '').trim().toLowerCase();
    const badOrigin = origin && (() => {
      if (!host) return true;
      try {
        const u = new URL(origin);
        const hasPort = host.startsWith('[') ? host.includes(']:') : host.includes(':');
        return hasPort ? u.host.toLowerCase() !== host : u.hostname.toLowerCase() !== host;
      } catch { return true; }
    })();
    if (!isHookRoute && req.method !== 'GET' && (req.headers['sec-fetch-site'] === 'cross-site' || badOrigin)) {
      req.resume();
      return sendJson(res, 403, { error: 'forbidden' });
    }
    try {
      const answer = await route(req, new URL(req.url, 'http://localhost'), res);
      return answer === SENT ? undefined : sendJson(res, 200, answer);
    } catch (error) {
      if (!error.code || !Object.hasOwn(STATUS, error.code)) {
        console.error(`wa request failed route=${req.method} ${pathname} error=${error.code || error.name}`);
        return sendJson(res, 500, { error: 'internal' });
      }
      if (error.code === 'gateway-unreachable' || error.code === 'gateway-refused' || error.code === 'gateway-failed') console.error(`wa request failed route=${req.method} ${pathname} error=${error.code}`);
      const errBody = error.payload && typeof error.payload === 'object' ? { ...error.payload, error: error.code } : { error: error.code };
      return sendJson(res, STATUS[error.code], errBody);
    }
  }

  // ---- Wave M2A: Proactive Media Archiver & Durable Outbox FIFO Flusher ----
  const warmMediaQueue = [];
  let warmMediaRunning = 0;
  const warmMediaSeen = new Set();
  function scheduleWarmMediaArchive(row, chat, msgId) {
    if (draining || !row) return;
    const key = mediaKey(row.id, chat, msgId);
    if (warmMediaSeen.has(key) || mediaKept(key)) return;
    if (warmMediaQueue.length >= 60) return;
    warmMediaSeen.add(key);
    warmMediaQueue.push({ row, chat, msgId, key });
    drainWarmMediaQueue();
  }
  function drainWarmMediaQueue() {
    while (!draining && warmMediaRunning < 2 && warmMediaQueue.length > 0) {
      const job = warmMediaQueue.shift();
      warmMediaRunning += 1;
      (async () => {
        try {
          if (mediaKept(job.key)) return;
          const cfg = loadConfigForSlot(job.row.slot);
          if (!cfg.configured) return;
          await mediaFetch(cfg, job.row, job.chat, job.msgId);
        } catch {}
      })().finally(() => {
        warmMediaRunning -= 1;
        if (warmMediaSeen.size > 2000) warmMediaSeen.clear();
        drainWarmMediaQueue();
      });
    }
  }

  function formatOutboxForViewer(r, vm) {
    if (!r) return null;
    const chat = vm?.isMasked ? piiGuard.tokenizeChatId(dir, r.chat) : r.chat;
    const text = vm?.bodyMasking ? piiGuard.maskBodyText(r.text) : r.text;
    return {
      id: r.id,
      account: r.account,
      chat,
      customerId: r.customer_id || '',
      text,
      requestId: r.request_id,
      status: r.status,
      attempts: Number(r.attempts || 0),
      lastError: r.last_error || '',
      messageId: r.message_id || '',
      createdAt: Number(r.created_at || 0),
      updatedAt: Number(r.updated_at || 0),
      sentAt: Number(r.sent_at || 0),
    };
  }

  const outboxFlushing = new Set();
  async function deliverOutboxItem(item, actor = null) {
    const cur = await store.outboxGet(item.id);
    if (!cur || !['queued', 'failed'].includes(cur.status)) {
      return { delivered: cur?.status === 'sent', item: cur || item, error: '' };
    }
    const row = await store.account(cur.account);
    if (!row) {
      const updated = await store.outboxUpdate(cur.id, { status: 'failed', attempts: Number(cur.attempts || 0) + 1, lastError: 'account-not-linked' });
      return { delivered: false, item: updated, error: 'account-not-linked' };
    }
    const config = loadConfigForSlot(row.slot);
    if (!config.configured) {
      const updated = await store.outboxUpdate(cur.id, { status: 'queued', lastError: 'not-configured' });
      return { delivered: false, item: updated, error: 'not-configured' };
    }
    let mentions = [];
    try { mentions = JSON.parse(cur.mentions_json || '[]'); } catch {}
    const { wireText, mentionJids } = isGroupChatId(cur.chat) ? resolveOutgoingMentions(cur.text, mentions) : { wireText: cur.text, mentionJids: [] };
    const quoteId = cur.quoted_message_id || '';
    const digestTuple = [row.id, cur.chat, wireText, ...(quoteId ? [quoteId] : []), ...(mentionJids.length ? [mentionJids] : [])];
    const digest = crypto.createHash('sha256').update(JSON.stringify(digestTuple)).digest('hex');
    const earlier = await store.request(cur.request_id);
    if (earlier?.outcome) {
      const out = JSON.parse(earlier.outcome);
      const done = await store.outboxUpdate(cur.id, { status: 'sent', messageId: String(out.messageId || ''), sentAt: Number(out.timestamp || now()), lastError: '' });
      return { delivered: true, item: done, error: '' };
    }
    if (!earlier) await store.addRequest(cur.request_id, digest);
    await store.outboxUpdate(cur.id, { status: 'sending', attempts: Number(cur.attempts || 0) + 1 });
    const endpoint = quoteId ? `/api/sessions/${row.session}/messages/reply` : `/api/sessions/${row.session}/messages/send-text`;
    const payload = quoteId
      ? { chatId: cur.chat, quotedMessageId: quoteId, text: wireText, ...(mentionJids.length ? { mentions: mentionJids } : {}) }
      : { chatId: cur.chat, text: wireText, ...(mentionJids.length ? { mentions: mentionJids } : {}) };
    try {
      const answer = await ask(config, 'POST', endpoint, payload, { 'Idempotency-Key': `${siteId}-${cur.request_id}` });
      if ((answer.status === 201 || answer.status === 200) && answer.body?.messageId) {
        const outcome = { messageId: String(answer.body.messageId), timestamp: Number(answer.body.timestamp) > 0 ? Number(answer.body.timestamp) * 1000 : now() };
        await store.finishRequest(cur.request_id, outcome);
        const done = await store.outboxUpdate(cur.id, { status: 'sent', messageId: outcome.messageId, sentAt: outcome.timestamp, lastError: '' });
        syncWaActivity({
          dir,
          siteId,
          chatId: cur.chat,
          side: 'out',
          preview: cur.text,
          fullText: cur.text,
          actorName: actor?.name || actor?.username || cur.created_by || siteId,
          messageId: outcome.messageId,
          isLive: true,
          occurredAt: new Date(outcome.timestamp).toISOString(),
        });
        await store.addEvent({
          key: `outbox_sent_${cur.id}`,
          account: row.id,
          name: 'outbox.delivered',
          at: new Date(outcome.timestamp).toISOString(),
          body: JSON.stringify({
            outboxId: cur.id,
            requestId: cur.request_id,
            customerId: cur.customer_id || '',
            chat: cur.chat,
            messageId: outcome.messageId,
            text: cur.text,
            timestamp: outcome.timestamp,
            status: 'sent',
          }),
        });
        wake();
        console.log(`wa outbox delivered id=${cur.id} account=${row.id}`);
        return { delivered: true, item: done, error: '' };
      }
      const errCode = answer.status === 400 ? 'send-refused' : (answer.status === 404 || answer.status === 409 ? 'not-connected' : 'gateway-failed');
      const transient = errCode === 'not-connected' || errCode === 'gateway-failed';
      const nextAttempts = Number(cur.attempts || 0) + 1;
      const nextStatus = transient && nextAttempts < 5 ? 'queued' : 'failed';
      const upd = await store.outboxUpdate(cur.id, { status: nextStatus, lastError: errCode });
      return { delivered: false, item: upd, error: errCode };
    } catch (err) {
      const errCode = err?.code || 'gateway-unreachable';
      const transient = ['gateway-unreachable', 'not-connected', 'gateway-failed'].includes(errCode);
      const nextAttempts = Number(cur.attempts || 0) + 1;
      const nextStatus = transient && nextAttempts < 5 ? 'queued' : 'failed';
      const upd = await store.outboxUpdate(cur.id, { status: nextStatus, lastError: errCode });
      return { delivered: false, item: upd, error: errCode };
    }
  }

  async function flushOutboxForAccount(accountId) {
    if (draining || !accountId || outboxFlushing.has(accountId)) return;
    const due = await store.outboxDueForAccount(accountId);
    if (!due.length) return;
    outboxFlushing.add(accountId);
    try {
      for (const item of due) {
        if (draining) break;
        const res = await deliverOutboxItem(item);
        if (!res.delivered && ['gateway-unreachable', 'not-connected'].includes(res.error)) break;
        if (due.length > 1) await sleepDrainable(1200);
      }
    } finally {
      outboxFlushing.delete(accountId);
    }
  }

  // ---- catching up with WhatsApp ----
  // What is on a number but did not come through the hook is fetched from OpenWA and put into the feed: when
  // a number comes online, its chats with one person and the latest messages of each; at intervals, only the
  // chats that hold something newer than what is known here. Chats are read one after the other, with a pause,
  // so that the number is not kept busy.
  const syncing = new Set();
  const deepSyncing = new Set();
  const deepTimers = new Map();
  const deepRetry = new Map();
  const drainWaiters = new Set();
  let lastManualSyncAt = 0;
  let lastPinSyncAt = 0;
  const checkCache = new Map();
  const groupInfoCache = new Map();
  const checkTimestamps = [];
  function sleepDrainable(ms) {
    if (draining || !(ms > 0)) return Promise.resolve();
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        timers.delete(timer);
        drainWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref();
      timers.add(timer);
      drainWaiters.add(done);
    });
  }
  async function syncAccount(account) {
    const row = await store.account(account);
    if (!row || syncing.has(account)) return;
    const config = loadConfigForSlot(row.slot);
    if (!config.configured) return;
    syncing.add(account);
    let chats = 0, messages = 0;
    try {
      flushOutboxForAccount(account).catch(() => {});
      const list = await ask(config, 'GET', `/api/sessions/${row.session}/chats?limit=1000`);
      if (list.status !== 200 || !Array.isArray(list.body)) return;
      for (const chat of list.body) {
        if (draining) break;
        const id = String(chat.id || ''), stamp = Number(chat.timestamp) || 0;
        if (!isAllowedChatKind(id, chat.kind, chat.isGroup)) continue;
        const isGroup = Boolean(chat.isGroup) || chat.kind === 'group' || isGroupChatId(id);
        const known = await store.chat(account, id);
        const pinned = chat.pinned ? 1 : 0;
        const archived = chat.archived ? 1 : 0;
        const muted = chat.muted ? 1 : 0;
        const unread = normalizeOpenWaUnread(chat.unreadCount);
        // Skip brand-new 1:1 empty chat shells before querying history/contacts (WhatsApp Web's Store.Chat
        // materializes timestamp=0, unread=0 shells after read-only check-number/profile lookups).
        if (!isGroup && !known?.imported && stamp <= 0 && unread === 0 && !chat.lastMessage) continue;
        const muteExp = muted && Number(chat.muteExpiration) > 0 ? Math.trunc(Number(chat.muteExpiration)) : 0;
        const pinChanged = Boolean(known?.imported) && ((known.pinned === 1) !== Boolean(pinned));
        const archChanged = Boolean(known?.imported) && (known.archived === null ? Boolean(archived) : (known.archived === 1) !== Boolean(archived));
        const muteChanged = Boolean(known?.imported) && (known.muted === null ? Boolean(muted) : (known.muted === 1) !== Boolean(muted));
        const unreadChanged = Boolean(known?.imported) && known.unread !== null && known.unread !== unread;
        if (known?.imported && stamp <= known.stamp) {
          if (!pinChanged && !archChanged && !muteChanged && !unreadChanged) {
            if (known.archived === null || known.muted === null || known.unread === null) {
              await store.keepChat(account, id, stamp, true, pinned, archived, muted, unread);
            }
            continue;
          }
          const at = new Date(now()).toISOString();
          const phone = isGroup ? '' : (id.endsWith('@c.us') ? id.split('@')[0] : '');
          await store.addEvent({
            key: `chat_state_${account}_${id}_${pinned}_${archived}_${muted}_${unread}_${now()}`,
            account, name: 'sync.chat', at,
            body: JSON.stringify({
              chatId: id, name: String(chat.name || ''), phone, unread, timestamp: stamp,
              pinned: Boolean(pinned), archived: Boolean(archived), muted: Boolean(muted),
              ...(muteExp > 0 ? { muteExpiration: muteExp } : {}),
              ...(isGroup ? { isGroup: true } : {}),
            }),
          });
          await store.keepChat(account, id, stamp, true, pinned, archived, muted, unread);
          wake();
          continue;
        }
        const history = await ask(config, 'GET', `/api/sessions/${row.session}/messages/${encodeURIComponent(id)}/history?limit=${SYNC_MESSAGES}`);
        // A number that is no longer connected ends the run; any other refusal only skips this chat.
        if (history.status === 409 || history.status === 503) break;
        if (history.status !== 200 || !Array.isArray(history.body)) continue;
        const validHistory = history.body.filter(m => m && typeof m.id === 'string' && m.id && !SYNC_SKIP.includes(m.type));
        // Never auto-create a brand-new 1:1 inbox customer from a WhatsApp chat with zero real messages.
        if (!isGroup && !known?.imported && validHistory.length === 0) continue;
        // WhatsApp names most chats by a privacy id; the contact tells the phone number where it is known. Groups have no phone.
        const contact = !isGroup && id.endsWith('@lid') ? await ask(config, 'GET', `/api/sessions/${row.session}/contacts/${encodeURIComponent(id)}`) : null;
        const phone = isGroup ? '' : (contact ? digits(contact.status === 200 ? contact.body?.number : '') : id.split('@')[0]);
        const at = new Date(now()).toISOString();
        const pinField = pinned ? { pinned: true } : known?.pinned === 1 ? { pinned: false } : {};
        const archField = archived ? { archived: true } : known?.archived === 1 ? { archived: false } : {};
        const muteField = muted ? { muted: true, ...(muteExp > 0 ? { muteExpiration: muteExp } : {}) } : known?.muted === 1 ? { muted: false } : {};
        await store.addEvent({ key: `chat_${account}_${id}_${stamp}`, account, name: 'sync.chat', at, body: JSON.stringify({ chatId: id, name: String(chat.name || ''), phone, unread, timestamp: stamp, ...(isGroup ? { isGroup: true } : {}), ...pinField, ...archField, ...muteField }) });
        // First time importing a group chat: ignore seen_message so messages whose earlier webhooks were dropped
        // before group support existed are cleanly backfilled (event.key hist_<account>_<id> stays idempotent).
        const firstGroupImport = isGroup && !known?.imported;
        for (const m of validHistory) {
          if (!firstGroupImport && await store.hasMessage(account, m.id)) continue;
          if (m.media && typeof m.media === 'object') delete m.media.data;
          if (await store.addEvent({ key: `hist_${account}_${m.id}`, account, name: 'sync.message', at, body: JSON.stringify({ ...m, body: String(m.body || '').slice(0, MAX_TEXT) }) })) {
            await store.markMessage(account, m.id);
            messages += 1;
          }
        }
        await store.keepChat(account, id, stamp, true, pinned, archived, muted, unread);
        chats += 1;
        wake();
        if (sync.pause) await sleepDrainable(sync.pause);
      }
    } catch (error) {
      console.error(`wa sync failed account=${account} error=${error.code || error.name}`);
    } finally {
      syncing.delete(account);
      if (chats) console.log(`wa sync ok account=${account} chats=${chats} messages=${messages}`);
      if (!draining && (sync.every > 0 || deepSync?.auto === true) && (deepSync?.limit || 0) > 0 && (await store.pendingDeepChats(account)).length > 0) {
        deepSyncSoon(account);
      }
    }
  }
  // Low-priority silent full-history backfill: walks chats marked imported=1 & deep_synced=0 newest-first, fetching
  // up to deepSync.limit (default 2000) metadata-only messages via OpenWA's deep=true flag and storing only unseen
  // earlier messages as silent sync.message (history: true) events. Resumes seamlessly across restarts.
  async function deepSyncAccount(account) {
    const limit = Math.max(0, Math.trunc(Number(deepSync?.limit) || 0));
    if (draining || limit <= 0 || deepSyncing.has(account)) return { chats: 0, messages: 0 };
    const row = await store.account(account);
    if (!row) return { chats: 0, messages: 0 };
    const config = loadConfigForSlot(row.slot);
    if (!config.configured) return { chats: 0, messages: 0 };
    const pending = await store.pendingDeepChats(account);
    if (!pending.length) return { chats: 0, messages: 0 };
    deepSyncing.add(account);
    let chats = 0, messages = 0;
    const timeout = Number(deepSync?.timeout) || DEEP_SYNC_TIMEOUT_MS;
    const pause = deepSync?.pause === undefined ? DEEP_SYNC_PAUSE_MS : Number(deepSync.pause);
    try {
      for (const id of pending) {
        if (draining || !(await store.account(account))) break;
        // Yield to higher-priority incremental sync so live catch-up is never slowed down.
        while (syncing.has(account) && !draining) await sleepDrainable(2000);
        if (draining || !(await store.account(account))) break;
        const retryKey = `${account}:${id}`;
        if ((deepRetry.get(retryKey) || 0) > now()) continue;
        let history;
        try {
          history = await ask(config, 'GET', `/api/sessions/${row.session}/messages/${encodeURIComponent(id)}/history?limit=${limit}&deep=true`, undefined, {}, timeout);
        } catch (error) {
          if (error.code === 'gateway-unreachable' || error.code === 'gateway-refused') break;
          deepRetry.set(retryKey, now() + DEEP_SYNC_RETRY_MS);
          continue;
        }
        if (history.status === 409 || history.status === 503 || history.status === 501) break;
        if (history.status === 404 || history.status === 400) {
          await store.markChatDeepSynced(account, id);
          deepRetry.delete(retryKey);
          continue;
        }
        if (history.status !== 200 || !Array.isArray(history.body)) {
          deepRetry.set(retryKey, now() + DEEP_SYNC_RETRY_MS);
          continue;
        }
        const at = new Date(now()).toISOString();
        const isGroup = isGroupChatId(id);
        let added = 0;
        for (const m of history.body) {
          if (!m || typeof m.id !== 'string' || !m.id || SYNC_SKIP.includes(m.type)) continue;
          if (!isGroup && await store.hasMessage(account, m.id)) continue;
          if (m.media && typeof m.media === 'object') delete m.media.data;
          if (await store.addEvent({ key: `hist_${account}_${m.id}`, account, name: 'sync.message', at, body: JSON.stringify({ ...m, body: String(m.body || '').slice(0, MAX_TEXT) }) })) {
            await store.markMessage(account, m.id);
            added += 1;
            messages += 1;
          }
        }
        await store.markChatDeepSynced(account, id);
        deepRetry.delete(retryKey);
        chats += 1;
        if (added > 0) wake();
        if (pause > 0 && !draining) await sleepDrainable(pause);
      }
    } catch (error) {
      console.error(`wa deep-sync failed account=${account} error=${error.code || error.name}`);
    } finally {
      deepSyncing.delete(account);
      if (chats) console.log(`wa deep-sync ok account=${account} chats=${chats} messages=${messages}`);
    }
    return { chats, messages };
  }
  const syncAll = async () => { await sweepIdleQr().catch(() => {}); for (const row of await store.accounts()) await syncAccount(row.id); };
  const timers = new Set();
  function deepSyncSoon(account) {
    if (draining || deepSyncing.has(account) || deepTimers.has(account)) return;
    const delay = deepSync?.delay === undefined ? DEEP_SYNC_DELAY_MS : Math.max(0, Number(deepSync.delay) || 0);
    const timer = setTimeout(() => {
      timers.delete(timer);
      deepTimers.delete(account);
      deepSyncAccount(account).catch(() => {});
    }, delay);
    timer.unref();
    timers.add(timer);
    deepTimers.set(account, timer);
  }
  // Runs soon, not at once: a number that just came online settles first, and several triggers become one run.
  function syncSoon(account) {
    const timer = setTimeout(() => { timers.delete(timer); (account ? syncAccount(account) : syncAll()).catch(() => {}); }, sync.delay);
    timer.unref();
    timers.add(timer);
  }
  if (sync.every > 0) {
    syncSoon();
    const every = setInterval(() => { syncAll().catch(() => {}); }, sync.every);
    every.unref();
    timers.add(every);
  }

  let draining = false;
  function drain() {
    draining = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    deepTimers.clear();
    for (const done of [...drainWaiters]) done();
    drainWaiters.clear();
    wake();
  }
  const subscribeWake = fn => {
    if (typeof fn !== 'function') return () => {};
    waiting.add(fn);
    return () => waiting.delete(fn);
  };
  return { handle, store, subscribeWake, recordReadOverride, getReadOverride, sync: syncAccount, deepSync: deepSyncAccount, sweepIdleQr, drain, close: () => { drain(); for (const timer of scanTimers.values()) clearTimeout(timer); scanTimers.clear(); store.close(); } };
}

module.exports = { create, loadConfig, present, signed, mediaKind, sendForm, EVENTS, STATES };
