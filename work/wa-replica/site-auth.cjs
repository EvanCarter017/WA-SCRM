// Accounts and sign-in sessions of the platform. One database file holds every account: employees ("agent",
// each belonging to one sub-site), supervisors and administrators. Passwords are stored as scrypt hashes,
// session tokens as SHA-256 hashes; neither a password nor a token is ever logged.
// Needs Node 22.13 or newer (built-in SQLite).
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');

const ROLES = ['agent', 'supervisor', 'admin', 'tech'];
const USERNAME = /^[a-z0-9][a-z0-9._-]{2,31}$/;
const SITE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const RESERVED_SITES = new Set(['master', 'gateway', 'provisioner']);
const MAX_EXTRA_SITES = 20;

function userAllowedSites(user) {
  if (!user) return [];
  const out = [];
  const add = raw => {
    const clean = String(raw || '').trim().toLowerCase();
    if (clean && SITE_ID_RE.test(clean) && !RESERVED_SITES.has(clean) && !out.includes(clean)) out.push(clean);
  };
  if (user.site) add(user.site);
  if (Array.isArray(user.sites)) for (const s of user.sites) add(s);
  if (Array.isArray(user.extraSites)) for (const s of user.extraSites) add(s);
  return out;
}

function userCanAccessSite(user, siteId) {
  if (!user) return false;
  const clean = String(siteId || '').trim().toLowerCase();
  if (!clean) return false;
  if (user.role === 'admin' || user.role === 'supervisor') return true;
  if (user.role !== 'agent') return false;
  if (String(user.site || '').trim().toLowerCase() === clean) return true;
  return userAllowedSites(user).includes(clean);
}
// Eight characters since 2026-11-23, on the owner's decision: the system is used internally for now. To be
// raised again (it was ten) before it is opened to outside services.
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 128;
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };
const SESSION_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_MAX_MS = 30 * 24 * 60 * 60 * 1000;
const TOUCH_EVERY_MS = 60 * 1000;
const LOCK_AFTER = 5;
const LOCK_MS = 5 * 60 * 1000;

const problem = code => Object.assign(new Error(code), { code });
const scrypt = (password, salt, options) => new Promise((resolve, reject) => {
  crypto.scrypt(password, salt, options.keylen, { N: options.N, r: options.r, p: options.p }, (error, key) => error ? reject(error) : resolve(key));
});
const tokenHash = token => crypto.createHash('sha256').update(token).digest('hex');

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}

async function checkPassword(password, stored) {
  const [scheme, N, r, p, salt, key] = String(stored).split('$');
  if (scheme !== 'scrypt') return false;
  const expected = Buffer.from(key, 'base64');
  const actual = await scrypt(password, Buffer.from(salt, 'base64'), { N: Number(N), r: Number(r), p: Number(p), keylen: expected.length });
  return crypto.timingSafeEqual(actual, expected);
}

// A password people can type: 16 characters without look-alikes.
function temporaryPassword() {
  const letters = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.randomBytes(16), byte => letters[byte % letters.length]).join('');
}

function validPassword(password) {
  return typeof password === 'string' && password.length >= PASSWORD_MIN && password.length <= PASSWORD_MAX;
}

// Opens (and creates) the account database. now() is replaceable for tests.
function openAuth(file, { now = () => Date.now() } = {}) {
  const db = new DatabaseSync(file);
  // The servers of several sub-sites and the administration tool use this file at the same time: a write waits
  // for another one that is under way instead of failing.
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('agent', 'supervisor', 'admin', 'tech')),
      site TEXT,
      password TEXT NOT NULL,
      must_change INTEGER NOT NULL DEFAULT 1,
      disabled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      last_seen INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE TABLE IF NOT EXISTS user_sites (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      site TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (user_id, site)
    );
    CREATE INDEX IF NOT EXISTS idx_user_sites_site ON user_sites(site);
    CREATE TABLE IF NOT EXISTS site_links (
      site_a TEXT NOT NULL,
      site_b TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (site_a, site_b),
      CHECK (site_a < site_b)
    );
    CREATE INDEX IF NOT EXISTS idx_site_links_b ON site_links(site_b);
    CREATE TABLE IF NOT EXISTS auth_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  // Idempotent migration for existing auth.db databases created before the 'tech' role existed.
  const usersDdl = String(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get()?.sql || '');
  if (usersDdl && !usersDdl.includes("'tech'")) {
    db.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;');
    try {
      db.exec(`
        CREATE TABLE users_v2 (
          id INTEGER PRIMARY KEY,
          username TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('agent', 'supervisor', 'admin', 'tech')),
          site TEXT,
          password TEXT NOT NULL,
          must_change INTEGER NOT NULL DEFAULT 1,
          disabled INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        INSERT INTO users_v2 (id, username, name, role, site, password, must_change, disabled, created_at)
          SELECT id, username, name, role, site, password, must_change, disabled, created_at FROM users;
        DROP TABLE users;
        ALTER TABLE users_v2 RENAME TO users;
        COMMIT;
      `);
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
  }
  const walTimer = setInterval(() => { try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {} }, 6 * 60 * 60 * 1000);
  walTimer.unref();
  const failures = new Map(); // username → { count, lockedUntil }
  const iso = () => new Date(now()).toISOString();
  const normSite = raw => {
    const s = String(raw || '').trim().toLowerCase();
    return s && SITE_ID_RE.test(s) && !RESERVED_SITES.has(s) ? s : '';
  };
  const canonicalEdge = (a, b) => {
    const sa = normSite(a), sb = normSite(b);
    if (!sa || !sb || sa === sb) return null;
    return sa < sb ? [sa, sb] : [sb, sa];
  };
  // One-time idempotent migration of legacy directed user_sites -> undirected site_links graph edges.
  // Guarded by auth_meta so unlinking a migrated edge never resurrects on subsequent restarts.
  if (!db.prepare("SELECT 1 FROM auth_meta WHERE key = 'site_links_migrated_v1'").get()) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const legacyEdges = db.prepare(`
        SELECT u.site AS primary_site, us.site AS extra_site, us.created_at
        FROM user_sites us
        JOIN users u ON u.id = us.user_id
        WHERE u.role = 'agent'
        ORDER BY us.created_at ASC, us.rowid ASC
      `).all();
      const insEdge = db.prepare('INSERT OR IGNORE INTO site_links (site_a, site_b, created_at) VALUES (?, ?, ?)');
      for (const e of legacyEdges) {
        const pair = canonicalEdge(e.primary_site, e.extra_site);
        if (pair) insEdge.run(pair[0], pair[1], e.created_at || iso());
      }
      db.prepare("INSERT OR REPLACE INTO auth_meta (key, value) VALUES ('site_links_migrated_v1', '1')").run();
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }
  const listSiteLinks = () => db.prepare('SELECT site_a, site_b FROM site_links ORDER BY created_at ASC, rowid ASC')
    .all()
    .map(r => canonicalEdge(r.site_a, r.site_b))
    .filter(Boolean);
  // BFS connected component of an undirected site graph starting at `startSite`.
  // Returns all other reachable sites in deterministic discovery order (direct neighbors first, then transitive hops).
  const connectedSitesOf = startSite => {
    const root = normSite(startSite);
    if (!root) return [];
    const edges = listSiteLinks();
    if (!edges.length) return [];
    const adj = new Map();
    const pushAdj = (u, v) => {
      if (!adj.has(u)) adj.set(u, []);
      adj.get(u).push(v);
    };
    for (const [a, b] of edges) {
      pushAdj(a, b);
      pushAdj(b, a);
    }
    if (!adj.has(root)) return [];
    const visited = new Set([root]);
    const queue = [root];
    const extra = [];
    while (queue.length) {
      const cur = queue.shift();
      for (const next of (adj.get(cur) || [])) {
        if (visited.has(next)) continue;
        visited.add(next);
        extra.push(next);
        queue.push(next);
      }
    }
    return extra;
  };
  const listExtraSitesByUserId = userId => {
    if (!Number.isInteger(Number(userId)) || Number(userId) <= 0) return [];
    return db.prepare('SELECT site FROM user_sites WHERE user_id = ? ORDER BY created_at ASC, site ASC')
      .all(Number(userId))
      .map(r => String(r.site || '').trim().toLowerCase())
      .filter(s => SITE_ID_RE.test(s) && !RESERVED_SITES.has(s));
  };
  const publicUser = row => {
    if (!row) return null;
    const primarySite = normSite(row.site) || null;
    const extraSites = row.role === 'agent'
      ? (primarySite ? connectedSitesOf(primarySite) : listExtraSitesByUserId(row.id))
      : [];
    const sites = row.role === 'agent'
      ? [...(primarySite ? [primarySite] : []), ...extraSites]
      : [];
    return {
      id: row.id,
      username: row.username,
      name: row.name,
      role: row.role,
      site: row.site,
      extraSites,
      sites,
      mustChangePassword: Boolean(row.must_change),
      disabled: Boolean(row.disabled),
    };
  };
  const byName = username => db.prepare('SELECT * FROM users WHERE username = ?').get(String(username || '').trim().toLowerCase());
  // The hash a sign-in is compared with when the account does not exist, so that it takes as long as a real one.
  const decoy = hashPassword(crypto.randomBytes(16).toString('hex'));

  function recordFailure(key) {
    const t = now(), latest = failures.get(key);
    const count = (latest && latest.lockedUntil <= t && latest.count >= LOCK_AFTER ? 0 : latest?.count || 0) + 1;
    // Evict expired or oldest unlocked entries instead of clearing the whole map, so made-up names cannot reset a lock.
    if (!failures.has(key) && failures.size >= 5000) {
      for (const [k, entry] of failures) {
        if (entry.lockedUntil && entry.lockedUntil <= t) failures.delete(k);
        if (failures.size < 5000) break;
      }
      if (failures.size >= 5000) {
        for (const [k, entry] of failures) {
          if (entry.lockedUntil <= t) { failures.delete(k); break; }
        }
      }
      if (failures.size >= 5000) failures.delete(failures.keys().next().value);
    }
    failures.delete(key);
    failures.set(key, { count, lockedUntil: count >= LOCK_AFTER ? t + LOCK_MS : 0 });
  }

  // mustChange: the account's owner has to set a password of their own at the first sign-in. It is so unless
  // whoever makes the account gives it the password it is to keep.
  async function createUser({ username, name, role, site = null, password, mustChange = true }) {
    const normalised = String(username || '').trim().toLowerCase();
    if (!USERNAME.test(normalised)) throw problem('invalid-username');
    if (!ROLES.includes(role)) throw problem('invalid-role');
    if (role === 'agent' && !site) throw problem('site-required');
    if (!String(name || '').trim()) throw problem('invalid-name');
    if (byName(normalised)) throw problem('username-taken');
    const initial = password === undefined ? temporaryPassword() : password;
    if (!validPassword(initial)) throw problem('invalid-password');
    db.prepare('INSERT INTO users (username, name, role, site, password, must_change, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(normalised, String(name).trim(), role, role === 'agent' ? String(site) : null, await hashPassword(initial), mustChange ? 1 : 0, iso());
    return { user: publicUser(byName(normalised)), password: initial };
  }

  // An administrator's reset: a new temporary password, to be changed at the next sign-in; every session ends.
  async function resetPassword(username) {
    const row = byName(username);
    if (!row) throw problem('unknown-user');
    const password = temporaryPassword();
    db.prepare('UPDATE users SET password = ?, must_change = 1 WHERE id = ?').run(await hashPassword(password), row.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.id);
    failures.delete(row.username);
    return { user: publicUser(byName(row.username)), password };
  }

  // The owner's own change. Ends every other session of the account.
  async function changePassword(userId, current, next, keepToken) {
    const row = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!row) throw problem('invalid-credentials');
    const pwKey = 'pw:' + row.username;
    const failed = failures.get(pwKey);
    if (failed && failed.lockedUntil > now()) throw Object.assign(problem('too-many-attempts'), { retryAfter: Math.ceil((failed.lockedUntil - now()) / 1000) });
    const overlong = typeof current !== 'string' || current.length > PASSWORD_MAX;
    const ok = await checkPassword(overlong ? '' : current, row.password);
    if (overlong || !ok) {
      recordFailure(pwKey);
      throw problem('invalid-credentials');
    }
    failures.delete(pwKey);
    if (!validPassword(next) || next === current) throw problem('invalid-password');
    db.prepare('UPDATE users SET password = ?, must_change = 0 WHERE id = ?').run(await hashPassword(next), row.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(row.id, keepToken ? tokenHash(keepToken) : '');
    return publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(userId));
  }

  function setRole(username, role) {
    const row = byName(username);
    if (!row) throw problem('unknown-user');
    if (!ROLES.includes(role)) throw problem('invalid-role');
    if (role === 'agent' && !row.site) throw problem('site-required');
    db.prepare('UPDATE users SET role = ?, site = ? WHERE id = ?').run(role, role === 'agent' ? row.site : null, row.id);
    if (role !== row.role && role !== 'admin') db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.id);
    return publicUser(byName(row.username));
  }

  function setDisabled(username, disabled) {
    const row = byName(username);
    if (!row) throw problem('unknown-user');
    db.prepare('UPDATE users SET disabled = ? WHERE id = ?').run(disabled ? 1 : 0, row.id);
    if (disabled) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.id);
    return publicUser(byName(row.username));
  }

  // Hand over an account to a successor: updates display name (and optional username while keeping site unchanged),
  // sets a new initial password (must_change = 1), re-enables if disabled, and deletes every active session at once.
  async function handoverUser(username, { name, newUsername, password } = {}) {
    const row = byName(username);
    if (!row) throw problem('unknown-user');
    const cleanName = String(name || '').trim();
    if (!cleanName) throw problem('invalid-name');
    const nextUsername = newUsername !== undefined && String(newUsername).trim()
      ? String(newUsername).trim().toLowerCase()
      : row.username;
    if (!USERNAME.test(nextUsername)) throw problem('invalid-username');
    if (nextUsername !== row.username && byName(nextUsername)) throw problem('username-taken');
    const initial = password === undefined || password === '' ? temporaryPassword() : password;
    if (!validPassword(initial)) throw problem('invalid-password');
    const hashed = await hashPassword(initial);
    db.exec('BEGIN IMMEDIATE');
    try {
      const fresh = db.prepare('SELECT id, username FROM users WHERE id = ?').get(row.id);
      if (!fresh) throw problem('unknown-user');
      if (nextUsername !== fresh.username && byName(nextUsername)) throw problem('username-taken');
      const changed = db.prepare('UPDATE users SET username = ?, name = ?, password = ?, must_change = 1, disabled = 0 WHERE id = ?')
        .run(nextUsername, cleanName, hashed, row.id);
      if (!changed.changes) throw problem('unknown-user');
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.id);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      if (String(error?.message || '').includes('UNIQUE')) throw problem('username-taken');
      throw error;
    }
    failures.delete(row.username);
    failures.delete('pw:' + row.username);
    failures.delete(nextUsername);
    failures.delete('pw:' + nextUsername);
    return { user: publicUser(byName(nextUsername)), password: initial, oldUsername: row.username };
  }

  // An account deleted for good: with it its sessions (the table deletes them with the account) and what was
  // counted of its sign-ins.
  function deleteUser(username) {
    const row = byName(username);
    if (!row) throw problem('unknown-user');
    db.prepare('DELETE FROM users WHERE id = ?').run(row.id);
    failures.delete(row.username);
    failures.delete('pw:' + row.username);
    return publicUser(row);
  }

  // Checks a sign-in. Resolves to { token, user }; every failure is the same error, except a temporary lock.
  async function signIn(username, password) {
    const key = String(username || '').trim().toLowerCase();
    const failed = failures.get(key);
    if (failed && failed.lockedUntil > now()) throw Object.assign(problem('too-many-attempts'), { retryAfter: Math.ceil((failed.lockedUntil - now()) / 1000) });
    const row = byName(key);
    const overlong = typeof password !== 'string' || password.length > PASSWORD_MAX;
    const matches = await checkPassword(overlong ? '' : password, row ? row.password : await decoy);
    if (!row || overlong || !matches || row.disabled) {
      recordFailure(key);
      throw problem('invalid-credentials');
    }
    failures.delete(key);
    const token = crypto.randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, last_seen) VALUES (?, ?, ?, ?)').run(tokenHash(token), row.id, now(), now());
    return { token, user: publicUser(row) };
  }

  // Issues a standard platform session after an external verified SSO / OIDC identity check (never used without verified IdP token).
  function issueSession(username) {
    const key = String(username || '').trim().toLowerCase();
    const row = byName(key);
    if (!row || row.disabled) throw problem('invalid-credentials');
    const token = crypto.randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, last_seen) VALUES (?, ?, ?, ?)').run(tokenHash(token), row.id, now(), now());
    return { token, user: publicUser(row) };
  }

  // The signed-in user of a token, or null. A session ends after seven idle days and after thirty days at most.
  function sessionUser(token) {
    if (typeof token !== 'string' || !token) return null;
    const hash = tokenHash(token);
    const row = db.prepare('SELECT s.created_at AS session_created, s.last_seen, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?').get(hash);
    if (!row) return null;
    if (row.disabled || now() - row.last_seen > SESSION_IDLE_MS || now() - row.session_created > SESSION_MAX_MS) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash);
      return null;
    }
    if (now() - row.last_seen > TOUCH_EVERY_MS) db.prepare('UPDATE sessions SET last_seen = ? WHERE token_hash = ?').run(now(), hash);
    return publicUser(row);
  }

  function signOut(token) {
    if (typeof token === 'string' && token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash(token));
  }

  function revokeSessions(username, { keepToken = '' } = {}) {
    const row = byName(username);
    if (!row) return 0;
    const keep = typeof keepToken === 'string' && keepToken ? tokenHash(keepToken) : '';
    const res = keep
      ? db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(row.id, keep)
      : db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.id);
    return Number(res.changes || 0);
  }

  function setUserSites(username, rawExtraSites = []) {
    const row = byName(username);
    if (!row) throw problem('unknown-user');
    if (row.role !== 'agent') throw problem('invalid-role');
    if (!Array.isArray(rawExtraSites)) throw problem('invalid-request');
    const primary = normSite(row.site);
    const cleaned = [];
    for (const item of rawExtraSites) {
      const slug = String(item || '').trim().toLowerCase();
      if (!slug || slug === primary) continue;
      if (!SITE_ID_RE.test(slug) || RESERVED_SITES.has(slug)) throw problem('invalid-request');
      if (!cleaned.includes(slug)) cleaned.push(slug);
    }
    if (cleaned.length > MAX_EXTRA_SITES) throw problem('limit-reached');
    const ts = iso();
    db.exec('BEGIN IMMEDIATE');
    try {
      if (primary) {
        const keepNeighbors = new Set(cleaned);
        const existing = db.prepare('SELECT site_a, site_b FROM site_links WHERE site_a = ? OR site_b = ?').all(primary, primary);
        const delEdge = db.prepare('DELETE FROM site_links WHERE site_a = ? AND site_b = ?');
        for (const e of existing) {
          const other = e.site_a === primary ? e.site_b : e.site_a;
          if (!keepNeighbors.has(other)) delEdge.run(e.site_a, e.site_b);
        }
        const insEdge = db.prepare('INSERT OR IGNORE INTO site_links (site_a, site_b, created_at) VALUES (?, ?, ?)');
        for (const slug of cleaned) {
          const pair = canonicalEdge(primary, slug);
          if (pair) insEdge.run(pair[0], pair[1], ts);
        }
        if (connectedSitesOf(primary).length > MAX_EXTRA_SITES) {
          throw problem('limit-reached');
        }
      } else {
        db.prepare('DELETE FROM user_sites WHERE user_id = ?').run(row.id);
        const ins = db.prepare('INSERT INTO user_sites (user_id, site, created_at) VALUES (?, ?, ?)');
        for (const slug of cleaned) ins.run(row.id, slug, ts);
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
    return publicUser(byName(row.username));
  }

  function listUsersForSite(siteId) {
    const clean = normSite(siteId);
    if (!clean) return [];
    const comp = [clean, ...connectedSitesOf(clean)];
    const ph = comp.map(() => '?').join(', ');
    const rows = db.prepare(`
      SELECT DISTINCT u.*
      FROM users u
      LEFT JOIN user_sites us ON us.user_id = u.id
      WHERE u.disabled = 0
        AND u.role = 'agent'
        AND (
          lower(COALESCE(u.site, '')) IN (${ph})
          OR (COALESCE(u.site, '') = '' AND lower(COALESCE(us.site, '')) IN (${ph}))
        )
      ORDER BY u.id ASC
    `).all(...comp, ...comp);
    return rows.map(publicUser);
  }

  const listUsers = () => db.prepare('SELECT * FROM users ORDER BY username').all().map(publicUser);
  return { createUser, resetPassword, changePassword, setRole, setDisabled, setUserSites, listSiteLinks, listUsersForSite, handoverUser, deleteUser, signIn, issueSession, sessionUser, signOut, revokeSessions, listUsers, close: () => { clearInterval(walTimer); try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {} db.close(); } };
}

module.exports = { openAuth, validPassword, userAllowedSites, userCanAccessSite, ROLES, PASSWORD_MIN, SESSION_IDLE_MS, SESSION_MAX_MS, LOCK_AFTER, LOCK_MS, MAX_EXTRA_SITES };
