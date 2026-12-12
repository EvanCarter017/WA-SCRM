'use strict';

/**
 * WA-SCRM V3 Single-Truth PostgreSQL 16 Schema + Kernel-Enforced Row-Level Security (RLS).
 *
 * Core architectural invariants:
 * 1. Dual-layer customer model:
 *    - `v3_persons` / `v3_person_identities`: global deduplicated person index (RLS: admin/supervisor/system ONLY).
 *    - `v3_scoped_customers` + orders/fingerprints/emails/todos/wa: physically partitioned per `workspace_uid`
 *      with PostgreSQL `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY`.
 * 2. Immutable static Workspace Token vault:
 *    - `v3_workspace_token_vault`: encrypted CSPRNG token + SHA-256 hash; RLS strictly blocks `agent` & `tech`.
 * 3. Stateless sub-sites:
 *    - `v3_workspace_docs`, `v3_workspace_saves`, `v3_workspace_save_ids`, `v3_wa_accounts`, `v3_wa_chats`,
 *      `v3_wa_events`, `v3_wa_seen_messages`, `v3_wa_sent`, `v3_wa_stickers` completely eliminate per-site
 *      local `site-*.db` and `wa-*.db` files.
 */

const TENANT_TABLES = [
  'v3_scoped_customers',
  'v3_fingerprints',
  'v3_orders',
  'v3_legacy_manual_orders',
  'v3_todos',
  'v3_timeline_events',
  'v3_notifications',
  'v3_email_threads',
  'v3_email_messages',
  'v3_email_attachments',
  'v3_workspace_docs',
  'v3_workspace_saves',
  'v3_workspace_save_ids',
  'v3_wa_accounts',
  'v3_wa_chats',
  'v3_wa_events',
  'v3_wa_seen_messages',
  'v3_wa_sent',
  'v3_wa_stickers',
  'v3_wa_outbox',
];

const ADMIN_ONLY_TABLES = [
  'v3_workspace_token_vault',
  'v3_persons',
  'v3_person_identities',
  'v3_identity_links',
];

async function initV3Schema(adminPool, { appPassword = process.env.WA_SCRM_V3_PG_APP_PASSWORD || 'sandbox_v3_app_pass_2026' } = {}) {
  const client = await adminPool.connect();
  let lockHeld = false;
  try {
    // Serialize concurrent schema bootstrap across master + all stateless sub-site containers!
    await client.query(`SELECT pg_advisory_lock(hashtext('wa_scrm_v3_init_schema_lock'))`);
    lockHeld = true;

    // 1. Create dedicated NON-SUPERUSER application role `scrm_app` (NOBYPASSRLS is mandatory so RLS executes!)
    const safePass = String(appPassword).replace(/'/g, "''");
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'scrm_app') THEN
          CREATE ROLE scrm_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${safePass}';
        ELSE
          ALTER ROLE scrm_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${safePass}';
        END IF;
      END $$;
    `);

    // 2. RLS helper functions (fail-closed: empty/unknown role always returns FALSE!)
    await client.query(`
      CREATE OR REPLACE FUNCTION v3_is_privileged() RETURNS BOOLEAN AS $$
      BEGIN
        RETURN COALESCE(current_setting('app.actor_role', true), '') IN ('admin', 'supervisor', 'system');
      END;
      $$ LANGUAGE plpgsql STABLE;

      CREATE OR REPLACE FUNCTION v3_can_access_workspace(target_ws TEXT) RETURNS BOOLEAN AS $$
      DECLARE
        role_val TEXT := COALESCE(current_setting('app.actor_role', true), '');
        allowed_csv TEXT := COALESCE(current_setting('app.allowed_workspaces', true), '');
      BEGIN
        IF role_val IN ('admin', 'supervisor', 'system') THEN
          RETURN TRUE;
        END IF;
        IF role_val <> 'agent' OR target_ws IS NULL OR target_ws = '' OR allowed_csv = '' THEN
          RETURN FALSE;
        END IF;
        RETURN target_ws = ANY(string_to_array(allowed_csv, ','));
      END;
      $$ LANGUAGE plpgsql STABLE;
    `);

    // 3. Core Tables
    await client.query(`
      -- Identity & Authentication (100% compatible with existing scrypt hashes)
      CREATE TABLE IF NOT EXISTS v3_users (
        id BIGSERIAL PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        english_name TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL CHECK (role IN ('agent', 'supervisor', 'admin', 'tech')),
        primary_workspace_uid TEXT,
        legacy_site TEXT,
        password_hash TEXT NOT NULL,
        must_change BOOLEAN NOT NULL DEFAULT TRUE,
        disabled BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS v3_sessions (
        token_hash TEXT PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES v3_users(id) ON DELETE CASCADE,
        created_at BIGINT NOT NULL,
        last_seen BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_v3_sessions_user ON v3_sessions(user_id);

      -- Immutable Workspace Registry (static workspace_uid never changes across rename/split/WA swap)
      CREATE TABLE IF NOT EXISTS v3_workspaces (
        workspace_uid TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'retired')),
        token_prefix TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT 'system',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      -- Admin/Supervisor-only Encrypted Static Inheritance Token Vault (RLS blocks agent/tech at PG kernel level)
      CREATE TABLE IF NOT EXISTS v3_workspace_token_vault (
        workspace_uid TEXT PRIMARY KEY REFERENCES v3_workspaces(workspace_uid) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        token_ciphertext TEXT NOT NULL,
        token_prefix TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      -- Many-to-Many User <-> Workspace Permission Inheritance Table (0-copy handover & instant revocation)
      CREATE TABLE IF NOT EXISTS v3_user_workspace_grants (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL REFERENCES v3_users(username) ON DELETE CASCADE,
        workspace_uid TEXT NOT NULL REFERENCES v3_workspaces(workspace_uid) ON DELETE CASCADE,
        grant_role TEXT NOT NULL DEFAULT 'owner' CHECK (grant_role IN ('owner', 'inherited', 'collaborator')),
        is_primary BOOLEAN NOT NULL DEFAULT FALSE,
        inherited_via_token BOOLEAN NOT NULL DEFAULT FALSE,
        granted_by TEXT NOT NULL DEFAULT 'system',
        grant_reason TEXT NOT NULL DEFAULT '',
        revoked_at TIMESTAMPTZ,
        revoked_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uidx_v3_active_user_ws_grant
        ON v3_user_workspace_grants(username, workspace_uid)
        WHERE revoked_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_v3_grants_ws ON v3_user_workspace_grants(workspace_uid, revoked_at);

      -- Append-only Governance Audit Trail
      CREATE TABLE IF NOT EXISTS v3_workspace_audit_log (
        id BIGSERIAL PRIMARY KEY,
        action TEXT NOT NULL,
        workspace_uid TEXT NOT NULL DEFAULT '',
        target_username TEXT NOT NULL DEFAULT '',
        actor_username TEXT NOT NULL DEFAULT '',
        actor_role TEXT NOT NULL DEFAULT '',
        detail_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_v3_audit_created ON v3_workspace_audit_log(created_at DESC);

      -- Stores mapped to Workspace UID (stores can be added/split without changing workspace token!)
      CREATE TABLE IF NOT EXISTS v3_stores (
        store_id TEXT PRIMARY KEY,
        store_domain TEXT NOT NULL UNIQUE,
        workspace_uid TEXT REFERENCES v3_workspaces(workspace_uid) ON DELETE SET NULL,
        media_buyer TEXT NOT NULL DEFAULT '',
        media_buyer_label TEXT NOT NULL DEFAULT '',
        assigned_site TEXT NOT NULL DEFAULT '',
        admin_domain TEXT NOT NULL DEFAULT '',
        api_base_url TEXT NOT NULL DEFAULT '',
        webhook_secret TEXT NOT NULL DEFAULT '',
        email_channel_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_v3_stores_ws ON v3_stores(workspace_uid);

      -- =========================================================================
      -- LAYER 1: Global Deduplicated Natural Person Index (Supervisor/Admin ONLY)
      -- =========================================================================
      CREATE TABLE IF NOT EXISTS v3_persons (
        person_id TEXT PRIMARY KEY,
        canonical_name TEXT NOT NULL DEFAULT '',
        phones_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        emails_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        legacy_crm_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS v3_person_identities (
        kind TEXT NOT NULL CHECK (kind IN ('phone', 'email', 'store_cid', 'wa_lid', 'legacy_cid')),
        normalized_value TEXT NOT NULL,
        person_id TEXT NOT NULL REFERENCES v3_persons(person_id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (kind, normalized_value)
      );
      CREATE INDEX IF NOT EXISTS idx_v3_person_identities_pid ON v3_person_identities(person_id);

      CREATE TABLE IF NOT EXISTS v3_identity_links (
        id TEXT PRIMARY KEY,
        primary_person_id TEXT NOT NULL REFERENCES v3_persons(person_id) ON DELETE CASCADE,
        linked_person_id TEXT NOT NULL REFERENCES v3_persons(person_id) ON DELETE CASCADE,
        linked_by_user_id TEXT NOT NULL DEFAULT '',
        linked_by_name TEXT NOT NULL DEFAULT '',
        link_reason TEXT NOT NULL DEFAULT 'manual_merge',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        unlinked_at TIMESTAMPTZ
      );

      -- =========================================================================
      -- LAYER 2: Workspace-Isolated Customer Truth (Enforced by PG Kernel RLS)
      -- Same natural person across 2 stores/agents = 2 physically isolated rows!
      -- =========================================================================
      CREATE TABLE IF NOT EXISTS v3_scoped_customers (
        scoped_customer_id TEXT PRIMARY KEY,
        workspace_uid TEXT NOT NULL REFERENCES v3_workspaces(workspace_uid) ON DELETE CASCADE,
        person_id TEXT NOT NULL REFERENCES v3_persons(person_id) ON DELETE CASCADE,
        legacy_crm_id TEXT NOT NULL DEFAULT '',
        legacy_site_cid TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL DEFAULT '',
        alias_name TEXT NOT NULL DEFAULT '',
        first_name TEXT,
        last_name TEXT,
        primary_phone TEXT,
        primary_email TEXT,
        birthday TEXT,
        language TEXT,
        address_json JSONB,
        wa_chat_id TEXT,
        wa_status TEXT NOT NULL DEFAULT 'unknown' CHECK (wa_status IN ('registered', 'unregistered', 'unknown')),
        tier TEXT NOT NULL DEFAULT 'D',
        customer_status TEXT NOT NULL DEFAULT '',
        tags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        notes TEXT NOT NULL DEFAULT '',
        source_store_id TEXT NOT NULL DEFAULT '',
        last_contact_by TEXT,
        last_contact_channel TEXT,
        last_contact_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (workspace_uid, person_id)
      );
      CREATE INDEX IF NOT EXISTS idx_v3_scoped_cust_ws ON v3_scoped_customers(workspace_uid, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_v3_scoped_cust_person ON v3_scoped_customers(person_id);
      CREATE INDEX IF NOT EXISTS idx_v3_scoped_cust_phone ON v3_scoped_customers(workspace_uid, primary_phone);
      CREATE INDEX IF NOT EXISTS idx_v3_scoped_cust_email ON v3_scoped_customers(workspace_uid, primary_email);

      CREATE TABLE IF NOT EXISTS v3_fingerprints (
        workspace_uid TEXT NOT NULL REFERENCES v3_workspaces(workspace_uid) ON DELETE CASCADE,
        scoped_customer_id TEXT NOT NULL REFERENCES v3_scoped_customers(scoped_customer_id) ON DELETE CASCADE,
        store_id TEXT NOT NULL,
        store_domain TEXT NOT NULL,
        store_customer_id TEXT,
        attribution_json JSONB,
        first_visited_at TIMESTAMPTZ,
        last_visited_at TIMESTAMPTZ,
        dwell_seconds INTEGER NOT NULL DEFAULT 0,
        followed_products_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        viewed_products_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        cart_items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        purchased_products_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        tags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        auto_email_funnel_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (workspace_uid, scoped_customer_id, store_domain)
      );

      CREATE TABLE IF NOT EXISTS v3_orders (
        oms_order_id TEXT PRIMARY KEY,
        workspace_uid TEXT NOT NULL REFERENCES v3_workspaces(workspace_uid) ON DELETE CASCADE,
        scoped_customer_id TEXT NOT NULL REFERENCES v3_scoped_customers(scoped_customer_id) ON DELETE CASCADE,
        person_id TEXT NOT NULL REFERENCES v3_persons(person_id) ON DELETE CASCADE,
        record_kind TEXT NOT NULL CHECK (record_kind IN ('order', 'abandoned')),
        store_id TEXT NOT NULL,
        store_domain TEXT NOT NULL,
        external_order_id TEXT,
        checkout_id TEXT,
        checkout_url TEXT,
        order_number TEXT NOT NULL DEFAULT '',
        order_number_key TEXT NOT NULL DEFAULT '',
        order_relation_type TEXT NOT NULL DEFAULT 'normal',
        parent_order_number TEXT,
        parent_order_id TEXT,
        converted_order_id TEXT,
        order_status TEXT NOT NULL,
        fulfillment_status TEXT NOT NULL DEFAULT 'unfulfilled',
        amount NUMERIC(12,2) NOT NULL DEFAULT 0,
        refunded_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
        currency TEXT NOT NULL DEFAULT 'USD',
        payment_method TEXT NOT NULL DEFAULT '',
        placed_at TIMESTAMPTZ,
        paid_at TIMESTAMPTZ,
        shipped_at TIMESTAMPTZ,
        delivered_at TIMESTAMPTZ,
        items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        shipments_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        related_child_orders_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        shipping_address_json JSONB,
        note TEXT NOT NULL DEFAULT '',
        order_tier_snapshot TEXT NOT NULL DEFAULT '',
        recovery_mail_status TEXT NOT NULL DEFAULT '',
        recovery_mail_stage INTEGER NOT NULL DEFAULT 0,
        recovery_mail_sent_at TIMESTAMPTZ,
        recovery_mail_clicked_at TIMESTAMPTZ,
        recovery_mail_meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        is_historical_backfill BOOLEAN NOT NULL DEFAULT FALSE,
        change_seq BIGINT NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_v3_orders_ws_cust ON v3_orders(workspace_uid, scoped_customer_id, placed_at DESC);
      CREATE INDEX IF NOT EXISTS idx_v3_orders_person ON v3_orders(person_id);

      CREATE TABLE IF NOT EXISTS v3_legacy_manual_orders (
        id TEXT PRIMARY KEY,
        workspace_uid TEXT NOT NULL REFERENCES v3_workspaces(workspace_uid) ON DELETE CASCADE,
        scoped_customer_id TEXT NOT NULL REFERENCES v3_scoped_customers(scoped_customer_id) ON DELETE CASCADE,
        source_site TEXT NOT NULL,
        legacy_customer_id TEXT NOT NULL,
        order_number TEXT NOT NULL,
        placed_at TIMESTAMPTZ,
        shipping_status TEXT NOT NULL DEFAULT 'pending',
        raw_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        migrated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS v3_todos (
        id TEXT PRIMARY KEY,
        workspace_uid TEXT NOT NULL REFERENCES v3_workspaces(workspace_uid) ON DELETE CASCADE,
        scoped_customer_id TEXT NOT NULL REFERENCES v3_scoped_customers(scoped_customer_id) ON DELETE CASCADE,
        store_id TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL CHECK (kind IN ('abandoned_checkout', 'logistics_exception', 'logistics_expired', 'email_reply', 'manual')),
        status TEXT NOT NULL CHECK (status IN ('pending_cooldown', 'active', 'auto_resolved_by_payment', 'resolved', 'dismissed')),
        priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal', 'high', 'urgent')),
        badge TEXT NOT NULL DEFAULT '',
        ref_order_id TEXT,
        ref_checkout_id TEXT,
        ref_tracking_number TEXT,
        due_at TIMESTAMPTZ,
        activated_at TIMESTAMPTZ,
        resolved_at TIMESTAMPTZ,
        resolved_reason TEXT,
        title TEXT NOT NULL DEFAULT '',
        detail_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_v3_todos_ws ON v3_todos(workspace_uid, status, priority);

      CREATE TABLE IF NOT EXISTS v3_timeline_events (
        id TEXT PRIMARY KEY,
        workspace_uid TEXT NOT NULL REFERENCES v3_workspaces(workspace_uid) ON DELETE CASCADE,
        scoped_customer_id TEXT NOT NULL REFERENCES v3_scoped_customers(scoped_customer_id) ON DELETE CASCADE,
        store_id TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        actor TEXT NOT NULL DEFAULT '',
        meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        occurred_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_v3_timeline_ws ON v3_timeline_events(workspace_uid, scoped_customer_id, occurred_at DESC);

      CREATE TABLE IF NOT EXISTS v3_notifications (
        id TEXT PRIMARY KEY,
        workspace_uid TEXT NOT NULL REFERENCES v3_workspaces(workspace_uid) ON DELETE CASCADE,
        scoped_customer_id TEXT REFERENCES v3_scoped_customers(scoped_customer_id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        store_id TEXT NOT NULL DEFAULT '',
        target_owner TEXT NOT NULL DEFAULT '',
        is_broadcast BOOLEAN NOT NULL DEFAULT FALSE,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'dismissed', 'read')),
        title TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        ref_key TEXT NOT NULL DEFAULT '',
        resolved_by TEXT NOT NULL DEFAULT '',
        resolved_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      -- Email Workbench (Workspace-Isolated via PG RLS)
      CREATE TABLE IF NOT EXISTS v3_email_threads (
        id TEXT PRIMARY KEY,
        workspace_uid TEXT NOT NULL REFERENCES v3_workspaces(workspace_uid) ON DELETE CASCADE,
        scoped_customer_id TEXT NOT NULL REFERENCES v3_scoped_customers(scoped_customer_id) ON DELETE CASCADE,
        customer_email TEXT NOT NULL DEFAULT '',
        store_id TEXT NOT NULL DEFAULT '',
        store_domain TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '',
        subject_norm TEXT NOT NULL DEFAULT '',
        last_snippet TEXT NOT NULL DEFAULT '',
        last_direction TEXT NOT NULL DEFAULT 'inbound' CHECK (last_direction IN ('inbound', 'outbound')),
        last_from_email TEXT NOT NULL DEFAULT '',
        last_to_email TEXT NOT NULL DEFAULT '',
        last_rfc_message_id TEXT NOT NULL DEFAULT '',
        last_message_at TIMESTAMPTZ NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        unread_count INTEGER NOT NULL DEFAULT 0,
        awaiting_reply BOOLEAN NOT NULL DEFAULT FALSE,
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed', 'archived')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_v3_email_threads_ws ON v3_email_threads(workspace_uid, last_message_at DESC);

      CREATE TABLE IF NOT EXISTS v3_email_messages (
        id TEXT PRIMARY KEY,
        workspace_uid TEXT NOT NULL REFERENCES v3_workspaces(workspace_uid) ON DELETE CASCADE,
        thread_id TEXT NOT NULL REFERENCES v3_email_threads(id) ON DELETE CASCADE,
        scoped_customer_id TEXT NOT NULL REFERENCES v3_scoped_customers(scoped_customer_id) ON DELETE CASCADE,
        store_id TEXT NOT NULL DEFAULT '',
        direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
        status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'sent', 'failed', 'bounced')),
        from_email TEXT NOT NULL DEFAULT '',
        from_name TEXT NOT NULL DEFAULT '',
        to_email TEXT NOT NULL DEFAULT '',
        reply_to TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '',
        rfc_message_id TEXT NOT NULL DEFAULT '',
        in_reply_to TEXT NOT NULL DEFAULT '',
        references_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        text_body TEXT NOT NULL DEFAULT '',
        html_body TEXT NOT NULL DEFAULT '',
        snippet TEXT NOT NULL DEFAULT '',
        translated_text TEXT NOT NULL DEFAULT '',
        translated_lang TEXT NOT NULL DEFAULT '',
        provider_message_id TEXT NOT NULL DEFAULT '',
        error_text TEXT NOT NULL DEFAULT '',
        sender_user TEXT NOT NULL DEFAULT '',
        sender_prefix TEXT NOT NULL DEFAULT '',
        occurred_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_v3_email_msgs_thread ON v3_email_messages(thread_id, occurred_at ASC);

      CREATE TABLE IF NOT EXISTS v3_email_attachments (
        id TEXT PRIMARY KEY,
        workspace_uid TEXT NOT NULL REFERENCES v3_workspaces(workspace_uid) ON DELETE CASCADE,
        message_id TEXT NOT NULL REFERENCES v3_email_messages(id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL REFERENCES v3_email_threads(id) ON DELETE CASCADE,
        scoped_customer_id TEXT NOT NULL REFERENCES v3_scoped_customers(scoped_customer_id) ON DELETE CASCADE,
        filename TEXT NOT NULL DEFAULT '',
        content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
        size_bytes INTEGER NOT NULL DEFAULT 0,
        storage_key TEXT NOT NULL DEFAULT '',
        sha256 TEXT NOT NULL DEFAULT '',
        blocked BOOLEAN NOT NULL DEFAULT FALSE,
        skipped_reason TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS v3_email_suppressions (
        email TEXT NOT NULL,
        store_id TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'manual',
        actor TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (email, store_id)
      );

      -- =========================================================================
      -- STATELESS SUB-SITE DOCUMENT STORE (Replaces ALL site-*.db SQLite files!)
      -- =========================================================================
      CREATE TABLE IF NOT EXISTS v3_workspace_docs (
        workspace_uid TEXT NOT NULL REFERENCES v3_workspaces(workspace_uid) ON DELETE CASCADE,
        key TEXT NOT NULL,
        value_json JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (workspace_uid, key)
      );

      CREATE TABLE IF NOT EXISTS v3_workspace_saves (
        workspace_uid TEXT NOT NULL REFERENCES v3_workspaces(workspace_uid) ON DELETE CASCADE,
        version BIGINT NOT NULL,
        at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        by TEXT NOT NULL,
        keys TEXT NOT NULL,
        PRIMARY KEY (workspace_uid, version)
      );

      CREATE TABLE IF NOT EXISTS v3_workspace_save_ids (
        workspace_uid TEXT NOT NULL REFERENCES v3_workspaces(workspace_uid) ON DELETE CASCADE,
        save_id TEXT NOT NULL,
        version BIGINT NOT NULL,
        PRIMARY KEY (workspace_uid, save_id)
      );

      -- =========================================================================
      -- STATELESS OPENWA EVENT STORE (Replaces ALL wa-*.db SQLite files!)
      -- =========================================================================
      CREATE TABLE IF NOT EXISTS v3_wa_accounts (
        workspace_uid TEXT NOT NULL REFERENCES v3_workspaces(workspace_uid) ON DELETE CASCADE,
        account_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        hook TEXT NOT NULL,
        slot TEXT NOT NULL DEFAULT '1',
        phone TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (workspace_uid, account_id)
      );

      CREATE TABLE IF NOT EXISTS v3_wa_chats (
        workspace_uid TEXT NOT NULL REFERENCES v3_workspaces(workspace_uid) ON DELETE CASCADE,
        account_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        stamp BIGINT NOT NULL DEFAULT 0,
        imported BOOLEAN NOT NULL DEFAULT FALSE,
        pinned BOOLEAN,
        archived BOOLEAN,
        muted BOOLEAN,
        unread INTEGER,
        deep_synced INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (workspace_uid, account_id, chat_id)
      );

      CREATE TABLE IF NOT EXISTS v3_wa_events (
        workspace_uid TEXT NOT NULL REFERENCES v3_workspaces(workspace_uid) ON DELETE CASCADE,
        seq BIGINT NOT NULL,
        event_key TEXT NOT NULL,
        account_id TEXT NOT NULL,
        name TEXT NOT NULL,
        at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        body_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        PRIMARY KEY (workspace_uid, seq),
        UNIQUE (workspace_uid, event_key)
      );
      CREATE INDEX IF NOT EXISTS idx_v3_wa_events_ws_seq ON v3_wa_events(workspace_uid, seq);
      CREATE INDEX IF NOT EXISTS idx_v3_wa_events_ws_acc_seq ON v3_wa_events(workspace_uid, account_id, seq DESC);
      CREATE INDEX IF NOT EXISTS idx_v3_wa_events_ws_name_seq ON v3_wa_events(workspace_uid, name, seq);

      CREATE TABLE IF NOT EXISTS v3_wa_seen_messages (
        workspace_uid TEXT NOT NULL REFERENCES v3_workspaces(workspace_uid) ON DELETE CASCADE,
        account_id TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        PRIMARY KEY (workspace_uid, account_id, msg_id)
      );

      CREATE TABLE IF NOT EXISTS v3_wa_sent (
        workspace_uid TEXT NOT NULL REFERENCES v3_workspaces(workspace_uid) ON DELETE CASCADE,
        request_id TEXT NOT NULL,
        digest TEXT NOT NULL,
        outcome_json JSONB,
        at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (workspace_uid, request_id)
      );

      CREATE TABLE IF NOT EXISTS v3_wa_stickers (
        workspace_uid TEXT NOT NULL REFERENCES v3_workspaces(workspace_uid) ON DELETE CASCADE,
        id TEXT NOT NULL,
        sha TEXT NOT NULL,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL,
        source_wa TEXT NOT NULL DEFAULT '',
        created_at BIGINT NOT NULL DEFAULT 0,
        used_at BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY (workspace_uid, id)
      );

      -- Durable WhatsApp Outbox (OpenWA low-availability transport decoupling)
      CREATE TABLE IF NOT EXISTS v3_wa_outbox (
        workspace_uid TEXT NOT NULL REFERENCES v3_workspaces(workspace_uid) ON DELETE CASCADE,
        id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        customer_id TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL,
        request_id TEXT NOT NULL,
        quoted_message_id TEXT NOT NULL DEFAULT '',
        mentions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'cancelled')),
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',
        message_id TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT '',
        created_at BIGINT NOT NULL DEFAULT 0,
        updated_at BIGINT NOT NULL DEFAULT 0,
        sent_at BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY (workspace_uid, id),
        UNIQUE (workspace_uid, request_id)
      );
      CREATE INDEX IF NOT EXISTS idx_v3_wa_outbox_status ON v3_wa_outbox(workspace_uid, status, account_id, created_at);

      -- PII Governance, Shared Libraries & Sync State
      CREATE TABLE IF NOT EXISTS v3_wa_chat_aliases (
        token TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS v3_pii_grants (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('exempt', 'temp_unlock')),
        expires_at TIMESTAMPTZ,
        granted_by TEXT NOT NULL DEFAULT '',
        granted_by_name TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT '',
        revoked_at TIMESTAMPTZ,
        revoked_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS v3_script_groups (
        id TEXT PRIMARY KEY,
        zone TEXT NOT NULL,
        name TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL,
        created_by_name TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (zone, name)
      );

      CREATE TABLE IF NOT EXISTS v3_scripts (
        id TEXT PRIMARY KEY,
        zone TEXT NOT NULL,
        group_id TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        cn_summary TEXT NOT NULL DEFAULT '',
        shortcut TEXT NOT NULL DEFAULT '',
        pinned BOOLEAN NOT NULL DEFAULT FALSE,
        use_count INTEGER NOT NULL DEFAULT 0,
        last_used_at TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL,
        created_by_name TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS v3_material_groups (
        id TEXT PRIMARY KEY,
        zone TEXT NOT NULL,
        name TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL,
        created_by_name TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (zone, name)
      );

      CREATE TABLE IF NOT EXISTS v3_materials (
        id TEXT PRIMARY KEY,
        zone TEXT NOT NULL,
        group_id TEXT NOT NULL DEFAULT '',
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        file_name TEXT NOT NULL DEFAULT '',
        mime TEXT NOT NULL DEFAULT '',
        size INTEGER NOT NULL DEFAULT 0,
        storage_key TEXT NOT NULL DEFAULT '',
        thumb_key TEXT NOT NULL DEFAULT '',
        thumb_mime TEXT NOT NULL DEFAULT '',
        thumb_size INTEGER NOT NULL DEFAULT 0,
        sha256 TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL,
        created_by_name TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE v3_materials ADD COLUMN IF NOT EXISTS thumb_mime TEXT NOT NULL DEFAULT '';
      ALTER TABLE v3_materials ADD COLUMN IF NOT EXISTS thumb_size INTEGER NOT NULL DEFAULT 0;

      CREATE TABLE IF NOT EXISTS v3_processed_events (
        event_id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        event_type TEXT NOT NULL,
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS v3_sync_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // 4. Grant table privileges to `scrm_app` (append-only on audit log!)
    await client.query(`
      GRANT USAGE ON SCHEMA public TO scrm_app;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO scrm_app;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO scrm_app;
      REVOKE UPDATE, DELETE ON v3_workspace_audit_log FROM scrm_app;
    `);

    // 5-7. Atomic RLS policy refresh (single transaction so scrm_app never sees a policy gap)
    await client.query('BEGIN');
    try {
      for (const tbl of TENANT_TABLES) {
        await client.query(`
          ALTER TABLE ${tbl} ENABLE ROW LEVEL SECURITY;
          ALTER TABLE ${tbl} FORCE ROW LEVEL SECURITY;
          DROP POLICY IF EXISTS p_ws_isolation ON ${tbl};
          CREATE POLICY p_ws_isolation ON ${tbl}
            FOR ALL
            TO scrm_app
            USING (v3_can_access_workspace(workspace_uid))
            WITH CHECK (v3_can_access_workspace(workspace_uid));
        `);
      }

      for (const tbl of ADMIN_ONLY_TABLES) {
        await client.query(`
          ALTER TABLE ${tbl} ENABLE ROW LEVEL SECURITY;
          ALTER TABLE ${tbl} FORCE ROW LEVEL SECURITY;
          DROP POLICY IF EXISTS p_admin_only ON ${tbl};
          CREATE POLICY p_admin_only ON ${tbl}
            FOR ALL
            TO scrm_app
            USING (v3_is_privileged())
            WITH CHECK (v3_is_privileged());
        `);
      }

      await client.query(`
        ALTER TABLE v3_workspaces ENABLE ROW LEVEL SECURITY;
        ALTER TABLE v3_workspaces FORCE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS p_ws_self ON v3_workspaces;
        CREATE POLICY p_ws_self ON v3_workspaces
          FOR ALL
          TO scrm_app
          USING (v3_can_access_workspace(workspace_uid))
          WITH CHECK (v3_is_privileged());
      `);
      await client.query('COMMIT');
    } catch (policyErr) {
      await client.query('ROLLBACK').catch(() => {});
      throw policyErr;
    }

    return { ok: true, tenantTables: TENANT_TABLES.length, adminOnlyTables: ADMIN_ONLY_TABLES.length };
  } finally {
    if (lockHeld) {
      await client.query(`SELECT pg_advisory_unlock(hashtext('wa_scrm_v3_init_schema_lock'))`).catch(() => {});
    }
    client.release();
  }
}

module.exports = { initV3Schema, TENANT_TABLES, ADMIN_ONLY_TABLES };
