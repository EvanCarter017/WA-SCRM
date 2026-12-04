// Comprehensive automated test suite for WA-SCRM V2 foundation:
// - Unified crm.db atomic identity idempotency & placeholder 12-attribute/order tables
// - Two-layer attributes (global tier/teamTags preserved across ownership transfer; per-user chatGroups/privateTags isolated)
// - WhatsApp pool sticky routing, warming protection, lijun 0-quota safeguard, cold-outreach rate guard vs warm replies
// - Human-confirmed dead-slot retirement -> public rescue pool (P0/P1/P2) & gap-window blackbox 0-message-loss ingest
// - Offline read-only V1 -> V2 migration dry-run, collision merging, reconciliation checks, and re-run idempotency
// - V2 HTTP API, /tech zero-PII hard isolation, and HMAC-SHA256 /api/hub/events placeholder/live verification
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { openCrmStore } = require('./crm-v2-store.cjs');
const { createCrmRouter } = require('./crm-v2-router.cjs');
const { createCrmBridge } = require('./crm-v2-bridge.cjs');
const { migrateV1ToV2 } = require('./crm-v2-migrate.cjs');
const { createCrmV2Api } = require('./crm-v2-api.cjs');
const { DatabaseSync } = require('node:sqlite');
const { openAuth } = require('./site-auth.cjs');
const { openData } = require('./site-data.cjs');
const siteApi = require('./site-api.cjs');

function tmpDir(prefix = 'wa-scrm-v2-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

test('V2 store: atomic cuid identity idempotency, tier preservation, and out-of-order order guard', () => {
  let clock = Date.parse('2026-12-04T02:00:00.000Z');
  const store = openCrmStore(':memory:', { now: () => clock });
  try {
    const first = store.upsertCustomer({
      name: 'Joshua Warden',
      phone: '+1 (303) 944-4124',
      ownerUserId: 'mango',
      tier: 'S',
      teamTags: ['pub_vip'],
      birthday: '1991-05-12',
    });
    assert.equal(first.created, true);
    assert.match(first.cuid, /^cuid_/);

    // Different phone format + JID format must merge into exact same cuid and NEVER downgrade S tier
    const second = store.upsertCustomer({
      name: 'Josh W.',
      phone: '13039444124@c.us',
      email: 'JOSH@Example.COM',
      tier: 'B',
      teamTags: ['pub_repeat'],
    });
    assert.equal(second.created, false);
    assert.equal(second.cuid, first.cuid);
    assert.equal(second.customer.tier, 'S');
    assert.equal(second.customer.primaryEmail, 'josh@example.com');
    assert.deepEqual(second.customer.teamTags.sort(), ['pub_repeat', 'pub_vip']);
    assert.equal(second.customer.birthday, '1991-05-12');

    // Storefront 12-attribute profile + out-of-order order protection
    const prof = store.upsertStoreProfile(first.cuid, 'vialcove.com', {
      mediaBuyer: 'mb_alex',
      cartItems: [{ sku: 'VC-01', qty: 2 }],
      viewedProducts: [{ sku: 'VC-02', views: 4 }],
    });
    assert.equal(prof.mediaBuyer, 'mb_alex');
    assert.equal(prof.cartItems.length, 1);

    const o1 = store.upsertOrder({
      cuid: first.cuid,
      storeDomain: 'vialcove.com',
      externalOrderId: 'ext-1001',
      orderNumber: '#VC1001',
      orderStatus: 'paid',
      fulfillmentStatus: 'in_transit',
      amount: '189.00',
      sourceUpdatedAt: '2026-12-04T02:10:00.000Z',
    });
    assert.equal(o1.ignoredStale, false);
    const oStale = store.upsertOrder({
      cuid: first.cuid,
      storeDomain: 'vialcove.com',
      externalOrderId: 'ext-1001',
      orderStatus: 'pending',
      fulfillmentStatus: 'unfulfilled',
      sourceUpdatedAt: '2026-12-04T02:05:00.000Z',
    });
    assert.equal(oStale.ignoredStale, true);
    assert.equal(oStale.order.orderStatus, 'paid');
    assert.equal(oStale.order.fulfillmentStatus, 'in_transit');
  } finally {
    store.close();
  }
});

test('V2 two-layer attributes: ownership transfer preserves S-tier & teamTags while isolating per-agent chatGroups/privateTags', () => {
  const store = openCrmStore(':memory:');
  const router = createCrmRouter(store);
  try {
    const { cuid } = store.upsertCustomer({
      name: 'VIP Client',
      phone: '+15125550199',
      ownerUserId: 'agent_a',
      tier: 'S',
      teamTags: ['pub_vip', 'pub_wholesale'],
      notes: 'Prefers real warehouse photos',
    });
    // Layer 2: Agent A's personal chatGroups & private tags
    store.setUserCustomerPrefs('agent_a', cuid, {
      chatGroups: ['a_grp_urgent'],
      privateTags: ['a_priv_q4'],
      pinned: true,
      draftText: 'follow up friday',
    });

    // Transfer ownership from Agent A -> Agent B
    const transferred = router.transferOwnership({ cuid, fromUserId: 'agent_a', toUserId: 'agent_b', keepPreviousAsCollaborator: false });
    assert.equal(transferred.ownerUserId, 'agent_b');
    // Layer 1 truth stays 100% intact for Agent B (never archived!)
    assert.equal(transferred.tier, 'S');
    assert.deepEqual(transferred.teamTags.sort(), ['pub_vip', 'pub_wholesale']);
    assert.equal(transferred.notes, 'Prefers real warehouse photos');

    // ACL check: Agent A no longer sees customer; Agent B does
    assert.equal(router.canUserAccessCustomer({ username: 'agent_a', role: 'agent' }, cuid, 'view'), false);
    assert.equal(router.canUserAccessCustomer({ username: 'agent_b', role: 'agent' }, cuid, 'view'), true);

    // Layer 2 isolation: Agent B does NOT get polluted by Agent A's personal chatGroups/privateTags
    const prefsB = store.getUserCustomerPrefs('agent_b', cuid);
    assert.deepEqual(prefsB.chatGroups, []);
    assert.deepEqual(prefsB.privateTags, []);
    assert.equal(prefsB.pinned, false);

    // Agent B sets their own Layer 2 prefs
    store.setUserCustomerPrefs('agent_b', cuid, { chatGroups: ['b_grp_vip'], pinned: true });

    // If transferred back to Agent A later, Agent A's original private prefs are still archived & intact!
    router.transferOwnership({ cuid, fromUserId: 'agent_b', toUserId: 'agent_a' });
    const prefsA = store.getUserCustomerPrefs('agent_a', cuid);
    assert.deepEqual(prefsA.chatGroups, ['a_grp_urgent']);
    assert.deepEqual(prefsA.privateTags, ['a_priv_q4']);
    assert.equal(prefsA.pinned, true);
  } finally {
    store.close();
  }
});

test('V2 WA pool router: protects warming/lijun slots, enforces cold-outreach caps, never limits warm sticky replies', () => {
  const clock = Date.parse('2026-12-04T03:00:00.000Z');
  const store = openCrmStore(':memory:', { now: () => clock });
  const router = createCrmRouter(store);
  try {
    router.registerSlot({ slotId: 'digua', poolTag: 'default', lifecycleStage: 'active', connectionState: 'online', hourlyColdLimit: 2, dailyColdLimit: 2 });
    router.registerSlot({ slotId: 'mango', poolTag: 'default', lifecycleStage: 'active', connectionState: 'online', hourlyColdLimit: 2, dailyColdLimit: 2 });
    router.registerSlot({ slotId: 'lijun', poolTag: 'default', lifecycleStage: 'warming', connectionState: 'offline', hourlyColdLimit: 0, dailyColdLimit: 0 });
    router.registerSlot({ slotId: 'slot-new', poolTag: 'default', lifecycleStage: 'warming', connectionState: 'online', hourlyColdLimit: 1, dailyColdLimit: 2 });

    // Cold outreach must prefer active mature slots (digua / mango) over warming slot-new, and NEVER pick lijun
    const c1 = store.upsertCustomer({ name: 'C1', phone: '+14155550101', ownerUserId: 'digua' }).cuid;
    const res1 = router.resolveOutboundRoute(c1);
    assert.equal(res1.ok, true);
    assert.equal(res1.isColdOutreach, true);
    assert.ok(['digua', 'mango'].includes(res1.slot.slotId));
    router.lockRoute({ cuid: c1, slotId: res1.slot.slotId, consumeColdQuota: true });

    // Exhaust digua & mango cold quotas (2 each = 4 total)
    const firstSlot = res1.slot.slotId;
    const otherActive = firstSlot === 'digua' ? 'mango' : 'digua';
    const c2 = store.upsertCustomer({ name: 'C2', phone: '+14155550102', ownerUserId: 'digua' }).cuid;
    const res2 = router.resolveOutboundRoute(c2);
    assert.equal(res2.slot.slotId, otherActive); // Load-balanced to least-loaded mature slot!
    router.lockRoute({ cuid: c2, slotId: res2.slot.slotId, consumeColdQuota: true });

    const c3 = store.upsertCustomer({ name: 'C3', phone: '+14155550103', ownerUserId: 'digua' }).cuid;
    router.lockRoute({ cuid: c3, slotId: firstSlot, consumeColdQuota: true });
    const c4 = store.upsertCustomer({ name: 'C4', phone: '+14155550104', ownerUserId: 'digua' }).cuid;
    router.lockRoute({ cuid: c4, slotId: otherActive, consumeColdQuota: true });

    // Exceeding mature slot cap directly throws cold-outreach-quota-exceeded
    const c5 = store.upsertCustomer({ name: 'C5', phone: '+14155550105', ownerUserId: 'digua' }).cuid;
    assert.throws(() => router.lockRoute({ cuid: c5, slotId: firstSlot, consumeColdQuota: true }), err => err.code === 'cold-outreach-quota-exceeded');

    // Warm reply on already-locked c1 MUST still succeed via sticky route even though firstSlot's cold quota is 0!
    const warmReply = router.resolveOutboundRoute(c1);
    assert.equal(warmReply.ok, true);
    assert.equal(warmReply.mode, 'sticky');
    assert.equal(warmReply.isColdOutreach, false);
    assert.equal(warmReply.slot.slotId, firstSlot);

    // When mature slots are saturated and allowWarmingFallback=false -> blocked (protects warming slot!)
    const blockedNoWarm = router.resolveOutboundRoute(c5, { allowWarmingFallback: false });
    assert.equal(blockedNoWarm.ok, false);
    assert.equal(blockedNoWarm.reason, 'no-available-slot-in-pool');

    // When allowWarmingFallback=true -> picks online warming slot-new (NEVER lijun!)
    const fallbackWarm = router.resolveOutboundRoute(c5, { allowWarmingFallback: true });
    assert.equal(fallbackWarm.ok, true);
    assert.equal(fallbackWarm.slot.slotId, 'slot-new');

    // Temporary offline detection NEVER releases c1 or jumps to another slot!
    router.reportSlotConnectionState(firstSlot, 'offline', { detail: 'chromium_restart' });
    const stuck = router.resolveOutboundRoute(c1);
    assert.equal(stuck.ok, false);
    assert.equal(stuck.mode, 'sticky_blocked');
    assert.equal(stuck.reason, 'slot-offline');
    assert.equal(store.getCustomer(c1).ownerUserId, 'digua');
    assert.equal(store.getCustomer(c1).poolStatus, 'assigned');
  } finally {
    store.close();
  }
});

test('V2 human-confirmed slot retirement -> public rescue pool & gap-window blackbox 0-message-loss', () => {
  const clock = Date.parse('2026-12-04T04:00:00.000Z');
  const store = openCrmStore(':memory:', { now: () => clock });
  const router = createCrmRouter(store);
  try {
    router.registerSlot({ slotId: 'mango', poolTag: 'default', lifecycleStage: 'active', connectionState: 'online' });
    router.registerSlot({ slotId: 'slot-new', poolTag: 'default', lifecycleStage: 'warming', connectionState: 'online', hourlyColdLimit: 2, dailyColdLimit: 5 });

    // P0 recent customer (2 days ago, S-tier) + P2 dormant customer (60 days ago)
    const p0Cuid = store.upsertCustomer({
      name: 'Active VIP',
      phone: '+13035550111',
      ownerUserId: 'mango',
      tier: 'S',
      lastActivityAt: '2026-12-02T04:00:00.000Z',
    }).cuid;
    const p2Cuid = store.upsertCustomer({
      name: 'Dormant Lead',
      phone: '+13035550222',
      ownerUserId: 'mango',
      lastActivityAt: '2026-10-01T04:00:00.000Z',
    }).cuid;
    router.lockRoute({ cuid: p0Cuid, slotId: 'mango', phoneE164: '+13035550111', targetJid: '13035550111@c.us' });
    router.lockRoute({ cuid: p2Cuid, slotId: 'mango', phoneE164: '+13035550222', targetJid: '13035550222@c.us' });

    // Preview shows exact zero-PII P0/P2 breakdown
    const preview = router.previewSlotRetirement('mango');
    assert.equal(preview.totalAffectedCustomers, 2);
    assert.equal(preview.breakdown.P0, 1);
    assert.equal(preview.breakdown.P2, 1);

    // Admin manually confirms retirement -> release_to_pool
    const retired = router.retireSlot({ slotId: 'mango', actorUserId: 'admin', reason: 'permanent_ban', mode: 'release_to_pool' });
    assert.equal(retired.affectedCustomers, 2);

    const p0After = store.getCustomer(p0Cuid);
    assert.equal(p0After.ownerUserId, null);
    assert.equal(p0After.previousOwnerUserId, 'mango');
    assert.equal(p0After.poolStatus, 'rescue_pool');
    assert.equal(p0After.rescuePriority, 'P0');
    assert.equal(p0After.tier, 'S'); // Global S-tier preserved!

    // GAP-WINDOW BLACKBOX 1: Old dead slot unexpectedly delivers buffered message -> STILL captured on p0Cuid!
    const revivedMsg = router.ingestInboundWhatsApp({
      slotId: 'mango',
      phone: '+13035550111',
      jid: '13035550111@c.us',
      externalMsgId: 'wa_revived_1',
      bodyText: 'Are you still there?',
    });
    assert.equal(revivedMsg.cuid, p0Cuid);
    assert.equal(revivedMsg.customer.hasUrgentPoolActivity, true);
    const supAlerts = store.listNotifications('admin', { includeSupervisorBroadcast: true });
    assert.ok(supAlerts.some(n => n.kind === 'gap_window_inbound' && n.cuid === p0Cuid));
    const prevOwnerAlerts = store.listNotifications('mango');
    assert.ok(prevOwnerAlerts.some(n => n.kind === 'gap_window_inbound' && n.cuid === p0Cuid));

    // GAP-WINDOW BLACKBOX 2: Customer clicks new storefront WA button on warming slot-new using @lid!
    // Must match EXISTING p0Cuid, bind @lid alias, lock slot-new at 0 cold-quota cost, and transition old route -> migrated_out!
    const inboundNew = router.ingestInboundWhatsApp({
      slotId: 'slot-new',
      phone: '+13035550111',
      jid: '268123456789@lid',
      lid: '268123456789@lid',
      externalMsgId: 'wa_new_1',
      bodyText: 'Hi from website button',
    });
    assert.equal(inboundNew.cuid, p0Cuid);
    assert.equal(inboundNew.createdCustomer, false);
    const slotNew = router.listSlots().find(s => s.slotId === 'slot-new');
    assert.equal(slotNew.coldDayUsed, 0); // Inbound NEVER consumes cold quota!
    const routes = router.getAllRoutes(p0Cuid);
    assert.ok(routes.some(r => r.slotId === 'slot-new' && r.status === 'active'));
    assert.ok(routes.some(r => r.slotId === 'mango' && r.status === 'migrated_out'));

    // Subsequent @lid-only message (without phone!) on slot-new resolves cleanly back to p0Cuid (zero split!)
    const lidOnly = router.ingestInboundWhatsApp({
      slotId: 'slot-new',
      jid: '268123456789@lid',
      externalMsgId: 'wa_new_2',
      bodyText: 'Second lid-only message',
    });
    assert.equal(lidOnly.cuid, p0Cuid);
    assert.equal(store.listMessages(p0Cuid).length, 3);

    // Agent claims from rescue pool -> urgent badge cleared, full 3-message history + S-tier inherited!
    const claimed = router.claimCustomer({ cuid: p0Cuid, userId: 'digua' });
    assert.equal(claimed.ownerUserId, 'digua');
    assert.equal(claimed.poolStatus, 'assigned');
    assert.equal(claimed.hasUrgentPoolActivity, false);
    assert.equal(claimed.tier, 'S');
  } finally {
    store.close();
  }
});

test('V1 -> V2 migration: read-only dry-run, cross-site collision merge, lijun protection, and re-run idempotency', async () => {
  const dir = tmpDir('wa-scrm-mig-');
  try {
    // Seed realistic V1 auth.db + site-master.db + 3 sub-site DBs (mango, guanghui, lijun)
    const auth = openAuth(path.join(dir, 'auth.db'));
    await auth.createUser({ username: 'mango', name: 'Mango', role: 'agent', site: 'mango', password: 'Password123!', mustChange: false });
    await auth.createUser({ username: 'guanghui', name: 'Guanghui', role: 'agent', site: 'guanghui', password: 'Password123!', mustChange: false });
    await auth.createUser({ username: 'lijun', name: 'Lijun', role: 'agent', site: 'lijun', password: 'Password123!', mustChange: false });
    auth.close();

    const masterDb = openData(path.join(dir, 'site-master.db'));
    masterDb.write({
      baseVersion: 0,
      by: 'admin',
      set: {
        sharedTagGroups: [{ id: 'pub_g1', name: '公司标准', tags: [{ id: 'pub_vip', name: 'VIP', color: 'gold' }] }],
      },
    });
    masterDb.close();

    // mango has colliding customer (+13039444124, created earlier, S-tier, private chatGroup) + pure @lid customer
    const mangoDb = openData(path.join(dir, 'site-mango.db'));
    mangoDb.write({
      baseVersion: 0,
      by: 'mango',
      set: {
        chatGroups: [{ id: 'mg1', name: 'Mango重点', color: 'crimson' }],
        tags: [{ id: 'm_priv1', group: 'mg_priv', name: 'Mango私签', color: 'slate' }],
        tagGroups: [{ id: 'mg_priv', name: '私人组', scope: 'private' }],
        customers: [
          { id: 'c1', name: 'Joshua Warden', phone: '+1 (303) 944-4124', tier: 'S', tags: ['pub_vip', 'm_priv1'], groups: ['mg1'], createdAt: '2026-11-01T10:00:00.000Z', orders: [{ id: 'o1', number: '#1001', status: '已发货' }] },
          { id: 'c2', name: 'Lid Only', phone: '', waLid: '268999111222@lid', createdAt: '2026-11-05T10:00:00.000Z' },
        ],
        messages: {
          c1: [{ id: 'm1', side: 'in', text: 'Hello Mango', at: Date.parse('2026-11-01T10:01:00.000Z') }],
          c2: [{ id: 'm2', side: 'in', text: 'Lid msg', at: Date.parse('2026-11-05T10:01:00.000Z') }],
        },
        tasks: [{ id: 't1', customer: 'c1', due: '2026-12-10', note: 'Follow up quote', done: false }],
        activities: {
          c1: [{ text: '标记为 S 级大客户', by: 'mango', time: '11-01 10:02', createdAt: '2026-11-01T10:02:00.000Z' }],
        },
        ai: { repName: 'Sophia' },
      },
    });
    mangoDb.close();

    // Seed empty unlinked site 'digua' + multi-account wa-guanghui.db (acc1 disconnected, acc2 ready -> online!)
    const diguaDb = openData(path.join(dir, 'site-digua.db'));
    diguaDb.write({ baseVersion: 0, by: 'digua', set: { customers: [] } });
    diguaDb.close();
    const waGh = new DatabaseSync(path.join(dir, 'wa-guanghui.db'));
    waGh.exec(`
      CREATE TABLE account (id TEXT PRIMARY KEY, session TEXT NOT NULL UNIQUE, hook TEXT NOT NULL, at TEXT NOT NULL);
      CREATE TABLE event (seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, account TEXT NOT NULL, name TEXT NOT NULL, at TEXT NOT NULL, body TEXT NOT NULL);
      INSERT INTO account VALUES ('a1', 'sess-1', 'h1', '2026-11-01T00:00:00Z'), ('a2', 'sess-2', 'h2', '2026-11-02T00:00:00Z');
      INSERT INTO event (key, account, name, at, body) VALUES
        ('k1', 'a1', 'session.status', '2026-11-01T01:00:00Z', '{"status":"disconnected"}'),
        ('k2', 'a2', 'session.status', '2026-11-02T01:00:00Z', '{"status":"ready"}');
    `);
    waGh.close();

    // guanghui has SAME colliding phone (+13039444124, created later, unrated tier, own private chatGroup)
    const ghDb = openData(path.join(dir, 'site-guanghui.db'));
    ghDb.write({
      baseVersion: 0,
      by: 'guanghui',
      set: {
        chatGroups: [{ id: 'gg1', name: 'Guanghui分组', color: 'blue' }],
        customers: [
          { id: 'c9', name: 'Joshua Duplicate', phone: '13039444124', tier: '', tags: [], groups: ['gg1'], createdAt: '2026-11-10T10:00:00.000Z' },
        ],
        messages: {
          c9: [{ id: 'gm1', side: 'in', text: 'Hello Guanghui', at: Date.parse('2026-11-10T10:05:00.000Z') }],
        },
      },
    });
    ghDb.close();

    // lijun has 1 customer while lijun WA slot is in risk-control warming/offline
    const ljDb = openData(path.join(dir, 'site-lijun.db'));
    ljDb.write({
      baseVersion: 0,
      by: 'lijun',
      set: {
        customers: [{ id: 'lc1', name: 'Lijun Lead', phone: '+12125550188', tier: 'A', createdAt: '2026-11-03T10:00:00.000Z' }],
        messages: { lc1: [{ id: 'lm1', side: 'in', text: 'Hi Lijun', at: Date.parse('2026-11-03T10:02:00.000Z') }] },
      },
    });
    ljDb.close();

    // 1) Dry-run leaves NO crm.db behind and passes all reconciliation checks
    const dry = migrateV1ToV2({ sourceDir: dir, dryRun: true });
    assert.equal(fs.existsSync(path.join(dir, 'crm.db')), false);
    assert.equal(dry.totals.rawCustomersSum, 4);
    assert.equal(dry.totals.uniqueCuids, 3); // 4 raw -> 3 unique (1 cross-site collision merged!)
    assert.equal(dry.totals.crossSiteCollisionsMerged, 1);
    assert.equal(dry.noPhoneCustomers.count, 1);
    assert.equal(dry.checks.zeroCustomerDrop, true);
    assert.equal(dry.checks.zeroMessageDrop, true);
    assert.equal(dry.checks.lijunProtected, true);
    assert.equal(dry.collisions[0].ownerUserId, 'mango');
    assert.deepEqual(dry.collisions[0].collaborators, ['guanghui']);
    assert.equal(dry.collisions[0].mergedTier, 'S');
    assert.equal(dry.perSite.lijun.slotStage, 'warming');
    assert.equal(dry.perSite.lijun.dailyColdLimit, 0);
    assert.equal(dry.perSite.digua.slotStage, 'warming'); // Unlinked empty site safely defaults to warming!
    assert.equal(dry.perSite.guanghui.slotConnection, 'online'); // Multi-account wa-guanghui.db detects ready acc2!
    assert.equal(dry.perSite.guanghui.waAccountCount, 2);
    assert.equal(dry.perSite.mango.repName, 'Sophia');
    assert.equal(dry.totals.totalStoredActivities, 1);

    // 2) Real migration applied TWICE -> 100% idempotent
    const run1 = migrateV1ToV2({ sourceDir: dir, dryRun: false });
    const run2 = migrateV1ToV2({ sourceDir: dir, dryRun: false });
    assert.equal(run1.totals.uniqueCuids, 3);
    assert.equal(run2.totals.uniqueCuids, 3);
    assert.equal(run1.totals.totalStoredMessages, 4);
    assert.equal(run2.totals.totalStoredMessages, 4);
    assert.equal(run2.totals.totalStoredActivities, 1);
    assert.equal(run2.totals.totalStoredFollowups, 1);

    // Verify Layer 2 isolation, activities, repName & legacy map inside resulting crm.db
    const crm = openCrmStore(path.join(dir, 'crm.db'));
    try {
      const mergedCuid = crm.findCuidByLegacy('mango', 'c1');
      assert.equal(mergedCuid, crm.findCuidByLegacy('guanghui', 'c9'));
      assert.deepEqual(crm.getUserCustomerPrefs('mango', mergedCuid).chatGroups, ['mg1']);
      assert.deepEqual(crm.getUserCustomerPrefs('mango', mergedCuid).privateTags, ['m_priv1']);
      assert.deepEqual(crm.getUserCustomerPrefs('guanghui', mergedCuid).chatGroups, ['gg1']);
      assert.equal(crm.getCustomer(mergedCuid).teamTags[0], 'pub_vip');
      assert.equal(crm.listMessages(mergedCuid).length, 2);
      assert.equal(crm.listActivities(mergedCuid).length, 1);
      const repDefs = crm.listUserWorkspaceDefs('mango', 'rep_name');
      assert.equal(repDefs.length, 1);
      assert.equal(repDefs[0].data.repName, 'Sophia');
    } finally {
      crm.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('V2 HTTP API: /tech zero-PII isolation, manual retire confirm guard, and HMAC /api/hub/events', async () => {
  const dir = tmpDir('wa-scrm-api-');
  let clock = Date.parse('2026-12-04T05:00:00.000Z');
  const hubSecret = 'test_hub_secret_v2_32bytes_long!!';
  const site = siteApi.create({ dir, siteId: 'master', now: () => clock });
  await site.auth.createUser({ username: 'admin1', name: 'Admin', role: 'admin', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'tech1', name: 'TechOps', role: 'tech', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'agent1', name: 'AgentOne', role: 'agent', site: 'agent1', password: 'Password123!', mustChange: false });

  const v2 = createCrmV2Api({ dir, site, now: () => clock, hubSecret });
  const server = http.createServer(async (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (pathname.startsWith('/api/v2/') || pathname.startsWith('/tech/api/v2/') || pathname === '/api/hub/events') {
      return v2.handle(req, res, pathname);
    }
    return site.handle(req, res, pathname);
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function reqJson(method, urlPath, { body, headers = {}, cookie = '' } = {}) {
    const raw = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined;
    const res = await fetch(baseUrl + urlPath, {
      method,
      headers: {
        ...(raw !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...headers,
      },
      body: raw,
    });
    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    return { status: res.status, body: await res.json().catch(() => ({})), setCookies };
  }

  function extractCookie(setCookies, name) {
    for (const c of setCookies) {
      if (c.startsWith(name + '=')) return c.split(';')[0];
    }
    return '';
  }

  try {
    // Sign in as admin, agent, and tech (tech on /tech/api/auth/login -> scrm_tech_sid)
    const adminLogin = await reqJson('POST', '/api/auth/login', { body: { username: 'admin1', password: 'Password123!' } });
    const adminCookie = extractCookie(adminLogin.setCookies, 'scrm_sid');
    const agentLogin = await reqJson('POST', '/api/auth/login', { body: { username: 'agent1', password: 'Password123!' } });
    const agentCookie = extractCookie(agentLogin.setCookies, 'scrm_sid');
    const techLogin = await reqJson('POST', '/tech/api/auth/login', { body: { username: 'tech1', password: 'Password123!' } });
    const techCookie = extractCookie(techLogin.setCookies, 'scrm_tech_sid');
    assert.ok(adminCookie && agentCookie && techCookie);

    // 1) Tech role MUST be hard-blocked (403/404) from ALL business V2 endpoints!
    const techOnBiz = await reqJson('GET', '/api/v2/customers', { cookie: techCookie.replace('scrm_tech_sid', 'scrm_sid') });
    assert.equal(techOnBiz.status, 403);
    const techOnTechCust = await reqJson('GET', '/tech/api/v2/customers', { cookie: techCookie });
    assert.equal(techOnTechCust.status, 404);

    // 2) Tech registers a warming slot & sees zero-PII masked phone
    const regSlot = await reqJson('POST', '/tech/api/v2/slots', {
      cookie: techCookie,
      body: { slotId: 'slot-a', displayName: 'Slot A', phoneE164: '+13039444124', lifecycleStage: 'active', connectionState: 'online' },
    });
    assert.equal(regSlot.status, 201);
    assert.equal(regSlot.body.slot.phoneMask, '+1303****124');
    assert.equal(regSlot.body.slot.phoneE164, undefined); // Zero raw phone PII on /tech!

    // 3) Agent creates a customer with S-tier, binds to slot-a, tech previews & manually retires slot-a
    const created = await reqJson('POST', '/api/v2/customers', {
      cookie: agentCookie,
      body: { name: 'Elena', phone: '+14155550999', tier: 'S' },
    });
    assert.equal(created.status, 201);
    const cuid = created.body.cuid;
    v2.router.lockRoute({ cuid, slotId: 'slot-a', phoneE164: '+14155550999' });

    const pre = await reqJson('GET', '/tech/api/v2/slots/slot-a/retire-preview', { cookie: techCookie });
    assert.equal(pre.status, 200);
    assert.equal(pre.body.totalAffectedCustomers, 1);
    assert.equal(pre.body.customers, undefined); // Zero PII in preview!

    // Retire without confirm:true MUST fail with 400 confirm-required
    const noConfirm = await reqJson('POST', '/tech/api/v2/slots/slot-a/retire', { cookie: techCookie, body: { mode: 'release_to_pool' } });
    assert.equal(noConfirm.status, 400);
    assert.equal(noConfirm.body.error, 'confirm-required');

    // Retire with confirm:true succeeds and moves Elena to rescue_pool
    const yesConfirm = await reqJson('POST', '/tech/api/v2/slots/slot-a/retire', { cookie: techCookie, body: { confirm: true, mode: 'release_to_pool', reason: 'banned' } });
    assert.equal(yesConfirm.status, 200);
    const poolRes = await reqJson('GET', '/api/v2/pool', { cookie: adminCookie });
    assert.equal(poolRes.status, 200);
    assert.equal(poolRes.body.total, 1);
    assert.equal(poolRes.body.items[0].cuid, cuid);
    assert.equal(poolRes.body.items[0].tier, 'S');

    // 4) HMAC-SHA256 /api/hub/events rejects bad signature & ingests valid storefront event for rescue-pool customer
    const badSig = await reqJson('POST', '/api/hub/events', {
      headers: { 'X-Hub-Timestamp': String(Math.floor(clock / 1000)), 'X-Hub-Signature': 'sha256=deadbeef' },
      body: { event_id: 'evt_1', event_type: 'checkout.abandoned' },
    });
    assert.equal(badSig.status, 401);

    const payloadObj = {
      event_id: 'evt_1001',
      event_type: 'checkout.abandoned',
      store_domain: 'vialcove.com',
      occurred_at: '2026-12-04T05:00:00.000Z',
      customer: {
        phone: '+14155550999',
        email: 'elena@example.com',
        name: 'Elena',
        media_buyer: 'mb_sam',
        cart_items: [{ sku: 'VC-GOLD', qty: 1 }],
      },
      order: {
        checkout_id: 'chk_9001',
        order_number: 'CHK-9001',
        order_status: 'abandoned',
        amount: '129.00',
        currency: 'USD',
      },
    };
    const rawStr = JSON.stringify(payloadObj);
    const tsSec = String(Math.floor(clock / 1000));
    const sig = 'sha256=' + crypto.createHmac('sha256', hubSecret).update(`${tsSec}.${rawStr}`).digest('hex');

    const goodHook = await reqJson('POST', '/api/hub/events', {
      headers: { 'X-Hub-Timestamp': tsSec, 'X-Hub-Signature': sig },
      body: rawStr,
    });
    assert.equal(goodHook.status, 200);
    assert.equal(goodHook.body.cuid, cuid); // Matched existing rescue-pool customer!
    assert.equal(goodHook.body.duplicate, false);

    // Replay same event_id -> idempotent duplicate: true
    const replayHook = await reqJson('POST', '/api/hub/events', {
      headers: { 'X-Hub-Timestamp': tsSec, 'X-Hub-Signature': sig },
      body: rawStr,
    });
    assert.equal(replayHook.status, 200);
    assert.equal(replayHook.body.duplicate, true);

    // Order Center now shows the abandoned checkout & rescue pool flagged urgent activity!
    const ordersRes = await reqJson('GET', '/api/v2/orders', { cookie: adminCookie });
    assert.equal(ordersRes.status, 200);
    assert.equal(ordersRes.body.total, 1);
    assert.equal(ordersRes.body.items[0].orderStatus, 'abandoned');
    const poolUrgent = await reqJson('GET', '/api/v2/pool?urgentOnly=1', { cookie: adminCookie });
    assert.equal(poolUrgent.body.total, 1);
    assert.equal(poolUrgent.body.items[0].hasUrgentPoolActivity, true);
  } finally {
    await new Promise(resolve => server.close(resolve));
    v2.close();
    site.close();
    cleanup(dir);
  }
});

test('serve.cjs integration: master mounts V2 + SPA /master/v2 & /tech/v2 + placeholder 503 hub; sub-site stays isolated', async () => {
  const { spawn } = require('node:child_process');
  const dir = tmpDir('wa-scrm-srv-');
  const serveFile = path.join(__dirname, 'serve.cjs');

  function startServer(siteId) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [serveFile, '0'], {
        env: { ...process.env, WA_SCRM_DATA_DIR: dir, WA_SCRM_SITE_ID: siteId, WA_SCRM_HUB_SECRET: '' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '', err = '';
      const timer = setTimeout(() => { child.kill(); reject(new Error('timeout starting serve.cjs: ' + err)); }, 10000);
      child.stdout.on('data', d => {
        out += d.toString();
        const m = /PREVIEW_URL=(http:\/\/127\.0\.0\.1:\d+)/.exec(out);
        if (m) { clearTimeout(timer); resolve({ child, url: m[1] }); }
      });
      child.stderr.on('data', d => { err += d.toString(); });
      child.on('exit', code => { clearTimeout(timer); reject(new Error(`serve.cjs exited ${code}: ${err}`)); });
    });
  }

  const master = await startServer('master');
  const subsite = await startServer('mango');
  try {
    // Master SPA routes for V2 (/master/v2, /tech/v2, /v2/inbox) and /v2-agent.js bundle
    const mHtml = await fetch(master.url + '/master/v2');
    assert.equal(mHtml.status, 200);
    assert.match(mHtml.headers.get('content-type') || '', /text\/html/);
    const tHtml = await fetch(master.url + '/tech/v2');
    assert.equal(tHtml.status, 200);
    const v2Html = await fetch(master.url + '/v2/inbox');
    assert.equal(v2Html.status, 200);
    assert.match(await v2Html.text(), /\/v2-agent\.js/);
    const v2JsRes = await fetch(master.url + '/v2-agent.js');
    assert.equal(v2JsRes.status, 200);
    assert.match(v2JsRes.headers.get('content-type') || '', /application\/javascript/);

    // Master placeholder hub returns 503 until secret configured
    const hubRes = await fetch(master.url + '/api/hub/events', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(hubRes.status, 503);
    const hubJson = await hubRes.json();
    assert.equal(hubJson.error, 'hub-not-configured');
    assert.equal(hubJson.placeholder, true);

    // Master V1 endpoints untouched
    const v1Status = await fetch(master.url + '/api/site/status');
    assert.equal(v1Status.status, 200);
    assert.equal((await v1Status.json()).enabled, true);

    // Sub-site does NOT mount V2 (zero extra DB handles or overhead on sub-sites!)
    const subV2 = await fetch(subsite.url + '/api/v2/status');
    assert.equal(subV2.status, 503);
    assert.equal((await subV2.json()).error, 'v2-not-enabled');
  } finally {
    master.child.kill();
    subsite.child.kill();
    await new Promise(r => setTimeout(r, 200));
    cleanup(dir);
  }
});

test('V2 shadow bridge: tails wa-<slot>.db read-only, mirrors live inbound/outbound, skips groups, and sends via OpenWA with rate guard', async () => {
  const dir = tmpDir('wa-scrm-bridge-');
  const store = openCrmStore(path.join(dir, 'crm.db'));
  const router = createCrmRouter(store);
  try {
    router.registerSlot({ slotId: 'mango', poolTag: 'default', lifecycleStage: 'active', connectionState: 'offline', hourlyColdLimit: 5, dailyColdLimit: 10 });
    const { cuid } = store.upsertCustomer({ name: 'Pool Buyer', phone: '+13035550888', poolStatus: 'rescue_pool' });

    // Seed wa-mango.db with live ready status + inbound message + group message (must skip!) + outbound message
    const wdb = new DatabaseSync(path.join(dir, 'wa-mango.db'));
    wdb.exec(`
      CREATE TABLE account (id TEXT PRIMARY KEY, session TEXT NOT NULL UNIQUE, hook TEXT NOT NULL, at TEXT NOT NULL);
      CREATE TABLE event (seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, account TEXT NOT NULL, name TEXT NOT NULL, at TEXT NOT NULL, body TEXT NOT NULL);
      INSERT INTO account VALUES ('acc1', 'sess-mango', 'h1', '2026-12-04T00:00:00Z');
      INSERT INTO event (key, account, name, at, body) VALUES
        ('e1', 'acc1', 'session.status', '2026-12-04T00:01:00Z', '{"status":"ready"}'),
        ('e2', 'acc1', 'message.received', '2026-12-04T00:02:00Z', '{"id":"wamid_in1","chatId":"268888@lid","from":"268888@lid","senderPhone":"13035550888","body":"Hi, tracking number?","fromMe":false,"isGroup":false,"timestamp":1796342520}'),
        ('e3', 'acc1', 'message.received', '2026-12-04T00:03:00Z', '{"id":"wamid_grp","chatId":"120363@g.us","from":"120363@g.us","body":"Group noise","fromMe":false,"isGroup":true,"timestamp":1796342580}'),
        ('e4', 'acc1', 'message.sent', '2026-12-04T00:04:00Z', '{"id":"wamid_out1","chatId":"268888@lid","to":"268888@lid","body":"Checking now!","fromMe":true,"isGroup":false,"timestamp":1796342640}');
    `);
    wdb.close();

    // Fake OpenWA env + mock fetch for direct Master -> OpenWA outbound test
    fs.writeFileSync(path.join(dir, 'openwa-mango.env'), 'OPENWA_BASE_URL=http://wa-scrm-openwa-mango:2785\nOPENWA_API_KEY=test-key\n');
    const sentCalls = [];
    const fakeFetch = async (url, opts) => {
      sentCalls.push({ url, body: JSON.parse(opts.body) });
      return { status: 200, json: async () => ({ messageId: 'wamid_direct_1' }) };
    };

    const bridge = createCrmBridge({ dir, store, router, pollMs: 0, fetchImpl: fakeFetch });
    const res = bridge.syncSlotOnce('mango', { initializeAtTail: false });
    assert.equal(res.processed, 4);
    assert.equal(res.mirrored, 2); // Inbound + Outbound mirrored, group skipped!
    assert.equal(router.getSlot('mango').connectionState, 'online'); // Synced live state!
    assert.equal(store.getCustomer(cuid).hasUrgentPoolActivity, true); // Gap-window blackbox flagged!
    assert.equal(store.listMessages(cuid).length, 2);

    // Re-running syncSlotOnce advances cursor -> 0 duplicate processing
    const res2 = bridge.syncSlotOnce('mango', { initializeAtTail: false });
    assert.equal(res2.processed, 0);

    // Direct Master -> OpenWA send on a brand-new unlinked customer consumes cold-outreach quota & locks sticky route!
    const newCuid = store.upsertCustomer({ name: 'New Prospect', phone: '+14155550777', ownerUserId: 'mango' }).cuid;
    const sendRes = await bridge.sendWhatsAppMessage({ cuid: newCuid, text: 'Hello from V2!', actorUserId: 'mango' });
    assert.equal(sendRes.ok, true);
    assert.equal(sendRes.isColdOutreach, true);
    assert.equal(sendRes.slotId, 'mango');
    assert.equal(sentCalls.length, 1);
    assert.match(sentCalls[0].url, /\/api\/sessions\/sess-mango\/messages\/send-text$/);
    assert.equal(router.listSlots().find(s => s.slotId === 'mango').coldDayUsed, 1);
  } finally {
    store.close();
    cleanup(dir);
  }
});

test('V2 Step 3 bridge: live /api/sessions probe overrides stale disconnected event, filters @newsletter, resolves multi-account session, and supports reply/file/media cache', async () => {
  const dir = tmpDir('wa-scrm-s3-bridge-');
  const store = openCrmStore(path.join(dir, 'crm.db'));
  const router = createCrmRouter(store);
  try {
    router.registerSlot({ slotId: 'guanghui', poolTag: 'default', lifecycleStage: 'active', connectionState: 'offline', hourlyColdLimit: 8, dailyColdLimit: 30 });
    router.registerSlot({ slotId: 'lijun', poolTag: 'default', lifecycleStage: 'warming', connectionState: 'offline', hourlyColdLimit: 0, dailyColdLimit: 0 });

    const wdb = new DatabaseSync(path.join(dir, 'wa-guanghui.db'));
    wdb.exec(`
      CREATE TABLE account (id TEXT PRIMARY KEY, session TEXT NOT NULL UNIQUE, hook TEXT NOT NULL, at TEXT NOT NULL);
      CREATE TABLE event (seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, account TEXT NOT NULL, name TEXT NOT NULL, at TEXT NOT NULL, body TEXT NOT NULL);
      INSERT INTO account VALUES ('acc_1', 'sess-1', 'h1', '2026-12-01T00:00:00Z'), ('acc_2', 'sess-2', 'h2', '2026-12-02T00:00:00Z');
      INSERT INTO event (key, account, name, at, body) VALUES
        ('s1', 'acc_2', 'session.status', '2026-12-02T15:34:19Z', '{"status":"disconnected"}'),
        ('m_news', 'acc_2', 'message.received', '2026-12-03T22:10:00Z', '{"id":"false_120363316384410282@newsletter_AAA","chatId":"120363316384410282@newsletter","from":"120363316384410282@newsletter","kind":"channel","body":"Channel broadcast","fromMe":false,"isGroup":false}'),
        ('m_img', 'acc_1', 'message.received', '2026-12-03T22:11:00Z', '{"id":"false_777@lid_IMG1","chatId":"777@lid","from":"777@lid","senderPhone":"13305559999","kind":"individual","type":"image","body":"","media":{"mimetype":"image/jpeg","sizeBytes":1234},"fromMe":false,"isGroup":false}');
    `);
    wdb.close();

    fs.writeFileSync(path.join(dir, 'openwa-guanghui.env'), 'OPENWA_BASE_URL=http://wa-scrm-openwa-guanghui:2785\nOPENWA_API_KEY=gh-key\n');
    fs.writeFileSync(path.join(dir, 'openwa-lijun.env'), 'OPENWA_BASE_URL=http://wa-scrm-openwa-lijun:2785\nOPENWA_API_KEY=lj-key\n');

    const calls = [];
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00]);
    const fakeFetch = async (url, opts = {}) => {
      calls.push({ url, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body ? JSON.parse(opts.body) : null });
      if (url.endsWith('/api/sessions')) {
        if (url.includes('lijun')) {
          return { status: 200, json: async () => [{ id: 'sess-lj', name: 'lijun-1', status: 'ready', phone: '14699452756' }] };
        }
        return {
          status: 200,
          json: async () => [
            { id: 'sess-2', name: 'gh-2', status: 'ready', phone: '14192104510' },
            { id: 'sess-1', name: 'gh-1', status: 'ready', phone: '13039444124' },
          ],
        };
      }
      if (url.endsWith('/messages/reply')) return { status: 201, json: async () => ({ messageId: 'wamid_reply_1' }) };
      if (url.endsWith('/messages/send-image')) return { status: 201, json: async () => ({ messageId: 'wamid_img_out_1' }) };
      return { status: 404, json: async () => ({}) };
    };

    const bridge = createCrmBridge({ dir, store, router, pollMs: 0, fetchImpl: fakeFetch });
    await bridge.refreshAllLiveSlots({ force: true });

    // Live /api/sessions probe accurately marks online & captures phone without changing lijun warming/0 quota!
    const gh = router.getSlot('guanghui');
    assert.equal(gh.connectionState, 'online');
    assert.equal(gh.phoneE164, '+14192104510');
    assert.equal(gh.meta.sessions.length, 2);
    const lj = router.getSlot('lijun');
    assert.equal(lj.connectionState, 'online');
    assert.equal(lj.lifecycleStage, 'warming');
    assert.equal(lj.hourlyColdLimit, 0);
    assert.equal(lj.dailyColdLimit, 0);

    // Syncing events skips @newsletter and preserves [图片] placeholder + waAccount=acc_1
    const syncRes = bridge.syncSlotOnce('guanghui', { initializeAtTail: false });
    assert.equal(syncRes.mirrored, 1);
    const cuid = store.findCuidByIdentity('phone', '+13305559999');
    assert.ok(cuid);
    assert.equal(store.db.prepare('SELECT COUNT(*) c FROM customers').get().c, 1); // Newsletter did NOT create a customer!
    const msgs = store.listMessages(cuid);
    assert.equal(msgs[0].bodyText, '[图片]');
    assert.equal(msgs[0].media.waAccount, 'acc_1');

    // Quoted reply on guanghui routes specifically to sess-1 (acc_1), NOT sess-2!
    const repRes = await bridge.sendWhatsAppMessage({
      cuid,
      text: 'Got your photo!',
      quotedMessageId: 'false_777@lid_IMG1',
      requestId: 'req-abc-1',
      actorUserId: 'guanghui',
    });
    assert.equal(repRes.ok, true);
    assert.equal(repRes.isColdOutreach, false);
    const replyCall = calls.find(c => c.url.endsWith('/messages/reply'));
    assert.ok(replyCall);
    assert.match(replyCall.url, /\/api\/sessions\/sess-1\/messages\/reply$/);
    assert.equal(replyCall.headers['Idempotency-Key'], 'v2-guanghui-req-abc-1');
    assert.equal(replyCall.body.quotedMessageId, 'false_777@lid_IMG1');

    // File upload via sendWhatsAppFile detects JPEG magic bytes, caches in wa-media-v2, and serves via fetchMessageMedia
    const fileRes = await bridge.sendWhatsAppFile({
      cuid,
      bytes: fakeJpeg,
      mime: 'image/jpeg',
      filename: 'proof.jpg',
      caption: 'Shipping label',
      requestId: 'req-file-1',
      actorUserId: 'guanghui',
    });
    assert.equal(fileRes.ok, true);
    assert.equal(fileRes.message.media.mediaType, 'image');
    const fetched = await bridge.fetchMessageMedia({ message: fileRes.message });
    assert.equal(fetched.kind, 'image/jpeg');
    assert.equal(Buffer.compare(fetched.bytes, fakeJpeg), 0);
  } finally {
    store.close();
    cleanup(dir);
  }
});

test('V2 Step 3 HTTP API: canary flags, workspace repName/defs, followups CRUD, translation persistence, media ACL, and /v2 SPA', async () => {
  const dir = tmpDir('wa-scrm-s3-api-');
  const site = siteApi.create({ dir, siteId: 'master' });
  const v2 = createCrmV2Api({ dir, site, enableBridge: false });

  await site.auth.createUser({ username: 'admin', name: 'Admin', role: 'admin', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'alice', name: 'Alice', role: 'agent', site: 'alice', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'bob', name: 'Bob', role: 'agent', site: 'bob', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'techops', name: 'Tech', role: 'tech', password: 'Password123!', mustChange: false });

  const adminToken = (await site.auth.signIn('admin', 'Password123!')).token;
  const aliceToken = (await site.auth.signIn('alice', 'Password123!')).token;
  const bobToken = (await site.auth.signIn('bob', 'Password123!')).token;
  const techToken = (await site.auth.signIn('techops', 'Password123!')).token;

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    v2.handle(req, res, pathname);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const COOKIE = siteApi.COOKIE;
  const TECH_COOKIE = siteApi.TECH_COOKIE;
  const call = async (method, p, token, body) => {
    const res = await fetch(url + p, {
      method,
      headers: {
        ...(token ? { Cookie: `${COOKIE}=${token}; ${TECH_COOKIE}=${token}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = {};
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, body: json, raw: text };
  };

  try {
    // 1) Canary feature flags: default false, admin toggles true, agent/tech forbidden
    const f0 = await call('GET', '/api/v2/me/flags', aliceToken);
    assert.equal(f0.status, 200);
    assert.equal(f0.body.v2Workspace, false);

    assert.equal((await call('PUT', '/api/v2/canary/alice', aliceToken, { v2Workspace: true })).status, 403);
    assert.equal((await call('PUT', '/api/v2/canary/alice', techToken, { v2Workspace: true })).status, 403);

    const fSet = await call('PUT', '/api/v2/canary/alice', adminToken, { v2Workspace: true });
    assert.equal(fSet.status, 200);
    assert.equal(fSet.body.flag.v2Workspace, true);
    assert.equal((await call('GET', '/api/v2/me/flags', aliceToken)).body.v2Workspace, true);

    const canaryList = await call('GET', '/api/v2/canary', adminToken);
    assert.equal(canaryList.status, 200);
    assert.equal(canaryList.body.enabledCount, 1);
    assert.equal(canaryList.body.agents.find(a => a.username === 'alice').v2Workspace, true);

    // 2) Workspace repName & personal chat_group defs
    assert.equal((await call('PUT', '/api/v2/workspace/rep-name', aliceToken, { repName: 'Jessica' })).status, 200);
    assert.equal((await call('PUT', '/api/v2/workspace/defs', aliceToken, { kind: 'chat_group', id: 'cg_vip', data: { name: '重点复购' } })).status, 200);
    const ws = await call('GET', '/api/v2/workspace', aliceToken);
    assert.equal(ws.status, 200);
    assert.equal(ws.body.repName, 'Jessica');
    assert.equal(ws.body.chatGroups.length, 1);
    assert.equal(ws.body.chatGroups[0].name, '重点复购');

    // 3) Customer + followup CRUD + message translation persistence + incremental after= polling + media ACL
    const created = await call('POST', '/api/v2/customers', aliceToken, { name: 'Clara', phone: '+14155551122', tier: 'S' });
    assert.equal(created.status, 201);
    const cuid = created.body.cuid;

    const fuCreate = await call('POST', `/api/v2/customers/${cuid}/followups`, aliceToken, { note: 'Send tracking link', dueAt: '2026-12-05T10:00' });
    assert.equal(fuCreate.status, 201);
    const fuId = fuCreate.body.followup.id;

    // Bob cannot see or mutate Alice's customer followup
    assert.equal((await call('GET', '/api/v2/followups', bobToken)).body.items.length, 0);
    assert.equal((await call('PATCH', `/api/v2/followups/${fuId}`, bobToken, { status: 'done' })).status, 403);

    const fuDone = await call('PATCH', `/api/v2/followups/${fuId}`, aliceToken, { status: 'done' });
    assert.equal(fuDone.status, 200);
    assert.equal(fuDone.body.followup.status, 'done');
    assert.ok(fuDone.body.followup.completedAt);

    // Seed a cached WA image message and test translation + incremental polling + media ACL
    const m1 = v2.store.appendMessage({
      cuid,
      channel: 'whatsapp',
      slotId: 'alice',
      externalMsgId: 'wamid_photo_1',
      direction: 'in',
      bodyText: 'Hola amigo',
      media: { waAccount: 'acc_a', waChat: '14155551122@c.us', waMsgId: 'wamid_photo_1', mime: 'image/png', hasMedia: true },
      sentAt: '2026-12-04T01:00:00.000Z',
    }).message;
    const m2 = v2.store.appendMessage({
      cuid,
      channel: 'whatsapp',
      slotId: 'alice',
      externalMsgId: 'wamid_txt_2',
      direction: 'in',
      bodyText: 'Need 2 bottles',
      sentAt: '2026-12-04T01:05:00.000Z',
    }).message;

    // Incremental ?after= returns only m2
    const inc = await call('GET', `/api/v2/customers/${cuid}/messages?after=${encodeURIComponent(m1.sentAt)}`, aliceToken);
    assert.equal(inc.status, 200);
    assert.equal(inc.body.messages.length, 1);
    assert.equal(inc.body.messages[0].id, m2.id);

    // Translation persistence
    const tr = await call('PATCH', `/api/v2/messages/${m1.id}/translation`, aliceToken, { translatedText: '你好朋友' });
    assert.equal(tr.status, 200);
    assert.equal(tr.body.message.translatedText, '你好朋友');
    assert.equal((await call('PATCH', `/api/v2/messages/${m1.id}/translation`, bobToken, { translatedText: 'hack' })).status, 403);

    // Write valid PNG magic bytes into V1 wa-media-alice cache -> Alice gets 200 sandboxed PNG, Bob & Tech get 403!
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const cacheDir = path.join(dir, 'wa-media-alice');
    fs.mkdirSync(cacheDir, { recursive: true });
    const mKey = crypto.createHash('sha256').update('acc_a\n14155551122@c.us\nwamid_photo_1').digest('hex');
    fs.writeFileSync(path.join(cacheDir, mKey + '.bin'), pngBytes);
    fs.writeFileSync(path.join(cacheDir, mKey + '.json'), JSON.stringify({ mime: 'image/png', name: 'receipt.png' }));

    const mediaOk = await fetch(url + `/api/v2/media/${m1.id}`, { headers: { Cookie: `${COOKIE}=${aliceToken}` } });
    assert.equal(mediaOk.status, 200);
    assert.equal(mediaOk.headers.get('content-type'), 'image/png');
    assert.equal(mediaOk.headers.get('content-security-policy'), "sandbox; default-src 'none'");
    assert.equal(Buffer.compare(Buffer.from(await mediaOk.arrayBuffer()), pngBytes), 0);

    assert.equal((await call('GET', `/api/v2/media/${m1.id}`, bobToken)).status, 403);
    assert.equal((await call('GET', `/api/v2/media/${m1.id}`, techToken)).status, 403);
  } finally {
    await new Promise(r => server.close(r));
    v2.close();
    site.close();
    cleanup(dir);
  }
});

test('V2 direct OpenWA webhook, realtime long-poll /api/v2/events, ack/reaction/edit/revoke, STT transcript caching, and dashboard', async () => {
  const dir = tmpDir('wa-scrm-realtime-');
  const site = siteApi.create({ dir, siteId: 'master' });
  const v2 = createCrmV2Api({ dir, site, enableBridge: false });

  await site.auth.createUser({ username: 'admin', name: 'Admin', role: 'admin', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'alice', name: 'Alice', role: 'agent', site: 'alice', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'bob', name: 'Bob', role: 'agent', site: 'bob', password: 'Password123!', mustChange: false });

  const adminToken = (await site.auth.signIn('admin', 'Password123!')).token;
  const aliceToken = (await site.auth.signIn('alice', 'Password123!')).token;
  const bobToken = (await site.auth.signIn('bob', 'Password123!')).token;

  v2.router.registerSlot({ slotId: 'alice', poolTag: 'default', lifecycleStage: 'active', connectionState: 'online' });
  const hookSecret = 'a'.repeat(64);
  fs.writeFileSync(path.join(dir, 'openwa-alice.env'), `OPENWA_BASE_URL=http://wa-scrm-openwa-alice:2785\nOPENWA_API_KEY=k1\nOPENWA_HOOK_SECRET=${hookSecret}\n`);
  const { cuid } = v2.store.upsertCustomer({ name: 'Diana', phone: '+14155553344', ownerUserId: 'alice', tier: 'A' });
  v2.router.lockRoute({ cuid, slotId: 'alice', phoneE164: '+14155553344', targetJid: '14155553344@c.us' });

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    v2.handle(req, res, pathname);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const COOKIE = siteApi.COOKIE;

  const postHook = async (slotId, payload, secret = hookSecret) => {
    const raw = JSON.stringify(payload);
    const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
    const res = await fetch(`${url}/api/v2/wa/hook/${slotId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-OpenWA-Signature': sig },
      body: raw,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  try {
    // 1) Invalid signature MUST fail 401
    const bad = await postHook('alice', { event: 'message.received', sessionId: 's1', idempotencyKey: 'k0', data: {} }, 'b'.repeat(64));
    assert.equal(bad.status, 401);

    // 2) Start real-time long-poll waiter on Alice BEFORE direct webhook fires -> must wake instantaneously!
    const waitPromise = fetch(`${url}/api/v2/events?after=0&wait=5`, {
      headers: { Cookie: `${COOKIE}=${aliceToken}` },
    }).then(r => r.json());
    await new Promise(r => setTimeout(r, 30));

    const hookIn = await postHook('alice', {
      event: 'message.received',
      sessionId: 's1',
      idempotencyKey: 'evt_in_1',
      timestamp: '2026-12-04T02:00:00Z',
      data: {
        id: 'wamid_rt_1',
        chatId: '14155553344@c.us',
        from: '14155553344@c.us',
        senderPhone: '14155553344',
        kind: 'individual',
        body: 'Hello realtime!',
        fromMe: false,
        isGroup: false,
      },
    });
    assert.equal(hookIn.status, 200);
    assert.equal(hookIn.body.mirrored, true);

    const woken = await waitPromise;
    assert.ok(woken.events.some(e => e.kind === 'message.in' && e.cuid === cuid));

    // Bob MUST NOT see Alice's customer event via /api/v2/events ACL!
    const bobEvts = await fetch(`${url}/api/v2/events?after=0&wait=0`, { headers: { Cookie: `${COOKIE}=${bobToken}` } }).then(r => r.json());
    assert.equal(bobEvts.events.filter(e => e.cuid === cuid).length, 0);

    // Duplicate idempotencyKey is safely ignored
    const dupHook = await postHook('alice', {
      event: 'message.received',
      sessionId: 's1',
      idempotencyKey: 'evt_in_1',
      data: { id: 'wamid_rt_1', chatId: '14155553344@c.us', body: 'Hello realtime!' },
    });
    assert.equal(dupHook.body.duplicate, true);

    // 3) Ack monotonic progression (sent -> delivered -> read, never regresses to sent!), reaction, edit, revoke
    const outMsg = v2.store.appendMessage({
      cuid,
      channel: 'whatsapp',
      slotId: 'alice',
      externalMsgId: 'wamid_out_ack',
      direction: 'out',
      bodyText: 'Shipped today',
      status: 'sent',
    }).message;
    await postHook('alice', { event: 'message.ack', sessionId: 's1', idempotencyKey: 'ack1', data: { messageId: 'wamid_out_ack', status: 'read' } });
    await postHook('alice', { event: 'message.ack', sessionId: 's1', idempotencyKey: 'ack2', data: { messageId: 'wamid_out_ack', status: 'delivered' } });
    assert.equal(v2.store.getMessageById(outMsg.id).status, 'read'); // Never regresses!

    await postHook('alice', { event: 'message.reaction', sessionId: 's1', idempotencyKey: 'react1', data: { messageId: 'wamid_out_ack', emoji: '❤️', sender: '14155553344@c.us', fromMe: false } });
    assert.equal(v2.store.getMessageById(outMsg.id).media.reactions['14155553344@c.us'], '❤️');

    await postHook('alice', { event: 'message.edited', sessionId: 's1', idempotencyKey: 'edit1', data: { messageId: 'wamid_out_ack', newBody: 'Shipped via DHL' } });
    assert.equal(v2.store.getMessageById(outMsg.id).bodyText, 'Shipped via DHL');
    assert.equal(v2.store.getMessageById(outMsg.id).media.edited, true);

    await postHook('alice', { event: 'message.revoked', sessionId: 's1', idempotencyKey: 'rev1', data: { messageId: 'wamid_out_ack' } });
    assert.equal(v2.store.getMessageById(outMsg.id).bodyText, '[此消息已撤回]');
    assert.equal(v2.store.getMessageById(outMsg.id).media.revoked, true);

    // 4) STT transcript caching via bridge.transcribeMessageAudio (mocked transcriber)
    const oggBytes = Buffer.concat([Buffer.from('OggS', 'latin1'), Buffer.alloc(32, 1)]);
    const audioMsg = v2.store.appendMessage({
      cuid,
      channel: 'whatsapp',
      slotId: 'alice',
      externalMsgId: 'wamid_voice_1',
      direction: 'in',
      bodyText: '[语音]',
      media: { waAccount: 'acc_a', waChat: '14155553344@c.us', waMsgId: 'wamid_voice_1', mime: 'audio/ogg', mediaType: 'ptt', hasMedia: true },
    }).message;
    const cacheDir = path.join(dir, 'wa-media-alice');
    fs.mkdirSync(cacheDir, { recursive: true });
    const aKey = crypto.createHash('sha256').update('acc_a\n14155553344@c.us\nwamid_voice_1').digest('hex');
    fs.writeFileSync(path.join(cacheDir, aKey + '.bin'), oggBytes);
    fs.writeFileSync(path.join(cacheDir, aKey + '.json'), JSON.stringify({ mime: 'audio/ogg', name: 'voice.ogg' }));

    let sttCalls = 0;
    const sttBridge = createCrmBridge({
      dir,
      store: v2.store,
      router: v2.router,
      pollMs: 0,
      transcribeImpl: async () => { sttCalls += 1; return 'Please send invoice'; },
    });
    const t1 = await sttBridge.transcribeMessageAudio({ message: v2.store.getMessageById(audioMsg.id) });
    assert.equal(t1.text, 'Please send invoice');
    assert.equal(t1.cached, false);
    const t2 = await sttBridge.transcribeMessageAudio({ message: v2.store.getMessageById(audioMsg.id) });
    assert.equal(t2.text, 'Please send invoice');
    assert.equal(t2.cached, true);
    assert.equal(sttCalls, 1);

    // 5) Dashboard summary returns accurate counts
    const dash = await fetch(`${url}/api/v2/dashboard`, { headers: { Cookie: `${COOKIE}=${aliceToken}` } }).then(r => r.json());
    assert.equal(dash.summary.myCustomers, 1);
    assert.equal(dash.summary.keyAccounts, 1);
    assert.equal(dash.summary.unreadMessages, 1);

    // 6) Admin-only live migration sync works (agent gets 403)
    const syncForbidden = await fetch(`${url}/api/v2/migration/sync`, { method: 'POST', headers: { Cookie: `${COOKIE}=${aliceToken}`, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(syncForbidden.status, 403);
    const syncOk = await fetch(`${url}/api/v2/migration/sync`, { method: 'POST', headers: { Cookie: `${COOKIE}=${adminToken}`, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(syncOk.status, 200);
  } finally {
    await new Promise(r => server.close(r));
    v2.close();
    site.close();
    cleanup(dir);
  }
});

test('V2 native-UI compat adapter (/api/v2/compat/data & /api/v2/compat/wa/*): preserves Layer 1/2 split, ACL isolation, pooled WA status, realtime events, and media proxy', async () => {
  const dir = tmpDir('wa-scrm-compat-');
  const site = siteApi.create({ dir, siteId: 'master' });
  const v2 = createCrmV2Api({ dir, site, enableBridge: false });

  await site.auth.createUser({ username: 'alice', name: 'Alice', role: 'agent', site: 'alice', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'bob', name: 'Bob', role: 'agent', site: 'bob', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'techops', name: 'Tech', role: 'tech', password: 'Password123!', mustChange: false });

  const aliceToken = (await site.auth.signIn('alice', 'Password123!')).token;
  const bobToken = (await site.auth.signIn('bob', 'Password123!')).token;
  const techToken = (await site.auth.signIn('techops', 'Password123!')).token;

  v2.router.registerSlot({ slotId: 'guanghui', poolTag: 'default', lifecycleStage: 'active', connectionState: 'online', phoneE164: '+14192104510' });
  v2.router.registerSlot({ slotId: 'lijun', poolTag: 'default', lifecycleStage: 'warming', connectionState: 'online', hourlyColdLimit: 0, dailyColdLimit: 0 });
  const hookSecret = 'c'.repeat(64);
  fs.writeFileSync(path.join(dir, 'openwa-guanghui.env'), `OPENWA_BASE_URL=http://wa-scrm-openwa-guanghui:2785\nOPENWA_API_KEY=k1\nOPENWA_HOOK_SECRET=${hookSecret}\n`);

  const { cuid } = v2.store.upsertCustomer({ name: 'Eva', phone: '+13035558899', ownerUserId: 'alice', tier: 'S', teamTags: ['pub_vip'] });
  v2.router.lockRoute({ cuid, slotId: 'guanghui', phoneE164: '+13035558899', targetJid: '8899@lid' });

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    v2.handle(req, res, pathname);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const COOKIE = siteApi.COOKIE;
  const TECH_COOKIE = siteApi.TECH_COOKIE;

  const call = async (method, p, token, body) => {
    const res = await fetch(url + p, {
      method,
      headers: {
        Cookie: `${COOKIE}=${token}; ${TECH_COOKIE}=${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  try {
    // 1) Tech is strictly 403 blocked on compat endpoints
    assert.equal((await call('GET', '/api/v2/compat/data', techToken)).status, 403);
    assert.equal((await call('GET', '/api/v2/compat/wa/status', techToken)).status, 403);

    // 2) Alice gets exact V1 document shape projecting pooled slots + her ACL-scoped cuid customer; Bob sees 0 customers
    const aData = await call('GET', '/api/v2/compat/data', aliceToken);
    assert.equal(aData.status, 200);
    assert.equal(aData.body.data.customers.length, 1);
    assert.equal(aData.body.data.customers[0].id, cuid);
    assert.equal(aData.body.data.customers[0].account, 'guanghui');
    assert.equal(aData.body.data.customers[0].waChat, '8899@lid');
    assert.deepEqual(aData.body.data.accounts.map(a => a.id), ['guanghui'], 'agent must only see own/routed slots, not unrelated warming/offline slots');
    assert.ok(aData.body.data.accounts.some(a => a.id === 'guanghui' && a.state === 'online'));

    const bData = await call('GET', '/api/v2/compat/data', bobToken);
    assert.equal(bData.status, 200);
    assert.equal(bData.body.data.customers.length, 0);

    // 3) V1 PUT /api/v2/compat/data cleanly splits Layer 1 (tier/pub_ tag/notes) vs Layer 2 (groups/private tag/repName)
    const editedCust = {
      ...aData.body.data.customers[0],
      tier: 'A',
      notes: 'Updated via native V1 UI',
      tags: ['pub_vip', 'priv_hot'],
      groups: ['cg_1'],
      pinned: true,
    };
    const saveRes = await call('PUT', '/api/v2/compat/data', aliceToken, {
      baseVersion: aData.body.version,
      saveId: 'save_test_compat_1',
      set: {
        [`customers/${cuid}`]: editedCust,
        ai: { repName: 'Chloe', enabled: { 'translate.inbound': true } },
        chatGroups: [{ id: 'cg_1', name: '重点复购', color: 'rose' }],
      },
      remove: [],
    });
    assert.equal(saveRes.status, 200);
    const updatedGlobal = v2.store.getCustomer(cuid);
    assert.equal(updatedGlobal.tier, 'A');
    assert.equal(updatedGlobal.notes, 'Updated via native V1 UI');
    assert.deepEqual(updatedGlobal.teamTags, ['pub_vip']); // Only shared pub_* tag in Layer 1!
    const alicePrefs = v2.store.getUserCustomerPrefs('alice', cuid);
    assert.deepEqual(alicePrefs.privateTags, ['priv_hot']); // Private tag cleanly isolated in Layer 2!
    assert.deepEqual(alicePrefs.chatGroups, ['cg_1']);
    assert.equal(alicePrefs.pinned, true);
    assert.equal(v2.store.listUserWorkspaceDefs('alice', 'rep_name')[0].data.repName, 'Chloe');

    // 4) /api/v2/compat/wa/status returns exact openwa-link.cjs view() shape
    const waSt = await call('GET', '/api/v2/compat/wa/status', aliceToken);
    assert.equal(waSt.status, 200);
    assert.equal(waSt.body.configured, true);
    assert.ok(waSt.body.accounts.some(a => a.account === 'guanghui' && a.state === 'online'));

    // 5) Direct OpenWA webhook wakes /api/v2/compat/wa/events in real-time with exact V1 present() shape (and ACL-blocks Bob!)
    const claim = await call('POST', '/api/v2/compat/wa/claim', aliceToken, { client: 'p_test' });
    const afterSeq = claim.body.last;
    const waitEv = call('GET', `/api/v2/compat/wa/events?client=p_test&after=${afterSeq}&wait=5`, aliceToken);
    await new Promise(r => setTimeout(r, 30));

    const hookPayload = JSON.stringify({
      event: 'message.received',
      sessionId: 's1',
      idempotencyKey: 'compat_hook_1',
      timestamp: '2026-12-04T03:00:00Z',
      data: {
        id: 'wamid_compat_in_1',
        chatId: '8899@lid',
        from: '8899@lid',
        senderPhone: '13035558899',
        kind: 'individual',
        body: 'Hi from native compat!',
        fromMe: false,
        isGroup: false,
      },
    });
    const sig = 'sha256=' + crypto.createHmac('sha256', hookSecret).update(hookPayload).digest('hex');
    const hRes = await fetch(`${url}/api/v2/wa/hook/guanghui`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-OpenWA-Signature': sig },
      body: hookPayload,
    });
    assert.equal(hRes.status, 200);

    const aliceEv = await waitEv;
    assert.equal(aliceEv.status, 200);
    assert.ok(aliceEv.body.events.some(e => e.kind === 'message' && e.account === 'guanghui' && e.chat === '8899@lid' && e.text === 'Hi from native compat!'));

    const bobEv = await call('GET', `/api/v2/compat/wa/events?client=p_bob&after=${afterSeq}&wait=0`, bobToken);
    assert.equal(bobEv.body.events.filter(e => e.chat === '8899@lid').length, 0);
  } finally {
    await new Promise(r => server.close(r));
    v2.close();
    site.close();
    cleanup(dir);
  }
});

test('Search fix (vialcove & formatted phone digits), Pure-V2 handleSiteCompat, warming HTTP fallback poller, and Pure-V2 provisioner', async () => {
  const vm = require('node:vm');
  const provisioner = require('./site-provisioner.cjs');

  // 1) Verify compiled app.js filteredConversations() fixes the vialcove account-name bug + digits phone search + name ranking
  const appJs = fs.readFileSync(path.resolve(__dirname, '../../outputs/wa-replica-prototype/app.js'), 'utf8');
  const fnMatch = appJs.match(/function filteredConversations\(\)\{[^\n]+\}/);
  assert.ok(fnMatch, 'filteredConversations must exist in built app.js');
  const customers = [
    { id: 'c_plain', name: 'Regular John', phone: '+1 (435) 567-7812', notes: '', account: 'acc1', tags: [] },
    { id: 'c_note', name: 'Alex Buyer', phone: '+14155550001', notes: 'asked about vialcove catalog', account: 'acc1', tags: [] },
    { id: 'c_mao', name: 'vialcove 老毛', phone: '+14192104510', notes: '', account: 'acc1', tags: [] },
    { id: 'c_lj', name: 'VialCove 李军', phone: '+14699452756', notes: '', account: 'acc1', tags: [] },
  ];
  const ctx = {
    myCustomers: () => customers,
    account: () => ({ id: 'acc1', name: 'VialCove' }),
    tag: () => null,
    openwaOrder: list => [...list],
    data: { messages: {} },
    ui: { account: 'all', conversationFilter: 'all', query: 'vialcove' },
  };
  const runSearch = vm.runInNewContext(`${fnMatch[0]}; filteredConversations;`, ctx);
  const vialHits = runSearch();
  assert.equal(vialHits.some(c => c.id === 'c_plain'), false, 'account name VialCove must NOT match unrelated customer');
  assert.deepEqual(vialHits.map(c => c.id), ['c_mao', 'c_lj', 'c_note'], 'direct name matches must rank before notes matches');

  ctx.ui.query = '4355677812';
  const phoneHits = runSearch();
  assert.deepEqual(phoneHits.map(c => c.id), ['c_plain'], 'bare digits must match formatted phone +1 (435) 567-7812');

  // 2) Pure-V2 API: /api/v2/me/flags pureV2, /api/v2/customers?q= digits search, handleSiteCompat ACL, and warming HTTP poller
  const dir = tmpDir('wa-scrm-purev2-');
  const site = siteApi.create({ dir, siteId: 'master' });
  const v2 = createCrmV2Api({ dir, site, enableBridge: false, pureV2: true });

  await site.auth.createUser({ username: 'admin', name: 'Admin', role: 'admin', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'alice', name: 'Alice', role: 'agent', site: 'alice', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'bob', name: 'Bob', role: 'agent', site: 'bob', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'techops', name: 'Tech', role: 'tech', password: 'Password123!', mustChange: false });

  const adminToken = (await site.auth.signIn('admin', 'Password123!')).token;
  const aliceToken = (await site.auth.signIn('alice', 'Password123!')).token;
  const bobToken = (await site.auth.signIn('bob', 'Password123!')).token;
  const techToken = (await site.auth.signIn('techops', 'Password123!')).token;

  v2.router.registerSlot({ slotId: 'alice', poolTag: 'default', lifecycleStage: 'active', connectionState: 'online', phoneE164: '+13032461035' });
  v2.store.upsertCustomer({ name: 'vialcove 老毛', phone: '+14192104510', ownerUserId: 'alice', notes: 'partner' });
  v2.store.upsertCustomer({ name: 'Formatted Phone', phone: '+1 (435) 567-7812', ownerUserId: 'alice' });

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const m = pathname.match(/^\/site\/([a-z0-9][a-z0-9-]*)\/api\/(data|wa\/.*)$/);
    if (m) return v2.handleSiteCompat(req, res, m[1], '/' + m[2]);
    v2.handle(req, res, pathname);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const COOKIE = siteApi.COOKIE;
  const TECH_COOKIE = siteApi.TECH_COOKIE;
  const call = async (method, p, token, body) => {
    const res = await fetch(url + p, {
      method,
      headers: {
        Cookie: `${COOKIE}=${token}; ${TECH_COOKIE}=${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  try {
    const flags = await call('GET', '/api/v2/me/flags', aliceToken);
    assert.equal(flags.status, 200);
    assert.equal(flags.body.pureV2, true);
    assert.equal(flags.body.v2Workspace, true);

    const qPhone = await call('GET', '/api/v2/customers?q=4355677812', aliceToken);
    assert.equal(qPhone.status, 200);
    assert.equal(qPhone.body.items.length, 1);
    assert.equal(qPhone.body.items[0].name, 'Formatted Phone');

    // Supervisor reads /site/alice/api/data & /site/alice/api/wa/status cleanly (read-only!)
    const mgrRead = await call('GET', '/site/alice/api/data', adminToken);
    assert.equal(mgrRead.status, 200);
    assert.equal(mgrRead.body.data.customers.length, 2);
    const mgrWa = await call('GET', '/site/alice/api/wa/status', adminToken);
    assert.equal(mgrWa.status, 200);
    assert.equal(mgrWa.body.v2Pooled, true);
    assert.equal((await call('PUT', '/site/alice/api/data', adminToken, { baseVersion: 0, set: {} })).status, 403);
    assert.equal((await call('GET', '/site/alice/api/data', bobToken)).status, 403);
    assert.equal((await call('GET', '/site/alice/api/data', techToken)).status, 403);

    // 3) Warming slot HTTP fallback poller mirrors chats without direct webhooks (untouched lijun protection)
    v2.router.registerSlot({ slotId: 'lijun', poolTag: 'default', lifecycleStage: 'warming', connectionState: 'online', hourlyColdLimit: 0, dailyColdLimit: 0 });
    fs.writeFileSync(path.join(dir, 'openwa-lijun.env'), 'OPENWA_BASE_URL=http://mock-lijun:2785\nOPENWA_API_KEY=k_lj\n');
    const mockFetch = async target => {
      if (target.endsWith('/api/sessions')) {
        return { status: 200, json: async () => [{ id: 's_lj', status: 'ready', phone: '14699452756' }] };
      }
      if (target.includes('/chats?')) {
        return { status: 200, json: async () => [{ id: '14355677812@c.us', isGroup: false }] };
      }
      if (target.includes('/history?')) {
        return { status: 200, json: async () => [{ id: 'wamid_lj_poll_1', chatId: '14355677812@c.us', from: '14355677812@c.us', fromMe: false, body: 'Hello warming slot!' }] };
      }
      return { status: 404, json: async () => ({}) };
    };
    const pollBridge = createCrmBridge({ dir, store: v2.store, router: v2.router, pollMs: 0, fetchImpl: mockFetch });
    await pollBridge.refreshAllLiveSlots({ force: true });
    const polledMsg = v2.store.db.prepare("SELECT * FROM channel_messages WHERE slot_id = 'lijun' AND external_msg_id = 'wamid_lj_poll_1'").get();
    assert.ok(polledMsg, 'warming slot HTTP fallback poller must mirror inbound message into crm.db');
    assert.equal(polledMsg.body_text, 'Hello warming slot!');

    // 4) Pure-V2 site-provisioner: never creates wa-scrm-site-<id>, writes master V2 hook URL, and reports ready
    const secFile = path.join(dir, 'prov.secret');
    fs.writeFileSync(secFile, 's'.repeat(40));
    const provCfg = provisioner.configFromEnv({
      WA_SCRM_PROVISIONER_SECRET_FILE: secFile,
      WA_SCRM_SERVER_IMAGE: 'srv:1',
      WA_SCRM_OPENWA_IMAGE: 'ow:1',
      WA_SCRM_HOST_DATA_DIR: dir,
      WA_SCRM_DATA_DIR: dir,
      WA_SCRM_PURE_V2: '1',
    });
    assert.equal(provCfg.pureV2, true);
    const createdNames = [];
    const mockContainers = new Map();
    const mockDocker = async (method, p, body) => {
      if (method === 'GET' && p.startsWith('/containers/json')) {
        return { status: 200, body: [...mockContainers.values()].map(c => ({ Labels: c.Labels, State: c.State, Status: c.Status })) };
      }
      if (method === 'GET' && p.startsWith('/volumes/')) return { status: 404, body: {} };
      if (method === 'POST' && p === '/volumes/create') return { status: 201, body: {} };
      if (method === 'POST' && p.startsWith('/containers/create?name=')) {
        const name = p.split('name=')[1];
        createdNames.push(name);
        mockContainers.set(name, { Labels: body.Labels, State: 'created', Status: '' });
        return { status: 201, body: { Id: name } };
      }
      if (method === 'POST' && p.endsWith('/start')) {
        const name = p.split('/')[2];
        const c = mockContainers.get(name);
        c.State = 'running';
        c.Status = 'Up 2s (healthy)';
        return { status: 204, body: null };
      }
      if (method === 'GET' && p.endsWith('/json')) {
        const name = p.split('/')[2];
        return { status: 200, body: { State: { Running: true, Health: { Status: 'healthy' } }, Config: { Env: [] } } };
      }
      return { status: 404, body: {} };
    };
    const keySrv = http.createServer((req, res) => {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ apiKey: 'op_key_pure_v2' }));
    });
    await new Promise(r => keySrv.listen(0, '127.0.0.1', r));
    try {
      const prov = provisioner.create({
        config: provCfg,
        docker: mockDocker,
        freeMb: () => 4096,
        openwaUrl: () => `http://127.0.0.1:${keySrv.address().port}`,
        wait: async () => {},
      });
      const provSrv = http.createServer(prov.handle);
      await new Promise(r => provSrv.listen(0, '127.0.0.1', r));
      try {
        const pBase = `http://127.0.0.1:${provSrv.address().port}`;
        const mk = await fetch(`${pBase}/sites`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${provCfg.secret}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: 'nova' }),
        });
        assert.equal(mk.status, 202);
        let readySite = null;
        for (let i = 0; i < 30; i++) {
          const ls = await fetch(`${pBase}/sites`, { headers: { Authorization: `Bearer ${provCfg.secret}` } }).then(r => r.json());
          readySite = ls.sites.find(s => s.id === 'nova');
          if (readySite?.state === 'ready') break;
          await new Promise(r => setTimeout(r, 20));
        }
        assert.equal(readySite?.state, 'ready', 'Pure-V2 site must become ready with only OpenWA container');
        assert.deepEqual(createdNames, ['wa-scrm-openwa-nova'], 'Pure-V2 provisioner must NOT create wa-scrm-site-*');
        const envTxt = fs.readFileSync(path.join(dir, 'openwa-nova.env'), 'utf8');
        assert.ok(envTxt.includes('OPENWA_HOOK_URL=http://wa-scrm-master:8080/api/v2/wa/hook/nova'));
      } finally {
        await new Promise(r => provSrv.close(r));
      }
    } finally {
      await new Promise(r => keySrv.close(r));
    }
  } finally {
    await new Promise(r => server.close(r));
    v2.close();
    site.close();
    cleanup(dir);
  }
});

test('Flat dot-namespace permission engine (aaa.bbb.ccc): specificity, deny override, tech zero-PII floor, OpenWA container routing, stranger auto-assign, and config import/export', async () => {
  const dir = tmpDir('wa-scrm-perms-');
  const site = siteApi.create({ dir, siteId: 'master' });
  const v2 = createCrmV2Api({ dir, site, enableBridge: false, pureV2: true });

  await site.auth.createUser({ username: 'admin', name: 'Admin', role: 'admin', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'sup1', name: 'Sup', role: 'supervisor', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'mango', name: 'Mango', role: 'agent', site: 'mango', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'yang', name: 'Yang', role: 'agent', site: 'yang', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'techops', name: 'Tech', role: 'tech', password: 'Password123!', mustChange: false });

  const adminToken = (await site.auth.signIn('admin', 'Password123!')).token;
  const supToken = (await site.auth.signIn('sup1', 'Password123!')).token;
  const mangoToken = (await site.auth.signIn('mango', 'Password123!')).token;
  const yangToken = (await site.auth.signIn('yang', 'Password123!')).token;
  const techToken = (await site.auth.signIn('techops', 'Password123!')).token;

  v2.router.registerSlot({ slotId: 'mango', poolTag: 'default', lifecycleStage: 'active', connectionState: 'online', phoneE164: '+13032461035' });
  v2.router.registerSlot({ slotId: 'yang', poolTag: 'default', lifecycleStage: 'active', connectionState: 'online', phoneE164: '+13032469999' });
  v2.router.registerSlot({ slotId: 'shared1', poolTag: 'default', lifecycleStage: 'active', connectionState: 'online', phoneE164: '+13032468888' });

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    v2.handle(req, res, pathname);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const COOKIE = siteApi.COOKIE;
  const TECH_COOKIE = siteApi.TECH_COOKIE;

  const call = async (method, p, token, body) => {
    const res = await fetch(url + p, {
      method,
      headers: {
        Cookie: `${COOKIE}=${token}; ${TECH_COOKIE}=${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  try {
    // 1) Initial seed: mango sees ONLY mango slot; yang sees ONLY yang slot; admin sees all 3
    const pList = await call('GET', '/api/v2/permissions', adminToken);
    assert.equal(pList.status, 200);
    assert.equal((await call('GET', '/api/v2/permissions', mangoToken)).status, 403);
    assert.equal((await call('GET', '/api/v2/permissions', techToken)).status, 403);
    assert.equal((await call('PUT', '/api/v2/permissions/rule', supToken, { subject: 'user:mango', node: 'wa.slot.yang.*', effect: 'allow' })).status, 403, 'supervisor is read-only on permissions');

    const mInit = await call('GET', '/api/v2/compat/data', mangoToken);
    assert.deepEqual(mInit.body.data.accounts.map(a => a.id), ['mango']);

    // 2) Grant mango `wa.slot.yang.*` + `-wa.slot.yang.cold` via flat text config -> 1 person multi-container hot reload!
    const setSubj = await call('PUT', '/api/v2/permissions/subject', adminToken, {
      subject: 'user:mango',
      rules: '# mango personal slots\nwa.slot.mango.*\nwa.slot.yang.*\n-wa.slot.yang.cold\nerp.store.vialcove.view',
    });
    assert.equal(setSubj.status, 200);
    assert.equal(setSubj.body.rules.length, 4);

    const mAfter = await call('GET', '/api/v2/compat/data', mangoToken);
    assert.deepEqual(mAfter.body.data.accounts.map(a => a.id).sort(), ['mango', 'yang'], 'mango immediately sees both mango and yang OpenWA containers');

    // 3) Specificity & Explain debugger: exact deny `-wa.slot.yang.cold` beats wildcard `wa.slot.yang.*`!
    const expSend = await call('POST', '/api/v2/permissions/explain', adminToken, { username: 'mango', node: 'wa.slot.yang.send' });
    assert.equal(expSend.body.result.allowed, true);
    assert.equal(expSend.body.result.matchedRule.node, 'wa.slot.yang.*');

    const expCold = await call('POST', '/api/v2/permissions/explain', adminToken, { username: 'mango', node: 'wa.slot.yang.cold' });
    assert.equal(expCold.body.result.allowed, false);
    assert.equal(expCold.body.result.effect, 'deny');
    assert.equal(expCold.body.result.matchedRule.node, 'wa.slot.yang.cold');

    // 4) Immutable System Floor: even if someone grants techops `*`, tech is STILL denied crm/erp/mail/wa.send!
    await call('PUT', '/api/v2/permissions/rule', adminToken, { subject: 'user:techops', node: '*', effect: 'allow' });
    const expTech = await call('POST', '/api/v2/permissions/explain', adminToken, { username: 'techops', node: 'crm.customer.all.view' });
    assert.equal(expTech.body.result.allowed, false);
    assert.equal(expTech.body.result.source, 'system_floor');

    // 5) Permission-driven stranger inbound routing:
    //   a) Single inbound holder (`mango` only on `wa.slot.mango.inbound`) -> auto-assigned straight to mango!
    const inSolo = v2.router.ingestInboundWhatsApp({
      slotId: 'mango',
      phone: '+14155550101',
      jid: '14155550101@c.us',
      senderName: 'Solo Lead',
      externalMsgId: 'wamid_solo_1',
      bodyText: 'Hi mango!',
    });
    assert.equal(inSolo.customer.ownerUserId, 'mango', 'stranger on single-holder slot must auto-assign to mango');
    assert.equal(inSolo.customer.poolStatus, 'assigned');

    //   b) Multi-holder shared container (both `mango` & `yang` hold `wa.slot.yang.inbound`) -> public_pool + notify both!
    const inShared = v2.router.ingestInboundWhatsApp({
      slotId: 'yang',
      phone: '+14155550202',
      jid: '14155550202@c.us',
      senderName: 'Shared Lead',
      externalMsgId: 'wamid_shared_1',
      bodyText: 'Hi shared slot!',
    });
    assert.equal(inShared.customer.ownerUserId, null, 'stranger on multi-holder shared slot must route to public_pool');
    assert.equal(inShared.customer.poolStatus, 'public_pool');

    // 6) Explicit send deny (`-wa.slot.mango.send`) blocks POST /api/v2/compat/wa/send with 403
    await call('PUT', '/api/v2/permissions/rule', adminToken, { subject: 'user:mango', node: 'wa.slot.mango.send', effect: 'deny' });
    const blockedSend = await call('POST', '/api/v2/compat/wa/send', mangoToken, {
      account: 'mango',
      to: '14155550101@c.us',
      text: 'Should be blocked by -wa.slot.mango.send',
    });
    assert.equal(blockedSend.status, 403);

    // 7) Config-as-code Export & Atomic Import (bad node rejects 400 with full rollback!)
    const exported = await call('GET', '/api/v2/permissions/export', adminToken);
    assert.equal(exported.status, 200);
    assert.ok(Array.isArray(exported.body.subjects['user:mango']));

    const badImp = await call('POST', '/api/v2/permissions/import', adminToken, {
      mode: 'merge',
      config: { subjects: { 'user:yang': ['wa.slot.yang.*', 'INVALID..NODE!!'] } },
    });
    assert.equal(badImp.status, 400);

    const goodImp = await call('POST', '/api/v2/permissions/import', adminToken, {
      mode: 'merge',
      config: { subjects: { 'user:mango': ['wa.slot.mango.*'] } },
    });
    assert.equal(goodImp.status, 200);
    const mFinal = await call('GET', '/api/v2/compat/data', mangoToken);
    assert.deepEqual(mFinal.body.data.accounts.map(a => a.id), ['mango'], 'revoking wa.slot.yang.* hides yang immediately');
  } finally {
    await new Promise(r => server.close(r));
    v2.close();
    site.close();
    cleanup(dir);
  }
});

test('Compat full V1 parity regression: normalized data.ai (no aiSettings TypeError), customerStatus/star/orders/followup persistence, monotonic waCursor clamp, and message star/pin', async () => {
  const dir = tmpDir('wa-scrm-parity-');
  const site = siteApi.create({ dir, siteId: 'master' });
  const v2 = createCrmV2Api({ dir, site, enableBridge: false, pureV2: true });

  await site.auth.createUser({ username: 'mango', name: 'Mango', role: 'agent', site: 'mango', password: 'Password123!', mustChange: false });
  const mangoToken = (await site.auth.signIn('mango', 'Password123!')).token;
  v2.router.registerSlot({ slotId: 'mango', poolTag: 'default', lifecycleStage: 'active', connectionState: 'online', phoneE164: '+13032461035' });
  v2.store.upsertUserWorkspaceDef('mango', 'rep_name', 'mango', { repName: 'Jessica' });
  const { cuid } = v2.store.upsertCustomer({ name: 'Parity Client', phone: '+8618761388693', ownerUserId: 'mango' });
  const msg = v2.store.appendMessage({
    cuid, channel: 'whatsapp', slotId: 'mango', externalMsgId: 'wamid_parity_1', direction: 'in', bodyText: 'Hello!',
  }).message;

  const server = http.createServer((req, res) => {
    v2.handle(req, res, new URL(req.url, 'http://localhost').pathname);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body) => {
    const res = await fetch(url + p, {
      method,
      headers: { Cookie: `${siteApi.COOKIE}=${mangoToken}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  try {
    // 1) Initial data.ai MUST include enabled, totals, usage, repName="Jessica" (never partial { repName }!)
    const init = await call('GET', '/api/v2/compat/data');
    assert.equal(init.status, 200);
    assert.equal(init.body.data.ai.repName, 'Jessica');
    assert.equal(typeof init.body.data.ai.enabled['translate.inbound'], 'boolean');
    assert.equal(typeof init.body.data.ai.totals['translate.outbound'].calls, 'number');
    assert.ok(Array.isArray(init.body.data.ai.usage));
    assert.ok(init.body.data.waCursor >= 1_000_000, 'waCursor must be epoch-monotonic >= 1_000_000');

    // 2) Stale higher ?after= cursor must clamp cleanly and never hang/fail
    const staleEv = await call('GET', `/api/v2/compat/wa/events?after=${init.body.data.waCursor + 999999}&wait=0`);
    assert.equal(staleEv.status, 200);
    assert.equal(staleEv.body.last, init.body.data.waCursor);

    // 3) PUT customerStatus, star, orders, closedReason, ackAt + tasks -> ALL persist cleanly across reload!
    const c0 = init.body.data.customers[0];
    const save1 = await call('PUT', '/api/v2/compat/data', {
      baseVersion: init.body.version,
      saveId: 'parity_save_1',
      set: {
        [`customers/${cuid}`]: {
          ...c0,
          customerStatus: 'converted',
          tier: 'S',
          star: true,
          ackAt: 1733000000000,
          orders: [{ id: 'o1', number: 'ORD-99', status: 'shipped' }],
        },
        tasks: [{ id: 't_local_1', customer: cuid, due: '2026-12-10', note: 'Follow up quote', done: false }],
      },
      remove: [],
    });
    assert.equal(save1.status, 200);

    const after = await call('GET', '/api/v2/compat/data');
    const c1 = after.body.data.customers[0];
    assert.equal(c1.customerStatus, 'converted');
    assert.equal(c1.status, 'converted');
    assert.equal(c1.tier, 'S');
    assert.equal(c1.star, true);
    assert.equal(c1.ackAt, 1733000000000);
    assert.equal(c1.orders?.[0]?.number, 'ORD-99');
    assert.equal(c1.followup, '2026-12-10');

    // 4) Message star & pin persist cleanly even when OpenWA container is offline in test
    const starRes = await call('POST', '/api/v2/compat/wa/message/star', { account: 'mango', chat: '8618761388693@c.us', id: msg.externalMsgId, star: true });
    assert.equal(starRes.status, 200);
    const pinRes = await call('POST', '/api/v2/compat/wa/message/pin', { account: 'mango', chat: '8618761388693@c.us', id: msg.externalMsgId, durationSeconds: 86400 });
    assert.equal(pinRes.status, 200);
    const afterMsg = await call('GET', '/api/v2/compat/data');
    const m1 = afterMsg.body.data.messages[cuid].find(x => x.id === msg.id);
    assert.equal(m1.starred, true);
    assert.ok(m1.pinnedAt > 0);
  } finally {
    await new Promise(r => server.close(r));
    v2.close();
    site.close();
    cleanup(dir);
  }
});

test('Pure-V2 high-availability regressions: built app.js/master.js/CSP + live crm.db overview, directory, data, and zero-PII tech overview', async () => {
  // 1) Static regression guards for built frontend & CSP header
  const appJs = fs.readFileSync(path.resolve(__dirname, '../../outputs/wa-replica-prototype/app.js'), 'utf8');
  const masterJs = fs.readFileSync(path.resolve(__dirname, '../../outputs/wa-replica-prototype/master.js'), 'utf8');
  const serveJs = fs.readFileSync(path.resolve(__dirname, 'serve.cjs'), 'utf8');
  assert.ok(appJs.includes("pool:'公海抢救池',orders:'全局订单'"), 'app.js views must include pool & orders for initialRouteView');
  assert.ok(appJs.includes('pool:renderV2Pool,orders:renderV2Orders'), 'app.js render() pages map must register renderV2Pool & renderV2Orders');
  assert.ok(!appJs.includes('pages.pool ='), 'app.js must NOT assign undefined outer pages.pool');
  assert.ok(!/\bpageItems\b/.test(masterJs), 'master.js must NOT reference undefined pageItems');
  assert.ok(serveJs.includes("frame-ancestors 'self'") && !serveJs.includes("frame-ancestors 'sameorigin'"), 'serve.cjs CSP must use valid frame-ancestors self');

  // 2) Live Pure-V2 /api/auth/sites/overview, /customers, /data & /tech/api/site/tech/overview read crm.db (not frozen site-*.db)
  const dir = tmpDir('wa-scrm-purev2-live-');
  const site = siteApi.create({ dir, siteId: 'master' });
  const v2 = createCrmV2Api({ dir, site, enableBridge: false, pureV2: true });
  await site.auth.createUser({ username: 'admin', name: 'Admin', role: 'admin', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'techops', name: 'Tech', role: 'tech', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'mango', name: 'Mango', role: 'agent', site: 'mango', password: 'Password123!', mustChange: false });
  await site.auth.createUser({ username: 'digua', name: 'Digua', role: 'agent', site: 'digua', password: 'Password123!', mustChange: false });

  const adminToken = (await site.auth.signIn('admin', 'Password123!')).token;
  const techToken = (await site.auth.signIn('techops', 'Password123!')).token;
  const mangoToken = (await site.auth.signIn('mango', 'Password123!')).token;

  v2.router.registerSlot({ slotId: 'mango', poolTag: 'default', lifecycleStage: 'active', connectionState: 'online', phoneE164: '+13032461035' });
  v2.router.registerSlot({ slotId: 'digua', poolTag: 'default', lifecycleStage: 'active', connectionState: 'offline', phoneE164: '' });
  const { cuid } = v2.store.upsertCustomer({ name: 'Live V2 Buyer', phone: '+14155551234', ownerUserId: 'mango', tier: 'S', customerStatus: 'converted' });
  v2.router.lockRoute({ cuid, slotId: 'mango', targetJid: '14155551234@c.us', isPrimary: true });
  v2.store.appendMessage({ cuid, channel: 'whatsapp', slotId: 'mango', direction: 'in', bodyText: 'Hello V2 live!', externalMsgId: 'wamid_live_1' });

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (v2.isPureV2SiteRoute(pathname, req.method)) return v2.handlePureV2SiteRoute(req, res, pathname);
    const m = pathname.match(/^\/site\/([a-z0-9][a-z0-9-]*)\/api\/(data|wa\/.*)$/);
    if (m) return v2.handleSiteCompat(req, res, m[1], '/' + m[2]);
    v2.handle(req, res, pathname);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, token) => {
    const res = await fetch(url + p, { headers: { Cookie: `${siteApi.COOKIE}=${token}; ${siteApi.TECH_COOKIE}=${token}` } });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  try {
    const ov = await call('/api/auth/sites/overview', adminToken);
    assert.equal(ov.status, 200);
    const mSite = ov.body.sites.find(s => s.siteId === 'mango');
    const dSite = ov.body.sites.find(s => s.siteId === 'digua');
    assert.equal(mSite.totalCustomers, 1);
    assert.equal(mSite.convertedCount, 1);
    assert.equal(mSite.waStatus, 'online');
    assert.equal(dSite.waStatus, 'unlinked', 'unlinked slot without phone must be unlinked, not reconnect');

    // Unlinked site /site/digua/api/wa/status must omit unlinked slots so master effectiveWaStatus stays unlinked!
    const dWa = await call('/site/digua/api/wa/status', adminToken);
    assert.equal(dWa.status, 200);
    assert.equal(dWa.body.accounts.length, 0);

    const dirRes = await call('/api/auth/sites/customers', adminToken);
    assert.equal(dirRes.status, 200);
    assert.equal(dirRes.body.totalCustomers, 1);
    assert.equal(dirRes.body.customers[0].name, 'Live V2 Buyer');

    const dataRes = await call('/api/auth/sites/data?site=mango', adminToken);
    assert.equal(dataRes.status, 200);
    assert.equal(dataRes.body.data.customers.length, 1);

    // Tech role strictly 403 on business endpoints, 200 zero-PII on /tech/api/site/tech/overview
    assert.equal((await call('/api/auth/sites/overview', techToken)).status, 403);
    assert.equal((await call('/api/auth/sites/customers', techToken)).status, 403);
    assert.equal((await call('/api/auth/sites/data?site=mango', techToken)).status, 403);
    assert.equal((await call('/api/auth/sites/overview', mangoToken)).status, 403);

    const techOv = await call('/tech/api/site/tech/overview', techToken);
    assert.equal(techOv.status, 200);
    assert.equal(techOv.body.runtime.pureV2, true);
    const techRaw = JSON.stringify(techOv.body);
    assert.ok(!techRaw.includes('Live V2 Buyer') && !techRaw.includes('14155551234') && !techRaw.includes('Hello V2 live!'), 'tech overview must contain ZERO customer PII');
    const techMango = techOv.body.ops.sites.find(s => s.siteId === 'mango');
    assert.equal(techMango.totalChats, 1);
    assert.equal(techMango.seenMessages, 1);
    assert.equal(techMango.waStatus, 'online');
  } finally {
    await new Promise(r => server.close(r));
    v2.close();
    site.close();
    cleanup(dir);
  }
});

test('Regression: consecutive sends after @lid upgrade succeed (no HTTP 400) and migrated V1 image messages render & stream from wa-media-<slot>', async () => {
  const dir = tmpDir('wa-scrm-lid-img-');
  const site = siteApi.create({ dir, siteId: 'master' });
  await site.auth.createUser({ username: 'mango', name: 'Mango', role: 'agent', site: 'mango', password: 'Password123!', mustChange: false });
  const mangoToken = (await site.auth.signIn('mango', 'Password123!')).token;

  // Seed legacy V1 site-mango.db with a @lid customer & an image message, plus a cached JPEG in wa-media-mango!
  const sdb = new DatabaseSync(path.join(dir, 'site-mango.db'));
  sdb.exec('CREATE TABLE doc (key TEXT PRIMARY KEY, json TEXT NOT NULL); CREATE TABLE saves (version INTEGER PRIMARY KEY);');
  const lid = '67340976787678@lid';
  const imgWaId = `false_${lid}_AC07DFBBF6B27CE33F9BE90927D91EF8`;
  sdb.prepare('INSERT INTO doc (key, json) VALUES (?, ?)').run('customers/cmwu9ej4xscp1', JSON.stringify({
    id: 'cmwu9ej4xscp1', name: '+17874530406', phone: '+17874530406', waChat: lid, account: 'amwu9dkddr850', createdAt: '2026-12-01T00:00:00Z',
  }));
  sdb.prepare('INSERT INTO doc (key, json) VALUES (?, ?)').run('messages/cmwu9ej4xscp1', JSON.stringify([
    { id: 'mmx67hoh8cs2f', side: 'in', text: '[图片]', time: '22:13', at: 1796220806000, wa: imgWaId, type: 'image' },
  ]));
  sdb.close();

  const wdb = new DatabaseSync(path.join(dir, 'wa-mango.db'));
  wdb.exec('CREATE TABLE account (id TEXT PRIMARY KEY, session TEXT NOT NULL); CREATE TABLE event (seq INTEGER PRIMARY KEY, account TEXT, name TEXT, body TEXT);');
  wdb.prepare('INSERT INTO account (id, session) VALUES (?, ?)').run('amwu9dkddr850', 'sess-mango-1');
  wdb.prepare('INSERT INTO event (seq, account, name, body) VALUES (?, ?, ?, ?)').run(1, 'amwu9dkddr850', 'session.authenticated', '{}');
  wdb.close();

  const mdir = path.join(dir, 'wa-media-mango');
  fs.mkdirSync(mdir, { recursive: true });
  const mKey = crypto.createHash('sha256').update(`amwu9dkddr850\n${lid}\n${imgWaId}`).digest('hex');
  const fakeJpeg = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01]);
  fs.writeFileSync(path.join(mdir, mKey + '.bin'), fakeJpeg);
  fs.writeFileSync(path.join(mdir, mKey + '.json'), JSON.stringify({ mime: 'image/jpeg', name: '' }));

  // Migrate V1 -> V2 crm.db
  migrateV1ToV2({ sourceDir: dir, targetDbPath: path.join(dir, 'crm.db'), dryRun: false });

  // Mock OpenWA HTTP server that returns a @lid-formatted messageId on every send-text
  let sendCount = 0;
  const mockOpenwa = http.createServer((req, res) => {
    if (req.url === '/api/sessions' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify([{ id: 'sess-mango-1', status: 'ready', phoneNumber: '13032461035' }]));
    }
    if (req.url.endsWith('/messages/send-text') && req.method === 'POST') {
      sendCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ messageId: `true_${lid}_3EB0TEST${sendCount}` }));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => mockOpenwa.listen(0, '127.0.0.1', resolve));
  const owUrl = `http://127.0.0.1:${mockOpenwa.address().port}`;
  fs.writeFileSync(path.join(dir, 'openwa-mango.env'), `OPENWA_BASE_URL=${owUrl}\nOPENWA_API_KEY=k1\nOPENWA_HOOK_SECRET=s1\n`);

  const v2 = createCrmV2Api({ dir, site, enableBridge: false, pureV2: true });
  await v2.bridge.refreshSlotLiveStatus('mango', { force: true });

  const server = http.createServer((req, res) => {
    v2.handle(req, res, new URL(req.url, 'http://localhost').pathname);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1) Verify migrated image message has type='image', real m.wa ID, and streams JPEG 200!
    const dataRes = await fetch(`${url}/api/v2/compat/data`, { headers: { Cookie: `${siteApi.COOKIE}=${mangoToken}` } });
    assert.equal(dataRes.status, 200);
    const dataJson = await dataRes.json();
    const cust = dataJson.data.customers[0];
    const imgs = dataJson.data.messages[cust.id];
    assert.equal(imgs[0].type, 'image', 'migrated image message must keep type=image');
    assert.equal(imgs[0].wa, imgWaId, 'migrated image message must keep real OpenWA m.wa ID');

    const mediaRes = await fetch(`${url}/api/v2/compat/wa/media?account=mango&chat=${encodeURIComponent(imgs[0].mediaChat)}&id=${encodeURIComponent(imgs[0].wa)}`, {
      headers: { Cookie: `${siteApi.COOKIE}=${mangoToken}` },
    });
    assert.equal(mediaRes.status, 200, 'migrated cached image must stream HTTP 200');
    assert.equal(mediaRes.headers.get('content-type'), 'image/jpeg');
    const mediaBytes = Buffer.from(await mediaRes.arrayBuffer());
    assert.deepEqual(mediaBytes, fakeJpeg);

    // 2) Verify send #1 with @c.us succeeds, AND send #2 with upgraded @lid succeeds (NEVER HTTP 400!)
    // Also test a brand-new contact without pre-existing @lid in DB!
    const { cuid: cuid2 } = v2.store.upsertCustomer({ name: 'New Buyer', phone: '+14155559988', ownerUserId: 'mango' });
    v2.router.lockRoute({ cuid: cuid2, slotId: 'mango', phoneE164: '+14155559988', targetJid: '14155559988@c.us', isPrimary: true });
    // Temporarily delete @lid alias for our primary test to prove dynamic learning from send #1 -> send #2!
    v2.store.db.prepare('DELETE FROM wa_jid_aliases WHERE jid = ?').run(lid);
    v2.store.db.prepare("DELETE FROM customer_identities WHERE kind = 'wa_lid' AND normalized_value = ?").run(lid);

    const s1 = await fetch(`${url}/api/v2/compat/wa/send`, {
      method: 'POST',
      headers: { Cookie: `${siteApi.COOKIE}=${mangoToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: 'mango', to: '17874530406@c.us', text: 'First message', requestId: 'req_lid_1' }),
    });
    assert.equal(s1.status, 200);
    const s1Body = await s1.json();
    assert.ok(s1Body.messageId.includes(lid));

    // Immediately send #2 using the @lid learned by frontend openwaLearnChatFromSend()!
    const s2 = await fetch(`${url}/api/v2/compat/wa/send`, {
      method: 'POST',
      headers: { Cookie: `${siteApi.COOKIE}=${mangoToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: 'mango', to: lid, text: 'Second message via @lid', requestId: 'req_lid_2' }),
    });
    assert.equal(s2.status, 200, 'second consecutive send using upgraded @lid must succeed (HTTP 200, never 400)');
    assert.equal(sendCount, 2);
  } finally {
    await new Promise(r => server.close(r));
    await new Promise(r => mockOpenwa.close(r));
    v2.close();
    site.close();
    cleanup(dir);
  }
});
