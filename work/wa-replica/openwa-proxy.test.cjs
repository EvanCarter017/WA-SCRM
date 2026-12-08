'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');

const openwaProxy = require('./openwa-proxy.cjs');
const siteApi = require('./site-api.cjs');
const siteAuth = require('./site-auth.cjs');

function makeTmp(prefix = 'wa-px-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function listenServer(srv, host = '127.0.0.1', port = 0) {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(port, host, () => {
      srv.off('error', reject);
      resolve(srv.address().port);
    });
  });
}

function closeServer(srv) {
  return new Promise(resolve => {
    try { srv.close(() => resolve()); } catch { resolve(); }
  });
}

// Simple TCP echo/banner target that returns a fixed response then closes or echoes
function createMockTarget(tag) {
  const srv = net.createServer(sock => {
    sock.on('error', () => {});
    sock.on('data', chunk => {
      sock.write(`${tag}:${chunk.toString('utf8')}`);
    });
  });
  return srv;
}

// Minimal HTTP CONNECT proxy with Basic auth and controllable failure flag
function createMockHttpProxy({ user, pass, tag = 'HTTP_PROXY' }) {
  let rejectAll = false;
  let hits = 0;
  const srv = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  srv.on('connect', (req, clientSock, head) => {
    clientSock.on('error', () => {});
    hits += 1;
    if (rejectAll) {
      clientSock.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    if (user || pass) {
      const expected = 'Basic ' + Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
      if (req.headers['proxy-authorization'] !== expected) {
        clientSock.end('HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\n\r\n');
        return;
      }
    }
    const [h, pStr] = String(req.url || '').split(':');
    const up = net.connect({ host: h, port: Number(pStr) }, () => {
      clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) up.write(head);
      up.on('data', d => clientSock.write(Buffer.from(`${tag}>` + d.toString('utf8'))));
      clientSock.pipe(up);
    });
    up.on('error', () => clientSock.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
    clientSock.on('close', () => up.destroy());
    up.on('close', () => clientSock.destroy());
  });
  return {
    server: srv,
    setReject: v => { rejectAll = Boolean(v); },
    getHits: () => hits,
  };
}

// Minimal RFC 1928 + RFC 1929 SOCKS5 proxy supporting IPv4 (0x01) & domain (0x03)
function createMockSocks5Proxy({ user, pass, tag = 'SOCKS5_PROXY', domainOverrideHost = '127.0.0.1' }) {
  let rejectAll = false;
  let hits = 0;
  let lastAtyp = null;
  let lastHost = null;
  const active = new Set();

  const srv = net.createServer(clientSock => {
    active.add(clientSock);
    clientSock.once('close', () => active.delete(clientSock));
    clientSock.on('error', () => {});
    hits += 1;
    if (rejectAll) {
      clientSock.destroy();
      return;
    }
    let stage = 'greet';
    let buf = Buffer.alloc(0);
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      try {
        while (true) {
          if (stage === 'greet') {
            if (buf.length < 2) return;
            const nMethods = buf[1];
            if (buf.length < 2 + nMethods) return;
            const methods = [...buf.subarray(2, 2 + nMethods)];
            buf = buf.subarray(2 + nMethods);
            if (user || pass) {
              if (!methods.includes(0x02)) {
                clientSock.end(Buffer.from([0x05, 0xff]));
                return;
              }
              clientSock.write(Buffer.from([0x05, 0x02]));
              stage = 'auth';
            } else {
              clientSock.write(Buffer.from([0x05, 0x00]));
              stage = 'req';
            }
          } else if (stage === 'auth') {
            if (buf.length < 2) return;
            const ulen = buf[1];
            if (buf.length < 2 + ulen + 1) return;
            const u = buf.subarray(2, 2 + ulen).toString('utf8');
            const plen = buf[2 + ulen];
            if (buf.length < 3 + ulen + plen) return;
            const p = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
            buf = buf.subarray(3 + ulen + plen);
            if (u !== user || p !== pass) {
              clientSock.end(Buffer.from([0x01, 0x01]));
              return;
            }
            clientSock.write(Buffer.from([0x01, 0x00]));
            stage = 'req';
          } else if (stage === 'req') {
            if (buf.length < 4) return;
            const atyp = buf[3];
            let host = '';
            let offset = 4;
            if (atyp === 0x01) {
              if (buf.length < 10) return;
              host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
              offset = 8;
            } else if (atyp === 0x03) {
              if (buf.length < 5) return;
              const dlen = buf[4];
              if (buf.length < 5 + dlen + 2) return;
              host = buf.subarray(5, 5 + dlen).toString('utf8');
              offset = 5 + dlen;
            } else {
              clientSock.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
              return;
            }
            const port = buf.readUInt16BE(offset);
            const rest = buf.subarray(offset + 2);
            buf = Buffer.alloc(0);
            lastAtyp = atyp;
            lastHost = host;
            clientSock.off('data', onData);
            const dialHost = atyp === 0x03 ? domainOverrideHost : host;
            const up = net.connect({ host: dialHost, port }, () => {
              clientSock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
              if (rest.length) up.write(rest);
              up.on('data', d => clientSock.write(Buffer.from(`${tag}>` + d.toString('utf8'))));
              clientSock.pipe(up);
            });
            up.on('error', () => clientSock.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])));
            clientSock.on('close', () => up.destroy());
            up.on('close', () => clientSock.destroy());
            return;
          }
        }
      } catch {
        clientSock.destroy();
      }
    };
    clientSock.on('data', onData);
  });

  return {
    server: srv,
    setReject: v => {
      rejectAll = Boolean(v);
      if (rejectAll) { for (const s of active) try { s.destroy(); } catch {} }
    },
    getHits: () => hits,
    getLast: () => ({ atyp: lastAtyp, host: lastHost }),
  };
}

function sendViaRelayConnect(relayPort, targetHost, targetPort, payload) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port: relayPort }, () => {
      sock.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`);
    });
    let headDone = false;
    let buf = '';
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('timeout')); }, 5000);
    sock.on('error', err => { clearTimeout(timer); reject(err); });
    sock.on('data', chunk => {
      buf += chunk.toString('utf8');
      if (!headDone) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const statusLine = buf.slice(0, buf.indexOf('\r\n'));
        const code = Number((statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/) || [])[1] || 0);
        if (code !== 200) {
          clearTimeout(timer);
          sock.destroy();
          return resolve({ status: code, data: '' });
        }
        headDone = true;
        buf = buf.slice(idx + 4);
        if (payload) sock.write(payload);
      }
      if (headDone && buf.length > 0) {
        clearTimeout(timer);
        sock.destroy();
        resolve({ status: 200, data: buf });
      }
    });
  });
}

test('parseProxyString & SSRF validation cover HTTP/HTTPS/SOCKS5/colon formats and block internal hosts', () => {
  assert.deepEqual(openwaProxy.parseProxyString('socks5h://alice:p%40ss%3A1@203.0.113.10:1080'), {
    protocol: 'socks5', host: '203.0.113.10', port: 1080, username: 'alice', password: 'p@ss:1',
  });
  assert.deepEqual(openwaProxy.parseProxyString('http://203.0.113.20:8080'), {
    protocol: 'http', host: '203.0.113.20', port: 8080, username: '', password: '',
  });
  assert.deepEqual(openwaProxy.parseProxyString('203.0.113.30:9001:bob:sec:ret', 'http'), {
    protocol: 'http', host: '203.0.113.30', port: 9001, username: 'bob', password: 'sec:ret',
  });
  assert.deepEqual(openwaProxy.parseProxyString('res.example.com:1080'), {
    protocol: 'socks5', host: 'res.example.com', port: 1080, username: '', password: '',
  });
  for (const bad of ['127.0.0.1', '169.254.169.254', '10.0.0.5', '172.18.0.12', '192.168.1.9', 'localhost', 'wa-scrm-site-mango', '::1', 'fe80::1']) {
    assert.throws(() => openwaProxy.validateUpstreamEndpoint({ protocol: 'socks5', host: bad, port: 1080 }), /内网|本机|Docker/);
  }
  assert.doesNotThrow(() => openwaProxy.validateUpstreamEndpoint({ protocol: 'socks5', host: '203.0.113.88', port: 1080, username: 'u', password: 'p' }));
});

test('Egress relay tunnels via authenticated HTTP proxy, fails over inline on 407/503, and enforces SSRF block', async () => {
  const dir = makeTmp();
  const target = createMockTarget('ORIGIN');
  const httpPx = createMockHttpProxy({ user: 'resuser', pass: 'respass' });
  const tPort = await listenServer(target);
  const pPort = await listenServer(httpPx.server);

  openwaProxy.updateGlobalConfig(dir, { probeIntervalSec: 15, probeTimeoutMs: 2500, failThreshold: 2, recoverThreshold: 2 });
  openwaProxy.updateSiteConfig(dir, 'mango', {
    enabled: true, protocol: 'http', host: '127.0.0.1', port: pPort, username: 'resuser', password: 'respass',
    failoverToDirect: true, autoRecover: true,
  }, { allowPrivateUpstream: true });

  const relay = openwaProxy.createSiteEgressRelay({
    dir, siteId: 'mango', host: '127.0.0.1', port: 0,
    allowPrivateTargets: true, plainProbe: true, disableTimers: true, onLog: () => {},
  });
  const rPort = await relay.ready;

  // Also create a production-mode SSRF relay (allowPrivateTargets=false)
  const ssrfRelay = openwaProxy.createSiteEgressRelay({
    dir, siteId: 'digua', host: '127.0.0.1', port: 0,
    allowPrivateTargets: false, disableTimers: true, onLog: () => {},
  });
  const srPort = await ssrfRelay.ready;

  try {
    // 1. Healthy HTTP proxy path
    const ok = await sendViaRelayConnect(rPort, '127.0.0.1', tPort, 'ping1');
    assert.equal(ok.status, 200);
    assert.equal(ok.data, 'HTTP_PROXY>ORIGIN:ping1');
    assert.equal(relay.snapshot().activeMode, 'proxy');

    // 2. Proxy returns 503 -> inline failover serves ping2 & ping3 directly, and transitions to fallback_direct at 2 failures
    httpPx.setReject(true);
    const f1 = await sendViaRelayConnect(rPort, '127.0.0.1', tPort, 'ping2');
    assert.equal(f1.data, 'ORIGIN:ping2', 'first failure falls back inline to datacenter direct');
    assert.equal(relay.snapshot().activeMode, 'proxy', 'still below failThreshold=2');

    const f2 = await sendViaRelayConnect(rPort, '127.0.0.1', tPort, 'ping3');
    assert.equal(f2.data, 'ORIGIN:ping3', 'second failure falls back inline');
    const stAfter = relay.snapshot();
    assert.equal(stAfter.activeMode, 'fallback_direct', 'switched to fallback_direct after 2 failures');
    assert.equal(stAfter.counters.failovers, 1);
    assert.equal(stAfter.counters.inlineFallbacks, 2);
    assert.equal(stAfter.events[0].kind, 'failover_to_direct');

    // 3. Subsequent request bypasses dead proxy completely (0 extra proxy hits)
    const hitsBefore = httpPx.getHits();
    const f3 = await sendViaRelayConnect(rPort, '127.0.0.1', tPort, 'ping4');
    assert.equal(f3.data, 'ORIGIN:ping4');
    assert.equal(httpPx.getHits(), hitsBefore, 'in fallback_direct, dead proxy is skipped with zero timeout delay');

    // 4. SSRF guard blocks AWS IMDS and loopback
    const imds = await sendViaRelayConnect(srPort, '169.254.169.254', 80, '');
    assert.equal(imds.status, 403);
    const loop = await sendViaRelayConnect(srPort, '127.0.0.1', tPort, '');
    assert.equal(loop.status, 403);
    const dockerHost = await sendViaRelayConnect(srPort, 'wa-scrm-master', 8080, '');
    assert.equal(dockerHost.status, 403);
  } finally {
    await relay.close();
    await ssrfRelay.close();
    await closeServer(httpPx.server);
    await closeServer(target);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});

test('Egress relay supports authenticated SOCKS5 with remote domain ATYP=0x03, auto-failover, hysteresis auto-recovery, strict mode, and dropDirectNonce', async () => {
  const dir = makeTmp();
  const target = createMockTarget('WA_ECHO');
  const s5 = createMockSocks5Proxy({ user: 's5u', pass: 's5p!@#' });
  const tPort = await listenServer(target);
  const sPort = await listenServer(s5.server);

  // Set global probeHost/probePort directly in config so runProbe dials our mock target via SOCKS5
  openwaProxy.writeConfig(dir, {
    version: 1,
    global: { probeIntervalSec: 15, probeTimeoutMs: 2500, failThreshold: 2, recoverThreshold: 2, probeHost: 'wa-probe.example.test', probePort: tPort, ipCheckIntervalSec: 3600 },
    sites: {
      guanghui: {
        enabled: true, protocol: 'socks5', host: '127.0.0.1', port: sPort, username: 's5u', password: 's5p!@#',
        failoverToDirect: true, autoRecover: true, dropDirectOnRecover: false, forceDirect: false,
      },
    },
  });

  const relay = openwaProxy.createSiteEgressRelay({
    dir, siteId: 'guanghui', host: '127.0.0.1', port: 0,
    allowPrivateTargets: true, plainProbe: true, ipEndpoints: [], disableTimers: true, onLog: () => {},
  });
  const rPort = await relay.ready;

  try {
    // 1. Authenticated SOCKS5 with domain name (ATYP=0x03 remote DNS!)
    const ok = await sendViaRelayConnect(rPort, 'web.whatsapp.test', tPort, 'hello');
    assert.equal(ok.status, 200);
    assert.equal(ok.data, 'SOCKS5_PROXY>WA_ECHO:hello');
    assert.deepEqual(s5.getLast(), { atyp: 0x03, host: 'web.whatsapp.test' });

    // 2. Kill SOCKS5 proxy -> 2 failed probes trigger failover_to_direct
    s5.setReject(true);
    const p1 = await relay.runProbe();
    assert.equal(p1.ok, false);
    assert.equal(relay.snapshot().activeMode, 'proxy');
    const p2 = await relay.runProbe();
    assert.equal(p2.ok, false);
    assert.equal(relay.snapshot().activeMode, 'fallback_direct');

    // Open a persistent direct tunnel while in fallback_direct
    const heldSock = net.connect({ host: '127.0.0.1', port: rPort }, () => {
      heldSock.write(`CONNECT 127.0.0.1:${tPort} HTTP/1.1\r\nHost: 127.0.0.1:${tPort}\r\n\r\n`);
    });
    await new Promise(resolve => heldSock.once('data', resolve));
    assert.ok(relay.snapshot().activeDirectTunnels >= 2, 'tracks live direct tunnel sockets');

    // 3. Bring SOCKS5 proxy back -> hysteresis requires 2 consecutive ok probes to recover
    s5.setReject(false);
    const r1 = await relay.runProbe();
    assert.equal(r1.ok, true);
    assert.equal(relay.snapshot().activeMode, 'fallback_direct', '1 ok probe stays in fallback_direct');
    const r2 = await relay.runProbe();
    assert.equal(r2.ok, true);
    assert.equal(relay.snapshot().activeMode, 'proxy', '2nd ok probe recovers to proxy');
    assert.equal(relay.snapshot().counters.recoveries, 1);

    // 4. bumpDropDirectNonce tears down held direct tunnel on hot reload
    const closedPromise = new Promise(resolve => heldSock.once('close', resolve));
    openwaProxy.bumpDropDirectNonce(dir, 'guanghui', { by: 'tech' });
    relay.reloadConfig({ force: true });
    await closedPromise;

    // 5. Strict mode (failoverToDirect=false) returns 502 instead of falling back
    openwaProxy.updateSiteConfig(dir, 'guanghui', { failoverToDirect: false }, { allowPrivateUpstream: true });
    relay.reloadConfig({ force: true });
    s5.setReject(true);
    const strictRes = await sendViaRelayConnect(rPort, '127.0.0.1', tPort, 'blocked');
    assert.equal(strictRes.status, 502);
  } finally {
    await relay.close();
    await closeServer(s5.server);
    await closeServer(target);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});

test('syncOpenwaSiteProxy only restarts active sessions (never wakes disconnected accounts) and never leaks residential credentials', async () => {
  const dir = makeTmp();
  const actions = [];
  const sessions = {
    'sess-online-1111': { id: 'sess-online-1111', status: 'ready', proxyUrl: null },
    'sess-dead-2222': { id: 'sess-dead-2222', status: 'disconnected', proxyUrl: null },
    'sess-qr-3333': { id: 'sess-qr-3333', status: 'qr_ready', proxyUrl: null },
  };
  const mockOpenwa = http.createServer(async (req, res) => {
    if (req.headers['x-api-key'] !== 'adm-secret-key') {
      res.writeHead(403); return res.end('{}');
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    actions.push({ method: req.method, url: req.url, body });
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

    if (req.method === 'GET' && req.url === '/api/sessions') return send(200, Object.values(sessions));
    const mPx = req.url.match(/^\/api\/sessions\/([^/]+)\/proxy$/);
    if (mPx) {
      const s = sessions[mPx[1]];
      if (req.method === 'GET') {
        const u = s.proxyUrl ? new URL(s.proxyUrl) : null;
        return send(200, { enabled: Boolean(u), proxyType: u ? u.protocol.replace(':', '') : null, proxyHost: u ? u.host : null, hasCredentials: false });
      }
      if (req.method === 'PATCH') {
        s.proxyUrl = body.proxyUrl;
        return send(200, { enabled: Boolean(s.proxyUrl), proxyHost: s.proxyUrl ? new URL(s.proxyUrl).host : null });
      }
    }
    const mCtl = req.url.match(/^\/api\/sessions\/([^/]+)\/(stop|start)$/);
    if (mCtl && req.method === 'POST') return send(200, { ok: true });
    res.writeHead(404); res.end('{}');
  });
  const owPort = await listenServer(mockOpenwa);
  fs.writeFileSync(path.join(dir, 'openwa-guanghui.env'), `OPENWA_BASE_URL=http://127.0.0.1:${owPort}\nOPENWA_API_KEY=op-key\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'openwa-guanghui.admin.key'), 'adm-secret-key\n', { mode: 0o600 });
  openwaProxy.updateSiteConfig(dir, 'guanghui', {
    enabled: true, protocol: 'socks5', host: '203.0.113.55', port: 1080, username: 'topuser', password: 'ULTRA_SECRET_PASSWORD',
  });

  try {
    const res = await openwaProxy.syncOpenwaSiteProxy({ dir, siteId: 'guanghui', bindRelay: true, reconnectActive: true, waitMs: 10 });
    assert.equal(res.ok, true);
    assert.equal(res.updatedCount, 3, 'all 3 sessions bound to internal relay in OpenWA DB');
    assert.equal(res.restartedCount, 1, 'ONLY the 1 active session is restarted');
    assert.equal(res.skippedInactive, 2, 'disconnected & qr_ready sessions are skipped');
    const serialized = JSON.stringify(actions);
    assert.equal(serialized.includes('ULTRA_SECRET_PASSWORD'), false, 'real proxy password NEVER sent to OpenWA');
    assert.equal(serialized.includes('203.0.113.55'), false, 'real residential IP only kept in openwa-proxies.json');
    assert.equal(sessions['sess-online-1111'].proxyUrl, 'http://wa-scrm-site-guanghui:18080');
    assert.equal(actions.some(a => a.url.includes('sess-dead-2222/start')), false, 'must NOT wake dead account');
    assert.equal(actions.some(a => a.url.includes('sess-qr-3333/start')), false, 'must NOT wake qr_ready account');
  } finally {
    await closeServer(mockOpenwa);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});

test('Tech API /api/site/tech/proxies enforces RBAC (403 agent/supervisor), masks passwords, preserves password on blank update, and exposes overview summary', async () => {
  const dir = makeTmp();
  const auth = siteAuth.openAuth(path.join(dir, 'auth.db'));
  await auth.createUser({ username: 'tech', name: 'Ops', role: 'tech', password: 'TechPass!12345', mustChange: false });
  await auth.createUser({ username: 'boss', name: 'Boss', role: 'supervisor', password: 'BossPass!12345', mustChange: false });
  await auth.createUser({ username: 'mango', name: 'Mango', role: 'agent', site: 'mango', password: 'AgentPass!1234', mustChange: false });
  auth.close();

  const api = siteApi.create({ dir, siteId: 'master' });
  const srv = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    api.handle(req, res, pathname);
  });
  const port = await listenServer(srv);
  const base = `http://127.0.0.1:${port}`;
  const reqJson = async (p, { method = 'GET', cookie = '', body } = {}) => {
    const r = await fetch(base + p, {
      method,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = r.headers.getSetCookie?.() || [];
    return { status: r.status, body: await r.json().catch(() => ({})), cookie: setCookie.map(c => c.split(';')[0]).join('; ') };
  };

  try {
    const techCk = (await reqJson('/tech/api/auth/login', { method: 'POST', body: { username: 'tech', password: 'TechPass!12345' } })).cookie;
    const bossCk = (await reqJson('/api/auth/login', { method: 'POST', body: { username: 'boss', password: 'BossPass!12345' } })).cookie;
    const agentCk = (await reqJson('/api/auth/login', { method: 'POST', body: { username: 'mango', password: 'AgentPass!1234' } })).cookie;

    // 1. RBAC 403 for agent & supervisor
    assert.equal((await reqJson('/api/site/tech/proxies?skipIp=1', { cookie: agentCk })).status, 403);
    assert.equal((await reqJson('/api/site/tech/proxies?skipIp=1', { cookie: bossCk })).status, 403);
    assert.equal((await reqJson('/api/site/tech/proxies', { method: 'PUT', cookie: bossCk, body: { siteId: 'mango', host: '203.0.113.1', port: 1080 } })).status, 403);

    // 2. Reject SSRF proxy host
    const bad = await reqJson('/tech/api/site/tech/proxies', {
      method: 'PUT', cookie: techCk,
      body: { siteId: 'mango', protocol: 'socks5', host: '169.254.169.254', port: 80, syncOpenwa: false },
    });
    assert.equal(bad.status, 400);

    // 3. Save valid proxy & verify password never returned in GET
    const put1 = await reqJson('/tech/api/site/tech/proxies', {
      method: 'PUT', cookie: techCk,
      body: { siteId: 'mango', protocol: 'socks5', host: '203.0.113.88', port: 1080, username: 'u_mango', password: 'SECRET_PASS_999', note: 'US-Ohio', syncOpenwa: false },
    });
    assert.equal(put1.status, 200);
    assert.equal(put1.body.config.hasPassword, true);
    assert.equal(JSON.stringify(put1.body).includes('SECRET_PASS_999'), false);

    // 4. Update note with blank password -> preserves stored password
    const put2 = await reqJson('/tech/api/site/tech/proxies', {
      method: 'PUT', cookie: techCk,
      body: { siteId: 'mango', note: 'US-Ohio-Renewed', password: '', syncOpenwa: false },
    });
    assert.equal(put2.status, 200);
    assert.equal(openwaProxy.readConfig(dir).sites.mango.password, 'SECRET_PASS_999');

    // 5. GET /tech/api/site/tech/proxies & overview summary
    const getRes = await reqJson('/tech/api/site/tech/proxies?skipIp=1', { cookie: techCk });
    assert.equal(getRes.status, 200);
    assert.equal(JSON.stringify(getRes.body).includes('SECRET_PASS_999'), false);
    const mRow = getRes.body.sites.find(s => s.siteId === 'mango');
    assert.equal(mRow.config.host, '203.0.113.88');
    assert.equal(mRow.config.note, 'US-Ohio-Renewed');

    const ov = await reqJson('/tech/api/site/tech/overview', { cookie: techCk });
    assert.equal(ov.status, 200);
    const ovMango = ov.body.ops.sites.find(s => s.siteId === 'mango');
    assert.equal(ovMango.proxy.enabled, true);
    assert.equal(ovMango.proxy.host, '203.0.113.88');

    // 6. Global policy update & drop_direct_tunnels nonce bump
    const gp = await reqJson('/tech/api/site/tech/proxies', {
      method: 'PUT', cookie: techCk,
      body: { global: { probeIntervalSec: 45, failThreshold: 3, recoverThreshold: 4 } },
    });
    assert.equal(gp.status, 200);
    assert.equal(gp.body.global.probeIntervalSec, 45);
    const drop = await reqJson('/tech/api/site/tech/proxies/apply', {
      method: 'POST', cookie: techCk,
      body: { siteId: 'mango', action: 'drop_direct_tunnels' },
    });
    assert.equal(drop.status, 200);
    assert.equal(drop.body.nonce, 1);
  } finally {
    api.close();
    await closeServer(srv);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});
