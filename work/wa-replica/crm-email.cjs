// Per-store Cloudflare Email Sending channel config, RFC 5322 threading helpers,
// attachment storage (0600, strict traversal/XSS guard), DNS readiness checker,
// HMAC-SHA256 inbound webhook verifier, and RFC 8058 signed one-click unsubscribe tokens.
// Zero third-party dependencies; credentials never returned or logged in plaintext.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns');
const crypto = require('node:crypto');
const { PRESET_STORES, normalizeDomain, normalizeEmail } = require('./crm-hub-shared.cjs');

const CONFIG_FILENAME = 'crm-email-channels.json';
const FILES_DIRNAME = 'crm-email-files';
const CF_API_BASE = 'https://api.cloudflare.com/client/v4';
const MAX_SKEW_SEC = 300;

const DEFAULT_MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5 MB per file
const DEFAULT_MAX_ATTACHMENTS_OUT = 3;
const DEFAULT_MAX_ATTACHMENTS_IN = 5;
const DEFAULT_MAX_TOTAL_BYTES = 12 * 1024 * 1024; // 12 MB decoded total

const DEFAULT_GLOBAL = Object.freeze({
  defaultPrefix: 'support',
  useAgentEnglishName: true,
  allowAgentPrefixOverride: true,
  includeUnsubscribeFooter: false,
  maxAttachmentBytes: DEFAULT_MAX_ATTACHMENT_BYTES,
  maxAttachments: DEFAULT_MAX_ATTACHMENTS_OUT,
  publicBaseUrl: 'https://scrm.lunhuiyan.com',
});

const STORE_BRAND_DEFAULTS = Object.freeze({
  s0001: 'VialCove',
  v2: 'VialCove',
  s0006: 'Sarnovea',
  s0007: 'Rovkazar',
  s0008: 'Lumornea',
  s0009: 'Korgavex',
  s0010: 'Dalhoben',
});

const LOCAL_PART_RE = /^[a-z0-9](?:[a-z0-9._-]{0,38}[a-z0-9])?$/;
const ACCOUNT_ID_RE = /^[a-f0-9]{16,64}$/i;
const STORE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

const BLOCKED_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.com', '.msi', '.scr', '.pif', '.vbs', '.vbe',
  '.js', '.jse', '.mjs', '.cjs', '.ps1', '.sh', '.bash', '.dll', '.so',
  '.dylib', '.jar', '.app', '.dmg', '.pkg', '.deb', '.rpm', '.hta', '.cpl',
  '.html', '.htm', '.xhtml', '.svg', '.svgz', '.swf', '.php', '.asp', '.aspx',
]);

const SAFE_INLINE_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
]);

const ALLOWED_OUTBOUND_MIME_PREFIXES = [
  'image/png', 'image/jpeg', 'image/gif', 'image/webp',
  'application/pdf', 'text/plain', 'text/csv',
  'application/zip', 'application/x-zip-compressed',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/octet-stream',
];

function configPathOf(dataDir) {
  return path.join(String(dataDir || '.'), CONFIG_FILENAME);
}

function filesDirOf(dataDir) {
  return path.join(String(dataDir || '.'), FILES_DIRNAME);
}

function workerScriptPath() {
  return path.resolve(__dirname, '../../integrations/cf-email-worker/worker.js');
}

function readWorkerScript() {
  try {
    return fs.readFileSync(workerScriptPath(), 'utf8');
  } catch {
    return '';
  }
}

function stripHeaderCtl(raw, maxLen = 512) {
  return String(raw || '')
    .replace(/[\r\n\0]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sanitizeErrorText(raw, maxLen = 220) {
  return String(raw || '未知错误')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer ***')
    .replace(/Authorization:\s*\S+\s+\S+/gi, 'Authorization: ***')
    .replace(/(api[_-]?key|api[_-]?token|secret|password)\s*[:=]\s*["']?[^\s"',}]+["']?/gi, '$1=***')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, maxLen) || '未知错误';
}

function atomicWriteJson(filePath, obj, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode });
  try { fs.chmodSync(tmp, mode); } catch {}
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath, fallback = null) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function sanitizeLocalPart(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s.includes('@')) s = s.split('@')[0];
  // Convert Unicode diacritics & whitespace into RFC-safe dot-separated ASCII local-part
  s = s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  s = s.replace(/['"`’]/g, '');
  s = s.replace(/[^a-z0-9._-]+/g, '.');
  s = s.replace(/\.{2,}/g, '.').replace(/^[._-]+|[._-]+$/g, '');
  if (s.length > 40) s = s.slice(0, 40).replace(/[._-]+$/g, '');
  if (!s || !LOCAL_PART_RE.test(s) || s.includes('..')) return '';
  return s;
}

function englishNameToPrefix(rawName) {
  return sanitizeLocalPart(rawName);
}

function rootEmailDomain(storeDomain) {
  const d = normalizeDomain(storeDomain);
  if (!d) return '';
  // v2.vialcovepeptides.com shares the verified root sending domain vialcovepeptides.com
  if (d === 'v2.vialcovepeptides.com') return 'vialcovepeptides.com';
  return d;
}

function defaultBrandForStore(storeId, storeDomain) {
  if (STORE_BRAND_DEFAULTS[storeId]) return STORE_BRAND_DEFAULTS[storeId];
  const d = rootEmailDomain(storeDomain);
  const head = d.split('.')[0] || storeId || 'Support';
  return head.charAt(0).toUpperCase() + head.slice(1);
}

function normalizePublicBaseUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return DEFAULT_GLOBAL.publicBaseUrl;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return DEFAULT_GLOBAL.publicBaseUrl;
    return `${u.protocol}//${u.host}`;
  } catch {
    return DEFAULT_GLOBAL.publicBaseUrl;
  }
}

function normalizeGlobal(raw = {}) {
  const prefix = sanitizeLocalPart(raw.defaultPrefix) || DEFAULT_GLOBAL.defaultPrefix;
  const maxBytes = Number(raw.maxAttachmentBytes);
  const maxAtt = Number(raw.maxAttachments);
  return {
    defaultPrefix: prefix,
    useAgentEnglishName: raw.useAgentEnglishName !== undefined ? Boolean(raw.useAgentEnglishName) : DEFAULT_GLOBAL.useAgentEnglishName,
    allowAgentPrefixOverride: raw.allowAgentPrefixOverride !== undefined ? Boolean(raw.allowAgentPrefixOverride) : DEFAULT_GLOBAL.allowAgentPrefixOverride,
    includeUnsubscribeFooter: raw.includeUnsubscribeFooter !== undefined ? Boolean(raw.includeUnsubscribeFooter) : DEFAULT_GLOBAL.includeUnsubscribeFooter,
    maxAttachmentBytes: Number.isFinite(maxBytes) ? Math.max(256 * 1024, Math.min(10 * 1024 * 1024, Math.trunc(maxBytes))) : DEFAULT_MAX_ATTACHMENT_BYTES,
    maxAttachments: Number.isFinite(maxAtt) ? Math.max(1, Math.min(5, Math.trunc(maxAtt))) : DEFAULT_MAX_ATTACHMENTS_OUT,
    publicBaseUrl: normalizePublicBaseUrl(raw.publicBaseUrl || process.env.WA_SCRM_PUBLIC_URL || DEFAULT_GLOBAL.publicBaseUrl),
  };
}

function emptyConfig() {
  return {
    version: 1,
    updatedAt: null,
    updatedBy: null,
    inboundSecret: '',
    inboundSecretRotatedAt: null,
    unsubSecret: '',
    global: { ...DEFAULT_GLOBAL },
    channels: {},
  };
}

function readConfig(dataDir) {
  if (!dataDir) return emptyConfig();
  const parsed = readJsonSafe(configPathOf(dataDir), null);
  if (!parsed) return emptyConfig();
  return {
    version: Number(parsed.version) || 1,
    updatedAt: parsed.updatedAt || null,
    updatedBy: parsed.updatedBy || null,
    inboundSecret: typeof parsed.inboundSecret === 'string' ? parsed.inboundSecret : '',
    inboundSecretRotatedAt: parsed.inboundSecretRotatedAt || null,
    unsubSecret: typeof parsed.unsubSecret === 'string' ? parsed.unsubSecret : '',
    global: normalizeGlobal(parsed.global || {}),
    channels: parsed.channels && typeof parsed.channels === 'object' && !Array.isArray(parsed.channels) ? parsed.channels : {},
  };
}

function writeConfig(dataDir, cfg) {
  atomicWriteJson(configPathOf(dataDir), cfg, 0o600);
}

function ensureUnsubSecret(dataDir) {
  const envSec = String(process.env.WA_SCRM_EMAIL_UNSUB_SECRET || process.env.WA_SCRM_EMAIL_INBOUND_SECRET || '').trim();
  if (envSec.length >= 16) return envSec;
  if (!dataDir) return crypto.createHash('sha256').update('wa-scrm-ephemeral-unsub').digest('hex');
  const cfg = readConfig(dataDir);
  if (cfg.unsubSecret && cfg.unsubSecret.length >= 32) return cfg.unsubSecret;
  cfg.unsubSecret = crypto.randomBytes(32).toString('hex');
  cfg.updatedAt = new Date().toISOString();
  cfg.updatedBy = cfg.updatedBy || 'system-init';
  writeConfig(dataDir, cfg);
  return cfg.unsubSecret;
}

function rotateInboundSecret(dataDir, { by = 'tech' } = {}) {
  if (!dataDir) throw Object.assign(new Error('缺少数据目录'), { code: 'invalid-request' });
  const cfg = readConfig(dataDir);
  const nextSecret = crypto.randomBytes(32).toString('hex');
  const nowIso = new Date().toISOString();
  cfg.inboundSecret = nextSecret;
  cfg.inboundSecretRotatedAt = nowIso;
  if (!cfg.unsubSecret) cfg.unsubSecret = crypto.randomBytes(32).toString('hex');
  cfg.version += 1;
  cfg.updatedAt = nowIso;
  cfg.updatedBy = by;
  writeConfig(dataDir, cfg);
  return {
    secret: nextSecret,
    rotatedAt: nowIso,
    tail: nextSecret.slice(-6),
  };
}

function maskTail(val, visible = 6) {
  const s = String(val || '').trim();
  if (!s) return '';
  if (s.length <= visible) return '****';
  return `...${s.slice(-visible)}`;
}

function findPresetStore(storeId) {
  return PRESET_STORES.find((s) => s.storeId === storeId) || null;
}

function publicChannelSummary(storeMeta, rec, globalCfg) {
  const g = normalizeGlobal(globalCfg);
  const storeId = storeMeta.storeId;
  const storeDomain = normalizeDomain(rec?.storeDomain || storeMeta.storeDomain);
  const emailDomain = normalizeDomain(rec?.emailDomain || rootEmailDomain(storeDomain));
  const fromPrefix = sanitizeLocalPart(rec?.fromPrefix) || g.defaultPrefix || 'support';
  const fromName = stripHeaderCtl(rec?.fromName || defaultBrandForStore(storeId, storeDomain), 80);
  const useAgentEnglishName = rec?.useAgentEnglishName === 'on' || rec?.useAgentEnglishName === 'off'
    ? rec.useAgentEnglishName
    : 'inherit';
  const effectiveUseEnglish = useAgentEnglishName === 'inherit'
    ? g.useAgentEnglishName
    : useAgentEnglishName === 'on';
  const hasAccountId = Boolean(rec?.accountId && String(rec.accountId).trim());
  const hasApiToken = Boolean(rec?.apiToken && String(rec.apiToken).trim());
  const configured = hasAccountId && hasApiToken;
  return {
    storeId,
    storeDomain,
    emailDomain,
    mediaBuyer: storeMeta.mediaBuyer || '',
    mediaBuyerLabel: storeMeta.mediaBuyerLabel || '',
    assignedSite: storeMeta.assignedSite || '',
    provider: 'cloudflare',
    configured,
    enabled: Boolean(rec?.enabled && configured),
    enabledFlag: Boolean(rec?.enabled),
    cfAccountLabel: stripHeaderCtl(rec?.cfAccountLabel || '', 60),
    hasAccountId,
    accountIdTail: maskTail(rec?.accountId, 6),
    hasApiToken,
    apiTokenTail: maskTail(rec?.apiToken, 4),
    fromPrefix,
    defaultFromEmail: emailDomain ? `${fromPrefix}@${emailDomain}` : '',
    fromName,
    replyTo: normalizeEmail(rec?.replyTo) || '',
    useAgentEnglishName,
    effectiveUseEnglish,
    note: stripHeaderCtl(rec?.note || '', 160),
    lastTestAt: rec?.lastTestAt || null,
    lastTestOk: typeof rec?.lastTestOk === 'boolean' ? rec.lastTestOk : null,
    lastTestError: rec?.lastTestError || null,
    updatedAt: rec?.updatedAt || null,
    updatedBy: rec?.updatedBy || null,
  };
}

function listPublicChannels(dataDir, storeList = PRESET_STORES) {
  const cfg = readConfig(dataDir);
  const envSec = String(process.env.WA_SCRM_EMAIL_INBOUND_SECRET || '').trim();
  const activeSec = cfg.inboundSecret || envSec;
  const stores = Array.isArray(storeList) && storeList.length ? storeList : PRESET_STORES;
  const channels = stores.map((st) => {
    const id = st.storeId || st.store_id;
    const meta = {
      storeId: id,
      storeDomain: st.storeDomain || st.store_domain || '',
      mediaBuyer: st.mediaBuyer || st.media_buyer || '',
      mediaBuyerLabel: st.mediaBuyerLabel || st.media_buyer_label || '',
      assignedSite: st.assignedSite || st.assigned_site || '',
    };
    return publicChannelSummary(meta, cfg.channels[id] || null, cfg.global);
  });
  return {
    version: cfg.version,
    updatedAt: cfg.updatedAt,
    updatedBy: cfg.updatedBy,
    global: cfg.global,
    inbound: {
      url: `${cfg.global.publicBaseUrl}/api/email/inbound`,
      hasSecret: Boolean(activeSec),
      secretSource: cfg.inboundSecret ? 'config' : (envSec ? 'env' : 'none'),
      secretTail: maskTail(activeSec, 6),
      rotatedAt: cfg.inboundSecretRotatedAt || null,
    },
    channels,
  };
}

function updateGlobalConfig(dataDir, patch, { by = 'tech' } = {}) {
  const cfg = readConfig(dataDir);
  cfg.global = normalizeGlobal({ ...cfg.global, ...(patch || {}) });
  cfg.version += 1;
  cfg.updatedAt = new Date().toISOString();
  cfg.updatedBy = by;
  writeConfig(dataDir, cfg);
  return cfg;
}

function updateChannelConfig(dataDir, storeId, input, { by = 'tech' } = {}) {
  const id = String(storeId || '').trim().toLowerCase();
  if (!STORE_ID_RE.test(id)) {
    throw Object.assign(new Error('无效的店铺 ID'), { code: 'invalid-email-config' });
  }
  const preset = findPresetStore(id);
  const cfg = readConfig(dataDir);
  const nowIso = new Date().toISOString();

  if (input?.remove === true || input?.clear === true) {
    delete cfg.channels[id];
    cfg.version += 1;
    cfg.updatedAt = nowIso;
    cfg.updatedBy = by;
    writeConfig(dataDir, cfg);
    return { config: cfg, channel: null };
  }

  const prev = cfg.channels[id] || {};
  const storeDomain = normalizeDomain(input?.storeDomain ?? prev.storeDomain ?? preset?.storeDomain ?? '');
  const emailDomain = normalizeDomain(input?.emailDomain ?? prev.emailDomain ?? rootEmailDomain(storeDomain));
  if (!emailDomain || !emailDomain.includes('.')) {
    throw Object.assign(new Error('发件域名格式无效'), { code: 'invalid-email-config' });
  }

  let accountId = prev.accountId || '';
  if (input?.clearAccountId === true) {
    accountId = '';
  } else if (typeof input?.accountId === 'string' && input.accountId.trim()) {
    const clean = input.accountId.trim();
    if (!ACCOUNT_ID_RE.test(clean)) {
      throw Object.assign(new Error('Cloudflare Account ID 需为 16–64 位十六进制字符'), { code: 'invalid-email-config' });
    }
    accountId = clean;
  }

  let apiToken = prev.apiToken || '';
  if (input?.clearApiToken === true) {
    apiToken = '';
  } else if (typeof input?.apiToken === 'string' && input.apiToken.trim()) {
    const clean = input.apiToken.trim();
    if (clean.length < 16 || clean.length > 256 || /[\s\r\n]/.test(clean)) {
      throw Object.assign(new Error('Cloudflare API Token 格式无效'), { code: 'invalid-email-config' });
    }
    apiToken = clean;
  }

  const rawPrefix = input?.fromPrefix !== undefined ? String(input.fromPrefix || '').trim() : (prev.fromPrefix || cfg.global.defaultPrefix || 'support');
  const fromPrefix = rawPrefix ? sanitizeLocalPart(rawPrefix) : (cfg.global.defaultPrefix || 'support');
  if (!fromPrefix) {
    throw Object.assign(new Error('默认发件前缀仅支持英文、数字及 . _ -（例如 support 或 jessica）'), { code: 'invalid-email-config' });
  }

  let replyTo = prev.replyTo || '';
  if (input?.replyTo !== undefined) {
    const rt = String(input.replyTo || '').trim();
    if (!rt) {
      replyTo = '';
    } else {
      const norm = normalizeEmail(rt);
      if (!norm) throw Object.assign(new Error('Reply-To 邮箱格式无效'), { code: 'invalid-email-config' });
      replyTo = norm;
    }
  }

  const rawUseEn = input?.useAgentEnglishName !== undefined ? String(input.useAgentEnglishName) : (prev.useAgentEnglishName || 'inherit');
  const useAgentEnglishName = (rawUseEn === 'on' || rawUseEn === 'off' || rawUseEn === 'inherit') ? rawUseEn : 'inherit';

  const enabled = input?.enabled !== undefined ? Boolean(input.enabled) : Boolean(prev.enabled);
  if (enabled && (!accountId || !apiToken)) {
    throw Object.assign(new Error('启用该域名发信前，请先填写 Cloudflare Account ID 与 API Token'), { code: 'invalid-email-config' });
  }

  const next = {
    storeId: id,
    storeDomain: storeDomain || emailDomain,
    emailDomain,
    provider: 'cloudflare',
    enabled,
    cfAccountLabel: stripHeaderCtl(input?.cfAccountLabel !== undefined ? input.cfAccountLabel : (prev.cfAccountLabel || ''), 60),
    accountId,
    apiToken,
    fromPrefix,
    fromName: stripHeaderCtl(input?.fromName !== undefined ? input.fromName : (prev.fromName || defaultBrandForStore(id, storeDomain)), 80),
    replyTo,
    useAgentEnglishName,
    note: stripHeaderCtl(input?.note !== undefined ? input.note : (prev.note || ''), 160),
    lastTestAt: prev.lastTestAt || null,
    lastTestOk: typeof prev.lastTestOk === 'boolean' ? prev.lastTestOk : null,
    lastTestError: prev.lastTestError || null,
    updatedAt: nowIso,
    updatedBy: by,
  };

  cfg.channels[id] = next;
  if (!cfg.unsubSecret) cfg.unsubSecret = crypto.randomBytes(32).toString('hex');
  cfg.version += 1;
  cfg.updatedAt = nowIso;
  cfg.updatedBy = by;
  writeConfig(dataDir, cfg);
  return { config: cfg, channel: next };
}

function recordChannelTestResult(dataDir, storeId, { ok, error = null }) {
  if (!dataDir) return;
  const cfg = readConfig(dataDir);
  if (!cfg.channels[storeId]) return;
  cfg.channels[storeId].lastTestAt = new Date().toISOString();
  cfg.channels[storeId].lastTestOk = Boolean(ok);
  cfg.channels[storeId].lastTestError = ok ? null : sanitizeErrorText(error);
  writeConfig(dataDir, cfg);
}

/**
 * Resolves the outbound sender { address, name, prefix, emailDomain } for a store channel.
 * Supports:
 * - Default channel prefix (e.g. support@dalhoben.com)
 * - Automatic replacement with agent's English name (e.g. jessica@dalhoben.com)
 * - Explicit custom English name local-part chosen in composer (e.g. marcus@dalhoben.com)
 */
function resolveSenderIdentity(channel, globalCfg, { agentEnglishName = '', senderPrefix = '', senderMode = '' } = {}) {
  const g = normalizeGlobal(globalCfg);
  const emailDomain = normalizeDomain(channel?.emailDomain || rootEmailDomain(channel?.storeDomain || ''));
  if (!emailDomain) {
    throw Object.assign(new Error('该店铺缺少有效发件域名'), { code: 'invalid-email-config' });
  }
  const basePrefix = sanitizeLocalPart(channel?.fromPrefix) || g.defaultPrefix || 'support';
  const brandName = stripHeaderCtl(channel?.fromName || defaultBrandForStore(channel?.storeId, emailDomain), 60);
  const chanUseEn = channel?.useAgentEnglishName === 'on' || channel?.useAgentEnglishName === 'off'
    ? channel.useAgentEnglishName === 'on'
    : g.useAgentEnglishName;

  const cleanAgentLabel = stripHeaderCtl(agentEnglishName, 40).replace(/[^A-Za-z0-9 .'-]/g, '').trim();
  const agentPrefix = englishNameToPrefix(cleanAgentLabel);
  const customClean = stripHeaderCtl(senderPrefix, 40);
  const customPrefix = sanitizeLocalPart(customClean);

  let prefix = basePrefix;
  let displayPerson = '';

  if (senderMode === 'default') {
    prefix = basePrefix;
  } else if (customClean) {
    if (!g.allowAgentPrefixOverride && customPrefix !== basePrefix && customPrefix !== agentPrefix) {
      throw Object.assign(new Error('运维策略已禁止自定义发件前缀'), { code: 'forbidden-prefix' });
    }
    if (!customPrefix) {
      throw Object.assign(new Error('发件前缀仅支持英文、数字及 . _ -（例如 jessica 或 support）'), { code: 'invalid-request' });
    }
    prefix = customPrefix;
    if (customPrefix !== basePrefix && customPrefix !== 'support' && customPrefix !== 'orders') {
      displayPerson = (agentPrefix && customPrefix === agentPrefix && cleanAgentLabel)
        ? cleanAgentLabel
        : customClean.replace(/[._-]+/g, ' ').replace(/\b[a-z]/g, (ch) => ch.toUpperCase()).slice(0, 32);
    }
  } else if (chanUseEn && agentPrefix) {
    prefix = agentPrefix;
    displayPerson = cleanAgentLabel || (agentPrefix.charAt(0).toUpperCase() + agentPrefix.slice(1));
  }

  const address = `${prefix}@${emailDomain}`;
  const name = displayPerson && brandName && !displayPerson.toLowerCase().includes(brandName.toLowerCase())
    ? `${displayPerson} - ${brandName}`
    : (displayPerson || brandName || emailDomain);
  const replyTo = normalizeEmail(channel?.replyTo) || address;

  return {
    address,
    name: stripHeaderCtl(name, 80),
    prefix,
    basePrefix,
    agentPrefix,
    emailDomain,
    replyTo,
    brandName,
    usingEnglishName: prefix !== basePrefix,
  };
}

function resolveRawChannelForSend(dataDir, storeId) {
  const cfg = readConfig(dataDir);
  let id = String(storeId || '').trim().toLowerCase();
  let rec = cfg.channels[id] || null;
  // v2 flagship shares s0001 root domain credentials if v2 itself is not separately configured
  if ((!rec || !rec.enabled) && id === 'v2' && cfg.channels.s0001?.enabled) {
    rec = cfg.channels.s0001;
    id = 's0001';
  }
  return { config: cfg, channel: rec, resolvedStoreId: id };
}

function matchStoreByRecipientDomain(emailAddress, storeList = PRESET_STORES) {
  const norm = normalizeEmail(emailAddress);
  if (!norm) return null;
  const dom = normalizeDomain(norm.split('@')[1] || '');
  if (!dom) return null;
  const stores = Array.isArray(storeList) && storeList.length ? storeList : PRESET_STORES;
  for (const st of stores) {
    const sd = normalizeDomain(st.storeDomain || st.store_domain || '');
    if (sd === dom || rootEmailDomain(sd) === dom) {
      return {
        storeId: st.storeId || st.store_id,
        storeDomain: sd,
        assignedSite: st.assignedSite || st.assigned_site || '',
        mediaBuyer: st.mediaBuyer || st.media_buyer || '',
      };
    }
  }
  return null;
}

const INTERNAL_SYSTEM_LOCAL_RE = /^(?:orders|no-?reply|donotreply|mailer|system|notifications?|wordpress|admin|billing|alerts?)$/i;

function isInternalSystemSender(fromEmail, storeList = PRESET_STORES) {
  const norm = normalizeEmail(fromEmail);
  if (!norm) return false;
  const [local, domRaw] = norm.split('@');
  if (!local || !domRaw || !INTERNAL_SYSTEM_LOCAL_RE.test(local)) return false;
  return Boolean(matchStoreByRecipientDomain(norm, storeList));
}

function generateMessageId(domain) {
  const cleanDom = normalizeDomain(domain) || 'scrm.lunhuiyan.com';
  return `<scrm.${Date.now().toString(36)}.${crypto.randomBytes(8).toString('hex')}@${cleanDom}>`;
}

function canonicalizeMessageIdInner(rawInner) {
  const s = String(rawInner || '').trim();
  if (!s) return '';
  const at = s.lastIndexOf('@');
  if (at > 0 && at < s.length - 1) {
    // RFC 5322 Sec 3.6.4: id-left is case-sensitive (Gmail/Cloudflare use mixed-case IDs); domain is case-insensitive
    return `${s.slice(0, at)}@${s.slice(at + 1).toLowerCase()}`;
  }
  return s;
}

function normalizeMessageId(raw) {
  const s = stripHeaderCtl(raw, 256);
  if (!s) return '';
  const m = s.match(/<([^>\s]{3,240})>/);
  if (m) return `<${canonicalizeMessageIdInner(m[1])}>`;
  if (s.includes('@') && !/\s/.test(s)) return `<${canonicalizeMessageIdInner(s)}>`;
  return '';
}

function extractEmailList(raw) {
  const s = String(raw || '');
  if (!s) return [];
  const matches = s.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [];
  return Array.from(new Set(matches.map((x) => normalizeEmail(x)).filter(Boolean)));
}

function extractMessageIds(raw) {
  const s = String(raw || '');
  const out = [];
  const seen = new Set();
  const re = /<([^>\s]{3,240})>/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const id = `<${canonicalizeMessageIdInner(m[1])}>`;
    const key = id.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(id);
    }
    if (out.length >= 25) break;
  }
  return out;
}

function normalizeSubject(raw) {
  let s = stripHeaderCtl(raw, 240);
  for (let i = 0; i < 6; i++) {
    const next = s.replace(/^(?:re|fwd?|aw|sv|回复|答复|转发)(?:\[\d+\])?\s*[:：]\s*/i, '').trim();
    if (next === s) break;
    s = next;
  }
  return s.toLowerCase().replace(/\s+/g, ' ').trim();
}

function escapeHtml(raw) {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function htmlToPlainText(rawHtml) {
  if (!rawHtml) return '';
  let s = String(rawHtml);
  s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');
  s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ');
  s = s.replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, ' ');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote)>/gi, '\n');
  s = s.replace(/<li\b[^>]*>/gi, '• ');
  s = s.replace(/<[^>]+>/g, '');
  s = s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const cp = Number(n);
      return cp >= 32 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    });
  s = s.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

function buildOutboundHtml({ text, html = '', senderName = '', brandName = '', unsubUrl = '' }) {
  const safeBrand = escapeHtml(brandName || senderName || 'Support');
  const footer = unsubUrl
    ? `<div style="margin-top:24px;padding-top:14px;border-top:1px solid #e5e7eb;font-size:12px;color:#6b7280;line-height:1.5;">Sent by ${safeBrand}. If you prefer not to receive follow-up emails, you can <a href="${escapeHtml(unsubUrl)}" style="color:#4b5563;text-decoration:underline;">unsubscribe here</a>.</div>`
    : '';
  const bodyHtml = html && String(html).trim()
    ? String(html).trim()
    : String(text || '')
      .replace(/\r\n?/g, '\n')
      .split(/\n{2,}/)
      .map((para) => `<p style="margin:0 0 12px 0;line-height:1.65;">${escapeHtml(para).replace(/\n/g, '<br>')}</p>`)
      .join('');
  return `<!doctype html><html><body style="margin:0;padding:16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:14px;color:#111827;background:#ffffff;"><div style="max-width:640px;">${bodyHtml}${footer}</div></body></html>`;
}

function sanitizeFilename(raw) {
  const base = path.basename(String(raw || 'attachment').replace(/\\/g, '/'));
  const clean = base.replace(/[\r\n\0<>:"/\\|?*]+/g, '_').trim().slice(0, 120);
  return clean || 'attachment.bin';
}

function isBlockedExtension(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  return Boolean(ext && BLOCKED_EXTENSIONS.has(ext));
}

function normalizeMime(raw) {
  const clean = String(raw || '').split(';')[0].trim().toLowerCase();
  if (!clean || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(clean)) return 'application/octet-stream';
  return clean;
}

function validateAndDecodeAttachments(rawList, {
  direction = 'outbound',
  maxCount = direction === 'outbound' ? DEFAULT_MAX_ATTACHMENTS_OUT : DEFAULT_MAX_ATTACHMENTS_IN,
  maxBytes = DEFAULT_MAX_ATTACHMENT_BYTES,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
} = {}) {
  if (!Array.isArray(rawList) || !rawList.length) return [];
  if (direction === 'outbound' && rawList.length > maxCount) {
    throw Object.assign(new Error(`单封邮件最多上传 ${maxCount} 个附件`), { code: 'invalid-attachment' });
  }
  const items = rawList.slice(0, maxCount);
  const out = [];
  let total = 0;

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const filename = sanitizeFilename(item.filename || item.name);
    const blocked = isBlockedExtension(filename);
    const mimeRaw = normalizeMime(item.contentType || item.type || 'application/octet-stream');
    const mime = (blocked || mimeRaw === 'text/html' || mimeRaw === 'image/svg+xml' || mimeRaw.includes('javascript'))
      ? 'application/octet-stream'
      : mimeRaw;

    if (direction === 'outbound') {
      if (blocked || mimeRaw === 'text/html' || mimeRaw === 'image/svg+xml' || mimeRaw.includes('javascript')) {
        throw Object.assign(new Error(`不允许发送高风险类型附件：${filename}`), { code: 'invalid-attachment' });
      }
      if (!ALLOWED_OUTBOUND_MIME_PREFIXES.includes(mime)) {
        // Still allow common office/archive files as octet-stream if extension is safe
        const ext = path.extname(filename).toLowerCase();
        if (!['.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.txt', '.csv', '.doc', '.docx', '.xls', '.xlsx', '.zip'].includes(ext)) {
          throw Object.assign(new Error(`不支持的附件格式：${filename}`), { code: 'invalid-attachment' });
        }
      }
    }

    const b64Raw = String(item.contentBase64 || item.content || '').replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
    if (!b64Raw) {
      if (direction === 'inbound' && item.skippedReason) {
        out.push({
          id: `att_${crypto.randomBytes(12).toString('hex')}`,
          filename,
          contentType: mime,
          sizeBytes: Math.max(0, Number(item.sizeBytes || item.size || 0) || 0),
          buffer: null,
          blocked: blocked || Boolean(item.blocked),
          skippedReason: stripHeaderCtl(item.skippedReason, 100),
        });
      }
      continue;
    }

    const estBytes = Math.floor((b64Raw.length * 3) / 4);
    if (estBytes > maxBytes + 64) {
      if (direction === 'outbound') {
        throw Object.assign(new Error(`附件「${filename}」超过 ${Math.round(maxBytes / 1024 / 1024)}MB 限制`), { code: 'invalid-attachment' });
      }
      out.push({
        id: `att_${crypto.randomBytes(12).toString('hex')}`,
        filename,
        contentType: mime,
        sizeBytes: estBytes,
        buffer: null,
        blocked,
        skippedReason: 'oversize',
      });
      continue;
    }

    const buf = Buffer.from(b64Raw, 'base64');
    if (buf.length > maxBytes) {
      if (direction === 'outbound') {
        throw Object.assign(new Error(`附件「${filename}」超过 ${Math.round(maxBytes / 1024 / 1024)}MB 限制`), { code: 'invalid-attachment' });
      }
      out.push({
        id: `att_${crypto.randomBytes(12).toString('hex')}`,
        filename,
        contentType: mime,
        sizeBytes: buf.length,
        buffer: null,
        blocked,
        skippedReason: 'oversize',
      });
      continue;
    }

    total += buf.length;
    if (total > maxTotalBytes) {
      if (direction === 'outbound') {
        throw Object.assign(new Error(`附件总大小超过 ${Math.round(maxTotalBytes / 1024 / 1024)}MB 限制`), { code: 'invalid-attachment' });
      }
      out.push({
        id: `att_${crypto.randomBytes(12).toString('hex')}`,
        filename,
        contentType: mime,
        sizeBytes: buf.length,
        buffer: null,
        blocked,
        skippedReason: 'total_oversize',
      });
      continue;
    }

    out.push({
      id: `att_${crypto.randomBytes(12).toString('hex')}`,
      filename,
      contentType: mime,
      sizeBytes: buf.length,
      buffer: buf,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
      blocked,
      skippedReason: '',
    });
  }
  return out;
}

function saveAttachmentBuffer(dataDir, attId, buffer, nowIso = new Date().toISOString()) {
  if (!dataDir || !buffer || !Buffer.isBuffer(buffer)) return '';
  if (!/^att_[a-f0-9]{16,32}$/.test(attId)) {
    throw new Error('invalid attachment id');
  }
  const ym = String(nowIso).slice(0, 7).replace(/[^0-9-]/g, '') || 'misc';
  const rel = `${ym}/${attId}.bin`;
  const abs = path.join(filesDirOf(dataDir), ym, `${attId}.bin`);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, buffer, { mode: 0o600 });
  try { fs.chmodSync(abs, 0o600); } catch {}
  return rel;
}

function readAttachmentBuffer(dataDir, storageKey) {
  if (!dataDir || !storageKey) return null;
  const normKey = String(storageKey).replace(/\\/g, '/');
  if (!/^[0-9-]{4,10}\/att_[a-f0-9]{16,32}\.bin$/.test(normKey)) return null;
  const root = path.resolve(filesDirOf(dataDir));
  const abs = path.resolve(root, normKey);
  if (!abs.startsWith(root + path.sep)) return null;
  try {
    return fs.readFileSync(abs);
  } catch {
    return null;
  }
}

function deleteAttachmentBuffer(dataDir, storageKey) {
  if (!dataDir || !storageKey) return false;
  const normKey = String(storageKey).replace(/\\/g, '/');
  if (!/^[0-9-]{4,10}\/att_[a-f0-9]{16,32}\.bin$/.test(normKey)) return false;
  const root = path.resolve(filesDirOf(dataDir));
  const abs = path.resolve(root, normKey);
  if (!abs.startsWith(root + path.sep)) return false;
  try {
    fs.unlinkSync(abs);
    return true;
  } catch {
    return false;
  }
}

function signUnsubToken({ email, storeId = '' }, secret) {
  const norm = normalizeEmail(email);
  if (!norm || !secret) return '';
  const payloadObj = { e: norm, s: String(storeId || '').trim().toLowerCase(), iat: Math.floor(Date.now() / 1000) };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

function verifyUnsubToken(token, secret) {
  const raw = String(token || '').trim();
  if (!raw || !secret || raw.length > 1024) return null;
  const dot = raw.indexOf('.');
  if (dot <= 0 || dot >= raw.length - 1) return null;
  const payloadB64 = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expected = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    const email = normalizeEmail(parsed?.e);
    if (!email) return null;
    return {
      email,
      storeId: String(parsed?.s || '').trim().toLowerCase(),
      iat: Number(parsed?.iat) || 0,
    };
  } catch {
    return null;
  }
}

function readHeader(headers, names) {
  const map = headers || {};
  for (const n of names) {
    const v = map[n.toLowerCase()];
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      return Array.isArray(v) ? String(v[0]).trim() : String(v).trim();
    }
  }
  return '';
}

function verifyInboundHmac({ headers, rawBody, dataDir, envSecret = process.env.WA_SCRM_EMAIL_INBOUND_SECRET, nowSec = Math.floor(Date.now() / 1000) }) {
  const cfg = readConfig(dataDir);
  const candidates = [];
  if (cfg.inboundSecret) candidates.push(cfg.inboundSecret);
  if (envSecret && String(envSecret).trim() && !candidates.includes(String(envSecret).trim())) {
    candidates.push(String(envSecret).trim());
  }
  if (!candidates.length) {
    return { ok: false, status: 503, code: 'INBOUND_SECRET_NOT_CONFIGURED', error: '尚未配置邮件入站 Webhook 密钥' };
  }
  const tsStr = readHeader(headers, ['x-hub-timestamp', 'x-scrm-timestamp']);
  const sigStr = readHeader(headers, ['x-hub-signature', 'x-scrm-signature']).toLowerCase();
  const eventId = readHeader(headers, ['x-hub-event-id', 'x-scrm-event-id']);
  const ts = Number(tsStr);
  if (!tsStr || !Number.isInteger(ts) || Math.abs(nowSec - ts) > MAX_SKEW_SEC) {
    return { ok: false, status: 401, code: 'INVALID_TIMESTAMP', error: '时间戳缺失或超出 ±300s 容差' };
  }
  if (!/^sha256=[a-f0-9]{64}$/.test(sigStr)) {
    return { ok: false, status: 401, code: 'INVALID_SIGNATURE', error: '缺少有效 HMAC-SHA256 签名' };
  }
  const provided = Buffer.from(sigStr.slice(7), 'hex');
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
  const signingInput = `${tsStr}.${bodyStr}`;
  let matched = false;
  for (const sec of candidates) {
    const expected = crypto.createHmac('sha256', sec).update(signingInput, 'utf8').digest();
    if (expected.length === provided.length && crypto.timingSafeEqual(expected, provided)) {
      matched = true;
      break;
    }
  }
  if (!matched) {
    return { ok: false, status: 401, code: 'SIGNATURE_MISMATCH', error: 'HMAC 签名校验失败' };
  }
  return { ok: true, eventId: stripHeaderCtl(eventId, 160), timestamp: ts };
}

function autoDetectHardBounce({ fromEmail = '', subject = '', text = '', headers = {} }) {
  const from = String(fromEmail || '').toLowerCase();
  const subj = String(subject || '').toLowerCase();
  const body = String(text || '').slice(0, 1500).toLowerCase();
  const autoSub = String(headers['auto-submitted'] || headers['Auto-Submitted'] || '').toLowerCase();
  const isDaemon = /^(?:mailer-daemon|postmaster|mail-delivery-subsystem)@/.test(from);
  const bounceSubj = /(?:delivery status notification|undeliverable|returned mail|mail delivery failed|failure notice)/.test(subj);
  const hardCode = /(?:550\s+5\.1\.1|550\s+no such user|user unknown|mailbox unavailable|address rejected|does not exist|recipient address rejected)/.test(body);
  return Boolean((isDaemon && (bounceSubj || hardCode)) || (autoSub.includes('auto-replied') && bounceSubj && hardCode));
}

function autoDetectUnsubscribeIntent({ subject = '', text = '' }) {
  const subj = String(subject || '').trim().toLowerCase();
  if (/^(?:re:\s*)?(?:unsubscribe|opt[\s-]?out|stop|remove me|退订)$/.test(subj)) return true;
  // Strip common quoted reply lines before checking body
  const firstPart = String(text || '')
    .split(/\r?\n(?:on .+ wrote:|----+original message----+|>)/i)[0]
    .trim();
  if (!firstPart || firstPart.length > 320) return false;
  return /^(?:please\s+)?(?:unsubscribe(?:\s+me)?|opt[\s-]?out|remove\s+me(?:\s+from\s+(?:this|your)\s+(?:mailing\s+)?list)?|stop\s+emailing(?:\s+me)?|do\s+not\s+email(?:\s+me)?|退订|取消订阅|不要再发邮件)[.!?\s。！]*$/i.test(firstPart);
}

const PUBLIC_EMAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'ymail.com', 'rocketmail.com',
  'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'icloud.com', 'me.com', 'mac.com',
  'aol.com', 'protonmail.com', 'proton.me', 'zoho.com', 'gmx.com', 'mail.com',
  'qq.com', '163.com', '126.com', 'sina.com', 'foxmail.com',
]);

const DEFAULT_SERVICE_MAIL_RULES = Object.freeze([
  { domain: 'outscraper.com', serviceKey: 'outscraper', serviceLabel: 'Outscraper' },
  { domain: 'outscraper.ai', serviceKey: 'outscraper', serviceLabel: 'Outscraper' },
  { domain: 'apollo.io', serviceKey: 'apollo', serviceLabel: 'Apollo' },
  { domain: 'millionverifier.com', serviceKey: 'millionverifier', serviceLabel: 'MillionVerifier' },
]);

function normalizeServiceDomain(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s.includes('@')) s = s.slice(s.lastIndexOf('@') + 1);
  s = s.replace(/^https?:\/\//, '').split(/[/?#:\s]/)[0].replace(/^\.+|\.+$/g, '');
  if (!s || !s.includes('.') || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(s)) {
    return '';
  }
  return s;
}

function deriveServiceMetaFromDomain(domain, customLabel = '') {
  const dom = normalizeServiceDomain(domain);
  const builtin = DEFAULT_SERVICE_MAIL_RULES.find((r) => dom === r.domain || dom.endsWith(`.${r.domain}`));
  const labelRaw = stripHeaderCtl(customLabel || '', 48);
  if (builtin && !labelRaw) {
    return { serviceKey: builtin.serviceKey, serviceLabel: builtin.serviceLabel };
  }
  if (labelRaw) {
    const slug = labelRaw.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32) || dom.split('.')[0].slice(0, 32);
    return { serviceKey: slug || 'custom', serviceLabel: labelRaw };
  }
  const parts = dom.split('.');
  const base = parts.length >= 2 ? parts[parts.length - 2] : (parts[0] || 'service');
  const cleanKey = base.replace(/[^a-z0-9]+/g, '_').slice(0, 32) || 'custom';
  const pretty = base ? base.charAt(0).toUpperCase() + base.slice(1) : dom;
  return { serviceKey: cleanKey, serviceLabel: pretty };
}

function matchServiceMailRule(emails = [], rules = []) {
  const list = Array.isArray(rules) && rules.length ? rules : DEFAULT_SERVICE_MAIL_RULES;
  const clean = Array.from(new Set((Array.isArray(emails) ? emails : [emails]).map(normalizeEmail).filter(Boolean)));
  for (const addr of clean) {
    const dom = emailDomainOf(addr);
    if (!dom || PUBLIC_EMAIL_DOMAINS.has(dom)) continue;
    for (const r of list) {
      const ruleDom = normalizeServiceDomain(r.domain);
      if (!ruleDom) continue;
      if (dom === ruleDom || dom.endsWith(`.${ruleDom}`)) {
        return {
          domain: ruleDom,
          serviceKey: r.serviceKey || r.service_key || deriveServiceMetaFromDomain(ruleDom).serviceKey,
          serviceLabel: r.serviceLabel || r.service_label || deriveServiceMetaFromDomain(ruleDom).serviceLabel,
          matchedEmail: addr,
          matchedDomain: dom,
        };
      }
    }
  }
  return null;
}

const OFFICIAL_PLATFORM_DOMAINS = [
  {
    brand: 'Meta / Facebook',
    brandRe: /\b(?:meta|facebook|instagram|whatsapp\s*(?:support|business|policy|team))\b/i,
    officialDomains: ['meta.com', 'facebook.com', 'facebookmail.com', 'fb.com', 'instagram.com', 'whatsapp.com'],
  },
  {
    brand: 'Shopify',
    brandRe: /\bshopify\s*(?:support|compliance|legal|trust|safety|policy|billing|partner|team)\b/i,
    officialDomains: ['shopify.com'],
  },
  {
    brand: 'PayPal',
    brandRe: /\bpaypal\s*(?:support|security|resolution|compliance|billing|service)\b/i,
    officialDomains: ['paypal.com'],
  },
  {
    brand: 'Stripe',
    brandRe: /\bstripe\s*(?:support|compliance|risk|billing|verification)\b/i,
    officialDomains: ['stripe.com'],
  },
  {
    brand: 'Google Ads',
    brandRe: /\bgoogle\s*(?:ads|policy|support|billing|compliance)\b/i,
    officialDomains: ['google.com', 'youtube.com'],
  },
  {
    brand: 'Cloudflare',
    brandRe: /\bcloudflare\s*(?:support|trust|safety|abuse|billing)\b/i,
    officialDomains: ['cloudflare.com'],
  },
];

function emailDomainOf(addr) {
  const s = String(addr || '').trim().toLowerCase();
  const at = s.lastIndexOf('@');
  return at > 0 ? s.slice(at + 1).replace(/[^a-z0-9.-]/g, '') : '';
}

function domainMatchesAny(domain, officialList) {
  if (!domain) return false;
  return officialList.some((d) => domain === d || domain.endsWith(`.${d}`));
}

// High-precision inbound phishing & unsolicited B2B agency spam detector.
// Only invoked for unverified unknown senders (existing threads & verified customers with orders/footprints/WA bypass this).
function detectInboundSpamOrPhishing({ fromEmail = '', replyTo = '', fromName = '', subject = '', text = '', html = '' } = {}) {
  const fromDom = emailDomainOf(fromEmail);
  const replyDom = emailDomainOf(replyTo);
  const nameRaw = String(fromName || '').trim();
  const subjRaw = String(subject || '').trim();
  const bodyPlain = String(text || '').trim() || htmlToPlainText(html || '');
  const bodyHead = bodyPlain.slice(0, 1800);
  const combined = `${nameRaw}\n${subjRaw}\n${bodyHead}`;
  const hasRealOrderNo = /(?:#|\border\s*#?\s*|pedido\s*#?\s*)(?:PR|US|CA|UK|EU|AU|DH|RV|LM|KG|hang-)\d{6,}/i.test(combined);

  // 1. Platform / Brand Impersonation Phishing (e.g. fake Meta/Facebook copyright, ad suspension, blue badge notices)
  const phishingThreatRe = /(?:notice\s+of\s+copyright|intellectual\s+property\s+(?:violation|review|enforcement|infringement)|trademark\s+infringement|copyright\s+(?:compliance|violation|infringement)|your\s+(?:facebook\s+)?page\s+(?:has\s+been\s+suspended|and\s+ad\s+account|intellectual\s+property|advertisements|has\s+received\s+the\s+blue\s+badge)|advertising\s+policy\s+violation|unauthorized\s+facebook\s+branding|blue\s+badge\s*[—–-]|badge\s+nomination|violation\s*#\s*[a-z0-9-]+|case\s+cs-\d+|appeal\s+by\s*:|advertising\s+standards\s+and\s+community\s+standards|campaign\s+suspension\s+or\s+restrictions\s+on\s+page|meta\s+(?:policy|account|copyright|integrity)\s*(?:review|support|notification)|permanently\s+(?:disabled|suspended)\s+(?:your\s+)?(?:page|ad\s+account))/i;
  for (const plat of OFFICIAL_PLATFORM_DOMAINS) {
    const claimsBrand = plat.brandRe.test(nameRaw) || plat.brandRe.test(subjRaw) || plat.brandRe.test(bodyHead.slice(0, 400));
    if (claimsBrand && !domainMatchesAny(fromDom, plat.officialDomains) && phishingThreatRe.test(combined)) {
      return {
        blocked: true,
        category: 'phishing',
        ruleCode: 'phishing_brand_impersonation',
        reason: `冒充 ${plat.brand} 官方版权/封号/蓝标钓鱼（非官方域 ${fromDom || '未知'}）`,
      };
    }
  }

  // 2. Cross-Domain Spoofed Reply-To Hijack (compromised school/gov/foreign accounts redirecting replies to attacker inbox)
  const hasCrossDomainReplyTo = Boolean(fromDom && replyDom && fromDom !== replyDom);
  const compromisedEduGovRe = /\.(?:ac\.[a-z]{2}|edu\.[a-z]{2}|gov\.[a-z]{2}|gob\.[a-z]{2}|sch\.[a-z]{2})$|(?:^|\.)(?:school|publicschool|euroschool|deped|continental\.edu|unn\.edu|kts\.ac)/i;
  const suspiciousPolicySenderRe = /\b(?:meta|facebook|copyright|trademark|policy\s+review|account\s+review|intellectual\s+property|enforcement\s+alert|brand\s*compliance|violation|ad\s+account|blue\s+badge)\b/i;
  if (hasCrossDomainReplyTo && !hasRealOrderNo) {
    if (compromisedEduGovRe.test(fromDom) || compromisedEduGovRe.test(replyDom)) {
      return {
        blocked: true,
        category: 'phishing',
        ruleCode: 'phishing_spoofed_reply_to',
        reason: `跨域名 Reply-To 劫持 + 疑似被盗校园/机构邮箱（${fromDom} → ${replyDom}）`,
      };
    }
    if (suspiciousPolicySenderRe.test(nameRaw) || suspiciousPolicySenderRe.test(subjRaw)) {
      return {
        blocked: true,
        category: 'phishing',
        ruleCode: 'phishing_spoofed_reply_to',
        reason: `跨域名 Reply-To 冒充平台审核通知（${fromDom} → ${replyDom}）`,
      };
    }
  }

  // 3. Unsolicited Overseas B2B Agency / Store-Growth / SEO / Commission Sales Spam (skipped if message cites a real order #)
  if (!hasRealOrderNo) {
    const directAgencySpamRe = /(?:your\s+store\s+(?:isn'?t|is\s+not)\s+converting|improve\s+your\s+store\s+growth|growth\s+idea\s+for\s+your\s+store|generate\s+\d+\+?\s+orders\s+for\s+your\s+store|agree\s+on\s+a\s+\d+%\s+commission|boost\s+your\s+(?:store|shopify|woocommerce)\s+sales|increase\s+your\s+store(?:'s)?\s+(?:traffic|sales|conversion)|store\s+growth\s+and\s+productivity|fix\s+that\s+within\s+\d+\s+days|redesign\s+your\s+(?:online\s+|shopify\s+|woocommerce\s+)?store|free\s+seo\s+audit|rank\s+(?:your\s+)?(?:store|website)\s+#?1\s+on\s+google)/i;
    if (directAgencySpamRe.test(combined)) {
      return {
        blocked: true,
        category: 'spam',
        ruleCode: 'spam_agency_pitch',
        reason: '海外代运营 / 店铺增长 / 佣金刷单推销垃圾邮件',
      };
    }
    const mentionsStore = /\b(?:your\s+store|your\s+shop|your\s+website|your\s+ecommerce|your\s+e-commerce)\b/i.test(combined);
    const coldPitchCues = [
      /kindly\s+share\s+your\s+whatsapp/i.test(combined),
      /wa\.me\/(?:234|91|92|880|233|254)\d{6,}/i.test(combined),
      /\b(?:commission|conversion\s+rate|seo\s+expert|shopify\s+expert|digital\s+marketing\s+expert|marketing\s+agency|sales\s+funnel)\b/i.test(combined),
      /\b(?:let'?s\s+talk|i'?ll\s+fix\s+that|generate\s+\d+\s+orders)\b/i.test(combined),
    ].filter(Boolean).length;
    if (mentionsStore && coldPitchCues >= 2) {
      return {
        blocked: true,
        category: 'spam',
        ruleCode: 'spam_agency_pitch',
        reason: '陌生建站/代运营营销推销垃圾邮件',
      };
    }
  }

  return { blocked: false };
}

const CF_FORBIDDEN_HEADERS = new Set([
  'message-id',
  'from',
  'to',
  'cc',
  'bcc',
  'subject',
  'reply-to',
  'date',
  'mime-version',
  'content-type',
  'content-transfer-encoding',
  'dkim-signature',
  'return-path',
  'received',
]);

async function verifyCloudflareToken({ accountId, apiToken, fetchImpl = fetch, timeoutMs = 10000 }) {
  const aid = String(accountId || '').trim();
  const tok = String(apiToken || '').trim();
  if (!aid || !tok) return { ok: false, status: 400, error: '缺少 Account ID 或 API Token' };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const authHeaders = { Accept: 'application/json', Authorization: `Bearer ${tok}` };
  const readJson = async (url) => {
    const res = await fetchImpl(url, { method: 'GET', headers: authHeaders, signal: ctrl.signal });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch {}
    return { res, body };
  };
  try {
    const isUserToken = tok.startsWith('cfut_');
    const primaryUrl = isUserToken
      ? `${CF_API_BASE}/user/tokens/verify`
      : `${CF_API_BASE}/accounts/${encodeURIComponent(aid)}/tokens/verify`;
    const { res, body } = await readJson(primaryUrl);
    if (res.ok && body?.success) {
      // User tokens (/user/tokens/verify) do not enforce Client IP Filtering, so probe a scoped read endpoint
      if (isUserToken) {
        const probe = await readJson(`${CF_API_BASE}/zones?account.id=${encodeURIComponent(aid)}&per_page=1`);
        if (!probe.res.ok || !probe.body?.success) {
          const pErr = probe.body?.errors?.[0]?.message || `HTTP ${probe.res.status}`;
          return { ok: false, status: probe.res.status, error: sanitizeErrorText(pErr) };
        }
      }
      return { ok: true, status: res.status, tokenStatus: body?.result?.status || 'active', error: null };
    }
    const errMsg = body?.errors?.[0]?.message || `HTTP ${res.status}`;
    return { ok: false, status: res.status, error: sanitizeErrorText(errMsg) };
  } catch (err) {
    return { ok: false, status: 0, error: sanitizeErrorText(err?.name === 'AbortError' ? '连接 Cloudflare API 超时' : err?.message) };
  } finally {
    clearTimeout(timer);
  }
}

async function sendViaCloudflare({
  accountId,
  apiToken,
  fromEmail,
  fromName = '',
  to,
  replyTo = '',
  subject,
  text = '',
  html = '',
  headers = {},
  attachments = [],
  fetchImpl = fetch,
  timeoutMs = 20000,
}) {
  const aid = String(accountId || '').trim();
  const tok = String(apiToken || '').trim();
  if (!aid || !tok) {
    return { ok: false, status: 400, error: '该域名尚未配置 Cloudflare Account ID 或 API Token' };
  }
  const recipients = (Array.isArray(to) ? to : [to]).map(normalizeEmail).filter(Boolean);
  if (!recipients.length) {
    return { ok: false, status: 400, error: '收件人邮箱无效' };
  }
  const cleanFrom = normalizeEmail(fromEmail);
  if (!cleanFrom) {
    return { ok: false, status: 400, error: '发件人邮箱无效' };
  }

  const body = {
    from: fromName ? { address: cleanFrom, name: stripHeaderCtl(fromName, 80) } : cleanFrom,
    to: recipients,
    subject: stripHeaderCtl(subject || '(No Subject)', 240),
  };
  if (html && String(html).trim()) body.html = String(html);
  if (text && String(text).trim()) body.text = String(text);
  if (!body.html && !body.text) body.text = '';

  const cleanReplyTo = normalizeEmail(replyTo);
  if (cleanReplyTo) body.reply_to = cleanReplyTo;

  const cleanHeaders = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const key = stripHeaderCtl(k, 80);
    const keyLow = key.toLowerCase();
    // Cloudflare Email Sending rejects platform-controlled & first-class headers in custom headers (10202)
    if (!key || CF_FORBIDDEN_HEADERS.has(keyLow) || keyLow.startsWith('arc-')) continue;
    const val = stripHeaderCtl(v, 900);
    if (val) cleanHeaders[key] = val;
  }
  if (Object.keys(cleanHeaders).length) body.headers = cleanHeaders;

  const cfAttachments = [];
  for (const att of attachments || []) {
    if (!att || !att.buffer) continue;
    cfAttachments.push({
      filename: sanitizeFilename(att.filename),
      content: Buffer.isBuffer(att.buffer) ? att.buffer.toString('base64') : String(att.buffer),
      type: normalizeMime(att.contentType || att.type),
      disposition: 'attachment',
    });
  }
  if (cfAttachments.length) body.attachments = cfAttachments;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${CF_API_BASE}/accounts/${encodeURIComponent(aid)}/email/sending/send`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tok}`,
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const raw = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch {}
    if (res.ok && parsed?.success) {
      const providerMessageId = String(parsed?.result?.message_id || parsed?.result?.id || '').trim();
      return {
        ok: true,
        status: res.status,
        providerMessageId,
        rfcMessageId: normalizeMessageId(providerMessageId),
        error: null,
      };
    }
    const cfCode = parsed?.errors?.[0]?.code;
    const cfMsg = parsed?.errors?.[0]?.message || `Cloudflare HTTP ${res.status}`;
    return {
      ok: false,
      status: res.status,
      providerCode: cfCode ?? null,
      error: sanitizeErrorText(cfCode ? `[${cfCode}] ${cfMsg}` : cfMsg),
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: sanitizeErrorText(err?.name === 'AbortError' ? 'Cloudflare 发信请求超时' : err?.message),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function checkDomainDns(domainRaw, { resolver = dns.promises } = {}) {
  const domain = rootEmailDomain(domainRaw);
  const checkedAt = new Date().toISOString();
  if (!domain) {
    return { domain: '', checkedAt, outboundReady: false, inboundReady: false, dmarcPolicy: null, dkimFound: false, checks: {} };
  }
  const safeMx = async (host) => {
    try { return (await resolver.resolveMx(host)).map((r) => String(r.exchange || '').toLowerCase().replace(/\.$/, '')); }
    catch { return []; }
  };
  const safeTxt = async (host) => {
    try { return (await resolver.resolveTxt(host)).map((parts) => (Array.isArray(parts) ? parts.join('') : String(parts))); }
    catch { return []; }
  };

  const [rootMx, rootTxt, bounceMx, bounceTxt, dmarcTxt, routingDkimTxt, sendingDkimTxt] = await Promise.all([
    safeMx(domain),
    safeTxt(domain),
    safeMx(`cf-bounce.${domain}`),
    safeTxt(`cf-bounce.${domain}`),
    safeTxt(`_dmarc.${domain}`),
    safeTxt(`cf2024-1._domainkey.${domain}`),
    safeTxt(`cf-bounce._domainkey.${domain}`),
  ]);

  const hasBounceMx = bounceMx.some((x) => x.endsWith('.mx.cloudflare.net'));
  const hasBounceSpf = bounceTxt.some((x) => /v=spf1/i.test(x) && /_spf\.mx\.cloudflare\.net/i.test(x));
  const hasRootCfMx = rootMx.some((x) => x.endsWith('.mx.cloudflare.net'));
  const hasRootSpf = rootTxt.some((x) => /v=spf1/i.test(x));
  const dmarcRec = dmarcTxt.find((x) => /v=dmarc1/i.test(x)) || '';
  const dmarcMatch = dmarcRec.match(/;\s*p=([a-z]+)/i);
  const dmarcPolicy = dmarcMatch ? dmarcMatch[1].toLowerCase() : (dmarcRec ? 'present' : null);
  const routingDkimFound = routingDkimTxt.some((x) => /v=dkim1/i.test(x));
  const sendingDkimFound = sendingDkimTxt.some((x) => /v=dkim1/i.test(x));
  const dkimFound = sendingDkimFound || routingDkimFound;

  return {
    domain,
    checkedAt,
    outboundReady: hasBounceMx && hasBounceSpf,
    inboundReady: hasRootCfMx,
    rootMx,
    hasRootSpf,
    hasBounceMx,
    hasBounceSpf,
    dmarcPolicy,
    dkimFound,
    sendingDkimFound,
    routingDkimFound,
  };
}

function renderUnsubscribeHtml({ ok, email = '', brand = 'Support', error = '' }) {
  const title = ok ? 'Unsubscribed' : 'Invalid Unsubscribe Link';
  const masked = email ? email.replace(/^(.{1,2})[^@]*(@.*)$/, '$1***$2') : '';
  const msg = ok
    ? `Your email address${masked ? ` (${escapeHtml(masked)})` : ''} has been unsubscribed from future 1-on-1 follow-up emails from ${escapeHtml(brand)}.`
    : escapeHtml(error || 'This unsubscribe link is invalid or corrupted.');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;padding:24px}.card{max-width:460px;background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:28px;box-shadow:0 8px 24px rgba(15,23,42,.06);text-align:center}.badge{display:inline-block;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:600;margin-bottom:12px;background:${ok ? '#dcfce7;color:#166534' : '#fee2e2;color:#991b1b'}}h1{margin:0 0 10px;font-size:20px}p{margin:0;color:#475569;line-height:1.6;font-size:14px}</style></head><body><main class="card"><span class="badge">${ok ? 'Confirmed' : 'Error'}</span><h1>${title}</h1><p>${msg}</p></main></body></html>`;
}

module.exports = {
  CONFIG_FILENAME,
  FILES_DIRNAME,
  DEFAULT_GLOBAL,
  DEFAULT_MAX_ATTACHMENT_BYTES,
  DEFAULT_MAX_ATTACHMENTS_OUT,
  DEFAULT_MAX_ATTACHMENTS_IN,
  DEFAULT_MAX_TOTAL_BYTES,
  SAFE_INLINE_IMAGE_TYPES,
  STORE_BRAND_DEFAULTS,
  configPathOf,
  filesDirOf,
  workerScriptPath,
  readWorkerScript,
  stripHeaderCtl,
  sanitizeErrorText,
  sanitizeLocalPart,
  englishNameToPrefix,
  rootEmailDomain,
  defaultBrandForStore,
  normalizeGlobal,
  readConfig,
  writeConfig,
  ensureUnsubSecret,
  rotateInboundSecret,
  maskTail,
  publicChannelSummary,
  listPublicChannels,
  updateGlobalConfig,
  updateChannelConfig,
  recordChannelTestResult,
  resolveSenderIdentity,
  resolveRawChannelForSend,
  matchStoreByRecipientDomain,
  isInternalSystemSender,
  generateMessageId,
  normalizeMessageId,
  extractEmailList,
  extractMessageIds,
  normalizeSubject,
  escapeHtml,
  htmlToPlainText,
  buildOutboundHtml,
  sanitizeFilename,
  isBlockedExtension,
  normalizeMime,
  validateAndDecodeAttachments,
  saveAttachmentBuffer,
  readAttachmentBuffer,
  deleteAttachmentBuffer,
  signUnsubToken,
  verifyUnsubToken,
  verifyInboundHmac,
  autoDetectHardBounce,
  autoDetectUnsubscribeIntent,
  PUBLIC_EMAIL_DOMAINS,
  DEFAULT_SERVICE_MAIL_RULES,
  normalizeServiceDomain,
  deriveServiceMetaFromDomain,
  matchServiceMailRule,
  emailDomainOf,
  detectInboundSpamOrPhishing,
  verifyCloudflareToken,
  sendViaCloudflare,
  checkDomainDns,
  renderUnsubscribeHtml,
};
