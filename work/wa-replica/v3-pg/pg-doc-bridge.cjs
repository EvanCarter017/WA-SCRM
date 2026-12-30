'use strict';

/**
 * WA-SCRM V3 Wave M2B/M3 PostgreSQL 16 Live Workspace-Doc & Token-Inheritance Bridge.
 *
 * Powers stateless sub-sites (`WA_SCRM_PG_LIVE_DOCS=1`) with ZERO local `site-*.db` dependency:
 * 1. All user-facing `/api/data` reads/writes run inside `pools.withTenantTx` using the
 *    non-superuser `scrm_app` (`NOBYPASSRLS`) role enforced by PostgreSQL 16 Kernel `FORCE RLS`.
 * 2. Live static-token workspace inheritance: when an agent holds active grants in
 *    `v3_user_workspace_grants`, `readForUser()` automatically merges read-only inherited
 *    workspace chats (tagged `_inheritedWorkspaceUid`, `_inheritedWorkspaceSlug`, `_readOnly`)
 *    and `writeForUser()` strictly strips inherited records before persisting the primary workspace.
 * 3. Exposes `getActiveGrantedSiteSlugs(username)` with instant invalidation so `crm-hub-api.cjs`
 *    expands/revokes live CRM customer, order, and email visibility immediately on grant/revoke.
 * 4. Bidirectional auth/workspace sync: creating, updating, disabling, or handing over a user in
 *    `site-api.cjs` immediately keeps PG `v3_users`, `v3_workspaces` (immutable `wstk_...`), and
 *    `v3_user_workspace_grants` aligned.
 */

const { initV3Schema } = require('./schema.cjs');
const gov = require('./workspace-governance.cjs');
const {
  readWorkspaceDoc,
  readWorkspaceDocSince,
  writeWorkspaceDoc,
  purgeWorkspaceField,
} = require('./workspace-doc-store.cjs');

const SANDBOX_FALLBACK_KEY = 'wa-scrm-v3-sandbox-vault-master-key-2026';

function extractPasswordFromUrl(connUrl) {
  try {
    const u = new URL(connUrl);
    return decodeURIComponent(u.password || '');
  } catch {
    return '';
  }
}

function createPgDocBridge({
  appUrl = process.env.WA_SCRM_PG_URL || process.env.WA_SCRM_V3_PG_APP_URL || '',
  adminUrl = process.env.WA_SCRM_PG_ADMIN_URL || process.env.WA_SCRM_V3_PG_ADMIN_URL || '',
  appPassword = process.env.WA_SCRM_PG_APP_PASSWORD || process.env.WA_SCRM_V3_PG_APP_PASSWORD || '',
  vaultKeyRaw = process.env.WA_SCRM_V3_VAULT_KEY || '',
  liveDocs = process.env.WA_SCRM_PG_LIVE_DOCS === '1',
  pools: injectedPools = null,
  initSchema = true,
  allowInsecureTestKey = false,
} = {}) {
  const configured = Boolean(injectedPools || (appUrl && (adminUrl || appUrl)));
  if (!configured) {
    return {
      configured: false,
      liveDocs: false,
      async close() {},
    };
  }

  const effectiveAdminUrl = adminUrl || appUrl;
  const effectiveAppUrl = appUrl || adminUrl;
  const effectiveAppPass = appPassword || extractPasswordFromUrl(effectiveAppUrl);
  const trimmedKey = String(vaultKeyRaw || '').trim();
  const vaultKey = gov.deriveVaultKey(
    trimmedKey && (allowInsecureTestKey || (trimmedKey.length >= 24 && trimmedKey !== SANDBOX_FALLBACK_KEY))
      ? trimmedKey
      : SANDBOX_FALLBACK_KEY
  );

  const { createPgPools } = require('./pg-pool.cjs');
  const pools = injectedPools || createPgPools({ adminUrl: effectiveAdminUrl, appUrl: effectiveAppUrl, max: 14 });

  const slugCache = new Map(); // slug -> { uid, displayName }
  const grantSlugCache = new Map(); // username -> { at, slugs, workspaces }
  const GRANT_CACHE_MS = 5000;

  let ready = !initSchema;
  let readyPromise = null;
  let retryTimer = null;
  let closed = false;

  async function ensureReady() {
    if (ready) return;
    if (!readyPromise) {
      readyPromise = (async () => {
        if (initSchema) {
          await initV3Schema(pools.adminPool, { appPassword: effectiveAppPass || undefined });
        } else {
          await pools.adminPool.query('SELECT 1');
        }
        ready = true;
      })().catch(err => {
        readyPromise = null;
        throw err;
      });
    }
    await readyPromise;
  }

  // Self-healing startup retry loop (eliminates cold-boot race against wa-scrm-pg initdb)
  if (initSchema) {
    let attempts = 0;
    const kick = () => {
      if (closed || ready) return;
      attempts += 1;
      ensureReady().catch(err => {
        if (attempts <= 15 && !closed) {
          retryTimer = setTimeout(kick, 2000);
          retryTimer.unref?.();
        } else {
          console.error('pg-doc-bridge startup init failed:', err?.code || err?.message || err);
        }
      });
    };
    kick();
  }

  function invalidateGrantCache(username = '') {
    if (username) grantSlugCache.delete(String(username).trim().toLowerCase());
    else grantSlugCache.clear();
  }

  async function resolveWorkspace(slug, { autoCreate = false, displayName = '' } = {}) {
    await ensureReady();
    const key = String(slug || '').trim().toLowerCase();
    if (!key) return null;
    if (slugCache.has(key)) return slugCache.get(key);
    const hit = await pools.adminPool.query(
      `SELECT workspace_uid, slug, display_name FROM v3_workspaces WHERE slug = $1 LIMIT 1`,
      [key]
    );
    if (hit.rows.length) {
      const rec = { uid: hit.rows[0].workspace_uid, slug: hit.rows[0].slug, displayName: hit.rows[0].display_name };
      slugCache.set(key, rec);
      return rec;
    }
    if (!autoCreate) return null;
    const created = await pools.withAdminTx(client =>
      gov.ensureWorkspace(client, {
        slug: key,
        displayName: displayName || (key === 'master' ? '总部主控空间' : key),
        actor: { username: 'v3-bridge', role: 'system' },
        vaultKey,
      })
    );
    const rec = {
      uid: created.workspace.workspace_uid,
      slug: created.workspace.slug,
      displayName: created.workspace.display_name,
    };
    slugCache.set(key, rec);
    return rec;
  }

  async function resolveUserGrants(user) {
    await ensureReady();
    if (!user) return { allowedWorkspaces: [], workspaces: [] };
    if (['admin', 'supervisor', 'system'].includes(user.role)) {
      const all = (await pools.adminPool.query(`SELECT workspace_uid, slug, display_name FROM v3_workspaces ORDER BY slug ASC`)).rows;
      return {
        allowedWorkspaces: all.map(r => r.workspace_uid),
        workspaces: all.map(r => ({ uid: r.workspace_uid, slug: r.slug, displayName: r.display_name, isPrimary: false, inherited: false })),
      };
    }
    if (user.role !== 'agent') return { allowedWorkspaces: [], workspaces: [] };
    const uname = String(user.username || '').trim().toLowerCase();
    const rows = (await pools.adminPool.query(`
      SELECT g.workspace_uid, g.is_primary, g.inherited_via_token, g.grant_role, w.slug, w.display_name
      FROM v3_user_workspace_grants g
      JOIN v3_workspaces w ON w.workspace_uid = g.workspace_uid
      WHERE g.username = $1 AND g.revoked_at IS NULL
      ORDER BY g.is_primary DESC, g.created_at ASC
    `, [uname])).rows;

    // Ensure every auth.db bound site (primary + extraSites) is also in allowedWorkspaces (non-inherited, physically isolated!)
    const authSites = [];
    const pushAuthSite = s => {
      const clean = String(s || '').trim().toLowerCase();
      if (clean && clean !== 'master' && !authSites.includes(clean)) authSites.push(clean);
    };
    if (user.site) pushAuthSite(user.site);
    if (Array.isArray(user.sites)) for (const s of user.sites) pushAuthSite(s);
    if (Array.isArray(user.extraSites)) for (const s of user.extraSites) pushAuthSite(s);

    const outWorkspaces = rows.map(r => ({
      uid: r.workspace_uid,
      slug: r.slug,
      displayName: r.display_name,
      isPrimary: Boolean(r.is_primary),
      inherited: Boolean(r.inherited_via_token || r.grant_role === 'inherited'),
    }));
    const seenUids = new Set(outWorkspaces.map(w => w.uid));
    for (const slug of authSites) {
      const ws = await resolveWorkspace(slug, { autoCreate: slug === String(user.site || '').trim().toLowerCase(), displayName: user.name || slug });
      if (ws && !seenUids.has(ws.uid)) {
        seenUids.add(ws.uid);
        outWorkspaces.push({
          uid: ws.uid,
          slug: ws.slug,
          displayName: ws.displayName,
          isPrimary: slug === String(user.site || '').trim().toLowerCase(),
          inherited: false,
        });
      }
    }
    return {
      allowedWorkspaces: outWorkspaces.map(w => w.uid),
      workspaces: outWorkspaces,
    };
  }

  async function getActiveGrantedSiteSlugs(username) {
    const uname = String(username || '').trim().toLowerCase();
    if (!uname) return [];
    const cached = grantSlugCache.get(uname);
    const now = Date.now();
    if (cached && now - cached.at < GRANT_CACHE_MS) return cached.slugs;
    try {
      await ensureReady();
      const rows = (await pools.adminPool.query(`
        SELECT w.slug
        FROM v3_user_workspace_grants g
        JOIN v3_workspaces w ON w.workspace_uid = g.workspace_uid
        WHERE g.username = $1 AND g.revoked_at IS NULL AND w.slug <> 'master'
        ORDER BY g.is_primary DESC, g.created_at ASC
      `, [uname])).rows;
      const slugs = [...new Set(rows.map(r => String(r.slug || '').trim().toLowerCase()).filter(Boolean))];
      grantSlugCache.set(uname, { at: now, slugs });
      return slugs;
    } catch {
      return [];
    }
  }

  /**
   * User-facing RLS-enforced workspace document read (with live inherited workspace merge for agents).
   */
  async function readForUser(slug, fields, user) {
    const targetWs = await resolveWorkspace(slug, { autoCreate: true });
    if (!targetWs) return { version: 0, data: {} };
    const grants = await resolveUserGrants(user);
    if (user?.role === 'agent' && !grants.allowedWorkspaces.includes(targetWs.uid)) {
      throw Object.assign(new Error('forbidden'), { code: 'forbidden', status: 403 });
    }
    return pools.withTenantTx(
      { role: user?.role || 'anonymous', username: user?.username || '', allowedWorkspaces: grants.allowedWorkspaces },
      async client => {
        const doc = await readWorkspaceDoc(client, targetWs.uid, fields);
        // Live token-inheritance merge: append read-only customers & messages from inherited workspaces!
        const wantsCustomers = !fields || fields.includes('customers');
        const wantsMessages = !fields || fields.includes('messages');
        const inheritedList = user?.role === 'agent'
          ? grants.workspaces.filter(w => w.uid !== targetWs.uid && w.inherited)
          : [];
        if (inheritedList.length > 0 && (wantsCustomers || wantsMessages)) {
          const baseCustomers = Array.isArray(doc.data.customers) ? [...doc.data.customers] : [];
          const baseMessages = doc.data.messages && typeof doc.data.messages === 'object' ? { ...doc.data.messages } : {};
          const existingIds = new Set(baseCustomers.map(c => c && c.id).filter(Boolean));
          for (const extra of inheritedList) {
            const extraDoc = await readWorkspaceDoc(client, extra.uid, ['customers', 'messages']);
            if (wantsCustomers && Array.isArray(extraDoc.data.customers)) {
              for (const c of extraDoc.data.customers) {
                if (!c || typeof c !== 'object') continue;
                const cid = existingIds.has(c.id) ? `inh_${extra.slug}_${c.id}` : c.id;
                existingIds.add(cid);
                baseCustomers.push({
                  ...c,
                  id: cid,
                  _originalId: c.id,
                  _inheritedWorkspaceUid: extra.uid,
                  _inheritedWorkspaceSlug: extra.slug,
                  _inheritedWorkspaceName: extra.displayName,
                  _readOnly: true,
                });
                if (wantsMessages && extraDoc.data.messages && Array.isArray(extraDoc.data.messages[c.id])) {
                  baseMessages[cid] = extraDoc.data.messages[c.id];
                }
              }
            }
          }
          if (wantsCustomers) doc.data.customers = baseCustomers;
          if (wantsMessages) doc.data.messages = baseMessages;
        }
        return doc;
      }
    );
  }

  async function readSinceForUser(slug, sinceVersion, user) {
    const targetWs = await resolveWorkspace(slug, { autoCreate: true });
    if (!targetWs) return { version: 0, delta: true, changed: {}, removed: [] };
    const grants = await resolveUserGrants(user);
    if (user?.role === 'agent' && !grants.allowedWorkspaces.includes(targetWs.uid)) {
      throw Object.assign(new Error('forbidden'), { code: 'forbidden', status: 403 });
    }
    return pools.withTenantTx(
      { role: user?.role || 'anonymous', username: user?.username || '', allowedWorkspaces: grants.allowedWorkspaces },
      client => readWorkspaceDocSince(client, targetWs.uid, sinceVersion)
    );
  }

  /**
   * Strips any read-only inherited workspace records so saving an agent's primary workspace
   * never copies or pollutes inherited workspace data into the newcomer's workspace!
   */
  function stripInheritedFromWriteSet(rawSet) {
    if (!rawSet || typeof rawSet !== 'object' || Array.isArray(rawSet)) return rawSet;
    const out = {};
    const inheritedIds = new Set();
    for (const [k, v] of Object.entries(rawSet)) {
      if (k === 'customers' && Array.isArray(v)) {
        const clean = [];
        for (const c of v) {
          if (c && c._inheritedWorkspaceUid) {
            if (c.id) inheritedIds.add(String(c.id));
            continue;
          }
          clean.push(c);
        }
        out[k] = clean;
      } else if (k.startsWith('customers/') && v && typeof v === 'object' && v._inheritedWorkspaceUid) {
        inheritedIds.add(k.slice('customers/'.length));
      } else {
        out[k] = v;
      }
    }
    if (inheritedIds.size > 0) {
      if (out.messages && typeof out.messages === 'object' && !Array.isArray(out.messages)) {
        const nextMsgs = {};
        for (const [cid, list] of Object.entries(out.messages)) {
          if (!inheritedIds.has(cid)) nextMsgs[cid] = list;
        }
        out.messages = nextMsgs;
      }
      for (const cid of inheritedIds) {
        delete out[`messages/${cid}`];
      }
    }
    return out;
  }

  async function writeForUser(slug, { baseVersion, set = {}, remove = [], by, saveId }, user) {
    const targetWs = await resolveWorkspace(slug, { autoCreate: true });
    if (!targetWs) throw Object.assign(new Error('workspace-not-found'), { code: 'not-found', status: 404 });
    const grants = await resolveUserGrants(user);
    if (user?.role === 'agent' && !grants.allowedWorkspaces.includes(targetWs.uid)) {
      throw Object.assign(new Error('forbidden'), { code: 'forbidden', status: 403 });
    }
    const cleanSet = stripInheritedFromWriteSet(set);
    // If client only tried to save stripped inherited keys, return current version cleanly
    const keysCount = Object.keys(cleanSet || {}).length + (Array.isArray(remove) ? remove.length : 0);
    return pools.withTenantTx(
      { role: user?.role || 'anonymous', username: user?.username || '', allowedWorkspaces: grants.allowedWorkspaces },
      async client => {
        if (keysCount === 0) {
          const cur = await client.query(`SELECT COALESCE(MAX(version), 0)::bigint AS v FROM v3_workspace_saves WHERE workspace_uid = $1`, [targetWs.uid]);
          return { version: Number(cur.rows[0]?.v || 0) };
        }
        return writeWorkspaceDoc(client, targetWs.uid, { baseVersion, set: cleanSet, remove, by: by || user?.username || 'agent', saveId });
      }
    );
  }

  async function purgeForUser(slug, { baseVersion, field, by }, user) {
    const targetWs = await resolveWorkspace(slug, { autoCreate: true });
    if (!targetWs) throw Object.assign(new Error('workspace-not-found'), { code: 'not-found', status: 404 });
    const grants = await resolveUserGrants(user);
    if (user?.role === 'agent' && !grants.allowedWorkspaces.includes(targetWs.uid)) {
      throw Object.assign(new Error('forbidden'), { code: 'forbidden', status: 403 });
    }
    return pools.withTenantTx(
      { role: user?.role || 'anonymous', username: user?.username || '', allowedWorkspaces: grants.allowedWorkspaces },
      client => purgeWorkspaceField(client, targetWs.uid, { baseVersion, field, by: by || user?.username || 'agent' })
    );
  }

  /**
   * System / Supervisor internal document access (runs via adminTx for master overview,
   * shared team assets, tech AI counters, account handoff, and translation cleanup).
   */
  async function readSystemDoc(slug, fields = null, { autoCreate = false } = {}) {
    const ws = await resolveWorkspace(slug, { autoCreate });
    if (!ws) return { version: 0, data: {} };
    return pools.withAdminTx(client => readWorkspaceDoc(client, ws.uid, fields));
  }

  async function writeSystemDoc(slug, { baseVersion, set = {}, remove = [], by = 'system', saveId }) {
    const ws = await resolveWorkspace(slug, { autoCreate: true });
    return pools.withAdminTx(client =>
      writeWorkspaceDoc(client, ws.uid, { baseVersion, set, remove, by, saveId })
    );
  }

  async function purgeSystemField(slug, { baseVersion, field, by = 'system' }) {
    const ws = await resolveWorkspace(slug, { autoCreate: true });
    return pools.withAdminTx(client =>
      purgeWorkspaceField(client, ws.uid, { baseVersion, field, by })
    );
  }

  /**
   * Lists all known account phone numbers across all non-master workspaces in PG
   * (replaces scanning local `site-*.db` in `loadExcludedPhoneSet`).
   */
  async function listAllWorkspaceAccountPhones() {
    await ensureReady();
    const res = await pools.adminPool.query(`
      SELECT d.value_json
      FROM v3_workspace_docs d
      JOIN v3_workspaces w ON w.workspace_uid = d.workspace_uid
      WHERE w.slug <> 'master' AND (d.key = 'accounts' OR d.key LIKE 'accounts/%')
    `);
    const phones = [];
    for (const row of res.rows) {
      const v = row.value_json;
      const arr = Array.isArray(v) ? v : (v && typeof v === 'object' ? [v] : []);
      for (const a of arr) {
        if (a && typeof a === 'object' && (a.number || a.phone)) {
          phones.push(String(a.number || a.phone));
        }
      }
    }
    return phones;
  }

  /**
   * Bidirectional real-time sync from SQLite `auth.db` actions into PG `v3_users` + `v3_workspaces` + primary grant.
   */
  async function syncAuthUserToPg({ username, name, role, site, passwordHash = '', mustChange = true, disabled = false, actor = { username: 'system', role: 'system' } }) {
    try {
      await ensureReady();
      const uname = String(username || '').trim().toLowerCase();
      if (!uname) return null;
      const siteSlug = site ? String(site).trim().toLowerCase() : null;
      return await pools.withAdminTx(async client => {
        let primaryWsUid = null;
        if (siteSlug) {
          const wsInit = await gov.ensureWorkspace(client, {
            slug: siteSlug,
            displayName: name || siteSlug,
            actor,
            vaultKey,
          });
          primaryWsUid = wsInit.workspace.workspace_uid;
          slugCache.set(siteSlug, { uid: primaryWsUid, slug: siteSlug, displayName: wsInit.workspace.display_name });
        }
        await client.query(
          `INSERT INTO v3_users(username, name, role, primary_workspace_uid, legacy_site, password_hash, must_change, disabled, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
           ON CONFLICT(username) DO UPDATE SET
             name = EXCLUDED.name,
             role = EXCLUDED.role,
             primary_workspace_uid = COALESCE(v3_users.primary_workspace_uid, EXCLUDED.primary_workspace_uid),
             legacy_site = EXCLUDED.legacy_site,
             password_hash = CASE WHEN EXCLUDED.password_hash <> '' THEN EXCLUDED.password_hash ELSE v3_users.password_hash END,
             must_change = EXCLUDED.must_change,
             disabled = EXCLUDED.disabled,
             updated_at = NOW()`,
          [uname, String(name || uname), role, primaryWsUid, siteSlug, String(passwordHash || ''), Boolean(mustChange), Boolean(disabled)]
        );
        if (role === 'agent' && primaryWsUid && !disabled) {
          await gov.grantWorkspaceDirect(client, {
            username: uname,
            workspaceUid: primaryWsUid,
            grantRole: 'owner',
            isPrimary: true,
            actor,
            reason: 'live_auth_sync',
          });
        }
        invalidateGrantCache(uname);
        return { username: uname, primaryWorkspaceUid: primaryWsUid };
      });
    } catch (err) {
      console.error('pg-doc-bridge syncAuthUserToPg failed:', err?.code || err?.message || err);
      return null;
    }
  }

  async function close() {
    closed = true;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (!injectedPools) {
      await pools.close();
    }
  }

  return {
    configured: true,
    liveDocs: Boolean(liveDocs),
    pools,
    ensureReady,
    resolveWorkspace,
    resolveUserGrants,
    getActiveGrantedSiteSlugs,
    invalidateGrantCache,
    readForUser,
    readSinceForUser,
    writeForUser,
    purgeForUser,
    readSystemDoc,
    writeSystemDoc,
    purgeSystemField,
    listAllWorkspaceAccountPhones,
    syncAuthUserToPg,
    close,
  };
}

module.exports = { createPgDocBridge };
