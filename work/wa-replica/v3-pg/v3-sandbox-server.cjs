'use strict';

/**
 * WA-SCRM V3 Stateless Sandbox HTTP Server (PostgreSQL 16 + Kernel RLS + Zero Local SQLite).
 * Designed to run inside a `--read-only` Docker container with ZERO writable local DB mounts.
 */

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const { createPgPools } = require('./pg-pool.cjs');
const { initV3Schema } = require('./schema.cjs');
const gov = require('./workspace-governance.cjs');
const { createPgAuth } = require('./auth-store.cjs');
const { readWorkspaceDoc, readWorkspaceDocSince, writeWorkspaceDoc } = require('./workspace-doc-store.cjs');
const { cleanPgText, sanitizeJsonValue } = require('./pg-json.cjs');
const piiGuard = require('../pii-guard.cjs');

const PORT = Number(process.argv[2] || process.env.PORT || 8143);
const LISTEN_HOST = process.env.WA_SCRM_LISTEN || '0.0.0.0';
const STATIC_ROOT = path.resolve(__dirname, '../../../outputs/wa-replica-prototype');
const V3_UI_FILE = path.join(__dirname, 'v3-governance-ui.js');
const COOKIE_NAME = 'wa_scrm_v3_sid';
const MAX_BODY = 4 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'same-origin',
};

const SPA_ROUTES = [
  /^\/$/,
  /^\/login$/,
  /^\/new-customer$/,
  /^\/(?:dashboard|numbers|chat-records|tags|tag-stats|materials|scripts|prices|ai|team|members)$/,
  /^\/inbox(?:\/[^/]+)?$/,
  /^\/emails(?:\/[^/]+)?$/,
  /^\/customers(?:\/[^/]+)?$/,
  /^\/followups(?:\/(?:todo|closed|history))?$/,
  /^\/master(?:\/(?:overview|inspect|directory|shared|materials|scripts|admin))?$/,
  /^\/master\/sites\/[a-z0-9][a-z0-9_-]*(?:\/chat\/[^/]+)?$/,
];

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SEC_HEADERS,
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function parseCookies(req) {
  const out = {};
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', c => {
      bytes += c.length;
      if (bytes > MAX_BODY) {
        reject(Object.assign(new Error('too-large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch { reject(Object.assign(new Error('invalid-json'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

async function resolveViewerMaskState(pools, user) {
  if (!user || ['admin', 'supervisor'].includes(user.role)) {
    return { isMasked: false, bodyMasking: false, isCrossIsolated: false, tempUnlockUntil: null, exempt: true };
  }
  if (user.role !== 'agent') {
    return { isMasked: true, bodyMasking: true, isCrossIsolated: true, tempUnlockUntil: null, exempt: false };
  }
  const grantRes = await pools.adminPool.query(
    `SELECT mode, expires_at FROM v3_pii_grants
     WHERE lower(username) = $1 AND revoked_at IS NULL
       AND (mode = 'exempt' OR (mode = 'temp_unlock' AND expires_at > NOW()))
     ORDER BY CASE WHEN mode = 'exempt' THEN 0 ELSE 1 END, created_at DESC
     LIMIT 1`,
    [user.username]
  );
  const g = grantRes.rows[0] || null;
  if (g) {
    return {
      isMasked: false,
      bodyMasking: false,
      isCrossIsolated: true,
      tempUnlockUntil: g.mode === 'temp_unlock' ? g.expires_at : null,
      exempt: g.mode === 'exempt',
    };
  }
  return { isMasked: true, bodyMasking: true, isCrossIsolated: true, tempUnlockUntil: null, exempt: false };
}

function maskScopedCustomerRow(row, vm) {
  const base = {
    id: row.scoped_customer_id,
    workspaceUid: row.workspace_uid,
    workspaceSlug: row.workspace_slug || '',
    workspaceName: row.workspace_name || '',
    name: row.alias_name || row.name || '未命名客户',
    primaryPhone: row.primary_phone || '',
    primaryEmail: row.primary_email || '',
    language: row.language || '',
    tier: row.tier || 'D',
    customerStatus: row.customer_status || '',
    tags: Array.isArray(row.tags_json) ? row.tags_json : [],
    notes: row.notes || '',
    sourceStoreId: row.source_store_id || '',
    waChat: row.wa_chat_id || '',
    waStatus: row.wa_status || 'unknown',
    orderCount: Number(row.order_count || 0),
    totalSpent: Number(row.total_spent || 0).toFixed(2),
    activeAbandonedCount: Number(row.active_abandoned_count || 0),
    abandonedAmount: Number(row.abandoned_amount || 0).toFixed(2),
    cartAmount: Number(row.cart_amount || 0).toFixed(2),
    lastContactAt: row.last_contact_at || row.updated_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    stores: row.source_store_id ? [{ storeId: row.source_store_id, storeDomain: row.store_domain || '', mediaBuyerLabel: row.workspace_name || row.workspace_slug || '' }] : [],
    coAgents: [],
  };
  if (!vm.isMasked) return base;
  return {
    ...base,
    name: piiGuard.maskDisplayName(base.name, { fallbackPhone: base.primaryPhone, fallbackEmail: base.primaryEmail }),
    primaryPhone: base.primaryPhone ? piiGuard.maskPhone(base.primaryPhone) : '',
    primaryEmail: base.primaryEmail ? piiGuard.maskEmail(base.primaryEmail) : '',
    waChat: base.waChat ? `wac_${crypto.createHash('sha256').update(base.waChat).digest('hex').slice(0, 24)}` : '',
    notes: vm.bodyMasking && base.notes ? piiGuard.maskBodyText(base.notes) : base.notes,
  };
}

function maskDocForAgent(doc, vm) {
  if (!vm?.isMasked || !doc || typeof doc !== 'object') return doc;
  const out = { ...doc };
  if (Array.isArray(out.customers)) {
    out.customers = out.customers.map(c => {
      if (!c || typeof c !== 'object') return c;
      const isGrp = Boolean(c.isGroup || /@g\.us$/i.test(String(c.waChat || '')));
      if (isGrp) return c;
      return {
        ...c,
        name: piiGuard.maskDisplayName(c.name, { fallbackPhone: c.phone, fallbackEmail: c.email }),
        waName: c.waName ? piiGuard.maskDisplayName(c.waName, { fallbackPhone: c.phone, fallbackEmail: c.email }) : c.waName,
        phone: c.phone ? piiGuard.maskPhone(c.phone) : '',
        email: c.email ? piiGuard.maskEmail(c.email) : '',
        waChat: c.waChat ? `wac_${crypto.createHash('sha256').update(String(c.waChat)).digest('hex').slice(0, 24)}` : '',
        preview: vm.bodyMasking && c.preview ? piiGuard.maskBodyText(c.preview) : c.preview,
      };
    });
  }
  return out;
}

function createV3SandboxServer(pools) {
  const auth = createPgAuth(pools);

  async function authenticate(req) {
    const cookies = parseCookies(req);
    const tok = cookies[COOKIE_NAME];
    if (!tok) return null;
    const user = await auth.sessionUser(tok);
    if (!user) return null;
    const allowedWorkspaces = await pools.withAdminTx(client => gov.resolveUserWorkspaces(client, user));
    return { ...user, allowedWorkspaces, sessionToken: tok };
  }

  async function resolveMasterUid() {
    const res = await pools.adminPool.query(`SELECT workspace_uid FROM v3_workspaces WHERE slug = 'master' LIMIT 1`);
    return res.rows[0]?.workspace_uid || null;
  }

  async function resolveSlugUid(slug) {
    const res = await pools.adminPool.query(`SELECT workspace_uid FROM v3_workspaces WHERE slug = $1 LIMIT 1`, [String(slug || '').toLowerCase()]);
    return res.rows[0]?.workspace_uid || null;
  }

  async function serveStatic(req, res, pathname) {
    if (pathname === '/v3-governance-ui.js') {
      const body = await fsp.readFile(V3_UI_FILE);
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS });
      return res.end(body);
    }
    if (pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    const cleanPath = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
    const isSpa = SPA_ROUTES.some(re => re.test(cleanPath));
    const file = path.resolve(STATIC_ROOT, '.' + (isSpa ? '/index.html' : pathname));
    if (!file.startsWith(STATIC_ROOT + path.sep)) { res.writeHead(403); return res.end(); }
    try {
      let body = await fsp.readFile(file);
      if (isSpa || path.basename(file) === 'index.html') {
        const html = body.toString('utf8').replace(
          '</body>',
          '<script defer src="/v3-governance-ui.js"></script></body>'
        );
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS });
        return res.end(html);
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ...SEC_HEADERS });
      return res.end(body);
    } catch {
      res.writeHead(404, SEC_HEADERS);
      return res.end('Not found');
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url, 'http://localhost');
      const pathname = decodeURIComponent(urlObj.pathname);
      const method = String(req.method || 'GET').toUpperCase();

      if (pathname === '/health' && method === 'GET') {
        await pools.adminPool.query('SELECT 1');
        return sendJson(res, 200, {
          ok: true,
          service: 'wa-scrm-v3-sandbox',
          engine: 'postgresql-16-rls',
          stateless: true,
          localSqliteFiles: 0,
          time: new Date().toISOString(),
        });
      }

      // Public bootstrap status & auth endpoints
      if (pathname === '/api/site/status' && method === 'GET') {
        return sendJson(res, 200, { enabled: true, site: 'master', v3Sandbox: true, engine: 'postgresql-16-rls', provisioned: true });
      }
      if (pathname === '/api/auth/sso/status' && method === 'GET') {
        return sendJson(res, 200, { enabled: false });
      }
      if (pathname === '/api/auth/session' && method === 'GET') {
        const user = await authenticate(req);
        if (!user) return sendJson(res, 200, { signedIn: false, user: null });
        return sendJson(res, 200, {
          signedIn: true,
          user: {
            username: user.username,
            name: user.name,
            englishName: user.englishName,
            role: user.role,
            site: user.site,
            primaryWorkspaceUid: user.primaryWorkspaceUid,
            allowedWorkspaces: user.allowedWorkspaces,
            mustChangePassword: user.mustChangePassword,
          },
        });
      }
      if (pathname === '/api/auth/login' && method === 'POST') {
        const body = await readJsonBody(req);
        const { token, user } = await auth.signIn(body.username, body.password);
        const allowedWorkspaces = await pools.withAdminTx(client => gov.resolveUserWorkspaces(client, user));
        const cookie = `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 86400}`;
        return sendJson(res, 200, {
          ok: true,
          user: { ...user, allowedWorkspaces },
        }, { 'Set-Cookie': cookie });
      }
      if (pathname === '/api/auth/logout' && method === 'POST') {
        const cookies = parseCookies(req);
        if (cookies[COOKIE_NAME]) await auth.signOut(cookies[COOKIE_NAME]);
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` });
      }

      // All remaining /api/* and /site/* endpoints require authentication
      const isApi = pathname.startsWith('/api/') || /^\/site\/[^/]+\/api\//.test(pathname);
      if (!isApi) return await serveStatic(req, res, pathname);

      const user = await authenticate(req);
      if (!user) return sendJson(res, 401, { ok: false, error: 'not-signed-in' });
      const vm = await resolveViewerMaskState(pools, user);

      // =========================================================================
      // V3 WORKSPACE TOKEN GOVERNANCE ENDPOINTS (Strictly RLS + RBAC)
      // =========================================================================
      if (pathname === '/api/v3/me/workspaces' && method === 'GET') {
        const rows = await pools.withTenantTx({ role: user.role, username: user.username, allowedWorkspaces: user.allowedWorkspaces }, async client => {
          const resWs = await client.query(`
            SELECT w.workspace_uid, w.slug, w.display_name, w.status,
              (SELECT COUNT(*)::int FROM v3_scoped_customers c WHERE c.workspace_uid = w.workspace_uid) AS customer_count,
              (SELECT COUNT(*)::int FROM v3_orders o WHERE o.workspace_uid = w.workspace_uid AND o.record_kind = 'order') AS order_count
            FROM v3_workspaces w
            ORDER BY CASE WHEN w.workspace_uid = $1 THEN 0 ELSE 1 END, w.slug ASC
          `, [user.primaryWorkspaceUid || '']);
          return resWs.rows;
        });
        return sendJson(res, 200, {
          ok: true,
          primaryWorkspaceUid: user.primaryWorkspaceUid,
          workspaces: rows.map(r => ({
            workspaceUid: r.workspace_uid,
            slug: r.slug,
            displayName: r.display_name,
            status: r.status,
            isPrimary: r.workspace_uid === user.primaryWorkspaceUid,
            customerCount: r.customer_count,
            orderCount: r.order_count,
          })),
        });
      }

      if (pathname === '/api/v3/workspaces' && method === 'GET') {
        if (!['admin', 'supervisor'].includes(user.role)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
        const list = await pools.withTenantTx({ role: user.role, username: user.username }, client =>
          gov.listWorkspacesOverview(client, user)
        );
        return sendJson(res, 200, { ok: true, workspaces: list });
      }

      const tokenRevealMatch = pathname.match(/^\/api\/v3\/workspaces\/(ws_[a-f0-9]{16,32})\/token$/);
      if (tokenRevealMatch && method === 'POST') {
        if (!['admin', 'supervisor'].includes(user.role)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
        const out = await pools.withTenantTx({ role: user.role, username: user.username }, client =>
          gov.revealWorkspaceToken(client, { workspaceUid: tokenRevealMatch[1], actor: user })
        );
        return sendJson(res, 200, { ok: true, ...out });
      }

      if (pathname === '/api/v3/workspaces/onboard' && method === 'POST') {
        if (!['admin', 'supervisor'].includes(user.role)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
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

        const created = await auth.createUser({ username, name: name || username, role: 'agent', legacySite: slug, password, mustChange: false });
        const result = await pools.withTenantTx({ role: user.role, username: user.username }, async client => {
          const wsInit = await gov.ensureWorkspace(client, { slug, displayName, actor: user });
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
        return sendJson(res, 200, { ok: true, user: created.user, ...result });
      }

      if (pathname === '/api/v3/workspaces/inherit' && method === 'POST') {
        if (!['admin', 'supervisor'].includes(user.role)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
        const body = await readJsonBody(req);
        const out = await pools.withTenantTx({ role: user.role, username: user.username }, client =>
          gov.inheritWorkspaceByToken(client, { username: body.username, rawToken: body.token, actor: user, reason: body.reason || 'admin_token_grant' })
        );
        return sendJson(res, 200, { ok: true, workspace: out.workspace, grant: out.grant });
      }

      if (pathname === '/api/v3/workspaces/grants/revoke' && method === 'POST') {
        if (!['admin', 'supervisor'].includes(user.role)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
        const body = await readJsonBody(req);
        const out = await pools.withTenantTx({ role: user.role, username: user.username }, client =>
          gov.revokeWorkspaceGrant(client, { username: body.username, workspaceUid: body.workspaceUid, actor: user, reason: body.reason || 'admin_revoke' })
        );
        return sendJson(res, 200, out);
      }

      if (pathname === '/api/v3/workspaces/audit' && method === 'GET') {
        if (!['admin', 'supervisor'].includes(user.role)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
        const logs = await pools.withTenantTx({ role: user.role, username: user.username }, client =>
          gov.listAuditLogs(client, user, { limit: Number(urlObj.searchParams.get('limit') || 40) })
        );
        return sendJson(res, 200, { ok: true, logs });
      }

      if (pathname === '/api/v3/supervisor/persons' && method === 'GET') {
        if (!['admin', 'supervisor'].includes(user.role)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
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
              SELECT scoped_customer_id, SUM(CASE WHEN record_kind='order' AND order_status IN ('paid','processing','completed','fulfilled','shipped','delivered') THEN amount ELSE 0 END) AS paid_amt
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
          return { totalPersons, totalScoped, multiWorkspaceCount: Number(multiTotalRes.rows[0]?.c || multi.length), topCrossStorePersons: multi };
        });
        return sendJson(res, 200, { ok: true, ...data });
      }

      // =========================================================================
      // STATELESS WORKSPACE DOCUMENT STORE (/api/data & /site/:slug/api/data)
      // =========================================================================
      const siteDataMatch = pathname.match(/^\/site\/([a-z0-9_-]+)\/api\/data$/);
      if (pathname === '/api/data' || siteDataMatch) {
        const targetWsUid = siteDataMatch
          ? await resolveSlugUid(siteDataMatch[1])
          : (urlObj.searchParams.get('workspace') || user.primaryWorkspaceUid || user.allowedWorkspaces[0]);
        if (!targetWsUid) return sendJson(res, 404, { ok: false, error: 'workspace-not-found' });
        if (user.role === 'agent' && !user.allowedWorkspaces.includes(targetWsUid)) {
          return sendJson(res, 403, { ok: false, error: 'forbidden' });
        }
        if (method === 'GET') {
          const sinceRaw = urlObj.searchParams.get('since');
          const snap = await pools.withTenantTx({ role: user.role, username: user.username, allowedWorkspaces: user.allowedWorkspaces }, async client => {
            if (sinceRaw !== null && sinceRaw !== '') {
              return readWorkspaceDocSince(client, targetWsUid, Number(sinceRaw));
            }
            const doc = await readWorkspaceDoc(client, targetWsUid);
            // If an agent has inherited legacy workspaces, merge read-only legacy chats cleanly for unified inbox
            if (!siteDataMatch && user.role === 'agent' && user.allowedWorkspaces.length > 1 && targetWsUid === user.primaryWorkspaceUid) {
              const mergedCustomers = Array.isArray(doc.data.customers) ? [...doc.data.customers] : [];
              const mergedMessages = { ...(doc.data.messages || {}) };
              for (const extraWs of user.allowedWorkspaces) {
                if (extraWs === targetWsUid) continue;
                const extraDoc = await readWorkspaceDoc(client, extraWs, ['customers', 'messages']);
                if (Array.isArray(extraDoc.data.customers)) {
                  for (const c of extraDoc.data.customers) {
                    mergedCustomers.push({ ...c, _inheritedWorkspaceUid: extraWs });
                  }
                }
                if (extraDoc.data.messages && typeof extraDoc.data.messages === 'object') {
                  for (const [cid, list] of Object.entries(extraDoc.data.messages)) {
                    if (!mergedMessages[cid]) mergedMessages[cid] = list;
                  }
                }
              }
              doc.data.customers = mergedCustomers;
              doc.data.messages = mergedMessages;
            }
            // Ensure minimum baseline shape expected by app.js
            doc.data.accounts = Array.isArray(doc.data.accounts) ? doc.data.accounts : [];
            doc.data.customers = Array.isArray(doc.data.customers) ? doc.data.customers : [];
            doc.data.messages = doc.data.messages && typeof doc.data.messages === 'object' ? doc.data.messages : {};
            doc.data.activities = doc.data.activities && typeof doc.data.activities === 'object' ? doc.data.activities : {};
            doc.data.tasks = Array.isArray(doc.data.tasks) ? doc.data.tasks : [];
            doc.data.tags = Array.isArray(doc.data.tags) ? doc.data.tags : [];
            doc.data.tagGroups = Array.isArray(doc.data.tagGroups) ? doc.data.tagGroups : [];
            doc.data.members = Array.isArray(doc.data.members) && doc.data.members.length
              ? doc.data.members
              : [{ id: user.username, name: user.name, role: user.role }];
            return doc;
          });
          if (snap.data) snap.data = maskDocForAgent(snap.data, vm);
          return sendJson(res, 200, snap);
        }
        if (method === 'PUT') {
          const body = await readJsonBody(req);
          const out = await pools.withTenantTx({ role: user.role, username: user.username, allowedWorkspaces: user.allowedWorkspaces }, async client =>
            writeWorkspaceDoc(client, targetWsUid, {
              baseVersion: Number(body.baseVersion),
              set: body.set || {},
              remove: body.remove || [],
              by: user.username,
              saveId: body.saveId,
            })
          );
          return sendJson(res, 200, out);
        }
      }

      // =========================================================================
      // DUAL-LAYER ISOLATED CRM APIs (/api/crm/* — 100% PG Kernel RLS!)
      // =========================================================================
      if (pathname.startsWith('/api/crm/')) {
        if (user.role === 'tech') return sendJson(res, 403, { ok: false, error: 'forbidden' });

        if (pathname === '/api/crm/config' && method === 'GET') {
          const stores = await pools.withTenantTx({ role: user.role, username: user.username, allowedWorkspaces: user.allowedWorkspaces }, async client => {
            const resSt = await client.query(`SELECT store_id, store_domain, workspace_uid, media_buyer, media_buyer_label, assigned_site FROM v3_stores ORDER BY store_id`);
            return resSt.rows.map(s => ({
              storeId: s.store_id,
              storeDomain: s.store_domain,
              workspaceUid: s.workspace_uid,
              mediaBuyer: s.media_buyer,
              mediaBuyerLabel: s.media_buyer_label,
              assignedSite: s.assigned_site,
            }));
          });
          const boundStoreIds = user.role === 'agent'
            ? stores.filter(s => user.allowedWorkspaces.includes(s.workspaceUid)).map(s => s.storeId)
            : stores.map(s => s.storeId);
          return sendJson(res, 200, {
            ok: true,
            user: { username: user.username, name: user.name, role: user.role, site: user.site, allowedWorkspaces: user.allowedWorkspaces },
            boundStoreIds,
            stores: user.role === 'agent' ? stores.filter(s => boundStoreIds.includes(s.storeId)) : stores,
            piiStatus: { masked: vm.isMasked, crossIsolated: vm.isCrossIsolated, tempUnlockUntil: vm.tempUnlockUntil, exempt: vm.exempt },
            omsConfigured: false,
            v3PgRls: true,
          });
        }

        if (pathname === '/api/crm/customers' && method === 'GET') {
          const q = String(urlObj.searchParams.get('q') || '').trim();
          const tier = String(urlObj.searchParams.get('tier') || 'all').trim();
          const limit = Math.max(1, Math.min(200, Number(urlObj.searchParams.get('limit') || 100)));
          if (vm.isMasked && q) {
            const cls = piiGuard.classifyAgentSearchQuery(q);
            if (cls.blocked) {
              return sendJson(res, 200, { ok: true, items: [], total: 0, blockedSearch: cls.reason, summary: { total: 0, converted: 0, abandoned: 0, interactive: 0, logisticsException: 0 } });
            }
          }
          // Notice: ZERO manual WHERE workspace_uid needed for security — PostgreSQL Kernel RLS enforces isolation automatically!
          const data = await pools.withTenantTx({ role: user.role, username: user.username, allowedWorkspaces: user.allowedWorkspaces }, async client => {
            const params = [];
            const conds = [];
            if (tier && tier !== 'all') {
              params.push(tier.toUpperCase());
              conds.push(`sc.tier = $${params.length}`);
            }
            if (q) {
              params.push(`%${q.toLowerCase()}%`);
              conds.push(`(LOWER(sc.name) LIKE $${params.length} OR LOWER(sc.alias_name) LIKE $${params.length} OR LOWER(COALESCE(sc.primary_email,'')) LIKE $${params.length} OR COALESCE(sc.primary_phone,'') LIKE $${params.length})`);
            }
            const whereSql = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
            params.push(limit);
            const rows = (await client.query(`
              SELECT sc.*, w.slug AS workspace_slug, w.display_name AS workspace_name,
                st.store_domain,
                COALESCE(ord.order_count, 0) AS order_count,
                COALESCE(ord.total_spent, 0) AS total_spent,
                COALESCE(ord.active_abandoned_count, 0) AS active_abandoned_count,
                COALESCE(ord.abandoned_amount, 0) AS abandoned_amount
              FROM v3_scoped_customers sc
              JOIN v3_workspaces w ON w.workspace_uid = sc.workspace_uid
              LEFT JOIN v3_stores st ON st.store_id = sc.source_store_id
              LEFT JOIN (
                SELECT scoped_customer_id,
                  COUNT(*) FILTER (WHERE record_kind = 'order' AND order_status IN ('paid','processing','completed','fulfilled','shipped','delivered')) AS order_count,
                  COALESCE(SUM(amount) FILTER (WHERE record_kind = 'order' AND order_status IN ('paid','processing','completed','fulfilled','shipped','delivered')), 0) AS total_spent,
                  COUNT(*) FILTER (WHERE record_kind = 'abandoned' AND converted_order_id IS NULL AND order_status <> 'recovered') AS active_abandoned_count,
                  COALESCE(MAX(amount) FILTER (WHERE record_kind = 'abandoned' AND converted_order_id IS NULL AND order_status <> 'recovered'), 0) AS abandoned_amount
                FROM v3_orders
                GROUP BY scoped_customer_id
              ) ord ON ord.scoped_customer_id = sc.scoped_customer_id
              ${whereSql}
              ORDER BY sc.updated_at DESC
              LIMIT $${params.length}
            `, params)).rows;
            const totalRow = (await client.query(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE customer_status='converted')::int AS converted, COUNT(*) FILTER (WHERE customer_status='abandoned')::int AS abandoned FROM v3_scoped_customers`)).rows[0];
            return { rows, totalRow };
          });
          const items = data.rows.map(r => maskScopedCustomerRow(r, vm));
          return sendJson(res, 200, {
            ok: true,
            items,
            total: data.totalRow.total,
            summary: {
              total: data.totalRow.total,
              converted: data.totalRow.converted,
              abandoned: data.totalRow.abandoned,
              interactive: 0,
              logisticsException: 0,
            },
          });
        }

        if (pathname === '/api/crm/customers' && method === 'POST') {
          const body = await readJsonBody(req);
          const targetWs = user.primaryWorkspaceUid || user.allowedWorkspaces[0];
          if (!targetWs) return sendJson(res, 400, { ok: false, error: 'no-primary-workspace' });
          const name = cleanPgText(String(body.name || '').trim()) || '新建客户';
          const phone = cleanPgText(String(body.phone || '').trim()) || null;
          const email = cleanPgText(String(body.email || '').trim().toLowerCase()) || null;
          const notes = cleanPgText(String(body.notes || '').trim()) || '';
          const personId = `per_${crypto.randomBytes(10).toString('hex')}`;
          const scId = `sc_${crypto.randomBytes(10).toString('hex')}`;
          // Insert Layer 1 person via admin tx (since agents can't write v3_persons directly), then Layer 2 via tenant RLS tx!
          await pools.withAdminTx(async client => {
            await client.query(
              `INSERT INTO v3_persons(person_id, canonical_name, phones_json, emails_json) VALUES ($1, $2, $3::jsonb, $4::jsonb)`,
              [personId, name, JSON.stringify(phone ? [phone] : []), JSON.stringify(email ? [email] : [])]
            );
          });
          const created = await pools.withTenantTx({ role: user.role, username: user.username, allowedWorkspaces: user.allowedWorkspaces }, async client => {
            const r = await client.query(
              `INSERT INTO v3_scoped_customers(scoped_customer_id, workspace_uid, person_id, name, primary_phone, primary_email, notes, tier)
               VALUES ($1, $2, $3, $4, $5, $6, $7, 'D')
               RETURNING *`,
              [scId, targetWs, personId, name, phone, email, notes]
            );
            return r.rows[0];
          });
          return sendJson(res, 200, { ok: true, customer: maskScopedCustomerRow(created, vm) });
        }

        const custDetailMatch = pathname.match(/^\/api\/crm\/customers\/([^/]+)$/);
        if (custDetailMatch && method === 'GET') {
          const cid = custDetailMatch[1];
          const detail = await pools.withTenantTx({ role: user.role, username: user.username, allowedWorkspaces: user.allowedWorkspaces }, async client => {
            const cRes = await client.query(
              `SELECT sc.*, w.slug AS workspace_slug, w.display_name AS workspace_name FROM v3_scoped_customers sc JOIN v3_workspaces w ON w.workspace_uid = sc.workspace_uid WHERE sc.scoped_customer_id = $1`,
              [cid]
            );
            if (!cRes.rows.length) return null;
            const orders = (await client.query(`SELECT * FROM v3_orders WHERE scoped_customer_id = $1 ORDER BY placed_at DESC NULLS LAST`, [cid])).rows;
            const threads = (await client.query(`SELECT * FROM v3_email_threads WHERE scoped_customer_id = $1 ORDER BY last_message_at DESC`, [cid])).rows;
            const timelines = (await client.query(`SELECT * FROM v3_timeline_events WHERE scoped_customer_id = $1 ORDER BY occurred_at DESC LIMIT 50`, [cid])).rows;
            return { row: cRes.rows[0], orders, threads, timelines };
          });
          if (!detail) return sendJson(res, 404, { ok: false, error: 'not-found' });
          return sendJson(res, 200, {
            ok: true,
            customer: {
              ...maskScopedCustomerRow(detail.row, vm),
              orders: detail.orders,
              emailThreads: detail.threads,
              timeline: detail.timelines,
            },
          });
        }

        if (pathname === '/api/crm/emails/threads' && method === 'GET') {
          const rows = await pools.withTenantTx({ role: user.role, username: user.username, allowedWorkspaces: user.allowedWorkspaces }, async client =>
            (await client.query(`
              SELECT t.*, sc.name AS customer_name, sc.tier AS customer_tier, w.slug AS workspace_slug
              FROM v3_email_threads t
              JOIN v3_scoped_customers sc ON sc.scoped_customer_id = t.scoped_customer_id
              JOIN v3_workspaces w ON w.workspace_uid = t.workspace_uid
              ORDER BY t.last_message_at DESC
              LIMIT 100
            `)).rows
          );
          const threads = rows.map(r => ({
            id: r.id,
            workspaceUid: r.workspace_uid,
            workspaceSlug: r.workspace_slug,
            customerId: r.scoped_customer_id,
            customerName: vm.isMasked ? piiGuard.maskDisplayName(r.customer_name, { fallbackEmail: r.customer_email }) : r.customer_name,
            customerEmail: vm.isMasked ? piiGuard.maskEmail(r.customer_email) : r.customer_email,
            customerTier: r.customer_tier,
            storeId: r.store_id,
            storeDomain: r.store_domain,
            subject: r.subject,
            lastSnippet: vm.bodyMasking ? piiGuard.maskBodyText(r.last_snippet) : r.last_snippet,
            lastDirection: r.last_direction,
            lastMessageAt: r.last_message_at,
            messageCount: r.message_count,
            unreadCount: r.unread_count,
            awaitingReply: r.awaiting_reply,
            status: r.status,
          }));
          return sendJson(res, 200, {
            ok: true,
            threads,
            counts: {
              total: threads.length,
              awaiting: threads.filter(t => t.awaitingReply).length,
              unread: threads.filter(t => t.unreadCount > 0).length,
            },
          });
        }

        if (pathname === '/api/crm/pii/policy' && method === 'GET') {
          if (!['admin', 'supervisor'].includes(user.role)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
          const users = await auth.listUsers();
          return sendJson(res, 200, {
            ok: true,
            policy: { piiMaskingEnabled: true, crossAgentIsolationEnabled: true, bodyRegexMaskingEnabled: true },
            agents: users.filter(u => u.role === 'agent' && !u.disabled).map(u => ({
              username: u.username,
              name: u.name,
              site: u.site,
              state: 'masked',
              activeGrant: null,
            })),
            history: [],
          });
        }

        if (pathname === '/api/crm/todos' || pathname === '/api/crm/notifications' || pathname === '/api/crm/dashboard' || pathname === '/api/crm/analytics/tiers') {
          return sendJson(res, 200, { ok: true, items: [], todos: [], notifications: [], unreadCount: 0, summary: {}, tiers: {} });
        }

        return sendJson(res, 200, { ok: true });
      }

      // =========================================================================
      // SUPERVISOR MASTER ENDPOINTS (/api/auth/* & /api/site/*)
      // =========================================================================
      if (pathname === '/api/auth/users' && method === 'GET') {
        if (!['admin', 'supervisor'].includes(user.role)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
        const users = await auth.listUsers();
        return sendJson(res, 200, { users });
      }
      if ((pathname === '/api/auth/users/disable' || pathname === '/api/auth/users/enable') && method === 'POST') {
        if (!['admin', 'supervisor'].includes(user.role)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
        const body = await readJsonBody(req);
        const updated = await auth.setDisabled(body.username, pathname.endsWith('/disable'));
        return sendJson(res, 200, { ok: true, user: updated });
      }
      if (pathname === '/api/auth/sites/overview' && method === 'GET') {
        if (!['admin', 'supervisor'].includes(user.role)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
        const wsList = await pools.withTenantTx({ role: user.role, username: user.username }, client =>
          gov.listWorkspacesOverview(client, user)
        );
        const sites = wsList.filter(w => w.slug !== 'master').map(w => ({
          siteId: w.slug,
          workspaceUid: w.workspaceUid,
          name: w.displayName,
          accounts: [],
          customers: w.counts.customers,
          unread: 0,
          over4h: 0,
          alerts: 0,
          healthy: true,
        }));
        return sendJson(res, 200, { ok: true, sites, summary: { totalSites: sites.length, alertSites: 0, over4h: 0, collisions: 0 } });
      }
      if (pathname === '/api/auth/sites/customers' && method === 'GET') {
        if (!['admin', 'supervisor'].includes(user.role)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
        return sendJson(res, 200, { ok: true, customers: [], collisions: [] });
      }
      if (pathname === '/api/auth/wa-slots' && method === 'GET') {
        if (!['admin', 'supervisor'].includes(user.role)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
        return sendJson(res, 200, { ok: true, isolateSlots: true, defaultMaxSlots: 1, sites: [] });
      }
      if (pathname === '/api/site/shared' && method === 'GET') {
        const masterUid = await resolveMasterUid();
        if (!masterUid) return sendJson(res, 200, { version: 0, data: {} });
        const doc = await pools.withAdminTx(client => readWorkspaceDoc(client, masterUid));
        return sendJson(res, 200, doc);
      }
      if (pathname === '/api/site/scripts' && method === 'GET') {
        const resScr = await pools.adminPool.query(`SELECT * FROM v3_scripts ORDER BY pinned DESC, use_count DESC`);
        const resGrp = await pools.adminPool.query(`SELECT * FROM v3_script_groups ORDER BY name ASC`);
        return sendJson(res, 200, { ok: true, version: 1, groups: resGrp.rows, items: resScr.rows });
      }
      if (pathname === '/api/site/materials' && method === 'GET') {
        const resMat = await pools.adminPool.query(`SELECT * FROM v3_materials ORDER BY updated_at DESC`);
        const resGrp = await pools.adminPool.query(`SELECT * FROM v3_material_groups ORDER BY name ASC`);
        return sendJson(res, 200, { ok: true, version: 1, groups: resGrp.rows, items: resMat.rows });
      }
      if (pathname === '/api/site/report' && method === 'POST') {
        return sendJson(res, 200, { ok: true });
      }
      if (pathname === '/api/site/rep-name') {
        return sendJson(res, 200, { ok: true, englishName: user.englishName || '' });
      }
      if (pathname.startsWith('/api/ai/')) {
        return sendJson(res, 200, { configured: false, provider: 'none', ok: true });
      }

      // WA bridge stateless stubs backed by PG v3_wa_accounts / v3_wa_events
      if (pathname === '/api/wa/stickers' || /^\/site\/[^/]+\/api\/wa\/stickers$/.test(pathname)) {
        return sendJson(res, 200, { ok: true, stickers: [] });
      }
      if (pathname === '/api/wa/status' || /^\/site\/[^/]+\/api\/wa\/status$/.test(pathname)) {
        const accts = await pools.withTenantTx({ role: user.role, username: user.username, allowedWorkspaces: user.allowedWorkspaces }, async client =>
          (await client.query(`SELECT account_id, phone, status FROM v3_wa_accounts ORDER BY account_id`)).rows
        );
        return sendJson(res, 200, {
          configured: true,
          reachable: true,
          accounts: accts.map(a => ({ account: a.account_id, state: 'online', phone: a.phone || '' })),
        });
      }
      if (pathname === '/api/wa/avatar' || /^\/site\/[^/]+\/api\/wa\/avatar$/.test(pathname)) {
        res.writeHead(204, SEC_HEADERS);
        return res.end();
      }
      if (pathname.startsWith('/api/wa/') || /^\/site\/[^/]+\/api\/wa\//.test(pathname)) {
        return sendJson(res, 200, { ok: true, seq: 0, events: [], accounts: {}, states: {} });
      }
      if (pathname.startsWith('/api/site/')) {
        return sendJson(res, 200, { ok: true });
      }

      return sendJson(res, 404, { ok: false, error: 'not-found' });
    } catch (err) {
      const status = Number(err?.status) || (err?.code === '42501' ? 403 : 500);
      if (status >= 500) console.error('[v3-sandbox-server]', err?.code, err?.message);
      if (!res.headersSent) {
        return sendJson(res, status, { ok: false, error: err?.code || err?.message || 'internal', ...(err?.version !== undefined ? { version: err.version } : {}) });
      }
    }
  });

  // Minimal RFC 6455 WebSocket handshake for /api/crm/ws so live browser tabs connect cleanly with 0 console errors
  server.on('upgrade', async (req, socket) => {
    try {
      const pathname = new URL(req.url, 'http://localhost').pathname;
      if (pathname !== '/api/crm/ws') {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const user = await authenticate(req);
      if (!user) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const wsKey = req.headers['sec-websocket-key'];
      if (!wsKey) { socket.destroy(); return; }
      const accept = crypto.createHash('sha1').update(wsKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      socket.on('error', () => {});
    } catch {
      try { socket.destroy(); } catch {}
    }
  });

  return server;
}

if (require.main === module) {
  (async () => {
    const pools = createPgPools();
    await initV3Schema(pools.adminPool);
    const server = createV3SandboxServer(pools);
    server.listen(PORT, LISTEN_HOST, () => {
      console.log(`V3_SANDBOX_READY=http://${LISTEN_HOST}:${PORT} engine=postgresql-16-rls stateless=true`);
    });
    const shutdown = async () => {
      server.close();
      await pools.close();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  })().catch(err => {
    console.error('[v3-sandbox fatal]', err);
    process.exit(1);
  });
}

module.exports = { createV3SandboxServer };
