// Unified HTML5 History API SPA Router for WA Desk SCRM.
// Single source of truth for Login (/login), Agent (/dashboard, /inbox/:id, /customers/:id, /followups/:tab, ...),
// Supervisor/Admin (/master/:tab, /master/sites/:siteId, /master/sites/:siteId/chat/:customerId),
// and Tech Ops (/tech/:tab), with role guards, mobile back-stack support, and legacy #hash/?tab= migration.
(() => {
  'use strict';

  const REDIRECT_KEY = 'wa_router_redirect_v1';
  const AGENT_VIEWS = new Set([
    'dashboard', 'inbox', 'numbers', 'customers', 'followups',
    'chat-records', 'tags', 'tag-stats', 'materials', 'prices',
    'ai', 'team', 'members', 'pool', 'orders',
  ]);
  const FOLLOWUP_TABS = new Set(['todo', 'closed', 'history']);
  const MASTER_TABS = new Set(['overview', 'directory', 'shared', 'materials', 'admin', 'v2']);
  const TECH_TABS = new Set(['ai', 'usage', 'ops', 'jumps', 'system', 'v2']);
  const V2_TABS = new Set(['dashboard', 'inbox', 'pool', 'followups', 'orders', 'prices', 'customers', 'notifications']);

  let navSeq = 0;
  let activeScope = null;
  const listeners = new Set();

  function safeDecode(part) {
    try { return decodeURIComponent(part); } catch { return part; }
  }

  function cleanPathname(pathname) {
    let p = String(pathname || '/').trim();
    if (!p.startsWith('/')) p = '/' + p;
    p = p.replace(/\/{2,}/g, '/');
    if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
    return p;
  }

  function parseQuery(search) {
    const out = {};
    const params = new URLSearchParams(search || '');
    for (const [k, v] of params.entries()) out[k] = v;
    return out;
  }

  function splitUrl(input) {
    if (!input) {
      return {
        pathname: cleanPathname(location.pathname),
        search: location.search || '',
        hash: location.hash || '',
      };
    }
    try {
      const u = new URL(input, location.origin);
      return {
        pathname: cleanPathname(u.pathname),
        search: u.search || '',
        hash: u.hash || '',
      };
    } catch {
      return { pathname: '/', search: '', hash: '' };
    }
  }

  function match(input) {
    const { pathname, search, hash } = splitUrl(input);
    const query = parseQuery(search);
    const segs = pathname === '/' ? [] : pathname.slice(1).split('/').map(safeDecode);
    const base = { path: pathname, search, hash, query, params: {} };

    if (segs.length === 0) {
      return { ...base, name: 'root', scope: 'root' };
    }
    if (segs[0] === 'login' && segs.length === 1) {
      return { ...base, name: 'auth.login', scope: 'auth' };
    }
    if (segs[0] === 'new-customer' && segs.length === 1) {
      return { ...base, name: 'agent.new-customer', scope: 'agent', view: 'inbox' };
    }

    // V2 Unified Agent Workspace routes (/v2, /v2/:tab, /v2/inbox/:cuid, /v2/customers/:cuid)
    if (segs[0] === 'v2') {
      if (segs.length === 1) {
        return { ...base, name: 'v2.tab', scope: 'v2', params: { tab: 'inbox' }, canonical: '/v2/inbox' };
      }
      if (segs.length === 2 && V2_TABS.has(segs[1])) {
        return { ...base, name: 'v2.tab', scope: 'v2', params: { tab: segs[1] } };
      }
      if (segs.length === 3 && (segs[1] === 'inbox' || segs[1] === 'customers') && segs[2]) {
        return { ...base, name: 'v2.' + segs[1], scope: 'v2', params: { tab: segs[1], cuid: segs[2] } };
      }
      return { ...base, name: 'v2.tab', scope: 'v2', params: { tab: 'inbox' }, canonical: '/v2/inbox' };
    }

    // Tech Ops routes (/tech, /tech/:tab)
    if (segs[0] === 'tech') {
      if (segs.length === 1) {
        return { ...base, name: 'tech.tab', scope: 'tech', params: { tab: 'ai' }, canonical: '/tech/ai' };
      }
      if (segs.length === 2 && TECH_TABS.has(segs[1])) {
        return { ...base, name: 'tech.tab', scope: 'tech', params: { tab: segs[1] } };
      }
      return { ...base, name: 'tech.tab', scope: 'tech', params: { tab: 'ai' }, canonical: '/tech/ai' };
    }

    // Supervisor / Admin routes (/master, /master/:tab, /master/sites/:siteId, /master/sites/:siteId/chat/:customerId)
    if (segs[0] === 'master') {
      if (segs.length === 1) {
        return { ...base, name: 'master.tab', scope: 'master', params: { tab: 'overview' }, canonical: '/master/overview' };
      }
      if (segs.length === 2 && MASTER_TABS.has(segs[1])) {
        return { ...base, name: 'master.tab', scope: 'master', params: { tab: segs[1] } };
      }
      if (segs[1] === 'sites' && segs[2]) {
        const siteId = segs[2];
        if (segs.length === 3) {
          return { ...base, name: 'master.site', scope: 'master', params: { siteId } };
        }
        if (segs.length === 5 && segs[3] === 'chat' && segs[4]) {
          return { ...base, name: 'master.chat', scope: 'master', params: { siteId, customerId: segs[4] } };
        }
      }
      return { ...base, name: 'master.tab', scope: 'master', params: { tab: 'overview' }, canonical: '/master/overview' };
    }

    // Agent routes
    if (segs[0] === 'inbox') {
      if (segs.length === 1) {
        return { ...base, name: 'agent.inbox', scope: 'agent', view: 'inbox' };
      }
      if (segs.length === 2 && segs[1]) {
        return { ...base, name: 'agent.chat', scope: 'agent', view: 'inbox', params: { customerId: segs[1] } };
      }
    }
    if (segs[0] === 'customers') {
      if (segs.length === 1) {
        return { ...base, name: 'agent.customers', scope: 'agent', view: 'customers' };
      }
      if (segs.length === 2 && segs[1]) {
        return { ...base, name: 'agent.customer', scope: 'agent', view: 'customers', params: { customerId: segs[1] } };
      }
    }
    if (segs[0] === 'followups') {
      if (segs.length === 1) {
        return { ...base, name: 'agent.followups', scope: 'agent', view: 'followups', params: { tab: 'todo' } };
      }
      if (segs.length === 2 && FOLLOWUP_TABS.has(segs[1])) {
        return { ...base, name: 'agent.followups', scope: 'agent', view: 'followups', params: { tab: segs[1] } };
      }
    }
    if (segs.length === 1 && AGENT_VIEWS.has(segs[0])) {
      return { ...base, name: 'agent.' + segs[0], scope: 'agent', view: segs[0] };
    }

    return { ...base, name: 'unknown', scope: 'unknown' };
  }

  function build(name, params = {}, query = null) {
    let path = '/dashboard';
    if (name === 'auth.login') path = '/login';
    else if (name === 'agent.inbox') path = '/inbox';
    else if (name === 'agent.chat') path = params.customerId ? `/inbox/${encodeURIComponent(params.customerId)}` : '/inbox';
    else if (name === 'agent.customers') path = '/customers';
    else if (name === 'agent.customer') path = params.customerId ? `/customers/${encodeURIComponent(params.customerId)}` : '/customers';
    else if (name === 'agent.followups') {
      const t = FOLLOWUP_TABS.has(params.tab) ? params.tab : 'todo';
      path = t === 'todo' ? '/followups' : `/followups/${t}`;
    } else if (name === 'agent.new-customer') path = '/new-customer';
    else if (name.startsWith('agent.')) {
      const v = name.slice('agent.'.length);
      path = AGENT_VIEWS.has(v) ? '/' + v : '/dashboard';
    } else if (name === 'master.tab') {
      const t = MASTER_TABS.has(params.tab) ? params.tab : 'overview';
      path = `/master/${t}`;
    } else if (name === 'master.site') {
      path = params.siteId ? `/master/sites/${encodeURIComponent(params.siteId)}` : '/master/overview';
    } else if (name === 'master.chat') {
      path = params.siteId && params.customerId
        ? `/master/sites/${encodeURIComponent(params.siteId)}/chat/${encodeURIComponent(params.customerId)}`
        : (params.siteId ? `/master/sites/${encodeURIComponent(params.siteId)}` : '/master/overview');
    } else if (name === 'tech.tab') {
      const t = TECH_TABS.has(params.tab) ? params.tab : 'ai';
      path = `/tech/${t}`;
    } else if (name === 'v2.tab') {
      const t = V2_TABS.has(params.tab) ? params.tab : 'inbox';
      path = `/v2/${t}`;
    } else if (name === 'v2.inbox') {
      path = params.cuid ? `/v2/inbox/${encodeURIComponent(params.cuid)}` : '/v2/inbox';
    } else if (name === 'v2.customers') {
      path = params.cuid ? `/v2/customers/${encodeURIComponent(params.cuid)}` : '/v2/customers';
    }

    if (query && typeof query === 'object') {
      const sp = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
      }
      const qs = sp.toString();
      if (qs) path += '?' + qs;
    }
    return path;
  }

  function pathForAgentView(view, opts = {}) {
    const v = AGENT_VIEWS.has(view) ? view : 'dashboard';
    if (v === 'inbox' && opts.customerId) return build('agent.chat', { customerId: opts.customerId }, opts.query);
    if (v === 'customers' && opts.customerId) return build('agent.customer', { customerId: opts.customerId }, opts.query);
    if (v === 'followups' && opts.tab) return build('agent.followups', { tab: opts.tab }, opts.query);
    return build('agent.' + v, {}, opts.query);
  }

  // Convert legacy #hash or ?tab= URLs into clean History API paths before booting.
  function normalizeLegacy() {
    const pathname = cleanPathname(location.pathname);
    const search = location.search || '';
    const hash = location.hash || '';

    // Storefront deep-link via legacy hash: /#new-customer?phone=... -> /new-customer?phone=...
    if (/^#new-customer\?/i.test(hash)) {
      const qs = hash.slice('#new-customer?'.length);
      const next = '/new-customer' + (qs ? '?' + qs : '');
      try { history.replaceState(nextState(next, 0), '', next); } catch {}
      return match(next);
    }

    // Storefront deep-link via root query: /?phone=... -> /new-customer?phone=...
    if (pathname === '/' && search) {
      const sp = new URLSearchParams(search);
      if (sp.get('phone') || sp.get('action') === 'new-customer') {
        const next = '/new-customer' + search;
        try { history.replaceState(nextState(next, 0), '', next); } catch {}
        return match(next);
      }
      const tab = sp.get('tab');
      if (tab === 'numbers' || tab === 'chat') {
        sp.delete('tab');
        const rest = sp.toString();
        const next = (tab === 'numbers' ? '/numbers' : '/inbox') + (rest ? '?' + rest : '');
        try { history.replaceState(nextState(next, 0), '', next); } catch {}
        return match(next);
      }
    }

    // Legacy hash views: /#inbox, /#dashboard, /#customers, /#login
    if (pathname === '/' && hash && hash.length > 1 && hash !== '#view') {
      const slug = hash.slice(1).split('?')[0].trim();
      if (slug === 'login') {
        try { history.replaceState(nextState('/login', 0), '', '/login'); } catch {}
        return match('/login');
      }
      if (AGENT_VIEWS.has(slug)) {
        const next = '/' + slug + search;
        try { history.replaceState(nextState(next, 0), '', next); } catch {}
        return match(next);
      }
    }

    // Strip meaningless leftover hashes (e.g. stale #inbox on /master/overview or /tech/ai)
    if (hash && hash !== '#view' && !/^#new-customer\?/i.test(hash)) {
      const clean = pathname + search;
      try { history.replaceState(nextState(clean, currentIdx()), '', clean); } catch {}
    }

    return match();
  }

  function currentIdx() {
    const idx = history.state && typeof history.state.waIdx === 'number' ? history.state.waIdx : 0;
    return idx;
  }

  function nextState(url, idx) {
    return { waRoute: url, waIdx: idx, waSeq: ++navSeq };
  }

  function fullCurrentUrl() {
    return cleanPathname(location.pathname) + (location.search || '');
  }

  function notify(source) {
    const route = match();
    for (const fn of [...listeners]) {
      try { fn(route, { source, scope: activeScope }); } catch {}
    }
    return route;
  }

  function commit(mode, targetUrl, { silent = false } = {}) {
    const { pathname, search } = splitUrl(targetUrl);
    const normalized = pathname + search;
    const same = normalized === fullCurrentUrl() && !location.hash;
    const idx = mode === 'push' ? currentIdx() + 1 : currentIdx();
    if (!same) {
      try {
        history[mode === 'push' ? 'pushState' : 'replaceState'](nextState(normalized, idx), '', normalized);
      } catch {}
    } else if (!history.state || typeof history.state.waIdx !== 'number') {
      try { history.replaceState(nextState(normalized, idx), '', normalized); } catch {}
    }
    return silent ? match() : notify(mode);
  }

  function push(targetUrl, opts = {}) {
    return commit('push', targetUrl, opts);
  }

  function replace(targetUrl, opts = {}) {
    return commit('replace', targetUrl, opts);
  }

  // Smart back: pop real browser history if we navigated here in-app; otherwise safely replace to fallback.
  function back(fallbackUrl = '/dashboard') {
    if (currentIdx() > 0) {
      history.back();
      return;
    }
    replace(fallbackUrl);
  }

  function defaultPathForRole(role, { techEndpoint = false } = {}) {
    if (techEndpoint || role === 'tech') return '/tech/ai';
    if (role === 'supervisor' || role === 'admin') return '/master/overview';
    return '/dashboard';
  }

  function isAllowedForRole(route, role, { techEndpoint = false } = {}) {
    if (!route || route.scope === 'unknown' || route.scope === 'auth' || route.scope === 'root') return false;
    if (techEndpoint) return route.scope === 'tech';
    if (role === 'tech') return route.scope === 'tech';
    if (role === 'agent') return route.scope === 'agent' || route.scope === 'v2';
    if (role === 'supervisor') return route.scope === 'master' || route.scope === 'v2';
    if (role === 'admin') return route.scope === 'master' || route.scope === 'tech' || route.scope === 'v2';
    return false;
  }

  function isSafeInternalPath(url) {
    if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//')) return false;
    if (url.startsWith('/api/') || url.startsWith('/site/') || url.startsWith('/tech/api/')) return false;
    const r = match(url);
    return r.scope !== 'unknown' && r.scope !== 'auth' && r.scope !== 'root';
  }

  function saveRedirect(url) {
    const candidate = url || fullCurrentUrl();
    if (!isSafeInternalPath(candidate)) return;
    try { sessionStorage.setItem(REDIRECT_KEY, candidate); } catch {}
  }

  function peekRedirect() {
    try {
      const v = sessionStorage.getItem(REDIRECT_KEY);
      return isSafeInternalPath(v) ? v : '';
    } catch { return ''; }
  }

  function consumeRedirect(role, opts = {}) {
    const saved = peekRedirect();
    try { sessionStorage.removeItem(REDIRECT_KEY); } catch {}
    if (saved) {
      const parsed = match(saved);
      if (isAllowedForRole(parsed, role, opts)) {
        return parsed.canonical ? parsed.canonical + parsed.search : parsed.path + parsed.search;
      }
    }
    return '';
  }

  function resolveLanding(role, opts = {}) {
    const fromRedirect = consumeRedirect(role, opts);
    if (fromRedirect) return fromRedirect;
    const cur = match();
    if (isAllowedForRole(cur, role, opts)) {
      return cur.canonical ? cur.canonical + cur.search : cur.path + cur.search;
    }
    return defaultPathForRole(role, opts);
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function setScope(scope) {
    activeScope = scope || null;
  }

  // Ensure initial history entry has a valid waIdx=0 marker so back() knows app entry boundary.
  if (!history.state || typeof history.state.waIdx !== 'number') {
    try {
      history.replaceState(nextState(fullCurrentUrl(), 0), '', fullCurrentUrl() + (location.hash || ''));
    } catch {}
  }

  window.addEventListener('popstate', () => {
    notify('pop');
  });

  window.addEventListener('hashchange', () => {
    const h = location.hash || '';
    if (/^#new-customer\?/i.test(h)) {
      const qs = h.slice('#new-customer?'.length);
      const next = '/new-customer' + (qs ? '?' + qs : '');
      try { history.replaceState(nextState(next, currentIdx()), '', next); } catch {}
      notify('deeplink');
      return;
    }
    if (cleanPathname(location.pathname) === '/' && h.length > 1 && h !== '#view') {
      const slug = h.slice(1).split('?')[0].trim();
      if (AGENT_VIEWS.has(slug)) {
        replace('/' + slug);
      }
    }
  });

  window.WA_ROUTER = {
    AGENT_VIEWS,
    FOLLOWUP_TABS,
    MASTER_TABS,
    TECH_TABS,
    V2_TABS,
    match,
    current: () => match(),
    build,
    pathForAgentView,
    normalizeLegacy,
    push,
    replace,
    back,
    subscribe,
    setScope,
    defaultPathForRole,
    isAllowedForRole,
    saveRedirect,
    peekRedirect,
    consumeRedirect,
    resolveLanding,
  };
})();
