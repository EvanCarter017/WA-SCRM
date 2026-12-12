'use strict';

/**
 * WA-SCRM V3 PostgreSQL Pipeline Engine (Dual-Layer Ingest, Channel Decoupling,
 * Multi-Agent Concurrent Messaging/Emailing, and PII Masked Write-Back Guard).
 *
 * All external transports (OpenWA gateway, Cloudflare Email Worker) are injected
 * HTTP endpoints — in sandbox tests these point strictly to local 127.0.0.1 mocks,
 * NEVER to production OpenWA containers or real external networks.
 */

const crypto = require('node:crypto');
const { cleanPgText, sanitizeJsonValue } = require('./pg-json.cjs');
const { scopedCustomerIdFor, computeScopedGrade } = require('./migrate-from-sqlite.cjs');
const { writeWorkspaceDoc, readWorkspaceDoc } = require('./workspace-doc-store.cjs');
const { writeAudit } = require('./workspace-governance.cjs');
const piiGuard = require('../pii-guard.cjs');

const PAID_STATUSES = new Set(['paid', 'processing', 'completed', 'fulfilled', 'shipped', 'delivered']);
const problem = (code, status = 400, extra = {}) => Object.assign(new Error(code), { code, status, ...extra });

function normPhone(raw) {
  const d = String(raw || '').replace(/\D+/g, '');
  if (d.length < 7 || d.length > 15) return '';
  if (d.length === 10) return `+1${d}`;
  return `+${d}`;
}

function normEmail(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s) ? s : '';
}

function assertLoopbackMockUrl(urlStr) {
  const u = new URL(urlStr);
  if (!['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) {
    throw problem('sandbox-safety-non-loopback-blocked', 403, { host: u.hostname });
  }
}

// =============================================================================
// 1. Dual-Layer Ingest: Storefront Events & OMS Orders (Race-Free & Zero-Bleed)
// =============================================================================

async function resolveOrCreatePersonLocked(client, { phone, email, name }) {
  const keys = [];
  if (phone) keys.push(['phone', phone]);
  if (email) keys.push(['email', email]);
  // Deterministic sorted advisory locks across identity keys eliminate concurrent cross-store creation races!
  const sortedLockKeys = [...keys].map(([k, v]) => `pid:${k}:${v}`).sort();
  for (const lk of sortedLockKeys) {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [lk]);
  }

  let personId = null;
  for (const [kind, val] of keys) {
    const hit = await client.query(
      `SELECT person_id FROM v3_person_identities WHERE kind = $1 AND normalized_value = $2 LIMIT 1`,
      [kind, val]
    );
    if (hit.rows.length) {
      personId = hit.rows[0].person_id;
      break;
    }
  }

  if (!personId) {
    personId = `per_${crypto.randomBytes(10).toString('hex')}`;
    await client.query(
      `INSERT INTO v3_persons(person_id, canonical_name, phones_json, emails_json)
       VALUES ($1, $2, $3::jsonb, $4::jsonb)`,
      [personId, cleanPgText(name || email || phone || 'Unnamed'), JSON.stringify(phone ? [phone] : []), JSON.stringify(email ? [email] : [])]
    );
  } else {
    // Merge newly observed identifiers onto Layer 1 (Supervisor/Admin panorama ONLY — NEVER copied to sibling workspaces!)
    const cur = (await client.query(`SELECT canonical_name, phones_json, emails_json FROM v3_persons WHERE person_id = $1`, [personId])).rows[0];
    const phones = [...new Set([...(Array.isArray(cur.phones_json) ? cur.phones_json : []), ...(phone ? [phone] : [])])];
    const emails = [...new Set([...(Array.isArray(cur.emails_json) ? cur.emails_json : []), ...(email ? [email] : [])])];
    const nextName = cur.canonical_name || cleanPgText(name || '');
    await client.query(
      `UPDATE v3_persons SET canonical_name = $2, phones_json = $3::jsonb, emails_json = $4::jsonb, updated_at = NOW() WHERE person_id = $1`,
      [personId, nextName, JSON.stringify(phones), JSON.stringify(emails)]
    );
  }

  for (const [kind, val] of keys) {
    await client.query(
      `INSERT INTO v3_person_identities(kind, normalized_value, person_id)
       VALUES ($1, $2, $3)
       ON CONFLICT(kind, normalized_value) DO NOTHING`,
      [kind, val, personId]
    );
  }
  return personId;
}

async function recomputeScopedCustomerGrade(client, workspaceUid, scopedCustomerId) {
  const ords = (await client.query(
    `SELECT record_kind, order_status, amount, converted_order_id FROM v3_orders WHERE workspace_uid = $1 AND scoped_customer_id = $2`,
    [workspaceUid, scopedCustomerId]
  )).rows;
  const fps = (await client.query(
    `SELECT cart_items_json, viewed_products_json, followed_products_json, tags_json FROM v3_fingerprints WHERE workspace_uid = $1 AND scoped_customer_id = $2`,
    [workspaceUid, scopedCustomerId]
  )).rows.map(r => ({
    cart_items_json: JSON.stringify(r.cart_items_json || []),
    viewed_products_json: JSON.stringify(r.viewed_products_json || []),
    followed_products_json: JSON.stringify(r.followed_products_json || []),
    tags_json: JSON.stringify(r.tags_json || []),
  }));
  const grade = computeScopedGrade({ orders: ords, fingerprints: fps, isSingleWorkspace: false });
  await client.query(
    `UPDATE v3_scoped_customers SET tier = $3, customer_status = $4, updated_at = NOW()
     WHERE workspace_uid = $1 AND scoped_customer_id = $2`,
    [workspaceUid, scopedCustomerId, grade.tier, grade.customerStatus]
  );
  return grade;
}

/**
 * Ingests a Storefront behavioral event (cart/browse/lead) into PG dual-layer model.
 * Strictly writes ONLY identities supplied by THIS store into THIS workspace's isolated row!
 */
async function ingestStorefrontEventPg(pools, { eventId, eventType = 'customer.identified', storeId, storeDomain = '', customer = {}, occurredAt = new Date().toISOString() }) {
  const evId = cleanPgText(String(eventId || '').trim());
  if (!evId || !storeId) throw problem('invalid-event', 400);
  const phone = normPhone(customer.phone);
  const email = normEmail(customer.email);
  if (!phone && !email) throw problem('missing-identity', 400);

  return pools.withAdminTx(async client => {
    const dedup = await client.query(
      `INSERT INTO v3_processed_events(event_id, source, event_type) VALUES ($1, 'storefront', $2) ON CONFLICT(event_id) DO NOTHING RETURNING event_id`,
      [evId, cleanPgText(eventType)]
    );
    if (!dedup.rows.length) return { ok: true, duplicate: true };

    const stRow = (await client.query(`SELECT store_id, store_domain, workspace_uid FROM v3_stores WHERE store_id = $1`, [storeId])).rows[0];
    if (!stRow || !stRow.workspace_uid) throw problem('unknown-store', 404);
    const wsUid = stRow.workspace_uid;
    const dom = storeDomain || stRow.store_domain;

    const personId = await resolveOrCreatePersonLocked(client, { phone, email, name: customer.name });
    const scId = scopedCustomerIdFor(wsUid, personId);

    // STRICTLY workspace-isolated upsert: NEVER pulls phone/email from v3_persons or sibling workspaces!
    await client.query(
      `INSERT INTO v3_scoped_customers(
         scoped_customer_id, workspace_uid, person_id, name, primary_phone, primary_email,
         language, tags_json, source_store_id, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, NOW())
       ON CONFLICT(workspace_uid, person_id) DO UPDATE SET
         name = COALESCE(NULLIF(EXCLUDED.name, ''), v3_scoped_customers.name),
         primary_phone = COALESCE(EXCLUDED.primary_phone, v3_scoped_customers.primary_phone),
         primary_email = COALESCE(EXCLUDED.primary_email, v3_scoped_customers.primary_email),
         language = COALESCE(EXCLUDED.language, v3_scoped_customers.language),
         source_store_id = COALESCE(NULLIF(v3_scoped_customers.source_store_id, ''), EXCLUDED.source_store_id),
         updated_at = NOW()`,
      [
        scId, wsUid, personId, cleanPgText(customer.name || ''), phone || null, email || null,
        cleanPgText(customer.language || '') || null, JSON.stringify(sanitizeJsonValue(customer.tags || [])), storeId,
      ]
    );

    await client.query(
      `INSERT INTO v3_fingerprints(
         workspace_uid, scoped_customer_id, store_id, store_domain, first_visited_at, last_visited_at,
         cart_items_json, viewed_products_json, followed_products_json, tags_json, updated_at, synced_at
       ) VALUES ($1, $2, $3, $4, $5::timestamptz, $5::timestamptz, $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb, NOW(), NOW())
       ON CONFLICT(workspace_uid, scoped_customer_id, store_domain) DO UPDATE SET
         last_visited_at = GREATEST(COALESCE(v3_fingerprints.last_visited_at, EXCLUDED.last_visited_at), EXCLUDED.last_visited_at),
         cart_items_json = EXCLUDED.cart_items_json,
         viewed_products_json = EXCLUDED.viewed_products_json,
         followed_products_json = EXCLUDED.followed_products_json,
         tags_json = EXCLUDED.tags_json,
         updated_at = NOW(), synced_at = NOW()`,
      [
        wsUid, scId, storeId, dom, occurredAt,
        JSON.stringify(sanitizeJsonValue(customer.cartItems || [])),
        JSON.stringify(sanitizeJsonValue(customer.viewedProducts || [])),
        JSON.stringify(sanitizeJsonValue(customer.followedProducts || [])),
        JSON.stringify(sanitizeJsonValue(customer.tags || [])),
      ]
    );

    const grade = await recomputeScopedCustomerGrade(client, wsUid, scId);
    return { ok: true, duplicate: false, personId, workspaceUid: wsUid, scopedCustomerId: scId, grade };
  });
}

/**
 * Ingests an OMS Order or Abandoned Checkout event into PG dual-layer model.
 * Auto-converts active abandoned checkouts ONLY inside the same workspace & store on paid order!
 */
async function ingestOmsOrderPg(pools, { eventId, eventType = 'hq.order.upserted', order = {} }) {
  const evId = cleanPgText(String(eventId || '').trim());
  const storeId = String(order.storeId || '').trim();
  const omsOrderId = cleanPgText(String(order.id || order.omsOrderId || '').trim());
  if (!evId || !storeId || !omsOrderId) throw problem('invalid-order-event', 400);

  const ident = order.customerIdentity || {};
  const phone = normPhone(ident.phone);
  const email = normEmail(ident.email);
  if (!phone && !email) throw problem('missing-identity', 400);

  const isAb = eventType === 'checkout.abandoned' || order.recordKind === 'abandoned';
  const recordKind = isAb ? 'abandoned' : 'order';
  const orderStatus = String(order.orderStatus || (isAb ? 'abandoned' : 'paid')).toLowerCase();

  return pools.withAdminTx(async client => {
    const dedup = await client.query(
      `INSERT INTO v3_processed_events(event_id, source, event_type) VALUES ($1, 'oms', $2) ON CONFLICT(event_id) DO NOTHING RETURNING event_id`,
      [evId, cleanPgText(eventType)]
    );
    if (!dedup.rows.length) return { ok: true, duplicate: true };

    const stRow = (await client.query(`SELECT store_id, store_domain, workspace_uid FROM v3_stores WHERE store_id = $1`, [storeId])).rows[0];
    if (!stRow || !stRow.workspace_uid) throw problem('unknown-store', 404);
    const wsUid = stRow.workspace_uid;
    const dom = order.storeDomain || stRow.store_domain;

    const personId = await resolveOrCreatePersonLocked(client, { phone, email, name: ident.name });
    const scId = scopedCustomerIdFor(wsUid, personId);

    await client.query(
      `INSERT INTO v3_scoped_customers(
         scoped_customer_id, workspace_uid, person_id, name, primary_phone, primary_email,
         address_json, source_store_id, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, NOW())
       ON CONFLICT(workspace_uid, person_id) DO UPDATE SET
         name = COALESCE(NULLIF(EXCLUDED.name, ''), v3_scoped_customers.name),
         primary_phone = COALESCE(EXCLUDED.primary_phone, v3_scoped_customers.primary_phone),
         primary_email = COALESCE(EXCLUDED.primary_email, v3_scoped_customers.primary_email),
         address_json = COALESCE(EXCLUDED.address_json, v3_scoped_customers.address_json),
         source_store_id = COALESCE(NULLIF(v3_scoped_customers.source_store_id, ''), EXCLUDED.source_store_id),
         updated_at = NOW()`,
      [
        scId, wsUid, personId, cleanPgText(ident.name || ''), phone || null, email || null,
        order.shippingAddress ? JSON.stringify(sanitizeJsonValue(order.shippingAddress)) : null, storeId,
      ]
    );

    await client.query(
      `INSERT INTO v3_orders(
         oms_order_id, workspace_uid, scoped_customer_id, person_id, record_kind, store_id, store_domain,
         checkout_id, order_number, order_number_key, order_status, fulfillment_status, amount, currency,
         placed_at, paid_at, items_json, shipping_address_json, updated_at, synced_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         $8, $9, $10, $11, $12, $13, $14,
         COALESCE($15::timestamptz, NOW()), $16::timestamptz, $17::jsonb, $18::jsonb, NOW(), NOW()
       )
       ON CONFLICT(oms_order_id) DO UPDATE SET
         order_status = EXCLUDED.order_status,
         fulfillment_status = EXCLUDED.fulfillment_status,
         amount = EXCLUDED.amount,
         paid_at = COALESCE(EXCLUDED.paid_at, v3_orders.paid_at),
         updated_at = NOW(), synced_at = NOW()`,
      [
        omsOrderId, wsUid, scId, personId, recordKind, storeId, dom,
        order.checkoutId || null, cleanPgText(order.orderNumber || ''), cleanPgText(String(order.orderNumber || '').toLowerCase()),
        orderStatus, cleanPgText(order.fulfillmentStatus || 'unfulfilled'), Number(order.amount || 0), order.currency || 'USD',
        order.placedAt || null, PAID_STATUSES.has(orderStatus) ? (order.paidAt || new Date().toISOString()) : null,
        JSON.stringify(sanitizeJsonValue(order.items || [])),
        order.shippingAddress ? JSON.stringify(sanitizeJsonValue(order.shippingAddress)) : null,
      ]
    );

    // If paid order arrived, auto-convert active abandoned checkouts ONLY in THIS workspace & store!
    let autoConvertedAbandoned = 0;
    if (recordKind === 'order' && PAID_STATUSES.has(orderStatus) && Number(order.amount || 0) > 0) {
      const conv = await client.query(
        `UPDATE v3_orders
         SET converted_order_id = $3, order_status = 'recovered', updated_at = NOW()
         WHERE workspace_uid = $1 AND scoped_customer_id = $2 AND store_id = $4
           AND record_kind = 'abandoned' AND converted_order_id IS NULL`,
        [wsUid, scId, omsOrderId, storeId]
      );
      autoConvertedAbandoned = Number(conv.rowCount || 0);
    }

    const grade = await recomputeScopedCustomerGrade(client, wsUid, scId);
    return { ok: true, duplicate: false, personId, workspaceUid: wsUid, scopedCustomerId: scId, autoConvertedAbandoned, grade };
  });
}

// =============================================================================
// 2. OpenWA Channel Hot-Swap & Decoupled Send/Receive (Strictly Loopback Mock!)
// =============================================================================

async function retireAndSwapOpenwaChannelPg(pools, { workspaceUid, oldAccountId, newAccountId, newSessionId, newSlot = 's2', newPhone, actor }) {
  return pools.withAdminTx(async client => {
    await client.query(
      `UPDATE v3_wa_accounts SET status = 'banned' WHERE workspace_uid = $1 AND account_id = $2`,
      [workspaceUid, oldAccountId]
    );
    await client.query(
      `INSERT INTO v3_wa_accounts(workspace_uid, account_id, session_id, hook, slot, phone, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'active')
       ON CONFLICT(workspace_uid, account_id) DO UPDATE SET
         session_id = EXCLUDED.session_id, slot = EXCLUDED.slot, phone = EXCLUDED.phone, status = 'active'`,
      [workspaceUid, newAccountId, newSessionId, `hook_${newAccountId}`, newSlot, String(newPhone || '').replace(/\D+/g, '')]
    );
    await writeAudit(client, {
      action: 'channel.openwa_hotswapped',
      workspaceUid,
      actor,
      detail: { oldAccountId, newAccountId, newSessionId, newSlot },
    });
    return { ok: true, workspaceUid, retired: oldAccountId, active: newAccountId };
  });
}

async function sendWaMessageMockPg(pools, { user, workspaceUid, accountId, toChatId, text, requestId, mockGatewayUrl }) {
  assertLoopbackMockUrl(mockGatewayUrl);
  const reqId = cleanPgText(String(requestId || '').trim());
  if (!reqId || !toChatId || !text) throw problem('invalid-request', 400);
  const digest = crypto.createHash('sha256').update(`${accountId}\0${toChatId}\0${text}`).digest('hex');

  // Step 1: Under caller's PG RLS transaction, verify workspace access, account active status, and requestId idempotency!
  const preCheck = await pools.withTenantTx(
    { role: user.role, username: user.username, allowedWorkspaces: user.allowedWorkspaces },
    async client => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`wasend:${workspaceUid}:${reqId}`]);
      const wsCheck = await client.query(`SELECT workspace_uid FROM v3_workspaces WHERE workspace_uid = $1`, [workspaceUid]);
      if (!wsCheck.rows.length) throw problem('forbidden', 403);

      const acct = (await client.query(
        `SELECT account_id, session_id, status FROM v3_wa_accounts WHERE workspace_uid = $1 AND account_id = $2`,
        [workspaceUid, accountId]
      )).rows[0];
      if (!acct) throw problem('unknown-account', 404);
      if (acct.status !== 'active') throw problem('account-retired', 409, { accountStatus: acct.status });

      const prior = (await client.query(
        `SELECT digest, outcome_json FROM v3_wa_sent WHERE workspace_uid = $1 AND request_id = $2`,
        [workspaceUid, reqId]
      )).rows[0];
      if (prior) {
        if (prior.digest !== digest) throw problem('request-conflict', 409);
        if (prior.outcome_json) return { replay: true, outcome: prior.outcome_json };
        throw problem('request-in-flight', 409);
      } else {
        await client.query(
          `INSERT INTO v3_wa_sent(workspace_uid, request_id, digest) VALUES ($1, $2, $3)`,
          [workspaceUid, reqId, digest]
        );
      }
      return { replay: false, sessionId: acct.session_id };
    }
  );
  if (preCheck.replay) return { ...preCheck.outcome, idempotentReplay: true };

  // Step 2: Call strictly-loopback Mock OpenWA HTTP gateway
  const gwRes = await fetch(`${mockGatewayUrl}/api/sessions/${encodeURIComponent(preCheck.sessionId)}/messages/send-text`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chatId: toChatId, text, senderUser: user.username }),
  });
  const gwJson = await gwRes.json().catch(() => ({}));
  if (!gwRes.ok) throw problem(gwJson.error || 'gateway-failed', gwRes.status);

  // Step 3: Commit outcome + append monotonic seq event + mark seen message under PG RLS!
  return pools.withTenantTx(
    { role: user.role, username: user.username, allowedWorkspaces: user.allowedWorkspaces },
    async client => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`waev:${workspaceUid}`]);
      const nextSeq = Number((await client.query(
        `SELECT COALESCE(MAX(seq), 0)::bigint + 1 AS s FROM v3_wa_events WHERE workspace_uid = $1`,
        [workspaceUid]
      )).rows[0].s);
      const outcome = { ok: true, messageId: gwJson.messageId, seq: nextSeq, senderUser: user.username, accountId };
      await client.query(
        `INSERT INTO v3_wa_events(workspace_uid, seq, event_key, account_id, name, body_json)
         VALUES ($1, $2, $3, $4, 'message.sent', $5::jsonb)
         ON CONFLICT(workspace_uid, event_key) DO NOTHING`,
        [workspaceUid, nextSeq, `sent:${gwJson.messageId}`, accountId, JSON.stringify({ id: gwJson.messageId, chatId: toChatId, body: cleanPgText(text), fromMe: true, senderUser: user.username })]
      );
      await client.query(
        `INSERT INTO v3_wa_seen_messages(workspace_uid, account_id, msg_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [workspaceUid, accountId, gwJson.messageId]
      );
      await client.query(
        `UPDATE v3_wa_sent SET outcome_json = $3::jsonb WHERE workspace_uid = $1 AND request_id = $2`,
        [workspaceUid, reqId, JSON.stringify(outcome)]
      );
      return { ...outcome, idempotentReplay: false };
    }
  );
}

async function ingestOpenwaWebhookPg(pools, { workspaceUid, accountId, msgId, chatId, body, fromMe = false }) {
  return pools.withAdminTx(async client => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`waev:${workspaceUid}`]);
    const seen = await client.query(
      `INSERT INTO v3_wa_seen_messages(workspace_uid, account_id, msg_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING msg_id`,
      [workspaceUid, accountId, msgId]
    );
    if (!seen.rows.length) return { ok: true, duplicate: true };
    const nextSeq = Number((await client.query(
      `SELECT COALESCE(MAX(seq), 0)::bigint + 1 AS s FROM v3_wa_events WHERE workspace_uid = $1`,
      [workspaceUid]
    )).rows[0].s);
    await client.query(
      `INSERT INTO v3_wa_events(workspace_uid, seq, event_key, account_id, name, body_json)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [workspaceUid, nextSeq, `hook:${msgId}`, accountId, fromMe ? 'message.sent' : 'message.received', JSON.stringify({ id: msgId, chatId, body: cleanPgText(body), fromMe })]
    );
    return { ok: true, duplicate: false, seq: nextSeq };
  });
}

// =============================================================================
// 3. Multi-Agent Concurrent Email Send + Unsubscribe Hard-Lock (Loopback Mock!)
// =============================================================================

async function sendScopedEmailMockPg(pools, { user, workspaceUid, threadId, text, mockEmailUrl }) {
  assertLoopbackMockUrl(mockEmailUrl);
  const cleanBody = cleanPgText(String(text || '').trim());
  if (!threadId || !cleanBody) throw problem('invalid-request', 400);

  // Step 1: Under caller's PG RLS transaction, read thread + verify suppression lock!
  const ctx = await pools.withTenantTx(
    { role: user.role, username: user.username, allowedWorkspaces: user.allowedWorkspaces },
    async client => {
      const th = (await client.query(
        `SELECT * FROM v3_email_threads WHERE workspace_uid = $1 AND id = $2`,
        [workspaceUid, threadId]
      )).rows[0];
      if (!th) throw problem('forbidden-or-not-found', 403);
      const supp = await client.query(
        `SELECT 1 FROM v3_email_suppressions WHERE lower(email) = lower($1) AND (store_id = '' OR store_id = $2) LIMIT 1`,
        [th.customer_email, th.store_id]
      );
      if (supp.rows.length) throw problem('email-unsubscribed', 422);
      return th;
    }
  );

  // Step 2: Deliver to strictly-loopback Mock Cloudflare Email Worker
  const rfcId = `<v3-${crypto.randomBytes(8).toString('hex')}@${ctx.store_domain || 'sandbox.local'}>`;
  const cfRes = await fetch(`${mockEmailUrl}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      to: ctx.customer_email,
      subject: ctx.subject.startsWith('Re:') ? ctx.subject : `Re: ${ctx.subject}`,
      inReplyTo: ctx.last_rfc_message_id || '',
      rfcMessageId: rfcId,
      text: cleanBody,
      senderUser: user.username,
    }),
  });
  const cfJson = await cfRes.json().catch(() => ({}));
  if (!cfRes.ok) throw problem('email-provider-failed', cfRes.status);

  // Step 3: Serialize thread message append + atomic message_count increment under PG RLS!
  return pools.withTenantTx(
    { role: user.role, username: user.username, allowedWorkspaces: user.allowedWorkspaces },
    async client => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`emth:${threadId}`]);
      const curTh = (await client.query(`SELECT * FROM v3_email_threads WHERE workspace_uid = $1 AND id = $2`, [workspaceUid, threadId])).rows[0];
      if (!curTh) throw problem('forbidden', 403);
      // Re-check unsubscribe inside lock so mid-flight unsubscribe is strictly honored
      const supp2 = await client.query(
        `SELECT 1 FROM v3_email_suppressions WHERE lower(email) = lower($1) AND (store_id = '' OR store_id = $2) LIMIT 1`,
        [curTh.customer_email, curTh.store_id]
      );
      if (supp2.rows.length) throw problem('email-unsubscribed', 422);

      const msgId = `em_${crypto.randomBytes(10).toString('hex')}`;
      await client.query(
        `INSERT INTO v3_email_messages(
           id, workspace_uid, thread_id, scoped_customer_id, store_id, direction, status,
           from_email, to_email, subject, rfc_message_id, in_reply_to, text_body, snippet,
           provider_message_id, sender_user, occurred_at
         ) VALUES ($1, $2, $3, $4, $5, 'outbound', 'sent', $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW())`,
        [
          msgId, workspaceUid, threadId, curTh.scoped_customer_id, curTh.store_id,
          `support@${curTh.store_domain || 'sandbox.local'}`, curTh.customer_email,
          curTh.subject, rfcId, curTh.last_rfc_message_id || '', cleanBody, cleanBody.slice(0, 120),
          cfJson.id || 'mock_cf', user.username,
        ]
      );
      const upd = await client.query(
        `UPDATE v3_email_threads
         SET message_count = message_count + 1, last_direction = 'outbound', awaiting_reply = FALSE,
             last_rfc_message_id = $3, last_snippet = $4, last_message_at = NOW(), updated_at = NOW()
         WHERE workspace_uid = $1 AND id = $2
         RETURNING message_count`,
        [workspaceUid, threadId, rfcId, cleanBody.slice(0, 120)]
      );
      return { ok: true, messageId: msgId, rfcMessageId: rfcId, messageCount: Number(upd.rows[0].message_count), senderUser: user.username };
    }
  );
}

// =============================================================================
// 4. PII Masked Write-Back Restoration Guard for Unrefreshed Legacy Browser Tabs
// =============================================================================

async function writeWorkspaceDocPiiSafePg(pools, { user, workspaceUid, baseVersion, set = {}, remove = [], saveId }) {
  return pools.withTenantTx(
    { role: user.role, username: user.username, allowedWorkspaces: user.allowedWorkspaces },
    async client => {
      const existingSnap = await readWorkspaceDoc(client, workspaceUid, ['customers', 'messages']);
      const existingCustById = new Map((existingSnap.data.customers || []).filter(c => c?.id).map(c => [String(c.id), c]));
      const existingMsgs = existingSnap.data.messages || {};

      const restoredSet = {};
      for (const [k, v] of Object.entries(set)) {
        if (k.startsWith('customers/') && v && typeof v === 'object') {
          const cid = k.slice('customers/'.length);
          const prev = existingCustById.get(cid);
          if (prev) {
            const out = { ...v };
            if (piiGuard.isMaskedPlaceholder(out.phone) && prev.phone && !piiGuard.isMaskedPlaceholder(prev.phone)) out.phone = prev.phone;
            if (piiGuard.isMaskedPlaceholder(out.email) && prev.email && !piiGuard.isMaskedPlaceholder(prev.email)) out.email = prev.email;
            if (piiGuard.isMaskedPlaceholder(out.name) && prev.name && !piiGuard.isMaskedPlaceholder(prev.name)) out.name = prev.name;
            if (piiGuard.isMaskedPlaceholder(out.waChat) && prev.waChat && !piiGuard.isMaskedPlaceholder(prev.waChat)) out.waChat = prev.waChat;
            if (piiGuard.isMaskedPlaceholder(out.preview) && prev.preview && !piiGuard.isMaskedPlaceholder(prev.preview)) out.preview = prev.preview;
            restoredSet[k] = out;
            continue;
          }
        }
        if (k.startsWith('messages/') && Array.isArray(v)) {
          const cid = k.slice('messages/'.length);
          const prevMap = new Map((Array.isArray(existingMsgs[cid]) ? existingMsgs[cid] : []).filter(m => m?.id).map(m => [String(m.id), m]));
          restoredSet[k] = v.map(m => {
            const prev = m?.id ? prevMap.get(String(m.id)) : null;
            if (!prev) return m;
            const out = { ...m };
            if (piiGuard.isMaskedPlaceholder(out.text) && prev.text && !piiGuard.isMaskedPlaceholder(prev.text)) out.text = prev.text;
            if (Array.isArray(out.mentionedIds) && out.mentionedIds.some(x => piiGuard.isChatToken(x)) && Array.isArray(prev.mentionedIds)) {
              out.mentionedIds = prev.mentionedIds;
            }
            return out;
          });
          continue;
        }
        restoredSet[k] = v;
      }

      return writeWorkspaceDoc(client, workspaceUid, {
        baseVersion,
        set: restoredSet,
        remove,
        by: user.username,
        saveId,
      });
    }
  );
}

module.exports = {
  ingestStorefrontEventPg,
  ingestOmsOrderPg,
  retireAndSwapOpenwaChannelPg,
  sendWaMessageMockPg,
  ingestOpenwaWebhookPg,
  sendScopedEmailMockPg,
  writeWorkspaceDocPiiSafePg,
};
