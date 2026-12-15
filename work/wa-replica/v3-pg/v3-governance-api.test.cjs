'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');

const { isManualOrLegacyOrder, computeScopedGrade } = require('./migrate-from-sqlite.cjs');
const { captureConsistentSnapshot, evaluateParity } = require('./shadow-sync.cjs');
const { createV3GovernanceApi } = require('./v3-governance-api.cjs');
const siteApi = require('../site-api.cjs');
const { openCrmDb } = require('../crm-hub-db.cjs');
const { openData } = require('../site-data.cjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function reqJson(baseUrl, method, pathname, { cookie = '', body = null, headers = {} } = {}) {
  const res = await fetch(baseUrl + pathname, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json, headers: res.headers };
}

test('legacy_* & manual orders align with S/converted grading while ignoring reships', () => {
  assert.equal(isManualOrLegacyOrder({ store_id: 'legacy_shopvialcove', oms_order_id: 'o1' }), true);
  assert.equal(isManualOrLegacyOrder({ store_id: 'legacy_site', oms_order_id: 'o2' }), true);
  assert.equal(isManualOrLegacyOrder({ store_id: 'chat_sale', oms_order_id: 'o3' }), true);
  assert.equal(isManualOrLegacyOrder({ store_id: 's0010', oms_order_id: 'manual_123' }), true);
  assert.equal(isManualOrLegacyOrder({ store_id: 's0010', oms_order_id: 'oms_123' }), false);

  const sGrade = computeScopedGrade({
    orders: [
      { record_kind: 'abandoned', order_status: 'abandoned', amount: 120, converted_order_id: null },
      { record_kind: 'order', order_status: 'paid', order_relation_type: 'normal', amount: 185 },
    ],
  });
  assert.deepEqual(sGrade, { tier: 'S', customerStatus: 'converted' });

  const partRefund = computeScopedGrade({
    orders: [{ record_kind: 'order', order_status: 'partially_refunded', order_relation_type: 'normal', amount: 90 }],
  });
  assert.deepEqual(partRefund, { tier: 'S', customerStatus: 'converted' });

  const reshipOnly = computeScopedGrade({
    orders: [{ record_kind: 'order', order_status: 'paid', order_relation_type: 'reship', amount: 90 }],
  });
  assert.deepEqual(reshipOnly, { tier: 'D', customerStatus: '' });

  // Align B/C rules strictly with crm-hub-service.cjs (v2_lead_*/lead_*/coupon_*/cart -> B; dwell>600 && viewed>3 -> C; light view -> D)
  assert.deepEqual(computeScopedGrade({
    fingerprints: [{ cart_items_json: '[]', tags_json: '["v2_lead_checkout_blur"]', viewed_products_json: '[]', dwell_seconds: 10 }],
  }), { tier: 'B', customerStatus: 'organic' });
  assert.deepEqual(computeScopedGrade({
    fingerprints: [{ cart_items_json: '[]', tags_json: '[]', viewed_products_json: '[{"sku":"a"},{"sku":"b"},{"sku":"c"},{"sku":"d"}]', dwell_seconds: 650 }],
  }), { tier: 'C', customerStatus: 'organic' });
  assert.deepEqual(computeScopedGrade({
    fingerprints: [{ cart_items_json: '[]', tags_json: '[]', viewed_products_json: '[{"sku":"a"}]', dwell_seconds: 30 }],
  }), { tier: 'D', customerStatus: '' });
});

test('evaluateParity detects exact match vs drift accurately', () => {
  const src = {
    users: 8, stores: 7, crmCustomers: 120, totalScopedRowsCreated: 135,
    orders: 40, fingerprints: 90, todos: 5, emailThreads: 12, emailMessages: 25,
    siteDocsTotal: 500, waAccountsTotal: 6, waChatsTotal: 200, waEventsTotal: 3000,
    scripts: 10, materials: 15,
  };
  const pgExact = {
    users: 9, stores: 7, persons: 120, scopedCustomers: 135,
    orders: 40, fingerprints: 90, todos: 5, emailThreads: 12, emailMessages: 25,
    workspaceDocs: 500, waAccounts: 6, waChats: 200, waEvents: 3000,
    scripts: 10, materials: 15,
  };
  const ok = evaluateParity(src, pgExact);
  assert.equal(ok.ok, true);
  assert.equal(ok.driftCount, 0);

  const pgDrift = { ...pgExact, orders: 39, emailMessages: 24 };
  const bad = evaluateParity(src, pgDrift);
  assert.equal(bad.ok, false);
  assert.equal(bad.driftCount, 2);
});

test('captureConsistentSnapshot creates isolated read-only VACUUM INTO copy of WAL SQLite DBs', () => {
  const dir = makeTempDir('v3-snap-src-');
  const tmp = makeTempDir('v3-snap-tmp-');
  try {
    const dbPath = path.join(dir, 'crm.db');
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE t(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO t VALUES (1, \'alpha\');');
    const snap = captureConsistentSnapshot(dir, tmp);
    try {
      assert.equal(snap.files.length, 1);
      assert.equal(snap.files[0].name, 'crm.db');
      const copyDb = new DatabaseSync(path.join(snap.snapDir, 'crm.db'), { readOnly: true });
      const row = copyDb.prepare('SELECT val FROM t WHERE id = 1').get();
      copyDb.close();
      assert.equal(row.val, 'alpha');
    } finally {
      fs.rmSync(snap.snapDir, { recursive: true, force: true });
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v3-governance-api disabled mode enforces RBAC & rejects weak vault keys when enabled', async () => {
  const dir = makeTempDir('v3-gov-disabled-');
  const site = siteApi.create({ dir, siteId: 'master' });
  await site.auth.createUser({ username: 'admin1', name: 'Admin', role: 'admin', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'mango', name: 'Mango', role: 'agent', site: 'mango', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'tech1', name: 'Tech', role: 'tech', password: 'Password123!', mustChange: false });

  // Production vault key guard
  assert.throws(
    () => createV3GovernanceApi({
      dir,
      site,
      appUrl: 'postgres://scrm_app:x@127.0.0.1:5432/db',
      adminUrl: 'postgres://scrm_admin:x@127.0.0.1:5432/db',
      vaultKeyRaw: 'short',
    }),
    err => err.code === 'invalid-vault-key'
  );

  const v3Gov = createV3GovernanceApi({ dir, site, appUrl: '', adminUrl: '' });
  assert.equal(v3Gov.enabled, false);

  const srv = http.createServer(async (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (v3Gov.isV3Route(pathname)) return v3Gov.handle(req, res, pathname);
    return site.handle(req, res, pathname);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  try {
    const login = async (username) => {
      const r = await reqJson(baseUrl, 'POST', '/api/auth/login', { body: { username, password: 'Password123!' } });
      assert.equal(r.status, 200);
      return String(r.headers.get('set-cookie') || '').split(';')[0];
    };
    const adminCookie = await login('admin1');
    const agentCookie = await login('mango');
    const techCookie = await login('tech1');

    // Unauthenticated -> 401
    assert.equal((await reqJson(baseUrl, 'GET', '/api/v3/shadow/status')).status, 401);
    // Admin -> enabled:false cleanly
    const stAdmin = await reqJson(baseUrl, 'GET', '/api/v3/shadow/status', { cookie: adminCookie });
    assert.equal(stAdmin.status, 200);
    assert.equal(stAdmin.json.enabled, false);
    // Agent -> 403 on shadow/status, enabled:false on me/workspaces
    assert.equal((await reqJson(baseUrl, 'GET', '/api/v3/shadow/status', { cookie: agentCookie })).status, 403);
    const meAgent = await reqJson(baseUrl, 'GET', '/api/v3/me/workspaces', { cookie: agentCookie });
    assert.equal(meAgent.status, 200);
    assert.equal(meAgent.json.enabled, false);
    // Tech -> strictly 403 on ALL /api/v3/*
    assert.equal((await reqJson(baseUrl, 'GET', '/api/v3/shadow/status', { cookie: techCookie })).status, 403);
    assert.equal((await reqJson(baseUrl, 'GET', '/api/v3/me/workspaces', { cookie: techCookie })).status, 403);
    assert.equal((await reqJson(baseUrl, 'GET', '/api/v3/workspaces', { cookie: techCookie })).status, 403);
  } finally {
    await v3Gov.close();
    await new Promise(r => srv.close(r));
    site.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const PG_TEST_ADMIN = process.env.WA_SCRM_PG_TEST_ADMIN_URL || '';
const PG_TEST_APP = process.env.WA_SCRM_PG_TEST_APP_URL || '';

test('live PostgreSQL Wave M1 shadow-sync, legacy S-tier parity, token reveal, inherit & revoke lifecycle', { skip: !PG_TEST_ADMIN || !PG_TEST_APP }, async () => {
  const dir = makeTempDir('v3-gov-live-');
  const site = siteApi.create({ dir, siteId: 'master' });
  await site.auth.createUser({ username: 'admin1', name: '主管', role: 'admin', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'mango', name: '芒果', role: 'agent', site: 'mango', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'yang', name: '阳', role: 'agent', site: 'yang', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'tech1', name: '运维', role: 'tech', password: 'Password123!', mustChange: false });

  // Seed realistic SQLite CRM + site data including legacy_shopvialcove paid order + multi-store overlap
  const crmDb = openCrmDb(path.join(dir, 'crm.db'));
  crmDb.prepare(`INSERT OR REPLACE INTO crm_stores(store_id, store_domain, media_buyer, media_buyer_label, assigned_site, enabled, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?)`).run('s0010', 'dalhoben.com', 'mango', '芒果', 'mango', new Date().toISOString());
  crmDb.prepare(`INSERT OR REPLACE INTO crm_stores(store_id, store_domain, media_buyer, media_buyer_label, assigned_site, enabled, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?)`).run('s0011', 'yangstore.com', 'yang', '阳', 'yang', new Date().toISOString());
  crmDb.prepare(`INSERT INTO crm_customers(id, name, primary_phone, primary_email, tier, customer_status, legacy_site, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run('cust_jennifer', 'Jennifer Gonzalez', '+17876087945', 'jenn@example.com', 'S', 'converted', 'mango', new Date().toISOString(), new Date().toISOString());
  crmDb.prepare(`INSERT INTO crm_store_touchpoints(customer_id, store_id, store_domain, media_buyer, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)`).run('cust_jennifer', 's0010', 'dalhoben.com', 'mango', new Date().toISOString(), new Date().toISOString());
  crmDb.prepare(`INSERT INTO crm_wa_touchpoints(customer_id, site_id, wa_chat_id, legacy_customer_id, last_message_at, last_preview, last_side) VALUES (?, ?, ?, ?, ?, ?, ?)`).run('cust_jennifer', 'mango', '17876087945@c.us', 'c_jenn', new Date().toISOString(), 'Hi', 'out');
  crmDb.prepare(`INSERT INTO scrm_orders_mirror(oms_order_id, customer_id, record_kind, store_id, store_domain, media_buyer, order_number, order_status, amount, currency, updated_at, synced_at) VALUES (?, ?, 'order', 'legacy_shopvialcove', 'shopvialcove.com', '', '#239158', 'paid', 210, 'USD', ?, ?)`).run('ord_legacy_jenn', 'cust_jennifer', new Date().toISOString(), new Date().toISOString());
  crmDb.prepare(`INSERT INTO scrm_orders_mirror(oms_order_id, customer_id, record_kind, store_id, store_domain, media_buyer, order_number, order_status, amount, currency, updated_at, synced_at) VALUES (?, ?, 'abandoned', 's0010', 'dalhoben.com', 'mango', 'CHK-1', 'abandoned', 150, 'USD', ?, ?)`).run('ab_jenn', 'cust_jennifer', new Date().toISOString(), new Date().toISOString());

  // Multi-store natural person across mango + yang
  crmDb.prepare(`INSERT INTO crm_customers(id, name, primary_phone, primary_email, tier, customer_status, created_at, updated_at) VALUES (?, ?, ?, ?, 'S', 'converted', ?, ?)`).run('cust_cross', 'Cross Buyer', '+15551112222', 'cross@example.com', new Date().toISOString(), new Date().toISOString());
  crmDb.prepare(`INSERT INTO crm_store_touchpoints(customer_id, store_id, store_domain, media_buyer, first_seen_at, last_seen_at) VALUES (?, 's0010', 'dalhoben.com', 'mango', ?, ?)`).run('cust_cross', new Date().toISOString(), new Date().toISOString());
  crmDb.prepare(`INSERT INTO crm_store_touchpoints(customer_id, store_id, store_domain, media_buyer, first_seen_at, last_seen_at) VALUES (?, 's0011', 'yangstore.com', 'yang', ?, ?)`).run('cust_cross', new Date().toISOString(), new Date().toISOString());
  crmDb.prepare(`INSERT INTO scrm_orders_mirror(oms_order_id, customer_id, record_kind, store_id, store_domain, media_buyer, order_number, order_status, amount, currency, updated_at, synced_at) VALUES ('ord_cross_m', 'cust_cross', 'order', 's0010', 'dalhoben.com', 'mango', '#M1', 'paid', 300, 'USD', ?, ?)`).run(new Date().toISOString(), new Date().toISOString());
  crmDb.close();

  const mangoDoc = openData(path.join(dir, 'site-mango.db'));
  mangoDoc.write({ baseVersion: 0, set: { customers: [{ id: 'c_jenn', name: 'Jennifer Gonzalez', phone: '+17876087945' }] }, by: 'mango' });
  mangoDoc.close();

  const v3Gov = createV3GovernanceApi({
    dir,
    site,
    adminUrl: PG_TEST_ADMIN,
    appUrl: PG_TEST_APP,
    vaultKeyRaw: 'test-v3-wave-m1-strong-vault-key-2026-abcdef',
    shadowIntervalMs: 0,
  });

  const srv = http.createServer(async (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (v3Gov.isV3Route(pathname)) return v3Gov.handle(req, res, pathname);
    return site.handle(req, res, pathname);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  try {
    const login = async (username) => {
      const r = await reqJson(baseUrl, 'POST', '/api/auth/login', { body: { username, password: 'Password123!' } });
      assert.equal(r.status, 200);
      return String(r.headers.get('set-cookie') || '').split(';')[0];
    };
    const adminCookie = await login('admin1');
    const yangCookie = await login('yang');
    const techCookie = await login('tech1');

    // Sync #1
    const s1 = await reqJson(baseUrl, 'POST', '/api/v3/shadow/sync', { cookie: adminCookie, body: {} });
    assert.equal(s1.status, 200);
    assert.equal(s1.json.report.parity.driftCount, 0);
    assert.equal(s1.json.report.pgCounts.persons, 2);
    assert.equal(s1.json.report.pgCounts.scopedCustomers, 3); // Jennifer(mango) + Cross(mango, yang)

    // Verify Jennifer stayed S/converted despite legacy_shopvialcove + s0010 abandoned checkout!
    const jennRow = await v3Gov.pools.adminPool.query(`SELECT tier, customer_status FROM v3_scoped_customers WHERE legacy_crm_id = 'cust_jennifer'`);
    assert.equal(jennRow.rows.length, 1);
    assert.equal(jennRow.rows[0].tier, 'S');
    assert.equal(jennRow.rows[0].customer_status, 'converted');

    // Reveal mango immutable token
    const wsList = await reqJson(baseUrl, 'GET', '/api/v3/workspaces', { cookie: adminCookie });
    assert.equal(wsList.status, 200);
    const mangoWs = wsList.json.workspaces.find(w => w.slug === 'mango');
    assert(mangoWs, 'mango workspace should exist');
    const tok1 = await reqJson(baseUrl, 'POST', `/api/v3/workspaces/${mangoWs.workspaceUid}/token`, { cookie: adminCookie, body: {} });
    assert.equal(tok1.status, 200);
    assert.match(tok1.json.token, /^wstk_[a-f0-9]{64}$/);

    // Sync #2 (idempotency & token immutability)
    const s2 = await reqJson(baseUrl, 'POST', '/api/v3/shadow/sync', { cookie: adminCookie, body: {} });
    assert.equal(s2.status, 200);
    assert.equal(s2.json.report.parity.driftCount, 0);
    assert.equal(s2.json.report.pgCounts.scopedCustomers, 3);
    const tok2 = await reqJson(baseUrl, 'POST', `/api/v3/workspaces/${mangoWs.workspaceUid}/token`, { cookie: adminCookie, body: {} });
    assert.equal(tok2.json.token, tok1.json.token, 'Static workspace token must NEVER rotate across shadow syncs');

    // RBAC checks
    assert.equal((await reqJson(baseUrl, 'GET', '/api/v3/workspaces', { cookie: yangCookie })).status, 403);
    assert.equal((await reqJson(baseUrl, 'POST', `/api/v3/workspaces/${mangoWs.workspaceUid}/token`, { cookie: yangCookie, body: {} })).status, 403);
    assert.equal((await reqJson(baseUrl, 'POST', '/api/v3/shadow/sync', { cookie: yangCookie, body: {} })).status, 403);
    assert.equal((await reqJson(baseUrl, 'GET', '/api/v3/me/workspaces', { cookie: techCookie })).status, 403);
    assert.equal((await reqJson(baseUrl, 'POST', '/api/v3/shadow/sync', { cookie: adminCookie, body: {}, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);

    // Agent yang before inherit -> only 1 workspace
    const meBefore = await reqJson(baseUrl, 'GET', '/api/v3/me/workspaces', { cookie: yangCookie });
    assert.equal(meBefore.status, 200);
    assert.deepEqual(meBefore.json.workspaces.map(w => w.slug), ['yang']);

    // Inherit mango into yang via static token
    const inh = await reqJson(baseUrl, 'POST', '/api/v3/workspaces/inherit', {
      cookie: adminCookie,
      body: { username: 'yang', token: tok1.json.token, reason: 'wave_m1_test' },
    });
    assert.equal(inh.status, 200);
    const meAfter = await reqJson(baseUrl, 'GET', '/api/v3/me/workspaces', { cookie: yangCookie });
    assert.deepEqual(meAfter.json.workspaces.map(w => w.slug), ['yang', 'mango']);

    // Instant revoke
    const rev = await reqJson(baseUrl, 'POST', '/api/v3/workspaces/grants/revoke', {
      cookie: adminCookie,
      body: { username: 'yang', workspaceUid: mangoWs.workspaceUid, reason: 'wave_m1_revoke' },
    });
    assert.equal(rev.status, 200);
    const meRevoked = await reqJson(baseUrl, 'GET', '/api/v3/me/workspaces', { cookie: yangCookie });
    assert.deepEqual(meRevoked.json.workspaces.map(w => w.slug), ['yang']);

    // Onboard newcomer + re-sync #3 preserves onboarded user/workspace/grant!
    const onb = await reqJson(baseUrl, 'POST', '/api/v3/workspaces/onboard', {
      cookie: adminCookie,
      body: { username: 'newcomer01', name: '小林', slug: 'newcomer01', inheritTokens: tok1.json.token },
    });
    assert.equal(onb.status, 200);
    assert.equal(onb.json.inherited.length, 1);
    const s3 = await reqJson(baseUrl, 'POST', '/api/v3/shadow/sync', { cookie: adminCookie, body: {} });
    assert.equal(s3.status, 200);
    assert.equal(s3.json.report.parity.driftCount, 0);
    const wsAfter = await reqJson(baseUrl, 'GET', '/api/v3/workspaces', { cookie: adminCookie });
    assert(wsAfter.json.workspaces.some(w => w.slug === 'newcomer01'), 'Shadow sync must preserve onboarded V3 workspace');

    // Audit & Panorama endpoints
    const pan = await reqJson(baseUrl, 'GET', '/api/v3/supervisor/persons', { cookie: adminCookie });
    assert.equal(pan.status, 200);
    assert.equal(pan.json.totalPersons, 2);
    assert.equal(pan.json.multiWorkspaceCount, 1);
    const aud = await reqJson(baseUrl, 'GET', '/api/v3/workspaces/audit?limit=20', { cookie: adminCookie });
    assert.equal(aud.status, 200);
    assert(aud.json.logs.some(l => l.action === 'workspace.token_revealed'));
    assert(aud.json.logs.some(l => l.action === 'workspace.inherited_via_token'));
    assert(aud.json.logs.some(l => l.action === 'workspace.grant_revoked'));
  } finally {
    await v3Gov.close();
    await new Promise(r => srv.close(r));
    site.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
