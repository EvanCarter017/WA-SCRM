'use strict';

/**
 * WA-SCRM V3 Immutable Static Workspace Token Governance Engine.
 *
 * Design guarantees:
 * 1. Every workspace gets an immutable CSPRNG `workspace_uid` (`ws_<24hex>`) and
 *    immutable 256-bit CSPRNG static inheritance token (`wstk_<64hex>`) at creation time.
 * 2. Renaming the workspace, adding/splitting stores, changing WhatsApp accounts/containers,
 *    or rotating email domains NEVER changes `workspace_uid` or its static inheritance token.
 * 3. Token secrecy: stored as `SHA-256` lookup hash + AES-256-GCM ciphertext inside
 *    `v3_workspace_token_vault` (PG RLS admin/supervisor-only). Agents NEVER see or query tokens.
 * 4. Seamless zero-copy handover: a newcomer gets their own brand-new workspace `ws_new`
 *    (with their own WA/domain/email) and passes one or more legacy tokens `wstk_...` to receive
 *    active grant rows in `v3_user_workspace_grants` -> instant multi-workspace RLS access,
 *    0 rows duplicated, instant 1-click revocation, and append-only audit trail.
 */

const crypto = require('node:crypto');

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
const TOKEN_RE = /^wstk_[a-f0-9]{64}$/;

const problem = (code, status = 400, extra = {}) => Object.assign(new Error(code), { code, status, ...extra });

function deriveVaultKey(rawSecret = process.env.WA_SCRM_V3_VAULT_KEY || 'wa-scrm-v3-sandbox-vault-master-key-2026') {
  return crypto.createHash('sha256').update(String(rawSecret)).digest();
}

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
}

function encryptToken(rawToken, vaultKey = deriveVaultKey()) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', vaultKey, iv);
  const ct = Buffer.concat([cipher.update(String(rawToken), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${ct.toString('hex')}`;
}

function decryptToken(ciphertext, vaultKey = deriveVaultKey()) {
  const parts = String(ciphertext || '').split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') throw problem('vault-corrupt', 500);
  const [, ivHex, tagHex, ctHex] = parts;
  const decipher = crypto.createDecipheriv('aes-256-gcm', vaultKey, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const pt = Buffer.concat([decipher.update(Buffer.from(ctHex, 'hex')), decipher.final()]);
  return pt.toString('utf8');
}

function generateWorkspaceUid() {
  return `ws_${crypto.randomBytes(12).toString('hex')}`;
}

function generateStaticToken() {
  return `wstk_${crypto.randomBytes(32).toString('hex')}`;
}

function maskTokenPrefix(rawToken) {
  return `${rawToken.slice(0, 13)}...${rawToken.slice(-6)}`;
}

function assertPrivileged(actor) {
  if (!actor || !['admin', 'supervisor', 'system'].includes(actor.role)) {
    throw problem('forbidden', 403);
  }
}

async function writeAudit(client, { action, workspaceUid = '', targetUsername = '', actor, detail = {} }) {
  await client.query(
    `INSERT INTO v3_workspace_audit_log(action, workspace_uid, target_username, actor_username, actor_role, detail_json)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [
      String(action),
      String(workspaceUid || ''),
      String(targetUsername || ''),
      String(actor?.username || 'system'),
      String(actor?.role || 'system'),
      JSON.stringify(detail || {}),
    ]
  );
}

/**
 * Idempotently initializes a workspace by slug (used by migration & new agent onboarding).
 * If the workspace already exists, its `workspace_uid` and static token are NEVER rotated or mutated!
 */
async function ensureWorkspace(client, { slug, displayName = '', actor = { username: 'system', role: 'system' }, vaultKey = deriveVaultKey() }) {
  const cleanSlug = String(slug || '').trim().toLowerCase();
  if (!SLUG_RE.test(cleanSlug)) throw problem('invalid-workspace-slug', 400);
  const existing = await client.query(
    `SELECT workspace_uid, slug, display_name, status, token_prefix, created_at FROM v3_workspaces WHERE slug = $1`,
    [cleanSlug]
  );
  if (existing.rows.length > 0) {
    return { created: false, workspace: existing.rows[0] };
  }
  const workspaceUid = generateWorkspaceUid();
  const rawToken = generateStaticToken();
  const tokenHash = hashToken(rawToken);
  const tokenCiphertext = encryptToken(rawToken, vaultKey);
  const tokenPrefix = maskTokenPrefix(rawToken);
  const label = String(displayName || cleanSlug).trim().slice(0, 80);

  await client.query(
    `INSERT INTO v3_workspaces(workspace_uid, slug, display_name, status, token_prefix, created_by)
     VALUES ($1, $2, $3, 'active', $4, $5)`,
    [workspaceUid, cleanSlug, label, tokenPrefix, String(actor?.username || 'system')]
  );
  await client.query(
    `INSERT INTO v3_workspace_token_vault(workspace_uid, token_hash, token_ciphertext, token_prefix)
     VALUES ($1, $2, $3, $4)`,
    [workspaceUid, tokenHash, tokenCiphertext, tokenPrefix]
  );
  await writeAudit(client, {
    action: 'workspace.initialized',
    workspaceUid,
    actor,
    detail: { slug: cleanSlug, displayName: label, tokenPrefix },
  });
  return {
    created: true,
    workspace: { workspace_uid: workspaceUid, slug: cleanSlug, display_name: label, status: 'active', token_prefix: tokenPrefix },
    initialToken: rawToken, // returned ONLY at creation to privileged caller
  };
}

/**
 * Updates workspace display name / status without EVER touching workspace_uid or static token.
 */
async function updateWorkspaceMeta(client, { workspaceUid, displayName, status, actor }) {
  assertPrivileged(actor);
  const sets = ['updated_at = NOW()'];
  const params = [];
  if (displayName !== undefined) {
    params.push(String(displayName).trim().slice(0, 80));
    sets.push(`display_name = $${params.length}`);
  }
  if (status !== undefined) {
    if (!['active', 'archived', 'retired'].includes(status)) throw problem('invalid-status', 400);
    params.push(status);
    sets.push(`status = $${params.length}`);
  }
  params.push(workspaceUid);
  const res = await client.query(
    `UPDATE v3_workspaces SET ${sets.join(', ')} WHERE workspace_uid = $${params.length} RETURNING workspace_uid, slug, display_name, status, token_prefix`,
    params
  );
  if (!res.rows.length) throw problem('workspace-not-found', 404);
  await writeAudit(client, {
    action: 'workspace.updated',
    workspaceUid,
    actor,
    detail: { displayName, status },
  });
  return res.rows[0];
}

/**
 * Reveals the immutable static inheritance token for Admin/Supervisor ONLY (strict RBAC + audit log).
 */
async function revealWorkspaceToken(client, { workspaceUid, actor, vaultKey = deriveVaultKey() }) {
  assertPrivileged(actor);
  const res = await client.query(
    `SELECT w.workspace_uid, w.slug, w.display_name, w.status, v.token_ciphertext, v.token_prefix
     FROM v3_workspaces w
     JOIN v3_workspace_token_vault v ON v.workspace_uid = w.workspace_uid
     WHERE w.workspace_uid = $1`,
    [workspaceUid]
  );
  if (!res.rows.length) throw problem('workspace-not-found', 404);
  const row = res.rows[0];
  const token = decryptToken(row.token_ciphertext, vaultKey);
  await writeAudit(client, {
    action: 'workspace.token_revealed',
    workspaceUid: row.workspace_uid,
    actor,
    detail: { slug: row.slug, tokenPrefix: row.token_prefix },
  });
  return {
    workspaceUid: row.workspace_uid,
    slug: row.slug,
    displayName: row.display_name,
    status: row.status,
    token,
    tokenPrefix: row.token_prefix,
  };
}

/**
 * Grants a user direct primary/owner membership to a workspace.
 */
async function grantWorkspaceDirect(client, { username, workspaceUid, grantRole = 'owner', isPrimary = true, actor, reason = '' }) {
  const uname = String(username || '').trim().toLowerCase();
  const active = await client.query(
    `SELECT id, grant_role, is_primary FROM v3_user_workspace_grants
     WHERE username = $1 AND workspace_uid = $2 AND revoked_at IS NULL`,
    [uname, workspaceUid]
  );
  if (active.rows.length > 0) {
    return { alreadyActive: true, grant: active.rows[0] };
  }
  const id = `wsg_${crypto.randomBytes(10).toString('hex')}`;
  await client.query(
    `INSERT INTO v3_user_workspace_grants(id, username, workspace_uid, grant_role, is_primary, inherited_via_token, granted_by, grant_reason)
     VALUES ($1, $2, $3, $4, $5, FALSE, $6, $7)`,
    [id, uname, workspaceUid, grantRole, Boolean(isPrimary), String(actor?.username || 'system'), String(reason || '').slice(0, 200)]
  );
  if (isPrimary) {
    await client.query(`UPDATE v3_users SET primary_workspace_uid = $1, updated_at = NOW() WHERE username = $2`, [workspaceUid, uname]);
  }
  await writeAudit(client, {
    action: 'workspace.grant_direct',
    workspaceUid,
    targetUsername: uname,
    actor,
    detail: { grantRole, isPrimary, reason },
  });
  return { alreadyActive: false, grant: { id, username: uname, workspace_uid: workspaceUid, grant_role: grantRole, is_primary: Boolean(isPrimary) } };
}

/**
 * Seamless zero-copy inheritance via immutable static Workspace Token (`wstk_<64hex>`).
 * Resolves the workspace by constant-time SHA-256 hash lookup in `v3_workspace_token_vault`
 * and inserts an active grant row in `v3_user_workspace_grants`.
 */
async function inheritWorkspaceByToken(client, { username, rawToken, actor, reason = 'token_handover' }) {
  assertPrivileged(actor);
  const tok = String(rawToken || '').trim();
  if (!TOKEN_RE.test(tok)) throw problem('invalid-workspace-token', 400);
  const uname = String(username || '').trim().toLowerCase();
  const userRow = await client.query(`SELECT username, role, disabled FROM v3_users WHERE username = $1`, [uname]);
  if (!userRow.rows.length) throw problem('unknown-user', 404);
  if (userRow.rows[0].disabled) throw problem('user-disabled', 400);

  const h = hashToken(tok);
  const wsRes = await client.query(
    `SELECT w.workspace_uid, w.slug, w.display_name, w.status, v.token_prefix
     FROM v3_workspace_token_vault v
     JOIN v3_workspaces w ON w.workspace_uid = v.workspace_uid
     WHERE v.token_hash = $1`,
    [h]
  );
  if (!wsRes.rows.length) throw problem('unknown-workspace-token', 404);
  const ws = wsRes.rows[0];

  const existing = await client.query(
    `SELECT id, grant_role FROM v3_user_workspace_grants
     WHERE username = $1 AND workspace_uid = $2 AND revoked_at IS NULL`,
    [uname, ws.workspace_uid]
  );
  if (existing.rows.length > 0) {
    return { alreadyActive: true, workspace: ws, grant: existing.rows[0] };
  }

  const id = `wsg_${crypto.randomBytes(10).toString('hex')}`;
  await client.query(
    `INSERT INTO v3_user_workspace_grants(id, username, workspace_uid, grant_role, is_primary, inherited_via_token, granted_by, grant_reason)
     VALUES ($1, $2, $3, 'inherited', FALSE, TRUE, $4, $5)`,
    [id, uname, ws.workspace_uid, String(actor?.username || 'system'), String(reason || '').slice(0, 200)]
  );
  await writeAudit(client, {
    action: 'workspace.inherited_via_token',
    workspaceUid: ws.workspace_uid,
    targetUsername: uname,
    actor,
    detail: { slug: ws.slug, tokenPrefix: ws.token_prefix, reason },
  });
  return {
    alreadyActive: false,
    workspace: ws,
    grant: { id, username: uname, workspace_uid: ws.workspace_uid, grant_role: 'inherited', inherited_via_token: true },
  };
}

/**
 * Instantly revokes a user's access to a specific workspace (effective immediately on next PG RLS transaction).
 */
async function revokeWorkspaceGrant(client, { username, workspaceUid, actor, reason = 'revoked_by_admin' }) {
  assertPrivileged(actor);
  const uname = String(username || '').trim().toLowerCase();
  const res = await client.query(
    `UPDATE v3_user_workspace_grants
     SET revoked_at = NOW(), revoked_by = $3
     WHERE username = $1 AND workspace_uid = $2 AND revoked_at IS NULL
     RETURNING id, grant_role, inherited_via_token`,
    [uname, workspaceUid, String(actor?.username || 'system')]
  );
  if (!res.rows.length) throw problem('grant-not-found', 404);
  await writeAudit(client, {
    action: 'workspace.grant_revoked',
    workspaceUid,
    targetUsername: uname,
    actor,
    detail: { revokedCount: res.rows.length, reason },
  });
  return { ok: true, revoked: res.rows.length };
}

/**
 * Resolves all active workspace UIDs for a user (used to populate `app.allowed_workspaces` for PG RLS).
 */
async function resolveUserWorkspaces(client, user) {
  if (!user) return [];
  if (['admin', 'supervisor'].includes(user.role)) {
    const all = await client.query(`SELECT workspace_uid FROM v3_workspaces ORDER BY slug`);
    return all.rows.map(r => r.workspace_uid);
  }
  if (user.role !== 'agent') return [];
  const res = await client.query(
    `SELECT workspace_uid FROM v3_user_workspace_grants
     WHERE username = $1 AND revoked_at IS NULL
     ORDER BY is_primary DESC, created_at ASC`,
    [String(user.username || '').trim().toLowerCase()]
  );
  return res.rows.map(r => r.workspace_uid);
}

async function listWorkspacesOverview(client, actor) {
  assertPrivileged(actor);
  const wsRows = (await client.query(`
    SELECT w.workspace_uid, w.slug, w.display_name, w.status, w.token_prefix, w.created_by, w.created_at,
      (SELECT COUNT(*)::int FROM v3_scoped_customers c WHERE c.workspace_uid = w.workspace_uid) AS customer_count,
      (SELECT COUNT(*)::int FROM v3_orders o WHERE o.workspace_uid = w.workspace_uid AND o.record_kind = 'order') AS order_count,
      (SELECT COUNT(*)::int FROM v3_email_threads e WHERE e.workspace_uid = w.workspace_uid) AS email_thread_count,
      (SELECT COUNT(*)::int FROM v3_wa_events ev WHERE ev.workspace_uid = w.workspace_uid) AS wa_event_count
    FROM v3_workspaces w
    ORDER BY w.slug ASC
  `)).rows;

  const grantRows = (await client.query(`
    SELECT g.id, g.username, u.name AS user_name, u.disabled AS user_disabled,
           g.workspace_uid, g.grant_role, g.is_primary, g.inherited_via_token,
           g.granted_by, g.grant_reason, g.created_at
    FROM v3_user_workspace_grants g
    JOIN v3_users u ON u.username = g.username
    WHERE g.revoked_at IS NULL
    ORDER BY g.is_primary DESC, g.created_at ASC
  `)).rows;

  const storeRows = (await client.query(`
    SELECT store_id, store_domain, workspace_uid, media_buyer_label
    FROM v3_stores
    ORDER BY store_id ASC
  `)).rows;

  return wsRows.map(w => ({
    workspaceUid: w.workspace_uid,
    slug: w.slug,
    displayName: w.display_name,
    status: w.status,
    tokenPrefix: w.token_prefix,
    createdBy: w.created_by,
    createdAt: w.created_at,
    counts: {
      customers: w.customer_count,
      orders: w.order_count,
      emailThreads: w.email_thread_count,
      waEvents: w.wa_event_count,
    },
    stores: storeRows.filter(s => s.workspace_uid === w.workspace_uid).map(s => ({
      storeId: s.store_id,
      storeDomain: s.store_domain,
      label: s.media_buyer_label,
    })),
    grants: grantRows.filter(g => g.workspace_uid === w.workspace_uid).map(g => ({
      id: g.id,
      username: g.username,
      userName: g.user_name,
      userDisabled: g.user_disabled,
      grantRole: g.grant_role,
      isPrimary: g.is_primary,
      inheritedViaToken: g.inherited_via_token,
      grantedBy: g.granted_by,
      reason: g.grant_reason,
      createdAt: g.created_at,
    })),
  }));
}

async function listAuditLogs(client, actor, { limit = 50 } = {}) {
  assertPrivileged(actor);
  const lim = Math.max(1, Math.min(200, Number(limit) || 50));
  const res = await client.query(
    `SELECT id, action, workspace_uid, target_username, actor_username, actor_role, detail_json, created_at
     FROM v3_workspace_audit_log
     ORDER BY id DESC
     LIMIT $1`,
    [lim]
  );
  return res.rows;
}

module.exports = {
  SLUG_RE,
  TOKEN_RE,
  deriveVaultKey,
  hashToken,
  encryptToken,
  decryptToken,
  ensureWorkspace,
  updateWorkspaceMeta,
  revealWorkspaceToken,
  grantWorkspaceDirect,
  inheritWorkspaceByToken,
  revokeWorkspaceGrant,
  resolveUserWorkspaces,
  listWorkspacesOverview,
  listAuditLogs,
  writeAudit,
};
