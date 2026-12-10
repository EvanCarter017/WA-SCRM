// Shared slot addressing, artifact naming, relay port mapping, and per-site slot quota store
// for 1-account-per-OpenWA-container isolation.
// Slot '1' maps 1:1 onto legacy wa-scrm-openwa-<siteId> artifacts (zero migration, zero restarts).
// Additional isolated slots 's2'..'s8' map onto wa-scrm-openwa-<siteId>-s<N> with deterministic relay ports.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SITE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PRIMARY_SLOT = '1';
const EXTRA_SLOT_RE = /^s([2-8])$/;
const SLOT_RE = /^(?:1|s[2-8])$/;
const PROXY_KEY_RE = /^([a-z0-9][a-z0-9-]{0,39})(?::(s[2-8]))?$/;
const MAX_SLOTS_PER_SITE = 8;
const DEFAULT_MAX_SLOTS = 2;
const ALL_SLOTS = ['1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'];

function normalizeSlot(raw) {
  if (raw === undefined || raw === null || raw === '') return PRIMARY_SLOT;
  const s = String(raw).trim().toLowerCase();
  if (s === '1' || s === 's1' || s === 'primary') return PRIMARY_SLOT;
  if (EXTRA_SLOT_RE.test(s)) return s;
  if (/^[2-8]$/.test(s)) return `s${s}`;
  return null;
}

function slotNumber(raw) {
  const slot = normalizeSlot(raw);
  if (!slot) return null;
  return slot === PRIMARY_SLOT ? 1 : Number(slot.slice(1));
}

function slotFromNumber(n) {
  const num = Number(n);
  if (!Number.isInteger(num) || num < 1 || num > MAX_SLOTS_PER_SITE) return null;
  return num === 1 ? PRIMARY_SLOT : `s${num}`;
}

function isPrimarySlot(raw) {
  return normalizeSlot(raw) === PRIMARY_SLOT;
}

function compareSlots(a, b) {
  return (slotNumber(a) || 99) - (slotNumber(b) || 99);
}

function makeProxyKey(siteId, rawSlot = PRIMARY_SLOT) {
  if (!SITE_ID_RE.test(String(siteId || ''))) return null;
  const slot = normalizeSlot(rawSlot);
  if (!slot) return null;
  return slot === PRIMARY_SLOT ? siteId : `${siteId}:${slot}`;
}

function parseProxyKey(rawKey) {
  const m = PROXY_KEY_RE.exec(String(rawKey || '').trim());
  if (!m) return null;
  const siteId = m[1];
  const slot = m[2] || PRIMARY_SLOT;
  return { siteId, slot, key: makeProxyKey(siteId, slot) };
}

function slotNames(siteId, rawSlot = PRIMARY_SLOT) {
  const slot = normalizeSlot(rawSlot);
  if (!SITE_ID_RE.test(String(siteId || '')) || !slot) return null;
  const primary = slot === PRIMARY_SLOT;
  const suffix = primary ? '' : `-${slot}`;
  const container = `wa-scrm-openwa-${siteId}${suffix}`;
  return {
    siteId,
    slot,
    slotNum: slotNumber(slot),
    primary,
    server: `wa-scrm-site-${siteId}`,
    openwa: container,
    container,
    volume: container,
    settings: `openwa-${siteId}${suffix}.env`,
    adminKey: `openwa-${siteId}${suffix}.admin.key`,
    runtimeState: `openwa-proxy-state-${siteId}${suffix}.json`,
    proxyKey: primary ? siteId : `${siteId}:${slot}`,
    hookPath: primary ? '/api/wa/hook' : `/api/wa/hook/${slot}`,
    openwaBaseUrl: `http://${container}:2785`,
  };
}

function relayPortForSlot(rawSlot = PRIMARY_SLOT, basePort = 18080) {
  const num = slotNumber(rawSlot) || 1;
  const base = Number(basePort) || 18080;
  return base + (num - 1);
}

function relayUrlForSlot(siteId, rawSlot = PRIMARY_SLOT, basePort = 18080) {
  return `http://wa-scrm-site-${siteId}:${relayPortForSlot(rawSlot, basePort)}`;
}

function discoverSlotEnvFiles(dir, siteId) {
  if (!dir || !SITE_ID_RE.test(String(siteId || ''))) return [];
  const found = new Set();
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return []; }
  const primaryFile = `openwa-${siteId}.env`;
  const prefix = `openwa-${siteId}-`;
  for (const name of entries) {
    if (name === primaryFile) {
      found.add(PRIMARY_SLOT);
      continue;
    }
    if (name.startsWith(prefix) && name.endsWith('.env')) {
      const mid = name.slice(prefix.length, -4);
      if (EXTRA_SLOT_RE.test(mid)) found.add(mid);
    }
  }
  return [...found].sort(compareSlots);
}

function nextAvailableSlot(occupiedSlots = []) {
  const used = new Set(occupiedSlots.map(normalizeSlot).filter(Boolean));
  for (const slot of ALL_SLOTS) {
    if (slot === PRIMARY_SLOT) continue;
    if (!used.has(slot)) return slot;
  }
  return null;
}

// ---- Per-site OpenWA slot quota config (/data/openwa-slots-quota.json) ----

function quotaPathOf(dir) {
  return path.join(dir, 'openwa-slots-quota.json');
}

function clampMaxSlots(val, fallback = DEFAULT_MAX_SLOTS) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(MAX_SLOTS_PER_SITE, Math.trunc(n)));
}

function atomicWriteJson(filePath, obj, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode });
  try { fs.chmodSync(tmp, mode); } catch {}
  fs.renameSync(tmp, filePath);
}

function readQuotaConfig(dir) {
  let raw = null;
  try {
    if (dir && fs.existsSync(quotaPathOf(dir))) {
      raw = JSON.parse(fs.readFileSync(quotaPathOf(dir), 'utf8'));
    }
  } catch {}
  const defaultMaxSlots = clampMaxSlots(raw?.defaultMaxSlots, DEFAULT_MAX_SLOTS);
  const sites = {};
  if (raw?.sites && typeof raw.sites === 'object') {
    for (const [sid, v] of Object.entries(raw.sites)) {
      if (!SITE_ID_RE.test(sid)) continue;
      const val = typeof v === 'object' && v !== null ? v.maxSlots : v;
      if (Number.isFinite(Number(val))) sites[sid] = clampMaxSlots(val, defaultMaxSlots);
    }
  }
  return {
    version: Math.max(1, Math.trunc(Number(raw?.version) || 1)),
    defaultMaxSlots,
    sites,
    updatedAt: raw?.updatedAt || null,
    updatedBy: raw?.updatedBy || null,
  };
}

function effectiveMaxSlots(quotaCfg, siteId) {
  const cfg = quotaCfg || { defaultMaxSlots: DEFAULT_MAX_SLOTS, sites: {} };
  if (siteId && Object.hasOwn(cfg.sites || {}, siteId)) {
    return clampMaxSlots(cfg.sites[siteId], cfg.defaultMaxSlots || DEFAULT_MAX_SLOTS);
  }
  return clampMaxSlots(cfg.defaultMaxSlots, DEFAULT_MAX_SLOTS);
}

function updateQuotaConfig(dir, patch, { by = 'admin' } = {}) {
  const cfg = readQuotaConfig(dir);
  if (patch && patch.defaultMaxSlots !== undefined) {
    const n = Number(patch.defaultMaxSlots);
    if (!Number.isInteger(n) || n < 1 || n > MAX_SLOTS_PER_SITE) {
      throw Object.assign(new Error(`默认容器槽位上限需在 1–${MAX_SLOTS_PER_SITE} 之间`), { code: 'invalid-request' });
    }
    cfg.defaultMaxSlots = n;
  }
  if (patch && patch.siteId !== undefined) {
    const sid = String(patch.siteId || '').trim();
    if (!SITE_ID_RE.test(sid)) throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
    if (patch.maxSlots === null || patch.maxSlots === '') {
      delete cfg.sites[sid];
    } else {
      const n = Number(patch.maxSlots);
      if (!Number.isInteger(n) || n < 1 || n > MAX_SLOTS_PER_SITE) {
        throw Object.assign(new Error(`单客服容器槽位上限需在 1–${MAX_SLOTS_PER_SITE} 之间`), { code: 'invalid-request' });
      }
      cfg.sites[sid] = n;
    }
  }
  if (patch && patch.sites && typeof patch.sites === 'object' && !Array.isArray(patch.sites)) {
    for (const [sid, val] of Object.entries(patch.sites)) {
      if (!SITE_ID_RE.test(sid)) continue;
      if (val === null || val === '') {
        delete cfg.sites[sid];
      } else {
        const n = Number(val);
        if (!Number.isInteger(n) || n < 1 || n > MAX_SLOTS_PER_SITE) {
          throw Object.assign(new Error(`单客服容器槽位上限需在 1–${MAX_SLOTS_PER_SITE} 之间`), { code: 'invalid-request' });
        }
        cfg.sites[sid] = n;
      }
    }
  }
  cfg.version += 1;
  cfg.updatedAt = new Date().toISOString();
  cfg.updatedBy = by || 'admin';
  atomicWriteJson(quotaPathOf(dir), cfg, 0o600);
  return cfg;
}

module.exports = {
  SITE_ID_RE,
  PRIMARY_SLOT,
  EXTRA_SLOT_RE,
  SLOT_RE,
  PROXY_KEY_RE,
  MAX_SLOTS_PER_SITE,
  DEFAULT_MAX_SLOTS,
  ALL_SLOTS,
  normalizeSlot,
  slotNumber,
  slotFromNumber,
  isPrimarySlot,
  compareSlots,
  makeProxyKey,
  parseProxyKey,
  slotNames,
  relayPortForSlot,
  relayUrlForSlot,
  discoverSlotEnvFiles,
  nextAvailableSlot,
  quotaPathOf,
  readQuotaConfig,
  effectiveMaxSlots,
  updateQuotaConfig,
};
