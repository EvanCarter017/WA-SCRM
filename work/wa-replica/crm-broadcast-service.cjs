// Unified Broadcast Queue, Template, Attachment Vault, Transactional Task Package & Rate-Limit Engine.
// Hard business invariants:
// 1. Single WhatsApp account rolling 60-minute quota: MAX 10 unique customers / hour (persisted in crm_broadcast_wa_quota).
// 2. Email broadcasts have NO hourly rate cap (reuses crm-email-service sendCustomerEmail with unsubscribe/bounce hard lock).
// 3. No parallel task packages per owner_site: at most 1 campaign in ('running', 'pending') at any time (HTTP 409 otherwise).
// 4. Stopping a running/pending package transitions to 'stopped' (editable), while already-executed customers permanently keep
//    their executed mark and are never double-sent on resume.
// 5. Completed packages automatically archive into read-only 'archived' state (never deleted).
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { withTransaction } = require('./crm-hub-db.cjs');
const {
  normalizePhone,
  normalizeEmail,
  safeJsonParse,
  parseIsoMs,
} = require('./crm-hub-shared.cjs');
const crmEmail = require('./crm-email.cjs');
const piiGuard = require('./pii-guard.cjs');

const WA_HOURLY_CUSTOMER_LIMIT = 10;
const WA_QUOTA_WINDOW_MS = 60 * 60 * 1000;
const MAX_BROADCAST_ATT_COUNT = 3;
const MAX_BROADCAST_ATT_BYTES = 10 * 1024 * 1024; // 10 MB per file (supports WA images/videos/docs & email attachments)
const MAX_BROADCAST_TEXT_LEN = 4000;
const MAX_BROADCAST_SUBJ_LEN = 240;
const BROADCAST_SECRET_FILE = 'broadcast-internal.secret';

function ensureBroadcastInternalSecret(dataDir) {
  if (!dataDir) return 'dev-broadcast-internal-secret';
  const p = path.join(dataDir, BROADCAST_SECRET_FILE);
  try {
    if (fs.existsSync(p)) {
      const val = fs.readFileSync(p, 'utf8').trim();
      if (val.length >= 32) return val;
    }
    fs.mkdirSync(dataDir, { recursive: true });
    const fresh = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(p, fresh + '\n', { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(p, 0o600); } catch {}
    return fresh;
  } catch {
    return 'dev-broadcast-internal-secret';
  }
}

function signInternalBroadcastHeaders(secret, method, pathname, rawBody = '') {
  const ts = String(Math.floor(Date.now() / 1000));
  const bodyHash = crypto.createHash('sha256').update(String(rawBody || ''), 'utf8').digest('hex');
  const sig = crypto
    .createHmac('sha256', String(secret || ''))
    .update(`${ts}.${String(method || 'GET').toUpperCase()}.${pathname}.${bodyHash}`)
    .digest('hex');
  return {
    'X-Broadcast-Ts': ts,
    'X-Broadcast-Sig': sig,
  };
}

function verifyInternalBroadcastHeaders(secret, method, pathname, rawBody = '', headers = {}) {
  const ts = String(headers['x-broadcast-ts'] || '').trim();
  const sig = String(headers['x-broadcast-sig'] || '').trim();
  if (!ts || !sig || !secret) return false;
  const ageSec = Math.abs(Math.floor(Date.now() / 1000) - Number(ts));
  if (!Number.isFinite(ageSec) || ageSec > 300) return false;
  const bodyHash = crypto.createHash('sha256').update(String(rawBody || ''), 'utf8').digest('hex');
  const expected = crypto
    .createHmac('sha256', String(secret))
    .update(`${ts}.${String(method || 'GET').toUpperCase()}.${pathname}.${bodyHash}`)
    .digest('hex');
  try {
    return sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
}

function broadcastFilesDirOf(dataDir) {
  return path.join(dataDir || '/tmp', 'broadcast-files');
}

function sniffImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return '';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.length >= 12 && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.subarray(0, 3).toString('ascii') === 'GIF') return 'image/gif';
  return '';
}

function renderBroadcastTemplate(templateText, ctx = {}) {
  const raw = String(templateText || '');
  if (!raw) return '';
  const firstName = String(ctx.firstName || '').trim();
  const lastName = String(ctx.lastName || '').trim();
  const fullName = String(ctx.name || [firstName, lastName].filter(Boolean).join(' ') || '').trim();
  const storeDomain = String(ctx.storeDomain || '').trim();
  let rendered = raw
    .replace(/\{\{\s*firstName\s*\}\}/gi, firstName)
    .replace(/\{\{\s*lastName\s*\}\}/gi, lastName)
    .replace(/\{\{\s*name\s*\}\}/gi, fullName)
    .replace(/\{\{\s*storeDomain\s*\}\}/gi, storeDomain);
  // Tidy stray whitespace left when optional {{firstName}} is blank (e.g. "Hi , welcome" -> "Hi, welcome")
  rendered = rendered.replace(/([ \t]+),/g, ',').replace(/([ \t]{2,})/g, ' ');
  return rendered.trim();
}

function deriveNameParts(custRow) {
  const fn = String(custRow?.first_name || '').trim();
  const ln = String(custRow?.last_name || '').trim();
  const rawName = String(custRow?.name || '').trim();
  const cleanName = rawName && !piiGuard.looksLikePhone(rawName) && !rawName.includes('@') && rawName !== 'WhatsApp 客户' && rawName !== 'Unknown user'
    ? rawName
    : '';
  if (fn || ln) {
    return { firstName: fn, lastName: ln, name: cleanName || [fn, ln].filter(Boolean).join(' ') };
  }
  if (!cleanName) return { firstName: '', lastName: '', name: '' };
  const parts = cleanName.split(/\s+/).filter(Boolean);
  return {
    firstName: parts[0] || '',
    lastName: parts.length > 1 ? parts.slice(1).join(' ') : '',
    name: cleanName,
  };
}

function createCrmBroadcastService({
  db,
  dataDir = '',
  helpers = {},
  emailService = null,
  waDispatcher = null,
  waAccountsProvider = null,
  waHourlyLimit = WA_HOURLY_CUSTOMER_LIMIT,
  waWindowMs = WA_QUOTA_WINDOW_MS,
  nowFn = () => Date.now(),
  autoKick = true,
}) {
  const {
    resolveCluster,
    canUserAccessCustomer,
    getUserBoundStoreIds,
    getViewerMode = () => ({ isMasked: false, isCrossIsolated: false, bodyMasking: false }),
    addTimeline,
    listStores,
    onBroadcast = () => {},
    onNotify = () => {},
  } = helpers;

  const HOURLY_LIMIT = Math.max(1, Number(waHourlyLimit) || WA_HOURLY_CUSTOMER_LIMIT);
  const WINDOW_MS = Math.max(1000, Number(waWindowMs) || WA_QUOTA_WINDOW_MS);
  const internalSecret = ensureBroadcastInternalSecret(dataDir);
  let tickRunning = false;
  let kickTimer = null;
  let closed = false;

  function siteKeyOfUser(user) {
    if (!user) return '';
    const s = String(user.site || user.username || '').trim().toLowerCase();
    return s === 'mangguo' ? 'mango' : s;
  }

  function assertNotTech(user) {
    if (!user || user.role === 'tech') {
      throw Object.assign(new Error('Forbidden'), { status: 403, code: 'FORBIDDEN' });
    }
  }

  function assertCanWriteCampaign(user, campaign = null) {
    assertNotTech(user);
    if (user.role === 'supervisor') {
      throw Object.assign(new Error('主管只读视角不可修改或执行群发任务'), { status: 403, code: 'FORBIDDEN' });
    }
    if (campaign && user.role === 'agent') {
      if (String(campaign.owner_site || '').toLowerCase() !== siteKeyOfUser(user)) {
        throw Object.assign(new Error('无权操作其他员工的群发任务'), { status: 403, code: 'FORBIDDEN' });
      }
    }
  }

  function assertCanReadCampaign(user, campaign) {
    assertNotTech(user);
    if (user.role === 'agent' && String(campaign.owner_site || '').toLowerCase() !== siteKeyOfUser(user)) {
      throw Object.assign(new Error('无权查看其他员工的群发任务'), { status: 403, code: 'FORBIDDEN' });
    }
  }

  async function fetchLiveWaAccountsForSite(siteId) {
    const cleanSite = String(siteId || '').trim().toLowerCase();
    if (!cleanSite || cleanSite === 'master' || cleanSite === 'admin') return [];
    if (typeof waAccountsProvider === 'function') {
      try {
        const res = await waAccountsProvider(cleanSite);
        if (Array.isArray(res)) return res;
      } catch {}
    }
    // Docker internal sub-site call
    if (/^[a-z0-9][a-z0-9-]*$/.test(cleanSite)) {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 3000);
      try {
        const pathname = '/api/wa/internal/accounts';
        const headers = { Accept: 'application/json', ...signInternalBroadcastHeaders(internalSecret, 'GET', pathname, '') };
        const res = await fetch(`http://wa-scrm-site-${cleanSite}:8080${pathname}`, { method: 'GET', headers, signal: ctrl.signal });
        if (res.ok) {
          const data = await res.json().catch(() => null);
          if (Array.isArray(data?.accounts)) return data.accounts;
        }
      } catch {} finally {
        clearTimeout(t);
      }
    }
    return [];
  }

  async function dispatchWaBroadcastMessage({ siteId, accountId, to, text, attachments = [], requestId, actorName = '' }) {
    const cleanSite = String(siteId || '').trim().toLowerCase();
    if (typeof waDispatcher === 'function') {
      return await waDispatcher({ siteId: cleanSite, accountId, to, text, attachments, requestId, actorName });
    }
    if (!/^[a-z0-9][a-z0-9-]*$/.test(cleanSite)) {
      return { ok: false, error: '无效的子站标识' };
    }
    const pathname = '/api/wa/internal/broadcast-send';
    const rawBody = JSON.stringify({ accountId, to, text, attachments, requestId, actorName });
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...signInternalBroadcastHeaders(internalSecret, 'POST', pathname, rawBody),
    };
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 65_000);
    try {
      const res = await fetch(`http://wa-scrm-site-${cleanSite}:8080${pathname}`, {
        method: 'POST',
        headers,
        body: rawBody,
        signal: ctrl.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.ok) {
        return { ok: true, accountId: data.accountId || accountId, messageId: data.messageId || '', timestamp: data.timestamp || Date.now() };
      }
      return { ok: false, error: data?.error || data?.message || `子站 WA 发送失败 (HTTP ${res.status})` };
    } catch (err) {
      return { ok: false, error: err?.name === 'AbortError' ? 'WhatsApp 发送超时' : (err?.message || '子站 WA 连接失败') };
    } finally {
      clearTimeout(t);
    }
  }

  function getWaAccountQuota(siteId, accountId, nowMs = nowFn()) {
    const cleanSite = String(siteId || '').trim().toLowerCase();
    const cleanAcc = String(accountId || '').trim();
    const cutoffIso = new Date(nowMs - WINDOW_MS).toISOString();
    const rows = db.prepare(`
      SELECT customer_id, sent_at
      FROM crm_broadcast_wa_quota
      WHERE site_id = ? AND account_id = ? AND sent_at > ?
      ORDER BY sent_at ASC
    `).all(cleanSite, cleanAcc, cutoffIso);
    const used = rows.length;
    const remaining = Math.max(0, HOURLY_LIMIT - used);
    const oldestMs = rows.length ? (parseIsoMs(rows[0].sent_at) || nowMs) : 0;
    const nextSlotAt = used >= HOURLY_LIMIT && oldestMs > 0
      ? new Date(oldestMs + WINDOW_MS + 2000).toISOString()
      : null;
    return {
      siteId: cleanSite,
      accountId: cleanAcc,
      limit: HOURLY_LIMIT,
      used,
      remaining,
      nextSlotAt,
      windowMinutes: Math.round(WINDOW_MS / 60000),
    };
  }

  function normalizeAttachmentRefs(rawList, user) {
    const arr = Array.isArray(rawList) ? rawList : [];
    const out = [];
    const seen = new Set();
    for (const entry of arr) {
      const id = typeof entry === 'string' ? entry.trim() : String(entry?.id || '').trim();
      if (!id || seen.has(id)) continue;
      const row = db.prepare(`SELECT * FROM crm_broadcast_attachments WHERE id = ?`).get(id);
      if (!row) continue;
      if (user?.role === 'agent' && row.owner_site && row.owner_site !== siteKeyOfUser(user)) continue;
      seen.add(id);
      out.push({
        id: row.id,
        filename: row.filename,
        contentType: row.content_type,
        sizeBytes: Number(row.size_bytes) || 0,
        storageKey: row.storage_key,
        isImage: Boolean(row.is_image),
        url: `/api/crm/broadcasts/attachments/${encodeURIComponent(row.id)}`,
      });
      if (out.length >= MAX_BROADCAST_ATT_COUNT) break;
    }
    return out;
  }

  function hydrateAttachmentMeta(rawJson) {
    const arr = safeJsonParse(rawJson, []);
    if (!Array.isArray(arr) || !arr.length) return [];
    return arr.map((a) => ({
      id: a.id,
      filename: a.filename,
      contentType: a.contentType || 'application/octet-stream',
      sizeBytes: Number(a.sizeBytes) || 0,
      storageKey: a.storageKey || '',
      isImage: Boolean(a.isImage),
      url: `/api/crm/broadcasts/attachments/${encodeURIComponent(a.id)}`,
    }));
  }

  // ---- Attachment Upload / Download ----
  function uploadAttachment(user, { filename = '', contentType = '', contentBase64 = '' } = {}) {
    assertCanWriteCampaign(user);
    const cleanName = crmEmail.sanitizeFilename(filename || 'attachment.bin');
    if (crmEmail.isBlockedExtension(cleanName)) {
      throw Object.assign(new Error(`出于安全原因禁止上传该类型文件：${cleanName}`), { status: 400, code: 'BLOCKED_EXT' });
    }
    const b64 = String(contentBase64 || '').replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
    if (!b64) throw Object.assign(new Error('附件内容不能为空'), { status: 400, code: 'EMPTY_FILE' });
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) throw Object.assign(new Error('附件内容无效'), { status: 400, code: 'EMPTY_FILE' });
    if (buf.length > MAX_BROADCAST_ATT_BYTES) {
      throw Object.assign(new Error(`单个群发附件不能超过 ${Math.round(MAX_BROADCAST_ATT_BYTES / (1024 * 1024))} MB`), { status: 400, code: 'FILE_TOO_LARGE' });
    }
    const sniffed = sniffImageMime(buf);
    const mime = sniffed || crmEmail.normalizeMime(contentType || 'application/octet-stream');
    const isImage = Boolean(sniffed || /^image\/(jpeg|png|webp|gif)$/i.test(mime));
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const id = `bcatt_${crypto.randomBytes(10).toString('hex')}`;
    const ext = path.extname(cleanName).replace(/[^a-z0-9.]/gi, '').slice(0, 12) || '.bin';
    const storageKey = `${id}${ext}`;
    const filesDir = broadcastFilesDirOf(dataDir);
    fs.mkdirSync(filesDir, { recursive: true });
    const fullPath = path.join(filesDir, storageKey);
    fs.writeFileSync(fullPath, buf, { mode: 0o600 });
    const nowIso = new Date(nowFn()).toISOString();
    const ownerSite = user.role === 'agent' ? siteKeyOfUser(user) : '';
    db.prepare(`
      INSERT INTO crm_broadcast_attachments(
        id, owner_username, owner_site, filename, content_type, size_bytes, storage_key, sha256, is_image, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, user.username || '', ownerSite, cleanName, mime, buf.length, storageKey, sha256, isImage ? 1 : 0, nowIso);
    return {
      ok: true,
      attachment: {
        id,
        filename: cleanName,
        contentType: mime,
        sizeBytes: buf.length,
        storageKey,
        isImage,
        url: `/api/crm/broadcasts/attachments/${encodeURIComponent(id)}`,
      },
    };
  }

  function getAttachment(user, id) {
    assertNotTech(user);
    const cleanId = String(id || '').trim();
    const row = db.prepare(`SELECT * FROM crm_broadcast_attachments WHERE id = ?`).get(cleanId);
    if (!row) throw Object.assign(new Error('附件不存在'), { status: 404, code: 'NOT_FOUND' });
    if (user.role === 'agent' && row.owner_site && row.owner_site !== siteKeyOfUser(user)) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
    const fullPath = path.join(broadcastFilesDirOf(dataDir), path.basename(row.storage_key));
    if (!fs.existsSync(fullPath)) throw Object.assign(new Error('附件文件已丢失'), { status: 404, code: 'FILE_MISSING' });
    return {
      id: row.id,
      filename: row.filename,
      contentType: row.content_type || 'application/octet-stream',
      sizeBytes: Number(row.size_bytes) || 0,
      isInlineSafeImage: Boolean(row.is_image),
      buffer: fs.readFileSync(fullPath),
    };
  }

  // ---- Templates (Global Shared + Personal) ----
  function formatTemplateRow(r) {
    return {
      id: r.id,
      scope: r.scope,
      ownerUsername: r.owner_username || '',
      ownerSite: r.owner_site || '',
      name: r.name,
      category: r.category || '',
      waText: r.wa_text || '',
      emailSubject: r.email_subject || '',
      emailBody: r.email_body || '',
      attachments: hydrateAttachmentMeta(r.attachments_json),
      createdBy: r.created_by || '',
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  function listTemplates(user) {
    assertNotTech(user);
    const rows = user.role === 'agent'
      ? db.prepare(`
          SELECT * FROM crm_broadcast_templates
          WHERE scope = 'global' OR owner_site = ?
          ORDER BY CASE WHEN scope = 'global' THEN 0 ELSE 1 END, updated_at DESC
        `).all(siteKeyOfUser(user))
      : db.prepare(`
          SELECT * FROM crm_broadcast_templates
          ORDER BY CASE WHEN scope = 'global' THEN 0 ELSE 1 END, updated_at DESC
        `).all();
    return { items: rows.map(formatTemplateRow) };
  }

  function saveTemplate(user, input = {}) {
    assertNotTech(user);
    const id = String(input.id || '').trim();
    const isAdminOrSup = user.role === 'admin' || user.role === 'supervisor';
    let scope = String(input.scope || (isAdminOrSup ? 'global' : 'personal')).trim().toLowerCase();
    if (scope !== 'global' && scope !== 'personal') scope = 'personal';
    if (scope === 'global' && !isAdminOrSup) {
      throw Object.assign(new Error('仅管理员或主管可创建/编辑全局通用模板'), { status: 403, code: 'FORBIDDEN' });
    }
    const name = crmEmail.stripHeaderCtl(input.name || '', 80);
    if (!name) throw Object.assign(new Error('请输入模板名称'), { status: 400, code: 'INVALID_NAME' });
    const category = crmEmail.stripHeaderCtl(input.category || '', 40);
    const waText = String(input.waText || '').trim().slice(0, MAX_BROADCAST_TEXT_LEN);
    const emailSubject = crmEmail.stripHeaderCtl(input.emailSubject || '', MAX_BROADCAST_SUBJ_LEN);
    const emailBody = String(input.emailBody || '').trim().slice(0, MAX_BROADCAST_TEXT_LEN * 2);
    const attachments = normalizeAttachmentRefs(input.attachments, user);
    if (!waText && !emailBody && !attachments.length) {
      throw Object.assign(new Error('请至少填写 WhatsApp 文案、邮件正文或上传附件'), { status: 400, code: 'EMPTY_CONTENT' });
    }
    const nowIso = new Date(nowFn()).toISOString();
    const ownerSite = scope === 'global' ? '' : siteKeyOfUser(user);
    const ownerUser = scope === 'global' ? '' : (user.username || '');

    if (id) {
      const existing = db.prepare(`SELECT * FROM crm_broadcast_templates WHERE id = ?`).get(id);
      if (!existing) throw Object.assign(new Error('模板不存在'), { status: 404 });
      if (existing.scope === 'global' && !isAdminOrSup) {
        throw Object.assign(new Error('无权编辑全局通用模板'), { status: 403 });
      }
      if (existing.scope === 'personal' && user.role === 'agent' && existing.owner_site !== siteKeyOfUser(user)) {
        throw Object.assign(new Error('无权编辑他人个人模板'), { status: 403 });
      }
      db.prepare(`
        UPDATE crm_broadcast_templates
        SET name = ?, category = ?, wa_text = ?, email_subject = ?, email_body = ?, attachments_json = ?, updated_at = ?
        WHERE id = ?
      `).run(name, category, waText, emailSubject, emailBody, JSON.stringify(attachments), nowIso, id);
      return { ok: true, template: formatTemplateRow(db.prepare(`SELECT * FROM crm_broadcast_templates WHERE id = ?`).get(id)) };
    }

    const newId = `bctpl_${crypto.randomBytes(8).toString('hex')}`;
    db.prepare(`
      INSERT INTO crm_broadcast_templates(
        id, scope, owner_username, owner_site, name, category, wa_text, email_subject, email_body, attachments_json, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(newId, scope, ownerUser, ownerSite, name, category, waText, emailSubject, emailBody, JSON.stringify(attachments), user.username || '', nowIso, nowIso);
    return { ok: true, template: formatTemplateRow(db.prepare(`SELECT * FROM crm_broadcast_templates WHERE id = ?`).get(newId)) };
  }

  function deleteTemplate(user, id) {
    assertNotTech(user);
    const cleanId = String(id || '').trim();
    const row = db.prepare(`SELECT * FROM crm_broadcast_templates WHERE id = ?`).get(cleanId);
    if (!row) throw Object.assign(new Error('模板不存在'), { status: 404 });
    const isAdminOrSup = user.role === 'admin' || user.role === 'supervisor';
    if (row.scope === 'global' && !isAdminOrSup) throw Object.assign(new Error('仅管理员或主管可删除全局模板'), { status: 403 });
    if (row.scope === 'personal' && user.role === 'agent' && row.owner_site !== siteKeyOfUser(user)) {
      throw Object.assign(new Error('无权删除他人模板'), { status: 403 });
    }
    db.prepare(`DELETE FROM crm_broadcast_templates WHERE id = ?`).run(cleanId);
    return { ok: true, deleted: true, id: cleanId };
  }

  // ---- Campaigns & Queued Customer Items ----
  function summarizeCampaignCounts(campaignId) {
    const rows = db.prepare(`SELECT status, wa_status, email_status, executed_at FROM crm_broadcast_items WHERE campaign_id = ?`).all(campaignId);
    let total = rows.length;
    let executed = 0;
    let pending = 0;
    let failed = 0;
    let skipped = 0;
    let waSent = 0;
    let waPending = 0;
    let waFailed = 0;
    let emailSent = 0;
    let emailPending = 0;
    let emailFailed = 0;
    for (const r of rows) {
      if (r.executed_at || r.status === 'executed') executed += 1;
      if (r.status === 'queued' || r.status === 'processing' || r.wa_status === 'pending' || r.email_status === 'pending') pending += 1;
      if (r.status === 'failed' || r.wa_status === 'failed' || r.email_status === 'failed') failed += 1;
      if (r.status === 'skipped') skipped += 1;
      if (r.wa_status === 'sent') waSent += 1;
      else if (r.wa_status === 'pending') waPending += 1;
      else if (r.wa_status === 'failed') waFailed += 1;
      if (r.email_status === 'sent') emailSent += 1;
      else if (r.email_status === 'pending') emailPending += 1;
      else if (r.email_status === 'failed') emailFailed += 1;
    }
    return { total, executed, pending, failed, skipped, waSent, waPending, waFailed, emailSent, emailPending, emailFailed };
  }

  function formatCampaignRow(r, stats = null) {
    const s = stats || summarizeCampaignCounts(r.id);
    return {
      id: r.id,
      ownerUsername: r.owner_username || '',
      ownerSite: r.owner_site || '',
      name: r.name,
      status: r.status,
      readOnly: r.status === 'archived' || r.status === 'running' || r.status === 'pending',
      canEdit: r.status === 'draft' || r.status === 'stopped',
      canStop: r.status === 'running' || r.status === 'pending',
      channelMode: r.channel_mode || 'wa',
      waAccountId: r.wa_account_id || 'auto',
      emailStoreId: r.email_store_id || '',
      emailSenderPrefix: r.email_sender_prefix || '',
      emailAgentEnName: r.email_agent_en_name || '',
      templateId: r.template_id || '',
      waText: r.wa_text || '',
      emailSubject: r.email_subject || '',
      emailBody: r.email_body || '',
      attachments: hydrateAttachmentMeta(r.attachments_json),
      nextDispatchAt: r.next_dispatch_at || null,
      lastError: r.last_error || '',
      startedAt: r.started_at || null,
      stoppedAt: r.stopped_at || null,
      completedAt: r.completed_at || null,
      archivedAt: r.archived_at || null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      stats: s,
    };
  }

  function formatItemRow(r, custRow, campaignRow, vm) {
    const nameParts = deriveNameParts(custRow);
    const rawPhone = custRow?.primary_phone || '';
    const rawEmail = custRow?.primary_email || '';
    const displayName = vm?.isMasked
      ? piiGuard.maskDisplayName(custRow?.name || '', { firstName: custRow?.first_name, lastName: custRow?.last_name, fallbackPhone: rawPhone, fallbackEmail: rawEmail })
      : (custRow?.name || rawPhone || rawEmail || r.customer_id);
    const stores = typeof listStores === 'function' ? listStores() : [];
    const targetStore = stores.find((s) => (s.storeId || s.store_id) === campaignRow?.email_store_id);
    const previewCtx = { ...nameParts, storeDomain: targetStore?.storeDomain || targetStore?.store_domain || '' };
    const effWaRaw = String(r.custom_wa_text || '').trim() || String(campaignRow?.wa_text || '').trim();
    const effEmSubjRaw = String(r.custom_email_subject || '').trim() || String(campaignRow?.email_subject || '').trim();
    const effEmBodyRaw = String(r.custom_email_body || '').trim() || String(campaignRow?.email_body || '').trim();
    const customAtts = hydrateAttachmentMeta(r.custom_attachments_json);
    const campAtts = hydrateAttachmentMeta(campaignRow?.attachments_json);
    return {
      id: r.id,
      campaignId: r.campaign_id,
      customerId: r.customer_id,
      customerName: displayName,
      firstName: nameParts.firstName,
      customerTier: custRow?.tier || 'D',
      customerStatus: custRow?.customer_status || '',
      primaryPhone: vm?.isMasked && rawPhone ? piiGuard.maskPhone(rawPhone) : (rawPhone || null),
      primaryEmail: vm?.isMasked && rawEmail ? piiGuard.maskEmail(rawEmail) : (rawEmail || null),
      hasPhone: Boolean(rawPhone),
      hasEmail: Boolean(rawEmail),
      sourceEntry: r.source_entry || '',
      waAccountOverride: r.wa_account_override || '',
      customWaText: r.custom_wa_text || '',
      customEmailSubject: r.custom_email_subject || '',
      customEmailBody: r.custom_email_body || '',
      customAttachments: customAtts,
      hasCustomContent: Boolean(r.custom_wa_text || r.custom_email_subject || r.custom_email_body || customAtts.length),
      previewWaText: renderBroadcastTemplate(effWaRaw, previewCtx),
      previewEmailSubject: renderBroadcastTemplate(effEmSubjRaw, previewCtx),
      previewEmailBody: renderBroadcastTemplate(effEmBodyRaw, previewCtx),
      effectiveAttachmentCount: (customAtts.length ? customAtts : campAtts).length,
      status: r.status,
      waStatus: r.wa_status,
      waAccountUsed: r.wa_account_used || '',
      waMessageId: r.wa_message_id || '',
      waError: r.wa_error || '',
      waSentAt: r.wa_sent_at || null,
      emailStatus: r.email_status,
      emailMessageId: r.email_message_id || '',
      emailThreadId: r.email_thread_id || '',
      emailError: r.email_error || '',
      emailSentAt: r.email_sent_at || null,
      executed: Boolean(r.executed_at || r.status === 'executed'),
      executedAt: r.executed_at || null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  function createCampaign(user, input = {}) {
    assertCanWriteCampaign(user);
    const ownerSite = siteKeyOfUser(user);
    const name = crmEmail.stripHeaderCtl(input.name || '', 100) || `群发任务 · ${new Date(nowFn()).toISOString().slice(5, 16).replace('T', ' ')}`;
    const channelMode = ['wa', 'email', 'both'].includes(String(input.channelMode || '').toLowerCase())
      ? String(input.channelMode).toLowerCase()
      : 'wa';
    const boundStores = getUserBoundStoreIds(user);
    const defaultStore = Array.isArray(boundStores) && boundStores.length ? boundStores[0] : '';
    const emailStoreId = String(input.emailStoreId || defaultStore || '').trim().toLowerCase();
    if (emailStoreId && Array.isArray(boundStores) && !boundStores.includes(emailStoreId)) {
      throw Object.assign(new Error('无权使用该发件店铺域名'), { status: 403 });
    }
    const waAccountId = String(input.waAccountId || 'auto').trim() || 'auto';
    const templateId = String(input.templateId || '').trim();
    let waText = String(input.waText || '').trim().slice(0, MAX_BROADCAST_TEXT_LEN);
    let emailSubject = crmEmail.stripHeaderCtl(input.emailSubject || '', MAX_BROADCAST_SUBJ_LEN);
    let emailBody = String(input.emailBody || '').trim().slice(0, MAX_BROADCAST_TEXT_LEN * 2);
    let attachments = normalizeAttachmentRefs(input.attachments, user);
    if (templateId && !waText && !emailSubject && !emailBody && !attachments.length) {
      const tpl = db.prepare(`SELECT * FROM crm_broadcast_templates WHERE id = ?`).get(templateId);
      if (tpl && (tpl.scope === 'global' || user.role !== 'agent' || tpl.owner_site === ownerSite)) {
        waText = tpl.wa_text || '';
        emailSubject = tpl.email_subject || '';
        emailBody = tpl.email_body || '';
        attachments = hydrateAttachmentMeta(tpl.attachments_json);
      }
    }
    const id = `bcmp_${crypto.randomBytes(8).toString('hex')}`;
    const nowIso = new Date(nowFn()).toISOString();
    db.prepare(`
      INSERT INTO crm_broadcast_campaigns(
        id, owner_username, owner_site, name, status, channel_mode, wa_account_id,
        email_store_id, email_sender_prefix, email_agent_en_name, template_id,
        wa_text, email_subject, email_body, attachments_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      user.username || '',
      ownerSite,
      name,
      channelMode,
      waAccountId,
      emailStoreId,
      crmEmail.stripHeaderCtl(input.emailSenderPrefix || '', 40),
      crmEmail.stripHeaderCtl(input.emailAgentEnName || '', 60),
      templateId,
      waText,
      emailSubject,
      emailBody,
      JSON.stringify(attachments),
      nowIso,
      nowIso
    );
    const created = db.prepare(`SELECT * FROM crm_broadcast_campaigns WHERE id = ?`).get(id);
    return { ok: true, campaign: formatCampaignRow(created) };
  }

  function updateCampaign(user, campaignId, input = {}) {
    const cid = String(campaignId || '').trim();
    const camp = db.prepare(`SELECT * FROM crm_broadcast_campaigns WHERE id = ?`).get(cid);
    if (!camp) throw Object.assign(new Error('群发任务包不存在'), { status: 404 });
    assertCanWriteCampaign(user, camp);
    if (camp.status === 'archived') {
      throw Object.assign(new Error('已归档的任务包为只读状态，不可编辑'), { status: 400, code: 'CAMPAIGN_ARCHIVED' });
    }
    if (camp.status === 'running' || camp.status === 'pending') {
      throw Object.assign(new Error('执行中或排队中的任务包不可直接修改，请先点击「终止任务」后再编辑'), { status: 409, code: 'CAMPAIGN_ACTIVE_LOCKED' });
    }
    const name = input.name !== undefined ? crmEmail.stripHeaderCtl(input.name, 100) : camp.name;
    if (!name) throw Object.assign(new Error('任务包名称不能为空'), { status: 400 });
    const channelMode = input.channelMode !== undefined
      ? (['wa', 'email', 'both'].includes(String(input.channelMode).toLowerCase()) ? String(input.channelMode).toLowerCase() : camp.channel_mode)
      : camp.channel_mode;
    const boundStores = getUserBoundStoreIds(user);
    const emailStoreId = input.emailStoreId !== undefined ? String(input.emailStoreId || '').trim().toLowerCase() : camp.email_store_id;
    if (emailStoreId && Array.isArray(boundStores) && !boundStores.includes(emailStoreId)) {
      throw Object.assign(new Error('无权使用该发件店铺域名'), { status: 403 });
    }
    const waAccountId = input.waAccountId !== undefined ? (String(input.waAccountId || 'auto').trim() || 'auto') : camp.wa_account_id;
    const emailSenderPrefix = input.emailSenderPrefix !== undefined ? crmEmail.stripHeaderCtl(input.emailSenderPrefix || '', 40) : camp.email_sender_prefix;
    const emailAgentEnName = input.emailAgentEnName !== undefined ? crmEmail.stripHeaderCtl(input.emailAgentEnName || '', 60) : camp.email_agent_en_name;
    const templateId = input.templateId !== undefined ? String(input.templateId || '').trim() : camp.template_id;
    const waText = input.waText !== undefined ? String(input.waText || '').trim().slice(0, MAX_BROADCAST_TEXT_LEN) : camp.wa_text;
    const emailSubject = input.emailSubject !== undefined ? crmEmail.stripHeaderCtl(input.emailSubject || '', MAX_BROADCAST_SUBJ_LEN) : camp.email_subject;
    const emailBody = input.emailBody !== undefined ? String(input.emailBody || '').trim().slice(0, MAX_BROADCAST_TEXT_LEN * 2) : camp.email_body;
    const attachmentsJson = input.attachments !== undefined
      ? JSON.stringify(normalizeAttachmentRefs(input.attachments, user))
      : camp.attachments_json;
    const nowIso = new Date(nowFn()).toISOString();

    withTransaction(db, () => {
      db.prepare(`
        UPDATE crm_broadcast_campaigns
        SET name = ?, channel_mode = ?, wa_account_id = ?, email_store_id = ?,
            email_sender_prefix = ?, email_agent_en_name = ?, template_id = ?,
            wa_text = ?, email_subject = ?, email_body = ?, attachments_json = ?, updated_at = ?
        WHERE id = ?
      `).run(name, channelMode, waAccountId, emailStoreId, emailSenderPrefix, emailAgentEnName, templateId, waText, emailSubject, emailBody, attachmentsJson, nowIso, cid);

      // Keep unexecuted items' channel status flags aligned with updated channel_mode (never alter already-sent items!)
      const wantWa = channelMode === 'wa' || channelMode === 'both';
      const wantEmail = channelMode === 'email' || channelMode === 'both';
      const items = db.prepare(`SELECT id, wa_status, email_status, executed_at FROM crm_broadcast_items WHERE campaign_id = ?`).all(cid);
      for (const it of items) {
        const nextWa = it.wa_status === 'sent' ? 'sent' : (wantWa ? 'pending' : 'na');
        const nextEm = it.email_status === 'sent' ? 'sent' : (wantEmail ? 'pending' : 'na');
        if (nextWa !== it.wa_status || nextEm !== it.email_status) {
          const nextStatus = (nextWa === 'pending' || nextEm === 'pending')
            ? (it.executed_at ? 'partial' : 'queued')
            : (it.executed_at ? 'executed' : 'queued');
          db.prepare(`UPDATE crm_broadcast_items SET wa_status = ?, email_status = ?, status = ?, updated_at = ? WHERE id = ?`)
            .run(nextWa, nextEm, nextStatus, nowIso, it.id);
        }
      }
    });

    const updated = db.prepare(`SELECT * FROM crm_broadcast_campaigns WHERE id = ?`).get(cid);
    return { ok: true, campaign: formatCampaignRow(updated) };
  }

  function deleteDraftCampaign(user, campaignId) {
    const cid = String(campaignId || '').trim();
    const camp = db.prepare(`SELECT * FROM crm_broadcast_campaigns WHERE id = ?`).get(cid);
    if (!camp) throw Object.assign(new Error('群发任务包不存在'), { status: 404 });
    assertCanWriteCampaign(user, camp);
    if (camp.status === 'archived') {
      throw Object.assign(new Error('已完成归档的群发任务包不可删除'), { status: 400, code: 'ARCHIVE_IMMUTABLE' });
    }
    if (camp.status === 'running' || camp.status === 'pending') {
      throw Object.assign(new Error('请先终止任务包后再操作'), { status: 409 });
    }
    const execCnt = Number(db.prepare(`SELECT COUNT(*) AS n FROM crm_broadcast_items WHERE campaign_id = ? AND executed_at IS NOT NULL`).get(cid)?.n || 0);
    if (execCnt > 0) {
      throw Object.assign(new Error('该任务包已有已执行的客户记录，不能删除（可点击归档保留历史记录）'), { status: 400, code: 'HAS_EXECUTED_ITEMS' });
    }
    db.prepare(`DELETE FROM crm_broadcast_campaigns WHERE id = ?`).run(cid);
    return { ok: true, deleted: true, id: cid };
  }

  function archiveCampaign(user, campaignId) {
    const cid = String(campaignId || '').trim();
    const camp = db.prepare(`SELECT * FROM crm_broadcast_campaigns WHERE id = ?`).get(cid);
    if (!camp) throw Object.assign(new Error('群发任务包不存在'), { status: 404 });
    assertCanWriteCampaign(user, camp);
    if (camp.status === 'running' || camp.status === 'pending') {
      throw Object.assign(new Error('执行中或排队中的任务包需先终止或等待完成才能归档'), { status: 409 });
    }
    if (camp.status === 'archived') {
      return { ok: true, campaign: formatCampaignRow(camp) };
    }
    const nowIso = new Date(nowFn()).toISOString();
    db.prepare(`UPDATE crm_broadcast_campaigns SET status = 'archived', archived_at = ?, next_dispatch_at = NULL, updated_at = ? WHERE id = ?`)
      .run(nowIso, nowIso, cid);
    return { ok: true, campaign: formatCampaignRow(db.prepare(`SELECT * FROM crm_broadcast_campaigns WHERE id = ?`).get(cid)) };
  }

  function resolveCustomerIdForEnqueue(user, rawRef = {}) {
    if (typeof rawRef === 'string' && rawRef.trim()) {
      const rootId = resolveCluster(rawRef.trim()).rootId || rawRef.trim();
      const exists = db.prepare(`SELECT id FROM crm_customers WHERE id = ?`).get(rootId);
      return exists ? rootId : null;
    }
    if (!rawRef || typeof rawRef !== 'object') return null;
    if (rawRef.customerId) {
      const rootId = resolveCluster(String(rawRef.customerId).trim()).rootId || String(rawRef.customerId).trim();
      const exists = db.prepare(`SELECT id FROM crm_customers WHERE id = ?`).get(rootId);
      if (exists) return rootId;
    }
    // Resolve from WA chat card (phone / waChat / legacyId / email)
    const cleanPhone = normalizePhone(rawRef.phone || '');
    if (cleanPhone) {
      const hit = db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'phone' AND normalized_value = ? LIMIT 1`).get(cleanPhone)
        || db.prepare(`SELECT id AS customer_id FROM crm_customers WHERE primary_phone = ? LIMIT 1`).get(cleanPhone);
      if (hit?.customer_id) return resolveCluster(hit.customer_id).rootId || hit.customer_id;
    }
    const waChat = String(rawRef.waChat || '').trim();
    if (waChat) {
      const realChat = piiGuard.isChatToken(waChat) ? (piiGuard.resolveChatToken(db, waChat) || waChat) : waChat;
      const hit = db.prepare(`SELECT customer_id FROM crm_wa_touchpoints WHERE wa_chat_id = ? LIMIT 1`).get(realChat)
        || db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'wa_lid' AND normalized_value = ? LIMIT 1`).get(realChat);
      if (hit?.customer_id) return resolveCluster(hit.customer_id).rootId || hit.customer_id;
      const digits = realChat.split('@')[0];
      const fromChatPhone = normalizePhone(digits);
      if (fromChatPhone) {
        const phHit = db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'phone' AND normalized_value = ? LIMIT 1`).get(fromChatPhone);
        if (phHit?.customer_id) return resolveCluster(phHit.customer_id).rootId || phHit.customer_id;
      }
    }
    const legacyId = String(rawRef.legacyId || '').trim();
    const siteId = siteKeyOfUser(user);
    if (legacyId && siteId) {
      const hit = db.prepare(`SELECT customer_id FROM crm_wa_touchpoints WHERE site_id = ? AND legacy_customer_id = ? LIMIT 1`).get(siteId, legacyId)
        || db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'legacy_cid' AND normalized_value = ? LIMIT 1`).get(`${siteId}:${legacyId}`);
      if (hit?.customer_id) return resolveCluster(hit.customer_id).rootId || hit.customer_id;
    }
    const cleanEmail = normalizeEmail(rawRef.email || '');
    if (cleanEmail) {
      const hit = db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'email' AND normalized_value = ? LIMIT 1`).get(cleanEmail);
      if (hit?.customer_id) return resolveCluster(hit.customer_id).rootId || hit.customer_id;
    }
    return null;
  }

  function enqueueCustomers(user, { campaignId = '', customerIds = [], customerRef = null, sourceEntry = 'manual' } = {}) {
    assertCanWriteCampaign(user);
    const ownerSite = siteKeyOfUser(user);
    let camp = null;
    if (campaignId) {
      camp = db.prepare(`SELECT * FROM crm_broadcast_campaigns WHERE id = ?`).get(String(campaignId).trim());
      if (!camp) throw Object.assign(new Error('目标群发任务包不存在'), { status: 404 });
      assertCanWriteCampaign(user, camp);
      if (camp.status !== 'draft' && camp.status !== 'stopped') {
        throw Object.assign(new Error('只能向草稿或已终止（可编辑）的任务包挂入客户'), { status: 409, code: 'CAMPAIGN_NOT_EDITABLE' });
      }
    } else {
      // Auto-pick single editable campaign or create default draft package
      const editable = db.prepare(`
        SELECT * FROM crm_broadcast_campaigns
        WHERE owner_site = ? AND status IN ('draft', 'stopped')
        ORDER BY updated_at DESC
      `).all(ownerSite);
      if (editable.length === 1) {
        camp = editable[0];
      } else if (editable.length === 0) {
        camp = db.prepare(`SELECT * FROM crm_broadcast_campaigns WHERE id = ?`).get(
          createCampaign(user, { name: '默认待发群发队列' }).campaign.id
        );
      } else {
        // Pick latest editable if caller did not ask to choose, or return choices when explicit
        camp = editable[0];
      }
    }

    const rawRefs = [];
    if (Array.isArray(customerIds)) {
      for (const id of customerIds) rawRefs.push(id);
    }
    if (customerRef) rawRefs.push(customerRef);
    if (!rawRefs.length) throw Object.assign(new Error('请至少选择 1 位客户'), { status: 400 });

    const resolvedIds = [];
    const seen = new Set();
    for (const ref of rawRefs) {
      const cid = resolveCustomerIdForEnqueue(user, ref);
      if (!cid || seen.has(cid)) continue;
      if (!canUserAccessCustomer(user, cid)) continue;
      seen.add(cid);
      resolvedIds.push(cid);
    }
    if (!resolvedIds.length) {
      throw Object.assign(new Error('未匹配到可访问的 CRM 客户档案（请先等待会话同步或核对权限）'), { status: 404, code: 'NO_ACCESSIBLE_CUSTOMER' });
    }

    const nowIso = new Date(nowFn()).toISOString();
    const wantWa = camp.channel_mode === 'wa' || camp.channel_mode === 'both';
    const wantEmail = camp.channel_mode === 'email' || camp.channel_mode === 'both';
    let added = 0;
    let alreadyQueued = 0;

    withTransaction(db, () => {
      const checkStmt = db.prepare(`SELECT id FROM crm_broadcast_items WHERE campaign_id = ? AND customer_id = ?`);
      const insStmt = db.prepare(`
        INSERT INTO crm_broadcast_items(
          id, campaign_id, customer_id, source_entry, status, wa_status, email_status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?)
      `);
      for (const cid of resolvedIds) {
        const dup = checkStmt.get(camp.id, cid);
        if (dup) {
          alreadyQueued += 1;
          continue;
        }
        insStmt.run(
          `bcit_${crypto.randomBytes(10).toString('hex')}`,
          camp.id,
          cid,
          crmEmail.stripHeaderCtl(sourceEntry || 'manual', 32),
          wantWa ? 'pending' : 'na',
          wantEmail ? 'pending' : 'na',
          nowIso,
          nowIso
        );
        added += 1;
      }
      db.prepare(`UPDATE crm_broadcast_campaigns SET updated_at = ? WHERE id = ?`).run(nowIso, camp.id);
    });

    const freshCamp = db.prepare(`SELECT * FROM crm_broadcast_campaigns WHERE id = ?`).get(camp.id);
    return {
      ok: true,
      campaignId: camp.id,
      campaignName: camp.name,
      added,
      alreadyQueued,
      customerIds: resolvedIds,
      campaign: formatCampaignRow(freshCamp),
    };
  }

  function updateCampaignItem(user, campaignId, itemId, input = {}) {
    const camp = db.prepare(`SELECT * FROM crm_broadcast_campaigns WHERE id = ?`).get(String(campaignId || '').trim());
    if (!camp) throw Object.assign(new Error('群发任务包不存在'), { status: 404 });
    assertCanWriteCampaign(user, camp);
    if (camp.status !== 'draft' && camp.status !== 'stopped') {
      throw Object.assign(new Error('当前任务包不可编辑客户定制内容（请先终止或选择草稿任务包）'), { status: 409 });
    }
    const item = db.prepare(`SELECT * FROM crm_broadcast_items WHERE id = ? AND campaign_id = ?`).get(String(itemId || '').trim(), camp.id);
    if (!item) throw Object.assign(new Error('队列客户不存在'), { status: 404 });
    if (item.executed_at && item.wa_status !== 'pending' && item.email_status !== 'pending') {
      throw Object.assign(new Error('该客户已完成执行，保留执行标记不可再编辑'), { status: 400, code: 'ITEM_ALREADY_EXECUTED' });
    }
    const customWaText = input.customWaText !== undefined ? String(input.customWaText || '').trim().slice(0, MAX_BROADCAST_TEXT_LEN) : item.custom_wa_text;
    const customEmailSubject = input.customEmailSubject !== undefined ? crmEmail.stripHeaderCtl(input.customEmailSubject || '', MAX_BROADCAST_SUBJ_LEN) : item.custom_email_subject;
    const customEmailBody = input.customEmailBody !== undefined ? String(input.customEmailBody || '').trim().slice(0, MAX_BROADCAST_TEXT_LEN * 2) : item.custom_email_body;
    const waAccountOverride = input.waAccountOverride !== undefined ? String(input.waAccountOverride || '').trim() : item.wa_account_override;
    const customAttsJson = input.customAttachments !== undefined
      ? JSON.stringify(normalizeAttachmentRefs(input.customAttachments, user))
      : item.custom_attachments_json;
    const nowIso = new Date(nowFn()).toISOString();
    db.prepare(`
      UPDATE crm_broadcast_items
      SET custom_wa_text = ?, custom_email_subject = ?, custom_email_body = ?,
          wa_account_override = ?, custom_attachments_json = ?, updated_at = ?
      WHERE id = ?
    `).run(customWaText, customEmailSubject, customEmailBody, waAccountOverride, customAttsJson, nowIso, item.id);
    db.prepare(`UPDATE crm_broadcast_campaigns SET updated_at = ? WHERE id = ?`).run(nowIso, camp.id);
    const updatedItem = db.prepare(`SELECT * FROM crm_broadcast_items WHERE id = ?`).get(item.id);
    const cust = db.prepare(`SELECT * FROM crm_customers WHERE id = ?`).get(updatedItem.customer_id);
    return { ok: true, item: formatItemRow(updatedItem, cust, camp, getViewerMode(user)) };
  }

  function removeCampaignItem(user, campaignId, itemId) {
    const camp = db.prepare(`SELECT * FROM crm_broadcast_campaigns WHERE id = ?`).get(String(campaignId || '').trim());
    if (!camp) throw Object.assign(new Error('群发任务包不存在'), { status: 404 });
    assertCanWriteCampaign(user, camp);
    if (camp.status !== 'draft' && camp.status !== 'stopped') {
      throw Object.assign(new Error('执行中、排队中或已归档的任务包不可移除客户'), { status: 409 });
    }
    const item = db.prepare(`SELECT * FROM crm_broadcast_items WHERE id = ? AND campaign_id = ?`).get(String(itemId || '').trim(), camp.id);
    if (!item) throw Object.assign(new Error('队列客户不存在'), { status: 404 });
    if (item.executed_at) {
      throw Object.assign(new Error('已执行的客户需保留发送标记，不可从任务包移除'), { status: 400, code: 'ITEM_ALREADY_EXECUTED' });
    }
    db.prepare(`DELETE FROM crm_broadcast_items WHERE id = ?`).run(item.id);
    db.prepare(`UPDATE crm_broadcast_campaigns SET updated_at = ? WHERE id = ?`).run(new Date(nowFn()).toISOString(), camp.id);
    return { ok: true, removed: true, id: item.id };
  }

  // ---- Transactional Launch & Stop ----
  function startCampaign(user, campaignId) {
    const cid = String(campaignId || '').trim();
    const nowIso = new Date(nowFn()).toISOString();
    let startedCamp = null;

    withTransaction(db, () => {
      const camp = db.prepare(`SELECT * FROM crm_broadcast_campaigns WHERE id = ?`).get(cid);
      if (!camp) throw Object.assign(new Error('群发任务包不存在'), { status: 404 });
      assertCanWriteCampaign(user, camp);
      if (camp.status === 'archived') {
        throw Object.assign(new Error('已归档的任务包为只读状态，不可重复执行'), { status: 400, code: 'CAMPAIGN_ARCHIVED' });
      }
      if (camp.status === 'running' || camp.status === 'pending') {
        throw Object.assign(new Error('该任务包已在执行/排队中'), { status: 409, code: 'ALREADY_RUNNING' });
      }

      // STRICT NO-PARALLELISM MUTEX per owner_site
      const busy = db.prepare(`
        SELECT id, name, status FROM crm_broadcast_campaigns
        WHERE owner_site = ? AND id <> ? AND status IN ('running', 'pending')
        LIMIT 1
      `).get(camp.owner_site, cid);
      if (busy) {
        throw Object.assign(
          new Error(`任务包不能并行执行：当前已有进行中的任务包「${busy.name}」（${busy.status === 'pending' ? '等待配额排队中' : '执行中'}），请等待完成或先终止后再启动新任务包`),
          { status: 409, code: 'PARALLEL_CAMPAIGN_BLOCKED', blockingCampaignId: busy.id }
        );
      }

      const items = db.prepare(`SELECT * FROM crm_broadcast_items WHERE campaign_id = ?`).all(cid);
      if (!items.length) {
        throw Object.assign(new Error('该任务包还没有挂入任何客户'), { status: 400, code: 'EMPTY_CAMPAIGN' });
      }
      const wantWa = camp.channel_mode === 'wa' || camp.channel_mode === 'both';
      const wantEmail = camp.channel_mode === 'email' || camp.channel_mode === 'both';
      const campAtts = hydrateAttachmentMeta(camp.attachments_json);

      // Re-arm only unexecuted channels on unexecuted/failed items (NEVER reset already-sent channels!)
      let actionableCount = 0;
      for (const it of items) {
        const itAtts = hydrateAttachmentMeta(it.custom_attachments_json);
        const effAtts = itAtts.length ? itAtts : campAtts;
        const effWa = String(it.custom_wa_text || '').trim() || String(camp.wa_text || '').trim();
        const effSubj = String(it.custom_email_subject || '').trim() || String(camp.email_subject || '').trim();
        const effBody = String(it.custom_email_body || '').trim() || String(camp.email_body || '').trim();

        const nextWa = it.wa_status === 'sent' ? 'sent' : (wantWa ? 'pending' : 'na');
        const nextEm = it.email_status === 'sent' ? 'sent' : (wantEmail ? 'pending' : 'na');
        if (nextWa === 'pending' && !effWa && !effAtts.length) {
          throw Object.assign(new Error('请先配置 WhatsApp 群发模板文案或上传图片/附件'), { status: 400, code: 'MISSING_WA_CONTENT' });
        }
        if (nextEm === 'pending') {
          if (!camp.email_store_id) {
            throw Object.assign(new Error('请选择邮件群发的发件店铺域名'), { status: 400, code: 'MISSING_EMAIL_STORE' });
          }
          if (!effSubj || (!effBody && !effAtts.length)) {
            throw Object.assign(new Error('请先填写邮件主题与正文（或上传附件）'), { status: 400, code: 'MISSING_EMAIL_CONTENT' });
          }
        }
        if (nextWa === 'pending' || nextEm === 'pending') {
          actionableCount += 1;
          const nextSt = it.executed_at ? 'partial' : 'queued';
          db.prepare(`
            UPDATE crm_broadcast_items
            SET status = ?, wa_status = ?, email_status = ?, wa_error = CASE WHEN ? = 'pending' THEN '' ELSE wa_error END,
                email_error = CASE WHEN ? = 'pending' THEN '' ELSE email_error END, updated_at = ?
            WHERE id = ?
          `).run(nextSt, nextWa, nextEm, nextWa, nextEm, nowIso, it.id);
        }
      }

      if (actionableCount === 0) {
        throw Object.assign(new Error('任务包内所有客户均已执行完毕，无需重复启动'), { status: 400, code: 'NOTHING_PENDING' });
      }

      db.prepare(`
        UPDATE crm_broadcast_campaigns
        SET status = 'running',
            started_at = COALESCE(started_at, ?),
            stopped_at = NULL,
            next_dispatch_at = NULL,
            last_error = '',
            updated_at = ?
        WHERE id = ?
      `).run(nowIso, nowIso, cid);
      startedCamp = db.prepare(`SELECT * FROM crm_broadcast_campaigns WHERE id = ?`).get(cid);
    });

    emitBroadcastUpdate(startedCamp.owner_site, startedCamp.id, 'started');
    scheduleImmediateTick();
    return { ok: true, campaign: formatCampaignRow(startedCamp) };
  }

  function stopCampaign(user, campaignId) {
    const cid = String(campaignId || '').trim();
    const camp = db.prepare(`SELECT * FROM crm_broadcast_campaigns WHERE id = ?`).get(cid);
    if (!camp) throw Object.assign(new Error('群发任务包不存在'), { status: 404 });
    assertCanWriteCampaign(user, camp);
    if (camp.status !== 'running' && camp.status !== 'pending') {
      throw Object.assign(new Error('仅执行中或等待排队（Pending）状态的任务包可终止'), { status: 400, code: 'NOT_STOPPABLE' });
    }
    const nowIso = new Date(nowFn()).toISOString();
    withTransaction(db, () => {
      // Revert any mid-processing item back to queued/partial while strictly preserving all executed marks!
      db.prepare(`
        UPDATE crm_broadcast_items
        SET status = CASE WHEN executed_at IS NOT NULL THEN 'partial' ELSE 'queued' END,
            updated_at = ?
        WHERE campaign_id = ? AND status = 'processing'
      `).run(nowIso, cid);
      db.prepare(`
        UPDATE crm_broadcast_campaigns
        SET status = 'stopped', stopped_at = ?, next_dispatch_at = NULL, updated_at = ?
        WHERE id = ?
      `).run(nowIso, nowIso, cid);
    });
    const fresh = db.prepare(`SELECT * FROM crm_broadcast_campaigns WHERE id = ?`).get(cid);
    emitBroadcastUpdate(fresh.owner_site, fresh.id, 'stopped');
    return { ok: true, campaign: formatCampaignRow(fresh) };
  }

  function emitBroadcastUpdate(ownerSite, campaignId, action = 'updated') {
    const targets = ownerSite ? [ownerSite] : [];
    onNotify({ targetOwners: targets }, { type: 'broadcast:updated', campaignId, ownerSite, action });
  }

  function scheduleImmediateTick() {
    if (!autoKick || closed || kickTimer) return;
    kickTimer = setTimeout(() => {
      kickTimer = null;
      if (closed) return;
      tickBroadcastQueue().catch((err) => {
        if (!closed) console.error(`broadcast tick error=${err?.message || 'unknown'}`);
      });
    }, 60);
    kickTimer.unref?.();
  }

  function close() {
    closed = true;
    if (kickTimer) {
      clearTimeout(kickTimer);
      kickTimer = null;
    }
  }

  function computeItemAggregateStatus(it) {
    const ws = it.wa_status;
    const es = it.email_status;
    const anyPending = ws === 'pending' || es === 'pending';
    const anySent = ws === 'sent' || es === 'sent';
    const anyFailed = ws === 'failed' || es === 'failed';
    if (anyPending) return anySent ? 'partial' : 'queued';
    if (anySent && !anyFailed) return 'executed';
    if (anySent && anyFailed) return 'partial';
    if (anyFailed) return 'failed';
    return 'skipped';
  }

  function resolveCustomerContactTarget(customerId, ownerSite) {
    const { rootId, memberIds } = resolveCluster(customerId);
    const ids = memberIds.length ? memberIds : [rootId || customerId];
    const ph = ids.map(() => '?').join(', ');
    const cust = db.prepare(`SELECT * FROM crm_customers WHERE id = ?`).get(rootId || customerId);
    const waTp = db.prepare(`
      SELECT wa_chat_id, site_id, last_message_at
      FROM crm_wa_touchpoints
      WHERE customer_id IN (${ph}) AND lower(site_id) = ? AND COALESCE(wa_chat_id, '') <> ''
      ORDER BY COALESCE(last_message_at, '') DESC LIMIT 1
    `).get(...ids, String(ownerSite || '').toLowerCase());
    const phoneRow = db.prepare(`
      SELECT normalized_value FROM crm_customer_identities
      WHERE customer_id IN (${ph}) AND kind = 'phone' LIMIT 1
    `).get(...ids);
    const emailRow = db.prepare(`
      SELECT normalized_value FROM crm_customer_identities
      WHERE customer_id IN (${ph}) AND kind = 'email' LIMIT 1
    `).get(...ids);
    const phone = normalizePhone(cust?.primary_phone || phoneRow?.normalized_value || '');
    const waChat = waTp?.wa_chat_id || (phone ? `${phone.replace(/\D+/g, '')}@c.us` : '');
    const email = normalizeEmail(cust?.primary_email || emailRow?.normalized_value || '');
    return { cust, rootId: rootId || customerId, phone, waChat, email };
  }

  async function tickBroadcastQueue({ maxEmailsPerTick = 50, maxWaPerTick = HOURLY_LIMIT } = {}) {
    if (closed || tickRunning) return { skipped: true };
    tickRunning = true;
    const summary = { processedCampaigns: 0, waSent: 0, emailSent: 0, archived: 0 };
    try {
      const activeCampaigns = db.prepare(`
        SELECT * FROM crm_broadcast_campaigns
        WHERE status IN ('running', 'pending')
        ORDER BY COALESCE(started_at, created_at) ASC
      `).all();

      for (const campRow of activeCampaigns) {
        summary.processedCampaigns += 1;
        const cid = campRow.id;
        const ownerSite = campRow.owner_site;
        const campAtts = hydrateAttachmentMeta(campRow.attachments_json);
        const stores = typeof listStores === 'function' ? listStores() : [];
        const targetStore = stores.find((s) => (s.storeId || s.store_id) === campRow.email_store_id);
        const storeDomain = targetStore?.storeDomain || targetStore?.store_domain || '';
        const syntheticActor = {
          username: campRow.owner_username || ownerSite || 'system',
          name: campRow.owner_username || ownerSite || 'system',
          role: ownerSite && ownerSite !== 'master' && ownerSite !== 'admin' ? 'agent' : 'admin',
          site: ownerSite || null,
        };

        // 1) Process UNLIMITED Email sends first
        let emDoneThisTick = 0;
        const emailPendingItems = db.prepare(`
          SELECT * FROM crm_broadcast_items
          WHERE campaign_id = ? AND email_status = 'pending'
          ORDER BY created_at ASC, rowid ASC
          LIMIT ?
        `).all(cid, maxEmailsPerTick);

        for (const it of emailPendingItems) {
          // Re-check campaign not stopped mid-loop
          const liveCamp = db.prepare(`SELECT status FROM crm_broadcast_campaigns WHERE id = ?`).get(cid);
          if (!liveCamp || (liveCamp.status !== 'running' && liveCamp.status !== 'pending')) break;

          const target = resolveCustomerContactTarget(it.customer_id, ownerSite);
          const nowIso = new Date(nowFn()).toISOString();
          if (!target.email) {
            const nextSt = computeItemAggregateStatus({ ...it, email_status: 'skipped' });
            db.prepare(`UPDATE crm_broadcast_items SET email_status = 'skipped', email_error = '客户无邮箱', status = ?, updated_at = ? WHERE id = ?`)
              .run(nextSt, nowIso, it.id);
            continue;
          }
          const sup = emailService?.isEmailSuppressed?.(target.email, campRow.email_store_id || '');
          if (sup) {
            const nextSt = computeItemAggregateStatus({ ...it, email_status: 'skipped' });
            db.prepare(`UPDATE crm_broadcast_items SET email_status = 'skipped', email_error = ?, status = ?, updated_at = ? WHERE id = ?`)
              .run(`邮箱已退订/抑制 (${sup.reason || 'suppressed'})`, nextSt, nowIso, it.id);
            continue;
          }

          const ctx = { ...deriveNameParts(target.cust), storeDomain };
          const subj = renderBroadcastTemplate(it.custom_email_subject || campRow.email_subject, ctx) || '(No Subject)';
          const body = renderBroadcastTemplate(it.custom_email_body || campRow.email_body, ctx);
          const itAtts = hydrateAttachmentMeta(it.custom_attachments_json);
          const effAtts = itAtts.length ? itAtts : campAtts;
          const sendAtts = [];
          for (const a of effAtts) {
            try {
              const p = path.join(broadcastFilesDirOf(dataDir), path.basename(a.storageKey));
              if (fs.existsSync(p)) {
                sendAtts.push({
                  filename: a.filename,
                  contentType: a.contentType,
                  contentBase64: fs.readFileSync(p).toString('base64'),
                });
              }
            } catch {}
          }

          db.prepare(`UPDATE crm_broadcast_items SET status = 'processing', updated_at = ? WHERE id = ?`).run(nowIso, it.id);
          try {
            if (!emailService || typeof emailService.sendCustomerEmail !== 'function') {
              throw new Error('邮件服务未启用');
            }
            const res = await emailService.sendCustomerEmail(syntheticActor, target.rootId, {
              storeId: campRow.email_store_id,
              toEmail: target.email,
              senderPrefix: campRow.email_sender_prefix || '',
              agentEnglishName: campRow.email_agent_en_name || '',
              subject: subj,
              text: body || (sendAtts.length ? '(见附件)' : ''),
              attachments: sendAtts,
            });
            const sentIso = new Date(nowFn()).toISOString();
            const refreshed = db.prepare(`SELECT wa_status, executed_at FROM crm_broadcast_items WHERE id = ?`).get(it.id);
            const nextSt = computeItemAggregateStatus({ wa_status: refreshed.wa_status, email_status: 'sent' });
            db.prepare(`
              UPDATE crm_broadcast_items
              SET email_status = 'sent', email_message_id = ?, email_thread_id = ?, email_error = '',
                  email_sent_at = ?, executed_at = COALESCE(executed_at, ?), status = ?, updated_at = ?
              WHERE id = ?
            `).run(res?.message?.id || res?.messageId || '', res?.thread?.id || res?.threadId || '', sentIso, sentIso, nextSt, sentIso, it.id);
            summary.emailSent += 1;
            emDoneThisTick += 1;
          } catch (err) {
            const failIso = new Date(nowFn()).toISOString();
            const refreshed = db.prepare(`SELECT wa_status FROM crm_broadcast_items WHERE id = ?`).get(it.id);
            const nextSt = computeItemAggregateStatus({ wa_status: refreshed.wa_status, email_status: 'failed' });
            db.prepare(`
              UPDATE crm_broadcast_items
              SET email_status = 'failed', email_error = ?, status = ?, updated_at = ?
              WHERE id = ?
            `).run(String(err?.message || '邮件发送失败').slice(0, 240), nextSt, failIso, it.id);
          }
        }

        // 2) Process RATE-LIMITED WhatsApp sends (MAX 10 customers / rolling 60 minutes per WA account!)
        let waHitRateLimitAt = null;
        const waPendingItems = db.prepare(`
          SELECT * FROM crm_broadcast_items
          WHERE campaign_id = ? AND wa_status = 'pending'
          ORDER BY created_at ASC, rowid ASC
          LIMIT ?
        `).all(cid, Math.max(maxWaPerTick, HOURLY_LIMIT * 2));

        let cachedAccounts = null;
        let waSentCountThisCamp = 0;
        for (const it of waPendingItems) {
          if (waSentCountThisCamp >= maxWaPerTick) break;
          const liveCamp = db.prepare(`SELECT status FROM crm_broadcast_campaigns WHERE id = ?`).get(cid);
          if (!liveCamp || (liveCamp.status !== 'running' && liveCamp.status !== 'pending')) break;

          const target = resolveCustomerContactTarget(it.customer_id, ownerSite);
          const nowMs = nowFn();
          const nowIso = new Date(nowMs).toISOString();
          if (!target.waChat) {
            const refreshed = db.prepare(`SELECT email_status FROM crm_broadcast_items WHERE id = ?`).get(it.id);
            const nextSt = computeItemAggregateStatus({ wa_status: 'skipped', email_status: refreshed.email_status });
            db.prepare(`UPDATE crm_broadcast_items SET wa_status = 'skipped', wa_error = '客户无 WhatsApp 手机号', status = ?, updated_at = ? WHERE id = ?`)
              .run(nextSt, nowIso, it.id);
            continue;
          }

          let chosenAccount = String(it.wa_account_override || campRow.wa_account_id || 'auto').trim();
          if (!chosenAccount || chosenAccount === 'auto') {
            if (!cachedAccounts) cachedAccounts = await fetchLiveWaAccountsForSite(ownerSite);
            const onlineAccs = (cachedAccounts || [])
              .map((a) => ({ ...a, id: String(a.id || a.account || '').trim() }))
              .filter((a) => a.id && (a.state === 'online' || a.state === 'connected'));
            // Pick first online account that still has remaining hourly quota!
            let picked = null;
            for (const acc of onlineAccs) {
              const q = getWaAccountQuota(ownerSite, acc.id, nowMs);
              if (q.remaining > 0) { picked = acc.id; break; }
            }
            if (!picked) {
              if (onlineAccs.length > 0) {
                // All online accounts hit 10/hr quota -> pick soonest releasing slot
                const slots = onlineAccs.map((a) => getWaAccountQuota(ownerSite, a.id, nowMs).nextSlotAt).filter(Boolean).sort();
                waHitRateLimitAt = slots[0] || new Date(nowMs + 60_000).toISOString();
                break;
              }
              chosenAccount = String(cachedAccounts?.[0]?.id || cachedAccounts?.[0]?.account || 'a1').trim();
            } else {
              chosenAccount = picked;
            }
          }

          // Strict rolling 60-min quota gate for chosenAccount
          const quota = getWaAccountQuota(ownerSite, chosenAccount, nowMs);
          if (quota.remaining <= 0) {
            waHitRateLimitAt = quota.nextSlotAt || new Date(nowMs + 60_000).toISOString();
            // If campaign uses explicit single account, all remaining WA items wait for this account
            if (campRow.wa_account_id && campRow.wa_account_id !== 'auto' && !it.wa_account_override) break;
            continue;
          }

          const ctx = { ...deriveNameParts(target.cust), storeDomain };
          const waText = renderBroadcastTemplate(it.custom_wa_text || campRow.wa_text, ctx);
          const itAtts = hydrateAttachmentMeta(it.custom_attachments_json);
          const effAtts = itAtts.length ? itAtts : campAtts;
          const reqId = `bc_${it.id}_${Date.now().toString(36)}`.slice(0, 48);

          db.prepare(`UPDATE crm_broadcast_items SET status = 'processing', updated_at = ? WHERE id = ?`).run(nowIso, it.id);
          const sendRes = await dispatchWaBroadcastMessage({
            siteId: ownerSite,
            accountId: chosenAccount,
            to: target.waChat,
            text: waText,
            attachments: effAtts.map((a) => ({ storageKey: a.storageKey, filename: a.filename, contentType: a.contentType })),
            requestId: reqId,
            actorName: campRow.owner_username || ownerSite || 'system',
          });

          const doneMs = nowFn();
          const doneIso = new Date(doneMs).toISOString();
          if (sendRes?.ok) {
            const actualAcc = sendRes.accountId || chosenAccount;
            withTransaction(db, () => {
              db.prepare(`
                INSERT INTO crm_broadcast_wa_quota(id, site_id, account_id, customer_id, campaign_id, item_id, sent_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
              `).run(`bcq_${crypto.randomBytes(10).toString('hex')}`, ownerSite, actualAcc, target.rootId, cid, it.id, doneIso);
              const refreshed = db.prepare(`SELECT email_status FROM crm_broadcast_items WHERE id = ?`).get(it.id);
              const nextSt = computeItemAggregateStatus({ wa_status: 'sent', email_status: refreshed.email_status });
              db.prepare(`
                UPDATE crm_broadcast_items
                SET wa_status = 'sent', wa_account_used = ?, wa_message_id = ?, wa_error = '',
                    wa_sent_at = ?, executed_at = COALESCE(executed_at, ?), status = ?, updated_at = ?
                WHERE id = ?
              `).run(actualAcc, sendRes.messageId || '', doneIso, doneIso, nextSt, doneIso, it.id);
              db.prepare(`UPDATE crm_customers SET last_contact_at = ?, last_contact_by = ?, last_contact_channel = 'whatsapp', updated_at = ? WHERE id = ?`)
                .run(doneIso, campRow.owner_username || ownerSite, doneIso, target.rootId);
              if (typeof addTimeline === 'function') {
                addTimeline({
                  customerId: target.rootId,
                  storeId: campRow.email_store_id || '',
                  category: 'whatsapp',
                  title: `群发任务「${campRow.name}」发送 WhatsApp 消息`,
                  detail: (waText || `[附件 ×${effAtts.length}]`).slice(0, 180),
                  actor: campRow.owner_username || ownerSite,
                  meta: { campaignId: cid, itemId: it.id, accountId: actualAcc, attachmentCount: effAtts.length },
                  occurredAt: doneIso,
                });
              }
            });
            summary.waSent += 1;
            waSentCountThisCamp += 1;
          } else {
            const refreshed = db.prepare(`SELECT email_status FROM crm_broadcast_items WHERE id = ?`).get(it.id);
            const nextSt = computeItemAggregateStatus({ wa_status: 'failed', email_status: refreshed.email_status });
            db.prepare(`
              UPDATE crm_broadcast_items
              SET wa_status = 'failed', wa_error = ?, status = ?, updated_at = ?
              WHERE id = ?
            `).run(String(sendRes?.error || 'WhatsApp 发送失败').slice(0, 240), nextSt, doneIso, it.id);
          }
        }

        // 3) Evaluate post-tick campaign state: auto-archive when 0 pending items, else pending (quota wait) or running!
        const liveAfter = db.prepare(`SELECT status FROM crm_broadcast_campaigns WHERE id = ?`).get(cid);
        if (!liveAfter || (liveAfter.status !== 'running' && liveAfter.status !== 'pending')) {
          continue;
        }
        const remPending = Number(db.prepare(`
          SELECT COUNT(*) AS n FROM crm_broadcast_items
          WHERE campaign_id = ? AND (wa_status = 'pending' OR email_status = 'pending')
        `).get(cid)?.n || 0);
        // If WA items still remain after hitting maxWaPerTick, immediately evaluate rolling quota for instant 'pending' transition
        if (remPending > 0 && !waHitRateLimitAt) {
          const remWa = Number(db.prepare(`
            SELECT COUNT(*) AS n FROM crm_broadcast_items
            WHERE campaign_id = ? AND wa_status = 'pending'
          `).get(cid)?.n || 0);
          if (remWa > 0) {
            const checkNowMs = nowFn();
            const explicitAcc = String(campRow.wa_account_id || '').trim();
            if (explicitAcc && explicitAcc !== 'auto') {
              const q = getWaAccountQuota(ownerSite, explicitAcc, checkNowMs);
              if (q.remaining <= 0) waHitRateLimitAt = q.nextSlotAt || new Date(checkNowMs + 60_000).toISOString();
            } else {
              if (!cachedAccounts) cachedAccounts = await fetchLiveWaAccountsForSite(ownerSite);
              const onlineAccs = (cachedAccounts || [])
                .map((a) => ({ ...a, id: String(a.id || a.account || '').trim() }))
                .filter((a) => a.id && (a.state === 'online' || a.state === 'connected'));
              if (onlineAccs.length > 0 && onlineAccs.every((a) => getWaAccountQuota(ownerSite, a.id, checkNowMs).remaining <= 0)) {
                const slots = onlineAccs.map((a) => getWaAccountQuota(ownerSite, a.id, checkNowMs).nextSlotAt).filter(Boolean).sort();
                waHitRateLimitAt = slots[0] || new Date(checkNowMs + 60_000).toISOString();
              }
            }
          }
        }
        const updIso = new Date(nowFn()).toISOString();
        if (remPending === 0) {
          // ALL items finished -> AUTO READ-ONLY ARCHIVE (never delete!)
          db.prepare(`
            UPDATE crm_broadcast_campaigns
            SET status = 'archived', completed_at = ?, archived_at = ?, next_dispatch_at = NULL, updated_at = ?
            WHERE id = ?
          `).run(updIso, updIso, updIso, cid);
          summary.archived += 1;
          emitBroadcastUpdate(ownerSite, cid, 'archived');
        } else if (waHitRateLimitAt) {
          db.prepare(`
            UPDATE crm_broadcast_campaigns
            SET status = 'pending', next_dispatch_at = ?, updated_at = ?
            WHERE id = ?
          `).run(waHitRateLimitAt, updIso, cid);
          emitBroadcastUpdate(ownerSite, cid, 'quota_pending');
        } else {
          db.prepare(`
            UPDATE crm_broadcast_campaigns
            SET status = 'running', next_dispatch_at = NULL, updated_at = ?
            WHERE id = ?
          `).run(updIso, cid);
          if (emDoneThisTick > 0 || waSentCountThisCamp > 0) {
            emitBroadcastUpdate(ownerSite, cid, 'progress');
            // More unlimited emails or WA slots still ready -> immediately schedule next tick
            scheduleImmediateTick();
          }
        }
      }
    } finally {
      tickRunning = false;
    }
    return summary;
  }

  // ---- Dashboard, Campaign List/Detail & Customer Broadcast Marks ----
  async function getDashboard(user) {
    assertNotTech(user);
    const isAgent = user.role === 'agent';
    const ownerSite = siteKeyOfUser(user);
    const camps = isAgent
      ? db.prepare(`SELECT * FROM crm_broadcast_campaigns WHERE owner_site = ? ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'pending' THEN 1 WHEN 'draft' THEN 2 WHEN 'stopped' THEN 3 ELSE 4 END, updated_at DESC`).all(ownerSite)
      : db.prepare(`SELECT * FROM crm_broadcast_campaigns ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'pending' THEN 1 WHEN 'draft' THEN 2 WHEN 'stopped' THEN 3 ELSE 4 END, updated_at DESC`).all();

    const formattedCamps = camps.map((c) => formatCampaignRow(c));
    const activeCampaign = formattedCamps.find((c) => c.status === 'running' || c.status === 'pending') || null;
    const editableCampaigns = formattedCamps.filter((c) => c.status === 'draft' || c.status === 'stopped');
    const archivedCampaigns = formattedCamps.filter((c) => c.status === 'archived');

    let totalQueued = 0;
    let totalExecuted = 0;
    let totalPending = 0;
    let totalFailed = 0;
    let totalWaSent = 0;
    let totalEmailSent = 0;
    for (const c of formattedCamps) {
      totalQueued += c.stats.total;
      totalExecuted += c.stats.executed;
      totalPending += c.stats.pending;
      totalFailed += c.stats.failed;
      totalWaSent += c.stats.waSent;
      totalEmailSent += c.stats.emailSent;
    }

    // Live WA accounts & rolling 1-hour quota resources
    const nowMs = nowFn();
    const waResources = [];
    const sitesToInspect = isAgent
      ? [ownerSite]
      : Array.from(new Set([
          ...camps.map((c) => c.owner_site).filter(Boolean),
          ...db.prepare(`SELECT DISTINCT site_id FROM crm_broadcast_wa_quota WHERE sent_at > ?`).all(new Date(nowMs - WINDOW_MS).toISOString()).map((r) => r.site_id),
        ]));
    for (const st of sitesToInspect) {
      if (!st) continue;
      const liveAccs = await fetchLiveWaAccountsForSite(st);
      const seenAcc = new Set();
      for (const a of liveAccs) {
        const accId = String(a.id || a.account || '').trim();
        if (!accId || seenAcc.has(accId)) continue;
        seenAcc.add(accId);
        const q = getWaAccountQuota(st, accId, nowMs);
        waResources.push({
          siteId: st,
          accountId: accId,
          accountName: a.name || accId,
          state: a.state || 'unknown',
          ...q,
        });
      }
      // Include any account with quota usage in last hour even if temporarily offline/disconnected
      const recentUsed = db.prepare(`SELECT DISTINCT account_id FROM crm_broadcast_wa_quota WHERE site_id = ? AND sent_at > ?`)
        .all(st, new Date(nowMs - WINDOW_MS).toISOString());
      for (const r of recentUsed) {
        if (seenAcc.has(r.account_id)) continue;
        const q = getWaAccountQuota(st, r.account_id, nowMs);
        waResources.push({
          siteId: st,
          accountId: r.account_id,
          accountName: r.account_id,
          state: 'unknown',
          ...q,
        });
      }
    }

    const emailChannels = emailService?.listEmailThreads
      ? (emailService.listEmailThreads(user, { limit: 1 }).availableChannels || [])
      : [];

    return {
      summary: {
        totalCampaigns: formattedCamps.length,
        activeCount: formattedCamps.filter((c) => c.status === 'running' || c.status === 'pending').length,
        editableCount: editableCampaigns.length,
        archivedCount: archivedCampaigns.length,
        totalQueued,
        totalExecuted,
        totalPending,
        totalFailed,
        totalWaSent,
        totalEmailSent,
        waHourlyLimit: HOURLY_LIMIT,
      },
      activeCampaign,
      campaigns: formattedCamps,
      waResources,
      emailChannels,
      templates: listTemplates(user).items,
    };
  }

  function getCampaignDetail(user, campaignId) {
    const cid = String(campaignId || '').trim();
    const camp = db.prepare(`SELECT * FROM crm_broadcast_campaigns WHERE id = ?`).get(cid);
    if (!camp) throw Object.assign(new Error('群发任务包不存在'), { status: 404 });
    assertCanReadCampaign(user, camp);
    const vm = getViewerMode(user);
    const rawItems = db.prepare(`
      SELECT * FROM crm_broadcast_items
      WHERE campaign_id = ?
      ORDER BY CASE WHEN executed_at IS NULL THEN 0 ELSE 1 END, created_at ASC, rowid ASC
    `).all(cid);
    const custMap = new Map();
    if (rawItems.length) {
      const cids = Array.from(new Set(rawItems.map((x) => x.customer_id)));
      const ph = cids.map(() => '?').join(', ');
      for (const c of db.prepare(`SELECT * FROM crm_customers WHERE id IN (${ph})`).all(...cids)) {
        custMap.set(c.id, c);
      }
    }
    return {
      campaign: formatCampaignRow(camp),
      items: rawItems.map((it) => formatItemRow(it, custMap.get(it.customer_id), camp, vm)),
    };
  }

  function getCustomerBroadcastMarks(user) {
    assertNotTech(user);
    const isAgent = user.role === 'agent';
    const ownerSite = siteKeyOfUser(user);
    const rows = isAgent
      ? db.prepare(`
          SELECT i.customer_id, i.campaign_id, i.status, i.executed_at, i.wa_status, i.email_status, c.status AS camp_status, c.name AS camp_name
          FROM crm_broadcast_items i
          JOIN crm_broadcast_campaigns c ON c.id = i.campaign_id
          WHERE c.owner_site = ?
          ORDER BY i.updated_at DESC
        `).all(ownerSite)
      : db.prepare(`
          SELECT i.customer_id, i.campaign_id, i.status, i.executed_at, i.wa_status, i.email_status, c.status AS camp_status, c.name AS camp_name
          FROM crm_broadcast_items i
          JOIN crm_broadcast_campaigns c ON c.id = i.campaign_id
          ORDER BY i.updated_at DESC
        `).all();

    const marks = {};
    for (const r of rows) {
      if (!marks[r.customer_id]) {
        marks[r.customer_id] = { queuedCount: 0, executedCount: 0, lastExecutedAt: null, activeCampaigns: [] };
      }
      const m = marks[r.customer_id];
      if (r.executed_at) {
        m.executedCount += 1;
        if (!m.lastExecutedAt || r.executed_at > m.lastExecutedAt) m.lastExecutedAt = r.executed_at;
      }
      if (r.camp_status !== 'archived' && !r.executed_at) {
        m.queuedCount += 1;
        if (!m.activeCampaigns.some((x) => x.id === r.campaign_id)) {
          m.activeCampaigns.push({ id: r.campaign_id, name: r.camp_name, status: r.camp_status });
        }
      }
    }
    const editableCampaigns = (isAgent
      ? db.prepare(`SELECT id, name, status FROM crm_broadcast_campaigns WHERE owner_site = ? AND status IN ('draft', 'stopped') ORDER BY updated_at DESC`).all(ownerSite)
      : db.prepare(`SELECT id, name, status FROM crm_broadcast_campaigns WHERE status IN ('draft', 'stopped') ORDER BY updated_at DESC`).all()
    ).map((c) => ({ id: c.id, name: c.name, status: c.status, itemCount: summarizeCampaignCounts(c.id).total }));
    return { marks, editableCampaigns };
  }

  function updateCampaignItemById(user, itemId, input = {}) {
    const it = db.prepare(`SELECT campaign_id FROM crm_broadcast_items WHERE id = ?`).get(String(itemId || '').trim());
    if (!it) throw Object.assign(new Error('队列客户不存在'), { status: 404 });
    return updateCampaignItem(user, it.campaign_id, itemId, input);
  }

  function removeCampaignItemById(user, itemId) {
    const it = db.prepare(`SELECT campaign_id FROM crm_broadcast_items WHERE id = ?`).get(String(itemId || '').trim());
    if (!it) throw Object.assign(new Error('队列客户不存在'), { status: 404 });
    return removeCampaignItem(user, it.campaign_id, itemId);
  }

  return {
    WA_HOURLY_CUSTOMER_LIMIT: HOURLY_LIMIT,
    getDashboard,
    getCampaignDetail,
    getCustomerBroadcastMarks,
    listTemplates,
    saveTemplate,
    deleteTemplate,
    uploadAttachment,
    getAttachment,
    createCampaign,
    updateCampaign,
    deleteDraftCampaign,
    archiveCampaign,
    enqueueCustomers,
    updateCampaignItem,
    removeCampaignItem,
    updateCampaignItemById,
    removeCampaignItemById,
    startCampaign,
    stopCampaign,
    tickBroadcastQueue,
    getWaAccountQuota,
    close,
  };
}

module.exports = {
  WA_HOURLY_CUSTOMER_LIMIT,
  WA_QUOTA_WINDOW_MS,
  ensureBroadcastInternalSecret,
  signInternalBroadcastHeaders,
  verifyInternalBroadcastHeaders,
  broadcastFilesDirOf,
  renderBroadcastTemplate,
  createCrmBroadcastService,
};
