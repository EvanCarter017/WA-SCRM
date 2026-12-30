// Sign-in and data routes of one sub-site, used by the preview server when WA_SCRM_DATA_DIR is set:
//   GET  /api/site/status    is the sub-site's server side switched on?
//   POST /api/auth/login     { username, password } → session cookie, and the cookie that names the sub-site
//   POST /api/auth/logout
//   GET  /api/auth/me        the signed-in user (401 when nobody is signed in)
//   GET  /api/auth/session   the signed-in user or null; what the page asks when it opens
//   POST /api/auth/password  { current, next }
//   GET  /api/auth/sites     the sub-sites and their employees, for supervisors and administrators; where the
//                            platform makes sub-sites, also the state of each
//   GET  /api/auth/users     every account, for supervisors and administrators
//   POST /api/auth/users     { username, name, role: 'supervisor', password? } → a new supervisor's account;
//                            with role 'agent', where the platform makes sub-sites, a new employee's
//   POST /api/auth/users/reset | disable | enable   { username }: a new temporary password; the account off, on
//   POST /api/auth/users/remove   { username }: the account deleted for good — an employee's together with the
//                            sub-site when it is the last account of it, where the platform makes sub-sites
//   GET  /api/data           the sub-site's data document; ?fields=a,b gives only these top-level fields
//   PUT  /api/data           { baseVersion, set, remove }
//   DELETE /api/data         { baseVersion, field }: takes a field out for good, with every trace of it
// The employee the sub-site belongs to reads and writes its data; supervisors and administrators read it, and
// each of their reads leaves a log line that says who read which sub-site and which fields.
// Supervisors and administrators manage the accounts: never their own, and an administrator's only as an
// administrator. Each of these actions leaves a log line with who did it and to which account.
// Where the platform makes its sub-sites itself (workspaces: the first server's client of site-provisioner.cjs),
// an employee's account is made together with a sub-site that bears the employee's sign-in name; the sub-site
// stops when the account is switched off and is started before the account is switched on again.
// A log line carries the action, the user name and the outcome; never a password, a token or data.
//
// Several sub-sites can share one address. Each runs this server with its own WA_SCRM_SITE_ID on the same data
// folder — there is one set of accounts — and a gateway in front of them passes the requests for a sub-site's
// data (/api/data) and WhatsApp link (/api/wa/*) to the sub-site that the cookie scrm_site names; everything
// else can be answered by any of them. That cookie only says where a request goes: it grants nothing, every
// sub-site checks the session and the account's sub-site itself.
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { openAuth, validPassword, userAllowedSites, userCanAccessSite } = require('./site-auth.cjs');
const { openData } = require('./site-data.cjs');
const { openMaterials, MAX_FILE_BYTES: MAX_MATERIAL_BYTES, MAX_THUMB_BYTES: MAX_MATERIAL_THUMB_BYTES } = require('./materials-store.cjs');
const { openScripts } = require('./scripts-store.cjs');
const openStoreHooks = require('./store-hooks.cjs');
const { RESERVED } = require('./site-provisioner.cjs');
const { lcTaskStartMs, lcTaskIsOverdue, lcTaskIsToday, lcLocalDateStr, lcAwaitingTaskSuppressed } = require('./task-dates.cjs');
const { checkOpenwaUpstream, readManifest: readOpenwaManifest } = require('./check-openwa-upstream.cjs');
const aiRelay = require('./ai-relay.cjs');
const { syncSiteCustomers, loadCrmGradeOverlay, applyCrmGradeOverlay } = require('./crm-hub-sync-bridge.cjs');
const { normalizePhone, loadExcludedPhoneSet, isExcludedPhone } = require('./crm-hub-shared.cjs');
const { createSsoOidc } = require('./sso-oidc.cjs');
const openwaProxy = require('./openwa-proxy.cjs');
const openwaSlots = require('./openwa-slots.cjs');
const crmEmail = require('./crm-email.cjs');
const piiGuard = require('./pii-guard.cjs');

function computeSafeInitials(name) {
  const s = String(name || '').trim();
  if (!s) return 'WA';
  const cleaned = s.replace(/^\+/, '').replace(/[^\p{L}\p{N}\s]/gu, ' ').trim();
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return s.slice(0, 2).toUpperCase();
}

function hasMaskedText(val) {
  return typeof val === 'string' && val.includes('[已脱敏');
}

function createWaRawLookup(dir, siteId) {
  let waDb = null;
  let waTried = false;
  let crmDb = null;
  let crmTried = false;
  const chatCache = new Map();
  const msgCache = new Map();

  function getWaDb() {
    if (waTried) return waDb;
    waTried = true;
    if (!dir || !siteId) return null;
    const waFile = path.join(dir, `wa-${siteId}.db`);
    if (!fs.existsSync(waFile)) return null;
    try {
      waDb = new DatabaseSync(waFile, { readOnly: true });
      waDb.exec('PRAGMA busy_timeout = 3000');
    } catch {
      try { waDb?.close(); } catch {}
      waDb = null;
    }
    return waDb;
  }

  function getCrmDb() {
    if (crmTried) return crmDb;
    crmTried = true;
    if (!dir) return null;
    const crmFile = path.join(dir, 'crm.db');
    if (!fs.existsSync(crmFile)) return null;
    try {
      crmDb = new DatabaseSync(crmFile, { readOnly: true });
      crmDb.exec('PRAGMA busy_timeout = 3000');
    } catch {
      try { crmDb?.close(); } catch {}
      crmDb = null;
    }
    return crmDb;
  }

  function getChatMeta(rawChatId) {
    const chatId = String(rawChatId || '').trim();
    if (!chatId || piiGuard.isChatToken(chatId)) return null;
    if (chatCache.has(chatId)) return chatCache.get(chatId);
    const meta = { phone: '', name: '', latestBody: '' };
    const wdb = getWaDb();
    if (wdb) {
      try {
        const sc = wdb.prepare(
          "SELECT body FROM event WHERE name = 'sync.chat' AND json_extract(body, '$.chatId') = ? ORDER BY seq DESC LIMIT 1"
        ).get(chatId);
        if (sc?.body) {
          const d = JSON.parse(sc.body);
          const pd = piiGuard.extractDigits(d.phone);
          if (pd.length >= 7) meta.phone = `+${pd}`;
          const nm = String(d.name || '').trim();
          if (nm && !piiGuard.isMaskedPlaceholder(nm)) meta.name = nm;
        }
      } catch {}
      try {
        const rows = wdb.prepare(
          "SELECT name, body FROM event WHERE name IN ('message.received', 'message.sent', 'sync.message') AND (json_extract(body, '$.chatId') = ? OR json_extract(body, '$.from') = ?) ORDER BY seq DESC LIMIT 10"
        ).all(chatId, chatId);
        for (const r of rows) {
          let d;
          try { d = JSON.parse(r.body); } catch { continue; }
          if (!meta.latestBody && typeof d.body === 'string' && d.body.trim()) {
            meta.latestBody = d.body.trim();
          }
          if (!d.fromMe) {
            if (!meta.phone) {
              const pd = piiGuard.extractDigits(d.senderPhone);
              if (pd.length >= 7) meta.phone = `+${pd}`;
            }
            if (!meta.name) {
              const nm = String(d.contact?.name || d.contact?.pushName || d.notifyName || '').trim();
              if (nm && !piiGuard.isMaskedPlaceholder(nm)) meta.name = nm;
            }
          }
          if (meta.phone && meta.name && meta.latestBody) break;
        }
      } catch {}
    }
    if (!meta.phone) {
      const m = /^([0-9]{7,16})@(?:c\.us|s\.whatsapp\.net)$/i.exec(chatId);
      if (m) meta.phone = `+${m[1]}`;
    }
    if ((!meta.phone || !meta.name) && chatId.endsWith('@lid')) {
      const cdb = getCrmDb();
      if (cdb) {
        try {
          const row = cdb.prepare(
            `SELECT c.primary_phone, c.name
             FROM crm_customer_identities i
             JOIN crm_customers c ON c.id = i.customer_id
             WHERE i.kind = 'wa_lid' AND i.normalized_value = ?
             LIMIT 1`
          ).get(chatId);
          if (row) {
            if (!meta.phone && row.primary_phone && !piiGuard.isMaskedPlaceholder(row.primary_phone)) {
              const pd = piiGuard.extractDigits(row.primary_phone);
              if (pd.length >= 7) meta.phone = `+${pd}`;
            }
            if (!meta.name && row.name && !piiGuard.isMaskedPlaceholder(row.name)) {
              meta.name = String(row.name).trim();
            }
          }
        } catch {}
      }
    }
    const result = (meta.phone || meta.name || meta.latestBody) ? meta : null;
    chatCache.set(chatId, result);
    return result;
  }

  function getMessageMeta(rawMsgId) {
    const msgId = String(rawMsgId || '').trim();
    if (!msgId || msgId.includes('wac_')) return null;
    if (msgCache.has(msgId)) return msgCache.get(msgId);
    const meta = { text: '', quotedBody: '', senderPhone: '', senderName: '' };
    const wdb = getWaDb();
    if (wdb) {
      try {
        const rows = wdb.prepare(
          "SELECT name, body FROM event WHERE COALESCE(json_extract(body, '$.messageId'), json_extract(body, '$.id')) = ? AND name IN ('message.edited', 'message.received', 'message.sent', 'sync.message') ORDER BY seq DESC LIMIT 6"
        ).all(msgId);
        for (const r of rows) {
          let d;
          try { d = JSON.parse(r.body); } catch { continue; }
          if (!meta.text && typeof d.body === 'string' && d.body) {
            meta.text = d.body;
          }
          if (!meta.quotedBody && d.quotedMessage && typeof d.quotedMessage.body === 'string' && d.quotedMessage.body) {
            meta.quotedBody = d.quotedMessage.body.slice(0, 500);
          }
          if (!meta.senderPhone) {
            const authorNum = typeof d.author === 'string' ? (/^([0-9]{5,20})@c\.us$/.exec(d.author)?.[1] || '') : '';
            const pd = piiGuard.extractDigits(d.senderPhone) || authorNum;
            if (pd.length >= 7) meta.senderPhone = pd;
          }
          if (!meta.senderName) {
            const sn = String(d.contact?.name || d.contact?.pushName || d.notifyName || '').trim();
            if (sn && !piiGuard.isMaskedPlaceholder(sn)) meta.senderName = sn;
          }
        }
      } catch {}
    }
    const result = (meta.text || meta.quotedBody || meta.senderPhone || meta.senderName) ? meta : null;
    msgCache.set(msgId, result);
    return result;
  }

  function close() {
    try { waDb?.close(); } catch {}
    try { crmDb?.close(); } catch {}
    waDb = null;
    crmDb = null;
  }

  return { getChatMeta, getMessageMeta, close };
}

function sanitizeSiteCustomerForAgent(raw, dir, vm) {
  if (!raw || typeof raw !== 'object' || !vm?.isMasked) return raw;
  const c = { ...raw };
  const isGrp = Boolean(c.isGroup || c.chatType === 'group' || /@g\.us$/i.test(String(c.waChat || '')));
  const rawPhone = String(c.phone || '').trim();
  const rawEmail = String(c.email || '').trim();
  const rawChat = String(c.waChat || '').trim();
  if (!isGrp) {
    const d = piiGuard.extractDigits(rawPhone);
    const chatDigits = rawChat && !rawChat.endsWith('@lid') ? piiGuard.extractDigits(rawChat.split('@')[0]) : '';
    const locText = [c.country, c.city, c.demand].filter(Boolean).join(' ');
    if (
      /^1(?:787|939)\d{7}$/.test(d) || /^(?:787|939)\d{7}$/.test(d)
      || /^1(?:787|939)\d{7}$/.test(chatDigits) || /^(?:787|939)\d{7}$/.test(chatDigits)
      || /(?:^|[\s,·(])PR(?:$|[\s,·)])|puerto\s*rico|波多黎各|\b00[6-9]\d{2}\b/i.test(locText)
    ) {
      c._regionHint = 'PR';
    }
    const effectiveChat = rawChat || (d.length >= 7 ? `${d}@c.us` : '');
    if (effectiveChat) c.waChat = piiGuard.tokenizeChatId(dir, effectiveChat);
    if (rawPhone) c.phone = piiGuard.maskPhone(rawPhone);
    if (rawEmail) c.email = piiGuard.maskEmail(rawEmail);
    if (c.name !== undefined) {
      c.name = piiGuard.maskDisplayName(c.name, { fallbackPhone: rawPhone, fallbackEmail: rawEmail });
    }
    if (c.waName !== undefined && c.waName) {
      c.waName = piiGuard.maskDisplayName(c.waName, { fallbackPhone: rawPhone, fallbackEmail: rawEmail });
    }
  } else {
    if (c.name && vm.bodyMasking) c.name = piiGuard.maskBodyText(c.name);
    if (c.waName && vm.bodyMasking) c.waName = piiGuard.maskBodyText(c.waName);
  }
  if (c.lastPreview && vm.bodyMasking) c.lastPreview = piiGuard.maskBodyText(c.lastPreview);
  if (c.preview && vm.bodyMasking) c.preview = piiGuard.maskBodyText(c.preview);
  if (c.lastReaction && typeof c.lastReaction === 'object') {
    c.lastReaction = {
      ...c.lastReaction,
      ...(c.lastReaction.waId ? { waId: piiGuard.tokenizeMessageId(dir, c.lastReaction.waId) } : {}),
      ...(c.lastReaction.actor ? { actor: piiGuard.maskDisplayName(c.lastReaction.actor) } : {}),
      ...(c.lastReaction.senderName ? { senderName: piiGuard.maskDisplayName(c.lastReaction.senderName) } : {}),
      ...(vm.bodyMasking && typeof c.lastReaction.text === 'string' ? { text: piiGuard.maskBodyText(c.lastReaction.text) } : {}),
    };
  }
  if (vm.isCrossIsolated) c._crmCoAgents = [];
  return c;
}

function sanitizeSiteMessageForAgent(raw, dir, vm) {
  if (!raw || typeof raw !== 'object' || !vm?.isMasked) return raw;
  const m = { ...raw };
  if (m.wa) m.wa = piiGuard.tokenizeMessageId(dir, m.wa);
  if (m.mediaChat) m.mediaChat = piiGuard.tokenizeChatId(dir, m.mediaChat);
  if (m.chat) m.chat = piiGuard.tokenizeChatId(dir, m.chat);
  if (m.chatId) m.chatId = piiGuard.tokenizeChatId(dir, m.chatId);
  if (m.author) m.author = piiGuard.tokenizeChatId(dir, m.author);
  if (Array.isArray(m.mentionedIds) && m.mentionedIds.length) {
    m.mentionedIds = m.mentionedIds.map(id => (piiGuard.shouldTokenizeChatId(id) ? piiGuard.tokenizeChatId(dir, id) : id));
  }
  if (m.senderPhone) m.senderPhone = piiGuard.maskPhone(m.senderPhone);
  if (m.senderName) m.senderName = piiGuard.maskDisplayName(m.senderName, { fallbackPhone: raw.senderPhone });
  if (m.reactions && typeof m.reactions === 'object' && !Array.isArray(m.reactions)) {
    const maskedReacts = {};
    for (const [rk, rv] of Object.entries(m.reactions)) {
      const nextKey = piiGuard.shouldTokenizeChatId(rk)
        ? piiGuard.tokenizeChatId(dir, rk)
        : piiGuard.tokenizeMessageId(dir, rk);
      maskedReacts[nextKey] = rv;
    }
    m.reactions = maskedReacts;
  }
  if (m.quoted && typeof m.quoted === 'object') {
    m.quoted = {
      ...m.quoted,
      ...(m.quoted.id ? { id: piiGuard.tokenizeMessageId(dir, m.quoted.id) } : {}),
      ...(m.quoted.wa ? { wa: piiGuard.tokenizeMessageId(dir, m.quoted.wa) } : {}),
      ...(vm.bodyMasking && typeof m.quoted.body === 'string' ? { body: piiGuard.maskBodyText(m.quoted.body) } : {}),
    };
  }
  if (vm.bodyMasking) {
    if (typeof m.text === 'string' && m.text) m.text = piiGuard.maskBodyText(m.text);
    if (typeof m.body === 'string' && m.body) m.body = piiGuard.maskBodyText(m.body);
    if (typeof m.caption === 'string' && m.caption) m.caption = piiGuard.maskBodyText(m.caption);
    if (typeof m.translated === 'string' && m.translated) m.translated = piiGuard.maskBodyText(m.translated);
    if (typeof m.translation === 'string' && m.translation) m.translation = piiGuard.maskBodyText(m.translation);
    if (typeof m.translatedText === 'string' && m.translatedText) m.translatedText = piiGuard.maskBodyText(m.translatedText);
    if (typeof m.quotedText === 'string' && m.quotedText) m.quotedText = piiGuard.maskBodyText(m.quotedText);
  }
  return m;
}

function sanitizeSiteMessagesContainer(val, dir, vm) {
  if (!val || !vm?.isMasked) return val;
  if (Array.isArray(val)) return val.map(m => sanitizeSiteMessageForAgent(m, dir, vm));
  if (typeof val === 'object') {
    const out = {};
    for (const [k, list] of Object.entries(val)) {
      out[k] = Array.isArray(list) ? list.map(m => sanitizeSiteMessageForAgent(m, dir, vm)) : list;
    }
    return out;
  }
  return val;
}

function sanitizeSiteFollowupForAgent(raw, vm) {
  if (!raw || typeof raw !== 'object' || !vm?.isMasked) return raw;
  const f = { ...raw };
  if (f.phone) f.phone = piiGuard.maskPhone(f.phone);
  if (f.email) f.email = piiGuard.maskEmail(f.email);
  if (f.customerName) f.customerName = piiGuard.maskDisplayName(f.customerName, { fallbackPhone: raw.phone, fallbackEmail: raw.email });
  if (f.note && vm.bodyMasking) f.note = piiGuard.maskBodyText(f.note);
  return f;
}

function restoreCustomerFromExisting(incoming, existing, dir, waLookup = null) {
  if (!incoming || typeof incoming !== 'object') return incoming;
  const out = { ...incoming };
  delete out._regionHint;
  if (typeof out.waChat === 'string' && piiGuard.isChatToken(out.waChat)) {
    const real = piiGuard.resolveChatToken(dir, out.waChat);
    out.waChat = real && !piiGuard.isChatToken(real) ? real : (existing?.waChat || out.waChat);
  } else if (!out.waChat && existing?.waChat) {
    out.waChat = existing.waChat;
  }

  const isGrp = Boolean(out.isGroup || out.chatType === 'group' || /@g\.us$/i.test(String(out.waChat || '')));
  const hadMaskedName = piiGuard.isMaskedPlaceholder(out.name);

  if (existing) {
    if (existing.phone && !piiGuard.isMaskedPlaceholder(existing.phone) &&
        (piiGuard.isMaskedPlaceholder(out.phone) || out.phone === piiGuard.maskPhone(existing.phone))) {
      out.phone = existing.phone;
    }
    if (existing.email && !piiGuard.isMaskedPlaceholder(existing.email) &&
        (piiGuard.isMaskedPlaceholder(out.email) || out.email === piiGuard.maskEmail(existing.email))) {
      out.email = existing.email;
    }
    const existingMaskedName = piiGuard.maskDisplayName(existing.name, { fallbackPhone: existing.phone, fallbackEmail: existing.email });
    if (existing.name && !piiGuard.isMaskedPlaceholder(existing.name) &&
        (piiGuard.isMaskedPlaceholder(out.name) || out.name === existingMaskedName)) {
      out.name = existing.name;
    }
    if (out.waName !== undefined) {
      const existingMaskedWaName = existing.waName
        ? piiGuard.maskDisplayName(existing.waName, { fallbackPhone: existing.phone, fallbackEmail: existing.email })
        : '';
      if (piiGuard.isMaskedPlaceholder(out.waName) || (existingMaskedWaName && out.waName === existingMaskedWaName)) {
        if (existing.waName && !piiGuard.isMaskedPlaceholder(existing.waName)) out.waName = existing.waName;
        else delete out.waName;
      }
    }
    if (hasMaskedText(out.lastPreview) && existing.lastPreview && !hasMaskedText(existing.lastPreview)) {
      out.lastPreview = existing.lastPreview;
    }
    if (hasMaskedText(out.preview) && existing.preview && !hasMaskedText(existing.preview)) {
      out.preview = existing.preview;
    }
  }

  // Fallback recovery from raw OpenWA event store / CRM for brand-new (or previously polluted) customers synced while masked.
  const needsPhoneRecovery = !isGrp && (!out.phone || piiGuard.isMaskedPlaceholder(out.phone));
  const needsNameRecovery = !isGrp && piiGuard.isMaskedPlaceholder(out.name);
  const needsWaNameRecovery = !isGrp && piiGuard.isMaskedPlaceholder(out.waName);
  const needsPreviewRecovery = hasMaskedText(out.preview) || hasMaskedText(out.lastPreview);
  if ((needsPhoneRecovery || needsNameRecovery || needsWaNameRecovery || needsPreviewRecovery) && typeof out.waChat === 'string' && out.waChat) {
    const meta = waLookup?.getChatMeta?.(out.waChat) || null;
    if (needsPhoneRecovery) {
      if (meta?.phone) {
        out.phone = meta.phone;
      } else {
        const m = /^([0-9]{7,16})@(?:c\.us|s\.whatsapp\.net)$/i.exec(out.waChat);
        if (m) out.phone = `+${m[1]}`;
      }
    }
    if (needsNameRecovery) {
      const candidate = (meta?.name && !piiGuard.isMaskedPlaceholder(meta.name))
        ? meta.name
        : (out.phone && !piiGuard.isMaskedPlaceholder(out.phone) ? out.phone : '');
      if (candidate) out.name = candidate;
    }
    if (needsWaNameRecovery) {
      if (meta?.name && !piiGuard.isMaskedPlaceholder(meta.name)) out.waName = meta.name;
      else delete out.waName;
    }
    if (meta?.latestBody && !hasMaskedText(meta.latestBody)) {
      if (hasMaskedText(out.preview)) out.preview = meta.latestBody;
      if (hasMaskedText(out.lastPreview)) out.lastPreview = meta.latestBody;
    }
  }

  if (hadMaskedName && out.name && !piiGuard.isMaskedPlaceholder(out.name)) {
    if (!out.initials || out.initials === '客·' || out.initials === '客') {
      out.initials = existing?.initials && existing.initials !== '客·' ? existing.initials : computeSafeInitials(out.name);
    }
  }

  if (out.lastReaction && typeof out.lastReaction === 'object') {
    const lr = { ...out.lastReaction };
    if (typeof lr.waId === 'string' && lr.waId.includes('wac_')) {
      lr.waId = piiGuard.resolveMessageId(dir, lr.waId);
    }
    if (piiGuard.isMaskedPlaceholder(lr.actor)) {
      if (existing?.lastReaction?.actor && !piiGuard.isMaskedPlaceholder(existing.lastReaction.actor)) lr.actor = existing.lastReaction.actor;
      else lr.actor = '';
    }
    if (piiGuard.isMaskedPlaceholder(lr.senderName)) {
      if (existing?.lastReaction?.senderName && !piiGuard.isMaskedPlaceholder(existing.lastReaction.senderName)) lr.senderName = existing.lastReaction.senderName;
      else delete lr.senderName;
    }
    if (hasMaskedText(lr.text)) {
      if (existing?.lastReaction?.text && !hasMaskedText(existing.lastReaction.text)) {
        lr.text = existing.lastReaction.text;
      } else if (lr.waId) {
        const mm = waLookup?.getMessageMeta?.(lr.waId);
        if (mm?.text) lr.text = mm.text.slice(0, 80);
      }
    }
    out.lastReaction = lr;
  }

  return out;
}

function restoreMessageFromExisting(incoming, existing, dir, waLookup = null) {
  if (!incoming || typeof incoming !== 'object') return incoming;
  const out = { ...incoming };
  if (typeof out.wa === 'string' && out.wa.includes('wac_')) out.wa = piiGuard.resolveMessageId(dir, out.wa);
  if (out.quoted && typeof out.quoted === 'object') {
    const q = { ...out.quoted };
    if (typeof q.id === 'string' && q.id.includes('wac_')) q.id = piiGuard.resolveMessageId(dir, q.id);
    if (typeof q.wa === 'string' && q.wa.includes('wac_')) q.wa = piiGuard.resolveMessageId(dir, q.wa);
    out.quoted = q;
  }
  for (const field of ['mediaChat', 'chat', 'chatId', 'author']) {
    if (typeof out[field] === 'string' && piiGuard.isChatToken(out[field])) {
      const real = piiGuard.resolveChatToken(dir, out[field]);
      if (real && !piiGuard.isChatToken(real)) out[field] = real;
      else if (existing?.[field]) out[field] = existing[field];
    }
  }
  if (Array.isArray(out.mentionedIds) && out.mentionedIds.length) {
    out.mentionedIds = out.mentionedIds.map((id, idx) => {
      if (typeof id === 'string' && piiGuard.isChatToken(id)) {
        const real = piiGuard.resolveChatToken(dir, id);
        if (real && !piiGuard.isChatToken(real)) return real;
        if (Array.isArray(existing?.mentionedIds) && existing.mentionedIds[idx]) return existing.mentionedIds[idx];
      }
      return id;
    });
  }
  if (out.reactions && typeof out.reactions === 'object' && !Array.isArray(out.reactions)) {
    let changed = false;
    const nextReacts = {};
    for (const [rk, rv] of Object.entries(out.reactions)) {
      const resolvedKey = rk.includes('wac_') ? piiGuard.resolveMessageId(dir, rk) : rk;
      if (resolvedKey !== rk) changed = true;
      nextReacts[resolvedKey] = rv;
    }
    if (changed) out.reactions = nextReacts;
  }
  if (existing) {
    if (piiGuard.isMaskedPlaceholder(out.senderPhone) && existing.senderPhone && !piiGuard.isMaskedPlaceholder(existing.senderPhone)) {
      out.senderPhone = existing.senderPhone;
    }
    if (piiGuard.isMaskedPlaceholder(out.senderName) && existing.senderName && !piiGuard.isMaskedPlaceholder(existing.senderName)) {
      out.senderName = existing.senderName;
    }
    for (const tf of ['text', 'body', 'caption', 'translated', 'translation', 'translatedText', 'quotedText']) {
      if (hasMaskedText(out[tf]) && typeof existing[tf] === 'string' && !hasMaskedText(existing[tf])) {
        out[tf] = existing[tf];
      }
    }
    if (out.quoted && typeof out.quoted === 'object' && hasMaskedText(out.quoted.body) && existing.quoted?.body && !hasMaskedText(existing.quoted.body)) {
      out.quoted = { ...out.quoted, body: existing.quoted.body };
    }
  }

  // Fallback recovery from raw OpenWA event store for brand-new messages synced while masked.
  const needsWaMsg = Boolean(
    out.wa && (
      piiGuard.isMaskedPlaceholder(out.senderPhone) ||
      piiGuard.isMaskedPlaceholder(out.senderName) ||
      hasMaskedText(out.text) ||
      hasMaskedText(out.body) ||
      hasMaskedText(out.caption) ||
      (out.quoted && typeof out.quoted === 'object' && hasMaskedText(out.quoted.body))
    )
  );
  if (needsWaMsg && waLookup) {
    const mm = waLookup.getMessageMeta(out.wa);
    if (mm) {
      if (piiGuard.isMaskedPlaceholder(out.senderPhone) && mm.senderPhone) out.senderPhone = mm.senderPhone;
      if (piiGuard.isMaskedPlaceholder(out.senderName) && mm.senderName) out.senderName = mm.senderName;
      if (hasMaskedText(out.text) && mm.text) out.text = mm.text;
      if (hasMaskedText(out.body) && mm.text) out.body = mm.text;
      if (hasMaskedText(out.caption) && mm.text) out.caption = mm.text;
      if (out.quoted && typeof out.quoted === 'object' && hasMaskedText(out.quoted.body) && mm.quotedBody) {
        out.quoted = { ...out.quoted, body: mm.quotedBody };
      }
    }
  }
  // Never freeze a masked machine-translation string into SQLite when the underlying text was restored.
  for (const tf of ['translated', 'translation', 'translatedText']) {
    if (hasMaskedText(out[tf])) out[tf] = '';
  }

  return out;
}

function restoreMaskedWriteSet(rawSet, currentDoc, dir, siteId = '') {
  if (!rawSet || typeof rawSet !== 'object' || Array.isArray(rawSet)) return rawSet;
  const out = { ...rawSet };
  const curCusts = Array.isArray(currentDoc?.customers) ? currentDoc.customers : [];
  const curCustById = new Map(curCusts.filter(c => c && c.id).map(c => [String(c.id), c]));
  const curMsgs = currentDoc?.messages && typeof currentDoc.messages === 'object' ? currentDoc.messages : {};
  const msgMapOf = (cid) => {
    const arr = Array.isArray(curMsgs[cid]) ? curMsgs[cid] : [];
    return new Map(arr.filter(m => m && (m.id || m.wa)).map(m => [String(m.id || m.wa), m]));
  };
  const waLookup = createWaRawLookup(dir, siteId);
  try {
    if (Array.isArray(out.customers)) {
      out.customers = out.customers.map(c => restoreCustomerFromExisting(c, c?.id ? curCustById.get(String(c.id)) : null, dir, waLookup));
    }
    if (out.messages && typeof out.messages === 'object' && !Array.isArray(out.messages)) {
      const nextMsgs = {};
      for (const [cid, list] of Object.entries(out.messages)) {
        if (Array.isArray(list)) {
          const emap = msgMapOf(cid);
          nextMsgs[cid] = list.map(m => restoreMessageFromExisting(m, emap.get(String(m?.id || m?.wa || '')), dir, waLookup));
        } else {
          nextMsgs[cid] = list;
        }
      }
      out.messages = nextMsgs;
    }
    for (const [k, v] of Object.entries(out)) {
      if (k.startsWith('customers/') && v && typeof v === 'object') {
        const cid = k.slice('customers/'.length);
        out[k] = restoreCustomerFromExisting(v, curCustById.get(cid) || curCustById.get(String(v.id || '')), dir, waLookup);
      } else if (k.startsWith('messages/') && Array.isArray(v)) {
        const cid = k.slice('messages/'.length);
        const emap = msgMapOf(cid);
        out[k] = v.map(m => restoreMessageFromExisting(m, emap.get(String(m?.id || m?.wa || '')), dir, waLookup));
      }
    }
  } finally {
    waLookup.close();
  }
  return out;
}

function repairSiteMaskedData({ dir, siteId, dryRun = false }) {
  if (!dir || !siteId) return { ok: false, error: 'missing-args' };
  const store = openData(path.join(dir, `site-${siteId}.db`));
  const waLookup = createWaRawLookup(dir, siteId);
  try {
    const snap = store.read(['customers', 'messages']);
    const curCustomers = Array.isArray(snap?.data?.customers) ? snap.data.customers : [];
    const curMessages = snap?.data?.messages && typeof snap.data.messages === 'object' ? snap.data.messages : {};
    const patch = {};
    const repairedCustomers = [];
    const repairedMessageThreads = [];
    const restoredCustObjects = [];

    for (const c of curCustomers) {
      if (!c || !c.id) continue;
      const before = JSON.stringify(c);
      const restored = restoreCustomerFromExisting(c, null, dir, waLookup);
      // Preserve non-masked agent fields from c while replacing masked fields from restored.
      const merged = { ...c };
      for (const field of ['waChat', 'phone', 'name', 'waName', 'initials', 'preview', 'lastPreview', 'lastReaction']) {
        if (restored[field] !== undefined) merged[field] = restored[field];
        else if (field === 'waName' && piiGuard.isMaskedPlaceholder(c.waName)) delete merged.waName;
      }
      const after = JSON.stringify(merged);
      if (after !== before) {
        patch[`customers/${c.id}`] = merged;
        restoredCustObjects.push(merged);
        repairedCustomers.push({
          id: c.id,
          before: { name: c.name, waName: c.waName, phone: c.phone, waChat: c.waChat },
          after: { name: merged.name, waName: merged.waName, phone: merged.phone, waChat: merged.waChat },
        });
      }
    }

    for (const [cid, list] of Object.entries(curMessages)) {
      if (!Array.isArray(list) || !list.length) continue;
      let changedCount = 0;
      const nextList = list.map((m) => {
        const before = JSON.stringify(m);
        const restored = restoreMessageFromExisting(m, null, dir, waLookup);
        if (JSON.stringify(restored) !== before) changedCount += 1;
        return restored;
      });
      if (changedCount > 0) {
        patch[`messages/${cid}`] = nextList;
        repairedMessageThreads.push({ customerId: cid, repairedMessages: changedCount });
      }
    }

    let newVersion = snap.version;
    if (!dryRun && Object.keys(patch).length > 0) {
      const saved = store.write({
        baseVersion: snap.version,
        set: patch,
        by: 'pii-repair',
      });
      newVersion = saved.version;
      if (restoredCustObjects.length > 0) {
        syncSiteCustomers({ dir, siteId, customers: restoredCustObjects, actorName: siteId });
      }
    }

    return {
      ok: true,
      siteId,
      dryRun,
      version: newVersion,
      repairedCustomerCount: repairedCustomers.length,
      repairedMessageThreadCount: repairedMessageThreads.length,
      repairedCustomers,
      repairedMessageThreads,
    };
  } finally {
    waLookup.close();
    store.close();
  }
}

const COOKIE = 'scrm_sid';
const TECH_COOKIE = 'scrm_tech_sid';
const SITE_COOKIE = 'scrm_site';
// Only these ops/auth routes are exposed on the isolated /tech/api/* endpoint (strictly zero business data routes).
const TECH_SCOPED_ROUTES = new Set([
  'GET /api/site/status',
  'POST /api/auth/login',
  'POST /api/auth/logout',
  'GET /api/auth/me',
  'GET /api/auth/session',
  'POST /api/auth/password',
  'GET /api/auth/openwa-monitor',
  'GET /api/auth/wa-slots',
  'POST /api/auth/wa-slots',
  'POST /api/auth/wa-slots/remove',
  'PUT /api/auth/wa-slots/quota',
  'GET /api/site/tech/overview',
  'PUT /api/site/tech/ai-config',
  'PUT /api/site/tech/provider',
  'POST /api/site/tech/provider/test',
  'GET /api/site/tech/store-jumps',
  'GET /api/site/tech/sso',
  'PUT /api/site/tech/sso',
  'POST /api/site/tech/sso/test',
  'GET /api/site/tech/proxies',
  'PUT /api/site/tech/proxies',
  'POST /api/site/tech/proxies/test',
  'POST /api/site/tech/proxies/apply',
  'GET /api/site/tech/email',
  'PUT /api/site/tech/email',
  'POST /api/site/tech/email/secret',
  'POST /api/site/tech/email/test',
]);
const MAX_BODY = 8 * 1024 * 1024;
// The fields that can be taken out for good, leaving no trace (see purge in site-data.cjs).
const PURGEABLE = ['priceList'];
const SHARED_KEYS = ['sharedPriceList', 'sharedQuickReplies', 'sharedTagGroups', 'sharedPersonas', 'sharedAiConfig'];
const SHARED_PURGEABLE = ['sharedPriceList'];
const SHARED_AI_CAPS = ['translate.inbound', 'translate.outbound', 'voice.transcribe', 'reply.rewrite'];
const SHARED_AI_LANGS = new Set(['中文', 'English', 'Español', 'Português', 'Français', 'Deutsch', 'Русский', 'العربية', '日本語', '한국어', 'Tiếng Việt', 'Bahasa Indonesia']);
const SHARED_AI_TONES = new Set(['casual', 'friendly']);
const SITE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const FIELD = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
const NAME_MAX = 60;
// How much of a deleted sub-site's data is looked at for the translations the relay keeps of it: the languages
// (the page offers 12), the longest text the relay translates (ai-relay.cjs MAX_TEXT), and fingerprints in all.
const TRANSLATION_LANGUAGES = 12;
const TRANSLATED_MAX = 4000;
const TRANSLATIONS_AT_MOST = 2000000;
// An employee's sign-in name where it is the name of a sub-site as well: what does as the name of a host.
const EMPLOYEE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
const STATUS = {
  'invalid-request': 400, 'invalid-password': 400, 'key-conflict': 400, 'not-signed-in': 401, 'invalid-credentials': 401,
  'password-change-required': 403, 'forbidden': 403, 'read-only': 403, 'version-conflict': 409, 'too-long': 413, 'too-many-attempts': 429,
  'invalid-username': 400, 'invalid-name': 400, 'invalid-role': 400, 'own-account': 400, 'unknown-user': 404, 'unknown-site': 404, 'username-taken': 409,
  'workspace-exists': 409, 'workspace-full': 409, 'workspace-low-memory': 409, 'workspace-busy': 409, 'workspace-unknown-site': 409, 'workspace-unknown-slot': 404, 'workspace-slot-limit': 409, 'workspace-unavailable': 503,
  'slot-quota-reached': 409, 'slot-occupied': 409,
  'not-found': 404, 'group-not-empty': 409, 'duplicate-name': 409, 'limit-reached': 409, 'invalid-file': 400, 'invalid-shortcut': 400,
  'sso-disabled': 403, 'sso-unavailable': 502, 'invalid-proxy': 400, 'invalid-email-config': 400,
};
const problem = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });
// What a page may report about its saving (plan 067), and the words of an error as the log keeps them: up to the
// first quotation mark (what follows often quotes data), letters and a few signs only — no digits — and short.
const REPORT_KINDS = ['timeout', 'unreachable', 'refused', 'error'];
const plainWords = text => String(text ?? '').split(/["'`]/)[0].replace(/[^A-Za-z .:>-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || '-';

const SHARED_ID = /^[A-Za-z0-9_-]{1,64}$/;
const PUB_ID = /^pub_[A-Za-z0-9_-]{1,48}$/;
const SHARED_COLORS = new Set(['blue', 'purple', 'jade', 'gold', 'peach', 'slate', 'rose', 'crimson', 'indigo', 'brown']);
const SHARED_CURRENCIES = new Set(['', 'USD', 'EUR', 'GBP', 'CNY', 'JPY', 'HKD', 'AUD', 'CAD', 'SGD', 'MXN', 'BRL', 'INR', 'AED', 'SAR', 'RUB', 'KRW', 'VND', 'THB']);
const MEDIA_FILE = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/aac': 'aac', 'audio/mp4': 'm4a', 'audio/wav': 'wav', 'audio/webm': 'webm', 'video/mp4': 'mp4', 'video/webm': 'webm' };
const SENT = Symbol('answered');
const SEC_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'same-origin' };

function sameOriginOk(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = String(req.headers.host || '').trim().toLowerCase();
  if (!host) return false;
  try {
    const u = new URL(origin);
    const hasPort = host.startsWith('[') ? host.includes(']:') : host.includes(':');
    return hasPort ? u.host.toLowerCase() === host : u.hostname.toLowerCase() === host;
  } catch { return false; }
}

function validateSharedSet(set) {
  const clean = {};
  if (Object.hasOwn(set, 'sharedPriceList')) {
    const pl = set.sharedPriceList;
    if (pl === null) clean.sharedPriceList = null;
    else {
      if (!pl || typeof pl !== 'object' || Array.isArray(pl)) throw problem('invalid-request');
      if (!pl.columns || typeof pl.columns !== 'object' || Array.isArray(pl.columns) || !Array.isArray(pl.columns.prices) || !pl.columns.prices.length || pl.columns.prices.length > 12) throw problem('invalid-request');
      if (!Array.isArray(pl.rows) || pl.rows.length > 5000) throw problem('invalid-request');
      const currency = typeof pl.currency === 'string' ? pl.currency : '';
      if (!SHARED_CURRENCIES.has(currency)) throw problem('invalid-request');
      const cols = {
        code: String(pl.columns.code || '').slice(0, 80),
        name: String(pl.columns.name || '').slice(0, 80),
        spec: String(pl.columns.spec || '').slice(0, 80),
        prices: pl.columns.prices.map(p => String(p ?? '').slice(0, 80)),
      };
      const rows = pl.rows.map(r => {
        if (!r || typeof r !== 'object' || Array.isArray(r) || !Array.isArray(r.prices)) throw problem('invalid-request');
        return {
          code: String(r.code ?? '').slice(0, 120),
          name: String(r.name ?? '').slice(0, 200),
          spec: String(r.spec ?? '').slice(0, 200),
          prices: r.prices.slice(0, cols.prices.length).map(v => String(v ?? '').slice(0, 40)),
        };
      });
      clean.sharedPriceList = {
        file: String(pl.file || '').slice(0, 120),
        at: typeof pl.at === 'string' ? pl.at.slice(0, 40) : new Date().toISOString(),
        by: String(pl.by || '').slice(0, 60),
        currency,
        columns: cols,
        rows,
      };
    }
  }
  if (Object.hasOwn(set, 'sharedQuickReplies')) {
    const qrs = set.sharedQuickReplies;
    if (!Array.isArray(qrs) || qrs.length > 500) throw problem('invalid-request');
    clean.sharedQuickReplies = qrs.map(q => {
      if (!q || typeof q !== 'object' || Array.isArray(q) || typeof q.id !== 'string' || !SHARED_ID.test(q.id)) throw problem('invalid-request');
      const title = String(q.title || '').trim().slice(0, 60), zh = String(q.zh || '').trim().slice(0, 800);
      if (!title || !zh) throw problem('invalid-request');
      return { id: q.id, title, scope: String(q.scope || '常用').trim().slice(0, 30) || '常用', zh };
    });
  }
  if (Object.hasOwn(set, 'sharedTagGroups')) {
    const groups = set.sharedTagGroups;
    if (!Array.isArray(groups) || groups.length > 100) throw problem('invalid-request');
    clean.sharedTagGroups = groups.map(g => {
      if (!g || typeof g !== 'object' || Array.isArray(g) || typeof g.id !== 'string' || !PUB_ID.test(g.id)) throw problem('invalid-request');
      const name = String(g.name || '').trim().slice(0, 40);
      if (!name || !Array.isArray(g.tags) || g.tags.length > 200) throw problem('invalid-request');
      const tags = g.tags.map(t => {
        if (!t || typeof t !== 'object' || Array.isArray(t) || typeof t.id !== 'string' || !PUB_ID.test(t.id)) throw problem('invalid-request');
        const tname = String(t.name || '').trim().slice(0, 32);
        const color = SHARED_COLORS.has(t.color) ? t.color : 'blue';
        if (!tname) throw problem('invalid-request');
        return { id: t.id, name: tname, color };
      });
      return { id: g.id, name, tags };
    });
  }
  if (Object.hasOwn(set, 'sharedPersonas')) {
    const sp = set.sharedPersonas;
    if (!sp || typeof sp !== 'object' || Array.isArray(sp) || !Array.isArray(sp.list) || sp.list.length > 20) throw problem('invalid-request');
    const seen = new Set();
    const list = sp.list.map(p => {
      if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.id !== 'string' || !SHARED_ID.test(p.id) || seen.has(p.id)) throw problem('invalid-request');
      seen.add(p.id);
      const name = String(p.name || '').trim().slice(0, 30);
      const text = String(p.text || '').trim().slice(0, 4000);
      if (!name || !text) throw problem('invalid-request');
      return { id: p.id, name, text };
    });
    const def = typeof sp.defaultId === 'string' && list.some(p => p.id === sp.defaultId) ? sp.defaultId : (list[0]?.id || '');
    clean.sharedPersonas = { list, defaultId: def };
  }
  if (Object.hasOwn(set, 'sharedAiConfig')) {
    const cfg = set.sharedAiConfig;
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw problem('invalid-request');
    const rawEnabled = cfg.enabled && typeof cfg.enabled === 'object' && !Array.isArray(cfg.enabled) ? cfg.enabled : {};
    const enabled = {};
    for (const cap of SHARED_AI_CAPS) {
      if (rawEnabled[cap] !== undefined && typeof rawEnabled[cap] !== 'boolean') throw problem('invalid-request');
      enabled[cap] = rawEnabled[cap] !== false;
    }
    const rawLang = typeof cfg.readLanguage === 'string' ? cfg.readLanguage.trim() : '';
    const readLanguage = rawLang && /^[\p{L}\p{M} ()·-]{1,40}$/u.test(rawLang) ? rawLang : '中文';
    const tone = typeof cfg.tone === 'string' && SHARED_AI_TONES.has(cfg.tone.trim()) ? cfg.tone.trim() : 'casual';
    if (cfg.business !== undefined && typeof cfg.business !== 'string') throw problem('invalid-request');
    const business = String(cfg.business || '').trim().slice(0, 600);
    if (cfg.sendGuard !== undefined && typeof cfg.sendGuard !== 'boolean') throw problem('invalid-request');
    const sendGuard = cfg.sendGuard !== false;
    clean.sharedAiConfig = {
      enabled,
      readLanguage,
      tone,
      business,
      sendGuard,
      updatedAt: typeof cfg.updatedAt === 'string' ? cfg.updatedAt.slice(0, 40) : new Date().toISOString(),
      updatedBy: String(cfg.updatedBy || '').slice(0, 60),
    };
  }
  return clean;
}

function normalizeSharedAiConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const enabled = {};
  for (const cap of SHARED_AI_CAPS) enabled[cap] = src.enabled?.[cap] !== false;
  return {
    enabled,
    readLanguage: typeof src.readLanguage === 'string' && /^[\p{L}\p{M} ()·-]{1,40}$/u.test(src.readLanguage.trim()) ? src.readLanguage.trim() : '中文',
    tone: typeof src.tone === 'string' && SHARED_AI_TONES.has(src.tone) ? src.tone : 'casual',
    business: typeof src.business === 'string' ? src.business.slice(0, 600) : '',
    sendGuard: src.sendGuard !== false,
    updatedAt: typeof src.updatedAt === 'string' ? src.updatedAt : '',
    updatedBy: typeof src.updatedBy === 'string' ? src.updatedBy : '',
  };
}

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS, ...headers });
  res.end(JSON.stringify(body));
}

async function readJson(req, maxBytes = MAX_BODY) {
  if ((req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') throw problem('invalid-request');
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) {
      req.resume();
      throw problem('too-long');
    }
    chunks.push(chunk);
  }
  let body = null;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {}
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw problem('invalid-request');
  return body;
}

async function readMaterialUpload(req) {
  const ctype = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (ctype === 'application/json') return { meta: await readJson(req), fileBytes: null, thumbBytes: null };
  if (ctype !== 'application/octet-stream') throw problem('invalid-request');
  const maxTotal = MAX_MATERIAL_BYTES + MAX_MATERIAL_THUMB_BYTES + 16 * 1024;
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxTotal) {
      req.resume();
      throw problem('too-long');
    }
    chunks.push(chunk);
  }
  const all = Buffer.concat(chunks);
  const nl = all.indexOf(0x0a);
  if (nl <= 0 || nl > 16 * 1024) throw problem('invalid-request');
  let meta = null;
  try {
    meta = JSON.parse(all.subarray(0, nl).toString('utf8'));
  } catch {}
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw problem('invalid-request');
  const payload = all.subarray(nl + 1);
  let thumbBytes = null;
  let fileBytes = payload;
  if (meta.thumbBytes !== undefined) {
    const tb = Number(meta.thumbBytes);
    if (!Number.isInteger(tb) || tb < 0 || tb > MAX_MATERIAL_THUMB_BYTES || tb > payload.length) throw problem('invalid-request');
    if (tb > 0) {
      thumbBytes = payload.subarray(0, tb);
      fileBytes = payload.subarray(tb);
    }
  }
  if (fileBytes.length > MAX_MATERIAL_BYTES) throw problem('too-long');
  return { meta, fileBytes: fileBytes.length ? fileBytes : null, thumbBytes };
}

function cookieValue(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return '';
}
const isTechReq = req => Boolean(req?._techScope);
function bearerToken(req) {
  const raw = String(req?.headers?.authorization || '').trim();
  const m = raw.match(/^Bearer\s+([A-Za-z0-9._~+/=-]{16,256})$/i);
  return m ? m[1] : '';
}
const cookieToken = req => cookieValue(req, isTechReq(req) ? TECH_COOKIE : COOKIE) || (!isTechReq(req) ? bearerToken(req) : '');

// A cookie is marked Secure when the request came in over HTTPS, or when WA_SCRM_COOKIE_SECURE=1.
function cookieHeader(req, token, maxAgeSeconds, name = COOKIE) {
  const secure = process.env.WA_SCRM_COOKIE_SECURE === '1' || req.headers['x-forwarded-proto'] === 'https';
  return `${name}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}
function techCookieHeader(req, token, maxAgeSeconds) {
  const secure = process.env.WA_SCRM_COOKIE_SECURE === '1' || req.headers['x-forwarded-proto'] === 'https';
  return `${TECH_COOKIE}=${token}; Path=/tech; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}
// The cookie that names an employee's sub-site, for as long as a session lasts at most; anyone else's is taken away.
const siteCookie = (req, user) => (user?.role === 'agent' && SITE_ID.test(String(user.site || '')) ? cookieHeader(req, user.site, 30 * 24 * 60 * 60, SITE_COOKIE) : cookieHeader(req, '', 0, SITE_COOKIE));

function create({ dir, siteId = 'default', now, workspaces = null, pgBridge: injectedPgBridge = null }) {
  const openwaFetch = arguments[0]?.openwaFetch || null;
  if (!SITE_ID.test(siteId)) throw new Error('WA_SCRM_SITE_ID must be lower-case letters, digits and hyphens');
  // The databases hold password hashes and customer data: every file this process creates from now on is private.
  process.umask(0o077);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const auth = openAuth(path.join(dir, 'auth.db'), { now });
  const rawPgUrl = process.env.WA_SCRM_PG_URL || process.env.WA_SCRM_V3_PG_APP_URL || '';
  const inNodeTest = Boolean(process.env.NODE_TEST_CONTEXT || process.execArgv.includes('--test'));
  const isLoopbackPg = (() => {
    try {
      const h = new URL(rawPgUrl).hostname.toLowerCase();
      return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
    } catch { return false; }
  })();
  const allowAutoPg = Boolean(rawPgUrl) && (!inNodeTest || isLoopbackPg || process.env.WA_SCRM_ALLOW_REMOTE_PG_IN_TEST === '1');
  const pgBridge = injectedPgBridge || (allowAutoPg
    ? require('./v3-pg/pg-doc-bridge.cjs').createPgDocBridge({
        initSchema: siteId === 'master' || siteId === 'default',
      })
    : { configured: false, liveDocs: false, async close() {} });
  const usePgLiveDocs = Boolean(pgBridge?.configured && pgBridge?.liveDocs);
  // Wave M3 Stateless Sub-Sites: when PG16 live docs is enabled, do NOT open or create local site-<id>.db!
  const data = usePgLiveDocs ? null : openData(path.join(dir, `site-${siteId}.db`), { now });
  const ssoOidc = createSsoOidc({ dir, now: () => (typeof now === 'function' ? now() : Date.now()), fetchImpl: arguments[0]?.ssoFetch || globalThis.fetch });
  function publicOrigin(req) {
    const secure = process.env.WA_SCRM_COOKIE_SECURE === '1' || req.headers['x-forwarded-proto'] === 'https';
    const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '127.0.0.1').split(',')[0].trim();
    const safeHost = /^[A-Za-z0-9.\-:\[\]]+$/.test(rawHost) ? rawHost : '127.0.0.1';
    return `${secure ? 'https' : 'http'}://${safeHost}`;
  }
  function ssoTxCookie(req, value, maxAgeSeconds) {
    const secure = process.env.WA_SCRM_COOKIE_SECURE === '1' || req.headers['x-forwarded-proto'] === 'https';
    return `${ssoOidc.TX_COOKIE}=${encodeURIComponent(value)}; Path=/api/auth/sso; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
  }
  function sendRedirect(res, location, setCookies = []) {
    const headers = { Location: location, 'Cache-Control': 'no-store', ...SEC_HEADERS };
    if (setCookies.length) headers['Set-Cookie'] = setCookies;
    res.writeHead(302, headers);
    res.end();
    return SENT;
  }
  const safeReturnPath = raw => {
    const s = String(raw || '').trim();
    if (!s || !s.startsWith('/') || s.startsWith('//') || s.startsWith('/tech') || /[\r\n\\]/.test(s)) return '/';
    return s.slice(0, 200);
  };
  // Team public assets live exclusively in site-master.db (or PG 'master' workspace when PG live docs is active).
  let sharedStore = (!usePgLiveDocs && siteId === 'master') ? data : null;
  function sharedData() {
    if (usePgLiveDocs) return null;
    if (!sharedStore) sharedStore = openData(path.join(dir, 'site-master.db'), { now });
    return sharedStore;
  }
  async function readSharedDoc(fields) {
    if (usePgLiveDocs) return pgBridge.readSystemDoc('master', fields, { autoCreate: true });
    return sharedData().read(fields);
  }
  async function writeSharedDoc(payload) {
    if (usePgLiveDocs) return pgBridge.writeSystemDoc('master', payload);
    return sharedData().write(payload);
  }
  async function purgeSharedDoc(payload) {
    if (usePgLiveDocs) return pgBridge.purgeSystemField('master', payload);
    return sharedData().purge(payload);
  }
  async function readDocInternal(fields = null) {
    if (usePgLiveDocs) return pgBridge.readSystemDoc(siteId, fields, { autoCreate: true });
    return data.read(fields);
  }
  async function writeDocInternal(payload) {
    if (usePgLiveDocs) return pgBridge.writeSystemDoc(siteId, payload);
    return data.write(payload);
  }
  function refreshExcludedAccountsInCrm(phones) {
    try {
      const crmFile = path.join(dir, 'crm.db');
      if (!phones.length || !fs.existsSync(crmFile)) return;
      const cdb = new DatabaseSync(crmFile);
      try {
        cdb.exec('PRAGMA busy_timeout = 3000');
        cdb.prepare(`INSERT INTO crm_sync_state(key, value, updated_at) VALUES ('excluded_phones_accounts', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
          .run(JSON.stringify([...new Set(phones)]), new Date().toISOString());
      } finally { cdb.close(); }
    } catch {}
  }
  let materialsStore = null;
  function materialsData() {
    if (!materialsStore) {
      materialsStore = usePgLiveDocs
        ? require('./v3-pg/pg-materials-store.cjs').createPgMaterialsStore({ dir, pgBridge, now })
        : openMaterials({ dir, now });
    }
    return materialsStore;
  }
  async function readMaterialMetaInternal(id) {
    return materialsData().readMeta(id);
  }
  let scriptsStore = null;
  function scriptsData() {
    if (!scriptsStore) {
      scriptsStore = usePgLiveDocs
        ? require('./v3-pg/pg-scripts-store.cjs').createPgScriptsStore({ pgBridge, now })
        : openScripts({ dir, now });
    }
    return scriptsStore;
  }
  const currentTime = () => (typeof now === 'function' ? now() : Date.now());
  let hooksStore = null;
  function storeHooks() {
    if (!hooksStore) hooksStore = openStoreHooks.create({ dir, now: currentTime });
    return hooksStore;
  }
  const overviewCache = new Map(); // `${id}:${tzOffset}` -> { at, value }
  const customersCache = new Map(); // `${tzOffset}` -> { at, value }
  const OVERVIEW_CACHE_MS = 3000;
  const lastRealMessage = list => {
    if (!Array.isArray(list)) return null;
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m && m.type !== 'handoff' && m.side !== 'sys') return m;
    }
    return null;
  };
  const OPENWA_REFRESH_COOLDOWN_MS = 15000;
  const openwaMonitorInflight = new Map();
  let openwaLastOkRefreshAt = 0;
  // Read-only sub-site document assembly compatible with PG16 live docs and legacy SQLite site-*.db.
  async function readSubsiteDocReadOnly(id, fields = null) {
    if (usePgLiveDocs) {
      const doc = await pgBridge.readSystemDoc(id, fields, { autoCreate: false });
      if (Array.isArray(doc?.data?.customers) && doc.data.customers.length) {
        const gradeOverlay = loadCrmGradeOverlay(dir);
        if (gradeOverlay) applyCrmGradeOverlay(doc.data.customers, gradeOverlay, id);
      }
      return doc;
    }
    const siteFile = path.join(dir, `site-${id}.db`);
    if (!fs.existsSync(siteFile)) return { version: 0, data: {} };
    let sdb = null;
    try {
      sdb = new DatabaseSync(siteFile, { readOnly: true });
      sdb.exec('PRAGMA busy_timeout = 5000');
      const dataObj = {};
      const splitLists = new Set(['customers', 'chatArchives']);
      const setOwn = (target, name, value) => Object.defineProperty(target, name, { value, enumerable: true, writable: true, configurable: true });
      for (const { key, json } of sdb.prepare('SELECT key, json FROM doc ORDER BY key').all()) {
        const [field, partId] = key.split('/');
        if (fields && !fields.includes(field)) continue;
        let parsed;
        try { parsed = JSON.parse(json); } catch { continue; }
        if (partId === undefined) setOwn(dataObj, field, parsed);
        else if (splitLists.has(field)) {
          if (!Object.hasOwn(dataObj, field)) setOwn(dataObj, field, []);
          if (Array.isArray(dataObj[field])) dataObj[field].push(parsed);
        } else {
          if (!Object.hasOwn(dataObj, field)) setOwn(dataObj, field, {});
          if (dataObj[field] && typeof dataObj[field] === 'object') setOwn(dataObj[field], partId, parsed);
        }
      }
      if (Array.isArray(dataObj.customers) && dataObj.customers.length) {
        const gradeOverlay = loadCrmGradeOverlay(dir);
        if (gradeOverlay) applyCrmGradeOverlay(dataObj.customers, gradeOverlay, id);
      }
      const ver = sdb.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM saves').get().v;
      return { version: ver, data: dataObj };
    } finally {
      try { sdb?.close(); } catch {}
    }
  }
  // Read-only cross-site summary compatible with PG16 live docs and legacy SQLite site-*.db.
  async function readSiteSnapshot(id, tzOffset) {
    const t = currentTime();
    const result = {
      waStatus: 'unlinked',
      totalCustomers: 0,
      todayNewCustomers: 0,
      awaitingReplyCount: 0,
      awaitingOver30mCount: 0,
      awaitingOver4hCount: 0,
      todayDueTasks: 0,
      overdueTasks: 0,
      todayInMessages: 0,
      todayOutMessages: 0,
      todayWebSentCount: 0,
      convertedCount: 0,
      abandonedCount: 0,
      migratedCount: 0,
      lastActiveAt: 0,
      priceListSummary: null,
      personasSummary: null,
      snapshotError: false,
    };
    if (!SITE_ID.test(id)) return result;
    const cacheKey = `${id}:${tzOffset ?? 'local'}`;
    const cached = overviewCache.get(cacheKey);
    if (cached && t - cached.at >= 0 && t - cached.at < OVERVIEW_CACHE_MS) return cached.value;
    const todayLocal = lcLocalDateStr(t, tzOffset);
    const dayStartMs = lcTaskStartMs(todayLocal, tzOffset);
    const siteFile = path.join(dir, `site-${id}.db`);
    let hasSiteDoc = false;
    const customers = [];
    let tasks = [], accounts = [];
    const messages = new Map();
    if (usePgLiveDocs) {
      try {
        const pgDoc = await pgBridge.readSystemDoc(id, ['customers', 'tasks', 'accounts', 'messages', 'priceList', 'ai'], { autoCreate: false });
        const d = pgDoc?.data || {};
        if (pgDoc?.version > 0 || Object.keys(d).length > 0) {
          hasSiteDoc = true;
          if (Array.isArray(d.customers)) customers.push(...d.customers);
          if (Array.isArray(d.tasks)) tasks = d.tasks;
          if (Array.isArray(d.accounts)) accounts = d.accounts;
          if (d.messages && typeof d.messages === 'object') {
            for (const [cid, list] of Object.entries(d.messages)) if (Array.isArray(list)) messages.set(cid, list);
          }
          if (d.priceList && Array.isArray(d.priceList.rows) && d.priceList.rows.length) {
            result.priceListSummary = { file: String(d.priceList.file || ''), rows: d.priceList.rows.length, currency: String(d.priceList.currency || '') };
          }
          if (d.ai && Array.isArray(d.ai.personas) && d.ai.personas.length) {
            result.personasSummary = { count: d.ai.personas.length, names: d.ai.personas.slice(0, 5).map(p => String(p?.name || '')).filter(Boolean) };
          }
        }
      } catch (err) {
        result.snapshotError = true;
        console.error(`site overview pg error site=${id} error=${err?.code || err?.name || 'unknown'}`);
      }
    } else if (fs.existsSync(siteFile)) {
      let sdb = null;
      try {
        sdb = new DatabaseSync(siteFile, { readOnly: true });
        sdb.exec('PRAGMA busy_timeout = 5000');
        hasSiteDoc = true;
        for (const { key, json } of sdb.prepare("SELECT key, json FROM doc WHERE key IN ('customers', 'tasks', 'accounts', 'messages', 'priceList', 'ai') OR key GLOB 'customers/*' OR key GLOB 'messages/*'").all()) {
          let parsed;
          try { parsed = JSON.parse(json); } catch { continue; }
          if (key === 'customers' && Array.isArray(parsed)) customers.push(...parsed);
          else if (key.startsWith('customers/') && parsed && typeof parsed === 'object') customers.push(parsed);
          else if (key === 'tasks' && Array.isArray(parsed)) tasks = parsed;
          else if (key === 'accounts' && Array.isArray(parsed)) accounts = parsed;
          else if (key === 'messages' && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            for (const [cid, list] of Object.entries(parsed)) if (Array.isArray(list)) messages.set(cid, list);
          } else if (key.startsWith('messages/') && Array.isArray(parsed)) messages.set(key.slice(9), parsed);
          else if (key === 'priceList' && parsed && Array.isArray(parsed.rows) && parsed.rows.length) {
            result.priceListSummary = { file: String(parsed.file || ''), rows: parsed.rows.length, currency: String(parsed.currency || '') };
          } else if (key === 'ai' && parsed && Array.isArray(parsed.personas) && parsed.personas.length) {
            result.personasSummary = { count: parsed.personas.length, names: parsed.personas.slice(0, 5).map(p => String(p?.name || '')).filter(Boolean) };
          }
        }
      } catch (err) {
        result.snapshotError = true;
        console.error(`site overview site-db error site=${id} error=${err?.code || err?.name || 'unknown'}`);
      } finally { try { sdb?.close(); } catch {} }
    }
    if (hasSiteDoc) {
      try {
        const openTasksByCustomer = new Map();
        const sortMs = due => { const ms = lcTaskStartMs(due, tzOffset); return Number.isFinite(ms) ? ms : Infinity; };
        for (const task of tasks) {
          if (!task || task.done) continue;
          if (lcTaskIsOverdue(task.due, t, tzOffset)) result.overdueTasks += 1;
          else if (lcTaskIsToday(task.due, t, tzOffset)) result.todayDueTasks += 1;
          if (task.customer) {
            const list = openTasksByCustomer.get(task.customer) || [];
            list.push(task);
            openTasksByCustomer.set(task.customer, list);
          }
        }
        const isGroupRecord = c => Boolean(c && (c.isGroup || /@g\.us$/.test(String(c.waChat || ''))));
        for (const list of openTasksByCustomer.values()) list.sort((a, b) => sortMs(a.due) - sortMs(b.due));
        result.totalCustomers = 0;
        for (const c of customers) {
          if (!c || typeof c !== 'object') continue;
          const isGroup = isGroupRecord(c);
          if (Number.isFinite(c.lastAt) && c.lastAt > result.lastActiveAt) result.lastActiveAt = c.lastAt;
          const mlist = messages.get(c.id) || [];
          for (const m of mlist) {
            if (!m || m.revoked || m.type === 'handoff' || m.side === 'sys') continue;
            const at = Number(m.at) || 0;
            if (at >= dayStartMs) {
              if (m.side === 'out') result.todayOutMessages += 1;
              else if (m.side === 'in') result.todayInMessages += 1;
            }
          }
          if (isGroup) continue;
          result.totalCustomers += 1;
          if (c.customerStatus === 'converted') result.convertedCount += 1;
          else if (c.customerStatus === 'abandoned') result.abandonedCount += 1;
          if (c.migratedFrom) result.migratedCount += 1;
          if (c.createdAt) {
            const cMs = Date.parse(c.createdAt);
            if (Number.isFinite(cMs) && lcLocalDateStr(cMs, tzOffset) === todayLocal) result.todayNewCustomers += 1;
          }
          if (c.engagement === 'closed') continue;
          const last = lastRealMessage(mlist);
          if (!last || last.side !== 'in') continue;
          const lastAt = Number(last.at || c.lastAt || 0);
          const ackAt = Number(c.ackAt) || 0;
          if (ackAt > 0 && lastAt > 0 && lastAt <= ackAt) continue;
          const nextTask = (openTasksByCustomer.get(c.id) || [])[0] || null;
          if (lcAwaitingTaskSuppressed(nextTask, lastAt, t, tzOffset)) continue;
          result.awaitingReplyCount += 1;
          if (lastAt > 0) {
            const waitMs = t - lastAt;
            if (waitMs >= 30 * 60000) result.awaitingOver30mCount += 1;
            if (waitMs >= 4 * 3600000) result.awaitingOver4hCount += 1;
          }
        }
        if (accounts.some(a => a && a.state === 'online')) result.waStatus = 'online';
        else if (accounts.some(a => a && a.state === 'reconnect')) result.waStatus = 'reconnect';
        else if (accounts.some(a => a && a.linked)) result.waStatus = 'reconnect';
        else if (accounts.some(a => a && a.state === 'pending')) result.waStatus = 'unlinked';
      } catch (err) {
        result.snapshotError = true;
        console.error(`site overview compute error site=${id} error=${err?.code || err?.name || 'unknown'}`);
      }
    }
    const waFile = path.join(dir, `wa-${id}.db`);
    if (usePgLiveDocs) {
      try {
        await pgBridge.ensureReady();
        const pgWa = require('./v3-pg/pg-wa-store.cjs');
        const ov = await pgWa.readSiteWaOverviewFromPg(pgBridge.pools, id, dayStartMs);
        if (ov) {
          result.waStatus = ov.waStatus;
          result.todayWebSentCount = ov.todayWebSentCount;
        }
      } catch (err) {
        result.snapshotError = true;
        console.error(`site overview pg-wa error site=${id} error=${err?.code || err?.name || 'unknown'}`);
      }
    } else if (fs.existsSync(waFile)) {
      let wdb = null;
      try {
        wdb = new DatabaseSync(waFile, { readOnly: true });
        wdb.exec('PRAGMA busy_timeout = 5000');
        const activeIds = wdb.prepare('SELECT id FROM account').all().map(r => r.id);
        if (!activeIds.length) {
          result.waStatus = 'unlinked';
        } else {
          const accStmt = wdb.prepare("SELECT name, body FROM event WHERE account = ? AND name IN ('session.status', 'session.authenticated', 'session.disconnected') ORDER BY seq DESC LIMIT 1");
          const states = [];
          for (const accId of activeIds) {
            const latestState = accStmt.get(accId);
            if (!latestState) { states.push('scan'); continue; }
            if (latestState.name === 'session.authenticated') states.push('online');
            else if (latestState.name === 'session.disconnected') states.push('reconnect');
            else {
              try {
                const st = String(JSON.parse(latestState.body).status || '').toLowerCase();
                if (st === 'working' || st === 'authenticated' || st === 'ready') states.push('online');
                else if (st === 'qr_ready' || st === 'scan_qr_code' || st === 'starting' || st === 'initializing' || st === 'created' || st === 'authenticating') states.push('scan');
                else states.push('reconnect');
              } catch { states.push('reconnect'); }
            }
          }
          if (states.includes('online')) result.waStatus = 'online';
          else if (states.includes('scan')) result.waStatus = 'scan';
          else result.waStatus = 'reconnect';
        }
        const dayIso = new Date(dayStartMs).toISOString();
        const sentRows = wdb.prepare('SELECT outcome FROM sent WHERE at >= ?').all(dayIso);
        let webCount = 0;
        for (const r of sentRows) {
          if (!r.outcome) continue;
          try {
            const parsed = JSON.parse(r.outcome);
            if (parsed && (parsed.status === 200 || parsed.messageId)) webCount += 1;
          } catch {}
        }
        result.todayWebSentCount = webCount;
      } catch (err) {
        result.snapshotError = true;
        console.error(`site overview wa-db error site=${id} error=${err?.code || err?.name || 'unknown'}`);
      } finally { try { wdb?.close(); } catch {} }
    }
    overviewCache.set(cacheKey, { at: t, value: result });
    return result;
  }

  // Read-only cross-site customer directory & duplicate-phone collision radar for supervisors and administrators.
  async function readAllSiteCustomers(tzOffset) {
    const t = currentTime();
    const cacheKey = `${tzOffset ?? 'local'}`;
    const cached = customersCache.get(cacheKey);
    if (cached && t - cached.at >= 0 && t - cached.at < OVERVIEW_CACHE_MS) return cached.value;

    const sharedTags = new Map();
    try {
      const sh = await readSharedDoc(['sharedTagGroups']);
      for (const g of Array.isArray(sh?.data?.sharedTagGroups) ? sh.data.sharedTagGroups : []) {
        for (const tg of Array.isArray(g?.tags) ? g.tags : []) {
          if (tg?.id && tg?.name) sharedTags.set(String(tg.id), { id: String(tg.id), name: String(tg.name), color: String(tg.color || 'blue'), team: true });
        }
      }
    } catch {}

    const grouped = new Map();
    for (const account of auth.listUsers()) {
      if (account.role !== 'agent') continue;
      if (!grouped.has(account.site)) grouped.set(account.site, []);
      grouped.get(account.site).push({ username: account.username, name: account.name, disabled: account.disabled });
    }

    const gradeOverlay = loadCrmGradeOverlay(dir);
    const excludedSet = loadExcludedPhoneSet(dir);
    let rawEntriesCount = 0;
    let excludedCount = 0;
    const uniqueBuckets = new Map(); // canonicalKey -> { recs: [], bySite: Map<siteId, rec[]> }
    const tierRank = { D: 0, C: 1, B: 2, A: 3, S: 4 };
    const statusRank = { '': 0, organic: 1, abandoned: 2, converted: 3 };

    for (const [id, employees] of [...grouped].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (!SITE_ID.test(id)) continue;
      const active = employees.filter(e => !e.disabled);
      const shown = active.length ? active : employees;
      const agentName = shown.map(e => e.name + (e.disabled ? '（已停用）' : '')).join('、');
      const siteDisabled = active.length === 0;
      const siteFile = path.join(dir, `site-${id}.db`);
      if (!usePgLiveDocs && !fs.existsSync(siteFile)) continue;
      let sdb = null;
      try {
        const customers = [];
        let tasks = [], accounts = [], localTags = [], chatGroups = [];
        const messages = new Map();
        if (usePgLiveDocs) {
          const pgDoc = await pgBridge.readSystemDoc(id, ['customers', 'tasks', 'accounts', 'tags', 'chatGroups', 'messages'], { autoCreate: false });
          const d = pgDoc?.data || {};
          if (!pgDoc?.version && !Object.keys(d).length) continue;
          if (Array.isArray(d.customers)) customers.push(...d.customers);
          if (Array.isArray(d.tasks)) tasks = d.tasks;
          if (Array.isArray(d.accounts)) accounts = d.accounts;
          if (Array.isArray(d.tags)) localTags = d.tags;
          if (Array.isArray(d.chatGroups)) chatGroups = d.chatGroups;
          if (d.messages && typeof d.messages === 'object') {
            for (const [cid, list] of Object.entries(d.messages)) if (Array.isArray(list)) messages.set(cid, list);
          }
        } else {
          sdb = new DatabaseSync(siteFile, { readOnly: true });
          sdb.exec('PRAGMA busy_timeout = 5000');
          for (const { key, json } of sdb.prepare("SELECT key, json FROM doc WHERE key IN ('customers', 'tasks', 'accounts', 'tags', 'chatGroups', 'messages') OR key GLOB 'customers/*' OR key GLOB 'messages/*'").all()) {
            let parsed;
            try { parsed = JSON.parse(json); } catch { continue; }
            if (key === 'customers' && Array.isArray(parsed)) customers.push(...parsed);
            else if (key.startsWith('customers/') && parsed && typeof parsed === 'object') customers.push(parsed);
            else if (key === 'tasks' && Array.isArray(parsed)) tasks = parsed;
            else if (key === 'accounts' && Array.isArray(parsed)) accounts = parsed;
            else if (key === 'tags' && Array.isArray(parsed)) localTags = parsed;
            else if (key === 'chatGroups' && Array.isArray(parsed)) chatGroups = parsed;
            else if (key === 'messages' && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              for (const [cid, list] of Object.entries(parsed)) if (Array.isArray(list)) messages.set(cid, list);
            } else if (key.startsWith('messages/') && Array.isArray(parsed)) messages.set(key.slice(9), parsed);
          }
        }
        const accMap = new Map(accounts.filter(a => a?.id).map(a => [String(a.id), String(a.name || '')]));
        const tagMap = new Map(localTags.filter(tg => tg?.id).map(tg => [String(tg.id), { id: String(tg.id), name: String(tg.name || ''), color: String(tg.color || 'slate'), team: false }]));
        const grpMap = new Map(chatGroups.filter(g => g?.id).map(g => [String(g.id), String(g.name || '')]));
        const openTasksByCustomer = new Map();
        const sortMs = due => { const ms = lcTaskStartMs(due, tzOffset); return Number.isFinite(ms) ? ms : Infinity; };
        for (const task of tasks) {
          if (!task || task.done || !task.customer) continue;
          const list = openTasksByCustomer.get(task.customer) || [];
          list.push(task);
          openTasksByCustomer.set(task.customer, list);
        }
        for (const list of openTasksByCustomer.values()) list.sort((a, b) => sortMs(a.due) - sortMs(b.due));

        for (const c of customers) {
          if (!c || typeof c !== 'object' || !c.id || c.isGroup || /@g\.us$/.test(String(c.waChat || ''))) continue;
          const mlist = messages.get(c.id) || [];
          const last = lastRealMessage(mlist);
          const lastAt = Number(last?.at || c.lastAt || 0);
          const cTasks = openTasksByCustomer.get(c.id) || [];
          let overdueTasks = 0, todayTasks = 0;
          for (const tk of cTasks) {
            if (lcTaskIsOverdue(tk.due, t, tzOffset)) overdueTasks += 1;
            else if (lcTaskIsToday(tk.due, t, tzOffset)) todayTasks += 1;
          }
          let awaiting = false, waitMinutes = 0;
          if (c.engagement !== 'closed' && last && last.side === 'in') {
            const ackAt = Number(c.ackAt) || 0;
            const nextTask = cTasks[0] || null;
            if (!(ackAt > 0 && lastAt > 0 && lastAt <= ackAt) && !lcAwaitingTaskSuppressed(nextTask, lastAt, t, tzOffset)) {
              awaiting = true;
              waitMinutes = lastAt > 0 ? Math.max(0, Math.floor((t - lastAt) / 60000)) : 0;
            }
          }
          const phone = String(c.phone || '').trim();
          const normPhone = normalizePhone(phone) || normalizePhone(c.waChat);
          if (normPhone && isExcludedPhone(normPhone, excludedSet)) {
            excludedCount += 1;
            continue;
          }
          rawEntriesCount += 1;
          let inCount = 0, outCount = 0;
          for (const m of mlist) {
            if (!m || m.type === 'handoff' || m.type === 'system') continue;
            if (m.side === 'in') inCount += 1;
            else if (m.side === 'out') outCount += 1;
          }
          const phoneDigits = (normPhone || phone).replace(/\D/g, '');
          const resolvedTags = (Array.isArray(c.tags) ? c.tags : [])
            .map(tid => tagMap.get(String(tid)) || sharedTags.get(String(tid)))
            .filter(Boolean);
          const resolvedGroups = (Array.isArray(c.groups) ? c.groups : [])
            .map(gid => grpMap.get(String(gid)))
            .filter(Boolean);
          const orderNumbers = (Array.isArray(c.orders) ? c.orders : [])
            .map(o => String(o?.number || '').trim())
            .filter(Boolean)
            .slice(0, 12);
          const crmGrade = gradeOverlay ? gradeOverlay.lookup(c, id) : null;
          const rec = {
            siteId: id,
            agentName,
            siteDisabled,
            customerId: String(c.id),
            crmCustomerId: crmGrade?.customerId || '',
            name: String(c.name || '未命名客户'),
            initials: String(c.initials || ''),
            color: String(c.color || 'jade').replace(/[^a-z]/g, '') || 'jade',
            phone: phone || normPhone || '',
            phoneDigits,
            accountName: accMap.get(String(c.account || '')) || '',
            language: String(c.language || ''),
            source: String(c.source || '未知来源'),
            tier: crmGrade ? crmGrade.tier : String(c.tier || ''),
            customerStatus: crmGrade ? crmGrade.customerStatus : String(c.customerStatus || ''),
            engagement: String(c.engagement || 'open'),
            tags: resolvedTags,
            groups: resolvedGroups,
            notes: String(c.notes || '').replace(/\s+/g, ' ').trim().slice(0, 160),
            orderNumbers,
            ordersCount: Array.isArray(c.orders) ? c.orders.length : 0,
            lastAt,
            msgCount: inCount + outCount,
            inCount,
            outCount,
            replied: inCount > 0,
            bidirectional: inCount > 0 && outCount > 0,
            preview: String(c.preview || last?.text || '').replace(/\s+/g, ' ').trim().slice(0, 100),
            unread: Number(c.unread) || 0,
            awaiting,
            waitMinutes,
            overdueTasks,
            todayTasks,
            migrated: Boolean(c.migratedFrom),
          };
          // Canonical deduplication key: phone digits (normalized E.164) -> crm.db rootId -> site:cid
          const canonKey = phoneDigits.length >= 7
            ? `p:${phoneDigits}`
            : crmGrade?.customerId
              ? `c:${crmGrade.customerId}`
              : `s:${id}:${rec.customerId}`;
          if (!uniqueBuckets.has(canonKey)) uniqueBuckets.set(canonKey, { bySite: new Map() });
          const bucket = uniqueBuckets.get(canonKey);
          if (!bucket.bySite.has(id)) bucket.bySite.set(id, []);
          bucket.bySite.get(id).push(rec);
        }
      } catch (err) {
        console.error(`site customers-dir db error site=${id} error=${err?.code || err?.name || 'unknown'}`);
      } finally { try { sdb?.close(); } catch {} }
    }

    // Build global unique customer rows (1 row per customer) + folded per-site agent entries + co-following radar
    const all = [];
    const collisions = [];
    for (const bucket of uniqueBuckets.values()) {
      const foldedAgents = [];
      const tagDedup = new Map();
      const groupSet = new Set();
      const orderSet = new Set();
      const noteParts = [];
      let bestTier = '';
      let bestStatus = '';
      let maxOrders = 0;
      let sumUnread = 0;
      let sumOverdue = 0;
      let sumToday = 0;
      let anyAwaiting = false;
      let maxWait = 0;
      let anyMigrated = false;
      let crmCustomerId = '';

      for (const [sid, recs] of bucket.bySite.entries()) {
        // Fold multiple WA accounts inside the same employee sub-site (e.g. re-bound/migrated account duplicate thread)
        recs.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0) || (b.msgCount || 0) - (a.msgCount || 0));
        const top = recs[0];
        const maxIn = Math.max(...recs.map(r => r.inCount || 0));
        const maxOut = Math.max(...recs.map(r => r.outCount || 0));
        const siteAwaiting = recs.some(r => r.awaiting);
        const siteWait = Math.max(...recs.map(r => r.waitMinutes || 0));
        const acctNames = Array.from(new Set(recs.map(r => r.accountName).filter(Boolean)));
        for (const r of recs) {
          if (!crmCustomerId && r.crmCustomerId) crmCustomerId = r.crmCustomerId;
          const rt = String(r.tier || '').toUpperCase();
          if (Object.prototype.hasOwnProperty.call(tierRank, rt) && (!bestTier || tierRank[rt] > tierRank[bestTier])) bestTier = rt;
          const rs = String(r.customerStatus || '').toLowerCase();
          if (Object.prototype.hasOwnProperty.call(statusRank, rs) && statusRank[rs] > statusRank[bestStatus]) bestStatus = rs;
          for (const tg of r.tags) tagDedup.set(tg.name || tg.id, tg);
          for (const gp of r.groups) groupSet.add(gp);
          for (const on of r.orderNumbers) orderSet.add(on);
          if (r.notes && !noteParts.includes(r.notes)) noteParts.push(r.notes);
          maxOrders = Math.max(maxOrders, r.ordersCount || 0);
          sumUnread += r.unread || 0;
          sumOverdue += r.overdueTasks || 0;
          sumToday += r.todayTasks || 0;
          if (r.awaiting) anyAwaiting = true;
          if (r.waitMinutes > maxWait) maxWait = r.waitMinutes;
          if (r.migrated) anyMigrated = true;
        }
        foldedAgents.push({
          siteId: sid,
          agentName: top.agentName,
          siteDisabled: top.siteDisabled,
          customerId: top.customerId,
          name: top.name,
          accountName: acctNames.join(' / '),
          accountCount: recs.length,
          lastAt: top.lastAt || 0,
          inCount: maxIn,
          outCount: maxOut,
          replied: maxIn > 0,
          bidirectional: maxIn > 0 && maxOut > 0,
          awaiting: siteAwaiting,
          waitMinutes: siteWait,
          customerStatus: top.customerStatus,
          tier: top.tier,
          preview: top.preview,
          source: top.source,
          language: top.language,
          phone: top.phone,
          phoneDigits: top.phoneDigits,
          initials: top.initials,
          color: top.color,
          engagement: top.engagement,
        });
      }

      foldedAgents.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0) || (b.inCount - a.inCount));
      const lead = foldedAgents[0];
      const finalTier = bestTier || lead.tier || '';
      const finalStatus = bestStatus || lead.customerStatus || '';
      const isMulti = foldedAgents.length >= 2;
      const repliedAgentCount = foldedAgents.filter(a => a.replied).length;
      const collisionType = isMulti ? (repliedAgentCount >= 2 ? 'mutual' : 'outreach') : 'none';
      const cleanEntries = foldedAgents.map(a => ({
        siteId: a.siteId,
        agentName: a.agentName,
        siteDisabled: a.siteDisabled,
        customerId: a.customerId,
        name: a.name,
        accountName: a.accountName,
        accountCount: a.accountCount,
        lastAt: a.lastAt,
        inCount: a.inCount,
        outCount: a.outCount,
        replied: a.replied,
        bidirectional: a.bidirectional,
        awaiting: a.awaiting,
        waitMinutes: a.waitMinutes,
        customerStatus: finalStatus,
        tier: finalTier,
      }));

      // Pick best human-readable name (prefer non-placeholder / non-phone name if any agent labeled it)
      const namedEntry = foldedAgents.find(a => a.name && a.name !== 'WhatsApp 客户' && a.name !== '未命名客户' && a.name.replace(/\D/g, '') !== a.phoneDigits);
      const displayName = namedEntry ? namedEntry.name : lead.name;

      all.push({
        siteId: lead.siteId,
        agentName: foldedAgents.map(a => a.agentName).join('、'),
        siteIds: foldedAgents.map(a => a.siteId),
        agents: cleanEntries,
        siteDisabled: foldedAgents.every(a => a.siteDisabled),
        customerId: lead.customerId,
        crmCustomerId,
        name: displayName,
        initials: lead.initials,
        color: lead.color,
        phone: lead.phone || (lead.phoneDigits ? '+' + lead.phoneDigits : ''),
        phoneDigits: lead.phoneDigits,
        accountName: lead.accountName,
        accountCount: foldedAgents.reduce((s, a) => s + a.accountCount, 0),
        language: foldedAgents.map(a => a.language).find(Boolean) || '',
        source: foldedAgents.map(a => a.source).find(s => s && s !== '未知来源') || '未知来源',
        tier: finalTier,
        customerStatus: finalStatus,
        engagement: lead.engagement,
        tags: [...tagDedup.values()],
        groups: [...groupSet],
        notes: noteParts.join(' ｜ ').slice(0, 240),
        orderNumbers: [...orderSet].slice(0, 12),
        ordersCount: Math.max(maxOrders, orderSet.size),
        lastAt: lead.lastAt || 0,
        preview: lead.preview,
        unread: sumUnread,
        awaiting: anyAwaiting,
        waitMinutes: maxWait,
        overdueTasks: sumOverdue,
        todayTasks: sumToday,
        migrated: anyMigrated,
        collision: isMulti,
        collisionCount: isMulti ? foldedAgents.length : 0,
        repliedAgentCount,
        collisionType,
        collisionPeers: isMulti ? cleanEntries.slice(1) : [],
      });

      if (isMulti) {
        collisions.push({
          phone: lead.phone || '+' + lead.phoneDigits,
          phoneDigits: lead.phoneDigits,
          crmCustomerId,
          tier: finalTier,
          customerStatus: finalStatus,
          siteCount: foldedAgents.length,
          repliedAgentCount,
          collisionType,
          latestAt: lead.lastAt || 0,
          entries: cleanEntries,
        });
      }
    }

    collisions.sort((a, b) =>
      (a.collisionType === 'mutual' ? 0 : 1) - (b.collisionType === 'mutual' ? 0 : 1) ||
      (b.siteCount - a.siteCount) ||
      ((b.latestAt || 0) - (a.latestAt || 0))
    );
    all.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
    const mutualCollisionPhones = collisions.filter(c => c.collisionType === 'mutual').length;
    const result = {
      customers: all,
      collisions,
      totalCustomers: all.length,
      rawEntriesCount,
      excludedCount,
      collisionPhones: collisions.length,
      mutualCollisionPhones,
      outreachCollisionPhones: collisions.length - mutualCollisionPhones,
      generatedAt: t,
    };
    customersCache.set(cacheKey, { at: t, value: result });
    return result;
  }

  const authenticate = req => auth.sessionUser(cookieToken(req));
  // May this request use the other services of the server (the AI relay)? Signed in, and no password change pending.
  const allows = req => { const user = authenticate(req); return Boolean(user && !user.mustChangePassword); };
  // Who may read this sub-site's data: its authorized employee(s) (primary or bound extra site), and every supervisor and administrator (never tech ops).
  const mayRead = user => (user.role === 'supervisor' || user.role === 'admin') || (user.role === 'agent' && userCanAccessSite(user, siteId));
  const mayWrite = user => user.role === 'agent' && userCanAccessSite(user, siteId);

  function signedIn(req, { allowPendingPassword = false } = {}) {
    const user = authenticate(req);
    if (!user) throw problem('not-signed-in');
    if (user.mustChangePassword && !allowPendingPassword) throw problem('password-change-required');
    return user;
  }

  // Who manages business accounts & inspects business data: a supervisor or an administrator (never tech ops).
  function manager(req) {
    const user = signedIn(req);
    if (user.role !== 'supervisor' && user.role !== 'admin') throw problem('forbidden');
    return user;
  }
  // Who manages system / AI configuration & engine telemetry: tech ops or administrator.
  function techOperator(req) {
    const user = signedIn(req);
    if (user.role !== 'tech' && user.role !== 'admin') throw problem('forbidden');
    return user;
  }
  // Non-tech business roles (agents, supervisors, admins) for sales materials.
  function businessUser(req) {
    const user = signedIn(req);
    if (user.role === 'tech') throw problem('forbidden');
    return user;
  }
  // The account a manager acts on: another one than their own; supervisors manage agents only, administrators manage all.
  function managed(actor, username) {
    const target = auth.listUsers().find(user => user.username === String(username || '').trim().toLowerCase());
    if (!target) throw problem('unknown-user');
    if (target.username === actor.username) throw problem('own-account');
    if (target.role !== 'agent' && actor.role !== 'admin') throw problem('forbidden');
    return target;
  }
  const brief = user => ({ username: user.username, name: user.name, role: user.role });

  // ---- sub-sites, where the platform makes them itself ----
  // Each thing asked of the provisioner leaves a line: what, who asked, for which sub-site, and how it went.
  async function asked(what, actor, id, work) {
    try {
      await work();
    } catch (error) {
      console.error(`site workspace ${what} failed by=${actor.username} site=${id} error=${error.code || error.name}`);
      throw error;
    }
    console.log(`site workspace ${what} ok by=${actor.username} site=${id}`);
  }
  // The sub-site of a new employee, asked for before the account is made: it is the part that can be refused —
  // no room, too little memory. It bears the employee's sign-in name. What would stop the account is looked at
  // first, so that no sub-site is made for an account that then is not.
  async function newWorkspace(actor, body, given) {
    const id = body.username.trim().toLowerCase();
    if (!EMPLOYEE.test(id) || RESERVED.includes(id)) throw problem('invalid-username');
    if (id === siteId) throw problem('invalid-username');
    if (!body.name.trim()) throw problem('invalid-name');
    if (given && !validPassword(body.password)) throw problem('invalid-password');
    if (auth.listUsers().some(user => user.username === id)) throw problem('username-taken');
    // A sub-site that an account has already — also one the provisioner does not know — is no other's.
    if (auth.listUsers().some(user => user.site === id)) throw problem('workspace-exists');
    await asked('make', actor, id, async () => {
      try {
        await workspaces.make(id);
      } catch (error) {
        // A sub-site that is there already and is nobody's — the making of its account went wrong the last
        // time — is taken, and started in case it does not run.
        if (error.code !== 'workspace-exists' || auth.listUsers().some(user => user.site === id)) throw error;
        await workspaces.start(id);
      }
    });
    return id;
  }
  // An employee's sub-site stops with the account, so that its place is free for another — unless another
  // employee of the same sub-site can still sign in. The account is off whatever comes of this.
  async function workspaceOff(actor, target) {
    if (!workspaces || target.role !== 'agent' || auth.listUsers().some(user => user.role === 'agent' && !user.disabled && userAllowedSites(user).includes(target.site))) return {};
    // A name no sub-site can have, or the first server's own, has no sub-site to stop.
    if (!SITE_ID.test(target.site) || RESERVED.includes(target.site) || target.site === siteId) return {};
    try {
      await asked('stop', actor, target.site, () => workspaces.stop(target.site));
      return { workspace: 'stopped' };
    } catch (error) {
      // A sub-site the platform did not make has nothing to stop; one that could not be stopped still runs.
      return error.code === 'workspace-unknown-site' ? {} : { workspace: 'running' };
    }
  }
  // An employee's sub-site is started before the account is switched on: when it cannot be — no room for it —
  // the account stays off. A sub-site that is not there — its making went wrong before anything of it was made,
  // or it was never made — is made now, where its name does as a sub-site's; elsewhere the account is all.
  async function workspaceOn(actor, target) {
    if (!workspaces || target.role !== 'agent') return {};
    try {
      await asked('start', actor, target.site, () => workspaces.start(target.site));
    } catch (error) {
      if (error.code !== 'workspace-unknown-site') throw error;
      if (!SITE_ID.test(target.site) || RESERVED.includes(target.site)) return {};
      await asked('make', actor, target.site, () => workspaces.make(target.site));
    }
    return { workspace: 'starting' };
  }
  // The translations the relay keeps for everyone of a sub-site's messages (ai-relay.cjs: a fingerprint of the
  // language and the text), taken out of its store before the sub-site's data goes: of every text and voice
  // transcript of its messages, for every language they were translated into and the one its employee reads in.
  // The data is read part by part, and only what a translation can have come from is looked at — at most
  // TRANSLATION_LANGUAGES languages, texts the relay translates, TRANSLATIONS_AT_MOST fingerprints in all —; the
  // work is done in batches, and the server answers other requests between them.
  async function forgetTranslations(id) {
    const file = path.join(dir, `site-${id}.db`), storeFile = path.join(dir, 'ai-translations.db');
    if (!fs.existsSync(storeFile)) return;
    if (!usePgLiveDocs && !fs.existsSync(file)) return;
    const source = usePgLiveDocs ? null : new DatabaseSync(file);
    const db = new DatabaseSync(storeFile);
    try {
      if (source) source.exec('PRAGMA busy_timeout = 5000');
      db.exec('PRAGMA busy_timeout = 5000');
      const pgDoc = usePgLiveDocs ? (await pgBridge.readSystemDoc(id, ['messages', 'ai'], { autoCreate: false }))?.data || {} : null;
      // The messages one by one: a part is one customer's messages; the field stored whole is a map of them.
      const messages = function* () {
        if (pgDoc) {
          const map = pgDoc.messages && typeof pgDoc.messages === 'object' ? pgDoc.messages : {};
          for (const list of Object.values(map)) {
            for (const message of Array.isArray(list) ? list : []) if (message && typeof message === 'object') yield message;
          }
          return;
        }
        for (const { json } of source.prepare("SELECT json FROM doc WHERE key = 'messages' OR key LIKE 'messages/%' ORDER BY key").iterate()) {
          let value = null;
          try {
            value = JSON.parse(json);
          } catch {}
          for (const list of Array.isArray(value) ? [value] : Object.values(value && typeof value === 'object' ? value : {})) {
            for (const message of Array.isArray(list) ? list : []) if (message && typeof message === 'object') yield message;
          }
        }
      };
      const languages = new Set();
      const language = value => { if (typeof value === 'string' && value.trim() && languages.size < TRANSLATION_LANGUAGES) languages.add(value.trim()); };
      try {
        if (pgDoc) language(pgDoc.ai?.readLanguage);
        else language(JSON.parse(source.prepare("SELECT json FROM doc WHERE key = 'ai'").get()?.json ?? 'null')?.readLanguage);
      } catch {}
      for (const message of messages()) language(message.translatedTo);
      const fingerprint = (language, text) => crypto.createHash('sha256').update(language + '\n' + text).digest('hex');
      const drop = db.prepare('DELETE FROM translations WHERE key = ?');
      let rows = 0, done = 0;
      const forget = async () => {
        for (const message of messages()) {
          for (const raw of [message.text, message.transcript]) {
            const text = typeof raw === 'string' ? raw.trim() : '';
            if (!text || text.length > TRANSLATED_MAX) continue;
            for (const to of languages) {
              rows += Number(drop.run(fingerprint(to, text)).changes);
              if (++done >= TRANSLATIONS_AT_MOST) return;
              if (done % 500 === 0) {
                db.exec('COMMIT');
                await new Promise(resolve => setImmediate(resolve));
                db.exec('BEGIN');
              }
            }
          }
        }
      };
      db.exec('BEGIN');
      try {
        await forget();
      } finally {
        db.exec('COMMIT');
      }
      console.log(`site workspace translations removed site=${id} rows=${rows}`);
    } finally {
      try { source?.close(); } catch {}
      db.close();
    }
  }
  // An employee's sub-site goes with the last account of it — the account is deleted only once it is gone — and
  // the translations of its messages with it (taken first: they are what the relay keeps, and the sub-site's
  // data is what they are found by). A sub-site the platform does not know, a name no sub-site can have, or the
  // first server's own is nothing to delete. Where the platform does not make sub-sites an employee's account is
  // not deleted here: its data would stay behind. A sub-site another account still has is said so (shared).
  async function workspaceRemove(actor, target) {
    if (target.role !== 'agent') return {};
    if (auth.listUsers().some(user => user.role === 'agent' && user.username !== target.username && userAllowedSites(user).includes(target.site))) return { shared: true };
    if (!workspaces) throw problem('workspace-unavailable');
    if (!SITE_ID.test(target.site) || RESERVED.includes(target.site) || target.site === siteId) return {};
    try {
      await forgetTranslations(target.site);
    } catch (error) {
      console.error(`site workspace translations failed site=${target.site} error=${error.code || error.name}`);
    }
    let removed = null;
    await asked('remove', actor, target.site, async () => {
      try {
        removed = await workspaces.remove(target.site);
      } catch (error) {
        if (error.code !== 'workspace-unknown-site') throw error;
      }
    });
    if (!removed) return {};
    return { workspace: 'removed', ...(removed.signedOut === false ? { phone: 'not-signed-out' } : {}) };
  }

  const routes = {
    'GET /api/site/status': () => ({ body: { enabled: true, site: siteId } }),
    'POST /api/auth/login': async req => {
      const body = await readJson(req);
      try {
        if (isTechReq(req)) {
          const givenUser = typeof body.username === 'string' ? body.username.trim() : '';
          let signed = null;
          if (givenUser) {
            signed = await auth.signIn(givenUser, body.password);
          } else {
            const techUsers = auth.listUsers()
              .filter(u => u.role === 'tech' && !u.disabled)
              .sort((a, b) => (a.username === 'tech' ? -1 : b.username === 'tech' ? 1 : a.username.localeCompare(b.username)));
            if (!techUsers.length) throw problem('invalid-credentials');
            let lastErr = null;
            for (const candidate of techUsers) {
              try {
                signed = await auth.signIn(candidate.username, body.password);
                break;
              } catch (err) {
                lastErr = err;
                if (err?.code === 'too-many-attempts') throw err;
              }
            }
            if (!signed) throw lastErr || problem('invalid-credentials');
          }
          const { token, user } = signed;
          if (user.role !== 'tech' && user.role !== 'admin') {
            auth.signOut(token);
            throw problem('forbidden');
          }
          console.log(`site tech-endpoint login ok user=${user.username} role=${user.role}`);
          return { body: { user }, headers: { 'Set-Cookie': [techCookieHeader(req, token, 30 * 24 * 60 * 60)] } };
        }
        const loginKey = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
        const ssoCfg = ssoOidc.readConfig();
        const candidateUser = loginKey ? auth.listUsers().find(u => u.username === loginKey) : null;
        if (candidateUser && !candidateUser.disabled && candidateUser.role !== 'tech' && ssoOidc.isUserEnabled(candidateUser.username, ssoCfg)) {
          // Account has Passkey / SSO enabled: block direct native password workspace entry & force IdP redirect!
          const summary = await ssoOidc.fetchPasskeyCounts([candidateUser.username], ssoCfg);
          if (!summary.reachable) {
            console.error(`site login blocked sso-unavailable user=${candidateUser.username}`);
            return { status: 503, body: { error: 'sso-unavailable', message: '该账号已强制开启 SSO，但独立认证服务暂不可达；请联系运维在 /tech 临时关闭该账号开关。' } };
          }
          const pkCount = Number(summary.counts[candidateUser.username] || 0);
          if (pkCount > 0) {
            const redirectTo = `/api/auth/sso/start?username=${encodeURIComponent(candidateUser.username)}`;
            console.log(`site login redirected-to-sso user=${candidateUser.username} passkeys=${pkCount}`);
            return { status: 403, body: { error: 'sso-required', redirectTo } };
          }
          // First-time binding (0 passkeys): require one-time native password verification, do NOT grant workspace cookie, redirect straight to IdP enrollment!
          if (typeof body.password !== 'string' || !body.password) {
            return { status: 403, body: { error: 'sso-enroll-password-required' } };
          }
          const verified = await auth.signIn(candidateUser.username, body.password);
          auth.signOut(verified.token);
          const origin = publicOrigin(req);
          const afterEnroll = `${origin}/api/auth/sso/start?username=${encodeURIComponent(candidateUser.username)}&prompt=login`;
          try {
            const ticket = await ssoOidc.requestEnrollTicket({
              username: verified.user.username,
              displayName: verified.user.name || verified.user.username,
              returnTo: afterEnroll,
            }, ssoCfg);
            console.log(`site login redirected-to-sso-enroll user=${verified.user.username}`);
            return { status: 403, body: { error: 'sso-enroll-required', redirectTo: ticket.url } };
          } catch (err) {
            console.error(`site login sso-enroll failed user=${verified.user.username} error=${plainWords(err?.message)}`);
            return { status: 503, body: { error: 'sso-unavailable', message: '无法签发通行密钥绑定票据，请稍后重试或联系运维。' } };
          }
        }
        if (typeof body.password !== 'string' || !body.password) {
          return { status: 400, body: { error: 'password-required' } };
        }
        const { token, user } = await auth.signIn(body.username, body.password);
        console.log(`site login ok user=${user.username}`);
        return { body: { user }, headers: { 'Set-Cookie': [cookieHeader(req, token, 30 * 24 * 60 * 60), siteCookie(req, user)] } };
      } catch (error) {
        if (error.code) console.error(`site login failed error=${error.code}`);
        throw error;
      }
    },
    'POST /api/auth/logout': req => {
      auth.signOut(cookieToken(req));
      if (isTechReq(req)) {
        return { body: { ok: true }, headers: { 'Set-Cookie': [techCookieHeader(req, '', 0)] } };
      }
      return { body: { ok: true }, headers: { 'Set-Cookie': [cookieHeader(req, '', 0), siteCookie(req, null)] } };
    },
    'GET /api/auth/me': req => ({ body: { user: signedIn(req, { allowPendingPassword: true }), site: siteId } }),
    // ---- Decoupled OIDC / Passkey SSO client endpoints (strictly business roles; /tech stays native password only) ----
    'GET /api/auth/sso/status': req => {
      const cfg = ssoOidc.readConfig();
      const configured = ssoOidc.isConfigured(cfg);
      const user = authenticate(req);
      const activeBusinessNames = new Set(auth.listUsers().filter(u => u.role !== 'tech' && !u.disabled).map(u => u.username));
      const hasAnyEnabled = configured && cfg.enabledUsers.some(u => activeBusinessNames.has(u));
      const userEnabled = Boolean(user && user.role !== 'tech' && !user.disabled && ssoOidc.isUserEnabled(user.username, cfg));
      return { body: { configured, hasAnyEnabled, userEnabled } };
    },
    'GET /api/auth/sso/start': async (req, res) => {
      const cfg = ssoOidc.readConfig();
      const activeBusinessNames = new Set(auth.listUsers().filter(u => u.role !== 'tech' && !u.disabled).map(u => u.username));
      const hasAnyEnabled = ssoOidc.isConfigured(cfg) && cfg.enabledUsers.some(u => activeBusinessNames.has(u));
      if (!hasAnyEnabled) throw problem('sso-disabled');
      const u = new URL(req.url, 'http://localhost');
      const hint = String(u.searchParams.get('username') || '').trim().toLowerCase();
      if (hint && (!activeBusinessNames.has(hint) || !ssoOidc.isUserEnabled(hint, cfg))) {
        return sendRedirect(res, '/login?sso_err=account_disabled');
      }
      const prompt = u.searchParams.get('prompt') === 'login' ? 'login' : '';
      const returnTo = safeReturnPath(u.searchParams.get('returnTo') || '/');
      const origin = publicOrigin(req);
      const redirectUri = `${origin}/api/auth/sso/callback`;
      let discovery;
      try {
        discovery = await ssoOidc.discover(cfg.issuerUrl);
      } catch (err) {
        console.error(`site sso start discovery failed error=${plainWords(err?.message)}`);
        return sendRedirect(res, '/login?sso_err=idp_unreachable');
      }
      const state = crypto.randomBytes(24).toString('base64url');
      const nonce = crypto.randomBytes(24).toString('base64url');
      const { codeVerifier, codeChallenge } = ssoOidc.makePkcePair();
      const txToken = ssoOidc.signTx({ state, nonce, codeVerifier, redirectUri, returnTo }, cfg);
      const target = ssoOidc.buildAuthorizeUrl({
        discovery,
        clientId: cfg.clientId,
        redirectUri,
        state,
        codeChallenge,
        nonce,
        loginHint: hint,
        prompt,
      });
      return sendRedirect(res, target, [ssoTxCookie(req, txToken, 300)]);
    },
    'GET /api/auth/sso/callback': async (req, res) => {
      const clearTx = ssoTxCookie(req, '', 0);
      const cfg = ssoOidc.readConfig();
      if (!ssoOidc.isConfigured(cfg) || !cfg.enabledUsers.length) {
        return sendRedirect(res, '/login?sso_err=sso_disabled', [clearTx]);
      }
      const u = new URL(req.url, 'http://localhost');
      const oidcErr = u.searchParams.get('error');
      if (oidcErr) {
        return sendRedirect(res, oidcErr === 'access_denied' ? '/login' : '/login?sso_err=auth_cancelled', [clearTx]);
      }
      const code = String(u.searchParams.get('code') || '').trim();
      const state = String(u.searchParams.get('state') || '').trim();
      const rawTx = cookieValue(req, ssoOidc.TX_COOKIE);
      let decodedTx = '';
      if (rawTx) { try { decodedTx = decodeURIComponent(rawTx); } catch {} }
      const tx = ssoOidc.verifyTx(decodedTx, cfg);
      if (!tx || !code || !state || tx.state !== state) {
        return sendRedirect(res, '/login?sso_err=invalid_state', [clearTx]);
      }
      try {
        const discovery = await ssoOidc.discover(cfg.issuerUrl);
        const tokens = await ssoOidc.exchangeCode({
          discovery,
          clientId: cfg.clientId,
          clientSecret: cfg.clientSecret,
          code,
          redirectUri: tx.redirectUri,
          codeVerifier: tx.codeVerifier,
        });
        const claims = await ssoOidc.verifyIdToken({
          idToken: tokens.id_token,
          discovery,
          clientId: cfg.clientId,
          expectedNonce: tx.nonce,
        });
        const matched = auth.listUsers().find(x => x.username === claims.username);
        if (!matched || matched.disabled) {
          console.error(`site sso callback denied user=${claims.username} reason=unknown-or-disabled`);
          return sendRedirect(res, '/login?sso_err=unknown_user', [clearTx]);
        }
        if (matched.role === 'tech') {
          console.error(`site sso callback denied user=${claims.username} reason=tech-isolated`);
          return sendRedirect(res, '/login?sso_err=tech_not_allowed', [clearTx]);
        }
        if (!ssoOidc.isUserEnabled(matched.username, cfg)) {
          console.error(`site sso callback denied user=${matched.username} reason=account-switch-off`);
          return sendRedirect(res, '/login?sso_err=account_disabled', [clearTx]);
        }
        const { token, user } = auth.issueSession(matched.username);
        console.log(`site sso login ok user=${user.username} role=${user.role}`);
        return sendRedirect(res, safeReturnPath(tx.returnTo || '/'), [
          clearTx,
          cookieHeader(req, token, 30 * 24 * 60 * 60),
          siteCookie(req, user),
        ]);
      } catch (err) {
        console.error(`site sso callback failed error=${plainWords(err?.message)}`);
        return sendRedirect(res, '/login?sso_err=verify_failed', [clearTx]);
      }
    },
    'POST /api/auth/sso/enroll': async req => {
      const user = businessUser(req);
      const cfg = ssoOidc.readConfig();
      if (!ssoOidc.isUserEnabled(user.username, cfg)) throw problem('sso-disabled');
      const body = await readJson(req);
      const origin = publicOrigin(req);
      const returnPath = safeReturnPath(body.returnTo || (user.role === 'agent' ? '/inbox' : '/master/overview'));
      try {
        const ticket = await ssoOidc.requestEnrollTicket({
          username: user.username,
          displayName: user.name || user.username,
          returnTo: `${origin}${returnPath}`,
        }, cfg);
        console.log(`site sso enroll-ticket issued user=${user.username}`);
        return { body: { ok: true, url: ticket.url, expiresInSec: ticket.expiresInSec } };
      } catch (err) {
        console.error(`site sso enroll-ticket failed user=${user.username} error=${plainWords(err?.message)}`);
        return { status: 502, body: { error: 'sso-unavailable', message: '无法连接独立认证服务，请稍后重试或联系运维。' } };
      }
    },
    'GET /api/auth/session': req => {
      const user = authenticate(req);
      if (isTechReq(req)) {
        return { body: { user, site: siteId, techScope: true } };
      }
      // An employee whose request does not name their sub-site — the cookie is gone, or is another account's —
      // gets it again: the page asks this first, so what it asks next goes to the right sub-site.
      const named = user?.role !== 'agent' || cookieValue(req, SITE_COOKIE) === user.site;
      return { body: { user, site: siteId }, headers: named ? {} : { 'Set-Cookie': siteCookie(req, user) } };
    },
    'POST /api/auth/password': async req => {
      const user = signedIn(req, { allowPendingPassword: true });
      const body = await readJson(req);
      const changed = await auth.changePassword(user.id, body.current, body.next, cookieToken(req));
      console.log(`site password changed user=${user.username}`);
      return { body: { user: changed } };
    },
    // The sub-sites and the employees of each, from the accounts: what the supervisor page lists.
    'GET /api/auth/sites': async req => {
      manager(req);
      const sites = new Map();
      for (const account of auth.listUsers()) {
        if (account.role !== 'agent') continue;
        if (!sites.has(account.site)) sites.set(account.site, []);
        sites.get(account.site).push({ username: account.username, name: account.name, disabled: account.disabled });
      }
      // Where the platform makes the sub-sites: the state of each, as the provisioner tells it — when it answers.
      const made = workspaces ? await workspaces.list().catch(() => null) : null;
      const state = site => (made ? { state: made.sites.find(entry => entry.id === site)?.state || 'missing' } : {});
      return { body: { sites: [...sites].sort(([a], [b]) => (a < b ? -1 : 1)).map(([site, employees]) => ({ site, employees, ...state(site) })), ...(workspaces ? { provisioned: true } : {}) } };
    },
    // Quota-bounded multi-OpenWA container slot management (1 WhatsApp number per isolated OpenWA container).
    // Only master holds provisioner credentials; agents may only inspect/create/release slots for their own site.
    'GET /api/auth/wa-slots': async req => {
      const actor = signedIn(req);
      const quotaCfg = openwaSlots.readQuotaConfig(dir);
      const readSiteAccountSlots = async targetSite => {
        if (usePgLiveDocs) {
          try {
            await pgBridge.ensureReady();
            return await require('./v3-pg/pg-wa-store.cjs').listSiteAccountsFromPg(pgBridge.pools, targetSite);
          } catch {
            return [];
          }
        }
        const waFile = path.join(dir, `wa-${targetSite}.db`);
        if (!fs.existsSync(waFile)) return [];
        let wdb = null;
        try {
          wdb = new DatabaseSync(waFile, { readOnly: true });
          wdb.exec('PRAGMA busy_timeout = 3000');
          const cols = wdb.prepare('PRAGMA table_info(account)').all().map(c => c.name);
          const hasSlot = cols.includes('slot');
          const rows = wdb.prepare(hasSlot ? 'SELECT id, session, slot FROM account ORDER BY at, id' : 'SELECT id, session FROM account ORDER BY at, id').all();
          return rows.map(r => ({ id: r.id, session: r.session, slot: openwaSlots.normalizeSlot(r.slot) || openwaSlots.PRIMARY_SLOT }));
        } catch {
          return [];
        } finally {
          try { wdb?.close(); } catch {}
        }
      };
      const buildSiteView = async (targetSite, wsEntry, roomInfo) => {
        const accs = await readSiteAccountSlots(targetSite);
        const accsBySlot = new Map();
        for (const a of accs) {
          if (!accsBySlot.has(a.slot)) accsBySlot.set(a.slot, []);
          accsBySlot.get(a.slot).push(a.id);
        }
        const wsSlotsMap = new Map((Array.isArray(wsEntry?.slots) ? wsEntry.slots : []).map(s => [s.slot, s]));
        const slotSet = new Set([openwaSlots.PRIMARY_SLOT]);
        for (const s of wsSlotsMap.keys()) slotSet.add(s);
        for (const s of openwaSlots.discoverSlotEnvFiles(dir, targetSite)) slotSet.add(s);
        for (const s of accsBySlot.keys()) slotSet.add(s);
        const maxSlots = openwaSlots.effectiveMaxSlots(quotaCfg, targetSite);
        const slots = [...slotSet].sort(openwaSlots.compareSlots).map(slot => {
          const wsSlot = wsSlotsMap.get(slot) || null;
          const n = openwaSlots.slotNames(targetSite, slot);
          const envReady = wsSlot ? Boolean(wsSlot.envReady) : fs.existsSync(path.join(dir, n.settings));
          const accountIds = accsBySlot.get(slot) || [];
          const state = wsSlot?.state || (envReady ? 'ready' : 'missing');
          const primary = openwaSlots.isPrimarySlot(slot);
          return {
            slot,
            slotNum: openwaSlots.slotNumber(slot),
            primary,
            container: n.openwa,
            state,
            health: wsSlot?.health || '',
            envReady,
            ...(wsSlot?.reason ? { reason: wsSlot.reason } : {}),
            accountCount: accountIds.length,
            accountIds,
            occupied: accountIds.length > 0,
            shared: accountIds.length > 1,
            removable: !primary && accountIds.length === 0 && !['starting', 'stopping', 'removing'].includes(state),
          };
        });
        const existingCount = slots.filter(s => s.primary || s.state !== 'missing' || s.envReady).length;
        const canCreate = Boolean(workspaces) && existingCount < maxSlots && (!roomInfo || roomInfo.canStartSlot !== false);
        return {
          siteId: targetSite,
          workspaceState: wsEntry?.state || null,
          maxSlots,
          isCustomQuota: Object.hasOwn(quotaCfg.sites, targetSite),
          usedSlots: existingCount,
          accountCount: accs.length,
          canCreate,
          slots,
        };
      };

      if (actor.role === 'agent') {
        const targetSite = actor.site;
        if (!SITE_ID.test(targetSite || '')) throw problem('forbidden');
        const ws = workspaces && typeof workspaces.listSlots === 'function'
          ? await workspaces.listSlots(targetSite).catch(() => null)
          : null;
        const view = await buildSiteView(targetSite, ws, ws?.room || null);
        return {
          body: {
            provisioned: Boolean(workspaces),
            defaultMaxSlots: quotaCfg.defaultMaxSlots,
            ...view,
            room: ws?.room || null,
          },
        };
      }

      if (!['supervisor', 'admin', 'tech'].includes(actor.role)) throw problem('forbidden');
      const wsAll = workspaces && typeof workspaces.listSlots === 'function'
        ? await workspaces.listSlots().catch(() => null)
        : null;
      const wsBySite = new Map((wsAll?.sites || []).map(x => [x.id, x]));
      const agentSites = new Map();
      for (const account of auth.listUsers()) {
        if (account.role !== 'agent' || !SITE_ID.test(account.site || '')) continue;
        if (!agentSites.has(account.site)) agentSites.set(account.site, []);
        agentSites.get(account.site).push({ username: account.username, name: account.name, disabled: Boolean(account.disabled) });
      }
      for (const sid of wsBySite.keys()) if (SITE_ID.test(sid) && !agentSites.has(sid)) agentSites.set(sid, []);
      const sites = await Promise.all([...agentSites.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(async ([sid, employees]) => ({
        ...(await buildSiteView(sid, wsBySite.get(sid) || null, wsAll?.room || null)),
        disabled: employees.length > 0 && employees.every(e => e.disabled),
        ...(actor.role === 'tech' ? {} : { employees }),
      })));
      return {
        body: {
          provisioned: Boolean(workspaces),
          defaultMaxSlots: quotaCfg.defaultMaxSlots,
          quotaVersion: quotaCfg.version,
          updatedAt: quotaCfg.updatedAt,
          updatedBy: quotaCfg.updatedBy,
          room: wsAll?.room || null,
          sites,
        },
      };
    },
    'POST /api/auth/wa-slots': async req => {
      const actor = signedIn(req);
      const body = await readJson(req);
      let targetSite = '';
      if (actor.role === 'agent') {
        targetSite = actor.site;
        if (body?.siteId && String(body.siteId).trim() !== targetSite) throw problem('forbidden');
      } else if (['supervisor', 'admin', 'tech'].includes(actor.role)) {
        targetSite = String(body?.siteId || '').trim();
      } else {
        throw problem('forbidden');
      }
      if (!SITE_ID.test(targetSite) || RESERVED.includes(targetSite)) throw problem('invalid-request');
      if (!workspaces || typeof workspaces.createSlot !== 'function') throw problem('workspace-unavailable');
      const requestedSlot = body?.slot !== undefined && body.slot !== null && body.slot !== ''
        ? openwaSlots.normalizeSlot(body.slot)
        : '';
      if (body?.slot !== undefined && body.slot !== null && body.slot !== '' && (!requestedSlot || openwaSlots.isPrimarySlot(requestedSlot))) {
        throw problem('invalid-request');
      }
      const quotaCfg = openwaSlots.readQuotaConfig(dir);
      const maxSlots = openwaSlots.effectiveMaxSlots(quotaCfg, targetSite);
      const current = typeof workspaces.listSlots === 'function'
        ? await workspaces.listSlots(targetSite).catch(() => null)
        : null;
      const existingSlots = new Set([openwaSlots.PRIMARY_SLOT]);
      for (const s of (current?.slots || [])) {
        if (s.primary || s.state !== 'missing' || s.envReady) existingSlots.add(s.slot);
      }
      for (const s of openwaSlots.discoverSlotEnvFiles(dir, targetSite)) existingSlots.add(s);
      if (existingSlots.size >= maxSlots) {
        throw problem('slot-quota-reached', { maxSlots, usedSlots: existingSlots.size });
      }
      const created = await workspaces.createSlot(targetSite, requestedSlot);
      console.log(`site wa-slot created by=${actor.username} role=${actor.role} site=${targetSite} slot=${created.slot}`);
      return {
        status: 202,
        body: { ok: true, siteId: targetSite, slot: created.slot, state: created.state || 'starting', maxSlots },
      };
    },
    'POST /api/auth/wa-slots/remove': async req => {
      const actor = signedIn(req);
      const body = await readJson(req);
      const slot = openwaSlots.normalizeSlot(body?.slot);
      if (!slot || openwaSlots.isPrimarySlot(slot)) throw problem('invalid-request');
      let targetSite = '';
      if (actor.role === 'agent') {
        targetSite = actor.site;
        if (body?.siteId && String(body.siteId).trim() !== targetSite) throw problem('forbidden');
      } else if (['supervisor', 'admin', 'tech'].includes(actor.role)) {
        targetSite = String(body?.siteId || '').trim();
      } else {
        throw problem('forbidden');
      }
      if (!SITE_ID.test(targetSite) || RESERVED.includes(targetSite)) throw problem('invalid-request');
      if (!workspaces || typeof workspaces.removeSlot !== 'function') throw problem('workspace-unavailable');
      if (actor.role === 'agent') {
        if (usePgLiveDocs) {
          let count = 0;
          try {
            await pgBridge.ensureReady();
            count = await require('./v3-pg/pg-wa-store.cjs').countSiteSlotAccountsFromPg(pgBridge.pools, targetSite, slot);
          } catch {}
          if (count > 0) throw problem('slot-occupied');
        } else {
          const waFile = path.join(dir, `wa-${targetSite}.db`);
          if (fs.existsSync(waFile)) {
            let wdb = null;
            let count = 0;
            try {
              wdb = new DatabaseSync(waFile, { readOnly: true });
              wdb.exec('PRAGMA busy_timeout = 3000');
              const cols = wdb.prepare('PRAGMA table_info(account)').all().map(c => c.name);
              if (cols.includes('slot')) {
                count = Number(wdb.prepare("SELECT COUNT(*) AS c FROM account WHERE COALESCE(NULLIF(slot, ''), '1') = ?").get(slot)?.c || 0);
              }
            } catch {} finally { try { wdb?.close(); } catch {} }
            if (count > 0) throw problem('slot-occupied');
          }
        }
      }
      const removed = await workspaces.removeSlot(targetSite, slot);
      console.log(`site wa-slot removed by=${actor.username} role=${actor.role} site=${targetSite} slot=${slot}`);
      return {
        body: { ok: true, siteId: targetSite, slot, state: 'removed', signedOut: removed?.signedOut ?? null },
      };
    },
    'PUT /api/auth/wa-slots/quota': async req => {
      const actor = signedIn(req);
      if (!['supervisor', 'admin', 'tech'].includes(actor.role)) throw problem('forbidden');
      const body = await readJson(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw problem('invalid-request');
      let updated;
      try {
        updated = openwaSlots.updateQuotaConfig(dir, body, { by: actor.username });
      } catch (err) {
        throw problem('invalid-request', { message: err?.message || '配额参数无效' });
      }
      console.log(`site wa-slot quota updated by=${actor.username} role=${actor.role} default=${updated.defaultMaxSlots}`);
      return { body: { ok: true, quota: updated } };
    },
    // Lightweight cross-site operations summary for supervisors and administrators (split-compatible, read-only).
    'GET /api/auth/sites/overview': async req => {
      const actor = manager(req);
      const rawTz = new URL(req.url || '/', 'http://localhost').searchParams.get('tzOffset');
      const parsedTz = rawTz !== null && /^-?\d+$/.test(rawTz.trim()) ? Number(rawTz.trim()) : undefined;
      const tzOffset = Number.isFinite(parsedTz) && parsedTz >= -840 && parsedTz <= 840 ? parsedTz : undefined;
      const grouped = new Map();
      for (const account of auth.listUsers()) {
        if (account.role !== 'agent') continue;
        if (!grouped.has(account.site)) grouped.set(account.site, []);
        grouped.get(account.site).push({ username: account.username, name: account.name, disabled: account.disabled });
      }
      const made = workspaces ? await workspaces.list().catch(() => null) : null;
      const sites = await Promise.all([...grouped].sort(([a], [b]) => (a < b ? -1 : 1)).map(async ([id, employees]) => {
        const active = employees.filter(e => !e.disabled);
        const shown = active.length ? active : employees;
        const ws = made ? (made.sites.find(entry => entry.id === id)?.state || 'missing') : null;
        return {
          siteId: id,
          agentName: shown.map(e => e.name + (e.disabled ? '（已停用）' : '')).join('、'),
          employees,
          disabled: active.length === 0,
          ...(ws ? { workspaceState: ws } : {}),
          ...(await readSiteSnapshot(id, tzOffset)),
        };
      }));
      console.log(`site overview read user=${actor.username} sites=${sites.length}`);
      return { body: { sites, ...(workspaces ? { provisioned: true } : {}) } };
    },
    // Cross-site read-only customer directory & duplicate-phone collision radar for supervisors and administrators.
    'GET /api/auth/sites/customers': async req => {
      const actor = manager(req);
      const rawTz = new URL(req.url || '/', 'http://localhost').searchParams.get('tzOffset');
      const parsedTz = rawTz !== null && /^-?\d+$/.test(rawTz.trim()) ? Number(rawTz.trim()) : undefined;
      const tzOffset = Number.isFinite(parsedTz) && parsedTz >= -840 && parsedTz <= 840 ? parsedTz : undefined;
      const directory = await readAllSiteCustomers(tzOffset);
      console.log(`site customers read user=${actor.username} customers=${directory.totalCustomers} collisions=${directory.collisionPhones}`);
      return { body: directory };
    },
    // Read-only direct inspection of any sub-site DB (including stopped/archived workspaces) from master.
    'GET /api/auth/sites/data': async req => {
      const actor = manager(req);
      const url = new URL(req.url || '/', 'http://localhost');
      const targetSite = url.searchParams.get('site') || '';
      if (!SITE_ID.test(targetSite) || RESERVED.includes(targetSite)) throw problem('invalid-request');
      const asked = url.searchParams.get('fields');
      const fields = asked === null ? null : asked.split(',');
      if (fields && (fields.length > 20 || !fields.every(field => FIELD.test(field)))) throw problem('invalid-request');
      console.log(`site data read user=${actor.username} role=${actor.role} site=${targetSite} fields=${fields ? fields.join(',') : 'all'}`);
      return { body: await readSubsiteDocReadOnly(targetSite, fields) };
    },
    // Read-only cached media reader on master for archived/stopped sub-sites (/data/wa-media-<site>).
    'GET /api/auth/sites/media': (req, res) => {
      manager(req);
      const url = new URL(req.url || '/', 'http://localhost');
      const targetSite = url.searchParams.get('site') || '';
      const account = url.searchParams.get('account') || '';
      const chat = url.searchParams.get('chat') || '';
      const msgId = url.searchParams.get('id') || '';
      if (!SITE_ID.test(targetSite) || RESERVED.includes(targetSite) || !account || !chat || !msgId) throw problem('invalid-request');
      const key = crypto.createHash('sha256').update(`${account}\n${chat}\n${msgId}`).digest('hex');
      const mdir = path.join(dir, `wa-media-${targetSite}`);
      let note, bytes;
      try {
        note = JSON.parse(fs.readFileSync(path.join(mdir, key + '.json'), 'utf8'));
        bytes = fs.readFileSync(path.join(mdir, key + '.bin'));
      } catch {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS });
        res.end(JSON.stringify({ error: 'media-unavailable' }));
        return SENT;
      }
      const { mediaKind } = require('./openwa-link.cjs');
      const kind = mediaKind(bytes, note.mime);
      const shown = Boolean(kind) && url.searchParams.get('download') !== '1';
      const name = note.name || (kind ? 'whatsapp.' + MEDIA_FILE[kind] : 'whatsapp-file');
      res.writeHead(200, {
        'Content-Type': shown ? kind : 'application/octet-stream',
        'Content-Length': bytes.length,
        'Content-Disposition': shown ? 'inline' : `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "sandbox; default-src 'none'",
        'Cache-Control': 'private, max-age=31536000, immutable',
      });
      res.end(bytes);
      return SENT;
    },
    // OpenWA upstream & patch version tracker (tech ops & admin only; shared 6h cache + 15s refresh cooldown).
    'GET /api/auth/openwa-monitor': async req => {
      techOperator(req);
      const wantRefresh = new URL(req.url, 'http://localhost').searchParams.get('refresh') === '1';
      const cacheFile = path.join(dir, 'openwa-upstream-cache.json');
      const nowMs = currentTime();
      const force = wantRefresh && (nowMs - openwaLastOkRefreshAt >= OPENWA_REFRESH_COOLDOWN_MS);
      const key = force ? 'force' : 'cached';
      let job = openwaMonitorInflight.get(key);
      if (!job) {
        job = checkOpenwaUpstream({
          cacheFile,
          force,
          token: process.env.WA_SCRM_GITHUB_TOKEN || process.env.GITHUB_TOKEN || '',
          openwaImage: process.env.WA_SCRM_OPENWA_IMAGE || readOpenwaManifest().patchedImage,
          fetchImpl: openwaFetch || globalThis.fetch,
          now: currentTime,
        }).then(result => {
          if (force && result && result.ok) openwaLastOkRefreshAt = currentTime();
          return result;
        }).finally(() => {
          openwaMonitorInflight.delete(key);
        });
        openwaMonitorInflight.set(key, job);
      }
      const result = await job;
      return { body: result };
    },
    'GET /api/auth/users': async req => {
      manager(req);
      const users = auth.listUsers();
      const siteLinks = typeof auth.listSiteLinks === 'function' ? auth.listSiteLinks() : [];
      const siteSet = new Set();
      for (const u of users) {
        if (u.site && SITE_ID.test(u.site) && !RESERVED.includes(u.site) && u.site !== 'master') siteSet.add(u.site);
        for (const s of (u.extraSites || [])) if (SITE_ID.test(s) && !RESERVED.includes(s) && s !== 'master') siteSet.add(s);
      }
      for (const [sa, sb] of siteLinks) {
        if (SITE_ID.test(sa) && !RESERVED.includes(sa) && sa !== 'master') siteSet.add(sa);
        if (SITE_ID.test(sb) && !RESERVED.includes(sb) && sb !== 'master') siteSet.add(sb);
      }
      if (workspaces) {
        try {
          const wsList = await workspaces.list();
          for (const ws of (wsList?.sites || [])) {
            if (ws?.id && SITE_ID.test(ws.id) && !RESERVED.includes(ws.id) && ws.id !== 'master') siteSet.add(ws.id);
          }
        } catch {}
      }
      return {
        body: {
          users: users.map(({ username, name, role, site, extraSites, sites, mustChangePassword, disabled }) => ({
            username,
            name,
            role,
            site,
            extraSites: extraSites || [],
            sites: sites || (site ? [site] : []),
            mustChangePassword,
            disabled,
          })),
          availableSites: [...siteSet].sort(),
          siteLinks,
        },
      };
    },
    'POST /api/auth/users/sites': async req => {
      const actor = manager(req), body = await readJson(req);
      const target = managed(actor, body.username);
      if (target.role !== 'agent') throw problem('invalid-role');
      const rawList = Array.isArray(body.extraSites)
        ? body.extraSites
        : (Array.isArray(body.sites) ? body.sites : null);
      if (!rawList) throw problem('invalid-request');
      const knownSites = new Set();
      for (const u of auth.listUsers()) {
        if (u.site) knownSites.add(String(u.site).trim().toLowerCase());
      }
      if (workspaces) {
        try {
          const wsList = await workspaces.list();
          for (const ws of (wsList?.sites || [])) {
            if (ws?.id) knownSites.add(String(ws.id).trim().toLowerCase());
          }
        } catch {}
      }
      try {
        for (const f of fs.readdirSync(dir)) {
          const m = /^(?:site|wa|openwa)-([a-z0-9][a-z0-9-]*)(?:\.db|\.env)$/.exec(f);
          if (m && m[1] && !RESERVED.includes(m[1]) && m[1] !== 'master') knownSites.add(m[1]);
        }
      } catch {}
      const primary = String(target.site || '').trim().toLowerCase();
      const validated = [];
      for (const raw of rawList) {
        const slug = String(raw || '').trim().toLowerCase();
        if (!slug || slug === primary) continue;
        if (!SITE_ID.test(slug) || RESERVED.includes(slug) || slug === 'master') throw problem('invalid-request');
        if (knownSites.size > 0 && !knownSites.has(slug)) throw problem('unknown-site');
        if (!validated.includes(slug)) validated.push(slug);
      }
      const beforeUsers = auth.listUsers();
      const beforeComp = new Set(userAllowedSites(target));
      const updated = auth.setUserSites(target.username, validated);
      const afterComp = new Set(userAllowedSites(updated));
      if (pgBridge?.invalidateGrantCache) {
        const affectedSites = new Set([...beforeComp, ...afterComp]);
        for (const u of beforeUsers) {
          if (u.role === 'agent' && (u.username === updated.username || affectedSites.has(String(u.site || '').toLowerCase()))) {
            pgBridge.invalidateGrantCache(u.username);
          }
        }
      }
      overviewCache.clear();
      customersCache.clear();
      const siteLinks = typeof auth.listSiteLinks === 'function' ? auth.listSiteLinks() : [];
      console.log(`site user sites updated by=${actor.username} user=${updated.username} primary=${updated.site || '-'} extra=${(updated.extraSites || []).join(',') || '-'}`);
      return {
        body: {
          ok: true,
          user: {
            ...brief(updated),
            site: updated.site,
            extraSites: updated.extraSites || [],
            sites: updated.sites || [],
          },
          siteLinks,
        },
      };
    },
    'POST /api/auth/users': async req => {
      const actor = manager(req), body = await readJson(req);
      if (typeof body.username !== 'string' || typeof body.name !== 'string') throw problem('invalid-request');
      // A supervisor or tech ops account (admin only) — or, where the platform makes sub-sites, an employee's.
      const isOpsOrSup = body.role === 'supervisor' || body.role === 'tech';
      if (!isOpsOrSup && !(body.role === 'agent' && workspaces)) throw problem('invalid-role');
      if (isOpsOrSup && actor.role !== 'admin') throw problem('forbidden');
      if (body.name.trim().length > NAME_MAX) throw problem('invalid-name');
      if (body.password !== undefined && typeof body.password !== 'string') throw problem('invalid-password');
      // A password that is given is the account's own. Without one a temporary password is made, which its
      // owner has to change at the first sign-in; it goes back in this answer and is kept nowhere.
      const given = Boolean(body.password);
      const site = body.role === 'agent' ? await newWorkspace(actor, body, given) : null;
      const { user, password } = await auth.createUser({ username: body.username, name: body.name, role: body.role, site, password: given ? body.password : undefined, mustChange: !given });
      if (pgBridge?.configured) {
        await pgBridge.syncAuthUserToPg({ username: user.username, name: user.name, role: user.role, site: user.site, mustChange: user.mustChangePassword, disabled: false, actor });
      }
      console.log(`site account created by=${actor.username} user=${user.username} role=${user.role}`);
      return { body: { user: brief(user), ...(given ? {} : { password }) } };
    },
    'POST /api/auth/users/reset': async req => {
      const actor = manager(req), target = managed(actor, (await readJson(req)).username);
      const { password } = await auth.resetPassword(target.username);
      console.log(`site account reset by=${actor.username} user=${target.username}`);
      return { body: { user: brief(target), password } };
    },
    'POST /api/auth/users/disable': async req => {
      const actor = manager(req), target = managed(actor, (await readJson(req)).username);
      auth.setDisabled(target.username, true);
      if (pgBridge?.configured) {
        await pgBridge.syncAuthUserToPg({ username: target.username, name: target.name, role: target.role, site: target.site, disabled: true, actor });
      }
      overviewCache.clear();
      customersCache.clear();
      console.log(`site account disabled by=${actor.username} user=${target.username}`);
      return { body: { ok: true, ...(await workspaceOff(actor, target)) } };
    },
    'POST /api/auth/users/enable': async req => {
      const actor = manager(req), target = managed(actor, (await readJson(req)).username);
      const workspace = await workspaceOn(actor, target);
      auth.setDisabled(target.username, false);
      if (pgBridge?.configured) {
        await pgBridge.syncAuthUserToPg({ username: target.username, name: target.name, role: target.role, site: target.site, disabled: false, actor });
      }
      overviewCache.clear();
      customersCache.clear();
      console.log(`site account enabled by=${actor.username} user=${target.username}`);
      return { body: { ok: true, ...workspace } };
    },
    // Atomic handover of an account to a successor while keeping the sub-site and its WhatsApp container intact.
    'POST /api/auth/users/handover': async req => {
      const actor = manager(req), body = await readJson(req);
      const target = managed(actor, body.username);
      if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > NAME_MAX) throw problem('invalid-name');
      if (body.newUsername !== undefined && typeof body.newUsername !== 'string') throw problem('invalid-request');
      if (body.password !== undefined && typeof body.password !== 'string') throw problem('invalid-password');
      const nextLogin = body.newUsername !== undefined && body.newUsername.trim() ? body.newUsername.trim().toLowerCase() : target.username;
      if (RESERVED.includes(nextLogin) || nextLogin === siteId) throw problem('invalid-username');
      if (target.role === 'agent' && nextLogin !== target.username && auth.listUsers().some(u => u.site === nextLogin && u.site !== target.site)) throw problem('username-taken');
      const workspace = target.role === 'agent' && target.disabled ? await workspaceOn(actor, target) : {};
      const result = await auth.handoverUser(target.username, { name: body.name, newUsername: body.newUsername, password: body.password });
      if (pgBridge?.configured) {
        await pgBridge.syncAuthUserToPg({ username: result.user.username, name: result.user.name, role: result.user.role, site: result.user.site, disabled: false, actor });
      }
      overviewCache.clear();
      customersCache.clear();
      console.log(`site account handover by=${actor.username} from=${result.oldUsername} to=${result.user.username} site=${result.user.site || '-'}`);
      return { body: { user: { ...brief(result.user), site: result.user.site }, password: result.password, ...workspace } };
    },
    // Team public assets stored exclusively in site-master.db (or PG 'master' workspace): readable by every signed-in user, writable by managers only.
    'GET /api/site/shared': async (req, res) => {
      signedIn(req);
      const doc = await readSharedDoc(SHARED_KEYS);
      const etag = `"shared-v${doc.version}"`;
      if (String(req.headers['if-none-match'] || '').split(',').some(t => t.trim().replace(/^W\//, '') === etag)) {
        res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache', ...SEC_HEADERS });
        res.end();
        return SENT;
      }
      const sp = doc.data.sharedPersonas && typeof doc.data.sharedPersonas === 'object' ? doc.data.sharedPersonas : null;
      const sharedPersonas = Array.isArray(sp?.list) ? sp.list : [];
      const sharedDefaultPersona = sharedPersonas.some(p => p.id === sp?.defaultId) ? sp.defaultId : (sharedPersonas[0]?.id || '');
      return {
        headers: { ETag: etag },
        body: {
          version: doc.version,
          priceList: doc.data.sharedPriceList || null,
          quickReplies: Array.isArray(doc.data.sharedQuickReplies) ? doc.data.sharedQuickReplies : [],
          tagGroups: Array.isArray(doc.data.sharedTagGroups) ? doc.data.sharedTagGroups : [],
          personas: sharedPersonas,
          defaultPersona: sharedDefaultPersona,
          aiConfig: doc.data.sharedAiConfig ? normalizeSharedAiConfig(doc.data.sharedAiConfig) : null,
        },
      };
    },
    // Tech Ops Console endpoints (tech & admin only; strictly zero customer PII, phone numbers, or chat content).
    'GET /api/site/tech/overview': async req => {
      const actor = techOperator(req);
      const t = currentTime();
      const doc = await readSharedDoc(['sharedAiConfig', 'sharedPersonas']);
      const sp = doc.data.sharedPersonas && typeof doc.data.sharedPersonas === 'object' ? doc.data.sharedPersonas : null;
      const sharedPersonas = Array.isArray(sp?.list) ? sp.list : [];
      const sharedDefaultPersona = sharedPersonas.some(p => p.id === sp?.defaultId) ? sp.defaultId : (sharedPersonas[0]?.id || '');
      const aiConfig = normalizeSharedAiConfig(doc.data.sharedAiConfig);
      const textCfg = aiRelay.loadConfig(), voiceCfg = aiRelay.loadVoiceConfig();

      const grouped = new Map();
      for (const account of auth.listUsers()) {
        if (account.role !== 'agent') continue;
        if (!grouped.has(account.site)) grouped.set(account.site, []);
        grouped.get(account.site).push({ disabled: account.disabled });
      }
      const [made, madeSlots] = await Promise.all([
        workspaces ? workspaces.list().catch(() => null) : Promise.resolve(null),
        workspaces && typeof workspaces.listSlots === 'function' ? workspaces.listSlots().catch(() => null) : Promise.resolve(null),
      ]);
      const quotaCfgAll = openwaSlots.readQuotaConfig(dir);
      const proxyCfgAll = openwaProxy.readConfig(dir);
      const fileSize = fp => { try { return fs.statSync(fp).size; } catch { return 0; } };

      const totals = Object.fromEntries(SHARED_AI_CAPS.map(id => [id, { calls: 0, inputChars: 0, outputChars: 0 }]));
      let totalCalls = 0, totalInputChars = 0, totalOutputChars = 0, recentCount = 0, recentOk = 0;
      const usageBySite = [];
      const opsSites = [];

      for (const [id, emps] of [...grouped].sort(([a], [b]) => (a < b ? -1 : 1))) {
        if (!SITE_ID.test(id)) continue;
        const disabled = emps.every(e => e.disabled);
        const siteFile = path.join(dir, `site-${id}.db`);
        const waFile = path.join(dir, `wa-${id}.db`);
        const ws = made ? (made.sites.find(entry => entry.id === id)?.state || 'missing') : null;

        // 1. Aggregate numeric-only AI usage counters from doc.key = 'ai' (zero customer/message data read).
        const siteCaps = Object.fromEntries(SHARED_AI_CAPS.map(c => [c, { calls: 0, inputChars: 0, outputChars: 0 }]));
        let sCalls = 0, sIn = 0, sOut = 0;
        let aiParsed = null;
        if (usePgLiveDocs) {
          try {
            const pgAi = await pgBridge.readSystemDoc(id, ['ai'], { autoCreate: false });
            if (pgAi?.data?.ai && typeof pgAi.data.ai === 'object') aiParsed = pgAi.data.ai;
          } catch {}
        } else if (fs.existsSync(siteFile)) {
          let sdb = null;
          try {
            sdb = new DatabaseSync(siteFile, { readOnly: true });
            sdb.exec('PRAGMA busy_timeout = 5000');
            const aiRow = sdb.prepare("SELECT json FROM doc WHERE key = 'ai'").get();
            if (aiRow?.json) aiParsed = JSON.parse(aiRow.json);
          } catch {} finally { try { sdb?.close(); } catch {} }
        }
        if (aiParsed) {
          const parsed = aiParsed;
          if (parsed?.totals && typeof parsed.totals === 'object') {
            for (const cap of SHARED_AI_CAPS) {
              const rec = parsed.totals[cap];
              if (!rec || typeof rec !== 'object') continue;
              const c = Math.max(0, Number(rec.calls) || 0);
              const ic = Math.max(0, Number(rec.inputChars) || 0);
              const oc = Math.max(0, Number(rec.outputChars) || 0);
              siteCaps[cap] = { calls: c, inputChars: ic, outputChars: oc };
              totals[cap].calls += c;
              totals[cap].inputChars += ic;
              totals[cap].outputChars += oc;
              sCalls += c; sIn += ic; sOut += oc;
              totalCalls += c; totalInputChars += ic; totalOutputChars += oc;
            }
          }
          if (Array.isArray(parsed?.usage)) {
            for (const u of parsed.usage) {
              if (!u || typeof u !== 'object') continue;
              recentCount += 1;
              if (u.ok) recentOk += 1;
            }
          }
        }
        usageBySite.push({ siteId: id, disabled, calls: sCalls, inputChars: sIn, outputChars: sOut, byCapability: siteCaps });

        // 2. Numeric-only OpenWA & deep-history backfill telemetry (live OpenWA /api/sessions probe + PG/SQLite WA stats; zero JIDs / phone numbers).
        let waStatus = 'unlinked', accountCount = 0, onlineAccounts = 0, totalChats = 0, importedChats = 0, deepSyncedChats = 0, seenMessages = 0, eventCount = 0;
        let activeAccounts = [];
        if (usePgLiveDocs) {
          try {
            await pgBridge.ensureReady();
            const tel = await require('./v3-pg/pg-wa-store.cjs').readSiteWaTechTelemetryFromPg(pgBridge.pools, id);
            if (tel) {
              activeAccounts = tel.activeAccounts;
              accountCount = tel.accountCount;
              totalChats = tel.totalChats;
              importedChats = tel.importedChats;
              deepSyncedChats = tel.deepSyncedChats;
              seenMessages = tel.seenMessages;
              eventCount = tel.eventCount;
            }
          } catch {}
        } else if (fs.existsSync(waFile)) {
          let wdb = null;
          try {
            wdb = new DatabaseSync(waFile, { readOnly: true });
            wdb.exec('PRAGMA busy_timeout = 5000');
            const accCols = wdb.prepare('PRAGMA table_info(account)').all().map(c => c.name);
            const hasSlotCol = accCols.includes('slot');
            activeAccounts = wdb.prepare(hasSlotCol ? 'SELECT id, session, slot FROM account' : 'SELECT id, session FROM account').all().map(r => ({
              id: r.id,
              session: r.session,
              slot: openwaSlots.normalizeSlot(r.slot) || openwaSlots.PRIMARY_SLOT,
            }));
            accountCount = activeAccounts.length;
            const cols = wdb.prepare('PRAGMA table_info(chat)').all().map(c => c.name);
            const hasDeep = cols.includes('deep_synced');
            const chatStats = wdb.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN imported = 1 THEN 1 ELSE 0 END), 0) AS imp${hasDeep ? ', COALESCE(SUM(CASE WHEN deep_synced >= 3 THEN 1 ELSE 0 END), 0) AS deep' : ', 0 AS deep'} FROM chat`).get();
            totalChats = Number(chatStats?.total) || 0;
            importedChats = Number(chatStats?.imp) || 0;
            deepSyncedChats = Number(chatStats?.deep) || 0;
            seenMessages = Number(wdb.prepare('SELECT COUNT(*) AS c FROM seen_message').get()?.c) || 0;
            eventCount = Number(wdb.prepare('SELECT COUNT(*) AS c FROM event').get()?.c) || 0;
          } catch {} finally { try { wdb?.close(); } catch {} }
        }
        const wsSlotEntry = madeSlots?.sites?.find(x => x.id === id) || null;
        const slotSet = new Set([openwaSlots.PRIMARY_SLOT]);
        for (const s of (wsSlotEntry?.slots || [])) slotSet.add(s.slot);
        for (const s of openwaSlots.discoverSlotEnvFiles(dir, id)) slotSet.add(s);
        for (const a of activeAccounts) slotSet.add(a.slot);
        const slotList = [...slotSet].sort(openwaSlots.compareSlots).map(slot => {
          const wsInfo = wsSlotEntry?.slots?.find(x => x.slot === slot) || null;
          const pKey = openwaSlots.makeProxyKey(id, slot);
          const rec = pKey ? (proxyCfgAll.sites[pKey] || null) : null;
          const rt = openwaProxy.readRuntimeState(dir, id, slot);
          return {
            slot,
            slotNum: openwaSlots.slotNumber(slot),
            primary: openwaSlots.isPrimarySlot(slot),
            state: wsInfo?.state || (fs.existsSync(path.join(dir, openwaSlots.slotNames(id, slot).settings)) ? 'ready' : 'missing'),
            accountCount: activeAccounts.filter(a => a.slot === slot).length,
            proxy: rec ? {
              enabled: Boolean(rec.enabled),
              forceDirect: Boolean(rec.forceDirect),
              protocol: rec.protocol,
              activeMode: rt?.activeMode || (rec.enabled && !rec.forceDirect ? 'proxy' : 'direct'),
              egressIp: rt?.egressIp || null,
            } : null,
          };
        });
        const activeSlotCount = slotList.filter(s => s.primary || s.state !== 'missing').length;
        const pRec = proxyCfgAll.sites[id] || null;
        const pRt = openwaProxy.readRuntimeState(dir, id);
        const proxySummary = pRec ? {
          enabled: Boolean(pRec.enabled),
          forceDirect: Boolean(pRec.forceDirect),
          protocol: pRec.protocol,
          host: pRec.host,
          port: pRec.port,
          activeMode: pRt?.activeMode || (pRec.enabled && !pRec.forceDirect ? 'proxy' : 'direct'),
          healthy: pRt?.healthy ?? null,
          egressIp: pRt?.egressIp || null,
          lastLatencyMs: pRt?.lastLatencyMs ?? null,
          fallbackSince: pRt?.fallbackSince || null,
          lastError: pRt?.lastError || null,
        } : null;
        opsSites.push({
          siteId: id,
          disabled,
          ...(ws ? { workspaceState: ws } : {}),
          waStatus,
          accountCount,
          onlineAccounts,
          slotCount: activeSlotCount,
          maxSlots: openwaSlots.effectiveMaxSlots(quotaCfgAll, id),
          slots: slotList,
          totalChats,
          importedChats,
          deepSyncedChats,
          seenMessages,
          eventCount,
          siteDbBytes: fileSize(siteFile),
          waDbBytes: fileSize(waFile),
          proxy: proxySummary,
          _activeAccounts: activeAccounts,
          _waFile: waFile,
        });
      }

      // Probe live OpenWA session status in parallel for all sites with bound accounts (avoids stale/out-of-order webhook retries).
      const mapLiveSession = st => {
        const s = String(st || '').toLowerCase();
        if (s === 'ready' || s === 'working' || s === 'authenticated') return 'online';
        if (['qr_ready', 'scan_qr_code', 'starting', 'initializing', 'created', 'authenticating'].includes(s)) return 'scan';
        return 'reconnect';
      };
      const readEnvKV = file => {
        try {
          const out = {};
          for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            const eq = trimmed.indexOf('=');
            if (eq > 0) out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
          }
          return out;
        } catch { return null; }
      };
      await Promise.all(opsSites.map(async entry => {
        const accs = entry._activeAccounts;
        const waFile = entry._waFile;
        delete entry._activeAccounts;
        delete entry._waFile;
        if (!accs.length) return;

        let states = null;
        if (!entry.disabled && (!entry.workspaceState || entry.workspaceState === 'ready')) {
          const accSlots = [...new Set(accs.map(a => a.slot || openwaSlots.PRIMARY_SLOT))];
          const bySlotSessions = new Map();
          await Promise.all(accSlots.map(async slot => {
            const sn = openwaSlots.slotNames(entry.siteId, slot);
            const env = sn ? readEnvKV(path.join(dir, sn.settings)) : null;
            if (!env?.OPENWA_BASE_URL || !env?.OPENWA_API_KEY) return;
            try {
              const res = await fetch(`${env.OPENWA_BASE_URL.replace(/\/$/, '')}/api/sessions`, {
                headers: { 'X-API-Key': env.OPENWA_API_KEY },
                signal: AbortSignal.timeout(2500),
              });
              if (res.ok) {
                const list = await res.json();
                if (Array.isArray(list)) bySlotSessions.set(slot, new Map(list.map(s => [s.id, s])));
              }
            } catch {}
          }));
          if (bySlotSessions.size > 0) {
            states = accs.map(a => {
              const map = bySlotSessions.get(a.slot || openwaSlots.PRIMARY_SLOT);
              return map ? mapLiveSession(map.get(a.session)?.status) : 'reconnect';
            });
          }
        }

        // Fallback to PG16 or local wa-<id>.db events when OpenWA container is stopped or unreachable (e.g. local/unit tests).
        if (!states && usePgLiveDocs) {
          try {
            await pgBridge.ensureReady();
            const stMap = await require('./v3-pg/pg-wa-store.cjs').readSiteAccountEventStatesFromPg(pgBridge.pools, entry.siteId, accs.map(a => a.id));
            states = [];
            for (const a of accs) {
              const info = stMap.get(a.id) || { latest: null, lastMsgSeq: 0 };
              const latest = info.latest;
              const lastMsgSeq = info.lastMsgSeq || 0;
              if (!latest) { states.push(lastMsgSeq > 0 ? 'online' : 'scan'); continue; }
              let st = 'reconnect';
              if (latest.name === 'session.authenticated') st = 'online';
              else if (latest.name === 'session.status') st = mapLiveSession(latest.body?.status);
              if (st === 'reconnect' && lastMsgSeq > latest.seq) st = 'online';
              states.push(st);
            }
          } catch {}
        } else if (!states && fs.existsSync(waFile)) {
          let wdb = null;
          try {
            wdb = new DatabaseSync(waFile, { readOnly: true });
            wdb.exec('PRAGMA busy_timeout = 5000');
            const accStmt = wdb.prepare("SELECT seq, name, body FROM event WHERE account = ? AND name IN ('session.status', 'session.authenticated', 'session.disconnected') ORDER BY seq DESC LIMIT 1");
            const msgStmt = wdb.prepare("SELECT MAX(seq) AS seq FROM event WHERE account = ? AND name IN ('message.received', 'message.sent')");
            states = [];
            for (const a of accs) {
              const latest = accStmt.get(a.id);
              const lastMsgSeq = Number(msgStmt.get(a.id)?.seq) || 0;
              if (!latest) { states.push(lastMsgSeq > 0 ? 'online' : 'scan'); continue; }
              let st = 'reconnect';
              if (latest.name === 'session.authenticated') st = 'online';
              else if (latest.name === 'session.status') {
                try { st = mapLiveSession(JSON.parse(latest.body).status); } catch { st = 'reconnect'; }
              }
              if (st === 'reconnect' && lastMsgSeq > latest.seq) st = 'online';
              states.push(st);
            }
          } catch {} finally { try { wdb?.close(); } catch {} }
        }

        if (Array.isArray(states) && states.length) {
          entry.onlineAccounts = states.filter(s => s === 'online').length;
          if (entry.onlineAccounts === states.length) entry.waStatus = 'online';
          else if (entry.onlineAccounts > 0) entry.waStatus = 'partial';
          else if (states.includes('scan')) entry.waStatus = 'scan';
          else entry.waStatus = 'reconnect';
        }
      }));

      const providerConfig = aiRelay.readProviderSummary(dir);
      const aiSummary = {
        text: providerConfig.text.configured
          ? { configured: true, provider: providerConfig.text.providerName, model: providerConfig.text.model, ...(providerConfig.text.reasoning ? { reasoning: providerConfig.text.reasoning } : {}) }
          : { configured: false, reason: providerConfig.text.reason },
        fallback: providerConfig.fallback?.configured
          ? { configured: true, provider: providerConfig.fallback.providerName, model: providerConfig.fallback.model, ...(providerConfig.fallback.reasoning ? { reasoning: providerConfig.fallback.reasoning } : {}) }
          : { configured: false, enabled: Boolean(providerConfig.fallback?.enabled), reason: providerConfig.fallback?.reason || 'no-fallback-service' },
        circuit: providerConfig.circuit || { open: false, activeChannel: 'primary', retryInMs: 0 },
        voice: providerConfig.voice.configured
          ? { configured: true, provider: providerConfig.voice.providerName, model: providerConfig.voice.model }
          : { configured: false, reason: providerConfig.voice.reason },
      };
      console.log(`site tech overview read user=${actor.username} sites=${opsSites.length}`);
      return {
        body: {
          ai: aiSummary,
          providerConfig,
          sharedVersion: doc.version,
          aiConfig,
          personas: sharedPersonas,
          defaultPersona: sharedDefaultPersona,
          usage: {
            totals,
            totalCalls,
            totalInputChars,
            totalOutputChars,
            recentCount,
            recentOk,
            bySite: usageBySite,
          },
          ops: {
            provisioned: Boolean(workspaces),
            room: made?.room || null,
            openwaRoom: madeSlots?.room || null,
            defaultMaxSlots: quotaCfgAll.defaultMaxSlots,
            sites: opsSites,
          },
          runtime: {
            siteId,
            nodeVersion: process.version,
            uptimeSec: Math.floor(process.uptime()),
            cookieSecure: process.env.WA_SCRM_COOKIE_SECURE === '1',
            tz: process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || '',
            aiTranslationsDbBytes: fileSize(path.join(dir, 'ai-translations.db')),
            deepSyncLimit: process.env.WA_SCRM_OPENWA_DEEP_LIMIT === undefined ? 2000 : Number(process.env.WA_SCRM_OPENWA_DEEP_LIMIT),
            deepSyncPauseMs: process.env.WA_SCRM_OPENWA_DEEP_PAUSE_MS === undefined ? 4500 : Number(process.env.WA_SCRM_OPENWA_DEEP_PAUSE_MS),
          },
          generatedAt: t,
        },
      };
    },
    'PUT /api/site/tech/ai-config': async req => {
      const actor = techOperator(req), body = await readJson(req);
      const rawSet = {};
      if (Object.hasOwn(body, 'aiConfig')) {
        if (!body.aiConfig || typeof body.aiConfig !== 'object' || Array.isArray(body.aiConfig)) throw problem('invalid-request');
        rawSet.sharedAiConfig = { ...body.aiConfig, updatedAt: new Date(currentTime()).toISOString(), updatedBy: actor.username };
      }
      if (Object.hasOwn(body, 'personas')) {
        rawSet.sharedPersonas = { list: body.personas, defaultId: typeof body.defaultPersona === 'string' ? body.defaultPersona : '' };
      }
      if (!Object.keys(rawSet).length) throw problem('invalid-request');
      const cleanSet = validateSharedSet(rawSet);
      const saved = await writeSharedDoc({ baseVersion: body.baseVersion, set: cleanSet, remove: [], by: actor.username, saveId: body.saveId });
      console.log(`site tech ai-config updated by=${actor.username} keys=${Object.keys(cleanSet).join(',')}`);
      const fresh = await readSharedDoc(['sharedAiConfig', 'sharedPersonas']);
      const sp = fresh.data.sharedPersonas && typeof fresh.data.sharedPersonas === 'object' ? fresh.data.sharedPersonas : null;
      const sharedPersonas = Array.isArray(sp?.list) ? sp.list : [];
      const sharedDefaultPersona = sharedPersonas.some(p => p.id === sp?.defaultId) ? sp.defaultId : (sharedPersonas[0]?.id || '');
      return {
        body: {
          version: saved.version,
          aiConfig: normalizeSharedAiConfig(fresh.data.sharedAiConfig),
          personas: sharedPersonas,
          defaultPersona: sharedDefaultPersona,
        },
      };
    },
    'PUT /api/site/tech/provider': async req => {
      const actor = techOperator(req), body = await readJson(req);
      const isReset = body.reset === true;
      let providerConfig;
      try {
        providerConfig = isReset
          ? aiRelay.clearProviderOverride(dir)
          : aiRelay.writeProviderOverride(body, { dataDir: dir, by: actor.username });
      } catch (err) {
        if (err?.status === 400) return { status: 400, body: { error: err.message || 'invalid-request' } };
        throw err;
      }
      console.log(`site tech provider ${isReset ? 'reset' : 'updated'} by=${actor.username} source=${providerConfig.source} text=${providerConfig.text.provider}:${providerConfig.text.model} voice=${providerConfig.voice.provider || 'off'}`);
      return {
        body: {
          providerConfig,
          ai: {
            text: providerConfig.text.configured
              ? { configured: true, provider: providerConfig.text.providerName, model: providerConfig.text.model, ...(providerConfig.text.reasoning ? { reasoning: providerConfig.text.reasoning } : {}) }
              : { configured: false, reason: providerConfig.text.reason },
            voice: providerConfig.voice.configured
              ? { configured: true, provider: providerConfig.voice.providerName, model: providerConfig.voice.model }
              : { configured: false, reason: providerConfig.voice.reason },
          },
        },
      };
    },
    'POST /api/site/tech/provider/test': async req => {
      const actor = techOperator(req), body = await readJson(req);
      let result;
      try {
        result = await aiRelay.testProviderConfig(body, dir);
      } catch (err) {
        if (err?.status === 400) return { status: 400, body: { error: err.message || 'invalid-request' } };
        throw err;
      }
      console.log(`site tech provider test by=${actor.username} ok=${result.ok} textOk=${Boolean(result.text?.ok)} voiceOk=${Boolean(result.voice?.ok)}`);
      return { body: result };
    },
    // Storefront deep-link jump audit log: signed-in agents report masked outcome (created | existing | unregistered).
    'POST /api/site/store-jump': async req => {
      const user = signedIn(req);
      if (user.role !== 'agent' || !user.site) throw problem('forbidden');
      const payload = await readJson(req, 16 * 1024);
      const saved = storeHooks().record({
        siteId: user.site,
        username: user.username,
        event: payload.event,
        outcome: payload.outcome,
        phone: payload.phone,
        orderNumber: payload.orderNumber,
        amount: payload.amount,
        currency: payload.currency,
        store: payload.store,
        source: payload.source,
      });
      console.log(`store jump logged site=${user.site} outcome=${payload.outcome} seq=${saved.seq}`);
      return { body: saved };
    },
    // Tech Ops Console read-only masked audit logs & stats for storefront deep-link jumps.
    'GET /api/site/tech/store-jumps': req => {
      const actor = techOperator(req);
      const store = storeHooks();
      console.log(`site tech store-jumps read user=${actor.username}`);
      return {
        body: {
          logs: store.recentLogs(50),
          stats: store.stats(),
        },
      };
    },
    // Tech Ops Console: decoupled OIDC / Passkey SSO config + per-account opt-in toggles (all OFF by default; tech accounts excluded).
    'GET /api/site/tech/sso': async req => {
      const actor = techOperator(req);
      const cfg = ssoOidc.readConfig();
      const bizUsers = auth.listUsers()
        .filter(u => u.role !== 'tech')
        .sort((a, b) => (a.role === 'agent' ? 0 : 1) - (b.role === 'agent' ? 0 : 1) || a.username.localeCompare(b.username));
      const summary = await ssoOidc.fetchPasskeyCounts(bizUsers.map(u => u.username), cfg);
      const enabledSet = new Set(cfg.enabledUsers);
      console.log(`site tech sso read user=${actor.username}`);
      return {
        body: {
          config: ssoOidc.publicConfigView(cfg),
          idpReachable: summary.reachable,
          accounts: bizUsers.map(u => ({
            username: u.username,
            name: u.name,
            role: u.role,
            site: u.site || null,
            disabled: Boolean(u.disabled),
            ssoEnabled: enabledSet.has(u.username),
            passkeyCount: summary.reachable ? Number(summary.counts[u.username] || 0) : null,
          })),
        },
      };
    },
    'PUT /api/site/tech/sso': async req => {
      const actor = techOperator(req);
      const body = await readJson(req);
      const prevEnabled = new Set(ssoOidc.readConfig().enabledUsers);
      const validBiz = new Set(auth.listUsers().filter(u => u.role !== 'tech').map(u => u.username));
      const next = ssoOidc.updateConfig(body, { by: actor.username, validBusinessUsers: validBiz });
      const callerTok = cookieToken(req);
      let revokedSessions = 0;
      for (const u of next.enabledUsers) {
        if (!prevEnabled.has(u)) {
          revokedSessions += auth.revokeSessions(u, { keepToken: actor.username === u ? callerTok : '' });
        }
      }
      const bizUsers = auth.listUsers()
        .filter(u => u.role !== 'tech')
        .sort((a, b) => (a.role === 'agent' ? 0 : 1) - (b.role === 'agent' ? 0 : 1) || a.username.localeCompare(b.username));
      const summary = await ssoOidc.fetchPasskeyCounts(bizUsers.map(u => u.username), next);
      const enabledSet = new Set(next.enabledUsers);
      console.log(`site tech sso updated by=${actor.username} enabledCount=${next.enabledUsers.length} revokedSessions=${revokedSessions}`);
      return {
        body: {
          config: ssoOidc.publicConfigView(next),
          idpReachable: summary.reachable,
          revokedSessions,
          accounts: bizUsers.map(u => ({
            username: u.username,
            name: u.name,
            role: u.role,
            site: u.site || null,
            disabled: Boolean(u.disabled),
            ssoEnabled: enabledSet.has(u.username),
            passkeyCount: summary.reachable ? Number(summary.counts[u.username] || 0) : null,
          })),
        },
      };
    },
    'POST /api/site/tech/sso/test': async req => {
      const actor = techOperator(req);
      const body = await readJson(req);
      try {
        const result = await ssoOidc.testConnection({
          issuerUrl: body.issuerUrl,
          clientId: body.clientId,
          clientSecret: body.clientSecret,
        });
        console.log(`site tech sso test ok by=${actor.username} rpId=${result.rpId || '-'}`);
        return { body: result };
      } catch (err) {
        console.error(`site tech sso test failed by=${actor.username} error=${plainWords(err?.message)}`);
        return { status: 200, body: { ok: false, error: err?.message || '连接独立认证服务失败' } };
      }
    },
    // Tech Ops Console: per-site & per-slot static residential egress proxy management with automatic failover to datacenter IP.
    // Strictly zero customer PII, phone numbers, or plaintext passwords returned/logged.
    'GET /api/site/tech/proxies': async req => {
      const actor = techOperator(req);
      const q = new URL(req.url || '/', 'http://localhost').searchParams;
      const skipIp = q.get('skipIp') === '1';
      const refreshIp = q.get('refreshIp') === '1';
      const relayPort = Number(process.env.WA_SCRM_EGRESS_PROXY_PORT || openwaProxy.DEFAULT_RELAY_PORT);
      const cfg = openwaProxy.readConfig(dir);
      const [made, madeSlots] = await Promise.all([
        workspaces ? workspaces.list().catch(() => null) : Promise.resolve(null),
        workspaces && typeof workspaces.listSlots === 'function' ? workspaces.listSlots().catch(() => null) : Promise.resolve(null),
      ]);
      const grouped = new Map();
      for (const account of auth.listUsers()) {
        if (account.role !== 'agent' || !SITE_ID.test(account.site || '')) continue;
        if (!grouped.has(account.site)) grouped.set(account.site, []);
        grouped.get(account.site).push({ disabled: Boolean(account.disabled) });
      }
      if (made?.sites) {
        for (const ws of made.sites) {
          if (SITE_ID.test(ws.id || '') && !grouped.has(ws.id)) grouped.set(ws.id, []);
        }
      }
      for (const rawKey of Object.keys(cfg.sites)) {
        const parsed = openwaSlots.parseProxyKey(rawKey);
        if (parsed && SITE_ID.test(parsed.siteId) && !grouped.has(parsed.siteId)) grouped.set(parsed.siteId, []);
      }
      const siteIds = [...grouped.keys()].sort((a, b) => (a < b ? -1 : 1));
      const inspectOneSlot = async (id, slot, disabled, wsState, slotState) => {
        const pKey = openwaSlots.makeProxyKey(id, slot);
        const sn = openwaSlots.slotNames(id, slot);
        const slotPort = openwaProxy.relayPortForSlot(slot, relayPort);
        const rec = cfg.sites[pKey] || null;
        const runtime = openwaProxy.readRuntimeState(dir, id, slot);
        const probeOpenwa = !disabled && (!wsState || wsState === 'ready') && (!slotState || slotState === 'ready');
        const creds = openwaProxy.readSiteOpenwaCreds(dir, id, slot);
        const openwa = probeOpenwa
          ? await openwaProxy.inspectOpenwaSiteProxy({ dir, siteId: id, slot, relayPort, timeoutMs: 2500 }).catch(() => ({ configured: false, reachable: false, hasAdminKey: false, slot, relayPort: slotPort, sessions: [] }))
          : { configured: Boolean(creds.baseUrl), reachable: false, hasAdminKey: Boolean(creds.adminKey), slot, relayPort: slotPort, sessions: [] };
        const hasUnboundActive = Boolean(rec?.enabled && openwa.sessions.some(s => s.active && !s.boundToRelay));
        const hasStaleBoundActive = Boolean((!rec || !rec.enabled) && openwa.sessions.some(s => s.active && s.boundToRelay));
        return {
          siteId: id,
          slot,
          slotNum: openwaSlots.slotNumber(slot),
          primary: openwaSlots.isPrimarySlot(slot),
          proxyKey: pKey,
          container: sn.openwa,
          disabled,
          workspaceState: wsState,
          slotState: slotState || (openwa.configured ? 'ready' : 'missing'),
          relayPort: slotPort,
          relayUrl: openwaProxy.relayUrlForSlot(id, slot, relayPort),
          config: openwaProxy.publicSiteConfig(rec),
          runtime,
          openwa,
          needsReconnect: hasUnboundActive || hasStaleBoundActive,
        };
      };
      const [dcInfo, siteItems] = await Promise.all([
        skipIp ? Promise.resolve({ ip: null, checkedAt: null, cached: false }) : openwaProxy.getDatacenterBaselineIp({ force: refreshIp, timeoutMs: 3500 }).catch(() => ({ ip: null, checkedAt: null, cached: false })),
        Promise.all(siteIds.map(async id => {
          const emps = grouped.get(id) || [];
          const disabled = emps.length > 0 && emps.every(e => e.disabled);
          const wsState = made ? (made.sites.find(x => x.id === id)?.state || 'missing') : null;
          const wsSlotEntry = madeSlots?.sites?.find(x => x.id === id) || null;
          const slotSet = new Set([openwaSlots.PRIMARY_SLOT]);
          for (const s of (wsSlotEntry?.slots || [])) slotSet.add(s.slot);
          for (const s of openwaSlots.discoverSlotEnvFiles(dir, id)) slotSet.add(s);
          for (const rawKey of Object.keys(cfg.sites)) {
            const parsed = openwaSlots.parseProxyKey(rawKey);
            if (parsed && parsed.siteId === id) slotSet.add(parsed.slot);
          }
          const orderedSlots = [...slotSet].sort(openwaSlots.compareSlots);
          const slotItems = await Promise.all(orderedSlots.map(slot => {
            const st = wsSlotEntry?.slots?.find(x => x.slot === slot)?.state || null;
            return inspectOneSlot(id, slot, disabled, wsState, st);
          }));
          const primary = slotItems[0];
          return {
            ...primary,
            slots: slotItems,
          };
        })),
      ]);
      const flatSlots = siteItems.flatMap(s => s.slots || []);
      console.log(`site tech proxies read user=${actor.username} sites=${siteItems.length} slots=${flatSlots.length}`);
      return {
        body: {
          version: cfg.version,
          updatedAt: cfg.updatedAt,
          updatedBy: cfg.updatedBy,
          global: cfg.global,
          relayPort,
          datacenterIp: dcInfo.ip,
          datacenterIpCheckedAt: dcInfo.checkedAt,
          sites: siteItems,
          slots: flatSlots,
        },
      };
    },
    'PUT /api/site/tech/proxies': async req => {
      const actor = techOperator(req);
      const body = await readJson(req);
      const relayPort = Number(process.env.WA_SCRM_EGRESS_PROXY_PORT || openwaProxy.DEFAULT_RELAY_PORT);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw problem('invalid-request');

      let cfg = openwaProxy.readConfig(dir);
      let savedSite = undefined;
      let savedTarget = null;
      let openwaSync = null;

      if (body.global && typeof body.global === 'object' && !Array.isArray(body.global)) {
        cfg = openwaProxy.updateGlobalConfig(dir, body.global, { by: actor.username });
        console.log(`site tech proxy global updated by=${actor.username} interval=${cfg.global.probeIntervalSec}s fail=${cfg.global.failThreshold} recover=${cfg.global.recoverThreshold}`);
      }

      if (body.siteId !== undefined) {
        const target = openwaProxy.resolveTargetKey(String(body.siteId || '').trim(), body.slot);
        if (!target) throw problem('invalid-request');
        savedTarget = target;
        try {
          const updated = openwaProxy.updateSiteConfig(dir, target.siteId, body, { by: actor.username, slot: target.slot });
          cfg = updated.config;
          savedSite = updated.site;
        } catch (err) {
          throw problem(err?.code === 'invalid-proxy' ? 'invalid-proxy' : 'invalid-request', { message: err?.message || '代理配置无效' });
        }
        if (body.syncOpenwa !== false) {
          openwaSync = await openwaProxy.syncOpenwaSiteProxy({
            dir,
            siteId: target.siteId,
            slot: target.slot,
            bindRelay: Boolean(savedSite?.enabled),
            reconnectActive: Boolean(body.reconnectActive),
            relayPort,
          }).catch(err => ({ ok: false, error: openwaProxy.sanitizeErrorText(err?.message) }));
        }
        console.log(`site tech proxy updated by=${actor.username} site=${target.key} state=${!savedSite ? 'removed' : (savedSite.enabled ? (savedSite.forceDirect ? 'force-direct' : 'enabled') : 'disabled')} proto=${savedSite?.protocol || '-'} synced=${openwaSync?.ok ? 'yes' : 'no'}`);
      }

      return {
        body: {
          ok: true,
          version: cfg.version,
          updatedAt: cfg.updatedAt,
          updatedBy: cfg.updatedBy,
          global: cfg.global,
          ...(savedTarget ? { siteId: savedTarget.siteId, slot: savedTarget.slot, proxyKey: savedTarget.key, config: openwaProxy.publicSiteConfig(savedSite), openwaSync } : {}),
        },
      };
    },
    'POST /api/site/tech/proxies/test': async req => {
      const actor = techOperator(req);
      const body = await readJson(req);
      const cfg = openwaProxy.readConfig(dir);
      const timeoutMs = cfg.global.probeTimeoutMs;
      if (body?.mode === 'direct') {
        const res = await openwaProxy.probeTarget(null, {
          probeHost: cfg.global.probeHost,
          probePort: cfg.global.probePort,
          timeoutMs,
          checkIp: body?.checkIp !== false,
        });
        console.log(`site tech proxy test-direct by=${actor.username} ok=${res.ok ? 1 : 0} ms=${res.latencyMs}`);
        return { body: { ...res, mode: 'direct' } };
      }

      const target = body?.siteId ? openwaProxy.resolveTargetKey(String(body.siteId).trim(), body?.slot) : null;
      const saved = target ? cfg.sites[target.key] : null;
      let endpoint;
      try {
        let parsed = null;
        if (typeof body?.proxyUrl === 'string' && body.proxyUrl.trim()) {
          parsed = openwaProxy.parseProxyString(body.proxyUrl.trim(), body?.protocol || saved?.protocol || 'socks5');
        }
        const protocol = parsed ? parsed.protocol : (body?.protocol ?? saved?.protocol ?? 'socks5');
        const host = parsed ? parsed.host : (body?.host ?? saved?.host ?? '');
        const port = parsed ? parsed.port : (body?.port ?? saved?.port ?? '');
        const username = parsed
          ? parsed.username
          : (body?.username !== undefined ? String(body.username || '').trim() : (saved?.username || ''));
        let password = saved?.password || '';
        if (parsed && parsed.password !== '') password = parsed.password;
        else if (body?.clearPassword === true) password = '';
        else if (typeof body?.password === 'string' && body.password.length > 0) password = body.password;
        else if (parsed && !saved) password = parsed.password;
        endpoint = openwaProxy.validateUpstreamEndpoint({ protocol, host, port, username, password });
      } catch (err) {
        return { status: 200, body: { ok: false, error: err?.message || '代理地址格式无效' } };
      }

      const [probeRes, dcInfo] = await Promise.all([
        openwaProxy.probeTarget(endpoint, {
          probeHost: cfg.global.probeHost,
          probePort: cfg.global.probePort,
          timeoutMs,
          checkIp: body?.checkIp !== false,
        }),
        body?.checkIp === false
          ? Promise.resolve({ ip: null })
          : openwaProxy.getDatacenterBaselineIp({ timeoutMs: 3500 }).catch(() => ({ ip: null })),
      ]);
      const ipChanged = Boolean(probeRes.egressIp && dcInfo.ip && probeRes.egressIp !== dcInfo.ip);
      console.log(`site tech proxy test by=${actor.username} site=${target?.key || '-'} proto=${endpoint.protocol} ok=${probeRes.ok ? 1 : 0} ms=${probeRes.latencyMs}`);
      return {
        body: {
          ...probeRes,
          protocol: endpoint.protocol,
          host: endpoint.host,
          port: endpoint.port,
          datacenterIp: dcInfo.ip || null,
          ipChanged,
        },
      };
    },
    'POST /api/site/tech/proxies/apply': async req => {
      const actor = techOperator(req);
      const body = await readJson(req);
      const target = openwaProxy.resolveTargetKey(String(body?.siteId || '').trim(), body?.slot);
      if (!target) throw problem('invalid-request');
      const action = String(body?.action || 'reconnect_sessions').trim();
      const relayPort = Number(process.env.WA_SCRM_EGRESS_PROXY_PORT || openwaProxy.DEFAULT_RELAY_PORT);

      if (action === 'drop_direct_tunnels') {
        const nonce = openwaProxy.bumpDropDirectNonce(dir, target.siteId, { by: actor.username, slot: target.slot });
        console.log(`site tech proxy drop-direct by=${actor.username} site=${target.key} nonce=${nonce ?? 0}`);
        return { body: { ok: nonce !== null, siteId: target.siteId, slot: target.slot, proxyKey: target.key, action, nonce, message: nonce !== null ? '已下发断开旧直连隧道指令（约 2 秒内生效，WA 将无缝重连住宅 IP）' : '该容器槽位未配置代理' } };
      }
      if (action === 'clear_proxy') {
        const doRemove = body?.remove === true;
        const doReconnect = Boolean(body?.reconnectActive);
        const cfg = openwaProxy.readConfig(dir);
        if (cfg.sites[target.key]) {
          openwaProxy.updateSiteConfig(dir, target.siteId, doRemove ? { remove: true } : { enabled: false }, { by: actor.username, slot: target.slot });
        }
        const openwaSync = await openwaProxy.syncOpenwaSiteProxy({
          dir,
          siteId: target.siteId,
          slot: target.slot,
          bindRelay: false,
          reconnectActive: doReconnect,
          relayPort,
        }).catch(err => ({ ok: false, error: openwaProxy.sanitizeErrorText(err?.message) }));
        console.log(`site tech proxy clear by=${actor.username} site=${target.key} remove=${doRemove ? 1 : 0} reconnect=${doReconnect ? 1 : 0}`);
        return { body: { ok: true, siteId: target.siteId, slot: target.slot, proxyKey: target.key, action, openwaSync } };
      }
      if (action === 'bind_only' || action === 'reconnect_sessions') {
        const cfg = openwaProxy.readConfig(dir);
        const rec = cfg.sites[target.key] || null;
        const openwaSync = await openwaProxy.syncOpenwaSiteProxy({
          dir,
          siteId: target.siteId,
          slot: target.slot,
          bindRelay: Boolean(rec?.enabled),
          reconnectActive: action === 'reconnect_sessions',
          relayPort,
        }).catch(err => ({ ok: false, error: openwaProxy.sanitizeErrorText(err?.message) }));
        console.log(`site tech proxy ${action} by=${actor.username} site=${target.key} ok=${openwaSync?.ok ? 1 : 0} updated=${openwaSync?.updatedCount ?? 0} restarted=${openwaSync?.restartedCount ?? 0}`);
        return { body: { ok: Boolean(openwaSync?.ok), siteId: target.siteId, slot: target.slot, proxyKey: target.key, action, openwaSync } };
      }
      throw problem('invalid-request');
    },
    'GET /api/site/tech/email': async req => {
      techOperator(req);
      const u = new URL(req.url, 'http://localhost');
      const checkDns = u.searchParams.get('checkDns') === '1';
      const includeWorker = u.searchParams.get('worker') === '1';
      const summary = crmEmail.listPublicChannels(dir);
      let dnsByDomain = {};
      if (checkDns) {
        const uniqDomains = Array.from(new Set(summary.channels.map(c => c.emailDomain).filter(Boolean)));
        const entries = await Promise.all(uniqDomains.map(async d => [d, await crmEmail.checkDomainDns(d)]));
        dnsByDomain = Object.fromEntries(entries);
      }
      return {
        body: {
          ok: true,
          ...summary,
          dns: dnsByDomain,
          ...(includeWorker ? { workerScript: crmEmail.readWorkerScript() } : {}),
        },
      };
    },
    'PUT /api/site/tech/email': async req => {
      const actor = techOperator(req);
      const payload = await readJson(req);
      try {
        if (payload?.global && typeof payload.global === 'object') {
          crmEmail.updateGlobalConfig(dir, payload.global, { by: actor.username });
        }
        const targetStore = typeof payload?.storeId === 'string' ? payload.storeId.trim().toLowerCase() : '';
        const doRemove = payload?.remove === true || payload?.clear === true;
        const isEnabled = Boolean(payload?.enabled);
        if (targetStore) {
          crmEmail.updateChannelConfig(dir, targetStore, payload, { by: actor.username });
          console.log(`site tech email channel updated by=${actor.username} store=${targetStore} remove=${doRemove ? 1 : 0} enabled=${isEnabled ? 1 : 0}`);
        } else {
          console.log(`site tech email global updated by=${actor.username}`);
        }
        return { body: { ok: true, ...crmEmail.listPublicChannels(dir) } };
      } catch (err) {
        throw problem(err?.code === 'invalid-email-config' ? 'invalid-email-config' : 'invalid-request', {
          message: crmEmail.sanitizeErrorText(err?.message || '邮件通道配置无效'),
        });
      }
    },
    'POST /api/site/tech/email/secret': async req => {
      const actor = techOperator(req);
      const rotated = crmEmail.rotateInboundSecret(dir, { by: actor.username });
      console.log(`site tech email inbound-key rotated by=${actor.username} tail=${rotated.tail}`);
      return {
        body: {
          ok: true,
          secret: rotated.secret,
          tail: rotated.tail,
          rotatedAt: rotated.rotatedAt,
          inbound: crmEmail.listPublicChannels(dir).inbound,
        },
      };
    },
    'POST /api/site/tech/email/test': async req => {
      const actor = techOperator(req);
      const payload = await readJson(req);
      const targetStore = String(payload?.storeId || '').trim().toLowerCase();
      if (!targetStore) throw problem('invalid-email-config', { message: '请指定要测试的店铺 ID' });
      const cfg = crmEmail.readConfig(dir);
      const saved = cfg.channels[targetStore] || {};
      const aid = String(payload?.accountId || saved.accountId || '').trim();
      const apiKey = String(payload?.apiToken || saved.apiToken || '').trim();
      if (!aid || !apiKey) {
        throw problem('invalid-email-config', { message: '请先填写或保存 Cloudflare Account ID 与 API Token' });
      }
      const verify = await crmEmail.verifyCloudflareToken({ accountId: aid, apiToken: apiKey });
      let dnsInfo = null;
      const emailDomain = crmEmail.rootEmailDomain(payload?.emailDomain || saved.emailDomain || crmEmail.listPublicChannels(dir).channels.find(c => c.storeId === targetStore)?.emailDomain || '');
      if (emailDomain) {
        dnsInfo = await crmEmail.checkDomainDns(emailDomain).catch(() => null);
      }
      const testTo = String(payload?.testTo || '').trim().toLowerCase();
      let sendResult = null;
      if (testTo) {
        const testPrefix = crmEmail.sanitizeLocalPart(payload?.fromPrefix || saved.fromPrefix || cfg.global.defaultPrefix || 'support') || 'support';
        const testFromName = crmEmail.stripHeaderCtl(payload?.fromName || saved.fromName || crmEmail.defaultBrandForStore(targetStore, emailDomain), 80);
        const fromAddr = `${testPrefix}@${emailDomain}`;
        sendResult = await crmEmail.sendViaCloudflare({
          accountId: aid,
          apiToken: apiKey,
          fromEmail: fromAddr,
          fromName: testFromName,
          to: [testTo],
          replyTo: fromAddr,
          subject: `[WA-SCRM] Test email from ${fromAddr}`,
          text: `Cloudflare Email Sending test succeeded for store ${targetStore} (${fromAddr}) at ${new Date().toISOString()}.`,
          html: crmEmail.buildOutboundHtml({
            text: `Cloudflare Email Sending test succeeded for store ${targetStore} (${fromAddr}) at ${new Date().toISOString()}.`,
            brandName: testFromName,
          }),
        });
      }
      const overallOk = Boolean(verify.ok && (!sendResult || sendResult.ok));
      const errNote = sendResult && !sendResult.ok ? sendResult.error : (verify.ok ? null : verify.error);
      if (saved.accountId || saved.apiToken) {
        crmEmail.recordChannelTestResult(dir, targetStore, { ok: overallOk, error: errNote });
      }
      console.log(`site tech email test by=${actor.username} store=${targetStore} ok=${overallOk ? 1 : 0} sent=${sendResult ? (sendResult.ok ? 1 : 0) : -1}`);
      return {
        body: {
          ok: overallOk,
          storeId: targetStore,
          verify,
          send: sendResult,
          dns: dnsInfo,
          error: errNote,
        },
      };
    },
    'PUT /api/site/shared': async req => {
      const actor = manager(req), body = await readJson(req);
      const setKeys = body.set && typeof body.set === 'object' && !Array.isArray(body.set) ? Object.keys(body.set) : null;
      const removeKeys = body.remove === undefined ? [] : Array.isArray(body.remove) ? body.remove : null;
      if (!setKeys || !removeKeys || [...setKeys, ...removeKeys].some(key => !SHARED_KEYS.includes(key))) throw problem('invalid-request');
      const cleanSet = validateSharedSet(body.set);
      const saved = await writeSharedDoc({ baseVersion: body.baseVersion, set: cleanSet, remove: removeKeys, by: actor.username, saveId: body.saveId });
      console.log(`site shared updated by=${actor.username} keys=${[...setKeys, ...removeKeys].join(',')}`);
      return { body: saved };
    },
    'DELETE /api/site/shared': async req => {
      const actor = manager(req), body = await readJson(req);
      const field = body.field;
      if (!SHARED_PURGEABLE.includes(field)) throw problem('invalid-request');
      const saved = await purgeSharedDoc({ baseVersion: body.baseVersion, field, by: actor.username });
      console.log(`site shared purged by=${actor.username} field=${field}`);
      return { body: saved };
    },
    // Shared materials library: global read/send for business roles (agents/supervisors/admins); tech ops excluded.
    'GET /api/site/materials': async (req, res) => {
      const user = businessUser(req);
      const store = materialsData();
      const etag = `"mat-v${await store.getVersion()}-${user.username}"`;
      if (String(req.headers['if-none-match'] || '').split(',').some(t => t.trim().replace(/^W\//, '') === etag)) {
        res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache', ...SEC_HEADERS });
        res.end();
        return SENT;
      }
      return { headers: { ETag: etag }, body: await store.list(user, auth.listUsers()) };
    },
    'POST /api/site/materials/groups': async req => {
      const user = businessUser(req), body = await readJson(req);
      const saved = await materialsData().createGroup(user, body);
      console.log(`site material group created by=${user.username} zone=${saved.group.zone}`);
      return { body: saved };
    },
    'PUT /api/site/materials/groups': async req => {
      const user = businessUser(req), body = await readJson(req);
      const saved = await materialsData().updateGroup(user, body);
      console.log(`site material group updated by=${user.username} zone=${saved.group.zone}`);
      return { body: saved };
    },
    'DELETE /api/site/materials/groups': async req => {
      const user = businessUser(req), body = await readJson(req);
      const saved = await materialsData().deleteGroup(user, body);
      console.log(`site material group deleted by=${user.username}`);
      return { body: saved };
    },
    'POST /api/site/materials/item': async req => {
      const user = businessUser(req);
      const { meta, fileBytes, thumbBytes } = await readMaterialUpload(req);
      const saved = await materialsData().saveItem(user, meta, fileBytes, thumbBytes);
      console.log(`site material saved by=${user.username} zone=${saved.item.zone} type=${saved.item.type} bytes=${saved.item.fileSize}${saved.item.hasThumb ? ' thumb=1' : ''}`);
      return { body: saved };
    },
    'POST /api/site/materials/move': async req => {
      const user = businessUser(req), body = await readJson(req);
      const saved = await materialsData().moveItems(user, body);
      console.log(`site material moved by=${user.username} count=${saved.moved}`);
      return { body: saved };
    },
    'DELETE /api/site/materials/item': async req => {
      const user = businessUser(req), body = await readJson(req);
      const saved = await materialsData().deleteItems(user, body);
      console.log(`site material deleted by=${user.username} count=${saved.deleted}`);
      return { body: saved };
    },
    'GET /api/site/materials/file': async (req, res) => {
      businessUser(req);
      const query = new URL(req.url, 'http://localhost').searchParams;
      const download = query.get('download') === '1';
      const wantThumb = query.get('thumb') === '1' && !download;
      const file = await materialsData().readFile(query.get('id') || '', { thumb: wantThumb });
      const hasVersion = Boolean(query.get('v'));
      const cacheControl = !download && hasVersion && (!wantThumb || file.isThumb)
        ? 'private, max-age=31536000, immutable'
        : 'private, max-age=3600';
      const etag = file.sha ? `"${file.isThumb ? 'matt' : 'matf'}-${file.sha.slice(0, 32)}"` : '';
      if (etag && !download && String(req.headers['if-none-match'] || '').split(',').some(t => t.trim().replace(/^W\//, '') === etag)) {
        res.writeHead(304, { ETag: etag, 'Cache-Control': cacheControl, ...SEC_HEADERS });
        res.end();
        return SENT;
      }
      res.writeHead(200, {
        'Content-Type': file.mime,
        'Content-Length': String(file.bytes.length),
        'Content-Disposition': `${file.inline && !download ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
        'Cache-Control': cacheControl,
        ...(etag ? { ETag: etag } : {}),
        ...SEC_HEADERS,
      });
      res.end(file.bytes);
      return SENT;
    },
    // Standalone Scripts Library: global read/send for business roles (agents/supervisors/admins); tech ops excluded.
    'GET /api/site/scripts': async (req, res) => {
      const user = businessUser(req);
      const store = scriptsData();
      const etag = `"scr-v${await store.getVersion()}-${user.username}"`;
      if (String(req.headers['if-none-match'] || '').split(',').some(t => t.trim().replace(/^W\//, '') === etag)) {
        res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache', ...SEC_HEADERS });
        res.end();
        return SENT;
      }
      return { headers: { ETag: etag }, body: await store.list(user, auth.listUsers()) };
    },
    'POST /api/site/scripts/groups': async req => {
      const user = businessUser(req), body = await readJson(req);
      const saved = await scriptsData().createGroup(user, body);
      console.log(`site script group created by=${user.username} zone=${saved.group.zone}`);
      return { body: saved };
    },
    'PUT /api/site/scripts/groups': async req => {
      const user = businessUser(req), body = await readJson(req);
      const saved = await scriptsData().updateGroup(user, body);
      console.log(`site script group updated by=${user.username} zone=${saved.group.zone}`);
      return { body: saved };
    },
    'DELETE /api/site/scripts/groups': async req => {
      const user = businessUser(req), body = await readJson(req);
      const saved = await scriptsData().deleteGroup(user, body);
      console.log(`site script group deleted by=${user.username}`);
      return { body: saved };
    },
    'POST /api/site/scripts/item': async req => {
      const user = businessUser(req), body = await readJson(req);
      const saved = await scriptsData().saveItem(user, body);
      console.log(`site script saved by=${user.username} zone=${saved.item.zone} id=${saved.item.id}`);
      return { body: saved };
    },
    'POST /api/site/scripts/pin': async req => {
      const user = businessUser(req), body = await readJson(req);
      const saved = await scriptsData().togglePin(user, body);
      console.log(`site script pin toggled by=${user.username} id=${saved.item.id} pinned=${saved.item.pinned ? 1 : 0}`);
      return { body: saved };
    },
    'POST /api/site/scripts/use': async req => {
      const user = businessUser(req), body = await readJson(req);
      const saved = await scriptsData().recordUse(user, body);
      return { body: saved };
    },
    'POST /api/site/scripts/move': async req => {
      const user = businessUser(req), body = await readJson(req);
      const saved = await scriptsData().moveItems(user, body);
      console.log(`site script moved by=${user.username} count=${saved.moved}`);
      return { body: saved };
    },
    'DELETE /api/site/scripts/item': async req => {
      const user = businessUser(req), body = await readJson(req);
      const saved = await scriptsData().deleteItems(user, body);
      console.log(`site script deleted by=${user.username} count=${saved.deleted}`);
      return { body: saved };
    },
    // An account deleted for good, with its sessions — and an employee's sub-site with it (workspaceRemove).
    'POST /api/auth/users/remove': async req => {
      const actor = manager(req), target = managed(actor, (await readJson(req)).username);
      const { shared, ...workspace } = await workspaceRemove(actor, target);
      auth.deleteUser(target.username);
      console.log(`site account removed by=${actor.username} user=${target.username} role=${target.role}`);
      // A sub-site another account still has stays — and stops when none of them can sign in any more.
      return { body: { ok: true, ...workspace, ...(shared ? await workspaceOff(actor, target) : {}) } };
    },
    // A page that could not save tells it here (plan 067), once for each kind of trouble: the log gets who, the
    // sub-site, the kind, the status of the answer and the first plain words of the error — never data.
    'POST /api/site/report': async req => {
      const user = signedIn(req);
      const body = await readJson(req);
      const { kind, status, error } = body;
      if (!REPORT_KINDS.includes(kind) || (status !== undefined && !(Number.isInteger(status) && status >= 0 && status < 600)) || (error !== undefined && typeof error !== 'string')) throw problem('invalid-request');
      const words = plainWords(error);
      console.error(`site page save failed user=${user.username} site=${user.site || '-'} kind=${kind} status=${status ?? '-'} error=${words}`);
      return { body: { ok: true } };
    },
    'GET /api/data': async req => {
      const user = signedIn(req);
      if (!mayRead(user)) throw problem('forbidden');
      const vm = piiGuard.getEffectiveViewerMode(dir, user);
      const url = new URL(req.url, 'http://localhost');
      const asked = url.searchParams.get('fields');
      const sinceRaw = url.searchParams.get('since');
      if (sinceRaw !== null) {
        if (asked !== null || !/^\d+$/.test(sinceRaw)) throw problem('invalid-request');
        const since = Number(sinceRaw);
        if (!Number.isSafeInteger(since)) throw problem('invalid-request');
        if (user.role !== 'agent') console.log(`site data read user=${user.username} role=${user.role} site=${siteId} since=${since}`);
        const delta = usePgLiveDocs
          ? await pgBridge.readSinceForUser(siteId, since, user)
          : data.readSince(since);
        if (delta && delta.changed && typeof delta.changed === 'object') {
          const custKeys = Object.keys(delta.changed).filter(k => k === 'customers' || k.startsWith('customers/'));
          if (custKeys.length) {
            const gradeOverlay = loadCrmGradeOverlay(dir);
            if (gradeOverlay) {
              for (const k of custKeys) {
                const v = delta.changed[k];
                if (k === 'customers' && Array.isArray(v)) applyCrmGradeOverlay(v, gradeOverlay, siteId, { isolateCrossAgent: vm.isCrossIsolated });
                else if (v && typeof v === 'object') applyCrmGradeOverlay([v], gradeOverlay, siteId, { isolateCrossAgent: vm.isCrossIsolated });
              }
            }
          }
          if (vm.isMasked) {
            for (const [k, v] of Object.entries(delta.changed)) {
              if (k === 'customers' && Array.isArray(v)) delta.changed[k] = v.map(c => sanitizeSiteCustomerForAgent(c, dir, vm));
              else if (k.startsWith('customers/') && v && typeof v === 'object') delta.changed[k] = sanitizeSiteCustomerForAgent(v, dir, vm);
              else if (k === 'messages' || k.startsWith('messages/')) delta.changed[k] = sanitizeSiteMessagesContainer(v, dir, vm);
              else if (k === 'followups' && Array.isArray(v)) delta.changed[k] = v.map(f => sanitizeSiteFollowupForAgent(f, vm));
              else if (k.startsWith('followups/') && v && typeof v === 'object') delta.changed[k] = sanitizeSiteFollowupForAgent(v, vm);
            }
          }
        }
        return { body: delta };
      }
      const fields = asked === null ? null : asked.split(',');
      if (fields && (fields.length > 20 || !fields.every(field => FIELD.test(field)))) throw problem('invalid-request');
      // Who is not the sub-site's own employee leaves a line for every read: who, which sub-site, which fields.
      if (user.role !== 'agent') console.log(`site data read user=${user.username} role=${user.role} site=${siteId} fields=${fields ? fields.join(',') : 'all'}`);
      const docOut = usePgLiveDocs
        ? await pgBridge.readForUser(siteId, fields, user)
        : data.read(fields);
      if (Array.isArray(docOut?.data?.customers) && docOut.data.customers.length) {
        const gradeOverlay = loadCrmGradeOverlay(dir);
        if (gradeOverlay) applyCrmGradeOverlay(docOut.data.customers, gradeOverlay, siteId, { isolateCrossAgent: vm.isCrossIsolated });
      }
      if (vm.isMasked && docOut?.data && typeof docOut.data === 'object') {
        if (Array.isArray(docOut.data.customers)) {
          docOut.data.customers = docOut.data.customers.map(c => sanitizeSiteCustomerForAgent(c, dir, vm));
        }
        if (docOut.data.messages) {
          docOut.data.messages = sanitizeSiteMessagesContainer(docOut.data.messages, dir, vm);
        }
        if (Array.isArray(docOut.data.followups)) {
          docOut.data.followups = docOut.data.followups.map(f => sanitizeSiteFollowupForAgent(f, vm));
        }
      }
      return { body: docOut };
    },
    'PUT /api/data': async req => {
      const user = signedIn(req);
      if (!mayRead(user)) throw problem('forbidden');
      if (!mayWrite(user)) throw problem('read-only');
      const body = await readJson(req);
      let safeSet = body.set;
      if (user.role === 'agent' && safeSet && typeof safeSet === 'object') {
        const needsRestore = Object.keys(safeSet).some(k => k === 'customers' || k.startsWith('customers/') || k === 'messages' || k.startsWith('messages/'));
        if (needsRestore) {
          const curDoc = (usePgLiveDocs ? await pgBridge.readSystemDoc(siteId, ['customers', 'messages']) : data.read(['customers', 'messages']))?.data || {};
          safeSet = restoreMaskedWriteSet(safeSet, curDoc, dir, siteId);
        }
      }
      const saved = usePgLiveDocs
        ? await pgBridge.writeForUser(siteId, { baseVersion: body.baseVersion, set: safeSet, remove: body.remove, by: user.username, saveId: body.saveId }, user)
        : data.write({ baseVersion: body.baseVersion, set: safeSet, remove: body.remove, by: user.username, saveId: body.saveId });
      if (usePgLiveDocs && safeSet && (Object.hasOwn(safeSet, 'accounts') || Object.keys(safeSet).some(k => k.startsWith('accounts/')))) {
        pgBridge.listAllWorkspaceAccountPhones().then(refreshExcludedAccountsInCrm).catch(() => {});
      }
      if (safeSet && typeof safeSet === 'object' && !Array.isArray(safeSet)) {
        const toSync = [];
        const isOwnSiteCustomer = c => c && typeof c === 'object' && !Array.isArray(c) && !c._inheritedWorkspaceSlug && !c._readOnly;
        if (Array.isArray(safeSet.customers) && safeSet.customers.length > 0) {
          toSync.push(...safeSet.customers.filter(isOwnSiteCustomer));
        }
        for (const [k, v] of Object.entries(safeSet)) {
          if (k.startsWith('customers/') && isOwnSiteCustomer(v)) {
            toSync.push(v);
          }
        }
        if (toSync.length > 0) {
          syncSiteCustomers({ dir, siteId, customers: toSync, actorName: user.name || user.username });
        }
      }
      return { body: saved };
    },
    // Nothing of it is written to the log: what was removed is not to be told anywhere.
    'DELETE /api/data': async req => {
      const user = signedIn(req);
      if (!mayRead(user)) throw problem('forbidden');
      if (!mayWrite(user)) throw problem('read-only');
      const body = await readJson(req);
      if (!PURGEABLE.includes(body.field)) throw problem('invalid-request');
      const purged = usePgLiveDocs
        ? await pgBridge.purgeForUser(siteId, { baseVersion: body.baseVersion, field: body.field, by: user.username }, user)
        : data.purge({ baseVersion: body.baseVersion, field: body.field, by: user.username });
      return { body: purged };
    },
  };

  async function handle(req, res, pathname) {
    let effectivePath = pathname;
    if (pathname.startsWith('/tech/api/')) {
      req._techScope = true;
      effectivePath = pathname.slice('/tech'.length);
      if (!TECH_SCOPED_ROUTES.has(`${req.method} ${effectivePath}`)) {
        const known = [...TECH_SCOPED_ROUTES].some(key => key.endsWith(' ' + effectivePath));
        return sendJson(res, known ? 405 : 404, { error: known ? 'method-not-allowed' : 'not-found' });
      }
    }
    const route = routes[`${req.method} ${effectivePath}`];
    if (!route) {
      const known = Object.keys(routes).some(key => key.endsWith(' ' + effectivePath));
      return sendJson(res, known ? 405 : 404, { error: known ? 'method-not-allowed' : 'not-found' });
    }
    // A page of another site must not act with this site's cookie: verify Sec-Fetch-Site and Origin against Host.
    if (req.method !== 'GET' && !sameOriginOk(req)) {
      req.resume();
      return sendJson(res, 403, { error: 'forbidden' });
    }
    try {
      const answer = await route(req, res);
      if (answer === SENT) return;
      return sendJson(res, answer.status || 200, answer.body, answer.headers);
    } catch (error) {
      if (!error.code || !Object.hasOwn(STATUS, error.code)) {
        console.error(`site request failed route=${req.method} ${pathname} error=${error.code || error.name}`);
        return sendJson(res, 500, { error: 'internal' });
      }
      const extra = error.code === 'version-conflict' ? { version: error.version } : error.code === 'too-many-attempts' ? { retryAfter: error.retryAfter } : {};
      return sendJson(res, STATUS[error.code], { error: error.code, ...extra }, error.retryAfter ? { 'Retry-After': String(error.retryAfter) } : {});
    }
  }

  return {
    handle, authenticate, allows, auth, data, pgBridge, readDocInternal, writeDocInternal, readMaterialMetaInternal, siteId,
    close: () => {
      auth.close();
      try { data?.close?.(); } catch {}
      try { if (sharedStore && sharedStore !== data) sharedStore.close(); } catch {}
      try { if (materialsStore) materialsStore.close(); } catch {}
      try { if (scriptsStore) scriptsStore.close(); } catch {}
      try { if (hooksStore) hooksStore.close(); } catch {}
      try { pgBridge?.close?.(); } catch {}
    },
  };
}

module.exports = { create, COOKIE, TECH_COOKIE, SITE_COOKIE, repairSiteMaskedData };
