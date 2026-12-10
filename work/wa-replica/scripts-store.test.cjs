const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');
const { create } = require('./site-api.cjs');
const { openScripts } = require('./scripts-store.cjs');

async function startServer(dir) {
  const api = create({ dir, siteId: 'master' });
  await api.auth.createUser({ username: 'admin', name: '主管', role: 'supervisor', password: 'AdminPassword123', mustChange: false });
  await api.auth.createUser({ username: 'tech', name: '运维', role: 'tech', password: 'TechPassword123', mustChange: false });
  await api.auth.createUser({ username: 'yang', name: '阳', role: 'agent', site: 'yang', password: 'AgentPassword123', mustChange: false });
  await api.auth.createUser({ username: 'lijun', name: '李军', role: 'agent', site: 'lijun', password: 'AgentPassword123', mustChange: false });
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    api.handle(req, res, pathname);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  async function login(username, password) {
    const res = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(res.status, 200);
    return res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  }
  async function req(cookie, method, url, { json, headers = {} } = {}) {
    const h = { Cookie: cookie, ...headers };
    let body;
    if (json !== undefined) {
      h['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    }
    const res = await fetch(base + url, { method, headers: h, body });
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, json: parsed, text };
  }
  return {
    base,
    api,
    login,
    req,
    close: () => new Promise((resolve) => server.close(() => { api.close(); resolve(); })),
  };
}

test('scripts library: zones, permissions, shortcut validation, pin/use ranking, ETag 304, and tech 403', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-scrm-scripts-'));
  const srv = await startServer(dir);
  try {
    const cAdmin = await srv.login('admin', 'AdminPassword123');
    const cTech = await srv.login('tech', 'TechPassword123');
    const cYang = await srv.login('yang', 'AgentPassword123');
    const cLijun = await srv.login('lijun', 'AgentPassword123');

    // 1. Tech role is strictly forbidden from Scripts Library
    const techList = await srv.req(cTech, 'GET', '/api/site/scripts');
    assert.equal(techList.status, 403);

    // 2. Initial zones match Materials model (public + own + colleagues) & ETag 304 works
    const initYang = await srv.req(cYang, 'GET', '/api/site/scripts');
    assert.equal(initYang.status, 200);
    assert.equal(initYang.json.myZone, 'yang');
    assert.deepEqual(initYang.json.zones.map((z) => z.id), ['public', 'yang', 'lijun']);
    assert.equal(initYang.json.zones.find((z) => z.id === 'public').editable, true);
    assert.equal(initYang.json.zones.find((z) => z.id === 'yang').editable, true);
    assert.equal(initYang.json.zones.find((z) => z.id === 'lijun').editable, false);

    const etag = initYang.headers.get('etag');
    const notMod = await srv.req(cYang, 'GET', '/api/site/scripts', { headers: { 'If-None-Match': etag } });
    assert.equal(notMod.status, 304);

    // 3. Create group in public and own folder; colleague cannot write in Yang's folder
    const pubGrp = await srv.req(cYang, 'POST', '/api/site/scripts/groups', { json: { zone: 'public', name: '发货与物流', note: '高频追踪回复' } });
    assert.equal(pubGrp.status, 200);
    const yangGrp = await srv.req(cYang, 'POST', '/api/site/scripts/groups', { json: { zone: 'yang', name: '弃单挽回' } });
    assert.equal(yangGrp.status, 200);
    const forbiddenGrp = await srv.req(cLijun, 'POST', '/api/site/scripts/groups', { json: { zone: 'yang', name: '越权分组' } });
    assert.equal(forbiddenGrp.status, 403);

    // 4. Shortcut validation: invalid shortcut rejected with 400 invalid-shortcut
    const badSc = await srv.req(cYang, 'POST', '/api/site/scripts/item', {
      json: { zone: 'public', title: '坏快捷码', body: 'Hello', shortcut: '/bad code!' },
    });
    assert.equal(badSc.status, 400);
    assert.equal(badSc.json.error, 'invalid-shortcut');

    // 5. Create two scripts (shortcut normalized without leading slash + lowercase)
    const s1 = await srv.req(cYang, 'POST', '/api/site/scripts/item', {
      json: {
        zone: 'public',
        groupId: pubGrp.json.group.id,
        title: 'FedEx 时效安抚',
        cnSummary: '告知客户 5 天直达',
        body: 'Hi {{客户名}}, I am {{顾问名}} from {{店铺名}}. Your FedEx parcel arrives in 5 days.',
        shortcut: '/Ship5',
        tags: ['物流', 'FedEx'],
        pinned: false,
      },
    });
    assert.equal(s1.status, 200);
    assert.equal(s1.json.item.shortcut, 'ship5');
    assert.equal(s1.json.item.cnSummary, '告知客户 5 天直达');

    const s2 = await srv.req(cYang, 'POST', '/api/site/scripts/item', {
      json: {
        zone: 'yang',
        groupId: yangGrp.json.group.id,
        title: '弃单温和跟进',
        cnSummary: '提醒未完成结账并提供帮助',
        body: 'Hi {{客户名}}, noticed your cart is waiting — happy to help!',
        shortcut: 'ab1',
        pinned: false,
      },
    });
    assert.equal(s2.status, 200);

    // 6. Colleague CAN read Yang's script and recordUse (bumps ranking), CANNOT edit/pin/delete Yang's script
    const useByColleague = await srv.req(cLijun, 'POST', '/api/site/scripts/use', { json: { id: s2.json.item.id } });
    assert.equal(useByColleague.status, 200);
    assert.equal(useByColleague.json.item.useCount, 1);

    const badPin = await srv.req(cLijun, 'POST', '/api/site/scripts/pin', { json: { id: s2.json.item.id, pinned: true } });
    assert.equal(badPin.status, 403);
    const badDel = await srv.req(cLijun, 'DELETE', '/api/site/scripts/item', { json: { ids: [s2.json.item.id] } });
    assert.equal(badDel.status, 403);

    // 7. Pinning s1 floats it above higher-useCount s2
    const pinRes = await srv.req(cLijun, 'POST', '/api/site/scripts/pin', { json: { id: s1.json.item.id, pinned: true } });
    assert.equal(pinRes.status, 200);
    assert.equal(pinRes.json.item.pinned, true);

    const listed = await srv.req(cLijun, 'GET', '/api/site/scripts');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.json.items.map((x) => x.id), [s1.json.item.id, s2.json.item.id]);

    // 8. Supervisor can move Yang's script to public and delete items
    const moved = await srv.req(cAdmin, 'POST', '/api/site/scripts/move', { json: { ids: [s2.json.item.id], zone: 'public', groupId: '' } });
    assert.equal(moved.status, 200);
    assert.equal(moved.json.moved, 1);

    const delGrp = await srv.req(cYang, 'DELETE', '/api/site/scripts/groups', { json: { id: yangGrp.json.group.id } });
    assert.equal(delGrp.status, 200);

    const delItem = await srv.req(cAdmin, 'DELETE', '/api/site/scripts/item', { json: { ids: [s2.json.item.id] } });
    assert.equal(delItem.status, 200);
    assert.equal(delItem.json.deleted, 1);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scripts library: lossless one-time auto-migration of legacy type=text rows from materials.db', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-scrm-scripts-mig-'));
  let store1 = null;
  let store2 = null;
  try {
    // Seed a legacy materials.db matching materials-store.cjs schema with 1 group, 1 text item, and 1 image item
    const matDb = new DatabaseSync(path.join(dir, 'materials.db'));
    matDb.exec(`
      CREATE TABLE material_meta (key TEXT PRIMARY KEY, val TEXT NOT NULL);
      CREATE TABLE material_groups (
        id TEXT PRIMARY KEY, zone TEXT NOT NULL, name TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL, created_by_name TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE materials (
        id TEXT PRIMARY KEY, zone TEXT NOT NULL, group_id TEXT NOT NULL DEFAULT '', type TEXT NOT NULL,
        title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
        file_name TEXT NOT NULL DEFAULT '', file_mime TEXT NOT NULL DEFAULT '', file_size INTEGER NOT NULL DEFAULT 0,
        file_sha TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL, created_by_name TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
    `);
    const now = '2026-12-10T10:00:00.000Z';
    matDb.prepare(`INSERT INTO material_meta VALUES ('version', '1')`).run();
    matDb.prepare(`INSERT INTO material_groups VALUES ('mg_old1','public','售前话术','老分组','yang','阳',?,?)`).run(now, now);
    matDb.prepare(`INSERT INTO materials VALUES ('m_txt1','public','mg_old1','text','首单折扣话术','Use code VIP10 for 10% off!','','',0,'','yang','阳',?,?)`).run(now, now);
    matDb.prepare(`INSERT INTO materials VALUES ('m_img1','public','mg_old1','image','产品图','','a.png','image/png',10,'abc','yang','阳',?,?)`).run(now, now);
    matDb.close();

    // Opening scripts-store automatically migrates m_txt1 + its group into scripts.db once
    const me = { username: 'yang', name: '阳', role: 'agent', site: 'yang' };
    store1 = openScripts({ dir });
    const snap1 = store1.list(me, [me]);
    assert.equal(snap1.items.length, 1);
    assert.equal(snap1.items[0].title, '首单折扣话术');
    assert.equal(snap1.items[0].body, 'Use code VIP10 for 10% off!');
    assert.equal(snap1.groups.length, 1);
    assert.equal(snap1.groups[0].name, '售前话术');
    assert.equal(snap1.items[0].groupId, snap1.groups[0].id);
    store1.close();
    store1 = null;

    // Reopening is idempotent (no duplicate rows) and original image stays untouched in materials.db
    store2 = openScripts({ dir });
    const snap2 = store2.list(me, [me]);
    assert.equal(snap2.items.length, 1);
    store2.close();
    store2 = null;

    const verifyMat = new DatabaseSync(path.join(dir, 'materials.db'));
    const remain = verifyMat.prepare('SELECT id, type FROM materials').all();
    verifyMat.close();
    assert.deepEqual(remain.map((r) => r.id), ['m_img1']);
  } finally {
    try { store1?.close(); } catch {}
    try { store2?.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
