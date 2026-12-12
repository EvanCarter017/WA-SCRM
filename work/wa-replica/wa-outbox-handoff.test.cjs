'use strict';

// Wave M2A integration tests:
// - OpenWA Low-Availability Pipe resilience (durable outbox enqueue/dedup/auto-flush/reroute/cancel)
// - Proactive inbound media archiver serving cached media even when OpenWA is offline
// - Server-side atomic lossless account handoff (`POST /api/wa/handoff-account`) with offline old account
// Run with Node 22.13+: node --test work/wa-replica/wa-outbox-handoff.test.cjs

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const siteApi = require('./site-api.cjs');
const openwaLink = require('./openwa-link.cjs');
const { openCrmDb } = require('./crm-hub-db.cjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-scrm-m2a-'));
let clock = Date.parse('2026-12-12T01:00:00Z');
const KEY = 'owa_k1_m2a_test_key_0123456789';
const SECRET = 'm2a-hook-secret-0123456789abcdef0123456789abcdef';
const HOOK_URL = 'http://127.0.0.1:8141/api/wa/hook';
const PASSWORD = 'correct horse battery m2a';
const settingsFile = path.join(tmp, 'openwa-mango.env');

const gw = {
  online: true,
  sessions: new Map(),
  hooks: new Map(),
  sends: [],
  media: new Map(),
};

const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

const gateway = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    const answer = (status, json) => {
      res.writeHead(status, json === undefined ? {} : { 'Content-Type': 'application/json' });
      res.end(json === undefined ? '' : JSON.stringify(json));
    };
    if (!gw.online) return answer(503, { error: 'Service Unavailable', message: 'OpenWA pipe offline' });
    if (req.headers['x-api-key'] !== KEY) return answer(401, { error: 'Unauthorized' });
    const parts = req.url.split('?')[0].split('/');
    const sessionId = parts[3];
    const action = parts[4];
    const third = parts[5];
    const fourth = parts[6];
    if (!sessionId) {
      if (req.method === 'GET') return answer(200, [...gw.sessions.values()]);
      const s = { id: crypto.randomUUID(), name: body.name, status: 'ready', phone: '13142247402', engineLoaded: true };
      gw.sessions.set(s.id, s);
      gw.hooks.set(s.id, []);
      return answer(201, s);
    }
    const s = gw.sessions.get(sessionId);
    if (!s) return answer(404, { error: 'Not Found' });
    if (!action) return answer(200, s);
    if (action === 'webhooks') {
      if (req.method === 'GET') return answer(200, gw.hooks.get(sessionId) || []);
      const h = { id: crypto.randomUUID(), url: body.url, events: body.events };
      (gw.hooks.get(sessionId) || []).push(h);
      return answer(201, h);
    }
    if (action === 'chats') return answer(200, []);
    if (action === 'messages' && third === 'send-text') {
      if (s.status !== 'ready') return answer(409, { message: 'session not connected' });
      const msgId = `true_${body.chatId}_OUT_${gw.sends.length + 1}`;
      gw.sends.push({ sessionId, to: body.chatId, text: body.text, id: msgId });
      return answer(200, { messageId: msgId, timestamp: Math.floor(clock / 1000) });
    }
    if (action === 'messages' && fourth && parts[7] === 'media') {
      const m = gw.media.get(decodeURIComponent(fourth));
      if (!m) return answer(404, { error: 'Not Found' });
      res.writeHead(200, { 'Content-Type': m.mimetype, 'Content-Disposition': `attachment; filename="${m.filename || 'file.jpg'}"`, 'Content-Length': m.bytes.length });
      return res.end(m.bytes);
    }
    return answer(404, { error: 'Not Found' });
  });
});

let site, wa, front, baseUrl, gwUrl, cookie;

async function reqJson(method, pathname, { body = null, headers = {} } = {}) {
  const res = await fetch(baseUrl + pathname, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, headers: res.headers };
}

function sendHook(event, sessionId, data) {
  const payload = JSON.stringify({ event, sessionId, idempotencyKey: crypto.randomUUID(), timestamp: new Date(clock).toISOString(), data });
  const sig = crypto.createHmac('sha256', SECRET).update(payload).digest('hex');
  return fetch(baseUrl + '/api/wa/hook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-OpenWA-Signature': `sha256=${sig}`,
      'X-Webhook-Event': event,
      'X-Webhook-Delivery': crypto.randomUUID(),
    },
    body: payload,
  });
}

test.before(async () => {
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  gwUrl = `http://127.0.0.1:${gateway.address().port}`;
  fs.writeFileSync(settingsFile, `OPENWA_BASE_URL=${gwUrl}\nOPENWA_API_KEY=${KEY}\nOPENWA_HOOK_URL=${HOOK_URL}\nOPENWA_HOOK_SECRET=${SECRET}\n`);

  site = siteApi.create({ dir: tmp, siteId: 'mango', now: () => clock });
  await site.auth.createUser({ username: 'mango', name: 'Jessica', role: 'agent', site: 'mango', password: PASSWORD, mustChange: false });
  wa = openwaLink.create({
    dir: tmp,
    siteId: 'mango',
    settingsFile,
    site,
    now: () => clock,
    sync: { every: 0, delay: 10, pause: 0 },
    deepSync: { auto: false, limit: 0 },
  });

  front = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname.startsWith('/api/wa/')) return wa.handle(req, res, pathname);
    if (pathname.startsWith('/api/')) return site.handle(req, res, pathname);
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => front.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${front.address().port}`;

  const login = await reqJson('POST', '/api/auth/login', { body: { username: 'mango', password: PASSWORD } });
  assert.equal(login.status, 200);
  cookie = (login.headers.getSetCookie ? login.headers.getSetCookie() : [login.headers.get('set-cookie')])
    .map(c => String(c || '').split(';')[0])
    .filter(Boolean)
    .join('; ');
});

test.after(async () => {
  await new Promise(r => front?.close(r));
  await new Promise(r => gateway?.close(r));
  wa?.close();
  await site?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Wave M2A durable outbox: offline enqueue, dedup, reconnect FIFO auto-flush, reroute, and cancel', async () => {
  // Register two accounts in wa store: accOld (disconnected) and accNew (ready)
  const sessOld = { id: crypto.randomUUID(), name: 'scrm-mango-accOld', status: 'disconnected', phone: '12136591035', engineLoaded: false };
  const sessNew = { id: crypto.randomUUID(), name: 'scrm-mango-accNew', status: 'ready', phone: '13142247402', engineLoaded: true };
  gw.sessions.set(sessOld.id, sessOld);
  gw.sessions.set(sessNew.id, sessNew);
  wa.store.addAccount('accOld', sessOld.id, 'hkOld', '1');
  wa.store.addAccount('accNew', sessNew.id, 'hkNew', '1');

  // 1. Enqueue while accOld is disconnected
  const enq1 = await reqJson('POST', '/api/wa/outbox/enqueue', {
    body: { account: 'accOld', to: '17873156274@c.us', text: 'Hola Gianna! Queued while offline.', requestId: 'req_m2a_001', customerId: 'cust_gianna' },
  });
  assert.equal(enq1.status, 200);
  assert.equal(enq1.json.ok, true);
  assert.equal(enq1.json.delivered, false);
  assert.equal(enq1.json.item.status, 'queued');
  assert.equal(enq1.json.counts.queued, 1);

  // 2. Idempotent deduplication by requestId
  const enqDup = await reqJson('POST', '/api/wa/outbox/enqueue', {
    body: { account: 'accOld', to: '17873156274@c.us', text: 'Hola Gianna! Queued while offline.', requestId: 'req_m2a_001', customerId: 'cust_gianna' },
  });
  assert.equal(enqDup.status, 200);
  assert.equal(enqDup.json.deduplicated, true);
  assert.equal(enqDup.json.item.id, enq1.json.item.id);
  assert.equal(enqDup.json.counts.queued, 1);

  // 3. GET /api/wa/status exposes engine telemetry independently of OpenWA state
  const st = await reqJson('GET', '/api/wa/status');
  assert.equal(st.status, 200);
  assert.equal(st.json.engine.healthy, true);
  assert.equal(st.json.engine.outboxQueued, 1);

  // 4. OpenWA reconnects (session.status = ready) -> FIFO auto-flusher delivers automatically!
  sessOld.status = 'ready';
  const hookRes = await sendHook('session.status', sessOld.id, { status: 'ready', phone: '12136591035' });
  assert.equal(hookRes.status, 200);

  // Wait up to 2s for async FIFO flusher to deliver
  for (let i = 0; i < 40; i++) {
    const ob = await reqJson('GET', '/api/wa/outbox');
    const row = ob.json.items.find(x => x.id === enq1.json.item.id);
    if (row && row.status === 'sent') break;
    await new Promise(r => setTimeout(r, 50));
  }
  const afterFlush = await reqJson('GET', '/api/wa/outbox');
  const deliveredRow = afterFlush.json.items.find(x => x.id === enq1.json.item.id);
  assert.equal(deliveredRow.status, 'sent');
  assert.equal(gw.sends.length, 1);
  assert.equal(gw.sends[0].text, 'Hola Gianna! Queued while offline.');

  // Verify outbox.delivered event landed in feed
  const claim = await reqJson('POST', '/api/wa/claim', { body: { client: 'test_client_m2a' } });
  assert.equal(claim.status, 200);
  const feed = await reqJson('GET', `/api/wa/events?client=test_client_m2a&after=0&wait=0`);
  assert.equal(feed.status, 200);
  const obEvent = feed.json.events.find(e => e.kind === 'outbox' && e.outboxId === enq1.json.item.id);
  assert.ok(obEvent, 'expected outbox.delivered event in WA feed');

  // 5. Cross-account re-route: enqueue on disconnected accOld, retry via online accNew
  sessOld.status = 'disconnected';
  const enq2 = await reqJson('POST', '/api/wa/outbox/enqueue', {
    body: { account: 'accOld', to: '17876087945@c.us', text: 'Reroute to new WA number', requestId: 'req_m2a_002' },
  });
  assert.equal(enq2.json.item.status, 'queued');
  const reroute = await reqJson('POST', '/api/wa/outbox/retry', {
    body: { id: enq2.json.item.id, targetAccount: 'accNew' },
  });
  assert.equal(reroute.status, 200);
  assert.equal(reroute.json.delivered, true);
  assert.equal(reroute.json.item.account, 'accNew');
  assert.equal(reroute.json.item.status, 'sent');
  assert.equal(gw.sends.length, 2);
  assert.equal(gw.sends[1].sessionId, sessNew.id);

  // 6. Cancel queued outbox item
  const enq3 = await reqJson('POST', '/api/wa/outbox/enqueue', {
    body: { account: 'accOld', to: '17876087945@c.us', text: 'Cancel me', requestId: 'req_m2a_003' },
  });
  const cancelled = await reqJson('POST', '/api/wa/outbox/cancel', { body: { id: enq3.json.item.id } });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.item.status, 'cancelled');
});

test('Wave M2A proactive inbound media archiver serves cached media when OpenWA goes offline', async () => {
  const sessNew = [...gw.sessions.values()].find(s => s.name === 'scrm-mango-accNew');
  const msgId = 'false_17873156274@c.us_MEDIA_WARM_1';
  gw.media.set(msgId, { mimetype: 'image/jpeg', bytes: jpegBytes, filename: 'receipt.jpg' });

  const hr = await sendHook('message.received', sessNew.id, {
    id: msgId,
    chatId: '17873156274@c.us',
    from: '17873156274@c.us',
    fromMe: false,
    type: 'image',
    body: 'Payment receipt',
    hasMedia: true,
    media: { mimetype: 'image/jpeg', filename: 'receipt.jpg' },
    timestamp: Math.floor(clock / 1000),
  });
  assert.equal(hr.status, 200);

  // Wait briefly for proactive warm media archiver to fetch & write disk cache
  const mediaDir = path.join(tmp, 'wa-media-mango');
  for (let i = 0; i < 40; i++) {
    if (fs.existsSync(mediaDir) && fs.readdirSync(mediaDir).some(f => f.endsWith('.json'))) break;
    await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(fs.existsSync(mediaDir) && fs.readdirSync(mediaDir).some(f => f.endsWith('.json')), 'proactive archiver must warm disk cache');

  // Now take OpenWA COMPLETELY OFFLINE (HTTP 503) and prove GET /api/wa/media STILL serves the image!
  gw.online = false;
  try {
    const mRes = await fetch(`${baseUrl}/api/wa/media?account=accNew&chat=${encodeURIComponent('17873156274@c.us')}&id=${encodeURIComponent(msgId)}`, {
      headers: { Cookie: cookie },
    });
    assert.equal(mRes.status, 200);
    const buf = Buffer.from(await mRes.arrayBuffer());
    assert.equal(buf.equals(jpegBytes), true);
  } finally {
    gw.online = true;
  }
});

test('Wave M2A server-side atomic lossless account handoff works with offline/unlinked old account', async () => {
  // Remove accOld from OpenWA store completely (simulating banned/removed old WhatsApp number)
  wa.store.removeAccount('accOld');

  // Seed CRM touchpoint in crm.db pointing to old customer c_old_jenn
  const crm = openCrmDb(path.join(tmp, 'crm.db'));
  try {
    const nowIso = new Date(clock).toISOString();
    crm.prepare(`INSERT OR IGNORE INTO crm_customers (id, name, primary_phone, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
      .run('crm_jenn', 'Jennifer Gonzalez', '+17876087945', nowIso, nowIso);
    crm.prepare(`INSERT OR REPLACE INTO crm_wa_touchpoints (customer_id, site_id, wa_chat_id, legacy_customer_id, last_message_at, last_preview, last_side) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run('crm_jenn', 'mango', '17876087945@c.us', 'c_old_jenn', nowIso, 'old msg', 'in');
  } finally {
    crm.close();
  }

  // Seed site workspace doc with overlapping customer (Jennifer) + exclusive customer (Carlos)
  const doc0 = site.data.read();
  site.data.write({
    baseVersion: doc0.version,
    by: 'mango',
    set: {
      accounts: [
        { id: 'accOld', name: 'Old Banned 1035', phone: '+12136591035', status: 'offline' },
        { id: 'accNew', name: 'New 7402', phone: '+13142247402', status: 'online' },
      ],
      customers: [
        {
          id: 'c_old_jenn',
          account: 'accOld',
          waChat: '17876087945@c.us',
          phone: '+17876087945',
          name: 'Jennifer Gonzalez',
          tier: 'S',
          customerStatus: 'converted',
          tags: ['VIP'],
          pinned: true,
          lastAt: clock - 300000,
        },
        {
          id: 'c_new_jenn',
          account: 'accNew',
          waChat: '17876087945@c.us',
          phone: '+17876087945',
          name: '+1 (787) 608-7945',
          tier: 'D',
          customerStatus: '',
          tags: [],
          lastAt: clock - 10000,
        },
        {
          id: 'c_old_carlos',
          account: 'accOld',
          waChat: '17875551234@c.us',
          phone: '+17875551234',
          name: 'Carlos Rivera',
          tier: 'A',
          customerStatus: 'abandoned',
          lastAt: clock - 200000,
        },
      ],
      'messages/c_old_jenn': [
        { id: 'm1', wa: 'wa_old_1', side: 'out', text: 'Order confirmed!', translated: '订单已确认！', status: 'read', reactions: [{ emoji: '❤️', by: 'customer' }], at: clock - 500000 },
        { id: 'm2', wa: 'wa_old_2', side: 'in', text: 'Thank you Jessica!', translated: '谢谢 Jessica！', at: clock - 400000 },
      ],
      'messages/c_new_jenn': [
        { id: 'm3', wa: 'wa_new_1', side: 'out', text: 'Hi Jennifer, this is my new number!', status: 'delivered', at: clock - 10000 },
      ],
      'messages/c_old_carlos': [
        { id: 'm4', wa: 'wa_old_c1', side: 'in', text: 'Interested in RT10', at: clock - 200000 },
      ],
    },
  });

  // Also queue an outbox message on accOld -> must be atomically rerouted to accNew!
  const obOnOld = await reqJson('POST', '/api/wa/outbox/enqueue', {
    body: { account: 'accOld', to: '17875551234@c.us', text: 'Followup after handoff', requestId: 'req_m2a_handoff_ob' },
  });
  assert.equal(obOnOld.status, 200);

  // Execute atomic server handoff!
  const ho = await reqJson('POST', '/api/wa/handoff-account', {
    body: { fromAccount: 'accOld', toAccount: 'accNew' },
  });
  assert.equal(ho.status, 200);
  assert.equal(ho.json.ok, true);
  assert.equal(ho.json.merged, 1);
  assert.equal(ho.json.moved, 1);
  assert.equal(ho.json.outboxRerouted, 1);
  assert.ok(ho.json.backupFile && fs.existsSync(path.join(tmp, 'backups', ho.json.backupFile)), 'pre-handoff backup JSON must exist on disk');

  // Inspect resulting workspace doc
  const after = site.data.read().data;
  assert.equal(after.customers.filter(c => c.account === 'accOld').length, 0, 'zero customers left on accOld');
  const jenn = after.customers.find(c => c.id === 'c_new_jenn');
  assert.ok(jenn, 'target customer c_new_jenn must exist');
  assert.equal(jenn.name, 'Jennifer Gonzalez', 'superior real name must beat phone-like name');
  assert.equal(jenn.tier, 'S', 'superior tier S must win over D');
  assert.equal(jenn.customerStatus, 'converted');
  assert.equal(jenn.pinned, true);
  assert.ok(jenn.tags.includes('VIP'));

  const jennMsgs = after.messages.c_new_jenn;
  assert.equal(jennMsgs.length, 4, '2 legacy + 1 handoff divider + 1 new');
  assert.equal(jennMsgs[0].legacyAccount, 'accOld');
  assert.equal(jennMsgs[0].status, 'read');
  assert.equal(jennMsgs[0].translated, '订单已确认！');
  assert.deepEqual(jennMsgs[0].reactions, [{ emoji: '❤️', by: 'customer' }]);
  assert.equal(jennMsgs[1].legacyAccount, 'accOld');
  assert.equal(jennMsgs[2].type, 'handoff');
  assert.equal(jennMsgs[3].id, 'm3');
  assert.equal(jennMsgs[3].legacyAccount, undefined);

  const carlos = after.customers.find(c => c.id === 'c_old_carlos');
  assert.ok(carlos && carlos.account === 'accNew', 'exclusive customer must move cleanly to accNew');
  assert.equal(after.messages.c_old_carlos[0].legacyAccount, 'accOld');

  // Verify CRM touchpoint remapped to c_new_jenn
  const crmCheck = openCrmDb(path.join(tmp, 'crm.db'));
  try {
    const tp = crmCheck.prepare(`SELECT legacy_customer_id FROM crm_wa_touchpoints WHERE customer_id = 'crm_jenn' AND site_id = 'mango'`).get();
    assert.equal(tp.legacy_customer_id, 'c_new_jenn');
  } finally {
    crmCheck.close();
  }

  // Verify rerouted outbox item was auto-flushed via accNew
  for (let i = 0; i < 40; i++) {
    const ob = await reqJson('GET', '/api/wa/outbox');
    const row = ob.json.items.find(x => x.id === obOnOld.json.item.id);
    if (row && row.status === 'sent') break;
    await new Promise(r => setTimeout(r, 50));
  }
  const obFinal = await reqJson('GET', '/api/wa/outbox');
  const reroutedItem = obFinal.json.items.find(x => x.id === obOnOld.json.item.id);
  assert.equal(reroutedItem.account, 'accNew');
  assert.equal(reroutedItem.status, 'sent');
});
