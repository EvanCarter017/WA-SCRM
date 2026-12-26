'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const { createCrmHubApi } = require('./crm-hub-api.cjs');
const {
  WA_HOURLY_CUSTOMER_LIMIT,
  signInternalBroadcastHeaders,
  verifyInternalBroadcastHeaders,
  renderBroadcastTemplate,
} = require('./crm-broadcast-service.cjs');
const siteApi = require('./site-api.cjs');
const { auditCrmDb } = require('./health-audit.cjs');

// Minimal valid 1x1 PNG bytes
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function makeTempDir(prefix = 'scrm-bc-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
}

async function loginCookie(base, username, password, prefix = '') {
  const res = await fetch(`${base}${prefix}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200, `login failed for ${username}`);
  const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
  return sc.map((c) => c.split(';')[0]).join('; ');
}

async function apiJson(base, cookie, pathname, { method = 'GET', body } = {}) {
  const init = {
    method,
    headers: { Cookie: cookie, Accept: 'application/json' },
  };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${base}${pathname}`, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, headers: res.headers, json };
}

async function startBroadcastTestEnv(dir, opts = {}) {
  const site = siteApi.create({ dir, siteId: 'master' });
  let nowMs = opts.initialNowMs || Date.parse('2026-12-26T10:00:00.000Z');
  const waDispatches = [];
  const cfEmails = [];

  const emailFetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    cfEmails.push({ url, method: init?.method || 'GET', body });
    if (url.includes('/tokens/verify')) {
      return new Response(JSON.stringify({ success: true, result: { status: 'active' } }), { status: 200 });
    }
    return new Response(JSON.stringify({
      success: true,
      result: { id: `cf_bc_${cfEmails.length}`, message_id: `<bc-${cfEmails.length}@dalhoben.com>` },
    }), { status: 200 });
  };

  const broadcastWaAccountsProvider = async (siteId) => {
    if (siteId === 'mango') {
      return [
        { id: 'a1', name: '芒果主力号', state: 'connected' },
        { account: 'a2', name: '芒果备用号', state: 'disconnected' },
      ];
    }
    if (siteId === 'yang') {
      return [{ id: 'a1', name: 'Yang一号', state: 'connected' }];
    }
    return [];
  };

  const broadcastWaDispatcher = async (payload) => {
    waDispatches.push({ ...payload, dispatchedAtMs: nowMs });
    return {
      ok: true,
      accountId: payload.accountId || 'a1',
      messageId: `wa_msg_${waDispatches.length}`,
      sentCount: Math.max(1, (payload.attachments || []).length || 1),
    };
  };

  const hub = createCrmHubApi({
    dir,
    site,
    options: {
      enableTimers: false,
      broadcastAutoKick: false,
      emailFetchImpl,
      broadcastWaAccountsProvider,
      broadcastWaDispatcher,
      broadcastNowFn: () => nowMs,
      ...(opts.hubOptions || {}),
    },
  });

  // Seed users: admin, mango (agent), yang (agent), sup (supervisor), tech (tech)
  await site.auth.createUser({ username: 'admin', password: 'AdminPass123!', name: '管理员', role: 'admin', mustChange: false });
  await site.auth.createUser({ username: 'mango', password: 'MangoPass123!', name: '芒果', role: 'agent', site: 'mango', mustChange: false });
  await site.auth.createUser({ username: 'yang', password: 'YangPass123!', name: '阿洋', role: 'agent', site: 'yang', mustChange: false });
  await site.auth.createUser({ username: 'sup', password: 'SupPass123!', name: '主管', role: 'supervisor', mustChange: false });
  await site.auth.createUser({ username: 'tech', password: 'TechPass123!', name: '运维', role: 'tech', mustChange: false });

  // Configure store s0010 bound to mango + store s0007 bound to yang
  hub.service.updateStoreConfig('s0010', {
    storeDomain: 'dalhoben.com',
    mediaBuyer: 'mango',
    mediaBuyerLabel: '芒果',
    enabled: true,
  });
  hub.service.setUserBoundStoreIds('mango', ['s0010']);
  hub.service.updateStoreConfig('s0007', {
    storeDomain: 'lumornea.com',
    mediaBuyer: 'yang',
    mediaBuyerLabel: '阿洋',
    enabled: true,
  });
  hub.service.setUserBoundStoreIds('yang', ['s0007']);

  // Disable PII masking by default for core functional tests (tested separately with masking ON)
  hub.service.updatePiiPolicyByAdmin({ maskingEnabled: false, crossSiteIsolated: false }, 'admin');

  const server = http.createServer(async (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (hub.isHubRoute(pathname)) return hub.handle(req, res, pathname);
    if (pathname.startsWith('/api/site/') || pathname.startsWith('/api/auth/') || pathname.startsWith('/tech/api/')) {
      return site.handle(req, res, pathname);
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  // Configure s0010 Cloudflare Email channel via real /tech/api/site/tech/email endpoint
  const techCk = await loginCookie(base, 'tech', 'TechPass123!', '/tech');
  const putEm = await fetch(`${base}/tech/api/site/tech/email`, {
    method: 'PUT',
    headers: { Cookie: techCk, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      storeId: 's0010',
      cfAccountLabel: '芒果CF',
      accountId: 'abcdef0123456789abcdef0123118c08',
      apiToken: 'cf_live_mock_token_abcdefghijklmnopqrstuvwxyz',
      fromPrefix: 'support',
      fromName: 'Dalhoben',
      useAgentEnglishName: 'on',
      enabled: true,
    }),
  });
  assert.equal(putEm.status, 200, 'tech email channel setup should succeed');

  return {
    base,
    site,
    hub,
    waDispatches,
    cfEmails,
    getNow: () => nowMs,
    advanceMs: (delta) => { nowMs += delta; },
    close: async () => {
      hub.close();
      try { site.close?.(); } catch {}
      await new Promise((r) => server.close(r));
    },
  };
}

function seedCustomer(hub, { name, firstName, lastName, phone, email, storeId = 's0010', storeDomain = 'dalhoben.com', siteId = 'mango', tier = 'S' }) {
  const id = `cust_${crypto.randomBytes(8).toString('hex')}`;
  const nowIso = '2026-12-26T09:00:00.000Z';
  hub.db.prepare(`
    INSERT INTO crm_customers(id, name, first_name, last_name, primary_phone, primary_email, tier, media_buyer, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, name, firstName || null, lastName || null, phone || null, email || null, tier, siteId, nowIso, nowIso);
  if (phone) {
    hub.db.prepare(`INSERT OR IGNORE INTO crm_customer_identities(kind, normalized_value, customer_id, created_at) VALUES ('phone', ?, ?, ?)`)
      .run(phone, id, nowIso);
    const digits = phone.replace(/\D/g, '');
    hub.db.prepare(`
      INSERT OR IGNORE INTO crm_wa_touchpoints(customer_id, site_id, wa_chat_id, last_message_at, last_preview, last_side)
      VALUES (?, ?, ?, ?, 'Hi', 'in')
    `).run(id, siteId, `${digits}@s.whatsapp.net`, nowIso);
  }
  if (email) {
    hub.db.prepare(`INSERT OR IGNORE INTO crm_customer_identities(kind, normalized_value, customer_id, created_at) VALUES ('email', ?, ?, ?)`)
      .run(email.toLowerCase(), id, nowIso);
  }
  if (storeId) {
    hub.db.prepare(`INSERT OR IGNORE INTO crm_store_touchpoints(customer_id, store_id, store_domain, media_buyer, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, storeId, storeDomain, siteId, nowIso, nowIso);
  }
  return id;
}

test('broadcast helpers: template variables and internal HMAC signing/verification', () => {
  const rendered = renderBroadcastTemplate('Hi {{firstName}} {{lastName}}, welcome back to {{storeDomain}}! ({{name}})', {
    firstName: 'Maria',
    lastName: 'Lopez',
    name: 'Maria Lopez',
    storeDomain: 'dalhoben.com',
  });
  assert.equal(rendered, 'Hi Maria Lopez, welcome back to dalhoben.com! (Maria Lopez)');

  const cleanEmpty = renderBroadcastTemplate('Hi {{firstName}}, check out our holiday offer!', { firstName: '' });
  assert.equal(cleanEmpty, 'Hi, check out our holiday offer!');

  const secret = 'test-secret-0123456789abcdef0123456789abcdef';
  const rawBody = JSON.stringify({ to: '15551234567@s.whatsapp.net', text: 'Hello' });
  const hdrs = signInternalBroadcastHeaders(secret, 'POST', '/api/wa/internal/broadcast-send', rawBody);
  const lc = { 'x-broadcast-ts': hdrs['X-Broadcast-Ts'], 'x-broadcast-sig': hdrs['X-Broadcast-Sig'] };
  assert.equal(verifyInternalBroadcastHeaders(secret, 'POST', '/api/wa/internal/broadcast-send', rawBody, lc), true);
  assert.equal(verifyInternalBroadcastHeaders(secret, 'POST', '/api/wa/internal/broadcast-send', rawBody + 'x', lc), false);
  assert.equal(verifyInternalBroadcastHeaders(secret, 'GET', '/api/wa/internal/broadcast-send', rawBody, lc), false);
  assert.equal(verifyInternalBroadcastHeaders(secret, 'POST', '/api/wa/internal/broadcast-send', rawBody, {
    'x-broadcast-ts': String(Math.floor(Date.now() / 1000) - 999),
    'x-broadcast-sig': lc['x-broadcast-sig'],
  }), false);
});

test('broadcast RBAC, global/personal templates, and attachment vault security', async () => {
  const dir = makeTempDir();
  const env = await startBroadcastTestEnv(dir);
  try {
    const adminCookie = await loginCookie(env.base, 'admin', 'AdminPass123!');
    const mangoCookie = await loginCookie(env.base, 'mango', 'MangoPass123!');
    const yangCookie = await loginCookie(env.base, 'yang', 'YangPass123!');
    const supCookie = await loginCookie(env.base, 'sup', 'SupPass123!');
    const techCookie = await loginCookie(env.base, 'tech', 'TechPass123!', '/tech');

    // 1) Tech role strictly rejected on all broadcast endpoints (HTTP 401/403 + direct service 403)
    for (const p of ['/api/crm/broadcasts/dashboard', '/api/crm/broadcasts/marks', '/api/crm/broadcasts/templates']) {
      const r = await apiJson(env.base, techCookie, p);
      assert.ok(r.status === 401 || r.status === 403, `tech must be rejected on ${p}, got ${r.status}`);
    }
    await assert.rejects(
      () => env.hub.service.getBroadcastDashboard({ username: 'tech', role: 'tech' }),
      (err) => err.status === 403
    );

    // 2) Admin creates global shared template; agent sees it, cannot modify/delete global, CAN manage personal
    const gTpl = await apiJson(env.base, adminCookie, '/api/crm/broadcasts/templates', {
      method: 'POST',
      body: {
        scope: 'global',
        name: '全局老客回访模板',
        category: '复购',
        waText: 'Hi {{firstName}}, VIP restock is live!',
        emailSubject: 'VIP Restock for {{firstName}}',
        emailBody: 'Hello {{firstName}}, visit {{storeDomain}} today.',
      },
    });
    assert.equal(gTpl.status, 200);
    assert.equal(gTpl.json.template.scope, 'global');

    const agentGlobalAttempt = await apiJson(env.base, mangoCookie, '/api/crm/broadcasts/templates', {
      method: 'POST',
      body: { scope: 'global', name: '非法全局模板', waText: 'nope' },
    });
    assert.equal(agentGlobalAttempt.status, 403);

    const agentDelGlobal = await apiJson(env.base, mangoCookie, `/api/crm/broadcasts/templates/${gTpl.json.template.id}`, {
      method: 'DELETE',
    });
    assert.equal(agentDelGlobal.status, 403);

    const pTpl = await apiJson(env.base, mangoCookie, '/api/crm/broadcasts/templates', {
      method: 'POST',
      body: { scope: 'personal', name: '芒果个人促销', waText: 'Hey {{firstName}} from Jessica!' },
    });
    assert.equal(pTpl.status, 200);
    assert.equal(pTpl.json.template.scope, 'personal');

    const mangoList = await apiJson(env.base, mangoCookie, '/api/crm/broadcasts/templates');
    assert.equal(mangoList.status, 200);
    assert.equal(mangoList.json.items.length, 2);

    // yang only sees global template, NOT mango's personal template
    const yangList = await apiJson(env.base, yangCookie, '/api/crm/broadcasts/templates');
    assert.equal(yangList.status, 200);
    assert.equal(yangList.json.items.length, 1);
    assert.equal(yangList.json.items[0].scope, 'global');

    // Supervisor can read dashboard & templates, cannot create campaigns
    const supDash = await apiJson(env.base, supCookie, '/api/crm/broadcasts/dashboard');
    assert.equal(supDash.status, 200);
    const supCreateCamp = await apiJson(env.base, supCookie, '/api/crm/broadcasts/campaigns', {
      method: 'POST',
      body: { name: '主管不可建' },
    });
    assert.equal(supCreateCamp.status, 403);

    // 3) Attachment vault: PNG sniffing, blocked .exe, cross-agent 403
    const badExt = await apiJson(env.base, mangoCookie, '/api/crm/broadcasts/attachments', {
      method: 'POST',
      body: { filename: 'malware.exe', contentType: 'application/octet-stream', contentBase64: TINY_PNG_B64 },
    });
    assert.equal(badExt.status, 400);
    assert.equal(badExt.json.code, 'BLOCKED_EXT');

    const upImg = await apiJson(env.base, mangoCookie, '/api/crm/broadcasts/attachments', {
      method: 'POST',
      body: { filename: 'promo-banner.png', contentType: 'application/octet-stream', contentBase64: TINY_PNG_B64 },
    });
    assert.equal(upImg.status, 200);
    assert.equal(upImg.json.attachment.isImage, true);
    assert.equal(upImg.json.attachment.contentType, 'image/png');

    const dlSelf = await fetch(`${env.base}/api/crm/broadcasts/attachments/${upImg.json.attachment.id}?inline=1`, {
      headers: { Cookie: mangoCookie },
    });
    assert.equal(dlSelf.status, 200);
    assert.match(dlSelf.headers.get('content-disposition') || '', /^inline;/);
    assert.equal(dlSelf.headers.get('content-type'), 'image/png');

    const dlOther = await fetch(`${env.base}/api/crm/broadcasts/attachments/${upImg.json.attachment.id}`, {
      headers: { Cookie: yangCookie },
    });
    assert.equal(dlOther.status, 403);
  } finally {
    await env.close();
    cleanupDir(dir);
  }
});

test('broadcast WA rolling 10/hr quota, non-parallel mutex, stoppable pending preserving executed marks, and auto read-only archive', async () => {
  const dir = makeTempDir();
  const env = await startBroadcastTestEnv(dir);
  try {
    const mangoCookie = await loginCookie(env.base, 'mango', 'MangoPass123!');
    const yangCookie = await loginCookie(env.base, 'yang', 'YangPass123!');

    // Seed 13 mango customers (first 12 queued initially, 13th added after stopping in pending!)
    const custIds = [];
    for (let i = 1; i <= 13; i++) {
      const phone = `+130555501${String(i).padStart(2, '0')}`;
      custIds.push(seedCustomer(env.hub, {
        name: `Client${i} Smith`,
        firstName: `Client${i}`,
        lastName: 'Smith',
        phone,
        email: `client${i}@example.com`,
        storeId: 's0010',
        siteId: 'mango',
      }));
    }

    // Upload image attachment for WA broadcast
    const attRes = await apiJson(env.base, mangoCookie, '/api/crm/broadcasts/attachments', {
      method: 'POST',
      body: { filename: 'offer.png', contentType: 'image/png', contentBase64: TINY_PNG_B64 },
    });
    assert.equal(attRes.status, 200);
    const attId = attRes.json.attachment.id;

    // Enqueue first customer via WA chat reference (auto-creates default draft campaign!)
    const enq1 = await apiJson(env.base, mangoCookie, '/api/crm/broadcasts/enqueue', {
      method: 'POST',
      body: {
        customerRef: { waChat: '13055550101@s.whatsapp.net' },
        sourceEntry: 'wa_chat',
      },
    });
    assert.equal(enq1.status, 200);
    assert.equal(enq1.json.added, 1);
    const campAId = enq1.json.campaignId;

    // Duplicate enqueue of customer 1 is idempotent
    const enqDup = await apiJson(env.base, mangoCookie, '/api/crm/broadcasts/enqueue', {
      method: 'POST',
      body: { campaignId: campAId, customerIds: [custIds[0]], sourceEntry: 'profile' },
    });
    assert.equal(enqDup.status, 200);
    assert.equal(enqDup.json.added, 0);
    assert.equal(enqDup.json.alreadyQueued, 1);

    // Enqueue customers 2..12
    const enqRest = await apiJson(env.base, mangoCookie, '/api/crm/broadcasts/enqueue', {
      method: 'POST',
      body: { campaignId: campAId, customerIds: custIds.slice(1, 12), sourceEntry: 'customer_list_batch' },
    });
    assert.equal(enqRest.status, 200);
    assert.equal(enqRest.json.added, 11);

    // Configure Campaign A (WA only, explicit a1, template + image attachment)
    const patchA = await apiJson(env.base, mangoCookie, `/api/crm/broadcasts/campaigns/${campAId}`, {
      method: 'PATCH',
      body: {
        name: '12月VIP群发包A',
        channelMode: 'wa',
        waAccountId: 'a1',
        waText: 'Hi {{firstName}}, holiday VIP deal is open!',
        attachments: [attId],
      },
    });
    assert.equal(patchA.status, 200);

    // Cross-agent isolation: yang cannot view or mutate mango's campaign
    const yangPeek = await apiJson(env.base, yangCookie, `/api/crm/broadcasts/campaigns/${campAId}`);
    assert.equal(yangPeek.status, 403);

    // Create Campaign B (draft, 1 customer) to verify NO-PARALLELISM mutex
    const createB = await apiJson(env.base, mangoCookie, '/api/crm/broadcasts/campaigns', {
      method: 'POST',
      body: { name: '冲突测试包B', channelMode: 'wa', waAccountId: 'a1', waText: 'Hi {{firstName}} from B' },
    });
    const campBId = createB.json.campaign.id;
    await apiJson(env.base, mangoCookie, '/api/crm/broadcasts/enqueue', {
      method: 'POST',
      body: { campaignId: campBId, customerIds: [custIds[12]], sourceEntry: 'customer_list' },
    });

    // Launch Campaign A -> status 'running'
    const startA = await apiJson(env.base, mangoCookie, `/api/crm/broadcasts/campaigns/${campAId}/start`, { method: 'POST', body: {} });
    assert.equal(startA.status, 200);
    assert.equal(startA.json.campaign.status, 'running');

    // Attempt to start Campaign B in parallel -> MUST FAIL 409 PARALLEL_CAMPAIGN_BLOCKED
    const startBWhileRunning = await apiJson(env.base, mangoCookie, `/api/crm/broadcasts/campaigns/${campBId}/start`, { method: 'POST', body: {} });
    assert.equal(startBWhileRunning.status, 409);
    assert.equal(startBWhileRunning.json.code, 'PARALLEL_CAMPAIGN_BLOCKED');

    // Run 1st tick at T0: MUST send EXACTLY 10 customers, then transition Campaign A to 'pending'!
    const tick1 = await env.hub.service.tickBroadcastQueue();
    assert.equal(tick1.waSent, WA_HOURLY_CUSTOMER_LIMIT);
    assert.equal(env.waDispatches.length, 10);
    assert.equal(env.waDispatches[0].text, 'Hi Client1, holiday VIP deal is open!');
    assert.equal(env.waDispatches[0].attachments.length, 1);
    assert.equal(env.waDispatches[0].attachments[0].filename, 'offer.png');

    const detAfterTick1 = await apiJson(env.base, mangoCookie, `/api/crm/broadcasts/campaigns/${campAId}`);
    assert.equal(detAfterTick1.json.campaign.status, 'pending');
    assert.ok(detAfterTick1.json.campaign.nextDispatchAt, 'pending campaign must expose nextDispatchAt');
    assert.equal(detAfterTick1.json.campaign.stats.executed, 10);
    assert.equal(detAfterTick1.json.campaign.stats.waPending, 2);

    // Dashboard WA quota must report 10/10 used, 0 remaining
    const dash1 = await apiJson(env.base, mangoCookie, '/api/crm/broadcasts/dashboard');
    const accA1 = dash1.json.waResources.find((r) => r.accountId === 'a1');
    const accA2 = dash1.json.waResources.find((r) => r.accountId === 'a2');
    assert.ok(accA1);
    assert.ok(accA2, 'account field fallback must populate non-empty accountId');
    assert.equal(accA1.used, 10);
    assert.equal(accA1.remaining, 0);

    // Parallel start of Campaign B while A is 'pending' -> STILL 409 PARALLEL_CAMPAIGN_BLOCKED!
    const startBWhilePending = await apiJson(env.base, mangoCookie, `/api/crm/broadcasts/campaigns/${campBId}/start`, { method: 'POST', body: {} });
    assert.equal(startBWhilePending.status, 409);
    assert.equal(startBWhilePending.json.code, 'PARALLEL_CAMPAIGN_BLOCKED');

    // STOP Campaign A while in 'pending' -> transitions to 'stopped' (editable), executed marks preserved!
    const stopA = await apiJson(env.base, mangoCookie, `/api/crm/broadcasts/campaigns/${campAId}/stop`, { method: 'POST', body: {} });
    assert.equal(stopA.status, 200);
    assert.equal(stopA.json.campaign.status, 'stopped');
    assert.equal(stopA.json.campaign.canEdit, true);

    const detStopped = await apiJson(env.base, mangoCookie, `/api/crm/broadcasts/campaigns/${campAId}`);
    const execItem = detStopped.json.items.find((x) => x.executed);
    const pendingItems = detStopped.json.items.filter((x) => !x.executed);
    assert.ok(execItem, 'already-executed item must exist');
    assert.equal(pendingItems.length, 2);

    // Already-executed item CANNOT be edited or removed!
    const editExecRes = await apiJson(env.base, mangoCookie, `/api/crm/broadcasts/items/${execItem.id}`, {
      method: 'PATCH',
      body: { customWaText: 'should fail' },
    });
    assert.equal(editExecRes.status, 400);
    assert.equal(editExecRes.json.code, 'ITEM_ALREADY_EXECUTED');

    const rmExecRes = await apiJson(env.base, mangoCookie, `/api/crm/broadcasts/items/${execItem.id}`, { method: 'DELETE' });
    assert.equal(rmExecRes.status, 400);
    assert.equal(rmExecRes.json.code, 'ITEM_ALREADY_EXECUTED');

    // Unexecuted item CAN be customized, and 13th customer CAN be added to stopped campaign!
    const customItem = pendingItems[0];
    const editPendRes = await apiJson(env.base, mangoCookie, `/api/crm/broadcasts/items/${customItem.id}`, {
      method: 'PATCH',
      body: { customWaText: 'Special custom note for {{firstName}}!' },
    });
    assert.equal(editPendRes.status, 200);
    assert.equal(editPendRes.json.item.hasCustomContent, true);
    assert.match(editPendRes.json.item.previewWaText, /^Special custom note for Client11!$/);

    const enq13 = await apiJson(env.base, mangoCookie, '/api/crm/broadcasts/enqueue', {
      method: 'POST',
      body: { campaignId: campAId, customerIds: [custIds[12]], sourceEntry: 'email_thread' },
    });
    assert.equal(enq13.status, 200);
    assert.equal(enq13.json.added, 1);

    // Resume Campaign A after only 5 minutes -> quota still 10/10, 0 sent, stays pending
    env.advanceMs(5 * 60 * 1000);
    const resumeA = await apiJson(env.base, mangoCookie, `/api/crm/broadcasts/campaigns/${campAId}/start`, { method: 'POST', body: {} });
    assert.equal(resumeA.status, 200);
    const tickEarly = await env.hub.service.tickBroadcastQueue();
    assert.equal(tickEarly.waSent, 0);
    assert.equal(env.waDispatches.length, 10);

    // Advance past 60-minute rolling window (+56 min -> T0 + 61 min) -> sends ONLY remaining 3, NEVER double-sends first 10 -> AUTO ARCHIVES!
    env.advanceMs(56 * 60 * 1000);
    const tick2 = await env.hub.service.tickBroadcastQueue();
    assert.equal(tick2.waSent, 3);
    assert.equal(tick2.archived, 1);
    assert.equal(env.waDispatches.length, 13, 'must never re-send the 10 already-executed customers');
    assert.equal(env.waDispatches[10].text, 'Special custom note for Client11!');

    // Verify Campaign A is now READ-ONLY ARCHIVED (never deleted, immutable)
    const detArchived = await apiJson(env.base, mangoCookie, `/api/crm/broadcasts/campaigns/${campAId}`);
    assert.equal(detArchived.json.campaign.status, 'archived');
    assert.equal(detArchived.json.campaign.readOnly, true);
    assert.equal(detArchived.json.campaign.canEdit, false);
    assert.ok(detArchived.json.campaign.archivedAt);
    assert.equal(detArchived.json.campaign.stats.executed, 13);

    const patchArchived = await apiJson(env.base, mangoCookie, `/api/crm/broadcasts/campaigns/${campAId}`, {
      method: 'PATCH',
      body: { name: '篡改归档' },
    });
    assert.equal(patchArchived.status, 400);
    const startArchived = await apiJson(env.base, mangoCookie, `/api/crm/broadcasts/campaigns/${campAId}/start`, { method: 'POST', body: {} });
    assert.equal(startArchived.status, 400);
    assert.equal(startArchived.json.code, 'CAMPAIGN_ARCHIVED');
    const delArchived = await apiJson(env.base, mangoCookie, `/api/crm/broadcasts/campaigns/${campAId}`, { method: 'DELETE' });
    assert.equal(delArchived.status, 400);
    assert.equal(delArchived.json.code, 'ARCHIVE_IMMUTABLE');

    // Customer marks API reports executedCount = 1 for all 13 customers
    const marksRes = await apiJson(env.base, mangoCookie, '/api/crm/broadcasts/marks');
    assert.equal(marksRes.json.marks[custIds[0]].executedCount, 1);
    assert.equal(marksRes.json.marks[custIds[12]].executedCount, 1);

    // Now that Campaign A is archived, Campaign B can start freely!
    const startBNow = await apiJson(env.base, mangoCookie, `/api/crm/broadcasts/campaigns/${campBId}/start`, { method: 'POST', body: {} });
    assert.equal(startBNow.status, 200);
  } finally {
    await env.close();
    cleanupDir(dir);
  }
});

test('broadcast unlimited Email rate + attachments + suppression hard-lock + PII masking + health audit', async () => {
  const dir = makeTempDir();
  const env = await startBroadcastTestEnv(dir);
  try {
    const mangoCookie = await loginCookie(env.base, 'mango', 'MangoPass123!');

    // Seed 15 email customers (>10/hr WA limit to prove Email has NO hourly cap!)
    const custIds = [];
    for (let i = 1; i <= 15; i++) {
      custIds.push(seedCustomer(env.hub, {
        name: `Buyer${i} Rivera`,
        firstName: `Buyer${i}`,
        lastName: 'Rivera',
        phone: null,
        email: `buyer${i}@example.com`,
        storeId: 's0010',
        siteId: 'mango',
      }));
    }

    // Suppress customer #15 (hard-lock must skip without calling Cloudflare Email)
    const supRes = await apiJson(env.base, mangoCookie, '/api/crm/emails/suppression', {
      method: 'POST',
      body: { email: 'buyer15@example.com', customerId: custIds[14], storeId: 's0010', suppressed: true, reason: 'user_unsubscribed' },
    });
    assert.equal(supRes.status, 200);

    // Upload image attachment for email broadcast
    const attRes = await apiJson(env.base, mangoCookie, '/api/crm/broadcasts/attachments', {
      method: 'POST',
      body: { filename: 'flyer.png', contentType: 'image/png', contentBase64: TINY_PNG_B64 },
    });
    assert.equal(attRes.status, 200);

    // Create Email-only campaign
    const campRes = await apiJson(env.base, mangoCookie, '/api/crm/broadcasts/campaigns', {
      method: 'POST',
      body: {
        name: '15人邮件不限速群发',
        channelMode: 'email',
        emailStoreId: 's0010',
        emailAgentEnName: 'Jessica',
        emailSubject: 'Exclusive offer for {{firstName}} at {{storeDomain}}',
        emailBody: 'Hi {{firstName}},\n\nHere is your private restock catalog.',
        attachments: [attRes.json.attachment.id],
      },
    });
    const campId = campRes.json.campaign.id;

    await apiJson(env.base, mangoCookie, '/api/crm/broadcasts/enqueue', {
      method: 'POST',
      body: { campaignId: campId, customerIds: custIds, sourceEntry: 'customer_list_batch' },
    });

    // Enable PII masking BEFORE viewing/starting to verify masked display + real server-side delivery!
    env.hub.service.updatePiiPolicyByAdmin({ maskingEnabled: true, crossSiteIsolated: false }, 'admin');
    const maskedDetail = await apiJson(env.base, mangoCookie, `/api/crm/broadcasts/campaigns/${campId}`);
    assert.equal(maskedDetail.status, 200);
    assert.ok(maskedDetail.json.items[0].primaryEmail.includes('*'), 'email must be masked in API response when PII masking is enabled');

    const startRes = await apiJson(env.base, mangoCookie, `/api/crm/broadcasts/campaigns/${campId}/start`, { method: 'POST', body: {} });
    assert.equal(startRes.status, 200);

    // Single tick sends ALL 14 unsuppressed emails immediately (no 10/hr cap!), skips #15, auto-archives!
    const tick = await env.hub.service.tickBroadcastQueue();
    assert.equal(tick.emailSent, 14);
    assert.equal(tick.archived, 1);
    assert.equal(env.cfEmails.length, 14);
    assert.deepEqual(env.cfEmails[0].body.to, ['buyer1@example.com']);
    assert.equal(env.cfEmails[0].body.subject, 'Exclusive offer for Buyer1 at dalhoben.com');
    assert.equal(env.cfEmails[0].body.attachments.length, 1);
    assert.equal(env.cfEmails[0].body.attachments[0].filename, 'flyer.png');

    const finalDet = await apiJson(env.base, mangoCookie, `/api/crm/broadcasts/campaigns/${campId}`);
    assert.equal(finalDet.json.campaign.status, 'archived');
    assert.equal(finalDet.json.campaign.stats.emailSent, 14);
    assert.equal(finalDet.json.campaign.stats.skipped, 1);
    const skippedItem = finalDet.json.items.find((x) => x.customerId === custIds[14]);
    assert.equal(skippedItem.emailStatus, 'skipped');

    // Health audit passes cleanly on populated broadcast DB
    const audit = auditCrmDb(dir);
    assert.equal(audit.errors.length, 0, `health-audit reported errors: ${JSON.stringify(audit.errors)}`);
  } finally {
    await env.close();
    cleanupDir(dir);
  }
});
