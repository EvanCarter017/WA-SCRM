'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { PRESET_STORES, normalizeDomain } = require('./crm-hub-shared.cjs');

function openCrmDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS crm_stores (
      store_id TEXT PRIMARY KEY,
      store_domain TEXT NOT NULL UNIQUE,
      media_buyer TEXT NOT NULL DEFAULT '',
      media_buyer_label TEXT NOT NULL DEFAULT '',
      assigned_site TEXT NOT NULL DEFAULT '',
      admin_domain TEXT NOT NULL DEFAULT '',
      api_base_url TEXT NOT NULL DEFAULT '',
      webhook_secret TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS crm_user_store_bindings (
      username TEXT NOT NULL,
      store_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (username, store_id)
    );

    CREATE TABLE IF NOT EXISTS crm_customers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      first_name TEXT,
      last_name TEXT,
      primary_phone TEXT,
      primary_email TEXT,
      birthday TEXT,
      language TEXT,
      address_json TEXT,
      media_buyer TEXT NOT NULL DEFAULT '',
      wa_status TEXT NOT NULL DEFAULT 'unknown' CHECK (wa_status IN ('registered', 'unregistered', 'unknown')),
      tags_json TEXT NOT NULL DEFAULT '[]',
      notes TEXT NOT NULL DEFAULT '',
      tier TEXT NOT NULL DEFAULT 'D',
      customer_status TEXT NOT NULL DEFAULT '',
      assigned_owner TEXT NOT NULL DEFAULT '',
      assigned_owner_name TEXT NOT NULL DEFAULT '',
      assigned_by TEXT NOT NULL DEFAULT '',
      assigned_at TEXT,
      legacy_site TEXT,
      legacy_customer_id TEXT,
      last_contact_by TEXT,
      last_contact_channel TEXT,
      last_contact_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_customers_phone ON crm_customers(primary_phone);
    CREATE INDEX IF NOT EXISTS idx_crm_customers_email ON crm_customers(primary_email);
    CREATE INDEX IF NOT EXISTS idx_crm_customers_updated ON crm_customers(updated_at);

    CREATE TABLE IF NOT EXISTS crm_customer_identities (
      kind TEXT NOT NULL CHECK (kind IN ('phone', 'email', 'store_cid', 'wa_lid', 'legacy_cid')),
      normalized_value TEXT NOT NULL,
      customer_id TEXT NOT NULL REFERENCES crm_customers(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      PRIMARY KEY (kind, normalized_value)
    );
    CREATE INDEX IF NOT EXISTS idx_crm_identities_customer ON crm_customer_identities(customer_id);

    -- PRD SCRM-002: Soft-link lossless manual merge & unlink (NEVER physically destroys original profiles)
    CREATE TABLE IF NOT EXISTS crm_identity_links (
      id TEXT PRIMARY KEY,
      primary_customer_id TEXT NOT NULL REFERENCES crm_customers(id) ON DELETE CASCADE,
      linked_customer_id TEXT NOT NULL REFERENCES crm_customers(id) ON DELETE CASCADE,
      linked_by_user_id TEXT NOT NULL DEFAULT '',
      linked_by_name TEXT NOT NULL DEFAULT '',
      link_reason TEXT NOT NULL DEFAULT 'manual_merge',
      created_at TEXT NOT NULL,
      unlinked_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uidx_crm_active_linked
      ON crm_identity_links(linked_customer_id)
      WHERE unlinked_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_crm_links_primary ON crm_identity_links(primary_customer_id, unlinked_at);

    CREATE TABLE IF NOT EXISTS crm_store_touchpoints (
      customer_id TEXT NOT NULL REFERENCES crm_customers(id) ON DELETE CASCADE,
      store_id TEXT NOT NULL,
      store_domain TEXT NOT NULL,
      media_buyer TEXT NOT NULL DEFAULT '',
      store_customer_id TEXT,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      PRIMARY KEY (customer_id, store_id)
    );
    CREATE INDEX IF NOT EXISTS idx_crm_touchpoints_store ON crm_store_touchpoints(store_id, last_seen_at);

    CREATE TABLE IF NOT EXISTS crm_wa_touchpoints (
      customer_id TEXT NOT NULL REFERENCES crm_customers(id) ON DELETE CASCADE,
      site_id TEXT NOT NULL,
      wa_chat_id TEXT,
      legacy_customer_id TEXT,
      last_message_at TEXT,
      last_preview TEXT NOT NULL DEFAULT '',
      last_side TEXT NOT NULL DEFAULT '',
      first_side TEXT NOT NULL DEFAULT '',
      first_message_at TEXT,
      first_preview TEXT NOT NULL DEFAULT '',
      initiated_by TEXT NOT NULL DEFAULT '',
      initiation_channel TEXT NOT NULL DEFAULT '',
      initiation_detail_json TEXT NOT NULL DEFAULT '{}',
      initiation_locked INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (customer_id, site_id)
    );
    CREATE INDEX IF NOT EXISTS idx_crm_wa_touchpoints_site ON crm_wa_touchpoints(site_id);

    CREATE TABLE IF NOT EXISTS crm_customer_collaborators (
      customer_id TEXT NOT NULL REFERENCES crm_customers(id) ON DELETE CASCADE,
      username TEXT NOT NULL,
      granted_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      PRIMARY KEY (customer_id, username)
    );

    -- Per-agent private notes / tags / alias (shared team read-only view, zero cross-agent overwrite)
    CREATE TABLE IF NOT EXISTS crm_customer_agent_profiles (
      customer_id TEXT NOT NULL REFERENCES crm_customers(id) ON DELETE CASCADE,
      agent_site TEXT NOT NULL,
      alias_name TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (customer_id, agent_site)
    );
    CREATE INDEX IF NOT EXISTS idx_crm_agent_profiles_site ON crm_customer_agent_profiles(agent_site);

    -- PRD SCRM-004: 12-item storefront behavioral fingerprints per customer x store
    CREATE TABLE IF NOT EXISTS crm_customer_fingerprints (
      customer_id TEXT NOT NULL REFERENCES crm_customers(id) ON DELETE CASCADE,
      store_id TEXT NOT NULL,
      store_domain TEXT NOT NULL,
      store_customer_id TEXT,
      media_buyer TEXT NOT NULL DEFAULT '',
      attribution_json TEXT,
      first_visited_at TEXT,
      last_visited_at TEXT,
      dwell_seconds INTEGER NOT NULL DEFAULT 0,
      followed_products_json TEXT NOT NULL DEFAULT '[]',
      viewed_products_json TEXT NOT NULL DEFAULT '[]',
      cart_items_json TEXT NOT NULL DEFAULT '[]',
      purchased_products_json TEXT NOT NULL DEFAULT '[]',
      tags_json TEXT NOT NULL DEFAULT '[]',
      auto_email_funnel_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL,
      synced_at TEXT NOT NULL,
      PRIMARY KEY (customer_id, store_domain)
    );

    CREATE TABLE IF NOT EXISTS crm_revisit_throttle (
      customer_id TEXT NOT NULL,
      store_domain TEXT NOT NULL,
      last_notified_at TEXT NOT NULL,
      PRIMARY KEY (customer_id, store_domain)
    );

    -- PRD SCRM-005: OMS mirrored orders, parent/child relations, and 17TRACK multi-parcel trajectories
    CREATE TABLE IF NOT EXISTS scrm_orders_mirror (
      oms_order_id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL REFERENCES crm_customers(id) ON DELETE CASCADE,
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
      amount TEXT NOT NULL DEFAULT '0.00',
      refunded_amount TEXT NOT NULL DEFAULT '0.00',
      currency TEXT NOT NULL DEFAULT 'USD',
      payment_method TEXT NOT NULL DEFAULT '',
      media_buyer TEXT NOT NULL DEFAULT '',
      placed_at TEXT,
      paid_at TEXT,
      shipped_at TEXT,
      delivered_at TEXT,
      items_json TEXT NOT NULL DEFAULT '[]',
      pricing_json TEXT NOT NULL DEFAULT '{}',
      shipments_json TEXT NOT NULL DEFAULT '[]',
      related_child_orders_json TEXT NOT NULL DEFAULT '[]',
      shipping_address_json TEXT,
      note TEXT NOT NULL DEFAULT '',
      order_tier_snapshot TEXT NOT NULL DEFAULT '',
      recovery_mail_status TEXT NOT NULL DEFAULT '',
      recovery_mail_stage INTEGER NOT NULL DEFAULT 0,
      recovery_mail_sent_at TEXT,
      recovery_mail_clicked_at TEXT,
      recovery_mail_meta_json TEXT NOT NULL DEFAULT '{}',
      is_historical_backfill INTEGER NOT NULL DEFAULT 0,
      change_seq INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      synced_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_scrm_orders_customer ON scrm_orders_mirror(customer_id, placed_at);
    CREATE INDEX IF NOT EXISTS idx_scrm_orders_store ON scrm_orders_mirror(store_id, order_status, fulfillment_status);
    CREATE INDEX IF NOT EXISTS idx_scrm_orders_num_key ON scrm_orders_mirror(order_number_key);
    CREATE INDEX IF NOT EXISTS idx_scrm_orders_checkout ON scrm_orders_mirror(store_domain, checkout_id);

    -- PRD SCRM-001: Read-only archive of V1 manually-entered orders (never pushed to OMS, never triggers todos)
    CREATE TABLE IF NOT EXISTS legacy_manual_orders (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL REFERENCES crm_customers(id) ON DELETE CASCADE,
      source_site TEXT NOT NULL,
      legacy_customer_id TEXT NOT NULL,
      order_number TEXT NOT NULL,
      placed_at TEXT,
      shipping_status TEXT NOT NULL DEFAULT 'pending',
      raw_json TEXT NOT NULL DEFAULT '{}',
      migrated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_legacy_orders_customer ON legacy_manual_orders(customer_id);

    -- PRD SCRM-006: Persistent automated todo engine (25m cooldown survives process restarts)
    CREATE TABLE IF NOT EXISTS crm_todos (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL REFERENCES crm_customers(id) ON DELETE CASCADE,
      store_id TEXT NOT NULL,
      assigned_site TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL CHECK (kind IN ('abandoned_checkout', 'logistics_exception', 'logistics_expired', 'email_reply', 'manual')),
      status TEXT NOT NULL CHECK (status IN ('pending_cooldown', 'active', 'auto_resolved_by_payment', 'resolved', 'dismissed')),
      priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal', 'high', 'urgent')),
      badge TEXT NOT NULL DEFAULT '',
      ref_order_id TEXT,
      ref_checkout_id TEXT,
      ref_tracking_number TEXT,
      due_at TEXT,
      activated_at TEXT,
      resolved_at TEXT,
      resolved_reason TEXT,
      title TEXT NOT NULL DEFAULT '',
      detail_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_todos_due ON crm_todos(status, due_at);
    CREATE INDEX IF NOT EXISTS idx_crm_todos_customer ON crm_todos(customer_id, status);
    CREATE INDEX IF NOT EXISTS idx_crm_todos_site ON crm_todos(assigned_site, status, priority);

    CREATE TABLE IF NOT EXISTS crm_timeline_events (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL REFERENCES crm_customers(id) ON DELETE CASCADE,
      store_id TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '',
      actor TEXT NOT NULL DEFAULT '',
      meta_json TEXT NOT NULL DEFAULT '{}',
      occurred_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_timeline_customer ON crm_timeline_events(customer_id, occurred_at);

    CREATE TABLE IF NOT EXISTS crm_processed_events (
      event_id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      event_type TEXT NOT NULL,
      received_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_processed_received ON crm_processed_events(received_at);

    CREATE TABLE IF NOT EXISTS crm_sync_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS crm_link_dismissals (
      customer_id TEXT NOT NULL,
      candidate_id TEXT NOT NULL,
      dismissed_by TEXT NOT NULL DEFAULT '',
      dismissed_at TEXT NOT NULL,
      PRIMARY KEY (customer_id, candidate_id)
    );
    CREATE INDEX IF NOT EXISTS idx_crm_link_dismissals_cand ON crm_link_dismissals(candidate_id);

    CREATE TABLE IF NOT EXISTS crm_tier_events (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL REFERENCES crm_customers(id) ON DELETE CASCADE,
      from_tier TEXT NOT NULL DEFAULT '',
      to_tier TEXT NOT NULL,
      is_upgrade INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'manual',
      reason TEXT NOT NULL DEFAULT '',
      actor TEXT NOT NULL DEFAULT '',
      occurred_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_tier_events_occurred ON crm_tier_events(occurred_at);
    CREATE INDEX IF NOT EXISTS idx_crm_tier_events_customer ON crm_tier_events(customer_id, occurred_at);

    CREATE TABLE IF NOT EXISTS crm_notifications (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      customer_id TEXT REFERENCES crm_customers(id) ON DELETE CASCADE,
      store_id TEXT NOT NULL DEFAULT '',
      target_owner TEXT NOT NULL DEFAULT '',
      is_broadcast INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'dismissed', 'read')),
      title TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      ref_key TEXT NOT NULL DEFAULT '',
      resolved_by TEXT NOT NULL DEFAULT '',
      resolved_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_notifications_inbox ON crm_notifications(status, target_owner, created_at);
    CREATE INDEX IF NOT EXISTS idx_crm_notifications_customer ON crm_notifications(customer_id, kind, status);
    CREATE INDEX IF NOT EXISTS idx_crm_notifications_ref ON crm_notifications(ref_key);

    -- Phase 3 (SCRM-007): Embedded 1-on-1 Email Workbench (threads, messages, attachments, unsubscribe hard lock)
    CREATE TABLE IF NOT EXISTS crm_email_threads (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL REFERENCES crm_customers(id) ON DELETE CASCADE,
      customer_email TEXT NOT NULL DEFAULT '',
      store_id TEXT NOT NULL DEFAULT '',
      store_domain TEXT NOT NULL DEFAULT '',
      subject TEXT NOT NULL DEFAULT '',
      subject_norm TEXT NOT NULL DEFAULT '',
      translated_subject TEXT NOT NULL DEFAULT '',
      translated_subject_lang TEXT NOT NULL DEFAULT '',
      last_snippet TEXT NOT NULL DEFAULT '',
      last_direction TEXT NOT NULL DEFAULT 'inbound' CHECK (last_direction IN ('inbound', 'outbound')),
      last_from_email TEXT NOT NULL DEFAULT '',
      last_to_email TEXT NOT NULL DEFAULT '',
      last_rfc_message_id TEXT NOT NULL DEFAULT '',
      last_message_at TEXT NOT NULL,
      message_count INTEGER NOT NULL DEFAULT 0,
      unread_count INTEGER NOT NULL DEFAULT 0,
      awaiting_reply INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed', 'archived')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_email_threads_customer ON crm_email_threads(customer_id, last_message_at);
    CREATE INDEX IF NOT EXISTS idx_crm_email_threads_inbox ON crm_email_threads(last_message_at DESC);
    CREATE INDEX IF NOT EXISTS idx_crm_email_threads_subject ON crm_email_threads(customer_id, store_id, subject_norm);

    CREATE TABLE IF NOT EXISTS crm_email_messages (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES crm_email_threads(id) ON DELETE CASCADE,
      customer_id TEXT NOT NULL REFERENCES crm_customers(id) ON DELETE CASCADE,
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
      references_json TEXT NOT NULL DEFAULT '[]',
      text_body TEXT NOT NULL DEFAULT '',
      html_body TEXT NOT NULL DEFAULT '',
      snippet TEXT NOT NULL DEFAULT '',
      translated_text TEXT NOT NULL DEFAULT '',
      translated_subject TEXT NOT NULL DEFAULT '',
      translated_lang TEXT NOT NULL DEFAULT '',
      provider_message_id TEXT NOT NULL DEFAULT '',
      error_text TEXT NOT NULL DEFAULT '',
      sender_user TEXT NOT NULL DEFAULT '',
      sender_prefix TEXT NOT NULL DEFAULT '',
      occurred_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_email_messages_thread ON crm_email_messages(thread_id, occurred_at);
    CREATE INDEX IF NOT EXISTS idx_crm_email_messages_rfc ON crm_email_messages(rfc_message_id);
    CREATE INDEX IF NOT EXISTS idx_crm_email_messages_customer ON crm_email_messages(customer_id, occurred_at);

    CREATE TABLE IF NOT EXISTS crm_email_attachments (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES crm_email_messages(id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL REFERENCES crm_email_threads(id) ON DELETE CASCADE,
      customer_id TEXT NOT NULL REFERENCES crm_customers(id) ON DELETE CASCADE,
      filename TEXT NOT NULL DEFAULT '',
      content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
      size_bytes INTEGER NOT NULL DEFAULT 0,
      storage_key TEXT NOT NULL DEFAULT '',
      sha256 TEXT NOT NULL DEFAULT '',
      blocked INTEGER NOT NULL DEFAULT 0,
      skipped_reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_email_att_message ON crm_email_attachments(message_id);

    CREATE TABLE IF NOT EXISTS crm_email_suppressions (
      email TEXT NOT NULL,
      store_id TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'manual',
      actor TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      PRIMARY KEY (email, store_id)
    );

    -- Inbound anti-phishing / anti-spam persistent blocklist & read-only blocked audit log
    CREATE TABLE IF NOT EXISTS crm_email_blocklist (
      id TEXT PRIMARY KEY,
      match_type TEXT NOT NULL CHECK (match_type IN ('email', 'domain')),
      match_value TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL DEFAULT 'phishing',
      reason TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'manual',
      actor TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_email_blocklist_val ON crm_email_blocklist(match_type, match_value);

    CREATE TABLE IF NOT EXISTS crm_email_blocked_log (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL DEFAULT '',
      store_id TEXT NOT NULL DEFAULT '',
      store_domain TEXT NOT NULL DEFAULT '',
      from_email TEXT NOT NULL DEFAULT '',
      reply_to TEXT NOT NULL DEFAULT '',
      from_name TEXT NOT NULL DEFAULT '',
      to_email TEXT NOT NULL DEFAULT '',
      subject TEXT NOT NULL DEFAULT '',
      snippet TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'phishing',
      reason TEXT NOT NULL DEFAULT '',
      rule_code TEXT NOT NULL DEFAULT '',
      occurred_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_email_blocked_log_time ON crm_email_blocked_log(occurred_at DESC);

    -- Non-customer third-party SaaS / tool service emails (Outscraper, Apollo, MillionVerifier, custom rules)
    -- Physically decoupled from crm_customers / crm_email_threads / crm_todos / crm_notifications.
    CREATE TABLE IF NOT EXISTS crm_email_service_rules (
      id TEXT PRIMARY KEY,
      domain TEXT NOT NULL UNIQUE,
      service_key TEXT NOT NULL DEFAULT 'custom',
      service_label TEXT NOT NULL DEFAULT '',
      is_builtin INTEGER NOT NULL DEFAULT 0,
      actor TEXT NOT NULL DEFAULT 'system',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_email_svc_rules_key ON crm_email_service_rules(service_key);

    CREATE TABLE IF NOT EXISTS crm_email_service_messages (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL DEFAULT '',
      store_id TEXT NOT NULL DEFAULT '',
      store_domain TEXT NOT NULL DEFAULT '',
      service_key TEXT NOT NULL DEFAULT 'custom',
      service_label TEXT NOT NULL DEFAULT '',
      direction TEXT NOT NULL DEFAULT 'inbound' CHECK (direction IN ('inbound', 'outbound')),
      parent_id TEXT NOT NULL DEFAULT '',
      in_reply_to TEXT NOT NULL DEFAULT '',
      actor TEXT NOT NULL DEFAULT '',
      from_email TEXT NOT NULL DEFAULT '',
      reply_to TEXT NOT NULL DEFAULT '',
      from_name TEXT NOT NULL DEFAULT '',
      to_email TEXT NOT NULL DEFAULT '',
      subject TEXT NOT NULL DEFAULT '',
      rfc_message_id TEXT NOT NULL DEFAULT '',
      text_body TEXT NOT NULL DEFAULT '',
      html_body TEXT NOT NULL DEFAULT '',
      snippet TEXT NOT NULL DEFAULT '',
      attachments_json TEXT NOT NULL DEFAULT '[]',
      send_status TEXT NOT NULL DEFAULT 'received',
      send_error TEXT NOT NULL DEFAULT '',
      unread INTEGER NOT NULL DEFAULT 1,
      occurred_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_email_svc_msgs_time ON crm_email_service_messages(occurred_at DESC);
    CREATE INDEX IF NOT EXISTS idx_crm_email_svc_msgs_store ON crm_email_service_messages(store_id, occurred_at DESC);
    CREATE INDEX IF NOT EXISTS idx_crm_email_svc_msgs_svc ON crm_email_service_messages(service_key, occurred_at DESC);
    CREATE INDEX IF NOT EXISTS idx_crm_email_svc_msgs_rfc ON crm_email_service_messages(rfc_message_id);

    -- Dedicated read-only CC archive mailbox (business@dalhoben.com) for email-marketing workbench matrix CCs.
    -- Physically decoupled from crm_customers, crm_email_threads, crm_email_service_messages, crm_todos, and crm_notifications.
    CREATE TABLE IF NOT EXISTS crm_email_business_messages (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL DEFAULT '',
      mailbox TEXT NOT NULL DEFAULT 'business@dalhoben.com',
      store_id TEXT NOT NULL DEFAULT 's0010',
      store_domain TEXT NOT NULL DEFAULT 'dalhoben.com',
      parent_id TEXT NOT NULL DEFAULT '',
      from_email TEXT NOT NULL DEFAULT '',
      reply_to TEXT NOT NULL DEFAULT '',
      from_name TEXT NOT NULL DEFAULT '',
      to_email TEXT NOT NULL DEFAULT '',
      header_to TEXT NOT NULL DEFAULT '',
      header_cc TEXT NOT NULL DEFAULT '',
      sender_domain TEXT NOT NULL DEFAULT '',
      subject TEXT NOT NULL DEFAULT '',
      subject_norm TEXT NOT NULL DEFAULT '',
      rfc_message_id TEXT NOT NULL DEFAULT '',
      in_reply_to TEXT NOT NULL DEFAULT '',
      references_json TEXT NOT NULL DEFAULT '[]',
      text_body TEXT NOT NULL DEFAULT '',
      html_body TEXT NOT NULL DEFAULT '',
      snippet TEXT NOT NULL DEFAULT '',
      attachments_json TEXT NOT NULL DEFAULT '[]',
      unread INTEGER NOT NULL DEFAULT 1,
      occurred_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_email_biz_msgs_time ON crm_email_business_messages(occurred_at DESC);
    CREATE INDEX IF NOT EXISTS idx_crm_email_biz_msgs_parent ON crm_email_business_messages(parent_id, occurred_at ASC);
    CREATE INDEX IF NOT EXISTS idx_crm_email_biz_msgs_mailbox ON crm_email_business_messages(mailbox, parent_id, occurred_at DESC);
    CREATE INDEX IF NOT EXISTS idx_crm_email_biz_msgs_rfc ON crm_email_business_messages(rfc_message_id);
    CREATE INDEX IF NOT EXISTS idx_crm_email_biz_msgs_subj ON crm_email_business_messages(mailbox, subject_norm, occurred_at DESC);

    -- Broadcast Management (Templates, Transactional Task Packages, Queued Customer Items, WA 10/hr Quota Ledger, Attachments)
    CREATE TABLE IF NOT EXISTS crm_broadcast_templates (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL DEFAULT 'personal' CHECK (scope IN ('global', 'personal')),
      owner_username TEXT NOT NULL DEFAULT '',
      owner_site TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT '',
      wa_text TEXT NOT NULL DEFAULT '',
      email_subject TEXT NOT NULL DEFAULT '',
      email_body TEXT NOT NULL DEFAULT '',
      attachments_json TEXT NOT NULL DEFAULT '[]',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_bc_tpl_scope ON crm_broadcast_templates(scope, owner_site, updated_at DESC);

    CREATE TABLE IF NOT EXISTS crm_broadcast_campaigns (
      id TEXT PRIMARY KEY,
      owner_username TEXT NOT NULL DEFAULT '',
      owner_site TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'running', 'pending', 'stopped', 'archived')),
      channel_mode TEXT NOT NULL DEFAULT 'wa' CHECK (channel_mode IN ('wa', 'email', 'both')),
      wa_account_id TEXT NOT NULL DEFAULT 'auto',
      email_store_id TEXT NOT NULL DEFAULT '',
      email_sender_prefix TEXT NOT NULL DEFAULT '',
      email_agent_en_name TEXT NOT NULL DEFAULT '',
      template_id TEXT NOT NULL DEFAULT '',
      wa_text TEXT NOT NULL DEFAULT '',
      email_subject TEXT NOT NULL DEFAULT '',
      email_body TEXT NOT NULL DEFAULT '',
      attachments_json TEXT NOT NULL DEFAULT '[]',
      next_dispatch_at TEXT,
      last_error TEXT NOT NULL DEFAULT '',
      started_at TEXT,
      stopped_at TEXT,
      completed_at TEXT,
      archived_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_bc_camp_owner ON crm_broadcast_campaigns(owner_site, status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_crm_bc_camp_status ON crm_broadcast_campaigns(status, started_at);

    CREATE TABLE IF NOT EXISTS crm_broadcast_items (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL REFERENCES crm_broadcast_campaigns(id) ON DELETE CASCADE,
      customer_id TEXT NOT NULL REFERENCES crm_customers(id) ON DELETE CASCADE,
      source_entry TEXT NOT NULL DEFAULT '',
      wa_account_override TEXT NOT NULL DEFAULT '',
      custom_wa_text TEXT NOT NULL DEFAULT '',
      custom_email_subject TEXT NOT NULL DEFAULT '',
      custom_email_body TEXT NOT NULL DEFAULT '',
      custom_attachments_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'executed', 'partial', 'failed', 'skipped')),
      wa_status TEXT NOT NULL DEFAULT 'pending' CHECK (wa_status IN ('na', 'pending', 'sent', 'failed', 'skipped')),
      wa_account_used TEXT NOT NULL DEFAULT '',
      wa_message_id TEXT NOT NULL DEFAULT '',
      wa_error TEXT NOT NULL DEFAULT '',
      wa_sent_at TEXT,
      email_status TEXT NOT NULL DEFAULT 'na' CHECK (email_status IN ('na', 'pending', 'sent', 'failed', 'skipped')),
      email_message_id TEXT NOT NULL DEFAULT '',
      email_thread_id TEXT NOT NULL DEFAULT '',
      email_error TEXT NOT NULL DEFAULT '',
      email_sent_at TEXT,
      executed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(campaign_id, customer_id)
    );
    CREATE INDEX IF NOT EXISTS idx_crm_bc_items_camp ON crm_broadcast_items(campaign_id, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_crm_bc_items_cust ON crm_broadcast_items(customer_id, executed_at DESC);

    CREATE TABLE IF NOT EXISTS crm_broadcast_wa_quota (
      id TEXT PRIMARY KEY,
      site_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      campaign_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      sent_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_bc_quota_win ON crm_broadcast_wa_quota(site_id, account_id, sent_at DESC);

    CREATE TABLE IF NOT EXISTS crm_broadcast_attachments (
      id TEXT PRIMARY KEY,
      owner_username TEXT NOT NULL DEFAULT '',
      owner_site TEXT NOT NULL DEFAULT '',
      filename TEXT NOT NULL,
      content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
      size_bytes INTEGER NOT NULL DEFAULT 0,
      storage_key TEXT NOT NULL,
      sha256 TEXT NOT NULL DEFAULT '',
      is_image INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_bc_att_owner ON crm_broadcast_attachments(owner_site, created_at DESC);

    -- Opaque deterministic WhatsApp chat handle map (wac_<24hex> <-> real chatId) for server-side PII isolation
    CREATE TABLE IF NOT EXISTS crm_wa_chat_aliases (
      token TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_wa_aliases_chat ON crm_wa_chat_aliases(chat_id);

    -- Per-agent permanent PII exemption & supervisor temporary plaintext unlock grants with audit trail
    CREATE TABLE IF NOT EXISTS crm_pii_grants (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('exempt', 'temp_unlock')),
      expires_at TEXT,
      granted_by TEXT NOT NULL DEFAULT '',
      granted_by_name TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      revoked_at TEXT,
      revoked_by TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crm_pii_grants_user ON crm_pii_grants(username, revoked_at, expires_at);

    -- Read-only Storefront/HQ product catalog & pricing snapshot cache (Single Source of Truth = Storefront/HQ)
    CREATE TABLE IF NOT EXISTS crm_catalog_snapshots (
      scope_key TEXT PRIMARY KEY,
      snapshot_version TEXT NOT NULL DEFAULT '',
      etag TEXT NOT NULL DEFAULT '',
      currency TEXT NOT NULL DEFAULT 'USD',
      source TEXT NOT NULL DEFAULT 'vialcove-hq',
      item_count INTEGER NOT NULL DEFAULT 0,
      generated_at TEXT,
      synced_at TEXT NOT NULL,
      last_checked_at TEXT,
      last_error TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}'
    );
  `);

  // Idempotent column migrations for existing crm.db files
  const custCols = new Set(db.prepare(`PRAGMA table_info(crm_customers)`).all().map((c) => c.name));
  if (!custCols.has('tier')) db.exec(`ALTER TABLE crm_customers ADD COLUMN tier TEXT NOT NULL DEFAULT 'D';`);
  if (!custCols.has('customer_status')) db.exec(`ALTER TABLE crm_customers ADD COLUMN customer_status TEXT NOT NULL DEFAULT '';`);
  if (!custCols.has('assigned_owner')) db.exec(`ALTER TABLE crm_customers ADD COLUMN assigned_owner TEXT NOT NULL DEFAULT '';`);
  if (!custCols.has('assigned_owner_name')) db.exec(`ALTER TABLE crm_customers ADD COLUMN assigned_owner_name TEXT NOT NULL DEFAULT '';`);
  if (!custCols.has('assigned_by')) db.exec(`ALTER TABLE crm_customers ADD COLUMN assigned_by TEXT NOT NULL DEFAULT '';`);
  if (!custCols.has('assigned_at')) db.exec(`ALTER TABLE crm_customers ADD COLUMN assigned_at TEXT;`);
  if (!custCols.has('initiated_by')) db.exec(`ALTER TABLE crm_customers ADD COLUMN initiated_by TEXT NOT NULL DEFAULT '';`);
  if (!custCols.has('initiation_channel')) db.exec(`ALTER TABLE crm_customers ADD COLUMN initiation_channel TEXT NOT NULL DEFAULT '';`);
  if (!custCols.has('initiated_at')) db.exec(`ALTER TABLE crm_customers ADD COLUMN initiated_at TEXT;`);
  if (!custCols.has('initiation_site')) db.exec(`ALTER TABLE crm_customers ADD COLUMN initiation_site TEXT NOT NULL DEFAULT '';`);
  if (!custCols.has('initiation_detail_json')) db.exec(`ALTER TABLE crm_customers ADD COLUMN initiation_detail_json TEXT NOT NULL DEFAULT '{}';`);
  if (!custCols.has('initiation_locked')) db.exec(`ALTER TABLE crm_customers ADD COLUMN initiation_locked INTEGER NOT NULL DEFAULT 0;`);
  if (!custCols.has('greeting_eligible')) db.exec(`ALTER TABLE crm_customers ADD COLUMN greeting_eligible INTEGER NOT NULL DEFAULT 0;`);

  const waTpCols = new Set(db.prepare(`PRAGMA table_info(crm_wa_touchpoints)`).all().map((c) => c.name));
  if (!waTpCols.has('first_side')) db.exec(`ALTER TABLE crm_wa_touchpoints ADD COLUMN first_side TEXT NOT NULL DEFAULT '';`);
  if (!waTpCols.has('first_message_at')) db.exec(`ALTER TABLE crm_wa_touchpoints ADD COLUMN first_message_at TEXT;`);
  if (!waTpCols.has('first_preview')) db.exec(`ALTER TABLE crm_wa_touchpoints ADD COLUMN first_preview TEXT NOT NULL DEFAULT '';`);
  if (!waTpCols.has('initiated_by')) db.exec(`ALTER TABLE crm_wa_touchpoints ADD COLUMN initiated_by TEXT NOT NULL DEFAULT '';`);
  if (!waTpCols.has('initiation_channel')) db.exec(`ALTER TABLE crm_wa_touchpoints ADD COLUMN initiation_channel TEXT NOT NULL DEFAULT '';`);
  if (!waTpCols.has('initiation_detail_json')) db.exec(`ALTER TABLE crm_wa_touchpoints ADD COLUMN initiation_detail_json TEXT NOT NULL DEFAULT '{}';`);
  if (!waTpCols.has('initiation_locked')) db.exec(`ALTER TABLE crm_wa_touchpoints ADD COLUMN initiation_locked INTEGER NOT NULL DEFAULT 0;`);

  const ordCols = new Set(db.prepare(`PRAGMA table_info(scrm_orders_mirror)`).all().map((c) => c.name));
  if (!ordCols.has('order_tier_snapshot')) db.exec(`ALTER TABLE scrm_orders_mirror ADD COLUMN order_tier_snapshot TEXT NOT NULL DEFAULT '';`);
  if (!ordCols.has('recovery_mail_status')) db.exec(`ALTER TABLE scrm_orders_mirror ADD COLUMN recovery_mail_status TEXT NOT NULL DEFAULT '';`);
  if (!ordCols.has('recovery_mail_stage')) db.exec(`ALTER TABLE scrm_orders_mirror ADD COLUMN recovery_mail_stage INTEGER NOT NULL DEFAULT 0;`);
  if (!ordCols.has('recovery_mail_sent_at')) db.exec(`ALTER TABLE scrm_orders_mirror ADD COLUMN recovery_mail_sent_at TEXT;`);
  if (!ordCols.has('recovery_mail_clicked_at')) db.exec(`ALTER TABLE scrm_orders_mirror ADD COLUMN recovery_mail_clicked_at TEXT;`);
  if (!ordCols.has('recovery_mail_meta_json')) db.exec(`ALTER TABLE scrm_orders_mirror ADD COLUMN recovery_mail_meta_json TEXT NOT NULL DEFAULT '{}';`);
  if (!ordCols.has('pricing_json')) db.exec(`ALTER TABLE scrm_orders_mirror ADD COLUMN pricing_json TEXT NOT NULL DEFAULT '{}';`);

  const fpCols = new Set(db.prepare(`PRAGMA table_info(crm_customer_fingerprints)`).all().map((c) => c.name));
  if (!fpCols.has('dwell_seconds')) db.exec(`ALTER TABLE crm_customer_fingerprints ADD COLUMN dwell_seconds INTEGER NOT NULL DEFAULT 0;`);
  if (!fpCols.has('auto_email_funnel_json')) db.exec(`ALTER TABLE crm_customer_fingerprints ADD COLUMN auto_email_funnel_json TEXT NOT NULL DEFAULT '{}';`);

  const emThreadCols = new Set(db.prepare(`PRAGMA table_info(crm_email_threads)`).all().map((c) => c.name));
  if (!emThreadCols.has('translated_subject')) db.exec(`ALTER TABLE crm_email_threads ADD COLUMN translated_subject TEXT NOT NULL DEFAULT '';`);
  if (!emThreadCols.has('translated_subject_lang')) db.exec(`ALTER TABLE crm_email_threads ADD COLUMN translated_subject_lang TEXT NOT NULL DEFAULT '';`);

  const emMsgCols = new Set(db.prepare(`PRAGMA table_info(crm_email_messages)`).all().map((c) => c.name));
  if (!emMsgCols.has('translated_subject')) db.exec(`ALTER TABLE crm_email_messages ADD COLUMN translated_subject TEXT NOT NULL DEFAULT '';`);

  const svcMsgCols = new Set(db.prepare(`PRAGMA table_info(crm_email_service_messages)`).all().map((c) => c.name));
  if (!svcMsgCols.has('direction')) db.exec(`ALTER TABLE crm_email_service_messages ADD COLUMN direction TEXT NOT NULL DEFAULT 'inbound';`);
  if (!svcMsgCols.has('parent_id')) db.exec(`ALTER TABLE crm_email_service_messages ADD COLUMN parent_id TEXT NOT NULL DEFAULT '';`);
  if (!svcMsgCols.has('in_reply_to')) db.exec(`ALTER TABLE crm_email_service_messages ADD COLUMN in_reply_to TEXT NOT NULL DEFAULT '';`);
  if (!svcMsgCols.has('actor')) db.exec(`ALTER TABLE crm_email_service_messages ADD COLUMN actor TEXT NOT NULL DEFAULT '';`);
  if (!svcMsgCols.has('attachments_json')) db.exec(`ALTER TABLE crm_email_service_messages ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]';`);
  if (!svcMsgCols.has('send_status')) db.exec(`ALTER TABLE crm_email_service_messages ADD COLUMN send_status TEXT NOT NULL DEFAULT 'received';`);
  if (!svcMsgCols.has('send_error')) db.exec(`ALTER TABLE crm_email_service_messages ADD COLUMN send_error TEXT NOT NULL DEFAULT '';`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_crm_email_svc_msgs_parent ON crm_email_service_messages(parent_id, occurred_at ASC);`);

  seedPresetStores(db);
  return db;
}

function seedPresetStores(db) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO crm_stores(
      store_id, store_domain, media_buyer, media_buyer_label, assigned_site,
      admin_domain, api_base_url, webhook_secret, enabled, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, '', 1, ?)
  `);
  for (const s of PRESET_STORES) {
    stmt.run(
      s.storeId,
      normalizeDomain(s.storeDomain),
      s.mediaBuyer,
      s.mediaBuyerLabel,
      s.assignedSite,
      s.adminDomain,
      s.apiBaseUrl,
      now
    );
  }
}

function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const res = fn();
    db.exec('COMMIT');
    return res;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

function runCrmHotBackup(db, backupDir, keepDays = 7) {
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = path.join(backupDir, `crm-backup-${stamp}.db`);
  db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  const files = fs
    .readdirSync(backupDir)
    .filter((f) => f.startsWith('crm-backup-') && f.endsWith('.db'))
    .sort()
    .reverse();
  for (const stale of files.slice(Math.max(1, keepDays))) {
    try { fs.unlinkSync(path.join(backupDir, stale)); } catch {}
  }
  return target;
}

function ensureDailyHotBackup(db, backupDir, keepDays = 7, maxAgeMs = 24 * 60 * 60 * 1000, nowMs = Date.now()) {
  let newestMs = 0;
  if (fs.existsSync(backupDir)) {
    const files = fs
      .readdirSync(backupDir)
      .filter((f) => f.startsWith('crm-backup-') && f.endsWith('.db'));
    for (const f of files) {
      try {
        const st = fs.statSync(path.join(backupDir, f));
        if (st.mtimeMs > newestMs) newestMs = st.mtimeMs;
      } catch {}
    }
  }
  if (newestMs > 0 && nowMs - newestMs < maxAgeMs) {
    return { ran: false, ageMs: nowMs - newestMs, newestMs };
  }
  const file = runCrmHotBackup(db, backupDir, keepDays);
  return { ran: true, file };
}

module.exports = {
  openCrmDb,
  seedPresetStores,
  withTransaction,
  runCrmHotBackup,
  ensureDailyHotBackup,
};
