'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const crmEmail = require('./crm-email.cjs');
const aiRelay = require('./ai-relay.cjs');
const { openCrmDb } = require('./crm-hub-db.cjs');
const { createCrmHubApi } = require('./crm-hub-api.cjs');
const { canonicalizeEmail, isTrailingPlusEmail, emailsCanonicallyMatch } = require('./crm-hub-shared.cjs');
const siteApi = require('./site-api.cjs');
const { auditCrmDb } = require('./health-audit.cjs');

function makeTempDir(prefix = 'scrm-email-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
}

function signInbound(secret, rawBody, { eventId = 'evt_' + crypto.randomBytes(6).toString('hex'), ts = Math.floor(Date.now() / 1000) } = {}) {
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`, 'utf8').digest('hex');
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Hub-Timestamp': String(ts),
    'X-Hub-Event-Id': eventId,
    'X-Hub-Signature': `sha256=${sig}`,
  };
}

async function startTestServer(dir, opts = {}) {
  const site = siteApi.create({ dir, siteId: 'master' });
  const cfRequests = [];
  const emailFetchImpl = opts.emailFetchImpl || (async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    cfRequests.push({ url, method: init?.method || 'GET', headers: init?.headers || {}, body });
    if (url.includes('/tokens/verify')) {
      return new Response(JSON.stringify({ success: true, result: { status: 'active' } }), { status: 200 });
    }
    if (opts.failSend) {
      return new Response(JSON.stringify({ success: false, errors: [{ code: 10042, message: 'Sender domain invalid' }] }), { status: 400 });
    }
    return new Response(JSON.stringify({
      success: true,
      result: { id: 'cf_msg_' + cfRequests.length, message_id: `<cf-msg-${cfRequests.length}@dalhoben.com>` },
    }), { status: 200 });
  });
  const hub = createCrmHubApi({
    dir,
    site,
    options: {
      enableTimers: false,
      emailFetchImpl,
      emailTranslateFn: async ({ text, to }) => `[${to}] ${text}`,
      ...(opts.hubOptions || {}),
    },
  });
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
  return {
    base,
    site,
    hub,
    cfRequests,
    close: async () => {
      hub.close();
      try { site.close?.(); } catch {}
      await new Promise((r) => server.close(r));
    },
  };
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

test('crm-email helpers: English-name prefix normalization, sender identity resolution, MIME/subject, DNS & error masking', async () => {
  assert.equal(crmEmail.englishNameToPrefix('Jessica'), 'jessica');
  assert.equal(crmEmail.englishNameToPrefix('  Alex Chen  '), 'alex.chen');
  assert.equal(crmEmail.englishNameToPrefix("Irene O'Brien"), 'irene.obrien');
  assert.equal(crmEmail.englishNameToPrefix('中文名字'), '');
  assert.equal(crmEmail.sanitizeLocalPart('Support@Dalhoben.com'), 'support');
  assert.equal(crmEmail.rootEmailDomain('v2.vialcovepeptides.com'), 'vialcovepeptides.com');
  assert.equal(crmEmail.normalizeSubject('Re: Fwd: Re[2]: Order #12345 Status'), 'order #12345 status');

  const channel = {
    storeId: 's0010',
    storeDomain: 'dalhoben.com',
    emailDomain: 'dalhoben.com',
    fromPrefix: 'support',
    fromName: 'Dalhoben',
    useAgentEnglishName: 'inherit',
  };
  const globalCfg = { defaultPrefix: 'support', useAgentEnglishName: true, allowAgentPrefixOverride: true };

  // Default falls back to support@ when no English name supplied
  const sDefault = crmEmail.resolveSenderIdentity(channel, globalCfg, {});
  assert.equal(sDefault.address, 'support@dalhoben.com');
  assert.equal(sDefault.name, 'Dalhoben');

  // Auto-replaces support@ with agent's English name
  const sEn = crmEmail.resolveSenderIdentity(channel, globalCfg, { agentEnglishName: 'Jessica' });
  assert.equal(sEn.address, 'jessica@dalhoben.com');
  assert.equal(sEn.name, 'Jessica - Dalhoben');
  assert.equal(sEn.usingEnglishName, true);

  // Explicit custom English name prefix overrides
  const sCustom = crmEmail.resolveSenderIdentity(channel, globalCfg, { agentEnglishName: 'Jessica', senderPrefix: 'marcus.lee' });
  assert.equal(sCustom.address, 'marcus.lee@dalhoben.com');
  assert.equal(sCustom.name, 'Marcus Lee - Dalhoben');

  // Explicit mode='default' restores support@
  const sForceDef = crmEmail.resolveSenderIdentity(channel, globalCfg, { agentEnglishName: 'Jessica', senderMode: 'default' });
  assert.equal(sForceDef.address, 'support@dalhoben.com');

  // Policy off blocks unauthorized custom prefix
  assert.throws(
    () => crmEmail.resolveSenderIdentity(channel, { ...globalCfg, allowAgentPrefixOverride: false }, { agentEnglishName: 'Jessica', senderPrefix: 'other' }),
    (err) => err.code === 'forbidden-prefix'
  );

  // Error sanitization removes Bearer token
  assert.equal(crmEmail.sanitizeErrorText('Failed Authorization: Bearer cf_secret_tok_12345'), 'Failed Authorization: ***');
  assert.equal(typeof aiRelay.translate, 'function', 'ai-relay must export translate for email translation endpoint');

  // DNS readiness check with mocked resolver
  const dnsRes = await crmEmail.checkDomainDns('dalhoben.com', {
    resolver: {
      resolveMx: async (host) => host === 'dalhoben.com' || host === 'cf-bounce.dalhoben.com'
        ? [{ exchange: 'route1.mx.cloudflare.net', priority: 10 }] : [],
      resolveTxt: async (host) => {
        if (host === 'cf-bounce.dalhoben.com' || host === 'dalhoben.com') return [['v=spf1 include:_spf.mx.cloudflare.net ~all']];
        if (host === '_dmarc.dalhoben.com') return [['v=DMARC1; p=reject;']];
        if (host === 'cf2024-1._domainkey.dalhoben.com') return [['v=DKIM1; k=rsa; p=ABC']];
        return [];
      },
    },
  });
  assert.equal(dnsRes.outboundReady, true);
  assert.equal(dnsRes.inboundReady, true);
  assert.equal(dnsRes.dmarcPolicy, 'reject');
  assert.equal(dnsRes.dkimFound, true);
});

test('crm-email channel config masking, permissions (0600), and attachment security guards', () => {
  const dir = makeTempDir();
  try {
    const aid = '0123456789abcdef0123456789118c08';
    const tok = 'cf_tok_super_secret_value_987654321';
    crmEmail.updateChannelConfig(dir, 's0010', {
      cfAccountLabel: '芒果',
      accountId: aid,
      apiToken: tok,
      fromPrefix: 'support',
      fromName: 'Dalhoben',
      enabled: true,
    }, { by: 'tech' });

    const cfgFile = crmEmail.configPathOf(dir);
    assert.equal(fs.existsSync(cfgFile), true);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(cfgFile).mode & 0o777, 0o600);
    }

    const pub = crmEmail.listPublicChannels(dir);
    const serialized = JSON.stringify(pub);
    assert.equal(serialized.includes(tok), false, 'plaintext apiToken must never leak');
    assert.equal(serialized.includes(aid), false, 'full accountId must never leak');
    const s10 = pub.channels.find((c) => c.storeId === 's0010');
    assert.equal(s10.enabled, true);
    assert.equal(s10.accountIdTail, '...118c08');
    assert.equal(s10.apiTokenTail, '...4321');

    // Outbound rejects dangerous extensions
    assert.throws(
      () => crmEmail.validateAndDecodeAttachments([{ filename: 'evil.html', contentBase64: Buffer.from('<script>').toString('base64') }], { direction: 'outbound' }),
      (err) => err.code === 'invalid-attachment'
    );
    assert.throws(
      () => crmEmail.validateAndDecodeAttachments([{ filename: 'run.exe', contentBase64: Buffer.from('MZ').toString('base64') }], { direction: 'outbound' }),
      (err) => err.code === 'invalid-attachment'
    );
    // Outbound rejects oversize (>5MB)
    assert.throws(
      () => crmEmail.validateAndDecodeAttachments([{ filename: 'big.pdf', contentBase64: Buffer.alloc(1024).toString('base64') }], { direction: 'outbound', maxBytes: 512 }),
      (err) => err.code === 'invalid-attachment'
    );
    // Inbound keeps blocked file downgraded to application/octet-stream without crashing ingestion
    const inb = crmEmail.validateAndDecodeAttachments([{ filename: '../../weird/page.htm', contentType: 'text/html', contentBase64: Buffer.from('<b>hi</b>').toString('base64') }], { direction: 'inbound' });
    assert.equal(inb.length, 1);
    assert.equal(inb[0].filename, 'page.htm');
    assert.equal(inb[0].blocked, true);
    assert.equal(inb[0].contentType, 'application/octet-stream');
    // Traversal protection on readAttachmentBuffer
    assert.equal(crmEmail.readAttachmentBuffer(dir, '../crm-email-channels.json'), null);
  } finally {
    cleanupDir(dir);
  }
});

test('end-to-end Phase 3 HTTP flow: HMAC inbound, threading, English-name outbound, attachments, translation cache, todo auto-resolve, RFC 8058 unsubscribe hard-lock, and tech 403 isolation', async () => {
  const dir = makeTempDir();
  let srv;
  try {
    srv = await startTestServer(dir);
    await srv.site.auth.createUser({ username: 'admin', password: 'AdminPass123!', name: '主管', role: 'admin', mustChange: false });
    await srv.site.auth.createUser({ username: 'tech', password: 'TechPass123!', name: '运维', role: 'tech', mustChange: false });
    await srv.site.auth.createUser({ username: 'mango', password: 'MangoPass123!', name: '芒果', role: 'agent', site: 'mango', mustChange: false });
    await srv.site.auth.createUser({ username: 'lijun', password: 'LijunPass123!', name: '李军', role: 'agent', site: 'lijun', mustChange: false });
    srv.hub.service.setUserBoundStoreIds('mango', ['s0010']);
    srv.hub.service.setUserBoundStoreIds('lijun', ['s0006']);

    const techCookie = await loginCookie(srv.base, 'tech', 'TechPass123!', '/tech');
    const mangoCookie = await loginCookie(srv.base, 'mango', 'MangoPass123!');
    const lijunCookie = await loginCookie(srv.base, 'lijun', 'LijunPass123!');
    const adminCookie = await loginCookie(srv.base, 'admin', 'AdminPass123!');

    // 1. Tech configures s0010 channel & rotates inbound secret (returns secret once)
    const rotRes = await fetch(`${srv.base}/tech/api/site/tech/email/secret`, {
      method: 'POST',
      headers: { Cookie: techCookie, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(rotRes.status, 200);
    const rotJson = await rotRes.json();
    assert.equal(rotJson.ok, true);
    assert.equal(rotJson.secret.length, 64);
    const inboundSecret = rotJson.secret;

    // Subsequent GET must NOT return plaintext secret
    const getTechRes = await fetch(`${srv.base}/tech/api/site/tech/email?worker=1`, { headers: { Cookie: techCookie } });
    assert.equal(getTechRes.status, 200);
    const getTechText = await getTechRes.text();
    assert.equal(getTechText.includes(inboundSecret), false);
    assert.equal(JSON.parse(getTechText).workerScript.includes('SCRM_EMAIL_SECRET'), true);

    const putTechRes = await fetch(`${srv.base}/tech/api/site/tech/email`, {
      method: 'PUT',
      headers: { Cookie: techCookie, 'Content-Type': 'application/json' },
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
    assert.equal(putTechRes.status, 200);

    // Agent MUST be rejected (403) on /api/site/tech/email
    const agentTechRes = await fetch(`${srv.base}/api/site/tech/email`, { headers: { Cookie: mangoCookie } });
    assert.equal(agentTechRes.status, 403);

    // 2. Unsigned / bad-signature inbound webhook rejected (401)
    const inboundPayload = {
      fromEmail: 'alice.buyer@example.com',
      fromName: 'Alice Buyer',
      toEmail: 'jessica@dalhoben.com',
      subject: 'Question about my order #9981',
      messageId: '<buyer-msg-001@example.com>',
      text: 'Hi Jessica, when will my package arrive?',
      html: '<p>Hi Jessica, when will my package arrive?<script>alert(1)</script></p>',
      attachments: [
        { filename: 'label.txt', contentType: 'text/plain', contentBase64: Buffer.from('TRACK-123').toString('base64') },
      ],
    };
    const rawInb = JSON.stringify(inboundPayload);
    const badInb = await fetch(`${srv.base}/api/email/inbound`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: rawInb });
    assert.equal(badInb.status, 401);

    // Signed inbound succeeds & creates pure-email customer + thread + attachment + email_reply todo + notification
    const inbHeaders = signInbound(inboundSecret, rawInb, { eventId: 'evt_em_test_001' });
    const okInb = await fetch(`${srv.base}/api/email/inbound`, { method: 'POST', headers: inbHeaders, body: rawInb });
    assert.equal(okInb.status, 200);
    const inbData = await okInb.json();
    assert.equal(inbData.ok, true);
    assert.equal(inbData.duplicate, false);
    assert.equal(inbData.storeId, 's0010');
    assert.equal(inbData.attachmentCount, 1);
    assert.ok(inbData.todoId);

    // Replay same eventId is strictly idempotent
    const dupInb = await (await fetch(`${srv.base}/api/email/inbound`, { method: 'POST', headers: inbHeaders, body: rawInb })).json();
    assert.equal(dupInb.duplicate, true);

    // 3. RBAC checks: isolated scrm_tech_sid -> 401, main tech scrm_sid -> 403, lijun cannot see s0010 thread, mango & admin CAN
    assert.equal((await fetch(`${srv.base}/api/crm/emails/threads`, { headers: { Cookie: techCookie } })).status, 401);
    const techMainCookie = await loginCookie(srv.base, 'tech', 'TechPass123!');
    assert.equal((await fetch(`${srv.base}/api/crm/emails/threads`, { headers: { Cookie: techMainCookie } })).status, 403);
    const lijunThreads = await (await fetch(`${srv.base}/api/crm/emails/threads`, { headers: { Cookie: lijunCookie } })).json();
    assert.equal(lijunThreads.total, 0);
    const lijunDetail = await fetch(`${srv.base}/api/crm/emails/threads/${encodeURIComponent(inbData.threadId)}`, { headers: { Cookie: lijunCookie } });
    assert.equal(lijunDetail.status, 403);

    const mangoThreads = await (await fetch(`${srv.base}/api/crm/emails/threads?filter=awaiting`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(mangoThreads.total, 1);
    assert.equal(mangoThreads.counts.awaiting, 1);
    assert.equal(mangoThreads.counts.unread, 1);

    const adminThreads = await (await fetch(`${srv.base}/api/crm/emails/threads`, { headers: { Cookie: adminCookie } })).json();
    assert.equal(adminThreads.total, 1);

    // 4. Customer email list + attachment download RBAC + translation caching
    const custEmails = await (await fetch(`${srv.base}/api/crm/customers/${encodeURIComponent(inbData.customerId)}/emails`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(custEmails.threads.length, 1);
    const firstMsg = custEmails.threads[0].messages[0];
    assert.equal(firstMsg.attachments.length, 1);
    const attId = firstMsg.attachments[0].id;
    assert.equal((await fetch(`${srv.base}/api/crm/emails/attachments/${encodeURIComponent(attId)}`, { headers: { Cookie: lijunCookie } })).status, 403);
    const attRes = await fetch(`${srv.base}/api/crm/emails/attachments/${encodeURIComponent(attId)}`, { headers: { Cookie: mangoCookie } });
    assert.equal(attRes.status, 200);
    assert.equal(attRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await attRes.text(), 'TRACK-123');

    const tr1 = await (await fetch(`${srv.base}/api/crm/emails/messages/${encodeURIComponent(firstMsg.id)}/translate`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '中文' }),
    })).json();
    assert.equal(tr1.cached, false);
    assert.match(tr1.translatedText, /^\[中文\] Hi Jessica/);
    assert.match(tr1.translatedSubject, /^\[中文\] Question about my order #9981/);
    const tr2 = await (await fetch(`${srv.base}/api/crm/emails/messages/${encodeURIComponent(firstMsg.id)}/translate`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '中文' }),
    })).json();
    assert.equal(tr2.cached, true);
    assert.equal(tr2.translatedSubject, tr1.translatedSubject);

    // 5. Reply via English name prefix (jessica@dalhoben.com) with attachment + threading headers + auto-resolve email_reply todo
    const sendRes = await fetch(`${srv.base}/api/crm/customers/${encodeURIComponent(inbData.customerId)}/emails/send`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        threadId: inbData.threadId,
        storeId: 's0010',
        agentEnglishName: 'Jessica',
        text: 'Hi Alice, your parcel arrives tomorrow!',
        attachments: [
          { filename: 'invoice.pdf', contentType: 'application/pdf', contentBase64: Buffer.from('%PDF-1.4').toString('base64') },
        ],
      }),
    });
    assert.equal(sendRes.status, 200);
    const sendJson = await sendRes.json();
    assert.equal(sendJson.sender.address, 'jessica@dalhoben.com');
    assert.equal(srv.cfRequests.length, 1);
    const cfCall = srv.cfRequests[0];
    assert.match(cfCall.url, /\/accounts\/abcdef0123456789abcdef0123118c08\/email\/sending\/send$/);
    assert.deepEqual(cfCall.body.from, { address: 'jessica@dalhoben.com', name: 'Jessica - Dalhoben' });
    assert.equal(cfCall.body.reply_to, 'jessica@dalhoben.com');
    assert.equal(cfCall.body.headers['Message-ID'], undefined, 'must never pass platform-controlled Message-ID to Cloudflare');
    assert.equal(cfCall.body.headers['In-Reply-To'], '<buyer-msg-001@example.com>');
    // Default 1-on-1 human follow-up mode omits bulk marketing List-Unsubscribe headers & HTML wrapper so Gmail routes to Primary
    assert.equal(cfCall.body.headers['List-Unsubscribe'], undefined);
    assert.equal(cfCall.body.headers['List-Unsubscribe-Post'], undefined);
    assert.equal(cfCall.body.html, undefined);
    assert.equal(cfCall.body.attachments.length, 1);
    assert.equal(cfCall.body.attachments[0].filename, 'invoice.pdf');

    // Internal store system alerts (e.g. WooCommerce orders@vialcovepeptides.com) are ignored cleanly without polluting crm.db
    const sysRaw = JSON.stringify({
      fromEmail: 'orders@vialcovepeptides.com',
      fromName: 'Korgavex',
      toEmail: 'orders@korgavex.com',
      subject: '[Korgavex]: Order #US20261209997 has been cancelled',
      text: 'Automated cancellation alert',
    });
    const sysRes = await (await fetch(`${srv.base}/api/email/inbound`, {
      method: 'POST',
      headers: signInbound(inboundSecret, sysRaw, { eventId: 'evt_em_sys_001' }),
      body: sysRaw,
    })).json();
    assert.equal(sysRes.ok, true);
    assert.equal(sysRes.ignored, true);
    assert.equal(sysRes.reason, 'internal_system_sender');

    // email_reply todo auto-resolved after reply
    const todosAfter = await (await fetch(`${srv.base}/api/crm/todos?status=active`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(todosAfter.items.filter((t) => t.kind === 'email_reply').length, 0);

    // 6. Follow-up inbound email with In-Reply-To merges into SAME thread
    const followRaw = JSON.stringify({
      fromEmail: 'alice.buyer@example.com',
      fromName: 'Alice Buyer',
      toEmail: 'jessica@dalhoben.com',
      subject: 'Re: Question about my order #9981',
      messageId: '<buyer-msg-002@example.com>',
      inReplyTo: '<cf-msg-1@dalhoben.com>',
      text: 'Awesome, thank you!',
    });
    const followRes = await (await fetch(`${srv.base}/api/email/inbound`, {
      method: 'POST',
      headers: signInbound(inboundSecret, followRaw, { eventId: 'evt_em_test_002' }),
      body: followRaw,
    })).json();
    assert.equal(followRes.threadId, inbData.threadId);

    // 7. Toggle read/unread
    const rdRes = await (await fetch(`${srv.base}/api/crm/emails/threads/${encodeURIComponent(inbData.threadId)}/read`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ unread: false }),
    })).json();
    assert.equal(rdRes.unreadCount, 0);

    // 8. Opt-in RFC 8058 mode attaches List-Unsubscribe + signed one-click unsubscribe hard-locks future sends (409 EMAIL_UNSUBSCRIBED)
    const unsubSecret = crmEmail.ensureUnsubSecret(dir);
    const signedTok = crmEmail.signUnsubToken({ email: 'alice.buyer@example.com', storeId: 's0010' }, unsubSecret);
    const unsubPage = await fetch(`${srv.base}/api/email/unsubscribe?t=${encodeURIComponent(signedTok)}`);
    assert.equal(unsubPage.status, 200);
    assert.match(await unsubPage.text(), /unsubscribed/i);

    const blockedSend = await fetch(`${srv.base}/api/crm/customers/${encodeURIComponent(inbData.customerId)}/emails/send`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ storeId: 's0010', subject: 'Follow up', text: 'Checking in' }),
    });
    assert.equal(blockedSend.status, 409);
    assert.equal((await blockedSend.json()).code, 'EMAIL_UNSUBSCRIBED');

    // Manual unblock succeeds and allows sending with custom English name prefix (plus optional includeUnsubscribe=true verification)
    const unblock = await (await fetch(`${srv.base}/api/crm/emails/suppression`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'alice.buyer@example.com', suppressed: false, reason: 'buyer asked on WA' }),
    })).json();
    assert.equal(unblock.suppressed, false);

    const resent = await (await fetch(`${srv.base}/api/crm/customers/${encodeURIComponent(inbData.customerId)}/emails/send`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ storeId: 's0010', senderPrefix: 'claire', subject: 'Follow up', text: 'Here is your receipt', includeUnsubscribe: true }),
    })).json();
    assert.equal(resent.ok, true);
    assert.equal(resent.sender.address, 'claire@dalhoben.com');
    const secondCf = srv.cfRequests[1];
    assert.equal(secondCf.body.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    assert.match(secondCf.body.headers['List-Unsubscribe'], /\/api\/email\/unsubscribe\?t=/);

    // 9. Health audit includes email counters cleanly with 0 errors
    const audit = auditCrmDb(dir);
    assert.equal(audit.errors.length, 0);
    assert.equal(audit.emailThreads, 2);
    assert.equal(audit.emailMessages, 4);
    assert.equal(audit.emailChannelsEnabled, 1);
  } finally {
    if (srv) await srv.close();
    cleanupDir(dir);
  }
});

test('auto-detects inbound "unsubscribe" reply and hard-bounce DSN without creating MAILER-DAEMON customer', async () => {
  const dir = makeTempDir();
  let srv;
  try {
    srv = await startTestServer(dir);
    const rotated = crmEmail.rotateInboundSecret(dir, { by: 'test' });

    const unsubRaw = JSON.stringify({
      fromEmail: 'optout@example.com',
      toEmail: 'support@sarnovea.com',
      subject: 'Re: Welcome',
      text: 'Please unsubscribe me.\n\nOn Tue, Sarnovea wrote:\n> Hello',
    });
    const r1 = await (await fetch(`${srv.base}/api/email/inbound`, {
      method: 'POST',
      headers: signInbound(rotated.secret, unsubRaw, { eventId: 'evt_optout_1' }),
      body: unsubRaw,
    })).json();
    assert.equal(r1.isAutoUnsub, true);
    assert.equal(r1.todoId, null);
    assert.ok(srv.hub.service.isEmailSuppressed('optout@example.com', 's0006'));

    // Hard bounce DSN does NOT create a MAILER-DAEMON customer when unmatched
    const dsnRaw = JSON.stringify({
      fromEmail: 'MAILER-DAEMON@mx.example.net',
      toEmail: 'support@sarnovea.com',
      subject: 'Delivery Status Notification (Failure)',
      text: '550 5.1.1 User unknown: ghost@nowhere.invalid',
    });
    const r2 = await (await fetch(`${srv.base}/api/email/inbound`, {
      method: 'POST',
      headers: signInbound(rotated.secret, dsnRaw, { eventId: 'evt_dsn_1' }),
      body: dsnRaw,
    })).json();
    assert.equal(r2.bouncedUnmatched, true);
    const db = openCrmDb(path.join(dir, 'crm.db'));
    const daemonCust = db.prepare(`SELECT id FROM crm_customers WHERE lower(primary_email) LIKE 'mailer-daemon%'`).get();
    db.close();
    assert.equal(daemonCust, undefined);
  } finally {
    if (srv) await srv.close();
    cleanupDir(dir);
  }
});

test('Cloudflare Email Worker zero-dep script parses valid ES module syntax & MIME multipart structure', async () => {
  const script = crmEmail.readWorkerScript();
  assert.ok(script.length > 2000);
  assert.ok(script.includes('export default'));
  assert.ok(script.includes('X-Hub-Signature'));
  assert.ok(script.includes('parseMimeEntity'));
  // Load via dynamic ESM data URL in Node 24 to syntax-verify + execute real email() handler with mock fetch
  const mod = await import(`data:text/javascript;base64,${Buffer.from(script, 'utf8').toString('base64')}`);
  const posted = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    posted.push({ url, headers: init.headers, body: init.body });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  try {
    const boundary = '----=_Part_12345';
    const rawMime = [
      'From: "=?UTF-8?B?QWxpY2UgQ2hlbg==?=" <alice@example.com>',
      'To: jessica@dalhoben.com',
      'Subject: =?UTF-8?B?T3JkZXIgIzEwMSB1cGRhdGU=?=',
      'Message-ID: <mime-001@example.com>',
      'In-Reply-To: <prev-001@dalhoben.com>',
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'Hello Jessica=2C please check my order!',
      `--${boundary}`,
      'Content-Type: text/plain; name="note.txt"',
      'Content-Disposition: attachment; filename="note.txt"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('ATTACH_OK').toString('base64'),
      `--${boundary}--`,
    ].join('\r\n');
    await mod.default.email(
      {
        from: 'alice@example.com',
        to: 'jessica@dalhoben.com',
        raw: new Blob([rawMime]).stream(),
        headers: new Headers({ 'message-id': '<mime-001@example.com>', 'in-reply-to': '<prev-001@dalhoben.com>' }),
        forward: async () => {},
      },
      { SCRM_INBOUND_URL: 'https://scrm.lunhuiyan.com/api/email/inbound', SCRM_EMAIL_SECRET: 'test-secret-0123456789abcdef0123456789' }
    );
    assert.equal(posted.length, 1);
    const bodyObj = JSON.parse(posted[0].body);
    assert.equal(bodyObj.fromName, 'Alice Chen');
    assert.equal(bodyObj.fromEmail, 'alice@example.com');
    assert.equal(bodyObj.toEmail, 'jessica@dalhoben.com');
    assert.equal(bodyObj.subject, 'Order #101 update');
    assert.equal(bodyObj.text.trim(), 'Hello Jessica, please check my order!');
    assert.equal(bodyObj.attachments.length, 1);
    assert.equal(bodyObj.attachments[0].filename, 'note.txt');
    assert.equal(Buffer.from(bodyObj.attachments[0].contentBase64, 'base64').toString('utf8'), 'ATTACH_OK');
    // Verify HMAC signature produced by Worker matches crmEmail.verifyInboundHmac!
    const v = crmEmail.verifyInboundHmac({
      headers: Object.fromEntries(Object.entries(posted[0].headers).map(([k, val]) => [k.toLowerCase(), val])),
      rawBody: posted[0].body,
      envSecret: 'test-secret-0123456789abcdef0123456789',
    });
    assert.equal(v.ok, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('sendCustomerEmail resolveByEmail decouples manually typed recipient from picked customer and getEmailThread returns customerSummary + replyTo', async () => {
  const dir = makeTempDir();
  let srv;
  try {
    srv = await startTestServer(dir);
    await srv.site.auth.createUser({ username: 'tech', password: 'TechPass123!', name: '运维', role: 'tech', mustChange: false });
    await srv.site.auth.createUser({ username: 'mango', password: 'MangoPass123!', name: '芒果', role: 'agent', site: 'mango', mustChange: false });
    srv.hub.service.setUserBoundStoreIds('mango', ['s0010']);

    const mangoCookie = await loginCookie(srv.base, 'mango', 'MangoPass123!');
    const techCookie = await loginCookie(srv.base, 'tech', 'TechPass123!', '/tech');
    const putCh = await fetch(`${srv.base}/tech/api/site/tech/email`, {
      method: 'PUT',
      headers: { Cookie: techCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        storeId: 's0010',
        enabled: true,
        emailDomain: 'dalhoben.com',
        accountId: 'abcdef0123456789abcdef0123118c08',
        apiToken: 'cf_test_token_decouple_0000111122223333',
      }),
    });
    assert.equal(putCh.status, 200);

    // Seed Customer A with known email
    const seedA = srv.hub.service.resolveOrUpsertCustomer({
      email: 'existing.alpha@example.com',
      phone: '+19205559101',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      name: 'Existing Alpha',
    });

    // Agent composes new email with a DIFFERENT manually-typed recipient address using __resolve__ / resolveByEmail=true
    const sendRes = await fetch(`${srv.base}/api/crm/customers/__resolve__/emails/send`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resolveByEmail: true,
        toEmail: 'fresh.recipient@example.com',
        storeId: 's0010',
        agentEnglishName: 'Jessica',
        subject: 'Independent Outreach',
        text: 'Hello fresh recipient!',
      }),
    });
    assert.equal(sendRes.status, 200);
    const sendJson = await sendRes.json();
    assert.equal(sendJson.ok, true);
    assert.notEqual(sendJson.thread.customerId, seedA.customerId, 'decoupled email MUST NOT bind to Customer A');
    // Under default server-side PII masking, agent sees masked email while real DB stores exact address
    assert.equal(sendJson.thread.customerEmail, 'f***t@e***.com');
    const dbTh = srv.hub.db.prepare('SELECT customer_email FROM crm_email_threads WHERE id = ?').get(sendJson.thread.id);
    assert.equal(dbTh.customer_email, 'fresh.recipient@example.com');

    // Verify Customer A still has 0 email threads
    const alphaEmails = await (await fetch(`${srv.base}/api/crm/customers/${encodeURIComponent(seedA.customerId)}/emails`, {
      headers: { Cookie: mangoCookie },
    })).json();
    assert.equal(alphaEmails.threads.length, 0);

    // Verify getEmailThread includes customerSummary + replyTo for the 3-pane workbench
    const detail = await (await fetch(`${srv.base}/api/crm/emails/threads/${encodeURIComponent(sendJson.thread.id)}`, {
      headers: { Cookie: mangoCookie },
    })).json();
    assert.equal(detail.ok, true);
    assert.ok(detail.customerSummary && detail.customerSummary.id === sendJson.thread.customerId);
    assert.equal(detail.customerSummary.primaryEmail, 'f***t@e***.com');
    assert.equal(detail.messages[0].replyTo, 'jessica@dalhoben.com');
  } finally {
    await srv?.close();
    cleanupDir(dir);
  }
});

test('DELETE /api/crm/emails/threads/:id enforces RBAC, removes thread/messages/todos/notifs/timeline, and existing-thread reply rejects foreign toEmail', async () => {
  const dir = makeTempDir();
  let srv;
  try {
    srv = await startTestServer(dir);
    await srv.site.auth.createUser({ username: 'tech', password: 'TechPass123!', name: '运维', role: 'tech', mustChange: false });
    await srv.site.auth.createUser({ username: 'sup', password: 'SupPass123!', name: '主管', role: 'supervisor', mustChange: false });
    await srv.site.auth.createUser({ username: 'mango', password: 'MangoPass123!', name: '芒果', role: 'agent', site: 'mango', mustChange: false });
    await srv.site.auth.createUser({ username: 'yang', password: 'YangPass123!', name: '阳', role: 'agent', site: 'yang', mustChange: false });
    srv.hub.service.setUserBoundStoreIds('mango', ['s0010']);
    srv.hub.service.setUserBoundStoreIds('yang', ['s0007']);

    const mangoCookie = await loginCookie(srv.base, 'mango', 'MangoPass123!');
    const yangCookie = await loginCookie(srv.base, 'yang', 'YangPass123!');
    const supCookie = await loginCookie(srv.base, 'sup', 'SupPass123!');
    const techCookie = await loginCookie(srv.base, 'tech', 'TechPass123!', '/tech');
    const techMainCookie = await loginCookie(srv.base, 'tech', 'TechPass123!');

    await fetch(`${srv.base}/tech/api/site/tech/email`, {
      method: 'PUT',
      headers: { Cookie: techCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        storeId: 's0010',
        enabled: true,
        emailDomain: 'dalhoben.com',
        accountId: 'abcdef0123456789abcdef0123118c08',
        apiToken: 'cf_test_token_del_guard_000011112222',
      }),
    });

    const ingested = srv.hub.service.ingestInboundEmail({
      fromEmail: 'alice.thread@example.com',
      fromName: 'Alice Thread',
      toEmail: 'jessica@dalhoben.com',
      subject: 'Thread Guard & Delete Test',
      messageId: '<alice-del-001@example.com>',
      text: 'Hello, checking my shipment.',
    }, { eventId: 'evt_del_test_001' });
    assert.equal(ingested.ok, true);
    const tid = ingested.threadId;
    const cid = ingested.customerId;

    // 1. Replying to an existing thread with a foreign email address MUST be rejected (prevents cross-binding)
    const badReply = await fetch(`${srv.base}/api/crm/customers/${encodeURIComponent(cid)}/emails/send`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        threadId: tid,
        toEmail: 'stranger.other@example.com',
        storeId: 's0010',
        subject: 'Re: Thread Guard & Delete Test',
        text: 'Should be blocked',
      }),
    });
    assert.equal(badReply.status, 400);
    const badJson = await badReply.json();
    assert.equal(badJson.code, 'RECIPIENT_MISMATCH_IN_THREAD');

    // 2. RBAC on DELETE: supervisor (read-only), tech, and unauthorized store agent MUST get 403
    const delSup = await fetch(`${srv.base}/api/crm/emails/threads/${encodeURIComponent(tid)}`, { method: 'DELETE', headers: { Cookie: supCookie } });
    assert.equal(delSup.status, 403);
    const delTech = await fetch(`${srv.base}/api/crm/emails/threads/${encodeURIComponent(tid)}`, { method: 'DELETE', headers: { Cookie: techMainCookie } });
    assert.equal(delTech.status, 403);
    const delYang = await fetch(`${srv.base}/api/crm/emails/threads/${encodeURIComponent(tid)}`, { method: 'DELETE', headers: { Cookie: yangCookie } });
    assert.equal(delYang.status, 403);

    // 3. Authorized agent deletes the thread -> 200, cleans thread/messages/todos/notifs/timeline, preserves customer
    const delOk = await fetch(`${srv.base}/api/crm/emails/threads/${encodeURIComponent(tid)}`, { method: 'DELETE', headers: { Cookie: mangoCookie } });
    assert.equal(delOk.status, 200);
    const delJson = await delOk.json();
    assert.equal(delJson.ok, true);
    assert.equal(delJson.deleted, true);
    assert.equal(delJson.removedMessages, 1);
    assert.equal(delJson.removedTodos, 1);
    assert.equal(delJson.removedNotifications, 1);

    const listAfter = await (await fetch(`${srv.base}/api/crm/emails/threads`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(listAfter.items.length, 0);
    const custStill = await fetch(`${srv.base}/api/crm/customers/${encodeURIComponent(cid)}`, { headers: { Cookie: mangoCookie } });
    assert.equal(custStill.status, 200);
  } finally {
    await srv?.close();
    cleanupDir(dir);
  }
});

test('RFC 5322 mixed-case Message-ID preservation, >20-msg latest In-Reply-To, and awaiting_reply <-> email_reply todo sync', async () => {
  // 1. Mixed-case Message-ID local-part preserved while domain lowercased
  assert.equal(
    crmEmail.normalizeMessageId('<CAGcykAYbJqV6t2MTrq3bBnfs@MAIL.GMAIL.COM>'),
    '<CAGcykAYbJqV6t2MTrq3bBnfs@mail.gmail.com>'
  );
  assert.deepEqual(
    crmEmail.extractMessageIds('<AbC123@Example.COM> <abc123@example.com> <XyZ987@Mail.Gmail.Com>'),
    ['<AbC123@example.com>', '<XyZ987@mail.gmail.com>']
  );

  const dir = makeTempDir();
  let srv;
  try {
    srv = await startTestServer(dir);
    await srv.site.auth.createUser({ username: 'tech', password: 'TechPass123!', name: '运维', role: 'tech', mustChange: false });
    await srv.site.auth.createUser({ username: 'mango', password: 'MangoPass123!', name: '芒果', role: 'agent', site: 'mango', mustChange: false });
    await srv.site.auth.createUser({ username: 'sup', password: 'SupPass123!', name: '主管', role: 'supervisor', mustChange: false });
    srv.hub.service.setUserBoundStoreIds('mango', ['s0010']);

    const techCookie = await loginCookie(srv.base, 'tech', 'TechPass123!', '/tech');
    const mangoCookie = await loginCookie(srv.base, 'mango', 'MangoPass123!');
    const supCookie = await loginCookie(srv.base, 'sup', 'SupPass123!');

    await fetch(`${srv.base}/tech/api/site/tech/email`, {
      method: 'PUT',
      headers: { Cookie: techCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        storeId: 's0010',
        enabled: true,
        emailDomain: 'dalhoben.com',
        accountId: 'abcdef0123456789abcdef0123118c08',
        apiToken: 'cf_test_token_awaiting_000011112222',
      }),
    });

    // 2. Ingest 23 inbound emails with mixed-case Message-IDs into same thread -> reply must link to #23 (NOT #20!)
    let tid = '';
    let cid = '';
    const baseMs = Date.parse('2026-12-10T10:00:00.000Z');
    for (let i = 1; i <= 23; i += 1) {
      const msgId = `<MixedCaseMsg_${String(i).padStart(2, '0')}@MAIL.GMAIL.COM>`;
      const prevId = i > 1 ? `<mixedcasemsg_${String(i - 1).padStart(2, '0')}@mail.gmail.com>` : '';
      const r = srv.hub.service.ingestInboundEmail({
        fromEmail: 'longthread.buyer@gmail.com',
        fromName: 'Long Thread Buyer',
        toEmail: 'jessica@dalhoben.com',
        subject: i === 1 ? 'Long Thread Check' : 'Re: Long Thread Check',
        messageId: msgId,
        inReplyTo: prevId,
        text: `Inbound message #${i}`,
        occurredAt: new Date(baseMs + i * 60000).toISOString(),
      }, { eventId: `evt_long_${i}` });
      assert.equal(r.ok, true);
      if (i === 1) {
        tid = r.threadId;
        cid = r.customerId;
      } else {
        assert.equal(r.threadId, tid, 'case-insensitive In-Reply-To must stay in the same thread');
      }
    }

    // 3. Toggle awaiting=false via POST /api/crm/emails/threads/:id/awaiting -> clears awaitingReply + resolves email_reply todo
    const supDenied = await fetch(`${srv.base}/api/crm/emails/threads/${encodeURIComponent(tid)}/awaiting`, {
      method: 'POST',
      headers: { Cookie: supCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ awaiting: false }),
    });
    assert.equal(supDenied.status, 403);

    const clearRes = await fetch(`${srv.base}/api/crm/emails/threads/${encodeURIComponent(tid)}/awaiting`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ awaiting: false }),
    });
    assert.equal(clearRes.status, 200);
    assert.equal((await clearRes.json()).awaitingReply, false);

    const detailAfterClear = await (await fetch(`${srv.base}/api/crm/emails/threads/${encodeURIComponent(tid)}?markRead=0`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(detailAfterClear.thread.awaitingReply, false);
    const todosAfterClear = await (await fetch(`${srv.base}/api/crm/todos?status=active`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(todosAfterClear.items.filter((t) => t.kind === 'email_reply').length, 0);

    // 4. Toggle awaiting=true restores awaitingReply + active email_reply todo, and resolving the todo clears awaitingReply again
    const restoreRes = await fetch(`${srv.base}/api/crm/emails/threads/${encodeURIComponent(tid)}/awaiting`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ awaiting: true }),
    });
    assert.equal(restoreRes.status, 200);
    assert.equal((await restoreRes.json()).awaitingReply, true);
    const todosRestored = await (await fetch(`${srv.base}/api/crm/todos?status=active`, { headers: { Cookie: mangoCookie } })).json();
    const emTodo = todosRestored.items.find((t) => t.kind === 'email_reply');
    assert.ok(emTodo, 'restoring awaiting must recreate active email_reply todo');

    const resolveRes = await fetch(`${srv.base}/api/crm/todos/${encodeURIComponent(emTodo.id)}/resolve`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'resolved', reason: 'done from followups' }),
    });
    assert.equal(resolveRes.status, 200);
    const detailAfterTodoResolve = await (await fetch(`${srv.base}/api/crm/emails/threads/${encodeURIComponent(tid)}?markRead=0`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(detailAfterTodoResolve.thread.awaitingReply, false);

    // 5. Sending reply on >20-message thread sets In-Reply-To to message #23 with exact mixed-case preserved
    const sendRes = await fetch(`${srv.base}/api/crm/customers/${encodeURIComponent(cid)}/emails/send`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        threadId: tid,
        storeId: 's0010',
        subject: 'Re: Long Thread Check',
        text: 'Replying to #23!',
      }),
    });
    assert.equal(sendRes.status, 200);
    const cfSent = srv.cfRequests.at(-1);
    assert.equal(cfSent.body.headers['In-Reply-To'], '<MixedCaseMsg_23@mail.gmail.com>');
    assert.ok(cfSent.body.headers.References.endsWith('<MixedCaseMsg_23@mail.gmail.com>'));
  } finally {
    await srv?.close();
    cleanupDir(dir);
  }
});

test('anti-phishing & anti-spam shield: blocks Meta impersonation, cross-domain Reply-To & agency spam before creating customers, whitelists real buyers, and supports manual mark-spam + blocked log UI APIs', async () => {
  const dir = makeTempDir();
  let srv;
  try {
    srv = await startTestServer(dir);
    await srv.site.auth.createUser({ username: 'mango', password: 'MangoPass123!', name: '芒果', role: 'agent', site: 'mango', mustChange: false });
    srv.hub.service.setUserBoundStoreIds('mango', ['s0010', 's0007']);
    const mangoCookie = await loginCookie(srv.base, 'mango', 'MangoPass123!');
    const rotated = crmEmail.rotateInboundSecret(dir, { by: 'test' });

    const postInbound = async (payload, eventId) => {
      const raw = JSON.stringify(payload);
      const res = await fetch(`${srv.base}/api/email/inbound`, {
        method: 'POST',
        headers: signInbound(rotated.secret, raw, { eventId }),
        body: raw,
      });
      assert.equal(res.status, 200);
      return res.json();
    };

    // 1. Classic Meta Policy Review phishing with cross-domain Reply-To -> BLOCKED, 0 customer created
    const phish1 = await postInbound({
      fromName: 'Meta Account Review',
      fromEmail: 's19575@kts.ac.th',
      replyTo: '100280090020@r1.deped.gov.ph',
      toEmail: 'jessica@dalhoben.com',
      subject: 'Your Page and Ad Account Review Information',
      text: 'Meta Notice of Copyright and Intellectual Property Violation. Dear VialCove, Permission to use copyrighted content on one platform may not extend to other advertising placements.',
    }, 'evt_phish_meta_1');
    assert.equal(phish1.blocked, true);
    assert.equal(phish1.category, 'phishing');

    // 2. Meta Blue Badge phishing -> BLOCKED
    const phish2 = await postInbound({
      fromName: 'Meta Business',
      fromEmail: 'jrpsp3180@jamaathpublicschool.org',
      replyTo: 'ais0656805399@gmail.com',
      toEmail: 'jessica@dalhoben.com',
      subject: 'Your Page Has Received the Blue Badge — Please Confirm Your Details',
      text: 'Meta Your Badge Nomination is Ready. Administrative Notice Nomination #VB-5135 Pending Verification.',
    }, 'evt_phish_meta_2');
    assert.equal(phish2.blocked, true);

    // 3. Overseas B2B agency / commission spam -> BLOCKED
    const spam1 = await postInbound({
      fromName: 'MY NAME IS MAJENTO',
      fromEmail: 'mhddigitalexpert2@gmail.com',
      toEmail: 'orders@rovkazar.com',
      subject: '(No Subject)',
      text: "Bonjour orders, Your products are very interesting. However, your store isn't converting visitors. I'll fix that within 7 days.",
    }, 'evt_spam_agency_1');
    assert.equal(spam1.blocked, true);
    assert.equal(spam1.category, 'spam');

    const spam2 = await postInbound({
      fromName: 'ABIDEEN',
      fromEmail: 'abideenbloom010@gmail.com',
      toEmail: 'orders@rovkazar.com',
      subject: '(No Subject)',
      text: "Orders, if I generate 100 orders for your store before New Year, can we agree on a 2% commission? Let's talk: https://wa.me/2348060240425",
    }, 'evt_spam_agency_2');
    assert.equal(spam2.blocked, true);

    // Confirm ZERO polluted customers created in crm.db!
    const db = openCrmDb(path.join(dir, 'crm.db'));
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM crm_customers`).get().n, 0, 'blocked phishing/spam must create 0 customer records');
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM crm_email_threads`).get().n, 0, 'blocked phishing/spam must create 0 threads');
    db.close();

    // 4. Legitimate new buyer citing real order # (even from unknown email) -> ALLOWED!
    const realBuyer = await postInbound({
      fromName: 'Berenicze Questell',
      fromEmail: 'b.questell.alt@gmail.com',
      toEmail: 'jessica@dalhoben.com',
      subject: 'Hi',
      text: 'Hola equipo, consulto por mi Pedido #PR20261211844 (Tirzepatide - 30mg*10vials).',
    }, 'evt_real_buyer_1');
    assert.equal(realBuyer.blocked, undefined);
    assert.ok(realBuyer.threadId);

    // 5. Verified existing S-tier customer -> ALWAYS whitelisted even if mentioning "Facebook" or "store"
    srv.hub.service.resolveOrUpsertCustomer({
      email: 'vip.buyer@gmail.com',
      phone: '+17875551234',
      name: 'VIP Buyer',
      storeId: 's0010',
      storeDomain: 'dalhoben.com',
      nowIso: new Date().toISOString(),
    });
    const vipMsg = await postInbound({
      fromName: 'VIP Buyer',
      fromEmail: 'vip.buyer@gmail.com',
      toEmail: 'jessica@dalhoben.com',
      subject: 'Saw your Facebook page',
      text: 'Hey I saw your Facebook ad and your store page, when does my next box ship?',
    }, 'evt_vip_buyer_1');
    assert.equal(vipMsg.blocked, undefined);
    assert.ok(vipMsg.threadId);

    // 6. Manual mark-spam on an unknown novel spam thread: blocklists email, deletes thread, purges empty D-tier shell, and blocks future mail from same sender
    const novel = await postInbound({
      fromName: 'Random Cold Pitch',
      fromEmail: 'novel.spammer@weird-domain.example',
      toEmail: 'jessica@dalhoben.com',
      subject: 'Partnership hello',
      text: 'Hello dear friend please contact us for collaboration.',
    }, 'evt_novel_1');
    assert.ok(novel.threadId);
    const markRes = await (await fetch(`${srv.base}/api/crm/emails/threads/${encodeURIComponent(novel.threadId)}/mark-spam`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ blockDomain: false, reason: '手动确认骚扰邮件' }),
    })).json();
    assert.equal(markRes.ok, true);
    assert.equal(markRes.customerPurged, true);
    assert.ok(markRes.blockedEntries.includes('novel.spammer@weird-domain.example'));

    // Subsequent inbound from manually blocklisted sender is immediately blocked!
    const repeat = await postInbound({
      fromName: 'Random Cold Pitch',
      fromEmail: 'novel.spammer@weird-domain.example',
      toEmail: 'jessica@dalhoben.com',
      subject: 'Following up again',
      text: 'Checking again.',
    }, 'evt_novel_2');
    assert.equal(repeat.blocked, true);

    // 7. GET /api/crm/emails/blocked respects PII masking for masked agents and returns plaintext for admin, and DELETE removes manual entry
    await srv.site.auth.createUser({ username: 'admin', password: 'AdminPass123!', name: '主管', role: 'admin', site: 'master', mustChange: false });
    const adminCookie = await loginCookie(srv.base, 'admin', 'AdminPass123!');

    const blkAgent = await (await fetch(`${srv.base}/api/crm/emails/blocked?limit=50`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(blkAgent.ok, true);
    assert.ok(blkAgent.totalBlocked >= 6);
    assert.ok(blkAgent.logs.every((l) => l.fromEmail !== 's19575@kts.ac.th'), 'PII-masked agent must not receive plaintext blocked email');
    assert.ok(blkAgent.blocklist.length >= 1);

    const blkAdmin = await (await fetch(`${srv.base}/api/crm/emails/blocked?limit=50`, { headers: { Cookie: adminCookie } })).json();
    assert.equal(blkAdmin.ok, true);
    assert.ok(blkAdmin.totalBlocked >= 6);
    assert.ok(blkAdmin.logs.some((l) => l.fromEmail === 's19575@kts.ac.th'));
    const blItem = blkAdmin.blocklist.find((b) => b.matchValue === 'novel.spammer@weird-domain.example');
    assert.ok(blItem);

    const delBl = await (await fetch(`${srv.base}/api/crm/emails/blocklist/${encodeURIComponent(blItem.id)}`, {
      method: 'DELETE',
      headers: { Cookie: mangoCookie },
    })).json();
    assert.equal(delBl.ok, true);
    assert.equal(delBl.removed, true);
  } finally {
    await srv?.close();
    cleanupDir(dir);
  }
});

test('Email +tag canonical dedup (checkout blur + reverse batch) and inbound reply thread-customer lock', async () => {
  // 1. Pure canonicalization & trailing-plus guards
  assert.equal(canonicalizeEmail('IBenHanna+Dalhoben@Gmail.COM'), 'ibenhanna@gmail.com');
  assert.equal(canonicalizeEmail('ibenhanna+@gmail.com'), 'ibenhanna@gmail.com');
  assert.equal(canonicalizeEmail('ibenhanna+tag@googlemail.com'), 'ibenhanna@gmail.com');
  assert.equal(canonicalizeEmail('buyer+vip@icloud.com'), 'buyer@icloud.com');
  assert.equal(canonicalizeEmail('buyer+shop@outlook.com'), 'buyer@outlook.com');
  assert.equal(canonicalizeEmail('buyer+shop@proton.me'), 'buyer@proton.me');
  assert.equal(canonicalizeEmail('buyer+shop@company.example'), 'buyer+shop@company.example');
  assert.equal(canonicalizeEmail('+leading@gmail.com'), '+leading@gmail.com');
  assert.equal(isTrailingPlusEmail('ibenhanna+@gmail.com'), true);
  assert.equal(isTrailingPlusEmail('ibenhanna+dalhoben@gmail.com'), false);
  assert.equal(emailsCanonicallyMatch('ibenhanna+dalhoben@gmail.com', 'ibenhanna@gmail.com'), true);
  assert.equal(emailsCanonicallyMatch('ibenhanna+dalhoben@googlemail.com', 'ibenhanna+other@gmail.com'), true);
  assert.equal(emailsCanonicallyMatch('a+1@company.example', 'a@company.example'), false);

  const dir = makeTempDir();
  let srv;
  try {
    srv = await startTestServer(dir);
    await srv.site.auth.createUser({ username: 'tech', password: 'TechPass123!', name: '运维', role: 'tech', mustChange: false });
    await srv.site.auth.createUser({ username: 'mango', password: 'MangoPass123!', name: '芒果', role: 'agent', site: 'mango', mustChange: false });
    await srv.site.auth.createUser({ username: 'admin', password: 'AdminPass123!', name: '主管', role: 'admin', site: 'master', mustChange: false });
    srv.hub.service.setUserBoundStoreIds('mango', ['s0010']);

    const techCookie = await loginCookie(srv.base, 'tech', 'TechPass123!', '/tech');
    const mangoCookie = await loginCookie(srv.base, 'mango', 'MangoPass123!');
    const adminCookie = await loginCookie(srv.base, 'admin', 'AdminPass123!');

    await fetch(`${srv.base}/tech/api/site/tech/email`, {
      method: 'PUT',
      headers: { Cookie: techCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        storeId: 's0010',
        enabled: true,
        emailDomain: 'dalhoben.com',
        accountId: 'abcdef0123456789abcdef0123118c08',
        apiToken: 'cf_test_token_plus_alias_00001111',
      }),
    });

    // 2. Forward progressive checkout_blur typing sequence + paid order -> MUST collapse into 1 single S-tier customer
    const seq = [
      { email: 'ibenhanna@gmail.com', at: '2026-12-12T09:53:27.000Z' },
      { email: 'ibenhanna+@gmail.com', at: '2026-12-12T09:53:38.000Z' },
      { email: 'ibenhanna+da@gmail.com', at: '2026-12-12T09:53:41.000Z' },
      { email: 'ibenhanna+dalhob@gmail.com', at: '2026-12-12T09:53:46.000Z' },
      { email: 'ibenhanna+dalhoben@gmail.com', at: '2026-12-12T09:53:48.000Z' },
    ];
    for (let i = 0; i < seq.length; i += 1) {
      srv.hub.service.ingestStorefrontEvent({
        eventId: `evt_blur_fwd_${i}`,
        eventType: 'customer.identified',
        envelope: {
          storeId: 's0010',
          storeDomain: 'dalhoben.com',
          occurredAt: seq[i].at,
          customer: {
            email: seq[i].email,
            tags: ['lead_checkout_blur'],
            updatedAt: seq[i].at,
          },
        },
        nowIso: seq[i].at,
      });
    }

    const paidRes = srv.hub.service.ingestOmsEvent({
      eventId: 'evt_oms_ben_paid',
      eventType: 'order.created',
      envelope: {
        storeId: 's0010',
        storeDomain: 'dalhoben.com',
        occurredAt: '2026-12-12T09:55:32.000Z',
        order: {
          externalOrderId: 'wc_12116',
          orderNumber: 'US20261212629',
          orderStatus: 'paid',
          fulfillmentStatus: 'unfulfilled',
          amount: '312.90',
          currency: 'USD',
          placedAt: '2026-12-12T09:55:04.000Z',
          paidAt: '2026-12-12T09:55:32.000Z',
          customerIdentity: {
            email: 'ibenhanna+dalhoben@gmail.com',
            phone: '+19512607898',
            name: 'Benjamin Hanna',
            storeCustomerId: '36',
          },
          items: [{ sku: 'BB30', title: 'BPC-157 + TB-500 - 30mg*10vials', qty: 1, unitPrice: '279.00' }],
        },
      },
      nowIso: '2026-12-12T09:55:32.000Z',
    });
    assert.equal(paidRes.ok, true);

    const benRows = srv.hub.db.prepare(`SELECT * FROM crm_customers WHERE primary_email LIKE 'ibenhanna%'`).all();
    assert.equal(benRows.length, 1, 'progressive checkout_blur + paid order must collapse to 1 customer');
    const ben = benRows[0];
    assert.equal(ben.tier, 'S');
    assert.equal(ben.name, 'Benjamin Hanna');
    assert.equal(ben.primary_email, 'ibenhanna+dalhoben@gmail.com');
    const junkTrailingId = srv.hub.db.prepare(`SELECT 1 FROM crm_customer_identities WHERE kind = 'email' AND normalized_value = 'ibenhanna+@gmail.com'`).get();
    assert.equal(junkTrailingId, undefined, 'trailing-plus partial email must not be stored verbatim');

    // Searching by base email ibenhanna@gmail.com must return Benjamin Hanna
    const searchRes = await (await fetch(`${srv.base}/api/crm/customers?q=${encodeURIComponent('ibenhanna@gmail.com')}`, {
      headers: { Cookie: adminCookie },
    })).json();
    assert.equal(searchRes.items.length, 1);
    assert.equal(searchRes.items[0].id, ben.id);

    // 3. Reverse batch arrival order (+shop -> +sh -> + -> base) must also collapse and preserve full +shop email
    const revSeq = ['alice+shop@icloud.com', 'alice+sh@icloud.com', 'alice+@icloud.com', 'alice@icloud.com'];
    for (let i = 0; i < revSeq.length; i += 1) {
      srv.hub.service.ingestStorefrontEvent({
        eventId: `evt_blur_rev_${i}`,
        eventType: 'customer.identified',
        envelope: {
          storeId: 's0010',
          storeDomain: 'dalhoben.com',
          occurredAt: '2026-12-12T10:00:00.000Z',
          customer: { email: revSeq[i], tags: ['lead_checkout_blur'], updatedAt: '2026-12-12T10:00:00.000Z' },
        },
        nowIso: '2026-12-12T10:00:00.000Z',
      });
    }
    const aliceRows = srv.hub.db.prepare(`SELECT * FROM crm_customers WHERE primary_email LIKE 'alice%'`).all();
    assert.equal(aliceRows.length, 1);
    assert.equal(aliceRows[0].primary_email, 'alice+shop@icloud.com');

    // 4. Send outbound email to ibenhanna+dalhoben@gmail.com, then simulate:
    //    (a) reply from stripped base ibenhanna@gmail.com (even if a legacy B-tier shell exists in DB!)
    //    (b) reply from a completely different secondary work mailbox ben.work@corp.example
    //    In BOTH cases, the thread MUST remain anchored to S-tier Benjamin Hanna (never hijacked!).
    const outRes = await fetch(`${srv.base}/api/crm/customers/${encodeURIComponent(ben.id)}/emails/send`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        storeId: 's0010',
        toEmail: 'ibenhanna+dalhoben@gmail.com',
        subject: 'Regarding your VialCove order #US20261212629',
        text: 'Hi Benjamin, thank you for your order!',
      }),
    });
    assert.equal(outRes.status, 200);
    const outJson = await outRes.json();
    const outThreadId = outJson.thread?.id || outJson.threadId;
    assert.ok(outThreadId);
    const outMsgRow = srv.hub.db.prepare(`SELECT rfc_message_id FROM crm_email_messages WHERE thread_id = ? ORDER BY occurred_at DESC LIMIT 1`).get(outThreadId);
    assert.ok(outMsgRow?.rfc_message_id);

    // Inject a legacy B-tier shell owning ibenhanna@gmail.com to prove existingThread lock beats legacy split too
    const legacyShellId = 'cust_legacy_b_shell_test';
    srv.hub.db.prepare(`
      INSERT INTO crm_customers(id, name, primary_email, tier, customer_status, created_at, updated_at)
      VALUES (?, 'ibenhanna', 'ibenhanna@gmail.com', 'B', 'organic', '2026-12-12T09:54:03.199Z', '2026-12-12T09:54:03.199Z')
    `).run(legacyShellId);
    srv.hub.db.prepare(`
      INSERT OR REPLACE INTO crm_customer_identities(kind, normalized_value, customer_id, created_at)
      VALUES ('email', 'ibenhanna@gmail.com', ?, '2026-12-12T09:54:03.199Z')
    `).run(legacyShellId);

    const replyBase = srv.hub.service.ingestInboundEmail({
      fromEmail: 'ibenhanna@gmail.com',
      fromName: 'ibenhanna',
      toEmail: 'jessica@dalhoben.com',
      subject: 'Re: Regarding your VialCove order #US20261212629',
      messageId: '<ben-reply-base-001@mail.gmail.com>',
      inReplyTo: outMsgRow.rfc_message_id,
      text: 'Coa on the bb 30 - Benjamin Hanna',
    }, { eventId: 'evt_ben_reply_base_1' });
    assert.equal(replyBase.ok, true);
    assert.equal(replyBase.threadId, outThreadId);
    assert.equal(replyBase.customerId, ben.id, 'reply from stripped base Gmail must stay locked on S-tier Benjamin');

    const threadAfterBase = srv.hub.db.prepare(`SELECT customer_id, customer_email FROM crm_email_threads WHERE id = ?`).get(outThreadId);
    assert.equal(threadAfterBase.customer_id, ben.id);
    assert.equal(threadAfterBase.customer_email, 'ibenhanna+dalhoben@gmail.com');

    // Reply from a completely separate secondary work email -> still stays locked on Benjamin, creates 0 stray customers
    const replyWork = srv.hub.service.ingestInboundEmail({
      fromEmail: 'ben.work@corp.example',
      fromName: 'Benjamin (Work)',
      toEmail: 'jessica@dalhoben.com',
      subject: 'Re: Regarding your VialCove order #US20261212629',
      messageId: '<ben-reply-work-002@corp.example>',
      inReplyTo: outMsgRow.rfc_message_id,
      text: 'Following up from my work email.',
    }, { eventId: 'evt_ben_reply_work_2' });
    assert.equal(replyWork.ok, true);
    assert.equal(replyWork.threadId, outThreadId);
    assert.equal(replyWork.customerId, ben.id);
    const strayWork = srv.hub.db.prepare(`SELECT id FROM crm_customers WHERE primary_email = 'ben.work@corp.example'`).get();
    assert.equal(strayWork, undefined, 'secondary mailbox reply to existing thread must not spawn a stray customer shell');

    // Replying in thread to canonical alias ibenhanna@gmail.com is allowed, while stranger@example.com stays blocked
    const okAliasReply = await fetch(`${srv.base}/api/crm/customers/${encodeURIComponent(ben.id)}/emails/send`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        threadId: outThreadId,
        toEmail: 'ibenhanna@gmail.com',
        storeId: 's0010',
        subject: 'Re: Regarding your VialCove order #US20261212629',
        text: 'Sending COA to your base Gmail too.',
      }),
    });
    assert.equal(okAliasReply.status, 200);

    const badStrangerReply = await fetch(`${srv.base}/api/crm/customers/${encodeURIComponent(ben.id)}/emails/send`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        threadId: outThreadId,
        toEmail: 'stranger@example.com',
        storeId: 's0010',
        subject: 'Re: Regarding your VialCove order #US20261212629',
        text: 'Should be blocked.',
      }),
    });
    assert.equal(badStrangerReply.status, 400);
    assert.equal((await badStrangerReply.json()).code, 'RECIPIENT_MISMATCH_IN_THREAD');
  } finally {
    await srv?.close();
    cleanupDir(dir);
  }
});

test('email subject AI translation: thread translate-subject, message cache reuse, force refresh, search, RBAC & PII masking', async () => {
  const dir = makeTempDir();
  let srv;
  const translateCalls = [];
  let seq = 0;
  try {
    srv = await startTestServer(dir, {
      hubOptions: {
        emailTranslateFn: async ({ text, to }) => {
          seq += 1;
          translateCalls.push({ text, to });
          return `"主题：译文${seq} · ${text}"`;
        },
      },
    });
    await srv.site.auth.createUser({ username: 'admin', password: 'AdminPass123!', name: '主管', role: 'admin', mustChange: false });
    await srv.site.auth.createUser({ username: 'tech', password: 'TechPass123!', name: '运维', role: 'tech', mustChange: false });
    await srv.site.auth.createUser({ username: 'mango', password: 'MangoPass123!', name: '芒果', role: 'agent', site: 'mango', mustChange: false });
    await srv.site.auth.createUser({ username: 'lijun', password: 'LijunPass123!', name: '李军', role: 'agent', site: 'lijun', mustChange: false });
    srv.hub.service.setUserBoundStoreIds('mango', ['s0010']);
    srv.hub.service.setUserBoundStoreIds('lijun', ['s0007']);

    const adminCookie = await loginCookie(srv.base, 'admin', 'AdminPass123!');
    const techCookie = await loginCookie(srv.base, 'tech', 'TechPass123!');
    const mangoCookie = await loginCookie(srv.base, 'mango', 'MangoPass123!');
    const lijunCookie = await loginCookie(srv.base, 'lijun', 'LijunPass123!');

    const inb = srv.hub.service.ingestInboundEmail({
      fromEmail: 'carlos.pr@example.com',
      fromName: 'Carlos Rivera',
      toEmail: 'jessica@dalhoben.com',
      subject: 'Urgent order #PR9988 update - call +17875551234',
      messageId: '<carlos-subj-001@example.com>',
      text: 'Hola Jessica, please check my FedEx package.',
    }, { eventId: 'evt_subj_tr_001' });
    assert.equal(inb.ok, true);

    // 1. RBAC: tech (403) and unbound cross-agent lijun (403) cannot translate thread subject
    const techRes = await fetch(`${srv.base}/api/crm/emails/threads/${encodeURIComponent(inb.threadId)}/translate-subject`, {
      method: 'POST',
      headers: { Cookie: techCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '中文' }),
    });
    assert.equal(techRes.status, 403);
    const lijunRes = await fetch(`${srv.base}/api/crm/emails/threads/${encodeURIComponent(inb.threadId)}/translate-subject`, {
      method: 'POST',
      headers: { Cookie: lijunCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '中文' }),
    });
    assert.equal(lijunRes.status, 403);

    // 2. Agent translates thread subject -> strips surrounding quotes & "主题：" label, masks phone PII for agent, caches in SQLite
    const t1 = await (await fetch(`${srv.base}/api/crm/emails/threads/${encodeURIComponent(inb.threadId)}/translate-subject`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '中文' }),
    })).json();
    assert.equal(t1.ok, true);
    assert.equal(t1.cached, false);
    assert.equal(translateCalls.length, 1);
    assert.ok(!t1.translatedSubject.includes('17875551234'), 'agent translatedSubject must mask phone PII');
    assert.ok(t1.translatedSubject.startsWith('译文1 · Urgent order #PR9988'), `unexpected sanitized subject: ${t1.translatedSubject}`);

    // 3. Second call hits DB cache (0 extra translate calls)
    const t2 = await (await fetch(`${srv.base}/api/crm/emails/threads/${encodeURIComponent(inb.threadId)}/translate-subject`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '中文' }),
    })).json();
    assert.equal(t2.cached, true);
    assert.equal(translateCalls.length, 1);
    assert.equal(t2.translatedSubject, t1.translatedSubject);

    // 4. Thread list, search by Chinese translated subject, thread detail, and admin unmasked view all expose translatedSubject
    const searchRes = await (await fetch(`${srv.base}/api/crm/emails/threads?q=${encodeURIComponent('译文1')}`, {
      headers: { Cookie: mangoCookie },
    })).json();
    assert.equal(searchRes.items.length, 1);
    assert.equal(searchRes.items[0].translatedSubject, t1.translatedSubject);

    const adminDetail = await (await fetch(`${srv.base}/api/crm/emails/threads/${encodeURIComponent(inb.threadId)}?markRead=0`, {
      headers: { Cookie: adminCookie },
    })).json();
    assert.ok(adminDetail.thread.translatedSubject.includes('+17875551234'), 'admin should receive unmasked translatedSubject');

    // 5. Message translate reuses thread cached translatedSubject (only 1 LLM call for body, not 2!)
    const msgTr = await (await fetch(`${srv.base}/api/crm/emails/messages/${encodeURIComponent(inb.messageId)}/translate`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '中文' }),
    })).json();
    assert.equal(msgTr.ok, true);
    assert.equal(msgTr.cached, false);
    assert.equal(translateCalls.length, 2, 'should only translate body because thread subject translation is already cached');
    assert.equal(msgTr.translatedSubject, t1.translatedSubject);

    // 6. Force re-translate thread subject updates both thread & already-translated message
    const tForce = await (await fetch(`${srv.base}/api/crm/emails/threads/${encodeURIComponent(inb.threadId)}/translate-subject`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '中文', force: true }),
    })).json();
    assert.equal(tForce.cached, false);
    assert.equal(translateCalls.length, 3);
    assert.ok(tForce.translatedSubject.startsWith('译文3 · Urgent order #PR9988'));
    const afterForce = await (await fetch(`${srv.base}/api/crm/emails/threads/${encodeURIComponent(inb.threadId)}?markRead=0`, {
      headers: { Cookie: mangoCookie },
    })).json();
    assert.equal(afterForce.thread.translatedSubject, tForce.translatedSubject);
    assert.equal(afterForce.messages[0].translatedSubject, tForce.translatedSubject);
  } finally {
    await srv?.close();
    cleanupDir(dir);
  }
});

test('service mail isolation: Outscraper/Apollo/MillionVerifier bypass crm_customers/todos/bell, support store-scoped reading/OTP/custom rules & lossless legacy migration', async () => {
  const dir = makeTempDir();
  let srv;
  try {
    srv = await startTestServer(dir);
    await srv.site.auth.createUser({ username: 'admin', password: 'AdminPass123!', name: '主管', role: 'admin', mustChange: false });
    await srv.site.auth.createUser({ username: 'tech', password: 'TechPass123!', name: '运维', role: 'tech', mustChange: false });
    await srv.site.auth.createUser({ username: 'mango', password: 'MangoPass123!', name: '芒果', role: 'agent', site: 'mango', mustChange: false });
    await srv.site.auth.createUser({ username: 'lijun', password: 'LijunPass123!', name: '李军', role: 'agent', site: 'lijun', mustChange: false });
    srv.hub.service.setUserBoundStoreIds('mango', ['s0010']);
    srv.hub.service.setUserBoundStoreIds('lijun', ['s0006']);

    const adminCookie = await loginCookie(srv.base, 'admin', 'AdminPass123!');
    const techCookie = await loginCookie(srv.base, 'tech', 'TechPass123!');
    const mangoCookie = await loginCookie(srv.base, 'mango', 'MangoPass123!');
    const lijunCookie = await loginCookie(srv.base, 'lijun', 'LijunPass123!');

    // 1. Inbound emails from Outscraper (.ai & .com including typo no-replay-*), Apollo (root & subdomain), and MillionVerifier
    const svcSamples = [
      { fromEmail: 'no-reply@outscraper.ai', fromName: 'Outscraper Team', subject: 'Verify your Outscraper email', text: 'Confirm: https://scraper.systems/verify/abc', html: '<p>Verify</p>', expectKey: 'outscraper' },
      { fromEmail: 'no-replay-8@outscraper.com', fromName: 'Outscraper Team', subject: 'Your task created', text: 'Task 123 started', html: '', expectKey: 'outscraper' },
      { fromEmail: 'support@apollo.io', fromName: 'Apollo', subject: 'Activate Your Apollo Account', text: 'Activate link https://app.apollo.io/activate', html: '<b>Activate</b>', expectKey: 'apollo' },
      { fromEmail: 'hello@mail.apollo.io', fromName: 'Apollo', subject: 'Strong start', text: 'Welcome to Apollo', html: '', expectKey: 'apollo' },
      { fromEmail: 'support@millionverifier.com', fromName: '', subject: 'Verify your login from a new location', text: 'Enter the code below to approve the login.\n805109\nThis code expires in 15 minutes.', html: '<div>805109</div>', expectKey: 'millionverifier' },
    ];
    for (let i = 0; i < svcSamples.length; i += 1) {
      const s = svcSamples[i];
      const r = srv.hub.service.ingestInboundEmail({
        fromEmail: s.fromEmail,
        fromName: s.fromName,
        toEmail: 'jessica@dalhoben.com',
        subject: s.subject,
        text: s.text,
        html: s.html,
        messageId: `<svc-test-${i}@test.local>`,
      });
      assert.equal(r.ok, true);
      assert.equal(r.serviceRouted, true);
      assert.equal(r.serviceKey, s.expectKey);
      assert.equal(r.storeId, 's0010');
    }

    // Zero pollution in crm_customers, crm_email_threads, crm_todos, crm_notifications!
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_customers`).get().n, 0, 'service emails must NOT create crm_customers');
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_email_threads`).get().n, 0, 'service emails must NOT create crm_email_threads');
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_todos`).get().n, 0, 'service emails must NOT create crm_todos');
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_notifications`).get().n, 0, 'service emails must NOT create crm_notifications');

    // 2. Store-scoped RBAC & unmasked OTP reading: mango (s0010) sees all 5, lijun (s0006) sees 0 & gets 403 on detail, tech gets 403
    assert.equal((await fetch(`${srv.base}/api/crm/emails/service`, { headers: { Cookie: techCookie } })).status, 403);
    const mangoThreads = await (await fetch(`${srv.base}/api/crm/emails/threads`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(mangoThreads.items.length, 0);
    assert.equal(mangoThreads.counts.serviceTotal, 5);
    assert.equal(mangoThreads.counts.serviceUnread, 5);

    const mangoSvc = await (await fetch(`${srv.base}/api/crm/emails/service`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(mangoSvc.ok, true);
    assert.equal(mangoSvc.items.length, 5);
    assert.equal(mangoSvc.counts.all, 5);
    assert.equal(mangoSvc.counts.unread, 5);
    const mvItem = mangoSvc.items.find((x) => x.serviceKey === 'millionverifier');
    assert.ok(mvItem);

    const mvDetail = await (await fetch(`${srv.base}/api/crm/emails/service/${encodeURIComponent(mvItem.id)}`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(mvDetail.ok, true);
    assert.equal(mvDetail.item.fromEmail, 'support@millionverifier.com', 'service sender must stay unmasked');
    assert.ok(mvDetail.item.textBody.includes('805109'), 'OTP code must stay unmasked');
    assert.equal(mvDetail.item.unread, false, 'opening detail marks read');

    // Toggle unread back on and verify
    const markUnread = await (await fetch(`${srv.base}/api/crm/emails/service/${encodeURIComponent(mvItem.id)}/read`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ unread: true }),
    })).json();
    assert.equal(markUnread.unread, true);

    // Cross-store agent lijun sees 0 s0010 service emails and gets 403 on direct ID access
    const lijunSvc = await (await fetch(`${srv.base}/api/crm/emails/service`, { headers: { Cookie: lijunCookie } })).json();
    assert.equal(lijunSvc.items.length, 0);
    assert.equal((await fetch(`${srv.base}/api/crm/emails/service/${encodeURIComponent(mvItem.id)}`, { headers: { Cookie: lijunCookie } })).status, 403);

    // Admin sees all 5 across stores
    const adminSvc = await (await fetch(`${srv.base}/api/crm/emails/service?serviceKey=apollo`, { headers: { Cookie: adminCookie } })).json();
    assert.equal(adminSvc.items.length, 2);

    // 3. Public personal domains are rejected; adding custom domain (stripe.com) migrates pre-existing empty-shell customer losslessly
    const badDom = await fetch(`${srv.base}/api/crm/emails/service-rules`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'gmail.com', serviceLabel: 'Gmail' }),
    });
    assert.equal(badDom.status, 400);

    // Inject a pre-existing stripe.com empty-shell inbound email + customer BEFORE adding rule
    const stripeInb = srv.hub.service.ingestInboundEmail({
      fromEmail: 'receipts@stripe.com',
      fromName: 'Stripe Billing',
      toEmail: 'jessica@dalhoben.com',
      subject: 'Your Stripe receipt #9901',
      text: 'Amount paid: $29.00',
      html: '<p>Amount paid: $29.00</p>',
      messageId: '<stripe-9901@stripe.com>',
    });
    assert.equal(stripeInb.ok, true);
    assert.ok(stripeInb.customerId, 'before adding stripe rule, email creates a customer shell');
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_customers WHERE id = ?`).get(stripeInb.customerId).n, 1);

    // Add stripe.com rule -> automatically migrates email to service box & purges empty-shell customer/thread/todo/notif!
    const addRule = await (await fetch(`${srv.base}/api/crm/emails/service-rules`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'stripe.com', serviceLabel: 'Stripe' }),
    })).json();
    assert.equal(addRule.ok, true);
    assert.equal(addRule.migratedMessages, 1);
    assert.equal(addRule.purgedCustomers, 1);
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_customers WHERE id = ?`).get(stripeInb.customerId).n, 0, 'empty-shell customer purged');
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_email_threads WHERE id = ?`).get(stripeInb.threadId).n, 0, 'legacy thread removed');
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_todos WHERE customer_id = ?`).get(stripeInb.customerId).n, 0, 'legacy todos removed');

    const stripeList = await (await fetch(`${srv.base}/api/crm/emails/service?serviceKey=stripe`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(stripeList.items.length, 1);
    assert.equal(stripeList.items[0].subject, 'Your Stripe receipt #9901');

    // Delete single service email + delete custom rule
    const delMsg = await (await fetch(`${srv.base}/api/crm/emails/service/${encodeURIComponent(stripeList.items[0].id)}`, {
      method: 'DELETE',
      headers: { Cookie: mangoCookie },
    })).json();
    assert.equal(delMsg.deleted, true);
    const delRule = await (await fetch(`${srv.base}/api/crm/emails/service-rules/${encodeURIComponent(addRule.rule.id)}`, {
      method: 'DELETE',
      headers: { Cookie: mangoCookie },
    })).json();
    assert.equal(delRule.removed, true);
  } finally {
    await srv?.close();
    cleanupDir(dir);
  }
});

test('service mail isolated reply: Cloudflare send, RFC 5322 threading, vendor follow-up grouping, RBAC, cascade delete & zero customer pollution', async () => {
  const dir = makeTempDir();
  let srv;
  try {
    srv = await startTestServer(dir);
    await srv.site.auth.createUser({ username: 'admin', password: 'AdminPass123!', name: '主管', role: 'admin', mustChange: false });
    await srv.site.auth.createUser({ username: 'sup', password: 'SupPass123!', name: '监管', role: 'supervisor', mustChange: false });
    await srv.site.auth.createUser({ username: 'tech', password: 'TechPass123!', name: '运维', role: 'tech', mustChange: false });
    await srv.site.auth.createUser({ username: 'mango', password: 'MangoPass123!', name: '芒果', role: 'agent', site: 'mango', mustChange: false });
    await srv.site.auth.createUser({ username: 'lijun', password: 'LijunPass123!', name: '李军', role: 'agent', site: 'lijun', mustChange: false });
    srv.hub.service.setUserBoundStoreIds('mango', ['s0010']);
    srv.hub.service.setUserBoundStoreIds('lijun', ['s0006']);

    crmEmail.updateChannelConfig(dir, 's0010', {
      cfAccountLabel: '芒果',
      accountId: '0123456789abcdef0123456789118c08',
      apiToken: 'cf_tok_svc_reply_secret_12345678',
      fromPrefix: 'support',
      fromName: 'Dalhoben',
      enabled: true,
    }, { by: 'tech' });

    const supCookie = await loginCookie(srv.base, 'sup', 'SupPass123!');
    const techCookie = await loginCookie(srv.base, 'tech', 'TechPass123!');
    const mangoCookie = await loginCookie(srv.base, 'mango', 'MangoPass123!');
    const lijunCookie = await loginCookie(srv.base, 'lijun', 'LijunPass123!');

    // 1. Ingest inbound MillionVerifier support email with explicit Reply-To
    const t0 = new Date(Date.now() - 120_000).toISOString();
    const inb = srv.hub.service.ingestInboundEmail({
      fromEmail: 'support@millionverifier.com',
      replyTo: 'billing-help@millionverifier.com',
      fromName: 'MillionVerifier Support',
      toEmail: 'jessica@dalhoben.com',
      subject: 'Invoice #MV-4421 Question',
      text: 'Hello, please confirm your company billing address for Invoice #MV-4421.',
      html: '<p>Hello, please confirm your company billing address for Invoice #MV-4421.</p>',
      messageId: '<mv-root-4421@millionverifier.com>',
      occurredAt: t0,
    });
    assert.equal(inb.ok, true);
    assert.equal(inb.serviceRouted, true);
    assert.equal(inb.storeId, 's0010');
    const rootId = inb.serviceMessageId;

    // List returns root with globalPolicy + availableChannels
    const list0 = await (await fetch(`${srv.base}/api/crm/emails/service`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(list0.items.length, 1);
    assert.equal(list0.items[0].id, rootId);
    assert.equal(list0.items[0].replyCount, 0);
    assert.equal(list0.items[0].hasOutboundReply, false);
    assert.ok(list0.globalPolicy && list0.globalPolicy.defaultPrefix === 'support', 'globalPolicy must be populated');

    // 2. RBAC checks: supervisor (read-only), cross-store agent (lijun), tech -> all 403; unbound store -> 403; empty body -> 400
    assert.equal((await fetch(`${srv.base}/api/crm/emails/service/${encodeURIComponent(rootId)}/reply`, {
      method: 'POST',
      headers: { Cookie: supCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Supervisor trying to reply' }),
    })).status, 403);
    assert.equal((await fetch(`${srv.base}/api/crm/emails/service/${encodeURIComponent(rootId)}/reply`, {
      method: 'POST',
      headers: { Cookie: lijunCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Cross-store agent trying to reply' }),
    })).status, 403);
    assert.equal((await fetch(`${srv.base}/api/crm/emails/service/${encodeURIComponent(rootId)}/reply`, {
      method: 'POST',
      headers: { Cookie: techCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Tech trying to reply' }),
    })).status, 403);
    assert.equal((await fetch(`${srv.base}/api/crm/emails/service/${encodeURIComponent(rootId)}/reply`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ storeId: 's0006', text: 'Unauthorized store' }),
    })).status, 403);
    assert.equal((await fetch(`${srv.base}/api/crm/emails/service/${encodeURIComponent(rootId)}/reply`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '   ' }),
    })).status, 400);

    // 3. Authorized agent mango replies with English-name sender + attachment
    const replyRes = await fetch(`${srv.base}/api/crm/emails/service/${encodeURIComponent(rootId)}/reply`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentEnglishName: 'Jessica',
        text: 'Hi MillionVerifier team, please update our billing address to Suite 200.',
        attachments: [{
          filename: 'billing-info.txt',
          contentType: 'text/plain',
          contentBase64: Buffer.from('Company Billing Suite 200', 'utf8').toString('base64'),
        }],
      }),
    });
    assert.equal(replyRes.status, 200);
    const replyJson = await replyRes.json();
    assert.equal(replyJson.ok, true);
    assert.equal(replyJson.reply.direction, 'outbound');
    assert.equal(replyJson.reply.parentId, rootId);
    assert.equal(replyJson.reply.sendStatus, 'sent');
    assert.equal(replyJson.reply.fromEmail, 'jessica@dalhoben.com');
    assert.equal(replyJson.reply.toEmail, 'billing-help@millionverifier.com', 'must default to replyTo over fromEmail');
    assert.equal(replyJson.reply.subject, 'Re: Invoice #MV-4421 Question');
    assert.equal(replyJson.reply.attachments.length, 1);
    assert.equal(replyJson.reply.attachments[0].filename, 'billing-info.txt');
    assert.ok(replyJson.reply.rfcMessageId);

    // Verify Cloudflare request headers (RFC 5322 threading, NO List-Unsubscribe)
    assert.equal(srv.cfRequests.length, 1);
    const cfBody = srv.cfRequests[0].body;
    assert.deepEqual(cfBody.to, ['billing-help@millionverifier.com']);
    assert.equal(cfBody.subject, 'Re: Invoice #MV-4421 Question');
    assert.equal(cfBody.headers['In-Reply-To'], '<mv-root-4421@millionverifier.com>');
    assert.equal(cfBody.headers.References, '<mv-root-4421@millionverifier.com>');
    assert.equal(cfBody.headers['List-Unsubscribe'], undefined, 'service replies must not attach marketing List-Unsubscribe');
    assert.equal(cfBody.attachments.length, 1);

    // STRICT ZERO-POLLUTION INVARIANT after outbound reply
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_customers`).get().n, 0, 'service reply must NOT create crm_customers');
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_email_threads`).get().n, 0, 'service reply must NOT create crm_email_threads');
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_email_messages`).get().n, 0, 'service reply must NOT create crm_email_messages');
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_todos`).get().n, 0, 'service reply must NOT create crm_todos');
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_notifications`).get().n, 0, 'service reply must NOT emit bell notifications');

    // List aggregates reply onto root without duplicating rows
    const list1 = await (await fetch(`${srv.base}/api/crm/emails/service`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(list1.items.length, 1);
    assert.equal(list1.items[0].replyCount, 1);
    assert.equal(list1.items[0].hasOutboundReply, true);
    assert.equal(list1.items[0].unread, false);

    // 4. Vendor follow-up from an arbitrary helpdesk relay domain matching our outbound rfcMessageId via In-Reply-To
    const t2 = new Date(Date.now() + 2000).toISOString();
    const followUp = srv.hub.service.ingestInboundEmail({
      fromEmail: 'sam@zendesk-relay.example.net',
      fromName: 'Sam (MV Billing)',
      toEmail: 'jessica@dalhoben.com',
      subject: 'Re: Invoice #MV-4421 Question',
      text: 'Updated! Your revised invoice is now ready.',
      inReplyTo: replyJson.reply.rfcMessageId,
      references: ['<mv-root-4421@millionverifier.com>', replyJson.reply.rfcMessageId],
      messageId: '<mv-followup-4421@zendesk-relay.example.net>',
      occurredAt: t2,
    });
    assert.equal(followUp.ok, true);
    assert.equal(followUp.serviceRouted, true, 'vendor follow-up referencing service reply must route back to service box');
    assert.equal(followUp.parentId, rootId);

    // STRICT ZERO-POLLUTION INVARIANT after vendor follow-up
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_customers`).get().n, 0);
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_email_threads`).get().n, 0);
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_todos`).get().n, 0);
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_notifications`).get().n, 0);

    // Root becomes unread again and aggregates both replies
    const list2 = await (await fetch(`${srv.base}/api/crm/emails/service`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(list2.items.length, 1);
    assert.equal(list2.items[0].replyCount, 2);
    assert.equal(list2.items[0].unread, true);
    assert.equal(list2.counts.unread, 1);

    // Opening detail returns chronological replies [outbound, inbound] and marks root + children read
    const detail = await (await fetch(`${srv.base}/api/crm/emails/service/${encodeURIComponent(rootId)}`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(detail.item.id, rootId);
    assert.equal(detail.item.unread, false);
    assert.equal(detail.replies.length, 2);
    assert.equal(detail.replies[0].direction, 'outbound');
    assert.equal(detail.replies[1].direction, 'inbound');
    assert.equal(detail.replies[1].fromEmail, 'sam@zendesk-relay.example.net');
    assert.ok(detail.globalPolicy && detail.globalPolicy.defaultPrefix === 'support');

    const list3 = await (await fetch(`${srv.base}/api/crm/emails/service`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(list3.counts.unread, 0);

    // 5. Deleting root cascades and deletes root + all child replies
    const delRes = await (await fetch(`${srv.base}/api/crm/emails/service/${encodeURIComponent(rootId)}`, {
      method: 'DELETE',
      headers: { Cookie: mangoCookie },
    })).json();
    assert.equal(delRes.deleted, true);
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_email_service_messages`).get().n, 0, 'cascade delete must remove root + replies');
  } finally {
    await srv?.close();
    cleanupDir(dir);
  }
});

test('dedicated business@dalhoben.com 3rd slot: matrix CC routing, conversation thread grouping, zero pollution, silent zero-bell & strict s0010/supervisor/admin RBAC', async () => {
  const dir = makeTempDir();
  let srv;
  try {
    srv = await startTestServer(dir);
    await srv.site.auth.createUser({ username: 'admin', password: 'AdminPass123!', name: '主管', role: 'admin', mustChange: false });
    await srv.site.auth.createUser({ username: 'sup', password: 'SupPass123!', name: '监管', role: 'supervisor', mustChange: false });
    await srv.site.auth.createUser({ username: 'tech', password: 'TechPass123!', name: '运维', role: 'tech', mustChange: false });
    await srv.site.auth.createUser({ username: 'mango', password: 'MangoPass123!', name: '芒果', role: 'agent', site: 'mango', mustChange: false });
    await srv.site.auth.createUser({ username: 'lijun', password: 'LijunPass123!', name: '李军', role: 'agent', site: 'lijun', mustChange: false });
    srv.hub.service.setUserBoundStoreIds('mango', ['s0010']);
    srv.hub.service.setUserBoundStoreIds('lijun', ['s0006']);

    const adminCookie = await loginCookie(srv.base, 'admin', 'AdminPass123!');
    const supCookie = await loginCookie(srv.base, 'sup', 'SupPass123!');
    const techCookie = await loginCookie(srv.base, 'tech', 'TechPass123!');
    const mangoCookie = await loginCookie(srv.base, 'mango', 'MangoPass123!');
    const lijunCookie = await loginCookie(srv.base, 'lijun', 'LijunPass123!');

    const t0 = new Date(Date.now() - 180_000).toISOString();
    const t1 = new Date(Date.now() - 120_000).toISOString();
    const t2 = new Date(Date.now() - 60_000).toISOString();
    const t3 = new Date(Date.now() - 30_000).toISOString();
    const t4 = new Date(Date.now() - 10_000).toISOString();

    // 1. Matrix outbound CC #1 (even with SEO/agency pitch words that anti-spam would normally block for customer pool!)
    const m1 = srv.hub.service.ingestInboundEmail({
      fromEmail: 'alice@matrix-alpha.io',
      fromName: 'Alice (Matrix A)',
      toEmail: 'business@dalhoben.com',
      headerTo: 'dr.smith@clinic.com',
      headerCc: 'business@dalhoben.com',
      subject: 'Boost your clinic SEO & partnership offer',
      text: 'Hi Dr. Smith, we help clinics scale with bulk pricing and SEO growth.',
      html: '<p>Hi Dr. Smith, <b>bulk pricing</b> attached.</p>',
      messageId: '<mat-cc-1@matrix-alpha.io>',
      attachments: [{
        filename: 'catalog.pdf',
        contentType: 'application/pdf',
        contentBase64: Buffer.from('%PDF-1.4 sample').toString('base64'),
      }],
      occurredAt: t0,
    });
    assert.equal(m1.ok, true);
    assert.equal(m1.businessRouted, true);
    assert.equal(m1.parentId, '');
    const rootId = m1.businessMessageId;

    // 2. Prospect Reply-All #2 matched via RFC 5322 In-Reply-To -> grouped under rootId
    const m2 = srv.hub.service.ingestInboundEmail({
      fromEmail: 'dr.smith@clinic.com',
      fromName: 'Dr. Smith',
      toEmail: 'business@dalhoben.com',
      headerTo: 'alice@matrix-alpha.io',
      headerCc: 'business@dalhoben.com',
      subject: 'Re: Boost your clinic SEO & partnership offer',
      text: 'Interested! Can you share wholesale tiers for 20+ units?',
      inReplyTo: '<mat-cc-1@matrix-alpha.io>',
      references: '<mat-cc-1@matrix-alpha.io>',
      messageId: '<prospect-reply-2@clinic.com>',
      occurredAt: t1,
    });
    assert.equal(m2.businessRouted, true);
    assert.equal(m2.parentId, rootId);

    // 3. Matrix follow-up #3 WITHOUT In-Reply-To -> grouped via subject_norm + overlapping participant fallback!
    const m3 = srv.hub.service.ingestInboundEmail({
      fromEmail: 'alice@matrix-alpha.io',
      fromName: 'Alice (Matrix A)',
      toEmail: 'business@dalhoben.com',
      headerTo: 'dr.smith@clinic.com',
      headerCc: 'business@dalhoben.com',
      subject: 'Re: Boost your clinic SEO & partnership offer',
      text: 'Sure, here is our 20+ unit wholesale sheet.',
      messageId: '<mat-cc-3@matrix-alpha.io>',
      occurredAt: t2,
    });
    assert.equal(m3.businessRouted, true);
    assert.equal(m3.parentId, rootId);

    // 4. Highest-priority routing checks: beats internal-system-sender skip (billing@dalhoben.com) AND service rules (hello@apollo.io)
    const m4 = srv.hub.service.ingestInboundEmail({
      fromEmail: 'billing@dalhoben.com',
      toEmail: 'business@dalhoben.com',
      headerTo: 'partner@acme.org',
      subject: 'Matrix Billing Copy',
      text: 'Copy from billing@dalhoben.com',
      messageId: '<mat-cc-4@dalhoben.com>',
      occurredAt: t3,
    });
    assert.equal(m4.businessRouted, true, 'must bypass internal_system_sender ignore when addressed to business@dalhoben.com');

    const m5 = srv.hub.service.ingestInboundEmail({
      fromEmail: 'hello@apollo.io',
      toEmail: 'business@dalhoben.com',
      headerTo: 'lead@brand.co',
      subject: 'Matrix Apollo Copy',
      text: 'Copy from apollo.io',
      messageId: '<mat-cc-5@apollo.io>',
      occurredAt: t4,
    });
    assert.equal(m5.businessRouted, true, 'must route to business slot instead of service mail box');

    // STRICT ZERO-POLLUTION & ZERO-BELL INVARIANT
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_customers`).get().n, 0, 'zero crm_customers');
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_email_threads`).get().n, 0, 'zero crm_email_threads');
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_email_messages`).get().n, 0, 'zero crm_email_messages');
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_email_service_messages`).get().n, 0, 'zero service mail leakage');
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_email_blocked_log`).get().n, 0, 'zero false spam blocks');
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_todos`).get().n, 0, 'zero crm_todos');
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_notifications`).get().n, 0, 'zero bell notifications');

    // 5. RBAC & Visibility on /api/crm/emails/threads counts + /api/crm/emails/business*
    const mangoThreads = await (await fetch(`${srv.base}/api/crm/emails/threads`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(mangoThreads.counts.canAccessBusinessMailbox, true);
    assert.equal(mangoThreads.counts.businessTotal, 3);
    assert.equal(mangoThreads.counts.businessUnread, 3);

    const lijunThreads = await (await fetch(`${srv.base}/api/crm/emails/threads`, { headers: { Cookie: lijunCookie } })).json();
    assert.equal(lijunThreads.counts.canAccessBusinessMailbox, false);
    assert.equal(lijunThreads.counts.businessTotal, 0);
    assert.equal(lijunThreads.counts.businessUnread, 0);

    // Unauthorized agents & tech get 403
    assert.equal((await fetch(`${srv.base}/api/crm/emails/business`, { headers: { Cookie: lijunCookie } })).status, 403);
    assert.equal((await fetch(`${srv.base}/api/crm/emails/business/${encodeURIComponent(rootId)}`, { headers: { Cookie: lijunCookie } })).status, 403);
    assert.equal((await fetch(`${srv.base}/api/crm/emails/business`, { headers: { Cookie: techCookie } })).status, 403);

    // Read-only: NO reply route exists (404)
    assert.equal((await fetch(`${srv.base}/api/crm/emails/business/${encodeURIComponent(rootId)}/reply`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Should not exist' }),
    })).status, 404);

    // Supervisor can read (200) but cannot delete (403); Admin can read (200)
    const supList = await fetch(`${srv.base}/api/crm/emails/business`, { headers: { Cookie: supCookie } });
    assert.equal(supList.status, 200);
    assert.equal((await supList.json()).items.length, 3);
    assert.equal((await fetch(`${srv.base}/api/crm/emails/business/${encodeURIComponent(rootId)}`, {
      method: 'DELETE',
      headers: { Cookie: supCookie },
    })).status, 403);
    assert.equal((await fetch(`${srv.base}/api/crm/emails/business`, { headers: { Cookie: adminCookie } })).status, 200);

    // 6. Mango list, domain filter, chronological thread detail, read toggle & cascade delete
    const mgList = await (await fetch(`${srv.base}/api/crm/emails/business`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(mgList.mailbox, 'business@dalhoben.com');
    assert.equal(mgList.items.length, 3);
    const rootItem = mgList.items.find((x) => x.id === rootId);
    assert.equal(rootItem.messageCount, 3);
    assert.equal(rootItem.headerTo, 'dr.smith@clinic.com');

    const domFiltered = await (await fetch(`${srv.base}/api/crm/emails/business?senderDomain=matrix-alpha.io`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(domFiltered.items.length, 1);
    assert.equal(domFiltered.items[0].id, rootId);

    const detail = await (await fetch(`${srv.base}/api/crm/emails/business/${encodeURIComponent(rootId)}`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(detail.messages.length, 3);
    assert.equal(detail.messages[0].fromEmail, 'alice@matrix-alpha.io');
    assert.equal(detail.messages[0].attachments.length, 1);
    assert.equal(detail.messages[1].fromEmail, 'dr.smith@clinic.com');
    assert.equal(detail.messages[2].fromEmail, 'alice@matrix-alpha.io');
    assert.equal(detail.item.unread, false);

    const unreadAfterRead = await (await fetch(`${srv.base}/api/crm/emails/business`, { headers: { Cookie: mangoCookie } })).json();
    assert.equal(unreadAfterRead.counts.unread, 2);

    const markBack = await (await fetch(`${srv.base}/api/crm/emails/business/${encodeURIComponent(rootId)}/read`, {
      method: 'POST',
      headers: { Cookie: mangoCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ unread: true }),
    })).json();
    assert.equal(markBack.unread, true);

    const del = await (await fetch(`${srv.base}/api/crm/emails/business/${encodeURIComponent(rootId)}`, {
      method: 'DELETE',
      headers: { Cookie: mangoCookie },
    })).json();
    assert.equal(del.deleted, true);
    // Only m4 and m5 remain (root + its 2 children all cascade deleted)
    assert.equal(srv.hub.db.prepare(`SELECT COUNT(*) AS n FROM crm_email_business_messages`).get().n, 2);
  } finally {
    await srv?.close();
    cleanupDir(dir);
  }
});
