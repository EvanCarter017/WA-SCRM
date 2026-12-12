'use strict';

// Wave M4A Live PostgreSQL 16 Integration Tests:
// Proves 100% stateless sub-sites & shared libraries on PG16:
//   - ZERO local `site-*.db`, `wa-*.db`, `scripts.db`, `materials.db` created on disk
//   - Live PG16 OpenWA Store (`pg-wa-store.cjs`): accounts, events, monotonic seq, idempotency, receiptsBefore,
//     durable outbox auto-flush, stickers, and strict cross-workspace FORCE RLS isolation
//   - Live PG16 Scripts Store (`pg-scripts-store.cjs`): groups, items, pin, useCount, ETag 304, zone RBAC
//   - Live PG16 Materials Store (`pg-materials-store.cjs`): upload binary + thumb, download, ETag 304,
//     AND `POST /api/wa/send-material` reading metadata straight from PG16 with ZERO `materials.db`!
//   - Supervisor overview (`/api/auth/sites/overview`), `wa-slots`, Tech overview (`/api/site/tech/overview`)
//   - `health-audit.cjs` auto-discovering sub-sites from PG with ZERO `site-*.db` & ZERO `wa-*.db`!
//   - `POST /api/v3/shadow/sync` marking all 6 live PG tables as `pg_live` with 0 drift!

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const siteApi = require('../site-api.cjs');
const openwaLink = require('../openwa-link.cjs');
const { openCrmDb } = require('../crm-hub-db.cjs');
const { createV3GovernanceApi } = require('./v3-governance-api.cjs');
const healthAudit = require('../health-audit.cjs');

const PG_ADMIN_URL = process.env.WA_SCRM_PG_TEST_ADMIN_URL || '';
const PG_APP_URL = process.env.WA_SCRM_PG_TEST_APP_URL || '';
const PG_APP_PASSWORD = process.env.WA_SCRM_PG_TEST_APP_PASSWORD || 'scrm_app_test_pass_2026';

// Minimal valid 1x1 PNG (67 bytes)
const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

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

function extractCookies(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')];
  return raw.map(c => String(c || '').split(';')[0]).filter(Boolean).join('; ');
}

function assertZeroLegacyDbs(dir, stage) {
  const forbidden = fs.readdirSync(dir).filter(f => /^(site-|wa-).*\.db|^(scripts|materials)\.db/.test(f));
  assert.deepEqual(forbidden, [], `[${stage}] ZERO site-*.db / wa-*.db / scripts.db / materials.db may exist on disk`);
}

test(
  'Live PG16 Wave M4A: 100% stateless sub-sites (zero wa-*.db / scripts.db / materials.db / site-*.db)',
  { skip: !PG_ADMIN_URL || !PG_APP_URL },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-scrm-m4a-pg-'));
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
    process.env.WA_SCRM_V3_VAULT_KEY = 'wave-m4a-live-pg16-vault-key-2026-0123456789';

    const KEY = 'owa_m4a_key_0123456789';
    const SECRET = 'm4a-hook-secret-0123456789abcdef0123456789abcdef';
    const sessM = { id: crypto.randomUUID(), name: 'scrm-mango-accM1', status: 'disconnected', phone: '13142247402', engineLoaded: false };
    const sessY = { id: crypto.randomUUID(), name: 'scrm-yang-accY1', status: 'ready', phone: '15550009999', engineLoaded: true };
    const gwSends = [];
    const gwFiles = [];

    const mockOpenwa = http.createServer((req, res) => {
      const ch = [];
      req.on('data', c => ch.push(c));
      req.on('end', () => {
        const body = ch.length ? JSON.parse(Buffer.concat(ch).toString('utf8')) : undefined;
        const send = (st, obj) => { res.writeHead(st, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
        if (req.headers['x-api-key'] !== KEY) return send(401, { error: 'Unauthorized' });
        const parts = req.url.split('?')[0].split('/');
        const sid = parts[3], act = parts[4], third = parts[5];
        if (!sid) return send(200, [sessM, sessY]);
        const s = sid === sessM.id ? sessM : sid === sessY.id ? sessY : null;
        if (!s) return send(404, { error: 'Not Found' });
        if (!act) return send(200, s);
        if (act === 'chats' || act === 'webhooks') return send(200, []);
        if (act === 'messages' && third === 'send-text') {
          if (s.status !== 'ready') return send(409, { message: 'not connected' });
          const msgId = `true_${body.chatId}_M4A_${gwSends.length + 1}`;
          gwSends.push({ sid, to: body.chatId, text: body.text, msgId });
          return send(200, { messageId: msgId, timestamp: Math.floor(Date.now() / 1000) });
        }
        if (act === 'messages' && third && third.startsWith('send-')) {
          if (s.status !== 'ready') return send(409, { message: 'not connected' });
          const msgId = `true_${body.chatId}_MAT_${gwFiles.length + 1}`;
          gwFiles.push({ sid, kind: third, to: body.chatId, mimetype: body.mimetype, caption: body.caption || '' });
          return send(201, { messageId: msgId, timestamp: Math.floor(Date.now() / 1000) });
        }
        return send(404, { error: 'Not Found' });
      });
    });

    let masterSite, mangoSite, yangSite, mangoWa, yangWa, v3Gov, server;
    try {
      await new Promise(r => mockOpenwa.listen(0, '127.0.0.1', r));
      const gwUrl = `http://127.0.0.1:${mockOpenwa.address().port}`;
      fs.writeFileSync(path.join(dir, 'openwa-mango.env'), `OPENWA_BASE_URL=${gwUrl}\nOPENWA_API_KEY=${KEY}\nOPENWA_HOOK_URL=http://127.0.0.1:1/api/wa/hook\nOPENWA_HOOK_SECRET=${SECRET}\n`);
      fs.writeFileSync(path.join(dir, 'openwa-yang.env'), `OPENWA_BASE_URL=${gwUrl}\nOPENWA_API_KEY=${KEY}\nOPENWA_HOOK_URL=http://127.0.0.1:1/api/wa/hook\nOPENWA_HOOK_SECRET=${SECRET}\n`);

      // Minimal crm.db (remains SQLite in Wave M4A)
      const cdb = openCrmDb(path.join(dir, 'crm.db'));
      cdb.close();

      masterSite = siteApi.create({ dir, siteId: 'master' });
      mangoSite = siteApi.create({ dir, siteId: 'mango' });
      yangSite = siteApi.create({ dir, siteId: 'yang' });

      await masterSite.auth.createUser({ username: 'admin1', name: 'Admin', role: 'admin', site: null, password: 'password1234', mustChange: false });
      await masterSite.auth.createUser({ username: 'tech1', name: 'Tech', role: 'tech', site: null, password: 'password1234', mustChange: false });
      await masterSite.auth.createUser({ username: 'mango', name: 'Jessica', role: 'agent', site: 'mango', password: 'password1234', mustChange: false });
      await masterSite.auth.createUser({ username: 'yang', name: 'Yang', role: 'agent', site: 'yang', password: 'password1234', mustChange: false });

      await masterSite.pgBridge.ensureReady();
      await masterSite.pgBridge.syncAuthUserToPg({ username: 'admin1', name: 'Admin', role: 'admin', site: null });
      await masterSite.pgBridge.syncAuthUserToPg({ username: 'mango', name: 'Jessica', role: 'agent', site: 'mango' });
      await masterSite.pgBridge.syncAuthUserToPg({ username: 'yang', name: 'Yang', role: 'agent', site: 'yang' });

      mangoWa = openwaLink.create({ dir, siteId: 'mango', site: mangoSite, sync: { every: 0 }, deepSync: { auto: false, limit: 0 } });
      yangWa = openwaLink.create({ dir, siteId: 'yang', site: yangSite, sync: { every: 0 }, deepSync: { auto: false, limit: 0 } });
      v3Gov = createV3GovernanceApi({ dir, site: masterSite, autoSchedule: false });
      await v3Gov.ensureReady();

      await mangoWa.store.addAccount('accM1', sessM.id, 'hkM1', '1');
      await yangWa.store.addAccount('accY1', sessY.id, 'hkY1', '1');

      assertZeroLegacyDbs(dir, 'after_boot');

      server = http.createServer(async (req, res) => {
        const pathname = new URL(req.url, 'http://localhost').pathname;
        if (pathname.startsWith('/mango/')) {
          req.url = req.url.slice('/mango'.length);
          const sub = pathname.slice('/mango'.length);
          if (sub.startsWith('/api/wa/')) return mangoWa.handle(req, res, sub);
          return mangoSite.handle(req, res, sub);
        }
        if (pathname.startsWith('/yang/')) {
          req.url = req.url.slice('/yang'.length);
          const sub = pathname.slice('/yang'.length);
          if (sub.startsWith('/api/wa/')) return yangWa.handle(req, res, sub);
          return yangSite.handle(req, res, sub);
        }
        if (v3Gov.isV3Route(pathname)) return v3Gov.handle(req, res, pathname);
        return masterSite.handle(req, res, pathname);
      });
      await new Promise(r => server.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${server.address().port}`;

      const adminCookie = extractCookies(await reqJson(base, 'POST', '/api/auth/login', { body: { username: 'admin1', password: 'password1234' } }));
      const techCookie = extractCookies(await reqJson(base, 'POST', '/tech/api/auth/login', { body: { username: 'tech1', password: 'password1234' } }));
      const mangoCookie = extractCookies(await reqJson(base, 'POST', '/mango/api/auth/login', { body: { username: 'mango', password: 'password1234' } }));
      const yangCookie = extractCookies(await reqJson(base, 'POST', '/yang/api/auth/login', { body: { username: 'yang', password: 'password1234' } }));

      // --- 1. Live PG16 OpenWA Store: Webhooks, Monotonic Seq, ReceiptsBefore, Outbox Auto-Flush, Stickers, RLS Isolation ---
      const sendHook = (prefix, event, sessionId, data, idemKey = crypto.randomUUID()) => {
        const payload = JSON.stringify({ event, sessionId, idempotencyKey: idemKey, timestamp: new Date().toISOString(), data });
        const sig = crypto.createHmac('sha256', SECRET).update(payload).digest('hex');
        return fetch(base + prefix + '/api/wa/hook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-OpenWA-Signature': `sha256=${sig}` },
          body: payload,
        });
      };

      // Deliver ack BEFORE message.sent (tests PG receiptsBefore!) + inbound message + duplicate idempotencyKey
      const dupKey = 'idem_m4a_dup_1';
      assert.equal((await sendHook('/mango', 'message.ack', sessM.id, { messageId: 'm_out_1', status: 'read' })).status, 200);
      assert.equal((await sendHook('/mango', 'message.sent', sessM.id, { id: 'm_out_1', chatId: '17873156274@c.us', fromMe: true, type: 'chat', body: 'Hello Gianna', timestamp: Math.floor(Date.now() / 1000) }, dupKey)).status, 200);
      assert.equal((await sendHook('/mango', 'message.sent', sessM.id, { id: 'm_out_1', chatId: '17873156274@c.us', fromMe: true, type: 'chat', body: 'Hello Gianna', timestamp: Math.floor(Date.now() / 1000) }, dupKey)).status, 200);

      // Verify mango feed has 2 unique events (seq 1 & 2) with pre-arrival 'read' receipt upgraded!
      const claimM = await reqJson(base, 'POST', '/mango/api/wa/claim', { cookie: mangoCookie, body: { client: 'client_m4a_mango' } });
      assert.equal(claimM.status, 200);
      assert.equal(claimM.json.last, 2);
      const feedM = await reqJson(base, 'GET', '/mango/api/wa/events?client=client_m4a_mango&after=0&wait=0', { cookie: mangoCookie });
      assert.equal(feedM.status, 200);
      const outMsg = feedM.json.events.find(e => e.kind === 'message' && e.id === 'm_out_1');
      assert.ok(outMsg, 'message.sent must be read from PG v3_wa_events');
      assert.equal(outMsg.status, 'read', 'receiptsBefore in PG must promote pre-arrival ack');

      // Cross-workspace RLS check: yang MUST see 0 mango events!
      const claimY = await reqJson(base, 'POST', '/yang/api/wa/claim', { cookie: yangCookie, body: { client: 'client_m4a_yang' } });
      assert.equal(claimY.json.last, 0, 'yang must see 0 events from mango (PG FORCE RLS isolation)');

      // Durable Outbox in PG: enqueue while disconnected -> reconnect webhook -> auto-flush!
      const enq = await reqJson(base, 'POST', '/mango/api/wa/outbox/enqueue', {
        cookie: mangoCookie,
        body: { account: 'accM1', to: '17873156274@c.us', text: 'PG16 durable outbox msg', requestId: 'req_m4a_obx_1' },
      });
      assert.equal(enq.status, 200);
      assert.equal(enq.json.item.status, 'queued');

      sessM.status = 'ready';
      assert.equal((await sendHook('/mango', 'session.status', sessM.id, { status: 'ready', phone: '13142247402' })).status, 200);
      for (let i = 0; i < 40; i++) {
        const ob = await reqJson(base, 'GET', '/mango/api/wa/outbox', { cookie: mangoCookie });
        if (ob.json.items.find(x => x.id === enq.json.item.id)?.status === 'sent') break;
        await new Promise(r => setTimeout(r, 50));
      }
      assert.equal(gwSends.length, 1);
      assert.equal(gwSends[0].text, 'PG16 durable outbox msg');

      // Stickers in PG: upload, list, delete
      const stkMeta = JSON.stringify({ type: 'image/png' });
      const stkBody = Buffer.concat([Buffer.from(stkMeta + '\n'), PNG_1X1]);
      const stkUp = await fetch(base + '/mango/api/wa/stickers/upload', {
        method: 'POST',
        headers: { Cookie: mangoCookie, 'Content-Type': 'application/octet-stream' },
        body: stkBody,
      });
      assert.equal(stkUp.status, 200);
      const stkJson = await stkUp.json();
      assert.equal(stkJson.ok, true);
      const stkList = await reqJson(base, 'GET', '/mango/api/wa/stickers', { cookie: mangoCookie });
      assert.equal(stkList.json.stickers.length, 1);
      const stkListY = await reqJson(base, 'GET', '/yang/api/wa/stickers', { cookie: yangCookie });
      assert.equal(stkListY.json.stickers.length, 0, 'stickers must be workspace-isolated via PG RLS');

      // --- 2. Live PG16 Scripts Store: Groups, Items, Pin, Use, ETag 304, RBAC ---
      const sg = await reqJson(base, 'POST', '/api/site/scripts/groups', { cookie: mangoCookie, body: { zone: 'mango', name: 'VIP跟进' } });
      assert.equal(sg.status, 200);
      const sc = await reqJson(base, 'POST', '/api/site/scripts/item', {
        cookie: mangoCookie,
        body: { zone: 'mango', groupId: sg.json.group.id, title: '发货通知', body: 'Your order has shipped!', shortcut: 'ship' },
      });
      assert.equal(sc.status, 200);
      const pinRes = await reqJson(base, 'POST', '/api/site/scripts/pin', { cookie: mangoCookie, body: { id: sc.json.item.id, pinned: true } });
      assert.equal(pinRes.json.item.pinned, true);
      const useRes = await reqJson(base, 'POST', '/api/site/scripts/use', { cookie: yangCookie, body: { id: sc.json.item.id } });
      assert.equal(useRes.json.item.useCount, 1);
      const forbidEdit = await reqJson(base, 'POST', '/api/site/scripts/item', {
        cookie: yangCookie,
        body: { id: sc.json.item.id, zone: 'mango', title: 'Hijack', body: 'No' },
      });
      assert.equal(forbidEdit.status, 403, 'yang cannot overwrite mango script');
      const scrList = await reqJson(base, 'GET', '/api/site/scripts', { cookie: mangoCookie });
      assert.equal(scrList.status, 200);
      assert.equal(scrList.json.items.length, 1);
      const etagScr = scrList.headers.get('etag');
      const scr304 = await reqJson(base, 'GET', '/api/site/scripts', { cookie: mangoCookie, headers: { 'If-None-Match': etagScr } });
      assert.equal(scr304.status, 304);

      // --- 3. Live PG16 Materials Store + POST /api/wa/send-material (ZERO materials.db!) ---
      const mg = await reqJson(base, 'POST', '/api/site/materials/groups', { cookie: mangoCookie, body: { zone: 'public', name: 'COA报告' } });
      assert.equal(mg.status, 200);
      const matMeta = JSON.stringify({ zone: 'public', groupId: mg.json.group.id, type: 'image', title: 'RT10 COA', fileName: 'coa.png', fileType: 'image/png', thumbBytes: PNG_1X1.length, thumbType: 'image/png' });
      const matPayload = Buffer.concat([Buffer.from(matMeta + '\n'), PNG_1X1, PNG_1X1]);
      const matUp = await fetch(base + '/api/site/materials/item', {
        method: 'POST',
        headers: { Cookie: mangoCookie, 'Content-Type': 'application/octet-stream' },
        body: matPayload,
      });
      assert.equal(matUp.status, 200);
      const matJson = await matUp.json();
      assert.equal(matJson.item.hasThumb, true);

      const matFile = await fetch(`${base}/api/site/materials/file?id=${encodeURIComponent(matJson.item.id)}&thumb=1`, { headers: { Cookie: mangoCookie } });
      assert.equal(matFile.status, 200);
      assert.equal(Buffer.from(await matFile.arrayBuffer()).equals(PNG_1X1), true);

      // Send material via WhatsApp -> reads metadata directly from PG v3_materials!
      const sendMat = await reqJson(base, 'POST', '/mango/api/wa/send-material', {
        cookie: mangoCookie,
        body: { account: 'accM1', to: '17873156274@c.us', materialId: matJson.item.id, caption: 'Here is COA', requestId: 'req_m4a_mat_1' },
      });
      assert.equal(sendMat.status, 200);
      assert.equal(gwFiles.length, 1);
      assert.equal(gwFiles[0].caption, 'Here is COA');

      // --- 4. Supervisor Overview, WA Slots, & Tech Overview read live from PG16 ---
      await mangoSite.pgBridge.writeSystemDoc('mango', { baseVersion: 0, set: { waCursor: 2, customers: [{ id: 'c1', name: 'Gianna' }] }, by: 'mango' });
      const ov = await reqJson(base, 'GET', '/api/auth/sites/overview', { cookie: adminCookie });
      assert.equal(ov.status, 200);
      const mOv = ov.json.sites.find(s => s.siteId === 'mango');
      assert.equal(mOv.waStatus, 'online');
      assert.equal(mOv.todayWebSentCount, 2, 'must count outbox send + material send from PG v3_wa_sent');

      const slotsRes = await reqJson(base, 'GET', '/api/auth/wa-slots', { cookie: adminCookie });
      assert.equal(slotsRes.status, 200);
      const mSlots = slotsRes.json.sites.find(s => s.siteId === 'mango');
      assert.equal(mSlots.accountCount, 1);

      const techOv = await reqJson(base, 'GET', '/tech/api/site/tech/overview', { cookie: techCookie });
      assert.equal(techOv.status, 200);
      const mTech = techOv.json.ops.sites.find(s => s.siteId === 'mango');
      assert.equal(mTech.accountCount, 1);
      assert.ok(mTech.eventCount >= 3);
      assert.equal(mTech.waStatus, 'online', 'tech overview must read live/PG event status accurately');

      // --- 5. Shadow Sync preserves PG live WA/scripts/materials with 0 drift ---
      const syncRes = await reqJson(base, 'POST', '/api/v3/shadow/sync', { cookie: adminCookie, body: {} });
      assert.equal(syncRes.status, 200);
      assert.equal(syncRes.json.report.parity.driftCount, 0);
      for (const k of ['workspaceDocs', 'waAccounts', 'waChats', 'waEvents', 'scripts', 'materials']) {
        const chk = syncRes.json.report.parity.checks.find(x => x.key === k);
        assert.equal(chk.mode, 'pg_live', `${k} must be marked pg_live`);
        assert.equal(chk.ok, true);
      }

      // --- 6. Health Audit discovers ALL sub-sites from PG with ZERO site-*.db & ZERO wa-*.db! ---
      const dirAudit = healthAudit.auditDataDir(dir);
      assert.equal(dirAudit.sites.length, 0, 'local dir has zero site-*.db and zero wa-*.db');
      const pgAudit = await healthAudit.auditPgShadow(process.env, { dataDir: dir, siteReports: dirAudit.sites });
      assert.equal(pgAudit.ok, true);
      assert.ok(dirAudit.sites.some(s => s.site === 'mango') && dirAudit.sites.some(s => s.site === 'yang'), 'health-audit must auto-discover mango and yang from PG');
      const mAudit = dirAudit.sites.find(s => s.site === 'mango');
      assert.equal(mAudit.version, 1);
      assert.equal(mAudit.waCursor, 2);
      assert.ok(mAudit.waMaxSeq >= 3);
      assert.equal(mAudit.waAccounts, 1);
      assert.deepEqual(mAudit.errors, []);

      // Corrupt waCursor > waMaxSeq in PG and prove health-audit catches it with zero local DBs!
      await mangoSite.pgBridge.writeSystemDoc('mango', { baseVersion: 1, set: { waCursor: 9999 }, by: 'test' });
      const dirAuditBad = healthAudit.auditDataDir(dir);
      await healthAudit.auditPgShadow(process.env, { dataDir: dir, siteReports: dirAuditBad.sites });
      assert.ok(dirAuditBad.sites.find(s => s.site === 'mango').errors.some(e => e.includes('pg waCursor(9999) > waMaxSeq')));

      // FINAL PROOF: STILL ZERO legacy DB files created on disk during the entire Wave M4A test!
      assertZeroLegacyDbs(dir, 'end_of_test');
    } finally {
      server?.closeAllConnections?.();
      mockOpenwa.closeAllConnections?.();
      await new Promise(r => (server ? server.close(r) : r()));
      await new Promise(r => mockOpenwa.close(r));
      mangoWa?.close();
      yangWa?.close();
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
