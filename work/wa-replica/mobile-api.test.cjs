const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const siteApi = require('./site-api.cjs');
const openwaLink = require('./openwa-link.cjs');
const { createApnsService, signApnsJwt } = require('./apns-push.cjs');
const { createMobileApi, compareSemver, isWithinForceUpdateWindow } = require('./mobile-api.cjs');
const { createCrmHubApi } = require('./crm-hub-api.cjs');
const { signPostHeaders } = require('./crm-hub-shared.cjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeEcP256Pem() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey,
  };
}

function httpReq(server, method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const data = body === undefined ? null : (typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1',
      port: addr.port,
      method,
      path: urlPath,
      headers: {
        ...(data && !headers['Content-Type'] ? { 'Content-Type': 'application/json' } : {}),
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

test('APNs ES256 JWT signs IEEE-P1363 raw R||S signature verifiable with public key', () => {
  const { privateKeyPem, publicKey } = makeEcP256Pem();
  const jwt = signApnsJwt({ keyId: 'KEY1234567', teamId: 'TEAM123456', privateKeyPem, nowMs: 1700000000000 });
  const parts = jwt.split('.');
  assert.equal(parts.length, 3);
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  assert.deepEqual(header, { alg: 'ES256', kid: 'KEY1234567' });
  assert.deepEqual(claims, { iss: 'TEAM123456', iat: 1700000000 });
  const sig = Buffer.from(parts[2], 'base64url');
  assert.equal(sig.length, 64, 'ES256 IEEE-P1363 signature must be 64 bytes');
  const ok = crypto.verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'), { key: publicKey, dsaEncoding: 'ieee-p1363' }, sig);
  assert.equal(ok, true);
});

test('APNs registry reassigns shared device token on account switch and prunes 410 tokens', async () => {
  const dir = makeTempDir('wa-apns-test-');
  const { privateKeyPem } = makeEcP256Pem();
  const p8Path = path.join(dir, 'apns-key.p8');
  fs.writeFileSync(p8Path, privateKeyPem);
  fs.writeFileSync(path.join(dir, 'apns.env'), [
    'APNS_KEY_ID=ABC1234567',
    'APNS_TEAM_ID=DEF9876543',
    'APNS_BUNDLE_ID=com.lunhuiyan.wadesk',
    `APNS_KEY_PATH=${p8Path}`,
    'APNS_ENV=production',
  ].join('\n'));

  const sentRequests = [];
  let nextStatus = 200;
  let nextReason = '';
  const apns = createApnsService({
    dir,
    transport: {
      async send(req) {
        sentRequests.push(req);
        return { status: nextStatus, reason: nextReason };
      },
      close() {},
    },
  });
  try {
    const tokenA = 'a'.repeat(64);
    apns.registerDevice({ deviceToken: tokenA, userId: 1, username: 'alice', site: 'alice', environment: 'sandbox' });
    assert.equal(apns.listDevicesForSite('alice').length, 1);

    // Reassigning same phone token to bob must remove it from alice immediately.
    apns.registerDevice({ deviceToken: tokenA, userId: 2, username: 'bob', site: 'bob', environment: 'production', mutedGroups: true });
    assert.equal(apns.listDevicesForSite('alice').length, 0);
    assert.equal(apns.listDevicesForSite('bob').length, 1);

    // Group message skipped when mutedGroups=true
    const skipped = await apns.notifyIncomingMessage({ siteId: 'bob', chatId: '1203630001@g.us', body: 'group hi', isGroup: true });
    assert.equal(skipped.sent, 0);
    assert.equal(sentRequests.length, 0);

    // Direct message sends over production host
    const okRes = await apns.notifyIncomingMessage({ siteId: 'bob', account: 'wa1', chatId: '15551234567@c.us', messageId: 'm1', title: 'John', body: 'Hello price?', badge: 3 });
    assert.equal(okRes.sent, 1);
    assert.equal(sentRequests.length, 1);
    assert.equal(sentRequests[0].origin, 'https://api.push.apple.com');
    assert.equal(sentRequests[0].path, `/3/device/${tokenA}`);
    assert.equal(sentRequests[0].headers['apns-topic'], 'com.lunhuiyan.wadesk');
    assert.equal(sentRequests[0].body.aps.badge, 3);
    assert.equal(sentRequests[0].body.chatId, '15551234567@c.us');

    // 410 Unregistered automatically prunes stale token
    nextStatus = 410;
    nextReason = 'Unregistered';
    const staleRes = await apns.notifyIncomingMessage({ siteId: 'bob', chatId: '15551234567@c.us', body: 'again' });
    assert.equal(staleRes.sent, 0);
    assert.equal(apns.listDevicesForSite('bob').length, 0);
  } finally {
    apns.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Mobile API end-to-end: login Bearer auth, chats/groups split, live hook overlay + APNs + SSE + customer card + logout', async () => {
  const dir = makeTempDir('wa-mobile-e2e-');
  const { privateKeyPem } = makeEcP256Pem();
  const p8Path = path.join(dir, 'apns-key.p8');
  const hookSecret = 's'.repeat(40);
  fs.writeFileSync(p8Path, privateKeyPem);
  fs.writeFileSync(path.join(dir, 'apns.env'), [
    'APNS_KEY_ID=K123456789',
    'APNS_TEAM_ID=T987654321',
    'APNS_BUNDLE_ID=com.lunhuiyan.wadesk',
    `APNS_KEY_PATH=${p8Path}`,
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'openwa-alice.env'), [
    'OPENWA_BASE_URL=http://127.0.0.1:2785',
    'OPENWA_API_KEY=test-api-key',
    'OPENWA_HOOK_URL=http://127.0.0.1:8080/api/wa/hook',
    `OPENWA_HOOK_SECRET=${hookSecret}`,
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'mobile-version.json'), JSON.stringify({
    ios: { latestVersion: '0.2.0', minSupportedVersion: '0.1.0', buildNumber: 5, releaseNotes: 'Initial iOS beta', installUrl: 'https://testflight.apple.com/join/demo' },
  }));

  const apnsCalls = [];
  const apns = createApnsService({
    dir,
    transport: {
      async send(req) {
        apnsCalls.push(req);
        return { status: 200, reason: '' };
      },
      close() {},
    },
  });
  const site = siteApi.create({ dir, siteId: 'alice' });
  await site.auth.createUser({ username: 'alice', name: 'Alice', role: 'agent', site: 'alice', password: 'Password123', mustChange: false });
  await site.auth.createUser({ username: 'techops', name: 'Tech', role: 'tech', password: 'Password123', mustChange: false });

  // Seed persisted PC site doc (1 direct customer + 1 group chat)
  await site.writeDocInternal({
    baseVersion: 0,
    by: 'alice',
    set: {
      waCursor: 0,
      accounts: [{ id: 'wa1', name: 'Main WA', phone: '15550000001' }],
      'customers/c1': { id: 'c1', waChat: '15551112222@c.us', account: 'wa1', name: 'VIP Client', phone: '15551112222', unread: 1, pinned: true, tags: ['VIP'], tier: 'A', status: 'organic', notes: 'Likes fast shipping' },
      'customers/g1': { id: 'g1', waChat: '120363999888@g.us', account: 'wa1', name: 'Factory Group', isGroup: true, unread: 2 },
      'messages/c1': [{ id: 'm0', waId: 'wa_m0', side: 'in', text: 'Hi there', translation: '你好', translatedTo: 'zh', ts: 1700000001000 }],
      'messages/g1': [{ id: 'gm0', waId: 'wa_gm0', side: 'in', text: 'Batch ready', senderName: 'Boss', ts: 1700000002000 }],
      tasks: [],
    },
  });

  const waLink = openwaLink.create({ dir, siteId: 'alice', site, apnsPush: apns, sync: { every: 0, pause: 0, delay: 0 } });
  await waLink.store.addAccount('wa1', 'sess_1', 'hook_1', '1');
  const mobile = createMobileApi({ dir, siteId: 'alice', site, waLink, apnsPush: apns });

  const server = http.createServer(async (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (mobile.isMobileRoute(pathname)) return mobile.handle(req, res, pathname);
    if (pathname.startsWith('/api/wa/')) return waLink.handle(req, res, pathname);
    return site.handle(req, res, pathname);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  try {
    // 1. Version endpoint (public, semver checks)
    const verForce = await httpReq(server, 'GET', '/api/mobile/version?platform=ios&current=0.0.9');
    assert.equal(verForce.status, 200);
    assert.equal(verForce.json.forceUpdate, true);
    assert.equal(verForce.json.updateAvailable, true);
    assert.equal(compareSemver('0.2.0', '0.1.9') > 0, true);

    // 2. Tech login refused on mobile; agent login succeeds with Bearer token
    const techLogin = await httpReq(server, 'POST', '/api/mobile/auth/login', { body: { username: 'techops', password: 'Password123' } });
    assert.equal(techLogin.status, 403);

    const login = await httpReq(server, 'POST', '/api/mobile/auth/login', { body: { username: 'alice', password: 'Password123' } });
    assert.equal(login.status, 200);
    assert.equal(login.json.site, 'alice');
    const authHeaders = { Authorization: `Bearer ${login.json.token}` };

    // Bearer token must NOT work on /tech/api/* routes
    const techProbe = await httpReq(server, 'GET', '/tech/api/auth/session', { headers: authHeaders });
    assert.equal(techProbe.status, 200);
    assert.equal(techProbe.json.user, null);

    // Bearer token DOES work on existing /api/wa/status
    const waStatus = await httpReq(server, 'GET', '/api/wa/status', { headers: authHeaders });
    assert.equal(waStatus.status, 200);

    // 3. Register APNs device token
    const devTok = 'b'.repeat(64);
    const reg = await httpReq(server, 'POST', '/api/mobile/push/register', { headers: authHeaders, body: { deviceToken: devTok, environment: 'sandbox', deviceName: 'iPhone 16 Pro' } });
    assert.equal(reg.status, 200);
    assert.equal(reg.json.apnsConfigured, true);

    // 4. Open SSE stream BEFORE sending live OpenWA hook
    const sseReceived = [];
    const sseReady = new Promise((resolve, reject) => {
      const addr = server.address();
      const sreq = http.request({ host: '127.0.0.1', port: addr.port, method: 'GET', path: '/api/mobile/stream?after=0', headers: authHeaders }, sres => {
        if (sres.statusCode !== 200) return reject(new Error(`SSE status ${sres.statusCode}`));
        sres.setEncoding('utf8');
        let buf = '';
        sres.on('data', chunk => {
          buf += chunk;
          const frames = buf.split('\n\n');
          buf = frames.pop();
          for (const frame of frames) {
            if (frame.includes('event: ready')) resolve(sreq);
            if (frame.includes('event: wa')) sseReceived.push(frame);
          }
        });
      });
      sreq.on('error', reject);
      sreq.end();
    });
    const sseReq = await sseReady;

    // 5. Deliver signed OpenWA webhook message.received while PC Web is completely closed
    const hookBody = JSON.stringify({
      event: 'message.received',
      sessionId: 'sess_1',
      idempotencyKey: 'evt_live_1',
      timestamp: new Date(1700000099000).toISOString(),
      data: {
        id: 'wa_live_1',
        chatId: '15551112222@c.us',
        from: '15551112222@c.us',
        fromMe: false,
        pushName: 'VIP Client',
        type: 'chat',
        body: 'Can you quote 500 units?',
      },
    });
    const sig = 'sha256=' + crypto.createHmac('sha256', hookSecret).update(hookBody).digest('hex');
    const hookRes = await httpReq(server, 'POST', '/api/wa/hook', {
      headers: { 'Content-Type': 'application/json', 'x-openwa-signature': sig },
      body: hookBody,
    });
    assert.equal(hookRes.status, 200);

    // Wait briefly for async APNs push & SSE flush
    await new Promise(r => setTimeout(r, 120));
    sseReq.destroy();

    assert.equal(apnsCalls.length, 1, 'live inbound webhook must trigger APNs push');
    assert.equal(apnsCalls[0].origin, 'https://api.sandbox.push.apple.com');
    assert.equal(apnsCalls[0].body.chatId, '15551112222@c.us');
    assert.equal(apnsCalls[0].body.aps.alert.body, 'Can you quote 500 units?');
    assert.equal(sseReceived.length >= 1, true, 'SSE stream must push live event immediately');

    // 6. Verify /api/mobile/chats separates direct vs group tabs and includes live hook message!
    const directChats = await httpReq(server, 'GET', '/api/mobile/chats?tab=all', { headers: authHeaders });
    assert.equal(directChats.status, 200);
    assert.equal(directChats.json.chats.length, 1);
    assert.equal(directChats.json.chats[0].chatId, '15551112222@c.us');
    assert.equal(directChats.json.chats[0].lastMessageText, 'Can you quote 500 units?');
    assert.equal(directChats.json.groupUnreadCount, 2);

    const groupChats = await httpReq(server, 'GET', '/api/mobile/chats?tab=groups', { headers: authHeaders });
    assert.equal(groupChats.status, 200);
    assert.equal(groupChats.json.chats.length, 1);
    assert.equal(groupChats.json.chats[0].isGroup, true);

    // 7. Verify /api/mobile/chats/:chatId/messages returns both persisted translated msg AND live hook msg
    const msgs = await httpReq(server, 'GET', '/api/mobile/chats/15551112222@c.us/messages?limit=50', { headers: authHeaders });
    assert.equal(msgs.status, 200);
    assert.equal(msgs.json.messages.length, 2);
    assert.equal(msgs.json.messages[0].translation, '你好');
    assert.equal(msgs.json.messages[1].text, 'Can you quote 500 units?');

    // 8. Update customer card + add task via PATCH /api/mobile/customers/:id and verify persisted in site doc
    const patched = await httpReq(server, 'PATCH', '/api/mobile/customers/15551112222@c.us', {
      headers: authHeaders,
      body: { notes: 'Updated on iPhone', tier: 'S', tags: ['VIP', 'Urgent'], addTask: { title: 'Send PDF quote', due: '2026-12-25' } },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.customer.tier, 'S');
    assert.equal(patched.json.tasks.length, 1);
    const pcSnap = await site.readDocInternal(['customers', 'tasks']);
    assert.equal(pcSnap.data.customers[0].notes, 'Updated on iPhone');
    assert.equal(pcSnap.data.tasks.length, 1);

    // 8b. Follow-up complete + next task, close/reopen engagement, recontact ack, order tracking & workspace meta
    const firstTaskId = patched.json.tasks[0].id;
    const completed = await httpReq(server, 'PATCH', '/api/mobile/customers/15551112222@c.us', {
      headers: authHeaders,
      body: { completeTaskId: firstTaskId, outcome: '客户已确认意向', nextTask: { title: '核对付款截图', due: '2026-12-28' } },
    });
    assert.equal(completed.status, 200);
    assert.equal(completed.json.tasks.length, 2);
    assert.equal(completed.json.tasks.some(t => t.id === firstTaskId && t.done), true);

    const addedOrder = await httpReq(server, 'PATCH', '/api/mobile/customers/15551112222@c.us', {
      headers: authHeaders,
      body: { orderOp: { action: 'add', number: '#US-9001', store: 'dalhoben.com', amount: '380.00' } },
    });
    assert.equal(addedOrder.status, 200);
    assert.equal(addedOrder.json.orders.length, 1);
    const ordId = addedOrder.json.orders[0].id;

    const shippedOrder = await httpReq(server, 'PATCH', '/api/mobile/customers/15551112222@c.us', {
      headers: authHeaders,
      body: { orderOp: { action: 'advance', orderId: ordId } },
    });
    assert.equal(shippedOrder.status, 200);
    assert.equal(shippedOrder.json.orders[0].shipping, 'shipped');

    const closed = await httpReq(server, 'PATCH', '/api/mobile/customers/15551112222@c.us', {
      headers: authHeaders,
      body: { closeEngagement: { reason: '已成交下单', syncStatus: 'converted' } },
    });
    assert.equal(closed.status, 200);
    assert.equal(closed.json.customer.engagement, 'closed');
    assert.equal(closed.json.customer.customerStatus, 'converted');

    const reopened = await httpReq(server, 'PATCH', '/api/mobile/customers/15551112222@c.us', {
      headers: authHeaders,
      body: { reopenEngagement: true, ackRecontact: true },
    });
    assert.equal(reopened.status, 200);
    assert.equal(reopened.json.customer.engagement, 'open');
    assert.equal(reopened.json.customer.reactivatedCount, 1);

    const metaSaved = await httpReq(server, 'POST', '/api/mobile/workspace/meta', {
      headers: authHeaders,
      body: { createTag: { id: 'tag_ios_vip1', name: '高客单', color: 'crimson' }, createChatGroup: { id: 'cg_ios_vip1', name: '重点大客', color: 'blue' }, setRepName: { account: 'wa1', repName: 'Jessica' } },
    });
    assert.equal(metaSaved.status, 200);
    assert.equal(metaSaved.json.createdTag.id, 'tag_ios_vip1');
    assert.ok(metaSaved.json.createdTag.group, 'iOS-created tag must bind to a private tagGroup id for PC Web parity');
    assert.equal(metaSaved.json.createdChatGroup.id, 'cg_ios_vip1');

    const docAfterTag = await site.readDocInternal(['tags', 'tagGroups']);
    assert.equal(
      docAfterTag.data.tagGroups.some(g => g.id === metaSaved.json.createdTag.group && g.scope === 'private'),
      true,
      'private tagGroup must exist in site doc so PC Web renders mobile-created tags'
    );

    const chatsWithTags = await httpReq(server, 'GET', '/api/mobile/chats?tab=all', { headers: authHeaders });
    assert.equal(chatsWithTags.status, 200);
    assert.equal(
      Array.isArray(chatsWithTags.json.tags) && chatsWithTags.json.tags.some(t => t.id === 'tag_ios_vip1' && t.name === '高客单' && t.color === 'crimson'),
      true,
      '/api/mobile/chats must include normalized tag definitions for atomic iOS hydration'
    );

    const wsMeta = await httpReq(server, 'GET', '/api/mobile/workspace', { headers: authHeaders });
    assert.equal(wsMeta.status, 200);
    assert.equal(wsMeta.json.tags.some(t => t.id === 'tag_ios_vip1' && t.name === '高客单'), true);
    assert.equal(wsMeta.json.chatGroups.some(g => g.id === 'cg_ios_vip1' && g.name === '重点大客'), true);
    assert.equal(wsMeta.json.repNamesByAccount.wa1, 'Jessica');
    assert.equal((wsMeta.json.ordersByCustomer.c1 || []).length, 1);
    assert.equal(wsMeta.json.accounts.some(a => a.account === 'wa1'), true);
    assert.equal(wsMeta.json.notesByChat['15551112222@c.us'], 'Updated on iPhone');

    const createdCust = await httpReq(server, 'POST', '/api/mobile/customers', {
      headers: authHeaders,
      body: { phone: '+17875559999', name: 'Luis PR', source: '广告投流', country: '波多黎各' },
    });
    assert.equal(createdCust.status, 201);
    assert.equal(createdCust.json.customer.waChat, '17875559999@c.us');

    const wsMeta2 = await httpReq(server, 'GET', '/api/mobile/workspace', { headers: authHeaders });
    assert.equal(wsMeta2.status, 200);
    assert.equal(wsMeta2.json.countryByChat['17875559999@c.us'], '波多黎各');

    await httpReq(server, 'PATCH', '/api/mobile/customers/17875559999@c.us', {
      headers: authHeaders,
      body: { archived: true },
    });
    const archivedList = await httpReq(server, 'GET', '/api/mobile/chats?tab=archived&limit=500', { headers: authHeaders });
    assert.equal(archivedList.status, 200);
    assert.equal(archivedList.json.chats.some(c => c.chatId === '17875559999@c.us' && c.archived), true);

    // 8b. Migrated (account-handoff) customer preserves handoff divider, legacyAccount, mediaAccount, and supports local-only delete
    const snapBeforeHandoff = await site.readDocInternal(['accounts']);
    await site.writeDocInternal({
      baseVersion: snapBeforeHandoff.version,
      by: 'alice',
      set: {
        accounts: [
          { id: 'wa_old', name: 'Old Main', number: '+13032461035' },
          { id: 'wa1', name: 'Main WA', phone: '+15550000001' },
        ],
        'customers/c_mig': {
          id: 'c_mig',
          waChat: '17192106637@c.us',
          account: 'wa1',
          migratedFromAccount: 'wa_old',
          name: 'Aarron',
          phone: '+17192106637',
          tier: 'S',
          status: 'converted',
        },
        'messages/c_mig': [
          { id: 'm_leg_1', wa: 'wa_leg_1', side: 'in', text: 'Old inquiry', legacyAccount: 'wa_old', ts: 1700000001000 },
          { id: 'm_leg_2', wa: 'wa_leg_2', side: 'out', type: 'image', text: 'Old packing photo', media: { kind: 'image', filename: 'pack.jpg' }, ts: 1700000002000 },
          { id: 'handoff_wa_old_wa1', side: 'sys', type: 'handoff', fromAccount: 'wa_old', toAccount: 'wa1', text: '已切换至新号码继续沟通 · 以上为旧号历史记录', ts: 1700000003000 },
        ],
      },
    });

    const migChatList = await httpReq(server, 'GET', '/api/mobile/chats?tab=all&limit=500', { headers: authHeaders });
    const migSummary = migChatList.json.chats.find(c => c.chatId === '17192106637@c.us');
    assert.ok(migSummary, 'migrated customer should appear in chat list');
    assert.equal(migSummary.lastMessageText, 'Old packing photo', 'lastMessageText must skip trailing handoff divider');

    const migMsgsRes = await httpReq(server, 'GET', '/api/mobile/chats/17192106637%40c.us/messages?limit=50', { headers: authHeaders });
    assert.equal(migMsgsRes.status, 200);
    assert.equal(migMsgsRes.json.messages.length, 3);
    assert.equal(migMsgsRes.json.messages[0].legacyAccount, 'wa_old');
    assert.equal(migMsgsRes.json.messages[1].legacyAccount, 'wa_old', 'pre-divider message inherits legacyAccount automatically');
    assert.equal(migMsgsRes.json.messages[1].mediaAccount, 'wa_old', 'pre-divider media inherits old mediaAccount');
    assert.equal(migMsgsRes.json.messages[2].type, 'handoff');
    assert.equal(migMsgsRes.json.messages[2].handoff.fromAccountName, 'Old Main');
    assert.equal(migMsgsRes.json.messages[2].handoff.toAccountName, 'Main WA');

    // Local-only delete removes legacy message from site doc without touching handoff divider
    const delLocalRes = await httpReq(server, 'PATCH', '/api/mobile/customers/17192106637@c.us', {
      headers: authHeaders,
      body: { deleteMessageIds: ['m_leg_1'] },
    });
    assert.equal(delLocalRes.status, 200);
    const migAfterDel = await httpReq(server, 'GET', '/api/mobile/chats/17192106637%40c.us/messages?limit=50', { headers: authHeaders });
    assert.equal(migAfterDel.json.messages.length, 2);
    assert.equal(migAfterDel.json.messages[0].id, 'm_leg_2');
    assert.equal(migAfterDel.json.messages[1].type, 'handoff');

    // 9. Muted chat and fromMe=true webhooks must NOT fire APNs pushes
    await waLink.store.keepChat('wa1', '15551112222@c.us', 1700000100, true, false, false, true, 1);
    const mutedBody = JSON.stringify({
      event: 'message.received',
      sessionId: 'sess_1',
      idempotencyKey: 'evt_live_muted',
      timestamp: new Date(1700000101000).toISOString(),
      data: { id: 'wa_live_muted', chatId: '15551112222@c.us', from: '15551112222@c.us', fromMe: false, type: 'chat', body: 'Muted msg' },
    });
    const mutedSig = 'sha256=' + crypto.createHmac('sha256', hookSecret).update(mutedBody).digest('hex');
    const mutedRes = await httpReq(server, 'POST', '/api/wa/hook', { headers: { 'Content-Type': 'application/json', 'x-openwa-signature': mutedSig }, body: mutedBody });
    assert.equal(mutedRes.status, 200);
    await new Promise(r => setTimeout(r, 80));
    assert.equal(apnsCalls.length, 1, 'muted chat must not trigger APNs push');

    // 10. Logout revokes Bearer token AND unregisters device token
    const out = await httpReq(server, 'POST', '/api/mobile/auth/logout', { headers: authHeaders, body: { deviceToken: devTok } });
    assert.equal(out.status, 200);
    assert.equal(apns.listDevicesForSite('alice').length, 0);
    const afterOut = await httpReq(server, 'GET', '/api/mobile/auth/me', { headers: authHeaders });
    assert.equal(afterOut.status, 401);
  } finally {
    mobile.close();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    waLink.close();
    site.close();
    apns.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CRM Hub dispatches APNs push notifications for ALL CRM notification types with strict owner isolation', async () => {
  const dir = makeTempDir('wa-crm-apns-test-');
  const { privateKeyPem } = makeEcP256Pem();
  const keyPath = path.join(dir, 'apns-key.p8');
  fs.writeFileSync(keyPath, privateKeyPem, 'utf8');
  fs.writeFileSync(
    path.join(dir, 'apns.env'),
    `APNS_KEY_ID=736C3UPY2W\nAPNS_TEAM_ID=T65FY93YZW\nAPNS_BUNDLE_ID=com.lunhuiyan.wadesk\nAPNS_KEY_PATH=${keyPath}\nAPNS_ENV=production\n`,
    'utf8'
  );

  const apnsCalls = [];
  const fakeTransport = {
    async send(req) {
      apnsCalls.push(req);
      return { status: 200, reason: '', body: null };
    },
    close() {},
  };

  const site = siteApi.create({ dir, siteId: 'master' });
  const apns = createApnsService({ dir, transport: fakeTransport });
  const crmHub = createCrmHubApi({
    dir,
    site,
    apnsPush: apns,
    options: {
      enableTimers: false,
      omsSecret: 'test-oms-apns-secret',
      storefrontSecret: 'test-sf-apns-secret',
    },
  });

  const server = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (crmHub.isHubRoute(pathname)) return crmHub.handle(req, res, pathname);
    if (pathname.startsWith('/api/site/') || pathname.startsWith('/api/auth/') || pathname.startsWith('/tech/api/')) {
      return site.handle(req, res, pathname);
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  try {
    await site.auth.createUser({ username: 'admin', password: 'AdminPass123!', name: '主管', role: 'admin', mustChange: false });
    await site.auth.createUser({ username: 'tech', password: 'TechPass123!', name: '运维', role: 'tech', mustChange: false });
    await site.auth.createUser({ username: 'mango', password: 'MangoPass123!', name: '芒果', role: 'agent', site: 'mango', mustChange: false });
    await site.auth.createUser({ username: 'yang', password: 'YangPass123!', name: '杨', role: 'agent', site: 'yang', mustChange: false });
    const usersByName = new Map(site.auth.listUsers().map(u => [u.username, u]));
    const adminUser = usersByName.get('admin');
    const techUser = usersByName.get('tech');
    const mangoUser = usersByName.get('mango');
    const yangUser = usersByName.get('yang');

    crmHub.service.setUserBoundStoreIds('mango', ['s0010']);
    crmHub.service.setUserBoundStoreIds('yang', ['s0006']);

    const mangoTok = '1'.repeat(64);
    const yangTok = '2'.repeat(64);
    const adminTok = '3'.repeat(64);
    const techTok = '4'.repeat(64);

    apns.registerDevice({ deviceToken: mangoTok, userId: mangoUser.id, username: 'mango', site: 'mango', platform: 'ios', environment: 'production', bundleId: 'com.lunhuiyan.wadesk' });
    apns.registerDevice({ deviceToken: yangTok, userId: yangUser.id, username: 'yang', site: 'yang', platform: 'ios', environment: 'production', bundleId: 'com.lunhuiyan.wadesk' });
    apns.registerDevice({ deviceToken: adminTok, userId: adminUser.id, username: 'admin', site: 'master', platform: 'ios', environment: 'production', bundleId: 'com.lunhuiyan.wadesk' });
    apns.registerDevice({ deviceToken: techTok, userId: techUser.id, username: 'tech', site: 'master', platform: 'ios', environment: 'production', bundleId: 'com.lunhuiyan.wadesk' });

    // 1. OMS paid order >= $1,000 triggers S-tier auto-upgrade notification -> MUST push APNs to mango & admin (NOT yang / tech)
    const omsEnvelope = JSON.stringify({
      eventType: 'hq.order.upserted',
      id: 'oms_s_vip_1',
      recordKind: 'order',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      orderNumber: '#DH-VIP-9001',
      orderStatus: 'paid',
      fulfillmentStatus: 'unfulfilled',
      amount: '1250.00',
      customerIdentity: { phone: '(787) 674-4579', email: 'vip.gianna@example.com', name: 'Gianna VIP' },
      updatedAt: new Date().toISOString(),
    });
    const omsRes = await httpReq(server, 'POST', '/api/oms-sync/events', {
      headers: { 'Content-Type': 'application/json', ...signPostHeaders('test-oms-apns-secret', omsEnvelope, 'evt_oms_svip_1') },
      body: omsEnvelope,
    });
    assert.equal(omsRes.status, 200);
    await new Promise(r => setTimeout(r, 80));

    const tierCalls = apnsCalls.filter(c => c.body?.kind === 'tier_auto_upgraded');
    assert.equal(tierCalls.length, 2, 'S-tier auto-upgrade must push to mango and admin only');
    const tierTargets = tierCalls.map(c => c.path).sort();
    assert.deepEqual(tierTargets, [`/3/device/${mangoTok}`, `/3/device/${adminTok}`]);
    assert.equal(tierCalls.some(c => c.path.includes(yangTok) || c.path.includes(techTok)), false);
    for (const c of tierCalls) {
      assert.equal(c.body.pushType, 'crm_notification');
      assert.equal(c.body.aps.sound, 'default');
      assert.ok(c.body.aps.badge >= 1);
      assert.ok(c.body.aps.alert.title.length > 0);
      assert.ok(c.body.customerId.length > 0);
    }

    // 2. Inbound customer email on s0010 triggers email_inbound notification -> MUST push APNs with pushType='email_inbound' & threadId
    const techLogin = await httpReq(server, 'POST', '/tech/api/auth/login', { body: { username: 'tech', password: 'TechPass123!' } });
    assert.equal(techLogin.status, 200);
    const techCookie = String(techLogin.headers['set-cookie']?.[0] || '').split(';')[0];

    const rotRes = await httpReq(server, 'POST', '/tech/api/site/tech/email/secret', { headers: { Cookie: techCookie }, body: {} });
    assert.equal(rotRes.status, 200);
    const inboundSecret = rotRes.json.secret;

    const putCh = await httpReq(server, 'PUT', '/tech/api/site/tech/email', {
      headers: { Cookie: techCookie },
      body: {
        storeId: 's0010',
        cfAccountLabel: 'Mango CF',
        accountId: 'abcdef0123456789abcdef0123118c08',
        apiToken: 'cf_live_mock_token_abcdefghijklmnopqrstuvwxyz',
        fromPrefix: 'support',
        fromName: 'Dalhoben',
        useAgentEnglishName: 'on',
        enabled: true,
      },
    });
    assert.equal(putCh.status, 200);

    const rawInb = JSON.stringify({
      fromEmail: 'vip.gianna@example.com',
      fromName: 'Gianna VIP',
      toEmail: 'support@dalhoben.com',
      subject: 'Urgent tracking update',
      messageId: '<gianna-apns-001@example.com>',
      text: 'Hi team, could you send me the tracking link?',
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac('sha256', inboundSecret).update(`${ts}.${rawInb}`, 'utf8').digest('hex');
    const inbRes = await httpReq(server, 'POST', '/api/email/inbound', {
      headers: {
        'Content-Type': 'application/json',
        'X-Hub-Timestamp': String(ts),
        'X-Hub-Event-Id': 'evt_inb_apns_001',
        'X-Hub-Signature': `sha256=${sig}`,
      },
      body: rawInb,
    });
    assert.equal(inbRes.status, 200);
    await new Promise(r => setTimeout(r, 80));

    const emailCalls = apnsCalls.filter(c => c.body?.kind === 'email_inbound');
    assert.equal(emailCalls.length, 2, 'Inbound email must push to mango and admin only');
    assert.deepEqual(emailCalls.map(c => c.path).sort(), [`/3/device/${mangoTok}`, `/3/device/${adminTok}`]);
    for (const c of emailCalls) {
      assert.equal(c.body.pushType, 'email_inbound');
      assert.ok(c.body.threadId.length > 0, 'email push must carry threadId for iOS deep-link');
      assert.equal(c.body.aps.sound, 'default');
    }
  } finally {
    crmHub.close();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    site.close();
    apns.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Mobile version API enforces 11:00-13:00 Asia/Shanghai force-update window and authenticated CI publish', async () => {
  const dir = makeTempDir('wa-mobile-ver-window-');
  const publishSecret = 'test-publish-secret-' + 'a'.repeat(32);
  fs.writeFileSync(path.join(dir, 'mobile-publish.secret'), publishSecret + '\n', { mode: 0o600 });

  // Controllable clock in UTC (Beijing UTC+8 = UTC + 8h)
  let currentNowMs = Date.parse('2026-12-23T02:59:00.000Z'); // 10:59 Beijing time
  const mobile = createMobileApi({ dir, siteId: 'master', now: () => currentNowMs });
  const server = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (mobile.isMobileRoute(pathname)) return mobile.handle(req, res, pathname);
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  try {
    // 1. Pure window boundary helper checks
    assert.equal(isWithinForceUpdateWindow({ nowMs: Date.parse('2026-12-23T02:59:00Z'), startHHMM: '11:00', endHHMM: '13:00', tzOffsetMinutes: 480 }), false); // 10:59 CST
    assert.equal(isWithinForceUpdateWindow({ nowMs: Date.parse('2026-12-23T03:00:00Z'), startHHMM: '11:00', endHHMM: '13:00', tzOffsetMinutes: 480 }), true);  // 11:00 CST
    assert.equal(isWithinForceUpdateWindow({ nowMs: Date.parse('2026-12-23T04:59:00Z'), startHHMM: '11:00', endHHMM: '13:00', tzOffsetMinutes: 480 }), true);  // 12:59 CST
    assert.equal(isWithinForceUpdateWindow({ nowMs: Date.parse('2026-12-23T05:00:00Z'), startHHMM: '11:00', endHHMM: '13:00', tzOffsetMinutes: 480 }), false); // 13:00 CST

    // 2. Unauthenticated publish MUST fail 401
    const unauth = await httpReq(server, 'POST', '/api/mobile/version/publish', {
      body: { platform: 'ios', latestVersion: '0.1.0', buildNumber: 16 },
    });
    assert.equal(unauth.status, 401);

    // 3. Authenticated CI publish succeeds and writes 11:00-13:00 manifest
    const pub = await httpReq(server, 'POST', '/api/mobile/version/publish', {
      headers: { Authorization: `Bearer ${publishSecret}` },
      body: {
        platform: 'ios',
        latestVersion: '0.1.0',
        minSupportedVersion: '0.1.0',
        buildNumber: 16,
        minSupportedBuild: 16,
        forceWindowStart: '11:00',
        forceWindowEnd: '13:00',
        forceWindowTzOffsetMinutes: 480,
        installUrl: 'itms-beta://beta.itunes.apple.com/v1/app/1234567890',
        releaseNotes: '定时强更与缓存优化',
      },
    });
    assert.equal(pub.status, 200);
    assert.equal(pub.json.ok, true);
    assert.equal(pub.json.manifest.buildNumber, 16);
    assert.equal(pub.json.manifest.forceWindowStart, '11:00');
    assert.equal(pub.json.manifest.forceWindowEnd, '13:00');

    // 4. At 10:59 Beijing time (outside window): build=15 sees updateAvailable + forceUpdatePending, NOT forceUpdate!
    currentNowMs = Date.parse('2026-12-23T02:59:00.000Z');
    const r1059 = await httpReq(server, 'GET', '/api/mobile/version?platform=ios&current=0.1.0&build=15');
    assert.equal(r1059.status, 200);
    assert.equal(r1059.json.updateAvailable, true);
    assert.equal(r1059.json.forceUpdate, false);
    assert.equal(r1059.json.forceUpdatePending, true);
    assert.equal(r1059.json.inForceWindow, false);
    assert.equal(r1059.json.forceWindowLabel, '11:00–13:00');

    // 5. At 11:00 Beijing time (inside window): build=15 MUST get forceUpdate=true!
    currentNowMs = Date.parse('2026-12-23T03:00:00.000Z');
    const r1100 = await httpReq(server, 'GET', '/api/mobile/version?platform=ios&current=0.1.0&build=15');
    assert.equal(r1100.json.forceUpdate, true);
    assert.equal(r1100.json.forceUpdatePending, false);
    assert.equal(r1100.json.inForceWindow, true);

    // 6. At 11:30 Beijing time: build=16 (already updated) sees NO update and NO force!
    currentNowMs = Date.parse('2026-12-23T03:30:00.000Z');
    const rUpToDate = await httpReq(server, 'GET', '/api/mobile/version?platform=ios&current=0.1.0&build=16');
    assert.equal(rUpToDate.json.updateAvailable, false);
    assert.equal(rUpToDate.json.forceUpdate, false);
    assert.equal(rUpToDate.json.forceUpdatePending, false);

    // 7. At 13:00 Beijing time (window ended): build=15 drops back to non-blocking forceUpdate=false!
    currentNowMs = Date.parse('2026-12-23T05:00:00.000Z');
    const r1300 = await httpReq(server, 'GET', '/api/mobile/version?platform=ios&current=0.1.0&build=15');
    assert.equal(r1300.json.updateAvailable, true);
    assert.equal(r1300.json.forceUpdate, false);
    assert.equal(r1300.json.forceUpdatePending, true);
    assert.equal(r1300.json.inForceWindow, false);
  } finally {
    mobile.close();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Manual mark-unread preserves OpenWA unreadCount=-1 sentinel, overlays chatRow.unread, and syncs PATCH unread + APNs badge', async () => {
  const dir = makeTempDir('wa-unread-parity-');
  const { privateKeyPem } = makeEcP256Pem();
  const p8Path = path.join(dir, 'apns-key.p8');
  const hookSecret = 'u'.repeat(40);
  fs.writeFileSync(p8Path, privateKeyPem);
  fs.writeFileSync(path.join(dir, 'apns.env'), [
    'APNS_KEY_ID=K123456789',
    'APNS_TEAM_ID=T987654321',
    'APNS_BUNDLE_ID=com.lunhuiyan.wadesk',
    `APNS_KEY_PATH=${p8Path}`,
  ].join('\n'));

  // Fake OpenWA server that mirrors real WhatsApp Web behavior: /chats/unread sets unreadCount = -1!
  let fakeUnreadCount = 0;
  const fakeOpenWa = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const urlPath = new URL(req.url, 'http://localhost').pathname;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (urlPath.endsWith('/chats/unread')) {
        fakeUnreadCount = -1;
        return res.end(JSON.stringify({ success: true }));
      }
      if (urlPath.endsWith('/chats/read')) {
        fakeUnreadCount = 0;
        return res.end(JSON.stringify({ success: true }));
      }
      if (urlPath.endsWith('/chats')) {
        return res.end(JSON.stringify([
          { id: '165052120330375@lid', name: 'Buyer A', unreadCount: fakeUnreadCount, pinned: false, archived: false, muted: false, timestamp: 1797989103 },
        ]));
      }
      return res.end(JSON.stringify([]));
    });
  });
  await new Promise(r => fakeOpenWa.listen(0, '127.0.0.1', r));
  const openwaPort = fakeOpenWa.address().port;

  fs.writeFileSync(path.join(dir, 'openwa-mango.env'), [
    `OPENWA_BASE_URL=http://127.0.0.1:${openwaPort}`,
    'OPENWA_API_KEY=test-api-key',
    'OPENWA_HOOK_URL=http://127.0.0.1:8080/api/wa/hook',
    `OPENWA_HOOK_SECRET=${hookSecret}`,
  ].join('\n'));

  const apnsCalls = [];
  const apns = createApnsService({
    dir,
    transport: {
      async send(req) {
        apnsCalls.push(req);
        return { status: 200, reason: '' };
      },
      close() {},
    },
  });
  const site = siteApi.create({ dir, siteId: 'mango' });
  await site.auth.createUser({ username: 'mango', name: 'Mango', role: 'agent', site: 'mango', password: 'Password123', mustChange: false });
  await site.writeDocInternal({
    baseVersion: 0,
    by: 'mango',
    set: {
      waCursor: 0,
      accounts: [{ id: 'wa1', name: 'Main WA', phone: '13142247402' }],
      'customers/c1': { id: 'c1', waChat: '165052120330375@lid', account: 'wa1', name: 'Buyer A', phone: '+13373227700', unread: 0 },
      'messages/c1': [{ id: 'm0', waId: 'wa_m0', side: 'in', text: 'Hi', ts: 1700000001000 }],
      tasks: [],
    },
  });

  const waLink = openwaLink.create({ dir, siteId: 'mango', site, apnsPush: apns, sync: { every: 0, pause: 0, delay: 0 } });
  await waLink.store.addAccount('wa1', 'sess_1', 'hook_1', '1');
  await waLink.store.keepChat('wa1', '165052120330375@lid', 1797989103, true, false, false, false, 0);
  const mobile = createMobileApi({ dir, siteId: 'mango', site, waLink, apnsPush: apns });

  const server = http.createServer(async (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (mobile.isMobileRoute(pathname)) return mobile.handle(req, res, pathname);
    if (pathname.startsWith('/api/wa/')) return waLink.handle(req, res, pathname);
    return site.handle(req, res, pathname);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  try {
    const login = await httpReq(server, 'POST', '/api/mobile/auth/login', { body: { username: 'mango', password: 'Password123' } });
    const authHeaders = { Authorization: `Bearer ${login.json.token}` };
    await httpReq(server, 'POST', '/api/mobile/push/register', { headers: authHeaders, body: { deviceToken: 'd'.repeat(64), environment: 'production' } });

    // 1. Mark unread via POST /api/wa/read -> OpenWA sets unreadCount=-1, chat row becomes 1, mobile chats returns unread=1 & directUnreadCount=1
    const markU = await httpReq(server, 'POST', '/api/wa/read', {
      headers: authHeaders,
      body: { account: 'wa1', chat: '165052120330375@lid', unread: true },
    });
    assert.equal(markU.status, 200);
    assert.equal(markU.json.unread, true);

    const afterMark = await httpReq(server, 'GET', '/api/mobile/chats?tab=all', { headers: authHeaders });
    assert.equal(afterMark.json.directUnreadCount, 1);
    assert.equal(afterMark.json.chats[0].unread, 1);

    // 2. Live reconcile GET /api/wa/pins?live=1 sees OpenWA unreadCount=-1 -> MUST keep unread=1 (NOT wipe to 0!)
    const statesRes = await httpReq(server, 'GET', '/api/wa/pins?live=1', { headers: authHeaders });
    assert.equal(statesRes.status, 200);
    assert.equal(statesRes.json.states.wa1.unread['165052120330375@lid'], 1);

    const afterLiveSync = await httpReq(server, 'GET', '/api/mobile/chats?tab=all', { headers: authHeaders });
    assert.equal(afterLiveSync.json.directUnreadCount, 1);
    assert.equal(afterLiveSync.json.chats[0].unread, 1);

    // 3. Incoming live message webhook increments chat.unread (1 -> 2) and sends APNs with badge=2
    const hookBody = JSON.stringify({
      event: 'message.received',
      sessionId: 'sess_1',
      idempotencyKey: 'evt_badge_2',
      timestamp: new Date(1797989200000).toISOString(),
      data: { id: 'wa_msg_2', chatId: '165052120330375@lid', from: '165052120330375@lid', fromMe: false, pushName: 'Buyer A', type: 'chat', body: 'Hello again' },
    });
    const sig = 'sha256=' + crypto.createHmac('sha256', hookSecret).update(hookBody).digest('hex');
    const hookRes = await httpReq(server, 'POST', '/api/wa/hook', { headers: { 'Content-Type': 'application/json', 'x-openwa-signature': sig }, body: hookBody });
    assert.equal(hookRes.status, 200);
    await new Promise(r => setTimeout(r, 100));
    assert.equal(apnsCalls.length, 1);
    assert.equal(apnsCalls[0].body.aps.badge, 2, 'APNs badge must reflect incremented total unread count');

    // 4. Mark read via POST /api/wa/read -> clears unread back to 0 even before PC Web advances waCursor
    const markR = await httpReq(server, 'POST', '/api/wa/read', {
      headers: authHeaders,
      body: { account: 'wa1', chat: '165052120330375@lid', unread: false },
    });
    assert.equal(markR.status, 200);
    const afterRead = await httpReq(server, 'GET', '/api/mobile/chats?tab=all', { headers: authHeaders });
    assert.equal(afterRead.json.directUnreadCount, 0);
    assert.equal(afterRead.json.chats[0].unread, 0);

    // 5. Offline/local fallback: PATCH /api/mobile/customers/:id { unread: 1 } updates BOTH site doc and wa store chat row
    const patchU = await httpReq(server, 'PATCH', '/api/mobile/customers/165052120330375%40lid', {
      headers: authHeaders,
      body: { unread: 1 },
    });
    assert.equal(patchU.status, 200);
    assert.equal(patchU.json.customer.unread, 1);
    const afterPatch = await httpReq(server, 'GET', '/api/mobile/chats?tab=all', { headers: authHeaders });
    assert.equal(afterPatch.json.directUnreadCount, 1);
    assert.equal(afterPatch.json.chats[0].unread, 1);
  } finally {
    mobile.close();
    waLink.close();
    site.close();
    apns.close();
    server.closeAllConnections?.();
    fakeOpenWa.closeAllConnections?.();
    await new Promise(r => server.close(r));
    await new Promise(r => fakeOpenWa.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('All-day 24/7 force update publish broadcasts APNs app_update push (without clobbering badge) and deduplicates same-build republish', async () => {
  const dir = makeTempDir('wa-mobile-allday-force-');
  const publishSecret = 'test-allday-secret-' + 'b'.repeat(32);
  fs.writeFileSync(path.join(dir, 'mobile-publish.secret'), publishSecret + '\n', { mode: 0o600 });

  const { privateKeyPem } = makeEcP256Pem();
  const p8Path = path.join(dir, 'apns-key.p8');
  fs.writeFileSync(p8Path, privateKeyPem);
  fs.writeFileSync(path.join(dir, 'apns.env'), [
    'APNS_KEY_ID=K123456789',
    'APNS_TEAM_ID=T987654321',
    'APNS_BUNDLE_ID=com.lunhuiyan.wadesk',
    `APNS_KEY_PATH=${p8Path}`,
  ].join('\n'));

  const apnsCalls = [];
  const apns = createApnsService({
    dir,
    transport: {
      async send(req) {
        apnsCalls.push(req);
        return { status: 200, reason: '' };
      },
      close() {},
    },
  });
  const dev1 = '1'.repeat(64);
  const dev2 = '2'.repeat(64);
  apns.registerDevice({ deviceToken: dev1, userId: 1, username: 'mango', site: 'mango', platform: 'ios', environment: 'production' });
  apns.registerDevice({ deviceToken: dev2, userId: 2, username: 'admin', site: 'master', platform: 'ios', environment: 'production' });

  // 22:30 Beijing time (14:30 UTC) — outside the old 11:00-13:00 window
  let currentNowMs = Date.parse('2026-12-23T14:30:00.000Z');
  const mobile = createMobileApi({ dir, siteId: 'master', apnsPush: apns, now: () => currentNowMs });
  const server = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (mobile.isMobileRoute(pathname)) return mobile.handle(req, res, pathname);
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  try {
    // 1. Seed older windowed Build 19 first (notifyDevices: false)
    const seed = await httpReq(server, 'POST', '/api/mobile/version/publish', {
      headers: { Authorization: `Bearer ${publishSecret}` },
      body: {
        platform: 'ios',
        latestVersion: '0.1.0',
        minSupportedVersion: '0.1.0',
        buildNumber: 19,
        minSupportedBuild: 19,
        forceWindowStart: '11:00',
        forceWindowEnd: '13:00',
        notifyDevices: false,
        installUrl: 'itms-beta://beta.itunes.apple.com/v1/app/6850141632',
        releaseNotes: 'Build 19',
      },
    });
    assert.equal(seed.status, 200);
    assert.equal(apnsCalls.length, 0);

    // 2. Publish Build 20 with forceAllDay: true -> MUST clear window & broadcast APNs to ALL iOS devices
    const pub20 = await httpReq(server, 'POST', '/api/mobile/version/publish', {
      headers: { Authorization: `Bearer ${publishSecret}` },
      body: {
        platform: 'ios',
        latestVersion: '0.1.0',
        minSupportedVersion: '0.1.0',
        buildNumber: 20,
        minSupportedBuild: 20,
        forceAllDay: true,
        forceWindowStart: '',
        forceWindowEnd: '',
        notifyDevices: true,
        installUrl: 'itms-beta://beta.itunes.apple.com/v1/app/6850141632',
        releaseNotes: '全天强制更新与发版即时推送上线',
      },
    });
    assert.equal(pub20.status, 200);
    assert.equal(pub20.json.ok, true);
    assert.equal(pub20.json.manifest.buildNumber, 20);
    assert.equal(pub20.json.manifest.forceWindowStart, '');
    assert.equal(pub20.json.manifest.forceWindowEnd, '');
    assert.equal(pub20.json.push.attempted, 2);
    assert.equal(pub20.json.push.sent, 2);
    assert.equal(apnsCalls.length, 2);
    assert.deepEqual(apnsCalls.map(c => c.path).sort(), [`/3/device/${dev1}`, `/3/device/${dev2}`]);
    for (const call of apnsCalls) {
      assert.equal(call.headers['apns-collapse-id'], 'app_update_build_20');
      assert.equal(call.body.pushType, 'app_update');
      assert.equal(call.body.buildNumber, 20);
      assert.equal(call.body.forceUpdate, true);
      assert.equal(call.body.installUrl, 'itms-beta://beta.itunes.apple.com/v1/app/6850141632');
      assert.equal(call.body.aps['thread-id'], 'app_update');
      assert.equal(call.body.aps.badge, undefined, 'app_update push MUST NOT clobber existing unread badge');
    }

    // 3. At 22:30 AND 03:15 Beijing time (any hour): Build 19 MUST receive forceUpdate=true, forceWindowLabel=''
    for (const iso of ['2026-12-23T14:30:00.000Z', '2026-12-23T19:15:00.000Z', '2026-12-23T01:00:00.000Z']) {
      currentNowMs = Date.parse(iso);
      const check19 = await httpReq(server, 'GET', '/api/mobile/version?platform=ios&current=0.1.0&build=19');
      assert.equal(check19.status, 200);
      assert.equal(check19.json.updateAvailable, true);
      assert.equal(check19.json.forceUpdate, true);
      assert.equal(check19.json.forceUpdatePending, false);
      assert.equal(check19.json.inForceWindow, true);
      assert.equal(check19.json.forceWindowLabel, '');
    }

    // Build 20 (already updated) sees forceUpdate=false
    const check20 = await httpReq(server, 'GET', '/api/mobile/version?platform=ios&current=0.1.0&build=20');
    assert.equal(check20.json.updateAvailable, false);
    assert.equal(check20.json.forceUpdate, false);

    // 4. Re-publishing same Build 20 without forceNotify MUST NOT spam duplicate APNs
    const repub = await httpReq(server, 'POST', '/api/mobile/version/publish', {
      headers: { Authorization: `Bearer ${publishSecret}` },
      body: {
        platform: 'ios',
        latestVersion: '0.1.0',
        buildNumber: 20,
        minSupportedBuild: 20,
        forceAllDay: true,
        notifyDevices: true,
      },
    });
    assert.equal(repub.status, 200);
    assert.equal(repub.json.push.attempted, 0);
    assert.equal(repub.json.push.skipped, 'not-triggered');
    assert.equal(apnsCalls.length, 2);

    // 5. Explicit forceNotify: true re-sends on demand
    const forced = await httpReq(server, 'POST', '/api/mobile/version/publish', {
      headers: { Authorization: `Bearer ${publishSecret}` },
      body: {
        platform: 'ios',
        latestVersion: '0.1.0',
        buildNumber: 20,
        minSupportedBuild: 20,
        forceAllDay: true,
        forceNotify: true,
      },
    });
    assert.equal(forced.status, 200);
    assert.equal(forced.json.push.sent, 2);
    assert.equal(apnsCalls.length, 4);
  } finally {
    mobile.close();
    apns.close();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Signed push avatar endpoint, Live Activity token registration, today sales summary & APNs liveactivity start/update dispatch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-la-'));
  const avatarVault = require('./crm-avatar-vault.cjs');
  const { createCrmHubApi } = require('./crm-hub-api.cjs');
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  fs.writeFileSync(path.join(dir, 'apns.env'), [
    'APNS_KEY_ID=LA77777777',
    'APNS_TEAM_ID=TEAMLA7777',
    'APNS_BUNDLE_ID=com.lunhuiyan.wadesk',
    'APNS_ENV=production',
    `APNS_KEY_P8=${pem.replace(/\n/g, '\\n')}`,
  ].join('\n'));

  const apnsCalls = [];
  const apns = createApnsService({
    dir,
    transport: {
      async send(req) {
        apnsCalls.push(req);
        return { status: 200, reason: '' };
      },
      close() {},
    },
  });

  const site = siteApi.create({ dir, siteId: 'mango' });
  await site.auth.createUser({ username: 'mango', name: 'Mango', role: 'agent', site: 'mango', password: 'Password123', mustChange: false });
  await site.auth.createUser({ username: 'yang', name: 'Yang', role: 'agent', site: 'yang', password: 'Password123', mustChange: false });
  const crmHub = createCrmHubApi({ dir, site, apnsPush: apns, options: { enableTimers: false } });
  crmHub.service.setUserBoundStoreIds('mango', ['s0010']);
  crmHub.service.setUserBoundStoreIds('yang', ['s0007']);
  const mobile = createMobileApi({ dir, siteId: 'mango', site, apnsPush: apns });

  const server = http.createServer(async (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (mobile.isMobileRoute(pathname)) return mobile.handle(req, res, pathname);
    if (pathname.startsWith('/api/crm/')) return crmHub.handle(req, res, pathname);
    return site.handle(req, res, pathname);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  try {
    // 1. Seed a real valid PNG into durable avatar vault for phone +17876726684
    const tinyPng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    ]);
    const saved = avatarVault.saveAvatar(dir, { phone: '+17876726684' }, { bytes: tinyPng, source: 'openwa', expandCrm: false });
    assert.ok(saved?.sha);

    const signedToken = apns.signAvatarToken(saved.sha, 600);
    const avOk = await httpReq(server, 'GET', `/api/mobile/push/avatar?t=${encodeURIComponent(signedToken)}`);
    assert.equal(avOk.status, 200);
    const avBad = await httpReq(server, 'GET', `/api/mobile/push/avatar?t=${saved.sha}.9999999999.deadbeefdeadbeefdeadbeef`);
    assert.equal(avBad.status, 403);

    // 2. Login mango and register device + Live Activity push_to_start token
    const login = await httpReq(server, 'POST', '/api/mobile/auth/login', { body: { username: 'mango', password: 'Password123' } });
    const authHeaders = { Authorization: `Bearer ${login.json.token}` };
    await httpReq(server, 'POST', '/api/mobile/push/register', { headers: authHeaders, body: { deviceToken: 'a'.repeat(64), environment: 'production' } });
    const laReg = await httpReq(server, 'POST', '/api/mobile/push/live-activity', {
      headers: authHeaders,
      body: { token: 'b'.repeat(64), tokenKind: 'push_to_start', environment: 'production' },
    });
    assert.equal(laReg.status, 200);
    assert.equal(laReg.json.tokenKind, 'push_to_start');

    // 3. Ingest a paid S-tier order on mango's store s0010 -> dispatches BOTH alert APNs (with avatarUrl!) AND Live Activity start push
    const nowIso = new Date().toISOString();
    crmHub.service.ingestOmsEvent({
      eventId: 'evt_la_paid_1',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        mediaBuyer: 'mangguo',
        occurredAt: nowIso,
        order: {
          id: 's0010:la_ord_1',
          recordKind: 'order',
          orderNumber: 'PR20261229888',
          orderStatus: 'paid',
          amount: '347.90',
          placedAt: nowIso,
          paidAt: nowIso,
          updatedAt: nowIso,
          customerIdentity: { phone: '+17876726684', email: 'la@example.com', name: 'Karen Torres' },
        },
      },
      nowIso,
    });
    await new Promise(r => setTimeout(r, 80));

    const alertPush = apnsCalls.find(c => c.headers['apns-push-type'] === 'alert');
    const laStartPush = apnsCalls.find(c => c.headers['apns-push-type'] === 'liveactivity');
    assert.ok(alertPush, 'Standard CRM alert push sent');
    assert.equal(alertPush.body.senderName, 'Karen Torres');
    assert.ok(String(alertPush.body.avatarUrl || '').includes('/api/mobile/push/avatar?t='), 'Alert push includes signed avatarUrl');
    assert.ok(laStartPush, 'Live Activity push-to-start sent');
    assert.equal(laStartPush.headers['apns-topic'], 'com.lunhuiyan.wadesk.push-type.liveactivity');
    assert.equal(laStartPush.body.aps.event, 'start');
    assert.equal(laStartPush.body.aps['attributes-type'], 'SalesTickerAttributes');
    assert.equal(laStartPush.body.aps['content-state'].todayOrderCount, 1);
    assert.equal(laStartPush.body.aps['content-state'].todayRevenue, '347.90');
    assert.equal(laStartPush.body.aps['content-state'].latestOrderNo, 'PR20261229888');

    // 4. Register an active activity_update token -> next paid order sends event="update" in-place!
    await httpReq(server, 'POST', '/api/mobile/push/live-activity', {
      headers: authHeaders,
      body: { token: 'c'.repeat(64), tokenKind: 'activity_update', activityId: 'act_1', environment: 'production' },
    });
    const t2 = new Date(Date.now() + 2000).toISOString();
    crmHub.service.ingestOmsEvent({
      eventId: 'evt_la_paid_2',
      eventType: 'hq.order.upserted',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        mediaBuyer: 'mangguo',
        occurredAt: t2,
        order: {
          id: 's0010:la_ord_2',
          recordKind: 'order',
          orderNumber: 'PR20261229889',
          orderStatus: 'paid',
          amount: '200.00',
          placedAt: t2,
          paidAt: t2,
          updatedAt: t2,
          customerIdentity: { phone: '+17876726684', email: 'la@example.com', name: 'Karen Torres' },
        },
      },
      nowIso: t2,
    });
    await new Promise(r => setTimeout(r, 80));

    const laUpdatePush = apnsCalls.find(c => c.headers['apns-push-type'] === 'liveactivity' && c.body.aps.event === 'update');
    assert.ok(laUpdatePush, 'Live Activity update push sent');
    assert.equal(laUpdatePush.path, `/3/device/${'c'.repeat(64)}`);
    assert.equal(laUpdatePush.body.aps['content-state'].todayOrderCount, 2);
    assert.equal(laUpdatePush.body.aps['content-state'].todayRevenue, '547.90');

    // 5. GET /api/mobile/sales/today returns exact scoped summary for mango (2 orders, $547.90)
    const todayRes = await httpReq(server, 'GET', '/api/mobile/sales/today', { headers: authHeaders });
    assert.equal(todayRes.status, 200);
    assert.equal(todayRes.json.todayOrderCount, 2);
    assert.equal(todayRes.json.todayRevenue, '547.90');
    assert.equal(todayRes.json.latest.orderNo, 'PR20261229889');
  } finally {
    try { crmHub.close(); } catch {}
    try { mobile.close(); } catch {}
    try { apns.close(); } catch {}
    try { site.close?.(); } catch {}
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('Multi-site auth & RBAC: POST /api/auth/users/sites, handover preservation, and container lifecycle protection', async () => {
  const dir = makeTempDir('wa-multisite-auth-');
  const asked = [];
  const states = new Map([['mango', 'ready'], ['mango2', 'ready'], ['yang', 'ready']]);
  const workspaces = {
    list: async () => ({ sites: [...states].map(([id, state]) => ({ id, state })), room: { max: 12, running: 3, freeMb: 4000, minFreeMb: 1000, canStart: true } }),
    make: async id => { asked.push(`make ${id}`); states.set(id, 'ready'); return { id, state: 'ready' }; },
    start: async id => { asked.push(`start ${id}`); states.set(id, 'ready'); return { id, state: 'ready' }; },
    stop: async id => { asked.push(`stop ${id}`); states.set(id, 'stopped'); return { id, state: 'stopped' }; },
    remove: async id => { asked.push(`remove ${id}`); states.delete(id); return { id, removed: true }; },
  };
  const master = siteApi.create({ dir, siteId: 'master', workspaces });
  await master.auth.createUser({ username: 'boss', name: 'Boss', role: 'admin', password: 'Password123', mustChange: false });
  await master.auth.createUser({ username: 'sup1', name: 'Sup', role: 'supervisor', password: 'Password123', mustChange: false });
  await master.auth.createUser({ username: 'tech1', name: 'Tech', role: 'tech', password: 'Password123', mustChange: false });
  await master.auth.createUser({ username: 'mango', name: 'Mango', role: 'agent', site: 'mango', password: 'Password123', mustChange: false });
  await master.auth.createUser({ username: 'mango2', name: 'Mango 2', role: 'agent', site: 'mango2', password: 'Password123', mustChange: false });
  await master.auth.createUser({ username: 'yang', name: 'Yang', role: 'agent', site: 'yang', password: 'Password123', mustChange: false });

  const server = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    return master.handle(req, res, pathname);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  const loginCookie = async (username) => {
    const r = await httpReq(server, 'POST', '/api/auth/login', { body: { username, password: 'Password123' } });
    assert.equal(r.status, 200);
    return (r.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
  };

  try {
    const bossCookie = await loginCookie('boss');
    const supCookie = await loginCookie('sup1');
    const mangoCookie = await loginCookie('mango');
    const techCookie = await loginCookie('tech1');

    // Agent and tech cannot modify site bindings
    const agentDenied = await httpReq(server, 'POST', '/api/auth/users/sites', { headers: { Cookie: mangoCookie }, body: { username: 'mango', extraSites: ['mango2'] } });
    assert.equal(agentDenied.status, 403);
    const techDenied = await httpReq(server, 'POST', '/api/auth/users/sites', { headers: { Cookie: techCookie }, body: { username: 'mango', extraSites: ['mango2'] } });
    assert.equal(techDenied.status, 403);

    // Unknown site slug rejected with 404
    const unknownSite = await httpReq(server, 'POST', '/api/auth/users/sites', { headers: { Cookie: bossCookie }, body: { username: 'mango', extraSites: ['doesnotexist'] } });
    assert.equal(unknownSite.status, 404);
    assert.equal(unknownSite.json.error, 'unknown-site');

    // Supervisor binds mango2 to mango (primary mango automatically deduplicated out of extraSites)
    const bindOk = await httpReq(server, 'POST', '/api/auth/users/sites', {
      headers: { Cookie: supCookie },
      body: { username: 'mango', extraSites: ['mango', 'mango2'] },
    });
    assert.equal(bindOk.status, 200);
    assert.deepEqual(bindOk.json.user.extraSites, ['mango2']);
    assert.deepEqual(bindOk.json.user.sites, ['mango', 'mango2']);

    // GET /api/auth/users reflects extraSites, sites, and availableSites
    const usersRes = await httpReq(server, 'GET', '/api/auth/users', { headers: { Cookie: bossCookie } });
    assert.equal(usersRes.status, 200);
    const mangoRow = usersRes.json.users.find(u => u.username === 'mango');
    assert.deepEqual(mangoRow.extraSites, ['mango2']);
    assert.deepEqual(mangoRow.sites, ['mango', 'mango2']);
    assert.ok(usersRes.json.availableSites.includes('mango2'));
    assert.ok(usersRes.json.availableSites.includes('yang'));

    // listUsersForSite('mango2') includes both primary owner mango2 and extraSite agent mango, never yang
    const mango2Users = master.auth.listUsersForSite('mango2').map(u => u.username).sort();
    assert.deepEqual(mango2Users, ['mango', 'mango2']);

    // Disabling mango2 must NOT stop container 'mango2' because active agent 'mango' still holds it via extraSites
    asked.length = 0;
    const dis = await httpReq(server, 'POST', '/api/auth/users/disable', { headers: { Cookie: bossCookie }, body: { username: 'mango2' } });
    assert.equal(dis.status, 200);
    assert.equal(dis.json.workspace, undefined);
    assert.deepEqual(asked, [], 'Active extraSite agent prevents stopping mango2 container');

    // Removing mango2 login must NOT destroy container 'mango2' while mango still holds extraSite mango2
    const rem = await httpReq(server, 'POST', '/api/auth/users/remove', { headers: { Cookie: bossCookie }, body: { username: 'mango2' } });
    assert.equal(rem.status, 200);
    assert.equal(rem.json.workspace, undefined);
    assert.deepEqual(asked, [], 'Active extraSite agent prevents removing mango2 container');
    assert.equal(states.has('mango2'), true);

    // Handover of mango preserves extraSites on the renamed account
    const handed = await master.auth.handoverUser('mango', { newUsername: 'mango-new', name: 'Mango New', password: 'Password456' });
    assert.deepEqual(handed.user.extraSites, ['mango2']);
    assert.deepEqual(handed.user.sites, ['mango', 'mango2']);
  } finally {
    try { master.close?.(); } catch {}
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('Multi-site logical merge with physical isolation: ACL, /api/mobile/multi/* aggregation, A4 tag/group sync, multiplexed SSE, APNs & CRM scope', async () => {
  const dir = makeTempDir('wa-multisite-e2e-');
  const { privateKeyPem } = makeEcP256Pem();
  const p8Path = path.join(dir, 'apns-key.p8');
  const hookSecret = 'm'.repeat(40);
  fs.writeFileSync(p8Path, privateKeyPem);
  fs.writeFileSync(path.join(dir, 'apns.env'), [
    'APNS_KEY_ID=MS12345678',
    'APNS_TEAM_ID=TEAMMS1234',
    'APNS_BUNDLE_ID=com.lunhuiyan.wadesk',
    `APNS_KEY_PATH=${p8Path}`,
    'APNS_ENV=production',
  ].join('\n'));
  for (const sid of ['mango', 'mango2', 'yang']) {
    fs.writeFileSync(path.join(dir, `openwa-${sid}.env`), [
      'OPENWA_BASE_URL=http://127.0.0.1:2785',
      'OPENWA_API_KEY=test-api-key',
      'OPENWA_HOOK_URL=http://127.0.0.1:8080/api/wa/hook',
      `OPENWA_HOOK_SECRET=${hookSecret}`,
    ].join('\n'));
  }

  const apnsCalls = [];
  const makeApns = (auth) => createApnsService({
    dir,
    auth,
    transport: {
      async send(req) {
        apnsCalls.push(req);
        return { status: 200, reason: '' };
      },
      close() {},
    },
  });

  // 1. Spin up 3 isolated sub-site servers (mango, mango2, yang) sharing auth.db + crm.db in dir
  const siteMango = siteApi.create({ dir, siteId: 'mango' });
  const siteMango2 = siteApi.create({ dir, siteId: 'mango2' });
  const siteYang = siteApi.create({ dir, siteId: 'yang' });
  const siteMaster = siteApi.create({ dir, siteId: 'master' });

  await siteMaster.auth.createUser({ username: 'mango', name: 'Mango', role: 'agent', site: 'mango', password: 'Password123', mustChange: false });
  await siteMaster.auth.createUser({ username: 'mango2', name: 'Mango 2', role: 'agent', site: 'mango2', password: 'Password123', mustChange: false });
  await siteMaster.auth.createUser({ username: 'yang', name: 'Yang', role: 'agent', site: 'yang', password: 'Password123', mustChange: false });
  // Bind mango -> primary 'mango' + extraSites ['mango2', 'offline-site'] (simulate 1 degraded sub-site too!)
  siteMaster.auth.setUserSites('mango', ['mango2', 'offline-site']);

  // Seed physically isolated docs: SAME buyer phone +15551112222 chats on BOTH mango and mango2!
  await siteMango.writeDocInternal({
    baseVersion: 0,
    by: 'mango',
    set: {
      waCursor: 0,
      accounts: [{ id: 'wa_m1', name: 'Mango WA 1', phone: '15550000001' }],
      tags: [{ id: 'tag_vip', name: 'VIP', color: 'amber', groupId: 'tg1' }],
      chatGroups: [{ id: 'cg_hot', name: '高意向', color: 'rose' }],
      'customers/c_shared': { id: 'c_shared', waChat: '15551112222@c.us', account: 'wa_m1', name: 'Alice Buyer (M1)', phone: '+15551112222', unread: 1, pinned: true, tags: ['VIP'], tier: 'S', notes: 'Note on mango' },
      'messages/c_shared': [{ id: 'm1', waId: 'wa_m1', side: 'in', text: 'Hi from mango', ts: 1700000010000 }],
      tasks: [{ id: 't1', customerId: 'c_shared', title: 'Follow up M1', dueDate: '2026-12-31', done: false }],
    },
  });
  await siteMango2.writeDocInternal({
    baseVersion: 0,
    by: 'mango2',
    set: {
      waCursor: 0,
      accounts: [{ id: 'wa_m2', name: 'Mango WA 2', phone: '15550000002' }],
      'customers/c_shared': { id: 'c_shared', waChat: '15551112222@c.us', account: 'wa_m2', name: 'Alice Buyer (M2)', phone: '+15551112222', unread: 2, pinned: false, tags: [], tier: 'A', notes: 'Note on mango2' },
      'messages/c_shared': [{ id: 'm2', waId: 'wa_m2', side: 'in', text: 'Hi from mango2', ts: 1700000020000 }],
      tasks: [{ id: 't2', customerId: 'c_shared', title: 'Follow up M2', dueDate: '2026-12-31', done: false }],
    },
  });
  await siteYang.writeDocInternal({
    baseVersion: 0,
    by: 'yang',
    set: {
      waCursor: 0,
      accounts: [{ id: 'wa_y1', name: 'Yang WA', phone: '15550000003' }],
      'customers/c_yang': { id: 'c_yang', waChat: '15559998888@c.us', account: 'wa_y1', name: 'Yang Secret Client', phone: '+15559998888', unread: 5 },
      'messages/c_yang': [{ id: 'y1', waId: 'wa_y1', side: 'in', text: 'Secret', ts: 1700000030000 }],
    },
  });

  const apnsMaster = makeApns(siteMaster.auth);
  const apnsMango = makeApns(siteMango.auth);
  const apnsMango2 = makeApns(siteMango2.auth);
  const apnsYang = makeApns(siteYang.auth);

  const waMango = openwaLink.create({ dir, siteId: 'mango', site: siteMango, apnsPush: apnsMango, sync: { every: 0, pause: 0, delay: 0 } });
  const waMango2 = openwaLink.create({ dir, siteId: 'mango2', site: siteMango2, apnsPush: apnsMango2, sync: { every: 0, pause: 0, delay: 0 } });
  const waYang = openwaLink.create({ dir, siteId: 'yang', site: siteYang, apnsPush: apnsYang, sync: { every: 0, pause: 0, delay: 0 } });
  await waMango.store.addAccount('wa_m1', 'sess_m1', 'hook_m1', '1');
  await waMango2.store.addAccount('wa_m2', 'sess_m2', 'hook_m2', '1');
  await waYang.store.addAccount('wa_y1', 'sess_y1', 'hook_y1', '1');

  const mobileMango = createMobileApi({ dir, siteId: 'mango', site: siteMango, waLink: waMango, apnsPush: apnsMango });
  const mobileMango2 = createMobileApi({ dir, siteId: 'mango2', site: siteMango2, waLink: waMango2, apnsPush: apnsMango2 });
  const mobileYang = createMobileApi({ dir, siteId: 'yang', site: siteYang, waLink: waYang, apnsPush: apnsYang });

  const makeSiteServer = (siteObj, waObj, mobObj) => http.createServer(async (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (mobObj.isMobileRoute(pathname)) return mobObj.handle(req, res, pathname);
    if (pathname.startsWith('/api/wa/')) return waObj.handle(req, res, pathname);
    return siteObj.handle(req, res, pathname);
  });
  const srvMango = makeSiteServer(siteMango, waMango, mobileMango);
  const srvMango2 = makeSiteServer(siteMango2, waMango2, mobileMango2);
  const srvYang = makeSiteServer(siteYang, waYang, mobileYang);
  await Promise.all([
    new Promise(r => srvMango.listen(0, '127.0.0.1', r)),
    new Promise(r => srvMango2.listen(0, '127.0.0.1', r)),
    new Promise(r => srvYang.listen(0, '127.0.0.1', r)),
  ]);

  const crmHub = createCrmHubApi({ dir, site: siteMaster, apnsPush: apnsMaster, options: { enableTimers: false } });
  crmHub.service.setUserBoundStoreIds('mango', ['s0010']);
  crmHub.service.setUserBoundStoreIds('mango2', ['s0020']);
  crmHub.service.setUserBoundStoreIds('yang', ['s0030']);

  const mobileMaster = createMobileApi({
    dir,
    siteId: 'master',
    site: siteMaster,
    apnsPush: apnsMaster,
    subsiteBaseUrl: (sid) => {
      if (sid === 'mango') return `http://127.0.0.1:${srvMango.address().port}`;
      if (sid === 'mango2') return `http://127.0.0.1:${srvMango2.address().port}`;
      if (sid === 'yang') return `http://127.0.0.1:${srvYang.address().port}`;
      return 'http://127.0.0.1:1'; // unreachable offline-site
    },
  });
  const srvMaster = http.createServer(async (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (mobileMaster.isMobileRoute(pathname)) return mobileMaster.handle(req, res, pathname);
    if (pathname.startsWith('/api/crm/')) return crmHub.handle(req, res, pathname);
    return siteMaster.handle(req, res, pathname);
  });
  await new Promise(r => srvMaster.listen(0, '127.0.0.1', r));

  try {
    // 1. Single login on master returns all authorized sites & /api/mobile/auth/me stays in sync
    const login = await httpReq(srvMaster, 'POST', '/api/mobile/auth/login', { body: { username: 'mango', password: 'Password123' } });
    assert.equal(login.status, 200);
    assert.equal(login.json.site, 'mango');
    assert.deepEqual(login.json.extraSites, ['mango2', 'offline-site']);
    assert.deepEqual(login.json.sites, ['mango', 'mango2', 'offline-site']);
    const authHeaders = { Authorization: `Bearer ${login.json.token}` };

    const me = await httpReq(srvMaster, 'GET', '/api/mobile/auth/me', { headers: authHeaders });
    assert.equal(me.status, 200);
    assert.deepEqual(me.json.sites, ['mango', 'mango2', 'offline-site']);

    // 2. Sub-site ACL: mango can access BOTH mango AND mango2 directly, and is 403 denied on yang
    const m1Chats = await httpReq(srvMango, 'GET', '/api/mobile/chats', { headers: authHeaders });
    assert.equal(m1Chats.status, 200);
    assert.equal(m1Chats.json.chats[0].site, 'mango');
    const m2Chats = await httpReq(srvMango2, 'GET', '/api/mobile/chats', { headers: authHeaders });
    assert.equal(m2Chats.status, 200);
    assert.equal(m2Chats.json.chats[0].site, 'mango2');
    const yangDenied = await httpReq(srvYang, 'GET', '/api/mobile/chats', { headers: authHeaders });
    assert.equal(yangDenied.status, 403);
    const yangWaDenied = await httpReq(srvYang, 'GET', '/api/wa/status', { headers: authHeaders });
    assert.equal(yangWaDenied.status, 403);

    // 3. Master GET /api/mobile/multi/chats merges mango + mango2 into separate rows for same buyer phone & degrades gracefully for offline-site
    const multiChats = await httpReq(srvMaster, 'GET', '/api/mobile/multi/chats', { headers: authHeaders });
    assert.equal(multiChats.status, 200);
    assert.equal(multiChats.json.chats.length, 2);
    assert.deepEqual(multiChats.json.chats.map(c => c.site).sort(), ['mango', 'mango2']);
    assert.ok(multiChats.json.chats.every(c => c.chatId === '15551112222@c.us'), 'Same buyer kept as 2 distinct site rows');
    assert.equal(multiChats.json.siteStatuses.find(s => s.site === 'mango')?.ok, true);
    assert.equal(multiChats.json.siteStatuses.find(s => s.site === 'mango2')?.ok, true);
    assert.equal(multiChats.json.siteStatuses.find(s => s.site === 'offline-site')?.ok, false);

    // 4. Master GET /api/mobile/multi/workspace uses composite site::id keys & merges canonical tags/groups
    const multiWs = await httpReq(srvMaster, 'GET', '/api/mobile/multi/workspace', { headers: authHeaders });
    assert.equal(multiWs.status, 200);
    assert.equal(multiWs.json.notesByChat['mango::15551112222@c.us'], 'Note on mango');
    assert.equal(multiWs.json.notesByChat['mango2::15551112222@c.us'], 'Note on mango2');
    assert.equal(multiWs.json.tasksByCustomer['mango::c_shared'].length, 1);
    assert.equal(multiWs.json.tasksByCustomer['mango2::c_shared'].length, 1);
    assert.ok(multiWs.json.tags.some(t => t.id === 'tag_vip'));
    assert.ok(multiWs.json.chatGroups.some(g => g.id === 'cg_hot'));

    // 5. Master POST /api/mobile/multi/workspace/meta mirrors new tag/group from primary mango to mango2, and routes setRepName strictly to targetSite
    const createTagRes = await httpReq(srvMaster, 'POST', '/api/mobile/multi/workspace/meta', {
      headers: authHeaders,
      body: { createTag: { name: 'MultiVIP', color: 'indigo' } },
    });
    assert.equal(createTagRes.status, 200);
    const createdTagId = createTagRes.json.createdTag?.id;
    assert.ok(createdTagId);
    const m2DocAfterTag = await siteMango2.readDocInternal(['tags']);
    assert.ok((m2DocAfterTag.data.tags || []).some(t => t.id === createdTagId && t.name === 'MultiVIP'), 'Tag mirrored to secondary site with matching ID');

    const repRes = await httpReq(srvMaster, 'POST', '/api/mobile/multi/workspace/meta', {
      headers: authHeaders,
      body: { site: 'mango2', setRepName: { account: 'wa_m2', repName: 'Ella M2' } },
    });
    assert.equal(repRes.status, 200);
    assert.equal(repRes.json.site, 'mango2');
    const m1DocRep = await siteMango.readDocInternal(['ai']);
    const m2DocRep = await siteMango2.readDocInternal(['ai']);
    assert.equal(m2DocRep.data.ai?.repNames?.wa_m2, 'Ella M2');
    assert.equal(m1DocRep.data.ai?.repNames?.wa_m1, undefined, 'Primary site ai.repNames untouched by mango2 setRepName');

    // 6. Lazy A4 ensureTags & ensureChatGroups on mango2 customer patch
    const patchRes = await httpReq(srvMango2, 'PATCH', '/api/mobile/customers/c_shared', {
      headers: authHeaders,
      body: {
        tags: ['VIP'],
        groups: ['cg_hot'],
        ensureTags: [{ id: 'tag_vip', name: 'VIP', color: 'amber', groupName: '默认分组' }],
        ensureChatGroups: [{ id: 'cg_hot', name: '高意向', color: 'rose' }],
      },
    });
    assert.equal(patchRes.status, 200);
    const m2DocLazy = await siteMango2.readDocInternal(['tags', 'chatGroups']);
    assert.ok((m2DocLazy.data.tags || []).some(t => t.id === 'tag_vip'));
    assert.ok((m2DocLazy.data.chatGroups || []).some(g => g.id === 'cg_hot'));

    // 7. Master GET /api/mobile/multi/wa-status merges accounts with site stamps
    const multiWa = await httpReq(srvMaster, 'GET', '/api/mobile/multi/wa-status', { headers: authHeaders });
    assert.equal(multiWa.status, 200);
    assert.deepEqual(multiWa.json.accounts.map(a => `${a.site}::${a.account}`).sort(), ['mango2::wa_m2', 'mango::wa_m1']);

    // 8. Register iOS device for mango (via primary sub-site mango, matching iOS MobileAPIClient) -> multiplexed SSE + cross-site APNs verification
    const devTok = 'd'.repeat(64);
    const pushReg = await httpReq(srvMango, 'POST', '/api/mobile/push/register', { headers: authHeaders, body: { deviceToken: devTok, environment: 'production' } });
    assert.equal(pushReg.status, 200);

    const sseWaEvents = [];
    const sseReady = new Promise((resolve, reject) => {
      const addr = srvMaster.address();
      const sreq = http.request({ host: '127.0.0.1', port: addr.port, method: 'GET', path: '/api/mobile/multi/stream', headers: authHeaders }, sres => {
        if (sres.statusCode !== 200) return reject(new Error(`Multi SSE status ${sres.statusCode}`));
        sres.setEncoding('utf8');
        let buf = '';
        sres.on('data', chunk => {
          buf += chunk;
          const frames = buf.split('\n\n');
          buf = frames.pop();
          for (const frame of frames) {
            if (frame.includes('event: ready')) resolve(sreq);
            if (frame.includes('event: wa')) {
              const dataLine = frame.split('\n').find(l => l.startsWith('data: '));
              if (dataLine) sseWaEvents.push(JSON.parse(dataLine.slice(6)));
            }
          }
        });
      });
      sreq.on('error', reject);
      sreq.end();
    });
    const sseReq = await sseReady;
    await new Promise(r => setTimeout(r, 80));

    const sendSignedHook = async (srv, sessionId, evtId, chatId, bodyText) => {
      const raw = JSON.stringify({
        event: 'message.received',
        sessionId,
        idempotencyKey: evtId,
        timestamp: new Date().toISOString(),
        data: { id: evtId, from: chatId, chatId, body: bodyText, type: 'chat', fromMe: false, notifyName: 'Buyer' },
      });
      const sig = crypto.createHmac('sha256', hookSecret).update(raw).digest('hex');
      const r = await httpReq(srv, 'POST', '/api/wa/hook', { headers: { 'X-OpenWA-Signature': `sha256=${sig}` }, body: raw });
      assert.equal(r.status, 200);
    };

    await sendSignedHook(srvMango, 'sess_m1', 'evt_ms_1', '15551112222@c.us', 'Hello on mango 1');
    await sendSignedHook(srvMango2, 'sess_m2', 'evt_ms_2', '15551112222@c.us', 'Hello on mango 2');
    await sendSignedHook(srvYang, 'sess_y1', 'evt_ms_y', '15559998888@c.us', 'Hello on yang');
    await new Promise(r => setTimeout(r, 150));
    sseReq.destroy();

    assert.ok(sseWaEvents.some(e => e.site === 'mango' && e.text === 'Hello on mango 1'), `Multiplexed SSE received mango event (got: ${JSON.stringify(sseWaEvents)})`);
    assert.ok(sseWaEvents.some(e => e.site === 'mango2' && e.text === 'Hello on mango 2'), `Multiplexed SSE received mango2 event (got: ${JSON.stringify(sseWaEvents)})`);
    assert.ok(!sseWaEvents.some(e => e.site === 'yang'), 'Multiplexed SSE isolated from yang');

    // APNs pushed to mango's single iOS device for BOTH mango and mango2, never yang
    const m2Push = apnsCalls.find(c => c.body?.site === 'mango2' && c.path === `/3/device/${devTok}`);
    assert.ok(m2Push, 'Secondary site mango2 delivered APNs push to mango device');
    assert.equal(m2Push.body.aps['thread-id'], 'mango2::15551112222@c.us');
    assert.ok(!apnsCalls.some(c => c.body?.site === 'yang' && c.path === `/3/device/${devTok}`), 'Unbound site yang never pushed to mango device');

    // 9. Multi-site CRM aggregation: today sales + notifications + customer access include mango & mango2, exclude yang
    const nowIso = new Date().toISOString();
    const ingestPaid = (eventId, storeId, domain, buyer, ordNo, amount, phone, email, name) => {
      crmHub.service.ingestOmsEvent({
        eventId,
        eventType: 'hq.order.upserted',
        envelope: {
          storeId,
          storeDomain: domain,
          mediaBuyer: buyer,
          occurredAt: nowIso,
          order: {
            id: `${storeId}:${ordNo}`,
            recordKind: 'order',
            orderNumber: ordNo,
            orderStatus: 'paid',
            amount,
            placedAt: nowIso,
            paidAt: nowIso,
            updatedAt: nowIso,
            customerIdentity: { phone, email, name },
          },
        },
        nowIso,
      });
    };
    ingestPaid('evt_ms_ord1', 's0010', 'm1.example.com', 'mango', 'ORD_M1', '100.00', '+15551110001', 'm1@example.com', 'M1 Buyer');
    ingestPaid('evt_ms_ord2', 's0020', 'm2.example.com', 'mango2', 'ORD_M2', '250.00', '+15551110002', 'm2@example.com', 'M2 Buyer');
    ingestPaid('evt_ms_ord3', 's0030', 'y1.example.com', 'yang', 'ORD_Y1', '999.00', '+15551110003', 'y1@example.com', 'Y1 Buyer');

    const todaySales = await httpReq(srvMaster, 'GET', '/api/mobile/sales/today', { headers: authHeaders });
    assert.equal(todaySales.status, 200);
    assert.equal(todaySales.json.todayOrderCount, 2);
    assert.equal(todaySales.json.todayRevenue, '350.00');

    const notifRes = await httpReq(srvMaster, 'GET', '/api/crm/notifications?status=pending', { headers: authHeaders });
    assert.equal(notifRes.status, 200);
    const notifStores = new Set((notifRes.json.items || []).map(n => n.storeId));
    assert.equal(notifStores.has('s0010'), true);
    assert.equal(notifStores.has('s0020'), true);
    assert.equal(notifStores.has('s0030'), false, 'Unbound yang notifications excluded');
  } finally {
    try { crmHub.close(); } catch {}
    try { mobileMaster.close(); } catch {}
    try { mobileMango.close(); } catch {}
    try { mobileMango2.close(); } catch {}
    try { mobileYang.close(); } catch {}
    try { waMango.close?.(); } catch {}
    try { waMango2.close?.(); } catch {}
    try { waYang.close?.(); } catch {}
    try { apnsMaster.close(); } catch {}
    try { apnsMango.close(); } catch {}
    try { apnsMango2.close(); } catch {}
    try { apnsYang.close(); } catch {}
    try { siteMaster.close?.(); } catch {}
    try { siteMango.close?.(); } catch {}
    try { siteMango2.close?.(); } catch {}
    try { siteYang.close?.(); } catch {}
    for (const s of [srvMaster, srvMango, srvMango2, srvYang]) {
      s.closeAllConnections?.();
      await new Promise(resolve => s.close(resolve));
    }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('Undirected site graph (site_links): symmetric visibility, 3-node connected component, bridge unlink, and restart-safe legacy user_sites migration', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const { openAuth, userAllowedSites, userCanAccessSite } = require('./site-auth.cjs');
  const dir = makeTempDir('wa-site-graph-');
  const dbPath = path.join(dir, 'auth.db');

  // 1) Simulate a pre-existing legacy auth.db with only a directed user_sites row (mango -> lijun)
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      role TEXT NOT NULL, site TEXT, password TEXT NOT NULL,
      must_change INTEGER NOT NULL DEFAULT 1, disabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
    );
    CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL);
    CREATE TABLE user_sites (user_id INTEGER NOT NULL, site TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (user_id, site));
  `);
  const nowIso = new Date().toISOString();
  raw.prepare(`INSERT INTO users (id, username, name, role, site, password, must_change, disabled, created_at) VALUES (1, 'mango', 'Mango', 'agent', 'mango', 'scrypt$00$00', 0, 0, ?)`).run(nowIso);
  raw.prepare(`INSERT INTO users (id, username, name, role, site, password, must_change, disabled, created_at) VALUES (2, 'lijun', 'Lijun', 'agent', 'lijun', 'scrypt$00$00', 0, 0, ?)`).run(nowIso);
  raw.prepare(`INSERT INTO users (id, username, name, role, site, password, must_change, disabled, created_at) VALUES (3, 'yang', 'Yang', 'agent', 'yang', 'scrypt$00$00', 0, 0, ?)`).run(nowIso);
  raw.prepare(`INSERT INTO user_sites (user_id, site, created_at) VALUES (1, 'lijun', ?)`).run(nowIso);
  raw.close();

  // 2) Opening auth migrates legacy mango -> lijun into undirected edge lijun <-> mango
  let auth = openAuth(dbPath);
  try {
    assert.deepEqual(auth.listSiteLinks(), [['lijun', 'mango']]);
    const users1 = auth.listUsers();
    const uMango1 = users1.find(u => u.username === 'mango');
    const uLijun1 = users1.find(u => u.username === 'lijun');
    const uYang1 = users1.find(u => u.username === 'yang');

    assert.deepEqual(uMango1.sites, ['mango', 'lijun']);
    assert.deepEqual(uLijun1.sites, ['lijun', 'mango'], 'lijun MUST symmetrically see mango!');
    assert.deepEqual(uYang1.sites, ['yang']);
    assert.equal(userCanAccessSite(uLijun1, 'mango'), true);
    assert.equal(userCanAccessSite(uMango1, 'lijun'), true);
    assert.deepEqual(auth.listUsersForSite('mango').map(u => u.username).sort(), ['lijun', 'mango']);
    assert.deepEqual(auth.listUsersForSite('lijun').map(u => u.username).sort(), ['lijun', 'mango']);

    // 3) Add edge lijun <-> yang (keeping lijun <-> mango) -> 3-node connected component {mango, lijun, yang}!
    auth.setUserSites('lijun', ['mango', 'yang']);
    assert.deepEqual(auth.listSiteLinks(), [['lijun', 'mango'], ['lijun', 'yang']]);
    const users2 = auth.listUsers();
    const uMango2 = users2.find(u => u.username === 'mango');
    const uLijun2 = users2.find(u => u.username === 'lijun');
    const uYang2 = users2.find(u => u.username === 'yang');

    assert.deepEqual(userAllowedSites(uMango2).sort(), ['lijun', 'mango', 'yang']);
    assert.deepEqual(userAllowedSites(uLijun2).sort(), ['lijun', 'mango', 'yang']);
    assert.deepEqual(userAllowedSites(uYang2).sort(), ['lijun', 'mango', 'yang']);
    assert.deepEqual(auth.listUsersForSite('mango').map(u => u.username).sort(), ['lijun', 'mango', 'yang']);
    assert.deepEqual(auth.listUsersForSite('yang').map(u => u.username).sort(), ['lijun', 'mango', 'yang']);

    // 4) Remove bridge edge lijun <-> mango from lijun's side (leaving only lijun <-> yang)
    auth.setUserSites('lijun', ['yang']);
    assert.deepEqual(auth.listSiteLinks(), [['lijun', 'yang']]);
    const users3 = auth.listUsers();
    assert.deepEqual(users3.find(u => u.username === 'mango').sites, ['mango']);
    assert.deepEqual(users3.find(u => u.username === 'lijun').sites, ['lijun', 'yang']);
    assert.deepEqual(users3.find(u => u.username === 'yang').sites, ['yang', 'lijun']);
    assert.deepEqual(auth.listUsersForSite('mango').map(u => u.username).sort(), ['mango']);
    assert.deepEqual(auth.listUsersForSite('yang').map(u => u.username).sort(), ['lijun', 'yang']);

    // 5) Reopen auth.db: deleted legacy edge mango <-> lijun MUST NOT resurrect!
    auth.close();
    auth = openAuth(dbPath);
    assert.deepEqual(auth.listSiteLinks(), [['lijun', 'yang']]);
    assert.deepEqual(auth.listUsers().find(u => u.username === 'mango').sites, ['mango']);
  } finally {
    try { auth.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
