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

  const request = (path, { method = 'GET', body, keepalive = false, timeout = 0 } = {}) =>
    fetch(path, { method, keepalive, ...(timeout ? { signal: AbortSignal.timeout(timeout) } : {}), headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
      .then(async response => ({ status: response.status, body: await response.json().catch(() => ({})) }));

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
    for (const line of document.querySelectorAll('.fid-sign-in-error')) line.hidden = true;
    for (const input of document.querySelectorAll('#subsite-login input[type="password"]')) input.value = '';
    paintIcons($('#subsite-login'));
    (form ? (form === 'signIn' ? screen.signIn : screen.password).querySelector('input') : screen.title).focus();
  }
  function fail(form, text) {
    const line = form.querySelector('.fid-sign-in-error');
    line.textContent = text;
    line.hidden = false;
  }
  const busy = (form, on) => { form.querySelector('button[type="submit"]').disabled = on; };

  async function begin() {
    let status, me;
    try {
      status = await request('/api/site/status');
      if (status.status !== 200 || !status.body.enabled) return show('服务器尚未启用账号', '服务器没有开启账号与数据存储，请联系管理员。');
      me = await request('/api/auth/session');
    } catch {
      return show('无法连接服务器', '请通过工作台的服务器地址打开本页面；如果服务器正在重启，请稍后刷新。');
    }
    if (me.status !== 200) return show('无法连接服务器', '请稍后刷新重试。');
    if (!me.body.user) return show('登录', '', 'signIn');
    return enter(me.body.user, me.body.site);
  }

  async function enter(user, site) {
    if (user.mustChangePassword) return show('请先修改临时密码', `${user.name}，你正在使用管理员发放的临时密码。设置自己的密码后才能进入工作台。`, 'password', { leave: true });
    // A supervisor or an administrator gets the supervisor page (master.js) instead of the app: the employees
    // and, read-only, their customers and conversations.
    if (user.role !== 'agent') {
      $('#subsite-login').hidden = true;
      $('.skip-link').hidden = true;
      return window.WA_MASTER(user);
    }
    let loaded, sharedRes;
    try {
      [loaded, sharedRes] = await Promise.all([
        request('/api/data'),
        request('/api/site/shared').catch(() => ({ status: 0, body: {} })),
      ]);
    } catch {
      return show('无法连接服务器', '请稍后刷新重试。');
    }
    if (loaded.status === 403) return show('无法进入这个子站', '当前账号不属于这个子站，请联系管理员。', null, { leave: true });
    if (loaded.status !== 200) return show('无法读取数据', '请稍后刷新重试。', null, { leave: true });
    const sharedOk = sharedRes?.status === 200 && sharedRes.body && typeof sharedRes.body === 'object';
    const shared = sharedOk
      ? { version: sharedRes.body.version || 0, priceList: sharedRes.body.priceList || null, quickReplies: Array.isArray(sharedRes.body.quickReplies) ? sharedRes.body.quickReplies : [], tagGroups: Array.isArray(sharedRes.body.tagGroups) ? sharedRes.body.tagGroups : [] }
      : { version: 0, priceList: null, quickReplies: [], tagGroups: [] };
    return start(user, site, loaded.body, shared, sharedOk);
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

  function start(user, site, { version, data }, shared = { version: 0, priceList: null, quickReplies: [], tagGroups: [] }, sharedLoaded = true) {
    // What the server holds, as text per key; a save sends what differs from it.
    const synced = new Map(parts(data).map(([key, value]) => [key, JSON.stringify(value)]));
    for (const [field, empty] of Object.entries({ version: 1, members: [], accounts: [], tagGroups: [], tags: [], customers: [], messages: {}, activities: {}, tasks: [], quickReplies: [] })) data[field] ??= empty;
    const existingMember = data.members.find(member => member.id === user.username);
    const nextInitial = [...String(user.name || '')].at(-1) || '';
    if (existingMember) Object.assign(existingMember, { name: user.name, initial: nextInitial });
    else data.members.push({ id: user.username, name: user.name, initial: nextInitial, role: 'agent', team: '', color: 'jade' });

    let timer = 0, saving = false, pending = null, retryBatch = null, failures = 0, stopped = false, blocked = false;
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
        for (const key of Object.keys(batch.set)) synced.set(key, batch.snapshot.get(key));
        for (const key of batch.remove) synced.delete(key);
        if (failures) note('');
        failures = 0;
        if (batch.rest) pending ??= window.WA_SITE.data;
        if (pending) timer = setTimeout(flush, batch.rest || replaying ? 0 : SAVE_DELAY);
      } else if (answer.status === 409) {
        retryBatch = null;
        stop('数据已在别处更新', '这个子站的数据刚刚在另一个页面或设备上被修改。请刷新后继续；本页最近一次修改没有保存。');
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
      saving = true;
      let answer;
      try {
        answer = await request('/api/data', { method: 'DELETE', timeout: SAVE_TIMEOUT, body: { baseVersion: version, field } });
      } catch {
        answer = { status: 0, body: {} };
      }
      saving = false;
      if (answer.status === 409) stop('数据已在别处更新', '这个子站的数据刚刚在另一个页面或设备上被修改。请刷新后继续；本页最近一次修改没有保存。');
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
    async function signOut() {
      await flush().catch(() => {});
      await Promise.race([idle(), new Promise(resolve => setTimeout(resolve, 3000))]);
      await request('/api/auth/logout', { method: 'POST', timeout: 5000, body: {} }).catch(() => {});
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
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && !stopped) refreshShared(false);
    });
    window.WA_SITE = { user, site, data, save, idle, signOut, halt: stop, halted: () => stopped, purge };
    window.WA_SITE.shared = shared;
    window.WA_SITE.refreshShared = refreshShared;
    $('#subsite-login').hidden = true;
    $('#app-shell').hidden = false;
    $('.skip-link').hidden = false;
    $('.fid-sign-out').title = `已登录：${user.name}（${user.username}）`;
    window.WA_START();
    // A new sub-site, or one with a new member entry, is saved right away.
    save(data);
  }

  let signingIn = false;
  screen.signIn.addEventListener('submit', async event => {
    event.preventDefault();
    if (signingIn) return;
    const form = screen.signIn, username = form.elements.username.value.trim(), password = form.elements.password.value;
    if (!username || !password) return fail(form, '请输入用户名和密码。');
    signingIn = true;
    busy(form, true);
    let answer;
    try {
      answer = await request('/api/auth/login', { method: 'POST', body: { username, password } });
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
    form.elements.password.value = '';
    form.elements.password.focus();
    if (answer.status === 429) return fail(form, `尝试次数过多，请 ${Math.max(1, Math.ceil((answer.body.retryAfter || 60) / 60))} 分钟后再试。`);
    if (answer.status === 401) return fail(form, '用户名或密码不正确。');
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
    location.reload();
  });

  begin();
})();
