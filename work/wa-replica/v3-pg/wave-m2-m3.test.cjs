'use strict';

// Wave M2B + Wave M3 Live PostgreSQL 16 Integration Tests:
// 1. Stateless sub-sites (`WA_SCRM_PG_LIVE_DOCS=1`): ZERO local `site-*.db` files created on disk
// 2. Live `/api/data`, `/api/site/shared`, `/api/auth/sites/{overview,customers,data}`, `/api/site/tech/overview`
// 3. Live static-token (`wstk_...`) workspace inheritance & instant revocation across BOTH `/api/data` AND `/api/crm/customers`
// 4. Write-side stripping of inherited read-only chats (`stripInheritedFromWriteSet`) — zero cross-workspace bleed
// 5. `shadow-sync.cjs` (`pgLiveDocs: true`) preserves live PG `v3_workspace_docs` & updates `excluded_phones_accounts`
// 6. `health-audit.cjs` audits PG `waCursor <= waMaxSeq` cleanly with ZERO `site-*.db` files on disk

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');

const siteApi = require('../site-api.cjs');
const openwaLink = require('../openwa-link.cjs');
const { createCrmHubApi } = require('../crm-hub-api.cjs');
const { openCrmDb } = require('../crm-hub-db.cjs');
const { createV3GovernanceApi } = require('./v3-governance-api.cjs');
const { evaluateParity } = require('./shadow-sync.cjs');
const healthAudit = require('../health-audit.cjs');

const PG_ADMIN_URL = process.env.WA_SCRM_PG_TEST_ADMIN_URL || '';
const PG_APP_URL = process.env.WA_SCRM_PG_TEST_APP_URL || '';
const PG_APP_PASSWORD = process.env.WA_SCRM_PG_TEST_APP_PASSWORD || 'scrm_app_test_pass_2026';

async function reqJson(baseUrl, method, pathname, { cookie = '', body = null } = {}) {
  const res = await fetch(baseUrl + pathname, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json, headers: res.headers };
}

function extractCookies(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')];
  return raw.map(c => String(c || '').split(';')[0]).filter(Boolean).join('; ');
}

test('evaluateParity in pgLiveDocs mode marks workspaceDocs as live PG source with 0 drift', () => {
  const src = {
    users: 3, stores: 2, crmCustomers: 2, totalScopedRowsCreated: 2,
    orders: 1, fingerprints: 0, todos: 0, emailThreads: 0, emailMessages: 0,
    siteDocsTotal: 0, waAccountsTotal: 0, waChatsTotal: 0, waEventsTotal: 0,
    scripts: 0, materials: 0,
  };
  const pg = {
    users: 3, stores: 2, persons: 2, scopedCustomers: 2,
    orders: 1, fingerprints: 0, todos: 0, emailThreads: 0, emailMessages: 0,
    workspaceDocs: 42, waAccounts: 0, waChats: 0, waEvents: 0,
    scripts: 0, materials: 0,
  };
  const parity = evaluateParity(src, pg, { pgLiveDocs: true });
  assert.equal(parity.ok, true);
  assert.equal(parity.driftCount, 0);
  const wsRow = parity.checks.find(r => r.key === 'workspaceDocs');
  assert.equal(wsRow.mode, 'pg_live');
  assert.equal(wsRow.ok, true);
});

test(
  'Live PG16 Wave M2B + M3: stateless sub-sites, live token inheritance/revoke, shadow-sync guard, and zero-site-db health audit',
  { skip: !PG_ADMIN_URL || !PG_APP_URL },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-scrm-m2m3-pg-'));
    const prevEnv = {
      WA_SCRM_PG_ADMIN_URL: process.env.WA_SCRM_PG_ADMIN_URL,
      WA_SCRM_PG_URL: process.env.WA_SCRM_PG_URL,
      WA_SCRM_PG_APP_PASSWORD: process.env.WA_SCRM_PG_APP_PASSWORD,
      WA_SCRM_PG_LIVE_DOCS: process.env.WA_SCRM_PG_LIVE_DOCS,
      WA_SCRM_V3_VAULT_KEY: process.env.WA_SCRM_V3_VAULT_KEY,
    };
    process.env.WA_SCRM_PG_ADMIN_URL = PG_ADMIN_URL;
    process.env.WA_SCRM_PG_URL = PG_APP_URL;
    process.env.WA_SCRM_PG_APP_PASSWORD = PG_APP_PASSWORD;
    process.env.WA_SCRM_PG_LIVE_DOCS = '1';
    process.env.WA_SCRM_V3_VAULT_KEY = 'wave-m2-m3-test-vault-key-2026-0123456789';

    let masterSite, mangoSite, yangSite, crmApi, mangoCrm, yangCrm, v3Gov, server;
    try {
      // Seed crm.db with two stores (s0010 -> mango, s0020 -> yang) and one customer on mango's store
      const cdb = openCrmDb(path.join(dir, 'crm.db'));
      const nowIso = new Date().toISOString();
      cdb.prepare(`INSERT OR REPLACE INTO crm_stores (store_id, store_domain, media_buyer_label, assigned_site, updated_at) VALUES (?, ?, ?, ?, ?)`)
        .run('s0010', 'mango.example.com', 'Mango Store', 'mango', nowIso);
      cdb.prepare(`INSERT OR REPLACE INTO crm_stores (store_id, store_domain, media_buyer_label, assigned_site, updated_at) VALUES (?, ?, ?, ?, ?)`)
        .run('s0020', 'yang.example.com', 'Yang Store', 'yang', nowIso);
      cdb.prepare(`INSERT OR REPLACE INTO crm_customers (id, name, primary_phone, primary_email, tier, customer_status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('cust_mango_1', 'Gianna Mango', '+17873156274', 'gianna@example.com', 'S', 'converted', nowIso, nowIso);
      cdb.prepare(`INSERT OR REPLACE INTO crm_customer_identities (kind, normalized_value, customer_id, created_at) VALUES ('phone', '+17873156274', 'cust_mango_1', ?)`)
        .run(nowIso);
      cdb.prepare(`INSERT OR REPLACE INTO crm_store_touchpoints (customer_id, store_id, store_domain, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)`)
        .run('cust_mango_1', 's0010', 'mango.example.com', nowIso, nowIso);
      cdb.prepare(`INSERT OR REPLACE INTO scrm_orders_mirror (oms_order_id, customer_id, record_kind, store_id, store_domain, order_number, order_status, order_relation_type, amount, placed_at, updated_at, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('oms_m1', 'cust_mango_1', 'order', 's0010', 'mango.example.com', '#10001', 'paid', 'normal', '507.00', nowIso, nowIso, nowIso);
      cdb.close();

      // Boot master, mango, and yang site-api instances with WA_SCRM_PG_LIVE_DOCS=1
      masterSite = siteApi.create({ dir, siteId: 'master' });
      mangoSite = siteApi.create({ dir, siteId: 'mango' });
      yangSite = siteApi.create({ dir, siteId: 'yang' });

      await masterSite.auth.createUser({ username: 'admin1', name: 'Admin', role: 'admin', site: null, password: 'password1234', mustChange: false });
      await masterSite.auth.createUser({ username: 'mango', name: 'Jessica', role: 'agent', site: 'mango', password: 'password1234', mustChange: false });
      await masterSite.auth.createUser({ username: 'yang', name: 'Yang', role: 'agent', site: 'yang', password: 'password1234', mustChange: false });

      // Ensure PG schema & workspaces are ready + synced
      await masterSite.pgBridge.ensureReady();
      await masterSite.pgBridge.syncAuthUserToPg({ username: 'admin1', name: 'Admin', role: 'admin', site: null });
      await masterSite.pgBridge.syncAuthUserToPg({ username: 'mango', name: 'Jessica', role: 'agent', site: 'mango' });
      await masterSite.pgBridge.syncAuthUserToPg({ username: 'yang', name: 'Yang', role: 'agent', site: 'yang' });

      // Seed genuine WA account & 10 events via PG-live openwaLink (ZERO wa-mango.db created!)
      const waSeed = openwaLink.create({ dir, siteId: 'mango', settingsFile: path.join(dir, 'no-openwa.env'), site: mangoSite, sync: { every: 0 }, deepSync: { auto: false, limit: 0 } });
      await waSeed.store.addAccount('accM1', 'sessM1', 'hkM1', '1');
      for (let i = 1; i <= 10; i++) {
        await waSeed.store.addEvent({ key: `k_${i}`, account: 'accM1', name: 'message.received', at: nowIso, body: '{}' });
      }
      waSeed.close();

      v3Gov = createV3GovernanceApi({ dir, site: masterSite, autoSchedule: false });
      await v3Gov.ensureReady();
      crmApi = createCrmHubApi({ dir, site: masterSite, options: { enableTimers: false } });
      mangoCrm = createCrmHubApi({ dir, site: mangoSite, options: { enableTimers: false } });
      yangCrm = createCrmHubApi({ dir, site: yangSite, options: { enableTimers: false } });

      // Route /master/*, /mango/*, /yang/* onto the three stateless site-api instances
      server = http.createServer(async (req, res) => {
        const pathname = new URL(req.url, 'http://localhost').pathname;
        if (pathname.startsWith('/mango/')) {
          req.url = req.url.slice('/mango'.length);
          const sub = pathname.slice('/mango'.length);
          if (sub.startsWith('/api/crm/')) return mangoCrm.handle(req, res, sub);
          return mangoSite.handle(req, res, sub);
        }
        if (pathname.startsWith('/yang/')) {
          req.url = req.url.slice('/yang'.length);
          const sub = pathname.slice('/yang'.length);
          if (sub.startsWith('/api/crm/')) return yangCrm.handle(req, res, sub);
          return yangSite.handle(req, res, sub);
        }
        if (v3Gov.isV3Route(pathname)) return v3Gov.handle(req, res, pathname);
        if (pathname.startsWith('/api/crm/')) return crmApi.handle(req, res, pathname);
        return masterSite.handle(req, res, pathname);
      });
      await new Promise(r => server.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${server.address().port}`;

      // 1. Assert ZERO site-*.db files exist on disk!
      const siteDbFiles = fs.readdirSync(dir).filter(f => /^site-.*\.db/.test(f));
      assert.deepEqual(siteDbFiles, [], 'Wave M3 stateless proof: zero site-*.db files may exist on disk');

      // Login admin1, mango, yang
      const adminCookie = extractCookies(await reqJson(base, 'POST', '/api/auth/login', { body: { username: 'admin1', password: 'password1234' } }));
      const mangoCookie = extractCookies(await reqJson(base, 'POST', '/mango/api/auth/login', { body: { username: 'mango', password: 'password1234' } }));
      const yangCookie = extractCookies(await reqJson(base, 'POST', '/yang/api/auth/login', { body: { username: 'yang', password: 'password1234' } }));

      // 2. Mango writes live data directly into PG16 v3_workspace_docs
      const mRead0 = await reqJson(base, 'GET', '/mango/api/data', { cookie: mangoCookie });
      assert.equal(mRead0.status, 200);
      assert.equal(mRead0.json.version, 0);

      const mPut = await reqJson(base, 'PUT', '/mango/api/data', {
        cookie: mangoCookie,
        body: {
          baseVersion: 0,
          saveId: 'save_mango_1',
          set: {
            waCursor: 7,
            accounts: [{ id: 'acc_m1', name: 'Jessica 7402', phone: '+13142247402' }],
            customers: [{ id: 'c_m1', account: 'acc_m1', waChat: '17873156274@c.us', phone: '+17873156274', name: 'Gianna Mango', tier: 'S' }],
            'messages/c_m1': [{ id: 'msg_1', side: 'in', text: 'Hola Jessica!', at: Date.now() }],
          },
        },
      });
      assert.equal(mPut.status, 200);
      assert.equal(mPut.json.version, 1);

      // Verify /api/site/shared writes & reads live from PG 'master' workspace
      const shPut = await reqJson(base, 'PUT', '/api/site/shared', {
        cookie: adminCookie,
        body: {
          baseVersion: 0,
          set: {
            sharedPriceList: {
              currency: 'USD',
              columns: { code: 'SKU', name: 'Product', spec: 'Spec', prices: ['Price'] },
              rows: [{ code: 'RT10', name: 'RT10', spec: '10mg', prices: ['$100'] }],
            },
          },
        },
      });
      assert.equal(shPut.status, 200);
      const shRead = await reqJson(base, 'GET', '/mango/api/site/shared', { cookie: mangoCookie });
      assert.equal(shRead.status, 200);
      assert.equal(shRead.json.priceList.currency, 'USD');

      // Verify supervisor overview reads live from PG without site-*.db!
      const ov = await reqJson(base, 'GET', '/api/auth/sites/overview', { cookie: adminCookie });
      assert.equal(ov.status, 200);
      const mangoOv = ov.json.sites.find(s => s.siteId === 'mango');
      assert.ok(mangoOv && mangoOv.totalCustomers === 1, 'supervisor overview must read live customer count from PG');

      // 3. Before token grant: Yang sees ZERO mango chats and ZERO mango CRM customers
      const yDataBefore = await reqJson(base, 'GET', '/yang/api/data', { cookie: yangCookie });
      assert.equal(yDataBefore.status, 200);
      assert.equal((yDataBefore.json.data.customers || []).length, 0);

      const yCrmBefore = await reqJson(base, 'GET', '/yang/api/crm/customers', { cookie: yangCookie });
      assert.equal(yCrmBefore.status, 200);
      assert.equal(yCrmBefore.json.items.length, 0);

      // 4. Admin reveals mango's immutable static token and grants it to yang!
      const wsList = await reqJson(base, 'GET', '/api/v3/workspaces', { cookie: adminCookie });
      const mangoWs = wsList.json.workspaces.find(w => w.slug === 'mango');
      assert.ok(mangoWs && mangoWs.workspaceUid, 'mango workspace must exist in PG');
      const tokRes = await reqJson(base, 'POST', `/api/v3/workspaces/${encodeURIComponent(mangoWs.workspaceUid)}/token`, { cookie: adminCookie });
      assert.equal(tokRes.status, 200);
      assert.match(tokRes.json.token, /^wstk_/);

      const grantRes = await reqJson(base, 'POST', '/api/v3/workspaces/inherit', {
        cookie: adminCookie,
        body: { token: tokRes.json.token, username: 'yang', reason: 'Wave M2B live test' },
      });
      assert.equal(grantRes.status, 200);
      assert.equal(grantRes.json.ok, true);

      // Clear yangSite's local grant cache (in prod, each container's 5s TTL expires or single-process invalidation fires; we test instant invalidation directly)
      yangSite.pgBridge.invalidateGrantCache('yang');

      // 5. LIVE INHERITANCE: Yang IMMEDIATELY sees mango's chats in /api/data (tagged read-only) AND mango's customer in /api/crm/customers!
      const yDataGranted = await reqJson(base, 'GET', '/yang/api/data', { cookie: yangCookie });
      assert.equal(yDataGranted.status, 200);
      assert.equal(yDataGranted.json.data.customers.length, 1);
      assert.equal(yDataGranted.json.data.customers[0].id, 'c_m1');
      assert.equal(yDataGranted.json.data.customers[0]._inheritedWorkspaceSlug, 'mango');
      assert.equal(yDataGranted.json.data.customers[0]._readOnly, true);
      assert.ok(Array.isArray(yDataGranted.json.data.messages.c_m1));

      const yCrmGranted = await reqJson(base, 'GET', '/yang/api/crm/customers', { cookie: yangCookie });
      assert.equal(yCrmGranted.status, 200);
      assert.equal(yCrmGranted.json.items.length, 1);
      assert.equal(yCrmGranted.json.items[0].id, 'cust_mango_1');

      // 6. WRITE ISOLATION: Yang saves PUT /api/data including mango's inherited customer + own customer -> inherited one MUST be stripped!
      const yPut = await reqJson(base, 'PUT', '/yang/api/data', {
        cookie: yangCookie,
        body: {
          baseVersion: yDataGranted.json.version,
          set: {
            customers: [
              ...yDataGranted.json.data.customers,
              { id: 'c_y1', account: 'acc_y1', waChat: '15551112222@c.us', phone: '+15551112222', name: 'Yang Own Customer', tier: 'B' },
            ],
            'messages/c_m1': [{ id: 'tamper', side: 'out', text: 'Should be stripped!' }],
            'messages/c_y1': [{ id: 'msg_y1', side: 'in', text: 'Hi Yang!', at: Date.now() }],
          },
        },
      });
      assert.equal(yPut.status, 200);

      // 7. LIVE REVOKE: Admin revokes yang's grant -> yang IMMEDIATELY loses access to mango's chats AND CRM customers, keeping ONLY c_y1!
      const revRes = await reqJson(base, 'POST', '/api/v3/workspaces/grants/revoke', {
        cookie: adminCookie,
        body: { workspaceUid: mangoWs.workspaceUid, username: 'yang' },
      });
      assert.equal(revRes.status, 200);
      yangSite.pgBridge.invalidateGrantCache('yang');

      const yDataAfterRevoke = await reqJson(base, 'GET', '/yang/api/data', { cookie: yangCookie });
      assert.equal(yDataAfterRevoke.status, 200);
      assert.equal(yDataAfterRevoke.json.data.customers.length, 1);
      assert.equal(yDataAfterRevoke.json.data.customers[0].id, 'c_y1', 'inherited mango customer must be completely gone & never persisted in yang doc');
      assert.equal(yDataAfterRevoke.json.data.messages.c_m1, undefined, 'inherited mango messages must never bleed into yang doc');

      const yCrmAfterRevoke = await reqJson(base, 'GET', '/yang/api/crm/customers', { cookie: yangCookie });
      assert.equal(yCrmAfterRevoke.status, 200);
      assert.equal(yCrmAfterRevoke.json.items.some(x => x.id === 'cust_mango_1'), false, 'CRM access to mango customer must end immediately after revoke (zero touchpoint bleed)');
      assert.equal(yCrmAfterRevoke.json.items.length, 1, 'yang must see only own newly created customer c_y1');

      // 8. SHADOW SYNC GUARD: running POST /api/v3/shadow/sync with pgLiveDocs=true must NEVER overwrite live PG v3_workspace_docs!
      const syncHttp = await reqJson(base, 'POST', '/api/v3/shadow/sync', { cookie: adminCookie, body: {} });
      assert.equal(syncHttp.status, 200);
      const syncReport = syncHttp.json.report;
      assert.equal(syncReport.ok, true);
      assert.equal(syncReport.mode, 'wave_m2_m3_pg_live');
      assert.equal(syncReport.parity.driftCount, 0);

      // Mango's live doc in PG must still be intact!
      const mReadAfterSync = await reqJson(base, 'GET', '/mango/api/data', { cookie: mangoCookie });
      assert.equal(mReadAfterSync.json.data.customers.length, 1);
      assert.equal(mReadAfterSync.json.data.customers[0].name, 'Gianna Mango');

      // 9. HEALTH AUDIT WITH ZERO site-*.db FILES: must PASS with version=1, waCursor=7 <= waMaxSeq=10!
      const dirAudit = healthAudit.auditDataDir(dir);
      const pgAudit = await healthAudit.auditPgShadow(process.env, { dataDir: dir, siteReports: dirAudit.sites });
      assert.equal(pgAudit.ok, true);
      assert.equal(pgAudit.liveDocs, true);
      const mangoAudit = dirAudit.sites.find(s => s.site === 'mango');
      assert.ok(mangoAudit, 'mango must be discovered from wa-mango.db even with zero site-*.db files');
      assert.equal(mangoAudit.version, 1);
      assert.equal(mangoAudit.waCursor, 7);
      assert.equal(mangoAudit.waMaxSeq, 10);
      assert.deepEqual(mangoAudit.errors, []);

      // Corrupt waCursor to 999 (> waMaxSeq 10) in PG and prove health-audit catches it!
      await mangoSite.pgBridge.writeSystemDoc('mango', { baseVersion: 1, set: { waCursor: 999 }, by: 'test' });
      const dirAuditBad = healthAudit.auditDataDir(dir);
      await healthAudit.auditPgShadow(process.env, { dataDir: dir, siteReports: dirAuditBad.sites });
      const mangoAuditBad = dirAuditBad.sites.find(s => s.site === 'mango');
      assert.ok(mangoAuditBad.errors.some(e => e.includes('pg waCursor(999) > waMaxSeq(10)')), 'health-audit must catch PG waCursor > waMaxSeq');

      // Final stateless assertion: still ZERO site-*.db files created anywhere during the entire test!
      const siteDbFilesEnd = fs.readdirSync(dir).filter(f => /^site-.*\.db/.test(f));
      assert.deepEqual(siteDbFilesEnd, [], 'zero site-*.db files must exist at end of Wave M3 test');
    } finally {
      server?.closeAllConnections?.();
      await new Promise(r => (server ? server.close(r) : r()));
      crmApi?.close?.();
      mangoCrm?.close?.();
      yangCrm?.close?.();
      await v3Gov?.close?.();
      await yangSite?.close?.();
      await mangoSite?.close?.();
      await masterSite?.close?.();
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);
