const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const aiRelay = require('./ai-relay.cjs');

const workspace = path.resolve(__dirname, '../..');
const root = path.join(workspace, 'outputs/wa-replica-prototype');
const port = Number(process.argv[2] || 56141);
// With WA_SCRM_DATA_DIR set, the server keeps the accounts and the data of one sub-site (site-api.cjs; needs
// Node 22.13 or newer), the AI relay answers signed-in users only, and the sub-site can be linked to its own
// OpenWA (openwa-link.cjs; settings file named by WA_SCRM_OPENWA_ENV). Without it, the server serves the page
// and the relay as before. With WA_SCRM_PROVISIONER_URL set as well — on the first server of a platform that
// makes its sub-sites itself (site-provisioner.cjs) — an employee's account is made together with a sub-site.
const site = process.env.WA_SCRM_DATA_DIR
  ? require('./site-api.cjs').create({ dir: process.env.WA_SCRM_DATA_DIR, siteId: process.env.WA_SCRM_SITE_ID || 'default', workspaces: require('./site-provisioner.cjs').clientFromEnv() })
  : null;
const crmV2 = site && (site.siteId === 'master' || site.siteId === 'default')
  ? require('./crm-v2-api.cjs').createCrmV2Api({ dir: process.env.WA_SCRM_DATA_DIR, site, workspaces: site.workspaces })
  : null;
const waLink = site ? require('./openwa-link.cjs').create({ dir: process.env.WA_SCRM_DATA_DIR, siteId: site.siteId, site }) : null;
// A sub-site's server also answers under the sub-site's name, for its data and its WhatsApp link:
// /site/<id>/api/data and /site/<id>/api/wa/… are /api/data and /api/wa/… of the sub-site <id>. The supervisor
// page reads several sub-sites side by side this way, and a gateway in front of several servers passes such a
// request to the right one by its path. Everything else — signing in above all — has the plain address only, so
// that wrong attempts to sign in are counted by one server.
const named = site ? '/site/' + site.siteId : null;
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'same-origin',
};
const PAGE_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'self'";
const BLOCKED_STATIC = /^\/(.*\.md|design\.html|interaction-validation\.json)$/i;

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS });
  res.end(JSON.stringify(body));
}

const SPA_ROUTE_PATTERNS = [
  /^\/$/,
  /^\/login$/,
  /^\/new-customer$/,
  /^\/(?:dashboard|numbers|chat-records|tags|tag-stats|materials|prices|ai|team|members|pool|orders)$/,
  /^\/inbox(?:\/[^/]+)?$/,
  /^\/customers(?:\/[^/]+)?$/,
  /^\/followups(?:\/(?:todo|closed|history))?$/,
  /^\/master(?:\/(?:overview|directory|shared|materials|admin|v2))?$/,
  /^\/master\/sites\/[a-z0-9][a-z0-9-]*(?:\/chat\/[^/]+)?$/,
  /^\/tech(?:\/(?:ai|usage|ops|jumps|system|v2))?$/,
  /^\/v2(?:\/(?:dashboard|inbox|pool|followups|orders|prices|customers|notifications)(?:\/[^/]+)?)?$/,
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
  };
  if (String(req.headers['if-none-match'] || '').split(',').some(asked => asked.trim().replace(/^W\//, '') === tag)) {
    res.writeHead(304, kept);
    return res.end();
  }
  res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'text/plain; charset=utf-8', ...kept });
  res.end(req.method === 'HEAD' ? undefined : body);
}

const isV2Route = pathname => pathname.startsWith('/api/v2/') || pathname.startsWith('/tech/api/v2/') || pathname === '/api/hub/events';
const isSiteRoute = pathname => pathname.startsWith('/api/site/') || pathname.startsWith('/api/auth/') || pathname === '/api/data' || pathname.startsWith('/tech/api/');

const server = http.createServer(async (req, res) => {
  try {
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
    if (named && (pathname === named + '/api/data' || pathname.startsWith(named + '/api/wa/'))) pathname = pathname.slice(named.length);
    const siteCompatMatch = crmV2?.pureV2 ? pathname.match(/^\/site\/([a-z0-9][a-z0-9-]*)\/api\/(data|wa\/.*)$/) : null;
    if (siteCompatMatch) {
      await crmV2.handleSiteCompat(req, res, siteCompatMatch[1], '/' + siteCompatMatch[2]);
    } else if (crmV2?.pureV2 && crmV2.isPureV2SiteRoute(pathname, req.method)) {
      await crmV2.handlePureV2SiteRoute(req, res, pathname);
    } else if (crmV2?.pureV2 && (pathname === '/api/data' || pathname.startsWith('/api/wa/'))) {
      await crmV2.handle(req, res, '/api/v2/compat' + pathname.slice('/api'.length));
    } else if (isV2Route(pathname)) {
      if (crmV2) await crmV2.handle(req, res, pathname);
      else sendJson(res, 503, { error: 'v2-not-enabled' });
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
  try { waLink?.close?.(); } catch {}
  try { crmV2?.close?.(); } catch {}
  try { site?.close?.(); } catch {}
  try { aiRelay.close?.(); } catch {}
}
function shutdown() {
  if (closing) return;
  closing = true;
  // Release parked /api/wa/events and /api/v2/events long-poll waiters immediately while letting in-flight sends/saves finish up to 7.5s.
  try { waLink?.drain?.(); } catch {}
  try { crmV2?.drain?.(); } catch {}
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
