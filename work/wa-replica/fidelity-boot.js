// Start-up of the page. It asks the server who is signed in, shows the sign-in screen when nobody is, loads
// the sub-site's data, and only then starts the app (window.WA_START, defined by app.js). It also keeps the
// data saved on the server: after every change the app calls WA_SITE.save(data) and the changed parts are sent.
(() => {
  'use strict';
  const $ = selector => document.querySelector(selector);
  // Fields that are maps by customer id, and ID-keyed arrays (customers, chatArchives); each entry is saved on its own.
  const SPLIT = ['messages', 'activities'];
  const SPLIT_LIST = ['customers', 'chatArchives'];
  const PART_ID = /^[A-Za-z0-9_.-]{1,80}$/;
  const SAVE_DELAY = 400;
  // One save request carries at most this many UTF-8 bytes (one value that is larger goes alone); a larger change
  // goes in several requests, one after another. Keepalive saves stay under the browser's 64 KB cap.
  const SAVE_PART = 256 * 1024;
  const SAVE_KEEPALIVE_MAX = 60 * 1024;
  const utf8Bytes = text => new TextEncoder().encode(text).length;
  const nextSaveId = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : 's_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 12));
  // A save that has had no answer after this long is given up and tried again (plan 067): a request that never
  // ends must not hold back every later save.
  const SAVE_TIMEOUT = 30000;
  const screen = { title: $('#subsite-login-title'), notice: $('#site-notice'), signIn: $('#site-sign-in'), password: $('#site-password'), leave: $('#site-leave') };
  const TECH_ENDPOINT = location.pathname === '/tech' || location.pathname.startsWith('/tech/');
  const apiPrefix = TECH_ENDPOINT ? '/tech' : '';
  if (TECH_ENDPOINT && screen.signIn) {
    const userField = screen.signIn.elements.username?.closest('.field');
    if (userField) userField.hidden = true;
    const passInput = screen.signIn.elements.password;
    const passLabel = passInput?.closest('.field');
    if (passLabel && passLabel.firstChild?.nodeType === 3) passLabel.firstChild.nodeValue = '运维密码';
    if (passInput) passInput.placeholder = '请输入 Tech 运维密码';
    const submitBtn = screen.signIn.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.textContent = '进入运维中心';
  }

  const BUILD_TAG_RE = /^[a-f0-9]{8,32}$/i;
  const BUILD_CHECK_MS = 90000;
  const BUILD_FORCE_COUNTDOWN_SEC = 15;
  const BUILD_SNOOZE_ONCE_MS = 60 * 1000;
  const BUILD_IDLE_MS = 60 * 1000;
  const BUILD_LOOP_GUARD_MS = 60 * 1000;
  const BUILD_RELOAD_GUARD_KEY = 'wa_scrm_auto_reload_guard';
  let clientBuild = '';
  let pendingBuild = '';
  let buildSnoozedUntil = 0;
  let buildSnoozeUsed = false;
  let buildCheckAt = 0;
  let buildChecking = false;
  let buildReloading = false;
  let buildCountdownLeft = 0;
  let buildCountdownTimer = null;
  let buildSnoozeWakeTimer = null;
  let buildStream = null;
  let buildStreamRetryTimer = null;
  let buildStreamAttempts = 0;
  let lastUserActiveAt = Date.now();
  let lastActivitySampleAt = 0;

  const markUserActive = () => {
    const now = Date.now();
    if (now - lastActivitySampleAt < 1000) return;
    lastActivitySampleAt = now;
    lastUserActiveAt = now;
  };
  for (const evName of ['pointerdown', 'keydown', 'input', 'wheel']) {
    window.addEventListener(evName, markUserActive, { passive: true, capture: true });
  }

  function isUserActivelyEditing() {
    if (document.querySelector('dialog[open]')) return true;
    const el = document.activeElement;
    if (!el || el === document.body || el === document.documentElement) return false;
    if (el.isContentEditable) return String(el.textContent || '').trim().length > 0;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') {
      const t = String(el.type || 'text').toLowerCase();
      return !['button', 'submit', 'reset', 'checkbox', 'radio', 'file'].includes(t);
    }
    return false;
  }

  function isEmptyLoginScreen() {
    const login = $('#subsite-login');
    if (!login || login.hidden) return false;
    const u = String(screen.signIn?.elements?.username?.value || '').trim();
    const p = String(screen.signIn?.elements?.password?.value || '').trim();
    return !u && !p;
  }

  function canAutoReloadForBuild(targetBuild) {
    if (!targetBuild) return false;
    try {
      const raw = sessionStorage.getItem(BUILD_RELOAD_GUARD_KEY);
      if (!raw) return true;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.build === targetBuild && Date.now() - Number(parsed.ts || 0) < BUILD_LOOP_GUARD_MS) {
        return false;
      }
    } catch {}
    return true;
  }

  function recordAutoReloadGuard(targetBuild) {
    try {
      sessionStorage.setItem(BUILD_RELOAD_GUARD_KEY, JSON.stringify({ build: targetBuild, ts: Date.now() }));
    } catch {}
  }

  function stopBuildTimers() {
    if (buildCountdownTimer) { clearInterval(buildCountdownTimer); buildCountdownTimer = null; }
    if (buildSnoozeWakeTimer) { clearTimeout(buildSnoozeWakeTimer); buildSnoozeWakeTimer = null; }
  }

  async function triggerForceReload(targetBuild = pendingBuild, { manual = false } = {}) {
    if (buildReloading) return;
    buildReloading = true;
    stopBuildTimers();
    if (!manual && targetBuild) recordAutoReloadGuard(targetBuild);
    const bar = $('#wa-update-banner');
    if (bar && !bar.hidden) {
      const reloadBtn = bar.querySelector('[data-wa-update-reload]');
      const laterBtn = bar.querySelector('[data-wa-update-later]');
      const text = bar.querySelector('.wa-update-banner-text');
      if (reloadBtn) { reloadBtn.disabled = true; reloadBtn.textContent = '正在保存…'; }
      if (laterBtn) laterBtn.hidden = true;
      if (text) text.textContent = '正在安全保存并更新至新版本…';
    }
    try {
      if (typeof window.WA_SITE?.flushNow === 'function') {
        await Promise.race([window.WA_SITE.flushNow(), new Promise(r => setTimeout(r, 3000))]);
      }
    } catch {}
    location.reload();
  }

  function ensureUpdateBanner() {
    let bar = $('#wa-update-banner');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'wa-update-banner';
      bar.className = 'wa-update-banner';
      bar.setAttribute('role', 'status');
      bar.setAttribute('aria-live', 'polite');
      const text = document.createElement('span');
      text.className = 'wa-update-banner-text';
      const reloadBtn = document.createElement('button');
      reloadBtn.type = 'button';
      reloadBtn.className = 'wa-update-banner-btn is-primary';
      reloadBtn.setAttribute('data-wa-update-reload', '1');
      reloadBtn.textContent = '立即刷新';
      reloadBtn.addEventListener('click', () => { triggerForceReload(pendingBuild, { manual: true }); });
      const laterBtn = document.createElement('button');
      laterBtn.type = 'button';
      laterBtn.className = 'wa-update-banner-btn';
      laterBtn.setAttribute('data-wa-update-later', '1');
      laterBtn.textContent = '稍等 1 分钟';
      laterBtn.addEventListener('click', () => {
        if (buildSnoozeUsed || buildReloading) return;
        buildSnoozeUsed = true;
        buildSnoozedUntil = Date.now() + BUILD_SNOOZE_ONCE_MS;
        stopBuildTimers();
        bar.hidden = true;
        buildSnoozeWakeTimer = setTimeout(() => {
          buildSnoozeWakeTimer = null;
          if (!pendingBuild || buildReloading) return;
          handlePendingBuildUpdate();
        }, BUILD_SNOOZE_ONCE_MS);
      });
      bar.append(text, reloadBtn, laterBtn);
      document.body.appendChild(bar);
    }
    return bar;
  }

  function renderUpdateBannerState({ manualOnly = false } = {}) {
    const bar = ensureUpdateBanner();
    const text = bar.querySelector('.wa-update-banner-text');
    const laterBtn = bar.querySelector('[data-wa-update-later]');
    const reloadBtn = bar.querySelector('[data-wa-update-reload]');
    if (manualOnly) {
      bar.classList.add('is-urgent');
      if (text) text.textContent = '系统已发布新版本，请点击立即刷新（如仍未更新请按 Ctrl+F5）';
      if (laterBtn) laterBtn.hidden = true;
      if (reloadBtn) { reloadBtn.disabled = false; reloadBtn.textContent = '立即刷新'; }
      bar.hidden = false;
      return;
    }
    const sec = Math.max(1, buildCountdownLeft);
    bar.classList.toggle('is-urgent', buildSnoozeUsed || sec <= 5);
    if (text) {
      text.replaceChildren(
        document.createTextNode('系统已发布新版本，'),
        Object.assign(document.createElement('span'), { className: 'wa-update-banner-count', textContent: String(sec) }),
        document.createTextNode(buildSnoozeUsed ? ' 秒后强制刷新' : ' 秒后自动保存并刷新'),
      );
    }
    if (laterBtn) laterBtn.hidden = buildSnoozeUsed;
    if (reloadBtn && !buildReloading) { reloadBtn.disabled = false; reloadBtn.textContent = '立即刷新'; }
    bar.hidden = false;
  }

  function showUpdateBanner() {
    if (!pendingBuild || buildReloading) return;
    if (Date.now() < buildSnoozedUntil) return;
    if (!canAutoReloadForBuild(pendingBuild)) {
      stopBuildTimers();
      renderUpdateBannerState({ manualOnly: true });
      return;
    }
    if (buildCountdownTimer) {
      renderUpdateBannerState({ manualOnly: false });
      return;
    }
    buildCountdownLeft = BUILD_FORCE_COUNTDOWN_SEC;
    renderUpdateBannerState({ manualOnly: false });
    buildCountdownTimer = setInterval(() => {
      if (buildReloading) { stopBuildTimers(); return; }
      if (document.hidden) {
        triggerForceReload(pendingBuild);
        return;
      }
      buildCountdownLeft -= 1;
      if (buildCountdownLeft <= 0) {
        triggerForceReload(pendingBuild);
        return;
      }
      renderUpdateBannerState({ manualOnly: false });
    }, 1000);
  }

  function handlePendingBuildUpdate() {
    if (!pendingBuild || buildReloading) return;
    if (!canAutoReloadForBuild(pendingBuild)) {
      stopBuildTimers();
      renderUpdateBannerState({ manualOnly: true });
      return;
    }
    if (document.hidden || isEmptyLoginScreen()) {
      triggerForceReload(pendingBuild);
      return;
    }
    const idleFor = Date.now() - lastUserActiveAt;
    if (idleFor >= BUILD_IDLE_MS && !isUserActivelyEditing()) {
      triggerForceReload(pendingBuild);
      return;
    }
    if (Date.now() < buildSnoozedUntil) return;
    showUpdateBanner();
  }

  function observeBuild(raw) {
    const tag = typeof raw === 'string' ? raw.trim() : '';
    if (!BUILD_TAG_RE.test(tag)) return;
    if (!clientBuild) {
      clientBuild = tag;
      try {
        const prev = JSON.parse(sessionStorage.getItem(BUILD_RELOAD_GUARD_KEY) || 'null');
        if (prev && prev.build === tag) sessionStorage.removeItem(BUILD_RELOAD_GUARD_KEY);
      } catch {}
      return;
    }
    if (tag !== clientBuild) {
      if (tag !== pendingBuild) {
        pendingBuild = tag;
        buildSnoozeUsed = false;
        buildSnoozedUntil = 0;
        stopBuildTimers();
      }
      handlePendingBuildUpdate();
    }
  }

  const request = (path, { method = 'GET', body, keepalive = false, timeout = 0 } = {}) =>
    fetch(apiPrefix + path, { method, keepalive, ...(timeout ? { signal: AbortSignal.timeout(timeout) } : {}), headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
      .then(async response => {
        observeBuild(response.headers?.get?.('X-WA-Build'));
        return { status: response.status, body: await response.json().catch(() => ({})) };
      });

  async function checkServerBuild(force = false) {
    if (buildChecking || !clientBuild) return;
    const now = Date.now();
    if (!force && document.hidden) return;
    if (!force && buildCheckAt && now - buildCheckAt < 30000) return;
    buildChecking = true;
    buildCheckAt = now;
    try {
      await request('/api/site/status', { timeout: 10000 });
    } catch {}
    finally { buildChecking = false; }
  }

  function closeBuildStream() {
    if (buildStreamRetryTimer) { clearTimeout(buildStreamRetryTimer); buildStreamRetryTimer = null; }
    if (buildStream) {
      try { buildStream.close(); } catch {}
      buildStream = null;
    }
  }

  function scheduleBuildStreamReconnect(delayMs) {
    if (buildReloading || buildStreamRetryTimer) return;
    const wait = typeof delayMs === 'number'
      ? delayMs
      : Math.min(30000, Math.round(2500 * Math.pow(1.6, Math.min(buildStreamAttempts, 6))));
    buildStreamAttempts += 1;
    buildStreamRetryTimer = setTimeout(() => {
      buildStreamRetryTimer = null;
      connectBuildStream();
    }, wait);
  }

  function connectBuildStream() {
    if (buildReloading || typeof EventSource !== 'function' || buildStream) return;
    let es;
    try {
      es = new EventSource(apiPrefix + '/api/site/build-stream');
    } catch {
      scheduleBuildStreamReconnect(15000);
      return;
    }
    buildStream = es;
    es.addEventListener('build', ev => {
      buildStreamAttempts = 0;
      try {
        const msg = JSON.parse(String(ev.data || '{}'));
        if (msg && msg.build) observeBuild(msg.build);
      } catch {}
    });
    es.addEventListener('restarting', () => {
      closeBuildStream();
      buildStreamAttempts = 0;
      // Server announced an imminent upgrade restart: probe & reconnect quickly within ~2s.
      scheduleBuildStreamReconnect(2000);
      setTimeout(() => { if (!buildReloading) checkServerBuild(true); }, 2200);
    });
    es.onerror = () => {
      if (buildStream === es) {
        try { es.close(); } catch {}
        buildStream = null;
      }
      scheduleBuildStreamReconnect();
    };
  }

  connectBuildStream();
  window.addEventListener('pagehide', closeBuildStream);
  window.WA_BUILD = {
    current: () => clientBuild,
    pending: () => pendingBuild,
    snoozeUsed: () => buildSnoozeUsed,
    countdown: () => buildCountdownLeft,
    checkNow: () => checkServerBuild(true),
  };

  setInterval(() => {
    if (pendingBuild) handlePendingBuildUpdate();
    else if (!document.hidden) checkServerBuild(false);
  }, BUILD_CHECK_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      // Tab moved to background while a new build is pending -> safely flush & reload silently.
      if (pendingBuild && canAutoReloadForBuild(pendingBuild)) triggerForceReload(pendingBuild);
      return;
    }
    if (document.visibilityState !== 'visible') return;
    if (!buildStream) {
      buildStreamAttempts = 0;
      connectBuildStream();
    }
    if (pendingBuild) handlePendingBuildUpdate();
    else checkServerBuild(false);
  });

  function paintIcons(root) {
    for (const el of root.querySelectorAll('[data-icon]:empty')) {
      const nodes = window.WA_ICONS?.[el.dataset.icon];
      if (!nodes) continue;
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      for (const [name, value] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(name, value);
      for (const [tag, attributes] of nodes) {
        const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
        for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
        svg.append(node);
      }
      el.replaceChildren(svg);
    }
  }

  // Shows the screen before the app: a title, an optional notice, and one of the two forms or none.
  function show(title, notice = '', form = null, { leave = false } = {}) {
    if ($('#dialog')?.open) $('#dialog').close();
    $('#app-shell').hidden = true;
    $('.skip-link').hidden = true;
    $('#subsite-login').hidden = false;
    screen.title.textContent = title;
    screen.notice.textContent = notice;
    screen.notice.hidden = !notice;
    screen.signIn.hidden = form !== 'signIn';
    screen.password.hidden = form !== 'password';
    screen.leave.hidden = !leave;
    const ssoWrap = $('#site-sso-wrap');
    if (ssoWrap && (form !== 'signIn' || TECH_ENDPOINT)) ssoWrap.hidden = true;
    for (const line of document.querySelectorAll('.fid-sign-in-error')) line.hidden = true;
    for (const input of document.querySelectorAll('#subsite-login input[type="password"]')) input.value = '';
    paintIcons($('#subsite-login'));
    const focusEl = form === 'signIn'
      ? (TECH_ENDPOINT ? screen.signIn.elements.password : screen.signIn.querySelector('input'))
      : form === 'password'
        ? screen.password.querySelector('input')
        : screen.title;
    focusEl?.focus();
  }
  function fail(form, text) {
    const line = form.querySelector('.fid-sign-in-error');
    line.textContent = text;
    line.hidden = false;
  }
  const busy = (form, on) => { form.querySelector('button[type="submit"]').disabled = on; };

  const DEEPLINK_CHANNEL = 'wa_scrm_deeplink_v1';
  function isDeepLinkLocation(loc = location) {
    const hash = String(loc.hash || '');
    if (/^#new-customer\?/i.test(hash)) return true;
    const pn = String(loc.pathname || '').replace(/\/+$/, '') || '/';
    if (pn === '/new-customer') return true;
    if (pn === '/' && loc.search) {
      try {
        const sp = new URLSearchParams(loc.search);
        if (sp.get('phone') || sp.get('action') === 'new-customer') return true;
      } catch {}
    }
    return false;
  }

  function tryHandoffDeepLinkToExistingTab() {
    if (TECH_ENDPOINT || typeof BroadcastChannel !== 'function' || !isDeepLinkLocation(location)) {
      return Promise.resolve(false);
    }
    return new Promise(resolve => {
      let bc = null;
      let done = false;
      const nonce = (globalThis.crypto?.randomUUID ? crypto.randomUUID() : `dl_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`);
      const finish = handedOff => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { bc?.close?.(); } catch {}
        resolve(handedOff);
      };
      const timer = setTimeout(() => finish(false), 180);
      try {
        bc = new BroadcastChannel(DEEPLINK_CHANNEL);
        bc.onmessage = ev => {
          const msg = ev?.data;
          if (msg && msg.type === 'deeplink_ack' && msg.nonce === nonce) {
            finish(true);
          }
        };
        bc.postMessage({
          type: 'deeplink_handoff',
          nonce,
          href: location.href,
          pathname: location.pathname,
          search: location.search,
          hash: location.hash,
        });
      } catch {
        finish(false);
      }
    });
  }

  async function begin() {
    if (await tryHandoffDeepLinkToExistingTab()) {
      show(
        '已转交至已打开的 SCRM 标签页',
        '已在原有 WA Desk SCRM 标签页触发客户跳转/建档，本临时页将自动关闭；如浏览器未自动关闭，请直接切回原 SCRM 标签页。',
        null
      );
      try { window.close(); } catch {}
      setTimeout(() => { try { window.close(); } catch {} }, 80);
      return;
    }
    window.WA_ROUTER?.normalizeLegacy();
    let status, me;
    try {
      status = await request('/api/site/status');
      if (status.status !== 200 || !status.body.enabled) return show('服务器尚未启用账号', '服务器没有开启账号与数据存储，请联系管理员。');
      me = await request('/api/auth/session');
    } catch {
      return show('无法连接服务器', '请通过工作台的服务器地址打开本页面；如果服务器正在重启，请稍后刷新。');
    }
    if (me.status !== 200) return show('无法连接服务器', '请稍后刷新重试。');
    if (!me.body.user) {
      if (TECH_ENDPOINT) {
        if (location.pathname !== '/tech') {
          window.WA_ROUTER?.saveRedirect();
          window.WA_ROUTER?.replace('/tech', { silent: true });
        }
        return show('Tech 运维中心登录', '独立运维入口（/tech）· 使用独立会话，不影响主站正常业务登录。', 'signIn');
      }
      const initSsoErr = new URLSearchParams(location.search).get('sso_err') || '';
      window.WA_ROUTER?.saveRedirect();
      window.WA_ROUTER?.replace('/login', { silent: true });
      show('登录', '', 'signIn');
      if (initSsoErr) {
        const SSO_ERR_MSG = {
          sso_disabled: '单点登录（SSO）当前未开启，请使用原生账号密码登录。',
          account_disabled: '该账号暂未开启 Passkey / SSO 登录，请使用原生密码或联系运维在 /tech 启用。',
          idp_unreachable: '暂时无法连接独立认证服务，请改用原生账号密码登录。',
          invalid_state: '单点登录状态已过期，请重新点击登录。',
          unknown_user: '未在 SCRM 中找到对应的有效账号或账号已停用。',
          tech_not_allowed: 'Tech 运维账号不支持 SSO，请前往 /tech 使用运维密码登录。',
          auth_cancelled: '已取消通行密钥认证，可重试或使用原生密码登录。',
          verify_failed: '单点登录令牌校验失败，请重试或改用原生密码登录。',
        };
        fail(screen.signIn, SSO_ERR_MSG[initSsoErr] || '单点登录未完成，请改用原生密码登录。');
      }
      refreshSsoStatus({ forLogin: true });
      return;
    }
    return enter(me.body.user, me.body.site);
  }

  const ssoState = { configured: false, hasAnyEnabled: false, userEnabled: false };
  async function openSsoEnroll() {
    if (TECH_ENDPOINT || !ssoState.userEnabled) return;
    const btns = document.querySelectorAll('#wa-passkey-btn, [data-master="openPasskey"]');
    btns.forEach(b => { b.disabled = true; });
    try {
      const returnTo = location.pathname && location.pathname.startsWith('/') && !location.pathname.startsWith('/tech') ? location.pathname : '/';
      const res = await request('/api/auth/sso/enroll', { method: 'POST', body: { returnTo } });
      if (res.status === 200 && res.body?.url) {
        location.assign(res.body.url);
        return;
      }
      const msg = res.body?.message || (res.status === 403 ? '当前账号未开启通行密钥（请在 /tech 运维中心开启）。' : '无法打开独立认证服务，请稍后重试。');
      const box = $('#toast');
      if (box) { box.textContent = msg; box.classList.add('show'); setTimeout(() => box.classList.remove('show'), 3600); }
    } finally {
      btns.forEach(b => { b.disabled = false; });
    }
  }
  function syncPasskeyButtons() {
    const appBtn = $('#wa-passkey-btn');
    if (appBtn) {
      appBtn.hidden = TECH_ENDPOINT || !ssoState.userEnabled;
      if (!appBtn.hidden) paintIcons(appBtn);
    }
    for (const mb of document.querySelectorAll('[data-master="openPasskey"]')) {
      mb.hidden = TECH_ENDPOINT || !ssoState.userEnabled;
    }
  }
  async function refreshSsoStatus({ forLogin = false } = {}) {
    if (TECH_ENDPOINT) return;
    try {
      const res = await request('/api/auth/sso/status');
      if (res.status !== 200 || !res.body) return;
      ssoState.configured = Boolean(res.body.configured);
      ssoState.hasAnyEnabled = Boolean(res.body.hasAnyEnabled);
      ssoState.userEnabled = Boolean(res.body.userEnabled);
      if (forLogin) {
        const wrap = $('#site-sso-wrap');
        if (wrap && !screen.signIn.hidden) {
          wrap.hidden = !(ssoState.configured && ssoState.hasAnyEnabled);
          if (!wrap.hidden) paintIcons(wrap);
        }
      } else {
        syncPasskeyButtons();
      }
    } catch {}
  }
  window.WA_SSO = {
    isUserEnabled: () => Boolean(!TECH_ENDPOINT && ssoState.userEnabled),
    openEnroll: openSsoEnroll,
    syncButtons: syncPasskeyButtons,
  };
  $('#site-sso-btn')?.addEventListener('click', () => {
    if (TECH_ENDPOINT || !ssoState.configured || !ssoState.hasAnyEnabled) return;
    const typed = (screen.signIn?.elements?.username?.value || '').trim().toLowerCase();
    const qs = new URLSearchParams();
    if (typed) qs.set('username', typed);
    const suffix = qs.toString() ? '?' + qs.toString() : '';
    location.assign('/api/auth/sso/start' + suffix);
  });
  $('#wa-passkey-btn')?.addEventListener('click', () => { openSsoEnroll(); });

  // Browser Extension Install Guide (replaces topbar Passkey entry in agent & master shells)
  const BRIDGE_EXT_VERSION = '1.0.1';
  const BRIDGE_EXT_ZIP_URL = '/downloads/wa-scrm-tab-bridge-ext.zip';
  const escHtml = v => String(v ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const bridgeInstalledVersion = () => String(document.documentElement?.dataset?.waScrmBridgeExt || '').trim();

  function syncBridgeButtons() {
    const ver = bridgeInstalledVersion();
    const installed = Boolean(ver);
    const titleText = installed
      ? `WA Desk SCRM 智能跳转桥 v${ver} 已就绪（点击查看说明或重新下载）`
      : '安装 WA Desk SCRM 智能跳转桥插件（独立站零闪屏切回当前标签页）';
    for (const btn of document.querySelectorAll('#wa-bridge-ext-btn, [data-master="openBridgeGuide"]')) {
      btn.classList.toggle('is-installed', installed);
      btn.title = titleText;
      paintIcons(btn);
    }
  }

  function bridgeToast(msg) {
    const box = $('#toast');
    if (!box) return;
    const dlg = $('#wa-bridge-guide-dialog');
    const host = dlg?.open ? dlg : document.body;
    if (box.parentElement !== host) host.append(box);
    box.textContent = msg;
    box.classList.add('show');
    clearTimeout(bridgeToast._t);
    bridgeToast._t = setTimeout(() => box.classList.remove('show'), 2800);
  }

  async function copyBridgeText(text, hostEl = null) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;';
      const host = hostEl || ($('#wa-bridge-guide-dialog')?.open ? $('#wa-bridge-guide-dialog') : document.body);
      host.append(ta);
      ta.focus({ preventScroll: true });
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  function openBridgeGuide() {
    if (TECH_ENDPOINT) return;
    let dlg = $('#wa-bridge-guide-dialog');
    if (!dlg) {
      dlg = document.createElement('dialog');
      dlg.id = 'wa-bridge-guide-dialog';
      dlg.className = 'wa-ext-dialog';
      dlg.setAttribute('aria-labelledby', 'wa-ext-guide-title');
      dlg.addEventListener('click', ev => {
        if (ev.target === dlg) {
          const r = dlg.getBoundingClientRect();
          if (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom) dlg.close();
        }
      });
      dlg.addEventListener('close', () => {
        const box = $('#toast');
        if (box && box.parentElement === dlg) document.body.append(box);
      });
      document.body.append(dlg);
    }
    const ver = bridgeInstalledVersion();
    const installed = Boolean(ver);
    const brandSvg = '<svg viewBox="0 0 40 40" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><defs><linearGradient id="waExtGrad" x1="4" y1="3" x2="36" y2="37" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#10b981"/><stop offset="52%" stop-color="#0d9488"/><stop offset="100%" stop-color="#2563eb"/></linearGradient></defs><rect width="40" height="40" rx="11" fill="url(#waExtGrad)"/><path d="M20 8.5C13.37 8.5 8 13.42 8 19.5c0 2.48.9 4.77 2.42 6.62L9.2 31.3a.85.85 0 0 0 1.07 1.02l5.26-1.56c1.38.48 2.89.74 4.47.74 6.63 0 12-4.92 12-11S26.63 8.5 20 8.5Z" fill="#ffffff" fill-opacity="0.97"/><path d="M13.5 16.5l2.55 6.8 3.95-5.15 3.95 5.15 2.55-6.8" stroke="url(#waExtGrad)" stroke-width="2.55" stroke-linecap="round" stroke-linejoin="round"/><circle cx="30.5" cy="9.5" r="3.2" fill="#34d399" stroke="#ffffff" stroke-width="1.6"/></svg>';
    const statusHtml = installed
      ? `<div class="wa-ext-status is-ready">
          <span class="wa-ext-status-ico" data-icon="CheckCircle2"></span>
          <div class="wa-ext-status-body">
            <strong>已检测到本机已安装智能跳转桥（v${escHtml(ver)} · 生效中）</strong>
            <p>在独立站后台点击绿色 WA 跳转按钮时，将自动 0 闪屏、0 刷新切回当前 SCRM 标签页（支持跨窗口自动置顶）。</p>
          </div>
        </div>`
      : `<div class="wa-ext-status is-pending">
          <span class="wa-ext-status-ico" data-icon="Zap"></span>
          <div class="wa-ext-status-body">
            <strong>30 秒装好 · 彻底解决独立站跳转重复开标签页问题</strong>
            <div class="wa-ext-pills">
              <span>0 闪屏 / 0 新标签页</span>
              <span>跨窗口自动置顶聚焦</span>
              <span>0 刷新不丢草稿</span>
            </div>
          </div>
        </div>`;

    dlg.innerHTML = `<div class="wa-ext-sheet">
      <header class="wa-ext-head">
        <div class="wa-ext-head-brand">
          <span class="wa-ext-logo">${brandSvg}</span>
          <div>
            <h2 id="wa-ext-guide-title">WA Desk SCRM 智能跳转桥</h2>
            <div class="wa-ext-sub"><span class="wa-ext-ver">v${escHtml(BRIDGE_EXT_VERSION)}</span><span>Edge / Chrome 浏览器扩展 · 零第三方依赖</span></div>
          </div>
        </div>
        <button type="button" class="icon-button wa-ext-close" data-ext-close aria-label="关闭弹窗"><span data-icon="X"></span></button>
      </header>
      <div class="wa-ext-body">
        ${statusHtml}
        <div class="wa-ext-dl-card">
          <div class="wa-ext-dl-meta">
            <strong>${installed ? '需要更新或重装？重新获取插件包' : '第一步：下载内部插件安装包'}</strong>
            <span>文件名 <code>wa-scrm-tab-bridge-ext.zip</code> · Windows / macOS 通用 · 仅约 20 KB</span>
          </div>
          <a class="fid-btn gradient wa-ext-dl-btn" href="${BRIDGE_EXT_ZIP_URL}" download="wa-scrm-tab-bridge-ext.zip"><span data-icon="Download"></span><span>一键下载插件包</span></a>
        </div>
        <ol class="wa-ext-steps">
          <li>
            <span class="wa-ext-step-num">1</span>
            <div class="wa-ext-step-content">
              <strong>下载并解压压缩包</strong>
              <p>点击上方按钮下载后，右键<strong>全部解压</strong>，会得到一个 <code>scrm-tab-bridge-ext</code> 文件夹（建议放到桌面或文档固定目录，安装后请勿删除）。</p>
            </div>
          </li>
          <li>
            <span class="wa-ext-step-num">2</span>
            <div class="wa-ext-step-content">
              <strong>打开浏览器扩展管理页</strong>
              <p>因浏览器安全限制网页无法直接跳转系统设置页，请点下方按钮复制地址，粘贴到地址栏后按回车：</p>
              <div class="wa-ext-copy-row">
                <button type="button" class="wa-ext-copy-btn" data-ext-copy="edge://extensions/"><span class="wa-ext-browser-tag is-edge">Edge</span><code>edge://extensions/</code><span class="wa-ext-copy-state" data-icon="Copy"></span></button>
                <button type="button" class="wa-ext-copy-btn" data-ext-copy="chrome://extensions/"><span class="wa-ext-browser-tag is-chrome">Chrome</span><code>chrome://extensions/</code><span class="wa-ext-copy-state" data-icon="Copy"></span></button>
              </div>
            </div>
          </li>
          <li>
            <span class="wa-ext-step-num">3</span>
            <div class="wa-ext-step-content">
              <strong>开启「开发人员模式」并加载文件夹</strong>
              <p>打开扩展管理页中的<strong>开发人员模式（Developer mode）</strong>开关 → 点击<strong>加载解压缩的扩展（Load unpacked）</strong>→ 选中第 1 步解压出来的 <code>scrm-tab-bridge-ext</code> 文件夹。</p>
            </div>
          </li>
          <li>
            <span class="wa-ext-step-num">4</span>
            <div class="wa-ext-step-content">
              <strong>刷新独立站页面即可生效</strong>
              <p>刷新已打开的独立站管理后台页面，再点击绿色 WA 跳转按钮即可原地切回当前 SCRM 页；刷新本页后，顶栏按钮也会自动亮绿显示「已就绪」。</p>
            </div>
          </li>
        </ol>
        <footer class="wa-ext-foot">
          <span data-icon="ShieldCheck"></span>
          <span>安全最小权限：仅授权独立站后台域名与 <code>scrm.lunhuiyan.com</code>，不读取 Cookie、不访问无关网页、不外传任何数据；点击浏览器右上角插件图标还可随时一键切回 SCRM。</span>
        </footer>
      </div>
    </div>`;

    paintIcons(dlg);
    dlg.querySelector('[data-ext-close]')?.addEventListener('click', () => dlg.close());
    dlg.querySelectorAll('[data-ext-copy]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const val = btn.dataset.extCopy || '';
        const ok = await copyBridgeText(val);
        if (ok) {
          btn.classList.add('is-copied');
          bridgeToast(`已复制 ${val}，请粘贴到浏览器地址栏回车打开`);
          setTimeout(() => btn.classList.remove('is-copied'), 2000);
        } else {
          bridgeToast(`请手动在地址栏输入 ${val}`);
        }
      });
    });
    if (!dlg.open) dlg.showModal();
  }

  window.WA_BRIDGE_GUIDE = {
    version: bridgeInstalledVersion,
    latestVersion: BRIDGE_EXT_VERSION,
    downloadUrl: BRIDGE_EXT_ZIP_URL,
    isInstalled: () => Boolean(bridgeInstalledVersion()),
    syncButtons: syncBridgeButtons,
    open: openBridgeGuide,
  };
  $('#wa-bridge-ext-btn')?.addEventListener('click', () => { openBridgeGuide(); });
  window.addEventListener('wa-scrm-bridge:ready', () => { syncBridgeButtons(); });
  syncBridgeButtons();

  async function enter(user, site) {
    if (user.mustChangePassword) return show('请先修改临时密码', `${user.name}，你正在使用管理员发放的临时密码。设置自己的密码后才能进入工作台。`, 'password', { leave: true });
    const landing = window.WA_ROUTER?.resolveLanding(user.role, { techEndpoint: TECH_ENDPOINT }) || '';
    if (TECH_ENDPOINT) {
      if (user.role !== 'tech' && user.role !== 'admin') return show('无权访问独立运维入口', '当前账号不是 Tech 运维或管理员，不会影响主站正常账号。', null, { leave: true });
      $('#subsite-login').hidden = true;
      $('.skip-link').hidden = true;
      if (landing) window.WA_ROUTER?.replace(landing, { silent: true });
      window.WA_ROUTER?.setScope('tech');
      scheduleTextFonts();
      return window.WA_TECH(user, { apiPrefix: '/tech' });
    }
    // Tech ops lands in the dedicated isolated Tech Ops Console (zero customer/chat access).
    if (user.role === 'tech') {
      $('#subsite-login').hidden = true;
      $('.skip-link').hidden = true;
      if (landing) window.WA_ROUTER?.replace(landing, { silent: true });
      window.WA_ROUTER?.setScope('tech');
      scheduleTextFonts();
      return window.WA_TECH(user);
    }
    // A supervisor or an administrator gets the supervisor page (master.js) instead of the app: the employees
    // and, read-only, their customers and conversations.
    if (user.role !== 'agent') {
      $('#subsite-login').hidden = true;
      $('.skip-link').hidden = true;
      if (landing) window.WA_ROUTER?.replace(landing, { silent: true });
      if (user.role === 'admin' && landing && window.WA_ROUTER?.match(landing).scope === 'tech' && typeof window.WA_TECH === 'function') {
        window.WA_ROUTER.setScope('tech');
        scheduleTextFonts();
        return window.WA_TECH(user, {
          onBack: () => {
            window.WA_ROUTER.push('/master/overview', { silent: true });
            window.WA_ROUTER.setScope('master');
            window.WA_MASTER(user);
          },
        });
      }
      window.WA_ROUTER?.setScope('master');
      scheduleTextFonts();
      refreshSsoStatus({ forLogin: false });
      return window.WA_MASTER(user);
    }
    if (landing) window.WA_ROUTER?.replace(landing, { silent: true });
    window.WA_ROUTER?.setScope('agent');
    try { if (!window.name) window.name = 'wa_scrm_desk'; } catch {}
    let loaded, sharedRes, catalogRes;
    try {
      [loaded, sharedRes, catalogRes] = await Promise.all([
        request('/api/data'),
        request('/api/site/shared').catch(() => ({ status: 0, body: {} })),
        request('/api/crm/catalog/snapshot').catch(() => ({ status: 0, body: {} })),
      ]);
    } catch {
      return show('无法连接服务器', '请稍后刷新重试。');
    }
    if (loaded.status === 403) return show('无法进入这个子站', '当前账号不属于这个子站，请联系管理员。', null, { leave: true });
    if (loaded.status !== 200) return show('无法读取数据', '请稍后刷新重试。', null, { leave: true });
    const sharedOk = sharedRes?.status === 200 && sharedRes.body && typeof sharedRes.body === 'object';
    const shared = sharedOk
      ? {
          version: sharedRes.body.version || 0,
          priceList: sharedRes.body.priceList || null,
          quickReplies: Array.isArray(sharedRes.body.quickReplies) ? sharedRes.body.quickReplies : [],
          tagGroups: Array.isArray(sharedRes.body.tagGroups) ? sharedRes.body.tagGroups : [],
          personas: Array.isArray(sharedRes.body.personas) ? sharedRes.body.personas : [],
          defaultPersona: typeof sharedRes.body.defaultPersona === 'string' ? sharedRes.body.defaultPersona : '',
          aiConfig: sharedRes.body.aiConfig && typeof sharedRes.body.aiConfig === 'object' ? sharedRes.body.aiConfig : null,
        }
      : { version: 0, priceList: null, quickReplies: [], tagGroups: [], personas: [], defaultPersona: '', aiConfig: null };
    const catalogOk = catalogRes?.status === 200 && catalogRes.body && typeof catalogRes.body === 'object';
    const catalog = catalogOk
      ? { ...catalogRes.body }
      : { ok: false, available: false, stale: false, snapshotVersion: '', currency: 'USD', source: 'vialcove-hq', itemCount: 0, syncedAt: null, lastCheckedAt: null, lastError: '', items: [], shippingRules: [], protectionRule: null, giftRules: [], couponPresets: [], storeOverrides: {} };
    return start(user, site, loaded.body, shared, sharedOk, catalog, catalogOk);
  }

  // One [key, value] per saved part: a whole top-level field, or one entry of a split map / ID-keyed list.
  function parts(data) {
    const list = [];
    for (const [field, value] of Object.entries(data)) {
      if (SPLIT.includes(field) && value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [id, part] of Object.entries(value)) list.push([field + '/' + id, part]);
      } else if (SPLIT_LIST.includes(field) && Array.isArray(value)) {
        const seen = new Set();
        const splittable = value.every(item => item && typeof item === 'object' && typeof item.id === 'string' && PART_ID.test(item.id) && !seen.has(item.id) && seen.add(item.id));
        if (splittable) {
          for (const item of value) list.push([field + '/' + item.id, item]);
        } else list.push([field, value]);
      } else list.push([field, value]);
    }
    return list;
  }
  // The order in which changed parts are sent: whole fields, then the entries of split fields, and the position in
  // the WhatsApp feed last — a page that is closed halfway reads the feed again from the position that was saved.
  const order = key => (key === 'waCursor' ? 2 : key.includes('/') ? 1 : 0);

  function start(user, site, { version, data }, shared = { version: 0, priceList: null, quickReplies: [], tagGroups: [], personas: [], defaultPersona: '' }, sharedLoaded = true, catalog = { ok: false, available: false, stale: false, snapshotVersion: '', currency: 'USD', source: 'vialcove-hq', itemCount: 0, syncedAt: null, lastCheckedAt: null, lastError: '', items: [], shippingRules: [], protectionRule: null, giftRules: [], couponPresets: [], storeOverrides: {} }, catalogLoaded = false) {
    const ensureCustomerShape = c => {
      if (c && typeof c === 'object' && !Array.isArray(c.tags)) c.tags = [];
    };
    for (const [field, empty] of Object.entries({ version: 1, members: [], accounts: [], tagGroups: [], tags: [], chatGroups: [], customers: [], messages: {}, activities: {}, tasks: [], quickReplies: [] })) data[field] ??= empty;
    if (Array.isArray(data.customers)) data.customers.forEach(ensureCustomerShape);
    // What the server holds, as text per key; a save sends what differs from it.
    const synced = new Map(parts(data).map(([key, value]) => [key, JSON.stringify(value)]));
    const existingMember = data.members.find(member => member.id === user.username);
    const nextInitial = [...String(user.name || '')].at(-1) || '';
    if (existingMember) Object.assign(existingMember, { name: user.name, initial: nextInitial });
    else data.members.push({ id: user.username, name: user.name, initial: nextInitial, role: 'agent', team: '', color: 'jade' });

    let timer = 0, saving = false, pending = null, retryBatch = null, failures = 0, conflicts = 0, stopped = false, blocked = false;
    let pulling = null, remoteSyncTimer = 0;
    const REMOTE_SYNC_MS = 4000;
    const REQUIRED_ARRAY_FIELDS = new Set(['members', 'accounts', 'tagGroups', 'tags', 'chatGroups', 'customers', 'tasks', 'quickReplies', 'chatArchives', 'roleGroups']);
    const REQUIRED_MAP_FIELDS = new Set(['messages', 'activities']);
    const MSG_STATUS_RANK = ['sending', 'unknown', 'failed', 'sent', 'delivered', 'read', 'played'];
    const cloneVal = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
    const safeJson = value => (value === undefined ? undefined : JSON.stringify(value));

    function readCurrentKey(key) {
      if (!key.includes('/')) return Object.hasOwn(data, key) ? data[key] : undefined;
      const [field, id] = key.split('/');
      if (SPLIT_LIST.includes(field)) return Array.isArray(data[field]) ? data[field].find(item => item && item.id === id) : undefined;
      return data[field] && typeof data[field] === 'object' && Object.hasOwn(data[field], id) ? data[field][id] : undefined;
    }
    function writeCurrentKey(key, value) {
      if (!key.includes('/')) {
        if (key === 'customers' && Array.isArray(value)) value.forEach(ensureCustomerShape);
        data[key] = value;
        return;
      }
      const [field, id] = key.split('/');
      if (SPLIT_LIST.includes(field)) {
        if (field === 'customers') ensureCustomerShape(value);
        if (!Array.isArray(data[field])) data[field] = [];
        const idx = data[field].findIndex(item => item && item.id === id);
        if (idx >= 0 && data[field][idx] && typeof data[field][idx] === 'object' && value && typeof value === 'object') {
          // Mutate existing object in place so in-flight async closures keep pointing to live record.
          const target = data[field][idx];
          for (const k of Object.keys(target)) if (!Object.hasOwn(value, k)) delete target[k];
          Object.assign(target, value);
          if (field === 'customers') ensureCustomerShape(target);
        } else if (idx >= 0) {
          data[field][idx] = value;
        } else {
          data[field].push(value);
        }
        return;
      }
      if (!data[field] || typeof data[field] !== 'object' || Array.isArray(data[field])) data[field] = {};
      data[field][id] = value;
    }
    function deleteCurrentKey(key) {
      if (!key.includes('/')) {
        if (REQUIRED_ARRAY_FIELDS.has(key)) data[key] = [];
        else if (REQUIRED_MAP_FIELDS.has(key)) data[key] = {};
        else delete data[key];
        return;
      }
      const [field, id] = key.split('/');
      if (SPLIT_LIST.includes(field)) {
        if (Array.isArray(data[field])) {
          const idx = data[field].findIndex(item => item && item.id === id);
          if (idx >= 0) data[field].splice(idx, 1);
        }
        return;
      }
      if (data[field] && typeof data[field] === 'object') delete data[field][id];
    }

    function mergeSetArray(baseArr, remoteArr, localArr) {
      const baseSet = new Set(Array.isArray(baseArr) ? baseArr : []);
      const remoteList = Array.isArray(remoteArr) ? [...remoteArr] : [];
      const localList = Array.isArray(localArr) ? localArr : [];
      const localSet = new Set(localList);
      const result = [];
      const seen = new Set();
      for (const item of remoteList) {
        if (baseSet.has(item) && !localSet.has(item)) continue;
        if (!seen.has(item)) { seen.add(item); result.push(item); }
      }
      for (const item of localList) {
        if (!baseSet.has(item) && !seen.has(item)) { seen.add(item); result.push(item); }
      }
      return result;
    }
    function mergePlainObject(baseObj, remoteObj, localObj) {
      const b = baseObj && typeof baseObj === 'object' && !Array.isArray(baseObj) ? baseObj : {};
      const r = remoteObj && typeof remoteObj === 'object' && !Array.isArray(remoteObj) ? remoteObj : {};
      const l = localObj && typeof localObj === 'object' && !Array.isArray(localObj) ? localObj : {};
      const out = cloneVal(r);
      const keys = new Set([...Object.keys(b), ...Object.keys(r), ...Object.keys(l)]);
      for (const k of keys) {
        const bJson = safeJson(b[k]), lJson = safeJson(l[k]);
        if (lJson !== bJson) {
          if (Object.hasOwn(l, k)) out[k] = cloneVal(l[k]);
          else delete out[k];
        }
      }
      return out;
    }
    function mergeIdArray(baseArr, remoteArr, localArr, idOf = item => item && typeof item === 'object' && typeof item.id === 'string' ? item.id : '') {
      const bList = Array.isArray(baseArr) ? baseArr : [];
      const rList = Array.isArray(remoteArr) ? remoteArr : [];
      const lList = Array.isArray(localArr) ? localArr : [];
      if (!rList.every(item => idOf(item)) || !lList.every(item => idOf(item))) return cloneVal(lList);
      const bMap = new Map(bList.map(item => [idOf(item), item]));
      const lMap = new Map(lList.map(item => [idOf(item), item]));
      const rMap = new Map(rList.map(item => [idOf(item), item]));
      const out = [];
      for (const rItem of rList) {
        const id = idOf(rItem);
        const bItem = bMap.get(id), lItem = lMap.get(id);
        if (!lItem) {
          // Locally deleted: drop only if remote left it untouched since base.
          if (bItem && safeJson(rItem) === safeJson(bItem)) continue;
          out.push(cloneVal(rItem));
        } else if (safeJson(lItem) === safeJson(bItem)) {
          out.push(cloneVal(rItem));
        } else if (safeJson(rItem) === safeJson(bItem)) {
          out.push(cloneVal(lItem));
        } else {
          out.push(mergePlainObject(bItem, rItem, lItem));
        }
      }
      for (const lItem of lList) {
        const id = idOf(lItem);
        if (!rMap.has(id) && !bMap.has(id)) out.push(cloneVal(lItem));
      }
      return out;
    }
    function mergeMessagePair(bm, rm, lm) {
      const out = cloneVal(rm);
      const b = bm || {};
      if (!out.wa && lm.wa) out.wa = lm.wa;
      if (!out.request && lm.request) out.request = lm.request;
      if (MSG_STATUS_RANK.indexOf(lm.status) > MSG_STATUS_RANK.indexOf(out.status)) out.status = lm.status;
      if (lm.revoked && !out.revoked) {
        Object.assign(out, { text: lm.text, revoked: true, translated: '', type: 'text' });
        for (const f of ['file', 'media', 'transcript', 'translatedTo', 'reactions', 'starred', 'pinnedAt', 'pinUntil', 'pinSynced', 'pinPermanent', 'quoted', 'forwarded']) delete out[f];
      } else if (!out.revoked && lm.edited && !out.edited) {
        out.text = lm.text;
        out.edited = true;
        if (lm.translated !== undefined) out.translated = lm.translated;
        if (lm.translatedTo !== undefined) out.translatedTo = lm.translatedTo;
      }
      if (!out.revoked) {
        if (!out.translated && lm.translated) { out.translated = lm.translated; if (lm.translatedTo) out.translatedTo = lm.translatedTo; }
        else if (!out.translatedTo && lm.translatedTo) out.translatedTo = lm.translatedTo;
        if (!out.transcript && lm.transcript) out.transcript = lm.transcript;
        if (lm.reactions || out.reactions || b.reactions) {
          const mergedReacts = mergePlainObject(b.reactions, out.reactions, lm.reactions);
          if (Object.keys(mergedReacts).length) out.reactions = mergedReacts;
          else delete out.reactions;
        }
        if (Boolean(lm.starred) !== Boolean(b.starred)) {
          if (lm.starred) out.starred = true; else delete out.starred;
        }
        if ((lm.pinnedAt || 0) !== (b.pinnedAt || 0)) {
          if (lm.pinnedAt) Object.assign(out, { pinnedAt: lm.pinnedAt, pinUntil: lm.pinUntil, pinSynced: lm.pinSynced, ...(lm.pinPermanent ? { pinPermanent: true } : {}) });
          else for (const f of ['pinnedAt', 'pinUntil', 'pinSynced', 'pinPermanent']) delete out[f];
        }
        if (!out.adReferral && lm.adReferral) out.adReferral = cloneVal(lm.adReferral);
        if (!out.quoted && lm.quoted) out.quoted = cloneVal(lm.quoted);
        if (!out.forwarded && lm.forwarded) out.forwarded = true;
        for (const f of ['file', 'media', 'mediaAccount', 'mediaChat', 'legacyAccount']) {
          if (!out[f] && lm[f]) out[f] = cloneVal(lm[f]);
        }
      }
      if (!out.at && lm.at) { out.at = lm.at; if (!out.time && lm.time) out.time = lm.time; }
      return out;
    }
    function mergeMessages(baseList, remoteList, localList) {
      const bList = Array.isArray(baseList) ? baseList : [];
      const rList = Array.isArray(remoteList) ? remoteList : [];
      const lList = Array.isArray(localList) ? localList : [];
      const waKey = m => (m && m.wa ? `${m.legacyAccount || ''}|${m.wa}` : '');
      const findIn = (list, m) => {
        const wk = waKey(m);
        if (wk) { const hit = list.find(x => waKey(x) === wk); if (hit) return hit; }
        if (m.request) { const hit = list.find(x => x.request && x.request === m.request); if (hit) return hit; }
        if (m.id) { const hit = list.find(x => x.id === m.id); if (hit) return hit; }
        if (m.side === 'out' && !m.wa && ['sending', 'unknown'].includes(m.status)) {
          const hit = list.find(x => x.side === 'out' && x.wa && x.text === m.text);
          if (hit) return hit;
        }
        if (m.side === 'out' && m.wa) {
          const hit = list.find(x => x.side === 'out' && !x.wa && ['sending', 'unknown'].includes(x.status) && x.text === m.text);
          if (hit) return hit;
        }
        return null;
      };
      const merged = [];
      for (const rm of rList) {
        const bm = findIn(bList, rm);
        const lm = findIn(lList, rm);
        if (!lm) {
          // Respect explicit local deletion if remote didn't change this message.
          if (bm && safeJson(rm) === safeJson(bm)) continue;
          merged.push(cloneVal(rm));
        } else if (safeJson(lm) === safeJson(bm)) {
          merged.push(cloneVal(rm));
        } else {
          merged.push(mergeMessagePair(bm, rm, lm));
        }
      }
      for (const lm of lList) {
        if (findIn(merged, lm)) continue;
        const bm = findIn(bList, lm);
        // If present in base and absent on remote, remote deleted it; drop unless locally modified.
        if (bm && safeJson(lm) === safeJson(bm)) continue;
        merged.push(cloneVal(lm));
      }
      return merged
        .map((m, idx) => [m, idx])
        .sort(([a, ia], [b, ib]) => ((a.at || 0) - (b.at || 0)) || (ia - ib))
        .map(([m]) => m);
    }
    function mergeActivities(baseList, remoteList, localList) {
      const bList = Array.isArray(baseList) ? baseList : [];
      const rList = Array.isArray(remoteList) ? remoteList : [];
      const lList = Array.isArray(localList) ? localList : [];
      const keyOf = item => `${item?.createdAt || ''}|${item?.by || ''}|${item?.text || ''}`;
      const bSet = new Set(bList.map(keyOf));
      const seen = new Set();
      const out = [];
      for (const item of rList) {
        const k = keyOf(item);
        if (!seen.has(k)) { seen.add(k); out.push(cloneVal(item)); }
      }
      for (const item of lList) {
        const k = keyOf(item);
        if (!seen.has(k) && !bSet.has(k)) { seen.add(k); out.push(cloneVal(item)); }
      }
      out.sort((a, b) => (Date.parse(b?.createdAt || '') || 0) - (Date.parse(a?.createdAt || '') || 0));
      return out;
    }
    function mergeCustomer(baseC, remoteC, localC) {
      const b = baseC && typeof baseC === 'object' ? baseC : {};
      const r = remoteC && typeof remoteC === 'object' ? remoteC : {};
      const l = localC && typeof localC === 'object' ? localC : {};
      const out = cloneVal(r);
      const keys = new Set([...Object.keys(b), ...Object.keys(r), ...Object.keys(l)]);
      for (const k of keys) {
        if (k === 'tags' || k === 'groups') {
          if (Array.isArray(r[k]) || Array.isArray(l[k])) out[k] = mergeSetArray(b[k], r[k], l[k]);
          continue;
        }
        if (k === 'orders') {
          if (Array.isArray(r.orders) || Array.isArray(l.orders)) {
            out.orders = mergeIdArray(b.orders, r.orders, l.orders, o => String(o?.id || o?.number || '').trim());
          }
          continue;
        }
        if (k === 'qualification') {
          if (r.qualification || l.qualification) out.qualification = mergePlainObject(b.qualification, r.qualification, l.qualification);
          continue;
        }
        if (k === 'unread') {
          const bU = Number(b.unread || 0), rU = Number(r.unread || 0), lU = Number(l.unread || 0);
          if (lU === bU) out.unread = rU;
          else if (rU === bU) out.unread = lU;
          else {
            const rAt = Number(r.lastAt || 0), lAt = Number(l.lastAt || 0);
            out.unread = lAt > rAt ? lU : rAt > lAt ? rU : Math.min(rU, lU);
          }
          continue;
        }
        if (k === 'lastAt' || k === 'last' || k === 'preview' || k === 'translation') continue;
        if (k === 'waChat') {
          const rChat = String(r.waChat || ''), lChat = String(l.waChat || '');
          if (/@lid$/.test(lChat) && !/@lid$/.test(rChat)) out.waChat = lChat;
          else if (/@lid$/.test(rChat)) out.waChat = rChat;
          else if (lChat !== String(b.waChat || '') && lChat) out.waChat = lChat;
          continue;
        }
        const bJson = safeJson(b[k]), lJson = safeJson(l[k]);
        if (lJson !== bJson) {
          if (Object.hasOwn(l, k)) out[k] = cloneVal(l[k]);
          else delete out[k];
        }
      }
      const rAt = Number(r.lastAt || 0), lAt = Number(l.lastAt || 0);
      const newer = lAt > rAt ? l : r;
      for (const k of ['lastAt', 'last', 'preview', 'translation']) {
        if (Object.hasOwn(newer, k)) out[k] = cloneVal(newer[k]);
      }
      return out;
    }
    function mergeKeyValue(key, baseVal, remoteVal, localVal) {
      if (key === 'waCursor') {
        const r = Number(remoteVal) || 0, l = Number(localVal) || 0;
        if (r >= 1e12 && l < 1e12) return l;
        if (l >= 1e12 && r < 1e12) return r;
        return Math.max(r, l);
      }
      if (key.startsWith('messages/')) return mergeMessages(baseVal, remoteVal, localVal);
      if (key.startsWith('activities/')) return mergeActivities(baseVal, remoteVal, localVal);
      if (key.startsWith('customers/')) return mergeCustomer(baseVal, remoteVal, localVal);
      if (['tasks', 'tags', 'tagGroups', 'chatGroups', 'accounts', 'quickReplies', 'members', 'roleGroups', 'chatArchives'].includes(key)) {
        return mergeIdArray(baseVal, remoteVal, localVal);
      }
      if (baseVal && typeof baseVal === 'object' && !Array.isArray(baseVal) && remoteVal && typeof remoteVal === 'object' && !Array.isArray(remoteVal) && localVal && typeof localVal === 'object' && !Array.isArray(localVal)) {
        return mergePlainObject(baseVal, remoteVal, localVal);
      }
      return cloneVal(localVal);
    }

    // Applies a server delta (or full snapshot) into local `data` using 3-way merge against `synced`, advancing
    // `version` and `synced` to the server's state while preserving any concurrent local modifications.
    function applyRemoteSync(body) {
      if (!body || typeof body.version !== 'number') return { applied: false, changedKeys: [], removedKeys: [] };
      const changedMap = new Map();
      const removedSet = new Set();
      if (body.delta === true) {
        const rawChanged = body.changed && typeof body.changed === 'object' ? body.changed : {};
        for (const [key, val] of Object.entries(rawChanged)) {
          if (!key.includes('/') && SPLIT.includes(key) && val && typeof val === 'object' && !Array.isArray(val)) {
            const incomingIds = new Set(Object.keys(val));
            for (const sk of synced.keys()) if (sk.startsWith(key + '/') && !incomingIds.has(sk.slice(key.length + 1))) removedSet.add(sk);
            for (const [id, part] of Object.entries(val)) changedMap.set(key + '/' + id, part);
            synced.delete(key);
          } else if (!key.includes('/') && SPLIT_LIST.includes(key) && Array.isArray(val)) {
            const seen = new Set();
            const splittable = val.every(item => item && typeof item === 'object' && typeof item.id === 'string' && PART_ID.test(item.id) && !seen.has(item.id) && seen.add(item.id));
            if (splittable) {
              for (const sk of synced.keys()) if (sk.startsWith(key + '/') && !seen.has(sk.slice(key.length + 1))) removedSet.add(sk);
              for (const item of val) changedMap.set(key + '/' + item.id, item);
              synced.delete(key);
            } else {
              changedMap.set(key, val);
            }
          } else {
            changedMap.set(key, val);
          }
        }
        for (const key of Array.isArray(body.removed) ? body.removed : []) {
          if (!key.includes('/') && (SPLIT.includes(key) || SPLIT_LIST.includes(key))) {
            for (const sk of synced.keys()) if (sk.startsWith(key + '/')) removedSet.add(sk);
          }
          removedSet.add(key);
        }
      } else if (body.data && typeof body.data === 'object') {
        const remoteParts = new Map(parts(body.data));
        for (const [key, val] of remoteParts) {
          if (safeJson(val) !== synced.get(key)) changedMap.set(key, val);
        }
        for (const key of synced.keys()) {
          if (!remoteParts.has(key)) removedSet.add(key);
        }
      }
      const changedKeys = [];
      const removedKeys = [];
      for (const [key, remoteVal] of changedMap) {
        const remoteJson = safeJson(remoteVal);
        const baseJson = synced.get(key);
        const localVal = readCurrentKey(key);
        const localJson = safeJson(localVal);
        synced.set(key, remoteJson);
        if (localJson === remoteJson) continue;
        if (localJson === baseJson || localVal === undefined) {
          writeCurrentKey(key, cloneVal(remoteVal));
        } else {
          const baseVal = baseJson === undefined ? undefined : JSON.parse(baseJson);
          const mergedVal = mergeKeyValue(key, baseVal, remoteVal, localVal);
          writeCurrentKey(key, mergedVal);
        }
        changedKeys.push(key);
      }
      for (const key of removedSet) {
        if (changedMap.has(key)) continue;
        const baseJson = synced.get(key);
        const localVal = readCurrentKey(key);
        const localJson = safeJson(localVal);
        synced.delete(key);
        if (localVal === undefined) continue;
        if (localJson === baseJson) {
          deleteCurrentKey(key);
          removedKeys.push(key);
        }
      }
      version = body.version;
      const applied = changedKeys.length > 0 || removedKeys.length > 0;
      if (applied) {
        window.dispatchEvent(new CustomEvent('wa-remote-synced', { detail: { version, changedKeys, removedKeys } }));
      }
      return { applied, changedKeys, removedKeys };
    }

    async function reloadFullData() {
      if (stopped) return { ok: false, applied: false };
      await flushNow().catch(() => {});
      if (stopped) return { ok: false, applied: false };
      if (pulling) {
        try { await pulling; } catch {}
      }
      pulling = (async () => {
        try {
          const answer = await request('/api/data', { timeout: SAVE_TIMEOUT });
          if (stopped) return { ok: false, applied: false };
          if (answer.status === 401) {
            stop('登录已失效', '请刷新页面后重新登录；本页最近一次修改没有保存。');
            return { ok: false, applied: false };
          }
          if (answer.status !== 200 || typeof answer.body?.version !== 'number') return { ok: false, applied: false };
          const result = applyRemoteSync(answer.body);
          return { ok: true, ...result };
        } catch {
          return { ok: false, applied: false };
        } finally {
          pulling = null;
        }
      })();
      return pulling;
    }

    async function pullRemoteChanges({ fromConflict = false } = {}) {
      if (stopped) return { ok: false, applied: false };
      if (pulling) return pulling;
      if (!fromConflict && saving) return { ok: false, applied: false };
      pulling = (async () => {
        try {
          const answer = await request(`/api/data?since=${version}`, { timeout: SAVE_TIMEOUT });
          if (stopped) return { ok: false, applied: false };
          if (answer.status === 401) {
            stop('登录已失效', '请刷新页面后重新登录；本页最近一次修改没有保存。');
            return { ok: false, applied: false };
          }
          if (answer.status !== 200 || typeof answer.body?.version !== 'number') return { ok: false, applied: false };
          const result = applyRemoteSync(answer.body);
          return { ok: true, ...result };
        } catch {
          return { ok: false, applied: false };
        } finally {
          pulling = null;
        }
      })();
      return pulling;
    }
    const note = text => {
      const toast = $('#toast');
      toast.textContent = text;
      toast.classList.toggle('show', Boolean(text));
    };
    // Tells the server's log, once for each kind of trouble, that this page could not save (plan 067): the kind,
    // the status of the answer and the name and first words of the error — nothing of the data. Told again only
    // when the telling itself did not get through.
    const told = new Set();
    function tell(kind, status, error) {
      if (told.has(kind)) return;
      told.add(kind);
      const words = error ? `${error.name}: ${String(error.message).split(/["'`]/)[0]}`.slice(0, 160) : '';
      request('/api/site/report', { method: 'POST', timeout: SAVE_TIMEOUT, body: { kind, status, error: words } })
        .then(answer => { if (answer.status !== 200) told.delete(kind); }, () => told.delete(kind));
    }
    function stop(title, notice) {
      stopped = true;
      clearTimeout(timer);
      clearInterval(remoteSyncTimer);
      show(title, notice, null, { leave: true });
      screen.leave.textContent = '刷新页面';
      screen.leave.dataset.reload = '1';
    }
    async function saveNow({ keepalive = false } = {}) {
      clearTimeout(timer);
      timer = 0;
      if (saving || stopped || (!pending && !retryBatch)) return;
      let batch, replaying = false;
      if (retryBatch && retryBatch.baseVersion === version) {
        batch = retryBatch;
        replaying = true;
      } else {
        retryBatch = null;
        const current = new Map(parts(pending).map(([key, value]) => [key, JSON.stringify(value)]));
        const set = {}, remove = [...synced.keys()].filter(key => !current.has(key));
        const changed = [...current].filter(([key, json]) => synced.get(key) !== json).sort(([a], [b]) => order(a) - order(b));
        const limit = keepalive ? SAVE_KEEPALIVE_MAX : SAVE_PART;
        let size = 0, rest = false;
        for (const [key, json] of changed) {
          const bytes = utf8Bytes(json) + key.length + 12;
          if (keepalive && !size && bytes > SAVE_KEEPALIVE_MAX) return;
          if (size && size + bytes > limit) {
            rest = true;
            break;
          }
          set[key] = JSON.parse(json);
          size += bytes;
        }
        if (!rest) pending = null;
        if (!Object.keys(set).length && !remove.length) return;
        batch = { saveId: nextSaveId(), baseVersion: version, set, remove, snapshot: current, rest };
      }
      const payload = { baseVersion: batch.baseVersion, saveId: batch.saveId, set: batch.set, remove: batch.remove };
      if (keepalive && utf8Bytes(JSON.stringify(payload)) > SAVE_KEEPALIVE_MAX) {
        if (!replaying) pending ??= window.WA_SITE.data;
        return;
      }
      saving = true;
      let answer;
      try {
        answer = await request('/api/data', { method: 'PUT', keepalive, timeout: SAVE_TIMEOUT, body: payload });
      } catch (error) {
        answer = { status: 0, body: {}, error };
      }
      saving = false;
      // Saved only with the new version in the answer: an answer cut off on its way is tried again with the same saveId.
      if (answer.status === 200 && typeof answer.body.version === 'number') {
        version = answer.body.version;
        retryBatch = null;
        blocked = false;
        conflicts = 0;
        for (const key of Object.keys(batch.set)) synced.set(key, batch.snapshot.get(key));
        for (const key of batch.remove) synced.delete(key);
        if (failures) note('');
        failures = 0;
        if (batch.rest) pending ??= window.WA_SITE.data;
        if (pending) timer = setTimeout(flush, batch.rest || replaying ? 0 : SAVE_DELAY);
      } else if (answer.status === 409) {
        // Another device (e.g., phone + desktop logged in simultaneously) saved a newer version:
        // pull the remote delta, 3-way merge in place, and rebase-retry cleanly without kicking this device off.
        retryBatch = null;
        conflicts += 1;
        const pulled = await pullRemoteChanges({ fromConflict: true });
        if (stopped) return;
        pending = window.WA_SITE.data;
        if (pulled.ok && conflicts <= 4) {
          if (keepalive) return;
          return saveNow();
        }
        const delay = Math.min(8000, 300 * 2 ** Math.min(conflicts, 5));
        timer = setTimeout(flush, delay);
      } else if (answer.status === 401) {
        retryBatch = null;
        stop('登录已失效', '请刷新页面后重新登录；本页最近一次修改没有保存。');
      } else if (answer.status === 413) {
        retryBatch = null;
        blocked = true;
        pending ??= window.WA_SITE.data;
        failures += 1;
        // Refused as too large (by this server or by a proxy in front of it): pause automatic retries so sign-out never hangs.
        note('修改未能保存：内容超过服务器允许的大小，请联系管理员。');
        tell('refused', 413, answer.error);
      } else if (answer.status === 400 || answer.status === 403) {
        retryBatch = null;
        blocked = true;
        pending ??= window.WA_SITE.data;
        failures += 1;
        note('修改未能保存：当前请求被服务器拒绝，请刷新页面后再试。');
        tell('refused', answer.status, answer.error);
      } else {
        // The server could not be reached or had trouble: keep the batch (and saveId) and try again, more slowly each time.
        if (answer.status === 0 || answer.status >= 500) retryBatch = batch;
        pending ??= window.WA_SITE.data;
        failures += 1;
        note('修改暂未保存到服务器，正在重试…');
        tell(answer.error?.name === 'TimeoutError' ? 'timeout' : answer.status ? 'refused' : 'unreachable', answer.status, answer.error);
        timer = setTimeout(flush, Math.min(30000, 1000 * 2 ** failures));
      }
    }
    // Whatever goes wrong while saving must not end the saving for good (plan 067): the changes stay, the page says
    // that they are not saved and tries again, more slowly each time, and the server's log is told once.
    async function flush(options) {
      try {
        await saveNow(options);
      } catch (error) {
        saving = false;
        pending ??= window.WA_SITE.data;
        failures += 1;
        note('修改暂未保存：页面出错，正在重试。若一直如此，请刷新页面后重做最近的修改。');
        tell('error', 0, error);
        clearTimeout(timer);
        timer = setTimeout(flush, Math.min(30000, 1000 * 2 ** failures));
      }
    }
    function save(data) {
      if (stopped) return;
      blocked = false;
      pending = data;
      clearTimeout(timer);
      timer = setTimeout(flush, SAVE_DELAY);
    }
    // Takes a field out for good: the server removes it with every trace of it (purge in site-data.cjs). What is
    // still waiting is saved first; afterwards the field is gone here too, without a save that would name it.
    // Answers whether it was done.
    async function purge(field) {
      for (let rounds = 0; (saving || pending || retryBatch || timer) && rounds < 400 && !stopped && !failures; rounds += 1) {
        if (saving) await new Promise(resolve => setTimeout(resolve, 50));
        else await flush();
      }
      if (saving || pending || retryBatch || stopped || failures) return false;
      const beforeRef = data[field];
      let answer = { status: 0, body: {} };
      for (let attempt = 0; attempt < 3 && !stopped; attempt += 1) {
        saving = true;
        try {
          answer = await request('/api/data', { method: 'DELETE', timeout: SAVE_TIMEOUT, body: { baseVersion: version, field } });
        } catch {
          answer = { status: 0, body: {} };
        }
        saving = false;
        if (answer.status === 409) {
          const pulled = await pullRemoteChanges({ fromConflict: true });
          if (!pulled.ok) break;
          continue;
        }
        break;
      }
      if (answer.status === 401) stop('登录已失效', '请刷新页面后重新登录；本页最近一次修改没有保存。');
      if (answer.status === 200) {
        version = answer.body.version;
        for (const key of [...synced.keys()]) if (key === field || key.startsWith(field + '/')) synced.delete(key);
        if (data[field] === beforeRef) delete data[field];
      }
      if ((pending || retryBatch) && !timer && !stopped) timer = setTimeout(flush, SAVE_DELAY);
      return answer.status === 200;
    }
    // Resolves when everything is saved (used before signing out, and by tests).
    const idle = () => new Promise(resolve => {
      const check = () => (stopped || blocked || (!timer && !saving && !pending && !retryBatch) ? resolve() : setTimeout(check, 50));
      check();
    });
    // Flushes all queued multi-chunk saves immediately and waits until every chunk is confirmed by the server.
    async function flushNow(onProgress) {
      if (stopped) return { ok: false, stopped: true, blocked, failures };
      const startedFailures = failures;
      let rounds = 0;
      while (!stopped && !blocked && (saving || pending || retryBatch || timer) && rounds < 120) {
        if (saving) {
          await new Promise(resolve => setTimeout(resolve, 60));
          continue;
        }
        rounds += 1;
        if (typeof onProgress === 'function') {
          try { onProgress({ round: rounds }); } catch {}
        }
        await flush();
        if (failures > startedFailures) break;
      }
      return {
        ok: !stopped && !blocked && failures <= startedFailures && !saving && !pending && !retryBatch,
        blocked,
        stopped,
        failures,
      };
    }
    async function signOut() {
      await flush().catch(() => {});
      await Promise.race([idle(), new Promise(resolve => setTimeout(resolve, 3000))]);
      await request('/api/auth/logout', { method: 'POST', timeout: 5000, body: {} }).catch(() => {});
      window.WA_ROUTER?.replace(TECH_ENDPOINT ? '/tech' : '/login', { silent: true });
      location.reload();
    }
    addEventListener('pagehide', () => { flush({ keepalive: true }); });

    // halt stops this page with a notice; the app uses it when another page takes over the sub-site. halted tells
    // whether the page was stopped: from then on the app draws nothing behind the notice and reads no more of the
    // WhatsApp feed, since nothing done on a stopped page could be saved (plan 072).
    let sharedFetchedAt = sharedLoaded ? Date.now() : 0, sharedInflight = null;
    async function refreshShared(force = false) {
      if (stopped) return shared;
      if (!force && sharedFetchedAt && Date.now() - sharedFetchedAt < 60000) return shared;
      if (sharedInflight) return sharedInflight;
      sharedInflight = (async () => {
        try {
          const prevVersion = shared.version;
          const res = await request('/api/site/shared', { timeout: SAVE_TIMEOUT });
          if (res.status === 200 && res.body && typeof res.body === 'object') {
            sharedFetchedAt = Date.now();
            Object.assign(shared, {
              version: res.body.version || 0,
              priceList: res.body.priceList || null,
              quickReplies: Array.isArray(res.body.quickReplies) ? res.body.quickReplies : [],
              tagGroups: Array.isArray(res.body.tagGroups) ? res.body.tagGroups : [],
              personas: Array.isArray(res.body.personas) ? res.body.personas : [],
              defaultPersona: typeof res.body.defaultPersona === 'string' ? res.body.defaultPersona : '',
              aiConfig: res.body.aiConfig && typeof res.body.aiConfig === 'object' ? res.body.aiConfig : null,
            });
            if (shared.version !== prevVersion) window.dispatchEvent(new CustomEvent('wa-shared-updated'));
          } else if (res.status === 304) {
            sharedFetchedAt = Date.now();
          }
        } catch {}
        finally { sharedInflight = null; }
        return shared;
      })();
      return sharedInflight;
    }
    let catalogFetchedAt = catalogLoaded ? Date.now() : 0, catalogInflight = null;
    async function refreshCatalog(force = false) {
      if (stopped) return catalog;
      if (!force && catalogFetchedAt && Date.now() - catalogFetchedAt < 60000) return catalog;
      if (catalogInflight) return catalogInflight;
      catalogInflight = (async () => {
        try {
          const prevVer = catalog.snapshotVersion || '';
          const prevSync = catalog.syncedAt || '';
          const res = force
            ? await request('/api/crm/catalog/sync', { method: 'POST', timeout: 20000, body: { force: true } })
            : await request('/api/crm/catalog/snapshot', { timeout: SAVE_TIMEOUT });
          if (res.status === 200 && res.body && typeof res.body === 'object') {
            catalogFetchedAt = Date.now();
            Object.assign(catalog, res.body);
            if (force || catalog.snapshotVersion !== prevVer || catalog.syncedAt !== prevSync) {
              window.dispatchEvent(new CustomEvent('wa-catalog-updated', { detail: { force, degraded: Boolean(res.body.degraded), error: res.body.error || '' } }));
            }
          }
        } catch (err) {
          if (force) return { ...catalog, degraded: true, error: err?.message || '同步失败' };
        } finally {
          catalogInflight = null;
        }
        return catalog;
      })();
      return catalogInflight;
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && !stopped) {
        refreshShared(false);
        refreshCatalog(false);
        pullRemoteChanges();
      }
    });
    window.addEventListener('focus', () => {
      if (!stopped && !document.hidden) pullRemoteChanges();
    });
    remoteSyncTimer = setInterval(() => {
      if (!stopped && !document.hidden && !saving && !pulling) pullRemoteChanges();
    }, REMOTE_SYNC_MS);
    window.WA_SITE = { user, site, data, save, idle, flushNow, signOut, halt: stop, halted: () => stopped, purge };
    window.WA_SITE.shared = shared;
    window.WA_SITE.refreshShared = refreshShared;
    window.WA_SITE.catalog = catalog;
    window.WA_SITE.refreshCatalog = refreshCatalog;
    window.WA_SITE.syncNow = () => pullRemoteChanges();
    window.WA_SITE.reloadFullData = () => reloadFullData();
    $('#subsite-login').hidden = true;
    $('#app-shell').hidden = false;
    $('.skip-link').hidden = false;
    $('.fid-sign-out').title = `已登录：${user.name}（${user.username}）`;
    window.WA_NOTIFY?.mount(document.querySelector('[data-wa-notify-host="app"]'));
    refreshSsoStatus({ forLogin: false });
    syncBridgeButtons();
    window.WA_START();
    // A new sub-site, or one with a new member entry, is saved right away.
    save(data);
    scheduleTextFonts();
  }

  let signingIn = false;
  screen.signIn.addEventListener('submit', async event => {
    event.preventDefault();
    if (signingIn) return;
    const form = screen.signIn, username = form.elements.username.value.trim(), password = form.elements.password.value;
    if (TECH_ENDPOINT) {
      if (!password) return fail(form, '请输入运维密码。');
    } else if (!username) {
      return fail(form, '请输入用户名。');
    } else if (!password && !(ssoState.configured && ssoState.hasAnyEnabled)) {
      return fail(form, '请输入用户名和密码。');
    }
    signingIn = true;
    busy(form, true);
    let answer;
    try {
      answer = await request('/api/auth/login', { method: 'POST', body: TECH_ENDPOINT ? { password } : { username, password } });
      if (answer.status === 200) {
        await begin();
        return;
      }
      if (!TECH_ENDPOINT && answer.status === 403 && answer.body?.redirectTo && (answer.body.error === 'sso-required' || answer.body.error === 'sso-enroll-required')) {
        screen.notice.textContent = answer.body.error === 'sso-enroll-required'
          ? '该账号首次启用通行密钥，正在跳转独立认证中心绑定 Apple Passkey…'
          : '该账号已强制开启通行密钥认证，正在跳转独立认证中心…';
        screen.notice.hidden = false;
        location.assign(answer.body.redirectTo);
        return;
      }
    } catch {
      answer = { status: 0, body: {} };
    } finally {
      signingIn = false;
      busy(form, false);
    }
    form.elements.password.value = '';
    form.elements.password.focus();
    if (answer.status === 400 && answer.body?.error === 'password-required') return fail(form, '请输入密码。');
    if (answer.status === 403 && answer.body?.error === 'sso-enroll-password-required') return fail(form, '该账号已开启通行密钥但尚未绑定设备，请先输入一次原密码验证身份后将自动跳转绑定。');
    if (answer.status === 503 && answer.body?.error === 'sso-unavailable') return fail(form, answer.body.message || '该账号已强制开启 SSO，但独立认证服务暂不可达，请联系运维处理。');
    if (answer.status === 429) return fail(form, `尝试次数过多，请 ${Math.max(1, Math.ceil((answer.body.retryAfter || 60) / 60))} 分钟后再试。`);
    if (answer.status === 403 && TECH_ENDPOINT) return fail(form, '该入口仅限 Tech 运维与管理员账号，不会影响您的正常业务登录。');
    if (answer.status === 401) return fail(form, TECH_ENDPOINT ? '运维密码不正确。' : '用户名或密码不正确。');
    return fail(form, '暂时无法登录，请稍后再试。');
  });

  screen.password.addEventListener('submit', async event => {
    event.preventDefault();
    if (signingIn) return;
    const form = screen.password, current = form.elements.current.value, next = form.elements.next.value;
    if (next.length < 8) return fail(form, '新密码至少 8 位。');
    if (next !== form.elements.repeat.value) return fail(form, '两次输入的新密码不一致。');
    signingIn = true;
    busy(form, true);
    let answer;
    try {
      answer = await request('/api/auth/password', { method: 'POST', body: { current, next } });
      if (answer.status === 200) {
        await begin();
        return;
      }
    } catch {
      answer = { status: 0, body: {} };
    } finally {
      signingIn = false;
      busy(form, false);
    }
    if (answer.status === 401) return fail(form, '当前密码不正确。');
    if (answer.status === 400) return fail(form, '新密码至少 8 位，且不能与当前密码相同。');
    return fail(form, '暂时无法修改密码，请稍后再试。');
  });

  screen.leave.addEventListener('click', async () => {
    if (!screen.leave.dataset.reload) await request('/api/auth/logout', { method: 'POST', body: {} }).catch(() => {});
    window.WA_ROUTER?.replace(TECH_ENDPOINT ? '/tech' : '/login', { silent: true });
    location.reload();
  });

  // In-app lightbox preview for chat images/stickers (both agent and supervisor views) and material images.
  (function installImageLightbox() {
    let dlg = null;
    const st = { items: [], index: 0, scale: 1, rotate: 0, tx: 0, ty: 0, dragging: false, moved: false, startX: 0, startY: 0, baseTx: 0, baseTy: 0 };

    const downloadHref = url => {
      if (!url) return '';
      if (/[?&]download=1\b/.test(url)) return url;
      return url + (url.includes('?') ? '&download=1' : '?download=1');
    };
    const clampScale = value => Math.min(4, Math.max(0.5, Math.round(value * 100) / 100));

    function ensureDialog() {
      if (dlg) return dlg;
      dlg = document.createElement('dialog');
      dlg.id = 'wa-lightbox';
      dlg.className = 'wa-lightbox';
      dlg.setAttribute('aria-label', '图片预览');
      dlg.innerHTML =
        '<div class="wa-lb-bar">' +
          '<div class="wa-lb-title"><span class="wa-lb-count"></span><span class="wa-lb-label">图片预览</span></div>' +
          '<div class="wa-lb-actions">' +
            '<button type="button" class="wa-lb-btn" data-lb="out" title="缩小 (-)" aria-label="缩小"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="8" y1="11" x2="14" y2="11"/></svg></button>' +
            '<button type="button" class="wa-lb-zoom-val" data-lb="reset" title="重置缩放 (0)">100%</button>' +
            '<button type="button" class="wa-lb-btn" data-lb="in" title="放大 (+)" aria-label="放大"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg></button>' +
            '<button type="button" class="wa-lb-btn" data-lb="rotate" title="旋转 90° (R)" aria-label="旋转 90 度"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg></button>' +
            '<a class="wa-lb-btn wa-lb-download" download title="下载原图" aria-label="下载原图"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg></a>' +
            '<button type="button" class="wa-lb-btn wa-lb-close" data-lb="close" title="关闭 (Esc)" aria-label="关闭预览"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>' +
          '</div>' +
        '</div>' +
        '<div class="wa-lb-stage">' +
          '<button type="button" class="wa-lb-nav wa-lb-prev" data-lb="prev" title="上一张 (←)" aria-label="上一张"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="15 18 9 12 15 6"/></svg></button>' +
          '<img class="wa-lb-img" alt="图片预览" draggable="false">' +
          '<button type="button" class="wa-lb-nav wa-lb-next" data-lb="next" title="下一张 (→)" aria-label="下一张"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="9 18 15 12 9 6"/></svg></button>' +
        '</div>' +
        '<div class="wa-lb-caption" hidden></div>' +
        '<div class="wa-lb-mob-dock" aria-label="图片快捷操作">' +
          '<button type="button" class="wa-lb-dock-btn wa-lb-dock-nav" data-lb="prev" aria-label="上一张"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="15 18 9 12 15 6"/></svg></button>' +
          '<button type="button" class="wa-lb-dock-btn wa-lb-dock-zoom" data-lb="toggleZoom" aria-label="缩放图片"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg><span class="wa-lb-dock-zoom-lbl">放大</span></button>' +
          '<button type="button" class="wa-lb-dock-btn" data-lb="rotate" aria-label="旋转 90 度"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg><span>旋转</span></button>' +
          '<a class="wa-lb-dock-btn wa-lb-download" download aria-label="保存原图"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg><span>保存</span></a>' +
          '<button type="button" class="wa-lb-dock-btn wa-lb-dock-nav" data-lb="next" aria-label="下一张"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="9 18 15 12 9 6"/></svg></button>' +
        '</div>';
      document.body.appendChild(dlg);

      const img = dlg.querySelector('.wa-lb-img');
      const stage = dlg.querySelector('.wa-lb-stage');
      let lbBackdropDown = null;

      function clampPan() {
        if (st.scale <= 1.02) { st.tx = 0; st.ty = 0; return; }
        const sr = stage.getBoundingClientRect();
        const iw = img.offsetWidth || sr.width;
        const ih = img.offsetHeight || sr.height;
        const rotated = st.rotate % 180 !== 0;
        const bw = (rotated ? ih : iw) * st.scale;
        const bh = (rotated ? iw : ih) * st.scale;
        const maxX = Math.max(0, (bw - sr.width) / 2 + 28);
        const maxY = Math.max(0, (bh - sr.height) / 2 + 28);
        st.tx = Math.max(-maxX, Math.min(maxX, st.tx));
        st.ty = Math.max(-maxY, Math.min(maxY, st.ty));
      }

      function zoomAround(nextScale, clientX, clientY) {
        const clamped = clampScale(nextScale);
        if (clamped <= 1.02) {
          st.scale = 1;
          st.tx = 0;
          st.ty = 0;
          applyTransform();
          return;
        }
        const sr = stage.getBoundingClientRect();
        const cx = sr.left + sr.width / 2;
        const cy = sr.top + sr.height / 2;
        const ratio = clamped / (st.scale || 1);
        st.tx = (clientX - cx) - ((clientX - cx) - st.tx) * ratio;
        st.ty = (clientY - cy) - ((clientY - cy) - st.ty) * ratio;
        st.scale = clamped;
        clampPan();
        applyTransform();
      }

      dlg.addEventListener('pointerdown', event => {
        if (event.pointerType === 'touch') return;
        lbBackdropDown = event.button === 0 && (event.target === stage || event.target === dlg)
          ? { x: event.clientX, y: event.clientY }
          : null;
      });
      dlg.addEventListener('pointercancel', () => { lbBackdropDown = null; });
      dlg.addEventListener('click', event => {
        const down = lbBackdropDown;
        lbBackdropDown = null;
        const btn = event.target.closest?.('[data-lb]');
        if (btn) {
          const act = btn.dataset.lb;
          if (act === 'close') dlg.close();
          else if (act === 'in') setZoom(st.scale + 0.25);
          else if (act === 'out') setZoom(st.scale - 0.25);
          else if (act === 'toggleZoom') {
            if (st.scale > 1.08) { st.scale = 1; st.tx = 0; st.ty = 0; applyTransform(); }
            else setZoom(2.2);
          }
          else if (act === 'reset') { st.scale = 1; st.rotate = 0; st.tx = 0; st.ty = 0; applyTransform(); }
          else if (act === 'rotate') { st.rotate = (st.rotate + 90) % 360; clampPan(); applyTransform(); }
          else if (act === 'prev') showAt(st.index - 1);
          else if (act === 'next') showAt(st.index + 1);
          return;
        }
        if (down && (event.target === stage || event.target === dlg) && Math.hypot(event.clientX - down.x, event.clientY - down.y) <= 8) {
          if (st.moved) { st.moved = false; return; }
          dlg.close();
        }
      });

      img.addEventListener('dblclick', event => {
        event.preventDefault();
        if (st.scale > 1.05) { st.scale = 1; st.tx = 0; st.ty = 0; applyTransform(); }
        else zoomAround(2.2, event.clientX, event.clientY);
      });

      stage.addEventListener('wheel', event => {
        event.preventDefault();
        setZoom(st.scale + (event.deltaY < 0 ? 0.2 : -0.2));
      }, { passive: false });

      img.addEventListener('pointerdown', event => {
        if (event.pointerType === 'touch' || event.button !== 0 || st.scale <= 1) return;
        st.dragging = true;
        st.moved = false;
        st.startX = event.clientX;
        st.startY = event.clientY;
        st.baseTx = st.tx;
        st.baseTy = st.ty;
        img.classList.add('is-dragging');
        img.setPointerCapture?.(event.pointerId);
      });
      img.addEventListener('pointermove', event => {
        if (!st.dragging || event.pointerType === 'touch') return;
        const dx = event.clientX - st.startX, dy = event.clientY - st.startY;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) st.moved = true;
        st.tx = st.baseTx + dx;
        st.ty = st.baseTy + dy;
        clampPan();
        applyTransform();
      });
      const stopDrag = () => {
        if (!st.dragging) return;
        st.dragging = false;
        img.classList.remove('is-dragging');
      };
      img.addEventListener('pointerup', stopDrag);
      img.addEventListener('pointercancel', stopDrag);

      // Native mobile multi-touch gesture engine:
      // 2-finger pinch-to-zoom, 1-finger pan when zoomed, double-tap zoom, swipe-down to dismiss, swipe left/right to browse.
      let touchMode = null; // 'pinch' | 'pan' | 'drag'
      let pinchStart = null;
      let dragStart = null;
      let dragAxis = null; // 'dismiss' | 'swipe'
      let lastTap = { time: 0, x: 0, y: 0 };

      const resetDismissVisual = () => {
        dlg.style.removeProperty('--lb-bg-alpha');
      };

      stage.addEventListener('touchstart', event => {
        if (event.target.closest?.('[data-lb]')) return;
        if (event.touches.length === 2) {
          event.preventDefault();
          const [t1, t2] = event.touches;
          touchMode = 'pinch';
          dragStart = null;
          dragAxis = null;
          resetDismissVisual();
          img.classList.add('is-dragging');
          pinchStart = {
            dist: Math.max(10, Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY)),
            midX: (t1.clientX + t2.clientX) / 2,
            midY: (t1.clientY + t2.clientY) / 2,
            scale: st.scale,
            tx: st.tx,
            ty: st.ty,
          };
          return;
        }
        if (event.touches.length === 1) {
          const t = event.touches[0];
          dragAxis = null;
          dragStart = {
            x: t.clientX,
            y: t.clientY,
            baseTx: st.tx,
            baseTy: st.ty,
            moved: false,
            onImg: event.target === img,
            onBg: event.target === stage || event.target === dlg,
          };
          touchMode = st.scale > 1.05 ? 'pan' : 'drag';
          img.classList.add('is-dragging');
        }
      }, { passive: false });

      stage.addEventListener('touchmove', event => {
        if (touchMode === 'pinch' && event.touches.length === 2 && pinchStart) {
          event.preventDefault();
          const [t1, t2] = event.touches;
          const dist = Math.max(10, Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY));
          const midX = (t1.clientX + t2.clientX) / 2;
          const midY = (t1.clientY + t2.clientY) / 2;
          const nextScale = Math.min(4, Math.max(0.85, pinchStart.scale * (dist / pinchStart.dist)));
          const sr = stage.getBoundingClientRect();
          const cx = sr.left + sr.width / 2;
          const cy = sr.top + sr.height / 2;
          const ratio = nextScale / pinchStart.scale;
          st.scale = nextScale;
          st.tx = (midX - cx) - ((pinchStart.midX - cx) - pinchStart.tx) * ratio;
          st.ty = (midY - cy) - ((pinchStart.midY - cy) - pinchStart.ty) * ratio;
          applyTransform();
          return;
        }
        if (event.touches.length !== 1 || !dragStart) return;
        const t = event.touches[0];
        const dx = t.clientX - dragStart.x;
        const dy = t.clientY - dragStart.y;
        if (Math.hypot(dx, dy) > 8) dragStart.moved = true;

        if (touchMode === 'pan') {
          event.preventDefault();
          st.tx = dragStart.baseTx + dx;
          st.ty = dragStart.baseTy + dy;
          clampPan();
          applyTransform();
          return;
        }
        if (touchMode === 'drag') {
          if (!dragAxis && (Math.abs(dx) > 12 || Math.abs(dy) > 12)) {
            if (dy > 12 && dy > Math.abs(dx) * 1.1) dragAxis = 'dismiss';
            else if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.1 && st.items.length > 1) dragAxis = 'swipe';
          }
          if (dragAxis === 'dismiss') {
            event.preventDefault();
            const pull = Math.max(0, dy);
            const shrink = Math.max(0.82, 1 - pull / 900);
            const alpha = Math.max(0.2, 0.92 - pull / 320);
            dlg.style.setProperty('--lb-bg-alpha', alpha.toFixed(2));
            img.style.transform = `translate(${dx * 0.25}px, ${pull}px) scale(${shrink}) rotate(${st.rotate}deg)`;
          } else if (dragAxis === 'swipe') {
            event.preventDefault();
            const atEdge = (dx > 0 && st.index === 0) || (dx < 0 && st.index === st.items.length - 1);
            img.style.transform = `translate(${atEdge ? dx * 0.3 : dx}px, 0px) scale(1) rotate(${st.rotate}deg)`;
          }
        }
      }, { passive: false });

      stage.addEventListener('touchend', event => {
        if (touchMode === 'pinch') {
          if (event.touches.length < 2) {
            img.classList.remove('is-dragging');
            pinchStart = null;
            touchMode = null;
            if (st.scale < 1.06) { st.scale = 1; st.tx = 0; st.ty = 0; }
            else { st.scale = clampScale(st.scale); clampPan(); }
            applyTransform();
          }
          return;
        }
        if (!dragStart || !event.changedTouches.length) {
          img.classList.remove('is-dragging');
          touchMode = null;
          return;
        }
        const t = event.changedTouches[0];
        const dx = t.clientX - dragStart.x;
        const dy = t.clientY - dragStart.y;
        const info = dragStart;
        const axis = dragAxis;
        dragStart = null;
        dragAxis = null;
        touchMode = null;
        img.classList.remove('is-dragging');
        resetDismissVisual();

        if (axis === 'dismiss') {
          if (dy > 85) { dlg.close(); return; }
          applyTransform();
          return;
        }
        if (axis === 'swipe') {
          if (dx < -54 && st.index < st.items.length - 1) { showAt(st.index + 1); return; }
          if (dx > 54 && st.index > 0) { showAt(st.index - 1); return; }
          applyTransform();
          return;
        }
        if (!info.moved) {
          if (info.onBg) {
            event.preventDefault();
            dlg.close();
            return;
          }
          if (info.onImg) {
            const now = Date.now();
            if (now - lastTap.time < 280 && Math.hypot(t.clientX - lastTap.x, t.clientY - lastTap.y) < 32) {
              event.preventDefault();
              lastTap = { time: 0, x: 0, y: 0 };
              if (st.scale > 1.08) { st.scale = 1; st.tx = 0; st.ty = 0; applyTransform(); }
              else zoomAround(2.4, t.clientX, t.clientY);
            } else {
              lastTap = { time: now, x: t.clientX, y: t.clientY };
            }
          }
        } else if (st.scale > 1) {
          clampPan();
          applyTransform();
        }
      }, { passive: false });

      stage.addEventListener('touchcancel', () => {
        touchMode = null;
        pinchStart = null;
        dragStart = null;
        dragAxis = null;
        img.classList.remove('is-dragging');
        resetDismissVisual();
        applyTransform();
      });

      dlg.addEventListener('keydown', event => {
        if (event.key === 'ArrowLeft') { event.preventDefault(); showAt(st.index - 1); }
        else if (event.key === 'ArrowRight') { event.preventDefault(); showAt(st.index + 1); }
        else if (event.key === '+' || event.key === '=') { event.preventDefault(); setZoom(st.scale + 0.25); }
        else if (event.key === '-') { event.preventDefault(); setZoom(st.scale - 0.25); }
        else if (event.key === '0') { event.preventDefault(); st.scale = 1; st.rotate = 0; st.tx = 0; st.ty = 0; applyTransform(); }
        else if (event.key === 'r' || event.key === 'R') { event.preventDefault(); st.rotate = (st.rotate + 90) % 360; applyTransform(); }
      });

      dlg.addEventListener('close', () => {
        st.dragging = false;
        img.classList.remove('is-dragging');
      });

      return dlg;
    }

    function applyTransform() {
      if (!dlg) return;
      const img = dlg.querySelector('.wa-lb-img');
      const zoomEl = dlg.querySelector('.wa-lb-zoom-val');
      const mobZoomLbl = dlg.querySelector('.wa-lb-dock-zoom-lbl');
      if (st.scale <= 1) { st.tx = 0; st.ty = 0; }
      img.style.transform = `translate(${st.tx}px, ${st.ty}px) scale(${st.scale}) rotate(${st.rotate}deg)`;
      img.classList.toggle('is-zoomed', st.scale > 1);
      if (zoomEl) zoomEl.textContent = `${Math.round(st.scale * 100)}%`;
      if (mobZoomLbl) mobZoomLbl.textContent = st.scale > 1.08 ? `${Math.round(st.scale * 100)}% 复原` : '放大';
    }
    function setZoom(next) {
      st.scale = clampScale(next);
      if (st.scale <= 1) { st.tx = 0; st.ty = 0; }
      applyTransform();
    }
    function showAt(idx) {
      if (!st.items.length || idx < 0 || idx >= st.items.length) return;
      st.index = idx;
      st.scale = 1;
      st.rotate = 0;
      st.tx = 0;
      st.ty = 0;
      const item = st.items[idx];
      const img = dlg.querySelector('.wa-lb-img');
      const countEl = dlg.querySelector('.wa-lb-count');
      const labelEl = dlg.querySelector('.wa-lb-label');
      const capEl = dlg.querySelector('.wa-lb-caption');
      const prevBtns = dlg.querySelectorAll('[data-lb="prev"]');
      const nextBtns = dlg.querySelectorAll('[data-lb="next"]');
      img.src = item.url;
      img.alt = item.alt || '图片';
      if (countEl) {
        countEl.textContent = st.items.length > 1 ? `${idx + 1} / ${st.items.length}` : '';
        countEl.hidden = st.items.length <= 1;
      }
      if (labelEl) labelEl.textContent = item.alt || '图片预览';
      const dlHref = downloadHref(item.url);
      for (const dlEl of dlg.querySelectorAll('.wa-lb-download')) dlEl.href = dlHref;
      if (capEl) {
        capEl.textContent = item.caption || '';
        capEl.hidden = !item.caption;
      }
      for (const prevBtn of prevBtns) { prevBtn.hidden = st.items.length <= 1; prevBtn.disabled = idx <= 0; }
      for (const nextBtn of nextBtns) { nextBtn.hidden = st.items.length <= 1; nextBtn.disabled = idx >= st.items.length - 1; }
      applyTransform();
    }

    function captionFor(node) {
      const bubble = node.closest?.('.message-bubble, .fid-master-bubble');
      const textEl = bubble?.querySelector('.message-text');
      if (!textEl) return '';
      const clone = textEl.cloneNode(true);
      clone.querySelectorAll('.message-meta').forEach(el => el.remove());
      return clone.textContent.replace(/\s+/g, ' ').trim().slice(0, 200);
    }

    document.addEventListener('click', event => {
      const trigger = event.target.closest?.('[data-wa-lightbox]');
      const matImg = !trigger && event.target.tagName === 'IMG' && event.target.closest?.('.mat-preview-media') ? event.target : null;
      if (!trigger && !matImg) return;
      event.preventDefault();
      event.stopPropagation();
      const box = ensureDialog();
      if (trigger) {
        const listRoot = trigger.closest('#messages, #master-messages');
        const nodes = listRoot ? [...listRoot.querySelectorAll('[data-wa-lightbox]')] : [trigger];
        st.items = nodes.map(el => ({
          url: el.dataset.waLightbox || el.querySelector('img')?.getAttribute('src') || '',
          alt: el.dataset.waLightboxAlt || el.querySelector('img')?.alt || '图片',
          caption: captionFor(el),
        })).filter(it => it.url);
        const at = Math.max(0, nodes.indexOf(trigger));
        if (!st.items.length) return;
        showAt(Math.min(at, st.items.length - 1));
      } else {
        const url = matImg.currentSrc || matImg.getAttribute('src') || '';
        if (!url) return;
        st.items = [{ url, alt: matImg.alt || '图片', caption: matImg.alt || '' }];
        showAt(0);
      }
      if (!box.open) box.showModal();
    }, true);
  })();

  // Global site-wide display & scheduling timezone controller (6 switchable regions, 3 quick shortcuts, UTC±N, auto DST).
  (function installTimezoneController() {
    const STORAGE_KEY = 'wa-scrm-tz';
    const ALL_ZONES = [
      { id: 'Asia/Shanghai', label: '北京时间', short: '北京', fixed: true, home: true },
      { id: 'America/Los_Angeles', label: '美西时间', short: '美西', fixed: false },
      { id: 'America/Denver', label: '美山时间', short: '美山', fixed: false },
      { id: 'America/Chicago', label: '美中时间', short: '美中', fixed: false },
      { id: 'America/New_York', label: '美东时间', short: '美东', fixed: false },
      { id: 'America/Puerto_Rico', label: '波多黎各时间', short: '波多黎各', fixed: true },
    ];
    const QUICK_ZONES = [ALL_ZONES[0], ALL_ZONES[1], ALL_ZONES[4]];
    const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
    const WEEKDAY_IDX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    const dtfCache = new Map();
    const validZone = id => (ALL_ZONES.some(z => z.id === id) ? id : ALL_ZONES[0].id);

    let activeZone = ALL_ZONES[0].id;
    try { activeZone = validZone(localStorage.getItem(STORAGE_KEY) || ALL_ZONES[0].id); } catch {}

    const getDtf = tz => {
      let fmt = dtfCache.get(tz);
      if (!fmt) {
        fmt = new Intl.DateTimeFormat('en-US', {
          timeZone: tz,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hourCycle: 'h23',
          weekday: 'short',
        });
        dtfCache.set(tz, fmt);
      }
      return fmt;
    };
    const parts = (ms = Date.now(), tz = activeZone) => {
      const t = ms instanceof Date ? ms.getTime() : Number(ms);
      const list = getDtf(tz).formatToParts(new Date(Number.isFinite(t) ? t : Date.now()));
      let year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0, weekday = 0;
      for (const p of list) {
        if (p.type === 'year') year = Number(p.value);
        else if (p.type === 'month') month = Number(p.value);
        else if (p.type === 'day') day = Number(p.value);
        else if (p.type === 'hour') hour = Number(p.value) % 24;
        else if (p.type === 'minute') minute = Number(p.value);
        else if (p.type === 'second') second = Number(p.value);
        else if (p.type === 'weekday') weekday = WEEKDAY_IDX[p.value] ?? 0;
      }
      return { year, month, day, hour, minute, second, weekday };
    };
    const offset = (ms = Date.now(), tz = activeZone) => {
      const t = ms instanceof Date ? ms.getTime() : Number(ms);
      const p = parts(t, tz);
      return Math.round((t - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)) / 60000);
    };
    const wallToUtc = (year, month, day, hour, minute, second, msPart, tz = activeZone) => {
      const guess = Date.UTC(year, month - 1, day, hour, minute, second, msPart);
      const off1 = offset(guess, tz);
      let utc = guess + off1 * 60000;
      const off2 = offset(utc, tz);
      if (off2 !== off1) utc = guess + off2 * 60000;
      return utc;
    };
    const abbr = (ms = Date.now(), tz = activeZone) => {
      const off = offset(ms, tz);
      const hrs = -off / 60;
      return hrs >= 0 ? `UTC+${hrs}` : `UTC-${Math.abs(hrs)}`;
    };
    const clock = (ms = Date.now(), tz = activeZone) => {
      const t = ms instanceof Date ? ms.getTime() : Number(ms);
      if (!Number.isFinite(t)) return '';
      const p = parts(t, tz);
      return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
    };
    const day = (ms = Date.now(), tz = activeZone) => {
      const t = ms instanceof Date ? ms.getTime() : Number(ms);
      if (!Number.isFinite(t)) return '';
      const p = parts(t, tz);
      return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
    };
    const prevDay = (ms = Date.now(), tz = activeZone) => {
      const t = ms instanceof Date ? ms.getTime() : Number(ms);
      if (!Number.isFinite(t)) return '';
      const p = parts(t, tz);
      const d = new Date(Date.UTC(p.year, p.month - 1, p.day - 1));
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    };
    const dayWord = (ms, now = Date.now(), tz = activeZone) => {
      const d = day(ms, tz);
      if (!d) return '';
      if (d === day(now, tz)) return '今天';
      if (d === prevDay(now, tz)) return '昨天';
      return d;
    };
    const dateTime = (value, tz = activeZone) => {
      if (!value) return '—';
      const t = value instanceof Date ? value.getTime() : (typeof value === 'number' ? value : Date.parse(value));
      if (!Number.isFinite(t)) return String(value);
      const p = parts(t, tz);
      return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
    };
    const fullDate = (ms = Date.now(), tz = activeZone) => {
      const p = parts(ms, tz);
      return `${p.year}年${p.month}月${p.day}日星期${WEEKDAYS[p.weekday]}`;
    };
    const info = () => ALL_ZONES.find(z => z.id === activeZone) || ALL_ZONES[0];
    const quickIndex = () => QUICK_ZONES.findIndex(z => z.id === activeZone);

    let popEl = null, popBackdrop = null, popAnchor = null, popPinned = false, popTimer = 0, popHideTimer = 0;
    const isMobileTz = () => window.matchMedia('(max-width: 760px)').matches;

    const formatFullTs = (ms, tz) => {
      const p = parts(ms, tz);
      return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}:${String(p.second).padStart(2, '0')}`;
    };
    const metaParts = (ms, z) => {
      const utc = abbr(ms, z.id);
      if (z.fixed) return [utc, '全年恒定'];
      const p = parts(ms, z.id);
      const winterOff = offset(Date.UTC(p.year, 0, 15, 12), z.id);
      return [utc, offset(ms, z.id) < winterOff ? '夏令时' : '冬令时'];
    };
    const phaseOf = (z, hour) => {
      if (z.home) return ['国内作业时段', 'home'];
      if (hour < 6) return ['深夜休息', 'night'];
      if (hour < 9) return ['清晨刚醒', 'morning'];
      if (hour < 18) return ['日间活跃', 'active'];
      if (hour < 22) return ['晚间黄金', 'prime'];
      return ['睡前时段', 'late'];
    };

    function renderPop() {
      if (!popEl || popEl.hidden) return;
      const now = Date.now();
      const mobile = isMobileTz();
      popEl.classList.toggle('is-sheet', mobile);
      const sheetHead = mobile
        ? '<div class="wa-tz-sheet-head"><span class="wa-sheet-handle" aria-hidden="true"></span><div class="wa-tz-sheet-title"><strong>选择显示时区</strong><small>消息与跟进时间实时同步换算</small></div><button type="button" class="wa-tz-sheet-close" data-wa-tz-close="1">完成</button></div>'
        : '';
      const rows = ALL_ZONES.map(z => {
        const p = parts(now, z.id);
        const [phaseText, phaseTone] = phaseOf(z, p.hour);
        const [utc, dstLabel] = metaParts(now, z);
        const active = z.id === activeZone;
        return `<button type="button" class="wa-tz-row is-pickable${active ? ' is-active' : ''}" data-wa-tz="${z.id}" title="点击切换全站至${z.label}（${utc}）">` +
          `<span class="wa-tz-r-name"><i class="wa-tz-dot" aria-hidden="true"></i><span>${z.short}</span></span>` +
          `<span class="wa-tz-r-dt">${formatFullTs(now, z.id)}</span>` +
          `<span class="wa-tz-r-meta"><span class="wa-tz-r-utc">${utc}</span><span class="wa-tz-r-sep" aria-hidden="true">·</span><span class="wa-tz-r-dst">${dstLabel}</span></span>` +
          `<span class="wa-tz-r-phase is-${phaseTone}">${phaseText}</span>` +
        `</button>`;
      }).join('');
      popEl.innerHTML = `${sheetHead}<div class="wa-tz-rows">${rows}</div>`;
    }
    function positionPop(anchor) {
      if (!popEl || !anchor) return;
      if (isMobileTz()) {
        popEl.style.top = '';
        popEl.style.left = '';
        popEl.style.minWidth = '';
        return;
      }
      const host = anchor.closest('[data-wa-tz-host]') || anchor;
      const hRect = host.getBoundingClientRect();
      const aRect = anchor.getBoundingClientRect();
      popEl.style.top = `${Math.round(Math.max(aRect.bottom, hRect.bottom) + 6)}px`;
      popEl.style.minWidth = `${Math.round(hRect.width)}px`;
      const width = popEl.offsetWidth || 452;
      const left = Math.max(12, Math.min(window.innerWidth - width - 12, Math.round(hRect.right - width)));
      popEl.style.left = `${left}px`;
    }
    function ensurePop() {
      if (popEl) return popEl;
      popBackdrop = document.createElement('div');
      popBackdrop.id = 'wa-tz-backdrop';
      popBackdrop.className = 'wa-sheet-backdrop';
      popBackdrop.hidden = true;
      popBackdrop.addEventListener('click', () => closePop());
      document.body.appendChild(popBackdrop);
      popEl = document.createElement('div');
      popEl.id = 'wa-tz-pop';
      popEl.className = 'wa-tz-pop';
      popEl.setAttribute('role', 'dialog');
      popEl.setAttribute('aria-label', '多时区实时对照');
      popEl.hidden = true;
      popEl.addEventListener('pointerenter', event => { if (event.pointerType === 'mouse') clearTimeout(popHideTimer); });
      popEl.addEventListener('pointerleave', event => { if (event.pointerType === 'mouse' && !popPinned) scheduleHidePop(); });
      document.body.appendChild(popEl);
      return popEl;
    }
    function openPop(anchor, pin = false) {
      clearTimeout(popHideTimer);
      const box = ensurePop();
      popAnchor = anchor;
      if (pin || isMobileTz()) popPinned = true;
      box.hidden = false;
      if (popBackdrop) popBackdrop.hidden = !isMobileTz();
      renderPop();
      positionPop(anchor);
      for (const el of document.querySelectorAll('[data-wa-tz-clock]')) {
        const isCurrent = el === anchor;
        el.classList.toggle('is-open', isCurrent);
        el.setAttribute('aria-expanded', isCurrent ? 'true' : 'false');
      }
      if (!popTimer) popTimer = setInterval(renderPop, 1000);
    }
    function closePop() {
      clearTimeout(popHideTimer);
      clearInterval(popTimer);
      popTimer = 0;
      popPinned = false;
      popAnchor = null;
      if (popEl) popEl.hidden = true;
      if (popBackdrop) popBackdrop.hidden = true;
      for (const el of document.querySelectorAll('[data-wa-tz-clock]')) {
        el.classList.remove('is-open');
        el.setAttribute('aria-expanded', 'false');
      }
    }
    function scheduleHidePop() {
      clearTimeout(popHideTimer);
      popHideTimer = setTimeout(() => { if (!popPinned) closePop(); }, 160);
    }

    function syncHost(host) {
      if (!host) return;
      if (!host.querySelector('.wa-tz-slider')) {
        host.innerHTML =
          '<button type="button" class="wa-tz-clock" data-wa-tz-clock aria-haspopup="true" aria-expanded="false" title="展开多时区实时对照与切换">' +
            '<svg class="wa-tz-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>' +
            '<span class="wa-tz-zone"></span>' +
            '<strong class="wa-tz-now"></strong>' +
            '<span class="wa-tz-abbr"></span>' +
            '<svg class="wa-tz-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>' +
          '</button>' +
          `<div class="wa-tz-slider" role="radiogroup" aria-label="常用时区快捷切换" data-index="${quickIndex()}">` +
            '<span class="wa-tz-thumb" aria-hidden="true"></span>' +
            QUICK_ZONES.map(z => `<button type="button" class="wa-tz-opt" role="radio" aria-checked="false" data-wa-tz="${z.id}"><span class="wa-tz-full">${z.label}</span><span class="wa-tz-short">${z.short}</span></button>`).join('') +
          '</div>';
      }
      const qIdx = quickIndex(), now = Date.now(), ab = abbr(now), tm = clock(now), cur = info();
      const slider = host.querySelector('.wa-tz-slider');
      if (slider) slider.dataset.index = String(qIdx);
      for (const btn of host.querySelectorAll('.wa-tz-opt')) {
        const on = btn.dataset.waTz === activeZone;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-checked', on ? 'true' : 'false');
      }
      const zoneEl = host.querySelector('.wa-tz-zone');
      if (zoneEl) zoneEl.textContent = cur.short;
      const nowEl = host.querySelector('.wa-tz-now');
      if (nowEl) nowEl.textContent = tm;
      const abbrEl = host.querySelector('.wa-tz-abbr');
      if (abbrEl) abbrEl.textContent = ab;
    }
    const syncAll = () => {
      for (const host of document.querySelectorAll('[data-wa-tz-host]')) syncHost(host);
      if (popEl && !popEl.hidden) {
        renderPop();
        if (popAnchor) positionPop(popAnchor);
      }
    };
    function set(nextZone) {
      const next = validZone(nextZone);
      if (next === activeZone) return;
      activeZone = next;
      try { localStorage.setItem(STORAGE_KEY, activeZone); } catch {}
      syncAll();
      window.dispatchEvent(new CustomEvent('wa-tz-changed', { detail: { zone: activeZone, info: info() } }));
    }

    // Hover preview applies strictly to desktop mice; touch taps must never trigger hover-open/hover-close flash.
    document.addEventListener('pointerover', event => {
      if (event.pointerType !== 'mouse' || isMobileTz()) return;
      const clockBtn = event.target.closest?.('[data-wa-tz-clock]');
      if (!clockBtn) return;
      openPop(clockBtn, false);
    });
    document.addEventListener('pointerout', event => {
      if (event.pointerType !== 'mouse' || isMobileTz()) return;
      const clockBtn = event.target.closest?.('[data-wa-tz-clock]');
      if (!clockBtn) return;
      if (clockBtn.contains(event.relatedTarget) || popEl?.contains(event.relatedTarget)) return;
      if (!popPinned) scheduleHidePop();
    });
    document.addEventListener('click', event => {
      if (event.target.closest?.('[data-wa-tz-close]')) {
        event.preventDefault();
        closePop();
        return;
      }
      const clockBtn = event.target.closest?.('[data-wa-tz-clock]');
      if (clockBtn) {
        event.preventDefault();
        if (popEl && !popEl.hidden && popPinned && popAnchor === clockBtn) closePop();
        else openPop(clockBtn, true);
        return;
      }
      const btn = event.target.closest?.('[data-wa-tz]');
      if (btn) {
        event.preventDefault();
        set(btn.dataset.waTz);
        if (isMobileTz()) closePop();
        return;
      }
      if (popEl && !popEl.hidden && !popEl.contains(event.target)) closePop();
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && popEl && !popEl.hidden) closePop();
    });
    window.addEventListener('resize', () => {
      if (popEl && !popEl.hidden && popAnchor) positionPop(popAnchor);
    });
    window.addEventListener('storage', event => {
      if (event.key !== STORAGE_KEY || !event.newValue) return;
      const next = validZone(event.newValue);
      if (next === activeZone) return;
      activeZone = next;
      syncAll();
      window.dispatchEvent(new CustomEvent('wa-tz-changed', { detail: { zone: activeZone, info: info() } }));
    });
    setInterval(syncAll, 15000);

    window.WA_TZ = {
      ZONES: ALL_ZONES,
      QUICK_ZONES,
      zone: () => activeZone,
      info,
      label: () => info().label,
      shortLabel: () => info().short,
      parts,
      offset,
      wallToUtc,
      abbr,
      clock,
      day,
      prevDay,
      dayWord,
      dateTime,
      fullDate,
      set,
      mount: syncHost,
      sync: syncAll,
    };
    syncAll();
  })();

  // ============================================================================
  // Brand Logo, Dynamic Tab Badge Favicon & Windows Desktop Notification Engine
  // ============================================================================
  (() => {
    const PREF_KEY = 'wa_scrm_notify_prefs_v1';
    const DEFAULT_BASE_TITLE = 'WA Desk SCRM';
    const BRAND_SVG_RAW = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><defs><linearGradient id="g" x1="4" y1="3" x2="36" y2="37" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#10b981"/><stop offset="52%" stop-color="#0d9488"/><stop offset="100%" stop-color="#2563eb"/></linearGradient></defs><rect width="40" height="40" rx="11" fill="url(#g)"/><path d="M20 8.5C13.37 8.5 8 13.42 8 19.5c0 2.48.9 4.77 2.42 6.62L9.2 31.3a.85.85 0 0 0 1.07 1.02l5.26-1.56c1.38.48 2.89.74 4.47.74 6.63 0 12-4.92 12-11S26.63 8.5 20 8.5Z" fill="#ffffff"/><path d="M13.5 16.5l2.55 6.8 3.95-5.15 3.95 5.15 2.55-6.8" fill="none" stroke="url(#g)" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/><circle cx="30.5" cy="9.5" r="3.2" fill="#34d399" stroke="#ffffff" stroke-width="1.6"/></svg>`;
    const BRAND_SVG_URI = 'data:image/svg+xml,' + encodeURIComponent(BRAND_SVG_RAW);

    function loadPrefs() {
      try {
        const raw = JSON.parse(localStorage.getItem(PREF_KEY) || '{}');
        return { desktop: raw.desktop !== false, sound: raw.sound !== false };
      } catch {
        return { desktop: true, sound: true };
      }
    }
    let prefs = loadPrefs();
    function savePrefs() {
      try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch {}
    }

    const escHtml = text => String(text ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
    const canNotifyAPI = () => Boolean(typeof Notification === 'function' && window.isSecureContext);
    const permState = () => (canNotifyAPI() ? Notification.permission : 'insecure');

    // Offscreen 64x64 brand bitmap cached for crisp Canvas favicon badges & Windows Notification icons.
    let baseImgPromise = null;
    let basePngUrl = '';
    function loadBaseImage() {
      if (baseImgPromise) return baseImgPromise;
      baseImgPromise = new Promise(resolve => {
        const img = new Image();
        img.onload = () => {
          try {
            const c = document.createElement('canvas');
            c.width = 64;
            c.height = 64;
            const ctx = c.getContext('2d');
            if (ctx) {
              ctx.drawImage(img, 0, 0, 64, 64);
              basePngUrl = c.toDataURL('image/png');
            }
          } catch {}
          resolve(img);
        };
        img.onerror = () => resolve(null);
        img.src = BRAND_SVG_URI;
      });
      return baseImgPromise;
    }

    function ensureFaviconLink() {
      let link = document.getElementById('wa-favicon') || document.querySelector('link[rel~="icon"]');
      if (!link) {
        link = document.createElement('link');
        link.id = 'wa-favicon';
        link.rel = 'icon';
        document.head.appendChild(link);
      }
      return link;
    }

    let lastBadgeKey = '';
    function drawFavicon(count, tone) {
      const link = ensureFaviconLink();
      if (!count) {
        link.type = 'image/svg+xml';
        link.href = BRAND_SVG_URI;
        return;
      }
      loadBaseImage().then(img => {
        try {
          const c = document.createElement('canvas');
          c.width = 64;
          c.height = 64;
          const ctx = c.getContext('2d');
          if (!ctx) return;
          if (img) ctx.drawImage(img, 0, 0, 64, 64);
          const label = count > 99 ? '99+' : String(count);
          const fill = tone === 'danger' ? '#ef4444' : '#25d366';
          const pillW = label.length >= 3 ? 44 : label.length === 2 ? 36 : 28;
          const pillH = 28;
          const rx = 64 - pillW - 1;
          const ry = 1;
          const r = pillH / 2;
          ctx.beginPath();
          ctx.moveTo(rx + r, ry);
          ctx.arcTo(rx + pillW, ry, rx + pillW, ry + pillH, r);
          ctx.arcTo(rx + pillW, ry + pillH, rx, ry + pillH, r);
          ctx.arcTo(rx, ry + pillH, rx, ry, r);
          ctx.arcTo(rx, ry, rx + pillW, ry, r);
          ctx.closePath();
          ctx.fillStyle = fill;
          ctx.fill();
          ctx.lineWidth = 3.2;
          ctx.strokeStyle = '#ffffff';
          ctx.stroke();
          ctx.fillStyle = '#ffffff';
          ctx.font = `800 ${label.length >= 3 ? 15 : 18}px system-ui, -apple-system, sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(label, rx + pillW / 2, ry + pillH / 2 + 1);
          link.type = 'image/png';
          link.href = c.toDataURL('image/png');
        } catch {}
      });
    }

    function setBadge(rawCount, { baseTitle = DEFAULT_BASE_TITLE, tone = 'unread' } = {}) {
      const count = Math.max(0, Math.floor(Number(rawCount) || 0));
      const key = `${count}|${tone}|${baseTitle}`;
      if (key === lastBadgeKey) return;
      lastBadgeKey = key;
      document.title = count > 0 ? `(${count > 99 ? '99+' : count}) ${baseTitle}` : baseTitle;
      drawFavicon(count, tone);
    }

    // Gentle synthesized notification chime (no external audio asset required).
    let audioCtx = null;
    let lastChimeAt = 0;
    function unlockAudio() {
      try {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return;
        if (!audioCtx) audioCtx = new Ctx();
        if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
      } catch {}
    }
    ['pointerdown', 'keydown'].forEach(ev => document.addEventListener(ev, unlockAudio, { once: true, passive: true }));

    function playChime(urgent = false) {
      if (!prefs.sound) return;
      const now = Date.now();
      if (now - lastChimeAt < 1400) return;
      lastChimeAt = now;
      try {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return;
        if (!audioCtx) audioCtx = new Ctx();
        if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
        const t0 = audioCtx.currentTime;
        const notes = urgent ? [784, 1046.5] : [659.25, 880];
        notes.forEach((freq, i) => {
          const osc = audioCtx.createOscillator();
          const gain = audioCtx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(freq, t0 + i * 0.11);
          gain.gain.setValueAtTime(0.0001, t0 + i * 0.11);
          gain.gain.exponentialRampToValueAtTime(0.075, t0 + i * 0.11 + 0.018);
          gain.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.11 + 0.24);
          osc.connect(gain);
          gain.connect(audioCtx.destination);
          osc.start(t0 + i * 0.11);
          osc.stop(t0 + i * 0.11 + 0.26);
        });
      } catch {}
    }

    function showToast(msg) {
      const el = $('#toast');
      if (!el) return;
      el.textContent = msg;
      el.classList.add('show');
      clearTimeout(showToast.timer);
      showToast.timer = setTimeout(() => el.classList.remove('show'), 3200);
    }

    const activeNotes = new Map();
    function notify({ title, body = '', tag = '', onClick = null, urgent = false, forceDesktop = false } = {}) {
      if (!title) return false;
      playChime(urgent);
      if (!prefs.desktop && !forceDesktop) return false;
      if (!canNotifyAPI() || Notification.permission !== 'granted') return false;
      try {
        if (tag && activeNotes.has(tag)) {
          try { activeNotes.get(tag).close(); } catch {}
          activeNotes.delete(tag);
        }
        const n = new Notification(String(title).slice(0, 80), {
          body: String(body || '').slice(0, 180),
          tag: tag || undefined,
          icon: basePngUrl || BRAND_SVG_URI,
          badge: basePngUrl || BRAND_SVG_URI,
          silent: false,
        });
        if (tag) activeNotes.set(tag, n);
        n.onclick = () => {
          try { window.focus(); } catch {}
          try { n.close(); } catch {}
          if (typeof onClick === 'function') onClick();
        };
        n.onclose = () => { if (tag && activeNotes.get(tag) === n) activeNotes.delete(tag); };
        setTimeout(() => { try { n.close(); } catch {} }, urgent ? 12000 : 8000);
        return true;
      } catch {
        return false;
      }
    }

    async function requestPermission({ sendConfirm = true } = {}) {
      if (!canNotifyAPI()) {
        showToast('当前为 HTTP 协议，绑定 HTTPS 域名后即可自动开启 Windows 右下角通知。');
        renderAllControls();
        return 'insecure';
      }
      try {
        const res = await Notification.requestPermission();
        if (res === 'granted') {
          prefs.desktop = true;
          savePrefs();
          if (sendConfirm) {
            notify({ title: 'WA Desk SCRM 桌面通知已开启', body: '有新客户消息或待办提醒时，将在 Windows 右下角弹出提示。', tag: 'wa-notify-welcome', forceDesktop: true });
          }
          showToast('Windows 桌面通知已开启。');
        } else if (res === 'denied') {
          showToast('浏览器已拦截通知权限，请点击地址栏左侧图标设为「允许」。');
        }
        renderAllControls();
        return res;
      } catch {
        return permState();
      }
    }

    let popEl = null;
    let popHost = null;
    const mountedHosts = new Set();

    function statusMeta() {
      const p = permState();
      if (p === 'granted') {
        return prefs.desktop
          ? { cls: 'is-on', checked: true, label: '桌面通知', tip: '桌面通知已开启，点击关闭' }
          : { cls: 'is-off', checked: false, label: '桌面通知', tip: '桌面通知已关闭，点击开启' };
      }
      if (p === 'default') {
        return { cls: 'is-off', checked: false, label: '桌面通知', tip: '点击开启 Windows 桌面通知（需浏览器授权）' };
      }
      if (p === 'denied') {
        return { cls: 'is-warn', checked: false, label: '通知已拦截', tip: '浏览器已拦截通知权限，点击查看恢复说明' };
      }
      return prefs.sound
        ? { cls: 'is-on is-http', checked: true, label: '提示音', tip: '提示音已开启，点击关闭（HTTPS 域名下启用桌面弹窗）' }
        : { cls: 'is-off is-http', checked: false, label: '提示音', tip: '提示音已关闭，点击开启' };
    }

    function renderHost(host) {
      if (!host || !host.isConnected) { mountedHosts.delete(host); return; }
      const st = statusMeta();
      const popOpen = Boolean(popEl && !popEl.hidden && popHost === host);
      host.innerHTML = `<div class="wa-notify-group ${st.cls}">
        <button type="button" class="wa-notify-switch" role="switch" aria-checked="${st.checked ? 'true' : 'false'}" data-wa-notify-switch="1" title="${escHtml(st.tip)}">
          <span class="wa-notify-label">${escHtml(st.label)}</span>
          <span class="wa-notify-track" aria-hidden="true"><span class="wa-notify-thumb"></span></span>
        </button>
        <button type="button" class="wa-notify-more" data-wa-notify-more="1" title="通知设置与测试" aria-label="通知设置与测试" aria-haspopup="dialog" aria-expanded="${popOpen ? 'true' : 'false'}">
          <svg viewBox="0 0 12 12" width="11" height="11" fill="none" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
      </div>`;
    }
    function renderAllControls() {
      for (const h of [...mountedHosts]) renderHost(h);
      if (popEl && !popEl.hidden) renderPopover();
    }

    function ensurePopover() {
      if (popEl && popEl.isConnected) return popEl;
      popEl = document.createElement('div');
      popEl.id = 'wa-notify-pop';
      popEl.className = 'wa-notify-pop';
      popEl.setAttribute('role', 'dialog');
      popEl.setAttribute('aria-label', '桌面通知与提示音设置');
      popEl.hidden = true;
      document.body.appendChild(popEl);
      return popEl;
    }

    function positionPopover(host) {
      if (!popEl || !host) return;
      const anchor = host.firstElementChild || host;
      const r = anchor.getBoundingClientRect();
      const w = popEl.offsetWidth || 320;
      const left = Math.max(10, Math.min(window.innerWidth - w - 10, r.right - w));
      popEl.style.left = `${left}px`;
      popEl.style.top = `${Math.min(window.innerHeight - 160, r.bottom + 8)}px`;
    }

    function renderPopover() {
      const box = ensurePopover();
      const p = permState();
      const desktopOn = p === 'granted' && prefs.desktop;
      const stateBadge = p === 'granted'
        ? (prefs.desktop ? '<span class="wa-notify-tag is-on">已开启</span>' : '<span class="wa-notify-tag is-off">已关闭</span>')
        : p === 'default'
          ? '<span class="wa-notify-tag is-ask">未开启</span>'
          : p === 'denied'
            ? '<span class="wa-notify-tag is-warn">已拦截</span>'
            : '<span class="wa-notify-tag is-http">等待 HTTPS</span>';
      const hint = p === 'insecure'
        ? `<div class="wa-notify-hint">浏览器规定 Windows 原生桌面通知仅在 <strong>HTTPS 域名</strong> 或 <code>localhost</code> 下生效。绑定域名启用 HTTPS 后会自动直通；若需在当前 HTTP 地址提前验证，可在 Chrome/Edge 打开 <code>chrome://flags/#unsafely-treat-insecure-origin-as-secure</code> 加入 <code>${escHtml(location.origin)}</code>。</div>`
        : p === 'denied'
          ? '<div class="wa-notify-hint">当前站点通知权限已被浏览器拒绝。请点击浏览器地址栏左侧图标，将「通知」切换为「允许」后刷新。</div>'
          : p === 'default'
            ? '<div class="wa-notify-hint">打开上方「Windows 桌面弹窗」开关并授权后，新客户来信或待办到期时将在桌面右下角自动弹出提醒。</div>'
            : desktopOn
              ? '<div class="wa-notify-hint">已开启：切到其他窗口或标签页时，收到新消息、复联提醒与待办到期均会弹出桌面通知，点击可直达对应会话。</div>'
              : '<div class="wa-notify-hint">已关闭桌面弹窗；重新打开开关即可恢复提醒。</div>';
      box.innerHTML = `<div class="wa-notify-head"><strong>桌面通知与提醒</strong>${stateBadge}</div>
        <label class="wa-notify-row"><span><strong>Windows 桌面弹窗</strong><small>新消息 / 待办到期 / 异常预警</small></span><span class="wa-switch-ctl"><input type="checkbox" data-wa-notify-pref="desktop" ${desktopOn ? 'checked' : ''}><span class="wa-notify-track" aria-hidden="true"><span class="wa-notify-thumb"></span></span></span></label>
        <label class="wa-notify-row"><span><strong>新消息提示音</strong><small>后台来信时播放轻柔提示音</small></span><span class="wa-switch-ctl"><input type="checkbox" data-wa-notify-pref="sound" ${prefs.sound ? 'checked' : ''}><span class="wa-notify-track" aria-hidden="true"><span class="wa-notify-thumb"></span></span></span></label>
        ${hint}
        <div class="wa-notify-foot">
          ${p === 'default' ? '<button type="button" class="fid-btn blue slim" data-wa-notify-ask="1">立即授权开启</button>' : ''}
          <button type="button" class="fid-btn slim" data-wa-notify-test="1">发送测试通知</button>
        </div>`;
    }

    function openPopover(host) {
      const box = ensurePopover();
      popHost = host;
      renderPopover();
      box.hidden = false;
      positionPopover(host);
      renderAllControls();
    }
    function closePopover() {
      if (popEl) popEl.hidden = true;
      popHost = null;
      renderAllControls();
    }

    async function toggleDesktopSwitch(host) {
      const p = permState();
      if (p === 'insecure') {
        prefs.sound = !prefs.sound;
        savePrefs();
        if (prefs.sound) unlockAudio();
        showToast(prefs.sound ? '新消息提示音已开启。' : '新消息提示音已关闭。');
        renderAllControls();
        return;
      }
      if (p === 'denied') {
        showToast('浏览器已拦截通知权限，请点击地址栏左侧图标设为「允许」。');
        if (host) openPopover(host);
        return;
      }
      if (p === 'default') {
        await requestPermission({ sendConfirm: true });
        return;
      }
      prefs.desktop = !prefs.desktop;
      savePrefs();
      showToast(prefs.desktop ? '桌面通知已开启。' : '桌面通知已关闭。');
      renderAllControls();
    }

    document.addEventListener('click', event => {
      const sw = event.target.closest?.('[data-wa-notify-switch]');
      if (sw) {
        event.preventDefault();
        void toggleDesktopSwitch(sw.closest('.wa-notify-host'));
        return;
      }
      const more = event.target.closest?.('[data-wa-notify-more]');
      if (more) {
        event.preventDefault();
        const host = more.closest('.wa-notify-host');
        if (popEl && !popEl.hidden && popHost === host) closePopover();
        else openPopover(host);
        return;
      }
      if (event.target.closest?.('[data-wa-notify-ask]')) {
        event.preventDefault();
        void requestPermission({ sendConfirm: true });
        return;
      }
      if (event.target.closest?.('[data-wa-notify-test]')) {
        event.preventDefault();
        unlockAudio();
        const sent = notify({ title: 'WA Desk SCRM · 通知测试', body: '这是一条来自工作台的 Windows 桌面通知，点击可切回窗口。', tag: 'wa-notify-test', forceDesktop: true });
        if (!sent) {
          if (permState() === 'default') void requestPermission({ sendConfirm: true });
          else if (permState() === 'insecure') showToast('已播放提示音；绑定 HTTPS 域名后将同步弹出 Windows 右下角桌面卡片。');
          else showToast('浏览器未授予桌面通知权限，请检查地址栏通知设置。');
        } else {
          showToast('已发送 Windows 桌面测试通知。');
        }
        return;
      }
      if (popEl && !popEl.hidden && !popEl.contains(event.target)) closePopover();
    });
    document.addEventListener('change', event => {
      const key = event.target?.dataset?.waNotifyPref;
      if (!key) return;
      const want = Boolean(event.target.checked);
      if (key === 'desktop') {
        const p = permState();
        if (want && p === 'denied') {
          showToast('浏览器已拦截通知权限，请点击地址栏左侧图标设为「允许」。');
          renderAllControls();
          return;
        }
        if (want && p === 'insecure') {
          showToast('当前为 HTTP 协议，绑定 HTTPS 域名后即可开启桌面弹窗。');
          renderAllControls();
          return;
        }
        if (want && p === 'default') {
          void requestPermission({ sendConfirm: true });
          return;
        }
        prefs.desktop = want;
        savePrefs();
        showToast(want ? '桌面通知已开启。' : '桌面通知已关闭。');
        renderAllControls();
        return;
      }
      prefs[key] = want;
      savePrefs();
      renderAllControls();
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && popEl && !popEl.hidden) closePopover();
    });
    window.addEventListener('resize', () => {
      if (popEl && !popEl.hidden && popHost) positionPopover(popHost);
    });

    function mount(host) {
      if (!host) return;
      mountedHosts.add(host);
      renderHost(host);
      void loadBaseImage();
    }

    window.WA_NOTIFY = {
      mount,
      setBadge,
      notify,
      requestPermission,
      playChime,
      getPrefs: () => ({ ...prefs }),
      permission: permState,
      brandSvg: BRAND_SVG_RAW,
    };
  })();

  // Sync mobile visualViewport height (--app-vh) & keyboard open state so iOS/Android soft keyboards
  // keep the chat composer visible and scroll cleanly without pushing the topbar off-screen.
  (() => {
    const root = document.documentElement;
    const syncVh = () => {
      const vv = window.visualViewport;
      const h = vv ? Math.round(vv.height) : window.innerHeight;
      if (h > 180) root.style.setProperty('--app-vh', `${h}px`);
      const kbOpen = Boolean(vv && window.innerHeight - vv.height > 120);
      root.classList.toggle('is-kb-open', kbOpen);
      if (kbOpen) {
        const box = document.getElementById('messages');
        if (box && box.scrollHeight - box.clientHeight - box.scrollTop < 260) {
          requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; });
        }
      }
    };
    syncVh();
    window.addEventListener('resize', syncVh, { passive: true });
    window.addEventListener('orientationchange', () => setTimeout(syncVh, 120), { passive: true });
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', syncVh, { passive: true });
      window.visualViewport.addEventListener('scroll', () => {
        if (window.scrollY !== 0) window.scrollTo(0, 0);
      }, { passive: true });
    }
  })();

  // Deferred, sequential, low-priority loader for HarmonyOS Sans SC (unmodified Huawei TTF files, plan 081).
  // Keeps first-screen load 100% free of the 11.2 MB font payload so app.js and API calls never suffer HTTP/2
  // head-of-line blocking; loads Regular (400) then Bold (700) sequentially once the workspace is idle, and
  // reuses the server's 1-year immutable disk cache on repeat visits.
  let textFontsScheduled = false;
  function scheduleTextFonts() {
    if (textFontsScheduled || typeof FontFace !== 'function' || !document.fonts) return;
    const conn = navigator.connection;
    if (conn?.saveData || /^(slow-2g|2g)$/i.test(String(conn?.effectiveType || ''))) return;
    textFontsScheduled = true;
    const idleWait = ms => new Promise(resolve => {
      setTimeout(() => {
        if (typeof requestIdleCallback === 'function') requestIdleCallback(() => resolve(), { timeout: 4000 });
        else resolve();
      }, ms);
    });
    const loadWeight = async (weight, url) => {
      const res = await fetch(url, { priority: 'low', credentials: 'same-origin' });
      if (!res.ok) return false;
      const buf = await res.arrayBuffer();
      const face = new FontFace('HarmonyOS Sans SC', buf, { style: 'normal', weight, display: 'swap' });
      await face.load();
      document.fonts.add(face);
      return true;
    };
    (async () => {
      try {
        if (document.readyState !== 'complete') {
          await new Promise(resolve => window.addEventListener('load', resolve, { once: true }));
        }
        await idleWait(2500);
        const ok = await loadWeight('400', '/fonts/HarmonyOS_Sans_SC_Regular.ttf');
        if (!ok) return;
        await idleWait(2500);
        await loadWeight('700', '/fonts/HarmonyOS_Sans_SC_Bold.ttf');
      } catch {}
    })();
  }

  begin();
})();
