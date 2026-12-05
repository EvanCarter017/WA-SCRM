  // Shared materials library (public zone + employee folders) backed by /api/site/materials*.
  // Global reachability: every signed-in user can view, search, preview, download and send from any zone.
  // Write permissions: everyone can manage the public zone and their own folder; managers can manage all zones.
  const MAT_TYPES = {
    all: '全部',
    image: '图片',
    document: '文档/PDF',
    rich: '图文',
    video: '视频',
    audio: '音频',
    text: '文本',
  };
  const MAT_EDIT_TYPES = [['image', '图片'], ['document', '文档/PDF'], ['rich', '图文'], ['video', '视频'], ['audio', '音频'], ['text', '文本']];
  const MAT_FILE_MAX = 16 * 1024 * 1024;
  const matStore = {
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
  const operationsView = {
    zone: 'public',
    type: 'all',
    group: '',
    query: '',
    selection: new Set(),
    pickerZone: 'all',
    pickerType: 'all',
    pickerQuery: '',
    pickerOpen: false,
    pickerBusy: '',
    sendReq: new Map(), // `${customerId}:${itemId}` -> requestId (sticky idempotency key)
  };
  function resetOperationsView() {
    Object.assign(operationsView, {
      zone: 'public', type: 'all', group: '', query: '', selection: new Set(),
      pickerZone: 'all', pickerType: 'all', pickerQuery: '', pickerOpen: false, pickerBusy: '',
    });
  }
  ui.pageSizes.materials ||= 24;

  const matSize = bytes => {
    const n = Number(bytes) || 0;
    if (!n) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  };
  const matFileUrl = (item, download = false, thumb = false) =>
    `/api/site/materials/file?id=${encodeURIComponent(item.id)}${item.fileSha ? `&v=${encodeURIComponent(item.fileSha.slice(0, 12))}` : ''}${thumb && !download ? '&thumb=1' : ''}${download ? '&download=1' : ''}`;
  async function matBuildThumb(file) {
    if (!file || !/^image\/(jpeg|png|webp|gif)$/i.test(file.type || '') || file.size <= 45 * 1024) return null;
    try {
      const url = URL.createObjectURL(file);
      try {
        const img = await new Promise((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = reject;
          el.src = url;
        });
        const nw = img.naturalWidth || 0, nh = img.naturalHeight || 0;
        if (!nw || !nh) return null;
        const scale = Math.min(1, 480 / Math.max(nw, nh));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(nw * scale));
        canvas.height = Math.max(1, Math.round(nh * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const encode = (mime, q) => new Promise(resolve => canvas.toBlob(b => resolve(b && b.size ? b : null), mime, q));
        let blob = await encode('image/webp', 0.78);
        if (!blob || blob.type !== 'image/webp') blob = await encode('image/jpeg', 0.8);
        if (!blob || blob.size >= file.size || blob.size > 512 * 1024) return null;
        return blob;
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch {
      return null;
    }
  }
  const matZoneInfo = id => matStore.zones.find(z => z.id === id) || null;
  const matCanEditZone = id => Boolean(matZoneInfo(id)?.editable);
  const matEditableZones = () => matStore.zones.filter(z => z.editable);
  const matZoneLabel = id => {
    const z = matZoneInfo(id);
    if (!z) return id === 'public' ? '公共素材区' : id;
    return z.kind === 'public' ? '公共区' : z.isMine ? '我的文件夹' : z.ownerName;
  };
  const matGroupName = gid => {
    if (!gid) return '未分组';
    return matStore.groups.find(g => g.id === gid)?.name || '未分组';
  };
  const matExtBadge = item => {
    const name = String(item.fileName || '');
    const m = /\.([a-z0-9]{1,6})$/i.exec(name);
    if (m) return m[1].toUpperCase();
    if (item.fileMime === 'application/pdf') return 'PDF';
    return MAT_TYPES[item.type] || 'FILE';
  };

  function matErrorText(code) {
    return ({
      forbidden: '无权修改该员工文件夹的素材（可在公共素材区或自己的文件夹管理）。',
      'duplicate-name': '该区域下已有同名分组，请换一个名称。',
      'group-not-empty': '该分组下还有素材，请先移动或删除其中的素材。',
      'invalid-file': '文件格式与所选素材类型不符，请检查后重试。',
      'too-long': '文件超过 16 MB 上限或文字内容过长。',
      'limit-reached': '素材数量已达到上限，请先清理不再使用的旧素材。',
      'not-found': '素材或分组不存在，可能已被他人删除。',
    }[code] || '操作失败，请稍后重试。');
  }

  async function matApi(method, subPath, { json, binary } = {}) {
    const headers = {};
    let body;
    if (json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    } else if (binary !== undefined) {
      headers['Content-Type'] = 'application/octet-stream';
      const parts = [JSON.stringify(binary.meta) + '\n'];
      if (binary.thumb && binary.thumb.size > 0) parts.push(binary.thumb);
      parts.push(binary.file);
      body = new Blob(parts);
    }
    try {
      const response = await fetch('/api/site/materials' + subPath, { method, headers, body });
      const dataBody = await response.json().catch(() => ({}));
      return { status: response.status, body: dataBody };
    } catch {
      return { status: 0, body: { error: 'network' } };
    }
  }

  async function matLoad(force = false) {
    if (matStore.loading && !force) return;
    if (!/^https?:$/.test(location.protocol)) {
      matStore.loaded = true;
      matStore.error = '当前未连接服务器，素材库不可用。';
      return;
    }
    matStore.loading = true;
    matStore.error = '';
    const headers = !force && matStore.etag ? { 'If-None-Match': matStore.etag } : {};
    try {
      const res = await fetch('/api/site/materials', { headers });
      if (res.status === 304) {
        matStore.loaded = true;
      } else if (res.status === 200) {
        const body = await res.json();
        Object.assign(matStore, {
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
        if (operationsView.zone !== 'all' && !matStore.zones.some(z => z.id === operationsView.zone)) {
          operationsView.zone = 'public';
          operationsView.group = '';
        }
        if (operationsView.group && operationsView.group !== '__none' && !matStore.groups.some(g => g.id === operationsView.group)) {
          operationsView.group = '';
        }
        const validIds = new Set(matStore.items.map(x => x.id));
        for (const id of [...operationsView.selection]) if (!validIds.has(id)) operationsView.selection.delete(id);
      } else {
        matStore.loaded = true;
        matStore.error = res.status === 401 ? '请先登录后查看素材库。' : '加载素材库失败，请点击刷新重试。';
      }
    } catch {
      matStore.loaded = true;
      matStore.error = '网络连接异常，未能加载素材库。';
    } finally {
      matStore.loading = false;
      if (ui.view === 'materials') render();
      if (operationsView.pickerOpen && $('#dialog')?.open && $('#mat-picker-grid')) matRefreshPickerBody();
    }
  }

  function matFilteredItems({ zone, type, group, query }) {
    return matStore.items.filter(item => {
      if (zone && zone !== 'all' && item.zone !== zone) return false;
      if (type && type !== 'all' && item.type !== type) return false;
      if (group === '__none') { if (item.groupId) return false; }
      else if (group && item.groupId !== group) return false;
      if (query) {
        const hay = [item.title, item.body, item.fileName, matGroupName(item.groupId), item.createdByName, matZoneLabel(item.zone)].join(' ');
        if (!fidMatch(hay, query)) return false;
      }
      return true;
    });
  }

  function matThumbHTML(item, compact = false) {
    if ((item.type === 'image' || item.type === 'rich') && item.hasFile) {
      return `<div class="mat-thumb is-img${compact ? ' compact' : ''}" data-action="opsAssetPreview" ${fidActionID(item.id)}>
        <img src="${esc(matFileUrl(item, false, true))}" alt="${esc(item.title)}" loading="lazy" decoding="async">
        ${item.type === 'rich' ? '<span class="mat-thumb-pill">图文</span>' : ''}
      </div>`;
    }
    if (item.type === 'text') {
      return `<div class="mat-thumb is-text${compact ? ' compact' : ''}" data-action="opsAssetPreview" ${fidActionID(item.id)}>
        <div class="mat-thumb-quote">${esc(item.body.slice(0, compact ? 90 : 140))}</div>
      </div>`;
    }
    const kindClass = item.type === 'video' ? 'is-video' : item.type === 'audio' ? 'is-audio' : 'is-doc';
    const glyph = item.type === 'document' ? 'FileText' : 'File';
    return `<div class="mat-thumb ${kindClass}${compact ? ' compact' : ''}" data-action="opsAssetPreview" ${fidActionID(item.id)}>
      <span class="mat-thumb-ext">${icon(glyph)}<span>${esc(matExtBadge(item))}</span></span>
      <span class="mat-thumb-fname" title="${esc(item.fileName)}">${esc(item.fileName || item.title)}</span>
      ${item.fileSize ? `<small>${esc(matSize(item.fileSize))}</small>` : ''}
    </div>`;
  }

  function renderMaterials() {
    if (!matStore.loaded && !matStore.loading) matLoad(false);
    const activeZone = operationsView.zone;
    const zoneObj = activeZone === 'all' ? null : matZoneInfo(activeZone);
    const canEditCurrentZone = activeZone === 'all' ? matEditableZones().length > 0 : Boolean(zoneObj?.editable);
    const zoneItemsAll = matStore.items.filter(item => activeZone === 'all' || item.zone === activeZone);
    const list = matFilteredItems({
      zone: activeZone,
      type: operationsView.type,
      group: activeZone === 'all' ? '' : operationsView.group,
      query: operationsView.query,
    });
    const page = paged(list, 'materials');
    const editableOnPage = page.filter(item => matCanEditZone(item.zone));
    const selectedOnPage = editableOnPage.filter(item => operationsView.selection.has(item.id));
    const totalCount = matStore.items.length;

    const zoneTabs = [
      `<button type="button" class="mat-zone-tab${activeZone === 'all' ? ' active' : ''}" data-action="opsMatZone" ${fidActionID('all')}>${icon('Layers')}<span>全部区域</span><small>${totalCount}</small></button>`,
      ...matStore.zones.map(z => {
        const glyph = z.kind === 'public' ? 'UsersRound' : 'UserRound';
        const tag = z.kind === 'public' ? '' : z.isMine ? '<em class="mat-mine-tag">我的</em>' : '';
        return `<button type="button" class="mat-zone-tab${activeZone === z.id ? ' active' : ''}${z.kind === 'public' ? ' is-public' : ''}" data-action="opsMatZone" ${fidActionID(z.id)}>${icon(glyph)}<span>${esc(z.kind === 'public' ? '公共素材区' : z.ownerName)}</span>${tag}<small>${z.itemCount}</small></button>`;
      }),
    ].join('');

    const typeTabs = Object.entries(MAT_TYPES).map(([id, label]) => {
      const count = id === 'all' ? zoneItemsAll.length : zoneItemsAll.filter(x => x.type === id).length;
      return `<button type="button" class="mat-type-chip${operationsView.type === id ? ' active' : ''}" data-action="opsMaterialType" ${fidActionID(id)}>${esc(label)}<small>${count}</small></button>`;
    }).join('');

    const zoneGroups = activeZone === 'all' ? [] : matStore.groups.filter(g => g.zone === activeZone);
    const ungroupedCount = zoneItemsAll.filter(x => !x.groupId).length;
    const groupSidebar = activeZone === 'all' ? '' : `<aside class="mat-groups" aria-label="素材分组">
      <div class="mat-groups-head">
        <strong>${esc(zoneObj?.kind === 'public' ? '公共分组' : `${zoneObj?.ownerName || ''}的分组`)}</strong>
        ${zoneObj?.editable ? fidButton('新建分组', 'opsMaterialGroupAdd', 'Plus', 'slim') : ''}
      </div>
      <div class="mat-group-row${operationsView.group === '' ? ' active' : ''}">
        <button type="button" data-action="opsMaterialGroup" ${fidActionID('')}><span>全部素材</span><small>${zoneItemsAll.length}</small></button>
      </div>
      <div class="mat-group-row${operationsView.group === '__none' ? ' active' : ''}">
        <button type="button" data-action="opsMaterialGroup" ${fidActionID('__none')}><span>未分组</span><small>${ungroupedCount}</small></button>
      </div>
      ${zoneGroups.map(g => {
        const count = zoneItemsAll.filter(x => x.groupId === g.id).length;
        const editBtns = zoneObj?.editable
          ? `<div class="mat-group-ops">${fidIcon('编辑分组 ' + g.name, 'opsMaterialGroupEdit', 'Pencil', g.id)}${fidIcon('删除分组 ' + g.name, 'opsMaterialGroupDelete', 'Trash2', g.id, 'fid-danger')}</div>`
          : '';
        return `<div class="mat-group-row${operationsView.group === g.id ? ' active' : ''}">
          <button type="button" data-action="opsMaterialGroup" ${fidActionID(g.id)} title="${esc(g.note || g.name)}"><span>${esc(g.name)}</span><small>${count}</small></button>
          ${editBtns}
        </div>`;
      }).join('')}
    </aside>`;

    const zoneBanner = activeZone === 'all'
      ? '<span class="fid-small-note">全局检索公共素材区与所有员工文件夹；可在公共区和自己的文件夹中管理素材。</span>'
      : zoneObj?.kind === 'public'
        ? '<span class="fid-small-note">全员共享公共素材区：所有人均可上传、编辑、分类并在聊天中直接发送。</span>'
        : zoneObj?.editable
          ? `<span class="fid-small-note">${zoneObj.isMine ? '你的个人素材文件夹：自己可自由管理，同事也可全局查阅并在聊天中调用发送。' : `正在管理「${esc(zoneObj.ownerName)}」的文件夹（主管权限）。`}</span>`
          : `<span class="fid-small-note mat-readonly-note">${icon('LockKeyhole')}<span>归属：${esc(zoneObj?.ownerName || '')}（仅查看与发送，无法修改他人文件夹）</span></span>`;

    const cards = page.map(item => {
      const canEdit = matCanEditZone(item.zone);
      const checked = operationsView.selection.has(item.id);
      const zonePill = activeZone === 'all' ? `<span class="mat-badge ${item.zone === 'public' ? 'pub' : 'emp'}">${esc(matZoneLabel(item.zone))}</span>` : '';
      const groupPill = item.groupId ? `<span class="mat-badge grp">${esc(matGroupName(item.groupId))}</span>` : '';
      const excerpt = (item.type === 'rich' || (item.type !== 'text' && item.body))
        ? `<p class="mat-card-body" title="${esc(item.body)}">${esc(item.body)}</p>` : '';
      const copyOrDown = item.type === 'text'
        ? fidButton('复制', 'opsAssetCopy', 'Copy', 'slim', fidActionID(item.id))
        : `<a class="fid-btn slim" href="${esc(matFileUrl(item, true))}" download>${icon('Download')}下载</a>`;
      return `<article class="mat-card${checked ? ' is-checked' : ''}">
        ${canEdit ? `<label class="mat-card-check" title="勾选以批量移动或删除"><input type="checkbox" data-ops-asset-check="${esc(item.id)}" ${checked ? 'checked' : ''}></label>` : ''}
        ${matThumbHTML(item)}
        <div class="mat-card-info">
          <div class="mat-card-title" title="${esc(item.title)}">${esc(item.title)}</div>
          <div class="mat-card-meta">${zonePill}${groupPill}<span class="mat-badge kind">${esc(MAT_TYPES[item.type] || item.type)}</span>${item.fileSize ? `<span class="mat-meta-quiet">${esc(matSize(item.fileSize))}</span>` : ''}<span class="mat-meta-quiet">${esc(item.createdByName)}</span></div>
          ${excerpt}
          <div class="mat-card-actions">
            ${fidButton('预览', 'opsAssetPreview', '', 'slim', fidActionID(item.id))}
            ${copyOrDown}
            ${canEdit ? fidIcon('编辑素材', 'opsAssetEdit', 'SquarePen', item.id) + fidIcon('删除素材', 'opsAssetDeleteOne', 'Trash2', item.id, 'fid-danger') : ''}
          </div>
        </div>
      </article>`;
    }).join('');

    const contentArea = matStore.loading && !matStore.loaded
      ? '<div class="fid-ops-empty">正在加载素材库…</div>'
      : matStore.error
        ? `<div class="fid-ops-empty"><p>${esc(matStore.error)}</p>${fidButton('重试加载', 'opsMatReload', 'RefreshCw', 'blue')}</div>`
        : cards
          ? `<div class="mat-grid">${cards}</div>`
          : `<div class="fid-ops-empty"><p>${operationsView.query || operationsView.type !== 'all' ? '没有匹配的素材。' : '当前区域还没有素材。'}</p>${canEditCurrentZone ? fidButton('上传 / 新增素材', 'opsAssetAdd', 'Plus', 'blue') : ''}</div>`;

    return `<section class="fid-page fid-ops-materials"><div class="fid-panel">
      ${fidHead('素材管理', '公共素材区全员协作维护，员工文件夹按人分区存放；全站任意成员均可全局浏览、预览并在聊天中直接发送。')}
      <div class="mat-zones" role="tablist" aria-label="素材区域">${zoneTabs}</div>
      <div class="mat-zone-sub">${zoneBanner}</div>
      <div class="mat-toolbar">
        <form id="fid-ops-material-search-form" class="fid-filter-row mat-search-form">
          <input class="fid-input" name="query" value="${esc(operationsView.query)}" placeholder="搜索素材名称、文案、文件名或上传人…" aria-label="搜索素材">
          <button type="submit" class="fid-btn blue">${icon('Search')}搜索</button>
          ${operationsView.query || operationsView.type !== 'all' ? fidButton('重置', 'opsMaterialReset') : ''}
        </form>
        <div class="fid-actions">
          ${canEditCurrentZone ? fidButton('上传 / 新增素材', 'opsAssetAdd', 'Plus', 'gradient') : ''}
          ${editableOnPage.length ? `<label class="fid-ops-check"><input type="checkbox" id="fid-ops-asset-all" ${selectedOnPage.length && selectedOnPage.length === editableOnPage.length ? 'checked' : ''}>全选本页</label>` : ''}
          ${operationsView.selection.size ? fidButton(`移动 (${operationsView.selection.size})`, 'opsAssetMove', 'ArrowRightLeft', '') : ''}
          ${operationsView.selection.size ? fidButton(`删除 (${operationsView.selection.size})`, 'opsAssetDelete', 'Trash2', 'danger') : ''}
          ${fidButton('刷新', 'opsMatReload', 'RefreshCw', '')}
        </div>
      </div>
      <div class="mat-type-bar" aria-label="素材类型筛选">${typeTabs}</div>
      <div class="mat-layout${activeZone === 'all' ? ' no-side' : ''}">
        ${groupSidebar}
        <div class="mat-main">${contentArea}${fidPager(list.length, 'materials')}</div>
      </div>
    </div></section>`;
  }

  function matGroupOptionsForZone(zoneId, selectedGroup = '') {
    const groups = matStore.groups.filter(g => g.zone === zoneId);
    return option('', '未分组', selectedGroup) + groups.map(g => option(g.id, g.name, selectedGroup)).join('');
  }

  function openMaterialGroup(id = '') {
    const existing = id ? matStore.groups.find(g => g.id === id) : null;
    const zoneId = existing ? existing.zone : (operationsView.zone === 'all' ? 'public' : operationsView.zone);
    if (!matCanEditZone(zoneId)) return toast('只能在公共素材区或自己的文件夹中新建分组。');
    const zoneChoices = matEditableZones().map(z => option(z.id, z.name, zoneId)).join('');
    fidForm(existing ? '编辑素材分组' : '新建素材分组', 'fid-ops-group',
      `<input type="hidden" name="id" value="${esc(existing?.id || '')}">` +
      (existing ? `<input type="hidden" name="zone" value="${esc(zoneId)}">` : fidFormRow('所属区域', `<select class="fid-select" id="mat-group-zone" name="zone" style="width:100%">${zoneChoices}</select>`, 'mat-group-zone', true)) +
      fidFormRow('分组名称', `<input class="fid-input" id="mat-group-name" name="name" maxlength="30" style="width:100%" value="${esc(existing?.name || '')}" placeholder="例如：COA 检测报告、产品实拍图、物流打包图" required>`, 'mat-group-name', true) +
      fidFormRow('备注', `<input class="fid-input" id="mat-group-note" name="note" maxlength="120" style="width:100%" value="${esc(existing?.note || '')}" placeholder="选填，说明该分组用途">`, 'mat-group-note'),
      '保 存');
  }

  async function saveMaterialGroup(values, value) {
    const id = value('id'), zone = value('zone'), name = value('name'), note = value('note');
    if (!name) return error('请输入分组名称。');
    const btn = $('#dialog button[type="submit"]');
    if (btn) btn.disabled = true;
    const res = id
      ? await matApi('PUT', '/groups', { json: { id, name, note } })
      : await matApi('POST', '/groups', { json: { zone, name, note } });
    if (btn) btn.disabled = false;
    if (res.status !== 200) return error(matErrorText(res.body?.error));
    if (!id && res.body?.group) {
      operationsView.zone = res.body.group.zone;
      operationsView.group = res.body.group.id;
    }
    close();
    await matLoad(true);
    toast(id ? '分组已更新。' : '分组已创建。');
  }

  function deleteMaterialGroup(id) {
    const g = matStore.groups.find(x => x.id === id);
    if (!g || !matCanEditZone(g.zone)) return;
    if (matStore.items.some(item => item.groupId === id)) return toast('请先移动或删除该分组里的素材。');
    fidConfirm('删除素材分组', `确定删除空分组「${g.name}」？`, 'opsMaterialGroupDeleteConfirmed', id, 'danger');
  }

  function openAsset(id = '') {
    const item = id ? matStore.items.find(x => x.id === id) : null;
    const editable = matEditableZones();
    if (!editable.length) return toast('当前没有可写入的素材区域。');
    if (item && !matCanEditZone(item.zone)) return toast('无权编辑他人的文件夹素材。');
    const defaultZone = item ? item.zone : (operationsView.zone !== 'all' && matCanEditZone(operationsView.zone) ? operationsView.zone : 'public');
    const defaultGroup = item ? item.groupId : (operationsView.zone === defaultZone && operationsView.group && operationsView.group !== '__none' ? operationsView.group : '');
    const defaultType = item ? item.type : (operationsView.type !== 'all' ? operationsView.type : 'image');
    const acceptFor = t => t === 'image' || t === 'rich' ? 'image/jpeg,image/png,image/gif,image/webp' : t === 'video' ? 'video/mp4,video/webm' : t === 'audio' ? 'audio/*' : '';
    const isText = defaultType === 'text';
    const existingNote = item?.hasFile ? `<div class="mat-upload-kept">当前文件：<strong>${esc(item.fileName)}</strong>（${esc(matSize(item.fileSize))}），不重选则保留原文件。</div>` : '';
    fidForm(item ? '编辑素材' : '上传 / 新增素材', 'fid-ops-asset',
      `<input type="hidden" name="id" value="${esc(item?.id || '')}">` +
      fidFormRow('存放区域', `<select class="fid-select" id="mat-item-zone" name="zone" style="width:100%">${editable.map(z => option(z.id, z.name, defaultZone)).join('')}</select>`, 'mat-item-zone', true) +
      fidFormRow('所属分组', `<select class="fid-select" id="mat-item-group" name="groupId" style="width:100%">${matGroupOptionsForZone(defaultZone, defaultGroup)}</select>`, 'mat-item-group') +
      fidFormRow('素材类型', `<select class="fid-select" id="mat-item-type" name="type" style="width:100%">${MAT_EDIT_TYPES.map(([k, v]) => option(k, v, defaultType)).join('')}</select>`, 'mat-item-type', true) +
      fidFormRow('素材名称', `<input class="fid-input" id="mat-item-title" name="title" maxlength="80" style="width:100%" value="${esc(item?.title || '')}" placeholder="例如：TR30 批次 COA 检测报告、西林瓶包装实拍" required>`, 'mat-item-title', true) +
      `<div id="mat-file-row"${isText ? ' hidden' : ''}>` +
        fidFormRow('上传文件', `<input class="fid-input" id="mat-item-file" type="file" name="file" accept="${esc(acceptFor(defaultType))}" style="width:100%;height:auto;min-height:34px;padding:5px 8px"><span class="fid-field-help">支持图片、PDF、音视频及常见文档，单个文件最大 16 MB。</span>${existingNote}<div id="mat-file-preview" class="mat-file-preview"></div>`, 'mat-item-file', !item) +
      `</div>` +
      fidFormRow(isText ? '文本内容' : '附带文案', `<textarea class="fid-input" id="mat-item-body" name="body" rows="4" maxlength="4000" style="width:100%" placeholder="${isText ? '输入常用话术或文本素材内容' : '选填：图片/PDF 发送时自动带上的文字说明'}">${esc(item?.body || '')}</textarea><span class="fid-field-help" id="mat-body-help">${isText ? '必填；在聊天中选择此素材时可直接填入输入框。' : '选填；发送文件时可一并作为说明文字发出。'}</span>`, 'mat-item-body', isText),
      item ? '保存修改' : '上传并保存', { wide: true });
  }

  async function saveAsset(values, value) {
    const id = value('id');
    const zone = value('zone');
    const groupId = value('groupId');
    const type = value('type');
    const title = value('title');
    const body = value('body');
    const fileInput = $('#mat-item-file');
    const file = fileInput?.files?.[0] || null;
    if (!title) return error('请填写素材名称。');
    if (type === 'text' && !body) return error('请填写文本素材内容。');
    if (type !== 'text' && !file && !id) return error('请选择要上传的文件。');
    if (file && file.size <= 0) return error('不能上传空文件。');
    if (file && file.size > MAT_FILE_MAX) return error('文件超过 16 MB 上限。');
    const btn = $('#dialog button[type="submit"]');
    const oldLabel = btn?.textContent || '';
    if (btn) { btn.disabled = true; btn.textContent = '上传中…'; }
    const thumb = file && (type === 'image' || type === 'rich') ? await matBuildThumb(file) : null;
    const meta = {
      ...(id ? { id } : {}),
      zone, groupId, type, title, body,
      ...(file ? { fileName: file.name, fileType: file.type } : {}),
      ...(thumb ? { thumbBytes: thumb.size, thumbType: thumb.type } : {}),
    };
    const res = file && type !== 'text'
      ? await matApi('POST', '/item', { binary: { meta, file, thumb } })
      : await matApi('POST', '/item', { json: meta });
    if (btn) { btn.disabled = false; btn.textContent = oldLabel; }
    if (res.status !== 200) return error(matErrorText(res.body?.error));
    close();
    operationsView.selection.clear();
    await matLoad(true);
    toast(id ? '素材已更新。' : '素材已上传保存。');
  }

  function previewAsset(id) {
    const item = matStore.items.find(x => x.id === id);
    if (!item) return;
    const url = matFileUrl(item, false);
    const downUrl = matFileUrl(item, true);
    let media = '';
    if ((item.type === 'image' || item.type === 'rich') && item.hasFile) {
      media = `<div class="mat-preview-media"><img src="${esc(url)}" alt="${esc(item.title)}"></div>`;
    } else if (item.type === 'video' && item.hasFile) {
      media = `<div class="mat-preview-media"><video src="${esc(url)}" controls></video></div>`;
    } else if (item.type === 'audio' && item.hasFile) {
      media = `<div class="mat-preview-media"><audio src="${esc(url)}" controls></audio></div>`;
    } else if (item.type === 'document' && item.hasFile && item.fileMime === 'application/pdf') {
      media = `<iframe class="mat-pdf-frame" src="${esc(url)}" title="${esc(item.title)}"></iframe>`;
    } else if (item.hasFile) {
      media = `<div class="mat-preview-doc">${icon('FileText')}<div><strong>${esc(item.fileName)}</strong><small>${esc(matSize(item.fileSize))}</small></div></div>`;
    }
    const textBlock = item.body ? `<pre class="mat-preview-text">${esc(item.body)}</pre>` : '';
    const metaLine = `<p class="mat-preview-meta"><span>区域：${esc(matZoneLabel(item.zone))}</span><span>分组：${esc(matGroupName(item.groupId))}</span><span>类型：${esc(MAT_TYPES[item.type] || item.type)}</span>${item.fileSize ? `<span>大小：${esc(matSize(item.fileSize))}</span>` : ''}<span>上传：${esc(item.createdByName)}</span></p>`;
    const inboxUseBtn = ui.view === 'inbox' && selectedCustomer()
      ? (item.type === 'text'
        ? `<button type="button" class="fid-btn blue" data-mat-pick-fill="${esc(item.id)}">填入输入框</button>`
        : `<button type="button" class="fid-btn blue" data-mat-pick-attach="${esc(item.id)}">挂入待发</button>`)
      : '';
    const footerBtns = [
      inboxUseBtn,
      item.hasFile ? `<a class="fid-btn${inboxUseBtn ? '' : ' blue'}" href="${esc(url)}" target="_blank" rel="noopener">新窗口打开</a><a class="fid-btn" href="${esc(downUrl)}" download>${icon('Download')}下载文件</a>` : '',
      item.body ? fidButton('复制文案', 'opsAssetCopy', 'Copy', inboxUseBtn || item.hasFile ? '' : 'blue', fidActionID(item.id)) : '',
      fidButton('关闭', 'close'),
    ].filter(Boolean).join('');
    fidDialog(item.title, `<div class="modal-body mat-preview-body">${metaLine}${media}${textBlock}</div>`, footerBtns, true);
  }

  function moveAssets() {
    const editable = matEditableZones();
    if (!operationsView.selection.size || !editable.length) return;
    const defaultZone = operationsView.zone !== 'all' && matCanEditZone(operationsView.zone) ? operationsView.zone : 'public';
    fidForm('移动素材', 'fid-ops-move',
      fidFormRow('目标区域', `<select class="fid-select" id="mat-move-zone" name="zone" style="width:100%">${editable.map(z => option(z.id, z.name, defaultZone)).join('')}</select>`, 'mat-move-zone', true) +
      fidFormRow('目标分组', `<select class="fid-select" id="mat-move-group" name="groupId" style="width:100%">${matGroupOptionsForZone(defaultZone, '')}</select>`, 'mat-move-group'),
      '确认移动');
  }

  async function saveAssetMove(values, value) {
    const ids = [...operationsView.selection];
    const zone = value('zone'), groupId = value('groupId');
    const btn = $('#dialog button[type="submit"]');
    if (btn) btn.disabled = true;
    const res = await matApi('POST', '/move', { json: { ids, zone, groupId } });
    if (btn) btn.disabled = false;
    if (res.status !== 200) return error(matErrorText(res.body?.error));
    operationsView.selection.clear();
    close();
    await matLoad(true);
    toast(`已移动 ${res.body?.moved || ids.length} 项素材。`);
  }

  async function matDeleteIds(ids) {
    const res = await matApi('DELETE', '/item', { json: { ids } });
    if (res.status !== 200) return toast(matErrorText(res.body?.error));
    for (const id of ids) operationsView.selection.delete(id);
    if ($('#dialog')?.open) close();
    await matLoad(true);
    toast(`已删除 ${res.body?.deleted || ids.length} 项素材。`);
  }

  // ---- Chat composer "素材" button & picker modal ----
  function materialsPickerButton() {
    return `<button type="button" class="composer-chip" data-action="materialsPick" aria-label="素材库" title="从公共素材区或员工文件夹选择图片、PDF、视频或文案发给客户">${icon('Images')}<span>素材</span></button>`;
  }

  function matPickerCardsHTML() {
    if (matStore.loading && !matStore.loaded) return '<div class="fid-ops-empty">正在加载素材库…</div>';
    if (matStore.error) return `<div class="fid-ops-empty"><p>${esc(matStore.error)}</p>${fidButton('重试', 'opsMatReload', 'RefreshCw', 'blue')}</div>`;
    const list = matFilteredItems({
      zone: operationsView.pickerZone,
      type: operationsView.pickerType,
      group: '',
      query: operationsView.pickerQuery,
    }).slice(0, 60);
    if (!list.length) return '<div class="fid-ops-empty">没有匹配的素材。点击右上角「管理素材库」可上传新素材。</div>';
    return list.map(item => {
      const busy = operationsView.pickerBusy === item.id;
      const btns = item.type === 'text'
        ? `<button type="button" class="fid-btn blue slim" data-mat-pick-fill="${esc(item.id)}">填入输入框</button>`
        : `<button type="button" class="fid-btn slim" data-mat-pick-attach="${esc(item.id)}" ${busy ? 'disabled' : ''}>${busy ? '加载中…' : '挂入待发'}</button>
           <button type="button" class="fid-btn blue slim" data-mat-pick-send="${esc(item.id)}" ${busy ? 'disabled' : ''}>${icon('Send')}${busy ? '发送中…' : '直接发送'}</button>`;
      return `<div class="mat-pick-card">
        ${matThumbHTML(item, true)}
        <div class="mat-pick-info">
          <div class="mat-pick-title" title="${esc(item.title)}">${esc(item.title)}</div>
          <div class="mat-card-meta">
            <span class="mat-badge ${item.zone === 'public' ? 'pub' : 'emp'}">${esc(matZoneLabel(item.zone))}</span>
            ${item.groupId ? `<span class="mat-badge grp">${esc(matGroupName(item.groupId))}</span>` : ''}
            ${item.fileSize ? `<span class="mat-meta-quiet">${esc(matSize(item.fileSize))}</span>` : ''}
          </div>
          ${item.body && item.type !== 'text' ? `<p class="mat-pick-cap" title="${esc(item.body)}">${esc(item.body)}</p>` : ''}
          <div class="mat-pick-ops">${btns}</div>
        </div>
      </div>`;
    }).join('');
  }

  function matPickerZonesHTML() {
    return [
      `<button type="button" class="mat-zone-tab compact${operationsView.pickerZone === 'all' ? ' active' : ''}" data-mat-pick-zone="all">全部 (${matStore.items.length})</button>`,
      ...matStore.zones.map(z => `<button type="button" class="mat-zone-tab compact${operationsView.pickerZone === z.id ? ' active' : ''}" data-mat-pick-zone="${esc(z.id)}">${esc(z.kind === 'public' ? '公共区' : z.isMine ? '我的' : z.ownerName)} (${z.itemCount})</button>`),
    ].join('');
  }

  function matRefreshPickerBody() {
    const zEl = $('#mat-picker-zones'), gEl = $('#mat-picker-grid');
    if (zEl) zEl.innerHTML = matPickerZonesHTML();
    if (gEl) { gEl.innerHTML = matPickerCardsHTML(); paintIcons(gEl); }
  }

  function openMaterialsPicker() {
    const c = selectedCustomer();
    if (!c) return;
    operationsView.pickerOpen = true;
    operationsView.pickerQuery = '';
    operationsView.pickerBusy = '';
    const typeChips = Object.entries(MAT_TYPES).map(([id, label]) =>
      `<button type="button" class="mat-type-chip compact${operationsView.pickerType === id ? ' active' : ''}" data-mat-pick-type="${esc(id)}">${esc(label)}</button>`
    ).join('');
    fidDialog('选择素材发送', `<div class="modal-body mat-picker-modal">
      <div class="mat-picker-top">
        <input type="search" class="fid-input" id="mat-picker-search" placeholder="搜索素材名称、COA 型号、文案或文件名…" value="" aria-label="搜索素材">
        <button type="button" class="fid-btn slim" data-action="opsMatOpenPage">${icon('Images')}管理素材库</button>
      </div>
      <div class="mat-zones compact" id="mat-picker-zones">${matPickerZonesHTML()}</div>
      <div class="mat-type-bar compact" id="mat-picker-types">${typeChips}</div>
      <div class="mat-pick-grid" id="mat-picker-grid">${matPickerCardsHTML()}</div>
    </div>`, fidButton('关 闭', 'close'), true);
    $('#mat-picker-search')?.focus();
    matLoad(false);
  }

  async function matFetchAsFile(item) {
    const res = await fetch('/api/site/materials/file?id=' + encodeURIComponent(item.id) + (item.fileSha ? '&v=' + encodeURIComponent(item.fileSha.slice(0, 12)) : ''));
    if (!res.ok) throw new Error('fetch-failed');
    const blob = await res.blob();
    return new File([blob], item.fileName || `${item.title}.bin`, { type: item.fileMime || blob.type || 'application/octet-stream' });
  }

  async function matPickerUse(id, mode) {
    const c = selectedCustomer();
    const item = matStore.items.find(x => x.id === id);
    if (!c || !item) return;
    if (mode === 'fill') {
      const box = $('#composer-text');
      if (box) {
        box.value = item.body;
        box.dispatchEvent(new Event('input', { bubbles: true }));
        box.focus();
      }
      operationsView.pickerOpen = false;
      close();
      return;
    }
    if (operationsView.pickerBusy) return;
    if (mode === 'send' && account(c.account)?.state !== 'online') return toast('号码尚未连接，无法直接发送，可先「挂入待发」。');
    operationsView.pickerBusy = item.id;
    matRefreshPickerBody();
    try {
      if (mode === 'attach') {
        operationsView.pickerOpen = false;
        close();
        let attached = false;
        if (typeof openwaAttachMaterial === 'function') {
          attached = openwaAttachMaterial(item, matFileUrl(item, false, true), matFileUrl(item, false, false));
        } else if (typeof openwaAttach === 'function') {
          const file = await matFetchAsFile(item);
          openwaAttach([file]);
          attached = true;
        }
        if (attached) {
          const box = $('#composer-text');
          if (item.body && box && !box.value.trim()) {
            box.value = item.body;
            box.dispatchEvent(new Event('input', { bubbles: true }));
          }
          toast(`已将「${item.title}」挂入待发区，确认后点击发送。`);
        }
        return;
      }
      // Idempotent direct send: sticky requestId per (customer, material) until sent.
      const reqKey = `${c.id}:${item.id}`;
      let requestId = operationsView.sendReq.get(reqKey);
      if (!requestId) { requestId = nextId('r'); operationsView.sendReq.set(reqKey, requestId); }
      const caption = item.body ? item.body.slice(0, 1024) : '';
      let res = typeof openwaSendMaterial === 'function'
        ? await openwaSendMaterial(c, item, caption, requestId)
        : { ok: false, error: 'not-found', message: '当前发送通道不可用。' };
      // Seamless fallback only if a sub-site container has not yet rolled over to /api/wa/send-material.
      if (!res.ok && res.error === 'not-found' && typeof openwaSendMaterialFile === 'function') {
        const file = await matFetchAsFile(item);
        res = await openwaSendMaterialFile(c, file, caption, requestId);
      }
      if (res.ok) {
        operationsView.sendReq.delete(reqKey);
        operationsView.pickerOpen = false;
        close();
        toast(`已发送素材「${item.title}」。`);
      } else {
        if (!res.open) operationsView.sendReq.delete(reqKey);
        toast(res.message || '发送失败，请重试。');
      }
    } catch {
      toast('拉取素材文件失败，请稍后重试。');
    } finally {
      operationsView.pickerBusy = '';
      if (operationsView.pickerOpen && $('#dialog')?.open && $('#mat-picker-grid')) matRefreshPickerBody();
    }
  }

  function updateMaterialFilter(changes) {
    Object.assign(operationsView, changes);
    operationsView.selection.clear();
    ui.pages.materials = 0;
    render();
  }

  Object.assign(fidActions, {
    opsMatZone: id => updateMaterialFilter({ zone: id, group: '' }),
    opsMaterialType: id => { if (Object.hasOwn(MAT_TYPES, id)) updateMaterialFilter({ type: id }); },
    opsMaterialGroup: id => updateMaterialFilter({ group: id }),
    opsMaterialReset: () => updateMaterialFilter({ type: 'all', query: '' }),
    opsMatReload: () => matLoad(true),
    opsMatOpenPage: () => { operationsView.pickerOpen = false; close(); navigate('materials'); },
    opsMaterialGroupAdd: () => openMaterialGroup(''),
    opsMaterialGroupEdit: openMaterialGroup,
    opsMaterialGroupDelete: deleteMaterialGroup,
    opsMaterialGroupDeleteConfirmed: async id => {
      const res = await matApi('DELETE', '/groups', { json: { id } });
      close();
      if (res.status !== 200) return toast(matErrorText(res.body?.error));
      if (operationsView.group === id) operationsView.group = '';
      await matLoad(true);
      toast('分组已删除。');
    },
    opsAssetAdd: () => openAsset(''),
    opsAssetEdit: openAsset,
    opsAssetPreview: previewAsset,
    opsAssetCopy: id => {
      const item = matStore.items.find(x => x.id === id);
      const txt = item?.body || item?.title || '';
      if (!txt) return;
      if (typeof openwaCopyText === 'function') return openwaCopyText(txt, '已复制素材文案。');
      if (navigator.clipboard?.writeText) navigator.clipboard.writeText(txt).then(() => toast('已复制素材文案。'), () => toast('复制失败，请手动复制。'));
    },
    opsAssetMove: moveAssets,
    opsAssetDeleteOne: id => {
      const item = matStore.items.find(x => x.id === id);
      if (item && matCanEditZone(item.zone)) fidConfirm('删除素材', `确定删除素材「${item.title}」？删除后无法恢复。`, 'opsAssetDeleteOneConfirmed', id, 'danger');
    },
    opsAssetDeleteOneConfirmed: id => matDeleteIds([id]),
    opsAssetDelete: () => {
      if (operationsView.selection.size) fidConfirm('批量删除素材', `确定删除已选的 ${operationsView.selection.size} 项素材？删除后无法恢复。`, 'opsAssetDeleteConfirmed', '', 'danger');
    },
    opsAssetDeleteConfirmed: () => matDeleteIds([...operationsView.selection]),
    materialsPick: openMaterialsPicker,
  });

  Object.assign(fidForms, {
    'fid-ops-group-form': saveMaterialGroup,
    'fid-ops-asset-form': saveAsset,
    'fid-ops-move-form': saveAssetMove,
    'fid-ops-material-search-form': (values, value) => updateMaterialFilter({ query: value('query') }),
  });

  document.addEventListener('click', event => {
    const target = event.target.closest('[data-action="turnPage"][data-view="materials"]');
    if (target) operationsView.selection.clear();
    const pz = event.target.closest('[data-mat-pick-zone]');
    if (pz) { operationsView.pickerZone = pz.dataset.matPickZone; matRefreshPickerBody(); return; }
    const pt = event.target.closest('[data-mat-pick-type]');
    if (pt) {
      operationsView.pickerType = pt.dataset.matPickType;
      for (const b of document.querySelectorAll('#mat-picker-types [data-mat-pick-type]')) b.classList.toggle('active', b === pt);
      matRefreshPickerBody();
      return;
    }
    const pf = event.target.closest('[data-mat-pick-fill]');
    if (pf) { matPickerUse(pf.dataset.matPickFill, 'fill'); return; }
    const pa = event.target.closest('[data-mat-pick-attach]');
    if (pa) { matPickerUse(pa.dataset.matPickAttach, 'attach'); return; }
    const ps = event.target.closest('[data-mat-pick-send]');
    if (ps) { matPickerUse(ps.dataset.matPickSend, 'send'); return; }
  }, true);

  document.addEventListener('input', event => {
    if (event.target.id === 'mat-picker-search') {
      operationsView.pickerQuery = event.target.value;
      matRefreshPickerBody();
    }
  });

  document.addEventListener('change', event => {
    const input = event.target;
    if (input.dataset.pageSize === 'materials' || input.dataset.pageJump === 'materials') operationsView.selection.clear();
    if (input.id === 'fid-ops-asset-all') {
      const list = matFilteredItems({ zone: operationsView.zone, type: operationsView.type, group: operationsView.zone === 'all' ? '' : operationsView.group, query: operationsView.query });
      const editable = paged(list, 'materials').filter(item => matCanEditZone(item.zone));
      operationsView.selection = new Set(input.checked ? editable.map(item => item.id) : []);
      render();
      return;
    }
    if (input.hasAttribute('data-ops-asset-check')) {
      const id = input.dataset.opsAssetCheck;
      if (input.checked) operationsView.selection.add(id); else operationsView.selection.delete(id);
      render();
      return;
    }
    if (input.id === 'mat-item-zone') {
      const gSel = $('#mat-item-group');
      if (gSel) gSel.innerHTML = matGroupOptionsForZone(input.value, '');
      return;
    }
    if (input.id === 'mat-move-zone') {
      const gSel = $('#mat-move-group');
      if (gSel) gSel.innerHTML = matGroupOptionsForZone(input.value, '');
      return;
    }
    if (input.id === 'mat-item-type') {
      const isText = input.value === 'text';
      const fRow = $('#mat-file-row');
      if (fRow) fRow.hidden = isText;
      const fInput = $('#mat-item-file');
      if (fInput) fInput.accept = input.value === 'image' || input.value === 'rich' ? 'image/jpeg,image/png,image/gif,image/webp' : input.value === 'video' ? 'video/mp4,video/webm' : input.value === 'audio' ? 'audio/*' : '';
      const bodyLabel = document.querySelector('#dialog label[for="mat-item-body"]');
      if (bodyLabel) bodyLabel.innerHTML = isText ? '<b class="fid-required">*</b>文本内容' : '附带文案';
      const bodyHelp = $('#mat-body-help');
      if (bodyHelp) bodyHelp.textContent = isText ? '必填；在聊天中选择此素材时可直接填入输入框。' : '选填；发送文件时可一并作为说明文字发出。';
      const bodyTa = $('#mat-item-body');
      if (bodyTa) bodyTa.placeholder = isText ? '输入常用话术或文本素材内容' : '选填：图片/PDF 发送时自动带上的文字说明';
      return;
    }
    if (input.id === 'mat-item-file') {
      const file = input.files?.[0];
      const box = $('#mat-file-preview');
      if (!box) return;
      if (!file) { box.innerHTML = ''; return; }
      const titleInput = $('#mat-item-title');
      if (titleInput && !titleInput.value.trim()) titleInput.value = file.name.replace(/\.[^.]+$/, '').slice(0, 80);
      const typeSel = $('#mat-item-type');
      if (typeSel) {
        if (file.type.startsWith('image/') && typeSel.value !== 'rich') typeSel.value = 'image';
        else if (file.type.startsWith('video/')) typeSel.value = 'video';
        else if (file.type.startsWith('audio/')) typeSel.value = 'audio';
        else if (!file.type.startsWith('image/') && !file.type.startsWith('video/') && !file.type.startsWith('audio/')) typeSel.value = 'document';
      }
      if (file.type.startsWith('image/')) {
        const u = URL.createObjectURL(file);
        box.innerHTML = `<img src="${u}" alt=""><span>${esc(file.name)} · ${esc(matSize(file.size))}</span>`;
        box.querySelector('img')?.addEventListener('load', () => URL.revokeObjectURL(u), { once: true });
      } else {
        box.innerHTML = `<span>已选择：<strong>${esc(file.name)}</strong>（${esc(matSize(file.size))}）</span>`;
      }
    }
  }, true);

  document.addEventListener('close', () => { operationsView.pickerOpen = false; }, true);
