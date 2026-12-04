const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openData } = require('./site-data.cjs');
const { auditDataDir } = require('./health-audit.cjs');

function makeWaDb(file, maxSeq, accountCount = 1) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE account (id TEXT PRIMARY KEY, session TEXT NOT NULL, hook TEXT NOT NULL, at TEXT NOT NULL);
    CREATE TABLE event (seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, account TEXT NOT NULL, name TEXT NOT NULL, at TEXT NOT NULL, body TEXT NOT NULL);
  `);
  for (let i = 0; i < accountCount; i += 1) {
    db.prepare('INSERT INTO account (id, session, hook, at) VALUES (?, ?, ?, ?)').run(`a${i}`, `s${i}`, `h${i}`, new Date().toISOString());
  }
  if (maxSeq > 0) {
    db.prepare('INSERT INTO event (seq, key, account, name, at, body) VALUES (?, ?, ?, ?, ?, ?)').run(maxSeq, `k${maxSeq}`, 'a0', 'message.ack', new Date().toISOString(), '{}');
  }
  db.close();
}

test('health-audit passes on healthy, aligned, and uninitialized subsites', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-audit-ok-'));
  try {
    const master = openData(path.join(dir, 'site-master.db'));
    master.write({ baseVersion: 0, set: { sharedPriceList: null }, by: 'admin' });
    master.close();

    const s1 = openData(path.join(dir, 'site-alpha.db'));
    s1.write({ baseVersion: 0, set: { waCursor: 150, 'messages/c1': [{ id: 'm1', side: 'out', status: 'read', at: 1000 }] }, by: 'alpha' });
    s1.close();
    makeWaDb(path.join(dir, 'wa-alpha.db'), 155, 1);

    // Unused subsite with empty DBs (like digua)
    const s2 = openData(path.join(dir, 'site-empty.db'));
    s2.close();
    makeWaDb(path.join(dir, 'wa-empty.db'), 0, 0);

    const res = auditDataDir(dir, { now: 1_800_000_000_000 });
    assert.equal(res.ok, true);
    assert.deepEqual(res.errors, []);
    assert.deepEqual(res.warnings, []);
    assert.equal(res.sites.length, 2);
    assert.deepEqual(res.sites.map(s => [s.site, s.waCursor, s.waMaxSeq, s.waAccounts]), [
      ['alpha', 150, 155, 1],
      ['empty', null, 0, 0],
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('health-audit fails on epoch-ms waCursor and cursor ahead of waMaxSeq, warns on stuck sending', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-audit-bad-'));
  try {
    const now = 1_800_000_000_000;
    const sBad = openData(path.join(dir, 'site-lijun.db'));
    sBad.write({ baseVersion: 0, set: { waCursor: 1796372133869 }, by: 'lijun' });
    sBad.close();
    makeWaDb(path.join(dir, 'wa-lijun.db'), 1658, 1);

    const sAhead = openData(path.join(dir, 'site-ahead.db'));
    sAhead.write({ baseVersion: 0, set: { waCursor: 2000 }, by: 'ahead' });
    sAhead.close();
    makeWaDb(path.join(dir, 'wa-ahead.db'), 1500, 1);

    const sWarn = openData(path.join(dir, 'site-warn.db'));
    sWarn.write({
      baseVersion: 0,
      set: {
        waCursor: 10,
        'messages/c1': [{ id: 'm1', side: 'out', status: 'sending', at: now - 10 * 60 * 1000 }],
      },
      by: 'warn',
    });
    sWarn.close();
    makeWaDb(path.join(dir, 'wa-warn.db'), 10, 1);

    const res = auditDataDir(dir, { now });
    assert.equal(res.ok, false);
    assert(res.errors.some(e => e.includes('lijun: epoch-ms waCursor=1796372133869')), res.errors.join('\n'));
    assert(res.errors.some(e => e.includes('lijun: waCursor(1796372133869) > waMaxSeq(1658)')), res.errors.join('\n'));
    assert(res.errors.some(e => e.includes('ahead: waCursor(2000) > waMaxSeq(1500)')), res.errors.join('\n'));
    assert.deepEqual(res.warnings, ['warn: stuck sending messages=1']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function startServe(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'serve.cjs'), '0'], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('serve startup timeout')); }, 10000);
    child.stdout.on('data', chunk => {
      out += chunk.toString('utf8');
      const m = out.match(/PREVIEW_URL=(http:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve({ base: m[1], stop: () => new Promise(r => { child.once('exit', () => r()); child.kill('SIGTERM'); }) });
      }
    });
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`serve exited early (${code})`));
    });
  });
}

test('serve.cjs emits X-WA-Build header on master/default and omits it on sub-site servers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-build-hdr-'));
  const masterSrv = await startServe({ WA_SCRM_DATA_DIR: dir, WA_SCRM_SITE_ID: 'master' });
  const subSrv = await startServe({ WA_SCRM_DATA_DIR: dir, WA_SCRM_SITE_ID: 'agent1' });
  try {
    const r1 = await fetch(`${masterSrv.base}/api/site/status`);
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), { enabled: true, site: 'master' });
    const tag = r1.headers.get('x-wa-build');
    assert.match(String(tag || ''), /^[a-f0-9]{12}$/, 'master must send a 12-hex X-WA-Build header');

    const r2 = await fetch(`${subSrv.base}/api/site/status`);
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('x-wa-build'), null, 'sub-site container must omit X-WA-Build to avoid rolling-upgrade false positives');
  } finally {
    await masterSrv.stop();
    await subSrv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
