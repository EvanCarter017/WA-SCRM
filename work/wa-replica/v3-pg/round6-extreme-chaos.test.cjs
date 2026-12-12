'use strict';

/**
 * WA-SCRM V3 Sandbox — Round 6 Extreme Chaos & Live Pipeline Stress Suite.
 *
 * SAFETY GUARANTEE:
 * - Zero connection to real OpenWA containers or external networks!
 * - Spins up ephemeral in-process Mock OpenWA + Mock Cloudflare Email servers
 *   bound strictly to `127.0.0.1:0` (enforced by `assertLoopbackMockUrl`).
 * - Executes against real PostgreSQL 16 (`wa-scrm-v3-pg`) inside `--read-only` container.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');

const { createPgPools } = require('./pg-pool.cjs');
const { initV3Schema } = require('./schema.cjs');
const gov = require('./workspace-governance.cjs');
const { createPgAuth } = require('./auth-store.cjs');
const { readWorkspaceDoc } = require('./workspace-doc-store.cjs');
const { scopedCustomerIdFor } = require('./migrate-from-sqlite.cjs');
const pipe = require('./v3-pipeline-engine.cjs');

const pools = createPgPools();
const auth = createPgAuth(pools);

let mockOpenWaServer = null;
let mockOpenWaUrl = '';
const mockOpenWaCalls = [];

let mockEmailServer = null;
let mockEmailUrl = '';
const mockEmailCalls = [];

test.before(async () => {
  await initV3Schema(pools.adminPool);

  // 1. Ephemeral loopback-only Mock OpenWA Gateway (NEVER touches real OpenWA!)
  mockOpenWaServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      mockOpenWaCalls.push({ url: req.url, body });
      if (req.url.includes('banned-session')) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'account_banned' }));
      }
      const msgId = `true_${body.chatId || 'chat'}_MOCK_${crypto.randomBytes(6).toString('hex')}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, messageId: msgId }));
    });
  });
  await new Promise(r => mockOpenWaServer.listen(0, '127.0.0.1', r));
  mockOpenWaUrl = `http://127.0.0.1:${mockOpenWaServer.address().port}`;

  // 2. Ephemeral loopback-only Mock Cloudflare Email Worker (NEVER sends real emails!)
  mockEmailServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      mockEmailCalls.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id: `cf_mock_${crypto.randomBytes(5).toString('hex')}` }));
    });
  });
  await new Promise(r => mockEmailServer.listen(0, '127.0.0.1', r));
  mockEmailUrl = `http://127.0.0.1:${mockEmailServer.address().port}`;
});

test.after(async () => {
  try { mockOpenWaServer?.close(); } catch {}
  try { mockEmailServer?.close(); } catch {}
  await pools.close();
});

// =============================================================================
// SCENARIO 6.1: Concurrent Storefront + OMS Dual-Layer Auto-Split (Zero Cross-Store PII/Grade Bleed!)
// =============================================================================
test('Round 6.1: Concurrent Storefront + OMS webhooks for same brand-new natural person across 2 stores -> physical split, 0 PII bleed, exact LTV & idempotency', async () => {
  const tag = crypto.randomBytes(4).toString('hex');
  const sharedEmail = `cross_vip_${tag}@example.com`;
  const storeAPhone = `+1787555${String(Math.floor(1000 + Math.random() * 8999))}`;

  // Ensure Store A (guanghui) & Store B (mango) exist with distinct workspaces
  const { wsA, wsB } = await pools.withAdminTx(async client => {
    const a = (await client.query(`SELECT workspace_uid FROM v3_stores WHERE store_id = 's0008'`)).rows[0]?.workspace_uid;
    const b = (await client.query(`SELECT workspace_uid FROM v3_stores WHERE store_id = 's0010'`)).rows[0]?.workspace_uid;
    assert.ok(a && b && a !== b, 's0008 and s0010 must belong to distinct workspaces');
    return { wsA: a, wsB: b };
  });

  // Fire BOTH webhooks at the EXACT SAME MILLISECOND:
  // - Store A (s0008 / guanghui): Paid $880 order WITH phone + email -> MUST become S / converted with phone
  // - Store B (s0010 / mango): Storefront cart $199 WITH email ONLY (NO phone!) -> MUST become B / organic with primary_phone = NULL!
  const [resA, resB] = await Promise.all([
    pipe.ingestOmsOrderPg(pools, {
      eventId: `ev_r6_ord_a_${tag}`,
      eventType: 'hq.order.upserted',
      order: {
        id: `oms_r6_a_${tag}`,
        storeId: 's0008',
        orderNumber: `R6A-${tag}`,
        orderStatus: 'paid',
        amount: '880.00',
        customerIdentity: { phone: storeAPhone, email: sharedEmail, name: 'Elena Cross' },
      },
    }),
    pipe.ingestStorefrontEventPg(pools, {
      eventId: `ev_r6_sf_b_${tag}`,
      eventType: 'customer.identified',
      storeId: 's0010',
      customer: {
        email: sharedEmail, // NO phone provided on Store B!
        name: 'Elena Cross',
        cartItems: [{ sku: 'TR30', qty: 2, unitPrice: '99.50' }],
      },
    }),
  ]);

  assert.equal(resA.duplicate, false);
  assert.equal(resB.duplicate, false);
  assert.equal(resA.personId, resB.personId, 'concurrent cross-store events MUST converge onto 1 single v3_persons row (zero duplicate person race!)');
  assert.notEqual(resA.scopedCustomerId, resB.scopedCustomerId, 'Layer 2 MUST physically split into 2 distinct scoped_customer_ids');

  // Verify webhook idempotency on replay!
  const dupA = await pipe.ingestOmsOrderPg(pools, {
    eventId: `ev_r6_ord_a_${tag}`,
    eventType: 'hq.order.upserted',
    order: { id: `oms_r6_a_${tag}`, storeId: 's0008', orderStatus: 'paid', amount: '880.00', customerIdentity: { email: sharedEmail } },
  });
  assert.equal(dupA.duplicate, true, 'replayed OMS webhook must be deduplicated');

  // Verify Store B (mango) under PG RLS sees ONLY B-tier, primary_phone = NULL, 0 orders from Store A!
  await pools.withTenantTx({ role: 'agent', username: 'mango', allowedWorkspaces: [wsB] }, async client => {
    const rows = (await client.query(`SELECT * FROM v3_scoped_customers WHERE primary_email = $1`, [sharedEmail])).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].workspace_uid, wsB);
    assert.equal(rows[0].tier, 'B', 'Store B must be B-tier (NEVER leaked S-tier from Store A!)');
    assert.equal(rows[0].customer_status, 'organic');
    assert.equal(rows[0].primary_phone, null, 'CRITICAL: Store B MUST NOT inherit phone collected only on Store A!');
    const ords = (await client.query(`SELECT * FROM v3_orders WHERE scoped_customer_id = $1`, [rows[0].scoped_customer_id])).rows;
    assert.equal(ords.length, 0, 'Store B must see 0 orders from Store A');
  });

  // Now customer abandons $350 on Store B -> A/abandoned, then pays $350 on Store B -> S/converted & auto-converts ONLY Store B abandoned!
  const abB = await pipe.ingestOmsOrderPg(pools, {
    eventId: `ev_r6_ab_b_${tag}`,
    eventType: 'checkout.abandoned',
    order: { id: `ab_r6_b_${tag}`, storeId: 's0010', checkoutId: `chk_${tag}`, amount: '350.00', customerIdentity: { email: sharedEmail } },
  });
  assert.equal(abB.grade.tier, 'A');
  assert.equal(abB.grade.customerStatus, 'abandoned');

  const paidB = await pipe.ingestOmsOrderPg(pools, {
    eventId: `ev_r6_paid_b_${tag}`,
    eventType: 'hq.order.upserted',
    order: { id: `oms_r6_b_${tag}`, storeId: 's0010', orderNumber: `R6B-${tag}`, orderStatus: 'paid', amount: '350.00', customerIdentity: { email: sharedEmail } },
  });
  assert.equal(paidB.autoConvertedAbandoned, 1, 'Store B paid order must auto-convert Store B abandoned checkout');
  assert.equal(paidB.grade.tier, 'S');

  // Supervisor Layer-1 Panorama sees 1 person, 2 workspaces, exact combined LTV = $1,230.00!
  await pools.withTenantTx({ role: 'supervisor', username: 'boss' }, async client => {
    const ltv = (await client.query(`
      SELECT COUNT(DISTINCT workspace_uid)::int AS ws_cnt,
             SUM(amount) FILTER (WHERE record_kind = 'order' AND order_status = 'paid')::numeric(12,2) AS total_ltv
      FROM v3_orders WHERE person_id = $1
    `, [resA.personId])).rows[0];
    assert.equal(ltv.ws_cnt, 2);
    assert.equal(ltv.total_ltv, '1230.00');
  });
  console.log('[R6.1 PASS] Concurrent cross-store dual-layer split, 0 PII/grade bleed, auto-abandoned conversion & $1,230 LTV verified!');
});

// =============================================================================
// SCENARIO 6.2: Banned OpenWA Account Hot-Swap to New Mock Container Slot (Zero Real OpenWA Traffic!)
// =============================================================================
test('Round 6.2: Banned OpenWA container hot-swap to new mock slot preserves immutable token, 100% history, monotonic seq & blocks retired channel', async () => {
  const adminActor = { username: 'admin', role: 'admin' };
  const tag = crypto.randomBytes(4).toString('hex');
  const slug = `swap_ws_${tag}`;
  const uname = `swap_u_${tag}`;

  const { user } = await auth.createUser({ username: uname, name: '换号测试员', role: 'agent', legacySite: slug, password: 'SwapPassword123!' });
  const { wsUid, initialToken } = await pools.withAdminTx(async client => {
    const w = await gov.ensureWorkspace(client, { slug, displayName: '换号测试空间', actor: adminActor });
    await gov.grantWorkspaceDirect(client, { username: uname, workspaceUid: w.workspace.workspace_uid, grantRole: 'owner', isPrimary: true, actor: adminActor });
    await client.query(
      `INSERT INTO v3_wa_accounts(workspace_uid, account_id, session_id, hook, slot, phone, status)
       VALUES ($1, 'a_old', 'banned-session-1', 'hook_old', '1', '14690001111', 'active')`,
      [w.workspace.workspace_uid]
    );
    return { wsUid: w.workspace.workspace_uid, initialToken: w.initialToken };
  });
  const agentUser = { ...user, allowedWorkspaces: [wsUid] };

  // Seed 5 historical incoming events on old account before ban
  for (let i = 1; i <= 5; i += 1) {
    const r = await pipe.ingestOpenwaWebhookPg(pools, {
      workspaceUid: wsUid,
      accountId: 'a_old',
      msgId: `old_msg_${tag}_${i}`,
      chatId: '17875550001@c.us',
      body: `Historical message #${i}`,
    });
    assert.equal(r.seq, i);
  }

  // Simulate old OpenWA account banned -> hot-swap to fresh container slot `a_new`!
  await pipe.retireAndSwapOpenwaChannelPg(pools, {
    workspaceUid: wsUid,
    oldAccountId: 'a_old',
    newAccountId: 'a_new',
    newSessionId: `fresh-slot-${tag}`,
    newSlot: 's2',
    newPhone: '14690002222',
    actor: adminActor,
  });

  // 1. Static token & workspace_uid remain 100% immutable!
  const rev = await pools.withTenantTx({ role: 'admin', username: 'admin' }, client =>
    gov.revealWorkspaceToken(client, { workspaceUid: wsUid, actor: adminActor })
  );
  assert.equal(rev.token, initialToken, 'static token MUST stay unchanged after OpenWA channel ban/swap');

  // 2. Sending on retired/banned `a_old` is hard-refused (409 account-retired) BEFORE hitting gateway!
  const callsBeforeBanned = mockOpenWaCalls.length;
  await assert.rejects(
    () => pipe.sendWaMessageMockPg(pools, {
      user: agentUser,
      workspaceUid: wsUid,
      accountId: 'a_old',
      toChatId: '17875550001@c.us',
      text: 'Should fail on banned account',
      requestId: `req_banned_${tag}`,
      mockGatewayUrl: mockOpenWaUrl,
    }),
    err => err.code === 'account-retired' && err.status === 409
  );
  assert.equal(mockOpenWaCalls.length, callsBeforeBanned, 'banned account must never even call gateway');

  // 3. Safety guard: non-loopback gateway URL is hard-blocked in sandbox!
  await assert.rejects(
    () => pipe.sendWaMessageMockPg(pools, {
      user: agentUser,
      workspaceUid: wsUid,
      accountId: 'a_new',
      toChatId: '17875550001@c.us',
      text: 'Must never hit non-loopback',
      requestId: `req_safety_${tag}`,
      mockGatewayUrl: 'http://wa-scrm-openwa-mango:3000',
    }),
    err => err.code === 'sandbox-safety-non-loopback-blocked'
  );

  // 4. Sending on fresh replacement container slot `a_new` succeeds, preserves monotonic seq=6, and idempotency works!
  const sent1 = await pipe.sendWaMessageMockPg(pools, {
    user: agentUser,
    workspaceUid: wsUid,
    accountId: 'a_new',
    toChatId: '17875550001@c.us',
    text: 'Hi! Continuing from our backup WhatsApp number.',
    requestId: `req_swap_ok_${tag}`,
    mockGatewayUrl: mockOpenWaUrl,
  });
  assert.equal(sent1.ok, true);
  assert.equal(sent1.seq, 6, 'seq MUST continue monotonically from 5 -> 6 with zero cursor jump');
  assert.equal(sent1.idempotentReplay, false);

  const sentReplay = await pipe.sendWaMessageMockPg(pools, {
    user: agentUser,
    workspaceUid: wsUid,
    accountId: 'a_new',
    toChatId: '17875550001@c.us',
    text: 'Hi! Continuing from our backup WhatsApp number.',
    requestId: `req_swap_ok_${tag}`,
    mockGatewayUrl: mockOpenWaUrl,
  });
  assert.equal(sentReplay.idempotentReplay, true);
  assert.equal(sentReplay.messageId, sent1.messageId);

  // 4b. Simultaneous in-flight race with IDENTICAL requestId -> strictly 1 gateway send, 0 duplicate messages!
  const callsBeforeRace = mockOpenWaCalls.length;
  const raceReqId = `req_inflight_race_${tag}`;
  const raceAttempts = await Promise.allSettled(
    Array.from({ length: 5 }, () =>
      pipe.sendWaMessageMockPg(pools, {
        user: agentUser,
        workspaceUid: wsUid,
        accountId: 'a_new',
        toChatId: '17875550001@c.us',
        text: 'Single-flight race test',
        requestId: raceReqId,
        mockGatewayUrl: mockOpenWaUrl,
      })
    )
  );
  const raceFulfilled = raceAttempts.filter(r => r.status === 'fulfilled');
  const raceInFlightBlocked = raceAttempts.filter(r => r.status === 'rejected' && r.reason?.code === 'request-in-flight');
  assert.ok(raceFulfilled.length >= 1, 'at least 1 caller must succeed');
  assert.equal(mockOpenWaCalls.length - callsBeforeRace, 1, 'CRITICAL: simultaneous identical requestId MUST hit OpenWA gateway EXACTLY ONCE!');
  assert.equal(raceFulfilled.length + raceInFlightBlocked.length, 5);

  // 5. Stale duplicate webhook arriving from dying old container is cleanly ignored!
  const staleDup = await pipe.ingestOpenwaWebhookPg(pools, {
    workspaceUid: wsUid,
    accountId: 'a_old',
    msgId: `old_msg_${tag}_5`,
    chatId: '17875550001@c.us',
    body: 'Late redelivery of #5',
  });
  assert.equal(staleDup.duplicate, true);

  // 6. All 7 events (5 old + 2 new unique sends) are cleanly readable together under the workspace!
  const totalEv = await pools.withTenantTx({ role: 'agent', username: uname, allowedWorkspaces: [wsUid] }, async client =>
    Number((await client.query(`SELECT COUNT(*)::int AS c FROM v3_wa_events`)).rows[0].c)
  );
  assert.equal(totalEv, 7);
  console.log('[R6.2 PASS] Banned OpenWA hot-swap verified on loopback mock: 100% history kept, token immutable, monotonic seq=6, banned slot blocked!');
});

// =============================================================================
// SCENARIO 6.3: Dual Co-Inheriting Agents Concurrent WA + Email Burst + Unsubscribe Lock + Mid-Burst Revoke!
// =============================================================================
test('Round 6.3: Two co-inheriting agents concurrently send WA + Email on same legacy workspace, unsubscribe hard-lock & mid-burst revocation', async () => {
  const adminActor = { username: 'admin', role: 'admin' };
  const tag = crypto.randomBytes(4).toString('hex');

  // Create legacy workspace + 2 co-inheriting agents (each with their own primary workspace + shared legacy inheritance!)
  const legSlug = `legacy_${tag}`;
  const u1Name = `co1_${tag}`;
  const u2Name = `co2_${tag}`;
  const { user: u1 } = await auth.createUser({ username: u1Name, name: '协作新人1', role: 'agent', legacySite: u1Name, password: 'CoPassword123!' });
  const { user: u2 } = await auth.createUser({ username: u2Name, name: '协作新人2', role: 'agent', legacySite: u2Name, password: 'CoPassword123!' });

  const { wsLegacy, ws1, ws2, threadId, custEmail } = await pools.withAdminTx(async client => {
    const leg = await gov.ensureWorkspace(client, { slug: legSlug, displayName: '老主理人空间', actor: adminActor });
    const w1 = await gov.ensureWorkspace(client, { slug: u1Name, displayName: '协作1自建空间', actor: adminActor });
    const w2 = await gov.ensureWorkspace(client, { slug: u2Name, displayName: '协作2自建空间', actor: adminActor });
    await gov.grantWorkspaceDirect(client, { username: u1Name, workspaceUid: w1.workspace.workspace_uid, isPrimary: true, actor: adminActor });
    await gov.grantWorkspaceDirect(client, { username: u2Name, workspaceUid: w2.workspace.workspace_uid, isPrimary: true, actor: adminActor });
    await gov.inheritWorkspaceByToken(client, { username: u1Name, rawToken: leg.initialToken, actor: adminActor, reason: 'dual_coverage_1' });
    await gov.inheritWorkspaceByToken(client, { username: u2Name, rawToken: leg.initialToken, actor: adminActor, reason: 'dual_coverage_2' });

    const wLegUid = leg.workspace.workspace_uid;
    await client.query(
      `INSERT INTO v3_wa_accounts(workspace_uid, account_id, session_id, hook, slot, phone, status)
       VALUES ($1, 'a_leg', $2, 'hook_leg', '1', '15556667777', 'active')`,
      [wLegUid, `leg-sess-${tag}`]
    );
    const pid = `per_co_${tag}`;
    const scid = scopedCustomerIdFor(wLegUid, pid);
    const em = `buyer_${tag}@example.com`;
    const thId = `eth_co_${tag}`;
    await client.query(`INSERT INTO v3_persons(person_id, canonical_name, emails_json) VALUES ($1, 'Shared Buyer', $2::jsonb)`, [pid, JSON.stringify([em])]);
    await client.query(`INSERT INTO v3_scoped_customers(scoped_customer_id, workspace_uid, person_id, name, primary_email, tier) VALUES ($1, $2, $3, 'Shared Buyer', $4, 'A')`, [scid, wLegUid, pid, em]);
    await client.query(
      `INSERT INTO v3_email_threads(id, workspace_uid, scoped_customer_id, customer_email, store_id, store_domain, subject, subject_norm, last_message_at, message_count, awaiting_reply)
       VALUES ($1, $2, $3, $4, 's0010', 'dalhoben.com', 'Order Inquiry', 'order inquiry', NOW(), 1, TRUE)`,
      [thId, wLegUid, scid, em]
    );
    return { wsLegacy: wLegUid, ws1: w1.workspace.workspace_uid, ws2: w2.workspace.workspace_uid, threadId: thId, custEmail: em };
  });

  const agent1 = { ...u1, allowedWorkspaces: [ws1, wsLegacy] };
  const agent2 = { ...u2, allowedWorkspaces: [ws2, wsLegacy] };

  // 1. Both co-inheriting agents fire 12 concurrent WA sends (6 each) + 6 concurrent Email replies (3 each) on wsLegacy AT ONCE!
  const waBurst = [];
  for (let i = 0; i < 6; i += 1) {
    waBurst.push(pipe.sendWaMessageMockPg(pools, {
      user: agent1, workspaceUid: wsLegacy, accountId: 'a_leg', toChatId: '17875558888@c.us',
      text: `Agent1 WA #${i}`, requestId: `r6_co1_wa_${tag}_${i}`, mockGatewayUrl: mockOpenWaUrl,
    }));
    waBurst.push(pipe.sendWaMessageMockPg(pools, {
      user: agent2, workspaceUid: wsLegacy, accountId: 'a_leg', toChatId: '17875558888@c.us',
      text: `Agent2 WA #${i}`, requestId: `r6_co2_wa_${tag}_${i}`, mockGatewayUrl: mockOpenWaUrl,
    }));
  }
  const emBurst = [];
  for (let i = 0; i < 3; i += 1) {
    emBurst.push(pipe.sendScopedEmailMockPg(pools, { user: agent1, workspaceUid: wsLegacy, threadId, text: `Agent1 Email #${i}`, mockEmailUrl }));
    emBurst.push(pipe.sendScopedEmailMockPg(pools, { user: agent2, workspaceUid: wsLegacy, threadId, text: `Agent2 Email #${i}`, mockEmailUrl }));
  }

  const [waRes, emRes] = await Promise.all([Promise.all(waBurst), Promise.all(emBurst)]);
  assert.equal(waRes.length, 12);
  assert.equal(emRes.length, 6);
  // All 12 WA events must have 12 distinct contiguous seq numbers (1..12), 0 gaps, 0 overwrites!
  const seqs = waRes.map(r => r.seq).sort((a, b) => a - b);
  assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], '12 concurrent WA sends must produce exact contiguous seq 1..12');

  // Verify email thread message_count incremented atomically from 1 -> 7 with exact sender_user attribution!
  const thState = await pools.withAdminTx(async client => {
    const th = (await client.query(`SELECT message_count, awaiting_reply FROM v3_email_threads WHERE id = $1`, [threadId])).rows[0];
    const bySender = (await client.query(`SELECT sender_user, COUNT(*)::int AS c FROM v3_email_messages WHERE thread_id = $1 GROUP BY sender_user ORDER BY sender_user`, [threadId])).rows;
    return { th, bySender };
  });
  assert.equal(thState.th.message_count, 7);
  assert.equal(thState.th.awaiting_reply, false);
  assert.deepEqual(thState.bySender, [{ sender_user: u1Name, c: 3 }, { sender_user: u2Name, c: 3 }]);

  // 2. Customer hits one-click unsubscribe -> BOTH agents are immediately hard-locked (422 email-unsubscribed)!
  await pools.adminPool.query(
    `INSERT INTO v3_email_suppressions(email, store_id, reason, source) VALUES ($1, 's0010', 'one_click_unsubscribe', 'rfc8058') ON CONFLICT DO NOTHING`,
    [custEmail]
  );
  await assert.rejects(
    () => pipe.sendScopedEmailMockPg(pools, { user: agent2, workspaceUid: wsLegacy, threadId, text: 'Should be blocked by unsubscribe', mockEmailUrl }),
    err => err.code === 'email-unsubscribed' && err.status === 422
  );

  // 3. Mid-flight revocation of agent1 -> agent1 immediately blocked (403), while agent2 continues sending WA smoothly!
  await pools.withAdminTx(client => gov.revokeWorkspaceGrant(client, { username: u1Name, workspaceUid: wsLegacy, actor: adminActor, reason: 'mid_burst_revoke' }));
  const agent1FreshScope = await pools.withAdminTx(client => gov.resolveUserWorkspaces(client, u1));
  const agent2FreshScope = await pools.withAdminTx(client => gov.resolveUserWorkspaces(client, u2));
  assert.deepEqual(agent1FreshScope, [ws1]);
  assert.deepEqual(agent2FreshScope, [ws2, wsLegacy]);

  await assert.rejects(
    () => pipe.sendWaMessageMockPg(pools, {
      user: { ...u1, allowedWorkspaces: agent1FreshScope },
      workspaceUid: wsLegacy,
      accountId: 'a_leg',
      toChatId: '17875558888@c.us',
      text: 'Revoked agent must be blocked!',
      requestId: `r6_revoked_${tag}`,
      mockGatewayUrl: mockOpenWaUrl,
    }),
    err => err.code === 'forbidden' && err.status === 403
  );

  const afterRevokeCo2 = await pipe.sendWaMessageMockPg(pools, {
    user: { ...u2, allowedWorkspaces: agent2FreshScope },
    workspaceUid: wsLegacy,
    accountId: 'a_leg',
    toChatId: '17875558888@c.us',
    text: 'Agent2 keeps working uninterrupted!',
    requestId: `r6_co2_cont_${tag}`,
    mockGatewayUrl: mockOpenWaUrl,
  });
  assert.equal(afterRevokeCo2.seq, 13);
  console.log('[R6.3 PASS] Dual co-inheriting 18-op concurrent WA+Email burst, RFC 8058 unsubscribe lock & mid-burst revocation verified!');
});

// =============================================================================
// SCENARIO 6.4: Stale Unrefreshed Masked Browser Tab PUT Write-Back Guard in PG16
// =============================================================================
test('Round 6.4: Unrefreshed masked browser tab saving placeholders MUST NOT corrupt plaintext customer/message/mentionedIds in PG16', async () => {
  const tag = crypto.randomBytes(4).toString('hex');
  const wsMango = (await pools.adminPool.query(`SELECT workspace_uid FROM v3_workspaces WHERE slug = 'mango'`)).rows[0].workspace_uid;
  const mangoUser = { username: 'mango', role: 'agent', allowedWorkspaces: [wsMango] };

  // Seed a clean plaintext customer & group mention message in mango's PG workspace doc
  const snap0 = await pools.withTenantTx({ role: 'agent', username: 'mango', allowedWorkspaces: [wsMango] }, client => readWorkspaceDoc(client, wsMango));
  const cid = `c_pii_r6_${tag}`;
  const realCust = {
    id: cid,
    name: 'Carlos Mendoza',
    phone: '+17875559999',
    email: 'carlos.vip@gmail.com',
    waChat: '17875559999@c.us',
    preview: 'Call me at +1 787-555-9999',
    notes: 'Initial note',
  };
  const realMsgs = [
    {
      id: `m_r6_${tag}`,
      side: 'in',
      text: '@14355677812 Call +1 787-555-9999 please',
      mentionedIds: ['14355677812@c.us'],
    },
  ];
  const w1 = await pipe.writeWorkspaceDocPiiSafePg(pools, {
    user: mangoUser,
    workspaceUid: wsMango,
    baseVersion: snap0.version,
    set: { [`customers/${cid}`]: realCust, [`messages/${cid}`]: realMsgs },
    saveId: `r6_seed_${tag}`,
  });

  // Simulate an UNREFRESHED masked browser tab writing back masked placeholders + a legitimate note edit + starred=true!
  const w2 = await pipe.writeWorkspaceDocPiiSafePg(pools, {
    user: mangoUser,
    workspaceUid: wsMango,
    baseVersion: w1.version,
    set: {
      [`customers/${cid}`]: {
        ...realCust,
        name: '客户 · 尾号 9999',
        phone: '+1 ***-***-9999',
        email: 'c***p@g***.com',
        waChat: 'wac_0123456789abcdef01234567',
        preview: 'Call me at [已脱敏号码 ***9999]',
        notes: 'VIP prefers morning FedEx delivery',
      },
      [`messages/${cid}`]: [
        {
          id: `m_r6_${tag}`,
          side: 'in',
          text: '@[已脱敏号码 ***7812] Call [已脱敏号码 ***9999] please',
          mentionedIds: ['wac_fedcba9876543210fedcba98'],
          starred: true,
        },
      ],
    },
    saveId: `r6_stale_${tag}`,
  });
  assert.equal(w2.version, w1.version + 1);

  // Verify PostgreSQL retained 100% of real plaintext PII while applying legitimate edits!
  const stored = await pools.withTenantTx({ role: 'agent', username: 'mango', allowedWorkspaces: [wsMango] }, client => readWorkspaceDoc(client, wsMango, ['customers', 'messages']));
  const savedCust = stored.data.customers.find(c => c.id === cid);
  const savedMsg = stored.data.messages[cid][0];
  assert.equal(savedCust.name, 'Carlos Mendoza');
  assert.equal(savedCust.phone, '+17875559999');
  assert.equal(savedCust.email, 'carlos.vip@gmail.com');
  assert.equal(savedCust.waChat, '17875559999@c.us');
  assert.equal(savedCust.notes, 'VIP prefers morning FedEx delivery', 'legitimate note update MUST persist');
  assert.equal(savedMsg.text, '@14355677812 Call +1 787-555-9999 please');
  assert.deepEqual(savedMsg.mentionedIds, ['14355677812@c.us']);
  assert.equal(savedMsg.starred, true, 'legitimate starred flag MUST persist');
  console.log('[R6.4 PASS] Unrefreshed masked tab write-back preserved 100% plaintext PII + applied legitimate edits in PG16!');
});
