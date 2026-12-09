'use strict';
// Plan 093: signed server-to-server API for the VialCove Mail Center.
const crypto = require('node:crypto');
const { verifyHmacRequest, normalizeMediaBuyer } = require('./crm-hub-shared.cjs');

const PREFIX = '/api/mail-sync/';
const ROUTES = new Set(['customers', 'suppressions', 'todos']);
const MAX_BODY = 1024 * 1024;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > MAX_BODY) { reject(Object.assign(new Error('too-large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function clampLimit(raw) {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return 500;
  return Math.min(n, 1000);
}

function normEmail(v) {
  const e = String(v || '').trim().toLowerCase();
  return e.length > 0 && e.length <= 254 && EMAIL_RE.test(e) ? e : '';
}

function parseTags(raw) {
  try { const a = JSON.parse(raw || '[]'); return Array.isArray(a) ? a : []; } catch { return []; }
}

function createMailSyncApi({ db, secret }) {
  function handles(pathname) {
    return pathname.startsWith(PREFIX) && ROUTES.has(pathname.slice(PREFIX.length));
  }

  function listCustomers(q) {
    const afterId = String(q.get('after_id') || '');
    const limit = clampLimit(q.get('limit'));
    const rows = db.prepare(`
      SELECT c.id, lower(trim(c.primary_email)) AS email, c.name, c.tier, c.customer_status,
             c.last_contact_at, c.last_contact_channel, c.tags_json, c.notes, c.updated_at,
             EXISTS(SELECT 1 FROM crm_wa_touchpoints t WHERE t.customer_id = c.id AND COALESCE(t.wa_chat_id, '') <> '') AS has_wa
      FROM crm_customers c
      WHERE trim(COALESCE(c.primary_email, '')) <> '' AND c.id > ?
      ORDER BY c.id LIMIT ?
    `).all(afterId, limit + 1);
    const done = rows.length <= limit;
    const page = rows.slice(0, limit);
    const items = page.map((r) => ({
      id: r.id,
      primary_email: r.email,
      name: r.name,
      tier: r.tier,
      customer_status: r.customer_status,
      last_contact_at: r.last_contact_at,
      last_contact_channel: r.last_contact_channel,
      has_wa_chat: Boolean(r.has_wa),
      tags: parseTags(r.tags_json),
      notes: String(r.notes || '').slice(0, 500),
      updated_at: r.updated_at,
    }));
    return { items, next: { after_id: items.length ? items[items.length - 1].id : afterId }, done };
  }

  function listSuppressions(q) {
    const afterCreated = String(q.get('after_created') || '');
    const afterEmail = String(q.get('after_email') || '');
    const limit = clampLimit(q.get('limit'));
    const excl = q.get('exclude_source') === 'vialcove_mail';
    const rows = db.prepare(`
      SELECT email, store_id, reason, source, created_at FROM crm_email_suppressions
      WHERE (created_at > ? OR (created_at = ? AND email > ?))
        ${excl ? "AND source <> 'vialcove_mail'" : ''}
      ORDER BY created_at, email LIMIT ?
    `).all(afterCreated, afterCreated, afterEmail, limit + 1);
    const done = rows.length <= limit;
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    return {
      items,
      next: { after_created: last ? last.created_at : afterCreated, after_email: last ? last.email : afterEmail },
      done,
    };
  }

  function postSuppressions(body) {
    const events = Array.isArray(body.events) ? body.events : null;
    if (!events || events.length > 500) return { status: 422, out: { ok: false, code: 'INVALID_EVENTS' } };
    const ins = db.prepare(`
      INSERT OR IGNORE INTO crm_email_suppressions(email, store_id, reason, source, actor, created_at)
      VALUES (?, '', ?, 'vialcove_mail', 'mail-center', ?)
    `);
    let inserted = 0, ignored = 0, invalid = 0;
    db.exec('BEGIN');
    try {
      for (const ev of events) {
        const email = normEmail(ev && ev.email);
        const t = Date.parse(ev && ev.occurred_at);
        if (!email || !Number.isFinite(t)) { invalid++; continue; }
        const r = ins.run(email, String(ev.reason || '').slice(0, 200), new Date(t).toISOString());
        if (r.changes > 0) inserted++; else ignored++;
      }
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
    return { status: 200, out: { ok: true, inserted, ignored, invalid } };
  }

  function postTodo(body) {
    const email = normEmail(body.email);
    const ref = String(body.ticket_ref || '').trim().slice(0, 200);
    if (!email || !ref || body.intent !== 'BUY_QUOTE') return { status: 422, out: { ok: false, code: 'INVALID_REQUEST' } };
    const cust = db.prepare(`SELECT id, assigned_owner FROM crm_customers WHERE lower(trim(primary_email)) = ? ORDER BY id LIMIT 1`).get(email);
    if (!cust) return { status: 200, out: { ok: true, created: false, reason: 'NO_CUSTOMER' } };
    const existing = db.prepare(`
      SELECT id FROM crm_todos
      WHERE customer_id = ? AND kind = 'manual' AND badge = '邮件高意向'
        AND json_extract(detail_json, '$.ticketRef') = ? LIMIT 1
    `).get(cust.id, ref);
    if (existing) return { status: 200, out: { ok: true, created: false, todo_id: existing.id } };
    const t = Date.parse(body.occurred_at);
    const occurredAt = Number.isFinite(t) ? new Date(t).toISOString() : new Date().toISOString();
    const nowIso = new Date().toISOString();
    const title = String(body.title || '').trim().slice(0, 120) || '客户回信：想要报价';
    const detail = JSON.stringify({
      source: 'mail-center',
      intent: 'BUY_QUOTE',
      ticketRef: ref,
      summary: String(body.summary_zh || '').slice(0, 1000),
    });
    let site = normalizeMediaBuyer(cust.assigned_owner);
    if (!site) {
      const tp = db.prepare(`
        SELECT site_id FROM crm_wa_touchpoints
        WHERE customer_id = ? AND trim(COALESCE(site_id, '')) <> ''
        ORDER BY last_message_at DESC LIMIT 1
      `).get(cust.id);
      site = tp ? String(tp.site_id).trim() : '';
    }
    const id = `todo_ms_${crypto.randomBytes(10).toString('hex')}`;
    db.prepare(`
      INSERT INTO crm_todos(id, customer_id, store_id, assigned_site, kind, status, priority, badge,
                            activated_at, title, detail_json, created_at, updated_at)
      VALUES (?, ?, '', ?, 'manual', 'active', 'high', '邮件高意向', ?, ?, ?, ?, ?)
    `).run(id, cust.id, site, occurredAt, title, detail, nowIso, nowIso);
    return { status: 200, out: { ok: true, created: true, todo_id: id } };
  }

  async function handle(req, res, pathname, rawBodyIn) {
    if (!secret) return sendJson(res, 503, { ok: false, code: 'MAIL_SYNC_NOT_CONFIGURED' });
    const method = String(req.method || 'GET').toUpperCase();
    const route = pathname.slice(PREFIX.length);
    try {
      const rawBody = method === 'POST' ? (rawBodyIn !== undefined ? rawBodyIn : await readBody(req)) : '';
      const v = verifyHmacRequest({ method, url: req.url, rawBody, headers: req.headers, secret });
      if (!v.ok) return sendJson(res, v.status, { ok: false, code: v.code, error: v.error });
      const q = new URL(req.url, 'http://localhost').searchParams;
      if (method === 'GET' && route === 'customers') return sendJson(res, 200, listCustomers(q));
      if (method === 'GET' && route === 'suppressions') return sendJson(res, 200, listSuppressions(q));
      if (method === 'POST' && (route === 'suppressions' || route === 'todos')) {
        let body;
        try { body = JSON.parse(rawBody || '{}'); } catch { return sendJson(res, 422, { ok: false, code: 'INVALID_JSON' }); }
        if (!body || typeof body !== 'object') return sendJson(res, 422, { ok: false, code: 'INVALID_JSON' });
        const r = route === 'suppressions' ? postSuppressions(body) : postTodo(body);
        return sendJson(res, r.status, r.out);
      }
      return sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
    } catch (err) {
      return sendJson(res, err.status || 500, { ok: false, code: 'MAIL_SYNC_ERROR', error: String(err.message || err) });
    }
  }

  return { handles, handle };
}

module.exports = { createMailSyncApi };
