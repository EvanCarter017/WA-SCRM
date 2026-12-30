// End-to-end integration tests for 1-account-per-OpenWA-container isolation:
// - Shared slot naming & quota config store (openwa-slots.cjs)
// - Multi-slot provisioner lifecycle (POST /sites/:id/slots, GET /slots, stop/start/remove site & individual slot)
// - Per-slot independent egress relays (slot 1 on basePort, slot s2 on basePort+1, independent failover & cleanup)
// - Multi-slot openwa-link routing (1-account-per-slot guard, legacy 2-account read/reconnect compat, per-slot
//   routing for send/status/slots/unlink, independent /api/wa/hook/:slot HMAC verification, lossless migrate-slot)
// - Master quota-bounded self-service API (/api/auth/wa-slots* RBAC, agent isolation, quota cap, idle slot release)
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');

const openwaSlots = require('./openwa-slots.cjs');
const openwaProxy = require('./openwa-proxy.cjs');
const openwaLink = require('./openwa-link.cjs');
const siteApi = require('./site-api.cjs');
const provisionerMod = require('./site-provisioner.cjs');
const healthAudit = require('./health-audit.cjs');

const SECRET = 'multi-slot-test-secret-0123456789abcdef';

function listenServer(server) {
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise(resolve => server.close(() => resolve()));
}

async function reqJson(base, method, pathname, { body, cookie, headers = {} } = {}) {
  const res = await fetch(base + pathname, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, json, headers: res.headers };
}

function signHmac(raw, secret) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
}

// Lightweight fake OpenWA HTTP server with per-instance state & call log
function createFakeOpenwa(label) {
  const sessions = new Map();
  const hooks = new Map();
  const proxies = new Map();
  const calls = [];
  let seq = 0;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch {}
    const pathname = new URL(req.url, 'http://localhost').pathname;
    calls.push(`${req.method} ${pathname}`);
    const send = (st, obj) => {
      res.writeHead(st, { 'Content-Type': 'application/json' });
      res.end(obj === undefined ? '' : JSON.stringify(obj));
    };

    if (req.method === 'POST' && pathname === '/api/auth/api-keys') {
      return send(201, { apiKey: `${label}-${body.role || 'op'}-key-${++seq}` });
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      return send(200, [...sessions.values()]);
    }
    if (req.method === 'POST' && pathname === '/api/sessions') {
      const id = `${label}-sess-${++seq}`;
      const s = { id, name: body.name || id, status: 'created', phone: '', pushName: '' };
      sessions.set(id, s);
      hooks.set(id, []);
      return send(201, s);
    }
    let m;
    if ((m = pathname.match(/^\/api\/sessions\/([^/]+)$/))) {
      const s = sessions.get(m[1]);
      if (!s) return send(404, { error: 'not-found' });
      if (req.method === 'GET') return send(200, s);
      if (req.method === 'DELETE') { sessions.delete(m[1]); hooks.delete(m[1]); return send(204); }
    }
    if ((m = pathname.match(/^\/api\/sessions\/([^/]+)\/start$/)) && req.method === 'POST') {
      const s = sessions.get(m[1]);
      if (!s) return send(404, { error: 'not-found' });
      s.status = 'qr_ready';
      return send(200, s);
    }
    if ((m = pathname.match(/^\/api\/sessions\/([^/]+)\/stop$/)) && req.method === 'POST') {
      const s = sessions.get(m[1]);
      if (!s) return send(404, { error: 'not-found' });
      s.status = 'stopped';
      return send(200, s);
    }
    if ((m = pathname.match(/^\/api\/sessions\/([^/]+)\/logout$/)) && req.method === 'POST') {
      const s = sessions.get(m[1]);
      if (!s) return send(404, { error: 'not-found' });
      s.status = 'disconnected';
      s.phone = '';
      return send(200, { ok: true });
    }
    if ((m = pathname.match(/^\/api\/sessions\/([^/]+)\/qr$/)) && req.method === 'GET') {
      return send(200, { qrCode: `data:image/png;base64,QR-${label}-${m[1]}` });
    }
    if ((m = pathname.match(/^\/api\/sessions\/([^/]+)\/webhooks$/))) {
      const list = hooks.get(m[1]) || [];
      if (req.method === 'GET') return send(200, list);
      if (req.method === 'POST') {
        const h = { id: `hk-${++seq}`, ...body };
        list.push(h);
        hooks.set(m[1], list);
        return send(201, h);
      }
    }
    if ((m = pathname.match(/^\/api\/sessions\/([^/]+)\/webhooks\/([^/]+)$/)) && req.method === 'DELETE') {
      hooks.set(m[1], (hooks.get(m[1]) || []).filter(h => h.id !== m[2]));
      return send(204);
    }
    if ((m = pathname.match(/^\/api\/sessions\/([^/]+)\/proxy$/))) {
      const cur = proxies.get(m[1]) || { enabled: false, proxyHost: null, proxyType: null };
      if (req.method === 'GET') return send(200, cur);
      if (req.method === 'PATCH') {
        if (!body.proxyUrl) {
          proxies.set(m[1], { enabled: false, proxyHost: null, proxyType: null });
        } else {
          const u = new URL(body.proxyUrl);
          proxies.set(m[1], { enabled: true, proxyHost: `${u.hostname}:${u.port}`, proxyType: 'http' });
        }
        return send(200, proxies.get(m[1]));
      }
    }
    if ((m = pathname.match(/^\/api\/sessions\/([^/]+)\/messages\/send-text$/)) && req.method === 'POST') {
      const s = sessions.get(m[1]);
      if (!s || s.status !== 'ready') return send(409, { message: 'not connected' });
      return send(201, { messageId: `${label}_msg_${++seq}`, timestamp: Math.floor(Date.now() / 1000) });
    }
    if ((m = pathname.match(/^\/api\/sessions\/([^/]+)\/chats$/)) && req.method === 'GET') {
      return send(200, []);
    }
    send(404, { error: 'not-found' });
  });

  return { server, sessions, hooks, proxies, calls };
}

test('openwa-slots naming, relay port derivation, and quota config store', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-slots-unit-'));
  try {
    assert.equal(openwaSlots.normalizeSlot(''), '1');
    assert.equal(openwaSlots.normalizeSlot('1'), '1');
    assert.equal(openwaSlots.normalizeSlot('2'), 's2');
    assert.equal(openwaSlots.normalizeSlot('s3'), 's3');
    assert.equal(openwaSlots.normalizeSlot('s9'), null);
    assert.equal(openwaSlots.normalizeSlot('../etc'), null);

    const n1 = openwaSlots.slotNames('mango', '1');
    assert.equal(n1.container, 'wa-scrm-openwa-mango');
    assert.equal(n1.settings, 'openwa-mango.env');
    assert.equal(n1.adminKey, 'openwa-mango.admin.key');
    assert.equal(n1.proxyKey, 'mango');
    assert.equal(n1.hookPath, '/api/wa/hook');
    assert.equal(openwaSlots.relayPortForSlot('1', 18080), 18080);

    const n2 = openwaSlots.slotNames('mango', 's2');
    assert.equal(n2.container, 'wa-scrm-openwa-mango-s2');
    assert.equal(n2.settings, 'openwa-mango-s2.env');
    assert.equal(n2.adminKey, 'openwa-mango-s2.admin.key');
    assert.equal(n2.proxyKey, 'mango:s2');
    assert.equal(n2.hookPath, '/api/wa/hook/s2');
    assert.equal(openwaSlots.relayPortForSlot('s2', 18080), 18081);
    assert.equal(openwaSlots.relayPortForSlot('s3', 18080), 18082);

    const q0 = openwaSlots.readQuotaConfig(tmp);
    assert.equal(q0.defaultMaxSlots, 2);
    assert.equal(openwaSlots.effectiveMaxSlots(q0, 'mango'), 2);

    const q1 = openwaSlots.updateQuotaConfig(tmp, { defaultMaxSlots: 3, siteId: 'mango', maxSlots: 4 }, { by: 'boss' });
    assert.equal(q1.defaultMaxSlots, 3);
    assert.equal(openwaSlots.effectiveMaxSlots(q1, 'mango'), 4);
    assert.equal(openwaSlots.effectiveMaxSlots(q1, 'yang'), 3);

    const q2 = openwaSlots.updateQuotaConfig(tmp, { siteId: 'mango', maxSlots: null }, { by: 'boss' });
    assert.equal(openwaSlots.effectiveMaxSlots(q2, 'mango'), 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('multi-slot openwa-link enforces 1-account-per-container, routes per slot, verifies per-slot hooks, and supports lossless migrate-slot', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-multislot-link-'));
  const ow1 = createFakeOpenwa('slot1');
  const ow2 = createFakeOpenwa('slot2');
  const p1 = await listenServer(ow1.server);
  const p2 = await listenServer(ow2.server);

  const sec1 = '1'.repeat(64);
  const sec2 = '2'.repeat(64);
  const prevEnv = process.env.WA_SCRM_OPENWA_ENV;
  delete process.env.WA_SCRM_OPENWA_ENV;

  fs.writeFileSync(path.join(tmp, 'openwa-mango.env'), `OPENWA_BASE_URL=http://127.0.0.1:${p1}\nOPENWA_API_KEY=op1\nOPENWA_HOOK_URL=http://127.0.0.1:9999/api/wa/hook\nOPENWA_HOOK_SECRET=${sec1}\n`);
  fs.writeFileSync(path.join(tmp, 'openwa-mango.admin.key'), 'adm1\n');

  const site = siteApi.create({ dir: tmp, siteId: 'mango' });
  await site.auth.createUser({ username: 'mango', name: 'Mango', role: 'agent', site: 'mango', password: 'Password123!', mustChange: false });
  const link = openwaLink.create({ dir: tmp, siteId: 'mango', site, sync: { every: 0, pause: 0, delay: 0 }, isolateSlots: true });

  const srv = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname.startsWith('/api/wa/')) return link.handle(req, res, pathname);
    return site.handle(req, res, pathname);
  });
  const port = await listenServer(srv);
  const base = `http://127.0.0.1:${port}`;

  try {
    const login = await reqJson(base, 'POST', '/api/auth/login', { body: { username: 'mango', password: 'Password123!' } });
    assert.equal(login.status, 200);
    const cookie = (login.headers.getSetCookie?.() || [login.headers.get('set-cookie') || '']).map(c => c.split(';')[0]).join('; ');

    // 1) First account a1 lands on slot 1
    const r1 = await reqJson(base, 'POST', '/api/wa/link', { cookie, body: { account: 'a1' } });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.state, 'scan');
    assert.equal(ow1.sessions.size, 1);
    const s1 = [...ow1.sessions.values()][0];
    s1.status = 'ready';
    s1.phone = '15551110001';

    // 2) Second new account a2 is BLOCKED when only slot 1 exists (strict 1-account-per-container guard!)
    const blocked = await reqJson(base, 'POST', '/api/wa/link', { cookie, body: { account: 'a2' } });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.error, 'slot-required');
    assert.equal(ow1.sessions.size, 1, 'slot 1 must NEVER receive a second new session');

    // 3) Explicitly targeting occupied slot 1 also returns 409 slot-occupied
    const occ = await reqJson(base, 'POST', '/api/wa/link', { cookie, body: { account: 'a2', slot: '1' } });
    assert.equal(occ.status, 409);
    assert.equal(occ.json.error, 'slot-occupied');

    // 4) Hot-add slot s2 env file (zero sub-site restart!) + pre-enable proxy on mango:s2
    fs.writeFileSync(path.join(tmp, 'openwa-mango-s2.env'), `OPENWA_BASE_URL=http://127.0.0.1:${p2}\nOPENWA_API_KEY=op2\nOPENWA_HOOK_URL=http://127.0.0.1:9999/api/wa/hook/s2\nOPENWA_HOOK_SECRET=${sec2}\n`);
    fs.writeFileSync(path.join(tmp, 'openwa-mango-s2.admin.key'), 'adm2\n');
    openwaProxy.updateSiteConfig(tmp, 'mango', { slot: 's2', enabled: true, protocol: 'socks5', host: '203.0.113.22', port: 1080 }, { by: 'tech' });

    // 5) Link a2 -> automatically lands on slot s2, binds slot s2's relay (:18081), zero touch on slot 1!
    const r2 = await reqJson(base, 'POST', '/api/wa/link', { cookie, body: { account: 'a2' } });
    assert.equal(r2.status, 200);
    assert.equal(r2.json.state, 'scan');
    assert.equal(ow1.sessions.size, 1);
    assert.equal(ow2.sessions.size, 1);
    const s2 = [...ow2.sessions.values()][0];
    s2.status = 'ready';
    s2.phone = '15552220002';
    assert.equal(ow2.proxies.get(s2.id)?.proxyHost, 'wa-scrm-site-mango:18081', 'slot s2 must bind to dedicated relay port 18081');

    // 6) Send messages on a1 and a2 -> verify each routes strictly to its own OpenWA container!
    const send1 = await reqJson(base, 'POST', '/api/wa/send', { cookie, body: { account: 'a1', to: '15559990001@c.us', text: 'hi from slot1', requestId: 'req-slot1-0001' } });
    const send2 = await reqJson(base, 'POST', '/api/wa/send', { cookie, body: { account: 'a2', to: '15559990002@c.us', text: 'hi from slot2', requestId: 'req-slot2-0001' } });
    assert.equal(send1.status, 200);
    assert.equal(send2.status, 200);
    assert.match(send1.json.messageId, /^slot1_msg_/);
    assert.match(send2.json.messageId, /^slot2_msg_/);

    // 7) Webhook HMAC isolation: slot 2 hook signed with slot 1 secret MUST fail (401), signed with slot 2 secret succeeds!
    const hookBody = JSON.stringify({
      event: 'message.received',
      sessionId: s2.id,
      idempotencyKey: 'idem-slot2-1',
      timestamp: new Date().toISOString(),
      data: { id: 'wamid-s2-1', from: '15559990002@c.us', chatId: '15559990002@c.us', body: 'hello slot2', fromMe: false },
    });
    const badSig = await fetch(base + '/api/wa/hook/s2', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-openwa-signature': signHmac(hookBody, sec1) },
      body: hookBody,
    });
    assert.equal(badSig.status, 401, 'slot s2 webhook must reject slot 1 secret');
    const goodSig = await fetch(base + '/api/wa/hook/s2', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-openwa-signature': signHmac(hookBody, sec2) },
      body: hookBody,
    });
    assert.equal(goodSig.status, 200);
    assert.equal((await goodSig.json()).stored, true);

    // 8) GET /api/wa/slots reports both isolated slots, non-sensitive proxy mode (zero host/pass!), and sharedSlot=false
    const slotsRes = await reqJson(base, 'GET', '/api/wa/slots', { cookie });
    assert.equal(slotsRes.status, 200);
    assert.equal(slotsRes.json.slots.length, 2);
    assert.equal(slotsRes.json.accounts.find(a => a.account === 'a1').slot, '1');
    assert.equal(slotsRes.json.accounts.find(a => a.account === 'a2').slot, 's2');
    assert.equal(slotsRes.json.accounts.find(a => a.account === 'a2').proxy.enabled, true);
    assert.equal(JSON.stringify(slotsRes.json).includes('203.0.113.22'), false, 'agent /api/wa/slots must NEVER leak proxy host/IP');

    // 9) Simulate legacy 2-account container on slot 1 (insert legacy secondary account a3 directly into slot '1'),
    // verify sharedSlot=true, and test lossless POST /api/wa/migrate-slot to fresh slot s3!
    const ow3 = createFakeOpenwa('slot3');
    const p3 = await listenServer(ow3.server);
    try {
      const sec3 = '3'.repeat(64);
      fs.writeFileSync(path.join(tmp, 'openwa-mango-s3.env'), `OPENWA_BASE_URL=http://127.0.0.1:${p3}\nOPENWA_API_KEY=op3\nOPENWA_HOOK_URL=http://127.0.0.1:9999/api/wa/hook/s3\nOPENWA_HOOK_SECRET=${sec3}\n`);
      const legacySess = { id: 'slot1-legacy-a3', name: 'mango-a3', status: 'ready', phone: '15553330003', pushName: 'Legacy 2nd' };
      ow1.sessions.set(legacySess.id, legacySess);
      link.store.addAccount('a3', legacySess.id, 'hk-legacy', '1');
      link.store.keepChat('a3', '15558880001@c.us', 1700000000, true, true, false, false, 0);
      link.store.markMessage('a3', 'old-msg-1');

      const beforeMig = await reqJson(base, 'GET', '/api/wa/slots', { cookie });
      assert.equal(beforeMig.json.accounts.find(a => a.account === 'a3').sharedSlot, true);
      assert.equal(beforeMig.json.accounts.find(a => a.account === 'a1').sharedSlot, true);

      // Migrate a3 -> s3: old session logged out/deleted on slot 1, new QR session created on slot 3, chat & seen_message preserved!
      const mig = await reqJson(base, 'POST', '/api/wa/migrate-slot', { cookie, body: { account: 'a3', targetSlot: 's3' } });
      assert.equal(mig.status, 200);
      assert.equal(mig.json.slot, 's3');
      assert.equal(mig.json.previousSlot, '1');
      assert.equal(mig.json.state, 'scan');
      assert.equal(ow1.sessions.has('slot1-legacy-a3'), false, 'old legacy session removed from slot 1');
      assert.equal(ow3.sessions.size, 1, 'new session created on slot s3');
      assert.equal(link.store.account('a3').slot, 's3');
      assert.ok(link.store.chat('a3', '15558880001@c.us')?.imported, 'chat history preserved losslessly across migrate-slot');
      assert.equal(link.store.hasMessage('a3', 'old-msg-1'), true, 'seen_message preserved losslessly across migrate-slot');

      // health-audit checks all 3 slots cleanly with 0 errors & 0 warnings
      const audit = healthAudit.auditDataDir(tmp);
      assert.equal(audit.ok, true);
      assert.equal(audit.warnings.length, 0);
      assert.equal(audit.sites[0].waAccounts, 3);
      assert.equal(audit.sites[0].waSlots, 3);
    } finally {
      await closeServer(ow3.server);
    }
  } finally {
    if (prevEnv === undefined) delete process.env.WA_SCRM_OPENWA_ENV;
    else process.env.WA_SCRM_OPENWA_ENV = prevEnv;
    link.close();
    site.close();
    await closeServer(srv);
    await closeServer(ow1.server);
    await closeServer(ow2.server);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('multi-slot provisioner + master /api/auth/wa-slots RBAC, quota cap, and per-slot proxy API', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-multislot-prov-'));
  const ow1 = createFakeOpenwa('p-s1');
  const ow2 = createFakeOpenwa('p-s2');
  const ow1Port = await listenServer(ow1.server);
  const ow2Port = await listenServer(ow2.server);

  // Minimal fake Docker engine tracking containers & volumes
  const containers = new Map();
  const volumes = new Set();
  const docker = async (method, pathname, body) => {
    if (method === 'GET' && pathname.startsWith('/containers/json')) {
      return {
        status: 200,
        body: [...containers.entries()].map(([name, c]) => ({
          Id: name,
          Names: ['/' + name],
          Labels: c.spec.Labels,
          State: c.state,
          Status: c.state === 'running' ? 'Up 2 seconds (healthy)' : 'Exited (0) 1 second ago',
        })),
      };
    }
    let m;
    if (method === 'GET' && (m = pathname.match(/^\/volumes\/([^/?]+)$/))) {
      return { status: volumes.has(m[1]) ? 200 : 404, body: {} };
    }
    if (method === 'POST' && pathname === '/volumes/create') {
      volumes.add(body.Name);
      return { status: 201, body: { Name: body.Name } };
    }
    if (method === 'DELETE' && (m = pathname.match(/^\/volumes\/([^/?]+)$/))) {
      volumes.delete(m[1]);
      return { status: 204, body: null };
    }
    if (method === 'POST' && (m = pathname.match(/^\/containers\/create\?name=([^&]+)$/))) {
      containers.set(m[1], { spec: body, state: 'created' });
      return { status: 201, body: { Id: m[1] } };
    }
    if (method === 'GET' && (m = pathname.match(/^\/containers\/([^/]+)\/json$/))) {
      const c = containers.get(m[1]);
      if (!c) return { status: 404, body: {} };
      return { status: 200, body: { Config: { Env: c.spec.Env || [] }, State: { Running: c.state === 'running', Health: { Status: c.state === 'running' ? 'healthy' : '' } } } };
    }
    if (method === 'POST' && (m = pathname.match(/^\/containers\/([^/]+)\/start$/))) {
      const c = containers.get(m[1]);
      if (!c) return { status: 404, body: {} };
      c.state = 'running';
      return { status: 204, body: null };
    }
    if (method === 'POST' && (m = pathname.match(/^\/containers\/([^/]+)\/stop/))) {
      const c = containers.get(m[1]);
      if (!c) return { status: 404, body: {} };
      c.state = 'exited';
      return { status: 204, body: null };
    }
    if (method === 'DELETE' && (m = pathname.match(/^\/containers\/([^/?]+)/))) {
      containers.delete(m[1]);
      return { status: 204, body: null };
    }
    return { status: 404, body: {} };
  };

  const prov = provisionerMod.create({
    config: {
      secret: SECRET,
      runAs: '1000:1000',
      serverImage: 'wa-scrm-server:test',
      openwaImage: 'openwa:test',
      hostDataDir: tmp,
      dataDir: tmp,
      hostAiEnv: '',
      network: 'wa-scrm',
      openwaWebVersion: '',
      openwaWebVersionSha256: '',
      maxSites: 4,
      maxOpenwa: 8,
      minFreeMb: 1400,
      openwaMemoryMb: 3584,
      openwaSlotMemoryMb: 2048,
      serverMemoryMb: 512,
    },
    docker,
    freeMb: () => 8000,
    totalMb: () => 16000,
    openwaUrl: (_id, slot) => (slot === 's2' ? `http://127.0.0.1:${ow2Port}` : `http://127.0.0.1:${ow1Port}`),
    wait: () => Promise.resolve(),
  });
  const provServer = http.createServer(prov.handle);
  const provPort = await listenServer(provServer);
  const wsClient = provisionerMod.client({ url: `http://127.0.0.1:${provPort}`, secret: SECRET });

  const master = siteApi.create({ dir: tmp, siteId: 'master', workspaces: wsClient });
  await master.auth.createUser({ username: 'boss', name: 'Boss', role: 'admin', site: 'master', password: 'Password123!', mustChange: false });
  await master.auth.createUser({ username: 'tech', name: 'Tech', role: 'tech', site: 'master', password: 'Password123!', mustChange: false });
  await master.auth.createUser({ username: 'mango', name: 'Mango', role: 'agent', site: 'mango', password: 'Password123!', mustChange: false });
  await master.auth.createUser({ username: 'yang', name: 'Yang', role: 'agent', site: 'yang', password: 'Password123!', mustChange: false });

  // Provision mango primary site
  await wsClient.make('mango');
  for (let i = 0; i < 30; i++) {
    const l = await wsClient.list();
    if (l.sites.find(s => s.id === 'mango')?.state === 'ready') break;
    await new Promise(r => setTimeout(r, 20));
  }

  const masterServer = http.createServer((req, res) => master.handle(req, res, new URL(req.url, 'http://localhost').pathname));
  const masterPort = await listenServer(masterServer);
  const base = `http://127.0.0.1:${masterPort}`;

  try {
    const loginAs = async (username, techEndpoint = false) => {
      const r = await reqJson(base, 'POST', techEndpoint ? '/tech/api/auth/login' : '/api/auth/login', { body: { username, password: 'Password123!' } });
      assert.equal(r.status, 200);
      return (r.headers.getSetCookie?.() || [r.headers.get('set-cookie') || '']).map(c => c.split(';')[0]).join('; ');
    };
    const mangoCookie = await loginAs('mango');
    const bossCookie = await loginAs('boss');
    const techCookie = await loginAs('tech', true);

    // 1) Agent mango sees ONLY own site slots (default quota 2, used 1, canCreate true)
    const g0 = await reqJson(base, 'GET', '/api/auth/wa-slots', { cookie: mangoCookie });
    assert.equal(g0.status, 200);
    assert.equal(g0.json.siteId, 'mango');
    assert.equal(g0.json.maxSlots, 2);
    assert.equal(g0.json.usedSlots, 1);
    assert.equal(g0.json.canCreate, true);
    assert.equal(g0.json.sites, undefined, 'agent response must not expose other sites');

    // 2) Agent mango CANNOT create a slot for yang (403) and CANNOT change quota (403)
    const cross = await reqJson(base, 'POST', '/api/auth/wa-slots', { cookie: mangoCookie, body: { siteId: 'yang' } });
    assert.equal(cross.status, 403);
    const agentQuota = await reqJson(base, 'PUT', '/api/auth/wa-slots/quota', { cookie: mangoCookie, body: { defaultMaxSlots: 8 } });
    assert.equal(agentQuota.status, 403);

    // 3) Agent mango self-provisions slot s2 within default quota 2
    const c2 = await reqJson(base, 'POST', '/api/auth/wa-slots', { cookie: mangoCookie, body: {} });
    assert.equal(c2.status, 202);
    assert.equal(c2.json.slot, 's2');
    for (let i = 0; i < 30; i++) {
      const st = await reqJson(base, 'GET', '/api/auth/wa-slots', { cookie: mangoCookie });
      const s2 = st.json.slots.find(x => x.slot === 's2');
      if (s2?.state === 'ready' && s2?.envReady) break;
      await new Promise(r => setTimeout(r, 20));
    }
    assert.ok(containers.has('wa-scrm-openwa-mango-s2'));
    assert.equal(containers.get('wa-scrm-openwa-mango-s2').spec.HostConfig.Memory, 2048 * 1048576);
    assert.ok(fs.existsSync(path.join(tmp, 'openwa-mango-s2.env')));
    assert.ok(fs.existsSync(path.join(tmp, 'openwa-mango-s2.admin.key')));
    assert.ok(fs.readFileSync(path.join(tmp, 'openwa-mango-s2.env'), 'utf8').includes('/api/wa/hook/s2'));

    // 4) Third slot is BLOCKED by quota (409 slot-quota-reached)
    const c3Blocked = await reqJson(base, 'POST', '/api/auth/wa-slots', { cookie: mangoCookie, body: {} });
    assert.equal(c3Blocked.status, 409);
    assert.equal(c3Blocked.json.error, 'slot-quota-reached');

    // 5) Admin raises mango quota to 3 -> allowed; Tech configures independent proxy on mango:s2
    const qUp = await reqJson(base, 'PUT', '/api/auth/wa-slots/quota', { cookie: bossCookie, body: { siteId: 'mango', maxSlots: 3 } });
    assert.equal(qUp.status, 200);
    assert.equal(qUp.json.quota.sites.mango, 3);

    const pSave = await reqJson(base, 'PUT', '/tech/api/site/tech/proxies', {
      cookie: techCookie,
      body: { siteId: 'mango', slot: 's2', enabled: true, protocol: 'socks5', host: '203.0.113.55', port: 1080, username: 'u2', password: 'p2', syncOpenwa: false },
    });
    assert.equal(pSave.status, 200);
    assert.equal(pSave.json.proxyKey, 'mango:s2');

    const pList = await reqJson(base, 'GET', '/tech/api/site/tech/proxies?skipIp=1', { cookie: techCookie });
    assert.equal(pList.status, 200);
    const s1Row = pList.json.slots.find(x => x.proxyKey === 'mango');
    const s2Row = pList.json.slots.find(x => x.proxyKey === 'mango:s2');
    assert.ok(s1Row && s2Row);
    assert.equal(s1Row.relayPort, 18080);
    assert.equal(s2Row.relayPort, 18081);
    assert.equal(s1Row.config, null, 'slot 1 proxy remains independent (direct)');
    assert.equal(s2Row.config.host, '203.0.113.55', 'slot s2 has its own residential proxy');

    // 6) Stopping site stops BOTH slot 1 and slot s2; agent removing idle slot s2 cleans container, volume, env, admin key, and proxy entry!
    const stopped = await wsClient.stop('mango');
    assert.equal(stopped.state, 'stopped');
    assert.equal(containers.get('wa-scrm-openwa-mango').state, 'exited');
    assert.equal(containers.get('wa-scrm-openwa-mango-s2').state, 'exited');

    const rm2 = await reqJson(base, 'POST', '/api/auth/wa-slots/remove', { cookie: mangoCookie, body: { slot: 's2' } });
    assert.equal(rm2.status, 200);
    assert.equal(containers.has('wa-scrm-openwa-mango-s2'), false);
    assert.equal(volumes.has('wa-scrm-openwa-mango-s2'), false);
    assert.equal(fs.existsSync(path.join(tmp, 'openwa-mango-s2.env')), false);
    assert.equal(fs.existsSync(path.join(tmp, 'openwa-mango-s2.admin.key')), false);
    assert.equal(openwaProxy.readConfig(tmp).sites['mango:s2'], undefined);
  } finally {
    master.close();
    await closeServer(masterServer);
    await closeServer(provServer);
    await closeServer(ow1.server);
    await closeServer(ow2.server);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('createMultiSlotEgressRelay dynamically opens slot s2 port (basePort+1) and closes cleanly on removal', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-multislot-relay-'));
  // Pick a free ephemeral basePort with basePort+1 also free
  const probeSock = net.createServer();
  const basePort = await new Promise(resolve => probeSock.listen(0, '127.0.0.1', () => resolve(probeSock.address().port)));
  await new Promise(resolve => probeSock.close(resolve));
  const safeBase = basePort < 60000 ? basePort : 48120;

  const mgr = openwaProxy.createMultiSlotEgressRelay({
    dir: tmp,
    siteId: 'mango',
    host: '127.0.0.1',
    basePort: safeBase,
    disableTimers: true,
    onLog: () => {},
  });
  try {
    await mgr.ready;
    assert.equal(mgr.relays.has('1'), true);
    assert.equal(mgr.relays.has('s2'), false);

    // Hot-add slot s2 env file -> reconcile opens relay on safeBase + 1
    fs.writeFileSync(path.join(tmp, 'openwa-mango-s2.env'), 'OPENWA_BASE_URL=http://127.0.0.1:2785\n');
    mgr.reconcile();
    assert.equal(mgr.relays.has('s2'), true);
    await mgr.relays.get('s2').ready;
    assert.equal(mgr.relays.get('s2').port, safeBase + 1);
    assert.ok(fs.existsSync(path.join(tmp, 'openwa-proxy-state-mango-s2.json')));

    // Remove slot s2 env file -> reconcile stops relay and removes runtime state
    fs.rmSync(path.join(tmp, 'openwa-mango-s2.env'));
    mgr.reconcile();
    assert.equal(mgr.relays.has('s2'), false);
    assert.equal(fs.existsSync(path.join(tmp, 'openwa-proxy-state-mango-s2.json')), false);
  } finally {
    await mgr.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('duplicate-phone baseline hardening blocks cross-slot duplicate phone while preserving reconnect and health-audit flags duplicates', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-dup-phone-'));
  const ow1 = createFakeOpenwa('dup-s1');
  const ow2 = createFakeOpenwa('dup-s2');
  const p1 = await listenServer(ow1.server);
  const p2 = await listenServer(ow2.server);

  const sec1 = 'a'.repeat(64);
  const sec2 = 'b'.repeat(64);
  const prevEnv = process.env.WA_SCRM_OPENWA_ENV;
  delete process.env.WA_SCRM_OPENWA_ENV;

  fs.writeFileSync(path.join(tmp, 'openwa-lijun.env'), `OPENWA_BASE_URL=http://127.0.0.1:${p1}\nOPENWA_API_KEY=op1\nOPENWA_HOOK_URL=http://127.0.0.1:9999/api/wa/hook\nOPENWA_HOOK_SECRET=${sec1}\n`);
  fs.writeFileSync(path.join(tmp, 'openwa-lijun-s2.env'), `OPENWA_BASE_URL=http://127.0.0.1:${p2}\nOPENWA_API_KEY=op2\nOPENWA_HOOK_URL=http://127.0.0.1:9999/api/wa/hook/s2\nOPENWA_HOOK_SECRET=${sec2}\n`);

  const site = siteApi.create({ dir: tmp, siteId: 'lijun' });
  await site.auth.createUser({ username: 'lijun', name: 'Lijun', role: 'agent', site: 'lijun', password: 'Password123!', mustChange: false });
  const link = openwaLink.create({ dir: tmp, siteId: 'lijun', site, sync: { every: 0, pause: 0, delay: 0 }, isolateSlots: true });

  const srv = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname.startsWith('/api/wa/')) return link.handle(req, res, pathname);
    return site.handle(req, res, pathname);
  });
  const port = await listenServer(srv);
  const base = `http://127.0.0.1:${port}`;

  try {
    const login = await reqJson(base, 'POST', '/api/auth/login', { body: { username: 'lijun', password: 'Password123!' } });
    assert.equal(login.status, 200);
    const cookie = (login.headers.getSetCookie?.() || [login.headers.get('set-cookie') || '']).map(c => c.split(';')[0]).join('; ');

    // 1) Account a1 on slot 1 binds +14699452756 and is persisted in workspace doc, then disconnects (reconnect state)
    const r1 = await reqJson(base, 'POST', '/api/wa/link', { cookie, body: { account: 'a1' } });
    assert.equal(r1.status, 200);
    const s1 = [...ow1.sessions.values()][0];
    s1.status = 'ready';
    s1.phone = '14699452756';
    s1.pushName = 'Irene';
    const g1 = await reqJson(base, 'GET', '/api/wa/link?account=a1', { cookie });
    assert.equal(g1.status, 200);
    assert.equal(g1.json.state, 'online');

    const d0 = site.data.read();
    site.data.write({
      baseVersion: d0.version,
      by: 'lijun',
      set: {
        accounts: [{ id: 'a1', name: 'Irene', number: '+14699452756', state: 'reconnect', linked: true }],
      },
    });
    // Simulate slot 1 going disconnected (exactly the lijun incident!)
    s1.status = 'disconnected';
    s1.phone = '';

    // 2) Agent mistakenly clicks "Add Account" -> a2 lands on slot s2, scans the SAME phone 14699452756
    const r2 = await reqJson(base, 'POST', '/api/wa/link', { cookie, body: { account: 'a2' } });
    assert.equal(r2.status, 200);
    assert.equal(r2.json.state, 'scan');
    const s2 = [...ow2.sessions.values()][0];
    s2.status = 'ready';
    s2.phone = '14699452756';
    s2.pushName = 'Irene';

    // 2a) Webhook session.authenticated fires first -> blocked, session deleted, slot s2 freed, 0 events stored!
    const authHook = JSON.stringify({
      event: 'session.authenticated',
      sessionId: s2.id,
      idempotencyKey: 'idem-dup-auth-1',
      timestamp: new Date().toISOString(),
      data: { phone: '14699452756', pushName: 'Irene' },
    });
    const hookRes = await fetch(base + '/api/wa/hook/s2', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-openwa-signature': signHmac(authHook, sec2) },
      body: authHook,
    });
    assert.equal(hookRes.status, 200);
    const hookJson = await hookRes.json();
    assert.equal(hookJson.stored, false);
    assert.equal(hookJson.rejected, 'duplicate-phone');
    assert.equal(ow2.sessions.size, 0, 'duplicate session on slot s2 must be removed immediately');
    assert.equal(link.store.account('a2') || null, null, 'duplicate account row must be removed to release slot s2');

    // 2b) Browser's next GET /api/wa/link?account=a2 poll receives 409 duplicate-phone with existing account metadata!
    const pollDup = await reqJson(base, 'GET', '/api/wa/link?account=a2', { cookie });
    assert.equal(pollDup.status, 409);
    assert.equal(pollDup.json.error, 'duplicate-phone');
    assert.equal(pollDup.json.existingAccountId, 'a1');
    assert.equal(pollDup.json.existingAccountName, 'Irene');
    assert.equal(pollDup.json.existingNumber, '+14699452756');

    // 3) Also test poll-first race (no webhook): a3 scans same phone -> GET /api/wa/link itself blocks with 409 and frees slot s2!
    const r3 = await reqJson(base, 'POST', '/api/wa/link', { cookie, body: { account: 'a3' } });
    assert.equal(r3.status, 200);
    const s3 = [...ow2.sessions.values()][0];
    s3.status = 'ready';
    s3.phone = '14699452756';
    const pollDup3 = await reqJson(base, 'GET', '/api/wa/link?account=a3', { cookie });
    assert.equal(pollDup3.status, 409);
    assert.equal(pollDup3.json.error, 'duplicate-phone');
    assert.equal(pollDup3.json.existingAccountId, 'a1');
    assert.equal(ow2.sessions.size, 0);
    assert.equal(link.store.account('a3') || null, null);

    // 4) Reconnecting original account a1 with +14699452756 MUST succeed (never self-blocks!)
    s1.status = 'ready';
    s1.phone = '14699452756';
    const recon1 = await reqJson(base, 'GET', '/api/wa/link?account=a1', { cookie });
    assert.equal(recon1.status, 200);
    assert.equal(recon1.json.state, 'online');

    // 5) Binding a genuinely DIFFERENT phone on slot s2 MUST succeed!
    const r4 = await reqJson(base, 'POST', '/api/wa/link', { cookie, body: { account: 'a4' } });
    assert.equal(r4.status, 200);
    const s4 = [...ow2.sessions.values()][0];
    s4.status = 'ready';
    s4.phone = '15559998888';
    const ok4 = await reqJson(base, 'GET', '/api/wa/link?account=a4', { cookie });
    assert.equal(ok4.status, 200);
    assert.equal(ok4.json.state, 'online');

    // 6) health-audit catches duplicate phone numbers in workspace doc accounts and clears once deduplicated
    const d1 = site.data.read();
    site.data.write({
      baseVersion: d1.version,
      by: 'lijun',
      set: {
        accounts: [
          { id: 'a1', name: 'Irene', number: '+14699452756', state: 'online', linked: true },
          { id: 'a_dup', name: 'Irene', number: '+1 469-945-2756', state: 'reconnect', linked: true },
        ],
      },
    });
    const badAudit = healthAudit.auditDataDir(tmp);
    assert.equal(badAudit.sites[0].duplicateAccountPhones, 1);
    assert.ok(badAudit.warnings.some(w => w.includes('duplicate-account-phone(x1)')));

    const d2 = site.data.read();
    site.data.write({
      baseVersion: d2.version,
      by: 'lijun',
      set: {
        accounts: [
          { id: 'a1', name: 'Irene', number: '+14699452756', state: 'online', linked: true },
          { id: 'a4', name: 'Second', number: '+15559998888', state: 'online', linked: true },
        ],
      },
    });
    const cleanAudit = healthAudit.auditDataDir(tmp);
    assert.equal(cleanAudit.sites[0].duplicateAccountPhones, 0);
    assert.equal(cleanAudit.warnings.length, 0);
  } finally {
    if (prevEnv === undefined) delete process.env.WA_SCRM_OPENWA_ENV;
    else process.env.WA_SCRM_OPENWA_ENV = prevEnv;
    link.close();
    site.close();
    await closeServer(srv);
    await closeServer(ow1.server);
    await closeServer(ow2.server);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
