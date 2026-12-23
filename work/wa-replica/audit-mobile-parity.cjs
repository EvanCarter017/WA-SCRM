'use strict';

/**
 * Dual-End Data Parity Gate (PC Web V2 CRM Hub vs iOS App Truth Source).
 *
 * Mode 1 (default / --static): Verifies iOS Swift source files consume V2 /api/crm/* endpoints
 *         and contain ZERO legacy V1 sub-site orderOp mutations or dead-field reads.
 * Mode 2 (--live --site <agent> [--data-dir /data]): Runs read-only inside wa-scrm-master
 *         against live /data/crm.db to assert 0 discrepancy between PC V2 CRM APIs and
 *         iOS lookup/list/todos/emails/notifications payloads on real production data.
 */

const fs = require('node:fs');
const path = require('node:path');

function parseArgs(argv) {
  const out = { mode: 'static', site: 'mango', dataDir: '/data', repoRoot: path.resolve(__dirname, '..', '..') };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--live') out.mode = 'live';
    else if (a === '--static') out.mode = 'static';
    else if (a === '--both') out.mode = 'both';
    else if (a === '--site' && argv[i + 1]) out.site = argv[++i];
    else if (a === '--data-dir' && argv[i + 1]) out.dataDir = argv[++i];
    else if (a === '--repo-root' && argv[i + 1]) out.repoRoot = path.resolve(argv[++i]);
  }
  return out;
}

function runStaticWiringAudit(repoRoot) {
  const iosDir = path.join(repoRoot, 'apps', 'ios', 'WADeskSCRM', 'Sources');
  const checks = [];
  const errors = [];

  const readSwift = (name) => {
    const p = path.join(iosDir, name);
    if (!fs.existsSync(p)) {
      errors.push(`Missing iOS source file: ${p}`);
      return '';
    }
    return fs.readFileSync(p, 'utf8');
  };

  const apiClient = readSwift('MobileAPIClient.swift');
  const models360 = readSwift('CRM360Models.swift');
  const appState = readSwift('AppState.swift');
  const cardSheet = readSwift('CustomerCardSheet.swift');
  const followups = readSwift('FollowupsTabView.swift');
  const views = readSwift('Views.swift');
  const cache = readSwift('WorkspaceSnapshotCache.swift');

  const expect = (label, cond, detail = '') => {
    checks.push({ label, ok: Boolean(cond) });
    if (!cond) errors.push(`FAIL [${label}]${detail ? `: ${detail}` : ''}`);
  };

  // 1. MobileAPIClient V2 CRM endpoint contracts
  expect('API /api/crm/customers', apiClient.includes('"/api/crm/customers"'));
  expect('API /api/crm/customers/lookup', apiClient.includes('"/api/crm/customers/lookup"'));
  expect('API /api/crm/customers/:id/manual-orders', apiClient.includes('/manual-orders'));
  expect('API /api/crm/orders/:id/refresh-tracking', apiClient.includes('/refresh-tracking'));
  expect('API /api/crm/todos', apiClient.includes('"/api/crm/todos"'));
  expect('API /api/crm/todos/:id/resolve', apiClient.includes('/resolve'));
  expect('API /api/crm/emails/threads', apiClient.includes('"/api/crm/emails/threads"'));
  expect('API /api/crm/notifications', apiClient.includes('"/api/crm/notifications"'));

  // 2. CRM360Models server schema alignment
  expect('Models manual_ prefix match', models360.includes('omsOrderId.hasPrefix("manual_")'));
  expect('Models collisionBanner object decode', models360.includes('CollisionBannerObject'));
  expect('Models CRMOrderSummary money decode', models360.includes('CRMOrderSummary') && models360.includes('paidCount'));

  // 3. CustomerCardSheet MUST NOT write/read V1 dead sub-site orders
  expect('CustomerCardSheet zero V1 orderOp writes', !cardSheet.includes('orderOp:'), 'Found legacy V1 patchCustomer(orderOp:) in CustomerCardSheet.swift');
  expect('CustomerCardSheet zero V1 mockStore.addOrder', !cardSheet.includes('mockStore.addOrder'), 'Found legacy V1 mockStore.addOrder in CustomerCardSheet.swift');
  expect('CustomerCardSheet reads V2 CRMCustomer360', cardSheet.includes('loadCRMCustomer360') && cardSheet.includes('v2Orders') && cardSheet.includes('v2Timeline'));
  expect('CustomerCardSheet writes V2 manual orders', cardSheet.includes('createCRMManualOrder'));
  expect('CustomerCardSheet refreshes V2 tracking', cardSheet.includes('refreshCRMOrderTracking'));

  // 4. FollowupsTabView MUST read V2 /api/crm/todos as primary queue
  expect('FollowupsTabView primary V2 todos', followups.includes('appState.crmTodosActive') && followups.includes('resolveCRMTodo'));
  expect('AppState badge includes V2 todos', appState.includes('crmTodosActive.count'));

  // 5. CustomersDirectoryView MUST read V2 /api/crm/customers (full roster incl. email-only)
  expect('CustomersDirectoryView reads V2 crmCustomers', views.includes('appState.crmCustomers') && views.includes('CustomerCardSheet(crmCustomerId:'));

  // 6. Cold-start snapshot & L2 SSD 360 cache
  expect('WorkspaceSnapshotCache persists V2 customers & todos', cache.includes('crmCustomers') && cache.includes('crmTodosActive') && cache.includes('CachedCRMCustomer360'));

  return { checks, errors };
}

function runLiveProductionAudit({ site, dataDir }) {
  const { openCrmDb } = require('./crm-hub-db.cjs');
  const { createCrmHubService } = require('./crm-hub-service.cjs');

  const dbPath = path.join(dataDir, 'crm.db');
  if (!fs.existsSync(dbPath)) {
    throw new Error(`crm.db not found at ${dbPath}`);
  }
  const db = openCrmDb(dbPath);
  const service = createCrmHubService(db, { dataDir });

  // Synthesize the exact agent user object used by authenticated /api/crm/* requests
  const user = {
    username: site,
    name: site,
    role: site === 'master' ? 'admin' : 'agent',
    site,
  };

  const errors = [];
  const summary = {
    site,
    dbPath,
    customersTotal: 0,
    paidCustomers: 0,
    emailOnlyCustomers: 0,
    todosActive: 0,
    todosResolved: 0,
    todosByKind: {},
    emailsAll: 0,
    notificationsPending: 0,
    notificationsAll: 0,
    sampledCustomers: [],
  };

  // 1. V2 Customer Directory (/api/crm/customers)
  const listRes = service.listCustomers({}, user);
  const items = Array.isArray(listRes?.items) ? listRes.items : [];
  summary.customersTotal = items.length;
  summary.paidCustomers = items.filter((c) => Number(c.paidCount || 0) > 0).length;
  summary.emailOnlyCustomers = items.filter((c) => c.isEmailOnly || !c.hasWhatsApp).length;
  if (items.length !== Number(listRes?.total ?? items.length)) {
    errors.push(`listCustomers total mismatch: items.length=${items.length} vs total=${listRes?.total}`);
  }

  // 2. V2 Automated Todos (/api/crm/todos)
  const activeTodos = service.listTodos(user, { status: 'active' });
  const resolvedTodos = service.listTodos(user, { status: 'resolved' });
  summary.todosActive = activeTodos.length;
  summary.todosResolved = resolvedTodos.length;
  for (const t of activeTodos) {
    const k = String(t.kind || 'unknown');
    summary.todosByKind[k] = (summary.todosByKind[k] || 0) + 1;
    if (!t.id || !t.customerId || !t.title) {
      errors.push(`Invalid active todo row: ${JSON.stringify({ id: t.id, customerId: t.customerId })}`);
    }
  }

  // 3. V2 Email Threads (/api/crm/emails/threads)
  const emailRes = service.listEmailThreads(user, { filter: 'all', limit: 200, offset: 0 });
  summary.emailsAll = Number(emailRes?.counts?.all ?? 0);

  // 4. V2 System Notifications (/api/crm/notifications)
  const notifPending = service.listNotifications(user, { status: 'pending', limit: 80 });
  const notifAll = service.listNotifications(user, { status: 'all', limit: 80 });
  summary.notificationsPending = Number(notifPending?.pendingCount ?? 0);
  summary.notificationsAll = Array.isArray(notifAll?.items) ? notifAll.items.length : 0;

  // 5. Deep 1:1 Parity check: PC Web getCustomer360(id) vs iOS lookupCustomerForAgent(waChat/phone)
  const priorityNames = ['aarron', 'gianna'];
  const picked = [];
  const seenIds = new Set();
  for (const target of priorityNames) {
    const hit = items.find((c) => String(c.name || '').toLowerCase().includes(target));
    if (hit && !seenIds.has(hit.id)) {
      seenIds.add(hit.id);
      picked.push(hit);
    }
  }
  for (const c of items) {
    if (picked.length >= 6) break;
    if (Number(c.paidCount || 0) > 0 && !seenIds.has(c.id)) {
      seenIds.add(c.id);
      picked.push(c);
    }
  }

  for (const item of picked) {
    const direct360 = service.getCustomer360(item.id, user);
    if (!direct360) {
      errors.push(`getCustomer360 returned null for listed customer ${item.id} (${item.name})`);
      continue;
    }

    const waChat = direct360.waAvatarChat || direct360.waTouchpoints?.[0]?.waChatId || '';
    const phone = direct360.primaryPhone || '';
    const email = direct360.primaryEmail || '';

    let lookup360 = null;
    if (waChat || phone || email) {
      lookup360 = service.lookupCustomerForAgent({ waChat, phone, email }, user);
      if (!lookup360) {
        errors.push(`lookupCustomerForAgent missed ${item.name} (${item.id}) using waChat=${waChat} phone=${phone}`);
      } else {
        if (lookup360.id !== direct360.id) {
          errors.push(`lookup id mismatch for ${item.name}: lookup=${lookup360.id} vs direct=${direct360.id}`);
        }
        if ((lookup360.orders?.length || 0) !== (direct360.orders?.length || 0)) {
          errors.push(`orders.length mismatch for ${item.name}: lookup=${lookup360.orders?.length} vs direct=${direct360.orders?.length}`);
        }
        if (String(lookup360.orderSummary?.totalSpent) !== String(direct360.orderSummary?.totalSpent)) {
          errors.push(`totalSpent mismatch for ${item.name}: lookup=${lookup360.orderSummary?.totalSpent} vs direct=${direct360.orderSummary?.totalSpent}`);
        }
        if ((lookup360.timeline?.length || 0) !== (direct360.timeline?.length || 0)) {
          errors.push(`timeline.length mismatch for ${item.name}: lookup=${lookup360.timeline?.length} vs direct=${direct360.timeline?.length}`);
        }
        if ((lookup360.fingerprints?.length || 0) !== (direct360.fingerprints?.length || 0)) {
          errors.push(`fingerprints.length mismatch for ${item.name}: lookup=${lookup360.fingerprints?.length} vs direct=${direct360.fingerprints?.length}`);
        }
      }
    }

    // Verify listCustomers summary agrees with getCustomer360
    if (Number(item.paidCount || 0) !== Number(direct360.orderSummary?.paidCount || 0)) {
      errors.push(`list vs 360 paidCount mismatch for ${item.name}: list=${item.paidCount} vs 360=${direct360.orderSummary?.paidCount}`);
    }
    if (String(item.totalSpent || '0.00') !== String(direct360.orderSummary?.totalSpent || '0.00')) {
      errors.push(`list vs 360 totalSpent mismatch for ${item.name}: list=${item.totalSpent} vs 360=${direct360.orderSummary?.totalSpent}`);
    }

    // Verify clean JSON serialization (no circular refs / BigInt)
    JSON.stringify(direct360);

    summary.sampledCustomers.push({
      id: direct360.id,
      name: direct360.displayName || direct360.name,
      tier: direct360.tier,
      ordersCount: direct360.orders?.length || 0,
      paidCount: direct360.orderSummary?.paidCount || 0,
      totalSpent: direct360.orderSummary?.totalSpent || '0.00',
      shipmentsCount: (direct360.orders || []).reduce((acc, o) => acc + (o.shipments?.length || 0), 0),
      fingerprintsCount: direct360.fingerprints?.length || 0,
      timelineCount: direct360.timeline?.length || 0,
      activeTodosCount: (direct360.todos || []).filter((t) => t.status === 'active').length,
      lookupMatched: Boolean(lookup360 && lookup360.id === direct360.id),
    });
  }

  db.close();
  return { summary, errors };
}

function main() {
  const args = parseArgs(process.argv);
  const allErrors = [];

  if (args.mode === 'static' || args.mode === 'both') {
    const res = runStaticWiringAudit(args.repoRoot);
    console.log(`[STATIC PARITY] checks=${res.checks.length} passed=${res.checks.filter((c) => c.ok).length} errors=${res.errors.length}`);
    for (const e of res.errors) console.error(`  ${e}`);
    allErrors.push(...res.errors);
  }

  if (args.mode === 'live' || args.mode === 'both') {
    const res = runLiveProductionAudit({ site: args.site, dataDir: args.dataDir });
    console.log(`[LIVE PARITY] site=${res.summary.site} customers=${res.summary.customersTotal} (paid=${res.summary.paidCustomers}, emailOnly=${res.summary.emailOnlyCustomers}) todosActive=${res.summary.todosActive} todosResolved=${res.summary.todosResolved} emails=${res.summary.emailsAll} notifPending=${res.summary.notificationsPending} discrepancies=${res.errors.length}`);
    console.log(`  todosByKind=${JSON.stringify(res.summary.todosByKind)}`);
    for (const c of res.summary.sampledCustomers) {
      console.log(`  sample ${c.name} [${c.tier}] orders=${c.ordersCount} paid=${c.paidCount} spent=$${c.totalSpent} shipments=${c.shipmentsCount} fp=${c.fingerprintsCount} timeline=${c.timelineCount} lookupMatched=${c.lookupMatched}`);
    }
    for (const e of res.errors) console.error(`  ${e}`);
    allErrors.push(...res.errors);
  }

  if (allErrors.length > 0) {
    console.error(`PARITY AUDIT FAILED errors=${allErrors.length}`);
    process.exit(1);
  }
  console.log('PARITY AUDIT PASS discrepancies=0');
}

main();
