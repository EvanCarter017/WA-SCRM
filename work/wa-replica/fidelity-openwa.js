  // WhatsApp numbers through the sub-site's own OpenWA. The page talks to its own server only (/api/wa/*):
  // linking a number by QR code, the feed of what happens on the numbers, and sending.
  const openwaDialog = $('#dialog');
  let openwaPairing = null;
  // What the server said about the link: null until asked, then { configured, reachable }.
  let openwaServer = null;
  // Multi-OpenWA container slots & quota cache (runtime-only, never persisted into site DB).
  let openwaSlotsMeta = { loaded: false, provisioned: false, isolateSlots: false, maxSlots: 2, usedSlots: 1, canCreate: false, slots: [], accountsById: new Map(), room: null };
  const openwaClient = 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  // OpenWA renews a QR code in rounds: the first code of a round after about a minute, five more every twenty
  // seconds, then nothing for about a minute until the next round. The longest it shows one code is about seventy
  // seconds; a code that has been shown longer than this without a new one is no longer renewed.
  const openwaQrLife = 90000;
  // While a code waits to be scanned the dialog asks for the current one every ten seconds — WhatsApp renews it about
  // every twenty — and for three minutes at most; then it says the code has expired and offers a new one, as
  // WhatsApp Web does (plan 091). While the code is being prepared or checked it asks every two seconds. A scan
  // that went through is told by the feed at once in either case.
  const OPENWA_SCAN_POLL_MS = 10000, OPENWA_BUSY_POLL_MS = 2000, OPENWA_SCAN_LIMIT_MS = 180000, OPENWA_PAIR_ERROR_MAX = 5;

  async function openwaCall(method, path, body) {
    const isFeed = path === 'status' || path === 'claim' || path.startsWith('events?');
    try {
      const response = await fetch('/api/wa/' + path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
      let answer = {};
      try { answer = await response.json(); } catch (e) {}
      if (isFeed) {
        if (response.status === 200) openwaConnOk();
        else if (response.status !== 401 && response.status !== 409) openwaConnFail();
      }
      return { status: response.status, body: answer };
    } catch (e) {
      if (isFeed) openwaConnFail();
      return { status: 0, body: {} };
    }
  }
  async function openwaAuthSlotsCall(method, sub = '', body = null) {
    try {
      const response = await fetch('/api/auth/wa-slots' + sub, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
      let answer = {};
      try { answer = await response.json(); } catch (e) {}
      return { status: response.status, body: answer };
    } catch (e) {
      return { status: 0, body: {} };
    }
  }
  async function openwaLoadSlotsMeta({ renderAfter = true } = {}) {
    const [waRes, authRes] = await Promise.all([
      openwaCall('GET', 'slots'),
      openwaAuthSlotsCall('GET', ''),
    ]);
    const accountsById = new Map();
    const waSlotMap = new Map();
    if (waRes.status === 200 && waRes.body) {
      if (Array.isArray(waRes.body.accounts)) {
        for (const acc of waRes.body.accounts) {
          if (acc?.account) accountsById.set(acc.account, acc);
        }
      }
      if (Array.isArray(waRes.body.slots)) {
        for (const s of waRes.body.slots) waSlotMap.set(s.slot, s);
      }
    }
    const mergedSlots = [];
    const seen = new Set();
    const authBody = authRes.status === 200 && authRes.body ? authRes.body : null;
    if (authBody && Array.isArray(authBody.slots)) {
      for (const s of authBody.slots) {
        const waInfo = waSlotMap.get(s.slot) || null;
        seen.add(s.slot);
        mergedSlots.push({
          ...s,
          reachable: waInfo ? Boolean(waInfo.reachable) : (s.state === 'ready'),
          proxy: waInfo?.proxy || null,
          shared: waInfo ? Boolean(waInfo.shared) : Boolean(s.shared),
          occupied: waInfo ? Boolean(waInfo.occupied) : Boolean(s.occupied),
          accountIds: waInfo?.accountIds || s.accountIds || [],
        });
      }
    }
    for (const [slot, waInfo] of waSlotMap) {
      if (seen.has(slot)) continue;
      mergedSlots.push({
        slot,
        slotNum: waInfo.slotNum || (slot === '1' ? 1 : Number(String(slot).slice(1)) || 2),
        primary: Boolean(waInfo.primary || slot === '1'),
        state: waInfo.reachable ? 'ready' : 'starting',
        envReady: Boolean(waInfo.configured),
        reachable: Boolean(waInfo.reachable),
        accountIds: waInfo.accountIds || [],
        accountCount: (waInfo.accountIds || []).length,
        occupied: Boolean(waInfo.occupied),
        shared: Boolean(waInfo.shared),
        removable: false,
        proxy: waInfo.proxy || null,
      });
    }
    mergedSlots.sort((a, b) => (a.slotNum || 99) - (b.slotNum || 99));
    openwaSlotsMeta = {
      loaded: true,
      provisioned: Boolean(authBody?.provisioned),
      isolateSlots: Boolean(waRes.status === 200 && waRes.body?.isolateSlots),
      maxSlots: Number(authBody?.maxSlots || 2),
      usedSlots: Number(authBody?.usedSlots || mergedSlots.length || 1),
      canCreate: Boolean(authBody?.canCreate),
      slots: mergedSlots,
      accountsById,
      room: authBody?.room || null,
    };
    let syncedAcc = false;
    if (waRes.status === 200 && waRes.body?.reachable && Array.isArray(data?.accounts)) {
      for (const a of data.accounts) {
        const live = accountsById.get(a.id);
        if (live && openwaSetState(a, live)) syncedAcc = true;
      }
      if (syncedAcc) persist();
    }
    if ((renderAfter && ui.view === 'numbers') || syncedAcc) render();
    return openwaSlotsMeta;
  }
  function openwaStopScan(accountId, { keepalive = false } = {}) {
    if (!accountId) return;
    fetch('/api/wa/link/stop', { method: 'POST', keepalive, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ account: accountId }) }).catch(() => {});
  }
  function openwaDuplicatePhoneMessage(info = {}) {
    const label = info.existingAccountName || info.existingNumber || info.existingAccountId || '已有账号';
    const num = info.existingNumber || (info.phone ? '+' + String(info.phone).replace(/^\+/, '') : '');
    const tag = info.existingAccountName && num && !String(info.existingAccountName).includes(num) ? `「${label}（${num}）」` : `「${label}」`;
    return `该手机号已存在于本工作区账号${tag}中，禁止在不同容器重复绑定同一号码。请直接点击原账号的「重新连接」扫码恢复。`;
  }
  const openwaProblem = answer => answer.status === 0 ? '无法连接服务器，请检查网络后重试。'
    : answer.body?.error === 'duplicate-phone' ? openwaDuplicatePhoneMessage(answer.body)
    : answer.body?.error === 'slot-quota-reached' ? `独立容器槽位已达配额上限（${answer.body?.usedSlots || openwaSlotsMeta.usedSlots}/${answer.body?.maxSlots || openwaSlotsMeta.maxSlots}），请联系主管扩容或先释放闲置容器。`
    : answer.body?.error === 'slot-occupied' ? '该独立容器槽位已绑定其他号码（一机一号隔离限制），请使用空闲槽位或新增独立容器。'
    : answer.body?.error === 'slot-required' ? '现有容器槽位均已绑定号码，需先创建新的独立 OpenWA 容器再绑定新号。'
    : answer.body?.error === 'slot-not-ready' ? '新独立 OpenWA 容器仍在初始化中，请稍候片刻后重试。'
    : answer.body?.error === 'workspace-low-memory' ? '服务器可用内存不足，暂时无法启动新的独立 OpenWA 容器，请联系运维或先释放闲置容器。'
    : answer.body?.error === 'workspace-full' || answer.body?.error === 'workspace-slot-limit' ? '服务器独立 OpenWA 容器数量已达上限，请联系运维扩容或释放闲置容器。'
    : answer.body?.error === 'workspace-busy' ? '独立容器正在启动或回收中，请稍后再试。'
    : answer.status === 503 ? '服务器尚未接入 WhatsApp 连接，请联系管理员。'
    : answer.status === 502 ? 'WhatsApp 连接服务暂时不可用，请稍后重试。'
    : answer.status === 501 ? '当前 WhatsApp 引擎暂不支持此操作。'
    : answer.status === 409 && answer.body?.error === 'not-connected' ? '号码尚未连接，无法执行该操作。'
    : answer.status === 404 && answer.body?.error === 'media-unavailable' ? '该消息已不在 WhatsApp 缓存中，无法同步操作。'
    : answer.status === 401 ? '登录已失效，请刷新页面后重新登录。'
    : answer.status === 403 ? '当前账号不能管理号码。' : '操作没有成功，请重试。';

  const openwaVisibleAccount = id => myAccounts().find(a => a.id === id);
  const openwaLinkStates = { scan: '需要重新扫码', attention: '需要在手机上处理', failed: '连接失败', missing: '需要重新绑定' };
  const openwaState = a => a.state === 'online' ? '在线' : a.state === 'reconnect' ? openwaLinkStates[a.linkState] || '已掉线' : '待绑定';
  const openwaClock = (at = Date.now()) => lcFormatClock(at);
  const openwaDayOf = at => lcLocalDateStr(at);
  const OPENWA_HAN_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
  const openwaCleanMode = () => typeof ui !== 'undefined' && ui.view === 'inbox' && typeof fid !== 'undefined' && Boolean(fid.waHideTranslations);
  const openwaCleanName = (name, waName, phone, fallback = 'Contact') => {
    const n = String(name || '').trim();
    if (n && !OPENWA_HAN_RE.test(n)) return n;
    const w = String(waName || '').trim();
    if (w && !OPENWA_HAN_RE.test(w)) return w;
    const p = String(phone || '').trim();
    if (p) return p;
    const stripped = n.replace(/[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]+/g, ' ').replace(/\s+/g, ' ').replace(/^[\s·\-–—•|:,/()]+|[\s·\-–—•|:,/()]+$/g, '');
    return stripped || fallback;
  };
  const openwaMediaText = { image: '[图片]', video: '[视频]', audio: '[语音]', voice: '[语音]', document: '[文件]', sticker: '[贴图]', location: '[位置]', contact: '[名片]', poll: '[投票]', call: '[通话]' };
  const openwaMediaTextEn = {
    '[图片]': '[Photo]', '[视频]': '[Video]', '[语音]': '[Voice message]', '[音频]': '[Audio]',
    '[文件]': '[Document]', '[贴图]': '[Sticker]', '[位置]': '[Location]', '[位置信息]': '[Location]',
    '[名片]': '[Contact]', '[投票]': '[Poll]', '[通话]': '[Call]', '[消息]': '[Message]', '[原消息]': '[Message]',
  };
  const openwaCleanPlaceholder = (raw, m) => {
    const s = String(raw || '').trim();
    if (m?.revoked) {
      if (s === '你撤回了这条消息' || s === '员工撤回了这条消息') return 'You deleted this message';
      if (!s || s === '对方撤回了这条消息' || s === '客户撤回了这条消息' || s === '此消息已撤回' || OPENWA_HAN_RE.test(s)) {
        return m.side === 'out' ? 'You deleted this message' : 'This message was deleted';
      }
      return s;
    }
    if (openwaMediaTextEn[s]) return openwaMediaTextEn[s];
    if (s === '你撤回了这条消息' || s === '员工撤回了这条消息') return 'You deleted this message';
    if (s === '对方撤回了这条消息' || s === '客户撤回了这条消息' || s === '此消息已撤回') return 'This message was deleted';
    return raw;
  };
  // How a message's day and time are shown. Messages from before the real connection carry a text only.
  const openwaDayLabel = m => {
    const raw = !m.at ? (String(m.time || '').startsWith('昨天') ? '昨天' : '今天')
      : openwaDayOf(m.at) === openwaDayOf(Date.now()) ? '今天' : openwaDayOf(m.at) === lcPrevDateStr(Date.now()) ? '昨天' : openwaDayOf(m.at);
    if (!openwaCleanMode()) return raw;
    return raw === '今天' ? 'Today' : raw === '昨天' ? 'Yesterday' : raw;
  };
  const openwaTimeLabel = m => m.at ? openwaClock(m.at) : String(m.time || '').replace('昨天 ', '');
  const openwaLastLabel = c => !c.lastAt ? c.last
    : openwaDayOf(c.lastAt) === openwaDayOf(Date.now()) ? openwaClock(c.lastAt) : openwaDayOf(c.lastAt) === lcPrevDateStr(Date.now()) ? '昨天' : openwaDayOf(c.lastAt).slice(5);
  // The conversation with the latest message comes first; newly created manual/CRM empty chats sort by creation time
  // instead of falling to the very bottom behind historical conversations.
  const openwaSortAt = c => Number(c.lastAt) || ((c.preview === '新建客户档案' || c.preview === '新建客户会话') ? (Date.parse(c.updatedAt || c.createdAt || '') || 0) : 0);
  const openwaOrder = list => list.map((c, i) => [c, i]).sort((x, y) => openwaSortAt(y[0]) - openwaSortAt(x[0]) || x[1] - y[1]).map(x => x[0]);

  // ---- the media of a message ----
  // How a kind of message shows its media: a picture, a player, or a link to the file.
  const openwaMediaShown = { image: 'image', sticker: 'image', video: 'video', audio: 'audio', voice: 'audio', document: 'file' };
  // The address of a message's media at this server; '' when the message has none or its chat is not known.
  // c is the customer, or a record of the chat archive that names one.
  function openwaMediaUrl(c, m) {
    if (m.wa && openwaMediaShown[m.type] && m.mediaAccount && m.mediaChat) {
      return '/api/wa/media?account=' + encodeURIComponent(m.mediaAccount) + '&chat=' + encodeURIComponent(m.mediaChat) + '&id=' + encodeURIComponent(m.wa);
    }
    const owner = c.waChat ? c : customer(c.customerId);
    if (!m.wa || !openwaMediaShown[m.type] || !owner?.waChat || !owner.account) return '';
    return '/api/wa/media?account=' + encodeURIComponent(owner.account) + '&chat=' + encodeURIComponent(owner.waChat) + '&id=' + encodeURIComponent(m.wa);
  }
  function openwaAdCardHTML(m) {
    const ad = m?.adReferral;
    if (!ad || typeof ad !== 'object') return '';
    const clean = openwaCleanMode();
    const plat = ad.platform === 'instagram' ? 'instagram' : ad.platform === 'facebook' ? 'facebook' : 'meta';
    const label = clean
      ? (plat === 'instagram' ? 'Instagram Ad' : plat === 'facebook' ? 'Facebook Ad' : 'Meta Ad')
      : (plat === 'instagram' ? 'Instagram 广告' : plat === 'facebook' ? 'Facebook 广告' : 'Meta 广告');
    const safeUrl = typeof ad.sourceUrl === 'string' && /^https?:\/\//i.test(ad.sourceUrl) ? ad.sourceUrl : '';
    const title = String(ad.title || '').trim();
    const sub = String(ad.description || ad.greeting || '').trim();
    const link = safeUrl ? `<a class="wa-ad-card-link" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">${clean ? 'View Ad' : '查看详情'}</a>` : '';
    return `<div class="wa-ad-card is-${plat}">
      <div class="wa-ad-card-head"><span class="wa-ad-card-badge">${icon('Target')}${label}</span>${link}</div>
      ${title ? `<div class="wa-ad-card-title">${esc(title)}</div>` : ''}
      ${sub ? `<div class="wa-ad-card-sub">${esc(sub)}</div>` : ''}
    </div>`;
  }
  function openwaApplyAdReferral(c, ad) {
    if (!c || !ad || typeof ad !== 'object') return false;
    let changed = false;
    const nextSource = ad.platform === 'instagram' ? 'Instagram 广告' : ad.platform === 'facebook' ? 'Facebook 广告' : '广告投流';
    if (!c.source || c.source === '未知来源') {
      c.source = nextSource;
      changed = true;
      if (typeof lcLog === 'function') lcLog(c.id, 'inbound', `自动识别客户来源：${nextSource}${ad.title ? `（${ad.title}）` : ''}`);
    }
    if (!c.campaign && (ad.title || ad.sourceId)) {
      c.campaign = ad.title || `Ad #${ad.sourceId}`;
      changed = true;
    }
    if (!c.ad && (ad.description || ad.sourceUrl)) {
      c.ad = ad.description || ad.sourceUrl;
      changed = true;
    }
    if (!c.adReferral) {
      c.adReferral = ad;
      changed = true;
    }
    return changed;
  }
  function openwaSnippet(c, m) {
    if (!m) return '';
    if (m.revoked) return m.text || '此消息已撤回';
    const raw = openwaRawCaption(c, m) || m.transcript || openwaMediaText[m.type] || m.text || '[消息]';
    return String(raw).replace(/\s+/g, ' ').trim();
  }
  function openwaCopyableText(c, m) {
    if (!m || m.revoked) return '';
    return String(openwaRawCaption(c, m) || m.transcript || '').trim();
  }
  function openwaSenderLabel(m) {
    if (!m) return '';
    const phone = m.senderPhone ? '+' + String(m.senderPhone).replace(/\D/g, '') : '';
    if (m.senderName) {
      const name = String(m.senderName).trim();
      return openwaCleanMode() ? openwaCleanName(name, '', phone, 'Member') : name;
    }
    if (phone) return phone;
    if (m.author) {
      const part = String(m.author).split('@')[0].split(':')[0];
      return /^\d{5,20}$/.test(part) ? '+' + part : part;
    }
    return '';
  }
  function openwaSenderToneIndex(m) {
    const key = String(m?.author || m?.senderPhone || m?.senderName || '');
    let h = 0;
    for (let i = 0; i < key.length; i += 1) h = (h * 31 + key.charCodeAt(i)) >>> 0;
    return h % 6;
  }
  function openwaGroupSenderHTML(c, m) {
    if (!openwaIsGroup(c) || !m || m.side !== 'in' || m.revoked) return '';
    const label = openwaSenderLabel(m);
    if (!label) return '';
    const phoneStr = m.senderPhone ? '+' + String(m.senderPhone).replace(/\D/g, '') : '';
    const phoneHint = m.senderName && phoneStr && label !== phoneStr ? `<small>${esc(phoneStr)}</small>` : '';
    return `<div class="wa-msg-sender is-c${openwaSenderToneIndex(m)}"><span>${esc(label)}</span>${phoneHint}</div>`;
  }
  function openwaGroupPreview(c) {
    let raw = String(c?.preview || '');
    if (!openwaIsGroup(c) || !raw) return raw;
    const last = openwaLastRealMessage(data.messages[c.id]);
    if (raw.includes('@')) {
      const cacheKey = c.account && c.waChat ? `${c.account}:${c.waChat}` : '';
      const participants = Array.isArray(openwaGroupInfoCache.get(cacheKey)?.data?.participants)
        ? openwaGroupInfoCache.get(cacheKey).data.participants
        : [];
      const localMap = openwaGroupMemberMap(c);
      const idToLabel = new Map();
      const t4ToLabel = new Map();
      const t4Dup = new Set();
      const addT4 = (n, lbl) => {
        const d = fidPhoneDigits(n || '');
        if (d.length < 4 || !lbl) return;
        const t4 = d.slice(-4);
        if (t4ToLabel.has(t4) && t4ToLabel.get(t4) !== lbl) t4Dup.add(t4);
        else t4ToLabel.set(t4, lbl);
      };
      for (const p of participants) {
        const masked = String(p.number || '').includes('*');
        const num = masked ? '' : fidPhoneDigits(p.number || '');
        const lbl = p.isSelf ? localMap.selfName : String(p.name || (p.id ? localMap.byAuthor.get(p.id) : '') || (num ? localMap.byPhone.get(num)?.name : '') || '').trim();
        if (!lbl) continue;
        if (p.id) idToLabel.set(String(p.id), lbl);
        if (num) idToLabel.set(num, lbl);
        addT4(p.number || String(p.id || '').split('@')[0], lbl);
      }
      const msgMids = Array.isArray(last?.mentionedIds) ? last.mentionedIds.map(x => String(x || '')) : [];
      raw = raw.replace(/@\[已脱敏号码\s*\*{2,}([0-9]{4})\]/g, (_, t4) => {
        for (const mid of msgMids) {
          const hitP = participants.find(p => p && String(p.id || '') === mid);
          if (hitP && idToLabel.has(mid)) {
            const pt = fidPhoneDigits(hitP.number || String(hitP.id || '').split('@')[0]).slice(-4);
            if (!pt || pt === t4) return '@' + idToLabel.get(mid);
          }
        }
        if (t4ToLabel.has(t4) && !t4Dup.has(t4)) return '@' + t4ToLabel.get(t4);
        return `@尾号 ${t4}`;
      });
      raw = raw.replace(/(^|[\s\u3000(\[（【])@([0-9]{5,20})(?=$|[\s\u3000,，.。!！?？:：;；)\]）】])/g, (full, pre, ds) => {
        const lbl = idToLabel.get(ds) || (!t4Dup.has(ds.slice(-4)) ? t4ToLabel.get(ds.slice(-4)) : '');
        return lbl ? `${pre}@${lbl}` : full;
      });
    }
    if (!last || last.side !== 'in' || last.revoked) return raw;
    const sender = openwaSenderLabel(last);
    if (!sender) return raw;
    return (raw.startsWith(sender + ':') || raw.startsWith(sender + '：')) ? raw : `${sender}: ${raw}`;
  }
  function openwaForwardedHTML(m) {
    if (!m?.forwarded || m.revoked) return '';
    return `<div class="wa-forwarded-label">${icon('Forward')}<span>${openwaCleanMode() ? 'Forwarded' : '已转发'}</span></div>`;
  }
  function openwaQuotedHTML(c, m) {
    if (!m?.quoted || m.revoked) return '';
    const clean = openwaCleanMode();
    const owner = c?.account ? c : customer(c?.customerId);
    const list = owner ? (data.messages[owner.id] || []) : [];
    const orig = (m.quoted.id && list.find(x => x.wa === m.quoted.id))
      || (m.quoted.localId && list.find(x => x.id === m.quoted.localId))
      || null;
    const isSelf = orig ? orig.side === 'out' : m.quoted.side === 'out';
    const ownerDisplay = clean ? openwaCleanName(owner?.name, owner?.waName, owner?.phone, 'Contact') : (owner?.name || '客户');
    const peerName = orig && openwaIsGroup(owner)
      ? (openwaSenderLabel(orig) || (clean ? openwaCleanName(owner?.name, owner?.waName, '', 'Member') : (owner?.name || '群成员')))
      : ownerDisplay;
    const selfLabel = clean ? 'You' : '你';
    let sender = orig ? (orig.side === 'out' ? selfLabel : peerName) : (m.quoted.sender || (isSelf ? selfLabel : peerName));
    if (clean) {
      if (sender === '你' || sender === '员工') sender = 'You';
      else if (sender === '客户') sender = 'Contact';
      else if (sender === '群成员') sender = 'Member';
      else if (OPENWA_HAN_RE.test(sender)) sender = isSelf ? 'You' : openwaCleanName(sender, owner?.waName, owner?.phone, 'Contact');
    }
    const rawBody = String(m.quoted.body || (orig ? openwaSnippet(owner, orig) : '') || (clean ? '[Message]' : '[原消息]')).trim();
    const body = clean ? String(openwaCleanPlaceholder(rawBody, orig) || '[Message]').trim() : rawBody;
    return `<button type="button" class="wa-quote-box${isSelf ? ' is-self' : ''}" data-wa-jump="${esc(orig?.id || '')}" data-wa-jump-wa="${esc(m.quoted.id || '')}" title="${clean ? 'Jump to message' : '点击定位到原消息'}"><span class="wa-quote-sender">${esc(sender)}</span><span class="wa-quote-text">${esc(body)}</span></button>`;
  }
  function openwaIsLegacyMsg(c, m) {
    return Boolean(m && m.legacyAccount && c && m.legacyAccount !== c.account);
  }
  function openwaLastRealMessage(list) {
    if (!Array.isArray(list)) return null;
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m && m.type !== 'handoff' && m.side !== 'sys') return m;
    }
    return null;
  }
  function openwaAfterHandoffAt(list, ts) {
    const raw = Number(ts) || Date.now();
    if (!Array.isArray(list)) return raw;
    let lastDivAt = 0;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]?.type === 'handoff') { lastDivAt = Number(list[i].at) || 0; break; }
    }
    return lastDivAt && raw <= lastDivAt && lastDivAt - raw < 300000 ? lastDivAt + 1 : raw;
  }
  function openwaHandoffDividerHTML(m) {
    const h = m?.handoff || {};
    const fromLabel = [h.fromAccountName, h.fromAccountNumber].filter(Boolean).join(' ') || '旧号';
    const toLabel = [h.toAccountName, h.toAccountNumber].filter(Boolean).join(' ') || '新号';
    const shownAt = Number(h.at) || Number(m?.at) || 0;
    const stamp = shownAt ? `${openwaDayOf(shownAt).slice(5)} ${openwaClock(shownAt)}` : (m?.time || '');
    return `<div class="wa-handoff-divider" role="separator" aria-label="账号迁移历史划分线" data-msg-id="${esc(m?.id || '')}">
      <span class="wa-handoff-line" aria-hidden="true"></span>
      <span class="wa-handoff-pill">${icon('ArrowRightLeft')}<span class="wa-handoff-text"><strong>以下由新号继续跟进</strong><span class="wa-handoff-sep">·</span><span class="wa-handoff-route">${esc(fromLabel)} → ${esc(toLabel)}</span>${stamp ? `<time class="wa-handoff-time">${esc(stamp)}</time>` : ''}</span></span>
      <span class="wa-handoff-line" aria-hidden="true"></span>
    </div>`;
  }
  function openwaMessageMetaPrefix(m) {
    if (!m || m.revoked) return '';
    const clean = openwaCleanMode();
    return (m.legacyAccount && !clean ? '<span class="wa-msg-legacy" title="迁移前旧号历史记录">旧号</span>' : '')
      + (m.starred ? `<span class="wa-msg-star" title="${clean ? 'Starred' : '已加星标'}" aria-label="${clean ? 'Starred' : '已加星标'}">★</span>` : '')
      + (m.edited ? `<span class="wa-msg-edited">${clean ? 'Edited' : '已编辑'}</span>` : '');
  }
  // What a message shows above its text. Pictures open in the in-app lightbox; files download directly.
  function openwaMediaHTML(c, m) {
    if (m?.revoked) return '';
    const clean = openwaCleanMode();
    const prefix = openwaGroupSenderHTML(c, m) + openwaForwardedHTML(m) + openwaQuotedHTML(c, m);
    const adCard = prefix + openwaAdCardHTML(m);
    const url = esc(openwaMediaUrl(c, m)), shown = openwaMediaShown[m.type];
    if (!url) return adCard;
    if (shown === 'image') {
      const altTxt = clean ? (m.type === 'sticker' ? 'Sticker' : 'Photo') : (m.type === 'sticker' ? '贴图' : '图片');
      return adCard + `<button type="button" class="openwa-media openwa-media-btn" data-wa-lightbox="${url}" data-wa-lightbox-alt="${altTxt}" aria-label="${clean ? 'Preview ' + altTxt : '预览' + altTxt}"><img src="${url}" alt="${altTxt}" loading="lazy"></button>`;
    }
    if (shown === 'video') return adCard + `<div class="openwa-media"><video src="${url}" controls preload="none" aria-label="${clean ? 'Video' : '视频'}"></video></div>`;
    if (shown === 'audio') return adCard + `<div class="openwa-media"><audio src="${url}" controls preload="none" aria-label="语音"></audio></div>` + aiTranscriptHTML(c, m);
    return adCard + `<a class="openwa-file" href="${url}&amp;download=1" download>${icon('FileDown')}<span>${esc(m.file || (clean ? 'File' : '文件'))}</span></a>`;
  }
  // The text under the media: the words that only stood for the media ("[图片]") are left out when it is shown.
  const openwaRawCaption = (c, m) => (openwaMediaUrl(c, m) && m.text === openwaMediaText[m.type] ? '' : m.text);
  const openwaCaption = (c, m) => {
    const raw = openwaRawCaption(c, m);
    return openwaCleanMode() ? openwaCleanPlaceholder(raw, m) : raw;
  };
  // Formats message body text safely (always HTML-escaped first) and renders WhatsApp group @mentions as
  // crisp WhatsApp-style green highlight pills, resolving raw @<digits> JID user parts into readable member names.
  function openwaCaptionHTML(c, m, caption) {
    const raw = String(caption || '');
    if (!raw) return '';
    if (!c || !openwaIsGroup(c) || !raw.includes('@')) return esc(raw);
    const cacheKey = c.account && c.waChat ? `${c.account}:${c.waChat}` : '';
    const cached = cacheKey ? openwaGroupInfoCache.get(cacheKey)?.data : null;
    if (!cached && cacheKey && c.account && account(c.account)?.state === 'online' && typeof openwaFetchGroupInfo === 'function') {
      openwaFetchGroupInfo(c, { silent: true });
    }
    const localMap = openwaGroupMemberMap(c);
    const idToLabel = new Map();
    const tail4ToLabel = new Map();
    const tail4Ambiguous = new Set();
    const knownNames = new Set();
    const addTail4 = (rawNum, label) => {
      const d = fidPhoneDigits(rawNum || '');
      if (d.length < 4 || !label) return;
      const t4 = d.slice(-4);
      if (tail4ToLabel.has(t4) && tail4ToLabel.get(t4) !== label) tail4Ambiguous.add(t4);
      else tail4ToLabel.set(t4, label);
    };
    for (const nm of (Array.isArray(m?.mentionNames) ? m.mentionNames : [])) {
      const clean = String(nm || '').trim();
      if (clean) knownNames.add(clean);
    }
    const participants = Array.isArray(cached?.participants) ? cached.participants : [];
    for (const p of participants) {
      const isMaskedNum = String(p.number || '').includes('*');
      const num = isMaskedNum ? '' : fidPhoneDigits(p.number || '');
      const rawIdPart = String(p.id || '').split('@')[0];
      const isSelf = Boolean(p.isSelf || (localMap.selfDigits && num && num === localMap.selfDigits));
      const crmHit = num ? localMap.byPhone.get(num) : null;
      const authorHit = p.id ? localMap.byAuthor.get(p.id) : '';
      const label = isSelf
        ? localMap.selfName
        : (p.name || crmHit?.name || authorHit || (p.number ? (String(p.number).startsWith('+') || isMaskedNum ? String(p.number) : '+' + p.number) : ''));
      if (label) {
        if (p.id) idToLabel.set(String(p.id), label);
        if (num) idToLabel.set(num, label);
        if (rawIdPart && /^[0-9]{5,20}$/.test(rawIdPart)) idToLabel.set(rawIdPart, label);
        addTail4(p.number || rawIdPart, label);
        knownNames.add(label);
      }
    }
    for (const [d, hit] of localMap.byPhone.entries()) {
      if (d && hit?.name && !idToLabel.has(d)) idToLabel.set(d, hit.name);
      if (d && hit?.name) addTail4(d, hit.name);
    }
    for (const [auth, nm] of localMap.byAuthor.entries()) {
      const part = String(auth || '').split('@')[0];
      if (auth && nm && !idToLabel.has(String(auth))) idToLabel.set(String(auth), nm);
      if (part && nm && !idToLabel.has(part)) idToLabel.set(part, nm);
    }
    // Single-pass token placeholder substitution prevents double-wrapping or HTML injection.
    const tokens = [];
    const stash = (label, isAll = false) => {
      const idx = tokens.length;
      tokens.push(`<span class="wa-mention-tag${isAll ? ' is-all' : ''}">@${esc(label)}</span>`);
      return `\u0001M${idx}\u0002`;
    };
    let work = raw;
    work = work.replace(/(^|[\s\u3000(\[（【])@(所有人|everyone)(?=$|[\s\u3000,，.。!！?？:：;；)\]）】])/gi, (_, pre, word) => pre + stash(word, true));
    // Masked-agent mode: site-api.cjs masks raw @<digits> into @[已脱敏号码 ***7812].
    // Resolve cleanly into @<memberName> via tokenized mentionedIds or unique participant tail-4!
    const msgMentionIds = Array.isArray(m?.mentionedIds) ? m.mentionedIds.map(x => String(x || '').trim()).filter(Boolean) : [];
    work = work.replace(/@\[已脱敏号码\s*\*{2,}([0-9]{4})\]/g, (_, tail4) => {
      for (const mid of msgMentionIds) {
        const hitP = participants.find(p => p && String(p.id || '') === mid);
        if (hitP) {
          const pTail = fidPhoneDigits(hitP.number || String(hitP.id || '').split('@')[0]).slice(-4);
          const lbl = idToLabel.get(mid);
          if (lbl && (!pTail || pTail === tail4)) return stash(lbl, false);
        }
      }
      if (msgMentionIds.length === 1 && idToLabel.has(msgMentionIds[0])) return stash(idToLabel.get(msgMentionIds[0]), false);
      if (tail4ToLabel.has(tail4) && !tail4Ambiguous.has(tail4)) return stash(tail4ToLabel.get(tail4), false);
      return stash(`尾号 ${tail4}`, false);
    });
    const namesSorted = [...knownNames].filter(Boolean).sort((a, b) => b.length - a.length);
    for (const nm of namesSorted) {
      const needle = '@' + nm;
      if (work.includes(needle)) work = work.split(needle).join(stash(nm, false));
    }
    work = work.replace(/(^|[\s\u3000(\[（【])@([0-9]{5,20})(?=$|[\s\u3000,，.。!！?？:：;；)\]）】])/g, (full, pre, digitsStr) => {
      const resolved = idToLabel.get(digitsStr);
      if (resolved) return pre + stash(resolved, false);
      if (msgMentionIds.length) return pre + stash(digitsStr, false);
      return full;
    });
    let safe = esc(work);
    for (let i = 0; i < tokens.length; i += 1) {
      safe = safe.split(`\u0001M${i}\u0002`).join(tokens[i]);
    }
    return safe;
  }
  // Media that cannot be had — gone from the phone, or the number is not connected — gives way to a short note.
  document.addEventListener('error', event => {
    const el = event.target, holder = el.closest?.('.openwa-media');
    if (!holder || !['IMG', 'VIDEO', 'AUDIO'].includes(el.tagName)) return;
    const note = document.createElement('span');
    note.className = 'openwa-media-missing';
    if (openwaCleanMode()) {
      const kind = el.tagName === 'IMG' ? (el.alt === 'Sticker' || el.alt === '贴图' ? 'Sticker' : 'Photo') : el.tagName === 'VIDEO' ? 'Video' : 'Audio';
      note.textContent = kind + ' unavailable';
    } else {
      note.textContent = (el.tagName === 'IMG' ? (el.alt === '贴图' ? '贴图' : '图片') : el.tagName === 'VIDEO' ? '视频' : '语音') + '暂时无法加载';
    }
    holder.replaceWith(note);
  }, true);

  // ---- the customer's picture ----
  // A customer of a linked number shows the profile picture WhatsApp gives for the chat, laid over the initials
  // wherever an avatar is drawn. Where there is none — or the customer hides it from this number — the server
  // answers without a picture, and the initials stay.
  function openwaSenderChatId(m) {
    const author = String(m?.author || '').trim();
    if (/^[0-9]{5,20}@(?:c\.us|lid)$/i.test(author)) return author.toLowerCase();
    const bare = author.split('@')[0].split(':')[0];
    if (/^[0-9]{5,20}$/.test(bare)) return `${bare}@${/@lid$/i.test(author) ? 'lid' : 'c.us'}`;
    const phoneDigits = String(m?.senderPhone || '').replace(/\D/g, '');
    if (phoneDigits.length >= 7 && phoneDigits.length <= 20) return `${phoneDigits}@c.us`;
    return '';
  }
  const OPENWA_DEF_USER_SVG = '<svg class="wa-av-svg" viewBox="0 0 48 48" fill="none" aria-hidden="true" focusable="false"><rect width="48" height="48" rx="24" fill="#eef2f7"/><circle cx="24" cy="18.2" r="7.1" fill="#94a3b8"/><path d="M8.8 44.8C10.5 36.4 16.5 30.8 24 30.8s13.5 5.6 15.2 14V48H8.8v-3.2Z" fill="#94a3b8" opacity=".92"/><circle cx="24" cy="24" r="23.4" stroke="rgba(148,163,184,.28)" stroke-width="1.2"/></svg>';
  function openwaDefaultAvatarSvg(isGroup) {
    if (typeof window.WA_DEFAULT_AVATAR_SVG === 'function') return window.WA_DEFAULT_AVATAR_SVG(isGroup);
    return isGroup ? icon('UsersRound') : OPENWA_DEF_USER_SVG;
  }
  const openwaAvatarEmpty = new Map(); // src -> expiresAtMs (prevents repeated 204 img flash on redraw)
  const OPENWA_AVATAR_EMPTY_TTL_MS = 10 * 60 * 1000;
  const OPENWA_AVATAR_EPOCH = 2; // bumped to clear legacy 1h browser-cached 204 responses
  const openwaAvatarVersions = new Map(); // chat/cid -> version string
  function openwaAvatarVerFor(chat, cid = '') {
    return openwaAvatarVersions.get(String(chat || '')) || (cid ? openwaAvatarVersions.get(String(cid)) : '') || String(OPENWA_AVATAR_EPOCH);
  }
  window.WA_BUMP_AVATAR_VERSION = (keys = [], ver = String(Date.now())) => {
    const cleanVer = String(ver || Date.now());
    const list = Array.isArray(keys) ? keys : [keys];
    for (const k of list) {
      const s = String(k || '').trim();
      if (s) openwaAvatarVersions.set(s, cleanVer);
    }
    openwaAvatarEmpty.clear();
    if (typeof render === 'function' && ui.view === 'inbox') render();
  };
  function openwaAvatar(c) {
    const isGroup = openwaIsGroup(c);
    const grpGlyph = isGroup
      ? `<span class="wa-group-avatar-glyph" aria-hidden="true">${openwaDefaultAvatarSvg(true)}</span>`
      : `<span class="wa-default-avatar-glyph" aria-hidden="true">${openwaDefaultAvatarSvg(false)}</span>`;
    const digits = fidPhoneDigits(c.phone || '');
    const waLinked = Boolean(c.account && account(c.account)?.linked && (c.waChat || digits.length >= 7));
    if (!waLinked) {
      if (!isGroup && c._crmId) {
        const av = encodeURIComponent(openwaAvatarVerFor(c.waChat || '', c._crmId));
        const crmSrc = `/api/crm/customers/${encodeURIComponent(c._crmId)}/avatar?av=${av}`;
        if ((openwaAvatarEmpty.get(crmSrc) || 0) <= Date.now()) {
          return grpGlyph + `<img class="openwa-avatar" src="${esc(crmSrc)}" alt="" loading="lazy">`;
        }
      }
      return grpGlyph;
    }
    const rawChat = c.waChat || digits + '@c.us';
    const chatParam = encodeURIComponent(rawChat);
    const cachedOnly = account(c.account)?.state !== 'online' ? '&cached=1' : '';
    const av = encodeURIComponent(openwaAvatarVerFor(rawChat, c._crmId || c.id || ''));
    const src = `/api/wa/avatar?account=${encodeURIComponent(c.account)}&chat=${chatParam}${cachedOnly}&av=${av}`;
    const emptyUntil = openwaAvatarEmpty.get(src) || 0;
    if (emptyUntil > Date.now()) return grpGlyph;
    return grpGlyph + `<img class="openwa-avatar" src="${esc(src)}" alt="" loading="lazy">`;
  }
  window.WA_GET_AVATAR_URL = (crmCust, { allowPhoneLookup = false } = {}) => {
    if (!crmCust || typeof crmCust !== 'object') return '';
    const cid = String(crmCust.id || crmCust.customerId || '').trim();
    const local = typeof window.WA_FIND_LOCAL_CUSTOMER === 'function' ? window.WA_FIND_LOCAL_CUSTOMER(crmCust) : null;
    if (local && local.account) {
      const a = account(local.account);
      if (a?.linked) {
        const digits = fidPhoneDigits(local.phone || '');
        const chat = local.waChat || (digits.length >= 7 ? digits + '@c.us' : '');
        if (chat) {
          const cachedOnly = a.state !== 'online' ? '&cached=1' : '';
          const av = encodeURIComponent(openwaAvatarVerFor(chat, cid || local._crmId || local.id || ''));
          return `/api/wa/avatar?account=${encodeURIComponent(local.account)}&chat=${encodeURIComponent(chat)}${cachedOnly}&av=${av}`;
        }
      }
    }
    if (!allowPhoneLookup) return '';
    const tokenOrJid = String(crmCust.waAvatarChat || '').trim();
    let targetChat = '';
    if (tokenOrJid) {
      targetChat = tokenOrJid;
    } else {
      const rawPhone = crmCust.primaryPhone || crmCust.customerPhone || (Array.isArray(crmCust.phones) && crmCust.phones[0]) || '';
      const digits = fidPhoneDigits(rawPhone);
      if (digits.length >= 7) targetChat = digits + '@c.us';
    }
    if (!targetChat) return '';
    const a = (data.accounts || []).find(x => x && x.linked && x.state === 'online')
      || (data.accounts || []).find(x => x && x.linked);
    if (!a) return '';
    const cachedOnly = a.state !== 'online' ? '&cached=1' : '';
    const av = encodeURIComponent(openwaAvatarVerFor(targetChat, cid));
    return `/api/wa/avatar?account=${encodeURIComponent(a.id)}&chat=${encodeURIComponent(targetChat)}${cachedOnly}&av=${av}`;
  };
  function openwaSelfAvatar(c, classes = 'small') {
    const owner = c?.account ? c : customer(c?.customerId);
    const a = account(owner?.account || c?.accountId);
    const digits = fidPhoneDigits(a?.number || a?.phone || '');
    const base = me() || { name: a?.name || '你', color: 'jade' };
    const rawName = base.name || a?.name || '你';
    const clean = openwaCleanMode();
    return avatar({
      name: clean ? openwaCleanName(rawName, '', digits ? '+' + digits : '', 'U') : rawName,
      ...(clean ? { initials: ' ' } : {}),
      color: a?.color || base.color || 'jade',
      account: a?.id || '',
      phone: digits.length >= 7 ? '+' + digits : '',
      waChat: digits.length >= 7 ? digits + '@c.us' : '',
    }, classes);
  }
  function openwaMessageAvatarHTML(c, m) {
    const clean = openwaCleanMode();
    if (m?.side === 'out') return openwaSelfAvatar(c, 'msg-avatar');
    if (openwaIsGroup(c)) {
      const sender = openwaSenderLabel(m);
      if (sender) {
        const tones = ['jade', 'blue', 'purple', 'peach', 'gold', 'slate'];
        const memberChat = openwaSenderChatId(m);
        const acctId = c?.account || '';
        return avatar({
          name: sender,
          ...(clean ? { initials: ' ' } : {}),
          color: tones[openwaSenderToneIndex(m)] || 'jade',
          ...(acctId && memberChat ? { account: acctId, waChat: memberChat } : {}),
        }, 'msg-avatar');
      }
    }
    const peer = c?.account ? c : (customer(c?.customerId) || { name: c?.customerName || '客', phone: c?.customerPhone || '', account: c?.accountId || '', waChat: c?.waChat || '', color: 'blue' });
    return avatar(clean ? { ...peer, initials: ' ', name: openwaCleanName(peer.name, peer.waName, peer.phone, 'C') } : peer, 'msg-avatar');
  }
  document.addEventListener('error', event => {
    if (event.target.classList?.contains('openwa-avatar')) {
      const src = event.target.getAttribute('src') || '';
      if (src) openwaAvatarEmpty.set(src, Date.now() + OPENWA_AVATAR_EMPTY_TTL_MS);
      event.target.remove();
    }
  }, true);
  // Drawing a conversation again must not stop a voice note or a video that is playing: its element takes the
  // place of its redrawn twin. Every full redraw goes through here; so does the AI module's own redraw.
  function openwaKeepPlaying(draw) {
    const playing = [...document.querySelectorAll('#messages audio, #messages video')].filter(media => !media.paused && !media.ended);
    draw();
    for (const media of playing) {
      const twin = [...document.querySelectorAll('#messages ' + media.tagName.toLowerCase())].find(x => x.getAttribute('src') === media.getAttribute('src'));
      if (twin) twin.replaceWith(media);
    }
  }
  // Drawing the page again must not move the list of conversations either: choosing a conversation far down the
  // list draws the page again, and the list used to jump back to its top. Where the list stands is noted whenever
  // it is scrolled and given back after every redraw, for as long as the list shows the same choice of
  // conversations — also when the list was out of sight in between, as it is on a narrow screen while a
  // conversation is open. Another number, filter or search shows its list from the top.
  const openwaListKey = () => [ui.account, ui.conversationFilter, ui.query].join('\n');
  const openwaListPlace = { key: openwaListKey(), top: 0 };
  document.addEventListener('scroll', event => {
    if (event.target.id === 'conversation-list') Object.assign(openwaListPlace, { key: openwaListKey(), top: event.target.scrollTop });
  }, true);
  function openwaHandleSearchInput(input, event) {
    ui.query = input.value;
    const clearBtn = document.getElementById('wa-search-clear-btn');
    if (clearBtn) clearBtn.hidden = !ui.query;
    if (event?.isComposing) return;
    const list = $('#conversation-list');
    if (!list) return;
    const scopedArchived = myCustomers().filter(ch => (ui.account === 'all' || ch.account === ui.account) && Boolean(ch.archived));
    const archivedStrip = ui.query.trim()
      ? ''
      : (ui.conversationFilter === 'archived'
        ? `<button type="button" class="wa-archived-bar is-active" data-action="conversationFilter" data-id="all">${icon('ArrowLeft')}<span>返回全部对话</span><b>${scopedArchived.length}</b></button>`
        : (scopedArchived.length ? `<button type="button" class="wa-archived-bar" data-action="conversationFilter" data-id="archived">${icon('Archive')}<span>已归档</span><b>${scopedArchived.length}</b></button>` : ''));
    list.innerHTML = archivedStrip + conversationRows();
    paintIcons(list);
    list.scrollTop = 0;
    Object.assign(openwaListPlace, { key: openwaListKey(), top: 0 });
  }
  document.addEventListener('compositionend', event => {
    if (event.target?.id === 'conversation-search') openwaHandleSearchInput(event.target, null);
  });
  document.addEventListener('input', event => {
    const list = $('#conversation-list');
    if (event.target.id !== 'conversation-search' || !list) return;
    list.scrollTop = 0;
    Object.assign(openwaListPlace, { key: openwaListKey(), top: 0 });
  });
  const openwaDraw = render;
  render = function() {
    openwaKeepPlaying(openwaDraw);
    const list = $('#conversation-list');
    if (!list) return;
    if (openwaListPlace.key === openwaListKey() && openwaListPlace.top) window.__waIgnoreMenuScrollUntil = Date.now() + 180;
    if (openwaListPlace.key !== openwaListKey()) Object.assign(openwaListPlace, { key: openwaListKey(), top: 0 });
    else if (openwaListPlace.top) list.scrollTop = openwaListPlace.top;
  };
  // Reset conversation list scroll back to the top (or cleanly reveal a newly added / replied / pinned chat near top)
  // so stale bottom scroll offsets never strand the sidebar at the bottom after actions that reorder a chat to the top.
  function openwaScrollListToTop(targetId = '') {
    Object.assign(openwaListPlace, { key: openwaListKey(), top: 0 });
    const list = $('#conversation-list');
    if (list) {
      window.__waIgnoreMenuScrollUntil = Date.now() + 180;
      list.scrollTop = 0;
    }
    requestAnimationFrame(() => {
      const cur = $('#conversation-list');
      if (!cur) return;
      window.__waIgnoreMenuScrollUntil = Date.now() + 180;
      if (targetId) {
        const row = [...cur.querySelectorAll('.conversation[data-id]')].find(r => r.dataset.id === targetId);
        if (row) {
          const rowTop = row.offsetTop;
          const rowBottom = rowTop + row.offsetHeight;
          cur.scrollTop = rowBottom <= cur.clientHeight ? 0 : Math.max(0, rowTop - 8);
          Object.assign(openwaListPlace, { key: openwaListKey(), top: cur.scrollTop });
          return;
        }
      }
      cur.scrollTop = 0;
      Object.assign(openwaListPlace, { key: openwaListKey(), top: 0 });
    });
  }
  window.openwaScrollListToTop = openwaScrollListToTop;
  // Deterministic bottom-pin & message-row anchor controller for #messages:
  // - Synchronous scroll positioning inside render() eliminates microtask/background-tab rAF races (scrollTop=0 trap).
  // - Layout shifts (lazy images, async CRM banners, translation patches, composer/sidebar resize, font load)
  //   keep the chat glued to the bottom whenever openwaAtEnd is true, without falsely flipping openwaAtEnd to false.
  // - Intentional user scroll-up yields immediately and preserves exact message-row anchor across background refreshes.
  let openwaAtEnd = true, openwaEndTop = 0;
  let openwaScrollCustomer = '';
  let openwaLastScrollH = 0, openwaLastClientH = 0;
  let openwaScrollRaf = 0;
  let openwaPinUntil = 0;
  let openwaUserScrollUntil = 0;
  let openwaSavedAnchor = null;
  let openwaResizeObs = null;
  let openwaResizeObservedEl = null;

  function openwaCancelScrollRaf() {
    if (openwaScrollRaf) {
      cancelAnimationFrame(openwaScrollRaf);
      openwaScrollRaf = 0;
    }
  }
  function openwaCaptureScrollAnchor(box) {
    if (!box) return null;
    const cid = box.dataset.customer || '';
    const boxTop = box.getBoundingClientRect().top;
    for (const row of box.querySelectorAll('.message-row[data-msg-id]')) {
      const r = row.getBoundingClientRect();
      if (r.bottom > boxTop + 4) {
        return { customer: cid, msgId: row.dataset.msgId || '', offset: r.top - boxTop, top: box.scrollTop };
      }
    }
    return { customer: cid, msgId: '', offset: 0, top: box.scrollTop };
  }
  function openwaSetScrollAnchor(box, anchor) {
    if (!box || !anchor) return;
    window.__waIgnoreMenuScrollUntil = Date.now() + 180;
    if (anchor.msgId) {
      const boxTop = box.getBoundingClientRect().top;
      for (const row of box.querySelectorAll('.message-row[data-msg-id]')) {
        if (row.dataset.msgId === anchor.msgId) {
          const curRelTop = row.getBoundingClientRect().top - boxTop;
          box.scrollTop = Math.max(0, box.scrollTop + (curRelTop - anchor.offset));
          openwaNoteEnd();
          return;
        }
      }
    }
    box.scrollTop = Math.max(0, Number(anchor.top) || 0);
    openwaNoteEnd();
  }
  function openwaNoteEnd() {
    const box = $('#messages');
    if (!box) return;
    openwaAtEnd = box.scrollHeight - box.clientHeight - box.scrollTop <= 40;
    openwaEndTop = box.scrollTop;
    openwaLastScrollH = box.scrollHeight;
    openwaLastClientH = box.clientHeight;
    openwaScrollCustomer = box.dataset.customer || '';
    if (openwaAtEnd) openwaSavedAnchor = null;
    else openwaSavedAnchor = openwaCaptureScrollAnchor(box);
  }
  function openwaShowEnd() {
    const box = $('#messages');
    if (!box) return;
    window.__waIgnoreMenuScrollUntil = Date.now() + 180;
    box.scrollTop = box.scrollHeight;
    openwaAtEnd = true;
    openwaEndTop = box.scrollTop;
    openwaLastScrollH = box.scrollHeight;
    openwaLastClientH = box.clientHeight;
    openwaScrollCustomer = box.dataset.customer || '';
    openwaSavedAnchor = null;
  }
  function openwaSchedulePinConfirm(cid) {
    openwaCancelScrollRaf();
    openwaScrollRaf = requestAnimationFrame(() => {
      openwaScrollRaf = 0;
      const box = $('#messages');
      if (!box || (cid && box.dataset.customer !== cid)) return;
      if (openwaAtEnd) openwaShowEnd();
    });
  }
  function openwaAttachMessagesObserver(box) {
    if (typeof ResizeObserver !== 'function') return;
    if (!openwaResizeObs) {
      openwaResizeObs = new ResizeObserver(() => {
        const cur = $('#messages');
        if (!cur) return;
        if (openwaAtEnd) {
          openwaShowEnd();
        } else {
          openwaLastScrollH = cur.scrollHeight;
          openwaLastClientH = cur.clientHeight;
        }
      });
    }
    if (openwaResizeObservedEl !== box) {
      openwaResizeObs.disconnect();
      openwaResizeObservedEl = box || null;
      if (box) openwaResizeObs.observe(box);
    }
  }
  function openwaCaptureMessagesScroll() {
    const box = $('#messages');
    if (!box) return null;
    const cid = box.dataset.customer || '';
    const sameCust = Boolean(cid && openwaScrollCustomer === cid);
    const atBottom = sameCust
      ? openwaAtEnd
      : (box.scrollHeight - box.clientHeight - box.scrollTop <= 48);
    const anchor = atBottom ? null : openwaCaptureScrollAnchor(box);
    if (anchor) openwaSavedAnchor = anchor;
    return { customer: cid, atBottom, anchor };
  }
  function openwaApplyMessagesScroll(prev) {
    openwaCancelScrollRaf();
    const box = $('#messages');
    if (!box) {
      openwaScrollCustomer = '';
      openwaSavedAnchor = null;
      openwaAttachMessagesObserver(null);
      return;
    }
    const cid = box.dataset.customer || '';
    openwaAttachMessagesObserver(box);
    const switched = !prev || prev.customer !== cid || openwaScrollCustomer !== cid;
    if (switched) {
      openwaScrollCustomer = cid;
      openwaSavedAnchor = null;
      openwaAtEnd = true;
      openwaPinUntil = Date.now() + 800;
      openwaShowEnd();
      openwaSchedulePinConfirm(cid);
      return;
    }
    if (prev.atBottom || openwaAtEnd) {
      openwaShowEnd();
      openwaSchedulePinConfirm(cid);
      return;
    }
    const anchor = prev.anchor || (openwaSavedAnchor?.customer === cid ? openwaSavedAnchor : null);
    if (anchor) openwaSetScrollAnchor(box, anchor);
    else openwaShowEnd();
  }
  function openwaMarkUserScrollIntent() {
    openwaUserScrollUntil = Date.now() + 400;
    openwaPinUntil = 0;
    openwaCancelScrollRaf();
  }
  function openwaSnapBottomOnFocus() {
    if (ui.view !== 'inbox' || !fid.chatOpen) return;
    if (matchMedia('(max-width:760px)').matches && !ui.mobileChat) return;
    const box = $('#messages');
    if (!box) return;
    if (fid.waChatSearchOpen && fid.waChatSearchQuery) return;
    openwaAtEnd = true;
    openwaSavedAnchor = null;
    openwaPinUntil = Date.now() + 800;
    openwaShowEnd();
    openwaSchedulePinConfirm(box.dataset.customer || '');
  }
  document.addEventListener('wheel', event => {
    if (event.target?.closest?.('#messages') && event.deltaY < 0) openwaMarkUserScrollIntent();
  }, { capture: true, passive: true });
  document.addEventListener('touchstart', event => {
    if (event.target?.closest?.('#messages')) openwaMarkUserScrollIntent();
  }, { capture: true, passive: true });
  document.addEventListener('pointerdown', event => {
    const box = event.target?.id === 'messages' ? event.target : null;
    if (box && event.offsetX >= box.clientWidth - 2) {
      openwaUserScrollUntil = Date.now() + 1200;
      openwaPinUntil = 0;
      openwaCancelScrollRaf();
    }
  }, true);
  document.addEventListener('keydown', event => {
    if (event.target?.id === 'messages' && ['PageUp', 'ArrowUp', 'Home'].includes(event.key)) openwaMarkUserScrollIntent();
  }, true);
  // Scrolling by hand changes the note. Layout growth/shrink while pinned keeps the bottom in view instead of drifting.
  document.addEventListener('scroll', event => {
    if (event.target.id !== 'messages') return;
    const box = event.target;
    const now = Date.now();
    const layoutChanged = box.scrollHeight !== openwaLastScrollH || box.clientHeight !== openwaLastClientH;
    if (box.scrollTop === openwaEndTop && !layoutChanged) return;
    if (openwaAtEnd) {
      const userActive = now <= openwaUserScrollUntil;
      const inPinWindow = now <= openwaPinUntil;
      const scrolledUpManually = box.scrollTop < openwaEndTop - 4 && (userActive || (!layoutChanged && !inPinWindow));
      if (!scrolledUpManually) {
        if (box.scrollHeight - box.clientHeight - box.scrollTop > 2) openwaShowEnd();
        else openwaNoteEnd();
        return;
      }
    }
    openwaNoteEnd();
  }, true);
  for (const type of ['load', 'loadedmetadata']) {
    document.addEventListener(type, event => {
      const box = event.target.closest?.('.openwa-media') && $('#messages');
      if (box && box.contains(event.target) && openwaAtEnd) openwaShowEnd();
      else {
        const msgBox = event.target?.closest?.('#messages');
        if (msgBox && (event.target.tagName === 'IMG' || event.target.tagName === 'VIDEO') && openwaAtEnd) openwaShowEnd();
      }
    }, true);
  }
  // The text font (plan 081) comes after the first drawing, and its letters take other room than the ones drawn
  // before it: a conversation that showed its end goes on showing it once a weight of the font is there.
  document.fonts?.forEach(face => {
    if (face.family.replace(/"/g, '') === 'HarmonyOS Sans SC') face.loaded.then(() => { if (openwaAtEnd) openwaShowEnd(); }, () => {});
  });

  function openwaCanResend(m) {
    if (!m || m.side !== 'out' || m.file || (m.type && m.type !== 'text')) return false;
    if (m.status === 'unknown') return Boolean(m.request);
    return m.status === 'failed' && Boolean(m.text);
  }

  // The mark after the time of a message the employee sent.
  function openwaMessageMark(m) {
    if (typeof openwaCleanMode === 'function' && openwaCleanMode()) {
      if (m.status === 'sending') return icon('Clock3');
      if (m.status === 'failed') return `<span class="openwa-mark warn">${icon('TriangleAlert')}${m.error === 'quoted-message-unavailable' ? 'Quote too old' : 'Not sent'}</span>`;
      if (m.status === 'unknown') return `<span class="openwa-mark warn">${icon('ClockAlert')}Pending</span>`;
      if (m.status === 'read' || m.status === 'played') return `<span class="openwa-mark read">${icon('CheckCheck')}</span>`;
      return icon(m.status === 'delivered' ? 'CheckCheck' : 'Check');
    }
    if (m.status === 'sending') return icon('Clock3') + '<span>发送中</span>';
    if (m.status === 'failed' && m.error === 'quoted-message-unavailable') return `<span class="openwa-mark warn" title="被引用的早期消息已超出 WhatsApp 缓存窗口（约最近 100 条），无法带引用发出">${icon('TriangleAlert')}引用已过窗</span>` + (openwaCanResend(m) ? `<button type="button" class="link" data-action="openwaResendNoQuote" ${fidActionID(m.id)}>取消引用重发</button>` : '');
    if (m.status === 'failed') return `<span class="openwa-mark warn">${icon('TriangleAlert')}未发送</span>` + (openwaCanResend(m) ? `<button type="button" class="link" data-action="openwaResend" ${fidActionID(m.id)}>重试</button>` : '');
    if (m.status === 'unknown') return `<span class="openwa-mark warn">${icon('ClockAlert')}结果待确认</span>` + (openwaCanResend(m) ? `<button type="button" class="link" data-action="openwaResend" ${fidActionID(m.id)}>重试</button>` : '');
    if (m.status === 'read' || m.status === 'played') return `<span class="openwa-mark read">${icon('CheckCheck')}已读</span>`;
    return icon(m.status === 'delivered' ? 'CheckCheck' : 'Check');
  }

  // The page's three states of a number: online, reconnect (it was linked and is not connected now), pending.
  function openwaSetState(a, link) {
    const before = a.state + '|' + a.linkState + '|' + a.number + '|' + a.name;
    if (link.state === 'online') {
      Object.assign(a, { state: 'online', linked: true, lastSync: '刚刚' });
      if (link.phone) a.number = '+' + link.phone;
      const nextName = String(link.name || '').trim();
      if (nextName) a.name = nextName;
    } else if (a.linked || a.state === 'reconnect') {
      Object.assign(a, { state: 'reconnect', linked: true, lastSync: a.state === 'reconnect' ? a.lastSync : '已断开' });
    } else {
      a.state = 'pending';
    }
    a.linkState = link.state;
    return before !== a.state + '|' + a.linkState + '|' + a.number + '|' + a.name;
  }

  // 号码管理 is a page of its own (plan 090): the menu leads to it, and the chat page has no switch any more.
  function openwaNumbersTop() {
    const quotaChip = openwaSlotsMeta.loaded
      ? `<span class="openwa-quota-chip${openwaSlotsMeta.usedSlots >= openwaSlotsMeta.maxSlots ? ' is-full' : ''}" title="每个 WhatsApp 号码运行在独立的 OpenWA 容器中以降低风控关联">${icon('Server')}独立容器槽位：<strong>${openwaSlotsMeta.usedSlots} / ${openwaSlotsMeta.maxSlots}</strong></span>`
      : '';
    return `<div class="fid-wa-top">${fidButton('扫码绑定','openwaBind','QrCode','gradient')}${quotaChip}${fidButton('刷新状态','openwaRefreshSlotsBtn','RefreshCw','slim')}</div>`;
  }

  function openwaProxyBadgeHTML(proxy) {
    if (!proxy || !proxy.enabled) return '<span class="openwa-egress-chip is-muted">机房直连</span>';
    if (proxy.forceDirect) return '<span class="openwa-egress-chip is-warn">临时直连</span>';
    if (proxy.activeMode === 'fallback_direct') return '<span class="openwa-egress-chip is-danger" title="住宅代理故障已自动退回机房 IP 保活">已退回机房</span>';
    return '<span class="openwa-egress-chip is-ok">静态住宅代理</span>';
  }

  function openwaSlotCellHTML(a) {
    const meta = openwaSlotsMeta.accountsById.get(a.id) || null;
    if (!meta) return '<span class="openwa-egress-chip is-muted">未分配槽位</span>';
    const slotLabel = `容器 #${meta.slotNum || (meta.slot === '1' ? 1 : 2)}`;
    const sharedTag = meta.sharedSlot
      ? '<span class="openwa-slot-pill is-warn" title="历史共容容器：建议空闲时段迁移至独立新容器以降低风控关联">共容 · 建议迁出</span>'
      : '';
    return `<div class="openwa-slot-cell"><span class="openwa-slot-pill">${esc(slotLabel)}</span>${sharedTag}${openwaProxyBadgeHTML(meta.proxy)}</div>`;
  }

  function openwaIdleSlotsHTML() {
    if (!openwaSlotsMeta.loaded) return '';
    const idleExtras = (openwaSlotsMeta.slots || []).filter(s => !s.primary && !s.occupied);
    if (!idleExtras.length) return '';
    const items = idleExtras.map(s => {
      const busy = ['starting', 'stopping', 'removing'].includes(s.state);
      const ready = s.state === 'ready' && s.envReady;
      const stTxt = s.state === 'starting' ? '正在初始化…' : s.state === 'failed' ? '启动异常' : ready ? '空闲可用' : (s.state || '待就绪');
      const tone = ready ? 'is-ok' : (s.state === 'failed' ? 'is-danger' : 'is-warn');
      return `<div class="openwa-idle-slot-card">
        <div class="openwa-idle-slot-info">
          <span class="openwa-slot-pill">独立容器 #${s.slotNum}</span>
          <span class="openwa-egress-chip ${tone}">${esc(stTxt)}</span>
          ${openwaProxyBadgeHTML(s.proxy)}
        </div>
        <div class="openwa-idle-slot-ops">
          ${ready ? fidButton('在此槽位扫码', 'openwaBindSlot', 'QrCode', 'tint slim', fidActionID(s.slot)) : ''}
          ${s.removable && !busy ? fidButton('释放闲置容器', 'openwaReleaseSlotAsk', 'Trash2', 'slim', fidActionID(s.slot)) : ''}
        </div>
      </div>`;
    }).join('');
    return `<div class="openwa-idle-slots" data-openwa-idle-slots>
      <div class="openwa-idle-slots-head"><strong>闲置独立容器槽位</strong><span>可直接扫码绑定新号，或释放以回收服务器内存</span></div>
      <div class="openwa-idle-slots-list">${items}</div>
    </div>`;
  }

  function renderOpenwaNumbers() {
    if (!openwaSlotsMeta.loaded && openwaServer?.configured) {
      openwaLoadSlotsMeta({ renderAfter: true }).catch(() => {});
    }
    const list = myAccounts();
    const chatCounts = new Map();
    for (const c of myCustomers()) chatCounts.set(c.account, (chatCounts.get(c.account) || 0) + 1);
    const rows = list.map(a => {
      const count = chatCounts.get(a.id) || 0;
      const slotMeta = openwaSlotsMeta.accountsById.get(a.id) || null;
      const migrateBtn = count > 0 ? fidButton('迁移至新号','openwaMigrate','ArrowRightLeft','slim',fidActionID(a.id)) : '';
      const isolateBtn = slotMeta?.sharedSlot && a.state !== 'pending'
        ? fidButton('迁至独立容器','openwaMigrateSlotAsk','Server','tint slim',fidActionID(a.id))
        : '';
      const actions = a.state === 'pending'
        ? fidButton('扫码绑定','openwaBind','QrCode','tint',fidActionID(a.id)) + migrateBtn
        : fidButton('进入聊天','openwaOpenChat','MessageCircle',a.state==='online'?'tint':'',fidActionID(a.id)) +
          (a.state==='online' ? '' : fidButton('重新连接','connect','RefreshCw','tint',fidActionID(a.id))) +
          isolateBtn +
          migrateBtn +
          fidButton('解除绑定','openwaUnlinkAsk','','slim',fidActionID(a.id));
      const personaCell = typeof aiAccountPersonaSelectHtml === 'function' ? aiAccountPersonaSelectHtml(a.id, false) : '—';
      return `<tr>
        <td><strong>${esc(a.name)}</strong><span class="openwa-row-meta">${esc(a.number)}</span></td>
        <td><span class="state-text ${a.state==='reconnect'?'warn':''}"><span class="state-dot ${a.state==='reconnect'?'warning':a.state==='pending'?'offline':''}"></span>${openwaState(a)}</span></td>
        <td>${openwaSlotCellHTML(a)}</td>
        <td>${esc(member(a.owner)?.name||'未分配')}</td>
        <td>${personaCell}</td>
        <td>${chatCounts.get(a.id)||0}</td>
        <td>${esc(a.lastSync||'—')}</td>
        <td><div class="openwa-row-actions">${actions}</div></td>
      </tr>`;
    }).join('');
    const notice = !openwaServer ? '' : !openwaServer.configured ? '<span class="tag slate">服务器尚未接入 WhatsApp 连接</span>'
      : !openwaServer.reachable ? '<span class="tag slate">连接服务暂时不可用</span>' : '';
    const cards = list.length ? `<div class="mob-card-list mob-number-cards">${list.map(a => {
      const count = chatCounts.get(a.id) || 0;
      const slotMeta = openwaSlotsMeta.accountsById.get(a.id) || null;
      const migrateBtn = count > 0 ? fidButton('迁移','openwaMigrate','ArrowRightLeft','slim',fidActionID(a.id)) : '';
      const isolateBtn = slotMeta?.sharedSlot && a.state !== 'pending'
        ? fidButton('迁独立容器','openwaMigrateSlotAsk','Server','tint slim',fidActionID(a.id))
        : '';
      const actions = a.state === 'pending'
        ? fidButton('扫码绑定','openwaBind','QrCode','blue slim',fidActionID(a.id)) + migrateBtn
        : fidButton('进入聊天','openwaOpenChat','MessageCircle',a.state==='online'?'blue slim':'slim',fidActionID(a.id)) +
          (a.state==='online' ? '' : fidButton('重连','connect','RefreshCw','tint slim',fidActionID(a.id))) +
          isolateBtn +
          migrateBtn +
          fidButton('解绑','openwaUnlinkAsk','','slim danger',fidActionID(a.id));
      return `<article class="mob-card">
        <div class="mob-card-top">
          <div class="mob-card-title-wrap"><strong>${esc(a.name)}</strong><small>${esc(a.number || '未绑定号码')}</small></div>
          <span class="state-text ${a.state==='reconnect'?'warn':''}"><span class="state-dot ${a.state==='reconnect'?'warning':a.state==='pending'?'offline':''}"></span>${openwaState(a)}</span>
        </div>
        <div class="mob-card-meta">${openwaSlotCellHTML(a)}</div>
        <div class="mob-card-meta"><span>会话 ${count}</span><span>·</span><span>活跃 ${esc(a.lastSync||'—')}</span></div>
        ${typeof aiAccountPersonaSelectHtml === 'function' ? `<div class="mob-card-persona"><small>默认人设</small>${aiAccountPersonaSelectHtml(a.id, true)}</div>` : ''}
        <div class="mob-card-actions">${actions}</div>
      </article>`;
    }).join('')}</div>` : `<div class="mob-card-list mob-number-cards"><div class="mob-card-empty">${icon('Smartphone')}<p>还没有号码，点击「扫码绑定」开始。</p></div></div>`;
    return `<section class="fid-page fid-wa fid-wa-numbers">
      ${openwaNumbersTop()}
      <div class="fid-table-card openwa-panel">
        <div class="openwa-panel-head">${fidHead('号码管理','一机一号独立 OpenWA 容器隔离；支持配额内自动创建独立容器、独立静态住宅 IP 出口与按号设置默认 AI 人设。')}<div class="openwa-head-tools">${typeof aiSubsitePersonaSelectHtml === 'function' ? aiSubsitePersonaSelectHtml() : ''}${notice}</div></div>
        ${cards}
        ${fidTable('fid-numbers-table',['WhatsApp 号码','连接状态','独立容器 / 出口','负责人','默认 AI 人设','会话','最近活跃','操作'],rows,'还没有号码，点击「扫码绑定」开始。',true,'Smartphone')}
        ${openwaIdleSlotsHTML()}
      </div>
    </section>`;
  }

  function openwaDialogContent(title, body, footer, focus) {
    if (!openwaDialog.open || !$('#openwa-dialog-body')) {
      fidDialog(title, body, footer);
      openwaDialog.classList.add('openwa-pair-dialog');
    } else {
      openwaDialog.setAttribute('aria-label', title);
      $('#dialog .modal-head h2').textContent = title;
      $('#openwa-dialog-body').outerHTML = body;
      $('#dialog .modal-footer').innerHTML = footer;
      paintIcons(openwaDialog);
    }
    $('#dialog '+focus)?.focus();
  }

  function openwaShowPairing() {
    const pair = openwaPairing;
    const title = pair.mode === 'migrate-slot' ? '迁移至独立 OpenWA 容器'
      : pair.mode === 'bind' ? '扫码绑定 WhatsApp Business' : '重新连接';
    const description = pair.label ? `<p>${esc(pair.label)}</p>` : '';
    const slotTag = pair.targetSlot ? `<p class="openwa-pair-slot-note">目标容器：<strong>独立容器 #${esc(pair.targetSlot === '1' ? '1' : String(pair.targetSlot).replace(/^s/i, ''))}</strong>（一机一号隔离）</p>` : '';
    const droppedList = pair.mode === 'bind' && !account(pair.accountId)
      ? myAccounts().filter(a => a.state === 'reconnect' || (a.linked && a.state !== 'online'))
      : [];
    const dupWarn = droppedList.length && pair.phase !== 'error'
      ? `<div class="openwa-pair-dup-warn" role="note" style="margin:8px 0 4px;padding:8px 10px;border-radius:8px;background:#fff7ed;border:1px solid #fed7aa;color:#9a3412;font-size:12px;line-height:1.45;display:flex;gap:6px;align-items:flex-start;text-align:left">${icon('TriangleAlert')}<span>当前号池有已断开账号（${esc(droppedList.map(a => a.name || a.number).slice(0, 2).join('、'))}${droppedList.length > 2 ? ' 等' : ''}）。若是原号掉线，请勿新建账号，直接去原账号点击「重新连接」扫码。</span></div>`
      : '';
    const status = pair.phase === 'scan' && pair.qr
      ? `<div class="openwa-qr" role="img" aria-label="WhatsApp 关联设备二维码"><img alt="" width="264" height="264" src="${esc(pair.qr)}"></div><div class="openwa-pair-state"><span class="state-dot warning"></span>等待扫码</div>`
      : pair.phase === 'error'
        ? `<div class="openwa-pair-state openwa-pair-error" role="alert" tabindex="-1"><span class="state-dot offline"></span><strong>${esc(pair.error)}</strong></div>`
        : pair.phase === 'provisioning'
          ? `<div class="openwa-pair-state" role="status" tabindex="-1">${icon('LoaderCircle')}<strong>${esc(pair.provisionMsg || '正在为新号码启动独立 OpenWA 容器，约需 15–30 秒…')}</strong></div>`
          : `<div class="openwa-pair-state" role="status" tabindex="-1">${icon('LoaderCircle')}<strong>${pair.phase === 'verifying' ? '已扫码，正在验证…' : pair.mode === 'bind' || pair.mode === 'migrate-slot' ? '正在准备二维码…' : '正在恢复连接…'}</strong></div>`;
    const errAction = pair.phase !== 'error' ? ''
      : pair.duplicateOf && openwaVisibleAccount(pair.duplicateOf)
        ? fidButton('去重连原账号', 'openwaReconnectExisting', 'RefreshCw', 'blue', fidActionID(pair.duplicateOf))
        : pair.duplicateOf
          ? ''
          : fidButton(pair.expired ? '刷新二维码' : '重试','openwaRetry','RefreshCw','blue');
    openwaDialogContent(title, `<div id="openwa-dialog-body" class="modal-body openwa-pair-body">
      <div class="openwa-pair-copy"><strong>在手机上打开 WhatsApp Business</strong><p>选择「关联设备」→「关联新设备」，扫描二维码。</p>${description}${slotTag}${dupWarn}</div>
      ${status}
      <p class="openwa-pair-hint">${pair.mode === 'migrate-slot' ? '迁移过程完整保留全部历史聊天记录、客户档案与标签，仅需当前号码重新扫码 1 次。' : '二维码会自动更换；扫码没有成功时，请等新的二维码出现后再扫。绑定后，这个号码的新消息会显示在在线聊天里。'}</p>
    </div>`, fidButton('取消','close')+errAction,
      pair.phase === 'error' ? (pair.duplicateOf ? '[data-action="openwaReconnectExisting"], [data-action="close"]' : '[data-action="openwaRetry"]') : '.openwa-pair-state');
  }

  // One answer of the server about the number that is being linked.
  function openwaPairStep(pair, link) {
    if (link.state === 'online') return openwaFinish(pair, link);
    const phase = link.state === 'scan' ? 'scan' : link.state === 'verifying' ? 'verifying' : link.state === 'starting' ? 'starting' : 'error';
    const error = phase !== 'error' ? '' : link.state === 'attention' ? (link.error || '需要先在手机上完成 WhatsApp 的验证，然后重试。') : '二维码已失效或连接中断，请重试。';
    const qr = phase === 'scan' ? link.qr || '' : '';
    if (phase === 'scan' && !pair.scanSince) pair.scanSince = Date.now();
    if (phase === pair.phase && qr === pair.qr && error === pair.error) return;
    if (qr !== pair.qr) pair.qrAt = Date.now();
    Object.assign(pair, { phase, qr, error });
    openwaShowPairing();
  }

  async function openwaEnsureFreeSlot(pair) {
    const meta = await openwaLoadSlotsMeta({ renderAfter: false });
    if (openwaPairing !== pair) return null;
    if (pair.targetSlot) {
      const matched = (meta.slots || []).find(s => s.slot === pair.targetSlot);
      if (matched && matched.state === 'ready' && matched.envReady && !matched.occupied) return matched.slot;
    }
    const existingEmpty = (meta.slots || []).find(s => s.state === 'ready' && s.envReady && !s.occupied);
    if (existingEmpty) {
      pair.targetSlot = existingEmpty.slot;
      return existingEmpty.slot;
    }
    // Check if an extra slot is already booting from an earlier request
    let booting = (meta.slots || []).find(s => !s.occupied && s.state === 'starting');
    if (!booting) {
      if (!meta.provisioned) {
        if (!meta.isolateSlots) return '';
        Object.assign(pair, { phase: 'error', qr: '', error: '当前所有容器槽位均已占用，请联系管理员扩容。' });
        openwaShowPairing();
        return null;
      }
      if (meta.usedSlots >= meta.maxSlots) {
        Object.assign(pair, { phase: 'error', qr: '', error: `独立容器槽位已达上限（${meta.usedSlots} / ${meta.maxSlots}），请联系主管扩容或先释放闲置容器。` });
        openwaShowPairing();
        return null;
      }
      Object.assign(pair, { phase: 'provisioning', qr: '', error: '', provisionMsg: '正在创建独立 OpenWA 容器，约需 15–30 秒…' });
      openwaShowPairing();
      const created = await openwaAuthSlotsCall('POST', '', {});
      if (openwaPairing !== pair) return null;
      if (created.status !== 202 && created.status !== 200) {
        Object.assign(pair, { phase: 'error', qr: '', error: openwaProblem(created) });
        openwaShowPairing();
        return null;
      }
      booting = { slot: created.body.slot, slotNum: Number(String(created.body.slot || '').replace(/^s/i, '')) || 2 };
    }
    const targetSlot = booting.slot;
    const slotNum = booting.slotNum || Number(String(targetSlot).replace(/^s/i, '')) || 2;
    pair.targetSlot = targetSlot;
    Object.assign(pair, { phase: 'provisioning', qr: '', error: '', provisionMsg: `正在启动独立容器 #${slotNum}，请稍候…` });
    openwaShowPairing();
    const deadline = Date.now() + 95000;
    while (Date.now() < deadline) {
      await openwaWait(2000);
      if (openwaPairing !== pair) return null;
      const next = await openwaLoadSlotsMeta({ renderAfter: false });
      const found = (next.slots || []).find(s => s.slot === targetSlot);
      if (found && found.state === 'ready' && found.envReady) {
        pair.startedAt = Date.now();
        Object.assign(pair, { phase: 'starting', provisionMsg: '' });
        openwaShowPairing();
        return targetSlot;
      }
      if (found && found.state === 'failed') {
        Object.assign(pair, { phase: 'error', qr: '', error: '独立容器启动失败，请重试或联系运维排查。' });
        openwaShowPairing();
        return null;
      }
    }
    Object.assign(pair, { phase: 'error', qr: '', error: '独立容器启动超时，请点击「重试」检查状态。' });
    openwaShowPairing();
    return null;
  }

  async function openwaRequestLink(pair) {
    if (pair.mode === 'migrate-slot') {
      const targetSlot = await openwaEnsureFreeSlot(pair);
      if (openwaPairing !== pair || !targetSlot) return;
      const answer = await openwaCall('POST', 'migrate-slot', { account: pair.accountId, targetSlot });
      if (openwaPairing !== pair) return openwaAbandon(pair);
      if (answer.status === 200) {
        pair.migratedDone = true;
        openwaLoadSlotsMeta({ renderAfter: true }).catch(() => {});
        openwaPairStep(pair, answer.body);
      } else {
        Object.assign(pair, { phase: 'error', qr: '', error: openwaProblem(answer) });
        openwaShowPairing();
      }
      if (openwaPairing === pair && pair.phase !== 'error') openwaNextPoll(pair);
      return;
    }
    let slotToUse = pair.targetSlot || '';
    const isNewAccount = pair.mode === 'bind' && !openwaSlotsMeta.accountsById.has(pair.accountId);
    if (isNewAccount && !pair.expired) {
      const readySlot = await openwaEnsureFreeSlot(pair);
      if (openwaPairing !== pair) return;
      if (readySlot === null) return;
      slotToUse = readySlot;
    }
    const payload = {
      account: pair.accountId,
      ...(pair.expired ? { fresh: true } : {}),
      ...(slotToUse ? { slot: slotToUse } : {}),
    };
    const answer = await openwaCall('POST', 'link', payload);
    if (openwaPairing !== pair) return openwaAbandon(pair);
    if (answer.status === 200) pair.expired = false;
    if (answer.status === 200) {
      openwaLoadSlotsMeta({ renderAfter: false }).catch(() => {});
      openwaPairStep(pair, answer.body);
    } else {
      Object.assign(pair, {
        phase: 'error',
        qr: '',
        error: openwaProblem(answer),
        duplicateOf: answer.body?.error === 'duplicate-phone' ? (answer.body.existingAccountId || 'dup') : '',
      });
      if (answer.body?.error === 'duplicate-phone') openwaLoadSlotsMeta({ renderAfter: true }).catch(() => {});
      openwaShowPairing();
    }
    if (openwaPairing === pair && pair.phase !== 'error') openwaNextPoll(pair);
  }

  function openwaNextPoll(pair) {
    clearTimeout(pair.timer);
    const delay = pair.pollErrors ? Math.min(30000, OPENWA_BUSY_POLL_MS * 2 ** pair.pollErrors)
      : (pair.phase === 'scan' ? OPENWA_SCAN_POLL_MS : OPENWA_BUSY_POLL_MS);
    pair.timer = setTimeout(() => openwaPoll(pair), delay);
  }

  async function openwaPoll(pair) {
    if (openwaPairing !== pair || pair.polling) return;
    pair.polling = true;
    try {
      const answer = await openwaCall('GET', 'link?account=' + encodeURIComponent(pair.accountId));
      if (openwaPairing !== pair) return;
      if (answer.status === 200) {
        pair.pollErrors = 0;
        openwaPairStep(pair, answer.body);
      } else if (answer.status === 409 && answer.body?.error === 'duplicate-phone') {
        pair.pollErrors = 0;
        Object.assign(pair, {
          phase: 'error',
          qr: '',
          error: openwaProblem(answer),
          duplicateOf: answer.body.existingAccountId || 'dup',
        });
        openwaLoadSlotsMeta({ renderAfter: true }).catch(() => {});
        return openwaShowPairing();
      } else if (answer.status === 404) {
        pair.pollErrors = 0;
        openwaPairStep(pair, { state: 'missing' });
      } else {
        pair.pollErrors = (pair.pollErrors || 0) + 1;
        if (pair.pollErrors >= OPENWA_PAIR_ERROR_MAX || Date.now() - (pair.startedAt || 0) > OPENWA_SCAN_LIMIT_MS) {
          Object.assign(pair, { phase: 'error', qr: '', error: openwaProblem(answer) });
          return openwaShowPairing();
        }
      }
      if (openwaPairing !== pair) return;
      const qrStale = pair.qr && pair.qrAt && Date.now() - pair.qrAt > openwaQrLife;
      const scanTimedOut = pair.scanSince && Date.now() - pair.scanSince > OPENWA_SCAN_LIMIT_MS;
      if (pair.phase === 'scan' && (qrStale || scanTimedOut)) {
        // The code is no longer renewed, or three minutes have passed: stop polling and stop the OpenWA scan session
        // so it does not keep requesting QR codes from WhatsApp in the background.
        Object.assign(pair, { phase: 'error', qr: '', error: '二维码已过期，请点击「刷新二维码」获取新的二维码。', expired: true });
        openwaStopScan(pair.accountId);
        return openwaShowPairing();
      }
      if ((pair.phase === 'starting' || pair.phase === 'verifying') && Date.now() - (pair.startedAt || 0) > OPENWA_SCAN_LIMIT_MS) {
        Object.assign(pair, { phase: 'error', qr: '', error: '二维码等待超时，请点击「刷新二维码」重试。', expired: true });
        openwaStopScan(pair.accountId);
        return openwaShowPairing();
      }
      if (pair.phase !== 'error') openwaNextPoll(pair);
    } finally {
      pair.polling = false;
    }
  }

  function openwaBeginPairing(mode, a, { targetSlot = '' } = {}) {
    if (openwaServer && !openwaServer.configured) return toast('服务器尚未接入 WhatsApp 连接，请联系管理员。');
    if (openwaPairing) openwaAbandon(openwaPairing);
    const pair = openwaPairing = { mode, accountId: a?.id || nextId('a'), targetSlot: targetSlot || '', label: a ? a.name + (fidPhoneDigits(a.number).length >= 7 ? ' · ' + a.number : '') : '', phase: 'starting', provisionMsg: '', qr: '', error: '', held: [], startedAt: Date.now(), scanSince: 0, qrAt: 0, pollErrors: 0, polling: false };
    openwaShowPairing();
    openwaRequestLink(pair);
  }

  // The dialog was closed before the number came online. A number that was never linked leaves nothing behind;
  // an existing number stops waiting for a scan so OpenWA does not keep refreshing QR codes.
  function openwaAbandon(pair) {
    clearTimeout(pair.timer);
    if (pair.done) return;
    if (!account(pair.accountId)?.linked) openwaCall('POST', 'unlink', { account: pair.accountId });
    else openwaStopScan(pair.accountId);
  }

  function openwaFinish(pair, link) {
    const linkDigits = fidPhoneDigits(link.phone || '');
    const dupAcc = linkDigits.length >= 7
      ? data.accounts.find(x => x && x.id !== pair.accountId && fidPhoneDigits(x.number || '') === linkDigits)
      : null;
    if (dupAcc) {
      clearTimeout(pair.timer);
      openwaCall('POST', 'unlink', { account: pair.accountId }).catch(() => {});
      Object.assign(pair, {
        phase: 'error',
        qr: '',
        duplicateOf: dupAcc.id,
        error: openwaDuplicatePhoneMessage({
          existingAccountId: dupAcc.id,
          existingAccountName: dupAcc.name,
          existingNumber: dupAcc.number,
          phone: linkDigits,
        }),
      });
      openwaLoadSlotsMeta({ renderAfter: true }).catch(() => {});
      return openwaShowPairing();
    }
    pair.done = true;
    clearTimeout(pair.timer);
    openwaPairing = null;
    let a = account(pair.accountId);
    if (!a) {
      a = { id: pair.accountId, name: link.name || 'WhatsApp · ' + String(link.phone || '').slice(-4), owner: ui.persona, number: '', country: '', note: '',
        color: ['jade','blue','peach','purple','gold'][data.accounts.length % 5], createdAt: fidDay() };
      data.accounts.push(a);
    }
    openwaSetState(a, link);
    // What the feed brought for this number before it was recorded here.
    for (const e of pair.held) openwaApply(e);
    persist();
    openwaLoadSlotsMeta({ renderAfter: true }).catch(() => {});
    render();
    const bind = pair.mode === 'bind';
    const migrated = pair.mode === 'migrate-slot';
    const action = (bind || migrated) ? 'openwaOpenChat' : 'openwaReturnToChat';
    const inChat = ui.view === 'inbox';
    const label = !bind && !migrated && inChat && fid.chatOpen ? '返回当前会话' : '进入在线聊天';
    openwaDialogContent(migrated ? '已迁移至独立容器' : bind ? '绑定成功' : '连接已恢复', `<div id="openwa-dialog-body" class="modal-body openwa-pair-body">
      <div class="openwa-success-mark">${icon('Check')}</div>
      <div class="openwa-pair-copy"><strong>${esc(a.name)}</strong><p>${esc(a.number)} · 在线</p></div>
      <p class="openwa-pair-hint">${migrated ? '该号码已独立运行在专属 OpenWA 容器中，全部历史聊天记录完整保留。' : bind ? '客户给这个号码发消息后，会话会显示在在线聊天里。' : '原有会话和草稿已保留。'}</p>
    </div>`, fidButton('完成','close')+fidButton(label,action,'ArrowRight','blue',fidActionID(a.id)),
      `[data-action="${action}"]`);
  }

  function openwaOpenChat(id) {
    const a = openwaVisibleAccount(id);
    if (!a) return;
    const direct = openwaOrder(myCustomers().filter(c => c.account === id && !openwaIsGroup(c)))[0];
    const grp = !direct ? openwaOrder(myCustomers().filter(c => c.account === id && openwaIsGroup(c)))[0] : null;
    const c = direct || grp || null;
    if (openwaDialog.open) close();
    Object.assign(ui, {account:id, customer:c?.id||null, query:'', conversationFilter:grp ? 'groups' : 'all', mobileChat:Boolean(c), profileTab:'details'});
    fid.waTab = 'chat';
    fid.chatOpen = Boolean(c);
    navigate('inbox');
    if (c) $('.chat-person h2')?.focus({preventScroll:true});
    else $('#account-filter')?.focus({preventScroll:true});
  }

  function openwaReconnect(id) {
    const a = openwaVisibleAccount(id);
    if (!a || a.state === 'online') return;
    // An intact session comes back without a scan; otherwise the server answers with a new QR code.
    openwaBeginPairing(a.state === 'pending' ? 'bind' : 'reconnect', a);
  }

  const OPENWA_OFFLINE_MS = 15000;
  const openwaConn = { downSince: 0, offline: false, timer: 0 };
  function openwaConnOk() {
    clearTimeout(openwaConn.timer);
    openwaConn.timer = 0;
    const was = openwaConn.offline || Boolean(openwaServer?.configured && !openwaServer.reachable);
    openwaConn.downSince = 0;
    openwaConn.offline = false;
    if (openwaServer?.configured) openwaServer.reachable = true;
    if (was && ui.view === 'inbox') openwaRefresh();
  }
  function openwaConnFail() {
    if (!openwaConn.downSince) openwaConn.downSince = Date.now();
    if (openwaConn.offline) return;
    const left = OPENWA_OFFLINE_MS - (Date.now() - openwaConn.downSince);
    if (left <= 0) {
      openwaConn.offline = true;
      if (ui.view === 'inbox') openwaRefresh();
    } else if (!openwaConn.timer) {
      openwaConn.timer = setTimeout(() => {
        openwaConn.timer = 0;
        if (openwaConn.downSince && !openwaConn.offline && !window.WA_SITE?.halted?.()) {
          openwaConn.offline = true;
          if (ui.view === 'inbox') openwaRefresh();
        }
      }, left);
    }
  }
  function openwaConnBannerHTML(c) {
    if (openwaConn.offline || (openwaServer?.configured && !openwaServer.reachable)) {
      const qCnt = Number(openwaOutbox.counts?.queued || 0);
      return `<div class="openwa-conn-banner is-error" role="alert"><span>${icon('TriangleAlert')}OpenWA 传输管道暂时中断（SCRM 逻辑引擎、历史记录、头像与邮件均正常）${qCnt ? ` · 待发队列 ${qCnt} 条` : ''}</span><a class="fid-btn slim" href="/numbers" data-nav="numbers">前往号码管理</a></div>`;
    }
    if (!c) {
      const dropped = myAccounts().find(a => a.state === 'reconnect' || a.state === 'missing');
      if (dropped) return `<div class="openwa-conn-banner is-warn" role="alert"><span>${icon('TriangleAlert')}号码「${esc(dropped.name)}」OpenWA 管道已断开；SCRM 历史与资料完整保留，新消息可自动排队或转邮件。</span><a class="fid-btn slim" href="/numbers" data-nav="numbers">去扫码重连</a></div>`;
    }
    return '';
  }

  // Wave M2A: Server-backed Durable Outbox state (OpenWA low-availability pipe decoupling)
  const openwaOutbox = { loaded: false, items: [], counts: { queued: 0, failed: 0, sent: 0 } };
  async function openwaLoadOutbox({ renderAfter = false } = {}) {
    const answer = await openwaCall('GET', 'outbox');
    if (answer.status === 200 && answer.body?.ok) {
      openwaOutbox.loaded = true;
      openwaOutbox.items = Array.isArray(answer.body.items) ? answer.body.items : [];
      openwaOutbox.counts = answer.body.counts || { queued: 0, failed: 0, sent: 0 };
      if (renderAfter) openwaRefresh();
    }
    return openwaOutbox;
  }
  function openwaOutboxForCustomer(c) {
    if (!c) return [];
    const cid = String(c.id || '');
    const chat = String(c.waChat || '');
    const dg = fidPhoneDigits(c.phone);
    return (openwaOutbox.items || []).filter(it => {
      if (!it || !['queued', 'sending', 'failed'].includes(it.status)) return false;
      if (cid && it.customerId && it.customerId === cid) return true;
      if (chat && it.chat === chat) return true;
      if (dg.length >= 7 && String(it.chat || '').replace(/\D+/g, '') === dg) return true;
      return false;
    });
  }
  function openwaOutboxStripHTML(c) {
    const list = openwaOutboxForCustomer(c);
    if (!list.length) return '';
    const altOnline = myAccounts().find(x => x.id !== c.account && x.state === 'online') || null;
    const rows = list.slice(0, 4).map(it => {
      const isFail = it.status === 'failed';
      const badge = isFail ? `<span class="wa-obx-badge is-fail">投递失败 (${esc(it.lastError || 'offline')})</span>` : '<span class="wa-obx-badge">排队待发 · 恢复自动投递</span>';
      const rerouteBtn = altOnline
        ? `<button type="button" class="fid-btn slim tint" data-action="openwaOutboxReroute" data-id="${esc(it.id)}" data-target="${esc(altOnline.id)}" title="切至在线号「${esc(altOnline.name)}」立即重发">切在线号发</button>`
        : '';
      return `<div class="wa-obx-row" data-obx-id="${esc(it.id)}">
        <div class="wa-obx-main">${badge}<span class="wa-obx-text">${esc(it.text)}</span></div>
        <div class="wa-obx-ops">
          <button type="button" class="fid-btn slim" data-action="openwaOutboxRetry" data-id="${esc(it.id)}">立即重投</button>
          ${rerouteBtn}
          ${!openwaIsGroup(c) ? `<button type="button" class="fid-btn slim" data-action="openwaFallbackEmail" data-id="${esc(c.id)}" data-obx-text="${esc(it.text)}">转邮件</button>` : ''}
          <button type="button" class="fid-btn slim danger" data-action="openwaOutboxCancel" data-id="${esc(it.id)}">取消</button>
        </div>
      </div>`;
    }).join('');
    return `<div class="wa-outbox-strip" role="region" aria-label="SCRM 持久化待发队列" data-wa-outbox-strip="1">
      <div class="wa-obx-head"><span>${icon('Clock')}<strong>SCRM 待发队列（${list.length} 条）</strong><small>OpenWA 管道恢复后自动按序重投，绝不丢消息</small></span></div>
      ${rows}
    </div>`;
  }

  const openwaIsMobile = () => matchMedia('(max-width:760px)').matches;
  let mobComposerTray = false, mobCrmOpen = false, mobTrayCustomer = '', mobLastWinW = innerWidth;
  function mobComposerTrayHTML(c) {
    if (!c) return '';
    const isGroup = openwaIsGroup(c);
    const langLabel = typeof aiLanguageLabel === 'function' ? aiLanguageLabel(c) : '英语';
    const guardOn = typeof aiGuardOn === 'function' ? aiGuardOn() : false;
    const tile = (label, sub, glyph, attrs, tone = '') =>
      `<button type="button" class="mob-tray-tile${tone ? ' ' + tone : ''}" ${attrs}><span class="mob-tray-ico">${icon(glyph)}</span><strong>${esc(label)}</strong>${sub ? `<small>${esc(sub)}</small>` : ''}</button>`;
    return `<div class="mob-composer-tray${mobComposerTray ? ' is-open' : ''}" id="mob-composer-tray" ${mobComposerTray ? '' : 'hidden'} aria-label="快捷工具面板">
      ${tile('图片 / 文件', '相册或附件', 'Image', 'data-action="openwaPickFile"', 'is-emerald')}
      ${tile('素材库', '公共与个人', 'Images', 'data-action="materialsPick"', 'is-blue')}
      ${isGroup ? '' : tile('订单履约图', '实拍与物流海报', 'Image', `data-action="waOrderPoster" data-id="${esc(c.id)}"`, 'is-sky')}
      ${tile('价格表报价', '多选算总价', 'ListOrdered', 'data-action="priceQuote"', 'is-amber')}
      ${tile('AI 助手', '指令生成回复', 'Sparkles', 'data-ai-rewrite', 'is-violet')}
      ${tile(isGroup ? '群聊语言' : '客户语言', langLabel || '默认英语', 'Languages', `data-action="mobPickLanguage" data-id="${esc(c.id)}"`, 'is-sky')}
      ${tile('发送保护', guardOn ? '已开启' : '已关闭', 'ShieldCheck', 'data-ai-guard="1"', guardOn ? 'is-emerald' : '')}
      ${isGroup ? '' : tile('客户标签', `${(c.tags || []).length} 个标签`, 'Tags', `data-action="assignTags" data-id="${esc(c.id)}"`, 'is-rose')}
      ${isGroup ? '' : tile('安排跟进', '提醒与闭环', 'CalendarPlus', `data-action="followup" data-id="${esc(c.id)}"`, 'is-indigo')}
    </div>`;
  }

  const openwaBaseChat = chatHTML;
  chatHTML = function(c) {
    if (mobTrayCustomer !== c.id) {
      mobTrayCustomer = c.id;
      mobComposerTray = false;
      mobCrmOpen = false;
    }
    if (openwaMsgSelect.active && openwaMsgSelect.customerId !== c.id) {
      openwaMsgSelect.active = false;
      openwaMsgSelect.customerId = '';
      openwaMsgSelect.ids.clear();
    }
    const a = account(c.account);
    const isGroup = openwaIsGroup(c);
    let chat = openwaBaseChat(c);
    if (!a) return chat;
    const cleanMode = openwaCleanMode();
    const displayName = cleanMode ? openwaCleanName(c.name, c.waName, isGroup ? '' : c.phone, isGroup ? 'WhatsApp Group' : 'Contact') : c.name;
    const showPhonePill = !isGroup && Boolean(c.phone && String(displayName || '').trim() !== String(c.phone || '').trim());
    const nameTitle = isGroup
      ? 'WhatsApp 群聊（点击修改本地显示名）'
      : c.waName && c.waName !== c.name
        ? `原 WhatsApp 名称：${c.waName}（点击修改备注名）`
        : '点击修改客户备注名';
    const groupPill = isGroup ? `<span class="wa-group-badge">${cleanMode ? 'Group' : '群聊'}</span>` : '';
    const nameRowHTML = `<div class="chat-name-row" data-chat-name-row="${esc(c.id)}"><h2 tabindex="-1" class="chat-name-text" data-wa-edit-name="${esc(c.id)}" title="${esc(nameTitle)}">${esc(displayName)}</h2>${groupPill}${showPhonePill ? `<span class="chat-name-phone">${esc(c.phone)}</span>` : ''}<button type="button" class="chat-name-edit-btn" data-wa-edit-name="${esc(c.id)}" aria-label="${isGroup ? '修改群聊备注名' : '修改客户备注名'}" title="${isGroup ? '点击修改群聊备注名' : '点击修改客户备注名'}">${icon('Pencil')}</button></div>`;
    if (cleanMode) {
      const rawInit = esc(c.initials || c.initial || initial(c.name));
      if (rawInit && OPENWA_HAN_RE.test(rawInit)) {
        chat = chat.replace(`>${rawInit}<span class="wa-`, '><span class="wa-');
      }
    }
    chat = chat.replace('<div class="chat-person"><h2>' + esc(c.name) + '</h2>', () => '<div class="chat-person">' + nameRowHTML);
    // Beside a conversation, "online" reads as if the customer were online — which WhatsApp does not tell this
    // number. So the state of the employee's number is said here only when it is not connected.
    const state = a.state === 'online' ? '' : `<span class="state-text ${a.state==='reconnect'?'warn':''}" role="status"><span class="state-dot ${a.state==='reconnect'?'warning':'offline'}"></span>${openwaState(a)}</span>`;
    // The number, its state, and where the customer came from go into the line under the customer's name (plan
    // 090), so that no rows of their own stand above the messages.
    const source = isGroup
      ? `<span class="separator"></span><span class="wa-sub-group">${cleanMode ? 'WhatsApp Group' : 'WhatsApp 群聊 · 收发与翻译'}</span>`
      : `<span class="separator"></span><span>${esc(c.source || '未知来源')}${c.campaign ? ' · ' + esc(c.campaign) : ''}</span>`;
    // Inline co-following colleagues pill & first-contact initiation pill right next to chat subtitle
    let initPill = '';
    if (!isGroup && !cleanMode && !c._crmExcluded) {
      const initInfo = c._crmInitiation
        || (typeof window.WA_CRM_V2?.getGradeByIdentity === 'function' ? window.WA_CRM_V2.getGradeByIdentity(c)?.initiation : null);
      if (initInfo && (initInfo.shortLabel || initInfo.label)) {
        const tone = String(initInfo.tone || 'unknown').replace(/[^a-z0-9_-]/gi, '');
        const tip = `${initInfo.label || initInfo.shortLabel}${initInfo.greetingEligible ? ' · 新客实时首触（符合自动开场白条件）' : ''}`;
        initPill = `<span class="wa-init-pill is-${esc(tone)}" data-wa-init-channel="${esc(initInfo.channel || '')}" title="${esc(tip)}">${esc(initInfo.shortLabel || initInfo.label)}</span>`;
      }
    }
    let coAgentPill = '';
    if (!isGroup && !cleanMode && !c._crmExcluded && !window.WA_CRM_V2?.isCrossIsolated?.()) {
      const selfSite = String(window.WA_SITE?.user?.site || window.WA_SITE?.user?.username || '').trim().toLowerCase();
      const fromDoc = Array.isArray(c._crmCoAgents) ? c._crmCoAgents : null;
      const fromHub = !fromDoc || fromDoc.length === 0
        ? (typeof window.WA_CRM_V2?.getGradeByIdentity === 'function' ? window.WA_CRM_V2.getGradeByIdentity(c)?.coAgents : null)
        : null;
      const rawPeers = (fromDoc && fromDoc.length ? fromDoc : (Array.isArray(fromHub) ? fromHub : []));
      const peers = rawPeers.filter(p => p && (p.name || p.siteId) && (!selfSite || String(p.siteId || '').toLowerCase() !== selfSite));
      if (peers.length > 0) {
        const namesText = peers.slice(0, 3).map(p => p.name || p.siteId).join(' · ') + (peers.length > 3 ? ` +${peers.length - 3}` : '');
        const detailLines = peers.map(p => {
          const ch = [
            p.hasWa ? 'WA跟进' : '',
            p.hasStore && Array.isArray(p.stores) && p.stores.length ? `独立站 ${p.stores.join('/')}` : (p.hasStore ? '独立站' : ''),
          ].filter(Boolean).join('+');
          return `${p.name || p.siteId}（${ch || '已建档'}）`;
        }).join(' · ');
        coAgentPill = `<span class="wa-coagent-pill" data-crm2-tip-host data-crm2-tip="同时跟进：${esc(peers.map(p => p.name || p.siteId).join('、'))}" data-crm2-tip-sub="${esc(detailLines)} · 客户为团队共享资产，请留意统一报价与协作">${icon('UsersRound')}<span>共跟：${esc(namesText)}</span></span>`;
      }
    }
    let headExtraActions = '';
    let h = null;
    if (!isGroup) {
      const cGroups = typeof customerGroups === 'function' ? customerGroups(c) : [];
      const firstGroup = cGroups[0] || null;
      const groupBtn = firstGroup
        ? `<button type="button" class="wa-head-group-btn has-group is-${esc(firstGroup.color || 'crimson')}" data-action="waAssignGroups" data-id="${esc(c.id)}" title="${esc('分组：' + cGroups.map(g => g.name).join('、') + '（点击调整）')}"><span class="wa-list-dot ${esc(firstGroup.color || 'crimson')}"></span><span>${esc(firstGroup.name)}</span>${cGroups.length > 1 ? `<small>+${cGroups.length - 1}</small>` : ''}${icon('ChevronDown')}</button>`
        : `<button type="button" class="wa-head-group-btn" data-action="waAssignGroups" data-id="${esc(c.id)}" title="设置客户分组">${icon('Layers')}<span>分组</span>${icon('ChevronDown')}</button>`;
      const allowedTagIds = new Set(myTags().map(t => t.id));
      const cTags = (c.tags || []).filter(id => allowedTagIds.has(id)).map(id => tag(id)).filter(Boolean);
      const tagBtn = `<button type="button" class="wa-head-tag-btn${cTags.length ? ' has-tags' : ''}" data-action="assignTags" data-id="${esc(c.id)}" title="${esc(cTags.length ? '标签：' + cTags.map(t => t.name).join('、') : '设置客户标签')}">${icon('Tag')}<span>标签</span>${cTags.length ? `<b>${cTags.length}</b>` : ''}${icon('ChevronDown')}</button>`;
      h = typeof lcHealth === 'function' ? lcHealth(c) : null;
      const crmTone = h?.overdue ? 'is-hot' : (h?.recontact || h?.awaitingReply ? 'is-warn' : h?.planned ? 'is-ok' : '');
      const mobCrmBtn = `<button type="button" class="icon-button mob-crm-toggle${mobCrmOpen ? ' is-open' : ''}${crmTone ? ' ' + crmTone : ''}" data-action="mobToggleCrm" aria-label="跟进与评级栏" aria-expanded="${mobCrmOpen ? 'true' : 'false'}">${icon('SlidersHorizontal')}${crmTone ? '<i class="mob-crm-dot" aria-hidden="true"></i>' : ''}</button>`;
      const hideTrans = Boolean(fid.waHideTranslations);
      const transBtn = `<button type="button" class="icon-button wa-head-icon-btn wa-head-trans-btn${hideTrans ? ' is-off' : ''}" data-action="waToggleHideTrans" aria-pressed="${hideTrans ? 'true' : 'false'}" aria-label="${hideTrans ? '显示译文' : '隐藏译文（方便截图）'}" title="${hideTrans ? '译文已隐藏 · 点击恢复显示' : '一键关闭翻译显示（方便截图）'}">${icon('Languages')}</button>`;
      const searchBtn = `<button type="button" class="icon-button wa-head-icon-btn${fid.waChatSearchOpen ? ' is-active' : ''}" data-action="waToggleChatSearch" aria-label="搜索聊天记录" title="搜索聊天记录">${icon('Search')}</button>`;
      const infoBtn = `<button type="button" class="icon-button wa-head-icon-btn${fid.waInfoOpen ? ' is-active' : ''}" data-action="waToggleInfoPane" data-id="${esc(c.id)}" aria-label="联系人信息" title="联系人信息">${icon('Info')}</button>`;
      headExtraActions = groupBtn + tagBtn + transBtn + searchBtn + infoBtn + mobCrmBtn;
    } else {
      const cachedGrp = openwaGroupInfoCache.get(`${c.account}:${c.waChat}`)?.data;
      const memberBadge = cachedGrp?.participantCount ? `<b>${cachedGrp.participantCount}</b>` : '';
      const hideTrans = Boolean(fid.waHideTranslations);
      const transBtn = `<button type="button" class="icon-button wa-head-icon-btn wa-head-trans-btn${hideTrans ? ' is-off' : ''}" data-action="waToggleHideTrans" aria-pressed="${hideTrans ? 'true' : 'false'}" aria-label="${hideTrans ? '显示译文' : '隐藏译文（方便截图）'}" title="${hideTrans ? '译文已隐藏 · 点击恢复显示' : '一键关闭翻译显示（方便截图）'}">${icon('Languages')}</button>`;
      const searchBtn = `<button type="button" class="icon-button wa-head-icon-btn${fid.waChatSearchOpen ? ' is-active' : ''}" data-action="waToggleChatSearch" aria-label="搜索群聊记录" title="搜索群聊记录">${icon('Search')}</button>`;
      headExtraActions = `<button type="button" class="wa-head-group-info-btn" data-action="waToggleInfoPane" data-id="${esc(c.id)}" title="查看群组信息与群简介">${icon('UsersRound')}<span>群信息</span>${memberBadge}</button>${transBtn}${searchBtn}`;
      // Remove 1:1 CRM header actions (安排跟进 & 客户资料) for group chats.
      chat = chat.replace(`<button class="button small" data-action="followup" data-id="${c.id}">${icon('CalendarPlus')}安排跟进</button>`, '')
        .replace(`<button class="icon-button mobile-profile" data-action="profile" data-id="${c.id}" aria-label="查看客户资料">${icon('ContactRound')}</button>`, '');
    }
    const acctNumHtml = a.number ? `<span class="separator"></span><span class="openwa-chat-number">${esc(a.number)}</span>` : '';
    chat = chat
      .replace('<div class="customer-sub">', '<div class="customer-sub"><span class="wa-sub-meta">')
      .replace('</span></div></div><div class="chat-heading-actions">', () => `</span>${acctNumHtml}${state}${source}</span>${initPill}${coAgentPill}</div></div><div class="chat-heading-actions">${headExtraActions}`);
    if (a.state !== 'online') {
      chat = chat.replace(`${esc(a.name)} 待连接`, 'OpenWA 传输管道离线 · SCRM 引擎正常')
        .replace('当前草稿会保留，连接后可继续处理。', '历史记录、头像与客户资料均永久保留；直接发送将自动存入 SCRM 待发队列（管道恢复自动重投），也可一键改发邮件。');
      const label = a.state === 'pending' ? '扫码绑定' : '重新连接';
      const emailFallbackBtn = !isGroup ? `<button type="button" class="fid-btn slim tint" data-action="openwaFallbackEmail" data-id="${esc(c.id)}">${icon('Mail')}改发邮件</button>` : '';
      chat = chat.replace('>重新连接</button>', `>${label}</button>${emailFallbackBtn}<a class="fid-btn slim" href="/numbers" data-nav="numbers">前往号码管理</a>`);
    }
    const connBanner = openwaConnBannerHTML(c);
    const outboxStrip = openwaOutboxStripHTML(c);
    const pinBanner = openwaPinnedBannerHTML(c);
    const blockBanner = isGroup ? '' : openwaBlockedBannerHTML(c);
    const mobUrgentRibbon = !isGroup && (h?.overdue || h?.recontact) && !mobCrmOpen
      ? `<button type="button" class="mob-crm-alert ${h.overdue ? 'is-hot' : 'is-warn'}" data-action="mobToggleCrm"><span>${icon(h.overdue ? 'ClockAlert' : 'BellRing')}${h.overdue ? '待办已逾期 · 点击处理跟进' : '已结束跟进客户复联 · 点击处理'}</span>${icon('ChevronDown')}</button>`
      : '';
    const chatSearchBar = fid.waChatSearchOpen
      ? `<div class="wa-inchat-search" role="search">
          ${icon('Search')}
          <input type="search" id="wa-inchat-search-input" placeholder="${cleanMode ? 'Search messages…' : '在当前会话中搜索消息…'}" value="${esc(fid.waChatSearchQuery || '')}" autocomplete="off">
          <span class="wa-inchat-search-count" id="wa-inchat-search-count"></span>
          <button type="button" class="icon-button" data-action="waChatSearchStep" data-id="-1" title="上一条" aria-label="上一条">${icon('ChevronUp')}</button>
          <button type="button" class="icon-button" data-action="waChatSearchStep" data-id="1" title="下一条" aria-label="下一条">${icon('ChevronDown')}</button>
          <button type="button" class="icon-button" data-action="waToggleChatSearch" title="关闭搜索" aria-label="关闭搜索">${icon('X')}</button>
        </div>`
      : '';
    const topBanners = chatSearchBar + mobUrgentRibbon + connBanner + pinBanner + blockBanner;
    if (topBanners) chat = chat.replace('<div class="messages"', () => topBanners + '<div class="messages"');
    if (outboxStrip) chat = chat.replace('<div class="composer', () => outboxStrip + '<div class="composer');
    if (isGroup) chat = chat.replace('<section class="chat-pane', '<section class="chat-pane is-group-chat');
    if (fid.waHideTranslations) {
      chat = chat.replace('<section class="chat-pane', '<section class="chat-pane is-hide-translations')
        .replace('placeholder="输入消息…"', 'placeholder="Type a message"')
        .replace('>还没有会话消息<', '>No messages yet<')
        .replace('>输入消息开始对话。<', '>Type a message to start.<');
    }
    // Append mobile '+' native action tray inside composer (hidden on desktop).
    const compEnd = chat.lastIndexOf('</div></section>');
    if (compEnd >= 0) chat = chat.slice(0, compEnd) + mobComposerTrayHTML(c) + chat.slice(compEnd);
    if (!isGroup && mobCrmOpen) chat = chat.replace('<section class="chat-pane', '<section class="chat-pane is-mob-crm-open');
    if (mobComposerTray) chat = chat.replace('data-action="openwaAttach"', 'data-action="openwaAttach" aria-expanded="true"');
    // Wave M2A: allow queuing text replies into SCRM Outbox even when OpenWA pipe is offline.
    if (openwaFiles.get(c.id)?.sending) {
      chat = chat.replace('data-action="send" aria-label="发送消息">', 'data-action="send" aria-label="发送消息" disabled>');
    } else if (account(c.account)?.state !== 'online' && draft(c).text.trim() && !openwaFiles.get(c.id)) {
      chat = chat.replace('data-action="send" aria-label="发送消息" disabled>', 'data-action="send" aria-label="离线加入待发队列">');
    }
    if (openwaIsMsgSelectMode(c)) {
      chat = chat.replace('<section class="chat-pane', '<section class="chat-pane is-msg-selecting');
      chat = chat.replace('<div class="messages"', '<div class="messages is-msg-select"');
      const endIdx = chat.lastIndexOf('</section>');
      if (endIdx >= 0) chat = chat.slice(0, endIdx) + openwaMsgSelectBarHTML(c) + chat.slice(endIdx);
    }
    return chat;
  };

  function waListMenuClose() {
    document.querySelectorAll('.wa-list-popover, .wa-sheet-backdrop[data-sheet-for="list"]').forEach(el => el.remove());
    const trigger = $('#wa-list-more-btn');
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
    const tagBtn = $('#wa-tag-filter-btn');
    if (tagBtn) tagBtn.setAttribute('aria-expanded', 'false');
  }
  function waPlacePopover(pop, anchor) {
    if (openwaIsMobile()) {
      pop.classList.add('is-sheet');
      const bd = document.createElement('div');
      bd.className = 'wa-sheet-backdrop';
      bd.dataset.sheetFor = 'list';
      bd.addEventListener('click', waListMenuClose);
      document.body.insertBefore(bd, pop);
      if (anchor) anchor.setAttribute('aria-expanded', 'true');
      return;
    }
    if (!anchor) return;
    anchor.setAttribute('aria-expanded', 'true');
    const r = anchor.getBoundingClientRect();
    const box = pop.getBoundingClientRect();
    const left = Math.max(8, Math.min(r.left, innerWidth - box.width - 8));
    const top = r.bottom + 6 + box.height > innerHeight - 8
      ? Math.max(8, r.top - box.height - 6)
      : r.bottom + 6;
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  }
  function waTagMenuOpen(anchor) {
    const existing = document.querySelector('.wa-list-popover.is-tag-menu');
    waListMenuClose();
    if (existing) return;
    const scopedChats = myCustomers().filter(x => ui.account === 'all' || x.account === ui.account);
    const visibleTags = myTags();
    const tagCounts = new Map();
    for (const t of visibleTags) tagCounts.set(t.id, 0);
    for (const chat of scopedChats) {
      for (const tid of (chat.tags || [])) if (tagCounts.has(tid)) tagCounts.set(tid, tagCounts.get(tid) + 1);
    }
    const isTagActive = ui.conversationFilter.startsWith('tag:');
    const pop = document.createElement('div');
    pop.className = 'wa-list-popover is-tag-menu';
    pop.setAttribute('role', 'menu');
    pop.setAttribute('aria-label', '按标签筛选会话');
    pop.innerHTML = `<div class="wa-list-pop-head">按标签筛选</div>
      <div class="wa-list-pop-group wa-list-pop-tags">
        ${isTagActive ? `<button type="button" class="wa-list-pop-item" role="menuitemradio" aria-checked="false" data-wa-filter="all"><span class="wa-list-pop-name">全部会话（清除标签筛选）</span></button>` : ''}
        ${visibleTags.length ? visibleTags.map(t => {
          const fidKey = 'tag:' + t.id;
          const cnt = tagCounts.get(t.id) || 0;
          const active = ui.conversationFilter === fidKey;
          return `<button type="button" class="wa-list-pop-item${active ? ' active' : ''}" role="menuitemradio" aria-checked="${active}" data-wa-filter="${esc(fidKey)}">
            <span class="wa-card-tag is-${esc(t.color || 'blue')}">${esc(t.name)}</span>
            <span class="wa-list-pop-name"></span>
            ${cnt ? `<span class="wa-list-pop-count">${cnt}</span>` : ''}
            ${active ? `<span class="wa-list-pop-check">${icon('Check')}</span>` : ''}
          </button>`;
        }).join('') : `<div class="wa-list-pop-empty">还没有标签，点击下方快速新建</div>`}
      </div>
      <div class="wa-list-pop-sep"></div>
      <div class="wa-list-pop-actions">
        <button type="button" class="wa-list-pop-item is-action" role="menuitem" data-action="waOpenCreateTag">${icon('Plus')}<span>新建标签</span></button>
        <a class="wa-list-pop-item is-action" role="menuitem" href="/tags" data-nav="tags">${icon('Settings2')}<span>管理全部标签</span></a>
      </div>`;
    document.body.append(pop);
    paintIcons(pop);
    waPlacePopover(pop, anchor);
    pop.querySelector('button')?.focus();
  }
  function waListMenuOpen(anchor) {
    const existing = document.querySelector('.wa-list-popover:not(.is-tag-menu)');
    waListMenuClose();
    if (existing) return;
    const scopedChats = myCustomers().filter(x => ui.account === 'all' || x.account === ui.account);
    const replyCount = scopedChats.filter(lcAwaitingReply).length;
    const followCount = scopedChats.filter(lcNeedsFollowupNow).length;
    const unreadChats = scopedChats.filter(x => x.unread > 0).length;
    const starCount = scopedChats.filter(x => x.star).length;
    const groups = typeof myChatGroups === 'function' ? myChatGroups() : [];
    const groupCounts = new Map();
    for (const g of groups) groupCounts.set(g.id, 0);
    for (const chat of scopedChats) {
      for (const gid of (chat.groups || [])) if (groupCounts.has(gid)) groupCounts.set(gid, groupCounts.get(gid) + 1);
    }
    const builtIn = [
      ['all', '全部会话', scopedChats.length],
      ['unread', '未读', unreadChats],
      ['reply', '待我回复', replyCount],
      ['followup', '待跟进', followCount],
      ['star', '特别关注', starCount],
    ];
    const pop = document.createElement('div');
    pop.className = 'wa-list-popover';
    pop.setAttribute('role', 'menu');
    pop.setAttribute('aria-label', '选择分组或筛选视图');
    pop.innerHTML = `<div class="wa-list-pop-group">
        ${builtIn.map(([id, label, count]) => `<button type="button" class="wa-list-pop-item${ui.conversationFilter === id ? ' active' : ''}" role="menuitemradio" aria-checked="${ui.conversationFilter === id}" data-wa-filter="${id}">
          <span class="wa-list-pop-name">${label}</span>
          ${count ? `<span class="wa-list-pop-count">${count}</span>` : ''}
          ${ui.conversationFilter === id ? `<span class="wa-list-pop-check">${icon('Check')}</span>` : ''}
        </button>`).join('')}
      </div>
      <div class="wa-list-pop-sep"></div>
      <div class="wa-list-pop-head">我的分组</div>
      <div class="wa-list-pop-group wa-list-pop-tags">
        ${groups.length ? groups.map(g => {
          const fidKey = 'group:' + g.id;
          const cnt = groupCounts.get(g.id) || 0;
          const active = ui.conversationFilter === fidKey;
          return `<button type="button" class="wa-list-pop-item${active ? ' active' : ''}" role="menuitemradio" aria-checked="${active}" data-wa-filter="${esc(fidKey)}">
            <span class="wa-list-dot ${esc(g.color || 'crimson')}"></span>
            <span class="wa-list-pop-name">${esc(g.name)}</span>
            ${cnt ? `<span class="wa-list-pop-count">${cnt}</span>` : ''}
            ${active ? `<span class="wa-list-pop-check">${icon('Check')}</span>` : ''}
          </button>`;
        }).join('') : `<div class="wa-list-pop-empty">还没有自定义分组，点击下方新建</div>`}
      </div>
      <div class="wa-list-pop-sep"></div>
      <div class="wa-list-pop-actions">
        <button type="button" class="wa-list-pop-item is-action" role="menuitem" data-action="waOpenManageGroups">${icon('Plus')}<span>新建 / 管理分组</span></button>
        <button type="button" class="wa-list-pop-item is-action" role="menuitem" data-action="waOpenCreateTag">${icon('Tag')}<span>新建客户标签</span></button>
        ${scopedChats.length ? `<button type="button" class="wa-list-pop-item is-action" role="menuitem" data-action="waEnterSelect">${icon('CheckCircle2')}<span>多选批量分组 / 打标</span></button>` : ''}
        <a class="wa-list-pop-item is-action" role="menuitem" href="/tags" data-nav="tags">${icon('Settings2')}<span>管理全部标签</span></a>
      </div>`;
    document.body.append(pop);
    paintIcons(pop);
    waPlacePopover(pop, anchor);
    pop.querySelector('button')?.focus();
  }
  document.addEventListener('click', event => {
    const pick = event.target.closest?.('.wa-list-popover [data-wa-filter]');
    if (pick) {
      event.preventDefault();
      ui.conversationFilter = pick.dataset.waFilter;
      waListMenuClose();
      render();
      return;
    }
    const popAction = event.target.closest?.('.wa-list-popover [data-action], .wa-list-popover [data-nav]');
    if (popAction) { waListMenuClose(); return; }
    const tagTrigger = event.target.closest?.('[data-action="waTagMenuToggle"]');
    if (tagTrigger) {
      event.preventDefault();
      event.stopImmediatePropagation();
      waTagMenuOpen(tagTrigger);
      return;
    }
    const trigger = event.target.closest?.('[data-action="waListMenuToggle"]');
    if (trigger) {
      event.preventDefault();
      event.stopImmediatePropagation();
      waListMenuOpen(trigger);
      return;
    }
    if (!event.target.closest?.('.wa-list-popover')) waListMenuClose();
  }, true);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      if (document.querySelector('.wa-list-popover')) {
        event.preventDefault();
        waListMenuClose();
        $('#wa-list-more-btn')?.focus();
        return;
      }
      if (fid.waSelectMode && !$('#dialog').open) {
        event.preventDefault();
        fid.waSelectMode = false;
        fid.waChecked.clear();
        render();
      }
    }
  });
  addEventListener('resize', () => {
    if (innerWidth !== mobLastWinW) { mobLastWinW = innerWidth; waListMenuClose(); }
  });

  Object.assign(fidActions, {
    waEnterSelect: () => {
      fid.waSelectMode = true;
      fid.waChecked.clear();
      render();
    },
    waExitSelect: () => {
      fid.waSelectMode = false;
      fid.waChecked.clear();
      render();
    },
    waToggleSelect: id => {
      if (!id) return;
      if (fid.waChecked.has(id)) fid.waChecked.delete(id);
      else fid.waChecked.add(id);
      render();
    },
    waSelectAll: () => {
      const visible = filteredConversations();
      const allChecked = visible.length > 0 && visible.every(x => fid.waChecked.has(x.id));
      if (allChecked) for (const x of visible) fid.waChecked.delete(x.id);
      else for (const x of visible) fid.waChecked.add(x.id);
      render();
    },
    waBatchAssignGroup: () => {
      const ids = [...fid.waChecked].filter(id => customer(id) && myCustomers().includes(customer(id)));
      if (!ids.length) return toast('请先勾选至少一个会话。');
      fidOpenWaGroupDialog(ids.map(customer).filter(Boolean));
    },
    waBatchAssignTag: () => {
      const ids = [...fid.waChecked].filter(id => customer(id) && myCustomers().includes(customer(id)));
      if (!ids.length) return toast('请先勾选至少一个会话。');
      openTagAssign(ids);
    },
    waBatchAssignList: () => {
      const ids = [...fid.waChecked].filter(id => customer(id) && myCustomers().includes(customer(id)));
      if (!ids.length) return toast('请先勾选至少一个会话。');
      fidOpenWaGroupDialog(ids.map(customer).filter(Boolean));
    },
  });

  // Draggable width resizer for the left conversation pane (persisted locally).
  const WA_LIST_WIDTH_KEY = 'wa-scrm-chat-list-w';
  const WA_LIST_WIDTH_DEFAULT = 412;
  const WA_LIST_WIDTH_MIN = 300;
  const WA_LIST_WIDTH_MAX = 540;
  const clampListWidth = w => Math.max(WA_LIST_WIDTH_MIN, Math.min(WA_LIST_WIDTH_MAX, Math.round(w)));
  function savedListWidth() {
    try {
      const n = Number(localStorage.getItem(WA_LIST_WIDTH_KEY));
      if (Number.isFinite(n) && n >= WA_LIST_WIDTH_MIN && n <= WA_LIST_WIDTH_MAX) return Math.round(n);
    } catch {}
    return WA_LIST_WIDTH_DEFAULT;
  }
  function applyListWidth(w) {
    const val = clampListWidth(w);
    document.documentElement.style.setProperty('--wa-list-w', val + 'px');
    try { localStorage.setItem(WA_LIST_WIDTH_KEY, String(val)); } catch {}
  }
  document.documentElement.style.setProperty('--wa-list-w', savedListWidth() + 'px');
  document.addEventListener('pointerdown', event => {
    const handle = event.target.closest?.('#wa-pane-resizer');
    if (!handle || event.button !== 0) return;
    const pane = handle.closest('.conversation-pane');
    if (!pane) return;
    event.preventDefault();
    const startX = event.clientX;
    const startW = pane.getBoundingClientRect().width;
    handle.classList.add('is-dragging');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    const onMove = ev => {
      const next = clampListWidth(startW + (ev.clientX - startX));
      document.documentElement.style.setProperty('--wa-list-w', next + 'px');
    };
    const onUp = ev => {
      handle.classList.remove('is-dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      applyListWidth(startW + (ev.clientX - startX));
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });
  document.addEventListener('dblclick', event => {
    if (event.target.closest?.('#wa-pane-resizer')) applyListWidth(WA_LIST_WIDTH_DEFAULT);
  });

  function waSafeLinkify(raw) {
    const text = String(raw || '');
    const parts = text.split(/(https?:\/\/[^\s<>"']+)/gi);
    return parts.map((p, i) => i % 2 === 1
      ? `<a class="wa-info-link" href="${esc(p)}" target="_blank" rel="noopener noreferrer">${esc(p)}</a>`
      : esc(p)).join('').replace(/\n/g, '<br>');
  }

  function waExtractChatMedia(c) {
    const msgs = Array.isArray(data.messages[c?.id]) ? data.messages[c.id] : [];
    const media = [], links = [], docs = [];
    for (const m of msgs) {
      if (!m || m.revoked) continue;
      if (m.media || m.type === 'image' || m.type === 'video') {
        const mime = String(m.media?.mime || m.mime || '');
        const isImg = m.type === 'image' || mime.startsWith('image/');
        const isVid = m.type === 'video' || mime.startsWith('video/');
        const url = typeof openwaMediaUrl === 'function' && m.wa ? openwaMediaUrl(c, m) : (m.mediaUrl || m.src || '');
        if (isImg || isVid) media.push({ id: m.id, url, isVid, name: m.media?.name || m.file || (isVid ? '视频' : '图片'), at: m.at });
        else if (m.type === 'document' || m.file || m.media?.name) docs.push({ id: m.id, url, name: m.media?.name || m.file || '文档', at: m.at });
      } else if (m.type === 'document' || m.file) {
        docs.push({ id: m.id, url: typeof openwaMediaUrl === 'function' && m.wa ? openwaMediaUrl(c, m) : '', name: m.file || '文档', at: m.at });
      }
      const txt = String(m.text || m.body || '');
      const urls = txt.match(/https?:\/\/[^\s<>"']+/gi);
      if (urls) {
        for (const u of urls) links.push({ url: u, at: m.at, preview: txt.slice(0, 80) });
      }
    }
    return { media: media.reverse(), links: links.reverse(), docs: docs.reverse(), total: media.length + links.length + docs.length };
  }

  const waInfoCrmCache = new Map();
  let waInfoHydrateSeq = 0;

  function waExtractChatLinkHint(localC) {
    const list = (localC && Array.isArray(data.messages?.[localC.id])) ? data.messages[localC.id] : [];
    const recent = list.slice(-25).reverse();
    for (const m of recent) {
      const txt = String(m?.text || m?.body || '');
      const ordM = /\b(?:US|PR|CA|UK|AU|EU|DH|VC|CHK)[-_]?\d{6,14}\b/i.exec(txt) || /#CHK-[A-Z0-9-]+/i.exec(txt);
      if (ordM) return ordM[0];
    }
    return '';
  }

  function waRenderInfoCrmTab(box, tab, cust, localC) {
    if (!box) return;
    const bindLinkBtn = () => {
      box.querySelectorAll('[data-wa-link-order]').forEach(b => b.addEventListener('click', () => {
        window.WA_CRM_V2?.openLinkModalForChat?.(localC, { hintQuery: waExtractChatLinkHint(localC) });
      }));
    };
    if (!cust) {
      box.innerHTML = `<div class="wa-info-empty-crm">
        <p>暂未匹配到统一客户档案</p>
        <small>若客户用其他手机号在独立站下单，可直接关联已有订单。</small>
        <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin-top:8px">
          <button type="button" class="fid-btn slim blue" data-wa-link-order>关联已有订单</button>
          <button type="button" class="fid-btn slim" data-action="profile" data-id="${esc(localC.id)}">打开客户档案</button>
        </div>
      </div>`;
      bindLinkBtn();
      return;
    }
    if (tab === 'crm') {
      const addrLine = cust.address ? [cust.address.street, cust.address.city, cust.address.state, cust.address.country].filter(Boolean).join(', ') : '';
      const postal = cust.address?.postalCode || cust.address?.postal_code || cust.address?.zip || '';
      const buyers = Array.from(new Set((cust.stores || []).map(s => s.mediaBuyerLabel || s.mediaBuyer).filter(Boolean))).join(' / ') || '未归属';
      const firstV = (cust.fingerprints || []).map(f => f.firstVisitedAt).filter(Boolean).sort()[0] || cust.createdAt || '';
      const fp0 = (cust.fingerprints || [])[0] || null;
      const fmtList = (arr, kind) => arr && arr.length
        ? arr.slice(0, 4).map(x => `<div class="wa-info-fp-item">${esc(x.title)}${kind === 'cart' ? ` ×${esc(x.qty || 1)}` : kind === 'view' ? ` (${esc(x.viewCount || 1)}次)` : kind === 'buy' ? ` ×${esc(x.totalQty || 1)}` : ''}</div>`).join('')
        : '<span class="wa-info-quiet">暂无</span>';
      const fDate = iso => { if (!iso) return '—'; const d = new Date(iso); return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString('zh-CN', { hour12: false }); };
      box.innerHTML = `
        <div class="wa-info-crm-head">
          <div class="crm2-row-tags">${cust.tier ? (window.WA_RANK_BADGE ? window.WA_RANK_BADGE(cust.tier, 'sm') : `<span class="crm2-pill is-tier">${esc(cust.tier)} 级</span>`) : ''} ${cust.customerStatus ? `<span class="crm2-pill is-paid">${esc(cust.customerStatus === 'converted' ? '已成交' : cust.customerStatus === 'abandoned' ? '弃单' : '自然线索')}</span>` : ''}</div>
          <div style="display:flex;gap:8px;align-items:center">
            <button type="button" class="wa-info-text-btn" data-wa-link-order>关联订单</button>
            <button type="button" class="wa-info-text-btn" data-wa-open-full-crm="${esc(cust.id)}">完整档案 ↗</button>
          </div>
        </div>
        ${cust.collisionBanner?.active ? `<div class="wa-info-collision">${esc(cust.collisionBanner.text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, fDate))}</div>` : ''}
        <div class="wa-info-kv-list">
          <div><span>姓名</span><strong>${esc(cust.name || '—')}</strong></div>
          <div><span>手机号</span><strong>${esc((cust.phones || []).join(' / ') || '—')}</strong></div>
          <div><span>邮箱</span><strong>${esc((cust.emails || []).join(' / ') || '—')}</strong></div>
          <div><span>归属投手</span><strong>${esc(buyers)}</strong></div>
          <div><span>地址</span><strong>${esc(addrLine || '未采集')}</strong></div>
          <div><span>邮编</span><strong>${esc(postal || '未采集')}</strong></div>
          <div><span>客户生日</span><strong>${esc(cust.birthday || '未填')}</strong></div>
          <div><span>进站时间</span><strong>${esc(fDate(firstV))}</strong></div>
        </div>
        <div class="wa-info-sec-sub">
          <div class="wa-info-sub-title">关注商品</div>${fmtList(fp0?.followedProducts, 'follow')}
          <div class="wa-info-sub-title">购物车商品</div>${fmtList(fp0?.cartItems, 'cart')}
          <div class="wa-info-sub-title">浏览商品</div>${fmtList(fp0?.viewedProducts, 'view')}
          <div class="wa-info-sub-title">购买商品</div>${fmtList(fp0?.purchasedProducts, 'buy')}
        </div>`;
    } else if (tab === 'orders') {
      const os = cust.orderSummary || { paidCount: 0, totalSpent: '0.00', activeAbandonedCount: 0, inTransitOrExceptionCount: 0 };
      const orders = (cust.orders || []).slice(0, 8);
      const stMap = { unfulfilled: '待发货', label_created: '已出单号', in_transit: '运输中', out_for_delivery: '派送中', delivered: '已妥投', exception: '物流异常', expired: '物流超时', archived: '物流未同步' };
      box.innerHTML = `
        <div class="wa-info-crm-head">
          <strong>订单汇总</strong>
          <div style="display:flex;gap:8px;align-items:center">
            <button type="button" class="wa-info-text-btn" data-wa-link-order>+ 关联订单</button>
            <button type="button" class="wa-info-text-btn" data-wa-open-full-crm="${esc(cust.id)}">全部详情 ↗</button>
          </div>
        </div>
        <div class="wa-info-kpi">
          <div><span>成交</span><strong>${os.paidCount}</strong></div>
          <div><span>消费</span><strong>$${esc(os.totalSpent)}</strong></div>
          <div><span>弃单</span><strong>${os.activeAbandonedCount}</strong></div>
          <div><span>在途/异常</span><strong>${os.inTransitOrExceptionCount}</strong></div>
        </div>
        ${orders.length ? orders.map(o => {
          const isAb = o.recordKind === 'abandoned' && !o.convertedOrderId;
          const sh = (o.shipments || [])[0];
          const shTrackUrl = sh ? (sh.trackingUrl || (sh.trackingNumber ? `https://t.17track.net/en#nums=${encodeURIComponent(sh.trackingNumber)}` : '')) : '';
          const fillTxt = isAb && o.checkoutUrl
            ? `Hi ${cust.name || ''}, here is your checkout link (${o.currency} ${o.amount}): ${o.checkoutUrl}`.trim()
            : sh
              ? ((sh.status === 'archived' || (o.orderRelationType === 'legacy_backfill' && !(sh.events || []).length))
                ? `${o.orderNumber} (${sh.carrier || 'Carrier'} ${sh.trackingNumber}): ${shTrackUrl}`.trim()
                : `${o.orderNumber} (${sh.carrier || 'Carrier'} ${sh.trackingNumber}): ${sh.lastEventText || stMap[sh.status] || sh.status}`)
              : '';
          const relSuffix = o.orderRelationType === 'reship'
            ? ' · 售后补发'
            : (o.orderRelationType === 'chat_sale' ? ' · 私域成交' : (o.orderRelationType === 'legacy_backfill' ? ' · 老站补录' : ''));
          return `<div class="wa-info-order-card${isAb ? ' is-abandoned' : ''}">
            <div class="wa-info-order-top"><strong>${esc(o.orderNumber || o.checkoutId)}</strong><span>$${esc(o.amount)}</span></div>
            <div class="wa-info-quiet">${esc(o.storeDomain)} · ${esc(isAb ? '未付弃单' : (stMap[o.fulfillmentStatus] || o.fulfillmentStatus || '处理中'))}${relSuffix}</div>
            ${sh ? `<div class="wa-info-quiet">${esc(sh.carrier || '')} ${esc(sh.trackingNumber)}</div>` : ''}
            ${fillTxt ? `<button type="button" class="wa-info-fill-btn" data-wa-fill-text="${esc(fillTxt)}">${isAb ? '填入恢复链接' : '填入物流状态'}</button>` : ''}
          </div>`;
        }).join('') : `<div class="wa-info-empty-crm" style="padding:14px 6px">
          <p style="margin:0 0 4px">暂无订单记录</p>
          <small>客户换了其他手机号下单？可直接关联对应订单并同步成交等级。</small>
          <button type="button" class="fid-btn slim blue" data-wa-link-order style="margin-top:8px">关联已有订单 / 客户</button>
        </div>`}`;
    }
    bindLinkBtn();
    box.querySelectorAll('[data-wa-open-full-crm]').forEach(b => b.addEventListener('click', () => window.WA_CRM_V2?.open?.(b.dataset.waOpenFullCrm)));
    box.querySelectorAll('[data-wa-fill-text]').forEach(b => b.addEventListener('click', () => window.WA_CRM_V2?.fillComposer?.(b.dataset.waFillText)));
  }

  function waHydrateInfoPane(c) {
    if (!c || !fid.waInfoOpen) return;
    const isGroup = openwaIsGroup(c);
    if (isGroup) {
      const cacheKey = `${c.account}:${c.waChat}`;
      const acct = account(c.account);
      if (!openwaGroupInfoCache.has(cacheKey) && c.waChat && acct?.linked && acct?.state === 'online') {
        openwaFetchGroupInfo(c, { silent: true }).then(info => {
          if (info && fid.waInfoOpen && ui.customer === c.id) render();
        });
      }
      return;
    }
    const tab = fid.waInfoTab || 'info';
    if (!window.WA_CRM_V2 || (tab !== 'crm' && tab !== 'orders')) return;
    const box = document.getElementById('wa-info-crm-slot');
    if (!box) return;
    const key = `${c.id}|${c.phone || ''}|${c.email || ''}`;
    if (waInfoCrmCache.has(key)) {
      waRenderInfoCrmTab(box, tab, waInfoCrmCache.get(key), c);
    }
    const seq = ++waInfoHydrateSeq;
    window.WA_CRM_V2?.lookupByIdentity?.({ customerId: c._crmId || '', waChat: c.waChat || '', phone: c.phone || '', email: c.email || '', legacyId: c.id }).then(cust => {
      if (seq !== waInfoHydrateSeq) return;
      waInfoCrmCache.set(key, cust || null);
      const cur = document.getElementById('wa-info-crm-slot');
      if (cur && ui.customer === c.id && fid.waInfoTab === tab) waRenderInfoCrmTab(cur, tab, cust || null, c);
    }).catch(() => {});
  }

  function waInfoPaneHTML(c) {
    if (!c || !fid.waInfoOpen || fid.waScriptsOpen) return '';
    const isGroup = openwaIsGroup(c);
    const hasCrmV2 = Boolean(window.WA_CRM_V2);
    const tab = (isGroup || !hasCrmV2) ? 'info' : (['info', 'crm', 'orders'].includes(fid.waInfoTab) ? fid.waInfoTab : 'info');
    const starCount = (data.messages[c.id] || []).filter(m => m.starred && !m.revoked).length;
    const bundle = waExtractChatMedia(c);
    const mediaExpanded = Boolean(fid.waInfoMediaOpen);
    const mediaKind = fid.waInfoMediaTab || 'media';
    const grpInfo = isGroup ? openwaGroupInfoCache.get(`${c.account}:${c.waChat}`)?.data : null;
    const grpDesc = grpInfo?.description || c.groupDesc || c.description || '';
    const grpCount = grpInfo?.participantCount || (grpInfo?.participants || []).length || openwaGroupMemberMap(c).size || 0;
    const allowedTagIds = new Set(myTags().map(t => t.id));
    const cTags = (c.tags || []).filter(id => allowedTagIds.has(id)).map(id => tag(id)).filter(Boolean);
    const cGroups = typeof customerGroups === 'function' ? customerGroups(c) : [];

    const tabsHtml = (isGroup || !hasCrmV2) ? '' : `<div class="wa-info-tabs" role="tablist">
      <button type="button" class="wa-info-tab${tab === 'info' ? ' active' : ''}" data-action="waInfoTab" data-id="info">信息</button>
      <button type="button" class="wa-info-tab${tab === 'crm' ? ' active' : ''}" data-action="waInfoTab" data-id="crm">客户档案</button>
      <button type="button" class="wa-info-tab${tab === 'orders' ? ' active' : ''}" data-action="waInfoTab" data-id="orders">订单物流</button>
    </div>`;

    let bodyHtml = '';
    if (tab === 'info') {
      const thumbs = bundle.media.slice(0, 4).map(it => it.url
        ? `<a class="wa-info-thumb" href="${esc(it.url)}" target="_blank" rel="noopener noreferrer" title="${esc(it.name)}"><img src="${esc(it.url)}" alt="${esc(it.name)}" loading="lazy">${it.isVid ? '<span>▶</span>' : ''}</a>`
        : `<div class="wa-info-thumb is-placeholder" title="${esc(it.name)}">${icon('Image')}</div>`).join('');
      const mediaExpandedHtml = mediaExpanded ? `<div class="wa-info-media-panel">
        <div class="wa-info-media-tabs">
          <button type="button" class="${mediaKind === 'media' ? 'active' : ''}" data-action="waInfoMediaTab" data-id="media">影音 (${bundle.media.length})</button>
          <button type="button" class="${mediaKind === 'links' ? 'active' : ''}" data-action="waInfoMediaTab" data-id="links">链接 (${bundle.links.length})</button>
          <button type="button" class="${mediaKind === 'docs' ? 'active' : ''}" data-action="waInfoMediaTab" data-id="docs">文档 (${bundle.docs.length})</button>
        </div>
        ${mediaKind === 'media'
          ? (bundle.media.length ? `<div class="wa-info-thumb-grid">${bundle.media.slice(0, 12).map(it => it.url ? `<a class="wa-info-thumb" href="${esc(it.url)}" target="_blank" rel="noopener noreferrer"><img src="${esc(it.url)}" alt="${esc(it.name)}" loading="lazy"></a>` : `<div class="wa-info-thumb is-placeholder">${icon('Image')}</div>`).join('')}</div>` : '<div class="wa-info-quiet">暂无图片或视频</div>')
          : mediaKind === 'links'
            ? (bundle.links.length ? `<div class="wa-info-link-list">${bundle.links.slice(0, 12).map(l => `<a class="wa-info-link-row" href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">${icon('Link')}<span>${esc(l.url)}</span></a>`).join('')}</div>` : '<div class="wa-info-quiet">暂无链接</div>')
            : (bundle.docs.length ? `<div class="wa-info-link-list">${bundle.docs.slice(0, 12).map(d => `<div class="wa-info-link-row">${icon('FileText')}<span>${esc(d.name)}</span></div>`).join('')}</div>` : '<div class="wa-info-quiet">暂无文档</div>')}
      </div>` : (thumbs ? `<div class="wa-info-thumb-grid">${thumbs}</div>` : '');

      bodyHtml = `
        <div class="wa-info-hero">
          <div class="wa-info-avatar-lg">${avatar(c)}</div>
          <div class="chat-name-row wa-info-name-row" data-chat-name-row="${esc(c.id)}">
            <h2 class="wa-info-name" data-wa-edit-name="${esc(c.id)}" title="${esc(isGroup ? '点击修改群聊备注名' : '点击修改联系人名称（在线同步到 WhatsApp）')}">${esc(c.name)}</h2>
            <button type="button" class="chat-name-edit-btn" data-wa-edit-name="${esc(c.id)}" aria-label="${isGroup ? '修改群聊备注名' : '修改联系人名称'}" title="${isGroup ? '修改群聊备注名' : '修改联系人名称（在线同步到 WhatsApp）'}">${icon('Pencil')}</button>
          </div>
          <div class="wa-info-sub">${isGroup ? `群组${grpCount ? ` · ${grpCount} 位成员` : ''}` : esc(c.phone || c.email || '未留号码')}</div>
          ${!isGroup && c.source ? `<div class="wa-info-sub-muted">${esc(c.source)}${c.campaign ? ' · ' + esc(c.campaign) : ''}</div>` : ''}
          <div class="wa-info-quick-btns">
            ${isGroup
              ? `<button type="button" class="wa-info-circle-btn" data-action="openwaGroupInfo" data-id="${esc(c.id)}"><span>${icon('UsersRound')}</span><small>成员</small></button>`
              : `<button type="button" class="wa-info-circle-btn" data-action="waInfoOpenFullProfile" data-id="${esc(c.id)}"><span>${icon('ContactRound')}</span><small>档案</small></button>`}
            <button type="button" class="wa-info-circle-btn" data-action="waToggleChatSearch"><span>${icon('Search')}</span><small>搜索</small></button>
            ${isGroup ? '' : `<button type="button" class="wa-info-circle-btn" data-action="followup" data-id="${esc(c.id)}"><span>${icon('CalendarPlus')}</span><small>跟进</small></button>`}
          </div>
        </div>

        ${isGroup
          ? `<div class="wa-info-block">
              <div class="wa-info-block-label">群组描述 / 公告</div>
              <div class="wa-info-desc">${grpDesc ? waSafeLinkify(grpDesc) : '<span class="wa-info-quiet">暂无群组描述</span>'}</div>
            </div>`
          : `<div class="wa-info-block">
              <div class="wa-info-block-label">备注 / 个性说明</div>
              <div class="wa-info-note-edit">
                <textarea id="wa-info-note-input" rows="2" placeholder="点击填写客户备注…">${esc(c.notes || '')}</textarea>
                <button type="button" class="wa-info-note-save" data-action="waInfoSaveNote" data-id="${esc(c.id)}" title="保存备注" aria-label="保存备注">${icon('Check')}</button>
              </div>
              ${c.updatedAt ? `<div class="wa-info-quiet" style="margin-top:4px">更新于 ${esc(openwaLastLabel(c) || '')}</div>` : ''}
            </div>
            <div class="wa-info-block">
              <div class="wa-info-row-btn" data-action="assignTags" data-id="${esc(c.id)}" role="button" tabindex="0">
                <div class="wa-info-labels-wrap">
                  ${cTags.length || cGroups.length
                    ? cTags.map(t => `<span class="wa-info-label-dot"><i class="wa-list-dot ${esc(t.color || 'blue')}"></i>${esc(t.name)}</span>`).join('')
                      + cGroups.map(g => `<span class="wa-card-group is-${esc(g.color || 'crimson')}">${esc(g.name)}</span>`).join('')
                    : '<span class="wa-info-quiet">暂无标签，点击添加</span>'}
                </div>
                ${icon('ChevronRight')}
              </div>
            </div>`}

        <div class="wa-info-block">
          <button type="button" class="wa-info-row-btn" data-action="waInfoToggleMedia">
            <span>${icon('Image')}影音内容、链接和文档</span>
            <span class="wa-info-row-meta">${bundle.total}${icon(mediaExpanded ? 'ChevronDown' : 'ChevronRight')}</span>
          </button>
          ${mediaExpandedHtml}
        </div>

        <div class="wa-info-block">
          <button type="button" class="wa-info-row-btn" data-action="openwaShowStarred" data-id="${esc(c.id)}">
            <span>${icon('Star')}已加星标消息</span>
            <span class="wa-info-row-meta">${starCount || ''}${icon('ChevronRight')}</span>
          </button>
          <button type="button" class="wa-info-row-btn" data-action="lcToggleMuteChat" data-id="${esc(c.id)}">
            <span>${icon(c.muted ? 'Bell' : 'BellOff')}通知设置</span>
            <span class="wa-info-row-meta">${esc(openwaMuteLabel(c))}</span>
          </button>
          ${isGroup ? '' : `<button type="button" class="wa-info-row-btn" data-action="lcToggleStarChat" data-id="${esc(c.id)}">
            <span>${icon('Heart')}特别关注</span>
            <span class="wa-info-row-meta">${c.star ? '已添加' : '未添加'}</span>
          </button>`}
          <button type="button" class="wa-info-row-btn" data-action="lcToggleArchiveChat" data-id="${esc(c.id)}">
            <span>${icon('Archive')}${c.archived ? '取消归档聊天' : '归档聊天'}</span>
            <span class="wa-info-row-meta">${c.archived ? '已归档' : ''}</span>
          </button>
        </div>

        <div class="wa-info-block wa-info-danger-block">
          ${isGroup ? '' : `<button type="button" class="wa-info-row-btn is-danger" data-action="openwaToggleBlock" data-id="${esc(c.id)}"><span>${icon('Ban')}${c.blocked ? '取消拉黑 ' + esc(c.name) : '拉黑 ' + esc(c.name)}</span></button>`}
          <button type="button" class="wa-info-row-btn" data-action="lcClearChatMessages" data-id="${esc(c.id)}"><span>${icon('Eraser')}清空聊天</span></button>
          <button type="button" class="wa-info-row-btn is-danger" data-action="lcRemoveChatPrompt" data-id="${esc(c.id)}"><span>${icon('Trash2')}${isGroup ? '删除群聊会话' : '删除会话 / 移除客户'}</span></button>
        </div>
      `;
    } else {
      bodyHtml = `<div class="wa-info-crm-slot" id="wa-info-crm-slot"><div class="wa-info-quiet" style="padding:20px;text-align:center">正在加载客户数据…</div></div>`;
    }

    return `<aside class="wa-info-pane" aria-label="${isGroup ? '群组信息' : '联系人信息'}">
      <header class="wa-info-head">
        <button type="button" class="icon-button" data-action="waInfoClose" aria-label="关闭信息栏" title="关闭">${icon('X')}</button>
        <strong>${isGroup ? '群组信息' : '联系人信息'}</strong>
      </header>
      ${tabsHtml}
      <div class="wa-info-scroll">${bodyHtml}</div>
    </aside>`;
  }

  function waApplyInChatSearch(step = 0, target = null) {
    const rawQ = String(fid.waChatSearchQuery || '').trim();
    const tokens = typeof lcSearchTokens === 'function' ? lcSearchTokens(rawQ) : rawQ.toLowerCase().split(/\s+/).filter(Boolean);
    const list = [...document.querySelectorAll('#messages .message-row[data-msg-id]')];
    list.forEach(el => el.classList.remove('wa-search-hit', 'wa-search-current'));
    const cntEl = document.getElementById('wa-inchat-search-count');
    if (!tokens.length) { if (cntEl) cntEl.textContent = ''; fid.waChatSearchIdx = 0; return; }
    const curCust = selectedCustomer();
    const byId = new Map();
    const byWa = new Map();
    if (curCust && Array.isArray(data.messages[curCust.id])) {
      for (const m of data.messages[curCust.id]) {
        if (m?.id) byId.set(String(m.id), m);
        if (m?.wa) byWa.set(String(m.wa), m);
      }
    }
    const hits = list.filter(el => {
      const m = (el.dataset.msgId && byId.get(el.dataset.msgId)) || (el.dataset.waId && byWa.get(el.dataset.waId)) || null;
      if (m && curCust && typeof lcMsgMatchesTokens === 'function') {
        if (lcMsgMatchesTokens(curCust, m, tokens)) return true;
      }
      const txt = (el.textContent || '').toLowerCase();
      return tokens.every(t => txt.includes(t));
    });
    if (!hits.length) { if (cntEl) cntEl.textContent = '0 / 0'; return; }
    hits.forEach(el => el.classList.add('wa-search-hit'));
    let idx = -1;
    if (target && (target.id || target.wa)) {
      idx = hits.findIndex(el => (target.id && el.dataset.msgId === target.id) || (target.wa && el.dataset.waId === target.wa));
    }
    if (idx < 0) {
      idx = Number.isInteger(fid.waChatSearchIdx) ? fid.waChatSearchIdx : hits.length - 1;
      if (step) idx = (idx + step + hits.length) % hits.length;
      else idx = Math.max(0, Math.min(idx, hits.length - 1));
    }
    fid.waChatSearchIdx = idx;
    const hitEl = hits[idx];
    hitEl.classList.add('wa-search-current');
    openwaCancelScrollRaf();
    openwaAtEnd = false;
    openwaPinUntil = 0;
    openwaUserScrollUntil = Date.now() + 900;
    const msgBox = $('#messages');
    if (msgBox) {
      const bRect = msgBox.getBoundingClientRect();
      const hRect = hitEl.getBoundingClientRect();
      const nextTop = Math.max(0, msgBox.scrollTop + (hRect.top - bRect.top) - Math.max(0, (bRect.height - hRect.height) / 2));
      msgBox.scrollTo({ top: nextTop, behavior: 'auto' });
      openwaNoteEnd();
    } else {
      hitEl.scrollIntoView({ behavior: 'auto', block: 'center' });
      openwaNoteEnd();
    }
    if (target) {
      hitEl.classList.remove('is-flash');
      void hitEl.offsetWidth;
      hitEl.classList.add('is-flash');
      setTimeout(() => hitEl.classList.remove('is-flash'), 1600);
    }
    if (cntEl) cntEl.textContent = `${idx + 1} / ${hits.length}`;
  }

  renderInbox = function() {
    waListMenuClose();
    const scope = myAccounts();
    const c = fid.chatOpen ? selectedCustomer() : null;
    const a = openwaVisibleAccount(ui.account);
    const scopedChats = myCustomers().filter(ch => ui.account === 'all' || ch.account === ui.account);
    const activeChats = scopedChats.filter(ch => !ch.archived);
    const archivedChats = scopedChats.filter(ch => Boolean(ch.archived));
    const scopedDirect = activeChats.filter(ch => !openwaIsGroup(ch));
    const scopedGroups = activeChats.filter(openwaIsGroup);
    const hasChat = scopedChats.length > 0;
    if (!hasChat && fid.waSelectMode) { fid.waSelectMode = false; fid.waChecked.clear(); }
    const replyCount = scopedDirect.filter(lcAwaitingReply).length;
    const followCount = scopedDirect.filter(lcNeedsFollowupNow).length;
    const unreadChats = scopedDirect.filter(ch => ch.unread > 0).length;
    const groupChatCount = scopedGroups.length;
    const groupUnreadChats = scopedGroups.filter(ch => ch.unread > 0).length;
    const starCount = scopedDirect.filter(ch => ch.star).length;
    const visibleList = hasChat ? filteredConversations() : [];
    const visibleUnread = visibleList.filter(ch => ch.unread > 0).length;
    const visibleTags = myTags();
    const tagCounts = new Map();
    for (const t of visibleTags) tagCounts.set(t.id, 0);
    for (const chat of scopedDirect) {
      for (const tid of (chat.tags || [])) if (tagCounts.has(tid)) tagCounts.set(tid, tagCounts.get(tid) + 1);
    }
    const groups = typeof myChatGroups === 'function' ? myChatGroups() : [];
    const groupCounts = new Map();
    for (const g of groups) groupCounts.set(g.id, 0);
    for (const chat of scopedDirect) {
      for (const gid of (chat.groups || [])) if (groupCounts.has(gid)) groupCounts.set(gid, groupCounts.get(gid) + 1);
    }
    const activeGroupId = ui.conversationFilter.startsWith('group:') ? ui.conversationFilter.slice(6) : '';
    const activeTagId = ui.conversationFilter.startsWith('tag:') ? ui.conversationFilter.slice(4) : '';
    const activeTag = activeTagId ? visibleTags.find(t => t.id === activeTagId) : null;
    const sortedGroups = [...groups].sort((x, y) => {
      if (x.id === activeGroupId) return -1;
      if (y.id === activeGroupId) return 1;
      return (groupCounts.get(y.id) || 0) - (groupCounts.get(x.id) || 0);
    });
    const MAX_INLINE_GROUPS = 3;
    const inlineGroups = sortedGroups.slice(0, MAX_INLINE_GROUPS);
    const hiddenGroups = Math.max(0, sortedGroups.length - inlineGroups.length);
    const builtInChips = [
      ['all', '所有', 0],
      ['unread', '未读', unreadChats],
      ['star', '特别关注', starCount],
      ...(groupChatCount ? [['groups', '群组', groupChatCount]] : []),
      ...(replyCount ? [['reply', '待回复', replyCount]] : []),
      ...(followCount ? [['followup', '待跟进', followCount]] : []),
    ].map(([id, label, count]) => `<button type="button" class="fid-wa-filter-chip${ui.conversationFilter === id ? ' active' : ''}" data-action="conversationFilter" data-id="${id}" aria-pressed="${ui.conversationFilter === id}">${label}${count ? `<b>${count}</b>` : ''}${id === 'groups' && groupUnreadChats ? `<i class="wa-chip-unread-dot" aria-label="${groupUnreadChats} 个群有未读" title="${groupUnreadChats} 个群有未读"></i>` : ''}</button>`).join('');
    const tagMenuChip = activeTag
      ? `<button type="button" class="fid-wa-filter-chip is-tag-filter active" id="wa-tag-filter-btn" data-action="waTagMenuToggle" aria-haspopup="menu" aria-expanded="false" title="当前按标签筛选：${esc(activeTag.name)}"><span class="wa-list-dot ${esc(activeTag.color || 'blue')}"></span><span class="wa-filter-name">${esc(activeTag.name)}</span>${tagCounts.get(activeTag.id) ? `<b>${tagCounts.get(activeTag.id)}</b>` : ''}</button>`
      : (visibleTags.length ? `<button type="button" class="fid-wa-filter-chip is-tag-filter" id="wa-tag-filter-btn" data-action="waTagMenuToggle" aria-haspopup="menu" aria-expanded="false" title="按标签筛选">${icon('Tag')}<span>标签</span></button>` : '');
    const groupChips = inlineGroups.map(g => {
      const key = 'group:' + g.id;
      const cnt = groupCounts.get(g.id) || 0;
      const active = ui.conversationFilter === key;
      return `<button type="button" class="fid-wa-filter-chip is-group${active ? ' active' : ''}" data-action="conversationFilter" data-id="${esc(key)}" aria-pressed="${active}" title="列表：${esc(g.name)}"><span class="wa-list-dot ${esc(g.color || 'crimson')}"></span><span class="wa-filter-name">${esc(g.name)}</span>${cnt ? `<b>${cnt}</b>` : ''}</button>`;
    }).join('');
    const moreChip = `<button type="button" class="fid-wa-filter-chip fid-wa-filter-more${hiddenGroups ? ' has-more' : ''}" id="wa-list-more-btn" data-action="waListMenuToggle" aria-haspopup="menu" aria-expanded="false" title="更多列表与分组">${hiddenGroups ? `<small>+${hiddenGroups}</small>` : ''}${icon('ChevronDown')}</button>`;
    const filterPills = hasChat && ui.conversationFilter !== 'archived'
      ? `<div class="fid-wa-filters" role="group" aria-label="会话筛选">${builtInChips}${groupChips}${tagMenuChip}${moreChip}</div>`
      : '';
    const scopedIds = new Set(scopedChats.map(x => x.id));
    for (const id of [...fid.waChecked]) if (!scopedIds.has(id)) fid.waChecked.delete(id);
    const checkedCount = fid.waChecked.size;
    const allVisibleChecked = visibleList.length > 0 && visibleList.every(x => fid.waChecked.has(x.id));
    const selectBar = fid.waSelectMode && hasChat
      ? `<div class="wa-select-bar" role="region" aria-label="批量选择会话">
          <button type="button" class="wa-select-close" data-action="waExitSelect" aria-label="退出多选" title="退出多选">${icon('X')}</button>
          <span class="wa-select-count">已选 ${checkedCount}</span>
          <button type="button" class="wa-select-all" data-action="waSelectAll">${allVisibleChecked ? '取消全选' : '全选'}</button>
          <button type="button" class="wa-select-add" data-action="waBatchAssignGroup" ${checkedCount ? '' : 'disabled'} title="批量加入列表">${icon('Layers')}<span>列表</span></button>
          <button type="button" class="wa-select-add is-tag" data-action="waBatchAssignTag" ${checkedCount ? '' : 'disabled'} title="批量打标签">${icon('Tag')}<span>标签</span></button>
        </div>`
      : '';
    const archivedStrip = ui.query.trim()
      ? ''
      : (ui.conversationFilter === 'archived'
        ? `<button type="button" class="wa-archived-bar is-active" data-action="conversationFilter" data-id="all">${icon('ArrowLeft')}<span>返回全部对话</span><b>${archivedChats.length}</b></button>`
        : (archivedChats.length ? `<button type="button" class="wa-archived-bar" data-action="conversationFilter" data-id="archived">${icon('Archive')}<span>已归档</span><b>${archivedChats.length}</b></button>` : ''));
    const acctSelect = `<select class="fid-select fid-wa-select${scope.length <= 1 ? ' is-single' : ''}" id="account-filter" aria-label="按 WhatsApp 账号查看">
      ${option('all', scope.length ? (manager() ? '全部号码' : '全部号码') : '未绑号', ui.account)}
      ${scope.map(ac => option(ac.id, ac.name + (ac.state === 'online' ? '' : ' · ' + openwaState(ac)), ui.account)).join('')}
    </select>`;
    const blank = scope.length
      ? (hasChat ? '选择左侧对话开始沟通' : '当前号码还没有会话') : '扫码绑定后开始聊天';
    const blankBanner = !c ? openwaConnBannerHTML(null) : '';
    const rows = hasChat ? conversationRows() : (scope.length ? '<div class="fid-wa-empty">还没有会话</div>'
      : `<div class="fid-wa-empty">${fidButton('前往号码管理','fidWaTab','Smartphone','tint',fidActionID('numbers'))}</div>`);
    const scriptsOpen = Boolean(fid.waScriptsOpen);
    const infoOpen = Boolean(c && fid.waInfoOpen && !scriptsOpen);
    setTimeout(() => {
      if (infoOpen) waHydrateInfoPane(c);
      if (scriptsOpen && typeof scrHydrateDrawer === 'function') scrHydrateDrawer();
      if (c && !openwaIsGroup(c) && typeof window.WA_CRM_V2?.hydrateInboxLinkBanner === 'function') {
        window.WA_CRM_V2.hydrateInboxLinkBanner(c);
      }
      if (fid.waChatSearchOpen && fid.waChatSearchQuery) {
        const pendingTarget = fid.waPendingJumpMsg || null;
        fid.waPendingJumpMsg = null;
        requestAnimationFrame(() => requestAnimationFrame(() => waApplyInChatSearch(0, pendingTarget)));
      }
    }, 0);
    return `<section class="inbox-page fid-wa"><h1 class="sr-only">会话管理</h1>
      <div class="inbox-layout ${ui.mobileChat&&c?'mobile-chat':'mobile-list'}${infoOpen ? ' is-info-open' : ''}${scriptsOpen ? ' is-scripts-open' : ''}">
        <section class="conversation-pane" aria-label="会话列表"><div class="conversation-top">
          ${lcWakeBannerHTML()}
          <div class="wa-pane-header">
            <div class="wa-pane-title-group">
              <strong class="wa-brand-title">WhatsApp</strong>
              ${scope.length > 1 ? acctSelect : ''}
            </div>
            <div class="wa-pane-head-actions">
              <button type="button" class="wa-head-dot-btn" id="wa-header-more-btn" data-action="waHeaderMenuToggle" data-unread="${visibleUnread}" data-archived="${archivedChats.length}" aria-label="更多操作" title="更多操作">${icon('EllipsisVertical')}</button>
              <button type="button" class="wa-new-chat-circle" data-action="addCustomer" aria-label="新建聊天" title="新建聊天" ${scope.length ? '' : 'disabled'}>${icon('Plus')}</button>
            </div>
          </div>
          <div class="wa-search-pill">
            ${icon('Search')}
            <input class="fid-wa-search" id="conversation-search" aria-label="搜索会话与聊天内容" placeholder="搜索姓名、号码或聊天内容" value="${esc(ui.query)}" ${hasChat?'':'disabled'}>
            <button type="button" class="wa-search-clear" id="wa-search-clear-btn" data-action="waClearSearch" aria-label="清空搜索" title="清空搜索"${ui.query ? '' : ' hidden'}>${icon('X')}</button>
          </div>
          ${filterPills}
          ${selectBar}
          ${!hasChat&&a&&a.state!=='online'?`<div class="openwa-empty-action">${fidButton(a.state==='reconnect'?'重新连接':'扫码绑定','connect','RefreshCw','tint',fidActionID(a.id))}</div>`:''}
        </div><div class="conversation-list" id="conversation-list">${archivedStrip}${rows}</div><div class="wa-pane-resizer" id="wa-pane-resizer" role="separator" aria-orientation="vertical" aria-label="调整会话列表宽度" title="拖动调整会话列表宽度（双击恢复默认）"></div></section>
        ${c?chatHTML(c):`<section class="chat-pane fid-chat-blank">${blankBanner}<div>${icon('MessageCircle')}<span>${blank}</span><small>客户给你的号码发消息后，会话会显示在这里</small></div></section>`}
        ${waInfoPaneHTML(c)}
        ${typeof waScriptsDrawerHTML === 'function' ? waScriptsDrawerHTML(c) : ''}
        ${toolsRailHTML(c)}
      </div></section>`;
  };

  // ---- sending ----
  // Confirmed failures (WA ack -1, send-refused, not-connected, request-conflict) never delivered the message, or
  // already closed out the old idempotency row on the server: mint a fresh requestId and drop the dead WA id and
  // locked target so Retry performs a genuine new send (using the latest c.waChat, e.g. @lid). Ambiguous 'unknown'
  // outcomes keep the original requestId and locked target (m.to) so Retry stays idempotent and never double-sends.
  function openwaPrepareResend(m) {
    if (!openwaCanResend(m)) return false;
    if (m.status === 'failed') {
      m.request = nextId('r');
      delete m.wa;
      delete m.to;
    }
    delete m.error;
    m.status = 'sending';
    return true;
  }

  // One press of the send button is one request: repeating it with the same id never sends twice.
  async function openwaDeliver(c, message) {
    const digits = fidPhoneDigits(c.phone);
    const to = message.to || c.waChat || (digits.length >= 7 ? digits + '@c.us' : '');
    if (to) message.to = to;
    const answer = to
      ? await openwaCall('POST', 'send', {
          account: c.account,
          to,
          text: message.text,
          requestId: message.request,
          ...(message.quoted?.id ? { quotedMessageId: message.quoted.id } : {}),
          ...(Array.isArray(message.mentions) && message.mentions.length ? { mentions: message.mentions } : {}),
        })
      : { status: 400, body: { error: 'no-number' } };
    const list = data.messages[c.id] || [];
    if (answer.status === 200) {
      // The feed may have brought the same message first: keep this one and what the feed learned about it.
      const twin = list.find(m => m !== message && m.wa === answer.body.messageId);
      if (twin) data.messages[c.id] = list.filter(m => m !== twin);
      const sentAt = openwaAfterHandoffAt(list, answer.body.timestamp);
      Object.assign(message, { wa: answer.body.messageId, at: sentAt, time: openwaClock(sentAt), status: twin?.status || (message.status === 'sending' ? 'sent' : message.status) });
      delete message.error;
      delete message.to;
      const nextList = data.messages[c.id] || [];
      nextList.sort((x, y) => (x.at || 0) - (y.at || 0));
      if (nextList.at(-1) === message) Object.assign(c, { preview: message.text, last: message.time, lastAt: message.at });
      openwaLearnChatFromSend(c, answer.body.messageId);
    } else {
      const errCode = answer.body?.error || 'network';
      const open = answer.status === 0 || answer.status === 502 || errCode === 'outcome-unknown';
      Object.assign(message, { status: open ? 'unknown' : 'failed', error: errCode });
      if (!open) delete message.to;
      toast(open ? '发送结果待确认，可稍后在消息旁重试。'
        : errCode === 'quoted-message-unavailable' ? '被引用的早期消息已超出 WhatsApp 缓存窗口，请取消引用后发送。'
        : errCode === 'not-connected' ? '号码未连接，消息没有发出。'
        : errCode === 'no-number' ? '这位客户没有可用的 WhatsApp 号码。'
        : '消息没有发出，可在消息旁重试。');
    }
    persist();
    openwaRefresh();
  }

  // Idempotent direct send used by AI candidate ghost bubbles: uses the caller's sticky requestId so retries
  // after network or outcome-unknown failures hit the exact same server/OpenWA idempotency key and never send twice.
  async function openwaSendDirect(c, { text, requestId, preview = '', zhStale = false, sourceText = '' }) {
    if (!c || !text || !requestId) return { ok: false, error: 'invalid-request', message: '发送内容不能为空。' };
    if (account(c.account)?.state !== 'online') return { ok: false, error: 'not-connected', message: '号码尚未连接，候选气泡已保留。' };
    const digits = fidPhoneDigits(c.phone);
    if (!c.waChat && digits.length < 7) return { ok: false, error: 'no-number', message: '这位客户没有可用的 WhatsApp 号码。' };
    const activeReply = openwaReplyMap.get(c.id) || null;
    const answer = await openwaCall('POST', 'send', {
      account: c.account,
      to: c.waChat || digits + '@c.us',
      text,
      requestId,
      ...(activeReply?.id ? { quotedMessageId: activeReply.id } : {}),
    });
    if (answer.status !== 200) {
      const open = answer.status === 0 || answer.status === 502 || answer.body?.error === 'outcome-unknown';
      const errCode = answer.body?.error || 'network';
      const list = data.messages[c.id] || [];
      const already = list.find(m => m.side === 'out' && m.request === requestId && m.wa);
      if (already) {
        if (preview && !zhStale) {
          already.translated = preview;
          already.translatedTo = aiSettings().readLanguage;
        }
        if (sourceText && draft(c).text.trim() === sourceText) ui.drafts[c.id] = { text: '', translated: '', source: '' };
        persist();
        return { ok: true, message: already, reconciled: true };
      }
      const message = open ? '发送结果待确认。可再点「发送」沿用同一幂等单号重试，不会重复发出。'
        : errCode === 'quoted-message-unavailable' ? '被引用的早期消息已超出 WhatsApp 缓存窗口，请取消引用后发送。'
        : errCode === 'not-connected' ? '号码未连接，消息没有发出。'
        : errCode === 'request-conflict' ? '内容已变更，请重新点击「发送」。'
        : '消息没有发出，可稍后再点「发送」重试。';
      return { ok: false, error: errCode, open, message };
    }
    const sent = answer.body;
    const list = data.messages[c.id] ??= conversationMessages(c);
    let message = list.find(m => m.wa === sent.messageId) || list.find(m => m.side === 'out' && m.request === requestId);
    if (!message) {
      const sentAt = openwaAfterHandoffAt(list, sent.timestamp);
      message = { id: nextId('m'), side: 'out', text, time: openwaClock(sentAt), at: sentAt, wa: sent.messageId, request: requestId, status: 'sent', ...(activeReply ? { quoted: { id: activeReply.id, localId: activeReply.localId, side: activeReply.side, sender: activeReply.sender, body: activeReply.body } } : {}) };
      list.push(message);
      list.sort((x, y) => (x.at || 0) - (y.at || 0));
    } else {
      const order = ['sending', 'unknown', 'failed', 'sent', 'delivered', 'read', 'played'];
      const nextStatus = order.indexOf(message.status) > order.indexOf('sent') ? message.status : 'sent';
      Object.assign(message, { text, wa: sent.messageId, at: openwaAfterHandoffAt(list, sent.timestamp || message.at), request: requestId, status: nextStatus, ...(activeReply && !message.quoted ? { quoted: { id: activeReply.id, localId: activeReply.localId, side: activeReply.side, sender: activeReply.sender, body: activeReply.body } } : {}) });
    }
    openwaLearnChatFromSend(c, sent.messageId);
    if (activeReply) openwaReplyMap.delete(c.id);
    if (preview && !zhStale) {
      message.translated = preview;
      message.translatedTo = aiSettings().readLanguage;
    } else {
      for (const field of ['translatedTo', 'translated']) delete message[field];
    }
    if (list.at(-1) === message) Object.assign(c, { preview: text, translation: '', last: message.time, lastAt: message.at });
    c.unread = 0;
    if (c.lastReaction?.unread) c.lastReaction = { ...c.lastReaction, unread: false };
    if (sourceText && draft(c).text.trim() === sourceText) ui.drafts[c.id] = { text: '', translated: '', source: '' };
    persist();
    openwaScrollListToTop(c.id);
    if (!message.translated && !message.translatedTo) aiTranslateInbound(c, message);
    return { ok: true, message };
  }

  // ---- sending files ----
  // Files can be attached to a conversation, ten at most: with the "+" button, by pasting them into the message
  // box, or by dropping them on the conversation. They go out one after the other, each as a message of its own
  // — the way WhatsApp itself sends several files — and the first one carries what is in the message box as its
  // caption. A file stays attached until the server says it was sent: pressing send again goes on where the row
  // stopped and repeats the same request for the file whose outcome was open, which never sends twice. The files
  // live in this page only: after a reload nothing is attached.
  const OPENWA_FILE_MAX = 16 * 1024 * 1024;
  const OPENWA_FILES_MAX = 10;
  const OPENWA_CAPTION_MAX = 1024;
  // Pictures the browser can show are shown small beside the name of the file.
  const OPENWA_FILE_SHOWN = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
  // For each conversation: the files that wait, in the order they were added, and whether they are on their way.
  // The baseline's label of an attachment says how many there are; it is what enables the send button.
  const openwaFiles = new Map();
  const openwaFilesLabel = count => `${count} 个文件`;
  for (const id of Object.keys(ui.attachments)) delete ui.attachments[id];
  const openwaFileSize = bytes => bytes < 1024 * 1024 ? Math.max(1, Math.round(bytes / 1024)) + ' KB' : (bytes / 1024 / 1024).toFixed(1) + ' MB';
  function openwaAttachButton() {
    return `<button class="icon-button" type="button" data-action="openwaAttach" aria-label="添加文件" title="添加图片、视频、音频或文件，也可以粘贴或拖到会话里；一次最多 ${OPENWA_FILES_MAX} 个">${icon('Plus')}</button><input type="file" id="openwa-file" multiple hidden>`;
  }

  // ---- Emoji picker, WhatsApp unified message menu & message actions ----
  const OPENWA_EMOJI_RECENT_KEY = 'wa-scrm-recent-emoji-v1';
  const OPENWA_EMOJI_TONE_KEY = 'wa-scrm-emoji-tone-v1';
  const OPENWA_SKIN_TONES = ['\u{1F3FB}', '\u{1F3FC}', '\u{1F3FD}', '\u{1F3FE}', '\u{1F3FF}'];
  const OPENWA_TONE_SWATCHES = [
    [0, '默认肤色', '#ffcc22'],
    [1, '浅肤色', '#fadcbc'],
    [2, '偏浅肤色', '#e0bb95'],
    [3, '中等肤色', '#bf8f68'],
    [4, '偏深肤色', '#9b643d'],
    [5, '深肤色', '#594539'],
  ];
  const OPENWA_QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
  const OPENWA_EDIT_WINDOW_MS = 15 * 60 * 1000;
  const OPENWA_MSG_SELECT_MAX = 30;
  const openwaReplyMap = new Map();
  const openwaPinCycle = new Map();
  const openwaMsgSelect = { active: false, customerId: '', ids: new Set() };
  function openwaIsMsgSelectMode(c) {
    return Boolean(openwaMsgSelect.active && c && openwaMsgSelect.customerId === c.id);
  }
  function openwaMsgRowClass(c, m) {
    if (!openwaIsMsgSelectMode(c) || !m) return '';
    return openwaMsgSelect.ids.has(m.id) ? ' is-msg-selected' : (m.revoked ? ' is-msg-unselectable' : '');
  }
  function openwaMsgCheckHTML(c, m) {
    if (!openwaIsMsgSelectMode(c) || !m) return '';
    const checked = openwaMsgSelect.ids.has(m.id);
    const disabled = Boolean(m.revoked);
    return `<span class="wa-msg-check-wrap" aria-hidden="true"><span class="wa-msg-check${checked ? ' checked' : ''}${disabled ? ' is-disabled' : ''}">${checked ? icon('Check') : ''}</span></span>`;
  }
  function openwaSelectedMessages(c) {
    if (!c || !openwaIsMsgSelectMode(c)) return [];
    return (data.messages[c.id] || [])
      .filter(m => m && !m.revoked && m.type !== 'handoff' && m.side !== 'sys' && openwaMsgSelect.ids.has(m.id))
      .sort((a, b) => (a.at || 0) - (b.at || 0));
  }
  function openwaMsgSelectBarHTML(c) {
    const picked = openwaSelectedMessages(c);
    const count = picked.length;
    const waCount = picked.filter(m => Boolean(m.wa) && !openwaIsLegacyMsg(c, m)).length;
    const copyCount = picked.filter(m => Boolean(openwaCopyableText(c, m))).length;
    return `<div class="wa-msg-select-bar" role="region" aria-label="多选消息操作栏">
      <div class="wa-msg-sel-left">
        <button type="button" class="icon-button wa-msg-sel-close" data-wa-sel-exit="1" aria-label="取消多选" title="取消多选 (Esc)">${icon('X')}</button>
        <span class="wa-msg-sel-count" id="wa-msg-sel-count">已选 ${count} 项</span>
      </div>
      <div class="wa-msg-sel-actions">
        <button type="button" class="icon-button wa-msg-sel-btn" data-wa-sel-act="star" aria-label="星标所选消息" title="星标 / 取消星标"${!waCount ? ' disabled' : ''}>${icon('Star')}</button>
        <button type="button" class="icon-button wa-msg-sel-btn" data-wa-sel-act="copy" aria-label="复制所选文字" title="复制所选文字"${!copyCount ? ' disabled' : ''}>${icon('Copy')}</button>
        <button type="button" class="icon-button wa-msg-sel-btn is-danger" data-wa-sel-act="delete" aria-label="删除所选消息" title="删除所选消息"${!count ? ' disabled' : ''}>${icon('Trash2')}</button>
        <button type="button" class="wa-msg-sel-fwd" data-wa-sel-act="forward" aria-label="转发所选消息" title="转发所选消息"${!waCount ? ' disabled' : ''}>${icon('Forward')}<span>转发</span></button>
      </div>
    </div>`;
  }
  function openwaSyncMsgSelectBar(c) {
    const bar = $('.wa-msg-select-bar');
    if (!bar || !c) return;
    const picked = openwaSelectedMessages(c);
    const count = picked.length;
    const waCount = picked.filter(m => Boolean(m.wa) && !openwaIsLegacyMsg(c, m)).length;
    const copyCount = picked.filter(m => Boolean(openwaCopyableText(c, m))).length;
    const cntEl = $('#wa-msg-sel-count');
    if (cntEl) cntEl.textContent = `已选 ${count} 项`;
    const starBtn = bar.querySelector('[data-wa-sel-act="star"]');
    const copyBtn = bar.querySelector('[data-wa-sel-act="copy"]');
    const delBtn = bar.querySelector('[data-wa-sel-act="delete"]');
    const fwdBtn = bar.querySelector('[data-wa-sel-act="forward"]');
    if (starBtn) starBtn.disabled = !waCount;
    if (copyBtn) copyBtn.disabled = !copyCount;
    if (delBtn) delBtn.disabled = !count;
    if (fwdBtn) fwdBtn.disabled = !waCount;
  }
  function openwaEnterMsgSelect(c, initialMsg = null) {
    if (!c) return;
    openwaReactBarClose();
    openwaReactDetailClose();
    openwaEmojiClose();
    openwaMsgSelect.active = true;
    openwaMsgSelect.customerId = c.id;
    openwaMsgSelect.ids.clear();
    if (initialMsg && !initialMsg.revoked) openwaMsgSelect.ids.add(initialMsg.id);
    openwaRefresh();
  }
  function openwaExitMsgSelect(shouldRefresh = true) {
    if (!openwaMsgSelect.active) return;
    openwaMsgSelect.active = false;
    openwaMsgSelect.customerId = '';
    openwaMsgSelect.ids.clear();
    if (shouldRefresh) openwaRefresh();
  }
  function openwaToggleMsgSelect(c, m, rowEl) {
    if (!c || !m || m.revoked || !openwaIsMsgSelectMode(c)) return;
    let checked;
    if (openwaMsgSelect.ids.has(m.id)) {
      openwaMsgSelect.ids.delete(m.id);
      checked = false;
    } else {
      if (openwaMsgSelect.ids.size >= OPENWA_MSG_SELECT_MAX) return toast(`单次最多同时选择 ${OPENWA_MSG_SELECT_MAX} 条消息。`);
      openwaMsgSelect.ids.add(m.id);
      checked = true;
    }
    if (rowEl) {
      rowEl.classList.toggle('is-msg-selected', checked);
      const box = rowEl.querySelector('.wa-msg-check');
      if (box) {
        box.classList.toggle('checked', checked);
        box.innerHTML = checked ? icon('Check') : '';
        paintIcons(box);
      }
    }
    openwaSyncMsgSelectBar(c);
  }
  async function openwaBatchStar(c, list) {
    const waMsgs = list.filter(m => m && m.wa && !m.revoked && !openwaIsLegacyMsg(c, m));
    if (!waMsgs.length) return toast('所选消息无法添加星标。');
    if (account(c.account)?.state !== 'online') return toast('号码尚未连接，暂时无法操作星标。');
    const targetStar = !waMsgs.every(m => Boolean(m.starred));
    const todo = waMsgs.filter(m => Boolean(m.starred) !== targetStar);
    let okCount = 0;
    for (const m of todo) {
      const answer = await openwaCall('POST', 'message/star', { account: c.account, chat: c.waChat, id: m.wa, star: targetStar });
      if (answer.status === 200) {
        if (targetStar) m.starred = true;
        else delete m.starred;
        okCount += 1;
      }
    }
    openwaExitMsgSelect(false);
    persist();
    openwaRefresh();
    if (!okCount) return toast('星标操作未成功，请重试。');
    toast(targetStar ? `已为 ${okCount} 条消息添加星标。` : `已取消 ${okCount} 条消息的星标。`);
  }
  function openwaCopyFallback(text) {
    try {
      const host = document.querySelector('dialog[open]') || document.body;
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;pointer-events:none;';
      host.appendChild(ta);
      ta.focus({ preventScroll: true });
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }
  function openwaCopyText(text, okMsg = '已复制消息文字。', failMsg = '复制失败，请手动选中复制。') {
    if (!text) return;
    if (window.isSecureContext && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(
        () => toast(okMsg),
        () => toast(openwaCopyFallback(text) ? okMsg : failMsg)
      );
      return;
    }
    toast(openwaCopyFallback(text) ? okMsg : failMsg);
  }
  function openwaBatchCopy(c, list) {
    const parts = list.map(m => openwaCopyableText(c, m)).filter(Boolean);
    if (!parts.length) return toast('所选消息没有可复制的文字内容。');
    const joined = parts.join('\n\n');
    openwaCopyText(joined, `已复制 ${parts.length} 条消息文字。`);
    openwaExitMsgSelect(true);
  }
  function openwaOpenBatchDeleteModal(c, list) {
    if (!c || !list.length) return;
    const canRevokeAll = list.every(m => m.side === 'out' && Boolean(m.wa) && !m.revoked && !['sending', 'failed', 'unknown'].includes(m.status));
    const body = `<div class="modal-body wa-msg-modal-body">
      <p class="wa-msg-modal-sub">${canRevokeAll ? `将为选中的 ${list.length} 条消息执行删除或全部撤回。` : `选中的 ${list.length} 条消息将从你的 SCRM 会话与你的 WhatsApp 中移除，对方仍可看到。`}</p>
      <div class="wa-del-actions">
        ${canRevokeAll ? `<button type="button" class="wa-del-btn is-danger" data-wa-bdel-mode="everyone">为所有人删除（撤回 ${list.length} 条）</button>` : ''}
        <button type="button" class="wa-del-btn${canRevokeAll ? '' : ' is-danger'}" data-wa-bdel-mode="me">为我删除（${list.length} 条）</button>
        <button type="button" class="wa-del-btn is-cancel" data-action="close">取消</button>
      </div>
    </div>`;
    fidDialog(`删除 ${list.length} 条消息？`, body);
    const dlg = $('#dialog');
    dlg.classList.remove('wa-list-dialog');
    dlg.classList.add('wa-msg-dialog');
    for (const btn of dlg.querySelectorAll('[data-wa-bdel-mode]')) {
      btn.addEventListener('click', async () => {
        const forEveryone = btn.dataset.waBdelMode === 'everyone';
        for (const b of dlg.querySelectorAll('[data-wa-bdel-mode]')) b.disabled = true;
        const online = account(c.account)?.state === 'online';
        if (forEveryone && !online) {
          close();
          return toast('号码尚未连接，暂时无法为所有人撤回消息。');
        }
        let okCount = 0;
        const removed = new Set();
        for (const m of list) {
          if (m.wa && c.waChat && online) {
            const answer = await openwaCall('POST', 'message/delete', { account: c.account, chat: c.waChat, id: m.wa, forEveryone });
            if (answer.status !== 200 && (forEveryone || (answer.status !== 404 && answer.status !== 501))) continue;
          }
          if (forEveryone) {
            Object.assign(m, { text: '你撤回了这条消息', revoked: true, translated: '', type: 'text' });
            for (const field of ['file', 'media', 'transcript', 'translatedTo', 'reactions', 'starred', 'pinnedAt', 'pinUntil', 'pinSynced', 'pinPermanent', 'quoted', 'forwarded']) delete m[field];
          } else {
            removed.add(m);
            if (openwaReplyMap.get(c.id)?.localId === m.id) openwaReplyMap.delete(c.id);
          }
          okCount += 1;
        }
        if (removed.size) data.messages[c.id] = (data.messages[c.id] || []).filter(x => !removed.has(x));
        openwaRefreshCustomerLast(c);
        openwaExitMsgSelect(false);
        persist();
        close();
        openwaRefresh();
        if (!okCount) return toast('删除操作未成功，请重试。');
        toast(forEveryone ? `已为所有人撤回 ${okCount} 条消息。` : `已为你删除 ${okCount} 条消息。`);
      });
    }
  }
  function openwaActivePinned(c) {
    if (!c) return [];
    const now = Date.now();
    return (data.messages[c.id] || [])
      .filter(m => m && !m.revoked && m.pinnedAt && (!m.pinUntil || m.pinUntil > now))
      .sort((a, b) => (b.pinnedAt || 0) - (a.pinnedAt || 0))
      .slice(0, 3);
  }
  function openwaPinnedBannerHTML(c) {
    const pinned = openwaActivePinned(c);
    if (!pinned.length) return '';
    const clean = openwaCleanMode();
    const rawIdx = openwaPinCycle.get(c.id) || 0;
    const idx = ((rawIdx % pinned.length) + pinned.length) % pinned.length;
    const cur = pinned[idx];
    const who = cur.side === 'out' ? (clean ? 'You' : '你') : (clean ? openwaCleanName(c.name, c.waName, openwaIsGroup(c) ? '' : c.phone, 'Contact') : (c.name || '客户'));
    const rawPreview = openwaSnippet(c, cur);
    const preview = clean ? openwaCleanPlaceholder(rawPreview, cur) : rawPreview;
    return `<div class="wa-pinned-banner" role="region" aria-label="${clean ? 'Pinned message' : '置顶消息'}">
      <button type="button" class="wa-pinned-jump" data-wa-pin-jump="${esc(cur.id)}" title="${clean ? 'Jump to pinned message' : (pinned.length > 1 ? '点击定位并切换置顶消息' : '点击定位到置顶消息')}">
        <span class="wa-pinned-ico">${icon('Pin')}</span>
        <span class="wa-pinned-text"><strong>${esc(who)}${clean ? ': ' : '：'}</strong>${esc(preview)}</span>
        ${cur.pinPermanent ? `<span class="wa-pinned-perm">${clean ? 'Pinned' : '永久'}</span>` : ''}
        ${pinned.length > 1 ? `<span class="wa-pinned-count">${idx + 1}/${pinned.length}</span>` : ''}
      </button>
      <button type="button" class="wa-pinned-unpin" data-wa-pin-unpin="${esc(cur.id)}" aria-label="取消置顶" title="取消置顶">取消置顶</button>
    </div>`;
  }
  function openwaBlockedBannerHTML(c) {
    if (!c?.blocked) return '';
    if (openwaCleanMode()) {
      return `<div class="wa-blocked-banner" role="status"><span>${icon('Ban')}You blocked this contact.</span><button type="button" class="link" data-action="openwaToggleBlock" data-id="${esc(c.id)}">Unblock</button></div>`;
    }
    return `<div class="wa-blocked-banner" role="status"><span>${icon('Ban')}已拉黑此联系人，对方无法发送新消息。</span><button type="button" class="link" data-action="openwaToggleBlock" data-id="${esc(c.id)}">取消拉黑</button></div>`;
  }
  function openwaCanEdit(m) {
    if (!m || m.side !== 'out' || !m.wa || m.revoked || m.legacyAccount || m.type === 'handoff') return false;
    if (m.type && m.type !== 'text') return false;
    if (['sending', 'failed', 'unknown'].includes(m.status)) return false;
    return Boolean(m.at && Date.now() - m.at <= OPENWA_EDIT_WINDOW_MS);
  }
  function openwaRefreshCustomerLast(c) {
    const list = data.messages[c.id] || [];
    const last = openwaLastRealMessage(list);
    if (last) Object.assign(c, { preview: openwaSnippet(c, last), translation: '', last: last.time || openwaClock(last.at), lastAt: last.at || c.lastAt || 0 });
    else Object.assign(c, { preview: '', translation: '', last: '', lastAt: 0 });
  }
  function openwaJumpToMessage(msgId, waId = '') {
    const box = $('#messages');
    if (!box) return false;
    let row = null;
    if (msgId) {
      for (const el of box.querySelectorAll('.message-row[data-msg-id]')) {
        if (el.dataset.msgId === msgId) { row = el; break; }
      }
    }
    if (!row && waId) {
      for (const el of box.querySelectorAll('.message-row[data-wa-id]')) {
        if (el.dataset.waId === waId) { row = el; break; }
      }
    }
    if (!row) {
      toast('原消息不在当前已加载的聊天记录中。');
      return false;
    }
    openwaCancelScrollRaf();
    openwaAtEnd = false;
    openwaPinUntil = 0;
    openwaUserScrollUntil = Date.now() + 900;
    const bRect = box.getBoundingClientRect();
    const rRect = row.getBoundingClientRect();
    const nextTop = Math.max(0, box.scrollTop + (rRect.top - bRect.top) - Math.max(0, (bRect.height - rRect.height) / 2));
    box.scrollTo({ top: nextTop, behavior: 'smooth' });
    setTimeout(openwaNoteEnd, 500);
    row.classList.remove('is-flash');
    void row.offsetWidth;
    row.classList.add('is-flash');
    setTimeout(() => row.classList.remove('is-flash'), 1600);
    return true;
  }
  function openwaStartReply(c, m) {
    if (!c || !m || !m.wa || m.revoked) return;
    if (openwaIsLegacyMsg(c, m)) return toast('迁移前的旧号历史消息不支持引用回复。');
    openwaReplyMap.set(c.id, {
      id: m.wa,
      localId: m.id,
      side: m.side,
      sender: m.side === 'out' ? '你' : (openwaIsGroup(c) ? (openwaSenderLabel(m) || c.name || '群成员') : (c.name || '客户')),
      body: openwaSnippet(c, m).slice(0, 240),
    });
    openwaShowFile(c);
    $('#composer-text')?.focus({ preventScroll: true });
  }
  function openwaCancelReply(c = selectedCustomer()) {
    if (!c || !openwaReplyMap.has(c.id)) return;
    openwaReplyMap.delete(c.id);
    openwaShowFile(c);
    $('#composer-text')?.focus({ preventScroll: true });
  }
  function openwaAddMessageToNotes(c, m) {
    const text = openwaCopyableText(c, m);
    if (!c || !text) return toast('这条消息没有可添加到备注的文字内容。');
    const prev = String(c.notes || '');
    c.notes = prev ? `${prev}\n${text}` : text;
    if (typeof addActivity === 'function') addActivity(c.id, `将消息加入客户备注：${text.slice(0, 40)}${text.length > 40 ? '…' : ''}`);
    persist();
    openwaRefresh();
    toast('已将文字添加到客户备注。', () => {
      c.notes = prev;
      persist();
      openwaRefresh();
    });
  }
  async function openwaStarMessage(c, m, star) {
    if (!c || !m || m.revoked) return;
    if (!c.waChat || !m.wa) return toast('这条消息尚未关联 WhatsApp 消息 ID，无法添加星标。');
    if (account(c.account)?.state !== 'online') return toast('号码尚未连接，暂时无法操作星标。');
    const prev = Boolean(m.starred);
    if (star) m.starred = true;
    else delete m.starred;
    persist();
    openwaRefresh();
    const answer = await openwaCall('POST', 'message/star', { account: c.account, chat: c.waChat, id: m.wa, star: Boolean(star) });
    if (answer.status !== 200) {
      if (prev) m.starred = true;
      else delete m.starred;
      persist();
      openwaRefresh();
      return toast(openwaProblem(answer));
    }
    toast(star ? '已添加星标消息。' : '已取消星标消息。');
  }
  async function openwaUnpinMessage(c, m) {
    if (!c || !m) return;
    const synced = m.pinSynced !== false;
    if (synced && c.waChat && m.wa && account(c.account)?.state === 'online') {
      const answer = await openwaCall('POST', 'message/unpin', { account: c.account, chat: c.waChat, id: m.wa });
      if (answer.status !== 200 && answer.status !== 501 && answer.status !== 404) return toast(openwaProblem(answer));
    }
    delete m.pinnedAt;
    delete m.pinUntil;
    delete m.pinSynced;
    delete m.pinPermanent;
    persist();
    openwaRefresh();
    toast('已取消置顶消息。');
  }
  function openwaOpenPinModal(c, m) {
    if (!c || !m || !m.wa || m.revoked) return;
    if (account(c.account)?.state !== 'online') return toast('号码尚未连接，暂时无法置顶消息。');
    const preview = openwaSnippet(c, m);
    const body = `<form id="wa-pin-form" class="wa-msg-modal-form" novalidate>
      <div class="modal-body wa-msg-modal-body">
        <p class="wa-msg-modal-sub">你可以随时取消置顶</p>
        <div class="wa-msg-modal-preview">${esc(preview)}</div>
        <div class="wa-pin-options" role="radiogroup" aria-label="选择置顶时长">
          <label class="wa-pin-opt"><input type="radio" name="duration" value="86400"><span><strong>24 小时</strong><small>适合临时地址、验证码或当日报价</small></span></label>
          <label class="wa-pin-opt"><input type="radio" name="duration" value="604800" checked><span><strong>7 天</strong><small>WhatsApp 默认置顶时长</small></span></label>
          <label class="wa-pin-opt"><input type="radio" name="duration" value="2592000"><span><strong>30 天</strong><small>适合阶段性订单号或收款约定</small></span></label>
          <label class="wa-pin-opt"><input type="radio" name="duration" value="0"><span><strong>永久</strong><small>SCRM 永久置顶直到手动取消 · WhatsApp 端按最长 30 天同步</small></span></label>
        </div>
      </div>
      <div class="modal-footer wa-msg-modal-foot">
        <button type="button" class="wa-list-cancel" data-action="close">取消</button>
        <button type="submit" class="wa-list-done" id="wa-pin-submit">置顶</button>
      </div>
    </form>`;
    fidDialog('选择消息置顶时长', body);
    const dlg = $('#dialog');
    dlg.classList.remove('wa-list-dialog');
    dlg.classList.add('wa-msg-dialog');
    const form = $('#wa-pin-form');
    form?.addEventListener('submit', async e => {
      e.preventDefault();
      e.stopPropagation();
      const checkedVal = form.querySelector('input[name="duration"]:checked')?.value;
      const dur = checkedVal === undefined ? 604800 : Number(checkedVal);
      const btn = $('#wa-pin-submit');
      if (btn) { btn.disabled = true; btn.textContent = '置顶中…'; }
      const answer = await openwaCall('POST', 'message/pin', { account: c.account, chat: c.waChat, id: m.wa, durationSeconds: dur });
      if (answer.status !== 200 && answer.status !== 501) {
        if (btn) { btn.disabled = false; btn.textContent = '置顶'; }
        return toast(openwaProblem(answer));
      }
      const now = Date.now();
      m.pinnedAt = now;
      if (dur === 0) {
        delete m.pinUntil;
        m.pinPermanent = true;
      } else {
        m.pinUntil = now + dur * 1000;
        delete m.pinPermanent;
      }
      m.pinSynced = answer.status === 200;
      const active = (data.messages[c.id] || []).filter(x => x && !x.revoked && x.pinnedAt && (!x.pinUntil || x.pinUntil > now)).sort((a, b) => b.pinnedAt - a.pinnedAt);
      for (const extra of active.slice(3)) {
        delete extra.pinnedAt;
        delete extra.pinUntil;
        delete extra.pinSynced;
        delete extra.pinPermanent;
      }
      openwaPinCycle.set(c.id, 0);
      persist();
      close();
      openwaRefresh();
      if (dur === 0) {
        toast(answer.status === 200 ? '已永久置顶消息（SCRM 永久保留，WhatsApp 端已同步最长 30 天）。' : '已在本会话永久置顶消息（当前 WhatsApp 引擎暂不支持云端置顶）。');
      } else {
        toast(answer.status === 200 ? '已置顶消息（已同步到 WhatsApp）。' : '已在本会话置顶消息（当前 WhatsApp 引擎暂不支持云端置顶）。');
      }
    });
  }
  function openwaOpenForwardModal(c, input) {
    const msgs = (Array.isArray(input) ? input : [input])
      .filter(x => x && x.wa && !x.revoked && !openwaIsLegacyMsg(c, x))
      .sort((a, b) => (a.at || 0) - (b.at || 0));
    if (!c || !msgs.length) return toast('请选择可转发的消息。');
    if (account(c.account)?.state !== 'online') return toast('号码尚未连接，暂时无法转发消息。');
    const peers = myCustomers()
      .filter(x => x.account === c.account && (x.waChat || fidPhoneDigits(x.phone).length >= 7))
      .sort((a, b) => Number(b.id === c.id) - Number(a.id === c.id) || (b.lastAt || 0) - (a.lastAt || 0));
    if (!peers.length) return toast('当前号码下没有可转发的会话。');
    const preview = msgs.length === 1
      ? `<span>转发内容：</span>${esc(openwaSnippet(c, msgs[0]))}`
      : `<span>已选 ${msgs.length} 条消息（按时间顺序逐条转发）：</span>${esc(openwaSnippet(c, msgs[0]))} 等 ${msgs.length} 条`;
    const rowsHTML = peers.map(p => {
      const targetChat = p.waChat || (fidPhoneDigits(p.phone) + '@c.us');
      const searchKey = `${p.name || ''} ${p.phone || ''}`.toLowerCase();
      return `<label class="wa-fwd-row" data-fwd-search="${esc(searchKey)}">
        <input type="checkbox" class="wa-list-check wa-fwd-check" name="targets" value="${esc(targetChat)}" data-cid="${esc(p.id)}">
        ${avatar(p, 'small')}
        <span class="wa-fwd-info"><strong>${esc(p.name)}${p.id === c.id ? ' <em>当前会话</em>' : ''}</strong><small>${esc(p.phone || targetChat)}</small></span>
      </label>`;
    }).join('');
    const body = `<form id="wa-fwd-form" class="wa-msg-modal-form" novalidate>
      <div class="modal-body wa-msg-modal-body">
        <div class="wa-msg-modal-preview">${preview}</div>
        <div class="wa-list-search-wrap"><input class="fid-input wa-list-search" id="wa-fwd-search" placeholder="搜索联系人姓名或号码" aria-label="搜索转发目标"></div>
        <div class="wa-fwd-list" id="wa-fwd-list">${rowsHTML}</div>
        <div class="wa-fwd-hint" id="wa-fwd-hint">选择要转发的会话（单次最多 5 个）</div>
      </div>
      <div class="modal-footer wa-msg-modal-foot">
        <span class="wa-fwd-count" id="wa-fwd-count">已选 0/5</span>
        <div class="wa-list-footer-actions">
          <button type="button" class="wa-list-cancel" data-action="close">取消</button>
          <button type="submit" class="wa-list-done" id="wa-fwd-submit" disabled>${icon('Forward')}<span>转发</span></button>
        </div>
      </div>
    </form>`;
    fidDialog(msgs.length > 1 ? `转发 ${msgs.length} 条消息` : '转发消息', body);
    const dlg = $('#dialog');
    dlg.classList.remove('wa-list-dialog');
    dlg.classList.add('wa-msg-dialog');
    paintIcons(dlg);
    const form = $('#wa-fwd-form');
    const search = $('#wa-fwd-search');
    const countEl = $('#wa-fwd-count');
    const submitBtn = $('#wa-fwd-submit');
    const syncFwd = () => {
      const checks = [...form.querySelectorAll('.wa-fwd-check')];
      const picked = checks.filter(box => box.checked);
      if (countEl) countEl.textContent = `已选 ${picked.length}/5`;
      if (submitBtn) submitBtn.disabled = picked.length === 0;
      for (const box of checks) box.disabled = !box.checked && picked.length >= 5;
    };
    search?.addEventListener('input', () => {
      const q = search.value.trim().toLowerCase();
      for (const row of form.querySelectorAll('.wa-fwd-row')) row.hidden = Boolean(q && !row.dataset.fwdSearch.includes(q));
    });
    form?.addEventListener('change', syncFwd);
    form?.addEventListener('submit', async e => {
      e.preventDefault();
      e.stopPropagation();
      const pickedBoxes = [...form.querySelectorAll('.wa-fwd-check:checked')];
      const targets = pickedBoxes.map(box => box.value);
      const targetCids = pickedBoxes.map(box => box.dataset.cid).filter(Boolean);
      if (!targets.length || targets.length > 5) return;
      const jumpTarget = customer(targetCids[targetCids.length - 1]);
      // Align with WhatsApp Web: close the modal & exit multi-select immediately and jump into the target chat.
      openwaExitMsgSelect(false);
      close();
      if (jumpTarget) {
        if (ui.account !== 'all' && ui.account !== jumpTarget.account) ui.account = jumpTarget.account;
        Object.assign(ui, { customer: jumpTarget.id, query: '', conversationFilter: 'all', mobileChat: true });
        fid.waTab = 'chat';
        fid.chatOpen = true;
        jumpTarget.unread = 0;
      }
      render();
      requestAnimationFrame(openwaShowEnd);
      toast(msgs.length > 1 ? `正在转发 ${msgs.length} 条消息…` : '正在转发消息…');
      const answer = await openwaCall('POST', 'forward', { account: c.account, fromChat: c.waChat, toChats: targets, ids: msgs.map(x => x.wa) });
      if (answer.status !== 200) return toast(openwaProblem(answer));
      const okCount = Array.isArray(answer.body?.results) ? answer.body.results.filter(r => r.ok).length : targets.length;
      if (selectedCustomer() === jumpTarget) requestAnimationFrame(openwaShowEnd);
      toast(msgs.length > 1
        ? `已将 ${msgs.length} 条消息转发给${targets.length === 1 && jumpTarget ? `「${jumpTarget.name}」` : ` ${okCount} 个会话`}。`
        : (targets.length === 1 && jumpTarget ? `已转发给「${jumpTarget.name}」。` : `已成功转发 ${okCount}/${targets.length} 个会话。`));
    });
    search?.focus();
  }
  function openwaOpenEditModal(c, m) {
    if (!c || !openwaCanEdit(m)) return toast('仅支持编辑 15 分钟内自己发出的文字消息。');
    if (account(c.account)?.state !== 'online') return toast('号码尚未连接，暂时无法编辑消息。');
    const body = `<form id="wa-edit-form" class="wa-msg-modal-form" novalidate>
      <div class="modal-body wa-msg-modal-body">
        <p class="wa-msg-modal-sub">发送后 15 分钟内可修改文字内容，对方将看到「已编辑」标记。</p>
        <textarea class="fid-input wa-edit-textarea" id="wa-edit-text" rows="4" maxlength="4096" aria-label="编辑消息内容">${esc(m.text || '')}</textarea>
        <div id="wa-edit-err" class="wa-list-creator-err" role="alert"></div>
      </div>
      <div class="modal-footer wa-msg-modal-foot">
        <button type="button" class="wa-list-cancel" data-action="close">取消</button>
        <button type="submit" class="wa-list-done" id="wa-edit-submit">保存修改</button>
      </div>
    </form>`;
    fidDialog('编辑消息', body);
    const dlg = $('#dialog');
    dlg.classList.remove('wa-list-dialog');
    dlg.classList.add('wa-msg-dialog');
    const form = $('#wa-edit-form'), ta = $('#wa-edit-text'), err = $('#wa-edit-err'), btn = $('#wa-edit-submit');
    ta?.focus();
    try { ta?.setSelectionRange(ta.value.length, ta.value.length); } catch {}
    form?.addEventListener('submit', async e => {
      e.preventDefault();
      e.stopPropagation();
      const next = String(ta?.value || '').trim();
      if (!next) { if (err) err.textContent = '消息内容不能为空。'; ta?.focus(); return; }
      if (next === String(m.text || '').trim()) return close();
      if (err) err.textContent = '';
      if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
      const answer = await openwaCall('POST', 'message/edit', { account: c.account, chat: c.waChat, id: m.wa, text: next });
      if (answer.status !== 200) {
        if (btn) { btn.disabled = false; btn.textContent = '保存修改'; }
        if (err) err.textContent = openwaProblem(answer);
        return;
      }
      Object.assign(m, { text: next, edited: true, translated: '' });
      delete m.translatedTo;
      if ((data.messages[c.id] || []).at(-1) === m) openwaRefreshCustomerLast(c);
      persist();
      close();
      openwaRefresh();
      aiTranslateInbound(c, m);
      toast('消息已编辑。');
    });
  }
  async function openwaDeleteMessage(c, m, forEveryone) {
    if (!c || !m) return;
    const isLegacy = openwaIsLegacyMsg(c, m);
    if (forEveryone && (!m.wa || m.side !== 'out' || m.revoked || isLegacy)) return toast('仅可为所有人撤回自己发出的消息。');
    if (!isLegacy && m.wa && c.waChat && account(c.account)?.state === 'online') {
      const answer = await openwaCall('POST', 'message/delete', { account: c.account, chat: c.waChat, id: m.wa, forEveryone: Boolean(forEveryone) });
      if (answer.status !== 200) {
        if (forEveryone || (answer.status !== 404 && answer.status !== 501)) return toast(openwaProblem(answer));
      }
    } else if (forEveryone) {
      return toast('号码尚未连接，暂时无法为所有人撤回消息。');
    }
    if (forEveryone) {
      Object.assign(m, { text: '你撤回了这条消息', revoked: true, translated: '', type: 'text' });
      for (const field of ['file', 'media', 'transcript', 'translatedTo', 'reactions', 'starred', 'pinnedAt', 'pinUntil', 'pinSynced', 'pinPermanent', 'quoted', 'forwarded']) delete m[field];
      if ((data.messages[c.id] || []).at(-1) === m) openwaRefreshCustomerLast(c);
      persist();
      close();
      openwaRefresh();
      return toast('已为所有人撤回消息。');
    }
    data.messages[c.id] = (data.messages[c.id] || []).filter(x => x !== m);
    if (openwaReplyMap.get(c.id)?.localId === m.id) openwaReplyMap.delete(c.id);
    openwaRefreshCustomerLast(c);
    persist();
    close();
    openwaRefresh();
    toast('已为你删除此消息。');
  }
  function openwaOpenDeleteModal(c, m) {
    if (!c || !m) return;
    const canRevoke = m.side === 'out' && Boolean(m.wa) && !m.revoked && !openwaIsLegacyMsg(c, m) && !['sending', 'failed', 'unknown'].includes(m.status);
    const body = `<div class="modal-body wa-msg-modal-body">
      <p class="wa-msg-modal-sub">${canRevoke ? '你可以为所有人撤回此消息，或仅在自己这边删除。' : '此消息将从你的 SCRM 会话与你的 WhatsApp 中移除，对方仍可看到。'}</p>
      <div class="wa-del-actions">
        ${canRevoke ? '<button type="button" class="wa-del-btn is-danger" data-wa-del-mode="everyone">为所有人删除（撤回）</button>' : ''}
        <button type="button" class="wa-del-btn${canRevoke ? '' : ' is-danger'}" data-wa-del-mode="me">为我删除</button>
        <button type="button" class="wa-del-btn is-cancel" data-action="close">取消</button>
      </div>
    </div>`;
    fidDialog('删除消息？', body);
    const dlg = $('#dialog');
    dlg.classList.remove('wa-list-dialog');
    dlg.classList.add('wa-msg-dialog');
    for (const btn of dlg.querySelectorAll('[data-wa-del-mode]')) {
      btn.addEventListener('click', async () => {
        const mode = btn.dataset.waDelMode;
        for (const b of dlg.querySelectorAll('[data-wa-del-mode]')) b.disabled = true;
        await openwaDeleteMessage(c, m, mode === 'everyone');
      });
    }
  }
  function openwaShowStarred(customerId) {
    const c = customer(customerId) || selectedCustomer();
    if (!c) return toast('请先选择会话。');
    const items = (data.messages[c.id] || []).filter(m => m.starred && !m.revoked).slice().reverse();
    const rows = items.length ? items.map(m => `<div class="wa-starred-row" data-star-msg="${esc(m.id)}">
      <button type="button" class="wa-starred-main" data-wa-star-jump="${esc(m.id)}">
        <div class="wa-starred-meta"><strong>${esc(m.side === 'out' ? '你' : (openwaIsGroup(c) ? (openwaSenderLabel(m) || c.name) : c.name))}</strong><span>${esc(openwaDayLabel(m))} ${esc(openwaTimeLabel(m))}</span></div>
        <div class="wa-starred-text">${esc(openwaSnippet(c, m))}</div>
      </button>
      <button type="button" class="icon-button wa-starred-rm" data-wa-star-rm="${esc(m.id)}" aria-label="取消星标" title="取消星标">${icon('Star')}</button>
    </div>`).join('') : '<div class="wa-starred-empty">此会话暂无星标消息。右键点击消息气泡可快速「添加星标」。</div>';
    fidDialog(`星标消息 · ${c.name}`, `<div class="modal-body wa-msg-modal-body"><div class="wa-starred-list">${rows}</div></div>`, fidButton('关闭', 'close'));
    const dlg = $('#dialog');
    dlg.classList.remove('wa-list-dialog');
    dlg.classList.add('wa-msg-dialog');
    paintIcons(dlg);
    dlg.querySelectorAll('[data-wa-star-jump]').forEach(btn => {
      btn.addEventListener('click', () => {
        const mid = btn.dataset.waStarJump;
        close();
        openwaJumpToMessage(mid);
      });
    });
    dlg.querySelectorAll('[data-wa-star-rm]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const m = (data.messages[c.id] || []).find(x => x.id === btn.dataset.waStarRm);
        if (!m) return;
        await openwaStarMessage(c, m, false);
        if ($('#dialog').open) openwaShowStarred(c.id);
      });
    });
  }
  const openwaGroupInfoCache = new Map();
  function openwaGroupMemberMap(c) {
    const byPhone = new Map();
    const byAuthor = new Map();
    const a = account(c.account);
    const selfDigits = fidPhoneDigits(a?.number || '');
    for (const x of myCustomers()) {
      if (!x || x.account !== c.account || openwaIsGroup(x)) continue;
      const d = fidPhoneDigits(x.phone || '');
      if (d.length >= 7 && x.name && !byPhone.has(d)) byPhone.set(d, { name: x.name, crm: true, id: x.id });
    }
    for (const m of (data.messages[c.id] || [])) {
      if (!m || m.side !== 'in') continue;
      const nm = String(m.senderName || '').trim();
      if (!nm) continue;
      const d = fidPhoneDigits(m.senderPhone || '');
      if (d.length >= 7 && !byPhone.has(d)) byPhone.set(d, { name: nm, crm: false });
      if (m.author) byAuthor.set(String(m.author), nm);
    }
    return { selfDigits, selfName: a?.name || '当前号码', byPhone, byAuthor };
  }
  const openwaGroupInfoPending = new Map();
  async function openwaFetchGroupInfo(c, { refresh = false, silent = false } = {}) {
    if (!c || !openwaIsGroup(c) || !c.account || !c.waChat) return null;
    const cacheKey = `${c.account}:${c.waChat}`;
    const cached = openwaGroupInfoCache.get(cacheKey);
    const freshEnough = !refresh && cached?.data && (Date.now() - cached.at < 5 * 60 * 1000);
    if (freshEnough) return cached.data;
    if (!refresh && openwaGroupInfoPending.has(cacheKey)) return openwaGroupInfoPending.get(cacheKey);
    const a = account(c.account);
    if (a?.state !== 'online') return cached?.data || null;
    const qs = `group?account=${encodeURIComponent(c.account)}&chat=${encodeURIComponent(c.waChat)}${refresh ? '&refresh=1' : ''}`;
    const promise = openwaCall('GET', qs).then(answer => {
      openwaGroupInfoPending.delete(cacheKey);
      if (answer.status !== 200 || !answer.body?.ok) return cached?.data || null;
      const info = answer.body;
      openwaGroupInfoCache.set(cacheKey, { at: Date.now(), data: info });
      if (info.name) {
        c.waName = info.name;
        if (!c.nameManual && c.name !== info.name) {
          c.name = info.name;
          c.initials = initial(info.name);
          persist();
        }
      }
      if (openwaMentionState.open && openwaMentionState.customerId === c.id) openwaMentionRender();
      if (silent && ui.view === 'inbox' && ui.customer === c.id && fid.chatOpen) openwaRefresh();
      return info;
    }).catch(() => {
      openwaGroupInfoPending.delete(cacheKey);
      return cached?.data || null;
    });
    openwaGroupInfoPending.set(cacheKey, promise);
    return promise;
  }

  // ---- WhatsApp Group "@" Mention Picker ----
  // Typing "@" in any group chat composer opens a WhatsApp-Web-aligned mention popup above the input bar.
  // Supports "@所有人" (all group participants) + individual members (with avatars, names, roles, and instant filter),
  // full keyboard navigation (↑↓, Enter/Tab/Ctrl+Enter, Esc), and PII-safe token resolution on the server.
  const openwaMentionState = { open: false, customerId: '', query: '', start: 0, end: 0, idx: 0, items: [] };
  const openwaMentionDraft = new Map(); // customerId -> Map<displayLabel, { id, display, all? }>

  function openwaMentionEnsureEl() {
    let el = document.getElementById('wa-mention-pop');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'wa-mention-pop';
    el.className = 'wa-mention-pop';
    el.hidden = true;
    el.setAttribute('role', 'listbox');
    el.setAttribute('aria-label', '提及群成员');
    document.body.appendChild(el);
    el.addEventListener('mousedown', ev => {
      const row = ev.target.closest('[data-wa-mention-idx]');
      if (!row) return;
      ev.preventDefault();
      openwaMentionPick(Number(row.dataset.waMentionIdx));
    });
    return el;
  }

  function openwaMentionClose() {
    openwaMentionState.open = false;
    openwaMentionState.items = [];
    const el = document.getElementById('wa-mention-pop');
    if (el) el.hidden = true;
  }

  function openwaGroupMentionMembers(c) {
    if (!c || !openwaIsGroup(c)) return { members: [], loading: false };
    const cacheKey = `${c.account}:${c.waChat}`;
    const cached = openwaGroupInfoCache.get(cacheKey)?.data || null;
    const loading = openwaGroupInfoPending.has(cacheKey);
    const localMap = openwaGroupMemberMap(c);
    const out = [];
    const seen = new Set();
    const pushMember = m => {
      const key = m.id || m.num || m.displayName;
      if (!key || seen.has(key)) return;
      seen.add(key);
      out.push(m);
    };
    if (cached?.participants?.length) {
      for (const p of cached.participants) {
        const isMaskedNum = String(p.number || '').includes('*');
        const num = isMaskedNum ? '' : fidPhoneDigits(p.number || '');
        const tail4 = fidPhoneDigits(p.number || '').slice(-4);
        const isSelf = Boolean(p.isSelf || (localMap.selfDigits && num && num === localMap.selfDigits));
        if (isSelf) continue;
        const crmHit = num ? localMap.byPhone.get(num) : null;
        const authorHit = p.id ? localMap.byAuthor.get(p.id) : '';
        const phoneStr = p.number
          ? (String(p.number).startsWith('+') || isMaskedNum ? String(p.number) : '+' + p.number)
          : '';
        const displayName = String(p.name || crmHit?.name || authorHit || phoneStr || (p.id ? String(p.id).split('@')[0] : '群成员')).trim();
        pushMember({
          id: p.id || (num ? `${num}@c.us` : ''),
          num,
          tail4,
          phoneStr,
          displayName,
          role: p.role || 'member',
        });
      }
    } else {
      // Fallback before /api/wa/group resolves: derive active group speakers from message history.
      for (const m of (data.messages[c.id] || [])) {
        if (!m || m.side !== 'in') continue;
        const isMaskedNum = String(m.senderPhone || '').includes('*');
        const num = isMaskedNum ? '' : fidPhoneDigits(m.senderPhone || '');
        const tail4 = fidPhoneDigits(m.senderPhone || '').slice(-4);
        const id = String(m.author || '').trim() || (num ? num + '@c.us' : '');
        const phoneStr = m.senderPhone ? (String(m.senderPhone).startsWith('+') || isMaskedNum ? String(m.senderPhone) : '+' + m.senderPhone) : '';
        const displayName = String(m.senderName || phoneStr || (id ? id.split('@')[0] : '')).trim();
        if (!id || !displayName) continue;
        pushMember({ id, num, tail4, phoneStr, displayName, role: 'member' });
      }
    }
    return { members: out, loading };
  }

  function openwaMentionRender() {
    const box = $('#composer-text');
    const c = selectedCustomer();
    if (!box || !c || !openwaIsGroup(c) || ui.view !== 'inbox') { openwaMentionClose(); return; }
    const val = box.value;
    const caret = typeof box.selectionStart === 'number' ? box.selectionStart : val.length;
    const before = val.slice(0, caret);
    const match = /(^|[\s\u3000(\[（【])@([^\s@\n]{0,40})$/.exec(before);
    if (!match) { openwaMentionClose(); return; }
    const query = match[2] || '';
    const start = caret - query.length - 1;
    const cacheKey = `${c.account}:${c.waChat}`;
    if (!openwaGroupInfoCache.has(cacheKey) && c.waChat && account(c.account)?.state === 'online') {
      openwaFetchGroupInfo(c, { silent: false });
    }
    const { members, loading } = openwaGroupMentionMembers(c);
    const q = query.trim().toLowerCase();
    const qd = q.replace(/\D/g, '');
    const items = [];
    if (!q || '所有人'.includes(q) || 'all'.startsWith(q) || 'everyone'.startsWith(q)) {
      items.push({ all: true, id: '__all__', displayName: '所有人', sub: '提及此聊天中的所有成员' });
    }
    for (const m of members) {
      if (q) {
        const ok = m.displayName.toLowerCase().includes(q)
          || m.phoneStr.toLowerCase().includes(q)
          || (qd.length >= 2 && (m.num ? m.num.includes(qd) : (m.tail4 && m.tail4.includes(qd))));
        if (!ok) continue;
      }
      items.push(m);
      if (items.length >= 30) break;
    }
    const menu = openwaMentionEnsureEl();
    openwaMentionState.open = true;
    openwaMentionState.customerId = c.id;
    openwaMentionState.query = query;
    openwaMentionState.start = start;
    openwaMentionState.end = caret;
    openwaMentionState.items = items;
    if (openwaMentionState.idx >= items.length) openwaMentionState.idx = 0;

    const tones = ['jade', 'blue', 'purple', 'peach', 'gold', 'slate'];
    const rowsHtml = items.length ? items.map((it, idx) => {
      const act = idx === openwaMentionState.idx;
      if (it.all) {
        return `<button type="button" class="wa-mention-row is-all${act ? ' is-active' : ''}" data-wa-mention-idx="${idx}" role="option" aria-selected="${act}">
          <span class="wa-mention-all-av" aria-hidden="true">${icon('UsersRound')}</span>
          <span class="wa-mention-main">
            <strong class="wa-mention-name">所有人</strong>
            <small class="wa-mention-sub">提及此聊天中的所有成员${members.length ? `（${members.length} 人）` : ''}</small>
          </span>
        </button>`;
      }
      let h = 0;
      const k = it.num || it.id || it.displayName;
      for (let i = 0; i < k.length; i += 1) h = (h * 31 + k.charCodeAt(i)) >>> 0;
      const memberChat = (it.id && String(it.id).startsWith('wac_'))
        ? it.id
        : openwaSenderChatId({ author: it.id, senderPhone: it.num });
      const av = avatar({
        name: it.displayName,
        color: tones[h % tones.length],
        ...(c.account && memberChat ? { account: c.account, waChat: memberChat } : {}),
      }, 'small');
      const roleTag = it.role === 'owner' ? '<span class="wa-mention-role is-owner">群主</span>'
        : it.role === 'admin' ? '<span class="wa-mention-role is-admin">管理员</span>' : '';
      const subText = it.phoneStr && it.phoneStr !== it.displayName ? it.phoneStr : '';
      return `<button type="button" class="wa-mention-row${act ? ' is-active' : ''}" data-wa-mention-idx="${idx}" role="option" aria-selected="${act}">
        ${av}
        <span class="wa-mention-main">
          <span class="wa-mention-name-row"><strong class="wa-mention-name">${esc(it.displayName)}</strong>${roleTag}</span>
          ${subText ? `<small class="wa-mention-sub">${esc(subText)}</small>` : ''}
        </span>
      </button>`;
    }).join('') : `<div class="wa-mention-empty">${loading ? '正在加载群成员…' : '没有匹配的群成员'}</div>`;

    menu.innerHTML = `<div class="wa-mention-hd"><span>提及群成员</span><small>↑↓选择 · Enter填入 · Esc关闭</small></div><div class="wa-mention-list">${rowsHtml}</div>`;
    paintIcons(menu);
    const comp = box.closest('.composer') || box;
    const compR = comp.getBoundingClientRect();
    const boxR = box.getBoundingClientRect();
    const w = Math.min(340, Math.max(272, Math.min(boxR.width, window.innerWidth - 24)));
    menu.style.width = `${Math.round(w)}px`;
    menu.style.left = `${Math.max(12, Math.min(window.innerWidth - w - 12, Math.round(boxR.left)))}px`;
    menu.style.bottom = `${Math.max(12, Math.round(window.innerHeight - compR.top + 8))}px`;
    menu.hidden = false;
  }

  function openwaMentionHighlight() {
    const menu = document.getElementById('wa-mention-pop');
    if (!menu) return;
    const rows = [...menu.querySelectorAll('[data-wa-mention-idx]')];
    rows.forEach((r, i) => {
      const act = i === openwaMentionState.idx;
      r.classList.toggle('is-active', act);
      r.setAttribute('aria-selected', String(act));
      if (act) r.scrollIntoView({ block: 'nearest' });
    });
  }

  function openwaMentionPick(idx) {
    const item = openwaMentionState.items[idx];
    const box = $('#composer-text');
    const c = selectedCustomer();
    const { start, end } = openwaMentionState;
    openwaMentionClose();
    if (!item || !box || !c) return;
    const label = item.all ? '所有人' : item.displayName;
    const insert = `@${label} `;
    const val = box.value;
    const nextVal = val.slice(0, start) + insert + val.slice(end);
    let bag = openwaMentionDraft.get(c.id);
    if (!bag) { bag = new Map(); openwaMentionDraft.set(c.id, bag); }
    bag.set(label, { id: item.id, display: label, all: Boolean(item.all) });
    box.value = nextVal;
    const nextPos = start + insert.length;
    box.dispatchEvent(new Event('input', { bubbles: true }));
    box.focus({ preventScroll: true });
    try { box.setSelectionRange(nextPos, nextPos); } catch {}
  }

  function openwaCollectOutgoingMentions(c, text) {
    if (!c || !openwaIsGroup(c) || !String(text || '').includes('@')) return { mentions: [], mentionNames: [] };
    const bag = openwaMentionDraft.get(c.id);
    const mentions = [];
    const seen = new Set();
    const mentionNames = [];
    const addEntry = (id, display, all = false) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      mentions.push({ id, display, ...(all ? { all: true } : {}) });
    };
    const expandAll = () => {
      const { members } = openwaGroupMentionMembers(c);
      for (const m of members) addEntry(m.id, '所有人', true);
    };
    if (/(^|[\s\u3000])@(所有人|everyone)(?=$|[\s\u3000,，.。!！?？])/i.test(text)) {
      expandAll();
      mentionNames.push('所有人');
    }
    if (bag && bag.size) {
      for (const [display, entry] of bag.entries()) {
        if (!text.includes('@' + display)) continue;
        if (entry.all) {
          expandAll();
          if (!mentionNames.includes('所有人')) mentionNames.push('所有人');
        } else {
          addEntry(entry.id, display, false);
          if (!mentionNames.includes(display)) mentionNames.push(display);
        }
      }
    }
    return { mentions, mentionNames };
  }

  function openwaMentionsMatchEcho(m, echoText) {
    if (!m || !Array.isArray(m.mentionNames) || !m.mentionNames.length) return false;
    const norm = s => String(s || '').trim().replace(/@[^\s@\u3000]+/g, '@_');
    return norm(m.text) === norm(echoText);
  }

  document.addEventListener('input', event => {
    if (event.target?.id === 'composer-text') openwaMentionRender();
  });
  document.addEventListener('click', event => {
    if (event.target?.id === 'composer-text') { openwaMentionRender(); return; }
    if (openwaMentionState.open && !event.target?.closest?.('#wa-mention-pop, [data-action="waInsertMention"]')) {
      openwaMentionClose();
    }
  });
  document.addEventListener('focusout', event => {
    if (event.target?.id === 'composer-text' && openwaMentionState.open) {
      setTimeout(openwaMentionClose, 120);
    }
  });
  document.addEventListener('keydown', event => {
    if (!openwaMentionState.open || event.target?.id !== 'composer-text') return;
    const len = openwaMentionState.items.length;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      openwaMentionClose();
      return;
    }
    if (!len) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopImmediatePropagation();
      openwaMentionState.idx = (openwaMentionState.idx + 1) % len;
      openwaMentionHighlight();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopImmediatePropagation();
      openwaMentionState.idx = (openwaMentionState.idx - 1 + len) % len;
      openwaMentionHighlight();
    } else if ((event.key === 'Enter' || event.key === 'Tab') && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (typeof aiLoneReset === 'function') aiLoneReset();
      openwaMentionPick(openwaMentionState.idx);
    }
  }, true);
  function openwaOpenGroupInfo(customerId, { refresh = false } = {}) {
    const c = customer(customerId) || selectedCustomer();
    if (!c || !openwaIsGroup(c)) return;
    if (!c.waChat) return toast('该群聊暂无有效的 WhatsApp 群 ID。');
    const a = account(c.account);
    const cacheKey = `${c.account}:${c.waChat}`;
    const cached = openwaGroupInfoCache.get(cacheKey);
    const showDrawer = (stateObj) => {
      const info = stateObj.info || null;
      const loading = Boolean(stateObj.loading);
      const errMsg = stateObj.error || '';
      const query = String(stateObj.query || '');
      const showAll = Boolean(stateObj.showAll);
      const localMap = openwaGroupMemberMap(c);
      const allMembers = (info?.participants || []).map(p => {
        const num = fidPhoneDigits(p.number || '');
        const isSelf = Boolean(localMap.selfDigits && num && num === localMap.selfDigits);
        const crmHit = num ? localMap.byPhone.get(num) : null;
        const authorHit = p.id ? localMap.byAuthor.get(p.id) : '';
        const displayName = isSelf
          ? localMap.selfName
          : (p.name || crmHit?.name || authorHit || (num ? '+' + num : (p.id ? String(p.id).split('@')[0] : '群成员')));
        const phoneStr = num ? '+' + num : '';
        return { ...p, num, isSelf, isCrm: Boolean(crmHit?.crm && !isSelf), displayName, phoneStr };
      });
      const q = query.trim().toLowerCase();
      const qd = q.replace(/\D/g, '');
      const filtered = q
        ? allMembers.filter(m => m.displayName.toLowerCase().includes(q) || m.phoneStr.toLowerCase().includes(q) || (qd.length >= 3 && m.num.includes(qd)))
        : allMembers;
      const LIMIT = 80;
      const shown = (q || showAll) ? filtered : filtered.slice(0, LIMIT);
      const remaining = filtered.length - shown.length;
      const adminCount = allMembers.filter(m => m.role === 'owner' || m.role === 'admin').length;
      const createdLabel = info?.createdAt ? `${openwaDayOf(info.createdAt)} 创建` : '';
      const flagsHTML = info ? [
        `<span class="wa-grp-pill">${icon('UsersRound')}${info.participantCount || allMembers.length} 位成员</span>`,
        adminCount ? `<span class="wa-grp-pill">${icon('ShieldCheck')}${adminCount} 位管理员</span>` : '',
        info.announce ? '<span class="wa-grp-pill is-warn">仅管理员可发言</span>' : '',
        info.readOnly ? '<span class="wa-grp-pill is-warn">只读群</span>' : '',
        createdLabel ? `<span class="wa-grp-pill is-muted">${esc(createdLabel)}</span>` : '',
      ].filter(Boolean).join('') : '';
      const descHTML = info?.description
        ? `<section class="wa-grp-sec"><h3>群简介 / 群公告</h3><p class="wa-grp-desc">${esc(info.description)}</p></section>`
        : '';
      const memberRows = shown.map(m => {
        const tones = ['jade', 'blue', 'purple', 'peach', 'gold', 'slate'];
        let h = 0;
        const key = m.num || m.id || m.displayName;
        for (let i = 0; i < key.length; i += 1) h = (h * 31 + key.charCodeAt(i)) >>> 0;
        const roleTag = m.role === 'owner' ? '<span class="wa-grp-role is-owner">群主</span>'
          : m.role === 'admin' ? '<span class="wa-grp-role is-admin">管理员</span>' : '';
        const selfTag = m.isSelf ? '<span class="wa-grp-role is-self">我</span>' : (m.isCrm ? '<span class="wa-grp-role is-crm">私聊客户</span>' : '');
        const sub = m.phoneStr && m.displayName !== m.phoneStr ? `<small>${esc(m.phoneStr)}</small>` : '';
        const copyBtn = m.phoneStr
          ? `<button type="button" class="icon-button wa-grp-copy" data-wa-copy-phone="${esc(m.phoneStr)}" title="复制号码 ${esc(m.phoneStr)}" aria-label="复制号码 ${esc(m.phoneStr)}">${icon('Copy')}</button>`
          : '';
        const memberChat = openwaSenderChatId({ author: m.id, senderPhone: m.num });
        const memberAvatar = avatar({
          name: m.displayName,
          color: tones[h % tones.length],
          ...(c?.account && memberChat ? { account: c.account, waChat: memberChat } : {}),
        }, 'small');
        return `<li class="wa-grp-member-row">
          ${memberAvatar}
          <div class="wa-grp-member-main">
            <div class="wa-grp-member-name"><strong>${esc(m.displayName)}</strong>${roleTag}${selfTag}</div>
            ${sub}
          </div>
          ${copyBtn}
        </li>`;
      }).join('');
      const bodyContent = loading && !info
        ? '<div class="wa-grp-state">正在读取群成员与群简介…</div>'
        : errMsg && !info
          ? `<div class="wa-grp-state is-error"><p>${esc(errMsg)}</p><button type="button" class="fid-btn slim blue" data-wa-group-refresh="1">${icon('RefreshCw')}重试</button></div>`
          : `${errMsg ? `<div class="wa-grp-inline-err">${esc(errMsg)}</div>` : ''}
            ${descHTML}
            <section class="wa-grp-sec">
              <div class="wa-grp-sec-head">
                <h3>群成员（${info?.participantCount || allMembers.length}）</h3>
                <button type="button" class="fid-btn slim" data-wa-group-refresh="1" ${loading ? 'disabled' : ''}>${icon('RefreshCw')}${loading ? '刷新中…' : '刷新'}</button>
              </div>
              <div class="wa-grp-search-wrap">${icon('Search')}<input type="search" id="wa-group-member-search" class="fid-input" value="${esc(query)}" placeholder="搜索成员名称或手机号…" aria-label="搜索群成员"></div>
              ${shown.length ? `<ul class="wa-grp-members">${memberRows}</ul>` : `<div class="wa-grp-state">${q ? '没有匹配的群成员' : '暂无可展示的群成员'}</div>`}
              ${remaining > 0 ? `<button type="button" class="fid-btn slim wa-grp-more" data-wa-group-more="1">展开剩余 ${remaining} 位成员</button>` : ''}
            </section>`;
      const html = `<div class="wa-group-info-drawer" data-wa-group-drawer="${esc(c.id)}">
        <div class="wa-grp-hero">
          ${avatar(c, 'large')}
          <div class="wa-grp-hero-copy">
            <h3>${esc(info?.name || c.name)}</h3>
            <p>${esc([a?.name, a?.number, 'WhatsApp 群聊'].filter(Boolean).join(' · '))}</p>
            ${flagsHTML ? `<div class="wa-grp-pills">${flagsHTML}</div>` : ''}
          </div>
        </div>
        <div class="wa-grp-body">${bodyContent}</div>
      </div>`;
      modal('群聊信息', html, '', { drawer: true });
      const dlg = $('#dialog');
      dlg.classList.add('wa-group-info-dialog');
      const searchEl = $('#wa-group-member-search');
      if (searchEl && stateObj.focusSearch) {
        searchEl.focus({ preventScroll: true });
        try { searchEl.setSelectionRange(searchEl.value.length, searchEl.value.length); } catch {}
      }
      searchEl?.addEventListener('input', () => {
        showDrawer({ ...stateObj, query: searchEl.value, focusSearch: true });
      });
      dlg.querySelector('[data-wa-group-more]')?.addEventListener('click', () => {
        showDrawer({ ...stateObj, showAll: true, focusSearch: false });
      });
      dlg.querySelector('[data-wa-group-refresh]')?.addEventListener('click', () => {
        openwaOpenGroupInfo(c.id, { refresh: true });
      });
      dlg.querySelectorAll('[data-wa-copy-phone]').forEach(btn => {
        btn.addEventListener('click', () => {
          const phone = btn.dataset.waCopyPhone || '';
          if (!phone) return;
          navigator.clipboard?.writeText(phone).then(() => toast(`已复制号码 ${phone}`), () => toast(phone));
        });
      });
    };

    if (a?.state !== 'online' && !cached?.data) {
      return showDrawer({ loading: false, error: '当前 WhatsApp 号码尚未连接，暂时无法读取群成员。' });
    }
    const freshEnough = !refresh && cached?.data && (Date.now() - cached.at < 5 * 60 * 1000);
    if (freshEnough) {
      showDrawer({ info: cached.data, loading: false });
      return;
    }
    showDrawer({ info: cached?.data || null, loading: true });
    const qs = `group?account=${encodeURIComponent(c.account)}&chat=${encodeURIComponent(c.waChat)}${refresh ? '&refresh=1' : ''}`;
    openwaCall('GET', qs).then(answer => {
      const activeDrawer = document.querySelector(`[data-wa-group-drawer="${c.id}"]`);
      if (answer.status !== 200 || !answer.body?.ok) {
        if (activeDrawer) showDrawer({ info: cached?.data || null, loading: false, error: openwaProblem(answer) });
        return;
      }
      const info = answer.body;
      openwaGroupInfoCache.set(cacheKey, { at: Date.now(), data: info });
      if (info.name) {
        c.waName = info.name;
        if (!c.nameManual && c.name !== info.name) {
          c.name = info.name;
          c.initials = initial(info.name);
          persist();
        }
      }
      const headBtn = document.querySelector(`.wa-head-group-info-btn[data-id="${c.id}"]`);
      if (headBtn && info.participantCount) {
        const existingB = headBtn.querySelector('b');
        if (existingB) existingB.textContent = String(info.participantCount);
        else headBtn.insertAdjacentHTML('beforeend', `<b>${info.participantCount}</b>`);
      }
      if (activeDrawer) showDrawer({ info, loading: false });
    });
  }
  function openwaToggleBlock(customerId) {
    const c = customer(customerId) || selectedCustomer();
    if (!c) return toast('请先选择会话。');
    if (openwaIsGroup(c)) return toast('群聊不支持拉黑联系人操作。');
    const digits = fidPhoneDigits(c.phone);
    const chatId = c.waChat || (digits.length >= 7 ? digits + '@c.us' : '');
    if (!chatId) return toast('这位客户没有可用的 WhatsApp 号码。');
    if (account(c.account)?.state !== 'online') return toast('号码尚未连接，暂时无法操作拉黑。');
    const nextBlock = !c.blocked;
    const title = nextBlock ? `拉黑「${c.name}」？` : `取消拉黑「${c.name}」？`;
    const desc = nextBlock
      ? '拉黑后，对方将无法再给你发消息或致电；你可以随时取消拉黑。'
      : '取消拉黑后，双方将恢复正常收发 WhatsApp 消息。';
    const body = `<div class="modal-body wa-msg-modal-body"><p class="wa-msg-modal-sub">${esc(desc)}</p></div>
      <div class="modal-footer wa-msg-modal-foot">
        <button type="button" class="wa-list-cancel" data-action="close">取消</button>
        <button type="button" class="${nextBlock ? 'wa-del-confirm' : 'wa-list-done'}" id="wa-block-confirm">${nextBlock ? '拉黑' : '取消拉黑'}</button>
      </div>`;
    fidDialog(title, body);
    const dlg = $('#dialog');
    dlg.classList.remove('wa-list-dialog');
    dlg.classList.add('wa-msg-dialog');
    const btn = $('#wa-block-confirm');
    btn?.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = '处理中…';
      const answer = await openwaCall('POST', 'contact/block', { account: c.account, chat: chatId, block: nextBlock });
      if (answer.status !== 200) {
        btn.disabled = false;
        btn.textContent = nextBlock ? '拉黑' : '取消拉黑';
        return toast(openwaProblem(answer));
      }
      if (nextBlock) c.blocked = true;
      else delete c.blocked;
      if (typeof addActivity === 'function') addActivity(c.id, nextBlock ? '已在 WhatsApp 拉黑联系人' : '已在 WhatsApp 取消拉黑联系人');
      persist();
      close();
      openwaRefresh();
      toast(nextBlock ? `已拉黑「${c.name}」。` : `已取消拉黑「${c.name}」。`);
    });
  }
  const openwaHexToGroupColor = (hex, fallbackIdx = 0) => {
    const palette = ['crimson', 'rose', 'peach', 'jade', 'blue', 'purple', 'indigo', 'brown'];
    if (!/^#[0-9a-f]{6}$/i.test(String(hex || ''))) return palette[fallbackIdx % palette.length];
    const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
    const refs = [
      ['crimson', 225, 29, 72], ['rose', 236, 72, 153], ['peach', 234, 88, 12], ['jade', 16, 185, 129],
      ['blue', 37, 99, 235], ['purple', 139, 92, 246], ['indigo', 99, 102, 241], ['brown', 180, 83, 9],
    ];
    let best = palette[0], minDist = Infinity;
    for (const [name, rr, gg, bb] of refs) {
      const dist = (r - rr) ** 2 + (g - gg) ** 2 + (b - bb) ** 2;
      if (dist < minDist) { minDist = dist; best = name; }
    }
    return best;
  };
  const OPENWA_MUTE_FOREVER_MS = 2145916800000;
  const OPENWA_LABEL_TTL_MS = 5 * 60 * 1000;
  const openwaLabelCache = new Map();
  const openwaLabelInflight = new Map();
  const openwaReadPending = new Map();
  const openwaLastWaUnread = new Map();
  function openwaChatId(c) {
    if (!c) return '';
    if (c.waChat) return c.waChat;
    if (openwaIsGroup(c)) return '';
    const d = fidPhoneDigits(c.phone);
    return d.length >= 7 ? d + '@c.us' : '';
  }
  function openwaCanSyncChat(c) {
    return Boolean(c && openwaChatId(c) && account(c.account)?.state === 'online');
  }
  function openwaMuteLabel(c) {
    if (!c?.muted) return '开启';
    const exp = Number(c.muteUntil) || 0;
    if (exp > Date.now() && exp < OPENWA_MUTE_FOREVER_MS - 86400000) {
      const d = new Date(exp);
      const pad = n => String(n).padStart(2, '0');
      return `静音至 ${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
    return '已静音';
  }
  async function openwaFetchLabelCatalog(accountId, { force = false } = {}) {
    if (!accountId || account(accountId)?.state !== 'online') return null;
    const hit = openwaLabelCache.get(accountId);
    if (!force && hit && Date.now() - hit.at < OPENWA_LABEL_TTL_MS) return hit;
    if (openwaLabelInflight.has(accountId)) return openwaLabelInflight.get(accountId);
    const task = (async () => {
      const answer = await openwaCall('GET', `labels?account=${encodeURIComponent(accountId)}&chats=0`);
      if (answer.status === 501) {
        const entry = { at: Date.now(), unsupported: true, labels: [], byKey: new Map(), byId: new Map() };
        openwaLabelCache.set(accountId, entry);
        return entry;
      }
      if (answer.status !== 200 || !Array.isArray(answer.body?.labels)) return hit || null;
      const labels = answer.body.labels.map(raw => {
        const name = String(raw?.name || '').trim().slice(0, 30);
        return { id: String(raw?.id || '').trim(), name, key: name.toLowerCase(), hexColor: String(raw?.hexColor || '') };
      }).filter(x => x.id && x.name);
      const byKey = new Map(labels.map(x => [x.key, x]));
      const byId = new Map(labels.map(x => [x.id, x]));
      const entry = { at: Date.now(), unsupported: false, labels, byKey, byId };
      openwaLabelCache.set(accountId, entry);
      return entry;
    })().finally(() => openwaLabelInflight.delete(accountId));
    openwaLabelInflight.set(accountId, task);
    return task;
  }
  function openwaHasCachedWaLabel(name, accountIds = null) {
    const key = String(name || '').trim().toLowerCase();
    if (!key) return false;
    const targets = accountIds && accountIds.length ? accountIds : [...openwaLabelCache.keys()];
    for (const accId of targets) {
      const entry = openwaLabelCache.get(accId);
      if (entry && !entry.unsupported && entry.byKey.has(key)) return true;
    }
    return false;
  }
  function openwaAnnotateDialogWaLabels(records = []) {
    const dlg = $('#dialog');
    if (!dlg?.open) return;
    const accIds = [...new Set((records.length ? records.map(c => c.account) : myAccounts().filter(a => a.state === 'online').map(a => a.id)).filter(Boolean))];
    if (!accIds.length) return;
    for (const row of dlg.querySelectorAll('.wa-list-row[data-wa-list-name]')) {
      const key = row.dataset.waListName || '';
      const has = openwaHasCachedWaLabel(key, accIds);
      const existing = row.querySelector('.wa-label-sync-badge');
      if (has && !existing) {
        const badge = document.createElement('em');
        badge.className = 'wa-label-sync-badge';
        badge.title = '已匹配 WhatsApp Business 标签，勾选/取消将同步到手机端';
        badge.textContent = 'WA';
        const labelEl = row.querySelector('.wa-list-label');
        if (labelEl) labelEl.append(badge);
      } else if (!has && existing) {
        existing.remove();
      }
    }
  }
  function openwaWarmLabelCatalogs(records = []) {
    const accIds = [...new Set((records.length ? records.map(c => c.account) : myAccounts().filter(a => a.state === 'online').map(a => a.id)).filter(id => id && account(id)?.state === 'online'))];
    if (!accIds.length) return;
    openwaAnnotateDialogWaLabels(records);
    Promise.all(accIds.map(id => openwaFetchLabelCatalog(id))).then(() => openwaAnnotateDialogWaLabels(records)).catch(() => {});
  }
  function openwaCustomerActiveLabelKeys(c) {
    const keys = new Set();
    for (const gid of (Array.isArray(c?.groups) ? c.groups : [])) {
      const g = (data.chatGroups || []).find(x => x.id === gid);
      if (g?.name) keys.add(g.name.trim().toLowerCase());
    }
    for (const tid of (Array.isArray(c?.tags) ? c.tags : [])) {
      const t = tag(tid);
      if (t?.name) keys.add(t.name.trim().toLowerCase());
    }
    return keys;
  }
  // Syncs added/removed group or tag assignments against existing WhatsApp Business labels (OpenWA 0.35.0
  // cannot create/edit/delete label definitions on whatsapp-web.js, so unmatched labels remain SCRM-local).
  async function openwaSyncChatLabels(changes, { silent = false, baseMessage = '' } = {}) {
    const list = (Array.isArray(changes) ? changes : []).filter(item => item?.c && ((item.added?.length || 0) + (item.removed?.length || 0) > 0));
    if (!list.length) return { synced: 0, unmatched: 0, failed: 0, unsupported: false };
    let synced = 0, unmatched = 0, failed = 0, unsupported = false;
    for (const item of list) {
      const c = item.c;
      if (!openwaCanSyncChat(c)) continue;
      const chatId = openwaChatId(c);
      const catalog = await openwaFetchLabelCatalog(c.account);
      if (!catalog) { failed += 1; continue; }
      if (catalog.unsupported) { unsupported = true; continue; }
      const activeKeys = openwaCustomerActiveLabelKeys(c);
      const resolveItem = entry => {
        const mappedId = entry?.waLabels?.[c.account];
        if (mappedId && catalog.byId.has(mappedId)) return catalog.byId.get(mappedId);
        const key = String(entry?.name || '').trim().toLowerCase();
        return key ? catalog.byKey.get(key) || null : null;
      };
      const seenOps = new Set();
      for (const entry of (item.added || [])) {
        const waLbl = resolveItem(entry);
        if (!waLbl) { unmatched += 1; continue; }
        const opKey = `add:${waLbl.id}`;
        if (seenOps.has(opKey)) continue;
        seenOps.add(opKey);
        const ans = await openwaCall('POST', 'labels/chat', { account: c.account, chat: chatId, labelId: waLbl.id, add: true });
        if (ans.status === 200 && ans.body?.synced) synced += 1;
        else if (ans.status === 501) unsupported = true;
        else failed += 1;
      }
      for (const entry of (item.removed || [])) {
        const key = String(entry?.name || '').trim().toLowerCase();
        if (key && activeKeys.has(key)) continue;
        const waLbl = resolveItem(entry);
        if (!waLbl) continue;
        const opKey = `del:${waLbl.id}`;
        if (seenOps.has(opKey)) continue;
        seenOps.add(opKey);
        const ans = await openwaCall('POST', 'labels/chat', { account: c.account, chat: chatId, labelId: waLbl.id, add: false });
        if (ans.status === 200 && ans.body?.synced) synced += 1;
        else if (ans.status === 501) unsupported = true;
        else failed += 1;
      }
    }
    if (!silent) {
      const prefix = baseMessage ? baseMessage.replace(/[。.]$/, '') : '标签已更新';
      if (synced > 0 && failed === 0) {
        const extra = unmatched > 0 ? `；另有 ${unmatched} 项未在手机端建同名标签，仅存站内` : '';
        toast(`${prefix}（已同步 ${synced} 项到 WhatsApp${extra}）。`);
      } else if (synced > 0 && failed > 0) {
        toast(`${prefix}（已同步 ${synced} 项到 WhatsApp，${failed} 项同步失败）。`);
      } else if (unsupported && list.some(x => openwaCanSyncChat(x.c))) {
        toast(`${prefix}（当前号码非 Business 或不支持标签接口，仅存站内）。`);
      } else if (failed > 0) {
        toast(`${prefix}（同步 WhatsApp 标签失败，已仅存站内）。`);
      }
    }
    return { synced, unmatched, failed, unsupported };
  }
  function openwaFindCustomersByIdentity(identity = {}) {
    const pDigits = fidPhoneDigits(identity.phone || '');
    const email = String(identity.email || '').trim().toLowerCase();
    return myCustomers().filter(c => {
      if (openwaIsGroup(c)) return false;
      if (identity.legacyId && c.id === identity.legacyId) return true;
      if (pDigits.length >= 7) {
        const cd = fidPhoneDigits(c.phone || '');
        if (cd === pDigits || (cd.length >= 10 && pDigits.length >= 10 && cd.slice(-10) === pDigits.slice(-10))) return true;
      }
      if (email && String(c.email || '').trim().toLowerCase() === email) return true;
      return false;
    });
  }
  window.WA_OPENWA_SYNC = {
    syncTagNamesByIdentity: async (identity, prevNames, nextNames) => {
      const matches = openwaFindCustomersByIdentity(identity).filter(c => openwaCanSyncChat(c));
      if (!matches.length) return null;
      const toMap = arr => {
        const m = new Map();
        for (const raw of (Array.isArray(arr) ? arr : [])) {
          const name = String(raw || '').trim();
          if (name) m.set(name.toLowerCase(), name);
        }
        return m;
      };
      const prevMap = toMap(prevNames), nextMap = toMap(nextNames);
      const added = [...nextMap.entries()].filter(([k]) => !prevMap.has(k)).map(([, name]) => ({ name }));
      const removed = [...prevMap.entries()].filter(([k]) => !nextMap.has(k)).map(([, name]) => ({ name }));
      if (!added.length && !removed.length) return null;
      // Keep local c.tags aligned for removed/added labels by name so Tab 1 and Tab 2 stay consistent
      // and openwaCustomerActiveLabelKeys only blocks removal when a chatGroup still holds that label.
      let touched = false;
      const removedKeys = new Set(removed.map(x => x.name.toLowerCase()));
      if (removedKeys.size) {
        for (const c of matches) {
          const cur = Array.isArray(c.tags) ? c.tags : [];
          const filtered = cur.filter(tid => !removedKeys.has(String(tag(tid)?.name || '').trim().toLowerCase()));
          if (filtered.length !== cur.length) { c.tags = filtered; touched = true; }
        }
      }
      if (touched) { persist(); openwaRefresh(); }
      return openwaSyncChatLabels(matches.map(c => ({ c, added, removed })), { silent: false, baseMessage: '客户属性已保存' });
    },
    attachFiles: (files) => {
      const list = Array.isArray(files) ? files : [files];
      if (!list.length) return false;
      const c = selectedCustomer();
      if (!c || ui.view !== 'inbox' || !$('#composer-text')) return false;
      openwaAttach(list);
      return true;
    },
  };
  let openwaLabelsImporting = false;
  async function openwaImportWaLabels(target = 'group') {
    if (openwaLabelsImporting) return;
    const online = myAccounts().filter(a => a.state === 'online' && (ui.account === 'all' || a.id === ui.account));
    if (!online.length) return toast('请先连接至少一个 WhatsApp Business 号码。');
    openwaLabelsImporting = true;
    const toTags = target === 'tag';
    const syncBtns = document.querySelectorAll('[data-action="openwaImportWaLabels"], [data-action="openwaImportWaLabelsToTags"]');
    syncBtns.forEach(b => { b.disabled = true; });
    try {
      let created = 0, linkedChats = 0, foundLabels = 0, unsupported = false;
      if (!Array.isArray(data.chatGroups)) data.chatGroups = [];
      for (const a of online) {
        const answer = await openwaCall('GET', `labels?account=${encodeURIComponent(a.id)}`);
        if (answer.status === 501) {
          unsupported = true;
          openwaLabelCache.set(a.id, { at: Date.now(), unsupported: true, labels: [], byKey: new Map(), byId: new Map() });
          continue;
        }
        if (answer.status !== 200 || !Array.isArray(answer.body?.labels)) continue;
        const cacheLabels = [];
        for (const lbl of answer.body.labels) {
          const cleanName = String(lbl.name || '').trim().slice(0, 30);
          const lblId = String(lbl.id || '').trim();
          if (!cleanName || !lblId) continue;
          foundLabels += 1;
          cacheLabels.push({ id: lblId, name: cleanName, key: cleanName.toLowerCase(), hexColor: String(lbl.hexColor || '') });
          const color = openwaHexToGroupColor(lbl.hexColor, toTags ? data.tags.length : data.chatGroups.length);
          const chatSet = new Set(Array.isArray(lbl.chats) ? lbl.chats : []);
          if (toTags) {
            const res = fidCreateQuickTag(cleanName, color);
            const t = res?.tag;
            if (!t) continue;
            if (!res.reused) created += 1;
            if (!t.shared) t.waLabels = { ...(t.waLabels || {}), [a.id]: lblId };
            if (!chatSet.size) continue;
            for (const c of myCustomers()) {
              if (c.account !== a.id) continue;
              const cid = openwaChatId(c);
              if (!cid || !chatSet.has(cid)) continue;
              if (!Array.isArray(c.tags)) c.tags = [];
              if (!c.tags.includes(t.id)) {
                c.tags.push(t.id);
                linkedChats += 1;
              }
            }
          } else {
            let group = data.chatGroups.find(g => g.name.trim().toLowerCase() === cleanName.toLowerCase());
            if (!group) {
              group = { id: nextId('cg'), name: cleanName, color };
              data.chatGroups.push(group);
              created += 1;
            }
            group.waLabels = { ...(group.waLabels || {}), [a.id]: lblId };
            const matchingTag = data.tags.find(t => t.name.trim().toLowerCase() === cleanName.toLowerCase());
            if (matchingTag) matchingTag.waLabels = { ...(matchingTag.waLabels || {}), [a.id]: lblId };
            if (!chatSet.size) continue;
            for (const c of myCustomers()) {
              if (c.account !== a.id) continue;
              const cid = openwaChatId(c);
              if (!cid || !chatSet.has(cid)) continue;
              if (!Array.isArray(c.groups)) c.groups = [];
              if (!c.groups.includes(group.id)) {
                c.groups.push(group.id);
                linkedChats += 1;
              }
            }
          }
        }
        openwaLabelCache.set(a.id, {
          at: Date.now(),
          unsupported: false,
          labels: cacheLabels,
          byKey: new Map(cacheLabels.map(x => [x.key, x])),
          byId: new Map(cacheLabels.map(x => [x.id, x])),
        });
      }
      if (!foundLabels && unsupported) return toast('当前号码不是 WhatsApp Business 账号或暂不支持标签接口。');
      if (!foundLabels) return toast('手机端暂无可导入的自定义 WhatsApp Business 标签。');
      persist();
      const gForm = $('#fid-group-assign-form');
      const tForm = $('#fid-tag-assign-form');
      const form = toTags ? tForm : gForm;
      const ids = form?.querySelector('input[name="ids"]')?.value || '';
      const recs = ids ? ids.split(',').map(id => customer(id)).filter(Boolean) : [];
      render();
      if ($('#dialog').open && toTags && tForm && typeof fidOpenWaTagDialog === 'function') fidOpenWaTagDialog(recs);
      else if ($('#dialog').open && !toTags && gForm && typeof fidOpenWaGroupDialog === 'function') fidOpenWaGroupDialog(recs);
      toast(`已从 WhatsApp 同步 ${foundLabels} 个${toTags ? '标签' : '分组'}（新建 ${created} 个，关联 ${linkedChats} 位客户）。`);
    } finally {
      openwaLabelsImporting = false;
      document.querySelectorAll('[data-action="openwaImportWaLabels"], [data-action="openwaImportWaLabelsToTags"]').forEach(b => { b.disabled = false; });
    }
  }
  // Full WhatsApp-style Emoji Picker: 9 category icon tabs (Recent + 8 Unicode 16.0 categories),
  // instant Chinese/English keyword search, scroll-spy, hover preview, and global + right-click skin tones.
  const OPENWA_EMOJI_CAT_ICONS = {
    recent: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><polyline points="12 7 12 12 15.5 14"></polyline></svg>',
    smileys: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><path d="M8.5 14.5s1.4 2 3.5 2 3.5-2 3.5-2"></path><circle cx="9.2" cy="10" r="1" fill="currentColor" stroke="none"></circle><circle cx="14.8" cy="10" r="1" fill="currentColor" stroke="none"></circle></svg>',
    animals: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.5" cy="9" r="1.7"></circle><circle cx="16.5" cy="9" r="1.7"></circle><circle cx="10.5" cy="6.2" r="1.6"></circle><circle cx="13.5" cy="6.2" r="1.6"></circle><path d="M12 12c-3 0-5.2 2.2-5.2 4.6 0 1.4 1.1 2.4 2.6 2.4 1 0 1.7-.4 2.6-.4s1.6.4 2.6.4c1.5 0 2.6-1 2.6-2.4C17.2 14.2 15 12 12 12z"></path></svg>',
    food: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10h12v5a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5v-5z"></path><path d="M16 11h2a2.5 2.5 0 0 1 0 5h-2"></path><path d="M7.5 6.5c0-1 .8-1.5.8-2.5"></path><path d="M11.5 6.5c0-1 .8-1.5.8-2.5"></path></svg>',
    activities: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><path d="M3.2 12h17.6"></path><path d="M12 3.2v17.6"></path><path d="M5.6 5.6a10 10 0 0 1 0 12.8"></path><path d="M18.4 5.6a10 10 0 0 0 0 12.8"></path></svg>',
    travel: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l1.6-4.4A2 2 0 0 1 8.5 6.3h7a2 2 0 0 1 1.9 1.3L19 12"></path><rect x="3.5" y="12" width="17" height="5.5" rx="1.8"></rect><circle cx="7.5" cy="14.8" r="1"></circle><circle cx="16.5" cy="14.8" r="1"></circle><path d="M6 17.5V19"></path><path d="M18 17.5V19"></path></svg>',
    objects: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18h6"></path><path d="M10 21h4"></path><path d="M12 3a6 6 0 0 0-3.8 10.6c.7.6 1.3 1.4 1.5 2.4h4.6c.2-1 .8-1.8 1.5-2.4A6 6 0 0 0 12 3z"></path></svg>',
    symbols: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 6h6"></path><path d="M5 9h6"></path><path d="M8 9v5"></path><path d="M15 6v6a1.5 1.5 0 1 1-1.5-1.5"></path><path d="M15 6l4-1v5.5a1.5 1.5 0 1 1-1.5-1.5"></path><path d="M14 19l5-5"></path><circle cx="14.5" cy="14.5" r=".8" fill="currentColor" stroke="none"></circle><circle cx="18.5" cy="18.5" r=".8" fill="currentColor" stroke="none"></circle><path d="M10 19l-3.5-3.5a1.6 1.6 0 1 1 2.2-2.2L6.5 16.5a1.8 1.8 0 0 0 2.5 2.5"></path></svg>',
    flags: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 21V4"></path><path d="M5 4h11l-2 4.5 2 4.5H5"></path></svg>',
  };
  const OPENWA_EMOJI_FALLBACK_CATS = [
    ['smileys', '表情符号与人物'],
    ['animals', '动物与自然'],
    ['food', '食物与饮料'],
    ['activities', '活动'],
    ['travel', '旅行与地点'],
    ['objects', '物品'],
    ['symbols', '符号'],
    ['flags', '旗帜'],
  ];
  const OPENWA_EMOJI_FALLBACK_ITEMS = [
    ['😀', 0, '嘿嘿', '笑 开心 grin smile'], ['😃', 0, '哈哈', '笑 开心 smile'], ['😄', 0, '大笑', '笑 开心 laugh'],
    ['😁', 0, '嘻嘻', '露齿笑 grin'], ['😆', 0, '斜眼笑', '大笑 haha'], ['😅', 0, '苦笑', '尴尬 汗 sweat'],
    ['😂', 0, '笑哭', '哈哈 搞笑 lol'], ['🤣', 0, '笑得满地打滚', '笑死 哈哈 rofl'], ['😊', 0, '微笑', '开心 愉快 blush'],
    ['😇', 0, '微笑天使', '天使 halo'], ['🙂', 0, '呵呵', '微笑'], ['😉', 0, '眨眼', 'wink'],
    ['😍', 0, '花痴', '喜欢 爱心 love'], ['🥰', 0, '喜笑颜开', '爱心 喜欢'], ['😘', 0, '飞吻', '亲亲 kiss'],
    ['😋', 0, '好吃', '美味 yum'], ['😎', 0, '墨镜笑脸', '酷 cool'], ['🥳', 0, '聚会笑脸', '庆祝 party'],
    ['🤔', 0, '想一想', '思考 think'], ['🥺', 0, '恳求的脸', '委屈 可怜'], ['😢', 0, '哭', '难过 泪 cry'],
    ['😭', 0, '放声大哭', '大哭 sob'], ['😮', 0, '吃惊', '惊讶 wow'], ['😱', 0, '吓死了', '震惊 scream'],
    ['👍', 0, '拇指向上', '赞 点赞 棒 ok', 1], ['👎', 0, '拇指向下', '踩 差', 1], ['👌', 0, 'OK', '好的 没问题', 1],
    ['👏', 0, '鼓掌', '拍手 clap', 1], ['🙏', 0, '双手合十', '谢谢 感谢 拜托 pray', 1], ['🤝', 0, '握手', '合作 成交 handshake', 1],
    ['👋', 0, '挥手', '你好 再见 wave', 1], ['💪', 0, '肌肉', '加油 strong', 1], ['🖕', 0, '竖中指', '中指', 1],
    ['❤️', 0, '红心', '爱心 喜欢 heart love'], ['🔥', 1, '火焰', '火 热卖 fire'], ['⭐', 1, '星星', '星 star'],
    ['🌹', 1, '玫瑰', '花 rose'], ['☕', 2, '热饮', '咖啡 茶 coffee'], ['🥂', 2, '碰杯', '干杯 庆祝 cheers'],
    ['🎉', 3, '拉炮彩带', '庆祝 恭喜 礼花 party'], ['🏆', 3, '奖杯', '冠军 trophy'], ['🚀', 4, '火箭', '起飞 冲 rocket'],
    ['✈️', 4, '飞机', '空运 航班 plane'], ['🚢', 4, '船', '海运 货船 ship'], ['🚚', 4, '货车', '物流 快递 truck'],
    ['📦', 5, '包裹', '发货 快递 装箱 package'], ['💰', 5, '钱袋', '钱 报价 美元 money'], ['💵', 5, '美元', '美金 钱 dollar'],
    ['📱', 5, '手机', '电话 phone'], ['💻', 5, '笔记本电脑', '电脑 laptop'], ['✅', 6, '勾号按钮', '对勾 确认 完成 ok check'],
    ['❌', 6, '叉号', '取消 错误 cross'], ['💯', 6, '一百分', '满分 完美 100'], ['⚠️', 6, '警告', '注意 warning'],
    ['🇨🇳', 7, '中国', 'china cn'], ['🇺🇸', 7, '美国', 'usa us'], ['🇬🇧', 7, '英国', 'uk'], ['🇪🇺', 7, '欧盟', 'eu'],
  ];
  let openwaEmojiCatalog = null, openwaEmojiLoading = null;
  let openwaEmojiTab = 'recent', openwaEmojiCtx = null, openwaEmojiQuery = '', openwaEmojiSpyLock = 0;
  const OPENWA_STICKER_MAX_BYTES = 5 * 1024 * 1024;
  const OPENWA_STICKER_UPLOAD_BATCH_MAX = 12;
  const OPENWA_STICKER_ACCEPT = 'image/webp,image/png,image/jpeg,image/gif,.webp,.png,.jpg,.jpeg,.gif';
  let openwaPickerPane = 'emoji';
  let openwaStickers = [];
  let openwaStickersLoaded = false;
  let openwaStickersLoading = null;
  let openwaStickersMax = 300;
  let openwaStickerUploading = false;
  const openwaStickerWaMap = new Map();
  const openwaStickerSending = new Set();
  const openwaStickerRetryReq = new Map();
  let openwaEmojiTone = (() => {
    try {
      const n = Number(localStorage.getItem(OPENWA_EMOJI_TONE_KEY) || 0);
      return Number.isInteger(n) && n >= 0 && n <= 5 ? n : 0;
    } catch { return 0; }
  })();
  function openwaCompileEmojiCatalog(raw) {
    const cats = Array.isArray(raw?.c) && raw.c.length ? raw.c : OPENWA_EMOJI_FALLBACK_CATS;
    const rows = Array.isArray(raw?.e) && raw.e.length ? raw.e : OPENWA_EMOJI_FALLBACK_ITEMS;
    const items = rows.map((r, idx) => {
      const emoji = r[0], g = r[1], name = r[2] || '', kw = r[3] || '', skin = r[4] || 0;
      const nameLower = name.toLowerCase();
      const kwLower = kw.toLowerCase();
      const tokens = new Set((nameLower + ' ' + kwLower).split(' ').filter(Boolean));
      return { idx, emoji, g, name, nameLower, kwLower, tokens, skin };
    });
    const byCat = cats.map(() => []);
    for (const item of items) if (byCat[item.g]) byCat[item.g].push(item);
    return { cats, items, byCat };
  }
  function openwaEnsureEmojiCatalog() {
    if (openwaEmojiCatalog) return Promise.resolve(openwaEmojiCatalog);
    if (openwaEmojiLoading) return openwaEmojiLoading;
    if (location.protocol === 'file:') {
      openwaEmojiCatalog = openwaCompileEmojiCatalog(null);
      return Promise.resolve(openwaEmojiCatalog);
    }
    openwaEmojiLoading = fetch('/emoji-data.json')
      .then(r => (r.ok ? r.json() : null))
      .catch(() => null)
      .then(raw => {
        openwaEmojiCatalog = openwaCompileEmojiCatalog(raw);
        openwaEmojiLoading = null;
        return openwaEmojiCatalog;
      });
    return openwaEmojiLoading;
  }
  function openwaApplySkinTone(item, tone) {
    if (!item || !tone || !item.skin) return item?.emoji || '';
    if (Array.isArray(item.skin)) return item.skin[tone - 1] || item.emoji;
    const cps = [...item.emoji];
    if (cps[1] === '\uFE0F') cps.splice(1, 1, OPENWA_SKIN_TONES[tone - 1]);
    else cps.splice(1, 0, OPENWA_SKIN_TONES[tone - 1]);
    return cps.join('');
  }
  function openwaRecentEmojis() {
    try {
      const raw = JSON.parse(localStorage.getItem(OPENWA_EMOJI_RECENT_KEY) || '[]');
      return Array.isArray(raw) ? raw.filter(x => typeof x === 'string' && x.length <= 24).slice(0, 33) : [];
    } catch { return []; }
  }
  function openwaRememberEmoji(emoji) {
    if (!emoji) return;
    const next = [emoji, ...openwaRecentEmojis().filter(x => x !== emoji)].slice(0, 33);
    try { localStorage.setItem(OPENWA_EMOJI_RECENT_KEY, JSON.stringify(next)); } catch {}
  }
  function openwaSetEmojiTone(tone) {
    openwaEmojiTone = Number.isInteger(tone) && tone >= 0 && tone <= 5 ? tone : 0;
    try { localStorage.setItem(OPENWA_EMOJI_TONE_KEY, String(openwaEmojiTone)); } catch {}
  }
  const OPENWA_SMILEY_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><path d="M8 14s1.5 2 4 2 4-2 4-2"></path><line x1="9" y1="9" x2="9.01" y2="9"></line><line x1="15" y1="9" x2="15.01" y2="9"></line></svg>';
  const OPENWA_SMILEY_PLUS_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11v1a10 10 0 1 1-9-10"></path><path d="M8 14s1.5 2 4 2 4-2 4-2"></path><line x1="9" y1="9" x2="9.01" y2="9"></line><line x1="15" y1="9" x2="15.01" y2="9"></line><path d="M16 5h6"></path><path d="M19 2v6"></path></svg>';
  const OPENWA_SEARCH_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"></circle><line x1="20" y1="20" x2="16.2" y2="16.2"></line></svg>';
  const OPENWA_STICKER_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M15.5 3H5a2 2 0 0 0-2 2v14c0 1.1.9 2 2 2h14a2 2 0 0 0 2-2V8.5L15.5 3Z"></path><path d="M14 3v4a2 2 0 0 0 2 2h4"></path><path d="M8 13s1.5 2 4 2 4-2 4-2"></path><line x1="9" y1="9.5" x2="9.01" y2="9.5"></line><line x1="15" y1="9.5" x2="15.01" y2="9.5"></line></svg>';
  const OPENWA_UPLOAD_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="17 8 12 3 7 8"></polyline><line x1="12" y1="3" x2="12" y2="15"></line></svg>';
  function openwaEmojiButton() {
    return `<button class="icon-button openwa-emoji-btn" type="button" data-action="openwaEmoji" aria-label="插入表情或发送贴图" title="表情与贴图"><span class="icon" aria-hidden="true">${OPENWA_SMILEY_SVG}</span></button>`;
  }
  const openwaFreshReacts = new Map();
  function openwaReactionEntries(m) {
    if (!m?.reactions || typeof m.reactions !== 'object') return [];
    const list = [];
    for (const [actor, emoji] of Object.entries(m.reactions)) {
      const e = String(emoji || '').trim();
      if (e) list.push({ actor, emoji: e, mine: actor === 'me' });
    }
    return list.sort((a, b) => Number(b.mine) - Number(a.mine));
  }
  function openwaReactionsHTML(m) {
    const canReact = Boolean(m?.wa && !m.revoked && !m.legacyAccount);
    const triggers = `<div class="msg-hover-actions" aria-label="消息快捷操作">${
      canReact ? `<button type="button" class="msg-hover-btn" data-wa-react-trigger="1" aria-label="添加心情回应" title="留下心情"><span class="icon" aria-hidden="true">${OPENWA_SMILEY_SVG}</span></button>` : ''
    }<button type="button" class="msg-hover-btn" data-wa-menu-trigger="1" aria-label="更多消息操作" title="消息菜单">${icon('ChevronDown')}</button></div>`;
    const entries = openwaReactionEntries(m);
    if (!entries.length) return triggers;
    const counts = new Map();
    for (const { emoji, mine } of entries) {
      const item = counts.get(emoji) || { emoji, count: 0, mine: false };
      item.count += 1;
      if (mine) item.mine = true;
      counts.set(emoji, item);
    }
    const nowTs = Date.now();
    const pills = [...counts.values()].map(({ emoji, count, mine }) => {
      const fresh = (openwaFreshReacts.get(`${m.id}|${emoji}`) || 0) > nowTs;
      return `<button type="button" class="message-react-pill${mine ? ' is-mine' : ''}${fresh ? ' is-fresh' : ''}" data-wa-react-pill="${esc(emoji)}" aria-label="查看心情回应" title="查看心情回应"><span>${esc(emoji)}</span>${count > 1 ? `<small>${count}</small>` : ''}</button>`;
    }).join('');
    return `${triggers}<div class="message-reactions" aria-label="消息心情回应">${pills}</div>`;
  }
  const openwaEmojiToneClose = () => { $('#openwa-emoji-tone-pop')?.remove(); };
  const openwaEmojiClose = () => { openwaEmojiToneClose(); $('#openwa-emoji-pop')?.remove(); openwaEmojiCtx = null; openwaEmojiQuery = ''; };
  let openwaReactOpenedAt = 0;
  const openwaReactBarClose = () => {
    const had = Boolean($('.msg-action-wrap') || $('.msg-react-bar'));
    $('.msg-action-wrap')?.remove();
    $('.msg-react-bar')?.remove();
    document.querySelectorAll('.wa-sheet-backdrop[data-sheet-for="msg"]').forEach(el => el.remove());
    if (had && typeof openwaFlushStale === 'function') openwaFlushStale();
  };
  const openwaReactDetailClose = () => { $('.msg-react-detail')?.remove(); };
  function openwaEmojiRefreshRecentInPlace() {
    const pop = $('#openwa-emoji-pop');
    if (!pop || openwaEmojiQuery.trim()) return;
    const recent = openwaRecentEmojis();
    const sec = pop.querySelector('[data-emoji-sec="recent"]');
    const html = recent.length
      ? `<h4 class="openwa-emoji-sec-title">最近</h4><div class="openwa-emoji-grid">${recent.map(e => `<button type="button" class="openwa-emoji-cell" data-emoji-pick="${esc(e)}" aria-label="${esc(e)}">${esc(e)}</button>`).join('')}</div>`
      : '<h4 class="openwa-emoji-sec-title">最近</h4><p class="openwa-emoji-recent-empty">点击任意表情后会自动记录在这里</p>';
    if (sec) { sec.innerHTML = html; return; }
    const body = pop.querySelector('.openwa-emoji-body');
    if (body) {
      const el = document.createElement('section');
      el.className = 'openwa-emoji-sec';
      el.dataset.emojiSec = 'recent';
      el.innerHTML = html;
      body.prepend(el);
    }
  }
  function openwaInsertEmoji(emoji, keepOpen = true) {
    const box = $('#composer-text');
    if (!box) return openwaEmojiClose();
    const start = typeof box.selectionStart === 'number' ? box.selectionStart : box.value.length;
    const end = typeof box.selectionEnd === 'number' ? box.selectionEnd : start;
    box.value = box.value.slice(0, start) + emoji + box.value.slice(end);
    const pos = start + emoji.length;
    box.dispatchEvent(new Event('input', { bubbles: true }));
    openwaRememberEmoji(emoji);
    openwaEmojiToneClose();
    if (!keepOpen) openwaEmojiClose();
    else openwaEmojiRefreshRecentInPlace();
    box.focus();
    try { box.setSelectionRange(pos, pos); } catch {}
  }
  function openwaEmojiSetActiveTab(pop, id) {
    openwaEmojiTab = id;
    pop.querySelectorAll('[data-emoji-tab]').forEach(btn => {
      const on = btn.dataset.emojiTab === id;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }
  function openwaEmojiCellHTML(item) {
    const ch = openwaApplySkinTone(item, openwaEmojiTone);
    return `<button type="button" class="openwa-emoji-cell${item.skin ? ' has-skin' : ''}" data-emoji-pick="${esc(ch)}" data-emoji-idx="${item.idx}" title="${esc(item.name)}" aria-label="${esc(item.name || ch)}">${esc(ch)}</button>`;
  }
  function openwaEmojiSearch(cat, query) {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const scored = [];
    for (const item of cat.items) {
      let ok = true, score = 0;
      for (const w of words) {
        if (item.nameLower === w) score += 4;
        else if (item.tokens.has(w)) score += 3;
        else if (item.nameLower.includes(w)) score += 2;
        else if (item.kwLower.includes(w)) score += 1;
        else { ok = false; break; }
      }
      if (ok) scored.push([score, item]);
    }
    scored.sort((a, b) => b[0] - a[0] || a[1].idx - b[1].idx);
    return scored.slice(0, 160).map(x => x[1]);
  }
  function openwaEmojiRenderList(pop, { preserveScroll = false } = {}) {
    const body = pop.querySelector('.openwa-emoji-body');
    if (!body) return;
    const prevTop = preserveScroll ? body.scrollTop : 0;
    const cat = openwaEmojiCatalog;
    if (!cat) {
      body.innerHTML = '<div class="openwa-emoji-empty">正在加载完整表情库…</div>';
      return;
    }
    const q = openwaEmojiQuery.trim();
    if (q) {
      const hits = openwaEmojiSearch(cat, q);
      if (!hits.length) {
        body.innerHTML = `<div class="openwa-emoji-empty">未找到与「${esc(q)}」相关的表情符号</div>`;
      } else {
        body.innerHTML = `<section class="openwa-emoji-sec" data-emoji-sec="search"><h4 class="openwa-emoji-sec-title">搜索结果 (${hits.length})</h4><div class="openwa-emoji-grid">${hits.map(openwaEmojiCellHTML).join('')}</div></section>`;
      }
      body.scrollTop = 0;
      return;
    }
    const recent = openwaRecentEmojis();
    const sections = [
      recent.length
        ? `<section class="openwa-emoji-sec" data-emoji-sec="recent"><h4 class="openwa-emoji-sec-title">最近</h4><div class="openwa-emoji-grid">${recent.map(e => `<button type="button" class="openwa-emoji-cell" data-emoji-pick="${esc(e)}" aria-label="${esc(e)}">${esc(e)}</button>`).join('')}</div></section>`
        : '<section class="openwa-emoji-sec" data-emoji-sec="recent"><h4 class="openwa-emoji-sec-title">最近</h4><p class="openwa-emoji-recent-empty">点击任意表情后会自动记录在这里</p></section>',
    ];
    cat.cats.forEach(([id, label], idx) => {
      const list = cat.byCat[idx] || [];
      if (!list.length) return;
      sections.push(`<section class="openwa-emoji-sec" data-emoji-sec="${esc(id)}"><h4 class="openwa-emoji-sec-title">${esc(label)}</h4><div class="openwa-emoji-grid">${list.map(openwaEmojiCellHTML).join('')}</div></section>`);
    });
    body.innerHTML = sections.join('');
    if (preserveScroll) body.scrollTop = prevTop;
    else openwaEmojiSetActiveTab(pop, 'recent');
  }
  function openwaEmojiRenderFooter(pop) {
    const foot = pop.querySelector('.openwa-emoji-foot');
    if (!foot) return;
    const swatches = OPENWA_TONE_SWATCHES.map(([t, label, color]) =>
      `<button type="button" class="openwa-emoji-tone-dot${openwaEmojiTone === t ? ' active' : ''}" data-emoji-tone="${t}" style="--tone-c:${color}" title="${label}" aria-label="${label}" aria-pressed="${openwaEmojiTone === t}"></button>`
    ).join('');
    foot.innerHTML = `<div class="openwa-emoji-preview" id="openwa-emoji-preview"><span class="openwa-emoji-hint">支持中英文搜索 · 右键人物/手势可选单次肤色</span></div><div class="openwa-emoji-tones" role="group" aria-label="默认肤色">${swatches}</div>`;
  }
  function openwaEmojiOpenTonePop(cell, item) {
    openwaEmojiToneClose();
    if (!item?.skin) return;
    const pop = document.createElement('div');
    pop.id = 'openwa-emoji-tone-pop';
    pop.className = 'openwa-emoji-tone-pop';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', `${item.name || '表情'}肤色选择`);
    pop.innerHTML = [0, 1, 2, 3, 4, 5].map(t => {
      const ch = openwaApplySkinTone(item, t);
      return `<button type="button" class="openwa-emoji-tone-opt" data-emoji-pick="${esc(ch)}" title="${esc(OPENWA_TONE_SWATCHES[t][1])}" aria-label="${esc(OPENWA_TONE_SWATCHES[t][1])}">${esc(ch)}</button>`;
    }).join('');
    document.body.append(pop);
    const rect = cell.getBoundingClientRect();
    const box = pop.getBoundingClientRect();
    let left = rect.left + rect.width / 2 - box.width / 2;
    let top = rect.top - box.height - 6;
    if (top < 8) top = rect.bottom + 6;
    left = Math.max(8, Math.min(left, innerWidth - box.width - 8));
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  }
  function openwaStickerErrorMsg(answer, fallback = '贴图操作失败，请重试。') {
    const err = answer?.body?.error || '';
    if (err === 'sticker-limit') return `贴图收藏已达上限（${openwaStickersMax} 张），请先删除不常用的贴图。`;
    if (err === 'too-long' || answer?.status === 413) return '贴图文件超过 5 MB 上限。';
    if (err === 'not-image' || answer?.status === 415) return '仅支持 WebP（含动态）、PNG、JPG、GIF 图片。';
    if (err === 'media-unavailable') return '贴图原文件暂时无法读取，请稍后重试。';
    if (err === 'sticker-not-found') return '该贴图已从收藏夹移除。';
    if (err === 'quoted-message-unavailable') return '被引用的早期消息已超出 WhatsApp 缓存窗口，请取消引用后发送贴图。';
    if (err === 'not-connected') return '号码未连接，贴图没有发出。';
    if (err === 'send-refused') return 'WhatsApp 拒绝发送该贴图，请检查图片格式或引用消息。';
    if (err === 'outcome-unknown' || answer?.status === 0 || answer?.status === 502) return '发送结果待确认，可再点一次该贴图沿用同一单号重试，不会重复发出。';
    return fallback;
  }
  function openwaSortStickers() {
    openwaStickers.sort((a, b) => Math.max(b.usedAt || 0, b.createdAt || 0) - Math.max(a.usedAt || 0, a.createdAt || 0) || (b.createdAt || 0) - (a.createdAt || 0));
  }
  function openwaIndexStickers() {
    const alive = new Set(openwaStickers.map(s => s.id));
    for (const [wa, sid] of openwaStickerWaMap.entries()) {
      if (!alive.has(sid)) openwaStickerWaMap.delete(wa);
    }
    for (const s of openwaStickers) {
      if (s.sourceWa) openwaStickerWaMap.set(s.sourceWa, s.id);
    }
  }
  function openwaPickerUpdateStickerCount(pop = $('#openwa-emoji-pop')) {
    const badge = pop?.querySelector('[data-picker-sticker-count]');
    if (!badge) return;
    badge.textContent = openwaStickersLoaded && openwaStickers.length ? String(openwaStickers.length) : '';
    badge.hidden = !badge.textContent;
  }
  function openwaRefreshStickerPopIfOpen() {
    const pop = $('#openwa-emoji-pop');
    if (!pop || openwaEmojiCtx?.mode !== 'composer') return;
    openwaPickerUpdateStickerCount(pop);
    if (openwaPickerPane === 'sticker') openwaStickerRender(pop);
  }
  async function openwaLoadStickers(force = false) {
    if (openwaStickersLoaded && !force) return openwaStickers;
    if (openwaStickersLoading) return openwaStickersLoading;
    openwaStickersLoading = (async () => {
      const answer = await openwaCall('GET', 'stickers');
      if (answer.status === 200 && Array.isArray(answer.body?.stickers)) {
        openwaStickers = answer.body.stickers.map(s => ({
          ...s,
          url: s.url || ('/api/wa/sticker-file?id=' + encodeURIComponent(s.id)),
        }));
        if (Number(answer.body.max) > 0) openwaStickersMax = Number(answer.body.max);
        openwaSortStickers();
        openwaIndexStickers();
        openwaStickersLoaded = true;
      }
      return openwaStickers;
    })().finally(() => {
      openwaStickersLoading = null;
      openwaRefreshStickerPopIfOpen();
    });
    return openwaStickersLoading;
  }
  function openwaUpsertSticker(stk, sourceWa = '') {
    if (!stk?.id) return;
    const item = { ...stk, url: stk.url || ('/api/wa/sticker-file?id=' + encodeURIComponent(stk.id)) };
    const idx = openwaStickers.findIndex(s => s.id === item.id);
    if (idx >= 0) openwaStickers[idx] = { ...openwaStickers[idx], ...item };
    else openwaStickers.unshift(item);
    openwaSortStickers();
    if (item.sourceWa) openwaStickerWaMap.set(item.sourceWa, item.id);
    if (sourceWa) openwaStickerWaMap.set(sourceWa, item.id);
    openwaStickersLoaded = true;
    openwaRefreshStickerPopIfOpen();
  }
  function openwaRemoveSticker(id) {
    openwaStickers = openwaStickers.filter(s => s.id !== id);
    for (const [wa, sid] of openwaStickerWaMap.entries()) {
      if (sid === id) openwaStickerWaMap.delete(wa);
    }
    openwaRefreshStickerPopIfOpen();
  }
  async function openwaFavoriteSticker(c, m) {
    if (!c || !m || !m.wa || m.revoked) return;
    const acc = m.mediaAccount || c.account;
    const chat = m.mediaChat || c.waChat;
    if (!acc || !chat) return toast('这条贴图尚未关联会话，暂时无法收藏。');
    const answer = await openwaCall('POST', 'stickers/favorite', { account: acc, chat, id: m.wa });
    if (answer.status !== 200 || !answer.body?.sticker) {
      return toast(openwaStickerErrorMsg(answer, '收藏贴图失败，请重试。'));
    }
    openwaUpsertSticker(answer.body.sticker, m.wa);
    toast(answer.body.added ? '已收藏到「贴图」面板。' : '该贴图已在收藏夹中。');
  }
  async function openwaDeleteStickerById(id, okMsg = '已取消收藏该贴图。') {
    if (!id) return false;
    const answer = await openwaCall('POST', 'stickers/delete', { id });
    if (answer.status !== 200) {
      toast(openwaStickerErrorMsg(answer, '移除贴图失败，请重试。'));
      return false;
    }
    openwaRemoveSticker(id);
    if (okMsg) toast(okMsg);
    return true;
  }
  async function openwaUnfavoriteSticker(c, m) {
    if (!m?.wa) return;
    const sid = openwaStickerWaMap.get(m.wa);
    if (!sid) return toast('未找到对应的收藏记录。');
    await openwaDeleteStickerById(sid, '已取消收藏该贴图。');
  }
  async function openwaUploadStickers(fileList) {
    const picked = [...(fileList || [])].filter(Boolean);
    if (!picked.length || openwaStickerUploading) return;
    const batch = picked.slice(0, OPENWA_STICKER_UPLOAD_BATCH_MAX);
    const overflow = Math.max(0, picked.length - batch.length);
    openwaStickerUploading = true;
    openwaRefreshStickerPopIfOpen();
    let addedCount = 0, dupCount = 0, failedCount = 0, lastErr = '';
    try {
      for (const file of batch) {
        if (!file.size) { failedCount += 1; lastErr = '包含空文件。'; continue; }
        if (file.size > OPENWA_STICKER_MAX_BYTES) { failedCount += 1; lastErr = '贴图文件超过 5 MB 上限。'; continue; }
        const details = JSON.stringify({ type: file.type || 'application/octet-stream' });
        let answer;
        try {
          const response = await fetch('/api/wa/stickers/upload', {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: new Blob([details, '\n', file]),
          });
          answer = { status: response.status, body: await response.json().catch(() => ({})) };
        } catch {
          answer = { status: 0, body: {} };
        }
        if (answer.status === 200 && answer.body?.sticker) {
          openwaUpsertSticker(answer.body.sticker);
          if (answer.body.added) addedCount += 1;
          else dupCount += 1;
        } else {
          failedCount += 1;
          lastErr = openwaStickerErrorMsg(answer, '上传贴图失败，请重试。');
          if (answer.body?.error === 'sticker-limit') break;
        }
      }
    } finally {
      openwaStickerUploading = false;
      openwaRefreshStickerPopIfOpen();
    }
    const parts = [];
    if (addedCount) parts.push(`已添加 ${addedCount} 张贴图`);
    if (dupCount) parts.push(`${dupCount} 张已在收藏夹中`);
    if (failedCount) parts.push(`${failedCount} 张未添加${lastErr ? `（${lastErr.replace(/。$/, '')}）` : ''}`);
    if (overflow) parts.push(`单次最多选择 ${OPENWA_STICKER_UPLOAD_BATCH_MAX} 张，已忽略其余 ${overflow} 张`);
    if (parts.length) toast(parts.join('，') + '。');
  }
  async function openwaSendSticker(c, stk) {
    if (!c || !stk?.id) return;
    if (openwaStickerSending.has(stk.id)) return;
    if (account(c.account)?.state !== 'online') return toast('号码尚未连接，贴图没有发出。');
    const digits = fidPhoneDigits(c.phone);
    if (!c.waChat && digits.length < 7) return toast('这位客户没有可用的 WhatsApp 号码。');
    const reply = openwaReplyMap.get(c.id) || null;
    const retryKey = `${c.id}|${c.account}|${stk.id}|${reply?.id || ''}`;
    const requestId = openwaStickerRetryReq.get(retryKey) || nextId('r');
    openwaStickerSending.add(stk.id);
    openwaRefreshStickerPopIfOpen();
    if (typeof aiClearCandidates === 'function') aiClearCandidates(c.id, false);
    let answer;
    try {
      answer = await openwaCall('POST', 'send-sticker', {
        account: c.account,
        to: c.waChat || digits + '@c.us',
        requestId,
        stickerId: stk.id,
        ...(reply?.id ? { quotedMessageId: reply.id } : {}),
      });
    } finally {
      openwaStickerSending.delete(stk.id);
    }
    if (answer.status !== 200 || !answer.body?.messageId) {
      const open = answer.status === 0 || answer.status === 502 || answer.body?.error === 'outcome-unknown';
      if (open) openwaStickerRetryReq.set(retryKey, requestId);
      else openwaStickerRetryReq.delete(retryKey);
      if (answer.body?.error === 'sticker-not-found') openwaRemoveSticker(stk.id);
      else openwaRefreshStickerPopIfOpen();
      return toast(openwaStickerErrorMsg(answer, '贴图没有发出，可重试。'));
    }
    openwaStickerRetryReq.delete(retryKey);
    if (reply && openwaReplyMap.get(c.id)?.id === reply.id && openwaReplyMap.get(c.id)?.localId === reply.localId) {
      openwaReplyMap.delete(c.id);
    }
    const sent = answer.body;
    const list = data.messages[c.id] ??= conversationMessages(c);
    let message = list.find(m => m.wa === sent.messageId);
    if (!message) {
      const sentAt = openwaAfterHandoffAt(list, sent.timestamp);
      message = {
        id: nextId('m'),
        side: 'out',
        time: openwaClock(sentAt),
        at: sentAt,
        wa: sent.messageId,
        request: requestId,
        status: 'sent',
        ...(reply ? { quoted: { id: reply.id, localId: reply.localId, side: reply.side, sender: reply.sender, body: reply.body } } : {}),
      };
      list.push(message);
      list.sort((x, y) => (x.at || 0) - (y.at || 0));
    }
    Object.assign(message, { text: openwaMediaText.sticker, type: 'sticker' });
    openwaStickerWaMap.set(sent.messageId, stk.id);
    const localStk = openwaStickers.find(s => s.id === stk.id);
    if (localStk) {
      localStk.usedAt = Number(sent.usedAt) || Date.now();
      openwaSortStickers();
    }
    openwaLearnChatFromSend(c, sent.messageId);
    if (list.at(-1) === message) Object.assign(c, { preview: openwaMediaText.sticker, last: message.time, lastAt: message.at });
    c.unread = 0;
    persist();
    openwaEmojiClose();
    openwaRefresh();
    if (ui.view === 'inbox' && selectedCustomer() === c) requestAnimationFrame(openwaShowEnd);
  }
  function openwaStickerRender(pop) {
    const body = pop.querySelector('.openwa-emoji-body');
    const foot = pop.querySelector('.openwa-emoji-foot');
    if (!body || !foot) return;
    if (!openwaStickersLoaded) {
      body.innerHTML = '<div class="openwa-emoji-empty">正在加载收藏贴图…</div>';
    } else if (!openwaStickers.length) {
      body.innerHTML = `<div class="openwa-sticker-empty">
        <span class="openwa-sticker-empty-ic" aria-hidden="true">${OPENWA_STICKER_SVG}</span>
        <strong>还没有收藏贴图</strong>
        <p>在聊天贴图上右键或点 <code>v</code> 菜单即可一键收藏，也可以上传本地图片转为贴图。</p>
        <button type="button" class="openwa-sticker-upload-btn is-primary" data-sticker-upload="1"${openwaStickerUploading ? ' disabled' : ''}>${OPENWA_UPLOAD_SVG}<span>${openwaStickerUploading ? '上传中…' : '上传本地贴图'}</span></button>
      </div>`;
    } else {
      const tiles = openwaStickers.map(s => {
        const busy = openwaStickerSending.has(s.id);
        const isGif = s.mime === 'image/gif';
        const tip = busy ? '正在发送贴图…' : isGif ? '点击发送（GIF 将转为静态贴图）' : '点击直接发送贴图';
        return `<div class="openwa-sticker-tile${busy ? ' is-busy' : ''}">
          <button type="button" class="openwa-sticker-send" data-sticker-send="${esc(s.id)}" title="${esc(tip)}" aria-label="${esc(tip)}"${busy ? ' disabled' : ''}>
            <img src="${esc(s.url)}" alt="收藏贴图" loading="lazy" decoding="async">
          </button>
          <button type="button" class="openwa-sticker-del" data-sticker-del="${esc(s.id)}" title="取消收藏" aria-label="取消收藏该贴图"${busy ? ' disabled' : ''}>×</button>
        </div>`;
      }).join('');
      body.innerHTML = `<div class="openwa-sticker-grid" role="list" aria-label="已收藏贴图">${tiles}</div>`;
    }
    foot.innerHTML = `<div class="openwa-emoji-preview"><span class="openwa-emoji-hint">WebP（含动态）/ PNG / JPG / GIF · ≤ 5 MB（${openwaStickers.length}/${openwaStickersMax}）</span></div>
      <button type="button" class="openwa-sticker-upload-btn" data-sticker-upload="1"${openwaStickerUploading ? ' disabled' : ''}>${OPENWA_UPLOAD_SVG}<span>${openwaStickerUploading ? '上传中…' : '上传贴图'}</span></button>`;
  }
  function openwaPickerSetPane(pop, pane) {
    if (!pop) return;
    const isComposer = openwaEmojiCtx?.mode === 'composer';
    const next = isComposer && pane === 'sticker' ? 'sticker' : 'emoji';
    if (isComposer) openwaPickerPane = next;
    openwaEmojiToneClose();
    pop.classList.toggle('is-sticker-pane', next === 'sticker');
    pop.querySelectorAll('[data-picker-pane]').forEach(btn => {
      const on = btn.dataset.pickerPane === next;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    const tabsEl = pop.querySelector('.openwa-emoji-tabs');
    const searchWrap = pop.querySelector('.openwa-emoji-search-wrap');
    if (tabsEl) tabsEl.hidden = next === 'sticker';
    if (searchWrap) searchWrap.hidden = next === 'sticker';
    if (next === 'sticker') {
      openwaStickerRender(pop);
      if (!openwaStickersLoaded) openwaLoadStickers();
    } else {
      openwaEmojiRenderList(pop);
      openwaEmojiRenderFooter(pop);
    }
  }
  function openwaEmojiOpen({ mode = 'composer', anchor = null, customer: targetCustomer = null, message = null } = {}) {
    const wasSame = $('#openwa-emoji-pop') && openwaEmojiCtx?.mode === mode && (!message || openwaEmojiCtx?.message?.id === message.id);
    openwaEmojiClose();
    openwaReactDetailClose();
    if (wasSame) return;
    openwaEmojiCtx = { mode, customer: targetCustomer, message };
    openwaEmojiQuery = '';
    const recent = openwaRecentEmojis();
    openwaEmojiTab = recent.length ? 'recent' : 'smileys';
    const isComposer = mode === 'composer';
    const activePane = isComposer ? openwaPickerPane : 'emoji';
    const pop = document.createElement('div');
    pop.id = 'openwa-emoji-pop';
    pop.className = 'openwa-emoji-pop' + (activePane === 'sticker' ? ' is-sticker-pane' : '');
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', mode === 'react' ? '选择表情回应' : '选择表情符号或贴图');
    const modeBarHTML = isComposer
      ? `<div class="openwa-picker-mode" role="tablist" aria-label="面板切换">
          <button type="button" class="openwa-picker-mode-btn${activePane === 'emoji' ? ' active' : ''}" role="tab" aria-selected="${activePane === 'emoji'}" data-picker-pane="emoji"><span class="openwa-picker-mode-ic" aria-hidden="true">${OPENWA_SMILEY_SVG}</span><span>表情</span></button>
          <button type="button" class="openwa-picker-mode-btn${activePane === 'sticker' ? ' active' : ''}" role="tab" aria-selected="${activePane === 'sticker'}" data-picker-pane="sticker"><span class="openwa-picker-mode-ic" aria-hidden="true">${OPENWA_STICKER_SVG}</span><span>贴图</span><small class="openwa-picker-mode-cnt" data-picker-sticker-count${openwaStickersLoaded && openwaStickers.length ? '' : ' hidden'}>${openwaStickersLoaded && openwaStickers.length ? openwaStickers.length : ''}</small></button>
        </div>`
      : '';
    const allTabs = [['recent', '最近'], ...OPENWA_EMOJI_FALLBACK_CATS];
    const tabsHTML = allTabs.map(([id, label]) =>
      `<button type="button" class="openwa-emoji-tab${openwaEmojiTab === id ? ' active' : ''}" role="tab" aria-selected="${openwaEmojiTab === id}" data-emoji-tab="${id}" title="${esc(label)}" aria-label="${esc(label)}"><span class="openwa-emoji-tab-ic" aria-hidden="true">${OPENWA_EMOJI_CAT_ICONS[id] || ''}</span></button>`
    ).join('');
    pop.innerHTML = `${modeBarHTML}
      <div class="openwa-emoji-tabs" role="tablist" aria-label="表情分类"${activePane === 'sticker' ? ' hidden' : ''}>${tabsHTML}</div>
      <div class="openwa-emoji-search-wrap"${activePane === 'sticker' ? ' hidden' : ''}><span class="openwa-emoji-search-ic" aria-hidden="true">${OPENWA_SEARCH_SVG}</span><input type="text" id="openwa-emoji-search" class="openwa-emoji-search" placeholder="搜索表情符号" autocomplete="off" spellcheck="false" aria-label="搜索表情符号"><button type="button" class="openwa-emoji-search-clear" data-emoji-search-clear aria-label="清空搜索" hidden>×</button></div>
      <div class="openwa-emoji-body" id="openwa-emoji-body"></div>
      <div class="openwa-emoji-foot"></div>
      ${isComposer ? `<input type="file" id="openwa-sticker-file" accept="${OPENWA_STICKER_ACCEPT}" multiple hidden>` : ''}`;
    if (activePane === 'sticker') {
      openwaStickerRender(pop);
    } else {
      openwaEmojiRenderList(pop);
      openwaEmojiRenderFooter(pop);
    }
    document.body.append(pop);
    const box = pop.getBoundingClientRect();
    const rect = anchor?.getBoundingClientRect ? anchor.getBoundingClientRect() : (anchor?.width || anchor?.height ? anchor : $('.openwa-emoji-btn')?.getBoundingClientRect?.());
    let left = rect ? rect.right - box.width : innerWidth - box.width - 24;
    let top = rect ? rect.top - box.height - 10 : innerHeight - box.height - 80;
    if (top < 8 && rect) top = rect.bottom + 10;
    left = Math.max(8, Math.min(left, innerWidth - box.width - 8));
    top = Math.max(8, Math.min(top, innerHeight - box.height - 8));
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;

    // Wire search input, scroll-spy, hover preview, right-click skin-tone menu, and sticker uploader
    const searchEl = pop.querySelector('#openwa-emoji-search');
    const clearBtn = pop.querySelector('[data-emoji-search-clear]');
    const bodyEl = pop.querySelector('#openwa-emoji-body');
    const stickerInput = pop.querySelector('#openwa-sticker-file');
    stickerInput?.addEventListener('change', () => {
      const files = stickerInput.files;
      if (files && files.length) openwaUploadStickers(files);
      stickerInput.value = '';
    });
    if (isComposer && !openwaStickersLoaded) openwaLoadStickers();
    searchEl?.addEventListener('input', () => {
      openwaEmojiQuery = searchEl.value;
      if (clearBtn) clearBtn.hidden = !openwaEmojiQuery;
      openwaEmojiToneClose();
      openwaEmojiRenderList(pop);
    });
    searchEl?.addEventListener('keydown', ev => {
      if (ev.key === 'Enter') {
        const first = bodyEl?.querySelector('[data-emoji-pick]');
        if (first) { ev.preventDefault(); first.click(); }
      } else if (ev.key === 'Escape' && searchEl.value) {
        ev.preventDefault();
        ev.stopPropagation();
        searchEl.value = '';
        openwaEmojiQuery = '';
        if (clearBtn) clearBtn.hidden = true;
        openwaEmojiRenderList(pop);
      }
    });
    let spyTick = 0;
    bodyEl?.addEventListener('scroll', () => {
      openwaEmojiToneClose();
      if (pop.classList.contains('is-sticker-pane')) return;
      if (openwaEmojiQuery.trim() || spyTick || performance.now() < openwaEmojiSpyLock) return;
      spyTick = requestAnimationFrame(() => {
        spyTick = 0;
        if (performance.now() < openwaEmojiSpyLock) return;
        const secs = bodyEl.querySelectorAll('[data-emoji-sec]');
        if (!secs.length) return;
        const bodyTop = bodyEl.getBoundingClientRect().top;
        let active = secs[0].dataset.emojiSec;
        if (bodyEl.scrollTop + bodyEl.clientHeight >= bodyEl.scrollHeight - 4) {
          active = secs[secs.length - 1].dataset.emojiSec;
        } else {
          for (const s of secs) {
            if (s.getBoundingClientRect().top - bodyTop <= 24) active = s.dataset.emojiSec;
            else break;
          }
        }
        if (active && active !== openwaEmojiTab) openwaEmojiSetActiveTab(pop, active);
      });
    }, { passive: true });
    bodyEl?.addEventListener('mouseover', ev => {
      const cell = ev.target.closest?.('.openwa-emoji-cell');
      if (!cell) return;
      const pv = pop.querySelector('#openwa-emoji-preview');
      if (!pv) return;
      const idx = cell.dataset.emojiIdx;
      const item = idx != null && openwaEmojiCatalog ? openwaEmojiCatalog.items[Number(idx)] : null;
      const ch = cell.dataset.emojiPick || '';
      const label = item?.name || '';
      pv.innerHTML = `<span class="openwa-emoji-pv-ch">${esc(ch)}</span><span class="openwa-emoji-pv-name">${esc(label || '最近使用')}</span>${item?.skin ? '<span class="openwa-emoji-pv-tip">右键换肤色</span>' : ''}`;
    });
    bodyEl?.addEventListener('contextmenu', ev => {
      const cell = ev.target.closest?.('.openwa-emoji-cell[data-emoji-idx]');
      if (!cell || !openwaEmojiCatalog) return;
      const item = openwaEmojiCatalog.items[Number(cell.dataset.emojiIdx)];
      if (!item?.skin) return;
      ev.preventDefault();
      openwaEmojiOpenTonePop(cell, item);
    });
    if (!openwaEmojiCatalog) {
      openwaEnsureEmojiCatalog().then(() => {
        if ($('#openwa-emoji-pop') === pop && !pop.classList.contains('is-sticker-pane')) openwaEmojiRenderList(pop);
      });
    }
  }
  async function openwaReactMessage(c, m, emoji) {
    if (!c || !m) return;
    if (!c.waChat || !m.wa) return toast('这条消息尚未关联 WhatsApp 消息 ID，无法添加回应。');
    if (account(c.account)?.state !== 'online') return toast('号码尚未连接，暂时无法添加表情回应。');
    const prev = m.reactions && typeof m.reactions === 'object' ? { ...m.reactions } : null;
    const requested = String(emoji || '').trim();
    const nextEmoji = !requested || prev?.me === requested ? '' : requested;
    const updated = { ...(prev || {}) };
    if (nextEmoji) updated.me = nextEmoji;
    else delete updated.me;
    if (Object.keys(updated).length) m.reactions = updated;
    else delete m.reactions;
    if (nextEmoji) openwaRememberEmoji(nextEmoji);
    persist();
    openwaRefresh();
    const answer = await openwaCall('POST', 'react', { account: c.account, chat: c.waChat, id: m.wa, emoji: nextEmoji });
    if (answer.status !== 200) {
      if (prev && Object.keys(prev).length) m.reactions = prev;
      else delete m.reactions;
      persist();
      openwaRefresh();
      return toast(openwaProblem(answer));
    }
  }
  let openwaPinsBusy = false;
  // Reconciles WhatsApp-side pinned, archived, muted and unread deltas authoritatively on the existing poll (0 extra OpenWA calls).
  async function openwaSyncPins(live = true) {
    if (openwaPinsBusy || window.WA_SITE.halted() || !openwaServer?.configured) return false;
    openwaPinsBusy = true;
    try {
      const answer = await openwaCall('GET', live ? 'pins?live=1' : 'pins');
      if (answer.status !== 200 || !answer.body?.accounts || typeof answer.body.accounts !== 'object') return false;
      const states = answer.body.states && typeof answer.body.states === 'object' ? answer.body.states : null;
      let changed = false;
      for (const [accId, list] of Object.entries(answer.body.accounts)) {
        if (!Array.isArray(list)) continue;
        const st = states?.[accId];
        const pinnedSet = new Set(Array.isArray(st?.pinned) ? st.pinned : list);
        const hasFull = Boolean(st && Array.isArray(st.archived) && Array.isArray(st.muted));
        const archivedSet = hasFull ? new Set(st.archived) : null;
        const mutedSet = hasFull ? new Set(st.muted) : null;
        const unreadMap = st?.unread && typeof st.unread === 'object' ? st.unread : null;
        const muteExpMap = st?.muteExpiration && typeof st.muteExpiration === 'object' ? st.muteExpiration : null;
        for (const c of data.customers) {
          if (c.account !== accId || !c.waChat) continue;
          const isWaPinned = pinnedSet.has(c.waChat);
          if (isWaPinned) {
            if (!c.pinned || !c.waPinned) {
              c.pinned = true;
              c.waPinned = true;
              changed = true;
            }
          } else if (c.waPinned) {
            delete c.pinned;
            delete c.waPinned;
            changed = true;
          }
          if (archivedSet) {
            const isWaArch = archivedSet.has(c.waChat);
            if (isWaArch) {
              if (!c.archived || !c.waArchived) {
                c.archived = true;
                c.waArchived = true;
                changed = true;
              }
            } else if (c.waArchived) {
              delete c.archived;
              delete c.waArchived;
              changed = true;
            }
          }
          if (mutedSet) {
            const isWaMuted = mutedSet.has(c.waChat);
            if (isWaMuted) {
              const exp = Number(muteExpMap?.[c.waChat]) || 0;
              if (!c.muted || !c.waMuted || (exp > 0 && c.muteUntil !== exp)) {
                c.muted = true;
                c.waMuted = true;
                if (exp > 0) c.muteUntil = exp;
                changed = true;
              }
            } else if (c.waMuted) {
              delete c.muted;
              delete c.waMuted;
              delete c.muteUntil;
              changed = true;
            }
          }
          if (unreadMap) {
            const key = `${accId}:${c.waChat}`;
            const liveU = Math.max(0, Math.trunc(Number(unreadMap[c.waChat]) || 0));
            const prevU = openwaLastWaUnread.get(key);
            openwaLastWaUnread.set(key, liveU);
            if (prevU !== undefined && prevU !== liveU) {
              if (prevU > 0 && liveU === 0 && (Number(c.unread) || 0) > 0 && !c.lastReaction?.unread) {
                c.unread = 0;
                changed = true;
              } else if (liveU > prevU && !openwaIsOpenVisibleChat(c) && liveU > (Number(c.unread) || 0)) {
                c.unread = liveU;
                changed = true;
              }
            }
          }
        }
      }
      if (changed) {
        persist();
        openwaRefresh();
      }
      return changed;
    } finally {
      openwaPinsBusy = false;
    }
  }
  async function openwaArchiveChat(c, archived, undoCb = null) {
    const chatId = openwaChatId(c);
    if (!chatId || !c?.account) return;
    const answer = await openwaCall('POST', 'archive', { account: c.account, chat: chatId, archive: Boolean(archived) });
    if (answer.status === 200 && answer.body?.synced) {
      if (archived && c.archived) { c.waArchived = true; persist(); }
      else if (!archived && !c.archived) { delete c.waArchived; persist(); }
      return toast(archived ? `已归档「${c.name}」（已同步到 WhatsApp）` : `已取消归档「${c.name}」（已同步到 WhatsApp）`, undoCb);
    }
    delete c.waArchived;
    persist();
    toast(archived ? `已归档「${c.name}」（暂未同步到手机，仅存站内）` : `已取消归档「${c.name}」（暂未同步到手机，仅存站内）`, undoCb);
  }
  async function openwaMuteChat(c, muted, muteUntil = null, durationLabel = '') {
    const chatId = openwaChatId(c);
    if (!chatId || !c?.account) return;
    const payload = { account: c.account, chat: chatId, muted: Boolean(muted) };
    if (muted && muteUntil !== null) payload.muteUntil = muteUntil;
    const answer = await openwaCall('POST', 'mute', payload);
    const labelPart = durationLabel ? ` · ${durationLabel}` : '';
    if (answer.status === 200 && answer.body?.synced) {
      if (muted && c.muted) {
        c.waMuted = true;
        if (answer.body.muteUntil) c.muteUntil = answer.body.muteUntil;
        persist();
        openwaRefresh();
      } else if (!muted && !c.muted) {
        delete c.waMuted;
        delete c.muteUntil;
        persist();
        openwaRefresh();
      }
      return toast(muted ? `已静音「${c.name}」的通知${labelPart}（已同步到 WhatsApp）` : `已恢复「${c.name}」的通知（已同步到 WhatsApp）`);
    }
    delete c.waMuted;
    persist();
    toast(muted ? `已静音「${c.name}」的通知${labelPart}（暂未同步到手机，仅存站内）` : `已恢复「${c.name}」的通知（暂未同步到手机，仅存站内）`);
  }
  function openwaOpenMuteModal(c) {
    if (!c) return;
    const online = openwaCanSyncChat(c);
    const body = `<div class="modal-body wa-mute-dialog">
      <p class="fid-field-help" style="margin:0 0 12px">${online ? '选择静音时长，将即时同步到 WhatsApp 手机端：' : '当前号码离线，静音设置将先保存在 SCRM 站内：'}</p>
      <div class="wa-mute-options">
        <button type="button" class="wa-remove-opt" data-mute-choice="8h">
          <strong>${icon('Clock')}8 小时</strong>
          <small>8 小时后自动恢复消息通知提醒</small>
        </button>
        <button type="button" class="wa-remove-opt" data-mute-choice="1w">
          <strong>${icon('Calendar')}1 周</strong>
          <small>7 天后自动恢复消息通知提醒</small>
        </button>
        <button type="button" class="wa-remove-opt" data-mute-choice="forever">
          <strong>${icon('BellOff')}始终静音</strong>
          <small>持续静音，直到你手动恢复通知</small>
        </button>
      </div>
    </div>`;
    fidDialog(`静音通知 · ${c.name}`, body, fidButton('取 消', 'close'));
    const dlg = $('#dialog');
    dlg.classList.remove('wa-list-dialog');
    dlg.classList.add('wa-msg-dialog');
    paintIcons(dlg);
    const applyChoice = choice => {
      const nowMs = Date.now();
      const map = {
        '8h': [nowMs + 8 * 3600 * 1000, '8 小时'],
        '1w': [nowMs + 7 * 86400 * 1000, '1 周'],
        forever: [OPENWA_MUTE_FOREVER_MS, '始终静音'],
      };
      const picked = map[choice];
      if (!picked) return;
      const [untilMs, label] = picked;
      c.muted = true;
      c.muteUntil = untilMs;
      persist();
      close();
      render();
      if (openwaCanSyncChat(c)) {
        openwaMuteChat(c, true, untilMs, label);
      } else {
        toast(`已静音「${c.name}」的通知 · ${label}（仅 SCRM 本地）`);
      }
    };
    dlg.querySelectorAll('[data-mute-choice]').forEach(btn => {
      btn.addEventListener('click', () => applyChoice(btn.dataset.muteChoice));
    });
  }
  async function openwaSetReadState(c, unread, { silent = false } = {}) {
    const chatId = openwaChatId(c);
    if (!chatId || !c?.account || account(c.account)?.state !== 'online') return false;
    const key = `${c.account}:${chatId}`;
    const wantUnread = Boolean(unread);
    const nowMs = Date.now();
    const prev = openwaReadPending.get(key);
    if (silent && !wantUnread && prev && prev.unread === false && nowMs - prev.at < 2000) return false;
    openwaReadPending.set(key, { unread: wantUnread, at: nowMs });
    openwaLastWaUnread.set(key, wantUnread ? Math.max(1, Number(c.unread) || 1) : 0);
    const answer = await openwaCall('POST', 'read', { account: c.account, chat: chatId, unread: wantUnread });
    const ok = answer.status === 200 && Boolean(answer.body?.synced);
    if (!silent) {
      if (ok) toast(wantUnread ? `已将「${c.name}」标为未读（已同步到 WhatsApp）` : `已将「${c.name}」标为已读（已同步到 WhatsApp）`);
      else toast(wantUnread ? `已将「${c.name}」标为未读（暂未同步到手机，仅存站内）` : `已将「${c.name}」标为已读（暂未同步到手机，仅存站内）`);
    }
    return ok;
  }
  async function openwaSyncContactName(c, name) {
    const chatId = openwaChatId(c);
    if (!chatId || !c?.account || openwaIsGroup(c) || !name) return false;
    const answer = await openwaCall('POST', 'contact/name', {
      account: c.account,
      chat: chatId,
      phone: c.phone || '',
      name,
    });
    if (answer.status === 200 && answer.body?.synced) {
      c.waName = name;
      persist();
      toast(`客户备注名已更新为「${name}」（已同步到 WhatsApp）。`);
      return true;
    }
    if (answer.status === 501) {
      toast(`客户备注名已更新为「${name}」（暂无法解析对方手机号，仅保存在 SCRM）。`);
      return false;
    }
    toast(`客户备注名已更新为「${name}」（暂未同步到手机，仅保存在 SCRM）。`);
    return false;
  }
  async function openwaClearChatRemote(c) {
    const chatId = openwaChatId(c);
    if (!chatId || !c?.account || account(c.account)?.state !== 'online') {
      return { ok: false, message: '当前号码未连接，无法同步清空手机端聊天记录。' };
    }
    const answer = await openwaCall('POST', 'chat/clear', { account: c.account, chat: chatId });
    if (answer.status === 200 && answer.body?.synced) return { ok: true };
    return { ok: false, message: openwaProblem(answer) || '清空手机端聊天记录失败，请稍后重试。' };
  }
  async function openwaDeleteChatRemote(c) {
    const chatId = openwaChatId(c);
    if (!chatId || !c?.account || account(c.account)?.state !== 'online') {
      return { ok: false, message: '当前号码未连接，无法同步删除手机端会话。' };
    }
    const answer = await openwaCall('POST', 'chat/delete', { account: c.account, chat: chatId });
    if (answer.status === 200 && answer.body?.synced) return { ok: true };
    return { ok: false, message: openwaProblem(answer) || '删除手机端会话失败，请稍后重试。' };
  }
  // Syncs chat pin/unpin with WhatsApp (up to WhatsApp's 3-pin cap; extra pins stay safely as SCRM-local pins).
  async function openwaPinChat(c, pinned) {
    if (!c?.waChat || !c.account) return;
    const answer = await openwaCall('POST', 'pin', { account: c.account, chat: c.waChat, pin: Boolean(pinned) });
    if (pinned) {
      if (answer.status === 200 && answer.body?.synced) {
        if (c.pinned) { c.waPinned = true; persist(); }
        return toast(`已置顶「${c.name}」（已同步到 WhatsApp）。`);
      }
      delete c.waPinned;
      persist();
      if (answer.status === 200 && answer.body?.reason === 'pin-limit') {
        openwaSyncPins(true).catch(() => {});
        return toast(`已置顶「${c.name}」（WhatsApp 已满 3 个置顶上限，已仅在 SCRM 本地置顶）。`);
      }
      return toast(`已置顶「${c.name}」（暂未同步到手机，已仅在 SCRM 本地置顶）。`);
    }
    if (answer.status === 200 && answer.body?.synced) return toast(`已取消置顶「${c.name}」（已同步到 WhatsApp）。`);
    toast(`已取消置顶「${c.name}」。`);
  }
  // Unified WhatsApp-style floating context menu: quick-reaction pill strip directly above the vertical action card.
  function openwaReactBarOpen(c, m, x, y, bubbleEl) {
    openwaReactBarClose();
    openwaReactDetailClose();
    openwaEmojiClose();
    openwaReactOpenedAt = Date.now();
    const mine = m.reactions?.me || '';
    const isLegacy = openwaIsLegacyMsg(c, m);
    const hasWa = Boolean(m.wa && !m.revoked && !isLegacy);
    const copyText = openwaCopyableText(c, m);
    const isPinned = Boolean(m.pinnedAt && (!m.pinUntil || m.pinUntil > Date.now()));
    const canEdit = openwaCanEdit(m);
    const wrap = document.createElement('div');
    wrap.className = 'msg-action-wrap';
    wrap.dataset.customer = c.id;
    wrap.dataset.msgId = m.id;
    const reactStrip = hasWa ? `<div class="msg-react-bar" role="toolbar" aria-label="快速表情回应">${
      OPENWA_QUICK_REACTIONS.map(e =>
        `<button type="button" class="msg-react-btn${mine === e ? ' active' : ''}" data-react-pick="${esc(e)}" aria-label="${mine === e ? '取消 ' : ''}${esc(e)}" title="${mine === e ? '再次点击取消回应' : '点击回应 ' + esc(e)}">${esc(e)}</button>`
      ).join('')
    }<button type="button" class="msg-react-btn msg-react-more" data-react-more="1" aria-label="更多表情" title="更多表情">+</button></div>` : '';
    const item = (act, glyph, label, cls = '') => `<button type="button" class="msg-menu-item${cls ? ' ' + cls : ''}" role="menuitem" data-msg-act="${act}">${glyph}<span>${label}</span></button>`;
    const canStickerFav = Boolean(m && m.type === 'sticker' && !m.revoked && m.wa && (m.mediaAccount || c.account) && (m.mediaChat || c.waChat));
    const favStickerId = canStickerFav ? (openwaStickerWaMap.get(m.wa) || '') : '';
    const menuItems = [
      hasWa ? item('reply', icon('Reply'), '回复') : '',
      copyText ? item('copy', icon('Copy'), '复制') : '',
      canStickerFav ? item(favStickerId ? 'unfav-sticker' : 'fav-sticker', icon('Heart'), favStickerId ? '取消收藏贴图' : '收藏贴图', favStickerId ? 'is-sticker-fav' : '') : '',
      hasWa ? item('react', `<span class="icon" aria-hidden="true">${OPENWA_SMILEY_SVG}</span>`, '留下心情') : '',
      hasWa ? item('forward', icon('Forward'), '转发') : '',
      hasWa ? item(isPinned ? 'unpin' : 'pin', icon(isPinned ? 'PinOff' : 'Pin'), isPinned ? '取消置顶' : '置顶') : (isPinned ? item('unpin', icon('PinOff'), '取消置顶') : ''),
      hasWa ? item('star', icon('Star'), m.starred ? '取消星标' : '添加星标') : '',
      canEdit ? item('edit', icon('Pencil'), '编辑') : '',
      copyText ? item('add-note', icon('StickyNote'), '将文字添加到客户备注') : '',
    ].filter(Boolean);
    const mobile = openwaIsMobile();
    const menuCard = `<div class="msg-action-menu" role="menu" aria-label="消息操作">
      ${isLegacy ? '<div class="msg-menu-note">旧号历史记录 · 仅支持本地操作</div>' : ''}
      ${menuItems.join('')}
      ${menuItems.length ? '<div class="msg-action-sep" role="separator"></div>' : ''}
      ${item('delete', icon('Trash2'), '删除', 'is-danger')}
      ${mobile ? '<button type="button" class="msg-sheet-cancel" data-msg-sheet-cancel="1">取消</button>' : ''}
    </div>`;
    wrap.innerHTML = (mobile ? '<span class="wa-sheet-handle" aria-hidden="true"></span>' : '') + reactStrip + menuCard;
    if (mobile) {
      wrap.classList.add('is-sheet');
      const bd = document.createElement('div');
      bd.className = 'wa-sheet-backdrop';
      bd.dataset.sheetFor = 'msg';
      bd.addEventListener('click', openwaReactBarClose);
      document.body.append(bd);
    }
    document.body.append(wrap);
    paintIcons(wrap);
    if (!mobile) {
      const box = wrap.getBoundingClientRect();
      const rect = bubbleEl?.getBoundingClientRect ? bubbleEl.getBoundingClientRect() : (bubbleEl?.width || bubbleEl?.height ? bubbleEl : null);
      let left = x ? x : (rect ? (m.side === 'out' ? rect.right - box.width : rect.left) : innerWidth / 2 - box.width / 2);
      let top = y ? y - 44 : (rect ? rect.top - 48 : innerHeight / 2 - box.height / 2);
      if (top + box.height > innerHeight - 10) top = Math.max(10, (y || (rect ? rect.bottom : innerHeight)) - box.height);
      left = Math.max(10, Math.min(left, innerWidth - box.width - 10));
      top = Math.max(10, Math.min(top, innerHeight - box.height - 10));
      wrap.style.left = `${left}px`;
      wrap.style.top = `${top}px`;
    }
    wrap.querySelector('.msg-menu-item, .msg-react-btn')?.focus({ preventScroll: true });
    if (canStickerFav && !openwaStickersLoaded) {
      openwaLoadStickers().then(() => {
        if (!wrap.isConnected || !openwaStickerWaMap.has(m.wa)) return;
        const btn = wrap.querySelector('[data-msg-act="fav-sticker"]');
        if (!btn) return;
        btn.dataset.msgAct = 'unfav-sticker';
        btn.classList.add('is-sticker-fav');
        const span = btn.querySelector('span');
        if (span) span.textContent = '取消收藏贴图';
      });
    }
  }
  // WhatsApp-style "N 个心情" popover when clicking a reaction pill under a message bubble.
  function openwaReactDetailRender(card, c, m, activeFilter = 'all') {
    const entries = openwaReactionEntries(m);
    if (!entries.length) return openwaReactDetailClose();
    const counts = new Map();
    for (const { emoji } of entries) counts.set(emoji, (counts.get(emoji) || 0) + 1);
    const distinct = [...counts.entries()];
    const filter = activeFilter !== 'all' && counts.has(activeFilter) ? activeFilter : (distinct.length === 1 ? distinct[0][0] : 'all');
    const tabs = (distinct.length > 1
      ? `<button type="button" class="msg-react-detail-tab${filter === 'all' ? ' active' : ''}" data-react-detail-tab="all">全部 <span>${entries.length}</span></button>`
      : '')
      + distinct.map(([emoji, count]) =>
        `<button type="button" class="msg-react-detail-tab${filter === emoji ? ' active' : ''}" data-react-detail-tab="${esc(emoji)}"><span>${esc(emoji)}</span><small>${count}</small></button>`
      ).join('');
    const shown = filter === 'all' ? entries : entries.filter(item => item.emoji === filter);
    const rows = shown.map(({ mine, emoji }) => {
      if (mine) {
        return `<button type="button" class="msg-react-detail-row is-mine" data-react-detail-remove="1">
          ${openwaSelfAvatar(c, 'small')}
          <span class="msg-react-detail-who"><strong>你</strong><small>点击可移除</small></span>
          <span class="msg-react-detail-emoji">${esc(emoji)}</span>
        </button>`;
      }
      return `<div class="msg-react-detail-row">
        ${avatar(c, 'small')}
        <span class="msg-react-detail-who"><strong>${esc(c.name)}</strong></span>
        <span class="msg-react-detail-emoji">${esc(emoji)}</span>
      </div>`;
    }).join('');
    card.innerHTML = `<div class="msg-react-detail-head">
        <h3>${entries.length} 个心情</h3>
        <div class="msg-react-detail-tabs">
          <button type="button" class="msg-react-detail-add" data-react-detail-add="1" aria-label="更改或添加心情" title="更改或添加心情"><span class="icon" aria-hidden="true">${OPENWA_SMILEY_PLUS_SVG}</span></button>
          ${tabs}
        </div>
      </div>
      <div class="msg-react-detail-list">${rows}</div>`;
  }
  function openwaReactDetailOpen(c, m, anchorEl, initialFilter = 'all') {
    const existing = $('.msg-react-detail');
    const wasSame = existing && existing.dataset.msgId === m.id;
    openwaReactDetailClose();
    openwaReactBarClose();
    openwaEmojiClose();
    if (wasSame) return;
    if (!openwaReactionEntries(m).length) return;
    const card = document.createElement('div');
    card.className = 'msg-react-detail';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', '心情回应详情');
    card.dataset.customer = c.id;
    card.dataset.msgId = m.id;
    openwaReactDetailRender(card, c, m, initialFilter);
    document.body.append(card);
    const box = card.getBoundingClientRect();
    const rect = anchorEl?.getBoundingClientRect?.();
    let left = rect ? rect.left : innerWidth / 2 - box.width / 2;
    let top = rect ? rect.top - box.height - 10 : innerHeight / 2 - box.height / 2;
    if (top < 8 && rect) top = rect.bottom + 8;
    left = Math.max(8, Math.min(left, innerWidth - box.width - 8));
    top = Math.max(8, Math.min(top, innerHeight - box.height - 8));
    card.style.left = `${left}px`;
    card.style.top = `${top}px`;
  }
  document.addEventListener('contextmenu', event => {
    const bubble = event.target.closest?.('#messages .message-row .message-bubble');
    if (bubble) {
      if (window.getSelection()?.toString().trim()) return;
      const row = bubble.closest('.message-row'), c = selectedCustomer();
      if (openwaIsMsgSelectMode(c)) { event.preventDefault(); return; }
      const m = c && (data.messages[c.id] || []).find(item => item.id === row?.dataset.msgId || (row?.dataset.waId && item.wa === row.dataset.waId));
      if (!c || !m) return;
      event.preventDefault();
      if (typeof lcChatMenuClose === 'function') lcChatMenuClose();
      openwaReactBarOpen(c, m, event.clientX, event.clientY, bubble);
      return;
    }
    // Right-click on any blank area of the open chat canvas opens the WhatsApp-Web-style chat action menu.
    const inMessages = event.target.closest?.('#messages');
    const inPane = !inMessages && event.target.closest?.('.chat-pane:not(.fid-chat-blank)');
    if (!inMessages && !inPane) return;
    if (inPane && event.target.closest?.('.chat-head, .composer, .wa-info-pane, .wa-chat-search-bar, .wa-msg-select-bar, .wa-pinned-banner, .source-strip, .connection-banner, .lc-snooze-bar, input, textarea, select, button, a')) return;
    if (window.getSelection()?.toString().trim()) return;
    const c = selectedCustomer();
    if (!c || !fid.chatOpen) return;
    event.preventDefault();
    openwaReactBarClose();
    openwaReactDetailClose();
    openwaEmojiClose();
    openwaMentionClose();
    if (typeof lcChatMenuOpen === 'function') {
      lcChatMenuOpen(c, event.clientX, event.clientY, { canvas: true });
    }
  });
  // Touch long-press on message bubbles opens the WhatsApp reaction & action menu on mobile devices (no hover/right-click).
  {
    let msgPressTimer = 0, msgPressStart = null;
    const cancelMsgPress = () => { if (msgPressTimer) { clearTimeout(msgPressTimer); msgPressTimer = 0; } msgPressStart = null; };
    document.addEventListener('touchstart', event => {
      if (event.touches.length !== 1) return cancelMsgPress();
      const bubble = event.target.closest?.('#messages .message-row .message-bubble');
      if (!bubble || event.target.closest?.('a, button, audio, video, input')) return cancelMsgPress();
      const row = bubble.closest('.message-row'), c = selectedCustomer();
      if (!c || openwaIsMsgSelectMode(c)) return cancelMsgPress();
      const m = (data.messages[c.id] || []).find(item => item.id === row?.dataset.msgId || (row?.dataset.waId && item.wa === row.dataset.waId));
      if (!m) return cancelMsgPress();
      const touch = event.touches[0];
      cancelMsgPress();
      msgPressStart = { x: touch.clientX, y: touch.clientY };
      msgPressTimer = setTimeout(() => {
        msgPressTimer = 0;
        if (!bubble.isConnected) return;
        try { navigator.vibrate?.(12); } catch {}
        openwaReactBarOpen(c, m, msgPressStart?.x || 0, msgPressStart?.y || 0, bubble);
        msgPressStart = null;
      }, 340);
    }, { passive: true });
    document.addEventListener('touchmove', event => {
      if (!msgPressTimer || !msgPressStart || !event.touches.length) return;
      const t = event.touches[0];
      if (Math.hypot(t.clientX - msgPressStart.x, t.clientY - msgPressStart.y) > 10) cancelMsgPress();
    }, { passive: true });
    document.addEventListener('touchend', cancelMsgPress, { passive: true });
    document.addEventListener('touchcancel', cancelMsgPress, { passive: true });
  }
  // Capture-phase click interceptor for WhatsApp multi-select message mode: clicking anywhere on a row toggles its checkbox.
  document.addEventListener('click', event => {
    const selRow = event.target.closest?.('#messages.is-msg-select .message-row');
    if (!selRow) return;
    const c = selectedCustomer();
    if (!openwaIsMsgSelectMode(c)) return;
    event.preventDefault();
    event.stopPropagation();
    const m = (data.messages[c.id] || []).find(item => item.id === selRow.dataset.msgId || (selRow.dataset.waId && item.wa === selRow.dataset.waId));
    if (m) openwaToggleMsgSelect(c, m, selRow);
  }, true);
  function openwaCommitCustomerName(c, rawValue) {
    if (!c) return false;
    const prev = String(c.name || '').trim();
    const next = String(rawValue || '').trim().slice(0, 60);
    if (!c.waName && prev) c.waName = prev;
    let target = next;
    let restored = false;
    if (!target) {
      target = String(c.waName || c.phone || 'WhatsApp 客户').trim();
      delete c.nameManual;
      restored = true;
    }
    if (target === prev) return false;
    c.name = target;
    c.initials = initial(target);
    if (!restored) c.nameManual = true;
    c.updatedAt = new Date().toISOString();
    if (typeof addActivity === 'function') {
      addActivity(c.id, restored ? `恢复默认客户名称：「${prev}」→「${target}」` : `修改客户备注名：「${prev}」→「${target}」`);
    }
    persist();
    render();
    if ($('#dialog')?.open && $('#dialog .profile-dialog')) {
      $('#dialog .profile-dialog').innerHTML = profileHTML(c, true);
      paintIcons($('#dialog'));
    }
    if (restored) {
      toast(`已恢复默认客户名称「${target}」（仅 SCRM 本地，未删除手机通讯录）。`);
    } else if (!openwaIsGroup(c) && openwaCanSyncChat(c)) {
      toast(`客户备注名已更新为「${target}」，正在同步到 WhatsApp…`);
      openwaSyncContactName(c, target);
    } else {
      toast(`客户备注名已更新为「${target}」（仅 SCRM 本地）。`);
    }
    return true;
  }
  function openwaStartEditCustomerName(cid, hostRow) {
    const c = customer(cid);
    if (!c || !hostRow || hostRow.querySelector('#chat-name-input')) return;
    const savedHTML = hostRow.innerHTML;
    hostRow.classList.add('is-editing');
    hostRow.innerHTML = `<div class="chat-name-edit-wrap">
      <input type="text" class="chat-name-input" id="chat-name-input" value="${esc(c.name || '')}" maxlength="60" placeholder="输入客户备注名（留空恢复默认）" aria-label="修改客户备注名">
      <button type="button" class="chat-name-op is-save" data-chat-name-save aria-label="保存备注名" title="保存（Enter）">${icon('Check')}</button>
      <button type="button" class="chat-name-op is-cancel" data-chat-name-cancel aria-label="取消修改" title="取消（Esc）">${icon('X')}</button>
    </div>`;
    paintIcons(hostRow);
    const input = hostRow.querySelector('#chat-name-input');
    const saveBtn = hostRow.querySelector('[data-chat-name-save]');
    const cancelBtn = hostRow.querySelector('[data-chat-name-cancel]');
    let done = false;
    const restore = () => {
      hostRow.classList.remove('is-editing');
      hostRow.innerHTML = savedHTML;
      paintIcons(hostRow);
      if (openwaStale) openwaRefresh();
    };
    const commit = () => {
      if (done) return;
      done = true;
      const val = input.value;
      const changed = openwaCommitCustomerName(c, val);
      if (!changed) restore();
    };
    const cancel = () => {
      if (done) return;
      done = true;
      restore();
    };
    saveBtn?.addEventListener('mousedown', ev => ev.preventDefault());
    cancelBtn?.addEventListener('mousedown', ev => ev.preventDefault());
    saveBtn?.addEventListener('click', commit);
    cancelBtn?.addEventListener('click', cancel);
    input?.addEventListener('keydown', ev => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); commit(); }
      else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); cancel(); }
    });
    input?.addEventListener('blur', () => {
      if (!done) commit();
    });
    input?.focus();
    input?.select();
  }

  document.addEventListener('click', event => {
    if (event.target.closest?.('[data-msg-sheet-cancel]')) {
      event.preventDefault();
      openwaReactBarClose();
      return;
    }
    const editNameBtn = event.target.closest?.('[data-wa-edit-name]');
    if (editNameBtn) {
      event.preventDefault();
      // On mobile chat header, tapping the customer name opens the 360° dossier (just like WhatsApp/WeChat);
      // inline renaming stays active inside the dossier and on desktop.
      if (openwaIsMobile() && editNameBtn.closest('.chat-heading')) {
        const targetCust = customer(editNameBtn.dataset.waEditName);
        if (openwaIsGroup(targetCust)) openwaOpenGroupInfo(targetCust.id);
        else openProfile(editNameBtn.dataset.waEditName);
        return;
      }
      const row = editNameBtn.closest('[data-chat-name-row]');
      if (row) openwaStartEditCustomerName(editNameBtn.dataset.waEditName, row);
      return;
    }
    if (openwaIsMobile() && event.target.closest?.('.chat-heading .chat-person') && !event.target.closest('button, input')) {
      const c = selectedCustomer();
      if (c) {
        if (openwaIsGroup(c)) openwaOpenGroupInfo(c.id);
        else openProfile(c.id);
        return;
      }
    }
    const selExit = event.target.closest?.('[data-wa-sel-exit]');
    if (selExit) {
      openwaExitMsgSelect(true);
      return;
    }
    const selAct = event.target.closest?.('.wa-msg-select-bar [data-wa-sel-act]');
    if (selAct) {
      const c = selectedCustomer();
      const picked = openwaSelectedMessages(c);
      const act = selAct.dataset.waSelAct;
      if (!c || !picked.length) return;
      if (act === 'forward') return openwaOpenForwardModal(c, picked);
      if (act === 'star') return openwaBatchStar(c, picked);
      if (act === 'copy') return openwaBatchCopy(c, picked);
      if (act === 'delete') return openwaOpenBatchDeleteModal(c, picked);
      return;
    }
    const quoteJump = event.target.closest?.('[data-wa-jump]');
    if (quoteJump) {
      openwaJumpToMessage(quoteJump.dataset.waJump || '', quoteJump.dataset.waJumpWa || '');
      return;
    }
    const pinJump = event.target.closest?.('[data-wa-pin-jump]');
    if (pinJump) {
      const c = selectedCustomer();
      const mid = pinJump.dataset.waPinJump || '';
      openwaJumpToMessage(mid);
      if (c) {
        const pinned = openwaActivePinned(c);
        if (pinned.length > 1) {
          openwaPinCycle.set(c.id, ((openwaPinCycle.get(c.id) || 0) + 1) % pinned.length);
          const banner = $('.wa-pinned-banner');
          if (banner) {
            const fresh = document.createElement('div');
            fresh.innerHTML = openwaPinnedBannerHTML(c);
            const next = fresh.firstElementChild;
            if (next) { banner.replaceWith(next); paintIcons(next); }
          }
        }
      }
      return;
    }
    const pinUnpin = event.target.closest?.('[data-wa-pin-unpin]');
    if (pinUnpin) {
      const c = selectedCustomer();
      const m = c && (data.messages[c.id] || []).find(item => item.id === pinUnpin.dataset.waPinUnpin);
      if (c && m) openwaUnpinMessage(c, m);
      return;
    }
    const pickerPaneBtn = event.target.closest?.('#openwa-emoji-pop [data-picker-pane]');
    if (pickerPaneBtn) {
      openwaPickerSetPane($('#openwa-emoji-pop'), pickerPaneBtn.dataset.pickerPane);
      return;
    }
    const stickerUploadBtn = event.target.closest?.('#openwa-emoji-pop [data-sticker-upload]');
    if (stickerUploadBtn) {
      $('#openwa-emoji-pop #openwa-sticker-file')?.click();
      return;
    }
    const stickerDelBtn = event.target.closest?.('#openwa-emoji-pop [data-sticker-del]');
    if (stickerDelBtn) {
      event.stopPropagation();
      openwaDeleteStickerById(stickerDelBtn.dataset.stickerDel);
      return;
    }
    const stickerSendBtn = event.target.closest?.('#openwa-emoji-pop [data-sticker-send]');
    if (stickerSendBtn) {
      const stk = openwaStickers.find(s => s.id === stickerSendBtn.dataset.stickerSend);
      const c = selectedCustomer();
      if (c && stk) openwaSendSticker(c, stk);
      return;
    }
    const tab = event.target.closest?.('#openwa-emoji-pop [data-emoji-tab]');
    if (tab) {
      const pop = $('#openwa-emoji-pop');
      if (pop) {
        const targetId = tab.dataset.emojiTab;
        const searchEl = pop.querySelector('#openwa-emoji-search');
        const clearBtn = pop.querySelector('[data-emoji-search-clear]');
        if (openwaEmojiQuery) {
          openwaEmojiQuery = '';
          if (searchEl) searchEl.value = '';
          if (clearBtn) clearBtn.hidden = true;
          openwaEmojiRenderList(pop);
        }
        openwaEmojiToneClose();
        openwaEmojiSpyLock = performance.now() + 180;
        openwaEmojiSetActiveTab(pop, targetId);
        const body = pop.querySelector('#openwa-emoji-body');
        const sec = body?.querySelector(`[data-emoji-sec="${targetId}"]`);
        if (body && sec) {
          const top = sec.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop - 4;
          body.scrollTop = Math.max(0, top);
        } else if (body && targetId === 'recent') {
          body.scrollTop = 0;
        }
      }
      return;
    }
    const clearSearch = event.target.closest?.('#openwa-emoji-pop [data-emoji-search-clear]');
    if (clearSearch) {
      const pop = $('#openwa-emoji-pop');
      const searchEl = pop?.querySelector('#openwa-emoji-search');
      openwaEmojiQuery = '';
      if (searchEl) { searchEl.value = ''; searchEl.focus(); }
      clearSearch.hidden = true;
      if (pop) openwaEmojiRenderList(pop);
      return;
    }
    const toneBtn = event.target.closest?.('#openwa-emoji-pop [data-emoji-tone]');
    if (toneBtn) {
      const pop = $('#openwa-emoji-pop');
      openwaSetEmojiTone(Number(toneBtn.dataset.emojiTone));
      if (pop) {
        openwaEmojiRenderList(pop, { preserveScroll: true });
        openwaEmojiRenderFooter(pop);
      }
      return;
    }
    const emojiPick = event.target.closest?.('#openwa-emoji-pop [data-emoji-pick], #openwa-emoji-tone-pop [data-emoji-pick]');
    if (emojiPick) {
      const emoji = emojiPick.dataset.emojiPick;
      if (openwaEmojiCtx?.mode === 'react' && openwaEmojiCtx.customer && openwaEmojiCtx.message) {
        const { customer: tc, message: tm } = openwaEmojiCtx;
        openwaEmojiClose();
        return openwaReactMessage(tc, tm, emoji);
      }
      return openwaInsertEmoji(emoji, true);
    }
    const trigger = event.target.closest?.('#messages .message-row [data-wa-react-trigger], #messages .message-row [data-wa-menu-trigger]');
    if (trigger) {
      const row = trigger.closest('.message-row'), bubble = row?.querySelector('.message-bubble'), c = selectedCustomer();
      const m = c && (data.messages[c.id] || []).find(item => item.id === row?.dataset.msgId || (row?.dataset.waId && item.wa === row.dataset.waId));
      if (c && m) openwaReactBarOpen(c, m, 0, 0, bubble || trigger);
      return;
    }
    const reactPick = event.target.closest?.('.msg-action-wrap [data-react-pick]');
    if (reactPick) {
      const wrap = reactPick.closest('.msg-action-wrap');
      const c = customer(wrap?.dataset.customer), m = c && (data.messages[c.id] || []).find(item => item.id === wrap?.dataset.msgId);
      openwaReactBarClose();
      if (c && m) openwaReactMessage(c, m, reactPick.dataset.reactPick);
      return;
    }
    const reactMore = event.target.closest?.('.msg-action-wrap [data-react-more]');
    if (reactMore) {
      const wrap = reactMore.closest('.msg-action-wrap');
      const c = customer(wrap?.dataset.customer), m = c && (data.messages[c.id] || []).find(item => item.id === wrap?.dataset.msgId);
      const anchor = wrap?.getBoundingClientRect?.();
      openwaReactBarClose();
      if (c && m) openwaEmojiOpen({ mode: 'react', anchor, customer: c, message: m });
      return;
    }
    const menuAct = event.target.closest?.('.msg-action-wrap [data-msg-act]');
    if (menuAct) {
      const wrap = menuAct.closest('.msg-action-wrap');
      const c = customer(wrap?.dataset.customer), m = c && (data.messages[c.id] || []).find(item => item.id === wrap?.dataset.msgId);
      const anchor = wrap?.getBoundingClientRect?.();
      const act = menuAct.dataset.msgAct;
      openwaReactBarClose();
      if (!c || !m) return;
      if (act === 'reply') return openwaStartReply(c, m);
      if (act === 'fav-sticker') return openwaFavoriteSticker(c, m);
      if (act === 'unfav-sticker') return openwaUnfavoriteSticker(c, m);
      if (act === 'copy') {
        const text = openwaCopyableText(c, m);
        if (text) openwaCopyText(text, '已复制消息文字。');
        return;
      }
      if (act === 'react') return openwaEmojiOpen({ mode: 'react', anchor, customer: c, message: m });
      if (act === 'forward') return openwaEnterMsgSelect(c, m);
      if (act === 'pin') return openwaOpenPinModal(c, m);
      if (act === 'unpin') return openwaUnpinMessage(c, m);
      if (act === 'star') return openwaStarMessage(c, m, !m.starred);
      if (act === 'edit') return openwaOpenEditModal(c, m);
      if (act === 'add-note') return openwaAddMessageToNotes(c, m);
      if (act === 'delete') return openwaOpenDeleteModal(c, m);
      return;
    }
    const detailTab = event.target.closest?.('.msg-react-detail [data-react-detail-tab]');
    if (detailTab) {
      const card = detailTab.closest('.msg-react-detail');
      const c = customer(card?.dataset.customer), m = c && (data.messages[c.id] || []).find(item => item.id === card?.dataset.msgId);
      if (c && m) openwaReactDetailRender(card, c, m, detailTab.dataset.reactDetailTab);
      return;
    }
    const detailAdd = event.target.closest?.('.msg-react-detail [data-react-detail-add]');
    if (detailAdd) {
      const card = detailAdd.closest('.msg-react-detail');
      const c = customer(card?.dataset.customer), m = c && (data.messages[c.id] || []).find(item => item.id === card?.dataset.msgId);
      const anchor = detailAdd.getBoundingClientRect();
      openwaReactDetailClose();
      if (c && m) openwaReactBarOpen(c, m, 0, 0, anchor);
      return;
    }
    const detailRemove = event.target.closest?.('.msg-react-detail [data-react-detail-remove]');
    if (detailRemove) {
      const card = detailRemove.closest('.msg-react-detail');
      const c = customer(card?.dataset.customer), m = c && (data.messages[c.id] || []).find(item => item.id === card?.dataset.msgId);
      openwaReactDetailClose();
      if (c && m) openwaReactMessage(c, m, '');
      return;
    }
    const pill = event.target.closest?.('#messages .message-row[data-wa-id] [data-wa-react-pill]');
    if (pill) {
      const row = pill.closest('.message-row'), c = selectedCustomer();
      const m = c && (data.messages[c.id] || []).find(item => item.id === row?.dataset.msgId || item.wa === row?.dataset.waId);
      if (c && m) openwaReactDetailOpen(c, m, pill, pill.dataset.waReactPill);
      return;
    }
    if ($('#openwa-emoji-tone-pop') && !event.target.closest?.('#openwa-emoji-tone-pop')) openwaEmojiToneClose();
    if ($('#openwa-emoji-pop') && !event.target.closest?.('#openwa-emoji-pop, #openwa-emoji-tone-pop, [data-action="openwaEmoji"], .msg-action-wrap, .msg-react-detail')) openwaEmojiClose();
    if ($('.msg-action-wrap') && !event.target.closest?.('.msg-action-wrap, [data-wa-react-trigger], [data-wa-menu-trigger], .msg-react-detail')) openwaReactBarClose();
    if ($('.msg-react-detail') && !event.target.closest?.('.msg-react-detail, [data-wa-react-pill]')) openwaReactDetailClose();
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if ($('#openwa-emoji-tone-pop')) { event.preventDefault(); return openwaEmojiToneClose(); }
    if ($('#openwa-emoji-pop')) { event.preventDefault(); return openwaEmojiClose(); }
    if ($('.msg-action-wrap')) { event.preventDefault(); return openwaReactBarClose(); }
    if ($('.msg-react-detail')) { event.preventDefault(); return openwaReactDetailClose(); }
    if (!$('#dialog')?.open && openwaMsgSelect.active) { event.preventDefault(); return openwaExitMsgSelect(true); }
    if (document.activeElement?.id === 'composer-text' && selectedCustomer() && openwaReplyMap.has(selectedCustomer().id)) {
      event.preventDefault();
      openwaCancelReply(selectedCustomer());
    }
  });
  addEventListener('scroll', event => {
    if (event.target?.closest?.('#openwa-emoji-pop, #openwa-emoji-tone-pop, .msg-react-detail, .msg-action-wrap, .wa-list-popover')) return;
    if (!openwaIsMobile()) {
      const t = event.target;
      const isMsgScroll = t === document || t === document.documentElement || t === document.body || t?.id === 'messages';
      if (!isMsgScroll || Date.now() < (window.__waIgnoreMenuScrollUntil || 0)) return;
      if (Date.now() - openwaReactOpenedAt >= 250) openwaReactBarClose();
      openwaReactDetailClose();
      openwaEmojiClose();
    }
  }, true);
  addEventListener('resize', () => {
    // On mobile, opening the soft keyboard changes innerHeight without changing innerWidth:
    // never tear down an open emoji picker or bottom sheet when typing/searching inside it.
    if (openwaIsMobile() && innerWidth === mobLastWinW) return;
    mobLastWinW = innerWidth;
    openwaReactBarClose();
    openwaReactDetailClose();
    openwaEmojiClose();
  });
  addEventListener('blur', () => {
    if (openwaIsMobile()) return;
    openwaReactBarClose();
    openwaReactDetailClose();
    openwaEmojiClose();
  });
  // Mobile left-edge swipe-right returns from active chat to conversation list (iOS/Android native gesture).
  {
    let edgeStart = null;
    document.addEventListener('touchstart', event => {
      if (!openwaIsMobile() || ui.view !== 'inbox' || !ui.mobileChat || $('#dialog')?.open || event.touches.length !== 1) { edgeStart = null; return; }
      const t = event.touches[0];
      edgeStart = t.clientX <= 32 ? { x: t.clientX, y: t.clientY } : null;
    }, { passive: true });
    document.addEventListener('touchend', event => {
      if (!edgeStart || !event.changedTouches.length) return;
      const t = event.changedTouches[0];
      const dx = t.clientX - edgeStart.x, dy = Math.abs(t.clientY - edgeStart.y);
      edgeStart = null;
      if (dx > 72 && dy < 48) {
        ui.mobileChat = false;
        fid.chatOpen = false;
        mobComposerTray = false;
        mobCrmOpen = false;
        if (window.WA_ROUTER) window.WA_ROUTER.back('/inbox');
        else render();
      }
    }, { passive: true });
  }
  document.addEventListener('focusin', event => {
    if (event.target?.id === 'composer-text' && mobComposerTray) {
      mobComposerTray = false;
      const tray = $('#mob-composer-tray');
      if (tray) { tray.hidden = true; tray.classList.remove('is-open'); }
    }
  });
  document.addEventListener('click', event => {
    const tile = event.target.closest?.('#mob-composer-tray .mob-tray-tile');
    if (tile && !tile.hasAttribute('data-ai-guard')) {
      mobComposerTray = false;
      const tray = $('#mob-composer-tray');
      if (tray) { tray.hidden = true; tray.classList.remove('is-open'); }
    }
  }, true);
  // Draws the line above the message box and the send button again, as the page does while a message is typed.
  // The line takes room from the conversation: one that showed its end goes on showing it.
  function openwaShowFile(c) {
    const box = $('#translation-preview');
    if (ui.view !== 'inbox' || selectedCustomer() !== c || !box) return;
    box.innerHTML = previewHTML(c);
    paintIcons(box);
    updateSendState(c);
    if (openwaAtEnd) openwaShowEnd();
  }
  // Takes one file off a conversation — or, when none is named, all of them.
  function openwaDetach(id, item) {
    const held = openwaFiles.get(id);
    if (!held) return;
    for (const gone of item ? [item] : held.list) if (gone.url && gone.url.startsWith('blob:')) URL.revokeObjectURL(gone.url);
    held.list = item ? held.list.filter(other => other !== item) : [];
    if (held.list.length) return void (ui.attachments[id] = openwaFilesLabel(held.list.length));
    openwaFiles.delete(id);
    delete ui.attachments[id];
  }
  // Adds files to the ones that wait. What cannot be sent — an empty file, one that is too large, more than ten —
  // is left out, and one sentence says so.
  function openwaAttach(files) {
    const c = selectedCustomer();
    if (!c || !files.length || ui.view !== 'inbox' || !$('#composer-text')) return;
    const held = openwaFiles.get(c.id) || { list: [], sending: false };
    if (held.sending) return toast('文件还在发送，请稍候再添加。');
    const fit = files.filter(file => file.size && file.size <= OPENWA_FILE_MAX), room = OPENWA_FILES_MAX - held.list.length;
    for (const file of fit.slice(0, room)) held.list.push({ file, url: OPENWA_FILE_SHOWN.includes(file.type) ? URL.createObjectURL(file) : '' });
    if (held.list.length) {
      openwaFiles.set(c.id, held);
      ui.attachments[c.id] = openwaFilesLabel(held.list.length);
    }
    openwaShowFile(c);
    $('#composer-text').focus({ preventScroll: true });
    const empty = files.filter(file => !file.size).length, large = files.filter(file => file.size > OPENWA_FILE_MAX).length, many = Math.max(0, fit.length - room);
    const left = [empty && `${empty} 个空文件`, large && `${large} 个超过 16 MB 的文件`, many && `${many} 个超出数量的文件（一次最多 ${OPENWA_FILES_MAX} 个）`].filter(Boolean);
    if (left.length) toast(`没有添加：${left.join('、')}。`);
  }
  // Attaches a server-stored material by reference using its lightweight thumbnail URL for preview (zero full-file download/upload).
  function openwaAttachMaterial(mat, thumbUrl = '', fullUrl = '') {
    const c = selectedCustomer();
    if (!c || !mat?.id || ui.view !== 'inbox' || !$('#composer-text')) return false;
    const held = openwaFiles.get(c.id) || { list: [], sending: false };
    if (held.sending) { toast('文件还在发送，请稍候再添加。'); return false; }
    const size = Number(mat.fileSize) || 0;
    if (!size) { toast('没有添加：1 个空文件。'); return false; }
    if (size > OPENWA_FILE_MAX) { toast('没有添加：1 个超过 16 MB 的文件。'); return false; }
    if (held.list.length >= OPENWA_FILES_MAX) { toast(`没有添加：已达数量上限（一次最多 ${OPENWA_FILES_MAX} 个）。`); return false; }
    const mime = String(mat.fileMime || 'application/octet-stream');
    const isImage = OPENWA_FILE_SHOWN.includes(mime);
    held.list.push({
      materialId: mat.id,
      file: { name: mat.fileName || `${mat.title || '素材'}.bin`, type: mime, size },
      url: isImage ? (thumbUrl || fullUrl || '') : '',
      previewUrl: isImage ? (fullUrl || thumbUrl || '') : '',
      fallbackUrl: fullUrl || '',
    });
    openwaFiles.set(c.id, held);
    ui.attachments[c.id] = openwaFilesLabel(held.list.length);
    openwaShowFile(c);
    $('#composer-text').focus({ preventScroll: true });
    return true;
  }
  // WhatsApp-style compact attachment tray above the message box: 68x68 image cards (clickable to preview),
  // sleek file cards for PDF/video/audio/docs with corner "×" remove badges, and a trailing dashed "+" add tile.
  const openwaAttachMeta = file => {
    const name = String(file?.name || '文件');
    const ext = (/\.([a-z0-9]{1,5})$/i.exec(name)?.[1] || '').toUpperCase();
    const mime = String(file?.type || '').toLowerCase();
    if (mime === 'application/pdf' || ext === 'PDF') return { ext: 'PDF', tone: 'pdf' };
    if (mime.startsWith('video/') || ['MP4', 'MOV', 'WEBM'].includes(ext)) return { ext: ext || 'VIDEO', tone: 'video' };
    if (mime.startsWith('audio/') || ['MP3', 'OGG', 'M4A', 'WAV', 'AAC'].includes(ext)) return { ext: ext || 'AUDIO', tone: 'audio' };
    return { ext: ext || 'FILE', tone: 'doc' };
  };
  const openwaBasePreview = previewHTML;
  previewHTML = function(c) {
    const reply = openwaReplyMap.get(c.id);
    const replyBar = reply ? `<div class="wa-reply-bar" role="region" aria-label="回复消息">
      <div class="wa-reply-bar-inner${reply.side === 'out' ? ' is-self' : ''}">
        <span class="wa-reply-bar-sender">${esc(reply.sender)}</span>
        <span class="wa-reply-bar-text">${esc(reply.body)}</span>
      </div>
      <button type="button" class="wa-reply-bar-close" data-action="openwaCancelReply" aria-label="取消回复" title="取消回复 (Esc)">${icon('X')}</button>
    </div>` : '';
    const held = openwaFiles.get(c.id), html = openwaBasePreview(c);
    if (!held) return replyBar + html;
    const cards = held.list.map((item, at) => {
      const name = item.file.name || '文件', size = openwaFileSize(item.file.size);
      const rmBtn = held.sending ? '' : `<button type="button" class="openwa-att-rm" data-action="removeAttachment" ${fidActionID(at)} aria-label="移除 ${esc(name)}" title="移除">${icon('X')}</button>`;
      if (item.url) {
        return `<div class="openwa-att-card is-img" title="${esc(name)} · ${size}">
          <button type="button" class="openwa-att-thumb" data-openwa-att-preview="${at}" aria-label="查看大图 ${esc(name)}"><img src="${item.url}" alt="${esc(name)}"><span class="openwa-att-size">${size}</span></button>
          ${rmBtn}
        </div>`;
      }
      const meta = openwaAttachMeta(item.file);
      return `<div class="openwa-att-card is-file" title="${esc(name)} · ${size}">
        <span class="openwa-att-ext is-${meta.tone}">${esc(meta.ext)}</span>
        <div class="openwa-att-info"><strong>${esc(name)}</strong><small>${size}</small></div>
        ${rmBtn}
      </div>`;
    }).join('');
    const addTile = !held.sending && held.list.length < OPENWA_FILES_MAX
      ? `<button type="button" class="openwa-att-add" data-action="openwaAttach" aria-label="继续添加文件" title="继续添加文件（最多 ${OPENWA_FILES_MAX} 个）">${icon('Plus')}</button>`
      : '';
    const status = held.sending
      ? '<span class="openwa-att-busy" role="status"><span class="ai-ghost-dot" aria-hidden="true"></span><span>发送中…</span></span>'
      : held.list.length > 1
        ? `<span class="openwa-att-count" title="共 ${held.list.length} 个文件，将依次发出">${held.list.length}/${OPENWA_FILES_MAX}</span>`
        : '';
    const tray = `<div class="openwa-attach-tray" role="region" aria-label="待发送附件">${cards}${addTile}${status}</div>`;
    const legacyFull = `<div class="translation-preview"><small>附件</small>${esc(ui.attachments[c.id])} <button class="link" data-action="removeAttachment">移除</button></div>`;
    const body = html.includes(legacyFull)
      ? html.replace(legacyFull, () => tray)
      : html.replace(`<small>附件</small>${esc(ui.attachments[c.id])} <button class="link" data-action="removeAttachment">移除</button>`, () => tray);
    return replyBar + body;
  };
  document.addEventListener('click', event => {
    const thumb = event.target.closest?.('[data-openwa-att-preview]');
    if (!thumb) return;
    const c = selectedCustomer(), held = c && openwaFiles.get(c.id);
    const item = held?.list?.[Number(thumb.dataset.openwaAttPreview)];
    if (!item?.url) return;
    const imgSrc = item.previewUrl || item.url;
    fidDialog(item.file.name || '图片预览', `<div class="modal-body mat-preview-body"><div class="mat-preview-media"><img src="${imgSrc}" alt="${esc(item.file.name || '')}"></div><p class="mat-preview-meta"><span>大小：${openwaFileSize(item.file.size)}</span><span>待发送附件</span></p></div>`, fidButton('关闭', 'close'), true);
  });
  const openwaBaseSendState = updateSendState;
  updateSendState = function(c) {
    openwaBaseSendState(c);
    const button = document.querySelector('[data-action="send"]');
    if (!button || !c) return;
    const online = account(c.account)?.state === 'online';
    const hasText = Boolean(draft(c).text.trim());
    const held = openwaFiles.get(c.id);
    if (held?.sending) {
      button.disabled = true;
      return;
    }
    // Wave M2A: text replies can always be enqueued into SCRM durable outbox even while OpenWA pipe is offline.
    if (!online) {
      button.disabled = !hasText || Boolean(held);
      button.setAttribute('aria-label', '离线加入待发队列');
      button.title = 'OpenWA 离线：发送将存入 SCRM 持久化待发队列，恢复后自动投递';
    } else {
      button.disabled = !hasText && !held && !ui.attachment;
      button.setAttribute('aria-label', '发送消息');
      button.title = '';
    }
  };
  document.addEventListener('change', event => {
    if (event.target.id !== 'openwa-file') return;
    const files = [...event.target.files];
    event.target.value = '';
    openwaAttach(files);
  });
  document.addEventListener('paste', event => {
    const files = event.target.id === 'composer-text' ? [...(event.clipboardData?.files || [])] : [];
    if (!files.length) return;
    event.preventDefault();
    openwaAttach(files);
  });
  // A file that is dragged over the open conversation can be dropped anywhere on it.
  const openwaDragged = event => ([...(event.dataTransfer?.types || [])].includes('Files') ? event.target.closest?.('.chat-pane:not(.fid-chat-blank)') : null);
  document.addEventListener('dragover', event => {
    const pane = openwaDragged(event);
    if (!pane) return;
    event.preventDefault();
    pane.classList.add('openwa-file-over');
  });
  document.addEventListener('dragleave', event => {
    const pane = openwaDragged(event);
    if (pane && !pane.contains(event.relatedTarget)) pane.classList.remove('openwa-file-over');
  });
  document.addEventListener('drop', event => {
    const pane = openwaDragged(event);
    if (!pane) return;
    event.preventDefault();
    pane.classList.remove('openwa-file-over');
    if (event.dataTransfer.items?.[0]?.webkitGetAsEntry?.()?.isDirectory) return toast('不能发送文件夹，请选择文件。');
    openwaAttach([...event.dataTransfer.files]);
  });
  // The files go out one after the other, in their order; the first carries the caption. text is what was typed;
  // caption is what goes out with the first file (the translation when one was made). A file that is not sent
  // stops the row: it and the ones after it stay attached.
  async function openwaSendFiles(c, held, text, caption) {
    if (held.sending) return;
    const digits = fidPhoneDigits(c.phone);
    if (!c.waChat && digits.length < 7) return toast('这位客户没有可用的 WhatsApp 号码。');
    if (caption.length > OPENWA_CAPTION_MAX) return toast(`带文件发送时，文字最多 ${OPENWA_CAPTION_MAX} 个字符。`);
    if (typeof aiClearCandidates === 'function') aiClearCandidates(c.id, false);
    held.sending = true;
    openwaShowFile(c);
    let failed = '';
    for (let first = true; held.list.length && !failed; first = false) failed = await openwaSendFile(c, held.list[0], first ? text : '', first ? caption : '');
    held.sending = false;
    if (failed) toast(failed + (held.list.length > 1 ? `其余 ${held.list.length - 1} 个文件也还没有发出。` : ''));
    openwaShowFile(c);
  }
  // One file goes to the server as it is, behind one line with its details: whom it is for, its name, its type
  // and the caption. Answers with nothing when it was sent, and with what to tell the employee when it was not.
  async function openwaSendFile(c, item, text, caption) {
    const digits = fidPhoneDigits(c.phone);
    // The same press repeated is the same request; with another caption it is a new one.
    const captionChanged = item.caption !== caption;
    if (item.caption !== caption) Object.assign(item, { caption, request: nextId('r') });
    if (captionChanged) delete item.to;
    const to = item.to || c.waChat || digits + '@c.us';
    item.to = to;
    const { mentions: capMentions } = caption ? openwaCollectOutgoingMentions(c, caption) : { mentions: [] };
    const details = JSON.stringify({ account: c.account, to, requestId: item.request, name: item.file.name, type: item.file.type, caption, ...(capMentions.length ? { mentions: capMentions } : {}) });
    let answer;
    try {
      if (item.materialId) {
        answer = await openwaCall('POST', 'send-material', { account: c.account, to, requestId: item.request, materialId: item.materialId, caption });
        // Seamless fallback during rolling deploy if a sub-site container does not yet expose send-material.
        if (answer.status === 404 && answer.body?.error === 'not-found') {
          const dl = await fetch('/api/site/materials/file?id=' + encodeURIComponent(item.materialId));
          if (dl.ok) {
            const blob = await dl.blob();
            const response = await fetch('/api/wa/send-file', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Blob([details, '\n', blob]) });
            answer = { status: response.status, body: await response.json().catch(() => ({})) };
          }
        }
      } else {
        const response = await fetch('/api/wa/send-file', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Blob([details, '\n', item.file]) });
        answer = { status: response.status, body: await response.json().catch(() => ({})) };
      }
    } catch (e) {
      answer = { status: 0, body: {} };
    }
    if (answer.status !== 200) {
      const open = answer.status === 0 || answer.status === 502 || answer.body.error === 'outcome-unknown';
      if (!open) { item.request = nextId('r'); delete item.to; }
      return open ? '发送结果待确认。文件还在消息框上方，再按一次发送即可，不会重复发出。' : answer.body.error === 'material-not-found' ? '该素材已被删除或文件不存在，请移除后重新选择。' : answer.body.error === 'not-connected' ? '号码未连接，文件没有发出。' : answer.status === 413 ? '文件超过 16 MB，无法从这里发送。' : '文件没有发出，可再按一次发送。';
    }
    const sent = answer.body, shown = caption || openwaMediaText[sent.type];
    const list = data.messages[c.id] ??= conversationMessages(c);
    // The feed may have brought the message first: that one is kept and completed.
    let message = list.find(m => m.wa === sent.messageId);
    if (!message) {
      message = { id: nextId('m'), side: 'out', time: openwaClock(sent.timestamp), at: sent.timestamp, wa: sent.messageId, status: 'sent' };
      list.push(message);
      list.sort((x, y) => (x.at || 0) - (y.at || 0));
    }
    // A caption that went out as it was typed skips translation only when already in the reading language;
    // raw foreign text or a reply translated into the customer's language is translated back after sending (plan 066).
    Object.assign(message, { text: shown, type: sent.type, ...(sent.file ? { file: sent.file } : {}) });
    openwaLearnChatFromSend(c, sent.messageId);
    if (caption === text && aiLikelyInReadLanguage(caption, aiSettings().readLanguage)) message.translatedTo = aiSettings().readLanguage;
    else for (const field of ['translatedTo', 'translated']) delete message[field];
    if (list.at(-1) === message) Object.assign(c, { preview: shown, last: message.time, lastAt: message.at });
    c.unread = 0;
    if (draft(c).text.trim() === text) ui.drafts[c.id] = { text: '', translated: '', source: '' };
    openwaDetach(c.id, item);
    persist();
    openwaScrollListToTop(c.id);
    openwaRefresh();
    // What was just sent is in view, wherever the conversation stood.
    if (ui.view === 'inbox' && selectedCustomer() === c) requestAnimationFrame(openwaShowEnd);
    return '';
  }

  // Server-direct idempotent single-material send: passes only materialId so bytes stay strictly on the server.
  async function openwaSendMaterial(c, mat, caption = '', requestId = '') {
    if (!c || !mat?.id || !requestId) return { ok: false, error: 'invalid-request', message: '无效的素材发送请求。' };
    if (account(c.account)?.state !== 'online') return { ok: false, error: 'not-connected', message: '号码尚未连接，文件没有发出。' };
    const digits = fidPhoneDigits(c.phone);
    if (!c.waChat && digits.length < 7) return { ok: false, error: 'no-number', message: '这位客户没有可用的 WhatsApp 号码。' };
    const size = Number(mat.fileSize) || 0;
    if (size <= 0 || size > OPENWA_FILE_MAX) return { ok: false, error: 'too-long', message: '文件超过 16 MB 上限。' };
    const cleanCaption = String(caption || '').trim().slice(0, OPENWA_CAPTION_MAX);
    if (typeof aiClearCandidates === 'function') aiClearCandidates(c.id, false);
    const answer = await openwaCall('POST', 'send-material', {
      account: c.account,
      to: c.waChat || digits + '@c.us',
      requestId,
      materialId: mat.id,
      caption: cleanCaption,
    });
    if (answer.status !== 200) {
      const open = answer.status === 0 || answer.status === 502 || answer.body?.error === 'outcome-unknown';
      const err = answer.body?.error || 'network';
      const message = open ? '发送结果待确认，可再点一次「直接发送」沿用同一幂等单号重试，不会重复发出。'
        : err === 'material-not-found' ? '该素材已被删除或文件不存在，请刷新素材库。'
        : err === 'not-connected' ? '号码未连接，文件没有发出。'
        : answer.status === 413 ? '文件超过 16 MB，无法发送。'
        : '文件没有发出，可重试。';
      return { ok: false, error: err, open, message };
    }
    const sent = answer.body, shown = cleanCaption || openwaMediaText[sent.type];
    const list = data.messages[c.id] ??= conversationMessages(c);
    let message = list.find(m => m.wa === sent.messageId);
    if (!message) {
      const sentAt = openwaAfterHandoffAt(list, sent.timestamp);
      message = { id: nextId('m'), side: 'out', time: openwaClock(sentAt), at: sentAt, wa: sent.messageId, request: requestId, status: 'sent' };
      list.push(message);
      list.sort((x, y) => (x.at || 0) - (y.at || 0));
    }
    Object.assign(message, { text: shown, type: sent.type, ...(sent.file ? { file: sent.file } : {}) });
    openwaLearnChatFromSend(c, sent.messageId);
    if (list.at(-1) === message) Object.assign(c, { preview: shown, last: message.time, lastAt: message.at });
    c.unread = 0;
    persist();
    openwaScrollListToTop(c.id);
    openwaRefresh();
    if (ui.view === 'inbox' && selectedCustomer() === c) requestAnimationFrame(openwaShowEnd);
    return { ok: true, message };
  }

  // Idempotent single-file send used by the shared materials picker ("直接发送"): caller passes a sticky requestId.
  async function openwaSendMaterialFile(c, file, caption = '', requestId = '') {
    if (!c || !file || !requestId) return { ok: false, error: 'invalid-request', message: '无效的素材发送请求。' };
    if (account(c.account)?.state !== 'online') return { ok: false, error: 'not-connected', message: '号码尚未连接，文件没有发出。' };
    const digits = fidPhoneDigits(c.phone);
    if (!c.waChat && digits.length < 7) return { ok: false, error: 'no-number', message: '这位客户没有可用的 WhatsApp 号码。' };
    if (file.size <= 0 || file.size > OPENWA_FILE_MAX) return { ok: false, error: 'too-long', message: '文件超过 16 MB 上限。' };
    const cleanCaption = String(caption || '').trim().slice(0, OPENWA_CAPTION_MAX);
    if (typeof aiClearCandidates === 'function') aiClearCandidates(c.id, false);
    const details = JSON.stringify({ account: c.account, to: c.waChat || digits + '@c.us', requestId, name: file.name, type: file.type || 'application/octet-stream', caption: cleanCaption });
    let answer;
    try {
      const response = await fetch('/api/wa/send-file', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Blob([details, '\n', file]) });
      answer = { status: response.status, body: await response.json().catch(() => ({})) };
    } catch {
      answer = { status: 0, body: {} };
    }
    if (answer.status !== 200) {
      const open = answer.status === 0 || answer.status === 502 || answer.body?.error === 'outcome-unknown';
      const err = answer.body?.error || 'network';
      const message = open ? '发送结果待确认，可再点一次「直接发送」沿用同一幂等单号重试，不会重复发出。'
        : err === 'not-connected' ? '号码未连接，文件没有发出。'
        : answer.status === 413 ? '文件超过 16 MB，无法发送。'
        : '文件没有发出，可重试。';
      return { ok: false, error: err, open, message };
    }
    const sent = answer.body, shown = cleanCaption || openwaMediaText[sent.type];
    const list = data.messages[c.id] ??= conversationMessages(c);
    let message = list.find(m => m.wa === sent.messageId);
    if (!message) {
      const sentAt = openwaAfterHandoffAt(list, sent.timestamp);
      message = { id: nextId('m'), side: 'out', time: openwaClock(sentAt), at: sentAt, wa: sent.messageId, request: requestId, status: 'sent' };
      list.push(message);
      list.sort((x, y) => (x.at || 0) - (y.at || 0));
    }
    Object.assign(message, { text: shown, type: sent.type, ...(sent.file ? { file: sent.file } : {}) });
    openwaLearnChatFromSend(c, sent.messageId);
    if (list.at(-1) === message) Object.assign(c, { preview: shown, last: message.time, lastAt: message.at });
    c.unread = 0;
    persist();
    openwaScrollListToTop(c.id);
    openwaRefresh();
    if (ui.view === 'inbox' && selectedCustomer() === c) requestAnimationFrame(openwaShowEnd);
    return { ok: true, message };
  }

  send = function() {
    const c = selectedCustomer(), el = $('#composer-text');
    if (!c || !el) return;
    const text = el.value.trim(), held = openwaFiles.get(c.id);
    if (!text && !held) return;
    const d = draft(c), outgoing = d.translated && d.source === text ? d.translated : text;
    if (account(c.account)?.state !== 'online') {
      if (held) return toast('号码尚未连接，附件暂不支持离线排队，草稿已保留。');
      const digits = fidPhoneDigits(c.phone);
      const to = c.waChat || (digits.length >= 7 ? digits + '@c.us' : '');
      if (!to) return toast('这位客户没有可用的 WhatsApp 号码，请改发邮件。');
      const reply = openwaReplyMap.get(c.id) || null;
      const requestId = nextId('obx');
      openwaCall('POST', 'outbox/enqueue', {
        account: c.account,
        to,
        customerId: c.id,
        text: outgoing,
        requestId,
        ...(reply?.id ? { quotedMessageId: reply.id } : {}),
      }).then(ans => {
        if (ans.status === 200 && ans.body?.ok) {
          ui.drafts[c.id] = { text: '', translated: '', source: '' };
          if (reply) openwaReplyMap.delete(c.id);
          openwaLoadOutbox({ renderAfter: true }).catch(() => {});
          persist();
          openwaRefresh();
          toast('OpenWA 管道离线，消息已存入 SCRM 待发队列（恢复后自动重投）。');
        } else {
          toast('号码尚未连接，入队失败，草稿已保留。');
        }
      });
      return;
    }
    openwaEmojiClose();
    openwaMentionClose();
    // With files attached, the text is the caption of the first: they go out together.
    if (held) return openwaSendFiles(c, held, text, outgoing);
    // Any active outgoing message auto-cancels pending AI candidate ghost bubbles for this chat.
    if (typeof aiClearCandidates === 'function') aiClearCandidates(c.id, false);
    const reply = openwaReplyMap.get(c.id) || null;
    if (reply) openwaReplyMap.delete(c.id);
    const { mentions, mentionNames } = openwaCollectOutgoingMentions(c, outgoing);
    if (mentions.length) openwaMentionDraft.delete(c.id);
    // Raw outbound sends skip translation only when already written in the reading language; pasted/typed foreign
    // text and replies put into the customer's language are translated back into the reading language after sending (plan 066).
    const message = { id: nextId('m'), side: 'out', text: outgoing, time: openwaClock(), at: Date.now(), request: nextId('r'), status: 'sending', ...(mentions.length ? { mentions, mentionNames } : {}), ...(reply ? { quoted: { id: reply.id, localId: reply.localId, side: reply.side, sender: reply.sender, body: reply.body } } : {}), ...(outgoing === text && aiLikelyInReadLanguage(outgoing, aiSettings().readLanguage) ? { translatedTo: aiSettings().readLanguage } : {}) };
    (data.messages[c.id] ??= conversationMessages(c)).push(message);
    Object.assign(c, { preview: outgoing, last: message.time, lastAt: message.at, unread: 0 });
    ui.drafts[c.id] = { text: '', translated: '', source: '' };
    persist();
    openwaScrollListToTop(c.id);
    render();
    // What was just sent is in view, also when the line above the message box had pushed the end out of it.
    requestAnimationFrame(openwaShowEnd);
    openwaDeliver(c, message);
  };

  // ---- the feed ----
  function openwaNewCustomer(a, e) {
    const isGroup = Boolean(e.isGroup) || /@g\.us$/.test(String(e.chat || ''));
    const fmtPhone = e.phone ? (String(e.phone).startsWith('+') || String(e.phone).includes('*') ? String(e.phone) : '+' + e.phone) : '';
    const name = isGroup ? (e.name || 'WhatsApp 群聊') : (e.name || fmtPhone || 'WhatsApp 客户');
    const nowIso = new Date().toISOString();
    const c = { id: nextId('c'), name, initials: initial(name), color: isGroup ? 'jade' : 'blue', phone: isGroup ? '' : fmtPhone, waChat: e.chat,
      ...(isGroup ? { isGroup: true, ...(e.name ? { waName: e.name } : {}) } : {}),
      country: a.country || '', city: '', timezone: '', language: '', owner: ui.persona, account: a.id, tags: [], engagement: 'open',
      source: isGroup ? 'WhatsApp 群聊' : '未知来源', campaign: '', ad: '', unread: 0, star: false, last: '', lastAt: Number(e?.at) || Date.now(), preview: '', translation: '', followup: null, notes: '',
      contactRefs: [{ account: a.id, owner: ui.persona }], createdAt: nowIso, updatedAt: nowIso, clientType: isGroup ? '群聊' : '新增线索-实时', reactivatedCount: 0 };
    // The engagement module notes the first message in the customer's history on the next render. Not for what
    // was fetched while catching up: those conversations are not new. Groups stay outside 1:1 CRM follow-ups.
    if (!isGroup && !e.fromMe && !e.history) c.needsFirstReply = true;
    data.customers.unshift(c);
    data.messages[c.id] = [];
    if (!isGroup && typeof setTimeout === 'function') {
      setTimeout(() => {
        if (!window.WA_SITE?.halted?.()) window.WA_CRM_V2?.hydrateChatGrade?.(c);
      }, 450);
    }
    return c;
  }

  // Transient RAM-only cache of sync.chat metadata for unknown 1:1 chats: sync.chat alone must NEVER create a
  // 0-message customer in the inbox, but when real sync.message events immediately follow for that chat, the
  // newly created customer inherits phone, contact name, unread, and pin/archive/mute flags losslessly.
  const openwaPendingChatMeta = new Map();
  const OPENWA_PENDING_CHAT_META_MAX = 500;
  function openwaHoldPendingChatMeta(accountId, chatId, e) {
    const key = `${accountId}:${chatId}`;
    if (openwaPendingChatMeta.has(key)) openwaPendingChatMeta.delete(key);
    else if (openwaPendingChatMeta.size >= OPENWA_PENDING_CHAT_META_MAX) {
      const oldest = openwaPendingChatMeta.keys().next().value;
      if (oldest !== undefined) openwaPendingChatMeta.delete(oldest);
    }
    openwaPendingChatMeta.set(key, e);
  }
  function openwaTakePendingChatMeta(accountId, chatId) {
    const key = `${accountId}:${chatId}`;
    const held = openwaPendingChatMeta.get(key) || null;
    if (held) openwaPendingChatMeta.delete(key);
    return held;
  }
  function openwaApplyChatState(c, e, isGroup) {
    if (isGroup) {
      c.isGroup = true;
      c.phone = '';
      if (e.name) {
        c.waName = e.name;
        if (!c.nameManual && c.name !== e.name) {
          c.name = e.name;
          c.initials = initial(e.name);
        }
      }
    } else {
      if (!c.phone && e.phone) {
        const pStr = String(e.phone).trim();
        c.phone = (pStr.startsWith('+') || pStr.includes('*')) ? pStr : ('+' + pStr);
        if (!c._crmId && typeof setTimeout === 'function') {
          setTimeout(() => { if (!window.WA_SITE?.halted?.()) window.WA_CRM_V2?.hydrateChatGrade?.(c); }, 350);
        }
      }
      const cleanRemoteName = String(e.name || '').trim();
      const remoteIsMasked = cleanRemoteName.startsWith('客户 · 尾号 ') || cleanRemoteName.includes('***');
      const curWaIsReal = Boolean(c.waName && !String(c.waName).startsWith('客户 · 尾号 ') && !String(c.waName).includes('***'));
      const curNameIsReal = Boolean(c.name && !String(c.name).startsWith('客户 · 尾号 ') && !String(c.name).includes('***'));
      const isWeakName = raw => {
        if (typeof openwaIsWeakCustomerName === 'function') return openwaIsWeakCustomerName(raw);
        const s = String(raw || '').trim();
        return !s || /^(?:whatsapp\s*客户|unknown\s*user|未知客户|新客户|客户)$/i.test(s) || /^\+?\d[\d\s().-]{5,}$/.test(s) || !/[\p{L}\p{N}]/u.test(s);
      };
      const curNameIsStrong = Boolean(curNameIsReal && !isWeakName(c.name));
      const remoteIsStrong = Boolean(cleanRemoteName && !remoteIsMasked && !isWeakName(cleanRemoteName));
      const remoteExtendsCur = Boolean(curNameIsStrong && remoteIsStrong && cleanRemoteName.length > String(c.name || '').length && cleanRemoteName.toLowerCase().startsWith(String(c.name || '').toLowerCase()));
      const remoteDigits = fidPhoneDigits(cleanRemoteName);
      const custDigits = fidPhoneDigits(c.phone || e.phone || '');
      if (cleanRemoteName && cleanRemoteName !== e.chat && (!custDigits || remoteDigits !== custDigits)) {
        if (!remoteIsMasked || !curWaIsReal) c.waName = cleanRemoteName;
        // OpenWA pipe pushName never degrades an already-curated strong SCRM customer name.
        if (!c.nameManual && c.name !== cleanRemoteName && (!remoteIsMasked || !curNameIsReal) && (!curNameIsStrong || remoteExtendsCur)) {
          c.name = cleanRemoteName;
          c.initials = initial(cleanRemoteName);
        }
      }
    }
    const lastMsg = openwaLastRealMessage(data.messages[c.id]);
    const viewing = openwaIsOpenVisibleChat(c);
    const uKey = c.waChat ? `${c.account}:${c.waChat}` : '';
    const unreadTracker = typeof openwaLastWaUnread !== 'undefined' ? openwaLastWaUnread : null;
    const prevWaU = uKey && unreadTracker ? unreadTracker.get(uKey) : undefined;
    if (uKey && unreadTracker) unreadTracker.set(uKey, Number(e.unread) || 0);
    if (viewing || (e.unread === 0 && !c.lastReaction?.unread && (lastMsg?.side === 'out' || (typeof prevWaU === 'number' && prevWaU > 0)))) {
      c.unread = 0;
      if (viewing && c.lastReaction?.unread) c.lastReaction = { ...c.lastReaction, unread: false };
    } else {
      c.unread = Math.max(Number(c.unread) || 0, e.unread);
    }
    if (e.pinned === true) {
      c.pinned = true;
      c.waPinned = true;
    } else if (e.pinned === false && c.waPinned) {
      delete c.pinned;
      delete c.waPinned;
    }
    if (e.archived === true) {
      c.archived = true;
      c.waArchived = true;
    } else if (e.archived === false && c.waArchived) {
      delete c.archived;
      delete c.waArchived;
    }
    if (e.muted === true) {
      c.muted = true;
      c.waMuted = true;
      if (Number(e.muteExpiration) > 0) c.muteUntil = Number(e.muteExpiration);
    } else if (e.muted === false && c.waMuted) {
      delete c.muted;
      delete c.waMuted;
      delete c.muteUntil;
    }
  }

  function openwaChatFromMessageId(messageId) {
    const m = /^(?:true|false)_([0-9]{5,20}@(?:c\.us|lid)|[0-9]{5,24}(?:-[0-9]{6,15})?@g\.us)_/.exec(String(messageId || ''));
    return m ? m[1] : '';
  }
  function openwaIsGroup(c) {
    return Boolean(c && (c.isGroup || /@g\.us$/.test(String(c.waChat || ''))));
  }
  // A customer without waChat, or holding only a phone-derived @c.us (e.g. from /api/wa/check-number), can still
  // resolve to WhatsApp's real privacy @lid when messages flow. Group chats (@g.us) are already canonical.
  const openwaUnresolvedChat = c => !openwaIsGroup(c) && (!c.waChat || /@c\.us$/.test(c.waChat));
  function openwaLearnChatFromSend(c, messageId) {
    const realChat = openwaChatFromMessageId(messageId);
    if (!c || !realChat || c.waChat === realChat || openwaIsGroup(c) || /@g\.us$/.test(realChat)) return false;
    if (!c.waChat || (/@c\.us$/.test(c.waChat) && /@lid$/.test(realChat))) {
      const twin = data.customers.find(x => x !== c && x.account === c.account && x.waChat === realChat);
      if (twin) {
        openwaJoin(c, twin);
        return true;
      }
      c.waChat = realChat;
      return true;
    }
    return false;
  }

  // Two records of one person on one number: e.g. one made by hand (with no waChat or @c.us from check-number) and
  // one made from a message under WhatsApp's privacy @lid. The manual/richer record stays: it adopts the canonical
  // @lid and takes over messages, orders, qualification, tier/status, language, persona, draft, to-dos and history.
  function openwaJoin(keep, drop) {
    const order = ['sending', 'unknown', 'failed', 'sent', 'delivered', 'read', 'played'];
    const list = data.messages[keep.id] ??= conversationMessages(keep);
    for (const m of data.messages[drop.id] || []) {
      const same = (m.wa && list.find(x => x.wa === m.wa && (x.legacyAccount || '') === (m.legacyAccount || '')))
        || (m.side === 'out' && m.wa && list.find(x => x.side === 'out' && !x.wa && ['sending', 'unknown'].includes(x.status) && x.text === m.text));
      if (!same) list.push(m);
      else {
        if (m.wa && !same.wa) same.wa = m.wa;
        if (order.indexOf(m.status) > order.indexOf(same.status)) same.status = m.status;
        if (m.reactions && typeof m.reactions === 'object') same.reactions = { ...(same.reactions || {}), ...m.reactions };
        if (m.starred) same.starred = true;
        if (m.pinnedAt && (!same.pinnedAt || m.pinnedAt > same.pinnedAt)) Object.assign(same, { pinnedAt: m.pinnedAt, pinUntil: m.pinUntil, pinSynced: m.pinSynced, ...(m.pinPermanent ? { pinPermanent: true } : {}) });
        if (m.quoted && !same.quoted) same.quoted = m.quoted;
        if (m.forwarded) same.forwarded = true;
        if (m.edited) same.edited = true;
        if (m.revoked) same.revoked = true;
        if (m.mediaAccount && !same.mediaAccount) same.mediaAccount = m.mediaAccount;
        if (m.mediaChat && !same.mediaChat) same.mediaChat = m.mediaChat;
        if (m.legacyAccount && !same.legacyAccount) same.legacyAccount = m.legacyAccount;
      }
    }
    list.sort((x, y) => (x.at || 0) - (y.at || 0));
    const last = openwaLastRealMessage(list);
    // Merge orders without duplicates (by normalized order number, falling back to id).
    const mergedOrders = [...(Array.isArray(keep.orders) ? keep.orders : [])];
    const orderKeys = new Set(mergedOrders.map(o => String(o?.number || o?.id || '').trim().toLowerCase()).filter(Boolean));
    for (const o of Array.isArray(drop.orders) ? drop.orders : []) {
      const key = String(o?.number || o?.id || '').trim().toLowerCase();
      if (!key || !orderKeys.has(key)) { mergedOrders.push(o); if (key) orderKeys.add(key); }
    }
    // Field-level non-empty merge for qualification.
    const qual = { demand: '', volume: '', deliveryRegion: '', objection: '', commWindow: '' };
    for (const k of Object.keys(qual)) qual[k] = String(keep.qualification?.[k] || '').trim() || String(drop.qualification?.[k] || '').trim();
    const notes = keep.notes && drop.notes && keep.notes !== drop.notes ? `${keep.notes}\n${drop.notes}` : (keep.notes || drop.notes || '');
    const ackAt = Math.max(Number(keep.ackAt) || 0, Number(drop.ackAt) || 0);
    const keepClosed = keep.engagement === 'closed';
    const inheritClosed = !keepClosed && drop.engagement === 'closed' && !data.tasks.some(t => t.customer === keep.id && !t.done);
    const bestChat = /@lid$/.test(keep.waChat || '') ? keep.waChat
      : /@lid$/.test(drop.waChat || '') ? drop.waChat
      : (keep.waChat || drop.waChat || '');
    const bestSource = keep.source && keep.source !== '未知来源' ? keep.source : (drop.source || keep.source || '未知来源');
    Object.assign(keep, {
      ...(bestChat ? { waChat: bestChat } : {}),
      source: bestSource,
      ...(keep.campaign || drop.campaign ? { campaign: keep.campaign || drop.campaign } : {}),
      ...(keep.ad || drop.ad ? { ad: keep.ad || drop.ad } : {}),
      ...(keep.email || drop.email ? { email: keep.email || drop.email } : {}),
      ...(keep.city && keep.city !== '待补充' ? {} : drop.city ? { city: drop.city } : {}),
      ...(keep.country ? {} : drop.country ? { country: drop.country } : {}),
      unread: Math.max(Number(keep.unread) || 0, Number(drop.unread) || 0),
      star: keep.star || drop.star, pinned: keep.pinned || drop.pinned,
      ...(keep.waPinned || drop.waPinned ? { waPinned: true } : {}),
      ...(keep.archived || drop.archived ? { archived: true } : {}),
      ...(keep.waArchived || drop.waArchived ? { waArchived: true } : {}),
      ...(keep.muted || drop.muted ? { muted: true } : {}),
      ...(keep.waMuted || drop.waMuted ? { waMuted: true } : {}),
      ...(keep.muteUntil || drop.muteUntil ? { muteUntil: Math.max(Number(keep.muteUntil) || 0, Number(drop.muteUntil) || 0) } : {}),
      ...(keep.blocked || drop.blocked ? { blocked: true } : {}),
      ...(keep.waName || drop.waName ? { waName: keep.waName || drop.waName } : {}),
      ...(keep.nameManual ? { nameManual: true } : {}),
      tags: [...new Set([...(keep.tags || []), ...(drop.tags || [])])],
      ...((keep.groups?.length || drop.groups?.length) ? { groups: [...new Set([...(keep.groups || []), ...(drop.groups || [])])] } : {}),
      notes,
      tier: keep.tier || drop.tier || '',
      customerStatus: keep.customerStatus || drop.customerStatus || '',
      qualification: qual,
      language: aiExplicitLanguage(keep) || aiExplicitLanguage(drop),
      ...(mergedOrders.length ? { orders: mergedOrders } : {}),
      ...(keep.aiPersona || drop.aiPersona ? { aiPersona: keep.aiPersona || drop.aiPersona } : {}),
      ...(ackAt ? { ackAt } : {}),
      ...(inheritClosed ? { engagement: 'closed', closedAt: drop.closedAt, closedReason: drop.closedReason } : {}),
      ...(last?.at ? { preview: last.text, translation: '', last: last.time, lastAt: last.at } : {}),
    });
    if (!ui.drafts[keep.id]?.text && ui.drafts[drop.id]?.text) ui.drafts[keep.id] = ui.drafts[drop.id];
    delete ui.drafts[drop.id];
    if (typeof aiTransferCandidates === 'function') aiTransferCandidates(drop.id, keep.id);
    for (const t of data.tasks) if (t.customer === drop.id) t.customer = keep.id;
    for (const record of data.chatArchives || []) if (record.customerId === drop.id) record.customerId = keep.id;
    if (data.activities[drop.id]) data.activities[keep.id] = [...data.activities[drop.id], ...(data.activities[keep.id] || [])];
    delete data.activities[drop.id];
    delete data.messages[drop.id];
    data.customers = data.customers.filter(c => c !== drop);
    if (ui.customer === drop.id) ui.customer = keep.id;
  }
  function openwaTwinRank(c) {
    const digits = fidPhoneDigits(c.phone || '');
    const nm = String(c.name || '').trim();
    const hasRealName = Boolean(nm && nm !== 'WhatsApp 客户' && fidPhoneDigits(nm) !== digits);
    let score = 0;
    if (hasRealName) score += 100;
    if (c.nameManual) score += 50;
    if (c.clientType && c.clientType !== '新增线索-实时') score += 40;
    if (!c.waChat) score += 20;
    if (Array.isArray(c.tags) && c.tags.length) score += 15;
    if (Array.isArray(c.orders) && c.orders.length) score += 15;
    if (c.source && c.source !== '未知来源') score += 10;
    if (c.notes) score += 10;
    if (c.tier || c.customerStatus) score += 10;
    return score;
  }
  // Joins duplicate records of one phone number OR one WhatsApp chat id on the same account (e.g. manual @c.us +
  // WhatsApp privacy @lid, no-waChat + synced chat, or concurrent new-contact creation across desktop + mobile).
  // Returns true when it joined any.
  function openwaJoinTwins() {
    let joined = false;
    const mergeGroups = keyOf => {
      const groups = new Map();
      for (const c of data.customers) {
        const key = keyOf(c);
        if (!key) continue;
        let list = groups.get(key);
        if (!list) { list = []; groups.set(key, list); }
        list.push(c);
      }
      for (const list of groups.values()) {
        if (list.length < 2) continue;
        list.sort((a, b) => {
          const diff = openwaTwinRank(b) - openwaTwinRank(a);
          if (diff !== 0) return diff;
          const ta = Date.parse(a.createdAt || '') || 0;
          const tb = Date.parse(b.createdAt || '') || 0;
          return ta - tb;
        });
        const keep = list[0];
        for (let i = 1; i < list.length; i += 1) {
          openwaJoin(keep, list[i]);
          joined = true;
        }
      }
    };
    mergeGroups(c => (c.waChat ? (c.account || '') + ' wa:' + c.waChat : ''));
    mergeGroups(c => {
      if (openwaIsGroup(c)) return '';
      const digits = fidPhoneDigits(c.phone);
      return digits.length >= 7 ? (c.account || '') + ' ' + digits : '';
    });
    return joined;
  }

  const openwaFindMessage = (accountId, wa) => {
    for (const c of data.customers) {
      if (c.account !== accountId) continue;
      const m = (data.messages[c.id] || []).find(m => m.wa === wa);
      if (m) return [c, m];
    }
    return [];
  };

  const openwaStripWaDev = jid => String(jid || '').replace(/:\d+(?=@)/, '');
  function openwaIsSelfReaction(a, c, m, e) {
    if (e.fromMe === true) return true;
    const sender = String(e.sender || '').trim();
    if (!sender) return false;
    const isGroup = openwaIsGroup(c);
    const senderDigits = fidPhoneDigits(sender);
    const myDigits = fidPhoneDigits(a?.number || '');
    if (senderDigits && myDigits && senderDigits === myDigits) return true;
    const strippedSender = openwaStripWaDev(sender);
    const strippedChat = openwaStripWaDev(c?.waChat || e.chat || '');
    if (!isGroup && strippedChat && strippedSender !== strippedChat) {
      const custDigits = fidPhoneDigits(c?.phone || '');
      if (!custDigits || senderDigits !== custDigits) return true;
    }
    if (/:\d+@lid$/i.test(sender) && strippedSender !== strippedChat) return true;
    return false;
  }
  function openwaShowReactionAlert({ customer: c, message: m, emoji, snippet = '', senderLabel = '' }) {
    if (!c || !m || !emoji) return;
    let stack = document.getElementById('wa-react-toast-stack');
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'wa-react-toast-stack';
      stack.className = 'wa-react-toast-stack';
      stack.setAttribute('aria-live', 'polite');
      document.body.appendChild(stack);
    }
    const key = `${c.id}:${m.id}`;
    stack.querySelector(`.wa-react-toast[data-react-key="${CSS.escape(key)}"]`)?.remove();
    while (stack.children.length >= 3) stack.firstElementChild?.remove();

    const who = openwaIsGroup(c) && senderLabel ? `${c.name} · ${senderLabel}` : (c.name || c.phone || '客户');
    const actionLabel = m.side === 'out' ? `对你的消息回应了 ${emoji}` : `回应了消息 ${emoji}`;
    const card = document.createElement('div');
    card.className = 'wa-react-toast';
    card.setAttribute('role', 'status');
    card.dataset.reactKey = key;
    card.innerHTML = `
      <span class="wa-react-toast-emoji" aria-hidden="true">${esc(emoji)}</span>
      <div class="wa-react-toast-body">
        <div class="wa-react-toast-title"><strong>${esc(who)}</strong><span>${esc(actionLabel)}</span></div>
        ${snippet ? `<div class="wa-react-toast-quote">「${esc(snippet.slice(0, 72))}」</div>` : ''}
      </div>
      <div class="wa-react-toast-acts">
        <button type="button" class="wa-react-toast-go" data-react-go="1">查看</button>
        <button type="button" class="wa-react-toast-x" data-react-close="1" aria-label="关闭提醒">×</button>
      </div>
    `;
    let timer = 0;
    const dismiss = () => {
      clearTimeout(timer);
      card.classList.add('is-leaving');
      setTimeout(() => card.remove(), 180);
    };
    const arm = () => { clearTimeout(timer); timer = setTimeout(dismiss, 8000); };
    card.addEventListener('mouseenter', () => clearTimeout(timer));
    card.addEventListener('mouseleave', arm);
    card.addEventListener('click', ev => {
      if (ev.target?.closest?.('[data-react-close]')) {
        ev.stopPropagation();
        dismiss();
        return;
      }
      dismiss();
      if (c.lastReaction?.unread) c.lastReaction = { ...c.lastReaction, unread: false };
      fid.waPendingJumpMsg = { id: m.id, wa: m.wa || '' };
      openwaFocusCustomer(c.id);
      setTimeout(() => openwaJumpToMessage(m.id, m.wa || ''), 160);
    });
    stack.appendChild(card);
    arm();
  }

  // Applies one event of the feed to the data. Returns true when something changed.
  function openwaApply(e, { live = false } = {}) {
    const a = data.accounts.find(a => a.id === e.account);
    if (!a) {
      // The number that is being linked right now is recorded when its dialog sees it online. What the feed
      // brings for it before that moment is kept and applied then; the dialog is told to look at once.
      const pair = openwaPairing;
      if (pair?.accountId !== e.account) return false;
      pair.held.push(e);
      if (e.kind === 'state' && e.state === 'online') {
        clearTimeout(pair.timer);
        pair.timer = 0;
        openwaPoll(pair);
      }
      return false;
    }
    if (e.kind === 'state') {
      const changed = openwaSetState(a, e);
      if (e.state === 'online' && openwaPairing?.accountId === e.account) {
        const pair = openwaPairing;
        clearTimeout(pair.timer);
        pair.timer = 0;
        openwaPoll(pair);
      }
      return changed;
    }
    if (e.kind === 'restriction') {
      a.restricted = e.active;
      if (e.active) toast(`WhatsApp 限制了 ${a.name} 的使用，请在手机上查看。`);
      return true;
    }
    if (e.kind === 'outbox') {
      openwaLoadOutbox({ renderAfter: true }).catch(() => {});
      const c = data.customers.find(x => (e.customerId && x.id === e.customerId) || (x.account === a.id && x.waChat === e.chat));
      if (c && e.messageId) {
        const list = data.messages[c.id] ??= conversationMessages(c);
        if (!list.some(m => m.wa === e.messageId)) {
          const sentAt = openwaAfterHandoffAt(list, e.at || Date.now());
          list.push({ id: nextId('m'), side: 'out', text: e.text || '', time: openwaClock(sentAt), at: sentAt, wa: e.messageId, request: e.requestId || '', status: 'sent' });
          list.sort((x, y) => (x.at || 0) - (y.at || 0));
          if (e.text) Object.assign(c, { preview: e.text, last: openwaClock(sentAt), lastAt: sentAt });
          return true;
        }
      }
      return false;
    }
    if (e.kind === 'receipt') {
      const [, m] = openwaFindMessage(a.id, e.id);
      const order = ['sending', 'unknown', 'sent', 'delivered', 'read', 'played'];
      if (!m || m.side !== 'out' || (e.status !== 'failed' && order.indexOf(e.status) <= order.indexOf(m.status))) return false;
      m.status = e.status;
      return true;
    }
    if (e.kind === 'reaction') {
      const [c, m] = openwaFindMessage(a.id, e.id);
      if (!c || !m) return false;
      const isGroup = openwaIsGroup(c);
      const isFromMe = openwaIsSelfReaction(a, c, m, e);
      const actor = isFromMe ? 'me' : openwaStripWaDev(e.sender || e.chat || 'peer');
      const next = m.reactions && typeof m.reactions === 'object' ? { ...m.reactions } : {};
      const prevEmoji = String(next[actor] || '').trim();
      const nextEmoji = String(e.emoji || '').trim();
      if (nextEmoji) next[actor] = nextEmoji;
      else delete next[actor];
      if (Object.keys(next).length) m.reactions = next;
      else delete m.reactions;

      if (!isFromMe && nextEmoji && nextEmoji !== prevEmoji && (m.side === 'out' || !isGroup)) {
        const reactAt = Number(e.at) > 0 ? Number(e.at) : Date.now();
        const snippet = String(openwaSnippet(c, m) || m.text || '[消息]').trim();
        const senderLabel = isGroup ? String(e.senderName || '').trim() : '';
        const visibleHere = openwaIsOpenVisibleChat(c);
        c.lastReaction = {
          emoji: nextEmoji,
          msgId: m.id,
          waId: m.wa || '',
          text: snippet.slice(0, 80),
          at: reactAt,
          side: m.side || 'out',
          actor: senderLabel,
          unread: !visibleHere,
        };
        if (reactAt >= (Number(c.lastAt) || 0)) {
          c.lastAt = reactAt;
          c.last = openwaClock(reactAt);
        }
        if (!visibleHere) {
          c.unread = (Number(c.unread) || 0) + 1;
        }
        openwaFreshReacts.set(`${m.id}|${nextEmoji}`, Date.now() + 3000);
        const recentEnough = live || (Date.now() - reactAt < 10 * 60 * 1000);
        if (recentEnough) {
          openwaShowReactionAlert({ customer: c, message: m, emoji: nextEmoji, snippet, senderLabel });
          if ((!visibleHere || !document.hasFocus()) && !c.muted) {
            const titleWho = isGroup ? (c.name || 'WhatsApp 群聊') : (c.name || '客户');
            const bodyLead = senderLabel ? `${senderLabel} ` : '';
            window.WA_NOTIFY?.notify({
              title: `${titleWho} 回应了 ${nextEmoji}`,
              body: `${bodyLead}${m.side === 'out' ? '对你的消息' : '对消息'}「${snippet.slice(0, 60)}」打了 ${nextEmoji}`,
              tag: `wa-react-${c.id}-${m.id}`,
              onClick: () => {
                if (c.lastReaction?.unread) c.lastReaction = { ...c.lastReaction, unread: false };
                fid.waPendingJumpMsg = { id: m.id, wa: m.wa || '' };
                openwaFocusCustomer(c.id);
                setTimeout(() => openwaJumpToMessage(m.id, m.wa || ''), 160);
              },
            });
          } else if (!c.muted) {
            window.WA_NOTIFY?.playChime?.();
          }
        }
      } else if (!isFromMe && !nextEmoji && c.lastReaction?.msgId === m.id && c.lastReaction?.emoji === prevEmoji) {
        delete c.lastReaction;
      }
      return true;
    }
    if (e.kind === 'revoked' || e.kind === 'edited') {
      const [c, m] = openwaFindMessage(a.id, e.id);
      if (!m) return false;
      if (e.kind === 'revoked') {
        Object.assign(m, { text: m.side === 'out' ? '你撤回了这条消息' : '对方撤回了这条消息', revoked: true, translated: '', type: 'text' });
        for (const field of ['file', 'media', 'transcript', 'translatedTo', 'reactions', 'starred', 'pinnedAt', 'pinUntil', 'pinSynced', 'pinPermanent', 'quoted', 'forwarded']) delete m[field];
      } else {
        Object.assign(m, { text: e.text, edited: true, translated: '' });
        delete m.translatedTo;
      }
      if (openwaLastRealMessage(data.messages[c.id]) === m) {
        c.preview = m.text;
        c.translation = '';
      }
      if (e.kind === 'edited') aiTranslateInbound(c, m);
      return true;
    }
    if ((e.kind !== 'message' && e.kind !== 'chat') || !e.chat) return false;
    const isGroup = Boolean(e.isGroup) || /@g\.us$/.test(String(e.chat || ''));
    let c = data.customers.find(c => c.account === a.id && c.waChat === e.chat)
      || (!isGroup && e.phone ? data.customers.find(c => c.account === a.id && !openwaIsGroup(c) && fidPhoneDigits(c.phone) === e.phone) : null);
    // A message this page sent to a customer who was known by phone number (or @c.us from check-number) comes back
    // under the privacy chat id (@lid) WhatsApp uses for that person: the customer who holds that message is the one
    // of this chat. Also when the message's outcome was open (结果待确认; plan 075), as below.
    if (!c && e.kind === 'message' && e.fromMe) {
      if (!isGroup) c = data.customers.find(x => x.account === a.id && openwaUnresolvedChat(x) && ((data.messages[x.id] || []).some(m => m.side === 'out' && (m.wa ? m.wa === e.id : ['sending', 'unknown'].includes(m.status) && m.text === e.text)) || (typeof aiSendingCandidateInfo === 'function' && aiSendingCandidateInfo(x.id)?.text?.trim() === String(e.text || '').trim())));
    }
    // The same for a file on its way to such a customer: no message of it exists yet, so the customer is the one
    // this number is sending a file to right now.
    if (!c && !isGroup && e.kind === 'message' && e.fromMe && e.type !== 'text') {
      const waiting = data.customers.filter(x => x.account === a.id && openwaUnresolvedChat(x) && openwaFiles.get(x.id)?.sending);
      if (waiting.length === 1) c = waiting[0];
    }
    // A customer who was known by phone number only (or @c.us) learns/upgrades to WhatsApp's real chat id here.
    const named = Boolean(c && !isGroup && c.waChat !== e.chat && (!c.waChat || (/@c\.us$/.test(c.waChat) && /@lid$/.test(e.chat))));
    if (named) c.waChat = e.chat;
    if (c && isGroup) {
      c.isGroup = true;
      if (c.phone) c.phone = '';
    } else if (c && !c.phone && e.phone) {
      c.phone = (String(e.phone).startsWith('+') || String(e.phone).includes('*')) ? String(e.phone) : ('+' + e.phone);
    }
    if (e.kind === 'chat') {
      // A chat that is on the number, found while catching up: never auto-create a 0-message 1:1 customer from
      // sync.chat alone (hold metadata in transient RAM until an actual message arrives); groups still sync normally.
      if (!c && !isGroup) {
        openwaHoldPendingChatMeta(a.id, e.chat, e);
        return false;
      }
      const before = c ? `${c.name}|${c.phone}|${c.unread}|${Boolean(c.pinned)}|${Boolean(c.waPinned)}|${Boolean(c.archived)}|${Boolean(c.waArchived)}|${Boolean(c.muted)}|${Boolean(c.waMuted)}|${Number(c.muteUntil) || 0}` : '';
      c ||= openwaNewCustomer(a, { ...e, history: true });
      openwaApplyChatState(c, e, isGroup);
      return named || before !== `${c.name}|${c.phone}|${c.unread}|${Boolean(c.pinned)}|${Boolean(c.waPinned)}|${Boolean(c.archived)}|${Boolean(c.waArchived)}|${Boolean(c.muted)}|${Boolean(c.waMuted)}|${Number(c.muteUntil) || 0}`;
    }
    const pendingMeta = !c && !isGroup ? openwaTakePendingChatMeta(a.id, e.chat) : null;
    if (!c) {
      c = openwaNewCustomer(a, pendingMeta ? { ...e, name: e.name || pendingMeta.name, phone: e.phone || pendingMeta.phone } : e);
      if (pendingMeta) openwaApplyChatState(c, pendingMeta, false);
    }
    const list = data.messages[c.id] ??= conversationMessages(c);
    // e.status is the receipt the server holds for a message of the number from before the message itself: a
    // receipt that came first found no message here and was left aside.
    const known = e.id && list.find(m => m.wa === e.id);
    if (known) {
      if (!isGroup && e.adReferral && !known.adReferral) {
        known.adReferral = e.adReferral;
        openwaApplyAdReferral(c, e.adReferral);
        if (known.side !== 'out' || !e.status) return true;
      }
      const order = ['sending', 'unknown', 'sent', 'delivered', 'read', 'played'];
      if (known.side !== 'out' || !e.status || order.indexOf(e.status) <= order.indexOf(known.status)) return named;
      known.status = e.status;
      return true;
    }
    const text = e.text || openwaMediaText[e.type] || '[消息]';
    if (e.fromMe) {
      // What this page sent comes back through the feed: it is the message that is still waiting for its answer, or
      // the one whose answer never came (结果待确认: the page was closed while it was on its way, or the answer was
      // lost) — taken for another message, the reply would show twice (plan 075).
      const mine = list.find(m => m.side === 'out' && !m.wa && ['sending', 'unknown'].includes(m.status) && (m.text === e.text || openwaMentionsMatchEcho(m, e.text)));
      if (mine) {
        Object.assign(mine, { wa: e.id, status: e.status || 'sent' });
        if (Array.isArray(e.mentionedIds) && e.mentionedIds.length && !mine.mentionedIds) mine.mentionedIds = e.mentionedIds;
        if (e.quoted && !mine.quoted) mine.quoted = e.quoted;
        if (e.forwarded) mine.forwarded = true;
        if (!isGroup && e.adReferral) {
          mine.adReferral = e.adReferral;
          openwaApplyAdReferral(c, e.adReferral);
        }
        return true;
      }
    }
    const message = { id: nextId('m'), side: e.fromMe ? 'out' : 'in', text, time: openwaClock(e.at), at: e.at, wa: e.id, type: e.type, ...(e.media?.name ? { file: e.media.name } : {}), ...(!isGroup && e.adReferral ? { adReferral: e.adReferral } : {}), ...(e.quoted ? { quoted: e.quoted } : {}), ...(Array.isArray(e.mentionedIds) && e.mentionedIds.length ? { mentionedIds: e.mentionedIds } : {}), ...(e.forwarded ? { forwarded: true } : {}), ...(isGroup && !e.fromMe && e.senderName ? { senderName: e.senderName } : {}), ...(isGroup && !e.fromMe && e.senderPhone ? { senderPhone: e.senderPhone } : {}), ...(isGroup && !e.fromMe && e.author ? { author: e.author } : {}), ...(e.fromMe ? { status: e.status || 'sent' } : {}) };
    if (!isGroup && e.adReferral) openwaApplyAdReferral(c, e.adReferral);
    // A file this page is sending comes through the feed before the server has answered: it is the page's own
    // message, marked like everything the page sends.
    if (e.fromMe && openwaFiles.get(c.id)?.sending && aiLikelyInReadLanguage(message.text, aiSettings().readLanguage)) message.translatedTo = aiSettings().readLanguage;
    const sendingGhost = e.fromMe && typeof aiSendingCandidateInfo === 'function' ? aiSendingCandidateInfo(c.id) : null;
    if (sendingGhost && sendingGhost.text.trim() === String(e.text || '').trim()) message.request = sendingGhost.requestId;
    list.push(message);
    list.sort((x, y) => (x.at || 0) - (y.at || 0));
    if (list.at(-1) === message) Object.assign(c, { preview: text, translation: '', last: message.time, lastAt: e.at });
    // What was fetched while catching up is not news: no unread count of its own, no signal, no translation.
    if (!e.fromMe && !e.history) {
      const closed = !isGroup && lcIsClosed(c);
      const visibleHere = openwaIsOpenVisibleChat(c);
      if (visibleHere) {
        if ((Number(c.unread) || 0) > 0) c.unread = 0;
      } else {
        c.unread = (Number(c.unread) || 0) + 1;
      }
      if (!visibleHere || !document.hasFocus()) {
        const rawBody = openwaSnippet(c, message) || text || '发来了一条新消息';
        const sender = isGroup ? (e.senderName || (e.senderPhone ? '+' + e.senderPhone : '')) : '';
        const body = sender ? `${sender}: ${rawBody}` : rawBody;
        window.WA_NOTIFY?.notify({
          title: isGroup ? (c.name || 'WhatsApp 群聊') : (closed ? `${c.name}（复联来信）` : (c.name || '新客户消息')),
          body,
          tag: 'wa-msg-' + c.id,
          onClick: () => openwaFocusCustomer(c.id),
        });
      }
      if (closed) lcLog(c.id, 'inbound', '已结束跟进的客户主动发来新消息（触发复联信号）');
      if (typeof aiMarkCandidatesStale === 'function') aiMarkCandidatesStale(c.id);
    } else if (e.fromMe && !e.history) {
      if ((Number(c.unread) || 0) > 0) c.unread = 0;
      if (!sendingGhost && typeof aiClearCandidates === 'function') aiClearCandidates(c.id, false);
    }
    if (!e.history && e.type === 'text' && e.text) aiTranslateInbound(c, message);
    return true;
  }

  // Draws the page again after the feed changed the data, without disturbing what is being typed.
  let openwaComposing = false, openwaStale = false;
  document.addEventListener('compositionstart', () => { openwaComposing = true; });
  document.addEventListener('compositionend', () => { openwaComposing = false; if (openwaStale) openwaRefresh(); });
  // A list box in the strips above a conversation (the customer's language, grade, status) that has the focus is
  // being chosen from: drawing the page again would close it under the pointer. A refresh is put off until the
  // choice is made or the list box is left — and for ten seconds at most, so that a list box that merely kept
  // the focus cannot hold new messages back.
  const OPENWA_HOLD_MS = 10000;
  let openwaHold = 0;
  for (const type of ['change', 'focusout']) {
    document.addEventListener(type, event => {
      if (event.target?.tagName === 'SELECT') setTimeout(() => { if (openwaStale) openwaRefresh(); }, 0);
    });
  }
  function openwaFlushStale() {
    if (!openwaStale) return;
    setTimeout(() => {
      if (openwaStale && !document.querySelector('.chat-menu, .msg-action-wrap, #wa-mention-pop:not([hidden])')) openwaRefresh();
    }, 0);
  }
  function openwaRefresh() {
    if (openwaComposing || document.activeElement?.id === 'chat-name-input' || document.querySelector('.chat-menu, .msg-action-wrap, #wa-mention-pop:not([hidden])')) return void (openwaStale = true);
    const chosenFrom = document.activeElement?.tagName === 'SELECT' && document.activeElement.closest('.lc-chat-strip, .source-strip, .composer-tools');
    if (chosenFrom && openwaHold !== -1) {
      openwaHold ||= setTimeout(() => {
        openwaHold = -1;
        if (openwaStale) openwaRefresh();
      }, OPENWA_HOLD_MS);
      return void (openwaStale = true);
    }
    clearTimeout(openwaHold);
    openwaHold = 0;
    openwaStale = false;
    const el = document.activeElement, id = $('#view').contains(el) ? el.id : '';
    const range = id && typeof el.selectionStart === 'number' ? [el.selectionStart, el.selectionEnd] : null;
    const listTop = $('#conversation-list')?.scrollTop;
    const scrListTop = $('#scr-drawer-list')?.scrollTop;
    window.__waIgnoreMenuScrollUntil = Date.now() + 180;
    render();
    if ($('#conversation-list') && listTop) {
      window.__waIgnoreMenuScrollUntil = Date.now() + 180;
      $('#conversation-list').scrollTop = listTop;
    }
    if ($('#scr-drawer-list') && scrListTop) {
      $('#scr-drawer-list').scrollTop = scrListTop;
    }
    const again = id && document.getElementById(id);
    if (again) {
      if (again !== document.activeElement) again.focus({ preventScroll: true });
      if (range && typeof again.setSelectionRange === 'function') again.setSelectionRange(...range);
    }
  }

  const openwaWait = ms => new Promise(resolve => setTimeout(resolve, ms));
  // Reads the feed for as long as the page is open. Another page that opens the sub-site takes the feed over.
  // What is asked first — the server's state, then the feed for this page — is asked again, more slowly each time,
  // until it is answered (plan 074): a server that is restarting, or a moment without network, must not leave the
  // page without new messages until it is reloaded.
  async function openwaListen() {
    let status;
    for (let failures = 0; ;) {
      status = await openwaCall('GET', 'status');
      if (status.status === 200) break;
      if (window.WA_SITE.halted()) return;
      if (status.status === 401) return window.WA_SITE.halt('登录已失效', '请刷新页面后重新登录。');
      failures += 1;
      await openwaWait(Math.min(30000, 1000 * 2 ** failures));
    }
    openwaServer = { configured: Boolean(status.body.configured), reachable: Boolean(status.body.reachable) };
    if (!openwaServer.configured) return render();
    let changed = false;
    // Messages that were on their way when the page was closed: their outcome is open, and sending again is safe.
    for (const list of Object.values(data.messages)) for (const m of list) if (m.status === 'sending') { m.status = 'unknown'; changed = true; }
    if (openwaJoinTwins()) changed = true;
    if (changed) { persist(); openwaRefresh(); }
    for (let failures = 0; ;) {
      const claim = await openwaCall('POST', 'claim', { client: openwaClient });
      if (claim.status === 200) {
        const serverTail = Number(claim.body?.last);
        if (Number.isInteger(serverTail) && serverTail >= 0 && (Number(data.waCursor) || 0) > serverTail) {
          data.waCursor = Math.max(0, serverTail - 500);
          persist();
        }
        break;
      }
      if (window.WA_SITE.halted()) return;
      if (claim.status === 401) return window.WA_SITE.halt('登录已失效', '请刷新页面后重新登录。');
      if (!failures) render();
      failures += 1;
      await openwaWait(Math.min(30000, 1000 * 2 ** failures));
    }
    // First everything that happened while no page was open; then the numbers' states as the server sees them now.
    for (let failures = 0, caughtUp = false; ;) {
      const sentCursor = Number(data.waCursor) || 0;
      const answer = await openwaCall('GET', `events?after=${Number(data.waCursor) || 0}&client=${openwaClient}&wait=${caughtUp ? 25 : 0}`);
      // A page that was stopped (fidelity-boot.js) reads no further: nothing it took in could be saved (plan 072).
      if (window.WA_SITE.halted()) return;
      if (answer.status === 409 && answer.body.error === 'taken-over') return window.WA_SITE.halt('已在其他页面打开', '这个子站刚刚在另一个页面或设备上打开，新消息改由那里接收。需要在本页继续时，请刷新页面。');
      if (answer.status === 401) return window.WA_SITE.halt('登录已失效', '请刷新页面后重新登录。');
      if (answer.status !== 200 || !Array.isArray(answer.body?.events)) {
        openwaConnFail();
        failures += 1;
        await openwaWait(Math.min(30000, 1000 * 2 ** failures));
        continue;
      }
      failures = 0;
      try {
        let applied = false;
        let visibleApplied = false;
        const openCust = ui.view === 'inbox' && fid.chatOpen ? data.customers.find(x => x.id === ui.customer) : null;
        for (const e of answer.body.events) {
          const prevCust = e.kind === 'message' && e.history === true
            ? data.customers.find(x => x.account === e.account && x.waChat === e.chat)
            : null;
          const prevLastAt = prevCust ? Number(prevCust.lastAt) || 0 : -1;
          let changed = false;
          try { changed = openwaApply(e, { live: caughtUp }); } catch {}
          if (changed) {
            applied = true;
            const sameOrder = prevCust && (Number(prevCust.lastAt) || 0) === prevLastAt;
            const silentOtherHistory = e.kind === 'message' && e.history === true && sameOrder && ui.view === 'inbox' && (!openCust || openCust.waChat !== e.chat || openCust.account !== e.account);
            if (!silentOtherHistory) visibleApplied = true;
          }
        }
        if (openwaJoinTwins()) {
          applied = true;
          visibleApplied = true;
          persist();
        }
        if (answer.body.resetCursor === true) {
          const rawTail = Number.isInteger(answer.body.tail) ? answer.body.tail : Number(answer.body.last);
          if (Number.isInteger(rawTail) && rawTail >= 0) {
            const healed = Math.max(0, rawTail - 500);
            if (healed < (Number(data.waCursor) || 0)) {
              data.waCursor = healed;
              persist();
              continue;
            }
          }
        }
        if ((Number(data.waCursor) || 0) < sentCursor) {
          if (applied && visibleApplied) openwaRefresh();
          continue;
        }
        if (answer.body.last > (Number(data.waCursor) || 0)) {
          data.waCursor = answer.body.last;
          persist();
        }
        if (!caughtUp && !answer.body.events.length) {
          caughtUp = true;
          const now = await openwaCall('GET', 'status');
          if (now.status === 200) {
            openwaServer = { configured: true, reachable: Boolean(now.body.reachable) };
            if (now.body.reachable) {
              for (const a of data.accounts) {
                const link = now.body.accounts.find(x => x.account === a.id);
                if (link ? openwaSetState(a, link) : a.linked && openwaSetState(a, { state: 'missing' })) {
                  applied = true;
                  visibleApplied = true;
                }
              }
              if (applied) persist();
              openwaLoadSlotsMeta({ renderAfter: true }).catch(() => {});
              openwaLoadOutbox({ renderAfter: true }).catch(() => {});
              openwaSyncPins(true).catch(() => {});
              openwaCall('POST', 'sync', {}).catch(() => {});
            } else {
              openwaLoadOutbox({ renderAfter: true }).catch(() => {});
            }
          }
          applied = true;
          visibleApplied = true;
        }
        if (applied && visibleApplied) openwaRefresh();
      } catch {
        openwaConnFail();
        failures += 1;
        await openwaWait(Math.min(30000, 1000 * 2 ** failures));
      }
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) openwaSyncPins(true).catch(() => {});
  });
  window.addEventListener('wa-crm-grades-updated', () => {
    waInfoCrmCache.clear();
    if (fid.waInfoOpen && ui.customer) {
      const cur = customer(ui.customer);
      if (cur) waHydrateInfoPane(cur);
    }
  });

  // Refresh smoothly when another device (phone/desktop) updates the same agent sub-site.
  window.addEventListener('wa-remote-synced', () => {
    if (window.WA_SITE.halted()) return;
    if (openwaJoinTwins()) persist();
    if (ui.customer && !data.customers.some(c => c.id === ui.customer)) {
      ui.customer = data.customers[0]?.id || null;
      if (!ui.customer) { ui.mobileChat = false; fid.chatOpen = false; }
    }
    if (ui.view === 'inbox') {
      openwaRefresh();
      return;
    }
    // Outside inbox, skip disruptive redraw while user is editing a form or has a dialog open.
    if ($('#dialog')?.open) return;
    const active = document.activeElement;
    if (active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName) && $('#view')?.contains(active)) return;
    render();
  });
  setInterval(() => {
    if (!document.hidden) openwaSyncPins(true).catch(() => {});
  }, 30000);

  // ---- Account Handoff Migration (old/banned account -> new account with historical divider & media preservation) ----
  function openwaIsWeakCustomerName(raw) {
    const s = String(raw || '').trim();
    if (!s) return true;
    if (/^(?:whatsapp\s*客户|unknown\s*user|未知客户|新客户|客户)$/i.test(s)) return true;
    if (/^\+?\d[\d\s().-]{5,}$/.test(s)) return true;
    // Pure emoji / punctuation without any letters or CJK characters
    if (!/[\p{L}\p{N}]/u.test(s)) return true;
    return false;
  }
  function openwaPickMigratedName(keepName, dropName) {
    const kn = String(keepName || '').trim();
    const dn = String(dropName || '').trim();
    if (!dn) return kn;
    if (!kn) return dn;
    const kWeak = openwaIsWeakCustomerName(kn);
    const dWeak = openwaIsWeakCustomerName(dn);
    if (kWeak && !dWeak) return dn;
    if (!kWeak && !dWeak && dn.length > kn.length && dn.toLowerCase().startsWith(kn.toLowerCase())) return dn;
    return kn;
  }
  function openwaMergeMigratedCustomer(keep, drop, fromAcc, toAcc, insertDivider, now) {
    const order = ['sending', 'unknown', 'failed', 'sent', 'delivered', 'read', 'played'];
    const keepList = data.messages[keep.id] ??= conversationMessages(keep);
    const dropList = data.messages[drop.id] ??= conversationMessages(drop);
    const oldMaxAt = dropList.reduce((mx, m) => (m && m.type !== 'handoff' ? Math.max(mx, Number(m.at) || 0) : mx), 0);
    const newMinAt = keepList.reduce((mn, m) => (m && m.type !== 'handoff' && Number(m.at) > 0 ? Math.min(mn, Number(m.at)) : mn), Infinity);
    const toAccCreatedMs = Date.parse(toAcc?.createdAt || '') || 0;
    const matchedKeepMsgs = new Set();
    for (const m of dropList) {
      if (!m) continue;
      if (m.type === 'handoff') {
        if (!keepList.some(x => x.id === m.id)) keepList.push(m);
        continue;
      }
      // Match by WA message ID regardless of legacyAccount (critical when WhatsApp Change-Number already
      // synced the same history into the new account), with a tight timestamp+side+text fallback.
      let same = m.wa ? keepList.find(x => x && x.type !== 'handoff' && x.wa && x.wa === m.wa) : null;
      if (!same && Number(m.at) > 0) {
        const mt = String(m.text || '').trim();
        const mType = m.type || 'text';
        same = keepList.find(x => x && x.type !== 'handoff' && !matchedKeepMsgs.has(x)
          && x.side === m.side
          && (x.type || 'text') === mType
          && Math.abs((Number(x.at) || 0) - Number(m.at)) <= 2000
          && String(x.text || '').trim() === mt);
      }
      if (!same) keepList.push(m);
      else {
        matchedKeepMsgs.add(same);
        if (order.indexOf(m.status) > order.indexOf(same.status)) same.status = m.status;
        if (m.reactions && typeof m.reactions === 'object') same.reactions = { ...(same.reactions || {}), ...m.reactions };
        if (m.starred) same.starred = true;
        if (m.translated && !same.translated) same.translated = m.translated;
        if (m.translatedTo && !same.translatedTo) same.translatedTo = m.translatedTo;
        if (m.transcript && !same.transcript) same.transcript = m.transcript;
        if (m.mediaAccount && !same.mediaAccount) same.mediaAccount = m.mediaAccount;
        if (m.mediaChat && !same.mediaChat) same.mediaChat = m.mediaChat;
        if (m.legacyAccount && !same.legacyAccount) same.legacyAccount = m.legacyAccount;
      }
    }
    if (insertDivider) {
      // Remove duplicate divider for the same migration pair if re-run
      for (let i = keepList.length - 1; i >= 0; i--) {
        const x = keepList[i];
        if (x?.type === 'handoff' && x.handoff?.fromAccountId === fromAcc.id && x.handoff?.toAccountId === toAcc.id) {
          keepList.splice(i, 1);
        }
      }
      let dividerAt;
      if (Number.isFinite(newMinAt) && newMinAt > oldMaxAt) {
        dividerAt = Math.min(now, newMinAt - 1);
      } else {
        // Phone Change-Number case: keepList already synced old history. Place divider strictly after
        // old-number history (<= boundaryFloor) and strictly before the first genuine new-number message.
        const boundaryFloor = Math.max(oldMaxAt, toAccCreatedMs ? toAccCreatedMs - 60_000 : 0);
        const lastOldAt = keepList.reduce((mx, m) => {
          if (!m || m.type === 'handoff' || m.side === 'sys') return mx;
          const at = Number(m.at) || 0;
          return (at <= boundaryFloor || matchedKeepMsgs.has(m)) ? Math.max(mx, at) : mx;
        }, oldMaxAt);
        const firstNewAt = keepList.reduce((mn, m) => {
          if (!m || m.type === 'handoff' || m.side === 'sys' || matchedKeepMsgs.has(m)) return mn;
          const at = Number(m.at) || 0;
          return at > boundaryFloor ? Math.min(mn, at) : mn;
        }, Infinity);
        if (Number.isFinite(firstNewAt)) {
          dividerAt = firstNewAt > lastOldAt + 1
            ? Math.min(firstNewAt - 1, Math.max(lastOldAt + 1, toAccCreatedMs || (firstNewAt - 1)))
            : (lastOldAt + 1);
        } else {
          dividerAt = lastOldAt > 0 ? Math.max(lastOldAt + 1, toAccCreatedMs || now) : (toAccCreatedMs || now);
        }
      }
      for (const m of keepList) {
        if (!m || m.type === 'handoff' || m.side === 'sys') continue;
        if ((Number(m.at) || 0) < dividerAt && !m.legacyAccount) m.legacyAccount = fromAcc.id;
      }
      keepList.push({
        id: nextId('m'),
        side: 'sys',
        type: 'handoff',
        at: dividerAt,
        time: openwaClock(dividerAt),
        text: `已从旧号「${fromAcc.name}」迁移至新号「${toAcc.name}」`,
        handoff: {
          fromAccountId: fromAcc.id,
          fromAccountName: fromAcc.name,
          fromAccountNumber: fromAcc.number || '',
          toAccountId: toAcc.id,
          toAccountName: toAcc.name,
          toAccountNumber: toAcc.number || '',
          at: dividerAt,
        },
      });
    }
    keepList.sort((x, y) => (x.at || 0) - (y.at || 0));
    const last = openwaLastRealMessage(keepList);
    const mergedOrders = [...(Array.isArray(keep.orders) ? keep.orders : [])];
    const orderKeys = new Set(mergedOrders.map(o => String(o?.number || o?.id || '').trim().toLowerCase()).filter(Boolean));
    for (const o of Array.isArray(drop.orders) ? drop.orders : []) {
      const key = String(o?.number || o?.id || '').trim().toLowerCase();
      if (!key || !orderKeys.has(key)) { mergedOrders.push(o); if (key) orderKeys.add(key); }
    }
    const qual = { demand: '', volume: '', deliveryRegion: '', objection: '', commWindow: '' };
    for (const k of Object.keys(qual)) qual[k] = String(keep.qualification?.[k] || '').trim() || String(drop.qualification?.[k] || '').trim();
    const notes = keep.notes && drop.notes && keep.notes !== drop.notes ? `${keep.notes}\n${drop.notes}` : (keep.notes || drop.notes || '');
    const ackAt = Math.max(Number(keep.ackAt) || 0, Number(drop.ackAt) || 0);
    const refs = [...(Array.isArray(keep.contactRefs) ? keep.contactRefs : [])];
    for (const r of Array.isArray(drop.contactRefs) ? drop.contactRefs : []) {
      if (r?.account && !refs.some(x => x.account === r.account)) refs.push(r);
    }
    if (!refs.some(x => x.account === toAcc.id)) refs.push({ account: toAcc.id, owner: toAcc.owner || ui.persona });
    const keepSource = keep.source && keep.source !== '未知来源' ? keep.source : (drop.source || '未知来源');
    const mergedName = openwaPickMigratedName(keep.name, drop.name);
    const mergedWaName = openwaPickMigratedName(keep.waName, drop.waName);
    const tierRank = t => ({ D: 1, C: 2, B: 3, A: 4, S: 5 }[String(t || '').toUpperCase()] || 0);
    const statusRank = s => ({ '': 0, organic: 1, abandoned: 2, converted: 3 }[String(s || '').toLowerCase()] || 0);
    const mergedTier = tierRank(drop.tier) > tierRank(keep.tier) ? drop.tier : (keep.tier || drop.tier || '');
    const mergedStatus = statusRank(drop.customerStatus) > statusRank(keep.customerStatus) ? drop.customerStatus : (keep.customerStatus || drop.customerStatus || '');
    Object.assign(keep, {
      ...(mergedName ? { name: mergedName, initials: initial(mergedName) } : {}),
      ...(mergedWaName ? { waName: mergedWaName } : {}),
      ...(keep.nameManual || drop.nameManual ? { nameManual: true } : {}),
      unread: Math.max(Number(keep.unread) || 0, Number(drop.unread) || 0),
      star: Boolean(keep.star || drop.star),
      pinned: Boolean(keep.pinned || drop.pinned),
      tags: [...new Set([...(keep.tags || []), ...(drop.tags || [])])],
      ...((keep.groups?.length || drop.groups?.length) ? { groups: [...new Set([...(keep.groups || []), ...(drop.groups || [])])] } : {}),
      notes,
      tier: mergedTier,
      customerStatus: mergedStatus,
      qualification: qual,
      source: keepSource,
      campaign: keep.campaign || drop.campaign || '',
      ad: keep.ad || drop.ad || '',
      ...(keep.adReferral || drop.adReferral ? { adReferral: keep.adReferral || drop.adReferral } : {}),
      language: aiExplicitLanguage(keep) || aiExplicitLanguage(drop),
      contactRefs: refs,
      migratedFrom: { accountId: fromAcc.id, accountName: fromAcc.name, accountNumber: fromAcc.number || '', at: now },
      ...(mergedOrders.length ? { orders: mergedOrders } : {}),
      ...(keep.aiPersona || drop.aiPersona ? { aiPersona: keep.aiPersona || drop.aiPersona } : {}),
      ...(ackAt ? { ackAt } : {}),
      ...(last ? { preview: openwaSnippet(keep, last), translation: last.translated || '', last: last.time || openwaClock(last.at), lastAt: last.at || keep.lastAt || 0 } : {}),
    });
    if (!ui.drafts[keep.id]?.text && ui.drafts[drop.id]?.text) ui.drafts[keep.id] = ui.drafts[drop.id];
    delete ui.drafts[drop.id];
    for (const t of data.tasks) if (t.customer === drop.id) t.customer = keep.id;
    for (const record of data.chatArchives || []) if (record.customerId === drop.id) record.customerId = keep.id;
    if (data.activities[drop.id]) data.activities[keep.id] = [...data.activities[drop.id], ...(data.activities[keep.id] || [])];
    delete data.activities[drop.id];
    delete data.messages[drop.id];
    data.customers = data.customers.filter(x => x !== drop);
    if (ui.customer === drop.id) ui.customer = keep.id;
    if (typeof addActivity === 'function') addActivity(keep.id, `账号换号迁移并合并：旧号「${fromAcc.name}」→ 新号「${toAcc.name}」`);
  }

  async function openwaExecuteMigrate({ fromAcc, toAcc, selectedCustomers, insertDivider, unlinkOld, onProgress }) {
    if (!fromAcc || !toAcc || fromAcc.id === toAcc.id || !selectedCustomers.length) return { ok: false, movedCount: 0 };
    const now = Date.now();
    const targetByPhone = new Map();
    const targetByChat = new Map();
    for (const x of data.customers) {
      if (x.account !== toAcc.id) continue;
      const d = fidPhoneDigits(x.phone);
      if (d.length >= 7 && !targetByPhone.has(d)) targetByPhone.set(d, x);
      if (x.waChat && !targetByChat.has(x.waChat)) targetByChat.set(x.waChat, x);
    }
    let movedCount = 0, mergedCount = 0;
    for (const c of selectedCustomers) {
      if (c.account !== fromAcc.id) continue;
      const msgs = data.messages[c.id] ??= conversationMessages(c);
      for (const m of msgs) {
        if (!m || m.type === 'handoff' || m.side === 'sys') continue;
        if (!m.legacyAccount) m.legacyAccount = fromAcc.id;
        if (!m.mediaAccount && m.wa && openwaMediaShown[m.type] && c.waChat) {
          m.mediaAccount = fromAcc.id;
          m.mediaChat = c.waChat;
        }
        if (m.pinnedAt) m.pinSynced = false;
      }
      const d = fidPhoneDigits(c.phone);
      const twin = (d.length >= 7 ? targetByPhone.get(d) : null) || (c.waChat ? targetByChat.get(c.waChat) : null);
      if (twin) {
        openwaMergeMigratedCustomer(twin, c, fromAcc, toAcc, insertDivider, now);
        mergedCount += 1;
        movedCount += 1;
        continue;
      }
      c.account = toAcc.id;
      delete c.waChat;
      delete c.waPinned;
      delete c.waArchived;
      delete c.waMuted;
      delete c.muteUntil;
      delete c.blocked;
      const refs = Array.isArray(c.contactRefs) ? c.contactRefs : [];
      if (!refs.some(r => r.account === fromAcc.id)) refs.push({ account: fromAcc.id, owner: fromAcc.owner || ui.persona });
      if (!refs.some(r => r.account === toAcc.id)) refs.push({ account: toAcc.id, owner: toAcc.owner || ui.persona });
      c.contactRefs = refs;
      c.migratedFrom = { accountId: fromAcc.id, accountName: fromAcc.name, accountNumber: fromAcc.number || '', at: now };
      if (insertDivider) {
        const lastReal = openwaLastRealMessage(msgs);
        const dividerAt = Math.max((Number(lastReal?.at) || 0) + 1, now);
        msgs.push({
          id: nextId('m'),
          side: 'sys',
          type: 'handoff',
          at: dividerAt,
          time: openwaClock(dividerAt),
          text: `已从旧号「${fromAcc.name}」迁移至新号「${toAcc.name}」`,
          handoff: {
            fromAccountId: fromAcc.id,
            fromAccountName: fromAcc.name,
            fromAccountNumber: fromAcc.number || '',
            toAccountId: toAcc.id,
            toAccountName: toAcc.name,
            toAccountNumber: toAcc.number || '',
            at: now,
          },
        });
      }
      openwaRefreshCustomerLast(c);
      if (d.length >= 7) targetByPhone.set(d, c);
      if (typeof addActivity === 'function') addActivity(c.id, `账号换号迁移：旧号「${fromAcc.name}」→ 新号「${toAcc.name}」`);
      movedCount += 1;
    }
    if (typeof onProgress === 'function') onProgress('正在写入服务器…');
    persist();
    if (typeof window.WA_SITE?.flushNow === 'function') {
      const saved = await window.WA_SITE.flushNow(({ round }) => {
        if (typeof onProgress === 'function') onProgress(`正在保存至服务器（第 ${round} 批）…`);
      });
      if (!saved?.ok) {
        toast(saved?.blocked ? '迁移数据保存被服务器拒绝，请联系管理员。' : '迁移数据尚未完成服务器保存，请稍候待重试完成，切勿立即刷新页面。');
        return { ok: false, movedCount };
      }
    }
    const remainingOnOld = data.customers.filter(x => x.account === fromAcc.id).length;
    let unlinked = false;
    if (unlinkOld && remainingOnOld === 0 && fromAcc.linked) {
      if (typeof onProgress === 'function') onProgress('正在解除旧号绑定…');
      const res = await openwaCall('POST', 'unlink', { account: fromAcc.id });
      if (res.status === 200 || res.status === 404) {
        Object.assign(fromAcc, { state: 'pending', linked: false, linkState: '', lastSync: '已迁出并解绑' });
        unlinked = true;
        persist();
        if (typeof window.WA_SITE?.flushNow === 'function') await window.WA_SITE.flushNow();
      }
    }
    close();
    if (movedCount > 0) openwaOpenChat(toAcc.id);
    else render();
    const parts = [`已迁移 ${movedCount} 位客户至「${toAcc.name}」`];
    if (mergedCount) parts.push(`其中 ${mergedCount} 位已与新号同号会话合并`);
    if (insertDivider) parts.push('已插入历史划分线');
    if (unlinked) parts.push('旧号已解绑');
    toast(parts.join('，') + '。');
    return { ok: true, movedCount, mergedCount, unlinked };
  }

  function openwaOpenMigrateModal(fromAccountId) {
    const fromAcc = openwaVisibleAccount(fromAccountId);
    if (!fromAcc) return;
    const fromCustomers = openwaOrder(myCustomers().filter(c => c.account === fromAcc.id));
    if (!fromCustomers.length) return toast('当前号码下暂无可迁移的客户。');
    const targets = myAccounts()
      .filter(a => a.id !== fromAcc.id)
      .sort((a, b) => Number(b.state === 'online') - Number(a.state === 'online'));
    if (!targets.length) {
      fidDialog(`迁移「${fromAcc.name}」的数据`, `<div class="modal-body wa-msg-modal-body">
        <p class="wa-msg-modal-sub">当前还没有可迁入的目标新号。请先点击「扫码绑定」上线新的 WhatsApp 号码，再把「${esc(fromAcc.name)}」下的 <strong>${fromCustomers.length}</strong> 位客户与历史记录迁入新号。</p>
      </div>`, fidButton('去扫码绑定新号', 'openwaBind', 'QrCode', 'blue') + fidButton('关闭', 'close'));
      const dlg = $('#dialog');
      dlg.classList.remove('wa-list-dialog');
      dlg.classList.add('wa-msg-dialog');
      return;
    }
    const targetCounts = new Map();
    for (const c of myCustomers()) targetCounts.set(c.account, (targetCounts.get(c.account) || 0) + 1);
    const targetOpts = targets.map(a => {
      const st = openwaState(a);
      const cnt = targetCounts.get(a.id) || 0;
      return `<option value="${esc(a.id)}">${esc(a.name)}${a.number ? ` (${esc(a.number)})` : ''} · ${st} · 现有 ${cnt} 会话</option>`;
    }).join('');
    const groupList = Array.isArray(data.chatGroups) ? data.chatGroups : [];
    const groupCounts = new Map();
    let ungroupedCount = 0;
    for (const c of fromCustomers) {
      const gs = Array.isArray(c.groups) ? c.groups.filter(id => groupList.some(g => g.id === id)) : [];
      if (!gs.length) ungroupedCount += 1;
      for (const gid of gs) groupCounts.set(gid, (groupCounts.get(gid) || 0) + 1);
    }
    const groupChipsHTML = [
      ...groupList.filter(g => groupCounts.get(g.id) > 0).map(g =>
        `<label class="wa-mig-gchip"><input type="checkbox" name="mig_group" value="${esc(g.id)}"><span class="wa-list-dot ${esc(g.color || 'crimson')}"></span><span>${esc(g.name)}</span><small>${groupCounts.get(g.id)}</small></label>`
      ),
      ungroupedCount > 0 ? `<label class="wa-mig-gchip"><input type="checkbox" name="mig_group" value="__none__"><span class="wa-list-dot slate"></span><span>未分组</span><small>${ungroupedCount}</small></label>` : '',
    ].filter(Boolean).join('');
    const customerRowsHTML = fromCustomers.map(c => {
      const d = fidPhoneDigits(c.phone);
      const hasPhone = d.length >= 7;
      const msgCount = (data.messages[c.id] || []).filter(m => m && m.type !== 'handoff' && m.side !== 'sys').length;
      const gNames = (Array.isArray(c.groups) ? c.groups : []).map(gid => groupList.find(g => g.id === gid)).filter(Boolean);
      const searchKey = `${c.name || ''} ${c.phone || ''} ${gNames.map(g => g.name).join(' ')}`.toLowerCase();
      return `<label class="wa-mig-row" data-mig-search="${esc(searchKey)}" data-cid="${esc(c.id)}">
        <input type="checkbox" class="wa-list-check wa-mig-check" value="${esc(c.id)}" checked>
        ${avatar(c, 'small')}
        <span class="wa-mig-info">
          <strong>${esc(c.name)}${gNames.slice(0, 2).map(g => `<span class="wa-card-group is-${esc(g.color || 'crimson')}">${esc(g.name)}</span>`).join('')}</strong>
          <small>${hasPhone ? esc(c.phone) : '<em class="wa-mig-nophone">无手机号 · 仅迁历史档案</em>'} · ${msgCount} 条记录</small>
        </span>
      </label>`;
    }).join('');
    const body = `<form id="wa-mig-form" class="wa-msg-modal-form" novalidate>
      <div class="modal-body wa-msg-modal-body wa-mig-body">
        <div class="wa-mig-field">
          <label for="wa-mig-target">迁移到哪个新号</label>
          <select id="wa-mig-target" class="fid-select">${targetOpts}</select>
        </div>
        <div class="wa-mig-field">
          <span>迁移范围</span>
          <div class="wa-mig-modes" role="tablist" aria-label="迁移范围模式">
            <button type="button" class="wa-mig-mode active" data-mig-mode="all">整号全迁 (${fromCustomers.length})</button>
            <button type="button" class="wa-mig-mode" data-mig-mode="group">按分组筛选</button>
            <button type="button" class="wa-mig-mode" data-mig-mode="custom">自定义勾选</button>
          </div>
        </div>
        <div class="wa-mig-group-box" id="wa-mig-group-box" hidden>
          ${groupChipsHTML || '<div class="wa-mig-empty">旧号下的客户暂未设置分组，可切换到「自定义勾选」挑选。</div>'}
        </div>
        <div class="wa-mig-picker" id="wa-mig-picker" hidden>
          <div class="wa-mig-picker-bar">
            <input class="fid-input wa-list-search" id="wa-mig-search" placeholder="搜索客户名称、手机号或分组" aria-label="搜索待迁移客户">
            <button type="button" class="wa-mig-mini-btn" id="wa-mig-sel-all">全选</button>
            <button type="button" class="wa-mig-mini-btn" id="wa-mig-sel-none">清空</button>
          </div>
          <div class="wa-mig-list" id="wa-mig-list">${customerRowsHTML}</div>
        </div>
        <div class="wa-mig-summary" id="wa-mig-summary" role="status"></div>
        <div class="wa-mig-opts">
          <label class="wa-mig-opt"><input type="checkbox" id="wa-mig-divider" checked><span>在每个会话插入<strong>历史记录划分线</strong>（分隔旧号历史与新号对话，旧号已缓存图片/语音保持可看）</span></label>
          ${fromAcc.linked ? `<label class="wa-mig-opt" id="wa-mig-unlink-row"><input type="checkbox" id="wa-mig-unlink"><span>全部客户迁出后，自动解除旧号「${esc(fromAcc.name)}」绑定</span></label>` : ''}
        </div>
      </div>
      <div class="modal-footer wa-msg-modal-foot">
        <button type="button" class="wa-list-cancel" data-action="close">取消</button>
        <button type="submit" class="wa-list-done" id="wa-mig-submit">${icon('ArrowRightLeft')}<span class="wa-mig-submit-label">确认迁移</span></button>
      </div>
    </form>`;
    fidDialog(`换号数据迁移 · ${fromAcc.name}`, body);
    const dlg = $('#dialog');
    dlg.classList.remove('wa-list-dialog');
    dlg.classList.add('wa-msg-dialog', 'wa-mig-dialog');
    paintIcons(dlg);

    const form = $('#wa-mig-form');
    const targetSel = $('#wa-mig-target');
    const groupBox = $('#wa-mig-group-box');
    const pickerBox = $('#wa-mig-picker');
    const searchInput = $('#wa-mig-search');
    const summaryEl = $('#wa-mig-summary');
    const unlinkRow = $('#wa-mig-unlink-row');
    const unlinkBox = $('#wa-mig-unlink');
    const submitBtn = $('#wa-mig-submit');
    let mode = 'all';

    const getChecks = () => [...form.querySelectorAll('.wa-mig-check')];
    const applyGroupSelection = () => {
      const pickedGroups = new Set([...form.querySelectorAll('input[name="mig_group"]:checked')].map(x => x.value));
      for (const box of getChecks()) {
        const c = fromCustomers.find(x => x.id === box.value);
        if (!c) continue;
        const gs = Array.isArray(c.groups) ? c.groups.filter(id => groupList.some(g => g.id === id)) : [];
        box.checked = gs.length ? gs.some(gid => pickedGroups.has(gid)) : pickedGroups.has('__none__');
      }
    };
    const updateSummary = () => {
      const targetId = targetSel.value;
      const targetPhones = new Set(myCustomers().filter(x => x.account === targetId).map(x => fidPhoneDigits(x.phone)).filter(d => d.length >= 7));
      const pickedIds = new Set(getChecks().filter(b => b.checked).map(b => b.value));
      const picked = fromCustomers.filter(c => pickedIds.has(c.id));
      let sendable = 0, mergeable = 0, historyOnly = 0;
      for (const c of picked) {
        const d = fidPhoneDigits(c.phone);
        if (d.length >= 7) {
          sendable += 1;
          if (targetPhones.has(d)) mergeable += 1;
        } else {
          historyOnly += 1;
        }
      }
      summaryEl.innerHTML = `
        <div class="wa-mig-stat"><span>待迁移客户</span><strong>${picked.length} 位</strong></div>
        <div class="wa-mig-stat is-ok"><span>新号直接发信</span><strong>${sendable} 位</strong></div>
        <div class="wa-mig-stat is-info"><span>同号自动合并</span><strong>${mergeable} 位</strong></div>
        ${historyOnly ? `<div class="wa-mig-stat is-warn"><span>无手机号仅迁历史</span><strong>${historyOnly} 位</strong></div>` : ''}
      `;
      if (submitBtn) {
        submitBtn.disabled = picked.length === 0;
        const span = submitBtn.querySelector('.wa-mig-submit-label');
        if (span) span.textContent = picked.length ? `确认迁移（${picked.length} 位）` : '请选择待迁移客户';
      }
      if (unlinkRow && unlinkBox) {
        const allPicked = picked.length === fromCustomers.length;
        unlinkBox.disabled = !allPicked;
        if (!allPicked) unlinkBox.checked = false;
        unlinkRow.classList.toggle('is-disabled', !allPicked);
      }
    };
    const setMode = next => {
      mode = next;
      for (const btn of form.querySelectorAll('.wa-mig-mode')) btn.classList.toggle('active', btn.dataset.migMode === mode);
      groupBox.hidden = mode !== 'group';
      pickerBox.hidden = mode === 'all';
      if (mode === 'all') {
        for (const box of getChecks()) box.checked = true;
      } else if (mode === 'group') {
        applyGroupSelection();
      }
      updateSummary();
    };
    for (const btn of form.querySelectorAll('.wa-mig-mode')) {
      btn.addEventListener('click', () => setMode(btn.dataset.migMode));
    }
    groupBox?.addEventListener('change', () => {
      if (mode === 'group') applyGroupSelection();
      updateSummary();
    });
    pickerBox?.addEventListener('change', updateSummary);
    targetSel?.addEventListener('change', updateSummary);
    searchInput?.addEventListener('input', () => {
      const q = searchInput.value.trim().toLowerCase();
      for (const row of form.querySelectorAll('.wa-mig-row')) row.hidden = Boolean(q && !row.dataset.migSearch.includes(q));
    });
    $('#wa-mig-sel-all')?.addEventListener('click', () => {
      for (const row of form.querySelectorAll('.wa-mig-row')) if (!row.hidden) row.querySelector('.wa-mig-check').checked = true;
      updateSummary();
    });
    $('#wa-mig-sel-none')?.addEventListener('click', () => {
      for (const row of form.querySelectorAll('.wa-mig-row')) if (!row.hidden) row.querySelector('.wa-mig-check').checked = false;
      updateSummary();
    });
    form?.addEventListener('submit', async e => {
      e.preventDefault();
      e.stopPropagation();
      const toAcc = openwaVisibleAccount(targetSel.value);
      const pickedIds = new Set(getChecks().filter(b => b.checked).map(b => b.value));
      const selectedCustomers = fromCustomers.filter(c => pickedIds.has(c.id));
      if (!toAcc || !selectedCustomers.length) {
        toast('请先勾选至少 1 位待迁移客户。');
        return;
      }
      const sp = submitBtn?.querySelector('.wa-mig-submit-label');
      const setLabel = txt => { if (sp) sp.textContent = txt; };
      if (submitBtn) submitBtn.disabled = true;
      setLabel('正在准备迁移…');
      try {
        const useServerAtomicHandoff = mode === 'all' && Boolean($('#wa-mig-divider')?.checked);
        let res;
        if (useServerAtomicHandoff) {
          setLabel('正在执行服务端原子无损交接…');
          const apiRes = await openwaCall('POST', 'handoff-account', {
            fromAccount: fromAcc.id,
            toAccount: toAcc.id,
          });
          if (apiRes.status === 200 && apiRes.body?.ok) {
            if (Boolean(unlinkBox?.checked && !unlinkBox.disabled) && fromAcc.linked) {
              await openwaCall('POST', 'unlink', { account: fromAcc.id }).catch(() => {});
            }
            if (typeof window.WA_SITE?.reloadFullData === 'function') {
              const fresh = await window.WA_SITE.reloadFullData();
              if (fresh?.data) Object.assign(data, fresh.data);
            }
            close();
            openwaOpenChat(toAcc.id);
            toast(`服务端原子无损交接完成：合并 ${apiRes.body.merged || 0} 位、平移 ${apiRes.body.moved || 0} 位，待发队列自动切流 ${apiRes.body.outboxRerouted || 0} 条。`);
            res = { ok: true };
          } else {
            res = await openwaExecuteMigrate({
              fromAcc,
              toAcc,
              selectedCustomers,
              insertDivider: Boolean($('#wa-mig-divider')?.checked),
              unlinkOld: Boolean(unlinkBox?.checked && !unlinkBox.disabled),
              onProgress: setLabel,
            });
          }
        } else {
          res = await openwaExecuteMigrate({
            fromAcc,
            toAcc,
            selectedCustomers,
            insertDivider: Boolean($('#wa-mig-divider')?.checked),
            unlinkOld: Boolean(unlinkBox?.checked && !unlinkBox.disabled),
            onProgress: setLabel,
          });
        }
        if (!res?.ok && submitBtn) {
          submitBtn.disabled = false;
          setLabel('重试保存迁移');
        }
      } catch (err) {
        console.error('openwa migrate failed', err);
        if (submitBtn) submitBtn.disabled = false;
        setLabel('重试迁移');
        toast('迁移过程出现异常，请稍后重试。');
      }
    });
    updateSummary();
  }

  Object.assign(fidActions, {
    openwaMigrate: id => openwaOpenMigrateModal(id),
    openwaBind:id=>{
      const a = openwaVisibleAccount(id);
      if (id && a?.state !== 'pending') return;
      openwaBeginPairing('bind',a);
    },
    openwaBindSlot: slot => {
      if (!slot) return;
      openwaBeginPairing('bind', null, { targetSlot: slot });
    },
    openwaReconnectExisting: id => {
      if (!id) return;
      close();
      openwaReconnect(id);
    },
    openwaMigrateSlotAsk: id => {
      const a = openwaVisibleAccount(id);
      if (!a || a.state === 'pending') return;
      fidConfirm(
        '迁至独立容器',
        `将号码「${a.name}」从历史共容容器迁出到独立 OpenWA 容器？\n\n全部聊天记录、客户档案与标签都会原样保留；迁移完成后仅需该号码重新扫码 1 次即可恢复收发（如暂无空闲槽位将在配额内自动拉起新容器）。`,
        'openwaMigrateSlotDo',
        id
      );
    },
    openwaMigrateSlotDo: id => {
      const a = openwaVisibleAccount(id);
      if (!a) return;
      close();
      openwaBeginPairing('migrate-slot', a);
    },
    openwaReleaseSlotAsk: slot => {
      if (!slot || slot === '1') return;
      const num = String(slot).replace(/^s/i, '');
      fidConfirm(
        '释放闲置独立容器',
        `确认释放闲置的「独立容器 #${num}」？\n释放后将回收该容器占用的服务器内存，同时清除该槽位的代理配置；日后绑定新号时可在配额内自动重新创建。`,
        'openwaReleaseSlotDo',
        slot
      );
    },
    openwaReleaseSlotDo: async slot => {
      if (!slot || slot === '1') return;
      close();
      toast('正在释放闲置容器…');
      const res = await openwaAuthSlotsCall('POST', '/remove', { slot });
      if (res.status !== 200) return toast(openwaProblem(res));
      toast(`独立容器 #${String(slot).replace(/^s/i, '')} 已释放。`);
      await openwaLoadSlotsMeta({ renderAfter: true });
    },
    openwaRefreshSlotsBtn: async () => {
      await openwaLoadSlotsMeta({ renderAfter: true });
      toast('已刷新容器与连接状态。');
    },
    openwaRetry:()=>{
      const pair = openwaPairing;
      if (pair?.phase !== 'error') return;
      Object.assign(pair, { phase: 'starting', provisionMsg: '', qr: '', error: '', scanSince: 0, qrAt: 0, startedAt: Date.now(), pollErrors: 0 });
      openwaShowPairing();
      openwaRequestLink(pair);
    },
    openwaOpenChat,
    openwaReturnToChat:id=>{
      if (ui.view !== 'inbox' || !fid.chatOpen) return openwaOpenChat(id);
      close();
      render();
      $('#composer-text')?.focus({preventScroll:true});
    },
    connect:openwaReconnect,
    openwaUnlinkAsk:id=>{
      const a = openwaVisibleAccount(id);
      if (a && a.state !== 'pending') fidConfirm('解除绑定', `解除「${a.name}」与 WhatsApp 的关联？聊天记录会保留，之后可以重新扫码绑定。`, 'openwaUnlink', id);
    },
    openwaUnlink:async id=>{
      const a = openwaVisibleAccount(id);
      if (!a) return;
      close();
      const answer = await openwaCall('POST', 'unlink', { account: id });
      if (answer.status !== 200 && answer.status !== 404) return toast(openwaProblem(answer));
      Object.assign(a, { state: 'pending', linked: false, linkState: '', lastSync: '已解除绑定' });
      persist();
      openwaLoadSlotsMeta({ renderAfter: true }).catch(() => {});
      render();
      toast('已解除绑定。');
    },
    openwaResend:id=>{
      const c = selectedCustomer(), m = c && (data.messages[c.id] || []).find(m => m.id === id);
      if (!openwaCanResend(m)) return;
      if (account(c.account)?.state !== 'online') return toast('号码尚未连接，暂时不能重试。');
      openwaPrepareResend(m);
      persist();
      openwaRefresh();
      openwaDeliver(c, m);
    },
    openwaResendNoQuote:id=>{
      const c = selectedCustomer(), m = c && (data.messages[c.id] || []).find(m => m.id === id);
      if (!openwaCanResend(m)) return;
      if (account(c.account)?.state !== 'online') return toast('号码尚未连接，暂时不能重试。');
      delete m.quoted;
      openwaPrepareResend(m);
      persist();
      openwaRefresh();
      openwaDeliver(c, m);
    },
    openwaOutboxRetry: async id => {
      if (!id) return;
      const res = await openwaCall('POST', 'outbox/retry', { id });
      await openwaLoadOutbox({ renderAfter: true });
      if (res.status === 200 && res.body?.delivered) toast('待发消息已成功发出！');
      else toast('管道尚未恢复，消息仍保留在 SCRM 待发队列中。');
    },
    openwaOutboxReroute: async (id, btn) => {
      const targetAccount = btn?.dataset?.target || myAccounts().find(x => x.state === 'online')?.id || '';
      if (!id || !targetAccount) return toast('当前没有可用的在线备用号。');
      const res = await openwaCall('POST', 'outbox/retry', { id, targetAccount });
      await openwaLoadOutbox({ renderAfter: true });
      if (res.status === 200 && res.body?.delivered) toast('已切换在线号码并发送成功！');
      else toast('已切换目标号码至待发队列，待连接稳定后自动发送。');
    },
    openwaOutboxCancel: async id => {
      if (!id) return;
      const res = await openwaCall('POST', 'outbox/cancel', { id });
      if (res.status === 200) {
        await openwaLoadOutbox({ renderAfter: true });
        toast('已取消该条待发消息。');
      }
    },
    openwaFallbackEmail: (id, btn) => {
      const c = data.customers.find(x => x.id === id) || selectedCustomer();
      const draftTxt = btn?.dataset?.obxText || ($('#composer-text')?.value || '').trim();
      if (draftTxt && navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(draftTxt).catch(() => {});
      }
      if (c && typeof window.WA_CRM_V2?.openForLocalCustomer === 'function') {
        window.WA_CRM_V2.openForLocalCustomer(c, { tab: 'email' });
        if (draftTxt) toast('已打开客户邮件面板，草稿内容已复制到剪贴板可直接粘贴发送。');
      } else {
        navigate('emails');
        if (draftTxt) toast('已切换至邮件管理，草稿内容已复制到剪贴板。');
      }
    },
    openwaAttach:()=>{
      if (openwaIsMobile()) {
        openwaEmojiClose();
        mobComposerTray = !mobComposerTray;
        const tray = $('#mob-composer-tray');
        if (tray) {
          tray.hidden = !mobComposerTray;
          tray.classList.toggle('is-open', mobComposerTray);
          const plusBtn = $('.composer-input [data-action="openwaAttach"]');
          if (plusBtn) plusBtn.setAttribute('aria-expanded', mobComposerTray ? 'true' : 'false');
          if (mobComposerTray) { $('#composer-text')?.blur(); requestAnimationFrame(openwaShowEnd); }
        } else {
          render();
        }
        return;
      }
      $('#openwa-file')?.click();
    },
    openwaPickFile:()=>$('#openwa-file')?.click(),
    mobToggleCrm:()=>{
      mobCrmOpen = !mobCrmOpen;
      render();
    },
    openwaEmoji:(_, btn)=>{
      if (mobComposerTray) {
        mobComposerTray = false;
        const tray = $('#mob-composer-tray');
        if (tray) { tray.hidden = true; tray.classList.remove('is-open'); }
      }
      openwaEmojiOpen({ mode: 'composer', anchor: btn });
    },
    openwaCancelReply:()=>openwaCancelReply(),
    openwaShowStarred:id=>openwaShowStarred(id),
    openwaGroupInfo:id=>openwaOpenGroupInfo(id),
    waOrderPoster: (id) => {
      const c = (id && customer(id)) || selectedCustomer();
      if (!c || openwaIsGroup(c)) return;
      if (mobComposerTray) {
        mobComposerTray = false;
        const tray = $('#mob-composer-tray');
        if (tray) { tray.hidden = true; tray.classList.remove('is-open'); }
      }
      if (typeof window.WA_CRM_V2?.openOrderPosterForChat === 'function') {
        window.WA_CRM_V2.openOrderPosterForChat(c);
      } else {
        toast('履约出图模块尚未加载，请刷新页面重试。');
      }
    },
    waInsertMention: () => {
      const c = selectedCustomer(), box = $('#composer-text');
      if (!c || !openwaIsGroup(c) || !box) return;
      const start = typeof box.selectionStart === 'number' ? box.selectionStart : box.value.length;
      const end = typeof box.selectionEnd === 'number' ? box.selectionEnd : start;
      const prevCh = start > 0 ? box.value[start - 1] : '';
      const prefix = prevCh && !/[\s\u3000(\[（【]/.test(prevCh) ? ' @' : '@';
      box.value = box.value.slice(0, start) + prefix + box.value.slice(end);
      const pos = start + prefix.length;
      box.focus({ preventScroll: true });
      try { box.setSelectionRange(pos, pos); } catch {}
      box.dispatchEvent(new Event('input', { bubbles: true }));
      openwaMentionRender();
    },
    openwaToggleBlock:id=>openwaToggleBlock(id),
    openwaImportWaLabels:()=>openwaImportWaLabels('group'),
    openwaImportWaLabelsToTags:()=>openwaImportWaLabels('tag'),
    waToggleInfoPane: () => {
      fid.waInfoOpen = !fid.waInfoOpen;
      if (fid.waInfoOpen) {
        fid.waScriptsOpen = false;
        if (!fid.waInfoTab) fid.waInfoTab = 'info';
      }
      render();
    },
    waInfoClose: () => {
      fid.waInfoOpen = false;
      render();
    },
    waInfoTab: id => {
      fid.waInfoTab = id || 'info';
      render();
    },
    waInfoToggleMedia: () => {
      fid.waInfoMediaOpen = !fid.waInfoMediaOpen;
      render();
    },
    waInfoMediaTab: id => {
      fid.waInfoMediaTab = id || 'media';
      fid.waInfoMediaOpen = true;
      render();
    },
    waInfoSaveNote: id => {
      const c = customer(id);
      const inp = document.getElementById('wa-info-note-input');
      if (!c || !inp) return;
      c.notes = inp.value.trim();
      c.updatedAt = new Date().toISOString();
      persist();
      toast('备注已保存');
    },
    waInfoOpenFullProfile: async id => {
      const c = customer(id);
      if (!c) return;
      const found = await window.WA_CRM_V2?.lookupByIdentity?.({ phone: c.phone || '', email: c.email || '', legacyId: c.id });
      if (found?.id) window.WA_CRM_V2.open(found.id);
      else fidActions.profile?.(id);
    },
    waClearSearch: () => {
      ui.query = '';
      const inp = document.getElementById('conversation-search');
      if (inp) {
        inp.value = '';
        openwaHandleSearchInput(inp, null);
        inp.focus({ preventScroll: true });
      } else {
        render();
      }
    },
    waToggleHideTrans: () => {
      const box = $('#messages');
      let wasAtEnd = true;
      let anchorId = '';
      let anchorOffset = 0;
      if (box) {
        wasAtEnd = box.scrollHeight - box.clientHeight - box.scrollTop <= 40;
        if (!wasAtEnd) {
          for (const row of box.querySelectorAll('.message-row[data-msg-id]')) {
            if (row.offsetTop + row.offsetHeight > box.scrollTop + 4) {
              anchorId = row.dataset.msgId || '';
              anchorOffset = row.offsetTop - box.scrollTop;
              break;
            }
          }
        }
      }
      fid.waHideTranslations = !fid.waHideTranslations;
      if (fid.waHideTranslations) {
        if (openwaMsgSelect.active) {
          openwaMsgSelect.active = false;
          openwaMsgSelect.customerId = '';
          openwaMsgSelect.ids.clear();
        }
        $('#toast')?.classList.remove('show');
      }
      render();
      requestAnimationFrame(() => {
        const nextBox = $('#messages');
        if (!nextBox) return;
        if (wasAtEnd) {
          nextBox.scrollTop = nextBox.scrollHeight;
        } else if (anchorId) {
          const targetRow = [...nextBox.querySelectorAll('.message-row[data-msg-id]')].find(r => r.dataset.msgId === anchorId);
          if (targetRow) nextBox.scrollTop = Math.max(0, targetRow.offsetTop - anchorOffset);
        }
        openwaNoteEnd();
      });
      if (!fid.waHideTranslations) toast('已恢复译文显示');
    },
    waToggleChatSearch: () => {
      fid.waChatSearchOpen = !fid.waChatSearchOpen;
      if (!fid.waChatSearchOpen) {
        fid.waChatSearchQuery = '';
        fid.waPendingJumpMsg = null;
      } else {
        fid.waChatSearchIdx = null;
      }
      render();
      if (fid.waChatSearchOpen) setTimeout(() => document.getElementById('wa-inchat-search-input')?.focus({ preventScroll: true }), 20);
    },
    waChatSearchStep: dir => waApplyInChatSearch(Number(dir) || 1),
    waHeaderMenuToggle: (_, btn) => {
      const existing = document.querySelector('.wa-list-popover[data-header-menu]');
      waListMenuClose();
      if (existing) return;
      const pop = document.createElement('div');
      pop.className = 'wa-list-popover chat-menu';
      pop.dataset.headerMenu = '1';
      pop.setAttribute('role', 'menu');
      const unreadN = Number(btn?.dataset?.unread || 0);
      const archN = Number(btn?.dataset?.archived || 0);
      pop.innerHTML =
        `<button type="button" class="chat-menu-item" data-action="waEnterSelect">${icon('CheckCircle2')}选择对话（批量管理）</button>`
        + `<button type="button" class="chat-menu-item" data-action="conversationFilter" data-id="${ui.conversationFilter === 'archived' ? 'all' : 'archived'}">${icon('Archive')}${ui.conversationFilter === 'archived' ? '返回全部对话' : `已归档对话${archN ? ` (${archN})` : ''}`}</button>`
        + (unreadN ? `<button type="button" class="chat-menu-item" data-action="fidClearAllUnread">${icon('CheckCheck')}清空当前未读 (${unreadN})</button>` : '')
        + `<button type="button" class="chat-menu-item" data-action="openwaImportWaLabels">${icon('Tags')}同步 WA Business 标签</button>`;
      document.body.append(pop);
      paintIcons(pop);
      waPlacePopover(pop, btn);
    },
    removeAttachment:id=>{
      const c = selectedCustomer(), held = c && openwaFiles.get(c.id);
      if (!held || held.sending || !held.list[Number(id)]) return;
      openwaDetach(c.id, held.list[Number(id)]);
      openwaShowFile(c);
    },
  });

  openwaDialog.addEventListener('close', () => {
    if (openwaDialog.open || !openwaPairing) return;
    openwaAbandon(openwaPairing);
    openwaPairing = null;
  });
  addEventListener('pagehide', () => {
    if (openwaPairing && !openwaPairing.done) openwaStopScan(openwaPairing.accountId, { keepalive: true });
  });
  document.addEventListener('input', event => {
    if (event.target?.id === 'wa-inchat-search-input') {
      fid.waChatSearchQuery = event.target.value;
      fid.waChatSearchIdx = null;
      waApplyInChatSearch(0);
    }
  });
  document.addEventListener('click', event => {
    const convBtn = event.target.closest?.('.conversation[data-action="openConversation"]');
    if (convBtn && !event.target.closest('[data-chat-menu-trigger]') && !fid.waSelectMode) {
      const jumpId = convBtn.dataset.jumpMsg || '';
      const jumpWa = convBtn.dataset.jumpWa || '';
      const searchQ = convBtn.dataset.searchQ || '';
      if ((jumpId || jumpWa) && searchQ) {
        fid.waChatSearchOpen = true;
        fid.waChatSearchQuery = searchQ;
        fid.waChatSearchIdx = null;
        fid.waPendingJumpMsg = { id: jumpId, wa: jumpWa };
      } else {
        fid.waChatSearchOpen = false;
        fid.waChatSearchQuery = '';
        fid.waChatSearchIdx = null;
        fid.waPendingJumpMsg = null;
        const targetCust = customer(convBtn.dataset.id);
        if (targetCust?.lastReaction?.unread) {
          targetCust.lastReaction = { ...targetCust.lastReaction, unread: false };
        }
      }
    }
  }, true);
  document.addEventListener('click', event => {
    const headPerson = !openwaIsMobile() && event.target.closest?.('.fid-wa .chat-heading .chat-person, .fid-wa .chat-heading > .avatar');
    if (headPerson && !event.target.closest('button, a, select, input')) {
      const c = selectedCustomer();
      if (c) {
        fid.waInfoOpen = !fid.waInfoOpen;
        if (fid.waInfoOpen) {
          fid.waScriptsOpen = false;
          if (!fid.waInfoTab) fid.waInfoTab = 'info';
        }
        render();
        return;
      }
    }
    if (event.target.closest?.('[data-action="refreshUI"]') && openwaServer?.configured) {
      openwaCall('POST', 'sync', {}).catch(() => {});
    }
  });

  // ---- WhatsApp-aligned auto-read, dynamic tab unread badge & due-task desktop alerts ----
  function openwaIsOpenVisibleChat(c) {
    if (!c || ui.view !== 'inbox' || !fid.chatOpen) return false;
    if (matchMedia('(max-width:760px)').matches && !ui.mobileChat) return false;
    if (selectedCustomer() !== c) return false;
    if (document.visibilityState !== 'visible') return false;
    const box = $('#messages');
    if (box && box.dataset.customer === c.id) {
      return box.scrollHeight - box.clientHeight - box.scrollTop <= 180;
    }
    return true;
  }
  // Full-featured mobile chat tools sheet (replaces desktop right tool-rail & header group/tag pills on phones).
  openChatTools = function(id) {
    const c = customer(id);
    if (!c) return;
    const sid = esc(id);
    const starCount = (data.messages[c.id] || []).filter(m => m.starred && !m.revoked).length;
    if (openwaIsGroup(c)) {
      modal('群聊工具', `<div class="modal-body"><div class="mobile-tool-menu">
        <button type="button" data-action="waOpenScriptsFromMobile">${icon('MessageSquareText')}话术库</button>
        <button type="button" data-action="openwaGroupInfo" data-id="${sid}">${icon('UsersRound')}群成员与群简介</button>
        <button type="button" data-action="openwaShowStarred" data-id="${sid}">${icon('Star')}星标消息${starCount ? ` (${starCount})` : ''}</button>
        <a href="/numbers" data-nav="numbers">${icon('Smartphone')}号码管理</a>
      </div></div>`);
      return;
    }
    modal('会话工具', `<div class="modal-body"><div class="mobile-tool-menu">
      <button type="button" data-action="waOpenScriptsFromMobile">${icon('MessageSquareText')}话术库</button>
      <button type="button" data-action="profile" data-id="${sid}">${icon('ContactRound')}客户档案</button>
      <button type="button" data-action="waAssignGroups" data-id="${sid}">${icon('Layers')}客户分组</button>
      <button type="button" data-action="assignTags" data-id="${sid}">${icon('Tags')}客户标签</button>
      <button type="button" data-action="followup" data-id="${sid}">${icon('CalendarPlus')}安排跟进</button>
      <button type="button" data-action="openwaShowStarred" data-id="${sid}">${icon('Star')}星标消息${starCount ? ` (${starCount})` : ''}</button>
      <button type="button" data-action="profileNote" data-id="${sid}">${icon('NotebookPen')}客户备注</button>
      <button type="button" data-action="fidArchiveOpen" data-id="${sid}">${icon('Archive')}移入聊天记录</button>
      <button type="button" data-action="openwaToggleBlock" data-id="${sid}">${icon('Ban')}${c.blocked ? '取消拉黑' : '拉黑联系人'}</button>
      <a href="/numbers" data-nav="numbers">${icon('Smartphone')}号码管理</a>
    </div></div>`);
  };
  function openwaFocusCustomer(customerId) {
    const c = customer(customerId);
    if (!c || !myCustomers().includes(c)) return;
    if (ui.account !== 'all' && ui.account !== c.account) ui.account = 'all';
    if (openwaIsGroup(c)) ui.conversationFilter = 'groups';
    else if (ui.conversationFilter === 'groups') ui.conversationFilter = 'all';
    ui.customer = c.id;
    ui.mobileChat = true;
    fid.waTab = 'chat';
    fid.chatOpen = true;
    if ((Number(c.unread) || 0) > 0 || c.lastReaction?.unread) {
      c.unread = 0;
      if (c.lastReaction?.unread) c.lastReaction = { ...c.lastReaction, unread: false };
      persist();
    }
    navigate('inbox', 'push', { customerId: c.id });
    openwaSyncBadges();
    requestAnimationFrame(openwaShowEnd);
  }
  function openwaRenderMobileShell(unreadChats) {
    const titleEl = $('#mobile-header-title');
    if (titleEl) titleEl.textContent = views[ui.view] || 'WA Desk';
    const bar = $('#mobile-bottom-nav');
    if (!bar) return;
    const dueCount = myTasks().filter(t => !t.done).length;
    const moreViews = ['emails', 'numbers', 'tags', 'tag-stats', 'chat-records', 'materials', 'prices', 'ai', 'team', 'members'];
    const tab = (id, label, glyph, badge = 0) => {
      const active = ui.view === id;
      const badgeHTML = badge > 0 ? `<em class="mob-nav-badge">${badge > 99 ? '99+' : badge}</em>` : '';
      return `<button type="button" class="mob-nav-item${active ? ' active' : ''}" data-mobile-nav="${id}" aria-current="${active ? 'page' : 'false'}"><span class="mob-nav-ico">${icon(glyph)}${badgeHTML}</span><span>${label}</span></button>`;
    };
    const moreActive = moreViews.includes(ui.view);
    bar.innerHTML = tab('dashboard', '概览', 'LayoutDashboard')
      + tab('customers', '客户', 'ContactRound')
      + tab('followups', '跟进', 'ClipboardList', dueCount)
      + tab('inbox', '会话', 'MessageCircle', unreadChats)
      + `<button type="button" class="mob-nav-item${moreActive ? ' active' : ''}" data-action="toggleSidebar" aria-label="更多功能菜单"><span class="mob-nav-ico">${icon('Menu')}</span><span>更多</span></button>`;
    paintIcons(bar);
  }
  document.addEventListener('click', event => {
    const btn = event.target.closest?.('[data-mobile-nav]');
    if (!btn) return;
    event.preventDefault();
    const target = btn.dataset.mobileNav;
    if (target === 'inbox') {
      ui.mobileChat = false;
      fid.chatOpen = false;
      fid.waTab = 'chat';
      navigate('inbox', 'push', { listOnly: true });
      return;
    }
    navigate(target);
  });
  function openwaSyncBadges() {
    const unreadChats = myCustomers().filter(c => !c.archived && !openwaIsGroup(c) && (Number(c.unread) || 0) > 0).length;
    window.WA_NOTIFY?.setBadge(unreadChats, { baseTitle: 'WA Desk SCRM', tone: 'unread' });
    document.querySelectorAll('[data-wa-inbox-badge]').forEach(el => {
      el.textContent = unreadChats > 99 ? '99+' : (unreadChats ? String(unreadChats) : '');
      el.hidden = unreadChats <= 0;
    });
    openwaRenderMobileShell(unreadChats);
  }
  function openwaMarkActiveRead() {
    if (ui.view !== 'inbox' || !fid.chatOpen || document.visibilityState !== 'visible') return;
    if (matchMedia('(max-width:760px)').matches && !ui.mobileChat) return;
    const c = selectedCustomer();
    if (!c || (!(Number(c.unread) || 0) && !c.lastReaction?.unread)) return;
    c.unread = 0;
    if (c.lastReaction?.unread) c.lastReaction = { ...c.lastReaction, unread: false };
    persist();
    openwaSyncBadges();
    openwaRefresh();
    openwaSetReadState(c, false, { silent: true });
  }
  window.addEventListener('focus', () => {
    openwaSnapBottomOnFocus();
    openwaMarkActiveRead();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      openwaSnapBottomOnFocus();
      openwaMarkActiveRead();
    }
  });
  document.addEventListener('pointerdown', event => {
    if (event.button === 0 && event.target.closest?.('.chat-pane')) openwaMarkActiveRead();
  }, true);
  document.addEventListener('focusin', event => {
    if (event.target?.id === 'composer-text') openwaMarkActiveRead();
  });

  const openwaRenderForBadges = render;
  render = function() {
    openwaRenderForBadges();
    openwaSyncBadges();
  };

  const openwaNotifiedTasks = new Set();
  let openwaTaskNotifyBooted = false;
  function openwaCheckDueTaskNotify() {
    if (window.WA_SITE?.halted?.()) return;
    const nowMs = Date.now();
    const tasks = Array.isArray(data.tasks) ? data.tasks : [];
    for (const t of tasks) {
      if (!t || t.done || !t.id || !t.due) continue;
      const dueMs = typeof lcTaskStartMs === 'function' ? lcTaskStartMs(t.due) : Date.parse(t.due);
      if (!Number.isFinite(dueMs)) continue;
      if (!openwaTaskNotifyBooted) {
        // On page boot, skip stale tasks already past due by > 10 minutes so reload never spams old alerts.
        if (dueMs < nowMs - 10 * 60 * 1000) { openwaNotifiedTasks.add(t.id); continue; }
      }
      if (dueMs <= nowMs && !openwaNotifiedTasks.has(t.id)) {
        openwaNotifiedTasks.add(t.id);
        const c = customer(t.customer);
        window.WA_NOTIFY?.notify({
          title: `跟进提醒 · ${c?.name || '客户待办'}`,
          body: t.title || '有一项计划跟进已到时间',
          tag: 'wa-task-' + t.id,
          urgent: t.priority === 'high',
          onClick: () => navigate('followups'),
        });
      }
    }
    openwaTaskNotifyBooted = true;
  }
  setTimeout(openwaCheckDueTaskNotify, 4000);
  setInterval(openwaCheckDueTaskNotify, 60000);
  setTimeout(openwaSyncBadges, 0);
  setTimeout(openwaListen, 0);
