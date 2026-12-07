'use strict';

// Generic, decoupled OIDC / OAuth 2.0 Authorization Code + PKCE (S256) Relying Party helper.
// Contains ZERO WebAuthn / Passkey logic — communicates strictly via standard HTTP/HTTPS with any external IdP.
// Per-account opt-in: enabledUsers ALWAYS defaults to [] (every account OFF until explicitly toggled in /tech).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const TX_COOKIE = 'scrm_sso_tx';
const TX_TTL_MS = 5 * 60 * 1000;
const CACHE_TTL_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 6000;
const CLOCK_SKEW_SEC = 60;
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;

function timingEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function validateIssuerUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  let u;
  try { u = new URL(s); } catch { throw Object.assign(new Error('Issuer URL 格式无效'), { code: 'invalid-request' }); }
  const loopback = isLoopbackHost(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) {
    throw Object.assign(new Error('Issuer URL 必须使用 https:// 协议'), { code: 'invalid-request' });
  }
  if (u.username || u.password || u.search || u.hash) {
    throw Object.assign(new Error('Issuer URL 不能包含凭证、查询串或锚点'), { code: 'invalid-request' });
  }
  if (/^169\.254\./.test(u.hostname)) {
    throw Object.assign(new Error('不允许指向链路本地地址'), { code: 'invalid-request' });
  }
  return u.origin + u.pathname.replace(/\/+$/, '');
}

function validateEndpointUrl(raw, issuerUrl) {
  const u = new URL(String(raw || ''));
  const iss = new URL(issuerUrl);
  const loopback = isLoopbackHost(iss.hostname) && isLoopbackHost(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) {
    throw new Error('OIDC endpoint must use https');
  }
  if (/^169\.254\./.test(u.hostname)) throw new Error('blocked endpoint host');
  return u.toString();
}

function maskSecret(secret) {
  const s = String(secret || '');
  if (!s) return '';
  if (s.length <= 8) return '••••••••';
  return `${s.slice(0, 3)}••••••${s.slice(-4)}`;
}

function normalizeUserList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const u = String(raw || '').trim().toLowerCase();
    if (!u || seen.has(u) || !USERNAME_RE.test(u)) continue;
    seen.add(u);
    out.push(u);
    if (out.length >= 500) break;
  }
  return out.sort();
}

function createSsoOidc({ dir, now = () => Date.now(), fetchImpl = globalThis.fetch } = {}) {
  const filePath = path.join(dir, 'sso-oidc.json');
  const discCache = new Map(); // issuerUrl -> { at, doc }
  const jwksCache = new Map(); // jwksUri -> { at, jwks }
  let ephemeralTxSecret = crypto.randomBytes(32).toString('base64url');

  function readFileRaw() {
    try {
      if (!fs.existsSync(filePath)) return null;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  function readConfig() {
    const stored = readFileRaw() || {};
    const envIssuer = String(process.env.WA_SCRM_SSO_ISSUER || '').trim().replace(/\/+$/, '');
    const envClientId = String(process.env.WA_SCRM_SSO_CLIENT_ID || '').trim();
    const envSecret = String(process.env.WA_SCRM_SSO_CLIENT_SECRET || '').trim();
    const issuerUrl = typeof stored.issuerUrl === 'string' && stored.issuerUrl.trim() ? stored.issuerUrl.trim().replace(/\/+$/, '') : envIssuer;
    const clientId = typeof stored.clientId === 'string' && stored.clientId.trim() ? stored.clientId.trim() : envClientId;
    const clientSecret = typeof stored.clientSecret === 'string' && stored.clientSecret ? stored.clientSecret : envSecret;
    const txSecret = typeof stored.txSecret === 'string' && stored.txSecret.length >= 32 ? stored.txSecret : ephemeralTxSecret;
    // Per-account opt-in: ALWAYS defaults to empty array (every account OFF).
    const enabledUsers = normalizeUserList(stored.enabledUsers);
    return {
      issuerUrl,
      clientId,
      clientSecret,
      txSecret,
      enabledUsers,
      updatedAt: stored.updatedAt || null,
      updatedBy: stored.updatedBy || null,
      source: Object.keys(stored).length ? 'file' : (envIssuer ? 'env' : 'unset'),
    };
  }

  function writeConfigFile(next) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, filePath);
    try { fs.chmodSync(filePath, 0o600); } catch {}
  }

  function updateConfig(patch = {}, { by = 'system', validBusinessUsers = null } = {}) {
    const cur = readConfig();
    const nextIssuer = patch.issuerUrl !== undefined ? validateIssuerUrl(patch.issuerUrl) : cur.issuerUrl;
    const nextClientId = patch.clientId !== undefined ? String(patch.clientId || '').trim().slice(0, 120) : cur.clientId;
    let nextSecret = cur.clientSecret;
    if (patch.clearClientSecret === true) {
      nextSecret = '';
    } else if (typeof patch.clientSecret === 'string' && patch.clientSecret.trim()) {
      nextSecret = patch.clientSecret.trim().slice(0, 512);
    }

    let nextUsers = [...cur.enabledUsers];
    if (Array.isArray(patch.enabledUsers)) {
      nextUsers = normalizeUserList(patch.enabledUsers);
    } else if (patch.toggleUser && typeof patch.toggleUser === 'object') {
      const target = String(patch.toggleUser.username || '').trim().toLowerCase();
      if (!USERNAME_RE.test(target)) throw Object.assign(new Error('invalid-username'), { code: 'invalid-username' });
      const enable = Boolean(patch.toggleUser.enabled);
      if (enable && validBusinessUsers && !validBusinessUsers.has(target)) {
        throw Object.assign(new Error('仅可为非 Tech 业务账号开启 SSO'), { code: 'forbidden' });
      }
      const set = new Set(nextUsers);
      if (enable) set.add(target);
      else set.delete(target);
      nextUsers = Array.from(set).sort();
    }
    if (validBusinessUsers) {
      nextUsers = nextUsers.filter(u => validBusinessUsers.has(u));
    }

    const stored = {
      issuerUrl: nextIssuer,
      clientId: nextClientId,
      clientSecret: nextSecret,
      txSecret: cur.txSecret || crypto.randomBytes(32).toString('base64url'),
      enabledUsers: nextUsers,
      updatedAt: new Date(now()).toISOString(),
      updatedBy: String(by || 'system'),
    };
    writeConfigFile(stored);
    ephemeralTxSecret = stored.txSecret;
    discCache.clear();
    jwksCache.clear();
    return readConfig();
  }

  function isConfigured(cfg = readConfig()) {
    return Boolean(cfg.issuerUrl && cfg.clientId && cfg.clientSecret);
  }

  function isUserEnabled(username, cfg = readConfig()) {
    if (!isConfigured(cfg)) return false;
    const u = String(username || '').trim().toLowerCase();
    return Boolean(u && cfg.enabledUsers.includes(u));
  }

  function publicConfigView(cfg = readConfig()) {
    return {
      configured: isConfigured(cfg),
      issuerUrl: cfg.issuerUrl,
      clientId: cfg.clientId,
      hasClientSecret: Boolean(cfg.clientSecret),
      clientSecretMask: maskSecret(cfg.clientSecret),
      enabledUsers: cfg.enabledUsers,
      enabledCount: cfg.enabledUsers.length,
      updatedAt: cfg.updatedAt,
      updatedBy: cfg.updatedBy,
      source: cfg.source,
    };
  }

  function signTx(payload, cfg = readConfig()) {
    const body = Buffer.from(JSON.stringify({ ...payload, exp: now() + TX_TTL_MS })).toString('base64url');
    const mac = crypto.createHmac('sha256', cfg.txSecret).update(body).digest('base64url');
    return `${body}.${mac}`;
  }

  function verifyTx(raw, cfg = readConfig()) {
    if (typeof raw !== 'string') return null;
    const dot = raw.indexOf('.');
    if (dot <= 0 || dot !== raw.lastIndexOf('.')) return null;
    const body = raw.slice(0, dot);
    const mac = raw.slice(dot + 1);
    const expected = crypto.createHmac('sha256', cfg.txSecret).update(body).digest('base64url');
    if (!timingEqualStr(mac, expected)) return null;
    try {
      const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      if (!data || typeof data !== 'object' || Number(data.exp) < now()) return null;
      return data;
    } catch {
      return null;
    }
  }

  async function fetchJson(url, opts = {}) {
    const res = await fetchImpl(url, {
      ...opts,
      signal: AbortSignal.timeout(opts.timeoutMs || FETCH_TIMEOUT_MS),
    });
    const text = await res.text();
    let body = {};
    try { body = text ? JSON.parse(text) : {}; } catch {}
    return { ok: res.ok, status: res.status, body };
  }

  async function discover(issuerUrl, { forceRefresh = false } = {}) {
    const clean = validateIssuerUrl(issuerUrl);
    if (!clean) throw new Error('SSO Issuer URL 未配置');
    const cached = discCache.get(clean);
    if (!forceRefresh && cached && now() - cached.at < CACHE_TTL_MS) return cached.doc;
    const wellKnown = `${clean}/.well-known/openid-configuration`;
    const r = await fetchJson(wellKnown);
    if (!r.ok || !r.body || typeof r.body !== 'object') {
      throw new Error(`无法读取 OIDC 发现文档（HTTP ${r.status}）`);
    }
    const doc = r.body;
    if (String(doc.issuer || '').replace(/\/+$/, '') !== clean) {
      throw new Error(`OIDC issuer 不匹配（期望 ${clean}，实际 ${doc.issuer || '空'}）`);
    }
    const normalized = {
      issuer: clean,
      authorization_endpoint: validateEndpointUrl(doc.authorization_endpoint, clean),
      token_endpoint: validateEndpointUrl(doc.token_endpoint, clean),
      jwks_uri: validateEndpointUrl(doc.jwks_uri, clean),
      userinfo_endpoint: doc.userinfo_endpoint ? validateEndpointUrl(doc.userinfo_endpoint, clean) : '',
      enroll_ticket_endpoint: doc.enroll_ticket_endpoint ? validateEndpointUrl(doc.enroll_ticket_endpoint, clean) : `${clean}/api/clients/enroll-ticket`,
      webauthn_rp_id: typeof doc.webauthn_rp_id === 'string' ? doc.webauthn_rp_id : '',
      webauthn_rp_name: typeof doc.webauthn_rp_name === 'string' ? doc.webauthn_rp_name : '',
    };
    discCache.set(clean, { at: now(), doc: normalized });
    return normalized;
  }

  async function fetchJwks(jwksUri, { forceRefresh = false } = {}) {
    const cached = jwksCache.get(jwksUri);
    if (!forceRefresh && cached && now() - cached.at < CACHE_TTL_MS) return cached.jwks;
    const r = await fetchJson(jwksUri);
    if (!r.ok || !Array.isArray(r.body?.keys)) {
      throw new Error(`无法读取 JWKS 公钥集（HTTP ${r.status}）`);
    }
    jwksCache.set(jwksUri, { at: now(), jwks: r.body });
    return r.body;
  }

  async function verifyIdToken({ idToken, discovery, clientId, expectedNonce }) {
    if (typeof idToken !== 'string') throw new Error('missing id_token');
    const parts = idToken.split('.');
    if (parts.length !== 3) throw new Error('malformed id_token');
    const [hB64, pB64, sB64] = parts;
    const header = JSON.parse(Buffer.from(hB64, 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(pB64, 'base64url').toString('utf8'));
    if (header.alg !== 'ES256' && header.alg !== 'RS256') {
      throw new Error(`unsupported id_token alg ${header.alg}`);
    }

    let jwks = await fetchJwks(discovery.jwks_uri);
    let jwk = jwks.keys.find(k => (!header.kid || k.kid === header.kid) && (!k.use || k.use === 'sig'));
    if (!jwk) {
      jwks = await fetchJwks(discovery.jwks_uri, { forceRefresh: true });
      jwk = jwks.keys.find(k => (!header.kid || k.kid === header.kid) && (!k.use || k.use === 'sig'));
    }
    if (!jwk) throw new Error('no matching JWKS signing key');

    const pub = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    const sigInput = Buffer.from(`${hB64}.${pB64}`, 'utf8');
    const sigBuf = Buffer.from(sB64, 'base64url');
    const validSig = header.alg === 'ES256'
      ? crypto.verify('sha256', sigInput, { key: pub, dsaEncoding: 'ieee-p1363' }, sigBuf)
      : crypto.verify('sha256', sigInput, { key: pub, padding: crypto.constants.RSA_PKCS1_PADDING }, sigBuf);
    if (!validSig) throw new Error('id_token signature invalid');

    const nowSec = Math.floor(now() / 1000);
    if (String(payload.iss || '').replace(/\/+$/, '') !== discovery.issuer) throw new Error('id_token issuer mismatch');
    const audOk = Array.isArray(payload.aud) ? payload.aud.includes(clientId) : payload.aud === clientId;
    if (!audOk) throw new Error('id_token audience mismatch');
    if (typeof payload.exp !== 'number' || payload.exp + CLOCK_SKEW_SEC < nowSec) throw new Error('id_token expired');
    if (typeof payload.nbf === 'number' && payload.nbf - CLOCK_SKEW_SEC > nowSec) throw new Error('id_token not yet valid');
    if (expectedNonce && !timingEqualStr(String(payload.nonce || ''), String(expectedNonce))) {
      throw new Error('id_token nonce mismatch');
    }
    const username = String(payload.preferred_username || '').trim().toLowerCase();
    if (!payload.sub || !username) throw new Error('id_token missing subject or preferred_username');
    return { sub: String(payload.sub), username, name: String(payload.name || username), amr: payload.amr || [] };
  }

  function makePkcePair() {
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    return { codeVerifier, codeChallenge };
  }

  function buildAuthorizeUrl({ discovery, clientId, redirectUri, state, codeChallenge, nonce, loginHint = '', prompt = '' }) {
    const u = new URL(discovery.authorization_endpoint);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('client_id', clientId);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('scope', 'openid profile');
    u.searchParams.set('state', state);
    u.searchParams.set('nonce', nonce);
    u.searchParams.set('code_challenge', codeChallenge);
    u.searchParams.set('code_challenge_method', 'S256');
    if (loginHint) u.searchParams.set('login_hint', loginHint);
    if (prompt) u.searchParams.set('prompt', prompt);
    return u.toString();
  }

  function basicAuthHeader(clientId, clientSecret) {
    return 'Basic ' + Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64');
  }

  async function exchangeCode({ discovery, clientId, clientSecret, code, redirectUri, codeVerifier }) {
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code: String(code || ''),
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    });
    const r = await fetchJson(discovery.token_endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: basicAuthHeader(clientId, clientSecret),
      },
      body: form.toString(),
    });
    if (!r.ok || !r.body?.id_token) {
      throw new Error(r.body?.error_description || r.body?.error || `token exchange HTTP ${r.status}`);
    }
    return r.body;
  }

  async function requestEnrollTicket({ username, displayName, returnTo }, cfg = readConfig()) {
    if (!isConfigured(cfg)) throw new Error('SSO 服务尚未配置');
    const discovery = await discover(cfg.issuerUrl);
    const r = await fetchJson(discovery.enroll_ticket_endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: basicAuthHeader(cfg.clientId, cfg.clientSecret),
      },
      body: JSON.stringify({ username, displayName, returnTo }),
    });
    if (!r.ok || !r.body?.url) {
      throw new Error(r.body?.message || r.body?.error || `enroll ticket HTTP ${r.status}`);
    }
    return { url: validateEndpointUrl(r.body.url, cfg.issuerUrl), expiresInSec: Number(r.body.expiresInSec) || 180 };
  }

  async function fetchPasskeyCounts(usernames, cfg = readConfig()) {
    if (!isConfigured(cfg) || !Array.isArray(usernames) || !usernames.length) return { reachable: false, counts: {} };
    try {
      const r = await fetchJson(`${cfg.issuerUrl}/api/clients/passkeys/summary`, {
        method: 'POST',
        timeoutMs: 3000,
        headers: {
          'Content-Type': 'application/json',
          Authorization: basicAuthHeader(cfg.clientId, cfg.clientSecret),
        },
        body: JSON.stringify({ usernames }),
      });
      if (!r.ok || !r.body?.counts) return { reachable: false, counts: {} };
      return { reachable: true, counts: r.body.counts };
    } catch {
      return { reachable: false, counts: {} };
    }
  }

  async function testConnection({ issuerUrl, clientId, clientSecret } = {}) {
    const cur = readConfig();
    const iss = validateIssuerUrl(issuerUrl !== undefined ? issuerUrl : cur.issuerUrl);
    const cid = String(clientId !== undefined ? clientId : cur.clientId).trim();
    const sec = String(clientSecret && String(clientSecret).trim() ? clientSecret : cur.clientSecret).trim();
    if (!iss) throw Object.assign(new Error('请先填写 Issuer URL'), { code: 'invalid-request' });
    const started = Date.now();
    const doc = await discover(iss, { forceRefresh: true });
    const jwks = await fetchJwks(doc.jwks_uri, { forceRefresh: true });
    let clientAuthOk = null;
    if (cid && sec) {
      try {
        const probe = await fetchJson(`${iss}/api/clients/passkeys/summary`, {
          method: 'POST',
          timeoutMs: 4000,
          headers: { 'Content-Type': 'application/json', Authorization: basicAuthHeader(cid, sec) },
          body: JSON.stringify({ usernames: [] }),
        });
        clientAuthOk = probe.ok;
      } catch {
        clientAuthOk = false;
      }
    }
    return {
      ok: true,
      issuer: doc.issuer,
      rpId: doc.webauthn_rp_id || '',
      rpName: doc.webauthn_rp_name || '',
      jwksKeys: jwks.keys.length,
      clientAuthOk,
      latencyMs: Date.now() - started,
    };
  }

  return {
    TX_COOKIE,
    readConfig,
    updateConfig,
    isConfigured,
    isUserEnabled,
    publicConfigView,
    signTx,
    verifyTx,
    makePkcePair,
    discover,
    buildAuthorizeUrl,
    exchangeCode,
    verifyIdToken,
    requestEnrollTicket,
    fetchPasskeyCounts,
    testConnection,
  };
}

module.exports = { createSsoOidc, TX_COOKIE, validateIssuerUrl };
