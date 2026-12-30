// Tests of the accounts, the sessions and the data store of a sub-site.
// Run with Node 22.13 or newer:  node --test work/wa-replica/site-api.test.cjs
// Hard guard: scrub production PG16 / container env vars so running inside a prod container stays 100% isolated.
for (const envKey of [
  'WA_SCRM_PG_URL',
  'WA_SCRM_PG_ADMIN_URL',
  'WA_SCRM_PG_APP_PASSWORD',
  'WA_SCRM_PG_LIVE_DOCS',
  'WA_SCRM_V3_PG_APP_URL',
  'WA_SCRM_V3_PG_ADMIN_URL',
  'WA_SCRM_V3_PG_APP_PASSWORD',
  'WA_SCRM_SITE',
  'WA_SCRM_DATA_DIR',
  'WA_SCRM_BIND',
]) {
  delete process.env[envKey];
}
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const siteApi = require('./site-api.cjs');
const { openData } = require('./site-data.cjs');
const { PASSWORD_MIN, SESSION_IDLE_MS, SESSION_MAX_MS, LOCK_MS } = require('./site-auth.cjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-scrm-site-'));
let clock = Date.parse('2026-11-21T08:00:00Z');
const site = siteApi.create({ dir: path.join(tmp, 'main'), siteId: 's1', now: () => clock });
const server = http.createServer((req, res) => site.handle(req, res, new URL(req.url, 'http://localhost').pathname));
let port;
const PASSWORD = 'correct horse battery';
const logged = [];
for (const level of ['log', 'error']) {
  const original = console[level];
  console[level] = (...args) => { logged.push(args.join(' ')); if (!String(args[0]).startsWith('site ')) original(...args); };
}

const call = (pathname, { method = 'GET', body, cookie, headers = {}, base = `http://127.0.0.1:${port}` } = {}) =>
  fetch(base + pathname, { method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) })
    .then(async response => ({ status: response.status, setCookie: response.headers.get('set-cookie') || '', cookies: response.headers.getSetCookie(), retryAfter: response.headers.get('retry-after'), raw: await response.text() }))
    .then(result => ({ ...result, json: JSON.parse(result.raw) }));
const cookieOf = response => response.setCookie.split(';')[0];
// Creates an account whose password is already its owner's, and signs it in.
async function member(username, role, siteId) {
  const { password } = await site.auth.createUser({ username, role, name: username + ' name', site: siteId });
  const first = await call('/api/auth/login', { method: 'POST', body: { username, password } });
  assert.equal(first.status, 200);
  const changed = await call('/api/auth/password', { method: 'POST', cookie: cookieOf(first), body: { current: password, next: PASSWORD } });
  assert.equal(changed.status, 200);
  return cookieOf(first);
}

test.before(() => new Promise(resolve => server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(); })));
test.after(() => {
  server.closeAllConnections(); server.close(); site.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('status: the sub-site answers without sign-in', async () => {
  const status = await call('/api/site/status');
  assert.deepEqual([status.status, status.json], [200, { enabled: true, site: 's1' }]);
});

test('accounts: rules for names, roles and passwords; the password is not stored', async () => {
  const add = fields => site.auth.createUser({ username: 'rules', role: 'agent', name: 'Rules', site: 's1', ...fields });
  await assert.rejects(add({ username: 'ab' }), { code: 'invalid-username' });
  await assert.rejects(add({ username: 'Has Space' }), { code: 'invalid-username' });
  await assert.rejects(add({ role: 'owner' }), { code: 'invalid-role' });
  await assert.rejects(add({ site: null }), { code: 'site-required' });
  await assert.rejects(add({ name: '  ' }), { code: 'invalid-name' });
  await assert.rejects(add({ password: 'short' }), { code: 'invalid-password' });
  // eight characters are the least; the page says the same number
  assert.equal(PASSWORD_MIN, 8);
  await assert.rejects(add({ password: '1234567' }), { code: 'invalid-password' });
  assert.equal((await add({ username: 'eight', password: '12345678' })).user.username, 'eight');
  const created = await add({ username: ' Rules ' });
  assert.equal(created.user.username, 'rules');
  assert.equal(created.user.mustChangePassword, true);
  assert.match(created.password, /^[a-zA-Z2-9]{16}$/);
  await assert.rejects(add({ username: 'RULES' }), { code: 'username-taken' });
  const supervisor = await site.auth.createUser({ username: 'boss', role: 'supervisor', name: 'Boss', site: 's1' });
  assert.equal(supervisor.user.site, null, 'only an agent belongs to a sub-site');
  assert(!JSON.stringify(site.auth.listUsers()).includes('scrypt'), 'the list of accounts carries no password hash');
  const stored = fs.readFileSync(path.join(tmp, 'main', 'auth.db')).toString('latin1') + (fs.existsSync(path.join(tmp, 'main', 'auth.db-wal')) ? fs.readFileSync(path.join(tmp, 'main', 'auth.db-wal')).toString('latin1') : '');
  assert(!stored.includes(created.password) && stored.includes('scrypt$16384$8$1$'), 'the database holds a hash, not the password');
});

test('sign-in: a wrong password and an unknown account get the same answer; the cookie is HttpOnly; me returns the user', async () => {
  const { password } = await site.auth.createUser({ username: 'ana', role: 'agent', name: 'Ana', site: 's1' });
  const wrong = await call('/api/auth/login', { method: 'POST', body: { username: 'ana', password: 'not the password' } });
  const unknown = await call('/api/auth/login', { method: 'POST', body: { username: 'nobody', password: 'not the password' } });
  assert.deepEqual([wrong.status, wrong.json], [401, { error: 'invalid-credentials' }]);
  assert.deepEqual([unknown.status, unknown.json], [401, { error: 'invalid-credentials' }]);
  assert.equal(wrong.setCookie, '');
  const ok = await call('/api/auth/login', { method: 'POST', body: { username: ' ANA ', password } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json.user, { id: ok.json.user.id, username: 'ana', name: 'Ana', role: 'agent', site: 's1', extraSites: [], sites: ['s1'], mustChangePassword: true, disabled: false });
  assert.equal(ok.cookies.length, 2);
  assert.match(ok.cookies[0], /^scrm_sid=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/);
  assert.equal(ok.cookies[1], 'scrm_site=s1; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000', 'the second cookie names the employee\'s sub-site');
  const https = await call('/api/auth/login', { method: 'POST', body: { username: 'ana', password }, headers: { 'X-Forwarded-Proto': 'https' } });
  assert(https.cookies.length === 2 && https.cookies.every(cookie => cookie.endsWith('; Secure')), 'Secure when the request came over HTTPS');
  assert(!ok.raw.includes(password) && !ok.raw.includes('scrypt'));
  const me = await call('/api/auth/me', { cookie: cookieOf(ok) });
  assert.deepEqual([me.status, me.json.user.username, me.json.site], [200, 'ana', 's1']);
  assert.deepEqual((await call('/api/auth/me')).json, { error: 'not-signed-in' });
  assert.deepEqual([(await call('/api/auth/session')).status, (await call('/api/auth/session')).json], [200, { user: null, site: 's1' }], 'the page can ask without an error');
  assert.equal((await call('/api/auth/session', { cookie: cookieOf(ok) })).json.user.username, 'ana');
  assert.equal((await call('/api/auth/session', { cookie: 'scrm_sid=forged' })).json.user, null);
  assert.equal((await call('/api/auth/me', { cookie: 'scrm_sid=forged' })).status, 401);
  assert.equal((await call('/api/auth/login', { method: 'POST', body: 'username=ana', headers: { 'Content-Type': 'text/plain' } })).status, 400);
});

test('a temporary password must be changed first; the change ends the other sessions', async () => {
  const { password } = await site.auth.createUser({ username: 'ben', role: 'agent', name: 'Ben', site: 's1' });
  const one = cookieOf(await call('/api/auth/login', { method: 'POST', body: { username: 'ben', password } }));
  const two = cookieOf(await call('/api/auth/login', { method: 'POST', body: { username: 'ben', password } }));
  assert.deepEqual((await call('/api/data', { cookie: one })).json, { error: 'password-change-required' });
  assert.equal((await call('/api/data', { method: 'PUT', cookie: one, body: { baseVersion: 0, set: { a: 1 } } })).status, 403);
  const change = body => call('/api/auth/password', { method: 'POST', cookie: one, body });
  assert.deepEqual([(await change({ current: 'wrong password!', next: PASSWORD })).status, (await change({ current: password, next: 'short' })).json.error, (await change({ current: password, next: password })).json.error], [401, 'invalid-password', 'invalid-password']);
  const changed = await change({ current: password, next: PASSWORD });
  assert.deepEqual([changed.status, changed.json.user.mustChangePassword], [200, false]);
  assert.equal((await call('/api/data', { cookie: one })).status, 200, 'the session that changed the password stays');
  assert.equal((await call('/api/auth/me', { cookie: two })).status, 401, 'the other session ended');
  assert.equal((await call('/api/auth/login', { method: 'POST', body: { username: 'ben', password } })).status, 401, 'the temporary password no longer works');
  assert.equal((await call('/api/auth/password', { method: 'POST', body: { current: PASSWORD, next: PASSWORD + '!' } })).status, 401, 'not without a session');
});

test('five failed sign-ins lock the account for five minutes, also for the right password', async () => {
  await member('cleo', 'agent', 's1');
  const attempt = password => call('/api/auth/login', { method: 'POST', body: { username: 'cleo', password } });
  for (let i = 0; i < 5; i++) assert.equal((await attempt('wrong password ' + i)).status, 401);
  const locked = await attempt(PASSWORD);
  assert.deepEqual([locked.status, locked.json, locked.retryAfter], [429, { error: 'too-many-attempts', retryAfter: 300 }, '300']);
  clock += LOCK_MS - 1000;
  assert.equal((await attempt(PASSWORD)).status, 429);
  clock += 2000;
  assert.equal((await attempt(PASSWORD)).status, 200);
  for (let i = 0; i < 4; i++) await attempt('wrong again ' + i);
  assert.equal((await attempt(PASSWORD)).status, 200, 'a success clears the count');
});

test('sessions end: after seven idle days, after thirty days, on sign-out, when the account is disabled or reset', async () => {
  const idle = await member('dana', 'agent', 's1');
  clock += SESSION_IDLE_MS - 60000;
  assert.equal((await call('/api/auth/me', { cookie: idle })).status, 200, 'used within seven days: still valid');
  clock += SESSION_IDLE_MS + 1000;
  assert.equal((await call('/api/auth/me', { cookie: idle })).status, 401, 'seven idle days');
  const long = cookieOf(await call('/api/auth/login', { method: 'POST', body: { username: 'dana', password: PASSWORD } }));
  for (let day = 0; day < 29; day += 5) { clock += 5 * 24 * 60 * 60 * 1000; assert.equal((await call('/api/auth/me', { cookie: long })).status, 200, 'day ' + (day + 5)); }
  clock += SESSION_MAX_MS - 29 * 24 * 60 * 60 * 1000;
  assert.equal((await call('/api/auth/me', { cookie: long })).status, 401, 'thirty days at most');
  const out = cookieOf(await call('/api/auth/login', { method: 'POST', body: { username: 'dana', password: PASSWORD } }));
  const signedOut = await call('/api/auth/logout', { method: 'POST', cookie: out, body: {} });
  assert.deepEqual(signedOut.cookies, ['scrm_sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0', 'scrm_site=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0']);
  assert.equal((await call('/api/auth/me', { cookie: out })).status, 401);
  const disabled = cookieOf(await call('/api/auth/login', { method: 'POST', body: { username: 'dana', password: PASSWORD } }));
  site.auth.setDisabled('dana', true);
  assert.equal((await call('/api/auth/me', { cookie: disabled })).status, 401);
  assert.equal((await call('/api/auth/login', { method: 'POST', body: { username: 'dana', password: PASSWORD } })).status, 401, 'a disabled account cannot sign in');
  site.auth.setDisabled('dana', false);
  const reset = cookieOf(await call('/api/auth/login', { method: 'POST', body: { username: 'dana', password: PASSWORD } }));
  const { password } = await site.auth.resetPassword('dana');
  assert.equal((await call('/api/auth/me', { cookie: reset })).status, 401, 'a reset ends the sessions');
  assert.equal((await call('/api/auth/login', { method: 'POST', body: { username: 'dana', password } })).json.user.mustChangePassword, true);
});

test('data: saved by key with a version; a save based on an old version is refused; split fields are put together', async () => {
  const cookie = await member('eli', 'agent', 's1');
  const put = body => call('/api/data', { method: 'PUT', cookie, body });
  assert.deepEqual((await call('/api/data', { cookie })).json, { version: 0, data: {} });
  const first = await put({ baseVersion: 0, set: { customers: [{ id: 'c1', name: '张伟' }], 'messages/c1': [{ id: 'm1', text: 'Hola' }], 'messages/c2': [], settings: { tone: 'casual' } } });
  assert.deepEqual([first.status, first.json], [200, { version: 1 }]);
  assert.deepEqual((await call('/api/data', { cookie })).json, { version: 1, data: { customers: [{ id: 'c1', name: '张伟' }], messages: { c1: [{ id: 'm1', text: 'Hola' }], c2: [] }, settings: { tone: 'casual' } } });
  const stale = await put({ baseVersion: 0, set: { customers: [] } });
  assert.deepEqual([stale.status, stale.json], [409, { error: 'version-conflict', version: 1 }]);
  assert.equal((await call('/api/data', { cookie })).json.data.customers.length, 1, 'a refused save changes nothing');
  assert.deepEqual((await put({ baseVersion: 1, set: { 'messages/c1': [{ id: 'm1', text: 'Hola' }, { id: 'm2', text: 'Gracias' }] }, remove: ['messages/c2', 'settings'] })).json, { version: 2 });
  assert.deepEqual((await call('/api/data', { cookie })).json.data, { customers: [{ id: 'c1', name: '张伟' }], messages: { c1: [{ id: 'm1', text: 'Hola' }, { id: 'm2', text: 'Gracias' }] } });
  // ID-keyed lists (customers) can be split per customer id and read back as an array; generic lists cannot
  assert.deepEqual((await put({ baseVersion: 2, set: { 'customers/c9': { id: 'c9', name: '李四' } } })).json, { version: 3 });
  assert.deepEqual((await call('/api/data', { cookie })).json.data.customers, [{ id: 'c1', name: '张伟' }, { id: 'c9', name: '李四' }]);
  assert.deepEqual((await put({ baseVersion: 3, remove: ['customers/c9'] })).json, { version: 4 });
  assert.deepEqual((await call('/api/data', { cookie })).json.data.customers, [{ id: 'c1', name: '张伟' }]);
  assert.deepEqual((await put({ baseVersion: 4, set: { tags: [{ id: 't1' }] } })).json, { version: 5 });
  assert.deepEqual((await put({ baseVersion: 5, set: { 'tags/t9': {} } })).json, { error: 'key-conflict' }, 'a generic list cannot be saved in parts');
  // saveId makes retrying the exact same write idempotent when a 200 response dropped, while still rejecting true concurrent conflicts
  assert.deepEqual((await put({ baseVersion: 5, saveId: 'save-idem-0001', set: { messages: {} } })).json, { version: 6 }, 'a whole value replaces the parts');
  assert.deepEqual((await put({ baseVersion: 5, saveId: 'save-idem-0001', set: { messages: {} } })).json, { version: 6 }, 'retrying the same saveId replays version 6 instead of 409');
  assert.deepEqual((await call('/api/data', { cookie })).json.data.messages, {});
  assert.deepEqual((await put({ baseVersion: 6, remove: ['messages', 'tags'] })).json, { version: 7 });
  assert.equal((await put({ baseVersion: 5, saveId: 'save-idem-0001', set: { messages: {} } })).status, 409, 'once another write moves version forward, the old saveId conflicts');
  assert.equal('messages' in (await call('/api/data', { cookie })).json.data, false);
  // a map that was saved whole is split when one of its parts is saved or removed
  assert.deepEqual((await put({ baseVersion: 7, set: { activities: { c1: ['a'], c2: ['b'], c3: ['c'] } } })).json, { version: 8 });
  assert.deepEqual((await put({ baseVersion: 8, set: { 'activities/c2': ['b', 'b2'] } })).json, { version: 9 });
  assert.deepEqual((await put({ baseVersion: 9, remove: ['activities/c3'] })).json, { version: 10 });
  assert.deepEqual((await call('/api/data', { cookie })).json.data.activities, { c1: ['a'], c2: ['b', 'b2'] });
  assert.deepEqual((await put({ baseVersion: 10, set: { odd: { 'not a key': 1 } } })).json, { version: 11 });
  assert.deepEqual((await put({ baseVersion: 11, set: { 'odd/x': 1 } })).json, { error: 'key-conflict' }, 'entry names that cannot be keys keep the field whole');
  assert.deepEqual((await put({ baseVersion: 11, remove: ['odd', 'activities'] })).json, { version: 12 });
  assert.deepEqual(site.data.lastSaves(2).map(save => [save.version, save.by, save.keys]), [[12, 'eli', 'odd activities'], [11, 'eli', 'odd']]);
});

test('data: delta sync (?since=v) returns only keys changed since that version and falls back to full snapshot after purge', async () => {
  const cookie = await member('eli-delta', 'agent', 's1');
  const put = body => call('/api/data', { method: 'PUT', cookie, body });
  const base = (await call('/api/data', { cookie })).json.version;
  // Same version -> empty delta
  assert.deepEqual((await call(`/api/data?since=${base}`, { cookie })).json, { version: base, delta: true, changed: {}, removed: [] });
  // Two saves: add customer & messages, then edit note and remove temp key
  assert.equal((await put({ baseVersion: base, set: { 'customers/cd1': { id: 'cd1', name: 'A' }, 'messages/cd1': [{ id: 'm1', text: 'hi' }], tempKey: 'x' } })).status, 200);
  assert.equal((await put({ baseVersion: base + 1, set: { 'customers/cd1': { id: 'cd1', name: 'A2' } }, remove: ['tempKey'] })).status, 200);
  const delta = (await call(`/api/data?since=${base}`, { cookie })).json;
  assert.equal(delta.version, base + 2);
  assert.equal(delta.delta, true);
  assert.deepEqual(delta.changed['customers/cd1'], { id: 'cd1', name: 'A2' });
  assert.deepEqual(delta.changed['messages/cd1'], [{ id: 'm1', text: 'hi' }]);
  assert(delta.removed.includes('tempKey'));
  // Purge forces full snapshot fallback (delta: false) across that version boundary
  assert.equal((await put({ baseVersion: base + 2, set: { priceList: { file: 'p.csv', rows: [] } } })).status, 200);
  assert.equal((await call('/api/data', { method: 'DELETE', cookie, body: { baseVersion: base + 3, field: 'priceList' } })).status, 200);
  const snap = (await call(`/api/data?since=${base + 2}`, { cookie })).json;
  assert.equal(snap.version, base + 4);
  assert.equal(snap.delta, false);
  assert.equal(typeof snap.data, 'object');
  assert.equal('priceList' in snap.data, false);
  // Malformed ?since queries are rejected cleanly
  assert.equal((await call('/api/data?since=-1', { cookie })).status, 400);
  assert.equal((await call('/api/data?since=abc', { cookie })).status, 400);
  assert.equal((await call(`/api/data?since=${base}&fields=customers`, { cookie })).status, 400);
  // Clean up test keys so subsequent tests on s1 see a clean state
  assert.equal((await put({ baseVersion: base + 4, remove: ['customers/cd1', 'messages/cd1'] })).status, 200);
});

test('data: the price list can be taken out for good — its rows, its name in the log of saves and what it left in the files; only the sub-site\'s employee may, and only for a field meant for it', async () => {
  const cookie = await member('kai', 'agent', 's1');
  const send = (method, body, options = {}) => call('/api/data', { method, cookie, body, ...options });
  const files = () => ['', '-wal', '-shm'].map(ending => path.join(tmp, 'main', 'site-s1.db' + ending)).filter(file => fs.existsSync(file)).map(file => fs.readFileSync(file).toString('latin1')).join('');
  const start = (await call('/api/data', { cookie })).json.version;
  // a list is saved, then replaced by another in a save that also changes something else
  assert.deepEqual((await send('PUT', { baseVersion: start, set: { priceList: { file: 'prices-FIRST-7781.xlsx', rows: [['PRICE-MARK-ALPHA-7781', 40]] } } })).json, { version: start + 1 });
  assert.deepEqual((await send('PUT', { baseVersion: start + 1, set: { priceList: { file: 'prices-SECOND-7782.xlsx', rows: [['PRICE-MARK-BETA-7782', 55]] }, keep: 'stays' } })).json, { version: start + 2 });
  assert(files().includes('PRICE-MARK-BETA-7782') && files().includes('priceList'), 'before: the list is in the files');
  assert.deepEqual(site.data.lastSaves(2).map(save => save.keys), ['priceList keep', 'priceList']);
  // a removal based on an old version is refused and changes nothing
  assert.deepEqual((await send('DELETE', { baseVersion: start, field: 'priceList' })).json, { error: 'version-conflict', version: start + 2 });
  assert.equal((await call('/api/data', { cookie })).json.data.priceList.rows.length, 1);
  // taken out: gone from the data, the rest untouched, and the version moves on
  const purged = await send('DELETE', { baseVersion: start + 2, field: 'priceList' });
  assert.deepEqual([purged.status, purged.json], [200, { version: start + 3 }]);
  const after = (await call('/api/data', { cookie })).json;
  assert.deepEqual([after.version, 'priceList' in after.data, after.data.keep], [start + 3, false, 'stays']);
  // the log of saves: the entry that named only the list is gone, the other one no longer names it, the removal names nothing
  const log = site.data.lastSaves(10000);
  assert.deepEqual(log.slice(0, 2).map(save => [save.version, save.by, save.keys]), [[start + 3, 'kai', ''], [start + 2, 'kai', 'keep']]);
  assert.deepEqual([log.some(save => save.version === start + 1), log.some(save => save.keys.includes('priceList'))], [false, false]);
  // the files: neither list, neither file name, not even the name of the field
  for (const word of ['PRICE-MARK-ALPHA-7781', 'PRICE-MARK-BETA-7782', 'prices-FIRST-7781', 'prices-SECOND-7782', 'priceList']) assert.equal(files().includes(word), false, word + ' is still in the files');
  assert(files().includes('stays'), 'what was kept is still there');
  // once more with nothing to remove: fine; and saving goes on
  assert.deepEqual((await send('DELETE', { baseVersion: start + 3, field: 'priceList' })).json, { version: start + 4 });
  assert.deepEqual((await send('PUT', { baseVersion: start + 4, set: { keep: 'changed' }, remove: [] })).json, { version: start + 5 });
  // only a field that is meant for it, in a well-formed request
  for (const body of [{ baseVersion: start + 5, field: 'customers' }, { baseVersion: start + 5, field: 'keep' }, { baseVersion: start + 5, field: 'priceList/1' }, { baseVersion: start + 5, field: 5 }, { baseVersion: start + 5 }, { baseVersion: 'x', field: 'priceList' }, { field: 'priceList' }]) {
    assert.deepEqual((await send('DELETE', body)).json, { error: 'invalid-request' }, JSON.stringify(body));
  }
  // only the sub-site's employee
  const supervisor = await member('lea', 'supervisor'), other = await member('max', 'agent', 's2');
  assert.deepEqual((await send('DELETE', { baseVersion: start + 5, field: 'priceList' }, { cookie: supervisor })).json, { error: 'read-only' });
  assert.deepEqual((await send('DELETE', { baseVersion: start + 5, field: 'priceList' }, { cookie: other })).json, { error: 'forbidden' });
  assert.equal((await send('DELETE', { baseVersion: start + 5, field: 'priceList' }, { cookie: '' })).status, 401);
  assert.equal((await send('DELETE', { baseVersion: start + 5, field: 'priceList' }, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.deepEqual([(await call('/api/data', { cookie })).json.version, (await call('/api/data', { cookie })).json.data.keep], [start + 5, 'changed'], 'the refused requests changed nothing');
  // nothing of a removal is written to the server's log
  assert.equal(logged.some(line => /purge|priceList|price/i.test(line)), false);
});

test('data: malformed saves are refused and change nothing', async () => {
  const cookie = await member('finn', 'agent', 's1');
  const version = (await call('/api/data', { cookie })).json.version;
  const refused = async (body, status, error, headers) => { const r = await call('/api/data', { method: 'PUT', cookie, body, headers }); assert.deepEqual([r.status, r.json.error], [status, error], JSON.stringify(body).slice(0, 80)); };
  await refused({ set: { a: 1 } }, 400, 'invalid-request');
  await refused({ baseVersion: String(version), set: { a: 1 } }, 400, 'invalid-request');
  await refused({ baseVersion: version }, 400, 'invalid-request');
  await refused({ baseVersion: version, set: [] }, 400, 'invalid-request');
  await refused({ baseVersion: version, set: { 'bad key': 1 } }, 400, 'invalid-request');
  await refused({ baseVersion: version, set: { 'a/b/c': 1 } }, 400, 'invalid-request');
  await refused({ baseVersion: version, set: { '../x': 1 } }, 400, 'invalid-request');
  await refused({ baseVersion: version, set: { a: 1 }, remove: ['a'] }, 400, 'invalid-request');
  await refused({ baseVersion: version, set: { a: 1 }, remove: 'a' }, 400, 'invalid-request');
  await refused({ baseVersion: version, set: { big: 'x'.repeat(2 * 1024 * 1024) } }, 413, 'too-long');
  await refused('[1]', 400, 'invalid-request');
  await refused('not json', 400, 'invalid-request');
  await refused('{"baseVersion":0,"set":{"a":1}}', 400, 'invalid-request', { 'Content-Type': 'text/plain' });
  assert.equal((await call('/api/data', { cookie })).json.version, version);
});

test('access: only the sub-site\'s own employee writes; supervisors and administrators read; others are refused', async () => {
  const owner = await member('gus', 'agent', 's1');
  const other = await member('hana', 'agent', 's2');
  const supervisor = await member('ivo', 'supervisor');
  const admin = await member('joy', 'admin');
  const version = (await call('/api/data', { cookie: owner })).json.version;
  assert.equal((await call('/api/data', { method: 'PUT', cookie: owner, body: { baseVersion: version, set: { note: 'mine' } } })).status, 200);
  for (const cookie of [supervisor, admin]) {
    assert.equal((await call('/api/data', { cookie })).json.data.note, 'mine');
    assert.deepEqual((await call('/api/data', { method: 'PUT', cookie, body: { baseVersion: version + 1, set: { note: 'changed' } } })).json, { error: 'read-only' });
  }
  assert.deepEqual((await call('/api/data', { cookie: other })).json, { error: 'forbidden' });
  assert.deepEqual((await call('/api/data', { method: 'PUT', cookie: other, body: { baseVersion: version + 1, set: { note: 'x' } } })).json, { error: 'forbidden' });
  assert.equal((await call('/api/data')).status, 401);
  assert.equal((await call('/api/data', { cookie: owner })).json.data.note, 'mine');
  const crossSite = await call('/api/data', { method: 'PUT', cookie: owner, body: { baseVersion: version + 1, set: { note: 'x' } }, headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.deepEqual([crossSite.status, crossSite.json], [403, { error: 'forbidden' }]);
  assert.equal((await call('/api/data', { method: 'PATCH', cookie: owner })).status, 405);
  assert.equal((await call('/api/auth/unknown')).status, 404);
});

test('several sub-sites on one set of accounts: signing in names the employee\'s sub-site; each sub-site checks the session itself; a write to the accounts waits for another server', async () => {
  // a second sub-site: its own server on the same data folder
  const second = siteApi.create({ dir: path.join(tmp, 'main'), siteId: 's2', now: () => clock });
  const secondServer = http.createServer((req, res) => second.handle(req, res, new URL(req.url, 'http://localhost').pathname));
  await new Promise(resolve => secondServer.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${secondServer.address().port}`;
  const names = site => `scrm_site=${site}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`;
  try {
    // an employee of the second sub-site signs in at the first: the second cookie names their own
    const { password } = await site.auth.createUser({ username: 'nora', role: 'agent', name: 'Nora', site: 's2' });
    const first = await call('/api/auth/login', { method: 'POST', body: { username: 'nora', password } });
    assert.equal(first.cookies[1], names('s2'));
    const nora = cookieOf(first);
    assert.equal((await call('/api/auth/password', { method: 'POST', cookie: nora, body: { current: password, next: PASSWORD } })).status, 200);
    // the session holds at both; the data of a sub-site is for its own employee
    assert.deepEqual([(await call('/api/auth/session', { cookie: nora })).json.site, (await call('/api/auth/session', { cookie: nora, base })).json.site], ['s1', 's2']);
    assert.deepEqual([(await call('/api/data', { cookie: nora })).json, (await call('/api/data', { cookie: nora, base })).json], [{ error: 'forbidden' }, { version: 0, data: {} }]);
    assert.deepEqual((await call('/api/data', { method: 'PUT', cookie: nora, base, body: { baseVersion: 0, set: { note: 'of s2' } } })).json, { version: 1 });
    const gus = cookieOf(await call('/api/auth/login', { method: 'POST', body: { username: 'gus', password: PASSWORD } }));
    assert.deepEqual([(await call('/api/data', { cookie: gus, base })).json, (await call('/api/data', { cookie: gus })).json.data.note], [{ error: 'forbidden' }, 'mine']);
    // a supervisor reads both and writes neither; signing in as one takes the cookie away
    const boss = await call('/api/auth/login', { method: 'POST', body: { username: 'ivo', password: PASSWORD } });
    assert.equal(boss.cookies[1], 'scrm_site=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    assert.deepEqual([(await call('/api/data', { cookie: cookieOf(boss) })).json.data.note, (await call('/api/data', { cookie: cookieOf(boss), base })).json.data.note], ['mine', 'of s2']);
    assert.deepEqual((await call('/api/data', { method: 'PUT', cookie: cookieOf(boss), base, body: { baseVersion: 1, set: { note: 'x' } } })).json, { error: 'read-only' });
    // asking who is signed in gives an employee the cookie again when it is gone or names another sub-site — only then
    const asked = cookie => call('/api/auth/session', { cookie }).then(answer => answer.cookies);
    assert.deepEqual(await asked(nora), [names('s2')]);
    assert.deepEqual(await asked(nora + '; scrm_site=s1'), [names('s2')]);
    assert.deepEqual(await asked(nora + '; scrm_site=s2'), []);
    assert.deepEqual(await asked(cookieOf(boss) + '; scrm_site=s2'), [], 'a supervisor\'s is left as it is');
    assert.deepEqual(await asked('scrm_site=s2'), [], 'nobody is signed in');
    assert.deepEqual((await call('/api/auth/session', { cookie: nora, headers: { 'X-Forwarded-Proto': 'https' } })).cookies, [names('s2') + '; Secure']);
    // signing out at one sub-site ends the session at the other
    assert.equal((await call('/api/auth/logout', { method: 'POST', cookie: nora, base, body: {} })).status, 200);
    assert.equal((await call('/api/auth/me', { cookie: nora })).status, 401);
    // another server (or the administration tool) is in the middle of a write to the accounts: a write here waits for it
    const accounts = path.join(tmp, 'main', 'auth.db');
    const holder = spawn(process.execPath, ['-e', "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]); db.exec('BEGIN IMMEDIATE'); console.log('held'); setTimeout(() => { db.exec('COMMIT'); db.close(); }, 1500);", accounts], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise(resolve => holder.stdout.once('data', resolve));
    const probe = new (require('node:sqlite').DatabaseSync)(accounts);
    assert.throws(() => probe.exec('BEGIN IMMEDIATE'), /locked/, 'the other writer holds the file at this moment');
    probe.close();
    assert.equal((await site.auth.createUser({ username: 'waits', role: 'agent', name: 'Waits', site: 's1' })).user.username, 'waits');
    await new Promise(resolve => holder.once('exit', resolve));
  } finally {
    secondServer.closeAllConnections(); secondServer.close(); second.close();
  }
});

test('the supervisor page\'s questions: the sub-sites and their employees; only some fields of a sub-site\'s data; each read by someone else than the employee leaves a line', async () => {
  const [gus, ivo, joy] = await Promise.all(['gus', 'ivo', 'joy'].map(async username => cookieOf(await call('/api/auth/login', { method: 'POST', body: { username, password: PASSWORD } }))));
  // the list: every sub-site that has an employee, with the employees' names; not for an employee, not without sign-in
  const list = await call('/api/auth/sites', { cookie: ivo });
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.sites.map(entry => entry.site), [...list.json.sites.map(entry => entry.site)].sort(), 'in the order of the names');
  assert.deepEqual(list.json.sites.find(entry => entry.site === 's2').employees, [{ username: 'hana', name: 'hana name', disabled: false }, { username: 'max', name: 'max name', disabled: false }, { username: 'nora', name: 'Nora', disabled: false }]);
  assert(list.json.sites.find(entry => entry.site === 's1').employees.some(employee => employee.username === 'dana' && employee.name === 'dana name'));
  assert(!JSON.stringify(list.json).includes('ivo') && !JSON.stringify(list.json).includes('joy') && !list.raw.includes('scrypt'), 'supervisors and administrators are no employees; no password hash');
  assert.deepEqual((await call('/api/auth/sites', { cookie: joy })).json, list.json, 'an administrator gets the same');
  site.auth.setDisabled('max', true);
  assert.equal((await call('/api/auth/sites', { cookie: ivo })).json.sites.find(entry => entry.site === 's2').employees.find(employee => employee.username === 'max').disabled, true);
  site.auth.setDisabled('max', false);
  assert.deepEqual([(await call('/api/auth/sites', { cookie: gus })).json, (await call('/api/auth/sites')).status, (await call('/api/auth/sites', { method: 'POST', cookie: ivo, body: {} })).status], [{ error: 'forbidden' }, 401, 405]);
  // only some fields: the others are left out, a split field comes back whole, a field that is not there is simply missing
  const version = (await call('/api/data', { cookie: gus })).json.version;
  assert.equal((await call('/api/data', { method: 'PUT', cookie: gus, body: { baseVersion: version, set: { customers: [{ id: 'c1' }], tasks: [], 'messages/c1': [{ id: 'm1' }], 'messages/c2': [] } } })).status, 200);
  const some = await call('/api/data?fields=customers,tasks,nothing', { cookie: ivo });
  assert.deepEqual([some.status, some.json], [200, { version: version + 1, data: { customers: [{ id: 'c1' }], tasks: [] } }]);
  assert.deepEqual((await call('/api/data?fields=messages', { cookie: gus })).json.data, { messages: { c1: [{ id: 'm1' }], c2: [] } });
  const whole = (await call('/api/data', { cookie: ivo })).json.data;
  assert(['customers', 'messages', 'note', 'tasks'].every(field => field in whole) && Object.keys(whole).length > 4, 'without the question everything comes, as before');
  for (const fields of ['', 'customers,', 'messages/c1', 'a b', '1st', 'x'.repeat(41), Array.from({ length: 21 }, (_, i) => 'f' + i).join(',')]) {
    assert.deepEqual((await call('/api/data?fields=' + encodeURIComponent(fields), { cookie: ivo })).json, { error: 'invalid-request' }, JSON.stringify(fields));
  }
  assert.deepEqual((await call('/api/data?fields=customers', { cookie: await member('olga', 'agent', 's2') })).json, { error: 'forbidden' }, 'not for an employee of another sub-site');
  // a field or a part called like something every object has, or like something special, is a name like any other:
  // it is in the document as it was saved, and reading the document touches nothing else
  const odd = (await call('/api/data', { cookie: gus })).json.version;
  assert.equal((await call('/api/data', { method: 'PUT', cookie: gus, body: { baseVersion: odd, set: { 'constructor/keys': 1, 'messages/__proto__': [{ id: 'odd' }], toString: 'a field' } } })).status, 200);
  const read = (await call('/api/data', { cookie: ivo })).raw;
  for (const part of ['"constructor":{"keys":1}', '"__proto__":[{"id":"odd"}]', '"toString":"a field"']) assert(read.includes(part), part);
  assert.deepEqual([typeof Object.keys, Object.keys({ a: 1 }), {}.id, String({})], ['function', ['a'], undefined, '[object Object]'], 'nothing but the document was touched');
  assert.deepEqual((await call('/api/data?fields=constructor,toString', { cookie: ivo })).json.data, { constructor: { keys: 1 }, toString: 'a field' });
  assert.equal((await call('/api/data', { method: 'PUT', cookie: gus, body: { baseVersion: odd + 1, remove: ['constructor/keys', 'messages/__proto__', 'toString'] } })).status, 200, 'and saving goes on');
  assert.deepEqual(Object.keys((await call('/api/data', { cookie: gus })).json.data.messages), ['c1', 'c2']);
  // the lines: one for each read of a supervisor or an administrator, none for the employee's own
  const reads = logged.filter(line => line.startsWith('site data read '));
  assert(reads.includes('site data read user=ivo role=supervisor site=s1 fields=customers,tasks,nothing') && reads.includes('site data read user=ivo role=supervisor site=s1 fields=all') && reads.includes('site data read user=joy role=admin site=s1 fields=all'), reads.join('\n'));
  assert(!reads.some(line => line.includes('user=gus')), 'the employee\'s own reads leave no line');
});

test('accounts from the supervisor page: the list; a new supervisor with a temporary or a given password; a new temporary password; an account off and on — for supervisors and administrators, never their own account, an administrator\'s only as an administrator, each action in the log', async () => {
  const signIn = async username => cookieOf(await call('/api/auth/login', { method: 'POST', body: { username, password: PASSWORD } }));
  const [gus, ivo, joy] = [await signIn('gus'), await signIn('ivo'), await signIn('joy')];
  const send = (pathname, cookie, body) => call(pathname, { method: 'POST', cookie, body });
  const count = async () => (await call('/api/auth/users', { cookie: ivo })).json.users.length;
  // the list: every account with its role, its sub-site and its state — and nothing of a password
  const list = await call('/api/auth/users', { cookie: ivo });
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.users.find(user => user.username === 'gus'), { username: 'gus', name: 'gus name', role: 'agent', site: 's1', extraSites: [], sites: ['s1'], mustChangePassword: false, disabled: false });
  assert.deepEqual(list.json.users.find(user => user.username === 'joy'), { username: 'joy', name: 'joy name', role: 'admin', site: null, extraSites: [], sites: [], mustChangePassword: false, disabled: false });
  assert(!list.raw.includes('scrypt') && !/"(password|id|token)[a-z_]*":/i.test(list.raw), 'no password, no hash, no number of a row');
  assert.deepEqual((await call('/api/auth/users', { cookie: joy })).json, list.json, 'an administrator gets the same');
  assert.deepEqual([(await call('/api/auth/users', { cookie: gus })).json, (await call('/api/auth/users')).status], [{ error: 'forbidden' }, 401]);
  // only an administrator may create a supervisor; a supervisor trying gets 403
  assert.deepEqual([(await send('/api/auth/users', ivo, { username: 'pia', name: 'Pia P', role: 'supervisor' })).status, (await send('/api/auth/users', ivo, { username: 'pia', name: 'Pia P', role: 'supervisor' })).json], [403, { error: 'forbidden' }]);
  // a new supervisor without a password: a temporary one comes back, once, and has to be changed
  const made = await send('/api/auth/users', joy, { username: ' Pia ', name: ' Pia P ', role: 'supervisor' });
  assert.deepEqual([made.status, made.json.user, made.json.password.length], [200, { username: 'pia', name: 'Pia P', role: 'supervisor' }, 16]);
  const first = await call('/api/auth/login', { method: 'POST', body: { username: 'pia', password: made.json.password } });
  assert.deepEqual([first.status, first.json.user.mustChangePassword, first.json.user.site, first.json.user.role], [200, true, null, 'supervisor']);
  assert.equal((await call('/api/auth/users', { cookie: cookieOf(first) })).status, 403, 'not before the temporary password is changed');
  // with a password: it is the account's own, it does not come back, and the supervisor is one at once
  const own = await send('/api/auth/users', joy, { username: 'quin', name: 'Quin', role: 'supervisor', password: 'quin-own-password' });
  assert.deepEqual([own.status, own.json], [200, { user: { username: 'quin', name: 'Quin', role: 'supervisor' } }]);
  const quin = await call('/api/auth/login', { method: 'POST', body: { username: 'quin', password: 'quin-own-password' } });
  assert.deepEqual([quin.status, quin.json.user.mustChangePassword, (await call('/api/auth/sites', { cookie: cookieOf(quin) })).status], [200, false, 200]);
  // what is refused makes nothing
  const before = await count();
  for (const [body, error, status] of [
    [{ username: 'ab', name: 'Short', role: 'supervisor' }, 'invalid-username', 400],
    [{ username: 'pia', name: 'Again', role: 'supervisor' }, 'username-taken', 409],
    [{ username: 'rita', name: '  ', role: 'supervisor' }, 'invalid-name', 400],
    [{ username: 'rita', name: 'x'.repeat(61), role: 'supervisor' }, 'invalid-name', 400],
    [{ username: 'rita', name: 'Rita', role: 'supervisor', password: 'short' }, 'invalid-password', 400],
    [{ username: 'rita', name: 'Rita', role: 'supervisor', password: 12345678 }, 'invalid-password', 400],
    [{ username: 'rita', name: 'Rita', role: 'admin' }, 'invalid-role', 400],
    [{ username: 'rita', name: 'Rita', role: 'agent' }, 'invalid-role', 400],
    [{ username: 'rita', name: 'Rita' }, 'invalid-role', 400],
    [{ username: ['rita'], name: 'Rita', role: 'supervisor' }, 'invalid-request', 400],
    [{ username: 'rita', name: { a: 1 }, role: 'supervisor' }, 'invalid-request', 400],
  ]) {
    const answer = await send('/api/auth/users', joy, body);
    assert.deepEqual([answer.status, answer.json], [status, { error }], JSON.stringify(body));
  }
  assert.deepEqual([(await send('/api/auth/users', gus, { username: 'rita', name: 'Rita', role: 'supervisor' })).json, (await call('/api/auth/users', { method: 'POST', body: { username: 'rita', name: 'Rita', role: 'supervisor' } })).status], [{ error: 'forbidden' }, 401]);
  const crossSite = await call('/api/auth/users', { method: 'POST', cookie: joy, body: { username: 'rita', name: 'Rita', role: 'supervisor' }, headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.deepEqual([crossSite.status, await count()], [403, before], 'a page of another site makes no account with a supervisor\'s cookie');
  // a new temporary password: the old password and the sessions end
  const reset = await send('/api/auth/users/reset', ivo, { username: ' GUS ' });
  assert.deepEqual([reset.status, reset.json.user, reset.json.password.length], [200, { username: 'gus', name: 'gus name', role: 'agent' }, 16]);
  assert.deepEqual([(await call('/api/auth/me', { cookie: gus })).status, (await call('/api/auth/login', { method: 'POST', body: { username: 'gus', password: PASSWORD } })).status], [401, 401]);
  const again = await call('/api/auth/login', { method: 'POST', body: { username: 'gus', password: reset.json.password } });
  assert.equal(again.json.user.mustChangePassword, true);
  assert.equal((await call('/api/auth/password', { method: 'POST', cookie: cookieOf(again), body: { current: reset.json.password, next: PASSWORD } })).status, 200);
  // off: the session ends and nobody signs in; on again
  const max = await signIn('max');
  assert.deepEqual((await send('/api/auth/users/disable', ivo, { username: 'max' })).json, { ok: true });
  assert.deepEqual([(await call('/api/auth/me', { cookie: max })).status, (await call('/api/auth/login', { method: 'POST', body: { username: 'max', password: PASSWORD } })).status, (await call('/api/auth/users', { cookie: ivo })).json.users.find(user => user.username === 'max').disabled], [401, 401, true]);
  assert.deepEqual((await send('/api/auth/users/enable', ivo, { username: 'max' })).json, { ok: true });
  assert.equal((await call('/api/auth/login', { method: 'POST', body: { username: 'max', password: PASSWORD } })).status, 200);
  // never one's own account; an administrator's only as an administrator; an account that is not there; not for an employee
  const employee = await signIn('gus');
  for (const pathname of ['/api/auth/users/reset', '/api/auth/users/disable', '/api/auth/users/enable']) {
    assert.deepEqual([(await send(pathname, ivo, { username: 'ivo' })).json, (await send(pathname, ivo, { username: 'joy' })).json, (await send(pathname, ivo, { username: 'nobody' })).json, (await send(pathname, ivo, {})).json, (await send(pathname, employee, { username: 'max' })).json, (await call(pathname, { method: 'POST', body: { username: 'max' } })).status],
      [{ error: 'own-account' }, { error: 'forbidden' }, { error: 'unknown-user' }, { error: 'unknown-user' }, { error: 'forbidden' }, 401], pathname);
  }
  assert.deepEqual([(await call('/api/auth/me', { cookie: ivo })).status, (await call('/api/auth/me', { cookie: joy })).status, (await call('/api/auth/login', { method: 'POST', body: { username: 'max', password: PASSWORD } })).status], [200, 200, 200], 'none of the refused did anything');
  // a supervisor cannot manage another supervisor; only an administrator can
  assert.deepEqual([(await send('/api/auth/users/disable', ivo, { username: 'quin' })).status, (await call('/api/auth/me', { cookie: cookieOf(quin) })).status, (await send('/api/auth/users/disable', joy, { username: 'quin' })).status, (await call('/api/auth/me', { cookie: cookieOf(quin) })).status, (await send('/api/auth/users/enable', joy, { username: 'quin' })).status], [403, 200, 200, 401, 200]);
  // setRole promotes and demotes an account cleanly
  assert.equal(site.auth.setRole('quin', 'admin').role, 'admin');
  assert.equal(site.auth.setRole('quin', 'supervisor').role, 'supervisor');
  // every action is in the log with who did it; no password is
  const lines = logged.filter(line => line.startsWith('site account '));
  for (const line of ['site account created by=joy user=pia role=supervisor', 'site account created by=joy user=quin role=supervisor', 'site account reset by=ivo user=gus', 'site account disabled by=ivo user=max', 'site account enabled by=ivo user=max', 'site account disabled by=joy user=quin', 'site account enabled by=joy user=quin']) assert(lines.includes(line), line + '\n' + lines.join('\n'));
  for (const secret of [made.json.password, reset.json.password, 'quin-own-password']) assert(!logged.join('\n').includes(secret), 'a password in the log');
});

test('employees from the supervisor page, where the platform makes sub-sites: the sub-site is asked for first and bears the sign-in name; what is refused makes neither; off, the sub-site stops unless another employee of it can sign in; on, it starts first; the list tells each sub-site\'s state', async () => {
  // a stand-in for the first server's client of the provisioner: what it was asked, and how it answers
  const asked = [], states = new Map([['s1', 'ready'], ['s2', 'ready'], ['depot', 'ready'], ['orphan', 'stopped']]);
  const refuse = {};
  let reachable = true;
  const no = code => Object.assign(new Error(code), { code });
  const answer = (what, id, to) => {
    asked.push(`${what} ${id}`);
    if (!reachable) throw no('workspace-unavailable');
    if (refuse[what]) throw no(refuse[what]);
    if (what === 'make' ? states.has(id) : !states.has(id)) throw no(what === 'make' ? 'workspace-exists' : 'workspace-unknown-site');
    states.set(id, to);
    return { id, state: to };
  };
  const workspaces = {
    list: async () => { if (!reachable) throw no('workspace-unavailable'); return { sites: [...states].map(([id, state]) => ({ id, state })), room: { max: 4, running: 2, freeMb: 3000, minFreeMb: 1400, canStart: true } }; },
    make: async id => answer('make', id, 'starting'), start: async id => answer('start', id, 'starting'), stop: async id => answer('stop', id, 'stopped'),
  };
  const first = siteApi.create({ dir: path.join(tmp, 'main'), siteId: 'hq', now: () => clock, workspaces });
  const firstServer = http.createServer((req, res) => first.handle(req, res, new URL(req.url, 'http://localhost').pathname));
  await new Promise(resolve => firstServer.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${firstServer.address().port}`;
  try {
    const signIn = async (username, password = PASSWORD) => call('/api/auth/login', { method: 'POST', body: { username, password } });
    const [gus, ivo, joy] = [cookieOf(await signIn('gus')), cookieOf(await signIn('ivo')), cookieOf(await signIn('joy'))];
    const send = (pathname, cookie, body) => call(pathname, { method: 'POST', cookie, body, base });
    const sites = async (cookie = ivo) => (await call('/api/auth/sites', { cookie, base })).json;
    const account = async username => (await call('/api/auth/users', { cookie: ivo, base })).json.users.find(user => user.username === username);
    const count = async () => (await call('/api/auth/users', { cookie: ivo, base })).json.users.length;
    await site.auth.createUser({ username: 'otto', role: 'agent', name: 'Otto', site: 'depot' });
    await site.auth.createUser({ username: 'zed', role: 'agent', name: 'Zed', site: 'nowhere' });
    // the list: the platform makes sub-sites, and each one has its state — one the provisioner does not know is missing
    const list = await sites();
    assert.deepEqual([list.provisioned, list.sites.find(entry => entry.site === 's1').state, list.sites.find(entry => entry.site === 'depot').state, list.sites.find(entry => entry.site === 'nowhere').state], [true, 'ready', 'ready', 'missing']);
    assert.deepEqual(list.sites.find(entry => entry.site === 'depot'), { site: 'depot', employees: [{ username: 'otto', name: 'Otto', disabled: false }], state: 'ready' });
    // a server that is not the first server of such a platform says nothing of it, and makes no employee
    const plain = (await call('/api/auth/sites', { cookie: ivo })).json;
    assert.deepEqual([plain.provisioned, plain.sites.some(entry => 'state' in entry), (await call('/api/auth/users', { method: 'POST', cookie: ivo, body: { username: 'lena', name: 'Lena', role: 'agent' } })).json], [undefined, false, { error: 'invalid-role' }]);
    // a new employee: the sub-site is asked for, then the account is made — in its sub-site, with a temporary password
    asked.length = 0;
    const made = await send('/api/auth/users', ivo, { username: ' Lena ', name: ' Lena L ', role: 'agent' });
    assert.deepEqual([made.status, made.json.user, made.json.password.length, asked], [200, { username: 'lena', name: 'Lena L', role: 'agent' }, 16, ['make lena']]);
    assert.deepEqual(await account('lena'), { username: 'lena', name: 'Lena L', role: 'agent', site: 'lena', extraSites: [], sites: ['lena'], mustChangePassword: true, disabled: false });
    const lena = await call('/api/auth/login', { method: 'POST', base, body: { username: 'lena', password: made.json.password } });
    assert.deepEqual([lena.status, lena.cookies[1]], [200, 'scrm_site=lena; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000']);
    assert.deepEqual((await sites()).sites.find(entry => entry.site === 'lena'), { site: 'lena', employees: [{ username: 'lena', name: 'Lena L', disabled: false }], state: 'starting' });
    states.set('lena', 'ready');
    assert.equal((await sites(joy)).sites.find(entry => entry.site === 'lena').state, 'ready');
    // with a password of their own: it does not come back, and need not be changed
    const own = await send('/api/auth/users', joy, { username: 'mia-2', name: 'Mia', role: 'agent', password: 'mia-own-password' });
    assert.deepEqual([own.status, own.json, (await account('mia-2')).mustChangePassword, (await account('mia-2')).site], [200, { user: { username: 'mia-2', name: 'Mia', role: 'agent' } }, false, 'mia-2']);
    // a supervisor is made only by an administrator, and the provisioner is not asked
    asked.length = 0;
    assert.equal((await send('/api/auth/users', ivo, { username: 'sven', name: 'Sven', role: 'supervisor' })).status, 403);
    assert.deepEqual([(await send('/api/auth/users', joy, { username: 'sven', name: 'Sven', role: 'supervisor' })).status, asked, (await account('sven')).site], [200, [], null]);
    // what would stop the account is found before anything is asked of the provisioner
    const before = await count();
    for (const [body, error, status] of [
      [{ username: 'ab', name: 'Short' }, 'invalid-username', 400],
      [{ username: 'le.na', name: 'Dot' }, 'invalid-username', 400],
      [{ username: 'le_na', name: 'Underscore' }, 'invalid-username', 400],
      [{ username: 'lena-', name: 'Ends with a hyphen' }, 'invalid-username', 400],
      [{ username: '-lena', name: 'Begins with a hyphen' }, 'invalid-username', 400],
      [{ username: 'x'.repeat(33), name: 'Long' }, 'invalid-username', 400],
      [{ username: 'master', name: 'The platform\'s own' }, 'invalid-username', 400],
      [{ username: 'gateway', name: 'The platform\'s own' }, 'invalid-username', 400],
      [{ username: 'provisioner', name: 'The platform\'s own' }, 'invalid-username', 400],
      [{ username: 'rita', name: '  ' }, 'invalid-name', 400],
      [{ username: 'rita', name: 'x'.repeat(61) }, 'invalid-name', 400],
      [{ username: 'rita', name: 'Rita', password: 'short' }, 'invalid-password', 400],
      [{ username: 'rita', name: 'Rita', password: 12345678 }, 'invalid-password', 400],
      [{ username: 'lena', name: 'Again' }, 'username-taken', 409],
      [{ username: 'ivo', name: 'A supervisor\'s name' }, 'username-taken', 409],
      [{ username: 'rita', name: 'Rita', role: 'admin' }, 'invalid-role', 400],
    ]) {
      const refused = await send('/api/auth/users', ivo, { role: 'agent', ...body });
      assert.deepEqual([refused.status, refused.json], [status, { error }], JSON.stringify(body));
    }
    assert.deepEqual([asked, await count()], [[], before], 'nothing was asked, nothing was made');
    assert.deepEqual([(await send('/api/auth/users', gus, { username: 'rita', name: 'Rita', role: 'agent' })).json, (await call('/api/auth/users', { method: 'POST', base, body: { username: 'rita', name: 'Rita', role: 'agent' } })).status, (await call('/api/auth/users', { method: 'POST', base, cookie: ivo, body: { username: 'rita', name: 'Rita', role: 'agent' }, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, asked], [{ error: 'forbidden' }, 401, 403, []]);
    // what the provisioner refuses makes no account: no room, too little memory, busy, no answer, a sub-site that is somebody's
    for (const [reason, status] of [['workspace-full', 409], ['workspace-low-memory', 409], ['workspace-busy', 409], ['workspace-unavailable', 503]]) {
      refuse.make = reason;
      const refused = await send('/api/auth/users', ivo, { username: 'rita', name: 'Rita', role: 'agent' });
      assert.deepEqual([refused.status, refused.json], [status, { error: reason }]);
    }
    delete refuse.make;
    asked.length = 0;
    assert.deepEqual([(await send('/api/auth/users', ivo, { username: 'depot', name: 'Depot', role: 'agent' })).json, asked, await count()], [{ error: 'workspace-exists' }, [], before], 'the sub-site of another account is not taken — the provisioner is not even asked');
    // a sub-site that is there and is nobody's — its account was not made the last time — is taken and started
    asked.length = 0;
    const taken = await send('/api/auth/users', ivo, { username: 'orphan', name: 'Orphan', role: 'agent' });
    assert.deepEqual([taken.status, asked, (await account('orphan')).site, states.get('orphan')], [200, ['make orphan', 'start orphan'], 'orphan', 'starting']);
    refuse.start = 'workspace-full';
    states.set('second', 'stopped');
    assert.deepEqual([(await send('/api/auth/users', ivo, { username: 'second', name: 'Second', role: 'agent' })).json, await account('second')], [{ error: 'workspace-full' }, undefined], 'not when it cannot be started');
    // there when asked, and gone when it is to be started: refused, and nothing made
    refuse.start = 'workspace-unknown-site';
    states.set('ghost', 'stopped');
    assert.deepEqual([(await send('/api/auth/users', ivo, { username: 'ghost', name: 'Ghost', role: 'agent' })).status, await account('ghost')], [409, undefined]);
    delete refuse.start;
    // off: the session ends, and the sub-site stops — its place is free
    asked.length = 0;
    const off = await send('/api/auth/users/disable', ivo, { username: 'lena' });
    assert.deepEqual([off.json, asked, (await call('/api/auth/me', { cookie: cookieOf(lena), base })).status, (await sites()).sites.find(entry => entry.site === 'lena')], [{ ok: true, workspace: 'stopped' }, ['stop lena'], 401, { site: 'lena', employees: [{ username: 'lena', name: 'Lena L', disabled: true }], state: 'stopped' }]);
    // on: the sub-site is started first — when there is no room for it, the account stays off
    asked.length = 0;
    refuse.start = 'workspace-full';
    assert.deepEqual([(await send('/api/auth/users/enable', ivo, { username: 'lena' })).json, asked, (await account('lena')).disabled], [{ error: 'workspace-full' }, ['start lena'], true]);
    refuse.start = 'workspace-low-memory';
    assert.deepEqual([(await send('/api/auth/users/enable', ivo, { username: 'lena' })).status, (await account('lena')).disabled], [409, true]);
    delete refuse.start;
    assert.deepEqual([(await send('/api/auth/users/enable', joy, { username: 'lena' })).json, (await account('lena')).disabled, states.get('lena')], [{ ok: true, workspace: 'starting' }, false, 'starting']);
    // a sub-site with several employees stops only when the last of them who could sign in is switched off
    const several = (await sites()).sites.find(entry => entry.site === 's2').employees.map(employee => employee.username);
    assert(several.length > 2 && several.includes('max'));
    asked.length = 0;
    for (const username of several.slice(1)) assert.deepEqual((await send('/api/auth/users/disable', ivo, { username })).json, { ok: true }, username);
    assert.deepEqual(asked, [], 'the first of them can still sign in');
    assert.deepEqual([(await send('/api/auth/users/disable', ivo, { username: several[0] })).json, asked, states.get('s2')], [{ ok: true, workspace: 'stopped' }, ['stop s2'], 'stopped']);
    for (const username of several) assert.deepEqual((await send('/api/auth/users/enable', ivo, { username })).json, { ok: true, workspace: 'starting' }, username);
    states.set('s2', 'ready');
    // a sub-site that cannot be stopped: the account is off all the same, and the answer says that it still runs
    refuse.stop = 'workspace-unavailable';
    assert.deepEqual([(await send('/api/auth/users/disable', ivo, { username: 'otto' })).json, (await account('otto')).disabled], [{ ok: true, workspace: 'running' }, true]);
    delete refuse.stop;
    // an employee whose sub-site the platform does not know: off is the account only, on makes the sub-site
    asked.length = 0;
    assert.deepEqual([(await send('/api/auth/users/disable', ivo, { username: 'zed' })).json, (await send('/api/auth/users/enable', ivo, { username: 'zed' })).json, (await account('zed')).disabled, asked, states.get('nowhere')], [{ ok: true }, { ok: true, workspace: 'starting' }, false, ['stop nowhere', 'start nowhere', 'make nowhere'], 'starting']);
    // which is that account's: a new employee of that name is refused before the provisioner is asked
    asked.length = 0;
    assert.deepEqual([(await send('/api/auth/users', ivo, { username: 'nowhere', name: 'Nowhere', role: 'agent' })).json, asked], [{ error: 'workspace-exists' }, []]);
    // a supervisor: managed by an administrator only, touches no workspace
    asked.length = 0;
    assert.deepEqual([(await send('/api/auth/users/disable', joy, { username: 'sven' })).json, (await send('/api/auth/users/enable', joy, { username: 'sven' })).json, asked], [{ ok: true }, { ok: true }, []]);
    // the provisioner does not answer: the list is there without the states, and no employee is made
    reachable = false;
    const blind = await sites();
    assert.deepEqual([blind.provisioned, blind.sites.some(entry => 'state' in entry), blind.sites.find(entry => entry.site === 'lena').employees.length, (await send('/api/auth/users', ivo, { username: 'rita', name: 'Rita', role: 'agent' })).status, await account('rita')], [true, false, 1, 503, undefined]);
    reachable = true;
    // each thing asked of the provisioner is in the log with who asked; no password is
    const lines = logged.filter(line => line.startsWith('site workspace '));
    for (const line of ['site workspace make ok by=ivo site=lena', 'site workspace make ok by=joy site=mia-2', 'site workspace make failed by=ivo site=rita error=workspace-full', 'site workspace make ok by=ivo site=orphan', 'site workspace stop ok by=ivo site=lena', 'site workspace start failed by=ivo site=lena error=workspace-full', 'site workspace start ok by=joy site=lena', 'site workspace stop failed by=ivo site=depot error=workspace-unavailable']) assert(lines.includes(line), line + '\n' + lines.join('\n'));
    assert(logged.includes('site account created by=ivo user=lena role=agent'));
    for (const secret of [made.json.password, 'mia-own-password']) assert(!logged.join('\n').includes(secret), 'a password in the log');
  } finally {
    firstServer.closeAllConnections(); firstServer.close(); first.close();
  }
});

test('deleting an account: for supervisors and administrators, never one\'s own, an administrator\'s only as an administrator; an employee\'s sub-site goes with the last account of it, and the translations of its messages with it; the account goes only once its sub-site is gone; a server that makes no sub-sites deletes no employee; each step in the log', async () => {
  // a stand-in for the first server's client of the provisioner: what it was asked, and how it answers
  const asked = [], states = new Map([['rosa', 'ready'], ['vera', 'stopped'], ['pair', 'ready']]);
  let refuse = null, signedOut = true;
  const no = code => Object.assign(new Error(code), { code });
  const workspaces = {
    list: async () => ({ sites: [...states].map(([id, state]) => ({ id, state })), room: { max: 4, running: 1, freeMb: 3000, minFreeMb: 1400, canStart: true } }),
    make: async id => { asked.push('make ' + id); throw no('workspace-full'); },
    start: async id => { asked.push('start ' + id); throw no('workspace-full'); },
    stop: async id => { asked.push('stop ' + id); return { id, state: 'stopped' }; },
    remove: async id => {
      asked.push('remove ' + id);
      if (refuse) throw no(refuse);
      if (!states.has(id)) throw no('workspace-unknown-site');
      states.delete(id);
      return { id, state: 'removed', signedOut };
    },
  };
  const dir = path.join(tmp, 'main');
  const first = siteApi.create({ dir, siteId: 'hq3', now: () => clock, workspaces });
  const firstServer = http.createServer((req, res) => first.handle(req, res, new URL(req.url, 'http://localhost').pathname));
  await new Promise(resolve => firstServer.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${firstServer.address().port}`;
  // rosa's sub-site: messages, some translated, and the language she reads in; the relay keeps translations of
  // its messages and of another's under a fingerprint of the language and the text (ai-relay.cjs)
  const fingerprint = (to, text) => crypto.createHash('sha256').update(to + '\n' + text).digest('hex');
  const rosaData = openData(path.join(dir, 'site-rosa.db'));
  rosaData.write({ baseVersion: 0, by: 'test', set: {
    'messages/c1': [{ id: 'm1', text: ' Hola, ¿tienen cajas? ', translated: '你好，有箱子吗？', translatedTo: '简体中文' }, { id: 'm2', text: 'Gracias', translatedTo: 'English' }],
    'messages/c2': [{ id: 'm3', text: '[图片]' }, { id: 'm4', text: '[语音]', transcript: 'Necesito diez cajas', translatedTo: '简体中文' }, { id: 'm5', text: 'x'.repeat(4001), translatedTo: '简体中文' }],
    // a language for each of these — more than a page ever offered: only so many are looked at
    'messages/c3': Array.from({ length: 13 }, (_, i) => ({ id: 'l' + i, text: 'Hola', translatedTo: 'Lang' + String(i + 1).padStart(2, '0') })),
    ai: { readLanguage: '简体中文' },
  } });
  rosaData.close();
  const store = new DatabaseSync(path.join(dir, 'ai-translations.db'));
  store.exec('CREATE TABLE IF NOT EXISTS translations (key TEXT PRIMARY KEY, text TEXT NOT NULL, at TEXT NOT NULL)');
  for (const [to, text] of [['简体中文', 'Hola, ¿tienen cajas?'], ['English', 'Gracias'], ['简体中文', 'Gracias'], ['简体中文', 'Bonjour à tous'], ['简体中文', 'Necesito diez cajas'], ['Lang10', 'Gracias'], ['Lang11', 'Gracias'], ['简体中文', 'x'.repeat(4001)]]) store.prepare('INSERT OR REPLACE INTO translations (key, text, at) VALUES (?, ?, ?)').run(fingerprint(to, text), 'translated', 'now');
  const kept = () => store.prepare('SELECT key FROM translations').all().map(row => row.key);
  try {
    const rosa = await member('rosa', 'agent', 'rosa');
    await member('vera', 'agent', 'vera');
    await member('tim', 'agent', 'pair');
    await member('tom', 'agent', 'pair');
    site.auth.setDisabled('tom', true);
    await site.auth.createUser({ username: 'odd', role: 'agent', name: 'Odd', site: 'bad_site' });
    await site.auth.createUser({ username: 'drift', role: 'agent', name: 'Drift', site: 'nobody-knows' });
    const zara = await member('zara', 'supervisor');
    const signIn = async username => cookieOf(await call('/api/auth/login', { method: 'POST', body: { username, password: PASSWORD } }));
    const [gus, ivo, joy] = [await signIn('gus'), await signIn('ivo'), await signIn('joy')];
    const send = (cookie, username) => call('/api/auth/users/remove', { method: 'POST', cookie, base, body: { username } });
    const exists = username => site.auth.listUsers().some(user => user.username === username);
    // who may: supervisors and administrators; never one's own; an administrator's only as an administrator
    assert.deepEqual([(await send(gus, 'zara')).json, (await call('/api/auth/users/remove', { method: 'POST', base, body: { username: 'zara' } })).status, (await send(ivo, 'ivo')).json, (await send(ivo, 'joy')).json, (await send(ivo, 'nobody')).json, (await call('/api/auth/users/remove', { method: 'POST', cookie: ivo, base, body: { username: 'zara' }, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status], [{ error: 'forbidden' }, 401, { error: 'own-account' }, { error: 'forbidden' }, { error: 'unknown-user' }, 403]);
    assert.deepEqual([asked, exists('zara'), exists('joy')], [[], true, true], 'none of the refused did anything');
    // a supervisor's account: deleted with its sessions; the provisioner is not asked
    assert.deepEqual((await send(joy, 'zara')).json, { ok: true });
    assert.deepEqual([exists('zara'), (await call('/api/auth/me', { cookie: zara, base })).status, (await call('/api/auth/login', { method: 'POST', base, body: { username: 'zara', password: PASSWORD } })).status, asked], [false, 401, 401, []]);
    // an employee whose sub-site another account still has — also one that is switched off: the account only;
    // and as nobody can sign in to the sub-site any more, it stops
    assert.deepEqual([(await send(ivo, 'tim')).json, exists('tim'), asked, states.has('pair')], [{ ok: true, workspace: 'stopped' }, false, ['stop pair'], true]);
    asked.length = 0;
    // the last account of it: the sub-site goes too — and while the provisioner refuses, the account stays
    for (const [reason, status] of [['workspace-busy', 409], ['workspace-unavailable', 503]]) {
      refuse = reason;
      const refused = await send(ivo, 'tom');
      assert.deepEqual([refused.status, refused.json, exists('tom')], [status, { error: reason }, true]);
    }
    refuse = null;
    asked.length = 0;
    assert.deepEqual([(await send(ivo, 'tom')).json, exists('tom'), asked, states.has('pair')], [{ ok: true, workspace: 'removed' }, false, ['remove pair'], false]);
    // rosa's: her sub-site, and the translations of its messages and voice notes — those of another stay, and
    // what no translation can have come from is not looked at; her session ends
    asked.length = 0;
    assert.deepEqual((await send(ivo, 'rosa')).json, { ok: true, workspace: 'removed' });
    assert.deepEqual([exists('rosa'), asked, kept().sort(), (await call('/api/auth/me', { cookie: rosa, base })).status], [false, ['remove rosa'], [fingerprint('简体中文', 'Bonjour à tous'), fingerprint('Lang11', 'Gracias'), fingerprint('简体中文', 'x'.repeat(4001))].sort(), 401]);
    // a number that could not be signed out at WhatsApp is said so
    signedOut = false;
    assert.deepEqual((await send(joy, 'vera')).json, { ok: true, workspace: 'removed', phone: 'not-signed-out' });
    signedOut = true;
    // the first server's own name is no employee's sub-site: neither made nor deleted
    await site.auth.createUser({ username: 'hqa', role: 'agent', name: 'Hqa', site: 'hq3' });
    asked.length = 0;
    assert.deepEqual([(await call('/api/auth/users', { method: 'POST', cookie: ivo, base, body: { username: 'hq3', name: 'Own', role: 'agent' } })).json, (await send(ivo, 'hqa')).json, exists('hqa'), asked], [{ error: 'invalid-username' }, { ok: true }, false, []]);
    // a sub-site the provisioner does not know, and a name no sub-site can have: the account only
    asked.length = 0;
    assert.deepEqual([(await send(ivo, 'drift')).json, (await send(ivo, 'odd')).json, exists('drift'), exists('odd'), asked], [{ ok: true }, { ok: true }, false, false, ['remove nobody-knows']]);
    // a server that makes no sub-sites deletes no employee's account — the data would stay behind — and only an administrator removes a supervisor
    await member('ulla', 'agent', 'ulla');
    await member('quint', 'supervisor');
    assert.deepEqual([(await call('/api/auth/users/remove', { method: 'POST', cookie: ivo, body: { username: 'ulla' } })).json, exists('ulla'), (await call('/api/auth/users/remove', { method: 'POST', cookie: ivo, body: { username: 'quint' } })).json, exists('quint'), (await call('/api/auth/users/remove', { method: 'POST', cookie: joy, body: { username: 'quint' } })).json, exists('quint')], [{ error: 'workspace-unavailable' }, true, { error: 'forbidden' }, true, { ok: true }, false]);
    // every step in the log, with who did it; no password
    const lines = logged.filter(line => /^site (account removed|workspace (remove|translations))/.test(line));
    for (const line of ['site account removed by=joy user=zara role=supervisor', 'site account removed by=ivo user=tim role=agent', 'site workspace remove failed by=ivo site=pair error=workspace-busy', 'site workspace remove ok by=ivo site=pair', 'site workspace remove ok by=ivo site=rosa', 'site workspace translations removed site=rosa rows=5', 'site account removed by=ivo user=rosa role=agent', 'site account removed by=joy user=quint role=supervisor']) assert(lines.includes(line), line + '\n' + lines.join('\n'));
    assert(!logged.join('\n').includes(PASSWORD), 'a password in the log');
  } finally {
    store.close();
    firstServer.closeAllConnections(); firstServer.close(); first.close();
  }
});

test('a page that could not save tells the log, once for each kind: who, the sub-site, the kind, the status and the first plain words of the error — never data (plan 067)', async () => {
  const cookie = await member('tamsin', 'agent', 's1');
  const report = (body, options = {}) => call('/api/site/report', { method: 'POST', cookie, body, ...options });
  assert.equal((await call('/api/site/report', { method: 'POST', body: { kind: 'timeout' } })).status, 401, 'signed in only');
  for (const bad of [{}, { kind: 'other' }, { kind: 'error', status: 'x' }, { kind: 'error', status: 600 }, { kind: 'error', status: 1.5 }, { kind: 'error', error: 7 }]) assert.equal((await report(bad)).status, 400, JSON.stringify(bad));
  assert.equal((await report({ kind: 'error' }, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403, 'not from a page of another site');
  const before = logged.length;
  assert.deepEqual((await report({ kind: 'error', status: 0, error: "TypeError: Converting circular structure to JSON --> starting at object with constructor 'Object' 13800138000 Gracias" })).json, { ok: true });
  assert.equal((await report({ kind: 'timeout', status: 0, error: 'TimeoutError: signal timed out' })).status, 200);
  assert.equal((await report({ kind: 'refused', status: 502 })).status, 200);
  assert.equal((await report({ kind: 'unreachable', status: 0, error: 'TypeError: Failed to fetch 张伟 13800138000' })).status, 200);
  assert.deepEqual(logged.slice(before), [
    'site page save failed user=tamsin site=s1 kind=error status=0 error=TypeError: Converting circular structure to JSON --> starting at object with constructor',
    'site page save failed user=tamsin site=s1 kind=timeout status=0 error=TimeoutError: signal timed out',
    'site page save failed user=tamsin site=s1 kind=refused status=502 error=-',
    'site page save failed user=tamsin site=s1 kind=unreachable status=0 error=TypeError: Failed to fetch',
  ]);
});

test('the log names users and outcomes, never a password, a token or data', () => {
  const lines = logged.filter(line => line.startsWith('site '));
  assert(lines.some(line => line === 'site login ok user=ana') && lines.some(line => line === 'site login failed error=invalid-credentials') && lines.some(line => line === 'site password changed user=ben'), lines.slice(0, 8).join('\n'));
  const all = logged.join('\n');
  for (const secret of [PASSWORD, 'scrm_sid', '张伟', 'Gracias', 'wrong password']) assert(!all.includes(secret), secret);
});

test('administration tool: creates an account with a temporary password, lists, resets, disables; exports and imports the data', async () => {
  const dir = path.join(tmp, 'cli');
  const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, 'site-admin.cjs'), ...args], { env: { ...process.env, WA_SCRM_DATA_DIR: dir, WA_SCRM_SITE_ID: 'shop' }, encoding: 'utf8' });
  const added = run('user', 'add', 'kim', 'agent', 'Kim', 'Lee');
  assert.equal(added.status, 0, added.stderr);
  const password = added.stdout.match(/^temporary password: ([a-zA-Z2-9]{16})$/m)?.[1];
  assert(password && added.stdout.startsWith('created kim (agent, sub-site shop)\n'), added.stdout);
  assert.equal(run('user', 'add', 'kim', 'agent', 'Again').stderr.trim(), 'site-admin: username-taken');
  assert.equal(run('user', 'add', 'lead', 'supervisor', 'Lead').status, 0);
  assert.deepEqual(run('user', 'list').stdout.trim().split('\n'), ['kim\tagent\tshop\tactive\ttemporary password\tKim Lee', 'lead\tsupervisor\t-\tactive\ttemporary password\tLead']);
  const other = siteApi.create({ dir, siteId: 'shop' });
  try {
    assert.equal((await other.auth.signIn('kim', password)).user.site, 'shop');
    other.data.write({ baseVersion: 0, set: { customers: [{ id: 'c1' }], 'messages/c1': [{ text: 'hi' }] }, by: 'kim' });
  } finally {
    other.close();
  }
  const reset = run('user', 'reset', 'kim');
  assert.match(reset.stdout, /^password of kim was reset\ntemporary password: [a-zA-Z2-9]{16}\n$/);
  assert(!reset.stdout.includes(password));
  assert.equal(run('user', 'disable', 'kim').stdout.trim(), 'kim is disabled');
  assert.equal(run('user', 'enable', 'kim').stdout.trim(), 'kim is enabled');
  assert.equal(run('user', 'reset', 'ghost').stderr.trim(), 'site-admin: unknown-user');
  const file = path.join(tmp, 'export.json');
  assert.equal(run('data', 'export', file).stdout.trim(), `exported version 1 of sub-site shop to ${file}`);
  const exported = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(exported, { version: 1, data: { customers: [{ id: 'c1' }], messages: { c1: [{ text: 'hi' }] } } });
  exported.data.customers.push({ id: 'c2' });
  fs.writeFileSync(file, JSON.stringify(exported));
  assert.equal(run('data', 'import', file).stdout.trim(), `imported ${file} into sub-site shop as version 2`);
  const again = siteApi.create({ dir, siteId: 'shop' });
  try {
    assert.deepEqual(again.data.read(), { version: 2, data: { customers: [{ id: 'c1' }, { id: 'c2' }], messages: { c1: [{ text: 'hi' }] } } });
  } finally {
    again.close();
  }
  for (const name of fs.readdirSync(dir)) assert.equal(fs.statSync(path.join(dir, name)).mode & 0o077, 0, name + ' is private');
  assert.equal(fs.statSync(file).mode & 0o077, 0, 'an exported copy is private');
  assert.equal(run('nonsense').status, 1);
  assert.equal(spawnSync(process.execPath, [path.join(__dirname, 'site-admin.cjs'), 'user', 'list'], { env: { ...process.env, WA_SCRM_DATA_DIR: '' }, encoding: 'utf8' }).stderr.trim(), 'site-admin: WA_SCRM_DATA_DIR is not set');
});

test('the preview server: the page\'s files are kept by the browser and asked for again with their tag — an empty 304 when unchanged, also for a weak tag; the parts of the emoji font go as fonts kept without asking (plans 068, 069)', async () => {
  const child = spawn(process.execPath, [path.join(__dirname, 'serve.cjs'), '0'], { env: { ...process.env, WA_SCRM_DATA_DIR: '', WA_SCRM_AI_ENV: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const base = await new Promise((resolve, reject) => {
      let out = '';
      child.stdout.on('data', chunk => { out += chunk; const m = out.match(/PREVIEW_URL=(http:\/\/127\.0\.0\.1:\d+)/); if (m) resolve(m[1]); });
      child.on('exit', code => reject(new Error('serve.cjs exited early: ' + code)));
      setTimeout(() => reject(new Error('serve.cjs did not start')), 8000);
    });
    const font = await fetch(base + '/fonts/noto-color-emoji-v50-9.woff2');
    assert.deepEqual([font.status, font.headers.get('content-type'), font.headers.get('cache-control')], [200, 'font/woff2', 'public, max-age=31536000, immutable']);
    assert.equal(Buffer.from(await font.arrayBuffer()).subarray(0, 4).toString('latin1'), 'wOF2');
    const text = await fetch(base + '/fonts/HarmonyOS_Sans_SC_Regular.ttf');
    assert.deepEqual([text.status, text.headers.get('content-type'), text.headers.get('cache-control')], [200, 'font/ttf', 'public, max-age=31536000, immutable']);
    assert.deepEqual([...Buffer.from(await text.arrayBuffer()).subarray(0, 4)], [0, 1, 0, 0]);
    const tags = new Set();
    for (const file of ['/', '/app.js', '/app.css', '/fonts/noto-color-emoji-OFL.txt']) {
      const answer = await fetch(base + file);
      const tag = answer.headers.get('etag');
      assert.deepEqual([answer.status, answer.headers.get('cache-control'), /^"[A-Za-z0-9_-]{32}"$/.test(tag)], [200, 'no-cache', true], file);
      await answer.arrayBuffer();
      tags.add(tag);
      for (const asked of [tag, 'W/' + tag, `"other", ${tag}`]) {
        const again = await fetch(base + file, { headers: { 'If-None-Match': asked } });
        assert.deepEqual([again.status, again.headers.get('etag'), again.headers.get('cache-control'), (await again.arrayBuffer()).byteLength], [304, tag, 'no-cache', 0], `${file} asked with ${asked}`);
      }
      const other = await fetch(base + file, { headers: { 'If-None-Match': '"not-this-one"' } });
      assert.equal(other.status, 200, file);
      await other.arrayBuffer();
    }
    assert.equal(tags.size, 4, 'each file has a tag of its own');
    // P3-fix security headers & blocked legacy artifacts
    const rootRes = await fetch(base + '/');
    assert.equal(rootRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(rootRes.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(rootRes.headers.get('referrer-policy'), 'same-origin');
    assert.match(rootRes.headers.get('content-security-policy') || '', /default-src 'self'/);
    for (const blocked of ['/README.md', '/design.html', '/interaction-validation.json', '/unknown-route', '/master/unknown', '/tech/unknown']) {
      assert.equal((await fetch(base + blocked)).status, 404, blocked + ' must return 404');
    }
    // Modern History API SPA routes serve index.html with full security headers
    for (const spaPath of ['/login', '/dashboard', '/inbox', '/inbox/c1', '/customers', '/customers/c1', '/followups', '/followups/closed', '/numbers', '/new-customer', '/master', '/master/overview', '/master/sites/alice', '/master/sites/alice/chat/c1', '/tech', '/tech/ops']) {
      const r = await fetch(base + spaPath);
      assert.equal(r.status, 200, `${spaPath} must serve SPA index.html`);
      assert.match(r.headers.get('content-type') || '', /text\/html/, `${spaPath} must be text/html`);
      assert.match(r.headers.get('content-security-policy') || '', /default-src 'self'/);
      const html = await r.text();
      assert(html.includes('<script src="/router.js"></script>'), `${spaPath} must include root-relative /router.js`);
    }
    const techSlash = await fetch(base + '/tech/', { redirect: 'manual' });
    assert.deepEqual([techSlash.status, techSlash.headers.get('location')], [302, '/tech']);
  } finally {
    child.kill();
  }
});

test('the preview server: without a data folder the routes are off; with one, the AI relay answers signed-in users only', async () => {
  const start = env => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'serve.cjs'), '0'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; const m = out.match(/PREVIEW_URL=(http:\/\/127\.0\.0\.1:\d+)/); if (m) resolve({ child, base: m[1] }); });
    child.on('exit', code => reject(new Error('serve.cjs exited early: ' + code)));
    setTimeout(() => reject(new Error('serve.cjs did not start')), 8000);
  });
  const off = await start({ WA_SCRM_DATA_DIR: '', WA_SCRM_AI_ENV: '' });
  try {
    assert.deepEqual((await call('/api/site/status', { base: off.base })).json, { enabled: false });
    const me = await call('/api/auth/me', { base: off.base });
    assert.deepEqual([me.status, me.json], [503, { error: 'not-enabled' }]);
    assert.equal((await call('/api/ai/status', { base: off.base })).status, 200, 'the relay is open as before');
    assert.equal((await fetch(off.base + '/')).status, 200);
  } finally {
    off.child.kill();
  }
  const dir = path.join(tmp, 'served');
  const setup = siteApi.create({ dir, siteId: 'default' });
  const { password } = await setup.auth.createUser({ username: 'lia', role: 'agent', name: 'Lia', site: 'default' });
  setup.close();
  const on = await start({ WA_SCRM_DATA_DIR: dir, WA_SCRM_SITE_ID: '', WA_SCRM_AI_ENV: '' });
  try {
    assert.deepEqual((await call('/api/site/status', { base: on.base })).json, { enabled: true, site: 'default' });
    assert.deepEqual((await call('/api/ai/status', { base: on.base })).json, { error: 'not-signed-in' });
    assert.equal((await call('/api/ai/translate', { base: on.base, method: 'POST', body: { text: 'hi', to: 'English' } })).status, 401);
    const first = await call('/api/auth/login', { base: on.base, method: 'POST', body: { username: 'lia', password } });
    assert.equal((await call('/api/ai/status', { base: on.base, cookie: cookieOf(first) })).status, 401, 'not before the temporary password is changed');
    assert.equal((await call('/api/auth/password', { base: on.base, method: 'POST', cookie: cookieOf(first), body: { current: password, next: PASSWORD } })).status, 200);
    assert.deepEqual((await call('/api/ai/status', { base: on.base, cookie: cookieOf(first) })).json, { configured: false, reason: 'no-settings-file', voice: { configured: false, reason: 'no-settings-file' } });
    assert.deepEqual((await call('/api/data', { base: on.base, cookie: cookieOf(first) })).json, { version: 0, data: {} });
    // the server also answers under the name of its sub-site — for its data and its WhatsApp link, nothing else —
    // and under no other name
    assert.deepEqual((await call('/site/default/api/data?fields=customers', { base: on.base, cookie: cookieOf(first) })).json, { version: 0, data: {} });
    assert.deepEqual([(await call('/site/default/api/data', { base: on.base })).status, (await call('/site/default/api/wa/status', { base: on.base })).status, (await call('/site/default/api/wa/status', { base: on.base, cookie: cookieOf(first) })).status], [401, 401, 200]);
    const named = async (pathname, options = {}) => (await fetch(on.base + pathname, { ...options, headers: { Cookie: cookieOf(first), ...options.headers } })).status;
    assert.deepEqual([await named('/site/default/api/site/status'), await named('/site/default/api/auth/session'), await named('/site/default/api/auth/me'), await named('/site/default/api/ai/status'), await named('/site/default/api/data/more'), await named('/site/default/api/wax')], [404, 404, 404, 404, 404, 404], 'signing in, the status and the relay have the plain address only');
    assert.notEqual(await named('/site/default/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'lia', password: PASSWORD }) }), 200, 'nobody signs in under the name of a sub-site');
    assert.deepEqual([await named('/site/other/api/data'), await named('/site/default/index.html'), await named('/site/default')], [404, 404, 404]);
    for (const name of fs.readdirSync(dir).filter(name => name.startsWith('site-default.db'))) assert.equal(fs.statSync(path.join(dir, name)).mode & 0o077, 0, name + ' is private');
    assert.equal((await fetch(on.base + '/')).status, 200, 'the page itself needs no sign-in');
    // an address with a backslash — a slash to this server, none to a gateway in front of it — is refused
    // (asked over a bare connection: a client of Node's own would not send such an address)
    const plainly = (method, pathname) => new Promise((resolve, reject) => {
      const socket = net.connect(Number(new URL(on.base).port), '127.0.0.1', () => socket.write(`${method} ${pathname} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n${method === 'POST' ? 'Content-Type: application/json\r\nContent-Length: 2\r\n\r\n{}' : '\r\n'}`));
      let answer = '';
      socket.on('data', chunk => { answer += chunk; });
      socket.on('end', () => resolve(Number(answer.split(' ')[1])));
      socket.on('error', reject);
    });
    assert.deepEqual([await plainly('POST', '/api/wa/\\..\\..\\auth/login'), await plainly('GET', '/api/site\\status'), await plainly('GET', '/api/site/status'), await plainly('GET', '/api/site/status?note=a\\b')], [400, 400, 200, 200]);
    // as are a slash written as %2F with parts of dots, a backslash written as %5C, an empty part, a part of dots
    assert.deepEqual(await Promise.all(['/api/wa/a%2Fb/../../auth/login', '/api/wa/a%2fb/../hook', '/api/site%5Cstatus', '//api/site/status', '/api/./site/status', '/x/%2e%2e/api/site/status', '/api/site/status/..'].map(pathname => plainly('GET', pathname))), [400, 400, 400, 400, 400, 400, 400]);
    assert.deepEqual([await plainly('GET', '/api/site/status?next=%2F..%2Fx//y'), await plainly('GET', '/')], [200, 200], 'what follows the question mark is no part of the path');
    // the server is for this machine only, unless it is told to listen elsewhere — as it is in a container
    const outside = Object.values(os.networkInterfaces()).flat().find(address => address.family === 'IPv4' && !address.internal)?.address;
    if (outside) {
      await assert.rejects(fetch(`http://${outside}:${new URL(on.base).port}/api/site/status`), 'not by another address of the machine');
      const open = await start({ WA_SCRM_DATA_DIR: dir, WA_SCRM_SITE_ID: '', WA_SCRM_AI_ENV: '', WA_SCRM_LISTEN: '0.0.0.0' });
      try {
        assert.deepEqual(await (await fetch(`http://${outside}:${new URL(open.base).port}/api/site/status`)).json(), { enabled: true, site: 'default' });
      } finally {
        open.child.kill();
      }
    }
  } finally {
    on.child.kill();
  }
});

test('split customers/chatArchives physically delete legacy whole keys and removed entries with no ghost resurrection, and close() truncates WAL', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const dir = path.join(tmp, 'split-delete');
  const store = siteApi.create({ dir, siteId: 'ghost' });
  try {
    // 1. Seed legacy monolithic customers and chatArchives arrays.
    const v1 = store.data.write({
      baseVersion: 0,
      set: {
        customers: [{ id: 'c1', name: 'Keep' }, { id: 'c2', name: 'Drop' }],
        chatArchives: [{ id: 'ar1', customerId: 'c1' }, { id: 'ar2', customerId: 'c2' }],
      },
      by: 'tester',
    }).version;
    assert.equal(v1, 1);
    // 2. Simulate openwaJoin merging c2 into c1 (updating customers/c1 and removing customers/c2) and removing ar2.
    const v2 = store.data.write({
      baseVersion: v1,
      set: { 'customers/c1': { id: 'c1', name: 'Keep', merged: true } },
      remove: ['customers/c2', 'chatArchives/ar2'],
      by: 'tester',
    }).version;
    assert.equal(v2, 2);
    // 3. Re-read via API: c2 and ar2 must not resurrect.
    const doc = store.data.read();
    assert.deepEqual(doc.data.customers, [{ id: 'c1', name: 'Keep', merged: true }]);
    assert.deepEqual(doc.data.chatArchives, [{ id: 'ar1', customerId: 'c1' }]);
  } finally {
    store.close();
  }
  // 4. Inspect SQLite rows directly: legacy whole keys and deleted split rows must be physically absent, and WAL truncated.
  const dbPath = path.join(dir, 'site-ghost.db');
  const walPath = dbPath + '-wal';
  if (fs.existsSync(walPath)) assert.equal(fs.statSync(walPath).size, 0, 'WAL should be truncated on close()');
  const inspect = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const keys = inspect.prepare('SELECT key FROM doc ORDER BY key').all().map(r => r.key);
    assert.deepEqual(keys, ['chatArchives/ar1', 'customers/c1']);
  } finally {
    inspect.close();
  }
});

test('P2-b: cross-site split overview, master-only shared assets, and atomic account handover with session revocation', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const dir = path.join(tmp, 'p2b-suite');
  const nowMs = new Date(2026, 10, 30, 14, 0, 0, 0).getTime(); // Mon Nov 30, 2026 14:00 local
  const masterApi = siteApi.create({ dir, siteId: 'master', now: () => nowMs });
  const srv = http.createServer((req, res) => masterApi.handle(req, res, new URL(req.url, 'http://localhost').pathname));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    await masterApi.auth.createUser({ username: 'boss', name: 'Boss', role: 'admin', password: PASSWORD, mustChange: false });
    await masterApi.auth.createUser({ username: 'lead1', name: 'Lead', role: 'supervisor', password: PASSWORD, mustChange: false });
    await masterApi.auth.createUser({ username: 'lead2', name: 'Lead Two', role: 'supervisor', password: PASSWORD, mustChange: false });
    await masterApi.auth.createUser({ username: 'emp1', name: 'Old Agent', role: 'agent', site: 'emp1', password: PASSWORD, mustChange: false });
    await masterApi.auth.createUser({ username: 'idle1', name: 'Idle Agent', role: 'agent', site: 'idle1', password: PASSWORD, mustChange: false });

    const loginAs = async (u, p = PASSWORD) => cookieOf(await call('/api/auth/login', { base, method: 'POST', body: { username: u, password: p } }));
    const bossCookie = await loginAs('boss');
    const leadCookie = await loginAs('lead1');
    const empCookie = await loginAs('emp1');

    // Seed emp1 with split customers, today pure-date task (not overdue!), overdue task, awaiting reply >30m, and web sent count.
    const empSite = siteApi.create({ dir, siteId: 'emp1', now: () => nowMs });
    empSite.data.write({
      baseVersion: 0,
      set: {
        accounts: [{ id: 'a1', name: 'Line 1', state: 'online', linked: true }],
        'customers/c1': { id: 'c1', name: 'Waiting VIP', createdAt: new Date(nowMs - 3600000).toISOString(), lastAt: nowMs - 45 * 60000, engagement: 'open' },
        'customers/c2': { id: 'c2', name: 'Snoozed OK', createdAt: new Date(nowMs - 3 * 86400000).toISOString(), lastAt: nowMs - 2 * 3600000, engagement: 'open' },
        'messages/c1': [{ id: 'm1', side: 'in', text: 'Need quote', at: nowMs - 45 * 60000 }],
        'messages/c2': [{ id: 'm2', side: 'in', text: 'Ping next week', at: nowMs - 2 * 3600000 }, { id: 'm3', side: 'out', text: 'Noted', at: nowMs - 30 * 60000 }],
        tasks: [
          { id: 't_today', customer: 'c1', title: 'Due today', due: '2026-11-30', done: false, scheduledAt: nowMs - 86400000 },
          { id: 't_late', customer: 'c2', title: 'Overdue', due: '2026-11-28', done: false, scheduledAt: nowMs - 3 * 86400000 },
        ],
      },
      by: 'emp1',
    });
    empSite.close();
    const wdb = new DatabaseSync(path.join(dir, 'wa-emp1.db'));
    wdb.exec(`
      CREATE TABLE account (id TEXT PRIMARY KEY, session TEXT, hook TEXT, at TEXT);
      CREATE TABLE event (seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT, account TEXT, name TEXT, at TEXT, body TEXT);
      CREATE TABLE sent (request TEXT PRIMARY KEY, digest TEXT, outcome TEXT, at TEXT);
    `);
    wdb.prepare('INSERT INTO account VALUES (?, ?, ?, ?)').run('a1', 's1', 'h1', new Date(nowMs).toISOString());
    wdb.prepare('INSERT INTO event (key, account, name, at, body) VALUES (?, ?, ?, ?, ?)').run('k1', 'a1', 'session.authenticated', new Date(nowMs).toISOString(), '{}');
    wdb.prepare('INSERT INTO sent VALUES (?, ?, ?, ?)').run('r1', 'd1', JSON.stringify({ status: 200, messageId: 'wa1' }), new Date(nowMs - 10 * 60000).toISOString());
    wdb.close();

    // 1. Overview: agent forbidden, supervisor/admin gets accurate split counts & local pure-date overdue split.
    assert.equal((await call('/api/auth/sites/overview', { base, cookie: empCookie })).status, 403);
    const ov = await call('/api/auth/sites/overview', { base, cookie: leadCookie });
    assert.equal(ov.status, 200);
    const empOv = ov.json.sites.find(s => s.siteId === 'emp1');
    assert.equal(empOv.waStatus, 'online');
    assert.equal(empOv.totalCustomers, 2);
    assert.equal(empOv.todayNewCustomers, 1);
    assert.equal(empOv.awaitingReplyCount, 1);
    assert.equal(empOv.awaitingOver30mCount, 1);
    assert.equal(empOv.awaitingOver4hCount, 0);
    assert.equal(empOv.todayDueTasks, 1, 'pure date 2026-11-30 at 14:00 local must be todayDueTasks, not overdue');
    assert.equal(empOv.overdueTasks, 1);
    assert.equal(empOv.todayInMessages, 2);
    assert.equal(empOv.todayOutMessages, 1);
    assert.equal(empOv.todayWebSentCount, 1);

    // 2. Shared assets: agent can GET (read-only), cannot PUT/DELETE; supervisor writes to site-master.db with optimistic lock.
    assert.equal((await call('/api/site/shared', { base, cookie: empCookie })).status, 200);
    assert.equal((await call('/api/site/shared', { base, method: 'PUT', cookie: empCookie, body: { baseVersion: 0, set: { sharedQuickReplies: [] } } })).status, 403);
    assert.equal((await call('/api/site/shared', { base, method: 'DELETE', cookie: empCookie, body: { baseVersion: 0, field: 'sharedPriceList' } })).status, 403);
    const put1 = await call('/api/site/shared', {
      base, method: 'PUT', cookie: leadCookie,
      body: {
        baseVersion: 0,
        set: {
          sharedPriceList: { file: 'team.csv', currency: 'USD', columns: { code: 'SKU', name: 'Name', spec: '', prices: ['USD'] }, rows: [{ code: 'A1', name: 'Box', spec: '', prices: ['12'] }] },
          sharedQuickReplies: [{ id: 'pub_qr1', title: '开场', scope: '开场', zh: '您好，欢迎咨询！' }],
          sharedTagGroups: [{ id: 'pub_g1', name: '阶段', tags: [{ id: 'pub_t1', name: '高意向', color: 'purple' }] }],
          sharedPersonas: { list: [{ id: 'pub_p1', name: '标准客服', text: '我是品牌顾问，专业亲切回复客户。' }], defaultId: 'pub_p1' },
        },
      },
    });
    assert.equal(put1.status, 200);
    assert.equal((await call('/api/site/shared', { base, method: 'PUT', cookie: leadCookie, body: { baseVersion: 0, set: { sharedQuickReplies: [] } } })).status, 409, 'stale baseVersion rejected');
    const sharedRead = await call('/api/site/shared', { base, cookie: empCookie });
    assert.equal(sharedRead.json.priceList.rows.length, 1);
    assert.equal(sharedRead.json.quickReplies[0].id, 'pub_qr1');
    assert.equal(sharedRead.json.tagGroups[0].id, 'pub_g1');
    assert.equal(sharedRead.json.personas.length, 1);
    assert.equal(sharedRead.json.personas[0].id, 'pub_p1');
    assert.equal(sharedRead.json.defaultPersona, 'pub_p1');
    const del1 = await call('/api/site/shared', { base, method: 'DELETE', cookie: leadCookie, body: { baseVersion: put1.json.version, field: 'sharedPriceList' } });
    assert.equal(del1.status, 200);
    assert.equal((await call('/api/site/shared', { base, cookie: empCookie })).json.priceList, null);

    // 3. Handover: supervisor cannot handover another supervisor (403); handover agent kicks old session immediately & keeps site!
    assert.equal((await call('/api/auth/users/handover', { base, method: 'POST', cookie: leadCookie, body: { username: 'lead2', name: 'Stolen' } })).status, 403);
    const ho = await call('/api/auth/users/handover', { base, method: 'POST', cookie: leadCookie, body: { username: 'emp1', name: 'New Successor', newUsername: 'emp1_new' } });
    assert.equal(ho.status, 200);
    assert.equal(ho.json.user.username, 'emp1_new');
    assert.equal(ho.json.user.name, 'New Successor');
    assert.equal(ho.json.user.site, 'emp1', 'sub-site binding must stay unchanged');
    assert.ok(ho.json.password && ho.json.password.length >= 8);
    // Old session cookie MUST be revoked immediately.
    assert.equal((await call('/api/auth/me', { base, cookie: empCookie })).status, 401, 'old employee session kicked immediately');
    // Successor can log in with handover password and is required to change password.
    const nextLogin = await call('/api/auth/login', { base, method: 'POST', body: { username: 'emp1_new', password: ho.json.password } });
    assert.equal(nextLogin.status, 200);
    assert.equal(nextLogin.json.user.mustChangePassword, true);
    assert.equal(nextLogin.json.user.site, 'emp1');
    // Admin can handover a supervisor.
    const bossHo = await call('/api/auth/users/handover', { base, method: 'POST', cookie: bossCookie, body: { username: 'lead2', name: 'Lead Two Replaced' } });
    assert.equal(bossHo.status, 200);
  } finally {
    srv.closeAllConnections();
    srv.close();
    masterApi.close();
  }
});

test('P3-a: overview honors tzOffset across UTC/UTC+8 midnight boundary and wa event table builds secondary indexes', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const openwaLink = require('./openwa-link.cjs');
  const dir = path.join(tmp, 'p3a-suite');
  // Fixed instant: 2026-11-28T18:00:00Z == 2026-11-29 02:00 Beijing (UTC+8, tzOffset=-480).
  const fixedNow = Date.UTC(2026, 10, 28, 18, 0, 0, 0);
  const masterApi = siteApi.create({ dir, siteId: 'master', now: () => fixedNow });
  const srv = http.createServer((req, res) => masterApi.handle(req, res, new URL(req.url, 'http://localhost').pathname));
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    await masterApi.auth.createUser({ username: 'lead', name: 'Lead', role: 'supervisor', password: 'LeadPassword123', mustChange: false });
    await masterApi.auth.createUser({ username: 'night', name: 'NightShift', role: 'agent', site: 'night', password: 'NightPassword123', mustChange: false });
    const leadCookie = cookieOf(await call('/api/auth/login', { base, method: 'POST', body: { username: 'lead', password: 'LeadPassword123' } }));

    // Seed night subsite: customer & message at 2026-11-28T17:30:00Z (Beijing 2026-11-29 01:30).
    const nightStore = openData(path.join(dir, 'site-night.db'), { now: () => fixedNow });
    const nightAt = Date.UTC(2026, 10, 28, 17, 30, 0, 0);
    nightStore.write({
      baseVersion: 0, by: 'night',
      set: {
        accounts: [{ id: 'a1', name: 'Night WA', state: 'online', linked: true }],
        'customers/c1': { id: 'c1', name: 'Night Lead', createdAt: new Date(nightAt).toISOString(), lastAt: nightAt },
        'messages/c1': [{ id: 'm1', side: 'out', text: 'Hi', at: nightAt }],
        tasks: [
          { id: 't_prev', customer: 'c1', title: 'Yesterday', due: '2026-11-28', done: false },
          { id: 't_bj_today', customer: 'c1', title: 'Beijing today', due: '2026-11-29', done: false },
        ],
      },
    });
    nightStore.close();

    // Open wa-night.db via openwa-link so indexes are created, and insert a sent row at 17:30Z.
    const waLink = openwaLink.create({ dir, siteId: 'night', site: masterApi, now: () => fixedNow, sync: { every: 0 } });
    waLink.store.addRequest('req_night_1', 'digest_1');
    waLink.store.finishRequest('req_night_1', { status: 200, messageId: 'wamid_night_1' });
    waLink.close();
    const wdb = new DatabaseSync(path.join(dir, 'wa-night.db'));
    wdb.prepare('UPDATE sent SET at = ? WHERE request = ?').run(new Date(nightAt).toISOString(), 'req_night_1');
    const idxNames = wdb.prepare("PRAGMA index_list('event')").all().map(r => r.name);
    wdb.close();
    assert.ok(idxNames.includes('idx_event_account_name_seq'), 'event(account, name, seq) index must exist');
    assert.ok(idxNames.includes('idx_event_name_seq'), 'event(name, seq) index must exist');

    // Request with Beijing tzOffset=-480: 2026-11-28 is overdue, 2026-11-29 is today, 17:30Z counts as Beijing today.
    const bj = await call('/api/auth/sites/overview?tzOffset=-480', { base, cookie: leadCookie });
    assert.equal(bj.status, 200);
    const bjSite = bj.json.sites.find(s => s.siteId === 'night');
    assert.equal(bjSite.todayNewCustomers, 1);
    assert.equal(bjSite.todayOutMessages, 1);
    assert.equal(bjSite.todayWebSentCount, 1);
    assert.equal(bjSite.overdueTasks, 1);
    assert.equal(bjSite.todayDueTasks, 1);

    // Same instant with UTC tzOffset=0: 2026-11-28 is still today (0 overdue), 2026-11-29 is tomorrow.
    const utc = await call('/api/auth/sites/overview?tzOffset=0', { base, cookie: leadCookie });
    assert.equal(utc.status, 200);
    const utcSite = utc.json.sites.find(s => s.siteId === 'night');
    assert.equal(utcSite.overdueTasks, 0);
    assert.equal(utcSite.todayDueTasks, 1);
  } finally {
    srv.closeAllConnections();
    srv.close();
    masterApi.close();
  }
});

test('P3-fix: stopped-site read-only data & cached media, handover of disabled agent, shared schema/ETag, Origin CSRF & sessions index', async () => {
  const dir = path.join(tmp, 'p3fix-suite');
  const fixedNow = Date.UTC(2026, 10, 29, 10, 0, 0, 0);
  const startedSites = [];
  const workspaces = {
    list: async () => ({ sites: [{ id: 'arch', state: 'stopped' }, { id: 'mango', state: 'ready' }], room: { max: 8, running: 1, freeMb: 2000, minFreeMb: 400, canStart: true } }),
    start: async id => { startedSites.push(id); return { id, state: 'starting' }; },
    stop: async id => ({ id, state: 'stopped' }),
  };
  const masterApi = siteApi.create({ dir, siteId: 'master', now: () => fixedNow, workspaces });
  const srv = http.createServer((req, res) => masterApi.handle(req, res, new URL(req.url, 'http://localhost').pathname));
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    await masterApi.auth.createUser({ username: 'admin1', name: 'Admin', role: 'admin', password: 'AdminPassword123', mustChange: false });
    await masterApi.auth.createUser({ username: 'sup1', name: 'Sup', role: 'supervisor', password: 'SupPassword123', mustChange: false });
    await masterApi.auth.createUser({ username: 'arch', name: 'Archived Agent', role: 'agent', site: 'arch', password: 'ArchPassword123', mustChange: false });
    await masterApi.auth.createUser({ username: 'mango', name: 'Mango Agent', role: 'agent', site: 'mango', password: 'MangoPassword123', mustChange: false });
    masterApi.auth.setDisabled('arch', true);

    const supCookie = cookieOf(await call('/api/auth/login', { base, method: 'POST', body: { username: 'sup1', password: 'SupPassword123' } }));
    const mangoCookie = cookieOf(await call('/api/auth/login', { base, method: 'POST', body: { username: 'mango', password: 'MangoPassword123' } }));

    // Verify idx_sessions_user exists in auth.db
    const adb = new DatabaseSync(path.join(dir, 'auth.db'), { readOnly: true });
    const sessIdxs = adb.prepare("PRAGMA index_list('sessions')").all().map(r => r.name);
    adb.close();
    assert.ok(sessIdxs.includes('idx_sessions_user'), 'auth.db sessions(username) index must exist');

    // Seed stopped site with legacy monolithic messages + priceList + cached media JPEG
    const archStore = openData(path.join(dir, 'site-arch.db'), { now: () => fixedNow });
    archStore.write({
      baseVersion: 0, by: 'arch',
      set: {
        accounts: [{ id: 'a1', name: 'Arch WA', state: 'online', linked: true }],
        customers: [{ id: 'c1', name: 'Old Client', phone: '+12125550101', waChat: '12125550101@c.us', lastAt: fixedNow - 60000 }],
        messages: { c1: [{ id: 'm1', side: 'in', type: 'image', wa: 'wamid_arch_1', text: '[图片]', at: fixedNow - 60000 }] },
        priceList: { file: 'arch-prices.csv', currency: 'USD', columns: { code: 'SKU', name: 'Name', spec: '', prices: ['USD'] }, rows: [{ code: 'P1', name: 'Item', spec: '', prices: ['19'] }] },
      },
    });
    archStore.close();
    const mediaDir = path.join(dir, 'wa-media-arch');
    fs.mkdirSync(mediaDir, { recursive: true });
    const mediaKey = crypto.createHash('sha256').update('a1\n12125550101@c.us\nwamid_arch_1').digest('hex');
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 9)]);
    fs.writeFileSync(path.join(mediaDir, mediaKey + '.bin'), jpeg);
    fs.writeFileSync(path.join(mediaDir, mediaKey + '.json'), JSON.stringify({ mime: 'image/jpeg', name: 'sample.jpg', size: jpeg.length }));

    // 1. Overview reads legacy monolithic messages & priceListSummary
    const ov = await call('/api/auth/sites/overview?tzOffset=-480', { base, cookie: supCookie });
    assert.equal(ov.status, 200);
    const archOv = ov.json.sites.find(s => s.siteId === 'arch');
    assert.equal(archOv.totalCustomers, 1);
    assert.equal(archOv.todayInMessages, 1);
    assert.deepEqual(archOv.priceListSummary, { file: 'arch-prices.csv', rows: 1, currency: 'USD' });

    // 2. Direct read-only site data & cached media endpoints
    assert.equal((await call('/api/auth/sites/data?site=arch', { base, cookie: mangoCookie })).status, 403);
    assert.equal((await call('/api/auth/sites/data?site=../etc', { base, cookie: supCookie })).status, 400);
    const directData = await call('/api/auth/sites/data?site=arch', { base, cookie: supCookie });
    assert.equal(directData.status, 200);
    assert.equal(directData.json.data.customers[0].name, 'Old Client');
    assert.equal(directData.json.data.messages.c1.length, 1);
    const priceOnly = await call('/api/auth/sites/data?site=arch&fields=priceList', { base, cookie: supCookie });
    assert.equal(priceOnly.status, 200);
    assert.equal(priceOnly.json.data.priceList.rows.length, 1);

    const mediaForbidden = await fetch(`${base}/api/auth/sites/media?site=arch&account=a1&chat=12125550101%40c.us&id=wamid_arch_1`, { headers: { Cookie: mangoCookie } });
    assert.equal(mediaForbidden.status, 403);
    const mediaOk = await fetch(`${base}/api/auth/sites/media?site=arch&account=a1&chat=12125550101%40c.us&id=wamid_arch_1`, { headers: { Cookie: supCookie } });
    assert.equal(mediaOk.status, 200);
    assert.equal(mediaOk.headers.get('content-type'), 'image/jpeg');
    assert.equal(mediaOk.headers.get('content-security-policy'), "sandbox; default-src 'none'");
    assert.equal(mediaOk.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(Buffer.from(await mediaOk.arrayBuffer()).equals(jpeg));

    // 3. Shared assets schema validation + ETag/304
    const badXss = await call('/api/site/shared', { base, method: 'PUT', cookie: supCookie, body: { baseVersion: 0, set: { sharedPriceList: { file: 'x.csv', columns: { code: 'A', prices: ['P'] }, rows: { length: '<img src=x onerror=alert(1)>' } } } } });
    assert.equal(badXss.status, 400);
    const badTag = await call('/api/site/shared', { base, method: 'PUT', cookie: supCookie, body: { baseVersion: 0, set: { sharedTagGroups: [{ id: 'not_pub', name: 'Bad', tags: [] }] } } });
    assert.equal(badTag.status, 400);
    const goodShared = await call('/api/site/shared', { base, method: 'PUT', cookie: supCookie, body: { baseVersion: 0, set: { sharedQuickReplies: [{ id: 'pub_qr_a', title: 'Hi', scope: '常用', zh: 'Hello' }] } } });
    assert.equal(goodShared.status, 200);
    const shared1 = await fetch(`${base}/api/site/shared`, { headers: { Cookie: mangoCookie } });
    assert.equal(shared1.status, 200);
    const etag = shared1.headers.get('etag');
    assert.ok(etag, 'GET /api/site/shared must emit ETag');
    const shared304 = await fetch(`${base}/api/site/shared`, { headers: { Cookie: mangoCookie, 'If-None-Match': etag } });
    assert.equal(shared304.status, 304);

    // 4. Handover of disabled agent blocks reserved/colliding usernames and wakes stopped workspace
    assert.equal((await call('/api/auth/users/handover', { base, method: 'POST', cookie: supCookie, body: { username: 'arch', name: 'Bad', newUsername: 'gateway' } })).status, 400);
    assert.equal((await call('/api/auth/users/handover', { base, method: 'POST', cookie: supCookie, body: { username: 'arch', name: 'Collision', newUsername: 'mango' } })).status, 409);
    const ho = await call('/api/auth/users/handover', { base, method: 'POST', cookie: supCookie, body: { username: 'arch', name: 'Reborn Agent', newUsername: 'arch2' } });
    assert.equal(ho.status, 200);
    assert.deepEqual(startedSites, ['arch'], 'handing over a disabled agent must start its stopped workspace');
    assert.equal(masterApi.auth.listUsers().find(u => u.username === 'arch2').disabled, false);

    // 5. Dynamic Origin CSRF check on POST /api/auth/logout (cross-origin & cross-port rejected; exact host:port allowed)
    const evilLogout = await call('/api/auth/logout', { base, method: 'POST', cookie: mangoCookie, headers: { Origin: 'https://evil.example' }, body: {} });
    assert.equal(evilLogout.status, 403);
    const wrongPortLogout = await call('/api/auth/logout', { base, method: 'POST', cookie: mangoCookie, headers: { Origin: 'http://127.0.0.1:9999' }, body: {} });
    assert.equal(wrongPortLogout.status, 403);
    const okLogout = await call('/api/auth/logout', { base, method: 'POST', cookie: mangoCookie, headers: { Origin: base }, body: {} });
    assert.equal(okLogout.status, 200);
  } finally {
    srv.closeAllConnections();
    srv.close();
    masterApi.close();
  }
});

test('GET /api/auth/openwa-monitor restricts access to tech & admin, blocks agent/supervisor/anonymous, and enforces refresh cooldown', async () => {
  const dir = path.join(tmp, 'openwa-monitor-auth');
  let clock = Date.UTC(2026, 10, 30, 12, 0, 0);
  let githubCalls = 0;
  const fakeFetch = async url => {
    if (url.includes('/releases')) {
      githubCalls += 1;
      return {
        status: 200,
        json: async () => [
          { tag_name: 'v0.37.0', name: 'v0.37.0', draft: false, prerelease: false, published_at: '2026-12-15T12:37:27Z', html_url: 'https://github.com/rmyndharis/OpenWA/releases/tag/v0.37.0', body: 'Engine updates' },
          { tag_name: 'v0.36.0', name: 'v0.36.0', draft: false, prerelease: false, published_at: '2026-12-07T18:59:31Z', html_url: 'https://github.com/rmyndharis/OpenWA/releases/tag/v0.36.0', body: 'Base' },
        ],
      };
    }
    return { status: 200, json: async () => ({ files: [] }) };
  };
  const api = siteApi.create({ dir, siteId: 'master', now: () => clock, openwaFetch: fakeFetch });
  const srv = http.createServer((req, res) => api.handle(req, res, new URL(req.url, 'http://localhost').pathname));
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    await api.auth.createUser({ username: 'agent1', name: 'Agent One', role: 'agent', site: 'agent1', password: 'AgentPassword123', mustChange: false });
    await api.auth.createUser({ username: 'lead1', name: 'Lead One', role: 'supervisor', password: 'LeadPassword123', mustChange: false });
    await api.auth.createUser({ username: 'tech1', name: 'Tech One', role: 'tech', password: 'TechPassword123', mustChange: false });
    await api.auth.createUser({ username: 'boss1', name: 'Boss One', role: 'admin', password: 'BossPassword123', mustChange: false });

    const anon = await call('/api/auth/openwa-monitor', { base });
    assert.equal(anon.status, 401);

    const agentCookie = cookieOf(await call('/api/auth/login', { base, method: 'POST', body: { username: 'agent1', password: 'AgentPassword123' } }));
    const leadCookie = cookieOf(await call('/api/auth/login', { base, method: 'POST', body: { username: 'lead1', password: 'LeadPassword123' } }));
    const techCookie = cookieOf(await call('/api/auth/login', { base, method: 'POST', body: { username: 'tech1', password: 'TechPassword123' } }));
    const adminCookie = cookieOf(await call('/api/auth/login', { base, method: 'POST', body: { username: 'boss1', password: 'BossPassword123' } }));

    // Agents and supervisors are forbidden (OpenWA tracking lives exclusively in Tech Ops)
    assert.equal((await call('/api/auth/openwa-monitor', { base, cookie: agentCookie })).status, 403);
    assert.equal((await call('/api/auth/openwa-monitor', { base, cookie: leadCookie })).status, 403);
    assert.equal(githubCalls, 0);

    const r1 = await call('/api/auth/openwa-monitor', { base, cookie: techCookie });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.ok, true);
    assert.equal(r1.json.pinnedVersion, '0.36.0');
    assert.equal(r1.json.latestTag, 'v0.37.0');
    assert.equal(r1.json.releasesBehind, 1);
    assert.equal(githubCalls, 1);

    // Subsequent call uses cache without hitting GitHub again
    const r2 = await call('/api/auth/openwa-monitor', { base, cookie: adminCookie });
    assert.equal(r2.status, 200);
    assert.equal(r2.json.cached, true);
    assert.equal(githubCalls, 1);

    // Manual refresh works once, then respects 15s cooldown
    const r3 = await call('/api/auth/openwa-monitor?refresh=1', { base, cookie: techCookie });
    assert.equal(r3.status, 200);
    assert.equal(r3.json.cached, false);
    assert.equal(githubCalls, 2);

    clock += 5000;
    const r4 = await call('/api/auth/openwa-monitor?refresh=1', { base, cookie: techCookie });
    assert.equal(r4.status, 200);
    assert.equal(r4.json.cached, true);
    assert.equal(githubCalls, 2);

    clock += 15000;
    const r5 = await call('/api/auth/openwa-monitor?refresh=1', { base, cookie: adminCookie });
    assert.equal(r5.status, 200);
    assert.equal(r5.json.cached, false);
    assert.equal(githubCalls, 3);
  } finally {
    srv.closeAllConnections();
    srv.close();
    api.close();
  }
});

test('supervisor cross-site customer directory, collision radar, and handoff-divider awaiting count', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-scrm-col-'));
  const fixedNow = Date.UTC(2026, 10, 30, 12, 0, 0);
  const masterApi = siteApi.create({ dir, siteId: 'master', now: () => fixedNow });
  const srv = http.createServer((req, res) => masterApi.handle(req, res, new URL(req.url, 'http://localhost').pathname));
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    await masterApi.auth.createUser({ username: 'sup', name: 'Lead Sup', role: 'supervisor', password: 'SupPassword123', mustChange: false });
    await masterApi.auth.createUser({ username: 'alice', name: 'Alice', role: 'agent', site: 'alice', password: 'EmpPassword123', mustChange: false });
    await masterApi.auth.createUser({ username: 'bob', name: 'Bob', role: 'agent', site: 'bob', password: 'EmpPassword123', mustChange: false });
    const supCookie = cookieOf(await call('/api/auth/login', { base, method: 'POST', body: { username: 'sup', password: 'SupPassword123' } }));
    const aliceCookie = cookieOf(await call('/api/auth/login', { base, method: 'POST', body: { username: 'alice', password: 'EmpPassword123' } }));

    // Seed Alice with a migrated customer (trailing handoff divider after inbound) + colliding phone + order
    const sAlice = openData(path.join(dir, 'site-alice.db'));
    sAlice.write({
      baseVersion: 0, by: 'alice', set: {
        accounts: [{ id: 'a2', name: 'Alice New', state: 'online', linked: true }],
        'customers/c_a1': { id: 'c_a1', name: 'Gianna', phone: '+1 (787) 315-6274', account: 'a2', lastAt: fixedNow - 5 * 3600000, customerStatus: 'converted', tier: 'S', orders: [{ number: 'ORD-9001', shipping: 'shipped', placedAt: fixedNow - 86400000 }], migratedFrom: { accountId: 'a1', at: fixedNow - 1000 } },
        'messages/c_a1': [
          { id: 'm1', side: 'in', type: 'text', text: 'Need 20 boxes', at: fixedNow - 5 * 3600000, legacyAccount: 'a1' },
          { id: 'm_div', side: 'sys', type: 'handoff', at: fixedNow - 1000, text: 'handoff' },
        ],
      },
    });
    sAlice.close();

    // Seed Bob with the exact same phone (formatted differently) so cross-agent collision radar triggers
    const sBob = openData(path.join(dir, 'site-bob.db'));
    sBob.write({
      baseVersion: 0, by: 'bob', set: {
        accounts: [{ id: 'b1', name: 'Bob Main', state: 'online', linked: true }],
        'customers/c_b1': { id: 'c_b1', name: 'Gianna PR', phone: '+17873156274', account: 'b1', lastAt: fixedNow - 40 * 60000, customerStatus: 'organic', tier: 'A' },
        'messages/c_b1': [{ id: 'm1', side: 'in', type: 'text', text: 'Hi Bob', at: fixedNow - 40 * 60000 }],
      },
    });
    sBob.close();

    // Agent cannot access cross-site directory
    assert.equal((await call('/api/auth/sites/customers', { base, cookie: aliceCookie })).status, 403);

    // Overview counts awaiting reply even when last item in messages is a handoff divider
    const ov = await call('/api/auth/sites/overview?tzOffset=-480', { base, cookie: supCookie });
    assert.equal(ov.status, 200);
    const aOv = ov.json.sites.find(s => s.siteId === 'alice');
    assert.equal(aOv.awaitingReplyCount, 1);
    assert.equal(aOv.awaitingOver4hCount, 1);
    assert.equal(aOv.convertedCount, 1);
    assert.equal(aOv.migratedCount, 1);

    // Directory deduplicates globally to 1 unique customer row while preserving both agents and collision flag
    const dirRes = await call('/api/auth/sites/customers?tzOffset=-480', { base, cookie: supCookie });
    assert.equal(dirRes.status, 200);
    assert.equal(dirRes.json.totalCustomers, 1);
    assert.equal(dirRes.json.rawEntriesCount, 2);
    assert.equal(dirRes.json.collisionPhones, 1);
    assert.equal(dirRes.json.collisions[0].phoneDigits, '17873156274');
    assert.equal(dirRes.json.collisions[0].siteCount, 2);
    const uniqRow = dirRes.json.customers[0];
    assert.equal(uniqRow.collision, true);
    assert.equal(uniqRow.agents.length, 2);
    assert.deepEqual(uniqRow.siteIds.slice().sort(), ['alice', 'bob']);
    assert.equal(uniqRow.awaiting, true);
    assert.ok(uniqRow.waitMinutes >= 300);
    assert.equal(uniqRow.migrated, true);
    assert.deepEqual(uniqRow.orderNumbers, ['ORD-9001']);
    assert.equal(uniqRow.collisionPeers.length, 1);
  } finally {
    srv.closeAllConnections();
    srv.close();
    masterApi.close();
  }
});

test('tech role: legacy auth.db migrates cleanly, strict zero-PII isolation (403 on business APIs), and global AI config propagation', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const dir = path.join(tmp, 'tech-role-suite');
  fs.mkdirSync(dir, { recursive: true });
  // 1. Seed a legacy auth.db with the old 3-role CHECK constraint + an active user/session to prove lossless migration.
  const legacyDb = new DatabaseSync(path.join(dir, 'auth.db'));
  legacyDb.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('agent', 'supervisor', 'admin')),
      site TEXT,
      password TEXT NOT NULL,
      must_change INTEGER NOT NULL DEFAULT 1,
      disabled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      last_seen INTEGER NOT NULL
    );
  `);
  legacyDb.close();

  const fixedNow = Date.parse('2026-12-01T12:00:00Z');
  const masterApi = siteApi.create({ dir, siteId: 'master', now: () => fixedNow });
  const srv = http.createServer((req, res) => masterApi.handle(req, res, new URL(req.url, 'http://localhost').pathname));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    await masterApi.auth.createUser({ username: 'rootadmin', name: 'Admin', role: 'admin', password: PASSWORD, mustChange: false });
    await masterApi.auth.createUser({ username: 'sup1', name: 'Supervisor', role: 'supervisor', password: PASSWORD, mustChange: false });
    await masterApi.auth.createUser({ username: 'agent1', name: 'Agent One', role: 'agent', site: 'agent1', password: PASSWORD, mustChange: false });
    const loginAs = async (u, p = PASSWORD) => cookieOf(await call('/api/auth/login', { base, method: 'POST', body: { username: u, password: p } }));
    const adminCookie = await loginAs('rootadmin');
    const supCookie = await loginAs('sup1');
    const agentCookie = await loginAs('agent1');

    // Supervisor cannot create tech account; admin can create tech account
    assert.equal((await call('/api/auth/users', { base, method: 'POST', cookie: supCookie, body: { username: 'tech1', name: 'Tech Ops', role: 'tech', password: PASSWORD } })).status, 403);
    const createdTech = await call('/api/auth/users', { base, method: 'POST', cookie: adminCookie, body: { username: 'tech1', name: 'Tech Ops', role: 'tech', password: PASSWORD } });
    assert.equal(createdTech.status, 200);
    assert.equal(createdTech.json.user.role, 'tech');
    const techCookie = await loginAs('tech1');

    // Seed agent1 with private customer PII + AI usage totals + wa-agent1.db deep_synced counts
    const s1 = siteApi.create({ dir, siteId: 'agent1', now: () => fixedNow });
    s1.data.write({
      baseVersion: 0,
      by: 'agent1',
      set: {
        'customers/c1': { id: 'c1', name: 'Secret VIP Client', phone: '+19995551234', notes: 'Confidential deal' },
        'messages/c1': [{ id: 'm1', side: 'in', text: 'Top secret chat message', at: fixedNow }],
        ai: {
          enabled: { 'translate.inbound': true },
          totals: {
            'translate.inbound': { calls: 12, inputChars: 480, outputChars: 320 },
            'translate.outbound': { calls: 5, inputChars: 150, outputChars: 210 },
            'voice.transcribe': { calls: 2, inputChars: 0, outputChars: 90 },
            'reply.rewrite': { calls: 3, inputChars: 120, outputChars: 400 },
          },
          usage: [{ id: 'u1', ok: true }, { id: 'u2', ok: true }, { id: 'u3', ok: false }],
        },
      },
    });
    s1.close();
    const wdb = new DatabaseSync(path.join(dir, 'wa-agent1.db'));
    wdb.exec(`
      CREATE TABLE account (id TEXT PRIMARY KEY, session TEXT, hook TEXT, at TEXT);
      CREATE TABLE event (seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT, account TEXT, name TEXT, at TEXT, body TEXT);
      CREATE TABLE chat (account TEXT, chat TEXT, stamp INTEGER, imported INTEGER, deep_synced INTEGER DEFAULT 0, PRIMARY KEY (account, chat));
      CREATE TABLE seen_message (account TEXT, id TEXT, PRIMARY KEY (account, id));
    `);
    wdb.prepare('INSERT INTO account VALUES (?, ?, ?, ?)').run('a1', 's1', 'h1', new Date(fixedNow).toISOString());
    wdb.prepare('INSERT INTO event (key, account, name, at, body) VALUES (?, ?, ?, ?, ?)').run('k1', 'a1', 'session.authenticated', new Date(fixedNow).toISOString(), '{}');
    wdb.prepare('INSERT INTO chat VALUES (?, ?, ?, ?, ?)').run('a1', '19995551234@c.us', 1796000000, 1, 3);
    wdb.prepare('INSERT INTO chat VALUES (?, ?, ?, ?, ?)').run('a1', '19995559999@c.us', 1796000100, 1, 2);
    wdb.prepare('INSERT INTO seen_message VALUES (?, ?)').run('a1', 'm_wa_1');
    wdb.close();

    // 2. Strict data isolation: tech receives 403 on ALL business customer/chat/user/materials endpoints
    for (const [method, url, body] of [
      ['GET', '/api/data'],
      ['PUT', '/api/data', { baseVersion: 0, set: { notes: 'x' } }],
      ['GET', '/api/auth/sites'],
      ['GET', '/api/auth/sites/overview'],
      ['GET', '/api/auth/sites/customers'],
      ['GET', '/api/auth/sites/data?site=agent1'],
      ['GET', '/api/auth/sites/media?site=agent1&account=a1&chat=19995551234@c.us&id=m1'],
      ['GET', '/api/auth/users'],
      ['GET', '/api/site/materials'],
      ['PUT', '/api/site/shared', { baseVersion: 0, set: { sharedQuickReplies: [] } }],
    ]) {
      const r = await call(url, { base, method, cookie: techCookie, body });
      assert.equal(r.status, 403, `tech must be forbidden on ${method} ${url}`);
    }

    // 3. Tech Ops endpoints: agent & supervisor forbidden; tech & admin allowed; zero PII in payload
    assert.equal((await call('/api/site/tech/overview', { base, cookie: agentCookie })).status, 403);
    assert.equal((await call('/api/site/tech/overview', { base, cookie: supCookie })).status, 403);
    const ov = await call('/api/site/tech/overview', { base, cookie: techCookie });
    assert.equal(ov.status, 200);
    const rawText = JSON.stringify(ov.json);
    assert(!rawText.includes('Secret VIP Client') && !rawText.includes('19995551234') && !rawText.includes('Top secret chat'), 'tech overview must contain zero customer PII');
    assert.equal(ov.json.usage.totalCalls, 22);
    assert.equal(ov.json.usage.recentCount, 3);
    assert.equal(ov.json.usage.recentOk, 2);
    const sOps = ov.json.ops.sites.find(x => x.siteId === 'agent1');
    assert.equal(sOps.waStatus, 'online');
    assert.equal(sOps.totalChats, 2);
    assert.equal(sOps.deepSyncedChats, 1);
    assert.equal(sOps.seenMessages, 1);

    // 4. Tech saves global AI config + personas; optimistic lock works; agent receives it via /api/site/shared
    const saved = await call('/api/site/tech/ai-config', {
      base,
      method: 'PUT',
      cookie: techCookie,
      body: {
        baseVersion: ov.json.sharedVersion,
        aiConfig: {
          enabled: { 'translate.inbound': true, 'translate.outbound': false, 'voice.transcribe': true, 'reply.rewrite': true },
          readLanguage: '中文',
          tone: 'friendly',
          business: 'Cross-border wholesale team',
          sendGuard: true,
        },
        personas: [{ id: 'sp_global_1', name: 'Global Advisor', text: 'Warm and concise sales advisor.' }],
        defaultPersona: 'sp_global_1',
      },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.aiConfig.enabled['translate.outbound'], false);
    assert.equal(saved.json.aiConfig.tone, 'friendly');
    assert.equal(saved.json.aiConfig.updatedBy, 'tech1');

    // Stale version returns 409
    const stale = await call('/api/site/tech/ai-config', {
      base,
      method: 'PUT',
      cookie: techCookie,
      body: { baseVersion: ov.json.sharedVersion, aiConfig: saved.json.aiConfig },
    });
    assert.equal(stale.status, 409);

    // Agent sub-site immediately reads global aiConfig + personas from /api/site/shared
    const sh = await call('/api/site/shared', { base, cookie: agentCookie });
    assert.equal(sh.status, 200);
    assert.equal(sh.json.aiConfig.enabled['translate.outbound'], false);
    assert.equal(sh.json.aiConfig.tone, 'friendly');
    assert.equal(sh.json.aiConfig.business, 'Cross-border wholesale team');
    assert.equal(sh.json.personas.length, 1);
    assert.equal(sh.json.defaultPersona, 'sp_global_1');
  } finally {
    srv.closeAllConnections();
    srv.close();
    masterApi.close();
  }
});

test('isolated /tech/api/* endpoint keeps tech session completely separate from main browser login', async () => {
  const dir = path.join(tmp, 'tech-isolated-endpoint');
  const api = siteApi.create({ dir, siteId: 'master' });
  const srv = http.createServer((req, res) => api.handle(req, res, new URL(req.url, 'http://localhost').pathname));
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    await api.auth.createUser({ username: 'agent1', name: 'Agent One', role: 'agent', site: 'agent1', password: 'AgentPassword123', mustChange: false });
    await api.auth.createUser({ username: 'lead1', name: 'Lead One', role: 'supervisor', password: 'LeadPassword123', mustChange: false });
    await api.auth.createUser({ username: 'tech1', name: 'Tech Ops', role: 'tech', password: 'TechPassword123', mustChange: false });

    // 1. Agent logs in normally on / -> receives scrm_sid (Path=/) + scrm_site (Path=/)
    const agentLogin = await call('/api/auth/login', { base, method: 'POST', body: { username: 'agent1', password: 'AgentPassword123' } });
    assert.equal(agentLogin.status, 200);
    const agentCookie = cookieOf(agentLogin);
    assert(agentCookie.startsWith('scrm_sid='));

    // 2. Agent and supervisor cannot log in via /tech/api/auth/login, and no cookies are overwritten
    const badAgent = await call('/tech/api/auth/login', { base, method: 'POST', cookie: agentCookie, body: { username: 'agent1', password: 'AgentPassword123' } });
    assert.equal(badAgent.status, 403);
    assert.equal(badAgent.cookies.length, 0);
    const badLead = await call('/tech/api/auth/login', { base, method: 'POST', cookie: agentCookie, body: { username: 'lead1', password: 'LeadPassword123' } });
    assert.equal(badLead.status, 403);
    assert.equal(badLead.cookies.length, 0);

    // 3. Even with agent's scrm_sid sent on /tech/api/auth/session, /tech ignores scrm_sid and reports user: null
    const preTechSess = await call('/tech/api/auth/session', { base, cookie: agentCookie });
    assert.equal(preTechSess.status, 200);
    assert.equal(preTechSess.json.user, null);
    assert.equal(preTechSess.json.techScope, true);

    // 4. Tech logs in password-only via /tech/api/auth/login -> wrong password 401, right password sets ONLY scrm_tech_sid with Path=/tech
    const wrongPass = await call('/tech/api/auth/login', { base, method: 'POST', cookie: agentCookie, body: { password: 'WrongPassword123' } });
    assert.equal(wrongPass.status, 401);
    assert.equal(wrongPass.cookies.length, 0);
    const techLogin = await call('/tech/api/auth/login', { base, method: 'POST', cookie: agentCookie, body: { password: 'TechPassword123' } });
    assert.equal(techLogin.status, 200);
    assert.equal(techLogin.json.user.username, 'tech1');
    const setCookies = techLogin.cookies;
    assert.equal(setCookies.length, 1);
    assert(setCookies[0].startsWith('scrm_tech_sid=') && setCookies[0].includes('Path=/tech; HttpOnly; SameSite=Lax;'), `unexpected tech cookie: ${setCookies[0]}`);
    const techCookie = setCookies[0].split(';')[0];

    // 5. Same browser holds BOTH cookies simultaneously: / sees agent1, /tech sees tech1!
    const bothCookies = `${agentCookie}; ${techCookie}`;
    const mainSess = await call('/api/auth/session', { base, cookie: agentCookie });
    assert.equal(mainSess.json.user.username, 'agent1');
    const techSess = await call('/tech/api/auth/session', { base, cookie: bothCookies });
    assert.equal(techSess.json.user.username, 'tech1');

    // 6. Tech ops APIs succeed under /tech/api/* while business routes are 404 (not exposed at all)
    assert.equal((await call('/tech/api/site/tech/overview', { base, cookie: bothCookies })).status, 200);
    assert.equal((await call('/tech/api/data', { base, cookie: bothCookies })).status, 404);
    assert.equal((await call('/tech/api/auth/sites/overview', { base, cookie: bothCookies })).status, 404);
    assert.equal((await call('/tech/api/auth/users', { base, cookie: bothCookies })).status, 404);

    // 7. Logging out of /tech clears ONLY scrm_tech_sid (Path=/tech) and leaves agent1's main session intact
    const techOut = await call('/tech/api/auth/logout', { base, method: 'POST', cookie: bothCookies, body: {} });
    assert.equal(techOut.status, 200);
    const outCookies = techOut.cookies;
    assert.equal(outCookies.length, 1);
    assert(outCookies[0].startsWith('scrm_tech_sid=;') && outCookies[0].includes('Path=/tech;') && outCookies[0].includes('Max-Age=0'));
    const mainAfter = await call('/api/auth/session', { base, cookie: agentCookie });
    assert.equal(mainAfter.json.user.username, 'agent1');
    const techAfter = await call('/tech/api/auth/session', { base, cookie: bothCookies });
    assert.equal(techAfter.json.user, null);
  } finally {
    srv.closeAllConnections();
    srv.close();
    api.close();
  }
});

test('group chats (@g.us / isGroup) are excluded from supervisor overview customer counts, directory, and collision radar', async () => {
  const dir = path.join(tmp, 'group-crm-isolation');
  const masterApi = siteApi.create({ dir, siteId: 'master' });
  const site1 = siteApi.create({ dir, siteId: 's1' });
  const site2 = siteApi.create({ dir, siteId: 's2' });
  const srv = http.createServer((req, res) => masterApi.handle(req, res, new URL(req.url, 'http://localhost').pathname));
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    await masterApi.auth.createUser({ username: 'lead1', name: 'Lead', role: 'supervisor', password: 'LeadPassword123', mustChange: false });
    await masterApi.auth.createUser({ username: 'agent1', name: 'Agent 1', role: 'agent', site: 's1', password: 'AgentPassword123', mustChange: false });
    await masterApi.auth.createUser({ username: 'agent2', name: 'Agent 2', role: 'agent', site: 's2', password: 'AgentPassword123', mustChange: false });
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    site1.data.write({
      baseVersion: 0,
      set: {
        accounts: [{ id: 'acc1', name: 'US-1', state: 'online', number: '+15551000001' }],
        customers: [
          { id: 'c1', name: 'Real Buyer', phone: '+15552223333', waChat: '15552223333@c.us', account: 'acc1', engagement: 'open', createdAt: nowIso, lastAt: now },
          { id: 'g1', name: 'Wholesale Group', isGroup: true, phone: '', waChat: '1203630111222333@g.us', account: 'acc1', engagement: 'open', createdAt: nowIso, lastAt: now },
        ],
        'messages/c1': [{ id: 'm1', side: 'in', text: 'Hello', at: now }],
        'messages/g1': [
          { id: 'm2', side: 'in', text: 'Group inbound', senderName: 'Bob', at: now },
          { id: 'm3', side: 'out', text: 'Group reply', at: now },
        ],
      },
    });
    site2.data.write({
      baseVersion: 0,
      set: {
        accounts: [{ id: 'acc2', name: 'US-2', state: 'online', number: '+15551000002' }],
        customers: [
          { id: 'g2', name: 'Same Group On Site 2', isGroup: true, phone: '+15552223333', waChat: '1203630111222333@g.us', account: 'acc2', engagement: 'open', createdAt: nowIso, lastAt: now },
        ],
        'messages/g2': [{ id: 'm4', side: 'in', text: 'Hi', at: now }],
      },
    });
    const login = await call('/api/auth/login', { base, method: 'POST', body: { username: 'lead1', password: 'LeadPassword123' } });
    assert.equal(login.status, 200);
    const cookie = cookieOf(login);

    const ov = await call('/api/auth/sites/overview', { base, cookie });
    assert.equal(ov.status, 200);
    const s1 = ov.json.sites.find(x => x.siteId === 's1');
    const s2 = ov.json.sites.find(x => x.siteId === 's2');
    assert.equal(s1.totalCustomers, 1, 'group must not increment totalCustomers');
    assert.equal(s1.todayNewCustomers, 1, 'group must not increment todayNewCustomers');
    assert.equal(s1.awaitingReplyCount, 1, 'group must not increment awaitingReplyCount');
    assert.equal(s1.todayInMessages, 2, 'group inbound message activity is still counted');
    assert.equal(s1.todayOutMessages, 1, 'group outbound message activity is still counted');
    assert.equal(s2.totalCustomers, 0, 'site with only group chats reports 0 CRM customers');
    assert.equal(s2.awaitingReplyCount, 0);

    const dirRes = await call('/api/auth/sites/customers', { base, cookie });
    assert.equal(dirRes.status, 200);
    assert.equal(dirRes.json.totalCustomers, 1, 'global directory excludes group chats');
    assert.equal(dirRes.json.customers[0].customerId, 'c1');
    assert.equal(dirRes.json.collisionPhones, 0, 'group chats never trigger collision radar');
  } finally {
    srv.closeAllConnections();
    srv.close();
    site1.close();
    site2.close();
    masterApi.close();
  }
});

test('real-time build-stream SSE: serves /api/site/build-stream and /tech/api/site/build-stream with APP_BUILD and drains cleanly', async () => {
  const start = env => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'serve.cjs'), '0'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; const m = out.match(/PREVIEW_URL=(http:\/\/127\.0\.0\.1:\d+)/); if (m) resolve({ child, base: m[1] }); });
    child.on('exit', code => reject(new Error('serve.cjs exited early: ' + code)));
    setTimeout(() => reject(new Error('serve.cjs did not start')), 8000);
  });
  const srv = await start({ WA_SCRM_DATA_DIR: '', WA_SCRM_AI_ENV: '', WA_SCRM_BUILD_OVERRIDE: 'deadbeef1234' });
  try {
    const statusRes = await fetch(srv.base + '/api/site/status');
    assert.equal(statusRes.headers.get('x-wa-build'), 'deadbeef1234');
    assert.equal((await fetch(srv.base + '/api/site/build-stream', { method: 'POST' })).status, 405);

    const readFirstFrame = (urlPath) => new Promise((resolve, reject) => {
      const u = new URL(urlPath, srv.base);
      const req = http.get(u, res => {
        assert.equal(res.statusCode, 200);
        assert.match(String(res.headers['content-type'] || ''), /text\/event-stream/i);
        assert.equal(res.headers['x-wa-build'], 'deadbeef1234');
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', chunk => {
          buf += chunk;
          if (buf.includes('\n\n')) {
            req.destroy();
            resolve(buf);
          }
        });
      });
      req.on('error', err => { if (err.code !== 'ECONNRESET') reject(err); });
      setTimeout(() => { req.destroy(); reject(new Error('SSE timeout for ' + urlPath)); }, 4000);
    });

    const mainFrame = await readFirstFrame('/api/site/build-stream');
    assert.match(mainFrame, /event: build/);
    assert.match(mainFrame, /"build":"deadbeef1234"/);

    const techFrame = await readFirstFrame('/tech/api/site/build-stream');
    assert.match(techFrame, /event: build/);
    assert.match(techFrame, /"build":"deadbeef1234"/);

    if (process.platform !== 'win32') {
      const restartSeen = await new Promise((resolve, reject) => {
        let buf = '';
        const req = http.get(new URL('/api/site/build-stream', srv.base), res => {
          res.setEncoding('utf8');
          res.on('data', chunk => {
            buf += chunk;
            if (buf.includes('event: build') && !srv.child.killed) {
              srv.child.kill('SIGTERM');
            }
            if (buf.includes('event: restarting')) {
              req.destroy();
              resolve(buf);
            }
          });
          res.on('end', () => resolve(buf));
        });
        req.on('error', err => { if (err.code !== 'ECONNRESET') reject(err); });
        setTimeout(() => { req.destroy(); reject(new Error('restarting event timeout')); }, 5000);
      });
      assert.match(restartSeen, /event: restarting/);
    }
  } finally {
    try { srv.child.kill(); } catch {}
  }
});
