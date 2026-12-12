'use strict';

/**
 * WA-SCRM V3 PostgreSQL-Backed Authentication & Session Store.
 * 100% compatible with existing `scrypt$N$r$p$salt$key` password hashes migrated from `auth.db`.
 */

const crypto = require('node:crypto');

const ROLES = ['agent', 'supervisor', 'admin', 'tech'];
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 128;
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };
const SESSION_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_MAX_MS = 30 * 24 * 60 * 60 * 1000;
const TOUCH_EVERY_MS = 60 * 1000;

const problem = (code, status = 400) => Object.assign(new Error(code), { code, status });
const tokenHash = token => crypto.createHash('sha256').update(String(token)).digest('hex');

const scryptAsync = (password, salt, options) => new Promise((resolve, reject) => {
  crypto.scrypt(password, salt, options.keylen, { N: options.N, r: options.r, p: options.p }, (err, key) => (err ? reject(err) : resolve(key)));
});

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scryptAsync(password, salt, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}

async function checkPassword(password, stored) {
  const [scheme, N, r, p, salt, key] = String(stored || '').split('$');
  if (scheme !== 'scrypt') return false;
  const expected = Buffer.from(key, 'base64');
  const actual = await scryptAsync(password, Buffer.from(salt, 'base64'), { N: Number(N), r: Number(r), p: Number(p), keylen: expected.length });
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function publicUser(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    username: row.username,
    name: row.name,
    englishName: row.english_name || '',
    role: row.role,
    site: row.legacy_site || null,
    primaryWorkspaceUid: row.primary_workspace_uid || null,
    mustChangePassword: Boolean(row.must_change),
    disabled: Boolean(row.disabled),
  };
}

function createPgAuth(pools, { now = () => Date.now() } = {}) {
  const decoyPromise = hashPassword(crypto.randomBytes(16).toString('hex'));

  async function createUser({ username, name, englishName = '', role = 'agent', primaryWorkspaceUid = null, legacySite = null, password, mustChange = false }) {
    const uname = String(username || '').trim().toLowerCase();
    if (!USERNAME_RE.test(uname)) throw problem('invalid-username', 400);
    if (!ROLES.includes(role)) throw problem('invalid-role', 400);
    if (!String(name || '').trim()) throw problem('invalid-name', 400);
    const pwd = String(password || '');
    if (pwd.length < PASSWORD_MIN || pwd.length > PASSWORD_MAX) throw problem('invalid-password', 400);
    const hashed = await hashPassword(pwd);
    return pools.withAdminTx(async client => {
      const exists = await client.query(`SELECT 1 FROM v3_users WHERE username = $1`, [uname]);
      if (exists.rows.length) throw problem('username-taken', 409);
      const res = await client.query(
        `INSERT INTO v3_users(username, name, english_name, role, primary_workspace_uid, legacy_site, password_hash, must_change, disabled)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, FALSE)
         RETURNING *`,
        [uname, String(name).trim(), String(englishName || '').trim(), role, primaryWorkspaceUid, legacySite, hashed, Boolean(mustChange)]
      );
      return { user: publicUser(res.rows[0]) };
    });
  }

  async function signIn(username, password) {
    const uname = String(username || '').trim().toLowerCase();
    const res = await pools.adminPool.query(`SELECT * FROM v3_users WHERE username = $1`, [uname]);
    const row = res.rows[0] || null;
    const overlong = typeof password !== 'string' || password.length > PASSWORD_MAX;
    const ok = await checkPassword(overlong ? '' : password, row ? row.password_hash : await decoyPromise);
    if (!row || overlong || !ok || row.disabled) {
      throw problem('invalid-credentials', 401);
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const t = now();
    await pools.adminPool.query(
      `INSERT INTO v3_sessions(token_hash, user_id, created_at, last_seen) VALUES ($1, $2, $3, $4)`,
      [tokenHash(token), row.id, t, t]
    );
    return { token, user: publicUser(row) };
  }

  async function issueSession(username) {
    const uname = String(username || '').trim().toLowerCase();
    const res = await pools.adminPool.query(`SELECT * FROM v3_users WHERE username = $1`, [uname]);
    const row = res.rows[0];
    if (!row || row.disabled) throw problem('invalid-credentials', 401);
    const token = crypto.randomBytes(32).toString('base64url');
    const t = now();
    await pools.adminPool.query(
      `INSERT INTO v3_sessions(token_hash, user_id, created_at, last_seen) VALUES ($1, $2, $3, $4)`,
      [tokenHash(token), row.id, t, t]
    );
    return { token, user: publicUser(row) };
  }

  async function sessionUser(token) {
    if (typeof token !== 'string' || !token) return null;
    const h = tokenHash(token);
    const res = await pools.adminPool.query(
      `SELECT s.created_at AS session_created, s.last_seen, u.*
       FROM v3_sessions s
       JOIN v3_users u ON u.id = s.user_id
       WHERE s.token_hash = $1`,
      [h]
    );
    const row = res.rows[0];
    if (!row) return null;
    const t = now();
    if (row.disabled || t - Number(row.last_seen) > SESSION_IDLE_MS || t - Number(row.session_created) > SESSION_MAX_MS) {
      await pools.adminPool.query(`DELETE FROM v3_sessions WHERE token_hash = $1`, [h]);
      return null;
    }
    if (t - Number(row.last_seen) > TOUCH_EVERY_MS) {
      await pools.adminPool.query(`UPDATE v3_sessions SET last_seen = $1 WHERE token_hash = $2`, [t, h]);
    }
    return publicUser(row);
  }

  async function setDisabled(username, disabled) {
    const uname = String(username || '').trim().toLowerCase();
    return pools.withAdminTx(async client => {
      const res = await client.query(
        `UPDATE v3_users SET disabled = $2, updated_at = NOW() WHERE username = $1 RETURNING *`,
        [uname, Boolean(disabled)]
      );
      if (!res.rows.length) throw problem('unknown-user', 404);
      if (disabled) {
        await client.query(`DELETE FROM v3_sessions WHERE user_id = $1`, [res.rows[0].id]);
      }
      return publicUser(res.rows[0]);
    });
  }

  async function signOut(token) {
    if (typeof token === 'string' && token) {
      await pools.adminPool.query(`DELETE FROM v3_sessions WHERE token_hash = $1`, [tokenHash(token)]);
    }
  }

  async function listUsers() {
    const res = await pools.adminPool.query(`SELECT * FROM v3_users ORDER BY role, username`);
    return res.rows.map(publicUser);
  }

  return { createUser, signIn, issueSession, sessionUser, setDisabled, signOut, listUsers, hashPassword };
}

module.exports = { createPgAuth, hashPassword, checkPassword, publicUser };
