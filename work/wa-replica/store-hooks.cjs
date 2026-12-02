// Standalone storefront webhook / JSON push ingestion store (WA_SCRM_DATA_DIR/store-events.db).
// Handles API token authentication, 4-tier sub-site routing (token binding, staff WhatsApp phone,
// explicit site id, or existing customer phone), idempotent deduplication, per-site event polling,
// and masked Tech Ops audit logs — with zero 409 optimistic-lock conflict against open agent pages.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const TOKEN_PREFIX = 'scrm_live_';
const RATE_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_PER_MIN = 120;
const MAX_ITEMS = 50;
const MAX_TAGS = 12;
const WA_CHECK_CACHE_MS = 10 * 60 * 1000;
const WA_CHECK_CACHE_MAX = 2000;
const WA_CHAT_RE = /^[0-9]{5,20}@(c\.us|lid)$/;

const EVENT_ALIASES = {
  abandoned_checkout: 'abandoned_checkout',
  abandoned: 'abandoned_checkout',
  abandoned_cart: 'abandoned_checkout',
  cart_abandoned: 'abandoned_checkout',
  checkout_abandoned: 'abandoned_checkout',
  checkout: 'abandoned_checkout',
  'checkouts/create': 'abandoned_checkout',
  'checkouts/update': 'abandoned_checkout',
  order_created: 'order_created',
  order: 'order_created',
  order_placed: 'order_created',
  new_order: 'order_created',
  checkout_completed: 'order_created',
  'orders/create': 'order_created',
  order_paid: 'order_paid',
  paid: 'order_paid',
  payment_succeeded: 'order_paid',
  'orders/paid': 'order_paid',
  order_cancelled: 'order_cancelled',
  order_canceled: 'order_cancelled',
  cancelled: 'order_cancelled',
  canceled: 'order_cancelled',
  refunded: 'order_cancelled',
  'orders/cancelled': 'order_cancelled',
};

const PAYMENT_STATUSES = new Set(['unpaid', 'pending', 'paid', 'refunded', 'cancelled']);

const problem = (code, status = 400, extra = {}) => Object.assign(new Error(code), { code, status, ...extra });
const hashToken = raw => crypto.createHash('sha256').update(String(raw)).digest('hex');

function normalizeDigits(raw) {
  const s = String(raw || '').replace(/@(c\.us|s\.whatsapp\.net|lid)$/i, '').replace(/[^\d]/g, '');
  return s;
}

function formatE164(raw) {
  const d = normalizeDigits(raw);
  if (d.length < 7 || d.length > 15) return '';
  return '+' + d;
}

function maskPhone(digits) {
  const d = String(digits || '');
  if (d.length <= 6) return d ? '+' + d.slice(0, 2) + '****' : '';
  return '+' + d.slice(0, Math.min(4, d.length - 4)) + '****' + d.slice(-3);
}

function cleanStr(val, max = 120) {
  if (val === undefined || val === null) return '';
  return String(val).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);
}

function cleanUrl(val) {
  const s = cleanStr(val, 500);
  if (!s) return '';
  return /^https?:\/\/\S+$/i.test(s) ? s : '';
}

function cleanAmount(val) {
  if (val === undefined || val === null || val === '') return '';
  if (typeof val === 'number' && Number.isFinite(val)) return Number(val.toFixed(2)).toString();
  const s = String(val).replace(/,/g, '').trim();
  const m = s.match(/-?\d+(?:\.\d{1,4})?/);
  if (!m) return cleanStr(val, 24);
  const n = Number(m[0]);
  return Number.isFinite(n) ? Number(n.toFixed(2)).toString() : '';
}

function cleanIsoDate(val, fallbackMs) {
  if (val !== undefined && val !== null && val !== '') {
    const d = typeof val === 'number' ? new Date(val > 1e12 ? val : val * 1000) : new Date(String(val));
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

function cleanAddress(raw) {
  if (!raw) return '';
  if (typeof raw === 'string') return cleanStr(raw, 280);
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const parts = [raw.address1 || raw.street || raw.line1, raw.address2 || raw.line2, raw.city, raw.province || raw.state, raw.zip || raw.postalCode || raw.postal_code, raw.country]
      .map(x => cleanStr(x, 80)).filter(Boolean);
    return parts.join(', ').slice(0, 280);
  }
  return '';
}

function cleanItems(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, MAX_ITEMS)) {
    if (!item || typeof item !== 'object') continue;
    const name = cleanStr(item.name || item.title || item.productName || item.product, 140);
    if (!name) continue;
    const qtyNum = Number(item.qty ?? item.quantity ?? 1);
    const qty = Number.isFinite(qtyNum) && qtyNum > 0 ? Math.min(9999, Math.round(qtyNum)) : 1;
    out.push({
      name,
      ...(cleanStr(item.sku, 60) ? { sku: cleanStr(item.sku, 60) } : {}),
      ...(cleanStr(item.variant || item.variant_title || item.spec, 80) ? { variant: cleanStr(item.variant || item.variant_title || item.spec, 80) } : {}),
      qty,
      ...(cleanAmount(item.price ?? item.unitPrice ?? item.unit_price) ? { price: cleanAmount(item.price ?? item.unitPrice ?? item.unit_price) } : {}),
    });
  }
  return out;
}

function create({ dir, auth, now = () => Date.now(), checkWaNumber = null }) {
  const file = path.join(dir, 'store-events.db');
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS store_tokens (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      token_hash TEXT UNIQUE NOT NULL,
      token_prefix TEXT NOT NULL,
      bound_site TEXT NOT NULL DEFAULT '',
      bound_wa_phone TEXT NOT NULL DEFAULT '',
      default_store TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      created_by TEXT NOT NULL,
      last_used_at TEXT,
      use_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS store_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id TEXT NOT NULL,
      account_id TEXT NOT NULL DEFAULT '',
      token_id TEXT NOT NULL DEFAULT '',
      token_name TEXT NOT NULL DEFAULT '',
      route_by TEXT NOT NULL,
      event_type TEXT NOT NULL,
      dedup_key TEXT UNIQUE,
      phone_digits TEXT NOT NULL,
      phone_mask TEXT NOT NULL,
      order_number TEXT NOT NULL DEFAULT '',
      amount TEXT NOT NULL DEFAULT '',
      currency TEXT NOT NULL DEFAULT '',
      item_count INTEGER NOT NULL DEFAULT 0,
      store_name TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL,
      received_at TEXT NOT NULL,
      applied_at TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      wa_check TEXT NOT NULL DEFAULT 'unchecked'
    );
    CREATE INDEX IF NOT EXISTS idx_store_events_site_seq ON store_events(site_id, seq);
    CREATE INDEX IF NOT EXISTS idx_store_events_received ON store_events(received_at DESC);
  `);
  const cols = new Set(db.prepare('PRAGMA table_info(store_events)').all().map(c => c.name));
  if (!cols.has('status')) db.exec("ALTER TABLE store_events ADD COLUMN status TEXT NOT NULL DEFAULT 'queued'");
  if (!cols.has('wa_check')) db.exec("ALTER TABLE store_events ADD COLUMN wa_check TEXT NOT NULL DEFAULT 'unchecked'");

  const rateBuckets = new Map();
  const waCheckCache = new Map(); // `${siteId}:${digits}` -> { at, state, whatsappId }

  function readOpenwaEnv(siteId) {
    const envPath = path.join(dir, `openwa-${siteId}.env`);
    try {
      const txt = fs.readFileSync(envPath, 'utf8');
      const vals = {};
      for (const raw of txt.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const at = line.indexOf('=');
        if (at > 0) vals[line.slice(0, at).trim()] = line.slice(at + 1).trim();
      }
      if (!vals.OPENWA_BASE_URL || !vals.OPENWA_API_KEY) return null;
      return { baseUrl: vals.OPENWA_BASE_URL.replace(/\/+$/, ''), apiKey: vals.OPENWA_API_KEY };
    } catch {
      return null;
    }
  }

  function siteWaSessions(siteId, preferredAccountId = '') {
    const waDbPath = path.join(dir, `wa-${siteId}.db`);
    if (!fs.existsSync(waDbPath)) return [];
    let wdb = null;
    try {
      wdb = new DatabaseSync(waDbPath, { readOnly: true });
      wdb.exec('PRAGMA busy_timeout = 3000');
      const rows = wdb.prepare('SELECT id, session FROM account').all();
      const ordered = rows.filter(r => r && r.session);
      if (preferredAccountId) {
        ordered.sort((a, b) => (a.id === preferredAccountId ? -1 : b.id === preferredAccountId ? 1 : 0));
      }
      return ordered;
    } catch {
      return [];
    } finally {
      try { wdb?.close(); } catch {}
    }
  }

  async function probeWaRegistration(siteId, accountId, phoneDigits) {
    const t = now();
    const cacheKey = `${siteId}:${phoneDigits}`;
    const hit = waCheckCache.get(cacheKey);
    if (hit && t - hit.at < WA_CHECK_CACHE_MS) {
      return { state: hit.state, whatsappId: hit.whatsappId };
    }
    let result = { state: 'unchecked', whatsappId: '' };
    if (typeof checkWaNumber === 'function') {
      try {
        const ans = await checkWaNumber({ siteId, accountId, phoneDigits });
        if (ans && typeof ans.exists === 'boolean') {
          const wid = ans.exists && typeof ans.whatsappId === 'string' && WA_CHAT_RE.test(ans.whatsappId) ? ans.whatsappId : '';
          result = { state: ans.exists ? 'registered' : 'unregistered', whatsappId: wid };
        }
      } catch {}
    } else {
      const cfg = readOpenwaEnv(siteId);
      const sessions = cfg ? siteWaSessions(siteId, accountId) : [];
      for (const s of sessions) {
        try {
          const res = await fetch(`${cfg.baseUrl}/api/sessions/${encodeURIComponent(s.session)}/contacts/check/${encodeURIComponent(phoneDigits)}`, {
            method: 'GET',
            headers: { 'X-API-Key': cfg.apiKey },
            signal: AbortSignal.timeout(5000),
          });
          if (res.status !== 200) continue;
          const body = await res.json().catch(() => null);
          if (body && typeof body.exists === 'boolean') {
            const wid = body.exists && typeof body.whatsappId === 'string' && WA_CHAT_RE.test(body.whatsappId) ? body.whatsappId : '';
            result = { state: body.exists ? 'registered' : 'unregistered', whatsappId: wid };
            break;
          }
        } catch {}
      }
    }
    if (result.state === 'registered' || result.state === 'unregistered') {
      if (waCheckCache.size >= WA_CHECK_CACHE_MAX) {
        const oldest = waCheckCache.keys().next().value;
        if (oldest !== undefined) waCheckCache.delete(oldest);
      }
      waCheckCache.set(cacheKey, { at: t, ...result });
    }
    return result;
  }
  function checkRate(tokenId) {
    const t = now();
    let list = rateBuckets.get(tokenId);
    if (!list) { list = []; rateBuckets.set(tokenId, list); }
    const cutoff = t - RATE_WINDOW_MS;
    while (list.length && list[0] < cutoff) list.shift();
    if (list.length >= RATE_LIMIT_PER_MIN) throw problem('rate-limited', 429);
    list.push(t);
  }

  function activeAgentSites() {
    const map = new Map();
    for (const u of auth.listUsers()) {
      if (u.role !== 'agent' || u.disabled || !u.site) continue;
      if (!map.has(u.site)) map.set(u.site, { siteId: u.site, ownerName: u.name || u.username, accounts: [], customerPhones: new Set() });
    }
    for (const [siteId, entry] of map.entries()) {
      const siteDbPath = path.join(dir, `site-${siteId}.db`);
      if (fs.existsSync(siteDbPath)) {
        let sdb = null;
        try {
          sdb = new DatabaseSync(siteDbPath, { readOnly: true });
          sdb.exec('PRAGMA busy_timeout = 3000');
          const accRow = sdb.prepare("SELECT json FROM doc WHERE key = 'accounts'").get();
          if (accRow) {
            const accs = JSON.parse(accRow.json);
            if (Array.isArray(accs)) {
              for (const a of accs) {
                if (!a || !a.id) continue;
                const digits = normalizeDigits(a.number || a.phone || '');
                entry.accounts.push({ id: String(a.id), name: cleanStr(a.name || a.id, 60), number: cleanStr(a.number || '', 30), digits });
              }
            }
          }
          const custRows = sdb.prepare("SELECT key, json FROM doc WHERE key = 'customers' OR key GLOB 'customers/*'").all();
          for (const r of custRows) {
            try {
              const parsed = JSON.parse(r.json);
              const list = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === 'object' ? [parsed] : []);
              for (const c of list) {
                const d = normalizeDigits(c?.phone || c?.waChat || '');
                if (d.length >= 7) entry.customerPhones.add(d);
              }
            } catch {}
          }
        } catch {} finally { try { sdb?.close(); } catch {} }
      }
      const waDbPath = path.join(dir, `wa-${siteId}.db`);
      if (fs.existsSync(waDbPath)) {
        let wdb = null;
        try {
          wdb = new DatabaseSync(waDbPath, { readOnly: true });
          wdb.exec('PRAGMA busy_timeout = 3000');
          const waAccs = wdb.prepare('SELECT id, phone, name FROM account').all();
          for (const wa of waAccs) {
            const digits = normalizeDigits(wa.phone || '');
            const existing = entry.accounts.find(a => a.id === wa.id);
            if (existing) {
              if (!existing.digits && digits) { existing.digits = digits; existing.number = '+' + digits; }
            } else if (wa.id) {
              entry.accounts.push({ id: String(wa.id), name: cleanStr(wa.name || wa.id, 60), number: digits ? '+' + digits : '', digits });
            }
          }
        } catch {} finally { try { wdb?.close(); } catch {} }
      }
    }
    return map;
  }

  function listSitesSummary() {
    return [...activeAgentSites().values()]
      .sort((a, b) => (a.siteId < b.siteId ? -1 : 1))
      .map(s => ({
        siteId: s.siteId,
        ownerName: s.ownerName,
        accounts: s.accounts.map(a => ({ id: a.id, name: a.name, number: a.number, digits: a.digits })),
      }));
  }

  function formatTokenRow(row) {
    return {
      id: row.id,
      name: row.name,
      prefix: row.token_prefix,
      boundSite: row.bound_site || '',
      boundWaPhone: row.bound_wa_phone || '',
      defaultStore: row.default_store || '',
      enabled: Boolean(row.enabled),
      createdAt: row.created_at,
      createdBy: row.created_by,
      lastUsedAt: row.last_used_at || '',
      useCount: Number(row.use_count) || 0,
    };
  }

  function listTokens() {
    return db.prepare('SELECT * FROM store_tokens ORDER BY created_at DESC').all().map(formatTokenRow);
  }

  function createToken({ name, boundSite = '', boundWaPhone = '', defaultStore = '', by = '' }) {
    const cleanName = cleanStr(name, 60);
    if (!cleanName) throw problem('missing-name', 400);
    const siteId = cleanStr(boundSite, 40).toLowerCase();
    const sites = activeAgentSites();
    if (siteId && !sites.has(siteId)) throw problem('unknown-site', 400);
    const waDigits = normalizeDigits(boundWaPhone);
    if (boundWaPhone && (waDigits.length < 7 || waDigits.length > 15)) throw problem('invalid-wa-phone', 400);
    const store = cleanStr(defaultStore, 80);
    const id = 'st_' + crypto.randomBytes(6).toString('hex');
    const secret = TOKEN_PREFIX + crypto.randomBytes(24).toString('base64url');
    const prefix = secret.slice(0, 16) + '…';
    const createdAt = new Date(now()).toISOString();
    db.prepare(`INSERT INTO store_tokens (id, name, token_hash, token_prefix, bound_site, bound_wa_phone, default_store, enabled, created_at, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`).run(
      id, cleanName, hashToken(secret), prefix, siteId, waDigits ? '+' + waDigits : '', store, createdAt, cleanStr(by, 60)
    );
    const row = db.prepare('SELECT * FROM store_tokens WHERE id = ?').get(id);
    return { token: secret, item: formatTokenRow(row) };
  }

  function updateToken(id, action) {
    const cleanId = cleanStr(id, 40);
    const existing = db.prepare('SELECT * FROM store_tokens WHERE id = ?').get(cleanId);
    if (!existing) throw problem('not-found', 404);
    if (action === 'delete') {
      db.prepare('DELETE FROM store_tokens WHERE id = ?').run(cleanId);
      return { deleted: true, id: cleanId };
    }
    if (action === 'enable' || action === 'disable') {
      db.prepare('UPDATE store_tokens SET enabled = ? WHERE id = ?').run(action === 'enable' ? 1 : 0, cleanId);
      return { item: formatTokenRow(db.prepare('SELECT * FROM store_tokens WHERE id = ?').get(cleanId)) };
    }
    throw problem('invalid-request', 400);
  }

  function extractRawToken(req) {
    const authHeader = String(req.headers.authorization || '').trim();
    if (/^Bearer\s+/i.test(authHeader)) return authHeader.replace(/^Bearer\s+/i, '').trim();
    const apiKey = String(req.headers['x-api-key'] || '').trim();
    if (apiKey) return apiKey;
    return '';
  }

  function authenticate(req) {
    const raw = extractRawToken(req);
    if (!raw || raw.length < 16 || raw.length > 256) throw problem('unauthorized', 401);
    const row = db.prepare('SELECT * FROM store_tokens WHERE token_hash = ?').get(hashToken(raw));
    if (!row || !row.enabled) throw problem('unauthorized', 401);
    checkRate(row.id);
    return row;
  }

  function normalizePayload(raw, tokenRow = null) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw problem('invalid-request', 400);
    const rawEvent = cleanStr(raw.event || raw.type || raw.topic || raw.eventType || '', 48).toLowerCase();
    const event = EVENT_ALIASES[rawEvent];
    if (!event) throw problem('invalid-event', 400);

    const custIn = raw.customer && typeof raw.customer === 'object' && !Array.isArray(raw.customer) ? raw.customer : {};
    const ordIn = (raw.order && typeof raw.order === 'object' && !Array.isArray(raw.order))
      ? raw.order
      : (raw.checkout && typeof raw.checkout === 'object' && !Array.isArray(raw.checkout) ? raw.checkout : {});

    const phoneRaw = custIn.phone ?? custIn.whatsapp ?? custIn.mobile ?? raw.phone ?? raw.customerPhone ?? raw.customer_phone ?? '';
    const phoneDigits = normalizeDigits(phoneRaw);
    const phone = formatE164(phoneRaw);
    if (!phone) throw problem('invalid-phone', 400);

    const custName = cleanStr(custIn.name || [custIn.first_name || custIn.firstName, custIn.last_name || custIn.lastName].filter(Boolean).join(' ') || raw.name || raw.customerName || raw.customer_name || '', 60);
    const custEmail = cleanStr(custIn.email || raw.email || raw.customerEmail || '', 120);
    const custCountry = cleanStr(custIn.country || raw.country || '', 40);
    const custCity = cleanStr(custIn.city || raw.city || '', 60);
    const custLang = cleanStr(custIn.language || raw.language || '', 40);
    const custNote = cleanStr(custIn.note || ordIn.note || raw.note || '', 500);

    const rawCheckoutId = cleanStr(ordIn.checkoutId || ordIn.checkout_id || raw.checkoutId || raw.checkout_id || '', 64);
    const rawOrderNumber = cleanStr(ordIn.number || ordIn.orderNumber || ordIn.order_number || ordIn.id || raw.orderNumber || raw.order_number || raw.orderId || raw.order_id || '', 48);
    const fallbackNum = (event === 'abandoned_checkout' ? 'CHK-' : 'ORD-') + new Date(now()).toISOString().slice(2, 10).replace(/-/g, '') + '-' + crypto.randomBytes(2).toString('hex').toUpperCase();
    const orderNumber = rawOrderNumber || rawCheckoutId || fallbackNum;
    const amount = cleanAmount(ordIn.amount ?? ordIn.total ?? ordIn.totalPrice ?? ordIn.total_price ?? raw.amount ?? raw.total ?? raw.totalPrice);
    const currency = cleanStr(ordIn.currency || raw.currency || (amount ? 'USD' : ''), 12).toUpperCase();
    const rawPay = cleanStr(ordIn.paymentStatus || ordIn.payment_status || ordIn.financial_status || raw.paymentStatus || '', 24).toLowerCase();
    const defaultPay = event === 'abandoned_checkout' ? 'unpaid' : event === 'order_paid' ? 'paid' : event === 'order_cancelled' ? 'cancelled' : 'pending';
    const paymentStatus = PAYMENT_STATUSES.has(rawPay) ? rawPay : defaultPay;
    const items = cleanItems(ordIn.items || ordIn.line_items || ordIn.lineItems || raw.items || raw.line_items);
    const checkoutUrl = cleanUrl(ordIn.checkoutUrl || ordIn.checkout_url || ordIn.abandoned_checkout_url || raw.checkoutUrl || raw.checkout_url || '');
    const shippingAddress = cleanAddress(ordIn.shippingAddress || ordIn.shipping_address || custIn.address || raw.shippingAddress || raw.shipping_address);

    const waPhoneRaw = raw.waPhone || raw.wa_phone || raw.sellerPhone || raw.seller_phone || raw.staffPhone || raw.staff_phone || raw.whatsapp || '';
    const waPhoneDigits = normalizeDigits(waPhoneRaw);
    const explicitSite = cleanStr(raw.site || raw.siteId || raw.site_id || raw.owner || '', 40).toLowerCase();
    const eventId = cleanStr(raw.eventId || raw.event_id || raw.externalId || raw.external_id || raw.idempotencyKey || '', 80);
    const store = cleanStr(raw.store || raw.domain || raw.shop || tokenRow?.default_store || '', 80);
    const source = cleanStr(raw.source || '独立站', 40) || '独立站';
    const occurredAt = cleanIsoDate(raw.occurredAt || raw.occurred_at || ordIn.placedAt || ordIn.created_at || raw.createdAt, now());
    const extraTags = Array.isArray(raw.tags)
      ? [...new Set(raw.tags.map(t => cleanStr(t, 30)).filter(Boolean))].slice(0, MAX_TAGS)
      : [];

    return {
      event,
      eventId,
      waPhoneDigits,
      explicitSite,
      store,
      source,
      occurredAt,
      tags: extraTags,
      customer: {
        phone,
        phoneDigits,
        name: custName,
        email: custEmail,
        country: custCountry,
        city: custCity,
        language: custLang,
        note: custNote,
      },
      order: {
        number: orderNumber,
        checkoutId: rawCheckoutId,
        explicitId: Boolean(rawOrderNumber || rawCheckoutId),
        amount,
        currency,
        paymentStatus,
        items,
        checkoutUrl,
        shippingAddress,
      },
    };
  }

  function resolveRoute(norm, tokenRow = null, preloadedSites = null) {
    const sites = preloadedSites || activeAgentSites();
    const matchAccInSite = (siteEntry, digits) => {
      if (!siteEntry || !digits) return '';
      const exact = siteEntry.accounts.find(a => a.digits && a.digits === digits);
      return exact ? exact.id : '';
    };

    if (tokenRow?.bound_site) {
      const boundId = tokenRow.bound_site;
      if (norm.explicitSite && norm.explicitSite !== boundId) throw problem('site-mismatch', 403);
      const entry = sites.get(boundId);
      if (!entry) throw problem('site-disabled', 422);
      const wantedWa = norm.waPhoneDigits || normalizeDigits(tokenRow.bound_wa_phone || '');
      const accountId = matchAccInSite(entry, wantedWa) || entry.accounts[0]?.id || '';
      return { siteId: boundId, accountId, routeBy: 'token', existingCustomer: entry.customerPhones.has(norm.customer.phoneDigits) };
    }

    if (norm.waPhoneDigits) {
      for (const entry of sites.values()) {
        const accId = matchAccInSite(entry, norm.waPhoneDigits);
        if (accId) return { siteId: entry.siteId, accountId: accId, routeBy: 'wa-phone', existingCustomer: entry.customerPhones.has(norm.customer.phoneDigits) };
      }
      throw problem('wa-phone-not-found', 422);
    }

    if (norm.explicitSite) {
      const entry = sites.get(norm.explicitSite);
      if (!entry) throw problem('unknown-site', 422);
      return { siteId: entry.siteId, accountId: entry.accounts[0]?.id || '', routeBy: 'site', existingCustomer: entry.customerPhones.has(norm.customer.phoneDigits) };
    }

    const matchedSites = [...sites.values()].filter(entry => entry.customerPhones.has(norm.customer.phoneDigits));
    if (matchedSites.length === 1) {
      const entry = matchedSites[0];
      return { siteId: entry.siteId, accountId: entry.accounts[0]?.id || '', routeBy: 'existing-customer', existingCustomer: true };
    }
    throw problem('route-unresolved', 422);
  }

  async function ingest(rawBody, tokenRow = null, { routeOverride = null, skipWaCheck = false } = {}) {
    const norm = normalizePayload(rawBody, tokenRow);
    const sites = activeAgentSites();
    const route = routeOverride || resolveRoute(norm, tokenRow, sites);
    const dedupKey = norm.eventId
      ? `eid:${route.siteId}:${norm.eventId}`
      : (norm.order.explicitId ? `ord:${route.siteId}:${norm.event}:${norm.order.number}:${norm.customer.phoneDigits}` : null);

    // Fast duplicate check before hitting OpenWA
    if (dedupKey) {
      const prior = db.prepare('SELECT seq, site_id, account_id, route_by, event_type, order_number, received_at, status, wa_check FROM store_events WHERE dedup_key = ?').get(dedupKey);
      if (prior) {
        const wasIgnored = prior.status === 'ignored_unregistered';
        return {
          ok: true,
          duplicate: true,
          skipped: wasIgnored,
          ...(wasIgnored ? { reason: 'wa-not-registered' } : {}),
          waCheck: prior.wa_check || 'unchecked',
          seq: prior.seq,
          event: prior.event_type,
          site: prior.site_id,
          accountId: prior.account_id,
          routeBy: prior.route_by,
          customerPhone: norm.customer.phone,
          orderNumber: prior.order_number,
          receivedAt: prior.received_at,
        };
      }
    }

    // Check WhatsApp registration for brand-new phones (existing customers bypass OpenWA probe)
    let waCheck = 'unchecked', verifiedWaChat = '';
    if (skipWaCheck) {
      waCheck = 'skipped';
    } else if (route.existingCustomer) {
      waCheck = 'existing';
    } else {
      const probe = await probeWaRegistration(route.siteId, route.accountId, norm.customer.phoneDigits);
      waCheck = probe.state;
      verifiedWaChat = probe.whatsappId || '';
    }

    const ignored = waCheck === 'unregistered';
    const status = ignored ? 'ignored_unregistered' : 'queued';
    const receivedAt = new Date(now()).toISOString();
    const payload = {
      event: norm.event,
      eventId: norm.eventId,
      store: norm.store,
      source: norm.source,
      occurredAt: norm.occurredAt,
      receivedAt,
      accountId: route.accountId,
      routeBy: route.routeBy,
      waCheck,
      tags: norm.tags,
      customer: {
        ...norm.customer,
        ...(verifiedWaChat ? { waChat: verifiedWaChat } : {}),
      },
      order: {
        number: norm.order.number,
        checkoutId: norm.order.checkoutId,
        amount: norm.order.amount,
        currency: norm.order.currency,
        paymentStatus: norm.order.paymentStatus,
        items: norm.order.items,
        checkoutUrl: norm.order.checkoutUrl,
        shippingAddress: norm.order.shippingAddress,
      },
    };
    const phoneMask = maskPhone(norm.customer.phoneDigits);

    db.exec('BEGIN IMMEDIATE');
    try {
      if (dedupKey) {
        const dup = db.prepare('SELECT seq, site_id, account_id, route_by, event_type, order_number, received_at, status, wa_check FROM store_events WHERE dedup_key = ?').get(dedupKey);
        if (dup) {
          db.exec('COMMIT');
          const wasIgnored = dup.status === 'ignored_unregistered';
          return {
            ok: true,
            duplicate: true,
            skipped: wasIgnored,
            ...(wasIgnored ? { reason: 'wa-not-registered' } : {}),
            waCheck: dup.wa_check || 'unchecked',
            seq: dup.seq,
            event: dup.event_type,
            site: dup.site_id,
            accountId: dup.account_id,
            routeBy: dup.route_by,
            customerPhone: norm.customer.phone,
            orderNumber: dup.order_number,
            receivedAt: dup.received_at,
          };
        }
      }
      const inserted = db.prepare(`INSERT INTO store_events
        (site_id, account_id, token_id, token_name, route_by, event_type, dedup_key, phone_digits, phone_mask, order_number, amount, currency, item_count, store_name, payload_json, received_at, applied_at, status, wa_check)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        route.siteId, route.accountId || '', tokenRow?.id || '', tokenRow?.name || (routeOverride ? '控制台模拟测试' : ''),
        route.routeBy, norm.event, dedupKey, norm.customer.phoneDigits, phoneMask,
        norm.order.number, norm.order.amount, norm.order.currency, norm.order.items.length, norm.store,
        JSON.stringify(payload), receivedAt, ignored ? receivedAt : null, status, waCheck
      );
      if (tokenRow?.id) {
        db.prepare('UPDATE store_tokens SET use_count = use_count + 1, last_used_at = ? WHERE id = ?').run(receivedAt, tokenRow.id);
      }
      db.exec('COMMIT');
      return {
        ok: true,
        duplicate: false,
        skipped: ignored,
        ...(ignored ? { reason: 'wa-not-registered' } : {}),
        waRegistered: waCheck === 'registered' || waCheck === 'existing' ? true : ignored ? false : null,
        waCheck,
        ...(verifiedWaChat ? { waChat: verifiedWaChat } : {}),
        seq: Number(inserted.lastInsertRowid),
        event: norm.event,
        site: route.siteId,
        accountId: route.accountId,
        routeBy: route.routeBy,
        customerPhone: norm.customer.phone,
        orderNumber: norm.order.number,
        receivedAt,
      };
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function pollForSite(siteId, afterSeq = 0, limit = 100) {
    const after = Math.max(0, Math.floor(Number(afterSeq) || 0));
    const lim = Math.max(1, Math.min(200, Math.floor(Number(limit) || 100)));
    const rows = db.prepare("SELECT seq, payload_json FROM store_events WHERE site_id = ? AND seq > ? AND status = 'queued' ORDER BY seq ASC LIMIT ?").all(siteId, after, lim);
    const maxRow = db.prepare('SELECT COALESCE(MAX(seq), 0) AS last FROM store_events WHERE site_id = ?').get(siteId);
    const events = [];
    for (const r of rows) {
      try { events.push({ seq: r.seq, ...JSON.parse(r.payload_json) }); } catch {}
    }
    return { events, last: Math.max(after, Number(maxRow?.last) || 0) };
  }

  function ackForSite(siteId, upToSeq, ignoredSeqs = []) {
    const seq = Math.max(0, Math.floor(Number(upToSeq) || 0));
    const ts = new Date(now()).toISOString();
    const ignored = Array.isArray(ignoredSeqs)
      ? [...new Set(ignoredSeqs.map(n => Math.floor(Number(n) || 0)).filter(n => n > 0))].slice(0, 200)
      : [];
    let updated = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (ignored.length) {
        const stmt = db.prepare("UPDATE store_events SET status = 'ignored_unregistered', wa_check = 'unregistered', applied_at = COALESCE(applied_at, ?) WHERE site_id = ? AND seq = ?");
        for (const iseq of ignored) {
          updated += Number(stmt.run(ts, siteId, iseq).changes) || 0;
        }
      }
      if (seq > 0) {
        const info = db.prepare("UPDATE store_events SET status = 'applied', applied_at = ? WHERE site_id = ? AND seq <= ? AND status = 'queued'").run(ts, siteId, seq);
        updated += Number(info.changes) || 0;
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return { ok: true, updated };
  }

  function recentLogs(limit = 50) {
    const lim = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
    return db.prepare('SELECT seq, site_id, account_id, token_name, route_by, event_type, phone_mask, order_number, amount, currency, item_count, store_name, received_at, applied_at, status, wa_check FROM store_events ORDER BY seq DESC LIMIT ?').all(lim).map(r => ({
      seq: r.seq,
      siteId: r.site_id,
      accountId: r.account_id || '',
      tokenName: r.token_name || '',
      routeBy: r.route_by,
      event: r.event_type,
      phoneMask: r.phone_mask,
      orderNumber: r.order_number,
      amount: r.amount,
      currency: r.currency,
      itemCount: Number(r.item_count) || 0,
      store: r.store_name || '',
      receivedAt: r.received_at,
      appliedAt: r.applied_at || '',
      status: r.status || (r.applied_at ? 'applied' : 'queued'),
      waCheck: r.wa_check || 'unchecked',
    }));
  }

  function stats() {
    const t = db.prepare('SELECT COUNT(*) AS total, SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END) AS active FROM store_tokens').get();
    const e = db.prepare(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN status = 'ignored_unregistered' THEN 1 ELSE 0 END) AS ignored,
      SUM(CASE WHEN event_type = 'abandoned_checkout' AND status != 'ignored_unregistered' THEN 1 ELSE 0 END) AS abandoned,
      SUM(CASE WHEN event_type IN ('order_created', 'order_paid') AND status != 'ignored_unregistered' THEN 1 ELSE 0 END) AS orders
      FROM store_events`).get();
    return {
      totalTokens: Number(t?.total) || 0,
      activeTokens: Number(t?.active) || 0,
      totalEvents: Number(e?.total) || 0,
      pendingEvents: Number(e?.pending) || 0,
      ignoredCount: Number(e?.ignored) || 0,
      abandonedCount: Number(e?.abandoned) || 0,
      orderCount: Number(e?.orders) || 0,
    };
  }

  function close() {
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
    try { db.close(); } catch {}
  }

  return {
    listTokens,
    createToken,
    updateToken,
    authenticate,
    normalizePayload,
    resolveRoute,
    ingest,
    pollForSite,
    ackForSite,
    recentLogs,
    stats,
    listSitesSummary,
    close,
  };
}

module.exports = { create, normalizeDigits, maskPhone, EVENT_ALIASES };
