'use strict';

// ============================================================================
// First-Contact Initiation & Inbound Source Classification Engine
// ============================================================================
// Determines who initiated a 1-on-1 WhatsApp relationship and via which entry:
//   - customer / ctwa_ad          (Meta FB/IG Click-to-WhatsApp Ad)
//   - customer / storefront_wa    (Storefront WA button / known store buyer or order inquiry)
//   - customer / direct_referral  (Organic / friend referral direct message)
//   - agent    / agent_outreach   (Agent initiated first message)
//   - system_noise / system_noise (OTP verification codes / B2B solicitation spam)
//   - unknown_history / unknown_history (Truncated legacy chat >=200 msgs pre-SCRM)
//
// Also computes `greetingEligible` (strict zero-false-positive gate reserved for
// Phase 2 Auto-Greeting): true ONLY on live, first-ever customer-initiated non-noise
// chats (NEVER on history replay, handoff migration, returning customers, or noise).

const INITIATION_META = Object.freeze({
  ctwa_ad: Object.freeze({
    initiatedBy: 'customer',
    channel: 'ctwa_ad',
    label: '客户主动 · 广告进线',
    shortLabel: '主动 · 广告',
    tone: 'ad',
  }),
  storefront_wa: Object.freeze({
    initiatedBy: 'customer',
    channel: 'storefront_wa',
    label: '客户主动 · 独立站来加',
    shortLabel: '主动 · 独立站',
    tone: 'store',
  }),
  direct_referral: Object.freeze({
    initiatedBy: 'customer',
    channel: 'direct_referral',
    label: '客户主动 · 自然/推荐',
    shortLabel: '主动 · 自然/推荐',
    tone: 'direct',
  }),
  agent_outreach: Object.freeze({
    initiatedBy: 'agent',
    channel: 'agent_outreach',
    label: '客服主动触达',
    shortLabel: '客服触达',
    tone: 'agent',
  }),
  system_noise: Object.freeze({
    initiatedBy: 'system_noise',
    channel: 'system_noise',
    label: '系统/非客户噪音',
    shortLabel: '系统噪音',
    tone: 'noise',
  }),
  unknown_history: Object.freeze({
    initiatedBy: 'unknown_history',
    channel: 'unknown_history',
    label: '历史不可考（超长旧会话）',
    shortLabel: '历史不可考',
    tone: 'unknown',
  }),
});

const VALID_INITIATED_BY = new Set(['customer', 'agent', 'system_noise', 'unknown_history']);
const VALID_INITIATION_CHANNELS = new Set(Object.keys(INITIATION_META));

const HISTORY_TRUNCATION_THRESHOLD = 200;
const STORE_BRAND_RE = /\b(?:vialcove|vialcovepeptides|vialcoveresearch|shopvialcove|vialcovebio|dalhoben|rovkazar|sarnovea|lumornea|korgavex)\b/i;
const STORE_ORDER_TEXT_RE = /(?:#?(?:US|PR)20\d{7,12}\b|\bhang-\d{6,12}\b|\b(?:order|pedido)\s*(?:number|no\.?|#)?\s*#?\s*(?:US|PR)?\d{4,12}\b|\b(?:placed\s+an\s+order|just\s+ordered|consulto\s+por\s+mi\s+pedido|tracking\s+(?:info|number)\s+(?:on|for)\s+(?:my\s+)?order)\b)/i;

const OTP_KEYWORD_RE = /(?:验证码|verification\s*code|security\s*code|one[\s-]?time\s*(?:code|pass(?:code|word))|login\s*code|\bOTP\b|two[\s-]?factor|2FA|código\s+de\s+(?:verificación|seguridad))/i;
const OTP_PLATFORM_RE = /\b(?:facebook|meta|whatsapp|google|apple|tiktok|paypal|stripe|instagram|amazon|microsoft|shopify)\b/i;
const CJK_CHAR_RE = /[\u4e00-\u9fff]/g;
const CN_B2B_SPAM_RE = /(?:收款|条纹|通道|代收|换汇|物流渠道|货代|专线|空派|海派|广告代投|代投|开户|建站|独立站搭建|facebook\s*账号|老号|bm\s*户|拉群|海外仓|跨境支付|支付渠道|paypal\s*账号|stripe\s*账号|刷单|测评)/i;

function normalizeAdReferralSignal(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const platform = String(raw.platform || '').trim().toLowerCase();
  const sourceApp = String(raw.sourceApp || '').trim();
  const sourceType = String(raw.sourceType || '').trim();
  const sourceId = String(raw.sourceId || '').trim();
  const sourceUrl = String(raw.sourceUrl || '').trim();
  const headline = String(raw.headline || raw.title || '').trim();
  const ctwaClid = String(raw.ctwaClid || '').trim();
  if (!platform && !sourceApp && !sourceType && !sourceId && !sourceUrl && !headline && !ctwaClid) {
    return null;
  }
  let resolvedPlatform = platform;
  if (!resolvedPlatform) {
    const hay = `${sourceApp} ${sourceType} ${sourceUrl}`.toLowerCase();
    if (/instagram|\big\b|ig_ad|ig\.me/.test(hay)) resolvedPlatform = 'instagram';
    else if (/facebook|\bfb\b|fb_ad|fb\.me|ctwa/.test(hay)) resolvedPlatform = 'facebook';
    else resolvedPlatform = 'meta';
  }
  return {
    platform: resolvedPlatform,
    ...(sourceId ? { sourceId: sourceId.slice(0, 80) } : {}),
    ...(headline ? { headline: headline.slice(0, 160) } : {}),
    ...(ctwaClid ? { hasCtwaClid: true } : {}),
  };
}

function detectSystemOrSpamNoise(text, { adReferral = null, hasStoreRecord = false } = {}) {
  if (adReferral || hasStoreRecord) return null;
  const s = String(text || '').trim();
  if (!s) return null;
  if (OTP_KEYWORD_RE.test(s) && (/\b\d{4,8}\b/.test(s) || OTP_PLATFORM_RE.test(s))) {
    return { reason: 'otp_verification_code' };
  }
  const cjkMatches = s.match(CJK_CHAR_RE);
  if (cjkMatches && cjkMatches.length >= 4 && CN_B2B_SPAM_RE.test(s)) {
    return { reason: 'cn_b2b_solicitation' };
  }
  return null;
}

function detectStorefrontInboundSignal(text, {
  hasPriorStoreRecord = false,
  priorStoreDomain = '',
  hasPriorPaidOrder = false,
  customStoreDomains = [],
} = {}) {
  if (hasPriorStoreRecord) {
    return {
      matchedBy: hasPriorPaidOrder ? 'prior_store_order' : 'prior_store_touchpoint',
      ...(priorStoreDomain ? { storeDomain: String(priorStoreDomain).slice(0, 120) } : {}),
      ...(hasPriorPaidOrder ? { hasPriorPaidOrder: true } : {}),
    };
  }
  const s = String(text || '').trim();
  if (!s) return null;
  if (STORE_BRAND_RE.test(s)) {
    const m = s.match(STORE_BRAND_RE);
    return { matchedBy: 'message_brand_mention', token: m ? m[0] : '' };
  }
  if (Array.isArray(customStoreDomains) && customStoreDomains.length) {
    const low = s.toLowerCase();
    for (const dom of customStoreDomains) {
      const clean = String(dom || '').trim().toLowerCase().replace(/^www\./, '');
      const stem = clean.split('.')[0];
      if (clean && low.includes(clean)) return { matchedBy: 'message_store_domain', storeDomain: clean };
      if (stem && stem.length >= 5 && new RegExp(`\\b${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(s)) {
        return { matchedBy: 'message_store_stem', storeDomain: clean };
      }
    }
  }
  if (STORE_ORDER_TEXT_RE.test(s)) {
    const m = s.match(STORE_ORDER_TEXT_RE);
    return { matchedBy: 'message_order_reference', token: m ? m[0].slice(0, 60) : '' };
  }
  return null;
}

/**
 * Classifies the very first meaningful message of a 1-on-1 WhatsApp conversation.
 */
function classifyFirstContact({
  side = 'in',
  text = '',
  adReferral = null,
  hasPriorStoreRecord = false,
  priorStoreDomain = '',
  hasPriorPaidOrder = false,
  customStoreDomains = [],
  isLive = false,
  isFirstTouchEver = false,
  isHistoryTruncated = false,
  isExcluded = false,
} = {}) {
  const cleanSide = side === 'out' ? 'out' : 'in';
  const normAd = normalizeAdReferralSignal(adReferral);

  if (isHistoryTruncated && !normAd) {
    return {
      initiatedBy: 'unknown_history',
      channel: 'unknown_history',
      greetingEligible: false,
      detail: { reason: 'history_truncated', isLive: false, isFirstTouchEver: false },
    };
  }

  if (cleanSide === 'out') {
    return {
      initiatedBy: 'agent',
      channel: 'agent_outreach',
      greetingEligible: false,
      detail: {
        reason: 'agent_first_message',
        isLive: Boolean(isLive),
        isFirstTouchEver: Boolean(isFirstTouchEver),
      },
    };
  }

  // Customer sent first message (side === 'in')
  if (normAd) {
    const eligible = Boolean(isLive && isFirstTouchEver && !isExcluded);
    return {
      initiatedBy: 'customer',
      channel: 'ctwa_ad',
      greetingEligible: eligible,
      detail: {
        reason: 'ctwa_ad_referral',
        platform: normAd.platform,
        ...(normAd.sourceId ? { sourceId: normAd.sourceId } : {}),
        ...(normAd.headline ? { headline: normAd.headline } : {}),
        ...(normAd.hasCtwaClid ? { hasCtwaClid: true } : {}),
        isLive: Boolean(isLive),
        isFirstTouchEver: Boolean(isFirstTouchEver),
      },
    };
  }

  const sfHit = detectStorefrontInboundSignal(text, {
    hasPriorStoreRecord,
    priorStoreDomain,
    hasPriorPaidOrder,
    customStoreDomains,
  });
  if (sfHit) {
    const eligible = Boolean(isLive && isFirstTouchEver && !isExcluded);
    return {
      initiatedBy: 'customer',
      channel: 'storefront_wa',
      greetingEligible: eligible,
      detail: {
        reason: sfHit.matchedBy,
        ...(sfHit.storeDomain ? { storeDomain: sfHit.storeDomain } : {}),
        ...(sfHit.token ? { token: sfHit.token } : {}),
        ...(sfHit.hasPriorPaidOrder ? { hasPriorPaidOrder: true } : {}),
        isLive: Boolean(isLive),
        isFirstTouchEver: Boolean(isFirstTouchEver),
      },
    };
  }

  const noiseHit = detectSystemOrSpamNoise(text, { adReferral: normAd, hasStoreRecord: hasPriorStoreRecord });
  if (noiseHit) {
    return {
      initiatedBy: 'system_noise',
      channel: 'system_noise',
      greetingEligible: false,
      detail: {
        reason: noiseHit.reason,
        isLive: Boolean(isLive),
        isFirstTouchEver: Boolean(isFirstTouchEver),
      },
    };
  }

  const eligible = Boolean(isLive && isFirstTouchEver && !isExcluded);
  return {
    initiatedBy: 'customer',
    channel: 'direct_referral',
    greetingEligible: eligible,
    detail: {
      reason: 'organic_or_referral_inbound',
      isLive: Boolean(isLive),
      isFirstTouchEver: Boolean(isFirstTouchEver),
    },
  };
}

function formatInitiationOutput({
  initiatedBy = '',
  channel = '',
  initiatedAt = null,
  siteId = '',
  greetingEligible = false,
  detail = null,
} = {}) {
  const ch = VALID_INITIATION_CHANNELS.has(channel) ? channel : '';
  const meta = ch ? INITIATION_META[ch] : null;
  const by = VALID_INITIATED_BY.has(initiatedBy) ? initiatedBy : (meta ? meta.initiatedBy : '');
  if (!by && !ch) return null;
  return {
    initiatedBy: by,
    channel: ch,
    label: meta ? meta.label : (by === 'customer' ? '客户主动进线' : by === 'agent' ? '客服主动触达' : by),
    shortLabel: meta ? meta.shortLabel : (by === 'customer' ? '主动进线' : by === 'agent' ? '客服触达' : by),
    tone: meta ? meta.tone : 'unknown',
    initiatedAt: initiatedAt || null,
    siteId: siteId || '',
    greetingEligible: Boolean(greetingEligible),
    detail: detail && typeof detail === 'object' ? detail : {},
  };
}

module.exports = {
  INITIATION_META,
  VALID_INITIATED_BY,
  VALID_INITIATION_CHANNELS,
  HISTORY_TRUNCATION_THRESHOLD,
  normalizeAdReferralSignal,
  detectSystemOrSpamNoise,
  detectStorefrontInboundSignal,
  classifyFirstContact,
  formatInitiationOutput,
};
