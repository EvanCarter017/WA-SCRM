'use strict';

/**
 * WA-SCRM V3 Production Governance & Wave M1 Shadow-Sync HTTP API Router.
 *
 * Mounted on `wa-scrm-master` (and `default` in tests) when PostgreSQL is configured via
 * `WA_SCRM_PG_URL` (or `WA_SCRM_V3_PG_APP_URL`).
 *
 * Security & Wave M1 boundaries:
 * - Zero separate authentication system: reuses production `site.authenticate(req)` sessions.
 * - Strict RBAC: `tech` is 403 on ALL `/api/v3/*` routes; `agent` may ONLY call
 *   `GET /api/v3/me/workspaces` (enforced by PG `scrm_app` NOBYPASSRLS Kernel RLS);
 *   only `admin` and `supervisor` may access governance, token reveal, inherit, revoke, audit,
 *   global person panorama, and shadow-sync endpoints.
 * - Same-origin CSRF guard on all mutating `POST` requests.
 * - Production vault key guard: refuses sandbox fallback key unless explicitly allowed in tests.
 * - Live traffic remains 100% on SQLite in Wave M1; PG operates as shadow truth + governance vault.
 */

const { initV3Schema } = require('./schema.cjs');
const gov = require('./workspace-governance.cjs');
const { createPgAuth } = require('./auth-store.cjs');
const { createShadowSyncManager } = require('./shadow-sync.cjs');

const MAX_BODY_BYTES = 1024 * 1024;
const SANDBOX_FALLBACK_KEY = 'wa-scrm-v3-sandbox-vault-master-key-2026';
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'same-origin',
};

function sendJson(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SEC_HEADERS,
  });
  res.end(JSON.stringify(body));
}

function sameOriginOk(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = String(req.headers.host || '').trim().toLowerCase();
  if (!host) return false;
  try {
    const u = new URL(origin);
    const hasPort = host.startsWith('[') ? host.includes(']:') : host.includes(':');
    return hasPort ? u.host.toLowerCase() === host : u.hostname.toLowerCase() === host;
  } catch {
    return false;
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', c => {
      bytes += c.length;
      if (bytes > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('too-large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error('invalid-json'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function extractPasswordFromUrl(connUrl) {
  try {
    const u = new URL(connUrl);
    return decodeURIComponent(u.password || '');
  } catch {
    return '';
  }
}

function isV3Route(pathname) {
  return pathname === '/api/v3' || pathname.startsWith('/api/v3/');
}

function createV3GovernanceApi({
  dir,
  site,
  appUrl = process.env.WA_SCRM_PG_URL || process.env.WA_SCRM_V3_PG_APP_URL || '',
  adminUrl = process.env.WA_SCRM_PG_ADMIN_URL || process.env.WA_SCRM_V3_PG_ADMIN_URL || '',
  appPassword = process.env.WA_SCRM_PG_APP_PASSWORD || process.env.WA_SCRM_V3_PG_APP_PASSWORD || '',
  vaultKeyRaw = process.env.WA_SCRM_V3_VAULT_KEY || '',
  shadowIntervalMs = Number(process.env.WA_SCRM_V3_SHADOW_SYNC_MS ?? 15 * 60 * 1000),
  pools: injectedPools = null,
  allowInsecureTestKey = false,
} = {}) {
  const configured = Boolean(injectedPools || (appUrl && (adminUrl || appUrl)));
  if (!configured) {
    return {
      enabled: false,
      isV3Route,
      async handle(req, res, pathname) {
        const method = String(req.method || 'GET').toUpperCase();
        const user = site?.authenticate?.(req) || null;
        if (!user) return sendJson(res, 401, { ok: false, error: 'not-signed-in' });
        if (user.role === 'tech') return sendJson(res, 403, { ok: false, error: 'forbidden' });
        if (pathname === '/api/v3/shadow/status' && method === 'GET') {
          if (!['admin', 'supervisor'].includes(user.role)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
          return sendJson(res, 200, { ok: true, enabled: false, mode: 'disabled' });
        }
        if (pathname === '/api/v3/me/workspaces' && method === 'GET') {
          return sendJson(res, 200, { ok: true, enabled: false, workspaces: [] });
        }
        return sendJson(res, 503, { ok: false, error: 'v3-pg-not-configured' });
      },
      async close() {},
    };
  }

  const trimmedKey = String(vaultKeyRaw || '').trim();
  if (!allowInsecureTestKey && (trimmedKey.length < 24 || trimmedKey === SANDBOX_FALLBACK_KEY)) {
    throw Object.assign(new Error('WA_SCRM_V3_VAULT_KEY must be a strong secret (>=24 chars, non-sandbox)'), { code: 'invalid-vault-key' });
  }
  const vaultKey = gov.deriveVaultKey(trimmedKey || SANDBOX_FALLBACK_KEY);

  const effectiveAdminUrl = adminUrl || appUrl;
  const effectiveAppUrl = appUrl || adminUrl;
  const effectiveAppPass = appPassword || extractPasswordFromUrl(effectiveAppUrl);
  const { createPgPools } = require('./pg-pool.cjs');
  const sharedBridgePools = !injectedPools && site?.pgBridge?.configured && site?.pgBridge?.pools ? site.pgBridge.pools : null;
  const pools = injectedPools || sharedBridgePools || createPgPools({ adminUrl: effectiveAdminUrl, appUrl: effectiveAppUrl, max: 16 });
  const pgAuth = createPgAuth(pools);
  const pgLiveDocs = process.env.WA_SCRM_PG_LIVE_DOCS === '1' || Boolean(site?.pgBridge?.liveDocs);

  let schemaReady = false;
  let schemaInitPromise = null;
  let bootRetryTimer = null;
  let closed = false;
  async function ensureReady() {
    if (schemaReady) return;
    if (!schemaInitPromise) {
      schemaInitPromise = initV3Schema(pools.adminPool, { appPassword: effectiveAppPass || undefined })
        .then(() => { schemaReady = true; })
        .catch(err => {
          schemaInitPromise = null;
          throw err;
        });
    }
    await schemaInitPromise;
  }

  // Self-healing startup retry loop (eliminates cold-boot ECONNREFUSED race against wa-scrm-pg initdb)
  {
    let bootAttempts = 0;
    const tryBoot = () => {
      if (closed || schemaReady) return;
      bootAttempts += 1;
      ensureReady().catch(err => {
        if (bootAttempts <= 15 && !closed) {
          bootRetryTimer = setTimeout(tryBoot, 2000);
          bootRetryTimer.unref?.();
        } else {
          console.error('v3 pg schema bootstrap failed after retries:', err?.code || err?.message || err);
        }
      });
    };
    tryBoot();
  }

  const shadowSync = createShadowSyncManager({
    dataDir: dir,
    pools,
    vaultKey,
    intervalMs: shadowIntervalMs,
    pgLiveDocs,
    ensureReady,
  });

  async function handle(req, res, pathname) {
    const method = String(req.method || 'GET').toUpperCase();
    const urlObj = new URL(req.url, 'http://localhost');

    if (method !== 'GET' && method !== 'HEAD' && !sameOriginOk(req)) {
      req.resume();
      return sendJson(res, 403, { ok: false, error: 'cross-origin-blocked' });
    }

    const user = site?.authenticate?.(req) || null;
    if (!user) {
      req.resume();
      return sendJson(res, 401, { ok: false, error: 'not-signed-in' });
    }
    if (user.role === 'tech') {
      req.resume();
      return sendJson(res, 403, { ok: false, error: 'forbidden' });
    }

    const isPrivileged = ['admin', 'supervisor'].includes(user.role);

    try {
      // 1. Agent / Admin / Supervisor: Active V3 Workspaces for current user (PG Kernel RLS)
      if (pathname === '/api/v3/me/workspaces' && method === 'GET') {
        await ensureReady();
        const { allowedWorkspaces, primaryWorkspaceUid } = await pools.withAdminTx(async client => {
          const allowed = await gov.resolveUserWorkspaces(client, user);
          const uRow = await client.query(`SELECT primary_workspace_uid FROM v3_users WHERE username = $1`, [user.username]);
          return {
            allowedWorkspaces: allowed,
            primaryWorkspaceUid: uRow.rows[0]?.primary_workspace_uid || null,
          };
        });
        const rows = await pools.withTenantTx(
          { role: user.role, username: user.username, allowedWorkspaces },
          async client => {
            const resWs = await client.query(`
              SELECT w.workspace_uid, w.slug, w.display_name, w.status,
                (SELECT COUNT(*)::int FROM v3_scoped_customers c WHERE c.workspace_uid = w.workspace_uid) AS customer_count,
                (SELECT COUNT(*)::int FROM v3_orders o WHERE o.workspace_uid = w.workspace_uid AND o.record_kind = 'order') AS order_count
              FROM v3_workspaces w
              ORDER BY CASE WHEN w.workspace_uid = $1 THEN 0 ELSE 1 END, w.slug ASC
            `, [primaryWorkspaceUid || '']);
            return resWs.rows;
          }
        );
        return sendJson(res, 200, {
          ok: true,
          enabled: true,
          mode: pgLiveDocs ? 'wave_m2_m3_pg_live' : 'wave_m1_shadow',
          pgLiveDocs,
          primaryWorkspaceUid,
          workspaces: rows.map(r => ({
            workspaceUid: r.workspace_uid,
            slug: r.slug,
            displayName: r.display_name,
            status: r.status,
            isPrimary: r.workspace_uid === primaryWorkspaceUid,
            customerCount: r.customer_count,
            orderCount: r.order_count,
          })),
        });
      }

      // All remaining endpoints require Admin or Supervisor!
      if (!isPrivileged) {
        req.resume();
        return sendJson(res, 403, { ok: false, error: 'forbidden' });
      }

      // 2. Shadow Sync Status & On-Demand Trigger
      if (pathname === '/api/v3/shadow/status' && method === 'GET') {
        const status = await shadowSync.getStatus();
        return sendJson(res, 200, status);
      }

      if (pathname === '/api/v3/shadow/sync' && method === 'POST') {
        await readJsonBody(req);
        const report = await shadowSync.runShadowSync({ trigger: 'manual', actor: user });
        return sendJson(res, 200, { ok: true, report });
      }

      await ensureReady();

      // 3. Workspaces Overview (Admin/Supervisor via PG RLS)
      if (pathname === '/api/v3/workspaces' && method === 'GET') {
        const list = await pools.withTenantTx({ role: user.role, username: user.username }, client =>
          gov.listWorkspacesOverview(client, user)
        );
        return sendJson(res, 200, { ok: true, mode: pgLiveDocs ? 'wave_m2_m3_pg_live' : 'wave_m1_shadow', pgLiveDocs, workspaces: list });
      }

      // 4. Reveal Immutable Static Inheritance Token (Admin/Supervisor + append-only audit)
      const tokenRevealMatch = pathname.match(/^\/api\/v3\/workspaces\/(ws_[a-f0-9]{16,32})\/token$/);
      if (tokenRevealMatch && method === 'POST') {
        await readJsonBody(req);
        const out = await pools.withTenantTx({ role: user.role, username: user.username }, client =>
          gov.revealWorkspaceToken(client, { workspaceUid: tokenRevealMatch[1], actor: user, vaultKey })
        );
        return sendJson(res, 200, { ok: true, ...out });
      }

      // 5. Onboard New V3 Workspace + Optional Static-Token Inheritance
      if (pathname === '/api/v3/workspaces/onboard' && method === 'POST') {
        const body = await readJsonBody(req);
        const username = String(body.username || '').trim().toLowerCase();
        const name = String(body.name || '').trim();
        const password = String(body.password || 'Newcomer123!');
        const slug = String(body.slug || username).trim().toLowerCase();
        const displayName = String(body.displayName || `${name || slug} 空间`).trim();
        const storeDomain = String(body.storeDomain || '').trim().toLowerCase();
        const inheritTokens = (Array.isArray(body.inheritTokens) ? body.inheritTokens : String(body.inheritTokens || '').split(/[\s,;]+/))
          .map(s => String(s || '').trim())
          .filter(Boolean);

        const created = await pgAuth.createUser({ username, name: name || username, role: 'agent', legacySite: slug, password, mustChange: false });
        // Also mirror login account into auth.db when running alongside site-api.cjs so newcomer can sign in immediately!
        if (site?.auth && !site.auth.listUsers().some(u => u.username === username)) {
          try {
            await site.auth.createUser({ username, name: name || username, role: 'agent', site: slug, password, mustChange: false });
          } catch {}
        }
        const result = await pools.withTenantTx({ role: user.role, username: user.username }, async client => {
          const wsInit = await gov.ensureWorkspace(client, { slug, displayName, actor: user, vaultKey });
          const wsUid = wsInit.workspace.workspace_uid;
          await gov.grantWorkspaceDirect(client, { username, workspaceUid: wsUid, grantRole: 'owner', isPrimary: true, actor: user, reason: 'v3_onboard_ui' });
          if (storeDomain) {
            const storeId = `s_${slug.slice(0, 12)}`;
            await client.query(
              `INSERT INTO v3_stores(store_id, store_domain, workspace_uid, media_buyer, media_buyer_label, assigned_site)
               VALUES ($1, $2, $3, $4, $5, $4)
               ON CONFLICT(store_domain) DO UPDATE SET workspace_uid = EXCLUDED.workspace_uid`,
              [storeId, storeDomain, wsUid, slug, displayName]
            );
          }
          const inherited = [];
          for (const tok of inheritTokens) {
            const inh = await gov.inheritWorkspaceByToken(client, { username, rawToken: tok, actor: user, reason: body.reason || 'onboard_token_handover' });
            inherited.push({ workspaceUid: inh.workspace.workspace_uid, slug: inh.workspace.slug, displayName: inh.workspace.display_name });
          }
          return { workspaceUid: wsUid, slug, tokenPrefix: wsInit.workspace.token_prefix, inherited };
        });
        site?.pgBridge?.invalidateGrantCache?.(username);
        return sendJson(res, 200, { ok: true, mode: pgLiveDocs ? 'wave_m2_m3_pg_live' : 'wave_m1_shadow', pgLiveDocs, user: created.user, ...result });
      }

      // 6. Grant Workspace Inheritance to Existing User by Immutable Static Token
      if (pathname === '/api/v3/workspaces/inherit' && method === 'POST') {
        const body = await readJsonBody(req);
        const out = await pools.withTenantTx({ role: user.role, username: user.username }, client =>
          gov.inheritWorkspaceByToken(client, {
            username: body.username,
            rawToken: body.token,
            actor: user,
            reason: body.reason || 'admin_token_grant',
          })
        );
        site?.pgBridge?.invalidateGrantCache?.(body.username);
        return sendJson(res, 200, { ok: true, alreadyActive: out.alreadyActive, workspace: out.workspace, grant: out.grant });
      }

      // 7. Instantly Revoke a Workspace Grant
      if (pathname === '/api/v3/workspaces/grants/revoke' && method === 'POST') {
        const body = await readJsonBody(req);
        const out = await pools.withTenantTx({ role: user.role, username: user.username }, client =>
          gov.revokeWorkspaceGrant(client, {
            username: body.username,
            workspaceUid: body.workspaceUid,
            actor: user,
            reason: body.reason || 'admin_revoke',
          })
        );
        site?.pgBridge?.invalidateGrantCache?.(body.username);
        return sendJson(res, 200, out);
      }

      // 8. Append-Only Governance Audit Trail
      if (pathname === '/api/v3/workspaces/audit' && method === 'GET') {
        const logs = await pools.withTenantTx({ role: user.role, username: user.username }, client =>
          gov.listAuditLogs(client, user, { limit: Number(urlObj.searchParams.get('limit') || 40) })
        );
        return sendJson(res, 200, { ok: true, logs });
      }

      // 9. Supervisor Global Dual-Layer Person Panorama (v3_persons vs v3_scoped_customers)
      if (pathname === '/api/v3/supervisor/persons' && method === 'GET') {
        const data = await pools.withTenantTx({ role: user.role, username: user.username }, async client => {
          const totalPersons = Number((await client.query(`SELECT COUNT(*)::int AS c FROM v3_persons`)).rows[0].c);
          const totalScoped = Number((await client.query(`SELECT COUNT(*)::int AS c FROM v3_scoped_customers`)).rows[0].c);
          const multi = (await client.query(`
            SELECT p.person_id, p.canonical_name, COUNT(sc.scoped_customer_id)::int AS workspace_count,
                   ARRAY_AGG(w.slug ORDER BY w.slug) AS workspaces,
                   COALESCE(SUM(ord.paid_amt), 0)::numeric(12,2) AS cross_store_ltv
            FROM v3_persons p
            JOIN v3_scoped_customers sc ON sc.person_id = p.person_id
            JOIN v3_workspaces w ON w.workspace_uid = sc.workspace_uid
            LEFT JOIN (
              SELECT scoped_customer_id,
                SUM(CASE WHEN record_kind='order' AND order_relation_type <> 'reship' AND order_status IN ('paid','partially_refunded','processing','completed','fulfilled','shipped','delivered') THEN amount ELSE 0 END) AS paid_amt
              FROM v3_orders GROUP BY scoped_customer_id
            ) ord ON ord.scoped_customer_id = sc.scoped_customer_id
            GROUP BY p.person_id, p.canonical_name
            HAVING COUNT(sc.scoped_customer_id) > 1
            ORDER BY cross_store_ltv DESC, workspace_count DESC
            LIMIT 50
          `)).rows;
          const multiTotalRes = await client.query(`
            SELECT COUNT(*)::int AS c FROM (
              SELECT person_id FROM v3_scoped_customers GROUP BY person_id HAVING COUNT(*) > 1
            ) sub
          `);
          return {
            totalPersons,
            totalScoped,
            multiWorkspaceCount: Number(multiTotalRes.rows[0]?.c || multi.length),
            topCrossStorePersons: multi,
          };
        });
        return sendJson(res, 200, { ok: true, ...data });
      }

      return sendJson(res, 404, { ok: false, error: 'not-found' });
    } catch (err) {
      const status = Number(err?.status) || 500;
      const code = err?.code || (status === 500 ? 'v3-internal-error' : err?.message || 'error');
      if (status >= 500) console.error(`v3 governance api error ${method} ${pathname}:`, err?.code || err?.message || err);
      return sendJson(res, status, { ok: false, error: code });
    }
  }

  async function close() {
    closed = true;
    if (bootRetryTimer) {
      clearTimeout(bootRetryTimer);
      bootRetryTimer = null;
    }
    shadowSync.close();
    if (!injectedPools && !sharedBridgePools) {
      await pools.close();
    }
  }

  function notifyCrmChange(reason = 'crm_mutation', delayMs = 8000) {
    if (closed) return;
    shadowSync.scheduleSoon(reason, delayMs);
  }

  return {
    enabled: true,
    isV3Route,
    handle,
    ensureReady,
    shadowSync,
    notifyCrmChange,
    pools,
    close,
  };
}

module.exports = { createV3GovernanceApi, isV3Route };
