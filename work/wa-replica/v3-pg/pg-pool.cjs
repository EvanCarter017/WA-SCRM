'use strict';

/**
 * WA-SCRM V3 PostgreSQL Dual-Pool & Fail-Closed RLS Transaction Runner.
 *
 * Security invariant:
 * - `adminPool` connects as `scrm_admin` (DDL migrations, prod snapshot import, background webhooks).
 * - `appPool` connects as `scrm_app` (NOSUPERUSER, NOBYPASSRLS) for ALL user-facing HTTP queries.
 * - Every request runs inside `withTenantTx()` which sets transaction-local GUCs via
 *   `set_config(..., true)` so pooled connections NEVER retain prior caller privileges.
 */

const { Pool } = require('pg');

const WS_UID_RE = /^ws_[a-f0-9]{16,32}$/;

function createPgPools({
  adminUrl = process.env.WA_SCRM_PG_ADMIN_URL || process.env.WA_SCRM_V3_PG_ADMIN_URL || 'postgres://scrm_admin:sandbox_v3_admin_pass_2026@127.0.0.1:5439/wa_scrm_v3',
  appUrl = process.env.WA_SCRM_PG_URL || process.env.WA_SCRM_V3_PG_APP_URL || 'postgres://scrm_app:sandbox_v3_app_pass_2026@127.0.0.1:5439/wa_scrm_v3',
  max = 25,
} = {}) {
  const adminPool = new Pool({
    connectionString: adminUrl,
    max: Math.max(4, Math.min(max, 12)),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  });
  const appPool = new Pool({
    connectionString: appUrl,
    max,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  });

  async function withAdminTx(fn) {
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.actor_role', 'system', true)");
      await client.query("SELECT set_config('app.actor_username', 'system', true)");
      await client.query("SELECT set_config('app.allowed_workspaces', '', true)");
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch {}
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Executes `fn(client)` inside a PostgreSQL transaction using the non-superuser `scrm_app` role
   * with strictly scoped transaction-local RLS context (`SET LOCAL` semantics).
   */
  async function withTenantTx({ role = 'anonymous', username = '', allowedWorkspaces = [] } = {}, fn) {
    const safeRole = ['admin', 'supervisor', 'agent', 'tech', 'system'].includes(role) ? role : 'anonymous';
    const safeUser = String(username || '').trim().toLowerCase().slice(0, 64);
    const cleanWs = [...new Set(
      (Array.isArray(allowedWorkspaces) ? allowedWorkspaces : [])
        .map(w => String(w || '').trim())
        .filter(w => WS_UID_RE.test(w))
    )];
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.actor_role', $1, true)", [safeRole]);
      await client.query("SELECT set_config('app.actor_username', $1, true)", [safeUser]);
      await client.query("SELECT set_config('app.allowed_workspaces', $1, true)", [cleanWs.join(',')]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch {}
      throw err;
    } finally {
      client.release();
    }
  }

  async function close() {
    await Promise.allSettled([appPool.end(), adminPool.end()]);
  }

  return { adminPool, appPool, withAdminTx, withTenantTx, close };
}

module.exports = { createPgPools, WS_UID_RE };
