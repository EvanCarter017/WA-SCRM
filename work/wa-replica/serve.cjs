const http = require('node:http');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const aiRelay = require('./ai-relay.cjs');

const workspace = path.resolve(__dirname, '../..');
const root = path.join(workspace, 'outputs/wa-replica-prototype');
const BUILD_FILES = ['index.html', 'boot.js', 'app.js', 'app.css', 'master.js', 'tech.js', 'router.js', 'crm-v2.js', 'v3-gov.js'];
function computeAppBuild() {
  const hash = crypto.createHash('sha256');
  let count = 0;
  for (const name of BUILD_FILES) {
    try {
      hash.update(name + '\0').update(fsSync.readFileSync(path.join(root, name)));
      count += 1;
    } catch {}
  }
  return count ? hash.digest('hex').slice(0, 12) : '';
}
const APP_BUILD_OVERRIDE_RE = /^[a-f0-9]{8,32}$/i;
const envAppBuildOverride = String(process.env.WA_SCRM_BUILD_OVERRIDE || '').trim();
const APP_BUILD = APP_BUILD_OVERRIDE_RE.test(envAppBuildOverride) ? envAppBuildOverride : computeAppBuild();
const port = Number(process.argv[2] || 56141);
// With WA_SCRM_DATA_DIR set, the server keeps the accounts and the data of one sub-site (site-api.cjs; needs
// Node 22.13 or newer), the AI relay answers signed-in users only, and the sub-site can be linked to its own
// OpenWA (openwa-link.cjs; settings file named by WA_SCRM_OPENWA_ENV). Without it, the server serves the page
// and the relay as before. With WA_SCRM_PROVISIONER_URL set as well — on the first server of a platform that
// makes its sub-sites itself (site-provisioner.cjs) — an employee's account is made together with a sub-site.
const site = process.env.WA_SCRM_DATA_DIR
  ? require('./site-api.cjs').create({ dir: process.env.WA_SCRM_DATA_DIR, siteId: process.env.WA_SCRM_SITE_ID || 'default', workspaces: require('./site-provisioner.cjs').clientFromEnv() })
  : null;
const egressProxyPort = Number(process.env.WA_SCRM_EGRESS_PROXY_PORT || 0);
const isolateOpenwaSlots = process.env.WA_SCRM_OPENWA_ISOLATE_SLOTS === '0'
  ? false
  : (process.env.WA_SCRM_OPENWA_ISOLATE_SLOTS === '1' || Boolean(site && egressProxyPort > 0 && site.siteId !== 'master' && site.siteId !== 'default'));
const apnsPush = site ? require('./apns-push.cjs').createApnsService({ dir: process.env.WA_SCRM_DATA_DIR, auth: site.auth }) : null;
const waLink = site ? require('./openwa-link.cjs').create({ dir: process.env.WA_SCRM_DATA_DIR, siteId: site.siteId, site, apnsPush, isolateSlots: isolateOpenwaSlots }) : null;
const mobileApi = site ? require('./mobile-api.cjs').createMobileApi({ dir: process.env.WA_SCRM_DATA_DIR, siteId: site.siteId, site, waLink, apnsPush }) : null;
const egressRelay = site && egressProxyPort > 0 && site.siteId !== 'master' && site.siteId !== 'default'
  ? require('./openwa-proxy.cjs').createMultiSlotEgressRelay({
      dir: process.env.WA_SCRM_DATA_DIR,
      siteId: site.siteId,
      host: process.env.WA_SCRM_LISTEN || '127.0.0.1',
      basePort: egressProxyPort,
    })
  : null;
if (egressRelay) {
  egressRelay.ready.catch(err => console.error(`egress proxy failed site=${site.siteId} error=${err?.code || err?.message}`));
}
const crmHub = site && (site.siteId === 'master' || site.siteId === 'default')
  ? require('./crm-hub-api.cjs').createCrmHubApi({ dir: process.env.WA_SCRM_DATA_DIR, site, apnsPush })
  : null;
const v3Gov = site && (site.siteId === 'master' || site.siteId === 'default')
  ? require('./v3-pg/v3-governance-api.cjs').createV3GovernanceApi({ dir: process.env.WA_SCRM_DATA_DIR, site })
  : null;
// A sub-site's server also answers under the sub-site's name, for its data and its WhatsApp link:
// /site/<id>/api/data and /site/<id>/api/wa/… are /api/data and /api/wa/… of the sub-site <id>. The supervisor
// page reads several sub-sites side by side this way, and a gateway in front of several servers passes such a
// request to the right one by its path. Everything else — signing in above all — has the plain address only, so
// that wrong attempts to sign in are counted by one server.
const named = site ? '/site/' + site.siteId : null;
const EXPOSE_BUILD = Boolean(APP_BUILD) && (!site || site.siteId === 'master' || site.siteId === 'default');
const buildStreamClients = new Set();
const BUILD_STREAM_MAX = 2000;
const BUILD_STREAM_PING_MS = 25000;

function handleBuildStream(req, res) {
  if (req.method !== 'GET') {
    res.writeHead(405, { Allow: 'GET', ...SEC_HEADERS });
    return res.end('Method not allowed');
  }
  if (buildStreamClients.size >= BUILD_STREAM_MAX) {
    const oldest = buildStreamClients.values().next().value;
    if (oldest) oldest.close();
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...SEC_HEADERS,
  });
  res.write(`retry: 2500\nevent: build\ndata: ${JSON.stringify({ build: APP_BUILD })}\n\n`);
  const ping = setInterval(() => {
    if (res.writableEnded || res.destroyed) return;
    try { res.write(': ping\n\n'); } catch {}
  }, BUILD_STREAM_PING_MS);
  ping.unref();
  let ended = false;
  const client = {
    close() {
      if (ended) return;
      ended = true;
      clearInterval(ping);
      buildStreamClients.delete(client);
      if (!res.writableEnded && !res.destroyed) {
        try { res.end(); } catch {}
      }
    },
    notifyRestart() {
      if (ended) return;
      if (!res.writableEnded && !res.destroyed) {
        try { res.write(`event: restarting\ndata: ${JSON.stringify({ reason: 'upgrade' })}\n\n`); } catch {}
      }
      client.close();
    },
  };
  buildStreamClients.add(client);
  req.on('close', client.close);
  res.on('close', client.close);
}
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.zip': 'application/zip',
};

const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'same-origin',
};
const PAGE_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'self'";
const BLOCKED_STATIC = /^\/(.*\.md|design\.html|interaction-validation\.json)$/i;

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS });
  res.end(JSON.stringify(body));
}

const SPA_ROUTE_PATTERNS = [
  /^\/$/,
  /^\/login$/,
  /^\/new-customer$/,
  /^\/(?:dashboard|numbers|chat-records|tags|tag-stats|materials|scripts|prices|ai|team|members)$/,
  /^\/inbox(?:\/[^/]+)?$/,
  /^\/emails(?:\/[^/]+)?$/,
  /^\/broadcasts(?:\/[^/]+)?$/,
  /^\/customers(?:\/[^/]+)?$/,
  /^\/followups(?:\/(?:todo|closed|history))?$/,
  /^\/master(?:\/(?:overview|inspect|directory|shared|materials|scripts|broadcasts|admin))?$/,
  /^\/master\/sites\/[a-z0-9][a-z0-9-]*(?:\/chat\/[^/]+)?$/,
  /^\/tech(?:\/(?:ai|usage|ops|proxies|email|jumps|sso|system))?$/,
];
const isSpaRoute = pathname => SPA_ROUTE_PATTERNS.some(re => re.test(pathname));

async function serveFile(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    return res.end('Method not allowed');
  }
  if (pathname === '/favicon.ico') {
    res.writeHead(204);
    return res.end();
  }
  if (BLOCKED_STATIC.test(pathname)) {
    res.writeHead(404, SEC_HEADERS);
    return res.end('Not found');
  }
  if (pathname === '/tech/') {
    res.writeHead(302, { Location: '/tech', 'Cache-Control': 'no-store', ...SEC_HEADERS });
    return res.end();
  }
  const cleanSpaPath = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  const serveIndex = pathname === '/' || pathname === '/tech' || isSpaRoute(cleanSpaPath);
  const file = path.resolve(root, '.' + (serveIndex ? '/index.html' : pathname));
  if (!file.startsWith(root + path.sep)) {
    res.writeHead(403);
    return res.end();
  }
  let body;
  try {
    body = await fs.readFile(file);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EISDIR' || error.code === 'ENOTDIR') {
      res.writeHead(404);
      return res.end('Not found');
    }
    throw error;
  }
  // The page's own files are kept by the browser, which asks each time whether they changed, by a tag of their
  // content (plan 069): when they did not, the answer is an empty 304. A gateway that compresses the answer marks the
  // tag as weak (W/), which counts the same.
  const tag = '"' + crypto.createHash('sha256').update(body).digest('base64url').slice(0, 32) + '"';
  const kept = {
    // The parts of the emoji font (plan 068) and the text font (plan 081) never change under their name: the browser
    // keeps them without asking.
    'Cache-Control': pathname.startsWith('/fonts/') && /\.(woff2|ttf)$/.test(pathname) ? 'public, max-age=31536000, immutable' : 'no-cache',
    ETag: tag,
    ...SEC_HEADERS,
    ...(path.extname(file) === '.html' ? { 'Content-Security-Policy': PAGE_CSP } : {}),
    ...(path.extname(file) === '.zip' ? { 'Content-Disposition': `attachment; filename="${path.basename(file)}"` } : {}),
  };
  if (String(req.headers['if-none-match'] || '').split(',').some(asked => asked.trim().replace(/^W\//, '') === tag)) {
    res.writeHead(304, kept);
    return res.end();
  }
  res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'text/plain; charset=utf-8', ...kept });
  res.end(req.method === 'HEAD' ? undefined : body);
}

const isSiteRoute = pathname => pathname.startsWith('/api/site/') || pathname.startsWith('/api/auth/') || pathname === '/api/data' || pathname.startsWith('/tech/api/');

const server = http.createServer(async (req, res) => {
  try {
    if (EXPOSE_BUILD) res.setHeader('X-WA-Build', APP_BUILD);
    // An address that this server and a gateway in front of it could read differently is refused, so that a
    // request is answered as the route it was passed for: a backslash (a slash here, none there), a slash or a
    // backslash written as %2F or %5C, an empty part, or a part of dots. Nobody asks so in earnest.
    const raw = req.url.split('?')[0];
    if (/\\|%2f|%5c|\/\//i.test(raw) || raw.split('/').some(part => /^(\.|%2e){1,2}$/i.test(part))) return sendJson(res, 400, { error: 'invalid-request' });
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch {
      return sendJson(res, 400, { error: 'invalid-request' });
    }
    if (pathname === '/health' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, service: 'wa-scrm', site: site ? site.siteId : 'preview', time: new Date().toISOString() });
    }
    if (EXPOSE_BUILD && (pathname === '/api/site/build-stream' || pathname === '/tech/api/site/build-stream')) {
      return handleBuildStream(req, res);
    }
    if (named && (pathname === named + '/api/data' || pathname.startsWith(named + '/api/wa/'))) pathname = pathname.slice(named.length);
    if (named && pathname.startsWith(named + '/api/mobile/')) pathname = pathname.slice(named.length);
    if (mobileApi && mobileApi.isMobileRoute(pathname)) {
      await mobileApi.handle(req, res, pathname);
    } else if (crmHub && crmHub.isHubRoute(pathname)) {
      await crmHub.handle(req, res, pathname);
      if (v3Gov && req.method !== 'GET' && req.method !== 'HEAD' && res.statusCode < 400) {
        v3Gov.notifyCrmChange?.('crm_http_mutation');
      }
    } else if (v3Gov && v3Gov.isV3Route(pathname)) {
      await v3Gov.handle(req, res, pathname);
    } else if (isSiteRoute(pathname)) {
      if (site) await site.handle(req, res, pathname);
      else if (pathname === '/api/site/status' || pathname === '/tech/api/site/status') sendJson(res, 200, { enabled: false });
      else sendJson(res, 503, { error: 'not-enabled' });
    } else if (pathname.startsWith('/api/ai/')) {
      if (site && !site.allows(req)) {
        req.resume();
        sendJson(res, 401, { error: 'not-signed-in' });
      } else await aiRelay.handle(req, res, pathname);
    } else if (pathname.startsWith('/api/wa/')) {
      if (waLink) await waLink.handle(req, res, pathname);
      else if (pathname === '/api/wa/status') sendJson(res, 200, { configured: false, reason: 'not-enabled' });
      else sendJson(res, 503, { error: 'not-enabled' });
    } else await serveFile(req, res, pathname);
  } catch (error) {
    console.error('server error:', error?.code || error?.message || error);
    if (!res.headersSent) {
      if ((req.url || '').startsWith('/api/') || (req.url || '').startsWith('/tech/api/') || /^\/site\/[^/]+\/api\//.test(req.url || '')) return sendJson(res, 500, { error: 'internal' });
      res.writeHead(500);
    }
    res.end('Internal server error');
  }
});

server.on('upgrade', (req, socket) => {
  if (crmHub) crmHub.handleUpgrade(req, socket);
  else {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
  }
});

// The address the server listens on: this machine only, unless WA_SCRM_LISTEN names another one. In a container
// that is 0.0.0.0, and the container's network decides who reaches it.
server.listen(port, process.env.WA_SCRM_LISTEN || '127.0.0.1', () => {
  console.log('PREVIEW_URL=http://127.0.0.1:' + server.address().port);
});
let closing = false;
let closed = false;
function closeResources() {
  if (closed) return;
  closed = true;
  try { mobileApi?.close?.(); } catch {}
  try { apnsPush?.close?.(); } catch {}
  try { v3Gov?.close?.(); } catch {}
  try { crmHub?.close?.(); } catch {}
  try { egressRelay?.close?.(); } catch {}
  try { waLink?.close?.(); } catch {}
  try { site?.close?.(); } catch {}
  try { aiRelay.close?.(); } catch {}
}
function shutdown() {
  if (closing) return;
  closing = true;
  // Notify connected web browsers immediately before restart so they reconnect and pick up the new APP_BUILD in seconds.
  for (const client of [...buildStreamClients]) {
    try { client.notifyRestart(); } catch {}
  }
  // Release parked /api/wa/events long-poll waiters and mobile SSE streams immediately while letting in-flight sends/saves finish up to 7.5s.
  try { mobileApi?.close?.(); } catch {}
  try { waLink?.drain?.(); } catch {}
  const drain = setTimeout(() => { server.closeAllConnections?.(); }, 7500);
  drain.unref();
  const force = setTimeout(() => { closeResources(); process.exit(0); }, 9000);
  force.unref();
  server.close(() => {
    clearTimeout(drain);
    clearTimeout(force);
    closeResources();
    process.exit(0);
  });
  server.closeIdleConnections?.();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
