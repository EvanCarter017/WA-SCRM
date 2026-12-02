const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openData } = require('./site-data.cjs');
const storeHooks = require('./store-hooks.cjs');

function makeFixture({ checkWaNumber = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scrm-store-hooks-'));
  const d1 = openData(path.join(dir, 'site-guanghui.db'));
  d1.write({
    baseVersion: 0,
    by: 'test',
    set: {
      accounts: [
        { id: 'acc_ptz', name: 'Ptz', number: '+13039444124' },
        { id: 'acc_madison', name: 'Madison Grace', number: '+14192104510' },
      ],
      'customers/c1': { id: 'c1', name: 'Existing Buyer', phone: '+17876744579', account: 'acc_ptz' },
    },
  });
  d1.close();

  const d2 = openData(path.join(dir, 'site-mango.db'));
  d2.write({
    baseVersion: 0,
    by: 'test',
    set: {
      accounts: [{ id: 'acc_mango', name: 'Mango WA', number: '+15550001122' }],
      'customers/c2': { id: 'c2', name: 'Mango Buyer', phone: '+12025550199', account: 'acc_mango' },
    },
  });
  d2.close();

  const auth = {
    listUsers: () => [
      { username: 'guanghui', name: '光辉', role: 'agent', site: 'guanghui', disabled: false },
      { username: 'mango', name: '芒果', role: 'agent', site: 'mango', disabled: false },
      { username: 'archived', name: '已停用', role: 'agent', site: 'archived', disabled: true },
      { username: 'tech', name: 'Tech', role: 'tech', site: null, disabled: false },
    ],
  };
  let clock = Date.parse('2026-12-02T08:00:00.000Z');
  const hooks = storeHooks.create({ dir, auth, now: () => (clock += 1000), checkWaNumber });
  return { dir, hooks, cleanup: () => { hooks.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('store-hooks: token binding, staff WA phone routing, explicit site, existing customer fallback, and dedup', async () => {
  const { hooks, cleanup } = makeFixture();
  try {
    // 1. Token bound to a single site (guanghui)
    const bound = hooks.createToken({ name: 'Guanghui Store', boundSite: 'guanghui', defaultStore: 'vialcove.com', by: 'tech' });
    assert(bound.token.startsWith('scrm_live_'));
    assert.equal(bound.item.boundSite, 'guanghui');
    const authBound = hooks.authenticate({ headers: { authorization: 'Bearer ' + bound.token } });
    assert.equal(authBound.id, bound.item.id);

    // Rejects wrong site with 403 site-mismatch
    await assert.rejects(() => hooks.ingest({ event: 'abandoned_checkout', site: 'mango', phone: '+14085550100' }, authBound), err => err.code === 'site-mismatch' && err.status === 403);

    // Routes to guanghui and picks exact WA account when waPhone is supplied
    const r1 = await hooks.ingest({
      event: 'abandoned_checkout',
      eventId: 'evt-001',
      waPhone: '+1 (419) 210-4510',
      customer: { phone: '+14085550100', name: 'Alice', email: 'alice@example.com' },
      order: { checkoutId: 'CHK-901', amount: 199.5, currency: 'usd', checkoutUrl: 'https://vialcove.com/c/901', items: [{ name: 'Starter Kit', qty: 2, price: 99.75 }] },
      tags: ['高意向'],
    }, authBound);
    assert.equal(r1.ok, true);
    assert.equal(r1.duplicate, false);
    assert.equal(r1.site, 'guanghui');
    assert.equal(r1.accountId, 'acc_madison');
    assert.equal(r1.routeBy, 'token');
    assert.equal(r1.orderNumber, 'CHK-901');

    // Duplicate eventId is idempotent
    const r1Dup = await hooks.ingest({ event: 'abandoned_checkout', eventId: 'evt-001', phone: '+14085550100' }, authBound);
    assert.equal(r1Dup.duplicate, true);
    assert.equal(r1Dup.seq, r1.seq);

    // 2. Global token routing by staff WA phone, explicit site, and existing customer phone
    const globalTok = hooks.createToken({ name: 'Global Hub', boundSite: '', by: 'tech' });
    const authGlobal = hooks.authenticate({ headers: { 'x-api-key': globalTok.token } });

    // Route by staff WA phone -> mango
    const r2 = await hooks.ingest({
      event: 'order_paid',
      waPhone: '+15550001122',
      phone: '+13105550123',
      name: 'Bob',
      orderNumber: '#10088',
      amount: '88.00',
      currency: 'USD',
    }, authGlobal);
    assert.equal(r2.site, 'mango');
    assert.equal(r2.accountId, 'acc_mango');
    assert.equal(r2.routeBy, 'wa-phone');

    // Unknown staff WA phone fails explicitly with 422
    await assert.rejects(() => hooks.ingest({ event: 'order_created', waPhone: '+19998887777', phone: '+13105550123' }, authGlobal), err => err.code === 'wa-phone-not-found' && err.status === 422);

    // Fallback to existing customer phone -> guanghui
    const r3 = await hooks.ingest({
      event: 'order_created',
      phone: '+1 (787) 674-4579',
      orderNumber: '#10089',
      amount: 120,
    }, authGlobal);
    assert.equal(r3.site, 'guanghui');
    assert.equal(r3.routeBy, 'existing-customer');
    assert.equal(r3.waCheck, 'existing');

    // Unroutable new customer without site/waPhone fails explicitly with 422
    await assert.rejects(() => hooks.ingest({ event: 'abandoned_checkout', phone: '+19175550199' }, authGlobal), err => err.code === 'route-unresolved' && err.status === 422);

    // 3. Per-site polling + ack + masked Tech Ops logs
    const polledG = hooks.pollForSite('guanghui', 0);
    assert.equal(polledG.events.length, 2);
    assert.equal(polledG.events[0].order.items[0].name, 'Starter Kit');
    assert.equal(polledG.events[0].store, 'vialcove.com');

    const acked = hooks.ackForSite('guanghui', polledG.last);
    assert.equal(acked.updated, 2);
    assert.equal(hooks.stats().pendingEvents, 1); // mango's r2 still pending

    const logs = hooks.recentLogs(10);
    assert.equal(logs.length, 3);
    assert(!JSON.stringify(logs).includes('14085550100'), 'logs must only carry masked phone');
    assert(!JSON.stringify(logs).includes(bound.token), 'logs must never carry plaintext token');

    // 4. Disabling token blocks authentication immediately
    hooks.updateToken(bound.item.id, 'disable');
    assert.throws(() => hooks.authenticate({ headers: { authorization: 'Bearer ' + bound.token } }), err => err.code === 'unauthorized' && err.status === 401);
  } finally {
    cleanup();
  }
});

test('store-hooks: unregistered WhatsApp phones are ignored and never queued to sub-sites, while registered phones pass with verified waChat', async () => {
  const probed = [];
  const { hooks, cleanup } = makeFixture({
    checkWaNumber: async ({ phoneDigits }) => {
      probed.push(phoneDigits);
      if (phoneDigits === '14085550001') return { exists: true, whatsappId: '14085550001@c.us' };
      if (phoneDigits === '14085550000') return { exists: false, whatsappId: null };
      return null;
    },
  });
  try {
    const bound = hooks.createToken({ name: 'Guanghui', boundSite: 'guanghui', by: 'tech' });
    const authBound = hooks.authenticate({ headers: { authorization: 'Bearer ' + bound.token } });

    // Unregistered phone -> skipped & ignored, NOT returned by pollForSite
    const unreg = await hooks.ingest({ event: 'abandoned_checkout', eventId: 'u-1', phone: '+14085550000', orderNumber: 'CHK-NO-WA' }, authBound);
    assert.equal(unreg.ok, true);
    assert.equal(unreg.skipped, true);
    assert.equal(unreg.reason, 'wa-not-registered');
    assert.equal(unreg.waRegistered, false);

    // Retry of same unregistered event returns duplicate + skipped without re-probing OpenWA
    const unregDup = await hooks.ingest({ event: 'abandoned_checkout', eventId: 'u-1', phone: '+14085550000', orderNumber: 'CHK-NO-WA' }, authBound);
    assert.equal(unregDup.duplicate, true);
    assert.equal(unregDup.skipped, true);
    assert.equal(unregDup.reason, 'wa-not-registered');
    assert.deepEqual(probed, ['14085550000']);

    // Registered phone -> queued with verified waChat
    const reg = await hooks.ingest({ event: 'order_paid', eventId: 'r-1', phone: '+14085550001', orderNumber: 'ORD-YES-WA' }, authBound);
    assert.equal(reg.ok, true);
    assert.equal(reg.skipped, false);
    assert.equal(reg.waRegistered, true);
    assert.equal(reg.waChat, '14085550001@c.us');

    // Existing customer phone -> bypasses OpenWA probe entirely
    const existing = await hooks.ingest({ event: 'order_created', eventId: 'e-1', phone: '+17876744579', orderNumber: 'ORD-OLD' }, authBound);
    assert.equal(existing.skipped, false);
    assert.equal(existing.waCheck, 'existing');
    assert.equal(probed.length, 2, 'existing customer must not hit OpenWA check');

    // Sub-site poll ONLY sees the 2 valid events (registered + existing), NEVER the unregistered one
    const polled = hooks.pollForSite('guanghui', 0);
    assert.equal(polled.events.length, 2);
    assert.equal(polled.events[0].order.number, 'ORD-YES-WA');
    assert.equal(polled.events[0].customer.waChat, '14085550001@c.us');
    assert.equal(polled.events[1].order.number, 'ORD-OLD');

    // Tech logs record all 3, with unregistered marked ignored_unregistered & counted in stats.ignoredCount
    const stats = hooks.stats();
    assert.equal(stats.totalEvents, 3);
    assert.equal(stats.ignoredCount, 1);
    assert.equal(stats.pendingEvents, 2);
    const logs = hooks.recentLogs(10);
    assert.equal(logs.find(l => l.orderNumber === 'CHK-NO-WA')?.status, 'ignored_unregistered');

    // Client-side fallback ack can also mark an unchecked event as ignored_unregistered
    const unchk = await hooks.ingest({ event: 'abandoned_checkout', eventId: 'c-1', phone: '+14085550009', orderNumber: 'CHK-FALLBACK' }, authBound);
    assert.equal(unchk.waCheck, 'unchecked');
    hooks.ackForSite('guanghui', unchk.seq, [unchk.seq]);
    assert.equal(hooks.recentLogs(10).find(l => l.orderNumber === 'CHK-FALLBACK')?.status, 'ignored_unregistered');
    assert.equal(hooks.stats().ignoredCount, 2);
  } finally {
    cleanup();
  }
});

test('HTTP integration: POST /api/hooks/store accepts Bearer without cookies, routes to agent sub-site, and enforces Tech Ops isolation', async () => {
  const http = require('node:http');
  const siteApi = require('./site-api.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scrm-store-http-'));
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

    // Create bound token via isolated /tech endpoint
    const made = await fetch(base + '/tech/api/site/tech/store-hooks/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: techCookie, Origin: base },
      body: JSON.stringify({ name: 'Test Shop', boundSite: 'alice', defaultStore: 'shop.test' }),
    });
    assert.equal(made.status, 200);
    const { token } = await made.json();
    assert(token.startsWith('scrm_live_'));

    // Unauthenticated push -> 401
    const unauth = await fetch(base + '/api/hooks/store', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'abandoned_checkout', phone: '+14085550111' }),
    });
    assert.equal(unauth.status, 401);

    // Cross-origin server-to-server push with Bearer token (NO cookies!) -> 200
    const pushed = await fetch(base + '/api/hooks/store', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, Origin: 'https://external-store.example' },
      body: JSON.stringify({
        event: 'abandoned_checkout',
        eventId: 'http-evt-1',
        customer: { phone: '+14085550111', name: 'Jane' },
        order: { number: 'CHK-77', amount: 59.9, currency: 'USD' },
      }),
    });
    assert.equal(pushed.status, 200);
    const pushBody = await pushed.json();
    assert.equal(pushBody.ok, true);
    assert.equal(pushBody.site, 'alice');

    // Agent polls & acks her own site's events
    const polled = await fetch(base + '/api/site/store-events?after=0', { headers: { Cookie: agentCookie } });
    assert.equal(polled.status, 200);
    const pollBody = await polled.json();
    assert.equal(pollBody.events.length, 1);
    assert.equal(pollBody.events[0].order.number, 'CHK-77');

    const acked = await fetch(base + '/api/site/store-events/ack', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: agentCookie, Origin: base },
      body: JSON.stringify({ seq: pollBody.last }),
    });
    assert.equal(acked.status, 200);

    // Tech sees masked log + applied status
    const overview = await fetch(base + '/tech/api/site/tech/store-hooks', { headers: { Cookie: techCookie } });
    assert.equal(overview.status, 200);
    const ovBody = await overview.json();
    assert.equal(ovBody.stats.totalEvents, 1);
    assert.equal(ovBody.stats.pendingEvents, 0);
    assert(ovBody.logs[0].appliedAt);
    assert(!JSON.stringify(ovBody).includes('14085550111'));
  } finally {
    srv.closeAllConnections();
    srv.close();
    api.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
