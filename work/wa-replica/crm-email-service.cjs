// Unified SQLite service layer for Phase 3 (SCRM-007) embedded 1-on-1 Email Workbench.
// Shares crm.db customers, touchpoints, todos (kind='email_reply'), notifications, timeline, and WS broadcasts.
'use strict';

const crypto = require('node:crypto');
const { withTransaction } = require('./crm-hub-db.cjs');
const {
  normalizeDomain,
  normalizeEmail,
  isTrailingPlusEmail,
  emailsCanonicallyMatch,
  findEmailIdentityMatches,
  findBestEmailCustomerId,
  safeJsonParse,
  parseIsoMs,
} = require('./crm-hub-shared.cjs');
const crmEmail = require('./crm-email.cjs');
const piiGuard = require('./pii-guard.cjs');

function createCrmEmailService({ db, dataDir = '', helpers = {}, defaultFetchImpl = fetch }) {
  const {
    resolveCluster,
    canUserAccessCustomer,
    getUserBoundStoreIds,
    resolveOrUpsertCustomer,
    resolveStore,
    getCustomerCompactSummary,
    getViewerMode = () => ({ isMasked: false, isCrossIsolated: false, bodyMasking: false }),
    addTimeline,
    listStores,
    isSupRole,
    agentKeyOf,
    resolveStoreNotificationTargets,
    formatNotificationRow,
    onBroadcast = () => {},
    onNotify = () => {},
  } = helpers;

  function maskMessageForViewer(msg, vm) {
    if (!msg || !vm?.isMasked) return msg;
    const isIn = msg.direction === 'inbound';
    return {
      ...msg,
      fromEmail: isIn ? piiGuard.maskEmail(msg.fromEmail) : msg.fromEmail,
      fromName: isIn ? piiGuard.maskDisplayName(msg.fromName, { fallbackEmail: msg.fromEmail }) : msg.fromName,
      toEmail: isIn ? msg.toEmail : piiGuard.maskEmail(msg.toEmail),
      replyTo: isIn && msg.replyTo ? piiGuard.maskEmail(msg.replyTo) : msg.replyTo,
      subject: vm.bodyMasking ? piiGuard.maskBodyText(msg.subject) : msg.subject,
      textBody: vm.bodyMasking ? piiGuard.maskBodyText(msg.textBody) : msg.textBody,
      htmlBody: vm.bodyMasking ? piiGuard.maskHtmlBody(msg.htmlBody) : msg.htmlBody,
      snippet: vm.bodyMasking ? piiGuard.maskBodyText(msg.snippet) : msg.snippet,
      translatedText: vm.bodyMasking ? piiGuard.maskBodyText(msg.translatedText) : msg.translatedText,
      translatedSubject: vm.bodyMasking ? piiGuard.maskBodyText(msg.translatedSubject) : msg.translatedSubject,
      errorText: vm.bodyMasking ? piiGuard.maskBodyText(msg.errorText) : msg.errorText,
    };
  }

  function maskThreadForViewer(th, vm) {
    if (!th || !vm?.isMasked) return th;
    const isIn = th.lastDirection === 'inbound';
    return {
      ...th,
      customerName: piiGuard.maskDisplayName(th.customerName, { fallbackPhone: th.customerPhone, fallbackEmail: th.customerEmail }),
      customerEmail: piiGuard.maskEmail(th.customerEmail),
      customerPhone: th.customerPhone ? piiGuard.maskPhone(th.customerPhone) : null,
      waAvatarChat: th.waAvatarChat ? piiGuard.tokenizeChatId(db, th.waAvatarChat) : '',
      subject: vm.bodyMasking ? piiGuard.maskBodyText(th.subject) : th.subject,
      translatedSubject: vm.bodyMasking ? piiGuard.maskBodyText(th.translatedSubject) : th.translatedSubject,
      lastSnippet: vm.bodyMasking ? piiGuard.maskBodyText(th.lastSnippet) : th.lastSnippet,
      lastFromEmail: isIn ? piiGuard.maskEmail(th.lastFromEmail) : th.lastFromEmail,
      lastToEmail: isIn ? th.lastToEmail : piiGuard.maskEmail(th.lastToEmail),
      suppression: th.suppression ? { ...th.suppression, email: piiGuard.maskEmail(th.suppression.email) } : null,
      piiMasked: true,
    };
  }

  function fetchStoresMeta() {
    try {
      const rows = typeof listStores === 'function' ? listStores() : [];
      if (Array.isArray(rows) && rows.length) return rows;
    } catch {}
    return [];
  }

  const SERVICE_RULES_SEEDED_KEY = 'service_mail_rules_seeded_v1';
  const SERVICE_MIGRATED_KEY = 'service_mail_migrated_v1';

  function ensureDefaultServiceMailRules() {
    try {
      const seeded = db.prepare(`SELECT value FROM crm_sync_state WHERE key = ?`).get(SERVICE_RULES_SEEDED_KEY);
      if (seeded) return;
      const nowIso = new Date().toISOString();
      withTransaction(db, () => {
        const ins = db.prepare(`
          INSERT OR IGNORE INTO crm_email_service_rules(id, domain, service_key, service_label, is_builtin, actor, created_at)
          VALUES (?, ?, ?, ?, 1, 'system', ?)
        `);
        for (const r of crmEmail.DEFAULT_SERVICE_MAIL_RULES) {
          ins.run(`svcr_${r.serviceKey}_${r.domain.replace(/[^a-z0-9]+/g, '_')}`, r.domain, r.serviceKey, r.serviceLabel, nowIso);
        }
        db.prepare(`
          INSERT OR REPLACE INTO crm_sync_state(key, value, updated_at)
          VALUES (?, '1', ?)
        `).run(SERVICE_RULES_SEEDED_KEY, nowIso);
      });
    } catch {
      // Read-only DB handles fall back gracefully to in-memory defaults
    }
  }

  function listActiveServiceMailRules() {
    ensureDefaultServiceMailRules();
    try {
      const rows = db.prepare(`
        SELECT id, domain, service_key, service_label, is_builtin, actor, created_at
        FROM crm_email_service_rules
        ORDER BY is_builtin DESC, service_label ASC, domain ASC
      `).all();
      if (rows.length > 0) {
        return rows.map((r) => ({
          id: r.id,
          domain: r.domain,
          serviceKey: r.service_key,
          serviceLabel: r.service_label,
          isBuiltin: Boolean(r.is_builtin),
          actor: r.actor || 'system',
          createdAt: r.created_at,
        }));
      }
      const seeded = db.prepare(`SELECT value FROM crm_sync_state WHERE key = ?`).get(SERVICE_RULES_SEEDED_KEY);
      if (seeded) return [];
    } catch {}
    return crmEmail.DEFAULT_SERVICE_MAIL_RULES.map((r) => ({
      id: `svcr_${r.serviceKey}_${r.domain.replace(/[^a-z0-9]+/g, '_')}`,
      domain: r.domain,
      serviceKey: r.serviceKey,
      serviceLabel: r.serviceLabel,
      isBuiltin: true,
      actor: 'system',
      createdAt: '',
    }));
  }

  const BUSINESS_MAILBOX_ADDRESS = 'business@dalhoben.com';
  const BUSINESS_MAILBOX_STORE_ID = 's0010';
  const BUSINESS_MAILBOX_STORE_DOMAIN = 'dalhoben.com';

  function canAccessBusinessMailbox(user) {
    if (!user || user.role === 'tech') return false;
    if (isSupRole(user)) return true;
    const bound = getUserBoundStoreIds(user);
    return bound === null || (Array.isArray(bound) && bound.includes(BUSINESS_MAILBOX_STORE_ID));
  }

  function assertBusinessMailboxAccess(user) {
    if (!canAccessBusinessMailbox(user)) {
      throw Object.assign(new Error('无权访问该专属商务抄送箱'), { status: 403, code: 'FORBIDDEN' });
    }
  }

  function formatBusinessEmailRow(r, { includeBodies = false } = {}) {
    if (!r) return null;
    const atts = safeJsonParse(r.attachments_json, []);
    const base = {
      id: r.id,
      parentId: r.parent_id || '',
      mailbox: r.mailbox || BUSINESS_MAILBOX_ADDRESS,
      storeId: r.store_id || BUSINESS_MAILBOX_STORE_ID,
      storeDomain: r.store_domain || BUSINESS_MAILBOX_STORE_DOMAIN,
      fromEmail: r.from_email || '',
      replyTo: r.reply_to || '',
      fromName: r.from_name || '',
      toEmail: r.to_email || BUSINESS_MAILBOX_ADDRESS,
      headerTo: r.header_to || '',
      headerCc: r.header_cc || '',
      senderDomain: r.sender_domain || crmEmail.emailDomainOf(r.from_email) || '',
      subject: r.subject || '(No Subject)',
      snippet: r.snippet || '',
      unread: Boolean(r.unread),
      hasHtml: Boolean(r.html_body && String(r.html_body).trim()),
      attachments: Array.isArray(atts) ? atts : [],
      occurredAt: r.occurred_at,
      createdAt: r.created_at,
    };
    if (includeBodies) {
      base.textBody = r.text_body || '';
      base.htmlBody = r.html_body || '';
      base.rfcMessageId = r.rfc_message_id || '';
      base.inReplyTo = r.in_reply_to || '';
    }
    return base;
  }

  function getScopedBusinessCounts() {
    try {
      const row = db.prepare(`
        SELECT COUNT(*) AS total,
               SUM(CASE WHEN unread = 1 OR EXISTS (
                 SELECT 1 FROM crm_email_business_messages ch WHERE ch.parent_id = crm_email_business_messages.id AND ch.unread = 1
               ) THEN 1 ELSE 0 END) AS unread
        FROM crm_email_business_messages
        WHERE mailbox = ? AND parent_id = ''
      `).get(BUSINESS_MAILBOX_ADDRESS);
      return { total: Number(row?.total || 0), unread: Number(row?.unread || 0) };
    } catch {
      return { total: 0, unread: 0 };
    }
  }

  function formatServiceEmailRow(r, { includeBodies = false } = {}) {
    if (!r) return null;
    const atts = safeJsonParse(r.attachments_json, []);
    const base = {
      id: r.id,
      parentId: r.parent_id || '',
      direction: r.direction === 'outbound' ? 'outbound' : 'inbound',
      actor: r.actor || '',
      storeId: r.store_id || '',
      storeDomain: r.store_domain || '',
      serviceKey: r.service_key || 'custom',
      serviceLabel: r.service_label || r.service_key || '工具邮件',
      fromEmail: r.from_email || '',
      replyTo: r.reply_to || '',
      fromName: r.from_name || '',
      toEmail: r.to_email || '',
      subject: r.subject || '(No Subject)',
      snippet: r.snippet || '',
      unread: Boolean(r.unread),
      hasHtml: Boolean(r.html_body && String(r.html_body).trim()),
      attachments: Array.isArray(atts) ? atts : [],
      sendStatus: r.send_status || (r.direction === 'outbound' ? 'sent' : 'received'),
      sendError: r.send_error || '',
      occurredAt: r.occurred_at,
      createdAt: r.created_at,
    };
    if (includeBodies) {
      base.textBody = r.text_body || '';
      base.htmlBody = r.html_body || '';
      base.rfcMessageId = r.rfc_message_id || '';
      base.inReplyTo = r.in_reply_to || '';
    }
    return base;
  }

  function getScopedServiceCounts(boundStores) {
    try {
      if (Array.isArray(boundStores)) {
        if (!boundStores.length) return { total: 0, unread: 0 };
        const ph = boundStores.map(() => '?').join(', ');
        const row = db.prepare(`
          SELECT COUNT(*) AS total,
                 SUM(CASE WHEN unread = 1 OR EXISTS (
                   SELECT 1 FROM crm_email_service_messages ch WHERE ch.parent_id = crm_email_service_messages.id AND ch.unread = 1
                 ) THEN 1 ELSE 0 END) AS unread
          FROM crm_email_service_messages
          WHERE parent_id = '' AND store_id IN (${ph})
        `).get(...boundStores);
        return { total: Number(row?.total || 0), unread: Number(row?.unread || 0) };
      }
      const row = db.prepare(`
        SELECT COUNT(*) AS total,
               SUM(CASE WHEN unread = 1 OR EXISTS (
                 SELECT 1 FROM crm_email_service_messages ch WHERE ch.parent_id = crm_email_service_messages.id AND ch.unread = 1
               ) THEN 1 ELSE 0 END) AS unread
        FROM crm_email_service_messages
        WHERE parent_id = ''
      `).get();
      return { total: Number(row?.total || 0), unread: Number(row?.unread || 0) };
    } catch {
      return { total: 0, unread: 0 };
    }
  }

  function isEmailSuppressed(emailRaw, storeId = '') {
    const email = normalizeEmail(emailRaw);
    if (!email) return null;
    const sid = String(storeId || '').trim().toLowerCase();
    const row = db.prepare(`
      SELECT * FROM crm_email_suppressions
      WHERE email = ? AND (store_id = '' OR store_id = ?)
      ORDER BY CASE WHEN store_id = ? THEN 0 ELSE 1 END, created_at DESC
      LIMIT 1
    `).get(email, sid, sid);
    if (!row) return null;
    return {
      email: row.email,
      storeId: row.store_id,
      reason: row.reason,
      source: row.source,
      actor: row.actor,
      createdAt: row.created_at,
    };
  }

  function listSuppressionsForEmails(emails = []) {
    const clean = Array.from(new Set((emails || []).map(normalizeEmail).filter(Boolean)));
    if (!clean.length) return [];
    const ph = clean.map(() => '?').join(', ');
    return db.prepare(`SELECT * FROM crm_email_suppressions WHERE email IN (${ph}) ORDER BY created_at DESC`).all(...clean).map((r) => ({
      email: r.email,
      storeId: r.store_id,
      reason: r.reason,
      source: r.source,
      actor: r.actor,
      createdAt: r.created_at,
    }));
  }

  function formatAttachmentRow(r) {
    return {
      id: r.id,
      messageId: r.message_id,
      filename: r.filename,
      contentType: r.content_type,
      sizeBytes: Number(r.size_bytes) || 0,
      blocked: Boolean(r.blocked),
      skippedReason: r.skipped_reason || '',
      hasFile: Boolean(r.storage_key),
      isImage: !r.blocked && Boolean(r.storage_key) && crmEmail.SAFE_INLINE_IMAGE_TYPES.has(String(r.content_type || '').toLowerCase()),
      url: r.storage_key ? `/api/crm/emails/attachments/${encodeURIComponent(r.id)}` : '',
    };
  }

  function formatMessageRow(r, attachments = []) {
    return {
      id: r.id,
      threadId: r.thread_id,
      customerId: r.customer_id,
      storeId: r.store_id,
      direction: r.direction,
      status: r.status,
      fromEmail: r.from_email,
      fromName: r.from_name,
      toEmail: r.to_email,
      replyTo: r.reply_to || '',
      subject: r.subject,
      rfcMessageId: r.rfc_message_id || '',
      inReplyTo: r.in_reply_to || '',
      textBody: r.text_body || '',
      htmlBody: r.html_body || '',
      snippet: r.snippet || '',
      translatedText: r.translated_text || '',
      translatedSubject: r.translated_subject || '',
      translatedLang: r.translated_lang || '',
      providerMessageId: r.provider_message_id || '',
      errorText: r.error_text || '',
      senderUser: r.sender_user || '',
      senderPrefix: r.sender_prefix || '',
      attachments,
      occurredAt: r.occurred_at,
      createdAt: r.created_at,
    };
  }

  function formatThreadRow(r, custRow = null, suppressedInfo = null) {
    return {
      id: r.id,
      customerId: resolveCluster(r.customer_id).rootId || r.customer_id,
      customerName: custRow?.name || r.customer_name || r.customer_email || '',
      customerEmail: r.customer_email || custRow?.primary_email || '',
      customerPhone: custRow?.primary_phone || null,
      waAvatarChat: (() => {
        const d = String(custRow?.primary_phone || '').replace(/\D+/g, '');
        return d.length >= 7 ? `${d}@c.us` : '';
      })(),
      customerTier: custRow?.tier || 'D',
      storeId: r.store_id,
      storeDomain: r.store_domain,
      subject: r.subject || '(No Subject)',
      translatedSubject: r.translated_subject || '',
      translatedSubjectLang: r.translated_subject_lang || '',
      lastSnippet: r.last_snippet || '',
      lastDirection: r.last_direction || 'inbound',
      lastFromEmail: r.last_from_email || '',
      lastToEmail: r.last_to_email || '',
      lastRfcMessageId: r.last_rfc_message_id || '',
      lastMessageAt: r.last_message_at || r.updated_at,
      messageCount: Number(r.message_count) || 0,
      unreadCount: Number(r.unread_count) || 0,
      awaitingReply: Boolean(r.awaiting_reply),
      status: r.status || 'open',
      suppressed: Boolean(suppressedInfo),
      suppression: suppressedInfo || null,
      updatedAt: r.updated_at,
      createdAt: r.created_at,
    };
  }

  function getCustomerEmailSummary(memberIds = [], emails = [], allowedStoreIds = null) {
    const ids = Array.isArray(memberIds) ? memberIds.filter(Boolean) : [];
    const allowedStores = Array.isArray(allowedStoreIds) ? allowedStoreIds.filter(Boolean) : null;
    let agg = null;
    if (ids.length && (!allowedStores || allowedStores.length > 0)) {
      const ph = ids.map(() => '?').join(', ');
      if (allowedStores) {
        const sph = allowedStores.map(() => '?').join(', ');
        agg = db.prepare(`
          SELECT
            COUNT(*) AS thread_count,
            COALESCE(SUM(message_count), 0) AS message_count,
            COALESCE(SUM(unread_count), 0) AS unread_count,
            COALESCE(SUM(CASE WHEN awaiting_reply = 1 THEN 1 ELSE 0 END), 0) AS awaiting_count,
            MAX(last_message_at) AS last_email_at
          FROM crm_email_threads
          WHERE customer_id IN (${ph}) AND store_id IN (${sph})
        `).get(...ids, ...allowedStores);
      } else {
        agg = db.prepare(`
          SELECT
            COUNT(*) AS thread_count,
            COALESCE(SUM(message_count), 0) AS message_count,
            COALESCE(SUM(unread_count), 0) AS unread_count,
            COALESCE(SUM(CASE WHEN awaiting_reply = 1 THEN 1 ELSE 0 END), 0) AS awaiting_count,
            MAX(last_message_at) AS last_email_at
          FROM crm_email_threads
          WHERE customer_id IN (${ph})
        `).get(...ids);
      }
    }
    const supps = listSuppressionsForEmails(emails);
    const primarySup = supps[0] || null;
    return {
      threadCount: Number(agg?.thread_count) || 0,
      messageCount: Number(agg?.message_count) || 0,
      unreadCount: Number(agg?.unread_count) || 0,
      awaitingReplyCount: Number(agg?.awaiting_count) || 0,
      lastEmailAt: agg?.last_email_at || null,
      suppressed: Boolean(primarySup),
      suppressedReason: primarySup?.reason || '',
    };
  }

  function buildAvailableChannelsForUser(user, customerStoreIds = []) {
    const stores = fetchStoresMeta();
    const pub = crmEmail.listPublicChannels(dataDir, stores);
    const bound = getUserBoundStoreIds(user);
    const vm = getViewerMode(user);
    const allowedSet = bound === null
      ? null
      : new Set(vm.isCrossIsolated ? bound : [...bound, ...(customerStoreIds || []).filter(Boolean)]);
    const channels = pub.channels
      .filter((ch) => allowedSet === null || allowedSet.has(ch.storeId))
      .map((ch) => ({
        storeId: ch.storeId,
        storeDomain: ch.storeDomain,
        emailDomain: ch.emailDomain,
        enabled: ch.enabled,
        configured: ch.configured,
        fromPrefix: ch.fromPrefix,
        defaultFromEmail: ch.defaultFromEmail,
        fromName: ch.fromName,
        replyTo: ch.replyTo,
        useAgentEnglishName: ch.useAgentEnglishName,
        effectiveUseEnglish: ch.effectiveUseEnglish,
        mediaBuyerLabel: ch.mediaBuyerLabel,
        // v2 can send via s0001 root domain if v2 itself has no override
        inheritedFrom: (!ch.enabled && ch.storeId === 'v2' && pub.channels.some((x) => x.storeId === 's0001' && x.enabled)) ? 's0001' : null,
      }))
      .map((ch) => (ch.inheritedFrom ? { ...ch, enabled: true, configured: true } : ch));

    let defaultStoreId = '';
    for (const sid of customerStoreIds || []) {
      const hit = channels.find((c) => c.storeId === sid && c.enabled);
      if (hit) { defaultStoreId = hit.storeId; break; }
    }
    if (!defaultStoreId) {
      const firstCustomer = channels.find((c) => (customerStoreIds || []).includes(c.storeId));
      const firstEnabled = channels.find((c) => c.enabled);
      defaultStoreId = firstEnabled?.storeId || firstCustomer?.storeId || channels[0]?.storeId || '';
    }

    return {
      channels,
      defaultStoreId,
      globalPolicy: {
        defaultPrefix: pub.global.defaultPrefix,
        useAgentEnglishName: pub.global.useAgentEnglishName,
        allowAgentPrefixOverride: pub.global.allowAgentPrefixOverride,
        maxAttachmentBytes: pub.global.maxAttachmentBytes,
        maxAttachments: pub.global.maxAttachments,
      },
    };
  }

  function loadMessagesForThreads(threadIds = []) {
    if (!threadIds.length) return new Map();
    const ph = threadIds.map(() => '?').join(', ');
    const msgRows = db.prepare(`
      SELECT * FROM crm_email_messages
      WHERE thread_id IN (${ph})
      ORDER BY occurred_at ASC, created_at ASC
    `).all(...threadIds);
    const msgIds = msgRows.map((m) => m.id);
    const attByMsg = new Map();
    if (msgIds.length) {
      const aph = msgIds.map(() => '?').join(', ');
      const attRows = db.prepare(`
        SELECT * FROM crm_email_attachments
        WHERE message_id IN (${aph})
        ORDER BY created_at ASC
      `).all(...msgIds);
      for (const a of attRows) {
        const list = attByMsg.get(a.message_id) || [];
        list.push(formatAttachmentRow(a));
        attByMsg.set(a.message_id, list);
      }
    }
    const byThread = new Map();
    for (const m of msgRows) {
      const list = byThread.get(m.thread_id) || [];
      list.push(formatMessageRow(m, attByMsg.get(m.id) || []));
      byThread.set(m.thread_id, list);
    }
    return byThread;
  }

  function emitEmailNotifications({ rootId, storeId, storeDomain, threadId, custName, subject, snippet, refKey, nowIso }) {
    const targets = typeof resolveStoreNotificationTargets === 'function'
      ? resolveStoreNotificationTargets(storeId, storeDomain, rootId)
      : [];
    const recipients = targets.length > 0 ? targets : [''];
    const title = `收到客户邮件 · ${custName || '客户'}`;
    const detail = `${subject || '(无主题)'}${snippet ? ` — ${snippet.slice(0, 80)}` : ''}`;
    const payload = {
      threadId,
      customerId: rootId,
      customerName: custName || '',
      storeId,
      storeDomain,
      subject: subject || '(无主题)',
      eventKind: 'email_inbound',
      occurredAt: nowIso,
    };
    const emitted = [];
    for (const targetOwner of recipients) {
      if (refKey) {
        const dup = db.prepare(`
          SELECT id FROM crm_notifications
          WHERE customer_id = ? AND target_owner = ? AND ref_key = ?
          LIMIT 1
        `).get(rootId, targetOwner, refKey);
        if (dup) continue;
      }
      const nid = `ntf_${crypto.randomUUID().replace(/-/g, '')}`;
      db.prepare(`
        INSERT INTO crm_notifications(
          id, kind, customer_id, store_id, target_owner, is_broadcast, status,
          title, detail, payload_json, ref_key, created_at, updated_at
        ) VALUES (?, 'email_inbound', ?, ?, ?, 0, 'pending', ?, ?, ?, ?, ?, ?)
      `).run(nid, rootId, storeId, targetOwner, title, detail, JSON.stringify(payload), refKey || '', nowIso, nowIso);
      const row = db.prepare(`SELECT * FROM crm_notifications WHERE id = ?`).get(nid);
      if (row) {
        const formatted = typeof formatNotificationRow === 'function' ? formatNotificationRow(row) : row;
        emitted.push({
          target: { targetOwner, targetOwners: targetOwner ? [targetOwner] : [], customerId: rootId },
          notification: formatted,
        });
      }
    }
    return emitted;
  }

  function ingestInboundEmail(payload = {}, { eventId: headerEventId = '' } = {}) {
    const nowIso = new Date().toISOString();
    const occurredAtRaw = payload.receivedAt || payload.occurredAt || nowIso;
    const occurredMs = parseIsoMs(occurredAtRaw);
    const occurredAt = Number.isFinite(occurredMs) && occurredMs > 0 ? new Date(occurredMs).toISOString() : nowIso;

    const rawFromEmail = normalizeEmail(payload.fromEmail || payload.envelopeFrom);
    const rawReplyTo = normalizeEmail(payload.replyTo || '');
    const fromDomain = crmEmail.emailDomainOf(rawFromEmail);
    const replyDomain = crmEmail.emailDomainOf(rawReplyTo);
    const crossDomainReply = Boolean(fromDomain && replyDomain && fromDomain !== replyDomain);
    // Avoid letting a spoofed cross-domain Reply-To hijack customer identity when rawFromEmail is present
    const fromEmail = crossDomainReply ? rawFromEmail : normalizeEmail(rawReplyTo || rawFromEmail);
    const rawEnvelopeTo = normalizeEmail(payload.toEmail || '');
    const rawHeaderTo = normalizeEmail(payload.headerTo || '');
    const rawHeaderCc = crmEmail.stripHeaderCtl(payload.headerCc || payload.cc || payload.headers?.cc || '', 600);
    const headerCcList = crmEmail.extractEmailList(rawHeaderCc);
    const toEmail = rawEnvelopeTo || rawHeaderTo;
    if (!rawFromEmail && !fromEmail) {
      throw Object.assign(new Error('缺少有效发件人邮箱 fromEmail'), { status: 400, code: 'INVALID_EMAIL' });
    }
    if (!toEmail) {
      throw Object.assign(new Error('缺少有效收件人邮箱 toEmail'), { status: 400, code: 'INVALID_EMAIL' });
    }

    const isBusinessMailbox = rawEnvelopeTo === BUSINESS_MAILBOX_ADDRESS
      || rawHeaderTo === BUSINESS_MAILBOX_ADDRESS
      || headerCcList.includes(BUSINESS_MAILBOX_ADDRESS);

    const rfcMessageId = crmEmail.normalizeMessageId(payload.messageId || '');
    const inReplyTo = crmEmail.normalizeMessageId(payload.inReplyTo || '');
    const refIds = Array.from(new Set([
      ...(inReplyTo ? [inReplyTo] : []),
      ...crmEmail.extractMessageIds(payload.references || ''),
    ]));
    const subject = crmEmail.stripHeaderCtl(payload.subject || '(No Subject)', 240) || '(No Subject)';
    const subjectNorm = crmEmail.normalizeSubject(subject);
    const fromName = crmEmail.stripHeaderCtl(payload.fromName || '', 120);
    const htmlBody = typeof payload.html === 'string' ? payload.html.slice(0, 300_000) : '';
    const textBodyRaw = typeof payload.text === 'string' ? payload.text.slice(0, 300_000) : '';
    const textBody = textBodyRaw.trim() ? textBodyRaw.trim() : crmEmail.htmlToPlainText(htmlBody).slice(0, 300_000);
    const snippet = textBody.replace(/\s+/g, ' ').trim().slice(0, 200) || subject.slice(0, 120);

    const eventId = crmEmail.stripHeaderCtl(headerEventId || payload.eventId || '', 160)
      || `evt_em_in_${crypto.createHash('sha256').update(rfcMessageId || `${rawFromEmail}|${toEmail}|${subject}|${occurredAt}`).digest('hex').slice(0, 32)}`;

    // Decode & validate inbound attachments BEFORE opening SQLite write transaction
    const decodedAtts = crmEmail.validateAndDecodeAttachments(payload.attachments || [], {
      direction: 'inbound',
      maxCount: crmEmail.DEFAULT_MAX_ATTACHMENTS_IN,
      maxBytes: crmEmail.DEFAULT_MAX_ATTACHMENT_BYTES,
      maxTotalBytes: crmEmail.DEFAULT_MAX_TOTAL_BYTES,
    });

    const isHardBounce = crmEmail.autoDetectHardBounce({
      fromEmail: rawFromEmail || fromEmail,
      subject,
      text: textBody,
      headers: payload.headers || {},
    });
    const isAutoUnsub = !isHardBounce && crmEmail.autoDetectUnsubscribeIntent({ subject, text: textBody });

    const stores = fetchStoresMeta();
    // Dedicated read-only CC archive mailbox (business@dalhoben.com):
    // Highest-priority isolation router BEFORE internal-sender skip, anti-spam/phishing shield, service mail rules, and crm_customers.
    // Groups related CC emails & replies into conversation threads, emits silent WS badge refresh only (zero bell/desktop notifications).
    if (isBusinessMailbox) {
      const bizOutcome = withTransaction(db, () => {
        const dupEvt = db.prepare(`SELECT event_id FROM crm_processed_events WHERE event_id = ?`).get(eventId);
        if (dupEvt) return { ok: true, duplicate: true, businessRouted: true, mailbox: BUSINESS_MAILBOX_ADDRESS, eventId };
        if (rfcMessageId) {
          const dupBiz = db.prepare(`
            SELECT id, parent_id FROM crm_email_business_messages
            WHERE mailbox = ? AND LOWER(rfc_message_id) = LOWER(?)
            LIMIT 1
          `).get(BUSINESS_MAILBOX_ADDRESS, rfcMessageId);
          if (dupBiz) {
            db.prepare(`INSERT OR IGNORE INTO crm_processed_events(event_id, source, event_type, received_at) VALUES (?, 'email_worker', 'email.inbound.business', ?)`).run(eventId, nowIso);
            return {
              ok: true,
              duplicate: true,
              businessRouted: true,
              businessMessageId: dupBiz.id,
              parentId: dupBiz.parent_id || '',
              mailbox: BUSINESS_MAILBOX_ADDRESS,
              storeId: BUSINESS_MAILBOX_STORE_ID,
              eventId,
            };
          }
        }

        // 1) Group by RFC 5322 In-Reply-To / References
        let parentId = '';
        if (refIds.length) {
          const refLow = refIds.map((x) => x.toLowerCase());
          const rph = refLow.map(() => '?').join(', ');
          const hitParent = db.prepare(`
            SELECT id, parent_id FROM crm_email_business_messages
            WHERE mailbox = ? AND LOWER(rfc_message_id) IN (${rph})
            ORDER BY occurred_at DESC LIMIT 1
          `).get(BUSINESS_MAILBOX_ADDRESS, ...refLow);
          if (hitParent) parentId = hitParent.parent_id || hitParent.id;
        }

        // 2) Fallback thread grouping by (normalized subject + overlapping external/matrix participant)
        const incomingActors = new Set(
          [rawFromEmail, fromEmail, rawReplyTo, rawHeaderTo, ...headerCcList]
            .map((x) => normalizeEmail(x))
            .filter((x) => x && x !== BUSINESS_MAILBOX_ADDRESS)
        );
        if (!parentId && subjectNorm && incomingActors.size > 0) {
          const candidates = db.prepare(`
            SELECT id, from_email, reply_to, header_to, header_cc
            FROM crm_email_business_messages
            WHERE mailbox = ? AND parent_id = '' AND subject_norm = ?
            ORDER BY occurred_at DESC
            LIMIT 25
          `).all(BUSINESS_MAILBOX_ADDRESS, subjectNorm);
          for (const cand of candidates) {
            const candActors = [
              cand.from_email,
              cand.reply_to,
              cand.header_to,
              ...crmEmail.extractEmailList(cand.header_cc),
            ].map((x) => normalizeEmail(x)).filter((x) => x && x !== BUSINESS_MAILBOX_ADDRESS);
            if (candActors.some((a) => incomingActors.has(a))) {
              parentId = cand.id;
              break;
            }
          }
        }

        const bizMsgId = `ebiz_${crypto.randomBytes(12).toString('hex')}`;
        const effFrom = rawFromEmail || fromEmail || '';
        const senderDom = crmEmail.emailDomainOf(effFrom) || '';
        db.prepare(`INSERT INTO crm_processed_events(event_id, source, event_type, received_at) VALUES (?, 'email_worker', 'email.inbound.business', ?)`).run(eventId, nowIso);
        db.prepare(`
          INSERT INTO crm_email_business_messages(
            id, event_id, mailbox, store_id, store_domain, parent_id,
            from_email, reply_to, from_name, to_email, header_to, header_cc, sender_domain,
            subject, subject_norm, rfc_message_id, in_reply_to, references_json,
            text_body, html_body, snippet, attachments_json, unread, occurred_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        `).run(
          bizMsgId,
          eventId,
          BUSINESS_MAILBOX_ADDRESS,
          BUSINESS_MAILBOX_STORE_ID,
          BUSINESS_MAILBOX_STORE_DOMAIN,
          parentId,
          effFrom,
          rawReplyTo || '',
          fromName || '',
          BUSINESS_MAILBOX_ADDRESS,
          rawHeaderTo || '',
          rawHeaderCc || '',
          senderDom,
          subject,
          subjectNorm,
          rfcMessageId || '',
          inReplyTo || '',
          JSON.stringify(refIds),
          textBody,
          htmlBody,
          snippet,
          JSON.stringify(decodedAtts.map((a) => ({ filename: a.filename, contentType: a.contentType, sizeBytes: a.sizeBytes }))),
          occurredAt,
          nowIso
        );
        if (parentId) {
          db.prepare(`UPDATE crm_email_business_messages SET unread = 1 WHERE id = ?`).run(parentId);
        }
        return {
          ok: true,
          duplicate: false,
          businessRouted: true,
          businessMessageId: bizMsgId,
          parentId,
          mailbox: BUSINESS_MAILBOX_ADDRESS,
          storeId: BUSINESS_MAILBOX_STORE_ID,
          storeDomain: BUSINESS_MAILBOX_STORE_DOMAIN,
          subject,
          eventId,
        };
      });

      if (bizOutcome && !bizOutcome.duplicate) {
        const targetOwners = typeof resolveStoreNotificationTargets === 'function'
          ? resolveStoreNotificationTargets(BUSINESS_MAILBOX_STORE_ID, BUSINESS_MAILBOX_STORE_DOMAIN, '')
          : [];
        onNotify(
          { targetOwners },
          {
            type: 'email:business_received',
            id: bizOutcome.businessMessageId,
            businessMessageId: bizOutcome.businessMessageId,
            rootId: bizOutcome.parentId || bizOutcome.businessMessageId,
            mailbox: BUSINESS_MAILBOX_ADDRESS,
            storeId: BUSINESS_MAILBOX_STORE_ID,
            subject: bizOutcome.subject,
          }
        );
        console.log(`email inbound business_routed mailbox=${BUSINESS_MAILBOX_ADDRESS} parent=${bizOutcome.parentId || 'root'}`);
      }
      return bizOutcome;
    }
    // Skip automated internal store/WooCommerce notifications (e.g. orders@vialcovepeptides.com -> orders@korgavex.com)
    if (!isHardBounce && crmEmail.isInternalSystemSender(rawFromEmail || fromEmail, stores)) {
      db.prepare(`INSERT OR IGNORE INTO crm_processed_events(event_id, source, event_type, received_at) VALUES (?, 'email_worker', 'email.inbound.ignored', ?)`).run(eventId, nowIso);
      return { ok: true, ignored: true, reason: 'internal_system_sender', eventId };
    }
    const explicitSid = String(payload.storeId || '').trim().toLowerCase();
    const explicitStore = explicitSid ? stores.find((s) => (s.storeId || s.store_id) === explicitSid) : null;
    const matchedStore = explicitStore
      ? {
          storeId: explicitStore.storeId || explicitStore.store_id,
          storeDomain: normalizeDomain(explicitStore.storeDomain || explicitStore.store_domain || ''),
          assignedSite: explicitStore.assignedSite || explicitStore.assigned_site || '',
          mediaBuyer: explicitStore.mediaBuyer || explicitStore.media_buyer || '',
        }
      : (crmEmail.matchStoreByRecipientDomain(toEmail, stores) || {
          storeId: explicitSid || 'unmapped',
          storeDomain: normalizeDomain(toEmail.split('@')[1] || ''),
          assignedSite: '',
          mediaBuyer: '',
        });

    function matchEmailBlocklist(emails = []) {
      const cleanEmails = Array.from(new Set(emails.map((e) => normalizeEmail(e)).filter(Boolean)));
      if (!cleanEmails.length) return null;
      const eph = cleanEmails.map(() => '?').join(', ');
      const exactHit = db.prepare(`SELECT * FROM crm_email_blocklist WHERE match_type = 'email' AND match_value IN (${eph}) LIMIT 1`).get(...cleanEmails);
      if (exactHit) return exactHit;
      const domains = Array.from(new Set(cleanEmails.map((e) => crmEmail.emailDomainOf(e)).filter((d) => d && !crmEmail.PUBLIC_EMAIL_DOMAINS.has(d))));
      if (domains.length) {
        const dph = domains.map(() => '?').join(', ');
        const domHit = db.prepare(`SELECT * FROM crm_email_blocklist WHERE match_type = 'domain' AND match_value IN (${dph}) LIMIT 1`).get(...domains);
        if (domHit) return domHit;
      }
      return null;
    }

    function isVerifiedExistingCustomer(emails = []) {
      const cleanEmails = Array.from(new Set(emails.map((e) => normalizeEmail(e)).filter(Boolean)));
      if (!cleanEmails.length) return false;
      const matchedCids = new Set();
      for (const e of cleanEmails) {
        for (const m of findEmailIdentityMatches(db, e)) {
          if (m?.customer_id) matchedCids.add(m.customer_id);
        }
      }
      const rootIds = Array.from(new Set(Array.from(matchedCids).map((cid) => resolveCluster(cid).rootId || cid).filter(Boolean)));
      for (const rid of rootIds) {
        const { memberIds } = resolveCluster(rid);
        if (!memberIds.length) continue;
        const mph = memberIds.map(() => '?').join(', ');
        const hasNonD = db.prepare(`SELECT 1 FROM crm_customers WHERE id IN (${mph}) AND tier IN ('S','A','B','C') LIMIT 1`).get(...memberIds);
        if (hasNonD) return true;
        const hasOrder = db.prepare(`SELECT 1 FROM scrm_orders_mirror WHERE customer_id IN (${mph}) LIMIT 1`).get(...memberIds);
        if (hasOrder) return true;
        const hasFp = db.prepare(`SELECT 1 FROM crm_customer_fingerprints WHERE customer_id IN (${mph}) LIMIT 1`).get(...memberIds);
        if (hasFp) return true;
        const hasWa = db.prepare(`SELECT 1 FROM crm_wa_touchpoints WHERE customer_id IN (${mph}) LIMIT 1`).get(...memberIds);
        if (hasWa) return true;
        const hasPhone = db.prepare(`SELECT 1 FROM crm_customer_identities WHERE customer_id IN (${mph}) AND kind = 'phone' LIMIT 1`).get(...memberIds);
        if (hasPhone) return true;
        const hasOutbound = db.prepare(`SELECT 1 FROM crm_email_messages WHERE customer_id IN (${mph}) AND direction = 'outbound' LIMIT 1`).get(...memberIds);
        if (hasOutbound) return true;
      }
      return false;
    }

    function recordBlockedInbound({ category = 'phishing', ruleCode = '', reason = '' } = {}) {
      const logId = `eblk_${crypto.randomBytes(10).toString('hex')}`;
      db.prepare(`
        INSERT INTO crm_email_blocked_log(
          id, event_id, store_id, store_domain, from_email, reply_to, from_name, to_email,
          subject, snippet, category, reason, rule_code, occurred_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        logId, eventId, matchedStore.storeId || '', matchedStore.storeDomain || '',
        rawFromEmail || fromEmail || '', rawReplyTo || '', fromName || '', toEmail || '',
        subject, snippet, category, reason, ruleCode, occurredAt, nowIso
      );
      // Keep audit log bounded to latest 500 blocked items
      db.prepare(`
        DELETE FROM crm_email_blocked_log
        WHERE id NOT IN (SELECT id FROM crm_email_blocked_log ORDER BY occurred_at DESC, created_at DESC LIMIT 500)
      `).run();
      return logId;
    }

    let outcome = null;
    let savedFiles = [];
    try {
      outcome = withTransaction(db, () => {
        // 1. Idempotency via crm_processed_events
        const dupEvt = db.prepare(`SELECT event_id FROM crm_processed_events WHERE event_id = ?`).get(eventId);
        if (dupEvt) return { ok: true, duplicate: true, eventId };
        if (rfcMessageId) {
          const dupMsg = db.prepare(`SELECT id, thread_id, customer_id FROM crm_email_messages WHERE LOWER(rfc_message_id) = LOWER(?) LIMIT 1`).get(rfcMessageId);
          if (dupMsg) {
            db.prepare(`INSERT OR IGNORE INTO crm_processed_events(event_id, source, event_type, received_at) VALUES (?, 'email_worker', 'email.inbound', ?)`).run(eventId, nowIso);
            return { ok: true, duplicate: true, eventId, messageId: dupMsg.id, threadId: dupMsg.thread_id, customerId: dupMsg.customer_id };
          }
          const dupSvc = db.prepare(`SELECT id, service_key, store_id FROM crm_email_service_messages WHERE LOWER(rfc_message_id) = LOWER(?) LIMIT 1`).get(rfcMessageId);
          if (dupSvc) {
            db.prepare(`INSERT OR IGNORE INTO crm_processed_events(event_id, source, event_type, received_at) VALUES (?, 'email_worker', 'email.inbound.service', ?)`).run(eventId, nowIso);
            return { ok: true, duplicate: true, serviceRouted: true, eventId, serviceMessageId: dupSvc.id, serviceKey: dupSvc.service_key, storeId: dupSvc.store_id };
          }
        }

        // 2. Match existing thread by In-Reply-To / References BEFORE anti-spam (replies to our threads are always whitelisted)
        let existingThread = null;
        if (refIds.length) {
          const refLow = refIds.map((x) => x.toLowerCase());
          const rph = refLow.map(() => '?').join(', ');
          const hitMsg = db.prepare(`
            SELECT thread_id FROM crm_email_messages
            WHERE LOWER(rfc_message_id) IN (${rph})
            ORDER BY occurred_at DESC LIMIT 1
          `).get(...refLow);
          if (hitMsg?.thread_id) {
            existingThread = db.prepare(`SELECT * FROM crm_email_threads WHERE id = ?`).get(hitMsg.thread_id) || null;
          }
        }

        // 2.2 Non-customer third-party SaaS / tool service mail router (Outscraper, Apollo, MillionVerifier, custom rules).
        // Physically isolated from crm_customers, crm_email_threads, crm_todos, and customer bell notifications.
        if (!isHardBounce && !existingThread) {
          // Check if this inbound message is a direct reply to a previous service box message/reply via In-Reply-To / References
          let matchedSvcParent = null;
          if (refIds.length) {
            const refLow = refIds.map((x) => x.toLowerCase());
            const rph = refLow.map(() => '?').join(', ');
            matchedSvcParent = db.prepare(`
              SELECT id, parent_id, service_key, service_label, store_id, store_domain
              FROM crm_email_service_messages
              WHERE LOWER(rfc_message_id) IN (${rph})
              ORDER BY occurred_at DESC LIMIT 1
            `).get(...refLow);
          }
          const svcSenderEmails = [rawFromEmail, rawReplyTo, fromEmail].filter(Boolean);
          const svcRules = listActiveServiceMailRules();
          const svcHit = matchedSvcParent
            ? { serviceKey: matchedSvcParent.service_key || 'custom', serviceLabel: matchedSvcParent.service_label || '工具邮件' }
            : crmEmail.matchServiceMailRule(svcSenderEmails, svcRules);
          if (svcHit && (matchedSvcParent || !isVerifiedExistingCustomer(svcSenderEmails))) {
            const svcMsgId = `esvc_${crypto.randomBytes(12).toString('hex')}`;
            const parentId = matchedSvcParent ? (matchedSvcParent.parent_id || matchedSvcParent.id) : '';
            const effStoreId = matchedStore.storeId && matchedStore.storeId !== 'unmapped'
              ? matchedStore.storeId
              : (matchedSvcParent?.store_id || matchedStore.storeId || '');
            const effStoreDomain = matchedStore.storeDomain || matchedSvcParent?.store_domain || '';
            db.prepare(`INSERT INTO crm_processed_events(event_id, source, event_type, received_at) VALUES (?, 'email_worker', 'email.inbound.service', ?)`).run(eventId, nowIso);
            db.prepare(`
              INSERT INTO crm_email_service_messages(
                id, event_id, store_id, store_domain, service_key, service_label,
                direction, parent_id, in_reply_to, actor,
                from_email, reply_to, from_name, to_email, subject, rfc_message_id,
                text_body, html_body, snippet, attachments_json, send_status, send_error,
                unread, occurred_at, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, 'inbound', ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', '', 1, ?, ?)
            `).run(
              svcMsgId,
              eventId,
              effStoreId,
              effStoreDomain,
              svcHit.serviceKey,
              svcHit.serviceLabel,
              parentId,
              inReplyTo || '',
              rawFromEmail || fromEmail || '',
              rawReplyTo || '',
              fromName || '',
              toEmail || '',
              subject,
              rfcMessageId || '',
              textBody,
              htmlBody,
              snippet,
              JSON.stringify(decodedAtts.map((a) => ({ filename: a.filename, contentType: a.contentType, sizeBytes: a.sizeBytes }))),
              occurredAt,
              nowIso
            );
            if (parentId) {
              db.prepare(`UPDATE crm_email_service_messages SET unread = 1 WHERE id = ?`).run(parentId);
            }
            return {
              ok: true,
              duplicate: false,
              serviceRouted: true,
              serviceMessageId: svcMsgId,
              parentId,
              serviceKey: svcHit.serviceKey,
              serviceLabel: svcHit.serviceLabel,
              storeId: effStoreId,
              storeDomain: effStoreDomain,
              subject,
              eventId,
            };
          }
        }

        // 2.5 Anti-Phishing & Anti-Spam Shield BEFORE resolveOrUpsertCustomer (zero customer-pool pollution!)
        if (!isHardBounce && !existingThread) {
          const senderEmails = [rawFromEmail, rawReplyTo, fromEmail].filter(Boolean);
          const manualBlock = matchEmailBlocklist(senderEmails);
          if (manualBlock) {
            db.prepare(`INSERT INTO crm_processed_events(event_id, source, event_type, received_at) VALUES (?, 'email_worker', 'email.inbound.blocked', ?)`).run(eventId, nowIso);
            const logId = recordBlockedInbound({
              category: manualBlock.category || 'phishing',
              ruleCode: manualBlock.match_type === 'domain' ? 'blocklist_domain' : 'blocklist_email',
              reason: manualBlock.reason || `命中黑名单（${manualBlock.match_value}）`,
            });
            return { ok: true, blocked: true, logId, category: manualBlock.category || 'phishing', ruleCode: 'blocklist', reason: manualBlock.reason || manualBlock.match_value, eventId };
          }
          if (!isVerifiedExistingCustomer(senderEmails)) {
            const verdict = crmEmail.detectInboundSpamOrPhishing({
              fromEmail: rawFromEmail || fromEmail,
              replyTo: rawReplyTo,
              fromName,
              subject,
              text: textBody,
              html: htmlBody,
            });
            if (verdict.blocked) {
              db.prepare(`INSERT INTO crm_processed_events(event_id, source, event_type, received_at) VALUES (?, 'email_worker', 'email.inbound.blocked', ?)`).run(eventId, nowIso);
              const logId = recordBlockedInbound(verdict);
              return { ok: true, blocked: true, logId, category: verdict.category, ruleCode: verdict.ruleCode, reason: verdict.reason, eventId };
            }
          }
        }

        db.prepare(`INSERT INTO crm_processed_events(event_id, source, event_type, received_at) VALUES (?, 'email_worker', 'email.inbound', ?)`).run(eventId, nowIso);

        // 3. For hard bounce, resolve target customer/email from original thread instead of creating MAILER-DAEMON customer
        let rootId = '';
        let customerEmail = fromEmail || rawFromEmail;
        let custName = fromName || customerEmail;
        if (isHardBounce) {
          if (existingThread) {
            rootId = resolveCluster(existingThread.customer_id).rootId || existingThread.customer_id;
            customerEmail = existingThread.customer_email || customerEmail;
            const cr = db.prepare(`SELECT name FROM crm_customers WHERE id = ?`).get(rootId);
            if (cr?.name) custName = cr.name;
          } else {
            // Best-effort match bounced recipient email mentioned in DSN body
            const mEmails = textBody.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [];
            for (const cand of mEmails) {
              const norm = normalizeEmail(cand);
              if (!norm || norm === toEmail || norm === rawFromEmail || norm.endsWith(`@${matchedStore.storeDomain}`)) continue;
              const hitCid = findBestEmailCustomerId(db, norm);
              if (hitCid) {
                rootId = resolveCluster(hitCid).rootId;
                customerEmail = norm;
                existingThread = db.prepare(`SELECT * FROM crm_email_threads WHERE customer_id = ? ORDER BY last_message_at DESC LIMIT 1`).get(rootId) || null;
                break;
              }
            }
          }
          if (customerEmail && customerEmail !== rawFromEmail) {
            db.prepare(`
              INSERT OR REPLACE INTO crm_email_suppressions(email, store_id, reason, source, actor, created_at)
              VALUES (?, '', 'hard_bounce', 'auto_dsn', 'system', ?)
            `).run(customerEmail, nowIso);
          }
          if (!rootId) {
            return { ok: true, duplicate: false, eventId, bouncedUnmatched: true };
          }
        } else if (existingThread && existingThread.customer_id) {
          // Lock replies onto the existing thread's customer cluster so Gmail +tag stripping or an
          // alternate reply mailbox can never hijack the thread away from the original customer.
          const threadRoot = resolveCluster(existingThread.customer_id).rootId || existingThread.customer_id;
          const existingCust = db.prepare(`SELECT id, name, primary_email FROM crm_customers WHERE id = ?`).get(threadRoot);
          if (existingCust) {
            rootId = existingCust.id;
            custName = existingCust.name || fromName || customerEmail;
            const { memberIds: threadMembers } = resolveCluster(rootId);
            const tph = threadMembers.map(() => '?').join(', ');
            const knownClusterEmails = [
              existingThread.customer_email,
              existingCust.primary_email,
              ...db.prepare(`SELECT normalized_value FROM crm_customer_identities WHERE kind = 'email' AND customer_id IN (${tph})`).all(...threadMembers).map((r) => r.normalized_value),
            ].filter(Boolean);
            if (
              customerEmail &&
              !isTrailingPlusEmail(customerEmail) &&
              knownClusterEmails.some((e) => emailsCanonicallyMatch(e, customerEmail))
            ) {
              db.prepare(`INSERT OR IGNORE INTO crm_customer_identities(kind, normalized_value, customer_id, created_at) VALUES ('email', ?, ?, ?)`).run(
                customerEmail, rootId, occurredAt
              );
            }
            if (matchedStore.storeDomain) {
              db.prepare(`
                INSERT INTO crm_store_touchpoints(customer_id, store_id, store_domain, media_buyer, store_customer_id, first_seen_at, last_seen_at)
                VALUES (?, ?, ?, ?, NULL, ?, ?)
                ON CONFLICT(customer_id, store_id) DO UPDATE SET
                  last_seen_at = excluded.last_seen_at
              `).run(rootId, matchedStore.storeId, matchedStore.storeDomain, matchedStore.mediaBuyer || '', occurredAt, occurredAt);
            }
          } else {
            const up = resolveOrUpsertCustomer({
              email: customerEmail,
              name: fromName || undefined,
              storeId: matchedStore.storeId !== 'unmapped' ? matchedStore.storeId : undefined,
              storeDomain: matchedStore.storeDomain || undefined,
              mediaBuyer: matchedStore.mediaBuyer || undefined,
              nowIso: occurredAt,
            });
            rootId = resolveCluster(up.customerId).rootId || up.customerId;
            const cr = db.prepare(`SELECT name, primary_email FROM crm_customers WHERE id = ?`).get(rootId);
            custName = cr?.name || fromName || customerEmail;
          }
        } else {
          const up = resolveOrUpsertCustomer({
            email: customerEmail,
            name: fromName || undefined,
            storeId: matchedStore.storeId !== 'unmapped' ? matchedStore.storeId : undefined,
            storeDomain: matchedStore.storeDomain || undefined,
            mediaBuyer: matchedStore.mediaBuyer || undefined,
            nowIso: occurredAt,
          });
          rootId = resolveCluster(up.customerId).rootId || up.customerId;
          const cr = db.prepare(`SELECT name, primary_email FROM crm_customers WHERE id = ?`).get(rootId);
          custName = cr?.name || fromName || customerEmail;
        }

        const { memberIds } = resolveCluster(rootId);
        const effStoreId = existingThread?.store_id || matchedStore.storeId;
        const effStoreDomain = existingThread?.store_domain || matchedStore.storeDomain;

        // 4. Fallback thread match by (cluster + store + normalized subject)
        if (!existingThread && subjectNorm && memberIds.length) {
          const mph = memberIds.map(() => '?').join(', ');
          existingThread = db.prepare(`
            SELECT * FROM crm_email_threads
            WHERE customer_id IN (${mph}) AND store_id = ? AND subject_norm = ?
            ORDER BY last_message_at DESC LIMIT 1
          `).get(...memberIds, effStoreId, subjectNorm) || null;
        }

        const threadId = existingThread ? existingThread.id : `eth_${crypto.randomBytes(12).toString('hex')}`;
        const msgId = `emsg_${crypto.randomBytes(12).toString('hex')}`;
        const msgStatus = isHardBounce ? 'bounced' : 'received';

        if (!existingThread) {
          db.prepare(`
            INSERT INTO crm_email_threads(
              id, customer_id, customer_email, store_id, store_domain, subject, subject_norm,
              last_snippet, last_direction, last_from_email, last_to_email, last_rfc_message_id,
              last_message_at, message_count, unread_count, awaiting_reply, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'inbound', ?, ?, ?, ?, 1, ?, ?, 'open', ?, ?)
          `).run(
            threadId, rootId, customerEmail, effStoreId, effStoreDomain, subject, subjectNorm,
            snippet, rawFromEmail || customerEmail, toEmail, rfcMessageId,
            occurredAt, isHardBounce ? 0 : 1, (isHardBounce || isAutoUnsub) ? 0 : 1, nowIso, nowIso
          );
        } else {
          db.prepare(`
            UPDATE crm_email_threads SET
              customer_id = ?,
              last_snippet = ?,
              last_direction = 'inbound',
              last_from_email = ?,
              last_to_email = ?,
              last_rfc_message_id = CASE WHEN ? <> '' THEN ? ELSE last_rfc_message_id END,
              last_message_at = ?,
              message_count = message_count + 1,
              unread_count = unread_count + ?,
              awaiting_reply = ?,
              status = 'open',
              updated_at = ?
            WHERE id = ?
          `).run(
            rootId, snippet, rawFromEmail || customerEmail, toEmail,
            rfcMessageId, rfcMessageId, occurredAt,
            isHardBounce ? 0 : 1, (isHardBounce || isAutoUnsub) ? 0 : 1, nowIso, threadId
          );
        }

        db.prepare(`
          INSERT INTO crm_email_messages(
            id, thread_id, customer_id, store_id, direction, status,
            from_email, from_name, to_email, reply_to, subject,
            rfc_message_id, in_reply_to, references_json,
            text_body, html_body, snippet, error_text,
            occurred_at, created_at
          ) VALUES (?, ?, ?, ?, 'inbound', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          msgId, threadId, rootId, effStoreId, msgStatus,
          rawFromEmail || customerEmail, fromName, toEmail, normalizeEmail(payload.replyTo) || '', subject,
          rfcMessageId, inReplyTo, JSON.stringify(refIds),
          textBody, htmlBody, snippet, isHardBounce ? 'Hard bounce DSN' : '',
          occurredAt, nowIso
        );

        // 5. Persist attachment files (0600) + rows
        for (const att of decodedAtts) {
          let storageKey = '';
          if (att.buffer && dataDir) {
            storageKey = crmEmail.saveAttachmentBuffer(dataDir, att.id, att.buffer, nowIso);
            savedFiles.push(storageKey);
          }
          db.prepare(`
            INSERT INTO crm_email_attachments(
              id, message_id, thread_id, customer_id, filename, content_type,
              size_bytes, storage_key, sha256, blocked, skipped_reason, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            att.id, msgId, threadId, rootId, att.filename, att.contentType,
            att.sizeBytes, storageKey, att.sha256 || '', att.blocked ? 1 : 0, att.skippedReason || '', nowIso
          );
        }

        // 6. Auto-unsubscribe hard lock if buyer explicitly replied "unsubscribe" / "退订"
        if (isAutoUnsub) {
          const unsubTargets = new Set([customerEmail]);
          const threadEmailNorm = normalizeEmail(existingThread?.customer_email);
          if (threadEmailNorm && emailsCanonicallyMatch(customerEmail, threadEmailNorm)) {
            unsubTargets.add(threadEmailNorm);
          }
          for (const uEmail of unsubTargets) {
            db.prepare(`
              INSERT OR REPLACE INTO crm_email_suppressions(email, store_id, reason, source, actor, created_at)
              VALUES (?, '', 'reply_unsubscribe', 'inbound_keyword', 'system', ?)
            `).run(uEmail, nowIso);
          }
          addTimeline({
            customerId: rootId,
            storeId: effStoreId,
            category: 'email_suppression',
            title: '客户回复退订，已自动开启发信硬锁',
            detail: `${customerEmail} · 主题「${subject}」`,
            actor: 'system',
            meta: { threadId, messageId: msgId, email: customerEmail },
            occurredAt,
          });
        }

        // 7. Timeline event
        addTimeline({
          customerId: rootId,
          storeId: effStoreId,
          category: 'email_inbound',
          title: isHardBounce ? `邮件硬退信：${subject}` : `收到客户邮件：${subject}`,
          detail: `${rawFromEmail || customerEmail} → ${toEmail}${snippet ? ` · ${snippet.slice(0, 120)}` : ''}`,
          actor: customerEmail,
          meta: { threadId, messageId: msgId, toEmail, fromEmail: rawFromEmail || customerEmail, isHardBounce, isAutoUnsub, attachmentCount: decodedAtts.length },
          occurredAt,
        });

        // 8. Touch customer timestamp
        db.prepare(`UPDATE crm_customers SET updated_at = ? WHERE id = ?`).run(nowIso, rootId);

        // 9. Upsert automated email_reply todo (1 active todo per thread)
        let todoId = null;
        if (!isHardBounce && !isAutoUnsub) {
          const existingTodo = db.prepare(`
            SELECT id FROM crm_todos
            WHERE kind = 'email_reply' AND status = 'active' AND ref_checkout_id = ?
            LIMIT 1
          `).get(threadId);
          const todoTitle = `回复客户邮件：${subject.slice(0, 80)}`;
          const todoDetail = JSON.stringify({
            threadId,
            messageId: msgId,
            fromEmail: customerEmail,
            toEmail,
            subject,
            snippet: snippet.slice(0, 140),
            storeDomain: effStoreDomain,
          });
          if (existingTodo) {
            todoId = existingTodo.id;
            db.prepare(`
              UPDATE crm_todos SET title = ?, detail_json = ?, updated_at = ? WHERE id = ?
            `).run(todoTitle, todoDetail, nowIso, todoId);
          } else {
            todoId = `todo_em_${crypto.randomBytes(10).toString('hex')}`;
            db.prepare(`
              INSERT INTO crm_todos(
                id, customer_id, store_id, assigned_site, kind, status, priority, badge,
                ref_checkout_id, activated_at, title, detail_json, created_at, updated_at
              ) VALUES (?, ?, ?, ?, 'email_reply', 'active', 'high', '邮件待回', ?, ?, ?, ?, ?, ?)
            `).run(
              todoId, rootId, effStoreId, matchedStore.assignedSite || '',
              threadId, occurredAt, todoTitle, todoDetail, nowIso, nowIso
            );
          }
        }

        // 10. Store-routed bell notification
        const notifications = (!isHardBounce && !isAutoUnsub)
          ? emitEmailNotifications({
              rootId,
              storeId: effStoreId,
              storeDomain: effStoreDomain,
              threadId,
              custName,
              subject,
              snippet,
              refKey: `email_in:${eventId}`,
              nowIso: occurredAt,
            })
          : [];

        return {
          ok: true,
          duplicate: false,
          eventId,
          customerId: rootId,
          threadId,
          messageId: msgId,
          storeId: effStoreId,
          todoId,
          isHardBounce,
          isAutoUnsub,
          attachmentCount: decodedAtts.length,
          notifications,
          subject,
          snippet,
        };
      });
    } catch (err) {
      // Best-effort cleanup of newly persisted attachment blobs on rolled-back tx
      for (const sk of savedFiles) {
        try {
          const p = require('node:path').join(crmEmail.filesDirOf(dataDir), sk);
          require('node:fs').rmSync(p, { force: true });
        } catch {}
      }
      throw err;
    }

    if (outcome && outcome.blocked) {
      console.log(`email inbound blocked category=${outcome.category || 'phishing'} rule=${outcome.ruleCode || 'unknown'} store=${matchedStore.storeId || '-'}`);
      return outcome;
    }
    if (outcome && outcome.serviceRouted) {
      if (!outcome.duplicate) {
        const targetOwners = typeof resolveStoreNotificationTargets === 'function'
          ? resolveStoreNotificationTargets(outcome.storeId, outcome.storeDomain, '')
          : [];
        onNotify(
          { targetOwners },
          {
            type: 'email:service_received',
            id: outcome.serviceMessageId,
            serviceMessageId: outcome.serviceMessageId,
            rootId: outcome.parentId || outcome.serviceMessageId,
            direction: 'inbound',
            storeId: outcome.storeId,
            storeDomain: outcome.storeDomain,
            serviceKey: outcome.serviceKey,
            serviceLabel: outcome.serviceLabel,
            subject: outcome.subject,
          }
        );
        console.log(`email inbound service_routed service=${outcome.serviceKey || 'custom'} store=${outcome.storeId || '-'}`);
      }
      return outcome;
    }
    if (outcome && !outcome.duplicate && outcome.customerId) {
      onBroadcast(outcome.customerId, {
        type: 'email:inbound',
        customerId: outcome.customerId,
        threadId: outcome.threadId,
        messageId: outcome.messageId,
        storeId: outcome.storeId,
        subject: outcome.subject,
      });
      for (const item of outcome.notifications || []) {
        onNotify(item.target, { type: 'notification:new', notification: item.notification });
      }
    }
    if (outcome && outcome.notifications) {
      outcome.notificationCount = outcome.notifications.length;
      delete outcome.notifications;
    }
    return outcome;
  }

  function listEmailThreads(user, { filter = 'all', storeId = '', q = '', limit = 60, offset = 0 } = {}) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const cleanFilter = String(filter || 'all').trim().toLowerCase();
    const cleanStore = String(storeId || '').trim().toLowerCase();
    const cleanQ = String(q || '').trim().toLowerCase();
    const cap = Math.max(1, Math.min(200, Number(limit) || 60));
    const skip = Math.max(0, Number(offset) || 0);
    const vm = getViewerMode(user);
    const boundStores = getUserBoundStoreIds(user);
    const boundSet = vm.isCrossIsolated && Array.isArray(boundStores) ? new Set(boundStores) : null;
    const searchCls = vm.isMasked && cleanQ ? piiGuard.classifyAgentSearchQuery(cleanQ) : { blocked: false, tail4: '' };

    const rows = db.prepare(`
      SELECT t.*, c.name AS c_name, c.primary_phone AS c_phone, c.primary_email AS c_email, c.tier AS c_tier
      FROM crm_email_threads t
      LEFT JOIN crm_customers c ON c.id = t.customer_id
      ORDER BY t.last_message_at DESC, t.updated_at DESC
      LIMIT 500
    `).all();

    const allEmails = rows.map((r) => normalizeEmail(r.customer_email || r.c_email)).filter(Boolean);
    const suppList = listSuppressionsForEmails(allEmails);
    const findSupp = (email, sid) => {
      const e = normalizeEmail(email);
      if (!e) return null;
      return suppList.find((s) => s.email === e && (s.storeId === sid || s.storeId === '')) || null;
    };

    const svcCounts = getScopedServiceCounts(Array.isArray(boundStores) ? boundStores : null);
    const canBiz = canAccessBusinessMailbox(user);
    const bizCounts = canBiz ? getScopedBusinessCounts() : { total: 0, unread: 0 };
    const counts = {
      all: 0,
      awaiting: 0,
      unread: 0,
      unreadMessages: 0,
      sent: 0,
      suppressed: 0,
      blocked: 0,
      serviceTotal: svcCounts.total,
      serviceUnread: svcCounts.unread,
      canAccessBusinessMailbox: canBiz,
      businessTotal: bizCounts.total,
      businessUnread: bizCounts.unread,
    };
    if (boundSet) {
      const bArr = Array.from(boundSet);
      if (bArr.length) {
        const bph = bArr.map(() => '?').join(', ');
        counts.blocked = Number(db.prepare(`SELECT COUNT(*) AS n FROM crm_email_blocked_log WHERE store_id IN (${bph})`).get(...bArr)?.n || 0);
      }
    } else {
      counts.blocked = Number(db.prepare(`SELECT COUNT(*) AS n FROM crm_email_blocked_log`).get()?.n || 0);
    }
    const matched = [];

    for (const r of rows) {
      if (!canUserAccessCustomer(user, r.customer_id)) continue;
      if (boundSet && !boundSet.has(r.store_id)) continue;
      if (cleanStore && cleanStore !== 'all' && r.store_id !== cleanStore) continue;
      const sup = findSupp(r.customer_email || r.c_email, r.store_id);
      const rawItem = formatThreadRow(r, {
        name: r.c_name,
        primary_phone: r.c_phone,
        primary_email: r.c_email,
        tier: r.c_tier,
      }, sup);
      const item = maskThreadForViewer(rawItem, vm);

      counts.all += 1;
      if (item.awaitingReply) counts.awaiting += 1;
      if (item.unreadCount > 0) {
        counts.unread += 1;
        counts.unreadMessages += item.unreadCount;
      }
      if (item.lastDirection === 'outbound') counts.sent += 1;
      if (item.suppressed) counts.suppressed += 1;

      if (cleanFilter === 'awaiting' && !item.awaitingReply) continue;
      if (cleanFilter === 'unread' && item.unreadCount <= 0) continue;
      if (cleanFilter === 'sent' && item.lastDirection !== 'outbound') continue;
      if (cleanFilter === 'suppressed' && !item.suppressed) continue;

      if (cleanQ) {
        if (searchCls.blocked) continue;
        const phoneTail = vm.isMasked ? piiGuard.extractDigits(r.c_phone).slice(-4) : '';
        const hay = vm.isMasked
          ? `${item.customerName} ${item.subject} ${item.translatedSubject} ${item.lastSnippet} ${item.storeDomain} ${phoneTail}`.toLowerCase()
          : `${item.customerName} ${item.customerEmail} ${item.subject} ${item.translatedSubject} ${item.lastSnippet} ${item.storeDomain} ${item.lastFromEmail} ${item.lastToEmail}`.toLowerCase();
        if (!hay.includes(cleanQ)) continue;
      }
      matched.push(item);
    }

    const storeMeta = buildAvailableChannelsForUser(user, []);
    return {
      items: matched.slice(skip, skip + cap),
      total: matched.length,
      counts,
      availableChannels: storeMeta.channels,
      globalPolicy: storeMeta.globalPolicy,
    };
  }

  function listCustomerEmails(user, customerId) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    if (!canUserAccessCustomer(user, customerId)) throw Object.assign(new Error('Forbidden'), { status: 403 });
    const vm = getViewerMode(user);
    const boundStores = getUserBoundStoreIds(user);
    const boundSet = vm.isCrossIsolated && Array.isArray(boundStores) ? new Set(boundStores) : null;
    const { rootId, memberIds } = resolveCluster(customerId);
    const root = db.prepare(`SELECT * FROM crm_customers WHERE id = ?`).get(rootId);
    if (!root) throw Object.assign(new Error('Customer not found'), { status: 404 });

    const ph = memberIds.map(() => '?').join(', ');
    const emailSet = new Set();
    if (normalizeEmail(root.primary_email)) emailSet.add(normalizeEmail(root.primary_email));
    for (const r of db.prepare(`SELECT primary_email FROM crm_customers WHERE id IN (${ph})`).all(...memberIds)) {
      if (normalizeEmail(r.primary_email)) emailSet.add(normalizeEmail(r.primary_email));
    }
    for (const r of db.prepare(`SELECT normalized_value FROM crm_customer_identities WHERE kind = 'email' AND customer_id IN (${ph})`).all(...memberIds)) {
      if (normalizeEmail(r.normalized_value)) emailSet.add(normalizeEmail(r.normalized_value));
    }
    const emails = Array.from(emailSet);
    const suppressions = listSuppressionsForEmails(emails);

    const tpRows = db.prepare(`
      SELECT store_id, last_seen_at FROM crm_store_touchpoints
      WHERE customer_id IN (${ph})
      ORDER BY last_seen_at DESC
    `).all(...memberIds);
    const custStoreIds = Array.from(new Set(tpRows.map((x) => x.store_id).filter((sid) => sid && (!boundSet || boundSet.has(sid)))));

    const tRowsAll = db.prepare(`
      SELECT * FROM crm_email_threads
      WHERE customer_id IN (${ph})
      ORDER BY last_message_at DESC, updated_at DESC
    `).all(...memberIds);
    const tRows = boundSet ? tRowsAll.filter((t) => boundSet.has(t.store_id)) : tRowsAll;
    const msgsByThread = loadMessagesForThreads(tRows.map((t) => t.id));
    const threads = tRows.map((t) => {
      const sup = suppressions.find((s) => s.email === normalizeEmail(t.customer_email) && (s.storeId === t.store_id || s.storeId === '')) || null;
      return {
        ...maskThreadForViewer(formatThreadRow(t, root, sup), vm),
        messages: (msgsByThread.get(t.id) || []).map((m) => maskMessageForViewer(m, vm)),
      };
    });

    const chanInfo = buildAvailableChannelsForUser(user, custStoreIds);
    const outEmails = vm.isMasked ? emails.map(piiGuard.maskEmail) : emails;
    const outSupps = vm.isMasked ? suppressions.map((s) => ({ ...s, email: piiGuard.maskEmail(s.email) })) : suppressions;
    return {
      customerId: rootId,
      customerName: vm.isMasked ? piiGuard.maskDisplayName(root.name, { firstName: root.first_name, lastName: root.last_name, fallbackPhone: root.primary_phone, fallbackEmail: emails[0] }) : (root.name || ''),
      primaryEmail: outEmails[0] || '',
      hasEmail: emails.length > 0,
      piiMasked: Boolean(vm.isMasked),
      emails: outEmails,
      suppressions: outSupps,
      threads,
      availableChannels: chanInfo.channels,
      defaultStoreId: chanInfo.defaultStoreId,
      globalPolicy: chanInfo.globalPolicy,
    };
  }

  function getEmailThread(user, threadId, { markRead = false } = {}) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const row = db.prepare(`SELECT * FROM crm_email_threads WHERE id = ?`).get(String(threadId || ''));
    if (!row) throw Object.assign(new Error('邮件会话不存在'), { status: 404, code: 'NOT_FOUND' });
    if (!canUserAccessCustomer(user, row.customer_id)) throw Object.assign(new Error('Forbidden'), { status: 403 });
    const vm = getViewerMode(user);
    const boundStores = getUserBoundStoreIds(user);
    if (vm.isCrossIsolated && Array.isArray(boundStores) && !boundStores.includes(row.store_id)) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }

    const { rootId, memberIds } = resolveCluster(row.customer_id);
    if (markRead && Number(row.unread_count) > 0) {
      db.prepare(`UPDATE crm_email_threads SET unread_count = 0 WHERE id = ?`).run(row.id);
      row.unread_count = 0;
      onBroadcast(rootId, { type: 'email:read', customerId: rootId, threadId: row.id });
    }
    const root = db.prepare(`SELECT * FROM crm_customers WHERE id = ?`).get(rootId);
    const ph = memberIds.map(() => '?').join(', ');
    const tpRows = db.prepare(`SELECT store_id FROM crm_store_touchpoints WHERE customer_id IN (${ph}) ORDER BY last_seen_at DESC`).all(...memberIds);
    const custStoreIds = Array.from(new Set([row.store_id, ...tpRows.map((x) => x.store_id)].filter((sid) => sid && (!vm.isCrossIsolated || !Array.isArray(boundStores) || boundStores.includes(sid)))));
    const sup = isEmailSuppressed(row.customer_email || root?.primary_email, row.store_id);
    const msgsByThread = loadMessagesForThreads([row.id]);
    const chanInfo = buildAvailableChannelsForUser(user, custStoreIds);
    const customerSummary = typeof getCustomerCompactSummary === 'function' ? getCustomerCompactSummary(rootId, user) : null;
    const rawSupps = listSuppressionsForEmails([row.customer_email, root?.primary_email]);
    return {
      thread: maskThreadForViewer(formatThreadRow(row, root, sup), vm),
      messages: (msgsByThread.get(row.id) || []).map((m) => maskMessageForViewer(m, vm)),
      customerSummary,
      suppressions: vm.isMasked ? rawSupps.map((s) => ({ ...s, email: piiGuard.maskEmail(s.email) })) : rawSupps,
      availableChannels: chanInfo.channels,
      defaultStoreId: row.store_id || chanInfo.defaultStoreId,
      globalPolicy: chanInfo.globalPolicy,
    };
  }

  function markEmailThreadRead(user, threadId, { unread = false } = {}) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const row = db.prepare(`SELECT id, customer_id FROM crm_email_threads WHERE id = ?`).get(String(threadId || ''));
    if (!row) throw Object.assign(new Error('邮件会话不存在'), { status: 404, code: 'NOT_FOUND' });
    if (!canUserAccessCustomer(user, row.customer_id)) throw Object.assign(new Error('Forbidden'), { status: 403 });
    const nextUnread = unread ? 1 : 0;
    db.prepare(`UPDATE crm_email_threads SET unread_count = ? WHERE id = ?`).run(nextUnread, row.id);
    const rootId = resolveCluster(row.customer_id).rootId;
    onBroadcast(rootId, { type: 'email:read', customerId: rootId, threadId: row.id, unreadCount: nextUnread });
    return { ok: true, threadId: row.id, unreadCount: nextUnread };
  }

  function markEmailThreadAwaiting(user, threadId, { awaiting = false } = {}) {
    if (!user || user.role === 'tech' || user.role === 'supervisor') {
      throw Object.assign(new Error('当前角色无权修改待回复状态'), { status: 403, code: 'FORBIDDEN' });
    }
    const row = db.prepare(`SELECT * FROM crm_email_threads WHERE id = ?`).get(String(threadId || ''));
    if (!row) throw Object.assign(new Error('邮件会话不存在'), { status: 404, code: 'NOT_FOUND' });
    if (!canUserAccessCustomer(user, row.customer_id)) throw Object.assign(new Error('Forbidden'), { status: 403 });
    const vm = getViewerMode(user);
    const boundStores = getUserBoundStoreIds(user);
    if (vm.isCrossIsolated && Array.isArray(boundStores) && !boundStores.includes(row.store_id)) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
    const nextAwaiting = awaiting ? 1 : 0;
    const nowIso = new Date().toISOString();
    const rootId = resolveCluster(row.customer_id).rootId;

    withTransaction(db, () => {
      db.prepare(`UPDATE crm_email_threads SET awaiting_reply = ?, updated_at = ? WHERE id = ?`).run(nextAwaiting, nowIso, row.id);
      if (nextAwaiting === 0) {
        db.prepare(`
          UPDATE crm_todos
          SET status = 'resolved', resolved_at = ?, resolved_reason = ?, updated_at = ?
          WHERE kind = 'email_reply' AND status = 'active' AND ref_checkout_id = ?
        `).run(nowIso, `Marked no reply needed by ${user.username || 'agent'}`, nowIso, row.id);
      } else {
        const activeTodo = db.prepare(`
          SELECT id FROM crm_todos
          WHERE kind = 'email_reply' AND status = 'active' AND ref_checkout_id = ?
          LIMIT 1
        `).get(row.id);
        if (!activeTodo) {
          const stMeta = fetchStoresMeta().find((s) => (s.storeId || s.store_id) === row.store_id);
          const assignedSite = stMeta?.assignedSite || stMeta?.assigned_site || '';
          const todoId = `todo_em_${crypto.randomBytes(10).toString('hex')}`;
          const todoTitle = `回复客户邮件：${String(row.subject || '(无主题)').slice(0, 80)}`;
          const todoDetail = JSON.stringify({
            threadId: row.id,
            fromEmail: row.customer_email || '',
            subject: row.subject || '',
            snippet: String(row.last_snippet || '').slice(0, 140),
            storeDomain: row.store_domain || '',
          });
          db.prepare(`
            INSERT INTO crm_todos(
              id, customer_id, store_id, assigned_site, kind, status, priority, badge,
              ref_checkout_id, activated_at, title, detail_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, 'email_reply', 'active', 'high', '邮件待回', ?, ?, ?, ?, ?, ?)
          `).run(todoId, rootId, row.store_id || '', assignedSite, row.id, nowIso, todoTitle, todoDetail, nowIso, nowIso);
        }
      }
    });

    onBroadcast(rootId, { type: 'email:awaiting', customerId: rootId, threadId: row.id, awaitingReply: Boolean(nextAwaiting) });
    return { ok: true, threadId: row.id, awaitingReply: Boolean(nextAwaiting) };
  }

  function deleteEmailThread(user, threadId) {
    if (!user || user.role === 'tech' || user.role === 'supervisor') {
      throw Object.assign(new Error('当前角色无权删除邮件会话'), { status: 403, code: 'FORBIDDEN' });
    }
    const tid = String(threadId || '').trim();
    const row = db.prepare(`SELECT id, customer_id, store_id FROM crm_email_threads WHERE id = ?`).get(tid);
    if (!row) throw Object.assign(new Error('邮件会话不存在'), { status: 404, code: 'NOT_FOUND' });
    if (!canUserAccessCustomer(user, row.customer_id)) {
      throw Object.assign(new Error('无权删除该客户的邮件会话'), { status: 403, code: 'FORBIDDEN' });
    }

    const { rootId, memberIds } = resolveCluster(row.customer_id);
    const ph = memberIds.map(() => '?').join(', ');
    const likePattern = `%"threadId":"${tid}"%`;

    const result = withTransaction(db, () => {
      const storageKeys = db.prepare(`SELECT storage_key FROM crm_email_attachments WHERE thread_id = ? AND storage_key <> ''`).all(tid).map((r) => r.storage_key);
      const removedAttachments = db.prepare(`DELETE FROM crm_email_attachments WHERE thread_id = ?`).run(tid).changes;
      const removedMessages = db.prepare(`DELETE FROM crm_email_messages WHERE thread_id = ?`).run(tid).changes;
      const removedThreads = db.prepare(`DELETE FROM crm_email_threads WHERE id = ?`).run(tid).changes;
      const removedTimeline = db.prepare(`
        DELETE FROM crm_timeline_events
        WHERE category IN ('email_inbound', 'email_outbound')
          AND customer_id IN (${ph})
          AND meta_json LIKE ?
      `).run(...memberIds, likePattern).changes;
      const removedTodos = db.prepare(`
        DELETE FROM crm_todos
        WHERE kind = 'email_reply' AND ref_checkout_id = ?
      `).run(tid).changes;
      const removedNotifications = db.prepare(`
        DELETE FROM crm_notifications
        WHERE kind = 'email_inbound' AND payload_json LIKE ?
      `).run(likePattern).changes;
      return {
        storageKeys,
        removedAttachments,
        removedMessages,
        removedThreads,
        removedTimeline,
        removedTodos,
        removedNotifications,
      };
    });

    if (dataDir && result.storageKeys.length) {
      for (const sk of result.storageKeys) {
        try { crmEmail.deleteAttachmentBuffer(dataDir, sk); } catch {}
      }
    }

    onBroadcast(rootId, {
      type: 'email:deleted',
      customerId: rootId,
      threadId: tid,
      storeId: row.store_id || '',
    });

    return {
      ok: true,
      deleted: true,
      threadId: tid,
      customerId: rootId,
      removedMessages: result.removedMessages,
      removedAttachments: result.removedAttachments,
      removedTodos: result.removedTodos,
      removedNotifications: result.removedNotifications,
    };
  }

  // Marks an inbound phishing/spam thread: adds sender & reply-to addresses to persistent blocklist,
  // records an audit entry in crm_email_blocked_log, deletes the thread, and safely purges the customer
  // ONLY when it is a 0-order, 0-footprint, 0-WA, 0-phone, 0-remaining-thread, D-tier polluted shell.
  function markEmailThreadAsSpam(user, threadId, { blockDomain = false, reason = '' } = {}) {
    if (!user || user.role === 'tech') {
      throw Object.assign(new Error('当前角色无权标记钓鱼/垃圾邮件'), { status: 403, code: 'FORBIDDEN' });
    }
    const tid = String(threadId || '').trim();
    const row = db.prepare(`SELECT * FROM crm_email_threads WHERE id = ?`).get(tid);
    if (!row) throw Object.assign(new Error('邮件会话不存在'), { status: 404, code: 'NOT_FOUND' });
    if (!canUserAccessCustomer(user, row.customer_id)) {
      throw Object.assign(new Error('无权操作该客户的邮件会话'), { status: 403, code: 'FORBIDDEN' });
    }
    const vm = getViewerMode(user);
    const boundStores = getUserBoundStoreIds(user);
    if (vm.isCrossIsolated && Array.isArray(boundStores) && !boundStores.includes(row.store_id)) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }

    const { rootId, memberIds } = resolveCluster(row.customer_id);
    const ph = memberIds.map(() => '?').join(', ');
    const likePattern = `%"threadId":"${tid}"%`;
    const nowIso = new Date().toISOString();
    const actor = String(user.username || user.name || 'agent');
    const cleanReason = crmEmail.stripHeaderCtl(reason || '手动标记为钓鱼/垃圾邮件', 180);

    const out = withTransaction(db, () => {
      const inMsgs = db.prepare(`
        SELECT from_email, reply_to, from_name, to_email, subject, snippet, occurred_at
        FROM crm_email_messages
        WHERE thread_id = ? AND direction = 'inbound'
        ORDER BY occurred_at DESC
      `).all(tid);
      const emailCandidates = new Set();
      if (normalizeEmail(row.customer_email)) emailCandidates.add(normalizeEmail(row.customer_email));
      for (const m of inMsgs) {
        if (normalizeEmail(m.from_email)) emailCandidates.add(normalizeEmail(m.from_email));
        if (normalizeEmail(m.reply_to)) emailCandidates.add(normalizeEmail(m.reply_to));
      }

      const blockedEntries = [];
      const insBlock = db.prepare(`
        INSERT INTO crm_email_blocklist(id, match_type, match_value, category, reason, source, actor, created_at)
        VALUES (?, ?, ?, 'phishing', ?, 'manual', ?, ?)
        ON CONFLICT(match_value) DO UPDATE SET reason = excluded.reason, actor = excluded.actor
      `);
      for (const em of emailCandidates) {
        insBlock.run(`blk_${crypto.randomBytes(8).toString('hex')}`, 'email', em, cleanReason, actor, nowIso);
        blockedEntries.push(em);
        if (blockDomain) {
          const dom = crmEmail.emailDomainOf(em);
          if (dom && !crmEmail.PUBLIC_EMAIL_DOMAINS.has(dom)) {
            insBlock.run(`blk_${crypto.randomBytes(8).toString('hex')}`, 'domain', dom, `${cleanReason}（整域拉黑）`, actor, nowIso);
            blockedEntries.push(`@${dom}`);
          }
        }
      }

      const sample = inMsgs[0] || {};
      db.prepare(`
        INSERT INTO crm_email_blocked_log(
          id, event_id, store_id, store_domain, from_email, reply_to, from_name, to_email,
          subject, snippet, category, reason, rule_code, occurred_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'phishing', ?, 'manual_mark_spam', ?, ?)
      `).run(
        `eblk_${crypto.randomBytes(10).toString('hex')}`,
        `manual_${tid}`,
        row.store_id || '',
        row.store_domain || '',
        sample.from_email || row.customer_email || '',
        sample.reply_to || '',
        sample.from_name || '',
        sample.to_email || '',
        sample.subject || row.subject || '(No Subject)',
        sample.snippet || row.last_snippet || '',
        cleanReason,
        sample.occurred_at || row.last_message_at || nowIso,
        nowIso
      );

      const storageKeys = db.prepare(`SELECT storage_key FROM crm_email_attachments WHERE thread_id = ? AND storage_key <> ''`).all(tid).map((r) => r.storage_key);
      db.prepare(`DELETE FROM crm_email_attachments WHERE thread_id = ?`).run(tid);
      db.prepare(`DELETE FROM crm_email_messages WHERE thread_id = ?`).run(tid);
      db.prepare(`DELETE FROM crm_email_threads WHERE id = ?`).run(tid);
      db.prepare(`DELETE FROM crm_timeline_events WHERE category IN ('email_inbound', 'email_outbound') AND customer_id IN (${ph}) AND meta_json LIKE ?`).run(...memberIds, likePattern);
      db.prepare(`DELETE FROM crm_todos WHERE kind = 'email_reply' AND ref_checkout_id = ?`).run(tid);
      db.prepare(`DELETE FROM crm_notifications WHERE kind = 'email_inbound' AND payload_json LIKE ?`).run(likePattern);

      // Strict empty-shell check: purge customer ONLY when zero real business signals exist
      const hasNonD = Boolean(db.prepare(`SELECT 1 FROM crm_customers WHERE id IN (${ph}) AND tier <> 'D' LIMIT 1`).get(...memberIds));
      const orderCnt = Number(db.prepare(`SELECT COUNT(*) AS n FROM scrm_orders_mirror WHERE customer_id IN (${ph})`).get(...memberIds)?.n || 0);
      const legacyOrdCnt = Number(db.prepare(`SELECT COUNT(*) AS n FROM legacy_manual_orders WHERE customer_id IN (${ph})`).get(...memberIds)?.n || 0);
      const fpCnt = Number(db.prepare(`SELECT COUNT(*) AS n FROM crm_customer_fingerprints WHERE customer_id IN (${ph})`).get(...memberIds)?.n || 0);
      const waCnt = Number(db.prepare(`SELECT COUNT(*) AS n FROM crm_wa_touchpoints WHERE customer_id IN (${ph})`).get(...memberIds)?.n || 0);
      const phoneCnt = Number(db.prepare(`SELECT COUNT(*) AS n FROM crm_customer_identities WHERE customer_id IN (${ph}) AND kind = 'phone'`).get(...memberIds)?.n || 0);
      const remThreads = Number(db.prepare(`SELECT COUNT(*) AS n FROM crm_email_threads WHERE customer_id IN (${ph})`).get(...memberIds)?.n || 0);

      let customerPurged = false;
      if (!hasNonD && orderCnt === 0 && legacyOrdCnt === 0 && fpCnt === 0 && waCnt === 0 && phoneCnt === 0 && remThreads === 0) {
        db.prepare(`DELETE FROM crm_notifications WHERE customer_id IN (${ph})`).run(...memberIds);
        db.prepare(`DELETE FROM crm_tier_events WHERE customer_id IN (${ph})`).run(...memberIds);
        db.prepare(`DELETE FROM crm_customer_agent_profiles WHERE customer_id IN (${ph})`).run(...memberIds);
        db.prepare(`DELETE FROM crm_customer_collaborators WHERE customer_id IN (${ph})`).run(...memberIds);
        db.prepare(`DELETE FROM crm_revisit_throttle WHERE customer_id IN (${ph})`).run(...memberIds);
        db.prepare(`DELETE FROM crm_identity_links WHERE primary_customer_id IN (${ph}) OR linked_customer_id IN (${ph})`).run(...memberIds, ...memberIds);
        db.prepare(`DELETE FROM crm_todos WHERE customer_id IN (${ph})`).run(...memberIds);
        db.prepare(`DELETE FROM crm_timeline_events WHERE customer_id IN (${ph})`).run(...memberIds);
        db.prepare(`DELETE FROM crm_store_touchpoints WHERE customer_id IN (${ph})`).run(...memberIds);
        db.prepare(`DELETE FROM crm_customer_identities WHERE customer_id IN (${ph})`).run(...memberIds);
        db.prepare(`DELETE FROM crm_customers WHERE id IN (${ph})`).run(...memberIds);
        customerPurged = true;
      }

      return { storageKeys, blockedEntries, customerPurged };
    });

    if (dataDir && out.storageKeys.length) {
      for (const sk of out.storageKeys) {
        try { crmEmail.deleteAttachmentBuffer(dataDir, sk); } catch {}
      }
    }

    onBroadcast(rootId, { type: 'email:deleted', customerId: rootId, threadId: tid, storeId: row.store_id || '' });
    if (out.customerPurged) {
      onBroadcast(rootId, { type: 'customer:deleted', customerId: rootId });
    }
    return {
      ok: true,
      threadId: tid,
      customerId: rootId,
      blockedEntries: out.blockedEntries,
      customerPurged: out.customerPurged,
    };
  }

  function listBlockedEmails(user, { limit = 60 } = {}) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const vm = getViewerMode(user);
    const boundStores = getUserBoundStoreIds(user);
    const cap = Math.min(Math.max(1, Number(limit) || 60), 200);
    let logRows = [];
    let totalBlocked = 0;
    if (vm.isCrossIsolated && Array.isArray(boundStores)) {
      if (boundStores.length) {
        const bph = boundStores.map(() => '?').join(', ');
        totalBlocked = Number(db.prepare(`SELECT COUNT(*) AS n FROM crm_email_blocked_log WHERE store_id IN (${bph})`).get(...boundStores)?.n || 0);
        logRows = db.prepare(`SELECT * FROM crm_email_blocked_log WHERE store_id IN (${bph}) ORDER BY occurred_at DESC, created_at DESC LIMIT ?`).all(...boundStores, cap);
      }
    } else {
      totalBlocked = Number(db.prepare(`SELECT COUNT(*) AS n FROM crm_email_blocked_log`).get()?.n || 0);
      logRows = db.prepare(`SELECT * FROM crm_email_blocked_log ORDER BY occurred_at DESC, created_at DESC LIMIT ?`).all(cap);
    }
    const blRows = db.prepare(`SELECT * FROM crm_email_blocklist ORDER BY created_at DESC LIMIT 200`).all();
    return {
      totalBlocked,
      logs: logRows.map((r) => ({
        id: r.id,
        storeId: r.store_id,
        storeDomain: r.store_domain,
        fromEmail: vm.isMasked && r.from_email ? piiGuard.maskEmail(r.from_email) : r.from_email,
        replyTo: vm.isMasked && r.reply_to ? piiGuard.maskEmail(r.reply_to) : r.reply_to,
        fromName: r.from_name,
        toEmail: r.to_email,
        subject: r.subject,
        snippet: vm.bodyMasking ? piiGuard.maskBodyText(r.snippet) : r.snippet,
        category: r.category,
        reason: r.reason,
        ruleCode: r.rule_code,
        occurredAt: r.occurred_at,
      })),
      blocklist: blRows.map((b) => ({
        id: b.id,
        matchType: b.match_type,
        matchValue: vm.isMasked && b.match_type === 'email' ? piiGuard.maskEmail(b.match_value) : b.match_value,
        category: b.category,
        reason: b.reason,
        source: b.source,
        actor: b.actor,
        createdAt: b.created_at,
      })),
    };
  }

  function removeEmailBlocklistEntry(user, id) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const cleanId = String(id || '').trim();
    if (!cleanId) throw Object.assign(new Error('缺少黑名单 ID'), { status: 400 });
    const ch = db.prepare(`DELETE FROM crm_email_blocklist WHERE id = ?`).run(cleanId).changes;
    return { ok: true, id: cleanId, removed: ch > 0 };
  }

  function migrateExistingServiceEmails({ domains = null } = {}) {
    const allRules = listActiveServiceMailRules();
    const activeRules = Array.isArray(domains) && domains.length
      ? allRules.filter((r) => domains.includes(r.domain))
      : allRules;
    if (!activeRules.length) {
      return { ok: true, migratedMessages: 0, removedThreads: 0, purgedCustomers: 0, customerIds: [] };
    }

    const threadRows = db.prepare(`SELECT * FROM crm_email_threads ORDER BY last_message_at DESC`).all();
    const matchedThreads = [];
    for (const th of threadRows) {
      const msgs = db.prepare(`SELECT * FROM crm_email_messages WHERE thread_id = ? ORDER BY occurred_at ASC`).all(th.id);
      if (msgs.some((m) => m.direction === 'outbound')) continue;
      const addrSet = new Set();
      if (normalizeEmail(th.customer_email)) addrSet.add(normalizeEmail(th.customer_email));
      for (const m of msgs) {
        if (normalizeEmail(m.from_email)) addrSet.add(normalizeEmail(m.from_email));
        if (normalizeEmail(m.reply_to)) addrSet.add(normalizeEmail(m.reply_to));
      }
      const hit = crmEmail.matchServiceMailRule(Array.from(addrSet), activeRules);
      if (!hit) continue;
      matchedThreads.push({ th, msgs, hit });
    }
    if (!matchedThreads.length) {
      return { ok: true, migratedMessages: 0, removedThreads: 0, purgedCustomers: 0, customerIds: [] };
    }

    const nowIso = new Date().toISOString();
    const allStorageKeys = [];
    const purgedCustomerIds = [];
    const affectedStoreIds = new Set();
    let migratedMessages = 0;
    let removedThreads = 0;

    withTransaction(db, () => {
      const candidateRoots = new Set();
      for (const { th, msgs, hit } of matchedThreads) {
        const { rootId, memberIds } = resolveCluster(th.customer_id);
        const ph = memberIds.map(() => '?').join(', ');
        // Strict guard: never sweep emails belonging to a real customer with orders, WA, footprints, phone, or non-D tier
        const hasNonD = Boolean(db.prepare(`SELECT 1 FROM crm_customers WHERE id IN (${ph}) AND tier <> 'D' LIMIT 1`).get(...memberIds));
        const orderCnt = Number(db.prepare(`SELECT COUNT(*) AS n FROM scrm_orders_mirror WHERE customer_id IN (${ph})`).get(...memberIds)?.n || 0);
        const legacyOrdCnt = Number(db.prepare(`SELECT COUNT(*) AS n FROM legacy_manual_orders WHERE customer_id IN (${ph})`).get(...memberIds)?.n || 0);
        const fpCnt = Number(db.prepare(`SELECT COUNT(*) AS n FROM crm_customer_fingerprints WHERE customer_id IN (${ph})`).get(...memberIds)?.n || 0);
        const waCnt = Number(db.prepare(`SELECT COUNT(*) AS n FROM crm_wa_touchpoints WHERE customer_id IN (${ph})`).get(...memberIds)?.n || 0);
        const phoneCnt = Number(db.prepare(`SELECT COUNT(*) AS n FROM crm_customer_identities WHERE customer_id IN (${ph}) AND kind = 'phone'`).get(...memberIds)?.n || 0);
        const outCnt = Number(db.prepare(`SELECT COUNT(*) AS n FROM crm_email_messages WHERE customer_id IN (${ph}) AND direction = 'outbound'`).get(...memberIds)?.n || 0);
        if (hasNonD || orderCnt > 0 || legacyOrdCnt > 0 || fpCnt > 0 || waCnt > 0 || phoneCnt > 0 || outCnt > 0) {
          continue;
        }

        for (const m of msgs) {
          const rfc = String(m.rfc_message_id || '').trim();
          const evKey = `migrated_emsg_${m.id}`;
          const dup = rfc
            ? db.prepare(`SELECT id FROM crm_email_service_messages WHERE LOWER(rfc_message_id) = LOWER(?) OR event_id = ? LIMIT 1`).get(rfc, evKey)
            : db.prepare(`SELECT id FROM crm_email_service_messages WHERE event_id = ? LIMIT 1`).get(evKey);
          if (!dup) {
            const svcMsgId = `esvc_${crypto.randomBytes(12).toString('hex')}`;
            db.prepare(`
              INSERT INTO crm_email_service_messages(
                id, event_id, store_id, store_domain, service_key, service_label,
                from_email, reply_to, from_name, to_email, subject, rfc_message_id,
                text_body, html_body, snippet, unread, occurred_at, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              svcMsgId,
              evKey,
              th.store_id || m.store_id || '',
              th.store_domain || '',
              hit.serviceKey,
              hit.serviceLabel,
              m.from_email || th.customer_email || '',
              m.reply_to || '',
              m.from_name || '',
              m.to_email || th.last_to_email || '',
              m.subject || th.subject || '(No Subject)',
              rfc,
              m.text_body || '',
              m.html_body || '',
              m.snippet || th.last_snippet || '',
              th.unread_count > 0 ? 1 : 0,
              m.occurred_at || th.last_message_at || nowIso,
              m.created_at || nowIso
            );
            migratedMessages += 1;
            if (th.store_id) affectedStoreIds.add(th.store_id);
          }
        }

        const likePattern = `%"threadId":"${th.id}"%`;
        const skRows = db.prepare(`SELECT storage_key FROM crm_email_attachments WHERE thread_id = ? AND storage_key <> ''`).all(th.id);
        for (const r of skRows) allStorageKeys.push(r.storage_key);
        db.prepare(`DELETE FROM crm_email_attachments WHERE thread_id = ?`).run(th.id);
        db.prepare(`DELETE FROM crm_email_messages WHERE thread_id = ?`).run(th.id);
        db.prepare(`DELETE FROM crm_email_threads WHERE id = ?`).run(th.id);
        db.prepare(`DELETE FROM crm_timeline_events WHERE category IN ('email_inbound', 'email_outbound') AND customer_id IN (${ph}) AND meta_json LIKE ?`).run(...memberIds, likePattern);
        db.prepare(`DELETE FROM crm_todos WHERE kind = 'email_reply' AND ref_checkout_id = ?`).run(th.id);
        db.prepare(`DELETE FROM crm_notifications WHERE kind = 'email_inbound' AND payload_json LIKE ?`).run(likePattern);
        removedThreads += 1;
        candidateRoots.add(rootId);
      }

      for (const rootId of candidateRoots) {
        const { memberIds } = resolveCluster(rootId);
        if (!memberIds.length) continue;
        const ph = memberIds.map(() => '?').join(', ');
        const remThreads = Number(db.prepare(`SELECT COUNT(*) AS n FROM crm_email_threads WHERE customer_id IN (${ph})`).get(...memberIds)?.n || 0);
        if (remThreads > 0) continue;
        db.prepare(`DELETE FROM crm_notifications WHERE customer_id IN (${ph})`).run(...memberIds);
        db.prepare(`DELETE FROM crm_tier_events WHERE customer_id IN (${ph})`).run(...memberIds);
        db.prepare(`DELETE FROM crm_customer_agent_profiles WHERE customer_id IN (${ph})`).run(...memberIds);
        db.prepare(`DELETE FROM crm_customer_collaborators WHERE customer_id IN (${ph})`).run(...memberIds);
        db.prepare(`DELETE FROM crm_revisit_throttle WHERE customer_id IN (${ph})`).run(...memberIds);
        db.prepare(`DELETE FROM crm_identity_links WHERE primary_customer_id IN (${ph}) OR linked_customer_id IN (${ph})`).run(...memberIds, ...memberIds);
        db.prepare(`DELETE FROM crm_todos WHERE customer_id IN (${ph})`).run(...memberIds);
        db.prepare(`DELETE FROM crm_timeline_events WHERE customer_id IN (${ph})`).run(...memberIds);
        db.prepare(`DELETE FROM crm_store_touchpoints WHERE customer_id IN (${ph})`).run(...memberIds);
        db.prepare(`DELETE FROM crm_customer_identities WHERE customer_id IN (${ph})`).run(...memberIds);
        db.prepare(`DELETE FROM crm_customers WHERE id IN (${ph})`).run(...memberIds);
        purgedCustomerIds.push(rootId);
      }
    });

    if (dataDir && allStorageKeys.length) {
      for (const sk of allStorageKeys) {
        try { crmEmail.deleteAttachmentBuffer(dataDir, sk); } catch {}
      }
    }
    for (const cid of purgedCustomerIds) {
      onBroadcast(cid, { type: 'customer:deleted', customerId: cid });
    }
    if (migratedMessages > 0) {
      const targetOwners = [];
      for (const sid of affectedStoreIds) {
        if (typeof resolveStoreNotificationTargets === 'function') {
          for (const t of resolveStoreNotificationTargets(sid, '', '')) targetOwners.push(t);
        }
      }
      onNotify({ targetOwners: Array.from(new Set(targetOwners)) }, { type: 'email:service_received', migratedMessages });
    }
    return {
      ok: true,
      migratedMessages,
      removedThreads,
      purgedCustomers: purgedCustomerIds.length,
      customerIds: purgedCustomerIds,
    };
  }

  function runServiceMailAutoMigration() {
    ensureDefaultServiceMailRules();
    const done = db.prepare(`SELECT value FROM crm_sync_state WHERE key = ?`).get(SERVICE_MIGRATED_KEY);
    if (done) return { skipped: true };
    const res = migrateExistingServiceEmails();
    const nowIso = new Date().toISOString();
    db.prepare(`
      INSERT OR REPLACE INTO crm_sync_state(key, value, updated_at)
      VALUES (?, ?, ?)
    `).run(SERVICE_MIGRATED_KEY, JSON.stringify({ migratedMessages: res.migratedMessages, purgedCustomers: res.purgedCustomers, at: nowIso }), nowIso);
    return res;
  }

  function assertServiceEmailAccess(user, row) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const boundStores = getUserBoundStoreIds(user);
    if (Array.isArray(boundStores) && !boundStores.includes(row.store_id)) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
  }

  function listServiceEmails(user, { serviceKey = 'all', storeId = '', unreadOnly = false, q = '', limit = 80, offset = 0 } = {}) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const rules = listActiveServiceMailRules();
    const boundStores = getUserBoundStoreIds(user);
    const cleanSvc = String(serviceKey || 'all').trim().toLowerCase();
    const cleanStore = String(storeId || '').trim().toLowerCase();
    const cleanQ = String(q || '').trim().toLowerCase();
    const cap = Math.max(1, Math.min(200, Number(limit) || 80));
    const skip = Math.max(0, Number(offset) || 0);

    let rows = [];
    if (Array.isArray(boundStores)) {
      if (boundStores.length) {
        const ph = boundStores.map(() => '?').join(', ');
        rows = db.prepare(`
          SELECT * FROM crm_email_service_messages
          WHERE parent_id = '' AND store_id IN (${ph})
          ORDER BY occurred_at DESC, created_at DESC
          LIMIT 500
        `).all(...boundStores);
      }
    } else {
      rows = db.prepare(`
        SELECT * FROM crm_email_service_messages
        WHERE parent_id = ''
        ORDER BY occurred_at DESC, created_at DESC
        LIMIT 500
      `).all();
    }

    // Aggregate replies (outbound & vendor follow-up inbound) onto their root service mail conversation
    const replyMetaMap = new Map();
    if (rows.length) {
      const rids = rows.map((r) => r.id);
      const rph = rids.map(() => '?').join(', ');
      const chRows = db.prepare(`
        SELECT parent_id, direction, snippet, unread, occurred_at
        FROM crm_email_service_messages
        WHERE parent_id IN (${rph})
        ORDER BY occurred_at ASC, created_at ASC
      `).all(...rids);
      for (const ch of chRows) {
        let meta = replyMetaMap.get(ch.parent_id);
        if (!meta) {
          meta = { replyCount: 0, hasOutboundReply: false, anyUnread: false, lastOccurredAt: '', lastSnippet: '' };
          replyMetaMap.set(ch.parent_id, meta);
        }
        meta.replyCount += 1;
        if (ch.direction === 'outbound') meta.hasOutboundReply = true;
        if (ch.unread) meta.anyUnread = true;
        if (!meta.lastOccurredAt || ch.occurred_at >= meta.lastOccurredAt) {
          meta.lastOccurredAt = ch.occurred_at;
          meta.lastSnippet = ch.snippet || meta.lastSnippet;
        }
      }
    }

    const bySvcMap = new Map();
    for (const r of rules) {
      if (!bySvcMap.has(r.serviceKey)) {
        bySvcMap.set(r.serviceKey, { key: r.serviceKey, label: r.serviceLabel, total: 0, unread: 0 });
      }
    }
    const counts = { all: 0, unread: 0, byService: [] };
    const matched = [];
    for (const r of rows) {
      if (cleanStore && cleanStore !== 'all' && String(r.store_id || '').toLowerCase() !== cleanStore) continue;
      const meta = replyMetaMap.get(r.id);
      const isUnread = Boolean(r.unread || meta?.anyUnread);
      const sk = String(r.service_key || 'custom').toLowerCase();
      const sl = r.service_label || sk;
      if (!bySvcMap.has(sk)) bySvcMap.set(sk, { key: sk, label: sl, total: 0, unread: 0 });
      const bucket = bySvcMap.get(sk);
      bucket.total += 1;
      counts.all += 1;
      if (isUnread) {
        bucket.unread += 1;
        counts.unread += 1;
      }
      if (cleanSvc && cleanSvc !== 'all' && sk !== cleanSvc) continue;
      if (unreadOnly && !isUnread) continue;
      if (cleanQ) {
        const hay = `${r.service_label} ${r.from_name} ${r.from_email} ${r.to_email} ${r.subject} ${r.snippet} ${meta?.lastSnippet || ''} ${r.store_domain}`.toLowerCase();
        if (!hay.includes(cleanQ)) continue;
      }
      const formatted = formatServiceEmailRow(r, { includeBodies: false });
      formatted.unread = isUnread;
      formatted.replyCount = meta?.replyCount || 0;
      formatted.hasOutboundReply = Boolean(meta?.hasOutboundReply);
      formatted.lastOccurredAt = (meta?.lastOccurredAt && meta.lastOccurredAt > formatted.occurredAt) ? meta.lastOccurredAt : formatted.occurredAt;
      if (meta?.lastSnippet) formatted.lastSnippet = meta.lastSnippet;
      matched.push(formatted);
    }
    matched.sort((a, b) => String(b.lastOccurredAt || b.occurredAt || '').localeCompare(String(a.lastOccurredAt || a.occurredAt || '')));
    counts.byService = Array.from(bySvcMap.values());
    const storeMeta = buildAvailableChannelsForUser(user, []);
    return {
      items: matched.slice(skip, skip + cap),
      total: matched.length,
      counts,
      rules,
      availableChannels: storeMeta.channels,
      globalPolicy: storeMeta.globalPolicy,
    };
  }

  function getServiceEmail(user, id, { markRead = true } = {}) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const cleanId = String(id || '').trim();
    const hit = db.prepare(`SELECT * FROM crm_email_service_messages WHERE id = ?`).get(cleanId);
    if (!hit) throw Object.assign(new Error('工具邮件不存在'), { status: 404, code: 'NOT_FOUND' });
    const rootId = hit.parent_id || hit.id;
    const row = rootId === hit.id ? hit : (db.prepare(`SELECT * FROM crm_email_service_messages WHERE id = ?`).get(rootId) || hit);
    assertServiceEmailAccess(user, row);
    let effective = row;
    if (markRead) {
      try {
        db.prepare(`UPDATE crm_email_service_messages SET unread = 0 WHERE id = ? OR parent_id = ?`).run(row.id, row.id);
        effective = { ...row, unread: 0 };
      } catch {}
    }
    const childRows = db.prepare(`
      SELECT * FROM crm_email_service_messages
      WHERE parent_id = ?
      ORDER BY occurred_at ASC, created_at ASC
    `).all(row.id);
    const storeMeta = buildAvailableChannelsForUser(user, row.store_id ? [row.store_id] : []);
    return {
      item: formatServiceEmailRow(effective, { includeBodies: true }),
      replies: childRows.map((c) => formatServiceEmailRow(c, { includeBodies: true })),
      availableChannels: storeMeta.channels,
      globalPolicy: storeMeta.globalPolicy,
    };
  }

  function markServiceEmailRead(user, id, { unread = false } = {}) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const cleanId = String(id || '').trim();
    const hit = db.prepare(`SELECT * FROM crm_email_service_messages WHERE id = ?`).get(cleanId);
    if (!hit) throw Object.assign(new Error('工具邮件不存在'), { status: 404, code: 'NOT_FOUND' });
    const rootId = hit.parent_id || hit.id;
    const row = rootId === hit.id ? hit : (db.prepare(`SELECT * FROM crm_email_service_messages WHERE id = ?`).get(rootId) || hit);
    assertServiceEmailAccess(user, row);
    const nextVal = unread ? 1 : 0;
    db.prepare(`UPDATE crm_email_service_messages SET unread = ? WHERE id = ?`).run(nextVal, row.id);
    if (!nextVal) {
      db.prepare(`UPDATE crm_email_service_messages SET unread = 0 WHERE parent_id = ?`).run(row.id);
    }
    return { ok: true, id: row.id, unread: Boolean(nextVal) };
  }

  function deleteServiceEmail(user, id) {
    if (!user || user.role === 'tech' || user.role === 'supervisor') {
      throw Object.assign(new Error('当前角色无权删除工具邮件'), { status: 403, code: 'FORBIDDEN' });
    }
    const cleanId = String(id || '').trim();
    const row = db.prepare(`SELECT * FROM crm_email_service_messages WHERE id = ?`).get(cleanId);
    if (!row) throw Object.assign(new Error('工具邮件不存在'), { status: 404, code: 'NOT_FOUND' });
    assertServiceEmailAccess(user, row);
    withTransaction(db, () => {
      db.prepare(`DELETE FROM crm_email_service_messages WHERE parent_id = ?`).run(cleanId);
      db.prepare(`DELETE FROM crm_email_service_messages WHERE id = ?`).run(cleanId);
    });
    return { ok: true, deleted: true, id: cleanId };
  }

  async function replyServiceEmail(user, id, input = {}, { fetchImpl = defaultFetchImpl } = {}) {
    if (!user || user.role === 'tech' || user.role === 'supervisor') {
      throw Object.assign(new Error('当前角色无权回复工具服务邮件'), { status: 403, code: 'FORBIDDEN' });
    }
    const cleanId = String(id || '').trim();
    const hit = db.prepare(`SELECT * FROM crm_email_service_messages WHERE id = ?`).get(cleanId);
    if (!hit) throw Object.assign(new Error('工具邮件不存在'), { status: 404, code: 'NOT_FOUND' });
    const rootId = hit.parent_id || hit.id;
    const rootRow = rootId === hit.id ? hit : (db.prepare(`SELECT * FROM crm_email_service_messages WHERE id = ?`).get(rootId) || hit);
    assertServiceEmailAccess(user, rootRow);

    const toEmail = normalizeEmail(input.toEmail || rootRow.reply_to || rootRow.from_email);
    if (!toEmail) {
      throw Object.assign(new Error('请填写有效的收件人邮箱地址'), { status: 400, code: 'MISSING_EMAIL' });
    }

    const reqStoreId = String(input.storeId || rootRow.store_id || '').trim().toLowerCase();
    if (!reqStoreId) {
      throw Object.assign(new Error('请选择发件店铺域名'), { status: 400, code: 'MISSING_STORE' });
    }
    const bound = getUserBoundStoreIds(user);
    if (bound !== null && !bound.includes(reqStoreId)) {
      throw Object.assign(new Error('无权使用该店铺域名发信'), { status: 403, code: 'FORBIDDEN_STORE' });
    }

    const subjectRaw = crmEmail.stripHeaderCtl(
      input.subject !== undefined && String(input.subject).trim()
        ? input.subject
        : (/^re:/i.test(rootRow.subject || '') ? rootRow.subject : `Re: ${rootRow.subject || '(No Subject)'}`),
      240
    );
    if (!subjectRaw) {
      throw Object.assign(new Error('请输入邮件主题'), { status: 400, code: 'MISSING_SUBJECT' });
    }

    const textBody = String(input.text ?? input.body ?? '').replace(/\r\n?/g, '\n').trim();
    const rawHtmlInput = String(input.html || '').trim();
    if (!textBody && !rawHtmlInput) {
      throw Object.assign(new Error('请输入回复正文'), { status: 400, code: 'MISSING_BODY' });
    }
    if (textBody.length > 100_000 || rawHtmlInput.length > 200_000) {
      throw Object.assign(new Error('邮件正文过长'), { status: 400, code: 'BODY_TOO_LONG' });
    }

    const { config: emailCfg, channel } = crmEmail.resolveRawChannelForSend(dataDir, reqStoreId);
    if (!channel || !channel.enabled || !channel.accountId || !channel.apiToken) {
      throw Object.assign(
        new Error(`店铺「${reqStoreId}」尚未在运维后台 /tech/email 配置并启用 Cloudflare 发信通道`),
        { status: 400, code: 'EMAIL_CHANNEL_NOT_CONFIGURED' }
      );
    }

    let sender;
    try {
      sender = crmEmail.resolveSenderIdentity(channel, emailCfg.global, {
        agentEnglishName: input.agentEnglishName || '',
        senderPrefix: input.senderPrefix || '',
        senderMode: input.senderMode || '',
      });
    } catch (err) {
      throw Object.assign(err, { status: err.code === 'forbidden-prefix' ? 403 : 400 });
    }

    let attachments = [];
    try {
      attachments = crmEmail.validateAndDecodeAttachments(input.attachments || [], {
        direction: 'outbound',
        maxCount: emailCfg.global.maxAttachments,
        maxBytes: emailCfg.global.maxAttachmentBytes,
        maxTotalBytes: crmEmail.DEFAULT_MAX_TOTAL_BYTES,
      });
    } catch (err) {
      throw Object.assign(err, { status: 400 });
    }

    // Build RFC 5322 threading headers strictly from crm_email_service_messages (never touching crm_email_threads)
    const chainRows = db.prepare(`
      SELECT rfc_message_id FROM crm_email_service_messages
      WHERE (id = ? OR parent_id = ?) AND rfc_message_id <> ''
      ORDER BY occurred_at ASC, created_at ASC
    `).all(rootId, rootId);
    const refsList = [];
    const refsSeen = new Set();
    for (const cr of chainRows) {
      const mid = crmEmail.normalizeMessageId(cr.rfc_message_id);
      if (mid && !refsSeen.has(mid.toLowerCase())) {
        refsSeen.add(mid.toLowerCase());
        refsList.push(mid);
      }
    }
    const inReplyTo = refsList.length ? refsList[refsList.length - 1] : '';
    const headers = {};
    if (inReplyTo) headers['In-Reply-To'] = inReplyTo;
    if (refsList.length) headers.References = refsList.slice(-12).join(' ');

    const finalText = textBody || crmEmail.htmlToPlainText(rawHtmlInput);
    const finalHtml = rawHtmlInput
      ? crmEmail.buildOutboundHtml({
          text: finalText,
          html: rawHtmlInput,
          senderName: sender.name,
          brandName: sender.brandName,
          unsubUrl: '',
        })
      : '';

    const sendRes = await crmEmail.sendViaCloudflare({
      accountId: channel.accountId,
      apiToken: channel.apiToken,
      fromEmail: sender.address,
      fromName: sender.name,
      to: [toEmail],
      replyTo: sender.replyTo,
      subject: subjectRaw,
      text: finalText,
      html: finalHtml,
      headers,
      attachments,
      fetchImpl,
    });

    if (!sendRes.ok) {
      throw Object.assign(
        new Error(sendRes.errorMessage || `Cloudflare 发信失败 (HTTP ${sendRes.status || 502})`),
        { status: sendRes.status && sendRes.status >= 400 && sendRes.status < 500 ? sendRes.status : 502, code: 'CLOUDFLARE_SEND_FAILED' }
      );
    }

    const nowIso = new Date().toISOString();
    const replyId = `esvc_${crypto.randomBytes(12).toString('hex')}`;
    const rfcMessageId = sendRes.rfcMessageId || '';
    const snippet = finalText.replace(/\s+/g, ' ').trim().slice(0, 200) || subjectRaw.slice(0, 120);
    const actor = String(user.name || user.username || 'agent');
    const attMeta = attachments.map((a) => ({
      filename: a.filename,
      contentType: a.contentType,
      sizeBytes: a.sizeBytes,
    }));

    withTransaction(db, () => {
      db.prepare(`
        INSERT INTO crm_email_service_messages(
          id, event_id, store_id, store_domain, service_key, service_label,
          direction, parent_id, in_reply_to, actor,
          from_email, reply_to, from_name, to_email, subject, rfc_message_id,
          text_body, html_body, snippet, attachments_json, send_status, send_error,
          unread, occurred_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'outbound', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'sent', '', 0, ?, ?)
      `).run(
        replyId,
        `svc_out_${replyId}`,
        reqStoreId,
        channel.emailDomain || rootRow.store_domain || '',
        rootRow.service_key || 'custom',
        rootRow.service_label || '工具邮件',
        rootId,
        inReplyTo,
        actor,
        sender.address,
        sender.replyTo || '',
        sender.name || '',
        toEmail,
        subjectRaw,
        rfcMessageId,
        finalText,
        finalHtml,
        snippet,
        JSON.stringify(attMeta),
        nowIso,
        nowIso
      );
      db.prepare(`UPDATE crm_email_service_messages SET unread = 0 WHERE id = ? OR parent_id = ?`).run(rootId, rootId);
    });

    const savedRow = db.prepare(`SELECT * FROM crm_email_service_messages WHERE id = ?`).get(replyId);
    if (typeof resolveStoreNotificationTargets === 'function') {
      const targetOwners = resolveStoreNotificationTargets(reqStoreId, '', '');
      onNotify({ targetOwners }, { type: 'email:service_received', serviceMessageId: replyId, rootId, direction: 'outbound', storeId: reqStoreId });
    }
    return {
      ok: true,
      reply: formatServiceEmailRow(savedRow, { includeBodies: true }),
      sender: { address: sender.address, name: sender.name },
      providerMessageId: sendRes.providerMessageId || '',
    };
  }

  function addServiceMailRule(user, { domain = '', serviceLabel = '', migrateExisting = true } = {}) {
    if (!user || user.role === 'tech' || user.role === 'supervisor') {
      throw Object.assign(new Error('当前角色无权修改工具分流域名'), { status: 403, code: 'FORBIDDEN' });
    }
    const normDom = crmEmail.normalizeServiceDomain(domain);
    if (!normDom) {
      throw Object.assign(new Error('请输入有效的发件域名（例如 stripe.com 或 mail.apollo.io）'), { status: 400, code: 'INVALID_DOMAIN' });
    }
    if (crmEmail.PUBLIC_EMAIL_DOMAINS.has(normDom)) {
      throw Object.assign(new Error(`公共个人邮箱域名（${normDom}）不可设为工具服务分流域，以免误分流真实客户`), { status: 400, code: 'PUBLIC_DOMAIN_FORBIDDEN' });
    }
    ensureDefaultServiceMailRules();
    const meta = crmEmail.deriveServiceMetaFromDomain(normDom, serviceLabel);
    const nowIso = new Date().toISOString();
    const actor = String(user.username || user.name || 'agent');
    const ruleId = `svcr_${crypto.randomBytes(8).toString('hex')}`;
    db.prepare(`
      INSERT INTO crm_email_service_rules(id, domain, service_key, service_label, is_builtin, actor, created_at)
      VALUES (?, ?, ?, ?, 0, ?, ?)
      ON CONFLICT(domain) DO UPDATE SET
        service_key = excluded.service_key,
        service_label = excluded.service_label,
        actor = excluded.actor
    `).run(ruleId, normDom, meta.serviceKey, meta.serviceLabel, actor, nowIso);
    const saved = db.prepare(`SELECT * FROM crm_email_service_rules WHERE domain = ?`).get(normDom);
    const mig = migrateExisting !== false ? migrateExistingServiceEmails({ domains: [normDom] }) : { migratedMessages: 0, purgedCustomers: 0 };
    return {
      ok: true,
      rule: {
        id: saved.id,
        domain: saved.domain,
        serviceKey: saved.service_key,
        serviceLabel: saved.service_label,
        isBuiltin: Boolean(saved.is_builtin),
        actor: saved.actor,
        createdAt: saved.created_at,
      },
      rules: listActiveServiceMailRules(),
      migratedMessages: mig.migratedMessages || 0,
      purgedCustomers: mig.purgedCustomers || 0,
    };
  }

  function removeServiceMailRule(user, id) {
    if (!user || user.role === 'tech' || user.role === 'supervisor') {
      throw Object.assign(new Error('当前角色无权删除工具分流域名'), { status: 403, code: 'FORBIDDEN' });
    }
    const cleanId = String(id || '').trim();
    if (!cleanId) throw Object.assign(new Error('缺少分流规则 ID'), { status: 400 });
    ensureDefaultServiceMailRules();
    const ch = db.prepare(`DELETE FROM crm_email_service_rules WHERE id = ?`).run(cleanId).changes;
    return { ok: true, id: cleanId, removed: ch > 0, rules: listActiveServiceMailRules() };
  }

  function listBusinessEmails(user, { senderDomain = 'all', unreadOnly = false, q = '', limit = 80, offset = 0 } = {}) {
    assertBusinessMailboxAccess(user);
    const cleanDom = String(senderDomain || 'all').trim().toLowerCase();
    const cleanQ = String(q || '').trim().toLowerCase();
    const cap = Math.max(1, Math.min(200, Number(limit) || 80));
    const skip = Math.max(0, Number(offset) || 0);

    const rows = db.prepare(`
      SELECT * FROM crm_email_business_messages
      WHERE mailbox = ? AND parent_id = ''
      ORDER BY occurred_at DESC, created_at DESC
      LIMIT 500
    `).all(BUSINESS_MAILBOX_ADDRESS);

    const threadMetaMap = new Map();
    if (rows.length) {
      const rids = rows.map((r) => r.id);
      const rph = rids.map(() => '?').join(', ');
      const chRows = db.prepare(`
        SELECT parent_id, from_email, from_name, header_to, sender_domain, snippet, unread, occurred_at
        FROM crm_email_business_messages
        WHERE parent_id IN (${rph})
        ORDER BY occurred_at ASC, created_at ASC
      `).all(...rids);
      for (const ch of chRows) {
        let meta = threadMetaMap.get(ch.parent_id);
        if (!meta) {
          meta = { replyCount: 0, anyUnread: false, lastOccurredAt: '', lastSnippet: '', lastFromEmail: '', lastFromName: '', extraHay: [], domains: new Set() };
          threadMetaMap.set(ch.parent_id, meta);
        }
        meta.replyCount += 1;
        if (ch.unread) meta.anyUnread = true;
        if (ch.sender_domain) meta.domains.add(String(ch.sender_domain).toLowerCase());
        meta.extraHay.push(`${ch.from_name || ''} ${ch.from_email || ''} ${ch.header_to || ''} ${ch.snippet || ''}`);
        if (!meta.lastOccurredAt || ch.occurred_at >= meta.lastOccurredAt) {
          meta.lastOccurredAt = ch.occurred_at;
          meta.lastSnippet = ch.snippet || meta.lastSnippet;
          meta.lastFromEmail = ch.from_email || meta.lastFromEmail;
          meta.lastFromName = ch.from_name || meta.lastFromName;
        }
      }
    }

    const byDomMap = new Map();
    const counts = { all: 0, unread: 0, byDomain: [] };
    const matched = [];
    for (const r of rows) {
      const meta = threadMetaMap.get(r.id);
      const isUnread = Boolean(r.unread || meta?.anyUnread);
      const rootDom = String(r.sender_domain || crmEmail.emailDomainOf(r.from_email) || 'other').toLowerCase();
      counts.all += 1;
      if (isUnread) counts.unread += 1;
      if (!byDomMap.has(rootDom)) byDomMap.set(rootDom, { domain: rootDom, total: 0, unread: 0 });
      const domBucket = byDomMap.get(rootDom);
      domBucket.total += 1;
      if (isUnread) domBucket.unread += 1;

      if (cleanDom && cleanDom !== 'all') {
        const hasDom = rootDom === cleanDom || Boolean(meta?.domains?.has(cleanDom));
        if (!hasDom) continue;
      }
      if (unreadOnly && !isUnread) continue;
      if (cleanQ) {
        const hay = `${r.from_name} ${r.from_email} ${r.header_to} ${r.header_cc} ${rootDom} ${r.subject} ${r.snippet} ${meta?.lastSnippet || ''} ${(meta?.extraHay || []).join(' ')}`.toLowerCase();
        if (!hay.includes(cleanQ)) continue;
      }
      const formatted = formatBusinessEmailRow(r, { includeBodies: false });
      formatted.unread = isUnread;
      formatted.messageCount = 1 + (meta?.replyCount || 0);
      formatted.lastOccurredAt = (meta?.lastOccurredAt && meta.lastOccurredAt > formatted.occurredAt) ? meta.lastOccurredAt : formatted.occurredAt;
      if (meta?.lastSnippet) formatted.lastSnippet = meta.lastSnippet;
      if (meta?.lastFromEmail) formatted.lastFromEmail = meta.lastFromEmail;
      if (meta?.lastFromName) formatted.lastFromName = meta.lastFromName;
      matched.push(formatted);
    }
    matched.sort((a, b) => String(b.lastOccurredAt || b.occurredAt || '').localeCompare(String(a.lastOccurredAt || a.occurredAt || '')));
    counts.byDomain = Array.from(byDomMap.values()).sort((a, b) => b.total - a.total || a.domain.localeCompare(b.domain));
    return {
      mailbox: BUSINESS_MAILBOX_ADDRESS,
      storeId: BUSINESS_MAILBOX_STORE_ID,
      items: matched.slice(skip, skip + cap),
      total: matched.length,
      counts,
    };
  }

  function getBusinessEmail(user, id, { markRead = true } = {}) {
    assertBusinessMailboxAccess(user);
    const cleanId = String(id || '').trim();
    const hit = db.prepare(`SELECT * FROM crm_email_business_messages WHERE id = ? AND mailbox = ?`).get(cleanId, BUSINESS_MAILBOX_ADDRESS);
    if (!hit) throw Object.assign(new Error('商务抄送邮件不存在'), { status: 404, code: 'NOT_FOUND' });
    const rootId = hit.parent_id || hit.id;
    const row = rootId === hit.id
      ? hit
      : (db.prepare(`SELECT * FROM crm_email_business_messages WHERE id = ?`).get(rootId) || hit);
    let effective = row;
    if (markRead) {
      try {
        db.prepare(`UPDATE crm_email_business_messages SET unread = 0 WHERE id = ? OR parent_id = ?`).run(row.id, row.id);
        effective = { ...row, unread: 0 };
      } catch {}
    }
    const childRows = db.prepare(`
      SELECT * FROM crm_email_business_messages
      WHERE parent_id = ?
      ORDER BY occurred_at ASC, created_at ASC
    `).all(row.id);
    const rootFormatted = formatBusinessEmailRow(effective, { includeBodies: true });
    const childFormatted = childRows.map((c) => formatBusinessEmailRow(markRead ? { ...c, unread: 0 } : c, { includeBodies: true }));
    return {
      mailbox: BUSINESS_MAILBOX_ADDRESS,
      item: rootFormatted,
      messages: [rootFormatted, ...childFormatted],
    };
  }

  function markBusinessEmailRead(user, id, { unread = false } = {}) {
    assertBusinessMailboxAccess(user);
    const cleanId = String(id || '').trim();
    const hit = db.prepare(`SELECT * FROM crm_email_business_messages WHERE id = ? AND mailbox = ?`).get(cleanId, BUSINESS_MAILBOX_ADDRESS);
    if (!hit) throw Object.assign(new Error('商务抄送邮件不存在'), { status: 404, code: 'NOT_FOUND' });
    const rootId = hit.parent_id || hit.id;
    const nextVal = unread ? 1 : 0;
    db.prepare(`UPDATE crm_email_business_messages SET unread = ? WHERE id = ?`).run(nextVal, rootId);
    if (!nextVal) {
      db.prepare(`UPDATE crm_email_business_messages SET unread = 0 WHERE parent_id = ?`).run(rootId);
    }
    return { ok: true, id: rootId, unread: Boolean(nextVal) };
  }

  function deleteBusinessEmail(user, id) {
    if (!user || user.role === 'tech' || user.role === 'supervisor') {
      throw Object.assign(new Error('当前角色无权删除商务抄送邮件'), { status: 403, code: 'FORBIDDEN' });
    }
    assertBusinessMailboxAccess(user);
    const cleanId = String(id || '').trim();
    const hit = db.prepare(`SELECT * FROM crm_email_business_messages WHERE id = ? AND mailbox = ?`).get(cleanId, BUSINESS_MAILBOX_ADDRESS);
    if (!hit) throw Object.assign(new Error('商务抄送邮件不存在'), { status: 404, code: 'NOT_FOUND' });
    const rootId = hit.parent_id || hit.id;
    withTransaction(db, () => {
      db.prepare(`DELETE FROM crm_email_business_messages WHERE parent_id = ?`).run(rootId);
      db.prepare(`DELETE FROM crm_email_business_messages WHERE id = ?`).run(rootId);
    });
    return { ok: true, deleted: true, id: rootId };
  }

  async function sendCustomerEmail(user, customerId, input = {}, { fetchImpl = defaultFetchImpl } = {}) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });

    const decoupledMode = !input.threadId && (customerId === '__resolve__' || Boolean(input.resolveByEmail));
    let rootId;
    let memberIds;
    let root;
    let custStoreIds = [];

    if (decoupledMode) {
      const targetEmail = normalizeEmail(input.toEmail);
      if (!targetEmail) {
        throw Object.assign(new Error('请输入有效的收件人邮箱地址'), { status: 400, code: 'MISSING_EMAIL' });
      }
      const reqStore = String(input.storeId || '').trim().toLowerCase();
      if (!reqStore) {
        throw Object.assign(new Error('请选择发件店铺域名'), { status: 400, code: 'MISSING_STORE' });
      }
      const bound = getUserBoundStoreIds(user);
      if (bound !== null && !bound.includes(reqStore)) {
        throw Object.assign(new Error('无权使用该店铺域名发信'), { status: 403, code: 'FORBIDDEN_STORE' });
      }
      const stMeta = typeof resolveStore === 'function' ? resolveStore(reqStore, '') : { storeId: reqStore, storeDomain: '' };
      const nowResolveIso = new Date().toISOString();
      const resolvedCust = withTransaction(db, () =>
        resolveOrUpsertCustomer({
          email: targetEmail,
          storeId: stMeta.storeId || reqStore,
          storeDomain: stMeta.storeDomain || '',
          name: '',
          nowIso: nowResolveIso,
        })
      );
      const cl = resolveCluster(resolvedCust.customerId);
      rootId = cl.rootId;
      memberIds = cl.memberIds;
      root = db.prepare(`SELECT * FROM crm_customers WHERE id = ?`).get(rootId);
      if (!root) throw Object.assign(new Error('Customer not found'), { status: 404 });
      const phDec = memberIds.map(() => '?').join(', ');
      const tpRowsDec = db.prepare(`SELECT store_id, store_domain FROM crm_store_touchpoints WHERE customer_id IN (${phDec}) ORDER BY last_seen_at DESC`).all(...memberIds);
      custStoreIds = Array.from(new Set([reqStore, ...tpRowsDec.map((x) => x.store_id)].filter(Boolean)));
    } else {
      if (!canUserAccessCustomer(user, customerId)) throw Object.assign(new Error('Forbidden'), { status: 403 });
      const cl = resolveCluster(customerId);
      rootId = cl.rootId;
      memberIds = cl.memberIds;
      root = db.prepare(`SELECT * FROM crm_customers WHERE id = ?`).get(rootId);
      if (!root) throw Object.assign(new Error('Customer not found'), { status: 404 });

      const ph = memberIds.map(() => '?').join(', ');
      const tpRows = db.prepare(`SELECT store_id, store_domain FROM crm_store_touchpoints WHERE customer_id IN (${ph}) ORDER BY last_seen_at DESC`).all(...memberIds);
      custStoreIds = Array.from(new Set(tpRows.map((x) => x.store_id).filter(Boolean)));
    }

    const ph = memberIds.map(() => '?').join(', ');

    let thread = null;
    if (input.threadId) {
      thread = db.prepare(`SELECT * FROM crm_email_threads WHERE id = ?`).get(String(input.threadId));
      if (!thread) throw Object.assign(new Error('回复的邮件会话不存在'), { status: 404, code: 'NOT_FOUND' });
      if (resolveCluster(thread.customer_id).rootId !== rootId) {
        throw Object.assign(new Error('邮件会话不属于该客户'), { status: 400, code: 'INVALID_THREAD' });
      }
    }

    const vm = getViewerMode(user);
    const effectiveInputEmail = piiGuard.isMaskedPlaceholder(input.toEmail) ? '' : input.toEmail;
    const toEmail = normalizeEmail(effectiveInputEmail || thread?.customer_email || root.primary_email);
    if (!toEmail) {
      throw Object.assign(new Error('该客户暂无有效邮箱地址，请先补充邮箱'), { status: 400, code: 'MISSING_EMAIL' });
    }
    if (thread && effectiveInputEmail) {
      const threadEmail = normalizeEmail(thread.customer_email);
      if (toEmail !== threadEmail) {
        const knownSet = new Set([threadEmail, normalizeEmail(root.primary_email)].filter(Boolean));
        for (const r of db.prepare(`SELECT primary_email FROM crm_customers WHERE id IN (${ph})`).all(...memberIds)) {
          if (normalizeEmail(r.primary_email)) knownSet.add(normalizeEmail(r.primary_email));
        }
        for (const r of db.prepare(`SELECT normalized_value FROM crm_customer_identities WHERE kind = 'email' AND customer_id IN (${ph})`).all(...memberIds)) {
          if (normalizeEmail(r.normalized_value)) knownSet.add(normalizeEmail(r.normalized_value));
        }
        const knownArr = Array.from(knownSet);
        if (!knownSet.has(toEmail) && !knownArr.some((k) => emailsCanonicallyMatch(k, toEmail))) {
          throw Object.assign(
            new Error('已有邮件会话不能将收件人更改为第三方新邮箱（防止误绑串客）。如需发送给其他邮箱，请点击右上角「写新邮件」。'),
            { status: 400, code: 'RECIPIENT_MISMATCH_IN_THREAD' }
          );
        }
      }
    }

    const reqStoreId = String(input.storeId || thread?.store_id || custStoreIds[0] || '').trim().toLowerCase();
    if (!reqStoreId) {
      throw Object.assign(new Error('请选择发件店铺域名'), { status: 400, code: 'MISSING_STORE' });
    }

    const bound = getUserBoundStoreIds(user);
    if (bound !== null && !bound.includes(reqStoreId) && !custStoreIds.includes(reqStoreId)) {
      throw Object.assign(new Error('无权使用该店铺域名发信'), { status: 403, code: 'FORBIDDEN_STORE' });
    }

    // Hard lock on unsubscribed / hard-bounced email addresses
    const sup = isEmailSuppressed(toEmail, reqStoreId);
    if (sup) {
      const displayTarget = vm.isMasked ? piiGuard.maskEmail(toEmail) : toEmail;
      throw Object.assign(
        new Error(`收件人 ${displayTarget} 已处于退订/拦截状态（原因：${sup.reason || 'unsubscribed'}），系统已禁止发信。如需恢复请先手动解除。`),
        { status: 409, code: 'EMAIL_UNSUBSCRIBED' }
      );
    }

    const subjectRaw = crmEmail.stripHeaderCtl(
      input.subject !== undefined && String(input.subject).trim()
        ? input.subject
        : (thread ? (/^re:/i.test(thread.subject) ? thread.subject : `Re: ${thread.subject}`) : ''),
      240
    );
    if (!subjectRaw) {
      throw Object.assign(new Error('请输入邮件主题'), { status: 400, code: 'MISSING_SUBJECT' });
    }

    const textBody = String(input.text ?? input.body ?? '').replace(/\r\n?/g, '\n').trim();
    const rawHtmlInput = String(input.html || '').trim();
    if (!textBody && !rawHtmlInput) {
      throw Object.assign(new Error('请输入邮件正文'), { status: 400, code: 'MISSING_BODY' });
    }
    if (textBody.length > 100_000 || rawHtmlInput.length > 200_000) {
      throw Object.assign(new Error('邮件正文过长'), { status: 400, code: 'BODY_TOO_LONG' });
    }

    const { config: emailCfg, channel } = crmEmail.resolveRawChannelForSend(dataDir, reqStoreId);
    if (!channel || !channel.enabled || !channel.accountId || !channel.apiToken) {
      throw Object.assign(
        new Error(`店铺「${reqStoreId}」尚未在运维后台 /tech/email 配置并启用 Cloudflare 发信通道`),
        { status: 400, code: 'EMAIL_CHANNEL_NOT_CONFIGURED' }
      );
    }

    let sender;
    try {
      sender = crmEmail.resolveSenderIdentity(channel, emailCfg.global, {
        agentEnglishName: input.agentEnglishName || '',
        senderPrefix: input.senderPrefix || '',
        senderMode: input.senderMode || '',
      });
    } catch (err) {
      throw Object.assign(err, { status: err.code === 'forbidden-prefix' ? 403 : 400 });
    }

    let attachments = [];
    try {
      attachments = crmEmail.validateAndDecodeAttachments(input.attachments || [], {
        direction: 'outbound',
        maxCount: emailCfg.global.maxAttachments,
        maxBytes: emailCfg.global.maxAttachmentBytes,
        maxTotalBytes: crmEmail.DEFAULT_MAX_TOTAL_BYTES,
      });
    } catch (err) {
      throw Object.assign(err, { status: 400 });
    }

    // Build RFC 5322 threading headers from the latest 20 messages (DESC LIMIT 20 reversed so >20-msg threads stay linked to the newest email)
    let inReplyTo = '';
    const refsList = [];
    const refsSeen = new Set();
    const pushRef = (rawId) => {
      const id = crmEmail.normalizeMessageId(rawId);
      if (!id) return;
      const key = id.toLowerCase();
      if (refsSeen.has(key)) return;
      refsSeen.add(key);
      refsList.push(id);
    };
    if (thread) {
      const prevMsgs = db.prepare(`
        SELECT rfc_message_id, references_json FROM crm_email_messages
        WHERE thread_id = ? AND rfc_message_id <> ''
        ORDER BY occurred_at DESC, id DESC LIMIT 20
      `).all(thread.id).reverse();
      for (const pm of prevMsgs) {
        for (const r of safeJsonParse(pm.references_json, [])) pushRef(r);
        pushRef(pm.rfc_message_id);
      }
      const newestMsgId = prevMsgs.length ? crmEmail.normalizeMessageId(prevMsgs[prevMsgs.length - 1].rfc_message_id) : '';
      if (newestMsgId) inReplyTo = newestMsgId;
      else if (refsList.length) inReplyTo = refsList[refsList.length - 1];
    }

    // Optional RFC 8058 unsubscribe headers + footer (off by default for 1-on-1 personal follow-up so Gmail routes to Primary, not Promotions)
    const includeUnsub = input.includeUnsubscribe !== undefined
      ? Boolean(input.includeUnsubscribe)
      : Boolean(emailCfg.global.includeUnsubscribeFooter);
    const headers = {};
    let unsubUrl = '';
    if (includeUnsub) {
      const unsubSecret = crmEmail.ensureUnsubSecret(dataDir);
      const unsubToken = crmEmail.signUnsubToken({ email: toEmail, storeId: reqStoreId }, unsubSecret);
      const publicBase = emailCfg.global.publicBaseUrl || 'https://scrm.lunhuiyan.com';
      unsubUrl = `${publicBase}/api/email/unsubscribe?t=${encodeURIComponent(unsubToken)}`;
      headers['List-Unsubscribe'] = `<${unsubUrl}>`;
      headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
    }
    if (inReplyTo) headers['In-Reply-To'] = inReplyTo;
    if (refsList.length) headers.References = refsList.slice(-12).join(' ');

    const finalText = textBody || crmEmail.htmlToPlainText(rawHtmlInput);
    const textWithFooter = unsubUrl ? `${finalText}\n\n---\nUnsubscribe: ${unsubUrl}` : finalText;
    const finalHtml = (unsubUrl || rawHtmlInput)
      ? crmEmail.buildOutboundHtml({
          text: finalText,
          html: rawHtmlInput,
          senderName: sender.name,
          brandName: sender.brandName,
          unsubUrl,
        })
      : '';

    const sendRes = await crmEmail.sendViaCloudflare({
      accountId: channel.accountId,
      apiToken: channel.apiToken,
      fromEmail: sender.address,
      fromName: sender.name,
      to: [toEmail],
      replyTo: sender.replyTo,
      subject: subjectRaw,
      text: textWithFooter,
      html: finalHtml,
      headers,
      attachments,
      fetchImpl,
    });

    const nowIso = new Date().toISOString();
    const rfcMessageId = sendRes.ok ? (sendRes.rfcMessageId || '') : '';
    const snippet = finalText.replace(/\s+/g, ' ').trim().slice(0, 200) || subjectRaw.slice(0, 120);
    const subjectNorm = crmEmail.normalizeSubject(subjectRaw);
    const storeDomain = normalizeDomain(channel.storeDomain || sender.emailDomain);

    const saved = withTransaction(db, () => {
      const threadId = thread ? thread.id : `eth_${crypto.randomBytes(12).toString('hex')}`;
      const msgId = `emsg_${crypto.randomBytes(12).toString('hex')}`;
      const status = sendRes.ok ? 'sent' : 'failed';

      if (!thread) {
        db.prepare(`
          INSERT INTO crm_email_threads(
            id, customer_id, customer_email, store_id, store_domain, subject, subject_norm,
            last_snippet, last_direction, last_from_email, last_to_email, last_rfc_message_id,
            last_message_at, message_count, unread_count, awaiting_reply, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'outbound', ?, ?, ?, ?, 1, 0, 0, 'open', ?, ?)
        `).run(
          threadId, rootId, toEmail, reqStoreId, storeDomain, subjectRaw, subjectNorm,
          snippet, sender.address, toEmail, rfcMessageId, nowIso, nowIso, nowIso
        );
      } else if (sendRes.ok) {
        db.prepare(`
          UPDATE crm_email_threads SET
            last_snippet = ?,
            last_direction = 'outbound',
            last_from_email = ?,
            last_to_email = ?,
            last_rfc_message_id = CASE WHEN ? <> '' THEN ? ELSE last_rfc_message_id END,
            last_message_at = ?,
            message_count = message_count + 1,
            unread_count = 0,
            awaiting_reply = 0,
            updated_at = ?
          WHERE id = ?
        `).run(snippet, sender.address, toEmail, rfcMessageId, rfcMessageId, nowIso, nowIso, threadId);
      } else {
        db.prepare(`
          UPDATE crm_email_threads SET message_count = message_count + 1, updated_at = ? WHERE id = ?
        `).run(nowIso, threadId);
      }

      db.prepare(`
        INSERT INTO crm_email_messages(
          id, thread_id, customer_id, store_id, direction, status,
          from_email, from_name, to_email, reply_to, subject,
          rfc_message_id, in_reply_to, references_json,
          text_body, html_body, snippet, provider_message_id, error_text,
          sender_user, sender_prefix, occurred_at, created_at
        ) VALUES (?, ?, ?, ?, 'outbound', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        msgId, threadId, rootId, reqStoreId, status,
        sender.address, sender.name, toEmail, sender.replyTo, subjectRaw,
        rfcMessageId, inReplyTo, JSON.stringify(refsList.slice(-12)),
        finalText, finalHtml, snippet, sendRes.providerMessageId || '', sendRes.ok ? '' : (sendRes.error || '发送失败'),
        user.username || '', sender.prefix, nowIso, nowIso
      );

      const savedAtts = [];
      for (const att of attachments) {
        const storageKey = (att.buffer && dataDir) ? crmEmail.saveAttachmentBuffer(dataDir, att.id, att.buffer, nowIso) : '';
        db.prepare(`
          INSERT INTO crm_email_attachments(
            id, message_id, thread_id, customer_id, filename, content_type,
            size_bytes, storage_key, sha256, blocked, skipped_reason, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '', ?)
        `).run(att.id, msgId, threadId, rootId, att.filename, att.contentType, att.sizeBytes, storageKey, att.sha256 || '', nowIso);
        savedAtts.push(formatAttachmentRow({
          id: att.id,
          message_id: msgId,
          filename: att.filename,
          content_type: att.contentType,
          size_bytes: att.sizeBytes,
          storage_key: storageKey,
          blocked: 0,
          skipped_reason: '',
        }));
      }

      if (sendRes.ok) {
        // Persist email identity if customer replied/sent to a newly typed email
        if (!normalizeEmail(root.primary_email)) {
          db.prepare(`UPDATE crm_customers SET primary_email = ? WHERE id = ?`).run(toEmail, rootId);
        }
        db.prepare(`INSERT OR IGNORE INTO crm_customer_identities(kind, normalized_value, customer_id, created_at) VALUES ('email', ?, ?, ?)`).run(toEmail, rootId, nowIso);
        db.prepare(`
          UPDATE crm_customers
          SET last_contact_by = ?, last_contact_channel = 'email', last_contact_at = ?, updated_at = ?
          WHERE id = ?
        `).run(user.username || '', nowIso, nowIso, rootId);

        // Auto-resolve active email_reply todos for this thread (or customer+store)
        db.prepare(`
          UPDATE crm_todos
          SET status = 'resolved', resolved_at = ?, resolved_reason = 'email_replied', updated_at = ?
          WHERE kind = 'email_reply' AND status = 'active'
            AND (ref_checkout_id = ? OR (customer_id IN (${ph}) AND store_id = ?))
        `).run(nowIso, nowIso, threadId, ...memberIds, reqStoreId);

        addTimeline({
          customerId: rootId,
          storeId: reqStoreId,
          category: 'email_outbound',
          title: `发送邮件：${subjectRaw}`,
          detail: `${sender.address} → ${toEmail}${snippet ? ` · ${snippet.slice(0, 120)}` : ''}`,
          actor: user.username || sender.address,
          meta: { threadId, messageId: msgId, fromEmail: sender.address, toEmail, senderPrefix: sender.prefix, attachmentCount: savedAtts.length },
          occurredAt: nowIso,
        });
      }

      const mRow = db.prepare(`SELECT * FROM crm_email_messages WHERE id = ?`).get(msgId);
      const tRow = db.prepare(`SELECT * FROM crm_email_threads WHERE id = ?`).get(threadId);
      return {
        thread: formatThreadRow(tRow, root, null),
        message: formatMessageRow(mRow, savedAtts),
      };
    });

    if (!sendRes.ok) {
      throw Object.assign(new Error(`邮件发送失败：${sendRes.error}`), { status: 502, code: 'CLOUDFLARE_SEND_FAILED', threadId: saved.thread.id, messageId: saved.message.id });
    }

    onBroadcast(rootId, {
      type: 'email:outbound',
      customerId: rootId,
      threadId: saved.thread.id,
      messageId: saved.message.id,
      storeId: reqStoreId,
    });
    return {
      ok: true,
      sender,
      thread: maskThreadForViewer(saved.thread, vm),
      message: maskMessageForViewer(saved.message, vm),
    };
  }

  function isTranslatableEmailSubject(raw) {
    const clean = crmEmail.stripHeaderCtl(raw || '', 240);
    if (!clean) return false;
    return !/^\((?:no subject|无主题)\)$/i.test(clean);
  }

  function cleanTranslatedEmailSubject(raw) {
    const cleaned = String(raw || '')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .replace(/^["'“”「」『』]+|["'“”「」『』]+$/g, '')
      .trim()
      .replace(/^(?:subject|主题|标题)\s*[:：]\s*/i, '')
      .trim()
      .replace(/^["'“”「」『』]+|["'“”「」『』]+$/g, '')
      .trim();
    return crmEmail.stripHeaderCtl(cleaned, 240);
  }

  async function translateEmailMessage(user, messageId, { targetLang = '中文', force = false, translateFn } = {}) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const row = db.prepare(`SELECT * FROM crm_email_messages WHERE id = ?`).get(String(messageId || ''));
    if (!row) throw Object.assign(new Error('邮件不存在'), { status: 404, code: 'NOT_FOUND' });
    if (!canUserAccessCustomer(user, row.customer_id)) throw Object.assign(new Error('Forbidden'), { status: 403 });
    const vm = getViewerMode(user);
    const boundStores = getUserBoundStoreIds(user);
    if (vm.isCrossIsolated && Array.isArray(boundStores) && !boundStores.includes(row.store_id)) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }

    const toLang = crmEmail.stripHeaderCtl(targetLang || '中文', 32) || '中文';
    const rawSubj = crmEmail.stripHeaderCtl(row.subject || '', 240);
    const wantsSubj = isTranslatableEmailSubject(rawSubj);
    const bodyCached = !force && Boolean(row.translated_text) && row.translated_lang === toLang;
    const subjCached = !force && (!wantsSubj || (Boolean(row.translated_subject) && row.translated_lang === toLang));
    if (bodyCached && subjCached) {
      return {
        ok: true,
        messageId: row.id,
        threadId: row.thread_id,
        translatedLang: toLang,
        translatedText: vm.bodyMasking ? piiGuard.maskBodyText(row.translated_text) : row.translated_text,
        translatedSubject: vm.bodyMasking ? piiGuard.maskBodyText(row.translated_subject || '') : (row.translated_subject || ''),
        cached: true,
      };
    }

    const bodyText = String(row.text_body || crmEmail.htmlToPlainText(row.html_body) || '').trim().slice(0, 3800);
    const sourceText = bodyText || rawSubj;
    if (!sourceText && !wantsSubj) {
      return { ok: true, messageId: row.id, threadId: row.thread_id, translatedLang: toLang, translatedText: '', translatedSubject: '', cached: false };
    }
    if (typeof translateFn !== 'function') {
      throw Object.assign(new Error('AI 翻译服务未配置'), { status: 503, code: 'AI_NOT_CONFIGURED' });
    }

    let translated = bodyCached ? row.translated_text : '';
    let translatedSubject = subjCached ? (row.translated_subject || '') : '';
    const thRow = row.thread_id
      ? db.prepare(`SELECT id, subject_norm, translated_subject, translated_subject_lang FROM crm_email_threads WHERE id = ?`).get(row.thread_id)
      : null;
    if (!force && !translatedSubject && wantsSubj && thRow && thRow.translated_subject && thRow.translated_subject_lang === toLang) {
      if (!thRow.subject_norm || crmEmail.normalizeSubject(rawSubj) === thRow.subject_norm) {
        translatedSubject = thRow.translated_subject;
      }
    }
    const needBody = !bodyCached && Boolean(sourceText);
    const needSubj = !translatedSubject && wantsSubj;

    if (needBody && needSubj && sourceText === rawSubj) {
      const both = String(await translateFn({ text: rawSubj, to: toLang }) || '').trim();
      translated = both;
      translatedSubject = cleanTranslatedEmailSubject(both);
    } else {
      const [bodyRes, subjRes] = await Promise.all([
        needBody ? translateFn({ text: sourceText, to: toLang }) : Promise.resolve(translated),
        needSubj ? translateFn({ text: rawSubj, to: toLang }) : Promise.resolve(translatedSubject),
      ]);
      if (needBody) translated = String(bodyRes || '').trim();
      if (needSubj) translatedSubject = cleanTranslatedEmailSubject(subjRes);
    }

    if (translated || translatedSubject) {
      db.prepare(`
        UPDATE crm_email_messages
        SET translated_text = ?, translated_subject = ?, translated_lang = ?
        WHERE id = ?
      `).run(translated, translatedSubject, toLang, row.id);
    }
    if (translatedSubject && thRow && (force || !thRow.translated_subject || thRow.translated_subject_lang !== toLang)) {
      db.prepare(`UPDATE crm_email_threads SET translated_subject = ?, translated_subject_lang = ? WHERE id = ?`).run(translatedSubject, toLang, thRow.id);
    }
    return {
      ok: true,
      messageId: row.id,
      threadId: row.thread_id,
      translatedLang: toLang,
      translatedText: vm.bodyMasking ? piiGuard.maskBodyText(translated) : translated,
      translatedSubject: vm.bodyMasking ? piiGuard.maskBodyText(translatedSubject) : translatedSubject,
      cached: false,
    };
  }

  async function translateEmailThreadSubject(user, threadId, { targetLang = '中文', force = false, translateFn } = {}) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const row = db.prepare(`SELECT * FROM crm_email_threads WHERE id = ?`).get(String(threadId || ''));
    if (!row) throw Object.assign(new Error('邮件会话不存在'), { status: 404, code: 'NOT_FOUND' });
    if (!canUserAccessCustomer(user, row.customer_id)) throw Object.assign(new Error('Forbidden'), { status: 403 });
    const vm = getViewerMode(user);
    const boundStores = getUserBoundStoreIds(user);
    if (vm.isCrossIsolated && Array.isArray(boundStores) && !boundStores.includes(row.store_id)) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }

    const toLang = crmEmail.stripHeaderCtl(targetLang || '中文', 32) || '中文';
    if (!force && row.translated_subject && row.translated_subject_lang === toLang) {
      return {
        ok: true,
        threadId: row.id,
        translatedLang: toLang,
        translatedSubject: vm.bodyMasking ? piiGuard.maskBodyText(row.translated_subject) : row.translated_subject,
        cached: true,
      };
    }

    const rawSubj = crmEmail.stripHeaderCtl(row.subject || '', 240);
    if (!isTranslatableEmailSubject(rawSubj)) {
      return { ok: true, threadId: row.id, translatedLang: toLang, translatedSubject: '', cached: false };
    }
    if (typeof translateFn !== 'function') {
      throw Object.assign(new Error('AI 翻译服务未配置'), { status: 503, code: 'AI_NOT_CONFIGURED' });
    }

    const translatedSubject = cleanTranslatedEmailSubject(await translateFn({ text: rawSubj, to: toLang }));
    if (translatedSubject) {
      withTransaction(db, () => {
        db.prepare(`UPDATE crm_email_threads SET translated_subject = ?, translated_subject_lang = ? WHERE id = ?`).run(translatedSubject, toLang, row.id);
        const msgRows = db.prepare(`SELECT id, subject, translated_text, translated_subject, translated_lang FROM crm_email_messages WHERE thread_id = ?`).all(row.id);
        const updMsg = db.prepare(`UPDATE crm_email_messages SET translated_subject = ? WHERE id = ?`);
        for (const m of msgRows) {
          if (!m.translated_text) continue;
          const sameNorm = !row.subject_norm || crmEmail.normalizeSubject(m.subject) === row.subject_norm;
          if (!sameNorm) continue;
          if (force || !m.translated_subject || m.translated_lang === toLang) {
            updMsg.run(translatedSubject, m.id);
          }
        }
      });
    }
    return {
      ok: true,
      threadId: row.id,
      translatedLang: toLang,
      translatedSubject: vm.bodyMasking ? piiGuard.maskBodyText(translatedSubject) : translatedSubject,
      cached: false,
    };
  }

  function getEmailAttachment(user, attachmentId) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const row = db.prepare(`SELECT * FROM crm_email_attachments WHERE id = ?`).get(String(attachmentId || ''));
    if (!row) throw Object.assign(new Error('附件不存在'), { status: 404, code: 'NOT_FOUND' });
    if (!canUserAccessCustomer(user, row.customer_id)) throw Object.assign(new Error('Forbidden'), { status: 403 });
    if (!row.storage_key) throw Object.assign(new Error('该附件未保存实体文件（可能超限被跳过）'), { status: 404, code: 'FILE_SKIPPED' });
    const buffer = crmEmail.readAttachmentBuffer(dataDir, row.storage_key);
    if (!buffer) throw Object.assign(new Error('附件文件丢失或不可读'), { status: 404, code: 'FILE_MISSING' });
    const safeType = row.blocked ? 'application/octet-stream' : crmEmail.normalizeMime(row.content_type);
    return {
      id: row.id,
      filename: crmEmail.sanitizeFilename(row.filename),
      contentType: safeType,
      sizeBytes: buffer.length,
      blocked: Boolean(row.blocked),
      isInlineSafeImage: !row.blocked && crmEmail.SAFE_INLINE_IMAGE_TYPES.has(safeType),
      buffer,
    };
  }

  function setEmailSuppression(user, { email, customerId = '', threadId = '', storeId = '', suppressed = true, reason = '' } = {}) {
    if (!user || user.role === 'tech') throw Object.assign(new Error('Forbidden'), { status: 403 });
    const vm = getViewerMode(user);
    let rawEmail = String(email || '').trim();
    if (!rawEmail || piiGuard.isMaskedPlaceholder(rawEmail)) {
      if (threadId) {
        const th = db.prepare(`SELECT customer_email FROM crm_email_threads WHERE id = ?`).get(String(threadId).trim());
        if (th?.customer_email) rawEmail = th.customer_email;
      }
      if ((!rawEmail || piiGuard.isMaskedPlaceholder(rawEmail)) && customerId) {
        const { rootId, memberIds } = resolveCluster(customerId);
        const root = db.prepare(`SELECT primary_email FROM crm_customers WHERE id = ?`).get(rootId);
        if (root?.primary_email) rawEmail = root.primary_email;
        else if (memberIds.length) {
          const idRow = db.prepare(`SELECT normalized_value FROM crm_customer_identities WHERE kind = 'email' AND customer_id IN (${inPlaceholders(memberIds.length)}) LIMIT 1`).get(...memberIds);
          if (idRow?.normalized_value) rawEmail = idRow.normalized_value;
        }
      }
    }
    const normEmail = normalizeEmail(rawEmail);
    if (!normEmail) throw Object.assign(new Error('请输入有效邮箱地址'), { status: 400, code: 'INVALID_EMAIL' });
    const cleanStore = String(storeId || '').trim().toLowerCase();
    const cleanReason = crmEmail.stripHeaderCtl(reason || (suppressed ? 'manual_opt_out' : 'manual_re_enable'), 120);

    // Find matched customer(s) for RBAC check + timeline audit
    const aliasCids = findEmailIdentityMatches(db, normEmail).map((r) => r.customer_id);
    const hits = [
      ...aliasCids,
      ...db.prepare(`SELECT id AS customer_id FROM crm_customers WHERE lower(primary_email) = ?`).all(normEmail).map((r) => r.customer_id),
    ].map((cid) => resolveCluster(cid).rootId);
    const uniqRoots = Array.from(new Set(hits.filter(Boolean)));

    if (!isSupRole(user)) {
      const hasAccess = uniqRoots.some((cid) => canUserAccessCustomer(user, cid));
      if (!hasAccess) throw Object.assign(new Error('Forbidden'), { status: 403 });
    }

    const nowIso = new Date().toISOString();
    withTransaction(db, () => {
      if (suppressed) {
        db.prepare(`
          INSERT OR REPLACE INTO crm_email_suppressions(email, store_id, reason, source, actor, created_at)
          VALUES (?, ?, ?, 'manual', ?, ?)
        `).run(normEmail, cleanStore, cleanReason, user.username || agentKeyOf(user) || 'agent', nowIso);
      } else if (cleanStore) {
        db.prepare(`DELETE FROM crm_email_suppressions WHERE email = ? AND (store_id = ? OR store_id = '')`).run(normEmail, cleanStore);
      } else {
        db.prepare(`DELETE FROM crm_email_suppressions WHERE email = ?`).run(normEmail);
      }
      for (const cid of uniqRoots) {
        addTimeline({
          customerId: cid,
          storeId: cleanStore,
          category: 'email_suppression',
          title: suppressed ? '已开启邮件退订硬锁' : '已解除邮件退订硬锁',
          detail: `${normEmail} · 原因：${cleanReason}`,
          actor: user.username || 'agent',
          meta: { email: normEmail, storeId: cleanStore, suppressed: Boolean(suppressed), reason: cleanReason },
          occurredAt: nowIso,
        });
      }
    });

    for (const cid of uniqRoots) {
      onBroadcast(cid, { type: 'email:suppression', customerId: cid, email: normEmail, suppressed: Boolean(suppressed) });
    }
    const suppRow = suppressed ? isEmailSuppressed(normEmail, cleanStore) : null;
    return {
      ok: true,
      email: vm.isMasked ? piiGuard.maskEmail(normEmail) : normEmail,
      storeId: cleanStore,
      suppressed: Boolean(suppressed),
      suppression: suppRow && vm.isMasked ? { ...suppRow, email: piiGuard.maskEmail(suppRow.email) } : suppRow,
    };
  }

  function applySignedUnsubscribe(token) {
    const secret = crmEmail.ensureUnsubSecret(dataDir);
    const verified = crmEmail.verifyUnsubToken(token, secret);
    if (!verified) {
      return { ok: false, error: 'Invalid or expired unsubscribe token.' };
    }
    const nowIso = new Date().toISOString();
    const aliasCids = findEmailIdentityMatches(db, verified.email).map((r) => r.customer_id);
    const hits = [
      ...aliasCids,
      ...db.prepare(`SELECT id AS customer_id FROM crm_customers WHERE lower(primary_email) = ?`).all(verified.email).map((r) => r.customer_id),
    ].map((cid) => resolveCluster(cid).rootId);
    const uniqRoots = Array.from(new Set(hits.filter(Boolean)));

    withTransaction(db, () => {
      db.prepare(`
        INSERT OR REPLACE INTO crm_email_suppressions(email, store_id, reason, source, actor, created_at)
        VALUES (?, '', 'recipient_unsubscribe', 'one_click_link', 'recipient', ?)
      `).run(verified.email, nowIso);
      for (const cid of uniqRoots) {
        addTimeline({
          customerId: cid,
          storeId: verified.storeId || '',
          category: 'email_suppression',
          title: '客户点击一键退订链接，已自动锁定发信',
          detail: verified.email,
          actor: 'recipient',
          meta: { email: verified.email, storeId: verified.storeId || '', source: 'one_click_link' },
          occurredAt: nowIso,
        });
      }
    });
    for (const cid of uniqRoots) {
      onBroadcast(cid, { type: 'email:suppression', customerId: cid, email: verified.email, suppressed: true });
    }
    const brand = crmEmail.defaultBrandForStore(verified.storeId, '');
    return { ok: true, email: verified.email, storeId: verified.storeId, brand };
  }

  return {
    isEmailSuppressed,
    getCustomerEmailSummary,
    ingestInboundEmail,
    listEmailThreads,
    listCustomerEmails,
    getEmailThread,
    markEmailThreadRead,
    markEmailThreadAwaiting,
    deleteEmailThread,
    markEmailThreadAsSpam,
    listBlockedEmails,
    removeEmailBlocklistEntry,
    listServiceEmails,
    getServiceEmail,
    markServiceEmailRead,
    deleteServiceEmail,
    replyServiceEmail,
    addServiceMailRule,
    removeServiceMailRule,
    migrateExistingServiceEmails,
    runServiceMailAutoMigration,
    BUSINESS_MAILBOX_ADDRESS,
    canAccessBusinessMailbox,
    listBusinessEmails,
    getBusinessEmail,
    markBusinessEmailRead,
    deleteBusinessEmail,
    sendCustomerEmail,
    translateEmailMessage,
    translateEmailThreadSubject,
    getEmailAttachment,
    setEmailSuppression,
    applySignedUnsubscribe,
  };
}

module.exports = {
  createCrmEmailService,
};
