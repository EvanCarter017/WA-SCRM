// Per-site static residential egress proxy config, HTTP/HTTPS/SOCKS5 relay, live health probing,
// instant automatic failover to datacenter direct IP, hysteresis auto-recovery, and OpenWA session binding.
// Zero third-party dependencies; strictly zero business PII; credentials never returned or logged in plaintext.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');
const http = require('node:http');
const dns = require('node:dns');
const crypto = require('node:crypto');
const openwaSlots = require('./openwa-slots.cjs');

const SITE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PROXY_KEY_RE = openwaSlots.PROXY_KEY_RE;
const VALID_PROTOCOLS = new Set(['http', 'https', 'socks5']);
const DEFAULT_RELAY_PORT = 18080;
const MAX_EVENTS = 20;
const MAX_CONNECT_HEADER_BYTES = 16 * 1024;
const ACTIVE_OPENWA_STATUSES = new Set(['ready', 'authenticated', 'authenticating', 'initializing', 'connected', 'working']);

const DEFAULT_GLOBAL = Object.freeze({
  probeIntervalSec: 30,
  probeTimeoutMs: 8000,
  failThreshold: 2,
  recoverThreshold: 3,
  probeHost: 'web.whatsapp.com',
  probePort: 443,
  ipCheckIntervalSec: 600,
});

const IP_ECHO_ENDPOINTS = [
  { host: 'api.ipify.org', port: 443, path: '/?format=text' },
  { host: 'ipv4.icanhazip.com', port: 443, path: '/' },
  { host: 'ifconfig.me', port: 443, path: '/ip' },
];

const SOCKS5_ERR_ZH = {
  0x01: 'SOCKS5 代理服务器内部错误',
  0x02: 'SOCKS5 规则拒绝连接',
  0x03: 'SOCKS5 目标网络不可达',
  0x04: 'SOCKS5 目标主机不可达',
  0x05: 'SOCKS5 目标拒绝连接',
  0x06: 'SOCKS5 TTL 超时',
  0x07: 'SOCKS5 不支持 CONNECT 命令',
  0x08: 'SOCKS5 不支持的地址类型',
};

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function sanitizeErrorText(raw) {
  const s = String(raw || '未知错误')
    .replace(/(https?|socks5h?):\/\/[^:@\s/]+:[^@\s/]*@/gi, '$1://***:***@')
    .replace(/Proxy-Authorization:\s*\S+\s+\S+/gi, 'Proxy-Authorization: ***')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  return s.slice(0, 180) || '未知错误';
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

function stripBrackets(host) {
  const s = String(host || '').trim();
  if (s.startsWith('[') && s.endsWith(']')) return s.slice(1, -1);
  return s;
}

function formatHostPort(host, port) {
  const clean = stripBrackets(host);
  return clean.includes(':') ? `[${clean}]:${port}` : `${clean}:${port}`;
}

function isPrivateOrReservedIp(ipRaw) {
  const ip = stripBrackets(ipRaw).toLowerCase();
  if (!ip) return true;
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice(7);
    if (net.isIPv4(mapped)) return isPrivateOrReservedIp(mapped);
  }
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 169 && b === 254) return true; // Link-local / AWS IMDS
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 / Docker bridge
    if (a === 192 && b === 168) return true; // RFC1918
    if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true; // Multicast & reserved
    return false;
  }
  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    const head = ip.split(':')[0] || '';
    if (/^(fc|fd)[0-9a-f]{2}$/.test(head)) return true; // ULA fc00::/7
    if (/^fe[89ab][0-9a-f]$/.test(head)) return true; // Link-local fe80::/10
    if (/^ff[0-9a-f]{2}$/.test(head)) return true; // Multicast
    return false;
  }
  return false;
}

function isBlockedInternalHost(hostRaw, { allowPrivate = false } = {}) {
  const host = stripBrackets(hostRaw).toLowerCase().replace(/\.+$/, '');
  if (!host || /[\s/\\@#?]/.test(host)) return true;
  if (allowPrivate) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host.startsWith('wa-scrm-') || host === 'sso-auth' || host === 'metadata.google.internal') return true;
  if (net.isIP(host)) return isPrivateOrReservedIp(host);
  if (!host.includes('.')) return true; // single-label Docker/internal hostname
  return false;
}

function parseIpv6ToBytes(ip) {
  const norm = stripBrackets(ip).toLowerCase();
  const [leftRaw, rightRaw] = norm.split('::');
  const parsePart = p => {
    if (!p) return [];
    const segs = [];
    for (const token of p.split(':')) {
      if (token.includes('.')) {
        const oct = token.split('.').map(Number);
        if (oct.length !== 4 || oct.some(n => Number.isNaN(n) || n < 0 || n > 255)) throw new Error('无效 IPv6 地址');
        segs.push((oct[0] << 8) | oct[1], (oct[2] << 8) | oct[3]);
      } else {
        const v = parseInt(token, 16);
        if (Number.isNaN(v) || v < 0 || v > 0xffff) throw new Error('无效 IPv6 地址');
        segs.push(v);
      }
    }
    return segs;
  };
  const left = parsePart(leftRaw);
  const right = rightRaw !== undefined ? parsePart(rightRaw) : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (rightRaw === undefined && missing !== 0)) throw new Error('无效 IPv6 地址');
  const full = [...left, ...Array(missing).fill(0), ...right];
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) buf.writeUInt16BE(full[i], i * 2);
  return buf;
}

/**
 * Parses common static residential proxy formats:
 * - http://user:pass@host:port / https://... / socks5://... / socks5h://...
 * - http://host:port / socks5://host:port
 * - host:port:user:pass
 * - host:port
 */
function parseProxyString(raw, defaultProtocol = 'socks5') {
  const input = String(raw || '').trim();
  if (!input) throw Object.assign(new Error('代理地址不能为空'), { code: 'invalid-proxy' });
  if (input.length > 512) throw Object.assign(new Error('代理地址过长'), { code: 'invalid-proxy' });
  if (/[\r\n]/.test(input)) throw Object.assign(new Error('代理地址不能包含换行符'), { code: 'invalid-proxy' });

  const fallbackProto = VALID_PROTOCOLS.has(String(defaultProtocol || '').toLowerCase())
    ? String(defaultProtocol).toLowerCase()
    : 'socks5';

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) {
    let u;
    try { u = new URL(input); } catch { throw Object.assign(new Error('代理 URL 格式无效'), { code: 'invalid-proxy' }); }
    let proto = u.protocol.replace(/:$/, '').toLowerCase();
    if (proto === 'socks5h') proto = 'socks5';
    if (!VALID_PROTOCOLS.has(proto)) {
      throw Object.assign(new Error('仅支持 http、https 或 socks5 协议'), { code: 'invalid-proxy' });
    }
    const host = stripBrackets(u.hostname);
    const defaultPort = proto === 'socks5' ? 1080 : (proto === 'https' ? 443 : 8080);
    const port = u.port ? Number(u.port) : defaultPort;
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw Object.assign(new Error('代理主机或端口无效（端口需为 1–65535）'), { code: 'invalid-proxy' });
    }
    let username = '';
    let password = '';
    try {
      username = u.username ? decodeURIComponent(u.username) : '';
      password = u.password ? decodeURIComponent(u.password) : '';
    } catch {
      throw Object.assign(new Error('代理账号或密码 URL 编码无效'), { code: 'invalid-proxy' });
    }
    return { protocol: proto, host, port, username, password };
  }

  // Handle user:pass@host:port without scheme
  if (input.includes('@')) {
    return parseProxyString(`${fallbackProto}://${input}`, fallbackProto);
  }

  // Handle [ipv6]:port or [ipv6]:port:user:pass
  if (input.startsWith('[')) {
    const closeIdx = input.indexOf(']');
    if (closeIdx < 0) throw Object.assign(new Error('IPv6 代理格式无效'), { code: 'invalid-proxy' });
    const host = input.slice(1, closeIdx);
    const rest = input.slice(closeIdx + 1);
    if (!rest.startsWith(':')) throw Object.assign(new Error('缺少代理端口'), { code: 'invalid-proxy' });
    const parts = rest.slice(1).split(':');
    const port = Number(parts[0]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw Object.assign(new Error('代理端口无效（需为 1–65535）'), { code: 'invalid-proxy' });
    }
    const username = parts.length >= 3 ? parts[1] : '';
    const password = parts.length >= 3 ? parts.slice(2).join(':') : '';
    return { protocol: fallbackProto, host, port, username, password };
  }

  // Handle host:port or host:port:user:pass
  const parts = input.split(':');
  if (parts.length === 2 || parts.length >= 4) {
    const host = parts[0].trim();
    const port = Number(parts[1]);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw Object.assign(new Error('代理主机或端口无效（示例：ip:port:user:pass 或 socks5://user:pass@ip:port）'), { code: 'invalid-proxy' });
    }
    const username = parts.length >= 4 ? parts[2] : '';
    const password = parts.length >= 4 ? parts.slice(3).join(':') : '';
    return { protocol: fallbackProto, host, port, username, password };
  }

  throw Object.assign(new Error('无法识别代理格式，请使用 socks5://user:pass@host:port、http://user:pass@host:port 或 host:port:user:pass'), { code: 'invalid-proxy' });
}

function normalizeGlobalConfig(raw) {
  const g = raw && typeof raw === 'object' ? raw : {};
  const probeHostRaw = String(g.probeHost || DEFAULT_GLOBAL.probeHost).trim().toLowerCase();
  const probeHost = /^[a-z0-9.-]{1,128}$/.test(probeHostRaw) && probeHostRaw.includes('.') && !isBlockedInternalHost(probeHostRaw)
    ? probeHostRaw
    : DEFAULT_GLOBAL.probeHost;
  return {
    probeIntervalSec: clampInt(g.probeIntervalSec, 15, 300, DEFAULT_GLOBAL.probeIntervalSec),
    probeTimeoutMs: clampInt(g.probeTimeoutMs, 2000, 20000, DEFAULT_GLOBAL.probeTimeoutMs),
    failThreshold: clampInt(g.failThreshold, 1, 10, DEFAULT_GLOBAL.failThreshold),
    recoverThreshold: clampInt(g.recoverThreshold, 1, 10, DEFAULT_GLOBAL.recoverThreshold),
    probeHost,
    probePort: clampInt(g.probePort, 1, 65535, DEFAULT_GLOBAL.probePort),
    ipCheckIntervalSec: clampInt(g.ipCheckIntervalSec, 60, 3600, DEFAULT_GLOBAL.ipCheckIntervalSec),
  };
}

function normalizeSiteRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let proto = String(raw.protocol || 'socks5').trim().toLowerCase();
  if (proto === 'socks5h') proto = 'socks5';
  if (!VALID_PROTOCOLS.has(proto)) proto = 'socks5';
  const host = stripBrackets(raw.host || '');
  const port = Number(raw.port);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return {
    enabled: Boolean(raw.enabled),
    protocol: proto,
    host,
    port,
    username: String(raw.username || '').slice(0, 255),
    password: String(raw.password || '').slice(0, 255),
    failoverToDirect: raw.failoverToDirect !== false,
    autoRecover: raw.autoRecover !== false,
    dropDirectOnRecover: Boolean(raw.dropDirectOnRecover),
    forceDirect: Boolean(raw.forceDirect),
    note: String(raw.note || '').trim().slice(0, 120),
    dropDirectNonce: Math.max(0, Math.trunc(Number(raw.dropDirectNonce) || 0)),
    updatedAt: raw.updatedAt || null,
    updatedBy: raw.updatedBy || null,
  };
}

function resolveTargetKey(siteIdOrKey, rawSlot) {
  const parsed = openwaSlots.parseProxyKey(siteIdOrKey);
  if (!parsed) return null;
  const slot = rawSlot !== undefined && rawSlot !== null && rawSlot !== ''
    ? openwaSlots.normalizeSlot(rawSlot)
    : parsed.slot;
  if (!slot) return null;
  const key = openwaSlots.makeProxyKey(parsed.siteId, slot);
  return key ? { siteId: parsed.siteId, slot, key } : null;
}

function configPathOf(dir) {
  return path.join(dir, 'openwa-proxies.json');
}

function runtimeStatePathOf(dir, siteId, rawSlot) {
  const t = resolveTargetKey(siteId, rawSlot);
  if (!t) return path.join(dir, `openwa-proxy-state-${siteId}.json`);
  return path.join(dir, openwaSlots.slotNames(t.siteId, t.slot).runtimeState);
}

function adminKeyPathOf(dir, siteId, rawSlot) {
  const t = resolveTargetKey(siteId, rawSlot);
  if (!t) return path.join(dir, `openwa-${siteId}.admin.key`);
  return path.join(dir, openwaSlots.slotNames(t.siteId, t.slot).adminKey);
}

function relayPortForSlot(rawSlot = openwaSlots.PRIMARY_SLOT, basePort = DEFAULT_RELAY_PORT) {
  return openwaSlots.relayPortForSlot(rawSlot, basePort);
}

function relayUrlForSite(siteId, port = DEFAULT_RELAY_PORT) {
  return `http://wa-scrm-site-${siteId}:${Number(port) || DEFAULT_RELAY_PORT}`;
}

function relayUrlForSlot(siteId, rawSlot = openwaSlots.PRIMARY_SLOT, basePort = DEFAULT_RELAY_PORT) {
  return openwaSlots.relayUrlForSlot(siteId, rawSlot, basePort);
}

function readConfig(dir) {
  const raw = readJsonSafe(configPathOf(dir), null);
  const sites = {};
  if (raw?.sites && typeof raw.sites === 'object') {
    for (const [sid, rec] of Object.entries(raw.sites)) {
      if (!PROXY_KEY_RE.test(sid)) continue;
      const norm = normalizeSiteRecord(rec);
      if (norm) sites[sid] = norm;
    }
  }
  return {
    version: Math.max(1, Math.trunc(Number(raw?.version) || 1)),
    updatedAt: raw?.updatedAt || null,
    updatedBy: raw?.updatedBy || null,
    global: normalizeGlobalConfig(raw?.global),
    sites,
  };
}

function writeConfig(dir, cfg) {
  const payload = {
    version: Math.max(1, Math.trunc(Number(cfg.version) || 1)),
    updatedAt: cfg.updatedAt || new Date().toISOString(),
    updatedBy: cfg.updatedBy || null,
    global: normalizeGlobalConfig(cfg.global),
    sites: cfg.sites || {},
  };
  atomicWriteJson(configPathOf(dir), payload, 0o600);
  return payload;
}

function publicSiteConfig(rec) {
  if (!rec) return null;
  return {
    enabled: Boolean(rec.enabled),
    protocol: rec.protocol,
    host: rec.host,
    port: rec.port,
    username: rec.username || '',
    hasPassword: Boolean(rec.password),
    failoverToDirect: rec.failoverToDirect !== false,
    autoRecover: rec.autoRecover !== false,
    dropDirectOnRecover: Boolean(rec.dropDirectOnRecover),
    forceDirect: Boolean(rec.forceDirect),
    note: rec.note || '',
    maskedEndpoint: `${rec.protocol}://${rec.username ? `${rec.username}:***@` : ''}${formatHostPort(rec.host, rec.port)}`,
    updatedAt: rec.updatedAt || null,
    updatedBy: rec.updatedBy || null,
  };
}

function validateUpstreamEndpoint({ protocol, host, port, username, password }, { allowPrivateUpstream = false } = {}) {
  let proto = String(protocol || 'socks5').trim().toLowerCase();
  if (proto === 'socks5h') proto = 'socks5';
  if (!VALID_PROTOCOLS.has(proto)) {
    throw Object.assign(new Error('仅支持 http、https 或 socks5 协议'), { code: 'invalid-proxy' });
  }
  const cleanHost = stripBrackets(host || '');
  const p = Number(port);
  if (!cleanHost || cleanHost.length > 253 || /[\s/\\@#?]/.test(cleanHost)) {
    throw Object.assign(new Error('代理主机地址无效'), { code: 'invalid-proxy' });
  }
  if (!Number.isInteger(p) || p < 1 || p > 65535) {
    throw Object.assign(new Error('代理端口需为 1–65535 的整数'), { code: 'invalid-proxy' });
  }
  if (isBlockedInternalHost(cleanHost, { allowPrivate: allowPrivateUpstream })) {
    throw Object.assign(new Error('代理主机不能指向本机、内网、Docker 容器或云元数据地址'), { code: 'invalid-proxy' });
  }
  const user = String(username || '');
  const pass = String(password || '');
  if (/[\r\n]/.test(user) || /[\r\n]/.test(pass)) {
    throw Object.assign(new Error('代理账号或密码不能包含换行符'), { code: 'invalid-proxy' });
  }
  if (proto === 'socks5' && (Buffer.byteLength(user, 'utf8') > 255 || Buffer.byteLength(pass, 'utf8') > 255)) {
    throw Object.assign(new Error('SOCKS5 账号和密码长度不能超过 255 字节'), { code: 'invalid-proxy' });
  }
  return { protocol: proto, host: cleanHost, port: p, username: user, password: pass };
}

function updateSiteConfig(dir, siteId, input, { by = 'tech', allowPrivateUpstream = false, slot } = {}) {
  const target = resolveTargetKey(siteId, slot !== undefined ? slot : input?.slot);
  if (!target) {
    throw Object.assign(new Error('无效的子站 ID 或槽位'), { code: 'invalid-request' });
  }
  const key = target.key;
  const cfg = readConfig(dir);
  const nowIso = new Date().toISOString();

  if (input?.remove === true || input?.clear === true) {
    delete cfg.sites[key];
    cfg.version += 1;
    cfg.updatedAt = nowIso;
    cfg.updatedBy = by;
    writeConfig(dir, cfg);
    return { config: cfg, site: null, key, siteId: target.siteId, slot: target.slot };
  }

  const prev = cfg.sites[key] || null;
  let parsed = null;
  if (typeof input?.proxyUrl === 'string' && input.proxyUrl.trim()) {
    parsed = parseProxyString(input.proxyUrl.trim(), input.protocol || prev?.protocol || 'socks5');
  }
  const protocol = parsed ? parsed.protocol : (input?.protocol ?? prev?.protocol ?? 'socks5');
  const host = parsed ? parsed.host : (input?.host ?? prev?.host ?? '');
  const port = parsed ? parsed.port : (input?.port ?? prev?.port ?? '');
  const username = parsed
    ? parsed.username
    : (input?.username !== undefined ? String(input.username || '').trim() : (prev?.username || ''));
  let password = prev?.password || '';
  if (parsed && parsed.password !== '') {
    password = parsed.password;
  } else if (input?.clearPassword === true) {
    password = '';
  } else if (typeof input?.password === 'string' && input.password.length > 0) {
    password = input.password;
  } else if (parsed && !prev) {
    password = parsed.password;
  }

  const endpoint = validateUpstreamEndpoint({ protocol, host, port, username, password }, { allowPrivateUpstream });
  const nextSite = {
    enabled: input?.enabled !== undefined ? Boolean(input.enabled) : (prev ? prev.enabled : true),
    ...endpoint,
    failoverToDirect: input?.failoverToDirect !== undefined ? Boolean(input.failoverToDirect) : (prev ? prev.failoverToDirect : true),
    autoRecover: input?.autoRecover !== undefined ? Boolean(input.autoRecover) : (prev ? prev.autoRecover : true),
    dropDirectOnRecover: input?.dropDirectOnRecover !== undefined ? Boolean(input.dropDirectOnRecover) : (prev ? prev.dropDirectOnRecover : false),
    forceDirect: input?.forceDirect !== undefined ? Boolean(input.forceDirect) : (prev ? prev.forceDirect : false),
    note: input?.note !== undefined ? String(input.note || '').trim().slice(0, 120) : (prev?.note || ''),
    dropDirectNonce: prev?.dropDirectNonce || 0,
    updatedAt: nowIso,
    updatedBy: by,
  };
  cfg.sites[key] = nextSite;
  cfg.version += 1;
  cfg.updatedAt = nowIso;
  cfg.updatedBy = by;
  writeConfig(dir, cfg);
  return { config: cfg, site: nextSite, key, siteId: target.siteId, slot: target.slot };
}

function updateGlobalConfig(dir, patch, { by = 'tech' } = {}) {
  const cfg = readConfig(dir);
  cfg.global = normalizeGlobalConfig({ ...cfg.global, ...(patch || {}) });
  cfg.version += 1;
  cfg.updatedAt = new Date().toISOString();
  cfg.updatedBy = by;
  writeConfig(dir, cfg);
  return cfg;
}

function bumpDropDirectNonce(dir, siteId, { by = 'tech', slot } = {}) {
  const target = resolveTargetKey(siteId, slot);
  if (!target) {
    throw Object.assign(new Error('无效的子站 ID 或槽位'), { code: 'invalid-request' });
  }
  const cfg = readConfig(dir);
  const rec = cfg.sites[target.key];
  if (!rec) return null;
  rec.dropDirectNonce = (rec.dropDirectNonce || 0) + 1;
  rec.updatedAt = new Date().toISOString();
  rec.updatedBy = by;
  cfg.version += 1;
  cfg.updatedAt = rec.updatedAt;
  cfg.updatedBy = by;
  writeConfig(dir, cfg);
  return rec.dropDirectNonce;
}

function readRuntimeState(dir, siteId, rawSlot) {
  const target = resolveTargetKey(siteId, rawSlot);
  if (!target) return null;
  return readJsonSafe(runtimeStatePathOf(dir, target.siteId, target.slot), null);
}

// Buffered socket reader helper for SOCKS5 / HTTP CONNECT handshakes (never drops trailing bytes).
function createSocketReader(sock) {
  let buf = Buffer.alloc(0);
  let ended = false;
  let failErr = null;
  let waiters = [];

  const flush = () => {
    const list = waiters;
    waiters = [];
    for (const w of list) w();
  };
  const onData = chunk => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    flush();
  };
  const onError = err => {
    failErr = err;
    ended = true;
    flush();
  };
  const onEnd = () => {
    ended = true;
    flush();
  };
  sock.on('data', onData);
  sock.on('error', onError);
  sock.on('close', onEnd);
  sock.on('end', onEnd);

  const waitMore = () => new Promise((resolve, reject) => {
    if (failErr) return reject(failErr);
    if (ended) return reject(new Error('代理连接在握手期间提前断开'));
    waiters.push(() => {
      if (failErr) reject(failErr);
      else if (ended && buf.length === 0) reject(new Error('代理连接在握手期间提前断开'));
      else resolve();
    });
  });

  return {
    async readExact(n) {
      while (buf.length < n) {
        if (ended) throw failErr || new Error('代理握手响应不完整');
        await waitMore();
      }
      const out = buf.subarray(0, n);
      buf = buf.subarray(n);
      return out;
    },
    async readUntil(markerBuf, maxBytes) {
      while (true) {
        const idx = buf.indexOf(markerBuf);
        if (idx >= 0) {
          const out = buf.subarray(0, idx + markerBuf.length);
          buf = buf.subarray(idx + markerBuf.length);
          return out;
        }
        if (buf.length > maxBytes) throw new Error('代理响应头过大');
        if (ended) throw failErr || new Error('代理连接在返回响应头前断开');
        await waitMore();
      }
    },
    detach() {
      sock.off('data', onData);
      sock.off('error', onError);
      sock.off('close', onEnd);
      sock.off('end', onEnd);
      const rest = buf;
      buf = Buffer.alloc(0);
      return rest;
    },
  };
}

function connectRawSocket(host, port, { useTls = false, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const sock = useTls
      ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: true })
      : net.connect({ host, port });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(new Error(`连接超时 (${timeoutMs}ms)`));
    }, timeoutMs);
    const done = err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        sock.destroy();
        reject(err);
      } else {
        sock.setNoDelay(true);
        resolve(sock);
      }
    };
    sock.once(useTls ? 'secureConnect' : 'connect', () => done(null));
    sock.once('error', err => done(err));
  });
}

async function dialHttpProxy(proxy, targetHost, targetPort, timeoutMs = 8000) {
  const started = Date.now();
  const sock = await connectRawSocket(proxy.host, proxy.port, { useTls: proxy.protocol === 'https', timeoutMs });
  const reader = createSocketReader(sock);
  const remain = Math.max(1000, timeoutMs - (Date.now() - started));
  const timer = setTimeout(() => sock.destroy(new Error(`代理 CONNECT 握手超时 (${timeoutMs}ms)`)), remain);
  try {
    const authority = formatHostPort(targetHost, targetPort);
    const lines = [
      `CONNECT ${authority} HTTP/1.1`,
      `Host: ${authority}`,
      'Proxy-Connection: keep-alive',
    ];
    if (proxy.username || proxy.password) {
      const cred = Buffer.from(`${proxy.username || ''}:${proxy.password || ''}`, 'utf8').toString('base64');
      lines.push(`Proxy-Authorization: Basic ${cred}`);
    }
    sock.write(lines.join('\r\n') + '\r\n\r\n');
    const hdrBuf = await reader.readUntil(Buffer.from('\r\n\r\n'), MAX_CONNECT_HEADER_BYTES);
    const statusLine = hdrBuf.toString('latin1').split('\r\n')[0] || '';
    const m = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/i);
    const code = m ? Number(m[1]) : 0;
    if (code !== 200) {
      const reason = code === 407
        ? '代理认证失败 (HTTP 407)'
        : (code === 403 ? '代理拒绝访问 (HTTP 403)' : `代理返回 HTTP ${code || '无效响应'}`);
      throw new Error(reason);
    }
    const headBuf = reader.detach();
    clearTimeout(timer);
    return { socket: sock, headBuf };
  } catch (err) {
    clearTimeout(timer);
    reader.detach();
    sock.destroy();
    throw err;
  }
}

async function dialSocks5Proxy(proxy, targetHost, targetPort, timeoutMs = 8000) {
  const started = Date.now();
  const sock = await connectRawSocket(proxy.host, proxy.port, { useTls: false, timeoutMs });
  const reader = createSocketReader(sock);
  const remain = Math.max(1000, timeoutMs - (Date.now() - started));
  const timer = setTimeout(() => sock.destroy(new Error(`SOCKS5 握手超时 (${timeoutMs}ms)`)), remain);
  try {
    const hasAuth = Boolean(proxy.username || proxy.password);
    sock.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    const sel = await reader.readExact(2);
    if (sel[0] !== 0x05) throw new Error('非标准 SOCKS5 响应');
    if (sel[1] === 0x02) {
      if (!hasAuth) throw new Error('SOCKS5 代理需要账号密码认证');
      const uBuf = Buffer.from(proxy.username || '', 'utf8');
      const pBuf = Buffer.from(proxy.password || '', 'utf8');
      if (uBuf.length > 255 || pBuf.length > 255) throw new Error('SOCKS5 凭据超过 255 字节');
      sock.write(Buffer.concat([Buffer.from([0x01, uBuf.length]), uBuf, Buffer.from([pBuf.length]), pBuf]));
      const authRep = await reader.readExact(2);
      if (authRep[1] !== 0x00) throw new Error('SOCKS5 账号密码认证失败');
    } else if (sel[1] !== 0x00) {
      throw new Error('SOCKS5 代理拒绝认证方式');
    }

    const cleanTarget = stripBrackets(targetHost);
    let addrPart;
    if (net.isIPv4(cleanTarget)) {
      addrPart = Buffer.from([0x01, ...cleanTarget.split('.').map(Number)]);
    } else if (net.isIPv6(cleanTarget)) {
      addrPart = Buffer.concat([Buffer.from([0x04]), parseIpv6ToBytes(cleanTarget)]);
    } else {
      // ATYP=0x03 domain name -> resolves DNS remotely on the residential proxy (zero local DNS leak)
      const dom = Buffer.from(cleanTarget, 'utf8');
      if (dom.length === 0 || dom.length > 255) throw new Error('目标域名无效');
      addrPart = Buffer.concat([Buffer.from([0x03, dom.length]), dom]);
    }
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]));

    const rep = await reader.readExact(4);
    if (rep[0] !== 0x05) throw new Error('SOCKS5 响应版本异常');
    if (rep[1] !== 0x00) {
      throw new Error(SOCKS5_ERR_ZH[rep[1]] || `SOCKS5 连接失败 (code 0x${rep[1].toString(16)})`);
    }
    const atyp = rep[3];
    if (atyp === 0x01) await reader.readExact(4 + 2);
    else if (atyp === 0x04) await reader.readExact(16 + 2);
    else if (atyp === 0x03) {
      const lenB = await reader.readExact(1);
      await reader.readExact(lenB[0] + 2);
    } else {
      throw new Error('SOCKS5 返回未知地址类型');
    }
    const headBuf = reader.detach();
    clearTimeout(timer);
    return { socket: sock, headBuf };
  } catch (err) {
    clearTimeout(timer);
    reader.detach();
    sock.destroy();
    throw err;
  }
}

async function dialViaProxy(proxy, targetHost, targetPort, timeoutMs = 8000) {
  if (proxy.protocol === 'socks5') return dialSocks5Proxy(proxy, targetHost, targetPort, timeoutMs);
  return dialHttpProxy(proxy, targetHost, targetPort, timeoutMs);
}

async function dialDirect(targetHost, targetPort, timeoutMs = 8000, { allowPrivateTargets = false } = {}) {
  const cleanHost = stripBrackets(targetHost);
  if (isBlockedInternalHost(cleanHost, { allowPrivate: allowPrivateTargets })) {
    throw new Error('禁止访问内网或受限目标地址');
  }
  let dialHost = cleanHost;
  if (!net.isIP(cleanHost) && !allowPrivateTargets) {
    const addrs = await dns.promises.lookup(cleanHost, { all: true, verbatim: false });
    if (!addrs.length) throw new Error('DNS 解析失败');
    for (const a of addrs) {
      if (isPrivateOrReservedIp(a.address)) {
        throw new Error('DNS 解析命中内网或受限 IP，已拦截');
      }
    }
    const v4 = addrs.find(a => a.family === 4);
    dialHost = (v4 || addrs[0]).address;
  }
  const socket = await connectRawSocket(dialHost, targetPort, { useTls: false, timeoutMs });
  return { socket, headBuf: Buffer.alloc(0) };
}

function tlsHandshakeOverSocket(socket, servername, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const tSock = tls.connect({
      socket,
      servername: net.isIP(servername) ? undefined : servername,
      rejectUnauthorized: true,
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      tSock.destroy();
      reject(new Error(`TLS 握手超时 (${timeoutMs}ms)`));
    }, timeoutMs);
    tSock.once('secureConnect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(tSock);
    });
    tSock.once('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      tSock.destroy();
      reject(err);
    });
  });
}

async function fetchIpViaTunnel(proxyOrNull, { timeoutMs = 6000, endpoints = IP_ECHO_ENDPOINTS, allowPrivateTargets = false } = {}) {
  for (const ep of endpoints) {
    let rawSock = null;
    let tSock = null;
    try {
      const dialed = proxyOrNull
        ? await dialViaProxy(proxyOrNull, ep.host, ep.port, timeoutMs)
        : await dialDirect(ep.host, ep.port, timeoutMs, { allowPrivateTargets });
      rawSock = dialed.socket;
      const isPlain = ep.plain === true || ep.port === 80;
      tSock = isPlain ? rawSock : await tlsHandshakeOverSocket(rawSock, ep.host, timeoutMs);
      const body = await new Promise((resolve, reject) => {
        let data = '';
        const timer = setTimeout(() => { tSock.destroy(); reject(new Error('timeout')); }, timeoutMs);
        tSock.on('data', chunk => {
          data += chunk.toString('utf8');
          if (data.length > 4096) { clearTimeout(timer); tSock.destroy(); resolve(data); }
        });
        tSock.on('end', () => { clearTimeout(timer); resolve(data); });
        tSock.on('error', err => { clearTimeout(timer); reject(err); });
        tSock.write(`GET ${ep.path} HTTP/1.1\r\nHost: ${ep.host}\r\nUser-Agent: wa-scrm-probe/1.0\r\nConnection: close\r\n\r\n`);
      });
      const idx = body.indexOf('\r\n\r\n');
      const statusLine = idx >= 0 ? body.slice(0, body.indexOf('\r\n')) : '';
      if (!/^HTTP\/\d\.\d\s+200\b/.test(statusLine)) continue;
      let payload = idx >= 0 ? body.slice(idx + 4).trim() : '';
      if (/transfer-encoding:\s*chunked/i.test(body.slice(0, idx))) {
        const lines = payload.split('\r\n');
        payload = lines.length >= 2 ? lines[1].trim() : payload;
      }
      const candidate = payload.split(/\s+/)[0].trim();
      if (net.isIP(candidate)) return candidate;
    } catch {
      // try next echo endpoint
    } finally {
      try { tSock?.destroy(); } catch {}
      try { rawSock?.destroy(); } catch {}
    }
  }
  return null;
}

async function probeTarget(proxyOrNull, {
  probeHost = DEFAULT_GLOBAL.probeHost,
  probePort = DEFAULT_GLOBAL.probePort,
  timeoutMs = DEFAULT_GLOBAL.probeTimeoutMs,
  plainProbe = false,
  checkIp = false,
  ipEndpoints = IP_ECHO_ENDPOINTS,
  allowPrivateTargets = false,
} = {}) {
  const t0 = Date.now();
  let rawSock = null;
  let tSock = null;
  try {
    const dialed = proxyOrNull
      ? await dialViaProxy(proxyOrNull, probeHost, probePort, timeoutMs)
      : await dialDirect(probeHost, probePort, timeoutMs, { allowPrivateTargets });
    rawSock = dialed.socket;
    if (!plainProbe && probePort === 443) {
      tSock = await tlsHandshakeOverSocket(rawSock, probeHost, Math.max(1500, timeoutMs - (Date.now() - t0)));
    }
    const latencyMs = Math.max(1, Date.now() - t0);
    try { tSock?.destroy(); } catch {}
    try { rawSock?.destroy(); } catch {}
    rawSock = null;
    tSock = null;
    let egressIp = null;
    if (checkIp) {
      egressIp = await fetchIpViaTunnel(proxyOrNull, { timeoutMs: Math.min(timeoutMs, 6000), endpoints: ipEndpoints, allowPrivateTargets });
    }
    return { ok: true, whatsappReachable: true, latencyMs, egressIp, error: null };
  } catch (err) {
    return {
      ok: false,
      whatsappReachable: false,
      latencyMs: Math.max(1, Date.now() - t0),
      egressIp: null,
      error: sanitizeErrorText(err?.message || err?.code || '连接失败'),
    };
  } finally {
    try { tSock?.destroy(); } catch {}
    try { rawSock?.destroy(); } catch {}
  }
}

function parseAuthority(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (s.startsWith('[')) {
    const closeIdx = s.indexOf(']');
    if (closeIdx < 0) return null;
    const host = s.slice(1, closeIdx);
    const portStr = s.slice(closeIdx + 1);
    const port = portStr.startsWith(':') ? Number(portStr.slice(1)) : 443;
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port };
  }
  const idx = s.lastIndexOf(':');
  if (idx <= 0) return { host: s, port: 443 };
  const host = s.slice(0, idx);
  const port = Number(s.slice(idx + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

/**
 * Per-site smart local egress proxy (runs inside wa-scrm-site-<id> on private Docker network wa-scrm).
 * Speaks standard HTTP CONNECT + plain HTTP proxy on loopback/private port (no auth required inside container net),
 * tunnels to HTTP/HTTPS/SOCKS5 (with or without user:pass) static residential proxy,
 * fails over inline & automatically to datacenter direct IP when residential proxy fails,
 * and auto-recovers with hysteresis once healthy probes resume.
 */
function createSiteEgressRelay({
  dir,
  siteId,
  slot = openwaSlots.PRIMARY_SLOT,
  host = '0.0.0.0',
  port = DEFAULT_RELAY_PORT,
  reloadIntervalMs = 2000,
  allowPrivateTargets = false,
  plainProbe = false,
  ipEndpoints = IP_ECHO_ENDPOINTS,
  disableTimers = false,
  onLog = msg => console.log(msg),
}) {
  const normSlot = openwaSlots.normalizeSlot(slot) || openwaSlots.PRIMARY_SLOT;
  const proxyKey = openwaSlots.makeProxyKey(siteId, normSlot) || siteId;
  const startedAt = new Date().toISOString();
  const proxySockets = new Set();
  const directSockets = new Set();
  const events = [];
  const counters = {
    proxyOk: 0,
    proxyFail: 0,
    directOk: 0,
    directFail: 0,
    inlineFallbacks: 0,
    failovers: 0,
    recoveries: 0,
  };

  let closed = false;
  let probing = false;
  let lastConfigMtime = -1;
  let lastConfigSig = '';
  let lastDropNonce = 0;
  let globalCfg = { ...DEFAULT_GLOBAL };
  let siteCfg = null;

  let activeMode = 'direct'; // 'direct' | 'proxy' | 'fallback_direct'
  let healthy = null;
  let lastProbeAt = null;
  let lastOkAt = null;
  let lastFailAt = null;
  let lastLatencyMs = null;
  let lastError = null;
  let consecutiveFailures = 0;
  let consecutiveSuccesses = 0;
  let fallbackSince = null;
  let egressIp = null;
  let egressIpCheckedAt = null;
  let persistTimer = null;
  let probeTimer = null;
  let reloadTimer = null;
  let listeningPort = port;

  function pushEvent(kind, extra = {}) {
    events.unshift({
      at: new Date().toISOString(),
      kind,
      ...extra,
    });
    if (events.length > MAX_EVENTS) events.length = MAX_EVENTS;
  }

  function snapshot() {
    return {
      siteId,
      slot: normSlot,
      proxyKey,
      relayPort: listeningPort,
      pid: process.pid,
      startedAt,
      updatedAt: new Date().toISOString(),
      configured: Boolean(siteCfg),
      enabled: Boolean(siteCfg?.enabled),
      forceDirect: Boolean(siteCfg?.forceDirect),
      activeMode,
      protocol: siteCfg?.protocol || null,
      upstreamHost: siteCfg?.host || null,
      upstreamPort: siteCfg?.port || null,
      hasPassword: Boolean(siteCfg?.password),
      failoverToDirect: siteCfg ? siteCfg.failoverToDirect !== false : true,
      autoRecover: siteCfg ? siteCfg.autoRecover !== false : true,
      dropDirectOnRecover: Boolean(siteCfg?.dropDirectOnRecover),
      healthy,
      lastProbeAt,
      lastOkAt,
      lastFailAt,
      lastLatencyMs,
      lastError,
      consecutiveFailures,
      consecutiveSuccesses,
      fallbackSince,
      egressIp,
      egressIpCheckedAt,
      activeProxyTunnels: proxySockets.size,
      activeDirectTunnels: directSockets.size,
      counters: { ...counters },
      events: events.slice(0, MAX_EVENTS),
    };
  }

  function persistNow() {
    if (!dir || closed) return;
    try {
      atomicWriteJson(runtimeStatePathOf(dir, siteId, normSlot), snapshot(), 0o600);
    } catch {}
  }

  function schedulePersist() {
    if (persistTimer || closed) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      persistNow();
    }, 300);
    persistTimer.unref();
  }

  function dropDirectTunnels(reason = 'manual') {
    const count = directSockets.size;
    for (const s of [...directSockets]) {
      try { s.destroy(); } catch {}
    }
    directSockets.clear();
    if (count > 0) {
      pushEvent('drop_direct_tunnels', { count, reason: sanitizeErrorText(reason) });
      onLog(`egress proxy site=${siteId} dropped_direct_tunnels=${count} reason=${reason}`);
    }
    return count;
  }

  function dropProxyTunnels() {
    for (const s of [...proxySockets]) {
      try { s.destroy(); } catch {}
    }
    proxySockets.clear();
  }

  function endpointSig(rec) {
    if (!rec) return '';
    return `${rec.protocol}://${rec.username}:${rec.password}@${rec.host}:${rec.port}`;
  }

  function scheduleNextProbe(delayMs) {
    if (disableTimers || closed) return;
    if (probeTimer) clearTimeout(probeTimer);
    const ms = delayMs !== undefined ? delayMs : (globalCfg.probeIntervalSec * 1000);
    probeTimer = setTimeout(() => {
      probeTimer = null;
      runProbe().catch(() => {}).finally(() => {
        if (!closed && siteCfg?.enabled && !siteCfg?.forceDirect) {
          scheduleNextProbe();
        }
      });
    }, Math.max(200, ms));
    probeTimer.unref();
  }

  function reloadConfig({ force = false } = {}) {
    if (!dir || closed) return false;
    const fp = configPathOf(dir);
    let mtime = 0;
    try { mtime = fs.statSync(fp).mtimeMs; } catch { mtime = 0; }
    if (!force && mtime === lastConfigMtime) return false;
    lastConfigMtime = mtime;

    const full = readConfig(dir);
    const prevInterval = globalCfg.probeIntervalSec;
    globalCfg = full.global;
    const next = full.sites[proxyKey] || null;
    const prevSig = lastConfigSig;
    const nextSig = endpointSig(next);
    const prevMode = activeMode;
    const prevEnabled = Boolean(siteCfg?.enabled);
    const prevForceDirect = Boolean(siteCfg?.forceDirect);
    siteCfg = next;
    lastConfigSig = nextSig;

    if (next && next.dropDirectNonce > lastDropNonce) {
      const hadPrev = lastDropNonce > 0 || prevMode !== 'direct';
      lastDropNonce = next.dropDirectNonce;
      if (hadPrev) dropDirectTunnels('tech-apply');
    } else if (!next) {
      lastDropNonce = 0;
    }

    if (!next || !next.enabled || next.forceDirect) {
      activeMode = 'direct';
      healthy = null;
      consecutiveFailures = 0;
      consecutiveSuccesses = 0;
      fallbackSince = null;
      if (probeTimer) { clearTimeout(probeTimer); probeTimer = null; }
      if (prevMode === 'proxy' || (prevEnabled && (!next || !next.enabled)) || (!prevForceDirect && next?.forceDirect)) {
        const reason = !next ? 'cleared' : (!next.enabled ? 'disabled' : 'force-direct');
        pushEvent('mode_direct', { from: prevMode, to: 'direct', reason });
        onLog(`egress proxy site=${siteId} mode=direct reason=${reason}`);
        dropProxyTunnels();
      }
      persistNow();
      return true;
    }

    const endpointChanged = prevSig !== nextSig;
    const newlyEnabled = !prevEnabled || prevForceDirect;
    if (endpointChanged || newlyEnabled) {
      activeMode = 'proxy';
      healthy = null;
      lastError = null;
      consecutiveFailures = 0;
      consecutiveSuccesses = 0;
      fallbackSince = null;
      egressIp = null;
      egressIpCheckedAt = null;
      pushEvent('config_applied', {
        from: prevMode,
        to: 'proxy',
        reason: `${next.protocol}://${formatHostPort(next.host, next.port)}`,
      });
      onLog(`egress proxy site=${siteId} mode=proxy upstream=${next.protocol}://${formatHostPort(next.host, next.port)}`);
      if (endpointChanged && prevSig) dropProxyTunnels();
      scheduleNextProbe(150);
    } else if (prevInterval !== globalCfg.probeIntervalSec) {
      scheduleNextProbe();
    }
    persistNow();
    return true;
  }

  function recordProxySuccess(latencyMs = null, nextIp = null) {
    const nowIso = new Date().toISOString();
    lastOkAt = nowIso;
    if (latencyMs != null) lastLatencyMs = latencyMs;
    if (nextIp) {
      egressIp = nextIp;
      egressIpCheckedAt = nowIso;
    }
    healthy = true;
    lastError = null;
    consecutiveFailures = 0;
    consecutiveSuccesses += 1;

    if (activeMode === 'fallback_direct' && siteCfg?.enabled && !siteCfg?.forceDirect && siteCfg.autoRecover !== false) {
      if (consecutiveSuccesses >= globalCfg.recoverThreshold) {
        const prev = activeMode;
        activeMode = 'proxy';
        fallbackSince = null;
        counters.recoveries += 1;
        pushEvent('recovered_to_proxy', {
          from: prev,
          to: 'proxy',
          reason: `连续 ${consecutiveSuccesses} 次探测正常，自动恢复静态住宅 IP`,
          egressIp: egressIp || null,
          latencyMs: latencyMs ?? null,
        });
        onLog(`egress proxy site=${siteId} recovered from=fallback_direct to=proxy ip=${egressIp || '-'} latencyMs=${latencyMs ?? '-'}`);
        if (siteCfg.dropDirectOnRecover) {
          dropDirectTunnels('auto-recover');
        }
        persistNow();
        return;
      }
    }
    schedulePersist();
  }

  function recordProxyFailure(errMsg, source = 'probe') {
    const nowIso = new Date().toISOString();
    const clean = sanitizeErrorText(errMsg);
    lastFailAt = nowIso;
    lastError = clean;
    healthy = false;
    consecutiveSuccesses = 0;
    consecutiveFailures += 1;

    if (activeMode === 'proxy' && siteCfg?.enabled && !siteCfg?.forceDirect && siteCfg.failoverToDirect !== false) {
      if (consecutiveFailures >= globalCfg.failThreshold) {
        activeMode = 'fallback_direct';
        fallbackSince = nowIso;
        counters.failovers += 1;
        pushEvent('failover_to_direct', {
          from: 'proxy',
          to: 'fallback_direct',
          reason: `${source === 'live' ? '实时连接' : '健康探测'}连续失败 ${consecutiveFailures} 次：${clean}`,
        });
        onLog(`egress proxy site=${siteId} failover from=proxy to=fallback_direct failures=${consecutiveFailures} source=${source} error="${clean}"`);
        persistNow();
        return;
      }
    }
    schedulePersist();
  }

  async function runProbe({ forceIpCheck = false } = {}) {
    if (closed || probing || !siteCfg?.enabled || siteCfg?.forceDirect) return null;
    probing = true;
    const targetCfg = { ...siteCfg };
    const nowMs = Date.now();
    const lastIpMs = egressIpCheckedAt ? Date.parse(egressIpCheckedAt) : 0;
    const wantIp = forceIpCheck || !egressIp || (activeMode === 'fallback_direct' && consecutiveSuccesses + 1 >= globalCfg.recoverThreshold) || (nowMs - lastIpMs >= globalCfg.ipCheckIntervalSec * 1000);
    try {
      const res = await probeTarget(targetCfg, {
        probeHost: globalCfg.probeHost,
        probePort: globalCfg.probePort,
        timeoutMs: globalCfg.probeTimeoutMs,
        plainProbe,
        checkIp: wantIp,
        ipEndpoints,
        allowPrivateTargets,
      });
      // Ignore stale result if config changed mid-probe
      if (endpointSig(siteCfg) !== endpointSig(targetCfg) || !siteCfg?.enabled || siteCfg?.forceDirect) {
        return res;
      }
      lastProbeAt = new Date().toISOString();
      if (res.ok) {
        recordProxySuccess(res.latencyMs, res.egressIp);
      } else {
        recordProxyFailure(res.error, 'probe');
      }
      persistNow();
      return res;
    } finally {
      probing = false;
    }
  }

  function trackPair(a, b, set) {
    set.add(a);
    set.add(b);
    const cleanup = () => {
      set.delete(a);
      set.delete(b);
    };
    a.once('close', () => { cleanup(); try { b.destroy(); } catch {} });
    b.once('close', () => { cleanup(); try { a.destroy(); } catch {} });
    a.on('error', () => { cleanup(); try { b.destroy(); } catch {} });
    b.on('error', () => { cleanup(); try { a.destroy(); } catch {} });
  }

  async function openOutbound(targetHost, targetPort) {
    const cleanHost = stripBrackets(targetHost);
    if (isBlockedInternalHost(cleanHost, { allowPrivate: allowPrivateTargets })) {
      throw Object.assign(new Error('禁止代理访问内网或受限地址'), { statusCode: 403 });
    }
    const timeoutMs = globalCfg.probeTimeoutMs;
    const useProxy = Boolean(siteCfg?.enabled && !siteCfg?.forceDirect && activeMode === 'proxy');
    if (useProxy) {
      const snapCfg = { ...siteCfg };
      try {
        const t0 = Date.now();
        const dialed = await dialViaProxy(snapCfg, cleanHost, targetPort, timeoutMs);
        counters.proxyOk += 1;
        recordProxySuccess(Math.max(1, Date.now() - t0), null);
        return { ...dialed, via: 'proxy' };
      } catch (err) {
        counters.proxyFail += 1;
        recordProxyFailure(err?.message || err?.code || '代理连接失败', 'live');
        if (snapCfg.failoverToDirect === false) {
          throw Object.assign(new Error(`静态住宅代理不可用（已关闭自动退回）：${sanitizeErrorText(err?.message)}`), { statusCode: 502 });
        }
        // Inline instant failover to datacenter direct IP for this live request
        counters.inlineFallbacks += 1;
        schedulePersist();
        try {
          const direct = await dialDirect(cleanHost, targetPort, timeoutMs, { allowPrivateTargets });
          counters.directOk += 1;
          return { ...direct, via: 'direct' };
        } catch (dErr) {
          counters.directFail += 1;
          throw Object.assign(dErr, { statusCode: 502 });
        }
      }
    }
    try {
      const direct = await dialDirect(cleanHost, targetPort, timeoutMs, { allowPrivateTargets });
      counters.directOk += 1;
      schedulePersist();
      return { ...direct, via: 'direct' };
    } catch (dErr) {
      counters.directFail += 1;
      schedulePersist();
      throw Object.assign(dErr, { statusCode: 502 });
    }
  }

  const server = http.createServer(async (req, res) => {
    // Plain HTTP proxy forwarding (e.g. GET http://example.com/path HTTP/1.1)
    let targetUrl;
    try { targetUrl = new URL(req.url || ''); } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Bad proxy request');
    }
    if (targetUrl.protocol !== 'http:') {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Only http:// or CONNECT supported');
    }
    const targetHost = stripBrackets(targetUrl.hostname);
    const targetPort = targetUrl.port ? Number(targetUrl.port) : 80;
    try {
      const { socket: upSock, via } = await openOutbound(targetHost, targetPort);
      const bucket = via === 'proxy' ? proxySockets : directSockets;
      bucket.add(upSock);
      upSock.once('close', () => bucket.delete(upSock));

      const fwdHeaders = { ...req.headers };
      delete fwdHeaders['proxy-connection'];
      delete fwdHeaders['proxy-authorization'];
      fwdHeaders.host = targetUrl.host;
      fwdHeaders.connection = 'close';

      const pathAndQuery = `${targetUrl.pathname || '/'}${targetUrl.search || ''}`;
      let rawHead = `${req.method} ${pathAndQuery} HTTP/1.1\r\n`;
      for (const [k, v] of Object.entries(fwdHeaders)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) { for (const vv of v) rawHead += `${k}: ${vv}\r\n`; }
        else rawHead += `${k}: ${v}\r\n`;
      }
      rawHead += '\r\n';
      upSock.write(rawHead);
      req.pipe(upSock);
      const clientSock = res.socket;
      if (clientSock && !clientSock.destroyed) {
        trackPair(clientSock, upSock, bucket);
        upSock.pipe(clientSock);
      } else {
        upSock.destroy();
      }
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(err?.statusCode || 502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(sanitizeErrorText(err?.message));
      }
    }
  });

  server.on('connect', async (req, clientSock, clientHead) => {
    clientSock.on('error', () => {});
    const target = parseAuthority(req.url);
    if (!target) {
      clientSock.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    try {
      const { socket: upSock, headBuf, via } = await openOutbound(target.host, target.port);
      if (clientSock.destroyed) {
        upSock.destroy();
        return;
      }
      const bucket = via === 'proxy' ? proxySockets : directSockets;
      trackPair(clientSock, upSock, bucket);
      clientSock.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: wa-scrm-egress/1.0\r\n\r\n');
      if (headBuf && headBuf.length > 0) clientSock.write(headBuf);
      if (clientHead && clientHead.length > 0) upSock.write(clientHead);
      upSock.pipe(clientSock);
      clientSock.pipe(upSock);
    } catch (err) {
      const code = err?.statusCode === 403 ? 403 : 502;
      const phrase = code === 403 ? 'Forbidden' : 'Bad Gateway';
      if (!clientSock.destroyed) {
        clientSock.end(`HTTP/1.1 ${code} ${phrase}\r\nConnection: close\r\n\r\n`);
      }
    }
  });

  server.on('clientError', (_err, sock) => {
    try { sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch {}
  });

  reloadConfig({ force: true });
  if (!disableTimers && reloadIntervalMs > 0) {
    reloadTimer = setInterval(() => { try { reloadConfig(); } catch {} }, reloadIntervalMs);
    reloadTimer.unref();
  }

  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      listeningPort = server.address()?.port || port;
      persistNow();
      onLog(`egress proxy listening site=${siteId} slot=${normSlot} host=${host} port=${listeningPort} mode=${activeMode}`);
      resolve(listeningPort);
    });
  });

  function close() {
    if (closed) return Promise.resolve();
    closed = true;
    if (reloadTimer) { clearInterval(reloadTimer); reloadTimer = null; }
    if (probeTimer) { clearTimeout(probeTimer); probeTimer = null; }
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
    for (const s of [...proxySockets, ...directSockets]) {
      try { s.destroy(); } catch {}
    }
    proxySockets.clear();
    directSockets.clear();
    return new Promise(resolve => server.close(() => resolve()));
  }

  return {
    server,
    ready,
    get port() { return listeningPort; },
    snapshot,
    reloadConfig,
    runProbe,
    dropDirectTunnels,
    close,
  };
}

/**
 * Dynamic multi-slot egress relay manager for one sub-site container:
 * - Slot '1' always listens on basePort (default 18080) for 100% legacy compatibility.
 * - Extra slots 's2'..'s8' automatically start/stop on basePort + (slotNum - 1) whenever their
 *   openwa-<siteId>-s<N>.env or openwa-proxies.json key appears/disappears (zero sub-site restart).
 */
function createMultiSlotEgressRelay({
  dir,
  siteId,
  host = '0.0.0.0',
  basePort = DEFAULT_RELAY_PORT,
  syncIntervalMs = 2000,
  disableTimers = false,
  onLog = msg => console.log(msg),
  ...relayOpts
}) {
  const relays = new Map();
  let closed = false;
  let syncTimer = null;

  function desiredExtraSlots() {
    const out = new Set();
    if (!dir) return out;
    for (const s of openwaSlots.discoverSlotEnvFiles(dir, siteId)) {
      if (!openwaSlots.isPrimarySlot(s)) out.add(s);
    }
    const cfg = readConfig(dir);
    const prefix = `${siteId}:`;
    for (const key of Object.keys(cfg.sites || {})) {
      if (!key.startsWith(prefix)) continue;
      const slot = openwaSlots.normalizeSlot(key.slice(prefix.length));
      if (slot && !openwaSlots.isPrimarySlot(slot)) out.add(slot);
    }
    return out;
  }

  function startSlotRelay(slot) {
    if (closed || relays.has(slot)) return relays.get(slot) || null;
    const port = relayPortForSlot(slot, basePort);
    const relay = createSiteEgressRelay({
      dir,
      siteId,
      slot,
      host,
      port,
      disableTimers,
      onLog,
      ...relayOpts,
    });
    relay.ready.catch(err => onLog(`egress proxy failed site=${siteId} slot=${slot} port=${port} error=${err?.code || err?.message}`));
    relays.set(slot, relay);
    return relay;
  }

  function reconcile() {
    if (closed) return;
    const wanted = desiredExtraSlots();
    for (const slot of [...wanted].sort(openwaSlots.compareSlots)) {
      if (!relays.has(slot)) startSlotRelay(slot);
    }
    for (const [slot, relay] of [...relays.entries()]) {
      if (openwaSlots.isPrimarySlot(slot)) continue;
      if (!wanted.has(slot)) {
        relays.delete(slot);
        relay.close().catch(() => {});
        try { fs.rmSync(runtimeStatePathOf(dir, siteId, slot), { force: true }); } catch {}
        onLog(`egress proxy stopped site=${siteId} slot=${slot}`);
      }
    }
  }

  const primary = startSlotRelay(openwaSlots.PRIMARY_SLOT);
  reconcile();
  if (!disableTimers && syncIntervalMs > 0) {
    syncTimer = setInterval(() => { try { reconcile(); } catch {} }, syncIntervalMs);
    syncTimer.unref();
  }

  return {
    ready: primary.ready,
    relays,
    reconcile,
    snapshotAll: () => Object.fromEntries([...relays.entries()].map(([s, r]) => [s, r.snapshot()])),
    close: async () => {
      if (closed) return;
      closed = true;
      if (syncTimer) { clearInterval(syncTimer); syncTimer = null; }
      const closing = [...relays.values()].map(r => r.close().catch(() => {}));
      relays.clear();
      await Promise.all(closing);
    },
  };
}

// ---- OpenWA per-site / per-slot env & admin key helpers (never log key contents!) ----

function parseSimpleEnvFile(filePath) {
  const out = {};
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const eq = t.indexOf('=');
      if (eq <= 0) continue;
      const k = t.slice(0, eq).trim();
      let v = t.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      out[k] = v;
    }
  } catch {}
  return out;
}

function readSiteOpenwaCreds(dir, siteId, rawSlot = openwaSlots.PRIMARY_SLOT) {
  const target = resolveTargetKey(siteId, rawSlot);
  if (!dir || !target) {
    return { baseUrl: '', apiKey: '', adminKey: '', slot: openwaSlots.PRIMARY_SLOT };
  }
  const n = openwaSlots.slotNames(target.siteId, target.slot);
  const env = parseSimpleEnvFile(path.join(dir, n.settings));
  const baseUrl = String(env.OPENWA_BASE_URL || '').replace(/\/+$/, '');
  const apiKey = String(env.OPENWA_API_KEY || '').trim();
  let adminKey = String(env.OPENWA_ADMIN_KEY || '').trim();
  if (!adminKey) {
    try {
      const fp = adminKeyPathOf(dir, target.siteId, target.slot);
      const st = fs.lstatSync(fp, { throwIfNoEntry: false });
      if (st?.isFile() && st.size <= 512) {
        adminKey = fs.readFileSync(fp, 'utf8').trim();
      }
    } catch {}
  }
  return { baseUrl, apiKey, adminKey, slot: target.slot };
}

async function openwaJson(fetchImpl, baseUrl, key, method, pathname, body, timeoutMs = 12000) {
  try {
    const res = await fetchImpl(baseUrl + pathname, {
      method,
      headers: {
        'X-API-Key': key,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, body: parsed };
  } catch (err) {
    return { status: 0, body: null, error: sanitizeErrorText(err?.message || err?.code || 'unreachable') };
  }
}

async function inspectOpenwaSiteProxy({ dir, siteId, slot = openwaSlots.PRIMARY_SLOT, relayPort = DEFAULT_RELAY_PORT, exactRelayPort = null, fetchImpl = fetch, timeoutMs = 5000 }) {
  const target = resolveTargetKey(siteId, slot) || { siteId, slot: openwaSlots.PRIMARY_SLOT };
  const effectivePort = exactRelayPort !== null ? Number(exactRelayPort) : relayPortForSlot(target.slot, relayPort);
  const creds = readSiteOpenwaCreds(dir, target.siteId, target.slot);
  const expectedHost = `wa-scrm-site-${target.siteId}:${effectivePort}`;
  if (!creds.baseUrl || (!creds.apiKey && !creds.adminKey)) {
    return { configured: false, reachable: false, hasAdminKey: Boolean(creds.adminKey), expectedHost, slot: target.slot, relayPort: effectivePort, sessions: [] };
  }
  const listKey = creds.adminKey || creds.apiKey;
  const listRes = await openwaJson(fetchImpl, creds.baseUrl, listKey, 'GET', '/api/sessions', undefined, timeoutMs);
  if (listRes.status !== 200 || !Array.isArray(listRes.body)) {
    return {
      configured: true,
      reachable: false,
      hasAdminKey: Boolean(creds.adminKey),
      expectedHost,
      slot: target.slot,
      relayPort: effectivePort,
      error: listRes.error || `HTTP ${listRes.status}`,
      sessions: [],
    };
  }
  const sessions = [];
  for (const s of listRes.body) {
    const sid = String(s?.id || '');
    if (!sid) continue;
    const status = String(s?.status || 'unknown').toLowerCase();
    const active = ACTIVE_OPENWA_STATUSES.has(status);
    let proxyEnabled = null;
    let proxyHost = null;
    let proxyType = null;
    if (creds.adminKey) {
      const pr = await openwaJson(fetchImpl, creds.baseUrl, creds.adminKey, 'GET', `/api/sessions/${encodeURIComponent(sid)}/proxy`, undefined, timeoutMs);
      if (pr.status === 200 && pr.body && typeof pr.body === 'object') {
        proxyEnabled = Boolean(pr.body.enabled);
        proxyHost = pr.body.proxyHost || null;
        proxyType = pr.body.proxyType || null;
      }
    }
    sessions.push({
      idPrefix: sid.slice(0, 8),
      status,
      active,
      proxyEnabled,
      proxyType,
      proxyHost,
      boundToRelay: Boolean(proxyEnabled && proxyHost === expectedHost),
    });
  }
  return {
    configured: true,
    reachable: true,
    hasAdminKey: Boolean(creds.adminKey),
    expectedHost,
    slot: target.slot,
    relayPort: effectivePort,
    sessions,
  };
}

/**
 * Binds (or clears) OpenWA per-session proxyUrl to point at the slot's internal egress relay.
 * Credentials of the real static residential proxy are NEVER sent to OpenWA.
 * When reconnectActive=true, ONLY currently active sessions are stopped and restarted
 * (disconnected / reconnect / qr_ready / stopped sessions are NEVER auto-started!).
 */
async function syncOpenwaSiteProxy({
  dir,
  siteId,
  slot = openwaSlots.PRIMARY_SLOT,
  bindRelay,
  reconnectActive = false,
  relayPort = DEFAULT_RELAY_PORT,
  exactRelayPort = null,
  fetchImpl = fetch,
  waitMs = 800,
}) {
  const target = resolveTargetKey(siteId, slot) || { siteId, slot: openwaSlots.PRIMARY_SLOT };
  const effectivePort = exactRelayPort !== null ? Number(exactRelayPort) : relayPortForSlot(target.slot, relayPort);
  const creds = readSiteOpenwaCreds(dir, target.siteId, target.slot);
  const desiredUrl = bindRelay ? relayUrlForSite(target.siteId, effectivePort) : null;
  const expectedHost = `wa-scrm-site-${target.siteId}:${effectivePort}`;
  const adminKeyName = openwaSlots.slotNames(target.siteId, target.slot)?.adminKey || `openwa-${target.siteId}.admin.key`;
  if (!creds.baseUrl) {
    return { ok: false, error: '该容器槽位尚未配置 OpenWA 连接信息', hasAdminKey: false, reachable: false, sessions: [] };
  }
  if (!creds.adminKey) {
    return {
      ok: false,
      error: `缺少 OpenWA 管理密钥 (${adminKeyName})，配置已保存但无法自动绑定 OpenWA 会话`,
      hasAdminKey: false,
      reachable: false,
      sessions: [],
    };
  }
  const listRes = await openwaJson(fetchImpl, creds.baseUrl, creds.adminKey, 'GET', '/api/sessions', undefined, 10000);
  if (listRes.status !== 200 || !Array.isArray(listRes.body)) {
    return {
      ok: false,
      error: `无法读取 OpenWA 会话列表（${listRes.error || 'HTTP ' + listRes.status}）`,
      hasAdminKey: true,
      reachable: false,
      sessions: [],
    };
  }
  const results = [];
  let updatedCount = 0;
  let restartedCount = 0;
  let skippedInactive = 0;
  let failedCount = 0;

  for (const s of listRes.body) {
    const sid = String(s?.id || '');
    if (!sid) continue;
    const status = String(s?.status || 'unknown').toLowerCase();
    const active = ACTIVE_OPENWA_STATUSES.has(status);
    const cur = await openwaJson(fetchImpl, creds.baseUrl, creds.adminKey, 'GET', `/api/sessions/${encodeURIComponent(sid)}/proxy`, undefined, 8000);
    const curEnabled = Boolean(cur.status === 200 && cur.body?.enabled);
    const curHost = cur.status === 200 ? (cur.body?.proxyHost || null) : null;
    const alreadyMatched = bindRelay ? (curEnabled && curHost === expectedHost) : !curEnabled;

    const item = {
      idPrefix: sid.slice(0, 8),
      status,
      active,
      alreadyMatched,
      updated: false,
      restarted: false,
      boundToRelay: curEnabled && curHost === expectedHost,
      error: null,
    };

    if (!alreadyMatched) {
      const patched = await openwaJson(
        fetchImpl,
        creds.baseUrl,
        creds.adminKey,
        'PATCH',
        `/api/sessions/${encodeURIComponent(sid)}/proxy`,
        { proxyUrl: desiredUrl },
        10000
      );
      if (patched.status === 200) {
        item.updated = true;
        item.boundToRelay = Boolean(bindRelay);
        updatedCount += 1;
      } else {
        item.error = `PATCH /proxy 失败 (${patched.error || 'HTTP ' + patched.status})`;
        failedCount += 1;
        results.push(item);
        continue;
      }
    }

    if (reconnectActive) {
      if (!active) {
        skippedInactive += 1;
      } else {
        const stopRes = await openwaJson(fetchImpl, creds.baseUrl, creds.adminKey, 'POST', `/api/sessions/${encodeURIComponent(sid)}/stop`, undefined, 30000);
        if (stopRes.status !== 200 && stopRes.status !== 204 && stopRes.status !== 409) {
          item.error = `停止会话失败 (${stopRes.error || 'HTTP ' + stopRes.status})`;
          failedCount += 1;
        } else {
          if (waitMs > 0) await new Promise(r => setTimeout(r, waitMs));
          const startRes = await openwaJson(fetchImpl, creds.baseUrl, creds.adminKey, 'POST', `/api/sessions/${encodeURIComponent(sid)}/start`, undefined, 30000);
          if (startRes.status === 200 || startRes.status === 201 || startRes.status === 202) {
            item.restarted = true;
            restartedCount += 1;
          } else {
            item.error = `重启会话失败 (${startRes.error || 'HTTP ' + startRes.status})`;
            failedCount += 1;
          }
        }
      }
    }
    results.push(item);
  }

  return {
    ok: failedCount === 0,
    hasAdminKey: true,
    reachable: true,
    desiredHost: bindRelay ? expectedHost : null,
    slot: target.slot,
    relayPort: effectivePort,
    updatedCount,
    restartedCount,
    skippedInactive,
    failedCount,
    sessions: results,
  };
}

/**
 * Called by openwa-link.cjs right after creating a brand-new session so newly scanned WA accounts
 * automatically inherit that container slot's static residential proxy relay before QR launch.
 */
async function bindNewSessionIfEnabled({ dir, siteId, slot = openwaSlots.PRIMARY_SLOT, sessionId, relayPort = DEFAULT_RELAY_PORT, exactRelayPort = null, fetchImpl = fetch }) {
  const target = resolveTargetKey(siteId, slot);
  if (!dir || !target || !sessionId) return { bound: false };
  const cfg = readConfig(dir);
  const rec = cfg.sites[target.key];
  if (!rec || !rec.enabled) return { bound: false };
  const creds = readSiteOpenwaCreds(dir, target.siteId, target.slot);
  if (!creds.baseUrl || !creds.adminKey) return { bound: false, reason: 'no-admin-key' };
  const effectivePort = exactRelayPort !== null ? Number(exactRelayPort) : relayPortForSlot(target.slot, relayPort);
  const desired = relayUrlForSite(target.siteId, effectivePort);
  const res = await openwaJson(
    fetchImpl,
    creds.baseUrl,
    creds.adminKey,
    'PATCH',
    `/api/sessions/${encodeURIComponent(sessionId)}/proxy`,
    { proxyUrl: desired },
    8000
  );
  return { bound: res.status === 200, status: res.status, slot: target.slot, relayPort: effectivePort };
}

// Cached datacenter baseline IP lookup (15 min TTL)
let cachedDirectIp = { ip: null, checkedAt: 0 };
async function getDatacenterBaselineIp({ force = false, timeoutMs = 5000 } = {}) {
  const now = Date.now();
  if (!force && cachedDirectIp.ip && now - cachedDirectIp.checkedAt < 15 * 60 * 1000) {
    return { ip: cachedDirectIp.ip, checkedAt: new Date(cachedDirectIp.checkedAt).toISOString(), cached: true };
  }
  const ip = await fetchIpViaTunnel(null, { timeoutMs });
  if (ip) {
    cachedDirectIp = { ip, checkedAt: now };
    return { ip, checkedAt: new Date(now).toISOString(), cached: false };
  }
  return { ip: cachedDirectIp.ip, checkedAt: cachedDirectIp.checkedAt ? new Date(cachedDirectIp.checkedAt).toISOString() : null, cached: Boolean(cachedDirectIp.ip) };
}

function removeSlotProxyArtifacts(dir, siteId, rawSlot) {
  const target = resolveTargetKey(siteId, rawSlot);
  if (!dir || !target) return;
  for (const fp of [adminKeyPathOf(dir, target.siteId, target.slot), runtimeStatePathOf(dir, target.siteId, target.slot)]) {
    try { fs.rmSync(fp, { force: true }); } catch {}
  }
  try {
    const cfg = readConfig(dir);
    if (cfg.sites[target.key]) {
      delete cfg.sites[target.key];
      cfg.version += 1;
      cfg.updatedAt = new Date().toISOString();
      cfg.updatedBy = 'provisioner-remove';
      writeConfig(dir, cfg);
    }
  } catch {}
}

function removeSiteProxyArtifacts(dir, siteId) {
  if (!dir || !SITE_ID_RE.test(String(siteId || ''))) return;
  for (const s of openwaSlots.ALL_SLOTS) {
    for (const fp of [adminKeyPathOf(dir, siteId, s), runtimeStatePathOf(dir, siteId, s)]) {
      try { fs.rmSync(fp, { force: true }); } catch {}
    }
  }
  try {
    const cfg = readConfig(dir);
    let changed = false;
    const prefix = `${siteId}:`;
    for (const key of Object.keys(cfg.sites)) {
      if (key === siteId || key.startsWith(prefix)) {
        delete cfg.sites[key];
        changed = true;
      }
    }
    if (changed) {
      cfg.version += 1;
      cfg.updatedAt = new Date().toISOString();
      cfg.updatedBy = 'provisioner-remove';
      writeConfig(dir, cfg);
    }
  } catch {}
}

module.exports = {
  DEFAULT_GLOBAL,
  DEFAULT_RELAY_PORT,
  VALID_PROTOCOLS,
  ACTIVE_OPENWA_STATUSES,
  sanitizeErrorText,
  isPrivateOrReservedIp,
  isBlockedInternalHost,
  parseProxyString,
  validateUpstreamEndpoint,
  normalizeGlobalConfig,
  resolveTargetKey,
  configPathOf,
  runtimeStatePathOf,
  adminKeyPathOf,
  relayPortForSlot,
  relayUrlForSite,
  relayUrlForSlot,
  readConfig,
  writeConfig,
  publicSiteConfig,
  updateSiteConfig,
  updateGlobalConfig,
  bumpDropDirectNonce,
  readRuntimeState,
  dialHttpProxy,
  dialSocks5Proxy,
  dialViaProxy,
  dialDirect,
  fetchIpViaTunnel,
  probeTarget,
  createSiteEgressRelay,
  createMultiSlotEgressRelay,
  readSiteOpenwaCreds,
  inspectOpenwaSiteProxy,
  syncOpenwaSiteProxy,
  bindNewSessionIfEnabled,
  getDatacenterBaselineIp,
  removeSlotProxyArtifacts,
  removeSiteProxyArtifacts,
};
