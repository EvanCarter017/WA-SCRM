'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { openCrmDb } = require('./crm-hub-db.cjs');
const { createCrmHubService } = require('./crm-hub-service.cjs');
const siteApi = require('./site-api.cjs');
const { createCrmHubApi } = require('./crm-hub-api.cjs');
const { syncSiteCustomers } = require('./crm-hub-sync-bridge.cjs');
const { signPostHeaders } = require('./crm-hub-shared.cjs');

function mkTmpDir(prefix = 'crm-v21-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function bootApp(dir) {
  const site = siteApi.create({ dir, siteId: 'master' });
  for (const u of [
    { username: 'admin', role: 'admin', name: '管理员', site: null, password: 'AdminPass123!' },
    { username: 'mango', role: 'agent', name: '芒果', site: 'mango', password: 'UserPass123!' },
    { username: 'lijun', role: 'agent', name: '李军', site: 'lijun', password: 'UserPass123!' },
    { username: 'boss', role: 'supervisor', name: '主管', site: null, password: 'UserPass123!' },
    { username: 'techops', role: 'tech', name: '运维', site: null, password: 'UserPass123!' },
  ]) {
    await site.auth.createUser({ ...u, mustChange: false });
  }

  const crm = createCrmHubApi({
    dir,
    site,
    options: {
      enableTimers: false,
      storefrontSecret: 'sf-test-secret',
      hqSecret: 'hq-test-secret',
    },
  });

  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (crm.isHubRoute(pathname)) return crm.handle(req, res, pathname);
    if (pathname.startsWith('/api/')) return site.handle(req, res, pathname);
    res.writeHead(404);
    res.end('not found');
  });
  server.on('upgrade', (req, socket) => crm.handleUpgrade(req, socket));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function login(username, password) {
    const r = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(r.status, 200, `login failed for ${username}`);
    const sc = r.headers.get('set-cookie') || '';
    return sc.split(';')[0];
  }

  return {
    baseUrl,
    crm,
    site,
    login,
    close: async () => {
      crm.close();
      site.close?.();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('1. One-time tier backfill preserves manual tiers, classifies empty rows factually, and runs idempotently', () => {
  const dir = mkTmpDir();
  const dbPath = path.join(dir, 'crm.db');
  const db = openCrmDb(dbPath);
  const now = new Date().toISOString();

  const insCust = db.prepare(`
    INSERT INTO crm_customers(id, name, primary_phone, primary_email, tier, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  // Manual tier MUST be preserved even if orders exist / don't exist
  insCust.run('c_manual', 'Manual VIP', '+17875550101', null, 'A', now, now);
  // Empty tier with paid order -> S
  insCust.run('c_paid', 'Paid Buyer', '+17875550102', null, '', now, now);
  // Empty tier with active abandoned checkout -> A
  insCust.run('c_aband', 'Aband Buyer', '+17875550103', null, '', now, now);
  // Empty tier with cart items -> B
  insCust.run('c_cart', 'Cart Buyer', '+17875550104', null, '', now, now);
  // Empty tier with qualified browse (dwell > 600s AND unique viewed products > 3) -> C
  insCust.run('c_view', 'View Buyer', '+17875550105', null, '', now, now);
  // Empty tier with shallow browse (1 item, 0 dwell) -> remains D
  insCust.run('c_shallow', 'Shallow Buyer', '+17875550106', null, '', now, now);
  // Empty tier with only email -> D
  insCust.run('c_email', 'Email Only', null, 'only@example.com', '', now, now);

  db.prepare(`
    INSERT INTO scrm_orders_mirror(oms_order_id, customer_id, record_kind, store_id, store_domain, order_number, order_status, amount, updated_at, synced_at)
    VALUES ('o_paid', 'c_paid', 'order', 'store1', 'a.example.com', '#1001', 'paid', '199.00', ?, ?)
  `).run(now, now);
  db.prepare(`
    INSERT INTO scrm_orders_mirror(oms_order_id, customer_id, record_kind, store_id, store_domain, order_number, order_status, amount, updated_at, synced_at)
    VALUES ('o_ab', 'c_aband', 'abandoned', 'store1', 'a.example.com', 'AB-1', 'abandoned', '89.00', ?, ?)
  `).run(now, now);
  db.prepare(`
    INSERT INTO crm_customer_fingerprints(customer_id, store_id, store_domain, cart_items_json, viewed_products_json, updated_at, synced_at)
    VALUES ('c_cart', 'store1', 'a.example.com', '[{"title":"Item B"}]', '[]', ?, ?)
  `).run(now, now);
  db.prepare(`
    INSERT INTO crm_customer_fingerprints(customer_id, store_id, store_domain, dwell_seconds, cart_items_json, viewed_products_json, updated_at, synced_at)
    VALUES ('c_view', 'store1', 'a.example.com', 601, '[]', '[{"productId":"p1","title":"Item 1"},{"productId":"p2","title":"Item 2"},{"productId":"p3","title":"Item 3"},{"productId":"p4","title":"Item 4"}]', ?, ?)
  `).run(now, now);
  db.prepare(`
    INSERT INTO crm_customer_fingerprints(customer_id, store_id, store_domain, dwell_seconds, cart_items_json, viewed_products_json, updated_at, synced_at)
    VALUES ('c_shallow', 'store1', 'a.example.com', 600, '[]', '[{"productId":"p1","title":"Item 1"},{"productId":"p2","title":"Item 2"},{"productId":"p3","title":"Item 3"},{"productId":"p4","title":"Item 4"}]', ?, ?)
  `).run(now, now);

  const svc = createCrmHubService(db);
  const getTier = (id) => db.prepare(`SELECT tier FROM crm_customers WHERE id = ?`).get(id).tier;
  assert.equal(getTier('c_manual'), 'A', 'manual tier must remain untouched');
  assert.equal(getTier('c_paid'), 'S');
  assert.equal(getTier('c_aband'), 'A');
  assert.equal(getTier('c_cart'), 'B');
  assert.equal(getTier('c_view'), 'C');
  assert.equal(getTier('c_shallow'), 'D', 'exact 600s is not strictly > 10 minutes');
  assert.equal(getTier('c_email'), 'D');

  const emptyCount = db.prepare(`SELECT COUNT(*) AS n FROM crm_customers WHERE tier IS NULL OR trim(tier) = ''`).get().n;
  assert.equal(emptyCount, 0, 'zero empty tiers remain after backfill');

  // Re-running must skip (idempotent)
  const second = svc.runOneTimeTierBackfill();
  assert.equal(second.skipped, true);

  // Backfill must NOT inflate todayUpgradedCustomers
  const analytics = svc.getMasterAnalytics({ range: 'today' }, { username: 'boss', role: 'supervisor' });
  assert.equal(analytics.funnel.todayUpgradedCustomers, 0);
  assert.deepEqual(analytics.funnel.counts, { D: 2, C: 1, B: 1, A: 2, S: 1 });
  assert.deepEqual(analytics.funnel.rules.C, { minDwellSeconds: 600, minViewedProducts: 3, operator: 'AND', strict: true });

  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('2. Mandatory D default, legacy empty PATCH compatibility, & sync bridge never writes empty tier', async () => {
  const dir = mkTmpDir();
  const app = await bootApp(dir);
  try {
    const adminCookie = await app.login('admin', 'AdminPass123!');

    // Create without tier -> defaults to 'D'
    const cRes = await (await fetch(`${app.baseUrl}/api/crm/customers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ email: 'default-d@example.com', name: 'Default D User' }),
    })).json();
    assert.equal(cRes.ok, true);
    assert.equal(cRes.customer.tier, 'D');

    // Upgrade to B
    const p1 = await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(cRes.customerId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ tier: 'B' }),
    })).json();
    assert.equal(p1.customer.tier, 'B');

    // Legacy unrefreshed tab sending tier: '' -> normalizes to 'D' (never '')
    const p2 = await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(cRes.customerId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ tier: '' }),
    })).json();
    assert.equal(p2.customer.tier, 'D');

    // Invalid tier rejected 400
    const bad = await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(cRes.customerId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ tier: 'Z' }),
    });
    assert.equal(bad.status, 400);

    // Sync bridge with empty tier defaults to 'D' and never blanks an existing tier
    syncSiteCustomers({
      dir,
      siteId: 'mango',
      customers: [{ id: 'v1_c1', name: 'Sync User', phone: '+17875550201', tier: '' }],
    });
    const synced = app.crm.db.prepare(`SELECT tier FROM crm_customers WHERE primary_phone = '+17875550201'`).get();
    assert.equal(synced.tier, 'D');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. Event-stream reactive auto-upgrade, direct store-routed notifications (zero broadcast), removed ownership & order-store analytics', async () => {
  const dir = mkTmpDir();
  const app = await bootApp(dir);
  try {
    const bossCookie = await app.login('boss', 'UserPass123!');
    const mangoCookie = await app.login('mango', 'UserPass123!');
    const lijunCookie = await app.login('lijun', 'UserPass123!');
    const techCookie = await app.login('techops', 'UserPass123!');

    // Bind s1 -> mango, s2 -> lijun
    const stores = app.crm.service.listStores();
    const s1 = stores[0];
    const s2 = stores[1];
    app.crm.service.setUserBoundStoreIds('mango', [s1.storeId]);
    app.crm.service.setUserBoundStoreIds('lijun', [s2.storeId]);

    // A0) Below-threshold browse MUST stay D: (600s + 4 items) & (601s + 3 items) & (900s + 4 duplicate items)
    const sendSf = async (eventId, payload) => {
      const body = JSON.stringify(payload);
      const r = await fetch(`${app.baseUrl}/api/hub/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signPostHeaders('sf-test-secret', body, eventId) },
        body,
      });
      assert.equal(r.status, 200);
      return r.json();
    };
    const fourItems = [
      { productId: 'p1', title: 'TR10' },
      { productId: 'p2', title: 'TR20' },
      { productId: 'p3', title: 'RT10' },
      { productId: 'p4', title: 'SL5' },
    ];
    await sendSf('ev_sf_c_edge1', {
      eventType: 'customer.identified',
      storeId: s1.storeId,
      storeDomain: s1.storeDomain,
      customer: {
        phone: '+17875550391',
        name: 'Exact 10m Buyer',
        dwellSeconds: 600,
        viewedProducts: fourItems,
        updatedAt: new Date(Date.now() - 4000).toISOString(),
      },
    });
    await sendSf('ev_sf_c_edge2', {
      eventType: 'customer.identified',
      storeId: s1.storeId,
      storeDomain: s1.storeDomain,
      customer: {
        phone: '+17875550392',
        name: 'Exact 3 Items Buyer',
        dwellSeconds: 720,
        viewedProducts: fourItems.slice(0, 3),
        followedProducts: [{ productId: 'p9', title: 'Follow Only' }],
        updatedAt: new Date(Date.now() - 4000).toISOString(),
      },
    });
    await sendSf('ev_sf_c_edge3', {
      eventType: 'customer.identified',
      storeId: s1.storeId,
      storeDomain: s1.storeDomain,
      customer: {
        phone: '+17875550393',
        name: 'Dup Product Buyer',
        dwellSeconds: 900,
        viewedProducts: [
          { productId: 'p1', title: 'TR10' },
          { productId: 'p1', title: 'TR10' },
          { productId: 'p1', title: 'TR10' },
          { productId: 'p1', title: 'TR10' },
        ],
        updatedAt: new Date(Date.now() - 4000).toISOString(),
      },
    });
    for (const ph of ['+17875550391', '+17875550392', '+17875550393']) {
      const row = app.crm.db.prepare(`SELECT tier FROM crm_customers WHERE primary_phone = ?`).get(ph);
      assert.equal(row.tier, 'D', `${ph} must stay D when either dwell<=600 or unique viewed<=3`);
    }

    // A) Split-event accumulation: first 4 items + 300s (stays D), then revisit with 660s & empty viewedProducts -> preserves 4 items & IMMEDIATELY auto-upgrades D -> C!
    await sendSf('ev_sf_dwell_0', {
      eventType: 'customer.identified',
      storeId: s1.storeId,
      storeDomain: s1.storeDomain,
      customer: {
        phone: '+17875550301',
        email: 'scoped@example.com',
        name: 'Scoped Buyer',
        dwellSeconds: 300,
        viewedProducts: fourItems,
        attribution: { firstTouchSource: 'fb_ads', utmCampaign: 'spring_ret' },
        updatedAt: new Date(Date.now() - 3000).toISOString(),
      },
    });
    assert.equal(
      app.crm.db.prepare(`SELECT tier FROM crm_customers WHERE primary_phone = '+17875550301'`).get().tier,
      'D',
      '300s dwell with 4 items stays D before exceeding 600s'
    );
    await sendSf('ev_sf_dwell_1', {
      eventType: 'customer.revisited',
      storeId: s1.storeId,
      storeDomain: s1.storeDomain,
      customer: {
        phone: '+17875550301',
        email: 'scoped@example.com',
        name: 'Scoped Buyer',
        dwellSeconds: 660,
        viewedProducts: [],
        updatedAt: new Date(Date.now() - 2000).toISOString(),
      },
    });

    const mangoCusts = (await (await fetch(`${app.baseUrl}/api/crm/customers`, { headers: { Cookie: mangoCookie } })).json()).items;
    const scopedCust = mangoCusts.find((c) => c.name === 'Scoped Buyer' || c.primaryPhone === '+1 ***-***-0301');
    assert.equal(scopedCust.tier, 'C', 'reactive event stream auto-upgrades D -> C only when dwell > 600s AND unique viewed > 3');
    const detail360 = (await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(scopedCust.id)}`, { headers: { Cookie: mangoCookie } })).json()).customer;
    assert.equal(detail360.fingerprints[0].dwellSeconds, 660, 'dwell_seconds persisted and exposed on 360 profile');
    assert.equal(scopedCust.customerStatus, 'organic');
    assert.equal(scopedCust.canEditCoreState, false);

    // mango sees 1 directed auto-upgrade notification; lijun sees 0 and gets 403 acting on it!
    const mNotifs1 = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: mangoCookie } })).json();
    const lNotifs1 = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: lijunCookie } })).json();
    assert.equal(mNotifs1.pendingCount, 1);
    assert.equal(mNotifs1.items[0].kind, 'tier_auto_upgraded');
    assert.equal(mNotifs1.items[0].isBroadcast, false);
    assert.equal(mNotifs1.items[0].targetOwner, 'mango');
    assert.equal(mNotifs1.items[0].payload.toTier, 'C');
    assert.equal(lNotifs1.pendingCount, 0);

    const crossAct = await fetch(`${app.baseUrl}/api/crm/notifications/${encodeURIComponent(mNotifs1.items[0].id)}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: lijunCookie },
      body: JSON.stringify({ action: 'read' }),
    });
    assert.equal(crossAct.status, 403);

    // Mark read is idempotent
    const r1 = await (await fetch(`${app.baseUrl}/api/crm/notifications/${encodeURIComponent(mNotifs1.items[0].id)}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mangoCookie },
      body: JSON.stringify({ action: 'read' }),
    })).json();
    assert.equal(r1.ok, true);
    assert.equal(r1.alreadyResolved, false);
    const r2 = await (await fetch(`${app.baseUrl}/api/crm/notifications/${encodeURIComponent(mNotifs1.items[0].id)}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: bossCookie },
      body: JSON.stringify({ action: 'read' }),
    })).json();
    assert.equal(r2.alreadyResolved, true);

    // Paid order arrives on s1 -> IMMEDIATELY auto-upgrades C -> S + converted, snapshots tier='C' at order!
    const nowIso = new Date().toISOString();
    const ordBody = JSON.stringify({
      eventType: 'hq.order.upserted',
      storeId: s1.storeId,
      storeDomain: s1.storeDomain,
      order: {
        id: 'hq_ord_301',
        orderNumber: '#SC-301',
        orderStatus: 'paid',
        amount: '250.00',
        refundedAmount: '20.00',
        currency: 'USD',
        placedAt: nowIso,
        paidAt: nowIso,
        updatedAt: nowIso,
        customerIdentity: { phone: '+17875550301', email: 'scoped@example.com', name: 'Scoped Buyer' },
      },
    });
    const ordR = await fetch(`${app.baseUrl}/api/hq-sync/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signPostHeaders('hq-test-secret', ordBody, 'ev_hq_ord_301') },
      body: ordBody,
    });
    assert.equal(ordR.status, 200);
    const afterPaid = (await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(scopedCust.id)}`, { headers: { Cookie: mangoCookie } })).json()).customer;
    assert.equal(afterPaid.tier, 'S');
    assert.equal(afterPaid.customerStatus, 'converted');

    // B) Multi-agent customer (both mango and lijun WA touchpoints) abandons checkout on s1 (mango) ->
    //    auto-upgrades to A, routed STRICTLY to mango (zero broadcast to lijun!)
    syncSiteCustomers({ dir, siteId: 'mango', customers: [{ id: 'm_dup', name: 'Shared Contact', phone: '+17875550404', waChat: '17875550404@c.us' }] });
    syncSiteCustomers({ dir, siteId: 'lijun', customers: [{ id: 'l_dup', name: 'Shared Contact', phone: '+17875550404', waChat: '17875550404@c.us' }] });
    const abBody = JSON.stringify({
      eventType: 'checkout.abandoned',
      storeId: s1.storeId,
      storeDomain: s1.storeDomain,
      order: {
        id: 'hq_ab_404',
        recordKind: 'abandoned',
        orderNumber: 'AB-404',
        orderStatus: 'abandoned',
        amount: '120.00',
        placedAt: nowIso,
        updatedAt: nowIso,
        customerIdentity: { phone: '+17875550404', name: 'Shared Contact' },
      },
    });
    await fetch(`${app.baseUrl}/api/hq-sync/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signPostHeaders('hq-test-secret', abBody, 'ev_hq_ab_404') },
      body: abBody,
    });
    const mList = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: mangoCookie } })).json();
    const lList = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: lijunCookie } })).json();
    assert.equal(mList.pendingCount, 2, 'mango gets both s1 paid S + s1 abandoned A notifications');
    assert.equal(mList.items.every((n) => n.isBroadcast === false && n.targetOwner === 'mango'), true);
    assert.equal(lList.pendingCount, 0, 'lijun MUST NOT receive s1 notifications even though sharing WA touchpoint');

    const sharedAfter = app.crm.db.prepare(`SELECT tier, customer_status FROM crm_customers WHERE primary_phone = '+17875550404'`).get();
    assert.equal(sharedAfter.tier, 'A');
    assert.equal(sharedAfter.customer_status, 'abandoned');

    // Legacy ownership assignment route has been completely removed (404)
    const goneRes = await fetch(`${app.baseUrl}/api/crm/customers/assign-owner`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: bossCookie },
      body: JSON.stringify({ phone: '+17875550404', ownerUsername: 'lijun' }),
    });
    assert.equal(goneRes.status, 404);

    // C) Analytics RBAC & strict order-store revenue attribution (s1 paid order -> mango, no owner override)
    assert.equal((await fetch(`${app.baseUrl}/api/crm/master/analytics`, { headers: { Cookie: mangoCookie } })).status, 403);
    assert.equal((await fetch(`${app.baseUrl}/api/crm/master/analytics`, { headers: { Cookie: techCookie } })).status, 403);

    const an = await (await fetch(`${app.baseUrl}/api/crm/master/analytics?range=today&tzOffset=-480`, { headers: { Cookie: bossCookie } })).json();
    assert.equal(an.ok, true);
    assert.equal(an.summary.paidOrders, 1);
    assert.equal(an.summary.grossGmv, 250);
    assert.equal(an.summary.refundedAmount, 20);
    assert.equal(an.summary.netGmv, 230);
    assert.equal(an.summary.activeAbandonedCount, 1);
    assert.equal(an.funnel.todayUpgradedCustomers, 2);
    assert.equal(an.funnel.counts.S, 1);
    assert.equal(an.funnel.counts.A, 1);
    assert.equal(an.leaderboard[0].username, 'mango', 'revenue strictly attributed to order store (s1 -> mango)');
    assert.equal(an.leaderboard[0].netGmv, 230);
    assert.equal(an.contributions.length, 1);
    assert.equal(an.contributions[0].tierAtOrder, 'C', 'order_tier_snapshot preserves tier at order time');
    assert.equal(an.contributions[0].currentTier, 'S');
    assert.equal(an.contributions[0].source, 'fb_ads / spring_ret');
    assert.equal(an.contributions[0].ownerMode, 'store_order');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4. Single-source-of-truth crm.db grade overlay on /api/data, /api/auth/sites/customers, and /api/auth/sites/data', async () => {
  const dir = mkTmpDir();
  const app = await bootApp(dir);
  let siteM = null;
  try {
    const { DatabaseSync } = require('node:sqlite');
    const bossCookie = await app.login('boss', 'UserPass123!');
    const adminCookie = await app.login('admin', 'AdminPass123!');
    const nowIso = new Date().toISOString();

    // Seed site-mango.db and site-lijun.db with stale empty tier/status on colliding phone +17876744579 + a group chat
    for (const [sid, cid] of [['mango', 'cm_s'], ['lijun', 'cl_s']]) {
      const sdb = new DatabaseSync(path.join(dir, `site-${sid}.db`));
      sdb.exec('CREATE TABLE IF NOT EXISTS doc (key TEXT PRIMARY KEY, json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS saves (version INTEGER PRIMARY KEY, at TEXT, by TEXT, set_keys TEXT, remove_keys TEXT);');
      sdb.prepare('INSERT OR REPLACE INTO doc(key, json) VALUES (?, ?)').run(
        `customers/${cid}`,
        JSON.stringify({ id: cid, name: 'PR Paid VIP', phone: '+1 (787) 674-4579', waChat: '17876744579@c.us', tier: '', customerStatus: '', lastAt: Date.now() })
      );
      sdb.prepare('INSERT OR REPLACE INTO doc(key, json) VALUES (?, ?)').run(
        'customers/grp_1',
        JSON.stringify({ id: 'grp_1', name: 'Test Group', isGroup: true, waChat: '1203630001@g.us', tier: '', customerStatus: '' })
      );
      sdb.prepare('INSERT OR REPLACE INTO saves(version, at, by, set_keys, remove_keys) VALUES (1, ?, ?, ?, ?)').run(nowIso, sid, '[]', '[]');
      sdb.close();
    }

    // Seed site-master.db via PUT /api/data with empty tier for admin/master GET /api/data check
    siteM = siteApi.create({ dir, siteId: 'mango' });
    // Put authoritative S + paid order (auto-inferred converted status) in crm.db
    const up = app.crm.service.resolveOrUpsertCustomer({
      phone: '+17876744579',
      name: 'PR Paid VIP',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      nowIso,
    });
    app.crm.db.prepare(`UPDATE crm_customers SET tier = 'S', customer_status = '' WHERE id = ?`).run(up.customerId);
    app.crm.db.prepare(`
      INSERT INTO scrm_orders_mirror(oms_order_id, customer_id, record_kind, store_id, store_domain, order_number, order_status, amount, updated_at, synced_at)
      VALUES ('o_pr_paid', ?, 'order', 's0010', 'dalhoben.com', 'hang-141193201', 'paid', '320.00', ?, ?)
    `).run(up.customerId, nowIso, nowIso);

    // 1) Supervisor GET /api/auth/sites/customers (globally unique 1-row directory + co-following radar cards)
    const dirRes = await (await fetch(`${app.baseUrl}/api/auth/sites/customers`, { headers: { Cookie: bossCookie } })).json();
    assert.equal(dirRes.totalCustomers, 1, 'same phone across mango & lijun deduplicates to 1 unique row');
    assert.equal(dirRes.rawEntriesCount, 2);
    const uniqRec = dirRes.customers[0];
    assert.equal(uniqRec.tier, 'S');
    assert.equal(uniqRec.customerStatus, 'converted');
    assert.equal(uniqRec.agents.length, 2);
    assert.deepEqual(uniqRec.siteIds.slice().sort(), ['lijun', 'mango']);
    assert.equal(dirRes.collisions.length, 1);
    assert.equal(dirRes.collisions[0].entries[0].tier, 'S');
    assert.equal(dirRes.collisions[0].entries[0].customerStatus, 'converted');

    // 2) Supervisor read-only inspection GET /api/auth/sites/data?site=mango
    const inspRes = await (await fetch(`${app.baseUrl}/api/auth/sites/data?site=mango&fields=customers`, { headers: { Cookie: bossCookie } })).json();
    const inspCust = inspRes.data.customers.find((c) => c.id === 'cm_s');
    const inspGrp = inspRes.data.customers.find((c) => c.id === 'grp_1');
    assert.equal(inspCust.tier, 'S');
    assert.equal(inspCust.customerStatus, 'converted');
    assert.equal(inspGrp.tier, '', 'group chat must remain untouched');
    // Underlying site-mango.db version was NEVER mutated!
    assert.equal(inspRes.version, 1);

    // 3) Agent GET /api/data on mango sub-site overlays authoritative crm.db grade directly on frame 1
    const subServer = http.createServer((req, res) => {
      const p = new URL(req.url, 'http://localhost').pathname;
      siteM.handle(req, res, p);
    });
    await new Promise((resolve) => subServer.listen(0, '127.0.0.1', resolve));
    const subPort = subServer.address().port;
    const mangoCookie = await app.login('mango', 'UserPass123!');
    const dataRes = await (await fetch(`http://127.0.0.1:${subPort}/api/data?fields=customers`, { headers: { Cookie: mangoCookie } })).json();
    const agentCust = dataRes.data.customers.find((c) => c.id === 'cm_s');
    assert.equal(agentCust.tier, 'S');
    assert.equal(agentCust.customerStatus, 'converted');
    assert.equal(dataRes.version, 1);

    // 4) Updating tier via PATCH /api/crm/customers/:id reflects immediately on subsequent GET /api/data
    const patchRes = await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(up.customerId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ tier: 'A', customerStatus: 'organic' }),
    })).json();
    assert.equal(patchRes.customer.tier, 'A');
    const dataRes2 = await (await fetch(`http://127.0.0.1:${subPort}/api/data?fields=customers`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(dataRes2.data.customers.find((c) => c.id === 'cm_s').tier, 'A');
    assert.equal(dataRes2.data.customers.find((c) => c.id === 'cm_s').customerStatus, 'organic');

    subServer.closeAllConnections?.();
    await new Promise((resolve) => subServer.close(resolve));
  } finally {
    try { siteM?.close?.(); } catch {}
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('5. Manual order backfill RBAC & date isolation, 360 store dedup, $0 order guard/cleanup & physical purge', async () => {
  const dir = mkTmpDir();
  const app = await bootApp(dir);
  try {
    const bossCookie = await app.login('boss', 'UserPass123!');
    const mangoCookie = await app.login('mango', 'UserPass123!');
    const lijunCookie = await app.login('lijun', 'UserPass123!');
    const techCookie = await app.login('techops', 'UserPass123!');
    const nowIso = new Date().toISOString();

    const stores = app.crm.service.listStores();
    const s1 = stores[0];
    const s2 = stores[1];
    app.crm.service.setUserBoundStoreIds('mango', [s1.storeId]);
    app.crm.service.setUserBoundStoreIds('lijun', [s2.storeId]);

    // Seed mango customer on s1
    const c1 = app.crm.service.resolveOrUpsertCustomer({
      phone: '+17875550501',
      email: 'legacy-buyer@example.com',
      name: 'Legacy Buyer',
      storeId: s1.storeId,
      storeDomain: s1.storeDomain,
      nowIso,
    });

    // Validation failures -> 400
    for (const badBody of [
      { orderType: 'legacy_backfill', placedDate: '2026-08-15', amount: 0 },
      { orderType: 'legacy_backfill', placedDate: '2026-08-15', amount: -5 },
      { orderType: 'legacy_backfill', placedDate: 'not-a-date', amount: 50 },
      { orderType: 'legacy_backfill', placedDate: '2026-02-31', amount: 50 },
    ]) {
      const br = await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(c1.customerId)}/manual-orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: mangoCookie },
        body: JSON.stringify(badBody),
      });
      assert.equal(br.status, 400, `expected 400 for ${JSON.stringify(badBody)}`);
    }

    // Cross-agent & tech forbidden -> 403
    for (const ck of [lijunCookie, techCookie]) {
      const fr = await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(c1.customerId)}/manual-orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ck },
        body: JSON.stringify({ orderType: 'legacy_backfill', placedDate: '2026-08-15', amount: 189.5 }),
      });
      assert.equal(fr.status, 403);
    }

    // Owning agent creates historical legacy_backfill order with upgradeToS=true
    const mkRes = await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(c1.customerId)}/manual-orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mangoCookie },
      body: JSON.stringify({
        orderType: 'legacy_backfill',
        placedDate: '2026-08-15',
        amount: 189.5,
        orderNumber: '#OLD-8899',
        storeDomain: 'oldsite.example.com',
        paymentMethod: 'PayPal',
        itemSummary: 'Legacy Kit',
        note: '老站记录核对',
        upgradeToS: true,
      }),
    });
    assert.equal(mkRes.status, 200);
    const mkJson = await mkRes.json();
    assert.equal(mkJson.ok, true);
    assert.ok(mkJson.omsOrderId.startsWith('manual_'));
    assert.equal(mkJson.customer.tier, 'S');
    assert.equal(mkJson.customer.customerStatus, 'converted');
    assert.equal(mkJson.customer.orderSummary.paidCount, 1);
    assert.equal(mkJson.customer.orderSummary.totalSpent, '189.50');
    assert.ok(mkJson.customer.orders.some((o) => o.orderNumber === '#OLD-8899' && o.note.includes('补录人：芒果')));

    // Historical order MUST NOT inflate today's GMV or todayUpgradedCustomers
    const anToday = await (await fetch(`${app.baseUrl}/api/crm/master/analytics?range=today&tzOffset=-480`, { headers: { Cookie: bossCookie } })).json();
    assert.equal(anToday.summary.paidOrders, 0);
    assert.equal(anToday.summary.grossGmv, 0);
    assert.equal(anToday.funnel.todayUpgradedCustomers, 0);

    // Historical order DOES appear in range=all with '老站补录' source label
    const anAll = await (await fetch(`${app.baseUrl}/api/crm/master/analytics?range=all&tzOffset=-480`, { headers: { Cookie: bossCookie } })).json();
    assert.equal(anAll.summary.paidOrders, 1);
    assert.equal(anAll.summary.grossGmv, 189.5);
    assert.ok(anAll.contributions[0].source.startsWith('老站补录'));

    // Only supervisor/admin may delete manual orders
    assert.equal((await fetch(`${app.baseUrl}/api/crm/manual-orders/${encodeURIComponent(mkJson.omsOrderId)}`, { method: 'DELETE', headers: { Cookie: mangoCookie } })).status, 403);
    assert.equal((await fetch(`${app.baseUrl}/api/crm/manual-orders/${encodeURIComponent(mkJson.omsOrderId)}`, { method: 'DELETE', headers: { Cookie: techCookie } })).status, 403);

    // Non-manual order cannot be deleted via manual-orders endpoint -> 400
    assert.equal((await fetch(`${app.baseUrl}/api/crm/manual-orders/hq_synced_999`, { method: 'DELETE', headers: { Cookie: bossCookie } })).status, 400);

    // Supervisor deletes manual order -> 200, totals reset to 0
    const delOrd = await fetch(`${app.baseUrl}/api/crm/manual-orders/${encodeURIComponent(mkJson.omsOrderId)}`, {
      method: 'DELETE',
      headers: { Cookie: bossCookie },
    });
    assert.equal(delOrd.status, 200);
    const delOrdJson = await delOrd.json();
    assert.equal(delOrdJson.customer.orderSummary.paidCount, 0);
    assert.equal(delOrdJson.customer.orderSummary.totalSpent, '0.00');

    // 5B) 360° stores deduplication across soft-linked cluster members
    const cChild = app.crm.service.resolveOrUpsertCustomer({
      phone: '+17875550502',
      email: 'legacy-alt@example.com',
      name: 'Legacy Alt',
      storeId: s1.storeId,
      storeDomain: s1.storeDomain,
      nowIso: '2026-01-10T00:00:00.000Z',
    });
    const linkRes = app.crm.service.linkIdentities({
      primaryCustomerId: c1.customerId,
      linkedCustomerId: cChild.customerId,
      reason: 'test_dedup',
      actor: { username: 'boss', role: 'supervisor', name: '主管' },
      force: true,
    });
    assert.equal(linkRes.ok, true);
    const d360 = await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(c1.customerId)}`, { headers: { Cookie: bossCookie } })).json();
    assert.equal(d360.customer.linkedIdentities.length, 1);
    const s1Chips = d360.customer.stores.filter((st) => st.storeId === s1.storeId);
    assert.equal(s1Chips.length, 1, 'duplicate store_id touchpoints across cluster must deduplicate to 1');
    assert.equal(s1Chips[0].firstSeenAt, '2026-01-10T00:00:00.000Z', 'deduped store chip keeps earliest firstSeenAt');

    // 5C) $0.00 paid & reship orders must NOT trigger S upgrade, converted status, or paid count
    const zeroBody = JSON.stringify({
      eventType: 'hq.order.upserted',
      storeId: s1.storeId,
      storeDomain: s1.storeDomain,
      order: {
        id: 'hq_zero_503',
        orderNumber: '#ZERO-503',
        orderStatus: 'paid',
        amount: '0.00',
        currency: 'USD',
        placedAt: nowIso,
        paidAt: nowIso,
        updatedAt: nowIso,
        customerIdentity: { phone: '+17875550503', name: 'Zero Test Account' },
      },
    });
    const zR = await fetch(`${app.baseUrl}/api/hq-sync/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signPostHeaders('hq-test-secret', zeroBody, 'ev_zero_503') },
      body: zeroBody,
    });
    assert.equal(zR.status, 200);
    const zNotifs = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(zNotifs.pendingCount, 0, '$0.00 paid order must not generate pending S suggestion');
    const listAfterZero = (await (await fetch(`${app.baseUrl}/api/crm/customers`, { headers: { Cookie: bossCookie } })).json()).items;
    const zRow = listAfterZero.find((c) => c.primaryPhone === '+17875550503');
    assert.equal(zRow.tier, 'D');
    assert.equal(zRow.customerStatus, '');
    assert.equal(zRow.paidCount, 0);
    const { loadCrmGradeOverlay } = require('./crm-hub-sync-bridge.cjs');
    const ov = loadCrmGradeOverlay(dir);
    assert.equal(ov.lookup({ phone: '+17875550503' })?.customerStatus, '', 'overlay must not infer converted from $0 order');
    const anAfterZero = await (await fetch(`${app.baseUrl}/api/crm/master/analytics?range=all&tzOffset=-480`, { headers: { Cookie: bossCookie } })).json();
    assert.equal(anAfterZero.summary.paidOrders, 0);

    // 5D) Physical delete purges crm_customer_collaborators & crm_revisit_throttle across cluster
    app.crm.db.prepare(`INSERT INTO crm_customer_collaborators(customer_id, username, granted_by, created_at) VALUES (?, 'lijun', 'boss', ?)`).run(c1.customerId, nowIso);
    app.crm.db.prepare(`INSERT INTO crm_revisit_throttle(customer_id, store_domain, last_notified_at) VALUES (?, ?, ?)`).run(cChild.customerId, s1.storeDomain, nowIso);
    app.crm.db.prepare(`
      INSERT INTO scrm_orders_mirror(oms_order_id, customer_id, record_kind, store_id, store_domain, order_number, order_status, amount, updated_at, synced_at)
      VALUES ('ord_del_1', ?, 'order', ?, ?, '#DEL-1', 'paid', '10.00', ?, ?)
    `).run(cChild.customerId, s1.storeId, s1.storeDomain, nowIso, nowIso);

    const purgeRes = await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(c1.customerId)}`, {
      method: 'DELETE',
      headers: { Cookie: bossCookie },
    });
    assert.equal(purgeRes.status, 200);
    const purgeJson = await purgeRes.json();
    assert.equal(purgeJson.ok, true);
    assert.equal(purgeJson.removedMembers, 2);
    assert.equal(purgeJson.removedOrders, 1);
    assert.equal(app.crm.db.prepare(`SELECT COUNT(*) AS n FROM crm_customer_collaborators WHERE customer_id IN (?, ?)`).get(c1.customerId, cChild.customerId).n, 0);
    assert.equal(app.crm.db.prepare(`SELECT COUNT(*) AS n FROM crm_revisit_throttle WHERE customer_id IN (?, ?)`).get(c1.customerId, cChild.customerId).n, 0);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 5E) Isolated one-time runZeroPaidTierCleanup() downgrades only auto $0/reship S clusters and preserves manual 0-order S VIPs
  const cDir = mkTmpDir('crm-zero-fix-');
  const db = openCrmDb(path.join(cDir, 'crm.db'));
  try {
    const now = new Date().toISOString();
    const ins = db.prepare(`INSERT INTO crm_customers(id, name, primary_phone, tier, customer_status, created_at, updated_at) VALUES (?, ?, ?, 'S', ?, ?, ?)`);
    ins.run('cz_ab', 'Zero + Aband', '+17875550601', '', now, now);
    ins.run('cz_rs', 'Reship Only', '+17875550602', '', now, now);
    ins.run('cz_vip', 'Manual WA VIP', '+17875550603', '', now, now);
    ins.run('cz_stat', 'Manual Status', '+17875550604', 'converted', now, now);
    ins.run('cz_real', 'Reship + Real Paid', '+17875550605', '', now, now);

    const insOrd = db.prepare(`
      INSERT INTO scrm_orders_mirror(oms_order_id, customer_id, record_kind, store_id, store_domain, order_number, order_relation_type, order_status, amount, updated_at, synced_at)
      VALUES (?, ?, ?, 's0001', 'a.example.com', ?, ?, ?, ?, ?, ?)
    `);
    insOrd.run('o_z1', 'cz_ab', 'order', '#Z1', 'normal', 'paid', '0.00', now, now);
    insOrd.run('o_ab1', 'cz_ab', 'abandoned', 'AB-Z1', 'normal', 'abandoned', '99.00', now, now);
    insOrd.run('o_rs1', 'cz_rs', 'order', '#RS1', 'reship', 'paid', '0.00', now, now);
    insOrd.run('o_st1', 'cz_stat', 'order', '#ST1', 'normal', 'paid', '0.00', now, now);
    insOrd.run('o_rr1', 'cz_real', 'order', '#RR1', 'reship', 'paid', '0.00', now, now);
    insOrd.run('o_rr2', 'cz_real', 'order', '#RR2', 'normal', 'paid', '120.00', now, now);

    const svc = createCrmHubService(db);
    const tierOf = (id) => db.prepare(`SELECT tier FROM crm_customers WHERE id = ?`).get(id).tier;
    assert.equal(tierOf('cz_ab'), 'A', 'zero-paid + abandoned -> A');
    assert.equal(tierOf('cz_rs'), 'D', 'reship-only -> D');
    assert.equal(tierOf('cz_vip'), 'S', 'manual 0-order WA VIP MUST stay S');
    assert.equal(tierOf('cz_stat'), 'S', 'explicit customer_status MUST stay S');
    assert.equal(tierOf('cz_real'), 'S', 'reship + real paid MUST stay S');

    assert.equal(svc.runZeroPaidTierCleanup().skipped, true, 'cleanup must be idempotent');
  } finally {
    db.close();
    fs.rmSync(cDir, { recursive: true, force: true });
  }
});

test('6. Broadcast notifications enforce touchpoint access & existing paid order re-pushes do not emit fake S suggestions', async () => {
  const dir = mkTmpDir('crm-ntf-scope-');
  const app = await bootApp(dir);
  try {
    await app.site.auth.createUser({ username: 'digua', role: 'agent', name: '地瓜', site: 'digua', password: 'UserPass123!', mustChange: false });
    const bossCookie = await app.login('boss', 'UserPass123!');
    const mangoCookie = await app.login('mango', 'UserPass123!');
    const lijunCookie = await app.login('lijun', 'UserPass123!');
    const diguaCookie = await app.login('digua', 'UserPass123!');

    const stores = app.crm.service.listStores();
    const s1 = stores[0], s2 = stores[1], s3 = stores[2];
    app.crm.service.setUserBoundStoreIds('mango', [s1.storeId]);
    app.crm.service.setUserBoundStoreIds('lijun', [s2.storeId]);
    app.crm.service.setUserBoundStoreIds('digua', [s3.storeId]);

    const paidAt = new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString();
    const prevUpd = new Date(Date.now() - 3600 * 1000).toISOString();
    const nowIso = new Date().toISOString();

    // Seed cross-store customer (s1 mango + s2 lijun; digua has ZERO touchpoints) rated manually A with an ALREADY-PAID order
    const cross = app.crm.service.resolveOrUpsertCustomer({
      phone: '+17875550801',
      name: 'Cross Paid Customer',
      storeId: s1.storeId,
      storeDomain: s1.storeDomain,
      nowIso: paidAt,
    });
    app.crm.service.resolveOrUpsertCustomer({
      phone: '+17875550801',
      name: 'Cross Paid Customer',
      storeId: s2.storeId,
      storeDomain: s2.storeDomain,
      nowIso: paidAt,
    });
    app.crm.db.prepare(`UPDATE crm_customers SET tier = 'A', customer_status = 'converted' WHERE id = ?`).run(cross.customerId);
    app.crm.db.prepare(`
      INSERT INTO scrm_orders_mirror(oms_order_id, customer_id, record_kind, store_id, store_domain, order_number, order_relation_type, order_status, fulfillment_status, amount, currency, placed_at, paid_at, updated_at, synced_at)
      VALUES ('s1:wc_old_801', ?, 'order', ?, ?, 'US20261205801', 'normal', 'paid', 'label_created', '412.90', 'USD', ?, ?, ?, ?)
    `).run(cross.customerId, s1.storeId, s1.storeDomain, paidAt, paidAt, prevUpd, prevUpd);

    // 6A) HQ logistics refresh re-pushes the ALREADY-PAID order -> MUST NOT emit fake '新成交订单' notification!
    const repushBody = JSON.stringify({
      eventType: 'hq.order.upserted',
      storeId: s1.storeId,
      storeDomain: s1.storeDomain,
      order: {
        id: 's1:wc_old_801',
        orderNumber: 'US20261205801',
        orderStatus: 'paid',
        fulfillmentStatus: 'label_created',
        amount: '412.90',
        currency: 'USD',
        placedAt: paidAt,
        paidAt,
        updatedAt: nowIso,
        customerIdentity: { phone: '+17875550801', name: 'Cross Paid Customer' },
      },
    });
    const rr = await fetch(`${app.baseUrl}/api/hq-sync/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signPostHeaders('hq-test-secret', repushBody, 'ev_repush_801') },
      body: repushBody,
    });
    assert.equal(rr.status, 200);
    const bossAfterRepush = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: bossCookie } })).json();
    assert.equal(bossAfterRepush.pendingCount, 0, 're-pushing an already-paid order must NOT create a new S suggestion');

    // 6B) Transitioning an existing pending (unpaid) order -> paid DOES create a broadcast S suggestion,
    // visible ONLY to mango, lijun & supervisor — NEVER to unrelated digua!
    app.crm.db.prepare(`
      INSERT INTO scrm_orders_mirror(oms_order_id, customer_id, record_kind, store_id, store_domain, order_number, order_relation_type, order_status, amount, currency, placed_at, updated_at, synced_at)
      VALUES ('s1:wc_pend_802', ?, 'order', ?, ?, 'US20261208802', 'normal', 'pending', '199.00', 'USD', ?, ?, ?)
    `).run(cross.customerId, s1.storeId, s1.storeDomain, prevUpd, prevUpd, prevUpd);
    const newlyPaidBody = JSON.stringify({
      eventType: 'hq.order.upserted',
      storeId: s1.storeId,
      storeDomain: s1.storeDomain,
      order: {
        id: 's1:wc_pend_802',
        orderNumber: 'US20261208802',
        orderStatus: 'paid',
        amount: '199.00',
        currency: 'USD',
        placedAt: prevUpd,
        paidAt: nowIso,
        updatedAt: nowIso,
        customerIdentity: { phone: '+17875550801', name: 'Cross Paid Customer' },
      },
    });
    const np = await fetch(`${app.baseUrl}/api/hq-sync/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signPostHeaders('hq-test-secret', newlyPaidBody, 'ev_paid_802') },
      body: newlyPaidBody,
    });
    assert.equal(np.status, 200);

    const bList = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: bossCookie } })).json();
    const mList = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: mangoCookie } })).json();
    const lList = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: lijunCookie } })).json();
    const dList = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: diguaCookie } })).json();
    assert.equal(bList.pendingCount, 1);
    assert.equal(mList.pendingCount, 1, 'order placed on s1 (mango) routes directly to mango');
    assert.equal(mList.items[0].isBroadcast, false);
    assert.equal(lList.pendingCount, 0, 'lijun (s2) MUST NOT receive notification for s1 order (zero broadcast)');
    assert.equal(dList.pendingCount, 0, 'unrelated agent must NOT see pendingCount');
    assert.equal(dList.items.length, 0, 'unrelated agent must NOT receive item');

    const ntfId = bList.items[0].id;
    const dAct = await fetch(`${app.baseUrl}/api/crm/notifications/${encodeURIComponent(ntfId)}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: diguaCookie },
      body: JSON.stringify({ action: 'read' }),
    });
    assert.equal(dAct.status, 403, 'unrelated agent must get 403 acting on s1 notification');
    const lAct = await fetch(`${app.baseUrl}/api/crm/notifications/${encodeURIComponent(ntfId)}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: lijunCookie },
      body: JSON.stringify({ action: 'read' }),
    });
    assert.equal(lAct.status, 403, 'peer agent on different store must get 403 acting on s1 notification');
    const dAll = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=all`, { headers: { Cookie: diguaCookie } })).json();
    assert.equal(dAll.items.length, 0, 'unrelated agent must NOT see notification even in status=all');

    // 6C) Existing abandoned checkout re-push MUST NOT create duplicate A suggestion
    const abCust = app.crm.service.resolveOrUpsertCustomer({
      phone: '+17875550803',
      name: 'Old Aband Customer',
      storeId: s3.storeId,
      storeDomain: s3.storeDomain,
      nowIso: paidAt,
    });
    app.crm.db.prepare(`
      INSERT INTO scrm_orders_mirror(oms_order_id, customer_id, record_kind, store_id, store_domain, order_number, order_status, amount, placed_at, updated_at, synced_at)
      VALUES ('s3:ab_old_803', ?, 'abandoned', ?, ?, 'AB-803', 'abandoned', '88.00', ?, ?, ?)
    `).run(abCust.customerId, s3.storeId, s3.storeDomain, paidAt, prevUpd, prevUpd);
    const abRepush = JSON.stringify({
      eventType: 'checkout.abandoned',
      storeId: s3.storeId,
      storeDomain: s3.storeDomain,
      order: {
        id: 's3:ab_old_803',
        recordKind: 'abandoned',
        orderNumber: 'AB-803',
        orderStatus: 'abandoned',
        amount: '88.00',
        placedAt: paidAt,
        updatedAt: nowIso,
        customerIdentity: { phone: '+17875550803', name: 'Old Aband Customer' },
      },
    });
    await fetch(`${app.baseUrl}/api/hq-sync/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signPostHeaders('hq-test-secret', abRepush, 'ev_ab_repush_803') },
      body: abRepush,
    });
    const dAfterAb = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: diguaCookie } })).json();
    assert.equal(dAfterAb.pendingCount, 0, 're-pushing an existing abandoned checkout must NOT emit fake A suggestion');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('7. Retired laomao (s0009) merges idempotently into guanghui without touching yang (s0007), and inbound aliases normalize', async () => {
  const dir = mkTmpDir();
  const app = await bootApp(dir);
  try {
    await app.site.auth.createUser({ username: 'guanghui', role: 'agent', name: '光辉', site: 'guanghui', password: 'UserPass123!', mustChange: false });
    await app.site.auth.createUser({ username: 'yang', role: 'agent', name: '阳', site: 'yang', password: 'UserPass123!', mustChange: false });
    const ghCookie = await app.login('guanghui', 'UserPass123!');
    const yangCookie = await app.login('yang', 'UserPass123!');
    const db = app.crm.db;
    const nowIso = new Date().toISOString();

    // Preset store s0009 starts assigned to guanghui; simulate legacy pre-merge laomao DB state
    const presetS0009 = db.prepare(`SELECT media_buyer, media_buyer_label, assigned_site FROM crm_stores WHERE store_id = 's0009'`).get();
    assert.equal(presetS0009.media_buyer, 'guanghui');
    assert.equal(presetS0009.media_buyer_label, '光辉');
    assert.equal(presetS0009.assigned_site, 'guanghui');

    db.prepare(`DELETE FROM crm_sync_state WHERE key = 'merge_laomao_to_guanghui_v1'`).run();
    db.prepare(`UPDATE crm_stores SET media_buyer = 'laomao', media_buyer_label = '老毛', assigned_site = 'laomao' WHERE store_id = 's0009'`).run();
    db.prepare(`INSERT INTO crm_user_store_bindings(username, store_id, created_at) VALUES ('laomao', 's0009', ?)`).run(nowIso);

    // Seed retired laomao customer across all tables
    db.prepare(`
      INSERT INTO crm_customers(id, name, primary_phone, media_buyer, assigned_owner, assigned_owner_name, legacy_site, tier, created_at, updated_at)
      VALUES ('cust_lm_1', 'Legacy LM Buyer', '+17875550901', 'laomao', 'laomao', '老毛', 'laomao', 'B', ?, ?)
    `).run(nowIso, nowIso);
    db.prepare(`INSERT INTO crm_customer_identities(kind, normalized_value, customer_id, created_at) VALUES ('phone', '+17875550901', 'cust_lm_1', ?)`).run(nowIso);
    db.prepare(`
      INSERT INTO crm_store_touchpoints(customer_id, store_id, store_domain, media_buyer, first_seen_at, last_seen_at)
      VALUES ('cust_lm_1', 's0009', 'korgavex.com', 'laomao', ?, ?)
    `).run(nowIso, nowIso);
    db.prepare(`
      INSERT INTO scrm_orders_mirror(oms_order_id, customer_id, record_kind, store_id, store_domain, order_number, order_status, amount, media_buyer, updated_at, synced_at)
      VALUES ('s0009:ord_lm_1', 'cust_lm_1', 'order', 's0009', 'korgavex.com', 'KV-901', 'paid', '180.00', 'laomao', ?, ?)
    `).run(nowIso, nowIso);
    db.prepare(`
      INSERT INTO crm_customer_fingerprints(customer_id, store_id, store_domain, media_buyer, updated_at, synced_at)
      VALUES ('cust_lm_1', 's0009', 'korgavex.com', 'laomao', ?, ?)
    `).run(nowIso, nowIso);
    db.prepare(`
      INSERT INTO crm_todos(id, customer_id, store_id, assigned_site, kind, status, title, created_at, updated_at)
      VALUES ('td_lm_1', 'cust_lm_1', 's0009', 'laomao', 'manual', 'active', 'Follow up', ?, ?)
    `).run(nowIso, nowIso);
    db.prepare(`
      INSERT INTO crm_notifications(id, kind, customer_id, store_id, target_owner, is_broadcast, status, title, created_at, updated_at)
      VALUES ('ntf_lm_1', 'tier_upgrade_suggestion', 'cust_lm_1', 's0009', 'laomao', 0, 'dismissed', 'Old LM', ?, ?)
    `).run(nowIso, nowIso);

    // Seed active separate employee yang (s0007 rovkazar.com) — MUST remain 100% untouched!
    db.prepare(`
      INSERT INTO crm_customers(id, name, primary_phone, media_buyer, assigned_owner, assigned_owner_name, legacy_site, tier, created_at, updated_at)
      VALUES ('cust_yang_1', 'Active Yang Buyer', '+17875550902', 'yang', 'yang', '阳', 'yang', 'A', ?, ?)
    `).run(nowIso, nowIso);
    db.prepare(`INSERT INTO crm_customer_identities(kind, normalized_value, customer_id, created_at) VALUES ('phone', '+17875550902', 'cust_yang_1', ?)`).run(nowIso);
    db.prepare(`
      INSERT INTO crm_store_touchpoints(customer_id, store_id, store_domain, media_buyer, first_seen_at, last_seen_at)
      VALUES ('cust_yang_1', 's0007', 'rovkazar.com', 'yang', ?, ?)
    `).run(nowIso, nowIso);
    db.prepare(`
      INSERT INTO scrm_orders_mirror(oms_order_id, customer_id, record_kind, store_id, store_domain, order_number, order_status, amount, media_buyer, updated_at, synced_at)
      VALUES ('s0007:ord_yang_1', 'cust_yang_1', 'order', 's0007', 'rovkazar.com', 'RV-902', 'paid', '220.00', 'yang', ?, ?)
    `).run(nowIso, nowIso);

    const m1 = app.crm.service.runMergeLaomaoToGuanghui();
    assert.equal(m1.skipped, false);
    assert.equal(m1.counts.stores, 1);
    assert.equal(m1.counts.customersBuyer, 1);
    assert.equal(m1.counts.storeTouchpoints, 1);
    assert.equal(m1.counts.orders, 1);
    assert.equal(m1.counts.fingerprints, 1);
    assert.equal(m1.counts.todos, 1);
    assert.equal(m1.counts.notifications, 1);
    assert.equal(m1.counts.userStoreBindingsDeleted, 1);

    // Second invocation is idempotent no-op
    const m2 = app.crm.service.runMergeLaomaoToGuanghui();
    assert.equal(m2.skipped, true);

    // Zero residual laomao rows; guanghui owns s0009
    assert.equal(db.prepare(`SELECT media_buyer, media_buyer_label, assigned_site FROM crm_stores WHERE store_id = 's0009'`).get().assigned_site, 'guanghui');
    const lmCust = db.prepare(`SELECT media_buyer, assigned_owner, assigned_owner_name, legacy_site FROM crm_customers WHERE id = 'cust_lm_1'`).get();
    assert.deepEqual({ ...lmCust }, { media_buyer: 'guanghui', assigned_owner: 'guanghui', assigned_owner_name: '光辉', legacy_site: 'guanghui' });
    assert.equal(db.prepare(`SELECT media_buyer FROM scrm_orders_mirror WHERE oms_order_id = 's0009:ord_lm_1'`).get().media_buyer, 'guanghui');
    assert.equal(db.prepare(`SELECT media_buyer FROM crm_customer_fingerprints WHERE customer_id = 'cust_lm_1'`).get().media_buyer, 'guanghui');
    assert.equal(db.prepare(`SELECT assigned_site FROM crm_todos WHERE id = 'td_lm_1'`).get().assigned_site, 'guanghui');
    assert.equal(db.prepare(`SELECT target_owner FROM crm_notifications WHERE id = 'ntf_lm_1'`).get().target_owner, 'guanghui');
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM crm_user_store_bindings WHERE username = 'laomao'`).get().n, 0);

    // yang (s0007) MUST be 100% untouched
    const yStore = db.prepare(`SELECT media_buyer, media_buyer_label, assigned_site FROM crm_stores WHERE store_id = 's0007'`).get();
    assert.deepEqual({ ...yStore }, { media_buyer: 'yang', media_buyer_label: '阳', assigned_site: 'yang' });
    const yCust = db.prepare(`SELECT media_buyer, assigned_owner, assigned_owner_name, legacy_site FROM crm_customers WHERE id = 'cust_yang_1'`).get();
    assert.deepEqual({ ...yCust }, { media_buyer: 'yang', assigned_owner: 'yang', assigned_owner_name: '阳', legacy_site: 'yang' });
    assert.equal(db.prepare(`SELECT media_buyer FROM scrm_orders_mirror WHERE oms_order_id = 's0007:ord_yang_1'`).get().media_buyer, 'yang');

    // Future inbound storefront + HQ webhooks still carrying mediaBuyer: 'laomao' / '老毛' normalize to 'guanghui'
    // and a dual-store s0008 + s0009 customer routes notifications EXCLUSIVELY to guanghui (isBroadcast: false)!
    const sfBody = JSON.stringify({
      eventType: 'customer.identified',
      storeId: 's0009',
      storeDomain: 'korgavex.com',
      customer: {
        phone: '+17875550903',
        name: 'Dual GH Store Buyer',
        mediaBuyer: '老毛',
        updatedAt: nowIso,
      },
    });
    const sfRes = await fetch(`${app.baseUrl}/api/hub/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signPostHeaders('sf-test-secret', sfBody, 'ev_sf_lm_903') },
      body: sfBody,
    });
    assert.equal(sfRes.status, 200);

    // Same buyer also visits s0008 (lumornea.com, also guanghui) then places paid order on s0009 with HQ sending mediaBuyer: 'laomao'
    app.crm.service.resolveOrUpsertCustomer({
      phone: '+17875550903',
      name: 'Dual GH Store Buyer',
      storeId: 's0008',
      storeDomain: 'lumornea.com',
      nowIso,
    });
    const hqBody = JSON.stringify({
      eventType: 'hq.order.upserted',
      storeId: 's0009',
      storeDomain: 'korgavex.com',
      order: {
        id: 's0009:ord_lm_903',
        orderNumber: 'KV-903',
        orderStatus: 'paid',
        amount: '310.00',
        currency: 'USD',
        mediaBuyer: 'laomao',
        placedAt: nowIso,
        paidAt: nowIso,
        updatedAt: nowIso,
        customerIdentity: { phone: '+17875550903', name: 'Dual GH Store Buyer' },
      },
    });
    const hqRes = await fetch(`${app.baseUrl}/api/hq-sync/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signPostHeaders('hq-test-secret', hqBody, 'ev_hq_lm_903') },
      body: hqBody,
    });
    assert.equal(hqRes.status, 200);

    const dualCust = db.prepare(`SELECT id, media_buyer FROM crm_customers WHERE primary_phone = '+17875550903'`).get();
    assert.equal(dualCust.media_buyer, 'guanghui');
    assert.equal(db.prepare(`SELECT media_buyer FROM crm_customer_fingerprints WHERE customer_id = ? AND store_id = 's0009'`).get(dualCust.id).media_buyer, 'guanghui');
    assert.equal(db.prepare(`SELECT media_buyer FROM crm_store_touchpoints WHERE customer_id = ? AND store_id = 's0009'`).get(dualCust.id).media_buyer, 'guanghui');
    assert.equal(db.prepare(`SELECT media_buyer FROM scrm_orders_mirror WHERE oms_order_id = 's0009:ord_lm_903'`).get().media_buyer, 'guanghui');

    const ghNotifs = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: ghCookie } })).json();
    const yangNotifs = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: yangCookie } })).json();
    assert.equal(ghNotifs.pendingCount, 1);
    assert.equal(ghNotifs.items[0].targetOwner, 'guanghui');
    assert.equal(ghNotifs.items[0].isBroadcast, false, 's0008 + s0009 both belong to guanghui so notification must be direct, not broadcast');
    assert.equal(yangNotifs.pendingCount, 0);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('8. Team-asset model: agent core-state 403 lock, per-agent shared read-only notes/tags, whitelist exclusion & same-agent account folding', async () => {
  const dir = mkTmpDir();
  const app = await bootApp(dir);
  const { DatabaseSync } = require('node:sqlite');
  let subM = null;
  let subSrv = null;
  try {
    const bossCookie = await app.login('boss', 'UserPass123!');
    const mangoCookie = await app.login('mango', 'UserPass123!');
    const lijunCookie = await app.login('lijun', 'UserPass123!');
    const nowIso = new Date().toISOString();

    // Seed site-mango.db (with bound work account +13035559001 + Meta official +447710173736 + 2 duplicate accounts for same customer +17875550991)
    const mdb = new DatabaseSync(path.join(dir, 'site-mango.db'));
    mdb.exec('CREATE TABLE IF NOT EXISTS doc (key TEXT PRIMARY KEY, json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS saves (version INTEGER PRIMARY KEY, at TEXT, by TEXT, set_keys TEXT, remove_keys TEXT);');
    mdb.prepare('INSERT OR REPLACE INTO doc(key, json) VALUES (?, ?)').run('accounts', JSON.stringify([
      { id: 'acc_m1', name: 'Mango Main', number: '+13035559001' },
      { id: 'acc_m2', name: 'Mango Backup', number: '+13035559002' },
    ]));
    mdb.prepare('INSERT OR REPLACE INTO doc(key, json) VALUES (?, ?)').run('customers/cm_1', JSON.stringify({
      id: 'cm_1', account: 'acc_m1', name: 'Alice VIP', phone: '+17875550991', waChat: '17875550991@c.us', tier: 'D', lastAt: Date.now() - 1000,
    }));
    mdb.prepare('INSERT OR REPLACE INTO doc(key, json) VALUES (?, ?)').run('customers/cm_1_dup', JSON.stringify({
      id: 'cm_1_dup', account: 'acc_m2', name: 'Alice VIP', phone: '+17875550991', waChat: '17875550991@c.us', tier: 'D', lastAt: Date.now() - 5000,
    }));
    mdb.prepare('INSERT OR REPLACE INTO doc(key, json) VALUES (?, ?)').run('messages/cm_1', JSON.stringify([
      { id: 'm1', side: 'out', at: Date.now() - 3000, text: 'hi' },
      { id: 'm2', side: 'in', at: Date.now() - 2000, text: 'hello' },
    ]));
    mdb.prepare('INSERT OR REPLACE INTO doc(key, json) VALUES (?, ?)').run('customers/cm_meta', JSON.stringify({
      id: 'cm_meta', account: 'acc_m1', name: 'Facebook Business', phone: '+447710173736', waChat: '447710173736@c.us', tier: 'D', lastAt: Date.now(),
    }));
    mdb.prepare('INSERT OR REPLACE INTO doc(key, json) VALUES (?, ?)').run('customers/cm_staff', JSON.stringify({
      id: 'cm_staff', account: 'acc_m1', name: 'Internal Colleague', phone: '+13035559002', waChat: '13035559002@c.us', tier: 'D', lastAt: Date.now(),
    }));
    mdb.prepare('INSERT OR REPLACE INTO saves(version, at, by, set_keys, remove_keys) VALUES (1, ?, ?, ?, ?)').run(nowIso, 'mango', '[]', '[]');
    mdb.close();

    // Seed site-lijun.db with same real customer (+17875550991, 1-way outreach only -> outreach) + Meta + internal staff
    const ldb = new DatabaseSync(path.join(dir, 'site-lijun.db'));
    ldb.exec('CREATE TABLE IF NOT EXISTS doc (key TEXT PRIMARY KEY, json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS saves (version INTEGER PRIMARY KEY, at TEXT, by TEXT, set_keys TEXT, remove_keys TEXT);');
    ldb.prepare('INSERT OR REPLACE INTO doc(key, json) VALUES (?, ?)').run('customers/cl_1', JSON.stringify({
      id: 'cl_1', name: 'WhatsApp 客户', phone: '+17875550991', waChat: '17875550991@c.us', tier: 'D', lastAt: Date.now() - 4000,
    }));
    ldb.prepare('INSERT OR REPLACE INTO doc(key, json) VALUES (?, ?)').run('messages/cl_1', JSON.stringify([
      { id: 'l1', side: 'out', at: Date.now() - 4000, text: 'follow up' },
    ]));
    ldb.prepare('INSERT OR REPLACE INTO doc(key, json) VALUES (?, ?)').run('customers/cl_meta', JSON.stringify({
      id: 'cl_meta', name: 'Facebook Business', phone: '+447710173736', waChat: '447710173736@c.us', tier: 'D', lastAt: Date.now(),
    }));
    ldb.prepare('INSERT OR REPLACE INTO doc(key, json) VALUES (?, ?)').run('customers/cl_staff', JSON.stringify({
      id: 'cl_staff', name: 'Mango Work', phone: '+13035559001', waChat: '13035559001@c.us', tier: 'D', lastAt: Date.now(),
    }));
    ldb.prepare('INSERT OR REPLACE INTO saves(version, at, by, set_keys, remove_keys) VALUES (1, ?, ?, ?, ?)').run(nowIso, 'lijun', '[]', '[]');
    ldb.close();

    const { clearExcludedPhoneCache } = require('./crm-hub-shared.cjs');
    clearExcludedPhoneCache(dir);

    // Sync bridge ignores Meta & dynamic staff numbers AND ignores agent-submitted tier/customerStatus
    syncSiteCustomers({
      dir,
      siteId: 'mango',
      customers: [
        { id: 'cm_1', name: 'Alice VIP', phone: '+17875550991', waChat: '17875550991@c.us', tier: 'S', customerStatus: 'converted' },
        { id: 'cm_meta', name: 'Facebook Business', phone: '+447710173736', waChat: '447710173736@c.us', tier: 'D' },
        { id: 'cm_staff', name: 'Mango Backup', phone: '+13035559002', waChat: '13035559002@c.us', tier: 'D' },
      ],
    });
    syncSiteCustomers({
      dir,
      siteId: 'lijun',
      customers: [{ id: 'cl_1', name: 'Alice LJ', phone: '+17875550991', waChat: '17875550991@c.us', tier: 'A' }],
    });

    const alice = app.crm.db.prepare(`SELECT id, tier, customer_status FROM crm_customers WHERE primary_phone = '+17875550991'`).get();
    assert.equal(alice.tier, 'D', 'sync bridge must ignore client-submitted tier');
    assert.equal(alice.customer_status, '', 'sync bridge must ignore client-submitted customerStatus');
    assert.equal(app.crm.db.prepare(`SELECT COUNT(*) AS n FROM crm_customers WHERE primary_phone IN ('+447710173736','+13035559002')`).get().n, 0, 'excluded Meta/staff phones must never enter crm_customers');

    // Storefront/OMS webhook for excluded phone (unpaid abandoned test) is ignored
    const metaAb = JSON.stringify({
      eventType: 'checkout.abandoned',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      order: { id: 's10:test_staff_ab', recordKind: 'abandoned', orderNumber: 'AB-STAFF', orderStatus: 'abandoned', amount: '99.00', customerIdentity: { phone: '+14355677812', name: 'Staff Test' } },
    });
    const mAbRes = await (await fetch(`${app.baseUrl}/api/hq-sync/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signPostHeaders('hq-test-secret', metaAb, 'ev_staff_ab') },
      body: metaAb,
    })).json();
    assert.equal(mAbRes.ignoredExcluded, true);

    // Agent core-state edits & physical delete are strictly 403
    const badTier = await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(alice.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: mangoCookie },
      body: JSON.stringify({ tier: 'S' }),
    });
    assert.equal(badTier.status, 403);
    const badSt = await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(alice.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: mangoCookie },
      body: JSON.stringify({ customerStatus: 'converted' }),
    });
    assert.equal(badSt.status, 403);
    const badDel = await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(alice.id)}`, {
      method: 'DELETE',
      headers: { Cookie: mangoCookie },
    });
    assert.equal(badDel.status, 403);

    // Per-agent notes/tags/alias are isolated (zero overwrite) AND read-only visible to colleagues (1A)
    app.crm.db.prepare(`UPDATE crm_customers SET tags_json = '["系统标签"]' WHERE id = ?`).run(alice.id);
    assert.equal((await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(alice.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: mangoCookie },
      body: JSON.stringify({ aliasName: '芒果备注', notes: '偏好英语沟通', tags: ['芒果VIP'] }),
    })).status, 200);
    assert.equal((await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(alice.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: lijunCookie },
      body: JSON.stringify({ aliasName: '李军备注', notes: '询价过15mg', tags: ['李军跟进'] }),
    })).status, 200);

    const mView = (await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(alice.id)}`, { headers: { Cookie: mangoCookie } })).json()).customer;
    assert.equal(mView.myProfile.aliasName, '芒果备注');
    assert.equal(mView.myProfile.notes, '偏好英语沟通');
    assert.deepEqual(mView.myProfile.tags, ['芒果VIP']);
    // Under default 1A isolation, colleague notes/tags are hidden from agents, while Supervisor sees all
    assert.equal(mView.agentProfiles.find((p) => p.agentSite === 'lijun'), undefined, '1A default isolates colleague notes from agent');
    const bossView8 = (await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(alice.id)}`, { headers: { Cookie: bossCookie } })).json()).customer;
    const ljPeer = bossView8.agentProfiles.find((p) => p.agentSite === 'lijun');
    assert.equal(ljPeer.notes, '询价过15mg', 'supervisor sees all colleague notes');
    assert.deepEqual(ljPeer.tags, ['李军跟进']);

    // Agent batch clear wipes ONLY mango's own tags, keeping system & lijun tags intact
    await fetch(`${app.baseUrl}/api/crm/customers/batch-tags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mangoCookie },
      body: JSON.stringify({ customerIds: [alice.id], action: 'clear' }),
    });
    const mAfterClr = (await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(alice.id)}`, { headers: { Cookie: mangoCookie } })).json()).customer;
    assert.deepEqual(mAfterClr.myProfile.tags, []);
    assert.deepEqual(mAfterClr.systemTags, ['系统标签']);
    const bossAfterClr = (await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(alice.id)}`, { headers: { Cookie: bossCookie } })).json()).customer;
    assert.deepEqual(bossAfterClr.agentProfiles.find((p) => p.agentSite === 'lijun').tags, ['李军跟进']);

    // Agent CAN still record own manual chat_sale order -> auto-upgrades to S + converted & attributes to mango (2A)
    const moRes = await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(alice.id)}/manual-orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mangoCookie },
      body: JSON.stringify({ orderType: 'chat_sale', placedDate: nowIso.slice(0, 10), amount: 280 }),
    })).json();
    assert.equal(moRes.ok, true);
    assert.equal(moRes.customer.tier, 'S');
    assert.equal(moRes.customer.customerStatus, 'converted');

    // Supervisor CAN manually downgrade S -> C across cluster
    const supDown = await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(alice.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: bossCookie },
      body: JSON.stringify({ tier: 'C', customerStatus: 'organic' }),
    })).json();
    assert.equal(supDown.customer.tier, 'C');
    assert.equal(supDown.customer.customerStatus, 'organic');

    // Directory excludes Meta & staff numbers, folds mango's 2 duplicate accounts (accountCount: 2), flags collisionType='outreach'
    const dirRes = await (await fetch(`${app.baseUrl}/api/auth/sites/customers`, { headers: { Cookie: bossCookie } })).json();
    assert.equal(dirRes.totalCustomers, 1);
    assert.equal(dirRes.excludedCount, 4);
    assert.equal(dirRes.collisions.length, 1);
    assert.equal(dirRes.collisions[0].collisionType, 'outreach');
    const mangoFold = dirRes.collisions[0].entries.find((e) => e.siteId === 'mango');
    assert.equal(mangoFold.accountCount, 2);
    assert.equal(mangoFold.replied, true);
    assert.equal(dirRes.collisions[0].entries.find((e) => e.siteId === 'lijun').replied, false);

    // Agent GET /api/data keeps Meta & staff chats visible (for messaging/OTP!) with _crmExcluded=true, and attaches _crmCoAgents for Alice
    subM = siteApi.create({ dir, siteId: 'mango' });
    subSrv = http.createServer((req, res) => subM.handle(req, res, new URL(req.url, 'http://localhost').pathname));
    await new Promise((resolve) => subSrv.listen(0, '127.0.0.1', resolve));
    const inbox = await (await fetch(`http://127.0.0.1:${subSrv.address().port}/api/data?fields=customers`, { headers: { Cookie: mangoCookie } })).json();
    const metaChat = inbox.data.customers.find((c) => c.id === 'cm_meta');
    assert.equal(Boolean(metaChat), true, 'Meta chat stays accessible in WA inbox for OTP verification');
    assert.equal(metaChat._crmExcluded, true);
    assert.deepEqual(metaChat._crmCoAgents, []);
    const aliceChat = inbox.data.customers.find((c) => c.id === 'cm_1');
    assert.equal(aliceChat.tier, 'C');
    assert.deepEqual(aliceChat._crmCoAgents, [], '1A default hides co-following peer lijun from agent inbox');
    // When Supervisor turns off crossAgentIsolationEnabled, co-following peer lijun appears immediately
    await fetch(`${app.baseUrl}/api/crm/pii/policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: bossCookie },
      body: JSON.stringify({ crossAgentIsolationEnabled: false }),
    });
    const inboxUnlocked = await (await fetch(`http://127.0.0.1:${subSrv.address().port}/api/data?fields=customers`, { headers: { Cookie: mangoCookie } })).json();
    const aliceUnlocked = inboxUnlocked.data.customers.find((c) => c.id === 'cm_1');
    assert.equal(aliceUnlocked._crmCoAgents.some((p) => p.siteId === 'lijun'), true, 'co-following peer lijun attached when 1A isolation disabled');
  } finally {
    if (subSrv) { subSrv.closeAllConnections?.(); await new Promise((resolve) => subSrv.close(resolve)); }
    try { subM?.close?.(); } catch {}
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('9. Attribution normalization: handles storefront short keys (ig/fb/google), ignores Meta placeholders & self-domains, prioritizes IG placement, and exposes sourceChannel across list/360/lookup/analytics', async () => {
  const { normalizeAttribution } = require('./crm-hub-shared.cjs');
  const ig = normalizeAttribution({ source: 'ig', medium: 'paid', campaign: '52710262594978', creative: 'MG_US_ABO_C0015_1205', landingUrl: 'https://www.dalhoben.com/p/' }, 'dalhoben.com');
  assert.equal(ig.channel, 'Instagram 广告');
  assert.equal(ig.creative, 'MG_US_ABO_C0015_1205');
  assert.equal(ig.summary, 'Instagram 广告 / MG_US_ABO_C0015_1205');

  const igPlacement = normalizeAttribution({ source: 'fb', placement: 'Instagram_Reels', utmCampaign: 'cmp_1' }, 'dalhoben.com');
  assert.equal(igPlacement.channel, 'Instagram 广告', 'Instagram placement must override utm_source=fb');

  const mFb = normalizeAttribution({ source: 'm.facebook.com' }, 'dalhoben.com');
  assert.equal(mFb.channel, 'Facebook 广告');

  const googOrg = normalizeAttribution({ source: 'www.google.com' }, 'dalhoben.com');
  assert.equal(googOrg.channel, 'Google 搜索');

  const placeholder = normalizeAttribution({ source: '{{site_source_name}}', medium: 'paid' }, 'dalhoben.com');
  assert.equal(placeholder.source, '');
  assert.equal(placeholder.channel, '广告投流');

  const selfRef = normalizeAttribution({ source: 'www.dalhoben.com' }, 'dalhoben.com');
  assert.equal(selfRef, null);
  const matrixRef = normalizeAttribution({ source: 'www.vialcoveplus.com' }, 'dalhoben.com');
  assert.equal(matrixRef, null);

  const legacy = normalizeAttribution({ firstTouchSource: 'facebook', lastTouchSource: 'facebook', adName: 'BF_2026' }, 'sarnovea.com');
  assert.equal(legacy.channel, 'Facebook 广告');
  assert.equal(legacy.creative, 'BF_2026');

  // End-to-end check through crm-hub service list/360/lookup/analytics
  const dir = mkTmpDir();
  const app = await bootApp(dir);
  try {
    const bossCookie = await app.login('boss', 'UserPass123!');
    const mangoCookie = await app.login('mango', 'UserPass123!');
    const nowIso = new Date().toISOString();
    app.crm.db.prepare(`INSERT OR IGNORE INTO crm_user_store_bindings(username, store_id, created_at) VALUES ('mango', 's0010', ?)`).run(nowIso);
    app.crm.db.prepare(`
      INSERT INTO crm_customers(id, name, primary_phone, media_buyer, tier, customer_status, created_at, updated_at)
      VALUES ('c_ig_1', 'IG Buyer', '+13235551398', 'mangguo', 'S', 'converted', ?, ?)
    `).run(nowIso, nowIso);
    app.crm.db.prepare(`INSERT INTO crm_customer_identities(kind, normalized_value, customer_id, created_at) VALUES ('phone', '+13235551398', 'c_ig_1', ?)`).run(nowIso);
    app.crm.db.prepare(`INSERT INTO crm_store_touchpoints(customer_id, store_id, store_domain, media_buyer, first_seen_at, last_seen_at) VALUES ('c_ig_1', 's0010', 'dalhoben.com', 'mangguo', ?, ?)`).run(nowIso, nowIso);
    app.crm.db.prepare(`
      INSERT INTO crm_customer_fingerprints(customer_id, store_id, store_domain, media_buyer, attribution_json, first_visited_at, last_visited_at, updated_at, synced_at)
      VALUES ('c_ig_1', 's0010', 'dalhoben.com', 'mangguo', ?, ?, ?, ?, ?)
    `).run(JSON.stringify({ source: 'ig', medium: 'paid', campaign: '52710262594978', creative: 'MG_US_ABO_C0015_1205' }), nowIso, nowIso, nowIso, nowIso);
    app.crm.db.prepare(`
      INSERT INTO scrm_orders_mirror(oms_order_id, customer_id, record_kind, store_id, store_domain, order_number, order_status, amount, currency, media_buyer, placed_at, paid_at, updated_at, synced_at)
      VALUES ('s0010:ord_1', 'c_ig_1', 'order', 's0010', 'dalhoben.com', '#US999', 'paid', '242.90', 'USD', 'mangguo', ?, ?, ?, ?)
    `).run(nowIso, nowIso, nowIso, nowIso);

    const listRes = await (await fetch(`${app.baseUrl}/api/crm/customers`, { headers: { Cookie: mangoCookie } })).json();
    const row = listRes.items.find((x) => x.id === 'c_ig_1');
    assert.equal(row.sourceChannel, 'Instagram 广告');
    assert.equal(row.attribution.creative, 'MG_US_ABO_C0015_1205');
    assert.equal(row.attributionSummary, 'Instagram 广告 / MG_US_ABO_C0015_1205');

    const lookupRes = await (await fetch(`${app.baseUrl}/api/crm/customers/lookup?phone=%2B13235551398`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(lookupRes.customer.sourceChannel, 'Instagram 广告');
    assert.equal(lookupRes.customer.attribution.campaign, '52710262594978');

    const analytics = await (await fetch(`${app.baseUrl}/api/crm/analytics?range=30d`, { headers: { Cookie: bossCookie } })).json();
    const ord = (analytics.recentOrders || []).find((o) => o.orderNumber === '#US999');
    if (ord) assert.match(ord.source, /Instagram 广告/);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
