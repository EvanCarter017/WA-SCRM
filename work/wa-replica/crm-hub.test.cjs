'use strict';

// Hard guard: prevent local SQLite unit tests from ever inheriting live production PG16 / site env vars
// when executed inside a running production container (e.g. docker exec wa-scrm-master node --test ...).
for (const envKey of [
  'WA_SCRM_PG_URL',
  'WA_SCRM_PG_ADMIN_URL',
  'WA_SCRM_PG_APP_PASSWORD',
  'WA_SCRM_PG_LIVE_DOCS',
  'WA_SCRM_V3_PG_APP_URL',
  'WA_SCRM_V3_PG_ADMIN_URL',
  'WA_SCRM_V3_PG_APP_PASSWORD',
  'WA_SCRM_SITE',
  'WA_SCRM_DATA_DIR',
  'WA_SCRM_BIND',
]) {
  delete process.env[envKey];
}

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const { normalizePhone, normalizeEmail, signPostHeaders, verifyHmacRequest } = require('./crm-hub-shared.cjs');
const { migrateV1ToCrmDb } = require('./crm-hub-migrate.cjs');
const { createCrmHubApi } = require('./crm-hub-api.cjs');
const siteApi = require('./site-api.cjs');

function makeTempDir(prefix = 'wa-scrm-v2-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function seedLegacySiteDb(dbPath, customers, messagesByCid = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE IF NOT EXISTS doc (key TEXT PRIMARY KEY, json TEXT NOT NULL);`);
  db.prepare(`INSERT OR REPLACE INTO doc(key, json) VALUES ('customers', ?)`).run(JSON.stringify(customers));
  for (const [cid, msgs] of Object.entries(messagesByCid)) {
    db.prepare(`INSERT OR REPLACE INTO doc(key, json) VALUES (?, ?)`).run(`messages/${cid}`, JSON.stringify(msgs));
  }
  db.close();
}

/**
 * Minimal RFC 6455 raw Node client for verifying real WebSocket upgrade, 403 rejection, and live frames.
 */
function connectRawWs({ port, path: wsPath = '/api/crm/ws', cookie = '' }) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, '127.0.0.1');
    const messages = [];
    const waiters = [];
    let headDone = false;
    let buf = Buffer.alloc(0);

    function flushWaiters() {
      while (waiters.length > 0 && messages.length > 0) {
        const w = waiters.shift();
        w.resolve(messages.shift());
      }
    }

    function parseFrames() {
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (opcode === 0x1) {
          messages.push(JSON.parse(payload.toString('utf8')));
          flushWaiters();
        }
      }
    }

    socket.on('connect', () => {
      const headers = [
        `GET ${wsPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
      ];
      if (cookie) headers.push(`Cookie: ${cookie}`);
      socket.write(headers.join('\r\n') + '\r\n\r\n');
    });

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!headDone) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const head = buf.subarray(0, idx).toString('utf8');
        buf = buf.subarray(idx + 4);
        headDone = true;
        const statusLine = head.split('\r\n')[0] || '';
        const status = Number((statusLine.match(/HTTP\/1\.\d\s+(\d+)/) || [])[1] || 0);
        if (status !== 101) {
          socket.destroy();
          resolve({ status, close: () => {}, nextMessage: () => Promise.reject(new Error('not connected')), messages });
          return;
        }
        parseFrames();
        resolve({
          status,
          messages,
          nextMessage: (timeoutMs = 2000) => {
            if (messages.length > 0) return Promise.resolve(messages.shift());
            return new Promise((res, rej) => {
              const t = setTimeout(() => rej(new Error(`WS timeout after ${timeoutMs}ms`)), timeoutMs);
              waiters.push({
                resolve: (m) => {
                  clearTimeout(t);
                  res(m);
                },
              });
            });
          },
          close: () => {
            try { socket.destroy(); } catch {}
          },
        });
        return;
      }
      parseFrames();
    });

    socket.on('error', reject);
  });
}

async function startTestScrmServer(dir, hubOptions = {}) {
  const site = siteApi.create({ dir, siteId: 'master' });
  const crmHub = createCrmHubApi({
    dir,
    site,
    options: {
      enableTimers: false,
      storefrontSecret: 'test-sf-secret',
      omsSecret: 'test-oms-secret',
      ...hubOptions,
    },
  });

  // Seed test users across stores & roles
  const users = [
    { username: 'admin', name: 'Admin', role: 'admin', site: null, password: 'Password123!' },
    { username: 'guanghui', name: '光辉', role: 'agent', site: 'guanghui', password: 'Password123!' },
    { username: 'mango', name: '芒果', role: 'agent', site: 'mango', password: 'Password123!' },
    { username: 'lijun', name: '李军', role: 'agent', site: 'lijun', password: 'Password123!' },
    { username: 'techops', name: '运维', role: 'tech', site: null, password: 'Password123!' },
  ];
  for (const u of users) {
    await site.auth.createUser({ ...u, mustChange: false });
  }

  const server = http.createServer((req, res) => {
    const pathname = String(req.url || '/').split('?')[0];
    if (crmHub.isHubRoute(pathname)) {
      crmHub.handle(req, res, pathname).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }
    site.handle(req, res, pathname);
  });
  server.on('upgrade', (req, socket) => crmHub.handleUpgrade(req, socket));

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function login(username, password = 'Password123!') {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(res.status, 200, `login failed for ${username}`);
    const setCookie = res.headers.get('set-cookie') || '';
    return setCookie.split(';')[0];
  }

  return {
    server,
    port,
    baseUrl,
    site,
    crmHub,
    login,
    close: async () => {
      crmHub.close();
      site.close();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    },
  };
}

test('1. normalizePhone enforces PR/US +1 rule and rejects groups/invalid numbers', () => {
  assert.equal(normalizePhone('(787) 674-4579'), '+17876744579', 'Puerto Rico 787 must be +1, never +7');
  assert.equal(normalizePhone('939-555-0188'), '+19395550188');
  assert.equal(normalizePhone('1 (917) 555-0199'), '+19175550199');
  assert.equal(normalizePhone('0044 7700 900123'), '+447700900123');
  assert.equal(normalizePhone('12036304123456@g.us'), null);
  assert.equal(normalizePhone('0000000000'), null);
  assert.equal(normalizeEmail('  Alice.PR@Example.COM '), 'alice.pr@example.com');
});

test('2. SCRM-001/AC-09: V1 cold-backup & idempotent migration skips groups and archives legacy manual orders', () => {
  const dir = makeTempDir('wa-v1-mig-');
  try {
    seedLegacySiteDb(
      path.join(dir, 'site-guanghui.db'),
      [
        {
          id: 'c_gh_1',
          name: 'Elena PR',
          phone: '(787) 674-4579',
          email: 'elena@example.com',
          tags: ['VIP', '高意向'],
          notes: 'Guanghui note',
          orders: [
            { id: 'mo_1', number: '#OLD-1001', placedAt: '2026-01-10T10:00:00Z', shipping: 'delivered' },
          ],
        },
        {
          id: 'c_gh_group',
          name: 'Supplier Group',
          waChatId: '120363041234@g.us',
          isGroup: true,
        },
      ],
      { c_gh_1: [{ side: 'in', text: 'Hello from PR', createdAt: '2026-02-01T10:00:00Z' }] }
    );
    seedLegacySiteDb(path.join(dir, 'site-mango.db'), [
      {
        id: 'c_mg_1',
        name: 'Elena M',
        phone: '+1 787-674-4579',
        tags: ['老客'],
        notes: 'Mango note',
        orders: [
          { id: 'mo_2', number: '#OLD-2002', placedAt: '2026-02-15T10:00:00Z', shipping: 'transit' },
        ],
      },
    ]);

    const first = migrateV1ToCrmDb(dir);
    assert.ok(first.backupRoot && fs.existsSync(first.backupRoot), 'Cold backup directory must be created');
    assert.ok(first.backedUpFiles >= 2, 'All V1 site-*.db must be cold backed up');
    assert.equal(first.groupsSkipped, 1, 'WhatsApp @g.us group chat must be skipped');
    assert.equal(first.customersMigrated, 1, 'Same phone across 2 sites must produce 1 unified customer');
    assert.equal(first.customersMerged, 1, '2nd site record must merge into the 1st unified customer');
    assert.equal(first.legacyOrdersArchived, 2, '2 V1 manual orders must archive into legacy_manual_orders');

    // Run 2nd time to verify 100% idempotency
    const second = migrateV1ToCrmDb(dir, { skipBackup: true });
    assert.equal(second.customersMigrated, 0, 'Idempotent 2nd run must create 0 new customers');
    assert.equal(second.legacyOrdersArchived, 0, 'Idempotent 2nd run must duplicate 0 legacy orders');

    const db = new DatabaseSync(path.join(dir, 'crm.db'), { readOnly: true });
    const custCount = db.prepare(`SELECT COUNT(*) AS c FROM crm_customers`).get().c;
    const waCount = db.prepare(`SELECT COUNT(*) AS c FROM crm_wa_touchpoints`).get().c;
    const legCount = db.prepare(`SELECT COUNT(*) AS c FROM legacy_manual_orders`).get().c;
    const mirrorCount = db.prepare(`SELECT COUNT(*) AS c FROM scrm_orders_mirror`).get().c;
    const todoCount = db.prepare(`SELECT COUNT(*) AS c FROM crm_todos`).get().c;
    const cust = db.prepare(`SELECT * FROM crm_customers`).get();
    db.close();

    assert.equal(custCount, 1);
    assert.equal(waCount, 2, 'Both guanghui and mango WA touchpoints preserved');
    assert.equal(legCount, 2, 'Read-only legacy_manual_orders has exact 2 records');
    assert.equal(mirrorCount, 0, 'Legacy manual orders must NEVER enter scrm_orders_mirror');
    assert.equal(todoCount, 0, 'V1 migration must generate 0 automated todos');
    assert.equal(cust.primary_phone, '+17876744579');
    assert.ok(JSON.parse(cust.tags_json).includes('VIP') && JSON.parse(cust.tags_json).includes('老客'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. SCRM-001/AC-03: Dual-key atomic merge (PR phone + email) & historical split auto-stitching', async () => {
  const dir = makeTempDir('wa-dual-key-');
  const app = await startTestScrmServer(dir);
  try {
    const mangoCookie = await app.login('mango');
    const postOms = async (eventId, order) => {
      const raw = JSON.stringify({ eventType: 'oms.order.upserted', order });
      const res = await fetch(`${app.baseUrl}/api/oms-sync/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signPostHeaders('test-oms-secret', raw, eventId) },
        body: raw,
      });
      assert.equal(res.status, 200);
      return res.json();
    };

    // Part A: Email-only abandoned checkout -> later PR phone + same email paid order -> 1 customer
    const r1 = await postOms('ev_dk_1', {
      id: 'oms_ab_1',
      recordKind: 'abandoned',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      checkoutId: 'chk_pr_1',
      orderNumber: '#CHK-PR1',
      orderStatus: 'abandoned',
      fulfillmentStatus: 'unfulfilled',
      amount: '150.00',
      customerIdentity: { email: 'elena.pr@example.com', name: 'Elena' },
      updatedAt: new Date().toISOString(),
    });
    const r2 = await postOms('ev_dk_2', {
      id: 'oms_ord_1',
      recordKind: 'order',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      orderNumber: '#DH-5001',
      orderStatus: 'paid',
      fulfillmentStatus: 'unfulfilled',
      amount: '150.00',
      customerIdentity: { phone: '(787) 674-4579', email: 'ELENA.PR@example.com', name: 'Elena Rivera' },
      updatedAt: new Date().toISOString(),
    });
    assert.equal(r1.customerId, r2.customerId, 'Email-only + subsequent phone+email must merge atomically');

    const cRes = await fetch(`${app.baseUrl}/api/crm/customers/${r1.customerId}`, { headers: { Cookie: mangoCookie } });
    const cData = await cRes.json();
    // Agent receives masked PII by default while Supervisor/Admin sees full plaintext
    assert.equal(cData.customer.primaryPhone, '+1 ***-***-4579');
    assert.equal(cData.customer.primaryEmail, 'e***r@e***.com');
    assert.equal(cData.customer.orders.length, 2);
    const bossCookie3 = await app.login('admin');
    const bossData = await (await fetch(`${app.baseUrl}/api/crm/customers/${r1.customerId}`, { headers: { Cookie: bossCookie3 } })).json();
    assert.equal(bossData.customer.primaryPhone, '+17876744579');
    assert.equal(bossData.customer.primaryEmail, 'elena.pr@example.com');

    // Part B: Historical split (separate phone-only + separate email-only) auto-stitched on dual-key event
    const pOnly = await postOms('ev_split_p', {
      id: 'oms_sp_1',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      orderNumber: '#DH-6001',
      orderStatus: 'paid',
      amount: '80.00',
      customerIdentity: { phone: '+19175550101', name: 'Phone Half' },
      updatedAt: new Date().toISOString(),
    });
    const eOnly = await postOms('ev_split_e', {
      id: 'oms_sp_2',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      orderNumber: '#DH-6002',
      orderStatus: 'paid',
      amount: '90.00',
      customerIdentity: { email: 'stitch.me@example.com', name: 'Email Half' },
      updatedAt: new Date().toISOString(),
    });
    assert.notEqual(pOnly.customerId, eOnly.customerId);

    // Dual-key event arrives -> auto-stitched via crm_identity_links!
    await postOms('ev_split_both', {
      id: 'oms_sp_3',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      orderNumber: '#DH-6003',
      orderStatus: 'paid',
      amount: '100.00',
      customerIdentity: { phone: '(917) 555-0101', email: 'stitch.me@example.com', name: 'Stitched Whole' },
      updatedAt: new Date().toISOString(),
    });

    // Agent cannot probe by full email (2A anti-enumeration), but CAN search by order number or last 4 digits;
    // Admin/Supervisor can still search by full email.
    const blockedRes = await (await fetch(`${app.baseUrl}/api/crm/customers?q=stitch.me@example.com`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(blockedRes.blockedPiiSearch, true);
    assert.equal(blockedRes.items.length, 0);
    const listRes = await fetch(`${app.baseUrl}/api/crm/customers?q=%23DH-6003`, { headers: { Cookie: mangoCookie } });
    const listData = await listRes.json();
    assert.equal(listData.items.length, 1, 'Auto-stitched customer must appear once in list');
    const adminListData = await (await fetch(`${app.baseUrl}/api/crm/customers?q=stitch.me@example.com`, { headers: { Cookie: bossCookie3 } })).json();
    assert.equal(adminListData.items.length, 1, 'Supervisor can still search full email');
    const detail = await (await fetch(`${app.baseUrl}/api/crm/customers/${listData.items[0].id}`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(detail.customer.orders.length, 3, 'All 3 orders across both halves visible after auto-stitch');
    assert.equal(detail.customer.linkedIdentities.length, 1);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4. SCRM-002/AC-04: Manual soft-link merge, 409 phone conflict guard, 403 cross-agent guard, & 100% lossless unlink', async () => {
  const dir = makeTempDir('wa-soft-link-');
  const app = await startTestScrmServer(dir);
  try {
    const mangoCookie = await app.login('mango');
    const lijunCookie = await app.login('lijun');

    // Create stranger WA customer for mango
    const jumpRes = await fetch(`${app.baseUrl}/api/crm/customers/resolve-jump`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mangoCookie },
      body: JSON.stringify({ phone: '+19175559999', name: 'Stranger WA', storeId: 's0010', storeDomain: 'dalhoben.com' }),
    });
    const strangerId = (await jumpRes.json()).customerId;

    // Ingest email-only order #DH-10982
    const postOms = async (eventId, order) => {
      const raw = JSON.stringify({ eventType: 'oms.order.upserted', order });
      const res = await fetch(`${app.baseUrl}/api/oms-sync/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signPostHeaders('test-oms-secret', raw, eventId) },
        body: raw,
      });
      assert.equal(res.status, 200);
      return res.json();
    };
    const emailOrd = await postOms('ev_sl_1', {
      id: 'oms_dh_10982',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      orderNumber: '#DH-10982',
      orderStatus: 'paid',
      fulfillmentStatus: 'in_transit',
      amount: '240.00',
      customerIdentity: { email: 'buyer10982@example.com', name: 'Hidden Buyer' },
      shipments: [{ trackingNumber: '940011189922334455', status: 'in_transit', lastEventText: 'In transit Miami' }],
      updatedAt: new Date().toISOString(),
    });
    const emailCustId = emailOrd.customerId;

    // Agent searches #DH-10982
    const srch = await (await fetch(`${app.baseUrl}/api/crm/identities/search?q=%23DH-10982`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(srch.items.length, 1);
    assert.equal(srch.items[0].customerId, emailCustId);

    // Unauthorized agent lijun cannot link mango's customer -> 403
    const unauthLink = await fetch(`${app.baseUrl}/api/crm/identities/link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: lijunCookie },
      body: JSON.stringify({ primaryCustomerId: strangerId, linkedCustomerId: emailCustId }),
    });
    assert.equal(unauthLink.status, 403);

    // Mango links stranger WA customer -> email-only order customer
    const linkRes = await fetch(`${app.baseUrl}/api/crm/identities/link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mangoCookie },
      body: JSON.stringify({ primaryCustomerId: strangerId, linkedCustomerId: emailCustId }),
    });
    assert.equal(linkRes.status, 200);
    const { linkId } = await linkRes.json();

    // Even a mid-link order arriving for buyer10982@example.com stays pinned to emailCustId leaf!
    await postOms('ev_sl_mid', {
      id: 'oms_dh_10983',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      orderNumber: '#DH-10983',
      orderStatus: 'paid',
      fulfillmentStatus: 'delivered',
      amount: '120.00',
      customerIdentity: { email: 'buyer10982@example.com', name: 'Hidden Buyer' },
      updatedAt: new Date().toISOString(),
    });

    const merged = await (await fetch(`${app.baseUrl}/api/crm/customers/${strangerId}`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(merged.customer.orders.length, 2, 'Both pre-link and mid-link orders visible on merged view');
    assert.equal(merged.customer.primaryEmail, 'b***2@e***.com');
    const bossCookie4 = await app.login('admin');
    const bossMerged = await (await fetch(`${app.baseUrl}/api/crm/customers/${strangerId}`, { headers: { Cookie: bossCookie4 } })).json();
    assert.equal(bossMerged.customer.primaryEmail, 'buyer10982@example.com');

    // Unlink -> 100% lossless separation, ZERO residue on stranger WA customer!
    const unlinkRes = await fetch(`${app.baseUrl}/api/crm/identities/unlink`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mangoCookie },
      body: JSON.stringify({ linkId }),
    });
    assert.equal(unlinkRes.status, 200);

    const afterStranger = await (await fetch(`${app.baseUrl}/api/crm/customers/${strangerId}`, { headers: { Cookie: mangoCookie } })).json();
    const afterEmail = await (await fetch(`${app.baseUrl}/api/crm/customers/${emailCustId}`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(afterStranger.customer.orders.length, 0, 'Unlinked WA customer must have 0 residual orders');
    assert.equal(afterStranger.customer.primaryEmail, null, 'Unlinked WA customer must have 0 email pollution');
    assert.equal(afterEmail.customer.orders.length, 2, 'Email customer retains 100% of orders losslessly');

    // Conflict warning when linking two archives with DIFFERENT phone numbers -> HTTP 409 requiresConfirm
    const otherPhoneRes = await fetch(`${app.baseUrl}/api/crm/customers/resolve-jump`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mangoCookie },
      body: JSON.stringify({ phone: '+13055558888', name: 'Other Phone', storeId: 's0010', storeDomain: 'dalhoben.com' }),
    });
    const otherPhoneId = (await otherPhoneRes.json()).customerId;
    const conflictRes = await fetch(`${app.baseUrl}/api/crm/identities/link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mangoCookie },
      body: JSON.stringify({ primaryCustomerId: strangerId, linkedCustomerId: otherPhoneId }),
    });
    assert.equal(conflictRes.status, 409);
    const conflictBody = await conflictRes.json();
    assert.equal(conflictBody.requiresConfirm, true);
    assert.equal(conflictBody.conflictPhone, '+1 ***-***-8888');

    const forceRes = await fetch(`${app.baseUrl}/api/crm/identities/link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mangoCookie },
      body: JSON.stringify({ primaryCustomerId: strangerId, linkedCustomerId: otherPhoneId, force: true }),
    });
    assert.equal(forceRes.status, 200);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('5. SCRM-003/AC-01/AC-05: Cross-store touchpoint unlock, anti-collision banner, & strict /tech 403 isolation', async () => {
  const dir = makeTempDir('wa-isolation-');
  const app = await startTestScrmServer(dir);
  try {
    const ghCookie = await app.login('guanghui');
    const mangoCookie = await app.login('mango');
    const lijunCookie = await app.login('lijun');
    const techCookie = await app.login('techops');

    const postOms = async (eventId, order) => {
      const raw = JSON.stringify({ eventType: 'oms.order.upserted', order });
      const res = await fetch(`${app.baseUrl}/api/oms-sync/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signPostHeaders('test-oms-secret', raw, eventId) },
        body: raw,
      });
      assert.equal(res.status, 200);
      return res.json();
    };

    // Customer buys on s0008 (guanghui) AND s0010 (mango)
    const o1 = await postOms('ev_xs_1', {
      id: 'oms_xs_1',
      storeId: 's0008',
      storeDomain: 'lumornea.com',
      orderNumber: '#LR-8001',
      orderStatus: 'paid',
      amount: '180.00',
      customerIdentity: { phone: '+14155550123', email: 'cross@example.com', name: 'Cross Buyer' },
      updatedAt: new Date().toISOString(),
    });
    await postOms('ev_xs_2', {
      id: 'oms_xs_2',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      orderNumber: '#DH-9001',
      orderStatus: 'paid',
      amount: '220.00',
      customerIdentity: { phone: '+14155550123', email: 'cross@example.com', name: 'Cross Buyer' },
      updatedAt: new Date().toISOString(),
    });

    // Guanghui records a WhatsApp contact -> mango must see anti-collision banner with guanghui's name
    const contactRes = await fetch(`${app.baseUrl}/api/crm/customers/${o1.customerId}/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: ghCookie },
      body: JSON.stringify({ channel: 'WhatsApp', preview: 'Hi, checking on your order' }),
    });
    assert.equal(contactRes.status, 200);

    const bossCookie5 = await app.login('admin');
    // Under default 1A cross-agent isolation, each agent only sees own-store orders & NO collision banner;
    // Supervisor sees full cross-store panorama + anti-collision banner!
    const ghView = await (await fetch(`${app.baseUrl}/api/crm/customers/${o1.customerId}`, { headers: { Cookie: ghCookie } })).json();
    const mgView = await (await fetch(`${app.baseUrl}/api/crm/customers/${o1.customerId}`, { headers: { Cookie: mangoCookie } })).json();
    const bossView = await (await fetch(`${app.baseUrl}/api/crm/customers/${o1.customerId}`, { headers: { Cookie: bossCookie5 } })).json();
    assert.equal(ghView.customer.orders.length, 1, '1A default: Guanghui only sees own s0008 order');
    assert.equal(mgView.customer.orders.length, 1, '1A default: Mango only sees own s0010 order');
    assert.equal(mgView.customer.collisionBanner, null, '1A default: collisionBanner hidden from agents');
    assert.equal(bossView.customer.orders.length, 2, 'Supervisor sees all cross-store orders');
    assert.equal(bossView.customer.collisionBanner.active, true);
    assert.ok(bossView.customer.collisionBanner.text.includes('光辉'), 'Supervisor anti-collision banner shows who contacted last');

    // When Supervisor disables crossAgentIsolationEnabled, both agents unlock cross-store orders + anti-collision banner
    const offRes = await fetch(`${app.baseUrl}/api/crm/pii/policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: bossCookie5 },
      body: JSON.stringify({ crossAgentIsolationEnabled: false }),
    });
    assert.equal(offRes.status, 200);
    const ghUnlocked = await (await fetch(`${app.baseUrl}/api/crm/customers/${o1.customerId}`, { headers: { Cookie: ghCookie } })).json();
    const mgUnlocked = await (await fetch(`${app.baseUrl}/api/crm/customers/${o1.customerId}`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(ghUnlocked.customer.orders.length, 2, 'Guanghui unlocks cross-store orders when 1A isolation disabled');
    assert.equal(mgUnlocked.customer.orders.length, 2, 'Mango unlocks cross-store orders when 1A isolation disabled');
    assert.equal(mgUnlocked.customer.collisionBanner.active, true);
    assert.ok(mgUnlocked.customer.collisionBanner.text.includes('光辉'), 'Anti-collision banner shows who contacted last when isolation off');

    // Lijun (s0006, zero touchpoint) sees 0 items and gets 403 on direct access
    const ljList = await (await fetch(`${app.baseUrl}/api/crm/customers`, { headers: { Cookie: lijunCookie } })).json();
    assert.equal(ljList.items.length, 0);
    const ljDirect = await fetch(`${app.baseUrl}/api/crm/customers/${o1.customerId}`, { headers: { Cookie: lijunCookie } });
    assert.equal(ljDirect.status, 403);

    // Tech ops gets 403 on ALL business HTTP routes AND 403 on WebSocket upgrade!
    assert.equal((await fetch(`${app.baseUrl}/api/crm/config`, { headers: { Cookie: techCookie } })).status, 403);
    assert.equal((await fetch(`${app.baseUrl}/api/crm/customers`, { headers: { Cookie: techCookie } })).status, 403);
    assert.equal((await fetch(`${app.baseUrl}/api/crm/todos`, { headers: { Cookie: techCookie } })).status, 403);
    const techWs = await connectRawWs({ port: app.port, cookie: techCookie });
    assert.equal(techWs.status, 403, '/api/crm/ws must reject tech role with HTTP 403');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('6. SCRM-004/AC-09: 12-item fingerprints, anonymous 422 reject, 5m revisit dedup, birthday save, & 30s manual refresh', async () => {
  const dir = makeTempDir('wa-fp-');
  const app = await startTestScrmServer(dir);

  // Spin up local mock storefront snapshot server to verify manual refresh
  let snapshotHits = 0;
  const mockSf = http.createServer((req, res) => {
    const v = verifyHmacRequest({ method: 'GET', url: req.url, headers: req.headers, secret: 'test-sf-secret' });
    if (!v.ok) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: v.error }));
      return;
    }
    snapshotHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      customer: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        storeCustomerId: 'wc_777',
        phone: '+16465550199',
        email: 'fp@example.com',
        name: 'FP Buyer',
        birthday: null,
        cartItems: [{ productId: 'p99', title: 'BPC-157 10mg', qty: 3, price: '89.00' }],
        viewedProducts: [{ productId: 'p99', title: 'BPC-157 10mg', viewCount: 5 }],
        updatedAt: new Date(Date.now() + 5000).toISOString(),
      },
    }));
  });
  await new Promise((r) => mockSf.listen(0, '127.0.0.1', r));
  const sfUrl = `http://127.0.0.1:${mockSf.address().port}`;
  app.crmHub.service.updateStoreConfig('s0010', { apiBaseUrl: sfUrl, webhookSecret: 'test-sf-secret' });

  try {
    const mangoCookie = await app.login('mango');
    const postSf = async (eventId, payload) => {
      const raw = JSON.stringify(payload);
      return fetch(`${app.baseUrl}/api/hub/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signPostHeaders('test-sf-secret', raw, eventId) },
        body: raw,
      });
    };

    // Anonymous visitor -> HTTP 422
    const anonRes = await postSf('ev_anon_1', {
      eventType: 'customer.revisited',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      customer: { storeDomain: 'dalhoben.com', viewedProducts: [{ title: 'Item' }] },
    });
    assert.equal(anonRes.status, 422);

    // Identified 12-item snapshot with birthday: null -> 200
    const idRes = await postSf('ev_fp_1', {
      eventType: 'customer.identified',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      customer: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        storeCustomerId: 'wc_777',
        phone: '(646) 555-0199',
        email: 'fp@example.com',
        name: 'FP Buyer',
        birthday: null,
        language: 'en-US',
        address: { country: 'US', state: 'NY', city: 'New York' },
        attribution: { utmSource: 'meta', utmCampaign: 'q4_peptide', gclid: 'gcl_123' },
        firstVisitedAt: '2026-10-01T00:00:00Z',
        lastVisitedAt: '2026-12-04T00:00:00Z',
        followedProducts: [{ productId: 'p1', title: 'Tirzepatide 15mg' }],
        viewedProducts: [{ productId: 'p2', title: 'Retatrutide 10mg', viewCount: 2 }],
        cartItems: [{ productId: 'p2', title: 'Retatrutide 10mg', qty: 1, price: '120.00' }],
        purchasedProducts: [{ productId: 'p1', title: 'Tirzepatide 15mg', totalQty: 2 }],
        tags: ['meta_ad', 'vip_interest'],
        updatedAt: new Date().toISOString(),
      },
    });
    assert.equal(idRes.status, 200);
    const { customerId } = await idRes.json();

    // Two revisit events within 5m -> 2nd throttled
    const rev1 = await (await postSf('ev_rev_1', {
      eventType: 'customer.revisited',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      customer: { storeDomain: 'dalhoben.com', phone: '+16465550199', updatedAt: new Date(Date.now() + 1000).toISOString() },
    })).json();
    const rev2 = await (await postSf('ev_rev_2', {
      eventType: 'customer.revisited',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      customer: { storeDomain: 'dalhoben.com', phone: '+16465550199', updatedAt: new Date(Date.now() + 2000).toISOString() },
    })).json();
    assert.equal(rev1.throttledNotify, false);
    assert.equal(rev2.throttledNotify, true, '2nd revisit within 5m must be server-side deduplicated');

    // Manual birthday edit persisted
    const bRes = await fetch(`${app.baseUrl}/api/crm/customers/${customerId}/birthday`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mangoCookie },
      body: JSON.stringify({ birthday: '1991-08-20' }),
    });
    assert.equal(bRes.status, 200);

    // Manual fingerprint refresh pulls live cart from mock storefront; 2nd call within 30s returns 429
    const ref1 = await fetch(`${app.baseUrl}/api/crm/customers/${customerId}/refresh-fingerprint`, {
      method: 'POST',
      headers: { Cookie: mangoCookie },
    });
    assert.equal(ref1.status, 200);
    const refBody = await ref1.json();
    assert.equal(snapshotHits, 1);
    assert.equal(refBody.customer.birthday, '1991-08-20');
    assert.equal(refBody.customer.fingerprints[0].cartItems[0].title, 'BPC-157 10mg');

    const ref2 = await fetch(`${app.baseUrl}/api/crm/customers/${customerId}/refresh-fingerprint`, {
      method: 'POST',
      headers: { Cookie: mangoCookie },
    });
    assert.equal(ref2.status, 429, '30s per-customer manual refresh rate limit enforced');
  } finally {
    await new Promise((r) => mockSf.close(r));
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('7. SCRM-005/006 + AC-06/07/08: Automated Todo Engine ($0 reship guard, cooldown, exception WS push, delivered tag, backfill silence)', async () => {
  const dir = makeTempDir('wa-todos-ws-');
  const app = await startTestScrmServer(dir, { abandonedCooldownMs: 60 });
  let mangoWs = null;
  let lijunWs = null;
  try {
    const mangoCookie = await app.login('mango');
    const lijunCookie = await app.login('lijun');

    mangoWs = await connectRawWs({ port: app.port, cookie: mangoCookie });
    lijunWs = await connectRawWs({ port: app.port, cookie: lijunCookie });
    assert.equal(mangoWs.status, 101);
    assert.equal(lijunWs.status, 101);
    assert.equal((await mangoWs.nextMessage()).type, 'ws:ready');
    assert.equal((await lijunWs.nextMessage()).type, 'ws:ready');

    const postOms = async (eventId, order, extra = {}) => {
      const raw = JSON.stringify({ eventType: 'oms.order.upserted', order, ...extra });
      const res = await fetch(`${app.baseUrl}/api/oms-sync/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signPostHeaders('test-oms-secret', raw, eventId) },
        body: raw,
      });
      assert.equal(res.status, 200);
      return res.json();
    };

    // 1. Abandoned checkout -> starts in pending_cooldown (NOT active yet)
    const nowIso = new Date().toISOString();
    const ab = await postOms('ev_td_ab', {
      id: 'oms_td_ab1',
      recordKind: 'abandoned',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      checkoutId: 'chk_td_1',
      orderNumber: '#CHK-TD1',
      orderStatus: 'abandoned',
      fulfillmentStatus: 'unfulfilled',
      amount: '199.00',
      placedAt: nowIso,
      updatedAt: nowIso,
      customerIdentity: { phone: '+17875551111', email: 'td@example.com', name: 'Todo Buyer' },
    });
    assert.equal((await (await fetch(`${app.baseUrl}/api/crm/todos?status=active`, { headers: { Cookie: mangoCookie } })).json()).items.length, 0);

    // 2. $0 reship arrives for SAME customer & store -> MUST NOT clear pending abandoned cooldown todo!
    await postOms('ev_td_reship', {
      id: 'oms_td_reship1',
      recordKind: 'order',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      orderNumber: '#DH-RESHIP-1',
      orderRelationType: 'reship',
      parentOrderNumber: '#DH-ORIG-1',
      orderStatus: 'paid',
      fulfillmentStatus: 'in_transit',
      amount: '0.00',
      placedAt: new Date(Date.now() + 10).toISOString(),
      updatedAt: new Date(Date.now() + 10).toISOString(),
      customerIdentity: { phone: '+17875551111', email: 'td@example.com' },
    });

    // 3. Cooldown elapses -> persisted todo promotes to active!
    await new Promise((r) => setTimeout(r, 90));
    const prom = app.crmHub.service.processDueCooldownTodos();
    assert.equal(prom.activatedCount, 1, '$0 reship must NEVER prevent abandoned cooldown from activating');

    const activeTodos = (await (await fetch(`${app.baseUrl}/api/crm/todos?status=active`, { headers: { Cookie: mangoCookie } })).json()).items;
    assert.equal(activeTodos.length, 1);
    assert.equal(activeTodos[0].badge, '弃单待催付');

    // 4. Normal paid order arrives -> auto-resolves abandoned todo!
    await postOms('ev_td_paid', {
      id: 'oms_td_paid1',
      recordKind: 'order',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      orderNumber: '#DH-PAID-1',
      orderRelationType: 'normal',
      orderStatus: 'paid',
      fulfillmentStatus: 'in_transit',
      amount: '199.00',
      placedAt: new Date(Date.now() + 20).toISOString(),
      updatedAt: new Date(Date.now() + 20).toISOString(),
      customerIdentity: { phone: '+17875551111', email: 'td@example.com' },
      shipments: [{ trackingNumber: '1Z999AA101', status: 'in_transit', lastEventText: 'Departed facility' }],
    });
    const afterPaidTodos = (await (await fetch(`${app.baseUrl}/api/crm/todos?status=active`, { headers: { Cookie: mangoCookie } })).json()).items;
    assert.equal(afterPaidTodos.length, 0, 'Normal paid order must auto-resolve abandoned checkout todo');

    // Drain previous WS events for mango
    mangoWs.messages.length = 0;

    // 5. 17TRACK Exception -> ZERO-DELAY urgent red pinned todo + live WS push to mango (0 frames to lijun!)
    await postOms('ev_td_exc', {
      id: 'oms_td_paid1',
      recordKind: 'order',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      orderNumber: '#DH-PAID-1',
      orderStatus: 'paid',
      fulfillmentStatus: 'exception',
      amount: '199.00',
      updatedAt: new Date(Date.now() + 50).toISOString(),
      customerIdentity: { phone: '+17875551111', email: 'td@example.com' },
      shipments: [{ trackingNumber: '1Z999AA101', status: 'exception', lastEventText: 'Held at customs' }],
    });

    const wsMsg1 = await mangoWs.nextMessage(1500);
    const wsMsg2 = await mangoWs.nextMessage(1500);
    assert.deepEqual([wsMsg1.type, wsMsg2.type].sort(), ['order:updated', 'todo:changed']);
    assert.equal(lijunWs.messages.length, 0, 'Unauthorized agent WS must receive 0 frames for other-store customer');

    const excTodos = (await (await fetch(`${app.baseUrl}/api/crm/todos?status=active`, { headers: { Cookie: mangoCookie } })).json()).items;
    assert.equal(excTodos.length, 1);
    assert.equal(excTodos[0].priority, 'urgent');
    assert.equal(excTodos[0].badge, '物流异常');

    // 6. 17TRACK Delivered -> auto-adds repurchase care tag & resolves exception alert
    await postOms('ev_td_del', {
      id: 'oms_td_paid1',
      recordKind: 'order',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      orderNumber: '#DH-PAID-1',
      orderStatus: 'paid',
      fulfillmentStatus: 'delivered',
      deliveredAt: new Date(Date.now() + 100).toISOString(),
      amount: '199.00',
      updatedAt: new Date(Date.now() + 100).toISOString(),
      customerIdentity: { phone: '+17875551111', email: 'td@example.com' },
      shipments: [{ trackingNumber: '1Z999AA101', status: 'delivered', lastEventText: 'Delivered front door' }],
    });
    const cust360 = (await (await fetch(`${app.baseUrl}/api/crm/customers/${ab.customerId}`, { headers: { Cookie: mangoCookie } })).json()).customer;
    assert.ok(cust360.tags.includes('已签收·待复购关怀'), 'Delivered must add repurchase care tag');
    assert.equal((await (await fetch(`${app.baseUrl}/api/crm/todos?status=active`, { headers: { Cookie: mangoCookie } })).json()).items.length, 0);

    // 7. Historical backfill order -> 0 todos, 0 repurchase tag spam!
    const oldDate = new Date(Date.now() - 45 * 86400 * 1000).toISOString();
    const hist = await postOms(
      'ev_td_hist',
      {
        id: 'oms_td_old1',
        recordKind: 'order',
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        orderNumber: '#DH-OLD-99',
        orderStatus: 'paid',
        fulfillmentStatus: 'exception',
        amount: '300.00',
        placedAt: oldDate,
        updatedAt: oldDate,
        customerIdentity: { phone: '+17875559998', email: 'old@example.com', name: 'Old Buyer' },
      },
      { isHistoricalBackfill: true }
    );
    assert.equal(hist.todosChanged.length, 0, 'Historical backfill must create 0 todos');
  } finally {
    mangoWs?.close();
    lijunWs?.close();
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 8. REAL two-server d:\OMS <-> d:\SCRM live integration test (runs automatically when sibling OMS repo is present)
const omsServerPath = path.resolve(__dirname, '../../../OMS/src/server.js');
if (fs.existsSync(omsServerPath)) {
  test('8. LIVE Cross-System OMS <-> SCRM: signed push, 17TRACK Exception -> SCRM WS, & cursor catch-up after downtime', async () => {
    const scrmDir = makeTempDir('wa-live-scrm-');
    const scrmDir2 = makeTempDir('wa-live-scrm-pull-');
    const omsDir = makeTempDir('wa-live-oms-');
    const { createOmsApp } = require(omsServerPath);
    const { sign17TrackWebhook } = require(path.resolve(__dirname, '../../../OMS/src/hmac.js'));

    let scrm = null;
    let scrm2 = null;
    let oms = null;
    let ws = null;
    try {
      // Start SCRM first
      scrm = await startTestScrmServer(scrmDir, { omsSecret: 'live-shared-secret' });
      // Start real OMS pointing at live SCRM webhook!
      oms = await createOmsApp({
        skipEnvFile: true,
        port: 0,
        host: '127.0.0.1',
        dbPath: path.join(omsDir, 'oms.db'),
        backupDir: path.join(omsDir, 'backups'),
        storefrontSecret: 'live-sf-secret',
        scrmWebhookUrl: `${scrm.baseUrl}/api/oms-sync/events`,
        scrmSecret: 'live-shared-secret',
        track17ApiKey: 'live-17t-key',
        track17WebhookSecret: 'live-17t-key',
        track17ApiBase: 'http://127.0.0.1:1',
        enableWorkers: false,
      });
      const omsAddr = await oms.start();
      const omsBaseUrl = `http://127.0.0.1:${omsAddr.port}`;
      // Also wire a cold SCRM instance's cursor pull URL to live OMS!
      scrm2 = await startTestScrmServer(scrmDir2, {
        omsSecret: 'live-shared-secret',
        omsBaseUrl,
      });
      const mangoCookie = await scrm.login('mango');
      const adminCookie2 = await scrm2.login('admin');
      ws = await connectRawWs({ port: scrm.port, cookie: mangoCookie });
      assert.equal((await ws.nextMessage()).type, 'ws:ready');

      // Step 1: Storefront sends paid order with tracking to OMS -> OMS pushes signed webhook to SCRM!
      const ordBody = JSON.stringify({
        eventType: 'order.created',
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        order: {
          externalOrderId: 'wc_live_900',
          orderNumber: '#DH-LIVE-900',
          orderStatus: 'paid',
          amount: '310.00',
          currency: 'USD',
          placedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          customerIdentity: { phone: '(787) 674-4579', email: 'live@example.com', name: 'Live PR Buyer' },
          items: [{ sku: 'RTA-10', title: 'Retatrutide 10mg', qty: 2, price: '155.00' }],
          shipments: [{ trackingNumber: '9400999888777666', carrierCode: '21051', status: 'in_transit' }],
        },
      });
      const rIngest = await fetch(`${omsBaseUrl}/api/oms/v1/webhooks/storefront`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signPostHeaders('live-sf-secret', ordBody, 'ev_live_1') },
        body: ordBody,
      });
      assert.equal(rIngest.status, 200);

      // Flush OMS outbound queue directly to SCRM
      await oms.scrmSyncService.processOutboundQueue();
      const wsOrd = await ws.nextMessage(2000);
      assert.equal(wsOrd.type, 'order:updated');
      const wsCust = await ws.nextMessage(2000);
      assert.equal(wsCust.type, 'customer:updated');
      assert.equal(wsCust.tier, 'S');
      const wsNotif = await ws.nextMessage(2000);
      assert.equal(wsNotif.type, 'notification:created');
      assert.equal(wsNotif.notification.payload.toTier, 'S');
      assert.equal(wsNotif.notification.isBroadcast, false);

      // Step 2: 17TRACK pushes Exception webhook to OMS -> OMS pushes to SCRM -> SCRM pins urgent red alert + WS!
      const t17Body = JSON.stringify({
        event: 'TRACKING_UPDATED',
        data: {
          number: '9400999888777666',
          track_info: {
            latest_status: { status: 'Exception', sub_status: 'Exception_Customs' },
            latest_event: { description: 'Held by customs', time_iso: new Date().toISOString(), location: 'San Juan, PR' },
            tracking: { providers: [{ events: [{ description: 'Held by customs', time_iso: new Date().toISOString(), location: 'San Juan, PR' }] }] },
          },
        },
      });
      const r17 = await fetch(`${omsBaseUrl}/api/oms/v1/webhooks/17track`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', sign: sign17TrackWebhook(t17Body, 'live-17t-key') },
        body: t17Body,
      });
      assert.equal(r17.status, 200);
      await oms.scrmSyncService.processOutboundQueue();

      const m1 = await ws.nextMessage(2000);
      const m2 = await ws.nextMessage(2000);
      assert.deepEqual([m1.type, m2.type].sort(), ['order:updated', 'todo:changed']);

      const liveTodos = (await (await fetch(`${scrm.baseUrl}/api/crm/todos?status=active`, { headers: { Cookie: mangoCookie } })).json()).items;
      assert.equal(liveTodos.length, 1);
      assert.equal(liveTodos[0].badge, '物流异常');

      // Step 3: Cold SCRM instance (simulating missed push during downtime) runs cursor catch-up from OMS!
      const catchRes = await fetch(`${scrm2.baseUrl}/api/crm/oms/catch-up`, {
        method: 'POST',
        headers: { Cookie: adminCookie2 },
      });
      assert.equal(catchRes.status, 200);
      const catchBody = await catchRes.json();
      assert.equal(catchBody.ok, true);
      assert.equal(catchBody.pulled, 1, 'Cursor pull catches up 100% of orders from real OMS');

      const pulledList = (await (await fetch(`${scrm2.baseUrl}/api/crm/customers`, { headers: { Cookie: adminCookie2 } })).json()).items;
      assert.equal(pulledList.length, 1);
      assert.equal(pulledList[0].primaryPhone, '+17876744579');
    } finally {
      ws?.close();
      if (oms) {
        oms.server.closeAllConnections?.();
        await oms.stop();
      }
      if (scrm) await scrm.close();
      if (scrm2) await scrm2.close();
      fs.rmSync(scrmDir, { recursive: true, force: true });
      fs.rmSync(scrmDir2, { recursive: true, force: true });
      fs.rmSync(omsDir, { recursive: true, force: true });
    }
  });
}

test('9. Live subsite WAL sync bridge (OpenWA + PUT /api/data) & 12-field listCustomers contract', async () => {
  const { syncWaActivity, syncSiteCustomers } = require('./crm-hub-sync-bridge.cjs');
  const emptyDir = makeTempDir('scrm-no-crmdb-');
  const dir = makeTempDir('scrm-bridge-');
  const app = await startTestScrmServer(dir);
  try {
    // No-op when crm.db does not exist (legacy isolated tests unaffected)
    assert.equal(syncWaActivity({ dir: emptyDir, siteId: 'mango', chatId: '17875551111@c.us', side: 'out', preview: 'hi', actorName: '芒果' }), false);
    assert.equal(fs.existsSync(path.join(emptyDir, 'crm.db')), false);

    // Group chat skipped
    assert.equal(syncWaActivity({ dir, siteId: 'mango', chatId: '120363000@g.us', side: 'in', preview: 'group msg' }), false);

    const adminCookie = await app.login('admin');

    // Ingest fingerprint with all 12 atomic fields
    const nowIso = new Date().toISOString();
    const fpRaw = JSON.stringify({
      eventType: 'customer.identified',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      occurredAt: nowIso,
      customer: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        phone: '(787) 555-8821',
        email: 'twelve@example.com',
        name: 'Twelve Fields Buyer',
        birthday: '1993-04-12',
        mediaBuyer: 'mangguo',
        address: { street: '99 Palm St', city: 'San Juan', state: 'PR', postalCode: '00907', country: 'US' },
        firstVisitedAt: '2026-11-01T10:00:00Z',
        lastVisitedAt: nowIso,
        followedProducts: [{ title: 'BPC-157', price: '80.00' }],
        viewedProducts: [{ title: 'Retatrutide 20mg', viewCount: 5 }],
        cartItems: [{ title: 'TB-500', qty: 2, unitPrice: '65.00' }],
        purchasedProducts: [{ title: 'Tirzepatide 40mg', totalQty: 3 }],
        updatedAt: nowIso,
      },
    });
    const fpRes = await fetch(`${app.baseUrl}/api/hub/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signPostHeaders('test-sf-secret', fpRaw, 'evt_12f_1') },
      body: fpRaw,
    });
    assert.equal(fpRes.status, 200);

    // Outbound OpenWA send updates crm_wa_touchpoints + last_contact_by
    assert.equal(
      syncWaActivity({ dir, siteId: 'guanghui', chatId: '17875558821@c.us', side: 'out', preview: '已帮您核对快递', actorName: '光辉', occurredAt: nowIso }),
      true
    );

    // PUT /api/data customer bridge inserts new customer & skips group
    assert.equal(
      syncSiteCustomers({
        dir,
        siteId: 'mango',
        customers: [
          { id: 'c_grp', name: '货代群', waChat: '120363999@g.us', phone: '120363999@g.us' },
          { id: 'c_v1_new', name: 'Live Sync WA Lead', phone: '(305) 555-0188', email: 'livelead@example.com', waChat: '13055550188@c.us', updatedAt: nowIso },
        ],
        actorName: '芒果',
      }),
      true
    );

    const listRes = await (await fetch(`${app.baseUrl}/api/crm/customers`, { headers: { Cookie: adminCookie } })).json();
    assert.equal(listRes.items.length, 2, 'Group skipped; both 12-field buyer and bridged WA lead exist');
    const twelve = listRes.items.find((x) => x.primaryEmail === 'twelve@example.com');
    assert.ok(twelve);
    assert.equal(twelve.primaryPhone, '+17875558821');
    assert.equal(twelve.postalCode, '00907', 'postalCode must be returned as standalone field');
    assert.ok(twelve.addressLine.includes('99 Palm St'));
    assert.equal(twelve.birthday, '1993-04-12');
    assert.ok(twelve.mediaBuyerLabel.includes('芒果'));
    assert.equal(twelve.firstVisitedAt, '2026-11-01T10:00:00.000Z');
    assert.equal(twelve.latestOrderAt, null);
    assert.equal(twelve.followedProducts[0].title, 'BPC-157');
    assert.equal(twelve.viewedProducts[0].viewCount, 5);
    assert.equal(twelve.cartItems[0].qty, 2);
    assert.equal(twelve.cartCount, 1);
    assert.equal(twelve.cartQuantity, 2);
    assert.equal(twelve.purchasedProducts[0].totalQty, 3);
    assert.equal(twelve.lastContactBy, '光辉', 'Live OpenWA send updates lastContactBy in crm.db');
    assert.equal(twelve.lastContactChannel, 'WhatsApp');

    // Verify GET /api/crm/config exposes userBindings for admin store binding modal
    const cfgRes = await (await fetch(`${app.baseUrl}/api/crm/config`, { headers: { Cookie: adminCookie } })).json();
    assert.ok(Array.isArray(cfgRes.userBindings) && cfgRes.userBindings.some((u) => u.username === 'mango'));

    // Verify single-CRM manual customer create (email-only, no WA required), PATCH profile (tier/status/tags/notes) & batch-tags
    const createRes = await fetch(`${app.baseUrl}/api/crm/customers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Email Only Lead',
        email: 'emaillead@example.com',
        storeId: 's0010',
        postalCode: '10001',
        tier: 'A',
        customerStatus: 'organic',
        tags: ['新线索'],
        notes: '无WA纯邮箱咨询',
      }),
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.equal(created.customer.tier, 'A');
    assert.equal(created.customer.customerStatus, 'organic');
    assert.equal(created.customer.address.postalCode, '10001');

    const patchRes = await fetch(`${app.baseUrl}/api/crm/customers/${created.customerId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ tier: 'S', customerStatus: 'converted', tags: ['VIP', '已成交'], notes: '已升级VIP' }),
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.customer.tier, 'S');
    assert.equal(patched.customer.customerStatus, 'converted');
    assert.deepEqual(patched.customer.tags, ['VIP', '已成交']);

    const btAdd = await fetch(`${app.baseUrl}/api/crm/customers/batch-tags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ customerIds: [created.customerId, twelve.id], action: 'add', tags: ['批量活动'] }),
    });
    assert.equal(btAdd.status, 200);
    const afterAdd = (await (await fetch(`${app.baseUrl}/api/crm/customers?tier=S`, { headers: { Cookie: adminCookie } })).json()).items;
    assert.equal(afterAdd.length, 1);
    assert.ok(afterAdd[0].tags.includes('批量活动'));

    const btClear = await fetch(`${app.baseUrl}/api/crm/customers/batch-tags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ customerIds: [created.customerId], action: 'clear', tags: [] }),
    });
    assert.equal(btClear.status, 200);
    const afterClear = (await (await fetch(`${app.baseUrl}/api/crm/customers/${created.customerId}`, { headers: { Cookie: adminCookie } })).json()).customer;
    assert.deepEqual(afterClear.tags, []);

    // Verify DELETE /api/crm/customers/:id removes customer cleanly (tech/unauthorized still blocked)
    const delRes = await fetch(`${app.baseUrl}/api/crm/customers/${created.customerId}`, { method: 'DELETE', headers: { Cookie: adminCookie } });
    assert.equal(delRes.status, 200);
    const afterDel = await fetch(`${app.baseUrl}/api/crm/customers/${created.customerId}`, { headers: { Cookie: adminCookie } });
    assert.equal(afterDel.status, 404);
  } finally {
    await app.close();
    fs.rmSync(emptyDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('10. Option A HQ/Storefront direct connect: /api/hq-sync/events, v2 flagship, chat_sale, deterministic orderId & direct /api/hub/events abandoned checkout', async () => {
  const dir = makeTempDir('wa-crm-opta-');
  const app = await startTestScrmServer(dir, {
    storefrontSecret: 'sf-opta-sec',
    hqSecret: 'hq-opta-sec',
    abandonedCooldownMs: 30,
  });
  try {
    const adminCookie = await app.login('admin');
    const postSigned = async (route, secret, eventId, body) => {
      const raw = JSON.stringify(body);
      const res = await fetch(`${app.baseUrl}${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signPostHeaders(secret, raw, eventId) },
        body: raw,
      });
      assert.equal(res.status, 200, `${route} failed: ${res.status}`);
      return res.json();
    };
    const nowIso = new Date().toISOString();
    // Storefront pushes checkout.abandoned directly to /api/hub/events without surrogate order.id
    const ab = await postSigned('/api/hub/events', 'sf-opta-sec', 'evt_opta_ab1', {
      eventType: 'checkout.abandoned',
      storeId: 's0001',
      storeDomain: 'vialcovepeptides.com',
      order: {
        checkoutId: 'chk_s0001_99',
        orderNumber: '#CHK-99',
        totalAmount: '185.00',
        checkoutUrl: 'https://www.vialcovepeptides.com/checkout/?rec=99',
        updatedAt: nowIso,
        customerIdentity: { email: 'v2buyer@example.com', phone: '(787) 555-0246', name: 'V2 Direct Buyer' },
      },
    });
    assert.equal(ab.ok, true);
    assert.equal(ab.omsOrderId, 's0001:chk_s0001_99');

    // HQ Supply Hub pushes $0 reship to /api/hq-sync/events -> MUST NOT clear abandoned todo
    await postSigned('/api/hq-sync/events', 'hq-opta-sec', 'evt_opta_reship1', {
      eventType: 'hq.order.upserted',
      storeId: 's0001',
      storeDomain: 'vialcovepeptides.com',
      order: {
        orderNumber: 'PR20261205501-BF1',
        orderRelationType: 'reship',
        parentOrderNumber: 'PR20261205501',
        orderStatus: 'paid',
        fulfillmentStatus: 'label_created',
        totalAmount: '0.00',
        updatedAt: new Date(Date.now() + 10).toISOString(),
        customerIdentity: { email: 'v2buyer@example.com' },
      },
    });
    await new Promise(r => setTimeout(r, 60));
    assert.equal(app.crmHub.service.processDueCooldownTodos().activatedCount, 1);

    // HQ pushes v2.vialcovepeptides.com Astro flagship order & chat_sale offline order
    const v2Ord = await postSigned('/api/hq-sync/events', 'hq-opta-sec', 'evt_opta_v2_1', {
      eventType: 'hq.order.upserted',
      storeId: 'v2',
      storeDomain: 'v2.vialcovepeptides.com',
      order: {
        externalOrderId: 'vc2_8801',
        orderNumber: 'VC2-8801',
        orderRelationType: 'normal',
        orderStatus: 'paid',
        fulfillmentStatus: 'in_transit',
        totalAmount: '310.00',
        updatedAt: new Date(Date.now() + 20).toISOString(),
        customerIdentity: { email: 'v2buyer@example.com' },
        shipments: [
          { trackingNumber: '77112233A', carrier: 'FedEx', status: 'in_transit' },
          { trackingNumber: '77112233B', carrier: 'USPS', status: 'label_created' },
        ],
      },
    });
    assert.equal(v2Ord.omsOrderId, 'v2:vc2_8801');

    // HQ Supply Hub chat_sale paid order on s0001 resolves abandoned checkout todo
    await postSigned('/api/hq-sync/events', 'hq-opta-sec', 'evt_opta_cs1', {
      eventType: 'hq.order.upserted',
      storeId: 's0001',
      storeDomain: 'vialcovepeptides.com',
      order: {
        externalOrderId: 'reship_tbl_42',
        orderNumber: 'PR20261205596',
        orderRelationType: 'chat_sale',
        orderStatus: 'paid',
        fulfillmentStatus: 'unfulfilled',
        totalAmount: '185.00',
        updatedAt: new Date(Date.now() + 30).toISOString(),
        customerIdentity: { email: 'v2buyer@example.com' },
      },
    });
    const detail = (await (await fetch(`${app.baseUrl}/api/crm/customers/${ab.customerId}`, { headers: { Cookie: adminCookie } })).json()).customer;
    assert.ok(detail.orders.some(o => o.storeId === 'v2' && o.shipments.length === 2));
    assert.ok(detail.orders.some(o => o.orderRelationType === 'chat_sale' && o.amount === '185.00'));
    const todos = (await (await fetch(`${app.baseUrl}/api/crm/todos?status=active`, { headers: { Cookie: adminCookie } })).json()).items;
    assert.equal(todos.length, 0, 'Paid chat_sale order should resolve s0001 abandoned todo');

    // Revisit partial/empty-array snapshot must NOT wipe followedProducts/purchasedProducts/cartItems/tags from customer.identified
    await postSigned('/api/hub/events', 'sf-opta-sec', 'evt_opta_id_full', {
      eventType: 'customer.identified',
      storeId: 's0001',
      storeDomain: 'vialcovepeptides.com',
      occurredAt: new Date(Date.now() + 40).toISOString(),
      customer: {
        email: 'v2buyer@example.com',
        followedProducts: [{ sku: 'RT10', title: 'Retatrutide 10mg' }],
        purchasedProducts: [{ sku: 'TR30', title: 'Tirzepatide 30mg' }],
        cartItems: [{ sku: 'SM10', title: 'Semaglutide 10mg' }],
        viewedProducts: [{ sku: 'TR30', title: 'Tirzepatide 30mg' }],
        tags: ['vip_lead'],
      },
    });
    await postSigned('/api/hub/events', 'sf-opta-sec', 'evt_opta_rev_partial', {
      eventType: 'customer.revisited',
      storeId: 's0001',
      storeDomain: 'vialcovepeptides.com',
      occurredAt: new Date(Date.now() + 50).toISOString(),
      customer: {
        email: 'v2buyer@example.com',
        followedProducts: [],
        cartItems: [],
        viewedProducts: [{ sku: 'RT10', title: 'Retatrutide 10mg' }],
        tags: [],
      },
    });
    const detailAfterRev = (await (await fetch(`${app.baseUrl}/api/crm/customers/${ab.customerId}`, { headers: { Cookie: adminCookie } })).json()).customer;
    const fpS1 = detailAfterRev.fingerprints.find(f => f.storeDomain === 'vialcovepeptides.com');
    assert.equal(fpS1.followedProducts.length, 1, 'revisit empty array must not wipe followedProducts');
    assert.equal(fpS1.purchasedProducts.length, 1, 'revisit omitted field must not wipe purchasedProducts');
    assert.equal(fpS1.cartItems.length, 1, 'revisit empty array must not wipe cartItems');
    assert.equal(fpS1.tags.length, 1, 'revisit empty array must not wipe tags');
    assert.equal(fpS1.viewedProducts[0].sku, 'RT10', 'revisit non-empty viewedProducts must update');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 2 hardening: snapshot email fallback, Rule 1B paid-time guard, and WA outbound echo dedup', async () => {
  const dir = makeTempDir();
  const requests = [];
  const sfServer = http.createServer((req, res) => {
    requests.push(req.url);
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/api/scrm/customers/snapshot') {
      if (u.searchParams.get('phone')) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'CUSTOMER_NOT_FOUND' }));
        return;
      }
      if (u.searchParams.get('email') === 'merged-email@example.com') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          customer: {
            email: 'merged-email@example.com',
            tags: ['refreshed_via_email'],
            viewedProducts: [{ sku: 'GLP1', title: 'Semaglutide 5mg', viewCount: 2 }],
          },
        }));
        return;
      }
    }
    res.writeHead(404, { 'Content-Type': 'text/html' });
    res.end('');
  });
  await new Promise((r) => sfServer.listen(0, '127.0.0.1', r));
  sfServer.unref();
  const sfUrl = `http://127.0.0.1:${sfServer.address().port}`;
  let app = null;
  try {
    app = await startTestScrmServer(dir, { hqSecret: 'hq-p2-sec', storefrontSecret: 'sf-p2-sec', abandonedCooldownMs: 25 * 60 * 1000 });
    const adminCookie = await app.login('admin');
    app.crmHub.service.updateStoreConfig('s0008', { apiBaseUrl: sfUrl, webhookSecret: 'sf-p2-sec' });

    // 1) Merged customer: WA phone + email-only storefront touchpoint -> snapshot falls back from phone 404 to email 200
    const { syncWaActivity } = require('./crm-hub-sync-bridge.cjs');
    const up = app.crmHub.service.resolveOrUpsertCustomer({
      phone: '+13055550199',
      email: 'merged-email@example.com',
      name: 'Email Store Lead',
      storeId: 's0008',
      storeDomain: 'lumornea.com',
      siteIdForWa: 'guanghui',
      waChatId: '13055550199@c.us',
    });
    const refRes = await fetch(`${app.baseUrl}/api/crm/customers/${up.customerId}/refresh-fingerprint`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(refRes.status, 200);
    const refJson = await refRes.json();
    assert.deepEqual(refJson.refreshed, ['lumornea.com']);
    assert.equal(requests.length, 2, 'CUSTOMER_NOT_FOUND skips redundant /wp-json fallback and tries email immediately');
    assert.ok(requests[0].includes('phone='), 'first tries phone');
    assert.ok(requests[1].includes('email=merged-email%40example.com'), 'falls back to email on CUSTOMER_NOT_FOUND');
    const fp8 = refJson.customer.fingerprints.find((f) => f.storeDomain === 'lumornea.com');
    assert.ok(fp8.tags.includes('refreshed_via_email'));

    // 2) Rule 1B time guard: older paid order catch-up must NOT clear a newer abandoned checkout todo
    const olderPaidIso = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();
    const newerAbIso = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    const newestPaidIso = new Date(Date.now() - 30 * 1000).toISOString();
    app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_p2_ab_new',
      eventType: 'checkout.abandoned',
      envelope: {
        isHistoricalBackfill: false,
        order: {
          id: 'ab_s0006_new',
          recordKind: 'abandoned',
          storeId: 's0006',
          storeDomain: 'sarnovea.com',
          checkoutId: 'chk_new_1',
          orderNumber: 'AB-NEW-1',
          orderStatus: 'abandoned',
          amount: '129.00',
          placedAt: newerAbIso,
          updatedAt: newerAbIso,
          customerIdentity: { email: 'repeat-s6@example.com', name: 'Repeat Buyer' },
        },
      },
    });
    // Older paid order (6h earlier) arrives via catch-up without checkoutId
    app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_p2_paid_old',
      eventType: 'hq.order.upserted',
      envelope: {
        isHistoricalBackfill: false,
        order: {
          id: 'ord_s0006_old',
          recordKind: 'order',
          storeId: 's0006',
          storeDomain: 'sarnovea.com',
          orderNumber: 'ORD-OLD-1',
          orderStatus: 'paid',
          amount: '99.00',
          placedAt: olderPaidIso,
          paidAt: olderPaidIso,
          updatedAt: new Date().toISOString(),
          customerIdentity: { email: 'repeat-s6@example.com', name: 'Repeat Buyer' },
        },
      },
    });
    const todosAfterOld = app.crmHub.db.prepare(`SELECT status FROM crm_todos WHERE ref_order_id = 'ab_s0006_new'`).get();
    assert.equal(todosAfterOld.status, 'pending_cooldown', 'older paid order must NOT auto-resolve newer abandoned todo');

    // Newer paid order (after abandoned) DOES auto-resolve it
    app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_p2_paid_new',
      eventType: 'hq.order.upserted',
      envelope: {
        isHistoricalBackfill: false,
        order: {
          id: 'ord_s0006_new',
          recordKind: 'order',
          storeId: 's0006',
          storeDomain: 'sarnovea.com',
          orderNumber: 'ORD-NEW-2',
          orderStatus: 'paid',
          amount: '129.00',
          placedAt: newestPaidIso,
          paidAt: newestPaidIso,
          updatedAt: newestPaidIso,
          customerIdentity: { email: 'repeat-s6@example.com', name: 'Repeat Buyer' },
        },
      },
    });
    const todosAfterNew = app.crmHub.db.prepare(`SELECT status FROM crm_todos WHERE ref_order_id = 'ab_s0006_new'`).get();
    assert.equal(todosAfterNew.status, 'auto_resolved_by_payment', 'newer paid order must auto-resolve abandoned todo');

    // 2B) Rule 1A coalescing: repeated abandoned carts from the same customer on the same store stay 1 open todo
    app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_p2_ab_dup_1',
      eventType: 'checkout.abandoned',
      envelope: {
        isHistoricalBackfill: false,
        order: {
          id: 's0001:chk_dup_1',
          recordKind: 'abandoned',
          storeId: 's0001',
          storeDomain: 'vialcovepeptides.com',
          checkoutId: 'chk_dup_1',
          orderNumber: '#CHK-DUP-1',
          orderStatus: 'abandoned',
          amount: '123.90',
          placedAt: new Date(Date.now() - 60 * 1000).toISOString(),
          updatedAt: new Date(Date.now() - 60 * 1000).toISOString(),
          customerIdentity: { email: 'spam-cart@example.com', name: 'Spam Cart' },
        },
      },
    });
    app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_p2_ab_dup_2',
      eventType: 'checkout.abandoned',
      envelope: {
        isHistoricalBackfill: false,
        order: {
          id: 's0001:chk_dup_2',
          recordKind: 'abandoned',
          storeId: 's0001',
          storeDomain: 'vialcovepeptides.com',
          checkoutId: 'chk_dup_2',
          orderNumber: '#CHK-DUP-2',
          orderStatus: 'abandoned',
          amount: '116.90',
          placedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          customerIdentity: { email: 'spam-cart@example.com', name: 'Spam Cart' },
        },
      },
    });
    const openDupTodos = app.crmHub.db.prepare(`SELECT ref_order_id, title FROM crm_todos WHERE store_id = 's0001' AND kind = 'abandoned_checkout' AND status IN ('pending_cooldown', 'active')`).all();
    assert.equal(openDupTodos.length, 1, 'repeated abandoned carts for same customer+store must coalesce into 1 open todo');
    assert.equal(openDupTodos[0].ref_order_id, 's0001:chk_dup_2', 'coalesced todo updates to latest checkout');
    assert.ok(openDupTodos[0].title.includes('116.90'));

    // 2C) Profile timeline dedup: repeated customer.identified within 10m writes only 1 profile timeline row
    app.crmHub.service.ingestStorefrontEvent({
      eventId: 'evt_p2_id_loop_1',
      eventType: 'customer.identified',
      envelope: { storeId: 's0006', storeDomain: 'sarnovea.com', customer: { email: 'loop-lead@example.com', name: 'Loop Lead' } },
    });
    app.crmHub.service.ingestStorefrontEvent({
      eventId: 'evt_p2_id_loop_2',
      eventType: 'customer.identified',
      envelope: { storeId: 's0006', storeDomain: 'sarnovea.com', customer: { email: 'loop-lead@example.com', name: 'Loop Lead', tags: ['updated'] } },
    });
    const loopCust = app.crmHub.db.prepare(`SELECT id FROM crm_customers WHERE primary_email = 'loop-lead@example.com'`).get();
    const loopTls = app.crmHub.db.prepare(`SELECT id FROM crm_timeline_events WHERE customer_id = ? AND store_id = 's0006' AND category = 'profile'`).all(loopCust.id);
    assert.equal(loopTls.length, 1, 'repeated customer.identified within 10m must not spam profile timeline');

    // 3) WA outbound echo dedup (both arrival orders: echo-first & send-first, plus distinct human messages)
    const t1 = new Date().toISOString();
    // Case A: webhook echo (generic siteId) arrives first, HTTP send (human name) arrives 14ms later
    syncWaActivity({ dir, siteId: 'guanghui', chatId: '13055550199@c.us', side: 'out', preview: 'hello order', actorName: 'guanghui', messageId: 'msg_echo_first', occurredAt: t1 });
    syncWaActivity({ dir, siteId: 'guanghui', chatId: '13055550199@c.us', side: 'out', preview: 'hello order', actorName: '光辉', messageId: 'msg_echo_first', occurredAt: t1 });
    // Case B: HTTP send arrives first, webhook echo arrives second (different ID prefix fallback)
    const t2 = new Date(Date.now() + 1000).toISOString();
    syncWaActivity({ dir, siteId: 'guanghui', chatId: '13055550199@c.us', side: 'out', preview: 'shipped today', actorName: '光辉', messageId: 'XYZ999', occurredAt: t2 });
    syncWaActivity({ dir, siteId: 'guanghui', chatId: '13055550199@c.us', side: 'out', preview: 'shipped today', actorName: 'guanghui', messageId: 'true_13055550199@c.us_XYZ999', occurredAt: t2 });
    // Case C: human intentionally sends same text twice with distinct messageIds
    const t3 = new Date(Date.now() + 2000).toISOString();
    syncWaActivity({ dir, siteId: 'guanghui', chatId: '13055550199@c.us', side: 'out', preview: 'ok', actorName: '光辉', messageId: 'm_ok_1', occurredAt: t3 });
    syncWaActivity({ dir, siteId: 'guanghui', chatId: '13055550199@c.us', side: 'out', preview: 'ok', actorName: '光辉', messageId: 'm_ok_2', occurredAt: t3 });

    const tlRows = app.crmHub.db.prepare(`SELECT title, actor, detail FROM crm_timeline_events WHERE customer_id = ? AND category = 'whatsapp_summary' ORDER BY occurred_at, rowid`).all(up.customerId);
    assert.equal(tlRows.length, 4, 'echo pairs deduped to 1 each while distinct human sends kept');
    assert.ok(tlRows.every((r) => r.actor === '光辉'), 'echo-first upgraded to human name and send-first not downgraded');
    const custRow = app.crmHub.db.prepare(`SELECT last_contact_by FROM crm_customers WHERE id = ?`).get(up.customerId);
    assert.equal(custRow.last_contact_by, '光辉', 'webhook echo must not overwrite named human last_contact_by');
  } finally {
    if (app) await app.close();
    sfServer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OMS order sync never auto-inserts into agent site DB inbox & resolve-jump attachWaTouchpoint=false leaves zero ghost touchpoint', async () => {
  const dir = makeTempDir('wa-no-inbox-');
  const app = await startTestScrmServer(dir);
  try {
    const mangoCookie = await app.login('mango');
    const siteFile = path.join(dir, 'site-mango.db');
    const hadBefore = fs.existsSync(siteFile);
    const countSiteCusts = () => {
      if (!fs.existsSync(siteFile)) return 0;
      const sdb = new DatabaseSync(siteFile, { readOnly: true });
      try {
        return sdb.prepare(`SELECT COUNT(*) c FROM doc WHERE key LIKE 'customers/%'`).get().c;
      } catch {
        return 0;
      } finally {
        sdb.close();
      }
    };
    const beforeCnt = countSiteCusts();

    // 1) Ingest paid OMS order -> enters crm.db only, NEVER agent inbox site-mango.db
    const ordRes = app.crmHub.service.ingestOmsEvent({
      eventId: 'ev_no_auto_inbox_1',
      eventType: 'order.paid',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        order: {
          id: 's0010:wc_no_inbox_1',
          recordKind: 'order',
          orderNumber: '#NO-INBOX-1',
          orderStatus: 'paid',
          amount: '188.00',
          placedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          customerIdentity: { phone: '+19035558888', name: 'Order Only Buyer' },
        },
      },
    });
    assert.ok(ordRes.customerId);
    assert.equal(fs.existsSync(siteFile), hadBefore, 'ingestOmsEvent must not materialize site DB file');
    assert.equal(countSiteCusts(), beforeCnt, 'ingestOmsEvent must not auto-add customer into site inbox');
    const waAfterOrder = app.crmHub.db.prepare(`SELECT COUNT(*) c FROM crm_wa_touchpoints WHERE customer_id = ?`).get(ordRes.customerId).c;
    assert.equal(waAfterOrder, 0, 'ingestOmsEvent must not create WA touchpoint');

    // 2) resolve-jump with attachWaTouchpoint: false does NOT create ghost WA touchpoint
    const previewRes = await fetch(`${app.baseUrl}/api/crm/customers/resolve-jump`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mangoCookie },
      body: JSON.stringify({ phone: '+19035558888', name: 'Order Only Buyer', storeDomain: 'dalhoben.com', attachWaTouchpoint: false }),
    });
    assert.equal(previewRes.status, 200);
    const waAfterPreview = app.crmHub.db.prepare(`SELECT COUNT(*) c FROM crm_wa_touchpoints WHERE customer_id = ?`).get(ordRes.customerId).c;
    assert.equal(waAfterPreview, 0, 'attachWaTouchpoint:false must not insert ghost crm_wa_touchpoints row');

    // 3) Default resolve-jump (existing or created WA chat) still links WA touchpoint cleanly
    const linkedRes = await fetch(`${app.baseUrl}/api/crm/customers/resolve-jump`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mangoCookie },
      body: JSON.stringify({ phone: '+19035558888', name: 'Order Only Buyer', storeDomain: 'dalhoben.com' }),
    });
    assert.equal(linkedRes.status, 200);
    const waAfterLink = app.crmHub.db.prepare(`SELECT COUNT(*) c FROM crm_wa_touchpoints WHERE customer_id = ? AND site_id = 'mango'`).get(ordRes.customerId).c;
    assert.equal(waAfterLink, 1, 'confirmed jump attaches WA touchpoint for backward compatibility');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T-12 logistics hardening: shipment events[] merge guard, >14d international parcel alert window & refresh-tracking API', async () => {
  const dir = makeTempDir('wa-t12-track-');
  let hqMode = 'ok';
  const hqCalls = [];
  const hqServer = http.createServer((req, res) => {
    hqCalls.push(req.url);
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/wp-json/scrm-bridge/v1/tracking') {
      if (hqMode === 'missing') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'rest_no_route', message: 'No route was found' }));
        return;
      }
      const num = u.searchParams.get('number');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        shipment: {
          trackingNumber: num,
          carrier: 'FedEx',
          status: 'out_for_delivery',
          subStatus: 'OutForDelivery',
          estimatedDelivery: '2026-12-09',
          lastEventAt: new Date().toISOString(),
          lastEventText: 'On FedEx vehicle for delivery (MIAMI, FL)',
          events: [
            { time: new Date().toISOString(), location: 'MIAMI, FL', description: 'On FedEx vehicle for delivery' },
            { time: new Date(Date.now() - 4 * 3600 * 1000).toISOString(), location: 'MEMPHIS, TN', description: 'Departed FedEx hub' },
          ],
        },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => hqServer.listen(0, '127.0.0.1', r));
  hqServer.unref();
  const hqUrl = `http://127.0.0.1:${hqServer.address().port}`;
  let app = null;
  try {
    app = await startTestScrmServer(dir, { omsBaseUrl: hqUrl, omsSecret: 't12-hq-sec' });
    const mangoCookie = await app.login('mango');
    const lijunCookie = await app.login('lijun');

    // 1) Shipment merge guard: later bare hq.order.upserted without events[] must preserve rich history
    const t0 = new Date(Date.now() - 120_000).toISOString();
    const t1 = new Date(Date.now() - 60_000).toISOString();
    const rFull = app.crmHub.service.ingestOmsEvent({
      eventId: 'ev_t12_rich',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        order: {
          id: 's0010:wc_t12_1',
          recordKind: 'order',
          orderNumber: '#T12-1001',
          orderStatus: 'paid',
          fulfillmentStatus: 'in_transit',
          amount: '240.00',
          placedAt: t0,
          updatedAt: t0,
          customerIdentity: { phone: '+13055551201', name: 'Transit Buyer' },
          shipments: [{
            trackingNumber: '385012345678',
            carrier: 'FedEx',
            status: 'in_transit',
            subStatus: 'InTransit_CustomsReleased',
            estimatedDelivery: '2026-12-10',
            trackingUrl: 'https://t.17track.net/en#nums=385012345678',
            lastEventAt: t0,
            lastEventText: 'International shipment release - Import (MEMPHIS, TN)',
            events: [
              { time: t0, location: 'MEMPHIS, TN', description: 'International shipment release - Import' },
              { time: new Date(Date.now() - 86400 * 1000).toISOString(), location: 'ANCHORAGE, AK', description: 'Arrived at FedEx hub' },
            ],
          }],
        },
      },
    });
    assert.ok(rFull.customerId);

    // Subsequent order update sends bare status text + empty events[]
    app.crmHub.service.ingestOmsEvent({
      eventId: 'ev_t12_bare',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        order: {
          id: 's0010:wc_t12_1',
          recordKind: 'order',
          orderNumber: '#T12-1001',
          orderStatus: 'paid',
          fulfillmentStatus: 'in_transit',
          amount: '240.00',
          placedAt: t0,
          updatedAt: t1,
          customerIdentity: { phone: '+13055551201', name: 'Transit Buyer' },
          shipments: [{
            trackingNumber: '385012345678',
            carrier: 'FedEx',
            status: 'in_transit',
            lastEventAt: t0,
            lastEventText: 'InTransit',
            events: [],
          }],
        },
      },
    });
    const detail1 = (await (await fetch(`${app.baseUrl}/api/crm/customers/${rFull.customerId}`, { headers: { Cookie: mangoCookie } })).json()).customer;
    const sh1 = detail1.orders[0].shipments[0];
    assert.equal(sh1.events.length, 2, 'empty incoming events[] must preserve existing checkpoints');
    assert.equal(sh1.subStatus, 'InTransit_CustomsReleased', 'subStatus preserved');
    assert.equal(sh1.estimatedDelivery, '2026-12-10', 'estimatedDelivery preserved');
    assert.equal(sh1.lastEventText, 'International shipment release - Import (MEMPHIS, TN)', 'bare status token must not overwrite rich lastEventText');

    // 2) >14d international parcel placed 25 days ago transitioning to exception TODAY MUST alert (while backfill stays silent)
    const oldPlaced = new Date(Date.now() - 25 * 86400 * 1000).toISOString();
    const recentFail = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const oldRes = app.crmHub.service.ingestOmsEvent({
      eventId: 'ev_t12_old_ex',
      eventType: 'hq.order.upserted',
      envelope: {
        isHistoricalBackfill: false,
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        order: {
          id: 's0010:hang-141192901',
          recordKind: 'order',
          orderNumber: 'hang-141192901',
          orderStatus: 'paid',
          fulfillmentStatus: 'exception',
          amount: '153.65',
          placedAt: oldPlaced,
          updatedAt: recentFail,
          customerIdentity: { phone: '+19205551202', name: 'Intl Exception Buyer' },
          shipments: [{
            trackingNumber: '385099887766',
            carrier: 'FedEx',
            status: 'exception',
            subStatus: 'DeliveryFailure',
            lastEventAt: recentFail,
            lastEventText: 'Delivery exception - customer unavailable',
          }],
        },
      },
    });
    assert.equal(oldRes.todosChanged.length, 1, 'recent exception on 25d-old international order must trigger urgent todo');
    assert.equal(oldRes.todosChanged[0].action, 'logistics_exception');

    // Historical backfill remains silent even with recent timestamp
    const histRes = app.crmHub.service.ingestOmsEvent({
      eventId: 'ev_t12_old_hist',
      eventType: 'hq.order.upserted',
      envelope: {
        isHistoricalBackfill: true,
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        order: {
          id: 's0010:hang-hist-002',
          recordKind: 'order',
          orderNumber: 'hang-hist-002',
          orderStatus: 'paid',
          fulfillmentStatus: 'exception',
          amount: '99.00',
          placedAt: oldPlaced,
          updatedAt: recentFail,
          customerIdentity: { phone: '+19205551203', name: 'Hist Silent Buyer' },
          shipments: [{ trackingNumber: '385000112233', status: 'exception', lastEventAt: recentFail }],
        },
      },
    });
    assert.equal(histRes.todosChanged.length, 0, 'isHistoricalBackfill=true must stay silent');

    // 3) POST /api/crm/orders/:omsOrderId/refresh-tracking: RBAC 403, 404 rest_no_route graceful, 200 merge & 5m cooldown
    const forbid = await fetch(`${app.baseUrl}/api/crm/orders/${encodeURIComponent('s0010:wc_t12_1')}/refresh-tracking`, {
      method: 'POST',
      headers: { Cookie: lijunCookie },
    });
    assert.equal(forbid.status, 403, 'unrelated agent gets 403');

    hqMode = 'missing';
    const rMiss = await (await fetch(`${app.baseUrl}/api/crm/orders/${encodeURIComponent('s0010:wc_t12_1')}/refresh-tracking`, {
      method: 'POST',
      headers: { Cookie: mangoCookie },
    })).json();
    assert.equal(rMiss.ok, false);
    assert.equal(rMiss.unsupported, true, 'graceful unsupported flag when HQ T-10 route returns 404 rest_no_route');

    hqMode = 'ok';
    const rOk = await (await fetch(`${app.baseUrl}/api/crm/orders/${encodeURIComponent('s0010:wc_t12_1')}/refresh-tracking`, {
      method: 'POST',
      headers: { Cookie: mangoCookie },
    })).json();
    assert.equal(rOk.ok, true, 'refresh succeeds immediately after 404 without poisoning cooldown');
    assert.equal(rOk.fulfillmentStatus, 'out_for_delivery');
    const updatedOrd = rOk.customer.orders.find((o) => o.omsOrderId === 's0010:wc_t12_1');
    assert.equal(updatedOrd.shipments[0].estimatedDelivery, '2026-12-09');
    assert.equal(updatedOrd.shipments[0].events.length, 2);
    assert.ok(updatedOrd.shipments[0].events[0].description.includes('On FedEx vehicle'));

    const callsBeforeCool = hqCalls.length;
    const rCool = await (await fetch(`${app.baseUrl}/api/crm/orders/${encodeURIComponent('s0010:wc_t12_1')}/refresh-tracking`, {
      method: 'POST',
      headers: { Cookie: mangoCookie },
    })).json();
    assert.equal(rCool.ok, false);
    assert.equal(rCool.skippedCooldown, true, 'second call inside 5m hits cooldown');
    assert.equal(hqCalls.length, callsBeforeCool, 'cooldown makes zero extra HQ requests');
  } finally {
    if (app) await app.close();
    hqServer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Bidirectional abandoned checkout recovery sets converted_order_id (paid-after, paid-before race, explicit convertedOrderId & one-time backfill)', async () => {
  const dir = makeTempDir('wa-ab-rec-');
  const app = await startTestScrmServer(dir);
  try {
    const now = Date.now();
    const iso = (deltaMs) => new Date(now + deltaMs).toISOString();

    // Case A: Abandoned arrives first -> $0 reship must NOT convert -> older paid order must NOT convert -> newer paid order DOES convert
    app.crmHub.service.ingestOmsEvent({
      eventId: 'ev_rec_a_ab',
      eventType: 'checkout.abandoned',
      envelope: {
        storeId: 's0009', storeDomain: 'korgavex.com',
        order: {
          id: 's0009:chk_a1', recordKind: 'abandoned', checkoutId: 'chk_a1', orderNumber: '#CHK-A1',
          orderStatus: 'abandoned', amount: '128.90', placedAt: iso(-600_000), updatedAt: iso(-600_000),
          customerIdentity: { email: 'rec-a@example.com', name: 'Rec A' },
        },
      },
    });
    app.crmHub.service.ingestOmsEvent({
      eventId: 'ev_rec_a_reship',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0009', storeDomain: 'korgavex.com',
        order: {
          id: 's0009:reship_a', recordKind: 'order', orderNumber: 'RS-A1', orderRelationType: 'reship',
          orderStatus: 'paid', amount: '0.00', paidAt: iso(-300_000), updatedAt: iso(-300_000),
          customerIdentity: { email: 'rec-a@example.com' },
        },
      },
    });
    app.crmHub.service.ingestOmsEvent({
      eventId: 'ev_rec_a_oldpaid',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0009', storeDomain: 'korgavex.com',
        order: {
          id: 's0009:wc_old', recordKind: 'order', orderNumber: 'US-OLD',
          orderStatus: 'paid', amount: '99.00', placedAt: iso(-6 * 3600_000), paidAt: iso(-6 * 3600_000), updatedAt: iso(-200_000),
          customerIdentity: { email: 'rec-a@example.com' },
        },
      },
    });
    assert.equal(app.crmHub.db.prepare(`SELECT converted_order_id FROM scrm_orders_mirror WHERE oms_order_id='s0009:chk_a1'`).get().converted_order_id, null);

    app.crmHub.service.ingestOmsEvent({
      eventId: 'ev_rec_a_paid',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0009', storeDomain: 'korgavex.com',
        order: {
          id: 's0009:wc_12050', recordKind: 'order', orderNumber: 'US20261208520',
          orderStatus: 'paid', amount: '128.90', placedAt: iso(-480_000), paidAt: iso(-420_000), updatedAt: iso(-100_000),
          customerIdentity: { email: 'rec-a@example.com' },
        },
      },
    });
    assert.equal(app.crmHub.db.prepare(`SELECT converted_order_id FROM scrm_orders_mirror WHERE oms_order_id='s0009:chk_a1'`).get().converted_order_id, 's0009:wc_12050');

    // Case B: Paid arrives FIRST, delayed checkout.abandoned arrives 3 minutes later -> immediately converted, 0 todo, 0 A-tier notif
    const pb = app.crmHub.service.ingestOmsEvent({
      eventId: 'ev_rec_b_paid',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0008', storeDomain: 'lumornea.com',
        order: {
          id: 's0008:wc_200', recordKind: 'order', orderNumber: 'US-B200',
          orderStatus: 'paid', amount: '210.00', placedAt: iso(-300_000), paidAt: iso(-240_000), updatedAt: iso(-240_000),
          customerIdentity: { email: 'rec-b@example.com', name: 'Rec B' },
        },
      },
    });
    const abLate = app.crmHub.service.ingestOmsEvent({
      eventId: 'ev_rec_b_ablate',
      eventType: 'checkout.abandoned',
      envelope: {
        storeId: 's0008', storeDomain: 'lumornea.com',
        order: {
          id: 's0008:chk_b91', recordKind: 'abandoned', checkoutId: 'chk_b91', orderNumber: '#CHK-B91',
          orderStatus: 'abandoned', amount: '210.00', placedAt: iso(-280_000), updatedAt: iso(-60_000),
          customerIdentity: { email: 'rec-b@example.com', name: 'Rec B' },
        },
      },
    });
    assert.equal(abLate.todosChanged.length, 0, 'already-paid late abandoned must create 0 todos');
    assert.equal(abLate.upgradeProposal, null, 'already-paid late abandoned must not emit spurious A-tier notif');
    assert.equal(app.crmHub.db.prepare(`SELECT converted_order_id FROM scrm_orders_mirror WHERE oms_order_id='s0008:chk_b91'`).get().converted_order_id, 's0008:wc_200');
    assert.ok(pb.customerId);

    // Case C: Explicit convertedOrderId push from T-11 resolves existing open todo
    app.crmHub.service.ingestOmsEvent({
      eventId: 'ev_rec_c_ab1',
      eventType: 'checkout.abandoned',
      envelope: {
        storeId: 's0006', storeDomain: 'sarnovea.com',
        order: {
          id: 's0006:chk_c1', recordKind: 'abandoned', checkoutId: 'chk_c1', orderNumber: '#CHK-C1',
          orderStatus: 'abandoned', amount: '149.00', placedAt: iso(-120_000), updatedAt: iso(-120_000),
          customerIdentity: { email: 'rec-c@example.com', name: 'Rec C' },
        },
      },
    });
    app.crmHub.service.ingestOmsEvent({
      eventId: 'ev_rec_c_ab2',
      eventType: 'checkout.abandoned',
      envelope: {
        storeId: 's0006', storeDomain: 'sarnovea.com',
        order: {
          id: 's0006:chk_c1', recordKind: 'abandoned', checkoutId: 'chk_c1', orderNumber: '#CHK-C1',
          status: 'recovered', convertedOrderId: 'wc_999', amount: '149.00', placedAt: iso(-120_000), updatedAt: iso(-10_000),
          customerIdentity: { email: 'rec-c@example.com', name: 'Rec C' },
        },
      },
    });
    assert.equal(app.crmHub.db.prepare(`SELECT converted_order_id FROM scrm_orders_mirror WHERE oms_order_id='s0006:chk_c1'`).get().converted_order_id, 'wc_999');
    assert.equal(app.crmHub.db.prepare(`SELECT status FROM crm_todos WHERE ref_order_id='s0006:chk_c1'`).get().status, 'auto_resolved_by_payment');

    // Case D: One-time idempotent backfill heals pre-existing NULL converted_order_id rows
    app.crmHub.db.prepare(`UPDATE scrm_orders_mirror SET converted_order_id = NULL WHERE oms_order_id = 's0009:chk_a1'`).run();
    app.crmHub.db.prepare(`DELETE FROM crm_sync_state WHERE key = 'abandoned_recovery_backfill_v1'`).run();
    const bf1 = app.crmHub.service.runAbandonedRecoveryBackfill();
    assert.equal(bf1.skipped, false);
    assert.equal(bf1.summary.recoveredOrders, 1);
    assert.equal(app.crmHub.db.prepare(`SELECT converted_order_id FROM scrm_orders_mirror WHERE oms_order_id='s0009:chk_a1'`).get().converted_order_id, 's0009:wc_12050');
    const bf2 = app.crmHub.service.runAbandonedRecoveryBackfill();
    assert.equal(bf2.skipped, true, 'second backfill call is idempotent no-op');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Sync resilience: catchUpFromOms persists last_oms_catchup (failure/recovery) and ensureDailyHotBackup skips when fresh', async () => {
  const { ensureDailyHotBackup } = require('./crm-hub-db.cjs');
  const dir = makeTempDir('wa-sync-res-');
  let failMode = true;
  const mockHq = http.createServer((req, res) => {
    if (failMode) {
      res.writeHead(502);
      res.end('bad gateway');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, items: [], nextCursor: 12, hasMore: false }));
  });
  await new Promise((r) => mockHq.listen(0, '127.0.0.1', r));
  mockHq.unref();
  const hqUrl = `http://127.0.0.1:${mockHq.address().port}`;
  const app = await startTestScrmServer(dir, { omsBaseUrl: hqUrl, omsSecret: 'res-sec' });
  try {
    await assert.rejects(() => app.crmHub.service.catchUpFromOms(), /HTTP 502/);
    const rowFail1 = JSON.parse(app.crmHub.db.prepare(`SELECT value FROM crm_sync_state WHERE key='last_oms_catchup'`).get().value);
    assert.equal(rowFail1.ok, false);
    assert.equal(rowFail1.consecutiveFailures, 1);
    assert.match(rowFail1.error, /502/);

    await assert.rejects(() => app.crmHub.service.catchUpFromOms(), /HTTP 502/);
    const rowFail2 = JSON.parse(app.crmHub.db.prepare(`SELECT value FROM crm_sync_state WHERE key='last_oms_catchup'`).get().value);
    assert.equal(rowFail2.consecutiveFailures, 2);

    failMode = false;
    const okRes = await app.crmHub.service.catchUpFromOms();
    assert.equal(okRes.ok, true);
    assert.equal(okRes.lastCursor, 12);
    const rowOk = JSON.parse(app.crmHub.db.prepare(`SELECT value FROM crm_sync_state WHERE key='last_oms_catchup'`).get().value);
    assert.equal(rowOk.ok, true);
    assert.equal(rowOk.consecutiveFailures, 0);
    assert.equal(rowOk.error, null);

    // ensureDailyHotBackup runs once when absent, skips when fresh (<24h), runs again once stale
    const bdir = path.join(dir, 'hot-baks');
    const b1 = ensureDailyHotBackup(app.crmHub.db, bdir, 3);
    assert.equal(b1.ran, true);
    assert.equal(fs.existsSync(b1.file), true);
    const b2 = ensureDailyHotBackup(app.crmHub.db, bdir, 3);
    assert.equal(b2.ran, false);
    const b3 = ensureDailyHotBackup(app.crmHub.db, bdir, 3, 1000, Date.now() + 5000);
    assert.equal(b3.ran, true);
  } finally {
    await app.close();
    mockHq.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Archived legacy backfill orders preserve paid metrics & S-tier while staying out of transit/alert counts and upgrade cleanly on live tracking', async () => {
  const dir = makeTempDir('wa-arch-');
  let hqResp = {
    shipment: {
      trackingNumber: '879000117777',
      carrier: 'FedEx',
      status: 'delivered',
      lastEventAt: '2026-12-08T14:00:00.000Z',
      lastEventText: 'Delivered at FedEx station',
      events: [{ time: '2026-12-08T14:00:00.000Z', location: 'Lares, PR', description: 'Delivered at FedEx station' }],
    },
  };
  const mockHq = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(hqResp));
  });
  await new Promise((r) => mockHq.listen(0, '127.0.0.1', r));
  mockHq.unref();
  const hqUrl = `http://127.0.0.1:${mockHq.address().port}`;
  const app = await startTestScrmServer(dir, { omsBaseUrl: hqUrl, omsSecret: 'arch-sec' });
  try {
    const res = app.crmHub.service.ingestOmsEvent({
      eventId: 'ev_legacy_arch_1',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 'legacy_shopvialcove',
        storeDomain: 'shopvialcove.com',
        isHistoricalBackfill: true,
        order: {
          id: 'legacy:paid_arch_1',
          recordKind: 'order',
          orderNumber: '239158-999001',
          orderRelationType: 'legacy_backfill',
          orderStatus: 'paid',
          fulfillmentStatus: 'archived',
          amount: '220.35',
          currency: 'USD',
          placedAt: '2026-11-01T23:35:48.000Z',
          paidAt: '2026-11-01T23:37:33.000Z',
          deliveredAt: null,
          updatedAt: '2026-11-01T23:37:33.000Z',
          customerIdentity: { phone: '+19395559001', name: 'Arch Test Buyer' },
          shipments: [{
            trackingNumber: '879000117777',
            carrier: 'FedEx',
            status: 'archived',
            lastEventAt: null,
            lastEventText: '老站历史单归档 · 未同步物流状态（如需核实请点 17TRACK）',
            events: [],
          }],
        },
      },
    });
    assert.equal(res.todosChanged.length, 0, 'archived legacy order emits zero todos');
    const sup = { username: 'admin', role: 'admin', name: 'Admin' };
    const detail = app.crmHub.service.getCustomer360(res.customerId, sup);
    assert.equal(detail.customerStatus, 'converted');
    assert.equal(detail.orderSummary.paidCount, 1);
    assert.equal(detail.orderSummary.totalSpent, '220.35');
    assert.equal(detail.orderSummary.inTransitOrExceptionCount, 0, 'archived order excluded from inTransitOrExceptionCount');
    const ord = detail.orders.find((o) => o.omsOrderId === 'legacy:paid_arch_1');
    assert.equal(ord.fulfillmentStatus, 'archived');
    assert.equal(ord.deliveredAt, null);
    assert.equal(ord.shipments[0].status, 'archived');

    // Manual legacy backfill accepts fulfillmentStatus='archived' with deliveredAt=null and promotes to S
    const man = app.crmHub.service.createManualOrder(res.customerId, {
      orderType: 'legacy_backfill',
      placedDate: '2026-10-15',
      amount: 100,
      fulfillmentStatus: 'archived',
      orderNumber: 'OLD-ARCH-1',
    }, sup);
    assert.equal(man.customer.tier, 'S');
    const manOrd = man.customer.orders.find((o) => o.orderNumber === 'OLD-ARCH-1');
    assert.equal(manOrd.fulfillmentStatus, 'archived');
    assert.equal(manOrd.deliveredAt, null);
    assert.equal(man.customer.orderSummary.inTransitOrExceptionCount, 0);

    // Directory list shows archived status without logistics_alert flag
    const list = app.crmHub.service.listCustomers({ q: '239158-999001' }, sup);
    assert.equal(list.items.length, 1);
    assert.equal(list.items[0].latestFulfillmentStatus, 'archived');
    const alerts = app.crmHub.service.listCustomers({ filter: 'logistics_alert', q: '239158-999001' }, sup);
    assert.equal(alerts.items.length, 0);

    // If real 17TRACK tracking later becomes available, refresh upgrades archived -> delivered seamlessly
    const ref = await app.crmHub.service.refreshOrderTracking('legacy:paid_arch_1', sup);
    assert.equal(ref.ok, true);
    assert.equal(ref.fulfillmentStatus, 'delivered');
    const ordAfter = ref.customer.orders.find((o) => o.omsOrderId === 'legacy:paid_arch_1');
    assert.equal(ordAfter.deliveredAt, '2026-12-08T14:00:00.000Z');
    assert.equal(ordAfter.shipments[0].events.length, 1);
  } finally {
    await app.close();
    mockHq.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Storefront auto-email status-only tracking strips body/subject, surfaces on abandoned/todos/360, and deduplicates collisionBanner labels', async () => {
  const dir = makeTempDir('wa-auto-mail-');
  const app = await startTestScrmServer(dir);
  try {
    const sup = { username: 'admin', role: 'admin', name: 'Admin' };
    const nowIso = new Date().toISOString();

    // 1) Ingest abandoned checkout with recoveryMail status PLUS forbidden subject/body/html fields -> MUST strip content!
    const abRes = app.crmHub.service.ingestOmsEvent({
      eventId: 'ev_ab_track_01',
      eventType: 'checkout.abandoned',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        order: {
          id: 's0010:chk_track_01',
          recordKind: 'abandoned',
          checkoutId: 'chk_track_01',
          orderNumber: '#CHK-TRK1',
          orderStatus: 'abandoned',
          amount: '159.00',
          placedAt: nowIso,
          updatedAt: nowIso,
          customerIdentity: { email: 'track.buyer@example.com', phone: '+17875558801', name: 'Track Buyer' },
          recoveryMail: {
            status: 'clicked',
            stage: 2,
            sentCount: 2,
            sent1At: '2026-12-09T08:00:00.000Z',
            sent2At: '2026-12-09T10:00:00.000Z',
            clickedAt: '2026-12-09T10:25:00.000Z',
            subject: 'SECRET MARKETING SUBJECT MUST BE STRIPPED',
            body: 'SECRET MARKETING BODY MUST BE STRIPPED',
            html: '<p>SECRET HTML</p>',
          },
        },
      },
    });
    assert.equal(abRes.ok, true);

    // 2) Ingest storefront fingerprint with autoEmailFunnel status + forbidden content fields
    app.crmHub.service.ingestStorefrontEvent({
      eventId: 'ev_sf_track_01',
      eventType: 'customer.identified',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        customer: {
          storeId: 's0010',
          storeDomain: 'dalhoben.com',
          email: 'track.buyer@example.com',
          phone: '+17875558801',
          name: 'Track Buyer',
          autoEmailFunnel: {
            browseReminderCount: 2,
            browseReminderLastAt: '2026-12-09T09:15:00.000Z',
            vipWelcomeSent: true,
            vipWelcomeAt: '2026-12-08T12:00:00.000Z',
            subject: 'MUST NOT STORE',
            body: 'MUST NOT STORE',
          },
          updatedAt: nowIso,
        },
      },
    });

    // Add a legacy_shopvialcove touchpoint whose media_buyer equals store_id to verify collisionBanner deduplication
    app.crmHub.db.prepare(`
      INSERT INTO crm_store_touchpoints(customer_id, store_id, store_domain, media_buyer, first_seen_at, last_seen_at)
      VALUES (?, 'legacy_shopvialcove', 'shopvialcove.com', 'legacy_shopvialcove', ?, ?)
    `).run(abRes.customerId, nowIso, nowIso);

    const c360 = app.crmHub.service.getCustomer360(abRes.customerId, sup);
    const ord = c360.orders.find((o) => o.omsOrderId === 's0010:chk_track_01');
    assert.ok(ord && ord.recoveryMail);
    assert.equal(ord.recoveryMail.status, 'clicked');
    assert.equal(ord.recoveryMail.stage, 2);
    assert.equal(ord.recoveryMail.sentCount, 2);
    assert.equal(ord.recoveryMail.clickedAt, '2026-12-09T10:25:00.000Z');
    assert.equal(ord.recoveryMail.subject, undefined, 'privacy boundary: subject must never be stored');
    assert.equal(ord.recoveryMail.body, undefined, 'privacy boundary: body must never be stored');
    assert.equal(ord.recoveryMail.html, undefined, 'privacy boundary: html must never be stored');

    assert.equal(c360.autoEmailSummary.hasTracking, true);
    assert.equal(c360.autoEmailSummary.recoveryStatus, 'clicked');
    assert.equal(c360.autoEmailSummary.recoveryStage, 2);
    assert.equal(c360.autoEmailSummary.browseReminderCount, 2);
    assert.equal(c360.autoEmailSummary.vipWelcomeSent, true);
    assert.equal(c360.fingerprints[0].autoEmailFunnel.subject, undefined);
    assert.equal(c360.fingerprints[0].autoEmailFunnel.body, undefined);

    // Raw DB check: zero leaked marketing text anywhere in recovery_mail_meta_json or auto_email_funnel_json
    const rawOrdRow = app.crmHub.db.prepare(`SELECT recovery_mail_meta_json FROM scrm_orders_mirror WHERE oms_order_id = ?`).get('s0010:chk_track_01');
    assert.ok(!rawOrdRow.recovery_mail_meta_json.includes('SECRET'));
    const rawFpRow = app.crmHub.db.prepare(`SELECT auto_email_funnel_json FROM crm_customer_fingerprints WHERE customer_id = ?`).get(abRes.customerId);
    assert.ok(!rawFpRow.auto_email_funnel_json.includes('MUST NOT STORE'));

    // Collision banner deduplicates identical storeId & mediaBuyerLabel
    assert.ok(c360.collisionBanner && c360.collisionBanner.active);
    assert.ok(!c360.collisionBanner.text.includes('legacy_shopvialcove legacy_shopvialcove'), `banner must not duplicate store label: ${c360.collisionBanner.text}`);
    assert.ok(c360.collisionBanner.text.includes('legacy_shopvialcove'));

    // Activate abandoned todo and verify listTodos exposes recoveryMail
    app.crmHub.db.prepare(`UPDATE crm_todos SET status = 'active' WHERE ref_order_id = ?`).run('s0010:chk_track_01');
    const todos = app.crmHub.service.listTodos(sup, { status: 'active' });
    const abTodo = todos.find((t) => t.refOrderId === 's0010:chk_track_01');
    assert.ok(abTodo && abTodo.recoveryMail);
    assert.equal(abTodo.recoveryMail.status, 'clicked');
    assert.equal(abTodo.recoveryMail.stage, 2);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('23. Order pushed first with empty customerIdentity then re-pushed with real phone/email upgrades real customer A->S and reclaims empty ghost', async () => {
  const dir = makeTempDir('scrm-reassigned-ord-');
  const app = await startTestScrmServer(dir);
  try {
    const sup = { username: 'admin', role: 'admin', name: 'Admin' };
    const t0 = new Date(Date.now() - 120_000).toISOString();
    const t1 = new Date(Date.now() - 60_000).toISOString();
    const t2 = new Date().toISOString();

    // 1) Existing A-tier abandoned customer
    const ab = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_reass_ab_1',
      eventType: 'checkout.abandoned',
      envelope: {
        order: {
          id: 's0008:chk_reass_1',
          recordKind: 'abandoned',
          storeId: 's0008',
          storeDomain: 'lumornea.com',
          orderNumber: '#CHK-S0008-999',
          orderStatus: 'abandoned',
          amount: '365.00',
          currency: 'USD',
          placedAt: t0,
          updatedAt: t0,
          customerIdentity: { phone: '+17875559999', email: 'ruben.reass@example.com', name: 'Ruben Reass' },
        },
      },
    });
    assert.equal(ab.ok, true);
    const realCid = ab.customerId;
    assert.equal(app.crmHub.service.getCustomer360(realCid, sup).tier, 'A');

    // 2) First HQ push arrives with empty customerIdentity -> creates temporary empty ghost shell
    const push1 = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_reass_ord_1',
      eventType: 'hq.order.upserted',
      envelope: {
        order: {
          id: 's0008:wc_99125',
          recordKind: 'order',
          storeId: 's0008',
          storeDomain: 'lumornea.com',
          orderNumber: 'US202612099999',
          orderStatus: 'paid',
          fulfillmentStatus: 'unfulfilled',
          amount: '365.00',
          currency: 'USD',
          placedAt: t1,
          paidAt: t1,
          updatedAt: t1,
          customerIdentity: {},
        },
      },
    });
    assert.equal(push1.ok, true);
    const ghostCid = push1.customerId;
    assert.notEqual(ghostCid, realCid);
    const ghostPreview = app.crmHub.db.prepare(`SELECT name FROM crm_customers WHERE id = ?`).get(ghostCid);
    assert.equal(ghostPreview.name, '待绑定付款单 · US202612099999', 'anonymous paid order must use readable placeholder name instead of raw cust_xxxx');

    // 3) Second HQ push arrives 60s later with real phone/email -> moves order to real customer, upgrades A->S / converted, and deletes empty ghost!
    const push2 = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_reass_ord_2',
      eventType: 'hq.order.upserted',
      envelope: {
        order: {
          id: 's0008:wc_99125',
          recordKind: 'order',
          storeId: 's0008',
          storeDomain: 'lumornea.com',
          orderNumber: 'US202612099999',
          orderStatus: 'paid',
          fulfillmentStatus: 'unfulfilled',
          amount: '365.00',
          currency: 'USD',
          placedAt: t1,
          paidAt: t1,
          updatedAt: t2,
          customerIdentity: { phone: '+17875559999', email: 'ruben.reass@example.com', name: 'Ruben Reass' },
        },
      },
    });
    assert.equal(push2.ok, true);
    assert.equal(push2.customerId, realCid);

    const c360 = app.crmHub.service.getCustomer360(realCid, sup);
    assert.equal(c360.tier, 'S', 'real customer MUST upgrade from A -> S when paid order reassigns from empty ghost');
    assert.equal(c360.customerStatus, 'converted', 'real customer status MUST upgrade from abandoned -> converted');
    assert.equal(c360.orderSummary.paidCount, 1);
    assert.equal(c360.orderSummary.activeAbandonedCount, 0);
    assert.ok(c360.timeline.some((e) => e.category === 'order' && String(e.title).includes('US202612099999')));

    // Empty ghost customer MUST be automatically reclaimed
    const ghostRow = app.crmHub.db.prepare(`SELECT id FROM crm_customers WHERE id = ?`).get(ghostCid);
    assert.equal(ghostRow, undefined, 'empty ghost customer shell must be automatically reclaimed');
    const ordSnap = app.crmHub.db.prepare(`SELECT order_tier_snapshot FROM scrm_orders_mirror WHERE oms_order_id = ?`).get('s0008:wc_99125');
    assert.equal(ordSnap.order_tier_snapshot, 'A', 'order_tier_snapshot should refresh to real customer pre-order tier A');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('24. External PayPal payment-link hardening: ignore $0 anonymous stubs, pin repeat anonymous updates, auto-orient manual link + clear abandoned todos losslessly', async () => {
  const dir = makeTempDir('scrm-paypal-link-');
  const app = await startTestScrmServer(dir);
  try {
    const sup = { username: 'admin', role: 'admin', name: 'Admin' };
    const gh = { username: 'guanghui', site: 'guanghui', role: 'agent', name: '光辉' };
    const t0 = new Date(Date.now() - 180_000).toISOString();
    const t1 = new Date(Date.now() - 120_000).toISOString();
    const t2 = new Date(Date.now() - 60_000).toISOString();
    const t3 = new Date().toISOString();

    // 1) Unpaid / deleted $0.00 external PayPal payment-link stubs with empty customerIdentity -> MUST NOT create cust_xxxx ghosts!
    const stubPending = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_pp_stub_1',
      eventType: 'hq.order.upserted',
      envelope: {
        order: {
          id: 's0001:wc_pp_stub_1',
          storeId: 's0001',
          storeDomain: 'vialcovepeptides.com',
          orderNumber: 'US20261209PP0',
          orderStatus: 'pending_payment',
          amount: '0.00',
          currency: 'USD',
          updatedAt: t0,
          customerIdentity: {},
        },
      },
    });
    assert.equal(stubPending.ok, true);
    assert.equal(stubPending.ignoredAnonymousStub, true);

    const stubDel = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_pp_stub_2',
      eventType: 'hq.order.lifecycle',
      envelope: {
        order: {
          id: 's0001:wc_pp_stub_1',
          storeId: 's0001',
          storeDomain: 'vialcovepeptides.com',
          orderNumber: 'US20261209PP0',
          orderStatus: 'deleted',
          amount: '0.00',
          currency: 'USD',
          updatedAt: t1,
          customerIdentity: {},
        },
      },
    });
    assert.equal(stubDel.ok, true);
    assert.equal(stubDel.ignoredAnonymousStub, true);
    assert.equal(
      Number(app.crmHub.db.prepare(`SELECT COUNT(*) AS n FROM crm_customers`).get().n),
      0,
      'unpaid/deleted $0 anonymous PayPal stubs must create 0 ghost customers'
    );

    // 2) Existing A-tier WhatsApp/storefront customer with an active abandoned checkout + open todo on s0008
    const ab = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_pp_ab_1',
      eventType: 'checkout.abandoned',
      envelope: {
        order: {
          id: 's0008:chk_pp_1',
          recordKind: 'abandoned',
          storeId: 's0008',
          storeDomain: 'lumornea.com',
          orderNumber: '#CHK-PP-1',
          orderStatus: 'abandoned',
          amount: '280.00',
          currency: 'USD',
          placedAt: t0,
          updatedAt: t0,
          customerIdentity: { phone: '+17875557777', email: 'buyer.pp@example.com', name: 'Carlos PP' },
        },
      },
    });
    const realCid = ab.customerId;
    assert.equal(app.crmHub.service.getCustomer360(realCid, sup).orderSummary.activeAbandonedCount, 1);
    const openAbTodoBefore = app.crmHub.db.prepare(`SELECT status FROM crm_todos WHERE customer_id = ? AND kind = 'abandoned_checkout'`).get(realCid);
    assert.ok(openAbTodoBefore && ['pending_cooldown', 'active'].includes(openAbTodoBefore.status));

    // 3) Paid external PayPal link arrives with empty customerIdentity -> readable placeholder name + unlinked_payment badge
    const ppPaid1 = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_pp_paid_1',
      eventType: 'hq.order.upserted',
      envelope: {
        order: {
          id: 's0008:wc_pp_paid_1',
          storeId: 's0008',
          storeDomain: 'lumornea.com',
          orderNumber: 'US20261209PP1',
          orderStatus: 'paid',
          fulfillmentStatus: 'unfulfilled',
          amount: '280.00',
          currency: 'USD',
          placedAt: t1,
          paidAt: t1,
          updatedAt: t1,
          customerIdentity: {},
        },
      },
    });
    assert.equal(ppPaid1.ok, true);
    const ppCid = ppPaid1.customerId;
    assert.notEqual(ppCid, realCid);
    assert.equal(
      app.crmHub.db.prepare(`SELECT name FROM crm_customers WHERE id = ?`).get(ppCid).name,
      '待绑定付款单 · US20261209PP1'
    );
    const listedBeforeLink = app.crmHub.service.listCustomers({ q: 'US20261209PP1' }, gh).items;
    assert.equal(listedBeforeLink.length, 1);
    assert.ok(listedBeforeLink[0].badges.some((b) => b.kind === 'unlinked_payment'));

    // 4) Repeat tracking update on the same anonymous PayPal order STILL with empty customerIdentity -> reuses SAME ppCid (0 duplicate ghosts!)
    const ppTrack = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_pp_track_1',
      eventType: 'hq.tracking.updated',
      envelope: {
        order: {
          id: 's0008:wc_pp_paid_1',
          storeId: 's0008',
          storeDomain: 'lumornea.com',
          orderNumber: 'US20261209PP1',
          orderStatus: 'paid',
          fulfillmentStatus: 'in_transit',
          amount: '280.00',
          currency: 'USD',
          placedAt: t1,
          paidAt: t1,
          updatedAt: t2,
          shipments: [{ trackingNumber: 'PPTRACK123', carrier: 'USPS', status: 'in_transit' }],
          customerIdentity: {},
        },
      },
    });
    assert.equal(ppTrack.ok, true);
    assert.equal(ppTrack.customerId, ppCid, 'repeat anonymous update must reuse existing customer_id without spawning duplicate ghost');
    assert.equal(Number(app.crmHub.db.prepare(`SELECT COUNT(*) AS n FROM crm_customers`).get().n), 2);

    // 5) Agent starts from the 待绑定付款单 drawer and links it to Carlos PP -> auto-orients Carlos PP as rootId,
    // elevates to S / converted, resolves abandoned checkout & todo, and removes unlinked_payment badge!
    const linkRes = app.crmHub.service.linkIdentities({
      primaryCustomerId: ppCid,
      linkedCustomerId: realCid,
      actor: gh,
      reason: 'manual_merge',
    });
    assert.equal(linkRes.ok, true);
    assert.equal(linkRes.rootId, realCid, 'manual link from anonymous placeholder must auto-orient real customer as root');
    assert.equal(linkRes.resolvedAbandonedCount, 1);

    const merged360 = app.crmHub.service.getCustomer360(realCid, gh);
    assert.equal(merged360.name, 'Carlos PP');
    assert.equal(merged360.tier, 'S');
    assert.equal(merged360.customerStatus, 'converted');
    assert.equal(merged360.orderSummary.paidCount, 1);
    assert.equal(merged360.orderSummary.activeAbandonedCount, 0);
    const openAbTodoAfter = app.crmHub.db.prepare(`SELECT status FROM crm_todos WHERE customer_id = ? AND kind = 'abandoned_checkout'`).get(realCid);
    assert.equal(openAbTodoAfter.status, 'auto_resolved_by_payment');
    const listedAfterLink = app.crmHub.service.listCustomers({ q: 'US20261209PP1' }, gh).items;
    assert.equal(listedAfterLink.length, 1);
    assert.equal(listedAfterLink[0].id, realCid);
    assert.equal(listedAfterLink[0].badges.some((b) => b.kind === 'unlinked_payment'), false);

    // 6) Lossless unlink restores abandoned checkout cleanly on Carlos PP
    const unlinkRes = app.crmHub.service.unlinkIdentity({ linkId: linkRes.linkId, actor: gh });
    assert.equal(unlinkRes.ok, true);
    assert.equal(app.crmHub.service.getCustomer360(realCid, gh).orderSummary.activeAbandonedCount, 1);
    assert.equal(app.crmHub.service.getCustomer360(realCid, gh).tier, 'A');

    // 7) Re-link and then HQ backfills real phone/email onto the PayPal order -> moves order directly onto Carlos PP
    // and auto-reclaims the redundant soft-linked placeholder shell!
    const relinkRes = app.crmHub.service.linkIdentities({ primaryCustomerId: realCid, linkedCustomerId: ppCid, actor: gh });
    assert.equal(relinkRes.ok, true);
    const backfill = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_pp_backfill_1',
      eventType: 'hq.order.upserted',
      envelope: {
        order: {
          id: 's0008:wc_pp_paid_1',
          storeId: 's0008',
          storeDomain: 'lumornea.com',
          orderNumber: 'US20261209PP1',
          orderStatus: 'paid',
          fulfillmentStatus: 'in_transit',
          amount: '280.00',
          currency: 'USD',
          placedAt: t1,
          paidAt: t1,
          updatedAt: t3,
          customerIdentity: { phone: '+17875557777', email: 'buyer.pp@example.com', name: 'Carlos PP' },
        },
      },
    });
    assert.equal(backfill.ok, true);
    assert.equal(backfill.customerId, realCid);
    assert.equal(app.crmHub.db.prepare(`SELECT id FROM crm_customers WHERE id = ?`).get(ppCid), undefined, 'soft-linked anonymous shell must auto-reclaim once HQ backfills real identity');
    assert.equal(app.crmHub.service.getCustomer360(realCid, gh).tier, 'S');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('25. Secondary identity visibility, 1A B-tier parity across CRM & WA overlay, granular PUT sync, auto-orient WA shell & smart link search', async () => {
  const dir = makeTempDir('crm-sync-grade-');
  const app = await startTestScrmServer(dir);
  const mangoSite = siteApi.create({ dir, siteId: 'mango' });
  const mangoSrv = http.createServer((req, res) => mangoSite.handle(req, res, String(req.url || '/').split('?')[0]));
  await new Promise((r) => mangoSrv.listen(0, '127.0.0.1', r));
  const mangoUrl = `http://127.0.0.1:${mangoSrv.address().port}`;
  try {
    const admin = { username: 'admin', name: 'Admin', role: 'admin', site: 'master' };
    const mango = { username: 'mango', name: '芒果', role: 'agent', site: 'mango' };
    const gh = { username: 'guanghui', name: '光辉', role: 'agent', site: 'guanghui' };
    const { loadCrmGradeOverlay, applyCrmGradeOverlay } = require('./crm-hub-sync-bridge.cjs');
    const nowIso = new Date().toISOString();

    // 1) Multi-phone + cross-store cluster: old WA shell + s0010 cart/lead (typo phone) + s0008 abandoned (real phone +19394306716)
    const oldWa = app.crmHub.service.resolveOrUpsertCustomer({
      phone: '+17873970460',
      name: '+17873970460',
      siteIdForWa: 'guanghui',
      waChatId: '156440006271149@lid',
      nowIso: '2026-11-27T10:00:00.000Z',
    });
    const leadS10 = app.crmHub.service.ingestStorefrontEvent({
      eventId: 'evt_dania_s10_lead',
      eventType: 'customer.identified',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        mediaBuyer: 'mango',
        occurredAt: '2026-12-03T22:12:00.000Z',
        customer: {
          email: 'dania@example.com',
          phone: '+19394306717',
          name: 'Dania Villanueva',
          tags: ['lead_slide_cart_unlock', 'coupon_vipfirst10'],
          cartItems: [{ sku: 'TR60', title: 'Tirzepatide - 60mg*10vials', qty: 1, unitPrice: '199.00' }],
        },
      },
    });
    assert.equal(leadS10.ok, true);

    app.crmHub.service.resolveOrUpsertCustomer({
      phone: '+19394306716',
      email: 'dania@example.com',
      storeId: 's0008',
      storeDomain: 'lumornea.com',
      mediaBuyer: 'guanghui',
      nowIso: '2026-12-07T22:47:00.000Z',
    });
    app.crmHub.service.resolveOrUpsertCustomer({
      phone: '+17873970460',
      email: 'dania@example.com',
      storeId: 's0008',
      storeDomain: 'lumornea.com',
      mediaBuyer: 'guanghui',
      nowIso: '2026-12-07T22:49:00.000Z',
    });
    const abS08 = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_dania_s08_ab',
      eventType: 'checkout.abandoned',
      envelope: {
        order: {
          id: 's0008:chk_s0008_5155',
          checkoutId: 'chk_s0008_5155',
          recordKind: 'abandoned',
          storeId: 's0008',
          storeDomain: 'lumornea.com',
          orderNumber: '#CHK-S0008-5155',
          orderStatus: 'abandoned',
          amount: '1202.00',
          currency: 'USD',
          placedAt: nowIso,
          customerIdentity: { phone: '+19394306716', email: 'dania@example.com', name: 'Dania Villanueva' },
        },
      },
    });
    assert.equal(abS08.ok, true);

    // ALL cluster members synced to tier='A', customer_status='abandoned'
    const rootRow = app.crmHub.db.prepare(`SELECT tier, customer_status FROM crm_customers WHERE id = ?`).get(oldWa.customerId);
    assert.equal(rootRow.tier, 'A', 'auto_dual_key_stitch + abandoned checkout must keep cluster root at tier A');
    assert.equal(rootRow.customer_status, 'abandoned');

    // Secondary phone +19394306716 returned & searchable by admin and masked agents (tail4)
    const adminSearch = app.crmHub.service.listCustomers({ q: '9394306716' }, admin).items;
    assert.equal(adminSearch.length, 1, 'admin MUST find customer by secondary identity phone +19394306716');
    assert.ok(adminSearch[0].phones.includes('+19394306716'), 'listCustomers.phones must include secondary identity phone');
    assert.equal(adminSearch[0].tier, 'A');
    const detail360 = app.crmHub.service.getCustomer360(oldWa.customerId, admin);
    assert.ok(detail360.phones.includes('+19394306716'), 'getCustomer360.phones must include secondary identity phone');

    // 1A cross-agent isolation parity across CRM list & WA overlay (B/organic for s0010 cart/lead; A/abandoned for s0008)
    const ghList = app.crmHub.service.listCustomers({ q: '6716' }, gh).items;
    assert.equal(ghList.length, 1, 'masked agent can search secondary phone by tail4');
    assert.equal(ghList[0].tier, 'A');
    assert.equal(ghList[0].customerStatus, 'abandoned');
    assert.equal(ghList[0].latestOrderAt, null, 'An abandoned checkout is not an order');

    const mangoList = app.crmHub.service.listCustomers({ q: '6716' }, mango).items;
    assert.equal(mangoList.length, 1);
    assert.equal(mangoList[0].tier, 'B', '1A scoped CRM view must classify s0010 cart/lead customer as B, not D');
    assert.equal(mangoList[0].customerStatus, 'organic');

    const ov = loadCrmGradeOverlay(dir);
    const ghLocal = [{ id: 'c_gh', phone: '+1 (939) 430-6716', waChat: '14698032439491@lid' }];
    const mangoLocal = [{ id: 'c_mg', phone: '+1 (939) 430-6716', waChat: '14698032439491@lid' }];
    applyCrmGradeOverlay(ghLocal, ov, 'guanghui', { isolateCrossAgent: true });
    applyCrmGradeOverlay(mangoLocal, ov, 'mango', { isolateCrossAgent: true });
    assert.equal(ghLocal[0].tier, 'A');
    assert.equal(ghLocal[0].customerStatus, 'abandoned');
    assert.equal(mangoLocal[0].tier, 'B', '1A WA grade overlay must match CRM scoped tier (B/organic)');
    assert.equal(mangoLocal[0].customerStatus, 'organic');

    // 2) Granular PUT /api/data ('customers/<id>') immediately syncs new WA chat into crm.db!
    const mangoCookie = await app.login('mango');
    const curSnap = await (await fetch(`${mangoUrl}/api/data`, { headers: { Cookie: mangoCookie } })).json();
    const putGran = await fetch(`${mangoUrl}/api/data`, {
      method: 'PUT',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseVersion: curSnap.version,
        set: {
          'customers/c_gran_0702': {
            id: 'c_gran_0702',
            name: 'WhatsApp 客户',
            phone: '+17873080702',
            waChat: '273474224447564@lid',
            account: 'a1',
            owner: 'mango',
            tags: [],
            updatedAt: nowIso,
          },
        },
      }),
    });
    assert.equal(putGran.status, 200);
    const waShellId = app.crmHub.db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'phone' AND normalized_value = '+17873080702'`).get()?.customer_id;
    assert.ok(waShellId, 'granular customers/<id> PUT must sync brand-new WA chat directly into crm.db');
    const waLidBound = app.crmHub.db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'wa_lid' AND normalized_value = '273474224447564@lid'`).get();
    assert.equal(waLidBound?.customer_id, waShellId);

    // 3) Smart link search: empty query suggests recent 7-day same-store paid order + amount search ("318") matches!
    const paidDiffPhone = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_emmanuel_318',
      eventType: 'hq.order.upserted',
      envelope: {
        order: {
          id: 's0010:wc_emmanuel_318',
          storeId: 's0010',
          storeDomain: 'dalhoben.com',
          orderNumber: 'PR20261210429',
          orderStatus: 'paid',
          fulfillmentStatus: 'unfulfilled',
          amount: '318.00',
          currency: 'USD',
          placedAt: nowIso,
          paidAt: nowIso,
          customerIdentity: { phone: '+17879391030', email: 'bredaema22@gmail.com', name: 'Emmanuel Cortes' },
        },
      },
    });
    assert.equal(paidDiffPhone.ok, true);
    const recentSuggest = app.crmHub.service.searchIdentitiesForLink('', mango);
    assert.ok(recentSuggest.some((x) => x.customerId === paidDiffPhone.customerId), 'empty link search suggests recent same-store paid order');
    assert.ok(!recentSuggest.some((x) => x.recentOrders.some((o) => o.storeId === 's0008')), '1A isolation hides other-store orders in link suggestions');
    const byAmount = app.crmHub.service.searchIdentitiesForLink('318', mango);
    assert.ok(byAmount.some((x) => x.customerId === paidDiffPhone.customerId), 'amount search matches $318 paid order');

    // 4) Linking unnamed 0-order WA shell (+17873080702) -> Emmanuel Cortes (S-tier, $318) auto-orients Emmanuel Cortes as root,
    //    elevates both members to S / converted, and lossless unlink restores WA shell back to D!
    const linkShell = app.crmHub.service.linkIdentities({
      primaryCustomerId: waShellId,
      linkedCustomerId: paidDiffPhone.customerId,
      actor: mango,
      force: true,
    });
    assert.equal(linkShell.ok, true);
    assert.equal(linkShell.rootId, paidDiffPhone.customerId, 'linking unnamed 0-order WA shell with real paid customer must auto-orient paid customer as root');
    assert.equal(app.crmHub.db.prepare(`SELECT tier, customer_status FROM crm_customers WHERE id = ?`).get(waShellId).tier, 'S');
    const unlinked = app.crmHub.service.unlinkIdentity({ linkId: linkShell.linkId, actor: mango });
    assert.equal(unlinked.ok, true);
    assert.equal(app.crmHub.db.prepare(`SELECT tier, customer_status FROM crm_customers WHERE id = ?`).get(waShellId).tier, 'D', 'lossless unlink restores 0-order WA shell back to D');
    assert.equal(app.crmHub.db.prepare(`SELECT tier, customer_status FROM crm_customers WHERE id = ?`).get(paidDiffPhone.customerId).tier, 'S');
  } finally {
    mangoSite.close();
    mangoSrv.closeAllConnections?.();
    await new Promise((r) => mangoSrv.close(r));
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('A/B tier cart & abandoned amount tracking: latest-per-store dedup (no 3x inflation) + 1A cross-agent isolation', async () => {
  const dir = makeTempDir('wa-crm-cart-amt-');
  const app = await startTestScrmServer(dir);
  try {
    const admin = { username: 'admin', name: '主管', role: 'supervisor' };
    const guanghui = { username: 'guanghui', name: '光辉', role: 'agent', site: 'guanghui' };
    const mango = { username: 'mango', name: '芒果', role: 'agent', site: 'mango' };

    app.crmHub.service.updatePiiPolicyByAdmin({ maskContactInfo: true, isolateCrossAgent: true }, admin);

    const t1 = '2026-12-10T01:00:00.000Z';
    const t2 = '2026-12-10T02:00:00.000Z';
    const t3 = '2026-12-10T03:00:00.000Z';

    // Same customer Dania has 3 progressive abandoned checkouts on s0008 (guanghui: $199 -> $550 -> $1202)
    // AND a B-tier cart ($199) on s0010 (mango).
    app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_ab_d1',
      eventType: 'checkout.abandoned',
      envelope: {
        storeId: 's0008',
        storeDomain: 'lumornea.com',
        order: {
          checkoutId: 'chk_d1',
          orderNumber: '#CHK-D1',
          totalAmount: '199.00',
          updatedAt: t1,
          customerIdentity: { phone: '+19394306716', email: 'dania@example.com', name: 'Dania V' },
        },
      },
    });
    app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_ab_d2',
      eventType: 'checkout.abandoned',
      envelope: {
        storeId: 's0008',
        storeDomain: 'lumornea.com',
        order: {
          checkoutId: 'chk_d2',
          orderNumber: '#CHK-D2',
          totalAmount: '550.00',
          updatedAt: t2,
          customerIdentity: { phone: '+19394306716', email: 'dania@example.com', name: 'Dania V' },
        },
      },
    });
    const ab3 = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_ab_d3',
      eventType: 'checkout.abandoned',
      envelope: {
        storeId: 's0008',
        storeDomain: 'lumornea.com',
        order: {
          checkoutId: 'chk_d3',
          orderNumber: '#CHK-D3',
          totalAmount: '1202.00',
          updatedAt: t3,
          customerIdentity: { phone: '+19394306716', email: 'dania@example.com', name: 'Dania V' },
        },
      },
    });
    assert.equal(ab3.ok, true);

    // B-tier cart snapshot on s0010 (mango): 2 x $99.50 = $199.00
    app.crmHub.service.ingestStorefrontEvent({
      eventId: 'evt_cart_d_s10',
      eventType: 'customer.identified',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        mediaBuyer: 'mango',
        occurredAt: t3,
        customer: {
          phone: '+19394306716',
          email: 'dania@example.com',
          name: 'Dania V',
          cartItems: [{ sku: 'TR30', title: 'Tirzepatide 30mg', price: 99.5, qty: 2 }],
        },
      },
    });

    // Pure B-tier customer with lineTotal on s0010
    app.crmHub.service.ingestStorefrontEvent({
      eventId: 'evt_cart_b_only',
      eventType: 'customer.identified',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        mediaBuyer: 'mango',
        occurredAt: t3,
        customer: {
          email: 'bcart@example.com',
          name: 'B Cart Lead',
          cartItems: [{ sku: 'RT10', title: 'Retatrutide 10mg', lineTotal: '245.50', qty: 1 }],
        },
      },
    });

    // 1. Guanghui (s0008, 1A isolated): sees ONLY latest s0008 abandoned ($1202.00, NOT $1951.00), cartAmount $0.00
    const ghList = app.crmHub.service.listCustomers({ limit: 50 }, guanghui);
    const daniaGh = ghList.items.find((x) => x.id === ab3.customerId);
    assert.ok(daniaGh);
    assert.equal(daniaGh.tier, 'A');
    assert.equal(daniaGh.abandonedAmount, '1202.00');
    assert.equal(daniaGh.cartAmount, '0.00');
    assert.equal(daniaGh.potentialAmount, '1202.00');
    assert.equal(daniaGh.cartQuantity, 0, 'Other stores must not contribute cart quantities');

    // 2. Mango (s0010, 1A isolated): sees Dania as B-tier with ONLY s0010 cart ($199.00), NOT s0008's $1202 abandoned!
    const mgList = app.crmHub.service.listCustomers({ limit: 50 }, mango);
    const daniaMg = mgList.items.find((x) => x.id === ab3.customerId);
    assert.ok(daniaMg);
    assert.equal(daniaMg.tier, 'B');
    assert.equal(daniaMg.abandonedAmount, '0.00');
    assert.equal(daniaMg.cartAmount, '199.00');
    assert.equal(daniaMg.potentialAmount, '199.00');
    assert.equal(daniaMg.cartCount, 1);
    assert.equal(daniaMg.cartQuantity, 2);

    const bLeadMg = mgList.items.find((x) => x.name === 'B Cart Lead');
    assert.ok(bLeadMg);
    assert.equal(bLeadMg.tier, 'B');
    assert.equal(bLeadMg.cartAmount, '245.50');
    assert.equal(bLeadMg.potentialAmount, '245.50');

    // 3. Admin (cross-store view): sees both latest s0008 abandoned ($1202) and s0010 cart ($199) -> potential $1401.00
    const adm360 = app.crmHub.service.getCustomer360(ab3.customerId, admin);
    assert.equal(adm360.orderSummary.abandonedAmount, '1202.00');
    assert.equal(adm360.orderSummary.cartAmount, '199.00');
    assert.equal(adm360.orderSummary.potentialAmount, '1401.00');
    assert.equal('cartQuantity' in adm360.orderSummary, false);

    // Quantities include lines beyond the six-item preview, even without prices.
    const multi = app.crmHub.service.ingestStorefrontEvent({
      eventId: 'evt_cart_quantity_s10',
      eventType: 'customer.identified',
      nowIso: t1,
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        mediaBuyer: 'mango',
        occurredAt: t1,
        customer: {
          email: 'cartqty@example.com',
          cartItems: [
            { title: 'First', qty: 3 }, { title: 'Second', quantity: '2' },
            { title: 'Missing' }, { title: 'Zero', qty: 0 },
            { title: 'Invalid', qty: 'unknown' }, { title: 'Infinite', qty: 'Infinity' },
            { title: 'Seventh', qty: 4 },
          ],
        },
      },
    });
    const multiRow = app.crmHub.service.listCustomers({}, mango).items.find((x) => x.id === multi.customerId);
    assert.ok(multiRow);
    assert.equal(multiRow.cartItems.length, 6);
    assert.equal(multiRow.cartCount, 7);
    assert.equal(multiRow.cartQuantity, 13);
    assert.equal(multiRow.cartAmount, '0.00');

    // Linked snapshots in the same store retain all rows, but only the latest cart contributes units and value.
    const linked = app.crmHub.service.linkIdentities({
      primaryCustomerId: bLeadMg.id,
      linkedCustomerId: multi.customerId,
      actor: mango,
    });
    assert.equal(linked.ok, true);
    const linkedRow = app.crmHub.service.listCustomers({}, mango).items.find((x) => x.id === linked.rootId);
    assert.ok(linkedRow);
    assert.equal(linkedRow.cartCount, 8);
    assert.equal(linkedRow.cartQuantity, 1);
    assert.equal(linkedRow.cartAmount, '245.50');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('28. Archived legacy_* paid orders remain visible in isolated agent scope (S-tier) while other modern stores stay isolated', async () => {
  const dir = makeTempDir('crm-legacy-scope-');
  const app = await startTestScrmServer(dir);
  try {
    const mango = { username: 'mango', site: 'mango', name: '芒果', role: 'agent' };
    const nowIso = new Date().toISOString();

    // Legacy paid order on legacy_shopvialcove (media_buyer='') + abandoned checkout on s0010 (like Jennifer Gonzalez)
    const rLeg = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_leg_jenn_1',
      eventType: 'order.paid',
      envelope: {
        storeId: 'legacy_shopvialcove',
        storeDomain: 'shopvialcove.com',
        mediaBuyer: '',
        isHistoricalBackfill: true,
        order: {
          id: 'legacy_shopvialcove:239158-928507',
          recordKind: 'order',
          orderNumber: '239158-928507',
          orderStatus: 'paid',
          amount: '205.00',
          placedAt: '2026-11-08T16:46:36.000Z',
          paidAt: '2026-11-08T16:46:36.000Z',
          updatedAt: nowIso,
          customerIdentity: { phone: '+17876087945', email: 'jenn@example.com', name: 'Jennifer Gonzalez' },
        },
      },
    });
    assert.equal(rLeg.ok, true);
    // Simulate initial_backfill S-tier mark on crm_customers (exact production state for legacy_shopvialcove buyers)
    app.crmHub.db.prepare(`UPDATE crm_customers SET tier = 'S', customer_status = 'converted' WHERE id = ?`).run(rLeg.customerId);
    app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_leg_jenn_chk',
      eventType: 'checkout.abandoned',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        mediaBuyer: 'mangguo',
        order: {
          checkoutId: 'chk_jenn_1',
          orderNumber: '#CHK-S0010-1',
          totalAmount: '180.00',
          updatedAt: nowIso,
          customerIdentity: { phone: '+17876087945', email: 'jenn@example.com', name: 'Jennifer Gonzalez' },
        },
      },
    });
    // Also attach another agent's modern store paid order (s0008) on a separate customer to verify isolation holds
    const rOther = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_other_s0008_paid',
      eventType: 'order.paid',
      envelope: {
        storeId: 's0008',
        storeDomain: 'lumornea.com',
        mediaBuyer: 'guanghui',
        order: {
          id: 's0008:wc_other_1',
          recordKind: 'order',
          orderNumber: '#OTHER-88',
          orderStatus: 'paid',
          amount: '300.00',
          placedAt: nowIso,
          paidAt: nowIso,
          updatedAt: nowIso,
          customerIdentity: { phone: '+17875559999', name: 'Cross Agent Buyer' },
        },
      },
    });
    app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_other_s0010_chk',
      eventType: 'checkout.abandoned',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        mediaBuyer: 'mangguo',
        order: {
          checkoutId: 'chk_other_10',
          orderNumber: '#CHK-S0010-OTHER',
          totalAmount: '99.00',
          updatedAt: nowIso,
          customerIdentity: { phone: '+17875559999', name: 'Cross Agent Buyer' },
        },
      },
    });

    // Jennifer Gonzalez: mango MUST see S / converted (legacy_shopvialcove paid order visible, NOT downgraded to A / abandoned!)
    const jenn360 = app.crmHub.service.getCustomer360(rLeg.customerId, mango);
    assert.equal(jenn360.tier, 'S');
    assert.equal(jenn360.customerStatus, 'converted');
    assert.ok(jenn360.orders.some((o) => o.orderNumber === '239158-928507'));

    const mgList = app.crmHub.service.listCustomers({ limit: 50 }, mango);
    const jennRow = mgList.items.find((x) => x.id === rLeg.customerId);
    assert.ok(jennRow);
    assert.equal(jennRow.tier, 'S');
    assert.equal(jennRow.customerStatus, 'converted');
    assert.equal(jennRow.latestOrderAt, '2026-11-08T16:46:36.000Z');

    // Cross Agent Buyer: mango MUST NOT see s0008 paid order -> stays A / abandoned on mango's own s0010 view!
    const otherRow = mgList.items.find((x) => x.id === rOther.customerId);
    assert.equal(otherRow?.latestOrderAt, null, 'Hidden store orders must not expose their timestamps');
    const other360 = app.crmHub.service.getCustomer360(rOther.customerId, mango);
    assert.equal(other360.tier, 'A');
    assert.equal(other360.customerStatus, 'abandoned');
    assert.equal(other360.orders.some((o) => o.storeId === 's0008'), false);

    // WA Inbox grade overlay (crm-hub-sync-bridge.cjs) must match 100%: Jennifer stays S/converted, Cross Agent stays A/abandoned
    const { loadCrmGradeOverlay, applyCrmGradeOverlay } = require('./crm-hub-sync-bridge.cjs');
    const overlay = loadCrmGradeOverlay(dir);
    assert.ok(overlay);
    const waChats = [
      { id: 'c_jenn', phone: '+17876087945', tier: 'D', customerStatus: '' },
      { id: 'c_other', phone: '+17875559999', tier: 'D', customerStatus: '' },
    ];
    applyCrmGradeOverlay(waChats, overlay, 'mango', { isolateCrossAgent: true });
    assert.equal(waChats[0].tier, 'S');
    assert.equal(waChats[0].customerStatus, 'converted');
    assert.equal(waChats[1].tier, 'A');
    assert.equal(waChats[1].customerStatus, 'abandoned');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('29. Durable CRM Customer Avatar Vault API (GET/POST/DELETE /api/crm/customers/:id/avatar) enforces access control, magic-byte safety, and manual precedence', async () => {
  const dir = makeTempDir('crm-avatar-vault-');
  const app = await startTestScrmServer(dir);
  try {
    const mangoCookie = await app.login('mango');
    const lijunCookie = await app.login('lijun');
    const techCookie = await app.login('techops');
    const nowIso = new Date().toISOString();

    const r = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_av_jenn',
      eventType: 'order.paid',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        mediaBuyer: 'mangguo',
        order: {
          id: 's0010:wc_av_1',
          recordKind: 'order',
          orderNumber: '#AV-100',
          orderStatus: 'paid',
          amount: '120.00',
          placedAt: nowIso,
          paidAt: nowIso,
          updatedAt: nowIso,
          customerIdentity: { phone: '+17876087945', name: 'Jennifer Gonzalez' },
        },
      },
    });
    const cid = r.customerId;

    // 1. No avatar yet -> 204 with Cache-Control: no-store
    const emptyRes = await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(cid)}/avatar`, { headers: { Cookie: mangoCookie } });
    assert.equal(emptyRes.status, 204);
    assert.equal(emptyRes.headers.get('cache-control'), 'no-store');

    // 2. Tech role & unrelated agent (lijun) get 403
    const techRes = await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(cid)}/avatar`, { headers: { Cookie: techCookie } });
    assert.equal(techRes.status, 403);
    const lijunRes = await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(cid)}/avatar`, { headers: { Cookie: lijunCookie } });
    assert.equal(lijunRes.status, 403);

    // 3. Reject non-image XSS payload with 415
    const badRes = await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(cid)}/avatar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mangoCookie },
      body: JSON.stringify({ dataUrl: 'data:image/png;base64,' + Buffer.from('<svg onload=alert(1)>').toString('base64') }),
    });
    assert.equal(badRes.status, 415);

    // 4. Upload real JPEG via JSON dataUrl -> 200, persists into durable vault, GET returns exact bytes
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(320, 7)]);
    const upRes = await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(cid)}/avatar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mangoCookie },
      body: JSON.stringify({ dataUrl: 'data:image/jpeg;base64,' + jpeg.toString('base64') }),
    });
    assert.equal(upRes.status, 200);
    const upJson = await upRes.json();
    assert.equal(upJson.ok, true);
    assert.equal(upJson.source, 'manual');

    const getRes = await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(cid)}/avatar`, { headers: { Cookie: mangoCookie } });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get('content-type'), 'image/jpeg');
    assert.equal(Buffer.from(await getRes.arrayBuffer()).equals(jpeg), true);

    // 5. Pipe auto-save (`source: 'openwa'`) MUST NOT overwrite manual avatar
    const avatarVault = require('./crm-avatar-vault.cjs');
    const pngPipe = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(240, 3)]);
    avatarVault.saveAvatar(dir, { phone: '+17876087945' }, { bytes: pngPipe, source: 'openwa' });
    const stillManual = await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(cid)}/avatar`, { headers: { Cookie: mangoCookie } });
    assert.equal(stillManual.status, 200);
    assert.equal(stillManual.headers.get('content-type'), 'image/jpeg');

    // 6. DELETE clears manual override cleanly -> 204 no-store
    const delRes = await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(cid)}/avatar`, { method: 'DELETE', headers: { Cookie: mangoCookie } });
    assert.equal(delRes.status, 200);
    const afterDel = await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(cid)}/avatar`, { headers: { Cookie: mangoCookie } });
    assert.equal(afterDel.status, 204);
    assert.equal(afterDel.headers.get('cache-control'), 'no-store');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('30. Storefront lead_*/coupon_* B-tier reactive upgrade, WA inbound strong-signal auto-stitching & suspected-duplicate link suggestions', async () => {
  const dir = makeTempDir('wa-crm-multimap-');
  const app = await startTestScrmServer(dir);
  const { syncWaActivity } = require('./crm-hub-sync-bridge.cjs');
  try {
    await app.site.auth.createUser({ username: 'yang', name: 'Yang', role: 'agent', site: 'yang', password: 'Password123!', mustChange: false });
    app.crmHub.service.setUserBoundStoreIds('yang', ['s0007'], { username: 'admin' });
    app.crmHub.service.setUserBoundStoreIds('mango', ['s0010'], { username: 'admin' });
    const adminCookie = await app.login('admin');
    const yangCookie = await app.login('yang');

    const nowIso = new Date().toISOString();

    // 1. Storefront lead_exit_bottom_sheet with 0 cart items MUST immediately upgrade D -> B (organic)
    const sfLead = app.crmHub.service.ingestStorefrontEvent({
      eventId: 'ev_sf_lead_b1',
      eventType: 'customer.identified',
      envelope: {
        storeId: 's0007',
        storeDomain: 'rovkazar.com',
        occurredAt: nowIso,
        customer: {
          email: 'lead.coupon@example.com',
          name: 'Lead Coupon User',
          mediaBuyer: 'yang',
          tags: ['lead_exit_bottom_sheet', 'coupon_vipfirst10'],
          cartItems: [],
          viewedProducts: [],
          dwellSeconds: 20,
          updatedAt: nowIso,
        },
      },
    });
    const leadRow = app.crmHub.db.prepare(`SELECT tier, customer_status FROM crm_customers WHERE id = ?`).get(sfLead.customerId);
    assert.equal(leadRow.tier, 'B', 'lead_*/coupon_* storefront event must immediately upgrade to B tier');
    assert.equal(leadRow.customer_status, 'organic', 'lead_*/coupon_* storefront event must set organic status');

    // 2. WA inbound email auto-stitching: phone-only WA chat mentions email of A-tier abandoned customer -> auto-linked & upgraded D -> A
    const abEmail = app.crmHub.service.ingestOmsEvent({
      eventId: 'ev_ab_zhaelie',
      eventType: 'checkout.abandoned',
      envelope: {
        storeId: 's0007',
        storeDomain: 'rovkazar.com',
        mediaBuyer: 'yang',
        order: {
          id: 's0007:chk_zh1',
          recordKind: 'abandoned',
          checkoutId: 'chk_zh1',
          orderNumber: '#CHK-S0007-101',
          orderStatus: 'abandoned',
          amount: '159.00',
          placedAt: nowIso,
          updatedAt: nowIso,
          customerIdentity: { email: 'zhaelie90@gmail.com', name: 'ZHaelie Rodriguez' },
        },
      },
    });
    const waZhOk = syncWaActivity({
      dir,
      siteId: 'yang',
      phone: '+17879490472',
      chatId: '17879490472@c.us',
      name: 'ZHaelie',
      side: 'in',
      preview: 'My email is zhaelie90@gmail.com',
      fullText: 'Hola! My email is zhaelie90@gmail.com please check my cart',
      occurredAt: nowIso,
    });
    assert.equal(waZhOk, true);
    const zhDetail = await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(abEmail.customerId)}`, { headers: { Cookie: yangCookie } })).json();
    const zhAdmin = await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(abEmail.customerId)}`, { headers: { Cookie: adminCookie } })).json();
    assert.equal(zhDetail.customer.tier, 'A', 'auto-stitched WA customer must inherit A tier');
    assert.ok(zhAdmin.customer.phones.includes('+17879490472'), 'merged cluster must hold WA phone');
    assert.ok(zhDetail.customer.phones.some((p) => p.endsWith('0472')), 'agent view must expose masked merged WA phone');

    // 3. WA inbound exact order number auto-stitching: different phone sends PR20261210429 -> auto-links to S-tier order cluster
    const paidOrd = app.crmHub.service.ingestOmsEvent({
      eventId: 'ev_paid_emmanuel',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0007',
        storeDomain: 'rovkazar.com',
        mediaBuyer: 'yang',
        order: {
          id: 's0007:wc_318',
          recordKind: 'order',
          orderNumber: 'PR20261210429',
          orderStatus: 'paid',
          amount: '318.00',
          placedAt: nowIso,
          paidAt: nowIso,
          updatedAt: nowIso,
          customerIdentity: { phone: '+17879391030', email: 'emmanuel@example.com', name: 'Emmanuel Cortes' },
        },
      },
    });
    const waAltOk = syncWaActivity({
      dir,
      siteId: 'yang',
      phone: '+17873080702',
      chatId: '17873080702@c.us',
      name: 'Emmanuel Alt',
      side: 'in',
      preview: 'Order PR20261210429',
      fullText: 'Hi checking on my order PR20261210429',
      occurredAt: nowIso,
    });
    assert.equal(waAltOk, true);
    const emmJson = await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(paidOrd.customerId)}`, { headers: { Cookie: yangCookie } })).json();
    const emmAdmin = await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(paidOrd.customerId)}`, { headers: { Cookie: adminCookie } })).json();
    assert.equal(emmJson.customer.tier, 'S');
    assert.ok(emmAdmin.customer.phones.includes('+17873080702'), 'inbound exact order number must auto-stitch');

    // 4. Anti-false-positive guards: outbound email & +86 colleague must NOT auto-stitch
    const otherCust = app.crmHub.service.ingestOmsEvent({
      eventId: 'ev_ab_other',
      eventType: 'checkout.abandoned',
      envelope: {
        storeId: 's0007',
        storeDomain: 'rovkazar.com',
        mediaBuyer: 'yang',
        order: {
          id: 's0007:chk_other1',
          recordKind: 'abandoned',
          checkoutId: 'chk_other1',
          orderNumber: '#CHK-S0007-102',
          orderStatus: 'abandoned',
          amount: '188.00',
          placedAt: nowIso,
          updatedAt: nowIso,
          customerIdentity: { email: 'melissa.other@gmail.com', name: 'Melissa Other' },
        },
      },
    });
    syncWaActivity({
      dir,
      siteId: 'yang',
      phone: '+17062671836',
      chatId: '17062671836@c.us',
      name: 'Agent Colleague',
      side: 'out',
      preview: 'Check melissa.other@gmail.com',
      fullText: 'Please follow up melissa.other@gmail.com',
      occurredAt: nowIso,
    });
    syncWaActivity({
      dir,
      siteId: 'yang',
      phone: '+8613800138000',
      chatId: '8613800138000@c.us',
      name: 'Internal Staff',
      side: 'in',
      preview: 'melissa.other@gmail.com',
      fullText: 'melissa.other@gmail.com',
      occurredAt: nowIso,
    });
    const otherDetail = await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(otherCust.customerId)}`, { headers: { Cookie: yangCookie } })).json();
    assert.equal(otherDetail.customer.phones.length, 0, 'outbound email & +86 staff must NOT auto-stitch');

    // 5. Medium-signal suspected-duplicate link suggestions + bidirectional dismiss + cross-store isolation
    const abSoraya = app.crmHub.service.ingestOmsEvent({
      eventId: 'ev_ab_soraya',
      eventType: 'checkout.abandoned',
      envelope: {
        storeId: 's0007',
        storeDomain: 'rovkazar.com',
        mediaBuyer: 'yang',
        order: {
          id: 's0007:chk_sor1',
          recordKind: 'abandoned',
          checkoutId: 'chk_sor1',
          orderNumber: '#CHK-S0007-201',
          orderStatus: 'abandoned',
          amount: '249.00',
          placedAt: nowIso,
          updatedAt: nowIso,
          customerIdentity: { email: 'dkalhomeschool@gmail.com', name: 'Soraya Andujar' },
        },
      },
    });
    // Cross-store customer with same first name on mango's s0010 MUST NOT leak into yang's suggestions
    app.crmHub.service.ingestOmsEvent({
      eventId: 'ev_ab_soraya_mango',
      eventType: 'checkout.abandoned',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        mediaBuyer: 'mango',
        order: {
          id: 's0010:chk_sor_m',
          recordKind: 'abandoned',
          checkoutId: 'chk_sor_m',
          orderNumber: '#CHK-S0010-201',
          orderStatus: 'abandoned',
          amount: '249.00',
          placedAt: nowIso,
          updatedAt: nowIso,
          customerIdentity: { email: 'soraya.mango@gmail.com', name: 'Soraya Mango' },
        },
      },
    });
    syncWaActivity({
      dir,
      siteId: 'yang',
      phone: '+17875851807',
      chatId: '17875851807@c.us',
      name: 'Soraya',
      side: 'in',
      preview: 'Hi I tried paying $249.00',
      fullText: 'Hi I tried paying $249.00 just now',
      occurredAt: nowIso,
    });
    const waSorayaId = app.crmHub.db.prepare(`SELECT customer_id FROM crm_customer_identities WHERE kind = 'phone' AND normalized_value = '+17875851807'`).get()?.customer_id;
    assert.ok(waSorayaId, 'Soraya WA customer must exist in crm.db');
    assert.notEqual(app.crmHub.service.resolveCluster(waSorayaId).rootId, abSoraya.customerId, 'name + dollar amount alone should NOT auto-stitch silently');

    const sugRes = await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(waSorayaId)}/link-suggestions`, {
      headers: { Cookie: yangCookie },
    });
    assert.equal(sugRes.status, 200);
    const sugJson = await sugRes.json();
    assert.equal(sugJson.ok, true);
    assert.equal(sugJson.items.length, 1, 'must suggest only same-store Soraya Andujar and exclude mango cross-store Soraya');
    assert.equal(sugJson.items[0].candidateId, abSoraya.customerId);
    assert.equal(sugJson.items[0].tier, 'A');

    // Dismissing suggestion suppresses it bidirectionally
    const disRes = await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(waSorayaId)}/link-suggestions/dismiss`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: yangCookie },
      body: JSON.stringify({ candidateId: abSoraya.customerId }),
    });
    assert.equal(disRes.status, 200);
    const sugAfter = await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(waSorayaId)}/link-suggestions`, {
      headers: { Cookie: yangCookie },
    })).json();
    assert.equal(sugAfter.items.length, 0, 'dismissed candidate must stay hidden');
    const sugRev = await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(abSoraya.customerId)}/link-suggestions`, {
      headers: { Cookie: yangCookie },
    })).json();
    assert.equal(sugRev.items.length, 0, 'dismissed pair must also stay hidden in reverse direction');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Order fulfillment poster same-origin proxy: HMAC GET signing, RAM caching, cross-tenant 403, PII forced maskPrivacy=1 & SSRF guard', async () => {
  const dir = makeTempDir('wa-poster-proxy-');
  const HQ_SECRET = 'poster-hq-test-secret-0123456789';
  const FAKE_JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  const hqRequests = [];
  let imageFetchCount = 0;
  let forceBadImageUrl = false;

  const hqServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/wp-json/scrm-bridge/v1/orders/poster') {
      const check = verifyHmacRequest({
        method: 'GET',
        url: req.url,
        headers: req.headers,
        secret: HQ_SECRET,
      });
      if (!check.ok) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'SIGNATURE_MISMATCH' }));
        return;
      }
      const orderNo = u.searchParams.get('orderNo') || '';
      const langParam = u.searchParams.get('lang') || 'auto';
      const resolvedLang = langParam === 'auto' ? (orderNo.startsWith('PR') ? 'es' : 'en') : langParam;
      const maskPrivacy = u.searchParams.get('maskPrivacy') === '1';
      const fresh = u.searchParams.get('fresh') === '1';
      hqRequests.push({ orderNo, lang: langParam, maskPrivacy, fresh });

      const base = `http://127.0.0.1:${hqServer.address().port}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        cacheHit: !fresh,
        renderMs: fresh ? 620 : 18,
        orderNo: orderNo || 'PR20261212948',
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        lang: resolvedLang,
        langSource: langParam === 'auto' ? 'order_prefix_pr' : 'explicit',
        maskPrivacy,
        width: 1740,
        height: 4184,
        sizeBytes: FAKE_JPG.length,
        mimeType: 'image/jpeg',
        filename: `VialCove_${orderNo || 'PR20261212948'}_${resolvedLang.toUpperCase()}.jpg`,
        imageUrl: forceBadImageUrl
          ? 'https://evil.example.com/steal.jpg'
          : `${base}/wp-json/scrm-bridge/v1/orders/poster/file?token=tok_demo_${resolvedLang}`,
        expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        trackingNumber: '386628257247',
        trackingState: 'in_transit',
        photoCounts: { supplier: 2, forwarder: 1 },
        recentOrders: [
          { orderNo: 'PR20261212948', storeId: 's0010', status: 'completed', isPaid: true, total: '221.90 USD', createdAt: '2026-12-12T04:53:31.000Z' },
          { orderNo: 'US20261201111', storeId: 's0010', status: 'completed', isPaid: true, total: '194.00 USD', createdAt: '2026-12-01T04:53:31.000Z' },
        ],
      }));
      return;
    }
    if (u.pathname === '/wp-json/scrm-bridge/v1/orders/poster/file') {
      imageFetchCount += 1;
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': FAKE_JPG.length });
      res.end(FAKE_JPG);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => hqServer.listen(0, '127.0.0.1', r));
  hqServer.unref();
  const hqUrl = `http://127.0.0.1:${hqServer.address().port}`;

  let app = null;
  try {
    app = await startTestScrmServer(dir, { omsBaseUrl: hqUrl, omsSecret: HQ_SECRET });
    const mangoCookie = await app.login('mango');
    const lijunCookie = await app.login('lijun');
    const adminCookie = await app.login('admin');

    const nowIso = new Date().toISOString();
    const ordRes = app.crmHub.service.ingestOmsEvent({
      eventId: 'ev_poster_ord_1',
      eventType: 'order.paid',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        order: {
          id: 's0010:wc_poster_948',
          recordKind: 'order',
          orderNumber: 'PR20261212948',
          orderStatus: 'paid',
          fulfillmentStatus: 'in_transit',
          amount: '221.90',
          placedAt: nowIso,
          paidAt: nowIso,
          updatedAt: nowIso,
          customerIdentity: { phone: '+19392878467', email: 'wilmer@example.com', name: 'Wilmer Crespo' },
        },
      },
    });
    assert.ok(ordRes.customerId);

    // 0) Disable default-ON PII masking first so we test unmasked mode cleanly before re-enabling PII mask lock
    const piiOff = await fetch(`${app.baseUrl}/api/crm/pii/policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ piiMaskingEnabled: false }),
    });
    assert.equal(piiOff.status, 200);

    // 1) Valid request by omsOrderId returns same-origin proxy URL (never leaks raw HQ imageUrl)
    const p1 = await fetch(`${app.baseUrl}/api/crm/orders/poster?omsOrderId=${encodeURIComponent('s0010:wc_poster_948')}&lang=auto`, {
      headers: { Cookie: mangoCookie },
    });
    assert.equal(p1.status, 200);
    const j1 = await p1.json();
    assert.equal(j1.ok, true);
    assert.equal(j1.customerId, ordRes.customerId);
    assert.equal(j1.orderNo, 'PR20261212948');
    assert.equal(j1.lang, 'es');
    assert.equal(j1.maskPrivacy, false);
    assert.equal(j1.maskPrivacyLocked, false);
    assert.equal(j1.imageUrl, undefined, 'must never expose raw external HQ imageUrl to browser');
    assert.ok(j1.imageProxyUrl.startsWith('/api/crm/orders/poster/image?token='));
    assert.equal(j1.photoCounts.supplier, 2);
    assert.equal(j1.recentOrders.length, 2);

    // 1b) Brand-new unmirrored HQ order queried with orderNo + phone succeeds for owning agent (e.g. toggling maskPrivacy=1)
    //     while bare orderNo without customerId or phone remains 403 for non-supervisors!
    const pUnmirroredBare = await fetch(`${app.baseUrl}/api/crm/orders/poster?orderNo=${encodeURIComponent('PR20261228999')}&storeId=s0010&maskPrivacy=1`, {
      headers: { Cookie: mangoCookie },
    });
    assert.equal(pUnmirroredBare.status, 403);
    const pUnmirroredPhone = await fetch(`${app.baseUrl}/api/crm/orders/poster?orderNo=${encodeURIComponent('PR20261228999')}&storeId=s0010&phone=${encodeURIComponent('+19392878467')}&maskPrivacy=1`, {
      headers: { Cookie: mangoCookie },
    });
    assert.equal(pUnmirroredPhone.status, 200);
    const jUnmirroredPhone = await pUnmirroredPhone.json();
    assert.equal(jUnmirroredPhone.customerId, ordRes.customerId);
    assert.equal(jUnmirroredPhone.maskPrivacy, true);
    assert.equal(hqRequests.at(-1).maskPrivacy, true);
    const pUnmirroredCross = await fetch(`${app.baseUrl}/api/crm/orders/poster?orderNo=${encodeURIComponent('PR20261228999')}&storeId=s0010&phone=${encodeURIComponent('+19392878467')}&maskPrivacy=1`, {
      headers: { Cookie: lijunCookie },
    });
    assert.equal(pUnmirroredCross.status, 403);

    // 2) Streaming image proxy hits HQ once and serves 2nd request from RAM cache
    const img1 = await fetch(`${app.baseUrl}${j1.imageProxyUrl}`, { headers: { Cookie: mangoCookie } });
    assert.equal(img1.status, 200);
    assert.equal(img1.headers.get('content-type'), 'image/jpeg');
    assert.ok(String(img1.headers.get('content-disposition') || '').includes('inline;'));
    const bytes1 = Buffer.from(await img1.arrayBuffer());
    assert.deepEqual(bytes1, FAKE_JPG);
    assert.equal(imageFetchCount, 1);

    const img2 = await fetch(`${app.baseUrl}${j1.downloadUrl}`, { headers: { Cookie: mangoCookie } });
    assert.equal(img2.status, 200);
    assert.ok(String(img2.headers.get('content-disposition') || '').includes('attachment;'));
    assert.equal(imageFetchCount, 1, 'second fetch (download/attach) must reuse RAM-cached buffer');

    // 3) Cross-tenant agent (lijun) cannot query mango's order OR fetch mango's posterToken image
    const crossMeta = await fetch(`${app.baseUrl}/api/crm/orders/poster?omsOrderId=${encodeURIComponent('s0010:wc_poster_948')}`, {
      headers: { Cookie: lijunCookie },
    });
    assert.equal(crossMeta.status, 403);
    const crossImg = await fetch(`${app.baseUrl}${j1.imageProxyUrl}`, { headers: { Cookie: lijunCookie } });
    assert.equal(crossImg.status, 403);

    // 4) Manual order rejected cleanly with 400
    const manualRes = await fetch(`${app.baseUrl}/api/crm/orders/poster?omsOrderId=manual_abc123`, {
      headers: { Cookie: mangoCookie },
    });
    assert.equal(manualRes.status, 400);

    // 5) PII masking ON forces maskPrivacy=1 to HQ even when agent passes maskPrivacy=0!
    const piiOn = await fetch(`${app.baseUrl}/api/crm/pii/policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ piiMaskingEnabled: true }),
    });
    assert.equal(piiOn.status, 200);
    const pMasked = await fetch(`${app.baseUrl}/api/crm/orders/poster?customerId=${encodeURIComponent(ordRes.customerId)}&maskPrivacy=0&fresh=1`, {
      headers: { Cookie: mangoCookie },
    });
    assert.equal(pMasked.status, 200);
    const jMasked = await pMasked.json();
    assert.equal(jMasked.maskPrivacy, true);
    assert.equal(jMasked.maskPrivacyLocked, true);
    assert.equal(hqRequests.at(-1).maskPrivacy, true, 'HQ request MUST force maskPrivacy=1 when PII masking is enabled');
    assert.equal(hqRequests.at(-1).fresh, true);

    // 6) SSRF check: untrusted external imageUrl from upstream is rejected with 502
    forceBadImageUrl = true;
    const pBad = await fetch(`${app.baseUrl}/api/crm/orders/poster?omsOrderId=${encodeURIComponent('s0010:wc_poster_948')}`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(pBad.status, 502);
    const jBad = await pBad.json();
    assert.equal(jBad.code, 'POSTER_UNTRUSTED_URL');
  } finally {
    if (app) await app.close();
    hqServer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('32. Tier audit regression: excluded_phones_accounts honored with { db }, v2_lead_* upgrades to B, and listCustomers exceeds 1000 rows', async () => {
  const dir = makeTempDir('wa-crm-tier-audit-');
  const app = await startTestScrmServer(dir);
  const { loadExcludedPhoneSet, clearExcludedPhoneCache } = require('./crm-hub-shared.cjs');
  try {
    const nowIso = new Date().toISOString();
    // 1) excluded_phones_accounts persisted in crm_sync_state MUST be honored when { db } is passed (even with 0 site-*.db files)
    app.crmHub.db.prepare(`
      INSERT INTO crm_sync_state(key, value, updated_at)
      VALUES ('excluded_phones_accounts', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(JSON.stringify(['+15733380758']), nowIso);
    clearExcludedPhoneCache(dir);
    const excluded = loadExcludedPhoneSet(dir, { db: app.crmHub.db });
    assert.equal(excluded.has('+15733380758'), true, 'loadExcludedPhoneSet({ db }) must read excluded_phones_accounts');

    // Insert a legacy D-tier row with that staff phone -> listCustomers must filter it out!
    const staffCust = app.crmHub.service.resolveOrUpsertCustomer({
      phone: '+15733380758',
      name: 'Staff Account',
      siteIdForWa: 'guanghui',
      nowIso,
    });
    const adminUser = { id: 'admin', username: 'admin', role: 'admin', site: 'master' };
    const listAfterStaff = app.crmHub.service.listCustomers({}, adminUser);
    assert.equal(
      listAfterStaff.items.some((it) => it.id === staffCust.customerId),
      false,
      'staff OpenWA phone in excluded_phones_accounts must be excluded from listCustomers()'
    );

    // 2) v2_lead_checkout_blur with 0 cart items MUST upgrade D -> B (organic)
    const v2Lead = app.crmHub.service.ingestStorefrontEvent({
      eventId: 'ev_v2_lead_blur_1',
      eventType: 'customer.identified',
      envelope: {
        storeId: 'v2',
        storeDomain: 'v2.vialcovepeptides.com',
        occurredAt: nowIso,
        customer: {
          email: 'v2.lead.only@example.com',
          name: 'V2 Lead Only',
          tags: ['v2_lead_checkout_blur'],
          cartItems: [],
          viewedProducts: [],
          dwellSeconds: 15,
          updatedAt: nowIso,
        },
      },
    });
    const v2Row = app.crmHub.db.prepare(`SELECT tier, customer_status FROM crm_customers WHERE id = ?`).get(v2Lead.customerId);
    assert.equal(v2Row.tier, 'B', 'v2_lead_* tag with empty cart must upgrade to B tier');
    assert.equal(v2Row.customer_status, 'organic');

    // 3) Structured firstName / lastName / aliasName returned consistently in listCustomers, getCustomer360 & compact summary
    const namedCust = app.crmHub.service.resolveOrUpsertCustomer({
      phone: '+19399691308',
      email: 'paco.test@example.com',
      name: 'Francisco Carballo',
      firstName: 'Francisco',
      lastName: 'Carballo',
      siteIdForWa: 'mango',
      nowIso,
    });
    const mangoUser = { id: 'mango', username: 'mango', role: 'agent', site: 'mango' };
    app.crmHub.service.updateCustomerProfile(namedCust.customerId, { aliasName: 'Paco Duran' }, mangoUser);
    const listHit = app.crmHub.service.listCustomers({}, mangoUser).items.find((it) => it.id === namedCust.customerId);
    assert.equal(listHit?.name, 'Paco Duran');
    assert.equal(listHit?.aliasName, 'Paco Duran');
    assert.equal(listHit?.firstName, 'Francisco');
    assert.equal(listHit?.lastName, 'Carballo');
    const detailHit = app.crmHub.service.getCustomer360(namedCust.customerId, mangoUser);
    assert.equal(detailHit?.firstName, 'Francisco');
    assert.equal(detailHit?.lastName, 'Carballo');
    assert.equal(detailHit?.myProfile?.aliasName, 'Paco Duran');

    // 4) Order pricing breakdown & rich item fields persist across tracking-only updates and surface on getCustomer360
    const tOrd1 = new Date(Date.now() - 30_000).toISOString();
    const tOrd2 = new Date().toISOString();
    const pricedOrd = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_priced_ord_1',
      eventType: 'hq.order.upserted',
      envelope: {
        order: {
          id: 's0010:wc_priced_12116',
          storeId: 's0010',
          storeDomain: 'dalhoben.com',
          orderNumber: 'US20261212629',
          orderStatus: 'paid',
          fulfillmentStatus: 'label_created',
          amount: '312.90',
          currency: 'USD',
          placedAt: tOrd1,
          paidAt: tOrd1,
          updatedAt: tOrd1,
          customerIdentity: { phone: '+19399691308', email: 'paco.test@example.com', name: 'Francisco Carballo' },
          items: [
            { spu: '11265', sku: 'BB30', productName: 'BPC-157 + TB-500', spec: '30mg*10vials', title: 'BPC-157 + TB-500 - 30mg*10vials', qty: 1, unitPrice: '279.00', lineTotal: '279.00', imageUrl: 'https://dalhoben.com/img/bb30.jpg', isGift: false },
            { spu: '11423', sku: 'BA10', productName: 'Bacteriostatic Water 0.9%', spec: '10ml*10vials', title: 'Bacteriostatic Water 0.9% - 10ml*10vials', qty: 1, unitPrice: '0.00', lineTotal: '0.00', isGift: true, giftLabel: '满赠赠品' },
          ],
          pricing: {
            subtotal: '279.00',
            shippingFee: '19.00',
            shippingMethod: 'Standard Tracked Air · FedEx (5-7 Business Days)',
            protectionFee: '14.90',
            protectionLabel: 'Shipping & Customs Protection',
            tax: '0.00',
          },
        },
      },
    });
    assert.equal(pricedOrd.ok, true);
    // Subsequent tracking-only update omitting pricing & items must NOT erase stored pricing or rich items
    const trackOnly = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_priced_ord_2',
      eventType: 'hq.tracking.updated',
      envelope: {
        order: {
          id: 's0010:wc_priced_12116',
          storeId: 's0010',
          storeDomain: 'dalhoben.com',
          orderNumber: 'US20261212629',
          orderStatus: 'paid',
          fulfillmentStatus: 'in_transit',
          amount: '312.90',
          currency: 'USD',
          updatedAt: tOrd2,
          customerIdentity: { phone: '+19399691308', email: 'paco.test@example.com', name: 'Francisco Carballo' },
          items: [],
          shipments: [{ carrier: 'FedEx', trackingNumber: '386628253366', status: 'in_transit' }],
        },
      },
    });
    assert.equal(trackOnly.ok, true);
    const detailAfter = app.crmHub.service.getCustomer360(pricedOrd.customerId, mangoUser);
    const ordHit = detailAfter.orders.find((o) => o.orderNumber === 'US20261212629');
    assert.ok(ordHit);
    assert.equal(ordHit.items.length, 2, 'rich items must survive tracking-only update');
    assert.equal(ordHit.items[0].spu, '11265');
    assert.equal(ordHit.items[0].unitPrice, '279.00');
    assert.equal(ordHit.pricing.subtotal, '279.00');
    assert.equal(ordHit.pricing.shippingFee, '19.00');
    assert.equal(ordHit.pricing.protectionFee, '14.90');
    assert.equal(ordHit.pricing.tax, '0.00');
  } finally {
    if (app) await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('33. Phase 2 Storefront read-only catalog snapshot: HMAC GET sync, ETag 304, 503 degraded cache, hq.catalog.updated webhook, storeOverrides & tech 403', async () => {
  const dir = makeTempDir('wa-crm-catalog-');
  const hqSecret = 'catalog-hq-test-secret';
  let hqMode = 'v1'; // 'v1' | 'v2' | 'down'
  const hqCalls = [];

  let hqUrl = '';
  let imgFetchCount = 0;
  // Valid 1x1 blue PNG
  const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

  const makePayload = (ver, priceBb30) => ({
    ok: true,
    snapshotVersion: ver,
    generatedAt: new Date().toISOString(),
    currency: 'USD',
    items: [
      {
        spu: '11265',
        sku: 'BB30',
        shortCode: 'BB30',
        productName: 'BPC-157 + TB-500',
        spec: '30mg*10vials',
        displayTitle: 'BPC-157 + TB-500 - 30mg*10vials',
        category: 'Recovery',
        imageUrl: `${hqUrl}/wp-content/uploads/bb30.png`,
        unitPrice: priceBb30,
        compareAtPrice: '319.00',
        status: 'active',
        stockStatus: 'in_stock',
        aliases: ['BPC', 'TB500', 'BB30'],
        sortOrder: 10,
      },
      {
        spu: '11423',
        sku: 'BA10',
        shortCode: 'BA10',
        productName: 'Bacteriostatic Water 0.9%',
        spec: '10ml*10vials',
        displayTitle: 'Bacteriostatic Water 0.9% - 10ml*10vials',
        category: 'Supplies',
        imageUrl: `${hqUrl}/wp-content/uploads/ba10.png`,
        unitPrice: '39.00',
        status: 'active',
        stockStatus: 'out_of_stock',
        aliases: ['BAC', 'BA10'],
        sortOrder: 20,
      },
    ],
    shippingRules: [
      {
        id: 'us_std',
        region: 'US',
        carrier: 'FedEx',
        label: 'Standard Tracked Air · FedEx (5–7 Business Days)',
        freeThreshold: 380,
        tiers: [
          { minSubtotal: 0, maxSubtotal: 99.99, fee: 49 },
          { minSubtotal: 100, maxSubtotal: 219.99, fee: 39 },
          { minSubtotal: 220, maxSubtotal: 379.99, fee: 19 },
          { minSubtotal: 380, maxSubtotal: null, fee: 0 },
        ],
      },
      {
        id: 'pr_island',
        region: 'PR',
        carrier: 'FedEx',
        label: 'Island Priority Air · FedEx (4–6 Business Days)',
        freeThreshold: 285,
        tiers: [
          { minSubtotal: 0, maxSubtotal: 99.99, fee: 55 },
          { minSubtotal: 100, maxSubtotal: 184.99, fee: 45 },
          { minSubtotal: 185, maxSubtotal: 284.99, fee: 22 },
          { minSubtotal: 285, maxSubtotal: null, fee: 0 },
        ],
      },
    ],
    protectionRule: {
      enabled: true,
      label: 'Shipping & Customs Protection',
      mode: 'tiered',
      tiers: [
        { minSubtotal: 0, maxSubtotal: 159.99, fee: 9.9 },
        { minSubtotal: 160, maxSubtotal: 319.99, fee: 14.9 },
        { minSubtotal: 320, maxSubtotal: 599.99, fee: 19.9 },
        { minSubtotal: 600, maxSubtotal: null, fee: 24.9 },
      ],
    },
    giftRules: [
      { id: 'us_g1', region: 'US', minSubtotal: 220, giftSku: 'BA10', giftName: 'Bacteriostatic Water 0.9%', giftQty: 1 },
      { id: 'pr_g1', region: 'PR', minSubtotal: 185, giftSku: 'BA10', giftName: 'Bacteriostatic Water 0.9%', giftQty: 1 },
    ],
    couponPresets: [
      { code: 'ADDON5', type: 'fixed', value: 5, minSubtotal: 0, label: '$5 off add-on' },
      { code: 'VIPFIRST10', type: 'fixed', value: 10, minSubtotal: 75, label: '$10 off $75+' },
      { code: 'WELCOME5', type: 'percent', value: 5, minSubtotal: 0, label: '5% off' },
    ],
    storeOverrides: {
      v2: {
        storeDomain: 'v2.vialcovepeptides.com',
        shippingRules: [
          { id: 'v2_us', region: 'US', carrier: 'UPS', label: 'V2 Direct UPS', freeThreshold: 300, tiers: [{ minSubtotal: 0, maxSubtotal: 299.99, fee: 25 }, { minSubtotal: 300, maxSubtotal: null, fee: 0 }] },
        ],
      },
    },
  });

  const hqServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname.startsWith('/wp-content/uploads/') && u.pathname.endsWith('.png')) {
      imgFetchCount += 1;
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': TINY_PNG.length });
      res.end(TINY_PNG);
      return;
    }
    const auth = verifyHmacRequest({
      method: req.method,
      url: req.url,
      headers: req.headers,
      rawBody: '',
      secret: hqSecret,
    });
    hqCalls.push({
      path: u.pathname,
      ifNoneMatch: req.headers['if-none-match'] || '',
      authOk: auth.ok,
      mode: hqMode,
    });
    if (!auth.ok) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: auth.error }));
      return;
    }
    if (u.pathname !== '/wp-json/scrm-bridge/v1/catalog/snapshot') {
      res.writeHead(404);
      res.end();
      return;
    }
    if (hqMode === 'down') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'hq_maintenance' }));
      return;
    }
    const ver = hqMode === 'v2' ? 'cat_20261217_v2' : 'cat_20261217_v1';
    const etag = `W/"${ver}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag });
      res.end();
      return;
    }
    const payload = makePayload(ver, hqMode === 'v2' ? '289.00' : '279.00');
    res.writeHead(200, { 'Content-Type': 'application/json', ETag: etag });
    res.end(JSON.stringify(payload));
  });
  await new Promise((r) => hqServer.listen(0, '127.0.0.1', r));
  hqServer.unref();
  hqUrl = `http://127.0.0.1:${hqServer.address().port}`;

  let app = null;
  try {
    app = await startTestScrmServer(dir, { omsBaseUrl: hqUrl, omsSecret: hqSecret });
    const mangoCookie = await app.login('mango');
    const adminCookie = await app.login('admin');
    const techCookie = await app.login('techops');

    // 1) tech role strictly gets 403 on both snapshot GET and sync POST
    const techGet = await fetch(`${app.baseUrl}/api/crm/catalog/snapshot`, { headers: { Cookie: techCookie } });
    assert.equal(techGet.status, 403);
    const techPost = await fetch(`${app.baseUrl}/api/crm/catalog/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: techCookie },
      body: JSON.stringify({ force: true }),
    });
    assert.equal(techPost.status, 403);

    // 2) First GET /api/crm/catalog/snapshot lazy-syncs from HQ with valid HMAC GET signature
    const snap1Res = await fetch(`${app.baseUrl}/api/crm/catalog/snapshot`, { headers: { Cookie: mangoCookie } });
    assert.equal(snap1Res.status, 200);
    const snap1 = await snap1Res.json();
    assert.equal(snap1.ok, true);
    assert.equal(snap1.available, true);
    assert.equal(snap1.snapshotVersion, 'cat_20261217_v1');
    assert.equal(snap1.itemCount, 2);
    assert.equal(snap1.items[0].sku, 'BB30');
    assert.equal(snap1.items[0].unitPrice, '279.00');
    assert.equal(snap1.shippingRules.length, 2);
    assert.equal(snap1.protectionRule.tiers.length, 4);
    assert.equal(snap1.giftRules.length, 2);
    assert.equal(snap1.couponPresets.length, 3);
    assert.equal(hqCalls.length, 1);
    assert.equal(hqCalls[0].authOk, true);

    // 3) ?storeId=v2 merges storeOverrides.v2 shippingRules cleanly
    const snapV2StoreRes = await fetch(`${app.baseUrl}/api/crm/catalog/snapshot?storeId=v2`, { headers: { Cookie: mangoCookie } });
    assert.equal(snapV2StoreRes.status, 200);
    const snapV2Store = await snapV2StoreRes.json();
    assert.equal(snapV2Store.shippingRules.length, 1);
    assert.equal(snapV2Store.shippingRules[0].id, 'v2_us');
    assert.equal(hqCalls.length, 1, 'cached read must not hit HQ again');

    // 4) Non-forced sync sends If-None-Match ETag and honors HTTP 304 without rewriting items
    const sync304 = await app.crmHub.service.syncCatalogSnapshotFromHq({ force: false, trigger: 'poll' });
    assert.equal(sync304.ok, true);
    assert.equal(sync304.unchanged, true);
    assert.equal(hqCalls.at(-1).ifNoneMatch, 'W/"cat_20261217_v1"');

    // 5) HQ outage (503) during manual POST /api/crm/catalog/sync preserves cached snapshot cleanly (degraded=true)
    hqMode = 'down';
    const downRes = await fetch(`${app.baseUrl}/api/crm/catalog/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ force: true }),
    });
    assert.equal(downRes.status, 200);
    const downBody = await downRes.json();
    assert.equal(downBody.degraded, true);
    assert.equal(downBody.available, true);
    assert.equal(downBody.itemCount, 2, 'cached items must remain intact on HQ 503');
    assert.equal(downBody.items[0].unitPrice, '279.00');
    assert.ok(String(downBody.lastError || downBody.error || '').includes('503'));

    // 6) HQ recovers with v2 -> signed hq.catalog.updated webhook triggers background refresh to v2
    hqMode = 'v2';
    const webhookBody = JSON.stringify({
      eventId: 'ev_cat_upd_v2_1',
      eventType: 'hq.catalog.updated',
      snapshotVersion: 'cat_20261217_v2',
    });
    const whHeaders = signPostHeaders(hqSecret, webhookBody, 'ev_cat_upd_v2_1');
    const whRes = await fetch(`${app.baseUrl}/api/hq-sync/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...whHeaders },
      body: webhookBody,
    });
    assert.equal(whRes.status, 200);
    const whJson = await whRes.json();
    assert.equal(whJson.ok, true);
    assert.equal(whJson.triggerCatalogSync, true);

    // Wait briefly for the non-blocking webhook refresh to persist v2
    let updatedSnap = null;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const r = await fetch(`${app.baseUrl}/api/crm/catalog/snapshot`, { headers: { Cookie: mangoCookie } });
      const j = await r.json();
      if (j.snapshotVersion === 'cat_20261217_v2') {
        updatedSnap = j;
        break;
      }
    }
    assert.ok(updatedSnap, 'hq.catalog.updated webhook must refresh snapshot to cat_20261217_v2');
    assert.equal(updatedSnap.items[0].unitPrice, '289.00');
    assert.equal(updatedSnap.lastError, '');

    // 7) Same-origin catalog image proxy: rewrites external imageUrl -> /api/crm/catalog/image?k=<16hex>,
    //    serves PNG bytes with disk cache, blocks unknown keys (404 SSRF-proof) and tech role (403)
    const imgUrl = updatedSnap.items[0].imageUrl;
    assert.match(imgUrl, /^\/api\/crm\/catalog\/image\?k=[a-f0-9]{16}$/);
    const imgTech = await fetch(`${app.baseUrl}${imgUrl}`, { headers: { Cookie: techCookie } });
    assert.equal(imgTech.status, 403);
    const imgUnknown = await fetch(`${app.baseUrl}/api/crm/catalog/image?k=0000000000000000`, { headers: { Cookie: mangoCookie } });
    assert.equal(imgUnknown.status, 404);
    const imgRes1 = await fetch(`${app.baseUrl}${imgUrl}`, { headers: { Cookie: mangoCookie } });
    assert.equal(imgRes1.status, 200);
    assert.equal(imgRes1.headers.get('content-type'), 'image/png');
    const bytes1 = Buffer.from(await imgRes1.arrayBuffer());
    assert.deepEqual(bytes1, TINY_PNG);
    assert.equal(imgFetchCount, 1);
    const imgRes2 = await fetch(`${app.baseUrl}${imgUrl}`, { headers: { Cookie: mangoCookie } });
    assert.equal(imgRes2.status, 200);
    assert.equal(imgFetchCount, 1, 'second image fetch must hit disk cache with zero upstream request');

    // 8) getCustomer360 also rewrites order items[].imageUrl to same-origin proxy
    const ordImgRes = app.crmHub.service.ingestOmsEvent({
      eventId: 'ev_cat_img_ord_1',
      eventType: 'hq.order.upserted',
      envelope: {
        order: {
          id: 's0010:wc_img_test_1',
          storeId: 's0010',
          storeDomain: 'dalhoben.com',
          orderNumber: 'PR20261208745',
          orderStatus: 'paid',
          fulfillmentStatus: 'delivered',
          amount: '279.00',
          placedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          customerIdentity: { phone: '+17875551999', name: 'Hector Image Test' },
          items: [
            { sku: 'BB30', spu: '11265', title: 'BPC-157 + TB-500', qty: 1, unitPrice: '279.00', imageUrl: `${hqUrl}/wp-content/uploads/bb30.png` },
          ],
        },
      },
    });
    const detail360 = app.crmHub.service.getCustomer360(ordImgRes.customerId, { id: 'admin', username: 'admin', role: 'admin', site: null });
    assert.match(detail360.orders[0].items[0].imageUrl, /^\/api\/crm\/catalog\/image\?k=[a-f0-9]{16}$/);
  } finally {
    if (app) await app.close();
    hqServer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('34. First-contact initiation engine: CTWA ad, storefront, organic referral, agent outreach, noise shield, immutability, migration safety & backfill', async () => {
  const dir = makeTempDir('wa-crm-init-');
  const { syncWaActivity, loadCrmGradeOverlay, applyCrmGradeOverlay } = require('./crm-hub-sync-bridge.cjs');
  const { runInitiationBackfill } = require('./backfill-initiation.cjs');
  let app = null;
  try {
    app = await startTestScrmServer(dir);
    const mangoCookie = await app.login('mango');
    const adminCookie = await app.login('admin');
    const t0 = '2026-12-17T10:00:00.000Z';
    const t1 = '2026-12-17T10:01:00.000Z';

    // 1) Live CTWA Ad inbound -> customer / ctwa_ad, greetingEligible=true, immutable on later replies
    syncWaActivity({
      dir,
      siteId: 'mango',
      chatId: '17875550101@c.us',
      name: 'Ad Buyer',
      side: 'in',
      preview: 'What is the minimum order quantity?',
      fullText: 'What is the minimum order quantity?',
      adReferral: { platform: 'facebook', sourceId: 'ad_123', headline: 'Peptide Direct' },
      isLive: true,
      occurredAt: t0,
    });
    // Later agent reply must NOT flip initiation
    syncWaActivity({
      dir,
      siteId: 'mango',
      chatId: '17875550101@c.us',
      side: 'out',
      preview: 'Hi there!',
      fullText: 'Hi there!',
      actorName: 'Jessica',
      isLive: true,
      occurredAt: t1,
    });
    // Later migration / second site contact must NOT re-mark greetingEligible
    syncWaActivity({
      dir,
      siteId: 'yang',
      chatId: '17875550101@c.us',
      side: 'in',
      preview: 'Found your new number!',
      fullText: 'Found your new number!',
      isLive: true,
      occurredAt: '2026-12-17T11:00:00.000Z',
    });

    // 2) Live Storefront inbound (customer already had storefront footprint before messaging)
    app.crmHub.service.ingestStorefrontEvent({
      eventId: 'ev_init_sf_prior_1',
      eventType: 'customer.identified',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        occurredAt: '2026-12-17T09:50:00.000Z',
        customer: {
          phone: '+17875550102',
          email: 'sf.buyer@example.com',
          name: 'Store Buyer',
          cartItems: [{ sku: 'TR30', title: 'Tirzepatide 30mg', qty: 1 }],
          updatedAt: '2026-12-17T09:50:00.000Z',
        },
      },
    });
    syncWaActivity({
      dir,
      siteId: 'mango',
      chatId: '17875550102@c.us',
      name: 'Store Buyer',
      side: 'in',
      preview: 'Hi, I have a question about shipping',
      fullText: 'Hi, I have a question about shipping',
      isLive: true,
      occurredAt: t0,
    });

    // 3) Live Storefront inbound via explicit order text (even without prior DB record)
    syncWaActivity({
      dir,
      siteId: 'mango',
      chatId: '17875550103@c.us',
      name: 'Order Inquiry',
      side: 'in',
      preview: 'Hola equipo de Sarnovea, consulto por mi Pedido #PR20261213696',
      fullText: 'Hola equipo de Sarnovea, consulto por mi Pedido #PR20261213696',
      isLive: true,
      occurredAt: t0,
    });

    // 4) Live Organic / Friend Referral inbound -> customer / direct_referral, greetingEligible=true
    syncWaActivity({
      dir,
      siteId: 'mango',
      chatId: '17875550104@c.us',
      name: 'Friend Referral',
      side: 'in',
      preview: 'Hi, my friend gave me your number for peptides',
      fullText: 'Hi, my friend gave me your number for peptides',
      isLive: true,
      occurredAt: t0,
    });

    // 5) Live Agent Outreach first -> agent / agent_outreach, greetingEligible=false even after customer replies
    syncWaActivity({
      dir,
      siteId: 'mango',
      chatId: '17875550105@c.us',
      side: 'out',
      preview: 'Hi! Saw your cart on VialCove',
      fullText: 'Hi! Saw your cart on VialCove',
      actorName: 'Jessica',
      isLive: true,
      occurredAt: t0,
    });
    syncWaActivity({
      dir,
      siteId: 'mango',
      chatId: '17875550105@c.us',
      name: 'Outreach Reply',
      side: 'in',
      preview: 'Oh thanks for reaching out!',
      fullText: 'Oh thanks for reaching out!',
      isLive: true,
      occurredAt: t1,
    });

    // 6) System OTP & Chinese B2B spam -> system_noise, greetingEligible=false
    syncWaActivity({
      dir,
      siteId: 'mango',
      chatId: '17875550106@c.us',
      side: 'in',
      preview: '04349 是你的 Facebook 验证码',
      fullText: '04349 是你的 Facebook 验证码',
      isLive: true,
      occurredAt: t0,
    });
    syncWaActivity({
      dir,
      siteId: 'mango',
      chatId: '17875550107@c.us',
      side: 'in',
      preview: '你好 你在找什么收款渠道 条纹 还是p p',
      fullText: '你好 你在找什么收款渠道 条纹 还是p p',
      isLive: true,
      occurredAt: t0,
    });

    // 7) Verify API filters & getCustomer360 & overlay
    const allRes = await fetch(`${app.baseUrl}/api/crm/customers`, { headers: { Cookie: adminCookie } });
    assert.equal(allRes.status, 200);
    const allItems = (await allRes.json()).items;
    const byPhone = (p) => allItems.find((x) => x.primaryPhone === p);

    assert.equal(byPhone('+17875550101')?.initiation?.channel, 'ctwa_ad');
    assert.equal(byPhone('+17875550101')?.initiation?.initiatedBy, 'customer');
    assert.equal(byPhone('+17875550101')?.initiation?.greetingEligible, true);

    assert.equal(byPhone('+17875550102')?.initiation?.channel, 'storefront_wa');
    assert.equal(byPhone('+17875550102')?.initiation?.greetingEligible, true);

    assert.equal(byPhone('+17875550103')?.initiation?.channel, 'storefront_wa');
    assert.equal(byPhone('+17875550103')?.initiation?.greetingEligible, true);

    assert.equal(byPhone('+17875550104')?.initiation?.channel, 'direct_referral');
    assert.equal(byPhone('+17875550104')?.initiation?.greetingEligible, true);

    assert.equal(byPhone('+17875550105')?.initiation?.channel, 'agent_outreach');
    assert.equal(byPhone('+17875550105')?.initiation?.initiatedBy, 'agent');
    assert.equal(byPhone('+17875550105')?.initiation?.greetingEligible, false);

    assert.equal(byPhone('+17875550106')?.initiation?.channel, 'system_noise');
    assert.equal(byPhone('+17875550106')?.initiation?.greetingEligible, false);
    assert.equal(byPhone('+17875550107')?.initiation?.channel, 'system_noise');
    assert.equal(byPhone('+17875550107')?.initiation?.greetingEligible, false);

    // Filter ?initiatedBy=customer must return ONLY the 4 real customer-initiated contacts (excluding agent & noise!)
    const custOnlyRes = await fetch(`${app.baseUrl}/api/crm/customers?initiatedBy=customer`, { headers: { Cookie: mangoCookie } });
    const custOnly = (await custOnlyRes.json()).items;
    assert.equal(custOnly.length, 4);
    assert.ok(custOnly.every((x) => x.initiation?.initiatedBy === 'customer'));

    // Filter ?initiationChannel=ctwa_ad returns ONLY the CTWA ad contact
    const adOnlyRes = await fetch(`${app.baseUrl}/api/crm/customers?initiationChannel=ctwa_ad`, { headers: { Cookie: mangoCookie } });
    const adOnly = (await adOnlyRes.json()).items;
    assert.equal(adOnly.length, 1);
    assert.equal(adOnly[0].id, byPhone('+17875550101').id);
    assert.equal(adOnly[0].initiation?.channel, 'ctwa_ad');

    // Verify yang's second-site touchpoint on +17875550101 is NOT marked greetingEligible (migrated/returning customer)
    const yangTp = app.crmHub.db.prepare(`
      SELECT initiation_detail_json FROM crm_wa_touchpoints WHERE site_id = 'yang' AND wa_chat_id = '17875550101@c.us'
    `).get();
    assert.equal(JSON.parse(yangTp.initiation_detail_json).isFirstTouchEver, false);

    // Verify overlay attaches _crmInitiation to subsite customer objects
    const overlay = loadCrmGradeOverlay(dir);
    const localList = [{ id: 'loc1', phone: '+17875550101', waChat: '17875550101@c.us' }];
    applyCrmGradeOverlay(localList, overlay, 'mango');
    assert.equal(localList[0]._crmInitiation?.channel, 'ctwa_ad');
    assert.equal(localList[0]._crmInitiation?.shortLabel, '主动 · 广告');

    // 8) Historical backfill: normal historical chat gets classified with greetingEligible=0; >=200 msgs -> unknown_history
    const histCust1 = app.crmHub.service.resolveOrUpsertCustomer({ phone: '+17875550201', name: 'Hist Lead', siteIdForWa: 'mango' });
    const histCust2 = app.crmHub.service.resolveOrUpsertCustomer({ phone: '+17875550202', name: 'Long Old Chat', siteIdForWa: 'mango' });
    const longMsgs = Array.from({ length: 205 }, (_, i) => ({ side: i % 2 === 0 ? 'in' : 'out', text: `msg ${i}`, at: Date.parse('2026-10-01T00:00:00Z') + i * 60000 }));
    const bfStats = runInitiationBackfill({
      db: app.crmHub.db,
      dir,
      apply: true,
      records: [
        {
          siteId: 'mango',
          localId: 'h1',
          customer: { id: 'h1', phone: '+17875550201', name: 'Hist Lead' },
          messages: [
            { type: 'handoff', text: 'migrated', at: Date.parse('2026-11-10T00:00:00Z') },
            { side: 'in', text: 'Hello, saw your products!', at: Date.parse('2026-11-01T00:00:00Z') },
            { side: 'out', text: 'Welcome!', at: Date.parse('2026-11-01T00:05:00Z') },
          ],
        },
        {
          siteId: 'mango',
          localId: 'h2',
          customer: { id: 'h2', phone: '+17875550202', name: 'Long Old Chat' },
          messages: longMsgs,
        },
      ],
    });
    assert.equal(bfStats.byChannel.direct_referral, 1);
    assert.equal(bfStats.byChannel.unknown_history, 1);
    const h1Row = app.crmHub.db.prepare(`SELECT initiated_by, initiation_channel, greeting_eligible, initiation_locked FROM crm_customers WHERE id = ?`).get(histCust1.customerId);
    assert.equal(h1Row.initiated_by, 'customer');
    assert.equal(h1Row.initiation_channel, 'direct_referral');
    assert.equal(h1Row.greeting_eligible, 0, 'historical backfill MUST NEVER set greeting_eligible=1');
    assert.equal(h1Row.initiation_locked, 1);
    const h2Row = app.crmHub.db.prepare(`SELECT initiated_by, initiation_channel, greeting_eligible FROM crm_customers WHERE id = ?`).get(histCust2.customerId);
    assert.equal(h2Row.initiated_by, 'unknown_history');
    assert.equal(h2Row.initiation_channel, 'unknown_history');
    assert.equal(h2Row.greeting_eligible, 0);
  } finally {
    if (app) await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('35. Logistics exception/expired instant bell + desktop notifications, secondary return-to-shipper escalation, RBAC & delivery auto-resolve', async () => {
  const dir = makeTempDir('scrm-log-ntf-');
  let app = null;
  try {
    app = await startTestScrmServer(dir);
    app.crmHub.service.setUserBoundStoreIds('guanghui', ['s0008']);
    app.crmHub.service.setUserBoundStoreIds('mango', ['s0010']);

    const ghCookie = await app.login('guanghui');
    const mangoCookie = await app.login('mango');
    const adminCookie = await app.login('admin');

    const t0 = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
    const t1 = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    const t2 = new Date(Date.now() - 1 * 3600 * 1000).toISOString();
    const t3 = new Date().toISOString();

    // 1) Initial paid order in_transit -> creates S-tier upgrade notification, 0 logistics alerts
    const r0 = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_log_ntf_0',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0008',
        storeDomain: 'lumornea.com',
        occurredAt: t0,
        order: {
          id: 's0008:wc_12113',
          externalOrderId: 'wc_12113',
          orderNumber: 'US20261207676',
          orderStatus: 'paid',
          fulfillmentStatus: 'in_transit',
          amount: '564.90',
          currency: 'USD',
          placedAt: t0,
          paidAt: t0,
          updatedAt: t0,
          customerIdentity: { name: 'Robert Smythe', email: 'robert.smythe@example.com', phone: '+19285551234' },
          shipments: [{ trackingNumber: '386395316157', carrier: 'FedEx', status: 'in_transit', lastEventText: 'Arrived at FedEx hub', lastEventAt: t0 }],
        },
      },
      nowIso: t0,
    });
    assert.equal(r0.ok, true);
    assert.equal((r0.logisticsNotifications || []).length, 0);

    // 2) First entry into exception (customs clearance delay) -> directed notification to guanghui ONLY (0 to mango)
    const r1 = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_log_ntf_1',
      eventType: 'hq.tracking.updated',
      envelope: {
        storeId: 's0008',
        storeDomain: 'lumornea.com',
        occurredAt: t1,
        order: {
          id: 's0008:wc_12113',
          externalOrderId: 'wc_12113',
          orderNumber: 'US20261207676',
          orderStatus: 'paid',
          fulfillmentStatus: 'exception',
          amount: '564.90',
          currency: 'USD',
          updatedAt: t1,
          customerIdentity: { name: 'Robert Smythe', email: 'robert.smythe@example.com', phone: '+19285551234' },
          shipments: [{
            trackingNumber: '386395316157',
            carrier: 'FedEx',
            status: 'exception',
            lastEventText: 'Clearance delay - Import, Description provided is insufficient to classify commodity.',
            lastEventAt: t1,
          }],
        },
      },
      nowIso: t1,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.logisticsNotifications.length, 1);
    assert.equal(r1.logisticsNotifications[0].notification.kind, 'logistics_exception');
    assert.equal(r1.logisticsNotifications[0].notification.targetOwner, 'guanghui');
    assert.match(r1.logisticsNotifications[0].notification.title, /海关查验\/扣留.*US20261207676/);

    // Duplicate customs push must NOT create a 2nd notification
    const r1Dup = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_log_ntf_1_dup',
      eventType: 'hq.tracking.updated',
      envelope: {
        storeId: 's0008',
        storeDomain: 'lumornea.com',
        occurredAt: t1,
        order: {
          id: 's0008:wc_12113',
          externalOrderId: 'wc_12113',
          orderNumber: 'US20261207676',
          orderStatus: 'paid',
          fulfillmentStatus: 'exception',
          amount: '564.90',
          currency: 'USD',
          updatedAt: t1,
          customerIdentity: { name: 'Robert Smythe', email: 'robert.smythe@example.com', phone: '+19285551234' },
          shipments: [{
            trackingNumber: '386395316157',
            carrier: 'FedEx',
            status: 'exception',
            lastEventText: 'Clearance delay - Import, Description provided is insufficient to classify commodity.',
            lastEventAt: t1,
          }],
        },
      },
      nowIso: t1,
    });
    assert.equal((r1Dup.logisticsNotifications || []).length, 0);

    // 3) Secondary escalation while already in exception: customs -> Returning package to shipper (+ return tracking number)
    const r2 = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_log_ntf_2',
      eventType: 'hq.tracking.updated',
      envelope: {
        storeId: 's0008',
        storeDomain: 'lumornea.com',
        occurredAt: t2,
        order: {
          id: 's0008:wc_12113',
          externalOrderId: 'wc_12113',
          orderNumber: 'US20261207676',
          orderStatus: 'paid',
          fulfillmentStatus: 'exception',
          amount: '564.90',
          currency: 'USD',
          updatedAt: t2,
          customerIdentity: { name: 'Robert Smythe', email: 'robert.smythe@example.com', phone: '+19285551234' },
          shipments: [{
            trackingNumber: '386395316157',
            carrier: 'FedEx',
            status: 'exception',
            lastEventText: 'Returning package to shipper, Return tracking number 547698865706',
            lastEventAt: t2,
            events: [{ time: t2, location: 'ANCHORAGE, AK, US', description: 'Returning package to shipper, Return tracking number 547698865706', stage: 'Returning' }],
          }],
        },
      },
      nowIso: t2,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.logisticsNotifications.length, 1, 'escalation to Returning must fire a new alert notification');
    const escNtf = r2.logisticsNotifications[0].notification;
    assert.equal(escNtf.kind, 'logistics_exception');
    assert.equal(escNtf.payload.isEscalation, true);
    assert.equal(escNtf.payload.severityKey, 'returning');
    assert.equal(escNtf.payload.returnTrackingNumber, '547698865706');
    assert.match(escNtf.title, /物流异常升级：退回发件人途中 · US20261207676/);
    assert.match(escNtf.detail, /547698865706/);

    // Repeated Returning push must NOT duplicate
    const r2Dup = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_log_ntf_2_dup',
      eventType: 'hq.tracking.updated',
      envelope: {
        storeId: 's0008',
        storeDomain: 'lumornea.com',
        occurredAt: t2,
        order: {
          id: 's0008:wc_12113',
          externalOrderId: 'wc_12113',
          orderNumber: 'US20261207676',
          orderStatus: 'paid',
          fulfillmentStatus: 'exception',
          amount: '564.90',
          currency: 'USD',
          updatedAt: t2,
          customerIdentity: { name: 'Robert Smythe', email: 'robert.smythe@example.com', phone: '+19285551234' },
          shipments: [{
            trackingNumber: '386395316157',
            carrier: 'FedEx',
            status: 'exception',
            lastEventText: 'Returning package to shipper, Return tracking number 547698865706',
            lastEventAt: t2,
          }],
        },
      },
      nowIso: t2,
    });
    assert.equal((r2Dup.logisticsNotifications || []).length, 0);

    // RBAC check via HTTP: guanghui & admin see both logistics_exception notifications; mango sees 0!
    const ghNtfs = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: ghCookie } })).json();
    const ghLogNtfs = ghNtfs.items.filter((n) => n.kind === 'logistics_exception');
    assert.equal(ghLogNtfs.length, 2);
    const mangoNtfs = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(mangoNtfs.items.filter((n) => n.kind === 'logistics_exception').length, 0, 'other store agent must not receive s0008 logistics alert');
    const adminNtfs = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: adminCookie } })).json();
    assert.equal(adminNtfs.items.filter((n) => n.kind === 'logistics_exception').length, 2);

    // Historical backfill must NEVER fire logistics notifications
    const rHist = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_log_ntf_hist',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0008',
        storeDomain: 'lumornea.com',
        isHistoricalBackfill: true,
        occurredAt: t2,
        order: {
          id: 's0008:wc_99999',
          externalOrderId: 'wc_99999',
          orderNumber: 'US20261200001',
          orderStatus: 'paid',
          fulfillmentStatus: 'exception',
          amount: '120.00',
          currency: 'USD',
          updatedAt: t2,
          customerIdentity: { name: 'Hist Buyer', email: 'hist.buyer@example.com' },
          shipments: [{ trackingNumber: '999999999999', carrier: 'FedEx', status: 'exception', lastEventText: 'Returning package to shipper', lastEventAt: t2 }],
        },
      },
      nowIso: t2,
    });
    assert.equal((rHist.logisticsNotifications || []).length, 0);

    // 4) Delivered auto-resolves open logistics_exception todo AND pending logistics_exception notifications
    const r3 = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_log_ntf_3',
      eventType: 'hq.tracking.updated',
      envelope: {
        storeId: 's0008',
        storeDomain: 'lumornea.com',
        occurredAt: t3,
        order: {
          id: 's0008:wc_12113',
          externalOrderId: 'wc_12113',
          orderNumber: 'US20261207676',
          orderStatus: 'paid',
          fulfillmentStatus: 'delivered',
          amount: '564.90',
          currency: 'USD',
          deliveredAt: t3,
          updatedAt: t3,
          customerIdentity: { name: 'Robert Smythe', email: 'robert.smythe@example.com', phone: '+19285551234' },
          shipments: [{ trackingNumber: '386395316157', carrier: 'FedEx', status: 'delivered', lastEventText: 'Delivered', lastEventAt: t3 }],
        },
      },
      nowIso: t3,
    });
    assert.equal(r3.ok, true);
    assert.equal((r3.logisticsResolvedNotifications || []).length, 2);
    assert.equal((r3.logisticsNotifications || []).length, 1);
    assert.equal(r3.logisticsNotifications[0].notification.kind, 'logistics_delivered');
    assert.equal(r3.logisticsNotifications[0].notification.targetOwner, 'guanghui');
    const ghAfterDeliv = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: ghCookie } })).json();
    assert.equal(ghAfterDeliv.items.filter((n) => n.kind === 'logistics_exception').length, 0);
    assert.equal(ghAfterDeliv.items.filter((n) => n.kind === 'logistics_delivered').length, 1);
  } finally {
    if (app) await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('36. first_visited_at MIN alignment, outdated backfill, epoch-0 guard, last_visited_at MAX & silent historical backfill', async () => {
  const dir = makeTempDir('scrm-visit-min-');
  let app = null;
  try {
    app = await startTestScrmServer(dir);
    const adminCookie = await app.login('admin');

    const tAnon = '2026-12-02T05:41:06.000Z';
    const tLead = '2026-12-02T05:45:23.000Z';
    const tLater = '2026-12-10T10:00:00.000Z';
    const tRevisit = '2026-12-23T15:37:40.000Z';

    // 1) Initial identified push records identified capture timestamp (4m17s after anonymous click)
    const r1 = app.crmHub.service.ingestStorefrontEvent({
      eventId: 'evt_visit_min_1',
      eventType: 'customer.identified',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        occurredAt: tRevisit,
        customer: {
          storeId: 's0010',
          storeDomain: 'dalhoben.com',
          email: 'joshua.visit@example.com',
          phone: '+14325554408',
          name: 'Joshua Visit',
          mediaBuyer: 'mangguo',
          firstVisitedAt: tLead,
          lastVisitedAt: tRevisit,
          cartItems: [{ title: 'RT5', qty: 1, unitPrice: '120.00' }],
          updatedAt: tRevisit,
        },
      },
      nowIso: tRevisit,
    });
    assert.equal(r1.ok, true);
    const cid = r1.customerId;
    const fp1 = app.crmHub.db.prepare(`SELECT first_visited_at, last_visited_at FROM crm_customer_fingerprints WHERE customer_id = ? AND store_domain = 'dalhoben.com'`).get(cid);
    assert.equal(fp1.first_visited_at, tLead);
    assert.equal(fp1.last_visited_at, tRevisit);
    const tlCount1 = app.crmHub.db.prepare(`SELECT COUNT(*) AS n FROM crm_timeline_events WHERE customer_id = ? AND category = 'profile'`).get(cid).n;
    assert.equal(tlCount1, 1);

    // 2) Later revisit carrying a LATER firstVisitedAt or bogus epoch-0 must NOT move first_visited_at forward or poison with 1970
    const tRevisit2 = '2026-12-23T16:00:00.000Z';
    const r2 = app.crmHub.service.ingestStorefrontEvent({
      eventId: 'evt_visit_min_2',
      eventType: 'customer.revisited',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        occurredAt: tRevisit2,
        customer: {
          storeId: 's0010',
          storeDomain: 'dalhoben.com',
          email: 'joshua.visit@example.com',
          firstVisitedAt: '1970-01-01T00:00:00.000Z',
          lastVisitedAt: tLater, // older than tRevisit -> must not regress last_visited_at!
          updatedAt: tRevisit2,
        },
      },
      nowIso: tRevisit2,
    });
    assert.equal(r2.ok, true);
    const fp2 = app.crmHub.db.prepare(`SELECT first_visited_at, last_visited_at FROM crm_customer_fingerprints WHERE customer_id = ? AND store_domain = 'dalhoben.com'`).get(cid);
    assert.equal(fp2.first_visited_at, tLead, 'epoch-0 must be rejected');
    assert.equal(fp2.last_visited_at, tRevisit, 'older lastVisitedAt must not regress newer last_visited_at');

    // 3) Outdated historical backfill (updatedAt < existing) carrying earlier anonymous touchpoint STILL backfills first_visited_at silently
    const r3 = app.crmHub.service.ingestStorefrontEvent({
      eventId: 'evt_visit_min_3',
      eventType: 'customer.identified',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        occurredAt: tLead,
        isHistoricalBackfill: true,
        customer: {
          storeId: 's0010',
          storeDomain: 'dalhoben.com',
          email: 'joshua.visit@example.com',
          firstVisitedAt: tAnon,
          lastVisitedAt: tLead,
          cartItems: [], // must NOT overwrite existing cart
          updatedAt: tLead,
        },
      },
      nowIso: '2026-12-24T01:00:00.000Z',
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.ignoredOutdated, true);
    assert.equal(r3.backfilledFirstVisitedAt, true);
    const fp3 = app.crmHub.db.prepare(`SELECT first_visited_at, last_visited_at, cart_items_json FROM crm_customer_fingerprints WHERE customer_id = ? AND store_domain = 'dalhoben.com'`).get(cid);
    assert.equal(fp3.first_visited_at, tAnon, 'earlier anonymous landing time must backfill first_visited_at');
    assert.equal(fp3.last_visited_at, tRevisit, 'last_visited_at must remain preserved');
    assert.equal(JSON.parse(fp3.cart_items_json).length, 1, 'existing cart must remain untouched on outdated backfill');

    // 4) Fresh-updatedAt historical backfill (isHistoricalBackfill: true) updates MIN first_visited_at with 0 timeline spam
    const tEvenEarlier = '2026-12-01T22:00:00.000Z';
    const tNowBackfill = '2026-12-24T02:00:00.000Z';
    const tlBefore4 = app.crmHub.db.prepare(`SELECT COUNT(*) AS n FROM crm_timeline_events WHERE customer_id = ?`).get(cid).n;
    const r4 = app.crmHub.service.ingestStorefrontEvent({
      eventId: 'evt_visit_min_4',
      eventType: 'customer.identified',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        occurredAt: tNowBackfill,
        isHistoricalBackfill: true,
        customer: {
          storeId: 's0010',
          storeDomain: 'dalhoben.com',
          email: 'joshua.visit@example.com',
          firstVisitedAt: tEvenEarlier,
          lastVisitedAt: tLead,
          updatedAt: tNowBackfill,
        },
      },
      nowIso: tNowBackfill,
    });
    assert.equal(r4.ok, true);
    assert.equal(r4.throttledNotify, true);
    const tlAfter4 = app.crmHub.db.prepare(`SELECT COUNT(*) AS n FROM crm_timeline_events WHERE customer_id = ?`).get(cid).n;
    assert.equal(tlAfter4, tlBefore4, 'isHistoricalBackfill=true must not write noisy timeline rows');

    const listRes = await (await fetch(`${app.baseUrl}/api/crm/customers`, { headers: { Cookie: adminCookie } })).json();
    const item = listRes.items.find((x) => x.id === cid);
    assert.ok(item);
    assert.equal(item.firstVisitedAt, tEvenEarlier);
    assert.equal(item.lastVisitedAt, tRevisit);
  } finally {
    if (app) await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('37. Cross-key canonical order_number dedup prevents V2/WC shadow duplicates, amount wipe, status regression & repeat S notifications', async () => {
  const dir = makeTempDir('scrm-ord-dedup-');
  let app = null;
  try {
    app = await startTestScrmServer(dir);
    app.crmHub.service.setUserBoundStoreIds('mango', ['s0010']);
    app.crmHub.service.setUserBoundStoreIds('guanghui', ['s0007']);
    const mangoCookie = await app.login('mango');
    const yangCookie = await app.login('guanghui');
    const t0 = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const t1 = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const t2 = new Date(Date.now() - 5 * 60 * 1000).toISOString();

    // 1) Original Flagship V2 order arrives under real store s0010:vc2_10030
    const r1 = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_dedup_1',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        occurredAt: t0,
        order: {
          id: 's0010:vc2_10030',
          externalOrderId: 'vc2_10030',
          orderNumber: 'US20261222509',
          orderStatus: 'paid',
          fulfillmentStatus: 'label_created',
          amount: '403.90',
          currency: 'USD',
          mediaBuyer: 'mangguo',
          placedAt: t0,
          paidAt: t0,
          updatedAt: t0,
          customerIdentity: { name: 'Victoria Rhegness', phone: '+12055220849', email: 'vrhegness23@gmail.com' },
          items: [{ spu: '11225', sku: 'AU100', title: 'AHK-Cu 100mg', imageUrl: 'https://www.dalhoben.com/img.png', qty: 1, unitPrice: '403.90', lineTotal: '403.90' }],
          pricing: { subtotal: '403.90', shippingFee: '0.00' },
          shipments: [{ trackingNumber: '1ZA6D4570407127966', carrier: 'UPS', status: 'label_created', lastEventText: 'Label Created', lastEventAt: t0 }],
        },
      },
      nowIso: t0,
    });
    assert.equal(r1.ok, true);
    const cid = r1.customerId;
    const ntfBefore = app.crmHub.db.prepare(`SELECT COUNT(*) AS n FROM crm_notifications WHERE customer_id = ?`).get(cid).n;
    assert.equal(ntfBefore, 1, 'initial paid order creates 1 S notification');

    // 2) Same order arrives 2 days later under v2:vc2_10030 (generic v2 mirror) carrying newer in_transit tracking
    const r2 = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_dedup_2',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 'v2',
        storeDomain: 'v2.vialcovepeptides.com',
        occurredAt: t1,
        order: {
          id: 'v2:vc2_10030',
          externalOrderId: 'vc2_10030',
          orderNumber: 'US20261222509',
          orderStatus: 'paid',
          fulfillmentStatus: 'in_transit',
          amount: '403.90',
          currency: 'USD',
          mediaBuyer: 'digua',
          placedAt: t0,
          paidAt: t0,
          updatedAt: t1,
          customerIdentity: { name: 'Victoria Rhegness', phone: '+12055220849', email: 'vrhegness23@gmail.com' },
          shipments: [{ trackingNumber: '1ZA6D4570407127966', carrier: 'UPS', status: 'in_transit', lastEventText: 'Departed Hong Kong facility', lastEventAt: t1 }],
        },
      },
      nowIso: t1,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.mergedByOrderNumber, true);
    assert.equal(r2.omsOrderId, 's0010:vc2_10030');

    // 3) Same order arrives under virtual WC shadow s0010:wc_900210030 with $0.00, empty pricing, stripped items & STALE label_created + NEWER updatedAt!
    const r3 = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_dedup_3',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        occurredAt: t2,
        order: {
          id: 's0010:wc_900210030',
          externalOrderId: 'wc_900210030',
          orderNumber: 'US20261222509',
          orderStatus: 'paid',
          fulfillmentStatus: 'label_created',
          amount: '0.00',
          currency: 'USD',
          mediaBuyer: 'mangguo',
          placedAt: t0,
          paidAt: t0,
          updatedAt: t2,
          customerIdentity: { name: 'Victoria Rhegness', phone: '+12055220849', email: 'vrhegness23@gmail.com' },
          items: [{ sku: 'AU100', title: 'AHK-Cu 100mg', qty: 1 }],
          shipments: [{ trackingNumber: '1ZA6D4570407127966', carrier: 'UPS', status: 'label_created', lastEventText: 'Label Created', lastEventAt: t0 }],
        },
      },
      nowIso: t2,
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.mergedByOrderNumber, true);
    assert.equal(r3.omsOrderId, 's0010:vc2_10030');

    // Assert: ONLY 1 row in scrm_orders_mirror, s0010 ownership preserved, $403.90 preserved, in_transit preserved, rich items/pricing preserved, 0 extra S notifications or timeline spam!
    const rows = app.crmHub.db.prepare(`SELECT * FROM scrm_orders_mirror WHERE order_number_key = 'US20261222509'`).all();
    assert.equal(rows.length, 1, 'must collapse all 3 keys into 1 authoritative order row');
    assert.equal(rows[0].store_id, 's0010');
    assert.equal(rows[0].media_buyer, 'mangguo');
    assert.equal(rows[0].amount, '403.90');
    assert.equal(rows[0].fulfillment_status, 'in_transit', 'stale shadow label_created must not regress in_transit');
    assert.equal(JSON.parse(rows[0].shipments_json)[0].status, 'in_transit');
    assert.equal(JSON.parse(rows[0].items_json)[0].spu, '11225', 'rich SPU/image items must not be overwritten by stripped shadow');
    assert.equal(JSON.parse(rows[0].pricing_json).subtotal, '403.90');
    const ntfAfter = app.crmHub.db.prepare(`SELECT COUNT(*) AS n FROM crm_notifications WHERE customer_id = ?`).get(cid).n;
    assert.equal(ntfAfter, 1, 'cross-key shadow updates must NOT re-emit S notifications');
    const orderTls = app.crmHub.db.prepare(`SELECT COUNT(*) AS n FROM crm_timeline_events WHERE customer_id = ? AND category = 'order'`).get(cid).n;
    assert.equal(orderTls, 1, 'cross-key shadow updates must NOT emit duplicate 新订单 timeline rows');
    const v2Tp = app.crmHub.db.prepare(`SELECT COUNT(*) AS n FROM crm_store_touchpoints WHERE customer_id = ? AND store_id = 'v2'`).get(cid).n;
    assert.equal(v2Tp, 0, 'generic v2 shadow must not pollute customer store touchpoints');

    // 4) Cancelled s0001 shell followed by real paid s0007 order for US20261217516 -> promotes cleanly to s0007 (yang)
    app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_dedup_4a',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0001',
        storeDomain: 'vialcovepeptides.com',
        occurredAt: t0,
        order: {
          id: 's0001:wc_12153',
          externalOrderId: 'wc_12153',
          orderNumber: 'US20261217516',
          orderStatus: 'cancelled',
          fulfillmentStatus: 'unfulfilled',
          amount: '0.00',
          placedAt: t0,
          updatedAt: t0,
          customerIdentity: { name: 'Yang Buyer', email: 'yangbuyer@example.com' },
        },
      },
      nowIso: t0,
    });
    const r4b = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_dedup_4b',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0007',
        storeDomain: 'rovkazar.com',
        occurredAt: t1,
        order: {
          id: 's0007:wc_12176',
          externalOrderId: 'wc_12176',
          orderNumber: 'US20261217516',
          orderStatus: 'paid',
          fulfillmentStatus: 'delivered',
          amount: '414.40',
          mediaBuyer: 'yang',
          placedAt: t0,
          paidAt: t0,
          updatedAt: t1,
          customerIdentity: { name: 'Yang Buyer', email: 'yangbuyer@example.com' },
        },
      },
      nowIso: t1,
    });
    assert.equal(r4b.mergedByOrderNumber, true);
    const yRows = app.crmHub.db.prepare(`SELECT * FROM scrm_orders_mirror WHERE order_number_key = 'US20261217516'`).all();
    assert.equal(yRows.length, 1);
    assert.equal(yRows[0].store_id, 's0007');
    assert.equal(yRows[0].order_status, 'paid');
    assert.equal(yRows[0].fulfillment_status, 'delivered');
    assert.equal(yRows[0].amount, '414.40');
    const yangList = await (await fetch(`${app.baseUrl}/api/crm/customers`, { headers: { Cookie: yangCookie } })).json();
    const yCust = yangList.items.find((x) => x.id === r4b.customerId);
    assert.ok(yCust && yCust.paidCount === 1 && yCust.totalSpent === '414.40');

    // 5) Mango customer list shows exact $403.90 (1 order, NOT 3x)
    const mangoList = await (await fetch(`${app.baseUrl}/api/crm/customers`, { headers: { Cookie: mangoCookie } })).json();
    const vCust = mangoList.items.find((x) => x.id === cid);
    assert.ok(vCust && vCust.paidCount === 1 && vCust.totalSpent === '403.90');
  } finally {
    if (app) await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('38. Per-parcel first-delivery directed notifications across all stores: split parcels (1/2 -> 2/2), cross-key dedup, backfill/stale silence, live refresh, RBAC & PII masking', async () => {
  const dir = makeTempDir('scrm-deliv-ntf-');
  let app = null;
  let mockTrackingServer = null;
  try {
    // Local mock HQ tracking server for refreshOrderTracking live-delivery test
    const mockHttp = require('node:http');
    let trackingStatus = 'delivered';
    mockTrackingServer = mockHttp.createServer((req, res) => {
      if (req.url.startsWith('/wp-json/scrm-bridge/v1/tracking')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          shipment: {
            trackingNumber: 'LIVE99887766',
            carrier: 'USPS',
            status: trackingStatus,
            lastEventText: 'Delivered, In/At Mailbox, SAN JUAN PR',
            lastEventAt: new Date().toISOString(),
            events: [{ time: new Date().toISOString(), location: 'SAN JUAN, PR', description: 'Delivered, In/At Mailbox' }],
          },
        }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise((r) => mockTrackingServer.listen(0, '127.0.0.1', r));
    const hqUrl = `http://127.0.0.1:${mockTrackingServer.address().port}`;

    app = await startTestScrmServer(dir, { omsBaseUrl: hqUrl, omsSecret: 'test-deliv-secret' });
    app.crmHub.service.setUserBoundStoreIds('guanghui', ['s0008']);
    app.crmHub.service.setUserBoundStoreIds('mango', ['s0010']);

    const ghCookie = await app.login('guanghui');
    const mangoCookie = await app.login('mango');
    const adminCookie = await app.login('admin');
    const techCookie = await app.login('techops');

    const t0 = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
    const t1 = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    const t2 = new Date(Date.now() - 1 * 3600 * 1000).toISOString();
    const stale20d = new Date(Date.now() - 20 * 24 * 3600 * 1000).toISOString();

    // 1) Multi-parcel order (2 parcels) starts in_transit -> 0 delivery notifications
    const r0 = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_deliv_0',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0008',
        storeDomain: 'lumornea.com',
        occurredAt: t0,
        order: {
          id: 's0008:wc_30101',
          orderNumber: 'US20261224101',
          orderStatus: 'paid',
          fulfillmentStatus: 'in_transit',
          amount: '320.00',
          currency: 'USD',
          placedAt: t0,
          paidAt: t0,
          updatedAt: t0,
          customerIdentity: { name: 'Elena Morales', email: 'elena.morales@example.com', phone: '+17875558899' },
          shipments: [
            { trackingNumber: 'FX-AAA-001', carrier: 'FedEx', status: 'in_transit', lastEventText: 'In transit', lastEventAt: t0 },
            { trackingNumber: 'FX-BBB-002', carrier: 'FedEx', status: 'in_transit', lastEventText: 'In transit', lastEventAt: t0 },
          ],
        },
      },
      nowIso: t0,
    });
    assert.equal(r0.ok, true);
    assert.equal((r0.logisticsNotifications || []).length, 0);

    // 2) Parcel 1 delivers while Parcel 2 is still in_transit -> fires ONE partial delivery notification (1/2) to guanghui, ZERO todos added
    const todosBefore = app.crmHub.db.prepare(`SELECT COUNT(*) AS n FROM crm_todos WHERE customer_id = ?`).get(r0.customerId).n;
    const r1 = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_deliv_1',
      eventType: 'hq.tracking.updated',
      envelope: {
        storeId: 's0008',
        storeDomain: 'lumornea.com',
        occurredAt: t1,
        order: {
          id: 's0008:wc_30101',
          orderNumber: 'US20261224101',
          orderStatus: 'paid',
          fulfillmentStatus: 'in_transit',
          amount: '320.00',
          currency: 'USD',
          updatedAt: t1,
          customerIdentity: { name: 'Elena Morales', email: 'elena.morales@example.com', phone: '+17875558899' },
          shipments: [
            { trackingNumber: 'FX-AAA-001', carrier: 'FedEx', status: 'delivered', lastEventText: 'Left at front door (call +17875558899)', lastEventAt: t1 },
            { trackingNumber: 'FX-BBB-002', carrier: 'FedEx', status: 'in_transit', lastEventText: 'In transit', lastEventAt: t1 },
          ],
        },
      },
      nowIso: t1,
    });
    assert.equal(r1.ok, true);
    assert.equal((r1.logisticsNotifications || []).length, 1);
    const n1 = r1.logisticsNotifications[0].notification;
    assert.equal(n1.kind, 'logistics_delivered');
    assert.equal(n1.targetOwner, 'guanghui');
    assert.match(n1.title, /包裹已妥投（部分妥投 \(1\/2\)）· US20261224101/);
    assert.equal(n1.payload.trackingNumber, 'FX-AAA-001');
    assert.equal(n1.payload.deliveredCount, 1);
    assert.equal(n1.payload.totalParcels, 2);
    const todosAfter = app.crmHub.db.prepare(`SELECT COUNT(*) AS n FROM crm_todos WHERE customer_id = ?`).get(r0.customerId).n;
    assert.equal(todosAfter, todosBefore, 'delivery notification must NOT create extra crm_todos');

    // Duplicate push of Parcel 1 delivered -> 0 duplicate notifications
    const r1Dup = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_deliv_1_dup',
      eventType: 'hq.tracking.updated',
      envelope: {
        storeId: 's0008',
        storeDomain: 'lumornea.com',
        occurredAt: t1,
        order: {
          id: 's0008:wc_30101',
          orderNumber: 'US20261224101',
          orderStatus: 'paid',
          fulfillmentStatus: 'in_transit',
          amount: '320.00',
          currency: 'USD',
          updatedAt: t1,
          customerIdentity: { name: 'Elena Morales', email: 'elena.morales@example.com', phone: '+17875558899' },
          shipments: [
            { trackingNumber: 'FX-AAA-001', carrier: 'FedEx', status: 'delivered', lastEventText: 'Left at front door', lastEventAt: t1 },
            { trackingNumber: 'FX-BBB-002', carrier: 'FedEx', status: 'in_transit', lastEventText: 'In transit', lastEventAt: t1 },
          ],
        },
      },
      nowIso: t1,
    });
    assert.equal((r1Dup.logisticsNotifications || []).length, 0);

    // 3) Parcel 2 delivers -> fires ONLY 1 notification for Parcel 2 (2/2), does NOT re-notify Parcel 1
    const r2 = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_deliv_2',
      eventType: 'hq.tracking.updated',
      envelope: {
        storeId: 's0008',
        storeDomain: 'lumornea.com',
        occurredAt: t2,
        order: {
          id: 's0008:wc_30101',
          orderNumber: 'US20261224101',
          orderStatus: 'paid',
          fulfillmentStatus: 'delivered',
          amount: '320.00',
          currency: 'USD',
          deliveredAt: t2,
          updatedAt: t2,
          customerIdentity: { name: 'Elena Morales', email: 'elena.morales@example.com', phone: '+17875558899' },
          shipments: [
            { trackingNumber: 'FX-AAA-001', carrier: 'FedEx', status: 'delivered', lastEventText: 'Left at front door', lastEventAt: t1 },
            { trackingNumber: 'FX-BBB-002', carrier: 'FedEx', status: 'delivered', lastEventText: 'Delivered', lastEventAt: t2 },
          ],
        },
      },
      nowIso: t2,
    });
    assert.equal(r2.ok, true);
    assert.equal((r2.logisticsNotifications || []).length, 1);
    const n2 = r2.logisticsNotifications[0].notification;
    assert.equal(n2.kind, 'logistics_delivered');
    assert.match(n2.title, /包裹已妥投（全部妥投 \(2\/2\)）· US20261224101/);
    assert.equal(n2.payload.trackingNumber, 'FX-BBB-002');
    assert.equal(n2.payload.deliveredCount, 2);
    assert.equal(n2.payload.totalParcels, 2);
    // Bare 'Delivered' text is omitted rather than duplicating label
    assert.ok(!n2.detail.includes('：Delivered'), 'bare Delivered should not repeat redundantly');

    // Cross-key V2 replay of the SAME canonical order_number with both parcels delivered -> 0 duplicate notifications
    const rCrossDup = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_deliv_cross_dup',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0008',
        storeDomain: 'lumornea.com',
        occurredAt: t2,
        order: {
          id: 's0008:v2_30101',
          orderNumber: '#US20261224101',
          orderStatus: 'paid',
          fulfillmentStatus: 'delivered',
          amount: '320.00',
          currency: 'USD',
          deliveredAt: t2,
          updatedAt: t2,
          customerIdentity: { name: 'Elena Morales', email: 'elena.morales@example.com', phone: '+17875558899' },
          shipments: [
            { trackingNumber: 'FX-AAA-001', carrier: 'FedEx', status: 'delivered', lastEventAt: t1 },
            { trackingNumber: 'FX-BBB-002', carrier: 'FedEx', status: 'delivered', lastEventAt: t2 },
          ],
        },
      },
      nowIso: t2,
    });
    assert.equal((rCrossDup.logisticsNotifications || []).length, 0);

    // 4) Historical backfill & >14d stale deliveries stay silent (0 notifications)
    const rHist = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_deliv_hist',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0008',
        storeDomain: 'lumornea.com',
        isHistoricalBackfill: true,
        occurredAt: t2,
        order: {
          id: 's0008:wc_30102',
          orderNumber: 'US20261200102',
          orderStatus: 'paid',
          fulfillmentStatus: 'delivered',
          amount: '150.00',
          deliveredAt: t2,
          updatedAt: t2,
          customerIdentity: { name: 'Hist Deliv', email: 'hist.deliv@example.com' },
          shipments: [{ trackingNumber: 'HIST-001', carrier: 'USPS', status: 'delivered', lastEventAt: t2 }],
        },
      },
      nowIso: t2,
    });
    assert.equal((rHist.logisticsNotifications || []).length, 0);

    const rStale = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_deliv_stale',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0008',
        storeDomain: 'lumornea.com',
        occurredAt: stale20d,
        order: {
          id: 's0008:wc_30103',
          orderNumber: 'US20261200103',
          orderStatus: 'paid',
          fulfillmentStatus: 'delivered',
          amount: '180.00',
          deliveredAt: stale20d,
          updatedAt: stale20d,
          customerIdentity: { name: 'Stale Deliv', email: 'stale.deliv@example.com' },
          shipments: [{ trackingNumber: 'STALE-001', carrier: 'USPS', status: 'delivered', lastEventAt: stale20d }],
        },
      },
      nowIso: t2,
    });
    assert.equal((rStale.logisticsNotifications || []).length, 0);

    // 5) Storefront s0010 (mango) live refreshOrderTracking transitions in_transit -> delivered -> fires directed notification to mango ONLY
    const rMangoOrd = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_deliv_mango_0',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        occurredAt: t0,
        order: {
          id: 's0010:wc_40201',
          orderNumber: 'PR20261224201',
          orderStatus: 'paid',
          fulfillmentStatus: 'in_transit',
          amount: '210.00',
          currency: 'USD',
          placedAt: t0,
          paidAt: t0,
          updatedAt: t0,
          customerIdentity: { name: 'Carlos Vega', email: 'carlos.vega@example.com', phone: '+17875559900' },
          shipments: [{ trackingNumber: 'LIVE99887766', carrier: 'USPS', status: 'in_transit', lastEventText: 'Out for delivery', lastEventAt: t0 }],
        },
      },
      nowIso: t0,
    });
    assert.equal(rMangoOrd.ok, true);
    const refRes = await fetch(`${app.baseUrl}/api/crm/orders/${encodeURIComponent('s0010:wc_40201')}/refresh-tracking`, {
      method: 'POST',
      headers: { Cookie: mangoCookie },
    });
    assert.equal(refRes.status, 200);
    const refJson = await refRes.json();
    assert.equal(refJson.fulfillmentStatus, 'delivered');

    // 6) RBAC & PII masking verification across all roles
    assert.equal((await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: techCookie } })).status, 403);

    const ghNtfs = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: ghCookie } })).json();
    const ghDeliv = ghNtfs.items.filter((n) => n.kind === 'logistics_delivered');
    assert.equal(ghDeliv.length, 2, 'guanghui sees both split parcels of s0008 and ZERO from s0010');
    assert.ok(ghDeliv.every((n) => n.storeId === 's0008'));
    assert.ok(!JSON.stringify(ghDeliv).includes('17875558899'), 'agent delivery notification must mask phone PII');

    const mangoNtfs = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: mangoCookie } })).json();
    const mangoDeliv = mangoNtfs.items.filter((n) => n.kind === 'logistics_delivered');
    assert.equal(mangoDeliv.length, 1, 'mango sees ONLY s0010 live-refreshed delivery and ZERO from s0008');
    assert.equal(mangoDeliv[0].payload.orderNumber, 'PR20261224201');
    assert.match(mangoDeliv[0].title, /包裹已妥投 · PR20261224201/);

    const adminNtfs = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: adminCookie } })).json();
    const adminDeliv = adminNtfs.items.filter((n) => n.kind === 'logistics_delivered');
    assert.equal(adminDeliv.length, 3, 'admin/supervisor sees all 3 delivery notifications across both stores');
    assert.ok(JSON.stringify(adminDeliv).includes('+17875558899'), 'admin sees unmasked PII');
  } finally {
    if (mockTrackingServer) await new Promise((r) => mockTrackingServer.close(r));
    if (app) await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('39. Public standard SEO stores (s0001/v2) auto-follow active agents: zero stranger flood, true S-tier & orders/poster/tracking for WA & touched agents (Option A), WA-routed notifications/todos & private store 1A isolation preserved', async () => {
  const dir = makeTempDir('scrm-pub-std-');
  let app = null;
  let mockHq = null;
  try {
    const mockHttp = require('node:http');
    mockHq = mockHttp.createServer((req, res) => {
      if (req.url.startsWith('/wp-json/scrm-bridge/v1/orders/poster')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          orderNo: 'US20261224698',
          storeId: 's0001',
          storeDomain: 'vialcovepeptides.com',
          lang: 'en',
          mimeType: 'image/jpeg',
          filename: 'VialCove_US20261224698_EN.jpg',
          imageUrl: `http://127.0.0.1:${mockHq.address().port}/wp-json/scrm-bridge/v1/orders/poster/file?token=tok_pub`,
          expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise((r) => mockHq.listen(0, '127.0.0.1', r));
    const hqUrl = `http://127.0.0.1:${mockHq.address().port}`;

    app = await startTestScrmServer(dir, { omsBaseUrl: hqUrl, omsSecret: 'pub-std-secret' });
    await app.site.auth.createUser({ username: 'yang', name: '阳', role: 'agent', site: 'yang', password: 'Password123!', mustChange: false });
    app.crmHub.service.setUserBoundStoreIds('yang', ['s0007']);
    app.crmHub.service.setUserBoundStoreIds('mango', ['s0010']);

    const yangCookie = await app.login('yang');
    const mangoCookie = await app.login('mango');
    const adminCookie = await app.login('admin');

    const t0 = new Date(Date.now() - 4 * 3600 * 1000).toISOString();
    const t1 = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    const t2 = new Date(Date.now() - 1 * 3600 * 1000).toISOString();

    // 1) Uncontacted s0001 SEO stranger (0 WA, 0 other stores) -> must NOT flood yang or mango!
    const rStranger = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_pub_stranger_1',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0001',
        storeDomain: 'vialcovepeptides.com',
        occurredAt: t0,
        order: {
          id: 's0001:wc_90001',
          orderNumber: 'US20261224901',
          orderStatus: 'paid',
          fulfillmentStatus: 'in_transit',
          amount: '199.00',
          currency: 'USD',
          placedAt: t0,
          paidAt: t0,
          updatedAt: t0,
          customerIdentity: { name: 'Seo Stranger', email: 'seo.stranger@example.com', phone: '+12155550001' },
        },
      },
      nowIso: t0,
    });
    assert.equal(rStranger.ok, true);
    assert.equal((await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(rStranger.customerId)}`, { headers: { Cookie: yangCookie } })).status, 403);
    assert.equal((await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(rStranger.customerId)}`, { headers: { Cookie: mangoCookie } })).status, 403);

    // 2) Todd-like customer: WA follow-up on yang + storefront visit on mango's s0010 + 2 paid orders & 1 abandoned checkout on public s0001
    const todd = app.crmHub.service.resolveOrUpsertCustomer({
      name: 'Todd Lokey',
      phone: '+12153030797',
      email: 'lokeytodd@gmail.com',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      siteIdForWa: 'yang',
      waChatId: '12153030797@c.us',
      nowIso: t0,
    });
    app.crmHub.service.ingestStorefrontEvent({
      eventId: 'evt_pub_todd_fp_s1',
      eventType: 'customer.revisited',
      envelope: {
        storeId: 's0001',
        storeDomain: 'vialcovepeptides.com',
        occurredAt: t0,
        customer: {
          storeId: 's0001',
          storeDomain: 'vialcovepeptides.com',
          name: 'Todd Lokey',
          phone: '+12153030797',
          email: 'lokeytodd@gmail.com',
          firstVisitedAt: t0,
          lastVisitedAt: t0,
          cartItems: [{ title: 'GLP-1 Vial', qty: 1, price: '145.00' }],
          viewedProducts: [{ title: 'GLP-1 Vial' }],
        },
      },
      nowIso: t0,
    });
    // Paid order #1 on s0001 (in_transit -> later delivered)
    const rOrd1 = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_pub_todd_ord1',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0001',
        storeDomain: 'vialcovepeptides.com',
        occurredAt: t1,
        order: {
          id: 's0001:wc_12152',
          orderNumber: 'US20261217514',
          orderStatus: 'paid',
          fulfillmentStatus: 'in_transit',
          amount: '124.00',
          currency: 'USD',
          placedAt: t1,
          paidAt: t1,
          updatedAt: t1,
          customerIdentity: { name: 'Todd Lokey', phone: '+12153030797', email: 'lokeytodd@gmail.com' },
          shipments: [{ trackingNumber: 'PUB-FX-001', carrier: 'FedEx', status: 'in_transit', lastEventAt: t1 }],
        },
      },
      nowIso: t1,
    });
    assert.equal(rOrd1.ok, true);
    // Paid order #2 on s0001 + abandoned checkout on s0001 (exception todo test on order #1)
    const rOrd2 = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_pub_todd_ord2',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0001',
        storeDomain: 'vialcovepeptides.com',
        occurredAt: t2,
        order: {
          id: 's0001:wc_12174',
          orderNumber: 'US20261224698',
          orderStatus: 'paid',
          fulfillmentStatus: 'unfulfilled',
          amount: '145.00',
          currency: 'USD',
          placedAt: t2,
          paidAt: t2,
          updatedAt: t2,
          customerIdentity: { name: 'Todd Lokey', phone: '+12153030797', email: 'lokeytodd@gmail.com' },
        },
      },
      nowIso: t2,
    });
    assert.equal(rOrd2.ok, true);
    // Order #1 hits logistics exception -> todo + notification routed to yang ONLY (NOT mango, NOT digua)
    const rEx = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_pub_todd_ex',
      eventType: 'hq.tracking.updated',
      envelope: {
        storeId: 's0001',
        storeDomain: 'vialcovepeptides.com',
        occurredAt: t2,
        order: {
          id: 's0001:wc_12152',
          orderNumber: 'US20261217514',
          orderStatus: 'paid',
          fulfillmentStatus: 'exception',
          amount: '124.00',
          currency: 'USD',
          updatedAt: t2,
          customerIdentity: { name: 'Todd Lokey', phone: '+12153030797', email: 'lokeytodd@gmail.com' },
          shipments: [{ trackingNumber: 'PUB-FX-001', carrier: 'FedEx', status: 'exception', lastEventText: 'Incorrect address', lastEventAt: t2 }],
        },
      },
      nowIso: t2,
    });
    assert.equal(rEx.ok, true);
    assert.equal(rEx.logisticsNotifications.length, 1);
    assert.equal(rEx.logisticsNotifications[0].notification.targetOwner, 'yang');

    // Also add a private s0010 order for Todd -> must stay hidden from yang (private media-buyer 1A isolation preserved!)
    app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_pub_todd_s10_priv',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        occurredAt: t2,
        order: {
          id: 's0010:wc_77777',
          orderNumber: 'US20261224777',
          orderStatus: 'paid',
          fulfillmentStatus: 'unfulfilled',
          amount: '99.00',
          currency: 'USD',
          placedAt: t2,
          paidAt: t2,
          updatedAt: t2,
          customerIdentity: { name: 'Todd Lokey', phone: '+12153030797', email: 'lokeytodd@gmail.com' },
        },
      },
      nowIso: t2,
    });

    // 3) Verify yang's customer list, 360 drawer, WA lookup, poster proxy, todos, and notifications
    const yangList = await (await fetch(`${app.baseUrl}/api/crm/customers`, { headers: { Cookie: yangCookie } })).json();
    assert.equal(yangList.items.length, 1, 'yang sees ONLY Todd (NOT uncontacted s0001 stranger)');
    assert.equal(yangList.items[0].tier, 'S', 'yang sees true S-tier from s0001 paid orders');
    assert.equal(yangList.items[0].paidCount, 2, 'yang sees both s0001 paid orders, NOT mango private s0010 order');
    assert.equal(yangList.items[0].totalSpent, '269.00');

    const yang360 = await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(todd.customerId)}`, { headers: { Cookie: yangCookie } })).json();
    assert.equal(yang360.customer.tier, 'S');
    assert.equal(yang360.customer.orders.length, 2);
    assert.ok(yang360.customer.orders.every((o) => o.storeId === 's0001'), 's0010 private order remains strictly hidden from yang');
    assert.equal(yang360.customer.todos.length, 1, 'yang sees s0001 logistics exception todo for their WA customer');

    // yang can fetch fulfillment poster for s0001 order
    const yangPoster = await fetch(`${app.baseUrl}/api/crm/orders/poster?omsOrderId=${encodeURIComponent('s0001:wc_12174')}`, { headers: { Cookie: yangCookie } });
    assert.equal(yangPoster.status, 200);

    // yang receives s0001 notifications (S-tier + logistics exception) and todo in Follow-up Center
    const yangTodos = await (await fetch(`${app.baseUrl}/api/crm/todos?status=active`, { headers: { Cookie: yangCookie } })).json();
    assert.equal(yangTodos.items.filter((t) => t.storeId === 's0001').length, 1);
    const yangNtfs = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: yangCookie } })).json();
    assert.ok(yangNtfs.items.some((n) => n.storeId === 's0001' && n.kind === 'logistics_exception'));

    // 4) Verify mango (Option A): sees true S-tier & s0001 + own s0010 orders (prevents mistaking buyer for D-tier),
    //    but receives ZERO s0001 notifications and ZERO s0001 active todos (since yang is the WA follow-up agent)!
    const mangoList = await (await fetch(`${app.baseUrl}/api/crm/customers`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(mangoList.items.length, 1, 'mango sees ONLY Todd (NOT uncontacted s0001 stranger)');
    assert.equal(mangoList.items[0].tier, 'S');
    assert.equal(mangoList.items[0].paidCount, 3, 'mango sees s0001 public orders + own s0010 order');
    const mangoTodos = await (await fetch(`${app.baseUrl}/api/crm/todos?status=active`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(mangoTodos.items.filter((t) => t.storeId === 's0001').length, 0, 'mango must NOT receive s0001 todo owned by WA agent yang');
    const mangoNtfs = await (await fetch(`${app.baseUrl}/api/crm/notifications?status=pending`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(mangoNtfs.items.filter((n) => n.storeId === 's0001').length, 0, 'mango must NOT receive s0001 notifications routed to WA agent yang');

    // 5) WA Inbox grade overlay parity: yang sees Todd as S/converted from s0001, while a WA contact with ONLY private s0010 paid stays D
    const privOnly = app.crmHub.service.resolveOrUpsertCustomer({
      name: 'Private Only',
      phone: '+12155550099',
      email: 'priv.only@example.com',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      siteIdForWa: 'yang',
      waChatId: '12155550099@c.us',
      nowIso: t2,
    });
    app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_pub_priv_only_s10',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        occurredAt: t2,
        order: {
          id: 's0010:wc_77799',
          orderNumber: 'US20261224799',
          orderStatus: 'paid',
          fulfillmentStatus: 'unfulfilled',
          amount: '150.00',
          currency: 'USD',
          placedAt: t2,
          paidAt: t2,
          updatedAt: t2,
          customerIdentity: { name: 'Private Only', phone: '+12155550099', email: 'priv.only@example.com' },
        },
      },
      nowIso: t2,
    });
    const { loadCrmGradeOverlay, applyCrmGradeOverlay } = require('./crm-hub-sync-bridge.cjs');
    const overlay = loadCrmGradeOverlay(dir);
    assert.ok(overlay);
    const waChats = [
      { id: 'c_todd', phone: '+12153030797', tier: 'D', customerStatus: '' },
      { id: 'c_priv', phone: '+12155550099', tier: 'D', customerStatus: '' },
    ];
    applyCrmGradeOverlay(waChats, overlay, 'yang', { isolateCrossAgent: true });
    assert.equal(waChats[0].tier, 'S', 'WA Inbox overlay must show S-tier for yang via public s0001 paid orders');
    assert.equal(waChats[0].customerStatus, 'converted');
    assert.equal(waChats[1].tier, 'D', 'WA Inbox overlay must keep private s0010-only buyer isolated as D for yang');
    assert.ok(privOnly.customerId);

    // 6) Admin sees all 3 customers (Todd, Private Only, and uncontacted s0001 stranger)
    const adminList = await (await fetch(`${app.baseUrl}/api/crm/customers`, { headers: { Cookie: adminCookie } })).json();
    assert.equal(adminList.items.length, 3);
  } finally {
    if (mockHq) await new Promise((r) => mockHq.close(r));
    if (app) await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('40. 1A cross-store isolation gates REPURCHASE_TAG (已签收·待复购关怀) strictly on agent-scoped delivered orders', async () => {
  const dir = makeTempDir('crm-1a-repurchase-');
  const app = await startTestScrmServer(dir);
  try {
    const mango = { username: 'mango', site: 'mango', name: '芒果', role: 'agent' };
    const yang = { username: 'yang', site: 'yang', name: '杨', role: 'agent' };
    const admin = { username: 'admin', site: 'master', name: '主管', role: 'admin' };
    app.crmHub.service.setUserBoundStoreIds('yang', ['s0007']);
    const t0 = new Date(Date.now() - 86400 * 1000).toISOString();
    const t1 = new Date().toISOString();

    // 1) Chad Brown: paid + delivered on yang's s0007 (auto-tags global REPURCHASE_TAG), only abandoned on mango's s0010
    const rChad = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_40_chad_s7_deliv',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0007',
        storeDomain: 'rovkazar.com',
        mediaBuyer: 'yang',
        occurredAt: t0,
        order: {
          id: 's0007:wc_401',
          recordKind: 'order',
          orderNumber: 'US20261228401',
          orderStatus: 'paid',
          fulfillmentStatus: 'delivered',
          amount: '256.90',
          placedAt: t0,
          paidAt: t0,
          deliveredAt: t1,
          updatedAt: t1,
          customerIdentity: { phone: '+15099051006', email: 'chadbrown643@gmail.com', name: 'Chad Brown' },
        },
      },
      nowIso: t1,
    });
    app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_40_chad_s10_ab',
      eventType: 'checkout.abandoned',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        mediaBuyer: 'mangguo',
        occurredAt: t1,
        order: {
          checkoutId: 'chk_40_chad_10',
          orderNumber: '#CHK-S0010-401',
          totalAmount: '284.00',
          updatedAt: t1,
          customerIdentity: { phone: '+15099051006', email: 'chadbrown643@gmail.com', name: 'Chad Brown' },
        },
      },
      nowIso: t1,
    });

    // 2) Own Delivered Buyer: paid + delivered directly on mango's s0010
    const rOwn = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_40_own_s10_deliv',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        mediaBuyer: 'mangguo',
        occurredAt: t0,
        order: {
          id: 's0010:wc_402',
          recordKind: 'order',
          orderNumber: 'US20261228402',
          orderStatus: 'paid',
          fulfillmentStatus: 'delivered',
          amount: '199.00',
          placedAt: t0,
          paidAt: t0,
          deliveredAt: t1,
          updatedAt: t1,
          customerIdentity: { phone: '+13105550402', email: 'own.buyer@gmail.com', name: 'Own Delivered Buyer' },
        },
      },
      nowIso: t1,
    });

    const REPURCHASE_TAG = app.crmHub.service.REPURCHASE_TAG;
    assert.equal(REPURCHASE_TAG, '已签收·待复购关怀');

    // Mango (1A isolated): Chad Brown is A-tier with ZERO repurchase tag/badge; Own Buyer is S-tier WITH repurchase tag/badge
    const mgAll = app.crmHub.service.listCustomers({ limit: 50 }, mango);
    const chadMg = mgAll.items.find((x) => x.id === rChad.customerId);
    const ownMg = mgAll.items.find((x) => x.id === rOwn.customerId);
    assert.ok(chadMg && ownMg);
    assert.equal(chadMg.tier, 'A');
    assert.equal(chadMg.tags.includes(REPURCHASE_TAG), false, 'A-tier cross-store customer must NOT leak REPURCHASE_TAG');
    assert.equal((chadMg.badges || []).some((b) => b.kind === 'repurchase'), false, 'A-tier cross-store customer must NOT show repurchase badge');
    assert.equal(ownMg.tier, 'S');
    assert.equal(ownMg.tags.includes(REPURCHASE_TAG), true, 'Own delivered customer must keep REPURCHASE_TAG');
    assert.equal((ownMg.badges || []).some((b) => b.kind === 'repurchase'), true);

    const mgRep = app.crmHub.service.listCustomers({ filter: 'delivered_repurchase', limit: 50 }, mango);
    assert.equal(mgRep.items.length, 1, 'delivered_repurchase filter must ONLY return own delivered customers');
    assert.equal(mgRep.items[0].id, rOwn.customerId);

    const chadMg360 = app.crmHub.service.getCustomer360(rChad.customerId, mango);
    assert.equal(chadMg360.tier, 'A');
    assert.equal(chadMg360.tags.includes(REPURCHASE_TAG), false, '360 drawer must NOT leak REPURCHASE_TAG under 1A isolation');
    assert.equal((chadMg360.systemTags || []).includes(REPURCHASE_TAG), false);

    // Yang (s0007 owner) & Admin (global non-isolated): Chad Brown IS S-tier WITH REPURCHASE_TAG
    const yangList = app.crmHub.service.listCustomers({ limit: 50 }, yang);
    const chadYang = yangList.items.find((x) => x.id === rChad.customerId);
    assert.equal(chadYang?.tier, 'S');
    assert.equal(chadYang?.tags.includes(REPURCHASE_TAG), true);
    assert.equal((chadYang?.badges || []).some((b) => b.kind === 'repurchase'), true);

    const adminList = app.crmHub.service.listCustomers({ limit: 50 }, admin);
    const chadAdmin = adminList.items.find((x) => x.id === rChad.customerId);
    assert.equal(chadAdmin?.tier, 'S');
    assert.equal(chadAdmin?.tags.includes(REPURCHASE_TAG), true);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('41. S-tier multi-domain dedupe, real customer push name, $0 abandoned catalog estimation & agent checkout domain rewrite', async () => {
  const { resolveWaChatPushProfile } = require('./crm-hub-sync-bridge.cjs');
  const dir = makeTempDir('crm-w1-fixes-');
  const app = await startTestScrmServer(dir);
  try {
    const admin = { username: 'admin', role: 'admin', site: 'master', name: 'Admin' };
    const mango = { username: 'mango', role: 'agent', site: 'mango', name: 'Mango' };
    const guanghui = { username: 'guanghui', role: 'agent', site: 'guanghui', name: 'Guanghui' };
    app.crmHub.service.setUserBoundStoreIds('mango', ['s0010']);
    app.crmHub.service.setUserBoundStoreIds('guanghui', ['s0008', 's0009']);
    const nowIso = new Date().toISOString();

    // Seed global catalog snapshot with real prices for SKU estimation
    app.crmHub.db.prepare(`
      INSERT OR REPLACE INTO crm_catalog_snapshots(
        scope_key, snapshot_version, etag, currency, source, item_count, generated_at, synced_at, last_checked_at, last_error, payload_json
      ) VALUES ('global', 'cat_test_41', 'W/"cat_test_41"', 'USD', 'vialcove-hq', 2, ?, ?, ?, '', ?)
    `).run(nowIso, nowIso, nowIso, JSON.stringify({
      snapshotVersion: 'cat_test_41',
      currency: 'USD',
      items: [
        { sku: 'LC216', shortCode: 'LC216', productName: 'Lipo-C with Vitamin B12', spec: '10ml*10vials', unitPrice: '69.00', imageUrl: '' },
        { sku: 'BC5', shortCode: 'BC5', productName: 'BPC-157', spec: '5mg*10vials', unitPrice: '39.00', imageUrl: '' },
      ],
    }));

    // Create customer with placeholder main name "WhatsApp 客户" + real first/last + mango WA touchpoint + mango alias
    app.crmHub.service.ingestStorefrontEvent({
      eventId: 'evt_41_cust_init',
      eventType: 'customer.identified',
      envelope: {
        storeId: 'v2',
        storeDomain: 'v2.vialcovepeptides.com',
        occurredAt: nowIso,
        customer: {
          phone: '+17876726684',
          email: 'jose41@example.com',
          name: 'WhatsApp 客户',
          firstName: 'Jose',
          lastName: 'Bonilla',
          updatedAt: nowIso,
        },
      },
      nowIso,
    });
    const cRow = app.crmHub.db.prepare(`SELECT id FROM crm_customers WHERE primary_phone = '+17876726684'`).get();
    assert.ok(cRow?.id);
    const cid = cRow.id;
    app.crmHub.db.prepare(`
      INSERT OR REPLACE INTO crm_wa_touchpoints(customer_id, site_id, wa_chat_id, last_message_at, last_preview, last_side)
      VALUES (?, 'mango', '43658392936660@lid', ?, 'hello', 'in')
    `).run(cid, nowIso);
    app.crmHub.db.prepare(`
      INSERT OR REPLACE INTO crm_customer_agent_profiles(customer_id, agent_site, alias_name, notes, tags_json, updated_at)
      VALUES (?, 'mango', 'José Bonilla', '', '[]', ?)
    `).run(cid, nowIso);

    // 1) resolveWaChatPushProfile resolves agent alias instead of bare phone or "WhatsApp 客户"
    const pushProf = resolveWaChatPushProfile({ dir, siteId: 'mango', chatId: '43658392936660@lid', phone: '+17876726684' });
    assert.equal(pushProf.customerId, cid);
    assert.equal(pushProf.displayName, 'José Bonilla');

    // 2) Same paid order arrives 3 times: v2 -> s0001 -> s0010 (dalhoben.com).
    // Mango must receive ONLY 1 notification, updated in-place to s0010 / dalhoben.com, showing real name "José Bonilla"!
    const r1 = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_41_paid_v2',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 'v2',
        storeDomain: 'v2.vialcovepeptides.com',
        occurredAt: nowIso,
        order: {
          id: 'v2:vc2_41001',
          recordKind: 'order',
          orderNumber: 'PR20261229999',
          orderStatus: 'paid',
          amount: '347.90',
          placedAt: nowIso,
          paidAt: nowIso,
          updatedAt: nowIso,
          customerIdentity: { phone: '+17876726684', email: 'jose41@example.com' },
        },
      },
      nowIso,
    });
    assert.equal(r1.upgradeProposal.notifications.length, 1);
    assert.equal(r1.upgradeProposal.notifications[0].notification.payload.customerName, 'José Bonilla');

    const t2 = new Date(Date.now() + 1000).toISOString();
    const r2 = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_41_paid_s0001',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0001',
        storeDomain: 'vialcovepeptides.com',
        occurredAt: t2,
        order: {
          id: 's0001:vc2_41001',
          recordKind: 'order',
          orderNumber: 'PR20261229999',
          orderStatus: 'paid',
          amount: '347.90',
          placedAt: nowIso,
          paidAt: nowIso,
          updatedAt: t2,
          customerIdentity: { phone: '+17876726684', email: 'jose41@example.com' },
        },
      },
      nowIso: t2,
    });
    assert.equal(r2.upgradeProposal.notifications.length, 0, 's0001 promotion must NOT duplicate notification to mango');

    const t3 = new Date(Date.now() + 2000).toISOString();
    const r3 = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_41_paid_s0010',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        mediaBuyer: 'mangguo',
        occurredAt: t3,
        order: {
          id: 's0010:vc2_41001',
          recordKind: 'order',
          orderNumber: 'PR20261229999',
          orderStatus: 'paid',
          amount: '347.90',
          placedAt: nowIso,
          paidAt: nowIso,
          updatedAt: t3,
          customerIdentity: { phone: '+17876726684', email: 'jose41@example.com' },
        },
      },
      nowIso: t3,
    });
    assert.equal(r3.upgradeProposal.notifications.length, 0, 's0010 promotion must NOT duplicate notification to mango');

    const mangoNotifs = app.crmHub.service.listNotifications(mango, { status: 'pending' });
    const orderNotifs = mangoNotifs.items.filter((n) => String(n.detail || '').includes('PR20261229999'));
    assert.equal(orderNotifs.length, 1, 'Mango must have exactly 1 notification for PR20261229999');
    assert.equal(orderNotifs[0].storeId, 's0010', 'Existing notification storeId updated in-place to s0010');
    assert.equal(orderNotifs[0].payload.storeDomain, 'dalhoben.com', 'Existing notification storeDomain updated in-place to dalhoben.com');
    assert.equal(orderNotifs[0].customerName, 'José Bonilla');
    assert.ok(orderNotifs[0].detail.includes('dalhoben.com') && orderNotifs[0].detail.includes('José Bonilla'));

    // Also verify a genuinely NEW recipient on promoted private store (guanghui on s0008) DOES get 1 notification
    const t4 = new Date(Date.now() + 3000).toISOString();
    const rGh1 = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_41_paid_v2_gh',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 'v2',
        storeDomain: 'v2.vialcovepeptides.com',
        occurredAt: t4,
        order: {
          id: 'v2:vc2_41002',
          recordKind: 'order',
          orderNumber: 'PR20261229998',
          orderStatus: 'paid',
          amount: '206.90',
          placedAt: t4,
          paidAt: t4,
          updatedAt: t4,
          customerIdentity: { phone: '+17876726684', email: 'jose41@example.com' },
        },
      },
      nowIso: t4,
    });
    assert.equal(rGh1.upgradeProposal.notifications.length, 1); // mango via WA touchpoint
    const t5 = new Date(Date.now() + 4000).toISOString();
    const rGh2 = app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_41_paid_s0008_gh',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0008',
        storeDomain: 'lumornea.com',
        mediaBuyer: 'guanghui',
        occurredAt: t5,
        order: {
          id: 'v2:vc2_41002',
          recordKind: 'order',
          orderNumber: 'PR20261229998',
          orderStatus: 'paid',
          amount: '206.90',
          placedAt: t4,
          paidAt: t4,
          updatedAt: t5,
          customerIdentity: { phone: '+17876726684', email: 'jose41@example.com' },
        },
      },
      nowIso: t5,
    });
    assert.equal(rGh2.upgradeProposal.notifications.length, 1, 'New recipient guanghui gets 1 notification');
    assert.equal(rGh2.upgradeProposal.notifications[0].target.targetOwner, 'guanghui');
    assert.equal(rGh2.upgradeProposal.notifications[0].notification.payload.customerName, 'Jose Bonilla', 'Fallback to first+last instead of WhatsApp 客户');

    // 3) $0.00 abandoned lead checkout (chk_v2_lead_*) auto-estimates price from catalog AND rewrites vialmaylin.com to mango's www.dalhoben.com
    const tAb = new Date(Date.now() + 5000).toISOString();
    app.crmHub.service.ingestOmsEvent({
      eventId: 'evt_41_ab_zero',
      eventType: 'checkout.abandoned',
      envelope: {
        storeId: 'v2',
        storeDomain: 'v2.vialcovepeptides.com',
        occurredAt: tAb,
        order: {
          id: 'v2:chk_v2_lead_41001',
          recordKind: 'abandoned',
          checkoutId: 'chk_v2_lead_41001',
          checkoutUrl: 'https://vialmaylin.com/checkout?restore=eyJ0ZXN0IjoxfQ',
          orderNumber: '#CHK-V2-41001',
          orderStatus: 'abandoned',
          amount: '0.00',
          placedAt: tAb,
          updatedAt: tAb,
          items: [
            { sku: 'LC216', title: 'LC216', qty: 1, unitPrice: '0.00' },
            { sku: 'BC5', title: 'BC5', qty: 2, unitPrice: '0.00' },
          ],
          customerIdentity: { phone: '+17876726684', email: 'jose41@example.com' },
        },
      },
      nowIso: tAb,
    });

    const mg360 = app.crmHub.service.getCustomer360(cid, mango);
    const abOrd = mg360.orders.find((o) => o.omsOrderId === 'v2:chk_v2_lead_41001');
    assert.ok(abOrd);
    assert.equal(abOrd.amount, '147.00', 'Estimated 69 + 2*39 = 147.00 from catalog');
    assert.equal(abOrd.amountEstimated, true);
    assert.equal(abOrd.items[0].productName, 'Lipo-C with Vitamin B12');
    assert.equal(abOrd.items[0].unitPrice, '69.00');
    assert.equal(abOrd.items[0].priceEstimated, true);
    assert.equal(abOrd.checkoutUrl, 'https://www.dalhoben.com/checkout?restore=eyJ0ZXN0IjoxfQ', 'Rewritten to mango store domain');

    // Ingest-time persistence check: scrm_orders_mirror, crm_todos.title, crm_timeline_events, crm_notifications & listCustomers all reflect $147.00 (zero $0.00 leaks!)
    const mirrorRow = app.crmHub.db.prepare(`SELECT amount, pricing_json FROM scrm_orders_mirror WHERE oms_order_id = 'v2:chk_v2_lead_41001'`).get();
    assert.equal(mirrorRow.amount, '147.00', 'scrm_orders_mirror must persist catalog-estimated amount on ingest');
    assert.equal(JSON.parse(mirrorRow.pricing_json).amountEstimated, true);
    const abTodoRow = app.crmHub.db.prepare(`SELECT title, detail_json FROM crm_todos WHERE kind = 'abandoned_checkout' AND ref_order_id = 'v2:chk_v2_lead_41001'`).get();
    assert.ok(abTodoRow && abTodoRow.title.includes('($147.00)'), `crm_todos.title must reflect $147.00, got: ${abTodoRow?.title}`);
    assert.equal(JSON.parse(abTodoRow.detail_json).amount, '147.00');
    const abTlRow = app.crmHub.db.prepare(`SELECT detail FROM crm_timeline_events WHERE customer_id = ? AND category = 'abandoned' AND title LIKE '%#CHK-V2-41001%'`).get(cid);
    assert.ok(abTlRow && abTlRow.detail.includes('$147.00'), `timeline detail must reflect $147.00, got: ${abTlRow?.detail}`);
    const listRes = app.crmHub.service.listCustomers({}, mango);
    const listRow = listRes.items.find((x) => x.id === cid);
    assert.ok(listRow && Number(listRow.abandonedAmount || 0) >= 147, `listCustomers abandonedAmount must include $147.00, got: ${listRow?.abandonedAmount}`);

    // Retroactive backfill test: pre-existing $0.00 abandoned row + todo + timeline + notification get repaired cleanly
    app.crmHub.db.prepare(`
      INSERT INTO scrm_orders_mirror(
        oms_order_id, customer_id, record_kind, store_id, store_domain, order_number, order_number_key,
        order_status, fulfillment_status, amount, currency, placed_at, items_json, pricing_json, updated_at, synced_at
      ) VALUES ('v2:chk_v2_lead_legacy0', ?, 'abandoned', 'v2', 'v2.vialcovepeptides.com', '#CHK-V2-LEG0', 'CHKV2LEG0',
        'abandoned', 'unfulfilled', '0.00', 'USD', ?, ?, '{}', ?, ?)
    `).run(cid, tAb, JSON.stringify([{ sku: 'LC216', title: 'LC216', qty: 1, unitPrice: '0.00' }]), tAb, tAb);
    app.crmHub.db.prepare(`
      INSERT INTO crm_todos(
        id, customer_id, store_id, assigned_site, kind, status, priority, badge, ref_order_id, title, detail_json, created_at, updated_at
      ) VALUES ('todo_leg0', ?, 'v2', 'mango', 'abandoned_checkout', 'active', 'high', '弃单待催付', 'v2:chk_v2_lead_legacy0',
        '弃单待催付 · #CHK-V2-LEG0 ($0.00)', '{"orderNumber":"#CHK-V2-LEG0","amount":"0.00"}', ?, ?)
    `).run(cid, tAb, tAb);
    app.crmHub.db.prepare(`
      INSERT INTO crm_timeline_events(id, customer_id, store_id, category, title, detail, actor, occurred_at, created_at)
      VALUES ('tl_leg0', ?, 'v2', 'abandoned', '新弃单 · #CHK-V2-LEG0', 'v2.vialcovepeptides.com · $0.00 USD', 'oms', ?, ?)
    `).run(cid, tAb, tAb);
    app.crmHub.db.prepare(`
      INSERT INTO crm_notifications(id, kind, customer_id, store_id, target_owner, status, title, detail, payload_json, ref_key, created_at, updated_at)
      VALUES ('nf_leg0', 'abandoned', ?, 'v2', 'mango', 'pending', '新弃单提醒', '新弃单 #CHK-V2-LEG0 ($0.00)', '{"reason":"新弃单 #CHK-V2-LEG0 ($0.00)"}', 'oms:v2:chk_v2_lead_legacy0:A', ?, ?)
    `).run(cid, tAb, tAb);

    const bf = app.crmHub.service.backfillZeroAmountAbandonedOrders(nowIso);
    assert.equal(bf.updatedOrders, 1);
    assert.equal(bf.updatedTodos, 1);
    assert.equal(bf.updatedTimeline, 1);
    assert.equal(bf.updatedNotifications, 1);
    assert.equal(app.crmHub.db.prepare(`SELECT amount FROM scrm_orders_mirror WHERE oms_order_id = 'v2:chk_v2_lead_legacy0'`).get().amount, '69.00');
    assert.ok(app.crmHub.db.prepare(`SELECT title FROM crm_todos WHERE id = 'todo_leg0'`).get().title.includes('($69.00)'));
    assert.ok(app.crmHub.db.prepare(`SELECT detail FROM crm_timeline_events WHERE id = 'tl_leg0'`).get().detail.includes('$69.00'));
    assert.ok(app.crmHub.db.prepare(`SELECT detail FROM crm_notifications WHERE id = 'nf_leg0'`).get().detail.includes('$69.00'));
    // Second run is strictly idempotent (0 updates)
    assert.equal(app.crmHub.service.backfillZeroAmountAbandonedOrders(nowIso).updatedOrders, 0);

    // Admin keeps original unmodified checkoutUrl
    const adm360 = app.crmHub.service.getCustomer360(cid, admin);
    const abAdm = adm360.orders.find((o) => o.omsOrderId === 'v2:chk_v2_lead_41001');
    assert.equal(abAdm.checkoutUrl, 'https://vialmaylin.com/checkout?restore=eyJ0ZXN0IjoxfQ');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
