// WA-SCRM V2 unified idempotent data store (WA_SCRM_DATA_DIR/crm.db).
// Single source of truth for atomic customers (cuid), global identities, pooled WhatsApp slots,
// bidirectional sticky routes (cuid <-> openwa_slot), ACL permission nodes, per-agent isolated
// workspace prefs (Layer 2), storefront 12-attribute fingerprints, global order center,
// cross-channel messages (WhatsApp / Email / CRO read-only / Internal Notes), and notifications.
// Pure Node built-in node:sqlite (Node 22.13+), zero external dependencies.
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const TIERS = ['', 'S', 'A', 'B', 'C', 'D'];
const TIER_RANK = { '': 0, D: 1, C: 2, B: 3, A: 4, S: 5 };
const WA_STATUSES = ['registered', 'unregistered', 'unknown'];
const POOL_STATUSES = ['assigned', 'public_pool', 'rescue_pool'];
const RESCUE_PRIORITIES = ['', 'P0', 'P1', 'P2'];
const SLOT_STAGES = ['warming', 'active', 'paused', 'dead'];
const SLOT_CONNS = ['online', 'offline', 'attention_needed', 'dead'];
const ROUTE_STATUSES = ['active', 'slot_dead', 'migrated_out'];
const IDENTITY_KINDS = ['phone', 'email', 'store_cid', 'wa_lid'];
const PERM_ROLES = ['owner', 'collaborator', 'viewer'];
const CHANNELS = ['whatsapp', 'email', 'cro_system_email', 'internal_note'];

const SLOT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const POOL_TAG_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

function problem(code, extra = {}) {
  return Object.assign(new Error(code), { code, ...extra });
}

function cleanStr(val, max = 500) {
  if (val === undefined || val === null) return '';
  return String(val).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch {
    return fallback;
  }
}

function normalizePhone(raw) {
  let s = String(raw || '').trim();
  if (!s) return { e164: '', digits: '' };
  // Strip WhatsApp JID suffix like 13039444124@c.us, ignore @lid / @g.us
  if (s.includes('@')) {
    const [head, domain] = s.split('@');
    if (domain && domain.toLowerCase() !== 'c.us' && domain.toLowerCase() !== 's.whatsapp.net') {
      return { e164: '', digits: '' };
    }
    s = head;
  }
  const digits = s.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return { e164: '', digits: '' };
  return { e164: '+' + digits, digits };
}

function normalizeEmail(raw) {
  const s = cleanStr(raw, 254).toLowerCase();
  if (!s || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return '';
  return s;
}

function normalizeJid(raw) {
  const s = cleanStr(raw, 120).toLowerCase();
  if (!s || !s.includes('@')) return '';
  return s;
}

function higherTier(a, b) {
  const ta = TIERS.includes(a) ? a : '';
  const tb = TIERS.includes(b) ? b : '';
  return (TIER_RANK[tb] || 0) > (TIER_RANK[ta] || 0) ? tb : ta;
}

function makeId(prefix, nowMs = Date.now()) {
  const ts = Math.max(0, Math.floor(Number(nowMs) || Date.now())).toString(36).padStart(9, '0');
  const rnd = crypto.randomBytes(6).toString('hex');
  return `${prefix}_${ts}${rnd}`;
}

function makeCuid(nowMs = Date.now()) {
  return makeId('cuid', nowMs);
}

function openCrmStore(file, { now = () => Date.now() } = {}) {
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS customers (
      cuid TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      primary_phone TEXT NOT NULL DEFAULT '',
      primary_email TEXT NOT NULL DEFAULT '',
      address_json TEXT NOT NULL DEFAULT '{}',
      postal_code TEXT NOT NULL DEFAULT '',
      birthday TEXT,
      language TEXT NOT NULL DEFAULT '',
      wa_status TEXT NOT NULL DEFAULT 'unknown' CHECK (wa_status IN ('registered', 'unregistered', 'unknown')),
      owner_user_id TEXT,
      previous_owner_user_id TEXT,
      pool_status TEXT NOT NULL DEFAULT 'assigned' CHECK (pool_status IN ('assigned', 'public_pool', 'rescue_pool')),
      pool_reason TEXT NOT NULL DEFAULT '',
      rescue_priority TEXT NOT NULL DEFAULT '' CHECK (rescue_priority IN ('', 'P0', 'P1', 'P2')),
      tier TEXT NOT NULL DEFAULT '' CHECK (tier IN ('', 'S', 'A', 'B', 'C', 'D')),
      customer_status TEXT NOT NULL DEFAULT '',
      engagement TEXT NOT NULL DEFAULT 'open',
      notes TEXT NOT NULL DEFAULT '',
      team_tags_json TEXT NOT NULL DEFAULT '[]',
      source TEXT NOT NULL DEFAULT '',
      has_urgent_pool_activity INTEGER NOT NULL DEFAULT 0,
      urgent_activity_note TEXT NOT NULL DEFAULT '',
      last_activity_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_customers_owner ON customers(owner_user_id, last_activity_at DESC);
    CREATE INDEX IF NOT EXISTS idx_customers_pool ON customers(pool_status, has_urgent_pool_activity DESC, rescue_priority ASC, last_activity_at DESC);
    CREATE INDEX IF NOT EXISTS idx_customers_tier ON customers(tier, customer_status);

    CREATE TABLE IF NOT EXISTS customer_identities (
      kind TEXT NOT NULL CHECK (kind IN ('phone', 'email', 'store_cid', 'wa_lid')),
      normalized_value TEXT NOT NULL,
      cuid TEXT NOT NULL REFERENCES customers(cuid) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      PRIMARY KEY (kind, normalized_value)
    );
    CREATE INDEX IF NOT EXISTS idx_ci_cuid ON customer_identities(cuid);

    CREATE TABLE IF NOT EXISTS legacy_customer_map (
      site_id TEXT NOT NULL,
      legacy_id TEXT NOT NULL,
      cuid TEXT NOT NULL REFERENCES customers(cuid) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      PRIMARY KEY (site_id, legacy_id)
    );
    CREATE INDEX IF NOT EXISTS idx_lcm_cuid ON legacy_customer_map(cuid);

    CREATE TABLE IF NOT EXISTS wa_slots (
      slot_id TEXT PRIMARY KEY,
      pool_tag TEXT NOT NULL DEFAULT 'default',
      display_name TEXT NOT NULL DEFAULT '',
      phone_e164 TEXT NOT NULL DEFAULT '',
      lifecycle_stage TEXT NOT NULL DEFAULT 'warming' CHECK (lifecycle_stage IN ('warming', 'active', 'paused', 'dead')),
      connection_state TEXT NOT NULL DEFAULT 'offline' CHECK (connection_state IN ('online', 'offline', 'attention_needed', 'dead')),
      warming_until TEXT,
      hourly_cold_limit INTEGER NOT NULL DEFAULT 2,
      daily_cold_limit INTEGER NOT NULL DEFAULT 5,
      cold_hour_bucket TEXT NOT NULL DEFAULT '',
      cold_hour_used INTEGER NOT NULL DEFAULT 0,
      cold_day_bucket TEXT NOT NULL DEFAULT '',
      cold_day_used INTEGER NOT NULL DEFAULT 0,
      retired_at TEXT,
      retired_by TEXT,
      retired_reason TEXT NOT NULL DEFAULT '',
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_wa_slots_pool ON wa_slots(pool_tag, lifecycle_stage, connection_state);

    CREATE TABLE IF NOT EXISTS customer_wa_routes (
      id TEXT PRIMARY KEY,
      cuid TEXT NOT NULL REFERENCES customers(cuid) ON DELETE CASCADE,
      slot_id TEXT NOT NULL REFERENCES wa_slots(slot_id),
      brand_tag TEXT NOT NULL DEFAULT 'default',
      phone_e164 TEXT NOT NULL DEFAULT '',
      target_jid TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'slot_dead', 'migrated_out')),
      is_primary INTEGER NOT NULL DEFAULT 1,
      locked_at TEXT NOT NULL,
      migrated_at TEXT,
      migrated_to_route_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_cwr_active_cuid_slot ON customer_wa_routes(cuid, slot_id) WHERE status = 'active';
    CREATE INDEX IF NOT EXISTS idx_cwr_cuid_status ON customer_wa_routes(cuid, status, is_primary DESC);
    CREATE INDEX IF NOT EXISTS idx_cwr_slot_status ON customer_wa_routes(slot_id, status);
    CREATE INDEX IF NOT EXISTS idx_cwr_slot_phone ON customer_wa_routes(slot_id, phone_e164);

    CREATE TABLE IF NOT EXISTS wa_jid_aliases (
      slot_id TEXT NOT NULL REFERENCES wa_slots(slot_id),
      jid TEXT NOT NULL,
      cuid TEXT NOT NULL REFERENCES customers(cuid) ON DELETE CASCADE,
      phone_e164 TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (slot_id, jid)
    );
    CREATE INDEX IF NOT EXISTS idx_wja_cuid ON wa_jid_aliases(cuid);

    CREATE TABLE IF NOT EXISTS customer_permissions (
      cuid TEXT NOT NULL REFERENCES customers(cuid) ON DELETE CASCADE,
      user_id TEXT NOT NULL,
      role_type TEXT NOT NULL CHECK (role_type IN ('owner', 'collaborator', 'viewer')),
      can_view INTEGER NOT NULL DEFAULT 1,
      can_message INTEGER NOT NULL DEFAULT 1,
      can_followup INTEGER NOT NULL DEFAULT 1,
      can_edit INTEGER NOT NULL DEFAULT 1,
      granted_reason TEXT NOT NULL DEFAULT '',
      granted_by TEXT NOT NULL DEFAULT '',
      granted_at TEXT NOT NULL,
      PRIMARY KEY (cuid, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_cp_user ON customer_permissions(user_id, role_type);

    CREATE TABLE IF NOT EXISTS user_customer_prefs (
      user_id TEXT NOT NULL,
      cuid TEXT NOT NULL REFERENCES customers(cuid) ON DELETE CASCADE,
      chat_groups_json TEXT NOT NULL DEFAULT '[]',
      private_tags_json TEXT NOT NULL DEFAULT '[]',
      pinned INTEGER NOT NULL DEFAULT 0,
      draft_text TEXT NOT NULL DEFAULT '',
      unread_count INTEGER NOT NULL DEFAULT 0,
      last_read_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, cuid)
    );
    CREATE INDEX IF NOT EXISTS idx_ucp_user_pinned ON user_customer_prefs(user_id, pinned DESC, updated_at DESC);

    CREATE TABLE IF NOT EXISTS user_workspace_defs (
      user_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('chat_group', 'private_tag_group', 'private_tag', 'rep_name')),
      item_id TEXT NOT NULL,
      data_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, kind, item_id)
    );

    CREATE TABLE IF NOT EXISTS customer_activities (
      id TEXT PRIMARY KEY,
      cuid TEXT NOT NULL REFERENCES customers(cuid) ON DELETE CASCADE,
      site_id TEXT NOT NULL DEFAULT '',
      legacy_key TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL DEFAULT '',
      actor TEXT NOT NULL DEFAULT '',
      time_label TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_cact_legacy ON customer_activities(site_id, legacy_key) WHERE site_id <> '' AND legacy_key <> '';
    CREATE INDEX IF NOT EXISTS idx_cact_cuid ON customer_activities(cuid, created_at DESC);

    CREATE TABLE IF NOT EXISTS bridge_cursors (
      slot_id TEXT PRIMARY KEY,
      last_event_seq INTEGER NOT NULL DEFAULT 0,
      last_site_version INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS team_tag_defs (
      kind TEXT NOT NULL CHECK (kind IN ('group', 'tag')),
      item_id TEXT NOT NULL,
      data_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (kind, item_id)
    );

    CREATE TABLE IF NOT EXISTS customer_store_profiles (
      cuid TEXT NOT NULL REFERENCES customers(cuid) ON DELETE CASCADE,
      store_domain TEXT NOT NULL,
      store_customer_id TEXT NOT NULL DEFAULT '',
      media_buyer TEXT NOT NULL DEFAULT '',
      attribution_json TEXT NOT NULL DEFAULT '{}',
      first_visited_at TEXT,
      last_visited_at TEXT,
      followed_products_json TEXT NOT NULL DEFAULT '[]',
      viewed_products_json TEXT NOT NULL DEFAULT '[]',
      cart_items_json TEXT NOT NULL DEFAULT '[]',
      purchased_products_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (cuid, store_domain)
    );
    CREATE INDEX IF NOT EXISTS idx_csp_buyer ON customer_store_profiles(store_domain, media_buyer);

    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      cuid TEXT NOT NULL REFERENCES customers(cuid) ON DELETE CASCADE,
      store_domain TEXT NOT NULL DEFAULT '',
      external_order_id TEXT NOT NULL DEFAULT '',
      checkout_id TEXT NOT NULL DEFAULT '',
      order_number TEXT NOT NULL DEFAULT '',
      media_buyer TEXT NOT NULL DEFAULT '',
      order_status TEXT NOT NULL DEFAULT 'created',
      fulfillment_status TEXT NOT NULL DEFAULT 'unfulfilled',
      amount TEXT NOT NULL DEFAULT '',
      currency TEXT NOT NULL DEFAULT 'USD',
      items_json TEXT NOT NULL DEFAULT '[]',
      checkout_url TEXT NOT NULL DEFAULT '',
      source_updated_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_store_ext ON orders(store_domain, external_order_id) WHERE external_order_id <> '';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_store_chk ON orders(store_domain, checkout_id) WHERE checkout_id <> '' AND external_order_id = '';
    CREATE INDEX IF NOT EXISTS idx_orders_cuid ON orders(cuid, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(order_status, fulfillment_status, updated_at DESC);

    CREATE TABLE IF NOT EXISTS order_shipments (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      tracking_number TEXT NOT NULL,
      carrier TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'not_found',
      last_event_text TEXT NOT NULL DEFAULT '',
      last_event_at TEXT,
      tracking_url TEXT NOT NULL DEFAULT '',
      raw_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL,
      UNIQUE(order_id, tracking_number)
    );
    CREATE INDEX IF NOT EXISTS idx_shipments_status ON order_shipments(status, updated_at DESC);

    CREATE TABLE IF NOT EXISTS followups (
      id TEXT PRIMARY KEY,
      cuid TEXT NOT NULL REFERENCES customers(cuid) ON DELETE CASCADE,
      site_id TEXT NOT NULL DEFAULT '',
      legacy_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'cancelled')),
      due_at TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      owner_user_id TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      completed_at TEXT,
      data_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_followups_cuid ON followups(cuid, status, due_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_followups_legacy ON followups(site_id, legacy_id) WHERE site_id <> '' AND legacy_id <> '';

    CREATE TABLE IF NOT EXISTS channel_messages (
      id TEXT PRIMARY KEY,
      cuid TEXT NOT NULL REFERENCES customers(cuid) ON DELETE CASCADE,
      channel TEXT NOT NULL CHECK (channel IN ('whatsapp', 'email', 'cro_system_email', 'internal_note')),
      slot_id TEXT NOT NULL DEFAULT '',
      external_msg_id TEXT NOT NULL DEFAULT '',
      thread_key TEXT NOT NULL DEFAULT '',
      direction TEXT NOT NULL CHECK (direction IN ('in', 'out', 'system')),
      sender_user_id TEXT NOT NULL DEFAULT '',
      subject TEXT NOT NULL DEFAULT '',
      body_text TEXT NOT NULL DEFAULT '',
      translated_text TEXT NOT NULL DEFAULT '',
      media_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'sent',
      sent_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_cmsg_dedup ON channel_messages(channel, slot_id, external_msg_id) WHERE external_msg_id <> '';
    CREATE INDEX IF NOT EXISTS idx_cmsg_cuid_time ON channel_messages(cuid, sent_at ASC);

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      cuid TEXT,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      read_at TEXT,
      email_status TEXT NOT NULL DEFAULT 'skipped',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, read_at, created_at DESC);

    CREATE TABLE IF NOT EXISTS webhook_events (
      event_id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      store_domain TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'processed',
      error_code TEXT NOT NULL DEFAULT '',
      received_at TEXT NOT NULL,
      processed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_user_id TEXT NOT NULL DEFAULT '',
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      detail_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_log(target_type, target_id, id DESC);

    CREATE TABLE IF NOT EXISTS v2_feature_flags (
      username TEXT PRIMARY KEY,
      v2_workspace INTEGER NOT NULL DEFAULT 0,
      updated_by TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_compat_kv (
      user_id TEXT NOT NULL,
      key TEXT NOT NULL,
      json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, key)
    );
  `);

  // Idempotent migration for crm.db created before 'rep_name' kind existed in user_workspace_defs.
  const uwdDdl = String(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'user_workspace_defs'").get()?.sql || '');
  if (uwdDdl && !uwdDdl.includes("'rep_name'")) {
    db.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;');
    try {
      db.exec(`
        CREATE TABLE user_workspace_defs_v2 (
          user_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('chat_group', 'private_tag_group', 'private_tag', 'rep_name')),
          item_id TEXT NOT NULL,
          data_json TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (user_id, kind, item_id)
        );
        INSERT INTO user_workspace_defs_v2 SELECT * FROM user_workspace_defs;
        DROP TABLE user_workspace_defs;
        ALTER TABLE user_workspace_defs_v2 RENAME TO user_workspace_defs;
        COMMIT;
      `);
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
  }
  // Idempotent migration for Layer 1 / Layer 2 compat extension metadata (orders, star, closedReason, ackAt, etc.)
  if (!db.prepare("PRAGMA table_info(customers)").all().some(col => col.name === 'extra_json')) {
    db.exec("ALTER TABLE customers ADD COLUMN extra_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!db.prepare("PRAGMA table_info(user_customer_prefs)").all().some(col => col.name === 'extra_json')) {
    db.exec("ALTER TABLE user_customer_prefs ADD COLUMN extra_json TEXT NOT NULL DEFAULT '{}'");
  }

  const walTimer = file === ':memory:' ? null : setInterval(() => {
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
  }, 6 * 60 * 60 * 1000);
  if (walTimer) walTimer.unref();

  const isoNow = () => new Date(now()).toISOString();
  let txDepth = 0;

  function transaction(work) {
    if (txDepth > 0) {
      const sp = `sp_${txDepth++}`;
      db.exec(`SAVEPOINT ${sp}`);
      try {
        const res = work();
        db.exec(`RELEASE SAVEPOINT ${sp}`);
        txDepth--;
        return res;
      } catch (err) {
        try { db.exec(`ROLLBACK TO SAVEPOINT ${sp}`); db.exec(`RELEASE SAVEPOINT ${sp}`); } catch {}
        txDepth--;
        throw err;
      }
    }
    txDepth++;
    db.exec('BEGIN IMMEDIATE');
    try {
      const res = work();
      db.exec('COMMIT');
      txDepth--;
      return res;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      txDepth--;
      throw err;
    }
  }

  function hydrateCustomer(row) {
    if (!row) return null;
    return {
      cuid: row.cuid,
      name: row.name,
      primaryPhone: row.primary_phone,
      primaryEmail: row.primary_email,
      address: safeJsonParse(row.address_json, {}),
      postalCode: row.postal_code,
      birthday: row.birthday || null,
      language: row.language,
      waStatus: row.wa_status,
      ownerUserId: row.owner_user_id || null,
      previousOwnerUserId: row.previous_owner_user_id || null,
      poolStatus: row.pool_status,
      poolReason: row.pool_reason,
      rescuePriority: row.rescue_priority,
      tier: row.tier,
      customerStatus: row.customer_status,
      engagement: row.engagement,
      notes: row.notes,
      teamTags: safeJsonParse(row.team_tags_json, []),
      source: row.source,
      extra: safeJsonParse(row.extra_json, {}),
      hasUrgentPoolActivity: Boolean(row.has_urgent_pool_activity),
      urgentActivityNote: row.urgent_activity_note,
      lastActivityAt: row.last_activity_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function hydrateSlot(row) {
    if (!row) return null;
    return {
      slotId: row.slot_id,
      poolTag: row.pool_tag,
      displayName: row.display_name,
      phoneE164: row.phone_e164,
      lifecycleStage: row.lifecycle_stage,
      connectionState: row.connection_state,
      warmingUntil: row.warming_until || null,
      hourlyColdLimit: Number(row.hourly_cold_limit) || 0,
      dailyColdLimit: Number(row.daily_cold_limit) || 0,
      coldHourBucket: row.cold_hour_bucket,
      coldHourUsed: Number(row.cold_hour_used) || 0,
      coldDayBucket: row.cold_day_bucket,
      coldDayUsed: Number(row.cold_day_used) || 0,
      retiredAt: row.retired_at || null,
      retiredBy: row.retired_by || null,
      retiredReason: row.retired_reason,
      meta: safeJsonParse(row.meta_json, {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function hydrateRoute(row) {
    if (!row) return null;
    return {
      id: row.id,
      cuid: row.cuid,
      slotId: row.slot_id,
      brandTag: row.brand_tag,
      phoneE164: row.phone_e164,
      targetJid: row.target_jid,
      status: row.status,
      isPrimary: Boolean(row.is_primary),
      lockedAt: row.locked_at,
      migratedAt: row.migrated_at || null,
      migratedToRouteId: row.migrated_to_route_id || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function hydratePrefs(row) {
    if (!row) return { chatGroups: [], privateTags: [], pinned: false, draftText: '', unreadCount: 0, lastReadAt: null, extra: {}, updatedAt: null };
    return {
      userId: row.user_id,
      cuid: row.cuid,
      chatGroups: safeJsonParse(row.chat_groups_json, []),
      privateTags: safeJsonParse(row.private_tags_json, []),
      pinned: Boolean(row.pinned),
      draftText: row.draft_text,
      unreadCount: Number(row.unread_count) || 0,
      lastReadAt: row.last_read_at || null,
      extra: safeJsonParse(row.extra_json, {}),
      updatedAt: row.updated_at,
    };
  }

  function hydrateOrder(row) {
    if (!row) return null;
    return {
      id: row.id,
      cuid: row.cuid,
      storeDomain: row.store_domain,
      externalOrderId: row.external_order_id,
      checkoutId: row.checkout_id,
      orderNumber: row.order_number,
      mediaBuyer: row.media_buyer,
      orderStatus: row.order_status,
      fulfillmentStatus: row.fulfillment_status,
      amount: row.amount,
      currency: row.currency,
      items: safeJsonParse(row.items_json, []),
      checkoutUrl: row.checkout_url,
      sourceUpdatedAt: row.source_updated_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function hydrateMessage(row) {
    if (!row) return null;
    return {
      id: row.id,
      cuid: row.cuid,
      channel: row.channel,
      slotId: row.slot_id,
      externalMsgId: row.external_msg_id,
      threadKey: row.thread_key,
      direction: row.direction,
      senderUserId: row.sender_user_id,
      subject: row.subject,
      bodyText: row.body_text,
      translatedText: row.translated_text,
      media: safeJsonParse(row.media_json, {}),
      status: row.status,
      sentAt: row.sent_at,
      createdAt: row.created_at,
    };
  }

  function logAudit(actorUserId, action, targetType, targetId, detail = {}) {
    db.prepare('INSERT INTO audit_log (actor_user_id, action, target_type, target_id, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(cleanStr(actorUserId, 80), cleanStr(action, 80), cleanStr(targetType, 40), cleanStr(targetId, 120), JSON.stringify(detail || {}), isoNow());
  }

  function findCuidByIdentity(kind, rawValue) {
    if (!IDENTITY_KINDS.includes(kind)) return null;
    let val = '';
    if (kind === 'phone') val = normalizePhone(rawValue).e164;
    else if (kind === 'email') val = normalizeEmail(rawValue);
    else val = cleanStr(rawValue, 160).toLowerCase();
    if (!val) return null;
    const row = db.prepare('SELECT cuid FROM customer_identities WHERE kind = ? AND normalized_value = ?').get(kind, val);
    return row ? row.cuid : null;
  }

  function bindIdentity(cuid, kind, rawValue) {
    if (!IDENTITY_KINDS.includes(kind)) throw problem('invalid-identity-kind');
    let val = '';
    if (kind === 'phone') val = normalizePhone(rawValue).e164;
    else if (kind === 'email') val = normalizeEmail(rawValue);
    else val = cleanStr(rawValue, 160).toLowerCase();
    if (!val) return false;
    const existing = db.prepare('SELECT cuid FROM customer_identities WHERE kind = ? AND normalized_value = ?').get(kind, val);
    if (existing) {
      if (existing.cuid === cuid) return false;
      throw problem('identity-conflict', { kind, value: val, existingCuid: existing.cuid });
    }
    db.prepare('INSERT INTO customer_identities (kind, normalized_value, cuid, created_at) VALUES (?, ?, ?, ?)')
      .run(kind, val, cuid, isoNow());
    return true;
  }

  function getCustomer(cuid) {
    const row = db.prepare('SELECT * FROM customers WHERE cuid = ?').get(cuid);
    return hydrateCustomer(row);
  }

  function findCuidByLegacy(siteId, legacyId) {
    const row = db.prepare('SELECT cuid FROM legacy_customer_map WHERE site_id = ? AND legacy_id = ?').get(cleanStr(siteId, 40), cleanStr(legacyId, 120));
    return row ? row.cuid : null;
  }

  function bindLegacyMap(siteId, legacyId, cuid) {
    const s = cleanStr(siteId, 40), l = cleanStr(legacyId, 120);
    if (!s || !l) return;
    db.prepare('INSERT OR REPLACE INTO legacy_customer_map (site_id, legacy_id, cuid, created_at) VALUES (?, ?, ?, ?)')
      .run(s, l, cuid, isoNow());
  }

  // Idempotent upsert of an atomic customer by identities (phone > email > store_cid > wa_lid).
  // When matching an existing cuid, preserves higher tier, merges teamTags union, and fills empty contact fields.
  function upsertCustomer(input = {}) {
    return transaction(() => {
      const ts = isoNow();
      const phone = normalizePhone(input.phone || input.primaryPhone || '');
      const email = normalizeEmail(input.email || input.primaryEmail || '');
      const storeCid = cleanStr(input.storeCustomerKey || '', 160).toLowerCase();
      const waLid = cleanStr(input.waLid || '', 160).toLowerCase();

      let matchedCuid = input.cuid && getCustomer(input.cuid) ? input.cuid : null;
      if (!matchedCuid && phone.e164) matchedCuid = findCuidByIdentity('phone', phone.e164);
      if (!matchedCuid && email) matchedCuid = findCuidByIdentity('email', email);
      if (!matchedCuid && storeCid) matchedCuid = findCuidByIdentity('store_cid', storeCid);
      if (!matchedCuid && waLid) matchedCuid = findCuidByIdentity('wa_lid', waLid);

      const incomingTags = Array.isArray(input.teamTags) ? [...new Set(input.teamTags.map(t => cleanStr(t, 80)).filter(Boolean))] : [];
      const incomingTier = TIERS.includes(input.tier) ? input.tier : '';
      const incomingWaStatus = WA_STATUSES.includes(input.waStatus) ? input.waStatus : '';

      if (!matchedCuid) {
        const cuid = input.cuid && /^cuid_[a-z0-9_]{8,48}$/i.test(input.cuid) ? input.cuid : makeCuid(now());
        const ownerUserId = cleanStr(input.ownerUserId || '', 80) || null;
        const poolStatus = POOL_STATUSES.includes(input.poolStatus)
          ? input.poolStatus
          : (ownerUserId ? 'assigned' : 'public_pool');
        const createdAt = cleanStr(input.createdAt, 40) || ts;
        const lastActivityAt = cleanStr(input.lastActivityAt, 40) || createdAt;
        db.prepare(`INSERT INTO customers (
          cuid, name, primary_phone, primary_email, address_json, postal_code, birthday,
          language, wa_status, owner_user_id, previous_owner_user_id, pool_status, pool_reason,
          rescue_priority, tier, customer_status, engagement, notes, team_tags_json, source,
          has_urgent_pool_activity, urgent_activity_note, last_activity_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          cuid,
          cleanStr(input.name || '', 120),
          phone.e164,
          email,
          JSON.stringify(input.address && typeof input.address === 'object' ? input.address : {}),
          cleanStr(input.postalCode || '', 32),
          input.birthday ? cleanStr(input.birthday, 20) : null,
          cleanStr(input.language || '', 40),
          incomingWaStatus || 'unknown',
          ownerUserId,
          cleanStr(input.previousOwnerUserId || '', 80) || null,
          poolStatus,
          cleanStr(input.poolReason || '', 120),
          RESCUE_PRIORITIES.includes(input.rescuePriority) ? input.rescuePriority : '',
          incomingTier,
          cleanStr(input.customerStatus || '', 40),
          cleanStr(input.engagement || 'open', 40) || 'open',
          cleanStr(input.notes || '', 4000),
          JSON.stringify(incomingTags),
          cleanStr(input.source || '', 120),
          input.hasUrgentPoolActivity ? 1 : 0,
          cleanStr(input.urgentActivityNote || '', 200),
          lastActivityAt,
          createdAt,
          ts
        );
        if (phone.e164) bindIdentity(cuid, 'phone', phone.e164);
        if (email) bindIdentity(cuid, 'email', email);
        if (storeCid) bindIdentity(cuid, 'store_cid', storeCid);
        if (waLid) bindIdentity(cuid, 'wa_lid', waLid);
        if (ownerUserId) {
          grantPermission({ cuid, userId: ownerUserId, roleType: 'owner', grantedReason: input.grantedReason || 'initial_create', grantedBy: input.actorUserId || 'system' });
        }
        return { cuid, created: true, customer: getCustomer(cuid) };
      }

      // Merge into existing atomic customer (idempotent, never downgrades tier or drops teamTags)
      const cur = getCustomer(matchedCuid);
      const nextName = cur.name || cleanStr(input.name || '', 120);
      const nextPhone = cur.primaryPhone || phone.e164;
      const nextEmail = cur.primaryEmail || email;
      const nextAddress = Object.keys(cur.address || {}).length ? cur.address : (input.address && typeof input.address === 'object' ? input.address : {});
      const nextPostal = cur.postalCode || cleanStr(input.postalCode || '', 32);
      const nextBirthday = cur.birthday || (input.birthday ? cleanStr(input.birthday, 20) : null);
      const nextLanguage = cur.language || cleanStr(input.language || '', 40);
      const nextWaStatus = cur.waStatus === 'registered'
        ? 'registered'
        : (incomingWaStatus || cur.waStatus);
      const nextTier = input.forceTier !== undefined && TIERS.includes(input.forceTier)
        ? input.forceTier
        : higherTier(cur.tier, incomingTier);
      const nextStatus = input.forceCustomerStatus !== undefined
        ? cleanStr(input.forceCustomerStatus, 40)
        : (cur.customerStatus || cleanStr(input.customerStatus || '', 40));
      const nextEngagement = input.forceEngagement !== undefined
        ? (cleanStr(input.forceEngagement, 40) || 'open')
        : (cur.engagement || cleanStr(input.engagement || 'open', 40));
      const mergedTags = [...new Set([...(cur.teamTags || []), ...incomingTags])];
      let nextNotes = cur.notes;
      const inNote = cleanStr(input.notes || '', 4000);
      if (input.forceNotes !== undefined) nextNotes = cleanStr(input.forceNotes, 4000);
      else if (inNote && !cur.notes.includes(inNote)) nextNotes = cur.notes ? `${cur.notes}\n---\n${inNote}`.slice(0, 4000) : inNote;
      const nextSource = cur.source || cleanStr(input.source || '', 120);
      const inActivity = cleanStr(input.lastActivityAt || '', 40);
      const nextActivity = inActivity && inActivity > cur.lastActivityAt ? inActivity : cur.lastActivityAt;

      db.prepare(`UPDATE customers SET
        name = ?, primary_phone = ?, primary_email = ?, address_json = ?, postal_code = ?,
        birthday = ?, language = ?, wa_status = ?, tier = ?, customer_status = ?,
        engagement = ?, notes = ?, team_tags_json = ?, source = ?, last_activity_at = ?, updated_at = ?
        WHERE cuid = ?`).run(
        nextName, nextPhone, nextEmail, JSON.stringify(nextAddress), nextPostal,
        nextBirthday, nextLanguage, nextWaStatus, nextTier, nextStatus,
        nextEngagement, nextNotes, JSON.stringify(mergedTags), nextSource, nextActivity, ts, matchedCuid
      );

      if (phone.e164 && !findCuidByIdentity('phone', phone.e164)) bindIdentity(matchedCuid, 'phone', phone.e164);
      if (email && !findCuidByIdentity('email', email)) bindIdentity(matchedCuid, 'email', email);
      if (storeCid && !findCuidByIdentity('store_cid', storeCid)) bindIdentity(matchedCuid, 'store_cid', storeCid);
      if (waLid && !findCuidByIdentity('wa_lid', waLid)) bindIdentity(matchedCuid, 'wa_lid', waLid);

      return { cuid: matchedCuid, created: false, customer: getCustomer(matchedCuid) };
    });
  }

  // Direct patch of Layer 1 global business attributes on cuid (never touches Layer 2 user_customer_prefs).
  function patchCustomerGlobal(cuid, patch = {}, actorUserId = 'system') {
    return transaction(() => {
      const cur = getCustomer(cuid);
      if (!cur) throw problem('not-found');
      const ts = isoNow();
      const nextName = patch.name !== undefined ? cleanStr(patch.name, 120) : cur.name;
      const nextTier = patch.tier !== undefined ? (TIERS.includes(patch.tier) ? patch.tier : (() => { throw problem('invalid-request'); })()) : cur.tier;
      const nextStatus = patch.customerStatus !== undefined ? cleanStr(patch.customerStatus, 40) : cur.customerStatus;
      const nextEngagement = patch.engagement !== undefined ? (cleanStr(patch.engagement, 40) || 'open') : cur.engagement;
      const nextNotes = patch.notes !== undefined ? cleanStr(patch.notes, 4000) : cur.notes;
      const nextTags = patch.teamTags !== undefined
        ? (Array.isArray(patch.teamTags) ? [...new Set(patch.teamTags.map(t => cleanStr(t, 80)).filter(Boolean))] : (() => { throw problem('invalid-request'); })())
        : cur.teamTags;
      const nextBirthday = patch.birthday !== undefined ? (patch.birthday ? cleanStr(patch.birthday, 20) : null) : cur.birthday;
      const nextLanguage = patch.language !== undefined ? cleanStr(patch.language, 40) : cur.language;
      const nextAddress = patch.address !== undefined && typeof patch.address === 'object' ? patch.address : cur.address;
      const nextPostal = patch.postalCode !== undefined ? cleanStr(patch.postalCode, 32) : cur.postalCode;
      const nextWaStatus = patch.waStatus !== undefined
        ? (WA_STATUSES.includes(patch.waStatus) ? patch.waStatus : (() => { throw problem('invalid-request'); })())
        : cur.waStatus;

      let nextEmail = cur.primaryEmail;
      if (patch.primaryEmail !== undefined) {
        const em = patch.primaryEmail ? normalizeEmail(patch.primaryEmail) : '';
        if (patch.primaryEmail && !em) throw problem('invalid-request');
        nextEmail = em;
        if (em) bindIdentity(cuid, 'email', em);
      }

      const nextExtra = (patch.extra && typeof patch.extra === 'object' && !Array.isArray(patch.extra))
        ? { ...(cur.extra || {}), ...patch.extra }
        : (cur.extra || {});
      const nextSource = patch.source !== undefined ? cleanStr(patch.source, 80) : cur.source;

      db.prepare(`UPDATE customers SET
        name = ?, primary_email = ?, address_json = ?, postal_code = ?, birthday = ?,
        language = ?, wa_status = ?, tier = ?, customer_status = ?, engagement = ?,
        notes = ?, team_tags_json = ?, source = ?, extra_json = ?, updated_at = ?
        WHERE cuid = ?`).run(
        nextName, nextEmail, JSON.stringify(nextAddress), nextPostal, nextBirthday,
        nextLanguage, nextWaStatus, nextTier, nextStatus, nextEngagement,
        nextNotes, JSON.stringify(nextTags), nextSource, JSON.stringify(nextExtra), ts, cuid
      );
      logAudit(actorUserId, 'customer.patch_global', 'customer', cuid, { fields: Object.keys(patch) });
      return getCustomer(cuid);
    });
  }

  // ---- Layer 2: Per-agent isolated workspace view preferences ----
  function getUserCustomerPrefs(userId, cuid) {
    const row = db.prepare('SELECT * FROM user_customer_prefs WHERE user_id = ? AND cuid = ?').get(cleanStr(userId, 80), cuid);
    return hydratePrefs(row);
  }

  function setUserCustomerPrefs(userId, cuid, patch = {}) {
    const uid = cleanStr(userId, 80);
    if (!uid || !getCustomer(cuid)) throw problem('not-found');
    const cur = getUserCustomerPrefs(uid, cuid);
    const ts = isoNow();
    const chatGroups = patch.chatGroups !== undefined
      ? (Array.isArray(patch.chatGroups) ? [...new Set(patch.chatGroups.map(x => cleanStr(x, 80)).filter(Boolean))] : cur.chatGroups)
      : cur.chatGroups;
    const privateTags = patch.privateTags !== undefined
      ? (Array.isArray(patch.privateTags) ? [...new Set(patch.privateTags.map(x => cleanStr(x, 80)).filter(Boolean))] : cur.privateTags)
      : cur.privateTags;
    const pinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : (cur.pinned ? 1 : 0);
    const draftText = patch.draftText !== undefined ? cleanStr(patch.draftText, 4000) : cur.draftText;
    const unreadCount = patch.unreadCount !== undefined ? Math.max(0, Math.floor(Number(patch.unreadCount) || 0)) : cur.unreadCount;
    const lastReadAt = patch.lastReadAt !== undefined ? (patch.lastReadAt ? cleanStr(patch.lastReadAt, 40) : null) : cur.lastReadAt;
    const nextExtra = (patch.extra && typeof patch.extra === 'object' && !Array.isArray(patch.extra))
      ? { ...(cur.extra || {}), ...patch.extra }
      : (cur.extra || {});

    db.prepare(`INSERT INTO user_customer_prefs (user_id, cuid, chat_groups_json, private_tags_json, pinned, draft_text, unread_count, last_read_at, extra_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, cuid) DO UPDATE SET
        chat_groups_json = excluded.chat_groups_json,
        private_tags_json = excluded.private_tags_json,
        pinned = excluded.pinned,
        draft_text = excluded.draft_text,
        unread_count = excluded.unread_count,
        last_read_at = excluded.last_read_at,
        extra_json = excluded.extra_json,
        updated_at = excluded.updated_at`).run(
      uid, cuid, JSON.stringify(chatGroups), JSON.stringify(privateTags), pinned, draftText, unreadCount, lastReadAt, JSON.stringify(nextExtra), ts
    );
    return getUserCustomerPrefs(uid, cuid);
  }

  function upsertUserWorkspaceDef(userId, kind, itemId, data) {
    db.prepare(`INSERT INTO user_workspace_defs (user_id, kind, item_id, data_json, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user_id, kind, item_id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at`)
      .run(cleanStr(userId, 80), kind, cleanStr(itemId, 80), JSON.stringify(data || {}), isoNow());
  }

  function listUserWorkspaceDefs(userId, kind = null) {
    const uid = cleanStr(userId, 80);
    const rows = kind
      ? db.prepare('SELECT kind, item_id, data_json FROM user_workspace_defs WHERE user_id = ? AND kind = ? ORDER BY item_id').all(uid, kind)
      : db.prepare('SELECT kind, item_id, data_json FROM user_workspace_defs WHERE user_id = ? ORDER BY kind, item_id').all(uid);
    return rows.map(r => ({ kind: r.kind, id: r.item_id, data: safeJsonParse(r.data_json, {}) }));
  }

  function deleteUserWorkspaceDef(userId, kind, itemId) {
    db.prepare('DELETE FROM user_workspace_defs WHERE user_id = ? AND kind = ? AND item_id = ?')
      .run(cleanStr(userId, 80), cleanStr(kind, 40), cleanStr(itemId, 80));
  }

  // ---- Per-user V2 Canary Feature Flags (zero schema touch on auth.db) ----
  function getCanaryFlag(username) {
    const uid = cleanStr(username, 80);
    const r = db.prepare('SELECT * FROM v2_feature_flags WHERE username = ?').get(uid);
    return r
      ? { username: r.username, v2Workspace: Boolean(r.v2_workspace), updatedBy: r.updated_by || '', updatedAt: r.updated_at }
      : { username: uid, v2Workspace: false, updatedBy: '', updatedAt: null };
  }

  function setCanaryFlag(username, { v2Workspace = false, actorUserId = 'system' } = {}) {
    const uid = cleanStr(username, 80);
    if (!uid) throw problem('invalid-request');
    const ts = isoNow();
    const flag = v2Workspace ? 1 : 0;
    db.prepare(`INSERT INTO v2_feature_flags (username, v2_workspace, updated_by, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(username) DO UPDATE SET
        v2_workspace = excluded.v2_workspace,
        updated_by = excluded.updated_by,
        updated_at = excluded.updated_at`).run(uid, flag, cleanStr(actorUserId, 80), ts);
    logAudit(actorUserId, 'canary.flag_update', 'user', uid, { v2Workspace: Boolean(flag) });
    return getCanaryFlag(uid);
  }

  function listCanaryFlags() {
    return db.prepare('SELECT * FROM v2_feature_flags ORDER BY username ASC').all().map(r => ({
      username: r.username,
      v2Workspace: Boolean(r.v2_workspace),
      updatedBy: r.updated_by || '',
      updatedAt: r.updated_at,
    }));
  }

  function getCompatKv(userId, key) {
    const r = db.prepare('SELECT json FROM user_compat_kv WHERE user_id = ? AND key = ?').get(cleanStr(userId, 80), cleanStr(key, 80));
    return r ? safeJsonParse(r.json, null) : null;
  }

  function setCompatKv(userId, key, val) {
    db.prepare(`INSERT INTO user_compat_kv (user_id, key, json, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id, key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`)
      .run(cleanStr(userId, 80), cleanStr(key, 80), JSON.stringify(val), isoNow());
  }

  function deleteCompatKv(userId, key) {
    db.prepare('DELETE FROM user_compat_kv WHERE user_id = ? AND key = ?').run(cleanStr(userId, 80), cleanStr(key, 80));
  }

  function listCompatKv(userId) {
    const out = {};
    for (const r of db.prepare('SELECT key, json FROM user_compat_kv WHERE user_id = ?').all(cleanStr(userId, 80))) {
      out[r.key] = safeJsonParse(r.json, null);
    }
    return out;
  }

  function updateSlotLiveMeta(slotId, { phoneE164 = '', sessions = null } = {}) {
    const row = db.prepare('SELECT slot_id, phone_e164, meta_json FROM wa_slots WHERE slot_id = ?').get(cleanStr(slotId, 40));
    if (!row) return null;
    const meta = safeJsonParse(row.meta_json, {});
    const nextMeta = { ...meta };
    if (Array.isArray(sessions)) nextMeta.sessions = sessions;
    const nextPhone = phoneE164 ? normalizePhone(phoneE164).e164 || row.phone_e164 : row.phone_e164;
    const prevMetaJson = row.meta_json || '{}';
    const nextMetaJson = JSON.stringify(nextMeta);
    if (nextPhone === row.phone_e164 && nextMetaJson === prevMetaJson) return hydrateSlot(db.prepare('SELECT * FROM wa_slots WHERE slot_id = ?').get(row.slot_id));
    db.prepare('UPDATE wa_slots SET phone_e164 = ?, meta_json = ?, updated_at = ? WHERE slot_id = ?')
      .run(nextPhone, nextMetaJson, isoNow(), row.slot_id);
    return hydrateSlot(db.prepare('SELECT * FROM wa_slots WHERE slot_id = ?').get(row.slot_id));
  }

  function upsertTeamTagDef(kind, itemId, data) {
    db.prepare(`INSERT INTO team_tag_defs (kind, item_id, data_json, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(kind, item_id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at`)
      .run(kind, cleanStr(itemId, 80), JSON.stringify(data || {}), isoNow());
  }

  function listTeamTagDefs() {
    return db.prepare('SELECT kind, item_id, data_json FROM team_tag_defs ORDER BY kind, item_id').all()
      .map(r => ({ kind: r.kind, id: r.item_id, data: safeJsonParse(r.data_json, {}) }));
  }

  // ---- Permissions (ACL nodes) ----
  function grantPermission({ cuid, userId, roleType = 'collaborator', canView = true, canMessage = true, canFollowup = true, canEdit = true, grantedReason = '', grantedBy = 'system' }) {
    if (!PERM_ROLES.includes(roleType)) throw problem('invalid-request');
    const uid = cleanStr(userId, 80);
    if (!uid) throw problem('invalid-request');
    const ts = isoNow();
    db.prepare(`INSERT INTO customer_permissions (cuid, user_id, role_type, can_view, can_message, can_followup, can_edit, granted_reason, granted_by, granted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(cuid, user_id) DO UPDATE SET
        role_type = excluded.role_type,
        can_view = excluded.can_view,
        can_message = excluded.can_message,
        can_followup = excluded.can_followup,
        can_edit = excluded.can_edit,
        granted_reason = excluded.granted_reason,
        granted_by = excluded.granted_by,
        granted_at = excluded.granted_at`).run(
      cuid, uid, roleType, canView ? 1 : 0, canMessage ? 1 : 0, canFollowup ? 1 : 0, canEdit ? 1 : 0,
      cleanStr(grantedReason, 160), cleanStr(grantedBy, 80), ts
    );
  }

  function revokePermission(cuid, userId) {
    db.prepare('DELETE FROM customer_permissions WHERE cuid = ? AND user_id = ?').run(cuid, cleanStr(userId, 80));
  }

  function listPermissions(cuid) {
    return db.prepare('SELECT * FROM customer_permissions WHERE cuid = ? ORDER BY role_type, user_id').all(cuid).map(r => ({
      cuid: r.cuid,
      userId: r.user_id,
      roleType: r.role_type,
      canView: Boolean(r.can_view),
      canMessage: Boolean(r.can_message),
      canFollowup: Boolean(r.can_followup),
      canEdit: Boolean(r.can_edit),
      grantedReason: r.granted_reason,
      grantedBy: r.granted_by,
      grantedAt: r.granted_at,
    }));
  }

  function getPermission(cuid, userId) {
    const r = db.prepare('SELECT * FROM customer_permissions WHERE cuid = ? AND user_id = ?').get(cuid, cleanStr(userId, 80));
    if (!r) return null;
    return {
      cuid: r.cuid,
      userId: r.user_id,
      roleType: r.role_type,
      canView: Boolean(r.can_view),
      canMessage: Boolean(r.can_message),
      canFollowup: Boolean(r.can_followup),
      canEdit: Boolean(r.can_edit),
      grantedReason: r.granted_reason,
      grantedBy: r.granted_by,
      grantedAt: r.granted_at,
    };
  }

  // ---- Storefront 12-attribute profiles (placeholder-ready) ----
  function upsertStoreProfile(cuid, storeDomain, profile = {}) {
    const dom = cleanStr(storeDomain, 120).toLowerCase();
    if (!dom || !getCustomer(cuid)) throw problem('invalid-request');
    const cur = db.prepare('SELECT * FROM customer_store_profiles WHERE cuid = ? AND store_domain = ?').get(cuid, dom);
    const ts = isoNow();
    const storeCustomerId = cleanStr(profile.storeCustomerId ?? cur?.store_customer_id ?? '', 120);
    const mediaBuyer = cleanStr(profile.mediaBuyer ?? cur?.media_buyer ?? '', 80);
    const attribution = profile.attribution !== undefined ? profile.attribution : safeJsonParse(cur?.attribution_json, {});
    const firstVisitedAt = profile.firstVisitedAt || cur?.first_visited_at || ts;
    const lastVisitedAt = profile.lastVisitedAt || ts;
    const followed = profile.followedProducts !== undefined ? profile.followedProducts : safeJsonParse(cur?.followed_products_json, []);
    const viewed = profile.viewedProducts !== undefined ? profile.viewedProducts : safeJsonParse(cur?.viewed_products_json, []);
    const cart = profile.cartItems !== undefined ? profile.cartItems : safeJsonParse(cur?.cart_items_json, []);
    const purchased = profile.purchasedProducts !== undefined ? profile.purchasedProducts : safeJsonParse(cur?.purchased_products_json, []);

    db.prepare(`INSERT INTO customer_store_profiles (
      cuid, store_domain, store_customer_id, media_buyer, attribution_json,
      first_visited_at, last_visited_at, followed_products_json, viewed_products_json,
      cart_items_json, purchased_products_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(cuid, store_domain) DO UPDATE SET
      store_customer_id = excluded.store_customer_id,
      media_buyer = excluded.media_buyer,
      attribution_json = excluded.attribution_json,
      first_visited_at = COALESCE(customer_store_profiles.first_visited_at, excluded.first_visited_at),
      last_visited_at = MAX(COALESCE(customer_store_profiles.last_visited_at, ''), excluded.last_visited_at),
      followed_products_json = excluded.followed_products_json,
      viewed_products_json = excluded.viewed_products_json,
      cart_items_json = excluded.cart_items_json,
      purchased_products_json = excluded.purchased_products_json,
      updated_at = excluded.updated_at`).run(
      cuid, dom, storeCustomerId, mediaBuyer, JSON.stringify(attribution || {}),
      firstVisitedAt, lastVisitedAt, JSON.stringify(followed || []), JSON.stringify(viewed || []),
      JSON.stringify(cart || []), JSON.stringify(purchased || []), ts
    );
    if (storeCustomerId && !findCuidByIdentity('store_cid', `${dom}:${storeCustomerId}`)) {
      try { bindIdentity(cuid, 'store_cid', `${dom}:${storeCustomerId}`); } catch {}
    }
    return listStoreProfiles(cuid).find(p => p.storeDomain === dom);
  }

  function listStoreProfiles(cuid) {
    return db.prepare('SELECT * FROM customer_store_profiles WHERE cuid = ? ORDER BY last_visited_at DESC').all(cuid).map(r => ({
      cuid: r.cuid,
      storeDomain: r.store_domain,
      storeCustomerId: r.store_customer_id,
      mediaBuyer: r.media_buyer,
      attribution: safeJsonParse(r.attribution_json, {}),
      firstVisitedAt: r.first_visited_at || null,
      lastVisitedAt: r.last_visited_at || null,
      followedProducts: safeJsonParse(r.followed_products_json, []),
      viewedProducts: safeJsonParse(r.viewed_products_json, []),
      cartItems: safeJsonParse(r.cart_items_json, []),
      purchasedProducts: safeJsonParse(r.purchased_products_json, []),
      updatedAt: r.updated_at,
    }));
  }

  // ---- Global Orders & 17TRACK Shipments (placeholder-ready + out-of-order guard) ----
  function upsertOrder(input = {}) {
    return transaction(() => {
      const cuid = input.cuid;
      if (!cuid || !getCustomer(cuid)) throw problem('not-found');
      const ts = isoNow();
      const storeDomain = cleanStr(input.storeDomain || '', 120).toLowerCase();
      const extId = cleanStr(input.externalOrderId || '', 120);
      const chkId = cleanStr(input.checkoutId || '', 120);
      const sourceUpdatedAt = cleanStr(input.sourceUpdatedAt || ts, 40);

      let existing = null;
      if (extId) {
        existing = db.prepare('SELECT * FROM orders WHERE store_domain = ? AND external_order_id = ?').get(storeDomain, extId);
      }
      if (!existing && chkId) {
        existing = db.prepare('SELECT * FROM orders WHERE store_domain = ? AND checkout_id = ?').get(storeDomain, chkId);
      }
      if (!existing && input.id) {
        existing = db.prepare('SELECT * FROM orders WHERE id = ?').get(input.id);
      }

      if (existing) {
        // Out-of-order protection: ignore stale webhook snapshot if source_updated_at is older
        if (existing.source_updated_at && sourceUpdatedAt && sourceUpdatedAt < existing.source_updated_at) {
          return { order: hydrateOrder(existing), ignoredStale: true };
        }
        db.prepare(`UPDATE orders SET
          external_order_id = COALESCE(NULLIF(?, ''), external_order_id),
          checkout_id = COALESCE(NULLIF(?, ''), checkout_id),
          order_number = COALESCE(NULLIF(?, ''), order_number),
          media_buyer = COALESCE(NULLIF(?, ''), media_buyer),
          order_status = COALESCE(NULLIF(?, ''), order_status),
          fulfillment_status = COALESCE(NULLIF(?, ''), fulfillment_status),
          amount = COALESCE(NULLIF(?, ''), amount),
          currency = COALESCE(NULLIF(?, ''), currency),
          items_json = ?,
          checkout_url = COALESCE(NULLIF(?, ''), checkout_url),
          source_updated_at = ?,
          updated_at = ?
          WHERE id = ?`).run(
          extId, chkId, cleanStr(input.orderNumber || '', 80), cleanStr(input.mediaBuyer || '', 80),
          cleanStr(input.orderStatus || '', 40), cleanStr(input.fulfillmentStatus || '', 40),
          cleanStr(input.amount || '', 32), cleanStr(input.currency || '', 12).toUpperCase(),
          JSON.stringify(Array.isArray(input.items) ? input.items : safeJsonParse(existing.items_json, [])),
          cleanStr(input.checkoutUrl || '', 500), sourceUpdatedAt, ts, existing.id
        );
        return { order: hydrateOrder(db.prepare('SELECT * FROM orders WHERE id = ?').get(existing.id)), ignoredStale: false };
      }

      const id = cleanStr(input.id || '', 80) || makeId('ord', now());
      db.prepare(`INSERT INTO orders (
        id, cuid, store_domain, external_order_id, checkout_id, order_number, media_buyer,
        order_status, fulfillment_status, amount, currency, items_json, checkout_url,
        source_updated_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, cuid, storeDomain, extId, chkId, cleanStr(input.orderNumber || '', 80), cleanStr(input.mediaBuyer || '', 80),
        cleanStr(input.orderStatus || 'created', 40), cleanStr(input.fulfillmentStatus || 'unfulfilled', 40),
        cleanStr(input.amount || '', 32), cleanStr(input.currency || 'USD', 12).toUpperCase(),
        JSON.stringify(Array.isArray(input.items) ? input.items : []),
        cleanStr(input.checkoutUrl || '', 500), sourceUpdatedAt, cleanStr(input.createdAt || ts, 40), ts
      );
      return { order: hydrateOrder(db.prepare('SELECT * FROM orders WHERE id = ?').get(id)), ignoredStale: false };
    });
  }

  function upsertShipment(orderId, shipment = {}) {
    const tn = cleanStr(shipment.trackingNumber || '', 120);
    if (!tn) throw problem('invalid-request');
    const ts = isoNow();
    const id = makeId('shp', now());
    db.prepare(`INSERT INTO order_shipments (id, order_id, tracking_number, carrier, status, last_event_text, last_event_at, tracking_url, raw_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(order_id, tracking_number) DO UPDATE SET
        carrier = COALESCE(NULLIF(excluded.carrier, ''), order_shipments.carrier),
        status = excluded.status,
        last_event_text = excluded.last_event_text,
        last_event_at = excluded.last_event_at,
        tracking_url = COALESCE(NULLIF(excluded.tracking_url, ''), order_shipments.tracking_url),
        raw_json = excluded.raw_json,
        updated_at = excluded.updated_at`).run(
      id, orderId, tn, cleanStr(shipment.carrier || '', 80), cleanStr(shipment.status || 'in_transit', 40),
      cleanStr(shipment.lastEventText || '', 400), shipment.lastEventAt ? cleanStr(shipment.lastEventAt, 40) : null,
      cleanStr(shipment.trackingUrl || '', 500), JSON.stringify(shipment.raw || {}), ts
    );
    return db.prepare('SELECT * FROM order_shipments WHERE order_id = ? AND tracking_number = ?').get(orderId, tn);
  }

  // ---- Followups ----
  function hydrateFollowup(r) {
    if (!r) return null;
    return {
      id: r.id,
      cuid: r.cuid,
      siteId: r.site_id,
      legacyId: r.legacy_id,
      status: r.status,
      dueAt: r.due_at,
      note: r.note,
      ownerUserId: r.owner_user_id,
      createdBy: r.created_by,
      completedAt: r.completed_at || null,
      data: safeJsonParse(r.data_json, {}),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      ...(r.customer_name !== undefined ? {
        customer: {
          cuid: r.cuid,
          name: r.customer_name || '',
          primaryPhone: r.primary_phone || '',
          primaryEmail: r.primary_email || '',
          tier: r.tier || '',
          ownerUserId: r.customer_owner_user_id || null,
        },
      } : {}),
    };
  }

  function getFollowupById(id) {
    return hydrateFollowup(db.prepare('SELECT * FROM followups WHERE id = ?').get(cleanStr(id, 80)));
  }

  function listFollowups({ user, status = '', cuid = '', limit = 100 } = {}) {
    const isMgr = user && (user.role === 'admin' || user.role === 'supervisor');
    const lim = Math.max(1, Math.min(300, Math.floor(Number(limit) || 100)));
    const clauses = [];
    const bind = [];
    if (!isMgr && user?.username) {
      clauses.push('(c.owner_user_id = ? OR f.owner_user_id = ? OR EXISTS (SELECT 1 FROM customer_permissions cp WHERE cp.cuid = c.cuid AND cp.user_id = ? AND cp.can_view = 1))');
      bind.push(user.username, user.username, user.username);
    }
    if (status && ['open', 'done', 'cancelled'].includes(status)) {
      clauses.push('f.status = ?');
      bind.push(status);
    }
    if (cuid) {
      clauses.push('f.cuid = ?');
      bind.push(cleanStr(cuid, 80));
    }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    const rows = db.prepare(`SELECT f.*, c.name AS customer_name, c.primary_phone, c.primary_email, c.tier, c.owner_user_id AS customer_owner_user_id
      FROM followups f JOIN customers c ON c.cuid = f.cuid ${where}
      ORDER BY CASE f.status WHEN 'open' THEN 0 WHEN 'done' THEN 1 ELSE 2 END ASC,
        CASE WHEN f.due_at = '' THEN 1 ELSE 0 END ASC, f.due_at ASC, f.updated_at DESC
      LIMIT ?`).all(...bind, lim);
    return rows.map(hydrateFollowup);
  }

  function upsertFollowup(input = {}) {
    const cuid = input.cuid;
    if (!cuid || !getCustomer(cuid)) throw problem('not-found');
    const ts = isoNow();
    const siteId = cleanStr(input.siteId || '', 40);
    const legacyId = cleanStr(input.legacyId || '', 120);
    const existing = (siteId && legacyId)
      ? db.prepare('SELECT id FROM followups WHERE site_id = ? AND legacy_id = ?').get(siteId, legacyId)
      : (input.id ? db.prepare('SELECT id FROM followups WHERE id = ?').get(input.id) : null);
    const status = ['open', 'done', 'cancelled'].includes(input.status) ? input.status : 'open';
    if (existing) {
      db.prepare(`UPDATE followups SET status = ?, due_at = ?, note = ?, owner_user_id = ?, completed_at = ?, data_json = ?, updated_at = ? WHERE id = ?`)
        .run(status, cleanStr(input.dueAt || '', 40), cleanStr(input.note || '', 2000), cleanStr(input.ownerUserId || '', 80),
          input.completedAt ? cleanStr(input.completedAt, 40) : null, JSON.stringify(input.data || {}), ts, existing.id);
      return hydrateFollowup(db.prepare('SELECT * FROM followups WHERE id = ?').get(existing.id));
    }
    const id = cleanStr(input.id || '', 80) || makeId('fu', now());
    db.prepare(`INSERT INTO followups (id, cuid, site_id, legacy_id, status, due_at, note, owner_user_id, created_by, completed_at, data_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, cuid, siteId, legacyId, status, cleanStr(input.dueAt || '', 40), cleanStr(input.note || '', 2000),
      cleanStr(input.ownerUserId || '', 80), cleanStr(input.createdBy || '', 80),
      input.completedAt ? cleanStr(input.completedAt, 40) : null, JSON.stringify(input.data || {}),
      cleanStr(input.createdAt || ts, 40), ts
    );
    return hydrateFollowup(db.prepare('SELECT * FROM followups WHERE id = ?').get(id));
  }

  // ---- Cross-channel messages (idempotent by channel + slot_id + external_msg_id) ----
  function appendMessage(input = {}) {
    const cuid = input.cuid;
    if (!cuid || !getCustomer(cuid)) throw problem('not-found');
    const channel = CHANNELS.includes(input.channel) ? input.channel : 'whatsapp';
    const direction = ['in', 'out', 'system'].includes(input.direction) ? input.direction : 'in';
    const slotId = cleanStr(input.slotId || '', 60);
    const externalMsgId = cleanStr(input.externalMsgId || '', 160);
    const ts = isoNow();
    const sentAt = cleanStr(input.sentAt || ts, 40);

    if (externalMsgId) {
      const dup = db.prepare('SELECT * FROM channel_messages WHERE channel = ? AND slot_id = ? AND external_msg_id = ?').get(channel, slotId, externalMsgId);
      if (dup) return { message: hydrateMessage(dup), duplicate: true };
    }

    const id = cleanStr(input.id || '', 80) || makeId('msg', now());
    db.prepare(`INSERT INTO channel_messages (
      id, cuid, channel, slot_id, external_msg_id, thread_key, direction, sender_user_id,
      subject, body_text, translated_text, media_json, status, sent_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, cuid, channel, slotId, externalMsgId, cleanStr(input.threadKey || '', 160),
      direction, cleanStr(input.senderUserId || '', 80), cleanStr(input.subject || '', 240),
      cleanStr(input.bodyText || '', 8000), cleanStr(input.translatedText || '', 8000),
      JSON.stringify(input.media && typeof input.media === 'object' ? input.media : {}),
      cleanStr(input.status || 'sent', 32), sentAt, ts
    );

    // Bump customer last_activity_at if newer
    db.prepare('UPDATE customers SET last_activity_at = MAX(last_activity_at, ?), updated_at = ? WHERE cuid = ?').run(sentAt, ts, cuid);
    return { message: hydrateMessage(db.prepare('SELECT * FROM channel_messages WHERE id = ?').get(id)), duplicate: false };
  }

  function getMessageById(msgId) {
    return hydrateMessage(db.prepare('SELECT * FROM channel_messages WHERE id = ?').get(cleanStr(msgId, 80)));
  }

  function updateMessageTranslation(msgId, translatedText) {
    const id = cleanStr(msgId, 80);
    const cur = db.prepare('SELECT * FROM channel_messages WHERE id = ?').get(id);
    if (!cur) throw problem('not-found');
    db.prepare('UPDATE channel_messages SET translated_text = ? WHERE id = ?').run(cleanStr(translatedText, 8000), id);
    return hydrateMessage(db.prepare('SELECT * FROM channel_messages WHERE id = ?').get(id));
  }

  function updateMessageTranscript(msgId, transcript) {
    const id = cleanStr(msgId, 80);
    const cur = db.prepare('SELECT * FROM channel_messages WHERE id = ?').get(id);
    if (!cur) throw problem('not-found');
    const media = safeJsonParse(cur.media_json, {});
    media.transcript = cleanStr(transcript, 8000);
    db.prepare('UPDATE channel_messages SET media_json = ? WHERE id = ?').run(JSON.stringify(media), id);
    return hydrateMessage(db.prepare('SELECT * FROM channel_messages WHERE id = ?').get(id));
  }

  function updateMessageMeta(msgId, patch = {}) {
    const id = cleanStr(msgId, 80);
    const cur = db.prepare('SELECT * FROM channel_messages WHERE id = ?').get(id);
    if (!cur) throw problem('not-found');
    const media = safeJsonParse(cur.media_json, {});
    for (const [k, v] of Object.entries(patch || {})) {
      if (v === undefined || v === null || v === false) delete media[k];
      else media[k] = v;
    }
    db.prepare('UPDATE channel_messages SET media_json = ? WHERE id = ?').run(JSON.stringify(media), id);
    return hydrateMessage(db.prepare('SELECT * FROM channel_messages WHERE id = ?').get(id));
  }

  const RECEIPT_RANK = { failed: 0, pending: 1, sent: 2, server: 2, delivered: 3, device: 3, read: 4, played: 5 };
  function updateMessageStatusByExternalId(slotId, externalMsgId, rawStatus) {
    const sid = cleanStr(slotId, 60);
    const ext = cleanStr(externalMsgId, 160);
    const st = cleanStr(rawStatus, 32).toLowerCase();
    if (!sid || !ext || !Object.hasOwn(RECEIPT_RANK, st)) return null;
    const norm = st === 'server' ? 'sent' : st === 'device' ? 'delivered' : st;
    const cur = db.prepare("SELECT * FROM channel_messages WHERE channel = 'whatsapp' AND slot_id = ? AND external_msg_id = ?").get(sid, ext);
    if (!cur) return null;
    const curRank = RECEIPT_RANK[String(cur.status || '').toLowerCase()] ?? 1;
    const nextRank = RECEIPT_RANK[norm] ?? 1;
    if (norm !== 'failed' && nextRank <= curRank) return hydrateMessage(cur);
    db.prepare('UPDATE channel_messages SET status = ? WHERE id = ?').run(norm, cur.id);
    return hydrateMessage(db.prepare('SELECT * FROM channel_messages WHERE id = ?').get(cur.id));
  }

  function updateMessageReactionByExternalId(slotId, externalMsgId, { emoji = '', sender = '', fromMe = false } = {}) {
    const sid = cleanStr(slotId, 60);
    const ext = cleanStr(externalMsgId, 160);
    if (!sid || !ext) return null;
    const cur = db.prepare("SELECT * FROM channel_messages WHERE channel = 'whatsapp' AND slot_id = ? AND external_msg_id = ?").get(sid, ext);
    if (!cur) return null;
    const media = safeJsonParse(cur.media_json, {});
    const map = media.reactions && typeof media.reactions === 'object' && !Array.isArray(media.reactions) ? { ...media.reactions } : {};
    const actorKey = fromMe ? 'me' : (cleanStr(sender, 80) || 'peer');
    const cleanEmoji = cleanStr(emoji, 16);
    if (cleanEmoji) map[actorKey] = cleanEmoji;
    else delete map[actorKey];
    media.reactions = map;
    db.prepare('UPDATE channel_messages SET media_json = ? WHERE id = ?').run(JSON.stringify(media), cur.id);
    return hydrateMessage(db.prepare('SELECT * FROM channel_messages WHERE id = ?').get(cur.id));
  }

  function updateMessageEditOrRevoke(slotId, externalMsgId, { bodyText, revoked = false } = {}) {
    const sid = cleanStr(slotId, 60);
    const ext = cleanStr(externalMsgId, 160);
    if (!sid || !ext) return null;
    const cur = db.prepare("SELECT * FROM channel_messages WHERE channel = 'whatsapp' AND slot_id = ? AND external_msg_id = ?").get(sid, ext);
    if (!cur) return null;
    const media = safeJsonParse(cur.media_json, {});
    if (revoked) {
      media.revoked = true;
      db.prepare('UPDATE channel_messages SET body_text = ?, media_json = ? WHERE id = ?').run('[此消息已撤回]', JSON.stringify(media), cur.id);
    } else if (typeof bodyText === 'string' && bodyText.trim()) {
      media.edited = true;
      db.prepare('UPDATE channel_messages SET body_text = ?, media_json = ? WHERE id = ?').run(cleanStr(bodyText, 8000), JSON.stringify(media), cur.id);
    }
    return hydrateMessage(db.prepare('SELECT * FROM channel_messages WHERE id = ?').get(cur.id));
  }

  function getDashboardSummary(user) {
    const isMgr = user && (user.role === 'admin' || user.role === 'supervisor');
    const uid = cleanStr(user?.username || '', 80);
    const since24h = new Date(now() - 24 * 3600 * 1000).toISOString();
    const todayPrefix = isoNow().slice(0, 10);

    const custWhere = isMgr
      ? ''
      : 'WHERE (c.owner_user_id = ? OR EXISTS (SELECT 1 FROM customer_permissions cp WHERE cp.cuid = c.cuid AND cp.user_id = ? AND cp.can_view = 1))';
    const custBind = isMgr ? [] : [uid, uid];
    const cStats = db.prepare(`SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN c.tier IN ('S', 'A') THEN 1 ELSE 0 END) AS key_accounts,
      SUM(CASE WHEN c.last_activity_at >= ? THEN 1 ELSE 0 END) AS active_24h
      FROM customers c ${custWhere}`).get(since24h, ...custBind);

    const unreadRow = db.prepare('SELECT COALESCE(SUM(unread_count), 0) AS u FROM user_customer_prefs WHERE user_id = ?').get(uid);
    const fuWhere = isMgr ? "WHERE f.status = 'open'" : "WHERE f.status = 'open' AND (c.owner_user_id = ? OR f.owner_user_id = ?)";
    const fuBind = isMgr ? [] : [uid, uid];
    const fuRows = db.prepare(`SELECT f.due_at FROM followups f JOIN customers c ON c.cuid = f.cuid ${fuWhere}`).all(...fuBind);
    const nowIso = isoNow();
    let overdueFollowups = 0;
    let todayFollowups = 0;
    for (const r of fuRows) {
      const d = String(r.due_at || '');
      if (!d) continue;
      if (d.slice(0, 10) === todayPrefix) todayFollowups += 1;
      else if (d < nowIso) overdueFollowups += 1;
    }

    const msgToday = db.prepare("SELECT COUNT(*) AS cnt FROM channel_messages WHERE sent_at >= ?").get(todayPrefix + 'T00:00:00.000Z');
    const metrics = summaryMetrics();
    return {
      myCustomers: Number(cStats?.total) || 0,
      keyAccounts: Number(cStats?.key_accounts) || 0,
      active24h: Number(cStats?.active_24h) || 0,
      unreadMessages: Number(unreadRow?.u) || 0,
      openFollowups: fuRows.length,
      overdueFollowups,
      todayFollowups,
      messagesToday: Number(msgToday?.cnt) || 0,
      poolTotal: (metrics.customers.publicPool || 0) + (metrics.customers.rescuePool || 0),
      urgentPool: metrics.customers.urgentPool || 0,
      slots: metrics.slots,
      orders: metrics.orders,
    };
  }

  function listMessages(cuid, { channel = '', after = '', limit = 200 } = {}) {
    const lim = Math.max(1, Math.min(1000, Math.floor(Number(limit) || 200)));
    const afterTs = cleanStr(after, 40);
    if (afterTs) {
      const rows = channel
        ? db.prepare('SELECT * FROM channel_messages WHERE cuid = ? AND channel = ? AND sent_at > ? ORDER BY sent_at ASC LIMIT ?').all(cuid, channel, afterTs, lim)
        : db.prepare('SELECT * FROM channel_messages WHERE cuid = ? AND sent_at > ? ORDER BY sent_at ASC LIMIT ?').all(cuid, afterTs, lim);
      return rows.map(hydrateMessage);
    }
    const rows = channel
      ? db.prepare('SELECT * FROM channel_messages WHERE cuid = ? AND channel = ? ORDER BY sent_at DESC LIMIT ?').all(cuid, channel, lim).reverse()
      : db.prepare('SELECT * FROM channel_messages WHERE cuid = ? ORDER BY sent_at DESC LIMIT ?').all(cuid, lim).reverse();
    return rows.map(hydrateMessage);
  }

  // ---- Customer Activities (interaction timeline preserved from V1 activities/*) ----
  function upsertActivity({ cuid, siteId = '', legacyKey = '', text = '', actor = '', timeLabel = '', createdAt = '' }) {
    if (!cuid || !getCustomer(cuid)) throw problem('not-found');
    const sId = cleanStr(siteId, 40);
    const lKey = cleanStr(legacyKey, 160);
    const ts = cleanStr(createdAt, 40) || isoNow();
    if (sId && lKey) {
      const dup = db.prepare('SELECT id FROM customer_activities WHERE site_id = ? AND legacy_key = ?').get(sId, lKey);
      if (dup) return { id: dup.id, duplicate: true };
    }
    const id = makeId('act', now());
    db.prepare(`INSERT INTO customer_activities (id, cuid, site_id, legacy_key, text, actor, time_label, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, cuid, sId, lKey, cleanStr(text, 2000), cleanStr(actor, 80), cleanStr(timeLabel, 60), ts
    );
    return { id, duplicate: false };
  }

  function listActivities(cuid, limit = 100) {
    const lim = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
    return db.prepare('SELECT * FROM customer_activities WHERE cuid = ? ORDER BY created_at DESC LIMIT ?').all(cuid, lim).map(r => ({
      id: r.id,
      cuid: r.cuid,
      siteId: r.site_id,
      text: r.text,
      actor: r.actor,
      timeLabel: r.time_label,
      createdAt: r.created_at,
    }));
  }

  // ---- Shadow Bridge Cursors ----
  function getBridgeCursor(slotId) {
    const r = db.prepare('SELECT * FROM bridge_cursors WHERE slot_id = ?').get(cleanStr(slotId, 40));
    return r ? { slotId: r.slot_id, lastEventSeq: Number(r.last_event_seq) || 0, lastSiteVersion: Number(r.last_site_version) || 0, updatedAt: r.updated_at } : null;
  }

  function setBridgeCursor(slotId, { lastEventSeq = 0, lastSiteVersion = 0 } = {}) {
    db.prepare(`INSERT INTO bridge_cursors (slot_id, last_event_seq, last_site_version, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(slot_id) DO UPDATE SET
        last_event_seq = excluded.last_event_seq,
        last_site_version = excluded.last_site_version,
        updated_at = excluded.updated_at`).run(
      cleanStr(slotId, 40), Math.max(0, Math.floor(Number(lastEventSeq) || 0)), Math.max(0, Math.floor(Number(lastSiteVersion) || 0)), isoNow()
    );
  }

  // ---- Notifications ----
  function addNotification({ userId, cuid = null, kind, title, body = '', payload = {}, emailStatus = 'skipped' }) {
    const id = makeId('ntf', now());
    const ts = isoNow();
    db.prepare(`INSERT INTO notifications (id, user_id, cuid, kind, title, body, payload_json, email_status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, cleanStr(userId, 80), cuid || null, cleanStr(kind, 60), cleanStr(title, 200),
      cleanStr(body, 1000), JSON.stringify(payload || {}), cleanStr(emailStatus, 32), ts
    );
    return id;
  }

  function listNotifications(userId, { includeSupervisorBroadcast = false, unreadOnly = false, limit = 50 } = {}) {
    const lim = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
    const uid = cleanStr(userId, 80);
    const clauses = [includeSupervisorBroadcast ? "(user_id = ? OR user_id = '__supervisors__')" : 'user_id = ?'];
    if (unreadOnly) clauses.push('read_at IS NULL');
    const rows = db.prepare(`SELECT * FROM notifications WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT ?`).all(uid, lim);
    return rows.map(r => ({
      id: r.id,
      userId: r.user_id,
      cuid: r.cuid || null,
      kind: r.kind,
      title: r.title,
      body: r.body,
      payload: safeJsonParse(r.payload_json, {}),
      readAt: r.read_at || null,
      emailStatus: r.email_status,
      createdAt: r.created_at,
    }));
  }

  function markNotificationRead(id, userId, isSupervisor = false) {
    const ts = isoNow();
    if (isSupervisor) {
      db.prepare("UPDATE notifications SET read_at = ? WHERE id = ? AND (user_id = ? OR user_id = '__supervisors__')").run(ts, id, cleanStr(userId, 80));
    } else {
      db.prepare('UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ?').run(ts, id, cleanStr(userId, 80));
    }
  }

  // ---- Webhook idempotency inbox ----
  function hasWebhookEvent(eventId) {
    return Boolean(db.prepare('SELECT 1 FROM webhook_events WHERE event_id = ?').get(cleanStr(eventId, 160)));
  }

  function recordWebhookEvent({ eventId, eventType, storeDomain = '', status = 'processed', errorCode = '' }) {
    const ts = isoNow();
    db.prepare(`INSERT OR IGNORE INTO webhook_events (event_id, event_type, store_domain, status, error_code, received_at, processed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      cleanStr(eventId, 160), cleanStr(eventType, 80), cleanStr(storeDomain, 120).toLowerCase(),
      cleanStr(status, 32), cleanStr(errorCode, 60), ts, ts
    );
  }

  function webhookStats() {
    const since24h = new Date(now() - 24 * 3600 * 1000).toISOString();
    const row = db.prepare(`SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status = 'processed' THEN 1 ELSE 0 END) AS processed,
      SUM(CASE WHEN status <> 'processed' THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN received_at >= ? THEN 1 ELSE 0 END) AS last24h
      FROM webhook_events`).get(since24h);
    return {
      total: Number(row?.total) || 0,
      processed: Number(row?.processed) || 0,
      failed: Number(row?.failed) || 0,
      last24h: Number(row?.last24h) || 0,
    };
  }

  function summaryMetrics() {
    const c = db.prepare(`SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN pool_status = 'assigned' THEN 1 ELSE 0 END) AS assigned,
      SUM(CASE WHEN pool_status = 'public_pool' THEN 1 ELSE 0 END) AS public_pool,
      SUM(CASE WHEN pool_status = 'rescue_pool' THEN 1 ELSE 0 END) AS rescue_pool,
      SUM(CASE WHEN owner_user_id IS NULL AND has_urgent_pool_activity = 1 THEN 1 ELSE 0 END) AS urgent_pool,
      SUM(CASE WHEN wa_status = 'registered' THEN 1 ELSE 0 END) AS wa_registered,
      SUM(CASE WHEN wa_status = 'unregistered' THEN 1 ELSE 0 END) AS wa_unregistered
      FROM customers`).get();
    const s = db.prepare(`SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN lifecycle_stage = 'active' THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN lifecycle_stage = 'warming' THEN 1 ELSE 0 END) AS warming,
      SUM(CASE WHEN lifecycle_stage = 'dead' THEN 1 ELSE 0 END) AS dead,
      SUM(CASE WHEN connection_state = 'online' THEN 1 ELSE 0 END) AS online
      FROM wa_slots`).get();
    const o = db.prepare(`SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN order_status = 'abandoned' THEN 1 ELSE 0 END) AS abandoned,
      SUM(CASE WHEN fulfillment_status = 'exception' OR fulfillment_status = 'expired' THEN 1 ELSE 0 END) AS shipment_exceptions
      FROM orders`).get();
    return {
      customers: {
        total: Number(c?.total) || 0,
        assigned: Number(c?.assigned) || 0,
        publicPool: Number(c?.public_pool) || 0,
        rescuePool: Number(c?.rescue_pool) || 0,
        urgentPool: Number(c?.urgent_pool) || 0,
        waRegistered: Number(c?.wa_registered) || 0,
        waUnregistered: Number(c?.wa_unregistered) || 0,
      },
      slots: {
        total: Number(s?.total) || 0,
        active: Number(s?.active) || 0,
        warming: Number(s?.warming) || 0,
        dead: Number(s?.dead) || 0,
        online: Number(s?.online) || 0,
      },
      orders: {
        total: Number(o?.total) || 0,
        abandoned: Number(o?.abandoned) || 0,
        shipmentExceptions: Number(o?.shipment_exceptions) || 0,
      },
      webhooks: webhookStats(),
    };
  }

  function close() {
    if (walTimer) clearInterval(walTimer);
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
    try { db.close(); } catch {}
  }

  return {
    db,
    now,
    isoNow,
    transaction,
    hydrateCustomer,
    hydrateSlot,
    hydrateRoute,
    hydratePrefs,
    hydrateOrder,
    hydrateMessage,
    logAudit,
    findCuidByIdentity,
    bindIdentity,
    findCuidByLegacy,
    bindLegacyMap,
    getCustomer,
    upsertCustomer,
    patchCustomerGlobal,
    getUserCustomerPrefs,
    setUserCustomerPrefs,
    upsertUserWorkspaceDef,
    listUserWorkspaceDefs,
    deleteUserWorkspaceDef,
    getCanaryFlag,
    setCanaryFlag,
    listCanaryFlags,
    getCompatKv,
    setCompatKv,
    deleteCompatKv,
    listCompatKv,
    updateSlotLiveMeta,
    upsertTeamTagDef,
    listTeamTagDefs,
    grantPermission,
    revokePermission,
    listPermissions,
    getPermission,
    upsertStoreProfile,
    listStoreProfiles,
    upsertOrder,
    upsertShipment,
    hydrateFollowup,
    getFollowupById,
    listFollowups,
    upsertFollowup,
    appendMessage,
    getMessageById,
    updateMessageTranslation,
    updateMessageTranscript,
    updateMessageMeta,
    updateMessageStatusByExternalId,
    updateMessageReactionByExternalId,
    updateMessageEditOrRevoke,
    getDashboardSummary,
    listMessages,
    upsertActivity,
    listActivities,
    getBridgeCursor,
    setBridgeCursor,
    addNotification,
    listNotifications,
    markNotificationRead,
    hasWebhookEvent,
    recordWebhookEvent,
    webhookStats,
    summaryMetrics,
    close,
  };
}

module.exports = {
  openCrmStore,
  problem,
  cleanStr,
  safeJsonParse,
  normalizePhone,
  normalizeEmail,
  normalizeJid,
  higherTier,
  makeId,
  makeCuid,
  TIERS,
  TIER_RANK,
  WA_STATUSES,
  POOL_STATUSES,
  RESCUE_PRIORITIES,
  SLOT_STAGES,
  SLOT_CONNS,
  ROUTE_STATUSES,
  IDENTITY_KINDS,
  PERM_ROLES,
  CHANNELS,
  SLOT_ID_RE,
  POOL_TAG_RE,
};
