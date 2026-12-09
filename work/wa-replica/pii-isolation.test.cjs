'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const siteApi = require('./site-api.cjs');
const openwaLink = require('./openwa-link.cjs');
const { openCrmDb } = require('./crm-hub-db.cjs');
const { createCrmHubApi } = require('./crm-hub-api.cjs');
const { signPostHeaders } = require('./crm-hub-shared.cjs');
const { DatabaseSync } = require('node:sqlite');
const piiGuard = require('./pii-guard.cjs');

function makeTempDir(prefix = 'wa-pii-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function connectRawWs({ port, cookie }) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/api/crm/ws',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
        Cookie: cookie,
      },
    });
    req.on('upgrade', (_res, socket) => {
      const frames = [];
      let buf = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          let len = buf[1] & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) break;
            len = buf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (buf.length < 10) break;
            len = Number(buf.readBigUInt64BE(2));
            off = 10;
          }
          if (buf.length < off + len) break;
          const payload = buf.subarray(off, off + len);
          buf = buf.subarray(off + len);
          if (opcode === 0x1) {
            try { frames.push(JSON.parse(payload.toString('utf8'))); } catch {}
          }
        }
      });
      resolve({
        status: 101,
        frames,
        close: () => { try { socket.destroy(); } catch {} },
      });
    });
    req.on('response', (res) => {
      res.resume();
      resolve({ status: res.statusCode, frames: [], close: () => {} });
    });
    req.on('error', reject);
    req.end();
  });
}

async function startFakeOpenWa() {
  const sent = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch {}
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'POST' && /\/messages\/send-text$/.test(url.pathname)) {
        sent.push({ kind: 'text', body });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ messageId: `true_${body.chatId}_MOCKMSG1`, timestamp: Math.floor(Date.now() / 1000) }));
        return;
      }
      if (req.method === 'GET' && /\/contacts\/check\/(\d+)$/.test(url.pathname)) {
        const num = url.pathname.match(/\/contacts\/check\/(\d+)$/)[1];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ exists: true, whatsappId: `${num}@c.us`, name: 'Real WA Contact', isBusiness: false }));
        return;
      }
      if (req.method === 'GET' && /\/groups\//.test(url.pathname)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: '120363000011223344@g.us',
          name: 'VIP Group',
          description: 'Contact +1 (787) 718-1409 or rubeliss1@gmail.com for help',
          participants: [
            { id: '17877181409@c.us', number: '17877181409', name: '+1 (787) 718-1409', isAdmin: false },
            { id: '14155550199@c.us', number: '14155550199', name: 'Group Admin', isSuperAdmin: true },
          ],
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    sent,
    close: () => {
      server.closeAllConnections?.();
      return new Promise((r) => server.close(r));
    },
  };
}

async function startFullStack(dir, { fakeWaUrl = '', cfSent = [] } = {}) {
  const prevOpenwaEnv = process.env.WA_SCRM_OPENWA_ENV;
  if (fakeWaUrl) {
    const envPath = path.join(dir, 'openwa.env');
    fs.writeFileSync(
      envPath,
      `OPENWA_BASE_URL=${fakeWaUrl}\nOPENWA_API_KEY=fake-key-123456\nOPENWA_HOOK_URL=http://127.0.0.1:1/api/wa/hook\nOPENWA_HOOK_SECRET=${'s'.repeat(40)}\n`,
      'utf8'
    );
    process.env.WA_SCRM_OPENWA_ENV = envPath;
  }
  const site = siteApi.create({ dir, siteId: 'mango' });
  const wa = fakeWaUrl
    ? openwaLink.create({
        dir,
        siteId: 'mango',
        site,
        sync: { every: 0, pause: 0, delay: 0 },
      })
    : null;
  await site.auth.createUser({ username: 'boss', password: 'BossPassword123!', name: '总主管', role: 'supervisor', mustChange: false });
  await site.auth.createUser({ username: 'admin1', password: 'AdminPassword123!', name: '管理员', role: 'admin', mustChange: false });
  await site.auth.createUser({ username: 'mango', password: 'MangoPassword123!', name: '芒果', role: 'agent', site: 'mango', mustChange: false });
  await site.auth.createUser({ username: 'guanghui', password: 'GuanghuiPassword123!', name: '光辉', role: 'agent', site: 'guanghui', mustChange: false });
  await site.auth.createUser({ username: 'techops', password: 'TechPassword123!', name: '运维', role: 'tech', mustChange: false });

  const emailFetchImpl = async (url, init) => {
    const payload = JSON.parse(init?.body || '{}');
    cfSent.push({ url: String(url), payload });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ success: true, result: { message_id: `<cf_${cfSent.length}@dalhoben.com>` } }),
    };
  };

  const crm = createCrmHubApi({
    dir,
    site,
    options: {
      enableTimers: false,
      storefrontSecret: 'test-sf-secret',
      omsSecret: 'test-oms-secret',
      emailFetchImpl,
    },
  });
  crm.service.setUserBoundStoreIds('mango', ['s0010']);
  crm.service.setUserBoundStoreIds('guanghui', ['s0008']);

  const server = http.createServer((req, res) => {
    const pathname = String(req.url || '/').split('?')[0];
    if (crm.isHubRoute(pathname)) {
      crm.handle(req, res, pathname).catch((err) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      });
      return;
    }
    if (wa && pathname.startsWith('/api/wa/')) {
      wa.handle(req, res, pathname);
      return;
    }
    site.handle(req, res, pathname);
  });
  server.on('upgrade', (req, socket, head) => {
    if (String(req.url || '').split('?')[0] === '/api/crm/ws') {
      crm.handleUpgrade(req, socket, head);
      return;
    }
    socket.destroy();
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const login = async (username, password) => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(res.status, 200, `login failed for ${username}`);
    return (res.headers.getSetCookie?.() || [res.headers.get('set-cookie')])
      .map((c) => String(c || '').split(';')[0])
      .filter(Boolean)
      .join('; ');
  };

  return {
    baseUrl,
    port,
    site,
    wa,
    crm,
    login,
    close: async () => {
      crm.close();
      wa?.close?.();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
      site.close();
      if (prevOpenwaEnv === undefined) delete process.env.WA_SCRM_OPENWA_ENV;
      else process.env.WA_SCRM_OPENWA_ENV = prevOpenwaEnv;
    },
  };
}

// =============================================================================
// 1. Unit Tests for pii-guard.cjs Primitives
// =============================================================================
test('1. pii-guard primitives: phone/email/name masking, body regex safety, 2A query classifier, and deterministic wac_ tokens', () => {
  // Phone & email masking
  assert.equal(piiGuard.maskPhone('+17877181409'), '+1 ***-***-1409');
  assert.equal(piiGuard.maskPhone('+447710173736'), '+***-***-3736');
  assert.equal(piiGuard.maskEmail('rubeliss1@gmail.com'), 'r***1@g***.com');
  assert.equal(piiGuard.maskEmail('ab@co.uk'), 'a***@c***.uk');

  // Phone-as-name & email-as-name handling
  assert.equal(
    piiGuard.maskDisplayName('+1 (920) 382-6557', { fallbackPhone: '+19203826557' }),
    '客户 · 尾号 6557'
  );
  assert.equal(
    piiGuard.maskDisplayName('+1 (920) 382-6557', { fallbackPhone: '+19203826557', shippingName: 'Elizabeth Moreno' }),
    'Elizabeth Moreno'
  );
  assert.equal(
    piiGuard.maskDisplayName('buyer@gmail.com', { fallbackEmail: 'buyer@gmail.com' }),
    'b***r@g***.com'
  );
  assert.equal(
    piiGuard.maskDisplayName('Ruben Diaz', { fallbackPhone: '+17877181409' }),
    'Ruben Diaz'
  );

  // Body regex masking MUST mask phones & emails while preserving tracking numbers, orders, prices, dates, ZIPs, URLs
  const sample = [
    'Hi! My phone is +1 (787) 718-1409 and backup 787-674-4579, email rubeliss1@gmail.com.',
    'Order #DH-10982 / US2026120901 total $365.00 placed on 2026-12-09.',
    'FedEx tracking 778899001122 and USPS 9400111899223344556677 to ZIP 00969.',
    'Track link https://dalhoben.com/orders/US2026120901?zip=00969',
  ].join('\n');
  const masked = piiGuard.maskBodyText(sample);
  assert.ok(!masked.includes('7877181409') && !masked.includes('718-1409'), 'US phone masked');
  assert.ok(!masked.includes('674-4579'), 'hyphenated phone masked');
  assert.ok(!masked.includes('rubeliss1@gmail.com'), 'email masked');
  assert.ok(masked.includes('[已脱敏号码 ***1409]'), 'readable phone placeholder');
  assert.ok(masked.includes('[已脱敏邮箱 r***1@g***.com]'), 'readable email placeholder');
  assert.ok(masked.includes('#DH-10982'), 'order number preserved');
  assert.ok(masked.includes('US2026120901'), 'alphanumeric order id preserved');
  assert.ok(masked.includes('$365.00'), 'price preserved');
  assert.ok(masked.includes('2026-12-09'), 'date preserved');
  assert.ok(masked.includes('778899001122'), '12-digit FedEx tracking preserved');
  assert.ok(masked.includes('9400111899223344556677'), '22-digit USPS tracking preserved');
  assert.ok(masked.includes('00969'), '5-digit ZIP preserved');

  // HTML masking preserves href attributes / tags while masking text
  const htmlOut = piiGuard.maskHtmlBody('<p>Call +1 787-718-1409 or write <a href="mailto:rubeliss1@gmail.com">rubeliss1@gmail.com</a>, track 778899001122.</p>');
  assert.ok(!htmlOut.includes('rubeliss1@gmail.com'), 'mailto & text email masked');
  assert.ok(!htmlOut.includes('718-1409'), 'phone in HTML masked');
  assert.ok(htmlOut.includes('778899001122'), 'tracking in HTML preserved');

  // Shipping address masking keeps street/city/state/postalCode and masks ONLY phone/email
  const addrMasked = piiGuard.maskShippingAddress({
    name: 'Ruben Diaz',
    street: '123 Ocean Ave',
    city: 'Guaynabo',
    state: 'PR',
    postalCode: '00969',
    country: 'US',
    phone: '+17877181409',
    email: 'rubeliss1@gmail.com',
  });
  assert.equal(addrMasked.street, '123 Ocean Ave');
  assert.equal(addrMasked.postalCode, '00969');
  assert.equal(addrMasked.phone, '+1 ***-***-1409');
  assert.equal(addrMasked.email, 'r***1@g***.com');

  // 2A Search classifier
  assert.equal(piiGuard.classifyAgentSearchQuery('rubeliss1@gmail.com').blocked, true);
  assert.equal(piiGuard.classifyAgentSearchQuery('+1 (787) 718-1409').blocked, true);
  assert.equal(piiGuard.classifyAgentSearchQuery('7877181409').blocked, true);
  assert.equal(piiGuard.classifyAgentSearchQuery('1409').blocked, false);
  assert.equal(piiGuard.classifyAgentSearchQuery('1409').tail4, '1409');
  assert.equal(piiGuard.classifyAgentSearchQuery('尾号 1409').tail4, '1409');
  assert.equal(piiGuard.classifyAgentSearchQuery('940011189922334455').blocked, false); // >=12 digits tracking
  assert.equal(piiGuard.classifyAgentSearchQuery('#DH-10982').blocked, false);
  assert.equal(piiGuard.classifyAgentSearchQuery('00969').blocked, false);
  assert.equal(piiGuard.classifyAgentSearchQuery('Ruben').blocked, false);

  // Deterministic chat alias tokenization
  const dir = makeTempDir('wa-pii-alias-');
  try {
    const db = openCrmDb(path.join(dir, 'crm.db'));
    const t1 = piiGuard.tokenizeChatId(db, '17877181409@c.us');
    const t2 = piiGuard.tokenizeChatId(db, '17877181409@c.us');
    assert.match(t1, /^wac_[a-f0-9]{24}$/);
    assert.equal(t1, t2, 'tokenization must be deterministic');
    assert.equal(piiGuard.resolveChatToken(db, t1), '17877181409@c.us');
    assert.equal(piiGuard.tokenizeChatId(db, '120363000011223344@g.us'), '120363000011223344@g.us', 'groups stay untouched');
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =============================================================================
// 2. Full-Stack Zero-Leak, 1A Isolation, 2A Search, Masked Email/WA & Governance
// =============================================================================
test('2. Full-stack zero-leak: CRM/Email/WS/Sub-site/OpenWA masking, PUT write-back safety, 1A isolation, 2A search & Supervisor temp-unlock', async () => {
  const dir = makeTempDir('wa-pii-full-');
  let fakeWa = null;
  let app = null;
  const cfSent = [];

  try {
    fakeWa = await startFakeOpenWa();
    app = await startFullStack(dir, { fakeWaUrl: fakeWa.baseUrl, cfSent });
    const mangoCookie = await app.login('mango', 'MangoPassword123!');
    const ghCookie = await app.login('guanghui', 'GuanghuiPassword123!');
    const bossCookie = await app.login('boss', 'BossPassword123!');
    const techCookie = await app.login('techops', 'TechPassword123!');

    // Configure s0010 email channel via tech
    const putEmailCh = await fetch(`${app.baseUrl}/api/site/tech/email`, {
      method: 'PUT',
      headers: { Cookie: techCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        storeId: 's0010',
        enabled: true,
        emailDomain: 'dalhoben.com',
        accountId: 'abcdef0123456789abcdef0123118c08',
        apiToken: 'cf_test_token_pii_0000111122223333',
      }),
    });
    assert.equal(putEmailCh.status, 200);

    // Seed cross-store customer (bought on BOTH s0010 mango AND s0008 guanghui) + phone-as-name customer
    const postOms = async (eventId, order) => {
      const raw = JSON.stringify({ eventType: 'oms.order.upserted', order });
      const res = await fetch(`${app.baseUrl}/api/oms-sync/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signPostHeaders('test-oms-secret', raw, eventId) },
        body: raw,
      });
      assert.equal(res.status, 200);
      return res.json();
    };

    const cross1 = await postOms('ev_pii_1', {
      id: 'oms_pii_s10',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      orderNumber: '#DH-7788',
      orderStatus: 'paid',
      fulfillmentStatus: 'in_transit',
      amount: '320.00',
      customerIdentity: { phone: '+17877181409', email: 'rubeliss1@gmail.com', name: 'Ruben Diaz' },
      shippingAddress: {
        name: 'Ruben Diaz',
        street: '888 Palm Blvd',
        city: 'San Juan',
        state: 'PR',
        postalCode: '00969',
        country: 'US',
        phone: '+17877181409',
        email: 'rubeliss1@gmail.com',
      },
      shipments: [{ trackingNumber: '940011189922334455', status: 'in_transit', lastEventText: 'Arrived San Juan' }],
      updatedAt: new Date().toISOString(),
    });
    await postOms('ev_pii_2', {
      id: 'oms_pii_s08',
      storeId: 's0008',
      storeDomain: 'lumornea.com',
      orderNumber: '#LR-9900',
      orderStatus: 'paid',
      fulfillmentStatus: 'delivered',
      amount: '410.00',
      customerIdentity: { phone: '+17877181409', email: 'rubeliss1@gmail.com', name: 'Ruben Diaz' },
      updatedAt: new Date().toISOString(),
    });

    // Phone-as-name customer on s0010 (NO real name anywhere)
    const phoneNamed = await postOms('ev_pii_3', {
      id: 'oms_pii_phone_name',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      orderNumber: '#DH-6557',
      orderStatus: 'abandoned',
      recordKind: 'abandoned',
      checkoutId: 'chk_6557',
      amount: '150.00',
      customerIdentity: { phone: '+19203826557', name: '+1 (920) 382-6557' },
      updatedAt: new Date().toISOString(),
    });

    // Guanghui adds private notes on Ruben
    assert.equal((await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(cross1.customerId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: ghCookie },
      body: JSON.stringify({ notes: '光辉私密跟进备注', tags: ['光辉专属标签'] }),
    })).status, 200);

    // Seed inbound email for Ruben with phone + email + tracking in body
    app.crm.service.ingestInboundEmail({
      fromEmail: 'rubeliss1@gmail.com',
      fromName: 'Ruben Diaz',
      toEmail: 'jessica@dalhoben.com',
      subject: 'Question on order #DH-7788 from rubeliss1@gmail.com',
      text: 'Please call me at +1 (787) 718-1409 or email rubeliss1@gmail.com. Tracking 940011189922334455!',
      html: '<p>Call +1 787-718-1409 or rubeliss1@gmail.com. Track 940011189922334455</p>',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      messageId: '<inbound-pii-1@gmail.com>',
    }, { eventId: 'in_pii_1' });

    // A) Check /api/crm/config piiStatus
    const cfgMango = await (await fetch(`${app.baseUrl}/api/crm/config`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(cfgMango.piiStatus.masked, true);
    assert.equal(cfgMango.piiStatus.crossIsolated, true);
    assert.equal(cfgMango.piiStatus.bodyMasking, true);
    assert.equal(cfgMango.piiStatus.tempUnlockUntil, null);

    const cfgBoss = await (await fetch(`${app.baseUrl}/api/crm/config`, { headers: { Cookie: bossCookie } })).json();
    assert.equal(cfgBoss.piiStatus.masked, false);
    assert.equal(cfgBoss.piiStatus.crossIsolated, false);

    // B) ZERO plaintext leak across ALL CRM & Email HTTP endpoints for mango
    const agentPayloads = await Promise.all([
      fetch(`${app.baseUrl}/api/crm/customers`, { headers: { Cookie: mangoCookie } }).then((r) => r.json()),
      fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(cross1.customerId)}`, { headers: { Cookie: mangoCookie } }).then((r) => r.json()),
      fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(phoneNamed.customerId)}`, { headers: { Cookie: mangoCookie } }).then((r) => r.json()),
      fetch(`${app.baseUrl}/api/crm/customers/lookup?customerId=${encodeURIComponent(cross1.customerId)}`, { headers: { Cookie: mangoCookie } }).then((r) => r.json()),
      fetch(`${app.baseUrl}/api/crm/identities/search?q=%23DH-7788`, { headers: { Cookie: mangoCookie } }).then((r) => r.json()),
      fetch(`${app.baseUrl}/api/crm/todos?status=active`, { headers: { Cookie: mangoCookie } }).then((r) => r.json()),
      fetch(`${app.baseUrl}/api/crm/notifications`, { headers: { Cookie: mangoCookie } }).then((r) => r.json()),
      fetch(`${app.baseUrl}/api/crm/emails/threads`, { headers: { Cookie: mangoCookie } }).then((r) => r.json()),
      fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(cross1.customerId)}/emails`, { headers: { Cookie: mangoCookie } }).then((r) => r.json()),
    ]);
    const combinedAgentJson = JSON.stringify(agentPayloads);
    for (const secretPii of ['7877181409', '718-1409', 'rubeliss1@gmail.com', '9203826557', '382-6557', '@c.us']) {
      assert.ok(!combinedAgentJson.includes(secretPii), `Agent HTTP payload MUST NOT leak "${secretPii}"`);
    }

    // Verify phone-as-name becomes `客户 · 尾号 6557`, address/ZIP stay intact, and 1A hides guanghui's store/order/notes/coAgents
    const [custList, ruben360, phoneNamed360, , , , , emailThreads, rubenEmails] = agentPayloads;
    assert.equal(phoneNamed360.customer.name, '客户 · 尾号 6557');
    assert.equal(ruben360.customer.primaryPhone, '+1 ***-***-1409');
    assert.equal(ruben360.customer.primaryEmail, 'r***1@g***.com');
    assert.equal(ruben360.customer.address.street, '888 Palm Blvd', 'shipping street MUST remain visible');
    assert.equal(ruben360.customer.address.postalCode, '00969', 'shipping ZIP MUST remain visible');
    assert.equal(ruben360.customer.address.phone, '+1 ***-***-1409');
    assert.equal(ruben360.customer.orders.length, 1, '1A: mango only sees own s0010 order');
    assert.equal(ruben360.customer.orders[0].orderNumber, '#DH-7788');
    assert.deepEqual(ruben360.customer.coAgents, [], '1A: coAgents hidden');
    assert.equal(ruben360.customer.collisionBanner, null, '1A: collisionBanner hidden');
    assert.ok(!JSON.stringify(ruben360.customer).includes('光辉私密跟进备注'), '1A: colleague notes hidden');
    assert.ok(!JSON.stringify(ruben360.customer).includes('#LR-9900'), '1A: colleague store order hidden');
    assert.equal(custList.items.find((x) => x.id === cross1.customerId).isCrossStore, false);

    // Verify email body regex masked phone/email while keeping tracking number
    const threadId = emailThreads.items[0].id;
    const threadDetail = await (await fetch(`${app.baseUrl}/api/crm/emails/threads/${encodeURIComponent(threadId)}`, {
      headers: { Cookie: mangoCookie },
    })).json();
    assert.ok(!JSON.stringify(threadDetail).includes('rubeliss1@gmail.com'));
    assert.ok(!JSON.stringify(threadDetail).includes('718-1409'));
    assert.ok(threadDetail.messages[0].textBody.includes('[已脱敏号码 ***1409]'));
    assert.ok(threadDetail.messages[0].textBody.includes('[已脱敏邮箱 r***1@g***.com]'));
    assert.ok(threadDetail.messages[0].textBody.includes('940011189922334455'), 'tracking number intact in email');
    assert.equal(rubenEmails.threads.length, 1);

    // C) Masked Email Reply delivers to REAL rubeliss1@gmail.com without browser knowing plaintext
    const replyRes = await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(cross1.customerId)}/emails/send`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        threadId,
        toEmail: '', // empty or masked -> server resolves real email
        storeId: 's0010',
        subject: 'Re: Question on order #DH-7788',
        text: 'Your package 940011189922334455 is on the way!',
      }),
    });
    assert.equal(replyRes.status, 200);
    const replyJson = await replyRes.json();
    assert.equal(replyJson.thread.customerEmail, 'r***1@g***.com');
    assert.ok(!JSON.stringify(replyJson).includes('rubeliss1@gmail.com'));
    assert.equal(cfSent.length, 1);
    assert.deepEqual(cfSent[0].payload.to, ['rubeliss1@gmail.com'], 'Cloudflare Email received REAL recipient email');

    // D) 2A Anti-Enumeration Search
    const probePhone = await (await fetch(`${app.baseUrl}/api/crm/customers?q=7877181409`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(probePhone.blockedPiiSearch, true);
    assert.equal(probePhone.items.length, 0);
    const probeEmail = await (await fetch(`${app.baseUrl}/api/crm/customers?q=rubeliss1%40gmail.com`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(probeEmail.blockedPiiSearch, true);
    assert.equal(probeEmail.items.length, 0);
    const byLast4 = await (await fetch(`${app.baseUrl}/api/crm/customers?q=1409`, { headers: { Cookie: mangoCookie } })).json();
    assert.ok(!byLast4.blockedPiiSearch);
    assert.equal(byLast4.items.length, 1);
    assert.equal(byLast4.items[0].id, cross1.customerId);
    const byOrder = await (await fetch(`${app.baseUrl}/api/crm/customers?q=%23DH-7788`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(byOrder.items.length, 1);
    const byZip = await (await fetch(`${app.baseUrl}/api/crm/customers?q=00969`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(byZip.items.length, 1);

    // E) POST /api/crm/customers/:id/wa-target returns opaque wac_ token + 0 plaintext
    const waTargetRes = await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(cross1.customerId)}/wa-target`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(waTargetRes.status, 200);
    const waTarget = await waTargetRes.json();
    assert.match(waTarget.waChat, /^wac_[a-f0-9]{24}$/);
    assert.equal(waTarget.phone, '+1 ***-***-1409');
    assert.ok(!JSON.stringify(waTarget).includes('7877181409'));
    assert.ok(!JSON.stringify(waTarget).includes('@c.us'));

    // F) Sub-site GET /api/data + PUT /api/data write-back safety + OpenWA wac_ send/check-number/group
    // Seed real sub-site customer & message directly in SQLite (simulating existing real production data)
    const initDoc = app.site.data.read();
    app.site.data.write({
      baseVersion: initDoc.version,
      by: 'seed',
      set: {
        accounts: [{ id: 'a1', name: 'Mango WA', number: '+15550001111', state: 'online', linked: true, owner: 'mango' }],
        customers: [{
          id: 'c_real_1',
          _crmId: cross1.customerId,
          name: '+1 (787) 718-1409',
          phone: '+17877181409',
          email: 'rubeliss1@gmail.com',
          waChat: '17877181409@c.us',
          account: 'a1',
          owner: 'mango',
          notes: 'Call me at +1 (787) 718-1409',
          preview: 'My email rubeliss1@gmail.com track 940011189922334455',
        }],
        'messages/c_real_1': [{
          id: 'm1',
          side: 'in',
          text: 'Reach me at +1 787-718-1409 or rubeliss1@gmail.com, tracking 940011189922334455',
          at: new Date().toISOString(),
        }],
      },
    });

    // Agent GET /api/data -> 0 plaintext phone/email/@c.us, wac_ token returned
    const siteGet = await (await fetch(`${app.baseUrl}/api/data`, { headers: { Cookie: mangoCookie } })).json();
    const siteGetStr = JSON.stringify(siteGet);
    assert.ok(!siteGetStr.includes('7877181409'), 'sub-site GET /api/data MUST NOT leak phone');
    assert.ok(!siteGetStr.includes('rubeliss1@gmail.com'), 'sub-site GET /api/data MUST NOT leak email');
    assert.ok(!siteGetStr.includes('@c.us'), 'sub-site GET /api/data MUST NOT leak @c.us');
    const maskedSiteCust = siteGet.data.customers[0];
    assert.match(maskedSiteCust.waChat, /^wac_[a-f0-9]{24}$/);
    assert.equal(maskedSiteCust.phone, '+1 ***-***-1409');
    assert.equal(maskedSiteCust.name, '客户 · 尾号 1409');
    assert.ok(siteGet.data.messages.c_real_1[0].text.includes('[已脱敏号码 ***1409]'));
    assert.ok(siteGet.data.messages.c_real_1[0].text.includes('940011189922334455'));

    // Agent PUT /api/data echoes masked customer/message back + sets a custom alias name -> real SQLite PII MUST stay intact!
    const mutatedCusts = JSON.parse(JSON.stringify(siteGet.data.customers));
    mutatedCusts[0].name = 'Ruben VIP Alias';
    mutatedCusts[0].nameManual = true;
    const mutatedMsgs = JSON.parse(JSON.stringify(siteGet.data.messages.c_real_1));
    const putRes = await fetch(`${app.baseUrl}/api/data`, {
      method: 'PUT',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseVersion: siteGet.version,
        set: {
          customers: mutatedCusts,
          'messages/c_real_1': mutatedMsgs,
        },
      }),
    });
    assert.equal(putRes.status, 200);
    const dbAfterPut = app.site.data.read().data;
    assert.equal(dbAfterPut.customers[0].phone, '+17877181409', 'PUT /api/data MUST preserve real phone in SQLite');
    assert.equal(dbAfterPut.customers[0].email, 'rubeliss1@gmail.com', 'PUT /api/data MUST preserve real email in SQLite');
    assert.equal(dbAfterPut.customers[0].waChat, '17877181409@c.us', 'PUT /api/data MUST preserve real @c.us in SQLite');
    assert.equal(dbAfterPut.customers[0].name, 'Ruben VIP Alias', 'Agent custom alias name MUST save cleanly');
    assert.ok(dbAfterPut.messages.c_real_1[0].text.includes('rubeliss1@gmail.com'), 'PUT /api/data MUST NOT overwrite real message text with masked placeholder');

    // OpenWA link: link a1 session + test send with wac_ token + check-number + group info masking
    const waDb = new DatabaseSync(path.join(dir, 'wa-mango.db'));
    waDb.prepare(`INSERT OR REPLACE INTO account(id, session, hook, at) VALUES ('a1', 's_mango_a1', 'h1', ?)`).run(new Date().toISOString());
    waDb.close();

    const waSendRes = await fetch(`${app.baseUrl}/api/wa/send`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: 'a1', to: waTarget.waChat, text: 'Hello via opaque token!', requestId: 'req_pii_1' }),
    });
    assert.equal(waSendRes.status, 200);
    const waSendJson = await waSendRes.json();
    assert.ok(!JSON.stringify(waSendJson).includes('17877181409@c.us'));
    assert.equal(fakeWa.sent.length, 1);
    assert.equal(fakeWa.sent[0].body.chatId, '17877181409@c.us', 'OpenWA gateway received REAL @c.us JID resolved from wac_ token');

    const chkRes = await (await fetch(`${app.baseUrl}/api/wa/check-number`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: 'a1', number: '17877181409' }),
    })).json();
    assert.equal(chkRes.exists, true);
    assert.match(chkRes.whatsappId, /^wac_[a-f0-9]{24}$/);
    assert.ok(!JSON.stringify(chkRes).includes('17877181409@c.us'));

    const grpRes = await (await fetch(`${app.baseUrl}/api/wa/group?account=a1&chat=${encodeURIComponent('120363000011223344@g.us')}`, {
      headers: { Cookie: mangoCookie },
    })).json();
    assert.equal(grpRes.ok, true);
    assert.ok(!JSON.stringify(grpRes).includes('7877181409'));
    assert.ok(!JSON.stringify(grpRes).includes('rubeliss1@gmail.com'));
    assert.match(grpRes.participants[0].id, /^wac_[a-f0-9]{24}$/);

    // G) WebSocket per-recipient masking: mango receives masked WS frame while boss receives plaintext
    const wsMango = await connectRawWs({ port: app.port, cookie: mangoCookie });
    const wsBoss = await connectRawWs({ port: app.port, cookie: bossCookie });
    assert.equal(wsMango.status, 101);
    assert.equal(wsBoss.status, 101);
    app.crm.wsHub.broadcastForCustomer(cross1.customerId, {
      type: 'email:inbound',
      customerId: cross1.customerId,
      email: 'rubeliss1@gmail.com',
      phone: '+17877181409',
      preview: 'Call +1 787-718-1409 now',
    });
    await new Promise((r) => setTimeout(r, 80));
    const mFrame = wsMango.frames.find((f) => f.type === 'email:inbound');
    const bFrame = wsBoss.frames.find((f) => f.type === 'email:inbound');
    assert.ok(mFrame, 'mango received WS frame');
    assert.ok(bFrame, 'boss received WS frame');
    assert.equal(mFrame.email, 'r***1@g***.com');
    assert.equal(mFrame.phone, '+1 ***-***-1409');
    assert.ok(!JSON.stringify(mFrame).includes('7877181409'));
    assert.equal(bFrame.email, 'rubeliss1@gmail.com');
    assert.equal(bFrame.phone, '+17877181409');
    wsMango.close();
    wsBoss.close();

    // H) Supervisor PII Policy & Temporary Unlock Console + Strict RBAC (403 for agent & tech)
    for (const badCookie of [mangoCookie, techCookie]) {
      assert.equal((await fetch(`${app.baseUrl}/api/crm/pii/policy`, { headers: { Cookie: badCookie } })).status, 403);
      assert.equal((await fetch(`${app.baseUrl}/api/crm/pii/policy`, { method: 'PUT', headers: { Cookie: badCookie, 'Content-Type': 'application/json' }, body: '{"piiMaskingEnabled":false}' })).status, 403);
      assert.equal((await fetch(`${app.baseUrl}/api/crm/pii/grants`, { method: 'POST', headers: { Cookie: badCookie, 'Content-Type': 'application/json' }, body: '{"username":"mango","mode":"temp_unlock"}' })).status, 403);
      assert.equal((await fetch(`${app.baseUrl}/api/crm/pii/grants/revoke`, { method: 'POST', headers: { Cookie: badCookie, 'Content-Type': 'application/json' }, body: '{"username":"mango"}' })).status, 403);
    }

    // Supervisor grants mango 30-min temp unlock -> mango sees plaintext immediately while guanghui stays masked!
    const grantRes = await fetch(`${app.baseUrl}/api/crm/pii/grants`, {
      method: 'POST',
      headers: { Cookie: bossCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'mango', mode: 'temp_unlock', durationMinutes: 30, reason: '核对异常快递单' }),
    });
    assert.equal(grantRes.status, 200);
    const cfgMangoUnlocked = await (await fetch(`${app.baseUrl}/api/crm/config`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(cfgMangoUnlocked.piiStatus.masked, false);
    assert.ok(cfgMangoUnlocked.piiStatus.tempUnlockUntil, 'tempUnlockUntil exposed for topbar countdown');

    const mangoPlain = await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(cross1.customerId)}`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(mangoPlain.customer.primaryPhone, '+17877181409', 'unlocked mango sees plaintext phone');
    assert.equal(mangoPlain.customer.primaryEmail, 'rubeliss1@gmail.com', 'unlocked mango sees plaintext email');
    assert.equal(mangoPlain.customer.orders.length, 1, '1A cross-agent isolation STILL holds during PII temp unlock');

    const ghStillMasked = await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(cross1.customerId)}`, { headers: { Cookie: ghCookie } })).json();
    assert.equal(ghStillMasked.customer.primaryPhone, '+1 ***-***-1409', 'other agents stay masked');

    // Supervisor revokes -> mango immediately re-masks!
    const revRes = await fetch(`${app.baseUrl}/api/crm/pii/grants/revoke`, {
      method: 'POST',
      headers: { Cookie: bossCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'mango' }),
    });
    assert.equal(revRes.status, 200);
    const mangoRemasked = await (await fetch(`${app.baseUrl}/api/crm/customers/${encodeURIComponent(cross1.customerId)}`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(mangoRemasked.customer.primaryPhone, '+1 ***-***-1409', 'immediately re-masked after revoke');

    // Supervisor overview shows full agent status + audit history
    const overview = await (await fetch(`${app.baseUrl}/api/crm/pii/policy`, { headers: { Cookie: bossCookie } })).json();
    assert.equal(overview.ok, true);
    assert.equal(overview.policy.piiMaskingEnabled, true);
    assert.ok(overview.agents.some((a) => a.username === 'mango' && a.state === 'masked'));
    assert.ok(overview.history.some((h) => h.username === 'mango' && h.reason === '核对异常快递单' && h.revokedAt));
  } finally {
    if (app) await app.close();
    if (fakeWa) {
      fakeWa.close();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
