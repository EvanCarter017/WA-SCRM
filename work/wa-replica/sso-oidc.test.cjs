'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const siteApi = require('./site-api.cjs');

function startMockOidcIdp({ clientId, clientSecret }) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'mock-es256-1', alg: 'ES256', use: 'sig' };
  const codes = new Map();
  let issuer = '';
  let nextSubject = { username: 'mango', name: '芒果' };
  let tamperSig = false;

  const signEs256 = payload => {
    const h = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: jwk.kid })).toString('base64url');
    const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.sign('sha256', Buffer.from(`${h}.${p}`), { key: privateKey, dsaEncoding: 'ieee-p1363' });
    if (tamperSig) sig[0] ^= 0xff;
    return `${h}.${p}.${sig.toString('base64url')}`;
  };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, issuer || 'http://127.0.0.1');
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const basicOk = () => {
      const expected = 'Basic ' + Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64');
      return req.headers.authorization === expected;
    };
    const readText = () => new Promise(resolve => {
      const c = []; req.on('data', d => c.push(d)); req.on('end', () => resolve(Buffer.concat(c).toString('utf8')));
    });

    if (req.method === 'GET' && u.pathname === '/.well-known/openid-configuration') {
      return json(200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks.json`,
        enroll_ticket_endpoint: `${issuer}/api/clients/enroll-ticket`,
        webauthn_rp_id: 'lunhuiyan.com',
        webauthn_rp_name: 'Mock SSO',
      });
    }
    if (req.method === 'GET' && u.pathname === '/jwks.json') {
      return json(200, { keys: [jwk] });
    }
    if (req.method === 'POST' && u.pathname === '/api/clients/passkeys/summary') {
      if (!basicOk()) return json(401, { error: 'invalid_client' });
      const body = JSON.parse(await readText() || '{}');
      const counts = {};
      for (const n of body.usernames || []) counts[n] = n === 'mango' ? 2 : 0;
      return json(200, { ok: true, counts });
    }
    if (req.method === 'POST' && u.pathname === '/api/clients/enroll-ticket') {
      if (!basicOk()) return json(401, { error: 'invalid_client' });
      const body = JSON.parse(await readText() || '{}');
      return json(200, { ok: true, url: `${issuer}/enroll?ticket=tk_${encodeURIComponent(body.username)}`, expiresInSec: 180 });
    }
    if (req.method === 'POST' && u.pathname === '/token') {
      if (!basicOk()) return json(401, { error: 'invalid_client' });
      const params = new URLSearchParams(await readText());
      const rec = codes.get(params.get('code'));
      if (!rec) return json(400, { error: 'invalid_grant' });
      codes.delete(params.get('code'));
      const check = crypto.createHash('sha256').update(params.get('code_verifier') || '').digest('base64url');
      if (check !== rec.codeChallenge || params.get('redirect_uri') !== rec.redirectUri) {
        return json(400, { error: 'invalid_grant' });
      }
      const nowSec = Math.floor(Date.now() / 1000);
      return json(200, {
        access_token: 'at_mock',
        token_type: 'Bearer',
        expires_in: 3600,
        id_token: signEs256({
          iss: issuer,
          sub: `usr_${rec.username}`,
          aud: clientId,
          iat: nowSec,
          exp: nowSec + 300,
          preferred_username: rec.username,
          name: rec.name,
          nonce: rec.nonce,
          amr: ['webauthn'],
        }),
      });
    }
    json(404, { error: 'not_found' });
  });

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      issuer = `http://127.0.0.1:${server.address().port}`;
      resolve({
        issuer,
        setNextSubject: (username, name) => { nextSubject = { username, name: name || username }; },
        setTamperSig: v => { tamperSig = Boolean(v); },
        issueCodeFromAuthUrl: authUrl => {
          const u = new URL(authUrl);
          const code = 'code_' + crypto.randomBytes(12).toString('base64url');
          codes.set(code, {
            codeChallenge: u.searchParams.get('code_challenge'),
            redirectUri: u.searchParams.get('redirect_uri'),
            nonce: u.searchParams.get('nonce'),
            username: nextSubject.username,
            name: nextSubject.name,
          });
          return { code, state: u.searchParams.get('state') };
        },
        close: () => new Promise(r => server.close(() => r())),
      });
    });
  });
}

function startSiteServer(dir) {
  const site = siteApi.create({ dir, siteId: 'master' });
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    await site.handle(req, res, pathname);
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        site,
        base: `http://127.0.0.1:${server.address().port}`,
        close: () => { site.close(); return new Promise(r => server.close(() => r())); },
      });
    });
  });
}

test('per-account default-OFF OIDC SSO: /tech toggles, isolation, PKCE callback & native login preservation', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scrm-sso-test-'));
  const prevSecure = process.env.WA_SCRM_COOKIE_SECURE;
  process.env.WA_SCRM_COOKIE_SECURE = '0';
  const idp = await startMockOidcIdp({ clientId: 'wa-scrm', clientSecret: 'super-secret-xyz-123456' });
  const app = await startSiteServer(tmp);

  try {
    await app.site.auth.createUser({ username: 'tech', name: '运维', role: 'tech', password: 'TechPassword1!', mustChange: false });
    await app.site.auth.createUser({ username: 'mango', name: '芒果', role: 'agent', site: 'mango', password: 'MangoPassword1!', mustChange: false });
    await app.site.auth.createUser({ username: 'digua', name: '地瓜', role: 'agent', site: 'digua', password: 'DiguaPassword1!', mustChange: false });

    // 1. Default state: unconfigured, all accounts OFF, /start rejected with 403 sso-disabled
    const st0 = await (await fetch(`${app.base}/api/auth/sso/status`)).json();
    assert.deepEqual(st0, { configured: false, hasAnyEnabled: false, userEnabled: false });
    const start0 = await fetch(`${app.base}/api/auth/sso/start`, { redirect: 'manual' });
    assert.equal(start0.status, 403);
    assert.equal((await start0.json()).error, 'sso-disabled');

    // /tech/api/auth/sso/* must NEVER be exposed on isolated /tech endpoint
    assert.equal((await fetch(`${app.base}/tech/api/auth/sso/start`)).status, 404);
    assert.equal((await fetch(`${app.base}/tech/api/auth/sso/status`)).status, 404);

    // 2. Tech signs in on isolated /tech endpoint with native password
    const techLogin = await fetch(`${app.base}/tech/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'TechPassword1!' }),
    });
    assert.equal(techLogin.status, 200);
    const techCookie = techLogin.headers.getSetCookie()[0].split(';')[0];

    // Configure external OIDC IdP connection — all accounts STILL default OFF!
    const putCfg = await fetch(`${app.base}/tech/api/site/tech/sso`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: techCookie },
      body: JSON.stringify({ issuerUrl: idp.issuer, clientId: 'wa-scrm', clientSecret: 'super-secret-xyz-123456' }),
    });
    assert.equal(putCfg.status, 200);
    const cfgBody = await putCfg.json();
    assert.equal(cfgBody.config.configured, true);
    assert.equal(cfgBody.config.hasClientSecret, true);
    assert(!JSON.stringify(cfgBody).includes('super-secret-xyz-123456'), 'clientSecret must NEVER leak to browser');
    assert.equal(cfgBody.config.enabledCount, 0);
    assert.equal(cfgBody.idpReachable, true);
    // tech role account must NOT appear in business SSO toggle list
    assert(!cfgBody.accounts.some(a => a.username === 'tech'));
    assert.equal(cfgBody.accounts.find(a => a.username === 'mango').passkeyCount, 2);

    // Still all OFF → login page shows NO SSO button, /start returns 403
    const st1 = await (await fetch(`${app.base}/api/auth/sso/status`)).json();
    assert.deepEqual(st1, { configured: true, hasAnyEnabled: false, userEnabled: false });
    assert.equal((await fetch(`${app.base}/api/auth/sso/start`, { redirect: 'manual' })).status, 403);

    // Connection probe succeeds
    const probe = await (await fetch(`${app.base}/tech/api/site/tech/sso/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: techCookie },
      body: JSON.stringify({}),
    })).json();
    assert.equal(probe.ok, true);
    assert.equal(probe.rpId, 'lunhuiyan.com');
    assert.equal(probe.clientAuthOk, true);

    // Attempting to enable 'tech' account for SSO is forbidden
    const badTechToggle = await fetch(`${app.base}/tech/api/site/tech/sso`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: techCookie },
      body: JSON.stringify({ toggleUser: { username: 'tech', enabled: true } }),
    });
    assert.equal(badTechToggle.status, 403);

    // 3. First sign in 'mango' with native password BEFORE enabling SSO to verify OFF->ON revokes old session!
    const preMangoLogin = await fetch(`${app.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'mango', password: 'MangoPassword1!' }),
    });
    assert.equal(preMangoLogin.status, 200);
    const oldMangoCookie = preMangoLogin.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
    assert.equal((await fetch(`${app.base}/api/auth/me`, { headers: { Cookie: oldMangoCookie } })).status, 200);

    // Enable ONLY 'mango' (keep 'digua' OFF!) — must immediately revoke mango's old password session!
    const enMango = await (await fetch(`${app.base}/tech/api/site/tech/sso`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: techCookie },
      body: JSON.stringify({ toggleUser: { username: 'mango', enabled: true } }),
    })).json();
    assert.deepEqual(enMango.config.enabledUsers, ['mango']);
    assert.equal(enMango.revokedSessions, 1, 'OFF->ON must revoke mango existing password session');
    assert.equal((await fetch(`${app.base}/api/auth/me`, { headers: { Cookie: oldMangoCookie } })).status, 401);

    // 'mango' has 2 passkeys -> native password direct login MUST be blocked (403 sso-required + redirectTo, NO scrm_sid cookie!)
    const blockedMango = await fetch(`${app.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'mango', password: 'MangoPassword1!' }),
    });
    assert.equal(blockedMango.status, 403);
    assert.equal(blockedMango.headers.getSetCookie().length, 0, 'blocked native login must not set session cookie');
    const blockedBody = await blockedMango.json();
    assert.equal(blockedBody.error, 'sso-required');
    assert.equal(blockedBody.redirectTo, '/api/auth/sso/start?username=mango');

    // Also test 0-passkey user ('zero'): wrong password -> 401; blank -> 403 sso-enroll-password-required; right -> 403 sso-enroll-required (NO scrm_sid!)
    await app.site.auth.createUser({ username: 'zero', name: '零密钥', role: 'agent', site: 'zero', password: 'ZeroPassword1!', mustChange: false });
    await fetch(`${app.base}/tech/api/site/tech/sso`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: techCookie },
      body: JSON.stringify({ toggleUser: { username: 'zero', enabled: true } }),
    });
    const zBlank = await fetch(`${app.base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'zero', password: '' }) });
    assert.equal(zBlank.status, 403);
    assert.equal((await zBlank.json()).error, 'sso-enroll-password-required');
    const zWrong = await fetch(`${app.base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'zero', password: 'WrongPassword!' }) });
    assert.equal(zWrong.status, 401);
    const zRight = await fetch(`${app.base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'zero', password: 'ZeroPassword1!' }) });
    assert.equal(zRight.status, 403);
    assert.equal(zRight.headers.getSetCookie().length, 0, '0-passkey enroll redirect must not grant workspace cookie');
    const zRightBody = await zRight.json();
    assert.equal(zRightBody.error, 'sso-enroll-required');
    assert(zRightBody.redirectTo.includes('/enroll?ticket=tk_zero'));
    // Turn 'zero' back OFF so remaining assertions see only 'mango'
    await fetch(`${app.base}/tech/api/site/tech/sso`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: techCookie },
      body: JSON.stringify({ toggleUser: { username: 'zero', enabled: false } }),
    });

    // Agents cannot touch /api/site/tech/sso
    const diguaLogin = await fetch(`${app.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'digua', password: 'DiguaPassword1!' }),
    });
    assert.equal(diguaLogin.status, 200);
    const diguaCookie = diguaLogin.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
    assert.equal((await fetch(`${app.base}/api/site/tech/sso`, { headers: { Cookie: diguaCookie } })).status, 403);

    // 'digua' (switch OFF) gets userEnabled=false & enroll rejected 403
    const diguaStatus = await (await fetch(`${app.base}/api/auth/sso/status`, { headers: { Cookie: diguaCookie } })).json();
    assert.deepEqual(diguaStatus, { configured: true, hasAnyEnabled: true, userEnabled: false });
    const diguaEnroll = await fetch(`${app.base}/api/auth/sso/enroll`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: diguaCookie }, body: JSON.stringify({}),
    });
    assert.equal(diguaEnroll.status, 403);

    // Hinting 'digua' on /start redirects back with account_disabled
    const startDigua = await fetch(`${app.base}/api/auth/sso/start?username=digua`, { redirect: 'manual' });
    assert.equal(startDigua.status, 302);
    assert.equal(startDigua.headers.get('location'), '/login?sso_err=account_disabled');

    // 4. Discoverable login returning 'digua' (switch OFF!) rejected at callback!
    const sA = await fetch(`${app.base}/api/auth/sso/start`, { redirect: 'manual' });
    assert.equal(sA.status, 302);
    const txA = sA.headers.getSetCookie()[0].split(';')[0];
    idp.setNextSubject('digua', '地瓜');
    const cA = idp.issueCodeFromAuthUrl(sA.headers.get('location'));
    const cbA = await fetch(`${app.base}/api/auth/sso/callback?code=${encodeURIComponent(cA.code)}&state=${encodeURIComponent(cA.state)}`, {
      headers: { Cookie: txA }, redirect: 'manual',
    });
    assert.equal(cbA.status, 302);
    assert.equal(cbA.headers.get('location'), '/login?sso_err=account_disabled');

    // 5. Tampered ES256 signature rejected at callback!
    const sT = await fetch(`${app.base}/api/auth/sso/start`, { redirect: 'manual' });
    const txT = sT.headers.getSetCookie()[0].split(';')[0];
    idp.setNextSubject('mango', '芒果');
    idp.setTamperSig(true);
    const cT = idp.issueCodeFromAuthUrl(sT.headers.get('location'));
    const cbT = await fetch(`${app.base}/api/auth/sso/callback?code=${encodeURIComponent(cT.code)}&state=${encodeURIComponent(cT.state)}`, {
      headers: { Cookie: txT }, redirect: 'manual',
    });
    assert.equal(cbT.headers.get('location'), '/login?sso_err=verify_failed');
    idp.setTamperSig(false);

    // 6. Valid PKCE + ES256 login for enabled 'mango' issues standard scrm_sid + scrm_site cookies!
    const sOk = await fetch(`${app.base}/api/auth/sso/start?returnTo=/inbox`, { redirect: 'manual' });
    const txOk = sOk.headers.getSetCookie()[0].split(';')[0];
    const cOk = idp.issueCodeFromAuthUrl(sOk.headers.get('location'));
    const cbOk = await fetch(`${app.base}/api/auth/sso/callback?code=${encodeURIComponent(cOk.code)}&state=${encodeURIComponent(cOk.state)}`, {
      headers: { Cookie: txOk }, redirect: 'manual',
    });
    assert.equal(cbOk.status, 302);
    assert.equal(cbOk.headers.get('location'), '/inbox');
    const setCookies = cbOk.headers.getSetCookie();
    assert(setCookies.some(c => c.startsWith('scrm_sid=') && !c.startsWith('scrm_sid=;')));
    assert(setCookies.some(c => c.startsWith('scrm_site=mango;')));
    const mangoCookie = setCookies.filter(c => c.startsWith('scrm_sid=') || c.startsWith('scrm_site=')).map(c => c.split(';')[0]).join('; ');
    const me = await (await fetch(`${app.base}/api/auth/me`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(me.user.username, 'mango');
    assert.equal(me.user.site, 'mango');

    // 'mango' (switch ON) can request a signed enrollment URL
    const mStatus = await (await fetch(`${app.base}/api/auth/sso/status`, { headers: { Cookie: mangoCookie } })).json();
    assert.deepEqual(mStatus, { configured: true, hasAnyEnabled: true, userEnabled: true });
    const mEnroll = await (await fetch(`${app.base}/api/auth/sso/enroll`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: mangoCookie }, body: JSON.stringify({ returnTo: '/inbox' }),
    })).json();
    assert.equal(mEnroll.ok, true);
    assert(mEnroll.url.includes('/enroll?ticket=tk_mango'));

    // 7. Turning 'mango' OFF immediately blocks SSO while native password still works!
    await fetch(`${app.base}/tech/api/site/tech/sso`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: techCookie },
      body: JSON.stringify({ toggleUser: { username: 'mango', enabled: false } }),
    });
    assert.equal((await fetch(`${app.base}/api/auth/sso/start`, { redirect: 'manual' })).status, 403);
    const nativeMango = await fetch(`${app.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'mango', password: 'MangoPassword1!' }),
    });
    assert.equal(nativeMango.status, 200);
  } finally {
    if (prevSecure === undefined) delete process.env.WA_SCRM_COOKIE_SECURE;
    else process.env.WA_SCRM_COOKIE_SECURE = prevSecure;
    await app.close();
    await idp.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
