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
  // Empty tier with viewed/followed products -> C
  insCust.run('c_view', 'View Buyer', '+17875550105', null, '', now, now);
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
    INSERT INTO crm_customer_fingerprints(customer_id, store_id, store_domain, cart_items_json, viewed_products_json, updated_at, synced_at)
    VALUES ('c_view', 'store1', 'a.example.com', '[]', '[{"title":"Item C"}]', ?, ?)
  `).run(now, now);

  const svc = createCrmHubService(db);
  const getTier = (id) => db.prepare(`SELECT tier FROM crm_customers WHERE id = ?`).get(id).tier;
  assert.equal(getTier('c_manual'), 'A', 'manual tier must remain untouched');
  assert.equal(getTier('c_paid'), 'S');
  assert.equal(getTier('c_aband'), 'A');
  assert.equal(getTier('c_cart'), 'B');
  assert.equal(getTier('c_view'), 'C');
  assert.equal(getTier('c_email'), 'D');

  const emptyCount = db.prepare(`SELECT COUNT(*) AS n FROM crm_customers WHERE tier IS NULL OR trim(tier) = ''`).get().n;
  assert.equal(emptyCount, 0, 'zero empty tiers remain after backfill');

  // Re-running must skip (idempotent)
  const second = svc.runOneTimeTierBackfill();
  assert.equal(second.skipped, true);

  // Backfill must NOT inflate todayUpgradedCustomers
  const analytics = svc.getMasterAnalytics({ range: 'today' }, { username: 'boss', role: 'supervisor' });
  assert.equal(analytics.funnel.todayUpgradedCustomers, 0);
  assert.deepEqual(analytics.funnel.counts, { D: 1, C: 1, B: 1, A: 2, S: 1 });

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

test('3. Tier-upgrade suggestions: owner-scoped vs broadcast routing, superseding, global approval & analytics', async () => {
  const dir = mkTmpDir();
  const app = await bootApp(dir);
  try {
    const adminCookie = await app.login('admin', 'AdminPass123!');
    const bossCookie = await app.login('boss', 'UserPass123!');
    const mangoCookie = await app.login('mango', 'UserPass123!');
    const lijunCookie = await app.login('lijun', 'UserPass123!');
    const techCookie = await app.login('techops', 'UserPass123!');

    // Bind first preset store explicitly to mango only
    const stores = app.crm.service.listStores();
    const s1 = stores[0];
    const s2 = stores[1];
    app.crm.service.setUserBoundStoreIds('mango', [s1.storeId]);
    app.crm.service.setUserBoundStoreIds('lijun', [s2.storeId]);

    // A) Storefront dwellSeconds >= 60 on s1 -> creates pending C suggestion scoped ONLY to mango!
    const sfBody1 = JSON.stringify({
      eventType: 'customer.identified',
      storeId: s1.storeId,
      storeDomain: s1.storeDomain,
      customer: {
        phone: '+17875550301',
        email: 'scoped@example.com',
        name: 'Scoped Buyer',
        dwellSeconds: 95,
        attribution: { firstTouchSource: 'fb_ads', utmCampaign: 'spring_ret' },
        updatedAt: new Date(Date.now() - 2000).toISOString(),
      },
    });
    const sfR1 = await fetch(`${app.baseUrl}/api/hub/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signPostHeaders('sf-test-secret', sfBody1, 'ev_sf_dwell_1') },
      body: sfBody1,
    });
    assert.equal(sfR1.status, 200);

    // Must NOT silently auto-upgrade customer tier — stays 'D'!
    const mangoCusts = (await (await fetch(`${app.baseUrl}/api/crm/customers`, { headers: { Cookie: mangoCookie } })).json()).items;
    const scopedCust = mangoCusts.find((c) => c.primaryPhone === '+17875550301');
    assert.equal(scopedCust.tier, 'D', 'new event must NOT silently auto-upgrade');

    // mango sees 1 pending owner-scoped suggestion; lijun sees 0!
    const mNotifs1 = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: mangoCookie } })).json();
    const lNotifs1 = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: lijunCookie } })).json();
    assert.equal(mNotifs1.pendingCount, 1);
    assert.equal(mNotifs1.items[0].isBroadcast, false);
    assert.equal(mNotifs1.items[0].targetOwner, 'mango');
    assert.equal(mNotifs1.items[0].payload.proposedTier, 'C');
    assert.equal(lNotifs1.pendingCount, 0);

    // lijun gets 403 trying to act on mango's scoped notification
    const crossAct = await fetch(`${app.baseUrl}/api/crm/notifications/${encodeURIComponent(mNotifs1.items[0].id)}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: lijunCookie },
      body: JSON.stringify({ action: 'approve' }),
    });
    assert.equal(crossAct.status, 403);

    // Paid order arrives for the same customer -> supersedes pending C in-place to S, snapshots tier='D' at order!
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

    const mNotifs2 = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(mNotifs2.pendingCount, 1, 'should upgrade pending notification in place without duplicate');
    assert.equal(mNotifs2.items[0].payload.proposedTier, 'S');

    // mango approves upgrade -> tier becomes S, logged to crm_tier_events, notification resolved globally!
    const appRes = await (await fetch(`${app.baseUrl}/api/crm/notifications/${encodeURIComponent(mNotifs2.items[0].id)}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mangoCookie },
      body: JSON.stringify({ action: 'approve' }),
    })).json();
    assert.equal(appRes.ok, true);
    assert.equal(appRes.alreadyResolved, false);
    assert.deepEqual(appRes.upgraded, { rootId: scopedCust.id, fromTier: 'D', toTier: 'S' });

    // Second approval attempt is idempotent
    const dupRes = await (await fetch(`${app.baseUrl}/api/crm/notifications/${encodeURIComponent(mNotifs2.items[0].id)}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: bossCookie },
      body: JSON.stringify({ action: 'approve' }),
    })).json();
    assert.equal(dupRes.alreadyResolved, true);

    // B) Ambiguous / cross-agent customer (both mango and lijun WA touchpoints, no assigned_owner) -> BROADCAST!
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
    const mBroad = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: mangoCookie } })).json();
    const lBroad = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: lijunCookie } })).json();
    assert.equal(mBroad.pendingCount, 1);
    assert.equal(lBroad.pendingCount, 1);
    assert.equal(lBroad.items[0].isBroadcast, true);

    // Agent forbidden from assign-owner
    const agentAssign = await fetch(`${app.baseUrl}/api/crm/customers/assign-owner`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mangoCookie },
      body: JSON.stringify({ phone: '+17875550404', ownerUsername: 'mango' }),
    });
    assert.equal(agentAssign.status, 403);

    // Supervisor assigns +17875550404 to lijun by phone -> re-routes pending notification to lijun ONLY, keeps BOTH WA touchpoints intact!
    const supAssign = await (await fetch(`${app.baseUrl}/api/crm/customers/assign-owner`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: bossCookie },
      body: JSON.stringify({ phone: '+17875550404', ownerUsername: 'lijun' }),
    })).json();
    assert.equal(supAssign.ok, true);
    assert.equal(supAssign.assignedOwner, 'lijun');
    assert.equal(supAssign.assignedOwnerName, '李军');

    const waCount = app.crm.db.prepare(`SELECT COUNT(*) AS n FROM crm_wa_touchpoints WHERE customer_id = ?`).get(supAssign.customerId).n;
    assert.equal(waCount, 2, 'assign-owner MUST NEVER cut off any employee WA touchpoint sync');

    const mAfterAssign = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: mangoCookie } })).json();
    const lAfterAssign = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: lijunCookie } })).json();
    assert.equal(mAfterAssign.pendingCount, 0);
    assert.equal(lAfterAssign.pendingCount, 1);
    assert.equal(lAfterAssign.items[0].isBroadcast, false);

    // C) Assign radar-only phone that is NOT yet in crm.db -> auto-creates D-tier customer with assigned_owner
    const radarOnly = await (await fetch(`${app.baseUrl}/api/crm/customers/assign-owner`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ phone: '+17875550999', name: 'Radar Only', ownerUsername: 'mango' }),
    })).json();
    assert.equal(radarOnly.ok, true);
    assert.equal(radarOnly.assignedOwner, 'mango');
    const radarRow = app.crm.db.prepare(`SELECT tier, assigned_owner FROM crm_customers WHERE id = ?`).get(radarOnly.customerId);
    assert.equal(radarRow.tier, 'D');
    assert.equal(radarRow.assigned_owner, 'mango');

    // D) Analytics RBAC & metrics verification (Re-assign scopedCust to lijun to verify supervisor assignment overrides store default!)
    await fetch(`${app.baseUrl}/api/crm/customers/assign-owner`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: bossCookie },
      body: JSON.stringify({ customerId: scopedCust.id, ownerUsername: 'lijun' }),
    });

    assert.equal((await fetch(`${app.baseUrl}/api/crm/master/analytics`, { headers: { Cookie: mangoCookie } })).status, 403);
    assert.equal((await fetch(`${app.baseUrl}/api/crm/master/analytics`, { headers: { Cookie: techCookie } })).status, 403);

    const an = await (await fetch(`${app.baseUrl}/api/crm/master/analytics?range=today&tzOffset=-480`, { headers: { Cookie: bossCookie } })).json();
    assert.equal(an.ok, true);
    assert.equal(an.summary.paidOrders, 1);
    assert.equal(an.summary.grossGmv, 250);
    assert.equal(an.summary.refundedAmount, 20);
    assert.equal(an.summary.netGmv, 230);
    assert.equal(an.summary.activeAbandonedCount, 1);
    assert.equal(an.funnel.todayUpgradedCustomers, 1);
    assert.equal(an.funnel.counts.S, 1);
    assert.equal(an.funnel.counts.D, 2);
    assert.equal(an.leaderboard[0].username, 'lijun', 'explicit supervisor assigned_owner overrides store default attribution');
    assert.equal(an.leaderboard[0].netGmv, 230);
    assert.equal(an.contributions.length, 1);
    assert.equal(an.contributions[0].tierAtOrder, 'D', 'order_tier_snapshot preserves tier at order time');
    assert.equal(an.contributions[0].currentTier, 'S');
    assert.equal(an.contributions[0].source, 'fb_ads / spring_ret');
    assert.equal(an.contributions[0].ownerMode, 'assigned');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4. Single-source-of-truth crm.db grade overlay on /api/data, /api/auth/sites/customers, and /api/auth/sites/data', async () => {
  const dir = mkTmpDir();
  const app = await bootApp(dir);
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
    const siteM = siteApi.create({ dir, siteId: 'mango' });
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

    // 1) Supervisor GET /api/auth/sites/customers (directory + collision radar cards)
    const dirRes = await (await fetch(`${app.baseUrl}/api/auth/sites/customers`, { headers: { Cookie: bossCookie } })).json();
    const mangoRec = dirRes.customers.find((c) => c.siteId === 'mango' && c.customerId === 'cm_s');
    const lijunRec = dirRes.customers.find((c) => c.siteId === 'lijun' && c.customerId === 'cl_s');
    assert.equal(mangoRec.tier, 'S');
    assert.equal(mangoRec.customerStatus, 'converted');
    assert.equal(lijunRec.tier, 'S');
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
    siteM.close?.();
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
