// Tests of the link between a sub-site and its OpenWA. A stand-in answers like OpenWA 0.31.0 did when its
// routes were tried on 2026-11-21 (statuses, bodies, the signature of its deliveries).
// Run with Node 22.13 or newer:  node --test work/wa-replica/openwa-link.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const siteApi = require('./site-api.cjs');
const openwaLink = require('./openwa-link.cjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-scrm-openwa-'));
let clock = Date.parse('2026-11-21T08:00:00Z');
const KEY = 'owa_k1_test-key-0123456789';
const SECRET = 'hook-secret-0123456789abcdef0123456789abcdef';
const HOOK_URL = 'http://host.docker.internal:8141/api/wa/hook';
const PASSWORD = 'correct horse battery';
const QR = 'data:image/png;base64,QUJD';
const settingsFile = path.join(tmp, 'openwa.env');
const logged = [];
for (const level of ['log', 'error']) {
  const original = console[level];
  console[level] = (...args) => { logged.push(args.join(' ')); if (!/^(wa|site) /.test(String(args[0]))) original(...args); };
}

// ---- the stand-in for OpenWA ----
const gw = { sessions: new Map(), hooks: new Map(), sends: [], files: [], reacts: [], pins: [], pinLimit: false, chatOps: [], contactNames: [], labelOps: [], labelUnsupported: false, msgActions: [], blocks: [], labels: new Map(), labelChats: new Map(), groups: new Map(), pinUnsupported: false, calls: [], sendMode: 'ok', replies: new Map(), chats: new Map(), history: new Map(), contacts: new Map(), registered: new Map(), media: new Map(), pictures: new Map() };
const uuid = () => crypto.randomUUID();
const gwSession = name => ({ id: uuid(), name, status: 'created', phone: null, pushName: null, connectedAt: null, lastActive: null, createdAt: new Date(clock).toISOString(), updatedAt: new Date(clock).toISOString(), lastError: null, restriction: null, engineLoaded: false });
const publicHook = ({ secret, ...hook }) => hook;
const gateway = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    const answer = (status, json) => { res.writeHead(status, json === undefined ? {} : { 'Content-Type': 'application/json' }); res.end(json === undefined ? '' : JSON.stringify(json)); };
    const fail = (status, error, message) => answer(status, { message, error, statusCode: status });
    gw.calls.push(`${req.method} ${req.url}`);
    // A profile picture is fetched from the address OpenWA names, without a key: here, the stand-in's own.
    if (req.url.startsWith('/pictures/')) {
      const picture = gw.pictures.get(decodeURIComponent(req.url.slice(10)));
      if (!Buffer.isBuffer(picture)) return fail(404, 'Not Found', 'no picture');
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': picture.length });
      return res.end(picture);
    }
    if (req.headers['x-api-key'] !== KEY) return fail(401, 'Unauthorized', 'API key is required');
    const [, , , sessionId, action, third, fourth, fifth] = req.url.split('?')[0].split('/');
    if (!sessionId) {
      if (req.method === 'GET') return answer(200, [...gw.sessions.values()]);
      if ([...gw.sessions.values()].some(s => s.name === body.name)) return fail(409, 'Conflict', `Session with name '${body.name}' already exists`);
      const session = gwSession(body.name);
      gw.sessions.set(session.id, session);
      gw.hooks.set(session.id, []);
      return answer(201, session);
    }
    const session = gw.sessions.get(sessionId);
    if (!session) return fail(404, 'Not Found', `Session with id '${sessionId}' not found`);
    const started = !['created', 'disconnected', 'failed'].includes(session.status);
    if (!action) {
      if (req.method === 'GET') return answer(200, session);
      gw.sessions.delete(sessionId);
      gw.hooks.delete(sessionId);
      return answer(204);
    }
    if (action === 'start') {
      if (started) return fail(400, 'Bad Request', 'Session is already started');
      Object.assign(session, { status: 'qr_ready', engineLoaded: true, starts: (session.starts || 0) + 1 });
      return answer(200, session);
    }
    if (action === 'stop') {
      if (!started) return fail(400, 'Bad Request', 'Session is not started. Call POST /sessions/:sessionId/start first.');
      Object.assign(session, { status: 'disconnected', engineLoaded: false });
      return answer(200, session);
    }
    // Every start brings a new code: the first one is QR, later ones carry the number of the start.
    if (action === 'qr') return session.status === 'qr_ready' ? answer(200, { qrCode: session.starts > 1 ? QR + session.starts : QR, status: 'qr_ready' }) : fail(400, 'Bad Request', 'Session is not started. Call POST /sessions/:sessionId/start first.');
    if (action === 'logout') {
      if (!started) return fail(400, 'Bad Request', 'Session is not started. Call POST /sessions/:sessionId/start first.');
      Object.assign(session, { status: 'disconnected', phone: null, engineLoaded: false });
      return answer(200, session);
    }
    if (action === 'webhooks') {
      const hooks = gw.hooks.get(sessionId);
      if (req.method === 'GET') return answer(200, hooks.map(publicHook));
      if (req.method === 'DELETE') {
        gw.hooks.set(sessionId, hooks.filter(h => h.id !== third));
        return answer(204);
      }
      const hook = { id: uuid(), sessionId, url: body.url, events: body.events, filters: null, active: true, retryCount: body.retryCount, lastTriggeredAt: null, secret: body.secret };
      hooks.push(hook);
      return answer(201, publicHook(hook));
    }
    // The media of a message: the copy OpenWA stored when the message came in or went out, as an attachment.
    if (action === 'messages' && fifth === 'media') {
      const stored = gw.media.get(decodeURIComponent(fourth));
      if (!stored) return fail(404, 'Not Found', 'No stored media for this message');
      res.writeHead(200, { 'Content-Type': stored.mimetype, 'Content-Disposition': `attachment; filename="${stored.filename}"` });
      return res.end(stored.bytes);
    }
    // What is on the number: its chats, the latest messages of one chat, and the contact behind a privacy id.
    if ((action === 'chats' && !third) || (action === 'messages' && fourth === 'history')) {
      if (session.status !== 'ready') return fail(409, 'Conflict', 'Session is not connected. The WhatsApp client is not ready.');
      if (action === 'chats') return answer(200, gw.chats.get(sessionId) || []);
      const limit = Number(new URL(req.url, 'http://localhost').searchParams.get('limit')) || 50;
      return answer(200, (gw.history.get(decodeURIComponent(third)) || []).slice(-limit));
    }
    // The picture of a chat: its address, null when there is none, a failure for a number WhatsApp does not know.
    if ((action === 'contacts' && fourth === 'profile-picture') || (action === 'groups' && fourth === 'picture')) {
      if (session.status !== 'ready') return fail(409, 'Conflict', 'Session is not connected. The WhatsApp client is not ready.');
      const picture = gw.pictures.get(decodeURIComponent(third));
      if (picture === 'unknown') return fail(503, 'Service Unavailable', 'The engine could not answer');
      return answer(200, { url: Buffer.isBuffer(picture) ? `http://127.0.0.1:${gwPort}/pictures/${third}` : picture || null });
    }
    if (action === 'contacts' && third === 'check' && fourth) {
      if (!started) return fail(400, 'Bad Request', 'Session is not started. Call POST /sessions/:sessionId/start first.');
      if (session.status !== 'ready') return fail(409, 'Conflict', 'Session is not connected. The WhatsApp client is not ready.');
      const num = decodeURIComponent(fourth).replace(/\D/g, '');
      const wid = gw.registered.get(num) ?? null;
      return answer(200, { number: num, exists: wid !== null, whatsappId: wid });
    }
    if (action === 'contacts' && fourth === 'block') {
      if (!started) return fail(400, 'Bad Request', `Session '${sessionId}' is not active`);
      if (session.status !== 'ready') return fail(409, 'Conflict', 'Session is not connected. The WhatsApp client is not ready.');
      gw.blocks.push({ sessionId, method: req.method, contactId: decodeURIComponent(third) });
      return answer(200, { ok: true });
    }
    if (action === 'contacts' && third && !fourth && req.method === 'PUT') {
      if (!started) return fail(400, 'Bad Request', `Session '${sessionId}' is not active`);
      if (session.status !== 'ready') return fail(409, 'Conflict', 'Session is not connected. The WhatsApp client is not ready.');
      gw.contactNames.push({ sessionId, contactId: decodeURIComponent(third), body });
      return answer(200, { success: true, message: 'saved' });
    }
    if (action === 'contacts' && !third) return answer(200, [...gw.contacts.values()]);
    if (action === 'contacts') return gw.contacts.has(decodeURIComponent(third)) ? answer(200, gw.contacts.get(decodeURIComponent(third))) : fail(404, 'Not Found', 'Contact not found');
    if (action === 'groups' && third && !fourth) {
      if (!started) return fail(400, 'Bad Request', `Session '${sessionId}' is not active`);
      if (session.status !== 'ready') return fail(409, 'Conflict', 'Session is not connected. The WhatsApp client is not ready.');
      const g = gw.groups.get(decodeURIComponent(third));
      return g ? answer(200, g) : fail(404, 'Not Found', 'Group not found');
    }
    if (action === 'labels') {
      if (!started) return fail(400, 'Bad Request', `Session '${sessionId}' is not active`);
      if (session.status !== 'ready') return fail(409, 'Conflict', 'Session is not connected. The WhatsApp client is not ready.');
      if (!third) return answer(200, gw.labels.get(sessionId) || []);
      if (third === 'chat' && fourth) {
        if (gw.labelUnsupported) return fail(400, 'Bad Request', 'LT01 chat labels unsupported on non-business account');
        if (req.method === 'POST' && !fifth) {
          gw.labelOps.push({ sessionId, method: 'POST', chatId: decodeURIComponent(fourth), labelId: body?.labelId });
          return answer(200, { success: true });
        }
        if (req.method === 'DELETE' && fifth) {
          gw.labelOps.push({ sessionId, method: 'DELETE', chatId: decodeURIComponent(fourth), labelId: decodeURIComponent(fifth) });
          return answer(200, { success: true });
        }
      }
      if (fourth === 'chats') return answer(200, gw.labelChats.get(`${sessionId}:${decodeURIComponent(third)}`) || []);
    }
    if (action === 'messages' && /^(send-(text|image|video|audio|document|sticker)|reply)$/.test(third) && !fourth) {
      const key = req.headers['idempotency-key'];
      // A text is noted as it is, a file by its route, its fingerprint and what came with it.
      if (third === 'send-text' || third === 'reply') gw.sends.push({ sessionId, key, route: third, body });
      else gw.files.push({ route: third, key, chatId: body.chatId, mimetype: body.mimetype, filename: body.filename, caption: body.caption, ...(body.quotedMessageId !== undefined ? { quotedMessageId: body.quotedMessageId } : {}), sha: crypto.createHash('sha256').update(Buffer.from(body.base64, 'base64')).digest('hex') });
      if (!started) return fail(400, 'Bad Request', `Session '${sessionId}' is not active`);
      if (session.status !== 'ready') return fail(409, 'Conflict', 'Session is not connected. The WhatsApp client is not ready.');
      if (gw.sendMode === 'error') return fail(500, 'Internal Server Error', 'boom');
      if (gw.sendMode === 'unknown') return answer(409, { message: 'outcome unknown', error: 'Conflict', statusCode: 409, code: 'IDEMPOTENCY_OUTCOME_UNKNOWN' });
      if (gw.sendMode === 'reused') return answer(422, { message: 'key reused', error: 'Unprocessable Entity', statusCode: 422, code: 'IDEMPOTENCY_KEY_REUSED' });
      if (gw.sendMode === 'quote-missing') return fail(404, 'Not Found', 'Quoted message not found');
      if (gw.sendMode === 'msg-missing') return fail(404, 'Not Found', `Message ${body.quotedMessageId} not found in chat ${body.chatId}`);
      if (gw.sendMode === 'session-missing') return fail(404, 'Not Found', `Session '${sessionId}' not found`);
      if (!gw.replies.has(key)) gw.replies.set(key, { messageId: `true_${body.chatId}_3EB0${gw.replies.size}`, timestamp: Math.floor(clock / 1000) });
      return answer(201, gw.replies.get(key));
    }
    if (action === 'messages' && ['forward', 'pin', 'unpin', 'star', 'delete', 'edit'].includes(third) && !fourth) {
      if (!started) return fail(400, 'Bad Request', `Session '${sessionId}' is not active`);
      if (session.status !== 'ready') return fail(409, 'Conflict', 'Session is not connected. The WhatsApp client is not ready.');
      if (third === 'pin' && gw.pinUnsupported) return fail(501, 'Not Implemented', 'Message pinning is not supported by this engine');
      gw.msgActions.push({ sessionId, action: third, body });
      return answer(200, { ok: true });
    }
    if (action === 'messages' && third === 'react' && !fourth) {
      if (!started) return fail(400, 'Bad Request', `Session '${sessionId}' is not active`);
      if (session.status !== 'ready') return fail(409, 'Conflict', 'Session is not connected. The WhatsApp client is not ready.');
      gw.reacts.push({ sessionId, body });
      return answer(200, { ok: true });
    }
    if (action === 'chats' && third === 'pin' && !fourth) {
      if (!started) return fail(400, 'Bad Request', `Session '${sessionId}' is not active`);
      if (session.status !== 'ready') return fail(409, 'Conflict', 'Session is not connected. The WhatsApp client is not ready.');
      gw.pins.push({ sessionId, body });
      const ok = !body.pin || !gw.pinLimit;
      return answer(200, { success: ok });
    }
    if (action === 'chats' && ['archive', 'mute', 'read', 'unread', 'delete'].includes(third) && !fourth && req.method === 'POST') {
      if (!started) return fail(400, 'Bad Request', `Session '${sessionId}' is not active`);
      if (session.status !== 'ready') return fail(409, 'Conflict', 'Session is not connected. The WhatsApp client is not ready.');
      gw.chatOps.push({ sessionId, op: third, body });
      return answer(200, { success: true });
    }
    if (action === 'chats' && third && fourth === 'messages' && req.method === 'DELETE') {
      if (!started) return fail(400, 'Bad Request', `Session '${sessionId}' is not active`);
      if (session.status !== 'ready') return fail(409, 'Conflict', 'Session is not connected. The WhatsApp client is not ready.');
      gw.chatOps.push({ sessionId, op: 'clear', chatId: decodeURIComponent(third) });
      return answer(200, { success: true });
    }
    return fail(404, 'Not Found', 'Cannot ' + req.method + ' ' + req.url);
  });
});
const gwSessionOf = account => [...gw.sessions.values()].find(s => s.name === 's1-' + account);

// ---- the stand-in for the speech service (an OpenAI-compatible /audio/transcriptions) ----
const speech = { mode: 'ok', calls: [] };
const speechServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('latin1'), file = /name="file"; filename="([^"]*)"\r\nContent-Type: ([^\r]*)\r\n\r\n/.exec(raw);
    speech.calls.push({ auth: req.headers.authorization, file: file?.[1], bytes: file ? raw.indexOf('\r\n--', file.index + file[0].length) - file.index - file[0].length : -1 });
    if (speech.mode === 'error') { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end('{"error":{"message":"boom"}}'); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    setTimeout(() => res.end(JSON.stringify({ text: speech.mode === 'silent' ? '' : ' Hola, quiero dos cajas. ' })), 30);
  });
});
const voiceFile = path.join(tmp, 'ai.env');

// ---- the sub-site with its link ----
const site = siteApi.create({ dir: path.join(tmp, 'main'), siteId: 's1', now: () => clock });
// The link under test catches up only when a test asks for it or a number comes online, and without pauses.
const link = openwaLink.create({ dir: path.join(tmp, 'main'), siteId: 's1', site, now: () => clock, sync: { every: 0, pause: 0, delay: 20 } });
const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  return pathname.startsWith('/api/wa/') ? link.handle(req, res, pathname) : site.handle(req, res, pathname);
});
let port, gwPort, lin, deliveries = 0;

const call = (pathname, { method = 'GET', body, cookie, headers = {}, base = `http://127.0.0.1:${port}` } = {}) =>
  fetch(base + pathname, { method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) })
    .then(async response => ({ status: response.status, raw: await response.text() }))
    .then(result => ({ ...result, json: JSON.parse(result.raw) }));
const cookieOf = response => response.setCookie.split(';')[0];
async function member(username, role, siteId, own = true) {
  const { password } = await site.auth.createUser({ username, role, name: username + ' name', site: siteId });
  const first = await fetch(`http://127.0.0.1:${port}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) });
  const cookie = cookieOf({ setCookie: first.headers.get('set-cookie') });
  if (own) assert.equal((await call('/api/auth/password', { method: 'POST', cookie, body: { current: password, next: PASSWORD } })).status, 200);
  return cookie;
}
function useSettings(values) {
  if (!values) return void delete process.env.WA_SCRM_OPENWA_ENV;
  fs.writeFileSync(settingsFile, Object.entries(values).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  process.env.WA_SCRM_OPENWA_ENV = settingsFile;
}
const good = () => ({ OPENWA_BASE_URL: `http://127.0.0.1:${gwPort}/`, OPENWA_API_KEY: KEY, OPENWA_HOOK_URL: HOOK_URL, OPENWA_HOOK_SECRET: SECRET });
// What OpenWA posts to the hook: the body it signs, and its headers.
function deliver(sessionId, event, data, { key = `${event}_${++deliveries}`, secret = SECRET, signature, raw, headers = {} } = {}) {
  const body = raw ?? JSON.stringify({ event, timestamp: new Date(clock).toISOString(), sessionId, idempotencyKey: key, deliveryId: 'dlv_' + key, data });
  const header = signature === undefined ? 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex') : signature;
  return call('/api/wa/hook', { method: 'POST', body, headers: { ...(header ? { 'X-OpenWA-Signature': header } : {}), 'X-OpenWA-Event': event, 'User-Agent': 'OpenWA-Webhook/1.0.0', ...headers } });
}
const post = (pathname, body, cookie = lin) => call(pathname, { method: 'POST', cookie, body });
const feed = (client, after = 0, extra = '') => call(`/api/wa/events?after=${after}&client=${client}${extra}`, { cookie: lin });

test.before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(); }));
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', () => { gwPort = gateway.address().port; resolve(); }));
  lin = await member('lin', 'agent', 's1');
});
test.after(() => {
  server.close(); server.closeAllConnections();
  gateway.close(); gateway.closeAllConnections();
  speechServer.close(); speechServer.closeAllConnections();
  link.close(); site.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('without settings the link says so; every route but the hook needs the sub-site\'s employee', async () => {
  useSettings(null);
  assert.deepEqual((await call('/api/wa/status', { cookie: lin })).json, { configured: false, reason: 'no-settings-file', engine: { healthy: true, durableMedia: true, avatarVault: true, outboxQueued: 0, outboxFailed: 0 } });
  assert.deepEqual([(await post('/api/wa/link', { account: 'a1' })).status, (await post('/api/wa/link', { account: 'a1' })).json], [503, { error: 'not-configured' }]);
  assert.deepEqual((await deliver('x', 'session.status', {})).json, { error: 'not-configured' });
  for (const [values, reason] of [[{ ...good(), OPENWA_BASE_URL: 'localhost:2785' }, 'missing-address'], [{ ...good(), OPENWA_API_KEY: '' }, 'missing-key'], [{ ...good(), OPENWA_HOOK_URL: '' }, 'missing-hook-address'], [{ ...good(), OPENWA_HOOK_SECRET: 'too-short' }, 'missing-hook-secret']]) {
    useSettings(values);
    assert.deepEqual(openwaLink.loadConfig(), { configured: false, reason });
  }
  useSettings(good());
  assert.deepEqual(openwaLink.loadConfig(), { configured: true, baseUrl: `http://127.0.0.1:${gwPort}`, key: KEY, hookUrl: HOOK_URL, hookSecret: SECRET });
  assert.deepEqual([(await call('/api/wa/status')).status, (await call('/api/wa/status')).json], [401, { error: 'not-signed-in' }]);
  assert.equal((await call('/api/wa/events?after=0&client=client-0001')).status, 401);
  const other = await member('eve', 'agent', 'elsewhere');
  assert.deepEqual([(await call('/api/wa/status', { cookie: other })).status, (await post('/api/wa/link', { account: 'a1' }, other)).status], [403, 403]);
  const boss = await member('boss', 'supervisor', null);
  assert.deepEqual((await call('/api/wa/status', { cookie: boss })).json, { configured: true, reachable: true, engine: { healthy: true, durableMedia: true, avatarVault: true, outboxQueued: 0, outboxFailed: 0 }, accounts: [] }, 'a supervisor reads the status');
  for (const [pathname, body] of [['/api/wa/link', { account: 'a1' }], ['/api/wa/link/stop', { account: 'a1' }], ['/api/wa/unlink', { account: 'a1' }], ['/api/wa/send', { account: 'a1', to: '15550001111@c.us', text: 'x', requestId: 'req-00000000' }], ['/api/wa/claim', { client: 'client-0001' }]]) {
    assert.deepEqual((await post(pathname, body, boss)).json, { error: 'read-only' }, pathname);
  }
  assert.deepEqual((await call('/api/wa/events?after=0&client=client-0001', { cookie: boss })).json, { error: 'read-only' });
  const fresh = await member('newbie', 'agent', 's1', false);
  assert.deepEqual((await call('/api/wa/status', { cookie: fresh })).json, { error: 'password-change-required' });
  assert.deepEqual((await call('/api/wa/link', { method: 'POST', cookie: lin, body: { account: 'a1' }, headers: { 'Sec-Fetch-Site': 'cross-site' } })).json, { error: 'forbidden' }, 'not from a page of another site');
  assert.deepEqual([(await call('/api/wa/nothing', { cookie: lin })).status, (await call('/api/wa/send', { cookie: lin })).status], [404, 405]);
  assert.equal(gw.sessions.size, 0, 'nothing was created at OpenWA');
});

test('linking a number creates its session and webhook at OpenWA once, starts it and returns the QR code', async () => {
  const first = await post('/api/wa/link', { account: 'a1' });
  assert.deepEqual([first.status, first.json], [200, { account: 'a1', state: 'scan', phone: '', name: '', error: '', restricted: false, qr: QR }]);
  const session = gwSessionOf('a1');
  assert.deepEqual([gw.sessions.size, session.status], [1, 'qr_ready']);
  const [hook] = gw.hooks.get(session.id);
  assert.deepEqual([gw.hooks.get(session.id).length, hook.url, hook.events, hook.secret, hook.retryCount], [1, HOOK_URL, openwaLink.EVENTS, SECRET, 5]);
  assert(!hook.events.includes('session.qr') && !hook.events.includes('*'), 'QR codes are asked for, not pushed');
  const again = await post('/api/wa/link', { account: 'a1' });
  assert.deepEqual([again.json.state, gw.sessions.size, gw.hooks.get(session.id).length], ['scan', 1, 1], 'nothing is created twice');
  assert.deepEqual((await call('/api/wa/link?account=a1', { cookie: lin })).json, first.json);
  assert.deepEqual([(await call('/api/wa/link?account=zz', { cookie: lin })).status, (await call('/api/wa/link?account=zz', { cookie: lin })).json], [404, { error: 'unknown-account' }]);
  for (const account of ['', 'a-1', 'x'.repeat(25), 7]) assert.equal((await post('/api/wa/link', { account })).status, 400, String(account));
  assert.equal((await call('/api/wa/link', { method: 'POST', cookie: lin, body: 'account=a1', headers: { 'Content-Type': 'text/plain' } })).status, 400);
  Object.assign(session, { status: 'ready', phone: '15550009999', pushName: 'Lin Shop' });
  assert.deepEqual((await call('/api/wa/link?account=a1', { cookie: lin })).json, { account: 'a1', state: 'online', phone: '15550009999', name: 'Lin Shop', error: '', restricted: false }, 'no QR code once the number is linked');
  const linked = await post('/api/wa/link', { account: 'a1' });
  assert.deepEqual([linked.json.state, gw.calls.filter(c => c.endsWith('/start')).length], ['online', 1], 'a running session is not started again');
  assert.deepEqual((await call('/api/wa/status', { cookie: lin })).json, { configured: true, reachable: true, engine: { healthy: true, durableMedia: true, avatarVault: true, outboxQueued: 0, outboxFailed: 0 }, accounts: [{ account: 'a1', state: 'online', phone: '15550009999', name: 'Lin Shop', error: '', restricted: false }] });
  Object.assign(session, { status: 'action_required', lastError: 'Passkey step', restriction: { kind: 'temporary' } });
  assert.deepEqual((await call('/api/wa/link?account=a1', { cookie: lin })).json, { account: 'a1', state: 'attention', phone: '15550009999', name: 'Lin Shop', error: 'Passkey step', restricted: true });
  Object.assign(session, { status: 'ready', lastError: null, restriction: null });
});

test('an attempt that stopped half-way is completed; a session removed at OpenWA is made again', async () => {
  const left = gwSession('s1-a2');
  gw.sessions.set(left.id, left);
  gw.hooks.set(left.id, [{ id: 'old-hook', sessionId: left.id, url: HOOK_URL, events: ['*'], secret: 'an older secret', retryCount: 3 }, { id: 'foreign', sessionId: left.id, url: 'https://example.org/hook', events: ['*'], secret: 'x', retryCount: 3 }]);
  const linked = await post('/api/wa/link', { account: 'a2' });
  assert.deepEqual([linked.status, linked.json.state, gw.sessions.size], [200, 'scan', 2], 'the session of that name is taken over');
  assert.deepEqual(gw.hooks.get(left.id).map(h => [h.url, h.secret === SECRET || h.id]), [['https://example.org/hook', 'foreign'], [HOOK_URL, true]], 'the webhook that pointed here is replaced; another one is left alone');
  gw.sessions.delete(left.id);
  gw.hooks.delete(left.id);
  assert.deepEqual((await call('/api/wa/link?account=a2', { cookie: lin })).json, { account: 'a2', state: 'missing', phone: '', name: '', error: '', restricted: false });
  assert.equal((await call('/api/wa/status', { cookie: lin })).json.accounts.find(a => a.account === 'a2').state, 'missing');
  const anew = await post('/api/wa/link', { account: 'a2' });
  assert.deepEqual([anew.json.state, gwSessionOf('a2').id !== left.id, gw.hooks.get(gwSessionOf('a2').id).length], ['scan', true, 1]);
  gwSessionOf('a2').status = 'disconnected';
  assert.deepEqual([(await call('/api/wa/link?account=a2', { cookie: lin })).json.state, (await post('/api/wa/link', { account: 'a2' })).json.state], ['offline', 'scan'], 'a stopped session is started again');
});

test('a fresh QR code on request: a number that waits for the scan is started anew; a linked number is left alone', async () => {
  const first = await post('/api/wa/link', { account: 'a5' });
  assert.deepEqual([first.json.state, first.json.qr], ['scan', QR]);
  const session = gwSessionOf('a5');
  const stops = () => gw.calls.filter(c => c === `POST /api/sessions/${session.id}/stop`).length;
  assert.deepEqual([(await post('/api/wa/link', { account: 'a5' })).json.qr, stops()], [QR, 0], 'without the request the waiting session is left as it is');
  assert.deepEqual([(await post('/api/wa/link', { account: 'a5', fresh: 'yes' })).json.qr, stops()], [QR, 0], 'only the value true asks for a new code');
  const fresh = await post('/api/wa/link', { account: 'a5', fresh: true });
  assert.deepEqual([fresh.status, fresh.json.state, fresh.json.qr, stops(), gwSessionOf('a5').id], [200, 'scan', QR + '2', 1, session.id], 'the same session, stopped once and started again, with a new code');
  assert.deepEqual((await call('/api/wa/link?account=a5', { cookie: lin })).json.qr, QR + '2');
  Object.assign(session, { status: 'ready', phone: '15550005555' });
  assert.deepEqual([(await post('/api/wa/link', { account: 'a5', fresh: true })).json.state, stops()], ['online', 1], 'a linked number is never stopped');
  assert.deepEqual((await post('/api/wa/link/stop', { account: 'a5' })).json, { ok: true, stopped: false }, 'link/stop never stops an online number');
  assert.equal(stops(), 1);
  assert.equal((await post('/api/wa/unlink', { account: 'a5' })).status, 200);
});

test('idle QR sessions are stopped on request and automatically after qrIdleMs, never while online', async () => {
  // Explicit stop from the page (expired QR dialog or closed reconnect dialog).
  const first = await post('/api/wa/link', { account: 'a6' });
  assert.equal(first.json.state, 'scan');
  const s6 = gwSessionOf('a6');
  const stopped = await post('/api/wa/link/stop', { account: 'a6' });
  assert.deepEqual([stopped.status, stopped.json, s6.status], [200, { ok: true, stopped: true }, 'disconnected']);
  assert.deepEqual((await post('/api/wa/link/stop', { account: 'a6' })).json, { ok: true, stopped: false }, 'already stopped is a safe no-op');
  assert.equal((await post('/api/wa/link/stop', { account: 'bad-id' })).status, 400);
  // Clicking 刷新二维码 starts it again cleanly.
  assert.equal((await post('/api/wa/link', { account: 'a6', fresh: true })).json.state, 'scan');
  assert.equal((await post('/api/wa/unlink', { account: 'a6' })).status, 200);

  // Automatic server-side timeout stops an unattended qr_ready session (e.g. closed tab), and GET polling does not extend it.
  const shortDir = path.join(tmp, 'qr-idle');
  const shortSite = siteApi.create({ dir: shortDir, siteId: 's2', now: () => clock });
  const shortLink = openwaLink.create({ dir: shortDir, siteId: 's2', site: shortSite, now: () => clock, sync: { every: 0, pause: 0, delay: 20 }, qrIdleMs: 120 });
  const shortServer = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    return pathname.startsWith('/api/wa/') ? shortLink.handle(req, res, pathname) : shortSite.handle(req, res, pathname);
  });
  let shortPort;
  await new Promise(resolve => shortServer.listen(0, '127.0.0.1', () => { shortPort = shortServer.address().port; resolve(); }));
  try {
    const base = `http://127.0.0.1:${shortPort}`;
    const { password } = await shortSite.auth.createUser({ username: 'bob', role: 'agent', name: 'Bob', site: 's2' });
    const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'bob', password }) });
    const cookie = cookieOf({ setCookie: login.headers.get('set-cookie') });
    assert.equal((await call('/api/auth/password', { method: 'POST', cookie, base, body: { current: password, next: PASSWORD } })).status, 200);

    const linked = await call('/api/wa/link', { method: 'POST', cookie, base, body: { account: 'q1' } });
    assert.equal(linked.json.state, 'scan');
    const sq = [...gw.sessions.values()].find(s => s.name === 's2-q1');
    assert.equal(sq.status, 'qr_ready');
    // Polling GET /api/wa/link halfway through must not push back the timeout.
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal((await call('/api/wa/link?account=q1', { cookie, base })).json.state, 'scan');
    await new Promise(resolve => setTimeout(resolve, 140));
    assert.equal(sq.status, 'disconnected', 'unattended QR session is stopped automatically');

    // Restarting via sweepIdleQr also catches a pre-existing qr_ready session and stops it after qrIdleMs.
    Object.assign(sq, { status: 'qr_ready', engineLoaded: true });
    await shortLink.sweepIdleQr();
    await new Promise(resolve => setTimeout(resolve, 180));
    assert.equal(sq.status, 'disconnected', 'sweepIdleQr arms auto-stop for lingering QR sessions');
  } finally {
    shortServer.close(); shortServer.closeAllConnections();
    shortLink.close(); shortSite.close();
  }
});

test('OpenWA down, or refusing the key: the status says so and nothing is half-done', async () => {
  const dead = await new Promise(resolve => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  useSettings({ ...good(), OPENWA_BASE_URL: `http://127.0.0.1:${dead}` });
  const down = (await call('/api/wa/status', { cookie: lin })).json;
  assert.deepEqual([down.reachable, down.accounts.map(a => a.state)], [false, ['unknown', 'unknown']]);
  assert.deepEqual([(await post('/api/wa/link', { account: 'a3' })).status, (await post('/api/wa/link', { account: 'a3' })).json], [502, { error: 'gateway-unreachable' }]);
  assert.deepEqual((await post('/api/wa/send', { account: 'a1', to: '15550001111@c.us', text: 'x', requestId: 'req-down-0001' })).json, { error: 'gateway-unreachable' });
  useSettings({ ...good(), OPENWA_API_KEY: 'wrong' });
  assert.deepEqual((await call('/api/wa/status', { cookie: lin })).json.reachable, false);
  assert.deepEqual([(await post('/api/wa/link', { account: 'a3' })).status, (await post('/api/wa/link', { account: 'a3' })).json], [502, { error: 'gateway-refused' }]);
  useSettings(good());
  assert.equal(link.store.account('a3'), undefined);
  assert.equal(gwSessionOf('a3'), undefined);
});

test('the hook stores only signed deliveries of the sub-site\'s numbers, once each', async () => {
  const id = gwSessionOf('a1').id;
  const before = link.store.lastEvent();
  const message = { id: 'false_15550001111@c.us_AAA1', from: '15550001111@c.us', to: '15550009999@c.us', chatId: '15550001111@c.us', body: 'Hi there', type: 'image', timestamp: 1795000000, fromMe: false, isGroup: false, kind: 'individual', media: { mimetype: 'image/jpeg', data: 'QUJDREVGRw==', sizeBytes: 7 } };
  assert.deepEqual([(await deliver(id, 'message.received', message, { signature: '' })).status, (await deliver(id, 'message.received', message, { signature: 'sha256=' + '0'.repeat(64) })).json], [401, { error: 'bad-signature' }]);
  assert.equal((await deliver(id, 'message.received', message, { secret: 'an older secret' })).status, 401);
  assert.equal((await deliver(id, 'message.received', message, { signature: 'sha256=short' })).status, 401);
  assert.equal(link.store.lastEvent(), before, 'nothing unsigned is stored');
  assert.deepEqual((await deliver(id, 'message.received', null, { raw: 'not json' })).json, { error: 'invalid-request' });
  assert.deepEqual((await deliver(id, 'message.received', null, { raw: JSON.stringify({ event: 'message.received', sessionId: id }) })).json, { error: 'invalid-request' });
  assert.deepEqual((await deliver(uuid(), 'message.received', message)).json, { ok: true, stored: false }, 'a session that is not ours is acknowledged and dropped');
  assert.deepEqual((await deliver(id, 'session.qr', { sessionId: id, qr: QR })).json, { ok: true, stored: false }, 'an event that is not used is dropped');
  const stored = await deliver(id, 'message.received', message, { key: 'msg_once', headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.deepEqual([stored.status, stored.json], [200, { ok: true, stored: true }], 'no cookie is needed');
  assert.deepEqual((await deliver(id, 'message.received', message, { key: 'msg_once' })).json, { ok: true, stored: false }, 'a repeated delivery is acknowledged, not stored again');
  const rows = link.store.eventsAfter(before, 10);
  assert.deepEqual(rows.map(r => [r.account, r.name, r.at]), [['a1', 'message.received', new Date(clock).toISOString()]]);
  assert.deepEqual(JSON.parse(rows[0].body).media, { mimetype: 'image/jpeg', sizeBytes: 7 }, 'the bytes of a picture are not kept');
  assert.equal((await call('/api/wa/hook', { cookie: lin })).status, 405);
  assert.equal((await deliver(id, 'message.received', null, { raw: 'x'.repeat(4 * 1024 * 1024 + 1) })).status, 413);
});

test('the feed gives the deliveries in this project\'s own form, in order', async () => {
  const id = gwSessionOf('a1').id;
  const start = link.store.lastEvent();
  const send = (event, data) => deliver(id, event, data).then(r => assert.deepEqual(r.json, { ok: true, stored: true }));
  await send('message.received', { id: 'false_22334455667788@lid_B1', from: '22334455667788@lid', to: '15550009999@c.us', chatId: '22334455667788@lid', body: 'Hola', type: 'text', timestamp: 1795000100, fromMe: false, isGroup: false, kind: 'individual', isLidSender: true, senderPhone: '34600111222', contact: { pushName: 'Ana' } });
  await send('message.received', { id: 'false_15550001111@c.us_B2', from: '15550001111@c.us', to: '15550009999@c.us', chatId: '15550001111@c.us', body: '', type: 'voice', timestamp: 1795000101, fromMe: false, isGroup: false, kind: 'individual', contact: { name: 'Bo Saved', pushName: 'Bo' }, media: { mimetype: 'audio/ogg; codecs=opus', omitted: true, sizeBytes: 4321 } });
  await send('message.sent', { id: 'true_15550001111@c.us_B3', from: '15550009999@c.us', to: '15550001111@c.us', chatId: '15550001111@c.us', body: 'On my way', type: 'text', timestamp: 1795000102, fromMe: true, isGroup: false, kind: 'individual', contact: { pushName: 'Lin Shop' } });
  await send('message.received', { id: 'false_1203630@g.us_B4', from: '1203630@g.us', to: '15550009999@c.us', chatId: '1203630@g.us', body: 'group talk', type: 'text', timestamp: 1795000103, fromMe: false, isGroup: true, kind: 'group', author: '15550001111@c.us', contact: { pushName: 'Leo' } });
  await send('message.ack', { id: 'true_15550001111@c.us_B3', messageId: 'true_15550001111@c.us_B3', status: 'read', ack: 3, chatId: '15550001111@c.us' });
  await send('message.ack', { id: 'x', messageId: 'x', status: 'pending', ack: 0 });
  await send('message.revoked', { id: 'false_15550001111@c.us_B9', revokedId: 'false_15550001111@c.us_B2', chatId: '15550001111@c.us', from: '15550001111@c.us', to: '15550009999@c.us', type: 'revoked', body: '', timestamp: 1795000104 });
  await send('message.edited', { messageId: 'false_22334455667788@lid_B1', chatId: '22334455667788@lid', body: 'Hola!', senderId: '22334455667788@lid', fromMe: false, isGroup: false, type: 'text' });
  await send('session.status', { sessionId: id, status: 'authenticating' });
  await send('session.authenticated', { sessionId: id, phone: '15550009999', pushName: 'Lin Shop' });
  await send('session.disconnected', { sessionId: id, reason: 'LOGOUT' });
  await send('session.restriction', { sessionId: id, active: true, kind: 'temporary', code: 'TEMP_BAN', expiresAt: null });
  await send('message.received', { id: 'status_B5', from: 'status@broadcast', to: '15550009999@c.us', chatId: 'status@broadcast', body: 'a status', type: 'text', timestamp: 1795000105, fromMe: false, isGroup: false, kind: 'status', isStatusBroadcast: true });
  await send('message.edited', { messageId: 'false_15550001111@c.us_B2', chatId: '15550001111@c.us', body: '', senderId: '15550001111@c.us', fromMe: false, isGroup: false, type: 'image', hasMedia: true });
  const claimed = await post('/api/wa/claim', { client: 'client-feed-1' });
  assert.deepEqual(claimed.json, { ok: true, last: start + 14 });
  const read = await feed('client-feed-1', start);
  const at = seconds => seconds * 1000;
  assert.deepEqual(read.json, { last: start + 14, events: [
    { seq: start + 1, account: 'a1', kind: 'message', id: 'false_22334455667788@lid_B1', chat: '22334455667788@lid', fromMe: false, type: 'text', text: 'Hola', at: at(1795000100), name: 'Ana', phone: '34600111222', media: null },
    { seq: start + 2, account: 'a1', kind: 'message', id: 'false_15550001111@c.us_B2', chat: '15550001111@c.us', fromMe: false, type: 'voice', text: '', at: at(1795000101), name: 'Bo Saved', phone: '15550001111', media: { mime: 'audio/ogg; codecs=opus', name: '', size: 4321 } },
    { seq: start + 3, account: 'a1', kind: 'message', id: 'true_15550001111@c.us_B3', chat: '15550001111@c.us', fromMe: true, type: 'text', text: 'On my way', at: at(1795000102), name: '', phone: '15550001111', media: null },
    { seq: start + 4, account: 'a1', kind: 'message', id: 'false_1203630@g.us_B4', chat: '1203630@g.us', fromMe: false, type: 'text', text: 'group talk', at: at(1795000103), name: '', phone: '', media: null, isGroup: true, senderName: 'Leo', senderPhone: '15550001111', author: '15550001111@c.us' },
    { seq: start + 5, account: 'a1', kind: 'receipt', id: 'true_15550001111@c.us_B3', status: 'read' },
    { seq: start + 7, account: 'a1', kind: 'revoked', id: 'false_15550001111@c.us_B2', chat: '15550001111@c.us' },
    { seq: start + 8, account: 'a1', kind: 'edited', id: 'false_22334455667788@lid_B1', chat: '22334455667788@lid', text: 'Hola!' },
    { seq: start + 9, account: 'a1', kind: 'state', state: 'verifying' },
    { seq: start + 10, account: 'a1', kind: 'state', state: 'online', phone: '15550009999', name: 'Lin Shop' },
    { seq: start + 11, account: 'a1', kind: 'state', state: 'offline', reason: 'LOGOUT' },
    { seq: start + 12, account: 'a1', kind: 'restriction', active: true, code: 'TEMP_BAN' },
  ] }, 'group messages carry sender metadata without polluting phone; status, unknown receipts and text-less edits are left out');
  assert.deepEqual((await feed('client-feed-1', start + 14)).json, { events: [], last: start + 14 });
  assert.deepEqual((await feed('client-feed-1', start + 13)).json, { events: [], last: start + 14 });
  assert.deepEqual((await feed('client-feed-1', start + 10)).json.events.map(e => e.seq), [start + 11, start + 12]);
  for (const query of ['after=-1&client=client-feed-1', 'after=1.5&client=client-feed-1', 'after=0&client=short', 'after=0&client=client-feed-1&wait=abc']) assert.equal((await call('/api/wa/events?' + query, { cookie: lin })).status, 400, query);
  assert.equal((await post('/api/wa/claim', { client: 'no' })).status, 400);
});

test('a receipt that came before its message: the message of the number says the best one; a receipt after the message, or about a customer\'s message, changes nothing', async () => {
  const id = gwSessionOf('a1').id, start = link.store.lastEvent(), chat = '15550001111@c.us';
  const send = (event, data) => deliver(id, event, data).then(r => assert.deepEqual(r.json, { ok: true, stored: true }));
  const own = (name, at) => ({ id: `true_${chat}_${name}`, from: '15550009999@c.us', to: chat, chatId: chat, body: 'text ' + name, type: 'text', timestamp: at, fromMe: true, isGroup: false, kind: 'individual' });
  const ack = (name, status) => send('message.ack', { id: `true_${chat}_${name}`, messageId: `true_${chat}_${name}`, status, ack: 0, chatId: chat });
  // E1: delivered and read before the message. E2: only "sent" before it. E3: its receipt comes after it.
  // E4: a customer's message whose id had a receipt. E5: played, then read (the lesser one later) before the message.
  await ack('E1', 'delivered');
  await ack('E1', 'read');
  await ack('E2', 'sent');
  await ack('E4', 'read');
  await ack('E5', 'played');
  await ack('E5', 'read');
  await send('message.sent', own('E1', 1795000201));
  await send('message.sent', own('E2', 1795000202));
  await send('message.sent', own('E3', 1795000203));
  await ack('E3', 'delivered');
  await send('message.received', { ...own('E4', 1795000204), from: chat, to: '15550009999@c.us', fromMe: false, senderPhone: '15550001111' });
  await send('message.sent', own('E5', 1795000205));
  await post('/api/wa/claim', { client: 'client-feed-2' });
  const events = (await feed('client-feed-2', start)).json.events;
  assert.deepEqual(events.filter(e => e.kind === 'message').map(e => [e.id.slice(-2), e.fromMe, e.status]), [['E1', true, 'read'], ['E2', true, undefined], ['E3', true, undefined], ['E4', false, undefined], ['E5', true, 'played']]);
  assert.deepEqual(events.filter(e => e.kind === 'receipt').map(e => [e.id.slice(-2), e.status]), [['E1', 'delivered'], ['E1', 'read'], ['E2', 'sent'], ['E4', 'read'], ['E5', 'played'], ['E5', 'read'], ['E3', 'delivered']], 'the receipts themselves are delivered as before');
  assert.equal(Object.hasOwn(events.find(e => e.kind === 'message' && e.id.endsWith('E2')), 'status'), false, 'a message without such a receipt says nothing');
  // a page that reads on from a later position: what came before that position still counts
  const later = (await feed('client-feed-2', start + 6)).json.events;
  assert.deepEqual(later.filter(e => e.kind === 'message').map(e => [e.id.slice(-2), e.status]), [['E1', 'read'], ['E2', undefined], ['E3', undefined], ['E4', undefined], ['E5', 'played']]);
});

test('multiple devices read the feed concurrently without kicking each other; explicit exclusive claim still takes over', async () => {
  const id = gwSessionOf('a1').id;
  const last = (await post('/api/wa/claim', { client: 'client-page-A' })).json.last;
  assert.equal((await feed('client-page-A', last)).status, 200);
  // Second device (e.g., phone alongside desktop) claims cooperatively: neither is kicked off.
  assert.equal((await post('/api/wa/claim', { client: 'client-page-B' })).status, 200);
  assert.equal((await feed('client-page-A', last)).status, 200);
  assert.equal((await feed('client-page-B', last)).status, 200);
  // Both devices long-poll simultaneously and both wake immediately when a new event arrives.
  const beganFanout = Date.now();
  const waitA = feed('client-page-A', last, '&wait=20');
  const waitB = feed('client-page-B', last, '&wait=20');
  await new Promise(resolve => setTimeout(resolve, 150));
  await deliver(id, 'session.status', { sessionId: id, status: 'ready' });
  const [resA, resB] = await Promise.all([waitA, waitB]);
  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  assert.deepEqual(resA.json, resB.json, 'both devices receive the identical live event');
  assert.equal(resA.json.events.length, 1);
  assert(Date.now() - beganFanout < 5000, 'both waiting devices wake up immediately');
  // Explicit exclusive claim still supports takeover when requested.
  const nextLast = resA.json.last;
  const beganExcl = Date.now();
  const waitingB = feed('client-page-B', nextLast, '&wait=20');
  await new Promise(resolve => setTimeout(resolve, 150));
  await post('/api/wa/claim', { client: 'client-page-A', exclusive: true });
  assert.deepEqual((await waitingB).json, { error: 'taken-over' });
  assert.deepEqual([(await feed('client-page-B', nextLast)).status, (await feed('client-page-B', nextLast)).json], [409, { error: 'taken-over' }]);
  assert.equal((await feed('client-page-A', nextLast)).status, 200);
  assert(Date.now() - beganExcl < 5000, 'the waiting page is told at once on exclusive takeover');
  // Returning to cooperative mode lets both devices coexist again.
  assert.equal((await post('/api/wa/claim', { client: 'client-page-B' })).status, 200);
  assert.equal((await feed('client-page-A', nextLast)).status, 200);
  assert.equal((await feed('client-page-B', nextLast)).status, 200);
});

test('a waiting read answers as soon as a delivery arrives, and with nothing when the time is up', async () => {
  const id = gwSessionOf('a1').id;
  const last = (await post('/api/wa/claim', { client: 'client-wait-1' })).json.last;
  let began = Date.now();
  const waiting = feed('client-wait-1', last, '&wait=20');
  await new Promise(resolve => setTimeout(resolve, 150));
  await deliver(id, 'session.status', { sessionId: id, status: 'ready' });
  assert.deepEqual((await waiting).json, { last: last + 1, events: [{ seq: last + 1, account: 'a1', kind: 'state', state: 'online' }] });
  assert(Date.now() - began < 5000);
  began = Date.now();
  assert.deepEqual((await feed('client-wait-1', last + 1, '&wait=1')).json, { events: [], last: last + 1 });
  assert(Date.now() - began >= 900 && Date.now() - began < 5000);
});

test('sending: one message per request, however often the request is repeated', async () => {
  gwSessionOf('a1').status = 'ready';
  gw.sends.length = 0;
  const request = { account: 'a1', to: '15550001111@c.us', text: 'hello', requestId: 'req-00000001' };
  const sent = await post('/api/wa/send', request);
  assert.deepEqual([sent.status, sent.json], [200, { messageId: 'true_15550001111@c.us_3EB00', timestamp: clock }]);
  assert.deepEqual(gw.sends, [{ sessionId: gwSessionOf('a1').id, key: 's1-req-00000001', route: 'send-text', body: { chatId: '15550001111@c.us', text: 'hello' } }]);
  assert.deepEqual((await post('/api/wa/send', request)).json, sent.json);
  assert.equal(gw.sends.length, 1, 'the repeated request does not reach OpenWA');
  assert.deepEqual([(await post('/api/wa/send', { ...request, text: 'other' })).status, (await post('/api/wa/send', { ...request, text: 'other' })).json], [409, { error: 'request-conflict' }]);
  assert.deepEqual((await post('/api/wa/send', { ...request, to: '22334455667788@lid', requestId: 'req-00000002' })).status, 200, 'a privacy id is a valid chat');
  assert.deepEqual((await post('/api/wa/send', { ...request, to: '1203630@g.us', requestId: 'req-00000003' })).status, 200, 'a WhatsApp group is a valid chat');
  assert.deepEqual((await post('/api/wa/send', { ...request, to: '15550001111-1600000000@g.us', requestId: 'req-00000004' })).status, 200, 'a legacy hyphenated group id is a valid chat');
  assert.equal((await post('/api/wa/contact/block', { account: 'a1', chat: '1203630@g.us', block: true })).status, 400, 'groups cannot be blocked like 1:1 contacts');
  for (const [change, status] of [[{ to: 'status@broadcast' }, 400], [{ to: '120363@newsletter' }, 400], [{ to: '15550001111' }, 400], [{ text: '   ' }, 400], [{ text: 7 }, 400], [{ requestId: 'short' }, 400], [{ text: 'x'.repeat(4097) }, 413], [{ account: 'zz' }, 404]]) {
    assert.equal((await post('/api/wa/send', { ...request, requestId: 'req-invalid-1', ...change })).status, status, JSON.stringify(change).slice(0, 40));
  }
  assert.equal(gw.sends.length, 4);
});

test('sending while the number is not connected, and answers that leave the outcome open', async () => {
  const session = gwSessionOf('a1');
  gw.sends.length = 0;
  const request = { account: 'a1', to: '15550001111@c.us', text: 'later', requestId: 'req-00000010' };
  session.status = 'qr_ready';
  assert.deepEqual([(await post('/api/wa/send', request)).status, (await post('/api/wa/send', request)).json], [409, { error: 'not-connected' }]);
  session.status = 'ready';
  assert.equal((await post('/api/wa/send', request)).status, 200, 'the same request goes out once the number is back');
  assert.deepEqual(gw.sends.map(s => s.key), ['s1-req-00000010', 's1-req-00000010', 's1-req-00000010']);
  const open = { ...request, requestId: 'req-00000011' };
  gw.sendMode = 'error';
  assert.deepEqual([(await post('/api/wa/send', open)).status, (await post('/api/wa/send', open)).json], [409, { error: 'outcome-unknown' }]);
  gw.sendMode = 'unknown';
  assert.deepEqual((await post('/api/wa/send', open)).json, { error: 'outcome-unknown' });
  gw.sendMode = 'reused';
  assert.deepEqual((await post('/api/wa/send', open)).json, { error: 'request-conflict' });
  gw.sendMode = 'ok';
  assert.equal((await post('/api/wa/send', open)).status, 200);
  assert.deepEqual(gw.sends.slice(3).map(s => s.key), Array(5).fill('s1-req-00000011'), 'OpenWA gets the same key every time');
  session.status = 'disconnected';
  assert.deepEqual((await post('/api/wa/send', { ...request, requestId: 'req-00000012' })).json, { error: 'send-refused' });
  session.status = 'ready';
});

test('when a number comes online, its chats with one person and their latest messages are fetched into the feed', async () => {
  await post('/api/wa/link', { account: 'a6' });
  const session = gwSessionOf('a6');
  Object.assign(session, { status: 'ready', phone: '15550006666' });
  const t = 1795100000;
  const message = (chat, n, extra = {}) => ({ id: `${extra.fromMe ? 'true' : 'false'}_${chat}_H${n}`, from: extra.fromMe ? '15550006666@c.us' : chat, to: extra.fromMe ? chat : '15550006666@c.us', chatId: chat, body: 'history ' + n, type: 'text', timestamp: t + n, fromMe: false, isGroup: false, kind: 'individual', ...extra });
  const ana = '111222333444555@lid', bo = '15550007777@c.us';
  gw.chats.set(session.id, [
    { id: ana, name: 'Ana Saved', isGroup: false, kind: 'individual', unreadCount: 2, timestamp: t + 4, lastMessage: 'x', lastMessageType: 'text', archived: false, pinned: false, muted: false },
    { id: bo, name: 'Bo', isGroup: false, kind: 'individual', unreadCount: 0, timestamp: t + 1, lastMessage: 'x', lastMessageType: 'text' },
    { id: '1203630299@g.us', name: 'A group', isGroup: true, kind: 'group', unreadCount: 5, timestamp: t + 9 },
    { id: '0@c.us', name: 'WhatsApp', isGroup: false, kind: 'individual', unreadCount: 0, timestamp: t + 9 },
    { id: '120363@newsletter', name: 'A channel', isGroup: false, kind: 'channel', unreadCount: 0, timestamp: t + 9 },
  ]);
  gw.history.set(ana, [message(ana, 1, { isLidSender: true, contact: { name: 'Ana Saved', pushName: 'Ana' } }), message(ana, 2, { fromMe: true }), message(ana, 3, { type: 'unknown', body: 'x'.repeat(9000) }), message(ana, 4, { type: 'call', body: '', call: { video: false, missed: true } })]);
  gw.history.set(bo, [message(bo, 1, { body: 'y'.repeat(5000), type: 'image', media: { mimetype: 'image/jpeg', data: 'QUJD', sizeBytes: 3 } })]);
  const grp = '1203630299@g.us';
  gw.history.set(grp, [message(grp, 1, { isGroup: true, kind: 'group', author: '15550007777@c.us', contact: { pushName: 'Bo' } })]);
  // Simulate pre-upgrade state: this group message had already arrived via webhook and was recorded in seen_message.
  link.store.markMessage('a6', `false_${grp}_H1`);
  gw.contacts.set(ana, { id: '34600111222@c.us', name: 'Ana Saved', pushName: 'Ana', number: '34600111222', isMyContact: true, isBlocked: false });
  const start = link.store.lastEvent();
  gw.calls.length = 0;
  assert.deepEqual((await deliver(session.id, 'session.authenticated', { sessionId: session.id, phone: '15550006666', pushName: 'Shop Six' })).json, { ok: true, stored: true });
  for (let i = 0; i < 100 && link.store.lastEvent() < start + 9; i++) await new Promise(resolve => setTimeout(resolve, 20));
  await post('/api/wa/claim', { client: 'client-sync-01' });
  const read = (await feed('client-sync-01', start)).json;
  assert.deepEqual(read.events.map(e => e.kind + ':' + (e.history ? 'history' : e.kind === 'chat' ? e.chat : 'live')), ['state:live', 'chat:' + ana, 'message:history', 'message:history', 'message:history', 'chat:' + bo, 'message:history', 'chat:' + grp, 'message:history']);
  assert.deepEqual(read.events[1], { seq: start + 2, account: 'a6', kind: 'chat', chat: ana, name: 'Ana Saved', phone: '34600111222', unread: 2, at: (t + 4) * 1000 }, 'the phone number behind a privacy id comes from the contact');
  assert.deepEqual(read.events[5], { seq: start + 6, account: 'a6', kind: 'chat', chat: bo, name: 'Bo', phone: '15550007777', unread: 0, at: (t + 1) * 1000 });
  assert.deepEqual(read.events[7], { seq: start + 8, account: 'a6', kind: 'chat', chat: grp, name: 'A group', phone: '', unread: 5, at: (t + 9) * 1000, isGroup: true }, 'group chat syncs with subject name, isGroup: true, and empty phone');
  assert.deepEqual(read.events[8], { seq: start + 9, account: 'a6', kind: 'message', id: `false_${grp}_H1`, chat: grp, fromMe: false, type: 'text', text: 'history 1', at: (t + 1) * 1000, name: '', phone: '', media: null, isGroup: true, senderName: 'Bo', senderPhone: '15550007777', author: '15550007777@c.us', history: true }, 'first-time group import backfills messages even if an earlier pre-upgrade webhook marked seen_message');
  assert.deepEqual(read.events.slice(2, 5).map(e => [e.id, e.fromMe, e.type, e.text, e.at, e.name, e.history]), [
    [`false_${ana}_H1`, false, 'text', 'history 1', (t + 1) * 1000, 'Ana Saved', true],
    [`true_${ana}_H2`, true, 'text', 'history 2', (t + 2) * 1000, '', true],
    [`false_${ana}_H4`, false, 'call', '', (t + 4) * 1000, '', true],
  ], 'oldest first; what WhatsApp shows as a notice of its own is left out');
  assert.deepEqual([read.events[6].text.length, read.events[6].media], [4096, { mime: 'image/jpeg', name: '', size: 3 }], 'a long text is cut and the bytes of a picture are not kept');
  assert.deepEqual(gw.calls, [`GET /api/sessions/${session.id}/chats?limit=1000`, `GET /api/sessions/${session.id}/messages/${encodeURIComponent(ana)}/history?limit=50`, `GET /api/sessions/${session.id}/contacts/${encodeURIComponent(ana)}`, `GET /api/sessions/${session.id}/messages/${encodeURIComponent(bo)}/history?limit=50`, `GET /api/sessions/${session.id}/messages/${encodeURIComponent(grp)}/history?limit=50`], 'direct chats and groups are read without fetching contacts for groups; channels and WhatsApp system chat stay excluded');
  assert(logged.some(line => line === 'wa sync ok account=a6 chats=3 messages=5'));
});

test('catching up again fetches only what is new; what the hook delivered is not fetched; a number that is not connected is left alone', async () => {
  const session = gwSessionOf('a6'), ana = '111222333444555@lid', bo = '15550007777@c.us', cy = '999888777666@lid', t = 1795100000;
  const historyCalls = () => gw.calls.filter(c => c.includes('/history')).length;
  const base = { from: 'x', to: 'y', type: 'text', fromMe: false, isGroup: false, kind: 'individual' };
  gw.calls.length = 0;
  let last = link.store.lastEvent();
  await link.sync('a6');
  assert.deepEqual([historyCalls(), link.store.lastEvent()], [0, last], 'nothing is newer: one look at the list of chats, nothing fetched');
  // a message the hook never delivered
  Object.assign(gw.chats.get(session.id)[0], { timestamp: t + 20, unreadCount: 3 });
  gw.history.get(ana).push({ ...base, id: `false_${ana}_H5`, chatId: ana, body: 'missed by the hook', timestamp: t + 20 });
  await link.sync('a6');
  assert.deepEqual([historyCalls(), link.store.lastEvent()], [1, last + 2], 'the chat with something newer is read once');
  assert.deepEqual(link.store.eventsAfter(last, 5).map(r => r.name), ['sync.chat', 'sync.message'], 'its state, and the one message that was not known');
  last += 2;
  // a webhook does not advance chat.stamp: catch-up verifies history, recovers any earlier missed message, and does not duplicate the webhook message
  assert.equal((await deliver(session.id, 'message.received', { ...base, id: `false_${bo}_L1`, chatId: bo, body: 'live', timestamp: t + 30 })).json.stored, true);
  gw.chats.get(session.id)[1].timestamp = t + 30;
  gw.history.get(bo).push(
    { ...base, id: `false_${bo}_MISSED`, chatId: bo, body: 'dropped before live', timestamp: t + 25 },
    { ...base, id: `false_${bo}_L1`, chatId: bo, body: 'live', timestamp: t + 30 },
  );
  await link.sync('a6');
  assert.deepEqual([historyCalls(), link.store.eventsAfter(last + 1, 9).map(r => r.name)], [2, ['sync.chat', 'sync.message']], 'recovers MISSED without duplicating L1');
  assert.equal(JSON.parse(link.store.eventsAfter(last + 1, 9)[1].body).id, `false_${bo}_MISSED`);
  await link.sync('a6');
  assert.equal(historyCalls(), 2, 'once verified by sync, bo is not fetched again until newer');
  last = link.store.lastEvent();
  // a chat that is new on the number and already got a message through the hook is still read once, recovering earlier history without duplicating L1
  assert.equal((await deliver(session.id, 'message.received', { ...base, id: `false_${cy}_L1`, chatId: cy, body: 'first contact', timestamp: t + 40 })).json.stored, true);
  gw.chats.get(session.id).push({ id: cy, name: 'Cy', isGroup: false, kind: 'individual', unreadCount: 1, timestamp: t + 40 });
  gw.history.set(cy, [{ ...base, id: `false_${cy}_L0`, chatId: cy, body: 'before the link', timestamp: t - 500 }, { ...base, id: `false_${cy}_L1`, chatId: cy, body: 'first contact', timestamp: t + 40 }]);
  await link.sync('a6');
  assert.deepEqual([historyCalls(), link.store.eventsAfter(last + 1, 9).map(r => r.name)], [3, ['sync.chat', 'sync.message']]);
  assert.equal(JSON.parse(link.store.eventsAfter(last + 1, 9)[1].body).id, `false_${cy}_L0`);
  await link.sync('a6');
  assert.equal(historyCalls(), 3, 'and not again');
  // two runs at once are one run; a number that is not connected is left alone; so is a number nobody knows
  gw.chats.get(session.id)[0].timestamp = t + 50;
  await Promise.all([link.sync('a6'), link.sync('a6')]);
  assert.equal(historyCalls(), 4);
  session.status = 'disconnected';
  gw.chats.get(session.id)[0].timestamp = t + 60;
  gw.calls.length = 0;
  await link.sync('a6');
  assert.deepEqual(gw.calls, [`GET /api/sessions/${session.id}/chats?limit=1000`], 'the list is asked for, refused, and nothing else happens');
  await link.sync('zz');
  assert.equal(gw.calls.length, 1);
  session.status = 'ready';
  assert.equal((await post('/api/wa/unlink', { account: 'a6' })).status, 200);
  assert.equal(link.store.chat('a6', ana), undefined, 'unlinking forgets what was known about the number\'s chats');
});

test('the media of a message: the stored copy, or the chat read again for a fetched message; kept after the first time; shown inside the page only when its bytes say what it is', async () => {
  await post('/api/wa/link', { account: 'a7' });
  const session = gwSessionOf('a7'), chat = '15550008888@c.us', lid = '222333444555666@lid';
  Object.assign(session, { status: 'ready', phone: '15550007070' });
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);
  const ogg = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(64, 1)]);
  const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(64, 2)]);
  const page = Buffer.from('<!doctype html><script>alert(1)</script>' + ' '.repeat(40));
  const media = (query, cookie = lin) => fetch(`http://127.0.0.1:${port}/api/wa/media?${query}`, { headers: cookie ? { Cookie: cookie } : {} })
    .then(async r => ({ status: r.status, type: r.headers.get('content-type'), disposition: r.headers.get('content-disposition'), nosniff: r.headers.get('x-content-type-options'), csp: r.headers.get('content-security-policy'), cache: r.headers.get('cache-control'), bytes: Buffer.from(await r.arrayBuffer()) }));
  const q = (c, id, extra = '') => `account=a7&chat=${encodeURIComponent(c)}&id=${encodeURIComponent(id)}${extra}`;
  const storedCalls = () => gw.calls.filter(c => c.endsWith('/media')).length, readCalls = () => gw.calls.filter(c => c.includes('includeMedia=true')).length;
  gw.calls.length = 0;

  // a message that came in while the number was linked: OpenWA has its copy
  gw.media.set(`false_${chat}_M1`, { mimetype: 'image/jpeg', filename: 'photo.jpg', bytes: jpeg });
  const first = await media(q(chat, `false_${chat}_M1`));
  assert.deepEqual([first.status, first.type, first.disposition, first.nosniff, first.csp, first.cache], [200, 'image/jpeg', 'inline', 'nosniff', "sandbox; default-src 'none'", 'private, max-age=31536000, immutable']);
  assert(first.bytes.equals(jpeg));
  assert.deepEqual([storedCalls(), readCalls()], [1, 0]);
  // kept: the second time OpenWA is not asked; as a download it is the same bytes under the file's name
  const again = await media(q(chat, `false_${chat}_M1`, '&download=1'));
  assert.deepEqual([again.status, again.type, again.disposition, storedCalls()], [200, 'application/octet-stream', "attachment; filename*=UTF-8''photo.jpg", 1]);
  assert(again.bytes.equals(jpeg));

  // messages fetched while catching up: OpenWA has no copy; the chat is read once with its media, for all of them
  gw.history.set(lid, [
    { id: `false_${lid}_V1`, chatId: lid, type: 'voice', body: '', timestamp: 1795200001, fromMe: false, media: { mimetype: 'audio/ogg; codecs=opus', data: ogg.toString('base64') } },
    { id: `true_${lid}_D1`, chatId: lid, type: 'document', body: 'the offer', timestamp: 1795200002, fromMe: true, media: { mimetype: 'application/pdf', filename: '报价 2026.pdf', data: pdf.toString('base64') } },
    { id: `false_${lid}_X1`, chatId: lid, type: 'image', body: '', timestamp: 1795200003, fromMe: false, media: { mimetype: 'image/png', filename: 'picture.png', data: page.toString('base64') } },
    { id: `false_${lid}_T1`, chatId: lid, type: 'text', body: 'no media here', timestamp: 1795200004, fromMe: false },
  ]);
  const [voice, doc] = await Promise.all([media(q(lid, `false_${lid}_V1`)), media(q(lid, `true_${lid}_D1`))]);
  assert.deepEqual([voice.status, voice.type, voice.disposition], [200, 'audio/ogg', 'inline']);
  assert(voice.bytes.equals(ogg));
  assert.deepEqual([doc.status, doc.type, doc.disposition], [200, 'application/octet-stream', `attachment; filename*=UTF-8''${encodeURIComponent('报价 2026.pdf')}`], 'a document is a download under its own name');
  assert(doc.bytes.equals(pdf));
  assert.equal(readCalls(), 1, 'two files of one chat asked for at the same time: one read');
  // a file that is not what it is called is never shown inside the page
  const fake = await media(q(lid, `false_${lid}_X1`));
  assert.deepEqual([fake.status, fake.type, fake.disposition, fake.nosniff, readCalls()], [200, 'application/octet-stream', "attachment; filename*=UTF-8''picture.png", 'nosniff', 1]);
  assert(fake.bytes.equals(page));

  // nothing to be had: said so, and OpenWA is not asked again for a while
  const none = await call('/api/wa/media?' + q(lid, `false_${lid}_T1`), { cookie: lin });
  assert.deepEqual([none.status, none.json, readCalls()], [404, { error: 'media-unavailable' }, 2]);
  const calls = gw.calls.length;
  assert.equal((await call('/api/wa/media?' + q(lid, `false_${lid}_T1`), { cookie: lin })).status, 404);
  assert.equal(gw.calls.length, calls, 'not asked again at once');
  clock += 11 * 60 * 1000;
  assert.equal((await call('/api/wa/media?' + q(lid, `false_${lid}_T1`), { cookie: lin })).status, 404);
  assert(gw.calls.length > calls, 'asked again later');

  // who may ask, and for what
  assert.deepEqual((await call('/api/wa/media?' + q(chat, `false_${chat}_M1`))).json, { error: 'not-signed-in' });
  const outsider = await member('ines', 'agent', 'elsewhere'), reader = await member('rita', 'supervisor', null);
  assert.equal((await call('/api/wa/media?' + q(chat, `false_${chat}_M1`), { cookie: outsider })).status, 403);
  assert.equal((await media(q(chat, `false_${chat}_M1`), reader)).status, 200, 'a supervisor may look at media');
  for (const bad of ['account=a7&chat=status%40broadcast&id=x_1', `account=a%2F7&chat=${chat}&id=false_1`, `account=a7&chat=${chat}`, `account=a7&chat=${chat}&id=..%2F..%2Fetc%2Fpasswd`]) {
    assert.deepEqual((await call('/api/wa/media?' + bad, { cookie: lin })).json, { error: 'invalid-request' }, bad);
  }
  assert.deepEqual((await call(`/api/wa/media?account=a9&chat=${chat}&id=false_${chat}_M9`, { cookie: lin })).json, { error: 'unknown-account' });

  // OpenWA out of reach: said so; what was kept is still handed out, also after the number is unlinked
  useSettings({ ...good(), OPENWA_BASE_URL: 'http://127.0.0.1:9/' });
  const down = await call('/api/wa/media?' + q(chat, `false_${chat}_M2`), { cookie: lin });
  assert.deepEqual([down.status, down.json], [502, { error: 'gateway-unreachable' }]);
  assert.equal((await media(q(chat, `false_${chat}_M1`))).status, 200);
  useSettings(good());
  assert.equal((await post('/api/wa/unlink', { account: 'a7' })).status, 200);
  assert.equal((await media(q(lid, `false_${lid}_V1`))).status, 200, 'kept media outlives the link');
  assert.deepEqual((await call('/api/wa/media?' + q(chat, `false_${chat}_M2`), { cookie: lin })).json, { error: 'unknown-account' });

  // the folder of kept files is private
  const folder = path.join(tmp, 'main', 'wa-media-s1'), kept = fs.readdirSync(folder);
  assert.deepEqual([kept.filter(f => f.endsWith('.bin')).length, kept.filter(f => f.endsWith('.json')).length], [4, 4]);
  assert.equal(fs.statSync(folder).mode & 0o077, 0);
  assert(kept.every(f => (fs.statSync(path.join(folder, f)).mode & 0o077) === 0 && /^[0-9a-f]{64}\.(bin|json)$/.test(f)));
});

test('the words of a voice note: the speech service is asked once and the text kept beside the file; only sound is sent; only the employee may ask', async () => {
  const speechPort = await new Promise(resolve => speechServer.listen(0, '127.0.0.1', () => resolve(speechServer.address().port)));
  const aiBefore = process.env.WA_SCRM_AI_ENV;
  await post('/api/wa/link', { account: 'a8' });
  const session = gwSessionOf('a8'), chat = '15550008899@c.us';
  Object.assign(session, { status: 'ready', phone: '15550008080' });
  const ogg = n => Buffer.concat([Buffer.from('OggS'), Buffer.alloc(60 + n, n)]);
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);
  for (const n of [1, 3, 4, 5]) gw.media.set(`false_${chat}_S${n}`, { mimetype: 'audio/ogg; codecs=opus', filename: 'ptt.ogg', bytes: ogg(n) });
  gw.media.set(`false_${chat}_S2`, { mimetype: 'image/jpeg', filename: 'photo.jpg', bytes: jpeg });
  const ask = (n, cookie = lin) => post('/api/wa/transcribe', { account: 'a8', chat, id: `false_${chat}_S${n}` }, cookie);
  try {
    // no speech service in the settings: said so, nothing is sent anywhere
    delete process.env.WA_SCRM_AI_ENV;
    const off = await ask(1);
    assert.deepEqual([off.status, off.json, speech.calls.length], [503, { error: 'not-configured' }, 0]);
    fs.writeFileSync(voiceFile, `VOICE_PROVIDER=other\nVOICE_API_KEY=voice-key-for-the-link-tests\nVOICE_BASE_URL=http://127.0.0.1:${speechPort}/v1\nVOICE_MODEL=test-voice\n`);
    process.env.WA_SCRM_AI_ENV = voiceFile;
    // the voice note goes to the speech service: its bytes, under a name that fits what it is
    const first = await ask(1);
    assert.deepEqual([first.status, first.json], [200, { text: 'Hola, quiero dos cajas.' }]);
    assert.deepEqual(speech.calls, [{ auth: 'Bearer voice-key-for-the-link-tests', file: 'voice.ogg', bytes: ogg(1).length }]);
    // kept: asked again, the same text without a second call — also after the service has gone or a history fallback re-caches chat media
    gw.history.set(chat, [
      { id: `false_${chat}_S1`, chatId: chat, type: 'voice', body: '', timestamp: 1795200100, fromMe: false, media: { mimetype: 'audio/ogg; codecs=opus', filename: 'ptt.ogg', data: ogg(1).toString('base64') } },
      { id: `false_${chat}_S99`, chatId: chat, type: 'image', body: '', timestamp: 1795200101, fromMe: false, media: { mimetype: 'image/jpeg', filename: 'later.jpg', data: jpeg.toString('base64') } },
    ]);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/wa/media?account=a8&chat=${encodeURIComponent(chat)}&id=${encodeURIComponent(`false_${chat}_S99`)}`, { headers: { Cookie: lin } })).status, 200);
    gw.history.delete(chat);
    speech.mode = 'error';
    assert.deepEqual([(await ask(1)).json, speech.calls.length], [{ text: 'Hola, quiero dos cajas.' }, 1]);
    const note = fs.readdirSync(path.join(tmp, 'main', 'wa-media-s1')).filter(name => name.endsWith('.json')).map(name => JSON.parse(fs.readFileSync(path.join(tmp, 'main', 'wa-media-s1', name), 'utf8'))).filter(n => n.transcript);
    assert.deepEqual(note, [{ mime: 'audio/ogg', name: 'ptt.ogg', transcript: 'Hola, quiero dos cajas.' }]);
    // the service fails: said so, nothing kept, and it is asked again the next time
    const failed = await ask(3);
    assert.deepEqual([failed.status, failed.json, speech.calls.length], [502, { error: 'transcription-failed' }, 2]);
    speech.mode = 'ok';
    // two requests for one voice note at the same time: one call
    const both = await Promise.all([ask(3), ask(3)]);
    assert.deepEqual([both.map(r => r.json.text), speech.calls.length], [['Hola, quiero dos cajas.', 'Hola, quiero dos cajas.'], 3]);
    // no speech in it: said so, not kept
    speech.mode = 'silent';
    const silent = await ask(4);
    assert.deepEqual([silent.status, silent.json, speech.calls.length], [422, { error: 'no-speech' }, 4]);
    speech.mode = 'ok';
    assert.deepEqual([(await ask(4)).json, speech.calls.length], [{ text: 'Hola, quiero dos cajas.' }, 5]);
    // a picture is not sent to the speech service; a message without media has nothing to send
    const picture = await ask(2);
    assert.deepEqual([picture.status, picture.json, speech.calls.length], [415, { error: 'not-audio' }, 5]);
    assert.deepEqual((await ask(9)).json, { error: 'media-unavailable' });
    // who may ask, and for what
    assert.deepEqual((await post('/api/wa/transcribe', { account: 'a8', chat, id: `false_${chat}_S5` }, '')).json, { error: 'not-signed-in' });
    assert.deepEqual((await ask(5, await member('rhea', 'supervisor', null))).json, { error: 'read-only' });
    assert.equal((await ask(5, await member('iris', 'agent', 'elsewhere'))).status, 403);
    for (const bad of [{ account: 'a8', chat: 'status@broadcast', id: 'x_1' }, { account: 'a8', chat }, { chat, id: `false_${chat}_S5` }, []]) assert.deepEqual((await post('/api/wa/transcribe', bad)).json, { error: 'invalid-request' }, JSON.stringify(bad));
    assert.equal((await call('/api/wa/transcribe', { cookie: lin })).status, 405);
    assert.equal(speech.calls.length, 5);
    // the log names the number and sizes, never the words
    const lines = logged.filter(line => /^(wa|ai) transcribe/.test(line));
    assert(lines.some(line => /^wa transcribe ok account=a8 bytes=\d+ chars=23$/.test(line)) && lines.some(line => line === 'wa transcribe failed account=a8 error=provider-error') && lines.some(line => /^wa transcribe empty account=a8 /.test(line)), lines.join('\n'));
    assert(!logged.some(line => line.includes('cajas') || line.includes('voice-key-for-the-link-tests')));
    assert.equal((await post('/api/wa/unlink', { account: 'a8' })).status, 200);
  } finally {
    if (aiBefore === undefined) delete process.env.WA_SCRM_AI_ENV; else process.env.WA_SCRM_AI_ENV = aiBefore;
  }
});

test('what kind of media some bytes are is told by how they begin', () => {
  const kind = (head, declared) => openwaLink.mediaKind(Buffer.concat([Buffer.from(head), Buffer.alloc(32)]), declared);
  assert.deepEqual([
    kind([0xff, 0xd8, 0xff, 0xe1]), kind([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), kind('GIF89a'), kind('RIFF\0\0\0\0WEBPVP8 '), kind('RIFF\0\0\0\0WAVEfmt '),
    kind('OggS'), kind('ID3\x04'), kind([0xff, 0xfb, 0x90]), kind([0xff, 0xf1, 0x50]), kind('\0\0\0\x20ftypisom'), kind('\0\0\0\x20ftypisom', 'audio/mp4'), kind('\0\0\0\x20ftypM4A '),
    kind([0x1a, 0x45, 0xdf, 0xa3]), kind([0x1a, 0x45, 0xdf, 0xa3], 'audio/webm'),
  ], ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'audio/wav', 'audio/ogg', 'audio/mpeg', 'audio/mpeg', 'audio/aac', 'video/mp4', 'audio/mp4', 'audio/mp4', 'video/webm', 'audio/webm']);
  for (const other of ['%PDF-1.7', '<!doctype html>', '<svg xmlns="http://www.w3.org/2000/svg">', 'PK\x03\x04', 'MZ\x90\0']) assert.equal(kind(other, 'image/png'), null, other);
  assert.equal(openwaLink.mediaKind(Buffer.from([0xff, 0xd8, 0xff])), null, 'too short to tell');
});

test('what a file is sent as is told by its bytes: a picture, a video or a recording only in a format WhatsApp shows as such, everything else a document', () => {
  const form = (head, declared, tail = '') => openwaLink.sendForm(Buffer.concat([Buffer.from(head), Buffer.alloc(32), Buffer.from(tail)]), declared);
  assert.deepEqual([
    form([0xff, 0xd8, 0xff, 0xe1], 'image/jpeg'), form([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'image/png'), form([0xff, 0xd8, 0xff, 0xe1], 'application/pdf'), form([0xff, 0xd8, 0xff, 0xe1]),
    form('\0\0\0\x20ftypisom', 'video/mp4'), form('\0\0\0\x20ftypmp42', 'video/mp4', 'stsd....avc1'), form('\0\0\0\x20ftypisom', 'application/octet-stream'),
    form('OggS', 'audio/ogg'), form('ID3\x04', 'audio/mpeg'), form('\0\0\0\x20ftypM4A ', 'audio/x-m4a'), form('\0\0\0\x20ftypisom', 'audio/mp4'), form([0xff, 0xf1, 0x50], 'audio/aac'),
  ], [
    { type: 'image', mime: 'image/jpeg' }, { type: 'image', mime: 'image/png' }, { type: 'image', mime: 'image/jpeg' }, { type: 'image', mime: 'image/jpeg' },
    { type: 'video', mime: 'video/mp4' }, { type: 'video', mime: 'video/mp4' }, { type: 'video', mime: 'video/mp4' },
    { type: 'audio', mime: 'audio/ogg' }, { type: 'audio', mime: 'audio/mpeg' }, { type: 'audio', mime: 'audio/mp4' }, { type: 'audio', mime: 'audio/mp4' }, { type: 'audio', mime: 'audio/aac' },
  ]);
  // a document: under the type the browser gave it, or what its bytes say, or as bytes without a type
  assert.deepEqual([
    form('%PDF-1.7', 'application/pdf'), form('PK\x03\x04', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'), form('GIF89a', 'image/gif'), form('RIFF\0\0\0\0WEBPVP8 ', 'image/webp'),
    form('RIFF\0\0\0\0WAVEfmt ', 'audio/wav'), form([0x1a, 0x45, 0xdf, 0xa3], 'video/webm'), form('<!doctype html>', 'image/jpeg'), form('%PDF-1.7'), form('GIF89a'), form('%PDF-1.7', 'not a type'), form('%PDF-1.7', 'a/' + 'b'.repeat(100)),
  ], [
    { type: 'document', mime: 'application/pdf' }, { type: 'document', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }, { type: 'document', mime: 'image/gif' }, { type: 'document', mime: 'image/webp' },
    { type: 'document', mime: 'audio/wav' }, { type: 'document', mime: 'video/webm' }, { type: 'document', mime: 'image/jpeg' }, { type: 'document', mime: 'application/octet-stream' }, { type: 'document', mime: 'image/gif' },
    { type: 'document', mime: 'application/octet-stream' }, { type: 'document', mime: 'application/octet-stream' },
  ]);
  // a video WhatsApp Web could not play goes out as a document: another kind of file in the same wrapping, or pictures in a newer format
  for (const [head, declared, tail] of [['\0\0\0\x20ftypqt  ', 'video/quicktime'], ['\0\0\0\x20ftypheic', 'image/heic'], ['\0\0\0\x20ftyp3gp4', 'video/3gpp'], ['\0\0\0\x20ftypisom', 'video/mp4', 'stsd....hvc1'], ['\0\0\0\x20ftypmp42', 'video/mp4', 'hev1'], ['\0\0\0\x20ftypisom', 'video/mp4', 'av01'], ['\0\0\0\x20ftypiso5', 'video/mp4', 'vp09']]) {
    assert.deepEqual(form(head, declared, tail), { type: 'document', mime: declared }, head.slice(4) + ' ' + (tail || ''));
  }
  assert.deepEqual(openwaLink.sendForm(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg'), { type: 'document', mime: 'image/jpeg' }, 'too short to tell');
});

test('sending a file: its details come first in the request, then the file; it goes out by the route of its kind with its caption; one file per request; what was sent is kept for the page; limits and who may send', async () => {
  gwSessionOf('a1').status = 'ready';
  gw.files.length = 0;
  const to = '15550001111@c.us', sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 7)]);
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(120, 3)]);
  const ogg = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(120, 1)]);
  const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(120, 2)]);
  // The body of a request: one line of JSON with the details, then the file as it is.
  const send = (bytes, details, { content = 'application/octet-stream', cookie = lin, headers = {}, line } = {}) =>
    fetch(`http://127.0.0.1:${port}/api/wa/send-file`, { method: 'POST', headers: { 'Content-Type': content, ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: Buffer.concat([Buffer.from(line ?? JSON.stringify({ account: 'a1', to, ...details }) + '\n'), bytes]) })
      .then(async r => ({ status: r.status, json: await r.json() }));
  // a picture with a caption
  const sent = await send(jpeg, { requestId: 'file-0000001', name: 'photo.jpg', type: 'image/jpeg', caption: '  Here it is  ' });
  assert.deepEqual([sent.status, sent.json.type, sent.json.file, sent.json.timestamp, typeof sent.json.messageId], [200, 'image', 'photo.jpg', Math.floor(clock / 1000) * 1000, 'string']);
  assert.deepEqual(gw.files, [{ route: 'send-image', key: 's1-file-0000001', chatId: to, mimetype: 'image/jpeg', filename: undefined, caption: 'Here it is', sha: sha(jpeg) }]);
  // repeated, it is not sent again; the same request with another file or another caption is a conflict
  assert.deepEqual((await send(jpeg, { requestId: 'file-0000001', name: 'photo.jpg', type: 'image/jpeg', caption: 'Here it is' })).json, sent.json);
  assert.equal(gw.files.length, 1, 'the repeated request does not reach OpenWA');
  assert.deepEqual([(await send(pdf, { requestId: 'file-0000001', name: 'photo.jpg', caption: 'Here it is' })).status, (await send(jpeg, { requestId: 'file-0000001', name: 'photo.jpg', caption: 'Other' })).json], [409, { error: 'request-conflict' }]);
  // what was sent is kept: the page gets it without OpenWA being asked
  gw.calls.length = 0;
  const kept = await fetch(`http://127.0.0.1:${port}/api/wa/media?account=a1&chat=${encodeURIComponent(to)}&id=${encodeURIComponent(sent.json.messageId)}`, { headers: { Cookie: lin } });
  assert.deepEqual([kept.status, kept.headers.get('content-type'), Buffer.from(await kept.arrayBuffer()).equals(jpeg)], [200, 'image/jpeg', true]);
  assert.deepEqual(gw.calls, [], 'the kept file is served without a call to OpenWA');
  // each kind by its route; a document under its own name, cleaned of what cannot be part of one
  gw.files.length = 0;
  for (const [id, bytes, type, name, route, mime, filename] of [
    ['file-0000010', mp4, 'video/mp4', 'clip.mp4', 'send-video', 'video/mp4', undefined],
    ['file-0000011', ogg, 'audio/ogg', 'note.ogg', 'send-audio', 'audio/ogg', undefined],
    ['file-0000012', pdf, 'application/pdf', '报价 2026.pdf', 'send-document', 'application/pdf', '报价 2026.pdf'],
    ['file-0000013', jpeg, 'application/pdf', 'really a picture.pdf', 'send-image', 'image/jpeg', undefined],
    ['file-0000014', pdf, '', '', 'send-document', 'application/octet-stream', 'file'],
    ['file-0000015', pdf, 'application/pdf', 'a/b\\c\u0001d.pdf', 'send-document', 'application/pdf', 'a b c d.pdf'],
    ['file-0000016', pdf, 'application/pdf', 'x'.repeat(300) + '.pdf', 'send-document', 'application/pdf', 'x'.repeat(200)],
  ]) {
    const answer = await send(bytes, { requestId: id, name, type });
    assert.deepEqual([answer.status, answer.json.type, answer.json.file], [200, route.replace('send-', ''), filename === 'file' ? undefined : filename ?? name], id);
    assert.deepEqual(gw.files.at(-1), { route, key: 's1-' + id, chatId: to, mimetype: mime, filename, caption: undefined, sha: sha(bytes) }, id);
  }
  // limits and bad requests: nothing reaches OpenWA
  const before = gw.files.length;
  const sven = await member('sven', 'supervisor', null), olga = await member('olga', 'agent', 'elsewhere');
  for (const [what, bytes, details, options, status, error] of [
    ['an empty file', Buffer.alloc(0), { requestId: 'file-0000020', name: 'a.pdf' }, {}, 400, 'invalid-request'],
    ['details that are not JSON', pdf, {}, { line: 'account=a1\n' }, 400, 'invalid-request'],
    ['details that are a list', pdf, {}, { line: '["a1"]\n' }, 400, 'invalid-request'],
    ['details without their end of line', Buffer.alloc(200, 2), {}, { line: JSON.stringify({ account: 'a1', to, requestId: 'file-0000018' }) }, 400, 'invalid-request'],
    ['details that take more than their room', pdf, { requestId: 'file-0000019', name: 'x'.repeat(17000) }, {}, 400, 'invalid-request'],
    ['details of another kind than text', pdf, { requestId: 'file-0000017', to: 15550001111 }, {}, 400, 'invalid-request'],
    ['a file over the limit', Buffer.alloc(16 * 1024 * 1024 + 1, 1), { requestId: 'file-0000021', name: 'big.bin' }, {}, 413, 'too-long'],
    ['a caption over the limit', pdf, { requestId: 'file-0000022', name: 'a.pdf', caption: 'x'.repeat(1025) }, {}, 400, 'invalid-request'],
    ['a broadcast list', pdf, { requestId: 'file-0000023', name: 'a.pdf', to: 'status@broadcast' }, {}, 400, 'invalid-request'],
    ['a request id that is too short', pdf, { requestId: 'short', name: 'a.pdf' }, {}, 400, 'invalid-request'],
    ['a body announced as a form', pdf, { requestId: 'file-0000024', name: 'a.pdf' }, { content: 'text/plain' }, 400, 'invalid-request'],
    ['a body announced as a picture', jpeg, { requestId: 'file-0000025', name: 'a.jpg' }, { content: 'image/jpeg' }, 400, 'invalid-request'],
    ['an unknown number', pdf, { requestId: 'file-0000026', name: 'a.pdf', account: 'zz' }, {}, 404, 'unknown-account'],
    ['nobody signed in', pdf, { requestId: 'file-0000027', name: 'a.pdf' }, { cookie: '' }, 401, 'not-signed-in'],
    ['a supervisor', pdf, { requestId: 'file-0000028', name: 'a.pdf' }, { cookie: sven }, 403, 'read-only'],
    ['an employee of another sub-site', pdf, { requestId: 'file-0000029', name: 'a.pdf' }, { cookie: olga }, 403, 'forbidden'],
    ['a page of another site', pdf, { requestId: 'file-0000030', name: 'a.pdf' }, { headers: { 'Sec-Fetch-Site': 'cross-site' } }, 403, 'forbidden'],
  ]) {
    const answer = await send(bytes, details, options);
    assert.deepEqual([answer.status, answer.json], [status, { error }], what);
  }
  assert.equal(gw.files.length, before);
  // a file of exactly the largest size goes through
  const largest = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(16 * 1024 * 1024 - 9, 5)]);
  assert.equal((await send(largest, { requestId: 'file-0000040', name: 'large.pdf', type: 'application/pdf' })).status, 200);
  assert.equal(gw.files.at(-1).sha, sha(largest));
  // the number is not connected; an answer that leaves the outcome open; the same request again goes through
  gwSessionOf('a1').status = 'qr_ready';
  assert.deepEqual((await send(pdf, { requestId: 'file-0000050', name: 'a.pdf' })).json, { error: 'not-connected' });
  gwSessionOf('a1').status = 'ready';
  gw.sendMode = 'error';
  assert.deepEqual([(await send(pdf, { requestId: 'file-0000051', name: 'a.pdf' })).status, (await send(pdf, { requestId: 'file-0000051', name: 'a.pdf' })).json], [409, { error: 'outcome-unknown' }]);
  gw.sendMode = 'ok';
  assert.equal((await send(pdf, { requestId: 'file-0000051', name: 'a.pdf' })).status, 200, 'the same request goes through once OpenWA answers');
  assert.deepEqual(gw.files.slice(-3).map(f => f.key), Array(3).fill('s1-file-0000051'), 'OpenWA gets the same key every time');
});

test('the picture of a customer: looked up through OpenWA, fetched once and kept for a day; no picture is kept as that; what cannot be told now is asked again later; only a picture from WhatsApp or the gateway is taken', async () => {
  gwSessionOf('a1').status = 'ready';
  const chat = '15550002222@c.us', lid = '333444555666777@lid', other = '15550003333@c.us';
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500, 9)]), png = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(300, 4)]);
  const avatar = (query, cookie = lin) => fetch(`http://127.0.0.1:${port}/api/wa/avatar?${query}`, { headers: cookie ? { Cookie: cookie } : {} })
    .then(async r => ({ status: r.status, type: r.headers.get('content-type'), cache: r.headers.get('cache-control'), nosniff: r.headers.get('x-content-type-options'), csp: r.headers.get('content-security-policy'), bytes: Buffer.from(await r.arrayBuffer()) }));
  const q = (c, account = 'a1') => `account=${account}&chat=${encodeURIComponent(c)}`;
  const lookups = () => gw.calls.filter(c => c.endsWith('/profile-picture')).length, fetches = () => gw.calls.filter(c => c.startsWith('GET /pictures/')).length;
  const file = (c, ending) => path.join(tmp, 'main', 'wa-media-s1', crypto.createHash('sha256').update(`avatar\na1\n${c}`).digest('hex') + ending);
  gw.calls.length = 0;
  gw.pictures.set(chat, jpeg);
  // looked up, fetched from the address OpenWA names, handed out
  const first = await avatar(q(chat));
  assert.deepEqual([first.status, first.type, first.cache, first.nosniff, first.csp, first.bytes.equals(jpeg)], [200, 'image/jpeg', 'private, max-age=3600', 'nosniff', "sandbox; default-src 'none'", true]);
  assert.deepEqual([lookups(), fetches()], [1, 1]);
  // kept: not asked again within a day, also when the picture has changed meanwhile
  gw.pictures.set(chat, png);
  clock += 23 * 60 * 60 * 1000;
  assert((await avatar(q(chat))).bytes.equals(jpeg));
  assert.deepEqual([lookups(), fetches()], [1, 1]);
  // after a day it is looked up again; several requests at the same time share one lookup
  clock += 2 * 60 * 60 * 1000;
  const next = await Promise.all([avatar(q(chat)), avatar(q(chat)), avatar(q(chat))]);
  assert.deepEqual([next.map(n => n.status), next.map(n => n.type), next.every(n => n.bytes.equals(png)), lookups(), fetches()], [[200, 200, 200], ['image/png', 'image/png', 'image/png'], true, 2, 2]);
  // no picture: "no content" with Cache-Control: no-store so browsers never pin a stale empty avatar
  const none = await avatar(q(lid));
  assert.deepEqual([none.status, none.type, none.cache, none.bytes.length, lookups()], [204, null, 'no-store', 0, 3]);
  assert.deepEqual([(await avatar(q(lid))).status, lookups(), fs.existsSync(file(lid, '.json')), fs.existsSync(file(lid, '.bin'))], [204, 3, true, false]);
  // low-availability pipe rule: once a picture was captured, OpenWA later returning `none` NEVER deletes the cached .bin
  gw.pictures.delete(chat);
  clock += 25 * 60 * 60 * 1000;
  const preserved = await avatar(q(chat));
  assert.deepEqual([preserved.status, preserved.bytes.equals(png), fs.existsSync(file(chat, '.bin')), lookups()], [200, true, true, 4]);
  // what cannot be told now is not kept: asked again after ten minutes, and what was kept before is still handed out
  gw.pictures.set(other, jpeg);
  assert.equal((await avatar(q(other))).status, 200);
  clock += 25 * 60 * 60 * 1000;
  gw.pictures.set(other, 'unknown');
  const before = lookups();
  const stale = await avatar(q(other));
  assert.deepEqual([stale.status, stale.bytes.equals(jpeg), lookups()], [200, true, before + 1], 'the picture from before, while OpenWA cannot answer');
  assert.deepEqual([(await avatar(q(other))).status, lookups()], [200, before + 1], 'not asked again at once');
  gw.pictures.set('15550004444@c.us', 'unknown');
  const unknown = await avatar(q('15550004444@c.us'));
  assert.deepEqual([unknown.status, unknown.cache, fs.existsSync(file('15550004444@c.us', '.json'))], [204, 'no-store', false], 'nothing known and nothing kept');
  clock += 11 * 60 * 1000;
  gw.pictures.set(other, png);
  assert.deepEqual([(await avatar(q(other))).bytes.equals(png), lookups()], [true, before + 3], 'asked again later');
  // the number is not connected: what was kept is handed out, nothing else is asked for
  gwSessionOf('a1').status = 'qr_ready';
  clock += 25 * 60 * 60 * 1000;
  assert.deepEqual([(await avatar(q(other))).status, (await avatar(q('15550005555@c.us'))).status], [200, 204]);
  gwSessionOf('a1').status = 'ready';
  // only a picture from WhatsApp's own servers or from the gateway is fetched, and only a picture is taken
  const taken = fetches();
  gw.pictures.set('15550006666@c.us', `http://127.0.0.1:${port}/api/site/status`);
  gw.pictures.set('15550007777@c.us', 'http://pps.whatsapp.net/v/t61/picture.jpg');
  gw.pictures.set('15550008888@c.us', 'https://whatsapp.net.example.org/picture.jpg');
  gw.pictures.set('15550009990@c.us', Buffer.from('<!doctype html><script>alert(1)</script>' + ' '.repeat(40)));
  gw.pictures.set('15550009991@c.us', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2 * 1024 * 1024, 1)]));
  for (const c of ['15550006666@c.us', '15550007777@c.us', '15550008888@c.us', '15550009990@c.us', '15550009991@c.us']) {
    const answer = await avatar(q(c));
    assert.deepEqual([answer.status, answer.bytes.length, fs.existsSync(file(c, '.bin'))], [204, 0, false], c);
  }
  assert.equal(fetches(), taken + 2, 'only the two addresses at the gateway were fetched');
  // who may ask, and for what
  const nina = await member('nina', 'supervisor', null), omar = await member('omar', 'agent', 'elsewhere');
  assert.deepEqual([(await avatar(q(other), '')).status, (await avatar(q(other), omar)).status, (await avatar(q(other), nina)).status], [401, 403, 200]);
  for (const bad of ['account=a1&chat=status%40broadcast', 'account=a%2F1&chat=' + encodeURIComponent(chat), 'account=a1', 'account=a1&chat=..%2F..%2Fetc%2Fpasswd']) {
    assert.deepEqual((await call('/api/wa/avatar?' + bad, { cookie: lin })).json, { error: 'invalid-request' }, bad);
  }
  assert.deepEqual((await call('/api/wa/avatar?' + q(chat, 'zz'), { cookie: lin })).json, { error: 'unknown-account' });
  // group chats (@g.us) use the dedicated OpenWA /groups/:groupId/picture route
  const grpWithPic = '1203639988776655@g.us', grpNoPic = '1203631122334455@g.us';
  gw.pictures.set(grpWithPic, jpeg);
  const cBefore = lookups();
  const gBefore = gw.calls.filter(c => c.endsWith('/picture')).length;
  const gRes = await avatar(q(grpWithPic));
  assert.deepEqual([gRes.status, gRes.type, gRes.bytes.equals(jpeg)], [200, 'image/jpeg', true]);
  assert.equal(lookups(), cBefore, 'group avatar must not call /contacts/:id/profile-picture');
  assert.equal(gw.calls.filter(c => c.endsWith('/picture')).length, gBefore + 1, 'group avatar must call /groups/:id/picture');
  assert.equal((await avatar(q(grpNoPic))).status, 204);
  // cached=1 serves previously kept pictures even when expired & disconnected without touching OpenWA
  gwSessionOf('a1').status = 'qr_ready';
  clock += 25 * 60 * 60 * 1000;
  const gCallsBeforeCached = gw.calls.filter(c => c.endsWith('/picture')).length;
  const gCached = await avatar(q(grpWithPic) + '&cached=1');
  const gUncached = await avatar(q('1203630000111122@g.us') + '&cached=1');
  assert.deepEqual([gCached.status, gCached.bytes.equals(jpeg), gUncached.status], [200, true, 204]);
  assert.equal(gw.calls.filter(c => c.endsWith('/picture')).length, gCallsBeforeCached, 'cached=1 must never query OpenWA');
  gwSessionOf('a1').status = 'ready';
  // what is kept is private
  assert.equal(fs.statSync(file(other, '.bin')).mode & 0o077, 0);
  assert.equal(fs.statSync(file(other, '.json')).mode & 0o077, 0);
});

test('unlinking removes the session at OpenWA and the record; later deliveries of it are dropped', async () => {
  await post('/api/wa/link', { account: 'a4' });
  const id = gwSessionOf('a4').id;
  gwSessionOf('a4').status = 'ready';
  assert.deepEqual((await deliver(id, 'session.status', { sessionId: id, status: 'ready' })).json, { ok: true, stored: true });
  assert.deepEqual((await post('/api/wa/unlink', { account: 'a4' })).json, { ok: true });
  assert.deepEqual([gw.sessions.has(id), link.store.account('a4'), gw.calls.includes(`POST /api/sessions/${id}/logout`)], [false, undefined, true]);
  assert.deepEqual((await deliver(id, 'session.status', { sessionId: id, status: 'disconnected' })).json, { ok: true, stored: false });
  assert.deepEqual((await post('/api/wa/unlink', { account: 'a4' })).json, { error: 'unknown-account' });
  assert.equal((await post('/api/wa/unlink', { account: 'a2' })).status, 200, 'a number that was never scanned can be removed too');
  assert.deepEqual((await call('/api/wa/status', { cookie: lin })).json.accounts.map(a => a.account), ['a1']);
});

test('the log names actions and numbers, never a key, a secret, a phone number or message text', () => {
  const lines = logged.filter(line => line.startsWith('wa '));
  for (const expected of ['wa link ok account=a1 state=scan', 'wa hook stored event=message.received account=a1', 'wa send ok account=a1 chars=5', 'wa send failed account=a1 error=not-connected upstream=409', 'wa send ok account=a1 file=image bytes=304', 'wa send failed account=a1 file=document error=not-connected upstream=409', 'wa avatar ok account=a1 bytes=504', 'wa avatar ok account=a1 none', 'wa avatar failed account=a1 error=gateway-failed', 'wa avatar failed account=a1 error=not-connected', 'wa unlink ok account=a4', 'error=gateway-unreachable', 'error=gateway-refused']) {
    assert(lines.some(line => line.includes(expected)), expected);
  }
  for (const secret of [KEY, SECRET, '15550001111', '15550009999', '15550002222', '333444555666777', 'hello', 'Hola', 'On my way', 'Here it is', 'photo.jpg', QR]) assert(!lines.some(line => line.includes(secret)), secret);
  const stored = ['wa-s1.db', 'wa-s1.db-wal'].map(name => path.join(tmp, 'main', name)).filter(file => fs.existsSync(file)).map(file => fs.readFileSync(file).toString('latin1')).join('');
  assert(!stored.includes(KEY) && !stored.includes(SECRET), 'the link\'s records hold neither the key nor the secret');
  assert.equal(fs.statSync(path.join(tmp, 'main', 'wa-s1.db')).mode & 0o077, 0, 'the records are private');
});

test('the preview server: /api/wa/ is off without a data folder and asks for sign-in with one', async () => {
  const start = env => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'serve.cjs'), '0'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; const m = out.match(/PREVIEW_URL=(http:\/\/127\.0\.0\.1:\d+)/); if (m) resolve({ child, base: m[1] }); });
    child.on('exit', code => reject(new Error('serve.cjs exited early: ' + code)));
    setTimeout(() => reject(new Error('serve.cjs did not start')), 8000);
  });
  const off = await start({ WA_SCRM_DATA_DIR: '', WA_SCRM_AI_ENV: '' });
  try {
    assert.deepEqual((await call('/api/wa/status', { base: off.base })).json, { configured: false, reason: 'not-enabled' });
    const linkOff = await call('/api/wa/link', { base: off.base, method: 'POST', body: { account: 'a1' } });
    assert.deepEqual([linkOff.status, linkOff.json], [503, { error: 'not-enabled' }]);
  } finally {
    off.child.kill();
  }
  const dir = path.join(tmp, 'served');
  const setup = siteApi.create({ dir, siteId: 'default' });
  const { password } = await setup.auth.createUser({ username: 'lia', role: 'agent', name: 'Lia', site: 'default' });
  setup.close();
  const on = await start({ WA_SCRM_DATA_DIR: dir, WA_SCRM_SITE_ID: '', WA_SCRM_AI_ENV: '', WA_SCRM_OPENWA_ENV: settingsFile });
  try {
    assert.deepEqual((await call('/api/wa/status', { base: on.base })).json, { error: 'not-signed-in' });
    const login = await fetch(on.base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'lia', password }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    assert.equal((await call('/api/auth/password', { base: on.base, method: 'POST', cookie, body: { current: password, next: PASSWORD } })).status, 200);
    assert.deepEqual((await call('/api/wa/status', { base: on.base, cookie })).json, { configured: true, reachable: true, engine: { healthy: true, durableMedia: true, avatarVault: true, outboxQueued: 0, outboxFailed: 0 }, accounts: [] });
    const linked = await call('/api/wa/link', { base: on.base, method: 'POST', cookie, body: { account: 'b1' } });
    assert.deepEqual([linked.status, linked.json.state, Boolean([...gw.sessions.values()].find(s => s.name === 'default-b1'))], [200, 'scan', true]);
    assert.equal((await call('/api/wa/hook', { base: on.base, method: 'POST', body: '{}' })).status, 401, 'the hook is there and wants a signature');
    assert(fs.existsSync(path.join(dir, 'wa-default.db')));
  } finally {
    on.child.kill();
  }
});

test('P3-fix & reactions: POST /api/wa/react, incoming message.reaction webhook, secondary indexes, and long-poll 401 on session revoke', async () => {
  const { DatabaseSync } = require('node:sqlite');
  // 1. Secondary indexes on event (ack expression index) and sent (at)
  const wdb = new DatabaseSync(path.join(tmp, 'main', 'wa-s1.db'), { readOnly: true });
  const eventIdxs = wdb.prepare("PRAGMA index_list('event')").all().map(r => r.name);
  const sentIdxs = wdb.prepare("PRAGMA index_list('sent')").all().map(r => r.name);
  wdb.close();
  assert.ok(eventIdxs.includes('idx_event_ack_msg'), 'idx_event_ack_msg must exist');
  assert.ok(sentIdxs.includes('idx_sent_at'), 'idx_sent_at must exist');

  // 2. Outgoing POST /api/wa/react (add + remove) & Origin CSRF check
  const session = gwSessionOf('a1');
  session.status = 'ready';
  gw.reacts.length = 0;
  const chat = '15550001111@c.us', msgId = 'false_15550001111@c.us_REACT1';
  const r1 = await post('/api/wa/react', { account: 'a1', chat, id: msgId, emoji: '👍' });
  assert.deepEqual([r1.status, r1.json], [200, { ok: true, emoji: '👍' }]);
  const r2 = await post('/api/wa/react', { account: 'a1', chat, id: msgId, emoji: '' });
  assert.deepEqual([r2.status, r2.json], [200, { ok: true, emoji: '' }]);
  assert.deepEqual(gw.reacts, [
    { sessionId: session.id, body: { chatId: chat, messageId: msgId, emoji: '👍' } },
    { sessionId: session.id, body: { chatId: chat, messageId: msgId, emoji: '' } },
  ]);
  assert.equal((await post('/api/wa/react', { account: 'a1', chat: 'status@broadcast', id: msgId, emoji: '👍' })).status, 400);
  const evilReact = await call('/api/wa/react', { method: 'POST', cookie: lin, headers: { Origin: 'https://evil.example' }, body: { account: 'a1', chat, id: msgId, emoji: '👍' } });
  assert.equal(evilReact.status, 403);

  // 3. Incoming message.reaction webhook presents kind='reaction' on feed (both explicit fromMe and OpenWA v0.36 omitted-fromMe format)
  const beforeSeq = link.store.lastEvent();
  const hookRes = await deliver(session.id, 'message.reaction', { id: 'react_evt_1', messageId: msgId, chatId: chat, emoji: '🔥', fromMe: false, senderId: chat, timestamp: Math.floor(clock / 1000) });
  assert.deepEqual([hookRes.status, hookRes.json], [200, { ok: true, stored: true }]);
  const hookPeerV36 = await deliver(session.id, 'message.reaction', { messageId: msgId, chatId: '752111222333@lid', reaction: '❤️', senderId: '752111222333@lid' });
  assert.equal(hookPeerV36.status, 200);
  const hookSelfV36 = await deliver(session.id, 'message.reaction', { messageId: msgId, chatId: '752111222333@lid', reaction: '👍', senderId: '237379319234679:5@lid' });
  assert.equal(hookSelfV36.status, 200);
  await post('/api/wa/claim', { client: 'client-react-01' });
  const evs = (await feed('client-react-01', beforeSeq)).json.events;
  assert.equal(evs.length, 3);
  assert.deepEqual([evs[0].kind, evs[0].id, evs[0].emoji, evs[0].fromMe], ['reaction', msgId, '🔥', false]);
  assert.ok(evs[0].at > 0, 'reaction event must include numeric timestamp at');
  assert.deepEqual([evs[1].emoji, evs[1].fromMe], ['❤️', false]);
  assert.ok(evs[1].at > 0, 'v0.36 reaction without timestamp must fall back to stored delivery time');
  assert.deepEqual([evs[2].emoji, evs[2].fromMe], ['👍', true]);

  // 4. Long-poll /api/wa/events re-checks session on wakeup and returns 401 when revoked (no message leak)
  const tempCookie = await member('pollrev', 'agent', 's1');
  await call('/api/wa/claim', { method: 'POST', cookie: tempCookie, body: { client: 'client-revoke-01' } });
  const tail = link.store.lastEvent();
  const waiting = call(`/api/wa/events?after=${tail}&client=client-revoke-01&wait=5`, { cookie: tempCookie });
  await new Promise(resolve => setTimeout(resolve, 60));
  site.auth.setDisabled('pollrev', true);
  await deliver(session.id, 'message.received', { id: 'false_15550001111@c.us_LEAK1', from: chat, to: '15550000000@c.us', chatId: chat, body: 'must-not-leak', type: 'text', timestamp: Math.floor(clock / 1000), fromMe: false, isGroup: false, kind: 'individual' });
  const woken = await waiting;
  assert.equal(woken.status, 401, 'revoked session must get 401 on long-poll wakeup');
});

test('bidirectional chat pinning: POST /api/wa/pin (with 3-pin cap fallback), phone pin/unpin sync without history refetch, and POST /api/wa/sync throttle', async () => {
  const session = gwSessionOf('a1');
  session.status = 'ready';
  const chat = '15550001111@c.us';
  gw.pins.length = 0;
  gw.pinLimit = false;
  // 1. SCRM -> WhatsApp pin & unpin
  const p1 = await post('/api/wa/pin', { account: 'a1', chat, pin: true });
  assert.deepEqual([p1.status, p1.json], [200, { ok: true, pin: true, synced: true }]);
  gw.pinLimit = true;
  const pLimit = await post('/api/wa/pin', { account: 'a1', chat, pin: true });
  assert.deepEqual([pLimit.status, pLimit.json], [200, { ok: true, pin: true, synced: false, reason: 'pin-limit' }]);
  gw.pinLimit = false;
  const pUn = await post('/api/wa/pin', { account: 'a1', chat, pin: false });
  assert.deepEqual([pUn.status, pUn.json], [200, { ok: true, pin: false, synced: true }]);
  assert.equal((await post('/api/wa/pin', { account: 'a1', chat: 'status@broadcast', pin: true })).status, 400);
  assert.equal((await post('/api/wa/pin', { account: 'a1', chat, pin: 'yes' })).status, 400);
  assert.deepEqual(gw.pins.map(x => x.body), [
    { chatId: chat, pin: true },
    { chatId: chat, pin: true },
    { chatId: chat, pin: false },
  ]);

  // 2. WhatsApp -> SCRM pin & unpin sync without re-fetching history when timestamp is unchanged
  const t = 1795200000;
  gw.chats.set(session.id, [{ id: chat, name: 'Pin Test', isGroup: false, kind: 'individual', unreadCount: 0, timestamp: t, pinned: false }]);
  gw.history.set(chat, [{ id: `false_${chat}_PINSEED`, from: chat, to: '15550001111@c.us', chatId: chat, body: 'hi', type: 'text', timestamp: t, fromMe: false, isGroup: false, kind: 'individual' }]);
  await link.sync('a1');
  const historyBefore = gw.calls.filter(c => c.includes('/history')).length;
  let cursor = link.store.lastEvent();
  // Phone pins the chat (timestamp unchanged)
  gw.chats.get(session.id)[0].pinned = true;
  clock += 1000;
  await link.sync('a1');
  assert.equal(gw.calls.filter(c => c.includes('/history')).length, historyBefore, 'pin-only change must not refetch history');
  await post('/api/wa/claim', { client: 'client-pin-01' });
  const pinnedEvs = (await feed('client-pin-01', cursor)).json.events;
  assert.equal(pinnedEvs.length, 1);
  assert.deepEqual([pinnedEvs[0].kind, pinnedEvs[0].chat, pinnedEvs[0].pinned], ['chat', chat, true]);
  cursor = link.store.lastEvent();
  // Phone unpins the chat (timestamp unchanged)
  gw.chats.get(session.id)[0].pinned = false;
  clock += 1000;
  await link.sync('a1');
  assert.equal(gw.calls.filter(c => c.includes('/history')).length, historyBefore, 'unpin-only change must not refetch history');
  const unpinnedEvs = (await feed('client-pin-01', cursor)).json.events;
  assert.equal(unpinnedEvs.length, 1);
  assert.deepEqual([unpinnedEvs[0].kind, unpinnedEvs[0].chat, unpinnedEvs[0].pinned], ['chat', chat, false]);

  // 3. POST /api/wa/sync triggers once and throttles within 15s
  const s1 = await post('/api/wa/sync', {});
  const s2 = await post('/api/wa/sync', {});
  assert.deepEqual([s1.status, s1.json, s2.status, s2.json], [200, { ok: true, started: true }, 200, { ok: true, started: false }]);
  await new Promise(resolve => setTimeout(resolve, 60));

  // 4. GET /api/wa/pins?live=1 reconciles phone-side pin & unpin authoritatively without refetching message history
  const chat2 = '15550008899@c.us';
  gw.chats.set(session.id, [
    { id: chat, name: 'Pin Target', isGroup: false, kind: 'individual', unreadCount: 0, timestamp: t, pinned: true },
    { id: chat2, name: 'Second Pin', isGroup: false, kind: 'individual', unreadCount: 0, timestamp: t - 10, pinned: true },
  ]);
  const histBeforePins = gw.calls.filter(c => c.includes('/history')).length;
  clock += 11000;
  const livePins1 = await call('/api/wa/pins?live=1', { cookie: lin });
  assert.equal(livePins1.status, 200);
  assert.deepEqual(livePins1.json.accounts.a1, [chat, chat2]);
  assert.equal(gw.calls.filter(c => c.includes('/history')).length, histBeforePins, 'pins?live=1 must never refetch history');
  // Phone unpins chat2; after throttle window, GET /api/wa/pins?live=1 drops chat2 and keeps chat
  gw.chats.set(session.id, [
    { id: chat, name: 'Pin Target', isGroup: false, kind: 'individual', unreadCount: 0, timestamp: t, pinned: true },
    { id: chat2, name: 'Second Pin', isGroup: false, kind: 'individual', unreadCount: 0, timestamp: t - 10, pinned: false },
  ]);
  clock += 11000;
  const livePins2 = await call('/api/wa/pins?live=1', { cookie: lin });
  assert.equal(livePins2.status, 200);
  assert.deepEqual(livePins2.json.accounts.a1, [chat]);
  // Stored snapshot (without live=1) matches immediately without calling OpenWA
  const callsBeforeSnap = gw.calls.length;
  const snapPins = await call('/api/wa/pins', { cookie: lin });
  assert.equal(snapPins.status, 200);
  assert.deepEqual(snapPins.json.accounts.a1, [chat]);
  assert.equal(gw.calls.length, callsBeforeSnap);
});

test('CTWA adReferral metadata passes cleanly from webhook to feed with platform detection and URL safety', async () => {
  const session = gwSessionOf('a1');
  session.status = 'ready';
  const chat = '15550007777@c.us';
  let cursor = link.store.lastEvent();
  await deliver(session.id, 'message.received', {
    id: 'false_15550007777@c.us_ADFB1',
    from: chat,
    to: '15550000000@c.us',
    chatId: chat,
    body: 'What is the minimum order quantity?',
    type: 'text',
    timestamp: Math.floor(clock / 1000),
    fromMe: false,
    isGroup: false,
    kind: 'individual',
    adReferral: {
      sourceApp: 'facebook',
      sourceType: 'ad',
      sourceUrl: 'https://fb.me/demoAd1',
      sourceId: '12021000000001',
      title: 'Black Friday Wholesale',
      greeting: 'Hello! Ask us directly.',
    },
  });
  await deliver(session.id, 'message.received', {
    id: 'false_15550007777@c.us_ADIG1',
    from: chat,
    to: '15550000000@c.us',
    chatId: chat,
    body: 'Saw your IG reel',
    type: 'text',
    timestamp: Math.floor(clock / 1000) + 1,
    fromMe: false,
    isGroup: false,
    kind: 'individual',
    adReferral: {
      sourceApp: 'instagram',
      sourceUrl: 'javascript:alert(1)',
      title: 'IG Promo',
    },
  });
  await post('/api/wa/claim', { client: 'client-ctwa-01' });
  const evs = (await feed('client-ctwa-01', cursor)).json.events;
  assert.equal(evs.length, 2);
  assert.equal(evs[0].adReferral?.platform, 'facebook');
  assert.equal(evs[0].adReferral?.title, 'Black Friday Wholesale');
  assert.equal(evs[0].adReferral?.sourceUrl, 'https://fb.me/demoAd1');
  assert.equal(evs[1].adReferral?.platform, 'instagram');
  assert.equal(evs[1].adReferral?.sourceUrl, undefined, 'javascript: URLs must be stripped');
});

test('POST /api/wa/check-number verifies registration, enriches profile, caches, throttles, and never logs phone digits', async () => {
  const session = gwSessionOf('a1');
  session.status = 'ready';
  const okNum = '13039444124', okWid = `${okNum}@c.us`;
  const missNum = '13035550199';
  gw.registered.set(okNum, okWid);
  gw.contacts.set(okWid, { id: okWid, pushName: 'Alex Rivera', isBusiness: true });
  gw.calls.length = 0;
  const logStart = logged.length;

  // 1. Registered number returns exists=true, canonical whatsappId, nickname, business flag, safe avatar URL
  const r1 = await post('/api/wa/check-number', { account: 'a1', number: '+1 (303) 944-4124' });
  assert.equal(r1.status, 200);
  assert.deepEqual(r1.json, {
    ok: true,
    exists: true,
    whatsappId: okWid,
    name: 'Alex Rivera',
    isBusiness: true,
    avatarUrl: `/api/wa/avatar?account=a1&chat=${encodeURIComponent(okWid)}`,
    cached: false,
  });

  // 2. Second lookup hits cache without calling OpenWA again
  const callsAfter1 = gw.calls.length;
  const r1Cached = await post('/api/wa/check-number', { account: 'a1', number: '13039444124' });
  assert.equal(r1Cached.status, 200);
  assert.equal(r1Cached.json.cached, true);
  assert.equal(r1Cached.json.whatsappId, okWid);
  assert.equal(gw.calls.length, callsAfter1, 'cached lookup must not hit OpenWA');

  // 3. Unregistered number returns exists=false
  const r2 = await post('/api/wa/check-number', { account: 'a1', number: '+1 (303) 555-0199' });
  assert.equal(r2.status, 200);
  assert.deepEqual(r2.json, { ok: true, exists: false, whatsappId: null, name: '', isBusiness: false, avatarUrl: '', cached: false });

  // 4. Invalid numbers and unknown accounts rejected
  assert.equal((await post('/api/wa/check-number', { account: 'a1', number: '12345' })).status, 400);
  assert.equal((await post('/api/wa/check-number', { account: 'a1', number: '1'.repeat(18) })).status, 400);
  assert.equal((await post('/api/wa/check-number', { account: 'zz', number: okNum })).status, 404);

  // 5. Disconnected session returns 409 not-connected
  session.status = 'disconnected';
  const rOff = await post('/api/wa/check-number', { account: 'a1', number: '14155550101' });
  assert.deepEqual([rOff.status, rOff.json], [409, { error: 'not-connected' }]);
  session.status = 'ready';

  // 6. Logs never leak phone numbers or contact names
  const newLogs = logged.slice(logStart).join('\n');
  assert(newLogs.includes('wa check ok account=a1 exists=1'));
  assert(newLogs.includes('wa check ok account=a1 exists=0'));
  assert(!newLogs.includes(okNum), 'phone digits must never appear in logs');
  assert(!newLogs.includes('Alex Rivera'), 'contact name must never appear in logs');

  // 7. Rate limit protects session against bulk scraping (20 live queries/min)
  clock += 61 * 1000;
  for (let i = 0; i < 20; i++) {
    const res = await post('/api/wa/check-number', { account: 'a1', number: `1500555${String(1000 + i)}` });
    assert.equal(res.status, 200);
  }
  const limited = await post('/api/wa/check-number', { account: 'a1', number: '15005559999' });
  assert.deepEqual([limited.status, limited.json], [429, { error: 'rate-limited' }]);
  // Cached number still succeeds even while rate-limited
  const stillCached = await post('/api/wa/check-number', { account: 'a1', number: okNum });
  assert.equal(stillCached.status, 200);
  assert.equal(stillCached.json.cached, true);
});

test('WhatsApp message actions (reply, forward, pin/unpin, star, edit, delete), contact block, labels, and quoted/forwarded feed fields', async () => {
  const session = gwSessionOf('a1');
  session.status = 'ready';
  const chat1 = '15550001111@c.us', chat2 = '15550002222@c.us';
  const msgId = `false_${chat1}_MSG100`;
  gw.sends.length = 0;
  gw.msgActions.length = 0;
  gw.blocks.length = 0;

  // 1. Reply via POST /api/wa/send with quotedMessageId routes to /messages/reply and enforces idempotency
  const rep = await post('/api/wa/send', { account: 'a1', to: chat1, text: 'Got it!', requestId: 'req-reply-0001', quotedMessageId: msgId });
  assert.equal(rep.status, 200);
  assert.equal(gw.sends.at(-1).route, 'reply');
  assert.deepEqual(gw.sends.at(-1).body, { chatId: chat1, quotedMessageId: msgId, text: 'Got it!' });
  assert.equal((await post('/api/wa/send', { account: 'a1', to: chat1, text: 'Got it!', requestId: 'req-reply-0001', quotedMessageId: 'false_other_999' })).status, 409);
  assert.equal((await post('/api/wa/send', { account: 'a1', to: chat1, text: 'Bad', requestId: 'req-reply-0002', quotedMessageId: 'x' })).status, 400);
  // Out-of-window quoted message 404 maps to 404 quoted-message-unavailable (never 409 not-connected);
  // session-missing 404 or non-quoted 404 still maps to 409 not-connected.
  gw.sendMode = 'msg-missing';
  const repMiss = await post('/api/wa/send', { account: 'a1', to: chat1, text: 'Old quote', requestId: 'req-reply-0003', quotedMessageId: msgId });
  assert.deepEqual([repMiss.status, repMiss.json], [404, { error: 'quoted-message-unavailable' }]);
  gw.sendMode = 'session-missing';
  const repSessMiss = await post('/api/wa/send', { account: 'a1', to: chat1, text: 'Sess miss', requestId: 'req-reply-0004', quotedMessageId: msgId });
  assert.deepEqual([repSessMiss.status, repSessMiss.json], [409, { error: 'not-connected' }]);
  gw.sendMode = 'msg-missing';
  const plainMiss = await post('/api/wa/send', { account: 'a1', to: chat1, text: 'No quote 404', requestId: 'req-reply-0005' });
  assert.deepEqual([plainMiss.status, plainMiss.json], [409, { error: 'not-connected' }]);
  gw.sendMode = 'ok';

  // 2. Forward single id or multi-message ids to 1..5 targets (rejects >5 chats, >30 msgs, or duplicates)
  const fwd = await post('/api/wa/forward', { account: 'a1', fromChat: chat1, toChats: [chat1, chat2], id: msgId });
  assert.deepEqual([fwd.status, fwd.json], [200, { ok: true, results: [{ chat: chat1, ok: true }, { chat: chat2, ok: true }] }]);
  assert.deepEqual(gw.msgActions.slice(-2).map(x => [x.action, x.body.toChatId]), [['forward', chat1], ['forward', chat2]]);
  const msgId2 = `false_${chat1}_MSG101`;
  const fwdMulti = await post('/api/wa/forward', { account: 'a1', fromChat: chat1, toChats: [chat2], ids: [msgId, msgId2] });
  assert.deepEqual([fwdMulti.status, fwdMulti.json], [200, { ok: true, results: [{ chat: chat2, ok: true }] }]);
  assert.deepEqual(gw.msgActions.slice(-2).map(x => [x.body.toChatId, x.body.messageId]), [[chat2, msgId], [chat2, msgId2]]);
  assert.equal((await post('/api/wa/forward', { account: 'a1', fromChat: chat1, toChats: [chat2], ids: [msgId, msgId] })).status, 400);
  assert.equal((await post('/api/wa/forward', { account: 'a1', fromChat: chat1, toChats: [], id: msgId })).status, 400);
  assert.equal((await post('/api/wa/forward', { account: 'a1', fromChat: chat1, toChats: [chat1, chat1], id: msgId })).status, 400);
  assert.equal((await post('/api/wa/forward', { account: 'a1', fromChat: chat1, toChats: ['15550000001@c.us', '15550000002@c.us', '15550000003@c.us', '15550000004@c.us', '15550000005@c.us', '15550000006@c.us'], id: msgId })).status, 400);

  // 3. Pin (24h / 7d / 30d / permanent=0 mapped to WA max 30d), unsupported 501 mapping, and Unpin
  const pin = await post('/api/wa/message/pin', { account: 'a1', chat: chat1, id: msgId, durationSeconds: 604800 });
  assert.deepEqual([pin.status, pin.json], [200, { ok: true, durationSeconds: 604800, waDurationSeconds: 604800, permanent: false }]);
  assert.deepEqual(gw.msgActions.at(-1).body, { chatId: chat1, messageId: msgId, durationSeconds: 604800 });
  const pinPerm = await post('/api/wa/message/pin', { account: 'a1', chat: chat1, id: msgId, durationSeconds: 0 });
  assert.deepEqual([pinPerm.status, pinPerm.json], [200, { ok: true, durationSeconds: 0, waDurationSeconds: 2592000, permanent: true }]);
  assert.deepEqual(gw.msgActions.at(-1).body, { chatId: chat1, messageId: msgId, durationSeconds: 2592000 });
  assert.equal((await post('/api/wa/message/pin', { account: 'a1', chat: chat1, id: msgId, durationSeconds: 12345 })).status, 400);
  gw.pinUnsupported = true;
  const pinUnsupported = await post('/api/wa/message/pin', { account: 'a1', chat: chat1, id: msgId, durationSeconds: 86400 });
  assert.deepEqual([pinUnsupported.status, pinUnsupported.json], [501, { error: 'not-supported' }]);
  gw.pinUnsupported = false;
  const unpin = await post('/api/wa/message/unpin', { account: 'a1', chat: chat1, id: msgId });
  assert.deepEqual([unpin.status, unpin.json], [200, { ok: true }]);

  // 4. Star / unstar
  const star = await post('/api/wa/message/star', { account: 'a1', chat: chat1, id: msgId, star: true });
  assert.deepEqual([star.status, star.json], [200, { ok: true, star: true }]);
  assert.deepEqual(gw.msgActions.at(-1).body, { chatId: chat1, messageId: msgId, star: true });
  assert.equal((await post('/api/wa/message/star', { account: 'a1', chat: chat1, id: msgId, star: 'yes' })).status, 400);

  // 5. Edit & Delete (forEveryone true / false)
  const edited = await post('/api/wa/message/edit', { account: 'a1', chat: chat1, id: msgId, text: 'Updated text' });
  assert.deepEqual([edited.status, edited.json], [200, { ok: true, text: 'Updated text' }]);
  assert.deepEqual(gw.msgActions.at(-1).body, { chatId: chat1, messageId: msgId, body: 'Updated text' });
  assert.equal((await post('/api/wa/message/edit', { account: 'a1', chat: chat1, id: msgId, text: '   ' })).status, 400);
  const delAll = await post('/api/wa/message/delete', { account: 'a1', chat: chat1, id: msgId, forEveryone: true });
  assert.deepEqual([delAll.status, delAll.json], [200, { ok: true, forEveryone: true }]);
  assert.deepEqual(gw.msgActions.at(-1).body, { chatId: chat1, messageId: msgId, forEveryone: true });
  const delMe = await post('/api/wa/message/delete', { account: 'a1', chat: chat1, id: msgId, forEveryone: false });
  assert.deepEqual([delMe.status, delMe.json], [200, { ok: true, forEveryone: false }]);

  // 6. Block / unblock contact
  const blk = await post('/api/wa/contact/block', { account: 'a1', chat: chat1, block: true });
  assert.deepEqual([blk.status, blk.json], [200, { ok: true, blocked: true }]);
  const unblk = await post('/api/wa/contact/block', { account: 'a1', chat: chat1, block: false });
  assert.deepEqual([unblk.status, unblk.json], [200, { ok: true, blocked: false }]);
  assert.deepEqual(gw.blocks.map(b => [b.method, b.contactId]), [['POST', chat1], ['DELETE', chat1]]);

  // 7. Labels: filters out WhatsApp built-in \u200e labels and returns user labels with individual chats
  gw.labels.set(session.id, [
    { id: '1', name: '\u200e未读', hexColor: 'undefined' },
    { id: '2', name: '\u200e群组', hexColor: 'undefined' },
    { id: '4', name: '已付款', hexColor: '#ff0066' },
    { id: '5', name: '已发货', hexColor: 'undefined' },
  ]);
  gw.labelChats.set(`${session.id}:4`, [
    { id: chat1, isGroup: false, kind: 'individual' },
    { id: '1203630@g.us', isGroup: true, kind: 'group' },
  ]);
  gw.labelChats.set(`${session.id}:5`, [{ id: chat2, isGroup: false, kind: 'individual' }]);
  const lbl = await call('/api/wa/labels?account=a1', { cookie: lin });
  assert.deepEqual([lbl.status, lbl.json], [200, {
    ok: true,
    labels: [
      { id: '4', name: '已付款', hexColor: '#ff0066', chats: [chat1] },
      { id: '5', name: '已发货', hexColor: '', chats: [chat2] },
    ],
  }]);

  // 8. Feed present() preserves quotedMessage and isForwarded
  const cursor = link.store.lastEvent();
  await deliver(session.id, 'message.received', {
    id: `false_${chat1}_QF1`,
    from: chat1,
    to: '15550000000@c.us',
    chatId: chat1,
    body: 'Replying and forwarded',
    type: 'text',
    timestamp: Math.floor(clock / 1000),
    fromMe: false,
    isGroup: false,
    kind: 'individual',
    isForwarded: true,
    quotedMessage: { id: msgId, body: 'Original question' },
  });
  await post('/api/wa/claim', { client: 'client-qf-01' });
  const evs = (await feed('client-qf-01', cursor)).json.events;
  assert.equal(evs.length, 1);
  assert.deepEqual(evs[0].quoted, { id: msgId, body: 'Original question' });
  assert.equal(evs[0].forwarded, true);

  // 9. Feed present() drops hidden HD dual-upload child copies (hdCopyOf / metadata.hdCopyOf) while keeping parent images
  const hdCursor = link.store.lastEvent();
  await deliver(session.id, 'message.sent', {
    id: `true_${chat1}_HD_PARENT`,
    from: '15550000000@c.us',
    to: chat1,
    chatId: chat1,
    body: '',
    type: 'image',
    timestamp: Math.floor(clock / 1000),
    fromMe: true,
    isGroup: false,
    kind: 'individual',
  });
  await deliver(session.id, 'message.sent', {
    id: `true_${chat1}_HD_CHILD_1`,
    from: '15550000000@c.us',
    to: chat1,
    chatId: chat1,
    body: '',
    type: 'image',
    timestamp: Math.floor(clock / 1000),
    fromMe: true,
    isGroup: false,
    kind: 'individual',
    hdCopyOf: `true_${chat1}_HD_PARENT`,
  });
  await deliver(session.id, 'message.sent', {
    id: `true_${chat1}_HD_CHILD_2`,
    from: '15550000000@c.us',
    to: chat1,
    chatId: chat1,
    body: '',
    type: 'image',
    timestamp: Math.floor(clock / 1000),
    fromMe: true,
    isGroup: false,
    kind: 'individual',
    metadata: { hdCopyOf: `true_${chat1}_HD_PARENT` },
  });
  const hdEvs = (await feed('client-qf-01', hdCursor)).json.events;
  assert.equal(hdEvs.length, 1, 'HD dual-upload child copies must be filtered from SCRM feed');
  assert.equal(hdEvs[0].id, `true_${chat1}_HD_PARENT`);
});

test('silent deep history backfill pulls messages beyond 50 newest-first, deduplicates, persists deep_synced, and resumes after disconnect', async () => {
  const deepDir = path.join(tmp, 'deep-sync');
  const deepSite = siteApi.create({ dir: deepDir, siteId: 's-deep', now: () => clock });
  const deepLink = openwaLink.create({
    dir: deepDir,
    siteId: 's-deep',
    site: deepSite,
    now: () => clock,
    sync: { every: 0, pause: 0, delay: 10 },
    deepSync: { limit: 2000, pause: 0, delay: 10, timeout: 5000 },
  });
  try {
    await deepSite.auth.createUser({ username: 'deepuser', name: 'Deep', role: 'agent', site: 's-deep', password: 'password123', mustChange: false });
    const { token } = await deepSite.auth.signIn('deepuser', 'password123');
    const deepServer = http.createServer((req, res) => deepLink.handle(req, res, new URL(req.url, 'http://localhost').pathname));
    await new Promise(resolve => deepServer.listen(0, '127.0.0.1', resolve));
    const dport = deepServer.address().port;
    const dpost = (p, body) => fetch(`http://127.0.0.1:${dport}${p}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `scrm_sid=${token}` },
      body: JSON.stringify(body),
    }).then(async r => ({ status: r.status, json: await r.json() }));
    const dfeed = (client, after) => fetch(`http://127.0.0.1:${dport}/api/wa/events?client=${client}&after=${after}&wait=0`, {
      headers: { Cookie: `scrm_sid=${token}` },
    }).then(async r => ({ status: r.status, json: await r.json() }));

    try {
      assert.equal((await dpost('/api/wa/link', { account: 'd1' })).status, 200);
      const session = [...gw.sessions.values()].find(s => s.name === 's-deep-d1');
      Object.assign(session, { status: 'ready', phone: '15559990001' });

      const newerChat = '15551110001@c.us';
      const olderChat = '15551110002@c.us';
      const t0 = 1796000000;
      const makeMsgs = (chat, count) => Array.from({ length: count }, (_, i) => ({
        id: `${i % 2 ? 'true' : 'false'}_${chat}_M${i + 1}`,
        from: i % 2 ? '15559990001@c.us' : chat,
        to: i % 2 ? chat : '15559990001@c.us',
        chatId: chat,
        body: `msg-${i + 1}`,
        type: 'text',
        timestamp: t0 + i * 10,
        fromMe: Boolean(i % 2),
        isGroup: false,
        kind: 'individual',
      }));
      gw.chats.set(session.id, [
        { id: olderChat, name: 'Older', isGroup: false, kind: 'individual', unreadCount: 0, timestamp: t0 + 1000 },
        { id: newerChat, name: 'Newer', isGroup: false, kind: 'individual', unreadCount: 0, timestamp: t0 + 5000 },
      ]);
      // 75 messages in newerChat (>50), 65 messages in olderChat (>50)
      gw.history.set(newerChat, makeMsgs(newerChat, 75));
      gw.history.set(olderChat, makeMsgs(olderChat, 65));

      // Phase 1 fast sync fetches only latest 50 per chat
      gw.calls.length = 0;
      await deepLink.sync('d1');
      assert.equal(deepLink.store.chat('d1', newerChat).imported, 1);
      assert.equal(deepLink.store.chat('d1', newerChat).deep_synced, 0);
      assert.deepEqual(deepLink.store.pendingDeepChats('d1'), [newerChat, olderChat], 'newest active chats are prioritized first');

      const afterFastCursor = deepLink.store.lastEvent();
      await dpost('/api/wa/claim', { client: 'client-deep-01' });
      const fastRead = await dfeed('client-deep-01', 0);
      assert.equal(fastRead.json.events.filter(e => e.kind === 'message').length, 100, 'fast sync brings 50 + 50 = 100 messages');

      // Phase 2 silent deep backfill pulls remaining 25 + 15 = 40 older messages with deep=true&limit=2000
      gw.calls.length = 0;
      const res1 = await deepLink.deepSync('d1');
      assert.deepEqual(res1, { chats: 2, messages: 40 });
      assert.deepEqual(gw.calls, [
        `GET /api/sessions/${session.id}/messages/${encodeURIComponent(newerChat)}/history?limit=2000&deep=true`,
        `GET /api/sessions/${session.id}/messages/${encodeURIComponent(olderChat)}/history?limit=2000&deep=true`,
      ]);
      assert.equal(deepLink.store.chat('d1', newerChat).deep_synced, 3);
      assert.equal(deepLink.store.chat('d1', olderChat).deep_synced, 3);

      const deepRead = await dfeed('client-deep-01', afterFastCursor);
      assert.equal(deepRead.json.events.length, 40, 'only the 40 unseen earlier messages are emitted');
      assert(deepRead.json.events.every(e => e.kind === 'message' && e.history === true), 'all backfilled events are marked history: true (silent)');

      // Re-running deepSync makes zero OpenWA calls once deep_synced = 3
      gw.calls.length = 0;
      const res2 = await deepLink.deepSync('d1');
      assert.deepEqual(res2, { chats: 0, messages: 0 });
      assert.equal(gw.calls.length, 0);

      // Disconnected session stops gracefully leaving new pending chat at deep_synced = 0, then resumes when online
      const thirdChat = '15551110003@c.us';
      gw.chats.get(session.id).push({ id: thirdChat, name: 'Third', isGroup: false, kind: 'individual', unreadCount: 0, timestamp: t0 + 9000 });
      gw.history.set(thirdChat, makeMsgs(thirdChat, 60));
      await deepLink.sync('d1');
      assert.deepEqual(deepLink.store.pendingDeepChats('d1'), [thirdChat]);
      session.status = 'disconnected';
      const paused = await deepLink.deepSync('d1');
      assert.deepEqual(paused, { chats: 0, messages: 0 });
      assert.equal(deepLink.store.chat('d1', thirdChat).deep_synced, 0, 'remains pending after 409 disconnect');
      session.status = 'ready';
      const resumed = await deepLink.deepSync('d1');
      assert.deepEqual(resumed, { chats: 1, messages: 10 }, 'resumes and backfills the remaining 10 older messages');
      assert.equal(deepLink.store.chat('d1', thirdChat).deep_synced, 3);
    } finally {
      await new Promise(resolve => deepServer.close(resolve));
    }
  } finally {
    deepLink.close();
    deepSite.close();
  }
});

test('GET /api/wa/group returns sorted read-only group metadata and members, caches results, honors refresh cooldown, and logs no PII', async () => {
  useSettings(good());
  if (!gwSessionOf('a1')) await post('/api/wa/link', { account: 'a1' });
  const session = gwSessionOf('a1');
  session.status = 'ready';
  const gid = '120363012345678901@g.us';
  gw.groups.set(gid, {
    id: gid,
    name: 'Wholesale Buyers VIP',
    description: 'Official order & logistics updates',
    announce: true,
    isReadOnly: false,
    locked: false,
    createdAt: 1700000000,
    participants: [
      { id: '15550003333@c.us', number: '15550003333', isAdmin: false, isSuperAdmin: false },
      { id: '15550001111@c.us', number: '15550001111', isAdmin: true, isSuperAdmin: false },
      { id: '15550002222@c.us', number: '15550002222', isAdmin: true, isSuperAdmin: true },
    ],
  });
  const sup = await member('grp_sup', 'supervisor', null);
  const outsider = await member('grp_out', 'agent', 'elsewhere');

  // Auth & validation guards
  assert.equal((await call(`/api/wa/group?account=a1&chat=${encodeURIComponent(gid)}`)).status, 401);
  assert.equal((await call(`/api/wa/group?account=a1&chat=${encodeURIComponent(gid)}`, { cookie: outsider })).status, 403);
  assert.equal((await call('/api/wa/group?account=a1&chat=15550001111%40c.us', { cookie: lin })).status, 400, 'rejects 1:1 chats');
  assert.equal((await call('/api/wa/group?account=a1&chat=status%40broadcast', { cookie: lin })).status, 400);
  assert.equal((await call(`/api/wa/group?account=zz&chat=${encodeURIComponent(gid)}`, { cookie: lin })).status, 404);

  gw.calls.length = 0;
  const r1 = await call(`/api/wa/group?account=a1&chat=${encodeURIComponent(gid)}`, { cookie: lin });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.ok, true);
  assert.equal(r1.json.cached, false);
  assert.equal(r1.json.name, 'Wholesale Buyers VIP');
  assert.equal(r1.json.description, 'Official order & logistics updates');
  assert.equal(r1.json.announce, true);
  assert.equal(r1.json.participantCount, 3);
  assert.deepEqual(r1.json.participants.map(p => [p.number, p.role]), [
    ['15550002222', 'owner'],
    ['15550001111', 'admin'],
    ['15550003333', 'member'],
  ], 'participants sorted owner -> admin -> member');
  const groupCalls = () => gw.calls.filter(c => c.includes('/groups/')).length;
  assert.equal(groupCalls(), 1);

  // Supervisor reads cached result without hitting OpenWA
  const r2 = await call(`/api/wa/group?account=a1&chat=${encodeURIComponent(gid)}`, { cookie: sup });
  assert.equal(r2.status, 200);
  assert.equal(r2.json.cached, true);
  assert.equal(groupCalls(), 1);

  // Refresh within 15s cooldown returns cached copy
  const r3 = await call(`/api/wa/group?account=a1&chat=${encodeURIComponent(gid)}&refresh=1`, { cookie: lin });
  assert.equal(r3.status, 200);
  assert.equal(r3.json.cached, true);
  assert.equal(groupCalls(), 1);

  // After 16s, refresh=1 hits OpenWA again
  clock += 16 * 1000;
  const r4 = await call(`/api/wa/group?account=a1&chat=${encodeURIComponent(gid)}&refresh=1`, { cookie: lin });
  assert.equal(r4.status, 200);
  assert.equal(r4.json.cached, false);
  assert.equal(groupCalls(), 2);

  // Log contains only account + count, never group name or member phone numbers
  const gLogs = logged.filter(line => line.startsWith('wa group-info '));
  assert(gLogs.some(line => line === 'wa group-info ok account=a1 members=3'), gLogs.join('\n'));
  assert(!gLogs.some(line => line.includes('Wholesale') || line.includes('15550002222')));
});

test('GET /api/wa/events returns resetCursor immediately when after exceeds store tail', async () => {
  await post('/api/wa/claim', { client: 'client-cursor-reset' });
  const tail = link.store.lastEvent();
  const t0 = Date.now();
  const res = await feed('client-cursor-reset', 1796372133869, '&wait=5');
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { events: [], last: 0, tail, resetCursor: true });
  assert.ok(Date.now() - t0 < 2000, 'must return quickly without waiting for long-poll timeout');
  const fast = await feed('client-cursor-reset', 1796372133869, '&wait=0');
  assert.equal(fast.status, 200);
  assert.deepEqual(fast.json, { events: [], last: 0, tail, resetCursor: true });
  const exact = await feed('client-cursor-reset', tail, '&wait=0');
  assert.equal(exact.status, 200);
  assert.deepEqual(exact.json, { events: [], last: tail });
});

test('POST /api/wa/send-material reads stored material from local disk with zero upload, auth guards, and idempotency', async () => {
  const { openMaterials } = require('./materials-store.cjs');
  useSettings(good());
  let session = gwSessionOf('a1');
  if (!session) {
    assert.equal((await post('/api/wa/link', { account: 'a1' })).status, 200);
    session = gwSessionOf('a1');
  }
  session.status = 'ready';
  const matStore = openMaterials({ dir: path.join(tmp, 'main') });
  const jpegBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]), Buffer.alloc(128, 0x42), Buffer.from([0xff, 0xd9])]);
  const saved = matStore.saveItem({ username: 'lin', name: 'Lin', role: 'agent', site: 's1' }, {
    zone: 'public', type: 'image', title: 'Promo Poster', body: 'Holiday deal', fileName: 'holiday-poster.jpg', fileMime: 'image/jpeg',
  }, jpegBytes);
  matStore.close();
  const matId = saved.item.id;
  const chat = '15550001111@c.us';

  const sup = await member('mat_sup', 'supervisor', null);
  const outsider = await member('mat_out', 'agent', 'other');
  // Auth & validation guards
  assert.equal((await call('/api/wa/send-material', { method: 'POST', body: { account: 'a1', to: chat, requestId: 'req-mat-auth1', materialId: matId } })).status, 401);
  assert.deepEqual((await call('/api/wa/send-material', { method: 'POST', cookie: sup, body: { account: 'a1', to: chat, requestId: 'req-mat-auth2', materialId: matId } })).json, { error: 'read-only' });
  assert.equal((await call('/api/wa/send-material', { method: 'POST', cookie: outsider, body: { account: 'a1', to: chat, requestId: 'req-mat-auth3', materialId: matId } })).status, 403);
  assert.equal((await post('/api/wa/send-material', { account: 'a1', to: chat, requestId: 'req-mat-bad1', materialId: '../etc/passwd' })).status, 400);
  assert.equal((await post('/api/wa/send-material', { account: 'a1', to: chat, requestId: 'req-mat-miss', materialId: 'mat_deadbeef1234' })).status, 404);
  assert.equal((await post('/api/wa/send-material', { account: 'zz', to: chat, requestId: 'req-mat-noacc', materialId: matId })).status, 404);

  // Valid send hits OpenWA with exact stored bytes and caption
  gw.files.length = 0;
  const expectedSha = crypto.createHash('sha256').update(jpegBytes).digest('hex');
  const r1 = await post('/api/wa/send-material', { account: 'a1', to: chat, requestId: 'req-mat-ok01', materialId: matId, caption: 'Holiday deal' });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.type, 'image');
  assert.equal(r1.json.file, 'holiday-poster.jpg');
  assert.ok(r1.json.messageId);
  assert.equal(gw.files.length, 1);
  assert.deepEqual(gw.files[0], { route: 'send-image', key: 's1-req-mat-ok01', chatId: chat, mimetype: 'image/jpeg', filename: undefined, caption: 'Holiday deal', sha: expectedSha });

  // Identical requestId returns cached outcome without calling OpenWA a second time
  const r2 = await post('/api/wa/send-material', { account: 'a1', to: chat, requestId: 'req-mat-ok01', materialId: matId, caption: 'Holiday deal' });
  assert.equal(r2.status, 200);
  assert.deepEqual(r2.json, r1.json);
  assert.equal(gw.files.length, 1);

  // Conflicting caption under same requestId returns 409 request-conflict
  const r3 = await post('/api/wa/send-material', { account: 'a1', to: chat, requestId: 'req-mat-ok01', materialId: matId, caption: 'Different caption' });
  assert.equal(r3.status, 409);
  assert.equal(r3.json.error, 'request-conflict');

  // Sent media is cached locally for immediate display
  const mediaRes = await fetch(`http://127.0.0.1:${port}/api/wa/media?account=a1&chat=${encodeURIComponent(chat)}&id=${encodeURIComponent(r1.json.messageId)}`, { headers: { Cookie: lin } });
  assert.equal(mediaRes.status, 200);
  assert.equal(Buffer.from(await mediaRes.arrayBuffer()).compare(jpegBytes), 0);

  // Log records via=material and byte size, never file name, caption, or phone number
  const mLog = logged.findLast(line => line.includes('via=material'));
  assert.equal(mLog, `wa send ok account=a1 file=image bytes=${jpegBytes.length} via=material`);
});

test('six OpenWA chat/contact/label sync routes + bidirectional states reconciliation without history refetch', async () => {
  useSettings(good());
  const session = gwSessionOf('a1');
  session.status = 'ready';
  const chat = '15550003333@c.us';
  const lid = '222333444555666@lid';
  const lidUnknown = '999888777666555@lid';
  const grp = '1203630999888777@g.us';
  const sup = await member('sync_sup', 'supervisor', null);
  gw.chatOps.length = 0;
  gw.contactNames.length = 0;
  gw.labelOps.length = 0;
  gw.labelUnsupported = false;
  gw.contacts.set(lid, { id: lid, number: '13035559876' });
  gw.contacts.delete(lidUnknown);

  // Seed chat row via sync
  const t = 1796100000;
  gw.chats.set(session.id, [
    { id: chat, name: 'Sync Target', isGroup: false, kind: 'individual', unreadCount: 0, timestamp: t, pinned: false, archived: false, muted: false },
  ]);
  gw.history.set(chat, [{ id: `false_${chat}_SYNCSEED`, from: chat, to: '15550001111@c.us', chatId: chat, body: 'seed', type: 'text', timestamp: t, fromMe: false, isGroup: false, kind: 'individual' }]);
  await link.sync('a1');

  // 1. Archive & unarchive
  assert.equal((await call('/api/wa/archive', { method: 'POST', body: { account: 'a1', chat, archive: true } })).status, 401);
  assert.equal((await call('/api/wa/archive', { method: 'POST', cookie: sup, body: { account: 'a1', chat, archive: true } })).status, 403);
  assert.deepEqual((await post('/api/wa/archive', { account: 'a1', chat, archive: true })).json, { ok: true, archive: true, synced: true });
  assert.deepEqual(link.store.archivedChats('a1'), [chat]);
  assert.deepEqual((await post('/api/wa/archive', { account: 'a1', chat, archive: false })).json, { ok: true, archive: false, synced: true });
  assert.deepEqual(link.store.archivedChats('a1'), []);
  assert.equal((await post('/api/wa/archive', { account: 'a1', chat, archive: 'yes' })).status, 400);

  // 2. Mute (custom 8h, default forever = 2145916800000, unmute null, invalid bounds)
  const eightH = clock + 8 * 3600 * 1000;
  assert.deepEqual((await post('/api/wa/mute', { account: 'a1', chat, muted: true, muteUntil: eightH })).json, { ok: true, muted: true, muteUntil: eightH, synced: true });
  assert.deepEqual(link.store.mutedChats('a1'), [chat]);
  assert.deepEqual((await post('/api/wa/mute', { account: 'a1', chat, muted: true })).json, { ok: true, muted: true, muteUntil: 2145916800000, synced: true });
  assert.deepEqual((await post('/api/wa/mute', { account: 'a1', chat, muted: false })).json, { ok: true, muted: false, muteUntil: null, synced: true });
  assert.deepEqual(link.store.mutedChats('a1'), []);
  assert.equal((await post('/api/wa/mute', { account: 'a1', chat, muted: true, muteUntil: Number.MAX_SAFE_INTEGER })).status, 400);
  assert.equal((await post('/api/wa/mute', { account: 'a1', chat, muted: true, muteUntil: 0 })).status, 400);
  assert.equal((await post('/api/wa/mute', { account: 'a1', chat, muted: true, muteUntil: 123.5 })).status, 400);

  // 3. Mark unread / read
  assert.deepEqual((await post('/api/wa/read', { account: 'a1', chat, unread: true })).json, { ok: true, unread: true, synced: true });
  assert.deepEqual(link.store.unreadChats('a1'), { [chat]: 1 });
  assert.deepEqual((await post('/api/wa/read', { account: 'a1', chat, unread: false })).json, { ok: true, unread: false, synced: true });
  assert.deepEqual(link.store.unreadChats('a1'), {});

  // 4. Labels catalog (chats=0 skips per-label /chats calls) & add/remove label on chat + LT01 -> 501
  gw.labels.set(session.id, [
    { id: '10', name: 'VIP', hexColor: '#10b981' },
    { id: '11', name: '\u200e系统内置', hexColor: '' },
  ]);
  const callsBefore = gw.calls.length;
  const catRes = await call('/api/wa/labels?account=a1&chats=0', { cookie: lin });
  assert.deepEqual([catRes.status, catRes.json], [200, { ok: true, labels: [{ id: '10', name: 'VIP', hexColor: '#10b981' }] }]);
  assert.equal(gw.calls.slice(callsBefore).filter(c => c.includes('/chats')).length, 0, 'chats=0 must skip per-label chats queries');

  assert.deepEqual((await post('/api/wa/labels/chat', { account: 'a1', chat, labelId: '10', add: true })).json, { ok: true, labelId: '10', add: true, synced: true });
  assert.deepEqual((await post('/api/wa/labels/chat', { account: 'a1', chat, labelId: '10', add: false })).json, { ok: true, labelId: '10', add: false, synced: true });
  assert.deepEqual(gw.labelOps.map(x => [x.method, x.chatId, x.labelId]), [['POST', chat, '10'], ['DELETE', chat, '10']]);
  gw.labelUnsupported = true;
  assert.equal((await post('/api/wa/labels/chat', { account: 'a1', chat, labelId: '10', add: true })).status, 501);
  gw.labelUnsupported = false;
  assert.equal((await post('/api/wa/labels/chat', { account: 'a1', chat, labelId: 'bad/id', add: true })).status, 400);

  // 5. Contact rename: @c.us direct, @lid with phone, @lid resolved via OpenWA lookup, unknown @lid -> 501, group -> 400, no PII logged
  const logsBefore = logged.length;
  assert.deepEqual((await post('/api/wa/contact/name', { account: 'a1', chat, name: 'Alice VIP' })).json, { ok: true, synced: true });
  assert.deepEqual((await post('/api/wa/contact/name', { account: 'a1', chat: lid, phone: '+1 (787) 555-0199', name: 'Bob PR' })).json, { ok: true, synced: true });
  assert.deepEqual((await post('/api/wa/contact/name', { account: 'a1', chat: lid, name: 'Carol Resolved' })).json, { ok: true, synced: true });
  assert.equal((await post('/api/wa/contact/name', { account: 'a1', chat: lidUnknown, name: 'No Phone' })).status, 501);
  assert.equal((await post('/api/wa/contact/name', { account: 'a1', chat: grp, name: 'Group Bad' })).status, 400);
  assert.equal((await post('/api/wa/contact/name', { account: 'a1', chat, name: 'x'.repeat(101) })).status, 413);
  assert.deepEqual(gw.contactNames.map(x => [x.contactId, x.body]), [
    ['15550003333@c.us', { firstName: 'Alice VIP' }],
    ['17875550199@c.us', { firstName: 'Bob PR' }],
    ['13035559876@c.us', { firstName: 'Carol Resolved' }],
  ]);
  const newLogs = logged.slice(logsBefore).join('\n');
  assert(!/Alice VIP|Bob PR|Carol Resolved|13035559876|17875550199/.test(newLogs), 'contact rename logs must not contain PII');

  // 6. Phone-side archive / mute / unread delta via syncAccount (no history refetch) + GET /api/wa/pins?live=1 states
  const histBefore = gw.calls.filter(c => c.includes('/history')).length;
  const cur0 = link.store.lastEvent();
  gw.chats.set(session.id, [
    { id: chat, name: 'Sync Target', isGroup: false, kind: 'individual', unreadCount: 3, timestamp: t, pinned: true, archived: true, muted: true, muteExpiration: eightH },
  ]);
  clock += 11000;
  await link.sync('a1');
  assert.equal(gw.calls.filter(c => c.includes('/history')).length, histBefore, 'flag-only change must not refetch history');
  await post('/api/wa/claim', { client: 'client-states-01' });
  const evs = (await feed('client-states-01', cur0)).json.events;
  assert.equal(evs.length, 1);
  assert.deepEqual(
    [evs[0].kind, evs[0].pinned, evs[0].archived, evs[0].muted, evs[0].unread, evs[0].muteExpiration],
    ['chat', true, true, true, 3, eightH]
  );
  const live = await call('/api/wa/pins?live=1', { cookie: lin });
  assert.equal(live.status, 200);
  assert.deepEqual(live.json.accounts.a1, [chat]);
  assert.deepEqual(live.json.states.a1, {
    pinned: [chat], archived: [chat], muted: [chat], unread: { [chat]: 3 }, muteExpiration: { [chat]: eightH },
  });

  // 7. Clear chat & delete chat (delete removes local chat row)
  assert.deepEqual((await post('/api/wa/chat/clear', { account: 'a1', chat })).json, { ok: true, synced: true });
  assert.deepEqual((await post('/api/wa/chat/delete', { account: 'a1', chat })).json, { ok: true, synced: true });
  assert.equal(link.store.chat('a1', chat), undefined, 'chat/delete must drop local wa chat row');
  assert.deepEqual(gw.chatOps.slice(-2).map(x => [x.op, x.chatId || x.body?.chatId]), [['clear', chat], ['delete', chat]]);
});

test('private sub-site sticker favorites: server-direct favorite, image-only upload, sha256 dedupe, send-sticker with quote & idempotency, delete, auth & PII safety', async () => {
  useSettings(good());
  const session = gwSessionOf('a1');
  session.status = 'ready';
  gw.files.length = 0;
  gw.sendMode = 'ok';
  const chat = '15550004444@c.us';
  const msgId = 'false_15550004444@c.us_STK001';
  const msgIdDup = 'false_15550004444@c.us_STK002';
  const quoteId = 'false_15550004444@c.us_ORIG99';
  const sup = await member('stk_sup', 'supervisor', null);
  const other = await member('stk_other', 'agent', 's2');
  const tech = await member('stk_tech', 'tech', null);
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x40, 0, 0, 0]), Buffer.from('WEBPVP8X'), Buffer.alloc(64, 0x2a)]);
  const png = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(48, 0x11)]);
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(48, 0x33)]);
  const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

  // Seed cached sticker media directly in wa-media-s1 (zero OpenWA fetch needed)
  const dataDir = path.join(tmp, 'main');
  const mediaDir = path.join(dataDir, 'wa-media-s1');
  fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
  for (const id of [msgId, msgIdDup]) {
    const key = crypto.createHash('sha256').update(`a1\n${chat}\n${id}`).digest('hex');
    fs.writeFileSync(path.join(mediaDir, `${key}.bin`), webp, { mode: 0o600 });
    fs.writeFileSync(path.join(mediaDir, `${key}.json`), JSON.stringify({ mime: 'image/webp', name: 'anim.webp' }), { mode: 0o600 });
  }

  // Auth guards: private to sub-site employee only
  assert.equal((await call('/api/wa/stickers')).status, 401);
  assert.equal((await call('/api/wa/stickers', { cookie: sup })).status, 403);
  assert.equal((await call('/api/wa/stickers', { cookie: other })).status, 403);
  assert.equal((await call('/api/wa/stickers', { cookie: tech })).status, 403);
  assert.equal((await call('/api/wa/stickers/favorite', { method: 'POST', cookie: lin, headers: { Origin: 'https://evil.example' }, body: { account: 'a1', chat, id: msgId } })).status, 403);

  const empty = await call('/api/wa/stickers', { cookie: lin });
  assert.deepEqual([empty.status, empty.json.ok, empty.json.max, empty.json.stickers], [200, true, 300, []]);

  // 1. Server-direct favorite + sha256 dedupe + file permission check
  const logsBefore = logged.length;
  const fav1 = await post('/api/wa/stickers/favorite', { account: 'a1', chat, id: msgId });
  assert.equal(fav1.status, 200);
  assert.equal(fav1.json.added, true);
  assert.equal(fav1.json.sticker.mime, 'image/webp');
  assert.equal(fav1.json.sticker.sha, sha(webp));
  assert.equal(fav1.json.sticker.sourceWa, msgId);
  assert.match(fav1.json.sticker.id, /^stk_[0-9a-f]{16}$/);
  const stkId = fav1.json.sticker.id;

  const stkFilePath = path.join(dataDir, 'wa-stickers-s1', `${stkId}.bin`);
  assert.equal(fs.statSync(stkFilePath).mode & 0o077, 0);

  const fav2 = await post('/api/wa/stickers/favorite', { account: 'a1', chat, id: msgIdDup });
  assert.deepEqual([fav2.status, fav2.json.added, fav2.json.sticker.id], [200, false, stkId]);

  // 2. Inline binary fetch with strict headers + validation
  const binRes = await fetch(`http://127.0.0.1:${port}${fav1.json.sticker.url}`, { headers: { Cookie: lin } });
  assert.equal(binRes.status, 200);
  assert.equal(binRes.headers.get('content-type'), 'image/webp');
  assert.equal(binRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(binRes.headers.get('content-security-policy'), "sandbox; default-src 'none'");
  assert.equal(Buffer.from(await binRes.arrayBuffer()).equals(webp), true);
  assert.equal((await call('/api/wa/sticker-file?id=../etc/passwd', { cookie: lin })).status, 400);
  assert.equal((await call('/api/wa/sticker-file?id=stk_0000000000000000', { cookie: lin })).status, 404);
  assert.equal((await call(fav1.json.sticker.url, { cookie: sup })).status, 403);

  // 3. Local image-only upload (PNG ok, duplicate PNG deduped, MP4 rejected 415, bad content-type 400, >5MB 413)
  const upload = (bytes, declared = 'image/png', content = 'application/octet-stream') =>
    fetch(`http://127.0.0.1:${port}/api/wa/stickers/upload`, {
      method: 'POST',
      headers: { 'Content-Type': content, Cookie: lin },
      body: Buffer.concat([Buffer.from(JSON.stringify({ type: declared }) + '\n'), bytes]),
    }).then(async r => ({ status: r.status, json: await r.json() }));

  clock += 5000;
  const up1 = await upload(png, 'image/png');
  assert.deepEqual([up1.status, up1.json.added, up1.json.sticker.mime], [200, true, 'image/png']);
  const upDup = await upload(png, 'image/png');
  assert.deepEqual([upDup.status, upDup.json.added, upDup.json.sticker.id], [200, false, up1.json.sticker.id]);
  assert.deepEqual([(await upload(mp4, 'video/mp4')).status, (await upload(mp4, 'image/webp')).status], [415, 415]);
  assert.equal((await upload(Buffer.from('<html>alert(1)</html>'), 'image/svg+xml')).status, 415);
  assert.equal((await upload(png, 'image/png', 'application/json')).status, 400);
  assert.equal((await upload(Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(5 * 1024 * 1024 + 16)]), 'image/png')).status, 413);

  // Newer PNG should currently appear before older WebP
  const listBefore = (await call('/api/wa/stickers', { cookie: lin })).json.stickers.map(s => s.id);
  assert.deepEqual(listBefore, [up1.json.sticker.id, stkId]);

  // 4. Send sticker with quotedMessageId, idempotency replay & conflict, instant media cache, usedAt ordering
  clock += 5000;
  const sent1 = await post('/api/wa/send-sticker', { account: 'a1', to: chat, requestId: 'stk-req-0001', stickerId: stkId, quotedMessageId: quoteId });
  assert.equal(sent1.status, 200);
  assert.equal(sent1.json.type, 'sticker');
  assert.equal(gw.files.length, 1);
  assert.deepEqual(gw.files[0], {
    route: 'send-sticker',
    key: 's1-stk-req-0001',
    chatId: chat,
    mimetype: 'image/webp',
    filename: undefined,
    caption: undefined,
    quotedMessageId: quoteId,
    sha: sha(webp),
  });
  // Idempotent replay
  const sentReplay = await post('/api/wa/send-sticker', { account: 'a1', to: chat, requestId: 'stk-req-0001', stickerId: stkId, quotedMessageId: quoteId });
  assert.deepEqual([sentReplay.status, sentReplay.json], [200, sent1.json]);
  assert.equal(gw.files.length, 1);
  // Conflicting reuse
  assert.equal((await post('/api/wa/send-sticker', { account: 'a1', to: chat, requestId: 'stk-req-0001', stickerId: up1.json.sticker.id })).status, 409);
  // Sent bytes immediately cached in /api/wa/media
  gw.calls.length = 0;
  const sentMedia = await fetch(`http://127.0.0.1:${port}/api/wa/media?account=a1&chat=${encodeURIComponent(chat)}&id=${encodeURIComponent(sent1.json.messageId)}`, { headers: { Cookie: lin } });
  assert.deepEqual([sentMedia.status, sentMedia.headers.get('content-type'), Buffer.from(await sentMedia.arrayBuffer()).equals(webp)], [200, 'image/webp', true]);
  assert.deepEqual(gw.calls, []);
  // Sent sticker bubbles to top via usedAt
  const listAfter = (await call('/api/wa/stickers', { cookie: lin })).json.stickers.map(s => s.id);
  assert.deepEqual(listAfter, [stkId, up1.json.sticker.id]);

  // Missing quoted message 404 maps to 404 quoted-message-unavailable (not 409 not-connected)
  gw.sendMode = 'quote-missing';
  const qMiss = await post('/api/wa/send-sticker', { account: 'a1', to: chat, requestId: 'stk-req-0002', stickerId: stkId, quotedMessageId: quoteId });
  assert.deepEqual([qMiss.status, qMiss.json], [404, { error: 'quoted-message-unavailable' }]);
  gw.sendMode = 'ok';

  // 5. Delete (idempotent) + cleanup of .bin file + 404 thereafter
  assert.deepEqual((await post('/api/wa/stickers/delete', { id: stkId })).json, { ok: true, id: stkId, deleted: true });
  assert.equal(fs.existsSync(stkFilePath), false);
  assert.deepEqual((await post('/api/wa/stickers/delete', { id: stkId })).json, { ok: true, id: stkId, deleted: false });
  assert.equal((await call(fav1.json.sticker.url, { cookie: lin })).status, 404);
  assert.equal((await post('/api/wa/send-sticker', { account: 'a1', to: chat, requestId: 'stk-req-0003', stickerId: stkId })).status, 404);
  // Cleanup second test sticker
  assert.deepEqual((await post('/api/wa/stickers/delete', { id: up1.json.sticker.id })).json, { ok: true, id: up1.json.sticker.id, deleted: true });

  // Log safety: zero phone digits leaked
  const stkLogs = logged.slice(logsBefore).join('\n');
  assert(!/15550004444/.test(stkLogs), 'sticker logs must not contain customer phone digits');
});

test('syncAccount and present suppress 0-message 1:1 empty chat shells while preserving groups and real chats', async () => {
  useSettings(good());
  const session = gwSessionOf('a1');
  session.status = 'ready';
  const ghostLid = '900111222333444@lid';
  const emptyStamped = '15550009911@c.us';
  const realChat = '15550009922@c.us';
  const emptyGroup = '120363099988877766@g.us';
  const t = 1796800000;
  gw.chats.set(session.id, [
    { id: ghostLid, name: 'Ghost Shell', isGroup: false, kind: 'individual', unreadCount: 0, timestamp: 0 },
    { id: emptyStamped, name: 'Cleared Shell', isGroup: false, kind: 'individual', unreadCount: 0, timestamp: t },
    { id: realChat, name: 'Real Customer', isGroup: false, kind: 'individual', unreadCount: 1, timestamp: t + 5, lastMessage: 'hello' },
    { id: emptyGroup, name: 'Empty Group', isGroup: true, kind: 'group', unreadCount: 0, timestamp: t + 2 },
  ]);
  gw.history.set(ghostLid, []);
  gw.history.set(emptyStamped, [{ id: `false_${emptyStamped}_N1`, chatId: emptyStamped, body: '', type: 'unknown', timestamp: t, fromMe: false, isGroup: false, kind: 'individual' }]);
  gw.history.set(realChat, [{ id: `false_${realChat}_M1`, from: realChat, to: '15550001111@c.us', chatId: realChat, body: 'hello', type: 'text', timestamp: t + 5, fromMe: false, isGroup: false, kind: 'individual' }]);
  gw.history.set(emptyGroup, []);
  gw.calls.length = 0;
  const cursorBefore = link.store.lastEvent();
  await link.sync('a1');

  // timestamp=0 shell must skip BEFORE /history and /contacts queries
  assert(!gw.calls.some(c => c.includes(encodeURIComponent(ghostLid))), 'timestamp=0 1:1 shell must not trigger /history or /contacts');
  assert.equal(link.store.chat('a1', ghostLid), undefined, 'timestamp=0 shell must not be stored in chat table');
  // timestamp>0 chat with 0 valid messages must also not emit sync.chat or enter chat table
  assert.equal(link.store.chat('a1', emptyStamped), undefined, '0-message 1:1 chat must not be imported');
  // Real 1:1 chat and group chat still import normally
  assert.equal(link.store.chat('a1', realChat)?.imported, 1);
  assert.equal(link.store.chat('a1', emptyGroup)?.imported, 1);

  await post('/api/wa/claim', { client: 'client-empty-guard-01' });
  const evs = (await feed('client-empty-guard-01', cursorBefore)).json.events;
  const syncedChats = evs.filter(e => e.kind === 'chat').map(e => e.chat);
  assert.deepEqual(syncedChats, [realChat, emptyGroup]);

  // Legacy historical ts=0 unread=0 1:1 sync.chat already in wa.db must be filtered by present() for all clients
  const cursorLegacy = link.store.lastEvent();
  link.store.addEvent({
    key: `legacy_ts0_${ghostLid}`,
    account: 'a1',
    name: 'sync.chat',
    at: new Date().toISOString(),
    body: JSON.stringify({ chatId: ghostLid, name: 'Legacy Ghost', phone: '18109620493', unread: 0, timestamp: 0 }),
  });
  const legacyFeed = (await feed('client-empty-guard-01', cursorLegacy)).json;
  assert.equal(legacyFeed.events.length, 0, 'legacy ts=0 unread=0 1:1 sync.chat must return null from present()');
});

test('group @mentions: /api/wa/group enriches names from /contacts, /api/wa/send rewrites @display -> @jidUser and resolves masked tokens', async () => {
  useSettings(good());
  if (!gwSessionOf('a1')) await post('/api/wa/link', { account: 'a1' });
  const session = gwSessionOf('a1');
  session.status = 'ready';
  session.phone = '15550001111';
  await call('/api/wa/status', { cookie: lin });
  const gid = '120363055566677788@g.us';
  const selfNum = '15550001111';
  gw.contacts.set('14323608942@c.us', { id: '14323608942@c.us', number: '14323608942', pushName: 'Langer' });
  gw.contacts.set('14355677812@c.us', { id: '14355677812@c.us', number: '14355677812', pushName: 'SweetPotato' });
  gw.groups.set(gid, {
    id: gid,
    name: 'Mention Test Group',
    participants: [
      { id: '14323608942@c.us', number: '14323608942', isAdmin: false, isSuperAdmin: false },
      { id: '14355677812@c.us', number: '14355677812', isAdmin: true, isSuperAdmin: true },
      ...(selfNum ? [{ id: `${selfNum}@c.us`, number: selfNum, isAdmin: false, isSuperAdmin: false }] : []),
    ],
  });

  // 1. GET /api/wa/group enriches participant names from OpenWA /contacts and marks isSelf
  const gRes = await call(`/api/wa/group?account=a1&chat=${encodeURIComponent(gid)}`, { cookie: lin });
  assert.equal(gRes.status, 200);
  const byNum = Object.fromEntries(gRes.json.participants.map(p => [p.number, p.name]));
  assert.equal(byNum['14323608942'], 'Langer');
  assert.equal(byNum['14355677812'], 'SweetPotato');
  if (selfNum) {
    const selfP = gRes.json.participants.find(p => p.number === selfNum);
    assert.equal(selfP?.isSelf, true, 'account own participant must carry isSelf=true');
  }

  // 2. POST /api/wa/send rewrites @Langer -> @14323608942 on the wire and forwards mentions JIDs to OpenWA
  gw.sends.length = 0;
  const s1 = await post('/api/wa/send', {
    account: 'a1',
    to: gid,
    text: '@Langer please check this order',
    requestId: 'req-mention-001',
    mentions: [{ id: '14323608942@c.us', display: 'Langer' }],
  });
  assert.equal(s1.status, 200);
  assert.equal(gw.sends.length, 1);
  assert.equal(gw.sends[0].body.text, '@14323608942 please check this order');
  assert.deepEqual(gw.sends[0].body.mentions, ['14323608942@c.us']);

  // 3. @所有人 keeps clean "@所有人" text while passing all participants in mentions array, and resolves masked wac_ tokens!
  const piiGuard = require('./pii-guard.cjs');
  const maskedToken1 = piiGuard.tokenizeChatId(path.join(tmp, 'main'), '14323608942@c.us');
  const maskedToken2 = piiGuard.tokenizeChatId(path.join(tmp, 'main'), '14355677812@c.us');
  const s2 = await post('/api/wa/send', {
    account: 'a1',
    to: gid,
    text: '@所有人 下午三点对账',
    requestId: 'req-mention-002',
    mentions: [
      { id: maskedToken1, display: '所有人', all: true },
      { id: maskedToken2, display: '所有人', all: true },
    ],
  });
  assert.equal(s2.status, 200);
  assert.equal(gw.sends.length, 2);
  assert.equal(gw.sends[1].body.text, '@所有人 下午三点对账');
  assert.deepEqual(gw.sends[1].body.mentions, ['14323608942@c.us', '14355677812@c.us']);

  // 4. Inbound webhook message.received preserves mentionedIds
  const cBefore = link.store.lastEvent();
  const hRes = await deliver(session.id, 'message.received', {
    id: `false_${gid}_MENTIONIN1`,
    chatId: gid,
    from: gid,
    to: '15550001111@c.us',
    author: '14323608942@c.us',
    body: '@14355677812 check materials',
    type: 'text',
    timestamp: Math.floor(clock / 1000),
    fromMe: false,
    isGroup: true,
    kind: 'group',
    mentionedIds: ['14355677812@c.us'],
  }, { key: 'hook-mention-in-1' });
  assert.equal(hRes.status, 200);
  await post('/api/wa/claim', { client: 'client-mention-check' });
  const evs = (await feed('client-mention-check', cBefore)).json.events;
  const hit = evs.find(e => e.id === `false_${gid}_MENTIONIN1`);
  assert.ok(hit, 'inbound group mention message must appear in feed');
  assert.deepEqual(hit.mentionedIds, ['14355677812@c.us']);
});

test('GET /api/wa/avatar falls back to sibling account cached avatar when migrated account gets none', async () => {
  useSettings(good());
  if (!gwSessionOf('a1')) await post('/api/wa/link', { account: 'a1' });
  gwSessionOf('a1').status = 'ready';
  const siblingChat = '239904189583560@lid';
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(320, 7)]);
  // Cache real avatar under old account a1
  gw.pictures.set(siblingChat, jpeg);
  const r1 = await fetch(`http://127.0.0.1:${port}/api/wa/avatar?account=a1&chat=${encodeURIComponent(siblingChat)}`, {
    headers: { Cookie: lin },
  });
  assert.equal(r1.status, 200);
  assert((Buffer.from(await r1.arrayBuffer())).equals(jpeg));

  // Link migrated sibling account a9 where WhatsApp hides profile picture (returns none)
  if (!gwSessionOf('a9')) await post('/api/wa/link', { account: 'a9' });
  gwSessionOf('a9').status = 'ready';
  gw.pictures.delete(siblingChat);
  const r2 = await fetch(`http://127.0.0.1:${port}/api/wa/avatar?account=a9&chat=${encodeURIComponent(siblingChat)}`, {
    headers: { Cookie: lin },
  });
  assert.equal(r2.status, 200, 'new migrated account must fall back to sibling cached avatar on disk');
  assert((Buffer.from(await r2.arrayBuffer())).equals(jpeg));

  // Durable vault rule: manual vault avatar ALWAYS overrides OpenWA with 0 upstream calls
  const avatarVault = require('./crm-avatar-vault.cjs');
  const pngManual = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(350, 8)]);
  const vaultChat = '999888777666555@lid';
  gw.pictures.set(vaultChat, jpeg);
  const rv1 = await fetch(`http://127.0.0.1:${port}/api/wa/avatar?account=a9&chat=${encodeURIComponent(vaultChat)}`, { headers: { Cookie: lin } });
  assert.equal(rv1.status, 200);
  avatarVault.saveAvatar(path.join(tmp, 'main'), { chat: vaultChat }, { bytes: pngManual, source: 'manual', by: 'lin' });
  const callsBeforeManual = gw.calls.length;
  const rv2 = await fetch(`http://127.0.0.1:${port}/api/wa/avatar?account=a9&chat=${encodeURIComponent(vaultChat)}`, { headers: { Cookie: lin } });
  assert.equal(rv2.status, 200);
  assert.equal(rv2.headers.get('content-type'), 'image/png');
  assert((Buffer.from(await rv2.arrayBuffer())).equals(pngManual));
  assert.equal(gw.calls.length, callsBeforeManual, 'manual vault avatar must short-circuit without calling OpenWA');
});
