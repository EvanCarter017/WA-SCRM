  // Standalone High-Frequency Scripts Library (public zone + employee folders) backed by /api/site/scripts*.
  // Partition & write rules match materials library 1-to-1, while UX is tailored for rapid search,
  // bilingual CN/EN preview, pin/frequency ranking, floating composer picker (WhatsApp & Email), and "/" slash trigger.
  const scrStore = {
    loaded: false,
    loading: false,
    error: '',
    etag: '',
    version: 0,
    myZone: 'public',
    myZoneName: '',
    canManageAll: false,
    zones: [],
    groups: [],
    items: [],
  };
  const scrView = {
    zone: 'public',
    group: '',
    query: '',
    onlyPinned: false,
    selection: new Set(),
    popOpen: false,
    popZone: 'all',
    popGroup: '',
    popQuery: '',
    popOnlyPinned: false,
    popIdx: 0,
    popCtx: null, // { mode: 'wa' | 'email', customerName, repName, storeName, onInsert, onSend, anchorEl }
    slashOpen: false,
    slashQuery: '',
    slashIdx: 0,
  };
  ui.pageSizes.scripts ||= 30;

  const scrZoneInfo = id => scrStore.zones.find(z => z.id === id) || null;
  const scrCanEditZone = id => Boolean(scrZoneInfo(id)?.editable);
  const scrEditableZones = () => scrStore.zones.filter(z => z.editable);
  const scrZoneLabel = id => {
    const z = scrZoneInfo(id);
    if (!z) return id === 'public' ? '公共话术区' : id;
    return z.kind === 'public' ? '公共区' : z.isMine ? '我的话术' : z.ownerName;
  };
  const scrGroupName = gid => {
    if (!gid) return '未分组';
    return scrStore.groups.find(g => g.id === gid)?.name || '未分组';
  };

  function scrErrorText(code) {
    return ({
      forbidden: '无权修改该员工话术区（可在公共话术区或自己的文件夹管理）。',
      'duplicate-name': '该区域下已有同名分组，请换一个名称。',
      'group-not-empty': '该分组下还有话术，请先移动或删除其中的话术。',
      'invalid-shortcut': '快捷码仅支持 1-24 位英文字母、数字、横线或下划线（如 ship、pay_link）。',
      'too-long': '话术内容超过 4000 字上限。',
      'limit-reached': '话术数量已达到上限，请先清理旧话术。',
      'not-found': '话术或分组不存在，可能已被他人删除。',
    }[code] || '操作失败，请稍后重试。');
  }

  async function scrApi(method, subPath, json) {
    const headers = {};
    let body;
    if (json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    }
    try {
      const response = await fetch('/api/site/scripts' + subPath, { method, headers, body });
      const dataBody = await response.json().catch(() => ({}));
      return { status: response.status, body: dataBody };
    } catch {
      return { status: 0, body: { error: 'network' } };
    }
  }

  async function scrLoad(force = false) {
    if (scrStore.loading && !force) return;
    if (!/^https?:$/.test(location.protocol)) {
      scrStore.loaded = true;
      scrStore.error = '当前未连接服务器，话术库不可用。';
      return;
    }
    scrStore.loading = true;
    scrStore.error = '';
    const headers = !force && scrStore.etag ? { 'If-None-Match': scrStore.etag } : {};
    try {
      const res = await fetch('/api/site/scripts', { headers });
      if (res.status === 304) {
        scrStore.loaded = true;
      } else if (res.status === 200) {
        const body = await res.json();
        Object.assign(scrStore, {
          loaded: true,
          error: '',
          etag: res.headers.get('etag') || '',
          version: Number(body.version) || 0,
          myZone: body.myZone || 'public',
          myZoneName: body.myZoneName || '',
          canManageAll: Boolean(body.canManageAll),
          zones: Array.isArray(body.zones) ? body.zones : [],
          groups: Array.isArray(body.groups) ? body.groups : [],
          items: Array.isArray(body.items) ? body.items : [],
        });
        if (scrView.zone !== 'all' && !scrStore.zones.some(z => z.id === scrView.zone)) {
          scrView.zone = 'public';
          scrView.group = '';
        }
        if (scrView.group && scrView.group !== '__none' && !scrStore.groups.some(g => g.id === scrView.group)) {
          scrView.group = '';
        }
        const validIds = new Set(scrStore.items.map(x => x.id));
        for (const id of [...scrView.selection]) if (!validIds.has(id)) scrView.selection.delete(id);
      } else {
        scrStore.loaded = true;
        scrStore.error = res.status === 401 ? '请先登录后查看话术库。' : '加载话术库失败，请点击刷新重试。';
      }
    } catch {
      scrStore.loaded = true;
      scrStore.error = '网络连接异常，未能加载话术库。';
    } finally {
      scrStore.loading = false;
      if (ui.view === 'scripts') render();
      if (scrView.popOpen) scrRenderPopoverBody();
      if (scrView.slashOpen) scrRenderSlashMenu();
    }
  }

  function scrFilteredItems({ zone, group, query, onlyPinned }) {
    return scrStore.items.filter(item => {
      if (zone && zone !== 'all' && item.zone !== zone) return false;
      if (onlyPinned && !item.pinned) return false;
      if (group === '__none') { if (item.groupId) return false; }
      else if (group && item.groupId !== group) return false;
      if (query) {
        const cleanQ = String(query).trim().replace(/^\/+/, '');
        if (cleanQ) {
          const hay = [item.title, item.shortcut ? `/${item.shortcut} ${item.shortcut}` : '', item.cnSummary, item.body, scrGroupName(item.groupId), item.createdByName, scrZoneLabel(item.zone)].join(' ');
          if (!fidMatch(hay, cleanQ)) return false;
        }
      }
      return true;
    });
  }

  function scrResolveTemplate(body, ctx = {}) {
    let out = String(body || '');
    const rawCust = String(ctx.customerName || '').trim();
    const custIsReal = rawCust && !/^[\d+\s().-]{6,}$/.test(rawCust) && !rawCust.includes('尾号') && rawCust !== 'WhatsApp 客户' && !rawCust.includes('@');
    const custFirst = custIsReal ? rawCust.split(/\s+/)[0] : '';
    const rep = String(ctx.repName || (typeof window.WA_AI_REP_INFO === 'function' ? window.WA_AI_REP_INFO()?.defaultName : '') || '').trim();
    const store = String(ctx.storeName || '').trim();
    out = out.replace(/\{\{\s*(?:客户名|customer|name)\s*\}\}/gi, custFirst || 'there');
    out = out.replace(/\{\{\s*(?:顾问名|英文名|rep)\s*\}\}/gi, rep || 'Support');
    out = out.replace(/\{\{\s*(?:店铺名|store)\s*\}\}/gi, store || 'our store');
    return out;
  }

  function scrRecordUse(id) {
    const hit = scrStore.items.find(x => x.id === id);
    if (hit) hit.useCount = (Number(hit.useCount) || 0) + 1;
    scrApi('POST', '/use', { id }).catch(() => {});
  }

  function scrCopyText(txt, okMsg = '已复制话术内容。') {
    if (!txt) return;
    if (typeof openwaCopyText === 'function') return openwaCopyText(txt, okMsg);
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(txt).then(() => toast(okMsg), () => toast('复制失败，请手动复制。'));
  }

  function scrGroupOptionsForZone(zoneId, selectedGroup = '') {
    const groups = scrStore.groups.filter(g => g.zone === zoneId);
    return option('', '未分组', selectedGroup) + groups.map(g => option(g.id, g.name, selectedGroup)).join('');
  }

  // ---- Entry #1: Dedicated /scripts Management Page ----
  function renderScripts() {
    if (!scrStore.loaded && !scrStore.loading) scrLoad(false);
    const activeZone = scrView.zone;
    const zoneObj = activeZone === 'all' ? null : scrZoneInfo(activeZone);
    const canEditCurrentZone = activeZone === 'all' ? scrEditableZones().length > 0 : Boolean(zoneObj?.editable);
    const zoneItemsAll = scrStore.items.filter(item => activeZone === 'all' || item.zone === activeZone);
    const pinnedCount = zoneItemsAll.filter(item => item.pinned).length;
    const list = scrFilteredItems({
      zone: activeZone,
      group: activeZone === 'all' ? '' : scrView.group,
      query: scrView.query,
      onlyPinned: scrView.onlyPinned,
    });
    const page = paged(list, 'scripts');
    const editableOnPage = page.filter(item => scrCanEditZone(item.zone));
    const selectedOnPage = editableOnPage.filter(item => scrView.selection.has(item.id));
    const totalCount = scrStore.items.length;

    const zoneTabs = [
      `<button type="button" class="mat-zone-tab${activeZone === 'all' ? ' active' : ''}" data-action="scrZone" ${fidActionID('all')}>${icon('Layers')}<span>全部区域</span><small>${totalCount}</small></button>`,
      ...scrStore.zones.map(z => {
        const glyph = z.kind === 'public' ? 'UsersRound' : 'UserRound';
        const tag = z.kind === 'public' ? '' : z.isMine ? '<em class="mat-mine-tag">我的</em>' : '';
        return `<button type="button" class="mat-zone-tab${activeZone === z.id ? ' active' : ''}${z.kind === 'public' ? ' is-public' : ''}" data-action="scrZone" ${fidActionID(z.id)}>${icon(glyph)}<span>${esc(z.kind === 'public' ? '公共话术区' : z.ownerName)}</span>${tag}<small>${z.itemCount}</small></button>`;
      }),
    ].join('');

    const zoneGroups = activeZone === 'all' ? [] : scrStore.groups.filter(g => g.zone === activeZone);
    const ungroupedCount = zoneItemsAll.filter(x => !x.groupId).length;
    const groupSidebar = activeZone === 'all' ? '' : `<aside class="mat-groups scr-groups" aria-label="话术分组">
      <div class="mat-groups-head">
        <strong>${esc(zoneObj?.kind === 'public' ? '公共场景分组' : `${zoneObj?.ownerName || ''}的分组`)}</strong>
        ${zoneObj?.editable ? fidButton('新建分组', 'scrGroupAdd', 'Plus', 'slim') : ''}
      </div>
      <div class="mat-group-row${!scrView.onlyPinned && scrView.group === '' ? ' active' : ''}">
        <button type="button" data-action="scrGroup" ${fidActionID('')}><span>全部话术</span><small>${zoneItemsAll.length}</small></button>
      </div>
      <div class="mat-group-row${scrView.onlyPinned ? ' active' : ''}">
        <button type="button" data-action="scrPinnedFilter" ${fidActionID('1')}><span>置顶常用</span><small>${pinnedCount}</small></button>
      </div>
      <div class="mat-group-row${!scrView.onlyPinned && scrView.group === '__none' ? ' active' : ''}">
        <button type="button" data-action="scrGroup" ${fidActionID('__none')}><span>未分组</span><small>${ungroupedCount}</small></button>
      </div>
      ${zoneGroups.map(g => {
        const count = zoneItemsAll.filter(x => x.groupId === g.id).length;
        const editBtns = zoneObj?.editable
          ? `<div class="mat-group-ops">${fidIcon('编辑分组 ' + g.name, 'scrGroupEdit', 'Pencil', g.id)}${fidIcon('删除分组 ' + g.name, 'scrGroupDelete', 'Trash2', g.id, 'fid-danger')}</div>`
          : '';
        return `<div class="mat-group-row${!scrView.onlyPinned && scrView.group === g.id ? ' active' : ''}">
          <button type="button" data-action="scrGroup" ${fidActionID(g.id)} title="${esc(g.note || g.name)}"><span>${esc(g.name)}</span><small>${count}</small></button>
          ${editBtns}
        </div>`;
      }).join('')}
    </aside>`;

    const zoneBanner = activeZone === 'all'
      ? '<span class="fid-small-note">全局检索公共话术区与所有同事话术；在 WhatsApp 与邮件回复框点击「话术库」或输入 <code>/</code> 即可极速填入。支持变量 <code>{{客户名}}</code>、<code>{{顾问名}}</code>。</span>'
      : zoneObj?.kind === 'public'
        ? '<span class="fid-small-note">全员共享公共话术区：置顶与高频使用话术自动排在前列；支持在 WhatsApp 输入 <code>/快捷码</code> 或点击工具栏一键调用。</span>'
        : zoneObj?.editable
          ? `<span class="fid-small-note">${zoneObj.isMine ? '你的个人高频话术库：可自由增删置顶，同事也可全局查阅并在聊天/邮件中复用。' : `正在管理「${esc(zoneObj.ownerName)}」的话术区（主管权限）。`}</span>`
          : `<span class="fid-small-note mat-readonly-note">${icon('LockKeyhole')}<span>归属：${esc(zoneObj?.ownerName || '')}（全员可复制与调用发送，不可修改他人话术）</span></span>`;

    const cards = page.map(item => {
      const canEdit = scrCanEditZone(item.zone);
      const checked = scrView.selection.has(item.id);
      const zonePill = activeZone === 'all' ? `<span class="mat-badge ${item.zone === 'public' ? 'pub' : 'emp'}">${esc(scrZoneLabel(item.zone))}</span>` : '';
      const groupPill = item.groupId ? `<span class="mat-badge grp">${esc(scrGroupName(item.groupId))}</span>` : '';
      const shortPill = item.shortcut ? `<code class="scr-shortcut-tag">/${esc(item.shortcut)}</code>` : '';
      const useTag = item.useCount > 0 ? `<span class="scr-use-badge">已用 ${item.useCount} 次</span>` : '';
      const pinBtn = canEdit
        ? `<button type="button" class="scr-pin-btn${item.pinned ? ' is-pinned' : ''}" data-action="scrTogglePin" ${fidActionID(item.id)} title="${item.pinned ? '取消置顶' : '置顶为常用话术'}" aria-label="${item.pinned ? '取消置顶' : '置顶'}">${icon(item.pinned ? 'PinOff' : 'Pin')}</button>`
        : (item.pinned ? `<span class="scr-pin-flag" title="已置顶">${icon('Pin')}</span>` : '');
      return `<article class="scr-card${item.pinned ? ' is-pinned' : ''}${checked ? ' is-checked' : ''}">
        <div class="scr-card-head">
          <div class="scr-card-title-row">
            ${canEdit ? `<input type="checkbox" class="scr-card-chk" data-scr-check="${esc(item.id)}" ${checked ? 'checked' : ''} aria-label="勾选 ${esc(item.title)}">` : ''}
            ${pinBtn}
            <strong class="scr-card-title" title="${esc(item.title)}">${esc(item.title)}</strong>
            ${shortPill}
          </div>
          <div class="scr-card-ops">
            ${fidButton('复制', 'scrCopy', 'Copy', 'slim blue', fidActionID(item.id))}
            ${canEdit ? fidIcon('编辑话术', 'scrEdit', 'SquarePen', item.id) + fidIcon('删除话术', 'scrDeleteOne', 'Trash2', item.id, 'fid-danger') : ''}
          </div>
        </div>
        ${item.cnSummary ? `<div class="scr-card-cn">${esc(item.cnSummary)}</div>` : ''}
        <div class="scr-card-body">${esc(item.body)}</div>
        <div class="scr-card-foot">
          <div class="mat-card-meta">${zonePill}${groupPill}${useTag}<span class="mat-meta-quiet">${esc(item.createdByName)}</span></div>
        </div>
      </article>`;
    }).join('');

    const contentArea = scrStore.loading && !scrStore.loaded
      ? '<div class="fid-ops-empty">正在加载话术库…</div>'
      : scrStore.error
        ? `<div class="fid-ops-empty"><p>${esc(scrStore.error)}</p>${fidButton('重试加载', 'scrReload', 'RefreshCw', 'blue')}</div>`
        : cards
          ? `<div class="scr-grid">${cards}</div>`
          : `<div class="fid-ops-empty"><p>${scrView.query || scrView.onlyPinned ? '没有匹配的话术。' : '当前区域还没有话术。'}</p>${canEditCurrentZone ? fidButton('新建话术', 'scrAdd', 'Plus', 'blue') : ''}</div>`;

    return `<section class="fid-page fid-ops-scripts"><div class="fid-panel">
      ${fidHead('话术库', '独立高频文本话术中心：分区权限与素材库一致，支持中文场景标注、置顶排序、/ 快捷触发及 WhatsApp / 邮件一键调用。')}
      <div class="mat-zones" role="tablist" aria-label="话术区域">${zoneTabs}</div>
      <div class="mat-zone-sub">${zoneBanner}</div>
      <div class="mat-toolbar">
        <form id="scr-search-form" class="fid-filter-row mat-search-form">
          <input class="fid-input" id="scr-page-search" name="query" value="${esc(scrView.query)}" placeholder="实时搜索标题、/快捷码、中文说明或话术正文…" aria-label="搜索话术">
          ${scrView.query || scrView.onlyPinned ? fidButton('重置', 'scrReset') : ''}
        </form>
        <div class="fid-actions">
          ${canEditCurrentZone ? fidButton('新建话术', 'scrAdd', 'Plus', 'gradient') : ''}
          ${editableOnPage.length ? `<label class="fid-ops-check"><input type="checkbox" id="scr-check-all" ${selectedOnPage.length && selectedOnPage.length === editableOnPage.length ? 'checked' : ''}>全选本页</label>` : ''}
          ${scrView.selection.size ? fidButton(`移动 (${scrView.selection.size})`, 'scrMove', 'ArrowRightLeft', '') : ''}
          ${scrView.selection.size ? fidButton(`删除 (${scrView.selection.size})`, 'scrDelete', 'Trash2', 'danger') : ''}
          ${fidButton('刷新', 'scrReload', 'RefreshCw', '')}
        </div>
      </div>
      <div class="mat-layout${activeZone === 'all' ? ' no-side' : ''}">
        ${groupSidebar}
        <div class="mat-main">${contentArea}${fidPager(list.length, 'scripts')}</div>
      </div>
    </div></section>`;
  }

  function openScriptGroupForm(id = '') {
    const existing = id ? scrStore.groups.find(g => g.id === id) : null;
    const zoneId = existing ? existing.zone : (scrView.zone === 'all' ? 'public' : scrView.zone);
    if (!scrCanEditZone(zoneId)) return toast('只能在公共话术区或自己的文件夹中新建分组。');
    const zoneChoices = scrEditableZones().map(z => option(z.id, z.name, zoneId)).join('');
    fidForm(existing ? '编辑话术分组' : '新建话术分组', 'scr-group',
      `<input type="hidden" name="id" value="${esc(existing?.id || '')}">` +
      (existing ? `<input type="hidden" name="zone" value="${esc(zoneId)}">` : fidFormRow('所属区域', `<select class="fid-select" id="scr-group-zone" name="zone" style="width:100%">${zoneChoices}</select>`, 'scr-group-zone', true)) +
      fidFormRow('分组名称', `<input class="fid-input" id="scr-group-name" name="name" maxlength="30" style="width:100%" value="${esc(existing?.name || '')}" placeholder="例如：破冰开场、弃单挽回、报价促单、物流安抚" required>`, 'scr-group-name', true) +
      fidFormRow('备注', `<input class="fid-input" id="scr-group-note" name="note" maxlength="120" style="width:100%" value="${esc(existing?.note || '')}" placeholder="选填，说明适用场景">`, 'scr-group-note'),
      '保 存');
  }

  async function saveScriptGroupForm(values, value) {
    const id = value('id'), zone = value('zone'), name = value('name'), note = value('note');
    if (!name) return error('请输入分组名称。');
    const btn = $('#dialog button[type="submit"]');
    if (btn) btn.disabled = true;
    const res = id
      ? await scrApi('PUT', '/groups', { id, name, note })
      : await scrApi('POST', '/groups', { zone, name, note });
    if (btn) btn.disabled = false;
    if (res.status !== 200) return error(scrErrorText(res.body?.error));
    if (!id && res.body?.group) {
      scrView.zone = res.body.group.zone;
      scrView.group = res.body.group.id;
      scrView.onlyPinned = false;
    }
    close();
    await scrLoad(true);
    toast(id ? '话术分组已更新。' : '话术分组已创建。');
  }

  function deleteScriptGroup(id) {
    const g = scrStore.groups.find(x => x.id === id);
    if (!g || !scrCanEditZone(g.zone)) return;
    if (scrStore.items.some(item => item.groupId === id)) return toast('请先移动或删除该分组里的话术。');
    fidConfirm('删除话术分组', `确定删除空分组「${g.name}」？`, 'scrGroupDeleteConfirmed', id, 'danger');
  }

  function openScriptItemForm(id = '') {
    const item = id ? scrStore.items.find(x => x.id === id) : null;
    const editable = scrEditableZones();
    if (!editable.length) return toast('当前没有可写入的话术区域。');
    if (item && !scrCanEditZone(item.zone)) return toast('无权编辑他人的话术。');
    const defaultZone = item ? item.zone : (scrView.zone !== 'all' && scrCanEditZone(scrView.zone) ? scrView.zone : 'public');
    const defaultGroup = item ? item.groupId : (scrView.zone === defaultZone && scrView.group && scrView.group !== '__none' ? scrView.group : '');
    fidForm(item ? '编辑话术' : '新建话术', 'scr-item',
      `<input type="hidden" name="id" value="${esc(item?.id || '')}">` +
      fidFormRow('存放区域', `<select class="fid-select" id="scr-item-zone" name="zone" style="width:100%">${editable.map(z => option(z.id, z.name, defaultZone)).join('')}</select>`, 'scr-item-zone', true) +
      fidFormRow('场景分组', `<select class="fid-select" id="scr-item-group" name="groupId" style="width:100%">${scrGroupOptionsForZone(defaultZone, defaultGroup)}</select>`, 'scr-item-group') +
      fidFormRow('话术标题', `<input class="fid-input" id="scr-item-title" name="title" maxlength="80" style="width:100%" value="${esc(item?.title || '')}" placeholder="例如：弃单首轮温和跟进、满额包邮说明" required>`, 'scr-item-title', true) +
      fidFormRow('快捷码', `<input class="fid-input" id="scr-item-shortcut" name="shortcut" maxlength="24" style="width:100%" value="${esc(item?.shortcut || '')}" placeholder="选填，如 ship 或 pay（在聊天框输入 /ship 即刻呼出）">`, 'scr-item-shortcut') +
      fidFormRow('中文说明', `<input class="fid-input" id="scr-item-cn" name="cnSummary" maxlength="300" style="width:100%" value="${esc(item?.cnSummary || '')}" placeholder="选填：一句话说明这条外文话术的意思与适用时机">`, 'scr-item-cn') +
      fidFormRow('话术正文', `<textarea class="fid-input" id="scr-item-body" name="body" rows="5" maxlength="4000" style="width:100%" placeholder="输入实际发送的话术内容，支持变量 {{客户名}}、{{顾问名}}、{{店铺名}}" required>${esc(item?.body || '')}</textarea><span class="fid-field-help">发送或填入时自动替换 <code>{{客户名}}</code> 与 <code>{{顾问名}}</code>；可先填入输入框再做微调。</span>`, 'scr-item-body', true) +
      `<div class="fid-form-row"><span class="fid-form-label">常用置顶</span><div><label class="fid-ops-check"><input type="checkbox" name="pinned" value="1"${item?.pinned ? ' checked' : ''}>置顶在话术列表和快捷面板最上方</label></div></div>`,
      item ? '保存修改' : '保存话术', { wide: true });
  }

  async function saveScriptItemForm(values, value) {
    const id = value('id');
    const zone = value('zone');
    const groupId = value('groupId');
    const title = value('title');
    const shortcut = value('shortcut');
    const cnSummary = value('cnSummary');
    const body = value('body');
    const pinned = Boolean($('#dialog form input[name="pinned"]')?.checked);
    if (!title) return error('请填写话术标题。');
    if (!body) return error('请填写话术正文。');
    const btn = $('#dialog button[type="submit"]');
    if (btn) btn.disabled = true;
    const res = await scrApi('POST', '/item', { ...(id ? { id } : {}), zone, groupId, title, shortcut, cnSummary, body, pinned });
    if (btn) btn.disabled = false;
    if (res.status !== 200) return error(scrErrorText(res.body?.error));
    close();
    scrView.selection.clear();
    await scrLoad(true);
    toast(id ? '话术已更新。' : '话术已保存。');
  }

  function openScriptMoveForm() {
    const editable = scrEditableZones();
    if (!scrView.selection.size || !editable.length) return;
    const defaultZone = scrView.zone !== 'all' && scrCanEditZone(scrView.zone) ? scrView.zone : 'public';
    fidForm('移动话术', 'scr-move',
      fidFormRow('目标区域', `<select class="fid-select" id="scr-move-zone" name="zone" style="width:100%">${editable.map(z => option(z.id, z.name, defaultZone)).join('')}</select>`, 'scr-move-zone', true) +
      fidFormRow('目标分组', `<select class="fid-select" id="scr-move-group" name="groupId" style="width:100%">${scrGroupOptionsForZone(defaultZone, '')}</select>`, 'scr-move-group'),
      '确认移动');
  }

  async function saveScriptMoveForm(values, value) {
    const ids = [...scrView.selection];
    const zone = value('zone'), groupId = value('groupId');
    const btn = $('#dialog button[type="submit"]');
    if (btn) btn.disabled = true;
    const res = await scrApi('POST', '/move', { ids, zone, groupId });
    if (btn) btn.disabled = false;
    if (res.status !== 200) return error(scrErrorText(res.body?.error));
    scrView.selection.clear();
    close();
    await scrLoad(true);
    toast(`已移动 ${res.body?.moved || ids.length} 条话术。`);
  }

  async function scrDeleteIds(ids) {
    const res = await scrApi('DELETE', '/item', { ids });
    if (res.status !== 200) return toast(scrErrorText(res.body?.error));
    for (const id of ids) scrView.selection.delete(id);
    if ($('#dialog')?.open) close();
    await scrLoad(true);
    toast(`已删除 ${res.body?.deleted || ids.length} 条话术。`);
  }

  // ---- Entry #2: High-Frequency Floating Script Picker (WhatsApp & Email) ----
  function scriptsPickerButton() {
    return `<button type="button" class="composer-chip" data-action="scriptsPick" aria-label="话术库" title="快速搜索并填入高频话术（也可在输入框输入 / 触发）">${icon('MessageSquareText')}<span>话术</span></button>`;
  }

  function ensureScriptPopover() {
    let pop = document.getElementById('scr-quick-popover');
    if (pop) return pop;
    pop = document.createElement('div');
    pop.id = 'scr-quick-popover';
    pop.className = 'scr-pop';
    pop.hidden = true;
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', '快捷话术面板');
    pop.innerHTML = `
      <div class="scr-pop-hd">
        <div class="scr-pop-search-wrap">
          ${icon('Search')}
          <input type="search" id="scr-pop-search" class="scr-pop-search" placeholder="搜索话术标题、/快捷码、中文说明或正文…（↑↓选择，Ctrl+Enter填入）" autocomplete="off">
        </div>
        <button type="button" class="fid-btn slim" data-scr-pop-manage>管理话术库</button>
        <button type="button" class="scr-pop-close" data-scr-pop-close aria-label="关闭">×</button>
      </div>
      <div class="scr-pop-filters">
        <div class="scr-pop-zones" id="scr-pop-zones"></div>
        <div class="scr-pop-groups" id="scr-pop-groups"></div>
      </div>
      <div class="scr-pop-list" id="scr-pop-list"></div>
      <div class="scr-pop-foot">
        <span>支持 <code>{{客户名}}</code> / <code>{{顾问名}}</code> 自动替换 · 置顶与高频话术优先展示</span>
        <span class="scr-pop-kbd-hint"><kbd>↑</kbd><kbd>↓</kbd> 切换 · <kbd>Ctrl</kbd>+<kbd>Enter</kbd> 填入 · <kbd>Esc</kbd> 关闭</span>
      </div>
    `;
    document.body.appendChild(pop);
    paintIcons(pop);

    pop.querySelector('[data-scr-pop-close]')?.addEventListener('click', closeScriptsPopover);
    pop.querySelector('[data-scr-pop-manage]')?.addEventListener('click', () => {
      closeScriptsPopover();
      navigate('scripts');
    });
    const searchEl = pop.querySelector('#scr-pop-search');
    searchEl?.addEventListener('input', () => {
      scrView.popQuery = searchEl.value;
      scrView.popIdx = 0;
      scrRenderPopoverBody();
    });
    searchEl?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') { ev.preventDefault(); closeScriptsPopover(); return; }
      const rows = [...pop.querySelectorAll('[data-scr-pop-row]')];
      if (!rows.length) return;
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        scrView.popIdx = (scrView.popIdx + 1) % rows.length;
        scrHighlightPopoverRow();
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        scrView.popIdx = (scrView.popIdx - 1 + rows.length) % rows.length;
        scrHighlightPopoverRow();
      } else if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey) && !ev.isComposing && ev.keyCode !== 229) {
        ev.preventDefault();
        ev.stopPropagation();
        const activeId = rows[scrView.popIdx]?.dataset?.scrPopRow;
        if (activeId) scrApplyPickedScript(activeId, 'fill');
      }
    });
    pop.addEventListener('click', (ev) => {
      const zBtn = ev.target.closest('[data-scr-pop-zone]');
      if (zBtn) {
        const val = zBtn.dataset.scrPopZone;
        if (val === '__pinned') {
          scrView.popOnlyPinned = !scrView.popOnlyPinned;
        } else {
          scrView.popOnlyPinned = false;
          scrView.popZone = val;
          scrView.popGroup = '';
        }
        scrView.popIdx = 0;
        scrRenderPopoverBody();
        searchEl?.focus();
        return;
      }
      const gBtn = ev.target.closest('[data-scr-pop-group]');
      if (gBtn) {
        scrView.popGroup = gBtn.dataset.scrPopGroup;
        scrView.popIdx = 0;
        scrRenderPopoverBody();
        searchEl?.focus();
        return;
      }
      const sendBtn = ev.target.closest('[data-scr-pop-send]');
      if (sendBtn) { scrApplyPickedScript(sendBtn.dataset.scrPopSend, 'send'); return; }
      const copyBtn = ev.target.closest('[data-scr-pop-copy]');
      if (copyBtn) { scrApplyPickedScript(copyBtn.dataset.scrPopCopy, 'copy'); return; }
      const fillBtn = ev.target.closest('[data-scr-pop-fill]');
      if (fillBtn) { scrApplyPickedScript(fillBtn.dataset.scrPopFill, 'fill'); return; }
      const row = ev.target.closest('[data-scr-pop-row]');
      if (row) { scrApplyPickedScript(row.dataset.scrPopRow, 'fill'); }
    });
    return pop;
  }

  function scrHighlightPopoverRow() {
    const pop = document.getElementById('scr-quick-popover');
    if (!pop) return;
    const rows = [...pop.querySelectorAll('[data-scr-pop-row]')];
    rows.forEach((r, i) => {
      const act = i === scrView.popIdx;
      r.classList.toggle('is-active', act);
      if (act) r.scrollIntoView({ block: 'nearest' });
    });
  }

  function scrRenderPopoverBody() {
    const pop = document.getElementById('scr-quick-popover');
    if (!pop) return;
    const zEl = pop.querySelector('#scr-pop-zones');
    const gEl = pop.querySelector('#scr-pop-groups');
    const lEl = pop.querySelector('#scr-pop-list');
    const pinCnt = scrStore.items.filter(x => x.pinned).length;
    if (zEl) {
      zEl.innerHTML = [
        `<button type="button" class="scr-chip${!scrView.popOnlyPinned && scrView.popZone === 'all' ? ' active' : ''}" data-scr-pop-zone="all">全部 (${scrStore.items.length})</button>`,
        `<button type="button" class="scr-chip is-pin${scrView.popOnlyPinned ? ' active' : ''}" data-scr-pop-zone="__pinned">★ 置顶 (${pinCnt})</button>`,
        ...scrStore.zones.map(z => `<button type="button" class="scr-chip${!scrView.popOnlyPinned && scrView.popZone === z.id ? ' active' : ''}" data-scr-pop-zone="${esc(z.id)}">${esc(z.kind === 'public' ? '公共区' : z.isMine ? '我的' : z.ownerName)} (${z.itemCount})</button>`),
      ].join('');
    }
    if (gEl) {
      const groups = scrView.popZone === 'all' ? scrStore.groups : scrStore.groups.filter(g => g.zone === scrView.popZone);
      if (!groups.length) {
        gEl.innerHTML = '';
        gEl.hidden = true;
      } else {
        gEl.hidden = false;
        gEl.innerHTML = `<button type="button" class="scr-gchip${scrView.popGroup === '' ? ' active' : ''}" data-scr-pop-group="">全部分组</button>`
          + groups.map(g => `<button type="button" class="scr-gchip${scrView.popGroup === g.id ? ' active' : ''}" data-scr-pop-group="${esc(g.id)}">${esc(g.name)}</button>`).join('');
      }
    }
    if (!lEl) return;
    if (scrStore.loading && !scrStore.loaded) {
      lEl.innerHTML = '<div class="scr-pop-empty">正在加载话术库…</div>';
      return;
    }
    if (scrStore.error) {
      lEl.innerHTML = `<div class="scr-pop-empty">${esc(scrStore.error)}</div>`;
      return;
    }
    const list = scrFilteredItems({
      zone: scrView.popZone,
      group: scrView.popGroup,
      query: scrView.popQuery,
      onlyPinned: scrView.popOnlyPinned,
    }).slice(0, 60);
    if (!list.length) {
      lEl.innerHTML = '<div class="scr-pop-empty">暂无匹配的话术。点击右上角「管理话术库」即可新增常用话术。</div>';
      return;
    }
    if (scrView.popIdx >= list.length) scrView.popIdx = 0;
    const allowDirectSend = Boolean(scrView.popCtx?.onSend);
    lEl.innerHTML = list.map((item, idx) => `
      <div class="scr-pop-item${idx === scrView.popIdx ? ' is-active' : ''}${item.pinned ? ' is-pinned' : ''}" data-scr-pop-row="${esc(item.id)}">
        <div class="scr-pop-item-main">
          <div class="scr-pop-item-hd">
            ${item.pinned ? '<span class="scr-pop-pin" title="已置顶">★</span>' : ''}
            <strong>${esc(item.title)}</strong>
            ${item.shortcut ? `<code class="scr-shortcut-tag">/${esc(item.shortcut)}</code>` : ''}
            <span class="mat-badge ${item.zone === 'public' ? 'pub' : 'emp'}">${esc(scrZoneLabel(item.zone))}</span>
            ${item.groupId ? `<span class="mat-badge grp">${esc(scrGroupName(item.groupId))}</span>` : ''}
            ${item.useCount > 0 ? `<small class="scr-pop-use">${item.useCount}次</small>` : ''}
          </div>
          ${item.cnSummary ? `<div class="scr-pop-item-cn">${esc(item.cnSummary)}</div>` : ''}
          <div class="scr-pop-item-body">${esc(item.body)}</div>
        </div>
        <div class="scr-pop-item-ops">
          <button type="button" class="fid-btn slim blue" data-scr-pop-fill="${esc(item.id)}">填入</button>
          ${allowDirectSend ? `<button type="button" class="fid-btn slim" data-scr-pop-send="${esc(item.id)}">直发</button>` : ''}
          <button type="button" class="fid-btn slim" data-scr-pop-copy="${esc(item.id)}">复制</button>
        </div>
      </div>
    `).join('');
  }

  function scrPositionPopover(pop, anchorEl) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const w = Math.min(620, vw - 24);
    const h = Math.min(440, Math.max(280, vh - 120));
    pop.style.width = `${w}px`;
    pop.style.maxHeight = `${h}px`;
    if (anchorEl && typeof anchorEl.getBoundingClientRect === 'function') {
      const r = anchorEl.getBoundingClientRect();
      let left = r.left;
      if (left + w > vw - 12) left = vw - w - 12;
      if (left < 12) left = 12;
      let bottom = vh - r.top + 8;
      if (vh - bottom - h < 12) bottom = Math.max(12, vh - h - 12);
      pop.style.left = `${Math.round(left)}px`;
      pop.style.bottom = `${Math.round(bottom)}px`;
      pop.style.top = 'auto';
    } else {
      pop.style.left = `${Math.round((vw - w) / 2)}px`;
      pop.style.bottom = '76px';
      pop.style.top = 'auto';
    }
  }

  function openScriptsPopover(ctx = {}) {
    const pop = ensureScriptPopover();
    scrView.popOpen = true;
    scrView.popQuery = '';
    scrView.popIdx = 0;
    scrView.popCtx = ctx;
    const searchEl = pop.querySelector('#scr-pop-search');
    if (searchEl) searchEl.value = '';
    pop.hidden = false;
    scrPositionPopover(pop, ctx.anchorEl);
    scrRenderPopoverBody();
    searchEl?.focus();
    scrLoad(false);
  }

  function closeScriptsPopover() {
    scrView.popOpen = false;
    scrView.popCtx = null;
    const pop = document.getElementById('scr-quick-popover');
    if (pop) pop.hidden = true;
  }

  function scrApplyPickedScript(id, mode) {
    const item = scrStore.items.find(x => x.id === id);
    if (!item) return;
    const ctx = scrView.popCtx || {};
    const text = scrResolveTemplate(item.body, ctx);
    scrRecordUse(item.id);
    if (mode === 'copy') {
      scrCopyText(text, `已复制话术「${item.title}」。`);
      closeScriptsPopover();
      return;
    }
    if (mode === 'send' && typeof ctx.onSend === 'function') {
      closeScriptsPopover();
      ctx.onSend(text, item);
      return;
    }
    if (typeof ctx.onInsert === 'function') {
      closeScriptsPopover();
      ctx.onInsert(text, item);
      return;
    }
    closeScriptsPopover();
  }

  function openWaScriptsPicker(anchorEl) {
    const c = selectedCustomer();
    if (!c) return;
    const isOnline = account(c.account)?.state === 'online';
    const rep = typeof aiRepName === 'function' ? aiRepName(c.account) : '';
    openScriptsPopover({
      mode: 'wa',
      anchorEl,
      customerName: c.name || '',
      repName: rep,
      storeName: '',
      onInsert: (text) => {
        const box = $('#composer-text');
        if (!box) return;
        const cur = box.value;
        box.value = cur.trim() ? `${cur.trimEnd()}\n${text}` : text;
        box.dispatchEvent(new Event('input', { bubbles: true }));
        box.focus();
      },
      onSend: isOnline ? (text) => {
        const box = $('#composer-text');
        if (!box) return;
        box.value = text;
        box.dispatchEvent(new Event('input', { bubbles: true }));
        if (typeof send === 'function') send();
      } : null,
    });
  }

  // ---- Entry #3: WhatsApp "/" Slash-Command Fast Autocomplete ----
  function ensureSlashMenu() {
    let el = document.getElementById('scr-slash-pop');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'scr-slash-pop';
    el.className = 'scr-slash-pop';
    el.hidden = true;
    el.setAttribute('role', 'listbox');
    el.setAttribute('aria-label', '快捷话术联想');
    document.body.appendChild(el);
    el.addEventListener('mousedown', (ev) => {
      const row = ev.target.closest('[data-scr-slash-id]');
      if (!row) return;
      ev.preventDefault();
      scrPickSlashItem(row.dataset.scrSlashId);
    });
    return el;
  }

  function scrCloseSlashMenu() {
    scrView.slashOpen = false;
    const el = document.getElementById('scr-slash-pop');
    if (el) el.hidden = true;
  }

  function scrSlashMatches(q) {
    const clean = String(q || '').trim().toLowerCase();
    const all = scrStore.items;
    if (!clean) return all.slice(0, 8);
    const exactShort = [];
    const rest = [];
    for (const item of all) {
      const sc = String(item.shortcut || '').toLowerCase();
      if (sc && sc.startsWith(clean)) { exactShort.push(item); continue; }
      const hay = [sc, item.title, item.cnSummary, item.body].join(' ').toLowerCase();
      if (hay.includes(clean)) rest.push(item);
    }
    return [...exactShort, ...rest].slice(0, 8);
  }

  function scrRenderSlashMenu() {
    const box = $('#composer-text');
    if (!box || ui.view !== 'inbox') { scrCloseSlashMenu(); return; }
    const val = box.value;
    if (!val.startsWith('/') || val.includes('\n')) { scrCloseSlashMenu(); return; }
    if (!scrStore.loaded && !scrStore.loading) scrLoad(false);
    const query = val.slice(1).trim();
    const hits = scrSlashMatches(query);
    if (!hits.length) { scrCloseSlashMenu(); return; }
    const menu = ensureSlashMenu();
    scrView.slashOpen = true;
    scrView.slashQuery = query;
    if (scrView.slashIdx >= hits.length) scrView.slashIdx = 0;
    menu.innerHTML = `<div class="scr-slash-hd"><span>话术库快捷呼出</span><small>↑↓选择 · Ctrl+Enter填入 · Esc关闭</small></div>`
      + hits.map((it, idx) => `
        <button type="button" class="scr-slash-row${idx === scrView.slashIdx ? ' is-active' : ''}" data-scr-slash-id="${esc(it.id)}" role="option" aria-selected="${idx === scrView.slashIdx}">
          <div class="scr-slash-top">
            ${it.shortcut ? `<code class="scr-shortcut-tag">/${esc(it.shortcut)}</code>` : ''}
            <strong>${esc(it.title)}</strong>
            ${it.cnSummary ? `<span class="scr-slash-cn">${esc(it.cnSummary)}</span>` : ''}
          </div>
          <div class="scr-slash-prev">${esc(it.body.slice(0, 120))}</div>
        </button>
      `).join('');
    const r = box.getBoundingClientRect();
    const w = Math.min(540, Math.max(320, r.width));
    menu.style.width = `${Math.round(w)}px`;
    menu.style.left = `${Math.max(12, Math.min(window.innerWidth - w - 12, Math.round(r.left)))}px`;
    menu.style.bottom = `${Math.max(12, Math.round(window.innerHeight - r.top + 8))}px`;
    menu.hidden = false;
  }

  function scrPickSlashItem(id) {
    const item = scrStore.items.find(x => x.id === id);
    const box = $('#composer-text');
    const c = selectedCustomer();
    scrCloseSlashMenu();
    if (!item || !box) return;
    const rep = c && typeof aiRepName === 'function' ? aiRepName(c.account) : '';
    const resolved = scrResolveTemplate(item.body, { customerName: c?.name || '', repName: rep });
    scrRecordUse(item.id);
    box.value = resolved;
    box.dispatchEvent(new Event('input', { bubbles: true }));
    box.focus();
  }

  function updateScriptsFilter(changes) {
    Object.assign(scrView, changes);
    scrView.selection.clear();
    ui.pages.scripts = 0;
    render();
  }

  Object.assign(fidActions, {
    scrZone: id => updateScriptsFilter({ zone: id, group: '', onlyPinned: false }),
    scrGroup: id => updateScriptsFilter({ group: id, onlyPinned: false }),
    scrPinnedFilter: () => updateScriptsFilter({ onlyPinned: !scrView.onlyPinned, group: '' }),
    scrReset: () => updateScriptsFilter({ query: '', onlyPinned: false }),
    scrReload: () => scrLoad(true),
    scrGroupAdd: () => openScriptGroupForm(''),
    scrGroupEdit: openScriptGroupForm,
    scrGroupDelete: deleteScriptGroup,
    scrGroupDeleteConfirmed: async id => {
      const res = await scrApi('DELETE', '/groups', { id });
      close();
      if (res.status !== 200) return toast(scrErrorText(res.body?.error));
      if (scrView.group === id) scrView.group = '';
      await scrLoad(true);
      toast('话术分组已删除。');
    },
    scrAdd: () => openScriptItemForm(''),
    scrEdit: openScriptItemForm,
    scrCopy: id => {
      const item = scrStore.items.find(x => x.id === id);
      if (!item) return;
      scrRecordUse(item.id);
      scrCopyText(item.body, `已复制话术「${item.title}」。`);
    },
    scrTogglePin: async id => {
      const res = await scrApi('POST', '/pin', { id });
      if (res.status !== 200) return toast(scrErrorText(res.body?.error));
      await scrLoad(true);
      toast(res.body?.item?.pinned ? '已置顶为常用话术。' : '已取消置顶。');
    },
    scrMove: openScriptMoveForm,
    scrDeleteOne: id => {
      const item = scrStore.items.find(x => x.id === id);
      if (item && scrCanEditZone(item.zone)) fidConfirm('删除话术', `确定删除话术「${item.title}」？删除后无法恢复。`, 'scrDeleteOneConfirmed', id, 'danger');
    },
    scrDeleteOneConfirmed: id => scrDeleteIds([id]),
    scrDelete: () => {
      if (scrView.selection.size) fidConfirm('批量删除话术', `确定删除已选的 ${scrView.selection.size} 条话术？删除后无法恢复。`, 'scrDeleteConfirmed', '', 'danger');
    },
    scrDeleteConfirmed: () => scrDeleteIds([...scrView.selection]),
    scriptsPick: (_, el) => openWaScriptsPicker(el || document.querySelector('[data-action="scriptsPick"]')),
  });

  Object.assign(fidForms, {
    'scr-group-form': saveScriptGroupForm,
    'scr-item-form': saveScriptItemForm,
    'scr-move-form': saveScriptMoveForm,
    'scr-search-form': (values, value) => updateScriptsFilter({ query: value('query') }),
  });

  document.addEventListener('click', event => {
    const turn = event.target.closest('[data-action="turnPage"][data-view="scripts"]');
    if (turn) scrView.selection.clear();
    if (scrView.popOpen) {
      const pop = document.getElementById('scr-quick-popover');
      if (pop && !pop.contains(event.target) && !event.target.closest('[data-action="scriptsPick"], [data-em-scripts-pick]')) {
        closeScriptsPopover();
      }
    }
  }, true);

  document.addEventListener('input', event => {
    if (event.target.id === 'scr-page-search') {
      scrView.query = event.target.value;
      ui.pages.scripts = 0;
      render();
      const inp = $('#scr-page-search');
      if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
      return;
    }
    if (event.target.id === 'composer-text') {
      scrRenderSlashMenu();
    }
  });

  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && scrView.popOpen) {
      closeScriptsPopover();
      return;
    }
    if (event.target.id === 'composer-text' && scrView.slashOpen) {
      const menu = document.getElementById('scr-slash-pop');
      const rows = menu ? [...menu.querySelectorAll('[data-scr-slash-id]')] : [];
      if (!rows.length) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        scrCloseSlashMenu();
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopImmediatePropagation();
        scrView.slashIdx = (scrView.slashIdx + 1) % rows.length;
        rows.forEach((r, i) => r.classList.toggle('is-active', i === scrView.slashIdx));
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopImmediatePropagation();
        scrView.slashIdx = (scrView.slashIdx - 1 + rows.length) % rows.length;
        rows.forEach((r, i) => r.classList.toggle('is-active', i === scrView.slashIdx));
      } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (typeof aiLoneReset === 'function') aiLoneReset();
        const pickId = rows[scrView.slashIdx]?.dataset?.scrSlashId;
        if (pickId) scrPickSlashItem(pickId);
      } else if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && !event.isComposing && event.keyCode !== 229) {
        // Plain Enter must not pick the quick script (requires Ctrl+Enter) and must not accidentally send raw "/..." text.
        event.preventDefault();
        event.stopImmediatePropagation();
        if (typeof aiLoneReset === 'function') aiLoneReset();
      }
    }
  }, true);

  document.addEventListener('focusout', event => {
    if (event.target.id === 'composer-text') {
      setTimeout(scrCloseSlashMenu, 120);
    }
  });

  document.addEventListener('change', event => {
    const input = event.target;
    if (input.dataset.pageSize === 'scripts' || input.dataset.pageJump === 'scripts') scrView.selection.clear();
    if (input.id === 'scr-check-all') {
      const list = scrFilteredItems({ zone: scrView.zone, group: scrView.zone === 'all' ? '' : scrView.group, query: scrView.query, onlyPinned: scrView.onlyPinned });
      const editable = paged(list, 'scripts').filter(item => scrCanEditZone(item.zone));
      scrView.selection = new Set(input.checked ? editable.map(item => item.id) : []);
      render();
      return;
    }
    if (input.hasAttribute('data-scr-check')) {
      const id = input.dataset.scrCheck;
      if (input.checked) scrView.selection.add(id); else scrView.selection.delete(id);
      render();
      return;
    }
    if (input.id === 'scr-item-zone') {
      const gSel = $('#scr-item-group');
      if (gSel) gSel.innerHTML = scrGroupOptionsForZone(input.value, '');
      return;
    }
    if (input.id === 'scr-move-zone') {
      const gSel = $('#scr-move-group');
      if (gSel) gSel.innerHTML = scrGroupOptionsForZone(input.value, '');
    }
  }, true);

  window.WA_SCRIPTS = {
    openPicker: openScriptsPopover,
    closePicker: closeScriptsPopover,
    preload: () => scrLoad(false),
  };
