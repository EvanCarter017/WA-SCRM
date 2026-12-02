const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const storeJumps = require('./store-hooks.cjs');
const siteApi = require('./site-api.cjs');

test('store-jumps: records masked deep-link outcomes and aggregates 24h stats without storing plaintext phones', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scrm-store-jumps-'));
  let clock = Date.parse('2026-12-02T10:00:00.000Z');
  const store = storeJumps.create({ dir, now: () => (clock += 1000) });
  try {
    const r1 = store.record({ siteId: 'guanghui', username: 'guanghui', event: 'order_created', outcome: 'created', phone: '+17876744579', orderNumber: '#10482', amount: '382.00', currency: 'usd', store: 'vialcove.com', source: 'Facebook 广告' });
    const r2 = store.record({ siteId: 'guanghui', username: 'guanghui', event: 'abandoned_checkout', outcome: 'unregistered', phone: '+14085550000', orderNumber: 'CHK-88', amount: '99.00', currency: 'USD' });
    const r3 = store.record({ siteId: 'mango', username: 'mango', event: 'general', outcome: 'existing', phone: '+13105550199' });
    assert.equal(r1.ok, true);
    assert.equal(r2.seq, 2);
    assert.equal(r3.seq, 3);

    const st = store.stats();
    assert.deepEqual(st, { total: 3, created: 1, existing: 1, unregistered: 1, last24h: 3, sites: 2 });

    const logs = store.recentLogs(10);
    assert.equal(logs.length, 3);
    assert.equal(logs[2].phoneMask, '+1787****579');
    assert.equal(logs[2].currency, 'USD');
    assert(!JSON.stringify(logs).includes('7876744579'), 'must never retain plaintext customer phone');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP integration: agent logs deep-link outcome via /api/site/store-jump and Tech reads masked logs via /tech/api/site/tech/store-jumps', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scrm-store-jumps-http-'));
  const api = siteApi.create({ dir, siteId: 'master' });
  const srv = http.createServer((req, res) => api.handle(req, res, new URL(req.url, 'http://localhost').pathname));
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    await api.auth.createUser({ username: 'tech', name: 'Tech', role: 'tech', password: 'TechPass1234!', mustChange: false });
    await api.auth.createUser({ username: 'alice', name: 'Alice', role: 'agent', site: 'alice', password: 'AgentPass123!', mustChange: false });

    const login = async (pathUrl, body) => {
      const r = await fetch(base + pathUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify(body) });
      return r.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
    };
    const techCookie = await login('/tech/api/auth/login', { password: 'TechPass1234!' });
    const agentCookie = await login('/api/auth/login', { username: 'alice', password: 'AgentPass123!' });

    // Agent records deep-link jump outcome
    const postRes = await fetch(base + '/api/site/store-jump', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: agentCookie, Origin: base },
      body: JSON.stringify({ event: 'order_created', outcome: 'created', phone: '+17876744579', orderNumber: '#10482', amount: '382.00', currency: 'USD', source: '独立站' }),
    });
    assert.equal(postRes.status, 200);

    // Agent cannot read Tech log endpoint -> 403
    const agentForbidden = await fetch(base + '/api/site/tech/store-jumps', { headers: { Cookie: agentCookie } });
    assert.equal(agentForbidden.status, 403);

    // Tech reads masked logs via isolated /tech endpoint
    const techRes = await fetch(base + '/tech/api/site/tech/store-jumps', { headers: { Cookie: techCookie } });
    assert.equal(techRes.status, 200);
    const body = await techRes.json();
    assert.equal(body.stats.total, 1);
    assert.equal(body.stats.created, 1);
    assert.equal(body.logs[0].siteId, 'alice');
    assert.equal(body.logs[0].phoneMask, '+1787****579');
    assert(!JSON.stringify(body).includes('7876744579'));
  } finally {
    srv.closeAllConnections();
    srv.close();
    api.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
