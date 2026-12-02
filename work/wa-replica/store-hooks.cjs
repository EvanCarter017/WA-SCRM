// Storefront deep-link jump audit log store (WA_SCRM_DATA_DIR/store-events.db).
// Records masked, zero-PII jump outcomes when agents click a storefront phone icon to jump into SCRM
// (#new-customer?phone=... -> created | existing | unregistered). No external API tokens required.
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const OUTCOMES = new Set(['created', 'existing', 'unregistered']);
const EVENTS = new Set(['abandoned_checkout', 'order_created', 'order_paid', 'general']);

function normalizeDigits(raw) {
  return String(raw || '').replace(/[^\d]/g, '');
}

function maskPhone(raw) {
  const d = normalizeDigits(raw);
  if (!d) return '';
  if (d.length <= 6) return '+' + d.slice(0, 2) + '****';
  return '+' + d.slice(0, Math.min(4, d.length - 4)) + '****' + d.slice(-3);
}

function cleanStr(val, max = 80) {
  if (val === undefined || val === null) return '';
  return String(val).replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);
}

function create({ dir, now = () => Date.now() }) {
  const file = path.join(dir, 'store-events.db');
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS store_jumps (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id TEXT NOT NULL,
      username TEXT NOT NULL DEFAULT '',
      event_type TEXT NOT NULL DEFAULT 'general',
      outcome TEXT NOT NULL,
      phone_mask TEXT NOT NULL DEFAULT '',
      order_number TEXT NOT NULL DEFAULT '',
      amount TEXT NOT NULL DEFAULT '',
      currency TEXT NOT NULL DEFAULT '',
      store_name TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_store_jumps_created ON store_jumps(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_store_jumps_site ON store_jumps(site_id, seq DESC);
  `);

  function record({ siteId, username = '', event = 'general', outcome = 'created', phone = '', orderNumber = '', amount = '', currency = '', store = '', source = '' }) {
    const cleanSite = cleanStr(siteId, 40).toLowerCase();
    const cleanOutcome = OUTCOMES.has(outcome) ? outcome : '';
    if (!cleanSite || !cleanOutcome) {
      throw Object.assign(new Error('invalid-request'), { code: 'invalid-request', status: 400 });
    }
    const cleanEvent = EVENTS.has(event) ? event : 'general';
    const createdAt = new Date(now()).toISOString();
    const phoneMask = maskPhone(phone);
    const info = db.prepare(`INSERT INTO store_jumps
      (site_id, username, event_type, outcome, phone_mask, order_number, amount, currency, store_name, source, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      cleanSite,
      cleanStr(username, 60),
      cleanEvent,
      cleanOutcome,
      phoneMask,
      cleanStr(orderNumber, 48),
      cleanStr(amount, 24),
      cleanStr(currency, 12).toUpperCase(),
      cleanStr(store, 80),
      cleanStr(source, 40),
      createdAt
    );
    return { ok: true, seq: Number(info.lastInsertRowid), createdAt };
  }

  function recentLogs(limit = 50) {
    const lim = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
    return db.prepare('SELECT seq, site_id, username, event_type, outcome, phone_mask, order_number, amount, currency, store_name, source, created_at FROM store_jumps ORDER BY seq DESC LIMIT ?').all(lim).map(r => ({
      seq: r.seq,
      siteId: r.site_id,
      username: r.username,
      event: r.event_type,
      outcome: r.outcome,
      phoneMask: r.phone_mask,
      orderNumber: r.order_number,
      amount: r.amount,
      currency: r.currency,
      store: r.store_name,
      source: r.source,
      createdAt: r.created_at,
    }));
  }

  function stats() {
    const since24h = new Date(now() - 24 * 3600 * 1000).toISOString();
    const row = db.prepare(`SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN outcome = 'created' THEN 1 ELSE 0 END) AS created,
      SUM(CASE WHEN outcome = 'existing' THEN 1 ELSE 0 END) AS existing,
      SUM(CASE WHEN outcome = 'unregistered' THEN 1 ELSE 0 END) AS unregistered,
      SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS last24h,
      COUNT(DISTINCT site_id) AS sites
      FROM store_jumps`).get(since24h);
    return {
      total: Number(row?.total) || 0,
      created: Number(row?.created) || 0,
      existing: Number(row?.existing) || 0,
      unregistered: Number(row?.unregistered) || 0,
      last24h: Number(row?.last24h) || 0,
      sites: Number(row?.sites) || 0,
    };
  }

  function close() {
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
    try { db.close(); } catch {}
  }

  return { record, recentLogs, stats, close };
}

module.exports = { create, maskPhone };
