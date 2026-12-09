'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openCrmDb } = require('./crm-hub-db.cjs');
const { createMailSyncApi } = require('./crm-mail-sync-api.cjs');
const { signGetHeaders, signPostHeaders } = require('./crm-hub-shared.cjs');

const SECRET = 'test-mail-sync-secret';

function setup(secret = SECRET) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-sync-test-'));
  const db = openCrmDb(path.join(dir, 'crm.db'));
  const api = createMailSyncApi({ db, secret });
  const now = '2026-01-01T00:00:00.000Z';
  const addCust = (id, email, extra = {}) => db.prepare(`
    INSERT INTO crm_customers(id, name, primary_email, tier, tags_json, notes, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, extra.name || 'Name ' + id, email, extra.tier || 'D', JSON.stringify(extra.tags || []), extra.notes || '', now, now);
  return { dir, db, api, addCust, cleanup: () => { try { db.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); } };
}

function call(api, method, url, { body, headers, secret = SECRET } = {}) {
  const pathname = new URL(url, 'http://x').pathname;
  const raw = body === undefined ? '' : JSON.stringify(body);
  const h = headers || (method === 'GET' ? signGetHeaders(secret, url) : signPostHeaders(secret, raw, 'evt1'));
  const req = { method, url, headers: Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v])) };
  return new Promise((resolve) => {
    const res = {
      writeHead(status) { this.status = status; },
      end(data) { resolve({ status: this.status, json: JSON.parse(data) }); },
    };
    api.handle(req, res, pathname, method === 'POST' ? raw : undefined);
  });
}

function snapshot(db, tables) {
  return JSON.stringify(tables.map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all()));
}

test('signing: valid, stale, bad signature, missing, not configured', async () => {
  const s = setup();
  try {
    assert.equal((await call(s.api, 'GET', '/api/mail-sync/customers')).status, 200);
    const stale = signGetHeaders(SECRET, '/api/mail-sync/customers', Math.floor(Date.now() / 1000) - 1000);
    const r1 = await call(s.api, 'GET', '/api/mail-sync/customers', { headers: stale });
    assert.equal(r1.status, 401); assert.equal(r1.json.code, 'TIMESTAMP_EXPIRED');
    const r2 = await call(s.api, 'GET', '/api/mail-sync/customers', { secret: 'wrong' });
    assert.equal(r2.status, 401); assert.equal(r2.json.code, 'SIGNATURE_MISMATCH');
    const r3 = await call(s.api, 'GET', '/api/mail-sync/customers', { headers: {} });
    assert.equal(r3.status, 401);
    // POST signed over a different body
    const h = signPostHeaders(SECRET, '{"events":[]}', 'e');
    const r4 = await call(s.api, 'POST', '/api/mail-sync/suppressions', { body: { events: [{ email: 'a@b.co' }] }, headers: h });
    assert.equal(r4.status, 401);
    const nc = createMailSyncApi({ db: s.db, secret: '' });
    const r5 = await call(nc, 'GET', '/api/mail-sync/customers');
    assert.equal(r5.status, 503); assert.equal(r5.json.code, 'MAIL_SYNC_NOT_CONFIGURED');
    assert.equal(s.api.handles('/api/mail-sync/todos'), true);
    assert.equal(s.api.handles('/api/mail-sync/other'), false);
  } finally { s.cleanup(); }
});

test('customers: shape, normalisation, paging, has_wa_chat', async () => {
  const s = setup();
  try {
    s.addCust('c1', '  Alice@Example.COM ', { tier: 'A', tags: ['vip'], notes: 'x'.repeat(600) });
    s.addCust('c2', 'bob@example.com');
    s.addCust('c3', '');
    s.addCust('c4', 'dan@example.com');
    s.db.prepare(`INSERT INTO crm_wa_touchpoints(customer_id, site_id, wa_chat_id, last_message_at) VALUES ('c1','default','chat1','2026-01-01T00:00:00.000Z')`).run();
    s.db.prepare(`INSERT INTO crm_wa_touchpoints(customer_id, site_id, wa_chat_id) VALUES ('c2','default',NULL)`).run();
    const r = await call(s.api, 'GET', '/api/mail-sync/customers?limit=2');
    assert.equal(r.status, 200);
    assert.equal(r.json.items.length, 2);
    assert.equal(r.json.done, false);
    assert.deepEqual(r.json.next, { after_id: 'c2' });
    const a = r.json.items[0];
    assert.equal(a.primary_email, 'alice@example.com');
    assert.equal(a.tier, 'A'); assert.equal(a.has_wa_chat, true);
    assert.deepEqual(a.tags, ['vip']); assert.equal(a.notes.length, 500);
    assert.equal(r.json.items[1].has_wa_chat, false);
    const r2 = await call(s.api, 'GET', '/api/mail-sync/customers?limit=2&after_id=c2');
    assert.deepEqual(r2.json.items.map((i) => i.id), ['c4']);
    assert.equal(r2.json.done, true);
    for (const k of ['id', 'primary_email', 'name', 'tier', 'customer_status', 'last_contact_at', 'last_contact_channel', 'has_wa_chat', 'tags', 'notes', 'updated_at']) assert.ok(k in a, k);
  } finally { s.cleanup(); }
});

test('suppressions: post insert/ignore/invalid, get paging, echo exclusion', async () => {
  const s = setup();
  try {
    s.db.prepare(`INSERT INTO crm_email_suppressions(email, store_id, reason, source, actor, created_at) VALUES ('wa@x.com','s1','unsub','manual','agent','2026-01-01T00:00:00.000Z')`).run();
    const body = { events: [
      { email: ' Mail1@Example.com ', reason: 'unsubscribe', occurred_at: '2026-01-02T00:00:00Z' },
      { email: 'mail1@example.com', reason: 'again', occurred_at: '2026-01-03T00:00:00Z' },
      { email: 'not-an-email', reason: 'x', occurred_at: '2026-01-02T00:00:00Z' },
      { email: 'ok@example.com', reason: 'x', occurred_at: 'garbage' },
    ] };
    const r = await call(s.api, 'POST', '/api/mail-sync/suppressions', { body });
    assert.deepEqual(r.json, { ok: true, inserted: 1, ignored: 1, invalid: 2 });
    const row = s.db.prepare(`SELECT * FROM crm_email_suppressions WHERE email='mail1@example.com'`).get();
    assert.equal(row.store_id, ''); assert.equal(row.source, 'vialcove_mail'); assert.equal(row.actor, 'mail-center');
    assert.equal(row.created_at, '2026-01-02T00:00:00.000Z');
    const big = await call(s.api, 'POST', '/api/mail-sync/suppressions', { body: { events: new Array(501).fill({}) } });
    assert.equal(big.status, 422);
    const all = await call(s.api, 'GET', '/api/mail-sync/suppressions');
    assert.deepEqual(all.json.items.map((i) => i.email), ['wa@x.com', 'mail1@example.com']);
    const ex = await call(s.api, 'GET', '/api/mail-sync/suppressions?exclude_source=vialcove_mail');
    assert.deepEqual(ex.json.items.map((i) => i.email), ['wa@x.com']);
    const p1 = await call(s.api, 'GET', '/api/mail-sync/suppressions?limit=1');
    assert.equal(p1.json.done, false);
    const p2 = await call(s.api, 'GET', `/api/mail-sync/suppressions?limit=1&after_created=${encodeURIComponent(p1.json.next.after_created)}&after_email=${encodeURIComponent(p1.json.next.after_email)}`);
    assert.deepEqual(p2.json.items.map((i) => i.email), ['mail1@example.com']);
    assert.equal(p2.json.done, true);
  } finally { s.cleanup(); }
});

test('todos: created once per ticket_ref, NO_CUSTOMER, priority and badge, other tables untouched', async () => {
  const s = setup();
  try {
    s.addCust('c1', 'Buyer@Example.com');
    const body = { email: 'buyer@example.COM', intent: 'BUY_QUOTE', title: '', summary_zh: '客户想要报价', ticket_ref: 'T-1', occurred_at: '2026-01-05T00:00:00Z' };
    const watch = ['crm_customers', 'crm_email_suppressions', 'crm_wa_touchpoints'];
    const before = snapshot(s.db, watch);
    const r = await call(s.api, 'POST', '/api/mail-sync/todos', { body });
    assert.equal(r.json.created, true);
    const todo = s.db.prepare(`SELECT * FROM crm_todos WHERE id = ?`).get(r.json.todo_id);
    assert.equal(todo.kind, 'manual'); assert.equal(todo.priority, 'high'); assert.equal(todo.badge, '邮件高意向');
    assert.equal(todo.status, 'active'); assert.equal(todo.customer_id, 'c1'); assert.equal(todo.title, '客户回信：想要报价');
    assert.equal(JSON.parse(todo.detail_json).ticketRef, 'T-1');
    assert.equal(JSON.parse(todo.detail_json).summary, '客户想要报价');
    const again = await call(s.api, 'POST', '/api/mail-sync/todos', { body });
    assert.equal(again.json.created, false); assert.equal(again.json.todo_id, r.json.todo_id);
    const other = await call(s.api, 'POST', '/api/mail-sync/todos', { body: { ...body, ticket_ref: 'T-2', title: 'x'.repeat(300) } });
    assert.equal(other.json.created, true);
    assert.equal(s.db.prepare(`SELECT title FROM crm_todos WHERE id=?`).get(other.json.todo_id).title.length, 120);
    const none = await call(s.api, 'POST', '/api/mail-sync/todos', { body: { ...body, email: 'nobody@example.com' } });
    assert.deepEqual(none.json, { ok: true, created: false, reason: 'NO_CUSTOMER' });
    assert.equal((await call(s.api, 'POST', '/api/mail-sync/todos', { body: { ...body, intent: 'OTHER' } })).status, 422);
    assert.equal(s.db.prepare(`SELECT COUNT(*) n FROM crm_todos`).get().n, 2);
    assert.equal(snapshot(s.db, watch), before);
  } finally { s.cleanup(); }
});

test('todos: assigned_site from owner, else latest touchpoint, else empty; visible to a bound user', async () => {
  const s = setup();
  try {
    const mk = (ref, email) => call(s.api, 'POST', '/api/mail-sync/todos', { body: { email, intent: 'BUY_QUOTE', ticket_ref: ref, occurred_at: '2026-01-05T00:00:00Z' } });
    const site = (r) => s.db.prepare(`SELECT assigned_site, store_id FROM crm_todos WHERE id = ?`).get(r.json.todo_id);
    s.addCust('o1', 'owner@example.com');
    s.db.prepare(`UPDATE crm_customers SET assigned_owner = ' guanghui ' WHERE id = 'o1'`).run();
    s.db.prepare(`INSERT INTO crm_wa_touchpoints(customer_id, site_id, wa_chat_id, last_message_at) VALUES ('o1','other','c','2026-01-09T00:00:00Z')`).run();
    const a = site(await mk('A', 'owner@example.com'));
    assert.equal(a.assigned_site, 'guanghui'); assert.equal(a.store_id, '');

    s.addCust('t1', 'tp@example.com');
    s.db.prepare(`INSERT INTO crm_wa_touchpoints(customer_id, site_id, wa_chat_id, last_message_at) VALUES ('t1','old','c1','2026-01-01T00:00:00Z'), ('t1','newest','c2','2026-01-08T00:00:00Z')`).run();
    assert.equal(site(await mk('B', 'tp@example.com')).assigned_site, 'newest');

    s.addCust('n1', 'none@example.com');
    assert.equal(site(await mk('C', 'none@example.com')).assigned_site, '');

    // same WHERE shape as listTodos for a store-bound user
    const visible = (userSite) => s.db.prepare(`
      SELECT t.id FROM crm_todos t JOIN crm_customers c ON c.id = t.customer_id
      WHERE t.status = 'active' AND (0 OR t.assigned_site = ?)`).all(userSite).map((r) => r.id);
    assert.equal(visible('guanghui').length, 1);
    assert.equal(visible('newest').length, 1);
    assert.equal(visible('default').length, 0);
  } finally { s.cleanup(); }
});
